'use strict';
// Ventana Matter (v2.9): dispositivos Matter (Wi-Fi, Ethernet o Thread) de cada sede, a través de la
// Raspberry con el controlador Matter y, si hay, el border router Thread. El módulo se activa por equipo.
// Encender/apagar/nivel: cualquier rol que vea la sede. Activar, emparejar, Wi-Fi, renombrar y quitar: personal.

const K = window.IITKpi;
const $ = (s, el = document) => el.querySelector(s);
const esc = K.esc;
const REFRESH = 5000;
const AGENTE_MATTER = '1.6.0';

const st = { me: null, list: [], sel: null, d: null, timer: null, busy: new Set() };

async function api(method, path, body) {
  const opt = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  if (method !== 'GET') opt.headers['X-Requested-With'] = 'iit-panel';
  let token = null;
  try { token = sessionStorage.getItem('iit-hub-admin-token'); } catch {}
  if (token) opt.headers.Authorization = 'Bearer ' + token;
  const r = await fetch('/api' + path, opt);
  if (r.status === 401) { document.body.innerHTML = '<div class="tm-login">Inicie sesión en el panel y vuelva a abrir Matter.</div>'; throw new Error('sin sesión'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('error ' + r.status));
  return d;
}

const role = () => st.me?.user?.role || 'admin';
const isStaff = () => role() !== 'cliente';
function toast(msg, err) {
  const t = $('#tm-toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3800);
}
function rel(ts) {
  if (!ts) return 'nunca';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
const verMenor = (a, b) => {
  const x = String(a || '0').split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i]; }
  return false;
};
const TRANSPORT = { thread: ['◈', 'Thread'], wifi: ['≋', 'Wi-Fi'], ethernet: ['⇌', 'Ethernet'] };

// ---------- lista de sedes ----------

function siteState(x) {
  if (!x.enabled) return ['off', 'Matter apagado'];
  if (!x.agent.online) return ['stale', 'agente desconectado'];
  if (!x.connected) return ['stale', 'controlador sin respuesta'];
  return ['on', 'en línea'];
}

function renderList() {
  const q = $('#mt-search').value.trim().toLowerCase();
  const only = $('#mt-only').checked;
  const items = st.list.filter((x) => (!only || x.enabled) && (!q || `${x.name} ${x.client || ''} ${x.machineId}`.toLowerCase().includes(q)));
  const groups = new Map();
  for (const x of items.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))) {
    const g = x.client || 'Sin cliente';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  $('#mt-sites').innerHTML = [...groups].map(([g, xs]) => `<div class="tm-group"><div class="tm-group-head">${esc(g)}</div>
    ${xs.map((x) => { const [dot, txt] = siteState(x); return `<button class="tm-dev ${x.machineId === st.sel ? 'active' : ''}" data-site="${esc(x.machineId)}" title="${esc(txt)}">
      <span class="tm-dot ${dot}"></span><span class="tm-dev-name">${esc(x.name)}<small>${x.enabled ? `${x.available}/${x.devices} dispositivos` : 'Matter apagado'}</small></span></button>`; }).join('')}</div>`).join('')
    || `<div class="tm-none">${st.list.length ? 'Sin coincidencias.' : 'No hay equipos con Matter.'}</div>`;
}

// ---------- detalle de una sede ----------

function capRow(d, c) {
  const off = !d.available;
  const name = c.name ? `<small>${esc(c.name)}</small>` : '';
  if (c.tipo === 'onoff') {
    const on = c.value === 1;
    const busy = st.busy.has(`${d.node}:${c.ep}`);
    return `<div class="mt-ctl"><span>${esc(c.key === 'onoff' ? 'Encendido' : `Salida ${c.ep}`)}${name}</span>
      <button class="mt-switch ${on ? 'on' : ''}" role="switch" aria-checked="${on}" data-act="toggle" data-node="${d.node}" data-ep="${c.ep}" ${off || busy ? 'disabled' : ''} title="${on ? 'Apagar' : 'Encender'}"><i></i></button></div>`;
  }
  if (c.tipo === 'nivel') {
    return `<div class="mt-ctl mt-level"><span>Nivel${name}</span><input type="range" min="0" max="100" step="1" value="${c.value ?? 0}" data-act="nivel" data-node="${d.node}" data-ep="${c.ep}" ${off ? 'disabled' : ''} aria-label="Nivel"><b>${c.value ?? '—'} %</b></div>`;
  }
  let val;
  if (['contacto', 'ocupacion', 'cerradura'].includes(c.tipo)) {
    const txt = { contacto: ['Cerrado', 'Abierto'], ocupacion: ['Presencia', 'Sin presencia'], cerradura: ['Bloqueada', 'Desbloqueada'] }[c.tipo];
    val = c.value == null ? '—' : c.value ? txt[0] : txt[1];
    return `<div class="mt-read"><span>${esc(c.label.replace(/ cerrado| bloqueada/, ''))}${name}</span><b class="${c.value === 0 && c.tipo !== 'ocupacion' ? 'warn' : ''}">${esc(val)}</b></div>`;
  }
  val = c.value == null ? '—' : `${K.num(c.value)}<small>${esc(c.unit)}</small>`;
  return `<div class="mt-read"><span>${esc(c.label)}${name}</span><b>${val}</b></div>`;
}

function deviceCard(d) {
  const [ic, tr] = TRANSPORT[d.transport] || ['', ''];
  const status = !d.live ? '<span class="kpill off">sin datos</span>' : d.available ? '<span class="kpill ok">responde</span>' : '<span class="kpill crit">sin respuesta</span>';
  const bat = d.caps.find((c) => c.tipo === 'bateria');
  const caps = d.caps.filter((c) => c.tipo !== 'bateria');
  // lectura principal grande (sensores) y el resto en filas
  const main = caps.find((c) => ['temperatura', 'potencia', 'co2', 'pm25', 'termostato'].includes(c.tipo) && c.value != null);
  return `<article class="kt mt-dev ${d.available ? '' : 'off'}">
    <div class="kt-head"><span class="kt-title">${esc(d.name)}</span><span class="kt-marks">${status}</span></div>
    <div class="kt-sub">${esc([d.vendor, d.product].filter(Boolean).join(' · ') || `nodo ${d.node}`)}</div>
    ${main ? `<div class="kt-big ${d.available ? '' : 'off'}">${esc(K.num(main.value, 1))}<small>${esc(main.unit)}</small></div>` : ''}
    <div class="mt-caps">${caps.filter((c) => c !== main).map((c) => capRow(d, c)).join('') || '<div class="hint">Sin funciones que el hub sepa mostrar todavía.</div>'}</div>
    <div class="kt-foot">
      <span>${tr ? `<span class="mt-tr ${d.transport}" title="${esc(d.transportDetail || tr)}">${ic} ${esc(tr)}</span>` : ''}${bat && bat.value != null ? ` <span class="mt-bat ${bat.value <= 20 ? 'low' : ''}" title="Batería">▮ ${bat.value} %</span>` : ''}</span>
      <span>${isStaff() ? `<button class="btn tiny" data-act="dev" data-node="${d.node}" title="Nombre y quitar">Ajustes</button>` : ''}</span>
    </div>
  </article>`;
}

function installHtml(d) {
  const hub = d.hubUrl || location.origin;
  const base = `curl -fsSL ${hub}/clientes/iit-matter.sh | sudo bash`;
  const copy = (txt) => `<div class="code-block"><pre>${esc(txt)}</pre><button class="btn small" data-copy="${esc(txt)}">Copiar</button></div>`;
  const ag = d.agent;
  const needAgent = !ag.online || !ag.matter || verMenor(ag.version, AGENTE_MATTER);
  return `<div class="mt-install">
    <h3>Preparar la Raspberry de la sede</h3>
    <ol class="tm-steps">
      <li><b>Agente ${AGENTE_MATTER} o superior.</b> ${!ag.online ? 'El agente no está conectado.' : needAgent ? `El equipo tiene el agente ${esc(ag.version)}.` : `✔ El equipo tiene el agente ${esc(ag.version)}.`}
        ${needAgent && role() === 'admin' ? ' <button class="btn small primary" data-act="agent">⬆ Instalar / actualizar agente</button>' : needAgent ? ' Pida a un administrador que lo actualice.' : ''}
        <div id="mt-agent-cmd"></div></li>
      <li><b>Controlador Matter.</b> En la Raspberry, pegue:${copy(base)}
        <b>Con Thread</b> (dongle Thread USB conectado: ZBT-1, nRF52840, ESP32-H2/C6…):${copy(`${base} -s -- --thread`)}
        <div class="hint">Instala Docker si falta, el controlador Matter certificado (solo en 127.0.0.1) y, con <code>--thread</code>, el OpenThread Border Router: forma la red Thread de la sede y se la entrega al controlador. Si el dongle no se detecta: <code>--thread /dev/ttyACM0 --baud 460800</code>.</div></li>
      <li><b>Bluetooth</b> en la Raspberry para emparejar dispositivos nuevos (la Pi 3, 4 y 5 lo traen). Sin Bluetooth: empareje con el celular y compártalo con su código.</li>
    </ol></div>`;
}

function serverHtml(d) {
  const s = d.server;
  const items = [];
  if (!d.agent.online) items.push(['stale', 'Agente desconectado', 'La Raspberry no está en línea con el hub.']);
  else if (!d.agent.matter) items.push(['stale', `Agente ${esc(d.agent.version)} sin Matter`, `Actualice a ${AGENTE_MATTER}.`]);
  else if (!s) items.push(['wait', 'Conectando con el controlador…', '']);
  else if (!s.connected) items.push(['stale', 'Controlador Matter sin respuesta', esc(s.error || 'Instale o revise iit-matter.sh en la Raspberry.')]);
  else {
    items.push(['on', 'Controlador Matter', esc(s.info?.sdk || 'conectado')]);
    if (s.info) {
      items.push(s.thread?.activo ? ['on', 'Red Thread', `${esc(s.thread.red || '')}${s.thread.canal ? ` · canal ${s.thread.canal}` : ''}`] : s.info.thread ? ['on', 'Red Thread', 'configurada'] : ['off', 'Sin Thread', 'solo Wi-Fi/Ethernet']);
      items.push(s.info.bluetooth ? ['on', 'Bluetooth', 'para emparejar'] : ['off', 'Sin Bluetooth', 'emparejar desde el celular']);
      items.push(s.info.wifi ? ['on', 'Wi-Fi para Matter', 'configurado'] : ['off', 'Wi-Fi para Matter', 'sin configurar']);
    }
  }
  return `<div class="mt-server">${items.map(([dot, t, sub]) => `<div><span class="tm-dot ${dot}"></span><span><b>${t}</b>${sub ? `<small>${sub}</small>` : ''}</span></div>`).join('')}</div>`;
}

function renderMain() {
  const d = st.d;
  if (!d) { $('#mt-main').innerHTML = '<div class="tm-empty">Elija la Raspberry de una sede.</div>'; return; }
  const staff = isStaff() && d.canConfigure;
  const head = `<div class="tm-head"><div><h1><span class="tm-dot ${siteState({ ...d, connected: d.server?.connected, agent: d.agent })[0]}"></span>${esc(d.name)}</h1>
    <div class="sub">${esc(d.client || 'Sin cliente')} · <code>${esc(d.machineId)}</code>${d.server?.at ? ` · estado ${rel(d.server.at)}` : ''}</div></div>
    <div class="actions">${staff && d.enabled ? `<button class="btn primary small" data-act="add" ${d.server?.connected ? '' : 'disabled title="El controlador Matter debe estar en línea"'}>＋ Agregar dispositivo</button>
      <button class="btn small" data-act="wifi" ${d.server?.connected ? '' : 'disabled'}>Wi-Fi para Matter</button>
      <button class="btn small" data-act="setup">Instalar en la Raspberry</button>
      <button class="btn small" data-act="disable">Desactivar</button>` : ''}</div></div>`;
  if (!d.enabled) {
    $('#mt-main').innerHTML = head + `<div class="tm-intro mt-intro">
      <h3>Matter y Thread en esta sede</h3>
      <p>Conecte al hub enchufes, luces, sensores (temperatura, humedad, puertas, presencia, energía) y otros dispositivos <b>Matter</b> de cualquier marca, por Wi-Fi, Ethernet o <b>Thread</b>. La Raspberry de la sede hace de controlador; el router del proveedor no se toca.</p>
      <ul><li>Las lecturas entran a <b>Telemetría</b> y al <b>Tablero</b> con umbrales y alertas.</li><li>Los enchufes y luces se encienden y apagan desde aquí, con registro de quién lo hizo.</li><li>Se activa solo en las sedes que lo necesitan.</li></ul>
      ${staff ? '<button class="btn primary" data-act="enable">Activar Matter en este equipo</button>' : '<div class="hint">Pida al personal de IIT que lo active.</div>'}
    </div>${staff ? installHtml(d) : ''}`;
    return;
  }
  const devs = d.devices;
  const body = devs.length
    ? `<div class="mt-grid">${devs.map(deviceCard).join('')}</div>`
    : `<div class="tm-intro">${d.server?.connected ? `<h3>Sin dispositivos todavía</h3><p>Use <b>＋ Agregar dispositivo</b> con el código del dispositivo.</p>` : '<h3>Falta el controlador Matter</h3><p>Siga los pasos de abajo en la Raspberry.</p>'}</div>`;
  $('#mt-main').innerHTML = head + serverHtml(d) + body + (staff && (!d.server?.connected || st.showSetup) ? installHtml(d) : '');
}

async function loadList() {
  try { st.list = await api('GET', '/matter'); } catch (e) { $('#mt-status').textContent = e.message; return; }
  renderList();
}

async function loadSite(id = st.sel) {
  if (!id) return;
  try {
    const d = await api('GET', `/matter/${encodeURIComponent(id)}`);
    if (id !== st.sel) return;
    st.d = d;
    // no pisar un deslizador que la persona está moviendo
    if (document.activeElement?.matches?.('input[type=range]')) return;
    renderMain();
    $('#mt-status').textContent = 'actualizado ' + new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { $('#mt-status').textContent = e.message; }
}

function select(id) {
  st.sel = id; st.d = null; st.showSetup = false;
  try { history.replaceState(null, '', `?m=${encodeURIComponent(id)}`); } catch {}
  document.body.classList.remove('side-open');
  renderList(); renderMain(); loadSite(id);
}

// ---------- acciones ----------

async function act(node, ep, action, value) {
  const k = `${node}:${ep}`;
  st.busy.add(k); renderMain();
  try {
    await api('POST', `/matter/${encodeURIComponent(st.sel)}/devices/${node}/command`, { endpoint: Number(ep), action, ...(value !== undefined ? { value } : {}) });
  } catch (e) { toast(e.message, true); }
  st.busy.delete(k);
  await loadSite();
}

async function installAgent() {
  const box = $('#mt-agent-cmd');
  box.innerHTML = '<div class="hint">Generando el comando…</div>';
  try {
    const r = await api('POST', '/enrollments', { machine: st.sel, control: true, autoServices: false, minutes: 30 });
    box.innerHTML = `<div class="code-block"><pre>${esc(r.commands.linux)}</pre><button class="btn small primary" data-copy="${esc(r.commands.linux)}">Copiar</button></div><div class="hint">Código de un solo uso · vence en 30 min. Reinstala el túnel y deja el agente al día.</div>`;
  } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
}

function openDev(node) {
  const d = st.d.devices.find((x) => x.node === Number(node));
  if (!d) return;
  $('#mt-dev-title').textContent = d.name;
  $('#mt-dev-sub').textContent = `nodo ${d.node}`;
  const [, tr] = TRANSPORT[d.transport] || ['', '—'];
  $('#mt-dev-info').innerHTML = `<table class="tm-params">
    <tr><td>Fabricante</td><td>${esc(d.vendor || '—')}</td></tr><tr><td>Producto</td><td>${esc(d.product || '—')}</td></tr>
    <tr><td>Red</td><td>${esc(tr)}${d.transportDetail ? ` · ${esc(d.transportDetail)}` : ''}</td></tr>
    ${d.version ? `<tr><td>Firmware</td><td>${esc(d.version)}</td></tr>` : ''}${d.serial ? `<tr><td>Serie</td><td><code>${esc(d.serial)}</code></td></tr>` : ''}
    <tr><td>Telemetría</td><td><a href="telemetria.html?m=${encodeURIComponent(st.sel)}" target="_blank" rel="noopener">matter.n${d.node}.*</a></td></tr></table>`;
  const f = $('#mt-dev-form');
  f.name.value = d.name;
  f.dataset.node = d.node;
  $('#mt-dev-modal').classList.remove('hidden');
}

document.addEventListener('click', async (e) => {
  const t = e.target;
  if (t.closest('[data-close]') || t.classList.contains('overlay')) { t.closest('.overlay')?.classList.add('hidden'); return; }
  const cp = t.closest('[data-copy]');
  if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast('Copiado'); } catch { toast('No se pudo copiar', true); } return; }
  const s = t.closest('[data-site]');
  if (s) return select(s.dataset.site);
  const b = t.closest('[data-act]');
  if (!b || b.disabled) return;
  const a = b.dataset.act;
  try {
    if (a === 'toggle') return act(b.dataset.node, b.dataset.ep, 'toggle');
    if (a === 'enable' || a === 'disable') {
      if (a === 'disable' && !confirm('¿Desactivar Matter en este equipo? Los dispositivos siguen emparejados en la Raspberry, pero el hub deja de verlos y de controlarlos.')) return;
      await api('PUT', `/matter/${encodeURIComponent(st.sel)}`, { enabled: a === 'enable' });
      toast(a === 'enable' ? 'Matter activado' : 'Matter desactivado');
      await loadList(); return loadSite();
    }
    if (a === 'setup') { st.showSetup = !st.showSetup; return renderMain(); }
    if (a === 'agent') return installAgent();
    if (a === 'add') {
      const f = $('#mt-add-form'); f.reset();
      $('#mt-add-sub').textContent = st.d.name;
      $('#mt-add-hint').textContent = st.d.server?.info?.thread ? '' : 'La sede no tiene red Thread: solo se pueden emparejar dispositivos Matter por Wi-Fi o Ethernet.';
      $('#mt-add-result').innerHTML = '';
      $('#mt-add-modal').classList.remove('hidden'); f.code.focus(); return;
    }
    if (a === 'wifi') { $('#mt-wifi-form').reset(); $('#mt-wifi-modal').classList.remove('hidden'); return; }
    if (a === 'dev') return openDev(b.dataset.node);
  } catch (err) { toast(err.message, true); }
});

document.addEventListener('change', (e) => {
  const r = e.target.closest('input[type=range][data-act="nivel"]');
  if (r) act(r.dataset.node, r.dataset.ep, 'nivel', Number(r.value));
});
document.addEventListener('input', (e) => {
  const r = e.target.closest('input[type=range][data-act="nivel"]');
  if (r) r.nextElementSibling.textContent = `${r.value} %`;
});

$('#mt-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target; const btn = f.querySelector('[type=submit]');
  btn.disabled = true; btn.textContent = 'Emparejando…';
  $('#mt-add-result').innerHTML = '<div class="tm-one-status"><span class="tm-dot wait"></span> Emparejando: puede tardar hasta 2 minutos (Bluetooth, red y certificados)…</div>';
  try {
    const r = await api('POST', `/matter/${encodeURIComponent(st.sel)}/commission`, { code: f.code.value, networkOnly: f.networkOnly.checked });
    $('#mt-add-modal').classList.add('hidden');
    toast(r.node ? `Dispositivo agregado (nodo ${r.node})` : 'Dispositivo agregado');
    await loadSite();
  } catch (err) {
    $('#mt-add-result').innerHTML = `<div class="error">${esc(err.message)}</div>`;
  }
  btn.disabled = false; btn.textContent = 'Emparejar';
});

$('#mt-wifi-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('POST', `/matter/${encodeURIComponent(st.sel)}/wifi`, { ssid: f.ssid.value, password: f.password.value });
    f.reset(); $('#mt-wifi-modal').classList.add('hidden'); toast('Wi-Fi entregada al controlador');
    await loadSite();
  } catch (err) { toast(err.message, true); }
});

$('#mt-dev-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('PATCH', `/matter/${encodeURIComponent(st.sel)}/devices/${f.dataset.node}`, { name: f.name.value });
    $('#mt-dev-modal').classList.add('hidden'); toast('Guardado');
    await loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});

$('#mt-dev-remove').addEventListener('click', async () => {
  const f = $('#mt-dev-form');
  if (!confirm(`¿Quitar «${f.name.value}» de la sede? Se borra del controlador Matter y habrá que emparejarlo de nuevo para volver a usarlo.`)) return;
  try {
    await api('DELETE', `/matter/${encodeURIComponent(st.sel)}/devices/${f.dataset.node}`);
    $('#mt-dev-modal').classList.add('hidden'); toast('Dispositivo quitado');
    await loadSite(); loadList();
  } catch (err) { toast(err.message, true); }
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.overlay:not(.hidden)').forEach((o) => o.classList.add('hidden')); });
$('#mt-search').addEventListener('input', renderList);
$('#mt-only').addEventListener('change', renderList);
$('#mt-refresh').addEventListener('click', () => { loadList(); loadSite(); });
$('#tm-menu').addEventListener('click', () => document.body.classList.toggle('side-open'));

(async function start() {
  try { st.me = await api('GET', '/auth/me'); } catch {}
  if (!isStaff()) { $('#mt-only').checked = true; $('#mt-only').closest('label').classList.add('hidden'); }
  await loadList();
  const q = new URLSearchParams(location.search).get('m');
  const first = q && st.list.find((x) => x.machineId === q) ? q : (st.list.find((x) => x.enabled) || st.list[0])?.machineId;
  if (first) select(first);
  st.timer = setInterval(() => {
    if (document.hidden || document.querySelector('.overlay:not(.hidden)')) return;
    loadSite(); loadList();
  }, REFRESH);
}());
