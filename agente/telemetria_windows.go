//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

var (
	procGetSystemTimes       = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetDiskFreeSpaceExW  = kernel32.NewProc("GetDiskFreeSpaceExW")
	procGetTickCount64       = kernel32.NewProc("GetTickCount64")
)

type fileTime struct{ low, high uint32 }

func (f fileTime) u64() uint64 { return uint64(f.high)<<32 | uint64(f.low) }

// tiemposCPU: el tiempo de kernel de GetSystemTimes ya incluye el inactivo.
func tiemposCPU() (idle, total uint64, ok bool) {
	var i, k, u fileTime
	r, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&i)), uintptr(unsafe.Pointer(&k)), uintptr(unsafe.Pointer(&u)))
	if r == 0 {
		return 0, 0, false
	}
	return i.u64(), k.u64() + u.u64(), true
}

type memoryStatusEx struct {
	length               uint32
	memoryLoad           uint32
	totalPhys            uint64
	availPhys            uint64
	totalPageFile        uint64
	availPageFile        uint64
	totalVirtual         uint64
	availVirtual         uint64
	availExtendedVirtual uint64
}

func memoriaUsada() (float64, bool) {
	var m memoryStatusEx
	m.length = uint32(unsafe.Sizeof(m))
	r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&m)))
	if r == 0 || m.totalPhys == 0 {
		return 0, false
	}
	return 100 * float64(m.totalPhys-m.availPhys) / float64(m.totalPhys), true
}

// discoUsado: la unidad del sistema (normalmente C:\).
func discoUsado() (float64, bool) {
	root := os.Getenv("SystemDrive")
	if root == "" {
		root = "C:"
	}
	p, err := syscall.UTF16PtrFromString(root + `\`)
	if err != nil {
		return 0, false
	}
	var libre, total, libreTotal uint64
	r, _, _ := procGetDiskFreeSpaceExW.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&libre)), uintptr(unsafe.Pointer(&total)), uintptr(unsafe.Pointer(&libreTotal)))
	if r == 0 || total == 0 {
		return 0, false
	}
	return 100 * float64(total-libreTotal) / float64(total), true
}

func encendido() (float64, bool) {
	r, _, _ := procGetTickCount64.Call()
	return float64(r) / 1000, r != 0
}

// extrasPlataforma: sin medidas propias de la plataforma.
func extrasPlataforma() map[string]float64 { return nil }
