'use strict';
// Control (v2.4): GPIO de las Raspberry a través del agente iit-agente ≥ 1.3.
//
// El hub guarda qué hace cada pin (gpio_pins) y qué sensores hay (gpio_sensors) y se lo manda al agente
// ("gpio_config") al conectarse y en cada cambio. El agente informa el estado cada CONTROL_SECONDS
// ("gpio_estado") y al instante los cambios de las entradas ("gpio_evento"). Accionar una salida es una
// petición con respuesta ("gpio_set"/"gpio_pulso" → "gpio_ok"/"gpio_error").
//
// Las lecturas (sensores, entradas/salidas 0/1, contadores) entran a Telemetría como iit/<id>/control:
// así tienen historial, gráficas, umbrales y alertas sin código aparte. Las entradas con "alerta"
// avisan por el monitor (gpio_alerta / gpio_ok).

const crypto = require('node:crypto');

const MODES = ['salida', 'entrada', 'contador'];
const PULLS = ['ninguno', 'arriba', 'abajo'];
const ALERTS = ['no', 'cambio', 'en_1', 'en_0'];
const OUT_KINDS = ['interruptor', 'pulsador'];
const IN_KINDS = ['contacto', 'puerta', 'movimiento', 'alarma', 'boton', 'nivel'];
const SENSORS = {
  ds18b20: { label: 'DS18B20 · temperatura (1-Wire)', bus: 'w1', fields: { temperatura: '°C' } },
  sht3x: { label: 'SHT3x · temperatura y humedad (I2C)', bus: 'i2c', fields: { temperatura: '°C', humedad: '%' }, addrs: [0x44, 0x45] },
  bme280: { label: 'BME280 / BMP280 · temperatura, humedad y presión (I2C)', bus: 'i2c', fields: { temperatura: '°C', humedad: '%', presion: 'hPa' }, addrs: [0x76, 0x77] },
  bh1750: { label: 'BH1750 · luz (I2C)', bus: 'i2c', fields: { luz: 'lx' }, addrs: [0x23, 0x5c] },
};
const FIELD_LABEL = { temperatura: 'Temperatura', humedad: 'Humedad', presion: 'Presión', luz: 'Luz' };
const PIN_MIN = 2;
const PIN_MAX = 27; // GPIO del cabezal de 40 pines (BCM 0 y 1 son la EEPROM del HAT)
const W1_RE = /^[0-9a-f]{2}-[0-9a-f]{12}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

class HttpErr extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new HttpErr(400, m);
const now = () => Math.floor(Date.now() / 1000);

function slug(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'sensor';
}

const text = (v, field, max) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw bad(`${field}: máximo ${max} caracteres`);
  if (/[\u0000-\u001f<>]/.test(s)) throw bad(`${field}: caracteres no permitidos`);
  return s;
};
const oneOf = (v, list, field, def) => {
  if (v === undefined || v === null || v === '') return def;
  if (!list.includes(v)) throw bad(`${field} debe ser uno de: ${list.join(', ')}`);
  return v;
};
const intIn = (v, field, min, max, def) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} debe ser un entero entre ${min} y ${max}`);
  return n;
};

/** Valida la configuración de un pin. `prev` = la fila actual (para cambios parciales). */
function normalizePin(pin, body = {}, prev = null) {
  const p = Number(pin);
  if (!Number.isInteger(p) || p < PIN_MIN || p > PIN_MAX) throw bad(`GPIO inválido: use ${PIN_MIN}–${PIN_MAX} (numeración BCM)`);
  const get = (k, col) => (body[k] !== undefined ? body[k] : prev ? prev[col] : undefined);
  const mode = oneOf(get('mode', 'mode'), MODES, 'modo', null);
  if (!mode) throw bad('falta el modo (salida, entrada o contador)');
  const out = {
    pin: p, mode,
    name: text(get('name', 'name'), 'nombre', 40) || `GPIO ${p}`,
    pull: oneOf(get('pull', 'pull'), PULLS, 'resistencia', mode === 'salida' ? 'ninguno' : 'arriba'),
    activeLow: !!(body.activeLow !== undefined ? body.activeLow : prev?.active_low),
    initial: intIn(get('initial', 'initial'), 'estado inicial', 0, 1, 0),
    debounceMs: intIn(get('debounceMs', 'debounce_ms'), 'antirrebote', 0, 1000, mode === 'salida' ? 0 : 20),
    kind: '', pulseMs: 0, confirm: true, alert: 'no', factor: null, unit: '',
    onText: text(get('onText', 'on_text'), 'texto en 1', 20),
    offText: text(get('offText', 'off_text'), 'texto en 0', 20),
  };
  if (mode === 'salida') {
    out.kind = oneOf(get('kind', 'kind'), OUT_KINDS, 'tipo', 'interruptor');
    out.pulseMs = out.kind === 'pulsador' ? intIn(get('pulseMs', 'pulse_ms') || 500, 'duración del pulso', 50, 10000, 500) : 0;
    out.confirm = body.confirm !== undefined ? !!body.confirm : prev ? !!prev.confirm : true;
    out.debounceMs = 0;
  } else if (mode === 'entrada') {
    out.kind = oneOf(get('kind', 'kind'), IN_KINDS, 'tipo', 'contacto');
    out.alert = oneOf(get('alert', 'alert'), ALERTS, 'alerta', 'no');
    out.initial = 0;
  } else {
    const f = get('factor', 'factor');
    out.factor = f === undefined || f === null || f === '' ? 1 : Number(f);
    if (!Number.isFinite(out.factor) || out.factor <= 0 || out.factor > 1e9) throw bad('pulsos por unidad debe ser un número mayor que 0');
    out.unit = text(get('unit', 'unit'), 'unidad', 12);
    out.initial = 0;
  }
  return out;
}

/** Valida un sensor nuevo o editado. */
function normalizeSensor(body = {}, prev = null) {
  const kind = prev ? prev.kind : oneOf(body.kind, Object.keys(SENSORS), 'tipo de sensor', null);
  if (!kind) throw bad('falta el tipo de sensor');
  const def = SENSORS[kind];
  let address = prev ? prev.address : String(body.address ?? '').trim().toLowerCase();
  let bus = prev ? prev.bus : 0;
  if (!prev) {
    if (def.bus === 'w1') {
      if (!W1_RE.test(address)) throw bad('id 1-Wire inválido (ej. 28-00000a1b2c3d)');
    } else {
      const n = /^0x[0-9a-f]{1,2}$/.test(address) ? parseInt(address, 16) : NaN;
      if (!(n >= 0x03 && n <= 0x77)) throw bad('dirección I2C inválida (ej. 0x76)');
      address = '0x' + n.toString(16).padStart(2, '0');
      bus = intIn(body.bus, 'bus I2C', 0, 9, 1);
    }
  }
  const name = text(body.name !== undefined ? body.name : prev?.name, 'nombre', 40) || def.label.split(' ·')[0];
  return { kind, address, bus, name };
}

const PIN_ITER = 60000;
const PIN_RE = /^\d{4,12}$/;

/** Valida el panel local. pin: undefined o '' conserva, null lo quita, '1234' lo cambia. */
function normalizeLocal(body = {}, prev = null) {
  const enabled = body.enabled !== undefined ? !!body.enabled : !!prev?.enabled;
  const port = intIn(body.port !== undefined ? body.port : prev?.port, 'puerto', 1024, 65535, 8085);
  const access = oneOf(body.access !== undefined ? body.access : prev?.access, ['equipo', 'red'], 'acceso', 'equipo');
  const mode = oneOf(body.mode !== undefined ? body.mode : prev?.mode, ['control', 'lectura'], 'modo', 'control');
  let pin = { salt: prev?.pin_salt || null, hash: prev?.pin_hash || null, iter: prev?.pin_iter || null };
  if (body.pin === null) pin = { salt: null, hash: null, iter: null };
  else if (body.pin !== undefined && body.pin !== '') {
    const p = String(body.pin);
    if (!PIN_RE.test(p)) throw bad('el PIN debe tener entre 4 y 12 dígitos');
    const salt = crypto.randomBytes(16);
    pin = { salt: salt.toString('hex'), hash: crypto.pbkdf2Sync(p, salt, PIN_ITER, 32, 'sha256').toString('hex'), iter: PIN_ITER };
  }
  if (enabled && access === 'red' && !pin.hash) throw bad('el acceso desde la red local exige un PIN');
  return { enabled, port, access, mode, pin };
}

class ControlService {
  constructor({ store, config = {}, remote, telemetry = null, notify = () => {}, log = console }) {
    this.store = store;
    this.db = store.db;
    this.remote = remote;
    this.telemetry = telemetry;
    this.notify = notify;
    this.log = log;
    this.interval = Math.max(5, Number(config.control?.seconds) || 15);
    this.live = new Map(); // máquina → { at, chip, pines, errores, sensores, sensErr }
    this.rates = new Map(); // `${máquina}:${pin}` → [{ts, n}] para pulsos por hora
    this.labeled = new Set();
    this.stats = { estados: 0, eventos: 0, ordenes: 0 };
    this.#schema();
  }

  #schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS gpio_pins (
        machine_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        pin         INTEGER NOT NULL,
        name        TEXT NOT NULL DEFAULT '',
        mode        TEXT NOT NULL,                     -- salida | entrada | contador
        pull        TEXT NOT NULL DEFAULT 'ninguno',   -- ninguno | arriba | abajo
        active_low  INTEGER NOT NULL DEFAULT 0,
        initial     INTEGER NOT NULL DEFAULT 0,        -- salidas: valor al arrancar el equipo
        debounce_ms INTEGER NOT NULL DEFAULT 0,
        kind        TEXT NOT NULL DEFAULT '',          -- interruptor | pulsador · contacto | puerta | …
        pulse_ms    INTEGER NOT NULL DEFAULT 0,
        confirm     INTEGER NOT NULL DEFAULT 1,        -- pedir confirmación al accionar
        alert       TEXT NOT NULL DEFAULT 'no',        -- entradas: no | cambio | en_1 | en_0
        factor      REAL,                              -- contadores: pulsos por unidad
        unit        TEXT NOT NULL DEFAULT '',
        on_text     TEXT NOT NULL DEFAULT '',
        off_text    TEXT NOT NULL DEFAULT '',
        value       INTEGER,                           -- último valor conocido
        count       INTEGER,                           -- contadores: pulsos informados por el agente
        count_base  INTEGER NOT NULL DEFAULT 0,        -- "poner en cero" sin tocar el agente
        changed_at  INTEGER,
        position    INTEGER NOT NULL DEFAULT 0,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (machine_id, pin)
      );
      -- Panel local del agente (v2.5): lo gobierna el hub. El PIN se guarda solo como PBKDF2-SHA256 con sal
      CREATE TABLE IF NOT EXISTS gpio_panels (
        machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        enabled    INTEGER NOT NULL DEFAULT 0,
        port       INTEGER NOT NULL DEFAULT 8085,
        access     TEXT NOT NULL DEFAULT 'equipo',     -- equipo (solo la pantalla de la Pi) | red (LAN)
        mode       TEXT NOT NULL DEFAULT 'control',    -- control | lectura
        pin_salt   TEXT,
        pin_hash   TEXT,
        pin_iter   INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gpio_sensors (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        id         TEXT NOT NULL,                      -- slug estable (clave de telemetría control.<id>.<campo>)
        kind       TEXT NOT NULL,
        address    TEXT NOT NULL,
        bus        INTEGER NOT NULL DEFAULT 1,
        name       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, id),
        UNIQUE (machine_id, kind, address, bus)
      );
    `);
  }

  // ---------- datos ----------

  pins(machineId) { return this.db.prepare('SELECT * FROM gpio_pins WHERE machine_id = ? ORDER BY position, pin').all(machineId); }
  pin(machineId, pin) { return this.db.prepare('SELECT * FROM gpio_pins WHERE machine_id = ? AND pin = ?').get(machineId, Number(pin)) || null; }
  sensors(machineId) { return this.db.prepare('SELECT * FROM gpio_sensors WHERE machine_id = ? ORDER BY created_at, id').all(machineId); }
  sensor(machineId, id) { return this.db.prepare('SELECT * FROM gpio_sensors WHERE machine_id = ? AND id = ?').get(machineId, String(id)) || null; }
  counts() {
    const out = new Map();
    for (const r of this.db.prepare('SELECT machine_id, COUNT(*) n FROM gpio_pins GROUP BY machine_id').all()) out.set(r.machine_id, { pins: r.n, sensors: 0 });
    for (const r of this.db.prepare('SELECT machine_id, COUNT(*) n FROM gpio_sensors GROUP BY machine_id').all()) {
      out.set(r.machine_id, { pins: out.get(r.machine_id)?.pins || 0, sensors: r.n });
    }
    return out;
  }

  savePin(machineId, p) {
    const prev = this.pin(machineId, p.pin);
    const keepValue = prev && prev.mode === p.mode;
    this.db.prepare(`INSERT INTO gpio_pins (machine_id, pin, name, mode, pull, active_low, initial, debounce_ms, kind, pulse_ms, confirm, alert, factor, unit, on_text, off_text, value, count, count_base, changed_at, position, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, pin) DO UPDATE SET name = excluded.name, mode = excluded.mode, pull = excluded.pull, active_low = excluded.active_low,
        initial = excluded.initial, debounce_ms = excluded.debounce_ms, kind = excluded.kind, pulse_ms = excluded.pulse_ms, confirm = excluded.confirm,
        alert = excluded.alert, factor = excluded.factor, unit = excluded.unit, on_text = excluded.on_text, off_text = excluded.off_text,
        value = excluded.value, count = excluded.count, count_base = excluded.count_base, changed_at = excluded.changed_at, updated_at = excluded.updated_at`)
      .run(machineId, p.pin, p.name, p.mode, p.pull, p.activeLow ? 1 : 0, p.initial, p.debounceMs, p.kind, p.pulseMs, p.confirm ? 1 : 0, p.alert,
        p.factor, p.unit, p.onText, p.offText, keepValue ? prev.value : null, keepValue ? prev.count : null, keepValue ? prev.count_base : 0,
        keepValue ? prev.changed_at : null, prev ? prev.position : p.pin, now());
    return this.pin(machineId, p.pin);
  }

  deletePin(machineId, pin) { return this.db.prepare('DELETE FROM gpio_pins WHERE machine_id = ? AND pin = ?').run(machineId, Number(pin)).changes > 0; }

  addSensor(machineId, s) {
    const dup = this.db.prepare('SELECT id FROM gpio_sensors WHERE machine_id = ? AND kind = ? AND address = ? AND bus = ?').get(machineId, s.kind, s.address, s.bus);
    if (dup) throw new HttpErr(409, `ese sensor ya está agregado (${dup.id})`);
    if (this.sensors(machineId).length >= 16) throw bad('máximo 16 sensores por equipo');
    const base = slug(s.name);
    let id = SLUG_RE.test(base) ? base : 'sensor';
    for (let i = 2; this.sensor(machineId, id); i++) id = `${base.slice(0, 20)}-${i}`;
    this.db.prepare('INSERT INTO gpio_sensors (machine_id, id, kind, address, bus, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(machineId, id, s.kind, s.address, s.bus, s.name, now());
    return this.sensor(machineId, id);
  }

  renameSensor(machineId, id, name) {
    this.db.prepare('UPDATE gpio_sensors SET name = ? WHERE machine_id = ? AND id = ?').run(name, machineId, id);
    // la etiqueta de sus métricas de telemetría sigue al nombre
    for (const [f] of Object.entries(SENSORS[this.sensor(machineId, id).kind].fields)) {
      this.labeled.delete(`${machineId}\ncontrol.${id}.${f}`);
    }
    return this.sensor(machineId, id);
  }

  panel(machineId) { return this.db.prepare('SELECT * FROM gpio_panels WHERE machine_id = ?').get(machineId) || null; }

  savePanel(machineId, l) {
    this.db.prepare(`INSERT INTO gpio_panels (machine_id, enabled, port, access, mode, pin_salt, pin_hash, pin_iter, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id) DO UPDATE SET enabled = excluded.enabled, port = excluded.port, access = excluded.access, mode = excluded.mode,
        pin_salt = excluded.pin_salt, pin_hash = excluded.pin_hash, pin_iter = excluded.pin_iter, updated_at = excluded.updated_at`)
      .run(machineId, l.enabled ? 1 : 0, l.port, l.access, l.mode, l.pin.salt, l.pin.hash, l.pin.iter, now());
    return this.panel(machineId);
  }

  panelView(machineId, live = this.live.get(machineId)) {
    const p = this.panel(machineId);
    const st = live?.local && typeof live.local === 'object' ? live.local : null;
    return {
      enabled: !!p?.enabled, port: p?.port || 8085, access: p?.access || 'equipo', mode: p?.mode || 'control', pinSet: !!p?.pin_hash,
      status: st ? { active: !!st.activo, error: typeof st.error === 'string' ? st.error.slice(0, 200) : '', ips: Array.isArray(st.ips) ? st.ips.filter((x) => /^[0-9.]{7,15}$/.test(x)).slice(0, 8) : [], sessions: Number(st.sesiones) || 0 } : null,
    };
  }

  deleteSensor(machineId, id) { return this.db.prepare('DELETE FROM gpio_sensors WHERE machine_id = ? AND id = ?').run(machineId, String(id)).changes > 0; }

  // ---------- agente ----------

  agentCan(machineId) {
    const a = this.remote?.agentInfo(machineId);
    return !!(a && a.caps.includes('gpio'));
  }

  configFor(machineId) {
    const m = this.store.getMachine(machineId);
    const panel = this.panel(machineId);
    return {
      intervalo: this.interval,
      equipo: m?.name || machineId,
      pines: this.pins(machineId).map((p) => ({
        pin: p.pin, modo: p.mode, pull: p.pull, activoBajo: !!p.active_low, inicial: p.initial, rebote: p.debounce_ms,
        // presentación para el panel local (no cambian la línea en el agente)
        nombre: p.name, tipo: p.kind, pulsoMs: p.pulse_ms, confirmar: !!p.confirm, textoOn: p.on_text, textoOff: p.off_text,
        ...(p.mode === 'contador' ? { factor: p.factor || 1, unidad: p.unit, base: p.count_base || 0 } : {}),
      })),
      sensores: this.sensors(machineId).map((s) => ({ id: s.id, tipo: s.kind, dir: s.address, bus: s.bus, nombre: s.name })),
      // el PIN viaja solo como hash con sal: el agente nunca lo conoce
      local: panel?.enabled
        ? { activo: true, puerto: panel.port, acceso: panel.access, modo: panel.mode, ...(panel.pin_hash ? { sal: panel.pin_salt, hash: panel.pin_hash, iter: panel.pin_iter } : {}) }
        : { activo: false },
    };
  }

  /** Manda la configuración al agente (al conectarse y en cada cambio). */
  push(machineId) {
    if (!this.agentCan(machineId)) return false;
    return this.remote.agentSend(machineId, { type: 'gpio_config', gpio: this.configFor(machineId) });
  }

  onHello(machineId) {
    if (this.agentCan(machineId)) this.push(machineId);
  }

  onDisconnect(machineId) { this.live.delete(machineId); }

  /** Mensajes del agente sin id: estado periódico y cambios de entradas. */
  onAgentMessage(machineId, m) {
    if (!this.agentCan(machineId)) return;
    if (m.type === 'gpio_estado' && m.gpio && typeof m.gpio === 'object') {
      this.stats.estados++;
      this.#estado(machineId, m.gpio);
    } else if (m.type === 'gpio_local' && m.gpio && typeof m.gpio === 'object') {
      this.#local(machineId, m.gpio);
    } else if (m.type === 'gpio_evento' && Number.isInteger(m.pin) && (m.valor === 0 || m.valor === 1)) {
      this.stats.eventos++;
      const p = this.pin(machineId, m.pin);
      const live = this.live.get(machineId);
      if (live?.pines) live.pines[String(m.pin)] = { ...(live.pines[String(m.pin)] || {}), v: m.valor, t: now() };
      if (p && p.mode === 'entrada') this.#valor(machineId, p, m.valor, now());
    }
  }

  #estado(machineId, g) {
    const t = now();
    const clean = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});
    const live = {
      at: t, chip: clean(g.chip), pines: clean(g.pines), errores: clean(g.errores), sensores: clean(g.sensores), sensErr: clean(g.sensErr),
      local: g.local && typeof g.local === 'object' ? g.local : null,
    };
    this.live.set(machineId, live);
    const datos = {};
    for (const p of this.pins(machineId)) {
      const e = live.pines[String(p.pin)];
      if (!e || !Number.isInteger(e.v)) continue;
      if (p.mode === 'contador') {
        const n = Number.isFinite(e.n) ? Math.max(0, Math.floor(e.n)) : 0;
        if (n !== p.count) this.db.prepare('UPDATE gpio_pins SET count = ? WHERE machine_id = ? AND pin = ?').run(n, machineId, p.pin);
        const rate = this.#rate(machineId, p.pin, n, t);
        const f = p.factor || 1;
        datos[`gpio${p.pin}`] = { total: +((Math.max(0, n - p.count_base)) / f).toFixed(4), ...(rate != null ? { tasa: +(rate / f).toFixed(4) } : {}) };
      } else {
        this.#valor(machineId, p, e.v, t);
        datos[`gpio${p.pin}`] = e.v;
      }
    }
    const sens = this.sensors(machineId);
    for (const s of sens) {
      const v = clean(live.sensores[s.id]);
      const fields = SENSORS[s.kind]?.fields || {};
      const vals = {};
      for (const f of Object.keys(fields)) if (Number.isFinite(v[f])) vals[f] = v[f];
      if (Object.keys(vals).length) datos[s.id] = vals;
    }
    if (this.telemetry && Object.keys(datos).length) {
      try {
        this.telemetry.ingest(machineId, `iit/${machineId}/control`, JSON.stringify(datos), t);
        this.#labels(machineId, sens);
      } catch (e) { this.log.error?.(`control → telemetría: ${e.message}`); }
    }
  }

  /** Acción hecha en el panel local del equipo: queda en la actividad (con la hora real si llegó tarde). */
  #local(machineId, a) {
    const p = Number.isInteger(a.pin) ? this.pin(machineId, a.pin) : null;
    if (!p || (a.accion !== 'set' && a.accion !== 'pulso')) return;
    this.stats.locales = (this.stats.locales || 0) + 1;
    const ip = /^[0-9a-f.:]{2,45}$/i.test(String(a.ip || '')) ? a.ip : '?';
    const ts = Number.isInteger(a.ts) ? a.ts : now();
    const late = now() - ts > 60 ? ` · hecho ${new Date(ts * 1000).toLocaleString('es-CO', { timeZone: process.env.TZ_ALERTS || 'America/Bogota', dateStyle: 'short', timeStyle: 'short' })} sin conexión` : '';
    const what = a.accion === 'pulso' ? 'pulso' : a.valor ? p.on_text || 'encendido' : p.off_text || 'apagado';
    this.store.event(machineId, 'gpio_local', `${p.name} (GPIO ${p.pin}) → ${what} · panel local ${ip}${late}`, 0);
  }

  /** Pulsos por hora a partir de las últimas lecturas del contador (ventana de ~5 min). */
  #rate(machineId, pin, n, t) {
    const k = `${machineId}:${pin}`;
    const h = (this.rates.get(k) || []).filter((x) => x.ts >= t - 300 && x.n <= n);
    h.push({ ts: t, n });
    this.rates.set(k, h);
    if (h.length < 2 || h[h.length - 1].ts - h[0].ts < 10) return null;
    return ((h[h.length - 1].n - h[0].n) / (h[h.length - 1].ts - h[0].ts)) * 3600;
  }

  #labels(machineId, sens) {
    const set = (key, label, unit) => {
      const id = `${machineId}\n${key}`;
      if (this.labeled.has(id)) return;
      const m = this.store.getTmMetric(machineId, key);
      if (!m) return;
      if (!m.label || m.label === key || m.label !== label) this.store.updateTmMetric(machineId, key, { label, ...(unit && !m.unit ? { unit } : {}) });
      this.labeled.add(id);
    };
    for (const p of this.pins(machineId)) {
      if (p.mode === 'contador') {
        set(`control.gpio${p.pin}.total`, `${p.name} · total`, p.unit);
        set(`control.gpio${p.pin}.tasa`, `${p.name} · por hora`, p.unit ? `${p.unit}/h` : '');
      } else set(`control.gpio${p.pin}`, p.name, '');
    }
    for (const s of sens) {
      for (const [f, unit] of Object.entries(SENSORS[s.kind]?.fields || {})) set(`control.${s.id}.${f}`, `${s.name} · ${FIELD_LABEL[f] || f}`, unit);
    }
  }

  /** Guarda el valor de una entrada/salida y avisa según su alerta. */
  #valor(machineId, p, v, t) {
    if (p.value === v) return;
    this.db.prepare('UPDATE gpio_pins SET value = ?, changed_at = ? WHERE machine_id = ? AND pin = ?').run(v, t, machineId, p.pin);
    const was = p.value;
    p.value = v;
    if (p.mode !== 'entrada' || was === null || was === undefined) return; // primera lectura: no es un cambio
    const txt = (x) => (x ? p.on_text || 'activa (1)' : p.off_text || 'inactiva (0)');
    if (p.alert !== 'no') this.store.event(machineId, 'gpio_entrada', `${p.name} (GPIO ${p.pin}): ${txt(v)}`, 0);
    const m = this.store.getMachine(machineId);
    const who = { id: m.id, name: m.name, client: m.client };
    const info = { pin: p.pin, name: p.name, value: v, text: txt(v) };
    if (p.alert === 'cambio') this.notify({ type: 'gpio_alerta', at: t, machine: who, input: info });
    else if (p.alert === 'en_1' || p.alert === 'en_0') {
      const bad1 = p.alert === 'en_1' ? 1 : 0;
      if (v === bad1) this.notify({ type: 'gpio_alerta', at: t, machine: who, input: info });
      else this.notify({ type: 'gpio_ok', at: t, machine: who, input: info });
    }
  }

  // ---------- órdenes ----------

  async set(machineId, pin, value) {
    const p = this.pin(machineId, pin);
    if (!p || p.mode !== 'salida') throw bad(`el GPIO ${pin} no está configurado como salida`);
    if (value !== 0 && value !== 1) throw bad('valor debe ser 0 o 1');
    const r = await this.#order(machineId, { type: 'gpio_set', pin: p.pin, valor: value });
    this.#afterOrder(machineId, p, r.valor);
    this.store.event(machineId, 'gpio_salida', `${p.name} (GPIO ${p.pin}) → ${r.valor ? p.on_text || 'encendido' : p.off_text || 'apagado'}`, 0);
    return this.pin(machineId, pin);
  }

  async pulse(machineId, pin, ms) {
    const p = this.pin(machineId, pin);
    if (!p || p.mode !== 'salida') throw bad(`el GPIO ${pin} no está configurado como salida`);
    const dur = intIn(ms ?? (p.pulse_ms || 500), 'duración del pulso', 50, 10000, 500);
    const r = await this.#order(machineId, { type: 'gpio_pulso', pin: p.pin, ms: dur }, dur + 5000);
    this.#afterOrder(machineId, p, r.valor);
    this.store.event(machineId, 'gpio_salida', `${p.name} (GPIO ${p.pin}) → pulso de ${dur} ms`, 0);
    return this.pin(machineId, pin);
  }

  resetCount(machineId, pin) {
    const p = this.pin(machineId, pin);
    if (!p || p.mode !== 'contador') throw bad(`el GPIO ${pin} no es un contador`);
    this.db.prepare('UPDATE gpio_pins SET count_base = COALESCE(count, 0) WHERE machine_id = ? AND pin = ?').run(machineId, p.pin);
    this.store.event(machineId, 'gpio_contador', `${p.name} (GPIO ${p.pin}) puesto en cero`, 0);
    return this.pin(machineId, pin);
  }

  async scan(machineId) {
    const r = await this.#order(machineId, { type: 'gpio_escanear' }, 15000);
    const g = r.gpio && typeof r.gpio === 'object' ? r.gpio : {};
    const w1 = (Array.isArray(g.w1) ? g.w1 : []).filter((x) => W1_RE.test(String(x)));
    const i2c = [];
    for (const [bus, list] of Object.entries(g.i2c && typeof g.i2c === 'object' ? g.i2c : {})) {
      for (const a of Array.isArray(list) ? list : []) {
        if (!Number.isInteger(a)) continue;
        const kinds = Object.entries(SENSORS).filter(([, d]) => (d.addrs || []).includes(a)).map(([k]) => k);
        i2c.push({ bus: Number(bus), address: '0x' + a.toString(16).padStart(2, '0'), kinds });
      }
    }
    const have = new Set(this.sensors(machineId).map((s) => `${s.kind}|${s.address}|${s.bus}`));
    return {
      w1: w1.map((id) => ({ address: id, kinds: ['ds18b20'], added: have.has(`ds18b20|${id}|0`) || have.has(`ds18b20|${id}|1`) })),
      i2c: i2c.map((x) => ({ ...x, added: x.kinds.some((k) => have.has(`${k}|${x.address}|${x.bus}`)) })),
    };
  }

  #afterOrder(machineId, p, v) {
    this.stats.ordenes++;
    if (v === 0 || v === 1) {
      if (p.value !== v) this.db.prepare('UPDATE gpio_pins SET value = ?, changed_at = ? WHERE machine_id = ? AND pin = ?').run(v, now(), machineId, p.pin);
      const live = this.live.get(machineId);
      if (live?.pines) live.pines[String(p.pin)] = { ...(live.pines[String(p.pin)] || {}), v, t: now() };
    }
  }

  async #order(machineId, payload, timeoutMs = 6000) {
    if (!this.remote?.agentOnline(machineId)) throw new HttpErr(409, 'el equipo no está conectado (agente fuera de línea)');
    if (!this.agentCan(machineId)) throw new HttpErr(409, 'el agente del equipo no tiene control de GPIO (actualícelo: reinstale con código)');
    const r = await this.remote.agentRequest(machineId, payload, timeoutMs);
    if (r.type === 'gpio_error' || r.type === 'error') throw new HttpErr(409, r.message || 'el equipo rechazó la orden');
    return r;
  }

  // ---------- vistas ----------

  pinView(machineId, p, live = this.live.get(machineId)) {
    const e = live?.pines?.[String(p.pin)];
    const err = live?.errores?.[String(p.pin)] || null;
    const v = {
      pin: p.pin, name: p.name, mode: p.mode, pull: p.pull, activeLow: !!p.active_low, initial: p.initial, debounceMs: p.debounce_ms,
      kind: p.kind, pulseMs: p.pulse_ms, confirm: !!p.confirm, alert: p.alert, onText: p.on_text, offText: p.off_text,
      value: e && Number.isInteger(e.v) ? e.v : p.value, live: !!(e && Number.isInteger(e.v)), changedAt: e?.t || p.changed_at, error: err,
    };
    if (p.mode === 'contador') {
      const n = Number.isFinite(e?.n) ? e.n : p.count ?? 0;
      const f = p.factor || 1;
      const k = `${machineId}:${p.pin}`;
      const h = this.rates.get(k) || [];
      const rate = h.length >= 2 && h[h.length - 1].ts - h[0].ts >= 10 ? ((h[h.length - 1].n - h[0].n) / (h[h.length - 1].ts - h[0].ts)) * 3600 : null;
      Object.assign(v, { factor: f, unit: p.unit, pulses: Math.max(0, n - p.count_base), total: Math.max(0, n - p.count_base) / f, ratePerHour: rate == null ? null : rate / f });
    }
    return v;
  }

  sensorView(machineId, s, live = this.live.get(machineId)) {
    const vals = live?.sensores?.[s.id] || null;
    const def = SENSORS[s.kind] || { fields: {} };
    return {
      id: s.id, kind: s.kind, kindLabel: def.label, address: s.address, bus: s.bus, name: s.name,
      fields: Object.entries(def.fields).map(([k, unit]) => ({ key: k, label: FIELD_LABEL[k] || k, unit, value: vals && Number.isFinite(vals[k]) ? vals[k] : null, metric: `control.${s.id}.${k}` })),
      error: live?.sensErr?.[s.id] || null,
    };
  }

  view(m, { client = false } = {}) {
    const live = this.live.get(m.id);
    const ag = this.remote?.agentInfo(m.id) || null;
    const out = {
      machineId: m.id, name: m.name, client: m.client, clientId: m.client_id,
      agent: ag ? { online: true, version: ag.version, os: ag.os, gpio: ag.caps.includes('gpio') } : { online: false },
      os: ag?.os || m.last_os || '',
      chip: live?.chip || null, lastAt: live?.at || null,
      pins: this.pins(m.id).map((p) => this.pinView(m.id, p, live)),
      sensors: this.sensors(m.id).map((s) => this.sensorView(m.id, s, live)),
    };
    if (!client) out.local = this.panelView(m.id, live);
    if (client) {
      out.pins = out.pins.map(({ pull, activeLow, initial, debounceMs, ...rest }) => rest);
      out.sensors = out.sensors.map(({ address, bus, ...rest }) => rest);
      delete out.chip;
    }
    return out;
  }
}

module.exports = { ControlService, normalizePin, normalizeSensor, normalizeLocal, SENSORS, MODES, PULLS, ALERTS, OUT_KINDS, IN_KINDS, PIN_MIN, PIN_MAX, HttpErr };
