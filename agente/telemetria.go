package main

// Telemetría integrada (v1.2): el agente reporta al hub, por su WebSocket y con el token de la máquina,
// CPU, memoria, disco y tiempo encendido cada N segundos. El hub decide si y cada cuánto (mensaje "config");
// con intervalo 0 no reporta. Así un PC con Windows tiene telemetría sin instalar nada aparte.

import (
	"math"
	"strconv"
	"strings"
	"time"
)

// metricas devuelve las lecturas del equipo (sin las que no se pudieron leer). La CPU se mide como
// diferencia entre dos lecturas, así que el primer reporte espera medio segundo.
func metricas(c *cpuMuestra) map[string]float64 {
	m := map[string]float64{}
	if v, ok := c.porcentaje(); ok {
		m["cpu"] = redondear(v)
	}
	if v, ok := memoriaUsada(); ok {
		m["memoria"] = redondear(v)
	}
	if v, ok := discoUsado(); ok {
		m["disco"] = redondear(v)
	}
	if v, ok := encendido(); ok {
		m["uptime"] = math.Floor(v)
	}
	for k, v := range extrasPlataforma() { // Linux: temperatura y alimentación de la Raspberry (v1.5)
		m[k] = v
	}
	return m
}

// parseVolts: "volt=0.8563V" o " EXT5V_V volt(24)=5.10656000V" → 0.8563 / 5.10656
func parseVolts(s string) (float64, bool) {
	i := strings.LastIndex(s, "=")
	if i < 0 {
		return 0, false
	}
	v, err := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(s[i+1:]), "V"), 64)
	return v, err == nil
}

// parseThrottled: "throttled=0x50005" → bajo voltaje ahora (bit 0) y desde el arranque (bit 16)
func parseThrottled(s string) (ahora, hist float64, ok bool) {
	i := strings.Index(s, "=")
	if i < 0 {
		return 0, 0, false
	}
	v, err := strconv.ParseUint(strings.TrimPrefix(strings.TrimSpace(s[i+1:]), "0x"), 16, 64)
	if err != nil {
		return 0, 0, false
	}
	if v&0x1 != 0 {
		ahora = 1
	}
	if v&0x10000 != 0 {
		hist = 1
	}
	return ahora, hist, true
}

// cpuMuestra guarda la lectura anterior de tiempos de CPU (inactivo, total) para calcular el uso.
type cpuMuestra struct {
	idle, total uint64
	ok          bool
}

func (c *cpuMuestra) porcentaje() (float64, bool) {
	if !c.ok {
		if i, t, ok := tiemposCPU(); ok {
			c.idle, c.total, c.ok = i, t, true
			time.Sleep(500 * time.Millisecond)
		} else {
			return 0, false
		}
	}
	i, t, ok := tiemposCPU()
	if !ok || t <= c.total {
		return 0, false
	}
	di, dt := float64(i-c.idle), float64(t-c.total)
	c.idle, c.total = i, t
	v := 100 * (1 - di/dt)
	return math.Max(0, math.Min(100, v)), true
}

func redondear(v float64) float64 { return math.Round(v*10) / 10 }

// bucleTelemetria reporta cada intervalo segundos; cambia de intervalo cuando el hub lo pide (0 = parar).
func bucleTelemetria(cfg <-chan int, done <-chan struct{}, send func(msg)) {
	var t *time.Ticker
	var tick <-chan time.Time
	c := &cpuMuestra{}
	reportar := func() { send(msg{Type: "telemetria", Datos: metricas(c)}) }
	for {
		select {
		case <-done:
			if t != nil {
				t.Stop()
			}
			return
		case n := <-cfg:
			if t != nil {
				t.Stop()
				t, tick = nil, nil
			}
			if n > 0 {
				if n < 10 {
					n = 10
				}
				t = time.NewTicker(time.Duration(n) * time.Second)
				tick = t.C
				go reportar() // el primero de inmediato: el panel muestra datos sin esperar
			}
		case <-tick:
			reportar()
		}
	}
}
