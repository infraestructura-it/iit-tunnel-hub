'use strict';
// Ventana Telemetría (v2.1): gráficas de lo que cada equipo publica por MQTT en iit/<equipo>/…
// Usa la sesión del panel (misma cookie). Lista de equipos por Grupo › Cliente; tarjetas por métrica
// con mini gráfica; gráfica grande con banda mín–máx y umbrales; activar/rotar la clave MQTT.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const RANGES = [['1h', '1 h'], ['6h', '6 h'], ['24h', '24 h'], ['7d', '7 días'], ['30d', '30 días']];
const STALE = 300;

const st = { me: null, devices: [], groups: [], clients: [], sel: null, range: '6h', series: {}, metric: null, mRange: '24h', timer: null, seriesAt: 0 };

const prefs = (() => {
  const KEY = 'iit-telemetria';
  let v = {};
  try { v = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
  return { get: (k, d) => (v[k] === undefined ? d : v[k]), set: (k, val) => { v[k] = val; try { localStorage.setItem(KEY, JSON.stringify(v)); } catch {} } };
})();

async function api(method, path, body) {
  const opt = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  if (method !== 'GET') opt.headers['X-Requested-With'] = 'iit-panel';
  let token = null;
  try { token = sessionStorage.getItem('iit-hub-admin-token'); } catch {}
  if (token) opt.headers.Authorization = 'Bearer ' + token;
  const r = await fetch('/api' + path, opt);
  if (r.status === 401) { document.body.innerHTML = '<div class="tm-login">Inicie sesión en el panel y vuelva a abrir Telemetría.</div>'; throw new Error('sin sesión'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('error ' + r.status));
  return d;
}

const role = () => st.me?.user?.role || 'admin';
const isStaff = () => role() !== 'cliente';
function toast(msg, err) {
  const t = $('#tm-toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3500);
}
function rel(ts) {
  if (!ts) return 'nunca';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
const fmt = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('es-CO') : String(+Number(v).toFixed(2))));
// banderas 0/1 de la Raspberry (alarma de bajo voltaje del firmware)
const FLAG = /(^|\.)bajo_voltaje(_hist)?$/;
const fmtMetric = (m) => (FLAG.test(m.key) && (m.value === 0 || m.value === 1) ? (m.value ? 'SÍ' : 'No') : fmt(m.value));

/** Resumen de alimentación de una Raspberry (v2.7) a partir de sus métricas de vcgencmd. */
function powerChip(metrics) {
  const get = (k) => metrics.find((m) => m.key === k || m.key.endsWith('.' + k));
  const now = get('bajo_voltaje'); const hist = get('bajo_voltaje_hist');
  const vin = get('voltaje_entrada'); const core = get('voltaje_nucleo');
  if (!now && !vin && !core) return '';
  const volts = vin ? `entrada ${fmt(vin.value)} V` : core ? `núcleo ${fmt(core.value)} V` : '';
  let cls = 'ok', txt = 'Alimentación correcta';
  if (now?.value === 1) { cls = 'crit'; txt = 'Bajo voltaje ahora: revise la fuente y el cable'; }
  else if (vin && vin.status !== 'ok') { cls = vin.status; txt = 'Voltaje de entrada bajo'; }
  else if (hist?.value === 1) { cls = 'warn'; txt = 'Hubo bajo voltaje desde el arranque'; }
  return `<div class="tm-power ${cls}" title="Medido por el firmware de la Raspberry (vcgencmd). La Pi 2, 3 y 4 solo detectan si la entrada baja de ~4,63 V; la Pi 5 mide la entrada de 5 V.">⚡ ${txt}${volts ? ` · ${volts}` : ''}</div>`;
}
const devState = (d) => (!d.enabled ? 'off' : d.online ? 'on' : d.lastSeen && Date.now() / 1000 - d.lastSeen < STALE ? 'on' : d.metrics.length ? 'stale' : 'wait');
const STATE_TXT = { on: 'Enviando', stale: 'Sin datos recientes', wait: 'Esperando datos', off: 'Telemetría apagada' };

// ---------- carga ----------

async function load() {
  $('#tm-status').textContent = 'actualizando…';
  try {
    const [devices, groups, clients] = await Promise.all([api('GET', '/telemetry'), api('GET', '/groups').catch(() => []), api('GET', '/clients').catch(() => [])]);
    Object.assign(st, { devices, groups, clients });
    if (!st.sel || !devices.some((d) => d.machineId === st.sel)) {
      const want = new URLSearchParams(location.search).get('m') || prefs.get('equipo');
      st.sel = (devices.find((d) => d.machineId === want) || devices.find((d) => d.metrics.length) || devices[0])?.machineId || null;
    }
    renderList();
    renderMain();
    if (Date.now() - st.seriesAt > 55_000) await loadSeries();
    $('#tm-status').textContent = 'actualizado ' + new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { $('#tm-status').textContent = e.message; }
}

async function loadSeries() {
  const d = cur();
  if (!d || !d.metrics.length) return;
  const keys = d.metrics.map((m) => m.key);
  const out = {};
  for (let i = 0; i < keys.length; i += 8) {
    const r = await api('GET', `/telemetry/${encodeURIComponent(d.machineId)}/series?range=${st.range}&keys=${encodeURIComponent(keys.slice(i, i + 8).join(','))}`);
    Object.assign(out, r.series);
  }
  st.series = out;
  st.seriesAt = Date.now();
  // los números grandes muestran la variación del rango: se vuelven a dibujar con la serie
  if (document.querySelector('.tm-kpis .kt-numero')) renderMain();
  for (const [k, s] of Object.entries(out)) {
    const el = document.querySelector(`[data-spark="${CSS.escape(k)}"]`);
    if (el) el.innerHTML = spark(s.points, d.metrics.find((m) => m.key === k));
  }
}

const cur = () => st.devices.find((d) => d.machineId === st.sel) || null;

// ---------- lista de equipos (Grupo › Cliente) ----------

function renderList() {
  const q = $('#tm-search').value.trim().toLowerCase();
  const only = $('#tm-only-active').checked;
  const list = st.devices.filter((d) => (!only || d.configured || d.metrics.length)
    && (!q || [d.name, d.client, d.machineId, ...d.metrics.map((m) => m.label + ' ' + m.key)].some((x) => (x || '').toLowerCase().includes(q))));
  const clientOf = (d) => st.clients.find((c) => c.id === d.clientId);
  const groupOf = (d) => st.groups.find((g) => g.id === clientOf(d)?.group_id) || null;
  const sections = new Map();
  for (const d of list) {
    const g = groupOf(d);
    const gk = g ? g.id : '~';
    if (!sections.has(gk)) sections.set(gk, { g, items: [] });
    sections.get(gk).items.push(d);
  }
  const order = [...st.groups.map((g) => g.id), '~'].filter((k) => sections.has(k));
  const row = (d) => {
    const s = devState(d);
    const crit = d.metrics.filter((m) => m.status === 'crit').length;
    const warn = d.metrics.filter((m) => m.status === 'warn').length;
    return `<button class="tm-dev ${d.machineId === st.sel ? 'active' : ''}" data-dev="${esc(d.machineId)}">
      <span class="tm-dot ${s}" title="${STATE_TXT[s]}"></span>
      <span class="tm-dev-name">${esc(d.name)}<small>${esc(d.client || 'Sin cliente')}</small></span>
      <span class="tm-dev-meta">${crit ? `<b class="crit">${crit}</b>` : ''}${warn ? `<b class="warn">${warn}</b>` : ''}${d.metrics.length ? `<i>${d.metrics.length}</i>` : ''}</span>
    </button>`;
  };
  $('#tm-devices').innerHTML = order.map((k) => {
    const { g, items } = sections.get(k);
    return `<div class="tm-group" style="--g:${esc(g?.color || 'var(--dim)')}">
      ${st.groups.length ? `<div class="tm-group-head"><span class="gdot"></span>${esc(g ? g.name : 'Sin grupo')}</div>` : ''}
      ${items.sort((a, b) => (a.client || '~').localeCompare(b.client || '~', 'es') || a.name.localeCompare(b.name, 'es')).map(row).join('')}
    </div>`;
  }).join('') || '<div class="tm-none">No hay equipos.</div>';
}

// ---------- panel del equipo ----------

function renderMain() {
  const d = cur();
  const main = $('#tm-main');
  if (!d) { main.innerHTML = '<div class="tm-empty">No hay equipos visibles para su usuario.</div>'; return; }
  const s = devState(d);
  const conns = d.connections || [];
  const via = conns.length ? conns.map((c) => (c.transport === 'tls' ? 'TLS' : 'túnel')).filter((v, i, a) => a.indexOf(v) === i).join(' + ') : '';
  const head = `<div class="tm-head">
    <div>
      <h1><span class="tm-dot ${s}"></span>${esc(d.name)}</h1>
      <div class="sub">${esc(d.client || 'Sin cliente')} · <code>${esc(d.machineId)}</code> · ${STATE_TXT[s]}${d.lastSeen ? ` · último dato ${rel(d.lastSeen)}` : ''}${via ? ` · conectado por ${via}` : ''}</div>
      ${powerChip(d.metrics || [])}
    </div>
    <div class="actions staff-only">
      ${!d.configured ? '<button class="btn primary small" data-act="enable">Activar telemetría</button>'
        : !d.enabled ? '<button class="btn primary small" data-act="enable">Reactivar (clave nueva)</button>'
        : `<button class="btn small" data-act="howto">${role() === 'admin' ? 'Instalar en el equipo' : 'Cómo conectar'}</button><button class="btn small" data-act="rotate">Rotar clave</button><button class="btn small danger" data-act="disable">Desactivar</button>`}
    </div>
  </div>`;
  let body;
  if (!d.configured && isStaff()) {
    body = `<div class="tm-intro">
      <h3>Este equipo todavía no envía telemetría</h3>
      <p>Al activarla, el hub crea un usuario MQTT para <b>${esc(d.machineId)}</b> con una clave propia. El equipo publica en <code>iit/${esc(d.machineId)}/…</code> y aquí aparecen sus gráficas solas, una por cada valor que envíe.</p>
      <ul>
        <li><b>Por el túnel privado</b> (recomendado): el equipo publica en <code>127.0.0.1:1883</code>; frpc lo lleva al hub sin abrir puertos.</li>
        <li><b>Directo con TLS</b>: al dominio del hub en el puerto 8883, para equipos sin frpc.</li>
      </ul>
      <button class="btn primary" data-act="enable">Activar telemetría</button>
      ${role() === 'admin' ? '<div class="hint" style="margin-top:10px">Le daremos un solo comando para pegar en el equipo: deja todo instalado.</div>' : ''}
    </div>`;
  } else if (!d.metrics.length) {
    body = `<div class="tm-empty">${d.enabled ? 'Esperando el primer dato del equipo…' : 'La telemetría de este equipo está apagada.'}${d.enabled && isStaff() ? '<br><button class="btn small" data-act="howto" style="margin-top:12px">Ver cómo conectarlo</button>' : ''}</div>`;
  } else {
    // Tablero (v2.8): medidores y números grandes arriba (estilo KPI); el resto, tarjetas con gráfica
    const ms = d.metrics.filter((m) => isStaff() || !m.hidden);
    const kpis = ms.filter((m) => IITKpi.widgetOf(m) !== 'grafica');
    const rest = ms.filter((m) => IITKpi.widgetOf(m) === 'grafica');
    const rl = (RANGES.find(([k]) => k === st.range) || [, st.range])[1];
    body = (kpis.length ? `<div class="tm-kpis">${kpis.map((m) => tile(m, rl)).join('')}</div>` : '')
      + (rest.length ? `<div class="tm-grid">${rest.map((m) => card(m)).join('')}</div>` : '');
  }
  main.innerHTML = head + body;
}

/** Tarjeta KPI (medidor o número grande) de una métrica. La variación es contra el inicio del rango elegido. */
function tile(m, rl) {
  const pts = st.series[m.key]?.points || [];
  const prev = pts.length > 1 ? pts[0][1] : undefined;
  const marks = `${m.featured ? '<span class="tm-pill star" title="Destacada en el Tablero general">☆</span>' : ''}${m.hidden ? '<span class="tm-pill" title="Oculta para el cliente">oculta</span>' : ''}`;
  return IITKpi.metricTile(m, {
    prev, vs: `en ${rl}`,
    marks,
    foot: `<code>${esc(m.key)}</code><span>${rel(m.ts)}</span>`,
    attrs: `data-metric="${esc(m.key)}" role="button" tabindex="0" title="Ver historial y ajustes"`,
  });
}

function card(m) {
  const pts = st.series[m.key]?.points || [];
  return `<button class="tm-card ${m.status} ${m.stale ? 'stale' : ''}" data-metric="${esc(m.key)}">
    <div class="tm-card-head"><span class="tm-label">${esc(m.label)}</span>${m.featured ? '<span class="tm-pill star" title="Destacada en el Tablero general">☆</span>' : ''}${m.hidden ? '<span class="tm-pill" title="Oculta para el cliente">oculta</span>' : ''}${m.status !== 'ok' ? `<span class="tm-pill ${m.status}">${m.status === 'crit' ? 'crítico' : 'aviso'}</span>` : ''}</div>
    <div class="tm-value">${fmtMetric(m)}<small>${esc(m.unit)}</small></div>
    <div class="tm-spark" data-spark="${esc(m.key)}">${spark(pts, m)}</div>
    <div class="tm-card-foot"><code>${esc(m.key)}</code><span>${rel(m.ts)}</span></div>
  </button>`;
}

const COLOR = { ok: '#22d3ee', warn: '#fbbf24', crit: '#fb7185' };

function spark(points, m) {
  if (!points || points.length < 2) return '<div class="tm-spark-empty">reuniendo datos…</div>';
  const W = 240, H = 46;
  const vals = points.map((p) => p[1]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x0 = points[0][0], x1 = points[points.length - 1][0];
  const sx = (t) => ((t - x0) / (x1 - x0 || 1)) * W;
  const sy = (v) => H - 3 - ((v - lo) / (hi - lo)) * (H - 6);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p[0]).toFixed(1)} ${sy(p[1]).toFixed(1)}`).join('');
  const c = COLOR[m?.status] || COLOR.ok;
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${d}L${W} ${H}L0 ${H}Z" fill="${c}" opacity=".08"/>
    <path d="${d}" fill="none" stroke="${c}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}

/** Gráfica grande: banda mín–máx, promedio y líneas de umbral. */
function bigChart(points, m, za, zb) {
  if (!points || !points.length) return '<div class="tm-empty">Sin datos en este rango.</div>';
  const W = 900, H = 300, pad = { l: 54, r: 14, t: 14, b: 28 };
  const ths = [['critHigh', '#fb7185'], ['warnHigh', '#fbbf24'], ['warnLow', '#fbbf24'], ['critLow', '#fb7185']].filter(([k]) => m[k] != null);
  const all = points.flatMap((p) => [p[2], p[3]]).concat(ths.map(([k]) => m[k]));
  let lo = Math.min(...all), hi = Math.max(...all);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pd = (hi - lo) * 0.08; lo -= pd; hi += pd;
  // Con zoom, el eje X es el tramo elegido (za–zb); sin zoom, el de los datos
  const x0 = za ?? points[0][0], x1 = Math.max(zb ?? points[points.length - 1][0], x0 + 60);
  const sx = (t) => pad.l + ((t - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const sy = (v) => H - pad.b - ((v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const grid = [];
  for (let g = 0; g <= 4; g++) {
    const v = lo + (hi - lo) * g / 4; const y = sy(v);
    grid.push(`<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" stroke="#1b2838"/><text x="${pad.l - 8}" y="${(y + 4).toFixed(1)}" fill="#4f5d73" font-size="11" text-anchor="end">${fmt(v)}</text>`);
  }
  const span = x1 - x0;
  const tf = span > 2 * 86400 ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' };
  for (let g = 0; g <= 4; g++) {
    const t = x0 + span * g / 4;
    grid.push(`<text x="${sx(t).toFixed(1)}" y="${H - 8}" fill="#4f5d73" font-size="11" text-anchor="${g === 0 ? 'start' : g === 4 ? 'end' : 'middle'}">${new Date(t * 1000).toLocaleString('es-CO', tf)}</text>`);
  }
  const band = points.map((p) => `${sx(p[0]).toFixed(1)},${sy(p[3]).toFixed(1)}`).join(' ') + ' ' + [...points].reverse().map((p) => `${sx(p[0]).toFixed(1)},${sy(p[2]).toFixed(1)}`).join(' ');
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p[0]).toFixed(1)} ${sy(p[1]).toFixed(1)}`).join('');
  const th = ths.map(([k, c]) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${sy(m[k]).toFixed(1)}" y2="${sy(m[k]).toFixed(1)}" stroke="${c}" stroke-dasharray="5 5" opacity=".8"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Historial de ${esc(m.label)}">${grid.join('')}
    <polygon points="${band}" fill="#22d3ee" opacity=".12"/>${th}
    <path d="${line}" fill="none" stroke="#22d3ee" stroke-width="2" stroke-linejoin="round"/></svg>`;
}

// ---------- métrica (modal) ----------

async function openMetric(key) {
  const d = cur(); const m = d?.metrics.find((x) => x.key === key);
  if (!m) return;
  st.metric = key;
  $('#tm-m-title').textContent = m.label;
  $('#tm-m-sub').innerHTML = `<code>iit/${esc(d.machineId)}/…</code> → <code>${esc(m.key)}</code> · ${esc(d.name)} · último valor ${fmt(m.value)} ${esc(m.unit)} (${rel(m.ts)})`;
  const f = $('#tm-m-form');
  f.label.value = m.label; f.unit.value = m.unit;
  for (const k of ['critLow', 'warnLow', 'warnHigh', 'critHigh']) f[k].value = m[k] ?? '';
  f.hidden.checked = m.hidden;
  f.widget.value = m.widget || 'auto';
  f.gaugeMin.value = m.gaugeMin ?? ''; f.gaugeMax.value = m.gaugeMax ?? '';
  f.featured.checked = !!m.featured;
  $('#tm-m-error').textContent = '';
  f.classList.toggle('hidden', !isStaff());
  $('#tm-metric-modal').classList.remove('hidden');
  await drawMetric();
}

async function drawMetric() {
  const d = cur(); const m = d?.metrics.find((x) => x.key === st.metric);
  if (!m) return;
  $('#tm-m-ranges').innerHTML = rangeButtons(st.mRange, 'mrange');
  $('#tm-m-chart').innerHTML = '<div class="tm-empty">cargando…</div>';
  try {
    const r = await api('GET', `/telemetry/${encodeURIComponent(d.machineId)}/series?range=${st.mRange}&keys=${encodeURIComponent(m.key)}`);
    const pts = r.series[m.key]?.points || [];
    const step = r.series[m.key]?.step || 60;
    // Gráfica y lecturas del tramo visible; la barra de rango (zoom.js) lo cambia sin volver a consultar
    const show = (a, b) => {
      const vis = a == null ? pts : IITZoom.filter(pts, a, b);
      $('#tm-m-chart').innerHTML = vis.length ? bigChart(vis, m, a, b) : '<div class="tm-empty">Sin datos en este tramo: amplíe la ventana.</div>';
      if (vis.length) {
        const avg = vis.reduce((x, p) => x + p[1], 0) / vis.length;
        $('#tm-m-stats').innerHTML = `<span>Mín <b>${fmt(Math.min(...vis.map((p) => p[2])))}</b></span><span>Prom <b>${fmt(avg)}</b></span><span>Máx <b>${fmt(Math.max(...vis.map((p) => p[3])))}</b></span><span>${vis.length} puntos · cada ${Math.round(step / 60)} min</span>`;
      } else $('#tm-m-stats').innerHTML = '';
    };
    show();
    $('#tm-m-zoom').innerHTML = '';
    if (pts.length > 2) {
      IITZoom.attach($('#tm-m-zoom'), { from: pts[0][0], to: pts[pts.length - 1][0], series: [{ color: '#22d3ee', pts }], onChange: show });
    }
  } catch (e) { $('#tm-m-chart').innerHTML = `<div class="tm-empty">${esc(e.message)}</div>`; $('#tm-m-zoom').innerHTML = ''; }
}

const rangeButtons = (sel, attr) => RANGES.map(([k, l]) => `<button class="btn small ${k === sel ? 'active' : ''}" data-${attr}="${k}" role="tab" aria-selected="${k === sel}">${l}</button>`).join('');

$('#tm-m-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target; const d = cur();
  const body = { label: f.label.value, unit: f.unit.value, hidden: f.hidden.checked, widget: f.widget.value, featured: f.featured.checked };
  for (const k of ['critLow', 'warnLow', 'warnHigh', 'critHigh', 'gaugeMin', 'gaugeMax']) body[k] = f[k].value.trim().replace(',', '.') || null;
  try {
    await api('PATCH', `/telemetry/${encodeURIComponent(d.machineId)}/metrics/${encodeURIComponent(st.metric)}`, body);
    toast('Métrica guardada');
    await load();
    await drawMetric();
  } catch (err) { $('#tm-m-error').textContent = err.message; }
});

$('#tm-m-delete').addEventListener('click', async () => {
  const d = cur();
  if (!confirm(`¿Borrar la métrica "${st.metric}" y todo su historial? Si el equipo la sigue enviando, vuelve a aparecer vacía.`)) return;
  try {
    await api('DELETE', `/telemetry/${encodeURIComponent(d.machineId)}/metrics/${encodeURIComponent(st.metric)}`);
    $('#tm-metric-modal').classList.add('hidden');
    toast('Métrica borrada');
    load();
  } catch (err) { $('#tm-m-error').textContent = err.message; }
});

// ---------- activar con un solo comando (código de instalación con telemetría) ----------

const actv = { timer: null, poll: null, since: 0, machine: null };

function stopActivate() { clearInterval(actv.timer); clearInterval(actv.poll); actv.machine = null; }

/** Genera un código de un solo uso que reinstala el túnel del equipo e instala el cliente con su clave. */
async function showActivate(d) {
  stopActivate();
  actv.machine = d.machineId;
  actv.since = Math.floor(Date.now() / 1000);
  $('#tm-c-title').textContent = 'Instalar la telemetría en el equipo';
  $('#tm-c-sub').innerHTML = `${esc(d.name)} · <code>${esc(d.machineId)}</code>`;
  $('#tm-c-body').innerHTML = '<div class="tm-empty">Generando el comando…</div>';
  $('#tm-conn-modal').classList.remove('hidden');
  let r;
  try {
    r = await api('POST', '/enrollments', { machine: d.machineId, telemetry: true, autoServices: false, minutes: 30 });
  } catch (e) {
    $('#tm-c-body').innerHTML = `<div class="error">${esc(e.message)}</div>`;
    return;
  }
  // Linux/Raspberry: cliente Python por el túnel MQTT. Windows: el propio agente iit-agente (≥ 1.2) reporta
  // CPU, memoria, disco y tiempo encendido por su conexión con el hub, sin instalar nada aparte.
  const win = (d.os || '').toLowerCase() === 'windows';
  const block = (plat) => {
    const cmd = r.commands[plat];
    const w = plat === 'windows';
    return `<div class="tm-plat ${w === win ? '' : 'hidden'}" data-plat="${plat}">
      <div class="tm-one-step"><span>1</span>${w
        ? `En <b>${esc(d.name)}</b> abra <b>PowerShell como administrador</b> y pegue este comando:`
        : `Abra una terminal en <b>${esc(d.name)}</b> (Linux / Raspberry) y pegue este comando:`}</div>
      <div class="code-block big"><pre>${esc(cmd)}</pre><button class="btn primary small" data-copy="${esc(cmd)}">Copiar</button></div>
      <div class="tm-one-step"><span>2</span>${w
        ? 'Listo. El comando reinstala el túnel y el agente del equipo (iit-agente 1.2): el agente envía CPU, memoria, disco y tiempo encendido por su propia conexión con el hub. No usa Python ni clave MQTT.'
        : 'Listo. El comando reinstala el túnel del equipo con el broker MQTT, instala el cliente de telemetría con su clave (no hay que copiarla) y queda enviando cada 30 s.'}</div>
    </div>`;
  };
  $('#tm-c-body').innerHTML = `
    <div class="tm-one">
      <div class="tm-plats">
        <button class="btn small ${win ? '' : 'primary'}" data-plat-tab="linux">🐧 Linux / Raspberry</button>
        <button class="btn small ${win ? 'primary' : ''}" data-plat-tab="windows">🪟 Windows</button>
      </div>
      ${block('linux')}${block('windows')}
      <div class="hint">Código de un solo uso · vence en <b id="tm-one-left">30:00</b>${r.loopback ? ' · ⚠ el hub se abrió por 127.0.0.1: el equipo no lo va a alcanzar' : ''}</div>
      <div class="tm-one-status" id="tm-one-status"><span class="tm-dot wait"></span> Esperando que el equipo envíe datos…</div>
    </div>
    <details class="tm-manual">
      <summary>Otros equipos: ESP32, Node-RED, PLC o configuración a mano</summary>
      <p class="hint">Genera una clave MQTT para ponerla en el dispositivo. Si este equipo ya usa telemetría, la clave actual deja de servir.</p>
      <button class="btn small" data-act="manual">Generar clave MQTT manual</button>
    </details>`;
  const until = r.enrollment.expiresAt;
  const tick = () => {
    const left = Math.max(0, until - Math.floor(Date.now() / 1000));
    const el = $('#tm-one-left');
    if (el) el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (!left) clearInterval(actv.timer);
  };
  tick(); actv.timer = setInterval(tick, 1000);
  actv.poll = setInterval(async () => {
    if ($('#tm-conn-modal').classList.contains('hidden')) return stopActivate();
    try {
      const x = await api('GET', `/telemetry/${encodeURIComponent(actv.machine)}`);
      const fresh = x.metrics.some((m) => m.ts && m.ts >= actv.since);
      if (fresh) {
        clearInterval(actv.poll);
        $('#tm-one-status').innerHTML = `<span class="tm-dot on"></span> <b>¡Recibiendo datos!</b> ${x.metrics.length} métricas de ${esc(x.name)}. <button class="btn small primary" data-close>Ver gráficas</button>`;
        st.seriesAt = 0; load();
      } else if (x.enabled) {
        $('#tm-one-status').innerHTML = '<span class="tm-dot stale"></span> El código ya se usó: instalando en el equipo…';
      }
    } catch {}
  }, 4000);
}

// ---------- conexión (clave una vez + instrucciones) ----------

function showConnection(d, password) {
  const c = d.connection;
  const id = d.machineId;
  const hubHost = c.tls?.host || location.hostname;
  const pw = password || '<CLAVE MQTT>';
  const origin = location.origin;
  const copy = (txt) => `<div class="code-block"><pre>${esc(txt)}</pre><button class="btn small" data-copy="${esc(txt)}">Copiar</button></div>`;
  $('#tm-c-title').textContent = 'Conectar el equipo por MQTT (manual)';
  $('#tm-c-sub').innerHTML = `${esc(d.name)} · usuario MQTT <code>${esc(id)}</code> · topics <code>iit/${esc(id)}/…</code>`;
  $('#tm-c-body').innerHTML = `
    ${password ? `<div class="tm-secret">
      <div><b>Clave MQTT</b> — cópiela ahora: el hub solo guarda su huella y no la puede volver a mostrar.</div>
      ${copy(password)}
    </div>` : '<div class="hint">La clave se mostró al activarla. Si no la tiene, use <b>Rotar clave</b> (la anterior deja de servir).</div>'}

    <h4>1 · Por el túnel privado (recomendado)</h4>
    <ol class="tm-steps">
      <li>Actualice el archivo de accesos del equipo: abre el broker en <code>127.0.0.1:${c.tunnel.port}</code> del propio equipo, sin puertos públicos.
        <div class="tm-dl"><a class="btn small" href="/api/machines/${encodeURIComponent(id)}/accesos/linux" download>Script Linux / Raspberry</a>
        <a class="btn small" href="/api/machines/${encodeURIComponent(id)}/accesos/windows" download>Script Windows</a>
        <span class="hint">o reinstale el equipo con 📲 Instalar con código</span></div></li>
      <li>Instale el cliente de telemetría en el equipo (pide la clave y queda como servicio):
        ${copy(`curl -fsSL ${origin}/clientes/iit-telemetria.py -o iit-telemetria.py\nsudo python3 iit-telemetria.py instalar --usuario ${id}`)}</li>
    </ol>

    <h4>2 · Directo por MQTT con TLS</h4>
    ${c.tls ? `${copy(`sudo python3 iit-telemetria.py instalar --usuario ${id} --tls --host ${hubHost}`)}
      <table class="tm-params"><tr><td>Servidor</td><td><code>${esc(hubHost)}</code></td></tr><tr><td>Puerto</td><td><code>${c.tls.port}</code> (TLS)</td></tr>
      <tr><td>Usuario</td><td><code>${esc(id)}</code></td></tr><tr><td>Clave</td><td>la clave MQTT</td></tr><tr><td>Versión</td><td>MQTT 3.1.1</td></tr></table>`
      : '<div class="hint">El hub no tiene certificado configurado (HUB_TLS_CERT): por ahora solo está disponible el túnel privado.</div>'}

    <h4>Publicar sus propios valores</h4>
    <p class="hint">JSON con varias métricas en <code>iit/${esc(id)}/datos</code>, o un valor por topic. La ruta forma el nombre: <code>iit/${esc(id)}/ups</code> con <code>{"carga": 50}</code> → <code>ups.carga</code>.</p>
    ${copy(`python3 iit-telemetria.py publicar datos '{"temperatura": 24.5, "humedad": 61}'\npython3 iit-telemetria.py publicar puerta 1`)}
    ${copy(`mosquitto_pub -h ${c.tls ? hubHost : '127.0.0.1'} -p ${c.tls ? c.tls.port : c.tunnel.port}${c.tls ? ' --capath /etc/ssl/certs' : ''} -u ${id} -P '${pw}' \\\n  -t iit/${id}/datos -m '{"temperatura": 24.5}'`)}
  `;
  $('#tm-conn-modal').classList.remove('hidden');
}

// ---------- eventos ----------

document.addEventListener('click', async (e) => {
  const t = e.target;
  const dev = t.closest('[data-dev]');
  if (dev) {
    st.sel = dev.dataset.dev; prefs.set('equipo', st.sel); st.series = {}; st.seriesAt = 0;
    document.body.classList.remove('side-open');
    renderList(); renderMain(); loadSeries();
    return;
  }
  const rg = t.closest('[data-range]');
  if (rg) { st.range = rg.dataset.range; prefs.set('rango', st.range); $('#tm-ranges').innerHTML = rangeButtons(st.range, 'range'); st.seriesAt = 0; loadSeries(); return; }
  const mr = t.closest('[data-mrange]');
  if (mr) { st.mRange = mr.dataset.mrange; return drawMetric(); }
  const met = t.closest('[data-metric]');
  if (met) return openMetric(met.dataset.metric);
  if (t.closest('[data-close]') || t.classList.contains('overlay')) { t.closest('.overlay')?.classList.add('hidden'); stopActivate(); return; }
  const pt = t.closest('[data-plat-tab]');
  if (pt) {
    document.querySelectorAll('[data-plat-tab]').forEach((b) => b.classList.toggle('primary', b === pt));
    document.querySelectorAll('.tm-plat').forEach((x) => x.classList.toggle('hidden', x.dataset.plat !== pt.dataset.platTab));
    return;
  }
  const cp = t.closest('[data-copy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast('Copiado'); } catch { toast('No se pudo copiar: selecciónelo a mano', true); } return; }
  const act = t.closest('[data-act]')?.dataset.act;
  if (!act) return;
  const d = cur();
  try {
    // El agente del equipo (≥ 1.2) ya está conectado: basta activarla, sin reinstalar ni comandos
    if (act === 'enable' && d.agent?.telemetry) {
      await api('POST', `/telemetry/${encodeURIComponent(d.machineId)}/credentials`);
      toast(`Telemetría activada: el agente de ${d.name} empieza a enviar datos`);
      st.seriesAt = 0; return load();
    }
    if ((act === 'enable' || act === 'howto') && role() === 'admin') return showActivate(d);
    if (act === 'enable' || act === 'rotate' || act === 'manual') {
      if (act !== 'enable' && !confirm('¿Generar una clave MQTT nueva para configurarla a mano? La actual deja de servir y el equipo que la use deja de enviar hasta que se la cambie.')) return;
      const r = await api('POST', `/telemetry/${encodeURIComponent(d.machineId)}/credentials`);
      await load();
      showConnection(r, r.password);
    }
    if (act === 'howto') showConnection(d, null);
    if (act === 'disable') {
      if (!confirm(`¿Desactivar la telemetría de ${d.name}? Se cierran sus conexiones MQTT; el historial se conserva.`)) return;
      await api('PATCH', `/telemetry/${encodeURIComponent(d.machineId)}`, { enabled: false });
      toast('Telemetría desactivada'); load();
    }
  } catch (err) { toast(err.message, true); }
});

document.addEventListener('keydown', (e) => {
  const k = e.target.closest?.('.kt[data-metric]');
  if (k && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openMetric(k.dataset.metric); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.overlay:not(.hidden)').forEach((o) => o.classList.add('hidden')); });
$('#tm-search').addEventListener('input', renderList);
$('#tm-only-active').addEventListener('change', () => { prefs.set('soloActivos', $('#tm-only-active').checked); renderList(); });
$('#tm-refresh').addEventListener('click', () => { st.seriesAt = 0; load(); });
$('#tm-menu').addEventListener('click', () => document.body.classList.toggle('side-open'));

(async function start() {
  st.range = prefs.get('rango', '6h');
  $('#tm-only-active').checked = prefs.get('soloActivos', false);
  $('#tm-ranges').innerHTML = rangeButtons(st.range, 'range');
  try { st.me = await api('GET', '/auth/me'); } catch {}
  document.body.dataset.role = role();
  await load();
  st.timer = setInterval(() => { if (!document.hidden) load(); }, 10_000);
})();
