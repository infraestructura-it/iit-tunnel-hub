'use strict';
// Matter / Thread (v2.9): dispositivos Matter (Wi-Fi, Ethernet o Thread) de cada sede, a través de la
// Raspberry del sitio. Se activa por equipo, solo donde hace falta.
//
// En la Raspberry corren el controlador Matter certificado (matterjs-server, Open Home Foundation, en
// 127.0.0.1:5580) y, si la sede usa Thread, el OpenThread Border Router con un dongle 802.15.4. Ambos los
// deja el instalador `clientes/iit-matter.sh`. El agente iit-agente ≥ 1.6 se conecta al controlador local,
// le pasa al hub el estado de los dispositivos ("matter_estado", con los atributos de los clusters que el
// hub entiende) y ejecuta las órdenes ("matter_comisionar", "matter_comando", "matter_quitar", "matter_wifi").
//
// El hub NUNCA manda comandos libres: la API solo acepta acciones conocidas (encender, apagar, alternar,
// nivel) sobre capacidades que el dispositivo anunció; aquí se traducen al cluster y comando Matter.
// Las lecturas entran a Telemetría como iit/<id>/matter (matter.n<nodo>.<campo>): historial, gráficas,
// umbrales, alertas y Tablero sin código aparte.

const now = () => Math.floor(Date.now() / 1000);

class HttpErr extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new HttpErr(400, m);

const MAX_NODES = 100;          // dispositivos por sede
const UNAVAILABLE_GRACE = 120;  // s sin responder antes de avisar
const INGEST_EVERY = 5_000;     // ms: como mucho una lectura a Telemetría cada 5 s por sede
const STATE_EVERY = 500;        // ms: como mucho dos estados por segundo por agente

// ---------- clusters que el hub entiende ----------

// cluster → atributos que el agente reenvía (el resto no viaja). Debe coincidir con agente/matter.go.
const ATTRS = {
  6: [0],              // OnOff
  8: [0],              // LevelControl (CurrentLevel 0–254)
  40: [1, 3, 5, 10, 15], // BasicInformation: fabricante, producto, nombre, versión, serie
  47: [12],            // PowerSource: batería (BatPercentRemaining, medios %)
  53: [1],             // ThreadNetworkDiagnostics: rol en la red
  54: [4],             // WiFiNetworkDiagnostics: RSSI
  55: [0],             // EthernetNetworkDiagnostics
  57: [1, 3, 5],       // BridgedDeviceBasicInformation (dispositivos detrás de un puente)
  69: [0],             // BooleanState (contacto)
  144: [4, 5, 8],      // ElectricalPowerMeasurement: voltaje (mV), corriente (mA), potencia (mW)
  145: [1],            // ElectricalEnergyMeasurement: energía importada (mWh)
  257: [0],            // DoorLock: estado
  513: [0, 17, 18],    // Thermostat: temperatura local, consignas frío/calor
  1024: [0],           // IlluminanceMeasurement
  1026: [0],           // TemperatureMeasurement
  1027: [0],           // PressureMeasurement
  1029: [0],           // RelativeHumidityMeasurement
  1030: [0],           // OccupancySensing
  1037: [0],           // CarbonDioxideConcentrationMeasurement
  1066: [0],           // Pm25ConcentrationMeasurement
};

// Capacidades: campo de telemetría, etiqueta, unidad y cómo leer el valor
const CAPS = {
  onoff: { cluster: 6, attr: 0, label: 'Encendido', unit: '', read: (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : null), control: true },
  nivel: { cluster: 8, attr: 0, label: 'Nivel', unit: '%', read: (v) => (Number.isFinite(v) ? Math.round((v / 254) * 100) : null), control: true },
  temperatura: { cluster: 1026, attr: 0, label: 'Temperatura', unit: '°C', read: (v) => (Number.isFinite(v) ? v / 100 : null) },
  humedad: { cluster: 1029, attr: 0, label: 'Humedad', unit: '%', read: (v) => (Number.isFinite(v) ? v / 100 : null) },
  presion: { cluster: 1027, attr: 0, label: 'Presión', unit: 'hPa', read: (v) => (Number.isFinite(v) ? v : null) },
  luz: { cluster: 1024, attr: 0, label: 'Luz', unit: 'lx', read: (v) => (Number.isFinite(v) ? (v <= 0 ? 0 : Math.round(10 ** ((v - 1) / 10000))) : null) },
  ocupacion: { cluster: 1030, attr: 0, label: 'Presencia', unit: '', read: (v) => (Number.isFinite(v) ? (v & 1) : null) },
  contacto: { cluster: 69, attr: 0, label: 'Contacto cerrado', unit: '', read: (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : null) },
  bateria: { cluster: 47, attr: 12, label: 'Batería', unit: '%', read: (v) => (Number.isFinite(v) ? Math.round(v / 2) : null) },
  voltaje: { cluster: 144, attr: 4, label: 'Voltaje', unit: 'V', read: (v) => (Number.isFinite(v) ? Math.round(v / 10) / 100 : null) },
  corriente: { cluster: 144, attr: 5, label: 'Corriente', unit: 'A', read: (v) => (Number.isFinite(v) ? Math.round(v) / 1000 : null) },
  potencia: { cluster: 144, attr: 8, label: 'Potencia', unit: 'W', read: (v) => (Number.isFinite(v) ? Math.round(v / 10) / 100 : null) },
  energia: { cluster: 145, attr: 1, label: 'Energía', unit: 'kWh', read: (v) => energyKwh(v) },
  cerradura: { cluster: 257, attr: 0, label: 'Cerradura bloqueada', unit: '', read: (v) => (v === 1 ? 1 : v === 2 ? 0 : null) },
  termostato: { cluster: 513, attr: 0, label: 'Temperatura (termostato)', unit: '°C', read: (v) => (Number.isFinite(v) ? v / 100 : null) },
  co2: { cluster: 1037, attr: 0, label: 'CO₂', unit: 'ppm', read: (v) => (Number.isFinite(v) ? Math.round(v) : null) },
  pm25: { cluster: 1066, attr: 0, label: 'PM2.5', unit: 'µg/m³', read: (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null) },
};

/** Energía (struct EnergyMeasurementStruct): {energy} o {"0": …} según el servidor; mWh → kWh. */
function energyKwh(v) {
  if (v == null) return null;
  const e = typeof v === 'object' ? (v.energy ?? v['0'] ?? v[0]) : v;
  const n = Number(e);
  return Number.isFinite(n) ? Math.round(n / 1000) / 1000 : null;
}

const THREAD_ROLES = { 2: 'dispositivo dormido', 3: 'dispositivo final', 4: 'router elegible', 5: 'router', 6: 'líder' };

const PATH_RE = /^(\d{1,5})\/(\d{1,7})\/(\d{1,7})$/;

/** Atributos de un nodo agrupados por extremo (endpoint): { ep: { 'cluster/attr': valor } }. */
function byEndpoint(attrs = {}) {
  const out = new Map();
  for (const [k, v] of Object.entries(attrs || {})) {
    const m = PATH_RE.exec(k);
    if (!m) continue;
    const ep = Number(m[1]);
    if (!out.has(ep)) out.set(ep, {});
    out.get(ep)[`${m[2]}/${m[3]}`] = v;
  }
  return out;
}

const str = (v, max = 60) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max) : '');

/**
 * Interpreta un nodo: datos del equipo, transporte y capacidades por extremo.
 * caps: [{ key, tipo, ep, valor, label, unit, control, nombre }] — `key` es el campo de telemetría.
 */
function interpret(node) {
  const eps = byEndpoint(node?.atributos || node?.attributes);
  const root = eps.get(0) || {};
  const info = {
    vendor: str(root['40/1']), product: str(root['40/3']), label: str(root['40/5']),
    version: str(root['40/10'], 32), serial: str(root['40/15'], 40),
  };
  let transport = '';
  let detail = '';
  if (Object.keys(root).some((k) => k.startsWith('53/'))) { transport = 'thread'; detail = THREAD_ROLES[root['53/1']] || ''; }
  else if (Object.keys(root).some((k) => k.startsWith('54/'))) { transport = 'wifi'; detail = Number.isFinite(root['54/4']) ? `${root['54/4']} dBm` : ''; }
  else if (Object.keys(root).some((k) => k.startsWith('55/'))) transport = 'ethernet';

  const found = [];
  for (const [ep, a] of [...eps].sort((x, y) => x[0] - y[0])) {
    const bridged = str(a['57/5']) || str(a['57/3']);
    for (const [tipo, c] of Object.entries(CAPS)) {
      const k = `${c.cluster}/${c.attr}`;
      if (!(k in a)) continue;
      // la batería se informa una vez por nodo (suele estar en el extremo 0 o 1)
      if (tipo === 'bateria' && found.some((f) => f.tipo === 'bateria')) continue;
      found.push({ tipo, ep, valor: c.read(a[k]), label: c.label, unit: c.unit, control: !!c.control, nombre: bridged });
    }
  }
  // campo de telemetría: el tipo; si se repite en varios extremos (p. ej. interruptor doble), con el extremo
  const count = {};
  for (const f of found) count[f.tipo] = (count[f.tipo] || 0) + 1;
  const caps = found.map((f) => ({ ...f, key: count[f.tipo] > 1 ? `${f.tipo}_${f.ep}` : f.tipo }));
  return { ...info, transport, transportDetail: detail, bridge: !!node?.puente, caps };
}

/** Acción pedida por la API → comando Matter. Solo lo conocido; lo demás, 400. */
function commandFor(cap, action, value) {
  if (cap.tipo === 'onoff') {
    const name = { on: 'On', off: 'Off', toggle: 'Toggle' }[action];
    if (!name) throw bad('acción: on, off o toggle');
    return { cluster: 6, comando: name, payload: {} };
  }
  if (cap.tipo === 'nivel') {
    if (action !== 'nivel') throw bad('acción: nivel (0–100)');
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw bad('nivel: un número entre 0 y 100');
    return { cluster: 8, comando: 'MoveToLevelWithOnOff', payload: { level: Math.round((n / 100) * 254), transitionTime: 0, optionsMask: 0, optionsOverride: 0 } };
  }
  throw bad('ese dato del dispositivo solo se puede leer');
}

/** Código de emparejamiento: QR (MT:…) o código manual de 11 o 21 dígitos (con o sin guiones). */
function normalizeCode(code) {
  const s = String(code ?? '').trim();
  if (/^MT:[0-9A-Z.\-]{10,250}$/.test(s)) return s;
  const d = s.replace(/[\s-]/g, '');
  if (/^\d{11}$/.test(d) || /^\d{21}$/.test(d)) return d;
  throw bad('código de emparejamiento inválido: use el texto del QR (MT:…) o el código de 11 dígitos');
}

const nodeId = (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw bad('dispositivo inválido');
  return n;
};

class MatterService {
  constructor({ store, remote, telemetry = null, notify = () => {}, log = console }) {
    Object.assign(this, { store, db: store.db, remote, telemetry, notify, log });
    this.live = new Map();     // máquina → { at, conectado, error, servidor, thread, nodos: Map(id → nodo) }
    this.labeled = new Set();
    this.lastIngest = new Map();
    this.lastState = new Map();
    this.down = new Map();     // `${máquina}:${nodo}` → { since, notified }
    this.stats = { estados: 0, ordenes: 0, comisionados: 0 };
    this.#schema();
  }

  #schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS matter_sites (
        machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        enabled    INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS matter_devices (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        node_id    INTEGER NOT NULL,
        name       TEXT NOT NULL DEFAULT '',           -- nombre puesto en el hub
        vendor     TEXT NOT NULL DEFAULT '',
        product    TEXT NOT NULL DEFAULT '',
        transport  TEXT NOT NULL DEFAULT '',           -- thread | wifi | ethernet
        caps       TEXT NOT NULL DEFAULT '[]',          -- tipos que anunció (para la vista sin agente)
        available  INTEGER NOT NULL DEFAULT 0,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        PRIMARY KEY (machine_id, node_id)
      );
    `);
  }

  // ---------- datos ----------

  site(machineId) { return this.db.prepare('SELECT * FROM matter_sites WHERE machine_id = ?').get(machineId) || null; }
  enabled(machineId) { return !!this.site(machineId)?.enabled; }
  sites() { return this.db.prepare('SELECT * FROM matter_sites').all(); }
  devices(machineId) { return this.db.prepare('SELECT * FROM matter_devices WHERE machine_id = ? ORDER BY name, node_id').all(machineId); }
  device(machineId, node) { return this.db.prepare('SELECT * FROM matter_devices WHERE machine_id = ? AND node_id = ?').get(machineId, Number(node)) || null; }

  setEnabled(machineId, on) {
    const t = now();
    this.db.prepare(`INSERT INTO matter_sites (machine_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (machine_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`).run(machineId, on ? 1 : 0, t, t);
    if (!on) this.live.delete(machineId);
    this.push(machineId);
  }

  rename(machineId, node, name) {
    const s = String(name ?? '').trim();
    if (s.length > 60) throw bad('nombre: máximo 60 caracteres');
    if (/[\u0000-\u001f<>]/.test(s)) throw bad('nombre: caracteres no permitidos');
    const d = this.device(machineId, node);
    if (!d) throw new HttpErr(404, 'ese dispositivo no está en la sede');
    this.db.prepare('UPDATE matter_devices SET name = ? WHERE machine_id = ? AND node_id = ?').run(s, machineId, d.node_id);
    for (const k of [...this.labeled]) if (k.startsWith(`${machineId}\nmatter.n${d.node_id}.`)) this.labeled.delete(k);
    return this.device(machineId, d.node_id);
  }

  // ---------- agente ----------

  agentCan(machineId) {
    const a = this.remote?.agentInfo(machineId);
    return !!(a && a.caps.includes('matter'));
  }

  /** Enciende o apaga el cliente Matter del agente según el panel. */
  push(machineId) {
    if (!this.agentCan(machineId)) return false;
    return this.remote.agentSend(machineId, { type: 'matter_config', matter: { activo: this.enabled(machineId) } });
  }

  onHello(machineId) { if (this.agentCan(machineId)) this.push(machineId); }

  onDisconnect(machineId) {
    const l = this.live.get(machineId);
    if (l) { l.conectado = false; l.agente = false; }
  }

  /** Estado que manda el agente: conexión con el controlador local y los nodos con sus atributos. */
  onAgentMessage(machineId, m) {
    if (!this.agentCan(machineId) || !this.enabled(machineId)) return;
    if (m.type !== 'matter_estado' || !m.matter || typeof m.matter !== 'object') return;
    const t0 = Date.now();
    if (t0 - (this.lastState.get(machineId) || 0) < STATE_EVERY) return;
    this.lastState.set(machineId, t0);
    this.stats.estados++;
    const s = m.matter;
    const t = now();
    const srv = s.servidor && typeof s.servidor === 'object' ? s.servidor : {};
    const nodos = new Map();
    for (const n of Array.isArray(s.nodos) ? s.nodos.slice(0, MAX_NODES) : []) {
      if (!n || !Number.isSafeInteger(n.id) || n.id < 1) continue;
      const atributos = {};
      for (const [k, v] of Object.entries(n.atributos && typeof n.atributos === 'object' ? n.atributos : {})) {
        const p = PATH_RE.exec(k);
        if (!p || !(ATTRS[p[2]] || []).includes(Number(p[3]))) continue; // solo lo que el hub entiende
        if (v !== null && typeof v === 'object' && JSON.stringify(v).length > 300) continue;
        atributos[k] = typeof v === 'string' ? v.slice(0, 120) : v;
      }
      nodos.set(n.id, { id: n.id, disponible: n.disponible !== false, puente: !!n.puente, atributos });
    }
    const th = s.thread && typeof s.thread === 'object' ? s.thread : null;
    this.live.set(machineId, {
      at: t, agente: true, conectado: !!s.conectado, error: s.error ? String(s.error).slice(0, 200) : '',
      servidor: { sdk: str(srv.sdk, 40), thread: !!srv.thread, wifi: !!srv.wifi, bluetooth: !!srv.bluetooth },
      thread: th ? { activo: !!th.activo, red: str(th.red, 40), canal: Number.isInteger(th.canal) ? th.canal : null, panid: str(th.panid, 10) } : null,
      nodos,
    });
    if (s.conectado) this.#sync(machineId, nodos, t);
  }

  /** Guarda los nodos vistos, avisa de los que dejan de responder y pasa las lecturas a Telemetría. */
  #sync(machineId, nodos, t) {
    const known = new Map(this.devices(machineId).map((d) => [d.node_id, d]));
    const datos = {};
    this.store.transaction(() => {
      for (const n of nodos.values()) {
        const v = interpret(n);
        const caps = JSON.stringify([...new Set(v.caps.map((c) => c.tipo))]);
        const d = known.get(n.id);
        if (!d) {
          if (known.size >= MAX_NODES) continue;
          this.db.prepare(`INSERT INTO matter_devices (machine_id, node_id, name, vendor, product, transport, caps, available, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(machineId, n.id, v.label || v.product || `Dispositivo ${n.id}`, v.vendor, v.product, v.transport, caps, n.disponible ? 1 : 0, t, t);
          known.set(n.id, this.device(machineId, n.id));
          this.store.event(machineId, 'matter_dispositivo_nuevo', `${v.label || v.product || 'Dispositivo'} (nodo ${n.id}${v.transport ? ' · ' + v.transport : ''})`, 0);
        } else {
          this.db.prepare(`UPDATE matter_devices SET vendor = COALESCE(NULLIF(?, ''), vendor), product = COALESCE(NULLIF(?, ''), product),
            transport = COALESCE(NULLIF(?, ''), transport), caps = ?, available = ?, last_seen = ? WHERE machine_id = ? AND node_id = ?`)
            .run(v.vendor, v.product, v.transport, caps, n.disponible ? 1 : 0, n.disponible ? t : d.last_seen, machineId, n.id);
        }
        this.#availability(machineId, known.get(n.id) || d, n.disponible, t);
        if (!n.disponible) continue;
        const vals = {};
        for (const c of v.caps) if (Number.isFinite(c.valor)) vals[c.key] = c.valor;
        if (Object.keys(vals).length) datos[`n${n.id}`] = vals;
      }
    });
    const last = this.lastIngest.get(machineId) || 0;
    if (this.telemetry && Object.keys(datos).length && Date.now() - last >= INGEST_EVERY) {
      this.lastIngest.set(machineId, Date.now());
      try {
        this.telemetry.ingest(machineId, `iit/${machineId}/matter`, JSON.stringify(datos), t);
        this.#labels(machineId, nodos);
      } catch (e) { this.log.error?.(`matter → telemetría: ${e.message}`); }
    }
  }

  #availability(machineId, d, available, t) {
    if (!d) return;
    const k = `${machineId}:${d.node_id}`;
    const st = this.down.get(k);
    const name = d.name || `Dispositivo ${d.node_id}`;
    const machine = this.store.getMachine(machineId);
    if (!available) {
      if (!st) { this.down.set(k, { since: t, notified: false }); return; }
      if (!st.notified && t - st.since >= UNAVAILABLE_GRACE) {
        st.notified = true;
        this.store.event(machineId, 'matter_sin_respuesta', name, 0);
        this.notify({ type: 'matter_alert', at: t, machine, text: `🔌 ${name} (Matter) no responde en ${machine?.name || machineId}` });
      }
    } else if (st) {
      this.down.delete(k);
      if (st.notified) {
        this.store.event(machineId, 'matter_responde', name, 0);
        this.notify({ type: 'matter_ok', at: t, machine, text: `✅ ${name} (Matter) volvió a responder en ${machine?.name || machineId}` });
      }
    }
  }

  #labels(machineId, nodos) {
    for (const n of nodos.values()) {
      const d = this.device(machineId, n.id);
      const name = d?.name || `Dispositivo ${n.id}`;
      for (const c of interpret(n).caps) {
        const key = `matter.n${n.id}.${c.key}`;
        const id = `${machineId}\n${key}`;
        if (this.labeled.has(id)) continue;
        const m = this.store.getTmMetric(machineId, key);
        if (!m) continue;
        const label = `${c.nombre || name} · ${c.label}${c.key !== c.tipo ? ` ${c.ep}` : ''}`.slice(0, 80);
        if (m.label !== label || (c.unit && !m.unit)) this.store.updateTmMetric(machineId, key, { label, ...(c.unit && !m.unit ? { unit: c.unit } : {}) });
        this.labeled.add(id);
      }
    }
  }

  /** Petición al agente; error del agente → 502 con su mensaje, sin agente → 409. */
  async #ask(machineId, obj, timeoutMs) {
    if (!this.enabled(machineId)) throw new HttpErr(409, 'Matter no está activado en este equipo');
    if (!this.remote?.agentOnline(machineId)) throw new HttpErr(409, 'el agente del equipo no está conectado');
    if (!this.agentCan(machineId)) throw new HttpErr(409, 'el agente del equipo no soporta Matter: actualícelo (iit-agente ≥ 1.6)');
    const l = this.live.get(machineId);
    if (l && !l.conectado) throw new HttpErr(409, `el controlador Matter de la Raspberry no responde${l.error ? ': ' + l.error : ''}`);
    const r = await this.remote.agentRequest(machineId, obj, timeoutMs);
    if (r.type !== 'matter_ok') throw new HttpErr(502, r.message || 'el equipo no pudo hacerlo');
    return r.matter ?? null;
  }

  /** Empareja un dispositivo nuevo con su código (QR o manual). Tarda: Bluetooth, red y certificados. */
  async commission(machineId, code, networkOnly = false) {
    const codigo = normalizeCode(code);
    const r = await this.#ask(machineId, { type: 'matter_comisionar', matter: { codigo, soloRed: !!networkOnly } }, 150_000);
    this.stats.comisionados++;
    const id = Number(r?.nodo ?? r?.node_id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  async remove(machineId, node) {
    const d = this.device(machineId, nodeId(node));
    if (!d) throw new HttpErr(404, 'ese dispositivo no está en la sede');
    await this.#ask(machineId, { type: 'matter_quitar', matter: { nodo: d.node_id } }, 30_000);
    this.db.prepare('DELETE FROM matter_devices WHERE machine_id = ? AND node_id = ?').run(machineId, d.node_id);
    this.live.get(machineId)?.nodos.delete(d.node_id);
    this.down.delete(`${machineId}:${d.node_id}`);
    return d;
  }

  /** Credenciales Wi-Fi para emparejar dispositivos Matter por Wi-Fi. El hub no las guarda. */
  async wifi(machineId, ssid, password) {
    const s = String(ssid ?? '');
    const p = String(password ?? '');
    if (!s || s.length > 32) throw bad('ssid: entre 1 y 32 caracteres');
    if (p.length > 64) throw bad('clave: máximo 64 caracteres');
    if (/[\u0000-\u001f]/.test(s + p)) throw bad('caracteres no permitidos');
    await this.#ask(machineId, { type: 'matter_wifi', matter: { ssid: s, clave: p } }, 20_000);
  }

  /** Acción sobre una capacidad (encender, apagar, alternar, nivel). */
  async act(machineId, node, ep, action, value) {
    const id = nodeId(node);
    if (!this.enabled(machineId)) throw new HttpErr(409, 'Matter no está activado en este equipo');
    const n = this.live.get(machineId)?.nodos.get(id);
    if (!n) throw new HttpErr(404, 'ese dispositivo no está disponible ahora');
    if (!n.disponible) throw new HttpErr(409, 'el dispositivo no responde');
    const endpoint = Number(ep);
    const want = action === 'nivel' ? 'nivel' : 'onoff';
    const cap = interpret(n).caps.find((c) => c.ep === endpoint && c.tipo === want);
    if (!cap) throw bad('ese extremo del dispositivo no tiene esa función');
    const c = commandFor(cap, action, value);
    this.stats.ordenes++;
    await this.#ask(machineId, { type: 'matter_comando', matter: { nodo: id, endpoint, cluster: c.cluster, comando: c.comando, payload: c.payload } }, 15_000);
    // reflejo inmediato (el agente confirma con el siguiente estado)
    if (cap.tipo === 'onoff') {
      const k = `${endpoint}/6/0`;
      n.atributos[k] = action === 'toggle' ? !n.atributos[k] : action === 'on';
    } else n.atributos[`${endpoint}/8/0`] = c.payload.level;
    return this.deviceView(machineId, this.device(machineId, id), n);
  }

  // ---------- vistas ----------

  deviceView(machineId, d, n = this.live.get(machineId)?.nodos.get(d?.node_id), { client = false } = {}) {
    const v = n ? interpret(n) : null;
    const caps = v ? v.caps : JSON.parse(d?.caps || '[]').map((tipo) => ({ tipo, key: tipo, ep: null, valor: null, label: CAPS[tipo]?.label || tipo, unit: CAPS[tipo]?.unit || '', control: !!CAPS[tipo]?.control, nombre: '' }));
    return {
      node: d?.node_id ?? n?.id, name: d?.name || v?.label || v?.product || `Dispositivo ${n?.id}`,
      vendor: d?.vendor || v?.vendor || '', product: d?.product || v?.product || '',
      transport: v?.transport || d?.transport || '', transportDetail: v?.transportDetail || '',
      available: n ? n.disponible : false, live: !!n, lastSeen: d?.last_seen || null,
      caps: caps.map((c) => ({ key: c.key, tipo: c.tipo, ep: c.ep, value: c.valor, label: c.label, unit: c.unit, control: c.control, name: c.nombre || '' })),
      ...(client ? {} : { version: v?.version || '', serial: v?.serial || '', bridge: v?.bridge || false }),
    };
  }

  view(m, { client = false } = {}) {
    const l = this.live.get(m.id);
    const ag = this.remote?.agentInfo(m.id) || null;
    const rows = this.devices(m.id);
    const seen = new Set(rows.map((d) => d.node_id));
    const devices = rows.map((d) => this.deviceView(m.id, d, l?.nodos.get(d.node_id), { client }));
    // nodos que el agente informó pero aún no están guardados (llegan en el siguiente estado)
    for (const n of l?.nodos.values() || []) if (!seen.has(n.id)) devices.push(this.deviceView(m.id, null, n, { client }));
    return {
      machineId: m.id, name: m.name, client: m.client, enabled: this.enabled(m.id),
      agent: ag ? { online: true, version: ag.version, matter: ag.caps.includes('matter'), os: ag.os } : { online: false },
      server: l ? { connected: l.conectado, error: client ? '' : l.error, at: l.at, ...(client ? {} : { info: l.servidor, thread: l.thread }) } : null,
      devices,
    };
  }
}

module.exports = { MatterService, HttpErr, ATTRS, CAPS, interpret, commandFor, normalizeCode, byEndpoint, energyKwh, UNAVAILABLE_GRACE };
