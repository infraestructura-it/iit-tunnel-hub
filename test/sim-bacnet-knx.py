#!/usr/bin/env python3
"""Simulador BACnet/IP y KNXnet/IP para Protocolos (v2.11), solo biblioteca estándar.

- BACnet/IP en 127.0.0.1:<puerto_bacnet>: controlador de una UMA (dispositivo 1201, "Controlador UMA") con
  ai:1 temperatura (sube 0,1 °C cada 2 s), ai:2 humedad, av:1 consigna (escribible con prioridades), bv:1
  ventilador (escribible), bi:1 filtro sucio, msv:1 modo. Responde Who-Is, ReadProperty, WriteProperty y
  SubscribeCOV (notificaciones sin confirmación al cambiar el valor).
- KNXnet/IP (túnel) en 127.0.0.1:<puerto_knx>: interfaz con dirección 1.1.250 y un bus con:
  1/1/1 luz (DPT 1) → el actuador responde el estado en 1/1/2; 1/2/1 dimmer (DPT 5.001);
  3/1/1 temperatura (DPT 9.001, cambia cada 3 s y responde lecturas).

Uso: python3 test/sim-bacnet-knx.py <puerto_bacnet> <puerto_knx>
"""
import math, socket, struct, sys, threading, time

lock = threading.Lock()

# ---------------------------------------------------------------- BACnet
DEV = 1201
OBJ = {  # (tipo, instancia) → propiedades
    (0, 1): {'name': 'Temperatura retorno', 'pv': 22.5, 'units': 62},
    (0, 2): {'name': 'Humedad relativa', 'pv': 48.0, 'units': 29},
    (2, 1): {'name': 'Consigna', 'pv': 23.0, 'units': 62, 'prio': [None] * 16, 'default': 23.0},
    (5, 1): {'name': 'Ventilador', 'pv': 0, 'prio': [None] * 16, 'default': 0},
    (3, 1): {'name': 'Filtro sucio', 'pv': 0},
    (19, 1): {'name': 'Modo', 'pv': 2},
}
ORDEN = [(0, 1), (0, 2), (2, 1), (5, 1), (3, 1), (19, 1)]
subs = {}  # (addr, proceso, obj) → vence

def tag(num, ctx, data):
    b = (num << 4) | (8 if ctx else 0)
    n = len(data)
    if n <= 4:
        return bytes([b | n]) + data
    return bytes([b | 5, n]) + data

def uns(v):
    for n in (1, 2, 3, 4):
        if v < 1 << (8 * n):
            return v.to_bytes(n, 'big')

def objid(t, i):
    return struct.pack('>I', (t << 22) | i)

def valor_app(t, inst, prop):
    o = OBJ.get((t, inst)) if t != 8 else None
    if t == 8 and inst == DEV:
        if prop == 77:
            return tag(7, False, b'\x00Controlador UMA')
        return None
    if o is None:
        return None
    if prop == 77:
        return tag(7, False, b'\x00' + o['name'].encode())
    if prop == 117 and 'units' in o:
        return tag(9, False, uns(o['units']))
    if prop == 85:
        if t <= 2:
            return tag(4, False, struct.pack('>f', o['pv']))
        if t in (3, 4, 5):
            return tag(9, False, uns(int(o['pv'])))
        return tag(2, False, uns(int(o['pv'])))
    return None

def bvlc(apdu, conf=False):
    npdu = bytes([1, 4 if conf else 0])
    n = 4 + len(npdu) + len(apdu)
    return bytes([0x81, 0x0a]) + struct.pack('>H', n) + npdu + apdu

def leer_tag(b, i):
    c = b[i]; i += 1
    num, ctx, lvt = c >> 4, bool(c & 8), c & 7
    if ctx and lvt in (6, 7):
        return num, ctx, lvt, None, i
    if lvt == 5:
        lvt = b[i]; i += 1
    if not ctx and num == 1:
        return num, ctx, lvt, None, i
    return num, ctx, lvt, b[i:i + lvt], i + lvt

def error(invoke, svc, clase, codigo):
    return bytes([0x50, invoke, svc]) + tag(9, False, uns(clase)) + tag(9, False, uns(codigo))

def recalcular(o):
    for v in o['prio']:
        if v is not None:
            o['pv'] = v
            return
    o['pv'] = o['default']

def notificar(sock, key):
    o = OBJ[key]
    ahora = time.time()
    for (addr, proc, obj), vence in list(subs.items()):
        if obj != key:
            continue
        if vence < ahora:
            del subs[(addr, proc, obj)]
            continue
        apdu = bytes([0x10, 2]) + tag(0, True, uns(proc)) + tag(1, True, objid(8, DEV)) + tag(2, True, objid(*key)) \
            + tag(3, True, uns(int(vence - ahora))) + bytes([0x4E]) + tag(0, True, uns(85)) + bytes([0x2E]) \
            + valor_app(key[0], key[1], 85) + bytes([0x2F]) + bytes([0x4F])
        sock.sendto(bvlc(apdu), addr)

def bacnet(puerto):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(('127.0.0.1', puerto))

    def deriva():
        while True:
            time.sleep(2)
            with lock:
                OBJ[(0, 1)]['pv'] = round(OBJ[(0, 1)]['pv'] + 0.1, 1)
                notificar(s, (0, 1))
    threading.Thread(target=deriva, daemon=True).start()
    while True:
        b, addr = s.recvfrom(1600)
        if len(b) < 6 or b[0] != 0x81:
            continue
        a = b[6:]  # NPDU de 2 bytes sin direcciones
        with lock:
            if a[0] >> 4 == 1 and a[1] == 8:  # Who-Is → I-Am
                apdu = bytes([0x10, 0]) + tag(12, False, objid(8, DEV)) + tag(2, False, uns(1476)) + tag(9, False, uns(3)) + tag(2, False, uns(260))
                s.sendto(bvlc(apdu), addr)
                continue
            if a[0] >> 4 != 0:
                continue
            invoke, svc, d = a[2], a[3], a[4:]
            try:
                i = 0
                _, _, _, od, i = leer_tag(d, i)
                if svc == 5:  # SubscribeCOV: proceso, objeto, [confirmada, vida]
                    proc = int.from_bytes(od, 'big')
                    _, _, _, ob, i = leer_tag(d, i)
                    x = struct.unpack('>I', ob)[0]
                    key = (x >> 22, x & 0x3FFFFF)
                    if key not in OBJ:
                        s.sendto(bvlc(error(invoke, svc, 1, 31)), addr); continue
                    vida = 0
                    if i < len(d):
                        _, _, _, _, i = leer_tag(d, i)
                        _, _, _, vd, i = leer_tag(d, i)
                        vida = int.from_bytes(vd, 'big')
                    if vida:
                        subs[(addr, proc, key)] = time.time() + vida
                    else:
                        subs.pop((addr, proc, key), None)
                    s.sendto(bvlc(bytes([0x20, invoke, svc])), addr)
                    continue
                x = struct.unpack('>I', od)[0]
                t, inst = x >> 22, x & 0x3FFFFF
                _, _, _, pd, i = leer_tag(d, i)
                prop = int.from_bytes(pd, 'big')
                idx = None
                if i < len(d) and d[i] >> 4 == 2 and d[i] & 8 and d[i] & 7 < 6:
                    _, _, _, xd, i = leer_tag(d, i)
                    idx = int.from_bytes(xd, 'big')
                if svc == 12:
                    if t == 8 and inst == DEV and prop == 76:
                        if idx == 0:
                            val = tag(2, False, uns(len(ORDEN)))
                        elif idx is not None and 1 <= idx <= len(ORDEN):
                            val = tag(12, False, objid(*ORDEN[idx - 1]))
                        else:
                            s.sendto(bvlc(error(invoke, svc, 2, 42)), addr); continue
                    else:
                        if (t, inst) not in OBJ and not (t == 8 and inst == DEV):
                            s.sendto(bvlc(error(invoke, svc, 1, 31)), addr); continue
                        val = valor_app(t, inst, prop)
                        if val is None:
                            s.sendto(bvlc(error(invoke, svc, 2, 32)), addr); continue
                    resp = bytes([0x30, invoke, 12]) + tag(0, True, od) + tag(1, True, pd)
                    if idx is not None:
                        resp += tag(2, True, uns(idx))
                    s.sendto(bvlc(resp + bytes([0x3E]) + val + bytes([0x3F])), addr)
                elif svc == 15:
                    o = OBJ.get((t, inst))
                    if o is None:
                        s.sendto(bvlc(error(invoke, svc, 1, 31)), addr); continue
                    if 'prio' not in o or prop != 85:
                        s.sendto(bvlc(error(invoke, svc, 2, 40)), addr); continue
                    i += 1  # etiqueta de apertura 3
                    c = d[i]
                    if c == 0x00:
                        v = None; i += 1
                    else:
                        num, _, _, vd, i = leer_tag(d, i)
                        v = struct.unpack('>f', vd)[0] if num == 4 else int.from_bytes(vd, 'big')
                    i += 1  # cierre 3
                    _, _, _, prd, i = leer_tag(d, i)
                    prio = int.from_bytes(prd, 'big')
                    o['prio'][prio - 1] = None if v is None else round(v, 3)
                    recalcular(o)
                    s.sendto(bvlc(bytes([0x20, invoke, svc])), addr)
                    notificar(s, (t, inst))
            except Exception as e:  # trama que no entendemos
                print('bacnet:', e, flush=True)
                s.sendto(bvlc(bytes([0x60, invoke, 0])), addr)

# ---------------------------------------------------------------- KNX
GA = lambda a, b, c: (a << 11) | (b << 8) | c
estado = {GA(1, 1, 2): 0, GA(1, 2, 1): 0, GA(3, 1, 1): 21.5}

def f16(v):
    m = round(v * 100); e = 0
    while m < -2048 or m > 2047:
        e += 1; m = round(v * 100 / (1 << e))
    raw = (m + 2048) & 0x7FF | 0x8000 if m < 0 else m & 0x7FF
    return struct.pack('>H', raw | (e << 11))

def cab(svc, body):
    return struct.pack('>BBHH', 6, 0x10, svc, 6 + len(body)) + body

def knx(puerto):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(('127.0.0.1', puerto))
    cli = {'addr': None, 'canal': 7, 'seq': 0}

    def enviar_cemi(cemi):
        if not cli['addr']:
            return
        body = bytes([4, cli['canal'], cli['seq'] & 0xFF, 0]) + cemi
        cli['seq'] += 1
        s.sendto(cab(0x0420, body), cli['addr'])

    def telegrama(src, dst, apci, small=0, data=b''):
        npdu = bytes([0x00, (apci & 3) << 6 | (small & 0x3F)]) + data
        cemi = bytes([0x29, 0, 0xBC, 0xE0]) + struct.pack('>HH', src, dst) + bytes([len(npdu) - 1]) + npdu
        enviar_cemi(cemi)

    def valor(dst):
        if dst == GA(3, 1, 1):
            return 0, f16(estado[dst])
        if dst == GA(1, 2, 1):
            return 0, bytes([estado[dst]])
        return estado[dst], b''

    def deriva():
        while True:
            time.sleep(3)
            with lock:
                estado[GA(3, 1, 1)] = round(estado[GA(3, 1, 1)] + 0.5, 2)
                small, data = valor(GA(3, 1, 1))
                telegrama(0x1114, GA(3, 1, 1), 2, small, data)
    threading.Thread(target=deriva, daemon=True).start()
    while True:
        b, addr = s.recvfrom(600)
        if len(b) < 6:
            continue
        svc = struct.unpack('>H', b[2:4])[0]
        with lock:
            if svc == 0x0205:  # CONNECT
                cli.update(addr=addr, seq=0)
                s.sendto(cab(0x0206, bytes([cli['canal'], 0]) + bytes([8, 1, 127, 0, 0, 1]) + struct.pack('>H', puerto) + bytes([4, 4]) + struct.pack('>H', 0x11FA)), addr)
            elif svc == 0x0207:
                s.sendto(cab(0x0208, bytes([b[6], 0 if b[6] == cli['canal'] else 0x21])), addr)
            elif svc == 0x0209:
                s.sendto(cab(0x020A, bytes([b[6], 0])), addr)
                cli['addr'] = None
            elif svc == 0x0420:
                seq = b[8]
                s.sendto(cab(0x0421, bytes([4, b[7], seq, 0])), addr)
                cemi = b[10:]
                if cemi[0] != 0x11:
                    continue
                enviar_cemi(bytes([0x2E]) + cemi[1:])  # confirmación del bus
                dst = struct.unpack('>H', cemi[6:8])[0]
                ln = cemi[8]
                apci = ((cemi[9] & 3) << 2) | (cemi[10] >> 6)
                if apci == 2:
                    if dst == GA(1, 1, 1):  # el actuador cambia y publica su estado
                        estado[GA(1, 1, 2)] = cemi[10] & 1
                        telegrama(0x110A, GA(1, 1, 2), 2, estado[GA(1, 1, 2)])
                    elif dst == GA(1, 2, 1) and ln >= 2:
                        estado[dst] = cemi[11]
                elif apci == 0 and dst in estado:
                    small, data = valor(dst)
                    telegrama(0x110A if dst != GA(3, 1, 1) else 0x1114, dst, 1, small, data)

if __name__ == '__main__':
    pb, pk = int(sys.argv[1]), int(sys.argv[2])
    threading.Thread(target=bacnet, args=(pb,), daemon=True).start()
    threading.Thread(target=knx, args=(pk,), daemon=True).start()
    print(f'BACnet/IP 127.0.0.1:{pb} · KNXnet/IP 127.0.0.1:{pk}', flush=True)
    while True:
        time.sleep(3600)
