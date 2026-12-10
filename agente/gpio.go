package main

// Control de GPIO (v1.3): salidas (relés, interruptores), entradas digitales, contadores de pulsos y
// sensores 1-Wire / I2C en la Raspberry. El hub manda la configuración ("gpio_config") y las órdenes
// ("gpio_set", "gpio_pulso", "gpio_escanear"); el agente aplica, informa el estado ("gpio_estado") y
// avisa al instante los cambios de las entradas ("gpio_evento").
//
// Las salidas conservan su valor aunque se corte la conexión con el hub. La configuración y los últimos
// valores quedan en un archivo local (gpio-estado.json, junto a agente.json): al arrancar el agente sin
// hub se vuelven a aplicar; si el equipo se reinició (otro boot_id) cada salida toma su "estado inicial",
// y si solo se reinició el agente, recupera el valor que tenía.
//
// Backends: Linux usa el chip GPIO del kernel (/dev/gpiochip*, ioctl v2), /dev/i2c-* y
// /sys/bus/w1/devices; con IIT_AGENTE_GPIO_TEST hay un simulador para las pruebas (gpio_sim.go).

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------- configuración que manda el hub ----------

type pinCfg struct {
	Pin        int    `json:"pin"`
	Modo       string `json:"modo"` // salida | entrada | contador | desactivado
	Pull       string `json:"pull"` // arriba | abajo | ninguno
	ActivoBajo bool   `json:"activoBajo"`
	Inicial    int    `json:"inicial"` // salidas: valor al arrancar el equipo
	Rebote     int    `json:"rebote"`  // ms (entradas y contadores)
	// Presentación (v1.4, para el panel local): no cambian la línea
	Nombre    string  `json:"nombre,omitempty"`
	Tipo      string  `json:"tipo,omitempty"` // interruptor | pulsador · contacto | puerta | …
	PulsoMs   int     `json:"pulsoMs,omitempty"`
	Confirmar bool    `json:"confirmar,omitempty"`
	TextoOn   string  `json:"textoOn,omitempty"`
	TextoOff  string  `json:"textoOff,omitempty"`
	Factor    float64 `json:"factor,omitempty"`
	Unidad    string  `json:"unidad,omitempty"`
	Base      uint64  `json:"base,omitempty"` // contadores: "puesto en cero" desde el hub
}

type sensorCfg struct {
	ID     string `json:"id"`
	Tipo   string `json:"tipo"` // ds18b20 | sht3x | bme280 | bh1750
	Dir    string `json:"dir"`  // id 1-Wire (28-…) o dirección I2C (0x44)
	Bus    int    `json:"bus"`  // bus I2C (1 en la Raspberry)
	Nombre string `json:"nombre,omitempty"`
}

type gpioConfig struct {
	Pines     []pinCfg    `json:"pines"`
	Sensores  []sensorCfg `json:"sensores"`
	Intervalo int         `json:"intervalo"`        // segundos entre informes de estado
	Equipo    string      `json:"equipo,omitempty"` // nombre del equipo en el hub (panel local)
	Local     *localCfg   `json:"local,omitempty"`  // panel local (v1.4): lo enciende y ajusta el hub
}

// misma configuración eléctrica: si solo cambió el estado inicial, la línea abierta se conserva
func (a pinCfg) mismaLinea(b pinCfg) bool {
	return a.Pin == b.Pin && a.Modo == b.Modo && a.Pull == b.Pull && a.ActivoBajo == b.ActivoBajo && a.Rebote == b.Rebote
}

// ---------- backends ----------

type chipInfo struct {
	Nombre   string `json:"nombre"`
	Etiqueta string `json:"etiqueta"`
	Lineas   int    `json:"lineas"`
	Modelo   string `json:"modelo,omitempty"`
	I2C      []int  `json:"i2c"` // buses I2C disponibles
	W1       bool   `json:"w1"`  // hay bus 1-Wire
}

type gpioEvento struct {
	Subida bool
	Ts     int64
}

type gpioChip interface {
	Info() chipInfo
	// Abrir pide la línea con su configuración; para salidas, valor es el valor lógico inicial
	Abrir(c pinCfg, valor int) (gpioLinea, error)
}

type gpioLinea interface {
	Set(v int) error
	Get() (int, error)
	Eventos() <-chan gpioEvento // nil en salidas
	Cerrar()
}

type i2cBus interface {
	// Tx escribe w (si hay) y luego lee len(r) bytes (si hay) del equipo addr
	Tx(addr uint16, w []byte, r []byte) error
}

type w1Lector interface {
	Listar() []string
	Leer(id string) (float64, error) // °C
}

// ---------- controlador ----------

type gpioCtl struct {
	mu         sync.Mutex
	chip       gpioChip
	buses      func(n int) (i2cBus, error)
	w1         w1Lector
	cfg        gpioConfig
	lineas     map[int]*lineaAbierta
	valores    map[int]int
	cambios    map[int]int64
	contadores map[int]uint64
	errores    map[int]string
	sensores   map[string]map[string]float64
	sensErr    map[string]string
	send       func(msg)
	cachePath  string
	bootID     string
	sucio      bool
	reconfig   chan struct{}
	panel      *panelLocal
	pendientes []json.RawMessage // acciones del panel local aún no informadas al hub
}

type lineaAbierta struct {
	cfg pinCfg
	l   gpioLinea
}

type cacheGPIO struct {
	Boot       string            `json:"boot"`
	Config     gpioConfig        `json:"config"`
	Valores    map[string]int    `json:"valores"`
	Contadores map[string]uint64 `json:"contadores"`
	Pendientes []json.RawMessage `json:"pendientes,omitempty"`
}

var gpioGlobal *gpioCtl

// iniciarGPIO prepara el control si el equipo tiene GPIO (o el simulador) y aplica la última
// configuración guardada, sin esperar al hub.
func iniciarGPIO(dir string) *gpioCtl {
	var chip gpioChip
	var buses func(int) (i2cBus, error)
	var w1 w1Lector
	if spec := os.Getenv("IIT_AGENTE_GPIO_TEST"); spec != "" {
		chip, buses, w1 = nuevoSimulador(spec)
	} else {
		c, err := abrirChipReal()
		if err != nil {
			return nil // sin GPIO: el agente no anuncia la capacidad
		}
		chip, buses, w1 = c, abrirI2CReal, w1Sistema{dir: "/sys/bus/w1/devices"}
	}
	g := &gpioCtl{
		chip: chip, buses: buses, w1: w1,
		lineas: map[int]*lineaAbierta{}, valores: map[int]int{}, cambios: map[int]int64{},
		contadores: map[int]uint64{}, errores: map[int]string{},
		sensores: map[string]map[string]float64{}, sensErr: map[string]string{},
		cachePath: filepath.Join(dir, "gpio-estado.json"), bootID: leerBootID(),
		reconfig: make(chan struct{}, 1),
	}
	if raw, err := os.ReadFile(g.cachePath); err == nil {
		var c cacheGPIO
		if json.Unmarshal(raw, &c) == nil {
			restaurar := map[int]int{}
			if c.Boot != "" && c.Boot == g.bootID { // solo se reinició el agente: mismo valor que tenía
				for k, v := range c.Valores {
					if p, err := strconv.Atoi(k); err == nil {
						restaurar[p] = v
					}
				}
			}
			for k, v := range c.Contadores {
				if p, err := strconv.Atoi(k); err == nil {
					g.contadores[p] = v
				}
			}
			g.pendientes = c.Pendientes
			g.aplicar(c.Config, restaurar)
			g.ajustarPanel(c.Config.Local)
			log.Printf("GPIO: configuración local aplicada (%d pines, %d sensores)", len(c.Config.Pines), len(c.Config.Sensores))
		}
	}
	go g.bucle()
	return g
}

func leerBootID() string {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// conectar fija la función de envío al hub (nil al desconectarse)
func (g *gpioCtl) conectar(send func(msg)) {
	g.mu.Lock()
	g.send = send
	pend := g.pendientes
	g.pendientes = nil
	if len(pend) > 0 {
		g.sucio = true
	}
	g.mu.Unlock()
	if send != nil {
		// acciones hechas en el panel local sin conexión: se informan al volver
		for _, p := range pend {
			send(msg{Type: "gpio_local", Gpio: p})
		}
		g.informar()
	}
}

// registrarLocal: una acción del panel local va al hub (o queda en cola si no hay conexión; máx. 200)
func (g *gpioCtl) registrarLocal(a any) {
	raw, err := json.Marshal(a)
	if err != nil {
		return
	}
	g.mu.Lock()
	s := g.send
	if s == nil {
		g.pendientes = append(g.pendientes, raw)
		if len(g.pendientes) > 200 {
			g.pendientes = g.pendientes[len(g.pendientes)-200:]
		}
		g.sucio = true
	}
	g.mu.Unlock()
	if s != nil {
		s(msg{Type: "gpio_local", Gpio: raw})
	} else {
		g.guardar()
	}
}

func (g *gpioCtl) conectado() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.send != nil
}

func (g *gpioCtl) enviar(m msg) {
	g.mu.Lock()
	s := g.send
	g.mu.Unlock()
	if s != nil {
		s(m)
	}
}

// aplicarDelHub: configuración nueva desde el panel; las salidas que ya estaban igual no se tocan
func (g *gpioCtl) aplicarDelHub(c gpioConfig) {
	g.aplicar(c, nil)
	g.ajustarPanel(c.Local)
	g.guardar()
	g.informar()
	select {
	case g.reconfig <- struct{}{}:
	default:
	}
}

func (g *gpioCtl) aplicar(c gpioConfig, restaurar map[int]int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if c.Intervalo < 5 {
		c.Intervalo = 15
	}
	nuevos := map[int]pinCfg{}
	for _, p := range c.Pines {
		if p.Modo == "salida" || p.Modo == "entrada" || p.Modo == "contador" {
			nuevos[p.Pin] = p
		}
	}
	// cerrar lo que ya no está o cambió de configuración eléctrica
	for pin, la := range g.lineas {
		if n, ok := nuevos[pin]; !ok || !n.mismaLinea(la.cfg) {
			la.l.Cerrar()
			delete(g.lineas, pin)
			if !ok {
				delete(g.valores, pin)
				delete(g.cambios, pin)
				delete(g.contadores, pin)
			}
		} else {
			la.cfg = n // p. ej. otro estado inicial: se guarda para el próximo arranque
		}
	}
	for k := range g.errores {
		delete(g.errores, k)
	}
	for pin, p := range nuevos {
		if _, ok := g.lineas[pin]; ok {
			continue
		}
		if p.Modo != "contador" {
			delete(g.contadores, pin)
		}
		v := p.Inicial
		if r, ok := restaurar[pin]; ok {
			v = r
		}
		l, err := g.chip.Abrir(p, v&1)
		if err != nil {
			g.errores[pin] = err.Error()
			delete(g.valores, pin)
			continue
		}
		g.lineas[pin] = &lineaAbierta{cfg: p, l: l}
		if p.Modo == "salida" {
			g.valores[pin] = v & 1
		} else if x, err := l.Get(); err == nil {
			g.valores[pin] = x
		}
		g.cambios[pin] = time.Now().Unix()
		if ev := l.Eventos(); ev != nil {
			go g.escuchar(pin, p.Modo, l, ev)
		}
	}
	// sensores: los que se quitaron dejan de informarse
	ids := map[string]bool{}
	for _, s := range c.Sensores {
		ids[s.ID] = true
	}
	for id := range g.sensores {
		if !ids[id] {
			delete(g.sensores, id)
		}
	}
	for id := range g.sensErr {
		if !ids[id] {
			delete(g.sensErr, id)
		}
	}
	g.cfg = c
	g.sucio = true
}

// escuchar recibe los flancos de una entrada (aviso inmediato al hub) o de un contador
func (g *gpioCtl) escuchar(pin int, modo string, l gpioLinea, ev <-chan gpioEvento) {
	for e := range ev {
		g.mu.Lock()
		if la := g.lineas[pin]; la == nil || la.l != l {
			g.mu.Unlock()
			return
		}
		if modo == "contador" {
			if e.Subida {
				g.contadores[pin]++
				g.sucio = true
			}
			g.mu.Unlock()
			continue
		}
		v, err := l.Get()
		if err != nil {
			v = 0
			if e.Subida {
				v = 1
			}
		}
		if old, ok := g.valores[pin]; ok && old == v {
			g.mu.Unlock()
			continue
		}
		g.valores[pin] = v
		g.cambios[pin] = time.Now().Unix()
		g.mu.Unlock()
		p, val := pin, v
		g.enviar(msg{Type: "gpio_evento", Pin: &p, Valor: &val})
	}
}

// set cambia una salida (valor lógico 0/1)
func (g *gpioCtl) set(pin, v int) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	la := g.lineas[pin]
	if la == nil || la.cfg.Modo != "salida" {
		return fmt.Errorf("el GPIO %d no está configurado como salida", pin)
	}
	if err := la.l.Set(v & 1); err != nil {
		return err
	}
	if g.valores[pin] != v&1 {
		g.cambios[pin] = time.Now().Unix()
	}
	g.valores[pin] = v & 1
	g.sucio = true
	return nil
}

// pulso invierte la salida durante ms y la devuelve a su valor (pulsadores, portones, reinicios)
func (g *gpioCtl) pulso(pin, ms int) (int, error) {
	g.mu.Lock()
	v0, ok := g.valores[pin]
	g.mu.Unlock()
	if !ok {
		return 0, fmt.Errorf("el GPIO %d no está configurado como salida", pin)
	}
	if err := g.set(pin, 1-v0); err != nil {
		return 0, err
	}
	time.Sleep(time.Duration(ms) * time.Millisecond)
	return v0, g.set(pin, v0)
}

// escanear: sensores 1-Wire presentes y direcciones que responden en cada bus I2C
func (g *gpioCtl) escanear() map[string]any {
	out := map[string]any{"w1": []string{}, "i2c": map[string][]int{}}
	if g.w1 != nil {
		out["w1"] = g.w1.Listar()
	}
	res := map[string][]int{}
	for _, n := range g.chip.Info().I2C {
		bus, err := g.buses(n)
		if err != nil {
			continue
		}
		dirs := []int{}
		for a := 0x03; a <= 0x77; a++ {
			if bus.Tx(uint16(a), nil, make([]byte, 1)) == nil {
				dirs = append(dirs, a)
			}
		}
		res[strconv.Itoa(n)] = dirs
	}
	out["i2c"] = res
	return out
}

type pinEstado struct {
	V int    `json:"v"`
	N uint64 `json:"n,omitempty"`
	T int64  `json:"t,omitempty"`
}

type gpioEstado struct {
	Chip     chipInfo                      `json:"chip"`
	Pines    map[string]pinEstado          `json:"pines"`
	Errores  map[string]string             `json:"errores,omitempty"`
	Sensores map[string]map[string]float64 `json:"sensores"`
	SensErr  map[string]string             `json:"sensErr,omitempty"`
	Local    *estadoPanel                  `json:"local,omitempty"`
}

func (g *gpioCtl) estado() gpioEstado {
	g.mu.Lock()
	defer g.mu.Unlock()
	e := gpioEstado{Chip: g.chip.Info(), Pines: map[string]pinEstado{}, Errores: map[string]string{}, Sensores: map[string]map[string]float64{}, SensErr: map[string]string{}}
	for pin, la := range g.lineas {
		pe := pinEstado{V: g.valores[pin], T: g.cambios[pin]}
		if la.cfg.Modo == "contador" {
			pe.N = g.contadores[pin]
		}
		e.Pines[strconv.Itoa(pin)] = pe
	}
	for pin, m := range g.errores {
		e.Errores[strconv.Itoa(pin)] = m
	}
	for id, v := range g.sensores {
		e.Sensores[id] = v
	}
	for id, m := range g.sensErr {
		e.SensErr[id] = m
	}
	if g.panel != nil {
		ep := g.panel.estado()
		e.Local = &ep
	}
	return e
}

func (g *gpioCtl) informar() {
	raw, err := json.Marshal(g.estado())
	if err == nil {
		g.enviar(msg{Type: "gpio_estado", Gpio: raw})
	}
}

// bucle: lee los sensores e informa el estado cada "intervalo"; guarda el archivo local si cambió algo
func (g *gpioCtl) bucle() {
	ultimoGuardado := time.Now()
	for {
		g.mu.Lock()
		n := g.cfg.Intervalo
		sens := append([]sensorCfg(nil), g.cfg.Sensores...)
		g.mu.Unlock()
		if n < 5 {
			n = 15
		}
		for _, s := range sens {
			v, err := g.leerSensor(s)
			g.mu.Lock()
			if err != nil {
				g.sensErr[s.ID] = err.Error()
				delete(g.sensores, s.ID)
			} else {
				g.sensores[s.ID] = v
				delete(g.sensErr, s.ID)
			}
			g.mu.Unlock()
		}
		g.informar()
		if time.Since(ultimoGuardado) > 30*time.Second {
			g.guardar()
			ultimoGuardado = time.Now()
		}
		select {
		case <-time.After(time.Duration(n) * time.Second):
		case <-g.reconfig:
		}
	}
}

func (g *gpioCtl) guardar() {
	g.mu.Lock()
	if !g.sucio {
		g.mu.Unlock()
		return
	}
	c := cacheGPIO{Boot: g.bootID, Config: g.cfg, Valores: map[string]int{}, Contadores: map[string]uint64{}, Pendientes: g.pendientes}
	for pin, la := range g.lineas {
		if la.cfg.Modo == "salida" {
			c.Valores[strconv.Itoa(pin)] = g.valores[pin]
		}
	}
	for pin, n := range g.contadores {
		c.Contadores[strconv.Itoa(pin)] = n
	}
	g.sucio = false
	g.mu.Unlock()
	raw, _ := json.MarshalIndent(c, "", "  ")
	tmp := g.cachePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, g.cachePath)
	}
}

// pinesOrdenados: para registros y pruebas
func (g *gpioCtl) pinesOrdenados() []int {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := []int{}
	for p := range g.lineas {
		out = append(out, p)
	}
	sort.Ints(out)
	return out
}

// manejarMensaje atiende las órdenes del hub sobre GPIO; devuelve false si el tipo no es de GPIO
func (g *gpioCtl) manejarMensaje(m msg, send func(msg)) bool {
	switch m.Type {
	case "gpio_config":
		var c gpioConfig
		if err := json.Unmarshal(m.Gpio, &c); err != nil {
			send(msg{Type: "gpio_error", ID: m.ID, Message: "configuración inválida"})
			return true
		}
		g.aplicarDelHub(c)
	case "gpio_set":
		if m.Pin == nil || m.Valor == nil {
			send(msg{Type: "gpio_error", ID: m.ID, Message: "faltan pin o valor"})
			return true
		}
		if err := g.set(*m.Pin, *m.Valor); err != nil {
			send(msg{Type: "gpio_error", ID: m.ID, Message: err.Error()})
			return true
		}
		g.guardar()
		v := *m.Valor & 1
		send(msg{Type: "gpio_ok", ID: m.ID, Pin: m.Pin, Valor: &v})
	case "gpio_pulso":
		if m.Pin == nil || m.Ms < 20 || m.Ms > 10000 {
			send(msg{Type: "gpio_error", ID: m.ID, Message: "pulso inválido (20–10000 ms)"})
			return true
		}
		go func() {
			v, err := g.pulso(*m.Pin, m.Ms)
			if err != nil {
				send(msg{Type: "gpio_error", ID: m.ID, Message: err.Error()})
				return
			}
			send(msg{Type: "gpio_ok", ID: m.ID, Pin: m.Pin, Valor: &v})
		}()
	case "gpio_escanear":
		go func() {
			raw, _ := json.Marshal(g.escanear())
			send(msg{Type: "gpio_escaneo", ID: m.ID, Gpio: raw})
		}()
	default:
		return false
	}
	return true
}
