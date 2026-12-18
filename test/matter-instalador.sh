#!/usr/bin/env bash
# Prueba del instalador api/public/clientes/iit-matter.sh con docker, curl y systemctl simulados:
# que arme el border router Thread, forme la red si no hay, guarde el dataset (600) y el resumen, y que
# el controlador Matter quede solo en 127.0.0.1. Uso: bash test/matter-instalador.sh   (lo llama test/e2e.sh)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/cfg"
LOG="$T/docker.log"

cat > "$T/bin/docker" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$LOG"
case "\$1" in
  info|pull|rm|run) exit 0 ;;
  ps) [ "\${2:-}" = "--format" ] && echo otbr; exit 0 ;;
  exec)
    shift 3  # exec otbr ot-ctl
    case "\$*" in
      state) echo leader ;;
      "dataset active -x") if [ -f "$T/formada" ]; then echo 0e080000000000010000000300000f35060004001fffe002084f; else echo "Error 23: NotFound"; fi ;;
      "dataset commit active") touch "$T/formada"; echo Done ;;
      networkname) echo "OpenThread-ab12" ;;
      channel) echo 15 ;;
      panid) echo 0xab12 ;;
      *) echo Done ;;
    esac ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/curl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/systemctl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/sysctl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/modprobe"
chmod +x "$T/bin/"*

export PATH="$T/bin:$PATH" IIT_MATTER_PRUEBA=1 IIT_MATTER_CFG="$T/cfg" IIT_MATTER_DATA="$T/data" IIT_OTBR_DATA="$T/otbr" IIT_MATTER_SYSCTL="$T/sysctl.conf"
fail() { echo "✘ $*"; exit 1; }

out="$(bash "$ROOT/api/public/clientes/iit-matter.sh" --thread /dev/null --baud 460800 --interfaz lo 2>&1)" || fail "el instalador falló: $out"
grep -q "red Thread «OpenThread-ab12» en el canal 15" <<<"$out" || fail "no informó la red: $out"
grep -q "dataset init new" "$LOG" || fail "no formó la red Thread nueva"
[ "$(cat "$T/cfg/thread-dataset")" = 0e080000000000010000000300000f35060004001fffe002084f ] || fail "dataset mal guardado"
[ "$(stat -c %a "$T/cfg/thread-dataset")" = 600 ] || fail "el dataset debe quedar con permisos 600"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d=={"activo":True,"red":"OpenThread-ab12","canal":15,"panid":"0xab12"}, d' "$T/cfg/thread.json" || fail "thread.json"
grep -q "OT_RCP_DEVICE=spinel+hdlc+uart:///dev/null?uart-baudrate=460800" "$T/cfg/otbr-env.list" || fail "otbr-env.list"
grep -q "run -d --name otbr .*--device /dev/null .*openthread/border-router" "$LOG" || fail "no arrancó el border router"
grep -q "run -d --name iit-matter .*-e LISTEN_ADDRESS=127.0.0.1 .*matterjs-server" "$LOG" || fail "el controlador debe escuchar solo en 127.0.0.1"
grep -q "accept_ra = 2" "$T/sysctl.conf" || fail "faltan los sysctl del border router"

# segunda vez: la red ya existe y no se vuelve a formar
: > "$LOG"
bash "$ROOT/api/public/clientes/iit-matter.sh" --thread /dev/null --interfaz lo >/dev/null 2>&1 || fail "segunda instalación"
! grep -q "dataset init new" "$LOG" || fail "volvió a formar una red que ya existía"

# sin --thread no toca el border router
: > "$LOG"
bash "$ROOT/api/public/clientes/iit-matter.sh" --interfaz lo >/dev/null 2>&1 || fail "instalación sin Thread"
! grep -q "name otbr" "$LOG" || fail "sin --thread no debe arrancar el border router"

# opciones inválidas
! bash "$ROOT/api/public/clientes/iit-matter.sh" --baud 12x >/dev/null 2>&1 || fail "aceptó baudios inválidos"
! bash "$ROOT/api/public/clientes/iit-matter.sh" --interfaz 'eth0;rm' >/dev/null 2>&1 || fail "aceptó una interfaz inválida"
echo "✔ instalador Matter/Thread"
