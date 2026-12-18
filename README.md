# IIT Tunnel Hub

Registro y monitoreo de máquinas conectadas por túneles **frp**, con el mismo modelo de Home Assistant Cloud: cada equipo abre un túnel saliente hacia el servidor, sin abrir puertos ni necesitar IP pública, y queda publicado en un subdominio propio.

- **API REST + panel web** para registrar máquinas, publicar sus servicios y verlas en línea.
- **Token único por máquina** (solo se guarda su hash) y `frpc.toml` generado listo para instalar.
- **frps solo acepta lo registrado**: el hub actúa como *server plugin* y autoriza cada login, cada servicio, cada conexión y cada latido.
- **Deshabilitar o eliminar una máquina corta su tráfico** y la expulsa del servidor.
- **HTTPS de extremo a extremo** por SNI: el servidor enruta sin descifrar, el certificado vive en la máquina.
- Sin dependencias: Node.js 22 (con `node:sqlite`) y HTML/CSS/JS vanilla.

```
                       VPS o servidor local
                ┌──────────────────────────────────────┐
 Navegador ────▶│ frps :80 / :443 (SNI) / :20000-20100 │
                │   │  ▲ pregunta antes de aceptar     │
                │   │  └── hub :9000 (plugin) ─┐       │
                │   │                          │SQLite │
 Técnico   ────▶│   │      hub :8080 (panel/API)┘      │
                └───┼──────────────────────────────────┘
                    │ túnel saliente (frpc → :7000)
           ┌────────┴────────┐
           │ Máquina cliente │  frpc + Node-RED, UPS, NVR, SSH…
           └─────────────────┘
```

## Contenido

| Ruta | Qué es |
|---|---|
| `api/` | Hub: API, plugin de frps y panel (`api/public`) |
| `frps/frps.toml` | Configuración de frps (lee las variables del `.env`) |
| `docker-compose.yml` | Despliegue con Docker |
| `deploy/install.sh` | Despliegue sin Docker (systemd) |
| `deploy/frpc-install.sh` | Instala frpc como servicio en una máquina Linux |
| `test/e2e.sh` | Prueba de punta a punta con frps y frpc reales |

## 1. Preparar el DNS

Con el dominio en Cloudflare, cree dos registros **A** apuntando a la IP del servidor, ambos en modo **solo DNS (nube gris)**:

| Nombre | Para qué |
|---|---|
| `tuneles` | Donde se conectan las máquinas (`FRPS_PUBLIC_ADDR`) |
| `*.clientes` | Comodín de los servicios publicados (`FRPS_SUBDOMAIN_HOST`) |

> El proxy de Cloudflare (nube naranja) debe quedar apagado: terminaría el TLS en Cloudflare y no deja pasar el puerto 7000 ni el rango TCP.

En un servidor local de su red, use la IP de LAN o de ZeroTier en lugar de DNS público. Si quiere acceso desde Internet, redirija en el router los puertos 7000, 80, 443 y el rango TCP.

## 2. Instalar el servidor

### Opción A — Docker (recomendada en VPS)

```bash
git clone <repo> iit-tunnel-hub && cd iit-tunnel-hub
cp .env.example .env
nano .env        # ADMIN_TOKEN, FRPS_PUBLIC_ADDR, FRPS_SUBDOMAIN_HOST, FRPS_API_PASSWORD
docker compose up -d --build
```

Ambos contenedores usan la red del host (requiere Linux).

### Opción B — systemd (VPS o servidor local sin Docker)

Requiere Node.js 22.13 o superior.

```bash
sudo ./deploy/install.sh                 # crea /opt/iit-tunnel-hub/.env con tokens aleatorios
sudo nano /opt/iit-tunnel-hub/.env       # FRPS_PUBLIC_ADDR y FRPS_SUBDOMAIN_HOST
sudo systemctl start iit-hub iit-frps
```

### Firewall

| Puerto | Uso |
|---|---|
| 7000/tcp | Conexión de las máquinas (frpc) |
| 80/tcp, 443/tcp | Visitantes de servicios http / https |
| 20000–20100/tcp | Servicios tcp (SSH, RDP, Modbus TCP…) |
| 8080/tcp | Panel: **no lo abra a Internet** (ver abajo) |
| 8883/tcp | Telemetría MQTT sobre TLS (solo si hay certificado del hub; opcional, ver [Telemetría](#telemetría-mqtt)) |

El broker MQTT en texto plano (1883) escucha solo en `127.0.0.1`: no hay que abrirlo.

### Acceso al panel

Por defecto el panel escucha en `127.0.0.1:8080`. Ábralo con un túnel SSH:

```bash
ssh -L 8080:127.0.0.1:8080 usuario@servidor     # luego http://localhost:8080
```

O ponga `HOST` con la IP de ZeroTier del servidor para abrirlo desde su red privada. Si lo publica en Internet, hágalo detrás de un proxy con HTTPS (la cookie de sesión se marca `Secure` sola cuando el proxy envía `X-Forwarded-Proto: https`, o con `COOKIE_SECURE=1`).

La primera vez el panel pide crear el **primer administrador** con el `ADMIN_TOKEN`. Desde entonces cada persona entra con su usuario (ver [Usuarios, roles y clientes](#usuarios-roles-y-clientes)).

### Si el servidor ya tiene Nginx en el puerto 443

Ponga frps en otro puerto (`FRPS_VHOST_HTTPS_PORT=8443`, `PUBLIC_HTTPS_PORT=443`) y reparta el 443 por SNI sin descifrar:

```nginx
stream {
    map $ssl_preread_server_name $destino {
        ~\.clientes\.infraestructura-it\.com$  127.0.0.1:8443;   # frps
        default                                127.0.0.1:4443;   # sus sitios (mueva sus server{} a 4443)
    }
    server {
        listen 443;
        ssl_preread on;
        proxy_pass $destino;
    }
}
```

### Detrás de Cloudflare Tunnel (sin abrir puertos)

El panel y frps pueden quedar en un servidor sin IP pública ni puertos abiertos, con `cloudflared` en la misma red:

1. En el `.env`: `HOST=0.0.0.0`, `COOKIE_SECURE=1`, `HUB_PUBLIC_URL=https://hub.ejemplo.com`, `FRPS_PUBLIC_ADDR=frp.ejemplo.com` y `FRPS_CLIENT_TRANSPORT=wss`.
2. En el túnel de Cloudflare, dos rutas (*Published application*):
   - `hub.ejemplo.com` → `http://<IP del servidor>:8080` (panel, API, instaladores y WebSocket de las sesiones)
   - `frp.ejemplo.com` → `http://<IP del servidor>:7000` (control de frps: Cloudflare termina el TLS y entrega el WebSocket a frps en la ruta `/~!frp`)
3. Los instaladores y `frpc.toml` salen con `serverPort = 443` y `transport.protocol = "wss"`.

Límites: Cloudflare solo deja pasar HTTP/WebSocket, así que los servicios **tcp públicos** (rango `FRPS_TCP_PORT_MIN–MAX`) y los subdominios de `FRPS_SUBDOMAIN_HOST` no quedan alcanzables desde internet por ese camino. Los servicios **privados (stcp)**, las sesiones en el navegador (terminal SSH, VNC, RDP), la pantalla WebRTC, SNMP y la IA funcionan igual, porque viajan por la conexión de control. Si un instalador se genera con otra dirección del servidor (IP de la LAN o de ZeroTier), ese equipo se conecta directo por tcp al `FRPS_BIND_PORT`.

## 3. Registrar una máquina

En el panel: **+ Registrar máquina**, nombre, cliente y servicios. Al guardar aparecen el **token** (se muestra una sola vez) y el **frpc.toml** listo para descargar.

Tipos de servicio:

| Tipo | URL pública | Notas |
|---|---|---|
| `http` | `http://<servicio>-<maquina>.clientes…` | Simple. El tráfico viaja sin cifrar entre visitante y frps. |
| `https` · TLS en la máquina | `https://…` | frpc termina el TLS con el plugin `https2http`. Requiere certificado en la máquina. **El servidor no puede leer el tráfico.** |
| `https` · TLS del servicio | `https://…` | El servicio local ya habla HTTPS (NVR, UPS con panel HTTPS…). |
| `tcp` | `servidor:20000` | Puerto público asignado del rango. |
| `stcp` · **privado** | ninguna | SSH, RDP, VNC… **sin puerto público**: solo entran las máquinas a las que les dé acceso (ver abajo). |

### Instalar en el equipo (instalador generado)

En la ventana de credenciales (al registrar, o con **Generar instalador** en el detalle de la máquina) indique la **dirección del servidor tal como la ve el equipo** y descargue el instalador. Cada instalador lleva incrustados la configuración y el token, descarga frpc para la arquitectura del equipo, lo deja como servicio y confirma la conexión.

| Equipo | Instalador | Ejecutar | Arranque automático |
|---|---|---|---|
| Raspberry Pi, tarjetas ARM, PC o servidor Linux | `instalar-<maquina>.sh` | `sudo bash instalar-<maquina>.sh` | systemd (`iit-frpc`); sin systemd, cron `@reboot` |
| PC o servidor Windows | `instalar-<maquina>.ps1` | `powershell -ExecutionPolicy Bypass -File .\instalar-<maquina>.ps1` | Tarea programada `IIT frpc`: al encender (como administrador) o al iniciar sesión |

- Para desvincular el equipo: `--desinstalar` (Linux) o `-Desinstalar` (Windows).
- En Windows, ejecutado como administrador agrega la exclusión de Defender para su carpeta (`C:\ProgramData\iit-frpc`). Cuando también instala el agente de pantalla, añade una exclusión **por proceso** (`iit-agente.exe`) y recupera el `.exe` si estaba en cuarentena, porque el agente captura pantalla e inyecta teclado/ratón y Defender lo marca como "HackTool". Si no se instaló como administrador y el antivirus borra el agente, agregue las exclusiones a mano:
  ```powershell
  # PowerShell como administrador, en el equipo (ej. BIOMETRICO)
  Add-MpPreference -ExclusionPath "C:\ProgramData\iit-frpc"
  Add-MpPreference -ExclusionProcess "iit-agente.exe"
  Remove-MpThreat        # recupera el .exe si ya estaba en cuarentena
  ```
- Si el servidor rechaza el token, el instalador detiene frpc y lo indica.
- **El instalador contiene el token de la máquina**: trátelo como una contraseña.
- Como el hub solo guarda el hash del token, **Generar instalador** crea un token nuevo; un equipo ya instalado queda desconectado hasta ejecutar el instalador nuevo.

Instalación manual (equipos especiales): descargue **Solo frpc.toml** y ejecute `frpc -c frpc-<maquina>.toml`, o en Linux `sudo ./deploy/frpc-install.sh frpc-<maquina>.toml`.

### Instalar con código (opcional, sin archivos con el token)

Alternativa al instalador descargado: el administrador genera un **código de un solo uso** y en el equipo se pega **una línea**. El equipo descarga del hub un arranque mínimo (sin secretos), canjea el código y recibe el instalador con el token directo por la conexión al hub: no hay archivo que pase por correo, USB u OneDrive.

- **📲 Instalar con código** en la barra: crea una **máquina nueva** al instalar, en el cliente elegido, con el nombre del equipo. Opcionalmente da acceso a sus servicios privados a una máquina visitante (su PC de soporte, que luego aplica su archivo de accesos).
- **📲 Instalar con código** en el detalle de una máquina: **reinstala esa máquina** con los servicios que tenga en ese momento (el modal los muestra). Úselo también después de agregar servicios: el equipo solo publica los que tenía al instalar.
- **Servicios según el sistema** (marcado por defecto): al canjear se agregan los privados que falten — Linux/Raspberry: **SSH :22 + VNC :5900**; Windows: **SSH :22 + Escritorio remoto :3389**. No duplica: omite un servicio si ya hay uno con ese nombre o un privado en ese puerto. Además se pueden marcar servicios adicionales (SSH, VNC, Escritorio remoto, Web).
- **Si el equipo ya está registrado, reinstalarlo** (marcado por defecto, máquina nueva): si el cliente ya tiene una máquina con el nombre del equipo, se reinstala esa (token nuevo) en vez de crear `nombre-2`. Desmárquelo si dos equipos distintos del cliente tienen el mismo nombre (p. ej. dos `raspberrypi`). Generar el código no desconecta el equipo instalado; al **usarlo** se crea un token nuevo.

| Equipo | Pegar (como administrador / root) |
|---|---|
| Windows | `[Net.ServicePointManager]::SecurityProtocol='Tls12'; irm https://hub.ejemplo.com/i/XXXX-XXXX-XXXX/windows \| iex` |
| Linux · Raspberry Pi | `curl -fsSL https://hub.ejemplo.com/i/XXXX-XXXX-XXXX/linux \| sudo bash` |

- El código tiene 12 caracteres, sirve **una vez**, vence (15 min a 24 h) y se puede **revocar**. El hub guarda solo su hash.
- Solo el **administrador** genera códigos. Cada canje queda en la actividad con el nombre y la IP del equipo.
- Desde una IP, 10 intentos con códigos inexistentes bloquean el canje 15 minutos.
- **`HUB_PUBLIC_URL`**: URL con la que los equipos llegan al hub (en producción, el dominio del panel con HTTPS, p. ej. `https://hub.infraestructura-it.com`). Sin ella se usa la URL con la que se abrió el panel; si es `127.0.0.1`, el panel avisa que solo sirve en ese mismo equipo. Con `http` el token viaja sin cifrar: úselo solo dentro de su red.

### Servicios privados (SSH, RDP, VNC sin puerto público)

Con un servicio `tcp`, frps abre un puerto en internet y cualquiera puede intentar entrar (escáneres, fuerza bruta contra RDP). Un servicio **privado** (`stcp`) no abre ningún puerto: solo es alcanzable desde **otra máquina registrada** que actúa como **visitante**, normalmente su PC de soporte.

```
PC de soporte (visitante)                    frps                        Equipo del cliente
mstsc → 127.0.0.1:6389 ─ frpc ═══════════▶ :7000 ═══════════════════ frpc ─▶ 127.0.0.1:3389
```

Para entrar se necesitan las tres cosas: ser una máquina registrada (login con su token), tener **acceso** otorgado en el panel y la **clave** del servicio. El hub inyecta la clave y la lista de visitantes permitidos (`allowUsers`) cuando frps registra el servicio, así que la clave no está en el `frpc.toml` del equipo del cliente.

1. En la máquina del cliente: **Agregar servicio** → atajo **SSH :22**, **Escritorio remoto :3389** o **VNC :5900** (o tipo *privado* con cualquier puerto). Actualice su frpc como con cualquier servicio nuevo.
2. En el servicio privado: **+ Acceso** → elija la máquina visitante y, si quiere, el puerto local (por defecto 6022 SSH, 6389 RDP, 6900 VNC).
3. Descargue los **accesos** del visitante y ejecútelos **en ese equipo**: `accesos-<maquina>.ps1` (Windows) o `sudo bash accesos-<maquina>.sh` (Linux). Guardan el archivo `accesos-<maquina>.toml` junto al `frpc.toml` y reinician frpc. No llevan el token de la máquina.
4. Conéctese en el visitante: `ssh -p 6022 usuario@127.0.0.1`, el archivo **.rdp** del panel o `mstsc /v:127.0.0.1:6389`.

- Quitar un acceso o **Rotar clave** surte efecto en unos 15 s: el hub pide al dueño del servicio reconectarse y frps vuelve a registrar el servicio con la lista nueva. Tras rotar, los visitantes deben ejecutar sus accesos de nuevo.
- El `frpc.toml` incluye `includes = ['…/accesos-<maquina>.toml']`; si el archivo no existe, frpc lo ignora. Las configuraciones generadas **antes** de esta versión no lo tienen: para que una máquina sea visitante, genere su instalador (o frpc.toml) de nuevo.
- En instalación manual, el archivo de accesos va en la carpeta **desde donde se ejecuta frpc**.
- La IA todavía no usa servicios privados para SSH (requiere un servicio `tcp`).

### Certificados para HTTPS con TLS en la máquina

El `frpc.toml` espera `fullchain.pem` y `privkey.pem` en la carpeta `certs` de la instalación (`/etc/iit-frpc/certs/` en Linux, `C:\ProgramData\iit-frpc\certs\` en Windows). Como el servicio no está expuesto por HTTP, use el reto **DNS-01** con la API de Cloudflare, por ejemplo con [lego](https://go-acme.github.io/lego/):

```bash
CLOUDFLARE_DNS_API_TOKEN=xxxx lego --email soporte@infraestructura-it.com --dns cloudflare \
  -d panel-maquina.clientes.infraestructura-it.com --path /etc/frp/lego run
```

lego guarda el par en `/etc/frp/lego/certificates/`; enlácelo a `/etc/frp/certs/fullchain.pem` y `privkey.pem` y programe la renovación con `lego … renew`.

Para pruebas sirve un certificado comodín `*.clientes.infraestructura-it.com` distribuido a las máquinas, a costa de que todas compartan la misma llave.

## Alertas

Botón **🔔 Alertas** del panel. El hub revisa el estado cada 15 s y avisa:

| Aviso | Cuándo |
|---|---|
| 🔴 Máquina sin conexión | Una máquina que estaba en línea sigue desconectada después del **tiempo de gracia** (por defecto 1 min) |
| 🟢 Máquina reconectada | Vuelve una máquina de la que se había avisado; indica cuánto tiempo estuvo caída |
| ⚠️ Servidor frps no responde / ✅ volvió | El propio frps deja de responder (no se marcan las máquinas como caídas mientras tanto) |

No avisan las máquinas que nunca se han conectado, las deshabilitadas ni las que tienen las alertas apagadas (botón 🔔/🔕 en el detalle). Un reinicio del hub no genera falsas alarmas: las máquinas vuelven antes de que venza la gracia.

**Canales**

- **Telegram**: cree un bot con @BotFather, escríbale un mensaje y obtenga el chat ID en `https://api.telegram.org/bot<TOKEN>/getUpdates`. Sirve también un grupo (ID negativo).
- **Webhooks**: POST JSON a cada URL configurada:

  ```json
  {
    "source": "iit-tunnel-hub",
    "type": "machine_offline",
    "at": 1790951261, "since": 1790951201,
    "machine": { "id": "clinica-norte-ups", "name": "UPS", "client": "Clínica Norte", "lastAddress": "190.x.x.x:51234" },
    "text": "🔴 Máquina sin conexión\nUPS · Clínica Norte\n…"
  }
  ```
  `type`: `machine_offline`, `machine_online` (con `downtimeSeconds`), `server_down`, `server_up`, `test`.

- **WhatsApp, correo, SMS**: importe en Node-RED `deploy/node-red-alertas-whatsapp.json` (recibe el webhook en `/iit-alertas` y reenvía por WhatsApp con CallMeBot; cambie el número y la apikey en el nodo de función) y agregue `http://<node-red>:1880/iit-alertas` como webhook.

**Guardar y enviar prueba** muestra el resultado de cada canal. Los envíos fallidos quedan en la actividad como "Alerta no enviada".

## Usuarios, roles, clientes y grupos

| Rol | Ve | Puede |
|---|---|---|
| **Administrador** | Todo | Todo, más usuarios, clientes, alertas y ajustes de la IA |
| **Técnico** | Solo las máquinas de los **clientes asignados** | Registrar y operar esas máquinas, servicios, instaladores, accesos privados, alcance de la IA, chat y **aprobar acciones** de la IA |
| **Cliente** | Solo las máquinas de **su cliente** | Consultar: estado, servicios con su enlace e historial. Sin tokens, instaladores, accesos privados ni IA |

- **Clientes**: el campo "cliente" de cada máquina es un cliente real (👥 Usuarios → Clientes). Al actualizar, las máquinas existentes se enlazan solas por el nombre. Al registrar una máquina con un cliente nuevo, el administrador lo crea al vuelo; un técnico solo puede elegir los suyos.
- **Grupos (v2.0)**: un nivel por encima de los clientes para organizar el panel (**Grupo → Cliente → Equipos**), por ejemplo *CDA*, *Hoteles* u *Oficina IIT*. Se crean en 👥 Usuarios → **Grupos** (nombre, color y orden) y cada cliente se asigna a un grupo en la pestaña **Clientes**. Una máquina entra a un grupo a través de su cliente: en el **detalle de la máquina**, el selector **Cliente y grupo** la mueve a otro cliente (el administrador también puede dejarla sin cliente o crear uno nuevo ahí). La lista de equipos se muestra por secciones plegables de grupo, con subtítulo por cliente y cuántos equipos están en línea; la barra de grupos de arriba filtra con un clic. Los grupos **solo organizan la vista**: los permisos siguen siendo por cliente (un técnico ve los grupos de sus clientes y nada más). Borrar un grupo deja a sus clientes sin grupo, sin borrar clientes ni equipos.
- Una máquina de otro cliente **no existe** para un técnico o un cliente (404). Las máquinas sin cliente solo las ve el administrador.
- **Ingreso**: usuario y contraseña (mín. 10 caracteres, guardada con scrypt), sesión con cookie `HttpOnly` y `SameSite=Strict` de 12 h. Contraseña temporal y cambio obligatorio en el primer ingreso.
- **Verificación en dos pasos** (Mi cuenta): Google Authenticator, Microsoft Authenticator, Authy… El QR se genera en el propio hub. Si alguien pierde el teléfono, el administrador usa **Quitar 2FA**.
- **Bloqueo**: 5 contraseñas o códigos errados bloquean el usuario 15 min (el administrador lo desbloquea); además, máximo 20 fallos por IP cada 15 min.
- **Auditoría**: cada evento guarda quién lo hizo ("· por maria"), y las aprobaciones de la IA quedan a nombre de la persona.
- **IA**: el chat general es de cada usuario y solo ve las máquinas que esa persona puede operar.
- Deshabilitar un usuario, cambiarle el rol o restablecer su contraseña cierra sus sesiones.
- El **`ADMIN_TOKEN`** sigue sirviendo para la API (`Authorization: Bearer`) y como llave de emergencia ("Entrar con el token de administración").

## Sesiones remotas en el navegador (pantalla VNC, terminal SSH y escritorio de Windows)

Como Raspberry Pi Connect: en la fila de la máquina, **Conectar por ▾ → 🖥 Pantalla (VNC)**, **⌨ Terminal (SSH)** o **🪟 Escritorio remoto (RDP)** abre la sesión en una pestaña del navegador. No hay que instalar nada en el PC del técnico ni aplicar archivos de accesos, y la máquina no abre ningún puerto público.

```
navegador ──WebSocket (sesión del panel)──▶ hub ──▶ frpc del hub (visitante "_hub") ──▶ frps ──▶ frpc de la máquina ──▶ VNC :5900 / SSH :22
```

- **Qué servicios:** los **privados (stcp)** llamados `ssh*`/`vnc*`/`rdp*`/`escritorio*` o en los puertos 22, 5900–5999 y 3389. En el detalle aparece también **▶ Ver pantalla / Abrir terminal / Abrir escritorio**.
- **VNC:** visor noVNC con ajuste a la ventana, Ctrl+Alt+Supr, portapapeles y pantalla completa. Pide las credenciales que exija el servidor VNC; en Raspberry Pi OS (wayvnc) son el usuario y la contraseña del equipo.
  - **wayvnc (Raspberry Pi OS):** de fábrica usa TLS/RSA-AES, que el navegador no soporta. Para que pida usuario y contraseña de la Raspberry, `/etc/wayvnc/config` debe quedar así (y `sudo systemctl restart wayvnc`):
    ```
    use_relative_paths=true
    address=127.0.0.1
    enable_auth=true
    enable_pam=true
    allow_broken_crypto=true
    ```
    `allow_broken_crypto` habilita Apple DH (tipo 30), el método con contraseña que noVNC entiende; el tráfico va igual cifrado por el túnel frp. Si la conexión falla, la pestaña muestra los métodos que ofreció el servidor.
    ⚠ Apple DH y RSA-AES usan WebCrypto, que el navegador solo habilita con el panel en **HTTPS** (o en `http://127.0.0.1` del propio hub). Con el panel en `http://<IP o dominio>`, use contraseña VNC clásica o `enable_auth=false` + `address=127.0.0.1` (solo entra el túnel/agente).
  - **RealVNC Server** (`vncserver-x11`, ocupa el 5900; wayvnc no puede correr a la vez): contraseña VNC clásica, que funciona también en http y en RealVNC Viewer:
    ```bash
    sudo systemctl disable --now wayvnc
    sudo vncpasswd -service                       # usa los primeros 8 caracteres
    sudo mkdir -p /root/.vnc/config.d
    echo 'Authentication=VncAuth' | sudo tee -a /root/.vnc/config.d/vncserver-x11
    echo 'Encryption=PreferOff'   | sudo tee -a /root/.vnc/config.d/vncserver-x11
    sudo systemctl restart vncserver-x11-serviced
    ```
- **SSH:** terminal xterm.js. Usuario y contraseña del equipo, o **la clave SSH del hub** (la de la IA) si el equipo la tiene en `authorized_keys`. La primera vez se guarda la huella del equipo; si cambia, la sesión se rechaza (un administrador puede olvidarla: `DELETE /api/machines/:id/services/:svc/hostkey`).
- **Quién:** administradores y técnicos del cliente de la máquina. El usuario de cliente no abre sesiones.
- **Auditoría:** cada sesión queda en la actividad (inicio, quién, desde qué IP, duración y tráfico).
- **Seguridad:** el panel pide un ticket de un solo uso (60 s) y abre el WebSocket con él; el hub rechaza otro origen. Las contraseñas pasan por el WebSocket hacia el hub y no se guardan: en producción use HTTPS.
- **Requisitos:** el frpc del hub (el mismo de SNMP). Al actualizar, las máquinas con SSH/VNC privados se reconectan una vez (~15 s) para admitir al hub como visitante.
- `REMOTE_PORT_BASE` (26000): puertos locales del frpc del hub, `base + id del servicio`, solo en 127.0.0.1.

### Pantalla por WebRTC directo (como Raspberry Pi Connect)

Si el equipo tiene el **agente** (`iit-agente`), la pantalla VNC no pasa por el hub: el navegador y el equipo se conectan **directo** por WebRTC y el hub solo los presenta (señalización). Menos latencia y nada de tráfico de pantalla por el servidor.

```
navegador ⇄ hub ⇄ agente        oferta/respuesta WebRTC (WebSocket, unos KB)
navegador ════════════ equipo   canal de datos WebRTC "rfb" (cifrado DTLS) ⇄ wayvnc 127.0.0.1:5900
```

- **Instalación:** el instalador Linux (descargado o con código) instala el agente si la máquina tiene un servicio VNC: lo descarga **del propio hub** (`/descargas/iit-agente-linux-<arm|arm64|amd64>`), escribe `/etc/iit-frpc/agente.json` (600) y lo deja como servicio `iit-agente`. Usa el mismo id y token de la máquina; al reinstalar (token nuevo) se actualiza.
- **En el panel:** "Conectar por ▾ → Pantalla (VNC)" muestra **· directo** cuando el agente está conectado, y la tabla de equipos muestra "agente 1.0.0". La pestaña dice **Conectado · directo (WebRTC)** o **Conectado · por el túnel**.
- **Respaldo automático:** si el canal directo no se abre en 10 s (firewall, NAT estricto), la misma pestaña se conecta por el túnel frp, como antes.
- **Red:** en la misma ZeroTier/LAN conecta sin nada más. Entre redes distintas usa STUN (`stun.l.google.com` por defecto); para NAT estrictos defina un servidor TURN propio en `WEBRTC_ICE_SERVERS` (JSON, p. ej. `[{"urls":"turn:turn.infraestructura-it.com:3478","username":"u","credential":"c"}]`).
- **Seguridad:** el agente entra al hub con el token de la máquina (sin token válido ⇒ 401 y evento `agente_rechazado`); solo conecta el canal al IP:puerto del servicio VNC que el hub tiene registrado; la contraseña de wayvnc se sigue pidiendo igual.
- **Windows (captura propia, como AnyDesk):** en Windows el agente **captura la pantalla él mismo** (no necesita VNC). "Conectar por ▾ → **🖥 Pantalla (agente)**" abre el escritorio en el navegador: imagen en mosaicos JPEG y ratón/teclado/rueda inyectados con `SendInput`. Corre en la sesión del usuario conectado; en una pantalla protegida de Windows (UAC, bloqueo) avisa y se ve al cerrarla. No pide contraseña del equipo: la protección es el login del panel. El teclado va por *scancode*, así que respeta la distribución del equipo.
- **Binarios:** `agente/` (Go + pion/webrtc). `./agente/compilar.sh` genera `agente/dist/` para Linux (arm, arm64, amd64) y Windows (amd64, arm64); no va a Git, viene en los zips de actualización. El instalador descarga el que corresponde desde `/descargas/`. **Con Docker:** `docker-compose.yml` monta `./agente/dist` en el contenedor del hub (`AGENT_DIST_DIR=/agente-dist`, solo lectura); compile antes (`./agente/compilar.sh`) y no hace falta reconstruir la imagen al actualizar los binarios. Si `agente/dist` está vacío, `/descargas/` responde 404 y los instaladores siguen sin agente.

### Escritorio remoto de Windows (RDP)

```
navegador ──WebSocket──▶ hub ──▶ guacd :4822 ──RDP──▶ 127.0.0.1:<visitante del hub> ──▶ frps ──▶ frpc del Windows ──▶ :3389
```

El navegador no habla RDP: lo traduce **guacd** (Apache Guacamole), que corre junto al hub. El hub le pasa el destino y las credenciales; el navegador solo dibuja la pantalla (guacamole-common-js).

**En el Windows del cliente:** Escritorio remoto activado (Configuración → Sistema → Escritorio remoto; Windows Pro/Enterprise/Server, no Home) y un servicio **privado** `rdp` en el puerto 3389 (atajo **Escritorio remoto :3389**). Si la máquina ya estaba instalada, reinstálela con código desde su detalle para que su frpc publique el servicio.

**guacd en el PC con el hub (Windows):** requiere Docker Desktop. Una vez:

```powershell
powershell -ExecutionPolicy Bypass -File .\guacd-local.ps1
```

Crea el contenedor `iit-guacd` (se inicia solo con Docker Desktop), y comprueba que guacd responde y que desde Docker se llega a los puertos locales de este equipo. En Windows el hub usa `host.docker.internal` para que guacd llegue a sus puertos locales (`GUACD_TARGET_HOST`).

**guacd en Linux/VPS:** `docker compose up -d` ya incluye el servicio `guacd` (red del host, solo 127.0.0.1:4822). Sin Docker: `apt install guacd libguac-client-rdp0` y `guacd -b 127.0.0.1 -l 4822`.

**Al conectar:** la pestaña pide usuario y contraseña de Windows, dominio (opcional) y **teclado del equipo** (por defecto Español Latinoamérica; debe coincidir con la distribución de Windows, si no, los símbolos salen cambiados). Las credenciales viajan con el ticket de un solo uso (60 s, en memoria) y no se guardan.

- Barra: Ctrl+Alt+Supr, tecla Windows, portapapeles de texto (en ambos sentidos), pantalla completa. La resolución sigue el tamaño de la ventana.
- Audio del equipo sí; unidades, impresoras y transferencia de archivos **no** (nada del equipo sale por el hub salvo pantalla, audio y portapapeles).
- El certificado RDP del equipo no se valida (suele ser autofirmado): el túnel frp ya autentica a la máquina.
- Si guacd no está corriendo, el panel lo dice al abrir la sesión (503).

## Telemetría MQTT

El hub trae su propio **broker MQTT 3.1.1** (sin dependencias) y una ventana **📈 Telemetría** en el menú lateral con las gráficas de lo que publica cada equipo.

**Activar en un equipo Linux / Raspberry (un solo comando):** 📈 Telemetría → elija el equipo → **Activar telemetría**. El panel da un comando `curl … /i/<código>/linux | sudo bash` (código de un solo uso, 30 min) que reinstala el túnel del equipo con el broker, activa su usuario MQTT con una clave nueva **que va dentro del instalador** (no hay que copiarla) e instala el cliente como servicio. La ventana avisa sola cuando llegan los primeros datos. Lo mismo se logra desde 📲 Instalar con código marcando **📈 Instalar la telemetría**. Requiere `python3` en el equipo.

**Otros dispositivos (ESP32, Node-RED, PLC, Windows) o configuración a mano:** en esa misma ventana, *Generar clave MQTT manual*: el hub crea el usuario MQTT `<id del equipo>` con una clave propia (se muestra **una sola vez**; se guarda solo su hash) y muestra los datos de conexión.

**Dos formas de conectarse:**

| Camino | Dirección en el equipo | Cuándo |
|---|---|---|
| **Túnel privado** (recomendado) | `127.0.0.1:1883` | Equipos con frpc. El frpc del hub publica el broker como servicio privado `stcp` (`_hub.mqtt`) y el archivo de accesos del equipo trae el visitante `iit-mqtt`. Sin puertos públicos nuevos. Después de activar, aplique el archivo de accesos nuevo (script de accesos o reinstalar con código). |
| **MQTT con TLS** | `<dominio del hub>:8883` | Equipos sin frpc. Usa el mismo certificado del panel (`HUB_TLS_CERT`/`HUB_TLS_KEY`); abra el 8883 en el firewall. |

**Cliente para los equipos (Linux / Raspberry):** `clientes/iit-telemetria.py` (Python 3, sin dependencias), servido por el hub:

```bash
curl -fsSL https://<hub>/clientes/iit-telemetria.py -o iit-telemetria.py
sudo python3 iit-telemetria.py instalar --usuario <id>                       # por el túnel; pide la clave
sudo python3 iit-telemetria.py instalar --usuario <id> --tls --host <hub>    # directo por TLS
python3 iit-telemetria.py publicar datos '{"temperatura": 24.5, "puerta": 1}'
```

Queda como servicio `iit-telemetria` (systemd) y publica cada 30 s CPU, carga, memoria, disco, temperatura y tiempo encendido. `EXTRA=<comando>` en `/etc/iit-telemetria.conf` agrega lo que ese comando imprima como JSON (sensores, Modbus, una UPS…). Cualquier otro cliente MQTT 3.1.1 sirve (mosquitto_pub, Node-RED, ESP32 con PubSubClient…).

**Topics y nombres:** todo vive bajo `iit/<id>/…`; un equipo no puede publicar ni suscribirse fuera de su prefijo.
- JSON con varias métricas: `iit/pi/datos` ← `{"temp": 24.5, "red": {"rx": 120}}` → `temp`, `red.rx`.
- Un valor por topic: `iit/pi/temp` ← `24.5` → `temp`. Se aceptan números, `true/false` y `on/off`.
- La ruta forma el prefijo: `iit/pi/ups` ← `{"carga": 50}` → `ups.carga` (los finales `datos`/`data`/`telemetria` no se agregan).

**Gráficas, umbrales y alertas:** cada métrica aparece sola la primera vez que llega (máx. 64 por equipo), con una unidad sugerida por su nombre. Historial por minuto (promedio, mínimo y máximo) durante 31 días; rangos de 1 h a 30 días. En cada métrica se pueden poner nombre, unidad, umbrales de aviso y crítico (alerta `tm_alert` al pasar a crítico y `tm_ok` al normalizarse, por los canales de Alertas) y ocultarla del portal de clientes.

**Datacenter:** si la clave de la métrica coincide con la de un sensor del Datacenter de ese equipo (`temp_rack` → `temp-rack`), también lo alimenta (una lectura por minuto).

**Permisos:** activar, rotar, desactivar y editar métricas es del personal (admin y técnicos, sobre sus clientes); el usuario de cliente ve las gráficas de sus equipos.

Variables: `MQTT_ENABLED` (1), `MQTT_PORT` (1883, solo 127.0.0.1), `MQTT_TLS` (1), `MQTT_TLS_PORT` (8883), `MQTT_TLS_HOST` (0.0.0.0), `MQTT_TUNNEL_PORT` (1883: puerto local que abre el visitante en cada equipo), `TELEMETRY_AGENT_SECONDS` (30, mínimo 10: cada cuánto reporta el agente `iit-agente`).

**Equipos Windows (v2.2):** no usan MQTT ni Python: el agente `iit-agente` ≥ 1.2 (el instalador Windows lo deja siempre) envía CPU, memoria, disco y tiempo encendido por su propia conexión con el hub. Basta reinstalar con un código con *Telemetría* marcada (o, si el agente ya es 1.2, pulsar *Activar* en la ventana Telemetría).

Límites del broker: MQTT 3.1.1 (y 3.1); MQTT 5 se rechaza con código claro. Recibe QoS 0, 1 y 2; entrega a suscriptores con QoS 0. Sin sesiones persistentes ni mensajes retenidos. 10 conexiones y 50 mensajes por segundo por equipo; paquetes de hasta 256 KB.

## Voltaje de las Raspberry en Telemetría

Las Raspberry con telemetría (cliente `iit-telemetria.py` o agente `iit-agente` ≥ 1.5) envían su **alimentación**, leída del firmware con `vcgencmd`:

| Métrica | Qué es | Pi |
|---|---|---|
| `voltaje_nucleo` | Voltaje del núcleo (V) | Todas |
| `bajo_voltaje` | Alarma del firmware: la entrada está por debajo de ~4,63 V **ahora** (SÍ/No; crítico) | Todas |
| `bajo_voltaje_hist` | Hubo bajo voltaje desde el último arranque (SÍ/No; aviso) | Todas |
| `voltaje_entrada` | Voltaje real de la entrada de 5 V (aviso ≤ 4,9 V, crítico ≤ 4,75 V) | Solo Pi 5 |

La Pi 2, 3 y 4 no tienen medidor en su entrada: solo saben si bajó del umbral. En la ventana Telemetría, la cabecera del equipo muestra un resumen ⚡ (*Alimentación correcta*, *Hubo bajo voltaje desde el arranque* o *Bajo voltaje ahora: revise la fuente y el cable*), y las alarmas llegan por los canales de Alertas como cualquier métrica crítica. El agente envía también la temperatura de la CPU.

## Protocolos: RS485/Modbus y Telnet (v2.10)

Ítem **⇋ Protocolos** del menú. La Raspberry de cada sede (agente **iit-agente ≥ 1.7**) habla con los equipos de campo:

- **RS485 / Modbus RTU** con un adaptador USB-RS485 (o el UART de la Pi): medidores de energía, UPS, sensores, PLC, variadores. Pestaña *RS485 · Modbus* → **＋ Bus RS485** (puerto, baudios, paridad) → **＋ Equipo Modbus** con un **perfil** listo (Eastron SDM120/SDM230, SDM630/SDM72, sensor XY-MD02) o *Genérico* con los registros del manual (función, dirección desde 0, formato u16/i16/u32/i32/f32, orden de palabras, escala, offset, unidad).
- **Modbus TCP** a equipos o pasarelas de la LAN de la sede (mismo formulario, conexión *Red*).
- **Escribir** consignas y bobinas marcadas como escribibles (✎), con registro de quién lo hizo.
- **Explorador**: lee un rango de registros (u16, i16, hex y float32) para descubrir un equipo sin escribir nada.
- **Telnet**: *consultas automáticas* (entra con usuario y clave, manda comandos y toma números con una expresión regular, p. ej. `Battery State Of Charge:\s*([\d.]+)`) y **terminal Telnet** en el navegador hacia switches, tarjetas de UPS o PLC de la sede.
- **Terminal serie** en el navegador sobre un bus RS485/RS232 (eco local, fin de línea y vista hex); mientras está abierta, el sondeo de ese bus se pausa.

Todo queda solo en la **red local de la sede** (el hub y el agente rechazan direcciones públicas). Las lecturas entran a **Telemetría** y al **Tablero** (`modbus.<equipo>.<registro>`, `telnet.<consulta>.<valor>`) con umbrales y alertas; un equipo que deja de responder más de 2 minutos genera una alerta.

## BACnet/IP, KNX y pasarela Modbus (v2.11)

En la misma ventana **⇋ Protocolos** (agente **iit-agente ≥ 1.8**):

- **BACnet/IP** (pestaña *BACnet*): **Descubrir** manda Who-Is a la red de la sede y lista los controladores (UMA, chillers, tableros); **Ver objetos** trae sus entradas, salidas y valores con nombre y unidad para elegir cuáles leer. Con **COV** el equipo avisa al instante cuando un valor cambia. **Escribir** consignas y comandos con prioridad 8–16 y **liberar** la prioridad para devolver el control al equipo.
- **KNX** (pestaña *KNX*): túnel KNXnet/IP hacia la interfaz o router IP de la sede. **Importar ETS** lee el proyecto `.knxproj` (sin contraseña) o el CSV de direcciones de grupo; cada dirección lleva su tipo de dato (DPT) para mostrar °C, %, lux, kWh… Botones ON/OFF y ✎ para accionar, **Leer** del bus y **Monitor de bus** con los telegramas en vivo.
- **Pasarela Modbus TCP → RTU** (en el bus RS485): un SCADA o software de la sede lee los equipos RS485 por Modbus TCP a través de la Raspberry. Por defecto solo en la propia Raspberry y en solo lectura; desde la red, únicamente las IP permitidas.
- Perfiles Modbus nuevos: PZEM-016, Schneider iEM3x55, variadores Delta y PLC Siemens LOGO! 8.

## Matter y Thread (v2.9)

Ítem **⬡ Matter** del menú. Conecta al hub dispositivos **Matter** de cualquier marca (enchufes, luces, interruptores, sensores de temperatura/humedad/puerta/presencia/CO₂, medidores de energía…) por **Wi-Fi, Ethernet o Thread**, a través de la Raspberry de cada sede. Se **activa por equipo**, solo donde hace falta.

En la sede no se toca el router del proveedor: la Raspberry hace de **controlador Matter** y, si hay dispositivos Thread, de **border router** con un dongle Thread USB (Home Assistant Connect ZBT-1, nRF52840, ESP32-H2/C6 con firmware RCP).

1. Agente **iit-agente ≥ 1.6** en la Raspberry (la ventana Matter o Control generan el comando de instalación/actualización).
2. En la Raspberry, por cable a la red de la sede:
   ```bash
   curl -fsSL https://<hub>/clientes/iit-matter.sh | sudo bash                 # Matter por Wi-Fi/Ethernet
   curl -fsSL https://<hub>/clientes/iit-matter.sh | sudo bash -s -- --thread  # + red Thread con el dongle
   ```
   Instala Docker si falta, el controlador Matter certificado (matterjs-server, solo en 127.0.0.1) y, con `--thread`, OpenThread Border Router: forma la red Thread de la sede y se la entrega al controlador. Si no detecta el dongle: `--thread /dev/ttyACM0 --baud 460800`. Estado: `… | sudo bash -s -- --estado`.
3. En la ventana Matter: **Activar Matter en este equipo** y **＋ Agregar dispositivo** con el código del dispositivo (11 dígitos o el texto del QR). La Raspberry necesita Bluetooth para emparejar dispositivos nuevos (la Pi 3, 4 y 5 lo traen); sin Bluetooth, se emparejan con el celular y se comparten con su código. Para dispositivos por Wi-Fi, **Wi-Fi para Matter** le entrega la red al controlador (el hub no guarda la clave).

Las lecturas entran a **Telemetría** y al **Tablero** (`matter.n<nodo>.<campo>`, con umbrales y alertas). Encender, apagar y nivel funcionan para cualquier rol que vea la sede y quedan auditados; un dispositivo sin responder más de 2 minutos genera una alerta.

## Tablero de operación (v2.8)

Ítem **◔ Tablero** del menú (pestaña nueva): los indicadores de toda la operación en tarjetas estilo KPI, pensado también para una **TV o kiosco** (botón **▣ Modo TV** o `tablero.html?tv=1`: pantalla completa, sin barra, con reloj; se actualiza cada 15 s).

| Tarjeta | Qué muestra |
|---|---|
| Hoy | Medidor de **disponibilidad** de los equipos (minutos en línea / minutos muestreados, contra ayer), equipos en línea y **tiempo medio de resolución** de fallas (7 días contra los 7 anteriores) |
| Alertas por tipo | Alertas de problema de los últimos 7 días (equipo fuera, telemetría, Datacenter, SNMP, GPIO, servidor, respaldo) y las de hoy contra ayer |
| Actividad reciente | Fallas abiertas/resueltas, desconexiones, sesiones remotas, relés accionados, respaldos (solo personal) |
| Fallas | Abiertas, nuevas y resueltas hoy contra ayer |
| Fallas y alertas · 7 días | Gráfica por día y la disponibilidad de cada día |
| Datacenter | Sensores en normal, en aviso, en crítico y sin datos, y los peores |
| Sesiones remotas · Equipos fuera de línea · Fallas por cliente | Resumen de la semana |
| Telemetría destacada | Las métricas marcadas con **☆ Destacar en el Tablero** (en la ventana Telemetría), como medidor o número grande |

La disponibilidad se muestrea cada minuto (`KPI_SAMPLE_SECONDS`) con los equipos **habilitados que ya se conectaron alguna vez**; si frps no responde ese minuto no se cuenta. Los días van en la zona horaria de las alertas (`TZ_ALERTS`). Se guardan 90 días.

En **Telemetría**, cada equipo muestra arriba sus métricas como **medidores** (porcentajes y valores con umbrales) y **números grandes** (tiempo encendido, banderas SÍ/No, o lo que elija), con la variación en el rango elegido; el resto sigue como tarjetas con gráfica. En los ajustes de cada métrica: **Mostrar como** (automático, medidor, número grande o gráfica), el rango del medidor y *Destacar en el Tablero general*. El **panel principal** lleva una franja de indicadores (disponibilidad, fallas, alertas, métricas fuera de rango, sensores) que abre el Tablero.

## Diagrama del Datacenter (Tier I)

La ventana **Datacenter** abre en la pestaña **Diagrama**: un centro de datos Tier I (una sola ruta de energía y de refrigeración) en dos vistas, con cada equipo pintado según su estado en vivo:

- **Sala de cómputo**: aire acondicionado, racks con su PDU, pasillos frío y caliente, sensores de temperatura y humedad, sistema contraincendio, cámaras y control de acceso.
- **Unifilar eléctrico**: acometida → tablero de entrada → UPS → tablero de salida → PDU de cada rack, con el **bypass de mantenimiento** de la UPS.

Cada equipo se vincula (botón *Vincular fuentes…* del panel lateral) con hasta 4 fuentes: sensores y cámaras del Datacenter, métricas de Telemetría o GPIO de Control (por ejemplo el contacto de disparo del contraincendio o de falla del aire). Su color es el peor estado de sus fuentes: verde normal, amarillo aviso, rojo crítico, gris sin datos. Se le puede poner nombre propio ("UPS APC 10 kVA") u ocultarlo si no existe en la sede. Al tocarlo se ven sus lecturas, la gráfica, la instantánea de la cámara o el enlace a Telemetría / Control.

## Control de GPIO (Raspberry Pi)

Ítem 🎛️ **Control** del menú (abre en pestaña nueva). Maneja los GPIO de las Raspberry Pi 3, 4 y 5 a través del agente **iit-agente ≥ 1.3**, sin Python y sin abrir puertos: el agente usa la interfaz de GPIO del kernel (`/dev/gpiochip*`, la misma de libgpiod), `/dev/i2c-*` y el driver 1-Wire, y habla con el hub por su WebSocket autenticado con el token de la máquina.

- **Salidas**: *interruptor* (encendido/apagado) o *pulsador* (pulso de 50–10 000 ms y vuelve: portones, reinicios). Se pueden pedir confirmación, textos propios ("Encendida/Apagada") y *activo en bajo* (módulos de relé).
- **Entradas**: contacto, puerta, movimiento (PIR), alarma, botón o nivel, con pull-up/pull-down y antirrebote. Cada cambio llega al instante; con *Alertar* (en cada cambio, al pasar a 1 o a 0) se avisa por los canales de Alertas (`gpio_alerta` / `gpio_ok`).
- **Contadores de pulsos**: medidores de energía o agua. Total en la unidad que se configure (pulsos por unidad) y consumo por hora; *poner en cero* desde el panel.
- **Sensores**: DS18B20 (1-Wire), SHT3x, BME280/BMP280 y BH1750 (I2C). *＋ Sensores* escanea el equipo y propone el tipo según la dirección.
- Todo se configura desde el **cabezal de 40 pines** (numeración BCM; marca los pines con función especial: I2C, 1-Wire, UART, SPI, PWM).
- Las lecturas (entradas y salidas 0/1, contadores y sensores) entran a **Telemetría** como `control.<…>`: historial, gráficas, umbrales y alertas sin configurar nada más.

**Quién puede qué:** configurar pines y sensores es del personal (técnico y administrador) sobre sus equipos; **accionar** salidas lo puede hacer cualquiera que vea el equipo, también el usuario cliente desde su portal. Cada acción queda en la actividad con el usuario que la hizo.

**Si se corta la conexión:** las salidas conservan su valor. El agente guarda la configuración y los últimos valores en `gpio-estado.json` (600, junto a `agente.json`) y la aplica al arrancar aunque no haya hub; si el equipo se reinició, cada salida toma su *estado al arrancar*; si solo se reinició el agente, recupera el valor que tenía.

**Instalar:** en la ventana Control, *Instalar en el equipo* genera un código (opción `control`) y un comando para la Raspberry: reinstala el túnel y deja el agente como servicio aunque el equipo no tenga VNC. Para los sensores, active I2C (`sudo raspi-config nonint do_i2c 0`) y/o 1-Wire (`sudo raspi-config nonint do_onewire 0` y reiniciar).

Variable: `CONTROL_SECONDS` (15, mínimo 5): cada cuánto informa el agente el estado y lee los sensores.

### Panel local en la Raspberry (v2.5)

La misma vista de Control, servida por el agente **iit-agente ≥ 1.4** en la propia Raspberry: para una **pantalla en el tablero** (modo kiosco) o para operar desde la **red local aunque no haya internet**. Se enciende y se ajusta desde el hub (Control → *🖥 Panel local*):

- **Acceso**: *solo en el equipo* (`http://127.0.0.1:8085`, para la pantalla conectada a la Pi) o *red local* (`http://<ip-de-la-pi>:8085`).
- **Modo**: *ver y accionar* o *solo ver*.
- **PIN** de 4 a 12 dígitos (obligatorio desde la red local). El hub guarda solo su huella (PBKDF2) y el equipo nunca conoce el PIN; 5 intentos fallidos bloquean unos minutos.
- Los nombres de los pines, textos y sensores salen del hub; el panel local no cambia la configuración, solo acciona salidas.
- Cada acción local queda en la actividad del hub con la IP de quien la hizo; sin internet se guarda y se envía al volver la conexión.

El diálogo muestra las direcciones donde quedó el panel y el comando para abrirlo en modo kiosco al encender la Raspberry. En la LAN la conexión es http: úselo en redes de confianza.

## Monitoreo SNMP (UPS, switches, impresoras, servidores)

El hub consulta por SNMP los equipos de la **red local de cada sede** sin abrir puertos ni instalar nada nuevo: el frpc que ya está en la sede (Raspberry, PC) publica el UDP 161 de cada equipo como servicio privado `sudp`, y el **frpc interno del hub** (usuario `_hub`, token solo en memoria) es el único visitante permitido.

```
Hub ─ SNMP ─▶ 127.0.0.1:16200 ─ frpc del hub ══ frps ══ frpc de la sede ─▶ 192.168.1.50:161 (UPS)
```

1. En el detalle de la máquina de la sede: **📟 Equipos SNMP → + Equipo SNMP**: nombre, IP en la red de la sede, versión (v2c con comunidad, o v3 con usuario, SHA/SHA-2/MD5 y AES/DES), tipo (automático) e intervalo.
2. **Aplicar en la sede**: ejecute el script de accesos de esa máquina (el mismo de los accesos privados); reinicia su frpc con los equipos nuevos. Hasta entonces el equipo aparece "Pendiente en la sede". Cambiar la IP o el puerto pide aplicarlo de nuevo.
3. El hub lo consulta (cada 1 min por defecto), detecta el tipo y muestra lecturas, tablas y gráficas.

| Tipo | Qué lee | Alertas por defecto |
|---|---|---|
| UPS (UPS-MIB) y UPS APC (PowerNet) | alimentación (red/batería/bypass), carga y estado de batería, autonomía, carga de salida, voltajes, temperatura, alarmas, reemplazo de batería | en batería, bypass, batería baja, carga < 30 %, autonomía < 10 min, carga de salida ≥ 80/95 %, temperatura ≥ 40 °C |
| Switch / router (IF-MIB) | interfaces: estado, velocidad, tráfico (bps), errores | interfaz **vigilada** caída, errores |
| Impresora (Printer-MIB) | estado, páginas, consumibles (%), alertas (sin papel, atasco…) | consumible ≤ 15/3 %, errores de la impresora |
| Servidor / NAS (HOST-RESOURCES) | CPU, RAM, discos | CPU ≥ 90 %, RAM ≥ 95 %, disco ≥ 90/97 % |
| Genérico | datos del sistema | — |

- **Cualquier equipo**: OIDs propios (nombre, unidad, escala, historial y condición de alerta) y **Explorar OIDs** para recorrer el árbol del equipo y agregarlos con un clic. Los umbrales se ajustan por equipo.
- **Historial** de 30 días cada ~5 min, con gráficas de 6 h a 30 días (tráfico de interfaces vigiladas, consumibles, discos y OIDs con historial).
- **Alertas** por los canales de siempre (Telegram, webhooks) con el mismo tiempo de gracia, y aviso cuando se normaliza. Un equipo sin respuesta alerta; si la que cae es la máquina de la sede, solo alerta la máquina.
- La IA tiene la herramienta de solo lectura `equipos_snmp`, y al diagnosticar una caída revisa si la UPS estaba en batería.
- Permisos: técnicos solo en sus clientes; los usuarios de cliente ven el estado de sus equipos sin credenciales ni configuración.
- **DES** (SNMPv3 antiguo) requiere arrancar Node con `--openssl-legacy-provider` (ya incluido en `iniciar-local.ps1`, el servicio systemd y la imagen Docker).
- El servidor necesita `frpc` además de `frps` (lo instalan `deploy/install.sh` y la imagen del hub; en Windows, `frp.ps1`). Variables opcionales: `HUB_FRPC_PATH`, `HUB_FRPC_ADMIN_PORT` (7401), `SNMP_PORT_BASE` (16200).

## Respaldos y estado del hub

**🩺 Estado** (solo administrador) muestra la salud del propio hub: proceso, base de datos, disco, frps (con latencia), plugin de frps (consultas, rechazos, errores), monitor de alertas, bot de Telegram, IA y errores de la API, más **advertencias**: frps caído, disco lleno, respaldos viejos o fallidos, administradores sin 2FA, `ADMIN_TOKEN` de ejemplo, panel expuesto sin HTTPS, sin canales de alertas… El punto del botón cambia de color (verde, ámbar, rojo).

**Respaldos de `hub.db`**
- Diarios a la hora elegida (por defecto 03:00, zona `TZ_ALERTS`); si el hub estaba apagado a esa hora, se hace al arrancar. También **Respaldar ahora**.
- Copia en caliente con `VACUUM INTO` (consistente, sin detener nada), **sin las sesiones** del panel, verificada con `quick_check`, permisos 600.
- Se conservan los últimos N automáticos (7 a 90); los manuales no se borran solos.
- Con `BACKUP_KEY` se cifran con AES-256-GCM (`.db.enc`). Contienen claves de servicios privados, de la IA y del bot: cífrelos si salen del servidor.
- Carpeta: `BACKUP_DIR` (por defecto `respaldos/` junto a `hub.db`). Si falla, se envía una alerta (`backup_failed`) por Telegram y webhooks.
- Descarga y eliminación desde el panel; cópielos también fuera del servidor (NAS, nube).

Restaurar (con el hub y frps detenidos):

```bash
node api/src/respaldo.js verificar respaldos/hub-…-auto.db          # revisa integridad y contenido
BACKUP_KEY=… node api/src/respaldo.js restaurar respaldos/hub-….db.enc --hub-detenido
```

`restaurar` verifica el respaldo, guarda la base actual como `hub.db.antes-de-restaurar-…`, borra el `-wal`/`-shm` y la reemplaza (destino: `DB_PATH`). Todos deben iniciar sesión de nuevo.

**Monitoreo externo**: `GET /api/health` (público) responde `{ok, status, checks}` con **200**, o **503** si la base no acepta escrituras o frps no responde. `status: "degradado"` indica que no hay respaldo correcto en 26 h. Sirve para Uptime Kuma, Node-RED o cualquier monitor HTTP.

## Inteligencia artificial (Claude)

Botón **🤖 IA** del panel. En **Ajustes** se pega la clave de API de Claude (console.anthropic.com) y se elige el modelo (por defecto `claude-sonnet-5-5`).

**Qué hace**

| Dónde | Qué |
|---|---|
| Chat general | Preguntas sobre todas las máquinas: "¿qué equipos están caídos?", "¿hubo desconexiones repetidas hoy?" |
| Chat por máquina (detalle → *Abrir asistente*) | Diagnóstico de una máquina, usando solo su alcance; no puede operar sobre otras |
| Diagnóstico de alertas | Cuando una máquina cae, la IA revisa sus eventos, su última IP y si otras máquinas del mismo cliente cayeron, y envía un segundo mensaje con la causa probable |
| Telegram | Con *Responder por Telegram* activo, el mismo bot de Alertas atiende preguntas en ese chat (`/estado`, `/pendientes`, `/nuevo`) y permite aprobar acciones con botones. Solo responde al chat configurado |

**Alcance por máquina** (detalle → *Configurar alcance*)

- **Contexto**: notas para la IA (qué es el equipo, qué es normal, a quién avisar).
- **Consultas HTTP** por el túnel a servicios `http` o `tcp` de la máquina: método, ruta, cuerpo, parámetros `{nombre}` y **cabeceras secretas** (p. ej. `Authorization: Bearer <token de HA>`) que **nunca se envían a la IA** y el panel muestra enmascaradas.
- **Comandos SSH** de una **lista blanca**: la IA solo elige un comando por su id; nunca escribe comandos. Requiere un servicio `tcp` hacia el puerto 22 y agregar la **clave pública del hub** (se muestra en el editor) al `~/.ssh/authorized_keys` del usuario indicado.
- **Modo**: *lectura* (la IA lo ejecuta sola) o *acción* (queda **pendiente hasta que un humano la aprueba** en el panel o en Telegram). Toda consulta que no sea `GET` es acción. Las pendientes expiran en 1 hora.

**Garantías**

- La IA no puede llamar URLs ni ejecutar comandos fuera del alcance; los valores de parámetros solo admiten `A-Z a-z 0-9 . _ : @ -`.
- Las respuestas de los equipos se le entregan como datos y el prompt le prohíbe tratarlas como instrucciones; aun así, ninguna acción ocurre sin aprobación humana.
- Todo queda en la actividad: consultas, acciones propuestas, aprobadas, rechazadas y su resultado.
- Ajustes muestra el **uso** (llamadas y tokens del día y del mes) para controlar el costo.

**Requisitos**: el hub y frps en el mismo servidor (el hub alcanza los servicios a través de frps en `127.0.0.1`) y el cliente OpenSSH (`ssh`, `ssh-keygen`) instalado si se usan comandos. La imagen Docker ya lo incluye.

## API

Las rutas aceptan `Authorization: Bearer <ADMIN_TOKEN>` (acceso total) o la cookie de sesión del panel; con cookie, las peticiones que cambian algo deben llevar `X-Requested-With: iit-panel` (protección CSRF). Cada ruta aplica el rol y los clientes de quien llama.

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/auth/state` | `{needsSetup}`: si aún no hay usuarios (público) |
| POST | `/api/auth/setup` | Primer administrador: `{adminToken, username, name, password}` (público, solo sin usuarios) |
| POST | `/api/auth/login` · `/api/auth/logout` | Sesión: `{username, password, code?}`. Con 2FA sin `code` responde 401 `{needCode:true}` |
| GET | `/api/auth/me` | Usuario actual y sus clientes |
| POST | `/api/auth/password` | `{current, password}` |
| POST | `/api/auth/totp/setup` · `/enable` · `/disable` | 2FA: genera la clave, la confirma con `{code}`, la desactiva con `{password}` |
| GET / POST | `/api/users` | Usuarios (admin). POST `{username, name, role, clients[] \| client, password?}`; sin `password` devuelve `tempPassword` |
| PATCH / DELETE | `/api/users/:id` | `name`, `role`, `clients`, `client`, `enabled`, `resetPassword`, `resetTotp` (admin) |
| GET / POST | `/api/clients` | Clientes visibles · crear (admin) |
| GET | `/api/telemetry` | Equipos visibles con su telemetría: estado MQTT, métricas y último valor |
| GET | `/api/telemetry/status` | Broker: listeners, sesiones, contadores y si el túnel `_hub.mqtt` está configurado (admin) |
| GET | `/api/telemetry/:id` · `/api/telemetry/:id/series?keys=a,b&range=24h` | Detalle del equipo · series `[ts, prom, mín, máx]` (`range`: 1h, 6h, 12h, 24h, 48h, 7d, 30d; máx. 8 métricas) |
| POST | `/api/telemetry/:id/credentials` | Activa la telemetría o rota la clave MQTT; devuelve `password` una sola vez |
| PATCH | `/api/telemetry/:id` | `{enabled:false}`: desactiva y cierra sus conexiones MQTT |
| PATCH / DELETE | `/api/telemetry/:id/metrics/:key` | `{label, unit, warnLow, warnHigh, critLow, critHigh, hidden, position, widget, gaugeMin, gaugeMax, featured}` · borrar la métrica y su historial |
| GET | `/api/matter` · `/api/matter/:id` | Sedes con Matter: estado del controlador, Thread, Bluetooth y dispositivos con sus capacidades (cliente: solo sedes activas, sin datos técnicos) |
| PUT | `/api/matter/:id` | `{enabled}` activa o desactiva Matter en el equipo (personal) |
| POST | `/api/matter/:id/commission` | `{code, networkOnly?}` empareja un dispositivo (QR `MT:…` o código de 11 dígitos; personal) |
| POST | `/api/matter/:id/wifi` | `{ssid, password}` Wi-Fi para dispositivos Matter por Wi-Fi; el hub no la guarda (personal) |
| POST | `/api/matter/:id/devices/:node/command` | `{endpoint, action: on\|off\|toggle\|nivel, value?}` (cualquier rol que vea la sede) |
| PATCH / DELETE | `/api/matter/:id/devices/:node` | `{name}` · quitar el dispositivo del controlador (personal) |
| GET | `/api/protocolos` · `/api/protocolos/:id` | Equipos con Protocolos: buses RS485, equipos Modbus con sus lecturas, consultas Telnet, perfiles (cliente: solo lecturas) |
| PUT / DELETE | `/api/protocolos/:id/buses/:bid` | `{nombre, puerto, baudios, paridad, datos, parada}` bus RS485 (personal) |
| POST · PUT / DELETE | `/api/protocolos/:id/equipos` · `/:eid` | Equipo Modbus `{nombre, perfil, transporte: rtu\|tcp, bus \| host+puertoTcp, unidad, intervalo, timeout, registros[]}` (personal) |
| POST | `/api/protocolos/:id/equipos/:eid/escribir` | `{clave, valor}` en un registro escribible (personal, auditado) |
| POST | `/api/protocolos/:id/leer` | Explorador: `{bus \| host+puertoTcp, unidad, funcion, dir, cant ≤ 64}` (personal) |
| POST · PUT / DELETE | `/api/protocolos/:id/consultas` · `/:qid` | Consulta Telnet `{nombre, host, puerto, usuario, clave, comandos, patrones[], intervalo}`; la clave no se devuelve (personal) |
| POST | `/api/protocolos/:id/bacnet/descubrir` · `/bacnet/objetos` | Who-Is `{destino, puerto, segundos}` y lista de objetos `{host, puerto, instancia}` (personal) |
| POST · PUT / DELETE | `/api/protocolos/:id/bacnet` · `/:bid` | Equipo BACnet `{nombre, host, puerto, instancia, intervalo, cov, objetos[]}` (personal) |
| POST | `/api/protocolos/:id/bacnet/:bid/escribir` | `{clave, valor \| null, prioridad 8–16}` (personal, auditado) |
| PUT / DELETE | `/api/protocolos/:id/knx` | Interfaz KNX/IP `{host, puerto, activo}` (personal) |
| POST | `/api/protocolos/:id/knx/importar` | `{nombre, b64}` .knxproj o CSV de ETS ⇒ lista (no guarda) |
| PUT · DELETE | `/api/protocolos/:id/knx/direcciones` · `/:ga` (`1-2-3`) | Guardar `{direcciones[], reemplazar}` o quitar una (personal) |
| POST | `/api/protocolos/:id/knx/escribir` · `/knx/leer` | `{ga, valor}` / `{ga}` (personal; escribir auditado) |
| POST | `/api/protocolos/:id/terminal` | `{tipo: telnet, host, puerto}`, `{tipo: serie, bus}` o `{tipo: knx_monitor}` ⇒ ticket de un uso para `terminal.html` (personal) |
| GET | `/api/tablero` | Indicadores de la operación (disponibilidad, fallas, alertas, Datacenter, telemetría destacada; el personal además ve actividad y sesiones remotas). Respeta la visibilidad por cliente |
| GET / PUT | `/api/dc/diagram/:id` · `/api/dc/diagram/:id/elements/:el` | Diagrama Tier I de una sede (estado en vivo) · nombre, oculto y fuentes de un equipo `{label, hidden, links:[{type: dc\|cam\|tm\|gpio, machineId, ref}]}` |
| GET | `/api/dc/diagram/:id/sources` | Sensores, cámaras, métricas y GPIO que se pueden vincular |
| GET | `/api/control` · `/api/control/:id` | Equipos con su agente y conteos · pines (valor en vivo, contadores), sensores y chip de un equipo |
| PUT / DELETE | `/api/control/:id/pins/:pin` | Configurar un GPIO (BCM 2–27): `{mode: salida\|entrada\|contador, name, pull, activeLow, initial, debounceMs, kind, pulseMs, confirm, alert, factor, unit, onText, offText}` · liberarlo (personal) |
| POST | `/api/control/:id/pins/:pin/set` · `…/pulse` | Accionar una salida `{value: 0\|1}` · pulso `{ms?}` (cualquier rol que vea el equipo; auditado) |
| POST | `/api/control/:id/pins/:pin/reset` | Poner un contador en cero (personal) |
| POST | `/api/control/:id/scan` | Sensores 1-Wire y direcciones I2C que responden, con el tipo sugerido |
| POST / PATCH / DELETE | `/api/control/:id/sensors[/:sid]` | Agregar `{kind, address, bus?, name}` · renombrar · quitar un sensor |
| PUT | `/api/control/:id/local` | Panel local del equipo `{enabled, access: equipo\|red, mode: control\|lectura, port, pin?}` (`pin: null` lo quita; nunca se devuelve) |
| PATCH / DELETE | `/api/clients/:id` | `{name?, groupId?}`: renombrar (actualiza sus máquinas) y/o mover de grupo (`null` = sin grupo) · eliminar si no tiene máquinas (admin). POST también acepta `groupId` |
| GET / POST | `/api/groups` | Grupos (admin: todos con conteo de clientes y máquinas; técnico y cliente: los de sus clientes) · crear `{name, color?, position?}` (admin) |
| PATCH / DELETE | `/api/groups/:id` | `{name?, color?, position?}` (color `#RRGGBB`) · eliminar: sus clientes quedan sin grupo (admin) |
| GET | `/api/health` | Salud para monitores (público): 200 o 503 |
| GET | `/api/status` | Estado completo del hub y advertencias (admin) |
| GET | `/api/backups` | Respaldos, configuración, último resultado y próximo (admin) |
| POST | `/api/backups` | Respaldar ahora (admin) |
| PUT | `/api/backups/settings` | `{enabled, hour, keep}` (admin) |
| GET / DELETE | `/api/backups/:nombre` | Descargar o eliminar un respaldo (admin) |
| GET | `/api/snmp/profiles` | Perfiles SNMP con sus métricas y umbrales por defecto |
| GET / POST | `/api/snmp/devices` | Equipos SNMP visibles (`?machine=`) · agregar `{machine, name, host, port?, version, community \| user, authProtocol, authKey, privProtocol, privKey, profile?, interval?, custom?, thresholds?}` |
| GET / PATCH / DELETE | `/api/snmp/devices/:id` | Detalle con lecturas y tablas (secretos enmascarados) · cambiar (`watch` = interfaces vigiladas) · eliminar |
| POST | `/api/snmp/devices/:id/poll` | Consultar ahora |
| GET | `/api/snmp/devices/:id/history?metric=a,b&range=6h\|24h\|7d\|30d` | Series para gráficas (promedio y máximo por intervalo) |
| GET | `/api/snmp/devices/:id/walk?oid=` | Explorar OIDs (máx. 500) |
| GET | `/api/summary` | Totales y estado de frps |
| GET | `/api/machines` | Máquinas con servicios y estado en vivo |
| POST | `/api/machines` | Registrar (devuelve token y frpc.toml) |
| GET | `/api/machines/:id` | Detalle |
| PATCH | `/api/machines/:id` | Cambiar `name`, `client` (nombre) o `clientId`, `description`, `enabled`, `alerts` |
| DELETE | `/api/machines/:id` | Eliminar (corta su tráfico) |
| POST | `/api/machines/:id/rotate-token` | Nuevo token y frpc.toml |
| GET | `/api/machines/:id/frpc.toml` | Configuración actual, sin el token |
| POST | `/api/machines/:id/installer` | Instalador: `{platform: linux\|windows\|toml, token, serverAddr?}`. Exige el token vigente (403 si no coincide) |
| GET / POST | `/api/enrollments` | Códigos de instalación (admin). POST `{machine? \| client?, services?[], visitor?, minutes?, serverAddr?}` → `{code, commands:{windows, linux}}` (el código solo se muestra ahí) |
| DELETE | `/api/enrollments/:id` | Revocar un código vigente (admin) |
| GET | `/i/:codigo/:windows\|linux` | Arranque a pegar en el equipo (público, sin secretos) |
| POST | `/api/machines/:id/remote` | `{service}` → ticket de un solo uso para la sesión en el navegador (staff que opere la máquina). RDP: sin `credentials` responde `{needCredentials:true}`; con `{credentials:{username,password,domain,layout}}` entrega el ticket |
| WS | `/api/remote/ws?t=<ticket>` | Sesión: VNC (bytes RFB) o SSH (`{type:auth}`, teclas binarias, `{type:resize}`) |
| GET | `/api/remote/sessions` | Sesiones abiertas (admin) |
| DELETE | `/api/machines/:id/services/:svc/hostkey` | Olvidar la huella SSH guardada (admin) |
| POST | `/api/enroll` | Canje: `{code, platform, hostname}` → instalador con token nuevo (público, un solo uso, límite por IP) |
| POST | `/api/machines/:id/services` | Agregar servicio |
| DELETE | `/api/machines/:id/services/:nombre` | Quitar servicio |
| POST | `/api/machines/:id/services/:nombre/rotate-secret` | Nueva clave de un servicio privado (el dueño se reconecta) |
| GET | `/api/access` | Accesos a servicios privados (dueño, servicio, visitante, puerto local, cómo conectarse) |
| POST | `/api/access` | Dar acceso: `{machine, service, visitor, bindPort?}` |
| DELETE | `/api/access/:id` | Quitar acceso |
| GET | `/api/access/:id/rdp?user=` | Archivo `.rdp` hacia el puerto local del visitante |
| GET | `/api/machines/:id/accesos.toml` | Archivo de accesos de una máquina visitante (claves incluidas, sin token) |
| GET | `/api/machines/:id/accesos/:platform` | Script que instala ese archivo y reinicia frpc (`linux` o `windows`) |
| GET | `/api/events?machine=:id&limit=100` | Actividad (logins, rechazos, servicios, alertas) |
| GET / PUT | `/api/ai/settings` | IA: `enabled`, `apiKey` (enmascarada al leer), `model`, `analyzeAlerts`, `telegramBot`, `maxSteps`; incluye el uso |
| GET | `/api/ai/ssh-key` | Clave pública SSH del hub (se crea si no existe) |
| GET / PUT | `/api/machines/:id/ai-scope` | Alcance de la IA de la máquina (cabeceras secretas enmascaradas como `********`; enviarlas así conserva el valor) |
| GET / DELETE | `/api/ai/conversations/:cid` | Conversación del panel (`general` o `m-<maquina>`) y sus acciones; DELETE la reinicia |
| POST | `/api/ai/conversations/:cid/messages` | `{text}` → respuesta de la IA |
| GET | `/api/ai/actions` | Acciones pendientes de aprobación |
| POST | `/api/ai/actions/:id/approve` · `/reject` | Aprobar (ejecuta) o rechazar una acción |
| GET / PUT | `/api/alerts/settings` | Canales y tiempo de gracia (`graceSeconds`, `telegram{botToken,chatId}`, `webhooks[]`). El token del bot se devuelve enmascarado |
| POST | `/api/alerts/test` | Envía una prueba a todos los canales y devuelve el resultado de cada uno |

Ejemplo:

```bash
curl -X POST http://127.0.0.1:8080/api/machines \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{
    "name": "Node-RED Planta",
    "client": "Clínica Norte",
    "services": [
      { "name": "nodered", "type": "https", "tlsMode": "local", "localPort": 1880 },
      { "name": "ssh",     "type": "tcp",   "localPort": 22 }
    ]
  }'
```

Campos de un servicio: `name` (a-z, 0-9, guiones), `type` (`http`, `https`, `tcp`, `stcp`), `localIp` (por defecto `127.0.0.1`), `localPort`, y según el tipo `subdomain`, `tlsMode` (`local` o `passthrough`) o `remotePort` (se asigna solo si no se envía).

## Cómo se aplica la seguridad

| Momento | Qué verifica el hub |
|---|---|
| **Login** de frpc | Que `user` sea una máquina registrada y habilitada, y que `metadatas.token` coincida con el hash guardado |
| **NewProxy** | Que el servicio exista para esa máquina con el mismo tipo, subdominio o puerto. No se aceptan `customDomains`. En servicios privados reemplaza la clave y `allowUsers` por los del hub |
| **NewUserConn** | En cada visitante tcp/https: que la máquina siga habilitada (corte inmediato) |
| **NewWorkConn** | En cada conexión de trabajo (cubre el tipo http) |
| **NewProxy del hub** | El frpc interno (`_hub`) solo puede publicar `_hub.mqtt` (stcp); el hub fija su clave. Cualquier máquina habilitada puede visitarlo, pero para entrar al broker necesita su propia clave MQTT |
| **Ping** (cada 15 s) | Si la máquina fue deshabilitada o eliminada, frpc cierra la sesión y ya no puede volver a entrar. También se rechaza una vez para que se reconecte y aplique cambios de accesos |

Si el hub no responde, frps rechaza: el sistema falla cerrado. Por eso, al reiniciar o actualizar el hub, las máquinas se desconectan unos segundos y vuelven a entrar solas cuando el hub regresa.

## Pruebas

```bash
node --test test/unidad/*.test.js   # unitarias (rápidas, sin red)
./test/e2e.sh                       # punta a punta (también corre las unitarias)
```

Levanta frps, el hub y frpc reales en localhost y verifica 347 casos: registro, tráfico http/tcp/https por SNI, certificado presentado por la máquina, rechazo de tokens falsos y de servicios no registrados, deshabilitar y eliminar, rotación de token, generación de instaladores, la instalación con código (arranque real, canje único, revocación, token anterior anulado, límite por IP), las sesiones remotas en el navegador (VNC y SSH reales por el túnel privado, RDP con guacd simulado, pantalla por WebRTC directo con el agente real, ticket de un uso, origen, permisos, huella) y alertas (caída, recuperación, cortes breves, servidor caído) y la IA con simuladores de la API de Claude y de Telegram: consultas HTTP y comandos SSH reales por el túnel, aprobaciones, rechazos, límites del alcance, secretos que nunca llegan a la IA y el bot; y los servicios privados: visitante autorizado entra, otra máquina con la clave no, frps no abre puertos, revocar y rotar cortan el acceso, y la migración de bases anteriores; una máquina conectada por WebSocket (como detrás de Cloudflare Tunnel) entra, publica y es expulsada al eliminarla; y los usuarios y grupos: primer administrador, técnico limitado a sus clientes (también en la IA) y a los grupos de esos clientes, cliente de solo lectura, cambio obligatorio de contraseña, 2FA con código de un solo uso, bloqueo por intentos, CSRF, cierre de sesión y auditoría; respaldos (al arrancar, manual, sin sesiones, descarga, retención, fallo con alerta, CLI de verificación y restauración, cifrado) y la página de estado (incluido el aviso de guacd caído con servicios RDP); la telemetría MQTT (broker del hub por el túnel privado real, clave por equipo, rotación y desactivación, métricas desde JSON y por topic, umbrales con alerta, series y puente al Datacenter) y SNMP con agentes reales (Net-SNMP v2c y v3 SHA-256/AES y MD5/DES) y simulados (UPS, APC, impresora, switch) por el túnel: detección, alertas y normalización, interfaz vigilada, otra máquina con la clave rechazada, usuario interno del hub protegido, cambio de IP y permisos.

## Límites conocidos

- Los permisos son por rol y cliente; no hay permisos finos por máquina ni roles personalizados.
- El bot de Telegram responde al chat configurado en Alertas con permisos de administrador.
- `node:sqlite` aún está marcado como experimental en Node 22 (estable en uso, se oculta el aviso).
- La expulsión por latido depende de que frpc cierre la sesión; un frpc modificado podría mantener la conexión, pero no recibiría tráfico tcp ni https (NewUserConn) ni nuevas conexiones de trabajo.
- El tipo `http` no cifra entre el visitante y frps: para paneles con contraseña use `https`.
