'use strict';
// Protocolos (v2.10): RS485 / Modbus RTU, Modbus TCP y Telnet desde la Raspberry de cada sede, a través
// del agente iit-agente ≥ 1.7 (capacidad "protocolos").
//
// El hub guarda los buses serie, los equipos Modbus (con sus registros) y las consultas Telnet, y se los
// manda al agente ("proto_config") al conectarse y en cada cambio. El agente sondea y devuelve
// "proto_lecturas" (que entran a Telemetría como iit/<id>/modbus y iit/<id>/telnet) y "proto_estado".
// Escribir, leer un rango (explorador) y las terminales (Telnet / serie en el navegador) son peticiones al
// agente. Telnet y Modbus TCP solo hacia la red local de la sede (lo verifica el agente al resolver).

const crypto = require('node:crypto');

class HttpErr extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new HttpErr(400, m);
const now = () => Math.floor(Date.now() / 1000);

const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800];
const FORMATS = ['u16', 'i16', 'u32', 'i32', 'f32', 'bit'];
const FUNCS = { 1: 'Bobina (1)', 2: 'Entrada discreta (2)', 3: 'Registro holding (3)', 4: 'Registro de entrada (4)' };
const PORT_RE = /^\/dev\/(tty(USB|ACM|AMA|S|XRUSB|CH343USB)\d{1,3}|serial[01]|serial\/by-(id|path)\/[A-Za-z0-9_.:+-]{1,150}|pts\/\d{1,4})$/;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/;
const KEY_RE = /^[a-z0-9_]{1,24}$/;
const MAX_BUSES = 4;
const MAX_DEVICES = 32;
const MAX_REGS = 32;
const MAX_QUERIES = 16;
const FAIL_GRACE = 120; // s con error antes de avisar

// Perfiles listos: registros de equipos comunes (se pueden editar después de crear el equipo)
const f32 = (clave, nombre, dir, unidad, funcion = 4) => ({ clave, nombre, funcion, dir, formato: 'f32', orden: 'abcd', escala: 1, offset: 0, unidad, escribible: false });
const PROFILES = {
  'eastron-sdm120': {
    nombre: 'Eastron SDM120 / SDM230 (medidor monofásico)', serie: { baudios: 2400, paridad: 'N', datos: 8, parada: 1 }, unidad: 1,
    registros: [f32('voltaje', 'Voltaje', 0x0000, 'V'), f32('corriente', 'Corriente', 0x0006, 'A'), f32('potencia', 'Potencia activa', 0x000c, 'W'),
      f32('fp', 'Factor de potencia', 0x001e, ''), f32('frecuencia', 'Frecuencia', 0x0046, 'Hz'), f32('energia', 'Energía importada', 0x0156, 'kWh')],
  },
  'eastron-sdm630': {
    nombre: 'Eastron SDM630 / SDM72 (medidor trifásico)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1,
    registros: [f32('v_l1', 'Voltaje L1', 0x0000, 'V'), f32('v_l2', 'Voltaje L2', 0x0002, 'V'), f32('v_l3', 'Voltaje L3', 0x0004, 'V'),
      f32('i_l1', 'Corriente L1', 0x0006, 'A'), f32('i_l2', 'Corriente L2', 0x0008, 'A'), f32('i_l3', 'Corriente L3', 0x000a, 'A'),
      f32('potencia', 'Potencia total', 0x0034, 'W'), f32('frecuencia', 'Frecuencia', 0x0046, 'Hz'), f32('energia', 'Energía importada', 0x0156, 'kWh')],
  },
  'xy-md02': {
    nombre: 'Sensor XY-MD02 / SHT20 (temperatura y humedad)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1,
    registros: [
      { clave: 'temperatura', nombre: 'Temperatura', funcion: 4, dir: 1, formato: 'i16', orden: 'abcd', escala: 0.1, offset: 0, unidad: '°C', escribible: false },
      { clave: 'humedad', nombre: 'Humedad', funcion: 4, dir: 2, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: '%', escribible: false },
    ],
  },
  generico: { nombre: 'Genérico (UPS, PLC, variador u otro: registros del manual del fabricante)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1, registros: [] },
};

function slug(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'equipo';
}
const text = (v, field, max, { required = false } = {}) => {
  const s = String(v ?? '').trim();
  if (required && !s) throw bad(`${field} es obligatorio`);
  if (s.length > max) throw bad(`${field}: máximo ${max} caracteres`);
  if (/[\u0000-\u001f<>]/.test(s)) throw bad(`${field}: caracteres no permitidos`);
  return s;
};
const intIn = (v, field, min, max, def) => {
  if (v === undefined || v === null || v === '') { if (def === undefined) throw bad(`${field} es obligatorio`); return def; }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} debe ser un entero entre ${min} y ${max}`);
  return n;
};
const numOr = (v, field, def) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n)) throw bad(`${field} debe ser un número`);
  return n;
};
/** IPv4 de la red local: privada, enlace local, CGNAT/ZeroTier o el propio equipo. */
function isLocalIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
// Destinos Telnet / Modbus TCP: solo la red local de la sede (el agente lo vuelve a verificar al resolver nombres)
const host = (v, field = 'host') => {
  const s = String(v ?? '').trim();
  if (!HOST_RE.test(s)) throw bad(`${field}: dirección IP o nombre inválido`);
  if (isLocalIPv4(s) === false) throw bad(`${field}: ${s} no es una dirección de la red local de la sede`);
  return s;
};

function normalizeBus(id, b = {}) {
  const bid = String(id || slug(b.nombre || b.name || b.puerto)).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(bid)) throw bad('id de bus inválido');
  const port = String(b.puerto ?? '').trim();
  if (!PORT_RE.test(port)) throw bad('puerto: use /dev/ttyUSB0, /dev/ttyACM0, /dev/ttyAMA0, /dev/serial0 o /dev/serial/by-id/…');
  const baud = Number(b.baudios ?? 9600);
  if (!BAUDS.includes(baud)) throw bad(`baudios debe ser uno de: ${BAUDS.join(', ')}`);
  const parity = String(b.paridad ?? 'N').toUpperCase();
  if (!['N', 'E', 'O'].includes(parity)) throw bad('paridad: N, E u O');
  return {
    id: bid, name: text(b.nombre ?? b.name ?? port.split('/').pop(), 'nombre', 40, { required: true }), port, baud, parity,
    data_bits: intIn(b.datos, 'bits de datos', 7, 8, 8), stop_bits: intIn(b.parada, 'bits de parada', 1, 2, 1),
  };
}

function normalizeRegister(r = {}, i = 0) {
  const where = `registro ${i + 1}`;
  const clave = String(r.clave ?? '').trim().toLowerCase();
  if (!KEY_RE.test(clave)) throw bad(`${where}: clave de 1 a 24 letras minúsculas, números o _`);
  const funcion = intIn(r.funcion, `${where}: función`, 1, 4, 3);
  let formato = String(r.formato ?? (funcion <= 2 ? 'bit' : 'u16'));
  if (funcion <= 2) formato = 'bit';
  else if (!FORMATS.includes(formato) || formato === 'bit') throw bad(`${where}: formato u16, i16, u32, i32 o f32`);
  const orden = String(r.orden ?? 'abcd');
  if (!['abcd', 'cdab'].includes(orden)) throw bad(`${where}: orden abcd o cdab`);
  const escala = numOr(r.escala, `${where}: escala`, 1);
  if (escala === 0) throw bad(`${where}: la escala no puede ser 0`);
  const escribible = !!r.escribible;
  if (escribible && funcion !== 1 && funcion !== 3) throw bad(`${where}: solo bobinas (1) y registros holding (3) se pueden escribir`);
  return {
    clave, nombre: text(r.nombre || clave, `${where}: nombre`, 40), funcion, dir: intIn(r.dir, `${where}: dirección`, 0, 65535),
    formato, orden, escala, offset: numOr(r.offset, `${where}: offset`, 0), unidad: text(r.unidad, `${where}: unidad`, 10), escribible,
  };
}

/** Valida un equipo Modbus. `buses` = ids de buses de la máquina. */
function normalizeDevice(d = {}, buses = []) {
  const transport = d.transporte === 'tcp' ? 'tcp' : 'rtu';
  const out = {
    name: text(d.nombre ?? d.name, 'nombre', 40, { required: true }), transport,
    bus_id: null, host: null, tcp_port: null,
    unit: intIn(d.unidad, 'unidad (esclavo)', transport === 'rtu' ? 1 : 0, 247, 1),
    interval: intIn(d.intervalo, 'intervalo', 2, 3600, 10), timeout_ms: intIn(d.timeout, 'tiempo de espera', 100, 10000, 1000),
    profile: Object.hasOwn(PROFILES, d.perfil) ? d.perfil : 'generico', enabled: d.activo === false ? 0 : 1,
  };
  if (transport === 'rtu') {
    const b = String(d.bus ?? '');
    if (!buses.includes(b)) throw bad('elija un bus RS485 del equipo');
    out.bus_id = b;
  } else {
    out.host = host(d.host);
    out.tcp_port = intIn(d.puertoTcp, 'puerto TCP', 1, 65535, 502);
  }
  const regs = Array.isArray(d.registros) ? d.registros : [];
  if (regs.length > MAX_REGS) throw bad(`máximo ${MAX_REGS} registros por equipo`);
  out.registers = regs.map((r, i) => normalizeRegister(r, i));
  const seen = new Set();
  for (const r of out.registers) { if (seen.has(r.clave)) throw bad(`clave repetida: ${r.clave}`); seen.add(r.clave); }
  return out;
}

/** Valida una consulta Telnet automática. La clave: '' o ausente conserva, null la quita. */
function normalizeQuery(q = {}, prev = null) {
  const out = {
    name: text(q.nombre ?? q.name, 'nombre', 40, { required: true }), host: host(q.host),
    port: intIn(q.puerto, 'puerto', 1, 65535, 23), username: text(q.usuario, 'usuario', 64),
    interval: intIn(q.intervalo, 'intervalo', 30, 3600, 300), enabled: q.activo === false ? 0 : 1,
  };
  if (q.clave === null) out.secret = '';
  else if (q.clave === undefined || q.clave === '') out.secret = prev?.secret || '';
  else {
    const s = String(q.clave);
    if (s.length > 64 || /[\u0000-\u001f]/.test(s)) throw bad('clave: máximo 64 caracteres, sin caracteres de control');
    out.secret = s;
  }
  const cmds = (Array.isArray(q.comandos) ? q.comandos : String(q.comandos ?? '').split('\n')).map((c) => String(c).replace(/\r/g, '').trimEnd()).filter((c) => c.trim());
  if (!cmds.length || cmds.length > 10) throw bad('entre 1 y 10 comandos');
  for (const c of cmds) if (c.length > 200 || /[\u0000-\u001f]/.test(c)) throw bad('comando: máximo 200 caracteres, sin caracteres de control');
  out.commands = cmds;
  const pats = Array.isArray(q.patrones) ? q.patrones : [];
  if (!pats.length || pats.length > 16) throw bad('entre 1 y 16 patrones');
  const seen = new Set();
  out.patterns = pats.map((p, i) => {
    const clave = String(p.clave ?? '').trim().toLowerCase();
    if (!KEY_RE.test(clave)) throw bad(`patrón ${i + 1}: clave de 1 a 24 letras minúsculas, números o _`);
    if (seen.has(clave)) throw bad(`clave repetida: ${clave}`);
    seen.add(clave);
    const regex = String(p.regex ?? '');
    if (!regex || regex.length > 200) throw bad(`patrón ${i + 1}: expresión de 1 a 200 caracteres`);
    let re;
    try { re = new RegExp(regex); } catch { throw bad(`patrón ${i + 1}: expresión regular inválida`); }
    if (new RegExp(`${re.source}|`).exec('').length < 2) throw bad(`patrón ${i + 1}: la expresión debe tener un grupo ( ) con el número`);
    // RE2 (Go) no admite referencias hacia atrás ni lookaround
    if (/\\[1-9]|\(\?[=!<]/.test(regex)) throw bad(`patrón ${i + 1}: no se admiten referencias (\\1) ni lookaround (?= ?! ?<)`);
    const escala = numOr(p.escala, `patrón ${i + 1}: escala`, 1);
    if (escala === 0) throw bad(`patrón ${i + 1}: la escala no puede ser 0`);
    return { clave, nombre: text(p.nombre || clave, `patrón ${i + 1}: nombre`, 40), regex, escala, unidad: text(p.unidad, `patrón ${i + 1}: unidad`, 10) };
  });
  return out;
}

class ProtocolosService {
  constructor({ store, remote, telemetry = null, notify = () => {}, log = console }) {
    Object.assign(this, { store, db: store.db, remote, telemetry, notify, log });
    this.live = new Map();      // máquina → { at, puertos, buses, terminales }
    this.readings = new Map();  // `${máquina}\n${tipo}\n${id}` → { ts, datos, error, aviso }
    this.fails = new Map();     // misma clave → { since, notified }
    this.labeled = new Set();
    this.tickets = new Map();   // terminales: ticket → { machineId, actor, open, exp }
    this.sessions = new Map();  // sesión → { ws, machineId, actor, start, label }
    this.stats = { lecturas: 0, escrituras: 0, terminales: 0 };
    this.#schema();
  }

  #schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proto_buses (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        id TEXT NOT NULL, name TEXT NOT NULL, port TEXT NOT NULL,
        baud INTEGER NOT NULL, parity TEXT NOT NULL, data_bits INTEGER NOT NULL, stop_bits INTEGER NOT NULL,
        PRIMARY KEY (machine_id, id)
      );
      CREATE TABLE IF NOT EXISTS proto_devices (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        id TEXT NOT NULL, name TEXT NOT NULL, transport TEXT NOT NULL,   -- rtu | tcp
        bus_id TEXT, host TEXT, tcp_port INTEGER, unit INTEGER NOT NULL,
        interval INTEGER NOT NULL, timeout_ms INTEGER NOT NULL, profile TEXT NOT NULL DEFAULT 'generico',
        enabled INTEGER NOT NULL DEFAULT 1, registers TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, id)
      );
      CREATE TABLE IF NOT EXISTS proto_queries (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        id TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
        username TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL DEFAULT '',   -- la clave nunca sale en la API
        commands TEXT NOT NULL, patterns TEXT NOT NULL, interval INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, id)
      );
    `);
  }

  // ---------- datos ----------

  buses(m) { return this.db.prepare('SELECT * FROM proto_buses WHERE machine_id = ? ORDER BY id').all(m); }
  bus(m, id) { return this.db.prepare('SELECT * FROM proto_buses WHERE machine_id = ? AND id = ?').get(m, String(id)) || null; }
  devices(m) { return this.db.prepare('SELECT * FROM proto_devices WHERE machine_id = ? ORDER BY created_at, id').all(m).map((d) => ({ ...d, registers: JSON.parse(d.registers) })); }
  device(m, id) { const d = this.db.prepare('SELECT * FROM proto_devices WHERE machine_id = ? AND id = ?').get(m, String(id)); return d ? { ...d, registers: JSON.parse(d.registers) } : null; }
  queries(m) { return this.db.prepare('SELECT * FROM proto_queries WHERE machine_id = ? ORDER BY created_at, id').all(m).map((q) => ({ ...q, commands: JSON.parse(q.commands), patterns: JSON.parse(q.patterns) })); }
  query(m, id) { const q = this.db.prepare('SELECT * FROM proto_queries WHERE machine_id = ? AND id = ?').get(m, String(id)); return q ? { ...q, commands: JSON.parse(q.commands), patterns: JSON.parse(q.patterns) } : null; }
  counts() {
    const out = new Map();
    const add = (sql, k) => { for (const r of this.db.prepare(sql).all()) { const o = out.get(r.machine_id) || { buses: 0, devices: 0, queries: 0 }; o[k] = r.n; out.set(r.machine_id, o); } };
    add('SELECT machine_id, COUNT(*) n FROM proto_buses GROUP BY machine_id', 'buses');
    add('SELECT machine_id, COUNT(*) n FROM proto_devices GROUP BY machine_id', 'devices');
    add('SELECT machine_id, COUNT(*) n FROM proto_queries GROUP BY machine_id', 'queries');
    return out;
  }

  saveBus(m, b) {
    const prev = this.bus(m, b.id);
    if (!prev && this.buses(m).length >= MAX_BUSES) throw bad(`máximo ${MAX_BUSES} buses por equipo`);
    if (this.buses(m).some((x) => x.port === b.port && x.id !== b.id)) throw bad('ese puerto ya está en otro bus');
    this.db.prepare(`INSERT INTO proto_buses (machine_id, id, name, port, baud, parity, data_bits, stop_bits) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, id) DO UPDATE SET name = excluded.name, port = excluded.port, baud = excluded.baud, parity = excluded.parity,
      data_bits = excluded.data_bits, stop_bits = excluded.stop_bits`).run(m, b.id, b.name, b.port, b.baud, b.parity, b.data_bits, b.stop_bits);
    return this.bus(m, b.id);
  }

  deleteBus(m, id) {
    const b = this.bus(m, id);
    if (!b) throw new HttpErr(404, 'el bus no existe');
    const used = this.devices(m).filter((d) => d.bus_id === b.id);
    if (used.length) throw new HttpErr(409, `el bus lo usan: ${used.map((d) => d.name).join(', ')}`);
    this.db.prepare('DELETE FROM proto_buses WHERE machine_id = ? AND id = ?').run(m, b.id);
    return b;
  }

  saveDevice(m, id, d) {
    const prev = id ? this.device(m, id) : null;
    if (id && !prev) throw new HttpErr(404, 'el equipo no existe');
    let did = prev?.id;
    if (!did) {
      if (this.devices(m).length >= MAX_DEVICES) throw bad(`máximo ${MAX_DEVICES} equipos Modbus por Raspberry`);
      const base = slug(d.name);
      did = base;
      for (let i = 2; this.device(m, did) || this.query(m, did); i++) did = `${base.slice(0, 20)}-${i}`;
    }
    this.db.prepare(`INSERT INTO proto_devices (machine_id, id, name, transport, bus_id, host, tcp_port, unit, interval, timeout_ms, profile, enabled, registers, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, id) DO UPDATE SET name = excluded.name, transport = excluded.transport, bus_id = excluded.bus_id, host = excluded.host,
      tcp_port = excluded.tcp_port, unit = excluded.unit, interval = excluded.interval, timeout_ms = excluded.timeout_ms, profile = excluded.profile,
      enabled = excluded.enabled, registers = excluded.registers`)
      .run(m, did, d.name, d.transport, d.bus_id, d.host, d.tcp_port, d.unit, d.interval, d.timeout_ms, d.profile, d.enabled, JSON.stringify(d.registers), prev?.created_at || now());
    this.#relabel(m, 'modbus', did);
    return this.device(m, did);
  }

  deleteDevice(m, id) {
    const d = this.device(m, id);
    if (!d) throw new HttpErr(404, 'el equipo no existe');
    this.db.prepare('DELETE FROM proto_devices WHERE machine_id = ? AND id = ?').run(m, d.id);
    this.readings.delete(`${m}\nmodbus\n${d.id}`);
    this.fails.delete(`${m}\nmodbus\n${d.id}`);
    return d;
  }

  saveQuery(m, id, q) {
    const prev = id ? this.query(m, id) : null;
    if (id && !prev) throw new HttpErr(404, 'la consulta no existe');
    let qid = prev?.id;
    if (!qid) {
      if (this.queries(m).length >= MAX_QUERIES) throw bad(`máximo ${MAX_QUERIES} consultas Telnet por Raspberry`);
      const base = slug(q.name);
      qid = base;
      for (let i = 2; this.query(m, qid) || this.device(m, qid); i++) qid = `${base.slice(0, 20)}-${i}`;
    }
    this.db.prepare(`INSERT INTO proto_queries (machine_id, id, name, host, port, username, secret, commands, patterns, interval, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, id) DO UPDATE SET name = excluded.name, host = excluded.host, port = excluded.port, username = excluded.username,
      secret = excluded.secret, commands = excluded.commands, patterns = excluded.patterns, interval = excluded.interval, enabled = excluded.enabled`)
      .run(m, qid, q.name, q.host, q.port, q.username, q.secret, JSON.stringify(q.commands), JSON.stringify(q.patterns), q.interval, q.enabled, prev?.created_at || now());
    this.#relabel(m, 'telnet', qid);
    return this.query(m, qid);
  }

  deleteQuery(m, id) {
    const q = this.query(m, id);
    if (!q) throw new HttpErr(404, 'la consulta no existe');
    this.db.prepare('DELETE FROM proto_queries WHERE machine_id = ? AND id = ?').run(m, q.id);
    this.readings.delete(`${m}\ntelnet\n${q.id}`);
    this.fails.delete(`${m}\ntelnet\n${q.id}`);
    return q;
  }

  #relabel(m, tipo, id) { for (const k of [...this.labeled]) if (k.startsWith(`${m}\n${tipo}.${id}.`)) this.labeled.delete(k); }

  // ---------- agente ----------

  agentCan(m) { const a = this.remote?.agentInfo(m); return !!(a && a.caps.includes('protocolos')); }

  configFor(m) {
    const buses = this.buses(m);
    return {
      buses: buses.map((b) => ({ id: b.id, puerto: b.port, baudios: b.baud, paridad: b.parity, datos: b.data_bits, parada: b.stop_bits })),
      equipos: this.devices(m).filter((d) => d.enabled).map((d) => ({
        id: d.id, ...(d.transport === 'rtu' ? { bus: d.bus_id } : { host: d.host, puertoTcp: d.tcp_port }),
        unidad: d.unit, intervalo: d.interval, timeout: d.timeout_ms,
        registros: d.registers.map((r) => ({ clave: r.clave, funcion: r.funcion, dir: r.dir, formato: r.formato, orden: r.orden, escala: r.escala, offset: r.offset })),
      })),
      // la clave de Telnet viaja al agente (la necesita para entrar al equipo); nunca a la API
      consultas: this.queries(m).filter((q) => q.enabled).map((q) => ({
        id: q.id, host: q.host, puerto: q.port, usuario: q.username, clave: q.secret, comandos: q.commands, intervalo: q.interval,
        patrones: q.patterns.map((p) => ({ clave: p.clave, regex: p.regex, escala: p.escala })),
      })),
    };
  }

  push(m) {
    if (!this.agentCan(m)) return false;
    return this.remote.agentSend(m, { type: 'proto_config', proto: this.configFor(m) });
  }

  onHello(m) { if (this.agentCan(m)) this.push(m); }

  onDisconnect(m) {
    this.live.delete(m);
    for (const [sid, s] of this.sessions) if (s.machineId === m) this.#endSession(sid, 'el agente del equipo se desconectó', null);
  }

  /** Mensajes sin id del agente: lecturas, estado y salida de las terminales. */
  onAgentMessage(m, msg) {
    if (!this.agentCan(m)) return;
    const p = msg.proto && typeof msg.proto === 'object' ? msg.proto : null;
    if (!p) return;
    if (msg.type === 'proto_term_rx') {
      const s = this.sessions.get(String(p.sesion || ''));
      if (!s || s.machineId !== m || typeof p.b64 !== 'string' || p.b64.length > 12000) return;
      const buf = Buffer.from(p.b64, 'base64');
      s.in += buf.length;
      try { s.ws.send(buf); } catch {}
      return;
    }
    if (msg.type === 'proto_term_fin') {
      const sid = String(p.sesion || '');
      const s = this.sessions.get(sid);
      if (s && s.machineId === m) this.#endSession(sid, String(p.motivo || 'cerrada').slice(0, 120), { in: Number(p.bytesIn) || 0, out: Number(p.bytesOut) || 0 }, true);
      return;
    }
    if (msg.type === 'proto_estado') {
      const buses = {};
      for (const [k, v] of Object.entries(p.buses && typeof p.buses === 'object' ? p.buses : {}).slice(0, MAX_BUSES * 2)) {
        buses[String(k).slice(0, 24)] = { abierto: !!v?.abierto, terminal: !!v?.terminal, error: String(v?.error || '').slice(0, 200) };
      }
      this.live.set(m, { at: now(), puertos: (Array.isArray(p.puertos) ? p.puertos : []).filter((x) => typeof x === 'string' && PORT_RE.test(x)).slice(0, 16), buses, terminales: Number(p.terminales) || 0 });
      return;
    }
    if (msg.type === 'proto_lecturas') this.#reading(m, p);
  }

  #reading(m, p) {
    const tipo = p.tipo === 'telnet' ? 'telnet' : p.tipo === 'modbus' ? 'modbus' : null;
    const id = String(p.id || '');
    if (!tipo) return;
    const src = tipo === 'modbus' ? this.device(m, id) : this.query(m, id);
    if (!src) return;
    const keys = new Set((tipo === 'modbus' ? src.registers : src.patterns).map((r) => r.clave));
    const datos = {};
    for (const [k, v] of Object.entries(p.datos && typeof p.datos === 'object' ? p.datos : {})) if (keys.has(k) && Number.isFinite(v)) datos[k] = v;
    const t = now();
    const error = p.error ? String(p.error).slice(0, 200) : '';
    const key = `${m}\n${tipo}\n${id}`;
    this.readings.set(key, { ts: t, datos, error, aviso: p.aviso ? String(p.aviso).slice(0, 200) : '' });
    this.stats.lecturas++;
    this.#health(m, tipo, src, key, error, t);
    if (this.telemetry && Object.keys(datos).length) {
      try {
        this.telemetry.ingest(m, `iit/${m}/${tipo}`, JSON.stringify({ [id]: datos }), t);
        this.#labels(m, tipo, src);
      } catch (e) { this.log.error?.(`protocolos → telemetría: ${e.message}`); }
    }
  }

  /** Un equipo que no responde por más de FAIL_GRACE ⇒ alerta; al volver ⇒ aviso de recuperación. */
  #health(m, tipo, src, key, error, t) {
    const st = this.fails.get(key);
    const machine = this.store.getMachine(m);
    const what = `${src.name} (${tipo === 'modbus' ? 'Modbus' : 'Telnet'})`;
    if (error) {
      if (!st) { this.fails.set(key, { since: t, notified: false }); return; }
      if (!st.notified && t - st.since >= FAIL_GRACE) {
        st.notified = true;
        this.store.event(m, 'protocolo_sin_respuesta', `${what}: ${error}`, 0);
        this.notify({ type: 'proto_alert', at: t, machine, text: `🔌 ${what} no responde en ${machine?.name || m}: ${error}` });
      }
    } else if (st) {
      this.fails.delete(key);
      if (st.notified) {
        this.store.event(m, 'protocolo_responde', what, 0);
        this.notify({ type: 'proto_ok', at: t, machine, text: `✅ ${what} volvió a responder en ${machine?.name || m}` });
      }
    }
  }

  #labels(m, tipo, src) {
    for (const r of tipo === 'modbus' ? src.registers : src.patterns) {
      const key = `${tipo}.${src.id}.${r.clave}`;
      const id = `${m}\n${key}`;
      if (this.labeled.has(id)) continue;
      const met = this.store.getTmMetric(m, key);
      if (!met) continue;
      const label = `${src.name} · ${r.nombre}`.slice(0, 80);
      if (met.label !== label || met.unit !== r.unidad) this.store.updateTmMetric(m, key, { label, unit: r.unidad });
      this.labeled.add(id);
    }
  }

  async #ask(m, obj, timeoutMs = 8000) {
    if (!this.remote?.agentOnline(m)) throw new HttpErr(409, 'el agente del equipo no está conectado');
    if (!this.agentCan(m)) throw new HttpErr(409, 'el agente del equipo no soporta Protocolos: actualícelo (iit-agente ≥ 1.7)');
    const r = await this.remote.agentRequest(m, obj, timeoutMs);
    if (r.type !== 'proto_ok') throw new HttpErr(502, r.message || 'el equipo no pudo hacerlo');
    return r.proto ?? null;
  }

  /** Escribe un registro marcado como escribible (valor en unidades de ingeniería). */
  async write(m, deviceId, clave, valor) {
    const d = this.device(m, deviceId);
    if (!d) throw new HttpErr(404, 'el equipo no existe');
    const r = d.registers.find((x) => x.clave === clave);
    if (!r) throw new HttpErr(404, 'el registro no existe');
    if (!r.escribible) throw bad('ese registro es de solo lectura');
    if (!d.enabled) throw new HttpErr(409, 'el equipo está pausado');
    const v = r.funcion === 1 ? (valor === true || Number(valor) === 1 ? 1 : valor === false || Number(valor) === 0 ? 0 : NaN) : Number(valor);
    if (!Number.isFinite(v)) throw bad(r.funcion === 1 ? 'una bobina se escribe con 0 o 1' : 'valor numérico inválido');
    await this.#ask(m, { type: 'proto_escribir', proto: { equipo: d.id, clave: r.clave, valor: v } }, d.timeout_ms + 4000);
    this.stats.escrituras++;
    const key = `${m}\nmodbus\n${d.id}`;
    const rd = this.readings.get(key);
    if (rd) rd.datos[r.clave] = v; // reflejo inmediato hasta la siguiente lectura
    return { device: d, register: r, value: v };
  }

  /** Lectura puntual de un rango (explorador). */
  async read(m, b = {}) {
    const q = { unidad: intIn(b.unidad, 'unidad', 0, 247, 1), funcion: intIn(b.funcion, 'función', 1, 4, 3), dir: intIn(b.dir, 'dirección', 0, 65535, 0), cant: intIn(b.cant, 'cantidad', 1, 64, 10) };
    if (b.bus) {
      if (!this.bus(m, b.bus)) throw bad('ese bus no existe');
      q.bus = String(b.bus);
    } else {
      q.host = host(b.host);
      q.puertoTcp = intIn(b.puertoTcp, 'puerto TCP', 1, 65535, 502);
    }
    const r = await this.#ask(m, { type: 'proto_leer', proto: q }, 6000);
    const vals = Array.isArray(r?.valores) ? r.valores.slice(0, 128).map((x) => Number(x) | 0) : [];
    return { ...q, valores: vals };
  }

  // ---------- terminales ----------

  /** Ticket de un uso (60 s) para abrir la terminal desde el navegador. */
  ticket(m, actor, open) {
    for (const [k, t] of this.tickets) if (t.exp < Date.now()) this.tickets.delete(k);
    const id = crypto.randomBytes(18).toString('base64url');
    this.tickets.set(id, { machineId: m, actor, open, exp: Date.now() + 60_000 });
    return id;
  }

  takeTicket(id) {
    const t = this.tickets.get(String(id || ''));
    if (!t) return null;
    this.tickets.delete(id);
    return t.exp >= Date.now() ? t : null;
  }

  /** WebSocket del navegador: abre la terminal en el agente y puentea bytes. */
  async attach(ws, t, run = (fn) => fn()) {
    const sid = crypto.randomBytes(12).toString('base64url');
    const label = t.open.tipo === 'telnet' ? `Telnet ${t.open.host}:${t.open.puerto}` : `serie ${t.open.bus} (${t.open.ruta})`;
    const s = { ws, machineId: t.machineId, actor: t.actor, start: Date.now(), label, in: 0, out: 0, run, open: false };
    this.sessions.set(sid, s);
    ws.on('message', (data, binary) => {
      if (!s.open) return;
      const buf = binary ? Buffer.from(data) : Buffer.from(String(data));
      if (!buf.length || buf.length > 8192) return;
      s.out += buf.length;
      this.remote.agentSend(s.machineId, { type: 'proto_term_tx', proto: { sesion: sid, b64: buf.toString('base64') } });
    });
    ws.on('close', () => { if (this.sessions.has(sid)) { this.remote.agentSend(s.machineId, { type: 'proto_term_cerrar', proto: { sesion: sid } }); this.#endSession(sid, 'cerrada desde el navegador', null); } });
    try {
      await this.#ask(t.machineId, { type: 'proto_term_abrir', proto: { sesion: sid, ...t.open } }, 15000);
    } catch (e) {
      try { ws.send(JSON.stringify({ type: 'error', message: e.message })); ws.close(1011, 'no se pudo abrir'); } catch {}
      this.sessions.delete(sid);
      return;
    }
    if (!this.sessions.has(sid)) { this.remote.agentSend(s.machineId, { type: 'proto_term_cerrar', proto: { sesion: sid } }); return; }
    s.open = true;
    this.stats.terminales++;
    run(() => this.store.event(t.machineId, 'terminal_protocolo', label, 0));
    try { ws.send(JSON.stringify({ type: 'ready', label })); } catch {}
  }

  #endSession(sid, motivo, bytes, fromAgent = false) {
    const s = this.sessions.get(sid);
    if (!s) return;
    this.sessions.delete(sid);
    if (fromAgent) { try { s.ws.send(JSON.stringify({ type: 'fin', motivo })); s.ws.close(1000, 'fin'); } catch {} }
    if (!s.open) return;
    const secs = Math.round((Date.now() - s.start) / 1000);
    const kb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
    s.run(() => this.store.event(s.machineId, 'terminal_protocolo_fin', `${s.label} · ${secs} s · ↓${kb(bytes?.in ?? s.in)} ↑${kb(bytes?.out ?? s.out)} · ${motivo}`, 0));
  }

  // ---------- vistas ----------

  readingOf(m, tipo, id) { return this.readings.get(`${m}\n${tipo}\n${id}`) || null; }

  deviceView(m, d, { client = false } = {}) {
    const rd = this.readingOf(m, 'modbus', d.id);
    return {
      id: d.id, name: d.name, transport: d.transport, enabled: !!d.enabled,
      ...(client ? {} : { bus: d.bus_id, host: d.host, puertoTcp: d.tcp_port, unidad: d.unit, intervalo: d.interval, timeout: d.timeout_ms, perfil: d.profile }),
      ts: rd?.ts || null, error: rd?.error || '',
      registros: d.registers.map((r) => ({
        clave: r.clave, nombre: r.nombre, unidad: r.unidad, escribible: r.escribible, funcion: r.funcion, valor: rd?.datos?.[r.clave] ?? null,
        ...(client ? {} : { dir: r.dir, formato: r.formato, orden: r.orden, escala: r.escala, offset: r.offset }),
      })),
    };
  }

  queryView(m, q, { client = false } = {}) {
    const rd = this.readingOf(m, 'telnet', q.id);
    return {
      id: q.id, name: q.name, enabled: !!q.enabled, ts: rd?.ts || null, error: rd?.error || '', aviso: rd?.aviso || '',
      ...(client ? {} : { host: q.host, puerto: q.port, usuario: q.username, claveSet: !!q.secret, comandos: q.commands, intervalo: q.interval }),
      patrones: q.patterns.map((p) => ({ clave: p.clave, nombre: p.nombre, unidad: p.unidad, valor: rd?.datos?.[p.clave] ?? null, ...(client ? {} : { regex: p.regex, escala: p.escala }) })),
    };
  }

  view(machine, { client = false } = {}) {
    const m = machine.id;
    const ag = this.remote?.agentInfo(m) || null;
    const l = this.live.get(m);
    return {
      machineId: m, name: machine.name, client: machine.client,
      agent: ag ? { online: true, version: ag.version, protocolos: ag.caps.includes('protocolos'), os: ag.os } : { online: false },
      ...(client ? {} : {
        live: l ? { at: l.at, puertos: l.puertos, buses: l.buses, terminales: l.terminales } : null,
        buses: this.buses(m).map((b) => ({ id: b.id, nombre: b.name, puerto: b.port, baudios: b.baud, paridad: b.parity, datos: b.data_bits, parada: b.stop_bits, estado: l?.buses?.[b.id] || null })),
      }),
      equipos: this.devices(m).map((d) => this.deviceView(m, d, { client })),
      consultas: this.queries(m).map((q) => this.queryView(m, q, { client })),
    };
  }
}

const profilesView = () => Object.entries(PROFILES).map(([id, p]) => ({ id, nombre: p.nombre, serie: p.serie, unidad: p.unidad, registros: p.registros }));

module.exports = { ProtocolosService, HttpErr, PROFILES, profilesView, FUNCS, BAUDS, FORMATS, normalizeBus, normalizeDevice, normalizeQuery, normalizeRegister, validHost: host, PORT_RE, FAIL_GRACE };
