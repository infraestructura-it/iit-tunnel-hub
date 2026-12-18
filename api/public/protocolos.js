'use strict';
// Ventana Protocolos (v2.10): RS485/Modbus RTU, Modbus TCP y Telnet por la Raspberry de la sede.
// Ver y leer: cualquier rol que vea la sede. Configurar, escribir, explorar y abrir terminales: personal.

const K = window.IITKpi;
const $ = (s, el = document) => el.querySelector(s);
const esc = K.esc;
const REFRESH = 5000;
const AGENTE_PROTO = '1.7.0';

const st = { me: null, list: [], sel: null, d: null, tab: 'modbus', edit: null };

async function api(method, path, body) {
  const opt = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  if (method !== 'GET') opt.headers['X-Requested-With'] = 'iit-panel';
  let token = null;
  try { token = sessionStorage.getItem('iit-hub-admin-token'); } catch {}
  if (token) opt.headers.Authorization = 'Bearer ' + token;
  const r = await fetch('/api' + path, opt);
  if (r.status === 401) { document.body.innerHTML = '<div class="tm-login">Inicie sesión en el panel y vuelva a abrir Protocolos.</div>'; throw new Error('sin sesión'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('error ' + r.status));
  return d;
}
const role = () => st.me?.user?.role || 'admin';
const isStaff = () => role() !== 'cliente';
const canCfg = () => isStaff() && st.d?.canConfigure;
function toast(msg, err) {
  const t = $('#tm-toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3800);
}
function rel(ts) {
  if (!ts) return 'sin lectura';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  return `hace ${Math.floor(s / 3600)} h`;
}
const verMenor = (a, b) => {
  const x = String(a || '0').split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i]; }
  return false;
};
const sid = () => encodeURIComponent(st.sel);
const close = (id) => $(id).classList.add('hidden');
const open = (id) => $(id).classList.remove('hidden');

// ---------- lista ----------

function renderList() {
  const q = $('#pr-search').value.trim().toLowerCase();
  const only = $('#pr-only').checked;
  const items = st.list.filter((x) => (!only || x.devices || x.queries) && (!q || `${x.name} ${x.client || ''} ${x.machineId}`.toLowerCase().includes(q)));
  const groups = new Map();
  for (const x of items.sort((a, b) => (b.devices + b.queries) - (a.devices + a.queries) || a.name.localeCompare(b.name))) {
    const g = x.client || 'Sin cliente';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  $('#pr-sites').innerHTML = [...groups].map(([g, xs]) => `<div class="tm-group"><div class="tm-group-head">${esc(g)}</div>${xs.map((x) => {
    const dot = !x.agent.online ? 'off' : x.agent.protocolos ? 'on' : 'stale';
    const sub = x.devices || x.queries ? `${x.devices} Modbus · ${x.queries} Telnet` : x.agent.online ? (x.agent.protocolos ? 'sin configurar' : `agente ${esc(x.agent.version)}`) : 'agente desconectado';
    return `<button class="tm-dev ${x.machineId === st.sel ? 'active' : ''}" data-site="${esc(x.machineId)}"><span class="tm-dot ${dot}"></span><span class="tm-dev-name">${esc(x.name)}<small>${sub}</small></span></button>`;
  }).join('')}</div>`).join('') || '<div class="tm-none">Sin equipos.</div>';
}

// ---------- detalle ----------

function agentNote(d) {
  if (!isStaff()) return '';
  const ag = d.agent;
  if (!ag.online) return '<div class="pr-note"><span class="tm-dot off"></span> El agente de esta Raspberry no está conectado: la configuración se aplicará cuando vuelva.</div>';
  if (!ag.protocolos || verMenor(ag.version, AGENTE_PROTO)) return `<div class="pr-note warn"><span class="tm-dot stale"></span> El agente es ${esc(ag.version)}: Protocolos necesita <b>${AGENTE_PROTO}</b>. Actualícelo desde la ventana <a href="control.html?m=${sid()}" target="_blank" rel="noopener">Control</a> (⬆ Actualizar agente).</div>`;
  return '';
}

function regValue(r) {
  if (r.valor == null) return '<b class="pr-v off">—</b>';
  if (r.funcion <= 2) return `<b class="pr-v ${r.valor ? 'on' : ''}">${r.valor ? 'ON' : 'OFF'}</b>`;
  return `<b class="pr-v">${esc(K.num(r.valor))}<small>${esc(r.unidad || '')}</small></b>`;
}

function deviceCard(e) {
  const state = !e.enabled ? ['off', 'pausado'] : e.error ? ['crit', 'sin respuesta'] : e.ts ? ['ok', 'responde'] : ['off', 'sin datos'];
  const where = e.transport === 'rtu' ? `RTU · ${esc(e.bus || '')}` : `TCP · ${esc(e.host || '')}:${e.puertoTcp || ''}`;
  return `<article class="kt pr-card ${state[0] === 'crit' ? 'crit' : ''}">
    <div class="kt-head"><span class="kt-title">${esc(e.name)}</span><span class="kpill ${state[0]}">${state[1]}</span></div>
    ${isStaff() ? `<div class="kt-sub">${where} · unidad ${e.unidad} · cada ${e.intervalo} s</div>` : ''}
    ${e.error ? `<div class="pr-err">${esc(e.error)}</div>` : ''}
    <div class="pr-rows">${e.registros.map((r) => `<div class="pr-row"><span>${esc(r.nombre)}</span>${regValue(r)}${canCfg() && r.escribible ? `<button class="btn tiny" data-act="write" data-dev="${esc(e.id)}" data-key="${esc(r.clave)}" title="Escribir">✎</button>` : ''}</div>`).join('') || '<div class="hint">Sin registros: edite el equipo.</div>'}</div>
    <div class="kt-foot"><span>${rel(e.ts)}</span><span>${canCfg() ? `<button class="btn tiny" data-act="dev" data-dev="${esc(e.id)}">Editar</button>` : ''}</span></div>
  </article>`;
}

function queryCard(q) {
  const state = !q.enabled ? ['off', 'pausada'] : q.error ? ['crit', 'error'] : q.ts ? ['ok', 'responde'] : ['off', 'sin datos'];
  return `<article class="kt pr-card ${state[0] === 'crit' ? 'crit' : ''}">
    <div class="kt-head"><span class="kt-title">${esc(q.name)}</span><span class="kpill ${state[0]}">${state[1]}</span></div>
    ${isStaff() ? `<div class="kt-sub">Telnet ${esc(q.host)}:${q.puerto} · cada ${q.intervalo} s${q.usuario ? ` · ${esc(q.usuario)}` : ''}</div>` : ''}
    ${q.error ? `<div class="pr-err">${esc(q.error)}</div>` : q.aviso ? `<div class="pr-warn">${esc(q.aviso)}</div>` : ''}
    <div class="pr-rows">${q.patrones.map((p) => `<div class="pr-row"><span>${esc(p.nombre)}</span>${regValue({ ...p, funcion: 3 })}</div>`).join('')}</div>
    <div class="kt-foot"><span>${rel(q.ts)}</span><span>${canCfg() ? `<button class="btn tiny" data-act="term-tn" data-host="${esc(q.host)}" data-port="${q.puerto}">Terminal</button> <button class="btn tiny" data-act="q" data-q="${esc(q.id)}">Editar</button>` : ''}</span></div>
  </article>`;
}

function busChips(d) {
  if (!isStaff()) return '';
  const chips = d.buses.map((b) => {
    const e = b.estado;
    const dot = !e ? 'off' : e.error ? 'stale' : e.terminal ? 'wait' : e.abierto ? 'on' : 'off';
    const sub = e?.error ? esc(e.error) : e?.terminal ? 'en uso por una terminal' : `${b.baudios} ${b.datos}${b.paridad}${b.parada}`;
    return `<div class="pr-bus"><span class="tm-dot ${dot}"></span><span><b>${esc(b.nombre)}</b><small>${esc(b.puerto)} · ${sub}</small></span>
      ${canCfg() ? `<button class="btn tiny" data-act="term-serie" data-bus="${esc(b.id)}" title="Terminal serie (pausa el sondeo del bus)">Terminal</button><button class="btn tiny" data-act="bus" data-bus="${esc(b.id)}">Editar</button>` : ''}</div>`;
  }).join('');
  return `<div class="pr-buses">${chips || '<div class="hint">Sin buses RS485. Conecte un adaptador USB-RS485 a la Raspberry y agréguelo.</div>'}</div>`;
}

function renderMain() {
  const d = st.d;
  if (!d) { $('#pr-main').innerHTML = '<div class="tm-empty">Elija la Raspberry de una sede.</div>'; return; }
  const dot = d.agent.online && d.agent.protocolos ? 'on' : d.agent.online ? 'stale' : 'off';
  const actions = canCfg() ? (st.tab === 'modbus'
    ? '<button class="btn small primary" data-act="dev-new">＋ Equipo Modbus</button><button class="btn small" data-act="bus-new">＋ Bus RS485</button><button class="btn small" data-act="exp">Explorador</button>'
    : '<button class="btn small primary" data-act="q-new">＋ Consulta automática</button><button class="btn small" data-act="term-tn">Abrir terminal Telnet</button>') : '';
  const head = `<div class="tm-head"><div><h1><span class="tm-dot ${dot}"></span>${esc(d.name)}</h1>
    <div class="sub">${esc(d.client || 'Sin cliente')} · <code>${esc(d.machineId)}</code>${d.agent.online ? ` · agente ${esc(d.agent.version)}` : ''}</div></div><div class="actions">${actions}</div></div>`;
  let body;
  if (st.tab === 'modbus') {
    body = (isStaff() ? `<h3 class="pr-h">Buses RS485</h3>${busChips(d)}` : '') + `<h3 class="pr-h">Equipos Modbus</h3>`
      + (d.equipos.length ? `<div class="pr-grid">${d.equipos.map(deviceCard).join('')}</div>` : `<div class="tm-intro"><p>Sin equipos Modbus. ${canCfg() ? 'Use <b>＋ Equipo Modbus</b>: hay perfiles listos para medidores Eastron y sensores XY-MD02; para UPS, PLC o variadores use “Genérico” con los registros del manual (el <b>Explorador</b> ayuda a encontrarlos).' : ''}</p></div>`);
  } else {
    body = `<h3 class="pr-h">Consultas Telnet automáticas</h3>`
      + (d.consultas.length ? `<div class="pr-grid">${d.consultas.map(queryCard).join('')}</div>` : `<div class="tm-intro"><p>Sin consultas. ${canCfg() ? 'Una consulta entra por Telnet a un equipo de la sede (tarjeta de UPS, switch, PLC), manda comandos y toma números de la respuesta para Telemetría. <b>Abrir terminal Telnet</b> sirve para explorarlo a mano.' : ''}</p></div>`);
  }
  $('#pr-main').innerHTML = head + agentNote(d) + body;
}

async function loadList() {
  try { st.list = await api('GET', '/protocolos'); renderList(); } catch (e) { $('#pr-status').textContent = e.message; }
}
async function loadSite(id = st.sel) {
  if (!id) return;
  try {
    const d = await api('GET', `/protocolos/${encodeURIComponent(id)}`);
    if (id !== st.sel) return;
    st.d = d;
    renderMain();
    $('#pr-status').textContent = 'actualizado ' + new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { $('#pr-status').textContent = e.message; }
}
function select(id) {
  st.sel = id; st.d = null;
  try { history.replaceState(null, '', `?m=${encodeURIComponent(id)}${st.tab === 'telnet' ? '&tab=telnet' : ''}`); } catch {}
  document.body.classList.remove('side-open');
  renderList(); renderMain(); loadSite(id);
}

// ---------- bus ----------

function openBus(id) {
  const d = st.d; const b = id ? d.buses.find((x) => x.id === id) : null;
  const f = $('#pr-bus-form'); f.reset();
  f.baudios.innerHTML = d.baudios.map((x) => `<option ${x === (b?.baudios ?? 9600) ? 'selected' : ''}>${x}</option>`).join('');
  const ports = d.live?.puertos || [];
  $('#pr-ports').innerHTML = ports.map((p) => `<option value="${esc(p)}">`).join('');
  $('#pr-ports-hint').textContent = ports.length ? `Detectados en la Raspberry: ${ports.join(', ')}` : 'La Raspberry no informó puertos (¿agente conectado y adaptador enchufado?).';
  f.id.value = b?.id || (d.buses.length ? `rs485-${d.buses.length + 1}` : 'rs485'); f.id.readOnly = !!b;
  f.nombre.value = b?.nombre || ''; f.puerto.value = b?.puerto || ports[0] || '/dev/ttyUSB0';
  f.paridad.value = b?.paridad || 'N'; f.datos.value = String(b?.datos || 8); f.parada.value = String(b?.parada || 1);
  $('#pr-bus-title').textContent = b ? `Bus ${b.nombre}` : 'Nuevo bus RS485';
  $('#pr-bus-del').classList.toggle('hidden', !b);
  open('#pr-bus-modal');
}

// ---------- equipo ----------

const FUNCS = [[1, '1 Bobina'], [2, '2 Entrada discreta'], [3, '3 Holding'], [4, '4 Entrada']];
function regRow(r = {}) {
  const fn = r.funcion ?? 3;
  return `<tr>
    <td><input data-f="clave" value="${esc(r.clave || '')}" maxlength="24" placeholder="voltaje"></td>
    <td><input data-f="nombre" value="${esc(r.nombre || '')}" maxlength="40" placeholder="Voltaje"></td>
    <td><select data-f="funcion">${FUNCS.map(([v, t]) => `<option value="${v}" ${v === fn ? 'selected' : ''}>${t}</option>`).join('')}</select></td>
    <td><input data-f="dir" value="${r.dir ?? 0}" inputmode="numeric" class="n"></td>
    <td><select data-f="formato">${['u16', 'i16', 'u32', 'i32', 'f32', 'bit'].map((x) => `<option ${x === (r.formato || (fn <= 2 ? 'bit' : 'u16')) ? 'selected' : ''}>${x}</option>`).join('')}</select></td>
    <td><select data-f="orden"><option ${r.orden !== 'cdab' ? 'selected' : ''}>abcd</option><option ${r.orden === 'cdab' ? 'selected' : ''}>cdab</option></select></td>
    <td><input data-f="escala" value="${r.escala ?? 1}" inputmode="decimal" class="n"></td>
    <td><input data-f="offset" value="${r.offset ?? 0}" inputmode="decimal" class="n"></td>
    <td><input data-f="unidad" value="${esc(r.unidad || '')}" maxlength="10" class="n"></td>
    <td><input type="checkbox" data-f="escribible" ${r.escribible ? 'checked' : ''}></td>
    <td><button type="button" class="btn tiny" data-act="row-del" title="Quitar">✕</button></td></tr>`;
}
function rowsData(tbody) {
  return [...tbody.querySelectorAll('tr')].map((tr) => {
    const o = {};
    tr.querySelectorAll('[data-f]').forEach((el) => { o[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.value.trim(); });
    return o;
  }).filter((o) => o.clave || o.regex || o.nombre);
}
function setTransport(t) {
  document.querySelectorAll('#pr-dev-form .pr-rtu').forEach((e) => e.classList.toggle('hidden', t !== 'rtu'));
  document.querySelectorAll('#pr-dev-form .pr-tcp').forEach((e) => e.classList.toggle('hidden', t !== 'tcp'));
}
function openDevice(id) {
  const d = st.d; const e = id ? d.equipos.find((x) => x.id === id) : null;
  st.edit = e?.id || null;
  const f = $('#pr-dev-form'); f.reset();
  $('#pr-profile').innerHTML = d.perfiles.map((p) => `<option value="${esc(p.id)}" ${p.id === (e?.perfil || 'generico') ? 'selected' : ''}>${esc(p.nombre)}</option>`).join('');
  $('#pr-dev-bus').innerHTML = d.buses.map((b) => `<option value="${esc(b.id)}" ${b.id === e?.bus ? 'selected' : ''}>${esc(b.nombre)} (${esc(b.puerto)})</option>`).join('') || '<option value="">— agregue un bus RS485 —</option>';
  f.nombre.value = e?.name || ''; f.transporte.value = e?.transport || (d.buses.length ? 'rtu' : 'tcp');
  f.host.value = e?.host || ''; f.puertoTcp.value = e?.puertoTcp || 502; f.unidad.value = e?.unidad ?? 1;
  f.intervalo.value = e?.intervalo || 10; f.timeout.value = e?.timeout || 1000; f.activo.checked = e ? e.enabled : true;
  setTransport(f.transporte.value);
  $('#pr-regs').innerHTML = (e?.registros || []).map(regRow).join('') || regRow();
  $('#pr-dev-title').textContent = e ? e.name : 'Nuevo equipo Modbus';
  $('#pr-dev-del').classList.toggle('hidden', !e);
  open('#pr-dev-modal');
}

// ---------- consulta ----------

function patRow(p = {}) {
  return `<tr><td><input data-f="clave" value="${esc(p.clave || '')}" maxlength="24" placeholder="bateria"></td>
    <td><input data-f="nombre" value="${esc(p.nombre || '')}" maxlength="40" placeholder="Batería"></td>
    <td><input data-f="regex" value="${esc(p.regex || '')}" maxlength="200" placeholder="Battery Capacity:\\s*([\\d.]+)" class="rx" spellcheck="false"></td>
    <td><input data-f="escala" value="${p.escala ?? 1}" class="n"></td>
    <td><input data-f="unidad" value="${esc(p.unidad || '')}" maxlength="10" class="n"></td>
    <td><button type="button" class="btn tiny" data-act="row-del">✕</button></td></tr>`;
}
function openQuery(id) {
  const q = id ? st.d.consultas.find((x) => x.id === id) : null;
  st.edit = q?.id || null;
  const f = $('#pr-q-form'); f.reset();
  f.nombre.value = q?.name || ''; f.host.value = q?.host || ''; f.puerto.value = q?.puerto || 23; f.intervalo.value = q?.intervalo || 300;
  f.usuario.value = q?.usuario || ''; f.clave.value = ''; $('#pr-q-pass').placeholder = q?.claveSet ? '•••••• (guardada; vacío la conserva)' : '';
  f.comandos.value = (q?.comandos || []).join('\n'); f.activo.checked = q ? q.enabled : true;
  $('#pr-pats').innerHTML = (q?.patrones || []).map(patRow).join('') || patRow();
  $('#pr-q-title').textContent = q ? q.name : 'Nueva consulta Telnet';
  $('#pr-q-del').classList.toggle('hidden', !q);
  open('#pr-q-modal');
}

// ---------- terminal ----------

async function openTerminal(body) {
  const w = window.open('about:blank', '_blank'); // se abre ya (los navegadores bloquean ventanas tras un await)
  try {
    const r = await api('POST', `/protocolos/${sid()}/terminal`, body);
    const url = `terminal.html#t=${encodeURIComponent(r.ticket)}&tipo=${r.tipo}&l=${encodeURIComponent(r.label)}`;
    if (w) w.location = url; else location.href = url;
  } catch (e) { if (w) w.close(); toast(e.message, true); }
}

// ---------- eventos ----------

document.addEventListener('click', async (e) => {
  const t = e.target;
  if (t.closest('[data-close]') || t.classList.contains('overlay')) { t.closest('.overlay')?.classList.add('hidden'); return; }
  const s = t.closest('[data-site]');
  if (s) return select(s.dataset.site);
  const tab = t.closest('[data-tab]');
  if (tab) {
    st.tab = tab.dataset.tab;
    document.querySelectorAll('#pr-tabs [data-tab]').forEach((b) => b.classList.toggle('active', b === tab));
    try { history.replaceState(null, '', `?m=${sid()}${st.tab === 'telnet' ? '&tab=telnet' : ''}`); } catch {}
    return renderMain();
  }
  const b = t.closest('[data-act]');
  if (!b) return;
  const a = b.dataset.act;
  try {
    if (a === 'bus-new') return openBus(null);
    if (a === 'bus') return openBus(b.dataset.bus);
    if (a === 'dev-new') return openDevice(null);
    if (a === 'dev') return openDevice(b.dataset.dev);
    if (a === 'q-new') return openQuery(null);
    if (a === 'q') return openQuery(b.dataset.q);
    if (a === 'row-del') return b.closest('tr').remove();
    if (a === 'term-serie') return openTerminal({ tipo: 'serie', bus: b.dataset.bus });
    if (a === 'term-tn') {
      const f = $('#pr-tn-form'); f.reset();
      if (b.dataset.host) { f.host.value = b.dataset.host; f.puerto.value = b.dataset.port; }
      return open('#pr-tn-modal');
    }
    if (a === 'exp') {
      $('#pr-exp-src').innerHTML = st.d.buses.map((x) => `<option value="bus:${esc(x.id)}">RS485 · ${esc(x.nombre)}</option>`).join('') + '<option value="tcp">Red · Modbus TCP</option>';
      $('#pr-exp-out').innerHTML = '';
      document.querySelectorAll('.pr-exp-tcp').forEach((x) => x.classList.toggle('hidden', $('#pr-exp-src').value !== 'tcp'));
      return open('#pr-exp-modal');
    }
    if (a === 'write') {
      const dev = st.d.equipos.find((x) => x.id === b.dataset.dev);
      const r = dev?.registros.find((x) => x.clave === b.dataset.key);
      if (!r) return;
      st.edit = { dev: dev.id, clave: r.clave, coil: r.funcion === 1 };
      $('#pr-w-title').textContent = `Escribir · ${r.nombre}`;
      $('#pr-w-sub').textContent = `${dev.name} · valor actual ${r.valor ?? '—'} ${r.unidad || ''}`;
      $('#pr-w-num').classList.toggle('hidden', r.funcion === 1);
      $('#pr-w-coil').classList.toggle('hidden', r.funcion !== 1);
      $('#pr-w-send').classList.toggle('hidden', r.funcion === 1);
      $('#pr-write-form').valor.required = r.funcion !== 1;
      $('#pr-write-form').valor.value = r.valor ?? '';
      return open('#pr-write-modal');
    }
  } catch (err) { toast(err.message, true); }
});

$('#pr-transport').addEventListener('change', (e) => setTransport(e.target.value));
$('#pr-exp-src').addEventListener('change', (e) => document.querySelectorAll('.pr-exp-tcp').forEach((x) => x.classList.toggle('hidden', e.target.value !== 'tcp')));
$('#pr-reg-add').addEventListener('click', () => $('#pr-regs').insertAdjacentHTML('beforeend', regRow()));
$('#pr-pat-add').addEventListener('click', () => $('#pr-pats').insertAdjacentHTML('beforeend', patRow()));
// elegir un perfil llena los registros (si la tabla está vacía o se confirma) y sugiere la velocidad
$('#pr-profile').addEventListener('change', (e) => {
  const p = st.d.perfiles.find((x) => x.id === e.target.value);
  if (!p) return;
  const has = rowsData($('#pr-regs')).length;
  if (p.registros.length && (!has || confirm('¿Reemplazar los registros por los del perfil?'))) $('#pr-regs').innerHTML = p.registros.map(regRow).join('');
  $('#pr-dev-form').unidad.value = p.unidad;
  const bus = st.d.buses.find((x) => x.id === $('#pr-dev-bus').value);
  if (bus && $('#pr-dev-form').transporte.value === 'rtu' && bus.baudios !== p.serie.baudios) toast(`Este equipo suele venir a ${p.serie.baudios} baudios ${p.serie.datos}${p.serie.paridad}${p.serie.parada}; el bus está a ${bus.baudios}.`);
});

$('#pr-bus-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('PUT', `/protocolos/${sid()}/buses/${encodeURIComponent(f.id.value.trim())}`, { nombre: f.nombre.value, puerto: f.puerto.value.trim(), baudios: Number(f.baudios.value), paridad: f.paridad.value, datos: Number(f.datos.value), parada: Number(f.parada.value) });
    close('#pr-bus-modal'); toast('Bus guardado'); loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});
$('#pr-bus-del').addEventListener('click', async () => {
  const f = $('#pr-bus-form');
  if (!confirm(`¿Quitar el bus ${f.nombre.value}?`)) return;
  try { await api('DELETE', `/protocolos/${sid()}/buses/${encodeURIComponent(f.id.value)}`); close('#pr-bus-modal'); toast('Bus quitado'); loadSite(); }
  catch (err) { toast(err.message, true); }
});

$('#pr-dev-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { nombre: f.nombre.value, perfil: f.perfil.value, transporte: f.transporte.value, bus: f.bus.value, host: f.host.value.trim(), puertoTcp: f.puertoTcp.value, unidad: f.unidad.value, intervalo: f.intervalo.value, timeout: f.timeout.value, activo: f.activo.checked, registros: rowsData($('#pr-regs')) };
  try {
    await api(st.edit ? 'PUT' : 'POST', st.edit ? `/protocolos/${sid()}/equipos/${encodeURIComponent(st.edit)}` : `/protocolos/${sid()}/equipos`, body);
    close('#pr-dev-modal'); toast('Equipo guardado'); loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});
$('#pr-dev-del').addEventListener('click', async () => {
  if (!st.edit || !confirm('¿Quitar este equipo? Sus lecturas en Telemetría se conservan.')) return;
  try { await api('DELETE', `/protocolos/${sid()}/equipos/${encodeURIComponent(st.edit)}`); close('#pr-dev-modal'); toast('Equipo quitado'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});

async function doWrite(valor) {
  const w = st.edit;
  try {
    await api('POST', `/protocolos/${sid()}/equipos/${encodeURIComponent(w.dev)}/escribir`, { clave: w.clave, valor });
    close('#pr-write-modal'); toast('Escrito en el equipo'); loadSite();
  } catch (err) { toast(err.message, true); }
}
$('#pr-write-form').addEventListener('submit', (e) => { e.preventDefault(); doWrite(Number(String(e.target.valor.value).replace(',', '.'))); });
$('#pr-w-coil').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (b) doWrite(Number(b.dataset.v)); });

$('#pr-exp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const src = f.origen.value;
  const body = { unidad: f.unidad.value, funcion: f.funcion.value, dir: f.dir.value, cant: f.cant.value, ...(src === 'tcp' ? { host: f.host.value.trim(), puertoTcp: f.puertoTcp.value } : { bus: src.slice(4) }) };
  $('#pr-exp-out').innerHTML = '<div class="hint">Leyendo…</div>';
  try {
    const r = await api('POST', `/protocolos/${sid()}/leer`, body);
    const fn = Number(body.funcion);
    $('#pr-exp-out').innerHTML = `<table class="pr-exp"><thead><tr><th>Dir.</th>${fn <= 2 ? '<th>Bit</th>' : '<th>u16</th><th>i16</th><th>hex</th><th>f32 (con la siguiente)</th>'}</tr></thead><tbody>${r.valores.map((v, i) => {
      if (fn <= 2) return `<tr><td>${r.dir + i}</td><td>${v}</td></tr>`;
      const i16 = v > 32767 ? v - 65536 : v;
      let f32 = '';
      if (i + 1 < r.valores.length) { const dv = new DataView(new ArrayBuffer(4)); dv.setUint16(0, v); dv.setUint16(2, r.valores[i + 1]); const x = dv.getFloat32(0); f32 = Number.isFinite(x) && Math.abs(x) < 1e9 ? K.num(x, 3) : '—'; }
      return `<tr><td>${r.dir + i}</td><td>${v}</td><td>${i16}</td><td>0x${v.toString(16).padStart(4, '0')}</td><td>${f32}</td></tr>`;
    }).join('')}</tbody></table>`;
  } catch (err) { $('#pr-exp-out').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
});

$('#pr-q-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { nombre: f.nombre.value, host: f.host.value.trim(), puerto: f.puerto.value, intervalo: f.intervalo.value, usuario: f.usuario.value, comandos: f.comandos.value, activo: f.activo.checked, patrones: rowsData($('#pr-pats')) };
  if (f.clave.value) body.clave = f.clave.value;
  try {
    await api(st.edit ? 'PUT' : 'POST', st.edit ? `/protocolos/${sid()}/consultas/${encodeURIComponent(st.edit)}` : `/protocolos/${sid()}/consultas`, body);
    close('#pr-q-modal'); toast('Consulta guardada'); loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});
$('#pr-q-del').addEventListener('click', async () => {
  if (!st.edit || !confirm('¿Quitar esta consulta?')) return;
  try { await api('DELETE', `/protocolos/${sid()}/consultas/${encodeURIComponent(st.edit)}`); close('#pr-q-modal'); toast('Consulta quitada'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});
$('#pr-tn-form').addEventListener('submit', (e) => {
  e.preventDefault();
  close('#pr-tn-modal');
  openTerminal({ tipo: 'telnet', host: e.target.host.value.trim(), puerto: Number(e.target.puerto.value) || 23 });
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.overlay:not(.hidden)').forEach((o) => o.classList.add('hidden')); });
$('#pr-search').addEventListener('input', renderList);
$('#pr-only').addEventListener('change', renderList);
$('#pr-refresh').addEventListener('click', () => { loadList(); loadSite(); });
$('#tm-menu').addEventListener('click', () => document.body.classList.toggle('side-open'));

(async function start() {
  try { st.me = await api('GET', '/auth/me'); } catch {}
  if (!isStaff()) { $('#pr-only').checked = true; $('#pr-only').closest('label').classList.add('hidden'); }
  const q = new URLSearchParams(location.search);
  if (q.get('tab') === 'telnet') { st.tab = 'telnet'; document.querySelectorAll('#pr-tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'telnet')); }
  await loadList();
  const m = q.get('m');
  const first = m && st.list.find((x) => x.machineId === m) ? m : (st.list.find((x) => x.devices || x.queries) || st.list.find((x) => x.agent.online) || st.list[0])?.machineId;
  if (first) select(first);
  setInterval(() => {
    if (document.hidden || document.querySelector('.overlay:not(.hidden)')) return;
    loadSite(); loadList();
  }, REFRESH);
}());
