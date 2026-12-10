'use strict';
// Broker MQTT 3.1.1 mínimo, sin dependencias, para la telemetría de los equipos.
//
// - Cada conexión se autentica con usuario = id de la máquina y contraseña = clave MQTT de esa máquina
//   (la valida `authenticate`, que vive en el hub). Sin usuario/clave no se entra.
// - Una máquina solo puede publicar y suscribirse dentro de `iit/<id>/…` (ACL fija). Lo demás se descarta.
// - QoS 0, 1 y 2 al publicar (se confirman); a los suscriptores se entrega con QoS 0. Sin sesiones
//   persistentes ni mensajes retenidos: el hub solo necesita recibir lecturas y, a futuro, mandar órdenes.
// - Escucha en texto plano solo en 127.0.0.1 (lo usan el túnel privado stcp y el propio servidor) y,
//   si hay certificado, en TLS hacia afuera (8883).

const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, PUBREC: 5, PUBREL: 6, PUBCOMP: 7, SUBSCRIBE: 8, SUBACK: 9, UNSUBSCRIBE: 10, UNSUBACK: 11, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };
const RC = { OK: 0, BAD_PROTOCOL: 1, BAD_CLIENT_ID: 2, UNAVAILABLE: 3, BAD_AUTH: 4, NOT_AUTHORIZED: 5 };

const DEFAULTS = { maxPacket: 256 * 1024, connectTimeoutMs: 10_000, maxConnPerUser: 10, maxMsgPerSecond: 50 };

// ---------- codificación ----------

function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128; n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

const str = (s) => { const b = Buffer.from(String(s), 'utf8'); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]); };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const packet = (type, flags, body = Buffer.alloc(0)) => Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);

/** Lee un paquete completo del búfer. Devuelve { type, flags, body, size } o null si falta. Lanza si es inválido. */
function readPacket(buf, maxPacket = DEFAULTS.maxPacket) {
  if (buf.length < 2) return null;
  let mult = 1; let len = 0; let i = 1;
  for (;;) {
    if (i >= buf.length) return null;
    if (i > 4) throw new Error('longitud de paquete inválida');
    const b = buf[i++];
    len += (b & 0x7f) * mult;
    if (!(b & 0x80)) break;
    mult *= 128;
  }
  if (len > maxPacket) throw new Error(`paquete demasiado grande (${len} bytes, máximo ${maxPacket})`);
  if (buf.length < i + len) return null;
  return { type: buf[0] >> 4, flags: buf[0] & 0x0f, body: buf.subarray(i, i + len), size: i + len };
}

class Reader {
  constructor(b) { this.b = b; this.o = 0; }
  u8() { if (this.o + 1 > this.b.length) throw new Error('paquete truncado'); return this.b[this.o++]; }
  u16() { if (this.o + 2 > this.b.length) throw new Error('paquete truncado'); const v = this.b.readUInt16BE(this.o); this.o += 2; return v; }
  bin() { const n = this.u16(); if (this.o + n > this.b.length) throw new Error('paquete truncado'); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
  str() { return this.bin().toString('utf8'); }
  rest() { const v = this.b.subarray(this.o); this.o = this.b.length; return v; }
  get done() { return this.o >= this.b.length; }
}

function parseConnect(body) {
  const r = new Reader(body);
  const name = r.str();
  const level = r.u8();
  const flags = r.u8();
  const keepalive = r.u16();
  if (flags & 0x01) throw new Error('bit reservado en CONNECT');
  const c = { name, level, keepalive, clean: !!(flags & 0x02), clientId: r.str() };
  if (flags & 0x04) c.will = { topic: r.str(), payload: Buffer.from(r.bin()), qos: (flags >> 3) & 3, retain: !!(flags & 0x20) };
  if (flags & 0x80) c.username = r.str();
  if (flags & 0x40) c.password = Buffer.from(r.bin()).toString('utf8');
  return c;
}

function parsePublish(flags, body) {
  const r = new Reader(body);
  const qos = (flags >> 1) & 3;
  if (qos === 3) throw new Error('QoS 3 no existe');
  const topic = r.str();
  const id = qos > 0 ? r.u16() : 0;
  return { topic, qos, id, retain: !!(flags & 1), dup: !!(flags & 8), payload: Buffer.from(r.rest()) };
}

function encodePublish(topic, payload, { qos = 0, retain = false, id = 0 } = {}) {
  const parts = [str(topic)];
  if (qos > 0) parts.push(u16(id));
  parts.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)));
  return packet(T.PUBLISH, (qos << 1) | (retain ? 1 : 0), Buffer.concat(parts));
}

/** ¿El topic coincide con el filtro (con + y #)? */
function topicMatches(filter, topic) {
  const f = filter.split('/'); const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** Topic de publicación válido: sin comodines, sin nulos, 1..512 caracteres. */
const validTopic = (t) => typeof t === 'string' && t.length > 0 && t.length <= 512 && !/[+#\u0000]/.test(t);
/** Filtro de suscripción válido (+ ocupa un nivel entero; # solo al final). */
function validFilter(f) {
  if (typeof f !== 'string' || !f.length || f.length > 512 || f.includes('\u0000')) return false;
  const parts = f.split('/');
  return parts.every((p, i) => (p.includes('#') ? p === '#' && i === parts.length - 1 : !p.includes('+') || p === '+'));
}

/** La ACL: todo lo de la máquina vive bajo iit/<id>/. */
const prefixOf = (machineId) => `iit/${machineId}/`;
const allowedTopic = (machineId, t) => t.startsWith(prefixOf(machineId)) && t.length > prefixOf(machineId).length;
const allowedFilter = (machineId, f) => f.startsWith(prefixOf(machineId)) || f === `iit/${machineId}/#`;

// ---------- broker ----------

class MqttBroker extends EventEmitter {
  /**
   * @param o.authenticate (username, password, info) => { user } | null  — valida la conexión
   * @param o.onPublish    (session, { topic, payload, qos, retain }) — llega una publicación permitida
   */
  constructor({ authenticate, onPublish, log = console, ...opts } = {}) {
    super();
    this.authenticate = authenticate;
    this.onPublish = onPublish || (() => {});
    this.log = log;
    this.opts = { ...DEFAULTS, ...opts };
    this.sessions = new Set();
    this.servers = [];
    this.stats = { connections: 0, rejected: 0, messages: 0, denied: 0, bytesIn: 0, startedAt: Date.now() };
    this.listeners = [];
  }

  listen({ port, host = '127.0.0.1' }) {
    return this.#serve(net.createServer((s) => this.#accept(s, 'tcp')), port, host, 'tcp');
  }

  listenTls({ port, host = '0.0.0.0', cert, key }) {
    const ctx = { cert: fs.readFileSync(cert), key: fs.readFileSync(key), minVersion: 'TLSv1.2' };
    const srv = tls.createServer(ctx, (s) => this.#accept(s, 'tls'));
    srv.on('tlsClientError', () => { this.stats.rejected++; });
    return this.#serve(srv, port, host, 'tls');
  }

  /** Recarga el certificado del listener TLS (tras renovarlo) sin cortar conexiones. */
  reloadTls(cert, key) {
    for (const l of this.listeners) if (l.kind === 'tls') l.server.setSecureContext({ cert: fs.readFileSync(cert), key: fs.readFileSync(key), minVersion: 'TLSv1.2' });
  }

  #serve(server, port, host, kind) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        server.on('error', (e) => this.log.error?.(`MQTT ${kind}: ${e.message}`));
        this.servers.push(server);
        this.listeners.push({ kind, host, port: server.address().port, server });
        resolve(server.address().port);
      });
    });
  }

  close() {
    for (const s of this.sessions) s.socket.destroy();
    for (const srv of this.servers) srv.close();
    this.servers = []; this.listeners = [];
  }

  /** Conexiones activas por usuario (máquina). */
  connected(user) {
    return [...this.sessions].filter((s) => s.user === user && s.ready).map((s) => ({ clientId: s.clientId, transport: s.transport, remote: s.remote, since: s.since, messages: s.messages, lastAt: s.lastAt }));
  }

  usersOnline() {
    const out = new Map();
    for (const s of this.sessions) if (s.ready) out.set(s.user, (out.get(s.user) || 0) + 1);
    return out;
  }

  /** Publica desde el hub hacia los suscriptores de la máquina (p. ej. órdenes). Devuelve cuántos lo recibieron. */
  publish(topic, payload) {
    let n = 0;
    for (const s of this.sessions) {
      if (!s.ready) continue;
      for (const f of s.subs) if (topicMatches(f, topic)) { s.send(encodePublish(topic, payload)); n++; break; }
    }
    return n;
  }

  #accept(socket, transport) {
    const o = this.opts;
    const s = {
      socket, transport, remote: socket.remoteAddress, buf: Buffer.alloc(0), ready: false, user: null, clientId: '',
      subs: new Set(), will: null, keepalive: 0, since: Date.now(), lastAt: Date.now(), messages: 0,
      windowStart: Date.now(), windowCount: 0, inflight2: new Set(), closedClean: false,
      send: (b) => { if (!socket.destroyed) socket.write(b); },
    };
    this.sessions.add(s);
    socket.setNoDelay(true);
    let timer = setTimeout(() => this.#drop(s, 'no envió CONNECT a tiempo'), o.connectTimeoutMs);
    timer.unref?.();
    const resetTimer = () => {
      clearTimeout(timer);
      if (s.keepalive > 0) { timer = setTimeout(() => this.#drop(s, 'sin actividad (keepalive vencido)'), s.keepalive * 1500); timer.unref?.(); }
    };

    socket.on('data', (chunk) => {
      this.stats.bytesIn += chunk.length;
      s.buf = s.buf.length ? Buffer.concat([s.buf, chunk]) : chunk;
      try {
        for (;;) {
          const p = readPacket(s.buf, o.maxPacket);
          if (!p) break;
          s.buf = s.buf.subarray(p.size);
          s.lastAt = Date.now();
          if (!s.ready && p.type !== T.CONNECT) throw new Error('el primer paquete debe ser CONNECT');
          this.#handle(s, p, resetTimer);
          if (socket.destroyed) return;
        }
      } catch (e) {
        this.#drop(s, e.message);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      this.sessions.delete(s);
      if (s.ready) {
        if (!s.closedClean && s.will) this.#deliver(s, s.will.topic, s.will.payload, { qos: 0, retain: s.will.retain, will: true });
        this.emit('disconnect', s);
      }
    });
  }

  #drop(s, reason) {
    if (s.socket.destroyed) return;
    if (!s.ready) this.stats.rejected++;
    this.emit('drop', s, reason);
    s.socket.destroy();
  }

  #handle(s, p, resetTimer) {
    switch (p.type) {
      case T.CONNECT: return this.#connect(s, p, resetTimer);
      case T.PUBLISH: {
        resetTimer();
        const m = parsePublish(p.flags, p.body);
        if (m.qos === 1) s.send(packet(T.PUBACK, 0, u16(m.id)));
        if (m.qos === 2) {
          s.send(packet(T.PUBREC, 0, u16(m.id)));
          if (s.inflight2.has(m.id)) return; // duplicado de QoS 2: ya se entregó
          s.inflight2.add(m.id);
          if (s.inflight2.size > 100) s.inflight2.delete(s.inflight2.values().next().value);
        }
        return this.#deliver(s, m.topic, m.payload, m);
      }
      case T.PUBREL: resetTimer(); { const id = new Reader(p.body).u16(); s.inflight2.delete(id); s.send(packet(T.PUBCOMP, 0, u16(id))); } return;
      case T.PUBACK: case T.PUBREC: case T.PUBCOMP: resetTimer(); return; // el hub entrega con QoS 0
      case T.SUBSCRIBE: {
        resetTimer();
        if (p.flags !== 2) throw new Error('flags inválidos en SUBSCRIBE');
        const r = new Reader(p.body); const id = r.u16(); const codes = [];
        while (!r.done) {
          const f = r.str(); r.u8();
          if (validFilter(f) && allowedFilter(s.user, f) && s.subs.size < 50) { s.subs.add(f); codes.push(0); } else { codes.push(0x80); this.stats.denied++; }
        }
        if (!codes.length) throw new Error('SUBSCRIBE sin filtros');
        return s.send(packet(T.SUBACK, 0, Buffer.concat([u16(id), Buffer.from(codes)])));
      }
      case T.UNSUBSCRIBE: {
        resetTimer();
        const r = new Reader(p.body); const id = r.u16();
        while (!r.done) s.subs.delete(r.str());
        return s.send(packet(T.UNSUBACK, 0, u16(id)));
      }
      case T.PINGREQ: resetTimer(); return s.send(packet(T.PINGRESP, 0));
      case T.DISCONNECT: s.closedClean = true; s.will = null; return s.socket.end();
      default: throw new Error(`paquete de tipo ${p.type} no admitido`);
    }
  }

  #connect(s, p, resetTimer) {
    if (s.ready) throw new Error('CONNECT repetido');
    const c = parseConnect(p.body);
    const connack = (rc) => s.send(packet(T.CONNACK, 0, Buffer.from([0, rc])));
    if (!((c.name === 'MQTT' && c.level === 4) || (c.name === 'MQIsdp' && c.level === 3))) {
      connack(RC.BAD_PROTOCOL); this.stats.rejected++;
      this.emit('reject', s, `protocolo no admitido (${c.name} nivel ${c.level}); use MQTT 3.1.1`);
      return s.socket.end();
    }
    if (c.username === undefined || c.password === undefined) {
      connack(RC.NOT_AUTHORIZED); this.stats.rejected++;
      this.emit('reject', s, 'sin usuario o contraseña');
      return s.socket.end();
    }
    const auth = this.authenticate(c.username, c.password, { transport: s.transport, remote: s.remote, clientId: c.clientId });
    if (!auth) {
      connack(RC.BAD_AUTH); this.stats.rejected++;
      this.emit('reject', s, `usuario o contraseña inválidos (${String(c.username).slice(0, 40)})`, c.username);
      return s.socket.end();
    }
    const mine = [...this.sessions].filter((x) => x.ready && x.user === auth.user);
    // Mismo clientId: la conexión nueva reemplaza a la vieja (lo pide el estándar)
    const clientId = c.clientId || `auto-${Math.random().toString(36).slice(2, 10)}`;
    for (const x of mine) if (x.clientId === clientId) { x.closedClean = true; x.socket.destroy(); }
    if (mine.filter((x) => x.clientId !== clientId).length >= this.opts.maxConnPerUser) {
      connack(RC.UNAVAILABLE); this.stats.rejected++;
      this.emit('reject', s, `demasiadas conexiones de ${auth.user}`, auth.user);
      return s.socket.end();
    }
    if (c.will && !(validTopic(c.will.topic) && allowedTopic(auth.user, c.will.topic))) c.will = null;
    Object.assign(s, { ready: true, user: auth.user, clientId, keepalive: c.keepalive, will: c.will || null, since: Date.now() });
    this.stats.connections++;
    connack(RC.OK);
    resetTimer();
    this.emit('connect', s);
  }

  #deliver(s, topic, payload, meta) {
    if (!validTopic(topic) || !allowedTopic(s.user, topic)) {
      this.stats.denied++;
      this.emit('denied', s, topic);
      return;
    }
    // Límite por conexión: protege al hub de un equipo que publique en bucle
    const nowMs = Date.now();
    if (nowMs - s.windowStart >= 1000) { s.windowStart = nowMs; s.windowCount = 0; }
    if (++s.windowCount > this.opts.maxMsgPerSecond) { this.stats.denied++; return; }
    s.messages++;
    this.stats.messages++;
    try { this.onPublish(s, { topic, payload, qos: meta.qos, retain: meta.retain, will: !!meta.will }); }
    catch (e) { this.log.error?.(`MQTT: error al procesar ${topic}: ${e.message}`); }
    // Reenvío a otros suscriptores de la misma máquina (p. ej. un tablero local)
    for (const x of this.sessions) {
      if (x === s || !x.ready || x.user !== s.user) continue;
      for (const f of x.subs) if (topicMatches(f, topic)) { x.send(encodePublish(topic, payload)); break; }
    }
  }
}

module.exports = { MqttBroker, T, RC, packet, str, u16, encodeLength, readPacket, parseConnect, parsePublish, encodePublish, topicMatches, validTopic, validFilter, allowedTopic, prefixOf };
