'use strict';
// Ventana Control (v2.4): GPIO de las Raspberry por el agente iit-agente ≥ 1.3.
// Salidas (interruptor / pulsador), entradas con su estado en vivo, contadores de pulsos, sensores 1-Wire/I2C
// y el cabezal de 40 pines para asignar a cada GPIO su función. Usa la sesión del panel (misma cookie).

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Cabezal de 40 pines (posición física → BCM o alimentación)
const HEADER = [
  '3V3', '5V', 2, '5V', 3, 'GND', 4, 14, 'GND', 15, 17, 18, 27, 'GND', 22, 23, '3V3', 24, 10, 'GND',
  9, 25, 11, 8, 'GND', 7, 'ID_SD', 'ID_SC', 5, 'GND', 6, 12, 13, 'GND', 19, 16, 26, 20, 'GND', 21,
];
const FUNCS = {
  2: 'I2C SDA', 3: 'I2C SCL', 4: '1-Wire', 14: 'UART TX', 15: 'UART RX', 7: 'SPI CE1', 8: 'SPI CE0',
  9: 'SPI MISO', 10: 'SPI MOSI', 11: 'SPI SCLK', 12: 'PWM0', 13: 'PWM1', 18: 'PWM0', 19: 'PWM1',
};
const FUNC_WARN = {
  2: 'GPIO 2 es SDA del bus I2C: si usa sensores I2C, déjelo libre.',
  3: 'GPIO 3 es SCL del bus I2C: si usa sensores I2C, déjelo libre.',
  4: 'GPIO 4 es el pin 1-Wire por defecto: si usa DS18B20, déjelo libre.',
  14: 'GPIO 14 es TX de la consola serie (UART): úselo solo si la consola serie está desactivada.',
  15: 'GPIO 15 es RX de la consola serie (UART): úselo solo si la consola serie está desactivada.',
};
const IN_ICON = { contacto: '⏺', puerta: '🚪', movimiento: '👁', alarma: '🔔', boton: '🔘', nivel: '💧' };
const SENS_ICON = { temperatura: '🌡', humedad: '💧', presion: '◎', luz: '☀' };

const st = { me: null, list: [], groups: [], clients: [], sel: null, d: null, busy: new Set(), timer: null, inst: null };

const prefs = (() => {
  const KEY = 'iit-control';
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
  if (r.status === 401) { document.body.innerHTML = '<div class="tm-login">Inicie sesión en el panel y vuelva a abrir Control.</div>'; throw new Error('sin sesión'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('error ' + r.status));
  return d;
}

const role = () => st.me?.user?.role || 'admin';
const canCfg = () => !!st.d?.canConfigure;
function toast(msg, err) {
  const t = $('#ct-toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3500);
}
function rel(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
const num = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('es-CO', { maximumFractionDigits: d }));
const connected = (d) => d?.agent?.online && d.agent.gpio;
// versión vigente del agente (v1.7: Protocolos); con una anterior se ofrece actualizar
const AGENTE_ACTUAL = '1.8.0';
const verMenor = (a, b) => {
  const x = String(a || '0').split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i]; }
  return false;
};
const viejo = (d) => d?.agent?.online && verMenor(d.agent.version, AGENTE_ACTUAL);
const stateTxt = (p, v) => {
  if (v == null) return 'sin dato';
  const pulso = p.mode === 'salida' && p.kind === 'pulsador';
  return v ? p.onText || (pulso ? 'Pulsando' : p.mode === 'salida' ? 'Encendida' : 'Activa') : p.offText || (pulso ? 'En reposo' : p.mode === 'salida' ? 'Apagada' : 'Inactiva');
};

// ---------- carga ----------

async function loadList() {
  const [list, groups, clients] = await Promise.all([api('GET', '/control'), api('GET', '/groups').catch(() => []), api('GET', '/clients').catch(() => [])]);
  Object.assign(st, { list, groups, clients });
  if (!st.sel || !list.some((d) => d.machineId === st.sel)) {
    const want = new URLSearchParams(location.search).get('m') || prefs.get('equipo');
    st.sel = (list.find((d) => d.machineId === want) || list.find((d) => d.pins || d.sensors) || list.find((d) => d.agent.gpio) || list[0])?.machineId || null;
  }
  renderList();
}

async function loadDevice() {
  if (!st.sel) { st.d = null; renderMain(); return; }
  st.d = await api('GET', `/control/${encodeURIComponent(st.sel)}`);
  renderMain();
}

async function refresh(full = false) {
  try {
    if (full || !st.list.length) await loadList();
    await loadDevice();
    $('#ct-status').textContent = 'actualizado ' + new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { $('#ct-status').textContent = e.message; }
}

// ---------- lista de equipos (Grupo › Cliente) ----------

function renderList() {
  const q = $('#ct-search').value.trim().toLowerCase();
  const only = $('#ct-only').checked;
  const list = st.list.filter((d) => (!only || d.pins || d.sensors || d.agent.gpio)
    && (!q || [d.name, d.client, d.machineId].some((x) => (x || '').toLowerCase().includes(q))));
  const clientOf = (d) => st.clients.find((c) => c.id === d.clientId);
  const groupOf = (d) => st.groups.find((g) => g.id === clientOf(d)?.group_id) || null;
  const sections = new Map();
  for (const d of list) {
    const g = groupOf(d);
    const k = g ? g.id : '~';
    if (!sections.has(k)) sections.set(k, { g, items: [] });
    sections.get(k).items.push(d);
  }
  const order = [...st.groups.map((g) => g.id), '~'].filter((k) => sections.has(k));
  const row = (d) => {
    const s = connected(d) ? 'on' : d.agent.online ? 'stale' : (d.pins || d.sensors) ? 'off' : '';
    const tip = connected(d) ? 'Agente con control en línea' : d.agent.online ? `Agente ${d.agent.version} sin control de GPIO` : 'Sin agente conectado';
    return `<button class="tm-dev ${d.machineId === st.sel ? 'active' : ''}" data-dev="${esc(d.machineId)}">
      <span class="tm-dot ${s}" title="${tip}"></span>
      <span class="tm-dev-name">${esc(d.name)}<small>${esc(d.client || 'Sin cliente')}</small></span>
      <span class="tm-dev-meta">${d.pins ? `<i title="GPIO configurados">${d.pins} gpio</i>` : ''}${d.sensors ? `<i title="Sensores">${d.sensors} sens</i>` : ''}</span>
    </button>`;
  };
  $('#ct-devices').innerHTML = order.map((k) => {
    const { g, items } = sections.get(k);
    return `<div class="tm-group" style="--g:${esc(g?.color || 'var(--dim)')}">
      ${st.groups.length ? `<div class="tm-group-head"><span class="gdot"></span>${esc(g ? g.name : 'Sin grupo')}</div>` : ''}
      ${items.sort((a, b) => (a.client || '~').localeCompare(b.client || '~', 'es') || a.name.localeCompare(b.name, 'es')).map(row).join('')}
    </div>`;
  }).join('') || '<div class="tm-none">No hay equipos.</div>';
}

// ---------- equipo ----------

function renderMain() {
  const d = st.d;
  const main = $('#ct-main');
  if (!d) { main.innerHTML = '<div class="tm-empty">No hay equipos visibles para su usuario.</div>'; return; }
  const on = connected(d);
  const status = on ? `<span class="tm-dot on"></span> Agente ${esc(d.agent.version)} en línea${d.chip?.modelo ? ` · ${esc(d.chip.modelo)}` : ''}`
    : d.agent.online ? `<span class="tm-dot stale"></span> Agente ${esc(d.agent.version)} sin control de GPIO (necesita 1.3 o superior)`
    : `<span class="tm-dot off"></span> Sin conexión con el equipo${d.lastAt ? ` · último dato ${rel(d.lastAt)}` : ''}`;
  const head = `<div class="tm-head">
    <div>
      <h1>${esc(d.name)}</h1>
      <div class="sub">${esc(d.client || 'Sin cliente')} · <code>${esc(d.machineId)}</code></div>
      <div class="ct-agent">${status}</div>
    </div>
    <div class="actions">
      ${canCfg() && on ? '<button class="btn small" data-act="sensors">＋ Sensores</button>' : ''}
      ${canCfg() && (on || d.local?.enabled) ? `<button class="btn small ${d.local?.enabled ? 'ct-on' : ''}" data-act="local" title="Panel local en el equipo">🖥 Panel local${d.local?.enabled ? ' · ' + (d.local.status?.active ? 'activo' : d.local.status?.error ? 'con error' : 'encendido') : ''}</button>` : ''}
      ${(d.pins.length || d.sensors.length) && role() !== 'cliente' ? `<a class="btn small" href="telemetria.html?m=${encodeURIComponent(d.machineId)}" target="_blank" rel="noopener">📈 Gráficas</a>` : ''}
      ${role() === 'admin' && !on ? '<button class="btn primary small" data-act="install">Instalar en el equipo</button>' : ''}
      ${role() === 'admin' && on && viejo(d) ? `<button class="btn primary small" data-act="install" title="El agente ${esc(d.agent.version)} no está al día (panel local, voltaje, Matter, Protocolos)">⬆ Actualizar agente a ${AGENTE_ACTUAL}</button>` : ''}
    </div>
  </div>`;
  if (!on && !d.pins.length && !d.sensors.length) {
    main.innerHTML = head + `<div class="tm-intro">
      <h3>Este equipo todavía no tiene control de GPIO</h3>
      <p>El control lo hace el agente <b>iit-agente 1.3</b> en la Raspberry: maneja los GPIO por el kernel (<code>/dev/gpiochip</code>, Pi 3, 4 y 5), lee sensores 1-Wire e I2C y responde al instante por su conexión con el hub. No abre puertos ni necesita Python.</p>
      <ul>
        <li><b>Salidas</b>: relés e interruptores, o pulsos (portones, reinicios).</li>
        <li><b>Entradas</b>: contactos, puertas, sensores de movimiento, con alertas.</li>
        <li><b>Contadores</b>: medidores de energía o agua con salida de pulsos.</li>
        <li><b>Sensores</b>: DS18B20, SHT3x, BME280 y BH1750; sus lecturas quedan en Telemetría con gráficas y umbrales.</li>
      </ul>
      ${role() === 'admin' ? '<button class="btn primary" data-act="install">Instalar en el equipo</button>' : '<div class="hint">Pida a un administrador que lo instale.</div>'}
    </div>`;
    return;
  }
  const outs = d.pins.filter((p) => p.mode === 'salida');
  const ins = d.pins.filter((p) => p.mode === 'entrada');
  const cnts = d.pins.filter((p) => p.mode === 'contador');
  const sec = (title, n, body, empty) => `<section class="ct-sec"><h3>${title}${n ? `<small>${n}</small>` : ''}</h3>${n ? body : `<div class="ct-none">${empty}</div>`}</section>`;
  const hint = canCfg() ? 'Asígnela desde el cabezal de pines (abajo).' : '';
  main.innerHTML = head
    + (!on ? '<div class="ct-offline">⚠ El equipo no está conectado: se muestran los últimos valores conocidos y no se puede accionar.</div>' : '')
    + `<div class="ct-cols">
      <div>
        ${sec('Salidas', outs.length, `<div class="ct-grid">${outs.map(outCard).join('')}</div>`, `Sin salidas. ${hint}`)}
        ${sec('Entradas', ins.length, `<div class="ct-grid">${ins.map(inCard).join('')}</div>`, `Sin entradas. ${hint}`)}
        ${cnts.length ? sec('Contadores', cnts.length, `<div class="ct-grid">${cnts.map(cntCard).join('')}</div>`, '') : ''}
        ${sec('Sensores', d.sensors.length, `<div class="ct-grid">${d.sensors.map(sensCard).join('')}</div>`, canCfg() && on ? 'Sin sensores. Use <b>＋ Sensores</b> para escanear el equipo.' : 'Sin sensores.')}
      </div>
      ${role() !== 'cliente' ? `<aside class="ct-header-box"><h3>Cabezal de 40 pines</h3>${header(d)}${legend()}</aside>` : ''}
    </div>`;
}

const ago = (p) => (p.changedAt ? `<span title="${new Date(p.changedAt * 1000).toLocaleString('es-CO')}">${rel(p.changedAt)}</span>` : '');
const errLine = (p) => (p.error ? `<div class="ct-err" title="${esc(p.error)}">⚠ ${esc(p.error)}</div>` : '');
const cfgBtn = (p) => (canCfg() ? `<button class="ct-cfg" data-pin="${p.pin}" title="Configurar GPIO ${p.pin}">⚙</button>` : '');

function outCard(p) {
  const on = p.value === 1;
  const busy = st.busy.has(p.pin);
  const dis = !connected(st.d) || busy || p.error ? 'disabled' : '';
  const ctrl = p.kind === 'pulsador'
    ? `<button class="btn ct-pulse" data-pulse="${p.pin}" ${dis}>${busy ? 'Pulsando…' : `Pulsar · ${p.pulseMs} ms`}</button>`
    : `<button class="ct-switch ${on ? 'on' : ''}" role="switch" aria-checked="${on}" aria-label="${esc(p.name)}" data-toggle="${p.pin}" ${dis}><span></span></button>`;
  return `<div class="ct-card out ${on ? 'on' : ''} ${p.live ? '' : 'stale'}">
    <div class="ct-card-head"><span class="ct-name">${esc(p.name)}</span>${cfgBtn(p)}</div>
    <div class="ct-out-body ${p.kind === 'pulsador' ? 'pulso' : ''}">
      <div><div class="ct-state">${esc(stateTxt(p, p.value))}</div><div class="ct-meta">GPIO ${p.pin}${p.kind === 'pulsador' ? ' · pulsador' : ''} ${ago(p)}</div></div>
      ${ctrl}
    </div>${errLine(p)}
  </div>`;
}

function inCard(p) {
  const on = p.value === 1;
  return `<div class="ct-card in ${on ? 'on' : ''} ${p.live ? '' : 'stale'} ${p.alert !== 'no' && ((p.alert === 'en_1' && on) || (p.alert === 'en_0' && p.value === 0)) ? 'alarm' : ''}">
    <div class="ct-card-head"><span class="ct-name">${IN_ICON[p.kind] || '⏺'} ${esc(p.name)}</span>${p.alert !== 'no' ? '<span class="tm-pill" title="Envía alertas">alerta</span>' : ''}${cfgBtn(p)}</div>
    <div class="ct-in-body"><span class="ct-led ${p.value == null ? '' : on ? 'on' : 'off'}"></span><div><div class="ct-state">${esc(stateTxt(p, p.value))}</div><div class="ct-meta">GPIO ${p.pin} · ${p.value ?? '—'} ${ago(p)}</div></div></div>${errLine(p)}
  </div>`;
}

function cntCard(p) {
  return `<div class="ct-card cnt ${p.live ? '' : 'stale'}">
    <div class="ct-card-head"><span class="ct-name">∑ ${esc(p.name)}</span>${canCfg() ? `<button class="ct-cfg" data-reset="${p.pin}" title="Poner en cero">⟲</button>` : ''}${cfgBtn(p)}</div>
    <div class="tm-value">${num(p.total, 3)}<small>${esc(p.unit)}</small></div>
    <div class="ct-meta">${p.ratePerHour != null ? `${num(p.ratePerHour)} ${esc(p.unit)}/h · ` : ''}${num(p.pulses, 0)} pulsos · GPIO ${p.pin}</div>${errLine(p)}
  </div>`;
}

function sensCard(s) {
  return `<div class="ct-card sens ${s.error ? 'bad' : ''}">
    <div class="ct-card-head"><span class="ct-name">${esc(s.name)}</span>${canCfg() ? `<button class="ct-cfg" data-sdel="${esc(s.id)}" title="Quitar sensor">✕</button>` : ''}</div>
    <div class="ct-sens-vals">${s.fields.map((f) => `<div><span>${SENS_ICON[f.key] || ''} ${esc(f.label)}</span><b>${num(f.value, 1)}<small>${esc(f.unit)}</small></b></div>`).join('')}</div>
    <div class="ct-meta">${esc(s.kindLabel || s.kind)}${s.address ? ` · ${esc(s.address)}` : ''}</div>
    ${s.error ? `<div class="ct-err">⚠ ${esc(s.error)}</div>` : ''}
  </div>`;
}

function header(d) {
  const byPin = new Map(d.pins.map((p) => [p.pin, p]));
  const cell = (label, pos) => {
    if (typeof label !== 'number') {
      const cls = label === 'GND' ? 'gnd' : label.startsWith('ID') ? 'id' : label === '5V' ? 'v5' : 'v3';
      return `<div class="ct-pin ${cls}" title="Pin ${pos}: ${label}"><i>${pos}</i><span>${label}</span></div>`;
    }
    const p = byPin.get(label);
    const mode = p ? p.mode : 'libre';
    const val = p && p.value != null ? `<b class="ct-v ${p.value ? 'on' : ''}"></b>` : '';
    const title = `Pin ${pos} · GPIO ${label}${FUNCS[label] ? ` (${FUNCS[label]})` : ''}${p ? ` · ${p.name} · ${p.mode}` : ' · libre'}`;
    return `<button class="ct-pin gpio ${mode} ${FUNCS[label] ? 'func' : ''}" data-pin="${label}" title="${esc(title)}" ${canCfg() ? '' : 'disabled'}>
      <i>${pos}</i><span>${p ? esc(p.name) : `GPIO ${label}`}</span>${val}</button>`;
  };
  let rows = '';
  for (let i = 0; i < 40; i += 2) rows += `<div class="ct-hrow">${cell(HEADER[i], i + 1)}${cell(HEADER[i + 1], i + 2)}</div>`;
  return `<div class="ct-header">${rows}</div>`;
}

const legend = () => `<div class="ct-legend"><span class="salida">Salida</span><span class="entrada">Entrada</span><span class="contador">Contador</span><span class="libre">Libre</span><span class="func">Función especial</span></div>`;

// ---------- accionar ----------

function confirmar(title, text) {
  return new Promise((resolve) => {
    $('#ct-cf-title').textContent = title;
    $('#ct-cf-text').textContent = text;
    const m = $('#ct-confirm');
    m.classList.remove('hidden');
    const done = (v) => { m.classList.add('hidden'); $('#ct-cf-ok').onclick = null; m.onclick = null; resolve(v); };
    $('#ct-cf-ok').onclick = () => done(true);
    m.onclick = (e) => { if (e.target === m || e.target.closest('[data-close]')) done(false); };
    $('#ct-cf-ok').focus();
  });
}

async function toggle(pin) {
  const p = st.d.pins.find((x) => x.pin === pin);
  if (!p || st.busy.has(pin)) return;
  const v = p.value === 1 ? 0 : 1;
  if (p.confirm && !(await confirmar(`${p.name}`, `¿${v ? 'Encender' : 'Apagar'} ${p.name} (GPIO ${p.pin}) en ${st.d.name}? Quedará ${stateTxt(p, v).toLowerCase()}.`))) return;
  st.busy.add(pin); renderMain();
  try {
    const r = await api('POST', `/control/${encodeURIComponent(st.d.machineId)}/pins/${pin}/set`, { value: v });
    Object.assign(p, r);
    toast(`${p.name}: ${stateTxt(p, r.value)}`);
  } catch (e) { toast(e.message, true); }
  st.busy.delete(pin); renderMain();
}

async function pulse(pin) {
  const p = st.d.pins.find((x) => x.pin === pin);
  if (!p || st.busy.has(pin)) return;
  if (p.confirm && !(await confirmar(`${p.name}`, `¿Enviar un pulso de ${p.pulseMs} ms a ${p.name} (GPIO ${p.pin}) en ${st.d.name}?`))) return;
  st.busy.add(pin); renderMain();
  try {
    await api('POST', `/control/${encodeURIComponent(st.d.machineId)}/pins/${pin}/pulse`, {});
    toast(`${p.name}: pulso enviado`);
  } catch (e) { toast(e.message, true); }
  st.busy.delete(pin); await loadDevice();
}

// ---------- configurar un pin ----------

let editPin = null;
function openPin(pin) {
  const p = st.d.pins.find((x) => x.pin === pin) || null;
  editPin = pin;
  const pos = HEADER.indexOf(pin) + 1;
  $('#ct-p-title').textContent = p ? `${p.name}` : `GPIO ${pin}`;
  $('#ct-p-sub').textContent = `GPIO ${pin} (BCM) · pin físico ${pos}${FUNCS[pin] ? ` · ${FUNCS[pin]}` : ''}`;
  const f = $('#ct-pin-form');
  f.reset();
  const mode = p?.mode || '';
  $$('input[name=mode]', f).forEach((r) => { r.checked = r.value === mode; });
  f.name.value = p?.name || '';
  for (const sel of $$('select[name=kind]', f)) sel.value = (p && sel.dataset.kinds === p.mode && p.kind) || sel.options[0].value;
  f.pulseMs.value = p?.pulseMs || '';
  f.initial.value = String(p?.initial ?? 0);
  f.alert.value = p?.alert || 'no';
  f.factor.value = p?.factor ?? '';
  f.unit.value = p?.unit || '';
  f.onText.value = p?.onText || '';
  f.offText.value = p?.offText || '';
  f.pull.value = p?.pull || 'arriba';
  f.debounceMs.value = p?.debounceMs ?? '';
  f.activeLow.checked = !!p?.activeLow;
  f.confirm.checked = p ? !!p.confirm : true;
  $('#ct-p-error').textContent = '';
  $('#ct-p-free').classList.toggle('hidden', !p);
  const w = $('#ct-p-warn');
  w.textContent = FUNC_WARN[pin] || '';
  w.classList.toggle('hidden', !FUNC_WARN[pin]);
  syncPinForm(!p);
  $('#ct-pin-modal').classList.remove('hidden');
}

function syncPinForm(fresh = false) {
  const f = $('#ct-pin-form');
  const mode = $('input[name=mode]:checked', f)?.value || '';
  for (const el of $$('[data-for]', f)) el.classList.toggle('hidden', !el.dataset.for.split(' ').includes(mode));
  for (const el of $$('[data-for-inner]', f)) el.classList.toggle('hidden', !el.dataset.forInner.split(' ').includes(mode));
  const kind = $(`select[data-kinds=salida]`, f).value;
  for (const el of $$('[data-show]', f)) el.classList.toggle('hidden', el.dataset.show !== kind);
  if (fresh && mode) f.pull.value = mode === 'salida' ? 'ninguno' : 'arriba';
  f.onText.placeholder = mode === 'salida' ? 'Encendida' : 'Activa (ej. Abierta)';
  f.offText.placeholder = mode === 'salida' ? 'Apagada' : 'Inactiva (ej. Cerrada)';
}

$('#ct-pin-form').addEventListener('change', (e) => { if (e.target.name === 'mode' || e.target.name === 'kind') syncPinForm(e.target.name === 'mode' && !st.d.pins.some((p) => p.pin === editPin)); });

$('#ct-pin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const mode = $('input[name=mode]:checked', f)?.value || '';
  const id = encodeURIComponent(st.d.machineId);
  try {
    if (!mode) {
      if (st.d.pins.some((p) => p.pin === editPin)) await api('DELETE', `/control/${id}/pins/${editPin}`);
    } else {
      const body = {
        mode, name: f.name.value, pull: f.pull.value, activeLow: f.activeLow.checked, onText: f.onText.value, offText: f.offText.value,
      };
      if (mode === 'salida') Object.assign(body, { kind: $('select[data-kinds=salida]', f).value, initial: Number(f.initial.value), confirm: f.confirm.checked, pulseMs: f.pulseMs.value || undefined });
      if (mode === 'entrada') Object.assign(body, { kind: $('select[data-kinds=entrada]', f).value, alert: f.alert.value, debounceMs: f.debounceMs.value });
      if (mode === 'contador') Object.assign(body, { factor: f.factor.value.replace(',', '.'), unit: f.unit.value, debounceMs: f.debounceMs.value });
      await api('PUT', `/control/${id}/pins/${editPin}`, body);
    }
    $('#ct-pin-modal').classList.add('hidden');
    toast(mode ? `GPIO ${editPin} guardado` : `GPIO ${editPin} liberado`);
    await refresh(true);
  } catch (err) { $('#ct-p-error').textContent = err.message; }
});

$('#ct-p-free').addEventListener('click', async () => {
  if (!confirm(`¿Liberar el GPIO ${editPin}? El equipo deja de manejarlo.`)) return;
  try {
    await api('DELETE', `/control/${encodeURIComponent(st.d.machineId)}/pins/${editPin}`);
    $('#ct-pin-modal').classList.add('hidden');
    toast(`GPIO ${editPin} liberado`); await refresh(true);
  } catch (e) { $('#ct-p-error').textContent = e.message; }
});

// ---------- sensores ----------

async function openSensors() {
  $('#ct-s-sub').textContent = `${st.d.name} · bus I2C ${(st.d.chip?.i2c || []).join(', ') || 'no activo'} · 1-Wire ${st.d.chip?.w1 ? 'activo' : 'no activo'}`;
  $('#ct-s-error').textContent = '';
  $('#ct-sens-form').reset();
  $('#ct-sens-modal').classList.remove('hidden');
  $('#ct-s-scan').innerHTML = '<div class="ct-scan-wait">Escaneando el equipo…</div>';
  try {
    const r = await api('POST', `/control/${encodeURIComponent(st.d.machineId)}/scan`);
    const items = [...r.w1.map((x) => ({ ...x, bus: 0 })), ...r.i2c];
    const KL = { ds18b20: 'DS18B20', sht3x: 'SHT3x', bme280: 'BME280', bh1750: 'BH1750' };
    $('#ct-s-scan').innerHTML = `<h4>Encontrados <button class="btn small" data-act="rescan">↻ Escanear</button></h4>` + (items.length ? `<div class="ct-scan">${items.map((x) => `
      <div class="ct-scan-row"><code>${esc(x.address)}</code><span>${x.bus ? `I2C ${x.bus}` : '1-Wire'}</span>
        <span class="grow">${x.kinds.length ? x.kinds.map((k) => KL[k]).join(' / ') : '<span class="dim">equipo I2C desconocido</span>'}</span>
        ${x.added ? '<span class="tm-pill">agregado</span>' : x.kinds.map((k) => `<button class="btn small primary" data-add="${k}|${esc(x.address)}|${x.bus || 1}">Agregar ${KL[k]}</button>`).join('')}
      </div>`).join('')}</div>` : '<div class="ct-none">No respondió ningún sensor. Revise el cableado y que I2C / 1-Wire estén activos (ver abajo).</div>');
  } catch (e) { $('#ct-s-scan').innerHTML = `<div class="error">${esc(e.message)}</div>`; }
}

async function addSensor(kind, address, bus, name) {
  try {
    await api('POST', `/control/${encodeURIComponent(st.d.machineId)}/sensors`, { kind, address, bus, name });
    toast('Sensor agregado: su lectura aparece en el próximo informe del equipo');
    await refresh(true);
    if (!$('#ct-sens-modal').classList.contains('hidden')) openSensors();
  } catch (e) { $('#ct-s-error').textContent = e.message; toast(e.message, true); }
}

$('#ct-sens-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  addSensor(f.kind.value, f.address.value.trim(), 1, f.name.value.trim());
});

// ---------- panel local del equipo ----------

function openLocal() {
  const d = st.d; const l = d.local || {};
  $('#ct-l-sub').innerHTML = `${esc(d.name)} · <code>${esc(d.machineId)}</code>`;
  const f = $('#ct-local-form');
  f.reset();
  f.enabled.checked = !!l.enabled;
  f.access.value = l.access || 'equipo';
  f.mode.value = l.mode || 'control';
  f.port.value = l.port || 8085;
  f.pin.value = '';
  $('#ct-l-error').textContent = '';
  renderLocalStatus();
  $('#ct-local-modal').classList.remove('hidden');
}

function renderLocalStatus() {
  const l = st.d?.local || {};
  const s = l.status;
  const port = l.port || 8085;
  $('#ct-l-pinset').textContent = l.pinSet ? '🔑 PIN definido' : 'Sin PIN';
  $('#ct-l-nopin').classList.toggle('hidden', !l.pinSet);
  const urls = !l.enabled ? [] : l.access === 'red' ? (s?.ips || []).map((ip) => `http://${ip}:${port}`) : [`http://127.0.0.1:${port}`];
  let html;
  if (!l.enabled) html = '<span class="tm-dot off"></span> Apagado';
  else if (!s && viejo(st.d)) html = `<span class="tm-dot stale"></span> <b>El agente del equipo es ${esc(st.d.agent.version)}</b> y el panel local necesita ${AGENTE_ACTUAL}. ${role() === 'admin' ? '<button class="btn small primary" data-act="install">⬆ Actualizar agente</button>' : 'Pida a un administrador que lo actualice.'}`;
  else if (!s) html = `<span class="tm-dot wait"></span> Encendido · esperando que el equipo lo confirme${connected(st.d) ? '' : ' (el equipo no está conectado: lo aplicará al reconectarse)'}`;
  else if (s.error) html = `<span class="tm-dot stale"></span> <b>No arrancó:</b> ${esc(s.error)}`;
  else html = `<span class="tm-dot on"></span> Activo en el equipo · ${l.access === 'red' ? 'red local' : 'solo en la pantalla del equipo'} · ${l.mode === 'lectura' ? 'solo ver' : 'ver y accionar'}${s.sessions ? ` · ${s.sessions} sesión(es)` : ''}`;
  $('#ct-l-status').innerHTML = `<div>${html}</div>${urls.length ? `<div class="ct-l-urls">${urls.map((u) => `<code>${esc(u)}</code><button class="btn small" data-copy="${esc(u)}">Copiar</button>`).join('')}</div>` : ''}`;
  const kurl = `http://127.0.0.1:${port}`;
  const kcmd = `mkdir -p ~/.config/autostart && cat > ~/.config/autostart/iit-panel.desktop <<'EOF'\n[Desktop Entry]\nType=Application\nName=Panel IIT\nExec=chromium --kiosk --noerrdialogs --disable-infobars ${kurl}\nEOF`;
  $('#ct-l-kcmd').textContent = kcmd;
  $('#ct-l-kcopy').dataset.copy = kcmd;
  $('#ct-l-ktest').textContent = `chromium --kiosk ${kurl}`;
  $('#ct-l-kiosk').classList.toggle('hidden', !l.enabled);
}

async function saveLocal(extra = {}) {
  const f = $('#ct-local-form');
  const body = { enabled: f.enabled.checked, access: f.access.value, mode: f.mode.value, port: f.port.value || 8085, ...extra };
  if (f.pin.value.trim() && extra.pin === undefined) body.pin = f.pin.value.trim();
  try {
    st.d.local = await api('PUT', `/control/${encodeURIComponent(st.d.machineId)}/local`, body);
    f.pin.value = '';
    $('#ct-l-error').textContent = '';
    toast(body.enabled ? 'Panel local guardado: el equipo lo aplica en segundos' : 'Panel local apagado');
    renderLocalStatus();
    // el equipo confirma en su próximo informe
    setTimeout(async () => { await loadDevice().catch(() => {}); if (!$('#ct-local-modal').classList.contains('hidden')) renderLocalStatus(); }, 2500);
  } catch (e) { $('#ct-l-error').textContent = e.message; }
}

$('#ct-local-form').addEventListener('submit', (e) => { e.preventDefault(); saveLocal(); });
$('#ct-l-nopin').addEventListener('click', () => {
  if (!confirm('¿Quitar el PIN? Solo se permite con acceso "solo en la pantalla del equipo".')) return;
  saveLocal({ pin: null });
});

// ---------- instalar con un comando ----------

async function openInstall() {
  clearInterval(st.inst);
  const d = st.d;
  $('#ct-i-sub').innerHTML = `${esc(d.name)} · <code>${esc(d.machineId)}</code>`;
  $('#ct-i-body').innerHTML = '<div class="tm-empty">Generando el comando…</div>';
  $('#ct-inst-modal').classList.remove('hidden');
  let r;
  try { r = await api('POST', '/enrollments', { machine: d.machineId, control: true, autoServices: false, minutes: 30 }); }
  catch (e) { $('#ct-i-body').innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const cmd = r.commands.linux;
  $('#ct-i-body').innerHTML = `<div class="tm-one">
    <div class="tm-one-step"><span>1</span>En la Raspberry <b>${esc(d.name)}</b> abra una terminal y pegue este comando:</div>
    <div class="code-block big"><pre>${esc(cmd)}</pre><button class="btn primary small" data-copy="${esc(cmd)}">Copiar</button></div>
    <div class="hint">Código de un solo uso · vence en 30 min${r.loopback ? ' · ⚠ el hub se abrió por 127.0.0.1: el equipo no lo va a alcanzar' : ''}</div>
    <div class="tm-one-step"><span>2</span>Listo. Reinstala el túnel del equipo y deja el agente <b>iit-agente 1.3</b> como servicio (con permisos sobre los GPIO). Luego asigne cada pin desde el cabezal.</div>
    <div class="tm-one-status" id="ct-i-status"><span class="tm-dot wait"></span> Esperando que el agente ${AGENTE_ACTUAL} se conecte…</div>
  </div>`;
  st.inst = setInterval(async () => {
    if ($('#ct-inst-modal').classList.contains('hidden')) return clearInterval(st.inst);
    try {
      const x = await api('GET', `/control/${encodeURIComponent(d.machineId)}`);
      if (connected(x) && !verMenor(x.agent.version, AGENTE_ACTUAL)) {
        clearInterval(st.inst);
        $('#ct-i-status').innerHTML = `<span class="tm-dot on"></span> <b>¡Agente ${esc(x.agent.version)} conectado!</b> ${esc(x.chip?.modelo || '')} <button class="btn small primary" data-close>Listo</button>`;
        refresh(true);
      }
    } catch {}
  }, 4000);
}

// ---------- eventos ----------

document.addEventListener('click', async (e) => {
  const t = e.target;
  const dev = t.closest('[data-dev]');
  if (dev) {
    st.sel = dev.dataset.dev; prefs.set('equipo', st.sel); st.d = null;
    document.body.classList.remove('side-open');
    renderList(); $('#ct-main').innerHTML = '<div class="tm-empty">cargando…</div>'; refresh();
    return;
  }
  if (t.closest('#ct-confirm')) return; // lo maneja confirmar()
  if (t.closest('[data-close]') || t.classList.contains('overlay')) { t.closest('.overlay')?.classList.add('hidden'); return; }
  const cp = t.closest('[data-copy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast('Copiado'); } catch { toast('No se pudo copiar: selecciónelo a mano', true); } return; }
  const tg = t.closest('[data-toggle]');
  if (tg) return toggle(Number(tg.dataset.toggle));
  const pu = t.closest('[data-pulse]');
  if (pu) return pulse(Number(pu.dataset.pulse));
  const pin = t.closest('[data-pin]');
  if (pin && canCfg()) return openPin(Number(pin.dataset.pin));
  const rs = t.closest('[data-reset]');
  if (rs) {
    if (!confirm('¿Poner este contador en cero?')) return;
    try { await api('POST', `/control/${encodeURIComponent(st.d.machineId)}/pins/${rs.dataset.reset}/reset`); toast('Contador en cero'); refresh(); } catch (err) { toast(err.message, true); }
    return;
  }
  const sd = t.closest('[data-sdel]');
  if (sd) {
    if (!confirm('¿Quitar este sensor? Su historial queda en Telemetría.')) return;
    try { await api('DELETE', `/control/${encodeURIComponent(st.d.machineId)}/sensors/${encodeURIComponent(sd.dataset.sdel)}`); toast('Sensor quitado'); refresh(true); } catch (err) { toast(err.message, true); }
    return;
  }
  const add = t.closest('[data-add]');
  if (add) {
    const [kind, address, bus] = add.dataset.add.split('|');
    const KN = { ds18b20: 'Temperatura', sht3x: 'Ambiente', bme280: 'Ambiente', bh1750: 'Luz' };
    const name = prompt('Nombre del sensor', KN[kind] || 'Sensor');
    if (name !== null) addSensor(kind, address, Number(bus), name.trim());
    return;
  }
  const act = t.closest('[data-act]')?.dataset.act;
  if (act === 'sensors' || act === 'rescan') return openSensors();
  if (act === 'install') { $('#ct-local-modal').classList.add('hidden'); return openInstall(); }
  if (act === 'local') return openLocal();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  $$('.overlay:not(.hidden)').forEach((o) => { if (o.id === 'ct-confirm') o.click(); else o.classList.add('hidden'); });
});
$('#ct-search').addEventListener('input', renderList);
$('#ct-only').addEventListener('change', () => { prefs.set('solo', $('#ct-only').checked); renderList(); });
$('#ct-refresh').addEventListener('click', () => refresh(true));
$('#ct-menu').addEventListener('click', () => document.body.classList.toggle('side-open'));

(async function start() {
  $('#ct-only').checked = prefs.get('solo', false);
  try { st.me = await api('GET', '/auth/me'); } catch {}
  document.body.dataset.role = role();
  await refresh(true);
  // Estado en vivo: cada 3 s el equipo seleccionado (si hay un diálogo abierto, no se redibuja debajo)
  st.timer = setInterval(() => {
    if (document.hidden || st.busy.size) return;
    if ($$('.overlay:not(.hidden)').length) return;
    refresh(Date.now() % 30000 < 3000);
  }, 3000);
})();
