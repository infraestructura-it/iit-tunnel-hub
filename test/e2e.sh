#!/usr/bin/env bash
# Prueba de punta a punta: frps real + hub + frpc real, todo en localhost.
# Uso:  ./test/e2e.sh            (descarga frp si no está en ./.frp)
# Requiere: node >= 22.13, curl, jq, openssl, python3
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FRP_VERSION="${FRP_VERSION:-0.71.0}"
FRP_DIR="$ROOT/.frp/frp_${FRP_VERSION}_linux_amd64"
WORK="$(mktemp -d)"
PIDS=()

cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; cp "$WORK/agente.log" /tmp/e2e-agente.log 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

PASS=0; FAIL=0
ok()   { echo "  ✔ $1"; PASS=$((PASS+1)); }
fail() { echo "  ✘ $1"; FAIL=$((FAIL+1)); }
check() { if eval "$2"; then ok "$1"; else fail "$1"; fi; }

if [ ! -x "$FRP_DIR/frps" ]; then
  echo "Descargando frp v$FRP_VERSION…"
  mkdir -p "$ROOT/.frp"
  curl -fsSL "https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_amd64.tar.gz" | tar xz -C "$ROOT/.frp"
fi

# ---------- entorno ----------
export ADMIN_TOKEN="e2e-admin-token-0123456789"
export HOST=127.0.0.1 PORT=18088 PLUGIN_HOST=127.0.0.1 PLUGIN_PORT=19000
export DB_PATH="$WORK/hub.db"
export FRPS_PUBLIC_ADDR=127.0.0.1 FRPS_BIND_PORT=17000
export FRPS_VHOST_HTTP_PORT=18080 FRPS_VHOST_HTTPS_PORT=18443
export FRPS_SUBDOMAIN_HOST=test.local FRP_AUTH_TOKEN="token-global-e2e"
export FRPS_TCP_PORT_MIN=21000 FRPS_TCP_PORT_MAX=21010
export FRPS_API_URL=http://127.0.0.1:7500 FRPS_API_PASSWORD="dash-e2e"
export ALERT_CHECK_SECONDS=1
export ANTHROPIC_BASE_URL=http://127.0.0.1:19900 TELEGRAM_API_BASE=http://127.0.0.1:19800
export GUACD_PORT=18822 REMOTE_PORT_BASE=26000
export MQTT_PORT=18883 MQTT_TUNNEL_PORT=11883
export CONTROL_SECONDS=5
export KPI_SAMPLE_SECONDS=5

API="http://127.0.0.1:$PORT/api"
AUTH=(-H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json")
api() { local m="$1" p="$2"; shift 2; curl -s -X "$m" "${AUTH[@]}" "$API$p" "$@"; }

# Servicio local de prueba (lo que sería el Node-RED del cliente)
mkdir -p "$WORK/www" && echo "hola-desde-la-maquina" > "$WORK/www/index.html"
python3 -m http.server 18999 --bind 127.0.0.1 --directory "$WORK/www" >/dev/null 2>&1 & PIDS+=($!)

# Receptor de webhooks de alertas: guarda cada POST como una línea JSON
cat > "$WORK/recv.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        b = self.rfile.read(int(self.headers['content-length']))
        open(sys.argv[2], 'a').write(b.decode() + '\n')
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
touch "$WORK/hooks.log"
python3 "$WORK/recv.py" 19600 "$WORK/hooks.log" & PIDS+=($!)

# Simuladores de la API de Claude y de Telegram, y API de una "máquina" que registra lo que recibe
node "$ROOT/test/mock-claude.js" 19900 "$WORK/claude.log" & PIDS+=($!)
node "$ROOT/test/mock-telegram.js" 19800 & PIDS+=($!)
# Simulador de servidor SMTP: guarda cada correo recibido como una línea JSON
MAIL_OUT="$WORK/smtp.log"; touch "$MAIL_OUT"
node "$ROOT/test/mock-smtp.js" 19550 "$MAIL_OUT" & PIDS+=($!)
cat > "$WORK/machine_api.py" <<'PY'
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        b = self.rfile.read(int(self.headers.get('content-length') or 0)).decode()
        open(sys.argv[2], 'a').write(json.dumps({'path': self.path, 'auth': self.headers.get('authorization'), 'body': b}) + '\n')
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok":true}')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
touch "$WORK/machine.log"
python3 "$WORK/machine_api.py" 19700 "$WORK/machine.log" & PIDS+=($!)

# sshd de la "máquina" (solo si hay sshd y se ejecuta como root)
SSHD=0
if [ "$(id -u)" = 0 ] && [ -x /usr/sbin/sshd ] && command -v ssh >/dev/null; then
  mkdir -p /run/sshd
  ssh-keygen -q -t ed25519 -N '' -f "$WORK/hostkey"
  touch "$WORK/authorized_keys"; chmod 600 "$WORK/authorized_keys"
  /usr/sbin/sshd -D -p 18022 -h "$WORK/hostkey" -o AuthorizedKeysFile="$WORK/authorized_keys" -o StrictModes=no \
    -o ListenAddress=127.0.0.1 -o PidFile="$WORK/sshd.pid" -E "$WORK/sshd.log" & PIDS+=($!)
  SSHD=1
fi

node --disable-warning=ExperimentalWarning --openssl-legacy-provider "$ROOT/api/src/server.js" > "$WORK/api.log" 2>&1 & PIDS+=($!)
"$FRP_DIR/frps" -c "$ROOT/frps/frps.toml" > "$WORK/frps.log" 2>&1 & FRPS_PID=$!; PIDS+=($FRPS_PID)
sleep 1.5

wait_for() { local cond="$1" n=0; while [ $n -lt 40 ]; do eval "$cond" && return 0; sleep 0.25; n=$((n+1)); done; return 1; }
wait_for_long() { local cond="$1" n=0; while [ $n -lt 70 ]; do eval "$cond" && return 0; sleep 1; n=$((n+1)); done; return 1; }
start_frpc() { "$FRP_DIR/frpc" -c "$1" > "$1.log" 2>&1 & echo $!; }

echo "0. Pruebas unitarias"
check "node --test test/unidad (transporte tcp/websocket/wss)" 'node --test "$ROOT"/test/unidad/*.test.js > "$WORK/unidad.log" 2>&1 || { tail -30 "$WORK/unidad.log"; false; }'

echo "1. API y frps"
check "health responde" 'wait_for "[ \"\$(api GET /health | jq -r .ok)\" = true ]"'
check "sin token → 401" '[ "$(curl -s -o /dev/null -w "%{http_code}" $API/machines)" = "401" ]'
check "frps alcanzable desde el hub" 'wait_for "[ \"\$(api GET /summary | jq -r .frps.reachable)\" = true ]"'

echo "2. Registro de máquina"
api POST /machines -d '{"name":"Node-RED Planta","client":"Clínica Norte","services":[
  {"name":"web","type":"http","localPort":18999},
  {"name":"shell","type":"tcp","localPort":18999},
  {"name":"panel","type":"https","tlsMode":"local","localPort":18999,"subdomain":"panel-clinica"}]}' > "$WORK/create.json"
ID=$(jq -r .machine.id "$WORK/create.json")
TOKEN=$(jq -r .token "$WORK/create.json")
check "id generado a partir de cliente + nombre" '[ "$ID" = "clinica-norte-node-red-planta" ]'
check "token entregado" '[ ${#TOKEN} -ge 40 ]'
check "puerto TCP asignado del rango" '[ "$(jq -r ".machine.services[] | select(.name==\"shell\") | .remotePort" $WORK/create.json)" = "21000" ]'
check "subdominio duplicado → 409" '[ "$(api POST /machines -o /dev/null -w "%{http_code}" -d "{\"name\":\"otra\",\"services\":[{\"name\":\"x\",\"type\":\"http\",\"localPort\":80,\"subdomain\":\"panel-clinica\"}]}")" = "409" ]'
check "la máquina fallida no quedó registrada (transacción)" '[ "$(api GET /machines | jq length)" = "1" ]'

# Certificado autofirmado para el modo https "local" (el TLS termina en la máquina)
mkdir -p "$WORK/m1/certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=panel-clinica.test.local" \
  -keyout "$WORK/m1/certs/privkey.pem" -out "$WORK/m1/certs/fullchain.pem" >/dev/null 2>&1
jq -r .frpcToml "$WORK/create.json" > "$WORK/m1/frpc.toml"
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & FRPC1=$!; PIDS+=($FRPC1)

echo "3. Conexión y tráfico"
check "la máquina aparece en línea" 'wait_for "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"'
online_services() { api GET "/machines/$ID" | jq '[.services[]|select(.status=="online")]|length'; }
check "sus 3 servicios en línea" 'wait_for "[ \$(online_services) = 3 ]"'
check "HTTP por subdominio llega al servicio local" '[ "$(curl -s -H "Host: web-$ID.test.local" http://127.0.0.1:18080/)" = "hola-desde-la-maquina" ]'
check "TCP por puerto remoto llega al servicio local" '[ "$(curl -s http://127.0.0.1:21000/)" = "hola-desde-la-maquina" ]'
check "HTTPS por SNI llega al servicio local" '[ "$(curl -sk --noproxy "*" --resolve panel-clinica.test.local:18443:127.0.0.1 https://panel-clinica.test.local:18443/)" = "hola-desde-la-maquina" ]'
check "el certificado lo presenta la máquina, no frps" 'echo | openssl s_client -connect 127.0.0.1:18443 -servername panel-clinica.test.local 2>/dev/null | grep -q "CN *= *panel-clinica.test.local"'
check "se registró el login con hostname y versión" '[ "$(api GET /machines/$ID | jq -r .lastLogin.version)" = "$FRP_VERSION" ]'

echo "4. Intentos no autorizados"
cat > "$WORK/bad.toml" <<EOF
serverAddr = "127.0.0.1"
serverPort = 17000
user = "$ID"
auth.token = "$FRP_AUTH_TOKEN"
metadatas.token = "token-falso"
[[proxies]]
name = "web2"
type = "http"
localPort = 18999
subdomain = "robado"
EOF
BAD=$(start_frpc "$WORK/bad.toml"); PIDS+=($BAD)
check "token falso rechazado por el hub" 'wait_for "grep -q \"token inválido\" $WORK/bad.toml.log"'
kill $BAD 2>/dev/null

cat > "$WORK/rogue.toml" <<EOF
serverAddr = "127.0.0.1"
serverPort = 17000
user = "$ID"
auth.token = "$FRP_AUTH_TOKEN"
metadatas.token = "$TOKEN"
[[proxies]]
name = "intruso"
type = "http"
localPort = 18999
subdomain = "banco"
EOF
ROGUE=$(start_frpc "$WORK/rogue.toml"); PIDS+=($ROGUE)
check "servicio no registrado rechazado" 'wait_for "grep -q \"no está registrado\" $WORK/rogue.toml.log"'
check "el subdominio no autorizado no responde" '[ "$(curl -s -o /dev/null -w "%{http_code}" -H "Host: banco.test.local" http://127.0.0.1:18080/)" = "404" ]'
kill $ROGUE 2>/dev/null
check "eventos de rechazo registrados" '[ "$(api GET "/events?machine=$ID" | jq "[.[]|select(.kind|test(\"rechaz\"))]|length")" -ge 2 ]'

echo "5. Deshabilitar corta el tráfico al instante"
api PATCH /machines/$ID -d '{"enabled":false}' >/dev/null
http_blocked() { for i in 1 2 3; do r=$(curl -s -m 3 -H "Host: web-$ID.test.local" http://127.0.0.1:18080/); done; [ "$r" != "hola-desde-la-maquina" ]; }
check "tráfico HTTP bloqueado" 'http_blocked'
check "tráfico HTTPS bloqueado" '[ "$(curl -sk -m 3 --noproxy "*" --resolve panel-clinica.test.local:18443:127.0.0.1 https://panel-clinica.test.local:18443/)" != "hola-desde-la-maquina" ]'
check "la máquina deshabilitada es expulsada (latido rechazado)" 'wait_for_long "[ \"\$(api GET /machines/$ID | jq -r .online)\" = false ]"'
check "tráfico TCP bloqueado" '[ "$(curl -s -m 3 http://127.0.0.1:21000/)" != "hola-desde-la-maquina" ]'
api PATCH /machines/$ID -d '{"enabled":true}' >/dev/null
check "rehabilitada, frpc reconecta solo" 'wait_for_long "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"'
check "rehabilitada, el tráfico vuelve" 'wait_for "[ \"\$(curl -s -H \"Host: web-$ID.test.local\" http://127.0.0.1:18080/)\" = hola-desde-la-maquina ]"'

echo "6. Rotación de token"
NEW=$(api POST /machines/$ID/rotate-token | jq -r .token)
check "token nuevo distinto" '[ -n "$NEW" ] && [ "$NEW" != "$TOKEN" ]'
kill $FRPC1 2>/dev/null; sleep 1
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc2.log 2>&1 ) & OLD=$!; PIDS+=($OLD)
check "el token viejo ya no entra" 'wait_for "grep -q \"token inválido\" $WORK/m1/frpc2.log"'
kill $OLD 2>/dev/null
sed -i "s|^metadatas.token = .*|metadatas.token = \"$NEW\"|" "$WORK/m1/frpc.toml"
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc3.log 2>&1 ) & FRPC3=$!; PIDS+=($FRPC3)
check "el token nuevo conecta" 'wait_for "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"'

echo "7. Instaladores"
inst() { api POST /machines/$ID/installer -d "{\"platform\":\"$1\",\"token\":\"$2\",\"serverAddr\":\"${3:-127.0.0.1}\"}"; }
check "instalador con token incorrecto → 403" '[ "$(api POST /machines/$ID/installer -o /dev/null -w "%{http_code}" -d "{\"platform\":\"linux\",\"token\":\"falso\"}")" = "403" ]'
check "serverAddr inválido → 400" '[ "$(api POST /machines/$ID/installer -o /dev/null -w "%{http_code}" -d "{\"platform\":\"linux\",\"token\":\"$NEW\",\"serverAddr\":\"a;b\"}")" = "400" ]'
inst linux "$NEW" 10.1.2.3 > "$WORK/instalar.sh"
check "instalador Linux con sintaxis bash válida" 'bash -n "$WORK/instalar.sh"'
awk "/^cat > .*<<'IIT_FRPC_TOML'/{f=1;next} /^IIT_FRPC_TOML/{f=0} f" "$WORK/instalar.sh" > "$WORK/inst.toml"
check "incluye el archivo de accesos con ruta absoluta" 'grep -q "^includes = \[./etc/iit-frpc/accesos-$ID.toml.\]" "$WORK/inst.toml"'
# /etc/iit-frpc no existe en este equipo: se apunta el include a una carpeta que sí existe para validar
sed -i "s|/etc/iit-frpc/|$WORK/|" "$WORK/inst.toml"
check "la configuración incrustada es válida para frpc" '"$FRP_DIR/frpc" verify -c "$WORK/inst.toml" >/dev/null'
check "usa la dirección de servidor indicada" 'grep -q "serverAddr = \"10.1.2.3\"" "$WORK/inst.toml"'
check "lleva el token de la máquina y el token global" 'grep -q "$NEW" "$WORK/inst.toml" && grep -q "auth.token" "$WORK/inst.toml"'
inst windows "$NEW" > "$WORK/instalar.ps1"
check "instalador Windows generado" 'grep -q "Register-ScheduledTask" "$WORK/instalar.ps1"'

echo "8. Alertas"
hooks() { jq -r 'select(.machine.id == "'"$ID"'" or .machine == null) | .type' "$WORK/hooks.log" 2>/dev/null | paste -sd' '; }
api PUT /alerts/settings -d '{"graceSeconds":2,"webhooks":["http://127.0.0.1:19600/alertas"]}' >/dev/null
check "webhook ftp:// rechazado" '[ "$(api PUT /alerts/settings -o /dev/null -w "%{http_code}" -d "{\"webhooks\":[\"ftp://x\"]}")" = "400" ]'
check "prueba de alertas llega al webhook" '[ "$(api POST /alerts/test | jq -r ".results[0].ok")" = "true" ] && grep -q "\"type\":\"test\"" "$WORK/hooks.log"'
: > "$WORK/hooks.log"
kill $FRPC3 2>/dev/null
check "caída de la máquina → alerta machine_offline" 'wait_for_long "hooks | grep -q machine_offline"'
check "la alerta trae el texto en español" 'jq -r "select(.type==\"machine_offline\") | .text" "$WORK/hooks.log" | grep -q "sin conexión"'
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc4.log 2>&1 ) & FRPC4=$!; PIDS+=($FRPC4)
check "reconexión → alerta machine_online con tiempo caída" 'wait_for_long "hooks | grep -q machine_online" && [ "$(jq -r "select(.type==\"machine_online\") | .downtimeSeconds" "$WORK/hooks.log")" -ge 2 ]'
: > "$WORK/hooks.log"
kill $FRPC4 2>/dev/null; sleep 0.5
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc5.log 2>&1 ) & FRPC5=$!; PIDS+=($FRPC5)
wait_for "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"; sleep 3
check "corte breve (menor que la gracia) no alerta" '[ -z "$(hooks)" ]'
api PATCH /machines/$ID -d '{"alerts":false}' >/dev/null
kill $FRPC5 2>/dev/null; sleep 5
check "máquina con alertas apagadas no alerta" '[ -z "$(hooks)" ]'
api PATCH /machines/$ID -d '{"alerts":true}' >/dev/null
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc6.log 2>&1 ) & FRPC6=$!; PIDS+=($FRPC6)
wait_for_long "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"

echo "9. IA (Claude API simulada)"
TG=http://127.0.0.1:19800
say() { jq -n --arg t "$2" '{text:$t}' | api POST "/ai/conversations/$1/messages" --data @- ; }
tool() { jq -nc --arg n "$1" --argjson i "$2" '"@tool " + $n + " " + ($i|tojson)' | jq -r .; }
check "sin configurar, el chat responde 409" '[ "$(api POST /ai/conversations/general/messages -o /dev/null -w "%{http_code}" -d "{\"text\":\"hola\"}")" = "409" ]'
check "clave de API inválida → 400" '[ "$(api PUT /ai/settings -o /dev/null -w "%{http_code}" -d "{\"apiKey\":\"abc\"}")" = "400" ]'
api PUT /ai/settings -d '{"enabled":true,"apiKey":"sk-ant-api03-PRUEBA-0123456789abcdefghij","analyzeAlerts":true}' >/dev/null
check "la clave se devuelve enmascarada" '[ "$(api GET /ai/settings | jq -r .apiKeyMasked)" = "sk-ant-…ghij" ]'

# servicios para la IA: ssh y una API de la máquina; nueva configuración de frpc con el token vigente
api POST /machines/$ID/services -d '{"name":"ssh","type":"tcp","localPort":18022}' >/dev/null
api POST /machines/$ID/services -d '{"name":"api","type":"tcp","localPort":19700}' >/dev/null
api POST /machines/$ID/installer -d "{\"platform\":\"toml\",\"token\":\"$NEW\"}" > "$WORK/m1/frpc.toml"
kill $FRPC6 2>/dev/null; sleep 0.5
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc7.log 2>&1 ) & FRPC7=$!; PIDS+=($FRPC7)
wait_for "[ \"\$(api GET /machines/$ID | jq \"[.services[]|select(.status==\\\"online\\\")]|length\")\" -ge 5 ]"
api GET /ai/ssh-key | jq -r .publicKey > "$WORK/authorized_keys"
check "el hub genera su clave SSH" 'grep -q "^ssh-ed25519 " "$WORK/authorized_keys"'

check "alcance: servicio inexistente → 400" '[ "$(api PUT /machines/$ID/ai-scope -o /dev/null -w "%{http_code}" -d "{\"enabled\":true,\"http\":[{\"id\":\"x\",\"service\":\"nada\",\"path\":\"/\"}]}")" = "400" ]'
check "alcance: comandos sin SSH → 400" '[ "$(api PUT /machines/$ID/ai-scope -o /dev/null -w "%{http_code}" -d "{\"enabled\":true,\"commands\":[{\"id\":\"u\",\"command\":\"uptime\"}]}")" = "400" ]'
jq -n --arg u "$(whoami)" --arg f "$WORK/ssh-accion" '{enabled:true, context:"Equipo de pruebas", ssh:{service:"ssh",user:$u},
  http:[{id:"inicio",service:"web",method:"GET",path:"/",mode:"read"},
        {id:"encender",service:"api",method:"POST",path:"/luz",headers:{"Authorization":"Bearer SECRETO-123"},body:"{\"entity_id\":\"{entidad}\"}",mode:"read"}],
  commands:[{id:"uptime",command:"uptime",mode:"read"},{id:"marcar",command:("touch " + $f),mode:"action"}]}' > "$WORK/scope.json"
api PUT /machines/$ID/ai-scope --data @"$WORK/scope.json" > "$WORK/scope.out"
check "un POST declarado lectura queda como acción" '[ "$(jq -r ".http[1].mode" "$WORK/scope.out")" = "action" ]'
check "las cabeceras secretas se devuelven enmascaradas" '[ "$(jq -r ".http[1].headers.Authorization" "$WORK/scope.out")" = "********" ]'

check "chat general usa listar_maquinas" 'say general "$(tool listar_maquinas "{}")" | jq -r .reply | grep -q "$ID"'
check "lectura HTTP por el túnel" 'say m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"inicio\",\"motivo\":\"ver\"}")" | jq -r .reply | grep -q "hola-desde-la-maquina"'
say m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"encender\",\"parametros\":{\"entidad\":\"light.sala\"},\"motivo\":\"prueba\"}")" > "$WORK/r.json"
AID=$(jq -r '.actions[-1].id' "$WORK/r.json")
check "una acción queda pendiente y NO se ejecuta" '[ "$(jq -r ".actions[-1].status" "$WORK/r.json")" = "pendiente" ] && [ ! -s "$WORK/machine.log" ]'
check "parámetro con inyección rechazado" 'say m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"encender\",\"parametros\":{\"entidad\":\"x\\\"; rm -rf /\"},\"motivo\":\"x\"}")" | jq -r .reply | grep -q "ERROR el parámetro"'
check "chat de máquina no opera sobre otra" 'say m-$ID "$(tool estado_maquina "{\"maquina_id\":\"otra\"}")" | jq -r .reply | grep -q "solo puede operar"'
check "comando fuera del alcance rechazado" 'say m-$ID "$(tool ejecutar_comando "{\"maquina_id\":\"$ID\",\"comando_id\":\"rm\",\"motivo\":\"x\"}")" | jq -r .reply | grep -q "no está en el alcance"'
check "aprobar ejecuta la acción en la máquina" '[ "$(api POST /ai/actions/$AID/approve | jq -r .action.status)" = "ejecutada" ] && grep -q "light.sala" "$WORK/machine.log"'
check "la máquina recibió la cabecera secreta" 'grep -q "Bearer SECRETO-123" "$WORK/machine.log"'
check "el secreto nunca llegó a Claude" '! grep -q "SECRETO-123" "$WORK/claude.log"'
check "doble aprobación → 409" '[ "$(api POST /ai/actions/$AID/approve -o /dev/null -w "%{http_code}")" = "409" ]'
check "la IA recibe el resultado aprobado" 'api GET /ai/conversations/m-$ID | jq -r ".messages[-1].text" | grep -q "ENTENDIDO"'
say m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"encender\",\"parametros\":{\"entidad\":\"light.patio\"},\"motivo\":\"prueba\"}")" > "$WORK/r.json"
RID=$(jq -r '.actions[-1].id' "$WORK/r.json")
check "rechazar no ejecuta" '[ "$(api POST /ai/actions/$RID/reject | jq -r .action.status)" = "rechazada" ] && ! grep -q "light.patio" "$WORK/machine.log"'
if [ $SSHD = 1 ]; then
  check "SSH de lectura por el túnel" 'say m-$ID "$(tool ejecutar_comando "{\"maquina_id\":\"$ID\",\"comando_id\":\"uptime\",\"motivo\":\"carga\"}")" | jq -r .reply | grep -q "load average"'
  say m-$ID "$(tool ejecutar_comando "{\"maquina_id\":\"$ID\",\"comando_id\":\"marcar\",\"motivo\":\"prueba\"}")" > "$WORK/r.json"
  SID=$(jq -r '.actions[-1].id' "$WORK/r.json")
  check "acción SSH pendiente no se ejecuta" '[ ! -e "$WORK/ssh-accion" ]'
  check "acción SSH aprobada se ejecuta" '[ "$(api POST /ai/actions/$SID/approve | jq -r .action.status)" = "ejecutada" ] && [ -e "$WORK/ssh-accion" ]'
else
  echo "  - (pruebas SSH omitidas: requieren sshd y root)"
fi
api PUT /machines/$ID/ai-scope -d '{"enabled":false}' >/dev/null
check "alcance desactivado bloquea consultas" 'say m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"inicio\",\"motivo\":\"ver\"}")" | jq -r .reply | grep -q "no está habilitada"'
check "las peticiones a Claude fueron válidas (sin 400)" '! grep -q "\"error\"" "$WORK/claude.log"'

# diagnóstico automático de alertas
: > "$WORK/hooks.log"
kill $FRPC7 2>/dev/null
check "caída → alerta + diagnóstico de la IA" 'wait_for_long "grep -q ai_analysis \"$WORK/hooks.log\""'
( cd "$WORK/m1" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc8.log 2>&1 ) & PIDS+=($!)
wait_for_long "[ \"\$(api GET /machines/$ID | jq -r .online)\" = true ]"

# bot de Telegram (simulado)
api PUT /alerts/settings -d '{"telegram":{"botToken":"123456789:AAEhBOweik6ad6PsVkwxyz0123456789ABCD","chatId":"4242"}}' >/dev/null
api PUT /ai/settings -d '{"telegramBot":true}' >/dev/null
tg_sent() { curl -s $TG/__sent | jq -r '.[] | select(.method=="sendMessage") | .text'; }
curl -s -X POST $TG/__push -d '{"message":{"message_id":1,"chat":{"id":4242},"text":"/estado"}}' >/dev/null
check "Telegram /estado responde" 'wait_for_long "tg_sent | grep -q \"en línea\""'
N=$(curl -s $TG/__sent | jq length)
curl -s -X POST $TG/__push -d '{"message":{"message_id":2,"chat":{"id":999},"text":"hola"}}' >/dev/null
sleep 3
check "Telegram ignora chats no autorizados" '[ "$(curl -s $TG/__sent | jq length)" = "$N" ] && api GET "/events?limit=40" | jq -r ".[].kind" | grep -q telegram_no_autorizado'
T=$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"encender\",\"parametros\":{\"entidad\":\"light.tg\"},\"motivo\":\"tg\"}")
api PUT /machines/$ID/ai-scope --data @"$WORK/scope.json" >/dev/null
jq -n --arg t "$T" '{message:{message_id:3,chat:{id:4242},text:$t}}' | curl -s -X POST $TG/__push --data @- >/dev/null
check "Telegram envía botones para aprobar" 'wait_for_long "curl -s $TG/__sent | jq -e \".[] | select(.reply_markup.inline_keyboard[0][0].callback_data? // \\\"\\\" | startswith(\\\"ap:\\\"))\" >/dev/null"'
TID=$(curl -s $TG/__sent | jq -r '[.[] | .reply_markup.inline_keyboard[0][0].callback_data? // empty][-1]' | cut -d: -f2)
curl -s -X POST $TG/__push -d "{\"callback_query\":{\"id\":\"cb1\",\"data\":\"ap:$TID\",\"message\":{\"message_id\":9,\"chat\":{\"id\":4242}}}}" >/dev/null
check "aprobar desde Telegram ejecuta la acción" 'wait_for_long "grep -q light.tg \"$WORK/machine.log\""'
api PUT /ai/settings -d '{"telegramBot":false}' >/dev/null

echo "10. Servicios privados (stcp): SSH/RDP sin puerto público"
# Base con el esquema anterior (sin stcp): la migración conserva los datos y admite el tipo nuevo
cat > "$WORK/migra.js" <<'JS'
const { DatabaseSync } = require('node:sqlite');
const old = new DatabaseSync(process.argv[2]);
old.exec(`CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, client TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER,
  last_client_address TEXT, last_hostname TEXT, last_os TEXT, last_arch TEXT, last_version TEXT);
CREATE TABLE services (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE, name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('http','https','tcp')), local_ip TEXT NOT NULL DEFAULT '127.0.0.1', local_port INTEGER NOT NULL,
  subdomain TEXT UNIQUE, remote_port INTEGER UNIQUE, tls_mode TEXT, created_at INTEGER NOT NULL, UNIQUE (machine_id, name));
INSERT INTO machines (id, name, token_hash, created_at, updated_at) VALUES ('vieja', 'Vieja', 'x', 1, 1);
INSERT INTO services (machine_id, name, type, local_port, subdomain, created_at) VALUES ('vieja', 'web', 'http', 80, 'web-vieja', 1);`);
old.close();
const s = require(process.argv[3]).open(process.argv[2]);
s.createService('vieja', { name: 'ssh', type: 'stcp', localIp: '127.0.0.1', localPort: 22, secret: 'k' });
const svcs = s.servicesOf('vieja');
if (svcs.length !== 2 || svcs.find((x) => x.name === 'web').subdomain !== 'web-vieja') throw new Error('servicios perdidos');
s.createAccess(svcs.find((x) => x.type === 'stcp').id, 'vieja', 6022);
s.deleteMachine('vieja');
if (s.listAccess().length) throw new Error('accesos huérfanos');
require(process.argv[3]).open(process.argv[2]); // segunda apertura: la migración no se repite
JS
node --disable-warning=ExperimentalWarning "$WORK/migra.js" "$WORK/vieja.db" "$ROOT/api/src/db.js" 2>"$WORK/migra.log"; MIG=$?
check "migración de una base anterior conserva los servicios y admite stcp" '[ $MIG = 0 ] || { cat "$WORK/migra.log"; false; }'
frps_ports() { lsof -nP -a -p "$FRPS_PID" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}' | sort -u | paste -sd' '; }
PORTS_BEFORE=$(frps_ports)

api POST /machines -d '{"name":"Servidor privado","services":[{"name":"ssh","type":"stcp","localPort":18999}]}' > "$WORK/own.json"
OWN=$(jq -r .machine.id "$WORK/own.json")
check "servicio privado sin dirección pública" '[ "$(jq -r ".machine.services[0].publicUrl" "$WORK/own.json")" = "null" ] && [ "$(jq -r ".machine.services[0].private" "$WORK/own.json")" = "true" ]'
check "el frpc.toml del dueño no lleva la clave" '! jq -r .frpcToml "$WORK/own.json" | grep -qi secretkey'
mkdir -p "$WORK/own" "$WORK/vis" "$WORK/int"
jq -r .frpcToml "$WORK/own.json" > "$WORK/own/frpc.toml"
( cd "$WORK/own" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & OWNPID=$!; PIDS+=($OWNPID)

api POST /machines -d '{"name":"Puesto tecnico"}' > "$WORK/vis.json"
VIS=$(jq -r .machine.id "$WORK/vis.json")
jq -r .frpcToml "$WORK/vis.json" > "$WORK/vis/frpc.toml"
( cd "$WORK/vis" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & VISPID=$!; PIDS+=($VISPID)
check "frpc arranca aunque aún no exista el archivo de accesos" 'wait_for "[ \"\$(api GET /machines/$VIS | jq -r .online)\" = true ]"'
check "el servicio privado queda activo en frps" 'wait_for "[ \"\$(api GET /machines/$OWN | jq -r .services[0].status)\" = online ]"'

check "acceso a la misma máquina → 400" '[ "$(api POST /access -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$OWN\",\"service\":\"ssh\",\"visitor\":\"$OWN\"}")" = "400" ]'
check "acceso a un servicio no privado → 400" '[ "$(api POST /access -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$ID\",\"service\":\"web\",\"visitor\":\"$VIS\"}")" = "400" ]'
api POST /access -d "{\"machine\":\"$OWN\",\"service\":\"ssh\",\"visitor\":\"$VIS\"}" > "$WORK/acc.json"
ACC=$(jq -r .id "$WORK/acc.json"); BP=$(jq -r .bindPort "$WORK/acc.json")
check "acceso otorgado con puerto local sugerido" '[ "$BP" = "6100" ]'
check "acceso duplicado → 409" '[ "$(api POST /access -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$OWN\",\"service\":\"ssh\",\"visitor\":\"$VIS\"}")" = "409" ]'
check "el panel muestra quién tiene acceso y a qué" '[ "$(api GET /machines/$OWN | jq -r ".services[0].access[0].visitor")" = "$VIS" ] && [ "$(api GET /machines/$VIS | jq -r ".visits[0].bindPort")" = "6100" ]'

api GET /machines/$VIS/accesos.toml > "$WORK/vis/accesos-$VIS.toml"
check "archivo de accesos válido con la clave" 'grep -q "^secretKey = " "$WORK/vis/accesos-$VIS.toml" && "$FRP_DIR/frpc" verify -c "$WORK/vis/frpc.toml" >/dev/null'
kill $VISPID 2>/dev/null; sleep 0.5
( cd "$WORK/vis" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc2.log 2>&1 ) & VISPID=$!; PIDS+=($VISPID)
through() { curl -s -m 3 "http://127.0.0.1:$1/"; }
check "el dueño se reconecta solo para aplicar el acceso" 'wait_for_long "api GET \"/events?machine=$OWN\" | jq -r \".[].kind\" | grep -q reconexion"'
check "el visitante autorizado llega al servicio privado" 'wait_for_long "[ \"\$(through 6100)\" = hola-desde-la-maquina ]"'
check "frps no abrió ningún puerto nuevo para el servicio privado" '[ -n "$PORTS_BEFORE" ] && [ "$(frps_ports)" = "$PORTS_BEFORE" ]'

# Otra máquina registrada que consiguió la clave pero no tiene acceso
api POST /machines -d '{"name":"Intruso"}' > "$WORK/int.json"
INT=$(jq -r .machine.id "$WORK/int.json")
jq -r .frpcToml "$WORK/int.json" > "$WORK/int/frpc.toml"
sed "s/^bindPort = .*/bindPort = 6200/" "$WORK/vis/accesos-$VIS.toml" > "$WORK/int/accesos-$INT.toml"
( cd "$WORK/int" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & INTPID=$!; PIDS+=($INTPID)
wait_for "grep -q \"start visitor success\" $WORK/int/frpc.log"
check "una máquina sin acceso no entra aunque tenga la clave" 'sleep 1; [ "$(through 6200)" != hola-desde-la-maquina ]'
kill $INTPID 2>/dev/null

api GET /machines/$VIS/accesos/linux > "$WORK/accesos.sh"
check "script de accesos Linux con sintaxis válida" 'bash -n "$WORK/accesos.sh" && grep -q "bindPort = 6100" "$WORK/accesos.sh"'
check "script de accesos Windows con BOM" '[ "$(api GET /machines/$VIS/accesos/windows | head -c 3 | od -An -tx1 | tr -d " ")" = "efbbbf" ]'
check "archivo .rdp apunta al puerto local" 'api GET "/access/$ACC/rdp?user=admin" | grep -q "full address:s:127.0.0.1:6100"'
VTOKEN=$(jq -r .token "$WORK/vis.json")
api POST /machines/$VIS/installer -d "{\"platform\":\"linux\",\"token\":\"$VTOKEN\"}" > "$WORK/vis-inst.sh"
check "el instalador del visitante trae sus accesos" 'bash -n "$WORK/vis-inst.sh" && grep -q "IIT_ACCESOS" "$WORK/vis-inst.sh" && grep -q "serverUser = \"$OWN\"" "$WORK/vis-inst.sh"'

api POST /machines/$OWN/services/ssh/rotate-secret >/dev/null
check "rotar la clave corta el acceso con el archivo viejo" 'wait_for_long "[ \"\$(through 6100)\" != hola-desde-la-maquina ]"'
api GET /machines/$VIS/accesos.toml > "$WORK/vis/accesos-$VIS.toml"
kill $VISPID 2>/dev/null; sleep 0.5
( cd "$WORK/vis" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc3.log 2>&1 ) & VISPID=$!; PIDS+=($VISPID)
check "con el archivo nuevo vuelve a entrar" 'wait_for_long "[ \"\$(through 6100)\" = hola-desde-la-maquina ]"'

api DELETE /access/$ACC >/dev/null
check "revocar el acceso lo corta" 'wait_for_long "[ \"\$(through 6100)\" != hola-desde-la-maquina ]"'
check "eventos de acceso registrados" '[ "$(api GET "/events?machine=$OWN" | jq "[.[]|select(.kind|test(\"acceso_|clave_rotada\"))]|length")" -ge 3 ]'

kill $OWNPID $VISPID 2>/dev/null
for m in $OWN $VIS $INT; do api DELETE /machines/$m >/dev/null; done
check "eliminar máquinas borra sus accesos" '[ "$(api GET /access | jq length)" = 0 ]'

echo "11. Usuarios, roles y clientes"
# sapi <usuario> <método> <ruta> [curl args]: petición con la cookie de sesión de ese usuario
sapi() { local jar="$WORK/$1.jar" m="$2" p="$3"; shift 3; curl -s -b "$jar" -c "$jar" -X "$m" -H "Content-Type: application/json" -H "X-Requested-With: iit-panel" "$API$p" "$@"; }
scode() { local jar="$WORK/$1.jar" m="$2" p="$3"; shift 3; curl -s -o /dev/null -w "%{http_code}" -b "$jar" -c "$jar" -X "$m" -H "Content-Type: application/json" -H "X-Requested-With: iit-panel" "$API$p" "$@"; }
login() { jq -n --arg u "$2" --arg p "$3" --arg c "${4:-}" '{username:$u,password:$p} + (if $c != "" then {code:$c} else {} end)' | sapi "$1" POST /auth/login --data @-; }
totp() { node -e "console.log(require('$ROOT/api/src/auth.js').totpCode(process.argv[1], Date.now() + Number(process.argv[2] || 0)))" "$1" "${2:-0}"; }

api POST /machines -d '{"name":"Recepcion","client":"Hotel Sur"}' > "$WORK/hotel.json"
HOT=$(jq -r .machine.id "$WORK/hotel.json")
check "el cliente nuevo se crea al registrar la máquina" '[ "$(api GET /clients | jq -r ".[] | select(.name==\"Hotel Sur\") | .machines")" = 1 ]'
check "las máquinas existentes quedaron enlazadas a su cliente" '[ "$(api GET /machines/$ID | jq -r .clientId)" = "clinica-norte" ]'

check "sin usuarios, el panel pide crear el administrador" '[ "$(curl -s $API/auth/state | jq -r .needsSetup)" = true ]'
check "crear administrador con token incorrecto → 403" '[ "$(scode admin POST /auth/setup -d "{\"adminToken\":\"malo\",\"username\":\"jairo\",\"password\":\"clave-admin-segura-1\"}")" = 403 ]'
check "primer administrador creado con el ADMIN_TOKEN" '[ "$(sapi admin POST /auth/setup -d "{\"adminToken\":\"$ADMIN_TOKEN\",\"username\":\"jairo\",\"name\":\"Jairo\",\"password\":\"clave-admin-segura-1\"}" | jq -r .user.role)" = admin ]'
check "no se puede repetir la creación inicial" '[ "$(scode otro POST /auth/setup -d "{\"adminToken\":\"$ADMIN_TOKEN\",\"username\":\"x\",\"password\":\"clave-admin-segura-1\"}")" = 409 ]'
check "la cookie de sesión es HttpOnly y SameSite=Strict" 'curl -s -i -X POST -H "Content-Type: application/json" $API/auth/login -d "{\"username\":\"jairo\",\"password\":\"clave-admin-segura-1\"}" | grep -i "^set-cookie" | grep -qi "httponly.*samesite=strict"'
check "con sesión, cambios sin X-Requested-With → 403 (CSRF)" '[ "$(curl -s -o /dev/null -w "%{http_code}" -b "$WORK/admin.jar" -X POST -H "Content-Type: application/json" $API/clients -d "{\"name\":\"X\"}")" = 403 ]'

sapi admin POST /users -d '{"username":"tec1","name":"Técnico Uno","role":"tecnico","clients":["clinica-norte"]}' > "$WORK/tec.json"
TECPW=$(jq -r .tempPassword "$WORK/tec.json")
check "técnico creado con contraseña temporal" '[ ${#TECPW} -ge 14 ]'
check "contraseña corta rechazada" '[ "$(scode admin POST /users -d "{\"username\":\"corta\",\"role\":\"admin\",\"password\":\"123\"}")" = 400 ]'
sapi admin POST /users -d '{"username":"hotel","name":"Gerencia Hotel","role":"cliente","client":"hotel-sur","password":"clave-hotel-inicial"}' >/dev/null

check "primer ingreso del técnico exige cambiar la contraseña" '[ "$(login tec1 tec1 "$TECPW" | jq -r .user.mustChangePassword)" = true ] && [ "$(scode tec1 GET /machines)" = 403 ]'
sapi tec1 POST /auth/password -d "{\"current\":\"$TECPW\",\"password\":\"clave-tecnico-nueva-1\"}" >/dev/null
check "tras cambiarla, el técnico entra" '[ "$(scode tec1 GET /machines)" = 200 ]'
check "el técnico solo ve las máquinas de sus clientes" '[ "$(sapi tec1 GET /machines | jq -r "[.[].id] | join(\",\")")" = "$ID" ]'
check "máquina de otro cliente → 404 (no sabe que existe)" '[ "$(scode tec1 GET /machines/$HOT)" = 404 ] && [ "$(scode tec1 PATCH /machines/$HOT -d "{\"enabled\":false}")" = 404 ]'
check "el técnico no administra alertas, IA ni usuarios" '[ "$(scode tec1 GET /alerts/settings)" = 403 ] && [ "$(scode tec1 GET /ai/settings)" = 403 ] && [ "$(scode tec1 GET /users)" = 403 ]'
check "el técnico no registra máquinas en clientes ajenos" '[ "$(scode tec1 POST /machines -d "{\"name\":\"x\",\"client\":\"Hotel Sur\"}")" = 403 ] && [ "$(scode tec1 POST /machines -d "{\"name\":\"x\"}")" = 400 ]'
sapi tec1 POST /machines -d '{"name":"Camaras","client":"Clínica Norte"}' > "$WORK/tecm.json"
TM=$(jq -r .machine.id "$WORK/tecm.json")
check "el técnico registra en su cliente y queda auditado" '[ "$(api GET "/events?machine=$TM" | jq -r ".[] | select(.kind==\"registrada\") | .actor")" = tec1 ]'
check "el técnico solo ve eventos de sus máquinas" '[ "$(sapi tec1 GET "/events?limit=200" | jq "[.[] | select(.machine_id != \"$ID\" and .machine_id != \"$TM\")] | length")" = 0 ]'

echo "11b. Grupos (v2.0): nivel por encima de los clientes"
check "versión 2.x en el resumen y en health" '[[ "$(api GET /summary | jq -r .version)" == 2.* ]] && [ "$(curl -s $API/health | jq -r .version)" = "$(api GET /summary | jq -r .version)" ]'
check "grupo con color inválido → 400" '[ "$(scode admin POST /groups -d "{\"name\":\"X\",\"color\":\"rojo\"}")" = 400 ] && [ "$(scode admin POST /groups -d "{\"name\":\"  \"}")" = 400 ]'
check "crear grupo (id sin acentos)" '[ "$(sapi admin POST /groups -d "{\"name\":\"Clínicas\",\"color\":\"#A78BFA\"}" | jq -r ".id + \" \" + .color")" = "clinicas #a78bfa" ]'
check "nombre de grupo repetido (sin distinguir mayúsculas) → 409" '[ "$(scode admin POST /groups -d "{\"name\":\"CLÍNICAS\"}")" = 409 ]'
sapi admin POST /groups -d '{"name":"Hoteles","color":"#fbbf24"}' >/dev/null
check "asignar el grupo a un cliente" '[ "$(sapi admin PATCH /clients/clinica-norte -d "{\"groupId\":\"clinicas\"}" | jq -r .group_id)" = clinicas ] && [ "$(api GET /clients | jq -r ".[] | select(.id==\"clinica-norte\") | .group_id")" = clinicas ]'
check "grupo inexistente → 400 y el cliente no cambia" '[ "$(scode admin PATCH /clients/hotel-sur -d "{\"groupId\":\"no-existe\"}")" = 400 ] && [ "$(api GET /clients | jq -r ".[] | select(.id==\"hotel-sur\") | .group_id")" = null ]'
check "crear cliente directamente en un grupo" '[ "$(sapi admin POST /clients -d "{\"name\":\"Hotel Norte\",\"groupId\":\"hoteles\"}" | jq -r .group_id)" = hoteles ]'
sapi admin PATCH /clients/hotel-sur -d '{"groupId":"hoteles"}' >/dev/null
check "el grupo cuenta sus clientes y máquinas" '[ "$(api GET /groups | jq -r ".[] | select(.id==\"clinicas\") | \"\(.clients) \(.machines)\"")" = "1 2" ] && [ "$(api GET /groups | jq -r ".[] | select(.id==\"hoteles\") | .clients")" = 2 ]'
check "renombrar un cliente no le quita el grupo" '[ "$(sapi admin PATCH /clients/hotel-sur -d "{\"name\":\"Hotel Sur\"}" | jq -r .group_id)" = hoteles ]'
check "el técnico solo ve los grupos de sus clientes" '[ "$(sapi tec1 GET /groups | jq -r "[.[].id] | join(\",\")")" = clinicas ]'
check "el técnico no administra grupos ni mueve clientes" '[ "$(scode tec1 POST /groups -d "{\"name\":\"Mio\"}")" = 403 ] && [ "$(scode tec1 PATCH /groups/clinicas -d "{\"name\":\"Mio\"}")" = 403 ] && [ "$(scode tec1 PATCH /clients/clinica-norte -d "{\"groupId\":null}")" = 403 ]'
check "/auth/me trae el grupo de cada cliente" '[ "$(sapi tec1 GET /auth/me | jq -r ".clients[0].groupId")" = clinicas ]'
# Mover una máquina de cliente (detalle de la máquina, v2.0.2): con eso cambia de grupo
MV=$(api POST /machines -d '{"name":"Movil","client":"Hotel Sur"}' | jq -r .machine.id)
check "el admin mueve una máquina a otro cliente (y queda en su grupo)" '[ "$(sapi admin PATCH /machines/$MV -d "{\"clientId\":\"clinica-norte\"}" | jq -r .clientId)" = clinica-norte ] && [ "$(api GET "/events?machine=$MV" | jq -r "[.[] | select(.kind==\"cliente_cambiado\")] | length")" = 1 ]'
check "al moverla a su cliente, el técnico ya la ve" '[ "$(scode tec1 GET /machines/$MV)" = 200 ]'
check "el técnico no la mueve a un cliente ajeno ni la deja sin cliente" '[ "$(scode tec1 PATCH /machines/$MV -d "{\"clientId\":\"hotel-sur\"}")" = 404 ] && [ "$(scode tec1 PATCH /machines/$MV -d "{\"client\":\"\"}")" = 400 ] && [ "$(api GET /machines/$MV | jq -r .clientId)" = clinica-norte ]'
check "el admin la deja sin cliente y el técnico deja de verla" '[ "$(sapi admin PATCH /machines/$MV -d "{\"client\":\"\"}" | jq -r .clientId)" = null ] && [ "$(scode tec1 GET /machines/$MV)" = 404 ]'
api DELETE /machines/$MV >/dev/null
check "reordenar grupos con position" 'sapi admin PATCH /groups/hoteles -d "{\"position\":0}" >/dev/null && [ "$(api GET /groups | jq -r "[.[].id] | join(\",\")")" = "hoteles,clinicas" ]'
check "position inválida → 400" '[ "$(scode admin PATCH /groups/hoteles -d "{\"position\":-1}")" = 400 ]'
check "borrar un grupo deja a sus clientes sin grupo (no borra clientes ni máquinas)" '[ "$(scode admin DELETE /groups/hoteles)" = 200 ] && [ "$(api GET /clients | jq -r ".[] | select(.id==\"hotel-sur\") | .group_id")" = null ] && [ "$(api GET /machines/$HOT | jq -r .id)" = "$HOT" ]'
check "eventos de grupos auditados" '[ "$(api GET "/events?limit=200" | jq "[.[] | select(.kind|test(\"grupo_|cliente_grupo\"))] | length")" -ge 4 ]'
sapi admin DELETE /clients/hotel-norte >/dev/null

# IA: el chat general del técnico solo ve sus máquinas; las aprobaciones quedan a su nombre
api PUT /machines/$ID/ai-scope --data @"$WORK/scope.json" >/dev/null
tsay() { jq -n --arg t "$3" '{text:$t}' | sapi "$1" POST "/ai/conversations/$2/messages" --data @- ; }
tsay tec1 general "$(tool listar_maquinas "{}")" > "$WORK/tai.json"
check "la IA del técnico no lista máquinas de otros clientes" 'jq -r .reply "$WORK/tai.json" | grep -q "$ID" && ! jq -r .reply "$WORK/tai.json" | grep -q "$HOT"'
check "la IA del técnico no consulta máquinas de otros clientes" 'tsay tec1 general "$(tool estado_maquina "{\"maquina_id\":\"$HOT\"}")" | jq -r .reply | grep -q "no existe la máquina"'
tsay tec1 m-$ID "$(tool consultar_http "{\"maquina_id\":\"$ID\",\"consulta_id\":\"encender\",\"parametros\":{\"entidad\":\"light.tec\"},\"motivo\":\"rol\"}")" > "$WORK/tr.json"
TAID=$(jq -r '.actions[-1].id' "$WORK/tr.json")
check "la aprobación queda a nombre del técnico" '[ "$(sapi tec1 POST /ai/actions/$TAID/approve | jq -r .action.decided_by)" = tec1 ] && grep -q light.tec "$WORK/machine.log"'

check "el cliente entra y ve solo sus equipos" '[ "$(login hotel hotel clave-hotel-inicial | jq -r .user.role)" = cliente ] && sapi hotel POST /auth/password -d "{\"current\":\"clave-hotel-inicial\",\"password\":\"clave-hotel-nueva-1\"}" >/dev/null && [ "$(sapi hotel GET /machines | jq -r "[.[].id] | join(\",\")")" = "$HOT" ]'
check "el cliente no ve datos internos (IA, accesos)" '[ "$(sapi hotel GET /machines/$HOT | jq "has(\"ai\")")" = false ] && [ "$(sapi hotel GET /summary | jq "has(\"ai\")")" = false ]'
check "el cliente es solo lectura" '[ "$(scode hotel PATCH /machines/$HOT -d "{\"enabled\":false}")" = 403 ] && [ "$(scode hotel POST /machines -d "{\"name\":\"y\",\"client\":\"Hotel Sur\"}")" = 403 ] && [ "$(scode hotel GET /ai/actions)" = 403 ]'
check "el cliente no ve máquinas de otros clientes" '[ "$(scode hotel GET /machines/$ID)" = 404 ]'

SECRET=$(sapi tec1 POST /auth/totp/setup | jq -r .secret)
check "activar 2FA exige un código válido" '[ "$(scode tec1 POST /auth/totp/enable -d "{\"code\":\"000000\"}")" = 400 ] && [ "$(sapi tec1 POST /auth/totp/enable -d "{\"code\":\"$(totp $SECRET)\"}" | jq -r .user.totp)" = true ]'
cp "$WORK/tec1.jar" "$WORK/vieja.jar"
sapi tec1 POST /auth/logout >/dev/null
check "cerrar sesión invalida la cookie" '[ "$(scode vieja GET /machines)" = 401 ]'
check "con 2FA, la contraseña sola no basta" '[ "$(login tec1 tec1 clave-tecnico-nueva-1 | jq -r .needCode)" = true ] && [ "$(scode tec1 GET /machines)" = 401 ]'
C30=$(totp $SECRET 30000)   # un solo cálculo: si se recalcula en el límite de los 30 s, el segundo código cambia
check "con contraseña y código, entra" '[ "$(login tec1 tec1 clave-tecnico-nueva-1 "$C30" | jq -r .user.username)" = tec1 ]'
check "un código ya usado no se acepta otra vez" '[ "$(login t2 tec1 clave-tecnico-nueva-1 "$C30" | jq -r .error)" != null ]'

for i in 1 2 3 4 5; do login h2 hotel malamala-clave >/dev/null; done
check "5 intentos fallidos bloquean el usuario" '[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" $API/auth/login -d "{\"username\":\"hotel\",\"password\":\"clave-hotel-nueva-1\"}")" = 423 ]'
HID=$(sapi admin GET /users | jq -r '.[] | select(.username=="hotel") | .id')
sapi admin PATCH /users/$HID -d '{"enabled":true}' >/dev/null
check "el administrador desbloquea" '[ "$(login h3 hotel clave-hotel-nueva-1 | jq -r .user.username)" = hotel ]'
check "eventos de seguridad con su autor" '[ "$(api GET "/events?limit=200" | jq "[.[] | select(.kind==\"login_fallido\" and .actor==\"hotel\")] | length")" -ge 5 ]'

JID=$(sapi admin GET /users | jq -r '.[] | select(.username=="jairo") | .id')
check "el único administrador no puede quitarse el rol" '[ "$(scode admin PATCH /users/$JID -d "{\"role\":\"tecnico\",\"clients\":[]}")" = 400 ]'
check "no se elimina un cliente con máquinas" '[ "$(scode admin DELETE /clients/hotel-sur)" = 409 ]'
sapi admin PATCH /clients/hotel-sur -d '{"name":"Hotel Sur Plaza"}' >/dev/null
check "renombrar el cliente actualiza sus máquinas" '[ "$(api GET /machines/$HOT | jq -r .client)" = "Hotel Sur Plaza" ]'
TID=$(sapi admin GET /users | jq -r '.[] | select(.username=="tec1") | .id')
sapi admin PATCH /users/$TID -d '{"enabled":false}' >/dev/null
check "deshabilitar un usuario cierra su sesión" '[ "$(scode tec1 GET /machines)" = 401 ]'
for m in $HOT $TM; do api DELETE /machines/$m >/dev/null; done

echo "12. Instalación con código de un solo uso"
HUBURL="http://127.0.0.1:$PORT"
enroll() { curl -s -o /dev/null -w "%{http_code}" -H "Content-Type: application/json" "$API/enroll" -d "{\"code\":\"$1\",\"platform\":\"${2:-linux}\",\"hostname\":\"${3:-x}\"}"; }
check "solo el administrador genera códigos" '[ "$(scode h3 POST /enrollments -d "{}")" = 403 ] && [ "$(curl -s -o /dev/null -w "%{http_code}" $API/enrollments)" = 401 ]'
check "frps 127.0.0.1 con el hub abierto por la red: el código usa la IP del hub" '[ "$(api POST /enrollments -H "Host: 10.9.9.9:$PORT" -d "{\"serverAddr\":\"127.0.0.1\"}" | jq -r "[.serverAdjusted, .enrollment.serverAddr] | join(\" \")")" = "true 10.9.9.9" ]'
check "código para una máquina inexistente → 404" '[ "$(api POST /enrollments -o /dev/null -w "%{http_code}" -d "{\"machine\":\"no-existe\"}")" = 404 ]'
check "servicio inválido en el código → 400" '[ "$(api POST /enrollments -o /dev/null -w "%{http_code}" -d "{\"services\":[{\"name\":\"ssh\",\"type\":\"ftp\",\"localPort\":22}]}")" = 400 ]'
api POST /enrollments -d "{\"client\":\"clinica-norte\",\"minutes\":30,\"autoServices\":false,\"reuse\":false,\"services\":[{\"name\":\"ssh\",\"type\":\"stcp\",\"localPort\":22},{\"name\":\"web\",\"type\":\"http\",\"localPort\":18999}],\"visitor\":\"$ID\"}" > "$WORK/enr.json"
CODE=$(jq -r .code "$WORK/enr.json")
check "código de 12 caracteres con comandos para Windows y Linux" '[[ "$CODE" =~ ^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$ ]] && jq -r .commands.windows "$WORK/enr.json" | grep -qF "irm $HUBURL/i/$CODE/windows | iex" && jq -r .commands.linux "$WORK/enr.json" | grep -qF "curl -fsSL $HUBURL/i/$CODE/linux | sudo bash"'
check "el hub guarda solo el hash del código" '! grep -qa "${CODE//-/}" "$WORK"/hub.db*'
curl -s "$HUBURL/i/$CODE/linux" > "$WORK/boot.sh"
check "el arranque Linux es bash válido y no lleva el token" 'bash -n "$WORK/boot.sh" && grep -q "^CODE=.$CODE.$" "$WORK/boot.sh" && ! grep -q "metadatas" "$WORK/boot.sh"'
curl -s "$HUBURL/i/$CODE/windows" > "$WORK/boot.ps1"
check "el arranque Windows corre en un bloque sin exit (no cierra PowerShell)" 'head -1 "$WORK/boot.ps1" | grep -q "^& {" && ! grep -qw exit "$WORK/boot.ps1" && grep -q "/api/enroll" "$WORK/boot.ps1"'
# El arranque se ejecuta de verdad; "bash" e "id" falsos atrapan el instalador sin instalar nada en este equipo
mkdir -p "$WORK/fakebin" "$WORK/enr"
printf '#!/bin/sh\necho 0\n' > "$WORK/fakebin/id"
printf '#!/bin/sh\ncp "$1" "%s/canjeado.sh"\n' "$WORK" > "$WORK/fakebin/bash"
chmod +x "$WORK/fakebin/id" "$WORK/fakebin/bash"
PATH="$WORK/fakebin:$PATH" /bin/bash "$WORK/boot.sh" > "$WORK/boot.out" 2>&1 || true
EM=$(api GET /enrollments | jq -r '.[] | select(.status=="usado") | .usedMachine' | head -1)
check "el arranque canjea el código y recibe el instalador" '[ -s "$WORK/canjeado.sh" ] && head -1 "$WORK/canjeado.sh" | grep -q "^#!/usr/bin/env bash" && /bin/bash -n "$WORK/canjeado.sh"'
check "la máquina nueva queda en el cliente con el nombre del equipo" '[ "$(api GET /machines/$EM | jq -r .clientId)" = clinica-norte ] && [ "$(api GET /machines/$EM | jq -r .name)" = "$(hostname | tr -cd "A-Za-z0-9.-" | cut -c1-63)" ]'
awk "/^cat > .*<<'IIT_FRPC_TOML'/{f=1;next} /^IIT_FRPC_TOML/{f=0} f" "$WORK/canjeado.sh" | sed "s|/etc/iit-frpc/|$WORK/enr/|" > "$WORK/enr/frpc.toml"
EPID=$(start_frpc "$WORK/enr/frpc.toml"); PIDS+=($EPID)
check "el token entregado conecta la máquina" 'wait_for "[ \"\$(api GET /machines/$EM | jq -r .online)\" = true ]"'
check "la máquina nace con los servicios elegidos en el código" '[ "$(api GET /machines/$EM | jq -r "[.services[].name] | sort | join(\",\")")" = "ssh,web" ] && grep -q "name = \"ssh\"" "$WORK/enr/frpc.toml"'
check "y el visitante elegido recibe acceso a su servicio privado" '[ "$(api GET /machines/$ID | jq -r "[.visits[] | select(.machine==\"$EM\") | .service] | join(\",\")")" = ssh ]'
check "su servicio web responde por el túnel desde el primer momento" 'wait_for "[ \"\$(curl -s -H \"Host: web-$EM.test.local\" http://127.0.0.1:18080/)\" = hola-desde-la-maquina ]"'
check "el código no sirve dos veces" '[ "$(enroll "$CODE")" = 410 ]'
check "con un código usado, el arranque solo muestra el error" 'curl -s "$HUBURL/i/$CODE/linux" | grep -q "^echo \"X Codigo invalido"'
api POST /enrollments -d "{\"machine\":\"$EM\",\"autoServices\":false}" > "$WORK/enr2.json"
kill $EPID 2>/dev/null; sleep 0.5; EPID=$(start_frpc "$WORK/enr/frpc.toml"); PIDS+=($EPID)
check "generar un código no desconecta la máquina instalada" 'wait_for "grep -q \"login to server success\" $WORK/enr/frpc.toml.log"'
check "revocar un código vigente" '[ "$(api DELETE /enrollments/$(jq -r .enrollment.id "$WORK/enr2.json") | jq -r .status)" = revocado ]'
check "un código revocado no se canjea" '[ "$(enroll "$(jq -r .code "$WORK/enr2.json")")" = 410 ]'
C3=$(api POST /enrollments -d "{\"machine\":\"$EM\",\"autoServices\":false}" | jq -r .code)
curl -s -H "Content-Type: application/json" "$API/enroll" -d "{\"code\":\"${C3,,}\",\"platform\":\"windows\",\"hostname\":\"OTRO-PC\"}" > "$WORK/inst-code.ps1"
check "reinstalar con código entrega el instalador de esa máquina (acepta minúsculas)" 'grep -q "^\$MachineId  = \"$EM\"" "$WORK/inst-code.ps1" && grep -q "Register-ScheduledTask" "$WORK/inst-code.ps1"'
kill $EPID 2>/dev/null; sleep 0.5; EPID=$(start_frpc "$WORK/enr/frpc.toml"); PIDS+=($EPID)
check "y el token anterior deja de servir" 'wait_for "grep -q \"token inválido\" $WORK/enr/frpc.toml.log"'
kill $EPID 2>/dev/null
check "canjes auditados con el nombre del equipo" '[ "$(api GET "/events?machine=$EM" | jq "[.[] | select(.kind==\"codigo_canjeado\")] | length")" = 2 ] && api GET "/events?machine=$EM" | jq -r ".[] | select(.kind==\"codigo_canjeado\") | .actor" | grep -q "instalador (OTRO-PC)"'
# Por defecto: servicios según el sistema y reutilizar la máquina del mismo nombre en el cliente
EMNAME=$(api GET /machines/$EM | jq -r .name)
NMACH=$(api GET /machines | jq length)
C4=$(api POST /enrollments -d '{"client":"clinica-norte"}' | jq -r .code)
check "código nuevo: por defecto servicios del sistema y reutilizar" '[ "$(api GET /enrollments | jq -r ".[0] | [.autoServices, .reuse] | join(\",\")")" = "true,true" ]'
check "mismo equipo con \"máquina nueva\": reinstala la existente, no crea otra" '[ "$(enroll "$C4" linux "$EMNAME")" = 200 ] && [ "$(api GET /machines | jq length)" = "$NMACH" ] && [ "$(api GET /enrollments | jq -r ".[] | select(.hint==\"${C4: -4}\") | .usedMachine")" = "$EM" ]'
check "Linux: agrega VNC (SSH ya estaba) sin duplicar" '[ "$(api GET /machines/$EM | jq -r "[.services[].name] | sort | join(\",\")")" = "ssh,vnc,web" ] && api GET "/events?machine=$EM" | jq -r ".[] | select(.kind==\"servicios_agregados\") | .detail" | grep -q "^vnc "'
C5=$(api POST /enrollments -d '{"client":"clinica-norte"}' | jq -r .code)
check "Windows nuevo: nace con SSH y Escritorio remoto privados" '[ "$(enroll "$C5" windows "PC-NUEVO")" = 200 ] && [ "$(api GET /machines/clinica-norte-pc-nuevo | jq -r "[.services[] | .name + \":\" + (.localPort|tostring) + \":\" + .type] | sort | join(\",\")")" = "rdp:3389:stcp,ssh:22:stcp" ]'
C6=$(api POST /enrollments -d '{"client":"clinica-norte","reuse":false,"autoServices":false}' | jq -r .code)
check "sin reutilizar: crea otra máquina con sufijo" '[ "$(enroll "$C6" windows "PC-NUEVO")" = 200 ] && [ "$(api GET /machines/clinica-norte-pc-nuevo-2 | jq -r ".services | length")" = 0 ]'
api DELETE /machines/clinica-norte-pc-nuevo >/dev/null; api DELETE /machines/clinica-norte-pc-nuevo-2 >/dev/null
for i in $(seq 1 10); do enroll AAAA-BBBB-CCCC >/dev/null; done
check "10 códigos inexistentes desde una IP → 429" '[ "$(enroll "$C3")" = 429 ]'
api DELETE /machines/$EM >/dev/null

echo "13. Sesiones remotas en el navegador (VNC, SSH y RDP por el túnel privado)"
# "Servidor VNC" de prueba: saluda como RFB y devuelve lo que recibe
cat > "$WORK/fake_vnc.py" <<'PY2'
import socket, threading
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', 18590)); s.listen(5)
def h(c):
    c.sendall(b'RFB 003.008\n')
    while True:
        d = c.recv(4096)
        if not d: break
        c.sendall(d)
    c.close()
while True:
    c, _ = s.accept(); threading.Thread(target=h, args=(c,), daemon=True).start()
PY2
python3 "$WORK/fake_vnc.py" & PIDS+=($!)
SSHSVC=""; [ "$SSHD" = 1 ] && SSHSVC=',{"name":"ssh","type":"stcp","localPort":18022}'
api POST /machines -d "{\"name\":\"Remota\",\"id\":\"remota\",\"services\":[{\"name\":\"vnc\",\"type\":\"stcp\",\"localPort\":18590},{\"name\":\"web\",\"type\":\"http\",\"localPort\":18999},{\"name\":\"escritorio\",\"type\":\"stcp\",\"localPort\":18591}$SSHSVC]}" > "$WORK/rem.json"
mkdir -p "$WORK/rem" && jq -r .frpcToml "$WORK/rem.json" > "$WORK/rem/frpc.toml"
( cd "$WORK/rem" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & PIDS+=($!)
check "la máquina con VNC y SSH privados se conecta" 'wait_for_long "[ \"\$(api GET /machines/remota | jq -r \"[.services[] | select(.private) | .status] | unique | join(\\\",\\\")\")\" = online ]"'
check "los servicios privados SSH/VNC/RDP se marcan para abrir en el navegador" '[ "$(api GET /machines/remota | jq -r "[.services[] | select(.remote) | .name] | sort | join(\",\")")" = "$([ "$SSHD" = 1 ] && echo escritorio,ssh,vnc || echo escritorio,vnc)" ]'
api POST /machines/remota/services -d '{"name":"vnc2","type":"stcp","localPort":5901}' >/dev/null
check "servicio agregado después de instalar → 409 que pide reinstalar" '[ "$(api POST /machines/remota/remote -o "$WORK/r409.json" -w "%{http_code}" -d "{\"service\":\"vnc2\"}")" = 409 ] && grep -q "Reinstálela con código" "$WORK/r409.json"'
api DELETE /machines/remota/services/vnc2 >/dev/null
check "un servicio http no abre sesión en el navegador → 400" '[ "$(api POST /machines/remota/remote -o /dev/null -w "%{http_code}" -d "{\"service\":\"web\"}")" = 400 ]'
check "el usuario cliente no abre sesiones remotas → 403" '[ "$(scode h3 POST /machines/remota/remote -d "{\"service\":\"vnc\"}")" = 403 ]'
rticket() { api POST /machines/remota/remote -d "{\"service\":\"$1\"}" | jq -r .ticket; }
wsc() { node "$ROOT/test/ws-client.js" "$@" || true; } # el cliente sale con 1 si la sesión falla: se evalúa su salida
WSU="ws://127.0.0.1:$PORT/api/remote/ws?t="
T1=$(rticket vnc)
# El ticket es de un solo uso: se pide uno nuevo en cada reintento (\$(…) se evalúa dentro de wait_for_long)
check "VNC: el navegador recibe el saludo RFB y el eco por el túnel privado" 'wait_for_long "node $ROOT/test/ws-client.js \"$WSU\$(rticket vnc)\" vnc | grep -q \"^OK\""'
check "el ticket de sesión sirve una sola vez" 'wsc "$WSU$T1" vnc >/dev/null; wsc "$WSU$T1" vnc | grep -q "ERROR rechazado"'
check "WebSocket desde otro origen → rechazado" 'wsc "$WSU$(rticket vnc)" vnc root http://malo.example | grep -q "ERROR rechazado"'
check "ticket inventado → rechazado" 'wsc "${WSU}inventado" vnc | grep -q "ERROR rechazado"'
if [ "$SSHD" = 1 ]; then
  check "SSH: terminal en el navegador con la clave del hub, ajusta el tamaño" 'wait_for_long "node $ROOT/test/ws-client.js \"$WSU$(rticket ssh)\" ssh root | grep -q \"^OK terminal 120x40\""'
  check "la huella SSH del equipo queda guardada (TOFU)" '[ "$(api DELETE /machines/remota/services/ssh/hostkey | jq -r .forgotten)" = ssh ]'
  # La IA usa el SSH privado (stcp) por el visitante del hub, sin puerto público
  check "alcance de IA: el SSH puede ser un servicio privado (stcp)" '[ "$(api PUT /machines/remota/ai-scope -o /dev/null -w "%{http_code}" -d "{\"enabled\":true,\"ssh\":{\"service\":\"ssh\",\"user\":\"$(whoami)\"},\"commands\":[{\"id\":\"uptime\",\"command\":\"uptime\",\"mode\":\"read\"}]}")" = 200 ]'
  check "alcance de IA: un servicio http no sirve de SSH → 400" '[ "$(api PUT /machines/remota/ai-scope -o /dev/null -w "%{http_code}" -d "{\"enabled\":true,\"ssh\":{\"service\":\"web\",\"user\":\"root\"},\"commands\":[{\"id\":\"uptime\",\"command\":\"uptime\",\"mode\":\"read\"}]}")" = 400 ]'
  api PUT /machines/remota/ai-scope -d "{\"enabled\":true,\"ssh\":{\"service\":\"ssh\",\"user\":\"$(whoami)\"},\"commands\":[{\"id\":\"uptime\",\"command\":\"uptime\",\"mode\":\"read\"}]}" >/dev/null
  check "la IA ejecuta SSH por el stcp privado (visitante del hub)" 'say m-remota "$(tool ejecutar_comando "{\"maquina_id\":\"remota\",\"comando_id\":\"uptime\",\"motivo\":\"carga\"}")" | jq -r .reply | grep -q "load average"'
else
  echo "  (SSH en el navegador omitido: requiere root y sshd)"
fi
# Escritorio remoto: sin guacd → 503 claro; con el guacd simulado, saludo, parámetros fijados por el hub y eco
# Se reintenta: justo después de otros cambios el servicio puede figurar un instante sin publicar (409) y luego pasar a 503
rdp503() { [ "$(api POST /machines/remota/remote -d "{\"service\":\"escritorio\"}" -o "$WORK/rdp503.json" -w "%{http_code}")" = 503 ] && grep -q guacd "$WORK/rdp503.json"; }
check "RDP sin guacd → 503 que explica qué falta" 'wait_for_long rdp503'
check "estado: guacd caído con un servicio RDP → advertencia" 'api GET /status | jq -e ".rdp.services >= 1 and (.rdp.guacd.reachable == false) and ([.warnings[].text] | any(test(\"guacd no responde\")))" >/dev/null'
python3 "$ROOT/test/fake-guacd.py" 18822 "$WORK/guacd-connect.json" & PIDS+=($!)
wait_for "(echo > /dev/tcp/127.0.0.1/18822) 2>/dev/null"
check "estado: con guacd arriba no hay advertencia de guacd" 'api GET /status | jq -e ".rdp.guacd.reachable and ([.warnings[].text] | any(test(\"guacd\")) | not)" >/dev/null'
check "RDP: primero pide credenciales (sin ticket)" '[ "$(api POST /machines/remota/remote -d "{\"service\":\"escritorio\"}" | jq -r "[.needCredentials, .kind, (.ticket // \"sin\")] | join(\",\")")" = "true,rdp,sin" ]'
RT=$(api POST /machines/remota/remote -d '{"service":"escritorio","credentials":{"username":"tecnico","password":"Clave Win 1","domain":"OFICINA","layout":"es-latam-qwerty"}}' | jq -r .ticket)
check "RDP: el hub saluda a guacd, responde el ping y reenvía instrucciones (UTF-8)" 'wsc "$WSU$RT" rdp | grep -q "^OK"'
check "RDP: guacd recibe destino local del hub, credenciales y teclado; sin unidades compartidas" 'jq -e ".hostname==\"127.0.0.1\" and (.port|tonumber) > 26000 and .username==\"tecnico\" and .password==\"Clave Win 1\" and .domain==\"OFICINA\" and .\"ignore-cert\"==\"true\" and .\"server-layout\"==\"es-latam-qwerty\" and .\"enable-drive\"==\"false\"" "$WORK/guacd-connect.json" >/dev/null'
check "RDP: el ticket con credenciales sirve una sola vez" 'wsc "$WSU$RT" rdp | grep -q "ERROR rechazado"'
# Pantalla por WebRTC directo con el agente del equipo (si está compilado: agente/compilar.sh)
AGENTE="$ROOT/agente/dist/iit-agente-linux-amd64"
if [ -x "$AGENTE" ]; then
  RTOKEN=$(jq -r .token "$WORK/rem.json")
  check "el hub entrega el binario del agente (y nada fuera de la lista)" '[ "$(curl -s -o "$WORK/agente.bin" -w "%{http_code}" "http://127.0.0.1:$PORT/descargas/iit-agente-linux-amd64")" = 200 ] && cmp -s "$WORK/agente.bin" "$AGENTE" && [ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/descargas/..%2Fhub.db")" = 404 ]'
  echo "{\"hub\":\"http://127.0.0.1:$PORT\",\"machine\":\"remota\",\"token\":\"falso-$RTOKEN\"}" > "$WORK/agente-malo.json"
  "$AGENTE" -config "$WORK/agente-malo.json" > "$WORK/agente-malo.log" 2>&1 & AMALO=$!; PIDS+=($AMALO)
  check "agente con token falso → rechazado y auditado" 'wait_for "grep -q \"HTTP 401\" $WORK/agente-malo.log" && [ "$(api GET /machines/remota | jq -r .agent)" = null ] && api GET "/events?machine=remota" | jq -e "any(.[]; .kind==\"agente_rechazado\")" >/dev/null'
  kill $AMALO 2>/dev/null
  check "sin agente, compartir pantalla con @pantalla → 409" '[ "$(api POST /machines/remota/remote -o /dev/null -w "%{http_code}" -d "{\"service\":\"@pantalla\"}")" = 409 ]'
  echo "{\"hub\":\"http://127.0.0.1:$PORT\",\"machine\":\"remota\",\"token\":\"$RTOKEN\"}" > "$WORK/agente.json"
  # IIT_AGENTE_PANTALLA_TEST habilita la pantalla sintética del agente (captura propia) para probar esa vía
  # vcgencmd falso: una Raspberry con la fuente débil (voltaje de la Pi, v2.7)
  mkdir -p "$WORK/fakebin"
  printf '#!/bin/sh\ncase "$1" in\n  measure_volts) echo "volt=0.8563V" ;;\n  get_throttled) echo "throttled=0x50005" ;;\n  pmic_read_adc) echo " EXT5V_V volt(24)=4.71012000V" ;;\nesac\n' > "$WORK/fakebin/vcgencmd"; chmod +x "$WORK/fakebin/vcgencmd"
  # Matter (v2.9): controlador Matter simulado y dataset Thread como los deja iit-matter.sh
  PORT=15581 node "$ROOT/test/mock-matter.js" > "$WORK/mock-matter.log" 2>&1 & PIDS+=($!)
  echo 0e080000000000010000000300000f35060004001fffe0 > "$WORK/thread-dataset"
  echo '{"activo":true,"red":"IIT-e2e","canal":15,"panid":"0xab12"}' > "$WORK/thread.json"
  # Protocolos (v2.10): bus RS485 simulado en una pseudo-terminal, Modbus TCP y Telnet de una UPS
  python3 "$ROOT/test/sim-protocolos.py" "$WORK/pts.txt" 15702 15723 > "$WORK/sim-protocolos.log" 2>&1 & PIDS+=($!)
  # BACnet/IP y KNXnet/IP simulados (v2.11); el agente usa un puerto BACnet libre (sin difusión en la prueba)
  python3 "$ROOT/test/sim-bacnet-knx.py" 15747 15771 > "$WORK/sim-bacnet-knx.log" 2>&1 & PIDS+=($!)
  PATH="$WORK/fakebin:$PATH" IIT_AGENTE_BACNET_PUERTO=0 IIT_AGENTE_SERIE_TEST=1 IIT_AGENTE_PANTALLA_TEST=1 IIT_AGENTE_GPIO_TEST="17>27,18>22" IIT_MATTER_URL=ws://127.0.0.1:15581/ws IIT_MATTER_DATASET="$WORK/thread-dataset" IIT_MATTER_THREAD="$WORK/thread.json" "$AGENTE" -config "$WORK/agente.json" > "$WORK/agente.log" 2>&1 & PIDS+=($!)
  check "el agente se conecta con el token de la máquina" 'wait_for "[ \"\$(api GET /machines/remota | jq -r .agent.online)\" = true ]"'
  check "el agente anuncia sistema y capacidades (pantalla, Matter, Protocolos, GPIO)" 'wait_for "[ \"\$(api GET /machines/remota | jq -r \"(.agent.os // \\\"\\\") + \\\":\\\" + ((.agent.caps // []) | join(\\\",\\\"))\")\" = \"linux:telemetria,pantalla,matter,protocolos,gpio\" ]"'
  check "compartir pantalla con el agente se ofrece por WebRTC" '[ "$(api POST /machines/remota/remote -d "{\"service\":\"@pantalla\"}" | jq -r "[.kind, (.webrtc|tostring)] | join(\",\")")" = "pantalla,true" ]'
  check "pantalla del agente: init, mosaicos JPEG y envío de entrada por WebRTC" '"$AGENTE" probar "$WSU$(api POST /machines/remota/remote -d "{\"service\":\"@pantalla\"}" | jq -r .ticket)" pantalla | grep -q "^OK"'
  check "con agente, la pantalla se ofrece por WebRTC; con transport=tunnel, por el túnel" '[ "$(api POST /machines/remota/remote -d "{\"service\":\"vnc\"}" | jq -r .webrtc)" = true ] && [ "$(api POST /machines/remota/remote -d "{\"service\":\"vnc\",\"transport\":\"tunnel\"}" | jq -r .webrtc)" = false ]'
  check "VNC por WebRTC directo: oferta, respuesta del agente, canal rfb, saludo y eco" '"$AGENTE" probar "$WSU$(api POST /machines/remota/remote -d "{\"service\":\"vnc\"}" | jq -r .ticket)" | grep -q "^OK"'
  # Telemetría integrada en el agente (v2.2): sin MQTT ni Python; el hub le pide reportar al activarla
  check "sin telemetría activa el agente no reporta" 'sleep 1; [ "$(api GET /telemetry/remota | jq "(.metrics // []) | length")" = 0 ]'
  api POST /telemetry/remota/credentials >/dev/null
  tmkeys() { api GET /telemetry/remota | jq -r '[.metrics[].key] | sort | join(",")'; }
  check "al activar la telemetría el agente reporta CPU, memoria, disco y tiempo encendido" 'wait_for "tmkeys | tr , \"\\n\" | grep -cxE \"cpu|disco|memoria|uptime\" | grep -qx 4"'
  check "voltaje de la Raspberry: núcleo, bajo voltaje (crítico) y entrada de 5 V con nombre y umbrales" '[ "$(api GET /telemetry/remota | jq -r "[.metrics[] | select(.key|test(\"voltaje\")) | \"\(.key)=\(.value)\(.unit):\(.status)\"] | sort | join(\",\")")" = "bajo_voltaje=1:crit,bajo_voltaje_hist=1:warn,voltaje_entrada=4.71V:crit,voltaje_nucleo=0.856V:ok" ]'
  check "la vista de telemetría muestra el agente como fuente en línea" '[ "$(api GET /telemetry/remota | jq -r "[.agent.online, .agent.telemetry, .os] | map(tostring) | join(\",\")")" = "true,true,linux" ]'
  check "las lecturas del agente quedan en rango (0–100 %)" '[ "$(api GET /telemetry/remota | jq "[.metrics[] | select(.key != \"uptime\") | .value | select(. < 0 or . > 100)] | length")" = 0 ]'
  api PATCH /telemetry/remota -d '{"enabled":false}' >/dev/null
  check "desactivar la telemetría la apaga en el agente (el agente sigue conectado)" '[ "$(api GET /telemetry/remota | jq -r "[.online, .agent.online] | map(tostring) | join(\",\")")" = "false,true" ]'
  # ---------- Control de GPIO (v2.4): el agente con el simulador (salida 17 → entrada 27, 18 → contador 22) ----------
  pinval() { api GET /control/remota | jq -r ".pins[] | select(.pin==$1) | .$2"; }
  livecount() { api GET /control/remota | jq "[.pins[] | select(.live)] | length"; }
  hookhas() { grep -q "\"type\":\"$1\"" "$WORK/hooks.log"; }
  sensvals() { api GET /control/remota | jq -r '[.sensors[] | [.fields[] | select(.key != "humedad") | .value] | map(tostring) | join(",")] | join("|")'; }
  cachepins() { jq -r '[.config.pines[].pin] | sort | map(tostring) | join(",")' "$WORK/gpio-estado.json" 2>/dev/null; }
  check "Control: el agente anuncia GPIO y el hub lo lista" '[ "$(api GET /control | jq -r ".[] | select(.machineId==\"remota\") | .agent.gpio")" = true ]'
  check "GPIO fuera del cabezal o modo desconocido → 400" '[ "$(api PUT /control/remota/pins/1 -o /dev/null -w "%{http_code}" -d "{\"mode\":\"salida\"}")" = 400 ] && [ "$(api PUT /control/remota/pins/17 -o /dev/null -w "%{http_code}" -d "{\"mode\":\"pwm\"}")" = 400 ]'
  api PUT /control/remota/pins/17 -d '{"mode":"salida","name":"Relé bomba","confirm":false}' >/dev/null
  api PUT /control/remota/pins/27 -d '{"mode":"entrada","name":"Puerta rack","pull":"abajo","kind":"puerta","alert":"en_1","onText":"Abierta","offText":"Cerrada"}' >/dev/null
  api PUT /control/remota/pins/18 -d '{"mode":"salida","name":"Portón","kind":"pulsador","pulseMs":50}' >/dev/null
  api PUT /control/remota/pins/22 -d '{"mode":"contador","name":"Medidor","pull":"abajo","factor":2,"unit":"kWh"}' >/dev/null
  check "el agente aplica la configuración: los 4 GPIO informan su valor" 'wait_for "[ \"\$(livecount)\" = 4 ]"'
  : > "$WORK/hooks.log"
  check "encender la salida 17 cambia la entrada cableada 27, alerta y queda auditado" '[ "$(api POST /control/remota/pins/17/set -d "{\"value\":1}" | jq -r .value)" = 1 ] && wait_for "[ \"\$(pinval 27 value)\" = 1 ]" && wait_for "hookhas gpio_alerta" && grep gpio_alerta "$WORK/hooks.log" | grep -q "Puerta rack: Abierta" && api GET "/events?machine=remota" | jq -e "any(.[]; .kind==\"gpio_salida\" and (.detail|test(\"Relé bomba\")))" >/dev/null'
  check "al apagarla la entrada vuelve a 0 y llega gpio_ok" '[ "$(api POST /control/remota/pins/17/set -d "{\"value\":0}" | jq -r .value)" = 0 ] && wait_for "[ \"\$(pinval 27 value)\" = 0 ]" && wait_for "hookhas gpio_ok"'
  check "no se puede escribir una entrada ni un GPIO sin configurar" '[ "$(api POST /control/remota/pins/27/set -o /dev/null -w "%{http_code}" -d "{\"value\":1}")" = 400 ] && [ "$(api POST /control/remota/pins/5/set -o /dev/null -w "%{http_code}" -d "{\"value\":1}")" = 400 ]'
  for i in 1 2 3; do api POST /control/remota/pins/18/pulse -d '{}' >/dev/null; done
  check "tres pulsos del portón llegan al contador cableado (factor 2 ⇒ 1,5 kWh)" 'wait_for "[ \"\$(pinval 22 pulses)\" = 3 ]" && [ "$(pinval 22 total)" = 1.5 ]'
  check "el escaneo encuentra BH1750, SHT3x, BME280 y DS18B20" '[ "$(api POST /control/remota/scan | jq -r "[.i2c[].address] + [.w1[].address] | join(\",\")")" = "0x23,0x44,0x76,28-00000a1b2c3d" ]'
  api POST /control/remota/sensors -d '{"kind":"bme280","address":"0x76","name":"Rack"}' >/dev/null
  api POST /control/remota/sensors -d '{"kind":"ds18b20","address":"28-00000a1b2c3d","name":"Agua"}' >/dev/null
  check "sensor repetido → 409; dirección I2C inválida → 400" '[ "$(api POST /control/remota/sensors -o /dev/null -w "%{http_code}" -d "{\"kind\":\"bme280\",\"address\":\"0x76\"}")" = 409 ] && [ "$(api POST /control/remota/sensors -o /dev/null -w "%{http_code}" -d "{\"kind\":\"sht3x\",\"address\":\"0x99\"}")" = 400 ]'
  check "los sensores informan (DS18B20 21,4 °C; BME280 25,1 °C y 1006,5 hPa)" 'wait_for_long "[ \"\$(sensvals)\" = \"21.4|25.1,1006.5\" ]"'
  check "las lecturas quedan en Telemetría con nombre y unidad" '[ "$(api GET /telemetry/remota | jq -r ".metrics[] | select(.key==\"control.rack.temperatura\") | .label + \"|\" + .unit")" = "Rack · Temperatura|°C" ] && api GET /telemetry/remota | jq -e "any(.metrics[]; .key==\"control.gpio22.total\")" >/dev/null'
  check "el agente guarda la configuración local (600) para arrancar sin hub" '[ "$(stat -c %a "$WORK/gpio-estado.json")" = 600 ] && [ "$(cachepins)" = "17,18,22,27" ]'
  # Panel local del agente (v2.5): lo gobierna el hub; PIN como PBKDF2, sesión, modo lectura y auditoría
  LOC=http://127.0.0.1:18095
  lcurl() { curl -s -b "$WORK/local.jar" -c "$WORK/local.jar" -H "X-Requested-With: iit-local" -H "Content-Type: application/json" "$@"; }
  lcode() { lcurl -o /dev/null -w "%{http_code}" "$@"; }
  localst() { api GET /control/remota | jq -r ".local.status.active // false"; }
  check "panel local desde la red sin PIN → 400" '[ "$(api PUT /control/remota/local -o /dev/null -w "%{http_code}" -d "{\"enabled\":true,\"access\":\"red\",\"port\":18095}")" = 400 ]'
  api PUT /control/remota/local -d '{"enabled":true,"access":"equipo","port":18095,"pin":"2468"}' >/dev/null
  check "el hub enciende el panel local y el equipo lo confirma" 'wait_for "[ \"\$(localst)\" = true ]" && [ "$(api GET /control/remota | jq -r ".local | [.pinSet, has(\"pin_hash\")] | map(tostring) | join(\",\")")" = "true,false" ]'
  check "panel local: sin PIN no muestra nada; PIN errado → 401" '[ "$(lcurl $LOC/api/estado | jq -r .error)" = pin ] && [ "$(lcode -X POST $LOC/api/entrar -d "{\"pin\":\"1111\"}")" = 401 ]'
  check "panel local: con el PIN muestra los nombres que puso el hub" '[ "$(lcode -X POST $LOC/api/entrar -d "{\"pin\":\"2468\"}")" = 200 ] && [ "$(lcurl $LOC/api/estado | jq -r ".pines[] | select(.pin==17) | .nombre")" = "Relé bomba" ]'
  check "accionar desde el panel local cambia la salida y queda en la actividad del hub" '[ "$(lcurl -X POST $LOC/api/accion -d "{\"pin\":17,\"accion\":\"set\",\"valor\":1}" | jq -r .valor)" = 1 ] && wait_for "[ \"\$(pinval 17 value)\" = 1 ]" && wait_for "api GET \"/events?machine=remota\" | jq -e \"any(.[]; .kind==\\\"gpio_local\\\" and (.detail|test(\\\"panel local 127.0.0.1\\\")))\" >/dev/null"'
  check "sin la cabecera del panel (CSRF) la orden se rechaza" '[ "$(curl -s -o /dev/null -w "%{http_code}" -b "$WORK/local.jar" -X POST $LOC/api/accion -d "{\"pin\":17,\"accion\":\"set\",\"valor\":0}")" = 403 ]'
  api PUT /control/remota/local -d '{"mode":"lectura"}' >/dev/null
  check "el hub pasa el panel a solo lectura: el equipo ya no acciona" 'wait_for "[ \"\$(lcode -X POST $LOC/api/accion -d "{\\\"pin\\\":17,\\\"accion\\\":\\\"set\\\",\\\"valor\\\":0}")\" = 403 ]" && [ "$(pinval 17 value)" = 1 ]'
  api PUT /control/remota/local -d '{"enabled":false}' >/dev/null
  check "apagar el panel desde el hub cierra el puerto en el equipo" 'wait_for "! curl -s -m 1 -o /dev/null $LOC/"'
  api POST /control/remota/pins/17/set -d '{"value":0}' >/dev/null
  api POST /machines -d '{"name":"Pi hotel","id":"pi-hotel","clientId":"hotel-sur","services":[]}' >/dev/null
  api PUT /control/pi-hotel/pins/17 -d '{"mode":"salida","name":"Luz lobby"}' >/dev/null
  check "el cliente no ve equipos ajenos ni configura; accionar lo suyo sí pasa el permiso" '[ "$(scode h3 GET /control/remota)" = 404 ] && [ "$(sapi h3 GET /control | jq -r "[.[].machineId] | join(\",\")")" = pi-hotel ] && [ "$(scode h3 PUT /control/pi-hotel/pins/17 -d "{\"mode\":\"entrada\"}")" = 403 ] && [ "$(sapi h3 POST /control/pi-hotel/pins/17/set -d "{\"value\":1}" | jq -r .error)" = "el equipo no está conectado (agente fuera de línea)" ] && [ "$(sapi h3 GET /control/pi-hotel | jq "[.canConfigure, (.pins[0] | has(\"pull\"))] | map(tostring) | join(\",\")" -r)" = false,false ]'
  api DELETE /machines/pi-hotel >/dev/null
  check "liberar un GPIO lo quita del agente" '[ "$(api DELETE /control/remota/pins/18 | jq -r .deleted)" = 18 ] && wait_for "[ \"\$(cachepins)\" = 17,22,27 ]"'
  api POST /machines -d '{"name":"Pi sin VNC","id":"pi-sin-vnc","services":[]}' >/dev/null
  CTCODE=$(api POST /enrollments -d '{"machine":"pi-sin-vnc","control":true,"autoServices":false}' | jq -r .code)
  check "código con control: el instalador Linux trae el agente aunque no haya VNC" 'curl -s -H "Content-Type: application/json" -H "X-Forwarded-For: 10.20.30.42" "$API/enroll" -d "{\"code\":\"$CTCODE\",\"platform\":\"linux\",\"hostname\":\"pi\"}" > "$WORK/ct-inst.sh" && bash -n "$WORK/ct-inst.sh" && grep -q "install_agent" "$WORK/ct-inst.sh" && grep -q "/descargas/iit-agente-linux-" "$WORK/ct-inst.sh"'
  api DELETE /machines/pi-sin-vnc >/dev/null
  finrtc() { api GET "/events?machine=remota" | jq -r '.[] | select(.kind=="sesion_remota_fin") | .detail' | grep "WebRTC"; }
  check "la sesión directa queda auditada con su tráfico" 'wait_for "finrtc | grep -qE \" s · [1-9][0-9.]* (B|KB)\""'
  # ---------- Matter / Thread (v2.9) ----------
  mtv() { api GET /matter/remota | jq -r "$1"; }
  mtnodes() { api GET /matter/remota | jq -r '[.devices[].node] | sort | map(tostring) | join(",")'; }
  check "Matter apagado: el agente no se conecta al controlador y las órdenes → 409" '[ "$(mtv .enabled)" = false ] && [ "$(mtv .server)" = null ] && [ "$(api POST /matter/remota/commission -o /dev/null -w "%{http_code}" -d "{\"code\":\"34970112332\"}")" = 409 ]'
  check "solo el personal activa Matter; el cliente no ve equipos sin Matter" '[ "$(scode h3 PUT /matter/remota -d "{\"enabled\":true}")" = 403 ] && [ "$(sapi h3 GET /matter | jq length)" = 0 ] && [ "$(scode admin PUT /matter/remota -d "{\"enabled\":\"si\"}")" = 400 ]'
  api PUT /matter/remota -d '{"enabled":true}' >/dev/null
  check "activar Matter: el agente se conecta al controlador, le entrega la red Thread y aparecen los dispositivos" 'wait_for_long "[ \"\$(mtv .server.connected)\" = true ] && [ \"\$(mtv .devices\\|length)\" = 2 ]" && [ "$(mtv .server.info.thread)" = true ] && [ "$(mtv .server.thread.red)" = IIT-e2e ] && grep -q "red Thread configurada" "$WORK/agente.log"'
  check "dispositivos interpretados (luz Thread con nivel, sensor con batería) sin atributos internos" '[ "$(mtv "[.devices[] | .name + \":\" + .transport + \":\" + ([.caps[].key] | join(\",\"))] | join(\";\")")" = "Luz bodega:thread:onoff,nivel;Temperature and Humidity Sensor:thread:bateria,temperatura,humedad" ] && ! api GET /matter/remota | grep -q "datos internos"'
  check "emparejar con el código de 11 dígitos agrega el dispositivo" '[ "$(api POST /matter/remota/commission -d "{\"code\":\"3497-011-2332\"}" | jq -r .node)" = 3 ] && wait_for "[ \"\$(mtv \"[.devices[] | select(.node==3) | .product] | .[0]\")\" = \"Eve Energy\" ]" && api GET "/events?machine=remota" | jq -e "any(.[]; .kind==\"matter_emparejado\")" >/dev/null'
  check "código inválido → 400; dispositivo que no responde → 502 con el motivo" '[ "$(api POST /matter/remota/commission -o /dev/null -w "%{http_code}" -d "{\"code\":\"123\"}")" = 400 ] && [ "$(api POST /matter/remota/commission -d "{\"code\":\"11111111111\"}" | jq -r .error)" = "el controlador Matter respondió: Commissioning failed: device did not respond" ]'
  check "encender el enchufe: llega al dispositivo, vuelve el estado y la potencia, y queda auditado" '[ "$(api POST /matter/remota/devices/3/command -d "{\"endpoint\":1,\"action\":\"on\"}" | jq -r ".caps[] | select(.key==\"onoff\") | .value")" = 1 ] && wait_for "[ \"\$(mtv \"[.devices[] | select(.node==3) | .caps[] | select(.key==\\\"potencia\\\") | .value] | .[0]\")\" = 42.5 ]" && api GET "/events?machine=remota" | jq -r ".[] | select(.kind==\"matter_accion\") | .detail" | grep -q "Eve Energy → encendido"'
  check "nivel de la luz y acciones no soportadas" '[ "$(api POST /matter/remota/devices/1/command -d "{\"endpoint\":1,\"action\":\"nivel\",\"value\":25}" | jq -r ".caps[] | select(.key==\"nivel\") | .value")" = 25 ] && [ "$(api POST /matter/remota/devices/2/command -o /dev/null -w "%{http_code}" -d "{\"endpoint\":1,\"action\":\"on\"}")" = 400 ] && [ "$(api POST /matter/remota/devices/1/command -o /dev/null -w "%{http_code}" -d "{\"endpoint\":1,\"action\":\"abrir\"}")" = 400 ]'
  check "las lecturas Matter entran a Telemetría con nombre y unidad" 'wait_for_long "[ \"\$(api GET /telemetry/remota | jq -r \".metrics[] | select(.key==\\\"matter.n2.temperatura\\\") | .label + \\\"|\\\" + .unit\")\" = \"Temperature and Humidity Sensor · Temperatura|°C\" ]"'
  check "Wi-Fi para Matter: llega al controlador y la clave no queda en el hub" '[ "$(api POST /matter/remota/wifi -d "{\"ssid\":\"Oficina\",\"password\":\"clave-wifi-e2e\"}" | jq -r .ok)" = true ] && ! grep -qa "clave-wifi-e2e" "$WORK"/hub.db* && wait_for "[ \"\$(mtv .server.info.wifi)\" = true ]"'
  check "renombrar y quitar un dispositivo" '[ "$(api PATCH /matter/remota/devices/2 -d "{\"name\":\"Bodega fría\"}" | jq -r .name)" = "Bodega fría" ] && [ "$(api DELETE /matter/remota/devices/2 | jq -r .deleted)" = 2 ] && wait_for "[ \"\$(mtnodes)\" = 1,3 ]"'
  check "el instalador iit-matter.sh se sirve y arma Thread y el controlador (docker simulado)" '[ "$(curl -s -o "$WORK/iit-matter.sh" -w "%{http_code}" "http://127.0.0.1:$PORT/clientes/iit-matter.sh")" = 200 ] && bash -n "$WORK/iit-matter.sh" && bash "$ROOT/test/matter-instalador.sh" >/dev/null'
  api PUT /matter/remota -d '{"enabled":false}' >/dev/null
  check "desactivar Matter: el agente suelta el controlador" 'wait_for "grep -q \"Matter: desactivado\" $WORK/agente.log" && [ "$(api POST /matter/remota/devices/1/command -o /dev/null -w "%{http_code}" -d "{\"endpoint\":1,\"action\":\"on\"}")" = 409 ]'
  # ---------- Protocolos (v2.10): RS485/Modbus RTU, Modbus TCP y Telnet ----------
  prv() { api GET /protocolos/remota | jq -r "$1"; }
  reg() { api GET /protocolos/remota | jq -r ".equipos[] | select(.id==\"$1\") | .registros[] | select(.clave==\"$2\") | .valor"; }
  PTS=$(cat "$WORK/pts.txt")
  check "bus RS485: puerto permitido y validado" '[ "$(api PUT /protocolos/remota/buses/rs485 -d "{\"nombre\":\"RS485 tablero\",\"puerto\":\"$PTS\",\"baudios\":9600}" | jq -r ".buses[0].puerto")" = "$PTS" ] && [ "$(api PUT /protocolos/remota/buses/malo -o /dev/null -w "%{http_code}" -d "{\"puerto\":\"/etc/passwd\"}")" = 400 ]'
  SDM=$(api GET /protocolos/remota | jq -c '.perfiles[] | select(.id=="eastron-sdm120") | .registros')
  XY=$(api GET /protocolos/remota | jq -c '.perfiles[] | select(.id=="xy-md02") | .registros')
  api POST /protocolos/remota/equipos -d "{\"nombre\":\"Medidor tablero\",\"perfil\":\"eastron-sdm120\",\"bus\":\"rs485\",\"unidad\":1,\"intervalo\":2,\"registros\":$SDM}" >/dev/null
  api POST /protocolos/remota/equipos -d "{\"nombre\":\"Sensor sala\",\"perfil\":\"xy-md02\",\"bus\":\"rs485\",\"unidad\":2,\"intervalo\":2,\"registros\":$XY}" >/dev/null
  api POST /protocolos/remota/equipos -d '{"nombre":"PLC bombas","transporte":"tcp","host":"127.0.0.1","puertoTcp":15702,"unidad":1,"intervalo":2,"registros":[{"clave":"marcha","nombre":"Bomba 1","funcion":1,"dir":0,"escribible":true},{"clave":"consigna","nombre":"Consigna","funcion":3,"dir":100,"formato":"u16","escala":0.1,"unidad":"bar","escribible":true}]}' >/dev/null
  api POST /protocolos/remota/equipos -d '{"nombre":"Variador ausente","bus":"rs485","unidad":9,"intervalo":2,"timeout":200,"registros":[{"clave":"hz","funcion":3,"dir":0}]}' >/dev/null
  api POST /protocolos/remota/consultas -d '{"nombre":"UPS sala","host":"127.0.0.1","puerto":15723,"usuario":"apc","clave":"apc","intervalo":30,"comandos":"detstatus -all","patrones":[{"clave":"bateria","nombre":"Batería","regex":"Battery State Of Charge:\\s*([\\d.]+)","unidad":"%"},{"clave":"vin","nombre":"Voltaje entrada","regex":"Input Voltage:\\s*([\\d.]+)","unidad":"V"}]}' >/dev/null
  check "Modbus RTU por RS485: medidor Eastron (float32) y sensor XY-MD02 (i16 con escala) del mismo bus" 'wait_for_long "[ \"\$(reg medidor-tablero voltaje)\" = 121.4 ] && [ \"\$(reg sensor-sala humedad)\" = 65.5 ]" && [ "$(reg medidor-tablero potencia)" = 425 ] && [ "$(reg sensor-sala temperatura)" = -20 ] && [ "$(reg sensor-sala humedad)" = 65.5 ] || { api GET /protocolos/remota | jq -c "[.equipos[] | {id, error, v: [.registros[].valor]}]"; grep -i protocolos "$WORK/agente.log" | tail -5; false; }'
  check "Modbus TCP: bobinas y registros holding de un PLC de la LAN" 'wait_for "[ \"\$(reg plc-bombas marcha)\" = 0 ]" && [ "$(reg plc-bombas consigna)" = 21.5 ]'
  check "equipo que no responde: el motivo llega al panel" 'wait_for "prv \".equipos[] | select(.id==\\\"variador-ausente\\\") | .error\" | grep -q \"no respondió\""'
  check "Telnet automático: entra a la UPS, manda el comando y toma los valores" 'wait_for_long "[ \"\$(api GET /protocolos/remota | jq -r \".consultas[0].patrones[0].valor\")\" = 96 ]" && [ "$(prv ".consultas[0].patrones[1].valor")" = 121.5 ] && [ "$(prv ".consultas[0].claveSet")" = true ] && ! api GET /protocolos/remota | grep -q "\"clave\":\"apc\""'
  check "las lecturas entran a Telemetría con nombre y unidad" 'wait_for "[ \"\$(api GET /telemetry/remota | jq -r \".metrics[] | select(.key==\\\"modbus.medidor-tablero.voltaje\\\") | .label + \\\"|\\\" + .unit\")\" = \"Medidor tablero · Voltaje|V\" ]" && api GET /telemetry/remota | jq -e "any(.metrics[]; .key==\"telnet.ups-sala.bateria\")" >/dev/null'
  check "escribir: bobina y consigna con escala; registro de solo lectura → 400; queda auditado" '[ "$(api POST /protocolos/remota/equipos/plc-bombas/escribir -d "{\"clave\":\"marcha\",\"valor\":1}" | jq -r ".registros[0].valor")" = 1 ] && api POST /protocolos/remota/equipos/plc-bombas/escribir -d "{\"clave\":\"consigna\",\"valor\":30}" >/dev/null && [ "$(api POST /protocolos/remota/leer -d "{\"host\":\"127.0.0.1\",\"puertoTcp\":15702,\"unidad\":1,\"funcion\":3,\"dir\":100,\"cant\":1}" | jq -c .valores)" = "[300]" ] && [ "$(api POST /protocolos/remota/equipos/medidor-tablero/escribir -o /dev/null -w "%{http_code}" -d "{\"clave\":\"voltaje\",\"valor\":1}")" = 400 ] && api GET "/events?machine=remota" | jq -r ".[] | select(.kind==\"protocolo_escritura\") | .detail" | grep -q "PLC bombas · Consigna → 30 bar"'
  check "explorador: lectura cruda por RS485 y excepción Modbus con su motivo" '[ "$(api POST /protocolos/remota/leer -d "{\"bus\":\"rs485\",\"unidad\":2,\"funcion\":4,\"dir\":1,\"cant\":2}" | jq -c .valores)" = "[65336,655]" ] && [ "$(api POST /protocolos/remota/leer -d "{\"bus\":\"rs485\",\"unidad\":1,\"funcion\":3,\"dir\":9500,\"cant\":1}" | jq -r .error)" = "excepción Modbus 2: dirección de registro inválida" ]'
  check "solo red local: Telnet y Modbus TCP hacia IP públicas → 400" '[ "$(api POST /protocolos/remota/terminal -o /dev/null -w "%{http_code}" -d "{\"tipo\":\"telnet\",\"host\":\"8.8.8.8\"}")" = 400 ] && [ "$(api POST /protocolos/remota/equipos -o /dev/null -w "%{http_code}" -d "{\"nombre\":\"x\",\"transporte\":\"tcp\",\"host\":\"200.1.1.1\"}")" = 400 ]'
  check "el cliente no ve ni configura Protocolos de equipos ajenos" '[ "$(scode h3 GET /protocolos/remota)" = 404 ] && [ "$(scode h3 PUT /protocolos/remota/buses/x -d "{}")" = 403 ] && [ "$(sapi h3 GET /protocolos | jq length)" = 0 ]'
  TNT=$(api POST /protocolos/remota/terminal -d '{"tipo":"telnet","host":"127.0.0.1","puerto":15723}' | jq -r .ticket)
  check "terminal Telnet en el navegador: login, comando y salida sin la negociación; ticket de un solo uso" 'node "$ROOT/test/term-client.js" "ws://127.0.0.1:$PORT/api/protocolos/ws?t=$TNT" "Battery State Of Charge" apc apc "detstatus -all" | grep -q "^OK" && ! node "$ROOT/test/term-client.js" "ws://127.0.0.1:$PORT/api/protocolos/ws?t=$TNT" "x" >/dev/null 2>&1 && wait_for "api GET \"/events?machine=remota\" | jq -r \".[] | select(.kind==\\\"terminal_protocolo_fin\\\") | .detail\" | grep -q \"Telnet 127.0.0.1:15723\""'
  SRT=$(api POST /protocolos/remota/terminal -d '{"tipo":"serie","bus":"rs485"}' | jq -r .ticket)
  check "terminal serie: abre el puerto del bus (el sondeo se pausa) y lo devuelve al cerrar" 'node "$ROOT/test/term-client.js" "ws://127.0.0.1:$PORT/api/protocolos/ws?t=$SRT" "__nada__" >/dev/null 2>&1; wait_for "api GET \"/events?machine=remota\" | jq -r \".[] | select(.kind==\\\"terminal_protocolo\\\") | .detail\" | grep -q \"serie rs485\"" && wait_for_long "[ \"\$(prv \".equipos[] | select(.id==\\\"medidor-tablero\\\") | .error\")\" = \"\" ]"'
  check "un bus en uso no se borra; quitar un equipo lo saca del agente" '[ "$(api DELETE /protocolos/remota/buses/rs485 -o /dev/null -w "%{http_code}")" = 409 ] && [ "$(api DELETE /protocolos/remota/equipos/variador-ausente | jq -r .deleted)" = variador-ausente ]'
  # ---------- Protocolos v2.11: pasarela Modbus, BACnet/IP y KNX ----------
  api PUT /protocolos/remota/buses/rs485 -d "{\"nombre\":\"RS485 tablero\",\"puerto\":\"$PTS\",\"baudios\":9600,\"pasarela\":{\"activo\":true,\"puerto\":15520}}" >/dev/null
  check "pasarela Modbus TCP → RTU: lee el bus por la red local y rechaza escrituras (solo lectura)" 'wait_for "[ \"\$(node \"$ROOT/test/modbus-tcp-client.js\" 15520 1 4 0 2)\" = 040442f2cccd ]" && [ "$(node "$ROOT/test/modbus-tcp-client.js" 15520 1 6 10 5)" = 8601 ] && [ "$(node "$ROOT/test/modbus-tcp-client.js" 15520 9 3 0 1)" = 830b ] && wait_for "api GET /protocolos/remota | jq -e \".buses[0].pasarelaEstado.peticiones >= 3\" >/dev/null" || { node "$ROOT/test/modbus-tcp-client.js" 15520 1 4 0 2; api GET /protocolos/remota | jq -c ".buses"; false; }'
  check "pasarela con acceso desde la red exige IP permitidas de la red local" '[ "$(api PUT /protocolos/remota/buses/rs485 -o /dev/null -w "%{http_code}" -d "{\"puerto\":\"$PTS\",\"pasarela\":{\"activo\":true,\"acceso\":\"red\"}}")" = 400 ] && [ "$(api PUT /protocolos/remota/buses/rs485 -o /dev/null -w "%{http_code}" -d "{\"puerto\":\"$PTS\",\"pasarela\":{\"activo\":true,\"acceso\":\"red\",\"permitidas\":\"8.8.8.8\"}}")" = 400 ]'
  check "BACnet: Who-Is encuentra el controlador y lista sus objetos con nombre, unidad y valor" '[ "$(api POST /protocolos/remota/bacnet/descubrir -d "{\"destino\":\"127.0.0.1\",\"puerto\":15747,\"segundos\":1}" | jq -r ".equipos[0] | \"\(.instancia) \(.nombre)\"")" = "1201 Controlador UMA" ] && [ "$(api POST /protocolos/remota/bacnet/objetos -d "{\"host\":\"127.0.0.1\",\"puerto\":15747,\"instancia\":1201}" | jq -r "[.total, .objetos[0].nombre, .objetos[0].unidad, .objetos[2].valor] | join(\"|\")")" = "6|Temperatura retorno|°C|23" ]'
  api POST /protocolos/remota/bacnet -d '{"nombre":"UMA piso 2","host":"127.0.0.1","puerto":15747,"instancia":1201,"intervalo":300,"cov":true,"objetos":[{"clave":"temp","nombre":"Temperatura retorno","tipo":"ai","instancia":1,"unidad":"°C"},{"clave":"consigna","nombre":"Consigna","tipo":"av","instancia":1,"unidad":"°C","escribible":true},{"clave":"vent","nombre":"Ventilador","tipo":"bv","instancia":1,"escribible":true},{"clave":"modo","nombre":"Modo","tipo":"msv","instancia":1}]}' >/dev/null
  bobj() { api GET /protocolos/remota | jq -r ".bacnet[0].objetos[] | select(.clave==\"$1\") | .valor"; }
  check "BACnet: lee los objetos y recibe los cambios por COV sin esperar el intervalo (300 s)" 'wait_for_long "[ \"\$(bobj consigna)\" = 23 ]" && [ "$(bobj vent)" = 0 ] && [ "$(bobj modo)" = 2 ] && T0=$(bobj temp) && wait_for "[ \"\$(bobj temp)\" != \"$T0\" ]" && [ "$(api GET /protocolos/remota | jq -r ".bacnet[0].covAt != null")" = true ]'
  check "BACnet: escribir con prioridad, liberar, límites y auditoría" '[ "$(api POST /protocolos/remota/bacnet/uma-piso-2/escribir -o /dev/null -w "%{http_code}" -d "{\"clave\":\"consigna\",\"valor\":21.5,\"prioridad\":8}")" = 200 ] && wait_for "[ \"\$(bobj consigna)\" = 21.5 ]" && api POST /protocolos/remota/bacnet/uma-piso-2/escribir -d "{\"clave\":\"consigna\",\"valor\":null,\"prioridad\":8}" >/dev/null && wait_for "[ \"\$(bobj consigna)\" = 23 ]" && [ "$(api POST /protocolos/remota/bacnet/uma-piso-2/escribir -o /dev/null -w "%{http_code}" -d "{\"clave\":\"consigna\",\"valor\":20,\"prioridad\":1}")" = 400 ] && [ "$(api POST /protocolos/remota/bacnet/uma-piso-2/escribir -o /dev/null -w "%{http_code}" -d "{\"clave\":\"temp\",\"valor\":20}")" = 400 ] && api GET "/events?machine=remota" | jq -r ".[] | select(.kind==\"bacnet_escritura\") | .detail" | grep -q "UMA piso 2 · Consigna → 21.5 °C (prioridad 8)"'
  check "BACnet → Telemetría con nombre y unidad" 'wait_for "[ \"\$(api GET /telemetry/remota | jq -r \".metrics[] | select(.key==\\\"bacnet.uma-piso-2.temp\\\") | .label + \\\"|\\\" + .unit\")\" = \"UMA piso 2 · Temperatura retorno|°C\" ]"'
  api PUT /protocolos/remota/knx -d '{"host":"127.0.0.1","puerto":15771}' >/dev/null
  CSV=$(printf '"Group name";"Address";"Central";"Unfiltered";"Description";"DatapointType";"Security"\r\n"Luces";"1/-/-";"";"";"";"";"Auto"\r\n"Luz recepción";"1/1/1";"";"";"";"DPST-1-1";"Auto"\r\n"Luz recepción estado";"1/1/2";"";"";"";"DPST-1-1";"Auto"\r\n"Dimmer sala";"1/2/1";"";"";"";"DPST-5-1";"Auto"\r\n"Temperatura sala";"3/1/1";"";"";"";"DPST-9-1";"Auto"\r\n"Pantalla";"4/0/1";"";"";"";"DPST-16-0";"Auto"\r\n' | base64 -w0)
  check "KNX: importar el CSV de ETS (sin guardar) reconoce direcciones y tipos de dato" '[ "$(api POST /protocolos/remota/knx/importar -d "{\"nombre\":\"sede.csv\",\"b64\":\"$CSV\"}" | jq -r "[.total, .soportadas, .direcciones[3].dpt, .direcciones[4].dpt] | map(tostring) | join(\"|\")")" = "5|4|9.001|null" ] && [ "$(api GET /protocolos/remota | jq ".knx.direcciones | length")" = 0 ]'
  api PUT /protocolos/remota/knx/direcciones -d '{"importado":"sede.csv","direcciones":[{"ga":"1/1/1","nombre":"Luz recepción","dpt":"1.001","escribible":true},{"ga":"1/1/2","nombre":"Luz recepción estado","dpt":"1.001","telemetria":true},{"ga":"1/2/1","nombre":"Dimmer sala","dpt":"5.001","escribible":true},{"ga":"3/1/1","nombre":"Temperatura sala","dpt":"9.001","telemetria":true}]}' >/dev/null
  kv() { api GET /protocolos/remota | jq -r ".knx.direcciones[] | select(.ga==\"$1\") | .valor"; }
  check "KNX: túnel con la interfaz y telegramas del bus (temperatura DPT 9) a Telemetría" 'wait_for_long "[ \"\$(api GET /protocolos/remota | jq -r \".knx.conectado\")\" = true ]" && [ "$(api GET /protocolos/remota | jq -r .knx.ia)" = 1.1.250 ] && wait_for "[ -n \"\$(kv 3/1/1)\" ]" && wait_for "[ \"\$(api GET /telemetry/remota | jq -r \".metrics[] | select(.key==\\\"knx.g3_1_1\\\") | .label + \\\"|\\\" + .unit\")\" = \"Temperatura sala|°C\" ]" && ! api GET /telemetry/remota | jq -e "any(.metrics[]; .key==\"knx.g1_2_1\")" >/dev/null'
  check "KNX: encender la luz (DPT 1) y el actuador responde su estado; dimmer 40 % y lectura del bus; auditado" '[ "$(api POST /protocolos/remota/knx/escribir -o /dev/null -w "%{http_code}" -d "{\"ga\":\"1/1/1\",\"valor\":1}")" = 200 ] && wait_for "[ \"\$(kv 1/1/2)\" = 1 ]" && api POST /protocolos/remota/knx/escribir -d "{\"ga\":\"1/2/1\",\"valor\":40}" >/dev/null && [ "$(api POST /protocolos/remota/knx/leer -d "{\"ga\":\"1/2/1\"}" | jq -r .valor)" = 40 ] && [ "$(api POST /protocolos/remota/knx/escribir -o /dev/null -w "%{http_code}" -d "{\"ga\":\"3/1/1\",\"valor\":20}")" = 400 ] && [ "$(api POST /protocolos/remota/knx/escribir -o /dev/null -w "%{http_code}" -d "{\"ga\":\"1/2/1\",\"valor\":140}")" = 502 ] && api GET "/events?machine=remota" | jq -r ".[] | select(.kind==\"knx_escritura\") | .detail" | grep -q "1/1/1 Luz recepción → 1"'
  MON=$(api POST /protocolos/remota/terminal -d '{"tipo":"knx_monitor"}' | jq -r .ticket)
  check "KNX: monitor de bus en vivo por WebSocket (ticket de un uso) con valor decodificado" 'node "$ROOT/test/knx-monitor-client.js" "ws://127.0.0.1:$PORT/api/protocolos/ws?t=$MON" 3/1/1 | grep -q "^OK 1.1.20 → 3/1/1 escribir .*°C (Temperatura sala)" && ! node "$ROOT/test/knx-monitor-client.js" "ws://127.0.0.1:$PORT/api/protocolos/ws?t=$MON" 3/1/1 >/dev/null 2>&1 && wait_for "api GET \"/events?machine=remota\" | jq -r \".[] | select(.kind==\\\"monitor_knx_fin\\\") | .detail\" | grep -q telegramas"'
  check "BACnet/KNX: el cliente no ve ni configura equipos ajenos" '[ "$(scode h3 PUT /protocolos/remota/knx -d "{}")" = 403 ] && [ "$(scode h3 POST /protocolos/remota/bacnet/descubrir -d "{}")" = 403 ]'
  api POST /machines/remota/installer -d "{\"platform\":\"linux\",\"token\":\"$RTOKEN\"}" > "$WORK/inst-agente.sh"
  check "el instalador Linux de una máquina con VNC instala el agente desde el hub" 'bash -n "$WORK/inst-agente.sh" && grep -q "/descargas/iit-agente-linux-\$ARCH" "$WORK/inst-agente.sh" && grep -q "\"machine\":\"remota\"" "$WORK/inst-agente.sh"'
else
  echo "  (WebRTC omitido: compile el agente con agente/compilar.sh)"
fi
check "cada sesión queda en la actividad con su autor y duración" '[ "$(api GET "/events?machine=remota&limit=1000" | jq "[.[] | select(.kind==\"sesion_remota\")] | length")" -ge 1 ] && api GET "/events?machine=remota&limit=1000" | jq -r ".[] | select(.kind==\"sesion_remota_fin\") | .detail" | grep -q " s · "'
echo "13b. Correo saliente (SMTP)"
check "sin SMTP configurado, enviar prueba → 400" '[ "$(api POST /mail/test -o /dev/null -w "%{http_code}" -d "{\"to\":\"x@ej.com\"}")" = 400 ]'
api PUT /mail/settings -d '{"host":"127.0.0.1","port":19550,"secure":"none","user":"hub@iit","pass":"claveSMTP","fromName":"Soporte IIT","fromAddr":"soporte@infraestructura-it.com"}' >/dev/null
check "la clave SMTP no se devuelve en la API (solo passSet)" '[ "$(api GET /mail/settings | jq -r ".pass // \"no\"")" = no ] && [ "$(api GET /mail/settings | jq -r .passSet)" = true ] && [ "$(api GET /mail/settings | jq -r .configured)" = true ]'
check "remitente inválido → 400" '[ "$(api PUT /mail/settings -o /dev/null -w "%{http_code}" -d "{\"fromAddr\":\"no-es-correo\"}")" = 400 ]'
check "destinatario inválido en la prueba → 400" '[ "$(api POST /mail/test -o /dev/null -w "%{http_code}" -d "{\"to\":\"malo\"}")" = 400 ]'
: > "$MAIL_OUT"
check "envía correo de prueba por SMTP (llega al mock, autenticado)" 'api POST /mail/test -d "{\"to\":\"tecnico@ej.com\"}" | jq -e .sent >/dev/null && wait_for "grep -q tecnico@ej.com \"$MAIL_OUT\""'
: > "$MAIL_OUT"
check "envía por correo el link de conexión de un equipo" 'api POST /machines/remota/remote/email -d "{\"to\":\"cliente@ej.com\",\"service\":\"vnc\"}" | jq -e .sent >/dev/null && wait_for "grep -q cliente@ej.com \"$MAIL_OUT\""'
check "el correo lleva el link remoto.html con la máquina" 'python3 -c "
import json,base64,re
d=json.loads(open(\"$MAIL_OUT\").read().strip().splitlines()[-1])[\"data\"]
out=b\"\"
for ln in d.replace(\"\r\",\"\").split(\"\n\"):
    if re.fullmatch(r\"[A-Za-z0-9+/]{8,}={0,2}\", ln):
        out += base64.b64decode(ln)
import sys; sys.exit(0 if b\"remoto.html?m=remota\" in out else 1)"'
check "el envío del link queda auditado (link_enviado)" 'api GET "/events?machine=remota" | jq -e "any(.[]; .kind==\"link_enviado\")" >/dev/null'
check "destinatario inválido en el link → 400" '[ "$(api POST /machines/remota/remote/email -o /dev/null -w "%{http_code}" -d "{\"to\":\"malo\",\"service\":\"vnc\"}")" = 400 ]'

api DELETE /machines/remota >/dev/null

echo "13c. Fallas / incidencias"
api PUT /alerts/settings -d '{"graceSeconds":2}' >/dev/null
FID=$(api POST /incidents -d "{\"machineId\":\"$ID\",\"title\":\"Pantalla azul en arranque\",\"description\":\"reinicia solo\"}" | jq -r .id)
check "crea una falla manual (abierta)" '[ -n "$FID" ] && [ "$(api GET /incidents | jq -r "[.[]|select(.id==\"$FID\")][0].status")" = abierta ]'
check "falla sin título → 400" '[ "$(api POST /incidents -o /dev/null -w "%{http_code}" -d "{\"title\":\"\"}")" = 400 ]'
check "pasar a en proceso y resolver (guarda resolved_at)" 'api PATCH /incidents/$FID -d "{\"status\":\"en_proceso\"}" | jq -e ".status==\"en_proceso\"" >/dev/null && api PATCH /incidents/$FID -d "{\"status\":\"resuelta\"}" | jq -e ".status==\"resuelta\" and .resolvedAt!=null" >/dev/null'
check "estado inválido → 400" '[ "$(api PATCH /incidents/$FID -o /dev/null -w "%{http_code}" -d "{\"status\":\"xxx\"}")" = 400 ]'
check "guarda la referencia de orden de servicio" 'api PATCH /incidents/$FID -d "{\"orderRef\":\"OS-1042\",\"status\":\"exportada\"}" | jq -e ".orderRef==\"OS-1042\" and .status==\"exportada\"" >/dev/null'
check "falla inexistente → 404" '[ "$(api PATCH /incidents/f_noexiste -o /dev/null -w "%{http_code}" -d "{\"status\":\"abierta\"}")" = 404 ]'
# Automática: equipo habilitado que nunca se conecta → falla "equipo_fuera" tras la gracia
api POST /machines -d '{"name":"Sin conectar","id":"sin-conectar","services":[{"name":"vnc","type":"stcp","localPort":5900}]}' >/dev/null
check "equipo fuera de línea abre falla automática" 'wait_for_long "[ \"\$(api GET \"/incidents?status=abierta\" | jq \"[.[]|select(.machineId==\\\"sin-conectar\\\" and .type==\\\"equipo_fuera\\\")]|length\")\" -ge 1 ]"'
check "el resumen cuenta las fallas abiertas (para el badge)" '[ "$(api GET /summary | jq -r ".incidents.open")" -ge 1 ]'
check "el filtro por estado funciona" '[ "$(api GET "/incidents?status=exportada" | jq "[.[]|select(.id==\"$FID\")]|length")" = 1 ] && [ "$(api GET "/incidents?status=abierta" | jq "[.[]|select(.id==\"$FID\")]|length")" = 0 ]'
api DELETE /machines/sin-conectar >/dev/null

echo "13d. Videoatención (citas, WebRTC)"
NOW=$(date +%s)
CODE=$(api POST /citas -d "{\"title\":\"Soporte de prueba\",\"startsAt\":$NOW,\"durationMin\":60}" | jq -r .code)
check "crea una cita y entrega un código" '[ -n "$CODE" ] && [ ${#CODE} -ge 4 ]'
check "entrar con el código dentro de la ventana → ticket" '[ "$(api POST /citas/join -d "{\"code\":\"$CODE\"}" | jq -r ".ticket | length>0")" = true ]'
check "código inexistente → 404" '[ "$(api POST /citas/join -o /dev/null -w "%{http_code}" -d "{\"code\":\"NOEXISTE9\"}")" = 404 ]'
FUT=$((NOW + 7200))
api POST /citas -d "{\"title\":\"Futura\",\"startsAt\":$FUT,\"durationMin\":30,\"code\":\"FUTURA-1\"}" >/dev/null
check "antes de la ventana → 409 con la hora de inicio" '[ "$(api POST /citas/join -o "$WORK/fut.json" -w "%{http_code}" -d "{\"code\":\"FUTURA-1\"}")" = 409 ] && [ "$(jq -r .startsAt "$WORK/fut.json")" = "$FUT" ]'
check "código duplicado al crear → 409" '[ "$(api POST /citas -o /dev/null -w "%{http_code}" -d "{\"title\":\"x\",\"startsAt\":$NOW,\"code\":\"FUTURA-1\"}")" = 409 ]'
CID=$(api GET /citas | jq -r '[.[]|select(.title=="Soporte de prueba")][0].id')
check "ticket del agente desde el panel (abrir sala)" '[ "$(api POST /citas/$CID/sala | jq -r ".ticket | length>0")" = true ]'
: > "$MAIL_OUT"
check "envía la cita por correo (link + código, SMTP ya configurado en 13b)" 'api POST /citas/$CID/email -d "{\"to\":\"citacliente@ej.com\"}" | jq -e .sent >/dev/null && wait_for "grep -q citacliente@ej.com \"$MAIL_OUT\""'
check "correo de cita a destinatario inválido → 400" '[ "$(api POST /citas/$CID/email -o /dev/null -w "%{http_code}" -d "{\"to\":\"malo\"}")" = 400 ]'
CWSU="ws://127.0.0.1:$PORT/api/citas/ws?t="
T1=$(api POST /citas/join -d "{\"code\":\"$CODE\"}" | jq -r .ticket)
T2=$(api POST /citas/join -d "{\"code\":\"$CODE\"}" | jq -r .ticket)
check "la sala relaya señalización y chat entre dos participantes" 'node "$ROOT/test/cita-relay.js" "$CWSU$T1" "$CWSU$T2" | grep -q "^OK"'
check "la llamada queda en el registro con su código" 'wait_for "[ \"\$(api GET /citas/calls | jq \"[.[]|select(.code==\\\"$CODE\\\")]|length\")\" -ge 1 ]"'
check "el registro de llamadas guarda duración y participantes" 'api GET /citas/calls | jq -e "[.[]|select(.code==\"$CODE\")][0] | (.peers>=1) and (.participants|length>=1)" >/dev/null'
check "ticket inválido en la sala → rechazado" '! node "$ROOT/test/cita-relay.js" "${CWSU}inventado" "${CWSU}tampoco" 2>/dev/null | grep -q "^OK"'
check "cancelar la cita invalida el código" 'api PATCH /citas/$CID -d "{\"cancel\":true}" >/dev/null; [ "$(api POST /citas/join -o /dev/null -w "%{http_code}" -d "{\"code\":\"$CODE\"}")" = 409 ]'
check "eliminar la cita" '[ "$(api DELETE /citas/$CID | jq -r .deleted)" = true ]'

echo "13e. Datacenter (sensores, energía, cámaras)"
DCTOKEN=$(api POST /machines -d '{"name":"DC Sede","id":"dc-sede","services":[{"name":"vnc","type":"stcp","localPort":5900}]}' | jq -r .token)
SID=$(api POST /dc/sensors -d '{"machineId":"dc-sede","kind":"temperatura","name":"Temp Rack","link":"rs232","warnHigh":28,"critHigh":35}' | jq -r .id)
check "crea un sensor de temperatura" '[ -n "$SID" ] && [ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$SID\")][0].kind")" = temperatura ]'
check "clave duplicada en el mismo equipo → 409" '[ "$(api POST /dc/sensors -o /dev/null -w "%{http_code}" -d "{\"machineId\":\"dc-sede\",\"kind\":\"temperatura\",\"name\":\"Temp Rack\"}")" = 409 ]'
dcpost() { curl -s -X POST -H "X-IIT-Machine: dc-sede" -H "Authorization: Bearer $DCTOKEN" -H "Content-Type: application/json" "$API/dc/ingest" -d "$1"; }
check "ingesta con token de máquina acepta la lectura (push)" '[ "$(dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":24}]}" | jq -r .accepted)" = 1 ]'
check "token inválido en la ingesta → 401" '[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-IIT-Machine: dc-sede" -H "Authorization: Bearer malo" -H "Content-Type: application/json" "$API/dc/ingest" -d "{\"readings\":[]}")" = 401 ]'
check "ingesta a sensor inexistente se reporta sin aceptar" '[ "$(dcpost "{\"readings\":[{\"key\":\"no-existe\",\"value\":1}]}" | jq -r ".accepted")" = 0 ]'
check "lectura crítica marca el sensor en crit" 'dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":40}]}" >/dev/null; [ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$SID\")][0].status")" = crit ]'
check "el historial devuelve muestras por rango" '[ "$(api GET "/dc/sensors/$SID/history?range=24h" | jq ".points|length")" -ge 1 ]'
check "entrar en crítico envía dc_alert por los canales, en español" 'wait_for "grep -q dc_alert \"$WORK/hooks.log\""'
check "el aviso trae el valor y la unidad" 'jq -r "select(.type==\"dc_alert\") | .text" "$WORK/hooks.log" | grep -q "Temp Rack en crítico: 40 °C"'
: > "$WORK/hooks.log"
dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":41}]}" >/dev/null; sleep 1
check "seguir en crítico no repite el aviso" '! grep -q dc_alert "$WORK/hooks.log"'
dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":22}]}" >/dev/null
check "volver a normal → estado ok y aviso dc_ok" '[ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$SID\")][0].status")" = ok ] && wait_for "grep -q dc_ok \"$WORK/hooks.log\""'
dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":30}]}" >/dev/null
check "entre aviso y crítico el estado es warn, sin alerta" '[ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$SID\")][0].status")" = warn ] && ! grep -q dc_alert "$WORK/hooks.log"'
check "lectura no numérica se rechaza sin tumbar el lote" '[ "$(dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":\"abc\"},{\"key\":\"temp-rack\",\"value\":23}]}" | jq -r .accepted)" = 1 ]'
check "ingesta sin lecturas → 400" '[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-IIT-Machine: dc-sede" -H "Authorization: Bearer $DCTOKEN" -H "Content-Type: application/json" "$API/dc/ingest" -d "{}")" = 400 ]'
check "ajustar umbrales por PATCH cambia el estado en la próxima lectura" 'api PATCH /dc/sensors/$SID -d "{\"warnHigh\":20,\"critHigh\":25}" >/dev/null; dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":26}]}" >/dev/null; [ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$SID\")][0].status")" = crit ]'
api PATCH /dc/sensors/$SID -d '{"enabled":false}' >/dev/null
check "sensor deshabilitado no acepta lecturas" '[ "$(dcpost "{\"readings\":[{\"key\":\"temp-rack\",\"value\":1}]}" | jq -r ".results[0].status")" = deshabilitado ]'
api PATCH /dc/sensors/$SID -d '{"enabled":true}' >/dev/null
AID=$(api POST /dc/sensors -d '{"machineId":"dc-sede","kind":"apertura","name":"Puerta Rack"}' | jq -r .id)
dcpost "{\"readings\":[{\"key\":\"puerta-rack\",\"event\":{\"state\":\"abierto\",\"user\":\"jairo\",\"result\":\"denegado\"}}]}" >/dev/null
check "apertura biométrica denegada → crit y evento registrado" '[ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$AID\")][0].status")" = crit ] && [ "$(api GET "/dc/sensors/$AID/events" | jq "length")" -ge 1 ]'
EID=$(api POST /dc/sensors -d '{"machineId":"dc-sede","kind":"energia","name":"Tablero"}' | jq -r .id)
dcpost "{\"readings\":[{\"key\":\"tablero\",\"phases\":{\"v\":[120,119,121],\"i\":[5,6,4],\"f\":60}}]}" >/dev/null
check "energía guarda las 3 fases (voltaje/corriente)" '[ "$(api GET /dc/sensors | jq -r "[.[]|select(.id==\"$EID\")][0].lastExtra.v[1]")" = 119 ]'
check "tipo de sensor inválido → 400" '[ "$(api POST /dc/sensors -o /dev/null -w "%{http_code}" -d "{\"machineId\":\"dc-sede\",\"kind\":\"xxx\",\"name\":\"y\"}")" = 400 ]'
CAMID=$(api POST /dc/cameras -d '{"machineId":"dc-sede","name":"Cam Pasillo","rtspUrl":"rtsp://u:p@10.0.0.5:554/s1","location":"Rack 3"}' | jq -r .id)
check "crea una cámara con RTSP" '[ -n "$CAMID" ] && [ "$(api GET /dc/cameras | jq "[.[]|select(.id==\"$CAMID\")]|length")" = 1 ]'
check "instantánea sin URL http → 400" '[ "$(api GET /dc/cameras/$CAMID/snapshot -o /dev/null -w "%{http_code}")" = 400 ]'
mkdir -p "$WORK/cam"; printf '\xff\xd8\xff\xe0JFIFtest\xff\xd9' > "$WORK/cam/snap.jpg"
python3 -m http.server 18777 --bind 127.0.0.1 --directory "$WORK/cam" >/dev/null 2>&1 & PIDS+=($!)
wait_for "curl -s -o /dev/null http://127.0.0.1:18777/snap.jpg"
CAM2=$(api POST /dc/cameras -d '{"machineId":"dc-sede","name":"Cam Snap","snapshotUrl":"http://127.0.0.1:18777/snap.jpg"}' | jq -r .id)
check "el proxy de instantánea trae la imagen de la cámara" '[ "$(api GET /dc/cameras/$CAM2/snapshot -o /dev/null -w "%{http_code}")" = 200 ]'
check "la clave RTSP de la cámara no sale en la vista pública (maskUrl)" '[ "$(node -e "console.log(require(\"$ROOT/api/src/datacenter.js\").maskUrl(\"rtsp://u:p@10.0.0.5:554/s1\"))")" = "rtsp://u:***@10.0.0.5:554/s1" ]'
check "instantánea de cámara inalcanzable → 502" 'CAM3=$(api POST /dc/cameras -d "{\"machineId\":\"dc-sede\",\"name\":\"Cam Muerta\",\"snapshotUrl\":\"http://127.0.0.1:18778/x.jpg\"}" | jq -r .id); [ "$(api GET /dc/cameras/$CAM3/snapshot -o /dev/null -w "%{http_code}")" = 502 ]'
check "URL de cámara con esquema inválido → 400" '[ "$(api POST /dc/cameras -o /dev/null -w "%{http_code}" -d "{\"machineId\":\"dc-sede\",\"name\":\"x\",\"rtspUrl\":\"file:///etc/passwd\"}")" = 400 ]'
check "máquina deshabilitada no puede enviar lecturas → 401" 'api PATCH /machines/dc-sede -d "{\"enabled\":false}" >/dev/null; c=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-IIT-Machine: dc-sede" -H "Authorization: Bearer $DCTOKEN" -H "Content-Type: application/json" "$API/dc/ingest" -d "{\"readings\":[{\"key\":\"temp-rack\",\"value\":1}]}"); api PATCH /machines/dc-sede -d "{\"enabled\":true}" >/dev/null; [ "$c" = 401 ]'
check "elimina sensor y cámara" '[ "$(api DELETE /dc/sensors/$SID | jq -r .deleted)" = true ] && [ "$(api DELETE /dc/cameras/$CAMID | jq -r .deleted)" = true ]'
# Diagrama Tier I del Datacenter (v2.6): vincular equipos del dibujo con fuentes en vivo
ddel() { api GET /dc/diagram/dc-sede | jq -r ".elements[] | select(.id==\"$1\") | .$2"; }
check "diagrama: la plantilla Tier I trae sala y unifilar (16 equipos, sin vincular)" '[ "$(api GET /dc/diagram/dc-sede | jq "[.tier, (.elements|length), ([.elements[]|select(.status==\"none\")]|length)] | map(tostring) | join(\",\")" -r)" = "I,16,16" ]'
check "diagrama: vincular el control de acceso a la apertura denegada lo pinta en crítico" '[ "$(api PUT /dc/diagram/dc-sede/elements/acceso -d "{\"links\":[{\"type\":\"dc\",\"ref\":\"$AID\"}]}" | jq -r .status)" = crit ] && [ "$(api GET /dc/diagram/dc-sede | jq .summary.crit)" -ge 1 ]'
check "diagrama: el tablero de entrada muestra las fases y su nombre propio" 'api PUT /dc/diagram/dc-sede/elements/tablero_entrada -d "{\"label\":\"TGBT\",\"links\":[{\"type\":\"dc\",\"ref\":\"$EID\"}]}" >/dev/null && [ "$(ddel tablero_entrada label)" = TGBT ] && ddel tablero_entrada "links[0].text" | grep -q " V"'
check "diagrama: elemento desconocido → 404; fuente inexistente o de otro equipo → 400/404" '[ "$(api PUT /dc/diagram/dc-sede/elements/foo -o /dev/null -w "%{http_code}" -d "{}")" = 404 ] && [ "$(api PUT /dc/diagram/dc-sede/elements/ups -o /dev/null -w "%{http_code}" -d "{\"links\":[{\"type\":\"dc\",\"ref\":\"no-existe\"}]}")" = 400 ] && [ "$(api PUT /dc/diagram/dc-sede/elements/ups -o /dev/null -w "%{http_code}" -d "{\"links\":[{\"type\":\"dc\",\"machineId\":\"no-existe\",\"ref\":\"x\"}]}")" = 404 ]'
check "diagrama: ocultar un equipo que no existe en la sede y ofrecer fuentes para vincular" '[ "$(api PUT /dc/diagram/dc-sede/elements/pdu_3 -d "{\"hidden\":true,\"links\":[]}" | jq -r .hidden)" = true ] && [ "$(api GET /dc/diagram/dc-sede/sources | jq "[.sources[]|select(.type==\"dc\")]|length")" -ge 2 ]'
check "diagrama: la ventana Datacenter carga el diagrama" 'curl -s "http://127.0.0.1:$PORT/datacenter.html" | grep -q "src=\"dc-diagrama.js\"" && [ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/dc-diagrama.js")" = 200 ]'
api DELETE /machines/dc-sede >/dev/null

echo "13f. Telemetría MQTT (broker del hub por el túnel privado)"
TMPY="$ROOT/api/public/clientes/iit-telemetria.py"
hub_mqtt_online() { curl -s -u admin:dash-e2e http://127.0.0.1:7500/api/proxy/stcp | jq -e '.proxies[] | select(.name=="_hub.mqtt" and .status=="online")' >/dev/null; }
tmpub() { IIT_USUARIO="$TMID" IIT_CLAVE="$1" IIT_PUERTO=11883 timeout 10 python3 "$TMPY" publicar "$2" "$3" >/dev/null 2>&1; }
tmval() { api GET /telemetry/$TMID | jq -r ".metrics[] | select(.key==\"$1\") | .$2"; }
api POST /machines -d '{"name":"Sensor MQTT"}' > "$WORK/tm.json"
TMID=$(jq -r .machine.id "$WORK/tm.json"); mkdir -p "$WORK/tm"
jq -r .frpcToml "$WORK/tm.json" > "$WORK/tm/frpc.toml"
check "el broker escucha solo en 127.0.0.1 y el hub lo publica por stcp (_hub.mqtt)" 'grep -q "MQTT en 127.0.0.1:18883" "$WORK/api.log" && wait_for_long hub_mqtt_online'
check "sin telemetría activa no hay visitante MQTT en los accesos" '! api GET /machines/$TMID/accesos.toml | grep -q iit-mqtt'
api POST /telemetry/$TMID/credentials > "$WORK/tmcred.json"
TMPW=$(jq -r .password "$WORK/tmcred.json")
check "Telemetría, Control y Datacenter tienen el botón para volver al panel" 'for f in telemetria.html control.html datacenter.html; do curl -s "http://127.0.0.1:$PORT/$f" | grep -q "class=\"btn small volver-panel\" href=\"/\"" || exit 1; done'
check "barra de rango con zoom: el hub sirve zoom.js y lo cargan Telemetría, Datacenter y el panel (SNMP)" '[ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/zoom.js")" = 200 ] && for f in telemetria.html datacenter.html index.html; do curl -s "http://127.0.0.1:$PORT/$f" | grep -q "src=\"zoom.js\"" || exit 1; done'
check "activar la telemetría entrega la clave una sola vez" '[ ${#TMPW} -ge 40 ] && [ "$(jq -r .connection.username "$WORK/tmcred.json")" = "$TMID" ] && [ "$(api GET /telemetry/$TMID | jq "has(\"password\")")" = false ]'
# (la sesión vigente del usuario de cliente es h3; tec1 quedó deshabilitado en la sección 11)
check "el cliente no activa telemetría ni ve equipos de otros" '[ "$(scode h3 POST /telemetry/$HOT/credentials)" = 403 ] && [ "$(scode h3 GET /telemetry/$TMID)" = 404 ] && [ "$(sapi h3 GET /telemetry | jq length)" = 0 ]'
api GET /machines/$TMID/accesos.toml > "$WORK/tm/accesos-$TMID.toml"
check "el archivo de accesos trae el visitante del broker" 'grep -q "serverUser = \"_hub\"" "$WORK/tm/accesos-$TMID.toml" && grep -q "serverName = \"mqtt\"" "$WORK/tm/accesos-$TMID.toml" && grep -q "bindPort = 11883" "$WORK/tm/accesos-$TMID.toml"'
( cd "$WORK/tm" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & TMPID=$!; PIDS+=($TMPID)
check "el equipo publica JSON por el túnel y aparecen las métricas" 'wait_for_long "tmpub \"$TMPW\" datos \"{\\\"temp\\\":24.5,\\\"hum\\\":61}\"" && [ "$(tmval temp value)" = 24.5 ] && [ "$(tmval temp unit)" = "°C" ] && [ "$(tmval hum value)" = 61 ]'
check "un valor por topic también se acepta" 'tmpub "$TMPW" ups/carga 55 && [ "$(tmval ups.carga value)" = 55 ]'
check "clave equivocada → rechazada y auditada" '! tmpub clave-mala temp 1 && wait_for "api GET \"/events?machine=$TMID\" | jq -r \".[].kind\" | grep -q mqtt_rechazado"'
check "el estado del broker muestra el listener local y el túnel" 'api GET /telemetry/status | jq -e ".listeners[] | select(.kind==\"tcp\" and .port==18883)" >/dev/null && [ "$(api GET /telemetry/status | jq -r .tunnel)" = true ]'
check "umbrales inválidos → 400" '[ "$(scode admin PATCH /telemetry/$TMID/metrics/temp -d "{\"critLow\":40,\"critHigh\":30}")" = 400 ] && [ "$(scode admin PATCH /telemetry/$TMID/metrics/temp -d "{\"warnHigh\":\"mucho\"}")" = 400 ]'
: > "$WORK/hooks.log"
api PATCH /telemetry/$TMID/metrics/temp -d '{"label":"Temperatura rack","warnHigh":28,"critHigh":30}' >/dev/null
check "lectura crítica → estado crit y alerta tm_alert al webhook" 'tmpub "$TMPW" temp 35 && [ "$(tmval temp status)" = crit ] && wait_for "grep -q \"\\\"type\\\":\\\"tm_alert\\\"\" $WORK/hooks.log" && jq -r "select(.type==\"tm_alert\") | .text" "$WORK/hooks.log" | grep -q "Temperatura rack en crítico"'
check "al normalizarse → tm_ok" 'tmpub "$TMPW" temp 22 && wait_for "grep -q \"\\\"type\\\":\\\"tm_ok\\\"\" $WORK/hooks.log" && [ "$(tmval temp status)" = ok ]'
# Tablero (v2.8): KPIs de la operación, métricas destacadas y visibilidad
check "Tablero: el hub sirve la ventana y el panel carga la franja de indicadores" '[ "$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/kpi-ui.js")" = 200 ] && curl -s "http://127.0.0.1:$PORT/tablero.html" | grep -q "src=\"tablero.js\"" && for f in index.html telemetria.html tablero.html; do curl -s "http://127.0.0.1:$PORT/$f" | grep -q "src=\"kpi-ui.js\"" || exit 1; done && curl -s "http://127.0.0.1:$PORT/index.html" | grep -q "id=\"tablero-btn\""'
check "Tablero: la alerta de telemetría cuenta en alertas por tipo y hay actividad" 'api GET /tablero > "$WORK/tb.json" && [ "$(jq ".alertas.porTipo[] | select(.tipo==\"tm_alert\") | .n" "$WORK/tb.json")" -ge 1 ] && [ "$(jq ".alertas.hoy" "$WORK/tb.json")" -ge 1 ] && jq -e ".actividad | type == \"array\"" "$WORK/tb.json" >/dev/null && jq -e ".equipos.total >= 1 and (.fallas.dias | length) == 7" "$WORK/tb.json" >/dev/null'
check "Tablero: la disponibilidad se muestrea con frps en línea" 'wait_for_long "[ \"\$(api GET /tablero | jq .equipos.disponibilidad.hoy)\" != null ]"'
check "métrica: forma de mostrar y rango del medidor validados" '[ "$(scode admin PATCH /telemetry/$TMID/metrics/temp -d "{\"widget\":\"torta\"}")" = 400 ] && [ "$(scode admin PATCH /telemetry/$TMID/metrics/temp -d "{\"gaugeMin\":50,\"gaugeMax\":10}")" = 400 ]'
api PATCH /telemetry/$TMID/metrics/temp -d '{"widget":"medidor","gaugeMin":0,"gaugeMax":50,"featured":true}' >/dev/null
check "métrica destacada: aparece en el Tablero con su medidor" '[ "$(tmval temp widget)" = medidor ] && [ "$(tmval temp gaugeMax)" = 50 ] && [ "$(api GET /tablero | jq -r ".telemetria.destacadas[] | select(.key==\"temp\") | .widget + \"/\" + .machineId")" = "medidor/$TMID" ]'
check "Tablero del cliente: sin actividad ni sesiones y sin equipos ajenos" 'sapi h3 GET /tablero > "$WORK/tb-h3.json" && jq -e "has(\"actividad\") | not" "$WORK/tb-h3.json" >/dev/null && jq -e "has(\"sesiones\") | not" "$WORK/tb-h3.json" >/dev/null && [ "$(jq ".equipos.total" "$WORK/tb-h3.json")" = "$(sapi h3 GET /machines | jq length)" ] && [ "$(jq "[.telemetria.destacadas[] | select(.machineId==\"$TMID\")] | length" "$WORK/tb-h3.json")" = 0 ]'
check "Tablero: el técnico o cliente no edita métricas destacadas" '[ "$(scode h3 PATCH /telemetry/$TMID/metrics/temp -d "{\"featured\":false}")" != 200 ]'
check "la serie trae el mínimo y el máximo del minuto" '[ "$(api GET "/telemetry/$TMID/series?keys=temp&range=1h" | jq ".series.temp.points[-1][3]")" = 35 ] && [ "$(scode admin GET "/telemetry/$TMID/series?keys=temp&range=3h")" = 400 ]'
TMDC=$(api POST /dc/sensors -d "{\"machineId\":\"$TMID\",\"kind\":\"humedad\",\"name\":\"Hum\"}" | jq -r .id)
check "la métrica alimenta el sensor del Datacenter con la misma clave" 'tmpub "$TMPW" datos "{\"hum\":58}" && [ "$(api GET /dc/sensors | jq -r ".[]|select(.id==\"$TMDC\")|.lastValue")" = 58 ]'
check "borrar una métrica borra su historial" '[ "$(scode admin DELETE /telemetry/$TMID/metrics/ups.carga)" = 200 ] && [ "$(api GET /telemetry/$TMID | jq "[.metrics[].key] | index(\"ups.carga\")")" = null ]'
TMPW2=$(api POST /telemetry/$TMID/credentials | jq -r .password)
check "rotar la clave: la vieja deja de servir y la nueva entra" '! tmpub "$TMPW" temp 23 && tmpub "$TMPW2" temp 23 && [ "$(tmval temp value)" = 23 ]'
# Un solo comando: el código con telemetría activa, rota la clave y el instalador Linux deja el cliente funcionando
TMCODE=$(api POST /enrollments -d "{\"machine\":\"$TMID\",\"telemetry\":true,\"autoServices\":false}" | jq -r .code)
# (otra IP: la sección 12 deja bloqueada a 127.0.0.1 por intentos fallidos a propósito)
curl -s -H "Content-Type: application/json" -H "X-Forwarded-For: 10.20.30.40" "$API/enroll" -d "{\"code\":\"$TMCODE\",\"platform\":\"linux\",\"hostname\":\"sensor\"}" > "$WORK/tm-inst.sh"
TMPW3=$(grep -o "IIT_CLAVE='[A-Za-z0-9_-]*'" "$WORK/tm-inst.sh" | cut -d"'" -f2)
check "código con telemetría: el instalador Linux trae el túnel MQTT y el cliente con la clave" 'bash -n "$WORK/tm-inst.sh" && grep -q "install_telemetry; exit 0" "$WORK/tm-inst.sh" && grep -q "serverName = \"mqtt\"" "$WORK/tm-inst.sh" && grep -q "/clientes/iit-telemetria.py" "$WORK/tm-inst.sh" && [ ${#TMPW3} -ge 40 ]'
check "la clave del instalador entra al broker y la anterior deja de servir" 'tmpub "$TMPW3" temp 21 && [ "$(tmval temp value)" = 21 ] && ! tmpub "$TMPW2" temp 22'
TMCODE2=$(api POST /enrollments -d "{\"machine\":\"$TMID\",\"telemetry\":true,\"autoServices\":false}" | jq -r .code)
check "en Windows el código con telemetría la activa para el agente (sin clave en el instalador)" 'curl -s -H "Content-Type: application/json" -H "X-Forwarded-For: 10.20.30.40" "$API/enroll" -d "{\"code\":\"$TMCODE2\",\"platform\":\"windows\",\"hostname\":\"sensor\"}" > "$WORK/tm-inst.ps1" && ! grep -q "IIT_CLAVE" "$WORK/tm-inst.ps1" && ! tmpub "$TMPW3" temp 20 && api GET "/events?machine=$TMID" | jq -r ".[] | select(.kind==\"telemetria_clave_rotada\") | .detail" | grep -q "por el agente"'
api PATCH /telemetry/$TMID -d '{"enabled":false}' >/dev/null
check "desactivar corta la telemetría y quita el visitante de los accesos" '! tmpub "$TMPW3" temp 24 && ! api GET /machines/$TMID/accesos.toml | grep -q iit-mqtt'
check "el frpc de una máquina no puede publicar un servicio llamado como el del hub" 'api GET "/events?machine=$TMID" | jq -e "length > 0" >/dev/null && [ "$(curl -s -X POST -H "content-type: application/json" "http://127.0.0.1:19000/frp/handler?op=NewProxy" -d "{\"content\":{\"user\":{\"user\":\"_hub\"},\"proxy_name\":\"_hub.otro\",\"proxy_type\":\"tcp\"}}" | jq -r .reject)" = true ]'
kill $TMPID 2>/dev/null; api DELETE /machines/$TMID >/dev/null

echo "14. SNMP por túnel privado (UPS, impresora, switch, servidor; v2c y v3)"
SNMPOK=0
if [ "$(id -u)" = 0 ] && [ -x /usr/sbin/snmpd ] && command -v snmpsim-command-responder >/dev/null; then SNMPOK=1; fi
if [ $SNMPOK = 1 ]; then
  # snmpd real (v2c + usuarios v3) y simulador con perfiles de equipos (test/snmp/*.snmprec)
  mkdir -p "$WORK/snmpd"
  cat > "$WORK/snmpd/snmpd.conf" <<'CONF'
agentAddress udp:127.0.0.1:18161
rocommunity publico 127.0.0.1
sysLocation Cuarto tecnico
createUser u_sha256_aes SHA-256 "clave-auth-256" AES "clave-priv-256"
createUser u_md5_des MD5 "clave-auth-md5" DES "clave-priv-des"
rouser u_sha256_aes priv
rouser u_md5_des priv
CONF
  SNMP_PERSISTENT_DIR="$WORK/snmpd" /usr/sbin/snmpd -f -Lf "$WORK/snmpd/log" -C -c "$WORK/snmpd/snmpd.conf" -p "$WORK/snmpd/pid" -I -smux,mteTrigger,mteTriggerConf & PIDS+=($!)
  SIM=$(mktemp -d); chmod 755 "$SIM"; mkdir -p "$SIM/data" "$SIM/cache"; cp "$ROOT"/test/snmp/*.snmprec "$SIM/data/"; chmod -R a+rX "$SIM"; chown nobody:nogroup "$SIM/cache"
  snmpsim-command-responder --data-dir="$SIM/data" --agent-udpv4-endpoint=127.0.0.1:18162 --cache-dir="$SIM/cache" --process-user=nobody --process-group=nogroup > "$WORK/snmpsim.log" 2>&1 & PIDS+=($!)

  api POST /machines -d '{"name":"Sede SNMP","client":"Clínica Norte"}' > "$WORK/sede.json"
  SEDE=$(jq -r .machine.id "$WORK/sede.json"); mkdir -p "$WORK/sede"
  jq -r .frpcToml "$WORK/sede.json" > "$WORK/sede/frpc.toml"
  ( cd "$WORK/sede" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & SEDEPID=$!; PIDS+=($SEDEPID)
  dev() { api POST /snmp/devices -d "$1" | jq -r .id; }
  UPS=$(dev "{\"machine\":\"$SEDE\",\"name\":\"UPS cuarto\",\"host\":\"127.0.0.1\",\"port\":18162,\"version\":\"2c\",\"community\":\"ups\"}")
  APC=$(dev "{\"machine\":\"$SEDE\",\"name\":\"UPS APC\",\"host\":\"127.0.0.1\",\"port\":18162,\"version\":\"2c\",\"community\":\"apc\"}")
  PRN=$(dev "{\"machine\":\"$SEDE\",\"name\":\"Impresora\",\"host\":\"127.0.0.1\",\"port\":18162,\"version\":\"2c\",\"community\":\"printer\"}")
  SW=$(dev "{\"machine\":\"$SEDE\",\"name\":\"Switch\",\"host\":\"127.0.0.1\",\"port\":18162,\"version\":\"2c\",\"community\":\"switch\"}")
  V3=$(dev "{\"machine\":\"$SEDE\",\"name\":\"Servidor v3\",\"host\":\"127.0.0.1\",\"port\":18161,\"version\":\"3\",\"user\":\"u_sha256_aes\",\"authProtocol\":\"sha256\",\"authKey\":\"clave-auth-256\",\"privProtocol\":\"aes\",\"privKey\":\"clave-priv-256\"}")
  DES=$(dev "{\"machine\":\"$SEDE\",\"name\":\"Equipo viejo DES\",\"host\":\"127.0.0.1\",\"port\":18161,\"version\":\"3\",\"user\":\"u_md5_des\",\"authProtocol\":\"md5\",\"authKey\":\"clave-auth-md5\",\"privProtocol\":\"des\",\"privKey\":\"clave-priv-des\"}")
  check "equipos SNMP registrados (v2c y v3)" '[ "$(api GET "/snmp/devices?machine=$SEDE" | jq length)" = 6 ]'
  check "la comunidad y las contraseñas no se devuelven" '[ "$(api GET /snmp/devices/$UPS | jq -r .community)" = "********" ] && [ "$(api GET /snmp/devices/$V3 | jq -r .privKey)" = "********" ]'
  check "IP inválida → 400" '[ "$(api POST /snmp/devices -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$SEDE\",\"name\":\"x\",\"host\":\"a;b\",\"community\":\"p\"}")" = 400 ]'
  check "v3: contraseña corta o cifrado sin autenticación → 400" '[ "$(api POST /snmp/devices -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$SEDE\",\"name\":\"x\",\"host\":\"1.2.3.4\",\"version\":\"3\",\"user\":\"u\",\"authProtocol\":\"sha\",\"authKey\":\"corta\"}")" = 400 ] && [ "$(api POST /snmp/devices -o /dev/null -w "%{http_code}" -d "{\"machine\":\"$SEDE\",\"name\":\"x\",\"host\":\"1.2.3.4\",\"version\":\"3\",\"user\":\"u\",\"authProtocol\":\"none\",\"privProtocol\":\"aes\",\"privKey\":\"clave-larga-1\"}")" = 400 ]'
  check "un servicio no puede llamarse snmp-…" '[ "$(api POST /machines/$SEDE/services -o /dev/null -w "%{http_code}" -d "{\"name\":\"snmp-9-r1\",\"type\":\"stcp\",\"localPort\":161}")" = 400 ]'
  wait_for "[ \"\$(api GET /machines/$SEDE | jq -r .online)\" = true ]"
  check "sin aplicar en la sede queda pendiente" '[ "$(api POST /snmp/devices/$UPS/poll | jq -r .result.state)" = pendiente ]'
  check "el frpc del hub entra a frps con su usuario interno" 'wait_for "grep -q \"login to server success\" \"$WORK/hub-frpc.log\""'

  api GET /machines/$SEDE/accesos.toml > "$WORK/sede/accesos-$SEDE.toml"
  check "el archivo de la sede publica los equipos como sudp sin clave" 'grep -q "name = \"snmp-$UPS-r1\"" "$WORK/sede/accesos-$SEDE.toml" && grep -q "type = \"sudp\"" "$WORK/sede/accesos-$SEDE.toml" && ! grep -q secretKey "$WORK/sede/accesos-$SEDE.toml"'
  kill $SEDEPID 2>/dev/null; sleep 0.5
  ( cd "$WORK/sede" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc2.log 2>&1 ) & SEDEPID=$!; PIDS+=($SEDEPID)
  # UDP por el túnel: un datagrama perdido o el descubrimiento SNMPv3 lento no son un fallo; se reintenta hasta 5 veces
  pollok() { local r i; for i in 1 2 3 4 5; do r=$(api POST /snmp/devices/$1/poll | jq -r ".result.ok"); [ "$r" = true ] && break; sleep 1; done; echo "$r"; }
  check "UPS consultada por el túnel (UPS-MIB detectado)" 'wait_for_long "[ \"\$(pollok $UPS)\" = true ]" && [ "$(api GET /snmp/devices/$UPS | jq -r ".detected + \" \" + (.metrics.charge|tostring)")" = "ups 100" ]'
  check "UPS APC (PowerNet) detectada con autonomía" '[ "$(pollok $APC)" = true ] && [ "$(api GET /snmp/devices/$APC | jq -r ".detected + \" \" + (.metrics.runtime|tostring)")" = "ups-apc 45" ]'
  check "impresora: consumible bajo → aviso" '[ "$(pollok $PRN)" = true ] && [ "$(api GET /snmp/devices/$PRN | jq -r ".detected + \" \" + .state + \" \" + (.tables.supplies[0].percent|tostring)")" = "printer warn 8" ]'
  check "switch: interfaces leídas" '[ "$(pollok $SW)" = true ] && [ "$(api GET /snmp/devices/$SW | jq -r ".detected + \" \" + (.tables.interfaces|length|tostring)")" = "network 4" ]'
  check "SNMPv3 SHA-256/AES por el túnel (servidor detectado)" '[ "$(pollok $V3)" = true ] && [ "$(api GET /snmp/devices/$V3 | jq -r .detected)" = host ]'
  check "SNMPv3 MD5/DES (equipos antiguos)" '[ "$(pollok $DES)" = true ]'
  check "historial guardado desde la primera lectura" '[ "$(api GET "/snmp/devices/$UPS/history?range=6h&metric=charge" | jq ".series.charge|length")" -ge 1 ]'
  check "explorador de OIDs" 'api GET "/snmp/devices/$UPS/walk?oid=1.3.6.1.2.1.1" | jq -r ".[].value" | grep -q ups-cuarto-tecnico'

  : > "$WORK/hooks.log"
  api PATCH /snmp/devices/$UPS -d '{"community":"ups-bateria"}' >/dev/null
  api POST /snmp/devices/$UPS/poll >/dev/null; sleep 3; api POST /snmp/devices/$UPS/poll >/dev/null
  check "UPS en batería → alerta crítica por los canales" 'wait_for "grep -q snmp_alert \"$WORK/hooks.log\"" && jq -r "select(.type==\"snmp_alert\") | .text" "$WORK/hooks.log" | grep -q "batería"'
  check "la alerta incluye la autonomía bajo el mínimo" 'jq -r "select(.type==\"snmp_alert\") | .text" "$WORK/hooks.log" | grep -q "Autonomía 9 min"'
  api PATCH /snmp/devices/$UPS -d '{"community":"ups"}' >/dev/null
  api POST /snmp/devices/$UPS/poll >/dev/null
  check "al volver la energía → aviso de normalización" 'wait_for "grep -q snmp_ok \"$WORK/hooks.log\""'
  api PATCH /snmp/devices/$SW -d '{"watch":["3"]}' >/dev/null
  for i in 1 2 3 4 5; do
    api POST /snmp/devices/$SW/poll > "$WORK/swpoll.json"
    [ "$(jq -r .result.state "$WORK/swpoll.json")" = crit ] && break; sleep 1
  done
  api GET /snmp/devices/$SW > "$WORK/swdev.json"
  check "interfaz vigilada caída → crítico" '[ "$(jq -r .result.state "$WORK/swpoll.json")" = crit ] && jq -r ".alerts[].text" "$WORK/swdev.json" | grep -q "Gi1/0/3"'
  [ "$(jq -r .result.state "$WORK/swpoll.json")" = crit ] || { echo "    diagnóstico poll: $(head -c 700 "$WORK/swpoll.json")"; echo "    diagnóstico equipo: $(jq -c "{state,alerts,watch}" "$WORK/swdev.json" 2>/dev/null | head -c 500)"; }

  # Otra máquina registrada que roba la clave del sudp no puede consultar el equipo
  SK=$(awk -v n="snmp-$UPS" '$0 ~ "name = \""n"\"" {f=1} f && /secretKey/ {gsub(/.*= "|"/,""); print; exit}' "$WORK/hub-frpc.toml")
  api POST /machines -d '{"name":"Ladron SNMP"}' > "$WORK/lad.json"; LAD=$(jq -r .machine.id "$WORK/lad.json"); mkdir -p "$WORK/lad"
  jq -r .frpcToml "$WORK/lad.json" > "$WORK/lad/frpc.toml"
  printf '[[visitors]]\nname = "robo"\ntype = "sudp"\nserverUser = "%s"\nserverName = "snmp-%s-r1"\nsecretKey = "%s"\nbindAddr = "127.0.0.1"\nbindPort = 18170\n' "$SEDE" "$UPS" "$SK" > "$WORK/lad/accesos-$LAD.toml"
  ( cd "$WORK/lad" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & LADPID=$!; PIDS+=($LADPID)
  wait_for "grep -q \"start visitor success\" $WORK/lad/frpc.log"
  check "otra máquina con la clave no consulta el SNMP" '[ -n "$SK" ] && ! snmpget -v2c -c ups -t 2 -r 0 127.0.0.1:18170 1.3.6.1.2.1.1.5.0 >/dev/null 2>&1'
  kill $LADPID 2>/dev/null
  printf 'serverAddr = "127.0.0.1"\nserverPort = 17000\nuser = "_hub"\nauth.token = "%s"\nmetadatas.token = "falso"\n' "$FRP_AUTH_TOKEN" > "$WORK/falso-hub.toml"
  FH=$(start_frpc "$WORK/falso-hub.toml"); PIDS+=($FH)
  check "nadie más puede entrar como el usuario interno del hub" 'wait_for "grep -q \"token inválido\" $WORK/falso-hub.toml.log"'
  kill $FH 2>/dev/null

  api PATCH /snmp/devices/$PRN -d '{"port":18163}' >/dev/null
  check "cambiar la IP o el puerto exige aplicar el archivo nuevo" '[ "$(api POST /snmp/devices/$PRN/poll | jq -r .result.state)" = pendiente ] && api GET /machines/$SEDE/accesos.toml | grep -q "snmp-$PRN-r2"'
  check "el cliente de otra empresa no ve los equipos" '[ "$(scode h3 GET /snmp/devices/$UPS)" = 404 ] && [ "$(sapi h3 GET /snmp/devices | jq length)" = 0 ]'
  check "la IA lee los equipos SNMP" 'say general "$(tool equipos_snmp "{\"maquina_id\":\"$SEDE\"}")" | jq -r .reply | grep -q "Equipo viejo DES"'
  check "estado del hub: SNMP y frpc interno" '[ "$(api GET /status | jq -r ".snmp.hubFrpc.running and (.snmp.devices >= 6)")" = true ]'
  api DELETE /snmp/devices/$DES >/dev/null
  check "eliminar un equipo lo quita del frpc del hub" 'wait_for "! grep -q \"name = \\\"snmp-$DES\\\"\" \"$WORK/hub-frpc.toml\""'
  kill $SEDEPID 2>/dev/null
  for m in $SEDE $LAD; do api DELETE /machines/$m >/dev/null; done
else
  echo "  - (pruebas SNMP omitidas: requieren root, snmpd y snmpsim-command-responder)"
fi

echo "15. Respaldos y estado del hub"
H=$(curl -s -w " %{http_code}" $API/health)
check "health público: 200 con base y frps bien" '[ "${H##* }" = 200 ] && echo "${H% *}" | jq -e ".ok and .checks.db and .checks.frps" >/dev/null'
autos() { api GET /backups | jq '[.list[] | select(.kind=="auto")] | length'; }
manuals() { api GET /backups | jq '[.list[] | select(.kind=="manual")] | length'; }
check "al arrancar se hizo el primer respaldo automático" 'wait_for "[ \$(autos) -ge 1 ]"'
R=$(api POST /backups)
BK=$(echo "$R" | jq -r .name)
check "respaldo manual creado y verificado" '[ "$(echo "$R" | jq -r .ok)" = true ] && [ -f "$WORK/respaldos/$BK" ]'
check "el respaldo no incluye sesiones del panel" '[ "$(node --disable-warning=ExperimentalWarning -e "const {DatabaseSync}=require(\"node:sqlite\");console.log(new DatabaseSync(process.argv[1]).prepare(\"select count(*) n from sessions\").get().n)" "$WORK/respaldos/$BK")" = 0 ] && [ "$(api GET /status | jq .db.counts.sessions)" -ge 1 ]'
check "descarga del respaldo íntegra" 'api GET /backups/$BK -o "$WORK/bajado.db" && cmp -s "$WORK/bajado.db" "$WORK/respaldos/$BK"'
check "nombre de respaldo inválido → 404" '[ "$(api GET "/backups/..%2Fhub.db" -o /dev/null -w "%{http_code}")" = 404 ]'
check "solo el administrador ve estado y respaldos" '[ "$(scode h3 GET /status)" = 403 ] && [ "$(scode h3 GET /backups)" = 403 ]'
check "CLI: verificar respaldo" 'node "$ROOT/api/src/respaldo.js" verificar "$WORK/bajado.db" | grep -q "íntegro"'
check "CLI: restaurar exige confirmar que el hub está detenido" '! DB_PATH="$WORK/rest/hub.db" node "$ROOT/api/src/respaldo.js" restaurar "$WORK/bajado.db" 2>/dev/null'
check "CLI: restaurar en otra base conserva las máquinas" 'DB_PATH="$WORK/rest/hub.db" node "$ROOT/api/src/respaldo.js" restaurar "$WORK/bajado.db" --hub-detenido >/dev/null && [ "$(node "$ROOT/api/src/respaldo.js" verificar "$WORK/rest/hub.db" | grep -o "[0-9]* máquinas")" = "$(api GET /machines | jq length) máquinas" ]'
check "cifrado: ida y vuelta con la clave, error con otra" 'node --disable-warning=ExperimentalWarning -e "
  const b=require(process.argv[1]); const x=Buffer.from(\"hola-respaldo\"); const e=b.encrypt(x,\"k1\");
  if (b.decrypt(e,\"k1\").toString()!==\"hola-respaldo\") process.exit(1);
  try { b.decrypt(e,\"k2\"); process.exit(1); } catch {}" "$ROOT/api/src/backup.js"'
api POST /backups >/dev/null; api POST /backups >/dev/null
api PUT /backups/settings -d '{"keep":1}' >/dev/null
check "retención: quedan solo N automáticos (los manuales se conservan)" '[ "$(autos)" = 1 ] && [ "$(manuals)" -ge 3 ]'
check "hora inválida → 400" '[ "$(api PUT /backups/settings -o /dev/null -w "%{http_code}" -d "{\"hour\":25}")" = 400 ]'
: > "$WORK/hooks.log"
mv "$WORK/respaldos" "$WORK/respaldos.bak" && touch "$WORK/respaldos"
check "un respaldo que falla responde error y avisa por las alertas" '[ "$(api POST /backups -o /dev/null -w "%{http_code}")" = 500 ] && wait_for "grep -q backup_failed \"$WORK/hooks.log\""'
rm -f "$WORK/respaldos" && mv "$WORK/respaldos.bak" "$WORK/respaldos"
api GET /status > "$WORK/status.json"
check "estado: el fallo del respaldo aparece como problema" 'jq -e ".overall == \"falla\" and ([.warnings[].text] | any(test(\"respaldo falló\")))" "$WORK/status.json" >/dev/null'
api POST /backups >/dev/null
api GET /status > "$WORK/status.json"
check "estado: frps, plugin, base y monitor" 'jq -e ".frps.reachable and .plugin.listening and (.plugin.calls > 0) and .db.writable and (.monitor.lastCheckAt != null) and (.hub.uptimeSeconds > 0)" "$WORK/status.json" >/dev/null'
check "estado: advierte administradores sin 2FA" 'jq -e "[.warnings[].text] | any(test(\"sin verificación en dos pasos\"))" "$WORK/status.json" >/dev/null'

echo "15b. Máquina conectada por WebSocket (como detrás de Cloudflare Tunnel)"
# frps acepta WebSocket en el mismo bindPort (ruta /~!frp). Con wss el TLS lo pone el proxy (Cloudflare);
# aquí se prueba el WebSocket sin TLS contra el frps real, con la autorización del hub incluida.
api POST /machines -d '{"name":"Equipo WS","client":"Sede Remota","services":[{"name":"web","type":"http","localPort":18999}]}' > "$WORK/ws.json"
WSID=$(jq -r .machine.id "$WORK/ws.json")
mkdir -p "$WORK/ws"
jq -r .frpcToml "$WORK/ws.json" | sed '/^transport.heartbeatTimeout/a transport.protocol = "websocket"' > "$WORK/ws/frpc.toml"
check "frpc.toml con transport.protocol websocket es válido" '"$FRP_DIR/frpc" verify -c "$WORK/ws/frpc.toml" >/dev/null'
( cd "$WORK/ws" && exec "$FRP_DIR/frpc" -c frpc.toml > frpc.log 2>&1 ) & WSPID=$!; PIDS+=($WSPID)
check "la máquina por WebSocket aparece en línea" 'wait_for "[ \"\$(api GET /machines/$WSID | jq -r .online)\" = true ]"'
check "HTTP por subdominio llega por el túnel WebSocket" 'wait_for "[ \"\$(curl -s -H \"Host: web-$WSID.test.local\" http://127.0.0.1:18080/)\" = hola-desde-la-maquina ]"'
check "por WebSocket también se rechaza un token inválido" '! grep -q "login to server success" <(sed "s|^metadatas.token = .*|metadatas.token = \"token-falso-1234567890\"|" "$WORK/ws/frpc.toml" > "$WORK/ws/malo.toml"; timeout 4 "$FRP_DIR/frpc" -c "$WORK/ws/malo.toml" 2>&1)'
check "eliminar la máquina WebSocket la expulsa de frps" '[ "$(api DELETE /machines/$WSID | jq -r .deleted)" = "$WSID" ] && wait_for_long "! kill -0 $WSPID 2>/dev/null || ! curl -s -u admin:$FRPS_API_PASSWORD http://127.0.0.1:7500/api/clients | jq -e \".[] | select(.user == \\\"$WSID\\\")\" >/dev/null"'
kill $WSPID 2>/dev/null

echo "16. Configuración y limpieza"
check "frpc.toml descargable sin exponer el token" 'api GET /machines/$ID/frpc.toml | grep -q PEGUE_AQUI_EL_TOKEN'
check "agregar servicio" '[ "$(api POST /machines/$ID/services -o /dev/null -w "%{http_code}" -d "{\"name\":\"extra\",\"type\":\"http\",\"localPort\":3000}")" = "201" ]'
check "eliminar servicio" '[ "$(api DELETE /machines/$ID/services/extra | jq -r .deleted)" = "extra" ]'
check "eliminar máquina" '[ "$(api DELETE /machines/$ID | jq -r .deleted)" = "$ID" ]'
check "máquina eliminada ya no recibe tráfico" 'http_blocked'
others() { curl -s -u admin:$FRPS_API_PASSWORD http://127.0.0.1:7500/api/clients | jq '[.[] | select(.user != "_hub")] | length'; }
check "máquina eliminada es expulsada de frps" 'wait_for_long "[ \$(others) = 0 ]"'

echo "17. Servidor frps caído"
: > "$WORK/hooks.log"
kill $FRPS_PID 2>/dev/null
check "frps sin respuesta → alerta server_down" 'wait_for_long "grep -q server_down \"$WORK/hooks.log\""'
check "health público responde 503 sin frps" '[ "$(curl -s -o /dev/null -w "%{http_code}" $API/health)" = 503 ]'

echo
echo "Resultado: $PASS correctas, $FAIL fallidas"
if [ $FAIL -gt 0 ]; then echo "--- api.log ---"; tail -20 "$WORK/api.log"; echo "--- frps.log ---"; tail -20 "$WORK/frps.log"; exit 1; fi
