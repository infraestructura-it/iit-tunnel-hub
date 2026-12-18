'use strict';
// Cliente de prueba de la terminal de Protocolos (v2.10): abre el WebSocket con el ticket, manda líneas y
// termina con OK si la salida contiene el texto esperado.
//   node test/term-client.js <ws-url-con-ticket> <texto-esperado> [línea1] [línea2] …
const [url, esperado, ...lineas] = process.argv.slice(2);
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
let salida = '';
const fin = (ok, msg) => { console.log(ok ? `OK ${msg}` : `FALLA ${msg}`); try { ws.close(1000); } catch {} process.exit(ok ? 0 : 1); };
setTimeout(() => fin(false, `sin "${esperado}" · salida: ${JSON.stringify(salida.slice(-400))}`), 12000);
ws.onmessage = async (ev) => {
  if (typeof ev.data === 'string') {
    const m = JSON.parse(ev.data);
    if (m.type === 'error') fin(false, m.message);
    if (m.type === 'ready') {
      for (const l of lineas) { await new Promise((r) => setTimeout(r, 400)); ws.send(new TextEncoder().encode(`${l}\r\n`)); }
    }
    return;
  }
  salida += Buffer.from(ev.data).toString('latin1');
  if (salida.includes('\xff')) fin(false, 'la negociación Telnet llegó al navegador');
  if (salida.includes(esperado)) fin(true, esperado);
};
ws.onclose = (e) => { if (e.code !== 1000) fin(false, `cerrado ${e.code} ${e.reason || ''}`); };
