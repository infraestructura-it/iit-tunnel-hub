'use strict';
// Diagrama del Datacenter (v2.6): plantilla de un centro de datos Tier I (una sola ruta de energía y de
// refrigeración, sin redundancia) en dos vistas: la sala (plano) y el unifilar eléctrico
// acometida → tablero de entrada → UPS (con bypass de mantenimiento) → tablero de salida → PDU de rack.
//
// Cada elemento de la plantilla se vincula, por sede (máquina), con hasta 4 fuentes en vivo:
//   dc   = sensor del Datacenter (temperatura, humedad, CO, apertura, energía)
//   cam  = cámara del Datacenter
//   tm   = métrica de Telemetría (MQTT, agente o Control)
//   gpio = pin de Control (p. ej. contacto de disparo del contraincendio o de falla del aire)
// El estado del elemento es el peor de sus fuentes: crit > warn > sin_datos > ok > info.

const ELEMENTS = [
  // unifilar eléctrico
  { id: 'acometida', label: 'Acometida (red pública)', view: 'unifilar', kind: 'acometida' },
  { id: 'tablero_entrada', label: 'Tablero eléctrico de entrada', view: 'unifilar', kind: 'tablero' },
  { id: 'ups', label: 'UPS', view: 'unifilar', kind: 'ups' },
  { id: 'bypass', label: 'Bypass de mantenimiento', view: 'unifilar', kind: 'bypass' },
  { id: 'tablero_salida', label: 'Tablero eléctrico de salida', view: 'unifilar', kind: 'tablero' },
  // PDU de cada rack: aparecen en el unifilar y en la sala
  { id: 'pdu_1', label: 'PDU rack 1', view: 'ambas', kind: 'pdu' },
  { id: 'pdu_2', label: 'PDU rack 2', view: 'ambas', kind: 'pdu' },
  { id: 'pdu_3', label: 'PDU rack 3', view: 'ambas', kind: 'pdu' },
  // sala
  { id: 'aire', label: 'Aire acondicionado', view: 'sala', kind: 'aire' },
  { id: 'contraincendio', label: 'Sistema contraincendio', view: 'sala', kind: 'fuego' },
  { id: 'acceso', label: 'Control de acceso', view: 'sala', kind: 'acceso' },
  { id: 'camara_1', label: 'Cámara 1', view: 'sala', kind: 'camara' },
  { id: 'camara_2', label: 'Cámara 2', view: 'sala', kind: 'camara' },
  { id: 'temp_frio', label: 'Temperatura pasillo frío', view: 'sala', kind: 'temp' },
  { id: 'temp_caliente', label: 'Temperatura pasillo caliente', view: 'sala', kind: 'temp' },
  { id: 'temp_ambiente', label: 'Temperatura y humedad ambiente', view: 'sala', kind: 'temp' },
];
const BY_ID = new Map(ELEMENTS.map((e) => [e.id, e]));
const TYPES = ['dc', 'cam', 'tm', 'gpio'];
const MAX_LINKS = 4;
const RANK = { crit: 5, warn: 4, sin_datos: 3, ok: 2, info: 1, none: 0 };
const STALE = 900; // s: una lectura más vieja se considera "sin datos"

class HttpErr extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m) => new HttpErr(400, m);
const now = () => Math.floor(Date.now() / 1000);

function worst(list) {
  let s = 'none';
  for (const x of list) if (RANK[x] > RANK[s]) s = x;
  return s;
}

const fmt = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toLocaleString('es-CO', { maximumFractionDigits: d }));

class DcDiagram {
  constructor({ store, telemetry = null, control = null }) {
    this.store = store;
    this.db = store.db;
    this.telemetry = telemetry;
    this.control = control;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dc_diagram_links (
        machine_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,  -- sede del diagrama
        element     TEXT NOT NULL,
        position    INTEGER NOT NULL,
        type        TEXT NOT NULL,                                            -- dc | cam | tm | gpio
        src_machine TEXT NOT NULL,                                            -- máquina de la fuente
        ref         TEXT NOT NULL,                                            -- id del sensor/cámara, clave de métrica o pin
        PRIMARY KEY (machine_id, element, position)
      );
      CREATE TABLE IF NOT EXISTS dc_diagram_elements (
        machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        element    TEXT NOT NULL,
        label      TEXT NOT NULL DEFAULT '',                                  -- nombre propio (ej. "UPS APC 10 kVA")
        hidden     INTEGER NOT NULL DEFAULT 0,                                -- p. ej. una sola cámara o dos racks
        PRIMARY KEY (machine_id, element)
      );
    `);
  }

  links(machineId) {
    return this.db.prepare('SELECT * FROM dc_diagram_links WHERE machine_id = ? ORDER BY element, position').all(machineId);
  }

  elementRows(machineId) {
    const m = new Map();
    for (const r of this.db.prepare('SELECT * FROM dc_diagram_elements WHERE machine_id = ?').all(machineId)) m.set(r.element, r);
    return m;
  }

  /** Valida y guarda un elemento: nombre propio, oculto y sus fuentes. canSee(machineId) → bool. */
  save(machineId, element, body, canSee) {
    if (!BY_ID.has(element)) throw new HttpErr(404, `elemento desconocido: ${element}`);
    const label = String(body.label ?? '').trim();
    if (label.length > 60 || /[\u0000-\u001f<>]/.test(label)) throw bad('nombre: máximo 60 caracteres, sin < >');
    const links = Array.isArray(body.links) ? body.links : [];
    if (links.length > MAX_LINKS) throw bad(`máximo ${MAX_LINKS} fuentes por elemento`);
    const clean = links.map((l, i) => {
      const type = String(l?.type || '');
      if (!TYPES.includes(type)) throw bad(`fuente ${i + 1}: tipo inválido`);
      const src = String(l.machineId || machineId);
      if (!canSee(src)) throw new HttpErr(404, `fuente ${i + 1}: equipo no encontrado`);
      const ref = String(l.ref ?? '');
      if (!this.#exists(type, src, ref)) throw bad(`fuente ${i + 1}: no existe en ese equipo`);
      return { type, src, ref };
    });
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM dc_diagram_links WHERE machine_id = ? AND element = ?').run(machineId, element);
      const ins = this.db.prepare('INSERT INTO dc_diagram_links (machine_id, element, position, type, src_machine, ref) VALUES (?, ?, ?, ?, ?, ?)');
      clean.forEach((l, i) => ins.run(machineId, element, i, l.type, l.src, l.ref));
      this.db.prepare(`INSERT INTO dc_diagram_elements (machine_id, element, label, hidden) VALUES (?, ?, ?, ?)
        ON CONFLICT (machine_id, element) DO UPDATE SET label = excluded.label, hidden = excluded.hidden`).run(machineId, element, label, body.hidden ? 1 : 0);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  #exists(type, src, ref) {
    if (type === 'dc') { const s = this.store.getDcSensor(ref); return !!s && s.machine_id === src; }
    if (type === 'cam') { const c = this.store.getDcCamera(ref); return !!c && c.machine_id === src; }
    if (type === 'tm') return !!this.store.getTmMetric(src, ref);
    if (type === 'gpio') return !!this.control?.pin(src, Number(ref));
    return false;
  }

  /** Estado y texto de una fuente en vivo. */
  resolve(type, src, ref) {
    const t = now();
    if (type === 'dc') {
      const s = this.store.getDcSensor(ref);
      if (!s || s.machine_id !== src) return { status: 'sin_datos', label: '(sensor eliminado)', text: '—' };
      let extra = null;
      try { extra = s.last_extra ? JSON.parse(s.last_extra) : null; } catch {}
      let text;
      if (s.kind === 'energia') {
        const v = (extra?.v || []).filter((x) => Number.isFinite(x));
        const amps = (extra?.i || []).filter((x) => Number.isFinite(x));
        text = v.length ? `${v.map((x) => fmt(x, 0)).join('/')} V${amps.length ? ` · ${fmt(amps.reduce((a, b) => a + b, 0), 1)} A` : ''}` : '—';
      } else if (s.kind === 'apertura') {
        const st = extra?.state || (s.last_value ? 'abierto' : 'cerrado');
        text = st === 'abierto' ? 'Abierto' : 'Cerrado';
        if (extra?.user) text += ` · ${String(extra.user).slice(0, 40)}${extra.result ? ` (${extra.result})` : ''}`;
      } else text = `${fmt(s.last_value)} ${s.unit || ''}`.trim();
      const stale = !s.last_ts || t - s.last_ts > STALE;
      return { status: !s.enabled || stale ? 'sin_datos' : s.status || 'ok', label: s.name, text, ts: s.last_ts, chart: { sensor: s.id } };
    }
    if (type === 'cam') {
      const c = this.store.getDcCamera(ref);
      if (!c || c.machine_id !== src) return { status: 'sin_datos', label: '(cámara eliminada)', text: '—' };
      return { status: 'info', label: c.name, text: c.location || 'cámara IP', camera: { id: c.id, snapshot: !!c.snapshot_url } };
    }
    if (type === 'tm') {
      const m = this.store.getTmMetric(src, ref);
      if (!m) return { status: 'sin_datos', label: '(métrica eliminada)', text: '—' };
      const live = this.telemetry?.live?.get(`${src}\n${ref}`);
      const value = live?.value ?? m.last_value;
      const ts = live?.ts ?? m.last_ts;
      const stale = !ts || t - ts > STALE;
      return { status: stale ? 'sin_datos' : m.status || 'ok', label: m.label || m.key, text: `${fmt(value, 2)} ${m.unit || ''}`.trim(), ts, telemetry: { machineId: src, key: ref } };
    }
    if (type === 'gpio') {
      const p = this.control?.pin(src, Number(ref));
      if (!p) return { status: 'sin_datos', label: '(GPIO liberado)', text: '—' };
      const v = this.control.pinView(src, p);
      const on = v.value === 1;
      const txt = v.value == null ? 'sin dato' : on ? v.onText || (v.mode === 'salida' ? 'Encendido' : 'Activa') : v.offText || (v.mode === 'salida' ? 'Apagado' : 'Inactiva');
      let status = v.live ? 'ok' : 'sin_datos';
      if (v.live && v.mode === 'entrada' && ((v.alert === 'en_1' && on) || (v.alert === 'en_0' && v.value === 0))) status = 'crit';
      if (v.error) status = 'warn';
      return { status, label: `${v.name} (GPIO ${v.pin})`, text: v.mode === 'contador' ? `${fmt(v.total, 2)} ${v.unit || ''}`.trim() : txt, ts: v.changedAt };
    }
    return { status: 'sin_datos', label: '?', text: '—' };
  }

  /** Vista del diagrama de una sede: todos los elementos con sus fuentes resueltas. */
  view(machineId, { canSee = () => true } = {}) {
    const rows = this.elementRows(machineId);
    const byEl = new Map();
    for (const l of this.links(machineId)) {
      if (!byEl.has(l.element)) byEl.set(l.element, []);
      byEl.get(l.element).push(l);
    }
    const elements = ELEMENTS.map((e) => {
      const r = rows.get(e.id);
      const links = (byEl.get(e.id) || []).filter((l) => canSee(l.src_machine)).map((l) => ({
        type: l.type, machineId: l.src_machine, ref: l.ref, ...this.resolve(l.type, l.src_machine, l.ref),
      }));
      return {
        id: e.id, kind: e.kind, view: e.view, defaultLabel: e.label, label: r?.label || e.label, hidden: !!r?.hidden,
        status: links.length ? worst(links.map((l) => l.status)) : 'none', links,
      };
    });
    const visible = elements.filter((e) => !e.hidden);
    const count = (s) => visible.filter((e) => e.status === s).length;
    return {
      machineId, tier: 'I', elements,
      summary: { crit: count('crit'), warn: count('warn'), sinDatos: count('sin_datos'), ok: count('ok'), sinVincular: visible.filter((e) => e.status === 'none').length },
    };
  }

  /** Fuentes que se pueden vincular: de la sede y de las otras máquinas visibles del mismo cliente. */
  sources(machines) {
    const out = [];
    for (const m of machines) {
      for (const s of this.store.listDcSensors().filter((x) => x.machine_id === m.id)) {
        out.push({ type: 'dc', machineId: m.id, machine: m.name, ref: s.id, label: `${s.name} · ${s.kind}` });
      }
      for (const c of this.store.listDcCameras().filter((x) => x.machine_id === m.id)) {
        out.push({ type: 'cam', machineId: m.id, machine: m.name, ref: c.id, label: c.name });
      }
      for (const t of this.store.listTmMetrics(m.id).filter((x) => !x.hidden)) {
        out.push({ type: 'tm', machineId: m.id, machine: m.name, ref: t.key, label: `${t.label || t.key}${t.unit ? ` (${t.unit})` : ''}` });
      }
      for (const p of this.control ? this.control.pins(m.id) : []) {
        out.push({ type: 'gpio', machineId: m.id, machine: m.name, ref: String(p.pin), label: `${p.name} · GPIO ${p.pin} (${p.mode})` });
      }
      if (out.length > 600) break;
    }
    return out.slice(0, 600);
  }
}

module.exports = { DcDiagram, ELEMENTS, TYPES, MAX_LINKS, worst, HttpErr };
