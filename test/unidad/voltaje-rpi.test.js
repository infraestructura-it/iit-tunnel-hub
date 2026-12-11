'use strict';
// Voltaje de la Raspberry (v2.7): el cliente Python lee vcgencmd y el hub reconoce las métricas
// (nombre, unidad y umbrales de alarma al crearse). Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const DB = require(path.join(ROOT, 'api', 'src', 'db.js'));
const TM = require(path.join(ROOT, 'api', 'src', 'telemetry.js'));

// vcgencmd falso: una Pi 5 con la fuente débil (bajo voltaje ahora y desde el arranque, entrada 4,71 V)
function fakeVcgencmd(dir, { throttled = '0x50005', ext5v = '4.71012000V' } = {}) {
  const f = path.join(dir, 'vcgencmd');
  fs.writeFileSync(f, `#!/bin/sh
case "$1" in
  measure_volts) echo "volt=0.8563V" ;;
  get_throttled) echo "throttled=${throttled}" ;;
  pmic_read_adc) ${ext5v ? `echo " EXT5V_V volt(24)=${ext5v}"` : 'echo "error=2 error_msg=\\"Command not registered\\""; exit 2'} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
}

function runPy(dir) {
  const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('c', sys.argv[1])
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
print(json.dumps(c.rpi_power()))`;
  return JSON.parse(execFileSync('python3', ['-I', '-c', code, path.join(ROOT, 'api', 'public', 'clientes', 'iit-telemetria.py')],
    { env: { PATH: `${dir}:/usr/bin:/bin` } }).toString());
}

test('cliente Python: voltaje del núcleo, bajo voltaje y entrada de 5 V (Pi 5)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcg-'));
  fakeVcgencmd(dir);
  assert.deepEqual(runPy(dir), { voltaje_nucleo: 0.856, bajo_voltaje: 1, bajo_voltaje_hist: 1, voltaje_entrada: 4.71 });
});

test('cliente Python: Pi 3/4 sin medidor de entrada y sin vcgencmd', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcg-'));
  fakeVcgencmd(dir, { throttled: '0x0', ext5v: '' });
  assert.deepEqual(runPy(dir), { voltaje_nucleo: 0.856, bajo_voltaje: 0, bajo_voltaje_hist: 0 });
  const vacio = fs.mkdtempSync(path.join(os.tmpdir(), 'vcg-'));
  assert.deepEqual(runPy(vacio), {}); // un Linux que no es Raspberry: no envía nada de esto
});

test('hub: las métricas de alimentación llegan con nombre, unidad y umbrales', () => {
  const store = DB.open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iit-tm-')), 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Pi', client: '', clientId: null, description: '', tokenHash: 'x' });
  const alerts = [];
  const t = new TM.TelemetryService({ store, notify: (a) => alerts.push(a), log: { error() {} } });
  t.ingest('pi', 'iit/pi/datos', JSON.stringify({ voltaje_nucleo: 0.86, bajo_voltaje: 0, bajo_voltaje_hist: 1, voltaje_entrada: 5.08 }));
  const m = (k) => store.getTmMetric('pi', k);
  assert.deepEqual([m('voltaje_nucleo').label, m('voltaje_nucleo').unit], ['Voltaje del núcleo', 'V']);
  assert.equal(m('bajo_voltaje').unit, '');
  assert.equal(m('bajo_voltaje').crit_high, 0.5);
  assert.equal(m('bajo_voltaje_hist').status, 'warn');
  assert.deepEqual([m('voltaje_entrada').warn_low, m('voltaje_entrada').crit_low], [4.9, 4.75]);
  // la fuente se cae: bajo voltaje ahora ⇒ crítico y alerta
  t.ingest('pi', 'iit/pi/datos', JSON.stringify({ bajo_voltaje: 1, voltaje_entrada: 4.7 }));
  assert.equal(m('bajo_voltaje').status, 'crit');
  assert.equal(m('voltaje_entrada').status, 'crit');
  assert.ok(alerts.some((a) => a.type === 'tm_alert'));
  // una bandera cualquiera no se toma por voltios
  assert.equal(TM.guessUnit('alarma_puerta'), '');
  assert.equal(TM.guessUnit('voltaje_bateria'), 'V');
});
