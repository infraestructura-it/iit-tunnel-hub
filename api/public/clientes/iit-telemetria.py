#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
IIT Tunnel Hub · cliente de telemetría MQTT (sin dependencias, Python 3.7+).

Publica cada INTERVALO segundos las métricas del equipo en iit/<equipo>/datos (JSON) y deja publicar
valores propios. Por defecto usa el túnel privado del hub (127.0.0.1:1883 en este equipo, abierto por
frpc con el archivo de accesos); con --tls se conecta directo al hub por MQTT sobre TLS (8883).

Uso:
  sudo python3 iit-telemetria.py instalar --usuario <equipo>            # pide la clave MQTT y crea el servicio
  sudo python3 iit-telemetria.py instalar --usuario <equipo> --tls --host hub.ejemplo.com
  python3 iit-telemetria.py probar                                      # una lectura y muestra qué envió
  python3 iit-telemetria.py publicar temperatura 24.5                   # iit/<equipo>/temperatura = 24.5
  python3 iit-telemetria.py publicar datos '{"puerta": 1, "co2": 410}'  # varias métricas en JSON
  python3 iit-telemetria.py desinstalar

Configuración: /etc/iit-telemetria.conf (CLAVE=valor; permisos 600):
  HOST, PUERTO, TLS (0/1), USUARIO, CLAVE, INTERVALO (s), EXTRA (comando que imprime JSON con más métricas)
"""
import argparse
import getpass
import json
import os
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import time

CONF = '/etc/iit-telemetria.conf'
BIN = '/usr/local/bin/iit-telemetria'
UNIT = '/etc/systemd/system/iit-telemetria.service'
DEFAULTS = {'HOST': '127.0.0.1', 'PUERTO': '1883', 'TLS': '0', 'USUARIO': '', 'CLAVE': '', 'INTERVALO': '30', 'EXTRA': ''}


# ---------------- MQTT 3.1.1 mínimo ----------------

def _len(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        if n:
            b |= 0x80
        out.append(b)
        if not n:
            return bytes(out)


def _str(s):
    b = s.encode('utf-8')
    return struct.pack('!H', len(b)) + b


class Mqtt:
    def __init__(self, host, port, user, password, use_tls=False, keepalive=60, timeout=15):
        self.host, self.port, self.user, self.password = host, int(port), user, password
        self.use_tls, self.keepalive, self.timeout = use_tls, keepalive, timeout
        self.sock = None
        self.pid = 0

    def _recv(self, n):
        buf = b''
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError('el hub cerró la conexión')
            buf += chunk
        return buf

    def _packet(self):
        head = self._recv(1)[0]
        mult, length = 1, 0
        while True:
            b = self._recv(1)[0]
            length += (b & 0x7F) * mult
            if not b & 0x80:
                break
            mult *= 128
        return head >> 4, self._recv(length) if length else b''

    def connect(self):
        raw = socket.create_connection((self.host, self.port), timeout=self.timeout)
        if self.use_tls:
            ctx = ssl.create_default_context()
            raw = ctx.wrap_socket(raw, server_hostname=self.host)
        self.sock = raw
        client_id = 'iit-%s-%d' % (self.user, os.getpid())
        body = _str('MQTT') + bytes([4, 0xC2]) + struct.pack('!H', self.keepalive) + _str(client_id) + _str(self.user) + _str(self.password)
        self.sock.sendall(bytes([0x10]) + _len(len(body)) + body)
        t, b = self._packet()
        if t != 2 or len(b) < 2:
            raise ConnectionError('respuesta inesperada del hub')
        rc = b[1]
        if rc:
            raise PermissionError({1: 'protocolo no admitido', 3: 'servidor no disponible o demasiadas conexiones',
                                   4: 'usuario o clave MQTT inválidos', 5: 'no autorizado'}.get(rc, 'código %d' % rc))

    def publish(self, topic, payload, qos=1):
        if isinstance(payload, str):
            payload = payload.encode('utf-8')
        self.pid = self.pid % 65535 + 1
        body = _str(topic) + (struct.pack('!H', self.pid) if qos else b'') + payload
        self.sock.sendall(bytes([0x30 | (qos << 1)]) + _len(len(body)) + body)
        if qos:
            t, b = self._packet()
            if t != 4:
                raise ConnectionError('el hub no confirmó la publicación')

    def ping(self):
        self.sock.sendall(b'\xc0\x00')
        self._packet()

    def close(self):
        try:
            self.sock.sendall(b'\xe0\x00')
            self.sock.close()
        except Exception:
            pass


# ---------------- métricas del equipo ----------------

def _read(path):
    try:
        with open(path) as f:
            return f.read()
    except Exception:
        return None


_last_cpu = None


def cpu_pct():
    global _last_cpu
    s = _read('/proc/stat')
    if not s:
        return None
    v = [int(x) for x in s.splitlines()[0].split()[1:]]
    idle, total = v[3] + (v[4] if len(v) > 4 else 0), sum(v)
    prev, _last_cpu = _last_cpu, (idle, total)
    if not prev:
        time.sleep(0.5)
        return cpu_pct()
    di, dt = idle - prev[0], total - prev[1]
    return round(100.0 * (1 - di / dt), 1) if dt > 0 else None


_VCGENCMD = None


def _vcgencmd(*args):
    """Salida de vcgencmd (Raspberry Pi OS) o None si no existe / falla."""
    global _VCGENCMD
    if _VCGENCMD is None:
        _VCGENCMD = shutil.which('vcgencmd') or ''
    if not _VCGENCMD:
        return None
    try:
        r = subprocess.run([_VCGENCMD] + list(args), capture_output=True, text=True, timeout=3)
        return r.stdout.strip() if r.returncode == 0 else None
    except Exception:
        return None


def parse_volts(s):
    """'volt=0.8563V' o ' EXT5V_V volt(24)=5.10656000V' → float"""
    if not s or '=' not in s:
        return None
    try:
        return float(s.rsplit('=', 1)[1].strip().rstrip('V'))
    except ValueError:
        return None


def parse_throttled(s):
    """'throttled=0x50005' → (bajo voltaje ahora, bajo voltaje desde el arranque)"""
    if not s or '=' not in s:
        return None
    try:
        v = int(s.split('=', 1)[1].strip(), 16)
    except ValueError:
        return None
    return (1 if v & 0x1 else 0, 1 if v & 0x10000 else 0)


def rpi_power():
    """Alimentación de la Raspberry: voltaje del núcleo (todas), alarma de bajo voltaje del firmware
    (todas: entrada < ~4,63 V) y voltaje real de entrada de 5 V (solo Pi 5, por su PMIC)."""
    m = {}
    v = parse_volts(_vcgencmd('measure_volts', 'core'))
    if v is not None:
        m['voltaje_nucleo'] = round(v, 3)
    t = parse_throttled(_vcgencmd('get_throttled'))
    if t is not None:
        m['bajo_voltaje'], m['bajo_voltaje_hist'] = t
    e = parse_volts(_vcgencmd('pmic_read_adc', 'EXT5V_V'))
    if e is not None and 3.0 < e < 6.0:
        m['voltaje_entrada'] = round(e, 2)
    return m


def metrics(extra_cmd=''):
    m = {}
    c = cpu_pct()
    if c is not None:
        m['cpu'] = c
    try:
        m['load1'] = round(os.getloadavg()[0], 2)
    except Exception:
        pass
    mem = _read('/proc/meminfo')
    if mem:
        d = {l.split(':')[0]: int(l.split()[1]) for l in mem.splitlines() if len(l.split()) >= 2}
        if d.get('MemTotal'):
            m['memoria'] = round(100.0 * (1 - d.get('MemAvailable', d.get('MemFree', 0)) / d['MemTotal']), 1)
    try:
        du = shutil.disk_usage('/')
        m['disco'] = round(100.0 * du.used / du.total, 1)
    except Exception:
        pass
    temps = []
    for z in range(0, 10):
        t = _read('/sys/class/thermal/thermal_zone%d/temp' % z)
        if t and t.strip().lstrip('-').isdigit():
            temps.append(int(t) / 1000.0)
    if temps:
        m['temperatura'] = round(max(temps), 1)
    up = _read('/proc/uptime')
    if up:
        m['uptime'] = int(float(up.split()[0]))
    m.update(rpi_power())
    if extra_cmd:
        try:
            out = subprocess.run(extra_cmd, shell=True, capture_output=True, text=True, timeout=20).stdout
            data = json.loads(out)
            if isinstance(data, dict):
                m.update(data)
        except Exception as e:
            print('EXTRA falló: %s' % e, file=sys.stderr)
    return m


# ---------------- configuración ----------------

def load_conf():
    c = dict(DEFAULTS)
    txt = _read(CONF) or ''
    for line in txt.splitlines():
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            c[k.strip()] = v.strip()
    for k in DEFAULTS:  # variables de entorno IIT_<CLAVE> tienen prioridad
        if os.environ.get('IIT_' + k):
            c[k] = os.environ['IIT_' + k]
    return c


def client(c):
    if not c['USUARIO'] or not c['CLAVE']:
        sys.exit('Falta USUARIO o CLAVE en %s (use: sudo %s instalar --usuario <equipo>)' % (CONF, sys.argv[0]))
    return Mqtt(c['HOST'], c['PUERTO'], c['USUARIO'], c['CLAVE'], use_tls=c['TLS'] == '1')


def run_loop(c):
    interval = max(5, int(c['INTERVALO'] or 30))
    topic = 'iit/%s/datos' % c['USUARIO']
    backoff = 5
    while True:
        cl = client(c)
        try:
            cl.connect()
            print('Conectado a %s:%s como %s' % (c['HOST'], c['PUERTO'], c['USUARIO']), flush=True)
            backoff = 5
            while True:
                cl.publish(topic, json.dumps(metrics(c['EXTRA'])))
                time.sleep(interval)
        except PermissionError as e:
            print('Rechazado por el hub: %s (revise la clave MQTT)' % e, file=sys.stderr, flush=True)
            backoff = 300
        except Exception as e:
            print('Sin conexión con el hub (%s); reintento en %d s' % (e, backoff), file=sys.stderr, flush=True)
        finally:
            cl.close()
        time.sleep(backoff)
        backoff = min(backoff * 2, 300)


def install(a):
    if os.geteuid() != 0:
        sys.exit('Ejecute con sudo.')
    c = load_conf()
    c['USUARIO'] = a.usuario or c['USUARIO']
    if a.tls:
        c['TLS'], c['PUERTO'] = '1', str(a.puerto or 8883)
        if not a.host:
            sys.exit('Con --tls indique --host (el dominio del hub, p. ej. hub.infraestructura-it.com)')
        c['HOST'] = a.host
    else:
        c['TLS'], c['HOST'], c['PUERTO'] = '0', a.host or '127.0.0.1', str(a.puerto or 1883)
    if a.intervalo:
        c['INTERVALO'] = str(a.intervalo)
    clave = a.clave or os.environ.get('IIT_CLAVE') or getpass.getpass('Clave MQTT de %s (la muestra el panel al activar la telemetría): ' % c['USUARIO'])
    c['CLAVE'] = clave.strip()
    print('Probando la conexión…')
    cl = client(c)
    try:
        cl.connect()
        cl.publish('iit/%s/datos' % c['USUARIO'], json.dumps(metrics(c['EXTRA'])))
    except Exception as e:
        hint = '' if c['TLS'] == '1' else ' ¿Aplicó el archivo de accesos nuevo del panel (abre 127.0.0.1:%s)?' % c['PUERTO']
        sys.exit('No se pudo enviar al hub: %s.%s' % (e, hint))
    finally:
        cl.close()
    old = os.umask(0o077)
    with open(CONF, 'w') as f:
        f.write('# IIT Tunnel Hub · telemetría MQTT\n' + ''.join('%s=%s\n' % (k, c[k]) for k in DEFAULTS))
    os.umask(old)
    os.chmod(CONF, 0o600)
    shutil.copyfile(os.path.abspath(__file__), BIN)
    os.chmod(BIN, 0o755)
    with open(UNIT, 'w') as f:
        f.write('[Unit]\nDescription=IIT Tunnel Hub - telemetria MQTT\nAfter=network-online.target iit-frpc.service\nWants=network-online.target\n\n'
                '[Service]\nExecStart=/usr/bin/env python3 %s servicio\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=multi-user.target\n' % BIN)
    subprocess.run(['systemctl', 'daemon-reload'], check=False)
    subprocess.run(['systemctl', 'enable', '--now', 'iit-telemetria'], check=False)
    subprocess.run(['systemctl', 'restart', 'iit-telemetria'], check=False)
    print('✔ Telemetría instalada: envía cada %s s a %s:%s. Vea las gráficas en el panel → 📈 Telemetría.' % (c['INTERVALO'], c['HOST'], c['PUERTO']))


def uninstall():
    if os.geteuid() != 0:
        sys.exit('Ejecute con sudo.')
    subprocess.run(['systemctl', 'disable', '--now', 'iit-telemetria'], check=False)
    for p in (UNIT, BIN, CONF):
        try:
            os.remove(p)
        except FileNotFoundError:
            pass
    subprocess.run(['systemctl', 'daemon-reload'], check=False)
    print('Telemetría desinstalada.')


def main():
    ap = argparse.ArgumentParser(description='Cliente de telemetría MQTT de IIT Tunnel Hub')
    sub = ap.add_subparsers(dest='cmd')
    i = sub.add_parser('instalar', help='configura e instala el servicio (systemd)')
    i.add_argument('--usuario', required=True, help='id del equipo en el hub (usuario MQTT)')
    i.add_argument('--clave', help='clave MQTT (si no se da, se pregunta)')
    i.add_argument('--tls', action='store_true', help='conectar directo al hub por MQTT sobre TLS en lugar del túnel')
    i.add_argument('--host', help='túnel: 127.0.0.1 (por defecto) · TLS: dominio del hub')
    i.add_argument('--puerto', type=int, help='túnel: 1883 · TLS: 8883')
    i.add_argument('--intervalo', type=int, help='segundos entre envíos (por defecto 30)')
    sub.add_parser('desinstalar')
    sub.add_parser('probar', help='envía una lectura y la muestra')
    sub.add_parser('servicio', help='(uso interno de systemd)')
    p = sub.add_parser('publicar', help='publica un valor o un JSON propio')
    p.add_argument('topic', help='ruta bajo iit/<equipo>/ (p. ej. temperatura o datos)')
    p.add_argument('valor')
    a = ap.parse_args()
    if a.cmd == 'instalar':
        return install(a)
    if a.cmd == 'desinstalar':
        return uninstall()
    c = load_conf()
    if a.cmd == 'servicio':
        return run_loop(c)
    cl = client(c)
    try:
        cl.connect()
    except Exception as e:
        sys.exit('No se pudo conectar con el hub (%s:%s): %s' % (c['HOST'], c['PUERTO'], e))
    try:
        if a.cmd == 'publicar':
            cl.publish('iit/%s/%s' % (c['USUARIO'], a.topic.strip('/')), a.valor)
            print('✔ Enviado a iit/%s/%s' % (c['USUARIO'], a.topic.strip('/')))
        else:
            data = metrics(c['EXTRA'])
            cl.publish('iit/%s/datos' % c['USUARIO'], json.dumps(data))
            print('✔ Enviado a iit/%s/datos: %s' % (c['USUARIO'], json.dumps(data, ensure_ascii=False)))
    finally:
        cl.close()


if __name__ == '__main__':
    main()
