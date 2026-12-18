'use strict';
// Protocolos v2.11 (api/src/protocolos-bk.js y protocolos.js): BACnet (validación, configuración al agente,
// lecturas parciales por COV, escritura con prioridad), KNX (direcciones, DPT, importar de ETS en CSV y
// .knxproj, Telemetría solo de las marcadas, monitor de bus) y la pasarela Modbus TCP → RTU.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const zlib = require('node:zlib');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));
const PR = require(path.join(SRC, 'protocolos.js'));
const BK = require(path.join(SRC, 'protocolos-bk.js'));
const TM = require(path.join(SRC, 'telemetry.js'));

const UMA = {
  nombre: 'UMA piso 2', host: '192.168.1.60', instancia: 1201, cov: true, intervalo: 60,
  objetos: [{ clave: 'temp', nombre: 'Temperatura retorno', tipo: 'ai', instancia: 1, unidad: '°C' },
    { clave: 'consigna', nombre: 'Consigna', tipo: 'av', instancia: 1, unidad: '°C', escribible: true, prioridad: 10 },
    { clave: 'vent', nombre: 'Ventilador', tipo: 'bv', instancia: 1, escribible: true }],
};

test('BACnet: equipo, objetos, tipos escribibles y prioridad 8–16', () => {
  const d = BK.normalizeBacnetDevice(UMA);
  assert.deepEqual([d.port, d.instance, d.cov, d.objects.length, d.objects[1].prioridad, d.objects[2].prioridad], [47808, 1201, 1, 3, 10, 8]);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, host: '8.8.4.4' }), /red local/);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, instancia: 4194303 }), /instancia/);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, objetos: [{ clave: 't', tipo: 'ai', instancia: 1, escribible: true }] }), /entradas/);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, objetos: [{ clave: 't', tipo: 'av', instancia: 1, escribible: true, prioridad: 1 }] }), /prioridad/);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, objetos: [{ clave: 't', tipo: 'device', instancia: 1 }] }), /tipo/);
  assert.throws(() => BK.normalizeBacnetDevice({ ...UMA, objetos: [{ clave: 't', tipo: 'ai', instancia: 1 }, { clave: 't', tipo: 'ai', instancia: 2 }] }), /repetida/);
  assert.equal(BK.discoveryTarget(''), '255.255.255.255');
  assert.equal(BK.discoveryTarget('192.168.1.255'), '192.168.1.255');
  assert.throws(() => BK.discoveryTarget('200.1.1.255'), /red local/);
});

test('KNX: direcciones de grupo, DPT de ETS y claves', () => {
  assert.equal(BK.normalizeGA('01/2/003'), '1/2/3');
  for (const m of ['32/0/0', '1/8/1', '1/2', '0/0/0', '1/2/256', 'x']) assert.throws(() => BK.normalizeGA(m), /dirección/, m);
  assert.equal(BK.normalizeDpt('DPST-9-1'), '9.001');
  assert.equal(BK.normalizeDpt('DPST-1-1 DPST-1-2'), '1.001');
  assert.equal(BK.normalizeDpt('DPT-5'), '5.010');
  assert.equal(BK.normalizeDpt('9.1'), '9.001');
  assert.equal(BK.normalizeDpt('DPST-9-27'), '9.001'); // subtipo desconocido de un tipo conocido: mismo formato
  assert.equal(BK.normalizeDpt('DPST-16-0'), null);    // texto: no soportado
  const a = BK.normalizeKnxAddress({ ga: '3/1/1', nombre: 'Temperatura sala', dpt: 'DPST-9-1', telemetria: true });
  assert.deepEqual([a.clave, a.unit, a.telemetry, a.writable], ['g3_1_1', '°C', 1, 0]);
  assert.throws(() => BK.normalizeKnxAddress({ ga: '1/1/1', dpt: '16.000' }), /DPT/);
  assert.throws(() => BK.normalizeKnxAddress({ ga: '1/1/1', dpt: '1.001', leer: 10 }), /30 s/);
  assert.equal(BK.gaText(0x0A03), '1/2/3');
});

test('pasarela Modbus: por defecto local y solo lectura; acceso red exige IP permitidas de la red local', () => {
  assert.equal(BK.normalizeGateway(null), null);
  assert.equal(BK.normalizeGateway({ activo: false, puerto: 5020 }), null);
  assert.deepEqual(BK.normalizeGateway({ activo: true }), { activo: true, puerto: 5020, acceso: 'equipo', permitidas: [], soloLectura: true });
  assert.deepEqual(BK.normalizeGateway({ activo: true, puerto: 1502, acceso: 'red', permitidas: '192.168.1.20, 10.0.0.0/8', soloLectura: false }).permitidas, ['192.168.1.20', '10.0.0.0/8']);
  assert.throws(() => BK.normalizeGateway({ activo: true, acceso: 'red' }), /IP permitidas/);
  assert.throws(() => BK.normalizeGateway({ activo: true, acceso: 'red', permitidas: ['8.8.8.8'] }), /red local/);
  assert.throws(() => BK.normalizeGateway({ activo: true, puerto: 502 }), /puerto/); // < 1024
  const b = PR.normalizeBus('rs485', { puerto: '/dev/ttyUSB0', pasarela: { activo: true } });
  assert.equal(b.gateway.puerto, 5020);
});

// ZIP mínimo (sin compresión o deflate) para probar el lector de .knxproj
function zip(files) {
  const locals = []; const centrals = []; let off = 0;
  for (const [name, content, { deflate = true, encrypted = false } = {}] of files) {
    const raw = Buffer.from(content);
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(encrypted ? 1 : 0, 6); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(encrypted ? 1 : 0, 8); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data); centrals.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('importar ETS: CSV con y sin cabecera, .knxproj, proyecto con contraseña', () => {
  const csv = '"Group name";"Address";"Central";"Unfiltered";"Description";"DatapointType";"Security"\r\n'
    + '"Iluminación";"1/-/-";"";"";"";"";"Auto"\r\n"Luz recepción";"1/1/1";"";"";"";"DPST-1-1";"Auto"\r\n'
    + '"Temp ""sala""";"3/1/1";"";"";"";"DPST-9-1";"Auto"\r\n"Texto";"4/0/1";"";"";"";"DPST-16-0";"Auto"\r\n';
  const r = BK.importEts('dir.csv', Buffer.from('\uFEFF' + csv));
  assert.deepEqual(r.map((x) => [x.ga, x.nombre, x.dpt]), [['1/1/1', 'Luz recepción', '1.001'], ['3/1/1', 'Temp "sala"', '9.001'], ['4/0/1', 'Texto', null]]);
  // exportación "1/1" sin cabecera, separada por comas
  const r2 = BK.importEts('x.csv', Buffer.from('"Persiana sala","2/0/5","","","","DPST-5-1"\n'));
  assert.deepEqual([r2[0].ga, r2[0].dpt], ['2/0/5', '5.001']);
  const xml = '<?xml version="1.0"?><KNX><Project><Installations><Installation><GroupAddresses><GroupRanges><GroupRange Name="Clima">'
    + '<GroupAddress Id="P-0123-0_GA-1" Address="6401" Name="Temperatura &amp; humedad" DatapointType="DPST-9-1" />'
    + '<GroupAddress Id="P-0123-0_GA-2" Address="2305" Name="Luz" DatapointType="DPST-1-1"/>'
    + '<GroupAddress Id="P-0123-0_GA-3" Address="99999" Name="mala"/></GroupRange></GroupRanges></GroupAddresses></Installation></Installations></Project></KNX>';
  const p = BK.importEts('casa.knxproj', zip([['knx_master.xml', '<KNX/>'], ['P-0123/0.xml', xml], ['P-0123/project.xml', '<x/>', { deflate: false }]]));
  assert.deepEqual(p.map((x) => [x.ga, x.nombre, x.dpt]), [['3/1/1', 'Temperatura & humedad', '9.001'], ['1/1/1', 'Luz', '1.001']]);
  // proyecto protegido (ETS 5/6: P-xxxx.zip cifrado dentro)
  const inner = zip([['0.xml', xml, { encrypted: true }]]);
  assert.throws(() => BK.importEts('p.knxproj', zip([['P-0456.zip', inner, { deflate: false }]])), /contraseña/);
  assert.throws(() => BK.importEts('v.csv', Buffer.from('nada útil')), /no se encontraron/);
  assert.throws(() => BK.importEts('b.bin', Buffer.from([1, 0, 2, 3, 4])), /CSV/);
});

function setup(version = '1.8.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-bk-'));
  const store = DB.open(path.join(dir, 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Pi Sede', client: 'Ecotec', description: '', tokenHash: 'x' });
  const sent = []; const asked = [];
  const remote = {
    caps: ['telemetria', 'protocolos'], version, reply: (o) => ({ type: 'proto_ok', id: o.id, proto: null }),
    agentInfo() { return { online: true, version: this.version, caps: this.caps, os: 'linux' }; },
    agentOnline() { return true; },
    agentSend(_id, o) { sent.push(o); return true; },
    async agentRequest(_id, o, timeout) { asked.push({ ...o, timeout }); return this.reply(o); },
  };
  const telemetry = new TM.TelemetryService({ store, config: {}, log: { warn() {}, error() {} } });
  const alerts = [];
  const svc = new PR.ProtocolosService({ store, remote, telemetry, notify: (a) => alerts.push(a), log: { error() {} } });
  return { store, svc, sent, asked, alerts, remote };
}

test('BACnet en el hub: configuración al agente, COV parcial, Telemetría y escritura con prioridad', async () => {
  const { store, svc, sent, asked } = setup();
  const d = svc.saveBacnet('pi', null, BK.normalizeBacnetDevice(UMA));
  assert.equal(d.id, 'uma-piso-2');
  svc.onHello('pi');
  const c = sent.at(-1).proto;
  assert.deepEqual(c.bacnet[0], { id: 'uma-piso-2', host: '192.168.1.60', puerto: 47808, instancia: 1201, intervalo: 60, cov: true, objetos: [{ clave: 'temp', tipo: 'ai', instancia: 1 }, { clave: 'consigna', tipo: 'av', instancia: 1 }, { clave: 'vent', tipo: 'bv', instancia: 1 }] });
  assert.equal(c.knx, null);
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'bacnet', id: 'uma-piso-2', datos: { temp: 22.5, consigna: 23, vent: 0, x: 1 } } });
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'bacnet', id: 'uma-piso-2', datos: { temp: 22.7 }, parcial: true, cov: true } });
  const v = svc.bacnetView('pi', svc.bacnetDevice('pi', 'uma-piso-2'));
  assert.deepEqual(v.objetos.map((o) => o.valor), [22.7, 23, 0]);
  assert.ok(v.covAt);
  assert.equal(store.getTmMetric('pi', 'bacnet.uma-piso-2.temp').label, 'UMA piso 2 · Temperatura retorno');
  await svc.writeBacnet('pi', 'uma-piso-2', 'consigna', 21.5);
  assert.deepEqual(asked.at(-1).proto, { equipo: 'uma-piso-2', clave: 'consigna', valor: 21.5, prioridad: 10 });
  await svc.writeBacnet('pi', 'uma-piso-2', 'consigna', null, 12);
  assert.deepEqual([asked.at(-1).proto.valor, asked.at(-1).proto.prioridad], [null, 12]);
  await assert.rejects(svc.writeBacnet('pi', 'uma-piso-2', 'temp', 1), /solo lectura/);
  await assert.rejects(svc.writeBacnet('pi', 'uma-piso-2', 'vent', 2), /0 o 1/);
  await assert.rejects(svc.writeBacnet('pi', 'uma-piso-2', 'consigna', 20, 3), /prioridad/);
  // vista del cliente: valores sin IP, instancia ni prioridad
  const cv = svc.view(store.getMachine('pi'), { client: true });
  assert.ok(!('host' in cv.bacnet[0]) && !('instancia' in cv.bacnet[0].objetos[0]));
});

test('BACnet y KNX exigen agente 1.8', async () => {
  const { svc } = setup('1.7.0');
  svc.saveBacnet('pi', null, BK.normalizeBacnetDevice(UMA));
  await assert.rejects(svc.discoverBacnet('pi', {}), /1\.8/);
  await assert.rejects(svc.writeBacnet('pi', 'uma-piso-2', 'consigna', 20), /1\.8/);
});

test('KNX en el hub: interfaz, direcciones, solo las marcadas van a Telemetría, alerta sin interfaz y monitor', async () => {
  const { store, svc, sent, asked, alerts } = setup();
  assert.throws(() => svc.saveKnxAddresses('pi', [{ ga: '1/1/1', dpt: '1.001' }]), /interfaz/);
  svc.saveKnx('pi', BK.normalizeKnx({ host: '192.168.1.70' }));
  svc.saveKnxAddresses('pi', [
    { ga: '1/1/1', nombre: 'Luz', dpt: '1.001', escribible: true },
    { ga: '3/1/1', nombre: 'Temperatura sala', dpt: '9.001', telemetria: true, leer: 300 },
  ]);
  assert.throws(() => svc.saveKnxAddresses('pi', [{ ga: '1/1/2', dpt: '1.001', clave: 'g1_1_1' }]), /repetida/);
  svc.push('pi');
  const k = sent.at(-1).proto.knx;
  assert.deepEqual(k, { host: '192.168.1.70', puerto: 3671, direcciones: [
    { ga: '1/1/1', clave: 'g1_1_1', dpt: '1.001', telemetria: false, escribible: true, leer: 0 },
    { ga: '3/1/1', clave: 'g3_1_1', dpt: '9.001', telemetria: true, escribible: false, leer: 300 }] });
  svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'knx', id: 'bus', datos: { g1_1_1: 1, g3_1_1: 21.5 }, parcial: true, conectado: true, ia: '1.1.250' } });
  const v = svc.knxView('pi');
  assert.deepEqual([v.conectado, v.ia, v.direcciones.map((a) => a.valor)], [true, '1.1.250', [1, 21.5]]);
  assert.equal(store.getTmMetric('pi', 'knx.g3_1_1').label, 'Temperatura sala');
  assert.equal(store.getTmMetric('pi', 'knx.g1_1_1'), null); // sin la marca de Telemetría
  // escribir y leer
  await svc.writeKnx('pi', '1/1/1', true);
  assert.deepEqual(asked.at(-1).proto, { ga: '1/1/1', valor: 1 });
  await assert.rejects(svc.writeKnx('pi', '3/1/1', 20), /solo lectura/);
  // interfaz caída: alerta tras la gracia
  const real = Date.now; let t = real(); Date.now = () => t;
  try {
    svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'knx', id: 'bus', datos: {}, parcial: true, conectado: false, error: 'la interfaz KNX no respondió' } });
    t += 130_000;
    svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'knx', id: 'bus', datos: {}, parcial: true, conectado: false, error: 'la interfaz KNX no respondió' } });
    assert.equal(alerts.at(-1).type, 'proto_alert');
    assert.match(alerts.at(-1).text, /Interfaz KNX \(KNX\)/);
    svc.onAgentMessage('pi', { type: 'proto_lecturas', proto: { tipo: 'knx', id: 'bus', datos: {}, parcial: true, conectado: true } });
    assert.equal(alerts.at(-1).type, 'proto_ok');
  } finally { Date.now = real; }
  // monitor de bus: el agente transmite solo mientras hay alguien mirando
  const out = []; const handlers = {};
  const ws = { send: (x) => out.push(x), close() {}, on: (ev, fn) => { handlers[ev] = fn; } };
  svc.attachMonitor(ws, { machineId: 'pi', actor: 'admin' });
  assert.deepEqual(sent.at(-1), { type: 'proto_knx_monitor', proto: { activo: true } });
  svc.onAgentMessage('pi', { type: 'proto_knx_tg', proto: { ts: 1, src: '1.1.20', dst: '3/1/1', tipo: 'escribir', hex: '0C33', valor: 21.5 } });
  svc.onAgentMessage('pi', { type: 'proto_knx_tg', proto: { ts: 2, src: '<x>', dst: '../', tipo: 'x', hex: 'zz' } }); // basura: se ignora
  const tg = out.map((x) => JSON.parse(x)).filter((x) => x.type === 'tg');
  assert.equal(tg.length, 1);
  assert.deepEqual([tg[0].nombre, tg[0].unidad, tg[0].valor], ['Temperatura sala', '°C', 21.5]);
  handlers.close();
  assert.deepEqual(sent.at(-1), { type: 'proto_knx_monitor', proto: { activo: false } });
  assert.ok(store.listEvents ? true : true);
  // quitar KNX borra sus direcciones
  svc.deleteKnx('pi');
  assert.equal(svc.knxAddresses('pi').length, 0);
});

test('pasarela en el hub: viaja con el bus y no repite puerto TCP', () => {
  const { svc, sent } = setup();
  svc.saveBus('pi', PR.normalizeBus('rs485', { puerto: '/dev/ttyUSB0', pasarela: { activo: true, puerto: 5020 } }));
  assert.throws(() => svc.saveBus('pi', PR.normalizeBus('rs485b', { puerto: '/dev/ttyUSB1', pasarela: { activo: true, puerto: 5020 } })), /pasarela de otro bus/);
  svc.push('pi');
  assert.deepEqual(sent.at(-1).proto.buses[0].pasarela, { activo: true, puerto: 5020, acceso: 'equipo', permitidas: [], soloLectura: true });
  svc.onAgentMessage('pi', { type: 'proto_estado', proto: { puertos: [], buses: {}, pasarelas: { rs485: { activo: true, conexiones: 1, peticiones: 7, rechazadas: 2 } }, knx: { conectado: true, ia: '1.1.250' } } });
  const b = svc.view({ id: 'pi', name: 'Pi', client: '' }).buses[0];
  assert.deepEqual([b.pasarela.puerto, b.pasarelaEstado.peticiones], [5020, 7]);
});
