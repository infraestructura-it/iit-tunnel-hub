'use strict';
// Protocolos (v2.10): RS485 / Modbus RTU, Modbus TCP y Telnet desde la Raspberry de cada sede, a través
// del agente iit-agente ≥ 1.7 (capacidad "protocolos").
//
// El hub guarda los buses serie, los equipos Modbus (con sus registros) y las consultas Telnet, y se los
// manda al agente ("proto_config") al conectarse y en cada cambio. El agente sondea y devuelve
// "proto_lecturas" (que entran a Telemetría como iit/<id>/modbus y iit/<id>/telnet) y "proto_estado".
// Escribir, leer un rango (explorador) y las terminales (Telnet / serie en el navegador) son peticiones al
// agente. Telnet y Modbus TCP solo hacia la red local de la sede (lo verifica el agente al resolver).
//
// v2.11 (agente ≥ 1.8): BACnet/IP (descubrir, leer, escribir con prioridad, COV), KNX (túnel KNXnet/IP,
// direcciones de grupo con su DPT, importar de ETS, monitor de bus) y pasarela Modbus TCP → RTU por bus.
// Validaciones y catálogos en protocolos-bk.js.

const crypto = require('node:crypto');
const BK = require('./protocolos-bk');

const { HttpErr } = BK;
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
  'pzem-016': {
    nombre: 'Peacefair PZEM-016 / PZEM-004T v3 (medidor monofásico)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1,
    registros: [
      { clave: 'voltaje', nombre: 'Voltaje', funcion: 4, dir: 0, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: 'V', escribible: false },
      { clave: 'corriente', nombre: 'Corriente', funcion: 4, dir: 1, formato: 'u32', orden: 'cdab', escala: 0.001, offset: 0, unidad: 'A', escribible: false },
      { clave: 'potencia', nombre: 'Potencia activa', funcion: 4, dir: 3, formato: 'u32', orden: 'cdab', escala: 0.1, offset: 0, unidad: 'W', escribible: false },
      { clave: 'energia', nombre: 'Energía', funcion: 4, dir: 5, formato: 'u32', orden: 'cdab', escala: 0.001, offset: 0, unidad: 'kWh', escribible: false },
      { clave: 'frecuencia', nombre: 'Frecuencia', funcion: 4, dir: 7, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: 'Hz', escribible: false },
      { clave: 'fp', nombre: 'Factor de potencia', funcion: 4, dir: 8, formato: 'u16', orden: 'abcd', escala: 0.01, offset: 0, unidad: '', escribible: false },
    ],
  },
  'schneider-iem3x55': {
    nombre: 'Schneider iEM3155 / iEM3255 (medidor trifásico; verifique con el manual)', serie: { baudios: 19200, paridad: 'E', datos: 8, parada: 1 }, unidad: 1,
    registros: [f32('i_l1', 'Corriente L1', 2999, 'A', 3), f32('v_l1n', 'Voltaje L1-N', 3027, 'V', 3), f32('v_prom', 'Voltaje promedio L-N', 3035, 'V', 3),
      f32('potencia', 'Potencia activa total', 3059, 'kW', 3), f32('fp', 'Factor de potencia', 3083, '', 3), f32('frecuencia', 'Frecuencia', 3109, 'Hz', 3)],
  },
  'delta-vfd': {
    nombre: 'Variador Delta VFD-E / MS300 / C2000 (verifique con el manual)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 2 }, unidad: 1,
    registros: [
      { clave: 'consigna_hz', nombre: 'Frecuencia de consigna', funcion: 3, dir: 0x2001, formato: 'u16', orden: 'abcd', escala: 0.01, offset: 0, unidad: 'Hz', escribible: true },
      { clave: 'salida_hz', nombre: 'Frecuencia de salida', funcion: 3, dir: 0x2103, formato: 'u16', orden: 'abcd', escala: 0.01, offset: 0, unidad: 'Hz', escribible: false },
      { clave: 'corriente', nombre: 'Corriente de salida', funcion: 3, dir: 0x2104, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: 'A', escribible: false },
      { clave: 'bus_dc', nombre: 'Voltaje del bus DC', funcion: 3, dir: 0x2105, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: 'V', escribible: false },
      { clave: 'voltaje', nombre: 'Voltaje de salida', funcion: 3, dir: 0x2106, formato: 'u16', orden: 'abcd', escala: 0.1, offset: 0, unidad: 'V', escribible: false },
      { clave: 'falla', nombre: 'Código de falla', funcion: 3, dir: 0x2100, formato: 'u16', orden: 'abcd', escala: 1, offset: 0, unidad: '', escribible: false },
    ],
  },
  'siemens-logo8': {
    nombre: 'PLC Siemens LOGO! 8 (Modbus TCP)', transporte: 'tcp', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1,
    registros: [
      ...[1, 2, 3, 4].map((n) => ({ clave: `i${n}`, nombre: `Entrada I${n}`, funcion: 2, dir: n - 1, formato: 'bit', orden: 'abcd', escala: 1, offset: 0, unidad: '', escribible: false })),
      ...[1, 2, 3, 4].map((n) => ({ clave: `q${n}`, nombre: `Salida Q${n}`, funcion: 1, dir: 8191 + n, formato: 'bit', orden: 'abcd', escala: 1, offset: 0, unidad: '', escribible: true })),
      { clave: 'vw0', nombre: 'VW0', funcion: 3, dir: 0, formato: 'u16', orden: 'abcd', escala: 1, offset: 0, unidad: '', escribible: true },
    ],
  },
  generico: { nombre: 'Genérico (UPS, PLC, variador u otro: registros del manual del fabricante)', serie: { baudios: 9600, paridad: 'N', datos: 8, parada: 1 }, unidad: 1, registros: [] },
};

const busRow = (b) => {
  let gateway = null;
  try { gateway = b.gateway ? JSON.parse(b.gateway) : null; } catch {}
  return { ...b, gateway };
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
    gateway: BK.normalizeGateway(b.pasarela),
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
    this.monitors = new Map();  // monitor KNX: sesión → { ws, machineId, actor, start, n }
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
      CREATE TABLE IF NOT EXISTS proto_bacnet (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        id TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, instance INTEGER NOT NULL,
        interval INTEGER NOT NULL, cov INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
        objects TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, id)
      );
      CREATE TABLE IF NOT EXISTS proto_knx (
        machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        host TEXT NOT NULL, port INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS proto_knx_addresses (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        ga TEXT NOT NULL, name TEXT NOT NULL, dpt TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '', clave TEXT NOT NULL,
        writable INTEGER NOT NULL DEFAULT 0, telemetry INTEGER NOT NULL DEFAULT 0, read_interval INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (machine_id, ga)
      );
    `);
    const cols = this.db.prepare('PRAGMA table_info(proto_buses)').all().map((c) => c.name);
    if (!cols.includes('gateway')) this.db.exec("ALTER TABLE proto_buses ADD COLUMN gateway TEXT NOT NULL DEFAULT ''");
  }

  // ---------- datos ----------

  buses(m) { return this.db.prepare('SELECT * FROM proto_buses WHERE machine_id = ? ORDER BY id').all(m).map(busRow); }
  bus(m, id) { const b = this.db.prepare('SELECT * FROM proto_buses WHERE machine_id = ? AND id = ?').get(m, String(id)); return b ? busRow(b) : null; }
  bacnetDevices(m) { return this.db.prepare('SELECT * FROM proto_bacnet WHERE machine_id = ? ORDER BY created_at, id').all(m).map((d) => ({ ...d, objects: JSON.parse(d.objects) })); }
  bacnetDevice(m, id) { const d = this.db.prepare('SELECT * FROM proto_bacnet WHERE machine_id = ? AND id = ?').get(m, String(id)); return d ? { ...d, objects: JSON.parse(d.objects) } : null; }
  knx(m) { return this.db.prepare('SELECT * FROM proto_knx WHERE machine_id = ?').get(m) || null; }
  knxAddresses(m) {
    const key = (ga) => ga.split('/').reduce((a, x) => a * 256 + Number(x), 0);
    return this.db.prepare('SELECT * FROM proto_knx_addresses WHERE machine_id = ?').all(m).sort((a, b) => key(a.ga) - key(b.ga));
  }
  knxAddress(m, ga) { return this.db.prepare('SELECT * FROM proto_knx_addresses WHERE machine_id = ? AND ga = ?').get(m, String(ga)) || null; }
  devices(m) { return this.db.prepare('SELECT * FROM proto_devices WHERE machine_id = ? ORDER BY created_at, id').all(m).map((d) => ({ ...d, registers: JSON.parse(d.registers) })); }
  device(m, id) { const d = this.db.prepare('SELECT * FROM proto_devices WHERE machine_id = ? AND id = ?').get(m, String(id)); return d ? { ...d, registers: JSON.parse(d.registers) } : null; }
  queries(m) { return this.db.prepare('SELECT * FROM proto_queries WHERE machine_id = ? ORDER BY created_at, id').all(m).map((q) => ({ ...q, commands: JSON.parse(q.commands), patterns: JSON.parse(q.patterns) })); }
  query(m, id) { const q = this.db.prepare('SELECT * FROM proto_queries WHERE machine_id = ? AND id = ?').get(m, String(id)); return q ? { ...q, commands: JSON.parse(q.commands), patterns: JSON.parse(q.patterns) } : null; }
  counts() {
    const out = new Map();
    const add = (sql, k) => { for (const r of this.db.prepare(sql).all()) { const o = out.get(r.machine_id) || { buses: 0, devices: 0, queries: 0, bacnet: 0, knx: 0 }; o[k] = r.n; out.set(r.machine_id, o); } };
    add('SELECT machine_id, COUNT(*) n FROM proto_buses GROUP BY machine_id', 'buses');
    add('SELECT machine_id, COUNT(*) n FROM proto_devices GROUP BY machine_id', 'devices');
    add('SELECT machine_id, COUNT(*) n FROM proto_queries GROUP BY machine_id', 'queries');
    add('SELECT machine_id, COUNT(*) n FROM proto_bacnet GROUP BY machine_id', 'bacnet');
    add('SELECT machine_id, COUNT(*) n FROM proto_knx_addresses GROUP BY machine_id', 'knx');
    return out;
  }

  saveBus(m, b) {
    const prev = this.bus(m, b.id);
    if (!prev && this.buses(m).length >= MAX_BUSES) throw bad(`máximo ${MAX_BUSES} buses por equipo`);
    if (this.buses(m).some((x) => x.port === b.port && x.id !== b.id)) throw bad('ese puerto ya está en otro bus');
    if (b.gateway && this.buses(m).some((x) => x.id !== b.id && x.gateway?.puerto === b.gateway.puerto)) throw bad('ese puerto TCP ya lo usa la pasarela de otro bus');
    this.db.prepare(`INSERT INTO proto_buses (machine_id, id, name, port, baud, parity, data_bits, stop_bits, gateway) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, id) DO UPDATE SET name = excluded.name, port = excluded.port, baud = excluded.baud, parity = excluded.parity,
      data_bits = excluded.data_bits, stop_bits = excluded.stop_bits, gateway = excluded.gateway`).run(m, b.id, b.name, b.port, b.baud, b.parity, b.data_bits, b.stop_bits, b.gateway ? JSON.stringify(b.gateway) : '');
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
      for (let i = 2; this.device(m, did) || this.query(m, did) || this.bacnetDevice(m, did); i++) did = `${base.slice(0, 20)}-${i}`;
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
      for (let i = 2; this.query(m, qid) || this.device(m, qid) || this.bacnetDevice(m, qid); i++) qid = `${base.slice(0, 20)}-${i}`;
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

  // ---------- BACnet ----------

  saveBacnet(m, id, d) {
    const prev = id ? this.bacnetDevice(m, id) : null;
    if (id && !prev) throw new HttpErr(404, 'el equipo BACnet no existe');
    let bid = prev?.id;
    if (!bid) {
      if (this.bacnetDevices(m).length >= BK.MAX_BACNET) throw bad(`máximo ${BK.MAX_BACNET} equipos BACnet por Raspberry`);
      const base = slug(d.name);
      bid = base;
      for (let i = 2; this.bacnetDevice(m, bid) || this.device(m, bid) || this.query(m, bid); i++) bid = `${base.slice(0, 20)}-${i}`;
    }
    this.db.prepare(`INSERT INTO proto_bacnet (machine_id, id, name, host, port, instance, interval, cov, enabled, objects, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, id) DO UPDATE SET name = excluded.name, host = excluded.host, port = excluded.port, instance = excluded.instance,
      interval = excluded.interval, cov = excluded.cov, enabled = excluded.enabled, objects = excluded.objects`)
      .run(m, bid, d.name, d.host, d.port, d.instance, d.interval, d.cov, d.enabled, JSON.stringify(d.objects), prev?.created_at || now());
    this.#relabel(m, 'bacnet', bid);
    return this.bacnetDevice(m, bid);
  }

  deleteBacnet(m, id) {
    const d = this.bacnetDevice(m, id);
    if (!d) throw new HttpErr(404, 'el equipo BACnet no existe');
    this.db.prepare('DELETE FROM proto_bacnet WHERE machine_id = ? AND id = ?').run(m, d.id);
    this.readings.delete(`${m}\nbacnet\n${d.id}`);
    this.fails.delete(`${m}\nbacnet\n${d.id}`);
    return d;
  }

  /** Who-Is desde la Raspberry: equipos BACnet de la red local. */
  async discoverBacnet(m, b = {}) {
    const q = { destino: BK.discoveryTarget(b.destino), puerto: intIn(b.puerto, 'puerto', 1, 65535, 47808), segundos: intIn(b.segundos, 'segundos', 1, 10, 3) };
    const r = await this.#ask(m, { type: 'proto_bacnet_descubrir', proto: q }, (q.segundos + 12) * 1000);
    const equipos = (Array.isArray(r?.equipos) ? r.equipos : []).slice(0, 200).map((e) => ({
      instancia: Number(e.instancia) | 0, host: String(e.host || '').slice(0, 64), puerto: Number(e.puerto) | 0,
      vendor: Number(e.vendor) | 0, nombre: String(e.nombre || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60),
      configurado: this.bacnetDevices(m).some((d) => d.instance === (Number(e.instancia) | 0)),
    }));
    return { ...q, equipos, puertoLocal: Number(r?.puertoLocal) || null };
  }

  /** Lista de objetos de un equipo (para elegir cuáles leer). */
  async bacnetObjects(m, b = {}) {
    const q = { host: host(b.host), puerto: intIn(b.puerto, 'puerto', 1, 65535, 47808), instancia: intIn(b.instancia, 'instancia', 0, 4194302) };
    const r = await this.#ask(m, { type: 'proto_bacnet_objetos', proto: q }, 40000);
    const objetos = (Array.isArray(r?.objetos) ? r.objetos : []).slice(0, 200).filter((o) => Object.hasOwn(BK.BAC_TYPES, o.tipo)).map((o) => ({
      tipo: o.tipo, instancia: Number(o.instancia) | 0, nombre: String(o.nombre || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60),
      unidad: BK.BAC_UNITS[o.unidadBacnet] ?? '', valor: Number.isFinite(o.valor) ? o.valor : null, escribible: BK.BAC_WRITABLE.has(o.tipo),
    }));
    return { ...q, total: Number(r?.total) || objetos.length, objetos };
  }

  /** Escribe Present_Value con la prioridad del objeto (valor null = liberar esa prioridad). */
  async writeBacnet(m, id, clave, valor, prioridad) {
    const d = this.bacnetDevice(m, id);
    if (!d) throw new HttpErr(404, 'el equipo BACnet no existe');
    const o = d.objects.find((x) => x.clave === clave);
    if (!o) throw new HttpErr(404, 'el objeto no existe');
    if (!o.escribible) throw bad('ese objeto es de solo lectura');
    if (!d.enabled) throw new HttpErr(409, 'el equipo está pausado');
    const prio = intIn(prioridad, 'prioridad', 8, 16, o.prioridad);
    let v = null;
    if (valor !== null) {
      v = Number(valor);
      if (!Number.isFinite(v)) throw bad('valor numérico inválido');
      if (['bo', 'bv'].includes(o.tipo) && v !== 0 && v !== 1) throw bad('un objeto binario se escribe con 0 o 1');
      if (['mso', 'msv'].includes(o.tipo) && (!Number.isInteger(v) || v < 1)) throw bad('un objeto multiestado se escribe con un entero desde 1');
    }
    await this.#ask(m, { type: 'proto_bacnet_escribir', proto: { equipo: d.id, clave: o.clave, valor: v, prioridad: prio } }, 9000);
    this.stats.escrituras++;
    return { device: d, object: o, value: v, priority: prio };
  }

  // ---------- KNX ----------

  saveKnx(m, k) {
    this.db.prepare(`INSERT INTO proto_knx (machine_id, host, port, enabled, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (machine_id) DO UPDATE SET host = excluded.host, port = excluded.port, enabled = excluded.enabled, updated_at = excluded.updated_at`)
      .run(m, k.host, k.port, k.enabled, now());
    return this.knx(m);
  }

  deleteKnx(m) {
    const k = this.knx(m);
    if (!k) throw new HttpErr(404, 'KNX no está configurado');
    this.db.prepare('DELETE FROM proto_knx WHERE machine_id = ?').run(m);
    this.db.prepare('DELETE FROM proto_knx_addresses WHERE machine_id = ?').run(m);
    this.readings.delete(`${m}\nknx\nbus`);
    this.fails.delete(`${m}\nknx\nbus`);
    for (const [sid, s] of this.monitors) if (s.machineId === m) this.#endMonitor(sid, 'se quitó KNX del equipo');
    return k;
  }

  /** Guarda (agrega o actualiza) direcciones; con replace borra las que no vienen. */
  saveKnxAddresses(m, list, { replace = false } = {}) {
    if (!this.knx(m)) throw new HttpErr(409, 'configure primero la interfaz KNX');
    if (!Array.isArray(list) || !list.length) throw bad('no hay direcciones');
    if (list.length > BK.MAX_KNX_ADDR) throw bad(`máximo ${BK.MAX_KNX_ADDR} direcciones`);
    const norm = list.map((a, i) => BK.normalizeKnxAddress(a, i));
    const cur = new Map(this.knxAddresses(m).map((a) => [a.ga, a]));
    const final = new Map(replace ? [] : cur);
    for (const a of norm) final.set(a.ga, a);
    if (final.size > BK.MAX_KNX_ADDR) throw bad(`máximo ${BK.MAX_KNX_ADDR} direcciones por Raspberry`);
    const claves = new Map();
    for (const a of final.values()) {
      if (claves.has(a.clave)) throw bad(`clave repetida: ${a.clave} (${claves.get(a.clave)} y ${a.ga})`);
      claves.set(a.clave, a.ga);
    }
    if ([...final.values()].filter((a) => a.telemetry).length > BK.MAX_KNX_TM) throw bad(`máximo ${BK.MAX_KNX_TM} direcciones con Telemetría`);
    const ins = this.db.prepare(`INSERT INTO proto_knx_addresses (machine_id, ga, name, dpt, unit, clave, writable, telemetry, read_interval) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, ga) DO UPDATE SET name = excluded.name, dpt = excluded.dpt, unit = excluded.unit, clave = excluded.clave,
      writable = excluded.writable, telemetry = excluded.telemetry, read_interval = excluded.read_interval`);
    this.db.exec('BEGIN');
    try {
      if (replace) this.db.prepare('DELETE FROM proto_knx_addresses WHERE machine_id = ?').run(m);
      for (const a of norm) ins.run(m, a.ga, a.name, a.dpt, a.unit, a.clave, a.writable, a.telemetry, a.read_interval);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.#relabel(m, 'knx', '');
    return norm.length;
  }

  deleteKnxAddress(m, ga) {
    const a = this.knxAddress(m, BK.normalizeGA(ga));
    if (!a) throw new HttpErr(404, 'la dirección no existe');
    this.db.prepare('DELETE FROM proto_knx_addresses WHERE machine_id = ? AND ga = ?').run(m, a.ga);
    return a;
  }

  async writeKnx(m, ga, valor) {
    const k = this.knx(m);
    if (!k || !k.enabled) throw new HttpErr(409, 'KNX no está activo en este equipo');
    const a = this.knxAddress(m, BK.normalizeGA(ga));
    if (!a) throw new HttpErr(404, 'la dirección no existe');
    if (!a.writable) throw bad('esa dirección es de solo lectura');
    const v = valor === true ? 1 : valor === false ? 0 : Number(valor);
    if (!Number.isFinite(v)) throw bad('valor numérico inválido');
    await this.#ask(m, { type: 'proto_knx_escribir', proto: { ga: a.ga, valor: v } }, 9000);
    this.stats.escrituras++;
    const rd = this.readings.get(`${m}\nknx\nbus`);
    if (rd) rd.datos[a.clave] = v;
    return { address: a, value: v };
  }

  async readKnx(m, ga) {
    const k = this.knx(m);
    if (!k || !k.enabled) throw new HttpErr(409, 'KNX no está activo en este equipo');
    const a = this.knxAddress(m, BK.normalizeGA(ga));
    if (!a) throw new HttpErr(404, 'la dirección no existe');
    const r = await this.#ask(m, { type: 'proto_knx_leer', proto: { ga: a.ga } }, 8000);
    const valor = Number.isFinite(r?.valor) ? r.valor : null;
    if (valor !== null) {
      const key = `${m}\nknx\nbus`;
      const rd = this.readings.get(key) || { ts: now(), datos: {}, error: '', aviso: '' };
      rd.datos[a.clave] = valor;
      this.readings.set(key, rd);
    }
    return { ga: a.ga, valor, hex: String(r?.hex || '').slice(0, 64), origen: String(r?.src || '').slice(0, 16) };
  }

  // ---------- monitor de bus KNX ----------

  #monitorCount(m) { let n = 0; for (const s of this.monitors.values()) if (s.machineId === m) n++; return n; }

  #setMonitor(m) { this.remote?.agentSend(m, { type: 'proto_knx_monitor', proto: { activo: this.#monitorCount(m) > 0 } }); }

  attachMonitor(ws, t, run = (fn) => fn()) {
    const m = t.machineId;
    if (this.#monitorCount(m) >= 3) {
      try { ws.send(JSON.stringify({ type: 'error', message: 'ya hay 3 monitores KNX abiertos en este equipo' })); ws.close(1011, 'límite'); } catch {}
      return;
    }
    const sid = crypto.randomBytes(12).toString('base64url');
    this.monitors.set(sid, { ws, machineId: m, actor: t.actor, start: Date.now(), n: 0, run });
    ws.on('close', () => this.#endMonitor(sid, 'cerrado desde el navegador'));
    ws.on('message', () => {});
    this.#setMonitor(m);
    run(() => this.store.event(m, 'monitor_knx', 'monitor de bus KNX abierto', 0));
    try { ws.send(JSON.stringify({ type: 'ready', label: 'Monitor de bus KNX' })); } catch {}
  }

  #endMonitor(sid, motivo) {
    const s = this.monitors.get(sid);
    if (!s) return;
    this.monitors.delete(sid);
    try { s.ws.send(JSON.stringify({ type: 'fin', motivo })); s.ws.close(1000, 'fin'); } catch {}
    this.#setMonitor(s.machineId);
    const secs = Math.round((Date.now() - s.start) / 1000);
    s.run(() => this.store.event(s.machineId, 'monitor_knx_fin', `monitor de bus KNX · ${secs} s · ${s.n} telegramas · ${motivo}`, 0));
  }

  #telegram(m, p) {
    const tipo = ['leer', 'respuesta', 'escribir'].includes(p.tipo) ? p.tipo : 'otro';
    const dst = /^\d{1,2}\/\d\/\d{1,3}$/.test(p.dst) ? p.dst : '';
    if (!dst) return;
    const a = this.knxAddress(m, dst);
    const tg = {
      type: 'tg', ts: Number(p.ts) || Date.now(), src: /^\d{1,2}\.\d{1,2}\.\d{1,3}$/.test(p.src) ? p.src : '', dst, tipo,
      hex: /^[0-9A-F]{0,64}$/.test(p.hex) ? p.hex : '', valor: Number.isFinite(p.valor) ? p.valor : null,
      nombre: a?.name || '', unidad: a?.unit || '', dpt: a?.dpt || '',
    };
    const out = JSON.stringify(tg);
    for (const s of this.monitors.values()) {
      if (s.machineId !== m) continue;
      s.n++;
      try { s.ws.send(out); } catch {}
    }
  }

  #relabel(m, tipo, id) { for (const k of [...this.labeled]) if (k.startsWith(`${m}\n${tipo}.${id}${id ? '.' : ''}`)) this.labeled.delete(k); }

  // ---------- agente ----------

  agentCan(m) { const a = this.remote?.agentInfo(m); return !!(a && a.caps.includes('protocolos')); }

  configFor(m) {
    const buses = this.buses(m);
    const knx = this.knx(m);
    return {
      buses: buses.map((b) => ({ id: b.id, puerto: b.port, baudios: b.baud, paridad: b.parity, datos: b.data_bits, parada: b.stop_bits, ...(b.gateway ? { pasarela: b.gateway } : {}) })),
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
      bacnet: this.bacnetDevices(m).filter((d) => d.enabled).map((d) => ({
        id: d.id, host: d.host, puerto: d.port, instancia: d.instance, intervalo: d.interval, cov: !!d.cov,
        objetos: d.objects.map((o) => ({ clave: o.clave, tipo: o.tipo, instancia: o.instancia })),
      })),
      knx: knx && knx.enabled ? {
        host: knx.host, puerto: knx.port,
        direcciones: this.knxAddresses(m).map((a) => ({ ga: a.ga, clave: a.clave, dpt: a.dpt, telemetria: !!a.telemetry, escribible: !!a.writable, leer: a.read_interval })),
      } : null,
    };
  }

  push(m) {
    if (!this.agentCan(m)) return false;
    return this.remote.agentSend(m, { type: 'proto_config', proto: this.configFor(m) });
  }

  onHello(m) {
    if (!this.agentCan(m)) return;
    this.push(m);
    if (this.#monitorCount(m)) this.#setMonitor(m);
  }

  /** ¿El agente entiende BACnet/KNX/pasarela? (≥ 1.8) */
  agentCanBK(m) { const a = this.remote?.agentInfo(m); return !!(a && a.caps.includes('protocolos') && verGte(a.version, '1.8.0')); }

  onDisconnect(m) {
    this.live.delete(m);
    for (const [sid, s] of this.monitors) if (s.machineId === m) this.#endMonitor(sid, 'el agente del equipo se desconectó');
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
    if (msg.type === 'proto_knx_tg') { this.#telegram(m, p); return; }
    if (msg.type === 'proto_estado') {
      const buses = {};
      for (const [k, v] of Object.entries(p.buses && typeof p.buses === 'object' ? p.buses : {}).slice(0, MAX_BUSES * 2)) {
        buses[String(k).slice(0, 24)] = { abierto: !!v?.abierto, terminal: !!v?.terminal, error: String(v?.error || '').slice(0, 200) };
      }
      const pasarelas = {};
      for (const [k, v] of Object.entries(p.pasarelas && typeof p.pasarelas === 'object' ? p.pasarelas : {}).slice(0, MAX_BUSES * 2)) {
        pasarelas[String(k).slice(0, 24)] = { activo: !!v?.activo, error: String(v?.error || '').slice(0, 200), conexiones: Number(v?.conexiones) || 0, peticiones: Number(v?.peticiones) || 0, rechazadas: Number(v?.rechazadas) || 0 };
      }
      const bac = p.bacnet && typeof p.bacnet === 'object' ? { puertoLocal: Number(p.bacnet.puertoLocal) || null, error: String(p.bacnet.error || '').slice(0, 200) } : null;
      const knx = p.knx && typeof p.knx === 'object' ? { conectado: !!p.knx.conectado, ia: /^\d{1,2}\.\d{1,2}\.\d{1,3}$/.test(p.knx.ia) ? p.knx.ia : '', error: String(p.knx.error || '').slice(0, 200) } : null;
      this.live.set(m, { at: now(), puertos: (Array.isArray(p.puertos) ? p.puertos : []).filter((x) => typeof x === 'string' && PORT_RE.test(x)).slice(0, 16), buses, terminales: Number(p.terminales) || 0, pasarelas, bacnet: bac, knx });
      return;
    }
    if (msg.type === 'proto_lecturas') this.#reading(m, p);
  }

  #source(m, tipo, id) {
    if (tipo === 'modbus') { const d = this.device(m, id); return d && { id: d.id, name: d.name, items: d.registers }; }
    if (tipo === 'telnet') { const q = this.query(m, id); return q && { id: q.id, name: q.name, items: q.patterns }; }
    if (tipo === 'bacnet') { const d = this.bacnetDevice(m, id); return d && { id: d.id, name: d.name, items: d.objects }; }
    if (tipo === 'knx' && id === 'bus' && this.knx(m)) {
      return { id: 'bus', name: 'Interfaz KNX', items: this.knxAddresses(m).map((a) => ({ clave: a.clave, nombre: a.name, unidad: a.unit, telemetry: !!a.telemetry })) };
    }
    return null;
  }

  #reading(m, p) {
    const tipo = ['modbus', 'telnet', 'bacnet', 'knx'].includes(p.tipo) ? p.tipo : null;
    const id = String(p.id || '');
    if (!tipo) return;
    const src = this.#source(m, tipo, id);
    if (!src) return;
    const keys = new Set(src.items.map((r) => r.clave));
    const datos = {};
    for (const [k, v] of Object.entries(p.datos && typeof p.datos === 'object' ? p.datos : {})) if (keys.has(k) && Number.isFinite(v)) datos[k] = v;
    const t = now();
    const error = p.error ? String(p.error).slice(0, 200) : '';
    const key = `${m}\n${tipo}\n${id}`;
    const prev = this.readings.get(key);
    const parcial = !!p.parcial;
    const rd = {
      ts: t, datos: parcial && prev ? { ...prev.datos, ...datos } : datos,
      error: parcial && !('error' in p) && tipo !== 'knx' ? prev?.error || '' : error,
      aviso: p.aviso ? String(p.aviso).slice(0, 200) : parcial ? prev?.aviso || '' : '',
      ...(tipo === 'knx' ? { conectado: !!p.conectado, ia: /^\d{1,2}\.\d{1,2}\.\d{1,3}$/.test(p.ia) ? p.ia : '' } : {}),
      ...(p.cov ? { cov: t } : prev?.cov ? { cov: prev.cov } : {}),
    };
    this.readings.set(key, rd);
    this.stats.lecturas++;
    if (!parcial || tipo === 'knx') this.#health(m, tipo, src, key, tipo === 'knx' ? (p.conectado ? '' : error || 'sin conexión con la interfaz KNX') : error, t);
    // a Telemetría: en KNX solo las direcciones marcadas
    const tm = tipo === 'knx' ? Object.fromEntries(Object.entries(datos).filter(([k]) => src.items.find((a) => a.clave === k)?.telemetry)) : datos;
    if (this.telemetry && Object.keys(tm).length) {
      try {
        this.telemetry.ingest(m, `iit/${m}/${tipo}`, JSON.stringify(tipo === 'knx' ? tm : { [id]: tm }), t);
        this.#labels(m, tipo, src);
      } catch (e) { this.log.error?.(`protocolos → telemetría: ${e.message}`); }
    }
  }

  /** Un equipo que no responde por más de FAIL_GRACE ⇒ alerta; al volver ⇒ aviso de recuperación. */
  #health(m, tipo, src, key, error, t) {
    const st = this.fails.get(key);
    const machine = this.store.getMachine(m);
    const what = `${src.name} (${{ modbus: 'Modbus', telnet: 'Telnet', bacnet: 'BACnet', knx: 'KNX' }[tipo]})`;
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
    for (const r of src.items) {
      const key = tipo === 'knx' ? `knx.${r.clave}` : `${tipo}.${src.id}.${r.clave}`;
      const id = `${m}\n${key}`;
      if (this.labeled.has(id)) continue;
      const met = this.store.getTmMetric(m, key);
      if (!met) continue;
      const label = (tipo === 'knx' ? r.nombre : `${src.name} · ${r.nombre}`).slice(0, 80);
      if (met.label !== label || met.unit !== r.unidad) this.store.updateTmMetric(m, key, { label, unit: r.unidad });
      this.labeled.add(id);
    }
  }

  async #ask(m, obj, timeoutMs = 8000) {
    if (!this.remote?.agentOnline(m)) throw new HttpErr(409, 'el agente del equipo no está conectado');
    if (!this.agentCan(m)) throw new HttpErr(409, 'el agente del equipo no soporta Protocolos: actualícelo (iit-agente ≥ 1.7)');
    if (/^proto_(bacnet|knx)_/.test(obj.type) && !this.agentCanBK(m)) throw new HttpErr(409, 'el agente del equipo no soporta BACnet ni KNX: actualícelo (iit-agente ≥ 1.8)');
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

  bacnetView(m, d, { client = false } = {}) {
    const rd = this.readingOf(m, 'bacnet', d.id);
    return {
      id: d.id, name: d.name, enabled: !!d.enabled, cov: !!d.cov,
      ...(client ? {} : { host: d.host, puerto: d.port, instancia: d.instance, intervalo: d.interval, aviso: rd?.aviso || '', covAt: rd?.cov || null }),
      ts: rd?.ts || null, error: rd?.error || '',
      objetos: d.objects.map((o) => ({
        clave: o.clave, nombre: o.nombre, unidad: o.unidad, tipo: o.tipo, escribible: o.escribible, valor: rd?.datos?.[o.clave] ?? null,
        ...(client ? {} : { instancia: o.instancia, prioridad: o.prioridad }),
      })),
    };
  }

  knxView(m, { client = false } = {}) {
    const k = this.knx(m);
    if (!k) return null;
    const rd = this.readingOf(m, 'knx', 'bus');
    const live = this.live.get(m)?.knx;
    return {
      enabled: !!k.enabled, conectado: !!(rd?.conectado ?? live?.conectado), ts: rd?.ts || null, error: rd?.error || live?.error || '',
      ...(client ? {} : { host: k.host, puerto: k.port, ia: rd?.ia || live?.ia || '', monitores: this.#monitorCount(m) }),
      direcciones: this.knxAddresses(m).filter((a) => !client || a.telemetry || a.writable).map((a) => ({
        ga: a.ga, nombre: a.name, unidad: a.unit, escribible: !!a.writable, dpt: a.dpt, valor: rd?.datos?.[a.clave] ?? null,
        ...(client ? {} : { clave: a.clave, telemetria: !!a.telemetry, leer: a.read_interval }),
      })),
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
        buses: this.buses(m).map((b) => ({
          id: b.id, nombre: b.name, puerto: b.port, baudios: b.baud, paridad: b.parity, datos: b.data_bits, parada: b.stop_bits, estado: l?.buses?.[b.id] || null,
          pasarela: b.gateway, pasarelaEstado: l?.pasarelas?.[b.id] || null,
        })),
        bacnetLocal: l?.bacnet || null,
      }),
      agentBK: this.agentCanBK(m),
      bacnet: this.bacnetDevices(m).map((d) => this.bacnetView(m, d, { client })),
      knx: this.knxView(m, { client }),
      equipos: this.devices(m).map((d) => this.deviceView(m, d, { client })),
      consultas: this.queries(m).map((q) => this.queryView(m, q, { client })),
    };
  }
}

const profilesView = () => Object.entries(PROFILES).map(([id, p]) => ({ id, nombre: p.nombre, serie: p.serie, unidad: p.unidad, transporte: p.transporte || 'rtu', registros: p.registros }));

/** a ≥ b en versiones x.y.z */
function verGte(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== pb[i]) return (pa[i] || 0) > pb[i]; }
  return true;
}

module.exports = { ProtocolosService, HttpErr, PROFILES, profilesView, FUNCS, BAUDS, FORMATS, normalizeBus, normalizeDevice, normalizeQuery, normalizeRegister, validHost: host, PORT_RE, FAIL_GRACE };
