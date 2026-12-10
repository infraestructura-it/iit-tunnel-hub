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
