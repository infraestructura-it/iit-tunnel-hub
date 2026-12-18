//go:build linux

package main

// Pruebas de Protocolos (v1.7): Modbus (CRC, tramas, formatos, agrupación), RTU por un puerto serie real
// (pseudo-terminal que hace de bus RS485 con un esclavo simulado), Modbus TCP, Telnet (negociación,
// login y patrones), el controlador completo (sondeo, escritura, lectura puntual) y las terminales.

import (
	"bufio"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestCRC16(t *testing.T) {
	// petición de ejemplo de la especificación: 01 03 00 00 00 0A → CRC C5 CD
	c := crc16([]byte{1, 3, 0, 0, 0, 0x0A})
	if byte(c) != 0xC5 || byte(c>>8) != 0xCD {
		t.Fatalf("crc = %04x", c)
	}
}

func TestFormatos(t *testing.T) {
	f := math.Float32bits(229.5)
	casos := []struct {
		r  registroCfg
		ws []uint16
		v  float64
	}{
		{registroCfg{Formato: "u16"}, []uint16{1234}, 1234},
		{registroCfg{Formato: "i16", Escala: 0.1}, []uint16{0xFF9C}, -10}, // -100 × 0,1
		{registroCfg{Formato: "u32"}, []uint16{1, 2}, 65538},
		{registroCfg{Formato: "i32", Orden: "cdab"}, []uint16{0xFFFE, 0xFFFF}, -2},
		{registroCfg{Formato: "f32"}, []uint16{uint16(f >> 16), uint16(f)}, 229.5},
		{registroCfg{Formato: "f32", Orden: "cdab"}, []uint16{uint16(f), uint16(f >> 16)}, 229.5},
		{registroCfg{Formato: "u16", Escala: 0.01, Offset: -40}, []uint16{6500}, 25},
	}
	for i, c := range casos {
		v, err := decodificar(c.r, c.ws)
		if err != nil || v != c.v {
			t.Errorf("caso %d: %v %v (esperaba %v)", i, v, err, c.v)
		}
		ws, err := codificar(c.r, c.v)
		if err != nil {
			t.Errorf("caso %d codificar: %v", i, err)
			continue
		}
		if v2, _ := decodificar(c.r, ws); v2 != c.v {
			t.Errorf("caso %d ida y vuelta: %v", i, v2)
		}
	}
	if _, err := codificar(registroCfg{Formato: "u16"}, 70000); err == nil {
		t.Error("u16 fuera de rango aceptado")
	}
	if _, err := decodificar(registroCfg{Formato: "f32"}, []uint16{0x7FC0, 0}); err == nil {
		t.Error("NaN aceptado")
	}
}

func TestAgrupar(t *testing.T) {
	regs := []registroCfg{
		{Clave: "v", Funcion: 4, Dir: 0, Formato: "f32"},
		{Clave: "i", Funcion: 4, Dir: 6, Formato: "f32"},
		{Clave: "e", Funcion: 4, Dir: 342, Formato: "f32"},
		{Clave: "c", Funcion: 1, Dir: 3, Formato: "bit"},
		{Clave: "h", Funcion: 3, Dir: 10, Formato: "u16"},
	}
	bs := agrupar(regs)
	if len(bs) != 4 {
		t.Fatalf("bloques: %+v", bs)
	}
	if bs[0].funcion != 1 || bs[1].funcion != 3 || bs[2].funcion != 4 || bs[2].dir != 0 || bs[2].cant != 8 || len(bs[2].regs) != 2 || bs[3].dir != 342 {
		t.Errorf("agrupación: %+v", bs)
	}
}

// ---------- esclavo Modbus simulado ----------

type esclavo struct {
	mu       sync.Mutex
	unidad   byte
	holding  map[uint16]uint16
	input    map[uint16]uint16
	bobinas  map[uint16]bool
	escritas []string
}

func nuevoEsclavo(u byte) *esclavo {
	e := &esclavo{unidad: u, holding: map[uint16]uint16{}, input: map[uint16]uint16{}, bobinas: map[uint16]bool{}}
	put32 := func(m map[uint16]uint16, d uint16, f float32) { b := math.Float32bits(f); m[d], m[d+1] = uint16(b>>16), uint16(b) }
	put32(e.input, 0, 229.5)  // voltaje (Eastron)
	put32(e.input, 6, 1.25)   // corriente
	put32(e.input, 342, 1500) // energía kWh
	e.input[1001], e.input[1002] = uint16(0xFF38), 655 // -20,0 °C y 65,5 %
	e.holding[10] = 300
	e.bobinas[3] = true
	return e
}

// responder procesa una PDU y devuelve la PDU de respuesta.
func (e *esclavo) responder(pdu []byte) []byte {
	e.mu.Lock()
	defer e.mu.Unlock()
	fn := pdu[0]
	dir := binary.BigEndian.Uint16(pdu[1:])
	switch fn {
	case 1, 2:
		n := binary.BigEndian.Uint16(pdu[3:])
		out := make([]byte, (n+7)/8)
		for i := uint16(0); i < n; i++ {
			if e.bobinas[dir+i] {
				out[i/8] |= 1 << (i % 8)
			}
		}
		return append([]byte{fn, byte(len(out))}, out...)
	case 3, 4:
		n := binary.BigEndian.Uint16(pdu[3:])
		if dir == 9999 {
			return []byte{fn | 0x80, 2}
		}
		m := e.holding
		if fn == 4 {
			m = e.input
		}
		out := []byte{fn, byte(2 * n)}
		for i := uint16(0); i < n; i++ {
			out = append(out, byte(m[dir+i]>>8), byte(m[dir+i]))
		}
		return out
	case 5:
		e.bobinas[dir] = pdu[3] == 0xFF
		e.escritas = append(e.escritas, fmt.Sprintf("bobina %d=%v", dir, e.bobinas[dir]))
		return pdu[:5]
	case 6:
		e.holding[dir] = binary.BigEndian.Uint16(pdu[3:])
		e.escritas = append(e.escritas, fmt.Sprintf("reg %d=%d", dir, e.holding[dir]))
		return pdu[:5]
	case 16:
		n := binary.BigEndian.Uint16(pdu[3:])
		for i := uint16(0); i < n; i++ {
			e.holding[dir+i] = binary.BigEndian.Uint16(pdu[6+2*i:])
		}
		e.escritas = append(e.escritas, fmt.Sprintf("regs %d×%d", dir, n))
		return pdu[:5]
	}
	return []byte{fn | 0x80, 1}
}

// bus RS485 simulado: una pseudo-terminal; el agente abre el lado esclavo (/dev/pts/N) como puerto serie.
func busSimulado(t *testing.T, e *esclavo) string {
	t.Helper()
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		t.Skipf("sin pseudo-terminales: %v", err)
	}
	if err := unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err != nil {
		t.Fatal(err)
	}
	n, err := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	if err != nil {
		t.Fatal(err)
	}
	ruta := fmt.Sprintf("/dev/pts/%d", n)
	// el lado esclavo en modo crudo desde el principio (igual que lo deja el agente)
	if s, err := unix.Open(ruta, unix.O_RDWR|unix.O_NOCTTY, 0); err == nil {
		if tio, err := unix.IoctlGetTermios(s, unix.TCGETS); err == nil {
			tio.Lflag &^= unix.ECHO | unix.ICANON | unix.ISIG | unix.IEXTEN
			tio.Oflag &^= unix.OPOST
			tio.Iflag &^= unix.ICRNL | unix.IXON
			_ = unix.IoctlSetTermios(s, unix.TCSETS, tio)
		}
		// se mantiene abierto: sin ningún lado esclavo abierto, leer del maestro da EIO y el esclavo simulado moriría
		t.Cleanup(func() { unix.Close(s) })
	}
	m := os.NewFile(uintptr(fd), "ptmx")
	t.Cleanup(func() { m.Close() })
	go func() {
		var buf []byte
		tmp := make([]byte, 256)
		for {
			k, err := m.Read(tmp)
			if err != nil {
				return
			}
			buf = append(buf, tmp[:k]...)
			for len(buf) >= 8 {
				largo := 8
				if buf[1] == 16 {
					if len(buf) < 7 {
						break
					}
					largo = 9 + int(buf[6])
				}
				if len(buf) < largo {
					break
				}
				trama := buf[:largo]
				buf = buf[largo:]
				if crc16(trama[:largo-2]) != binary.LittleEndian.Uint16(trama[largo-2:]) || trama[0] != e.unidad {
					continue // otra unidad o ruido: no responde (como en un bus real)
				}
				resp := append([]byte{e.unidad}, e.responder(trama[1:largo-2])...)
				c := crc16(resp)
				_, _ = m.Write(append(resp, byte(c), byte(c>>8)))
			}
		}
	}()
	return ruta
}

func servidorModbusTCP(t *testing.T, e *esclavo) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				for {
					h := make([]byte, 7)
					if _, err := io.ReadFull(c, h); err != nil {
						return
					}
					pdu := make([]byte, int(binary.BigEndian.Uint16(h[4:]))-1)
					if _, err := io.ReadFull(c, pdu); err != nil {
						return
					}
					r := e.responder(pdu)
					binary.BigEndian.PutUint16(h[4:], uint16(len(r)+1))
					_, _ = c.Write(append(h, r...))
				}
			}(c)
		}
	}()
	return ln.Addr().String()
}

func TestModbusRTUPorPuertoSerie(t *testing.T) {
	os.Setenv("IIT_AGENTE_SERIE_TEST", "1")
	e := nuevoEsclavo(7)
	ruta := busSimulado(t, e)
	f, err := abrirSerie(ruta, 9600, "E", 8, 1)
	if err != nil {
		t.Fatal(err)
	}
	r := &rtu{puerto: f, baud: 9600}
	defer r.Close()
	regs := []registroCfg{{Clave: "v", Funcion: 4, Dir: 0, Formato: "f32"}, {Clave: "i", Funcion: 4, Dir: 6, Formato: "f32"}, {Clave: "c", Funcion: 1, Dir: 3, Formato: "bit"}}
	got := map[string]float64{}
	for _, b := range agrupar(regs) {
		vals, err := leerBloque(r, 7, b, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range vals {
			got[k] = v
		}
	}
	if got["v"] != 229.5 || got["i"] != 1.25 || got["c"] != 1 {
		t.Errorf("lecturas: %v", got)
	}
	// excepción del equipo
	if _, err := r.pedir(7, pduLeer(3, 9999, 1), time.Second); err == nil || !strings.Contains(err.Error(), "dirección de registro inválida") {
		t.Errorf("excepción: %v", err)
	}
	// otra unidad: nadie responde
	ini := time.Now()
	if _, err := r.pedir(9, pduLeer(3, 0, 1), 300*time.Millisecond); err == nil || !strings.Contains(err.Error(), "no respondió") {
		t.Errorf("unidad ausente: %v", err)
	}
	if time.Since(ini) > time.Second {
		t.Error("el plazo no se respetó")
	}
	// rutas no permitidas
	for _, mala := range []string{"/etc/passwd", "/dev/ttyUSB0/../sda", "/dev/sda"} {
		if _, err := abrirSerie(mala, 9600, "N", 8, 1); err == nil {
			t.Errorf("abrió %s", mala)
		}
	}
}

func TestModbusTCP(t *testing.T) {
	e := nuevoEsclavo(1)
	dir := servidorModbusTCP(t, e)
	c := &mbtcp{dir: dir}
	defer c.Close()
	d, err := c.pedir(1, pduLeer(3, 10, 1), time.Second)
	if err != nil || binary.BigEndian.Uint16(d) != 300 {
		t.Fatalf("leer: %v %v", d, err)
	}
	if _, err := c.pedir(1, pduEscribirRegistros(20, []uint16{1, 2}), time.Second); err != nil {
		t.Fatal(err)
	}
	if e.holding[21] != 2 {
		t.Error("no escribió")
	}
}

// ---------- Telnet simulado ----------

func servidorTelnet(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				// negociación: WILL ECHO, WILL SGA, DO TTYPE y una subnegociación
				_, _ = c.Write([]byte{tIAC, tWILL, optEcho, tIAC, tWILL, optSGA, tIAC, tDO, 24, tIAC, tSB, 24, 1, tIAC, tSE})
				_, _ = c.Write([]byte("UPS Network Card\r\nUser Name : "))
				r := bufio.NewReader(c)
				linea := func() string {
					var sb strings.Builder
					for {
						b, err := r.ReadByte()
						if err != nil {
							return ""
						}
						if b == tIAC { // respuesta a la negociación: 2 bytes más
							r.ReadByte()
							r.ReadByte()
							continue
						}
						if b == '\n' {
							return strings.TrimSpace(sb.String())
						}
						sb.WriteByte(b)
					}
				}
				if linea() != "apc" {
					return
				}
				_, _ = c.Write([]byte("Password  : "))
				if linea() != "secreta" {
					_, _ = c.Write([]byte("\r\nLogin incorrect\r\nUser Name : "))
					return
				}
				_, _ = c.Write([]byte("\r\napc>"))
				for {
					switch linea() {
					case "detstatus -all":
						_, _ = c.Write([]byte("\r\nBattery Capacity: 87.0 %\r\nInput Voltage: 121,5 VAC\r\nLoad: 34 %\r\nSpecial: \xff\xff marker\r\napc>"))
					case "exit", "":
						return
					default:
						_, _ = c.Write([]byte("\r\nE101: Command Not Found\r\napc>"))
					}
				}
			}(c)
		}
	}()
	return ln.Addr().String()
}

func TestTelnetConsulta(t *testing.T) {
	dir := servidorTelnet(t)
	h, p, _ := net.SplitHostPort(dir)
	var puerto int
	fmt.Sscan(p, &puerto)
	q := consultaCfg{Host: h, Puerto: puerto, Usuario: "apc", Clave: "secreta", Comandos: []string{"detstatus -all"},
		Patrones: []patronCfg{{Clave: "bateria", Regex: `Battery Capacity:\s*([\d.]+)`}, {Clave: "vin", Regex: `Input Voltage:\s*([\d.,]+)`}, {Clave: "carga_w", Regex: `Load:\s*(\d+)`, Escala: 10}, {Clave: "nada", Regex: `Frequency:\s*(\d+)`}}}
	vals, aviso, err := ejecutarConsulta(q)
	if err != nil {
		t.Fatal(err)
	}
	if vals["bateria"] != 87 || vals["vin"] != 121.5 || vals["carga_w"] != 340 {
		t.Errorf("valores: %v", vals)
	}
	if !strings.Contains(aviso, "nada") {
		t.Errorf("aviso: %q", aviso)
	}
	q.Clave = "mala"
	if _, _, err := ejecutarConsulta(q); err == nil || !strings.Contains(err.Error(), "rechazados") {
		t.Errorf("clave mala: %v", err)
	}
	// solo red local
	if err := hostLocal("8.8.8.8"); err == nil {
		t.Error("aceptó una dirección pública")
	}
	for _, ok := range []string{"127.0.0.1", "192.168.1.10", "10.147.19.111", "100.64.1.1", "172.16.0.5"} {
		if err := hostLocal(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
}

// ---------- controlador completo ----------

type colector struct {
	mu   sync.Mutex
	msgs []msg
}

func (c *colector) send(m msg) { c.mu.Lock(); c.msgs = append(c.msgs, m); c.mu.Unlock() }
func (c *colector) esperar(t *testing.T, cond func(msg) bool) msg {
	t.Helper()
	fin := time.Now().Add(8 * time.Second)
	for time.Now().Before(fin) {
		c.mu.Lock()
		for i := len(c.msgs) - 1; i >= 0; i-- {
			if cond(c.msgs[i]) {
				m := c.msgs[i]
				c.mu.Unlock()
				return m
			}
		}
		c.mu.Unlock()
		time.Sleep(25 * time.Millisecond)
	}
	c.mu.Lock()
	for _, m := range c.msgs {
		t.Logf("%s %s", m.Type, m.Proto)
	}
	c.mu.Unlock()
	t.Fatal("no llegó el mensaje esperado")
	return msg{}
}

func lect(m msg) (tipo, id string, datos map[string]float64, errTxt string) {
	var l struct {
		Tipo, ID, Error string
		Datos           map[string]float64
	}
	_ = json.Unmarshal(m.Proto, &l)
	return l.Tipo, l.ID, l.Datos, l.Error
}

func TestControladorProtocolos(t *testing.T) {
	os.Setenv("IIT_AGENTE_SERIE_TEST", "1")
	rtuE := nuevoEsclavo(1)
	tcpE := nuevoEsclavo(5)
	ruta := busSimulado(t, rtuE)
	dirTCP := servidorModbusTCP(t, tcpE)
	hTCP, pTCP, _ := net.SplitHostPort(dirTCP)
	var portTCP int
	fmt.Sscan(pTCP, &portTCP)
	dirTn := servidorTelnet(t)
	hTn, pTn, _ := net.SplitHostPort(dirTn)
	var portTn int
	fmt.Sscan(pTn, &portTn)

	p := &protoCtl{buses: map[string]*busRT{}, tcp: map[string]*mbtcp{}, terms: map[string]*terminal{}, errores: map[string]string{}}
	c := &colector{}
	p.conectar(c.send)
	cfg := protoCfg{
		Buses: []busCfg{{ID: "rs485", Puerto: ruta, Baudios: 9600, Paridad: "N", Datos: 8, Parada: 1}},
		Equipos: []equipoCfg{
			{ID: "medidor", Bus: "rs485", Unidad: 1, Intervalo: 2, Registros: []registroCfg{{Clave: "voltaje", Funcion: 4, Dir: 0, Formato: "f32"}, {Clave: "energia", Funcion: 4, Dir: 342, Formato: "f32"}, {Clave: "consigna", Funcion: 3, Dir: 10, Formato: "u16", Escala: 0.1}, {Clave: "rele", Funcion: 1, Dir: 3, Formato: "bit"}}},
			{ID: "sensor", Host: hTCP, PuertoTCP: portTCP, Unidad: 5, Intervalo: 2, Registros: []registroCfg{{Clave: "temp", Funcion: 4, Dir: 1001, Formato: "i16", Escala: 0.1}, {Clave: "hum", Funcion: 4, Dir: 1002, Formato: "u16", Escala: 0.1}}},
			{ID: "ausente", Bus: "rs485", Unidad: 33, Intervalo: 2, Timeout: 200, Registros: []registroCfg{{Clave: "x", Funcion: 3, Dir: 0, Formato: "u16"}}},
		},
		Consultas: []consultaCfg{{ID: "ups", Host: hTn, Puerto: portTn, Usuario: "apc", Clave: "secreta", Comandos: []string{"detstatus -all"}, Intervalo: 30, Patrones: []patronCfg{{Clave: "bateria", Regex: `Battery Capacity:\s*([\d.]+)`}}}},
	}
	raw, _ := json.Marshal(cfg)
	p.manejarMensaje(msg{Type: "proto_config", Proto: raw})
	defer p.aplicar(protoCfg{})

	m := c.esperar(t, func(m msg) bool { _, id, d, _ := lect(m); return m.Type == "proto_lecturas" && id == "medidor" && len(d) == 4 })
	if _, _, d, _ := lect(m); d["voltaje"] != 229.5 || d["energia"] != 1500 || d["consigna"] != 30 || d["rele"] != 1 {
		t.Errorf("medidor: %v", d)
	}
	m = c.esperar(t, func(m msg) bool { _, id, d, _ := lect(m); return id == "sensor" && len(d) == 2 })
	if _, _, d, _ := lect(m); d["temp"] != -20 || d["hum"] != 65.5 {
		t.Errorf("sensor: %v", d)
	}
	m = c.esperar(t, func(m msg) bool { _, id, _, e := lect(m); return id == "ausente" && e != "" })
	if _, _, _, e := lect(m); !strings.Contains(e, "no respondió") {
		t.Errorf("ausente: %q", e)
	}
	m = c.esperar(t, func(m msg) bool { tp, id, d, _ := lect(m); return tp == "telnet" && id == "ups" && d["bateria"] == 87 })
	c.esperar(t, func(m msg) bool { return m.Type == "proto_estado" })

	// escribir consigna (holding con escala) y relé (bobina)
	p.manejarMensaje(msg{Type: "proto_escribir", ID: "w1", Proto: json.RawMessage(`{"equipo":"medidor","clave":"consigna","valor":42.5}`)})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "w1" }); r.Type != "proto_ok" {
		t.Fatalf("escribir: %+v", r)
	}
	p.manejarMensaje(msg{Type: "proto_escribir", ID: "w2", Proto: json.RawMessage(`{"equipo":"medidor","clave":"rele","valor":0}`)})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "w2" }); r.Type != "proto_ok" {
		t.Fatalf("bobina: %+v", r)
	}
	p.manejarMensaje(msg{Type: "proto_escribir", ID: "w3", Proto: json.RawMessage(`{"equipo":"medidor","clave":"voltaje","valor":1}`)})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "w3" }); r.Type != "proto_error" {
		t.Fatalf("un registro de entrada no se debe escribir: %+v", r)
	}
	rtuE.mu.Lock()
	if rtuE.holding[10] != 425 || rtuE.bobinas[3] {
		t.Errorf("escrituras: %v %v", rtuE.holding[10], rtuE.bobinas[3])
	}
	rtuE.mu.Unlock()

	// lectura puntual (explorador)
	p.manejarMensaje(msg{Type: "proto_leer", ID: "r1", Proto: json.RawMessage(fmt.Sprintf(`{"host":%q,"puertoTcp":%d,"unidad":5,"funcion":4,"dir":1001,"cant":2}`, hTCP, portTCP))})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "r1" }); r.Type != "proto_ok" || !strings.Contains(string(r.Proto), "[65336,655]") {
		t.Fatalf("leer: %+v %s", r, r.Proto)
	}

	// terminal serie: el sondeo del bus se pausa mientras está abierta
	p.manejarMensaje(msg{Type: "proto_term_abrir", ID: "t1", Proto: json.RawMessage(`{"sesion":"sesion-serie-1","tipo":"serie","bus":"rs485"}`)})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "t1" }); r.Type != "proto_ok" {
		t.Fatalf("abrir terminal serie: %+v", r)
	}
	c.esperar(t, func(m msg) bool { _, id, _, e := lect(m); return id == "medidor" && strings.Contains(e, "en uso por una terminal") })
	// trama Modbus a mano por la terminal: responde el esclavo
	req := []byte{1, 3, 0, 10, 0, 1}
	cr := crc16(req)
	req = append(req, byte(cr), byte(cr>>8))
	p.manejarMensaje(msg{Type: "proto_term_tx", Proto: json.RawMessage(fmt.Sprintf(`{"sesion":"sesion-serie-1","b64":%q}`, base64.StdEncoding.EncodeToString(req)))})
	c.esperar(t, func(m msg) bool { return m.Type == "proto_term_rx" && strings.Contains(string(m.Proto), "sesion-serie-1") })
	p.manejarMensaje(msg{Type: "proto_term_cerrar", Proto: json.RawMessage(`{"sesion":"sesion-serie-1"}`)})
	c.esperar(t, func(m msg) bool { return m.Type == "proto_term_fin" && strings.Contains(string(m.Proto), "sesion-serie-1") })
	c.esperar(t, func(m msg) bool { _, id, d, e := lect(m); return id == "medidor" && e == "" && len(d) == 4 })

	// terminal Telnet: la negociación no llega al navegador
	p.manejarMensaje(msg{Type: "proto_term_abrir", ID: "t2", Proto: json.RawMessage(fmt.Sprintf(`{"sesion":"sesion-telnet-1","tipo":"telnet","host":%q,"puerto":%d}`, hTn, portTn))})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "t2" }); r.Type != "proto_ok" {
		t.Fatalf("abrir telnet: %+v", r)
	}
	m = c.esperar(t, func(m msg) bool {
		if m.Type != "proto_term_rx" {
			return false
		}
		var x struct{ B64 string }
		_ = json.Unmarshal(m.Proto, &x)
		b, _ := base64.StdEncoding.DecodeString(x.B64)
		return strings.Contains(string(b), "User Name")
	})
	var x struct{ B64 string }
	_ = json.Unmarshal(m.Proto, &x)
	if b, _ := base64.StdEncoding.DecodeString(x.B64); strings.ContainsRune(string(b), rune(tIAC)) || b[0] == tIAC {
		t.Errorf("la negociación Telnet llegó al navegador: %q", b)
	}
	// telnet hacia internet: rechazado
	p.manejarMensaje(msg{Type: "proto_term_abrir", ID: "t3", Proto: json.RawMessage(`{"sesion":"sesion-telnet-2","tipo":"telnet","host":"1.1.1.1","puerto":23}`)})
	if r := c.esperar(t, func(m msg) bool { return m.ID == "t3" }); r.Type != "proto_error" || !strings.Contains(r.Message, "red local") {
		t.Fatalf("telnet externo: %+v", r)
	}
	p.cerrarTerminales()
	c.esperar(t, func(m msg) bool { return m.Type == "proto_term_fin" && strings.Contains(string(m.Proto), "sesion-telnet-1") })
}
