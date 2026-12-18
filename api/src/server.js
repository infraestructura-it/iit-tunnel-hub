'use strict';
// IIT Tunnel Hub — API de registro y monitoreo de máquinas conectadas por frp.
// Dos servidores HTTP:
//   1. Panel + API de administración (PORT, protegido con ADMIN_TOKEN)
//   2. Server plugin para frps (PLUGIN_PORT, solo red interna)

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { config, validate } = require('./config');
const { open } = require('./db');
const { FrpsClient } = require('./frps');
const { createPluginHandler } = require('./plugin');
const M = require('./machines');
const { PLATFORMS, ACCESS_PLATFORMS, howToConnect } = require('./installers');
const A = require('./alerts');
const { AIService, AIError, viewMessages } = require('./ai');
const SC = require('./ai-scope');
const { TelegramBot } = require('./telegram');
const AU = require('./auth');
const { BackupService } = require('./backup');
const ST = require('./status');
const { HubFrpc } = require('./hubfrpc');
const { SnmpMonitor } = require('./snmp-monitor');
const SD = require('./snmp-devices');
const { PROFILES: SNMP_PROFILES } = require('./snmp-profiles');
const { requestContext } = require('./context');
const E = require('./enroll');
const WS = require('./ws');
const { RemoteService, browserKind, KINDS: REMOTE_KINDS } = require('./remote');
const MAIL = require('./mailer');
const INC = require('./incidents');
const { CitaService, view: citaView, callView, phase: citaPhase } = require('./citas');
const DC = require('./datacenter');
const TM = require('./telemetry');
const { MqttBroker } = require('./mqtt');
const CT = require('./control');
const DD = require('./dc-diagram');
const KPI = require('./kpi');
const MT = require('./matter');
const PR = require('./protocolos');
const PBK = require('./protocolos-bk');

const VERSION = '2.11.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// ---------- utilidades HTTP ----------

// Contadores desde el arranque, para la página de estado
const stats = {
  startedAt: Date.now(),
  plugin: { calls: 0, rejects: 0, errors: 0, byOp: {}, lastAt: null },
  api: { requests: 0, errors: 0, lastError: null },
};

function send(res, status, data, headers = {}) {
  const isBin = Buffer.isBuffer(data);
  const isText = typeof data === 'string';
  const body = isText || isBin ? data : JSON.stringify(data);
  res.writeHead(status, {
    'content-type': isBin ? 'application/octet-stream' : isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new M.HttpError(413, 'cuerpo demasiado grande')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(M.bad('JSON inválido')); }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isAdmin(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  return token.length > 0 && safeEqual(token, config.adminToken);
}

// ---------- estáticos del panel ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.sh': 'text/plain; charset=utf-8' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, { error: 'no encontrado' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'no encontrado' });
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(data);
  });
}

// ---------- vistas ----------

// Índice de accesos a servicios privados: por servicio (quién entra) y por visitante (a qué entra)
function accessIndex(list) {
  const byService = new Map();
  const byVisitor = new Map();
  for (const a of list) {
    if (!byService.has(a.service_id)) byService.set(a.service_id, []);
    byService.get(a.service_id).push(a);
    if (!byVisitor.has(a.visitor_id)) byVisitor.set(a.visitor_id, []);
    byVisitor.get(a.visitor_id).push(a);
  }
  return { byService, byVisitor };
}
const NO_ACCESS = { byService: new Map(), byVisitor: new Map() };

function accessView(a, status) {
  const h = howToConnect(a);
  return {
    id: a.id,
    machine: a.owner_id,
    service: a.service,
    visitor: a.visitor_id,
    bindPort: a.bind_port,
    remotePort: a.local_port,
    kind: h.kind,
    connect: h.cmd,
    serviceOnline: status.proxies.get(`${a.owner_id}.${a.service}`)?.status === 'online',
    visitorOnline: status.clients.has(a.visitor_id),
    createdAt: a.created_at,
  };
}

function serviceView(s, machineId, status, access = NO_ACCESS) {
  const proxy = status.proxies.get(`${machineId}.${s.name}`);
  return {
    name: s.name,
    type: s.type,
    localIp: s.local_ip,
    localPort: s.local_port,
    subdomain: s.subdomain,
    remotePort: s.remote_port,
    tlsMode: s.tls_mode,
    publicUrl: M.publicUrl(s, config.frps),
    private: s.type === 'stcp',
    remote: browserKind(s),
    access: s.type === 'stcp' ? (access.byService.get(s.id) || []).map((a) => accessView(a, status)) : undefined,
    status: proxy ? proxy.status : 'sin_registro',
    connections: proxy?.curConns ?? 0,
    trafficInToday: proxy?.todayTrafficIn ?? 0,
    trafficOutToday: proxy?.todayTrafficOut ?? 0,
  };
}

/** Vista para el rol cliente: estado y servicios, sin datos internos de IIT (IA, accesos privados). */
function clientMachineView(v) {
  return {
    id: v.id, name: v.name, client: v.client, description: v.description, enabled: v.enabled, online: v.online,
    stateSince: v.stateSince, connection: v.connection, lastLogin: v.lastLogin, createdAt: v.createdAt,
    services: v.services.map((s) => ({
      name: s.name, type: s.type, private: s.private, publicUrl: s.publicUrl, localPort: s.localPort, status: s.status,
      trafficInToday: s.trafficInToday, trafficOutToday: s.trafficOutToday,
    })),
    visits: [],
  };
}

let agentInfo = () => null; // la fija main() con el registro de agentes WebRTC

function machineView(m, services, status, access = NO_ACCESS) {
  const live = status.clients.get(m.id);
  return {
    id: m.id,
    name: m.name,
    client: m.client,
    clientId: m.client_id ?? null,
    description: m.description,
    enabled: !!m.enabled,
    alerts: !!m.alerts,
    ai: (() => { try { return !!JSON.parse(m.ai_scope || '{}').enabled; } catch { return false; } })(),
    online: !!live,
    stateSince: m.state_since || null,
    connection: live ? {
      clientIp: live.clientIP,
      hostname: live.hostname,
      version: live.version,
      connectedSince: live.lastConnectedAt || live.firstConnectedAt || null,
    } : null,
    lastLogin: m.last_login_at ? {
      at: m.last_login_at,
      address: m.last_client_address,
      hostname: m.last_hostname,
      os: m.last_os,
      arch: m.last_arch,
      version: m.last_version,
    } : null,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    services: services.map((s) => serviceView(s, m.id, status, access)),
    visits: (access.byVisitor.get(m.id) || []).map((a) => accessView(a, status)),
    agent: agentInfo(m.id),
  };
}

// ---------- permisos ----------

/** Alcance de un usuario: admin ve todo; técnico, sus clientes asignados; cliente, el suyo. */
function accessFor(store, u, via) {
  const clientIds = u.role === 'admin' ? null
    : new Set(u.role === 'tecnico' ? store.userClientIds(u.id) : (u.client_id ? [u.client_id] : []));
  return new AU.Access({ user: u, role: u.role, clientIds, via });
}

// ---------- rutas de la API ----------

function createApi(store, frps, monitor, ai, plugin, extra = {}) {
  const { backups, bot = {}, pluginListening = () => true, snmp = null, hub = null, remote = null, citas = null, telemetry = null, broker = null, control = null, dcDiagram = null, kpi = null, matter = null, protocolos = null } = extra;
  /** Visitante del broker MQTT del hub para el archivo de accesos de la máquina (si tiene telemetría activa). */
  const mqttFor = (m) => (config.mqtt.enabled && telemetry && store.getTmDevice(m.id)?.enabled
    ? { secretKey: telemetry.tunnelSecret(), bindPort: config.mqtt.tunnelPort } : null);
  const routes = [];
  /**
   * perm: 'public' (sin sesión) · 'session' (cualquier usuario, incluso con cambio de contraseña pendiente)
   *       'any' (cualquier rol) · 'staff' (admin y técnico, por defecto) · 'admin'
   */
  const route = (method, pattern, handler, perm = 'staff') => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, perm });
  };

  /** Máquina visible para quien pregunta (404 si no la ve) y, si write, que pueda operarla (403). */
  const hasControl = (id) => !!(control && (control.pins(id).length || control.sensors(id).length));
  const mustMachine = (id, ctx, { write = true } = {}) => {
    const m = store.getMachine(id);
    if (!m || !ctx.canSee(m)) throw new M.HttpError(404, `no existe la máquina "${id}"`);
    if (write && !ctx.canWrite(m)) throw new M.HttpError(403, 'su usuario solo puede consultar esta máquina');
    return m;
  };
  const visibleMachines = (ctx) => store.listMachines().filter((m) => ctx.canSee(m));
  const visibleIds = (ctx) => new Set(visibleMachines(ctx).map((m) => m.id));

  const access = () => accessIndex(store.listAccess());
  const shape = (ctx, v) => (ctx.role === 'cliente' ? clientMachineView(v) : v);
  const view = async (m, ctx) => shape(ctx, machineView(m, store.servicesOf(m.id), await frps.status(), access()));

  /** Resuelve el cliente de una máquina: por clientId o por nombre. El admin crea clientes nuevos al vuelo. */
  const resolveClient = (body, ctx) => {
    if (body.clientId !== undefined && body.clientId !== null && body.clientId !== '') {
      const c = store.getClient(String(body.clientId));
      if (!c || !ctx.canUseClient(c.id)) throw new M.HttpError(404, `no existe el cliente "${body.clientId}"`);
      return c;
    }
    const name = String(body.client ?? '').trim().slice(0, 80);
    if (!name) {
      if (!ctx.isAdmin) throw M.bad('elija el cliente de la máquina');
      return null;
    }
    const c = store.clientByName(name);
    if (c) {
      if (!ctx.canUseClient(c.id)) throw new M.HttpError(403, `no tiene asignado el cliente "${name}"`);
      return c;
    }
    if (!ctx.isAdmin) throw new M.HttpError(403, `el cliente "${name}" no existe o no lo tiene asignado`);
    const nc = store.createClient(name);
    store.event(null, 'cliente_creado', nc.name, 0);
    return nc;
  };
  // Las máquinas dueñas de servicios privados se reconectan para que frps tome la clave y los visitantes nuevos
  const reload = (ids) => { for (const id of new Set(ids)) plugin?.requestReload(id); };

  // Público, para monitores externos (Uptime Kuma, etc.): 503 si la base no escribe o frps no responde
  route('GET', '/api/health', async () => {
    const h = await ST.health({ store, frps, backups, version: VERSION });
    return [h.code, h.body];
  }, 'public');

  // ---------- estado del hub y respaldos (administrador) ----------

  route('GET', '/api/status', async () => [200, await ST.gather({
    config, store, frps, monitor, bot, ai, backups, stats, version: VERSION, pluginListening, hub, snmp,
  })], 'admin');

  route('GET', '/api/backups', async () => [200, {
    settings: backups.settings(), state: backups.state(), encrypted: !!config.backupKey,
    dir: path.resolve(config.backupDir), nextAt: backups.nextAt() ? Math.floor(backups.nextAt() / 1000) : null, list: backups.list(),
  }], 'admin');
  route('PUT', '/api/backups/settings', async (req) => {
    const s = backups.updateSettings(await readJson(req), M.bad);
    store.event(null, 'respaldos_configurados', `${s.enabled ? `diario a las ${String(s.hour).padStart(2, '0')}:00` : 'apagados'} · conservar ${s.keep}`, 0);
    return [200, s];
  }, 'admin');
  route('POST', '/api/backups', async () => {
    const r = await backups.run('manual');
    if (!r.ok) throw new M.HttpError(500, `el respaldo falló: ${r.error}`);
    return [201, r];
  }, 'admin');
  route('GET', '/api/backups/:name', async (_req, p) => {
    const f = backups.file(p.name);
    if (!f) throw new M.HttpError(404, 'no existe ese respaldo');
    store.event(null, 'respaldo_descargado', p.name, 0);
    return [200, fs.readFileSync(f), { 'content-disposition': `attachment; filename="${p.name}"` }];
  }, 'admin');
  route('DELETE', '/api/backups/:name', async (_req, p) => {
    if (!backups.remove(p.name)) throw new M.HttpError(404, 'no existe ese respaldo');
    store.event(null, 'respaldo_eliminado', p.name, 0);
    return [200, { deleted: p.name }];
  }, 'admin');

  // ---------- Protocolos (v2.10): RS485/Modbus, Modbus TCP y Telnet ----------
  const mustProto = () => { if (!protocolos) throw new M.HttpError(503, 'el módulo Protocolos no está disponible'); };
  const pr = async (fn) => {
    try { return await fn(); } catch (e) { if (e instanceof PR.HttpErr) throw new M.HttpError(e.status, e.message); throw e; }
  };
  const protoPush = (m) => protocolos.push(m.id);

  route('GET', '/api/protocolos', async (_req, _p, ctx) => {
    mustProto();
    const counts = protocolos.counts();
    const list = visibleMachines(ctx).map((m) => {
      const ag = remote?.agentInfo(m.id) || null;
      const c = counts.get(m.id) || { buses: 0, devices: 0, queries: 0, bacnet: 0, knx: 0 };
      return { machineId: m.id, name: m.name, client: m.client, os: ag?.os || '', agent: ag ? { online: true, version: ag.version, protocolos: ag.caps.includes('protocolos') } : { online: false }, ...c };
    });
    return [200, ctx.role === 'cliente' ? list.filter((d) => d.devices || d.queries || d.bacnet || d.knx) : list];
  }, 'any');

  route('GET', '/api/protocolos/:id', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx, { write: false });
    const client = ctx.role === 'cliente';
    const v = protocolos.view(m, { client });
    if (client && !v.equipos.length && !v.consultas.length && !v.bacnet.length && !v.knx?.direcciones.length) throw new M.HttpError(404, 'máquina no encontrada');
    return [200, { ...v, canConfigure: !client && ctx.canWrite(m), ...(client ? {} : { perfiles: PR.profilesView(), funciones: PR.FUNCS, baudios: PR.BAUDS, ...PBK.catalogs() }) }];
  }, 'any');

  route('PUT', '/api/protocolos/:id/buses/:bid', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const b = await pr(async () => protocolos.saveBus(m.id, PR.normalizeBus(p.bid, await readJson(req))));
    protoPush(m);
    const gw = b.gateway ? ` · pasarela Modbus TCP :${b.gateway.puerto} (${b.gateway.acceso === 'red' ? `red: ${b.gateway.permitidas.join(', ')}` : 'solo el equipo'}${b.gateway.soloLectura ? ', solo lectura' : ', con escritura'})` : '';
    store.event(m.id, 'protocolo_bus', `${b.name}: ${b.port} ${b.baud} ${b.data_bits}${b.parity}${b.stop_bits}${gw}`, 0);
    return [200, protocolos.view(m)];
  });

  route('DELETE', '/api/protocolos/:id/buses/:bid', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const b = await pr(() => protocolos.deleteBus(m.id, p.bid));
    protoPush(m);
    store.event(m.id, 'protocolo_bus_quitado', b.name, 0);
    return [200, { deleted: b.id }];
  });

  const saveDev = async (req, p, ctx, id) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const d = await pr(() => protocolos.saveDevice(m.id, id, PR.normalizeDevice(body, protocolos.buses(m.id).map((b) => b.id))));
    protoPush(m);
    store.event(m.id, id ? 'protocolo_equipo_editado' : 'protocolo_equipo', `${d.name} · Modbus ${d.transport === 'rtu' ? `RTU ${d.bus_id}` : `TCP ${d.host}:${d.tcp_port}`} · unidad ${d.unit} · ${d.registers.length} registros`, 0);
    return [id ? 200 : 201, protocolos.deviceView(m.id, d)];
  };
  route('POST', '/api/protocolos/:id/equipos', (req, p, ctx) => saveDev(req, p, ctx, null));
  route('PUT', '/api/protocolos/:id/equipos/:eid', (req, p, ctx) => saveDev(req, p, ctx, p.eid));

  route('DELETE', '/api/protocolos/:id/equipos/:eid', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const d = await pr(() => protocolos.deleteDevice(m.id, p.eid));
    protoPush(m);
    store.event(m.id, 'protocolo_equipo_quitado', d.name, 0);
    return [200, { deleted: d.id }];
  });

  // Escribir en un equipo (consignas, relés): solo personal con escritura sobre la máquina, auditado
  route('POST', '/api/protocolos/:id/equipos/:eid/escribir', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const r = await pr(() => protocolos.write(m.id, p.eid, String(body.clave || ''), body.valor));
    store.event(m.id, 'protocolo_escritura', `${r.device.name} · ${r.register.nombre} → ${r.value}${r.register.unidad ? ' ' + r.register.unidad : ''}`, 0);
    return [200, protocolos.deviceView(m.id, protocolos.device(m.id, p.eid))];
  });

  route('POST', '/api/protocolos/:id/leer', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    return [200, await pr(async () => protocolos.read(m.id, await readJson(req)))];
  });

  const saveQ = async (req, p, ctx, id) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const q = await pr(() => protocolos.saveQuery(m.id, id, PR.normalizeQuery(body, id ? protocolos.query(m.id, id) : null)));
    protoPush(m);
    store.event(m.id, id ? 'protocolo_consulta_editada' : 'protocolo_consulta', `${q.name} · Telnet ${q.host}:${q.port} · ${q.patterns.length} valores`, 0);
    return [id ? 200 : 201, protocolos.queryView(m.id, q)];
  };
  route('POST', '/api/protocolos/:id/consultas', (req, p, ctx) => saveQ(req, p, ctx, null));
  route('PUT', '/api/protocolos/:id/consultas/:qid', (req, p, ctx) => saveQ(req, p, ctx, p.qid));

  route('DELETE', '/api/protocolos/:id/consultas/:qid', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const q = await pr(() => protocolos.deleteQuery(m.id, p.qid));
    protoPush(m);
    store.event(m.id, 'protocolo_consulta_quitada', q.name, 0);
    return [200, { deleted: q.id }];
  });

  // Terminal Telnet o serie en el navegador: ticket de un uso (60 s); el WebSocket la abre en el agente
  route('POST', '/api/protocolos/:id/terminal', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    if (!remote?.agentOnline(m.id)) throw new M.HttpError(409, 'el agente del equipo no está conectado');
    if (!protocolos.agentCan(m.id)) throw new M.HttpError(409, 'el agente del equipo no soporta Protocolos: actualícelo (iit-agente ≥ 1.7)');
    const body = await readJson(req);
    let open;
    if (body.tipo === 'serie') {
      const b = protocolos.bus(m.id, body.bus);
      if (!b) throw M.bad('elija un bus del equipo');
      open = { tipo: 'serie', bus: b.id, ruta: b.port };
    } else if (body.tipo === 'telnet') {
      open = await pr(async () => ({ tipo: 'telnet', host: PR.validHost(body.host), puerto: Number(body.puerto ?? 23) }));
      if (!Number.isInteger(open.puerto) || open.puerto < 1 || open.puerto > 65535) throw M.bad('puerto inválido');
    } else if (body.tipo === 'knx_monitor') {
      const k = protocolos.knx(m.id);
      if (!k || !k.enabled) throw new M.HttpError(409, 'KNX no está activo en este equipo');
      if (!protocolos.agentCanBK(m.id)) throw new M.HttpError(409, 'el agente del equipo no soporta KNX: actualícelo (iit-agente ≥ 1.8)');
      open = { tipo: 'knx_monitor' };
    } else throw M.bad('tipo: telnet, serie o knx_monitor');
    const ticket = protocolos.ticket(m.id, ctx.actor, open);
    const label = open.tipo === 'telnet' ? `${open.host}:${open.puerto}` : open.tipo === 'serie' ? `${open.bus} (${open.ruta})` : 'Monitor de bus KNX';
    return [201, { ticket, ws: '/api/protocolos/ws', machine: { id: m.id, name: m.name }, tipo: open.tipo, label }];
  });

  // ---------- BACnet/IP (v2.11) ----------
  route('POST', '/api/protocolos/:id/bacnet/descubrir', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    return [200, await pr(async () => protocolos.discoverBacnet(m.id, await readJson(req)))];
  });

  route('POST', '/api/protocolos/:id/bacnet/objetos', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    return [200, await pr(async () => protocolos.bacnetObjects(m.id, await readJson(req)))];
  });

  const saveBac = async (req, p, ctx, id) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const d = await pr(() => protocolos.saveBacnet(m.id, id, PBK.normalizeBacnetDevice(body)));
    protoPush(m);
    store.event(m.id, id ? 'protocolo_equipo_editado' : 'protocolo_equipo', `${d.name} · BACnet ${d.host}:${d.port} · dispositivo ${d.instance} · ${d.objects.length} objetos${d.cov ? ' · COV' : ''}`, 0);
    return [id ? 200 : 201, protocolos.bacnetView(m.id, d)];
  };
  route('POST', '/api/protocolos/:id/bacnet', (req, p, ctx) => saveBac(req, p, ctx, null));
  route('PUT', '/api/protocolos/:id/bacnet/:bid', (req, p, ctx) => saveBac(req, p, ctx, p.bid));

  route('DELETE', '/api/protocolos/:id/bacnet/:bid', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const d = await pr(() => protocolos.deleteBacnet(m.id, p.bid));
    protoPush(m);
    store.event(m.id, 'protocolo_equipo_quitado', `${d.name} (BACnet)`, 0);
    return [200, { deleted: d.id }];
  });

  route('POST', '/api/protocolos/:id/bacnet/:bid/escribir', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const r = await pr(() => protocolos.writeBacnet(m.id, p.bid, String(body.clave || ''), body.valor === null ? null : body.valor, body.prioridad));
    store.event(m.id, 'bacnet_escritura', `${r.device.name} · ${r.object.nombre} → ${r.value === null ? 'liberado' : `${r.value}${r.object.unidad ? ' ' + r.object.unidad : ''}`} (prioridad ${r.priority})`, 0);
    return [200, protocolos.bacnetView(m.id, protocolos.bacnetDevice(m.id, p.bid))];
  });

  // ---------- KNX (v2.11) ----------
  route('PUT', '/api/protocolos/:id/knx', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const k = await pr(async () => protocolos.saveKnx(m.id, PBK.normalizeKnx(await readJson(req))));
    protoPush(m);
    store.event(m.id, 'protocolo_knx', `interfaz KNX/IP ${k.host}:${k.port}${k.enabled ? '' : ' (pausada)'}`, 0);
    return [200, protocolos.knxView(m.id)];
  });

  route('DELETE', '/api/protocolos/:id/knx', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const k = await pr(() => protocolos.deleteKnx(m.id));
    protoPush(m);
    store.event(m.id, 'protocolo_knx_quitado', `interfaz KNX/IP ${k.host}:${k.port}`, 0);
    return [200, { deleted: true }];
  });

  // Importar de ETS (.knxproj sin contraseña o CSV de direcciones de grupo): solo devuelve la lista, no guarda
  route('POST', '/api/protocolos/:id/knx/importar', async (req, p, ctx) => {
    mustProto();
    mustMachine(p.id, ctx);
    const body = await readJson(req, 28 * 1024 * 1024);
    if (typeof body.b64 !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(body.b64)) throw M.bad('envíe el archivo en base64');
    const rows = await pr(async () => PBK.importEts(body.nombre, Buffer.from(body.b64, 'base64')));
    return [200, { total: rows.length, soportadas: rows.filter((r) => r.dpt).length, direcciones: rows.slice(0, PBK.MAX_KNX_ADDR * 5) }];
  });

  route('PUT', '/api/protocolos/:id/knx/direcciones', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req, 1024 * 1024);
    const n = await pr(() => protocolos.saveKnxAddresses(m.id, body.direcciones, { replace: !!body.reemplazar }));
    protoPush(m);
    store.event(m.id, body.importado ? 'knx_importado' : 'protocolo_knx_direcciones', `${n} direcciones de grupo${body.reemplazar ? ' (lista reemplazada)' : ''}${body.importado ? ` desde ${String(body.importado).slice(0, 60)}` : ''}`, 0);
    return [200, protocolos.knxView(m.id)];
  });

  route('DELETE', '/api/protocolos/:id/knx/direcciones/:ga', async (_req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    const a = await pr(() => protocolos.deleteKnxAddress(m.id, String(p.ga).replace(/-/g, '/')));
    protoPush(m);
    store.event(m.id, 'protocolo_knx_direcciones', `quitada ${a.ga} ${a.name}`, 0);
    return [200, { deleted: a.ga }];
  });

  route('POST', '/api/protocolos/:id/knx/escribir', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const r = await pr(() => protocolos.writeKnx(m.id, body.ga, body.valor));
    store.event(m.id, 'knx_escritura', `${r.address.ga} ${r.address.name} → ${r.value}${r.address.unit ? ' ' + r.address.unit : ''}`, 0);
    return [200, { ga: r.address.ga, valor: r.value }];
  });

  route('POST', '/api/protocolos/:id/knx/leer', async (req, p, ctx) => {
    mustProto();
    const m = mustMachine(p.id, ctx);
    return [200, await pr(async () => protocolos.readKnx(m.id, (await readJson(req)).ga))];
  });

  // ---------- Matter / Thread (v2.9) ----------
  const mustMatter = () => { if (!matter) throw new M.HttpError(503, 'el módulo Matter no está disponible'); };
  const mt = async (fn) => {
    try { return await fn(); } catch (e) { if (e instanceof MT.HttpErr) throw new M.HttpError(e.status, e.message); throw e; }
  };
  const matterSummary = (m, ctx) => {
    const v = matter.view(m, { client: ctx.role === 'cliente' });
    return { machineId: v.machineId, name: v.name, client: v.client, clientId: m.client_id, enabled: v.enabled, agent: v.agent,
      connected: !!v.server?.connected, devices: v.devices.length, available: v.devices.filter((d) => d.available).length };
  };

  // Lista: el personal ve sus equipos (para activar el módulo); el cliente, solo los que lo tienen activo
  route('GET', '/api/matter', async (_req, _p, ctx) => {
    mustMatter();
    const list = visibleMachines(ctx).map((m) => matterSummary(m, ctx));
    return [200, ctx.role === 'cliente' ? list.filter((d) => d.enabled) : list];
  }, 'any');

  route('GET', '/api/matter/:id', async (_req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx, { write: false });
    const v = matter.view(m, { client: ctx.role === 'cliente' });
    if (ctx.role === 'cliente' && !v.enabled) throw new M.HttpError(404, 'máquina no encontrada');
    return [200, { ...v, canConfigure: ctx.role !== 'cliente' && ctx.canWrite(m), hubUrl: E.baseUrl(_req, config) }];
  }, 'any');

  // Activar / desactivar el módulo en el equipo (los dispositivos siguen emparejados en la Raspberry)
  route('PUT', '/api/matter/:id', async (req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    if (typeof body.enabled !== 'boolean') throw M.bad('enabled debe ser true o false');
    const before = matter.enabled(m.id);
    matter.setEnabled(m.id, body.enabled);
    if (before !== body.enabled) store.event(m.id, body.enabled ? 'matter_activado' : 'matter_desactivado', '', 0);
    return [200, matter.view(m)];
  });

  route('POST', '/api/matter/:id/commission', async (req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const node = await mt(() => matter.commission(m.id, body.code, body.networkOnly));
    store.event(m.id, 'matter_emparejado', node ? `nodo ${node}` : '', 0);
    return [200, { node, ...matter.view(m) }];
  });

  route('POST', '/api/matter/:id/wifi', async (req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    await mt(() => matter.wifi(m.id, body.ssid, body.password));
    store.event(m.id, 'matter_wifi', `red ${String(body.ssid).slice(0, 32)}`, 0); // la clave no queda en ningún lado del hub
    return [200, { ok: true }];
  });

  route('PATCH', '/api/matter/:id/devices/:node', async (req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const d = await mt(() => matter.rename(m.id, p.node, body.name));
    return [200, matter.deviceView(m.id, d)];
  });

  route('DELETE', '/api/matter/:id/devices/:node', async (_req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx);
    const d = await mt(() => matter.remove(m.id, p.node));
    store.event(m.id, 'matter_quitado', `${d.name} (nodo ${d.node_id})`, 0);
    return [200, { deleted: d.node_id }];
  });

  // Accionar: cualquier rol que vea la máquina (como las salidas GPIO); queda auditado con el usuario
  route('POST', '/api/matter/:id/devices/:node/command', async (req, p, ctx) => {
    mustMatter();
    const m = mustMachine(p.id, ctx, { write: false });
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const v = await mt(() => matter.act(m.id, p.node, body.endpoint, body.action, body.value));
    const what = body.action === 'nivel' ? `nivel ${Math.round(Number(body.value))} %` : { on: 'encendido', off: 'apagado', toggle: 'alternado' }[body.action];
    store.event(m.id, 'matter_accion', `${v.name} → ${what}`, 0);
    return [200, v];
  }, 'any');

  // Tablero de operación (v2.8): KPIs de las máquinas que ve el usuario (cliente: sin actividad ni sesiones)
  route('GET', '/api/tablero', async (_req, _p, ctx) => {
    if (!kpi) throw new M.HttpError(503, 'el tablero no está disponible');
    const status = await frps.status();
    const ids = ctx.clientIds === null ? null : visibleIds(ctx);
    return [200, { version: VERSION, ...kpi.board({ ids, staff: ctx.role !== 'cliente', client: ctx.role === 'cliente', status }) }];
  }, 'any');

  route('GET', '/api/summary', async (_req, _p, ctx) => {
    const status = await frps.status();
    const machines = visibleMachines(ctx);
    const ids = new Set(machines.map((m) => m.id));
    const services = store.listServices().filter((s) => ids.has(s.machine_id));
    const base = {
      version: VERSION,
      machines: machines.length,
      enabled: machines.filter((m) => m.enabled).length,
      online: machines.filter((m) => status.clients.has(m.id)).length,
      services: services.length,
    };
    if (ctx.role === 'cliente') {
      return [200, { ...base, frps: { reachable: status.reachable, version: status.server?.version ?? null, subdomainHost: config.frps.subdomainHost } }];
    }
    return [200, {
      ...base,
      ai: (() => { const a = ai.settings(); return { enabled: a.enabled, ready: ai.ready(), pending: ai.pending().filter((x) => ids.has(x.machine_id)).length }; })(),
      alerts: (() => { const a = A.loadSettings(store); return { telegram: !!(a.telegram.botToken && a.telegram.chatId), webhooks: a.webhooks.length, graceSeconds: a.graceSeconds }; })(),
      incidents: { open: store.countOpenIncidents((id) => ids.has(id)) },
      frps: {
        reachable: status.reachable,
        error: status.error,
        version: status.server?.version ?? null,
        clientCounts: status.server?.clientCounts ?? null,
        totalTrafficIn: status.server?.totalTrafficIn ?? null,
        totalTrafficOut: status.server?.totalTrafficOut ?? null,
        publicAddr: config.frps.publicAddr,
        bindPort: config.frps.bindPort,
        clientTransport: config.frps.clientTransport,
        clientPort: config.frps.clientPort,
        subdomainHost: config.frps.subdomainHost,
        tcpPortRange: [config.frps.tcpPortMin, config.frps.tcpPortMax],
      },
    }];
  }, 'any');

  route('GET', '/api/machines', async (_req, _p, ctx) => {
    const status = await frps.status();
    const byMachine = new Map();
    for (const s of store.listServices()) {
      if (!byMachine.has(s.machine_id)) byMachine.set(s.machine_id, []);
      byMachine.get(s.machine_id).push(s);
    }
    const idx = access();
    return [200, visibleMachines(ctx).map((m) => shape(ctx, machineView(m, byMachine.get(m.id) || [], status, idx)))];
  }, 'any');

  route('POST', '/api/machines', async (req, _p, ctx) => {
    const body = await readJson(req);
    const token = M.newToken();
    const created = store.transaction(() => {
      const client = resolveClient(body, ctx);
      const data = M.normalizeMachine({ ...body, client: client ? client.name : '' }, store);
      store.createMachine({ ...data, clientId: client ? client.id : null, tokenHash: M.hashToken(token) });
      for (const s of Array.isArray(body.services) ? body.services : []) {
        store.createService(data.id, M.normalizeService(s, data.id, store, config.frps));
      }
      return data.id;
    });
    const m = store.getMachine(created);
    const services = store.servicesOf(created);
    store.event(created, 'registrada', m.name, 0);
    if (services.some(browserKind)) hub?.sync();
    return [201, {
      machine: machineView(m, services, await frps.status(), access()),
      token,
      frpcToml: M.frpcToml(m, services, config.frps, token),
      note: 'Guarde el token: no se vuelve a mostrar. Si lo pierde, use rotate-token.',
    }];
  });

  route('GET', '/api/machines/:id', async (_req, p, ctx) => {
    return [200, await view(mustMachine(p.id, ctx, { write: false }), ctx)];
  }, 'any');

  route('PATCH', '/api/machines/:id', async (req, p, ctx) => {
    mustMachine(p.id, ctx);
    const body = await readJson(req);
    const fields = {};
    if (body.name !== undefined) {
      fields.name = String(body.name).trim().slice(0, 80);
      if (!fields.name) throw M.bad('name no puede quedar vacío');
    }
    if (body.client !== undefined || body.clientId !== undefined) {
      const c = resolveClient(body, ctx);
      fields.client = c ? c.name : '';
      fields.client_id = c ? c.id : null;
    }
    if (body.description !== undefined) fields.description = String(body.description).trim().slice(0, 500);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw M.bad('enabled debe ser true o false');
      fields.enabled = body.enabled ? 1 : 0;
    }
    if (body.alerts !== undefined) {
      if (typeof body.alerts !== 'boolean') throw M.bad('alerts debe ser true o false');
      fields.alerts = body.alerts ? 1 : 0;
    }
    const m = store.updateMachine(p.id, fields);
    if (fields.enabled !== undefined) { store.event(p.id, fields.enabled ? 'habilitada' : 'deshabilitada', '', 0); hub?.sync(); }
    if (fields.alerts !== undefined) store.event(p.id, fields.alerts ? 'alertas_activadas' : 'alertas_desactivadas', '', 0);
    if (fields.client_id !== undefined) store.event(p.id, 'cliente_cambiado', fields.client || 'sin cliente', 0);
    return [200, await view(m, ctx)];
  });

  route('DELETE', '/api/machines/:id', async (_req, p, ctx) => {
    mustMachine(p.id, ctx);
    // Si era visitante de servicios privados, sus dueños se reconectan para retirarla de allowUsers
    const owners = store.accessOfVisitor(p.id).map((a) => a.owner_id);
    const hadSnmp = store.snmpOf(p.id);
    store.deleteMachine(p.id);
    reload(owners);
    if (hadSnmp.length) { for (const d of hadSnmp) snmp?.forget(d.id); } // sus equipos SNMP se borran en cascada
    hub?.sync(); // y sus visitantes del hub (SNMP y sesiones remotas)
    store.event(p.id, 'eliminada', '', 0);
    return [200, { deleted: p.id }];
  });

  route('POST', '/api/machines/:id/rotate-token', async (_req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const token = M.newToken();
    store.setTokenHash(m.id, M.hashToken(token));
    store.event(m.id, 'token_rotado', 'el token anterior deja de funcionar en el próximo login', 0);
    return [200, { token, frpcToml: M.frpcToml(m, store.servicesOf(m.id), config.frps, token) }];
  });

  route('GET', '/api/machines/:id/frpc.toml', async (_req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const toml = M.frpcToml(m, store.servicesOf(m.id), config.frps, null);
    return [200, toml, { 'content-type': 'application/toml; charset=utf-8', 'content-disposition': `attachment; filename="frpc-${m.id}.toml"` }];
  });

  // Instalador autocontenido. Requiere el token vigente de la máquina (el hub no lo guarda en claro).
  route('POST', '/api/machines/:id/installer', async (req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const platform = String(body.platform || '');
    if (platform !== 'toml' && !PLATFORMS[platform]) throw M.bad('platform debe ser linux, windows o toml');
    if (!M.tokenMatches(body.token, m.token_hash)) throw new M.HttpError(403, 'el token no corresponde a esta máquina (rótelo si lo perdió)');
    const { serverAddr } = E.effectiveServerAddr(M.normalizeServerAddr(body.serverAddr, config.frps.publicAddr), E.baseUrl(req, config));
    const services = store.servicesOf(m.id);
    if (platform === 'toml') {
      return [200, M.frpcToml(m, services, config.frps, body.token, { serverAddr }), {
        'content-type': 'application/toml; charset=utf-8',
        'content-disposition': `attachment; filename="frpc-${m.id}.toml"`,
      }];
    }
    const P = PLATFORMS[platform];
    store.event(m.id, 'instalador_generado', `${platform} · servidor ${serverAddr}`, 0);
    const grants = store.accessOfVisitor(m.id);
    const snmp = store.snmpOf(m.id);
    // El agente va en Windows (pantalla propia), en Linux con VNC (puente directo) y donde hay control de GPIO
    const agentOpts = { hubUrl: E.baseUrl(req, config), agent: platform === 'windows' || services.some((x) => browserKind(x) === 'vnc') || hasControl(m.id) };
    return [200, P.build(m, services, config.frps, body.token, serverAddr, grants.length || snmp.length || mqttFor(m) ? M.accessToml(m, grants, snmp, mqttFor(m)) : '', agentOpts), {
      'content-type': P.type,
      'content-disposition': `attachment; filename="instalar-${m.id}.${P.ext}"`,
    }];
  });

  route('POST', '/api/machines/:id/services', async (req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const s = store.createService(m.id, M.normalizeService(body, m.id, store, config.frps));
    store.event(m.id, 'servicio_agregado', `${s.name} (${s.type === 'stcp' ? 'privado' : s.type})`, 0);
    if (browserKind(s)) hub?.sync();
    return [201, serviceView(s, m.id, await frps.status(), access())];
  });

  route('DELETE', '/api/machines/:id/services/:name', async (_req, p, ctx) => {
    mustMachine(p.id, ctx);
    const s = store.getService(p.id, p.name);
    if (!s || !store.deleteService(p.id, p.name)) throw new M.HttpError(404, `no existe el servicio "${p.name}"`);
    store.event(p.id, 'servicio_eliminado', p.name, 0);
    if (s.type === 'stcp') reload([p.id]); // frps retira el servicio privado y nadie más entra
    if (browserKind(s)) hub?.sync();
    return [200, { deleted: p.name }];
  });

  // ---------- sesiones remotas desde el navegador (VNC, SSH y RDP) ----------

  // Ticket de un solo uso (60 s) para abrir el WebSocket de la sesión: el navegador no puede mandar
  // cabeceras en un WebSocket y así tampoco depende de la cookie (sirve también con el token de API).
  route('POST', '/api/machines/:id/remote', async (req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    if (!remote) throw new M.HttpError(503, 'las sesiones remotas no están disponibles');
    const body = await readJson(req);
    // Pantalla compartida por el agente del equipo (captura propia, sin servicio stcp; hoy solo Windows)
    if (String(body.service || '') === '@pantalla') {
      if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
      if (!remote.agentCanScreen(m.id)) {
        throw new M.HttpError(409, `${m.name} no tiene el agente de pantalla conectado (se instala con código en equipos Windows)`);
      }
      const ticket = remote.createScreenTicket({ machineId: m.id, actor: ctx.actor });
      return [201, { ticket, kind: 'pantalla', label: REMOTE_KINDS.pantalla, machine: { id: m.id, name: m.name }, service: 'pantalla', ws: '/api/remote/ws', webrtc: true }];
    }
    const s = store.getService(m.id, String(body.service || ''));
    if (!s) throw new M.HttpError(404, `no existe el servicio "${body.service}"`);
    const kind = browserKind(s);
    if (!kind) throw M.bad(`"${s.name}" no admite sesión desde el navegador (solo servicios privados SSH, VNC o RDP)`);
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    // Pantalla por WebRTC directo si el agente del equipo está conectado (el navegador puede pedir el túnel)
    const rtc = kind === 'vnc' && body.transport !== 'tunnel' && remote.agentOnline(m.id);
    // Antes de abrir: ¿el equipo está conectado y publica este servicio? (si no, el error del visor sería genérico)
    const live = rtc ? { reachable: false } : await frps.status();
    if (live.reachable) {
      const online = live.clients.has(m.id);
      const proxy = live.proxies.get(`${m.id}.${s.name}`);
      if (!online) throw new M.HttpError(409, `${m.name} está fuera de línea: su frpc no está conectado al servidor`);
      if (!proxy || proxy.status !== 'online') {
        throw new M.HttpError(409, `${m.name} está conectada pero no publica "${s.name}": se agregó después de instalar. `
          + 'Reinstálela con código desde su detalle (Instalar con código) para que su frpc lo incluya');
      }
    }
    let rdp = null;
    if (kind === 'rdp') {
      if (!(await remote.guacdReachable())) {
        const g = remote.config.guacd;
        throw new M.HttpError(503, `el escritorio remoto necesita guacd y no responde en ${g.host}:${g.port}. Inícielo junto al hub (ver README, "Escritorio remoto")`);
      }
      // Primero el navegador pregunta el tipo; las credenciales llegan en la segunda llamada y viajan con el ticket
      if (!body.credentials || typeof body.credentials !== 'object') {
        return [200, { needCredentials: true, kind, label: REMOTE_KINDS[kind], machine: { id: m.id, name: m.name }, service: s.name }];
      }
      const c = body.credentials;
      const str = (v, max) => String(v ?? '').slice(0, max);
      rdp = { username: str(c.username, 128).trim(), password: str(c.password, 256), domain: str(c.domain, 128).trim(), layout: str(c.layout, 32) };
      if (/[\x00-\x1f]/.test(rdp.username + rdp.domain)) throw M.bad('usuario o dominio no válidos');
    }
    const ticket = remote.createTicket({ machineId: m.id, service: s, actor: ctx.actor, rdp, rtc });
    return [201, { ticket, kind, label: REMOTE_KINDS[kind], machine: { id: m.id, name: m.name }, service: s.name, ws: '/api/remote/ws', webrtc: rtc }];
  });

  // Envía por correo el link de conexión de un equipo (el destinatario debe iniciar sesión en el panel).
  route('POST', '/api/machines/:id/remote/email', async (req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const to = String(body.to || '').trim();
    if (!MAIL.EMAIL_RE.test(to)) throw M.bad('correo del destinatario inválido');
    const svc = String(body.service || '').trim();
    let serviceLabel = '';
    if (svc === '@pantalla') {
      serviceLabel = REMOTE_KINDS.pantalla;
    } else {
      const s = store.getService(m.id, svc);
      if (!s) throw new M.HttpError(404, `no existe el servicio "${svc}"`);
      const kind = browserKind(s);
      if (!kind) throw M.bad(`"${s.name}" no admite sesión desde el navegador`);
      serviceLabel = `${s.name} · ${REMOTE_KINDS[kind] || kind}`;
    }
    const url = `${E.baseUrl(req, config)}/remoto.html?m=${encodeURIComponent(m.id)}&s=${encodeURIComponent(svc)}`;
    const note = typeof body.note === 'string' ? body.note.slice(0, 500) : '';
    const mail = MAIL.connectionLinkEmail({ machine: m, serviceLabel, url, note });
    try {
      const sent = await MAIL.sendMail(store, { to, ...mail });
      store.event(m.id, 'link_enviado', `link de conexión por correo a ${to} (${serviceLabel})`, 0);
      return [200, { sent: true, to: sent.to }];
    } catch (e) {
      if (e.code === 'MAIL_NOT_CONFIGURED') throw new M.HttpError(409, 'el correo saliente no está configurado (Ajustes → Correo)');
      throw new M.HttpError(502, `no se pudo enviar el correo: ${e.message}`);
    }
  });

  route('GET', '/api/remote/sessions', async () => [200, remote ? remote.active() : []], 'admin');

  // Binarios del agente WebRTC para los instaladores (públicos: no llevan secretos)
  route('GET', '/descargas/:file', async (_req, p, _ctx, res) => {
    if (!/^iit-agente-(linux-(arm|arm64|amd64)|windows-(amd64|arm64)\.exe)$|^SHA256SUMS$/.test(p.file)) throw new M.HttpError(404, 'no existe');
    const file = path.join(config.agentDistDir, p.file);
    let st; try { st = fs.statSync(file); } catch { throw new M.HttpError(404, 'el hub no tiene ese binario del agente (agente/compilar.sh)'); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'x-content-type-options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
    return null;
  }, 'public');

  route('DELETE', '/api/machines/:id/services/:name/hostkey', async (_req, p, ctx) => {
    mustMachine(p.id, ctx);
    if (!remote?.forgetHostKey(p.id, p.name)) throw new M.HttpError(404, 'no hay huella guardada para ese servicio');
    store.event(p.id, 'huella_ssh_olvidada', p.name, 0);
    return [200, { forgotten: p.name }];
  }, 'admin');

  // ---------- servicios privados (stcp) y sus accesos ----------

  const mustStcp = (machineId, name) => {
    const s = store.getService(machineId, name);
    if (!s) throw new M.HttpError(404, `no existe el servicio "${name}"`);
    if (s.type !== 'stcp') throw M.bad(`el servicio "${name}" no es privado (stcp)`);
    return s;
  };
  /** Acceso visible si se ve el dueño o el visitante; para cambiarlo hay que poder operar el dueño. */
  const mustAccess = (id, ctx, { write = true } = {}) => {
    const a = store.getAccess(id);
    const owner = a && store.getMachine(a.owner_id);
    const visitor = a && store.getMachine(a.visitor_id);
    if (!a || !(ctx.canSee(owner) || ctx.canSee(visitor))) throw new M.HttpError(404, 'no existe ese acceso');
    if (write && !ctx.canWrite(owner)) throw new M.HttpError(403, 'no puede cambiar accesos de servicios de otro cliente');
    return a;
  };

  route('POST', '/api/machines/:id/services/:name/rotate-secret', async (_req, p, ctx) => {
    mustMachine(p.id, ctx);
    const s = mustStcp(p.id, p.name);
    store.setServiceSecret(s.id, M.newSecret());
    if (browserKind(s)) hub?.sync();
    const visitors = store.accessForService(s.id).map((a) => a.visitor_id);
    store.event(p.id, 'clave_rotada', `${p.name}: los visitantes deben actualizar su archivo de accesos${visitors.length ? ' (' + visitors.join(', ') + ')' : ''}`, 0);
    reload([p.id]);
    return [200, { rotated: p.name, visitors }];
  });

  route('GET', '/api/access', async (_req, _p, ctx) => {
    const status = await frps.status();
    const ids = visibleIds(ctx);
    return [200, store.listAccess().filter((a) => ids.has(a.owner_id) || ids.has(a.visitor_id)).map((a) => accessView(a, status))];
  });

  route('POST', '/api/access', async (req, _p, ctx) => {
    const body = await readJson(req);
    // El técnico debe poder operar las dos máquinas: la del servicio y la que entra
    mustMachine(String(body.machine || ''), ctx);
    mustMachine(String(body.visitor || ''), ctx);
    const r = M.normalizeAccess(body, store);
    const a = store.createAccess(r.svc.id, r.visitor.id, r.bindPort);
    store.event(r.owner.id, 'acceso_otorgado', `${r.svc.name} → ${r.visitor.id} (puerto ${r.bindPort})`, 0);
    store.event(r.visitor.id, 'acceso_otorgado', `${r.owner.id}/${r.svc.name} en 127.0.0.1:${r.bindPort}`, 0);
    reload([r.owner.id]);
    return [201, accessView(a, await frps.status())];
  });

  route('DELETE', '/api/access/:id', async (_req, p, ctx) => {
    const a = mustAccess(p.id, ctx);
    store.deleteAccess(a.id);
    store.event(a.owner_id, 'acceso_revocado', `${a.service} → ${a.visitor_id}`, 0);
    store.event(a.visitor_id, 'acceso_revocado', `${a.owner_id}/${a.service}`, 0);
    reload([a.owner_id]);
    return [200, { deleted: a.id }];
  });

  // Archivo de accesos de una máquina visitante (no lleva el token de la máquina)
  route('GET', '/api/machines/:id/accesos.toml', async (_req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    return [200, M.accessToml(m, store.accessOfVisitor(m.id), store.snmpOf(m.id), mqttFor(m)), {
      'content-type': 'application/toml; charset=utf-8',
      'content-disposition': `attachment; filename="${M.accessFileName(m.id)}"`,
    }];
  });

  route('GET', '/api/machines/:id/accesos/:platform', async (_req, p, ctx) => {
    const m = mustMachine(p.id, ctx);
    const P = ACCESS_PLATFORMS[p.platform];
    if (!P) throw M.bad('platform debe ser linux o windows');
    const grants = store.accessOfVisitor(m.id);
    const snmp = store.snmpOf(m.id);
    store.event(m.id, 'accesos_descargados', `${p.platform} · ${grants.length} acceso${grants.length === 1 ? '' : 's'}${snmp.length ? ` · ${snmp.length} SNMP` : ''}`, 0);
    return [200, P.build(m, grants, M.accessToml(m, grants, snmp, mqttFor(m)), snmp), {
      'content-type': P.type,
      'content-disposition': `attachment; filename="accesos-${m.id}.${P.ext}"`,
    }];
  });

  // ---------- equipos SNMP de la red local de cada sede ----------

  const mustSnmp = (id, ctx, { write = true } = {}) => {
    const d = store.getSnmp(Number(id));
    if (!d || !ctx.canSee(store.getMachine(d.machine_id))) throw new M.HttpError(404, 'no existe ese equipo SNMP');
    if (write) mustMachine(d.machine_id, ctx);
    return d;
  };
  const snmpView = async (d, ctx) => SD.snmpView(d, await frps.status(), { client: ctx.role === 'cliente' });
  const hubSync = () => hub?.sync();

  route('GET', '/api/snmp/profiles', async () => [200, Object.values(SNMP_PROFILES).map((p) => ({
    id: p.id, label: p.label, thresholds: p.thresholds, meta: p.meta,
  }))], 'any');

  route('GET', '/api/snmp/devices', async (req, _p, ctx) => {
    const machine = new URL(req.url, 'http://x').searchParams.get('machine');
    if (machine) mustMachine(machine, ctx, { write: false });
    const ids = visibleIds(ctx);
    const status = await frps.status();
    const list = (machine ? store.snmpOf(machine) : store.listSnmp()).filter((d) => ids.has(d.machine_id));
    return [200, list.map((d) => SD.snmpView(d, status, { client: ctx.role === 'cliente' }))];
  }, 'any');

  route('GET', '/api/snmp/devices/:id', async (_req, p, ctx) => [200, await snmpView(mustSnmp(p.id, ctx, { write: false }), ctx)], 'any');

  route('POST', '/api/snmp/devices', async (req, _p, ctx) => {
    const body = await readJson(req);
    const m = mustMachine(String(body.machine || ''), ctx);
    const data = SD.normalizeSnmp(body, null, M.bad);
    const used = store.usedSnmpPorts();
    let port = config.snmpPortBase;
    while (used.has(port)) port++;
    const d = store.createSnmp({ ...data, machine_id: m.id, secret: M.newSecret(), bind_port: port });
    store.event(m.id, 'snmp_agregado', `${d.name} (${d.host}:${d.port}, v${d.version})`, 0);
    hubSync();
    return [201, await snmpView(d, ctx)];
  });

  route('PATCH', '/api/snmp/devices/:id', async (req, p, ctx) => {
    const cur = mustSnmp(p.id, ctx);
    const data = SD.normalizeSnmp(await readJson(req), cur, M.bad);
    // Cambiar IP o puerto exige aplicar el archivo nuevo en la sede (el nombre del servicio cambia)
    if ((data.host && data.host !== cur.host) || (data.port && data.port !== cur.port)) data.rev = cur.rev + 1;
    const d = store.updateSnmp(cur.id, { ...data, ...(data.profile && data.profile !== cur.profile ? { detected: null } : {}) });
    snmp?.forget(d.id);
    store.event(d.machine_id, 'snmp_modificado', `${d.name}${data.rev ? ' · cambió la dirección: aplique los accesos en la sede' : ''}`, 0);
    hubSync();
    if (data.rev || data.enabled !== undefined) reload([d.machine_id]);
    return [200, await snmpView(d, ctx)];
  });

  route('DELETE', '/api/snmp/devices/:id', async (_req, p, ctx) => {
    const d = mustSnmp(p.id, ctx);
    store.deleteSnmp(d.id);
    snmp?.forget(d.id);
    store.event(d.machine_id, 'snmp_eliminado', d.name, 0);
    hubSync();
    reload([d.machine_id]);
    return [200, { deleted: d.id }];
  });

  route('POST', '/api/snmp/devices/:id/poll', async (_req, p, ctx) => {
    const d = mustSnmp(p.id, ctx);
    const r = await snmp.pollNow(d.id);
    return [200, { result: r, device: await snmpView(store.getSnmp(d.id), ctx) }];
  });

  route('GET', '/api/snmp/devices/:id/walk', async (req, p, ctx) => {
    const d = mustSnmp(p.id, ctx);
    const oid = new URL(req.url, 'http://x').searchParams.get('oid') || '1.3.6.1.2.1.1';
    try {
      const vbs = await snmp.walk(d.id, oid, 500);
      const { display } = require('./snmp');
      return [200, vbs.map((vb) => ({ oid: vb.oid, type: vb.type, value: display(vb) }))];
    } catch (e) {
      if (e.status) throw new M.HttpError(e.status, e.message);
      throw new M.HttpError(502, `el equipo no respondió el recorrido: ${e.message}`);
    }
  });

  route('GET', '/api/snmp/devices/:id/history', async (req, p, ctx) => {
    const d = mustSnmp(p.id, ctx, { write: false });
    const u = new URL(req.url, 'http://x');
    const range = { '6h': 6 * 3600, '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400 }[u.searchParams.get('range') || '24h'];
    if (!range) throw M.bad('range debe ser 6h, 24h, 7d o 30d');
    const metrics = (u.searchParams.get('metric') || '').split(',').filter(Boolean).slice(0, 8);
    const from = Math.floor(Date.now() / 1000) - range;
    const bucket = Math.max(300, Math.ceil(range / 300 / 300) * 300); // máx. ~300 puntos por serie
    const series = {};
    for (const m of metrics) {
      const pts = store.samples(d.id, m, from);
      const agg = new Map();
      for (const s of pts) {
        const b = Math.floor(s.ts / bucket) * bucket;
        const a = agg.get(b) || { sum: 0, n: 0, max: -Infinity };
        a.sum += s.value; a.n++; a.max = Math.max(a.max, s.value);
        agg.set(b, a);
      }
      series[m] = [...agg.entries()].map(([ts, a]) => [ts, Math.round((a.sum / a.n) * 100) / 100, a.max]);
    }
    return [200, { from, to: from + range, bucket, series, available: store.sampleMetrics(d.id) }];
  }, 'any');

  route('GET', '/api/access/:id/rdp', async (req, p, ctx) => {
    const a = mustAccess(p.id, ctx, { write: false });
    mustMachine(a.visitor_id, ctx, { write: false });
    const user = (new URL(req.url, 'http://x').searchParams.get('user') || '').replace(/[^\w.@\\-]/g, '').slice(0, 64);
    return [200, M.rdpFile(a, user), {
      'content-type': 'application/x-rdp; charset=utf-8',
      'content-disposition': `attachment; filename="${a.owner_id}-${a.service}.rdp"`,
    }];
  });

  route('GET', '/api/alerts/settings', async () => [200, A.publicSettings(A.loadSettings(store))], 'admin');

  route('PUT', '/api/alerts/settings', async (req, _p, ctx) => {
    const body = await readJson(req);
    const s = A.updateSettings(store, body, M.bad);
    store.event(null, 'alertas_configuradas', `gracia ${s.graceSeconds} s · Telegram ${s.telegram.botToken && s.telegram.chatId ? 'sí' : 'no'} · webhooks ${s.webhooks.length}`, 0);
    return [200, A.publicSettings(s)];
  }, 'admin');

  route('POST', '/api/alerts/test', async (_req, _p, ctx) => {
    const results = await monitor.notify({ type: 'test', at: Math.floor(Date.now() / 1000) });
    if (results.length === 0) throw M.bad('no hay canales configurados (Telegram o webhooks)');
    return [200, { results }];
  }, 'admin');

  // ---------- Correo saliente (SMTP) ----------
  route('GET', '/api/mail/settings', async () => [200, MAIL.publicSettings(MAIL.loadSettings(store))], 'admin');

  route('PUT', '/api/mail/settings', async (req, _p, ctx) => {
    const s = MAIL.updateSettings(store, await readJson(req), M.bad);
    store.event(null, 'correo_configurado', `SMTP ${s.host || '(sin host)'}:${s.port} ${s.secure} · remitente ${s.fromAddr || '(sin remitente)'}`, 0);
    return [200, MAIL.publicSettings(s)];
  }, 'admin');

  route('POST', '/api/mail/test', async (req, _p, ctx) => {
    const to = String((await readJson(req)).to || '').trim();
    if (!MAIL.EMAIL_RE.test(to)) throw M.bad('indique un correo de destino válido');
    try {
      await MAIL.sendMail(store, { to, subject: 'Prueba de correo · IIT Tunnel Hub', text: 'Si recibe este mensaje, el correo saliente está bien configurado.\n\n— IIT Tunnel Hub' });
      return [200, { sent: true, to }];
    } catch (e) {
      if (e.code === 'MAIL_NOT_CONFIGURED') throw M.bad('configure primero el servidor SMTP');
      throw new M.HttpError(502, `no se pudo enviar: ${e.message}`);
    }
  }, 'admin');

  // ---------- IA ----------

  // Conversaciones del panel: "general" (una por usuario) o "m-<maquina>" (compartida por quienes operan la máquina)
  const panelConv = (cid, ctx) => {
    if (cid === 'general') return { id: ctx.user ? `panel:general:u:${ctx.user.id}` : 'panel:general', machineId: null };
    const m = /^m-(.+)$/.exec(cid);
    if (m) { mustMachine(m[1], ctx); return { id: `panel:m:${m[1]}`, machineId: m[1] }; }
    throw new M.HttpError(404, 'conversación no encontrada');
  };
  /** ¿Puede esta persona leer la conversación? (para no devolver chats ajenos al aprobar acciones) */
  const convVisible = (convId, ctx) => {
    if (convId === `panel:general:u:${ctx.user?.id}`) return true;
    if (convId === 'panel:general') return ctx.via === 'token';
    const m = /^panel:m:(.+)$/.exec(convId);
    if (m) return ctx.canWrite(store.getMachine(m[1]));
    return ctx.isAdmin;
  };
  // La IA de una conversación general solo ve las máquinas de su dueño
  ai.allowFor = (conv) => {
    const m = /^panel:general:u:(\d+)$/.exec(conv.id || '');
    if (!m) return null;
    const u = store.getUser(Number(m[1]));
    if (!u || !u.enabled) return () => false;
    const a = accessFor(store, u, 'sesion');
    return (machine) => a.canWrite(machine);
  };
  const mustAction = (id, ctx) => {
    const a = store.getAction(Number(id));
    if (!a || !ctx.canSee(store.getMachine(a.machine_id))) throw new M.HttpError(404, 'no existe la acción');
    if (!ctx.canWrite(store.getMachine(a.machine_id))) throw new M.HttpError(403, 'no puede decidir acciones de esta máquina');
    return a;
  };
  const decided = (r, ctx) => (convVisible(r.action.conversation_id, ctx)
    ? { ...r, ...convView(r.action.conversation_id) }
    : { action: r.action, reply: null, messages: [], actions: [] });
  const convView = (id) => {
    const c = store.getConversation(id);
    return { messages: c ? viewMessages(c.messages) : [], actions: store.conversationActions(id) };
  };

  route('GET', '/api/ai/settings', async () => [200, ai.publicSettings()], 'admin');
  route('PUT', '/api/ai/settings', async (req, _p, ctx) => {
    const r = ai.updateSettings(await readJson(req));
    store.event(null, 'ia_configurada', `${r.enabled ? 'activa' : 'inactiva'} · ${r.model} · diagnóstico ${r.analyzeAlerts ? 'sí' : 'no'} · Telegram ${r.telegramBot ? 'sí' : 'no'}`, 0);
    return [200, r];
  }, 'admin');
  route('GET', '/api/ai/ssh-key', async (_req, _p, ctx) => [200, { publicKey: await ai.publicKey() }]);

  route('GET', '/api/machines/:id/ai-scope', async (_req, p, ctx) => {
    mustMachine(p.id, ctx);
    return [200, SC.scopeForPanel(store.getScope(p.id))];
  });
  route('PUT', '/api/machines/:id/ai-scope', async (req, p, ctx) => {
    mustMachine(p.id, ctx);
    const scope = SC.normalizeScope(await readJson(req, 128 * 1024), store.servicesOf(p.id), store.getScope(p.id), M.bad);
    store.setScope(p.id, scope);
    store.event(p.id, 'ia_alcance', `${scope.enabled ? 'habilitada' : 'deshabilitada'} · ${scope.http.length} consultas · ${scope.commands.length} comandos`, 0);
    return [200, SC.scopeForPanel(scope)];
  });

  route('GET', '/api/ai/conversations/:cid', async (_req, p, ctx) => [200, convView(panelConv(p.cid, ctx).id)]);
  route('DELETE', '/api/ai/conversations/:cid', async (_req, p, ctx) => { ai.reset(panelConv(p.cid, ctx).id); return [200, { ok: true }]; });
  route('POST', '/api/ai/conversations/:cid/messages', async (req, p, ctx) => {
    const c = panelConv(p.cid, ctx);
    const body = await readJson(req);
    const r = await ai.chat(c.id, { machineId: c.machineId, channel: 'panel' }, body.text);
    return [200, { reply: r.reply, ...convView(c.id) }];
  });

  route('GET', '/api/ai/actions', async (_req, _p, ctx) => [200, ai.pending().filter((a) => ctx.canWrite(store.getMachine(a.machine_id)))]);
  route('POST', '/api/ai/actions/:id/approve', async (_req, p, ctx) => {
    mustAction(p.id, ctx);
    return [200, decided(await ai.approve(Number(p.id), ctx.actor), ctx)];
  });
  route('POST', '/api/ai/actions/:id/reject', async (_req, p, ctx) => {
    mustAction(p.id, ctx);
    return [200, decided(await ai.reject(Number(p.id), ctx.actor), ctx)];
  });

  route('GET', '/api/events', async (req, _p, ctx) => {
    const u = new URL(req.url, 'http://x');
    const limit = Number(u.searchParams.get('limit')) || 100;
    const machineId = u.searchParams.get('machine') || undefined;
    if (machineId) mustMachine(machineId, ctx, { write: false });
    if (ctx.clientIds === null) return [200, store.events({ machineId, limit })];
    const ids = visibleIds(ctx);
    return [200, store.events({ machineId, limit, visible: (id) => ids.has(id) })];
  }, 'any');

  // ---------- Fallas / incidencias ----------
  const incVisible = (ctx) => { if (ctx.clientIds === null) return null; const ids = visibleIds(ctx); return (id) => ids.has(id); };

  route('GET', '/api/incidents', async (req, _p, ctx) => {
    const status = new URL(req.url, 'http://x').searchParams.get('status');
    if (status && !INC.STATUSES.includes(status)) throw M.bad('estado inválido');
    const rows = store.listIncidents({ status, visible: incVisible(ctx) });
    return [200, rows.map((i) => INC.view(i, i.machine_id ? store.getMachine(i.machine_id) : null))];
  }, 'any');

  route('GET', '/api/incidents/count', async (_req, _p, ctx) => [200, { open: store.countOpenIncidents(incVisible(ctx)) }], 'any');

  route('POST', '/api/incidents', async (req, _p, ctx) => {
    const body = await readJson(req);
    const title = String(body.title || '').trim();
    if (!title) throw M.bad('indique un título para la falla');
    let machineId = null;
    if (body.machineId) machineId = mustMachine(String(body.machineId), ctx).id;
    const inc = store.createIncident({
      id: INC.newId(), machineId, type: 'manual', source: 'manual',
      title: title.slice(0, 160), description: String(body.description || '').slice(0, 2000),
      status: 'abierta', createdBy: ctx.actor,
    });
    store.event(machineId, 'falla_abierta', `manual: ${title.slice(0, 80)} (${inc.id})`, 0);
    return [201, INC.view(inc, machineId ? store.getMachine(machineId) : null)];
  });

  route('PATCH', '/api/incidents/:id', async (req, p, ctx) => {
    const inc = store.getIncident(p.id);
    if (!inc) throw new M.HttpError(404, 'no existe la falla');
    if (inc.machine_id) mustMachine(inc.machine_id, ctx); // 404/403 según visibilidad y permiso
    else if (!ctx.isAdmin) throw new M.HttpError(404, 'no existe la falla');
    const body = await readJson(req);
    const fields = {};
    if (body.status !== undefined) {
      if (!INC.STATUSES.includes(body.status)) throw M.bad('estado inválido');
      fields.status = body.status;
      fields.resolved_at = INC.OPEN.has(body.status) ? null : (inc.resolved_at || Math.floor(Date.now() / 1000));
    }
    if (body.description !== undefined) fields.description = String(body.description).slice(0, 2000);
    if (body.title !== undefined) { const t = String(body.title).trim(); if (t) fields.title = t.slice(0, 160); }
    if (body.orderRef !== undefined) fields.order_ref = String(body.orderRef).slice(0, 80);
    const out = store.updateIncident(inc.id, fields);
    store.event(inc.machine_id, 'falla_actualizada', `${out.status}${out.order_ref ? ` · orden ${out.order_ref}` : ''} (${inc.id})`, 0);
    return [200, INC.view(out, inc.machine_id ? store.getMachine(inc.machine_id) : null)];
  });

  // ---------- Citas de videoatención (WebRTC) ----------
  const citaVisible = (ctx, a) => ctx.clientIds === null || a.created_by === ctx.actor;

  route('GET', '/api/citas', async (_req, _p, ctx) =>
    [200, store.listAppointments({ visible: (a) => citaVisible(ctx, a) }).map((a) => citaView(a))], 'staff');

  // Registro de llamadas (debe ir ANTES de GET /api/citas/:id para no confundir "calls" con un id)
  route('GET', '/api/citas/calls', async (_req, _p, ctx) => {
    const rows = store.listCalls();
    const visible = (c) => {
      if (ctx.clientIds === null) return true;
      if (!c.appointment_id) return false;
      const a = store.getAppointment(c.appointment_id);
      return a ? citaVisible(ctx, a) : false;
    };
    return [200, rows.filter(visible).map(callView)];
  }, 'staff');

  route('POST', '/api/citas', async (req, _p, ctx) => {
    const body = await readJson(req);
    const title = String(body.title || '').trim();
    if (!title) throw M.bad('indique el motivo o título de la cita');
    const startsAt = Math.floor(Number(body.startsAt));
    if (!Number.isFinite(startsAt) || startsAt < 1000000000) throw M.bad('hora de la cita inválida (epoch en segundos)');
    const durationMin = Math.min(Math.max(Number(body.durationMin) || 60, 5), 8 * 60);
    let code;
    if (body.code) {
      code = citas.normalizeCode(body.code);
      if (!code) throw M.bad('código inválido (4–20 caracteres: letras, números o guion)');
      if (store.appointmentCodeExists(code)) throw new M.HttpError(409, 'ese código ya está en uso');
    } else code = citas.genCode();
    const a = store.createAppointment({
      id: 'c_' + crypto.randomBytes(9).toString('base64url'),
      code, title: title.slice(0, 160),
      customerName: String(body.customerName || '').slice(0, 120),
      startsAt, endsAt: startsAt + durationMin * 60, createdBy: ctx.actor,
    });
    store.event(null, 'cita_creada', `${title.slice(0, 80)} (${a.id})`, 0);
    return [201, { ...citaView(a, { withCode: true }), url: `${E.baseUrl(req, config)}/cita.html` }];
  }, 'staff');

  route('GET', '/api/citas/:id', async (req, p, ctx) => {
    const a = store.getAppointment(p.id);
    if (!a || !citaVisible(ctx, a)) throw new M.HttpError(404, 'no existe la cita');
    return [200, { ...citaView(a, { withCode: true }), url: `${E.baseUrl(req, config)}/cita.html` }];
  }, 'staff');

  route('PATCH', '/api/citas/:id', async (req, p, ctx) => {
    const a = store.getAppointment(p.id);
    if (!a || !citaVisible(ctx, a)) throw new M.HttpError(404, 'no existe la cita');
    const body = await readJson(req);
    const fields = {};
    if (body.title !== undefined) { const t = String(body.title).trim(); if (t) fields.title = t.slice(0, 160); }
    if (body.customerName !== undefined) fields.customer_name = String(body.customerName).slice(0, 120);
    if (body.startsAt !== undefined) {
      const s = Math.floor(Number(body.startsAt));
      if (!Number.isFinite(s) || s < 1000000000) throw M.bad('hora inválida');
      fields.starts_at = s; fields.ends_at = s + (a.ends_at - a.starts_at);
    }
    if (body.durationMin !== undefined) {
      const d = Math.min(Math.max(Number(body.durationMin) || 60, 5), 8 * 60);
      fields.ends_at = (fields.starts_at ?? a.starts_at) + d * 60;
    }
    if (body.cancel === true) fields.cancelled_at = Math.floor(Date.now() / 1000);
    if (body.cancel === false) fields.cancelled_at = null;
    const out = store.updateAppointment(a.id, fields);
    store.event(null, 'cita_actualizada', `${out.id}${body.cancel === true ? ' · cancelada' : ''}`, 0);
    return [200, citaView(out, { withCode: true })];
  }, 'staff');

  route('DELETE', '/api/citas/:id', async (_req, p, ctx) => {
    const a = store.getAppointment(p.id);
    if (!a || !citaVisible(ctx, a)) throw new M.HttpError(404, 'no existe la cita');
    store.deleteAppointment(a.id);
    store.event(null, 'cita_eliminada', a.id, 0);
    return [200, { deleted: true }];
  }, 'staff');

  // Ticket del agente (staff ya autenticado) para abrir la sala sin código
  route('POST', '/api/citas/:id/sala', async (_req, p, ctx) => {
    const a = store.getAppointment(p.id);
    if (!a || !citaVisible(ctx, a)) throw new M.HttpError(404, 'no existe la cita');
    if (citaPhase(a) === 'cancelada') throw new M.HttpError(409, 'la cita fue cancelada');
    return [200, { ticket: citas.staffTicket(a, ctx.actor), ws: '/api/citas/ws', cita: citaView(a), phase: citaPhase(a) }];
  }, 'staff');

  // Enviar por correo el link + código de la cita al cliente
  route('POST', '/api/citas/:id/email', async (req, p, ctx) => {
    const a = store.getAppointment(p.id);
    if (!a || !citaVisible(ctx, a)) throw new M.HttpError(404, 'no existe la cita');
    const body = await readJson(req);
    const to = String(body.to || '').trim();
    if (!MAIL.EMAIL_RE.test(to)) throw M.bad('correo del destinatario inválido');
    const link = `${E.baseUrl(req, config)}/cita.html?code=${encodeURIComponent(a.code)}`;
    const mail = MAIL.citaEmail({ cita: citaView(a), link, code: a.code, note: String(body.note || '').slice(0, 500) });
    try {
      const sent = await MAIL.sendMail(store, { to, ...mail });
      store.event(null, 'cita_link_enviado', `cita ${a.id} por correo a ${to}`, 0);
      return [200, { sent: true, to: sent.to }];
    } catch (e) {
      if (e.code === 'MAIL_NOT_CONFIGURED') throw new M.HttpError(409, 'el correo saliente no está configurado (Ajustes → Correo)');
      throw new M.HttpError(502, `no se pudo enviar el correo: ${e.message}`);
    }
  }, 'staff');

  // El cliente entra con el código (público, con límite por IP y ventana de la cita)
  route('POST', '/api/citas/join', async (req) => {
    const body = await readJson(req);
    try {
      const { ticket, cita } = citas.joinByCode(body.code, clientIp(req), body.name);
      return [200, { ticket, ws: '/api/citas/ws', cita }];
    } catch (e) {
      const out = { error: e.message };
      if (e.startsAt) out.startsAt = e.startsAt;
      return [e.status || 400, out];
    }
  }, 'public');

  // ---------- Datacenter (sensores, energía, cámaras) ----------
  const dcVisibleRow = (ctx, row, vis) => ctx.clientIds === null || (!!row.machine_id && (vis || visibleIds(ctx)).has(row.machine_id));

  // ---------- telemetría MQTT (v2.1): broker propio + métricas con historial ----------
  const mustTelemetry = () => { if (!telemetry) throw new M.HttpError(503, 'la telemetría MQTT está deshabilitada (MQTT_ENABLED=0)'); };
  const tlsListener = () => broker?.listeners.find((l) => l.kind === 'tls') || null;
  const tmConnection = (m) => {
    let host = '';
    try { host = new URL(config.hubPublicUrl).hostname; } catch {}
    const tl = tlsListener();
    return {
      username: m.id,
      topicBase: `iit/${m.id}/`,
      tunnel: { host: '127.0.0.1', port: config.mqtt.tunnelPort },
      tls: tl ? { host: host || null, port: tl.port } : null,
    };
  };
  const deviceView = (m, ctx) => {
    const d = store.getTmDevice(m.id);
    let metrics = telemetry.metrics(m.id);
    const conns = broker ? broker.connected(m.id) : [];
    const ag = remote?.agentInfo(m.id) || null;
    const agentTm = !!(ag && ag.caps.includes('telemetria'));
    const v = {
      machineId: m.id, name: m.name, client: m.client, clientId: m.client_id, machineEnabled: !!m.enabled,
      configured: !!d, enabled: !!d?.enabled, online: conns.length > 0 || (agentTm && !!d?.enabled), lastSeen: telemetry.lastSeen(m.id),
      os: ag?.os || m.last_os || '',
      // Agente del equipo: si es ≥ 1.2 reporta la telemetría por su cuenta (Windows)
      agent: ag ? { online: true, version: ag.version, telemetry: agentTm } : { online: false },
    };
    if (ctx.role === 'cliente') return { ...v, metrics: metrics.filter((x) => !x.hidden) };
    return { ...v, metrics, connections: conns, rotatedAt: d?.rotated_at ?? null, connection: tmConnection(m) };
  };
  const numOrNull = (v, field) => {
    if (v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) throw M.bad(`${field} debe ser un número o vacío`);
    return n;
  };

  // Lista para la ventana de Telemetría: el personal ve todas sus máquinas (para activar); el cliente, solo las que tienen datos
  route('GET', '/api/telemetry', async (_req, _p, ctx) => {
    mustTelemetry();
    const list = visibleMachines(ctx).map((m) => deviceView(m, ctx));
    return [200, ctx.role === 'cliente' ? list.filter((d) => d.metrics.length) : list];
  }, 'any');

  route('GET', '/api/telemetry/status', async () => {
    mustTelemetry();
    return [200, {
      enabled: true,
      listeners: (broker?.listeners || []).map((l) => ({ kind: l.kind, host: l.host, port: l.port })),
      sessions: broker ? broker.sessions.size : 0, stats: { ...(broker?.stats || {}), ...telemetry.stats },
      tunnel: hub ? (hub.status().proxies || []).includes('mqtt') : false,
    }];
  }, 'admin');

  route('GET', '/api/telemetry/:id', async (_req, p, ctx) => {
    mustTelemetry();
    return [200, deviceView(mustMachine(p.id, ctx, { write: false }), ctx)];
  }, 'any');

  // Series: ?keys=temp,hum&range=24h (máx. 8 métricas)
  route('GET', '/api/telemetry/:id/series', async (req, p, ctx) => {
    mustTelemetry();
    const m = mustMachine(p.id, ctx, { write: false });
    const q = new URL(req.url, 'http://x').searchParams;
    const range = TM.RANGES[q.get('range') || '24h'];
    if (!range) throw M.bad(`range debe ser uno de: ${Object.keys(TM.RANGES).join(', ')}`);
    const known = new Map(store.listTmMetrics(m.id).map((x) => [x.key, x]));
    const keys = String(q.get('keys') || '').split(',').map((k) => k.trim()).filter((k) => known.has(k)).slice(0, 8);
    const out = {};
    for (const k of keys) {
      if (ctx.role === 'cliente' && known.get(k).hidden) continue;
      out[k] = telemetry.series(m.id, k, range);
    }
    return [200, { range: q.get('range') || '24h', series: out }];
  }, 'any');

  // Activa la telemetría del equipo o rota su clave MQTT: la clave se muestra una sola vez
  route('POST', '/api/telemetry/:id/credentials', async (_req, p, ctx) => {
    mustTelemetry();
    const m = mustMachine(p.id, ctx);
    const had = store.getTmDevice(m.id);
    const password = telemetry.rotateSecret(m.id);
    store.event(m.id, had ? 'telemetria_clave_rotada' : 'telemetria_activada', had ? 'clave MQTT nueva: la anterior dejó de servir' : `usuario MQTT ${m.id}`, 0);
    return [200, { ...deviceView(m, ctx), password, accessUpdateNeeded: !had || !had.enabled }];
  });

  route('PATCH', '/api/telemetry/:id', async (req, p, ctx) => {
    mustTelemetry();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    if (body.enabled !== false) throw M.bad('use enabled:false para desactivar; para activar genere la clave (POST …/credentials)');
    if (!store.getTmDevice(m.id)) throw new M.HttpError(404, 'esta máquina no tiene telemetría');
    telemetry.disable(m.id);
    store.event(m.id, 'telemetria_desactivada', 'se cerraron sus conexiones MQTT', 0);
    return [200, deviceView(m, ctx)];
  });

  route('PATCH', '/api/telemetry/:id/metrics/:key', async (req, p, ctx) => {
    mustTelemetry();
    const m = mustMachine(p.id, ctx);
    const key = decodeURIComponent(p.key);
    const cur = store.getTmMetric(m.id, key);
    if (!cur) throw new M.HttpError(404, `no existe la métrica "${key}"`);
    const b = await readJson(req);
    const f = {};
    if (b.label !== undefined) f.label = String(b.label || '').trim().slice(0, 60);
    if (b.unit !== undefined) f.unit = String(b.unit || '').trim().slice(0, 12);
    for (const [k, col] of [['warnLow', 'warn_low'], ['warnHigh', 'warn_high'], ['critLow', 'crit_low'], ['critHigh', 'crit_high']]) {
      if (b[k] !== undefined) f[col] = numOrNull(b[k], k);
    }
    if (b.hidden !== undefined) f.hidden = b.hidden ? 1 : 0;
    // Tablero (v2.8): medidor / número grande / gráfica, rango del medidor y destacada en el Tablero general
    if (b.widget !== undefined) {
      if (!TM.WIDGETS.includes(b.widget)) throw M.bad(`widget debe ser uno de: ${TM.WIDGETS.join(', ')}`);
      f.widget = b.widget;
    }
    if (b.gaugeMin !== undefined) f.gauge_min = numOrNull(b.gaugeMin, 'gaugeMin');
    if (b.gaugeMax !== undefined) f.gauge_max = numOrNull(b.gaugeMax, 'gaugeMax');
    if (b.featured !== undefined) f.featured = b.featured ? 1 : 0;
    if (b.position !== undefined) {
      const pos = Number(b.position);
      if (!Number.isInteger(pos) || pos < 0) throw M.bad('position debe ser un entero ≥ 0');
      f.position = pos;
    }
    const merged = { ...cur, ...f };
    if (merged.warn_low != null && merged.warn_high != null && merged.warn_low >= merged.warn_high) throw M.bad('el aviso mínimo debe ser menor que el aviso máximo');
    if (merged.crit_low != null && merged.crit_high != null && merged.crit_low >= merged.crit_high) throw M.bad('el crítico mínimo debe ser menor que el crítico máximo');
    if (merged.gauge_min != null && merged.gauge_max != null && merged.gauge_min >= merged.gauge_max) throw M.bad('el mínimo del medidor debe ser menor que el máximo');
    // Al cambiar umbrales se recalcula el estado con el último valor
    if (['warn_low', 'warn_high', 'crit_low', 'crit_high'].some((k) => k in f) && merged.last_value != null) f.status = TM.statusOf(merged, merged.last_value);
    store.updateTmMetric(m.id, key, f);
    store.event(m.id, 'metrica_cambiada', key, 0);
    return [200, telemetry.metrics(m.id).find((x) => x.key === key)];
  });

  route('DELETE', '/api/telemetry/:id/metrics/:key', async (_req, p, ctx) => {
    mustTelemetry();
    const m = mustMachine(p.id, ctx);
    const key = decodeURIComponent(p.key);
    if (!telemetry.deleteMetric(m.id, key)) throw new M.HttpError(404, `no existe la métrica "${key}"`);
    store.event(m.id, 'metrica_eliminada', key, 0);
    return [200, { deleted: key }];
  });

  // ---------- Control: GPIO de las Raspberry por el agente (v2.4) ----------

  const mustControl = () => { if (!control) throw new M.HttpError(503, 'el control de GPIO no está disponible'); };
  const ctl = async (fn) => {
    try { return await fn(); } catch (e) { if (e instanceof CT.HttpErr) throw new M.HttpError(e.status, e.message); throw e; }
  };
  const controlView = (m, ctx) => control.view(m, { client: ctx.role === 'cliente' });
  // Quién configura: personal con escritura sobre la máquina. Quién acciona: cualquiera que la vea (también el cliente).
  const canConfigure = (m, ctx) => ctx.role !== 'cliente' && ctx.canWrite(m);

  // Lista: el personal ve sus máquinas (para instalar/configurar); el cliente, solo las que tienen control configurado
  route('GET', '/api/control', async (_req, _p, ctx) => {
    mustControl();
    const counts = control.counts();
    const list = visibleMachines(ctx).map((m) => {
      const ag = remote?.agentInfo(m.id) || null;
      const c = counts.get(m.id) || { pins: 0, sensors: 0 };
      return {
        machineId: m.id, name: m.name, client: m.client, clientId: m.client_id, os: ag?.os || m.last_os || '',
        agent: ag ? { online: true, version: ag.version, gpio: ag.caps.includes('gpio') } : { online: false },
        pins: c.pins, sensors: c.sensors, lastAt: control.live.get(m.id)?.at || null,
      };
    });
    return [200, ctx.role === 'cliente' ? list.filter((d) => d.pins || d.sensors) : list];
  }, 'any');

  route('GET', '/api/control/:id', async (_req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx, { write: false });
    return [200, { ...controlView(m, ctx), canConfigure: canConfigure(m, ctx), canOperate: true }];
  }, 'any');

  route('PUT', '/api/control/:id/pins/:pin', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const prev = control.pin(m.id, p.pin);
    const pin = await ctl(() => CT.normalizePin(p.pin, body, prev));
    if (!prev && control.pins(m.id).length >= 26) throw M.bad('máximo 26 GPIO por equipo');
    control.savePin(m.id, pin);
    control.push(m.id);
    store.event(m.id, prev ? 'gpio_editado' : 'gpio_configurado', `${pin.name} (GPIO ${pin.pin}) · ${pin.mode}`, 0);
    return [200, control.pinView(m.id, control.pin(m.id, pin.pin))];
  });

  route('DELETE', '/api/control/:id/pins/:pin', async (_req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const prev = control.pin(m.id, p.pin);
    if (!prev) throw new M.HttpError(404, `el GPIO ${p.pin} no está configurado`);
    control.deletePin(m.id, p.pin);
    control.push(m.id);
    store.event(m.id, 'gpio_quitado', `${prev.name} (GPIO ${prev.pin})`, 0);
    return [200, { deleted: prev.pin }];
  });

  // Accionar: cualquier rol que vea la máquina (también el cliente); queda auditado con el usuario
  route('POST', '/api/control/:id/pins/:pin/set', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx, { write: false });
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const pin = await ctl(() => control.set(m.id, Number(p.pin), body.value));
    return [200, control.pinView(m.id, pin)];
  }, 'any');

  route('POST', '/api/control/:id/pins/:pin/pulse', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx, { write: false });
    if (!m.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada');
    const body = await readJson(req);
    const pin = await ctl(() => control.pulse(m.id, Number(p.pin), body.ms));
    return [200, control.pinView(m.id, pin)];
  }, 'any');

  route('POST', '/api/control/:id/pins/:pin/reset', async (_req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const pin = await ctl(() => control.resetCount(m.id, Number(p.pin)));
    control.push(m.id); // el panel local muestra el mismo total
    return [200, control.pinView(m.id, pin)];
  });

  // Panel local del agente (v2.5): lo enciende y ajusta el personal; el PIN nunca se devuelve
  route('PUT', '/api/control/:id/local', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const prev = control.panel(m.id);
    const l = await ctl(() => CT.normalizeLocal(body, prev));
    control.savePanel(m.id, l);
    control.push(m.id);
    const pinTxt = body.pin === null ? ' · PIN quitado' : body.pin ? ' · PIN cambiado' : '';
    store.event(m.id, 'panel_local', l.enabled ? `encendido · puerto ${l.port} · ${l.access === 'red' ? 'red local' : 'solo en el equipo'} · ${l.mode}${pinTxt}` : `apagado${pinTxt}`, 0);
    return [200, control.panelView(m.id)];
  });

  route('POST', '/api/control/:id/scan', async (_req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    return [200, await ctl(() => control.scan(m.id))];
  });

  route('POST', '/api/control/:id/sensors', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const s = await ctl(() => control.addSensor(m.id, CT.normalizeSensor(body)));
    control.push(m.id);
    store.event(m.id, 'sensor_agregado', `${s.name} · ${s.kind} ${s.address}`, 0);
    return [200, control.sensorView(m.id, s)];
  });

  route('PATCH', '/api/control/:id/sensors/:sid', async (req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const prev = control.sensor(m.id, p.sid);
    if (!prev) throw new M.HttpError(404, `no existe el sensor "${p.sid}"`);
    const body = await readJson(req);
    const s = await ctl(() => CT.normalizeSensor(body, prev));
    const out = control.sensorView(m.id, control.renameSensor(m.id, prev.id, s.name));
    control.push(m.id);
    return [200, out];
  });

  route('DELETE', '/api/control/:id/sensors/:sid', async (_req, p, ctx) => {
    mustControl();
    const m = mustMachine(p.id, ctx);
    const prev = control.sensor(m.id, p.sid);
    if (!prev) throw new M.HttpError(404, `no existe el sensor "${p.sid}"`);
    control.deleteSensor(m.id, prev.id);
    control.push(m.id);
    store.event(m.id, 'sensor_quitado', `${prev.name} · ${prev.kind} ${prev.address}`, 0);
    return [200, { deleted: prev.id }];
  });

  // Ingesta: los sensores ENVÍAN sus lecturas con el token de la máquina (push).
  route('POST', '/api/dc/ingest', async (req) => {
    const id = String(req.headers['x-iit-machine'] || '').slice(0, 64);
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const m = id && store.getMachine(id);
    if (!m || !m.enabled || !M.tokenMatches(token, m.token_hash)) throw new M.HttpError(401, 'token de máquina inválido');
    const body = await readJson(req);
    try { return [200, DC.ingest(store, m, body, { notify: (a) => monitor.notify(a) })]; }
    catch (e) { throw new M.HttpError(e.status || 400, e.message); }
  }, 'public');

  route('GET', '/api/dc/overview', async (_req, _p, ctx) => {
    const vis = ctx.clientIds === null ? null : visibleIds(ctx);
    const sensors = store.listDcSensors().filter((s) => dcVisibleRow(ctx, s, vis)).map(DC.view);
    const cameras = store.listDcCameras().filter((c) => dcVisibleRow(ctx, c, vis)).map((c) => DC.cameraView(c, { withSecrets: true }));
    const machines = {};
    for (const m of visibleMachines(ctx)) machines[m.id] = { id: m.id, name: m.name, client: m.client };
    return [200, { sensors, cameras, machines, kinds: DC.KINDS, links: DC.LINKS.filter(Boolean), units: DC.UNIT, ranges: Object.keys(DC.RANGES) }];
  }, 'staff');

  route('GET', '/api/dc/sensors', async (_req, _p, ctx) => {
    const vis = ctx.clientIds === null ? null : visibleIds(ctx);
    return [200, store.listDcSensors().filter((s) => dcVisibleRow(ctx, s, vis)).map(DC.view)];
  }, 'staff');

  route('POST', '/api/dc/sensors', async (req, _p, ctx) => {
    const b = await readJson(req);
    if (!DC.KINDS.includes(b.kind)) throw M.bad('tipo de sensor inválido');
    const name = String(b.name || '').trim();
    if (!name) throw M.bad('indique el nombre del sensor');
    let machineId = null;
    if (b.machineId) machineId = mustMachine(String(b.machineId), ctx).id;
    else if (!ctx.isAdmin) throw M.bad('elija el equipo o sede del sensor');
    const key = DC.slug(b.key || name);
    if (!key) throw M.bad('clave inválida');
    if (store.getDcSensorByKey(machineId, key)) throw new M.HttpError(409, `ya existe un sensor con la clave "${key}" en ese equipo`);
    const num = (x) => (x === '' || x == null ? null : Number(x));
    const s = store.createDcSensor({
      id: DC.newId('dc'), machineId, key, kind: b.kind, name: name.slice(0, 80),
      unit: (b.unit || DC.UNIT[b.kind] || '').slice(0, 12), link: DC.LINKS.includes(b.link) ? b.link : '',
      warnLow: num(b.warnLow), warnHigh: num(b.warnHigh), critLow: num(b.critLow), critHigh: num(b.critHigh),
    });
    store.event(machineId, 'dc_sensor_creado', `${b.kind} · ${name} (${s.id})`, 0);
    return [201, DC.view(s)];
  }, 'staff');

  route('PATCH', '/api/dc/sensors/:id', async (req, p, ctx) => {
    const s = store.getDcSensor(p.id);
    if (!s || !dcVisibleRow(ctx, s)) throw new M.HttpError(404, 'no existe el sensor');
    if (s.machine_id) mustMachine(s.machine_id, ctx);
    const b = await readJson(req);
    const f = {};
    if (b.name !== undefined) { const n = String(b.name).trim(); if (n) f.name = n.slice(0, 80); }
    if (b.unit !== undefined) f.unit = String(b.unit).slice(0, 12);
    if (b.link !== undefined) f.link = DC.LINKS.includes(b.link) ? b.link : '';
    if (b.enabled !== undefined) f.enabled = b.enabled ? 1 : 0;
    for (const [k, col] of [['warnLow', 'warn_low'], ['warnHigh', 'warn_high'], ['critLow', 'crit_low'], ['critHigh', 'crit_high']])
      if (b[k] !== undefined) f[col] = (b[k] === '' || b[k] == null) ? null : Number(b[k]);
    return [200, DC.view(store.updateDcSensor(s.id, f))];
  }, 'staff');

  route('DELETE', '/api/dc/sensors/:id', async (_req, p, ctx) => {
    const s = store.getDcSensor(p.id);
    if (!s || !dcVisibleRow(ctx, s)) throw new M.HttpError(404, 'no existe el sensor');
    if (s.machine_id) mustMachine(s.machine_id, ctx);
    store.deleteDcSensor(s.id);
    return [200, { deleted: true }];
  }, 'staff');

  route('GET', '/api/dc/sensors/:id/history', async (req, p, ctx) => {
    const s = store.getDcSensor(p.id);
    if (!s || !dcVisibleRow(ctx, s)) throw new M.HttpError(404, 'no existe el sensor');
    const range = new URL(req.url, 'http://x').searchParams.get('range') || '24h';
    const span = DC.RANGES[range] || DC.RANGES['24h'];
    const points = store.dcHistory(s.id, Math.floor(Date.now() / 1000) - span).map((r) => ({ ts: r.ts, value: r.value, extra: r.extra ? JSON.parse(r.extra) : null }));
    return [200, { range, sensor: DC.view(s), points }];
  }, 'staff');

  route('GET', '/api/dc/sensors/:id/events', async (_req, p, ctx) => {
    const s = store.getDcSensor(p.id);
    if (!s || !dcVisibleRow(ctx, s)) throw new M.HttpError(404, 'no existe el sensor');
    return [200, store.listDcEvents(s.id).map((e) => ({ ts: e.ts, state: e.state, user: e.usr, result: e.result, detail: e.detail }))];
  }, 'staff');

  // ---------- Diagrama del Datacenter (v2.6): sala + unifilar Tier I, vinculado a fuentes en vivo ----------

  const mustDiagram = () => { if (!dcDiagram) throw new M.HttpError(503, 'el diagrama no está disponible'); };

  route('GET', '/api/dc/diagram/:id', async (_req, p, ctx) => {
    mustDiagram();
    const m = mustMachine(p.id, ctx, { write: false });
    const vis = visibleIds(ctx);
    return [200, { ...dcDiagram.view(m.id, { canSee: (id) => ctx.clientIds === null || vis.has(id) }), name: m.name, client: m.client, canEdit: ctx.canWrite(m) }];
  });

  // Fuentes para vincular: la sede y las máquinas visibles del mismo cliente
  route('GET', '/api/dc/diagram/:id/sources', async (_req, p, ctx) => {
    mustDiagram();
    const m = mustMachine(p.id, ctx);
    const machines = [m, ...visibleMachines(ctx).filter((x) => x.id !== m.id && m.client_id && x.client_id === m.client_id)];
    return [200, { elements: DD.ELEMENTS, maxLinks: DD.MAX_LINKS, sources: dcDiagram.sources(machines) }];
  });

  route('PUT', '/api/dc/diagram/:id/elements/:el', async (req, p, ctx) => {
    mustDiagram();
    const m = mustMachine(p.id, ctx);
    const body = await readJson(req);
    const vis = visibleIds(ctx);
    try { dcDiagram.save(m.id, p.el, body, (id) => ctx.clientIds === null ? !!store.getMachine(id) : vis.has(id)); }
    catch (e) { if (e instanceof DD.HttpErr) throw new M.HttpError(e.status, e.message); throw e; }
    const el = dcDiagram.view(m.id).elements.find((e) => e.id === p.el);
    store.event(m.id, 'diagrama_dc', `${el.label}: ${el.links.length} fuente(s)${el.hidden ? ' · oculto' : ''}`, 0);
    return [200, el];
  });

  route('GET', '/api/dc/cameras', async (_req, _p, ctx) => {
    const vis = ctx.clientIds === null ? null : visibleIds(ctx);
    return [200, store.listDcCameras().filter((c) => dcVisibleRow(ctx, c, vis)).map((c) => DC.cameraView(c, { withSecrets: true }))];
  }, 'staff');

  route('POST', '/api/dc/cameras', async (req, _p, ctx) => {
    const b = await readJson(req);
    const name = String(b.name || '').trim();
    if (!name) throw M.bad('indique el nombre de la cámara');
    let machineId = null;
    if (b.machineId) machineId = mustMachine(String(b.machineId), ctx).id;
    else if (!ctx.isAdmin) throw M.bad('elija el equipo o sede de la cámara');
    const okUrl = (u) => !u || /^(rtsp|rtsps|http|https):\/\//i.test(u);
    if (!okUrl(b.rtspUrl) || !okUrl(b.snapshotUrl)) throw M.bad('URL inválida (rtsp:// o http(s)://)');
    const c = store.createDcCamera({ id: DC.newId('cam'), machineId, name: name.slice(0, 80), rtspUrl: String(b.rtspUrl || '').slice(0, 400), snapshotUrl: String(b.snapshotUrl || '').slice(0, 400), location: String(b.location || '').slice(0, 120) });
    store.event(machineId, 'dc_camara_creada', `${name} (${c.id})`, 0);
    return [201, DC.cameraView(c, { withSecrets: true })];
  }, 'staff');

  route('PATCH', '/api/dc/cameras/:id', async (req, p, ctx) => {
    const c = store.getDcCamera(p.id);
    if (!c || !dcVisibleRow(ctx, c)) throw new M.HttpError(404, 'no existe la cámara');
    if (c.machine_id) mustMachine(c.machine_id, ctx);
    const b = await readJson(req);
    const f = {};
    if (b.name !== undefined) { const n = String(b.name).trim(); if (n) f.name = n.slice(0, 80); }
    if (b.rtspUrl !== undefined) f.rtsp_url = String(b.rtspUrl).slice(0, 400);
    if (b.snapshotUrl !== undefined) f.snapshot_url = String(b.snapshotUrl).slice(0, 400);
    if (b.location !== undefined) f.location = String(b.location).slice(0, 120);
    if (b.enabled !== undefined) f.enabled = b.enabled ? 1 : 0;
    return [200, DC.cameraView(store.updateDcCamera(c.id, f), { withSecrets: true })];
  }, 'staff');

  route('DELETE', '/api/dc/cameras/:id', async (_req, p, ctx) => {
    const c = store.getDcCamera(p.id);
    if (!c || !dcVisibleRow(ctx, c)) throw new M.HttpError(404, 'no existe la cámara');
    if (c.machine_id) mustMachine(c.machine_id, ctx);
    store.deleteDcCamera(c.id);
    return [200, { deleted: true }];
  }, 'staff');

  // Proxy de instantánea: el hub busca la imagen de la cámara y la devuelve (debe poder alcanzarla por red/ZeroTier).
  route('GET', '/api/dc/cameras/:id/snapshot', async (_req, p, ctx, res) => {
    const c = store.getDcCamera(p.id);
    if (!c || !dcVisibleRow(ctx, c)) { send(res, 404, { error: 'no existe la cámara' }); return null; }
    if (!c.snapshot_url || !/^https?:\/\//i.test(c.snapshot_url)) { send(res, 400, { error: 'la cámara no tiene URL de instantánea http(s)' }); return null; }
    await new Promise((resolve) => {
      const lib = c.snapshot_url.startsWith('https') ? https : http;
      const rq = lib.get(c.snapshot_url, { timeout: 6000 }, (up) => {
        if (up.statusCode !== 200) { send(res, 502, { error: `la cámara respondió ${up.statusCode}` }); up.resume(); return resolve(); }
        res.writeHead(200, { 'content-type': up.headers['content-type'] || 'image/jpeg', 'cache-control': 'no-store' });
        up.pipe(res); up.on('end', resolve);
      });
      rq.on('timeout', () => { rq.destroy(); if (!res.headersSent) send(res, 504, { error: 'la cámara no respondió a tiempo' }); resolve(); });
      rq.on('error', (e) => { if (!res.headersSent) send(res, 502, { error: `no se pudo alcanzar la cámara: ${e.message}` }); resolve(); });
    });
    return null;
  }, 'staff');

  // ---------- sesión y cuenta propia ----------

  const secureCookie = (req) => config.cookieSecure || req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
  const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  const ipFails = new Map(); // ip → [marcas de tiempo de intentos fallidos]
  const ipBlocked = (ip) => {
    const since = Date.now() - 15 * 60 * 1000;
    const list = (ipFails.get(ip) || []).filter((x) => x > since);
    ipFails.set(ip, list);
    return list.length >= 20;
  };

  async function startSession(req, user) {
    const token = AU.newSessionToken();
    store.createSession(AU.hashSession(token), user.id, { ip: clientIp(req), userAgent: req.headers['user-agent'] || '', hours: AU.SESSION_HOURS });
    store.updateUser(user.id, { failed_count: 0, locked_until: null, last_login_at: Math.floor(Date.now() / 1000) });
    return { 'set-cookie': AU.sessionCookie(token, { secure: secureCookie(req) }) };
  }

  route('GET', '/api/auth/state', async () => [200, { needsSetup: store.countUsers() === 0 }], 'public');

  // Primer administrador: solo mientras no haya usuarios y con el ADMIN_TOKEN del servidor
  route('POST', '/api/auth/setup', async (req) => {
    const body = await readJson(req);
    if (store.countUsers() > 0) throw new M.HttpError(409, 'ya hay usuarios: inicie sesión');
    if (!body.adminToken || !safeEqual(body.adminToken, config.adminToken)) throw new M.HttpError(403, 'el token de administración no es correcto');
    const u = await newUser({ username: body.username, name: body.name, role: 'admin', password: body.password }, { mustChange: false });
    requestContext.getStore().actor = u.username;
    store.event(null, 'usuario_creado', `${u.username} (administrador inicial)`, 0);
    return [201, { user: userView(u) }, await startSession(req, u)];
  }, 'public');

  route('POST', '/api/auth/login', async (req) => {
    const body = await readJson(req);
    const ip = clientIp(req);
    const username = String(body.username || '').trim().toLowerCase();
    const generic = new M.HttpError(401, 'usuario o contraseña incorrectos');
    if (ipBlocked(ip)) throw new M.HttpError(429, 'demasiados intentos desde esta dirección; espere 15 minutos');
    const u = store.userByName(username);
    const nowS = Math.floor(Date.now() / 1000);
    const ok = await AU.verifyPassword(String(body.password || ''), u?.password_hash);
    const fail = (reason) => {
      ipFails.set(ip, [...(ipFails.get(ip) || []), Date.now()]);
      if (u) {
        const n = u.failed_count + 1;
        store.updateUser(u.id, { failed_count: n, locked_until: n >= AU.MAX_FAILS ? nowS + AU.LOCK_MINUTES * 60 : u.locked_until });
        requestContext.getStore().actor = u.username;
        store.event(null, 'login_fallido', `${u.username} · ${reason} · ${ip}`, 0);
      } else {
        store.event(null, 'login_fallido', `usuario desconocido "${username.slice(0, 40)}" · ${ip}`, 60);
      }
    };
    if (u && u.locked_until && u.locked_until > nowS) {
      throw new M.HttpError(423, `usuario bloqueado por intentos fallidos; intente en ${Math.ceil((u.locked_until - nowS) / 60)} min`);
    }
    if (!u || !ok) { fail('contraseña incorrecta'); throw generic; }
    if (!u.enabled) { fail('usuario deshabilitado'); throw generic; }
    if (u.totp_enabled) {
      if (!body.code) return [401, { error: 'ingrese el código de su app de autenticación', needCode: true }];
      const step = AU.verifyTotp(u.totp_secret, body.code, u.totp_last_step);
      if (!step) { fail('código 2FA incorrecto'); throw new M.HttpError(401, 'código incorrecto o vencido'); }
      store.updateUser(u.id, { totp_last_step: step });
    }
    requestContext.getStore().actor = u.username;
    store.event(null, 'sesion_iniciada', `${u.username} · ${ip}`, 0);
    return [200, { user: userView(store.getUser(u.id)) }, await startSession(req, u)];
  }, 'public');

  route('POST', '/api/auth/logout', async (req, _p, ctx) => {
    if (ctx.sessionId) store.deleteSession(ctx.sessionId);
    return [200, { ok: true }, { 'set-cookie': AU.sessionCookie('', { secure: secureCookie(req), maxAge: 0 }) }];
  }, 'session');

  route('GET', '/api/auth/me', async (_req, _p, ctx) => [200, {
    user: ctx.user ? userView(ctx.user) : { username: 'token-api', name: 'Token de administración', role: 'admin', via: 'token' },
    clients: (ctx.clientIds === null ? store.listClients() : store.listClients().filter((c) => ctx.clientIds.has(c.id))).map((c) => ({ id: c.id, name: c.name, groupId: c.group_id || null })),
  }], 'session');

  const mustSessionUser = (ctx) => {
    if (!ctx.user) throw M.bad('el token de administración no tiene cuenta: inicie sesión con un usuario');
    return store.getUser(ctx.user.id);
  };

  route('POST', '/api/auth/password', async (req, _p, ctx) => {
    const u = mustSessionUser(ctx);
    const body = await readJson(req);
    if (!(await AU.verifyPassword(String(body.current || ''), u.password_hash))) throw new M.HttpError(403, 'la contraseña actual no es correcta');
    const pw = AU.checkPasswordPolicy(body.password, M.bad);
    if (pw === body.current) throw M.bad('la contraseña nueva debe ser distinta a la actual');
    store.updateUser(u.id, { password_hash: await AU.hashPassword(pw), must_change: 0 });
    store.deleteUserSessions(u.id, ctx.sessionId); // cierra sus otras sesiones
    store.event(null, 'contrasena_cambiada', u.username, 0);
    return [200, { user: userView(store.getUser(u.id)) }];
  }, 'session');

  route('POST', '/api/auth/totp/setup', async (_req, _p, ctx) => {
    const u = mustSessionUser(ctx);
    if (u.totp_enabled) throw new M.HttpError(409, 'el segundo factor ya está activo');
    const secret = AU.newTotpSecret();
    store.updateUser(u.id, { totp_secret: secret, totp_enabled: 0 });
    return [200, { secret, uri: AU.totpUri(secret, u.username) }];
  }, 'session');

  route('POST', '/api/auth/totp/enable', async (req, _p, ctx) => {
    const u = mustSessionUser(ctx);
    const body = await readJson(req);
    if (u.totp_enabled) throw new M.HttpError(409, 'el segundo factor ya está activo');
    const step = AU.verifyTotp(u.totp_secret, body.code, 0);
    if (!u.totp_secret || !step) throw M.bad('el código no coincide: revise la hora del teléfono y vuelva a intentar');
    store.updateUser(u.id, { totp_enabled: 1, totp_last_step: step });
    store.event(null, '2fa_activado', u.username, 0);
    return [200, { user: userView(store.getUser(u.id)) }];
  }, 'session');

  route('POST', '/api/auth/totp/disable', async (req, _p, ctx) => {
    const u = mustSessionUser(ctx);
    const body = await readJson(req);
    if (!(await AU.verifyPassword(String(body.password || ''), u.password_hash))) throw new M.HttpError(403, 'la contraseña no es correcta');
    store.updateUser(u.id, { totp_enabled: 0, totp_secret: null, totp_last_step: 0 });
    store.event(null, '2fa_desactivado', u.username, 0);
    return [200, { user: userView(store.getUser(u.id)) }];
  }, 'session');

  // ---------- usuarios y clientes (administrador) ----------

  const userView = (u) => ({
    id: u.id, username: u.username, name: u.name, role: u.role, roleLabel: AU.ROLE_LABEL[u.role],
    client: u.client_id, clients: u.role === 'tecnico' ? store.userClientIds(u.id) : [],
    enabled: !!u.enabled, mustChangePassword: !!u.must_change, totp: !!u.totp_enabled,
    locked: !!(u.locked_until && u.locked_until > Math.floor(Date.now() / 1000)),
    createdAt: u.created_at, lastLoginAt: u.last_login_at,
  });

  /** Valida rol y clientes de un usuario. */
  const roleFields = (body, current = null) => {
    const role = body.role !== undefined ? String(body.role) : current?.role;
    if (!AU.ROLES.includes(role)) throw M.bad('role debe ser admin, tecnico o cliente');
    let clientId = null; let clients = [];
    if (role === 'cliente') {
      clientId = body.client !== undefined ? String(body.client || '') : current?.client_id;
      if (!clientId || !store.getClient(clientId)) throw M.bad('un usuario cliente debe tener un cliente válido');
    }
    if (role === 'tecnico') {
      clients = body.clients !== undefined ? body.clients : (current ? store.userClientIds(current.id) : []);
      if (!Array.isArray(clients)) throw M.bad('clients debe ser una lista de ids de cliente');
      for (const c of clients) if (!store.getClient(String(c))) throw M.bad(`no existe el cliente "${c}"`);
      clients = clients.map(String);
    }
    return { role, clientId, clients };
  };

  async function newUser(body, { mustChange = true } = {}) {
    const username = String(body.username || '').trim().toLowerCase();
    if (!AU.USERNAME_RE.test(username)) throw M.bad('el usuario admite a-z, 0-9, punto, guion y guion bajo (2 a 32 caracteres)');
    if (store.userByName(username)) throw new M.HttpError(409, `ya existe el usuario "${username}"`);
    const name = String(body.name || '').trim().slice(0, 80);
    const r = roleFields(body);
    const password = AU.checkPasswordPolicy(body.password, M.bad);
    const u = store.createUser({ username, name, role: r.role, clientId: r.clientId, passwordHash: await AU.hashPassword(password), mustChange });
    if (r.role === 'tecnico') store.setUserClients(u.id, r.clients);
    return u;
  }

  route('GET', '/api/users', async () => [200, store.listUsers().map(userView)], 'admin');

  route('POST', '/api/users', async (req) => {
    const body = await readJson(req);
    const generated = !body.password;
    if (generated) body.password = AU.tempPassword();
    const u = await newUser(body);
    store.event(null, 'usuario_creado', `${u.username} · ${AU.ROLE_LABEL[u.role]}`, 0);
    return [201, { user: userView(u), tempPassword: generated ? body.password : undefined }];
  }, 'admin');

  route('PATCH', '/api/users/:id', async (req, p, ctx) => {
    const u = store.getUser(p.id);
    if (!u) throw new M.HttpError(404, 'no existe el usuario');
    const body = await readJson(req);
    const self = ctx.user?.id === u.id;
    const fields = {};
    if (body.name !== undefined) fields.name = String(body.name).trim().slice(0, 80);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw M.bad('enabled debe ser true o false');
      if (self && !body.enabled) throw M.bad('no puede deshabilitar su propio usuario');
      fields.enabled = body.enabled ? 1 : 0;
      if (body.enabled) { fields.failed_count = 0; fields.locked_until = null; }
    }
    if (body.role !== undefined || body.client !== undefined || body.clients !== undefined) {
      const r = roleFields(body, u);
      if (self && r.role !== 'admin') throw M.bad('no puede quitarse a sí mismo el rol de administrador');
      fields.role = r.role;
      fields.client_id = r.clientId;
      if (r.role === 'tecnico') store.setUserClients(u.id, r.clients); else store.setUserClients(u.id, []);
    }
    if (u.role === 'admin' && (fields.role && fields.role !== 'admin' || fields.enabled === 0) && store.countAdmins(u.id) === 0) {
      throw M.bad('debe quedar al menos un administrador habilitado');
    }
    let tempPassword;
    if (body.resetPassword) {
      tempPassword = AU.tempPassword();
      fields.password_hash = await AU.hashPassword(tempPassword);
      fields.must_change = 1; fields.failed_count = 0; fields.locked_until = null;
    }
    if (body.resetTotp) { fields.totp_enabled = 0; fields.totp_secret = null; fields.totp_last_step = 0; }
    const updated = store.updateUser(u.id, fields);
    // Cambios de permisos o credenciales: se cierran sus sesiones abiertas
    if (fields.enabled === 0 || fields.role !== undefined || body.resetPassword) store.deleteUserSessions(u.id, self ? ctx.sessionId : '');
    const what = [fields.enabled !== undefined && (fields.enabled ? 'habilitado' : 'deshabilitado'), fields.role && `rol ${AU.ROLE_LABEL[fields.role]}`,
      body.resetPassword && 'contraseña restablecida', body.resetTotp && '2FA restablecido'].filter(Boolean).join(' · ');
    store.event(null, 'usuario_modificado', `${u.username}${what ? ' · ' + what : ''}`, 0);
    return [200, { user: userView(updated), tempPassword }];
  }, 'admin');

  route('DELETE', '/api/users/:id', async (_req, p, ctx) => {
    const u = store.getUser(p.id);
    if (!u) throw new M.HttpError(404, 'no existe el usuario');
    if (ctx.user?.id === u.id) throw M.bad('no puede eliminar su propio usuario');
    if (u.role === 'admin' && store.countAdmins(u.id) === 0) throw M.bad('debe quedar al menos un administrador habilitado');
    store.deleteUser(u.id);
    store.event(null, 'usuario_eliminado', u.username, 0);
    return [200, { deleted: u.id }];
  }, 'admin');

  route('GET', '/api/clients', async (_req, _p, ctx) => [200, store.listClients().filter((c) => ctx.canUseClient(c.id))], 'any');

  route('POST', '/api/clients', async (req) => {
    const body = await readJson(req);
    const name = String(body.name || '').trim().slice(0, 80);
    if (!name) throw M.bad('el nombre del cliente es obligatorio');
    if (store.clientByName(name)) throw new M.HttpError(409, `ya existe el cliente "${name}"`);
    const gid = body.groupId ? String(body.groupId) : null;
    if (gid && !store.getGroup(gid)) throw M.bad(`no existe el grupo "${gid}"`);
    let c = store.createClient(name);
    if (gid) c = store.setClientGroup(c.id, gid);
    store.event(null, 'cliente_creado', c.name, 0);
    return [201, c];
  }, 'admin');

  // Cambia el nombre y/o el grupo del cliente: { name?, groupId? } (groupId null o '' = sin grupo)
  route('PATCH', '/api/clients/:id', async (req, p) => {
    const c = store.getClient(p.id);
    if (!c) throw new M.HttpError(404, 'no existe el cliente');
    const body = await readJson(req);
    if (body.name === undefined && body.groupId === undefined) throw M.bad('indique name o groupId');
    let out = c;
    if (body.groupId !== undefined) {
      const gid = body.groupId === null || body.groupId === '' ? null : String(body.groupId);
      const g = gid ? store.getGroup(gid) : null;
      if (gid && !g) throw M.bad(`no existe el grupo "${gid}"`);
      if ((c.group_id || null) !== gid) {
        out = store.setClientGroup(c.id, gid);
        store.event(null, 'cliente_grupo', `${c.name} → ${g ? g.name : 'sin grupo'}`, 0);
      }
    }
    if (body.name !== undefined) {
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) throw M.bad('el nombre del cliente es obligatorio');
      const other = store.clientByName(name);
      if (other && other.id !== c.id) throw new M.HttpError(409, `ya existe el cliente "${name}"`);
      if (name !== c.name) {
        store.event(null, 'cliente_renombrado', `${c.name} → ${name}`, 0);
        out = store.renameClient(c.id, name);
      }
    }
    return [200, out];
  }, 'admin');

  route('DELETE', '/api/clients/:id', async (_req, p) => {
    const c = store.listClients().find((x) => x.id === p.id);
    if (!c) throw new M.HttpError(404, 'no existe el cliente');
    if (c.machines > 0) throw new M.HttpError(409, `el cliente tiene ${c.machines} máquina(s): muévalas o elimínelas primero`);
    store.deleteClient(c.id);
    store.event(null, 'cliente_eliminado', c.name, 0);
    return [200, { deleted: c.id }];
  }, 'admin');

  // ---------- grupos (v2.0): nivel por encima de los clientes, solo organiza la vista ----------
  const GROUP_COLOR_RE = /^#[0-9a-f]{6}$/i;
  const groupFields = (body, { partial = false } = {}) => {
    const out = {};
    if (!partial || body.name !== undefined) {
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) throw M.bad('el nombre del grupo es obligatorio');
      out.name = name;
    }
    if (body.color !== undefined) {
      const color = String(body.color || '').trim();
      if (color && !GROUP_COLOR_RE.test(color)) throw M.bad('color debe ser #RRGGBB o vacío');
      out.color = color.toLowerCase();
    }
    if (body.position !== undefined) {
      const pos = Number(body.position);
      if (!Number.isInteger(pos) || pos < 0 || pos > 100000) throw M.bad('position debe ser un entero ≥ 0');
      out.position = pos;
    }
    return out;
  };
  const groupView = (g) => ({ id: g.id, name: g.name, color: g.color || '', position: g.position, clients: g.clients ?? 0, machines: g.machines ?? 0, createdAt: g.created_at });

  // Cualquier rol: admin ve todos; técnico y cliente, solo los grupos de sus clientes visibles
  route('GET', '/api/groups', async (_req, _p, ctx) => {
    const groups = store.listGroups();
    if (ctx.clientIds === null) return [200, groups.map(groupView)];
    const mine = new Set(store.listClients().filter((c) => ctx.clientIds.has(c.id) && c.group_id).map((c) => c.group_id));
    return [200, groups.filter((g) => mine.has(g.id)).map((g) => ({ id: g.id, name: g.name, color: g.color || '', position: g.position }))];
  }, 'any');

  route('POST', '/api/groups', async (req) => {
    const f = groupFields(await readJson(req));
    if (store.groupByName(f.name)) throw new M.HttpError(409, `ya existe el grupo "${f.name}"`);
    const g = store.createGroup(f);
    if (f.position !== undefined) store.updateGroup(g.id, { position: f.position });
    store.event(null, 'grupo_creado', g.name, 0);
    return [201, groupView(store.listGroups().find((x) => x.id === g.id))];
  }, 'admin');

  route('PATCH', '/api/groups/:id', async (req, p) => {
    const g = store.getGroup(p.id);
    if (!g) throw new M.HttpError(404, 'no existe el grupo');
    const f = groupFields(await readJson(req), { partial: true });
    if (f.name !== undefined) {
      const other = store.groupByName(f.name);
      if (other && other.id !== g.id) throw new M.HttpError(409, `ya existe el grupo "${f.name}"`);
    }
    store.updateGroup(g.id, f);
    if (f.name !== undefined && f.name !== g.name) store.event(null, 'grupo_renombrado', `${g.name} → ${f.name}`, 0);
    return [200, groupView(store.listGroups().find((x) => x.id === g.id))];
  }, 'admin');

  route('DELETE', '/api/groups/:id', async (_req, p) => {
    const g = store.getGroup(p.id);
    if (!g) throw new M.HttpError(404, 'no existe el grupo');
    store.deleteGroup(g.id);
    store.event(null, 'grupo_eliminado', `${g.name} (sus clientes quedan sin grupo)`, 0);
    return [200, { deleted: g.id }];
  }, 'admin');

  // ---------- instalación con código de un solo uso ----------

  const enrollFails = new Map(); // ip → intentos con códigos inexistentes (15 min)
  const enrollBlocked = (ip) => {
    const since = Date.now() - 15 * 60 * 1000;
    const list = (enrollFails.get(ip) || []).filter((x) => x > since);
    enrollFails.set(ip, list);
    return list.length >= 10;
  };
  const enrollFail = (ip) => enrollFails.set(ip, [...(enrollFails.get(ip) || []), Date.now()]);
  const enrollStatus = (e) => (e.revoked_at ? 'revocado' : e.used_at ? 'usado' : e.expires_at <= Math.floor(Date.now() / 1000) ? 'vencido' : 'vigente');
  const enrollView = (e) => ({
    id: e.id, hint: e.hint, mode: e.machine_id ? 'maquina' : 'nueva',
    machine: e.machine_id, client: e.client_id ? (store.getClient(e.client_id)?.name ?? null) : null, clientId: e.client_id,
    serverAddr: e.server_addr, createdBy: e.created_by, createdAt: e.created_at, expiresAt: e.expires_at,
    status: enrollStatus(e), usedAt: e.used_at, usedIp: e.used_ip, usedHost: e.used_host, usedMachine: e.used_machine,
    services: (() => { try { return JSON.parse(e.services || '[]'); } catch { return []; } })(), visitor: e.visitor_id || null,
    autoServices: !!e.auto_services, reuse: !!e.reuse, telemetry: !!e.telemetry, control: !!e.control,
  });
  /** Busca un código vigente. Devuelve { e } o { error } con un mensaje para mostrar en el equipo. */
  const findEnrollment = (raw, ip) => {
    const norm = E.normalizeCode(raw);
    const e = norm && store.enrollmentByHash(E.hashCode(norm));
    if (!e) { enrollFail(ip); return { error: 'el código no existe: revise que lo copió completo' }; }
    const st = enrollStatus(e);
    if (st === 'usado') return { error: 'ese código ya se usó: genere uno nuevo en el panel' };
    if (st === 'vencido') return { error: 'el código venció: genere uno nuevo en el panel' };
    if (st === 'revocado') return { error: 'el código fue revocado en el panel' };
    return { e, norm };
  };

  route('POST', '/api/enrollments', async (req, _p, ctx) => {
    const body = await readJson(req);
    let machineId = null; let clientId = null;
    if (body.machine) {
      machineId = mustMachine(String(body.machine), ctx).id;
    } else if (body.client) {
      const c = store.getClient(String(body.client)) || store.clientByName(String(body.client));
      if (!c) throw new M.HttpError(404, 'no existe ese cliente');
      clientId = c.id;
    }
    // Máquina nueva: servicios a crear al canjear (se validan ya) y visitante opcional para los privados
    let services = []; let visitorId = null;
    if (!machineId && body.services !== undefined) {
      if (!Array.isArray(body.services) || body.services.length > 10) throw M.bad('services debe ser una lista de hasta 10 servicios');
      const names = new Set();
      services = body.services.map((x) => {
        const v = M.normalizeService(x || {}, 'validacion-codigo', store, config.frps);
        if (names.has(v.name)) throw M.bad(`servicio repetido: ${v.name}`);
        names.add(v.name);
        return { name: v.name, type: v.type, localIp: v.localIp, localPort: v.localPort, ...(v.tlsMode ? { tlsMode: v.tlsMode } : {}) };
      });
    }
    // Por defecto: servicios según el sistema (SSH+VNC en Linux, SSH+RDP en Windows) y, en máquina nueva,
    // reutilizar la máquina del mismo cliente con el mismo nombre de equipo en vez de crear "nombre-2"
    const autoServices = body.autoServices !== false;
    const reuse = !machineId && body.reuse !== false;
    // Telemetría MQTT: al canjear en Linux se activa (clave nueva) y el instalador deja el cliente funcionando
    const withTelemetry = body.telemetry === true;
    if (withTelemetry && !telemetry) throw M.bad('la telemetría MQTT está deshabilitada en este hub (MQTT_ENABLED=0)');
    // Control de GPIO (v2.4): el instalador Linux deja el agente aunque el equipo no tenga VNC
    const withControl = body.control === true;
    if (!machineId && body.visitor && (autoServices || services.some((x) => x.type === 'stcp'))) visitorId = mustMachine(String(body.visitor), ctx).id;
    const minutes = Math.min(Math.max(Math.round(Number(body.minutes) || E.MINUTES.def), E.MINUTES.min), E.MINUTES.max);
    const base = E.baseUrl(req, config);
    if (!base) throw M.bad('no se pudo determinar la URL del hub: defina HUB_PUBLIC_URL');
    const { serverAddr, adjusted } = E.effectiveServerAddr(M.normalizeServerAddr(body.serverAddr, config.frps.publicAddr), base);
    const code = E.newCode();
    const norm = E.normalizeCode(code);
    const e = store.createEnrollment({
      codeHash: E.hashCode(norm), hint: E.hintOf(norm), machineId, clientId, serverAddr, services, visitorId, autoServices, reuse, telemetry: withTelemetry, control: withControl,
      createdBy: ctx.actor, expiresAt: Math.floor(Date.now() / 1000) + minutes * 60,
    });
    const target = (machineId ? 'reinstalar esta máquina'
      : `máquina nueva${clientId ? ' de ' + store.getClient(clientId).name : ' sin cliente'}${services.length ? ' con ' + services.map((x) => x.name).join(', ') : ''}${visitorId ? ' (acceso desde ' + visitorId + ')' : ''}`)
      + (autoServices ? ' · servicios según el sistema' : '') + (reuse ? ' · reutiliza la del mismo nombre' : '') + (withTelemetry ? ' · con telemetría' : '');
    store.event(machineId, 'codigo_generado', `${target} · …${e.hint} · vence en ${minutes} min · servidor ${serverAddr}`, 0);
    return [201, { enrollment: enrollView(e), code, base, loopback: E.isLoopback(base), serverAdjusted: adjusted, commands: E.commands(base, code) }];
  }, 'admin');

  route('GET', '/api/enrollments', async () => [200, store.listEnrollments().map(enrollView)], 'admin');

  route('DELETE', '/api/enrollments/:id', async (_req, p) => {
    const e = store.getEnrollment(p.id);
    if (!e) throw new M.HttpError(404, 'no existe ese código');
    if (!store.revokeEnrollment(e.id)) throw new M.HttpError(409, `el código ya está ${enrollStatus(e)}`);
    store.event(e.machine_id, 'codigo_revocado', `…${e.hint}`, 0);
    return [200, enrollView(store.getEnrollment(e.id))];
  }, 'admin');

  // Arranque que se pega en el equipo: no lleva secretos, solo el código (que la persona ya tiene)
  route('GET', '/i/:code/:platform', async (req, p) => {
    if (!E.PLATFORMS.includes(p.platform)) throw new M.HttpError(404, 'plataforma no soportada (windows o linux)');
    const ip = clientIp(req);
    const headers = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' };
    if (enrollBlocked(ip)) return [200, E.errorBootstrap(p.platform, 'Demasiados intentos desde esta direccion: espere 15 minutos.'), headers];
    const r = findEnrollment(p.code, ip);
    if (r.error) return [200, E.errorBootstrap(p.platform, 'Codigo invalido, vencido o ya usado: genere uno nuevo en el panel.'), headers];
    const code = `${r.norm.slice(0, 4)}-${r.norm.slice(4, 8)}-${r.norm.slice(8)}`;
    const base = E.baseUrl(req, config);
    if (!base) throw M.bad('no se pudo determinar la URL del hub');
    return [200, p.platform === 'windows' ? E.windowsBootstrap(base, code) : E.linuxBootstrap(base, code), headers];
  }, 'public');

  // Canje: el equipo recibe el instalador con un token nuevo. Una sola vez por código.
  route('POST', '/api/enroll', async (req) => {
    const ip = clientIp(req);
    if (enrollBlocked(ip)) throw new M.HttpError(429, 'demasiados intentos desde esta dirección; espere 15 minutos');
    const body = await readJson(req, 4096);
    const platform = String(body.platform || '');
    if (!PLATFORMS[platform]) throw M.bad('platform debe ser windows o linux');
    const host = E.cleanHost(body.hostname);
    requestContext.getStore().actor = `instalador (${host})`;
    const r = findEnrollment(body.code, ip);
    if (r.error) {
      store.event(null, 'codigo_rechazado', `${r.error} · ${host} · ${ip}`, 60);
      throw new M.HttpError(/no existe/.test(r.error) ? 404 : 410, r.error);
    }
    const e = r.e;
    // Máquina nueva con "reutilizar": si el cliente ya tiene una máquina con el nombre de este equipo, se reinstala esa
    let reused = null;
    if (!e.machine_id && e.reuse) {
      const same = store.listMachines().filter((m) => (m.client_id || null) === (e.client_id || null) && m.name.toLowerCase() === host.toLowerCase());
      reused = same.find((m) => m.enabled) || null;
      if (!reused && same.length) throw new M.HttpError(409, `la máquina "${same[0].name}" está deshabilitada en el panel: habilítela o bórrela y vuelva a intentar`);
    }
    if (e.machine_id) {
      const m0 = store.getMachine(e.machine_id);
      if (!m0) throw new M.HttpError(404, 'la máquina del código ya no existe');
      if (!m0.enabled) throw new M.HttpError(409, 'la máquina está deshabilitada en el panel: habilítela y vuelva a intentar');
    }
    const token = M.newToken();
    const granted = []; // accesos creados para el visitante
    const addedNames = []; // servicios agregados en este canje
    const machineId = store.transaction(() => {
      if (!store.useEnrollment(e.id, { ip, host })) throw new M.HttpError(410, 'ese código ya se usó: genere uno nuevo en el panel');
      let id = e.machine_id || reused?.id || null;
      if (id) {
        store.setTokenHash(id, M.hashToken(token));
      } else {
        const client = e.client_id ? store.getClient(e.client_id) : null;
        const data = M.normalizeMachine({ name: host, client: client ? client.name : '' }, store);
        store.createMachine({ ...data, clientId: client ? client.id : null, tokenHash: M.hashToken(token) });
        id = data.id;
      }
      // Servicios: los marcados al generar (máquina nueva) + los del sistema, solo los que la máquina aún no tiene
      let wanted = [];
      if (!e.machine_id) { try { wanted = JSON.parse(e.services || '[]'); } catch {} }
      if (e.auto_services) wanted = [...wanted, ...E.AUTO_SERVICES[platform]];
      const added = E.missingServices(store.servicesOf(id), wanted);
      for (const sv of added) store.createService(id, M.normalizeService(sv, id, store, config.frps));
      if (added.length) addedNames.push(...added.map((x) => x.name));
      if (e.visitor_id && e.visitor_id !== id && store.getMachine(e.visitor_id)) {
        for (const sv of added.filter((x) => x.type === 'stcp')) {
          const a = M.normalizeAccess({ machine: id, service: sv.name, visitor: e.visitor_id }, store);
          store.createAccess(a.svc.id, a.visitor.id, a.bindPort);
          granted.push(`${id}/${sv.name} en 127.0.0.1:${a.bindPort}`);
        }
      }
      store.setEnrollmentMachine(e.id, id);
      return id;
    });
    const m = store.getMachine(machineId);
    if (store.servicesOf(m.id).some(browserKind)) hub?.sync();
    if (!e.machine_id && !reused) {
      const svcs = store.servicesOf(m.id);
      store.event(m.id, 'registrada', `${m.name} (instalación con código …${e.hint})${svcs.length ? ' · servicios: ' + svcs.map((x) => x.name).join(', ') : ''}`, 0);
    } else if (addedNames.length) {
      store.event(m.id, 'servicios_agregados', `${addedNames.join(', ')} (instalación con código …${e.hint})`, 0);
    }
    for (const g of granted) store.event(e.visitor_id, 'acceso_otorgado', `${g} · aplique su archivo de accesos`, 0);
    store.event(m.id, 'codigo_canjeado', `…${e.hint} · ${platform} · ${host} · ${ip} · servidor ${e.server_addr}${reused ? ' · reinstaló la máquina existente' : ''}`, 0);
    const P = PLATFORMS[platform];
    const grants = store.accessOfVisitor(m.id);
    const snmpDevs = store.snmpOf(m.id);
    const svcsNow = store.servicesOf(m.id);
    const agentOpts = { hubUrl: E.baseUrl(req, config), agent: platform === 'windows' || svcsNow.some((x) => browserKind(x) === 'vnc') || !!e.control || hasControl(m.id) };
    // Telemetría (solo Linux por ahora): clave MQTT nueva que va dentro del instalador; antes de armar los accesos
    if (e.telemetry && telemetry) {
      if (platform === 'linux') {
        const had = store.getTmDevice(m.id);
        agentOpts.telemetry = { password: telemetry.rotateSecret(m.id), port: config.mqtt.tunnelPort };
        store.event(m.id, had ? 'telemetria_clave_rotada' : 'telemetria_activada', `instalación con código …${e.hint}`, 0);
      } else {
        // Windows: la reporta el propio agente (iit-agente ≥ 1.2, que el instalador deja siempre en Windows)
        const had = store.getTmDevice(m.id);
        telemetry.rotateSecret(m.id);
        store.event(m.id, had ? 'telemetria_clave_rotada' : 'telemetria_activada', `por el agente · instalación con código …${e.hint}`, 0);
      }
    }
    const text = P.build(m, svcsNow, config.frps, token, e.server_addr, grants.length || snmpDevs.length || mqttFor(m) ? M.accessToml(m, grants, snmpDevs, mqttFor(m)) : '', agentOpts);
    return [200, text, { 'content-type': 'text/plain; charset=utf-8' }];
  }, 'public');

  /** Identifica a quien llama: token de API (Bearer) o cookie de sesión. Devuelve null si no hay credencial válida. */
  function authenticate(req) {
    if (isAdmin(req)) return new AU.Access({ role: 'admin', via: 'token' });
    const token = AU.parseCookies(req.headers.cookie)[AU.COOKIE];
    if (!token) return null;
    const sid = AU.hashSession(token);
    const s = store.getSession(sid);
    const u = s && store.getUser(s.user_id);
    if (!u || !u.enabled) return null;
    const a = accessFor(store, u, 'sesion');
    a.sessionId = sid;
    return a;
  }

  return async function handleApi(req, res, pathname) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const match = r.re.exec(pathname);
      if (!match) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(match[i + 1]); });

      const ctx = r.perm === 'public' ? null : authenticate(req);
      if (r.perm !== 'public') {
        if (!ctx) return send(res, 401, { error: 'no autorizado: inicie sesión' });
        // Con sesión de navegador, las peticiones que cambian algo deben venir del panel (protección CSRF)
        if (ctx.via === 'sesion' && req.method !== 'GET' && req.headers['x-requested-with'] !== 'iit-panel') {
          return send(res, 403, { error: 'petición rechazada: falta la cabecera X-Requested-With' });
        }
        if (ctx.user?.must_change && r.perm !== 'session') return send(res, 403, { error: 'debe cambiar su contraseña antes de continuar', mustChangePassword: true });
        if (r.perm === 'admin' && !ctx.isAdmin) return send(res, 403, { error: 'solo un administrador puede hacer esto' });
        if (r.perm === 'staff' && !ctx.isStaff) return send(res, 403, { error: 'su usuario solo puede consultar' });
      }
      const out = await requestContext.run({ actor: ctx ? ctx.actor : null }, () => r.handler(req, params, ctx, res));
      if (out === null) return; // el handler ya respondió (descargas por stream)
      const [status, data, headers] = out;
      return send(res, status, data, headers);
    }
    const exists = routes.some((r) => r.re.test(pathname));
    return send(res, exists ? 405 : 404, { error: exists ? 'método no permitido' : 'ruta no encontrada' });
  };
}

function errorResponse(res, err) {
  if (err instanceof M.HttpError || err instanceof AIError) return send(res, err.status, { error: err.message });
  if (err?.code === 'ERR_SQLITE_ERROR' && /UNIQUE/.test(err.message)) return send(res, 409, { error: 'conflicto: el valor ya está en uso' });
  console.error(err);
  stats.api.errors++;
  stats.api.lastError = { at: Math.floor(Date.now() / 1000), message: String(err?.message || err).slice(0, 200) };
  return send(res, 500, { error: 'error interno' });
}

// ---------- arranque ----------

function main() {
  const errors = validate();
  if (errors.length) {
    for (const e of errors) console.error('Configuración: ' + e);
    process.exit(1);
  }

  const store = open(config.dbPath);
  const frps = new FrpsClient(config.frps);
  const monitor = new A.AlertMonitor(store, frps, { intervalSeconds: config.alertCheckSeconds, timezone: config.timezone, telegramBase: config.telegramApiBase });
  const ai = new AIService({ store, frps, config, machineView });
  monitor.ai = ai;
  const bot = new TelegramBot({ store, ai, frps, apiBase: config.telegramApiBase });
  // frpc interno del hub: visita los servicios privados que el hub consulta (SNMP por sudp)
  const remote = new RemoteService({ store, config, frps });
  const citas = new CitaService({ store, config });
  agentInfo = (id) => remote.agentInfo(id);
  // Telemetría MQTT (v2.1): broker propio y métricas con historial
  let telemetry = null;
  let broker = null;
  if (config.mqtt.enabled) {
    telemetry = new TM.TelemetryService({ store, config, notify: (a) => monitor.notify(a) });
    broker = new MqttBroker({
      authenticate: (u, pw) => telemetry.authenticate(u, pw),
      onPublish: (sess, msg) => telemetry.onPublish(sess, msg),
    });
    telemetry.broker = broker;
    broker.on('connect', (s) => store.event(s.user, 'mqtt_conectado', `${s.transport === 'tls' ? 'TLS' : 'túnel'} · ${s.clientId}`, 600));
    broker.on('reject', (s, why, user) => { if (user && store.getMachine(user)) store.event(user, 'mqtt_rechazado', `${why} · ${s.remote}`, 600); });
    broker.on('denied', (s, topic) => store.event(s.user, 'mqtt_topic_denegado', `${String(topic).slice(0, 120)} (solo se permite iit/${s.user}/…)`, 3600));
  }
  const hubFrpc = new HubFrpc({
    config, root: path.join(__dirname, '..', '..'),
    // El broker MQTT del hub se ofrece a los equipos por el túnel privado (stcp "mqtt")
    proxies: () => (broker ? [{ name: 'mqtt', type: 'stcp', localPort: config.mqtt.port, secretKey: telemetry.tunnelSecret() }] : []),
    visitors: () => [
      ...store.listSnmp().filter((d) => d.enabled).map((d) => ({
        name: `snmp-${d.id}`, type: 'sudp', serverUser: d.machine_id, serverName: M.snmpProxyName(d), secretKey: d.secret, bindPort: d.bind_port,
      })),
      ...remote.visitors(),
    ],
  });
  const plugin = createPluginHandler(store, frps, { hub: hubFrpc, mqttTunnel: () => (telemetry ? telemetry.tunnelSecret() : null) });
  // Telemetría integrada del agente (Windows y Linux con agente ≥ 1.2): reporta por su WebSocket con el token de la máquina
  if (telemetry) {
    remote.telemetryInterval = (id) => (store.getTmDevice(id)?.enabled ? config.mqtt.agentInterval : 0);
    remote.onTelemetry = (id, datos) => {
      if (!store.getTmDevice(id)?.enabled) return;
      telemetry.ingest(id, `iit/${id}/agente`, JSON.stringify(datos));
    };
    telemetry.onChange = (id) => remote.sendAgentConfig(id);
  }
  // Control de GPIO (v2.4): la configuración va al agente al conectarse; sus lecturas alimentan Telemetría
  const control = new CT.ControlService({ store, config, remote, telemetry, notify: (a) => monitor.notify(a) });
  const dcDiagram = new DD.DcDiagram({ store, telemetry, control });
  // Matter / Thread (v2.9): se activa por equipo; el agente habla con el controlador Matter de la Raspberry
  const matter = new MT.MatterService({ store, remote, telemetry, notify: (a) => monitor.notify(a) });
  // Protocolos (v2.10): RS485/Modbus, Modbus TCP y Telnet por el agente
  const protocolos = new PR.ProtocolosService({ store, remote, telemetry, notify: (a) => monitor.notify(a) });
  remote.onAgentProto = (id, m) => protocolos.onAgentMessage(id, m);
  remote.onAgentHello = (id) => { control.onHello(id); matter.onHello(id); protocolos.onHello(id); };
  remote.onAgentGpio = (id, m) => control.onAgentMessage(id, m);
  remote.onAgentMatter = (id, m) => matter.onAgentMessage(id, m);
  remote.onAgentGone = (id) => { control.onDisconnect(id); matter.onDisconnect(id); protocolos.onDisconnect(id); };
  // Una sola vez: los SSH/VNC ya publicados deben volver a registrarse para admitir al hub como visitante
  if (!store.getSetting('remoto_hub_visitante')) {
    for (const id of new Set(store.listServices().filter(browserKind).map((s) => s.machine_id))) plugin.requestReload(id);
    store.putSetting('remoto_hub_visitante', true);
    store.putSetting('remoto_hub_visitante_rdp', true);
  }
  // Igual para los RDP ya publicados cuando llegó el escritorio remoto en el navegador
  if (!store.getSetting('remoto_hub_visitante_rdp')) {
    for (const id of new Set(store.listServices().filter((s) => browserKind(s) === 'rdp').map((s) => s.machine_id))) plugin.requestReload(id);
    store.putSetting('remoto_hub_visitante_rdp', true);
  }
  const snmpMon = new SnmpMonitor({
    store, frps, hub: hubFrpc, notify: (a) => monitor.notify(a), graceSeconds: () => A.loadSettings(store).graceSeconds,
  });
  const backups = new BackupService({
    store, dbPath: config.dbPath, dir: config.backupDir, key: config.backupKey, timezone: config.timezone,
    notify: (alert) => monitor.notify(alert),
  });
  // Tablero (v2.8): disponibilidad por minuto y registro de alertas
  const kpi = new KPI.KpiService({ store, frps, telemetry, timezone: config.timezone });
  monitor.kpi = kpi;
  let pluginUp = false;
  const api = createApi(store, frps, monitor, ai, plugin, { backups, bot, pluginListening: () => pluginUp, snmp: snmpMon, hub: hubFrpc, remote, citas, telemetry, broker, control, dcDiagram, kpi, matter, protocolos });

  const requestHandler = async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    try {
      if (pathname.startsWith('/api/') || pathname.startsWith('/i/') || pathname.startsWith('/descargas/')) { stats.api.requests++; return await api(req, res, pathname); }
      if (req.method === 'GET') return serveStatic(req, res, pathname);
      return send(res, 405, { error: 'método no permitido' });
    } catch (err) {
      return errorResponse(res, err);
    }
  };
  const app = http.createServer(requestHandler);

  // WebSocket de las sesiones remotas: /api/remote/ws?t=<ticket>
  const onUpgrade = (req, socket, head) => {
    socket.on('error', () => {});
    const u = new URL(req.url, 'http://x');
    // Agente WebRTC del equipo: se autentica con el id y el token de la máquina (los mismos de frpc)
    if (u.pathname === '/api/agent/ws') {
      const id = String(req.headers['x-iit-machine'] || '').slice(0, 64);
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
      const m = id && store.getMachine(id);
      if (req.headers.origin || !m || !m.enabled || !M.tokenMatches(token, m.token_hash)) {
        if (m) store.event(m.id, 'agente_rechazado', `token inválido o máquina deshabilitada · ${ip}`, 600);
        return WS.reject(socket, 401, 'Unauthorized');
      }
      if (head?.length) socket.unshift(head);
      const ws = WS.accept(req, socket, { protocols: [] });
      if (!ws) return;
      remote.attachAgent(ws, m.id, { version: req.headers['x-iit-version'] || '', ip });
      return;
    }
    // Sala de videoatención (cita): señalización WebRTC + chat; entra con un ticket (del código o del agente)
    if (u.pathname === '/api/citas/ws') {
      const origin = req.headers.origin;
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (origin) { let oh = ''; try { oh = new URL(origin).host; } catch {} if (oh !== host) return WS.reject(socket, 403, 'Forbidden'); }
      const t = citas.takeTicket(u.searchParams.get('t'));
      if (!t) return WS.reject(socket, 403, 'Forbidden');
      if (head?.length) socket.unshift(head);
      const ws = WS.accept(req, socket, { protocols: [] });
      if (!ws) return;
      citas.attach(ws, t);
      return;
    }
    // Terminal Telnet / serie de Protocolos (v2.10): ticket de un uso, mismo control de Origin que las sesiones remotas
    if (u.pathname === '/api/protocolos/ws') {
      const origin = req.headers.origin;
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (origin) { let oh = ''; try { oh = new URL(origin).host; } catch {} if (oh !== host) return WS.reject(socket, 403, 'Forbidden'); }
      const t = protocolos?.takeTicket(u.searchParams.get('t'));
      if (!t) return WS.reject(socket, 403, 'Forbidden');
      if (head?.length) socket.unshift(head);
      const ws = WS.accept(req, socket, { protocols: [] });
      if (!ws) return;
      const run = (fn) => requestContext.run({ actor: t.actor }, fn);
      if (t.open.tipo === 'knx_monitor') protocolos.attachMonitor(ws, t, run);
      else protocolos.attach(ws, t, run);
      return;
    }
    if (u.pathname !== '/api/remote/ws') return WS.reject(socket, 404, 'Not Found');
    // Solo desde el propio panel: el Origin del navegador debe ser el mismo host
    const origin = req.headers.origin;
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (origin) { let oh = ''; try { oh = new URL(origin).host; } catch {} if (oh !== host) return WS.reject(socket, 403, 'Forbidden'); }
    const t = remote.takeTicket(u.searchParams.get('t'));
    if (!t) return WS.reject(socket, 403, 'Forbidden');
    if (head?.length) socket.unshift(head);
    const ws = WS.accept(req, socket, { protocols: t.kind === 'rdp' ? ['guacamole'] : ['binary'] });
    if (!ws) return;
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    remote.attach(ws, t, { ip, query: u.search.slice(1), run: (fn) => requestContext.run({ actor: t.actor }, fn) });
  };
  app.on('upgrade', onUpgrade);

  const pluginServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method !== 'POST' || u.pathname !== '/frp/handler') return send(res, 404, { error: 'no encontrado' });
    try {
      const body = await readJson(req, 256 * 1024);
      const op = u.searchParams.get('op') || body.op;
      const r = plugin(op, body);
      stats.plugin.calls++;
      stats.plugin.byOp[op] = (stats.plugin.byOp[op] || 0) + 1;
      stats.plugin.lastAt = Math.floor(Date.now() / 1000);
      if (r.reject) stats.plugin.rejects++;
      return send(res, 200, r);
    } catch (err) {
      console.error('plugin:', err.message);
      stats.plugin.errors++;
      // Ante un error interno se rechaza: es preferible negar el acceso que abrirlo por fallo.
      return send(res, 200, { reject: true, reject_reason: 'error interno del hub' });
    }
  });

  app.listen(config.port, config.host, () => console.log(`Panel y API en http://${config.host}:${config.port}`));

  // HTTPS propio (Let's Encrypt DNS-01): habilita el contexto seguro del navegador (cámara/micrófono por el dominio).
  if (config.tls.cert && config.tls.key) {
    try {
      const tlsOpts = { cert: fs.readFileSync(config.tls.cert), key: fs.readFileSync(config.tls.key) };
      const secure = https.createServer(tlsOpts, requestHandler);
      secure.on('upgrade', onUpgrade);
      secure.on('error', (e) => console.error('https:', e.message));
      secure.listen(config.tls.port, config.host, () => console.log(`Panel y API (HTTPS) en https://${config.host}:${config.tls.port}`));
    } catch (e) {
      console.error(`HTTPS deshabilitado: no pude leer el certificado o la clave (${e.message})`);
    }
  }
  if (broker) {
    broker.listen({ port: config.mqtt.port, host: '127.0.0.1' })
      .then((p) => console.log(`MQTT en 127.0.0.1:${p} (túnel privado de los equipos)`))
      .catch((e) => console.error(`MQTT: no pude escuchar en 127.0.0.1:${config.mqtt.port} (${e.message})`));
    if (config.mqtt.tls && config.tls.cert && config.tls.key) {
      broker.listenTls({ port: config.mqtt.tlsPort, host: config.mqtt.tlsHost, cert: config.tls.cert, key: config.tls.key })
        .then((p) => console.log(`MQTT (TLS) en ${config.mqtt.tlsHost}:${p}`))
        .catch((e) => console.error(`MQTT TLS deshabilitado (${e.message})`));
    }
    telemetry.start();
  }
  pluginServer.listen(config.pluginPort, config.pluginHost, () => {
    pluginUp = true;
    console.log(`Plugin frps en http://${config.pluginHost}:${config.pluginPort}/frp/handler`);
    hubFrpc.start(); // necesita el plugin escuchando para poder entrar a frps
    console.log(hubFrpc.bin ? `frpc del hub: ${hubFrpc.bin}` : `frpc del hub: ${hubFrpc.lastError}`);
  });
  pluginServer.on('error', (e) => { pluginUp = false; console.error('plugin:', e.message); });
  pluginServer.on('close', () => { pluginUp = false; });

  monitor.start();
  bot.start();
  backups.start();
  snmpMon.start();
  kpi.start(config.kpiSampleSeconds);
  console.log(`Alertas: revisión cada ${config.alertCheckSeconds} s`);
  console.log(`Respaldos en ${path.resolve(config.backupDir)}${config.backupKey ? ' (cifrados)' : ''}`);

  const shutdown = () => { kpi.stop(); telemetry?.stop(); broker?.close(); monitor.stop(); bot.stop(); backups.stop(); snmpMon.stop(); hubFrpc.stop(); app.close(); pluginServer.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();

module.exports = { createApi };
