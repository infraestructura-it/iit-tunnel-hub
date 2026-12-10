package main

// Sensores de la Raspberry para el módulo Control: DS18B20 (1-Wire, vía el driver w1 del kernel) y
// SHT3x, BME280/BMP280 y BH1750 (I2C). Lecturas en unidades del panel: °C, %, hPa, lx.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func (g *gpioCtl) leerSensor(s sensorCfg) (map[string]float64, error) {
	switch s.Tipo {
	case "ds18b20":
		if g.w1 == nil {
			return nil, errors.New("sin bus 1-Wire")
		}
		t, err := g.w1.Leer(s.Dir)
		if err != nil {
			return nil, err
		}
		return map[string]float64{"temperatura": redondear(t)}, nil
	case "sht3x", "bme280", "bh1750":
		addr, err := parseDirI2C(s.Dir)
		if err != nil {
			return nil, err
		}
		n := s.Bus
		if n == 0 {
			n = 1
		}
		bus, err := g.buses(n)
		if err != nil {
			return nil, err
		}
		switch s.Tipo {
		case "sht3x":
			return leerSHT3x(bus, addr)
		case "bme280":
			return leerBME280(bus, addr)
		default:
			return leerBH1750(bus, addr)
		}
	}
	return nil, fmt.Errorf("tipo de sensor desconocido: %s", s.Tipo)
}

func parseDirI2C(s string) (uint16, error) {
	v, err := strconv.ParseUint(strings.TrimSpace(s), 0, 8)
	if err != nil || v < 0x03 || v > 0x77 {
		return 0, fmt.Errorf("dirección I2C inválida: %q", s)
	}
	return uint16(v), nil
}

// ---------- 1-Wire (driver w1-gpio del kernel) ----------

type w1Sistema struct{ dir string }

// familias de sensores de temperatura: 10 (DS18S20), 22 (DS1822), 28 (DS18B20), 3b (MAX31850), 42 (DS28EA00)
var familiasTemp = []string{"10-", "22-", "28-", "3b-", "42-"}

func (w w1Sistema) Listar() []string {
	out := []string{}
	ents, _ := os.ReadDir(w.dir)
	for _, e := range ents {
		for _, f := range familiasTemp {
			if strings.HasPrefix(e.Name(), f) {
				out = append(out, e.Name())
			}
		}
	}
	return out
}

func (w w1Sistema) Leer(id string) (float64, error) {
	if strings.ContainsAny(id, "/\\") || id == "" || id == "." || id == ".." {
		return 0, errors.New("id 1-Wire inválido")
	}
	base := filepath.Join(w.dir, id)
	// kernels recientes: "temperature" en milésimas de grado
	if b, err := os.ReadFile(filepath.Join(base, "temperature")); err == nil {
		if v, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64); err == nil {
			return v / 1000, nil
		}
	}
	b, err := os.ReadFile(filepath.Join(base, "w1_slave"))
	if err != nil {
		return 0, fmt.Errorf("sensor %s no encontrado (¿1-Wire activo y cableado?)", id)
	}
	return parseW1Slave(string(b))
}

// parseW1Slave: "… crc=xx YES\n… t=21437"
func parseW1Slave(s string) (float64, error) {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	if len(lines) < 2 || !strings.HasSuffix(strings.TrimSpace(lines[0]), "YES") {
		return 0, errors.New("lectura 1-Wire con CRC inválido")
	}
	i := strings.Index(lines[1], "t=")
	if i < 0 {
		return 0, errors.New("lectura 1-Wire sin temperatura")
	}
	v, err := strconv.ParseFloat(strings.TrimSpace(lines[1][i+2:]), 64)
	if err != nil {
		return 0, err
	}
	if v == 85000 { // valor de encendido del DS18B20: lectura no válida
		return 0, errors.New("el sensor devolvió 85 °C (lectura de encendido)")
	}
	return v / 1000, nil
}

// ---------- SHT3x (Sensirion) ----------

// crc8Sensirion: polinomio 0x31, valor inicial 0xFF
func crc8Sensirion(b []byte) byte {
	crc := byte(0xFF)
	for _, x := range b {
		crc ^= x
		for i := 0; i < 8; i++ {
			if crc&0x80 != 0 {
				crc = crc<<1 ^ 0x31
			} else {
				crc <<= 1
			}
		}
	}
	return crc
}

func leerSHT3x(bus i2cBus, addr uint16) (map[string]float64, error) {
	if err := bus.Tx(addr, []byte{0x24, 0x00}, nil); err != nil { // alta repetibilidad, sin clock stretching
		return nil, fmt.Errorf("SHT3x no responde en 0x%02x", addr)
	}
	time.Sleep(20 * time.Millisecond)
	r := make([]byte, 6)
	if err := bus.Tx(addr, nil, r); err != nil {
		return nil, err
	}
	if crc8Sensirion(r[0:2]) != r[2] || crc8Sensirion(r[3:5]) != r[5] {
		return nil, errors.New("SHT3x: CRC inválido")
	}
	t := -45 + 175*float64(uint16(r[0])<<8|uint16(r[1]))/65535
	h := 100 * float64(uint16(r[3])<<8|uint16(r[4])) / 65535
	return map[string]float64{"temperatura": redondear(t), "humedad": redondear(h)}, nil
}

// ---------- BME280 / BMP280 (Bosch) ----------

type bmeCal struct {
	T1                             uint16
	T2, T3                         int16
	P1                             uint16
	P2, P3, P4, P5, P6, P7, P8, P9 int16
	H1, H3                         uint8
	H2, H4, H5                     int16
	H6                             int8
}

func u16le(b []byte) uint16 { return uint16(b[0]) | uint16(b[1])<<8 }

func parseBmeCal(a []byte, h []byte) bmeCal {
	c := bmeCal{T1: u16le(a[0:]), T2: int16(u16le(a[2:])), T3: int16(u16le(a[4:])), P1: u16le(a[6:])}
	ps := []*int16{&c.P2, &c.P3, &c.P4, &c.P5, &c.P6, &c.P7, &c.P8, &c.P9}
	for i, p := range ps {
		*p = int16(u16le(a[8+2*i:]))
	}
	if len(a) > 25 {
		c.H1 = a[25]
	}
	if len(h) >= 7 {
		c.H2 = int16(u16le(h[0:]))
		c.H3 = h[2]
		c.H4 = int16(int8(h[3]))<<4 | int16(h[4]&0x0F)
		c.H5 = int16(int8(h[5]))<<4 | int16(h[4]>>4)
		c.H6 = int8(h[6])
	}
	return c
}

// Fórmulas enteras de la hoja de datos de Bosch (BME280, sección 4.2.3), con todos los paréntesis de C
// (en Go << y >> tienen la precedencia de *, no la de C)
func bmeTemp(adc int32, c bmeCal) (float64, int32) {
	t1, t2, t3 := int32(c.T1), int32(c.T2), int32(c.T3)
	v1 := (((adc >> 3) - (t1 << 1)) * t2) >> 11
	v2 := (((((adc >> 4) - t1) * ((adc >> 4) - t1)) >> 12) * t3) >> 14
	fine := v1 + v2
	return float64((fine*5+128)>>8) / 100, fine
}

func bmePresion(adc int32, fine int32, c bmeCal) float64 { // Pa
	v1 := int64(fine) - 128000
	v2 := v1 * v1 * int64(c.P6)
	v2 = v2 + ((v1 * int64(c.P5)) << 17)
	v2 = v2 + (int64(c.P4) << 35)
	v1 = ((v1 * v1 * int64(c.P3)) >> 8) + ((v1 * int64(c.P2)) << 12)
	v1 = (((int64(1) << 47) + v1) * int64(c.P1)) >> 33
	if v1 == 0 {
		return 0
	}
	p := int64(1048576) - int64(adc)
	p = (((p << 31) - v2) * 3125) / v1
	v1 = (int64(c.P9) * (p >> 13) * (p >> 13)) >> 25
	v2 = (int64(c.P8) * p) >> 19
	p = ((p + v1 + v2) >> 8) + (int64(c.P7) << 4)
	return float64(p) / 256
}

func bmeHumedad(adc int32, fine int32, c bmeCal) float64 {
	h1, h2, h3, h4, h5, h6 := int32(c.H1), int32(c.H2), int32(c.H3), int32(c.H4), int32(c.H5), int32(c.H6)
	v := fine - 76800
	v = ((((adc << 14) - (h4 << 20) - (h5 * v)) + 16384) >> 15) *
		(((((((v*h6)>>10)*(((v*h3)>>11)+32768))>>10)+2097152)*h2 + 8192) >> 14)
	v = v - (((((v >> 15) * (v >> 15)) >> 7) * h1) >> 4)
	if v < 0 {
		v = 0
	}
	if v > 419430400 {
		v = 419430400
	}
	return float64(v>>12) / 1024
}

func leerBME280(bus i2cBus, addr uint16) (map[string]float64, error) {
	id := make([]byte, 1)
	if err := bus.Tx(addr, []byte{0xD0}, id); err != nil {
		return nil, fmt.Errorf("BME280 no responde en 0x%02x", addr)
	}
	conHumedad := id[0] == 0x60
	if !conHumedad && id[0] != 0x58 {
		return nil, fmt.Errorf("0x%02x no es un BME280/BMP280 (id 0x%02x)", addr, id[0])
	}
	a := make([]byte, 26)
	if err := bus.Tx(addr, []byte{0x88}, a); err != nil {
		return nil, err
	}
	h := make([]byte, 7)
	if conHumedad {
		if err := bus.Tx(addr, []byte{0xE1}, h); err != nil {
			return nil, err
		}
		if err := bus.Tx(addr, []byte{0xF2, 0x01}, nil); err != nil { // humedad x1
			return nil, err
		}
	}
	if err := bus.Tx(addr, []byte{0xF4, 0x25}, nil); err != nil { // temp x1, presión x1, modo forzado
		return nil, err
	}
	time.Sleep(12 * time.Millisecond)
	d := make([]byte, 8)
	if err := bus.Tx(addr, []byte{0xF7}, d); err != nil {
		return nil, err
	}
	c := parseBmeCal(a, h)
	adcP := int32(d[0])<<12 | int32(d[1])<<4 | int32(d[2])>>4
	adcT := int32(d[3])<<12 | int32(d[4])<<4 | int32(d[5])>>4
	t, fine := bmeTemp(adcT, c)
	out := map[string]float64{"temperatura": redondear(t), "presion": redondear(bmePresion(adcP, fine, c) / 100)}
	if conHumedad {
		out["humedad"] = redondear(bmeHumedad(int32(d[6])<<8|int32(d[7]), fine, c))
	}
	return out, nil
}

// ---------- BH1750 (luz) ----------

func leerBH1750(bus i2cBus, addr uint16) (map[string]float64, error) {
	if err := bus.Tx(addr, []byte{0x20}, nil); err != nil { // una medición, alta resolución
		return nil, fmt.Errorf("BH1750 no responde en 0x%02x", addr)
	}
	time.Sleep(180 * time.Millisecond)
	r := make([]byte, 2)
	if err := bus.Tx(addr, nil, r); err != nil {
		return nil, err
	}
	return map[string]float64{"luz": redondear(float64(uint16(r[0])<<8|uint16(r[1])) / 1.2)}, nil
}
