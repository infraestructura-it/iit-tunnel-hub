//go:build linux

package main

// Puerto serie en Linux (v1.7): adaptadores USB-RS485/RS232 (/dev/ttyUSB*, /dev/ttyACM*), el UART de la
// Raspberry (/dev/ttyAMA*, /dev/serial0) o los nombres estables de /dev/serial/by-id. Se configura con
// termios (modo crudo, 8 bits, paridad y bits de parada). Los adaptadores RS485 manejan solos el sentido
// de transmisión (half-duplex). Las lecturas usan plazos del runtime de Go (el descriptor es "pollable").

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

var baudios = map[int]uint32{
	1200: unix.B1200, 2400: unix.B2400, 4800: unix.B4800, 9600: unix.B9600, 19200: unix.B19200,
	38400: unix.B38400, 57600: unix.B57600, 115200: unix.B115200, 230400: unix.B230400, 460800: unix.B460800,
}

// abrirSerie abre y configura el puerto. paridad: N | E | O; datos 7 u 8; parada 1 o 2.
func abrirSerie(ruta string, baud int, paridad string, datos, parada int) (*os.File, error) {
	if err := rutaSerieValida(ruta); err != nil {
		return nil, err
	}
	b, ok := baudios[baud]
	if !ok {
		return nil, fmt.Errorf("velocidad no soportada: %d", baud)
	}
	f, err := os.OpenFile(ruta, os.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, fmt.Errorf("no se pudo abrir %s: %v", ruta, err)
	}
	fd := int(f.Fd())
	t, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("%s no es un puerto serie: %v", ruta, err)
	}
	// modo crudo
	t.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP | unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON | unix.IXOFF | unix.IXANY
	t.Oflag &^= unix.OPOST
	t.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	t.Cflag &^= unix.CSIZE | unix.PARENB | unix.PARODD | unix.CSTOPB | unix.CRTSCTS | unix.CBAUD
	t.Cflag |= unix.CREAD | unix.CLOCAL | b
	if datos == 7 {
		t.Cflag |= unix.CS7
	} else {
		t.Cflag |= unix.CS8
	}
	switch paridad {
	case "E":
		t.Cflag |= unix.PARENB
	case "O":
		t.Cflag |= unix.PARENB | unix.PARODD
	}
	if parada == 2 {
		t.Cflag |= unix.CSTOPB
	}
	t.Ispeed, t.Ospeed = b, b
	t.Cc[unix.VMIN], t.Cc[unix.VTIME] = 1, 0
	if err := unix.IoctlSetTermios(fd, unix.TCSETS, t); err != nil {
		f.Close()
		return nil, fmt.Errorf("no se pudo configurar %s: %v", ruta, err)
	}
	_ = unix.IoctlSetInt(fd, unix.TCFLSH, unix.TCIOFLUSH)
	return f, nil
}

// rutaSerieValida: solo dispositivos serie conocidos (nada de rutas arbitrarias).
func rutaSerieValida(ruta string) error {
	limpia := filepath.Clean(ruta)
	if limpia != ruta {
		return fmt.Errorf("ruta de puerto inválida: %s", ruta)
	}
	for _, pre := range []string{"/dev/ttyUSB", "/dev/ttyACM", "/dev/ttyAMA", "/dev/ttyS", "/dev/ttyXRUSB", "/dev/ttyCH343USB", "/dev/serial0", "/dev/serial1", "/dev/serial/by-id/", "/dev/serial/by-path/"} {
		if strings.HasPrefix(ruta, pre) {
			return nil
		}
	}
	if strings.HasPrefix(ruta, "/dev/pts/") && os.Getenv("IIT_AGENTE_SERIE_TEST") == "1" {
		return nil // pruebas: pseudo-terminales que simulan el bus
	}
	return fmt.Errorf("ruta de puerto no permitida: %s", ruta)
}

// puertosSerie lista los puertos presentes (con su nombre estable si lo hay).
func puertosSerie() []string {
	var out []string
	vistos := map[string]bool{}
	if ids, _ := filepath.Glob("/dev/serial/by-id/*"); len(ids) > 0 {
		for _, p := range ids {
			out = append(out, p)
			if real, err := filepath.EvalSymlinks(p); err == nil {
				vistos[real] = true
			}
		}
	}
	for _, pat := range []string{"/dev/ttyUSB*", "/dev/ttyACM*", "/dev/ttyAMA*", "/dev/ttyXRUSB*", "/dev/serial0"} {
		ms, _ := filepath.Glob(pat)
		for _, p := range ms {
			if real, err := filepath.EvalSymlinks(p); err == nil && vistos[real] && p != "/dev/serial0" {
				continue
			}
			out = append(out, p)
		}
	}
	sort.Strings(out)
	if len(out) > 16 {
		out = out[:16]
	}
	return out
}
