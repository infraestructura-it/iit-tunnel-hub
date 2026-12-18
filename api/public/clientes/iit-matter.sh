#!/usr/bin/env bash
# iit-matter.sh — Matter / Thread en la Raspberry de una sede (IIT Tunnel Hub v2.9)
#
# Deja corriendo, en Docker:
#   - iit-matter: el controlador Matter certificado (matterjs-server, Open Home Foundation), solo en
#     127.0.0.1:5580. El agente iit-agente (≥ 1.6) se conecta a él y le pasa todo al hub.
#   - otbr (opcional, con --thread): OpenThread Border Router con un dongle Thread USB (RCP), forma la
#     red Thread de la sede y guarda su dataset en /etc/iit-matter/thread-dataset (lo usa el agente).
#
# Uso (como root):
#   curl -fsSL https://<hub>/clientes/iit-matter.sh | sudo bash
#   curl -fsSL https://<hub>/clientes/iit-matter.sh | sudo bash -s -- --thread                 (detecta el dongle)
#   curl -fsSL https://<hub>/clientes/iit-matter.sh | sudo bash -s -- --thread /dev/ttyACM0 --baud 460800
#   … | sudo bash -s -- --interfaz eth0      interfaz de la LAN (por defecto la de la ruta por defecto)
#   … | sudo bash -s -- --estado             muestra cómo está todo
#   … | sudo bash -s -- --desinstalar        quita los contenedores (conserva los datos y los emparejamientos)
#
# Baudios del dongle: Home Assistant Connect ZBT-1/SkyConnect y la mayoría de RCP 460800;
# nRF52840 Dongle con ot-rcp de Nordic 1000000 o 115200 según el firmware. Ver README del hub.
set -euo pipefail

MATTER_IMAGE="${MATTER_IMAGE:-ghcr.io/matter-js/matterjs-server:stable}"
OTBR_IMAGE="${OTBR_IMAGE:-openthread/border-router:latest}"
# (las rutas se pueden cambiar por variables de entorno: las usan las pruebas del hub)
CFG_DIR="${IIT_MATTER_CFG:-/etc/iit-matter}"
MATTER_DATA="${IIT_MATTER_DATA:-/var/lib/iit-matter}"
OTBR_DATA="${IIT_OTBR_DATA:-/var/lib/otbr}"
SYSCTL_FILE="${IIT_MATTER_SYSCTL:-/etc/sysctl.d/60-iit-otbr.conf}"

THREAD=0
RCP=""
BAUD=460800
IFACE=""
ACCION=instalar

while [ $# -gt 0 ]; do
  case "$1" in
    --thread) THREAD=1; if [ $# -gt 1 ] && [[ "$2" == /dev/* ]]; then RCP="$2"; shift; fi ;;
    --baud) BAUD="${2:?falta el valor de --baud}"; shift ;;
    --interfaz) IFACE="${2:?falta el valor de --interfaz}"; shift ;;
    --estado) ACCION=estado ;;
    --desinstalar) ACCION=desinstalar ;;
    -h|--help) sed -n '2,22p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "✘ opción desconocida: $1" >&2; exit 2 ;;
  esac
  shift
done

ok()   { echo "  ✔ $*"; }
info() { echo "  · $*"; }
die()  { echo "  ✘ $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || [ -n "${IIT_MATTER_PRUEBA:-}" ] || die "ejecute como root (sudo)"
[[ "$BAUD" =~ ^[0-9]{4,7}$ ]] || die "--baud inválido"

# ---------- estado ----------
if [ "$ACCION" = estado ]; then
  echo "IIT Matter / Thread"
  if command -v docker >/dev/null; then docker ps -a --filter name='^/(iit-matter|otbr)$' --format '  {{.Names}}: {{.Status}}'; else info "Docker no está instalado"; fi
  if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:5580/ 2>/dev/null; then ok "controlador Matter en 127.0.0.1:5580"; else info "el controlador Matter no responde en 127.0.0.1:5580"; fi
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx otbr; then
    info "Thread: $(docker exec otbr ot-ctl state 2>/dev/null | head -n1 | tr -d '\r') · red $(docker exec otbr ot-ctl networkname 2>/dev/null | head -n1 | tr -d '\r') · canal $(docker exec otbr ot-ctl channel 2>/dev/null | head -n1 | tr -d '\r')"
  fi
  [ -f "$CFG_DIR/thread-dataset" ] && ok "dataset Thread guardado en $CFG_DIR/thread-dataset" || true
  exit 0
fi

# ---------- desinstalar ----------
if [ "$ACCION" = desinstalar ]; then
  command -v docker >/dev/null && docker rm -f iit-matter otbr >/dev/null 2>&1 || true
  ok "contenedores quitados (los datos quedan en $MATTER_DATA, $OTBR_DATA y $CFG_DIR)"
  exit 0
fi

echo "IIT Matter / Thread · instalación"

# ---------- interfaz de la LAN ----------
if [ -z "$IFACE" ]; then
  IFACE="$(ip route show default 2>/dev/null | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}')"
fi
[ -n "$IFACE" ] && [ -d "/sys/class/net/$IFACE" ] || die "no se encontró la interfaz de red (use --interfaz eth0)"
[[ "$IFACE" =~ ^[a-zA-Z0-9_.-]{1,15}$ ]] || die "interfaz inválida"
ok "interfaz de la LAN: $IFACE"
case "$IFACE" in wlan*) info "la Pi está por Wi-Fi: funciona, pero por cable es más estable para Matter y Thread" ;; esac

# ---------- Docker ----------
if ! command -v docker >/dev/null; then
  info "instalando Docker…"
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || die "Docker no responde"
ok "Docker listo"

install -d -m 700 "$CFG_DIR"
install -d -m 700 "$MATTER_DATA"

# ---------- Thread (OpenThread Border Router) ----------
if [ "$THREAD" = 1 ]; then
  if [ -z "$RCP" ]; then
    for d in /dev/serial/by-id/*; do
      [ -e "$d" ] || continue
      if echo "$d" | grep -qiE 'thread|zbt|skyconnect|nrf|openthread|esp32-?h2|esp32-?c6|slzb|sonoff'; then RCP="$(readlink -f "$d")"; break; fi
    done
    [ -n "$RCP" ] || for d in /dev/ttyACM0 /dev/ttyUSB0; do [ -e "$d" ] && { RCP="$d"; break; }; done
  fi
  [ -n "$RCP" ] && [ -e "$RCP" ] || die "no se encontró el dongle Thread (conéctelo o indíquelo: --thread /dev/ttyACM0)"
  [[ "$RCP" =~ ^/dev/[a-zA-Z0-9/_.-]+$ ]] || die "dispositivo inválido"
  ok "dongle Thread: $RCP a $BAUD baudios"

  # El border router necesita reenvío IPv6 y aceptar las rutas que anuncia la red Thread
  cat > "$SYSCTL_FILE" <<EOF
net.ipv6.conf.all.forwarding = 1
net.ipv4.ip_forward = 1
net.ipv6.conf.$IFACE.accept_ra = 2
net.ipv6.conf.$IFACE.accept_ra_rt_info_max_plen = 64
EOF
  sysctl -q -p "$SYSCTL_FILE" >/dev/null 2>&1 || true
  modprobe ip6table_filter 2>/dev/null || true

  install -d -m 700 "$OTBR_DATA"
  cat > "$CFG_DIR/otbr-env.list" <<EOF
OT_RCP_DEVICE=spinel+hdlc+uart://$RCP?uart-baudrate=$BAUD
OT_INFRA_IF=$IFACE
OT_THREAD_IF=wpan0
OT_LOG_LEVEL=5
EOF
  chmod 600 "$CFG_DIR/otbr-env.list"
  docker rm -f otbr >/dev/null 2>&1 || true
  info "descargando OpenThread Border Router…"
  docker pull -q "$OTBR_IMAGE" >/dev/null
  docker run -d --name otbr --restart=always --network host --cap-add NET_ADMIN \
    --device "$RCP" --device /dev/net/tun -v "$OTBR_DATA:/data" --env-file "$CFG_DIR/otbr-env.list" "$OTBR_IMAGE" >/dev/null
  otctl() { docker exec otbr ot-ctl "$@" 2>/dev/null | tr -d '\r'; }
  state=""
  for _ in $(seq 1 45); do
    state="$(otctl state | head -n1)"
    case "$state" in disabled|detached|child|router|leader) break ;; esac
    sleep 2
  done
  [ -n "$state" ] || die "el border router no arrancó: revise el dongle y los baudios (docker logs otbr)"
  ok "border router en marcha ($state)"

  # Si no hay red Thread, se forma una nueva (canal y claves aleatorios); si ya había, se conserva
  if ! otctl dataset active -x | head -n1 | grep -qE '^[0-9a-fA-F]{20,}$'; then
    info "formando la red Thread de la sede…"
    otctl dataset init new >/dev/null
    otctl dataset commit active >/dev/null
  fi
  otctl ifconfig up >/dev/null || true
  otctl thread start >/dev/null || true
  for _ in $(seq 1 20); do
    state="$(otctl state | head -n1)"
    [ "$state" = leader ] || [ "$state" = router ] && break
    sleep 2
  done
  DATASET="$(otctl dataset active -x | head -n1)"
  [[ "$DATASET" =~ ^[0-9a-fA-F]{20,}$ ]] || die "no se pudo leer el dataset de la red Thread"
  umask 077
  printf '%s\n' "$DATASET" > "$CFG_DIR/thread-dataset"
  NAME="$(otctl networkname | head -n1)"; CH="$(otctl channel | head -n1)"; PAN="$(otctl panid | head -n1)"
  [[ "$CH" =~ ^[0-9]+$ ]] || CH=0
  NAME="${NAME//[^a-zA-Z0-9 _.-]/}"; PAN="${PAN//[^0-9a-fA-Fx]/}"
  printf '{"activo":true,"red":"%s","canal":%s,"panid":"%s"}\n' "$NAME" "$CH" "$PAN" > "$CFG_DIR/thread.json"
  ok "red Thread «$NAME» en el canal $CH ($state)"
fi

# ---------- controlador Matter ----------
BT=()
if [ -e /sys/class/bluetooth/hci0 ]; then
  systemctl enable --now bluetooth >/dev/null 2>&1 || true
  BT=(-v /run/dbus:/run/dbus:ro -e NOBLE_BINDINGS=dbus -e BLUETOOTH_ADAPTER=0)
  ok "Bluetooth disponible para emparejar dispositivos nuevos"
else
  info "sin Bluetooth: los dispositivos nuevos se emparejan primero con el celular y luego se comparten (código de 11 dígitos)"
fi
docker rm -f iit-matter >/dev/null 2>&1 || true
info "descargando el controlador Matter…"
docker pull -q "$MATTER_IMAGE" >/dev/null
# LISTEN_ADDRESS=127.0.0.1: el controlador no queda expuesto a la red; solo el agente local habla con él
docker run -d --name iit-matter --restart=unless-stopped --network host --security-opt apparmor=unconfined \
  -v "$MATTER_DATA:/data" -e LISTEN_ADDRESS=127.0.0.1 -e PRIMARY_INTERFACE="$IFACE" "${BT[@]}" "$MATTER_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:5580/ 2>/dev/null && break
  sleep 2
done
curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:5580/ 2>/dev/null || die "el controlador Matter no respondió (docker logs iit-matter)"
ok "controlador Matter en 127.0.0.1:5580"

if systemctl is-active --quiet iit-agente 2>/dev/null; then
  ok "el agente iit-agente se conectará solo (actívelo en el hub: ventana Matter → Activar)"
else
  info "falta el agente iit-agente ≥ 1.6: instálelo desde el hub (instalar con código) y active Matter en la ventana Matter"
fi
echo "Listo."
