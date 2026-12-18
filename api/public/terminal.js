'use strict';
// Terminal Telnet / serie de Protocolos (v2.10). El ticket de un uso llega en el fragmento (#t=…) para que no
// quede en registros de servidores; el hub abre la terminal en el agente de la Raspberry y puentea los bytes.

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.hash.slice(1));
const ticket = params.get('t');
const tipo = params.get('tipo') || 'telnet';
const label = params.get('l') || '';
history.replaceState(null, '', location.pathname); // el ticket ya no queda en la barra de direcciones

document.title = `${tipo === 'serie' ? 'Serie' : 'Telnet'} ${label} · IIT`;
$('#tt-title').textContent = `${tipo === 'serie' ? 'Terminal serie' : 'Telnet'} · ${label}`;
$('#tt-eol').value = tipo === 'serie' ? 'cr' : 'crlf';
const EOL = { crlf: '\r\n', cr: '\r', lf: '\n' };
$('#tt-echo').checked = tipo === 'serie';

const term = new window.Terminal({
  cursorBlink: true, lineHeight: 1.2, fontFamily: '"DM Mono", "Cascadia Mono", Consolas, monospace', fontSize: 14, scrollback: 10000, convertEol: tipo === 'serie',
  theme: { background: '#05070b', foreground: '#d7e3f4', cursor: '#22d3ee', selectionBackground: '#22d3ee55' },
});
const fit = new window.FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('#tt-screen'));
fit.fit();
window.addEventListener('resize', () => fit.fit());

function status(txt, cls = '') {
  const s = $('#tt-status'); s.className = 'tt-status ' + cls; s.lastElementChild.textContent = txt;
}
const info = (t) => term.write(`\r\n\x1b[90m${t}\x1b[0m\r\n`);
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');

let ws = null;
let ready = false;
const enc = new TextEncoder();

if (!ticket) {
  status('Sin ticket', 'err');
  info('Abra la terminal desde la ventana Protocolos del panel.');
} else {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/api/protocolos/ws?t=${encodeURIComponent(ticket)}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') {
      const u8 = new Uint8Array(ev.data);
      term.write($('#tt-hex').checked ? `\x1b[36m${hex(u8)}\x1b[0m\r\n` : u8);
      return;
    }
    let m = {}; try { m = JSON.parse(ev.data); } catch {}
    if (m.type === 'ready') { ready = true; status('Conectado', 'on'); term.focus(); if (tipo === 'serie') info(`Puerto ${label} abierto: el sondeo Modbus de este bus queda en pausa mientras la terminal esté abierta.`); }
    else if (m.type === 'error') { status('No se pudo abrir', 'err'); info(m.message); }
    else if (m.type === 'fin') { status('Terminada', 'err'); info(`Terminal cerrada: ${m.motivo}`); }
  };
  ws.onclose = (e) => {
    if (ready) { status('Desconectada', 'err'); if (e.code !== 1000) info('Se perdió la conexión con el hub.'); }
    else if (e.code === 1006 || e.code === 403) { status('No se pudo abrir', 'err'); info('El ticket venció o ya se usó: vuelva a abrir la terminal desde el panel.'); }
    ready = false;
  };
}

function send(str) {
  if (!ready || ws?.readyState !== 1) return;
  ws.send(enc.encode(str));
}
term.onData((d) => {
  const out = d.replace(/\r/g, EOL[$('#tt-eol').value] || '\r\n');
  if ($('#tt-echo').checked) term.write(d === '\r' ? '\r\n' : d === '\x7f' ? '\b \b' : d);
  send(out);
});
$('#tt-clear').addEventListener('click', () => { term.clear(); term.focus(); });
$('#tt-close').addEventListener('click', () => { try { ws?.close(1000); } catch {} window.close(); });
