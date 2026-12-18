'use strict';
// Persistencia en SQLite usando el módulo nativo node:sqlite (Node >= 22.13). Sin dependencias.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { currentActor } = require('./context');

// Tabla de servicios. stcp = servicio privado: sin puerto público, solo visitantes autorizados (secret = clave stcp)
const SERVICES_TABLE = (name) => `
    CREATE TABLE IF NOT EXISTS ${name} (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      name        TEXT NOT NULL,
      type        TEXT NOT NULL CHECK (type IN ('http','https','tcp','stcp')),
      local_ip    TEXT NOT NULL DEFAULT '127.0.0.1',
      local_port  INTEGER NOT NULL,
      subdomain   TEXT UNIQUE,
      remote_port INTEGER UNIQUE,
      tls_mode    TEXT,
      secret      TEXT,
      created_at  INTEGER NOT NULL,
      UNIQUE (machine_id, name)
    );`;

function open(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS machines (
      id                  TEXT PRIMARY KEY,
      name                TEXT NOT NULL,
      client              TEXT NOT NULL DEFAULT '',
      description         TEXT NOT NULL DEFAULT '',
      token_hash          TEXT NOT NULL,
      enabled             INTEGER NOT NULL DEFAULT 1,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      last_login_at       INTEGER,
      last_client_address TEXT,
      last_hostname       TEXT,
      last_os             TEXT,
      last_arch           TEXT,
      last_version        TEXT
    );

${SERVICES_TABLE('services')}

    CREATE TABLE IF NOT EXISTS events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      machine_id  TEXT,
      kind        TEXT NOT NULL,
      detail      TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS events_machine_ts ON events (machine_id, ts DESC);

    -- Grupos (v2.0): nivel por encima de los clientes para organizar el panel (Grupo → Cliente → Equipos).
    -- Solo organizan la vista: la visibilidad y los permisos siguen siendo por cliente.
    CREATE TABLE IF NOT EXISTS groups (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
      color       TEXT NOT NULL DEFAULT '',
      position    INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );

    -- Clientes de IIT: agrupan máquinas y definen qué ve cada técnico y cada usuario de cliente
    CREATE TABLE IF NOT EXISTS clients (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at  INTEGER NOT NULL
    );

    -- Personas que entran al panel. role: admin | tecnico | cliente
    CREATE TABLE IF NOT EXISTS users (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      username        TEXT NOT NULL UNIQUE,
      name            TEXT NOT NULL DEFAULT '',
      role            TEXT NOT NULL CHECK (role IN ('admin','tecnico','cliente')),
      client_id       TEXT REFERENCES clients(id) ON DELETE CASCADE,  -- solo rol cliente
      password_hash   TEXT NOT NULL,
      must_change     INTEGER NOT NULL DEFAULT 1,
      totp_secret     TEXT,
      totp_enabled    INTEGER NOT NULL DEFAULT 0,
      totp_last_step  INTEGER NOT NULL DEFAULT 0,
      enabled         INTEGER NOT NULL DEFAULT 1,
      failed_count    INTEGER NOT NULL DEFAULT 0,
      locked_until    INTEGER,
      created_at      INTEGER NOT NULL,
      last_login_at   INTEGER
    );

    -- Clientes asignados a cada técnico
    CREATE TABLE IF NOT EXISTS user_clients (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id  TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, client_id)
    );

    -- Sesiones del panel: se guarda el hash del token de la cookie, nunca el token
    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL,
      ip          TEXT NOT NULL DEFAULT '',
      user_agent  TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Conversaciones con la IA (panel, Telegram o análisis de alertas)
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id          TEXT PRIMARY KEY,
      machine_id  TEXT,                 -- null = conversación general
      channel     TEXT NOT NULL,        -- panel | telegram | alerta
      messages    TEXT NOT NULL DEFAULT '[]',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- Acciones propuestas por la IA que requieren aprobación humana
    CREATE TABLE IF NOT EXISTS ai_actions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id  TEXT NOT NULL,
      machine_id       TEXT NOT NULL,
      kind             TEXT NOT NULL,   -- http | ssh
      item_id          TEXT NOT NULL,   -- id de la consulta o del comando en el alcance
      params           TEXT NOT NULL DEFAULT '{}',
      summary          TEXT NOT NULL,
      reason           TEXT NOT NULL DEFAULT '',
      status           TEXT NOT NULL,   -- pendiente | ejecutada | fallida | rechazada | expirada
      result           TEXT,
      requested_at     INTEGER NOT NULL,
      decided_at       INTEGER,
      decided_by       TEXT
    );
    CREATE INDEX IF NOT EXISTS ai_actions_status ON ai_actions (status, requested_at DESC);

    -- Fallas / incidencias: listado de problemas de equipos (hoy: equipo fuera de línea), para
    -- gestionar y luego exportar a iit-ordenes-servicio (order_ref guarda la referencia externa).
    CREATE TABLE IF NOT EXISTS incidents (
      id          TEXT PRIMARY KEY,
      machine_id  TEXT,                                   -- puede quedar nula si se elimina la máquina
      type        TEXT NOT NULL,                          -- equipo_fuera | manual | soporte
      title       TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'abierta',        -- abierta | en_proceso | resuelta | exportada
      source      TEXT NOT NULL DEFAULT 'auto',           -- auto | manual | soporte
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      resolved_at INTEGER,
      created_by  TEXT,
      order_ref   TEXT                                    -- referencia en iit-ordenes-servicio (futuro)
    );
    CREATE INDEX IF NOT EXISTS incidents_status ON incidents (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS incidents_machine ON incidents (machine_id, status);

    -- Citas de videoatención (WebRTC cámara a cámara + chat). El cliente entra con un código
    -- dentro de la ventana de la cita; la sala es punto a punto, el hub solo hace la señalización.
    CREATE TABLE IF NOT EXISTS appointments (
      id            TEXT PRIMARY KEY,
      code          TEXT NOT NULL UNIQUE,          -- código de aprobación que ingresa el cliente
      title         TEXT NOT NULL,
      client_id     TEXT,
      customer_name TEXT NOT NULL DEFAULT '',
      starts_at     INTEGER NOT NULL,              -- hora de la cita
      ends_at       INTEGER NOT NULL,              -- fin de la ventana
      cancelled_at  INTEGER,
      created_by    TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS appointments_starts ON appointments (starts_at DESC);

    -- Registro de llamadas: una fila por sesión de sala (mientras hubo gente), con el código de la cita.
    CREATE TABLE IF NOT EXISTS call_logs (
      id             TEXT PRIMARY KEY,
      appointment_id TEXT,
      code           TEXT NOT NULL,
      started_at     INTEGER NOT NULL,
      ended_at       INTEGER,
      peers          INTEGER NOT NULL DEFAULT 0,   -- máximo de participantes simultáneos
      participants   TEXT NOT NULL DEFAULT '[]'    -- [{role,name,at}] de quienes entraron
    );
    CREATE INDEX IF NOT EXISTS call_logs_started ON call_logs (started_at DESC);

    -- Datacenter: sensores (temp/humedad/monóxido/apertura biométrica/energía) que ENVÍAN sus lecturas
    -- al hub por HTTP con el token de la máquina (push, agnóstico a RS232/Modbus/Ethernet/4G/5G).
    CREATE TABLE IF NOT EXISTS dc_sensors (
      id          TEXT PRIMARY KEY,
      machine_id  TEXT,                          -- sede/equipo (puede ser nula = global)
      key         TEXT NOT NULL,                 -- clave estable para la ingesta (slug por máquina)
      kind        TEXT NOT NULL,                 -- temperatura | humedad | monoxido | apertura | energia
      name        TEXT NOT NULL,
      unit        TEXT NOT NULL DEFAULT '',
      link        TEXT NOT NULL DEFAULT '',      -- ethernet | 4g | 5g | rs232 | modbus (informativo)
      warn_low    REAL, warn_high REAL, crit_low REAL, crit_high REAL,
      enabled     INTEGER NOT NULL DEFAULT 1,
      status      TEXT NOT NULL DEFAULT 'sin_datos',  -- ok | warn | crit | sin_datos
      created_at  INTEGER NOT NULL,
      last_ts     INTEGER,
      last_value  REAL,
      last_extra  TEXT,                          -- JSON (energía: fases; apertura: estado/usuario)
      UNIQUE (machine_id, key)
    );
    CREATE TABLE IF NOT EXISTS dc_samples (
      sensor_id TEXT NOT NULL REFERENCES dc_sensors(id) ON DELETE CASCADE,
      ts        INTEGER NOT NULL,
      value     REAL NOT NULL,
      extra     TEXT,                            -- JSON para energía (fases)
      PRIMARY KEY (sensor_id, ts)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS dc_events (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      sensor_id TEXT REFERENCES dc_sensors(id) ON DELETE CASCADE,
      ts        INTEGER NOT NULL,
      state     TEXT,                            -- abierto | cerrado
      usr       TEXT,                            -- usuario biométrico
      result    TEXT,                            -- ok | denegado
      detail    TEXT
    );
    CREATE INDEX IF NOT EXISTS dc_events_sensor ON dc_events (sensor_id, ts DESC);
    CREATE TABLE IF NOT EXISTS dc_cameras (
      id           TEXT PRIMARY KEY,
      machine_id   TEXT,
      name         TEXT NOT NULL,
      rtsp_url     TEXT NOT NULL DEFAULT '',
      snapshot_url TEXT NOT NULL DEFAULT '',
      location     TEXT NOT NULL DEFAULT '',
      enabled      INTEGER NOT NULL DEFAULT 1,
      created_at   INTEGER NOT NULL
    );

    -- Telemetría por MQTT (v2.1): credencial MQTT de cada equipo (solo el hash de la clave)
    CREATE TABLE IF NOT EXISTS tm_devices (
      machine_id   TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
      secret_hash  TEXT NOT NULL,
      enabled      INTEGER NOT NULL DEFAULT 1,
      created_at   INTEGER NOT NULL,
      rotated_at   INTEGER NOT NULL,
      last_seen    INTEGER
    );
    -- Métricas detectadas en lo que publica cada equipo (clave derivada del topic y del JSON)
    CREATE TABLE IF NOT EXISTS tm_metrics (
      machine_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      key         TEXT NOT NULL,
      label       TEXT NOT NULL DEFAULT '',
      unit        TEXT NOT NULL DEFAULT '',
      topic       TEXT NOT NULL DEFAULT '',
      warn_low REAL, warn_high REAL, crit_low REAL, crit_high REAL,
      status      TEXT NOT NULL DEFAULT 'ok',      -- ok | warn | crit
      hidden      INTEGER NOT NULL DEFAULT 0,
      position    INTEGER NOT NULL DEFAULT 0,
      first_ts    INTEGER NOT NULL,
      last_ts     INTEGER,
      last_value  REAL,
      PRIMARY KEY (machine_id, key)
    );
    -- Historial agregado por minuto (promedio, mínimo, máximo y cantidad de lecturas)
    CREATE TABLE IF NOT EXISTS tm_samples (
      machine_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      key         TEXT NOT NULL,
      ts          INTEGER NOT NULL,
      avg REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY (machine_id, key, ts)
    ) WITHOUT ROWID;
  `);
  db.exec(`
    -- Tablero (v2.8): disponibilidad por día y equipo (minutos muestreados en línea / total) y registro de alertas
    CREATE TABLE IF NOT EXISTS kpi_uptime (
      day         TEXT NOT NULL,                  -- AAAA-MM-DD en la zona horaria de las alertas
      machine_id  TEXT NOT NULL,
      online      INTEGER NOT NULL DEFAULT 0,
      total       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, machine_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS alert_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      machine_id  TEXT,
      type        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS alert_log_ts ON alert_log (ts);
  `);
  migrate(db);
  db.exec(`
    -- Accesos a servicios privados (stcp): la máquina visitante abre bind_port en su equipo
    CREATE TABLE IF NOT EXISTS service_access (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id  INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      visitor_id  TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      bind_port   INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE (service_id, visitor_id),
      UNIQUE (visitor_id, bind_port)
    );
  `);
  db.exec(`
    -- Equipos SNMP de la red local de una sede. La máquina de la sede (machine_id) publica el UDP 161
    -- del equipo como servicio privado sudp "snmp-<id>"; el frpc del hub lo abre en 127.0.0.1:bind_port.
    CREATE TABLE IF NOT EXISTS snmp_devices (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id    TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      name          TEXT NOT NULL,
      host          TEXT NOT NULL,
      port          INTEGER NOT NULL DEFAULT 161,
      version       TEXT NOT NULL CHECK (version IN ('2c','3')),
      community     TEXT NOT NULL DEFAULT '',
      v3_user       TEXT NOT NULL DEFAULT '',
      auth_proto    TEXT NOT NULL DEFAULT 'none',
      auth_key      TEXT NOT NULL DEFAULT '',
      priv_proto    TEXT NOT NULL DEFAULT 'none',
      priv_key      TEXT NOT NULL DEFAULT '',
      profile       TEXT NOT NULL DEFAULT 'auto',
      detected      TEXT,
      custom        TEXT NOT NULL DEFAULT '[]',
      thresholds    TEXT NOT NULL DEFAULT '{}',
      watch         TEXT NOT NULL DEFAULT '[]',
      interval_s    INTEGER NOT NULL DEFAULT 60,
      enabled       INTEGER NOT NULL DEFAULT 1,
      alerts        INTEGER NOT NULL DEFAULT 1,
      secret        TEXT NOT NULL,
      bind_port     INTEGER NOT NULL UNIQUE,
      created_at    INTEGER NOT NULL,
      sys           TEXT NOT NULL DEFAULT '{}',
      state         TEXT NOT NULL DEFAULT 'unknown',
      state_since   INTEGER,
      last_poll_at  INTEGER,
      last_ok_at    INTEGER,
      last_error    TEXT,
      fails         INTEGER NOT NULL DEFAULT 0,
      data          TEXT NOT NULL DEFAULT '{}',
      alert_state   TEXT NOT NULL DEFAULT '{}',
      rev           INTEGER NOT NULL DEFAULT 1   -- sube al cambiar IP/puerto: obliga a aplicar el archivo nuevo en la sede
    );
    CREATE INDEX IF NOT EXISTS snmp_devices_machine ON snmp_devices (machine_id);

    -- Historial (cada ~5 min por métrica, 30 días)
    CREATE TABLE IF NOT EXISTS snmp_samples (
      device_id  INTEGER NOT NULL REFERENCES snmp_devices(id) ON DELETE CASCADE,
      metric     TEXT NOT NULL,
      ts         INTEGER NOT NULL,
      value      REAL NOT NULL,
      PRIMARY KEY (device_id, metric, ts)
    ) WITHOUT ROWID;
  `);
  db.exec(`
    -- Códigos de instalación de un solo uso: el equipo descarga el instalador directamente del hub.
    -- Con machine_id instala esa máquina (rota su token al canjearse); sin machine_id crea una nueva
    -- en client_id (o sin cliente) con el nombre del equipo. Solo se guarda el hash del código.
    CREATE TABLE IF NOT EXISTS enrollments (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash     TEXT NOT NULL UNIQUE,
      hint          TEXT NOT NULL,
      machine_id    TEXT REFERENCES machines(id) ON DELETE CASCADE,
      client_id     TEXT REFERENCES clients(id) ON DELETE CASCADE,
      server_addr   TEXT NOT NULL,
      created_by    TEXT,
      created_at    INTEGER NOT NULL,
      expires_at    INTEGER NOT NULL,
      used_at       INTEGER,
      used_ip       TEXT,
      used_host     TEXT,
      used_machine  TEXT,
      revoked_at    INTEGER,
      services      TEXT NOT NULL DEFAULT '[]',  -- máquina nueva: servicios a crear al canjear
      visitor_id    TEXT                         -- máquina nueva: visitante con acceso a sus servicios privados
    );
  `);
  const enCols = new Set(db.prepare('PRAGMA table_info(enrollments)').all().map((c) => c.name));
  if (!enCols.has('services')) db.exec("ALTER TABLE enrollments ADD COLUMN services TEXT NOT NULL DEFAULT '[]'");
  if (!enCols.has('visitor_id')) db.exec('ALTER TABLE enrollments ADD COLUMN visitor_id TEXT');
  // auto_services: agregar SSH+VNC (Linux) o SSH+RDP (Windows) al canjear · reuse: máquina nueva que reutiliza
  // la del mismo cliente con el mismo nombre de equipo en vez de crear otra (códigos anteriores: 0, como antes)
  if (!enCols.has('auto_services')) db.exec('ALTER TABLE enrollments ADD COLUMN auto_services INTEGER NOT NULL DEFAULT 0');
  if (!enCols.has('reuse')) db.exec('ALTER TABLE enrollments ADD COLUMN reuse INTEGER NOT NULL DEFAULT 0');
  // telemetry: al canjear (Linux) activa la telemetría MQTT del equipo e instala su cliente (v2.1.1)
  if (!enCols.has('telemetry')) db.exec('ALTER TABLE enrollments ADD COLUMN telemetry INTEGER NOT NULL DEFAULT 0');
  // control: al canjear (Linux) el instalador deja el agente para el control de GPIO aunque no haya VNC (v2.4)
  if (!enCols.has('control')) db.exec('ALTER TABLE enrollments ADD COLUMN control INTEGER NOT NULL DEFAULT 0');
  return new Store(db);
}

// Columnas agregadas después de la primera versión: se crean si faltan (bases existentes)
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(machines)').all().map((c) => c.name));
  const add = (name, def) => { if (!cols.has(name)) db.exec(`ALTER TABLE machines ADD COLUMN ${name} ${def}`); };
  add('alerts', 'INTEGER NOT NULL DEFAULT 1');          // 1 = enviar alertas de esta máquina
  add('state', "TEXT NOT NULL DEFAULT 'unknown'");     // unknown | online | offline (último estado observado)
  add('state_since', 'INTEGER');                        // desde cuándo está en ese estado
  add('offline_alerted', 'INTEGER NOT NULL DEFAULT 0'); // 0 pendiente · 1 avisada · 2 sin aviso
  add('ai_scope', "TEXT NOT NULL DEFAULT '{}'");        // alcance de la IA (JSON, ver ai-scope.js)
  add('client_id', 'TEXT REFERENCES clients(id) ON DELETE SET NULL'); // cliente al que pertenece (client = su nombre)

  // Grupo del cliente (v2.0). Sin grupo = NULL
  const clCols = new Set(db.prepare('PRAGMA table_info(clients)').all().map((c) => c.name));
  if (!clCols.has('group_id')) db.exec('ALTER TABLE clients ADD COLUMN group_id TEXT REFERENCES groups(id) ON DELETE SET NULL');

  const evCols = new Set(db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
  if (!evCols.has('actor')) db.exec('ALTER TABLE events ADD COLUMN actor TEXT'); // usuario que hizo el cambio

  // Tablero (v2.8): cómo se muestra cada métrica (medidor, número grande o gráfica) y si va al Tablero general
  const tmCols = new Set(db.prepare('PRAGMA table_info(tm_metrics)').all().map((c) => c.name));
  if (!tmCols.has('widget')) db.exec("ALTER TABLE tm_metrics ADD COLUMN widget TEXT NOT NULL DEFAULT 'auto'");
  if (!tmCols.has('gauge_min')) db.exec('ALTER TABLE tm_metrics ADD COLUMN gauge_min REAL');
  if (!tmCols.has('gauge_max')) db.exec('ALTER TABLE tm_metrics ADD COLUMN gauge_max REAL');
  if (!tmCols.has('featured')) db.exec('ALTER TABLE tm_metrics ADD COLUMN featured INTEGER NOT NULL DEFAULT 0');

  // El cliente era un texto libre en cada máquina: se crean los clientes y se enlazan por nombre
  const orphans = db.prepare("SELECT DISTINCT client FROM machines WHERE client_id IS NULL AND TRIM(client) <> ''").all();
  for (const { client } of orphans) {
    const name = client.trim();
    let c = db.prepare('SELECT id FROM clients WHERE name = ?').get(name);
    if (!c) {
      const base = clientSlug(name);
      let id = base;
      for (let i = 2; db.prepare('SELECT 1 FROM clients WHERE id = ?').get(id); i++) id = `${base.slice(0, 28)}-${i}`;
      db.prepare('INSERT INTO clients (id, name, created_at) VALUES (?, ?, ?)').run(id, name, now());
      c = { id };
    }
    db.prepare("UPDATE machines SET client_id = ? WHERE client_id IS NULL AND TRIM(client) = ?").run(c.id, name);
  }
  if (orphans.length) db.exec('UPDATE machines SET client = (SELECT name FROM clients WHERE id = machines.client_id) WHERE client_id IS NOT NULL');

  // services: el CHECK de tipo no admitía 'stcp' y faltaba la columna secret. SQLite no altera
  // un CHECK: se reconstruye la tabla conservando ids y datos.
  const svcSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'services'").get()?.sql || '';
  if (!svcSql.includes("'stcp'")) {
    const cols = 'id, machine_id, name, type, local_ip, local_port, subdomain, remote_port, tls_mode, created_at';
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN');
      db.exec(SERVICES_TABLE('services_nueva'));
      db.exec(`INSERT INTO services_nueva (${cols}) SELECT ${cols} FROM services`);
      db.exec('DROP TABLE services');
      db.exec('ALTER TABLE services_nueva RENAME TO services');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    finally { db.exec('PRAGMA foreign_keys = ON'); }
  }
}

const now = () => Math.floor(Date.now() / 1000);

const groupKey = (name) => String(name).trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function clientSlug(name) {
  const s = String(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  return s || 'cliente';
}

class Store {
  constructor(db) {
    this.db = db;
    this.q = {
      listMachines: db.prepare('SELECT * FROM machines ORDER BY client, name'),
      getMachine: db.prepare('SELECT * FROM machines WHERE id = ?'),
      insertMachine: db.prepare(`INSERT INTO machines (id, name, client, client_id, description, token_hash, enabled, created_at, updated_at)
                                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`),
      deleteMachine: db.prepare('DELETE FROM machines WHERE id = ?'),
      setToken: db.prepare('UPDATE machines SET token_hash = ?, updated_at = ? WHERE id = ?'),
      recordLogin: db.prepare(`UPDATE machines SET last_login_at = ?, last_client_address = ?, last_hostname = ?,
                               last_os = ?, last_arch = ?, last_version = ? WHERE id = ?`),

      listServices: db.prepare('SELECT * FROM services ORDER BY machine_id, name'),
      servicesOf: db.prepare('SELECT * FROM services WHERE machine_id = ? ORDER BY name'),
      getService: db.prepare('SELECT * FROM services WHERE machine_id = ? AND name = ?'),
      insertService: db.prepare(`INSERT INTO services (machine_id, name, type, local_ip, local_port, subdomain, remote_port, tls_mode, secret, created_at)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      setSecret: db.prepare('UPDATE services SET secret = ? WHERE id = ?'),

      listAccess: db.prepare(`SELECT a.id, a.service_id, a.visitor_id, a.bind_port, a.created_at,
                                     s.machine_id AS owner_id, s.name AS service, s.secret, s.local_port
                              FROM service_access a JOIN services s ON s.id = a.service_id
                              ORDER BY a.visitor_id, a.bind_port`),
      insertAccess: db.prepare('INSERT INTO service_access (service_id, visitor_id, bind_port, created_at) VALUES (?, ?, ?, ?)'),
      deleteAccess: db.prepare('DELETE FROM service_access WHERE id = ?'),
      deleteService: db.prepare('DELETE FROM services WHERE machine_id = ? AND name = ?'),
      subdomainOwner: db.prepare('SELECT machine_id, name FROM services WHERE subdomain = ?'),
      usedPorts: db.prepare('SELECT remote_port FROM services WHERE remote_port IS NOT NULL'),

      insertEvent: db.prepare('INSERT INTO events (ts, machine_id, kind, detail, actor) VALUES (?, ?, ?, ?, ?)'),
      lastEvent: db.prepare('SELECT * FROM events WHERE kind = ? AND detail = ? AND (machine_id IS ? ) ORDER BY id DESC LIMIT 1'),
      recentEvents: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?'),
      machineEvents: db.prepare('SELECT * FROM events WHERE machine_id = ? ORDER BY id DESC LIMIT ?'),
      pruneEvents: db.prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?'),

      setState: db.prepare('UPDATE machines SET state = ?, state_since = ?, offline_alerted = ? WHERE id = ?'),
      setAlerted: db.prepare('UPDATE machines SET offline_alerted = ? WHERE id = ?'),
      setScope: db.prepare('UPDATE machines SET ai_scope = ?, updated_at = ? WHERE id = ?'),
      getConv: db.prepare('SELECT * FROM ai_conversations WHERE id = ?'),
      putConv: db.prepare(`INSERT INTO ai_conversations (id, machine_id, channel, messages, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
                           ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at`),
      delConv: db.prepare('DELETE FROM ai_conversations WHERE id = ?'),
      insertAction: db.prepare(`INSERT INTO ai_actions (conversation_id, machine_id, kind, item_id, params, summary, reason, status, requested_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, 'pendiente', ?)`),
      getAction: db.prepare('SELECT * FROM ai_actions WHERE id = ?'),
      decideAction: db.prepare(`UPDATE ai_actions SET status = ?, result = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pendiente'`),
      setActionResult: db.prepare('UPDATE ai_actions SET status = ?, result = ? WHERE id = ?'),
      pendingActions: db.prepare(`SELECT * FROM ai_actions WHERE status = 'pendiente' ORDER BY id DESC`),
      convActions: db.prepare('SELECT * FROM ai_actions WHERE conversation_id = ? ORDER BY id'),
      expireActions: db.prepare(`UPDATE ai_actions SET status = 'expirada', decided_at = ? WHERE status = 'pendiente' AND requested_at < ?`),
      getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
      putSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    };
  }

  // offline_alerted: 0 = pendiente, 1 = se avisó, 2 = no se avisa (deshabilitada, sin alertas o nunca vista)
  setState(id, state, since, alerted) { this.q.setState.run(state, since, alerted, id); }
  setAlerted(id, alerted) { this.q.setAlerted.run(alerted, id); }

  // ---------- IA ----------
  getScope(id) {
    const m = this.getMachine(id);
    if (!m) return null;
    try { return JSON.parse(m.ai_scope || '{}'); } catch { return {}; }
  }
  setScope(id, scope) { this.q.setScope.run(JSON.stringify(scope), now(), id); }

  getConversation(id) {
    const c = this.q.getConv.get(id);
    if (!c) return null;
    return { ...c, messages: JSON.parse(c.messages) };
  }
  saveConversation(c) {
    const t = now();
    this.q.putConv.run(c.id, c.machine_id ?? null, c.channel, JSON.stringify(c.messages), c.created_at || t, t);
  }
  deleteConversation(id) { this.q.delConv.run(id); }

  createAction(a) {
    const r = this.q.insertAction.run(a.conversationId, a.machineId, a.kind, a.itemId, JSON.stringify(a.params || {}), a.summary, a.reason || '', now());
    return this.getAction(Number(r.lastInsertRowid));
  }
  getAction(id) { return this.q.getAction.get(id) || null; }
  /** Pasa una acción pendiente a otro estado. Devuelve false si ya no estaba pendiente (doble clic, dos canales). */
  decideAction(id, status, result, by) { return this.q.decideAction.run(status, result ?? null, now(), by, id).changes > 0; }
  setActionResult(id, status, result) { this.q.setActionResult.run(status, result, id); }
  pendingActions() { return this.q.pendingActions.all(); }
  conversationActions(convId) { return this.q.convActions.all(convId); }
  expireActions(maxAgeSeconds) { return this.q.expireActions.run(now(), now() - maxAgeSeconds).changes; }

  getSetting(key, fallback = null) {
    const row = this.q.getSetting.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  putSetting(key, value) { this.q.putSetting.run(key, JSON.stringify(value)); }

  listMachines() { return this.q.listMachines.all(); }
  getMachine(id) { return this.q.getMachine.get(id) || null; }

  createMachine({ id, name, client, clientId = null, description, tokenHash }) {
    const t = now();
    this.q.insertMachine.run(id, name, client, clientId, description, tokenHash, t, t);
    return this.getMachine(id);
  }

  updateMachine(id, fields) {
    const allowed = ['name', 'client', 'client_id', 'description', 'enabled', 'alerts'];
    const sets = [];
    const values = [];
    for (const k of allowed) {
      if (fields[k] !== undefined) { sets.push(`${k} = ?`); values.push(fields[k]); }
    }
    if (sets.length === 0) return this.getMachine(id);
    sets.push('updated_at = ?');
    values.push(now(), id);
    this.db.prepare(`UPDATE machines SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getMachine(id);
  }

  deleteMachine(id) { return this.q.deleteMachine.run(id).changes > 0; }
  setTokenHash(id, hash) { this.q.setToken.run(hash, now(), id); }

  recordLogin(id, c) {
    this.q.recordLogin.run(now(), c.client_address || '', c.hostname || '', c.os || '', c.arch || '', c.version || '', id);
  }

  listServices() { return this.q.listServices.all(); }
  servicesOf(machineId) { return this.q.servicesOf.all(machineId); }
  getService(machineId, name) { return this.q.getService.get(machineId, name) || null; }
  subdomainOwner(sub) { return this.q.subdomainOwner.get(sub) || null; }
  usedPorts() { return new Set(this.q.usedPorts.all().map((r) => r.remote_port)); }

  createService(machineId, s) {
    this.q.insertService.run(machineId, s.name, s.type, s.localIp, s.localPort,
      s.subdomain ?? null, s.remotePort ?? null, s.tlsMode ?? null, s.secret ?? null, now());
    return this.getService(machineId, s.name);
  }
  setServiceSecret(serviceId, secret) { this.q.setSecret.run(secret, serviceId); }

  // ---------- accesos a servicios privados (stcp) ----------
  // Cada fila trae: id, service_id, visitor_id, bind_port, owner_id, service, secret, local_port
  listAccess() { return this.q.listAccess.all(); }
  getAccess(id) { return this.listAccess().find((a) => a.id === Number(id)) || null; }
  accessForService(serviceId) { return this.listAccess().filter((a) => a.service_id === serviceId); }
  accessOfVisitor(visitorId) { return this.listAccess().filter((a) => a.visitor_id === visitorId); }
  createAccess(serviceId, visitorId, bindPort) {
    const r = this.q.insertAccess.run(serviceId, visitorId, bindPort, now());
    return this.getAccess(Number(r.lastInsertRowid));
  }
  deleteAccess(id) { return this.q.deleteAccess.run(Number(id)).changes > 0; }

  deleteService(machineId, name) { return this.q.deleteService.run(machineId, name).changes > 0; }

  /**
   * Registra un evento. Si el mismo evento (tipo + detalle + máquina) ocurrió hace menos de
   * `dedupeSeconds`, no se repite: frpc reintenta el login constantemente y llenaría la tabla.
   */
  event(machineId, kind, detail = '', dedupeSeconds = 60) {
    const t = now();
    if (dedupeSeconds > 0) {
      const last = this.q.lastEvent.get(kind, detail, machineId ?? null);
      if (last && t - last.ts < dedupeSeconds) return;
    }
    this.q.insertEvent.run(t, machineId ?? null, kind, detail, currentActor());
    if (Math.random() < 0.02) this.q.pruneEvents.run(5000);
  }

  /** visible(machineId) filtra para usuarios con alcance limitado (los eventos sin máquina quedan fuera). */
  events({ machineId, limit = 100, visible = null }) {
    const n = Math.min(Math.max(limit, 1), 500);
    if (machineId || !visible) return machineId ? this.q.machineEvents.all(machineId, n) : this.q.recentEvents.all(n);
    const out = [];
    for (let offset = 0; out.length < n && offset < 20000; offset += 500) {
      const page = this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 500 OFFSET ?').all(offset);
      if (!page.length) break;
      for (const e of page) if (e.machine_id && visible(e.machine_id) && out.length < n) out.push(e);
    }
    return out;
  }

  // ---------- Fallas / incidencias ----------
  createIncident(i) {
    const t = now();
    this.db.prepare(`INSERT INTO incidents (id, machine_id, type, title, description, status, source, created_at, updated_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(i.id, i.machineId ?? null, i.type, i.title, i.description || '', i.status || 'abierta', i.source || 'auto', t, t, i.createdBy ?? null);
    return this.getIncident(i.id);
  }
  getIncident(id) { return this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) || null; }
  findOpenIncident(machineId, type) {
    return this.db.prepare("SELECT * FROM incidents WHERE machine_id = ? AND type = ? AND status IN ('abierta','en_proceso') ORDER BY created_at DESC LIMIT 1").get(machineId, type) || null;
  }
  listIncidents({ status = null, visible = null, limit = 200 } = {}) {
    const n = Math.min(Math.max(limit, 1), 1000);
    const rows = status
      ? this.db.prepare('SELECT * FROM incidents WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, n)
      : this.db.prepare('SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?').all(n);
    if (!visible) return rows;
    return rows.filter((r) => (r.machine_id ? visible(r.machine_id) : false));
  }
  updateIncident(id, fields) {
    const allowed = ['status', 'description', 'order_ref', 'resolved_at', 'title'];
    const sets = [], vals = [];
    for (const k of allowed) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
    if (!sets.length) return this.getIncident(id);
    sets.push('updated_at = ?'); vals.push(now());
    vals.push(id);
    this.db.prepare(`UPDATE incidents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.getIncident(id);
  }
  countOpenIncidents(visible = null) {
    const rows = this.db.prepare("SELECT machine_id FROM incidents WHERE status IN ('abierta','en_proceso')").all();
    return visible ? rows.filter((r) => r.machine_id && visible(r.machine_id)).length : rows.length;
  }

  // ---------- Citas de videoatención ----------
  createAppointment(a) {
    this.db.prepare(`INSERT INTO appointments (id, code, title, client_id, customer_name, starts_at, ends_at, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.code, a.title, a.clientId ?? null, a.customerName || '', a.startsAt, a.endsAt, a.createdBy ?? null, now());
    return this.getAppointment(a.id);
  }
  getAppointment(id) { return this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(id) || null; }
  getAppointmentByCode(code) { return this.db.prepare('SELECT * FROM appointments WHERE code = ?').get(code) || null; }
  appointmentCodeExists(code) { return !!this.db.prepare('SELECT 1 FROM appointments WHERE code = ?').get(code); }
  listAppointments({ visible = null, limit = 200 } = {}) {
    const rows = this.db.prepare('SELECT * FROM appointments ORDER BY starts_at DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 1000));
    if (!visible) return rows;
    return rows.filter((r) => visible(r));
  }
  updateAppointment(id, fields) {
    const allowed = ['title', 'customer_name', 'starts_at', 'ends_at', 'cancelled_at', 'client_id'];
    const sets = [], vals = [];
    for (const k of allowed) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
    if (!sets.length) return this.getAppointment(id);
    vals.push(id);
    this.db.prepare(`UPDATE appointments SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.getAppointment(id);
  }
  deleteAppointment(id) { this.db.prepare('DELETE FROM appointments WHERE id = ?').run(id); }

  // --- registro de llamadas ---
  createCall(c) {
    this.db.prepare('INSERT INTO call_logs (id, appointment_id, code, started_at, peers, participants) VALUES (?, ?, ?, ?, 0, ?)')
      .run(c.id, c.appointmentId ?? null, c.code, now(), '[]');
    return this.getCall(c.id);
  }
  getCall(id) { return this.db.prepare('SELECT * FROM call_logs WHERE id = ?').get(id) || null; }
  updateCall(id, fields) {
    const allowed = ['peers', 'participants', 'ended_at'];
    const sets = [], vals = [];
    for (const k of allowed) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE call_logs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  endCall(id, t) { this.db.prepare('UPDATE call_logs SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(t || now(), id); }
  listCalls({ limit = 300 } = {}) { return this.db.prepare('SELECT * FROM call_logs ORDER BY started_at DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 1000)); }

  // ---------- Datacenter ----------
  createDcSensor(s) {
    const t = now();
    this.db.prepare(`INSERT INTO dc_sensors (id, machine_id, key, kind, name, unit, link, warn_low, warn_high, crit_low, crit_high, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(s.id, s.machineId ?? null, s.key, s.kind, s.name, s.unit || '', s.link || '',
        s.warnLow ?? null, s.warnHigh ?? null, s.critLow ?? null, s.critHigh ?? null, t);
    return this.getDcSensor(s.id);
  }
  // ---------- telemetría MQTT ----------
  getTmDevice(machineId) { return this.db.prepare('SELECT * FROM tm_devices WHERE machine_id = ?').get(String(machineId)) || null; }
  listTmDevices() { return this.db.prepare('SELECT * FROM tm_devices').all(); }
  setTmSecret(machineId, hash) {
    const t = now();
    this.db.prepare(`INSERT INTO tm_devices (machine_id, secret_hash, enabled, created_at, rotated_at) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(machine_id) DO UPDATE SET secret_hash = excluded.secret_hash, enabled = 1, rotated_at = excluded.rotated_at`).run(machineId, hash, t, t);
    return this.getTmDevice(machineId);
  }
  setTmEnabled(machineId, enabled) { this.db.prepare('UPDATE tm_devices SET enabled = ? WHERE machine_id = ?').run(enabled ? 1 : 0, machineId); return this.getTmDevice(machineId); }
  touchTmDevice(machineId, ts) { this.db.prepare('UPDATE tm_devices SET last_seen = ? WHERE machine_id = ?').run(ts, machineId); }
  listTmMetrics(machineId) {
    return machineId === undefined
      ? this.db.prepare('SELECT * FROM tm_metrics ORDER BY machine_id, position, key').all()
      : this.db.prepare('SELECT * FROM tm_metrics WHERE machine_id = ? ORDER BY position, key').all(String(machineId));
  }
  getTmMetric(machineId, key) { return this.db.prepare('SELECT * FROM tm_metrics WHERE machine_id = ? AND key = ?').get(String(machineId), String(key)) || null; }
  countTmMetrics(machineId) { return this.db.prepare('SELECT COUNT(*) AS n FROM tm_metrics WHERE machine_id = ?').get(String(machineId)).n; }
  createTmMetric({ machineId, key, label, unit, topic, ts }) {
    const pos = this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM tm_metrics WHERE machine_id = ?').get(machineId).p;
    this.db.prepare(`INSERT OR IGNORE INTO tm_metrics (machine_id, key, label, unit, topic, position, first_ts) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(machineId, key, label, unit, topic, pos, ts);
    return this.getTmMetric(machineId, key);
  }
  updateTmMetric(machineId, key, fields) {
    const cols = ['label', 'unit', 'topic', 'warn_low', 'warn_high', 'crit_low', 'crit_high', 'status', 'hidden', 'position', 'last_ts', 'last_value', 'widget', 'gauge_min', 'gauge_max', 'featured'];
    const sets = []; const values = [];
    for (const k of cols) if (fields[k] !== undefined) { sets.push(`${k} = ?`); values.push(fields[k]); }
    if (sets.length) this.db.prepare(`UPDATE tm_metrics SET ${sets.join(', ')} WHERE machine_id = ? AND key = ?`).run(...values, machineId, key);
    return this.getTmMetric(machineId, key);
  }
  deleteTmMetric(machineId, key) {
    let ok = false;
    this.transaction(() => {
      this.db.prepare('DELETE FROM tm_samples WHERE machine_id = ? AND key = ?').run(machineId, key);
      ok = this.db.prepare('DELETE FROM tm_metrics WHERE machine_id = ? AND key = ?').run(machineId, key).changes > 0;
    });
    return ok;
  }
  /** Guarda (o completa) el resumen de un minuto: combina con lo ya guardado para ese minuto. */
  putTmSample(machineId, key, ts, { sum, n, min, max }) {
    const prev = this.db.prepare('SELECT avg, min, max, n FROM tm_samples WHERE machine_id = ? AND key = ? AND ts = ?').get(machineId, key, ts);
    if (prev) { sum += prev.avg * prev.n; n += prev.n; min = Math.min(min, prev.min); max = Math.max(max, prev.max); }
    this.db.prepare('INSERT OR REPLACE INTO tm_samples (machine_id, key, ts, avg, min, max, n) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(machineId, key, ts, sum / n, min, max, n);
  }
  tmSamples(machineId, key, from, to) {
    return this.db.prepare('SELECT ts, avg, min, max, n FROM tm_samples WHERE machine_id = ? AND key = ? AND ts >= ? AND ts <= ? ORDER BY ts').all(machineId, key, from, to);
  }
  pruneTmSamples(olderThan) { return this.db.prepare('DELETE FROM tm_samples WHERE ts < ?').run(olderThan).changes; }

  // ---------- Tablero (v2.8) ----------
  addUptime(day, machineId, online) {
    this.db.prepare(`INSERT INTO kpi_uptime (day, machine_id, online, total) VALUES (?, ?, ?, 1)
      ON CONFLICT (day, machine_id) DO UPDATE SET online = online + excluded.online, total = total + 1`).run(day, machineId, online ? 1 : 0);
  }
  uptimeSince(day) { return this.db.prepare('SELECT day, machine_id, online, total FROM kpi_uptime WHERE day >= ?').all(day); }
  logAlert(ts, machineId, type) { this.db.prepare('INSERT INTO alert_log (ts, machine_id, type) VALUES (?, ?, ?)').run(ts, machineId ?? null, type); }
  alertsSince(ts) { return this.db.prepare('SELECT ts, machine_id, type FROM alert_log WHERE ts >= ? ORDER BY ts').all(ts); }
  /** Fallas abiertas o que se abrieron o resolvieron desde ts (para el Tablero). */
  incidentsForBoard(ts) {
    return this.db.prepare("SELECT * FROM incidents WHERE status IN ('abierta','en_proceso') OR created_at >= ? OR resolved_at >= ?").all(ts, ts);
  }
  eventsOfKinds(kinds, since, limit = 2000) {
    const marks = kinds.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM events WHERE kind IN (${marks}) AND ts >= ? ORDER BY id DESC LIMIT ?`).all(...kinds, since, limit);
  }
  pruneKpi(beforeDay, beforeTs) {
    this.db.prepare('DELETE FROM kpi_uptime WHERE day < ?').run(beforeDay);
    this.db.prepare('DELETE FROM alert_log WHERE ts < ?').run(beforeTs);
  }

  getDcSensor(id) { return this.db.prepare('SELECT * FROM dc_sensors WHERE id = ?').get(id) || null; }
  getDcSensorByKey(machineId, key) { return this.db.prepare('SELECT * FROM dc_sensors WHERE machine_id IS ? AND key = ?').get(machineId ?? null, key) || null; }
  listDcSensors() { return this.db.prepare('SELECT * FROM dc_sensors ORDER BY machine_id, kind, name').all(); }
  updateDcSensor(id, fields) {
    const allowed = ['name', 'unit', 'link', 'warn_low', 'warn_high', 'crit_low', 'crit_high', 'enabled', 'status', 'last_ts', 'last_value', 'last_extra', 'key'];
    const sets = [], vals = [];
    for (const k of allowed) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
    if (!sets.length) return this.getDcSensor(id);
    vals.push(id);
    this.db.prepare(`UPDATE dc_sensors SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.getDcSensor(id);
  }
  deleteDcSensor(id) { this.db.prepare('DELETE FROM dc_sensors WHERE id = ?').run(id); }
  addDcSample(sensorId, ts, value, extra = null) {
    this.db.prepare('INSERT OR REPLACE INTO dc_samples (sensor_id, ts, value, extra) VALUES (?, ?, ?, ?)').run(sensorId, ts, value, extra);
  }
  dcHistory(sensorId, from) { return this.db.prepare('SELECT ts, value, extra FROM dc_samples WHERE sensor_id = ? AND ts >= ? ORDER BY ts').all(sensorId, from); }
  pruneDcSamples(olderThan) { return this.db.prepare('DELETE FROM dc_samples WHERE ts < ?').run(olderThan).changes; }
  addDcEvent(e) {
    this.db.prepare('INSERT INTO dc_events (sensor_id, ts, state, usr, result, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.sensorId, e.ts || now(), e.state ?? null, e.usr ?? null, e.result ?? null, e.detail ?? null);
  }
  listDcEvents(sensorId, limit = 100) { return this.db.prepare('SELECT * FROM dc_events WHERE sensor_id = ? ORDER BY ts DESC LIMIT ?').all(sensorId, Math.min(Math.max(limit, 1), 500)); }
  createDcCamera(c) {
    this.db.prepare('INSERT INTO dc_cameras (id, machine_id, name, rtsp_url, snapshot_url, location, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
      .run(c.id, c.machineId ?? null, c.name, c.rtspUrl || '', c.snapshotUrl || '', c.location || '', now());
    return this.getDcCamera(c.id);
  }
  getDcCamera(id) { return this.db.prepare('SELECT * FROM dc_cameras WHERE id = ?').get(id) || null; }
  listDcCameras() { return this.db.prepare('SELECT * FROM dc_cameras ORDER BY machine_id, name').all(); }
  updateDcCamera(id, fields) {
    const allowed = ['name', 'rtsp_url', 'snapshot_url', 'location', 'enabled', 'machine_id'];
    const sets = [], vals = [];
    for (const k of allowed) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
    if (!sets.length) return this.getDcCamera(id);
    vals.push(id);
    this.db.prepare(`UPDATE dc_cameras SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.getDcCamera(id);
  }
  deleteDcCamera(id) { this.db.prepare('DELETE FROM dc_cameras WHERE id = ?').run(id); }

  // ---------- SNMP ----------
  listSnmp() { return this.db.prepare('SELECT * FROM snmp_devices ORDER BY machine_id, name').all(); }
  snmpOf(machineId) { return this.db.prepare('SELECT * FROM snmp_devices WHERE machine_id = ? ORDER BY name').all(machineId); }
  getSnmp(id) { return this.db.prepare('SELECT * FROM snmp_devices WHERE id = ?').get(Number(id)) || null; }
  usedSnmpPorts() { return new Set(this.db.prepare('SELECT bind_port FROM snmp_devices').all().map((r) => r.bind_port)); }
  createSnmp(d) {
    const cols = Object.keys(d);
    const r = this.db.prepare(`INSERT INTO snmp_devices (${cols.join(', ')}, created_at) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
      .run(...cols.map((k) => d[k]), now());
    return this.getSnmp(Number(r.lastInsertRowid));
  }
  updateSnmp(id, fields) {
    const cols = Object.keys(fields);
    if (cols.length) this.db.prepare(`UPDATE snmp_devices SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => fields[k]), Number(id));
    return this.getSnmp(id);
  }
  deleteSnmp(id) { return this.db.prepare('DELETE FROM snmp_devices WHERE id = ?').run(Number(id)).changes > 0; }
  addSamples(deviceId, ts, values) {
    const ins = this.db.prepare('INSERT OR REPLACE INTO snmp_samples (device_id, metric, ts, value) VALUES (?, ?, ?, ?)');
    this.transaction(() => { for (const [m, v] of Object.entries(values)) if (Number.isFinite(v)) ins.run(deviceId, m, ts, v); });
  }
  samples(deviceId, metric, from) {
    return this.db.prepare('SELECT ts, value FROM snmp_samples WHERE device_id = ? AND metric = ? AND ts >= ? ORDER BY ts').all(Number(deviceId), metric, from);
  }
  sampleMetrics(deviceId) {
    return this.db.prepare('SELECT DISTINCT metric FROM snmp_samples WHERE device_id = ?').all(Number(deviceId)).map((r) => r.metric);
  }
  pruneSamples(olderThan) { return this.db.prepare('DELETE FROM snmp_samples WHERE ts < ?').run(olderThan).changes; }

  // ---------- clientes ----------
  listClients() {
    return this.db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM machines m WHERE m.client_id = c.id) AS machines
                            FROM clients c ORDER BY c.name`).all();
  }
  getClient(id) { return this.db.prepare('SELECT * FROM clients WHERE id = ?').get(id) || null; }
  clientByName(name) { return this.db.prepare('SELECT * FROM clients WHERE name = ?').get(String(name).trim()) || null; }
  createClient(name) {
    const base = clientSlug(name);
    let id = base;
    for (let i = 2; this.getClient(id); i++) id = `${base.slice(0, 28)}-${i}`;
    this.db.prepare('INSERT INTO clients (id, name, created_at) VALUES (?, ?, ?)').run(id, String(name).trim(), now());
    return this.getClient(id);
  }
  renameClient(id, name) {
    this.transaction(() => {
      this.db.prepare('UPDATE clients SET name = ? WHERE id = ?').run(name, id);
      this.db.prepare('UPDATE machines SET client = ? WHERE client_id = ?').run(name, id);
    });
    return this.getClient(id);
  }
  deleteClient(id) { return this.db.prepare('DELETE FROM clients WHERE id = ?').run(id).changes > 0; }
  setClientGroup(id, groupId) {
    this.db.prepare('UPDATE clients SET group_id = ? WHERE id = ?').run(groupId || null, id);
    return this.getClient(id);
  }

  // ---------- grupos (nivel por encima de los clientes) ----------
  listGroups() {
    return this.db.prepare(`SELECT g.*,
        (SELECT COUNT(*) FROM clients c WHERE c.group_id = g.id) AS clients,
        (SELECT COUNT(*) FROM machines m JOIN clients c ON c.id = m.client_id WHERE c.group_id = g.id) AS machines
      FROM groups g ORDER BY g.position, g.name`).all();
  }
  getGroup(id) { return this.db.prepare('SELECT * FROM groups WHERE id = ?').get(String(id)) || null; }
  /** Busca por nombre sin distinguir mayúsculas ni acentos (COLLATE NOCASE de SQLite solo cubre ASCII). */
  groupByName(name) {
    const key = groupKey(name);
    return this.db.prepare('SELECT * FROM groups').all().find((g) => groupKey(g.name) === key) || null;
  }
  createGroup({ name, color = '' }) {
    const base = clientSlug(name).replace(/^cliente$/, 'grupo');
    let id = base;
    for (let i = 2; this.getGroup(id); i++) id = `${base.slice(0, 28)}-${i}`;
    const pos = this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM groups').get().p;
    this.db.prepare('INSERT INTO groups (id, name, color, position, created_at) VALUES (?, ?, ?, ?, ?)').run(id, String(name).trim(), color, pos, now());
    return this.getGroup(id);
  }
  updateGroup(id, fields) {
    const sets = []; const values = [];
    for (const k of ['name', 'color', 'position']) if (fields[k] !== undefined) { sets.push(`${k} = ?`); values.push(fields[k]); }
    if (sets.length) this.db.prepare(`UPDATE groups SET ${sets.join(', ')} WHERE id = ?`).run(...values, String(id));
    return this.getGroup(id);
  }
  /** Borra el grupo; sus clientes quedan sin grupo (no se borra ningún cliente ni máquina). */
  deleteGroup(id) {
    let ok = false;
    this.transaction(() => {
      this.db.prepare('UPDATE clients SET group_id = NULL WHERE group_id = ?').run(String(id));
      ok = this.db.prepare('DELETE FROM groups WHERE id = ?').run(String(id)).changes > 0;
    });
    return ok;
  }

  // ---------- usuarios ----------
  countUsers() { return this.db.prepare('SELECT COUNT(*) AS n FROM users').get().n; }
  countAdmins(exceptId = 0) { return this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND enabled = 1 AND id <> ?").get(exceptId).n; }
  listUsers() { return this.db.prepare('SELECT * FROM users ORDER BY role, username').all(); }
  getUser(id) { return this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null; }
  userByName(username) { return this.db.prepare('SELECT * FROM users WHERE username = ?').get(String(username)) || null; }
  createUser(u) {
    const r = this.db.prepare(`INSERT INTO users (username, name, role, client_id, password_hash, must_change, created_at)
                               VALUES (?, ?, ?, ?, ?, ?, ?)`).run(u.username, u.name || '', u.role, u.clientId ?? null, u.passwordHash, u.mustChange ? 1 : 0, now());
    return this.getUser(Number(r.lastInsertRowid));
  }
  updateUser(id, fields) {
    const allowed = ['name', 'role', 'client_id', 'password_hash', 'must_change', 'totp_secret', 'totp_enabled', 'totp_last_step', 'enabled', 'failed_count', 'locked_until', 'last_login_at'];
    const sets = []; const values = [];
    for (const k of allowed) if (fields[k] !== undefined) { sets.push(`${k} = ?`); values.push(fields[k]); }
    if (sets.length) this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values, Number(id));
    return this.getUser(id);
  }
  deleteUser(id) { return this.db.prepare('DELETE FROM users WHERE id = ?').run(Number(id)).changes > 0; }
  userClientIds(userId) { return this.db.prepare('SELECT client_id FROM user_clients WHERE user_id = ?').all(Number(userId)).map((r) => r.client_id); }
  setUserClients(userId, ids) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM user_clients WHERE user_id = ?').run(Number(userId));
      const ins = this.db.prepare('INSERT INTO user_clients (user_id, client_id) VALUES (?, ?)');
      for (const c of new Set(ids)) ins.run(Number(userId), c);
    });
  }

  // ---------- sesiones ----------
  createSession(idHash, userId, { ip = '', userAgent = '', hours }) {
    const t = now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(t);
    this.db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(idHash, userId, t, t + hours * 3600, t, String(ip).slice(0, 64), String(userAgent).slice(0, 200));
  }
  getSession(idHash) {
    const s = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(idHash);
    if (!s) return null;
    if (s.expires_at < now()) { this.deleteSession(idHash); return null; }
    if (now() - s.last_seen > 60) this.db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now(), idHash);
    return s;
  }
  deleteSession(idHash) { this.db.prepare('DELETE FROM sessions WHERE id = ?').run(idHash); }
  deleteUserSessions(userId, exceptIdHash = '') { this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(Number(userId), exceptIdHash); }

  // ---------- códigos de instalación ----------
  createEnrollment(e) {
    const r = this.db.prepare(`INSERT INTO enrollments (code_hash, hint, machine_id, client_id, server_addr, created_by, created_at, expires_at, services, visitor_id, auto_services, reuse, telemetry, control)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.codeHash, e.hint, e.machineId ?? null, e.clientId ?? null, e.serverAddr, e.createdBy ?? null, now(), e.expiresAt,
        JSON.stringify(e.services || []), e.visitorId ?? null, e.autoServices ? 1 : 0, e.reuse ? 1 : 0, e.telemetry ? 1 : 0, e.control ? 1 : 0);
    return this.getEnrollment(Number(r.lastInsertRowid));
  }
  getEnrollment(id) { return this.db.prepare('SELECT * FROM enrollments WHERE id = ?').get(Number(id)) || null; }
  enrollmentByHash(hash) { return this.db.prepare('SELECT * FROM enrollments WHERE code_hash = ?').get(hash) || null; }
  listEnrollments(limit = 50) {
    // Se conservan 7 días para la auditoría; los eventos guardan el resto
    this.db.prepare('DELETE FROM enrollments WHERE expires_at < ?').run(now() - 7 * 86400);
    return this.db.prepare('SELECT * FROM enrollments ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 200));
  }
  /** Marca el código como usado solo si sigue vigente. false = ya usado, vencido o revocado (canje doble). */
  useEnrollment(id, { ip, host }) {
    return this.db.prepare(`UPDATE enrollments SET used_at = ?, used_ip = ?, used_host = ?
                            WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
      .run(now(), String(ip).slice(0, 64), String(host).slice(0, 64), Number(id), now()).changes > 0;
  }
  setEnrollmentMachine(id, machineId) { this.db.prepare('UPDATE enrollments SET used_machine = ? WHERE id = ?').run(machineId, Number(id)); }
  revokeEnrollment(id) {
    return this.db.prepare('UPDATE enrollments SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now(), Number(id)).changes > 0;
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}

module.exports = { open, clientSlug };
