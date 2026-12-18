#!/usr/bin/env python3
"""Simulador de equipos de campo para Protocolos (v2.10), solo biblioteca estándar.

- Bus RS485 (Modbus RTU) en una pseudo-terminal: unidad 1 = medidor Eastron SDM120, unidad 2 = sensor XY-MD02.
- Modbus TCP en 127.0.0.1:<puerto_tcp>: unidad 1 = PLC con bobinas y registros holding escribibles.
- Telnet en 127.0.0.1:<puerto_telnet>: tarjeta de UPS (usuario apc / clave apc) con `detstatus -all`.

Uso: python3 test/sim-protocolos.py <archivo_con_la_ruta_del_puerto> <puerto_tcp> <puerto_telnet>
"""
import os, socket, struct, sys, threading, time, tty

def crc16(b):
    crc = 0xFFFF
    for x in b:
        crc ^= x
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc

def f32(v):
    hi, lo = struct.unpack('>HH', struct.pack('>f', v))
    return [hi, lo]

lock = threading.Lock()
EQUIPOS = {
    'rtu': {
        1: {'input': {}, 'holding': {}, 'coils': {}},
        2: {'input': {1: 0xFF38 & 0xFFFF, 2: 655}, 'holding': {}, 'coils': {}},  # -20,0 °C y 65,5 %
    },
    'tcp': {1: {'input': {}, 'holding': {100: 215, 101: 1}, 'coils': {0: 0, 1: 1}}},
}
for d, v in ((0x0000, 121.4), (0x0006, 3.5), (0x000C, 425.0), (0x001E, 0.98), (0x0046, 60.0), (0x0156, 1532.25)):
    EQUIPOS['rtu'][1]['input'][d], EQUIPOS['rtu'][1]['input'][d + 1] = f32(v)

def responder(eq, pdu):
    fn = pdu[0]
    if eq is None:
        return None
    dir_, = struct.unpack('>H', pdu[1:3])
    with lock:
        if fn in (1, 2):
            n, = struct.unpack('>H', pdu[3:5])
            out = bytearray((n + 7) // 8)
            for i in range(n):
                if eq['coils'].get(dir_ + i):
                    out[i // 8] |= 1 << (i % 8)
            return bytes([fn, len(out)]) + bytes(out)
        if fn in (3, 4):
            n, = struct.unpack('>H', pdu[3:5])
            m = eq['holding'] if fn == 3 else eq['input']
            if dir_ >= 9000:
                return bytes([fn | 0x80, 2])
            return bytes([fn, 2 * n]) + b''.join(struct.pack('>H', m.get(dir_ + i, 0)) for i in range(n))
        if fn == 5:
            eq['coils'][dir_] = 1 if pdu[3] == 0xFF else 0
            return pdu[:5]
        if fn == 6:
            eq['holding'][dir_], = struct.unpack('>H', pdu[3:5])
            return pdu[:5]
        if fn == 16:
            n, = struct.unpack('>H', pdu[3:5])
            for i in range(n):
                eq['holding'][dir_ + i], = struct.unpack('>H', pdu[6 + 2 * i:8 + 2 * i])
            return pdu[:5]
    return bytes([fn | 0x80, 1])

def bus_rtu(master):
    buf = b''
    while True:
        try:
            data = os.read(master, 256)
        except OSError:
            time.sleep(0.05)
            continue
        buf += data
        while len(buf) >= 8:
            largo = 8
            if buf[1] == 16:
                if len(buf) < 7:
                    break
                largo = 9 + buf[6]
            if len(buf) < largo:
                break
            trama, buf = buf[:largo], buf[largo:]
            if crc16(trama[:-2]) != struct.unpack('<H', trama[-2:])[0]:
                buf = b''  # ruido: se descarta todo
                break
            eq = EQUIPOS['rtu'].get(trama[0])
            r = responder(eq, trama[1:-2])
            if r is None:
                continue  # unidad ausente: silencio, como en un bus real
            resp = bytes([trama[0]]) + r
            os.write(master, resp + struct.pack('<H', crc16(resp)))
        # la energía sube sola
        with lock:
            e = EQUIPOS['rtu'][1]['input']
            hi, lo = e[0x0156], e[0x0157]
            v = struct.unpack('>f', struct.pack('>HH', hi, lo))[0] + 0.01
            e[0x0156], e[0x0157] = f32(v)

def servidor_tcp(puerto):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(('127.0.0.1', puerto)); s.listen(8)
    def atender(c):
        with c:
            while True:
                h = c.recv(7)
                if len(h) < 7:
                    return
                n, = struct.unpack('>H', h[4:6])
                pdu = c.recv(n - 1)
                r = responder(EQUIPOS['tcp'].get(h[6]), pdu) or bytes([pdu[0] | 0x80, 11])
                c.sendall(h[:4] + struct.pack('>H', len(r) + 1) + h[6:7] + r)
    while True:
        c, _ = s.accept()
        threading.Thread(target=atender, args=(c,), daemon=True).start()

IAC, WILL, DO, SB, SE = 255, 251, 253, 250, 240

def servidor_telnet(puerto):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(('127.0.0.1', puerto)); s.listen(8)
    def linea(f):
        out = b''
        while True:
            b = f.read(1)
            if not b:
                return None
            if b[0] == IAC:
                v = f.read(1)
                if v and v[0] in (251, 252, 253, 254):
                    f.read(1)
                continue
            if b == b'\n':
                return out.replace(b'\r', b'').decode(errors='replace').strip()
            out += b
    def atender(c):
        with c:
            c.sendall(bytes([IAC, WILL, 1, IAC, WILL, 3, IAC, DO, 24]))
            c.sendall(b'Schneider Electric Network Management Card\r\n\r\nUser Name : ')
            f = c.makefile('rb', buffering=0)
            if linea(f) != 'apc':
                c.sendall(b'\r\nLogin incorrect\r\n'); return
            c.sendall(b'Password  : ')
            if linea(f) != 'apc':
                c.sendall(b'\r\nLogin incorrect\r\nUser Name : '); return
            c.sendall(b'\r\nAmerican Power Conversion\r\napc>')
            while True:
                l = linea(f)
                if l is None or l in ('exit', 'quit', 'bye'):
                    c.sendall(b'\r\nBye.\r\n'); return
                if l == 'detstatus -all':
                    c.sendall(b'\r\nE000: Success\r\nStatus of UPS: On Line, No Alarms Present\r\nBattery State Of Charge: 96.0 %\r\n'
                              b'Input Voltage: 121.5 VAC\r\nOutput Voltage: 120.0 VAC\r\nLoad Power: 34.0 % Watts\r\nInternal Temperature: 29.5 C\r\n'
                              b'Runtime Remaining: 52 min\r\napc>')
                elif l == '':
                    c.sendall(b'\r\napc>')
                else:
                    c.sendall(b'\r\nE101: Command Not Found\r\napc>')
    while True:
        c, _ = s.accept()
        threading.Thread(target=atender, args=(c,), daemon=True).start()

if __name__ == '__main__':
    archivo, ptcp, ptel = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    master, slave = os.openpty()
    tty.setraw(slave)
    ruta = os.ttyname(slave)
    threading.Thread(target=bus_rtu, args=(master,), daemon=True).start()
    threading.Thread(target=servidor_tcp, args=(ptcp,), daemon=True).start()
    threading.Thread(target=servidor_telnet, args=(ptel,), daemon=True).start()
    with open(archivo, 'w') as fh:
        fh.write(ruta)
    print(f'bus RS485 en {ruta} · Modbus TCP 127.0.0.1:{ptcp} · Telnet 127.0.0.1:{ptel}', flush=True)
    while True:
        time.sleep(3600)
