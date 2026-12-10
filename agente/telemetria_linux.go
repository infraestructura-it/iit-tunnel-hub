//go:build linux

package main

import (
	"os"
	"strconv"
	"strings"
	"syscall"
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
