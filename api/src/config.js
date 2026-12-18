'use strict';
// Configuración por variables de entorno. Ver .env.example en la raíz.

const path = require('node:path');

const env = process.env;

// Transportes de frpc hacia frps que el hub sabe generar
const CLIENT_TRANSPORTS = ['tcp', 'websocket', 'wss'];

function int(name, def) {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} debe ser un número`);
  return n;
}

function iceServers(v) {
  if (v === undefined || v === '') return [{ urls: ['stun:stun.l.google.com:19302'] }];
  let list;
  try { list = JSON.parse(v); } catch { throw new Error('WEBRTC_ICE_SERVERS debe ser JSON'); }
  if (!Array.isArray(list)) throw new Error('WEBRTC_ICE_SERVERS debe ser una lista');
  return list.map((s) => ({ urls: [].concat(s.urls || []).map(String), ...(s.username ? { username: String(s.username) } : {}), ...(s.credential ? { credential: String(s.credential) } : {}) }));
}

const config = {
  // Panel + API de administración
  host: env.HOST || '0.0.0.0',
  port: int('PORT', 8080),
  adminToken: env.ADMIN_TOKEN || '',
  // Cookie de sesión con Secure (solo HTTPS). Detrás de un proxy HTTPS se activa sola con X-Forwarded-Proto.
  cookieSecure: env.COOKIE_SECURE === '1',
  // HTTPS propio del hub (Let's Encrypt DNS-01). Si hay cert + clave, además escucha en TLS en tlsPort.
  // Esto habilita el contexto seguro del navegador (cámara/micrófono de la videoatención por el dominio).
  tls: {
    cert: (env.HUB_TLS_CERT || '').trim(),
    key: (env.HUB_TLS_KEY || '').trim(),
    port: int('HUB_TLS_PORT', 8443),
  },
  // URL con la que los equipos cliente llegan al hub (instalación con código). Vacía: la del navegador.
  hubPublicUrl: (env.HUB_PUBLIC_URL || '').trim().replace(/\/+$/, ''),

  // Endpoint que consulta frps (server plugin). Nunca debe quedar expuesto a Internet.
  pluginHost: env.PLUGIN_HOST || '127.0.0.1',
  pluginPort: int('PLUGIN_PORT', 9000),

  dbPath: env.DB_PATH || './data/hub.db',
  // Respaldos: carpeta (por defecto <carpeta de hub.db>/respaldos) y clave opcional para cifrarlos
  backupDir: env.BACKUP_DIR || path.join(path.dirname(path.resolve(env.DB_PATH || './data/hub.db')), 'respaldos'),
  backupKey: env.BACKUP_KEY || '',

  // frpc interno del hub (visitante de servicios privados, p. ej. SNMP) y puertos locales que abre
  hubFrpcPath: env.HUB_FRPC_PATH || '',
  hubFrpcAdminPort: int('HUB_FRPC_ADMIN_PORT', 7401),
  snmpPortBase: int('SNMP_PORT_BASE', 16200),
  // Sesiones remotas desde el navegador: puerto local del frpc del hub = base + id del servicio
  remotePortBase: int('REMOTE_PORT_BASE', 26000),
  // Escritorio remoto (RDP) en el navegador: guacd (Apache Guacamole) y la dirección con la que guacd llega
  // a los puertos locales del frpc del hub (127.0.0.1 si corre en el mismo equipo o en Docker con red del host;
  // host.docker.internal con Docker Desktop en Windows)
  // Pantalla por WebRTC (agente en el equipo): servidores STUN/TURN que usan navegador y agente.
  // JSON como el de RTCPeerConnection, p. ej. [{"urls":"turn:turn.ejemplo.com:3478","username":"u","credential":"c"}]
  webrtc: { iceServers: iceServers(env.WEBRTC_ICE_SERVERS) },
  // Telemetría MQTT (v2.1): broker propio. Texto plano solo en 127.0.0.1 (túnel privado stcp y el propio
  // servidor); con el certificado del hub (HUB_TLS_*) también MQTT sobre TLS hacia afuera.
  mqtt: {
    enabled: (env.MQTT_ENABLED ?? '1') !== '0',
    port: int('MQTT_PORT', 1883),
    tlsPort: int('MQTT_TLS_PORT', 8883),
    tlsHost: env.MQTT_TLS_HOST || '0.0.0.0',
    tls: (env.MQTT_TLS ?? '1') !== '0',
    // Puerto local que abre el visitante del túnel en cada equipo (127.0.0.1:<puerto>)
    tunnelPort: int('MQTT_TUNNEL_PORT', 1883),
    // Telemetría integrada del agente (iit-agente ≥ 1.2): segundos entre reportes
    agentInterval: Math.max(10, int('TELEMETRY_AGENT_SECONDS', 30)),
  },
  // Control de GPIO (v2.4): segundos entre informes de estado del agente (sensores, contadores)
  control: { seconds: Math.max(5, int('CONTROL_SECONDS', 15)) },
  // Binarios del agente que descargan los instaladores (agente/compilar.sh)
  agentDistDir: env.AGENT_DIST_DIR || path.join(__dirname, '..', '..', 'agente', 'dist'),
  guacd: {
    host: env.GUACD_HOST || '127.0.0.1',
    port: int('GUACD_PORT', 4822),
    // En Windows guacd solo corre en Docker Desktop: desde el contenedor, el equipo es host.docker.internal
    targetHost: env.GUACD_TARGET_HOST || (process.platform === 'win32' ? 'host.docker.internal' : '127.0.0.1'),
  },

  // Alertas: cada cuánto se revisa el estado y zona horaria de los mensajes
  alertCheckSeconds: int('ALERT_CHECK_SECONDS', 15),
  // Tablero (v2.8): cada cuánto se muestrea la disponibilidad de los equipos
  kpiSampleSeconds: Math.max(int('KPI_SAMPLE_SECONDS', 60), 5),
  timezone: env.TZ_ALERTS || 'America/Bogota',
  telegramApiBase: (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, ''),

  // IA (Claude API). La clave y el modelo también se pueden configurar desde el panel; la variable tiene prioridad.
  ai: {
    envApiKey: env.ANTHROPIC_API_KEY || '',
    baseUrl: (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, ''),
    model: env.AI_MODEL || '',
    // Clave SSH con la que el hub ejecuta los comandos de la lista blanca (se crea sola)
    sshKeyPath: env.AI_SSH_KEY || path.join(path.dirname(path.resolve(env.DB_PATH || './data/hub.db')), 'ia_ssh_ed25519'),
    // Dirección desde la que el hub alcanza a frps (corren en el mismo servidor)
    frpsLocalAddr: env.FRPS_LOCAL_ADDR || '127.0.0.1',
  },

  frps: {
    // Dirección con la que las máquinas llegan a frps (IP pública, dominio o IP de ZeroTier/LAN)
    publicAddr: env.FRPS_PUBLIC_ADDR || '127.0.0.1',
    bindPort: int('FRPS_BIND_PORT', 7000),
    // Cómo llegan las máquinas a FRPS_PUBLIC_ADDR: tcp (directo al puerto de control), websocket o wss.
    // wss sirve detrás de un proxy HTTPS como Cloudflare Tunnel: el proxy termina el TLS y entrega el
    // WebSocket a frps, que lo acepta en el mismo bindPort (ruta /~!frp). No hay que abrir puertos.
    clientTransport: (env.FRPS_CLIENT_TRANSPORT || 'tcp').trim().toLowerCase(),
    // Puerto al que se conectan las máquinas. Por defecto: 443 con wss, bindPort en los demás casos.
    clientPort: int('FRPS_CLIENT_PORT', (env.FRPS_CLIENT_TRANSPORT || '').trim().toLowerCase() === 'wss' ? 443 : int('FRPS_BIND_PORT', 7000)),
    // Token global de frps (auth.token). Opcional: la autenticación real es por máquina.
    authToken: env.FRP_AUTH_TOKEN || '',
    subdomainHost: env.FRPS_SUBDOMAIN_HOST || 'tuneles.local',
    vhostHttpPort: int('FRPS_VHOST_HTTP_PORT', 80),
    vhostHttpsPort: int('FRPS_VHOST_HTTPS_PORT', 443),
    // Puertos que ve el visitante, si frps queda detrás de otro proxy (p. ej. Nginx con ssl_preread en el 443)
    publicHttpPort: int('PUBLIC_HTTP_PORT', int('FRPS_VHOST_HTTP_PORT', 80)),
    publicHttpsPort: int('PUBLIC_HTTPS_PORT', int('FRPS_VHOST_HTTPS_PORT', 443)),
    tcpPortMin: int('FRPS_TCP_PORT_MIN', 20000),
    tcpPortMax: int('FRPS_TCP_PORT_MAX', 20100),
    // API del dashboard de frps (webServer) para leer el estado en vivo
    apiUrl: (env.FRPS_API_URL || 'http://127.0.0.1:7500').replace(/\/$/, ''),
    apiUser: env.FRPS_API_USER || 'admin',
    apiPassword: env.FRPS_API_PASSWORD || '',
  },
};

function validate() {
  const errors = [];
  if (config.adminToken.length < 16) errors.push('ADMIN_TOKEN es obligatorio y debe tener al menos 16 caracteres');
  if (config.frps.tcpPortMin > config.frps.tcpPortMax) errors.push('FRPS_TCP_PORT_MIN no puede ser mayor que FRPS_TCP_PORT_MAX');
  if (!CLIENT_TRANSPORTS.includes(config.frps.clientTransport)) {
    errors.push(`FRPS_CLIENT_TRANSPORT debe ser uno de: ${CLIENT_TRANSPORTS.join(', ')}`);
  }
  if (!(config.frps.clientPort >= 1 && config.frps.clientPort <= 65535)) errors.push('FRPS_CLIENT_PORT debe ser un puerto entre 1 y 65535');
  if (config.hubPublicUrl && !/^https?:\/\/[A-Za-z0-9.\-[\]:]+(\/[A-Za-z0-9._~\-/]*)?$/.test(config.hubPublicUrl)) {
    errors.push('HUB_PUBLIC_URL debe ser una URL http(s)://host[:puerto][/ruta]');
  }
  return errors;
}

module.exports = { config, validate, CLIENT_TRANSPORTS };
