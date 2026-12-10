package main

// Simulador de GPIO, I2C y 1-Wire para las pruebas (IIT_AGENTE_GPIO_TEST). Ejemplos:
//
//	IIT_AGENTE_GPIO_TEST=1            28 líneas sueltas
//	IIT_AGENTE_GPIO_TEST="17>27"      la salida 17 está cableada a la entrada 27 (para probar eventos)
//
// El bus I2C 1 tiene un SHT31 en 0x44, un BME280 en 0x76 y un BH1750 en 0x23, emulados a nivel de
// registros (los drivers reales los leen igual que en la Raspberry). En 1-Wire hay un DS18B20.

import (
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"
)

type simChip struct {
	mu      sync.Mutex
	nivel   [28]int // nivel físico de cada línea
	lineas  map[int]*simLinea
	cableos map[int]int // salida → entrada
}

type simLinea struct {
	chip *simChip
	cfg  pinCfg
	ev   chan gpioEvento
	once sync.Once
}

func nuevoSimulador(spec string) (gpioChip, func(int) (i2cBus, error), w1Lector) {
	c := &simChip{lineas: map[int]*simLinea{}, cableos: map[int]int{}}
	for _, par := range strings.Split(spec, ",") {
		a, b, ok := strings.Cut(strings.TrimSpace(par), ">")
		if !ok {
			continue
		}
		o, e1 := strconv.Atoi(a)
		i, e2 := strconv.Atoi(b)
		if e1 == nil && e2 == nil {
			c.cableos[o] = i
		}
	}
	bus := nuevoBusSim()
	return c, func(n int) (i2cBus, error) {
		if n != 1 {
			return nil, errors.New("bus I2C inexistente")
		}
		return bus, nil
	}, w1Sim{}
}

func (c *simChip) Info() chipInfo {
	return chipInfo{Nombre: "gpiochip0", Etiqueta: "simulador", Lineas: 28, Modelo: "Simulador IIT (pruebas)", I2C: []int{1}, W1: true}
}

func (c *simChip) Abrir(p pinCfg, valor int) (gpioLinea, error) {
	if p.Pin < 0 || p.Pin >= 28 {
		return nil, errors.New("GPIO fuera del chip")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lineas[p.Pin] != nil {
		return nil, errors.New("GPIO ocupado")
	}
	l := &simLinea{chip: c, cfg: p}
	if p.Modo == "salida" {
		c.fijar(p.Pin, fisico(valor, p.ActivoBajo))
	} else {
		l.ev = make(chan gpioEvento, 64)
		if _, cableada := c.origen(p.Pin); !cableada {
			switch p.Pull {
			case "arriba":
				c.nivel[p.Pin] = 1
			case "abajo":
				c.nivel[p.Pin] = 0
			}
		}
	}
	c.lineas[p.Pin] = l
	return l, nil
}

func fisico(v int, activoBajo bool) int {
	if activoBajo {
		return 1 - (v & 1)
	}
	return v & 1
}

func (c *simChip) origen(pin int) (int, bool) {
	for o, i := range c.cableos {
		if i == pin {
			return o, true
		}
	}
	return 0, false
}

// fijar cambia el nivel de una línea y lo propaga por el cable simulado (con c.mu tomado)
func (c *simChip) fijar(pin, nivel int) {
	c.nivel[pin] = nivel
	dst, ok := c.cableos[pin]
	if !ok {
		return
	}
	antes := c.nivel[dst]
	c.nivel[dst] = nivel
	if l := c.lineas[dst]; l != nil && l.ev != nil && antes != nivel {
		subida := fisico(nivel, l.cfg.ActivoBajo) == 1
		select {
		case l.ev <- gpioEvento{Subida: subida, Ts: time.Now().Unix()}:
		default:
		}
	}
}

func (l *simLinea) Set(v int) error {
	if l.cfg.Modo != "salida" {
		return errors.New("no es salida")
	}
	l.chip.mu.Lock()
	defer l.chip.mu.Unlock()
	l.chip.fijar(l.cfg.Pin, fisico(v, l.cfg.ActivoBajo))
	return nil
}

func (l *simLinea) Get() (int, error) {
	l.chip.mu.Lock()
	defer l.chip.mu.Unlock()
	return fisico(l.chip.nivel[l.cfg.Pin], l.cfg.ActivoBajo), nil
}

func (l *simLinea) Eventos() <-chan gpioEvento {
	if l.ev == nil {
		return nil
	}
	return l.ev
}

func (l *simLinea) Cerrar() {
	l.once.Do(func() {
		l.chip.mu.Lock()
		if l.chip.lineas[l.cfg.Pin] == l {
			delete(l.chip.lineas, l.cfg.Pin)
		}
		if l.ev != nil {
			close(l.ev)
		}
		l.chip.mu.Unlock()
	})
}

// ---------- I2C simulado (registros) ----------

type busSim struct {
	mu   sync.Mutex
	regs map[uint16][]byte // BME280: mapa de registros 0x00–0xFF
	ptr  map[uint16]int
	cmd  map[uint16]byte
}

// Calibración y lecturas crudas del ejemplo de la hoja de datos de Bosch (25,08 °C y ~1006,5 hPa)
func nuevoBusSim() *busSim {
	b := &busSim{regs: map[uint16][]byte{}, ptr: map[uint16]int{}, cmd: map[uint16]byte{}}
	r := make([]byte, 256)
	r[0xD0] = 0x60
	put := func(off int, v int) { r[off] = byte(v); r[off+1] = byte(v >> 8) }
	cal := []int{27504, 26435, -1000, 36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000}
	for i, v := range cal {
		put(0x88+2*i, v)
	}
	r[0xA1] = 75 // H1
	put(0xE1, 362)
	r[0xE3] = 0
	r[0xE4], r[0xE5], r[0xE6], r[0xE7] = 0x13, 0x29, 0x03, 0x1E // H4=313, H5=50, H6=30
	adcP, adcT, adcH := 415148, 519888, 26000
	r[0xF7], r[0xF8], r[0xF9] = byte(adcP>>12), byte(adcP>>4), byte(adcP<<4)
	r[0xFA], r[0xFB], r[0xFC] = byte(adcT>>12), byte(adcT>>4), byte(adcT<<4)
	r[0xFD], r[0xFE] = byte(adcH>>8), byte(adcH)
	b.regs[0x76] = r
	return b
}

func (b *busSim) Tx(addr uint16, w []byte, r []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	switch addr {
	case 0x76: // BME280: escribir [reg] fija el puntero; [reg, valor] escribe
		regs := b.regs[addr]
		if len(w) == 1 {
			b.ptr[addr] = int(w[0])
		} else if len(w) >= 2 {
			regs[w[0]] = w[1]
		}
		for i := range r {
			r[i] = regs[(b.ptr[addr]+i)&0xFF]
		}
		return nil
	case 0x44: // SHT31: 23,5 °C y 45 %
		if len(w) > 0 {
			b.cmd[addr] = w[0]
		}
		if len(r) == 6 {
			tc, hr := 23.5, 0.45
			t := uint16((tc + 45) * 65535 / 175)
			h := uint16(hr * 65535)
			r[0], r[1] = byte(t>>8), byte(t)
			r[2] = crc8Sensirion(r[0:2])
			r[3], r[4] = byte(h>>8), byte(h)
			r[5] = crc8Sensirion(r[3:5])
		} else if len(r) > 0 {
			r[0] = 0
		}
		return nil
	case 0x23: // BH1750: 600 cuentas = 500 lx
		if len(r) >= 2 {
			r[0], r[1] = 0x02, 0x58
		} else if len(r) == 1 {
			r[0] = 0
		}
		return nil
	}
	return errors.New("sin respuesta (NACK)")
}

type w1Sim struct{}

func (w1Sim) Listar() []string { return []string{"28-00000a1b2c3d"} }
func (w1Sim) Leer(id string) (float64, error) {
	if id != "28-00000a1b2c3d" {
		return 0, errors.New("sensor no encontrado")
	}
	return 21.437, nil
}
