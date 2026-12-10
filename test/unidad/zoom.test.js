'use strict';
// Barra de rango con zoom (api/public/zoom.js): funciones puras. La interacción se prueba en el navegador.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Z = require(path.join(__dirname, '..', '..', 'api', 'public', 'zoom.js'));

test('filter deja solo los puntos del tramo (bordes incluidos)', () => {
  const pts = [[100, 1], [160, 2], [220, 3], [280, 4]];
  assert.deepEqual(Z.filter(pts, 160, 220), [[160, 2], [220, 3]]);
  assert.deepEqual(Z.filter(pts, 0, 50), []);
  assert.deepEqual(Z.filter(null, 0, 50), []);
  assert.deepEqual(Z.filter([null, [10, 1]], 0, 50), [[10, 1]]);
});

test('fmtSpan describe la duración en español', () => {
  assert.equal(Z.fmtSpan(300), '5 min');
  assert.equal(Z.fmtSpan(30), '1 min');
  assert.equal(Z.fmtSpan(5400), '1,5 h');
  assert.equal(Z.fmtSpan(6 * 3600), '6 h');
  assert.equal(Z.fmtSpan(7 * 86400), '7 días');
});
