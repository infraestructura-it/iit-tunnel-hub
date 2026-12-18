'use strict';
// Tablero de operación (v2.8): indicadores (KPI) de toda la operación para la ventana Tablero, la franja
// de indicadores del panel y el modo TV.
//
// - Disponibilidad: cada minuto se muestrea qué equipos habilitados (que se conectaron alguna vez) están
//   en línea según frps y se suma en kpi_uptime por día (zona horaria de las alertas). Si frps no responde
//   no se cuenta ese minuto (no es culpa de los equipos).
// - Alertas: AlertMonitor.notify registra cada alerta de problema en alert_log (aunque no haya canal).
// - Fallas, Datacenter, telemetría y actividad se leen de sus tablas.
// La visibilidad es la del panel: `ids` = máquinas que ve el usuario (null = todas, admin/token).

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const DC_STALE = 900; // lectura del Datacenter de más de 15 min ⇒ sin datos (como el diagrama)
const KEEP_DAYS = 90;

/** Alertas que cuentan como problema (las de recuperación no suman). */
const ALERT_TYPES = {
  machine_offline: 'Equipo fuera de línea',
  tm_alert: 'Telemetría en crítico',
  dc_alert: 'Datacenter en crítico',
  snmp_alert: 'Equipo SNMP',
  gpio_alerta: 'Entrada GPIO',
  matter_alert: 'Dispositivo Matter sin respuesta',
  proto_alert: 'Equipo Modbus/Telnet sin respuesta',
  server_down: 'Servidor de túneles caído',
  backup_failed: 'Respaldo fallido',
};

/** Eventos que aparecen en "Actividad reciente". */
const FEED_KINDS = ['falla_abierta', 'falla_resuelta', 'desconectada', 'reconectada', 'sesion_remota', 'gpio_salida', 'gpio_local',
  'snmp_alerta', 'snmp_normal', 'matter_accion', 'matter_emparejado', 'matter_sin_respuesta', 'protocolo_escritura', 'protocolo_sin_respuesta', 'terminal_protocolo', 'bacnet_escritura', 'knx_escritura', 'monitor_knx', 'servidor_caido', 'servidor_recuperado', 'respaldo_fallido', 'telemetria_activada', 'cita_creada'];

// ---------- fechas en la zona horaria del hub ----------

const fmtCache = new Map();
function parts(ts, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ts * 1000))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}
/** Día local 'AAAA-MM-DD'. */
function localDay(ts, tz) {
  const p = parts(ts, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
/** Medianoche local (epoch) del día que contiene ts. */
function dayStart(ts, tz) {
  const p = parts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  return ts - (asUtc - Date.UTC(p.year, p.month - 1, p.day) / 1000);
}
/** Los últimos n días (el último es hoy): [{day, from, to}]. */
function lastDays(t, tz, n = 7) {
  const out = [];
  let start = dayStart(t, tz);
  for (let i = 0; i < n; i++) {
    // con horario de verano un día puede durar 23 o 25 h: se recalcula desde el mediodía anterior
    const prev = i === 0 ? start : dayStart(start - DAY / 2, tz);
    out.unshift({ day: localDay(prev, tz), from: prev, to: i === 0 ? t + 1 : start });
    start = prev;
  }
  return out;
}

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const avg = (xs) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);

class KpiService {
  /**
   * @param o.store Store · o.frps cliente del dashboard de frps (status()) · o.telemetry TelemetryService (opcional)
   * @param o.timezone zona horaria de los días (TZ_ALERTS)
   */
  constructor({ store, frps, telemetry = null, timezone = 'America/Bogota', log = console, clock = now }) {
    Object.assign(this, { store, frps, telemetry, tz: timezone, log, clock });
    this.timer = null;
    this.lastPrune = 0;
  }

  start(intervalSeconds = 60) {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample().catch((e) => this.log.warn?.(`tablero: ${e.message}`)), intervalSeconds * 1000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  /** Un minuto de disponibilidad: equipos habilitados que ya se conectaron alguna vez. */
  async sample(t = this.clock()) {
    const st = await this.frps.status();
    if (!st.reachable) return false;
    const day = localDay(t, this.tz);
    this.store.transaction(() => {
      for (const m of this.store.listMachines()) {
        if (!m.enabled || !m.last_login_at) continue;
        this.store.addUptime(day, m.id, st.clients.has(m.id));
      }
    });
    if (t - this.lastPrune > DAY) {
      this.lastPrune = t;
      this.store.pruneKpi(localDay(t - KEEP_DAYS * DAY, this.tz), t - KEEP_DAYS * DAY);
    }
    return true;
  }

  /** Lo llama AlertMonitor.notify con cada alerta. */
  record(alert) {
    if (!alert || !ALERT_TYPES[alert.type]) return;
    const mid = alert.machine?.id ?? null;
    try { this.store.logAlert(alert.at || this.clock(), mid, alert.type); } catch (e) { this.log.warn?.(`tablero: ${e.message}`); }
  }

  /**
   * Indicadores para un usuario.
   * @param o.ids Set de máquinas visibles o null (todas) · o.staff incluye actividad y sesiones · o.client oculta métricas ocultas
   * @param o.status resultado de frps.status() (para no consultarlo dos veces)
   */
  board({ ids = null, staff = true, client = false, status }) {
    const t = this.clock();
    const tz = this.tz;
    const vis = (id) => (ids === null ? true : !!id && ids.has(id));
    const days = lastDays(t, tz, 7);
    const today = days[6]; const yesterday = days[5];
    const weekFrom = days[0].from;
    const machines = this.store.listMachines().filter((m) => vis(m.id));
    const byId = new Map(machines.map((m) => [m.id, m]));
    const online = (id) => !!status?.clients?.has(id);

    // ---------- equipos y disponibilidad ----------
    const enabled = machines.filter((m) => m.enabled);
    const fuera = enabled.filter((m) => m.last_login_at && !online(m.id))
      .map((m) => ({ id: m.id, name: m.name, client: m.client, since: m.state === 'offline' ? m.state_since : null }))
      .sort((a, b) => (a.since ?? t) - (b.since ?? t));
    const up = new Map(days.map((d) => [d.day, { online: 0, total: 0 }]));
    for (const r of this.store.uptimeSince(days[0].day)) {
      if (!vis(r.machine_id) || !up.has(r.day)) continue;
      const x = up.get(r.day); x.online += r.online; x.total += r.total;
    }
    const upDays = days.map((d) => ({ day: d.day, pct: pct(up.get(d.day).online, up.get(d.day).total) }));
    const equipos = {
      total: machines.length,
      habilitados: enabled.length,
      enLinea: enabled.filter((m) => online(m.id)).length,
      frps: !!status?.reachable,
      fuera: fuera.slice(0, 8),
      fueraTotal: fuera.length,
      disponibilidad: { hoy: upDays[6].pct, ayer: upDays[5].pct, dias: upDays },
    };

    // ---------- fallas ----------
    const incs = this.store.incidentsForBoard(t - 14 * DAY).filter((i) => (ids === null ? true : vis(i.machine_id)));
    const inDay = (ts, d) => ts != null && ts >= d.from && ts < d.to;
    const resolvedBetween = (a, b) => incs.filter((i) => i.resolved_at != null && i.resolved_at >= a && i.resolved_at < b).map((i) => i.resolved_at - i.created_at);
    const openList = incs.filter((i) => i.status === 'abierta' || i.status === 'en_proceso');
    const porCliente = new Map();
    for (const i of openList) {
      const name = byId.get(i.machine_id)?.client || (i.machine_id ? 'Sin cliente' : 'General');
      porCliente.set(name, (porCliente.get(name) || 0) + 1);
    }
    const fallas = {
      abiertas: openList.length,
      enProceso: openList.filter((i) => i.status === 'en_proceso').length,
      nuevasHoy: incs.filter((i) => inDay(i.created_at, today)).length,
      nuevasAyer: incs.filter((i) => inDay(i.created_at, yesterday)).length,
      resueltasHoy: incs.filter((i) => inDay(i.resolved_at, today)).length,
      resueltasAyer: incs.filter((i) => inDay(i.resolved_at, yesterday)).length,
      // tiempo medio de resolución (s): últimos 7 días contra los 7 anteriores
      mttr: { actual: avg(resolvedBetween(t - 7 * DAY, t + 1)), anterior: avg(resolvedBetween(t - 14 * DAY, t - 7 * DAY)) },
      dias: days.map((d) => ({ day: d.day, nuevas: incs.filter((i) => inDay(i.created_at, d)).length, resueltas: incs.filter((i) => inDay(i.resolved_at, d)).length })),
      porCliente: [...porCliente].map(([cliente, n]) => ({ cliente, n })).sort((a, b) => b.n - a.n).slice(0, 8),
    };

    // ---------- alertas ----------
    // las alertas sin máquina (servidor caído, respaldo) solo las ve quien ve todo
    const al = this.store.alertsSince(weekFrom).filter((a) => (a.machine_id ? vis(a.machine_id) : ids === null));
    const porTipo = new Map(Object.keys(ALERT_TYPES).map((k) => [k, 0]));
    for (const a of al) porTipo.set(a.type, (porTipo.get(a.type) || 0) + 1);
    const alertas = {
      hoy: al.filter((a) => inDay(a.ts, today)).length,
      ayer: al.filter((a) => inDay(a.ts, yesterday)).length,
      semana: al.length,
      porTipo: [...porTipo].map(([tipo, n]) => ({ tipo, etiqueta: ALERT_TYPES[tipo] || tipo, n })).filter((x) => x.n || ['machine_offline', 'tm_alert', 'dc_alert'].includes(x.tipo)).sort((a, b) => b.n - a.n),
      dias: days.map((d) => ({ day: d.day, n: al.filter((a) => inDay(a.ts, d)).length })),
    };

    // ---------- Datacenter ----------
    const sensors = this.store.listDcSensors().filter((s) => s.enabled && (ids === null ? true : vis(s.machine_id)));
    const dcState = (s) => (!s.last_ts || t - s.last_ts > DC_STALE ? 'sin_datos' : s.status);
    const cnt = { ok: 0, warn: 0, crit: 0, sin_datos: 0 };
    for (const s of sensors) cnt[dcState(s)] = (cnt[dcState(s)] || 0) + 1;
    const rank = { crit: 0, warn: 1, sin_datos: 2, ok: 3 };
    const datacenter = {
      total: sensors.length, ...cnt,
      peores: sensors.filter((s) => dcState(s) !== 'ok').sort((a, b) => rank[dcState(a)] - rank[dcState(b)]).slice(0, 6)
        .map((s) => ({ id: s.id, name: s.name, kind: s.kind, unit: s.unit, value: s.last_value, status: dcState(s), ts: s.last_ts, machine: byId.get(s.machine_id)?.name || s.machine_id || '' })),
    };

    // ---------- telemetría ----------
    const tm = { criticas: 0, avisos: 0, metricas: 0, destacadas: [] };
    if (this.telemetry) {
      for (const m of machines) {
        for (const x of this.telemetry.metrics(m.id)) {
          if (client && x.hidden) continue;
          tm.metricas++;
          if (!x.stale && x.status === 'crit') tm.criticas++;
          if (!x.stale && x.status === 'warn') tm.avisos++;
          if (x.featured && tm.destacadas.length < 12) tm.destacadas.push({ ...x, machineId: m.id, machine: m.name, client: m.client });
        }
      }
    }

    const out = { at: t, timezone: tz, today: today.day, equipos, fallas, alertas, datacenter, telemetria: tm };

    // ---------- personal: sesiones remotas y actividad ----------
    if (staff) {
      const ses = this.store.eventsOfKinds(['sesion_remota'], t - 14 * DAY).filter((e) => (ids === null ? true : vis(e.machine_id)));
      out.sesiones = {
        semana: ses.filter((e) => e.ts >= t - 7 * DAY).length,
        anterior: ses.filter((e) => e.ts < t - 7 * DAY).length,
        dias: days.map((d) => ({ day: d.day, n: ses.filter((e) => inDay(e.ts, d)).length })),
      };
      out.actividad = this.store.eventsOfKinds(FEED_KINDS, t - 7 * DAY, 300)
        .filter((e) => (e.machine_id ? vis(e.machine_id) : ids === null)).slice(0, 15)
        .map((e) => ({ id: e.id, ts: e.ts, kind: e.kind, detail: e.detail, actor: e.actor || null, machineId: e.machine_id, machine: byId.get(e.machine_id)?.name || null }));
    }
    return out;
  }
}

module.exports = { KpiService, ALERT_TYPES, FEED_KINDS, localDay, dayStart, lastDays };
