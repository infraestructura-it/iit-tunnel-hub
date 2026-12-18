'use strict';
// Matter / Thread (api/src/matter.js, v2.9): interpretación de clusters, acciones permitidas, códigos de
// emparejamiento y el servicio (estado del agente, dispositivos, telemetría, alertas y órdenes).
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));
const MT = require(path.join(SRC, 'matter.js'));
const TM = require(path.join(SRC, 'telemetry.js'));

// Nodos como los informa el agente (atributos "endpoint/cluster/atributo")
const SENSOR = { id: 3, disponible: true, atributos: { '0/40/1': 'Aqara', '0/40/3': 'Sensor T/H', '0/40/5': '', '0/53/1': 2, '1/1026/0': 2215, '1/1029/0': 4870, '0/47/12': 180 } };
const ENCHUFE = { id: 7, disponible: true, atributos: { '0/40/1': 'Eve', '0/40/3': 'Eve Energy', '0/54/4': -61, '1/6/0': true, '1/144/4': 120400, '1/144/5': 1250, '1/144/8': 15020, '1/145/1': { energy: 2_345_000 } } };
const DOBLE = { id: 9, disponible: true, atributos: { '0/40/3': 'Interruptor doble', '0/55/0': 1, '1/6/0': false, '2/6/0': true, '2/8/0': 127 } };
const PUENTE = { id: 12, disponible: true, puente: true, atributos: { '0/40/3': 'Hub Zigbee', '3/57/5': 'Puerta bodega', '3/69/0': false, '4/57/5': 'Sala', '4/1030/0': 1 } };

test('interpreta sensores, energía, transporte y dispositivos detrás de un puente', () => {
  const s = MT.interpret(SENSOR);
  assert.equal(s.vendor, 'Aqara');
  assert.equal(s.transport, 'thread');
  assert.equal(s.transportDetail, 'dispositivo dormido');
  const v = Object.fromEntries(s.caps.map((c) => [c.key, c.valor]));
  assert.deepEqual(v, { temperatura: 22.15, humedad: 48.7, bateria: 90 });

  const e = MT.interpret(ENCHUFE);
  assert.equal(e.transport, 'wifi');
  assert.equal(e.transportDetail, '-61 dBm');
  const ev = Object.fromEntries(e.caps.map((c) => [c.key, c.valor]));
  assert.deepEqual(ev, { onoff: 1, voltaje: 120.4, corriente: 1.25, potencia: 15.02, energia: 2.345 });
  assert.ok(e.caps.find((c) => c.tipo === 'onoff').control);
  assert.ok(!e.caps.find((c) => c.tipo === 'potencia').control);

  const d = MT.interpret(DOBLE);
  assert.equal(d.transport, 'ethernet');
  assert.deepEqual(d.caps.map((c) => c.key), ['onoff_1', 'onoff_2', 'nivel']); // se repite ⇒ con el extremo
  assert.equal(d.caps.find((c) => c.tipo === 'nivel').valor, 50);

  const p = MT.interpret(PUENTE);
  assert.equal(p.bridge, true);
  assert.deepEqual(p.caps.map((c) => [c.key, c.valor, c.nombre]), [['contacto', 0, 'Puerta bodega'], ['ocupacion', 1, 'Sala']]);
});

test('lecturas: luz logarítmica, energía en struct, valores nulos', () => {
  assert.equal(MT.CAPS.luz.read(1), 1);
  assert.equal(MT.CAPS.luz.read(40001), 10000);
  assert.equal(MT.CAPS.luz.read(0), 0);
  assert.equal(MT.energyKwh({ 0: 5_000_000 }), 5);
  assert.equal(MT.energyKwh(null), null);
  assert.equal(MT.CAPS.temperatura.read(null), null); // sensor sin lectura todavía
  assert.equal(MT.CAPS.cerradura.read(1), 1);
  assert.equal(MT.CAPS.cerradura.read(0), null);
});

test('acciones: solo encender/apagar/alternar y nivel; lo demás se rechaza', () => {
  const on = { tipo: 'onoff' };
  assert.deepEqual(MT.commandFor(on, 'on'), { cluster: 6, comando: 'On', payload: {} });
  assert.deepEqual(MT.commandFor(on, 'toggle'), { cluster: 6, comando: 'Toggle', payload: {} });
  assert.throws(() => MT.commandFor(on, 'abrir'), /on, off o toggle/);
  const lvl = MT.commandFor({ tipo: 'nivel' }, 'nivel', 50);
  assert.equal(lvl.comando, 'MoveToLevelWithOnOff');
  assert.equal(lvl.payload.level, 127);
  assert.throws(() => MT.commandFor({ tipo: 'nivel' }, 'nivel', 120), /entre 0 y 100/);
  assert.throws(() => MT.commandFor({ tipo: 'cerradura' }, 'on'), /solo se puede leer/);
  assert.throws(() => MT.commandFor({ tipo: 'temperatura' }, 'on'), /solo se puede leer/);
});

test('códigos de emparejamiento', () => {
  assert.equal(MT.normalizeCode('MT:Y.K9042C00KA0648G00'), 'MT:Y.K9042C00KA0648G00');
  assert.equal(MT.normalizeCode(' 3497-011-2332 '), '34970112332');
  assert.equal(MT.normalizeCode('749701123365521327694'), '749701123365521327694');
  for (const bad of ['', '1234', 'MT:abc', '3497-011-233x', 'mt:Y.K9042C00KA0648G00', '1'.repeat(15)]) assert.throws(() => MT.normalizeCode(bad), /inválido/, bad);
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matter-'));
  const store = DB.open(path.join(dir, 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Pi Sede', client: 'Ecotec', description: '', tokenHash: 'x' });
  const sent = []; const asked = [];
  const remote = {
    caps: ['telemetria', 'matter'], online: true, reply: (o) => ({ type: 'matter_ok', id: o.id, matter: o.type === 'matter_comisionar' ? { nodo: 21 } : null }),
    agentInfo() { return this.online ? { online: true, version: '1.6.0', caps: this.caps, os: 'linux' } : null; },
    agentOnline() { return this.online; },
    agentSend(_id, o) { sent.push(o); return true; },
    async agentRequest(_id, o, timeout) { asked.push({ ...o, timeout }); return this.reply(o); },
  };
  const telemetry = new TM.TelemetryService({ store, config: {}, log: { warn() {}, error() {} } });
  const alerts = [];
  const svc = new MT.MatterService({ store, remote, telemetry, notify: (a) => alerts.push(a), log: { error() {} } });
  return { store, remote, telemetry, svc, sent, asked, alerts };
}
const estado = (nodos, extra = {}) => ({ type: 'matter_estado', matter: { conectado: true, servidor: { sdk: 'matter.js 0.16', thread: true, wifi: false, bluetooth: true }, thread: { activo: true, red: 'OpenThread-ab12', canal: 15, panid: '0xab12' }, nodos, ...extra } });
const wait = () => new Promise((r) => setTimeout(r, 520)); // el hub acepta como mucho dos estados por segundo

test('activar: guarda la sede y enciende el cliente Matter del agente', () => {
  const { svc, sent } = setup();
  assert.equal(svc.enabled('pi'), false);
  svc.setEnabled('pi', true);
  assert.equal(svc.enabled('pi'), true);
  assert.deepEqual(sent.at(-1), { type: 'matter_config', matter: { activo: true } });
  svc.onHello('pi');
  assert.equal(sent.length, 2);
  svc.setEnabled('pi', false);
  assert.deepEqual(sent.at(-1).matter, { activo: false });
});

test('estado del agente: dispositivos, atributos filtrados, telemetría con nombres y vista', async () => {
  const { store, svc, telemetry } = setup();
  svc.onAgentMessage('pi', estado([SENSOR])); // sin activar: se ignora
  assert.equal(svc.devices('pi').length, 0);
  svc.setEnabled('pi', true);
  const raro = { ...ENCHUFE, atributos: { ...ENCHUFE.atributos, '0/62/0': 'certificado', '1/6/16384': 1 } };
  svc.onAgentMessage('pi', estado([SENSOR, raro]));
  assert.equal(svc.devices('pi').length, 2);
  assert.deepEqual(Object.keys(svc.live.get('pi').nodos.get(7).atributos).filter((k) => k.startsWith('0/62') || k.endsWith('/16384')), []);
  const d = svc.device('pi', 3);
  assert.deepEqual([d.name, d.vendor, d.transport, d.available], ['Sensor T/H', 'Aqara', 'thread', 1]);
  // telemetría: matter.n3.temperatura con nombre y unidad
  const m = store.getTmMetric('pi', 'matter.n3.temperatura');
  assert.ok(m, 'la temperatura entra a Telemetría');
  assert.equal(m.label, 'Sensor T/H · Temperatura');
  assert.equal(m.unit, '°C');
  assert.equal(store.getTmMetric('pi', 'matter.n7.potencia').unit, 'W');
  assert.equal(telemetry.metrics('pi').find((x) => x.key === 'matter.n3.humedad').value, 48.7);
  // renombrar cambia la etiqueta en la siguiente lectura
  svc.rename('pi', 3, 'Bodega fría');
  await new Promise((r) => setTimeout(r, 5100));
  svc.onAgentMessage('pi', estado([SENSOR, ENCHUFE]));
  assert.equal(store.getTmMetric('pi', 'matter.n3.temperatura').label, 'Bodega fría · Temperatura');
  // vista: personal con detalles técnicos; cliente sin ellos
  const v = svc.view(store.getMachine('pi'));
  assert.equal(v.server.connected, true);
  assert.equal(v.server.thread.red, 'OpenThread-ab12');
  const sensor = v.devices.find((x) => x.node === 3);
  assert.equal(sensor.name, 'Bodega fría');
  assert.ok('serial' in sensor);
  const c = svc.view(store.getMachine('pi'), { client: true });
  assert.ok(!('info' in c.server) && !('serial' in c.devices[0]));
});

test('controlador desconectado: queda el motivo y las órdenes responden 409', async () => {
  const { store, svc } = setup();
  svc.setEnabled('pi', true);
  svc.onAgentMessage('pi', { type: 'matter_estado', matter: { conectado: false, error: 'el controlador Matter no responde en ws://127.0.0.1:5580/ws (¿instaló iit-matter.sh?)', nodos: [] } });
  const v = svc.view(store.getMachine('pi'));
  assert.equal(v.server.connected, false);
  assert.match(v.server.error, /iit-matter\.sh/);
  await assert.rejects(svc.commission('pi', '34970112332'), (e) => e.status === 409 && /no responde/.test(e.message));
});

test('órdenes: emparejar, accionar con traducción y reflejo, quitar, Wi-Fi sin guardar la clave', async () => {
  const { store, svc, asked, remote } = setup();
  await assert.rejects(svc.commission('pi', '34970112332'), (e) => e.status === 409 && /no está activado/.test(e.message));
  svc.setEnabled('pi', true);
  svc.onAgentMessage('pi', estado([SENSOR, ENCHUFE, DOBLE]));
  assert.equal(await svc.commission('pi', '3497-011-2332'), 21);
  assert.deepEqual([asked.at(-1).type, asked.at(-1).matter.codigo, asked.at(-1).timeout], ['matter_comisionar', '34970112332', 150000]);
  await assert.rejects(svc.commission('pi', 'nada'), /inválido/);

  const v = await svc.act('pi', 9, 2, 'off');
  assert.deepEqual(asked.at(-1).matter, { nodo: 9, endpoint: 2, cluster: 6, comando: 'Off', payload: {} });
  assert.equal(v.caps.find((c) => c.key === 'onoff_2').value, 0); // reflejo inmediato
  await svc.act('pi', 9, 2, 'nivel', 100);
  assert.equal(asked.at(-1).matter.payload.level, 254);
  await assert.rejects(svc.act('pi', 3, 1, 'on'), /no tiene esa función/); // sensor: solo lectura
  await assert.rejects(svc.act('pi', 9, 1, 'nivel', 10), /no tiene esa función/); // el extremo 1 no tiene nivel
  await assert.rejects(svc.act('pi', 99, 1, 'on'), (e) => e.status === 404);

  remote.reply = (o) => ({ type: 'matter_error', id: o.id, message: 'el controlador Matter respondió: timeout' });
  await assert.rejects(svc.act('pi', 7, 1, 'toggle'), (e) => e.status === 502 && /timeout/.test(e.message));
  remote.reply = (o) => ({ type: 'matter_ok', id: o.id });

  await svc.wifi('pi', 'Oficina', 'clave-secreta');
  assert.deepEqual(asked.at(-1).matter, { ssid: 'Oficina', clave: 'clave-secreta' });
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM settings').all()).includes('clave-secreta'));
  await assert.rejects(svc.wifi('pi', '', 'x'), /ssid/);

  const d = await svc.remove('pi', 3);
  assert.equal(d.node_id, 3);
  assert.equal(svc.device('pi', 3), null);
  await assert.rejects(svc.remove('pi', 3), (e) => e.status === 404);

  remote.online = false;
  await assert.rejects(svc.act('pi', 7, 1, 'on'), (e) => e.status === 409 && /no está conectado/.test(e.message));
  remote.online = true;
  svc.setEnabled('pi', false);
  await assert.rejects(svc.act('pi', 7, 1, 'on'), (e) => e.status === 409 && /no está activado/.test(e.message));
});

test('dispositivo que deja de responder: alerta tras la gracia y aviso al volver', async () => {
  const { store, svc, alerts } = setup();
  svc.setEnabled('pi', true);
  svc.onAgentMessage('pi', estado([SENSOR]));
  const caido = { ...SENSOR, disponible: false };
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try {
    t += 1000; svc.onAgentMessage('pi', estado([caido]));
    t += 60_000; svc.onAgentMessage('pi', estado([caido]));
    assert.equal(alerts.length, 0, 'todavía dentro de la gracia');
    t += (MT.UNAVAILABLE_GRACE + 5) * 1000; svc.onAgentMessage('pi', estado([caido]));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'matter_alert');
    assert.match(alerts[0].text, /Sensor T\/H \(Matter\) no responde en Pi Sede/);
    t += 60_000; svc.onAgentMessage('pi', estado([caido]));
    assert.equal(alerts.length, 1, 'no repite');
    t += 1000; svc.onAgentMessage('pi', estado([SENSOR]));
    assert.equal(alerts.at(-1).type, 'matter_ok');
  } finally { Date.now = real; }
  assert.equal(svc.device('pi', 3).available, 1);
  assert.equal(store.getTmMetric('pi', 'matter.n3.temperatura').label.includes('Sensor'), true);
});

test('límites: estados muy seguidos se descartan y un agente sin la capacidad no entra', async () => {
  const { svc, remote } = setup();
  svc.setEnabled('pi', true);
  svc.onAgentMessage('pi', estado([SENSOR]));
  svc.onAgentMessage('pi', estado([SENSOR, ENCHUFE])); // < 500 ms después: se descarta
  assert.equal(svc.live.get('pi').nodos.size, 1);
  await wait();
  svc.onAgentMessage('pi', estado([SENSOR, ENCHUFE]));
  assert.equal(svc.live.get('pi').nodos.size, 2);
  remote.caps = ['telemetria'];
  await wait();
  svc.onAgentMessage('pi', estado([]));
  assert.equal(svc.live.get('pi').nodos.size, 2);
});
