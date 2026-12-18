'use strict';
// Protocolos (api/src/protocolos.js, v2.10): validación de buses, equipos Modbus, registros y consultas
// Telnet, perfiles, configuración al agente (la clave de Telnet solo viaja al agente), lecturas → Telemetría,
// alertas por equipo sin respuesta, escritura, explorador y tickets de terminal.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));
const PR = require(path.join(SRC, 'protocolos.js'));
const TM = require(path.join(SRC, 'telemetry.js'));

const UPS = { nombre: 'UPS sala', host: '192.168.1.50', puerto: 23, usuario: 'apc', clave: 'secreta-telnet', comandos: 'detstatus -all\n', intervalo: 60,
  patrones: [{ clave: 'bateria', nombre: 'Batería', regex: 'Battery Capacity:\\s*([\\d.]+)', unidad: '%' }] };

test('buses: puertos permitidos, velocidad, paridad', () => {
  const b = PR.normalizeBus('rs485', { puerto: '/dev/ttyUSB0', baudios: 9600, paridad: 'e' });
  assert.deepEqual(b, { id: 'rs485', name: 'ttyUSB0', port: '/dev/ttyUSB0', baud: 9600, parity: 'E', data_bits: 8, stop_bits: 1, gateway: null });
  assert.equal(PR.normalizeBus('x', { puerto: '/dev/serial/by-id/usb-FTDI_FT232R_A50285BI-if00-port0' }).port, '/dev/serial/by-id/usb-FTDI_FT232R_A50285BI-if00-port0');
  for (const malo of ['/etc/passwd', '/dev/sda', '/dev/ttyUSB0/../../etc', 'ttyUSB0', '/dev/serial/by-id/../x']) assert.throws(() => PR.normalizeBus('x', { puerto: malo }), /puerto/, malo);
  assert.throws(() => PR.normalizeBus('x', { puerto: '/dev/ttyUSB0', baudios: 12345 }), /baudios/);
  assert.throws(() => PR.normalizeBus('x', { puerto: '/dev/ttyUSB0', paridad: 'M' }), /paridad/);
  assert.throws(() => PR.normalizeBus('X Y', { puerto: '/dev/ttyUSB0' }), /id de bus/);
});

test('equipos y registros: transporte, unidad, formatos y escritura solo en bobinas/holding', () => {
  const d = PR.normalizeDevice({ nombre: 'Medidor tablero', bus: 'rs485', unidad: 3, registros: PR.PROFILES['eastron-sdm120'].registros }, ['rs485']);
  assert.equal(d.transport, 'rtu');
  assert.equal(d.registers.length, 6);
  assert.equal(d.registers[0].formato, 'f32');
  const t = PR.normalizeDevice({ nombre: 'PLC', transporte: 'tcp', host: '10.0.0.20', unidad: 0, registros: [{ clave: 'marcha', funcion: 1, dir: 0, escribible: true }, { clave: 'consigna', funcion: 3, dir: 100, formato: 'i16', escala: '0,1', escribible: true }] }, []);
  assert.deepEqual([t.host, t.tcp_port, t.unit, t.registers[0].formato, t.registers[1].escala], ['10.0.0.20', 502, 0, 'bit', 0.1]);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'otro' }, ['rs485']), /bus RS485/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', unidad: 0 }, ['rs485']), /unidad/); // RTU: 1–247
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', transporte: 'tcp', host: 'a b' }, []), /host/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', registros: [{ clave: 'v', funcion: 4, dir: 0, escribible: true }] }, ['rs485']), /solo bobinas/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', registros: [{ clave: 'v', funcion: 3, dir: 0 }, { clave: 'v', funcion: 3, dir: 1 }] }, ['rs485']), /repetida/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', registros: [{ clave: 'V-1', funcion: 3, dir: 0 }] }, ['rs485']), /clave/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', registros: [{ clave: 'v', funcion: 3, dir: 70000 }] }, ['rs485']), /dirección/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', bus: 'rs485', registros: [{ clave: 'v', funcion: 3, dir: 0, escala: 0 }] }, ['rs485']), /escala/);
  // todos los perfiles son válidos
  for (const [id, p] of Object.entries(PR.PROFILES)) assert.ok(PR.normalizeDevice({ nombre: id, bus: 'b', registros: p.registros }, ['b']), id);
});

test('consultas Telnet: comandos, patrones con grupo y compatibles con RE2, clave que se conserva', () => {
  const q = PR.normalizeQuery(UPS);
  assert.deepEqual([q.port, q.commands, q.secret, q.patterns[0].clave], [23, ['detstatus -all'], 'secreta-telnet', 'bateria']);
  assert.equal(PR.normalizeQuery({ ...UPS, clave: '' }, q).secret, 'secreta-telnet'); // vacía conserva
  assert.equal(PR.normalizeQuery({ ...UPS, clave: null }, q).secret, '');          // null la quita
  assert.throws(() => PR.normalizeQuery({ ...UPS, patrones: [{ clave: 'x', regex: 'Battery \\d+' }] }), /grupo/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, patrones: [{ clave: 'x', regex: '(?<=V)(\\d+)' }] }), /lookaround/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, patrones: [{ clave: 'x', regex: '(a)\\1' }] }), /referencias/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, patrones: [{ clave: 'x', regex: '([' }] }), /inválida/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, comandos: 'a\u0003b' }), /control/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, comandos: '' }), /entre 1 y 10/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, host: 'http://x' }), /host/);
  assert.throws(() => PR.normalizeQuery({ ...UPS, host: '8.8.8.8' }), /red local/);
  assert.throws(() => PR.normalizeDevice({ nombre: 'X', transporte: 'tcp', host: '200.1.2.3' }, []), /red local/);
  for (const ok of ['192.168.1.50', '10.147.19.111', '172.20.0.5', '100.70.1.1', '127.0.0.1', 'plc-bombas.local']) assert.equal(PR.validHost(ok), ok);
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-'));
  const store = DB.open(path.join(dir, 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Pi Sede', client: 'Ecotec', description: '', tokenHash: 'x' });
  const sent = []; const asked = [];
  const remote = {
    caps: ['telemetria', 'protocolos'], online: true, reply: (o) => ({ type: 'proto_ok', id: o.id, proto: o.type === 'proto_leer' ? { valores: [300, 65336] } : null }),
    agentInfo() { return this.online ? { online: true, version: '1.7.0', caps: this.caps, os: 'linux' } : null; },
    agentOnline() { return this.online; },
    agentSend(_id, o) { sent.push(o); return true; },
    async agentRequest(_id, o, timeout) { asked.push({ ...o, timeout }); return this.reply(o); },
  };
  const telemetry = new TM.TelemetryService({ store, config: {}, log: { warn() {}, error() {} } });
  const alerts = [];
  const svc = new PR.ProtocolosService({ store, remote, telemetry, notify: (a) => alerts.push(a), log: { error() {} } });
  svc.saveBus('pi', PR.normalizeBus('rs485', { nombre: 'RS485 tablero', puerto: '/dev/ttyUSB0', baudios: 2400 }));
  const med = svc.saveDevice('pi', null, PR.normalizeDevice({ nombre: 'Medidor tablero', bus: 'rs485', unidad: 1, perfil: 'eastron-sdm120',
    registros: [...PR.PROFILES['eastron-sdm120'].registros, { clave: 'rele', nombre: 'Relé', funcion: 1, dir: 3, escribible: true }, { clave: 'consigna', nombre: 'Consigna', funcion: 3, dir: 10, formato: 'u16', escala: 0.1, unidad: '°C', escribible: true }] }, ['rs485']));
  const ups = svc.saveQuery('pi', null, PR.normalizeQuery(UPS));
  return { store, svc, sent, asked, alerts, remote, med, ups, telemetry };
}

test('configuración al agente: buses, equipos y consultas; la clave Telnet viaja solo al agente', () => {
  const { svc, sent, store, med } = setup();
  assert.equal(med.id, 'medidor-tablero');
  svc.onHello('pi');
  const c = sent.at(-1);
  assert.equal(c.type, 'proto_config');
  assert.deepEqual(c.proto.buses, [{ id: 'rs485', puerto: '/dev/ttyUSB0', baudios: 2400, paridad: 'N', datos: 8, parada: 1 }]);
  assert.equal(c.proto.equipos[0].bus, 'rs485');
  assert.equal(c.proto.equipos[0].registros.length, 8);
  assert.equal(c.proto.consultas[0].clave, 'secreta-telnet');
  const v = svc.view(store.getMachine('pi'));
  assert.ok(!JSON.stringify(v).includes('secreta-telnet'));
  assert.equal(v.consultas[0].claveSet, true);
  // el bus en uso no se puede borrar; un segundo bus con el mismo puerto tampoco
  assert.throws(() => svc.deleteBus('pi', 'rs485'), /lo usan/);
  assert.throws(() => svc.saveBus('pi', PR.normalizeBus('otro', { puerto: '/dev/ttyUSB0' })), /otro bus/);
  // un equipo pausado no viaja al agente
  svc.saveDevice('pi', med.id, PR.normalizeDevice({ nombre: 'Medidor tablero', bus: 'rs485', activo: false, registros: [] }, ['rs485']));
  assert.equal(svc.configFor('pi').equipos.length, 0);
});

test('lecturas: solo claves configuradas, a Telemetría con nombre y unidad; la vista del cliente sin datos técnicos', () => {
  const { store, svc } = setup();
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'modbus', id: 'medidor-tablero', datos: { voltaje: 121.4, potencia: 850, intruso: 1 }, ts: 1 } });
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'telnet', id: 'ups-sala', datos: { bateria: 87 }, aviso: 'sin coincidencia: x' } });
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'modbus', id: 'no-existe', datos: { a: 1 } } });
  const v = svc.view(store.getMachine('pi'));
  const regs = Object.fromEntries(v.equipos[0].registros.map((r) => [r.clave, r.valor]));
  assert.equal(regs.voltaje, 121.4);
  assert.equal(regs.intruso, undefined);
  assert.equal(v.consultas[0].patrones[0].valor, 87);
  assert.equal(v.consultas[0].aviso, 'sin coincidencia: x');
  const m = store.getTmMetric('pi', 'modbus.medidor-tablero.voltaje');
  assert.deepEqual([m.label, m.unit], ['Medidor tablero · Voltaje', 'V']);
  assert.equal(store.getTmMetric('pi', 'telnet.ups-sala.bateria').label, 'UPS sala · Batería');
  assert.equal(store.getTmMetric('pi', 'modbus.medidor-tablero.intruso'), null);
  const c = svc.view(store.getMachine('pi'), { client: true });
  assert.ok(!('buses' in c) && !('dir' in c.equipos[0].registros[0]) && !('host' in c.consultas[0]) && !('regex' in c.consultas[0].patrones[0]));
  // estado del agente: puertos válidos solamente
  svc.onAgentMessage('pi', { type: 'proto_estado', proto: { puertos: ['/dev/ttyUSB0', '/etc/shadow'], buses: { rs485: { abierto: true, error: '' } }, terminales: 0 } });
  assert.deepEqual(svc.view(store.getMachine('pi')).live.puertos, ['/dev/ttyUSB0']);
});

test('equipo sin respuesta: alerta tras la gracia y aviso al volver', () => {
  const { svc, alerts } = setup();
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  const err = { type: 'proto_lecturas', proto: { tipo: 'modbus', id: 'medidor-tablero', datos: {}, error: 'el equipo 1 no respondió' } };
  try {
    svc.onAgentMessage('pi', err);
    t += 60_000; svc.onAgentMessage('pi', err);
    assert.equal(alerts.length, 0);
    t += (PR.FAIL_GRACE) * 1000; svc.onAgentMessage('pi', err);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'proto_alert');
    assert.match(alerts[0].text, /Medidor tablero \(Modbus\) no responde en Pi Sede: el equipo 1 no respondió/);
    t += 10_000; svc.onAgentMessage('pi', err);
    assert.equal(alerts.length, 1);
    svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'modbus', id: 'medidor-tablero', datos: { voltaje: 120 } } });
    assert.equal(alerts.at(-1).type, 'proto_ok');
  } finally { Date.now = real; }
});

test('escribir: solo registros escribibles, bobinas 0/1, reflejo inmediato; explorador validado', async () => {
  const { svc, asked, remote } = setup();
  const r = await svc.write('pi', 'medidor-tablero', 'consigna', 42.5);
  assert.deepEqual(asked.at(-1).proto, { equipo: 'medidor-tablero', clave: 'consigna', valor: 42.5 });
  assert.equal(r.value, 42.5);
  await svc.write('pi', 'medidor-tablero', 'rele', true);
  assert.equal(asked.at(-1).proto.valor, 1);
  await assert.rejects(svc.write('pi', 'medidor-tablero', 'rele', 5), /0 o 1/);
  await assert.rejects(svc.write('pi', 'medidor-tablero', 'voltaje', 1), /solo lectura/);
  await assert.rejects(svc.write('pi', 'medidor-tablero', 'nada', 1), (e) => e.status === 404);
  await assert.rejects(svc.write('pi', 'medidor-tablero', 'consigna', 'abc'), /numérico/);
  remote.reply = (o) => ({ type: 'proto_error', id: o.id, message: 'excepción Modbus 2: dirección de registro inválida' });
  await assert.rejects(svc.write('pi', 'medidor-tablero', 'consigna', 1), (e) => e.status === 502 && /excepción Modbus 2/.test(e.message));
  remote.reply = (o) => ({ type: 'proto_ok', id: o.id, proto: { valores: [300, 65336] } });

  const l = await svc.read('pi', { bus: 'rs485', unidad: 1, funcion: 3, dir: 10, cant: 2 });
  assert.deepEqual(l.valores, [300, 65336]);
  assert.deepEqual(asked.at(-1).proto, { unidad: 1, funcion: 3, dir: 10, cant: 2, bus: 'rs485' });
  await assert.rejects(svc.read('pi', { bus: 'rs485', funcion: 5 }), /función/);
  await assert.rejects(svc.read('pi', { bus: 'rs485', cant: 200 }), /cantidad/);
  await assert.rejects(svc.read('pi', { bus: 'no' }), /no existe/);
  await assert.rejects(svc.read('pi', { host: '10.0.0.5', puertoTcp: 70000 }), /puerto TCP/);
  remote.online = false;
  await assert.rejects(svc.read('pi', { bus: 'rs485' }), (e) => e.status === 409);
});

test('tickets de terminal: un solo uso y vencen', () => {
  const { svc } = setup();
  const t = svc.ticket('pi', 'jairo', { tipo: 'telnet', host: '192.168.1.50', puerto: 23 });
  assert.equal(svc.takeTicket(t).actor, 'jairo');
  assert.equal(svc.takeTicket(t), null);
  const t2 = svc.ticket('pi', 'jairo', { tipo: 'serie', bus: 'rs485' });
  const real = Date.now; Date.now = () => real() + 61_000;
  try { assert.equal(svc.takeTicket(t2), null); } finally { Date.now = real; }
});
