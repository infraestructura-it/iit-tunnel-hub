'use strict';
// Controlador Matter simulado para las pruebas y demostraciones (misma API WebSocket que matterjs-server /
// python-matter-server): server_info al conectar, start_listening, commission_with_code, device_command,
// remove_node, set_thread_dataset, set_wifi_credentials y eventos node_added / attribute_updated.
//
//   PORT=15580 node test/mock-matter.js
// Códigos de prueba: 34970112332 agrega un enchufe Wi-Fi con medición; 12345678901 un sensor Thread;
// otro código cualquiera ⇒ error (como un dispositivo que no responde).

const http = require('node:http');
const path = require('node:path');
const WS = require(path.join(__dirname, '..', 'api', 'src', 'ws.js'));

const PORT = Number(process.env.PORT || 15580);
const nodes = new Map([
  [1, { node_id: 1, available: true, is_bridge: false, attributes: {
    '0/40/1': 'IKEA of Sweden', '0/40/3': 'TRADFRI bulb', '0/40/5': 'Luz bodega', '0/40/10': '1.0.3', '0/53/1': 5,
    '1/6/0': true, '1/8/0': 200, '0/62/0': 'datos internos que no deben salir' } }],
  [2, { node_id: 2, available: true, is_bridge: false, attributes: {
    '0/40/1': 'Aqara', '0/40/3': 'Temperature and Humidity Sensor', '0/40/5': '', '0/53/1': 2, '0/47/12': 168,
    '1/1026/0': 2235, '1/1029/0': 5120 } }],
]);
let threadSet = process.env.THREAD_SET === '1';
let wifiSet = false;
const clients = new Set();

const broadcast = (o) => { for (const c of clients) try { c.send(JSON.stringify(o)); } catch {} };

const NEW = {
  34970112332: () => ({ '0/40/1': 'Eve Systems', '0/40/3': 'Eve Energy', '0/40/15': 'EVE123', '0/54/4': -58, '1/6/0': false, '1/144/4': 121300, '1/144/5': 0, '1/144/8': 0, '1/145/1': { energy: 1_250_000 } }),
  12345678901: () => ({ '0/40/1': 'Nanoleaf', '0/40/3': 'Sensor puerta', '0/53/1': 2, '0/47/12': 200, '1/69/0': true }),
};

function handle(ws, m) {
  const ok = (result = null) => ws.send(JSON.stringify({ message_id: m.message_id, result }));
  const err = (details) => ws.send(JSON.stringify({ message_id: m.message_id, error_code: 1, details }));
  const a = m.args || {};
  switch (m.command) {
    case 'start_listening': return ok([...nodes.values()]);
    case 'get_nodes': return ok([...nodes.values()]);
    case 'set_thread_dataset': threadSet = /^[0-9a-f]+$/i.test(a.dataset || ''); broadcast({ event: 'server_info_updated', data: { thread_credentials_set: threadSet } }); return ok();
    case 'set_wifi_credentials': wifiSet = !!a.ssid; broadcast({ event: 'server_info_updated', data: { wifi_credentials_set: wifiSet } }); return ok();
    case 'commission_with_code': {
      const make = NEW[String(a.code).replace(/\D/g, '')];
      if (!make) return setTimeout(() => err('Commissioning failed: device did not respond'), 200);
      const id = Math.max(...nodes.keys(), 0) + 1;
      const n = { node_id: id, available: true, is_bridge: false, attributes: make() };
      nodes.set(id, n);
      return setTimeout(() => { ok(n); broadcast({ event: 'node_added', data: n }); }, 300);
    }
    case 'device_command': {
      const n = nodes.get(a.node_id);
      if (!n) return err('Node not found');
      const ep = a.endpoint_id;
      if (a.cluster_id === 6) {
        const k = `${ep}/6/0`;
        const v = a.command_name === 'Toggle' ? !n.attributes[k] : a.command_name === 'On';
        n.attributes[k] = v;
        if (`${ep}/144/8` in n.attributes) n.attributes[`${ep}/144/8`] = v ? 42500 : 0; // el enchufe consume al encender
        ok();
        broadcast({ event: 'attribute_updated', data: [n.node_id, k, v] });
        if (`${ep}/144/8` in n.attributes) broadcast({ event: 'attribute_updated', data: [n.node_id, `${ep}/144/8`, n.attributes[`${ep}/144/8`]] });
        return;
      }
      if (a.cluster_id === 8) {
        n.attributes[`${ep}/8/0`] = a.payload.level;
        n.attributes[`${ep}/6/0`] = a.payload.level > 0;
        ok();
        broadcast({ event: 'attribute_updated', data: [n.node_id, `${ep}/8/0`, a.payload.level] });
        return;
      }
      return err('Unsupported command');
    }
    case 'remove_node': nodes.delete(a.node_id); ok(); broadcast({ event: 'node_removed', data: a.node_id }); return;
    default: return err(`Unknown command: ${m.command}`);
  }
}

const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('controlador Matter simulado'); });
server.on('upgrade', (req, socket) => {
  const ws = WS.accept(req, socket, { protocols: [] });
  if (!ws) return;
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
  ws.on('message', (data) => { let m; try { m = JSON.parse(data); } catch { return; } handle(ws, m); });
  ws.send(JSON.stringify({ fabric_id: 1, compressed_fabric_id: 1234, schema_version: 11, min_supported_schema_version: 9, sdk_version: 'matter.js (simulado)',
    wifi_credentials_set: wifiSet, thread_credentials_set: threadSet, bluetooth_enabled: true }));
});
// la temperatura cambia sola (para ver gráficas)
setInterval(() => {
  const n = nodes.get(2);
  if (!n) return;
  n.attributes['1/1026/0'] = 2200 + Math.round(Math.sin(Date.now() / 60000) * 80);
  broadcast({ event: 'attribute_updated', data: [2, '1/1026/0', n.attributes['1/1026/0']] });
}, 3000).unref();
server.listen(PORT, '127.0.0.1', () => console.log(`controlador Matter simulado en ws://127.0.0.1:${PORT}/ws`));
