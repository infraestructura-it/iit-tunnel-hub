//go:build !windows && !linux

package main

// En otros sistemas el agente no lee métricas (el hub igual acepta el resto de sus funciones).
func tiemposCPU() (idle, total uint64, ok bool) { return 0, 0, false }
func memoriaUsada() (float64, bool)             { return 0, false }
func discoUsado() (float64, bool)               { return 0, false }
func encendido() (float64, bool)                { return 0, false }

// extrasPlataforma: sin medidas propias de la plataforma.
func extrasPlataforma() map[string]float64 { return nil }
