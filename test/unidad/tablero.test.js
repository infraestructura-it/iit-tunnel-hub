'use strict';
// Tablero de operación (api/src/kpi.js, v2.8): días locales, disponibilidad muestreada, fallas, alertas,
// Datacenter, telemetría destacada, actividad y visibilidad por cliente.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));
const KPI = require(path.join(SRC, 'kpi.js'));
const TM = require(path.join(SRC, 'telemetry.js'));

const TZ = 'America/Bogota';
const NOW = Math.floor(Date.UTC(2026, 11, 17, 20, 0, 0) / 1000); // 17 dic 2026, 15:00 en Bogotá
const H = 3600; const D = 86400;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpi-'));
  const store = DB.open(path.join(dir, 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Raspberry Norte', client: 'Ecotec', description: '', tokenHash: 'x' });
  store.createMachine({ id: 'srv', name: 'Servidor', client: 'Ecotec', description: '', tokenHash: 'y' });
  store.createMachine({ id: 'ajeno', name: 'Ajeno', client: 'Otro', description: '', tokenHash: 'z' });
  store.createMachine({ id: 'nuevo', name: 'Nunca conectado', client: 'Ecotec', description: '', tokenHash: 'w' });
  // se conectaron alguna vez (la nueva no: no cuenta para la disponibilidad)
  store.db.prepare("UPDATE machines SET last_login_at = ? WHERE id IN ('pi','srv','ajeno')").run(NOW - 30 * D);
  store.db.prepare("UPDATE machines SET state = 'offline', state_since = ? WHERE id = 'srv'").run(NOW - 2 * H);
  const online = new Set(['pi', 'ajeno']);
  const frps = { reachable: true, status: async () => ({ reachable: frps.reachable, clients: online }) };
  const live = new Map();
  const telemetry = { metrics: (id) => store.listTmMetrics(id).map((m) => TM.metricView(m, live.get(`${id}\n${m.key}`))) };
  let clock = NOW;
  const kpi = new KPI.KpiService({ store, frps, telemetry, timezone: TZ, clock: () => clock, log: { warn() {} } });
  return { store, kpi, frps, online, live, setClock: (t) => { clock = t; } };
}

const status = (online) => ({ reachable: true, clients: online });

test('días locales: medianoche de Bogotá y los últimos 7 días', () => {
  assert.equal(KPI.localDay(NOW, TZ), '2026-12-17');
  const start = KPI.dayStart(NOW, TZ);
  assert.equal(start, Math.floor(Date.UTC(2026, 11, 17, 5, 0, 0) / 1000)); // 00:00 en Bogotá = 05:00 UTC
  // a las 23:30 de Bogotá ya es el día siguiente en UTC, pero sigue siendo el 17
  assert.equal(KPI.localDay(start + 23 * H + 1800, TZ), '2026-12-17');
  const days = KPI.lastDays(NOW, TZ, 7);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']);
  assert.equal(days[5].to, days[6].from);
  assert.equal(days[6].from - days[5].from, D);
});

test('disponibilidad: cuenta habilitadas ya vistas, no muestrea si frps no responde', async () => {
  const { store, kpi, frps, online, setClock } = setup();
  setClock(NOW - D); // ayer: todas en línea
  online.add('srv');
  for (let i = 0; i < 4; i++) await kpi.sample(NOW - D + i * 60);
  online.delete('srv'); // hoy: srv caída la mitad del tiempo
  for (let i = 0; i < 2; i++) await kpi.sample(NOW - 120 + i * 60);
  online.add('srv');
  for (let i = 0; i < 2; i++) await kpi.sample(NOW - 600 + i * 60);
  online.delete('srv');
  frps.reachable = false;
  assert.equal(await kpi.sample(NOW), false);
  setClock(NOW);
  const b = kpi.board({ ids: null, status: status(online) });
  // hoy: pi 4/4, srv 2/4, ajeno 4/4 = 10/12; ayer 12/12
  assert.equal(b.equipos.disponibilidad.hoy, 83.3);
  assert.equal(b.equipos.disponibilidad.ayer, 100);
  assert.equal(b.equipos.disponibilidad.dias.length, 7);
  assert.equal(b.equipos.disponibilidad.dias[0].pct, null);
  assert.equal(b.equipos.enLinea, 2);
  assert.equal(b.equipos.habilitados, 4);
  // fuera: solo las que alguna vez se conectaron; la nueva nunca vista no cuenta como caída
  assert.deepEqual(b.equipos.fuera.map((m) => m.id), ['srv']);
  assert.equal(b.equipos.fuera[0].since, NOW - 2 * H);
  // la deshabilitada deja de muestrearse
  store.db.prepare("UPDATE machines SET enabled = 0 WHERE id = 'pi'").run();
  frps.reachable = true;
  await kpi.sample(NOW);
  const row = store.uptimeSince('2026-12-17').find((r) => r.machine_id === 'pi');
  assert.equal(row.total, 4);
});

test('fallas: abiertas, nuevas y resueltas por día, MTTR y por cliente', () => {
  const { store, kpi, online } = setup();
  const mk = (id, machineId, created, resolved = null, st = 'abierta') => {
    store.createIncident({ id, machineId, type: 'manual', title: id, status: st });
    store.db.prepare('UPDATE incidents SET created_at = ?, resolved_at = ?, status = ? WHERE id = ?').run(created, resolved, st, id);
  };
  mk('a1', 'pi', NOW - H);                                // abierta hoy
  mk('a2', 'srv', NOW - D - H, null, 'en_proceso');        // abierta ayer, en proceso
  mk('r1', 'pi', NOW - 3 * H, NOW - 2 * H, 'resuelta');    // resuelta hoy en 1 h
  mk('r2', 'srv', NOW - D - 4 * H, NOW - D - H, 'resuelta'); // resuelta ayer en 3 h
  mk('r3', 'pi', NOW - 10 * D, NOW - 10 * D + 6 * H, 'resuelta'); // semana anterior: 6 h
  mk('x1', 'ajeno', NOW - H);                              // de otro cliente
  const b = kpi.board({ ids: null, status: status(online) });
  assert.equal(b.fallas.abiertas, 3);
  assert.equal(b.fallas.enProceso, 1);
  assert.equal(b.fallas.nuevasHoy, 3);
  assert.equal(b.fallas.resueltasHoy, 1);
  assert.equal(b.fallas.resueltasAyer, 1);
  assert.equal(b.fallas.mttr.actual, 2 * H);  // (1 h + 3 h) / 2
  assert.equal(b.fallas.mttr.anterior, 6 * H);
  assert.deepEqual(b.fallas.dias.at(-1), { day: '2026-12-17', nuevas: 3, resueltas: 1 });
  assert.deepEqual(b.fallas.porCliente[0], { cliente: 'Ecotec', n: 2 });
  // un técnico de Ecotec no ve la falla del otro cliente
  const t = kpi.board({ ids: new Set(['pi', 'srv', 'nuevo']), status: status(online) });
  assert.equal(t.fallas.abiertas, 2);
  assert.deepEqual(t.fallas.porCliente, [{ cliente: 'Ecotec', n: 2 }]);
});

test('alertas: solo problemas, por tipo y día; las globales solo para quien ve todo', () => {
  const { kpi, online } = setup();
  kpi.record({ type: 'machine_offline', at: NOW - H, machine: { id: 'srv' } });
  kpi.record({ type: 'tm_alert', at: NOW - 2 * H, machine: { id: 'pi' } });
  kpi.record({ type: 'tm_alert', at: NOW - D, machine: { id: 'pi' } });
  kpi.record({ type: 'machine_online', at: NOW, machine: { id: 'srv' } }); // recuperación: no cuenta
  kpi.record({ type: 'server_down', at: NOW - 30 });                    // global
  kpi.record({ type: 'dc_alert', at: NOW - H, machine: { id: 'ajeno' } });
  const b = kpi.board({ ids: null, status: status(online) });
  assert.equal(b.alertas.hoy, 4);
  assert.equal(b.alertas.ayer, 1);
  assert.equal(b.alertas.semana, 5);
  assert.equal(b.alertas.porTipo[0].tipo, 'tm_alert');
  assert.equal(b.alertas.porTipo[0].n, 2);
  assert.equal(b.alertas.porTipo[0].etiqueta, 'Telemetría en crítico');
  const t = kpi.board({ ids: new Set(['pi', 'srv']), status: status(online) });
  assert.equal(t.alertas.semana, 3); // ni la global ni la del otro cliente
  assert.equal(t.alertas.porTipo.find((x) => x.tipo === 'dc_alert').n, 0);
});

test('Datacenter: estados (lectura vieja ⇒ sin datos) y peores primero', () => {
  const { store, kpi, online } = setup();
  const s = (id, st, ts, v) => {
    store.createDcSensor({ id, machineId: 'pi', key: id, kind: 'temperatura', name: id, unit: '°C' });
    store.updateDcSensor(id, { last_ts: ts, last_value: v, status: st });
  };
  const real = Date.now; Date.now = () => NOW * 1000; // updateDcSensor usa la hora real
  try {
    s('frio', 'crit', NOW - 60, 29); s('caliente', 'warn', NOW - 60, 31); s('sala', 'ok', NOW - 60, 22); s('viejo', 'ok', NOW - 3600, 20);
  } finally { Date.now = real; }
  const b = kpi.board({ ids: null, status: status(online) });
  assert.equal(b.datacenter.total, 4);
  assert.deepEqual([b.datacenter.crit, b.datacenter.warn, b.datacenter.ok, b.datacenter.sin_datos], [1, 1, 1, 1]);
  assert.deepEqual(b.datacenter.peores.map((x) => x.id), ['frio', 'caliente', 'viejo']);
  assert.equal(b.datacenter.peores[0].machine, 'Raspberry Norte');
});

test('telemetría: críticas, destacadas y ocultas para el cliente', () => {
  const { store, kpi, live, online } = setup();
  const t = Math.floor(Date.now() / 1000);
  store.createTmMetric({ machineId: 'pi', key: 'cpu', label: 'CPU', unit: '%', topic: 'iit/pi/agente', ts: t });
  store.createTmMetric({ machineId: 'pi', key: 'temperatura', label: 'Temperatura', unit: '°C', topic: 'iit/pi/agente', ts: t });
  store.createTmMetric({ machineId: 'pi', key: 'interna', label: 'Interna', unit: '', topic: 'iit/pi/x', ts: t });
  store.updateTmMetric('pi', 'cpu', { featured: 1, widget: 'medidor', gauge_min: 0, gauge_max: 100 });
  store.updateTmMetric('pi', 'temperatura', { status: 'crit', featured: 1 });
  store.updateTmMetric('pi', 'interna', { hidden: 1, featured: 1, status: 'warn' });
  for (const k of ['cpu', 'temperatura', 'interna']) live.set(`pi\n${k}`, { value: 50, ts: t });
  const b = kpi.board({ ids: null, status: status(online) });
  assert.equal(b.telemetria.criticas, 1);
  assert.equal(b.telemetria.avisos, 1);
  assert.equal(b.telemetria.destacadas.length, 3);
  const cpu = b.telemetria.destacadas.find((x) => x.key === 'cpu');
  assert.deepEqual([cpu.widget, cpu.gaugeMin, cpu.gaugeMax, cpu.machine, cpu.value], ['medidor', 0, 100, 'Raspberry Norte', 50]);
  const c = kpi.board({ ids: new Set(['pi']), staff: false, client: true, status: status(online) });
  assert.equal(c.telemetria.destacadas.length, 2); // la oculta no llega al cliente
  assert.equal(c.telemetria.avisos, 0);
  // el cliente no recibe actividad ni sesiones
  assert.equal(c.actividad, undefined);
  assert.equal(c.sesiones, undefined);
});

test('actividad y sesiones remotas para el personal, con visibilidad', () => {
  const { store, kpi, online } = setup();
  const real = Date.now;
  try {
    Date.now = () => (NOW - 8 * D) * 1000; store.event('pi', 'sesion_remota', 'vnc · semana anterior', 0);
    Date.now = () => (NOW - H) * 1000;
    store.event('pi', 'sesion_remota', 'vnc', 0);
    store.event('srv', 'sesion_remota', 'ssh', 0);
    store.event('ajeno', 'sesion_remota', 'rdp', 0);
    store.event('pi', 'falla_abierta', 'manual: prueba', 0);
    store.event('pi', 'servicio_activo', 'ruido que no va al feed', 0);
    store.event(null, 'servidor_caido', 'frps', 0);
  } finally { Date.now = real; }
  const b = kpi.board({ ids: null, status: status(online) });
  assert.equal(b.sesiones.semana, 3);
  assert.equal(b.sesiones.anterior, 1);
  assert.ok(b.actividad.some((e) => e.kind === 'servidor_caido'));
  assert.ok(!b.actividad.some((e) => e.kind === 'servicio_activo'));
  assert.equal(b.actividad.find((e) => e.kind === 'falla_abierta').machine, 'Raspberry Norte');
  const t = kpi.board({ ids: new Set(['pi', 'srv']), status: status(online) });
  assert.equal(t.sesiones.semana, 2);
  assert.ok(!t.actividad.some((e) => e.kind === 'servidor_caido' || e.machineId === 'ajeno'));
});

test('poda: borra disponibilidad y alertas de más de 90 días', async () => {
  const { store, kpi, online, setClock } = setup();
  store.addUptime('2026-01-01', 'pi', true);
  store.logAlert(NOW - 100 * D, 'pi', 'tm_alert');
  setClock(NOW);
  await kpi.sample(NOW);
  assert.equal(store.uptimeSince('2000-01-01').filter((r) => r.day === '2026-01-01').length, 0);
  assert.equal(store.alertsSince(0).length, 0);
  assert.ok(kpi.board({ ids: null, status: status(online) }));
});

test('métricas: forma de mostrar (widget) validada en la vista', () => {
  const v = TM.metricView({ key: 'x', label: '', unit: '%', widget: 'raro', gauge_min: null, gauge_max: 5, featured: 1, first_ts: 1 }, { value: 3, ts: 1 });
  assert.equal(v.widget, 'auto');
  assert.equal(v.gaugeMax, 5);
  assert.equal(v.featured, true);
  assert.deepEqual(TM.WIDGETS, ['auto', 'medidor', 'numero', 'grafica']);
});
