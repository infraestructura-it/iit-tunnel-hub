'use strict';
// Pruebas del broker MQTT (api/src/mqtt.js) y de la telemetría (api/src/telemetry.js).
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const Q = require(path.join(SRC, 'mqtt.js'));
const TM = require(path.join(SRC, 'telemetry.js'));
const DB = require(path.join(SRC, 'db.js'));
const Mach = require(path.join(SRC, 'machines.js'));

// ---------- cliente MQTT de prueba ----------

function connectPacket({ user, pass, clientId = 'prueba', level = 4, name = 'MQTT', keepalive = 30, will } = {}) {
  let flags = 0x02;
  const parts = [Q.str(name), Buffer.from([level]), null, Q.u16(keepalive), Q.str(clientId)];
  if (will) { flags |= 0x04; parts.push(Q.str(will.topic), Q.str(will.payload)); }
  if (user !== undefined) { flags |= 0x80; parts.push(Q.str(user)); }
  if (pass !== undefined) { flags |= 0x40; parts.push(Q.str(pass)); }
  parts[2] = Buffer.from([flags]);
  return Q.packet(Q.T.CONNECT, 0, Buffer.concat(parts));
}

class TestClient {
  constructor(socket) {
    this.s = socket; this.buf = Buffer.alloc(0); this.queue = []; this.waiters = []; this.closed = false;
    socket.on('data', (c) => {
      this.buf = Buffer.concat([this.buf, c]);
      for (let p; (p = Q.readPacket(this.buf));) { this.buf = this.buf.subarray(p.size); this.#push(p); }
    });
    socket.on('close', () => { this.closed = true; this.#push(null); });
    socket.on('error', () => {});
  }
  #push(p) { const w = this.waiters.shift(); if (w) w(p); else this.queue.push(p); }
  next(ms = 2000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('sin respuesta del broker')), ms);
      this.waiters.push((p) => { clearTimeout(t); resolve(p); });
    });
  }
  send(b) { this.s.write(b); }
  publish(topic, payload, qos = 0, id = 1) { this.send(Q.packet(Q.T.PUBLISH, qos << 1, Buffer.concat([Q.str(topic), qos ? Q.u16(id) : Buffer.alloc(0), Buffer.from(payload)]))); }
  subscribe(filters, id = 7) { this.send(Q.packet(Q.T.SUBSCRIBE, 2, Buffer.concat([Q.u16(id), ...filters.flatMap((f) => [Q.str(f), Buffer.from([0])])]))); }
  end() { this.s.destroy(); }
}

const dial = (port) => new Promise((resolve, reject) => { const s = net.connect(port, '127.0.0.1', () => resolve(new TestClient(s))); s.on('error', reject); });

async function login(port, user, pass, extra) {
  const c = await dial(port);
  c.send(connectPacket({ user, pass, ...extra }));
  const p = await c.next();
  return { c, rc: p?.type === Q.T.CONNACK ? p.body[1] : null };
}

async function startBroker(opts = {}) {
  const got = [];
  const users = { 'pi-oficina': 'clave-pi', 'ups-sede': 'clave-ups' };
  const b = new Q.MqttBroker({
    authenticate: (u, p) => (users[u] && users[u] === p ? { user: u } : null),
    onPublish: (s, m) => got.push({ user: s.user, topic: m.topic, payload: m.payload.toString(), will: m.will }),
    log: { error() {} },
    ...opts,
  });
  const port = await b.listen({ port: 0 });
  return { b, port, got };
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

// ---------- códec ----------

test('longitud variable y lectura de paquetes', () => {
  for (const n of [0, 127, 128, 16383, 16384, 2097151, 2097152]) {
    const pkt = Q.packet(3, 0, Buffer.alloc(n));
    const r = Q.readPacket(pkt, 4 * 1024 * 1024);
    assert.equal(r.body.length, n);
    assert.equal(r.size, pkt.length);
  }
  assert.equal(Q.readPacket(Buffer.from([0x30])), null, 'paquete incompleto');
  assert.throws(() => Q.readPacket(Q.packet(3, 0, Buffer.alloc(300)), 100), /demasiado grande/);
});

test('filtros y topics', () => {
  assert.ok(Q.topicMatches('iit/pi/#', 'iit/pi/datos'));
  assert.ok(Q.topicMatches('iit/pi/+/temp', 'iit/pi/rack1/temp'));
  assert.ok(!Q.topicMatches('iit/pi/+/temp', 'iit/pi/rack1/hum'));
  assert.ok(!Q.topicMatches('iit/pi/datos', 'iit/pi/datos/x'));
  assert.ok(Q.validFilter('iit/pi/#') && Q.validFilter('iit/+/x') && !Q.validFilter('iit/pi#') && !Q.validFilter('iit/#/x'));
  assert.ok(Q.validTopic('iit/pi/x') && !Q.validTopic('iit/+/x') && !Q.validTopic(''));
  assert.ok(Q.allowedTopic('pi', 'iit/pi/temp') && !Q.allowedTopic('pi', 'iit/pi/') && !Q.allowedTopic('pi', 'iit/pi2/temp') && !Q.allowedTopic('pi', 'iit/otro/temp'));
});

// ---------- broker ----------

test('autenticación: usuario y clave del equipo', async () => {
  const { b, port } = await startBroker();
  try {
    assert.equal((await login(port, 'pi-oficina', 'clave-pi')).rc, Q.RC.OK);
    assert.equal((await login(port, 'pi-oficina', 'otra')).rc, Q.RC.BAD_AUTH);
    assert.equal((await login(port, 'nadie', 'x')).rc, Q.RC.BAD_AUTH);
    assert.equal((await login(port, undefined, undefined)).rc, Q.RC.NOT_AUTHORIZED, 'sin usuario no se entra');
    assert.equal((await login(port, 'pi-oficina', 'clave-pi', { level: 5 })).rc, Q.RC.BAD_PROTOCOL, 'MQTT 5 se rechaza con un código claro');
    assert.equal((await login(port, 'pi-oficina', 'clave-pi', { name: 'MQIsdp', level: 3 })).rc, Q.RC.OK, 'MQTT 3.1 se acepta');
  } finally { b.close(); }
});

test('publicar: QoS 0/1/2, ACL por equipo y entrega a otros suscriptores del mismo equipo', async () => {
  const { b, port, got } = await startBroker();
  try {
    const { c } = await login(port, 'pi-oficina', 'clave-pi');
    const { c: tablero } = await login(port, 'pi-oficina', 'clave-pi', { clientId: 'tablero' });
    tablero.subscribe(['iit/pi-oficina/#', 'iit/ups-sede/#']);
    const suback = await tablero.next();
    assert.equal(suback.type, Q.T.SUBACK);
    assert.deepEqual([...suback.body.subarray(2)], [0, 0x80], 'solo puede suscribirse a lo suyo');

    c.publish('iit/pi-oficina/temp', '24.5', 0);
    c.publish('iit/pi-oficina/hum', '60', 1, 11);
    const ack = await c.next();
    assert.equal(ack.type, Q.T.PUBACK);
    assert.equal(ack.body.readUInt16BE(0), 11);
    c.publish('iit/pi-oficina/co2', '410', 2, 12);
    assert.equal((await c.next()).type, Q.T.PUBREC);
    c.send(Q.packet(Q.T.PUBREL, 2, Q.u16(12)));
    assert.equal((await c.next()).type, Q.T.PUBCOMP);
    c.publish('iit/ups-sede/carga', '99', 1, 13); // de otro equipo: se confirma pero se descarta
    await c.next();
    await tick();

    assert.deepEqual(got.map((g) => g.topic), ['iit/pi-oficina/temp', 'iit/pi-oficina/hum', 'iit/pi-oficina/co2']);
    assert.equal(b.stats.denied >= 2, true);
    const fwd = await tablero.next();
    assert.equal(Q.parsePublish(fwd.flags, fwd.body).topic, 'iit/pi-oficina/temp', 'el otro cliente del mismo equipo lo recibe');
    c.end(); tablero.end();
  } finally { b.close(); }
});

test('mismo clientId reemplaza la conexión anterior; ping; desconexión limpia sin último deseo', async () => {
  const { b, port, got } = await startBroker();
  try {
    const { c: a } = await login(port, 'pi-oficina', 'clave-pi', { clientId: 'uno', will: { topic: 'iit/pi-oficina/estado', payload: 'offline' } });
    const { c: a2 } = await login(port, 'pi-oficina', 'clave-pi', { clientId: 'uno' });
    await tick();
    assert.ok(a.closed, 'la conexión vieja se cierra');
    assert.equal(got.length, 0, 'reemplazar no dispara el último deseo');
    a2.send(Q.packet(Q.T.PINGREQ, 0));
    assert.equal((await a2.next()).type, Q.T.PINGRESP);
    const { c: w } = await login(port, 'pi-oficina', 'clave-pi', { clientId: 'dos', will: { topic: 'iit/pi-oficina/estado', payload: 'offline' } });
    w.end(); // corte abrupto: sí se publica el último deseo
    await tick(100);
    assert.deepEqual(got.map((g) => [g.topic, g.payload, g.will]), [['iit/pi-oficina/estado', 'offline', true]]);
    a2.end();
  } finally { b.close(); }
});

test('límites: paquete grande, primer paquete distinto de CONNECT, conexiones por equipo y mensajes por segundo', async () => {
  const { b, port, got } = await startBroker({ maxPacket: 1024, maxConnPerUser: 2, maxMsgPerSecond: 5 });
  try {
    const raw = await dial(port);
    raw.publish('iit/pi-oficina/x', '1');
    await tick();
    assert.ok(raw.closed, 'sin CONNECT se cierra');

    const { c } = await login(port, 'pi-oficina', 'clave-pi', { clientId: 'a' });
    await login(port, 'pi-oficina', 'clave-pi', { clientId: 'b' });
    assert.equal((await login(port, 'pi-oficina', 'clave-pi', { clientId: 'c' })).rc, Q.RC.UNAVAILABLE);
    for (let i = 0; i < 20; i++) c.publish('iit/pi-oficina/x', String(i));
    await tick();
    assert.equal(got.length, 5, 'solo 5 por segundo');
    c.publish('iit/pi-oficina/x', 'x'.repeat(2000));
    await tick();
    assert.ok(c.closed, 'paquete mayor al máximo → se corta');
  } finally { b.close(); }
});

test('keepalive: sin actividad se corta a 1,5 × keepalive', async () => {
  const { b, port } = await startBroker();
  try {
    const { c } = await login(port, 'pi-oficina', 'clave-pi', { keepalive: 1 });
    await tick(1700);
    assert.ok(c.closed);
  } finally { b.close(); }
});

test('MQTT sobre TLS con el certificado del hub', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iit-mqtt-tls-'));
  const cert = path.join(dir, 'c.pem'); const key = path.join(dir, 'k.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=hub.prueba'], { stdio: 'ignore' });
  } catch { return; } // sin openssl no se puede probar TLS
  const { b, got } = await startBroker();
  try {
    const port = await b.listenTls({ port: 0, host: '127.0.0.1', cert, key });
    const s = await new Promise((resolve, reject) => { const x = tls.connect({ port, host: '127.0.0.1', ca: fs.readFileSync(cert), servername: 'hub.prueba' }, () => resolve(x)); x.on('error', reject); });
    const c = new TestClient(s);
    c.send(connectPacket({ user: 'pi-oficina', pass: 'clave-pi' }));
    assert.equal((await c.next()).body[1], 0);
    c.publish('iit/pi-oficina/temp', '21', 1, 5);
    assert.equal((await c.next()).type, Q.T.PUBACK);
    assert.equal(got[0].topic, 'iit/pi-oficina/temp');
    assert.equal(b.connected('pi-oficina')[0].transport, 'tls');
    c.end();
  } finally { b.close(); }
});

// ---------- telemetría ----------

test('parseo: JSON con varias métricas, un valor por topic, textos y prefijos', () => {
  const P = (t, p) => TM.parseMessage('pi', t, Buffer.from(p));
  assert.deepEqual(P('iit/pi/datos', '{"temp":24.5,"hum":"61","red":{"rx":120},"on":true,"modo":"auto","lista":[1,2]}'),
    [{ key: 'temp', value: 24.5 }, { key: 'hum', value: 61 }, { key: 'red.rx', value: 120 }, { key: 'on', value: 1 }]);
  assert.deepEqual(P('iit/pi/temp', '24.5'), [{ key: 'temp', value: 24.5 }]);
  assert.deepEqual(P('iit/pi/ups', '{"Carga %": 50}'), [{ key: 'ups.carga', value: 50 }]);
  assert.deepEqual(P('iit/pi/rack-1/telemetria', '{"temp": 30}'), [{ key: 'rack-1.temp', value: 30 }]);
  assert.deepEqual(P('iit/pi/puerta', 'ON'), [{ key: 'puerta', value: 1 }]);
  assert.deepEqual(P('iit/pi/datos', '24'), [], 'un número suelto en "datos" no tiene nombre');
  assert.deepEqual(P('iit/pi/estado', 'reiniciando'), []);
  assert.deepEqual(P('iit/pi/x', '[1,2,3]'), []);
});

test('unidades sugeridas por el nombre', () => {
  assert.deepEqual(['temperatura', 'hum', 'cpu', 'disco', 'voltaje', 'corriente', 'potencia', 'rssi', 'co2', 'uptime', 'load1'].map(TM.guessUnit),
    ['°C', '%', '%', '%', 'V', 'A', 'W', 'dBm', 'ppm', 's', '']);
});

function tmStore() {
  const store = DB.open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iit-tm-')), 'hub.db'));
  store.createMachine({ id: 'pi', name: 'Pi oficina', client: '', clientId: null, description: '', tokenHash: 'x' });
  return store;
}

test('ingesta: crea métricas, guarda el último valor y el historial por minuto', () => {
  const store = tmStore();
  const t = new TM.TelemetryService({ store, log: { error() {} } });
  const base = 1_800_000_000 - (1_800_000_000 % 60);
  t.ingest('pi', 'iit/pi/datos', '{"temp": 20, "hum": 50}', base + 1);
  t.ingest('pi', 'iit/pi/datos', '{"temp": 30}', base + 20);
  t.ingest('pi', 'iit/pi/datos', '{"temp": 25}', base + 61); // minuto siguiente: cierra el anterior
  assert.deepEqual(store.listTmMetrics('pi').map((m) => [m.key, m.unit]), [['temp', '°C'], ['hum', '%']]);
  const s = t.series('pi', 'temp', 3600, base + 120);
  assert.deepEqual(s.points, [[base, 25, 20, 30], [base + 60, 25, 25, 25]], 'incluye el minuto en curso');
  t.flush(true);
  assert.equal(store.getTmMetric('pi', 'temp').last_value, 25);
  assert.equal(store.tmSamples('pi', 'temp', 0, base + 999).length, 2);
  // Rangos largos se reducen en grupos de varios minutos
  assert.ok(t.series('pi', 'temp', 30 * 86400, base + 120).step > 60);
});

test('umbrales: alerta al entrar en crítico y al normalizarse', () => {
  const store = tmStore();
  const alerts = [];
  const t = new TM.TelemetryService({ store, notify: (a) => alerts.push(a), log: { error() {} } });
  t.ingest('pi', 'iit/pi/temp', '20');
  store.updateTmMetric('pi', 'temp', { warn_high: 28, crit_high: 35 });
  t.ingest('pi', 'iit/pi/temp', '30');
  assert.equal(store.getTmMetric('pi', 'temp').status, 'warn');
  t.ingest('pi', 'iit/pi/temp', '36');
  t.ingest('pi', 'iit/pi/temp', '37');
  t.ingest('pi', 'iit/pi/temp', '22');
  assert.deepEqual(alerts.map((a) => [a.type, a.value]), [['tm_alert', 36], ['tm_ok', 22]]);
  assert.equal(alerts[0].machine.name, 'Pi oficina');
});

test('límite de métricas por equipo y puente al Datacenter', () => {
  const store = tmStore();
  const t = new TM.TelemetryService({ store, log: { error() {} } });
  const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`m${i}`, i]));
  t.ingest('pi', 'iit/pi/datos', JSON.stringify(many));
  assert.equal(store.countTmMetrics('pi'), TM.MAX_METRICS);

  const store2 = tmStore();
  store2.db.prepare(`INSERT INTO dc_sensors (id, machine_id, key, kind, name, unit, created_at) VALUES ('s1', 'pi', 'temp-rack', 'temperatura', 'Temp rack', '°C', 1)`).run();
  const t2 = new TM.TelemetryService({ store: store2, log: { error() {} } });
  t2.ingest('pi', 'iit/pi/datos', '{"temp_rack": 27.5}');
  assert.equal(store2.getDcSensor('s1').last_value, 27.5, 'temp_rack alimenta el sensor temp-rack');
  t2.ingest('pi', 'iit/pi/datos', '{"temp_rack": 29}');
  assert.equal(store2.getDcSensor('s1').last_value, 27.5, 'al Datacenter va como máximo una lectura por minuto');
});

test('autenticación contra la base: clave por equipo, rotación y desactivación', () => {
  const store = tmStore();
  const t = new TM.TelemetryService({ store, log: { error() {} } });
  assert.equal(t.authenticate('pi', 'x'), null, 'sin telemetría activa no entra');
  const k1 = t.rotateSecret('pi');
  assert.deepEqual(t.authenticate('pi', k1), { user: 'pi' });
  assert.ok(!store.getTmDevice('pi').secret_hash.includes(k1), 'solo se guarda el hash');
  const k2 = t.rotateSecret('pi');
  assert.equal(t.authenticate('pi', k1), null, 'la clave vieja deja de servir');
  assert.deepEqual(t.authenticate('pi', k2), { user: 'pi' });
  t.disable('pi');
  assert.equal(t.authenticate('pi', k2), null);
  store.updateMachine('pi', { enabled: 0 });
  t.rotateSecret('pi');
  assert.equal(t.authenticate('pi', t.rotateSecret('pi')), null, 'máquina deshabilitada no entra');
  assert.equal(typeof Mach.hashToken, 'function');
});

test('accesos: el visitante MQTT va solo si la máquina tiene telemetría', () => {
  const m = { id: 'pi', name: 'Pi' };
  assert.ok(!Mach.accessToml(m, [], []).includes('iit-mqtt'));
  const t = Mach.accessToml(m, [], [], { secretKey: 'sk-1', bindPort: 1883 });
  assert.match(t, /name = "iit-mqtt"/);
  assert.match(t, /serverUser = "_hub"/);
  assert.match(t, /serverName = "mqtt"/);
  assert.match(t, /bindPort = 1883/);
});

test('instalador Linux: la telemetría solo va si se pide, con la clave y el puerto del túnel', () => {
  const { PLATFORMS } = require(path.join(SRC, 'installers.js'));
  const frps = { bindPort: 7000, publicAddr: 'tuneles.x', authToken: 'a', clientTransport: 'tcp', clientPort: 7000, subdomainHost: 'clientes.x' };
  const m = { id: 'pi', name: 'Pi' };
  const sin = PLATFORMS.linux.build(m, [], frps, 'tok-1', 'tuneles.x', '', { hubUrl: 'https://hub.x:8443' });
  assert.ok(!sin.includes('install_telemetry'));
  const con = PLATFORMS.linux.build(m, [], frps, 'tok-1', 'tuneles.x', '', { hubUrl: 'https://hub.x:8443', telemetry: { password: 'Clave_MQTT-1', port: 1883 } });
  assert.match(con, /install_telemetry; exit 0/);
  assert.match(con, /IIT_CLAVE='Clave_MQTT-1' python3 "\$TMPT" instalar --usuario "\$MACHINE_ID" --puerto 1883/);
  assert.match(con, /https:\/\/hub\.x:8443\/clientes\/iit-telemetria\.py/);
  assert.match(con, /iit-telemetria desinstalar/, 'al desinstalar la máquina también se quita la telemetría');
  assert.throws(() => PLATFORMS.linux.build(m, [], frps, 'tok-1', 'tuneles.x', '', { hubUrl: 'https://hub.x', telemetry: { password: "x'; rm -rf /", port: 1883 } }), /inesperados/);
  try {
    execFileSync('bash', ['-n'], { input: con });
  } catch (e) { assert.fail('el instalador con telemetría no es bash válido: ' + e.message); }
});
