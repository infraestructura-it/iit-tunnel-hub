'use strict';
// Telemetría por MQTT (v2.1): convierte lo que publican los equipos en métricas con historial y alertas.
//
// Topics: iit/<máquina>/<ruta…>. Se aceptan dos formatos:
//   - JSON con varias métricas:  iit/pi/datos  {"temp": 24.5, "red": {"rx": 120}}  → temp, red.rx
//   - un valor por topic:        iit/pi/temp   24.5                                → temp
// La ruta del topic forma el prefijo de la clave (iit/pi/ups {"carga": 50} → ups.carga); los últimos
// segmentos "datos", "data", "telemetria" o "telemetry" no se agregan al prefijo.
//
// Historial: un resumen por minuto (promedio/mín/máx) en tm_samples; el último valor vive en memoria y se
// guarda cada FLUSH_MS. Umbrales por métrica (aviso/crítico) con alerta al entrar y al salir de crítico.
// Si la clave coincide con un sensor del Datacenter de esa máquina, también lo alimenta (1 vez por minuto).

const crypto = require('node:crypto');
const M = require('./machines');
const DC = require('./datacenter');

const RANGES = { '1h': 3600, '6h': 6 * 3600, '12h': 12 * 3600, '24h': 86400, '48h': 2 * 86400, '7d': 7 * 86400, '30d': 30 * 86400 };
const RETENTION = 31 * 86400;
const MAX_METRICS = 64;
const MAX_POINTS = 360;
const FLUSH_MS = 15_000;
const STALE_SECONDS = 300;
const KEY_RE = /^[a-z0-9_][a-z0-9_.-]{0,62}$/;
const GROUP_WORDS = new Set(['datos', 'data', 'telemetria', 'telemetry', 'agente']);

const now = () => Math.floor(Date.now() / 1000);
const minuteOf = (ts) => ts - (ts % 60);

/** Unidad sugerida por el nombre de la métrica (se puede cambiar en el panel). */
// Métricas conocidas (alimentación de la Raspberry, v2.7): nombre, unidad y umbrales al crearse.
// bajo_voltaje = alarma del firmware (entrada < ~4,63 V); voltaje_entrada solo existe en la Pi 5.
const KNOWN = {
  voltaje_nucleo: { label: 'Voltaje del núcleo', unit: 'V' },
  bajo_voltaje: { label: 'Bajo voltaje (ahora)', unit: '', crit_high: 0.5 },
  bajo_voltaje_hist: { label: 'Bajo voltaje desde el arranque', unit: '', warn_high: 0.5 },
  voltaje_entrada: { label: 'Voltaje de entrada (5 V)', unit: 'V', warn_low: 4.9, crit_low: 4.75 },
};

function guessUnit(key) {
  const k = key.split('.').pop();
  if (KNOWN[k]) return KNOWN[k].unit;
  if (/^(bajo|baja|alarma|alerta|falla)_/.test(k)) return ''; // banderas 0/1
  if (/^(temp|temperatura|temperature|cpu_temp|t)$|_temp$|temp_/.test(k)) return '°C';
  if (/^(hum|humedad|humidity|rh)$/.test(k)) return '%';
  if (/^(v|volt|voltaje|voltage|vin|vout|tension)$|_v$|volt/.test(k)) return 'V';
  if (/(^|_)(cpu|mem|memoria|ram|disco|disk|bateria|battery|carga|load_pct|swap)(_pct|_porc)?$|pct$|porc$/.test(k)) return '%';
  if (/^(i|a|amp|amps|corriente|current)$|_a$|amp/.test(k)) return 'A';
  if (/^(w|watts|potencia|power|p)$|_w$|watt/.test(k)) return 'W';
  if (/kwh|energia|energy/.test(k)) return 'kWh';
  if (/^(hz|freq|frecuencia|frequency|f)$/.test(k)) return 'Hz';
  if (/rssi|dbm/.test(k)) return 'dBm';
  if (/ppm|co2|monoxido/.test(k)) return 'ppm';
  if (/uptime|segundos|seconds/.test(k)) return 's';
  return '';
}

const cleanSeg = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');

/** Valor numérico de una hoja: números, booleanos, "on/off", "true/false" y números como texto. */
function numeric(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (t === 'on' || t === 'true' || t === 'abierto' || t === 'online') return 1;
    if (t === 'off' || t === 'false' || t === 'cerrado' || t === 'offline') return 0;
    if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t)) return Number(t);
  }
  return null;
}

/**
 * Lecturas de un mensaje. Devuelve [{ key, value }] (vacío si no hay nada numérico).
 * topic ya validado: empieza con iit/<machineId>/.
 */
function parseMessage(machineId, topic, payload) {
  const rest = topic.slice(`iit/${machineId}/`.length).split('/').map(cleanSeg).filter(Boolean);
  while (rest.length && GROUP_WORDS.has(rest[rest.length - 1])) rest.pop();
  const base = rest.join('.');
  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload ?? '');
  const out = [];
  const push = (key, v) => {
    const n = numeric(v);
    if (n === null || !key || !KEY_RE.test(key)) return;
    out.push({ key, value: n });
  };
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const walk = (obj, prefix, depth) => {
      for (const [k, v] of Object.entries(obj)) {
        const seg = cleanSeg(k);
        if (!seg) continue;
        const key = prefix ? `${prefix}.${seg}` : seg;
        if (v && typeof v === 'object' && !Array.isArray(v)) { if (depth < 3) walk(v, key, depth + 1); } else push(key, v);
        if (out.length >= MAX_METRICS) return;
      }
    };
    walk(data, base, 0);
  } else if (!Array.isArray(data)) {
    push(base, data);
  }
  return out;
}

/** Estado por umbrales (mismo criterio que el Datacenter). */
function statusOf(m, v) {
  if (!Number.isFinite(v)) return 'ok';
  if (m.crit_high != null && v >= m.crit_high) return 'crit';
  if (m.crit_low != null && v <= m.crit_low) return 'crit';
  if (m.warn_high != null && v >= m.warn_high) return 'warn';
  if (m.warn_low != null && v <= m.warn_low) return 'warn';
  return 'ok';
}

/** Cómo se muestra una métrica: auto (lo decide el panel), medidor, número grande o gráfica. */
const WIDGETS = ['auto', 'medidor', 'numero', 'grafica'];

function metricView(m, live) {
  const value = live?.value ?? m.last_value;
  const ts = live?.ts ?? m.last_ts;
  return {
    key: m.key, label: m.label || m.key, unit: m.unit, topic: m.topic, hidden: !!m.hidden, position: m.position,
    warnLow: m.warn_low, warnHigh: m.warn_high, critLow: m.crit_low, critHigh: m.crit_high,
    status: m.status, value, ts, firstTs: m.first_ts, stale: ts ? now() - ts > STALE_SECONDS : true,
    // Tablero (v2.8): forma de mostrarla y si va al Tablero general
    widget: WIDGETS.includes(m.widget) ? m.widget : 'auto', gaugeMin: m.gauge_min ?? null, gaugeMax: m.gauge_max ?? null, featured: !!m.featured,
  };
}

class TelemetryService {
  /** @param o.notify (alert) => void — monitor de alertas del hub */
  constructor({ store, config = {}, notify = () => {}, log = console }) {
    this.store = store;
    this.config = config;
    this.notify = notify;
    this.log = log;
    this.live = new Map();      // `${machine}\n${key}` → { value, ts }
    this.buckets = new Map();   // `${machine}\n${key}` → { ts(minuto), sum, n, min, max }
    this.dcSent = new Map();    // `${machine}\n${dcKey}` → último envío al Datacenter (s)
    this.seen = new Map();      // machine → última publicación (s)
    this.warned = new Set();    // máquinas a las que ya se avisó el límite de métricas
    this.broker = null;
    this.timer = null;
    this.stats = { messages: 0, readings: 0, ignored: 0 };
    this.onChange = () => {}; // (machineId) al activar, rotar o desactivar: avisa al agente del equipo
  }

  start() {
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref?.();
    this.pruneTimer = setInterval(() => this.store.pruneTmSamples(now() - RETENTION), 3600_000);
    this.pruneTimer.unref?.();
  }

  stop() { clearInterval(this.timer); clearInterval(this.pruneTimer); this.flush(true); }

  /** Validación de la conexión MQTT: usuario = id de la máquina, contraseña = clave MQTT. */
  authenticate(username, password) {
    const d = this.store.getTmDevice(username);
    if (!d || !d.enabled) return null;
    const m = this.store.getMachine(username);
    if (!m || !m.enabled) return null;
    return M.tokenMatches(password, d.secret_hash) ? { user: m.id } : null;
  }

  /** Genera (o rota) la clave MQTT del equipo y la devuelve una sola vez. */
  rotateSecret(machineId) {
    const secret = M.newToken();
    this.store.setTmSecret(machineId, M.hashToken(secret));
    for (const s of this.broker?.sessions || []) if (s.user === machineId) s.socket.destroy(); // la clave vieja deja de servir
    this.onChange(machineId);
    return secret;
  }

  disable(machineId) {
    this.store.setTmEnabled(machineId, false);
    for (const s of this.broker?.sessions || []) if (s.user === machineId) s.socket.destroy();
    this.onChange(machineId);
  }

  /** Clave del túnel privado stcp "mqtt" del hub (la comparten los equipos con telemetría activa). */
  tunnelSecret() {
    let t = this.store.getSetting('mqtt_tunnel');
    if (!t?.sk) { t = { sk: crypto.randomBytes(24).toString('base64url') }; this.store.putSetting('mqtt_tunnel', t); }
    return t.sk;
  }

  /** Mensaje recibido por el broker (ya autenticado y dentro de iit/<id>/). */
  onPublish(session, msg) {
    if (msg.will) return; // el "último deseo" (estado offline) no es una lectura
    this.ingest(session.user, msg.topic, msg.payload);
  }

  ingest(machineId, topic, payload, ts = now()) {
    this.stats.messages++;
    const readings = parseMessage(machineId, topic, payload);
    if (!readings.length) { this.stats.ignored++; return []; }
    const m = this.store.getMachine(machineId);
    if (!m) return [];
    this.seen.set(machineId, ts);
    const out = [];
    for (const r of readings) {
      let metric = this.store.getTmMetric(machineId, r.key);
      if (!metric) {
        if (this.store.countTmMetrics(machineId) >= MAX_METRICS) {
          if (!this.warned.has(machineId)) {
            this.warned.add(machineId);
            this.store.event(machineId, 'telemetria_limite', `más de ${MAX_METRICS} métricas: se ignoran las nuevas (${r.key})`, 3600);
          }
          continue;
        }
        metric = this.store.createTmMetric({ machineId, key: r.key, label: '', unit: guessUnit(r.key), topic, ts });
        const known = KNOWN[r.key.split('.').pop()];
        if (known) {
          const { unit, ...f } = known;
          metric = this.store.updateTmMetric(machineId, r.key, f);
        }
        this.store.event(machineId, 'metrica_nueva', `${r.key}${metric.unit ? ` (${metric.unit})` : ''} · ${topic}`, 0);
      }
      const id = `${machineId}\n${r.key}`;
      this.live.set(id, { value: r.value, ts });
      const minute = minuteOf(ts);
      let b = this.buckets.get(id);
      if (b && b.ts !== minute) { this.#saveBucket(machineId, r.key, b); b = null; }
      if (!b) { b = { ts: minute, sum: 0, n: 0, min: r.value, max: r.value }; this.buckets.set(id, b); }
      b.sum += r.value; b.n++; b.min = Math.min(b.min, r.value); b.max = Math.max(b.max, r.value);

      const status = statusOf(metric, r.value);
      if (status !== metric.status) {
        this.store.updateTmMetric(machineId, r.key, { status, last_value: r.value, last_ts: ts });
        const who = { id: m.id, name: m.name, client: m.client };
        const info = { key: r.key, label: metric.label || r.key, unit: metric.unit };
        if (status === 'crit') this.notify({ type: 'tm_alert', at: ts, metric: info, value: r.value, machine: who });
        else if (metric.status === 'crit') this.notify({ type: 'tm_ok', at: ts, metric: info, value: r.value, machine: who });
      }
      this.#toDatacenter(m, r, ts);
      out.push({ key: r.key, value: r.value, status });
      this.stats.readings++;
    }
    return out;
  }

  #saveBucket(machineId, key, b) {
    try { this.store.putTmSample(machineId, key, b.ts, b); } catch (e) { this.log.error?.(`telemetría: ${e.message}`); }
  }

  /** Si hay un sensor del Datacenter con esa clave en la máquina, se alimenta (máx. una lectura por minuto). */
  #toDatacenter(machine, r, ts) {
    const dcKey = DC.slug(r.key);
    const id = `${machine.id}\n${dcKey}`;
    if ((this.dcSent.get(id) || 0) > ts - 60) return;
    const s = this.store.getDcSensorByKey(machine.id, dcKey);
    if (!s || !s.enabled || !DC.NUMERIC.has(s.kind)) return;
    this.dcSent.set(id, ts);
    try { DC.ingest(this.store, machine, { readings: [{ key: dcKey, value: r.value, ts }] }, { notify: this.notify }); } catch {}
  }

  /** Guarda últimos valores y los minutos cerrados (o todos con force). */
  flush(force = false) {
    const t = now();
    const cur = minuteOf(t);
    for (const [id, b] of this.buckets) {
      const [machineId, key] = id.split('\n');
      if (force || b.ts < cur) { this.#saveBucket(machineId, key, b); this.buckets.delete(id); }
    }
    for (const [id, l] of this.live) {
      const [machineId, key] = id.split('\n');
      if (l.saved) continue;
      try { this.store.updateTmMetric(machineId, key, { last_value: l.value, last_ts: l.ts }); } catch {}
      l.saved = true;
    }
    for (const [machineId, ts] of this.seen) { try { this.store.touchTmDevice(machineId, ts); } catch {} }
  }

  lastSeen(machineId) { return this.seen.get(machineId) ?? this.store.getTmDevice(machineId)?.last_seen ?? null; }

  metrics(machineId) {
    return this.store.listTmMetrics(machineId).map((m) => metricView(m, this.live.get(`${machineId}\n${m.key}`)));
  }

  /** Serie de una métrica en un rango: puntos [ts, prom, mín, máx], reducidos a MAX_POINTS. Incluye el minuto en curso. */
  series(machineId, key, rangeSec, to = now()) {
    const from = to - rangeSec;
    const rows = this.store.tmSamples(machineId, key, from, to);
    const b = this.buckets.get(`${machineId}\n${key}`);
    if (b && b.ts >= from) {
      const last = rows[rows.length - 1];
      if (last && last.ts === b.ts) {
        const n = last.n + b.n;
        rows[rows.length - 1] = { ts: b.ts, avg: (last.avg * last.n + b.sum) / n, min: Math.min(last.min, b.min), max: Math.max(last.max, b.max), n };
      } else rows.push({ ts: b.ts, avg: b.sum / b.n, min: b.min, max: b.max, n: b.n });
    }
    const step = Math.max(60, Math.ceil(rangeSec / MAX_POINTS / 60) * 60);
    if (step === 60) return { from, to, step, points: rows.map((r) => [r.ts, round(r.avg), round(r.min), round(r.max)]) };
    const groups = new Map();
    for (const r of rows) {
      const g = r.ts - (r.ts % step);
      const x = groups.get(g) || { sum: 0, n: 0, min: Infinity, max: -Infinity };
      x.sum += r.avg * r.n; x.n += r.n; x.min = Math.min(x.min, r.min); x.max = Math.max(x.max, r.max);
      groups.set(g, x);
    }
    return { from, to, step, points: [...groups].map(([ts, x]) => [ts, round(x.sum / x.n), round(x.min), round(x.max)]) };
  }

  /** Borra la métrica y su historial (vuelve a aparecer si el equipo la sigue enviando). */
  deleteMetric(machineId, key) {
    const id = `${machineId}\n${key}`;
    this.live.delete(id); this.buckets.delete(id);
    return this.store.deleteTmMetric(machineId, key);
  }
}

const round = (v) => Math.round(v * 1000) / 1000;

module.exports = {
  KNOWN, WIDGETS, TelemetryService, parseMessage, guessUnit, statusOf, metricView, numeric, RANGES, MAX_METRICS, KEY_RE, STALE_SECONDS };
