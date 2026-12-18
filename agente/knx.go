package main

// KNX (v1.8): túnel KNXnet/IP hacia la interfaz o el router IP de la sede (sin dependencias).
//
// Conexión de túnel en capa de enlace (CONNECT_REQUEST con HPAI 0.0.0.0:0, "modo NAT": la interfaz
// responde a la dirección de origen), latido CONNECTIONSTATE cada 60 s, TUNNELING_REQUEST/ACK con
// número de secuencia y cEMI L_Data (lectura, respuesta y escritura de direcciones de grupo).
// Los valores se convierten con su tipo de dato (DPT).

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	knxConnectReq   = 0x0205
	knxConnectResp  = 0x0206
	knxStateReq     = 0x0207
	knxStateResp    = 0x0208
	knxDisconReq    = 0x0209
	knxDisconResp   = 0x020A
	knxTunnelReq    = 0x0420
	knxTunnelAck    = 0x0421
	knxPuertoNormal = 3671
)

// ---------- direcciones ----------

// knxGA convierte "1/2/3" (3 niveles), "1/2" (2 niveles) o "1234" a la dirección de 16 bits.
func knxGA(s string) (uint16, error) {
	p := strings.Split(strings.TrimSpace(s), "/")
	n := make([]int, len(p))
	for i, x := range p {
		v, err := strconv.Atoi(x)
		if err != nil || v < 0 {
			return 0, fmt.Errorf("dirección de grupo inválida: %s", s)
		}
		n[i] = v
	}
	switch len(p) {
	case 3:
		if n[0] > 31 || n[1] > 7 || n[2] > 255 {
			break
		}
		return uint16(n[0]<<11 | n[1]<<8 | n[2]), nil
	case 2:
		if n[0] > 31 || n[1] > 2047 {
			break
		}
		return uint16(n[0]<<11 | n[1]), nil
	case 1:
		if n[0] > 65535 {
			break
		}
		return uint16(n[0]), nil
	}
	return 0, fmt.Errorf("dirección de grupo inválida: %s", s)
}

func knxGATexto(a uint16) string { return fmt.Sprintf("%d/%d/%d", a>>11, (a>>8)&7, a&0xFF) }
func knxIATexto(a uint16) string { return fmt.Sprintf("%d.%d.%d", a>>12, (a>>8)&0xF, a&0xFF) }

// ---------- tipos de dato (DPT) ----------

// knxDPT devuelve el tipo principal ("9.001" → 9) y el subtipo.
func knxDPT(dpt string) (int, int) {
	p := strings.SplitN(dpt, ".", 2)
	a, _ := strconv.Atoi(p[0])
	b := 0
	if len(p) == 2 {
		b, _ = strconv.Atoi(p[1])
	}
	return a, b
}

func knxF16(raw uint16) float64 {
	m := int(raw & 0x07FF)
	if raw&0x8000 != 0 {
		m -= 2048
	}
	e := int(raw>>11) & 0x0F
	return redondear4(0.01 * float64(m) * math.Pow(2, float64(e)))
}

func knxF16Codificar(v float64) (uint16, error) {
	if math.IsNaN(v) || v < -671088.64 || v > 670760.96 {
		return 0, errors.New("valor fuera del rango de DPT 9 (−671088,64 … 670760,96)")
	}
	m := math.Round(v * 100)
	e := 0
	for m < -2048 || m > 2047 {
		m = math.Round(v * 100 / math.Pow(2, float64(e+1)))
		e++
		if e > 15 {
			return 0, errors.New("valor fuera de rango")
		}
	}
	mi := int(m)
	var raw uint16
	if mi < 0 {
		raw = 0x8000 | uint16(mi+2048)&0x07FF
	} else {
		raw = uint16(mi) & 0x07FF
	}
	return raw | uint16(e)<<11, nil
}

// knxDecodificar: valor numérico del telegrama según el DPT. corto = dato de 6 bits en el APCI.
func knxDecodificar(dpt string, corto bool, pequeno byte, datos []byte) (float64, error) {
	t, sub := knxDPT(dpt)
	switch t {
	case 1:
		return float64(pequeno & 1), nil
	case 2, 3:
		return float64(pequeno & 0x0F), nil
	}
	if corto {
		return float64(pequeno), nil // equipos que mandan valores chicos en 6 bits
	}
	need := map[int]int{5: 1, 6: 1, 17: 1, 18: 1, 20: 1, 7: 2, 8: 2, 9: 2, 12: 4, 13: 4, 14: 4}[t]
	if need == 0 {
		return 0, fmt.Errorf("DPT %s no soportado", dpt)
	}
	if len(datos) < need {
		return 0, fmt.Errorf("dato corto para DPT %s", dpt)
	}
	d := datos[:need]
	switch t {
	case 5:
		switch sub {
		case 1:
			return math.Round(float64(d[0])*1000/255) / 10, nil // a 0,1 %
		case 3:
			return math.Round(float64(d[0])*3600/255) / 10, nil
		}
		return float64(d[0]), nil
	case 6:
		return float64(int8(d[0])), nil
	case 17:
		return float64(d[0] & 0x3F), nil
	case 18, 20:
		return float64(d[0]), nil
	case 7:
		return float64(binary.BigEndian.Uint16(d)), nil
	case 8:
		return float64(int16(binary.BigEndian.Uint16(d))), nil
	case 9:
		return knxF16(binary.BigEndian.Uint16(d)), nil
	case 12:
		return float64(binary.BigEndian.Uint32(d)), nil
	case 13:
		return float64(int32(binary.BigEndian.Uint32(d))), nil
	case 14:
		f := float64(math.Float32frombits(binary.BigEndian.Uint32(d)))
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, errors.New("valor no numérico")
		}
		return redondear4(f), nil
	}
	return 0, fmt.Errorf("DPT %s no soportado", dpt)
}

// knxCodificar: arma el dato para escribir. Devuelve (corto, dato de 6 bits, bytes).
func knxCodificar(dpt string, v float64) (bool, byte, []byte, error) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return false, 0, nil, errors.New("valor inválido")
	}
	t, sub := knxDPT(dpt)
	entero := func(min, max float64) (int64, error) {
		if v != math.Trunc(v) || v < min || v > max {
			return 0, fmt.Errorf("DPT %s: entero entre %v y %v", dpt, min, max)
		}
		return int64(v), nil
	}
	switch t {
	case 1:
		if v != 0 && v != 1 {
			return false, 0, nil, errors.New("DPT 1: 0 o 1")
		}
		return true, byte(v), nil, nil
	case 3:
		n, err := entero(0, 15)
		return true, byte(n), nil, err
	case 5:
		switch sub {
		case 1:
			if v < 0 || v > 100 {
				return false, 0, nil, errors.New("DPT 5.001: porcentaje entre 0 y 100")
			}
			return false, 0, []byte{byte(math.Round(v * 255 / 100))}, nil
		case 3:
			if v < 0 || v > 360 {
				return false, 0, nil, errors.New("DPT 5.003: ángulo entre 0 y 360")
			}
			return false, 0, []byte{byte(math.Round(v * 255 / 360))}, nil
		}
		n, err := entero(0, 255)
		return false, 0, []byte{byte(n)}, err
	case 6:
		n, err := entero(-128, 127)
		return false, 0, []byte{byte(int8(n))}, err
	case 17:
		n, err := entero(0, 63)
		return false, 0, []byte{byte(n)}, err
	case 18, 20:
		n, err := entero(0, 255)
		return false, 0, []byte{byte(n)}, err
	case 7:
		n, err := entero(0, 65535)
		b := make([]byte, 2)
		binary.BigEndian.PutUint16(b, uint16(n))
		return false, 0, b, err
	case 8:
		n, err := entero(-32768, 32767)
		b := make([]byte, 2)
		binary.BigEndian.PutUint16(b, uint16(int16(n)))
		return false, 0, b, err
	case 9:
		raw, err := knxF16Codificar(v)
		return false, 0, []byte{byte(raw >> 8), byte(raw)}, err
	case 12:
		n, err := entero(0, 4294967295)
		b := make([]byte, 4)
		binary.BigEndian.PutUint32(b, uint32(n))
		return false, 0, b, err
	case 13:
		n, err := entero(-2147483648, 2147483647)
		b := make([]byte, 4)
		binary.BigEndian.PutUint32(b, uint32(int32(n)))
		return false, 0, b, err
	case 14:
		b := make([]byte, 4)
		binary.BigEndian.PutUint32(b, math.Float32bits(float32(v)))
		return false, 0, b, nil
	}
	return false, 0, nil, fmt.Errorf("DPT %s no soportado para escribir", dpt)
}

// ---------- telegramas ----------

type knxTelegrama struct {
	Codigo  byte // 0x29 indicación · 0x2E confirmación
	Src     uint16
	Dst     uint16
	Grupo   bool
	APCI    int // 0 leer · 1 respuesta · 2 escribir
	Corto   bool
	Pequeno byte
	Datos   []byte
	Error   bool // confirmación negativa
}

func (t knxTelegrama) tipo() string {
	switch t.APCI {
	case 0:
		return "leer"
	case 1:
		return "respuesta"
	case 2:
		return "escribir"
	}
	return "otro"
}

func (t knxTelegrama) hex() string {
	if t.Corto {
		return fmt.Sprintf("%02X", t.Pequeno)
	}
	return strings.ToUpper(hex.EncodeToString(t.Datos))
}

func knxParseCEMI(b []byte) (knxTelegrama, bool) {
	if len(b) < 2 {
		return knxTelegrama{}, false
	}
	t := knxTelegrama{Codigo: b[0]}
	if t.Codigo != 0x29 && t.Codigo != 0x2E && t.Codigo != 0x11 {
		return t, false
	}
	i := 2 + int(b[1])
	if i+7 > len(b) {
		return t, false
	}
	ctrl1, ctrl2 := b[i], b[i+1]
	t.Error = ctrl1&0x01 != 0
	t.Grupo = ctrl2&0x80 != 0
	t.Src = binary.BigEndian.Uint16(b[i+2:])
	t.Dst = binary.BigEndian.Uint16(b[i+4:])
	l := int(b[i+6])
	i += 7
	if l < 1 || i+1+l > len(b) {
		return t, false
	}
	tpci, apci := b[i], b[i+1]
	t.APCI = int(tpci&0x03)<<2 | int(apci>>6)
	if l == 1 {
		t.Corto, t.Pequeno = true, apci&0x3F
	} else {
		t.Datos = append([]byte(nil), b[i+2:i+1+l]...)
	}
	return t, true
}

func knxCEMI(dst uint16, apci int, corto bool, pequeno byte, datos []byte) []byte {
	l := 1
	if !corto {
		l += len(datos)
	}
	b := []byte{0x11, 0, 0xBC, 0xE0, 0, 0, byte(dst >> 8), byte(dst), byte(l), byte(apci >> 2 & 0x03), byte(apci&0x03) << 6}
	if corto {
		b[10] |= pequeno & 0x3F
	} else {
		b = append(b, datos...)
	}
	return b
}

func knxCabecera(servicio uint16, cuerpo []byte) []byte {
	n := 6 + len(cuerpo)
	b := []byte{0x06, 0x10, byte(servicio >> 8), byte(servicio), byte(n >> 8), byte(n)}
	return append(b, cuerpo...)
}

var knxHPAINAT = []byte{0x08, 0x01, 0, 0, 0, 0, 0, 0}

var knxEstados = map[byte]string{
	0x22: "la interfaz no acepta ese tipo de conexión", 0x23: "opción de conexión no soportada",
	0x24: "la interfaz no tiene túneles libres (cierre otras conexiones, p. ej. ETS)", 0x29: "la interfaz no soporta túnel en capa de enlace",
	0x21: "canal de conexión desconocido", 0x26: "error de datos de conexión", 0x27: "error en la conexión KNX",
}

func knxEstadoTexto(s byte) string {
	if t, ok := knxEstados[s]; ok {
		return t
	}
	return fmt.Sprintf("la interfaz rechazó la conexión (estado 0x%02X)", s)
}

// ---------- túnel ----------

type knxTunel struct {
	dir     string
	conn    *net.UDPConn
	canal   byte
	ia      uint16
	wmu     sync.Mutex // un envío a la vez
	mu      sync.Mutex
	seqTx   byte
	seqRx   byte
	acks    chan byte
	cons    chan knxTelegrama
	estado  chan byte
	onTg    func(knxTelegrama)
	cerrado chan struct{}
	err     error
	unaVez  sync.Once
}

// conectarKNX abre el túnel; onTg recibe cada telegrama del bus.
func conectarKNX(host string, puerto int, onTg func(knxTelegrama)) (*knxTunel, error) {
	if puerto <= 0 {
		puerto = knxPuertoNormal
	}
	if err := hostLocal(host); err != nil {
		return nil, err
	}
	dir := net.JoinHostPort(host, strconv.Itoa(puerto))
	ra, err := net.ResolveUDPAddr("udp4", dir)
	if err != nil {
		return nil, fmt.Errorf("no se pudo resolver %s", host)
	}
	conn, err := net.DialUDP("udp4", nil, ra)
	if err != nil {
		return nil, fmt.Errorf("no se pudo abrir UDP hacia %s: %v", dir, err)
	}
	t := &knxTunel{dir: dir, conn: conn, acks: make(chan byte, 8), cons: make(chan knxTelegrama, 8), estado: make(chan byte, 2), onTg: onTg, cerrado: make(chan struct{})}
	cuerpo := append(append(append([]byte{}, knxHPAINAT...), knxHPAINAT...), 0x04, 0x04, 0x02, 0x00)
	buf := make([]byte, 600)
	var resp []byte
	for intento := 0; intento < 2 && resp == nil; intento++ {
		conn.Write(knxCabecera(knxConnectReq, cuerpo))
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		for {
			n, err := conn.Read(buf)
			if err != nil {
				break
			}
			if n >= 8 && binary.BigEndian.Uint16(buf[2:]) == knxConnectResp {
				resp = append([]byte(nil), buf[:n]...)
				break
			}
		}
	}
	conn.SetReadDeadline(time.Time{})
	if resp == nil {
		conn.Close()
		return nil, fmt.Errorf("la interfaz KNX %s no respondió (revise IP, puerto 3671 y que sea KNXnet/IP con túnel)", dir)
	}
	if resp[7] != 0 {
		conn.Close()
		return nil, errors.New("KNX: " + knxEstadoTexto(resp[7]))
	}
	t.canal = resp[6]
	if len(resp) >= 20 && resp[16] == 4 { // CRD: dirección individual asignada al túnel
		t.ia = binary.BigEndian.Uint16(resp[18:])
	}
	go t.recibir()
	go t.latido()
	return t, nil
}

func (t *knxTunel) cerrar(motivo error) {
	t.unaVez.Do(func() {
		t.mu.Lock()
		t.err = motivo
		t.mu.Unlock()
		close(t.cerrado)
		body := append([]byte{t.canal, 0}, knxHPAINAT...)
		t.conn.Write(knxCabecera(knxDisconReq, body))
		t.conn.Close()
	})
}

func (t *knxTunel) Close() error { t.cerrar(errors.New("túnel cerrado")); return nil }

func (t *knxTunel) motivo() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.err
}

func (t *knxTunel) recibir() {
	buf := make([]byte, 600)
	for {
		n, err := t.conn.Read(buf)
		if err != nil {
			t.cerrar(fmt.Errorf("se perdió la conexión con la interfaz KNX: %v", err))
			return
		}
		if n < 6 || buf[0] != 0x06 || buf[1] != 0x10 {
			continue
		}
		b := buf[:n]
		switch binary.BigEndian.Uint16(b[2:]) {
		case knxTunnelReq:
			if n < 10 || b[6] != 4 || b[7] != t.canal {
				continue
			}
			seq := b[8]
			t.conn.Write(knxCabecera(knxTunnelAck, []byte{4, t.canal, seq, 0}))
			t.mu.Lock()
			nuevo := seq == t.seqRx
			if nuevo {
				t.seqRx++
			}
			t.mu.Unlock()
			if !nuevo { // repetido: ya se confirmó arriba
				continue
			}
			tg, ok := knxParseCEMI(b[10:])
			if !ok {
				continue
			}
			if tg.Codigo == 0x2E {
				select {
				case t.cons <- tg:
				default:
				}
				continue
			}
			if tg.Codigo == 0x29 && t.onTg != nil {
				t.onTg(tg)
			}
		case knxTunnelAck:
			if n >= 10 && b[7] == t.canal {
				select {
				case t.acks <- b[8]:
				default:
				}
			}
		case knxStateResp:
			if n >= 8 && b[6] == t.canal {
				select {
				case t.estado <- b[7]:
				default:
				}
			}
		case knxDisconReq:
			if n >= 8 && b[6] == t.canal {
				t.conn.Write(knxCabecera(knxDisconResp, []byte{t.canal, 0}))
				t.cerrar(errors.New("la interfaz KNX cerró el túnel"))
				return
			}
		}
	}
}

// latido: CONNECTIONSTATE cada 60 s; tres sin respuesta ⇒ el túnel se da por perdido.
func (t *knxTunel) latido() {
	for {
		select {
		case <-t.cerrado:
			return
		case <-time.After(60 * time.Second):
		}
		ok := false
		for i := 0; i < 3 && !ok; i++ {
			t.conn.Write(knxCabecera(knxStateReq, append([]byte{t.canal, 0}, knxHPAINAT...)))
			select {
			case st := <-t.estado:
				if st != 0 {
					t.cerrar(errors.New("KNX: " + knxEstadoTexto(st)))
					return
				}
				ok = true
			case <-time.After(10 * time.Second):
			case <-t.cerrado:
				return
			}
		}
		if !ok {
			t.cerrar(errors.New("la interfaz KNX dejó de responder"))
			return
		}
	}
}

// enviar manda un telegrama de grupo y espera el ACK del túnel y la confirmación del bus.
func (t *knxTunel) enviar(dst uint16, apci int, corto bool, pequeno byte, datos []byte) error {
	t.wmu.Lock()
	defer t.wmu.Unlock()
	select {
	case <-t.cerrado:
		if e := t.motivo(); e != nil {
			return e
		}
		return errors.New("túnel KNX cerrado")
	default:
	}
	for len(t.cons) > 0 {
		<-t.cons
	}
	t.mu.Lock()
	seq := t.seqTx
	t.mu.Unlock()
	cemi := knxCEMI(dst, apci, corto, pequeno, datos)
	trama := knxCabecera(knxTunnelReq, append([]byte{4, t.canal, seq, 0}, cemi...))
	confirmado := false
	for intento := 0; intento < 2 && !confirmado; intento++ {
		t.conn.Write(trama)
		limite := time.After(time.Second)
	espera:
		for {
			select {
			case s := <-t.acks:
				if s == seq {
					confirmado = true
					break espera
				}
			case <-limite:
				break espera
			case <-t.cerrado:
				return errors.New("túnel KNX cerrado")
			}
		}
	}
	if !confirmado {
		t.cerrar(errors.New("la interfaz KNX no confirmó el envío"))
		return errors.New("la interfaz KNX no confirmó el envío")
	}
	t.mu.Lock()
	t.seqTx++
	t.mu.Unlock()
	select {
	case c := <-t.cons:
		if c.Error {
			return errors.New("el bus KNX no confirmó el telegrama (¿hay un equipo con esa dirección?)")
		}
	case <-time.After(2 * time.Second):
		// algunas interfaces no mandan confirmación: el ACK del túnel alcanza
	}
	return nil
}
