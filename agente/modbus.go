package main

// Modbus (v1.7): maestro Modbus RTU (RS485/RS232 por un puerto serie) y Modbus TCP (equipos de la LAN de
// la sede). Funciones: 1 bobinas, 2 entradas discretas, 3 registros holding, 4 registros de entrada,
// 5 escribir bobina, 6 escribir registro, 16 escribir varios registros. Sin dependencias.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"sync"
	"time"
)

// crc16 Modbus (polinomio 0xA001, inicial 0xFFFF), se transmite en little-endian.
func crc16(b []byte) uint16 {
	crc := uint16(0xFFFF)
	for _, x := range b {
		crc ^= uint16(x)
		for i := 0; i < 8; i++ {
			if crc&1 != 0 {
				crc = crc>>1 ^ 0xA001
			} else {
				crc >>= 1
			}
		}
	}
	return crc
}

var excepciones = map[byte]string{
	1: "función no soportada por el equipo", 2: "dirección de registro inválida", 3: "valor inválido",
	4: "falla del equipo", 5: "reconocido (en proceso)", 6: "equipo ocupado", 10: "ruta de pasarela no disponible",
	11: "el equipo detrás de la pasarela no respondió",
}

type errModbus struct{ codigo byte }

func (e errModbus) Error() string {
	if t, ok := excepciones[e.codigo]; ok {
		return fmt.Sprintf("excepción Modbus %d: %s", e.codigo, t)
	}
	return fmt.Sprintf("excepción Modbus %d", e.codigo)
}

// pdu arma la petición (sin dirección ni CRC).
func pduLeer(fn byte, dir, cant uint16) []byte {
	p := []byte{fn, 0, 0, 0, 0}
	binary.BigEndian.PutUint16(p[1:], dir)
	binary.BigEndian.PutUint16(p[3:], cant)
	return p
}

func pduEscribirBobina(dir uint16, on bool) []byte {
	p := []byte{5, 0, 0, 0, 0}
	binary.BigEndian.PutUint16(p[1:], dir)
	if on {
		p[3] = 0xFF
	}
	return p
}

func pduEscribirRegistro(dir, v uint16) []byte {
	p := []byte{6, 0, 0, 0, 0}
	binary.BigEndian.PutUint16(p[1:], dir)
	binary.BigEndian.PutUint16(p[3:], v)
	return p
}

func pduEscribirRegistros(dir uint16, vs []uint16) []byte {
	p := []byte{16, 0, 0, 0, 0, byte(len(vs) * 2)}
	binary.BigEndian.PutUint16(p[1:], dir)
	binary.BigEndian.PutUint16(p[3:], uint16(len(vs)))
	for _, v := range vs {
		p = append(p, byte(v>>8), byte(v))
	}
	return p
}

// largoRespuesta: bytes de la PDU de respuesta esperada (para saber cuándo terminó la trama RTU).
func largoRespuesta(req []byte) int {
	switch req[0] {
	case 1, 2:
		n := int(binary.BigEndian.Uint16(req[3:]))
		return 2 + (n+7)/8
	case 3, 4:
		return 2 + 2*int(binary.BigEndian.Uint16(req[3:]))
	default: // 5, 6, 16: eco de dirección y valor/cantidad
		return 5
	}
}

// verificarRespuesta revisa la PDU de respuesta y devuelve sus datos.
func verificarRespuesta(req, resp []byte) ([]byte, error) {
	if len(resp) < 2 {
		return nil, errors.New("respuesta Modbus incompleta")
	}
	if resp[0] == req[0]|0x80 {
		return nil, errModbus{resp[1]}
	}
	if resp[0] != req[0] {
		return nil, fmt.Errorf("respuesta Modbus de otra función (%d)", resp[0])
	}
	switch req[0] {
	case 1, 2, 3, 4:
		if int(resp[1]) != len(resp)-2 {
			return nil, errors.New("respuesta Modbus con largo inválido")
		}
		return resp[2:], nil
	}
	return resp[1:], nil
}

// ---------- transporte ----------

type modbusTransporte interface {
	pedir(unidad byte, pdu []byte, timeout time.Duration) ([]byte, error)
	Close() error
}

// RTU sobre un puerto serie (half-duplex RS485: una petición a la vez)
type rtu struct {
	mu     sync.Mutex
	puerto io.ReadWriteCloser
	baud   int
}

func (r *rtu) Close() error { return r.puerto.Close() }

func (r *rtu) pedir(unidad byte, pdu []byte, timeout time.Duration) ([]byte, error) {
	resp, err := r.transaccion(unidad, pdu, timeout)
	if err != nil {
		return nil, err
	}
	return verificarRespuesta(pdu, resp)
}

// transaccion manda la PDU y devuelve la PDU de respuesta tal cual (también si es una excepción):
// la usa la pasarela Modbus TCP → RTU, que la reenvía sin interpretarla.
func (r *rtu) transaccion(unidad byte, pdu []byte, timeout time.Duration) ([]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	trama := append([]byte{unidad}, pdu...)
	c := crc16(trama)
	trama = append(trama, byte(c), byte(c>>8))
	// silencio de 3,5 caracteres antes de transmitir
	time.Sleep(silencio(r.baud))
	vaciar(r.puerto)
	if _, err := r.puerto.Write(trama); err != nil {
		return nil, fmt.Errorf("no se pudo escribir en el puerto: %v", err)
	}
	esperado := 1 + largoRespuesta(pdu) + 2
	buf := make([]byte, 0, 260)
	tmp := make([]byte, 256)
	fin := time.Now().Add(timeout)
	dl, conPlazo := r.puerto.(interface{ SetReadDeadline(time.Time) error })
	if conPlazo {
		_ = dl.SetReadDeadline(fin)
		defer dl.SetReadDeadline(time.Time{})
	}
	for time.Now().Before(fin) {
		n, err := r.puerto.Read(tmp)
		if n > 0 {
			buf = append(buf, tmp[:n]...)
			// excepción: unidad + (fn|0x80) + código + CRC = 5 bytes
			if len(buf) >= 5 && buf[1]&0x80 != 0 {
				esperado = 5
			}
			if len(buf) >= esperado {
				break
			}
		}
		if err != nil {
			if esTimeout(err) || errors.Is(err, os.ErrDeadlineExceeded) {
				break
			}
			if err != io.EOF {
				return nil, fmt.Errorf("error leyendo el puerto: %v", err)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if len(buf) == 0 {
		return nil, fmt.Errorf("el equipo %d no respondió (revise unidad, velocidad, paridad y cableado A/B)", unidad)
	}
	if len(buf) < esperado {
		return nil, fmt.Errorf("respuesta incompleta del equipo %d (%d de %d bytes)", unidad, len(buf), esperado)
	}
	buf = buf[:esperado]
	if crc16(buf[:len(buf)-2]) != binary.LittleEndian.Uint16(buf[len(buf)-2:]) {
		return nil, errors.New("CRC inválido en la respuesta (ruido en la línea o velocidad equivocada)")
	}
	if buf[0] != unidad {
		return nil, fmt.Errorf("respondió otra unidad (%d)", buf[0])
	}
	return buf[1 : len(buf)-2], nil
}

func silencio(baud int) time.Duration {
	if baud <= 0 || baud > 19200 {
		return 2 * time.Millisecond // a más de 19200 baudios la norma fija 1,75 ms
	}
	return time.Duration(float64(time.Second) * 11 * 3.5 / float64(baud))
}

func esTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// vaciar descarta lo que haya quedado en el puerto (respuestas tardías).
func vaciar(p io.Reader) {
	if d, ok := p.(interface{ SetReadDeadline(time.Time) error }); ok {
		b := make([]byte, 256)
		for i := 0; i < 16; i++ {
			_ = d.SetReadDeadline(time.Now().Add(3 * time.Millisecond))
			if n, _ := p.Read(b); n == 0 {
				break
			}
		}
		_ = d.SetReadDeadline(time.Time{})
	}
}

// TCP (MBAP) hacia un equipo o pasarela de la LAN
type mbtcp struct {
	mu   sync.Mutex
	dir  string
	conn net.Conn
	tid  uint16
}

func (t *mbtcp) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.conn != nil {
		err := t.conn.Close()
		t.conn = nil
		return err
	}
	return nil
}

func (t *mbtcp) pedir(unidad byte, pdu []byte, timeout time.Duration) ([]byte, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for intento := 0; intento < 2; intento++ {
		if t.conn == nil {
			c, err := net.DialTimeout("tcp", t.dir, timeout)
			if err != nil {
				return nil, fmt.Errorf("no se pudo conectar a %s: %v", t.dir, err)
			}
			t.conn = c
		}
		t.tid++
		h := make([]byte, 7, 7+len(pdu))
		binary.BigEndian.PutUint16(h[0:], t.tid)
		binary.BigEndian.PutUint16(h[4:], uint16(len(pdu)+1))
		h[6] = unidad
		_ = t.conn.SetDeadline(time.Now().Add(timeout))
		if _, err := t.conn.Write(append(h, pdu...)); err != nil {
			t.conn.Close()
			t.conn = nil
			continue // la conexión se había cerrado: se reintenta una vez
		}
		cab := make([]byte, 7)
		if _, err := io.ReadFull(t.conn, cab); err != nil {
			t.conn.Close()
			t.conn = nil
			if intento == 0 && !esTimeout(err) {
				continue
			}
			return nil, fmt.Errorf("%s no respondió: %v", t.dir, err)
		}
		n := int(binary.BigEndian.Uint16(cab[4:]))
		if n < 2 || n > 260 {
			t.conn.Close()
			t.conn = nil
			return nil, errors.New("respuesta Modbus TCP inválida")
		}
		resp := make([]byte, n-1)
		if _, err := io.ReadFull(t.conn, resp); err != nil {
			t.conn.Close()
			t.conn = nil
			return nil, fmt.Errorf("%s cortó la respuesta: %v", t.dir, err)
		}
		if binary.BigEndian.Uint16(cab[0:]) != t.tid {
			t.conn.Close()
			t.conn = nil
			return nil, errors.New("respuesta Modbus TCP de otra transacción")
		}
		return verificarRespuesta(pdu, resp)
	}
	return nil, fmt.Errorf("no se pudo hablar con %s", t.dir)
}

// ---------- registros ----------

// registro que se lee de un equipo
type registroCfg struct {
	Clave   string  `json:"clave"`
	Funcion int     `json:"funcion"` // 1 bobina, 2 entrada discreta, 3 holding, 4 entrada
	Dir     int     `json:"dir"`
	Formato string  `json:"formato"` // u16 i16 u32 i32 f32 bit
	Orden   string  `json:"orden"`   // abcd (por defecto) | cdab (palabras invertidas)
	Escala  float64 `json:"escala"`
	Offset  float64 `json:"offset"`
}

func palabras(formato string) int {
	switch formato {
	case "u32", "i32", "f32":
		return 2
	case "bit":
		return 0
	}
	return 1
}

// decodificar convierte las palabras leídas en el valor del registro (con escala y offset).
func decodificar(r registroCfg, ws []uint16) (float64, error) {
	if len(ws) < palabras(r.Formato) {
		return 0, errors.New("faltan palabras")
	}
	var v float64
	switch r.Formato {
	case "u16":
		v = float64(ws[0])
	case "i16":
		v = float64(int16(ws[0]))
	case "u32", "i32", "f32":
		a, b := ws[0], ws[1]
		if r.Orden == "cdab" {
			a, b = b, a
		}
		u := uint32(a)<<16 | uint32(b)
		switch r.Formato {
		case "u32":
			v = float64(u)
		case "i32":
			v = float64(int32(u))
		default:
			f := math.Float32frombits(u)
			if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
				return 0, errors.New("valor no numérico")
			}
			v = float64(f)
		}
	default:
		return 0, fmt.Errorf("formato desconocido %q", r.Formato)
	}
	esc := r.Escala
	if esc == 0 {
		esc = 1
	}
	return redondear4(v*esc + r.Offset), nil
}

// codificar hace lo inverso para escribir: valor de ingeniería → palabras.
func codificar(r registroCfg, valor float64) ([]uint16, error) {
	esc := r.Escala
	if esc == 0 {
		esc = 1
	}
	crudo := (valor - r.Offset) / esc
	par := func(u uint32) []uint16 {
		a, b := uint16(u>>16), uint16(u)
		if r.Orden == "cdab" {
			a, b = b, a
		}
		return []uint16{a, b}
	}
	switch r.Formato {
	case "u16":
		n := math.Round(crudo)
		if n < 0 || n > 65535 {
			return nil, errors.New("fuera de rango para u16")
		}
		return []uint16{uint16(n)}, nil
	case "i16":
		n := math.Round(crudo)
		if n < -32768 || n > 32767 {
			return nil, errors.New("fuera de rango para i16")
		}
		return []uint16{uint16(int16(n))}, nil
	case "u32":
		n := math.Round(crudo)
		if n < 0 || n > math.MaxUint32 {
			return nil, errors.New("fuera de rango para u32")
		}
		return par(uint32(n)), nil
	case "i32":
		n := math.Round(crudo)
		if n < math.MinInt32 || n > math.MaxInt32 {
			return nil, errors.New("fuera de rango para i32")
		}
		return par(uint32(int32(n))), nil
	case "f32":
		return par(math.Float32bits(float32(crudo))), nil
	}
	return nil, fmt.Errorf("formato %q no se puede escribir", r.Formato)
}

func redondear4(v float64) float64 { return math.Round(v*10000) / 10000 }

// bloque agrupa registros contiguos de la misma función para leerlos en una sola petición.
type bloque struct {
	funcion int
	dir     int
	cant    int
	regs    []registroCfg
}

// agrupar arma las peticiones mínimas (máx. 120 palabras o 2000 bits, huecos de hasta 8).
func agrupar(regs []registroCfg) []bloque {
	porFn := map[int][]registroCfg{}
	for _, r := range regs {
		porFn[r.Funcion] = append(porFn[r.Funcion], r)
	}
	var out []bloque
	for _, fn := range []int{1, 2, 3, 4} {
		rs := porFn[fn]
		// orden por dirección (inserción: son pocos)
		for i := 1; i < len(rs); i++ {
			for j := i; j > 0 && rs[j].Dir < rs[j-1].Dir; j-- {
				rs[j], rs[j-1] = rs[j-1], rs[j]
			}
		}
		maxCant := 120
		if fn <= 2 {
			maxCant = 2000
		}
		for _, r := range rs {
			largo := palabras(r.Formato)
			if fn <= 2 || largo == 0 {
				largo = 1
			}
			if n := len(out); n > 0 && out[n-1].funcion == fn {
				b := &out[n-1]
				fin := r.Dir + largo
				if r.Dir <= b.dir+b.cant+8 && fin-b.dir <= maxCant {
					if fin > b.dir+b.cant {
						b.cant = fin - b.dir
					}
					b.regs = append(b.regs, r)
					continue
				}
			}
			out = append(out, bloque{funcion: fn, dir: r.Dir, cant: largo, regs: []registroCfg{r}})
		}
	}
	return out
}

// leerBloque hace la petición y devuelve el valor de cada registro (o su error).
func leerBloque(t modbusTransporte, unidad byte, b bloque, timeout time.Duration) (map[string]float64, error) {
	datos, err := t.pedir(unidad, pduLeer(byte(b.funcion), uint16(b.dir), uint16(b.cant)), timeout)
	if err != nil {
		return nil, err
	}
	out := map[string]float64{}
	if b.funcion <= 2 {
		for _, r := range b.regs {
			i := r.Dir - b.dir
			if i/8 >= len(datos) {
				continue
			}
			bit := 0.0
			if datos[i/8]&(1<<(uint(i)%8)) != 0 {
				bit = 1
			}
			out[r.Clave] = bit
		}
		return out, nil
	}
	ws := make([]uint16, len(datos)/2)
	for i := range ws {
		ws[i] = binary.BigEndian.Uint16(datos[2*i:])
	}
	for _, r := range b.regs {
		i := r.Dir - b.dir
		if i < 0 || i+palabras(r.Formato) > len(ws) {
			continue
		}
		if v, err := decodificar(r, ws[i:]); err == nil {
			out[r.Clave] = v
		}
	}
	return out, nil
}
