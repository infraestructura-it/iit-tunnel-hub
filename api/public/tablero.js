'use strict';
// Ventana Tablero (v2.8): indicadores de toda la operación en tarjetas estilo KPI (medidores, números
// grandes con variación, barras, líneas y actividad). Modo TV: pantalla completa, sin barra, con reloj.
// Datos: GET /api/tablero (misma sesión del panel; respeta la visibilidad por cliente).

const K = window.IITKpi;
const { esc, num } = K;
const $ = (s, el = document) => el.querySelector(s);
const REFRESH = 15_000;

const st = { me: null, data: null, timer: null };

async function api(method, path) {
  const opt = { method, headers: {}, credentials: 'same-origin' };
  let token = null;
  try { token = sessionStorage.getItem('iit-hub-admin-token'); } catch {}
  if (token) opt.headers.Authorization = 'Bearer ' + token;
  const r = await fetch('/api' + path, opt);
  if (r.status === 401) { document.body.innerHTML = '<div class="tb-login">Inicie sesión en el panel y vuelva a abrir el Tablero.</div>'; throw new Error('sin sesión'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('error ' + r.status));
  return d;
}

const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const dayLabel = (iso) => { const [y, m, d] = iso.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d, 12)); return `${DIAS[dt.getUTCDay()]} ${d}`; };
function rel(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}

// Actividad: texto e ícono (símbolos básicos: la TV o la Raspberry pueden no tener fuente de emojis)
const FEED = {
  falla_abierta: ['!', 'crit', 'Falla abierta'],
  falla_resuelta: ['✓', 'ok', 'Falla resuelta'],
  desconectada: ['✕', 'crit', 'Equipo desconectado'],
  reconectada: ['↻', 'ok', 'Equipo reconectado'],
  sesion_remota: ['⇄', 'info', 'Sesión remota'],
  gpio_salida: ['⏻', 'info', 'Salida accionada'],
  gpio_local: ['⏻', 'info', 'Acción en el panel local'],
  snmp_alerta: ['!', 'warn', 'Alerta SNMP'],
  snmp_normal: ['✓', 'ok', 'SNMP normalizado'],
  servidor_caido: ['✕', 'crit', 'Servidor de túneles caído'],
  servidor_recuperado: ['✓', 'ok', 'Servidor de túneles recuperado'],
  respaldo_fallido: ['!', 'crit', 'Respaldo fallido'],
  telemetria_activada: ['◆', 'info', 'Telemetría activada'],
  matter_accion: ['⏻', 'info', 'Dispositivo Matter accionado'],
  matter_emparejado: ['+', 'ok', 'Dispositivo Matter agregado'],
  matter_sin_respuesta: ['!', 'warn', 'Dispositivo Matter sin respuesta'],
  protocolo_escritura: ['✎', 'info', 'Escritura Modbus'],
  protocolo_sin_respuesta: ['!', 'warn', 'Equipo de campo sin respuesta'],
  terminal_protocolo: ['⇋', 'info', 'Terminal Telnet/serie'],
  bacnet_escritura: ['✎', 'info', 'Escritura BACnet'],
  knx_escritura: ['✎', 'info', 'Telegrama KNX enviado'],
  monitor_knx: ['⇋', 'info', 'Monitor de bus KNX'],
  cita_creada: ['◷', 'info', 'Cita programada'],
};
const ALERT_COLOR = { machine_offline: '#fb7185', tm_alert: '#22d3ee', dc_alert: '#a78bfa', snmp_alert: '#fbbf24', gpio_alerta: '#34f5a4', matter_alert: '#c084fc', proto_alert: '#f97316', server_down: '#fb7185', backup_failed: '#fbbf24' };

// ---------- tarjetas ----------

function cardHoy(d) {
  const e = d.equipos; const f = d.fallas;
  const disp = e.disponibilidad;
  const dispStatus = disp.hoy == null ? 'off' : disp.hoy >= 99 ? 'ok' : disp.hoy >= 95 ? 'warn' : 'crit';
  const [mv, mu] = K.durParts(f.mttr.actual);
  return `<section class="kcard tb-hoy">
    <h3>Hoy <small>${esc(d.today)}</small></h3>
    <div class="tb-sub-title">Disponibilidad de los equipos</div>
    ${K.gauge({ value: disp.hoy, min: 80, max: 100, unit: '%', text: disp.hoy == null ? '—' : num(disp.hoy, 1), status: dispStatus === 'off' ? 'off' : dispStatus === 'ok' ? 'ok' : dispStatus, label: 'Disponibilidad hoy', thresholds: { critLow: 95, warnLow: 99 } })}
    <div class="tb-under">${disp.hoy == null ? '<span class="kd none">se mide cada minuto desde ahora</span>' : K.delta(disp.hoy, disp.ayer, { mode: 'pp', better: 'up' })}</div>
    <div class="kfill">
      ${K.big({ value: `${e.enLinea}/${e.habilitados}`, label: 'Equipos en línea', cls: e.fueraTotal ? 'warn' : '', sub: e.fueraTotal ? `<span class="kd bad">${e.fueraTotal} fuera de línea</span>` : '<span class="kd good">todos conectados</span>' })}
      ${K.big({ value: mv, unit: mu, label: 'Resolución promedio de fallas', sub: K.delta(f.mttr.actual, f.mttr.anterior, { better: 'down', vs: 'vs. semana anterior' }) })}
    </div>
  </section>`;
}

function cardAlertas(d) {
  const a = d.alertas;
  return `<section class="kcard tb-alertas">
    <h3>Alertas por tipo <small>7 días · ${a.semana}</small></h3>
    ${K.bars(a.porTipo.map((x) => ({ label: x.etiqueta, n: x.n, color: ALERT_COLOR[x.tipo] })), { empty: 'Sin alertas esta semana' })}
    <div class="tb-under tb-mini">${K.big({ value: String(a.hoy), label: 'alertas hoy', cls: 'small', sub: K.delta(a.hoy, a.ayer, { better: 'down' }) })}</div>
  </section>`;
}

function cardActividad(d) {
  if (!d.actividad) {
    // el cliente no ve la bitácora: se le muestran sus equipos fuera de línea
    return cardFuera(d, 'tb-actividad');
  }
  const items = d.actividad.slice(0, 7).map((e) => {
    const [ic, cls, txt] = FEED[e.kind] || ['•', 'info', e.kind];
    return `<li><span class="tb-ic ${cls}">${ic}</span><div><div class="tb-feed-t">${esc(txt)}${e.machine ? ` · <b>${esc(e.machine)}</b>` : ''}</div>
      ${e.detail ? `<div class="tb-feed-d">${esc(e.detail)}</div>` : ''}<div class="tb-feed-w">${rel(e.ts)}${e.actor ? ` · ${esc(e.actor)}` : ''}</div></div></li>`;
  }).join('');
  return `<section class="kcard tb-actividad"><h3>Actividad reciente <small>7 días</small></h3>
    ${items ? `<ul class="tb-feed">${items}</ul>` : '<div class="kempty">Sin actividad esta semana</div>'}</section>`;
}

function cardFallas(d) {
  const f = d.fallas;
  return `<section class="kcard tb-fallas"><h3>Fallas <a href="/" title="Gestionar en el panel">ver →</a></h3>
    <div class="kfill">
      ${K.big({ value: String(f.abiertas), label: 'Abiertas', cls: f.abiertas ? 'warn' : 'ok', sub: f.enProceso ? `<span class="kd none">${f.enProceso} en proceso</span>` : '' })}
      <div class="tb-two">
        ${K.big({ value: String(f.nuevasHoy), label: 'Nuevas hoy', cls: 'small', sub: K.delta(f.nuevasHoy, f.nuevasAyer, { better: 'down' }) })}
        ${K.big({ value: String(f.resueltasHoy), label: 'Resueltas hoy', cls: 'small', sub: K.delta(f.resueltasHoy, f.resueltasAyer, { better: 'up' }) })}
      </div>
    </div></section>`;
}

function cardTendencia(d) {
  const labels = d.fallas.dias.map((x) => dayLabel(x.day));
  const disp = d.equipos.disponibilidad.dias;
  return `<section class="kcard tb-tendencia">
    <h3>Fallas y alertas · últimos 7 días</h3>
    <div class="tb-chart">${K.lines({ labels, series: [
      { name: 'Nuevas', color: '#22d3ee', values: d.fallas.dias.map((x) => x.nuevas) },
      { name: 'Resueltas', color: '#fbbf24', values: d.fallas.dias.map((x) => x.resueltas) },
      { name: 'Alertas', color: '#a78bfa', values: d.alertas.dias.map((x) => x.n) },
    ] })}</div>
    <div class="tb-strip">${disp.map((x) => `<div title="Disponibilidad ${esc(x.day)}"><b class="${x.pct == null ? 'off' : x.pct >= 99 ? 'ok' : x.pct >= 95 ? 'warn' : 'crit'}">${x.pct == null ? '—' : num(x.pct, 1) + '%'}</b><span>${esc(dayLabel(x.day))}</span></div>`).join('')}</div>
  </section>`;
}

function cardDatacenter(d) {
  const c = d.datacenter;
  if (!c.total) return `<section class="kcard tb-dc"><h3>Datacenter</h3><div class="kempty">Sin sensores registrados</div></section>`;
  const okPct = (c.ok / c.total) * 100;
  return `<section class="kcard tb-dc"><h3>Datacenter <a href="datacenter.html" target="_blank" rel="noopener">abrir →</a></h3>
    <div class="tb-dc-row">
      <div class="tb-dc-g">${K.gauge({ value: okPct, min: 0, max: 100, unit: '%', text: num(okPct, 0), status: c.crit ? 'crit' : c.warn ? 'warn' : 'ok', label: 'Sensores en normal' })}<div class="tb-cap">sensores en normal</div></div>
      <div class="tb-dc-n">
        <span class="kpill crit">${c.crit} crítico</span><span class="kpill warn">${c.warn} aviso</span><span class="kpill ok">${c.ok} normal</span><span class="kpill off">${c.sin_datos} sin datos</span>
      </div>
    </div>
    ${c.peores.length ? `<ul class="tb-list">${c.peores.slice(0, 3).map((s) => `<li><span class="tb-ic ${s.status === 'sin_datos' ? 'off' : s.status}">${s.status === 'sin_datos' ? '?' : '!'}</span><span class="tb-list-t">${esc(s.name)}<small>${esc(s.machine)}</small></span><b>${s.value == null ? '—' : esc(num(s.value)) + ' ' + esc(s.unit)}</b></li>`).join('')}</ul>` : ''}
  </section>`;
}

function cardSesiones(d) {
  const s = d.sesiones;
  if (!s) return '';
  return `<section class="kcard tb-sesiones"><h3>Sesiones remotas <small>7 días</small></h3>
    ${K.big({ value: String(s.semana), label: 'escritorios y terminales abiertos', sub: K.delta(s.semana, s.anterior, { better: 'none', vs: 'vs. semana anterior' }) })}
    <div class="tb-spark">${s.dias.map((x) => { const top = Math.max(1, ...s.dias.map((y) => y.n)); return `<i style="height:${Math.max(4, (x.n / top) * 100)}%" title="${esc(dayLabel(x.day))}: ${x.n}"></i>`; }).join('')}</div>
  </section>`;
}

function cardFuera(d, extra = '') {
  const e = d.equipos;
  return `<section class="kcard tb-fuera ${extra}"><h3>Equipos fuera de línea <small>${e.fueraTotal}</small></h3>
    ${e.fuera.length ? `<ul class="tb-list">${e.fuera.map((m) => `<li><span class="tb-ic crit">✕</span><span class="tb-list-t">${esc(m.name)}<small>${esc(m.client || 'Sin cliente')}</small></span><b>${m.since ? esc(K.dur(d.at - m.since)) : '—'}</b></li>`).join('')}</ul>`
      : `<div class="kempty">${e.frps ? 'Todos los equipos están en línea' : 'El servidor de túneles no responde'}</div>`}
  </section>`;
}

function cardClientes(d) {
  return `<section class="kcard tb-clientes"><h3>Fallas abiertas por cliente</h3>
    ${K.bars(d.fallas.porCliente.map((x) => ({ label: x.cliente, n: x.n, color: '#fb7185' })), { empty: 'No hay fallas abiertas' })}</section>`;
}

function cardTelemetria(d) {
  const t = d.telemetria;
  const tiles = t.destacadas.map((m) => K.metricTile(m, { sub: `${esc(m.machine)}${m.client ? ' · ' + esc(m.client) : ''}`, attrs: `data-tm="${esc(m.machineId)}" role="link" tabindex="0" title="Abrir en Telemetría"` })).join('');
  return `<section class="tb-tm">
    <div class="tb-tm-head"><h3>Telemetría destacada</h3>
      <span>${t.criticas ? `<span class="kpill crit">${t.criticas} en crítico</span>` : ''}${t.avisos ? ` <span class="kpill warn">${t.avisos} en aviso</span>` : ''}${!t.criticas && !t.avisos && t.metricas ? '<span class="kpill ok">todo en rango</span>' : ''}</span></div>
    ${tiles ? `<div class="tb-tm-grid">${tiles}</div>` : `<div class="kcard kempty">Marque métricas con ☆ <b>Destacar en el Tablero</b> en la ventana Telemetría para verlas aquí.</div>`}
  </section>`;
}

// ---------- render ----------

function render() {
  const d = st.data;
  document.body.classList.toggle('cliente', !d.actividad);
  $('#tb-grid').innerHTML = [cardHoy(d), cardAlertas(d), cardActividad(d), cardFallas(d), cardTendencia(d), cardDatacenter(d), cardSesiones(d),
    d.actividad ? cardFuera(d) : '', cardClientes(d), cardTelemetria(d)].join('');
  $('#tb-foot-meta').textContent = `v${d.version} · actualizado ${new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}

async function load() {
  $('#tb-status').textContent = 'actualizando…';
  try {
    st.data = await api('GET', '/tablero');
    render();
    $('#tb-status').textContent = 'actualizado ' + new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { $('#tb-status').textContent = e.message; }
}

function clock() { $('#tb-clock').textContent = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false }); }

function setTv(on) {
  document.body.classList.toggle('tv', on);
  const u = new URL(location.href);
  if (on) u.searchParams.set('tv', '1'); else u.searchParams.delete('tv');
  history.replaceState(null, '', u);
}

$('#tb-tv').addEventListener('click', async () => {
  setTv(true);
  try { await document.documentElement.requestFullscreen?.(); } catch {}
});
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && document.body.classList.contains('tv') && !new URLSearchParams(location.search).has('kiosco')) setTv(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('tv')) setTv(false); });
$('#tb-refresh').addEventListener('click', load);
document.addEventListener('click', (e) => {
  const tm = e.target.closest('[data-tm]');
  if (tm) window.open(`telemetria.html?m=${encodeURIComponent(tm.dataset.tm)}`, '_blank', 'noopener');
});

(async function start() {
  const q = new URLSearchParams(location.search);
  if (q.has('tv') || q.has('kiosco')) setTv(true);
  clock(); setInterval(clock, 10_000);
  await load();
  st.timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH);
}());
