package main

// Pasarela Modbus TCP → RTU (v1.8): la Raspberry publica un servidor Modbus TCP que reenvía cada
// petición al bus RS485 (para un SCADA o software de la sede). Comparte el puerto serie con el sondeo
// (una transacción a la vez). Por defecto solo en 127.0.0.1 y en solo lectura; acceso "red" exige
// una lista de IP permitidas. Máx. 4 conexiones, 5 min sin actividad ⇒ se cierra.

import (
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type pasarelaCfg struct {
	Activo      bool     `json:"activo"`
	Puerto      int      `json:"puerto"`
	Acceso      string   `json:"acceso"` // equipo | red
	Permitidas  []string `json:"permitidas"`
	SoloLectura bool     `json:"soloLectura"`
}

type pasarela struct {
	bus        *busRT
	cfg        pasarelaCfg
	firma      string
	ln         net.Listener
	redes      []*net.IPNet
	conexiones int32
	peticiones int64
	rechazadas int64
	err        string
	mu         sync.Mutex
	conns      map[net.Conn]bool
}

func (c pasarelaCfg) firma() string {
	return strings.Join([]string{strconv.FormatBool(c.Activo), strconv.Itoa(c.Puerto), c.Acceso, strings.Join(c.Permitidas, ","), strconv.FormatBool(c.SoloLectura)}, "|")
}

func redesPermitidas(lista []string) ([]*net.IPNet, error) {
	var out []*net.IPNet
	for _, s := range lista {
		if !strings.Contains(s, "/") {
			if strings.Contains(s, ":") {
				s += "/128"
			} else {
				s += "/32"
			}
		}
		_, n, err := net.ParseCIDR(s)
		if err != nil {
			return nil, errors.New("IP permitida inválida: " + s)
		}
		out = append(out, n)
	}
	return out, nil
}

func iniciarPasarela(b *busRT, c pasarelaCfg) *pasarela {
	g := &pasarela{bus: b, cfg: c, firma: c.firma(), conns: map[net.Conn]bool{}}
	if c.Puerto < 1024 || c.Puerto > 65535 {
		g.err = "puerto inválido"
		return g
	}
	ip := "127.0.0.1"
	if c.Acceso == "red" {
		redes, err := redesPermitidas(c.Permitidas)
		if err != nil || len(redes) == 0 {
			g.err = "el acceso desde la red exige una lista de IP permitidas"
			return g
		}
		g.redes = redes
		ip = "0.0.0.0"
	}
	ln, err := net.Listen("tcp4", net.JoinHostPort(ip, strconv.Itoa(c.Puerto)))
	if err != nil {
		g.err = "no se pudo abrir el puerto: " + err.Error()
		return g
	}
	g.ln = ln
	log.Printf("Protocolos: pasarela Modbus TCP %s → %s", ln.Addr(), b.cfg.Puerto)
	go g.aceptar()
	return g
}

func (g *pasarela) cerrar() {
	if g.ln != nil {
		g.ln.Close()
	}
	g.mu.Lock()
	for c := range g.conns {
		c.Close()
	}
	g.mu.Unlock()
}

func (g *pasarela) permitida(a net.Addr) bool {
	ta, ok := a.(*net.TCPAddr)
	if !ok {
		return false
	}
	if g.cfg.Acceso != "red" {
		return ta.IP.IsLoopback()
	}
	for _, n := range g.redes {
		if n.Contains(ta.IP) {
			return true
		}
	}
	return false
}

func (g *pasarela) aceptar() {
	for {
		c, err := g.ln.Accept()
		if err != nil {
			return
		}
		if !g.permitida(c.RemoteAddr()) || atomic.LoadInt32(&g.conexiones) >= 4 {
			atomic.AddInt64(&g.rechazadas, 1)
			c.Close()
			continue
		}
		atomic.AddInt32(&g.conexiones, 1)
		g.mu.Lock()
		g.conns[c] = true
		g.mu.Unlock()
		go g.atender(c)
	}
}

// excepción Modbus: 01 función no permitida · 0A ruta no disponible · 0B el equipo no respondió
func excepcion(fn, codigo byte) []byte { return []byte{fn | 0x80, codigo} }

func pduValida(p []byte) bool {
	if len(p) < 5 {
		return false
	}
	switch p[0] {
	case 1, 2, 3, 4, 5, 6:
		return len(p) == 5
	case 15, 16:
		return len(p) >= 6 && int(p[5]) == len(p)-6 && p[5] > 0
	}
	return false
}

func (g *pasarela) atender(c net.Conn) {
	defer func() {
		c.Close()
		atomic.AddInt32(&g.conexiones, -1)
		g.mu.Lock()
		delete(g.conns, c)
		g.mu.Unlock()
	}()
	cab := make([]byte, 7)
	for {
		c.SetReadDeadline(time.Now().Add(5 * time.Minute))
		if _, err := io.ReadFull(c, cab); err != nil {
			return
		}
		n := int(binary.BigEndian.Uint16(cab[4:]))
		if binary.BigEndian.Uint16(cab[2:]) != 0 || n < 2 || n > 254 {
			return
		}
		pdu := make([]byte, n-1)
		if _, err := io.ReadFull(c, pdu); err != nil {
			return
		}
		unidad := cab[6]
		atomic.AddInt64(&g.peticiones, 1)
		resp := g.reenviar(unidad, pdu)
		out := make([]byte, 7, 7+len(resp))
		copy(out, cab[:4])
		binary.BigEndian.PutUint16(out[4:], uint16(len(resp)+1))
		out[6] = unidad
		c.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err := c.Write(append(out, resp...)); err != nil {
			return
		}
	}
}

func (g *pasarela) reenviar(unidad byte, pdu []byte) []byte {
	fn := pdu[0]
	escritura := fn == 5 || fn == 6 || fn == 15 || fn == 16
	if !pduValida(pdu) || (escritura && g.cfg.SoloLectura) {
		atomic.AddInt64(&g.rechazadas, 1)
		return excepcion(fn, 0x01)
	}
	if unidad == 0 || unidad > 247 { // sin difusión por la pasarela
		return excepcion(fn, 0x0A)
	}
	t, err := g.bus.transporte()
	if err != nil {
		return excepcion(fn, 0x0A)
	}
	r, ok := t.(*rtu)
	if !ok {
		return excepcion(fn, 0x0A)
	}
	resp, err := r.transaccion(unidad, pdu, time.Second)
	if err != nil {
		return excepcion(fn, 0x0B)
	}
	return resp
}

func (g *pasarela) estado() map[string]any {
	return map[string]any{
		"activo": g.ln != nil, "puerto": g.cfg.Puerto, "error": g.err,
		"conexiones": atomic.LoadInt32(&g.conexiones), "peticiones": atomic.LoadInt64(&g.peticiones), "rechazadas": atomic.LoadInt64(&g.rechazadas),
	}
}
