package main

import (
	"runtime"
	"testing"
	"time"
)

func TestMetricasDelEquipo(t *testing.T) {
	m := metricas(&cpuMuestra{})
	if runtime.GOOS != "linux" && runtime.GOOS != "windows" {
		t.Skip("solo Linux y Windows leen métricas")
	}
	for _, k := range []string{"cpu", "memoria", "disco", "uptime"} {
		v, ok := m[k]
		if !ok {
			t.Fatalf("falta %q en %v", k, m)
		}
		if k != "uptime" && (v < 0 || v > 100) {
			t.Fatalf("%s fuera de rango: %v", k, v)
		}
	}
}

func TestBucleTelemetriaRespetaIntervalo(t *testing.T) {
	cfg := make(chan int, 4)
	done := make(chan struct{})
	got := make(chan msg, 10)
	go bucleTelemetria(cfg, done, func(m msg) { got <- m })
	defer close(done)

	select {
	case m := <-got:
		t.Fatalf("no debía reportar sin config: %+v", m)
	case <-time.After(300 * time.Millisecond):
	}
	cfg <- 30 // activa: el primer reporte sale de inmediato
	select {
	case m := <-got:
		if m.Type != "telemetria" || len(m.Datos) == 0 && (runtime.GOOS == "linux" || runtime.GOOS == "windows") {
			t.Fatalf("reporte inesperado: %+v", m)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no llegó el primer reporte")
	}
	cfg <- 0 // apagar
	select {
	case m := <-got:
		t.Fatalf("no debía reportar apagado: %+v", m)
	case <-time.After(700 * time.Millisecond):
	}
}

func TestCapacidadesIncluyeTelemetria(t *testing.T) {
	for _, c := range capacidades() {
		if c == "telemetria" {
			return
		}
	}
	t.Fatal("falta la capacidad telemetria")
}

func TestLecturasVcgencmd(t *testing.T) {
	if v, ok := parseVolts("volt=0.8563V"); !ok || v != 0.8563 {
		t.Fatal(v, ok)
	}
	if v, ok := parseVolts(" EXT5V_V volt(24)=5.10656000V"); !ok || v != 5.10656 {
		t.Fatal(v, ok)
	}
	if _, ok := parseVolts("error=2 error_msg=\"Command not registered\""); ok {
		t.Fatal("aceptó un error de vcgencmd")
	}
	casos := map[string][2]float64{"throttled=0x0": {0, 0}, "throttled=0x50005": {1, 1}, "throttled=0x50000": {0, 1}}
	for in, want := range casos {
		a, h, ok := parseThrottled(in)
		if !ok || a != want[0] || h != want[1] {
			t.Fatalf("%s → %v %v %v", in, a, h, ok)
		}
	}
}
