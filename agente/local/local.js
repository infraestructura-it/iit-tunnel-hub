'use strict';
// Panel local del agente (v1.4): estado en vivo y accionar salidas desde la red local o la pantalla del
// tablero, aunque no haya internet. Lo configura el hub (nombres, PIN, modo). Sin dependencias.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// símbolos de las fuentes básicas (la Raspberry suele no tener fuente de emojis)
const ICON = { contacto: '◉', puerta: '▯', movimiento: '◎', alarma: '⚠', boton: '●', nivel: '≋' };
const CAMPOS = { temperatura: ['Temperatura', '°C'], humedad: ['Humedad', '%'], presion: ['Presión', 'hPa'], luz: ['Luz', 'lx'] };
const st = { d: null, pin: '', ocupado: new Set(), conPin: true };

async function api(method, path, body) {
  const opt = { method, headers: { 'X-Requested-With': 'iit-local' }, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || 'error ' + r.status); e.status = r.status; e.data = d; throw e; }
  return d;
}

function toast(m, err) {
  const t = $('#toast'); t.textContent = m; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3000);
}
const num = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('es-CO', { maximumFractionDigits: d }));
const texto = (p, v) => {
  if (v == null) return 'sin dato';
  const pulso = p.modo === 'salida' && p.tipo === 'pulsador';
  return v ? p.textoOn || (pulso ? 'Pulsando' : p.modo === 'salida' ? 'Encendida' : 'Activa') : p.textoOff || (pulso ? 'En reposo' : p.modo === 'salida' ? 'Apagada' : 'Inactiva');
};
function hace(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  return s < 60 ? `hace ${s} s` : s < 3600 ? `hace ${Math.floor(s / 60)} min` : `hace ${Math.floor(s / 3600)} h`;
}

// ---------- PIN ----------

function mostrarLogin(equipo) {
  $('#main').classList.add('hidden');
  $('#salir').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-equipo').textContent = equipo || 'Control local';
  $('#equipo').textContent = equipo || 'Control local';
  dibujarPin();
}
function dibujarPin() { $('#pin-dots').innerHTML = '<i></i>'.repeat(st.pin.length); }
$('#teclado').innerHTML = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'OK']
  .map((k) => `<button data-k="${k}" class="${k === 'OK' ? 'ok' : ''}" ${k === '⌫' ? 'aria-label="Borrar"' : ''}>${k === '⌫' ? '←' : k}</button>`).join('');
$('#teclado').addEventListener('click', async (e) => {
  const k = e.target.closest('[data-k]')?.dataset.k;
  if (!k) return;
  $('#login-error').textContent = '';
  if (k === '⌫') st.pin = st.pin.slice(0, -1);
  else if (k === 'OK') return entrar();
  else if (st.pin.length < 12) st.pin += k;
  dibujarPin();
});
document.addEventListener('keydown', (e) => {
  if ($('#login').classList.contains('hidden')) return;
  if (/^\d$/.test(e.key) && st.pin.length < 12) st.pin += e.key;
  else if (e.key === 'Backspace') st.pin = st.pin.slice(0, -1);
  else if (e.key === 'Enter') return entrar();
  dibujarPin();
});
async function entrar() {
  try {
    await api('POST', '/api/entrar', { pin: st.pin });
    st.pin = '';
    $('#login').classList.add('hidden');
    await cargar();
  } catch (e) { st.pin = ''; dibujarPin(); $('#login-error').textContent = e.message; }
}
$('#salir').addEventListener('click', async () => { try { await api('POST', '/api/salir'); } catch {} mostrarLogin(st.d?.equipo); });

// ---------- estado ----------

async function cargar() {
  try {
    st.d = await api('GET', '/api/estado');
  } catch (e) {
    if (e.status === 401) return mostrarLogin(e.data?.equipo);
    $('#hub-txt').textContent = 'sin conexión con el equipo';
    $('#hub-dot').className = 'dot';
    return;
  }
  dibujar();
}

function dibujar() {
  const d = st.d;
  $('#login').classList.add('hidden');
  $('#main').classList.remove('hidden');
  $('#salir').classList.toggle('hidden', !d.conPin);
  $('#equipo').textContent = d.equipo || 'Control local';
  document.title = `${d.equipo || 'Control'} · IIT`;
  $('#hub-dot').className = 'dot ' + (d.hub ? 'on' : 'off');
  $('#hub-txt').textContent = d.hub ? 'conectado al hub' : `sin internet${d.pendientes ? ` · ${d.pendientes} acciones por informar` : ''}`;
  const lectura = d.modo !== 'control';
  const av = $('#aviso');
  av.textContent = lectura ? 'Modo solo lectura: las salidas se operan desde el hub.' : '';
  av.classList.toggle('hidden', !lectura);
  const outs = d.pines.filter((p) => p.modo === 'salida');
  const ins = d.pines.filter((p) => p.modo === 'entrada');
  const cnts = d.pines.filter((p) => p.modo === 'contador');
  $('#salidas').innerHTML = outs.map((p) => {
    const on = p.v === 1;
    const busy = st.ocupado.has(p.pin);
    const accion = lectura ? '' : busy ? 'enviando…' : p.tipo === 'pulsador' ? `toque para pulsar (${p.pulsoMs || 500} ms)` : `toque para ${on ? 'apagar' : 'encender'}`;
    return `<button class="card salida ${on ? 'on' : ''} ${busy ? 'ocupado' : ''}" data-pin="${p.pin}" ${lectura || p.v == null || p.error ? 'disabled' : ''}>
      <span class="nombre">${esc(p.nombre)}</span><span class="valor">${esc(texto(p, p.v))}</span>
      <span class="accion">${esc(accion)}</span><span class="meta">GPIO ${p.pin} · ${hace(p.t)}</span>${p.error ? `<span class="err">⚠ ${esc(p.error)}</span>` : ''}</button>`;
  }).join('') || '<div class="vacio">Sin salidas configuradas.</div>';
  $('#entradas').innerHTML = ins.map((p) => `<div class="card entrada ${p.v === 1 ? 'on' : ''}">
      <span class="led ${p.v === 1 ? 'on' : ''}"></span>
      <div><div class="nombre">${ICON[p.tipo] || '⏺'} ${esc(p.nombre)}</div><div class="valor">${esc(texto(p, p.v))}</div><div class="meta">GPIO ${p.pin} · ${hace(p.t)}</div></div>
    </div>`).join('') || '<div class="vacio">Sin entradas configuradas.</div>';
  $('#sec-cont').classList.toggle('hidden', !cnts.length);
  $('#contadores').innerHTML = cnts.map((p) => `<div class="card contador"><span class="nombre">Σ ${esc(p.nombre)}</span>
      <span class="valor">${num(p.total, 3)}<small>${esc(p.unidad || '')}</small></span><span class="meta">${num(p.pulsos || 0, 0)} pulsos · GPIO ${p.pin}</span></div>`).join('');
  $('#sec-sens').classList.toggle('hidden', !d.sensores.length);
  $('#sensores').innerHTML = d.sensores.map((s) => `<div class="card sensor"><span class="nombre">${esc(s.nombre)}</span>
      ${Object.entries(s.valores || {}).sort(([a], [b]) => (Object.keys(CAMPOS).indexOf(a) + 99) % 99 - (Object.keys(CAMPOS).indexOf(b) + 99) % 99).map(([k, v]) => `<div class="fila"><span>${esc((CAMPOS[k] || [k])[0])}</span><b>${num(v)}<small>${esc((CAMPOS[k] || [])[1] || '')}</small></b></div>`).join('')}
      ${s.error ? `<span class="err">⚠ ${esc(s.error)}</span>` : ''}</div>`).join('');
}

// ---------- accionar ----------

function confirmar(titulo, txt) {
  return new Promise((resolve) => {
    $('#cf-titulo').textContent = titulo;
    $('#cf-texto').textContent = txt;
    $('#confirmar').classList.remove('hidden');
    const fin = (v) => { $('#confirmar').classList.add('hidden'); $('#cf-si').onclick = $('#cf-no').onclick = null; resolve(v); };
    $('#cf-si').onclick = () => fin(true);
    $('#cf-no').onclick = () => fin(false);
  });
}

$('#salidas').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-pin]');
  if (!b || b.disabled) return;
  const p = st.d.pines.find((x) => x.pin === Number(b.dataset.pin));
  if (!p || st.ocupado.has(p.pin)) return;
  const pulso = p.tipo === 'pulsador';
  const v = p.v === 1 ? 0 : 1;
  if (p.confirmar && !(await confirmar(p.nombre, pulso ? `¿Enviar un pulso a ${p.nombre}?` : `¿${v ? 'Encender' : 'Apagar'} ${p.nombre}?`))) return;
  st.ocupado.add(p.pin); dibujar();
  try {
    await api('POST', '/api/accion', pulso ? { pin: p.pin, accion: 'pulso' } : { pin: p.pin, accion: 'set', valor: v });
    toast(pulso ? `${p.nombre}: pulso enviado` : `${p.nombre}: ${texto(p, v)}`);
  } catch (err) {
    if (err.status === 401) { st.ocupado.delete(p.pin); return mostrarLogin(st.d.equipo); }
    toast(err.message, true);
  }
  st.ocupado.delete(p.pin);
  await cargar();
});

function reloj() { $('#hora').textContent = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }); }
reloj(); setInterval(reloj, 15000);
cargar();
setInterval(() => { if (!document.hidden && $('#login').classList.contains('hidden') && !st.ocupado.size && $('#confirmar').classList.contains('hidden')) cargar(); }, 2000);
