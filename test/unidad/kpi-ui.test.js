'use strict';
// Piezas del Tablero (api/public/kpi-ui.js): formato, variación, medidor, forma automática de las métricas.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const K = require(path.join(__dirname, '..', '..', 'api', 'public', 'kpi-ui.js'));

test('números y duraciones en español', () => {
  assert.equal(K.num(1284), '1.284');
  assert.equal(K.num(37.456), '37,46');
  assert.equal(K.num(null), '—');
  assert.equal(K.dur(45), '45 s');
  assert.equal(K.dur(600), '10 min');
  assert.equal(K.dur(9 * 86400 + 4 * 3600), '9,2 d');
  assert.deepEqual(K.durParts(7200), ['2', 'h']);
});

test('variación: dirección buena o mala, relativa, absoluta y en puntos', () => {
  assert.match(K.delta(589, 433), /kd good">▲ 36 % vs\. ayer/);
  assert.match(K.delta(9, 5, { better: 'down' }), /kd bad">▲ 80 %/);
  assert.match(K.delta(96.9, 99.2, { mode: 'pp' }), /kd bad">▼ 2,3 pts/);
  assert.match(K.delta(5, 5), /kd none">= /);
  assert.match(K.delta(3, 0, { better: 'down' }), /bad">▲ nuevo/);
  assert.match(K.delta(null, 4), /kd none">—/);
  assert.match(K.delta(5.1, 4.9, { mode: 'abs', unit: 'V', better: 'none', vs: 'en 6 h' }), /none">▲ 0,2 V en 6 h/);
});

test('forma automática de cada métrica', () => {
  assert.equal(K.widgetOf({ key: 'agente.cpu', unit: '%' }), 'medidor');
  assert.equal(K.widgetOf({ key: 'sala.temp', unit: '°C', warnHigh: 26 }), 'medidor');
  assert.equal(K.widgetOf({ key: 'agente.uptime', unit: 's' }), 'numero');
  assert.equal(K.widgetOf({ key: 'bajo_voltaje', unit: '', critHigh: 0.5 }), 'numero'); // bandera 0/1
  assert.equal(K.widgetOf({ key: 'contador.visitas', unit: '' }), 'grafica');
  assert.equal(K.widgetOf({ key: 'x', unit: '%', widget: 'grafica' }), 'grafica'); // lo elegido manda
  assert.equal(K.widgetOf({ key: 'x', unit: '', widget: 'auto', gaugeMin: 0, gaugeMax: 10 }), 'medidor');
});

test('rango del medidor', () => {
  assert.deepEqual(K.rangeOf({ unit: '%', value: 50 }), [0, 100]);
  assert.deepEqual(K.rangeOf({ unit: 'V', value: 5, gaugeMin: 4, gaugeMax: 6 }), [4, 6]);
  const [lo, hi] = K.rangeOf({ unit: '°C', value: 24, warnHigh: 26, critHigh: 28 });
  assert.equal(lo, 0); assert.ok(hi > 28 && hi < 40);
  const [vlo, vhi] = K.rangeOf({ unit: 'V', value: 5.08, warnLow: 4.9, critLow: 4.75 });
  assert.ok(vlo < 4.75 && vhi > 5.08);
  const [a, b] = K.rangeOf({ unit: '', value: 500 });
  assert.ok(a <= 0 && b > 500);
});

test('zonas de color por umbrales', () => {
  const z = K.zones(0, 100, { warnHigh: 80, critHigh: 95 });
  assert.deepEqual(z.map((x) => x[2]).sort(), ['crit', 'ok', 'warn']);
  assert.deepEqual(z.find((x) => x[2] === 'warn').slice(0, 2), [80, 95]);
  assert.deepEqual(K.zones(0, 100, {}), []);
});

test('medidor: SVG con valor, límites y aguja; sin dato no hay aguja', () => {
  const g = K.gauge({ value: 37.5, min: 0, max: 100, unit: '%', label: 'CPU' });
  assert.match(g, /^<svg class="kg"/);
  assert.match(g, /37,5<tspan class="kg-unit" dx="3">%<\/tspan>/);
  assert.match(g, /<line /);
  const n = K.gauge({ value: null, min: 0, max: 100, unit: '%' });
  assert.doesNotMatch(n, /<line /);
  assert.match(n, />—</);
  // los textos se escapan
  assert.doesNotMatch(K.gauge({ value: 1, label: '<b>x</b>', unit: '<i>' }), /<b>|<i>/);
});

test('tarjeta de métrica: bandera como SÍ/No, crítico marcado, texto escapado', () => {
  const t = K.metricTile({ key: 'bajo_voltaje', label: 'Bajo voltaje', unit: '', value: 1, status: 'crit' });
  assert.match(t, /kt-numero/);
  assert.match(t, />SÍ</);
  assert.match(t, /kpill crit/);
  const s = K.metricTile({ key: 'x', label: '<script>', unit: 'V', value: 5, status: 'ok', stale: true }, { prev: 4 });
  assert.doesNotMatch(s, /<script>/);
  assert.match(s, /sin datos/);
});

test('barras y líneas', () => {
  assert.match(K.bars([{ label: 'Equipo fuera', n: 4 }, { label: 'GPIO', n: 1 }]), /width:100\.0%/);
  assert.match(K.bars([]), /kempty/);
  const l = K.lines({ labels: ['lun', 'mar', 'mié'], series: [{ name: 'Nuevas', color: '#22d3ee', values: [1, null, 3] }] });
  assert.match(l, /<svg class="kl"/);
  assert.equal((l.match(/<circle cx=/g) || []).length, 2); // el día sin dato no se dibuja
  assert.match(K.lines({ labels: ['a'], series: [{ name: 'x', color: '#fff', values: [null] }] }), /kempty/);
});
