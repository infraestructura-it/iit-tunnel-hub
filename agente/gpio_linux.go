//go:build linux

package main

// GPIO e I2C del kernel Linux sin dependencias: interfaz de caracteres de GPIO v2 (/dev/gpiochipN,
// kernel ≥ 5.10, la que usan libgpiod y gpiozero en Raspberry Pi OS Bookworm) e I2C por /dev/i2c-N.
// El sysfs viejo (/sys/class/gpio) está obsoleto y en la Pi 5 numera distinto: no se usa.

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Estructuras de <linux/gpio.h> (tamaños verificados en gpio_test.go: 68, 16, 24, 272, 592, 16, 48)
type v2ChipInfo struct {
	Name  [32]byte
	Label [32]byte
	Lines uint32
}

type v2Attr struct {
	ID  uint32
	_   uint32
	Val uint64 // flags, valores de salida o debounce_period_us según ID
}

type v2CfgAttr struct {
	Attr v2Attr
	Mask uint64
}

type v2Config struct {
	Flags    uint64
	NumAttrs uint32
	_        [5]uint32
	Attrs    [10]v2CfgAttr
}

type v2Request struct {
	Offsets         [64]uint32
	Consumer        [32]byte
	Config          v2Config
	NumLines        uint32
	EventBufferSize uint32
	_               [5]uint32
	Fd              int32
}

type v2Values struct {
	Bits uint64
	Mask uint64
}

type v2Event struct {
	Ts        uint64
	ID        uint32
	Offset    uint32
	Seqno     uint32
	LineSeqno uint32
	_         [6]uint32
}

// Aserciones de compilación: si en alguna arquitectura (p. ej. ARM de 32 bits, donde Go alinea uint64 a
// 4 bytes) el tamaño o la posición no coincide con el kernel, el agente no compila para ella.
var (
	_ [unsafe.Sizeof(v2Request{}) - 592]byte
	_ [592 - unsafe.Sizeof(v2Request{})]byte
	_ [unsafe.Offsetof(v2Request{}.Config) - 288]byte
	_ [288 - unsafe.Offsetof(v2Request{}.Config)]byte
	_ [unsafe.Offsetof(v2Request{}.Fd) - 588]byte
	_ [588 - unsafe.Offsetof(v2Request{}.Fd)]byte
	_ [unsafe.Sizeof(v2Config{}) - 272]byte
	_ [272 - unsafe.Sizeof(v2Config{})]byte
	_ [unsafe.Sizeof(v2Event{}) - 48]byte
	_ [48 - unsafe.Sizeof(v2Event{})]byte
	_ [unsafe.Sizeof(v2ChipInfo{}) - 68]byte
	_ [68 - unsafe.Sizeof(v2ChipInfo{})]byte
)

const (
	gpioFlagActiveLow    = 1 << 1
	gpioFlagInput        = 1 << 2
	gpioFlagOutput       = 1 << 3
	gpioFlagEdgeRising   = 1 << 4
	gpioFlagEdgeFalling  = 1 << 5
	gpioFlagBiasPullUp   = 1 << 8
	gpioFlagBiasPullDown = 1 << 9
	gpioFlagBiasDisabled = 1 << 10

	gpioAttrOutputValues = 2
	gpioAttrDebounce     = 3

	gpioEventRising = 1
)

func iowr(nr, size uintptr) uintptr { return 3<<30 | size<<16 | 0xB4<<8 | nr }
func ior(nr, size uintptr) uintptr  { return 2<<30 | size<<16 | 0xB4<<8 | nr }

var (
	ioctlChipInfo  = ior(0x01, unsafe.Sizeof(v2ChipInfo{}))
	ioctlGetLine   = iowr(0x07, unsafe.Sizeof(v2Request{}))
	ioctlGetValues = iowr(0x0E, unsafe.Sizeof(v2Values{}))
	ioctlSetValues = iowr(0x0F, unsafe.Sizeof(v2Values{}))
)

const i2cSlave = 0x0703

func ioctl(fd int, req uintptr, arg unsafe.Pointer) error {
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), req, uintptr(arg))
	if e != 0 {
		return e
	}
	return nil
}

func cstr(b []byte) string { return string(bytes.TrimRight(b, "\x00")) }

type chipLinux struct {
	f    *os.File
	info chipInfo
}

// abrirChipReal elige el chip del cabezal de 40 pines: bcm2835/2711 (Pi 1–4) o rp1 (Pi 5)
func abrirChipReal() (gpioChip, error) {
	paths, _ := filepath.Glob("/dev/gpiochip*")
	sort.Strings(paths)
	var elegido *chipLinux
	for _, p := range paths {
		f, err := os.OpenFile(p, os.O_RDWR, 0)
		if err != nil {
			continue
		}
		var ci v2ChipInfo
		if ioctl(int(f.Fd()), ioctlChipInfo, unsafe.Pointer(&ci)) != nil {
			f.Close()
			continue
		}
		c := &chipLinux{f: f, info: chipInfo{Nombre: cstr(ci.Name[:]), Etiqueta: cstr(ci.Label[:]), Lineas: int(ci.Lines)}}
		lbl := c.info.Etiqueta
		if strings.Contains(lbl, "pinctrl-bcm2") || strings.Contains(lbl, "pinctrl-rp1") {
			if elegido != nil {
				elegido.f.Close()
			}
			elegido = c
			break
		}
		if elegido == nil && c.info.Lineas >= 28 {
			elegido = c
			continue
		}
		f.Close()
	}
	if elegido == nil {
		return nil, errors.New("sin chip GPIO")
	}
	if b, err := os.ReadFile("/proc/device-tree/model"); err == nil {
		elegido.info.Modelo = cstr(b)
	}
	for _, p := range listarI2C() {
		elegido.info.I2C = append(elegido.info.I2C, p)
	}
	if elegido.info.I2C == nil {
		elegido.info.I2C = []int{}
	}
	_, err := os.Stat("/sys/bus/w1/devices")
	elegido.info.W1 = err == nil
	return elegido, nil
}

func (c *chipLinux) Info() chipInfo { return c.info }

func (c *chipLinux) Abrir(p pinCfg, valor int) (gpioLinea, error) {
	if p.Pin < 0 || p.Pin >= c.info.Lineas {
		return nil, fmt.Errorf("GPIO %d fuera del chip (%d líneas)", p.Pin, c.info.Lineas)
	}
	var r v2Request
	r.Offsets[0] = uint32(p.Pin)
	r.NumLines = 1
	copy(r.Consumer[:], "iit-agente")
	var fl uint64
	if p.ActivoBajo {
		fl |= gpioFlagActiveLow
	}
	switch p.Pull {
	case "arriba":
		fl |= gpioFlagBiasPullUp
	case "abajo":
		fl |= gpioFlagBiasPullDown
	default:
		fl |= gpioFlagBiasDisabled
	}
	if p.Modo == "salida" {
		fl |= gpioFlagOutput
		r.Config.Attrs[0] = v2CfgAttr{Attr: v2Attr{ID: gpioAttrOutputValues, Val: uint64(valor & 1)}, Mask: 1}
		r.Config.NumAttrs = 1
	} else {
		fl |= gpioFlagInput | gpioFlagEdgeRising
		if p.Modo == "entrada" {
			fl |= gpioFlagEdgeFalling
		}
		if p.Rebote > 0 {
			r.Config.Attrs[0] = v2CfgAttr{Attr: v2Attr{ID: gpioAttrDebounce, Val: uint64(p.Rebote) * 1000}, Mask: 1}
			r.Config.NumAttrs = 1
		}
		r.EventBufferSize = 64
	}
	r.Config.Flags = fl
	if err := ioctl(int(c.f.Fd()), ioctlGetLine, unsafe.Pointer(&r)); err != nil {
		if errors.Is(err, syscall.EBUSY) {
			return nil, fmt.Errorf("GPIO %d ocupado por otro programa o función (1-Wire, I2C, UART…)", p.Pin)
		}
		return nil, fmt.Errorf("GPIO %d: %v", p.Pin, err)
	}
	fd := int(r.Fd)
	l := &lineaLinux{fd: fd}
	if p.Modo != "salida" {
		_ = syscall.SetNonblock(fd, true) // así os.File usa el poller y Close desbloquea la lectura
		l.f = os.NewFile(uintptr(fd), "gpio"+strconv.Itoa(p.Pin))
		l.ev = make(chan gpioEvento, 64)
		go l.leer()
	} else {
		l.f = os.NewFile(uintptr(fd), "gpio"+strconv.Itoa(p.Pin))
	}
	return l, nil
}

type lineaLinux struct {
	fd   int
	f    *os.File
	ev   chan gpioEvento
	once sync.Once
}

func (l *lineaLinux) Set(v int) error {
	vals := v2Values{Bits: uint64(v & 1), Mask: 1}
	return ioctl(l.fd, ioctlSetValues, unsafe.Pointer(&vals))
}

func (l *lineaLinux) Get() (int, error) {
	vals := v2Values{Mask: 1}
	if err := ioctl(l.fd, ioctlGetValues, unsafe.Pointer(&vals)); err != nil {
		return 0, err
	}
	return int(vals.Bits & 1), nil
}

func (l *lineaLinux) Eventos() <-chan gpioEvento {
	if l.ev == nil {
		return nil
	}
	return l.ev
}

func (l *lineaLinux) leer() {
	defer close(l.ev)
	sz := int(unsafe.Sizeof(v2Event{}))
	buf := make([]byte, sz*16)
	for {
		n, err := l.f.Read(buf)
		if err != nil {
			return
		}
		for i := 0; i+sz <= n; i += sz {
			e := (*v2Event)(unsafe.Pointer(&buf[i]))
			select {
			case l.ev <- gpioEvento{Subida: e.ID == gpioEventRising, Ts: time.Now().Unix()}:
			default: // si nadie lee (equipo saturado), se descartan: el estado se relee con Get
			}
		}
	}
}

func (l *lineaLinux) Cerrar() { l.once.Do(func() { _ = l.f.Close() }) }

// ---------- I2C ----------

func listarI2C() []int {
	paths, _ := filepath.Glob("/dev/i2c-*")
	out := []int{}
	for _, p := range paths {
		if n, err := strconv.Atoi(strings.TrimPrefix(p, "/dev/i2c-")); err == nil {
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return out
}

type busLinux struct {
	mu sync.Mutex
	f  *os.File
}

var (
	busesMu sync.Mutex
	busesAb = map[int]*busLinux{}
)

func abrirI2CReal(n int) (i2cBus, error) {
	busesMu.Lock()
	defer busesMu.Unlock()
	if b := busesAb[n]; b != nil {
		return b, nil
	}
	f, err := os.OpenFile(fmt.Sprintf("/dev/i2c-%d", n), os.O_RDWR, 0)
	if err != nil {
		return nil, fmt.Errorf("bus I2C %d no disponible (actívelo con raspi-config → Interface → I2C)", n)
	}
	b := &busLinux{f: f}
	busesAb[n] = b
	return b, nil
}

func (b *busLinux) Tx(addr uint16, w []byte, r []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	fd := int(b.f.Fd())
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), i2cSlave, uintptr(addr)); e != 0 {
		return e
	}
	if len(w) > 0 {
		if _, err := syscall.Write(fd, w); err != nil {
			return err
		}
	}
	if len(r) > 0 {
		n, err := syscall.Read(fd, r)
		if err != nil {
			return err
		}
		if n != len(r) {
			return errors.New("lectura I2C incompleta")
		}
	}
	return nil
}
