'use strict';
// Ventana Protocolos (v2.10): RS485/Modbus RTU, Modbus TCP y Telnet por la Raspberry de la sede.
// v2.11: BACnet/IP (descubrir, objetos, escribir con prioridad, COV), KNX (direcciones de grupo, importar de
// ETS, monitor de bus) y pasarela Modbus TCP → RTU por bus.
// Ver y leer: cualquier rol que vea la sede. Configurar, escribir, explorar y abrir terminales: personal.

const K = window.IITKpi;
const $ = (s, el = document) => el.querySelector(s);
const esc = K.esc;
const REFRESH = 5000;
const AGENTE_PROTO = '1.7.0';
const AGENTE_BK = '1.8.0';
const TABS = ['modbus', 'bacnet', 'knx', 'telnet'];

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
  const total = (x) => (x.devices || 0) + (x.queries || 0) + (x.bacnet || 0) + (x.knx || 0);
  const items = st.list.filter((x) => (!only || total(x)) && (!q || `${x.name} ${x.client || ''} ${x.machineId}`.toLowerCase().includes(q)));
  const groups = new Map();
  for (const x of items.sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name))) {
    const g = x.client || 'Sin cliente';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  $('#pr-sites').innerHTML = [...groups].map(([g, xs]) => `<div class="tm-group"><div class="tm-group-head">${esc(g)}</div>${xs.map((x) => {
    const dot = !x.agent.online ? 'off' : x.agent.protocolos ? 'on' : 'stale';
    const parts = [[x.devices, 'Modbus'], [x.bacnet, 'BACnet'], [x.knx, 'KNX'], [x.queries, 'Telnet']].filter(([n]) => n).map(([n, t]) => `${n} ${t}`);
    const sub = parts.length ? parts.join(' · ') : x.agent.online ? (x.agent.protocolos ? 'sin configurar' : `agente ${esc(x.agent.version)}`) : 'agente desconectado';
    return `<button class="tm-dev ${x.machineId === st.sel ? 'active' : ''}" data-site="${esc(x.machineId)}"><span class="tm-dot ${dot}"></span><span class="tm-dev-name">${esc(x.name)}<small>${sub}</small></span></button>`;
  }).join('')}</div>`).join('') || '<div class="tm-none">Sin equipos.</div>';
}

// ---------- detalle ----------

function agentNote(d) {
  if (!isStaff()) return '';
  const ag = d.agent;
  if (!ag.online) return '<div class="pr-note"><span class="tm-dot off"></span> El agente de esta Raspberry no está conectado: la configuración se aplicará cuando vuelva.</div>';
  const need = ['bacnet', 'knx'].includes(st.tab) || d.buses?.some((b) => b.pasarela) ? AGENTE_BK : AGENTE_PROTO;
  if (!ag.protocolos || verMenor(ag.version, need)) return `<div class="pr-note warn"><span class="tm-dot stale"></span> El agente es ${esc(ag.version)}: ${need === AGENTE_BK ? 'BACnet, KNX y la pasarela Modbus necesitan' : 'Protocolos necesita'} <b>${need}</b>. Actualícelo desde la ventana <a href="control.html?m=${sid()}" target="_blank" rel="noopener">Control</a> (⬆ Actualizar agente).</div>`;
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
    const g = b.pasarela; const gs = b.pasarelaEstado;
    const gw = g ? `<small class="pr-gw-chip">⇄ Modbus TCP :${g.puerto} ${g.acceso === 'red' ? 'red' : 'local'}${g.soloLectura ? ' · lectura' : ' · escritura'}${gs ? (gs.error ? ` · ${esc(gs.error)}` : ` · ${gs.conexiones} conex. · ${gs.peticiones} pet.`) : ''}</small>` : '';
    return `<div class="pr-bus"><span class="tm-dot ${dot}"></span><span><b>${esc(b.nombre)}</b><small>${esc(b.puerto)} · ${sub}</small>${gw}</span>
      ${canCfg() ? `<button class="btn tiny" data-act="term-serie" data-bus="${esc(b.id)}" title="Terminal serie (pausa el sondeo del bus)">Terminal</button><button class="btn tiny" data-act="bus" data-bus="${esc(b.id)}">Editar</button>` : ''}</div>`;
  }).join('');
  return `<div class="pr-buses">${chips || '<div class="hint">Sin buses RS485. Conecte un adaptador USB-RS485 a la Raspberry y agréguelo.</div>'}</div>`;
}

function bacnetCard(e) {
  const state = !e.enabled ? ['off', 'pausado'] : e.error ? ['crit', 'con errores'] : e.ts ? ['ok', 'responde'] : ['off', 'sin datos'];
  return `<article class="kt pr-card ${state[0] === 'crit' ? 'crit' : ''}">
    <div class="kt-head"><span class="kt-title">${esc(e.name)}</span><span class="kpill ${state[0]}">${state[1]}</span></div>
    ${isStaff() ? `<div class="kt-sub">BACnet ${esc(e.host)}:${e.puerto} · dispositivo ${e.instancia} · cada ${e.intervalo} s${e.cov ? ` · COV${e.covAt ? ' ✓' : ''}` : ''}</div>` : ''}
    ${e.error ? `<div class="pr-err">${esc(e.error)}</div>` : e.aviso ? `<div class="pr-warn">${esc(e.aviso)}</div>` : ''}
    <div class="pr-rows">${e.objetos.map((o) => `<div class="pr-row"><span>${esc(o.nombre)}${isStaff() ? `<span class="pr-tag">${esc(o.tipo)}:${o.instancia}</span>` : ''}</span>${regValue({ ...o, funcion: ['bi', 'bo', 'bv'].includes(o.tipo) ? 1 : 3 })}${canCfg() && o.escribible ? `<button class="btn tiny" data-act="bwrite" data-dev="${esc(e.id)}" data-key="${esc(o.clave)}" title="Escribir">✎</button>` : ''}</div>`).join('') || '<div class="hint">Sin objetos: edite el equipo.</div>'}</div>
    <div class="kt-foot"><span>${rel(e.ts)}</span><span>${canCfg() ? `<button class="btn tiny" data-act="bac" data-dev="${esc(e.id)}">Editar</button>` : ''}</span></div>
  </article>`;
}

const knxVal = (a) => {
  if (a.valor == null) return '<b class="pr-v off">—</b>';
  if (a.dpt?.startsWith('1.')) return `<b class="pr-v ${a.valor ? 'on' : ''}">${a.valor ? 'ON' : 'OFF'}</b>`;
  return `<b class="pr-v">${esc(K.num(a.valor))}<small>${esc(a.unidad || '')}</small></b>`;
};

function knxBody(d) {
  const k = d.knx;
  if (!k) return `<div class="tm-intro"><p>KNX no está configurado. ${canCfg() ? 'Use <b>Interfaz KNX</b> con la IP de la interfaz o router KNXnet/IP de la sede; luego importe las direcciones de grupo desde ETS (<b>Importar ETS</b>) o agréguelas a mano.' : ''}</p></div>`;
  const dot = !k.enabled ? 'off' : k.conectado ? 'on' : 'stale';
  const estado = !k.enabled ? 'pausada' : k.conectado ? `conectada${k.ia ? ` como ${esc(k.ia)}` : ''}` : (k.error ? esc(k.error) : 'conectando…');
  const q = (st.knxQ || '').toLowerCase();
  const rows = k.direcciones.filter((a) => !q || `${a.ga} ${a.nombre}`.toLowerCase().includes(q));
  let lastMain = null;
  const trs = rows.slice(0, 400).map((a) => {
    const main = a.ga.split('/')[0];
    const head = main !== lastMain ? `<tr class="sub"><td colspan="6">Grupo principal ${esc(main)}</td></tr>` : '';
    lastMain = main;
    const isBool = a.dpt?.startsWith('1.');
    const acts = [];
    if (canCfg() && a.escribible) acts.push(isBool ? `<button class="btn tiny" data-act="kset" data-ga="${esc(a.ga)}" data-v="1">ON</button><button class="btn tiny" data-act="kset" data-ga="${esc(a.ga)}" data-v="0">OFF</button>` : `<button class="btn tiny" data-act="kwrite" data-ga="${esc(a.ga)}" title="Escribir">✎</button>`);
    if (canCfg()) acts.push(`<button class="btn tiny" data-act="kread" data-ga="${esc(a.ga)}" title="Leer del bus">Leer</button><button class="btn tiny" data-act="ga" data-ga="${esc(a.ga)}">Editar</button>`);
    return `${head}<tr><td class="ga">${esc(a.ga)}</td><td>${esc(a.nombre)}${a.telemetria ? '<span class="pr-tag tm">Telemetría</span>' : ''}</td><td class="dpt">${esc(a.dpt || '')}</td><td>${knxVal(a)}</td><td class="act">${acts.join(' ')}</td></tr>`;
  }).join('');
  return `${isStaff() ? `<div class="pr-note"><span class="tm-dot ${dot}"></span> Interfaz ${esc(k.host)}:${k.puerto} · ${estado}${k.monitores ? ` · ${k.monitores} monitor(es) abiertos` : ''}</div>` : ''}
    <div class="pr-knx-bar"><input type="search" id="pr-knx-q" placeholder="Buscar dirección o nombre…" value="${esc(st.knxQ || '')}"><span class="pr-mini">${k.direcciones.length} direcciones${rows.length > 400 ? ' · se muestran 400: use el buscador' : ''}</span></div>
    ${k.direcciones.length ? `<table class="pr-ga"><thead><tr><th>Dirección</th><th>Nombre</th><th>DPT</th><th>Valor</th><th></th></tr></thead><tbody>${trs}</tbody></table>`
    : `<div class="tm-intro"><p>Sin direcciones de grupo. ${canCfg() ? 'Use <b>Importar ETS</b> o <b>＋ Dirección</b>.' : ''}</p></div>`}`;
}

function renderMain() {
  const d = st.d;
  if (!d) { $('#pr-main').innerHTML = '<div class="tm-empty">Elija la Raspberry de una sede.</div>'; return; }
  const keepFocus = document.activeElement?.id === 'pr-knx-q';
  const dot = d.agent.online && d.agent.protocolos ? 'on' : d.agent.online ? 'stale' : 'off';
  const ACTIONS = {
    modbus: '<button class="btn small primary" data-act="dev-new">＋ Equipo Modbus</button><button class="btn small" data-act="bus-new">＋ Bus RS485</button><button class="btn small" data-act="exp">Explorador</button>',
    bacnet: '<button class="btn small primary" data-act="bac-new">＋ Equipo BACnet</button><button class="btn small" data-act="disc">Descubrir</button>',
    knx: d.knx ? '<button class="btn small primary" data-act="ga-new">＋ Dirección</button><button class="btn small" data-act="imp">Importar ETS</button><button class="btn small" data-act="mon">Monitor de bus</button><button class="btn small" data-act="knx">Interfaz KNX</button>' : '<button class="btn small primary" data-act="knx">Interfaz KNX</button>',
    telnet: '<button class="btn small primary" data-act="q-new">＋ Consulta automática</button><button class="btn small" data-act="term-tn">Abrir terminal Telnet</button>',
  };
  const actions = canCfg() ? ACTIONS[st.tab] : '';
  const head = `<div class="tm-head"><div><h1><span class="tm-dot ${dot}"></span>${esc(d.name)}</h1>
    <div class="sub">${esc(d.client || 'Sin cliente')} · <code>${esc(d.machineId)}</code>${d.agent.online ? ` · agente ${esc(d.agent.version)}` : ''}</div></div><div class="actions">${actions}</div></div>`;
  let body;
  if (st.tab === 'modbus') {
    body = (isStaff() ? `<h3 class="pr-h">Buses RS485</h3>${busChips(d)}` : '') + `<h3 class="pr-h">Equipos Modbus</h3>`
      + (d.equipos.length ? `<div class="pr-grid">${d.equipos.map(deviceCard).join('')}</div>` : `<div class="tm-intro"><p>Sin equipos Modbus. ${canCfg() ? 'Use <b>＋ Equipo Modbus</b>: hay perfiles listos para medidores (Eastron, PZEM, Schneider), sensores XY-MD02, variadores Delta y el PLC LOGO! 8; para otros equipos use “Genérico” con los registros del manual (el <b>Explorador</b> ayuda a encontrarlos).' : ''}</p></div>`);
  } else if (st.tab === 'bacnet') {
    body = `<h3 class="pr-h">Equipos BACnet/IP</h3>`
      + (d.bacnet.length ? `<div class="pr-grid">${d.bacnet.map(bacnetCard).join('')}</div>` : `<div class="tm-intro"><p>Sin equipos BACnet. ${canCfg() ? 'Use <b>Descubrir</b> para encontrar los controladores de la red de la sede (UMA, chillers, tableros) y elegir qué objetos leer.' : ''}</p></div>`)
      + (isStaff() && d.bacnetLocal?.error ? `<div class="pr-err">${esc(d.bacnetLocal.error)}</div>` : '');
  } else if (st.tab === 'knx') {
    body = `<h3 class="pr-h">KNX</h3>${knxBody(d)}`;
  } else {
    body = `<h3 class="pr-h">Consultas Telnet automáticas</h3>`
      + (d.consultas.length ? `<div class="pr-grid">${d.consultas.map(queryCard).join('')}</div>` : `<div class="tm-intro"><p>Sin consultas. ${canCfg() ? 'Una consulta entra por Telnet a un equipo de la sede (tarjeta de UPS, switch, PLC), manda comandos y toma números de la respuesta para Telemetría. <b>Abrir terminal Telnet</b> sirve para explorarlo a mano.' : ''}</p></div>`);
  }
  $('#pr-main').innerHTML = head + agentNote(d) + body;
  if (keepFocus) { const i = $('#pr-knx-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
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
  try { history.replaceState(null, '', `?m=${encodeURIComponent(id)}${st.tab !== 'modbus' ? `&tab=${st.tab}` : ''}`); } catch {}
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
  const g = b?.pasarela;
  f.gw.checked = !!g; f.gwPuerto.value = g?.puerto || 5020 + d.buses.filter((x) => x.id !== b?.id && x.pasarela).length;
  f.gwAcceso.value = g?.acceso || 'equipo'; f.gwPermitidas.value = (g?.permitidas || []).join(', '); f.gwSoloLectura.checked = g ? g.soloLectura : true;
  gwToggle();
  $('#pr-bus-title').textContent = b ? `Bus ${b.nombre}` : 'Nuevo bus RS485';
  $('#pr-bus-del').classList.toggle('hidden', !b);
  open('#pr-bus-modal');
}

function gwToggle() {
  const f = $('#pr-bus-form');
  $('#pr-gw').classList.toggle('hidden', !f.gw.checked);
  document.querySelectorAll('.pr-gw-red').forEach((x) => x.classList.toggle('hidden', f.gwAcceso.value !== 'red'));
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
    try { history.replaceState(null, '', `?m=${sid()}${st.tab !== 'modbus' ? `&tab=${st.tab}` : ''}`); } catch {}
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
      st.edit = { kind: 'modbus', dev: dev.id, clave: r.clave, coil: r.funcion === 1 };
      return openWrite(`Escribir · ${r.nombre}`, `${dev.name} · valor actual ${r.valor ?? '—'} ${r.unidad || ''}`, r.funcion === 1, r.valor);
    }
    if (a === 'bwrite') {
      const dev = st.d.bacnet.find((x) => x.id === b.dataset.dev);
      const o = dev?.objetos.find((x) => x.clave === b.dataset.key);
      if (!o) return;
      st.edit = { kind: 'bacnet', dev: dev.id, clave: o.clave };
      const bin = ['bo', 'bv'].includes(o.tipo);
      openWrite(`Escribir · ${o.nombre}`, `${dev.name} · ${o.tipo}:${o.instancia} · valor actual ${o.valor ?? '—'} ${o.unidad || ''}`, bin, o.valor,
        { prio: o.prioridad, hint: o.tipo.startsWith('ms') ? 'Multiestado: 1, 2, 3… según los estados del equipo.' : 'Se escribe con la prioridad elegida; “Liberar” devuelve el control al equipo (o a una prioridad menor).' });
      return;
    }
    if (a === 'kwrite') {
      const g = st.d.knx.direcciones.find((x) => x.ga === b.dataset.ga);
      if (!g) return;
      st.edit = { kind: 'knx', ga: g.ga };
      return openWrite(`Enviar a ${g.ga}`, `${g.nombre} · DPT ${g.dpt} · valor actual ${g.valor ?? '—'} ${g.unidad || ''}`, g.dpt.startsWith('1.'), g.valor, { hint: `Tipo ${st.d.knxDpts?.[g.dpt]?.nombre || g.dpt}.` });
    }
    if (a === 'kset') {
      await api('POST', `/protocolos/${sid()}/knx/escribir`, { ga: b.dataset.ga, valor: Number(b.dataset.v) });
      toast(`Enviado a ${b.dataset.ga}`); return loadSite();
    }
    if (a === 'kread') {
      const r = await api('POST', `/protocolos/${sid()}/knx/leer`, { ga: b.dataset.ga });
      toast(`${r.ga} = ${r.valor ?? r.hex}${r.origen ? ` (respondió ${r.origen})` : ''}`); return loadSite();
    }
    if (a === 'bac-new') return openBacnet(null);
    if (a === 'bac') return openBacnet(st.d.bacnet.find((x) => x.id === b.dataset.dev));
    if (a === 'disc') { $('#pr-disc-out').innerHTML = ''; return open('#pr-disc-modal'); }
    if (a === 'disc-objs') return discoverObjects(b.dataset);
    if (a === 'disc-add') return addFromDiscovery();
    if (a === 'knx') return openKnx();
    if (a === 'ga-new') return openGa(null);
    if (a === 'ga') return openGa(st.d.knx.direcciones.find((x) => x.ga === b.dataset.ga));
    if (a === 'imp') { $('#pr-imp-file').value = ''; $('#pr-imp-out').innerHTML = ''; $('#pr-imp-actions').classList.add('hidden'); return open('#pr-imp-modal'); }
    if (a === 'mon') return openMonitor();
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
  if (p.transporte === 'tcp') { $('#pr-dev-form').transporte.value = 'tcp'; setTransport('tcp'); }
  const bus = st.d.buses.find((x) => x.id === $('#pr-dev-bus').value);
  if (bus && $('#pr-dev-form').transporte.value === 'rtu' && bus.baudios !== p.serie.baudios) toast(`Este equipo suele venir a ${p.serie.baudios} baudios ${p.serie.datos}${p.serie.paridad}${p.serie.parada}; el bus está a ${bus.baudios}.`);
});

$('#pr-bus-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const pasarela = f.gw.checked ? { activo: true, puerto: Number(f.gwPuerto.value), acceso: f.gwAcceso.value, permitidas: f.gwPermitidas.value, soloLectura: f.gwSoloLectura.checked } : null;
    await api('PUT', `/protocolos/${sid()}/buses/${encodeURIComponent(f.id.value.trim())}`, { nombre: f.nombre.value, puerto: f.puerto.value.trim(), baudios: Number(f.baudios.value), paridad: f.paridad.value, datos: Number(f.datos.value), parada: Number(f.parada.value), pasarela });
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

function openWrite(title, sub, onoff, valor, { prio = null, hint = '' } = {}) {
  const f = $('#pr-write-form');
  $('#pr-w-title').textContent = title;
  $('#pr-w-sub').textContent = sub;
  $('#pr-w-num').classList.toggle('hidden', onoff);
  $('#pr-w-coil').classList.toggle('hidden', !onoff);
  $('#pr-w-send').classList.toggle('hidden', onoff);
  $('#pr-w-prio').classList.toggle('hidden', prio === null);
  $('#pr-w-release').classList.toggle('hidden', prio === null);
  $('#pr-w-hint').classList.toggle('hidden', !hint);
  $('#pr-w-hint').textContent = hint;
  if (prio !== null) f.prioridad.value = String(prio);
  f.valor.required = !onoff;
  f.valor.value = valor ?? '';
  open('#pr-write-modal');
}

async function doWrite(valor) {
  const w = st.edit;
  try {
    if (w.kind === 'bacnet') await api('POST', `/protocolos/${sid()}/bacnet/${encodeURIComponent(w.dev)}/escribir`, { clave: w.clave, valor, prioridad: Number($('#pr-write-form').prioridad.value) });
    else if (w.kind === 'knx') await api('POST', `/protocolos/${sid()}/knx/escribir`, { ga: w.ga, valor });
    else await api('POST', `/protocolos/${sid()}/equipos/${encodeURIComponent(w.dev)}/escribir`, { clave: w.clave, valor });
    close('#pr-write-modal'); toast(valor === null ? 'Prioridad liberada' : 'Escrito en el equipo'); loadSite();
  } catch (err) { toast(err.message, true); }
}
$('#pr-w-release').addEventListener('click', () => doWrite(null));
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

// ---------- BACnet ----------

const BTYPES = () => st.d?.bacnetTipos || {};
function objRow(o = {}) {
  const t = o.tipo || 'ai';
  return `<tr>
    <td><input data-f="clave" value="${esc(o.clave || '')}" maxlength="24" placeholder="temp_retorno"></td>
    <td><input data-f="nombre" value="${esc(o.nombre || '')}" maxlength="40" placeholder="Temperatura retorno"></td>
    <td><select data-f="tipo">${Object.entries(BTYPES()).map(([k, v]) => `<option value="${k}" ${k === t ? 'selected' : ''}>${k} · ${esc(v)}</option>`).join('')}</select></td>
    <td><input data-f="instancia" value="${o.instancia ?? ''}" inputmode="numeric" class="n"></td>
    <td><input data-f="unidad" value="${esc(o.unidad || '')}" maxlength="10" class="n"></td>
    <td><input type="checkbox" data-f="escribible" ${o.escribible ? 'checked' : ''}></td>
    <td><select data-f="prioridad">${[8, 9, 10, 11, 12, 13, 14, 15, 16].map((p) => `<option ${p === (o.prioridad || 8) ? 'selected' : ''}>${p}</option>`).join('')}</select></td>
    <td><button type="button" class="btn tiny" data-act="row-del" title="Quitar">✕</button></td></tr>`;
}
function openBacnet(e, pre = null) {
  st.edit = e?.id || null;
  const f = $('#pr-bac-form'); f.reset();
  const src = e || pre || {};
  f.nombre.value = src.name || src.nombre || ''; f.host.value = src.host || ''; f.puerto.value = src.puerto || 47808;
  f.instancia.value = src.instancia ?? ''; f.intervalo.value = src.intervalo || 60; f.cov.checked = !!src.cov; f.activo.checked = e ? e.enabled : true;
  $('#pr-objs').innerHTML = (src.objetos || []).map(objRow).join('') || objRow();
  $('#pr-bac-title').textContent = e ? e.name : 'Nuevo equipo BACnet';
  $('#pr-bac-del').classList.toggle('hidden', !e);
  open('#pr-bac-modal');
}
const slugKey = (s, used) => {
  let k = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'obj';
  if (/^\d/.test(k)) k = `o_${k}`.slice(0, 20);
  let out = k; for (let i = 2; used.has(out); i++) out = `${k}_${i}`;
  used.add(out); return out;
};

$('#pr-disc-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('#pr-disc-out').innerHTML = '<div class="hint">Buscando…</div>';
  try {
    const r = await api('POST', `/protocolos/${sid()}/bacnet/descubrir`, { destino: f.destino.value.trim(), puerto: f.puerto.value, segundos: f.segundos.value });
    st.disc = { equipos: r.equipos };
    $('#pr-disc-out').innerHTML = r.equipos.length ? `<table class="pr-exp pr-mon"><thead><tr><th>Instancia</th><th>Nombre</th><th>IP</th><th>Fabricante</th><th></th></tr></thead><tbody>${r.equipos.map((x) => `<tr><td>${x.instancia}</td><td>${esc(x.nombre || '—')}</td><td>${esc(x.host)}:${x.puerto}</td><td>${x.vendor}</td><td>${x.configurado ? '<span class="pr-tag">ya agregado</span> ' : ''}<button class="btn tiny" data-act="disc-objs" data-host="${esc(x.host)}" data-puerto="${x.puerto}" data-inst="${x.instancia}" data-nombre="${esc(x.nombre || '')}">Ver objetos</button></td></tr>`).join('')}</tbody></table>`
      : `<div class="hint">Ningún equipo respondió. Revise que estén en la misma red de la Raspberry${r.puertoLocal && r.puertoLocal !== 47808 ? ` (la Raspberry escucha en ${r.puertoLocal}: otro programa usa el 47808 y las respuestas por difusión no llegan; pruebe con la IP del equipo)` : ''}.</div>`;
  } catch (err) { $('#pr-disc-out').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
});

async function discoverObjects(ds) {
  const out = $('#pr-disc-out');
  out.insertAdjacentHTML('beforeend', '<div class="hint" id="pr-disc-wait">Leyendo la lista de objetos (puede tardar unos segundos)…</div>');
  try {
    const r = await api('POST', `/protocolos/${sid()}/bacnet/objetos`, { host: ds.host, puerto: ds.puerto, instancia: ds.inst });
    st.disc.sel = { host: ds.host, puerto: Number(ds.puerto), instancia: Number(ds.inst), nombre: ds.nombre, objetos: r.objetos };
    out.innerHTML = `<h4>${esc(ds.nombre || `Dispositivo ${ds.inst}`)} · ${r.objetos.length} de ${r.total} objetos</h4>
      <div class="pr-sel"><button type="button" class="btn tiny" id="pr-disc-all">Todos</button><button type="button" class="btn tiny" id="pr-disc-none">Ninguno</button><span>Elija hasta 32 objetos.</span></div>
      <div class="pr-imp-wrap"><table class="pr-exp pr-mon"><thead><tr><th></th><th>Objeto</th><th>Nombre</th><th>Valor</th><th>Unidad</th></tr></thead><tbody>${r.objetos.map((o, i) => `<tr><td><input type="checkbox" data-i="${i}" ${i < 32 && !o.tipo.startsWith('ms') ? 'checked' : ''}></td><td>${esc(o.tipo)}:${o.instancia}</td><td>${esc(o.nombre)}</td><td>${o.valor ?? '—'}</td><td>${esc(o.unidad)}</td></tr>`).join('')}</tbody></table></div>
      <div class="actions"><span class="spacer"></span><button class="btn primary" type="button" data-act="disc-add">Agregar equipo con los elegidos</button></div>`;
    $('#pr-disc-all').onclick = () => out.querySelectorAll('[data-i]').forEach((c) => { c.checked = true; });
    $('#pr-disc-none').onclick = () => out.querySelectorAll('[data-i]').forEach((c) => { c.checked = false; });
  } catch (err) { $('#pr-disc-wait')?.remove(); toast(err.message, true); }
}

function addFromDiscovery() {
  const s = st.disc?.sel;
  if (!s) return;
  const used = new Set();
  const objetos = [...$('#pr-disc-out').querySelectorAll('[data-i]:checked')].map((c) => s.objetos[Number(c.dataset.i)]).slice(0, 32)
    .map((o) => ({ clave: slugKey(o.nombre || `${o.tipo}${o.instancia}`, used), nombre: (o.nombre || `${o.tipo}:${o.instancia}`).slice(0, 40), tipo: o.tipo, instancia: o.instancia, unidad: o.unidad, escribible: false, prioridad: 8 }));
  close('#pr-disc-modal');
  openBacnet(null, { nombre: s.nombre || `Dispositivo ${s.instancia}`, host: s.host, puerto: s.puerto, instancia: s.instancia, intervalo: 60, cov: true, objetos });
}

$('#pr-obj-add').addEventListener('click', () => $('#pr-objs').insertAdjacentHTML('beforeend', objRow()));
$('#pr-bac-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = { nombre: f.nombre.value, host: f.host.value.trim(), puerto: f.puerto.value, instancia: f.instancia.value, intervalo: f.intervalo.value, cov: f.cov.checked, activo: f.activo.checked, objetos: rowsData($('#pr-objs')) };
  try {
    await api(st.edit ? 'PUT' : 'POST', st.edit ? `/protocolos/${sid()}/bacnet/${encodeURIComponent(st.edit)}` : `/protocolos/${sid()}/bacnet`, body);
    close('#pr-bac-modal'); toast('Equipo BACnet guardado'); loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});
$('#pr-bac-del').addEventListener('click', async () => {
  if (!st.edit || !confirm('¿Quitar este equipo BACnet? Sus lecturas en Telemetría se conservan.')) return;
  try { await api('DELETE', `/protocolos/${sid()}/bacnet/${encodeURIComponent(st.edit)}`); close('#pr-bac-modal'); toast('Equipo quitado'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});

// ---------- KNX ----------

function openKnx() {
  const k = st.d.knx; const f = $('#pr-knx-form'); f.reset();
  f.host.value = k?.host || ''; f.puerto.value = k?.puerto || 3671; f.activo.checked = k ? k.enabled : true;
  $('#pr-knx-del').classList.toggle('hidden', !k);
  open('#pr-knx-modal');
}
$('#pr-knx-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try { await api('PUT', `/protocolos/${sid()}/knx`, { host: f.host.value.trim(), puerto: f.puerto.value, activo: f.activo.checked }); close('#pr-knx-modal'); toast('Interfaz KNX guardada'); loadSite(); }
  catch (err) { toast(err.message, true); }
});
$('#pr-knx-del').addEventListener('click', async () => {
  if (!confirm('¿Quitar KNX de esta Raspberry? Se borran también sus direcciones de grupo.')) return;
  try { await api('DELETE', `/protocolos/${sid()}/knx`); close('#pr-knx-modal'); toast('KNX quitado'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});

function dptOptions(sel) {
  return Object.entries(st.d.knxDpts || {}).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${k} · ${esc(v.nombre)}${v.unidad ? ` (${esc(v.unidad)})` : ''}</option>`).join('');
}
function openGa(a) {
  st.edit = a?.ga || null;
  const f = $('#pr-ga-form'); f.reset();
  $('#pr-ga-dpt').innerHTML = dptOptions(a?.dpt || '1.001');
  f.ga.value = a?.ga || ''; f.ga.readOnly = !!a; f.nombre.value = a?.nombre || ''; f.unidad.value = a?.unidad ?? '';
  f.clave.value = a?.clave || ''; f.escribible.checked = !!a?.escribible; f.telemetria.checked = !!a?.telemetria; f.leer.value = a?.leer || 0;
  $('#pr-ga-title').textContent = a ? `${a.ga} · ${a.nombre}` : 'Nueva dirección de grupo';
  $('#pr-ga-del').classList.toggle('hidden', !a);
  open('#pr-ga-modal');
}
$('#pr-ga-dpt').addEventListener('change', (e) => { const v = st.d.knxDpts?.[e.target.value]; if (v) $('#pr-ga-form').unidad.value = v.unidad; });
$('#pr-ga-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const a = { ga: f.ga.value.trim(), nombre: f.nombre.value, dpt: f.dpt.value, unidad: f.unidad.value, clave: f.clave.value.trim() || undefined, escribible: f.escribible.checked, telemetria: f.telemetria.checked, leer: f.leer.value };
  try { await api('PUT', `/protocolos/${sid()}/knx/direcciones`, { direcciones: [a] }); close('#pr-ga-modal'); toast('Dirección guardada'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});
$('#pr-ga-del').addEventListener('click', async () => {
  if (!st.edit || !confirm(`¿Quitar ${st.edit}?`)) return;
  try { await api('DELETE', `/protocolos/${sid()}/knx/direcciones/${st.edit.replace(/\//g, '-')}`); close('#pr-ga-modal'); toast('Dirección quitada'); loadSite(); loadList(); }
  catch (err) { toast(err.message, true); }
});
$('#pr-main').addEventListener('input', (e) => { if (e.target.id === 'pr-knx-q') { st.knxQ = e.target.value; renderMain(); } });

// importar de ETS
$('#pr-imp-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) return toast('Archivo de más de 20 MB', true);
  $('#pr-imp-out').innerHTML = '<div class="hint">Leyendo el proyecto…</div>';
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    const r = await api('POST', `/protocolos/${sid()}/knx/importar`, { nombre: file.name, b64: btoa(bin) });
    const have = new Set((st.d.knx?.direcciones || []).map((x) => x.ga));
    st.imp = { nombre: file.name, rows: r.direcciones };
    $('#pr-imp-out').innerHTML = `<div class="pr-sel">${r.total} direcciones · ${r.soportadas} con un tipo de dato soportado. <button type="button" class="btn tiny" id="pr-imp-all">Todas</button><button type="button" class="btn tiny" id="pr-imp-none">Ninguna</button></div>
      <div class="pr-imp-wrap"><table class="pr-exp pr-mon"><thead><tr><th></th><th>Dirección</th><th>Nombre</th><th>DPT</th><th>Telemetría</th><th>Accionar</th></tr></thead><tbody>${r.direcciones.map((x, i) => `<tr${x.dpt ? '' : ' class="pr-mini"'}><td><input type="checkbox" data-i="${i}" ${x.dpt && i < 1000 ? 'checked' : ''} ${x.dpt ? '' : 'disabled'}></td><td>${esc(x.ga)}${have.has(x.ga) ? ' <span class="pr-tag">ya está</span>' : ''}</td><td>${esc(x.nombre)}</td><td>${esc(x.dpt || `${x.dptOriginal || 'sin DPT'} · no soportado`)}</td><td><input type="checkbox" data-tm="${i}" ${x.dpt && /^(9|13|14)\./.test(x.dpt) ? 'checked' : ''} ${x.dpt ? '' : 'disabled'}></td><td><input type="checkbox" data-w="${i}" ${x.dpt && /^(1|5)\./.test(x.dpt) ? 'checked' : ''} ${x.dpt ? '' : 'disabled'}></td></tr>`).join('')}</tbody></table></div>`;
    $('#pr-imp-all').onclick = () => $('#pr-imp-out').querySelectorAll('[data-i]:not(:disabled)').forEach((c) => { c.checked = true; });
    $('#pr-imp-none').onclick = () => $('#pr-imp-out').querySelectorAll('[data-i]').forEach((c) => { c.checked = false; });
    $('#pr-imp-actions').classList.remove('hidden');
  } catch (err) { $('#pr-imp-out').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
});
$('#pr-imp-save').addEventListener('click', async () => {
  const box = $('#pr-imp-out');
  const used = new Set();
  const dirs = [...box.querySelectorAll('[data-i]:checked')].map((c) => {
    const i = Number(c.dataset.i); const x = st.imp.rows[i];
    return { ga: x.ga, nombre: x.nombre || x.ga, dpt: x.dpt, clave: slugKey(`g${x.ga.replace(/\//g, '_')}`, used), telemetria: box.querySelector(`[data-tm="${i}"]`).checked, escribible: box.querySelector(`[data-w="${i}"]`).checked };
  });
  if (!dirs.length) return toast('Elija al menos una dirección', true);
  if (dirs.filter((x) => x.telemetria).length > 64) return toast('Máximo 64 direcciones con Telemetría', true);
  try {
    await api('PUT', `/protocolos/${sid()}/knx/direcciones`, { direcciones: dirs, reemplazar: $('#pr-imp-replace').checked, importado: st.imp.nombre });
    close('#pr-imp-modal'); toast(`${dirs.length} direcciones importadas`); loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});

// monitor de bus (WebSocket con ticket de un uso)
const mon = { ws: null, paused: false, rows: [] };
function monRender() {
  const q = $('#pr-mon-filter').value.trim().toLowerCase();
  const cls = { escribir: 'w', leer: 'r', respuesta: 's' };
  $('#pr-mon-rows').innerHTML = mon.rows.filter((t) => !q || `${t.src} ${t.dst} ${t.nombre}`.toLowerCase().includes(q)).slice(0, 300).map((t) => `<tr><td>${new Date(t.ts).toLocaleTimeString('es-CO', { hour12: false })}.${String(t.ts % 1000).padStart(3, '0')}</td><td>${esc(t.src)}</td><td>${esc(t.dst)}</td><td>${esc(t.nombre)}</td><td class="${cls[t.tipo] || ''}">${esc(t.tipo)}</td><td>${esc(t.hex)}</td><td>${t.valor == null ? '' : `${esc(K.num(t.valor))} ${esc(t.unidad)}`}</td></tr>`).join('');
}
async function openMonitor() {
  mon.rows = []; mon.paused = false; $('#pr-mon-pause').textContent = 'Pausar'; monRender();
  $('#pr-mon-sub').textContent = 'Conectando…';
  open('#pr-mon-modal');
  try {
    const r = await api('POST', `/protocolos/${sid()}/terminal`, { tipo: 'knx_monitor' });
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${r.ws}?t=${encodeURIComponent(r.ticket)}`);
    mon.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'ready') $('#pr-mon-sub').textContent = 'Telegramas en vivo (máx. 50 por segundo).';
      else if (m.type === 'error' || m.type === 'fin') $('#pr-mon-sub').textContent = m.message || m.motivo;
      else if (m.type === 'tg' && !mon.paused) { mon.rows.unshift(m); if (mon.rows.length > 1000) mon.rows.length = 1000; monRender(); }
    };
    ws.onclose = () => { if (mon.ws === ws) { mon.ws = null; $('#pr-mon-sub').textContent += ' · desconectado'; } };
  } catch (err) { $('#pr-mon-sub').textContent = err.message; }
}
function closeMonitor() { if (mon.ws) { const w = mon.ws; mon.ws = null; w.close(); } }
new MutationObserver(() => { if ($('#pr-mon-modal').classList.contains('hidden')) closeMonitor(); }).observe($('#pr-mon-modal'), { attributes: true, attributeFilter: ['class'] });
$('#pr-mon-pause').addEventListener('click', (e) => { mon.paused = !mon.paused; e.target.textContent = mon.paused ? 'Seguir' : 'Pausar'; });
$('#pr-mon-clear').addEventListener('click', () => { mon.rows = []; monRender(); });
$('#pr-mon-filter').addEventListener('input', monRender);
$('#pr-bus-form').gw.addEventListener('change', gwToggle);
$('#pr-gw-acc').addEventListener('change', gwToggle);

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.overlay:not(.hidden)').forEach((o) => o.classList.add('hidden')); });
$('#pr-search').addEventListener('input', renderList);
$('#pr-only').addEventListener('change', renderList);
$('#pr-refresh').addEventListener('click', () => { loadList(); loadSite(); });
$('#tm-menu').addEventListener('click', () => document.body.classList.toggle('side-open'));

(async function start() {
  try { st.me = await api('GET', '/auth/me'); } catch {}
  if (!isStaff()) { $('#pr-only').checked = true; $('#pr-only').closest('label').classList.add('hidden'); }
  const q = new URLSearchParams(location.search);
  if (TABS.includes(q.get('tab'))) { st.tab = q.get('tab'); document.querySelectorAll('#pr-tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === st.tab)); }
  await loadList();
  const m = q.get('m');
  const first = m && st.list.find((x) => x.machineId === m) ? m : (st.list.find((x) => x.devices || x.queries || x.bacnet || x.knx) || st.list.find((x) => x.agent.online) || st.list[0])?.machineId;
  if (first) select(first);
  setInterval(() => {
    if (document.hidden || document.querySelector('.overlay:not(.hidden)')) return;
    loadSite(); loadList();
  }, REFRESH);
}());
