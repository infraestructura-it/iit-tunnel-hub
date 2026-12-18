'use strict';
// Cliente del monitor de bus KNX (v2.11): abre el WebSocket con el ticket y termina con OK al recibir un
// telegrama hacia la dirección esperada.   node test/knx-monitor-client.js <ws-url> <dirección>
const [url, ga] = process.argv.slice(2);
const ws = new WebSocket(url);
const fin = (ok, m) => { console.log(ok ? `OK ${m}` : `FALLA ${m}`); try { ws.close(1000); } catch {} process.exit(ok ? 0 : 1); };
setTimeout(() => fin(false, 'sin telegramas'), 12000);
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === 'error') fin(false, m.message);
  if (m.type === 'tg' && m.dst === ga) fin(true, `${m.src} → ${m.dst} ${m.tipo} ${m.hex} = ${m.valor} ${m.unidad} (${m.nombre})`);
};
ws.onclose = (e) => { if (e.code !== 1000) fin(false, `cerrado ${e.code}`); };
