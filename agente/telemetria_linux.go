//go:build linux

package main

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func tiemposCPU() (idle, total uint64, ok bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, false
	}
	line := strings.SplitN(string(b), "\n", 2)[0]
	f := strings.Fields(line)
	if len(f) < 5 || f[0] != "cpu" {
		return 0, 0, false
	}
	for i, x := range f[1:] {
		v, _ := strconv.ParseUint(x, 10, 64)
		total += v
		if i == 3 || i == 4 { // idle + iowait
			idle += v
		}
	}
	return idle, total, true
}

func memoriaUsada() (float64, bool) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, false
	}
	vals := map[string]float64{}
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) >= 2 {
			v, _ := strconv.ParseFloat(f[1], 64)
			vals[strings.TrimSuffix(f[0], ":")] = v
		}
	}
	tot, disp := vals["MemTotal"], vals["MemAvailable"]
	if tot == 0 {
		return 0, false
	}
	return 100 * (1 - disp/tot), true
}

func discoUsado() (float64, bool) {
	var s syscall.Statfs_t
	if err := syscall.Statfs("/", &s); err != nil || s.Blocks == 0 {
		return 0, false
	}
	return 100 * float64(s.Blocks-s.Bfree) / float64(s.Blocks), true
}

func encendido() (float64, bool) {
	b, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0, false
	}
	v, err := strconv.ParseFloat(strings.Fields(string(b))[0], 64)
	return v, err == nil
}

// extrasPlataforma: temperatura de la CPU (la mayor de las zonas térmicas) y, en una Raspberry con
// vcgencmd, la alimentación: voltaje del núcleo, alarma de bajo voltaje del firmware (entrada < ~4,63 V,
// ahora y desde el arranque) y el voltaje real de entrada de 5 V (solo Pi 5, por su PMIC).
func extrasPlataforma() map[string]float64 {
	m := map[string]float64{}
	zonas, _ := filepath.Glob("/sys/class/thermal/thermal_zone*/temp")
	best, ok := 0.0, false
	for _, z := range zonas {
		b, err := os.ReadFile(z)
		if err != nil {
			continue
		}
		if v, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64); err == nil && (!ok || v/1000 > best) {
			best, ok = v/1000, true
		}
	}
	if ok {
		m["temperatura"] = redondear(best)
	}
	if v, ok := parseVolts(vcgencmd("measure_volts", "core")); ok {
		m["voltaje_nucleo"] = math.Round(v*1000) / 1000
	}
	if a, h, ok := parseThrottled(vcgencmd("get_throttled")); ok {
		m["bajo_voltaje"], m["bajo_voltaje_hist"] = a, h
	}
	if v, ok := parseVolts(vcgencmd("pmic_read_adc", "EXT5V_V")); ok && v > 3 && v < 6 {
		m["voltaje_entrada"] = math.Round(v*100) / 100
	}
	return m
}

var rutaVcgencmd = func() string {
	for _, p := range []string{"/usr/bin/vcgencmd", "/opt/vc/bin/vcgencmd"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	p, _ := exec.LookPath("vcgencmd")
	return p
}()

func vcgencmd(args ...string) string {
	if rutaVcgencmd == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, rutaVcgencmd, args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
