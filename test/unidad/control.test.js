'use strict';
// Control de GPIO (api/src/control.js): validación, configuración al agente, estado → telemetría y alertas.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const CT = require(path.join(__dirname, '..', '..', 'api', 'src', 'control.js'));

test('normalizePin: valida pin, modo y campos según el modo', () => {
  assert.throws(() => CT.normalizePin(1, { mode: 'salida' }), /GPIO inválido/);
  assert.throws(() => CT.normalizePin(28, { mode: 'salida' }), /GPIO inválido/);
  assert.throws(() => CT.normalizePin(17, {}), /falta el modo/);
  assert.throws(() => CT.normalizePin(17, { mode: 'pwm' }), /modo/);
  const out = CT.normalizePin(17, { mode: 'salida', name: 'Relé', kind: 'pulsador', pulseMs: 300, alert: 'cambio', factor: 9 });
  assert.equal(out.kind, 'pulsador');
  assert.equal(out.pulseMs, 300);
  assert.equal(out.alert, 'no'); // las salidas no alertan
  assert.equal(out.factor, null);
  assert.equal(out.debounceMs, 0);
  const inp = CT.normalizePin(27, { mode: 'entrada', alert: 'en_1' });
  assert.equal(inp.pull, 'arriba');
  assert.equal(inp.debounceMs, 20);
  assert.equal(inp.name, 'GPIO 27');
  assert.throws(() => CT.normalizePin(22, { mode: 'contador', factor: 0 }), /mayor que 0/);
  assert.throws(() => CT.normalizePin(22, { mode: 'entrada', name: '<script>' }), /no permitidos/);
  assert.throws(() => CT.normalizePin(17, { mode: 'salida', kind: 'pulsador', pulseMs: 20000 }), /pulso/);
  // cambio parcial: conserva lo que ya tenía
  const prev = { mode: 'contador', name: 'Medidor', pull: 'abajo', active_low: 0, initial: 0, debounce_ms: 5, factor: 1000, unit: 'kWh', on_text: '', off_text: '' };
  const p2 = CT.normalizePin(22, { name: 'Medidor general' }, prev);
  assert.equal(p2.factor, 1000);
  assert.equal(p2.unit, 'kWh');
  assert.equal(p2.debounceMs, 5);
});

test('normalizeSensor: direcciones 1-Wire e I2C', () => {
  assert.deepEqual(CT.normalizeSensor({ kind: 'bme280', address: '0x76' }), { kind: 'bme280', address: '0x76', bus: 1, name: 'BME280 / BMP280' });
  assert.equal(CT.normalizeSensor({ kind: 'sht3x', address: '0x4', bus: 3 }).address, '0x04');
  assert.throws(() => CT.normalizeSensor({ kind: 'sht3x', address: '0x99' }), /I2C inválida/);
  assert.throws(() => CT.normalizeSensor({ kind: 'ds18b20', address: '28-xyz' }), /1-Wire/);
  assert.throws(() => CT.normalizeSensor({ kind: 'dht22', address: '4' }), /tipo de sensor/);
  assert.equal(CT.normalizeSensor({ kind: 'ds18b20', address: '28-00000A1B2C3D' }).address, '28-00000a1b2c3d');
});

// ---------- servicio con base en memoria y agente falso ----------

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, client TEXT, client_id TEXT, last_os TEXT)');
  db.prepare("INSERT INTO machines VALUES ('pi', 'Pi oficina', 'Hotel', NULL, 'linux')").run();
  const events = [];
  const metrics = new Map();
  const store = {
    db,
    getMachine: (id) => db.prepare('SELECT * FROM machines WHERE id = ?').get(id),
    event: (id, kind, detail) => events.push({ id, kind, detail }),
    getTmMetric: (id, key) => metrics.get(key) || null,
    updateTmMetric: (id, key, f) => metrics.set(key, { ...metrics.get(key), ...f }),
  };
  const sent = [];
  const remote = {
    caps: ['telemetria', 'gpio'],
    agentInfo() { return { online: true, version: '1.3.0', os: 'linux', caps: this.caps }; },
    agentOnline: () => true,
    agentSend: (id, o) => { sent.push(o); return true; },
    reply: null,
    agentRequest(id, o) { sent.push(o); return Promise.resolve(this.reply ? this.reply(o) : { type: 'gpio_ok', valor: o.valor }); },
  };
  const ingested = [];
  const telemetry = {
    ingest: (id, topic, payload) => {
      ingested.push({ topic, data: JSON.parse(payload) });
      const walk = (o, pre) => { for (const [k, v] of Object.entries(o)) { const key = `${pre}.${k}`; if (v && typeof v === 'object') walk(v, key); else if (!metrics.has(key)) metrics.set(key, { label: '', unit: '' }); } };
      walk(JSON.parse(payload), 'control');
    },
  };
  const alerts = [];
  const svc = new CT.ControlService({ store, remote, telemetry, notify: (a) => alerts.push(a), config: { control: { seconds: 15 } } });
  return { svc, sent, remote, ingested, alerts, events, metrics };
}

test('configuración al agente y estado → valores, telemetría y alertas', async () => {
  const { svc, sent, ingested, alerts, events, metrics } = setup();
  svc.savePin('pi', CT.normalizePin(17, { mode: 'salida', name: 'Relé' }));
  svc.savePin('pi', CT.normalizePin(27, { mode: 'entrada', name: 'Puerta', alert: 'en_1', onText: 'Abierta', offText: 'Cerrada' }));
  svc.savePin('pi', CT.normalizePin(22, { mode: 'contador', name: 'Medidor', factor: 1000, unit: 'kWh' }));
  svc.addSensor('pi', CT.normalizeSensor({ kind: 'bme280', address: '0x76', name: 'Rack' }));
  assert.equal(svc.push('pi'), true);
  const cfg = sent.at(-1);
  assert.equal(cfg.type, 'gpio_config');
  assert.deepEqual(cfg.gpio.pines.map((p) => [p.pin, p.modo]), [[17, 'salida'], [22, 'contador'], [27, 'entrada']]);
  assert.deepEqual(cfg.gpio.sensores, [{ id: 'rack', tipo: 'bme280', dir: '0x76', bus: 1, nombre: 'Rack' }]);

  // primer estado: no es un cambio (sin alerta)
  svc.onAgentMessage('pi', { type: 'gpio_estado', gpio: { pines: { 17: { v: 0 }, 27: { v: 0 }, 22: { v: 0, n: 1500 } }, sensores: { rack: { temperatura: 24.5, humedad: 40, presion: 1006 } } } });
  assert.equal(alerts.length, 0);
  const d = ingested.at(-1);
  assert.equal(d.topic, 'iit/pi/control');
  assert.deepEqual(d.data.gpio22, { total: 1.5 });
  assert.deepEqual(d.data.rack, { temperatura: 24.5, humedad: 40, presion: 1006 });
  assert.equal(metrics.get('control.rack.temperatura').label, 'Rack · Temperatura');
  assert.equal(metrics.get('control.gpio22.total').unit, 'kWh');

  // la puerta se abre: alerta; se cierra: gpio_ok
  svc.onAgentMessage('pi', { type: 'gpio_evento', pin: 27, valor: 1 });
  assert.equal(alerts.at(-1).type, 'gpio_alerta');
  assert.equal(alerts.at(-1).input.text, 'Abierta');
  assert.ok(events.some((e) => e.kind === 'gpio_entrada' && /Abierta/.test(e.detail)));
  svc.onAgentMessage('pi', { type: 'gpio_evento', pin: 27, valor: 0 });
  assert.equal(alerts.at(-1).type, 'gpio_ok');
  // repetir el mismo valor no alerta de nuevo
  const n = alerts.length;
  svc.onAgentMessage('pi', { type: 'gpio_estado', gpio: { pines: { 17: { v: 0 }, 27: { v: 0 }, 22: { v: 0, n: 1500 } }, sensores: { rack: { temperatura: 24.5, humedad: 40, presion: 1006 } } } });
  assert.equal(alerts.length, n);

  const v = svc.view({ id: 'pi', name: 'Pi', client: 'Hotel', client_id: null, last_os: 'linux' });
  assert.equal(v.pins.find((p) => p.pin === 22).total, 1.5);
  assert.equal(v.sensors[0].fields.find((f) => f.key === 'presion').value, 1006);
  const cv = svc.view({ id: 'pi', name: 'Pi' }, { client: true });
  assert.equal(cv.chip, undefined);
  assert.equal(cv.sensors[0].address, undefined);
  assert.equal(cv.pins[0].pull, undefined);
});

test('accionar: solo salidas, valor auditado y errores del agente', async () => {
  const { svc, sent, remote, events } = setup();
  svc.savePin('pi', CT.normalizePin(17, { mode: 'salida', name: 'Relé', onText: 'Encendida' }));
  svc.savePin('pi', CT.normalizePin(27, { mode: 'entrada' }));
  const r = await svc.set('pi', 17, 1);
  assert.equal(r.value, 1);
  assert.deepEqual({ type: sent.at(-1).type, pin: sent.at(-1).pin, valor: sent.at(-1).valor }, { type: 'gpio_set', pin: 17, valor: 1 });
  assert.ok(events.some((e) => e.kind === 'gpio_salida' && e.detail.includes('Encendida')));
  await assert.rejects(svc.set('pi', 27, 1), /no está configurado como salida/);
  await assert.rejects(svc.set('pi', 17, 2), /0 o 1/);
  remote.reply = () => ({ type: 'gpio_error', message: 'GPIO 17 ocupado' });
  await assert.rejects(svc.set('pi', 17, 0), (e) => e.status === 409 && /ocupado/.test(e.message));
  remote.caps = ['telemetria'];
  await assert.rejects(svc.set('pi', 17, 0), /no tiene control de GPIO/);
});

test('contador: poner en cero sin tocar el agente', () => {
  const { svc } = setup();
  svc.savePin('pi', CT.normalizePin(22, { mode: 'contador', factor: 2 }));
  svc.onAgentMessage('pi', { type: 'gpio_estado', gpio: { pines: { 22: { v: 0, n: 10 } } } });
  svc.resetCount('pi', 22);
  svc.onAgentMessage('pi', { type: 'gpio_estado', gpio: { pines: { 22: { v: 0, n: 14 } } } });
  const p = svc.pinView('pi', svc.pin('pi', 22));
  assert.equal(p.pulses, 4);
  assert.equal(p.total, 2);
});

test('sensores: id estable, repetidos y escaneo con sugerencias', async () => {
  const { svc, remote } = setup();
  const a = svc.addSensor('pi', CT.normalizeSensor({ kind: 'sht3x', address: '0x44', name: 'Sala de máquinas' }));
  assert.equal(a.id, 'sala-de-maquinas');
  assert.throws(() => svc.addSensor('pi', CT.normalizeSensor({ kind: 'sht3x', address: '0x44' })), (e) => e.status === 409);
  const b = svc.addSensor('pi', CT.normalizeSensor({ kind: 'sht3x', address: '0x45', name: 'Sala de máquinas' }));
  assert.equal(b.id, 'sala-de-maquinas-2');
  remote.reply = () => ({ type: 'gpio_escaneo', gpio: { w1: ['28-00000a1b2c3d', '../etc'], i2c: { 1: [0x23, 0x44, 0x50] } } });
  const s = await svc.scan('pi');
  assert.deepEqual(s.w1.map((x) => x.address), ['28-00000a1b2c3d']);
  assert.deepEqual(s.i2c.map((x) => [x.address, x.kinds.join('/'), x.added]), [['0x23', 'bh1750', false], ['0x44', 'sht3x', true], ['0x50', '', false]]);
});

test('sin capacidad gpio el hub ignora los mensajes del agente', () => {
  const { svc, remote, ingested } = setup();
  remote.caps = ['telemetria'];
  svc.savePin('pi', CT.normalizePin(17, { mode: 'salida' }));
  svc.onAgentMessage('pi', { type: 'gpio_estado', gpio: { pines: { 17: { v: 1 } } } });
  assert.equal(ingested.length, 0);
  assert.equal(svc.push('pi'), false);
});

test('panel local: PIN como PBKDF2, reglas de acceso y configuración al agente sin el PIN', () => {
  const crypto = require('node:crypto');
  assert.throws(() => CT.normalizeLocal({ enabled: true, access: 'red' }), /exige un PIN/);
  assert.throws(() => CT.normalizeLocal({ enabled: true, pin: '12' }), /4 y 12 dígitos/);
  assert.throws(() => CT.normalizeLocal({ enabled: true, pin: 'abcd' }), /dígitos/);
  assert.throws(() => CT.normalizeLocal({ enabled: true, port: 80 }), /puerto/);
  const kiosk = CT.normalizeLocal({ enabled: true });
  assert.deepEqual([kiosk.access, kiosk.mode, kiosk.port, kiosk.pin.hash], ['equipo', 'control', 8085, null]);
  const l = CT.normalizeLocal({ enabled: true, access: 'red', pin: '246810', mode: 'lectura', port: 9090 });
  assert.equal(l.pin.hash, crypto.pbkdf2Sync('246810', Buffer.from(l.pin.salt, 'hex'), l.pin.iter, 32, 'sha256').toString('hex'));
  // conservar el PIN al editar; quitarlo con null (solo si no es acceso por red)
  const prev = { enabled: 1, port: 9090, access: 'red', mode: 'lectura', pin_salt: l.pin.salt, pin_hash: l.pin.hash, pin_iter: l.pin.iter };
  assert.equal(CT.normalizeLocal({ mode: 'control' }, prev).pin.hash, l.pin.hash);
  assert.throws(() => CT.normalizeLocal({ pin: null }, prev), /exige un PIN/);
  assert.equal(CT.normalizeLocal({ pin: null, access: 'equipo' }, prev).pin.hash, null);

  const { svc, sent, events } = setup();
  svc.savePin('pi', CT.normalizePin(17, { mode: 'salida', name: 'Bomba', onText: 'Encendida', kind: 'pulsador', pulseMs: 300 }));
  svc.savePin('pi', CT.normalizePin(22, { mode: 'contador', name: 'Medidor', factor: 1000, unit: 'kWh' }));
  svc.savePanel('pi', l);
  svc.push('pi');
  const cfg = sent.at(-1).gpio;
  assert.equal(cfg.equipo, 'Pi oficina');
  assert.deepEqual(cfg.local, { activo: true, puerto: 9090, acceso: 'red', modo: 'lectura', sal: l.pin.salt, hash: l.pin.hash, iter: 60000 });
  assert.ok(!JSON.stringify(cfg).includes('246810'), 'el PIN no viaja al agente');
  const p17 = cfg.pines.find((p) => p.pin === 17);
  assert.deepEqual([p17.nombre, p17.tipo, p17.pulsoMs, p17.textoOn], ['Bomba', 'pulsador', 300, 'Encendida']);
  assert.deepEqual([cfg.pines.find((p) => p.pin === 22).factor, cfg.pines.find((p) => p.pin === 22).unidad], [1000, 'kWh']);
  // vista del personal: sin sal ni hash
  const v = svc.panelView('pi');
  assert.deepEqual(Object.keys(v).sort(), ['access', 'enabled', 'mode', 'pinSet', 'port', 'status']);
  // acciones del panel local quedan en la actividad (y las tardías con su hora)
  svc.onAgentMessage('pi', { type: 'gpio_local', gpio: { pin: 17, accion: 'pulso', valor: 0, ip: '192.168.1.40', ts: Math.floor(Date.now() / 1000) } });
  assert.ok(events.some((e) => e.kind === 'gpio_local' && /Bomba \(GPIO 17\) → pulso · panel local 192\.168\.1\.40$/.test(e.detail)));
  svc.onAgentMessage('pi', { type: 'gpio_local', gpio: { pin: 17, accion: 'set', valor: 1, ip: '<x>', ts: Math.floor(Date.now() / 1000) - 3600 } });
  assert.ok(events.some((e) => e.kind === 'gpio_local' && /Encendida · panel local \? · hecho .* sin conexión/.test(e.detail)));
  svc.savePanel('pi', CT.normalizeLocal({ enabled: false }, svc.panel('pi')));
  svc.push('pi');
  assert.deepEqual(sent.at(-1).gpio.local, { activo: false });
});
