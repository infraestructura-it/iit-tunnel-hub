'use strict';
// Telemetría reportada por el agente del equipo (v2.2): config que manda el hub, filtro por capacidad,
// límite de frecuencia y clave de las métricas ("iit/<id>/agente" ⇒ cpu, memoria…).
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const { RemoteService } = require(path.join(SRC, 'remote.js'));
const TM = require(path.join(SRC, 'telemetry.js'));

function fakeWs() {
  const ws = new EventEmitter();
  ws.sent = [];
  ws.send = (x) => ws.sent.push(JSON.parse(x));
  ws.close = () => ws.emit('close');
  return ws;
}

function service(interval = 30) {
  const r = new RemoteService({ store: {}, config: {}, frps: null, hub: null, log: { error() {}, info() {} } });
  r.telemetryInterval = () => interval;
  r.got = [];
  r.onTelemetry = (id, datos) => r.got.push([id, datos]);
  return r;
}

const hola = (ws, cap) => ws.emit('message', JSON.stringify({ type: 'hola', os: 'windows', cap, version: '1.2.0' }), false);
const tm = (ws, datos) => ws.emit('message', JSON.stringify({ type: 'telemetria', datos }), false);

test('al saludar, el agente con capacidad telemetria recibe el intervalo', () => {
  const r = service(30);
  const ws = fakeWs();
  r.attachAgent(ws, 'pc1');
  hola(ws, ['telemetria', 'pantalla']);
  assert.deepEqual(ws.sent, [{ type: 'config', intervalo: 30 }]);
  assert.equal(r.agentCanTelemetry('pc1'), true);
});

test('un agente viejo (sin la capacidad) no recibe config ni se aceptan sus lecturas', () => {
  const r = service(30);
  const ws = fakeWs();
  r.attachAgent(ws, 'pc1');
  hola(ws, ['pantalla']);
  tm(ws, { cpu: 10 });
  assert.equal(ws.sent.length, 0);
  assert.equal(r.got.length, 0);
  assert.equal(r.sendAgentConfig('pc1'), false);
});

test('lecturas válidas llegan al hub, con un límite de frecuencia por agente', () => {
  const r = service(30);
  const ws = fakeWs();
  r.attachAgent(ws, 'pc1');
  hola(ws, ['telemetria']);
  tm(ws, { cpu: 12.5, memoria: 40 });
  tm(ws, { cpu: 99 }); // demasiado seguido: se descarta
  tm(ws, [1, 2]);
  assert.deepEqual(r.got, [['pc1', { cpu: 12.5, memoria: 40 }]]);
});

test('telemetría desactivada ⇒ intervalo 0 (el agente deja de reportar)', () => {
  const r = service(0);
  const ws = fakeWs();
  r.attachAgent(ws, 'pc1');
  hola(ws, ['telemetria']);
  assert.deepEqual(ws.sent, [{ type: 'config', intervalo: 0 }]);
});

test('el topic del agente no agrega prefijo a las métricas', () => {
  const out = TM.parseMessage('pc1', 'iit/pc1/agente', JSON.stringify({ cpu: 5, memoria: 30, disco: 70, uptime: 1000 }));
  const keys = out.map((x) => x.key).sort();
  assert.deepEqual(keys, ['cpu', 'disco', 'memoria', 'uptime']);
});
