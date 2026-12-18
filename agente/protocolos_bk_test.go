//go:build linux

package main

// Pruebas de v1.8: códecs BACnet y KNX (DPT, direcciones, cEMI), la pasarela Modbus TCP → RTU con el bus
// simulado, y BACnet/KNX de punta a punta contra test/sim-bacnet-knx.py (si hay python3).

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestKNXDirecciones(t *testing.T) {
	for _, c := range []struct {
		s string
		v uint16
	}{{"1/2/3", 0x0A03}, {"31/7/255", 0xFFFF}, {"0/0/1", 1}, {"1/515", 0x0A03}} {
		v, err := knxGA(c.s)
		if err != nil || v != c.v {
			t.Errorf("%s → %04x %v", c.s, v, err)
		}
	}
	for _, s := range []string{"32/0/0", "1/8/0", "a/b/c", "1/2/256", ""} {
		if _, err := knxGA(s); err == nil {
			t.Errorf("%q debió fallar", s)
		}
	}
	if knxGATexto(0x0A03) != "1/2/3" || knxIATexto(0x11FA) != "1.1.250" {
		t.Error("texto de direcciones")
	}
}

func TestKNXDPT(t *testing.T) {
	// DPT 9: 21,5 °C = 0x0C33 · −30 = 0x8A24 (ejemplos conocidos)
	if raw, _ := knxF16Codificar(21.5); raw != 0x0C33 {
		t.Errorf("21,5 → %04x", raw)
	}
	if v := knxF16(0x0C33); v != 21.5 {
		t.Errorf("0x0C33 → %v", v)
	}
	for _, v := range []float64{-30, 0, 0.01, 1500.5, -273, 670760} {
		raw, err := knxF16Codificar(v)
		if err != nil {
			t.Fatal(err)
		}
		if got := knxF16(raw); math.Abs(got-v) > math.Max(0.02, math.Abs(v)*0.002) {
			t.Errorf("DPT 9 %v → %04x → %v", v, raw, got)
		}
	}
	casos := []struct {
		dpt string
		v   float64
	}{{"1.001", 1}, {"5.001", 100}, {"5.001", 0}, {"5.010", 200}, {"6.010", -5}, {"7.001", 60000}, {"8.001", -1200}, {"9.001", 21.5}, {"12.001", 4000000000}, {"13.010", -70000}, {"14.056", 1234.5}, {"17.001", 12}, {"20.102", 3}}
	for _, c := range casos {
		corto, peq, datos, err := knxCodificar(c.dpt, c.v)
		if err != nil {
			t.Fatalf("%s %v: %v", c.dpt, c.v, err)
		}
		v, err := knxDecodificar(c.dpt, corto, peq, datos)
		if err != nil || v != c.v {
			t.Errorf("%s: %v → %v (%v)", c.dpt, c.v, v, err)
		}
	}
	if v, _ := knxDecodificar("5.001", false, 0, []byte{128}); v != 50.2 {
		t.Errorf("5.001 128 → %v", v)
	}
	for _, c := range []struct {
		dpt string
		v   float64
	}{{"1.001", 2}, {"5.001", 101}, {"7.001", -1}, {"8.001", 1.5}, {"99.001", 1}} {
		if _, _, _, err := knxCodificar(c.dpt, c.v); err == nil {
			t.Errorf("%s %v debió fallar", c.dpt, c.v)
		}
	}
}

func TestKNXcEMI(t *testing.T) {
	// escritura de 21,5 °C en 3/1/1 desde 1.1.20
	b := []byte{0x29, 0, 0xBC, 0xE0, 0x11, 0x14, 0x19, 0x01, 3, 0x00, 0x80, 0x0C, 0x33}
	tg, ok := knxParseCEMI(b)
	if !ok || tg.APCI != 2 || tg.Corto || knxGATexto(tg.Dst) != "3/1/1" || knxIATexto(tg.Src) != "1.1.20" || tg.hex() != "0C33" {
		t.Fatalf("%+v", tg)
	}
	// lectura corta y escritura de 1 bit
	c := knxCEMI(0x0901, 2, true, 1, nil)
	tg, ok = knxParseCEMI(c)
	if !ok || tg.APCI != 2 || !tg.Corto || tg.Pequeno != 1 || tg.Dst != 0x0901 {
		t.Fatalf("%x %+v", c, tg)
	}
	c = knxCEMI(0x0901, 0, true, 0, nil)
	if tg, _ = knxParseCEMI(c); tg.APCI != 0 || tg.tipo() != "leer" {
		t.Fatalf("%+v", tg)
	}
}

func TestBACnetCodificacion(t *testing.T) {
	// ReadProperty de ai:1 Present_Value: 0C 00 00 00 01 19 55
	d := bacPeticionProp(0, 1, 85, -1)
	if strings.ToUpper(string(hexStr(d))) != "0C000000011955" {
		t.Errorf("ReadProperty = %x", d)
	}
	v, _ := bacValorDe(2, 23.5)
	l := &bacLector{b: v}
	x, err := l.valorApp()
	if err != nil || x.Tag != 4 || x.Num != 23.5 {
		t.Errorf("REAL %+v %v", x, err)
	}
	if _, err := bacValorDe(5, 2); err == nil {
		t.Error("binario 2 debió fallar")
	}
	// texto, booleano, entero con signo, objid
	raw := append(bacTag(7, false, []byte("\x00Sala")), 0x11)
	raw = append(raw, bacTag(3, false, []byte{0xFF, 0x38})...)
	raw = append(raw, bacTag(12, false, []byte{0x00, 0x80, 0x00, 0x05})...)
	l = &bacLector{b: raw}
	a, _ := l.valorApp()
	b, _ := l.valorApp()
	c, _ := l.valorApp()
	dd, _ := l.valorApp()
	if a.Texto != "Sala" || b.Num != 1 || c.Num != -200 || dd.ObjTipo != 2 || dd.ObjInst != 5 {
		t.Errorf("%+v %+v %+v %+v", a, b, c, dd)
	}
}

func hexStr(b []byte) []byte {
	const h = "0123456789abcdef"
	out := make([]byte, 0, len(b)*2)
	for _, x := range b {
		out = append(out, h[x>>4], h[x&15])
	}
	return out
}

// ---------- pasarela Modbus TCP → RTU ----------

func pedirTCP(t *testing.T, c net.Conn, unidad byte, pdu []byte) []byte {
	t.Helper()
	h := []byte{0, 7, 0, 0, 0, byte(len(pdu) + 1), unidad}
	c.SetDeadline(time.Now().Add(4 * time.Second))
	if _, err := c.Write(append(h, pdu...)); err != nil {
		t.Fatal(err)
	}
	cab := make([]byte, 7)
	if _, err := io.ReadFull(c, cab); err != nil {
		t.Fatal(err)
	}
	r := make([]byte, int(binary.BigEndian.Uint16(cab[4:]))-1)
	io.ReadFull(c, r)
	if cab[1] != 7 || cab[6] != unidad {
		t.Fatalf("cabecera %x", cab)
	}
	return r
}

func TestPasarelaModbus(t *testing.T) {
	os.Setenv("IIT_AGENTE_SERIE_TEST", "1")
	ruta := busSimulado(t, nuevoEsclavo(1))
	ln, _ := net.Listen("tcp4", "127.0.0.1:0")
	puerto := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	p := &protoCtl{buses: map[string]*busRT{}, tcp: map[string]*mbtcp{}, terms: map[string]*terminal{}, errores: map[string]string{}}
	col := &colector{}
	p.conectar(col.send)
	gw := &pasarelaCfg{Activo: true, Puerto: puerto, Acceso: "equipo", SoloLectura: true}
	cfg := protoCfg{Buses: []busCfg{{ID: "rs485", Puerto: ruta, Baudios: 9600, Paridad: "N", Datos: 8, Parada: 1, Pasarela: gw}}}
	p.aplicar(cfg)
	defer p.aplicar(protoCfg{})
	c, err := net.Dial("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(puerto)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	r := pedirTCP(t, c, 1, pduLeer(4, 0, 2)) // voltaje f32
	if len(r) != 6 || r[0] != 4 || r[1] != 4 {
		t.Fatalf("lectura %x", r)
	}
	if r := pedirTCP(t, c, 1, pduEscribirRegistro(10, 1)); r[0] != 0x86 || r[1] != 1 {
		t.Errorf("solo lectura: %x", r)
	}
	if r := pedirTCP(t, c, 9, pduLeer(3, 0, 1)); r[0] != 0x83 || r[1] != 0x0B {
		t.Errorf("unidad ausente: %x", r)
	}
	// misma configuración ⇒ la conexión sigue viva; con escritura habilitada ⇒ se reinicia
	p.aplicar(cfg)
	if r := pedirTCP(t, c, 1, pduLeer(3, 10, 1)); r[0] != 3 || r[3] != 0x2C {
		t.Errorf("tras re-aplicar: %x", r)
	}
	gw2 := *gw
	gw2.SoloLectura = false
	cfg.Buses[0].Pasarela = &gw2
	p.aplicar(cfg)
	time.Sleep(100 * time.Millisecond)
	c2, err := net.Dial("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(puerto)))
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close()
	if r := pedirTCP(t, c2, 1, pduEscribirRegistro(10, 77)); r[0] != 6 {
		t.Errorf("escritura: %x", r)
	}
	if r := pedirTCP(t, c2, 1, pduLeer(3, 10, 1)); r[2] != 0 || r[3] != 77 {
		t.Errorf("tras escribir: %x", r)
	}
	st := p.estado()["pasarelas"].(map[string]any)["rs485"].(map[string]any)
	if st["activo"] != true || st["peticiones"].(int64) < 2 {
		t.Errorf("estado %v", st)
	}
	// acceso red sin lista de IP permitidas ⇒ no abre
	g := iniciarPasarela(p.buses["rs485"], pasarelaCfg{Activo: true, Puerto: puerto + 1, Acceso: "red"})
	if g.ln != nil || !strings.Contains(g.err, "IP permitidas") {
		t.Errorf("red sin lista: %q", g.err)
	}
}

// ---------- BACnet y KNX contra el simulador ----------

func simuladorBK(t *testing.T) (int, int) {
	t.Helper()
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("sin python3")
	}
	libre := func() int {
		c, _ := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		defer c.Close()
		return c.LocalAddr().(*net.UDPAddr).Port
	}
	pb, pk := libre(), libre()
	cmd := exec.Command(py, filepath.Join("..", "test", "sim-bacnet-knx.py"), strconv.Itoa(pb), strconv.Itoa(pk))
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	if err := cmd.Start(); err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	time.Sleep(400 * time.Millisecond)
	return pb, pk
}

func pedirCtl(t *testing.T, p *protoCtl, c *colector, tipo string, v any) msg {
	t.Helper()
	raw, _ := json.Marshal(v)
	id := strconv.FormatInt(time.Now().UnixNano(), 36)
	p.manejarMensaje(msg{Type: tipo, ID: id, Proto: raw})
	return c.esperar(t, func(m msg) bool { return m.ID == id })
}

func TestBACnetYKNX(t *testing.T) {
	pb, pk := simuladorBK(t)
	os.Setenv("IIT_AGENTE_BACNET_PUERTO", "0")
	p := &protoCtl{buses: map[string]*busRT{}, tcp: map[string]*mbtcp{}, terms: map[string]*terminal{}, errores: map[string]string{}}
	c := &colector{}
	p.conectar(c.send)
	defer func() {
		p.aplicar(protoCfg{})
		if p.bac != nil {
			p.bac.Close()
		}
	}()

	// descubrir y listar objetos
	m := pedirCtl(t, p, c, "proto_bacnet_descubrir", map[string]any{"destino": "127.0.0.1", "puerto": pb, "segundos": 1})
	if m.Type != "proto_ok" || !strings.Contains(string(m.Proto), `"instancia":1201`) || !strings.Contains(string(m.Proto), "Controlador UMA") {
		t.Fatalf("descubrir: %s %s %s", m.Type, m.Proto, m.Message)
	}
	m = pedirCtl(t, p, c, "proto_bacnet_objetos", map[string]any{"host": "127.0.0.1", "puerto": pb, "instancia": 1201})
	var objs struct {
		Total   int
		Objetos []map[string]any
	}
	json.Unmarshal(m.Proto, &objs)
	if m.Type != "proto_ok" || objs.Total != 6 || len(objs.Objetos) != 6 || objs.Objetos[0]["nombre"] != "Temperatura retorno" || objs.Objetos[0]["unidadBacnet"] != float64(62) || objs.Objetos[2]["valor"] != float64(23) {
		t.Fatalf("objetos: %s %s", m.Proto, m.Message)
	}
	if m := pedirCtl(t, p, c, "proto_bacnet_descubrir", map[string]any{"destino": "8.8.8.8", "puerto": pb}); m.Type != "proto_error" || !strings.Contains(m.Message, "red local") {
		t.Errorf("destino público: %s %s", m.Type, m.Message)
	}

	cfg := protoCfg{
		Bacnet: []bacEquipoCfg{{ID: "uma", Host: "127.0.0.1", Puerto: pb, Instancia: 1201, Intervalo: 300, COV: true, Objetos: []bacObjCfg{
			{Clave: "temp", Tipo: "ai", Instancia: 1}, {Clave: "consigna", Tipo: "av", Instancia: 1}, {Clave: "vent", Tipo: "bv", Instancia: 1}, {Clave: "modo", Tipo: "msv", Instancia: 1}, {Clave: "nada", Tipo: "ai", Instancia: 99}}}},
		KNX: &knxCfg{Host: "127.0.0.1", Puerto: pk, Direcciones: []knxDirCfg{
			{Ga: "1/1/1", Clave: "luz", Dpt: "1.001", Escribible: true}, {Ga: "1/1/2", Clave: "luz_estado", Dpt: "1.001", Telemetria: true},
			{Ga: "1/2/1", Clave: "dimmer", Dpt: "5.001", Escribible: true, Telemetria: true}, {Ga: "3/1/1", Clave: "temp_sala", Dpt: "9.001", Telemetria: true}}},
	}
	raw, _ := json.Marshal(cfg)
	p.manejarMensaje(msg{Type: "proto_config", Proto: raw})

	m = c.esperar(t, func(m msg) bool { tp, id, d, _ := lect(m); return tp == "bacnet" && id == "uma" && len(d) == 4 })
	_, _, d, e := lect(m)
	if d["consigna"] != 23 || d["vent"] != 0 || d["modo"] != 2 || d["temp"] < 22.5 || !strings.Contains(e, "el objeto no existe") {
		t.Errorf("lectura BACnet %v %q", d, e)
	}
	// COV: la temperatura cambia sola cada 2 s y llega sin esperar el intervalo (300 s)
	t0 := d["temp"]
	c.esperar(t, func(m msg) bool {
		tp, _, d, _ := lect(m)
		return tp == "bacnet" && strings.Contains(string(m.Proto), `"cov":true`) && d["temp"] > t0
	})
	// escribir con prioridad, liberar y límites
	if m := pedirCtl(t, p, c, "proto_bacnet_escribir", map[string]any{"equipo": "uma", "clave": "consigna", "valor": 21.5, "prioridad": 8}); m.Type != "proto_ok" {
		t.Fatalf("escribir: %s", m.Message)
	}
	c.esperar(t, func(m msg) bool { tp, _, d, _ := lect(m); return tp == "bacnet" && d["consigna"] == 21.5 })
	if m := pedirCtl(t, p, c, "proto_bacnet_escribir", map[string]any{"equipo": "uma", "clave": "consigna", "valor": nil, "prioridad": 8}); m.Type != "proto_ok" {
		t.Fatalf("liberar: %s", m.Message)
	}
	c.esperar(t, func(m msg) bool { tp, _, d, _ := lect(m); return tp == "bacnet" && d["consigna"] == 23 })
	if m := pedirCtl(t, p, c, "proto_bacnet_escribir", map[string]any{"equipo": "uma", "clave": "consigna", "valor": 20, "prioridad": 1}); m.Type != "proto_error" {
		t.Error("prioridad 1 debió fallar")
	}
	if m := pedirCtl(t, p, c, "proto_bacnet_escribir", map[string]any{"equipo": "uma", "clave": "temp", "valor": 20, "prioridad": 8}); m.Type != "proto_error" {
		t.Error("escribir una entrada debió fallar")
	}
	if m := pedirCtl(t, p, c, "proto_bacnet_escribir", map[string]any{"equipo": "uma", "clave": "vent", "valor": 1, "prioridad": 12}); m.Type != "proto_ok" {
		t.Errorf("ventilador: %s", m.Message)
	}

	// KNX: túnel, telegramas del bus, escribir, leer
	c.esperar(t, func(m msg) bool {
		return m.Type == "proto_lecturas" && strings.Contains(string(m.Proto), `"tipo":"knx"`) && strings.Contains(string(m.Proto), `"ia":"1.1.250"`)
	})
	c.esperar(t, func(m msg) bool { tp, _, d, _ := lect(m); return tp == "knx" && d["temp_sala"] > 21.5 })
	if m := pedirCtl(t, p, c, "proto_knx_escribir", map[string]any{"ga": "1/1/1", "valor": 1}); m.Type != "proto_ok" {
		t.Fatalf("knx escribir: %s", m.Message)
	}
	c.esperar(t, func(m msg) bool { tp, _, d, _ := lect(m); v, ok := d["luz_estado"]; return tp == "knx" && ok && v == 1 })
	if m := pedirCtl(t, p, c, "proto_knx_escribir", map[string]any{"ga": "1/2/1", "valor": 40}); m.Type != "proto_ok" {
		t.Fatalf("dimmer: %s", m.Message)
	}
	m = pedirCtl(t, p, c, "proto_knx_leer", map[string]any{"ga": "1/2/1"})
	if m.Type != "proto_ok" || !strings.Contains(string(m.Proto), `"valor":40`) {
		t.Errorf("leer dimmer: %s %s", m.Proto, m.Message)
	}
	if m := pedirCtl(t, p, c, "proto_knx_escribir", map[string]any{"ga": "1/1/2", "valor": 1}); m.Type != "proto_error" {
		t.Error("dirección no escribible debió fallar")
	}
	if m := pedirCtl(t, p, c, "proto_knx_escribir", map[string]any{"ga": "1/2/1", "valor": 140}); m.Type != "proto_error" {
		t.Error("5.001 fuera de rango debió fallar")
	}
	// monitor de bus
	p.manejarMensaje(msg{Type: "proto_knx_monitor", Proto: json.RawMessage(`{"activo":true}`)})
	m = c.esperar(t, func(m msg) bool {
		return m.Type == "proto_knx_tg" && strings.Contains(string(m.Proto), `"dst":"3/1/1"`)
	})
	if !strings.Contains(string(m.Proto), `"src":"1.1.20"`) || !strings.Contains(string(m.Proto), `"tipo":"escribir"`) {
		t.Errorf("telegrama %s", m.Proto)
	}
	if st := p.estado(); st["knx"].(map[string]any)["conectado"] != true {
		t.Errorf("estado %v", st)
	}
}
