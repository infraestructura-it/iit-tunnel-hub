package main

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestBME280EjemploBosch(t *testing.T) {
	c := bmeCal{T1: 27504, T2: 26435, T3: -1000, P1: 36477, P2: -10685, P3: 3024, P4: 2855, P5: 140, P6: -7, P7: 15500, P8: -14600, P9: 6000}
	temp, fine := bmeTemp(519888, c)
	if temp != 25.08 {
		t.Fatalf("temperatura %v, se esperaba 25.08", temp)
	}
	if p := bmePresion(415148, fine, c); math.Abs(p-100653.27) > 2 {
		t.Fatalf("presión %v Pa, se esperaba ≈100653", p)
	}
	c.H1, c.H2, c.H3, c.H4, c.H5, c.H6 = 75, 362, 0, 313, 50, 30
	if h := bmeHumedad(26000, fine, c); h <= 0 || h >= 100 {
		t.Fatalf("humedad fuera de rango: %v", h)
	}
}

func TestCalibracionBME280DesdeRegistros(t *testing.T) {
	h := []byte{0x6A, 0x01, 0x00, 0x13, 0x29, 0x03, 0x1E}
	c := parseBmeCal(make([]byte, 26), h)
	if c.H2 != 362 || c.H4 != 313 || c.H5 != 50 || c.H6 != 30 {
		t.Fatalf("calibración de humedad: %+v", c)
	}
}

func TestCRCSensirion(t *testing.T) {
	if crc8Sensirion([]byte{0xBE, 0xEF}) != 0x92 { // ejemplo de la hoja de datos del SHT3x
		t.Fatal("CRC del SHT3x")
	}
}

func TestW1Slave(t *testing.T) {
	v, err := parseW1Slave("72 01 4b 46 7f ff 0e 10 57 : crc=57 YES\n72 01 4b 46 7f ff 0e 10 57 t=23125\n")
	if err != nil || v != 23.125 {
		t.Fatalf("%v %v", v, err)
	}
	if _, err := parseW1Slave("72 01 : crc=57 NO\n72 01 t=23125\n"); err == nil {
		t.Fatal("CRC inválido aceptado")
	}
	if _, err := parseW1Slave("50 05 : crc=1 YES\n50 05 t=85000\n"); err == nil {
		t.Fatal("85 °C de encendido aceptado")
	}
}

func TestDireccionI2C(t *testing.T) {
	if a, err := parseDirI2C("0x76"); err != nil || a != 0x76 {
		t.Fatal(a, err)
	}
	for _, mal := range []string{"0x00", "0x78", "hola", ""} {
		if _, err := parseDirI2C(mal); err == nil {
			t.Fatalf("aceptó %q", mal)
		}
	}
}

// ---------- controlador con el simulador ----------

type capturador struct {
	mu   sync.Mutex
	msgs []msg
}

func (c *capturador) send(m msg) { c.mu.Lock(); c.msgs = append(c.msgs, m); c.mu.Unlock() }
func (c *capturador) buscar(f func(msg) bool, espera time.Duration) (msg, bool) {
	fin := time.Now().Add(espera)
	for time.Now().Before(fin) {
		c.mu.Lock()
		for _, m := range c.msgs {
			if f(m) {
				c.mu.Unlock()
				return m, true
			}
		}
		c.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	return msg{}, false
}

func nuevoCtlPrueba(t *testing.T, dir string) *gpioCtl {
	t.Setenv("IIT_AGENTE_GPIO_TEST", "17>27,18>22")
	g := iniciarGPIO(dir)
	if g == nil {
		t.Fatal("sin controlador")
	}
	return g
}

var cfgPrueba = gpioConfig{
	Intervalo: 5,
	Pines: []pinCfg{
		{Pin: 17, Modo: "salida", Inicial: 0},
		{Pin: 27, Modo: "entrada", Pull: "abajo"},
		{Pin: 18, Modo: "salida"},
		{Pin: 22, Modo: "contador", Pull: "abajo"},
		{Pin: 5, Modo: "salida", Inicial: 1, ActivoBajo: true},
	},
	Sensores: []sensorCfg{
		{ID: "t1", Tipo: "ds18b20", Dir: "28-00000a1b2c3d"},
		{ID: "a", Tipo: "sht3x", Dir: "0x44"},
		{ID: "b", Tipo: "bme280", Dir: "0x76", Bus: 1},
		{ID: "l", Tipo: "bh1750", Dir: "0x23"},
		{ID: "x", Tipo: "sht3x", Dir: "0x45"},
	},
}

func TestControladorSalidaEntradaContador(t *testing.T) {
	g := nuevoCtlPrueba(t, t.TempDir())
	cap := &capturador{}
	g.conectar(cap.send)
	g.aplicarDelHub(cfgPrueba)

	if err := g.set(17, 1); err != nil {
		t.Fatal(err)
	}
	m, ok := cap.buscar(func(m msg) bool { return m.Type == "gpio_evento" && m.Pin != nil && *m.Pin == 27 && *m.Valor == 1 }, 2*time.Second)
	if !ok {
		t.Fatalf("la entrada 27 no avisó el cambio: %+v", m)
	}
	if err := g.set(27, 1); err == nil {
		t.Fatal("se pudo escribir en una entrada")
	}
	for i := 0; i < 5; i++ {
		if _, err := g.pulso(18, 20); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(100 * time.Millisecond)
	e := g.estado()
	if e.Pines["22"].N != 5 {
		t.Fatalf("contador: %+v", e.Pines["22"])
	}
	if e.Pines["17"].V != 1 || e.Pines["5"].V != 1 {
		t.Fatalf("salidas: %+v", e.Pines)
	}
	// salida activa en bajo: valor lógico 1 = nivel físico 0
	if g.chip.(*simChip).nivel[5] != 0 {
		t.Fatal("activo en bajo no invierte el nivel físico")
	}
}

func TestSensoresSimulados(t *testing.T) {
	g := nuevoCtlPrueba(t, t.TempDir())
	esperado := map[string]map[string]float64{
		"t1": {"temperatura": 21.4},
		"a":  {"temperatura": 23.5, "humedad": 45},
		"l":  {"luz": 500},
	}
	for _, s := range cfgPrueba.Sensores {
		v, err := g.leerSensor(s)
		if s.ID == "x" {
			if err == nil {
				t.Fatal("un sensor ausente debe dar error")
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", s.ID, err)
		}
		if s.ID == "b" {
			if v["temperatura"] != 25.1 || math.Abs(v["presion"]-1006.5) > 0.2 || v["humedad"] <= 0 {
				t.Fatalf("BME280: %v", v)
			}
			continue
		}
		for k, want := range esperado[s.ID] {
			if math.Abs(v[k]-want) > 0.11 {
				t.Fatalf("%s.%s = %v, se esperaba %v", s.ID, k, v[k], want)
			}
		}
	}
	esc := g.escanear()
	raw, _ := json.Marshal(esc)
	if string(raw) != `{"i2c":{"1":[35,68,118]},"w1":["28-00000a1b2c3d"]}` {
		t.Fatalf("escaneo: %s", raw)
	}
}

func TestPersistenciaYReinicio(t *testing.T) {
	dir := t.TempDir()
	g := nuevoCtlPrueba(t, dir)
	g.aplicarDelHub(cfgPrueba)
	_ = g.set(17, 1)
	_ = g.set(5, 0)
	g.guardar()
	for _, p := range g.pinesOrdenados() {
		g.lineas[p].l.Cerrar()
	}

	// mismo arranque del equipo (solo se reinició el agente): recupera los valores
	g2 := nuevoCtlPrueba(t, dir)
	if e := g2.estado(); e.Pines["17"].V != 1 || e.Pines["5"].V != 0 {
		t.Fatalf("no recuperó los valores: %+v", e.Pines)
	}
	for _, p := range g2.pinesOrdenados() {
		g2.lineas[p].l.Cerrar()
	}

	// el equipo se reinició (otro boot_id): estado inicial
	path := filepath.Join(dir, "gpio-estado.json")
	raw, _ := os.ReadFile(path)
	var c cacheGPIO
	_ = json.Unmarshal(raw, &c)
	c.Boot = "otro-arranque"
	raw, _ = json.Marshal(c)
	_ = os.WriteFile(path, raw, 0o600)
	g3 := nuevoCtlPrueba(t, dir)
	if e := g3.estado(); e.Pines["17"].V != 0 || e.Pines["5"].V != 1 {
		t.Fatalf("no aplicó el estado inicial tras reiniciar: %+v", e.Pines)
	}
	if fi, _ := os.Stat(path); fi.Mode().Perm() != 0o600 {
		t.Fatalf("permisos del archivo local: %v", fi.Mode().Perm())
	}
}

func TestReconfigurarNoTocaSalidasIguales(t *testing.T) {
	g := nuevoCtlPrueba(t, t.TempDir())
	g.aplicarDelHub(cfgPrueba)
	_ = g.set(17, 1)
	c2 := cfgPrueba
	c2.Pines = append([]pinCfg(nil), cfgPrueba.Pines...)
	c2.Pines[0].Inicial = 0
	c2.Pines = append(c2.Pines[:2], c2.Pines[3:]...) // se quita la salida 18
	g.aplicarDelHub(c2)
	e := g.estado()
	if e.Pines["17"].V != 1 {
		t.Fatal("reconfigurar reinició una salida que no cambió")
	}
	if _, ok := e.Pines["18"]; ok {
		t.Fatal("el pin quitado sigue abierto")
	}
	// cambiar el modo sí reabre la línea
	c2.Pines[0].Modo = "entrada"
	g.aplicarDelHub(c2)
	if err := g.set(17, 0); err == nil {
		t.Fatal("el pin pasó a entrada y aún se puede escribir")
	}
}

func TestMensajesDelHub(t *testing.T) {
	g := nuevoCtlPrueba(t, t.TempDir())
	cap := &capturador{}
	raw, _ := json.Marshal(cfgPrueba)
	g.manejarMensaje(msg{Type: "gpio_config", Gpio: raw}, cap.send)
	p, v := 17, 1
	g.manejarMensaje(msg{Type: "gpio_set", ID: "a1", Pin: &p, Valor: &v}, cap.send)
	if m, ok := cap.buscar(func(m msg) bool { return m.ID == "a1" }, time.Second); !ok || m.Type != "gpio_ok" || *m.Valor != 1 {
		t.Fatalf("respuesta a gpio_set: %+v", m)
	}
	p2 := 27
	g.manejarMensaje(msg{Type: "gpio_set", ID: "a2", Pin: &p2, Valor: &v}, cap.send)
	if m, _ := cap.buscar(func(m msg) bool { return m.ID == "a2" }, time.Second); m.Type != "gpio_error" {
		t.Fatalf("escribir una entrada debe fallar: %+v", m)
	}
	g.manejarMensaje(msg{Type: "gpio_pulso", ID: "a3", Pin: &p, Ms: 5}, cap.send)
	if m, _ := cap.buscar(func(m msg) bool { return m.ID == "a3" }, time.Second); m.Type != "gpio_error" {
		t.Fatal("pulso de 5 ms aceptado")
	}
	g.manejarMensaje(msg{Type: "gpio_escanear", ID: "a4"}, cap.send)
	if m, ok := cap.buscar(func(m msg) bool { return m.ID == "a4" }, 2*time.Second); !ok || m.Type != "gpio_escaneo" {
		t.Fatalf("escaneo: %+v", m)
	}
	if g.manejarMensaje(msg{Type: "offer"}, cap.send) {
		t.Fatal("tomó un mensaje que no es de GPIO")
	}
}
