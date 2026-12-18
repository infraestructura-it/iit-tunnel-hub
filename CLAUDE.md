# CLAUDE.md — IIT Tunnel Hub

Guía para trabajar en este repositorio con Claude Code. Responder y documentar en **español**.

## Qué es

Panel + API para **registrar y monitorear máquinas conectadas por túneles frp** (modelo tipo Home Assistant Cloud / SniTun).
Cada equipo de cliente corre `frpc`, abre un túnel saliente hacia `frps` y queda publicado en `<servicio>-<maquina>.<dominio>`
o en un puerto TCP. El hub decide qué entra: funciona como **server plugin de frps**.

Proyecto de Infraestructura-IT (IIT), org GitHub `infraestructura-it`.

## Arquitectura

```
Navegador ─▶ frps :80/:443(SNI)/rango TCP ─┐
                    │  pregunta antes de aceptar
                    └─▶ hub :9000 (plugin, solo 127.0.0.1) ── SQLite
Técnico ───▶ hub :8080 (panel + API REST, ADMIN_TOKEN)
                    └─▶ lee estado en vivo de frps :7500 (dashboard API)
Máquina cliente: frpc ──túnel saliente──▶ frps :7000
```

- **Dos servidores HTTP en un solo proceso Node** (`api/src/server.js`): panel/API (`PORT`) y plugin de frps (`PLUGIN_PORT`).
- **frps falla cerrado**: si el hub no responde, rechaza logins. Reiniciar el hub desconecta las máquinas unos segundos.

## Stack y convenciones

- **Node.js ≥ 22.13 sin `npm install`.** SQLite con el módulo nativo `node:sqlite` (`DatabaseSync`). Única excepción: `ssh2` y sus dependencias **vendorizadas** en `api/deps/` (ver `api/deps/LEEME.md`), para la terminal SSH del navegador. No agregar paquetes sin necesidad clara.
- **Frontend vanilla** HTML/CSS/JS en `api/public/` (sin frameworks, sin build). El panel usa barra de navegación lateral (se pliega con ☰ bajo 900 px) y la lista de equipos es una tabla agrupada por Grupo › Cliente (`buildSections` y `machineRow` en `app.js`; se apila cuando no cabe). Estética oscura IIT: fondo `#080b10`, cian/verde/morado, fuentes Syne / Space Mono / DM Mono.
- Todo el texto de UI, errores de API, eventos y comentarios en **español**.
- frp **v0.71.0**, configuración en **TOML** (el formato INI está obsoleto). Fijar la versión en `frp.ps1`, `frps/Dockerfile`, `deploy/*.sh` y `test/e2e.sh` a la vez.

## Archivos

| Ruta | Qué hace |
|---|---|
| `api/src/server.js` | Rutas REST, servidor del plugin, estáticos, arranque |
| `api/src/auth.js` | Contraseñas (scrypt), TOTP (RFC 6238), sesiones/cookies y la clase `Access` (rol + clientes visibles) |
| `api/src/context.js` | `AsyncLocalStorage` con el actor de la petición: `store.event()` lo guarda en `events.actor` |
| `api/public/users.js` | Panel: mi cuenta (contraseña, 2FA con QR) y administración de usuarios, clientes y grupos |
| `api/public/vendor/qrcode.js` | qrcode-generator 1.4.4 (MIT), servido localmente para el QR del 2FA |
| `api/src/backup.js` | Respaldos: `VACUUM INTO`, sin sesiones, `quick_check`, cifrado AES-256-GCM opcional, programación diaria por zona horaria, retención |
| `api/src/respaldo.js` | CLI: `verificar`, `descifrar`, `restaurar --hub-detenido` |
| `api/src/status.js` | `/api/status` (estado, sondeo de guacd y advertencias) y `/api/health` (200/503 para monitores) |
| `api/public/zoom.js` | Barra de rango con zoom (v2.3) común a Telemetría, Datacenter y SNMP: miniatura de las series, ventana arrastrable (bordes, centro, tramo nuevo, rueda, doble clic/“Ver todo”, flechas). `IITZoom.attach(el, {from, to, series, onChange})` y `IITZoom.filter`; sin volver a consultar al hub |
| `api/public/estado.js` | Panel: modal 🩺 Estado y respaldos |
| `api/src/snmp.js` | Cliente SNMP sin dependencias: BER, GET/GETNEXT/GETBULK/walk, v2c y v3 (USM: MD5/SHA/SHA-2, AES-128, DES con legacy provider) |
| `api/src/snmp-profiles.js` | Perfiles (ups, ups-apc, network, printer, host, generic): detección, lectura, metadatos y reglas de alerta |
| `api/src/snmp-monitor.js` | Sondeo, historial (~5 min, 30 días), alertas con gracia y normalización, explorador |
| `api/src/snmp-devices.js` | Validación de equipos y vistas sin secretos |
| `api/src/hubfrpc.js` | frpc interno del hub (usuario `_hub`): visitante sudp en 127.0.0.1, publica el broker MQTT (stcp `mqtt`), recarga por API de admin |
| `api/public/snmp.js` | Panel: equipos SNMP por sede, ficha con gráficas SVG, formulario, explorador |
| `test/snmp/*.snmprec` | Equipos simulados para snmpsim (comunidad = nombre del archivo) |
| `api/src/mqtt.js` | Broker MQTT 3.1.1 sin dependencias (127.0.0.1 + TLS): códec, autenticación por equipo, ACL `iit/<id>/`, límites |
| `api/src/telemetry.js` | Telemetría: parseo de topics/JSON, métricas, historial por minuto, umbrales y alertas, puente al Datacenter, series |
| `api/public/telemetria.html`, `telemetria.js`, `telemetria.css` | Ventana Telemetría: equipos por Grupo › Cliente, tarjetas con mini gráfica, gráfica grande con banda mín–máx y umbrales, activar/rotar clave |
| `api/public/clientes/iit-telemetria.py` | Cliente de telemetría para Linux/Raspberry (instala servicio systemd, publica métricas del sistema y valores propios) |
| `agente/telemetria.go`, `telemetria_windows.go`, `telemetria_linux.go`, `telemetria_otros.go` | Telemetría del agente (v1.2): CPU, memoria, disco y uptime; bucle con el intervalo que pide el hub |
| `api/src/control.js` | Control de GPIO (v2.4): `ControlService` (tablas `gpio_pins`/`gpio_sensors` creadas por el servicio), validación (`normalizePin`, `normalizeSensor`), config al agente, estado en vivo, alertas de entradas, lecturas → Telemetría |
| `api/public/control.html`, `control.js`, `control.css` | Ventana Control: salidas (interruptor/pulsador), entradas, contadores, sensores, cabezal de 40 pines, escaneo, instalar con código |
| `agente/local.go`, `agente/local/` (index.html, local.js, local.css, con `go:embed`) | Panel local del agente (v1.4): servidor HTTP gobernado por el hub, PIN PBKDF2, sesiones, cola de acciones sin conexión |
| `agente/gpio.go`, `gpio_linux.go`, `gpio_otros.go`, `gpio_sim.go`, `sensores.go` | Control de GPIO del agente (v1.3): ioctl v2 de `/dev/gpiochip*`, I2C, 1-Wire, contadores, caché local `gpio-estado.json`, simulador `IIT_AGENTE_GPIO_TEST` |
| `api/src/kpi.js` | Tablero (v2.8): `KpiService` (muestreo de disponibilidad por minuto en `kpi_uptime`, registro de alertas en `alert_log` desde `AlertMonitor.notify`, `board()` con los KPIs por visibilidad), días locales (`localDay`, `dayStart`, `lastDays`) |
| `api/public/tablero.html`, `tablero.js`, `tablero.css` | Ventana Tablero: tarjetas KPI de la operación y modo TV (`?tv=1`) |
| `api/public/kpi-ui.js`, `kpi.css` | Piezas comunes estilo KPI (medidor, número grande con variación, barras, líneas, `widgetOf`/`rangeOf`/`metricTile` de métricas); las usan Tablero, Telemetría y la franja del panel |
| `api/src/matter.js` | Matter / Thread (v2.9): `MatterService` (tablas `matter_sites`/`matter_devices`, estado en vivo del agente, `interpret` de clusters → capacidades, `commandFor` con acciones permitidas, emparejar/quitar/Wi-Fi, alertas `matter_alert`/`matter_ok`, lecturas → Telemetría `iit/<id>/matter`) |
| `api/public/matter.html`, `matter.js`, `matter.css` | Ventana Matter: sedes, estado del controlador/Thread/Bluetooth, tarjetas de dispositivos con interruptor y nivel, agregar con código, Wi-Fi, instalar en la Raspberry |
| `api/public/clientes/iit-matter.sh` | Instalador en la Raspberry: Docker, controlador Matter (matterjs-server en 127.0.0.1:5580) y, con `--thread`, OpenThread Border Router con el dongle; forma la red y guarda el dataset |
| `agente/matter.go` | Agente 1.6: puente con el controlador Matter local (WebSocket, `start_listening`, filtro de atributos `matterAttrs`, órdenes permitidas, dataset Thread) |
| `test/mock-matter.js`, `test/matter-instalador.sh` | Controlador Matter simulado (misma API WebSocket) y prueba del instalador con docker simulado |
| `api/src/protocolos.js` | Protocolos (v2.10): `ProtocolosService` (tablas `proto_buses`/`proto_devices`/`proto_queries`), validación (`normalizeBus`, `normalizeDevice`, `normalizeQuery`), perfiles (`PROFILES`: Eastron SDM120/SDM630, XY-MD02, genérico), config al agente, lecturas → Telemetría `iit/<id>/modbus` y `iit/<id>/telnet`, alertas `proto_alert`/`proto_ok`, escritura, explorador, tickets y puente de las terminales |
| `api/public/protocolos.html`, `protocolos.js`, `protocolos.css` | Ventana Protocolos: pestañas RS485·Modbus y Telnet, buses, equipos con registros (perfiles), escribir, explorador, consultas Telnet, abrir terminales |
| `api/public/terminal.html`, `terminal.js` | Terminal Telnet / serie con xterm.js (ticket en el fragmento `#t=`), eco local, fin de línea y vista hex |
| `agente/modbus.go`, `agente/serie_linux.go`, `agente/serie_otros.go`, `agente/telnet.go`, `agente/protocolos.go` | Agente 1.7: Modbus RTU/TCP (CRC, tramas, formatos, agrupación de registros), puerto serie con termios, cliente Telnet (negociación mínima, login, patrones), sondeo, escritura, explorador y terminales |
| `test/sim-protocolos.py`, `test/term-client.js` | Simulador de campo (bus RS485 en pseudo-terminal con medidor y sensor, Modbus TCP de un PLC, Telnet de una UPS) y cliente de la terminal para las pruebas |
| `api/src/protocolos-bk.js` | Protocolos v2.11: validación de BACnet (`normalizeBacnetDevice`), KNX (`normalizeKnx`, `normalizeKnxAddress`, `normalizeGA`, `normalizeDpt`) y pasarela (`normalizeGateway`); catálogos (tipos de objeto, unidades BACnet, DPT); `importEts` (.knxproj sin contraseña con lector ZIP propio, o CSV de ETS) |
| `agente/bacnet.go`, `agente/knx.go`, `agente/pasarela.go`, `agente/protocolos_bk.go` | Agente 1.8: cliente BACnet/IP (Who-Is/I-Am, ReadProperty, WriteProperty con prioridad, SubscribeCOV), túnel KNXnet/IP (cEMI, DPT, latido), pasarela Modbus TCP → RTU, sondeo/COV/monitor en el controlador |
| `test/sim-bacnet-knx.py`, `test/modbus-tcp-client.js`, `test/knx-monitor-client.js` | Simulador BACnet/IP (controlador de UMA con COV) y KNXnet/IP (interfaz + actuadores), clientes de prueba de la pasarela y del monitor KNX |
| `api/src/plugin.js` | Lógica del server plugin (Login, NewProxy, CloseProxy, NewUserConn, NewWorkConn, Ping) |
| `api/src/machines.js` | Validación, tokens (SHA-256, comparación en tiempo constante), slugs, generación de `frpc.toml`, accesos stcp (`normalizeAccess`, `accessToml`, `rdpFile`) |
| `api/src/db.js` | Esquema SQLite (`machines`, `services`, `service_access`, `groups`, `clients`, `tm_*`, `users`, `user_clients`, `sessions`, `events`, `settings`, `ai_*`, `snmp_*`, `enrollments`, `kpi_uptime`, `alert_log`; `matter_*` y `proto_*` (incl. `proto_bacnet`, `proto_knx`, `proto_knx_addresses`) los crean `matter.js` y `protocolos.js`), migraciones y consultas |
| `api/src/alerts.js` | Monitor de estado (cada `ALERT_CHECK_SECONDS`) y envío de alertas por Telegram y webhooks; configuración en la tabla `settings` |
| `api/src/ai.js` | Agente Claude: herramientas, bucle tool_use, conversaciones, aprobaciones, diagnóstico de alertas, uso |
| `api/src/ai-scope.js` | Alcance de IA por máquina: validación, vistas sin secretos, ejecución HTTP por frps y SSH con clave del hub |
| `api/src/telegram.js` | Bot de Telegram (long polling): solo el chat de Alertas, botones aprobar/rechazar |
| `api/public/ai.js` | Panel: chat, pendientes, ajustes de IA y editor de alcance |
| `test/mock-claude.js`, `test/mock-telegram.js` | Simuladores para las pruebas (validan el formato de la API como lo haría la real) |
| `api/src/installers.js` | Instaladores autocontenidos por máquina (Linux `.sh`, Windows `.ps1`) con el toml, el token y los accesos incrustados; scripts de accesos (`ACCESS_PLATFORMS`) |
| `api/src/enroll.js` | Instalación con código de un solo uso: códigos, URL pública del hub y arranques (`irm … \| iex`, `curl … \| sudo bash`) |
| `api/src/ws.js` | WebSocket mínimo (RFC 6455) sin dependencias: handshake, tramas, ping, cierre y contrapresión |
| `api/src/remote.js` | Sesiones remotas en el navegador: tipo por servicio (`browserKind`), visitantes stcp del hub, tickets, puente VNC, cliente SSH (ssh2), RDP vía guacd, huellas TOFU, auditoría |
| `agente/main.go`, `agente/pantalla.go`, `agente/pantalla_windows.go`, `agente/pantalla_other.go`, `agente/compilar.sh` | Agente del equipo (Go + pion/webrtc 4.1.6): WS al hub con el token; canal `rfb` = puente a VNC, canal `pantalla` = captura propia. Windows: GDI + SendInput (`pantalla_windows.go`); otros: pantalla sintética para pruebas con `IIT_AGENTE_PANTALLA_TEST=1` (`pantalla_other.go`). `probar [pantalla]` hace de navegador. Compila para linux arm/arm64/amd64 y windows amd64/arm64; `dist/` no va a Git |
| `api/src/guac.js` | Protocolo de Guacamole: parser de instrucciones (largos en puntos de código), saludo con guacd y parámetros RDP |
| `guacd-local.ps1` | Windows: crea/arranca guacd en Docker Desktop (`iit-guacd`, 127.0.0.1:4822) y prueba que llega a los puertos locales |
| `test/fake-guacd.py` | guacd simulado para las pruebas (saludo, guarda los parámetros de `connect`, eco) |
| `api/public/remoto.html`, `remoto.js`, `remoto.css` | Página de sesión: noVNC (VNC), xterm.js (SSH) o guacamole-common-js (RDP), credenciales, portapapeles, pantalla completa |
| `api/public/vendor/novnc/`, `api/public/vendor/xterm/`, `api/public/vendor/guacamole/` | noVNC 1.7.0 (MPL-2.0), xterm.js 6.0.0 + addon-fit (MIT) y guacamole-common-js 1.5.0 (Apache-2.0, ESM) |
| `api/deps/` | ssh2 1.17.0 y dependencias, vendorizadas con `require` relativos (LEEME.md) |
| `test/ws-client.js` | Cliente WebSocket de prueba (VNC eco / SSH con clave del hub) |
| `api/public/enroll.js` | Panel: modal "Instalar con código" (máquina nueva por cliente o reinstalar una máquina), lista y revocación |
| `api/src/frps.js` | Cliente de la API del dashboard de frps (caché 3 s) |
| `api/src/config.js` | Variables de entorno |
| `frps/frps.toml` | Config de frps; toma valores con `{{ .Envs.X }}` |
| `iniciar-local.ps1` | Arranque local en Windows (hub + frps) |
| `frp.ps1` | Descarga `frpc.exe`/`frps.exe` a `frp/` |
| `actualizar.ps1` | Aplica un zip de actualización: detiene hub (solo puerto 8090)/frps/frpc, copia sin tocar `frp/`, `data/`, `.git`, `.env`, `frpc-*.toml`, rearranca y relanza los frpc previos |
| `deploy/install.sh` | Instalación en Linux con systemd |
| `deploy/frpc-install.sh` | Instala frpc como servicio en una máquina Linux |
| `deploy/node-red-alertas-whatsapp.json` | Flujo Node-RED: webhook de alertas → WhatsApp (CallMeBot) |
| `api/src/mailer.js` | Correo saliente (SMTP) sin dependencias: config en `settings['mail']`, cliente SMTP (net/tls, AUTH LOGIN, STARTTLS/TLS/none), `sendMail`, `connectionLinkEmail`; la clave nunca sale en la API |
| `api/src/incidents.js` | Fallas/incidencias: tipos y estados, `autoOpenOffline`/`autoResolveOffline` (los llama el monitor de alertas), vista para la API. Tabla `incidents` en `db.js`; el monitor abre una falla cuando un equipo habilitado lleva fuera > gracia y la cierra al reconectar |
| `api/src/citas.js` | Videoatención: `CitaService` (código, ventana de la cita, salas en memoria, tickets, relay de señalización WebRTC + chat). Tabla `appointments` en `db.js`. El hub solo señaliza; audio/video van punto a punto |
| `api/src/datacenter.js` | Datacenter: tipos de sensor (temperatura/humedad/monoxido/apertura/energia), umbrales→estado, `ingest()` (push por HTTP con token de máquina), vistas. Tablas `dc_sensors`/`dc_samples`/`dc_events`/`dc_cameras` en `db.js` |
| `api/public/datacenter.html`, `datacenter.js`, `datacenter.css` | Ventana especializada Datacenter: tarjetas de sensores (energía por fases), cámaras IP con instantánea (proxy del hub), gráficas SVG por rango (12h–mes), altas de sensor/cámara |
| `api/src/dc-diagram.js`, `api/public/dc-diagrama.js` | Diagrama del Datacenter (v2.6): plantilla Tier I (sala + unifilar), vínculos por sede a sensores/cámaras/métricas/GPIO, estado en vivo; tablas `dc_diagram_links`/`dc_diagram_elements` creadas por el módulo |
| `deploy/dc-push-ejemplo.py` | Ejemplo de "edge": lee sensores en sitio y hace el push a `/api/dc/ingest` (solo stdlib) |
| `api/public/cita.html`, `cita.js`, `cita.css` | Página pública de la sala: ingreso por código → WebRTC cámara a cámara + chat + envío de imagen. Cámara/micrófono requieren HTTPS o 127.0.0.1; el chat funciona en http |
| `test/cita-relay.js` | Cliente de prueba de la sala (dos participantes): verifica el relay de señalización y chat |
| `test/mock-smtp.js` | Servidor SMTP simulado para las pruebas (EHLO/AUTH/MAIL/RCPT/DATA; guarda cada correo como línea JSON) |
| `test/e2e.sh` | Prueba de punta a punta con frps/frpc reales (399 casos; desde Windows: `test/e2e-wsl.ps1`; SNMP requiere root, `snmpd` y `snmpsim-command-responder`) |

## Comandos

```bash
# Pruebas (Linux/WSL; descarga frp en .frp/ si falta)
node --test test/unidad/*.test.js
./test/e2e.sh

# Hub en desarrollo (Linux)
ADMIN_TOKEN=... node --disable-warning=ExperimentalWarning api/src/server.js
```

```powershell
# Windows local
powershell -ExecutionPolicy Bypass -File .\frp.ps1            # una vez
powershell -ExecutionPolicy Bypass -File .\iniciar-local.ps1  # hub + frps, abre http://127.0.0.1:8090
cd frp; .\frpc.exe -c .\frpc-<maquina>.toml                   # conectar una máquina
powershell -ExecutionPolicy Bypass -File .\actualizar.ps1     # aplica el iit-tunnel-hub*.zip más reciente de C:\descargas o Descargas
```

Panel local: `http://127.0.0.1:8090`. Primera vez: crear el administrador con el token `prueba-local-1234567890`; después, usuario y contraseña. Servicios http: `http://<servicio>-<maquina>.localhost:8081` (Chrome/Edge resuelven `*.localhost`).

## Reglas de seguridad (no romper)

- El hub guarda **solo el hash** del token de máquina; el token se muestra una vez (registro o rotación).
- `GET /api/machines/:id/frpc.toml` **nunca** incluye el token (pone `PEGUE_AQUI_EL_TOKEN...`).
- `POST /api/machines/:id/installer` solo genera si recibe el token vigente (403 si no). El hub no puede regenerar un instalador sin token: "Generar instalador" en la UI rota el token.
- El `.ps1` debe llevar BOM UTF-8 (Windows PowerShell 5.1 lee sin BOM como ANSI y los caracteres como ✔ rompen el parseo). `fetch().text()` quita el BOM: la UI lo vuelve a agregar.
- `NewProxy` exige que el servicio exista con el mismo tipo y subdominio/puerto; `customDomains` siempre se rechaza.
- `NewUserConn`, `NewWorkConn` y `Ping` revisan que la máquina siga habilitada: deshabilitar/eliminar corta tráfico y expulsa.
- Ante error interno el plugin **rechaza** (falla cerrado). Mantenerlo así.
- El plugin y el dashboard de frps escuchan solo en `127.0.0.1`.
- **Correo saliente (SMTP)**: la clave del SMTP es un secreto — nunca se devuelve en la API (`GET /api/mail/settings` solo da `passSet`), `pass` vacío conserva la actual y `null` la borra. Configurar el correo y enviar el link de un equipo es solo `staff`/`admin` según la ruta. El link que se envía es la URL del panel (`remoto.html?m=…&s=…`): **no** lleva ticket ni credenciales; el destinatario debe iniciar sesión.
- **Fallas (incidencias)**: `incidents` guarda el listado para gestionar y luego exportar a iit-ordenes-servicio (`order_ref`). El monitor de alertas abre una falla `equipo_fuera` cuando un equipo **habilitado** lleva fuera más de la gracia (idempotente: una abierta por equipo) y la marca `resuelta` al reconectar; las deshabilitadas o nunca vistas no abren falla. `/api/incidents` respeta la visibilidad por cliente (técnico solo ve las de sus clientes); crear/cambiar es `staff` y exige poder operar la máquina. Estados: `abierta → en_proceso → resuelta → exportada` (reabrir vuelve a `abierta`).
- **Citas (videoatención)**: `appointments` guarda la cita con un `code` (passcode re-mostrable, como un PIN de reunión), ventana `[starts_at - 10min, ends_at]` y estado calculado (`programada/en_curso/finalizada/cancelada`). El cliente entra por `POST /api/citas/join` (público, límite 10 intentos/IP/15min) solo dentro de la ventana; el agente abre la sala con `POST /api/citas/:id/sala` (staff). El WS `/api/citas/ws?t=<ticket>` (ticket de un uso, 120 s) empareja máx. 2 y **relaya** señalización/chat/imagen — el audio/video van P2P (necesitan HTTPS o 127.0.0.1; sin TURN, tras NAT puede fallar el video). Crear/ver/editar citas respeta visibilidad (admin todas; técnico las que creó). `POST /api/citas/:id/email` envía al cliente el link (`cita.html?code=…`) + código por correo (usa el módulo de correo). **Registro de llamadas** (`call_logs`): el `CitaService` abre una fila al entrar el primer participante y la cierra al vaciarse la sala (código, inicio/fin, duración, pico de participantes y quiénes entraron); `GET /api/citas/calls` lo lista (con visibilidad). La ruta `GET /api/citas/calls` va declarada **antes** de `GET /api/citas/:id`.
- **Datacenter**: sensores que ENVÍAN sus lecturas por **push** a `POST /api/dc/ingest`, autenticado con el token de la máquina (X-IIT-Machine + Bearer, como el agente) — agnóstico a RS232/Modbus/Ethernet/4G/5G. `dc_sensors` (tipos: temperatura/humedad/monoxido/apertura/energia; clave única por máquina; umbrales→`status` ok/warn/crit), `dc_samples` (historial ~35 días, podado), `dc_events` (aperturas biométricas), `dc_cameras` (RTSP + snapshot). Al entrar en crítico se alerta por el monitor (`dc_alert`/`dc_ok`). Cámaras: el proxy `GET /api/dc/cameras/:id/snapshot` trae la imagen (el hub debe alcanzar la cámara); streaming en vivo = fase 2 (gateway RTSP→WebRTC). Ventana propia `datacenter.html`. Visibilidad por cliente. Protocolo y ejemplo: `DATACENTER.md` y `deploy/dc-push-ejemplo.py`.
- **Nunca commitear**: `.env`, `frp/`, `*.exe`, `frpc-*.toml` (llevan tokens), `data/`, `*.db`. Ya están en `.gitignore`.

## SNMP: reglas (no romper)

- Transporte: la sede publica cada equipo como `sudp` llamado `snmp-<id>-r<rev>` (en su `accesos-<id>.toml`, sin clave). `NewProxy` inyecta `sk = snmp_devices.secret` y `allow_users = ['_hub']`. `rev` sube al cambiar host/puerto: la configuración vieja se rechaza y el equipo queda "pendiente".
- frpc del hub: usuario `_hub` (los ids de máquina no admiten `_`), token aleatorio por arranque, comparado en `Login`; no puede publicar proxies. Config en `<dir de hub.db>/hub-frpc.toml` (600), recarga con `GET /api/reload` del webServer local; al arrancar mata un frpc del hub huérfano (pid en `hub-frpc.pid`). `actualizar.ps1` no lo relanza.
- Visitantes del hub: uno por equipo habilitado, `bindAddr 127.0.0.1`, `bind_port` único desde `SNMP_PORT_BASE`. Cualquier cambio de equipos ⇒ `hub.sync()`.
- Estados sin culpa del equipo (`pendiente`, `sede_desconectada`, `sin_transporte`, `deshabilitado`) **no alertan**. "Sin respuesta" alerta tras 2 fallos seguidos.
- Alertas: `alert_state` por equipo `{clave: {level, text, since, notified}}`; se avisa al superar `graceSeconds` de Alertas, se re-avisa si sube de aviso a crítico y se envía `snmp_ok` al resolverse.
- Solo lectura: no hay SET. Secretos (comunidad, contraseñas v3) nunca salen en la API (`********` conserva el valor al editar) ni a la IA.
- Historial: `snmp_samples` WITHOUT ROWID `(device_id, metric, ts)`; métricas `hist` del perfil + `if.<idx>.in/out` (vigiladas o físicas arriba, máx. 24) + `supply.<idx>` + `disk.<idx>` + `c.<clave>`; poda a 30 días.
- Detección: `ups-apc` → `ups` → `printer` → `host` (hrSystemUptime, salvo sysServices solo capa 2/3) → `network` → `generic`.

## Instalación con código: reglas (no romper)

- Solo admin genera (`POST /api/enrollments`). El código (12 caracteres de `ALPHABET`, 60 bits) se muestra **una vez**; en `enrollments` solo `code_hash` (sha256 con prefijo) y `hint` (últimos 4).
- `GET /i/:code/:platform` es público y **no lleva secretos**: solo el código que la persona ya tiene. Código inválido ⇒ 200 con un arranque que solo imprime el error (curl -f e irm no muestran nada útil con 4xx).
- `POST /api/enroll` es público: canje atómico (`useEnrollment` con `used_at IS NULL AND revoked_at IS NULL AND expires_at > now`) dentro de la transacción que rota el token o crea la máquina. Devuelve el instalador normal (`PLATFORMS[..].build`).
- Generar un código **no** toca el token; el token se rota al canjear (modo máquina). Modo nuevo: `normalizeMachine({name: hostname limpio, client})`, luego crea `enrollments.services` (validados al generar con `normalizeService`) y, si hay `visitor_id`, los accesos a los stcp, todo en la misma transacción del canje (si algo falla, el código no se gasta).
- El instalador lleva los servicios que la máquina tiene **al canjear**: agregar servicios después exige reinstalar (código desde su detalle).
- `auto_services` (por defecto en códigos nuevos; los anteriores a la columna quedan en 0): al canjear se agregan `E.AUTO_SERVICES[platform]` (Linux: ssh 22 + vnc 5900; Windows: ssh 22 + rdp 3389, stcp) con `missingServices` (omite si ya hay ese nombre o un stcp en ese puerto). Vale también en modo máquina. Evento `servicios_agregados`.
- `reuse` (por defecto en máquina nueva): si hay una máquina habilitada del mismo `client_id` con `name` = hostname (sin distinguir mayúsculas), se rota su token en vez de crear `nombre-2`; si solo hay deshabilitadas ⇒ 409.
- Límite: 10 códigos inexistentes por IP en 15 min ⇒ 429 (también en el arranque). Usados, vencidos o revocados no cuentan.
- Arranque Windows: todo dentro de `& { … }` y `return` (un `exit` en `irm | iex` cierra la ventana); solo ASCII (PS 5.1 puede decodificar mal acentos); escribe el instalador con BOM en `GetTempPath()`, lo ejecuta con `powershell -ExecutionPolicy Bypass -File` y lo borra.
- Arranque Linux: exige root, canjea con curl o wget, valida que la respuesta empiece con `#!/usr/bin/env bash`, ejecuta y borra el temporal (`umask 077`).
- URL: `HUB_PUBLIC_URL` o la del request (`x-forwarded-proto/host`, saneada). El panel avisa si es loopback o http.
- `effectiveServerAddr`: si el servidor frps es 127.0.0.1 pero el hub se abrió por una dirección de red, el código y el instalador usan el host del hub (en el equipo, 127.0.0.1 sería él mismo). El panel no propone 127.0.0.1 si conoce otra dirección.

## Sesiones remotas en el navegador: reglas (no romper)

- Solo servicios **stcp** con `browserKind` (`vnc`/`ssh`/`rdp` por nombre `vnc*`/`ssh*`/`rdp*`/`escritorio*` o por puerto 5900–5999/22/3389).
- `NewProxy` de esos stcp agrega `_hub` a `allow_users`; el frpc del hub tiene un visitante `remoto-<id>` en `127.0.0.1:REMOTE_PORT_BASE+id`. Crear/borrar servicio, rotar clave, (des)habilitar o borrar máquina ⇒ `hub.sync()`. Al arrancar por primera vez con esta versión (`settings.remoto_hub_visitante`) se pide reconexión a sus dueños.
- Antes del ticket, si frps responde: máquina sin conectar o servicio sin publicar (agregado después de instalar) ⇒ 409 con el motivo (pide reinstalar con código).
- `POST /api/machines/:id/remote` (staff + `mustMachine` write) entrega un ticket de 60 s y un solo uso, en memoria. El WebSocket (`/api/remote/ws?t=`) no usa cookie: exige ticket válido y, si llega `Origin`, que su host sea el del hub.
- **noVNC vendorizado parcheado** (`vendor/novnc/core/rfb.js`, `_isSupportedSecurityType`): sin `crypto.subtle` (panel en http que no es localhost) descarta RA2ne (6) y ARD (30), que fallaban con "reading 'generateKey'"; así RealVNC con `Encryption=PreferOff` cae en VncAuth (2). Reaplicar al actualizar noVNC.
- wayvnc: sin TLS/RSA y con `enable_auth=true` no ofrece ningún método salvo que tenga `allow_broken_crypto=true` (Apple DH, tipo 30). `remoto.js` intercepta `console.error` (y re-llama `initLogging` de noVNC) para mostrar el motivo del fallo.
- VNC: el hub manda `{type:ready}` (texto) recién con el primer byte del servidor VNC; desde ahí solo binario RFB (noVNC toma el WebSocket abierto). Errores: texto `{type:error}` y cierre 1011.
- SSH: el hub manda `{type:auth, hubKey}`, recibe `{type:auth, username, password|useHubKey, cols, rows}`; luego binario = teclas/salida y `{type:resize}`. Credenciales no se guardan. Huella por `máquina/servicio` en `settings.ssh_hostkeys` (TOFU); si cambia, se rechaza.
- RDP: el hub es cliente de **guacd** (`GUACD_HOST:GUACD_PORT`) y le pide conectar a `GUACD_TARGET_HOST:<visitante>` (Windows: `host.docker.internal` por defecto). `POST …/remote` sin `credentials` ⇒ `{needCredentials:true}` (y 503 si guacd no responde); con `credentials` ⇒ ticket que las lleva en memoria. WebSocket con subprotocolo `guacamole`: el hub hace el saludo (`select rdp` → `args` → `size/audio/video/image/timezone` → `connect` con valores en el orden de `args` → `ready`), manda `0.,<id>;` para abrir el túnel del navegador, responde los `ping` internos y reenvía **solo instrucciones completas** (guacamole-common-js falla con una instrucción partida). Errores: instrucción `error` + cierre con el código de estado como motivo. Parámetros fijos: `ignore-cert`, sin `enable-drive`/`enable-printing`/`enable-sftp`; teclado `server-layout` de una lista (`LAYOUTS`).
- WebRTC pantalla propia (agente): el agente anuncia `{type:hola, os, cap}` al conectar; `agentCanScreen` = `cap` incluye `pantalla` (solo Windows, o Linux con `IIT_AGENTE_PANTALLA_TEST=1`). `POST …/remote` con `service:'@pantalla'` ⇒ `createScreenTicket` (sin stcp) ⇒ kind `pantalla`, `webrtc:true`, 409 si no hay agente con esa capacidad. `attach` con `t.screen` no busca servicio; `#agenteRtc(sess, fail, 'pantalla', '')`. El agente abre el canal `pantalla`: opcodes binarios I(init {w,h}) / T(mosaico [x,y,w,h]+JPEG) / B(bloqueado) / K(portapapeles) del equipo; m/d/u/w(ratón) k(tecla por scancode) p(pegar) r(refrescar) del navegador. Mosaicos 128px, solo los que cambian (crc), JPEG q60, ≤15 fps, contrapresión por bufferedAmount. En el navegador: `<canvas>`, teclado por `KeyboardEvent.code`→scancode (mapa `SCAN`).
- WebRTC (pantalla VNC): `/api/agent/ws` (sin Origin; cabeceras `X-IIT-Machine`, `Authorization: Bearer <token de la máquina>`, `X-IIT-Version`) ⇒ `remote.attachAgent`; uno por máquina (el nuevo reemplaza al anterior). `POST …/remote` con kind `vnc`, agente conectado y sin `transport:'tunnel'` ⇒ `webrtc:true` (sin chequeo de frps). WebSocket de la página en modo rtc: hub manda `{type:rtc, iceServers}`, la página manda `{type:offer, sdp}` (sin trickle, candidatos reunidos), el hub lo pasa al agente `{type:offer, id, sdp, target:'local_ip:local_port', ice}`, el agente responde `{type:answer|error, id}` y al cerrar `{type:estado, estado:'cerrado', bytesIn, bytesOut}`; la página cerrada ⇒ `{type:cerrar, id}` y el fin se audita con el tráfico (o a los 3 s). La página: canal `rfb` ordenado, `binaryType arraybuffer`, noVNC lo usa como socket; si no abre en 10 s ⇒ ticket nuevo con `transport:'tunnel'`.
- `ws.js` termina la conexión con el `end` del socket (el upgrade HTTP admite medio cierre: sin esto, un cliente que corta sin trama de cierre dejaba la sesión abierta).
- Agente: solo IPv4 UDP (`SetNetworkTypes`), mensajes ≤16 KB, contrapresión por `bufferedAmount`; destino validado como IP:puerto. Go sin proxy.golang.org: `go.mod` reemplaza `golang.org/x/*` por sus espejos de GitHub; compilar con `GOPROXY=direct GOSUMDB=off`.
- Auditoría: `sesion_remota` (inicio) y `sesion_remota_fin` (duración y tráfico) con el actor del ticket (`requestContext.run`).

## Respaldos y estado: reglas (no romper)

- Nombre `hub-AAAAMMDD-HHMMSSmmm-(auto|manual).db[.enc]` (UTC con milisegundos: dos seguidos no se pisan). Las rutas solo aceptan nombres que cumplan `NAME_RE` (sin rutas arbitrarias).
- El respaldo se hace con `VACUUM INTO ?` en un temporal, se borran `sessions`, se verifica y luego se renombra o cifra. Nunca copiar `hub.db` a mano con el hub corriendo (WAL).
- Programación: `lastSlot()` calcula la última hora programada en `TZ_ALERTS`; si `lastAutoAt` es anterior, toca respaldar (también al arrancar). La retención solo borra automáticos.
- Fallo ⇒ evento `respaldo_fallido` + alerta `backup_failed` (monitor.notify) + `POST /api/backups` responde 500.
- `/api/health` es público y no debe exponer datos: solo `ok`, `status`, `version` y `checks` booleanos. `/api/status` es solo admin.
- Contadores `stats` (plugin y API) viven en memoria desde el arranque.
- En pruebas, no usar `pkill -f`/`pgrep -f` con un patrón que aparezca en el propio comando: se mata la shell. Detener por puerto (`lsof -t -iTCP:<puerto>`) o `pidof`.

## Grupos (v2.0): reglas (no romper)

- Jerarquía del panel: **Grupo → Cliente → Equipos**. Tabla `groups` (`id` slug, `name` único, `color` `#RRGGBB` o vacío, `position`) y columna `clients.group_id` (migración con `ALTER TABLE`; NULL = sin grupo).
- Los grupos **solo organizan la vista**: no entran en `Access` ni en `canSee`. La visibilidad sigue siendo por cliente. `GET /api/groups` es `any`: admin ve todos con conteos; técnico/cliente solo los grupos de sus clientes visibles y sin conteos globales. Crear/editar/borrar grupos y mover clientes de grupo es solo `admin`.
- Nombre único **sin distinguir mayúsculas ni acentos** (`groupByName` normaliza en JS: `COLLATE NOCASE` de SQLite solo cubre ASCII).
- Borrar un grupo pone `group_id = NULL` en sus clientes (en transacción) y no borra clientes ni máquinas.
- Panel: `buildSections()` agrupa por grupo (orden `position`, nombre; "Sin grupo" al final) y por cliente ("Sin cliente" al final). Cada grupo es un `<tbody class="group-body">` con fila de grupo (plegable) y filas de cliente. Plegados y filtro de grupo se guardan en `localStorage` (`iit-hub-vista`, con try/catch). Con búsqueda activa no se pliega nada. Sin grupos creados, la barra de grupos se oculta y solo hay subtítulos por cliente.
- Mover una máquina de grupo = cambiarle el cliente: el detalle de la máquina (`clientSection` en `app.js`) tiene el selector **Cliente y grupo** (staff). Usa `PATCH /api/machines/:id` con `clientId` (o `client: ''` para dejarla sin cliente, solo admin; "+ Nuevo cliente…" manda `client: <nombre>` y el admin lo crea al vuelo). `resolveClient` aplica los permisos: el técnico solo elige sus clientes (ajeno ⇒ 404) y no puede dejarla sin cliente (400). El id de la máquina no cambia.
- Eventos: `grupo_creado`, `grupo_renombrado`, `grupo_eliminado`, `cliente_grupo`.
- Versión del hub: `VERSION` en `server.js` (2.x), también en `/api/summary` y `/api/health`; el panel la muestra en la barra lateral.
- Cambio de contraseña obligatorio: mientras `mustChangePassword`, `refresh()` no consulta (el servidor responde 403 a todo) y `openAccount(true)` no reinicia el formulario si ya está abierto; antes, la actualización cada 5 s borraba lo que la persona escribía.

## Telemetría MQTT (v2.1): reglas (no romper)

- Broker propio `api/src/mqtt.js` (MQTT 3.1.1/3.1, sin dependencias). Texto plano **solo en 127.0.0.1** (`MQTT_PORT`, 1883); TLS hacia afuera (`MQTT_TLS_PORT`, 8883) solo si hay `HUB_TLS_CERT`/`HUB_TLS_KEY`. MQTT 5 ⇒ CONNACK 1.
- Autenticación: usuario = id de la máquina, contraseña = clave MQTT del equipo (`tm_devices.secret_hash`, SHA-256 como el token; se muestra una vez en `POST /api/telemetry/:id/credentials`). Sin usuario/clave ⇒ rc 5. Máquina deshabilitada o telemetría desactivada ⇒ no entra. Rotar o desactivar cierra sus conexiones.
- ACL fija: publicar y suscribirse solo bajo `iit/<id>/` (`allowedTopic`); fuera de eso se confirma el QoS pero se descarta y se cuenta (evento `mqtt_topic_denegado`, deduplicado 1 h). Reenvío solo entre sesiones de la misma máquina. Límites: 10 conexiones y 50 msg/s por máquina, 256 KB por paquete, CONNECT en 10 s, keepalive × 1,5.
- Túnel: el frpc del hub publica **un único** proxy `stcp` `mqtt` (`HubFrpc` opción `proxies`). `NewProxy` de `_hub` solo acepta `_hub.mqtt` tipo stcp y fija `sk = settings.mqtt_tunnel.sk` y `allow_users = ['*']` (el broker exige la clave por equipo). Cualquier otro proxy de `_hub` se rechaza.
- `accessToml(visitor, grants, snmp, mqtt)`: el visitante `iit-mqtt` (`serverUser "_hub"`, `serverName "mqtt"`, `bindPort MQTT_TUNNEL_PORT`) va solo si la máquina tiene telemetría activa (`mqttFor` en `server.js`, en los 4 lugares que generan accesos: instalador, `accesos.toml`, scripts de accesos y canje de código).
- `telemetry.js`: `parseMessage` (JSON aplanado hasta 3 niveles con `.`; un valor por topic; la ruta forma el prefijo; los finales `datos/data/telemetria/telemetry` no cuentan; claves `KEY_RE`), máx. 64 métricas por equipo (evento `telemetria_limite`), unidad sugerida (`guessUnit`). Historial por minuto (`tm_samples` WITHOUT ROWID: avg/min/max/n) con el minuto en curso en memoria; `flush` cada 15 s; retención 31 días; series reducidas a ≤360 puntos.
- Umbrales por métrica (mismo criterio que Datacenter) ⇒ `tm_alert` al entrar en crítico y `tm_ok` al salir (por `monitor.notify`). Puente al Datacenter: misma clave con `DC.slug`, solo sensores numéricos, máx. una lectura por minuto.
- Permisos: `GET /api/telemetry*` es `any` con visibilidad por cliente (el cliente no ve métricas ocultas ni datos de conexión); activar/rotar/desactivar/editar es staff + `mustMachine` write. `/api/telemetry/status` es admin y va declarada antes de `/:id`.
- Cliente de los equipos: `api/public/clientes/iit-telemetria.py` (Python 3 sin dependencias; `instalar` crea `/etc/iit-telemetria.conf` 600 y el servicio systemd `iit-telemetria`). En Windows la reporta el agente `iit-agente` (v2.2).
- Ventana `telemetria.html` (ítem 📈 del menú, abre en pestaña nueva como Datacenter). Telemetría, Control y Datacenter llevan en la barra el botón **← Panel** (`a.volver-panel`, `href="/"`) para volver al panel principal. Las gráficas grandes (Telemetría, Datacenter, SNMP) llevan la barra de rango de `zoom.js`: el zoom filtra los puntos ya cargados (misma resolución del rango elegido; para más detalle, elegir un rango menor) y recalcula eje Y y lecturas mín/prom/máx del tramo. Cambiar de rango o de métrica la reinicia.
- **Un solo comando (v2.1.1)**: `enrollments.telemetry` (columna nueva). `POST /api/enrollments {telemetry:true}` (admin; 400 si `MQTT_ENABLED=0`). Al canjear en **Linux**, después de la transacción y **antes** de armar los accesos: `telemetry.rotateSecret(id)` (activa y deja la clave nueva) y `agentOpts.telemetry = {password, port: MQTT_TUNNEL_PORT}`; el instalador Linux define `install_telemetry` (descarga `clientes/iit-telemetria.py` del hub, espera el puerto del visitante hasta 30 s y corre `instalar` con `IIT_CLAVE`) y lo llama tras confirmar la conexión. La clave solo viaja dentro del instalador (validada con `[A-Za-z0-9_-]`). En Windows también se rota/activa (evento con "por el agente") pero la clave **no** va al instalador: la reporta el agente (ver v2.2). `--desinstalar` también quita la telemetría. La ventana: admin ⇒ "Activar telemetría"/"Instalar en el equipo" genera el código (`autoServices:false`, 30 min) y sondea hasta ver métricas nuevas; la clave manual queda en "Otros equipos".
- **Telemetría por el agente (v2.2)**: `iit-agente` ≥ 1.2 anuncia la capacidad `telemetria` en `hola` (siempre, Windows y Linux). El hub le manda `{type:config, intervalo}` al saludar y en cada `telemetry.onChange` (rotar/activar/desactivar): `TELEMETRY_AGENT_SECONDS` (30, mínimo 10) si la telemetría está activa, 0 si no. El agente responde `{type:telemetria, datos:{cpu, memoria, disco, uptime}}` (`agente/telemetria*.go`: Windows `GetSystemTimes`/`GlobalMemoryStatusEx`/`GetDiskFreeSpaceExW(%SystemDrive%)`/`GetTickCount64`; Linux `/proc` + `statfs /`). `remote.js` solo acepta lecturas de agentes con la capacidad y como mucho una cada 5 s; `server.js` las ingiere como `iit/<id>/agente` (palabra en `GROUP_WORDS`: sin prefijo) solo si el equipo tiene telemetría activa. No usa MQTT ni clave. `deviceView` agrega `os` y `agent {online, version, telemetry}`; `online` cuenta el agente. Ventana: pestañas Linux/Windows en "Instalar en el equipo" (por `os`); si el agente ya tiene la capacidad, "Activar" solo llama `POST …/credentials` sin reinstalar.

- **Voltaje de la Raspberry (v2.7)**: el cliente Python y el agente ≥ 1.5 (Linux) leen `vcgencmd` si existe (`/usr/bin`, `/opt/vc/bin` o PATH; tiempo máx. 3 s): `voltaje_nucleo` (`measure_volts core`, todas), `bajo_voltaje` / `bajo_voltaje_hist` (bits 0 y 16 de `get_throttled`: alarma del firmware por entrada < ~4,63 V, ahora y desde el arranque) y `voltaje_entrada` (`pmic_read_adc EXT5V_V`, **solo Pi 5**; se descarta fuera de 3–6 V). El agente además manda `temperatura` (la mayor zona térmica). En el hub `KNOWN` (telemetry.js) les pone nombre, unidad y umbrales al crearse (`bajo_voltaje` crítico ≥ 0,5; `bajo_voltaje_hist` aviso ≥ 0,5; `voltaje_entrada` aviso ≤ 4,9 y crítico ≤ 4,75); `guessUnit` no toma banderas `bajo_/alarma_/…` por voltios y prioriza "volt" sobre "batería". La ventana muestra las banderas como "SÍ/No" y un aviso ⚡ de alimentación en la cabecera del equipo.

## Tablero (v2.8): reglas (no romper)

- `GET /api/tablero` es `any` y respeta la visibilidad: técnico solo sus clientes; alertas sin máquina (servidor caído, respaldo) y eventos sin máquina solo para quien ve todo (`ids === null`). El **cliente** no recibe `actividad` ni `sesiones` y no ve métricas ocultas.
- Disponibilidad: `KpiService.sample()` cada `KPI_SAMPLE_SECONDS` (60; mín. 5) suma en `kpi_uptime (day, machine_id, online, total)` las máquinas **habilitadas con `last_login_at`** (las nunca vistas no bajan el porcentaje). Si frps no responde no se muestrea. Días en `TZ_ALERTS`. Poda a 90 días (también `alert_log`).
- Alertas: `AlertMonitor.notify` llama `kpi.record(alert)` **antes** de enviar (cuenta aunque no haya canal). Solo tipos de problema (`KPI.ALERT_TYPES`); las recuperaciones (`*_ok`, `machine_online`, `server_up`) no cuentan.
- Fallas: MTTR = promedio de `resolved_at - created_at` de las resueltas en los últimos 7 días contra los 7 anteriores. Actividad = eventos de `KPI.FEED_KINDS`.
- Métricas: columnas `tm_metrics.widget` (`auto|medidor|numero|grafica`, validado con `TM.WIDGETS`), `gauge_min`/`gauge_max` (mín < máx) y `featured` (destacada en el Tablero; máx. 12). Editarlas es staff + `mustMachine` write (mismo PATCH de la métrica).
- Forma automática (`IITKpi.widgetOf`): banderas `bajo_/alarma_/…` ⇒ número (SÍ/No); `%`, rango de medidor o algún umbral ⇒ medidor; `s`/uptime ⇒ número (duración); resto ⇒ gráfica.
- Íconos del Tablero con símbolos básicos (✓ ✕ ! ⇄ ⏻ ◆ ◷), sin emojis: la TV/kiosco puede ser una Raspberry sin fuente de emojis.
- La franja del panel (`loadKpiStrip` en `app.js`) consulta `/api/tablero` como mucho cada 30 s (el panel refresca cada 5 s).

## Matter / Thread (v2.9): reglas (no romper)

- **Se activa por equipo** (`matter_sites.enabled`, `PUT /api/matter/:id {enabled}`, staff + write). Apagado: el hub ignora `matter_estado`, el agente cierra la conexión con el controlador y las órdenes responden 409. Los dispositivos siguen emparejados en la Raspberry.
- En la Raspberry: **matterjs-server** (Open Home Foundation, API compatible con python-matter-server) en Docker con `LISTEN_ADDRESS=127.0.0.1` (nunca expuesto a la red) y, con `--thread`, **OpenThread Border Router** (`openthread/border-router`, RCP por USB). El instalador `clientes/iit-matter.sh` forma la red Thread si no hay, guarda el dataset en `/etc/iit-matter/thread-dataset` (600) y el resumen en `thread.json`. El router del proveedor no se toca.
- Agente ≥ 1.6 (capacidad `matter`): `matter_config {activo}` al saludar y al cambiar; con el módulo activo se conecta a `ws://127.0.0.1:5580/ws` (`IIT_MATTER_URL` en pruebas), pide `start_listening`, entrega el dataset Thread si el controlador no lo tiene (`set_thread_dataset`) y manda `matter_estado {conectado, error, servidor, thread, nodos[{id, disponible, puente, atributos}]}` al cambiar (≤ 1/s) y completo cada 30 s. `remote.js` acepta ≤ 4 por segundo y el hub ≤ 2.
- **Solo viajan los atributos de los clusters que el hub entiende** (`ATTRS` en `matter.js` = `matterAttrs` en `agente/matter.go`, mantenerlos iguales); el hub vuelve a filtrar. Nada de certificados, fabrics ni ACL de los nodos.
- **Órdenes permitidas, nunca comandos libres**: la API acepta `{endpoint, action: on|off|toggle|nivel, value}` sobre una capacidad que el dispositivo anunció; `commandFor` la traduce a `OnOff On/Off/Toggle` o `LevelControl MoveToLevelWithOnOff`. El agente además rechaza cualquier otro cluster/comando. Cerraduras, termostatos y sensores: solo lectura.
- Permisos: accionar = cualquier rol que vea la máquina (como GPIO, evento `matter_accion` con el actor); activar, emparejar (`/commission`, código QR `MT:` o manual de 11/21 dígitos, hasta 150 s), Wi-Fi, renombrar y quitar = staff + `mustMachine` write. El cliente solo ve sedes con Matter activo y sin datos técnicos (serie, firmware, motivo de error).
- Wi-Fi para Matter (`POST …/wifi`): se entrega al controlador de la Raspberry; **el hub no guarda la clave** (el evento solo lleva el SSID).
- Lecturas → Telemetría `iit/<id>/matter`: `matter.n<nodo>.<campo>` (campo con `_<endpoint>` si se repite); etiquetas "Nombre · Campo" y unidad las pone `#labels` (al renombrar se recalculan). Como mucho una ingesta cada 5 s por sede. Máx. 100 dispositivos por sede.
- Disponibilidad: un nodo sin responder > 120 s ⇒ `matter_alert` (evento `matter_sin_respuesta`); al volver ⇒ `matter_ok`. Cuenta en el Tablero (`KPI.ALERT_TYPES`).

## Protocolos (v2.10): reglas (no romper)

- Lo hace el agente **iit-agente ≥ 1.7** (capacidad `protocolos`): `proto_config {buses, equipos, consultas}` al saludar y en cada cambio (`protocolos.push`). El agente sondea cada equipo a su intervalo y manda `proto_lecturas {tipo: modbus|telnet, id, datos, error, aviso}` y `proto_estado {puertos, buses, terminales}` (al aplicar, a los 4 s y cada 30 s). `remote.js`: ≤ 30 lecturas/estados por segundo y ≤ 300 `proto_term_rx` por segundo por agente.
- **Puertos serie**: solo rutas de `PORT_RE` (`/dev/ttyUSB*`, `ttyACM*`, `ttyAMA*`, `ttyS*`, `serial0/1`, `/dev/serial/by-id|by-path/…`); el agente las vuelve a validar (`rutaSerieValida`) y solo acepta `/dev/pts/*` con `IIT_AGENTE_SERIE_TEST=1` (pruebas). termios en modo crudo; lecturas con plazos del runtime. Un bus = un puerto (no se repite). Borrar un bus en uso ⇒ 409.
- **Solo red local**: Modbus TCP, consultas y terminales Telnet solo hacia IP privadas, enlace local, CGNAT/ZeroTier o loopback. El hub rechaza IPv4 públicas al guardar (`validHost`) y el agente verifica **todas** las direcciones al resolver (`hostLocal`).
- **Escribir** solo registros marcados `escribible` (bobinas fn 1 → fn 5; holding fn 3 → fn 6 o 16 con escala/offset inversos). Staff + `mustMachine` write, evento `protocolo_escritura` con el actor. El agente solo escribe registros que estén en su configuración. Leer: cualquier rol que vea la máquina (cliente sin direcciones, formatos, host ni expresiones).
- **Consultas Telnet**: comandos (1–10, sin caracteres de control) y patrones con **un grupo** de captura; sin referencias ni lookaround (el agente usa RE2). La clave se guarda en `proto_queries.secret` y **solo viaja al agente**; la API da `claveSet` (vacía conserva, `null` la quita).
- **Terminales** (`POST …/terminal {tipo: telnet, host, puerto} | {tipo: serie, bus}`, staff + write): ticket de un uso de 60 s; la página `terminal.html` lo lleva en el fragmento. WS `/api/protocolos/ws?t=` (mismo control de Origin que las sesiones remotas): el hub pide `proto_term_abrir` al agente, puentea binario ↔ `proto_term_tx`/`proto_term_rx` (base64) y cierra con `proto_term_cerrar`/`proto_term_fin`. Máx. 3 por agente, 15 min sin actividad ⇒ se cierra. La terminal serie **pausa el sondeo de ese bus** y lo devuelve al cerrar. Auditoría `terminal_protocolo` / `terminal_protocolo_fin` (duración y bytes).
- Lecturas → Telemetría: `modbus.<equipo>.<clave>` y `telnet.<consulta>.<clave>`, etiqueta "Nombre · Registro" y unidad. Equipo con error > 120 s ⇒ `proto_alert` (evento `protocolo_sin_respuesta`); al volver ⇒ `proto_ok`. Límites: 4 buses, 32 equipos (32 registros c/u) y 16 consultas por Raspberry; comparten el límite de 64 métricas por equipo de Telemetría.

## BACnet, KNX y pasarela Modbus (v2.11): reglas (no romper)

- Lo hace el agente **iit-agente ≥ 1.8** (misma capacidad `protocolos`; el hub mira la versión con `agentCanBK`). Viaja en el mismo `proto_config` (`bacnet`, `knx`, `buses[].pasarela`). Peticiones con id: `proto_bacnet_descubrir`, `proto_bacnet_objetos`, `proto_bacnet_escribir`, `proto_knx_escribir`, `proto_knx_leer`; sin id: `proto_knx_monitor {activo}` (hub→agente) y `proto_knx_tg` (agente→hub, ≤ 50/s en el agente y ≤ 60/s en `remote.js`).
- **Solo red local** como el resto de Protocolos: equipos BACnet, interfaz KNX y destino de Who-Is pasan por `host`/`hostLocal`; la única difusión admitida es `255.255.255.255`. I-Am desde fuera de la red local se ignoran.
- **BACnet**: socket UDP en 47808 (si está ocupado, puerto libre: entonces no llegan los I-Am por difusión; `IIT_AGENTE_BACNET_PUERTO` solo en pruebas). Sin segmentación (Object_List se lee elemento por elemento, máx. 200 objetos). Escribir solo objetos `escribible` de tipo salida/valor (`ao av bo bv mso msv`) con **prioridad 8–16** (1–7 quedan para seguridad y control crítico; lo validan hub y agente); `valor: null` = liberar esa prioridad. Evento `bacnet_escritura`. COV sin confirmación, vida 300 s renovada cada 240 s, cancelada al reconfigurar; las notificaciones llegan como lecturas `parcial` con `cov:true` (el hub las mezcla con la última lectura). Límites: 16 equipos × 32 objetos.
- **KNX**: un túnel por Raspberry (HPAI 0.0.0.0:0, modo NAT), reconexión con espera hasta 60 s; se alerta (`proto_alert`, "Interfaz KNX") si sigue caído > 120 s. Direcciones en formato de 3 niveles (`1/2/3`), DPT de la lista `KNX_DPTS` (ETS `DPST-x-y` se normaliza; subtipo desconocido de un tipo conocido usa el formato del tipo). El agente manda los valores de **todas** las direcciones configuradas (lecturas `knx`/`bus` parciales); a Telemetría (`knx.<clave>`) solo las marcadas (máx. 64). Escribir solo direcciones `escribible` (evento `knx_escritura`); leer = GroupValueRead con espera de 3 s. Máx. 1000 direcciones; lecturas periódicas ≥ 30 s y máx. 10 por vuelta.
- **Importar ETS** (`POST …/knx/importar {nombre, b64}`, ≤ 20 MB): solo devuelve la lista, no guarda. `.knxproj` sin contraseña (busca `P-xxxx/0.xml` o `P-xxxx.zip` interno; cifrado ⇒ 422 pidiendo el CSV); inflado con `maxOutputLength` 64 MB. Se guarda con `PUT …/knx/direcciones {direcciones, reemplazar, importado}`.
- **Monitor de bus**: ticket de `POST …/terminal {tipo:'knx_monitor'}` (staff + write) y el mismo WS `/api/protocolos/ws`; el agente solo transmite mientras haya al menos un monitor (máx. 3 por equipo). Eventos `monitor_knx` / `monitor_knx_fin`. El hub valida cada campo del telegrama antes de reenviarlo.
- **Pasarela Modbus TCP → RTU** (por bus): por defecto **127.0.0.1 y solo lectura** (funciones 5/6/15/16 ⇒ excepción 01); acceso `red` exige lista de IP/redes privadas permitidas (máx. 16; el agente rechaza otras al aceptar). Puerto 1024–65535 único entre buses. Unidad 0 (difusión) ⇒ excepción 0A; sin respuesta ⇒ 0B. Comparte el puerto serie con el sondeo (mutex del `rtu`); se reinicia solo si cambió su configuración o el bus. Máx. 4 conexiones, 5 min sin actividad. `aplicar` ya no reabre un bus cuya configuración eléctrica no cambió.
- Perfiles Modbus nuevos: PZEM-016/004T v3, Schneider iEM3x55, Delta VFD (consigna escribible) y Siemens LOGO! 8 (`transporte: 'tcp'`); los de Schneider y Delta llevan "verifique con el manual".

## Control de GPIO (v2.4): reglas (no romper)

- Lo hace el agente **iit-agente ≥ 1.3** (capacidad `gpio`: Linux con un chip `pinctrl-bcm2*`/`pinctrl-rp1` o ≥ 28 líneas, o el simulador `IIT_AGENTE_GPIO_TEST="17>27,18>22"` = salida→entrada cableadas, I2C simulado con SHT31 0x44, BME280 0x76 (calibración del ejemplo de Bosch), BH1750 0x23 y un DS18B20). Sin GPIO el agente no anuncia la capacidad.
- Agente: una petición de línea por pin (ioctl v2, `GPIO_V2_GET_LINE`), entradas con flancos y `debounce`, contador = flancos de subida. Estructuras con **aserciones de compilación** de tamaño/offset (592/272/48…): si en una arquitectura no coinciden con el kernel (ARM 32 bits alinea `uint64` a 4), no compila. sysfs `/sys/class/gpio` **no** se usa.
- Protocolo por el WS del agente: hub→agente `gpio_config {gpio:{pines, sensores, intervalo}}` al saludar (`remote.onAgentHello`) y tras cada cambio; `gpio_set {id,pin,valor}`, `gpio_pulso {id,pin,ms 20–10000}`, `gpio_escanear {id}` (petición con respuesta: `remote.agentRequest`). Agente→hub `gpio_estado {gpio:{chip,pines:{"17":{v,n,t}},errores,sensores,sensErr}}` cada `CONTROL_SECONDS` y `gpio_evento {pin,valor}` al cambiar una entrada; `gpio_ok`/`gpio_error`/`gpio_escaneo` con el id. `remote.js` limita a 20 mensajes/s por agente y solo acepta si el agente anunció `gpio`.
- Reconfigurar **no toca** una salida cuya configuración eléctrica (modo, pull, activo en bajo, antirrebote) no cambió; cambiar el modo la reabre con su estado inicial.
- Caché local del agente `gpio-estado.json` (600, junto a `agente.json`): config + valores de salidas + contadores, con el `boot_id` del kernel. Al arrancar: mismo boot ⇒ recupera valores; otro boot ⇒ estado inicial. Se aplica antes de conectar al hub.
- Hub: `gpio_pins` (PK máquina+pin, BCM 2–27, máx. 26) y `gpio_sensors` (id = slug estable del nombre; renombrar no cambia la clave). Estado en vivo en memoria (`control.live`), último valor/cuenta en la tabla. "Poner en cero" = `count_base` en el hub (el agente no se toca).
- Lecturas → Telemetría como `iit/<id>/control`: `control.gpio<N>` (0/1), `control.gpio<N>.total` y `.tasa` (contadores, por unidad), `control.<sensor>.<campo>`; las etiquetas/unidades se ponen solas. Comparte el límite de 64 métricas por equipo.
- Alertas de entradas (`alert`: no | cambio | en_1 | en_0) solo en transiciones (la primera lectura no avisa): `gpio_alerta` / `gpio_ok` por `monitor.notify` y evento `gpio_entrada`.
- Permisos: configurar pines/sensores, escanear y poner contadores en cero = staff + `mustMachine` write. **Accionar** (`…/set`, `…/pulse`) = cualquier rol que vea la máquina (también cliente), evento `gpio_salida` con el actor. La vista del cliente no lleva chip, direcciones ni datos eléctricos.
- Instalación: `enrollments.control` ⇒ el instalador Linux deja el agente aunque no haya VNC; también si la máquina ya tiene pines o sensores (`hasControl`). El servicio systemd del agente corre como root (acceso a `/dev/gpiochip*` e `/dev/i2c-*`).

## Panel local del agente (v2.5): reglas (no romper)

- El agente **iit-agente ≥ 1.4** sirve en la Raspberry la vista de Control (`agente/local/`, embebida con `go:embed`) para una pantalla de tablero o la LAN, **aunque no haya internet**. Todo lo decide el hub: bloque `local` de `gpio_config` = `{activo, puerto 1024–65535, acceso: equipo (127.0.0.1) | red (0.0.0.0), modo: control | lectura, sal, hash, iter}`. Apagado ⇒ `{activo:false}` y el agente cierra el puerto.
- PIN de 4–12 dígitos: el hub guarda **solo** PBKDF2-SHA256 (sal de 16 bytes, 60 000 iteraciones, 32 bytes) en `gpio_panels` y manda sal+hash al agente; el PIN nunca viaja ni se devuelve en la API (`panelView` solo da `pinSet`). `pin: ''`/ausente conserva, `null` lo quita. **Acceso `red` exige PIN** (400 en el hub y el agente se niega a abrir el puerto sin hash). Sin PIN solo con acceso `equipo` (kiosco).
- Agente: sesión con cookie `iit_local` (HttpOnly, SameSite=Strict, 12 h, en memoria solo el SHA-256; máx. 50), 5 PIN errados por IP o 30 en total en 15 min ⇒ 429, cambiar el PIN cierra las sesiones. Todo POST exige `X-Requested-With: iit-local` y, si llega `Origin`, que sea el mismo host. Cabeceras CSP (`default-src 'self'`, `frame-ancestors 'none'`), nosniff, sin rutas fuera de `/`, `/local.js`, `/local.css`, `/api/*`; cuerpo ≤ 4 KB; timeouts del servidor.
- El panel local solo **acciona salidas** (set/pulso) en modo `control`; no configura pines ni sensores. Los nombres, textos, tipos, `pulsoMs`, `confirmar`, factor/unidad/`base` de contadores y el nombre del equipo llegan en `gpio_config` (campos de presentación: no reabren la línea).
- Cada acción local ⇒ `gpio_local {pin, accion, valor, ip, ts}` al hub (evento `gpio_local`, con la hora real si llegó tarde). Sin conexión se encola (máx. 200, también en `gpio-estado.json`) y se envía al reconectar. El estado del panel (`activo`, `error`, `ips` en acceso red, `sesiones`) va en `gpio_estado.local`.
- Configurar el panel = staff + `mustMachine` write (`PUT /api/control/:id/local`, evento `panel_local`). Renombrar sensores y poner contadores en cero también re-envían `gpio_config`.

## Diagrama del Datacenter (v2.6): reglas (no romper)

- Pestaña **Diagrama** (por defecto) de `datacenter.html`: plano de la sala (aire acondicionado, racks con PDU, pasillos frío/caliente, sensores de temperatura, contraincendio, cámaras, control de acceso) y unifilar Tier I (acometida → tablero de entrada → UPS → tablero de salida → PDU, con **bypass de mantenimiento** entre los tableros). Plantilla fija `ELEMENTS` (16 equipos; ids estables). SVG propio, sin emojis ni librerías.
- Por sede (máquina) y elemento: nombre propio (≤ 60, sin `< >`), `hidden` (equipo que no existe en la sede: ocultar `pdu_n` quita el rack y la rama del unifilar) y hasta **4 fuentes** `{type: dc | cam | tm | gpio, machineId, ref}`. Al guardar se valida que la fuente exista **en esa máquina** y que el usuario vea la máquina (404 si no).
- Estado del elemento = peor de sus fuentes: `crit > warn > sin_datos > ok > info` (`none` = sin vincular). dc: `status` del sensor (lectura > 15 min o deshabilitado ⇒ `sin_datos`); cam: `info`; tm: `status` de la métrica (vieja ⇒ `sin_datos`); gpio: `crit` si es entrada con alerta `en_1`/`en_0` en estado de alarma, `sin_datos` sin agente en vivo.
- API (staff, como el resto del Datacenter): `GET /api/dc/diagram/:id` (vista; oculta fuentes de máquinas no visibles), `GET …/sources` (fuentes de la sede y de las máquinas visibles del mismo cliente; write), `PUT …/elements/:el` (write; evento `diagrama_dc`). La ventana refresca cada 10 s sin pisar un formulario abierto.

## Usuarios y permisos: reglas (no romper)

- Cada ruta declara su permiso en `route(método, ruta, handler, perm)`: `public`, `session` (permitida con cambio de contraseña pendiente), `any`, `staff` (por defecto) o `admin`. Los handlers reciben `ctx` (`Access`).
- Máquinas: siempre `mustMachine(id, ctx, { write })`: **404** si no la ve (no revelar que existe), 403 si la ve pero no puede operarla. Listas: `visibleMachines(ctx)`; eventos con `visible`.
- Visibilidad: admin y token de API → todo (`clientIds = null`); técnico → `user_clients`; cliente → su `client_id`. Máquinas sin cliente: solo admin.
- Rol cliente: vistas con `clientMachineView` (sin `ai`, accesos ni datos internos) y resumen sin `ai`/`alerts`.
- Sesión: cookie `iit_sesion` (`HttpOnly`, `SameSite=Strict`, `Secure` con `COOKIE_SECURE=1` o `X-Forwarded-Proto: https`); en la base solo el SHA-256 del token. Con cookie, todo método ≠ GET exige `X-Requested-With: iit-panel`.
- Login: mensaje genérico para usuario/contraseña; `verifyPassword` contra hash de relleno si el usuario no existe. 5 fallos → `locked_until` 15 min; 20 fallos por IP en 15 min → 429. TOTP con ±1 intervalo y `totp_last_step` contra reuso.
- Siempre debe quedar un admin habilitado; nadie se deshabilita, elimina ni quita el rol admin a sí mismo. Cambios de rol, deshabilitar o restablecer contraseña borran sus sesiones.
- IA: `ai.allowFor(conv)` filtra herramientas en `panel:general:u:<id>`; aprobar exige poder operar la máquina y la respuesta solo incluye la conversación si `convVisible`.
- Auditoría: no pasar el usuario a mano; `requestContext.run({ actor })` lo pone el servidor y `store.event` lo lee.

## Servicios privados (stcp): reglas (no romper)

- `stcp` no tiene `remote_port` ni `subdomain`; `services.secret` guarda la clave (la genera el hub). El `frpc.toml` del **dueño no lleva la clave**.
- `NewProxy` de un stcp responde `{reject:false, unchange:false, content:{...c, sk, allow_users}}`: la clave y los visitantes los fija el hub. Sin visitantes se usa `['!nadie']` (con lista vacía frps deja entrar al propio dueño).
- Visitantes = máquinas registradas (`service_access`: servicio, visitante, `bind_port` único por visitante). No hay op de plugin para visitantes: la seguridad es login del visitante + `allowUsers` + clave.
- Cambiar accesos, rotar clave, borrar un stcp o borrar una máquina visitante ⇒ `plugin.requestReload(dueño)`: se rechaza **un** Ping, frpc cierra la sesión y reconecta (~15 s) y frps vuelve a preguntar `NewProxy`. El Login limpia la marca.
- Todo `frpc.toml` lleva `includes = ['<dir>/accesos-<id>.toml']`. frp resuelve rutas relativas contra el **directorio de trabajo** (no el del toml) y falla si la **carpeta** no existe, pero ignora un archivo inexistente: por eso es un archivo en la misma carpeta y no una subcarpeta. Instaladores: `/etc/iit-frpc/` y `__IIT_DIR__\`.
- El archivo de accesos y los scripts `accesos-<id>.{sh,ps1}` llevan claves pero **no** el token de la máquina. `.ps1` con BOM.
- La IA también usa SSH privado: un servicio stcp de SSH entra al alcance (`ai-scope.js` `privSsh`) y `ai.js` conecta por el visitante `_hub` en `127.0.0.1:visitorPort` (`remote.js`).

## IA: reglas (no romper)

- La IA solo usa ids de consultas/comandos del alcance; **nunca** URLs ni comandos libres. Parámetros validados con `PARAM_VALUE_RE`.
- Modo `action` ⇒ se crea `ai_actions` en `pendiente` y **no** se ejecuta; solo `approve()` ejecuta (transición atómica `pendiente → ejecutando`). Todo método ≠ GET es `action`.
- Cabeceras de consultas HTTP = secretos: no van en `scopeForAI`, ni en resúmenes, ni al panel (`********`). Hay prueba que verifica que no llegan a Claude.
- Conversación por máquina: herramientas restringidas a esa máquina. Diagnóstico de alertas: solo herramientas del hub.
- Alternancia de roles: usar `pushUserText` para agregar texto de usuario (une con el último si también es del usuario).
- API: `POST {ANTHROPIC_BASE_URL}/v1/messages`, cabeceras `x-api-key` y `anthropic-version: 2023-06-01`; modelo por defecto `claude-sonnet-5-5` (configurable). Sin clave real en desarrollo: las pruebas usan `test/mock-claude.js`.
- El hub alcanza los servicios de las máquinas a través de frps en `FRPS_LOCAL_ADDR` (vhost http con cabecera Host, o puerto remoto tcp). Servicios `https` no se admiten en el alcance.

## Alertas: reglas (no romper)

- Estado persistido por máquina: `state` (unknown/online/offline), `state_since`, `offline_alerted` (0 pendiente · 1 avisada · 2 sin aviso).
- Solo se avisa de máquinas que estuvieron **en línea** y siguen caídas tras `graceSeconds`. Nunca vistas, deshabilitadas o con `alerts = 0` → 2, sin aviso.
- La recuperación se envía solo si se avisó la caída (`offline_alerted = 1`).
- Si frps no responde, se alerta `server_down` y **no** se tocan los estados de las máquinas.
- La gracia evita falsas alarmas al reiniciar el hub (fail-closed desconecta a todos unos segundos).
- Telegram no se pudo probar en el entorno de desarrollo (salida bloqueada); webhooks sí, en `test/e2e.sh`.

## frp v0.71: detalles verificados

- Plugin: `POST /frp/handler?op=<Op>`; respuesta `{reject, reject_reason}` o `{reject:false, unchange:true}`.
- frps antepone el usuario al nombre del proxy: `"<maquina>.<servicio>"`.
- El tipo `http` **no** pasa por `NewUserConn`; por eso se intercepta también `NewWorkConn`.
- Dashboard API usada: `/api/serverinfo`, `/api/clients` (incluye `online`), `/api/proxy/{http,https,tcp,stcp}`. No hay endpoint para expulsar un cliente: se hace rechazando `Ping`.
- `transport.heartbeatTimeout` debe ser > 0 en frps para que el rechazo de `Ping` expulse.
- `https` con `tlsMode: "local"` usa el plugin `https2http` de frpc: el TLS termina en la máquina, frps solo enruta por SNI.
- frpc 0.71 escribe `login to server success` (sin "the"); los instaladores buscan esa frase.
- Ping rechazado: frps responde `Pong{Error}` y frpc cierra la sesión al recibirlo (`handlePong` → `closeSession`), luego reconecta con backoff rápido.
- Visitante stcp: `NewVisitorConn` lleva el RunID de su sesión; frps toma el usuario de esa sesión y lo compara con `allowUsers` del proxy. Nombre destino = `serverUser.serverName`.
- `sudp` funciona igual que `stcp` (allowUsers + clave); el dashboard lo lista en `/api/proxy/sudp`. frpc admite `includes` con `[[proxies]]` además de `[[visitors]]`.
- frpc admin API (webServer): `GET /api/reload` recarga proxies y visitantes sin cortar la sesión.
- Plugin con contenido modificado: `NewProxy` acepta `unchange:false` + `content` y frps registra el proxy con ese contenido.
- Error `token in login doesn't match token from configuration` = no coincide el **token global** (`auth.token`) entre frps y frpc; no tiene que ver con el token de máquina (ese error sería "token inválido" desde el hub).

## Problemas conocidos en Windows (equipos de desarrollo)

- **PowerShell: `$env:X = ""` BORRA la variable** en vez de dejarla vacía. Por eso `iniciar-local.ps1` usa `FRP_AUTH_TOKEN = "iit-local-frp"`, y los `frpc.toml` locales deben llevar `auth.token = "iit-local-frp"`.
- **Windows Defender marca frp como HackTool** y borra `frps.exe`/`frpc.exe`. Sin admin no se puede agregar exclusión; alternativa: binarios Linux de frp dentro de WSL.
- **WSL 2 sin `networkingMode=mirrored`**: Windows llega a `localhost` de WSL, pero WSL **no** llega al `localhost` de Windows. Si frps corre en WSL y el hub en Windows, hace falta modo espejo (Windows 11 22H2+).
- **Puertos ocupados en el PC de oficina**: 8080 (iit-monitor-ups, node) y 9000 (puente RUNT 2.0, no detener). Por eso el entorno local usa 8090 (panel) y 9100 (plugin).
- **El proyecto vive en OneDrive** y se usa desde dos perfiles (`Infraestructura02` y `User01`). `data/hub.db` se sincroniza: **no correr el hub en ambos PC a la vez**. Opción: `DB_PATH` en `%LOCALAPPDATA%`.
- `*.sh`, `*.service` y `*.toml` deben quedar con LF (`.gitattributes`); con CRLF fallan en Linux.

## HTTPS propio del hub

- El hub escucha en TLS si se definen `HUB_TLS_CERT` y `HUB_TLS_KEY` (archivos PEM: cadena completa + clave), en `HUB_TLS_PORT` (8443 por defecto), **además** del http normal. Mismo panel/API/WS (la sala de citas por `wss://`). `secureCookie` también marca la cookie `Secure` cuando la conexión es TLS (`req.socket.encrypted`).
- Esto habilita el **contexto seguro del navegador** (cámara/micrófono de la videoatención, y `getDisplayMedia`) por el dominio, no solo en 127.0.0.1.
- Certificado con **Let's Encrypt DNS-01 + Cloudflare** (el hub no tiene IP pública): ver `HTTPS-LETSENCRYPT.md`. Pon `HUB_PUBLIC_URL=https://hubups.infraestructura-it.com:8443` para que los links (citas, instalación) salgan en https. Node cachea el cert al arrancar: tras renovar, relanzar el hub.

## Producción (pendiente)

- Destino: VPS o VM Linux propia. `docker compose up -d --build` (red del host) o `deploy/install.sh`.
- DNS en Cloudflare **solo DNS (nube gris)**: `tuneles.<dominio>` y `*.clientes.<dominio>`.
- Si Nginx ya usa el 443: `stream` + `ssl_preread` hacia frps (ver README).
- La imagen del hub se construyó y validó en Docker Desktop (sirve `/descargas/` desde `agente/dist` montado solo lectura vía `AGENT_DIST_DIR`); `frps` y `docker compose up` (red del host, solo Linux) quedan por validar en el primer despliegue.

## Pendientes / ideas

- Permisos finos por máquina o roles personalizados; usuarios de Telegram (hoy el chat configurado actúa como admin).
- Portal de cliente con alertas propias (Telegram/webhook por cliente).
- Probar la IA con una clave real (en desarrollo solo se probó con el simulador) y SSH desde Windows.
- Probar stcp con RDP real entre dos Windows (en desarrollo: SSH simulado e instalador Linux real del visitante, sin systemd).
- RDP en el navegador: probado con xrdp + guacd 1.3 (Ubuntu) por el túnel real; falta probar contra Windows real y guacd en Docker Desktop (`host.docker.internal` hacia puertos solo 127.0.0.1). Pendiente: subir/bajar archivos. guacd ya se sondea en `/api/status` (`rdp`) y avisa si hay servicios RDP sin guacd.
- WebRTC pantalla Windows (captura propia): GDI + SendInput + cursor dibujado. Modo **supervisor** (`-supervisor`, `supervisor_windows.go`): la tarea "IIT agente" corre como SYSTEM AtStartup y lanza el trabajador (CreateProcessAsUser con token SYSTEM + TokenSessionId) en la **sesión de consola activa**, con privilegio para capturar esa sesión e inyectar en cualquier ventana (incluidas elevadas). Instalador: admin ⇒ supervisor SYSTEM (además excluye el agente de Windows Defender: carpeta + proceso `iit-agente.exe` + `Remove-MpThreat`, porque la captura/inyección se marca como HackTool); sin admin ⇒ trabajador por-usuario (limitado). **Seguimiento de escritorio en vivo hecho** (`ensureDesktop` se reengancha al escritorio de entrada en cada captura: muestra la pantalla de login como SYSTEM y sigue el cambio a la sesión del usuario). Pendiente: video H.264, varios monitores, archivos. TURN propio: servicio opcional `turn` (coturn) en `docker-compose.yml`, perfil `turn`, con `TURN_*` en `.env` y `WEBRTC_ICE_SERVERS` en el hub; falta probarlo con un NAT estricto real.
- SNMP: traps (hoy solo sondeo), AES-192/256, SET con aprobación, envío automático del archivo de accesos a la sede (API de admin del frpc de la sede).
- Emisión automática de certificados por máquina (DNS-01 con Cloudflare) para `https` con TLS local.
- Probar el instalador Windows en un equipo real (solo se validó el parseo con PowerShell 7 en Linux) y el camino systemd del instalador Linux en una Raspberry.
- Transporte de las máquinas hacia frps: `FRPS_CLIENT_TRANSPORT` = tcp | websocket | wss y `FRPS_CLIENT_PORT` (443 por defecto con wss). `M.clientEndpoint(frps, serverAddr)` decide dirección, puerto y protocolo: solo con `FRPS_PUBLIC_ADDR` se aplican el transporte y el puerto de cliente; con otra dirección (LAN/ZeroTier) va tcp al `bindPort`. frps acepta WebSocket en el mismo `bindPort` (ruta `/~!frp`), sin configuración extra. El frpc interno del hub (`hubfrpc.js`) sigue en tcp a 127.0.0.1. Pruebas: `test/unidad/transporte-frps.test.js` y la sección 15b de `test/e2e.sh`.
