'use strict';
// Sesiones remotas desde el navegador (como Raspberry Pi Connect): pantalla por VNC y terminal por SSH.
//
//   navegador ──WebSocket (sesión del panel)──▶ hub ──127.0.0.1:<puerto>──▶ frpc del hub (visitante stcp)
//                                                      ──▶ frps ──▶ frpc de la máquina ──▶ VNC :5900 / SSH :22
//
// Ningún puerto queda público: el hub entra como visitante "_hub" del servicio privado de la máquina.
// VNC: el hub solo transporta los bytes RFB (el visor es noVNC en el navegador).
// SSH: el hub es el cliente SSH (ssh2) y el navegador muestra la terminal (xterm.js).
// RDP: el hub habla con guacd (Apache Guacamole) y el navegador dibuja con guacamole-common-js (ver guac.js).
// VNC por WebRTC: si el equipo tiene el agente (iit-agente) conectado, el hub solo hace de señalización:
//   navegador ⇄ hub ⇄ agente intercambian oferta/respuesta y la pantalla viaja directo navegador ⇄ equipo
//   por un canal de datos WebRTC "rfb" (noVNC lo usa como si fuera el WebSocket).

const fs = require('node:fs');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client: SshClient } = require('../deps/ssh2');
const { URLSearchParams } = require('node:url');
const G = require('./guac');

const KINDS = { vnc: 'Pantalla (VNC)', ssh: 'Terminal (SSH)', rdp: 'Escritorio remoto (RDP)', pantalla: 'Pantalla (agente)' };
const BROWSER_KINDS = new Set(['vnc', 'ssh', 'rdp']); // RDP necesita guacd junto al hub
const TICKET_TTL_MS = 60 * 1000;
const MAX_SESSIONS = 20;

/** Tipo de acceso remoto de un servicio privado: por nombre (ssh*, vnc*, rdp*) o por puerto conocido. */
function remoteKind(s) {
  if (!s || s.type !== 'stcp') return null;
  const n = String(s.name || '').toLowerCase();
  if (/^ssh/.test(n)) return 'ssh';
  if (/^vnc/.test(n)) return 'vnc';
  if (/^(rdp|escritorio)/.test(n)) return 'rdp';
  const p = Number(s.local_port ?? s.localPort);
  if (p === 22) return 'ssh';
  if (p >= 5900 && p <= 5999) return 'vnc';
  if (p === 3389) return 'rdp';
  return null;
}
const browserKind = (s) => { const k = remoteKind(s); return BROWSER_KINDS.has(k) ? k : null; };

/** Puerto local (127.0.0.1) donde el frpc del hub abre el servicio; fijo por servicio. */
const visitorPort = (base, svc) => (base + svc.id <= 65000 ? base + svc.id : null);

class RemoteService {
  constructor({ store, config, frps, hub, log = console }) {
    Object.assign(this, { store, config, frps, hub, log });
    this.tickets = new Map(); // ticket → { machineId, serviceId, kind, actor, exp }
    this.sessions = new Set();
    this.agents = new Map(); // máquina → { ws, version, since, ip, pending: Map(id → handler) }
    // Telemetría integrada del agente (v2.2): cada cuántos segundos reporta (0 = apagada) y qué hacer con los datos
    this.telemetryInterval = () => 0;
    // Control de GPIO (v2.4): el ControlService se engancha aquí
    this.onAgentHello = null;      // (machineId) al saludar el agente
    this.onAgentGpio = null;       // (machineId, msg) estado periódico y eventos de entradas
    this.onAgentGone = null;       // (machineId) al desconectarse
    this.onAgentMatter = null;     // (machineId, msg) Matter (v2.9): estado del controlador y sus dispositivos
    this.onAgentProto = null;      // (machineId, msg) Protocolos (v2.10): lecturas, estado y salida de terminales
    this.onTelemetry = null;
  }

  // ---------- agente WebRTC del equipo ----------

  /** Registra el WebSocket del agente de una máquina (ya autenticado con su token). Reemplaza al anterior. */
  attachAgent(ws, machineId, { version = '', ip = '' } = {}) {
    const old = this.agents.get(machineId);
    if (old) { try { old.ws.close(1000, 'reemplazado por otra conexión del agente'); } catch {} }
    const a = { ws, version: String(version).slice(0, 20), ip, since: Math.floor(Date.now() / 1000), os: '', caps: [], pending: new Map() };
    this.agents.set(machineId, a);
    ws.on('message', (data, binary) => {
      if (binary) return;
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m && m.type === 'hola') {
        a.os = String(m.os || '').slice(0, 20);
        a.caps = Array.isArray(m.cap) ? m.cap.map((x) => String(x).slice(0, 20)).slice(0, 8) : [];
        if (m.version) a.version = String(m.version).slice(0, 20);
        this.sendAgentConfig(machineId);
        try { this.onAgentHello?.(machineId); } catch (e) { this.log.error?.(`agente (hola): ${e.message}`); }
        return;
      }
      if (m && (m.type === 'gpio_estado' || m.type === 'gpio_evento' || m.type === 'gpio_local') && !m.id) {
        // Límite por agente: 20 mensajes por segundo (una entrada con rebote mal configurado no satura el hub)
        const t = Date.now();
        if (t - (a.gpioWin || 0) >= 1000) { a.gpioWin = t; a.gpioN = 0; }
        if (++a.gpioN > 20 || !a.caps.includes('gpio')) return;
        try { this.onAgentGpio?.(machineId, m); } catch (e) { this.log.error?.(`agente (gpio): ${e.message}`); }
        return;
      }
      if (m && !m.id && (m.type === 'proto_lecturas' || m.type === 'proto_estado' || m.type === 'proto_term_rx' || m.type === 'proto_term_fin' || m.type === 'proto_knx_tg')) {
        // Protocolos (v2.10): lecturas y estado ≤ 30/s; la salida de las terminales ≤ 300/s por agente;
        // telegramas del monitor KNX (v2.11) ≤ 60/s
        const t = Date.now();
        if (t - (a.ptWin || 0) >= 1000) { a.ptWin = t; a.ptN = 0; a.ptRx = 0; a.ptTg = 0; }
        if (m.type === 'proto_term_rx' ? ++a.ptRx > 300 : m.type === 'proto_knx_tg' ? ++a.ptTg > 60 : ++a.ptN > 30) return;
        if (!a.caps.includes('protocolos')) return;
        try { this.onAgentProto?.(machineId, m); } catch (e) { this.log.error?.(`agente (protocolos): ${e.message}`); }
        return;
      }
      if (m && m.type === 'matter_estado' && !m.id) {
        // Matter (v2.9): estado del controlador local y sus dispositivos; como mucho 4 por segundo
        const t = Date.now();
        if (t - (a.mtWin || 0) >= 1000) { a.mtWin = t; a.mtN = 0; }
        if (++a.mtN > 4 || !a.caps.includes('matter')) return;
        try { this.onAgentMatter?.(machineId, m); } catch (e) { this.log.error?.(`agente (matter): ${e.message}`); }
        return;
      }
      if (m && m.type === 'telemetria') {
        // Como mucho una lectura cada 5 s por agente (el intervalo mínimo que pide el hub es 10 s)
        const t = Date.now();
        if (t - (a.tmAt || 0) < 5000) return;
        if (a.caps.includes('telemetria') && m.datos && typeof m.datos === 'object' && !Array.isArray(m.datos)) {
          a.tmAt = t;
          try { this.onTelemetry?.(machineId, m.datos); } catch (e) { this.log.error?.(`telemetría del agente: ${e.message}`); }
        }
        return;
      }
      const h = m && a.pending.get(String(m.id || ''));
      if (h) h(m);
    });
    ws.on('close', () => {
      if (this.agents.get(machineId) === a) {
        this.agents.delete(machineId);
        try { this.onAgentGone?.(machineId); } catch {}
      }
      for (const h of a.pending.values()) h({ type: 'error', message: 'el agente del equipo se desconectó' });
      a.pending.clear();
    });
  }

  /** Le dice al agente cada cuántos segundos reportar telemetría (0 = no reportar). Se llama al conectar y al activar/desactivar. */
  sendAgentConfig(machineId) {
    const a = this.agents.get(machineId);
    if (!a || !a.caps.includes('telemetria')) return false;
    const n = Math.max(0, Math.floor(Number(this.telemetryInterval(machineId)) || 0));
    try { a.ws.send(JSON.stringify({ type: 'config', intervalo: n })); return true; } catch { return false; }
  }

  /** Envía un mensaje al agente de la máquina (false si no está conectado). */
  agentSend(machineId, obj) {
    const a = this.agents.get(machineId);
    if (!a) return false;
    try { a.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  /** Petición con respuesta: le pone un id, espera el mensaje del agente con ese id (o el corte por tiempo). */
  agentRequest(machineId, obj, timeoutMs = 6000) {
    const a = this.agents.get(machineId);
    if (!a) return Promise.resolve({ type: 'error', message: 'el agente del equipo no está conectado' });
    const id = crypto.randomBytes(9).toString('base64url');
    return new Promise((resolve) => {
      const timer = setTimeout(() => { a.pending.delete(id); resolve({ type: 'error', message: 'el equipo no respondió a tiempo' }); }, timeoutMs);
      a.pending.set(id, (msg) => { clearTimeout(timer); a.pending.delete(id); resolve(msg); });
      try { a.ws.send(JSON.stringify({ ...obj, id })); } catch { clearTimeout(timer); a.pending.delete(id); resolve({ type: 'error', message: 'no se pudo enviar al agente' }); }
    });
  }

  /** ¿El agente del equipo puede reportar telemetría (agente ≥ 1.2)? */
  agentCanTelemetry(machineId) {
    const a = this.agents.get(machineId);
    return !!(a && a.caps.includes('telemetria'));
  }

  agentInfo(machineId) {
    const a = this.agents.get(machineId);
    return a ? { online: true, version: a.version, since: a.since, os: a.os, caps: a.caps } : null;
  }

  agentOnline(machineId) { return this.agents.has(machineId); }

  /** ¿El agente del equipo puede compartir su pantalla (captura propia, hoy solo Windows)? */
  agentCanScreen(machineId) {
    const a = this.agents.get(machineId);
    return !!(a && a.caps.includes('pantalla'));
  }

  /** Visitantes stcp del frpc del hub para todos los servicios con acceso desde el navegador. */
  visitors() {
    const out = [];
    for (const s of this.store.listServices()) {
      if (!browserKind(s) || !s.secret) continue;
      const m = this.store.getMachine(s.machine_id);
      const port = visitorPort(this.config.remotePortBase, s);
      if (!m || !m.enabled || !port) continue;
      out.push({ name: `remoto-${s.id}`, type: 'stcp', serverUser: m.id, serverName: s.name, secretKey: s.secret, bindPort: port });
    }
    return out;
  }

  /** rdp = { username, password, domain, layout } solo para RDP: viaja en memoria con el ticket (60 s, un uso). */
  createTicket({ machineId, service, actor, rdp = null, rtc = false }) {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.exp < now) this.tickets.delete(k);
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { machineId, serviceId: service.id, kind: browserKind(service), actor, rdp, rtc, exp: now + TICKET_TTL_MS });
    return ticket;
  }

  /** Ticket para compartir la pantalla con el agente (sin servicio stcp): captura propia del equipo por WebRTC. */
  createScreenTicket({ machineId, actor }) {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.exp < now) this.tickets.delete(k);
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { machineId, kind: 'pantalla', actor, rtc: true, screen: true, exp: now + TICKET_TTL_MS });
    return ticket;
  }

  /** ¿Responde guacd? Se revisa antes de entregar un ticket RDP para dar un error claro. */
  guacdReachable(timeoutMs = 1500) {
    const { host, port } = this.config.guacd;
    return new Promise((resolve) => {
      const s = net.connect({ host, port });
      const done = (ok) => { clearTimeout(t); s.destroy(); resolve(ok); };
      const t = setTimeout(() => done(false), timeoutMs);
      s.on('connect', () => done(true));
      s.on('error', () => done(false));
    });
  }

  takeTicket(ticket) {
    const t = this.tickets.get(String(ticket || ''));
    if (!t) return null;
    this.tickets.delete(ticket);
    return t.exp >= Date.now() ? t : null;
  }

  /** Atiende un WebSocket ya aceptado con su ticket validado. */
  attach(ws, t, { ip, run, query = '' }) {
    const fail = t.kind === 'rdp'
      ? (msg, status = G.STATUS.SERVER_ERROR) => { try { ws.send(G.encode('error', msg, status)); } catch {} ws.close(1000, String(status)); }
      : (msg) => { try { ws.send(JSON.stringify({ type: 'error', message: msg })); } catch {} ws.close(1011, msg.slice(0, 100)); };
    // Sesión de pantalla con el agente: no hay servicio stcp, el destino es el propio equipo
    const svc = t.screen ? { name: 'pantalla', id: 0 } : this.store.listServices().find((s) => s.id === t.serviceId);
    const m = t.screen ? this.store.getMachine(t.machineId) : (svc && this.store.getMachine(svc.machine_id));
    if (!m || (!t.screen && (!svc || m.id !== t.machineId))) return fail('el servicio ya no existe');
    if (!m.enabled) return fail('la máquina está deshabilitada');
    if (this.sessions.size >= MAX_SESSIONS) return fail('demasiadas sesiones abiertas en el hub');
    const port = t.screen ? 0 : visitorPort(this.config.remotePortBase, svc);
    if (!port && !t.rtc) return fail('el servicio no tiene puerto local en el hub');

    const sess = { ws, svc, m, kind: t.kind, actor: t.actor, ip, start: Date.now(), bytesIn: 0, bytesOut: 0, rtc: !!t.rtc };
    this.sessions.add(sess);
    const label = `${KINDS[t.kind]} · ${svc.name} · ${ip}${t.rtc ? ' · WebRTC' : ''}`;
    run(() => this.store.event(m.id, 'sesion_remota', `inicio · ${label}`, 0));
    let ended = false;
    sess.end = (why = '') => {
      if (ended) return;
      ended = true;
      this.sessions.delete(sess);
      const secs = Math.round((Date.now() - sess.start) / 1000);
      run(() => this.store.event(m.id, 'sesion_remota_fin', `${label} · ${secs} s · ${fmtBytes(sess.bytesIn + sess.bytesOut)}${why ? ' · ' + why : ''}`, 0));
    };
    // WebRTC: el fin se registra cuando el agente informa el tráfico (o a los 3 s)
    ws.on('close', () => { if (!sess.rtc) sess.end(); });
    if (t.kind === 'pantalla') return this.#agenteRtc(sess, fail, 'pantalla', '');
    if (t.kind === 'vnc' && t.rtc) return this.#vncRtc(sess, fail);
    if (t.kind === 'vnc') return this.#vnc(sess, port, fail);
    if (t.kind === 'ssh') return this.#ssh(sess, port, fail);
    if (t.kind === 'rdp') return this.#rdp(sess, port, fail, t.rdp || {}, query);
    return fail('tipo de sesión no soportado');
  }

  // VNC: puente binario WebSocket ⇄ TCP (el protocolo RFB lo hablan noVNC y el servidor VNC)
  #vnc(sess, port, fail) {
    const { ws, svc } = sess;
    const tcp = net.connect({ host: '127.0.0.1', port });
    let gotData = false;
    tcp.setNoDelay(true);
    // "ready" recién con el primer byte del servidor VNC (su saludo RFB): el puerto local del frpc del hub
    // acepta aunque la máquina no responda, así que conectar no prueba nada
    tcp.on('data', (d) => {
      if (!gotData) ws.send(JSON.stringify({ type: 'ready' }));
      gotData = true;
      sess.bytesIn += d.length;
      if (!ws.send(d)) { tcp.pause(); ws.once('drain', () => tcp.resume()); }
    });
    tcp.on('error', (e) => fail(e.code === 'ECONNREFUSED' ? 'el hub aún no abre este servicio: espere unos segundos y reintente' : `conexión: ${e.message}`));
    tcp.on('close', () => {
      if (!gotData) fail(`el túnel llegó al equipo, pero nada respondió en su puerto ${svc.local_port}: el servidor VNC no está corriendo o escucha en otro puerto (en Windows instale uno, p. ej. TightVNC; o use Escritorio remoto)`);
      else ws.close(1000, 'el equipo cerró la sesión');
    });
    ws.on('message', (data, binary) => {
      if (!binary) return; // los textos son mensajes de control del panel
      sess.bytesOut += data.length;
      if (!tcp.write(data)) { ws.pause(); tcp.once('drain', () => ws.resume()); }
    });
    ws.on('close', () => tcp.destroy());
  }

  // VNC por WebRTC: el hub lleva la oferta del navegador al agente y la respuesta de vuelta; el resto es directo
  #vncRtc(sess, fail) {
    return this.#agenteRtc(sess, fail, 'rfb', `${sess.svc.local_ip || '127.0.0.1'}:${sess.svc.local_port}`);
  }

  // Señalización WebRTC con el agente del equipo. agentKind: 'rfb' (puente a VNC) o 'pantalla' (captura propia).
  #agenteRtc(sess, fail, agentKind, target) {
    const { ws, m } = sess;
    const id = crypto.randomBytes(9).toString('base64url');
    const agent = this.agents.get(m.id);
    if (!agent) return fail('el agente del equipo no está conectado');
    let offered = false;
    const toPage = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
    agent.pending.set(id, (msg) => {
      if (msg.type === 'answer') toPage({ type: 'answer', sdp: String(msg.sdp || '') });
      else if (msg.type === 'error') toPage({ type: 'error', message: String(msg.message || 'error del agente') });
      else if (msg.type === 'estado' && msg.estado === 'cerrado') {
        sess.bytesIn = Number(msg.bytesIn) || 0; sess.bytesOut = Number(msg.bytesOut) || 0;
        if (ws.closed) finish();
      }
    });
    const timer = setTimeout(() => { if (!offered) fail('no llegó la oferta WebRTC del navegador'); }, 30000);
    ws.on('message', (data, binary) => {
      if (binary) return;
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'offer' && !offered && typeof msg.sdp === 'string' && msg.sdp.length < 64 * 1024) {
        offered = true;
        clearTimeout(timer);
        const a = this.agents.get(m.id);
        if (!a) return toPage({ type: 'error', message: 'el agente del equipo se desconectó' });
        if (a !== agent) a.pending.set(id, agent.pending.get(id));
        a.ws.send(JSON.stringify({ type: 'offer', id, kind: agentKind, sdp: msg.sdp, target, ice: this.config.webrtc.iceServers }));
      }
    });
    let closing = null;
    const finish = () => {
      clearTimeout(closing);
      for (const a of new Set([agent, this.agents.get(m.id)])) a?.pending.delete(id);
      sess.end();
    };
    ws.on('close', () => {
      clearTimeout(timer);
      const a = this.agents.get(m.id);
      if (!a || !offered) return finish();
      try { a.ws.send(JSON.stringify({ type: 'cerrar', id })); } catch {}
      closing = setTimeout(finish, 3000);
    });
    toPage({ type: 'rtc', iceServers: this.config.webrtc.iceServers });
  }

  // SSH: el hub es el cliente; el navegador manda {type:auth} y luego teclas (binario) y {type:resize}
  #ssh(sess, port, fail) {
    const { ws, svc } = sess;
    let client = null; let stream = null;
    const authTimer = setTimeout(() => fail('no llegaron las credenciales'), 120000);
    ws.on('close', () => { clearTimeout(authTimer); try { client?.end(); } catch {} });
    ws.on('message', (data, binary) => {
      if (binary) { if (stream) { sess.bytesOut += data.length; stream.write(data); } return; }
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'resize' && stream) {
        stream.setWindow(clampInt(msg.rows, 2, 500, 24), clampInt(msg.cols, 10, 1000, 80), 0, 0);
        return;
      }
      if (msg.type !== 'auth' || client) return;
      clearTimeout(authTimer);
      const username = String(msg.username || '').trim().slice(0, 64);
      if (!/^[A-Za-z0-9._@-]+$/.test(username)) return fail('usuario no válido');
      const cfg = {
        host: '127.0.0.1', port, username, readyTimeout: 20000, keepaliveInterval: 20000,
        hostVerifier: (key) => this.#checkHostKey(svc, key, ws),
        tryKeyboard: true,
      };
      if (msg.useHubKey) {
        try { cfg.privateKey = fs.readFileSync(this.config.ai.sshKeyPath); }
        catch { return fail('el hub aún no tiene su clave SSH (se crea al configurar la IA)'); }
      } else {
        cfg.password = String(msg.password ?? '');
      }
      client = new SshClient();
      client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => String(msg.password ?? ''))));
      client.on('ready', () => {
        client.shell({ term: 'xterm-256color', cols: clampInt(msg.cols, 10, 1000, 80), rows: clampInt(msg.rows, 2, 500, 24) }, (err, sh) => {
          if (err) return fail(`no se pudo abrir la terminal: ${err.message}`);
          stream = sh;
          ws.send(JSON.stringify({ type: 'ready' }));
          sh.on('data', (d) => { sess.bytesIn += d.length; if (!ws.send(d)) { sh.pause(); ws.once('drain', () => sh.resume()); } });
          sh.stderr?.on('data', (d) => ws.send(d));
          sh.on('close', () => ws.close(1000, 'sesión terminada'));
        });
      });
      client.on('error', (e) => {
        const level = e.level === 'client-authentication' ? 'usuario o contraseña incorrectos'
          : /hostkey|host key/i.test(e.message) ? e.message
          : e.code === 'ECONNREFUSED' ? 'el hub aún no abre este servicio: espere unos segundos y reintente'
          : /handshake|timed out|ECONNRESET/i.test(e.message) ? 'la máquina no respondió: revise que esté en línea y que SSH corra en ese puerto'
          : e.message;
        fail(level);
      });
      client.on('close', () => { if (!ws.closed) ws.close(1000, 'sesión terminada'); });
      client.connect(cfg);
    });
    ws.send(JSON.stringify({ type: 'auth', hubKey: fs.existsSync(this.config.ai.sshKeyPath + '.pub') }));
  }

  // RDP: guacd hace de cliente RDP contra el visitante local; el hub reenvía instrucciones completas en ambos sentidos
  async #rdp(sess, port, fail, cred, query) {
    const { ws } = sess;
    const q = new URLSearchParams(query);
    const size = { width: clampInt(q.get('width'), 320, 7680, 1280), height: clampInt(q.get('height'), 240, 4320, 720), dpi: clampInt(q.get('dpi'), 48, 400, 96) };
    const audio = q.getAll('audio').filter((a) => /^audio\/L(8|16)(;[a-z0-9=;,]*)?$/i.test(a)).slice(0, 4);
    const timezone = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(q.get('timezone') || '') ? q.get('timezone') : '';
    let closed = false;
    ws.on('close', () => { closed = true; });
    let conn;
    try {
      conn = await G.guacdConnect({
        host: this.config.guacd.host, port: this.config.guacd.port, size, audio, timezone,
        params: G.rdpParams({ host: this.config.guacd.targetHost, port, ...cred, timezone }),
      });
    } catch (e) {
      const why = e.guacd ? `${e.message}: el escritorio remoto necesita guacd junto al hub (ver README, "Escritorio remoto")` : e.message;
      return fail(why, e.status);
    }
    const { sock, decoder, parser } = conn;
    if (closed) return sock.destroy();
    // El navegador queda "abierto" con la instrucción interna (opcode vacío) que lleva el id del túnel
    ws.send(G.encode('', conn.id || crypto.randomUUID()));
    if (conn.rest) ws.send(conn.rest);
    sock.on('data', (chunk) => {
      let r;
      try { r = parser.push(decoder.write(chunk)); } catch (e) { return fail(e.message); }
      sess.bytesIn += chunk.length;
      if (!r.done.length) return;
      const text = r.done.join('');
      if (!ws.send(text)) { sock.pause(); ws.once('drain', () => sock.resume()); }
    });
    sock.on('error', () => {});
    sock.on('close', () => { if (!ws.closed) ws.close(1000, '0'); });
    const fromBrowser = new G.GuacParser({ maxBuffer: 1024 * 1024 });
    ws.on('message', (data) => {
      let r;
      try { r = fromBrowser.push(typeof data === 'string' ? data : data.toString('utf8'), { parse: true }); } catch { return fail('instrucción no válida del navegador', G.STATUS.CLIENT_BAD_REQUEST); }
      for (let i = 0; i < r.done.length; i++) {
        const [op, ...args] = r.parsed[i];
        // Instrucciones internas del túnel (ping del navegador): se responden aquí y no van a guacd
        if (op === '') { if (args[0] === 'ping') ws.send(G.encode('', 'ping', args[1] ?? '')); continue; }
        sess.bytesOut += r.done[i].length;
        if (!sock.write(r.done[i])) { ws.pause(); sock.once('drain', () => ws.resume()); }
      }
    });
    ws.on('close', () => { try { sock.end(G.encode('disconnect')); } catch {} setTimeout(() => sock.destroy(), 1000).unref?.(); });
  }

  /** Primera vez: se guarda la huella del equipo. Después debe coincidir (protege contra suplantación). */
  #checkHostKey(svc, key, ws) {
    const fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
    const all = this.store.getSetting('ssh_hostkeys', {}) || {};
    const k = `${svc.machine_id}/${svc.name}`;
    if (!all[k]) {
      all[k] = { fp, at: Math.floor(Date.now() / 1000) };
      this.store.putSetting('ssh_hostkeys', all);
      ws.send(JSON.stringify({ type: 'info', message: `Huella del equipo guardada: ${fp}` }));
      return true;
    }
    if (all[k].fp === fp) return true;
    ws.send(JSON.stringify({ type: 'error', message: `La huella SSH del equipo cambió (antes ${all[k].fp}, ahora ${fp}). Si reinstaló el sistema, un administrador debe olvidar la huella en el panel.` }));
    return false;
  }

  forgetHostKey(machineId, service) {
    const all = this.store.getSetting('ssh_hostkeys', {}) || {};
    const k = `${machineId}/${service}`;
    if (!all[k]) return false;
    delete all[k];
    this.store.putSetting('ssh_hostkeys', all);
    return true;
  }

  active() {
    return [...this.sessions].map((s) => ({ machine: s.m.id, service: s.svc.name, kind: s.kind, actor: s.actor, since: Math.floor(s.start / 1000) }));
  }
}

const clampInt = (v, min, max, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def; };
function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

module.exports = { RemoteService, remoteKind, browserKind, visitorPort, KINDS };
