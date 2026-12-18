package main

// Telnet (v1.7): cliente con la negociación mínima (eco y supresión de go-ahead del servidor; todo lo demás
// se rechaza) para la terminal en el navegador y las consultas automáticas (entrar, mandar comandos y sacar
// números de la respuesta con expresiones regulares). Solo hacia direcciones de la red local de la sede.

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	tIAC    = 255
	tDONT   = 254
	tDO     = 253
	tWONT   = 252
	tWILL   = 251
	tSB     = 250
	tSE     = 240
	optEcho = 1
	optSGA  = 3
)

// hostLocal resuelve el destino y exige que TODAS sus direcciones sean de la red local
// (privadas, enlace local, CGNAT/ZeroTier o el propio equipo).
func hostLocal(host string) error {
	if host == "" || len(host) > 253 {
		return errors.New("destino inválido")
	}
	ips, err := net.LookupIP(host)
	if err != nil || len(ips) == 0 {
		return fmt.Errorf("no se pudo resolver %s", host)
	}
	_, cgnat, _ := net.ParseCIDR("100.64.0.0/10")
	for _, ip := range ips {
		if !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || cgnat.Contains(ip)) {
			return fmt.Errorf("%s (%s) no es una dirección de la red local de la sede", host, ip)
		}
	}
	return nil
}

type telnetConn struct {
	c      net.Conn
	r      *bufio.Reader
	wmu    sync.Mutex
	estado int // 0 datos · 1 tras IAC · 2 tras DO/DONT/WILL/WONT · 3 en SB · 4 IAC dentro de SB
	verbo  byte
}

func dialTelnet(host string, puerto int, timeout time.Duration) (*telnetConn, error) {
	if puerto < 1 || puerto > 65535 {
		return nil, errors.New("puerto inválido")
	}
	if err := hostLocal(host); err != nil {
		return nil, err
	}
	c, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(puerto)), timeout)
	if err != nil {
		return nil, fmt.Errorf("no se pudo conectar a %s:%d: %v", host, puerto, err)
	}
	return &telnetConn{c: c, r: bufio.NewReaderSize(c, 4096)}, nil
}

func (t *telnetConn) Close() error { return t.c.Close() }

func (t *telnetConn) responder(verbo, opt byte) {
	var r byte
	switch verbo {
	case tDO:
		r = tWONT // no ofrecemos ninguna opción propia
	case tWILL:
		if opt == optEcho || opt == optSGA {
			r = tDO
		} else {
			r = tDONT
		}
	default:
		return // DONT/WONT: nada que contestar
	}
	t.wmu.Lock()
	_, _ = t.c.Write([]byte{tIAC, r, opt})
	t.wmu.Unlock()
}

// Read devuelve solo datos (la negociación se contesta y se descarta).
func (t *telnetConn) Read(p []byte) (int, error) {
	n := 0
	for n == 0 {
		b, err := t.r.ReadByte() // espera al menos un byte (o el plazo)
		if err != nil {
			return n, err
		}
		t.procesar(b, p, &n)
		for n < len(p) && t.r.Buffered() > 0 {
			b, _ = t.r.ReadByte()
			t.procesar(b, p, &n)
		}
	}
	return n, nil
}

func (t *telnetConn) procesar(b byte, p []byte, n *int) {
	switch t.estado {
	case 0:
		if b == tIAC {
			t.estado = 1
		} else {
			p[*n] = b
			*n++
		}
	case 1:
		switch b {
		case tIAC:
			p[*n] = tIAC
			*n++
			t.estado = 0
		case tDO, tDONT, tWILL, tWONT:
			t.verbo, t.estado = b, 2
		case tSB:
			t.estado = 3
		default:
			t.estado = 0 // NOP, GA, etc.
		}
	case 2:
		t.responder(t.verbo, b)
		t.estado = 0
	case 3:
		if b == tIAC {
			t.estado = 4
		}
	case 4:
		if b == tSE {
			t.estado = 0
		} else {
			t.estado = 3
		}
	}
}

// Write duplica los 0xFF de los datos (IAC IAC).
func (t *telnetConn) Write(p []byte) (int, error) {
	out := make([]byte, 0, len(p)+4)
	for _, b := range p {
		out = append(out, b)
		if b == tIAC {
			out = append(out, tIAC)
		}
	}
	t.wmu.Lock()
	defer t.wmu.Unlock()
	if _, err := t.c.Write(out); err != nil {
		return 0, err
	}
	return len(p), nil
}

// leerHasta lee hasta que no llega nada durante `quieto` (o se cumple `max`) y devuelve el texto.
func (t *telnetConn) leerHasta(quieto, max time.Duration) string {
	var sb strings.Builder
	buf := make([]byte, 2048)
	fin := time.Now().Add(max)
	for time.Now().Before(fin) && sb.Len() < 256*1024 {
		lim := time.Now().Add(quieto)
		if lim.After(fin) {
			lim = fin
		}
		_ = t.c.SetReadDeadline(lim)
		n, err := t.Read(buf)
		sb.Write(buf[:n])
		if err != nil {
			break
		}
	}
	_ = t.c.SetReadDeadline(time.Time{})
	return sb.String()
}

// ---------- consultas automáticas ----------

type patronCfg struct {
	Clave  string  `json:"clave"`
	Regex  string  `json:"regex"`
	Escala float64 `json:"escala"`
}

type consultaCfg struct {
	ID        string      `json:"id"`
	Host      string      `json:"host"`
	Puerto    int         `json:"puerto"`
	Usuario   string      `json:"usuario"`
	Clave     string      `json:"clave"`
	Comandos  []string    `json:"comandos"`
	Patrones  []patronCfg `json:"patrones"`
	Intervalo int         `json:"intervalo"`
}

var reLogin = regexp.MustCompile(`(?i)(login|username|user name|usuario|user)\s*:\s*$`)
var rePass = regexp.MustCompile(`(?i)(password|contrase[ñn]a|clave)\s*:\s*$`)

// numero saca el primer número de un texto ("1.234,5" o "1234.5" o "-3").
func numero(s string) (float64, bool) {
	s = strings.TrimSpace(s)
	if strings.Count(s, ",") == 1 && !strings.Contains(s, ".") {
		s = strings.Replace(s, ",", ".", 1)
	} else {
		s = strings.ReplaceAll(s, ",", "")
	}
	v, err := strconv.ParseFloat(s, 64)
	return v, err == nil
}

// ejecutarConsulta entra al equipo, manda los comandos y aplica los patrones a la salida completa.
func ejecutarConsulta(q consultaCfg) (map[string]float64, string, error) {
	t, err := dialTelnet(q.Host, q.Puerto, 8*time.Second)
	if err != nil {
		return nil, "", err
	}
	defer t.Close()
	salida := t.leerHasta(1200*time.Millisecond, 8*time.Second)
	fin := strings.TrimRight(salida, " \r\n")
	if reLogin.MatchString(fin) {
		if q.Usuario == "" {
			return nil, "", errors.New("el equipo pide usuario y la consulta no tiene")
		}
		_, _ = t.Write([]byte(q.Usuario + "\r\n"))
		salida = t.leerHasta(1200*time.Millisecond, 8*time.Second)
		fin = strings.TrimRight(salida, " \r\n")
	}
	if rePass.MatchString(fin) {
		_, _ = t.Write([]byte(q.Clave + "\r\n"))
		salida = t.leerHasta(1500*time.Millisecond, 8*time.Second)
		if reLogin.MatchString(strings.TrimRight(salida, " \r\n")) || strings.Contains(strings.ToLower(salida), "incorrect") || strings.Contains(strings.ToLower(salida), "failed") {
			return nil, "", errors.New("usuario o clave rechazados por el equipo")
		}
	}
	var todo strings.Builder
	for _, c := range q.Comandos {
		_, _ = t.Write([]byte(c + "\r\n"))
		todo.WriteString(t.leerHasta(1000*time.Millisecond, 10*time.Second))
	}
	_, _ = t.Write([]byte("exit\r\n"))
	texto := todo.String()
	vals := map[string]float64{}
	var faltan []string
	for _, p := range q.Patrones {
		re, err := regexp.Compile(p.Regex)
		if err != nil {
			faltan = append(faltan, p.Clave+" (regex inválida)")
			continue
		}
		m := re.FindStringSubmatch(texto)
		if len(m) < 2 {
			faltan = append(faltan, p.Clave)
			continue
		}
		v, ok := numero(m[1])
		if !ok {
			faltan = append(faltan, p.Clave+" (no es número)")
			continue
		}
		if p.Escala != 0 {
			v *= p.Escala
		}
		vals[p.Clave] = redondear4(v)
	}
	aviso := ""
	if len(faltan) > 0 {
		aviso = "sin coincidencia: " + strings.Join(faltan, ", ")
	}
	return vals, aviso, nil
}
