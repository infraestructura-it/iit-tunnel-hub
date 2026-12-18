'use strict';
// Protocolos (v2.11): validación de BACnet/IP, KNX y la pasarela Modbus, catálogos (tipos de objeto,
// unidades BACnet, DPT de KNX) e importación de direcciones de grupo desde ETS (.knxproj o CSV).

const zlib = require('node:zlib');

class HttpErr extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new HttpErr(400, m);

const KEY_RE = /^[a-z0-9_]{1,24}$/;
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/;
const GA_RE = /^(\d{1,2})\/(\d)\/(\d{1,3})$/;
const MAX_BACNET = 16;
const MAX_OBJECTS = 32;
const MAX_KNX_ADDR = 1000;
const MAX_KNX_TM = 64;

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

function isLocalIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
const host = (v, field = 'host') => {
  const s = String(v ?? '').trim();
  if (!HOST_RE.test(s)) throw bad(`${field}: dirección IP o nombre inválido`);
  if (isLocalIPv4(s) === false) throw bad(`${field}: ${s} no es una dirección de la red local de la sede`);
  return s;
};

// ---------- BACnet ----------

const BAC_TYPES = {
  ai: 'Entrada analógica', ao: 'Salida analógica', av: 'Valor analógico',
  bi: 'Entrada binaria', bo: 'Salida binaria', bv: 'Valor binario',
  msi: 'Entrada multiestado', mso: 'Salida multiestado', msv: 'Valor multiestado',
};
const BAC_WRITABLE = new Set(['ao', 'av', 'bo', 'bv', 'mso', 'msv']);
// Unidades de ingeniería más comunes (número de la norma → texto)
const BAC_UNITS = {
  2: 'mA', 3: 'A', 5: 'V', 15: 'FP', 19: 'kWh', 27: 'Hz', 29: '%HR', 37: 'lx', 47: 'W', 48: 'kW', 53: 'Pa', 54: 'kPa', 55: 'bar',
  62: '°C', 63: 'K', 64: '°F', 71: 'h', 72: 'min', 73: 's', 95: '', 96: 'ppm', 98: '%', 104: 'rpm',
};
const BAC_PRIORITIES = { 8: 'Operador manual (8)', 10: '10', 12: '12', 14: '14', 16: 'Más baja (16)' };

function normalizeObject(o = {}, i = 0) {
  const where = `objeto ${i + 1}`;
  const clave = String(o.clave ?? '').trim().toLowerCase();
  if (!KEY_RE.test(clave)) throw bad(`${where}: clave de 1 a 24 letras minúsculas, números o _`);
  const tipo = String(o.tipo ?? '');
  if (!Object.hasOwn(BAC_TYPES, tipo)) throw bad(`${where}: tipo de objeto inválido`);
  const escribible = !!o.escribible;
  if (escribible && !BAC_WRITABLE.has(tipo)) throw bad(`${where}: las entradas (ai, bi, msi) no se escriben`);
  return {
    clave, nombre: text(o.nombre || clave, `${where}: nombre`, 40), tipo, instancia: intIn(o.instancia, `${where}: instancia`, 0, 4194302),
    unidad: text(o.unidad, `${where}: unidad`, 10), escribible, prioridad: escribible ? intIn(o.prioridad, `${where}: prioridad`, 8, 16, 8) : 8,
  };
}

function normalizeBacnetDevice(d = {}) {
  const objs = Array.isArray(d.objetos) ? d.objetos : [];
  if (objs.length > MAX_OBJECTS) throw bad(`máximo ${MAX_OBJECTS} objetos por equipo`);
  const out = {
    name: text(d.nombre ?? d.name, 'nombre', 40, { required: true }), host: host(d.host),
    port: intIn(d.puerto, 'puerto', 1, 65535, 47808), instance: intIn(d.instancia, 'instancia del dispositivo', 0, 4194302),
    interval: intIn(d.intervalo, 'intervalo', 5, 3600, 60), cov: d.cov ? 1 : 0, enabled: d.activo === false ? 0 : 1,
    objects: objs.map((o, i) => normalizeObject(o, i)),
  };
  const seen = new Set();
  for (const o of out.objects) {
    if (seen.has(o.clave)) throw bad(`clave repetida: ${o.clave}`);
    seen.add(o.clave);
  }
  return out;
}

/** Destino de Who-Is: difusión general, difusión de la red local o un equipo puntual. */
function discoveryTarget(v) {
  const s = String(v ?? '255.255.255.255').trim() || '255.255.255.255';
  if (s === '255.255.255.255') return s;
  return host(s, 'destino');
}

// ---------- KNX ----------

// DPT admitidos: nombre y unidad sugerida
const KNX_DPTS = {
  '1.001': ['Encender / apagar', ''], '1.002': ['Booleano', ''], '1.003': ['Habilitar', ''], '1.008': ['Subir / bajar', ''],
  '1.009': ['Abrir / cerrar', ''], '1.010': ['Arrancar / parar', ''], '1.018': ['Ocupación', ''], '1.019': ['Ventana / puerta', ''],
  '3.007': ['Control de dimmer', ''], '3.008': ['Control de persiana', ''],
  '5.001': ['Porcentaje (0–100 %)', '%'], '5.003': ['Ángulo', '°'], '5.004': ['Porcentaje (0–255)', '%'], '5.010': ['Contador 8 bits', ''],
  '6.010': ['Contador con signo 8 bits', ''], '7.001': ['Pulsos 16 bits', ''], '7.600': ['Temperatura de color', 'K'],
  '8.001': ['Contador con signo 16 bits', ''],
  '9.001': ['Temperatura', '°C'], '9.004': ['Iluminancia', 'lx'], '9.005': ['Velocidad del viento', 'm/s'], '9.006': ['Presión', 'Pa'],
  '9.007': ['Humedad', '%'], '9.008': ['Calidad del aire', 'ppm'], '9.020': ['Tensión', 'mV'], '9.021': ['Corriente', 'mA'], '9.024': ['Potencia', 'kW'],
  '12.001': ['Contador 32 bits', ''], '13.001': ['Contador con signo 32 bits', ''], '13.010': ['Energía activa', 'Wh'], '13.013': ['Energía activa', 'kWh'],
  '14.019': ['Corriente', 'A'], '14.027': ['Tensión', 'V'], '14.033': ['Frecuencia', 'Hz'], '14.056': ['Potencia', 'W'], '14.068': ['Temperatura', '°C'],
  '17.001': ['Número de escena', ''], '18.001': ['Control de escena', ''], '20.102': ['Modo HVAC', ''],
};
// tipo principal sin subtipo (p. ej. "DPT-9" de ETS) → subtipo por defecto
const KNX_MAIN_DEFAULT = { 1: '1.001', 3: '3.007', 5: '5.010', 6: '6.010', 7: '7.001', 8: '8.001', 9: '9.001', 12: '12.001', 13: '13.001', 14: '14.056', 17: '17.001', 18: '18.001', 20: '20.102' };

function gaText(n) { return `${(n >> 11) & 31}/${(n >> 8) & 7}/${n & 255}`; }
function normalizeGA(v) {
  const s = String(v ?? '').trim();
  const m = GA_RE.exec(s);
  if (!m || Number(m[1]) > 31 || Number(m[2]) > 7 || Number(m[3]) > 255) throw bad(`dirección de grupo inválida: ${s.slice(0, 20)} (use principal/intermedia/sub, p. ej. 1/2/3)`);
  if (s === '0/0/0') throw bad('la dirección 0/0/0 no se usa');
  return `${Number(m[1])}/${Number(m[2])}/${Number(m[3])}`;
}
/** "DPST-9-1", "DPT-9", "9.001", "9.1" → "9.001" (o null si no está admitido). */
function normalizeDpt(v) {
  const s = String(v ?? '').trim().split(/\s+/)[0];
  let m = /^DPST-(\d+)-(\d+)$/i.exec(s) || /^(\d+)\.(\d+)$/.exec(s);
  if (m) {
    const k = `${Number(m[1])}.${String(Number(m[2])).padStart(3, '0')}`;
    if (Object.hasOwn(KNX_DPTS, k)) return k;
    return KNX_MAIN_DEFAULT[Number(m[1])] || null; // subtipo desconocido de un tipo conocido: mismo formato
  }
  m = /^DPT-(\d+)$/i.exec(s) || /^(\d+)$/.exec(s);
  if (m) return KNX_MAIN_DEFAULT[Number(m[1])] || null;
  return null;
}
const gaKey = (ga) => `g${ga.replace(/\//g, '_')}`;

function normalizeKnx(k = {}) {
  return { host: host(k.host), port: intIn(k.puerto, 'puerto', 1, 65535, 3671), enabled: k.activo === false ? 0 : 1 };
}

function normalizeKnxAddress(a = {}, i = 0) {
  const where = `dirección ${i + 1}`;
  const ga = normalizeGA(a.ga);
  const dpt = normalizeDpt(a.dpt);
  if (!dpt) throw bad(`${where} (${ga}): tipo de dato (DPT) no soportado`);
  const clave = String(a.clave || gaKey(ga)).trim().toLowerCase();
  if (!KEY_RE.test(clave)) throw bad(`${where}: clave de 1 a 24 letras minúsculas, números o _`);
  const leer = intIn(a.leer, `${where}: leer cada`, 0, 86400, 0);
  if (leer && leer < 30) throw bad(`${where}: leer cada 30 s como mínimo (o 0 para solo escuchar)`);
  return {
    ga, name: text(a.nombre || ga, `${where}: nombre`, 60), dpt, unit: text(a.unidad ?? KNX_DPTS[dpt][1], `${where}: unidad`, 10),
    clave, writable: a.escribible ? 1 : 0, telemetry: a.telemetria ? 1 : 0, read_interval: leer,
  };
}

// ---------- pasarela Modbus TCP → RTU ----------

function cidr(s) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(String(s).trim());
  if (!m || isLocalIPv4(m[1]) !== true || (m[2] !== undefined && Number(m[2]) > 32)) throw bad(`IP permitida inválida o fuera de la red local: ${String(s).slice(0, 40)}`);
  return m[2] !== undefined ? `${m[1]}/${Number(m[2])}` : m[1];
}

/** Pasarela de un bus. Por defecto solo en el propio equipo y en solo lectura. */
function normalizeGateway(g) {
  if (!g || !g.activo) return null;
  const acceso = g.acceso === 'red' ? 'red' : 'equipo';
  const lista = (Array.isArray(g.permitidas) ? g.permitidas : String(g.permitidas ?? '').split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (lista.length > 16) throw bad('máximo 16 IP o redes permitidas');
  const permitidas = lista.map(cidr);
  if (acceso === 'red' && !permitidas.length) throw bad('el acceso desde la red exige la lista de IP permitidas (p. ej. la del SCADA)');
  return { activo: true, puerto: intIn(g.puerto, 'puerto de la pasarela', 1024, 65535, 5020), acceso, permitidas: acceso === 'red' ? permitidas : [], soloLectura: g.soloLectura !== false };
}

// ---------- importar desde ETS ----------

function xmlDecode(s) {
  return String(s).replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'amp') return '&'; if (k === 'quot') return '"'; if (k === 'apos') return "'";
    const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : '';
  });
}
const clean = (s) => xmlDecode(s).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

/** Lee un ZIP (sin dependencias). Devuelve { nombre → () => Buffer }. */
function readZip(buf) {
  const MAX_OUT = 64 * 1024 * 1024;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad('el archivo no es un proyecto ETS válido (.knxproj)');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < total && n < 5000; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad('proyecto ETS dañado');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + elen + clen;
    out.set(name, () => {
      if (flags & 1) throw new HttpErr(422, 'el proyecto está protegido con contraseña: en ETS exporte las direcciones de grupo como CSV e impórtelas');
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad('proyecto ETS dañado');
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.slice(start, start + csize);
      if (usize > MAX_OUT) throw bad('el proyecto es demasiado grande');
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_OUT });
      if (method === 99) throw new HttpErr(422, 'el proyecto está protegido con contraseña: en ETS exporte las direcciones de grupo como CSV e impórtelas');
      throw bad(`compresión no soportada (${method})`);
    });
  }
  return out;
}

function parseProjectXml(xml) {
  const out = [];
  const re = /<GroupAddress\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < 5000) {
    const attrs = {};
    for (const a of m[1].matchAll(/([A-Za-z_:][\w.:-]*)="([^"]*)"/g)) attrs[a[1]] = a[2];
    const n = Number(attrs.Address);
    if (!Number.isInteger(n) || n < 1 || n > 65535) continue;
    out.push({ ga: gaText(n), nombre: clean(attrs.Name || ''), dptOriginal: (attrs.DatapointType || '').split(/\s+/)[0] });
  }
  return out;
}

function parseCsv(textIn) {
  const t = textIn.replace(/^\uFEFF/, '');
  const first = t.split(/\r?\n/, 1)[0] || '';
  const sep = [';', '\t', ','].map((c) => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < t.length && rows.length < 20000; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const head = (rows[0] || []).map((h) => h.trim().toLowerCase());
  const idx = (...names) => head.findIndex((h) => names.includes(h));
  let iName = idx('group name', 'name', 'nombre', 'nombre del grupo');
  let iAddr = idx('address', 'dirección', 'direccion', 'group address');
  let iDpt = idx('datapointtype', 'datapoint type', 'dpt', 'tipo de dato');
  let startRow = 1;
  if (iAddr < 0) { // sin cabecera: formato "nombre;dirección;…" de ETS
    iName = 0; iAddr = 1; iDpt = -1; startRow = 0;
  }
  const out = [];
  for (const r of rows.slice(startRow)) {
    const ga = String(r[iAddr] || '').trim();
    if (!GA_RE.test(ga)) continue; // filas de grupos principal/intermedio ("1/-/-")
    let dpt = iDpt >= 0 ? String(r[iDpt] || '').trim() : '';
    if (!dpt) dpt = (r.find((x) => /^DPS?T-\d+/i.test(String(x).trim())) || '').trim();
    out.push({ ga, nombre: clean(r[iName] || ''), dptOriginal: dpt });
    if (out.length >= 5000) break;
  }
  return out;
}

/** Importa direcciones de grupo de ETS. Devuelve [{ga, nombre, dpt|null, dptOriginal}] sin guardar nada. */
function importEts(name, buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw bad('archivo vacío');
  if (buf.length > 20 * 1024 * 1024) throw bad('archivo de más de 20 MB');
  let rows;
  if (buf.readUInt32LE(0) === 0x04034b50) {
    let entries = readZip(buf);
    let key = [...entries.keys()].find((k) => /^P-[0-9A-F]{4}\/0\.xml$/i.test(k));
    if (!key) {
      const inner = [...entries.keys()].find((k) => /^P-[0-9A-F]{4}\.zip$/i.test(k));
      if (inner) {
        entries = readZip(entries.get(inner)());
        key = [...entries.keys()].find((k) => /(^|\/)0\.xml$/i.test(k));
      }
    }
    if (!key) throw bad('no se encontró el proyecto dentro del archivo (.knxproj de ETS 4, 5 o 6)');
    rows = parseProjectXml(entries.get(key)().toString('utf8'));
  } else {
    if (buf.includes(0)) throw bad('el archivo no es un CSV de texto ni un .knxproj');
    rows = parseCsv(buf.toString('utf8'));
  }
  if (!rows.length) throw bad(`no se encontraron direcciones de grupo en ${String(name || 'el archivo').slice(0, 60)}`);
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.ga) && seen.add(r.ga)).map((r) => ({ ...r, dpt: normalizeDpt(r.dptOriginal) }));
}

const catalogs = () => ({
  bacnetTipos: BAC_TYPES, bacnetEscribibles: [...BAC_WRITABLE], bacnetUnidades: BAC_UNITS, bacnetPrioridades: BAC_PRIORITIES,
  knxDpts: Object.fromEntries(Object.entries(KNX_DPTS).map(([k, [n, u]]) => [k, { nombre: n, unidad: u }])),
});

module.exports = {
  HttpErr, BAC_TYPES, BAC_WRITABLE, BAC_UNITS, KNX_DPTS, MAX_BACNET, MAX_OBJECTS, MAX_KNX_ADDR, MAX_KNX_TM,
  normalizeBacnetDevice, normalizeObject, discoveryTarget, normalizeKnx, normalizeKnxAddress, normalizeGA, normalizeDpt, gaKey, gaText,
  normalizeGateway, importEts, parseCsv, parseProjectXml, readZip, catalogs, isLocalIPv4,
};
