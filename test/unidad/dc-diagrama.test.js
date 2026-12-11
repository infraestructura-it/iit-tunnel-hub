'use strict';
// Diagrama del Datacenter (api/src/dc-diagram.js): plantilla Tier I, vínculos, estado en vivo y validación.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));
const DDm = require(path.join(SRC, 'dc-diagram.js'));
const CT = require(path.join(SRC, 'control.js'));

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-'));
  const store = DB.open(path.join(dir, 'hub.db'));
  store.createMachine({ id: 'sede', name: 'Sede Norte', client: 'Ecotec', description: '', tokenHash: 'x' });
  store.createMachine({ id: 'otra', name: 'Otra', client: 'Ajeno', description: '', tokenHash: 'y' });
  const t = Math.floor(Date.now() / 1000);
  store.createDcSensor({ id: 's-frio', machineId: 'sede', key: 'frio', kind: 'temperatura', name: 'Pasillo frío', unit: '°C', warnHigh: 24, critHigh: 27 });
  store.updateDcSensor('s-frio', { last_ts: t, last_value: 28.2, status: 'crit' });
  store.createDcSensor({ id: 's-ups', machineId: 'sede', key: 'ups', kind: 'energia', name: 'Salida UPS', unit: 'V' });
  store.updateDcSensor('s-ups', { last_ts: t, last_value: 120, last_extra: JSON.stringify({ v: [120, 121, 119], i: [5, 6, 5] }), status: 'ok' });
  store.createDcSensor({ id: 's-viejo', machineId: 'sede', key: 'viejo', kind: 'humedad', name: 'Humedad', unit: '%' });
  store.updateDcSensor('s-viejo', { last_ts: t - 3600, last_value: 40, status: 'ok' });
  store.createDcSensor({ id: 's-ajeno', machineId: 'otra', key: 'x', kind: 'temperatura', name: 'Ajeno', unit: '°C' });
  store.createDcCamera({ id: 'c1', machineId: 'sede', name: 'Cámara pasillo', location: 'Entrada', snapshotUrl: 'http://10.0.0.5/s.jpg' });
  store.createTmMetric({ machineId: 'sede', key: 'ups.carga', label: 'Carga UPS', unit: '%', topic: 'iit/sede/ups', ts: t });
  const control = new CT.ControlService({ store, remote: { agentInfo: () => null, agentOnline: () => false }, notify() {} });
  control.savePin('sede', CT.normalizePin(27, { mode: 'entrada', name: 'Disparo FM-200', alert: 'en_1', onText: 'DISPARADO', offText: 'En guardia' }));
  const dd = new DDm.DcDiagram({ store, telemetry: { live: new Map([['sede\nups.carga', { value: 63.5, ts: t }]]) }, control });
  return { store, dd, control };
}

test('la plantilla Tier I trae todos los equipos pedidos', () => {
  const ids = DDm.ELEMENTS.map((e) => e.id);
  for (const id of ['acceso', 'aire', 'pdu_1', 'contraincendio', 'camara_1', 'tablero_entrada', 'ups', 'bypass', 'tablero_salida', 'temp_frio', 'temp_caliente']) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(DDm.worst(['ok', 'sin_datos', 'warn']), 'warn');
  assert.equal(DDm.worst(['info', 'ok', 'crit']), 'crit');
  assert.equal(DDm.worst([]), 'none');
});

test('vincular fuentes: estado en vivo, peor estado y texto por tipo', () => {
  const { dd } = setup();
  const yes = () => true;
  dd.save('sede', 'temp_frio', { links: [{ type: 'dc', ref: 's-frio' }] }, yes);
  dd.save('sede', 'ups', { label: 'UPS APC 10 kVA', links: [{ type: 'dc', ref: 's-ups' }, { type: 'tm', ref: 'ups.carga' }] }, yes);
  dd.save('sede', 'temp_ambiente', { links: [{ type: 'dc', ref: 's-viejo' }] }, yes);
  dd.save('sede', 'camara_1', { links: [{ type: 'cam', ref: 'c1' }] }, yes);
  dd.save('sede', 'contraincendio', { links: [{ type: 'gpio', ref: '27' }] }, yes);
  dd.save('sede', 'pdu_3', { hidden: true, links: [] }, yes);
  const v = dd.view('sede');
  const el = (id) => v.elements.find((e) => e.id === id);
  assert.equal(el('temp_frio').status, 'crit');
  assert.equal(el('temp_frio').links[0].text, '28,2 °C');
  assert.equal(el('ups').label, 'UPS APC 10 kVA');
  assert.equal(el('ups').status, 'ok');
  assert.equal(el('ups').links[0].text, '120/121/119 V · 16 A');
  assert.equal(el('ups').links[1].text, '63,5 %');
  assert.equal(el('temp_ambiente').status, 'sin_datos'); // lectura de hace una hora
  assert.equal(el('camara_1').status, 'info');
  assert.equal(el('camara_1').links[0].camera.snapshot, true);
  assert.equal(el('contraincendio').status, 'sin_datos'); // el agente no está conectado
  assert.equal(el('pdu_3').hidden, true);
  assert.equal(el('aire').status, 'none');
  assert.deepEqual(v.summary, { crit: 1, warn: 0, sinDatos: 2, ok: 1, sinVincular: 10 }); // 16 equipos − 1 oculto − 5 vinculados
});

test('GPIO en alarma pinta el equipo en crítico', () => {
  const { dd, control } = setup();
  dd.save('sede', 'contraincendio', { links: [{ type: 'gpio', ref: '27' }] }, () => true);
  control.remote.agentInfo = () => ({ online: true, version: '1.4.1', caps: ['gpio'] });
  control.onAgentMessage('sede', { type: 'gpio_estado', gpio: { pines: { 27: { v: 1 } } } });
  const el = dd.view('sede').elements.find((e) => e.id === 'contraincendio');
  assert.equal(el.status, 'crit');
  assert.equal(el.links[0].text, 'DISPARADO');
});

test('validación: elemento, tipo, existencia, visibilidad y límite de fuentes', () => {
  const { dd } = setup();
  const yes = () => true;
  assert.throws(() => dd.save('sede', 'foo', {}, yes), (e) => e.status === 404);
  assert.throws(() => dd.save('sede', 'ups', { links: [{ type: 'ssh', ref: 'x' }] }, yes), /tipo inválido/);
  assert.throws(() => dd.save('sede', 'ups', { links: [{ type: 'dc', ref: 'no-existe' }] }, yes), /no existe/);
  // un sensor de otra máquina no vale si se indica como de la sede
  assert.throws(() => dd.save('sede', 'ups', { links: [{ type: 'dc', ref: 's-ajeno' }] }, yes), /no existe/);
  // ni la máquina ajena si el usuario no la ve
  assert.throws(() => dd.save('sede', 'ups', { links: [{ type: 'dc', machineId: 'otra', ref: 's-ajeno' }] }, (id) => id === 'sede'), (e) => e.status === 404);
  assert.throws(() => dd.save('sede', 'ups', { links: Array(5).fill({ type: 'cam', ref: 'c1' }) }, yes), /máximo 4/);
  assert.throws(() => dd.save('sede', 'ups', { label: '<b>x</b>', links: [] }, yes), /nombre/);
  // la vista oculta las fuentes de máquinas que el usuario no ve
  dd.save('sede', 'ups', { links: [{ type: 'dc', machineId: 'otra', ref: 's-ajeno' }] }, yes);
  assert.equal(dd.view('sede', { canSee: (id) => id === 'sede' }).elements.find((e) => e.id === 'ups').links.length, 0);
});

test('fuentes ofrecidas: sensores, cámaras, métricas y GPIO de las máquinas dadas', () => {
  const { dd, store } = setup();
  const src = dd.sources([store.getMachine('sede')]);
  assert.deepEqual([...new Set(src.map((s) => s.type))].sort(), ['cam', 'dc', 'gpio', 'tm']);
  assert.ok(!src.some((s) => s.ref === 's-ajeno'));
});
