'use strict';
// Cliente Modbus TCP mínimo para probar la pasarela (v2.11).
//   node test/modbus-tcp-client.js <puerto> <unidad> <función> <dirección> <cantidad|valor>
// Imprime la PDU de respuesta en hex (p. ej. "0404 42f2cccd" o la excepción "8601").
const net = require('node:net');
const [puerto, unidad, fn, dir, x] = process.argv.slice(2).map(Number);
const pdu = Buffer.from([fn, dir >> 8, dir & 255, x >> 8, x & 255]);
const h = Buffer.from([0, 9, 0, 0, 0, pdu.length + 1, unidad]);
const c = net.connect(puerto, '127.0.0.1', () => c.write(Buffer.concat([h, pdu])));
let buf = Buffer.alloc(0);
c.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  if (buf.length >= 7 && buf.length >= 6 + buf.readUInt16BE(4)) { console.log(buf.slice(7).toString('hex')); c.end(); process.exit(0); }
});
c.on('error', (e) => { console.log(`error ${e.message}`); process.exit(1); });
setTimeout(() => { console.log('sin respuesta'); process.exit(1); }, 5000);
