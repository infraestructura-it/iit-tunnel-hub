package main

// BACnet/IP (v1.8): cliente mínimo para la red local de la sede (sin dependencias).
//
// Servicios: Who-Is / I-Am (descubrir), ReadProperty (leer Present_Value, Object_List, Object_Name y
// Units), WriteProperty con prioridad (escribir o liberar con NULL) y SubscribeCOV sin confirmación
// (cambios de valor). Sin segmentación: las listas grandes se leen elemento por elemento.
// Solo BACnet/IP en la misma red (sin enrutadores BACnet ni BBMD).

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	bacPuertoEstandar = 47808

	bacPropObjectList   = 76
	bacPropObjectName   = 77
	bacPropPresentValue = 85
	bacPropUnits        = 117

	bacSvcSubscribeCOV  = 5
	bacSvcReadProperty  = 12
	bacSvcWriteProperty = 15
)

// Tipos de objeto que entiende el hub (abreviatura ↔ número de la norma).
var bacTipos = map[string]uint32{"ai": 0, "ao": 1, "av": 2, "bi": 3, "bo": 4, "bv": 5, "device": 8, "msi": 13, "mso": 14, "msv": 19}

func bacTipoNombre(n uint32) string {
	for k, v := range bacTipos {
		if v == n {
			return k
		}
	}
	return ""
}

// ---------- codificación ----------

func bacUnsigned(v uint32) []byte {
	switch {
	case v < 0x100:
		return []byte{byte(v)}
	case v < 0x10000:
		return []byte{byte(v >> 8), byte(v)}
	case v < 0x1000000:
		return []byte{byte(v >> 16), byte(v >> 8), byte(v)}
	}
	return []byte{byte(v >> 24), byte(v >> 16), byte(v >> 8), byte(v)}
}

// bacTag codifica una etiqueta (de aplicación o de contexto) con su contenido.
func bacTag(num byte, contexto bool, datos []byte) []byte {
	b := num << 4
	if contexto {
		b |= 0x08
	}
	n := len(datos)
	out := []byte{}
	switch {
	case n <= 4:
		out = append(out, b|byte(n))
	case n < 254:
		out = append(out, b|5, byte(n))
	default:
		out = append(out, b|5, 254, byte(n>>8), byte(n))
	}
	return append(out, datos...)
}

func bacObjID(tipo, inst uint32) uint32 { return tipo<<22 | inst&0x3FFFFF }

func bacCtxObjID(num byte, tipo, inst uint32) []byte {
	v := make([]byte, 4)
	binary.BigEndian.PutUint32(v, bacObjID(tipo, inst))
	return bacTag(num, true, v)
}

func bacAbrir(n byte) byte  { return n<<4 | 0x0E }
func bacCerrar(n byte) byte { return n<<4 | 0x0F }

// valor de aplicación según el tipo de objeto: analógicos REAL, binarios ENUMERATED, multiestado UNSIGNED.
func bacValorDe(tipo uint32, v float64) ([]byte, error) {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil, errors.New("valor inválido")
	}
	switch tipo {
	case 0, 1, 2:
		b := make([]byte, 4)
		binary.BigEndian.PutUint32(b, math.Float32bits(float32(v)))
		return bacTag(4, false, b), nil
	case 3, 4, 5:
		if v != 0 && v != 1 {
			return nil, errors.New("un objeto binario se escribe con 0 (inactivo) o 1 (activo)")
		}
		return bacTag(9, false, bacUnsigned(uint32(v))), nil
	case 13, 14, 19:
		if v < 1 || v > 65535 || v != math.Trunc(v) {
			return nil, errors.New("un objeto multiestado se escribe con un entero desde 1")
		}
		return bacTag(2, false, bacUnsigned(uint32(v))), nil
	}
	return nil, errors.New("tipo de objeto no escribible")
}

// ---------- decodificación ----------

type bacValor struct {
	Tag     byte // etiqueta de aplicación
	Num     float64
	Texto   string
	ObjTipo uint32
	ObjInst uint32
}

type bacLector struct {
	b []byte
	i int
}

type bacTagInfo struct {
	num      byte
	contexto bool
	abre     bool
	cierra   bool
	lvt      int // largo (o valor del booleano de aplicación)
}

func (l *bacLector) fin() bool { return l.i >= len(l.b) }

func (l *bacLector) tag() (bacTagInfo, error) {
	if l.i >= len(l.b) {
		return bacTagInfo{}, errors.New("respuesta BACnet incompleta")
	}
	c := l.b[l.i]
	l.i++
	t := bacTagInfo{num: c >> 4, contexto: c&0x08 != 0}
	if t.num == 15 {
		if l.i >= len(l.b) {
			return t, errors.New("respuesta BACnet incompleta")
		}
		t.num = l.b[l.i]
		l.i++
	}
	lvt := int(c & 0x07)
	if t.contexto && lvt == 6 {
		t.abre = true
		return t, nil
	}
	if t.contexto && lvt == 7 {
		t.cierra = true
		return t, nil
	}
	if lvt == 5 {
		if l.i >= len(l.b) {
			return t, errors.New("respuesta BACnet incompleta")
		}
		lvt = int(l.b[l.i])
		l.i++
		if lvt == 254 {
			if l.i+2 > len(l.b) {
				return t, errors.New("respuesta BACnet incompleta")
			}
			lvt = int(binary.BigEndian.Uint16(l.b[l.i:]))
			l.i += 2
		} else if lvt == 255 {
			return t, errors.New("valor BACnet demasiado grande")
		}
	}
	t.lvt = lvt
	return t, nil
}

func (l *bacLector) datos(n int) ([]byte, error) {
	if n < 0 || l.i+n > len(l.b) {
		return nil, errors.New("respuesta BACnet incompleta")
	}
	d := l.b[l.i : l.i+n]
	l.i += n
	return d, nil
}

func bacUint(d []byte) uint32 {
	var v uint32
	for _, x := range d {
		v = v<<8 | uint32(x)
	}
	return v
}

// valorApp lee un valor con etiqueta de aplicación.
func (l *bacLector) valorApp() (bacValor, error) {
	t, err := l.tag()
	if err != nil {
		return bacValor{}, err
	}
	if t.contexto || t.abre || t.cierra {
		return bacValor{}, errors.New("se esperaba un valor de aplicación")
	}
	v := bacValor{Tag: t.num}
	if t.num == 1 { // booleano: el valor va en el largo
		v.Num = float64(t.lvt & 1)
		return v, nil
	}
	d, err := l.datos(t.lvt)
	if err != nil {
		return v, err
	}
	switch t.num {
	case 0: // null
		v.Num = math.NaN()
	case 2, 9: // unsigned, enumerated
		v.Num = float64(bacUint(d))
	case 3: // signed
		if len(d) > 0 {
			x := int64(int8(d[0]))
			for _, b := range d[1:] {
				x = x<<8 | int64(b)
			}
			v.Num = float64(x)
		}
	case 4:
		if len(d) == 4 {
			v.Num = float64(math.Float32frombits(binary.BigEndian.Uint32(d)))
		}
	case 5:
		if len(d) == 8 {
			v.Num = math.Float64frombits(binary.BigEndian.Uint64(d))
		}
	case 7: // texto: primer byte = juego de caracteres (0 = UTF-8)
		if len(d) > 0 {
			v.Texto = strings.ToValidUTF8(string(d[1:]), "?")
		}
	case 12:
		if len(d) == 4 {
			x := binary.BigEndian.Uint32(d)
			v.ObjTipo, v.ObjInst = x>>22, x&0x3FFFFF
		}
	default:
		v.Num = math.NaN()
	}
	return v, nil
}

// valoresEntre lee valores de aplicación hasta la etiqueta de cierre n.
func (l *bacLector) valoresEntre(n byte) ([]bacValor, error) {
	var out []bacValor
	for !l.fin() {
		if l.b[l.i] == bacCerrar(n) {
			l.i++
			return out, nil
		}
		if l.b[l.i]&0x0F == 0x0E { // valores construidos (p. ej. listas de prioridad): se saltan
			if err := l.saltarConstruido(); err != nil {
				return nil, err
			}
			continue
		}
		v, err := l.valorApp()
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return nil, errors.New("respuesta BACnet sin cierre")
}

func (l *bacLector) saltarConstruido() error {
	prof := 0
	for !l.fin() {
		t, err := l.tag()
		if err != nil {
			return err
		}
		switch {
		case t.abre:
			prof++
		case t.cierra:
			prof--
			if prof == 0 {
				return nil
			}
		case !(t.num == 1 && !t.contexto):
			if _, err := l.datos(t.lvt); err != nil {
				return err
			}
		}
	}
	return errors.New("respuesta BACnet sin cierre")
}

// ctxUint lee una etiqueta de contexto n con un entero sin signo.
func (l *bacLector) ctxUint(n byte) (uint32, error) {
	t, err := l.tag()
	if err != nil {
		return 0, err
	}
	if !t.contexto || t.num != n || t.abre || t.cierra {
		return 0, fmt.Errorf("se esperaba la etiqueta %d", n)
	}
	d, err := l.datos(t.lvt)
	if err != nil {
		return 0, err
	}
	return bacUint(d), nil
}

func (l *bacLector) siguienteEs(n byte, contexto bool) bool {
	if l.fin() {
		return false
	}
	c := l.b[l.i]
	return c>>4 == n && (c&0x08 != 0) == contexto && c&0x07 < 6
}

// ---------- errores ----------

type errBACnet struct{ texto string }

func (e errBACnet) Error() string { return e.texto }

var bacCodigos = map[uint32]string{
	2: "configuración en curso", 9: "tipo de dato inválido", 31: "el objeto no existe", 32: "la propiedad no existe",
	37: "valor fuera de rango", 40: "escritura denegada", 42: "el equipo no admite ese servicio", 44: "propiedad no es una lista",
	45: "servicio no soportado", 47: "el equipo no admite COV para ese objeto", 50: "sin espacio para más suscripciones COV",
}

func bacError(clase, codigo uint32) error {
	if t, ok := bacCodigos[codigo]; ok {
		return errBACnet{"BACnet: " + t}
	}
	return errBACnet{fmt.Sprintf("BACnet: error clase %d código %d", clase, codigo)}
}

// ---------- cliente ----------

type bacIAm struct {
	Instancia uint32 `json:"instancia"`
	Host      string `json:"host"`
	Puerto    int    `json:"puerto"`
	Vendor    uint32 `json:"vendor"`
	MaxAPDU   uint32 `json:"maxApdu"`
}

type bacCOV struct {
	src     *net.UDPAddr
	proceso uint32
	tipo    uint32
	inst    uint32
	valor   bacValor
	hay     bool
}

type bacResp struct {
	tipo  byte
	datos []byte
	err   error
}

type bacnetCli struct {
	conn    *net.UDPConn
	puerto  int
	mu      sync.Mutex
	invoke  byte
	pend    map[byte]chan bacResp
	iams    []chan bacIAm
	onCOV   func(bacCOV)
	cerrado chan struct{}
}

func abrirBACnet(puertoLocal int) (*bacnetCli, error) {
	if v, err := strconv.Atoi(os.Getenv("IIT_AGENTE_BACNET_PUERTO")); err == nil && v >= 0 && v < 65536 {
		puertoLocal = v
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: puertoLocal})
	if err != nil && puertoLocal != 0 { // 47808 ocupado (otro software BACnet): puerto libre (las respuestas llegan igual; los I-Am por difusión no)
		conn, err = net.ListenUDP("udp4", &net.UDPAddr{})
	}
	if err != nil {
		return nil, fmt.Errorf("no se pudo abrir el socket BACnet: %v", err)
	}
	c := &bacnetCli{conn: conn, puerto: conn.LocalAddr().(*net.UDPAddr).Port, pend: map[byte]chan bacResp{}, cerrado: make(chan struct{})}
	go c.recibir()
	return c, nil
}

func (c *bacnetCli) Close() error {
	select {
	case <-c.cerrado:
	default:
		close(c.cerrado)
	}
	return c.conn.Close()
}

func bacTrama(bvlc byte, esperaRespuesta bool, apdu []byte) []byte {
	npdu := []byte{1, 0}
	if esperaRespuesta {
		npdu[1] = 0x04
	}
	n := 4 + len(npdu) + len(apdu)
	b := []byte{0x81, bvlc, byte(n >> 8), byte(n)}
	b = append(b, npdu...)
	return append(b, apdu...)
}

func (c *bacnetCli) recibir() {
	buf := make([]byte, 1600)
	for {
		n, src, err := c.conn.ReadFromUDP(buf)
		if err != nil {
			select {
			case <-c.cerrado:
				return
			default:
			}
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				continue
			}
			time.Sleep(100 * time.Millisecond)
			continue
		}
		pkt := append([]byte(nil), buf[:n]...)
		c.procesar(pkt, src)
	}
}

func (c *bacnetCli) procesar(b []byte, src *net.UDPAddr) {
	if len(b) < 6 || b[0] != 0x81 || int(binary.BigEndian.Uint16(b[2:])) != len(b) {
		return
	}
	i := 4
	switch b[1] {
	case 0x0a, 0x0b:
	case 0x04: // Forwarded-NPDU: la dirección original va en la cabecera
		if len(b) < 10 {
			return
		}
		src = &net.UDPAddr{IP: net.IPv4(b[4], b[5], b[6], b[7]), Port: int(binary.BigEndian.Uint16(b[8:]))}
		i = 10
	default:
		return
	}
	// NPDU
	if i+2 > len(b) || b[i] != 1 {
		return
	}
	ctl := b[i+1]
	i += 2
	if ctl&0x80 != 0 { // mensaje de red
		return
	}
	if ctl&0x20 != 0 { // DNET
		if i+3 > len(b) {
			return
		}
		i += 3 + int(b[i+2])
	}
	if ctl&0x08 != 0 { // SNET
		if i+3 > len(b) {
			return
		}
		i += 3 + int(b[i+2])
	}
	if ctl&0x20 != 0 {
		i++ // hop count
	}
	if i >= len(b) {
		return
	}
	c.apdu(b[i:], src)
}

func (c *bacnetCli) entregar(invoke byte, r bacResp) {
	c.mu.Lock()
	ch := c.pend[invoke]
	c.mu.Unlock()
	if ch != nil {
		select {
		case ch <- r:
		default:
		}
	}
}

func (c *bacnetCli) apdu(a []byte, src *net.UDPAddr) {
	tipo := a[0] >> 4
	switch tipo {
	case 0: // petición confirmada del equipo: solo ConfirmedCOVNotification
		if len(a) < 4 || a[0]&0x08 != 0 {
			return
		}
		if a[3] == 1 {
			c.cov(a[4:], src)
			c.conn.WriteToUDP(bacTrama(0x0a, false, []byte{0x20, a[2], 1}), src)
		}
	case 1:
		if len(a) < 2 {
			return
		}
		switch a[1] {
		case 0:
			c.iam(a[2:], src)
		case 2:
			c.cov(a[2:], src)
		}
	case 2: // SimpleACK
		if len(a) >= 3 {
			c.entregar(a[1], bacResp{tipo: 2})
		}
	case 3: // ComplexACK
		if len(a) < 3 {
			return
		}
		if a[0]&0x08 != 0 {
			c.entregar(a[1], bacResp{err: errors.New("el equipo respondió segmentado (no soportado): lea menos datos a la vez")})
			return
		}
		c.entregar(a[1], bacResp{tipo: 3, datos: a[3:]})
	case 5: // Error
		if len(a) < 3 {
			return
		}
		l := &bacLector{b: a[3:]}
		cl, e1 := l.valorApp()
		co, e2 := l.valorApp()
		if e1 != nil || e2 != nil {
			c.entregar(a[1], bacResp{err: errors.New("BACnet: error sin detalle")})
			return
		}
		c.entregar(a[1], bacResp{err: bacError(uint32(cl.Num), uint32(co.Num))})
	case 6:
		if len(a) >= 3 {
			c.entregar(a[1], bacResp{err: fmt.Errorf("BACnet: petición rechazada (motivo %d)", a[2])})
		}
	case 7:
		if len(a) >= 3 {
			c.entregar(a[1], bacResp{err: fmt.Errorf("BACnet: petición abortada (motivo %d)", a[2])})
		}
	}
}

func (c *bacnetCli) iam(d []byte, src *net.UDPAddr) {
	l := &bacLector{b: d}
	id, err := l.valorApp()
	if err != nil || id.Tag != 12 || id.ObjTipo != 8 {
		return
	}
	maxA, _ := l.valorApp()
	_, _ = l.valorApp() // segmentación
	vend, _ := l.valorApp()
	r := bacIAm{Instancia: id.ObjInst, Host: src.IP.String(), Puerto: src.Port, Vendor: uint32(vend.Num), MaxAPDU: uint32(maxA.Num)}
	c.mu.Lock()
	for _, ch := range c.iams {
		select {
		case ch <- r:
		default:
		}
	}
	c.mu.Unlock()
}

func (c *bacnetCli) cov(d []byte, src *net.UDPAddr) {
	l := &bacLector{b: d}
	proc, err := l.ctxUint(0)
	if err != nil {
		return
	}
	if _, err := l.ctxUint(1); err != nil { // equipo que avisa
		return
	}
	obj, err := l.ctxUint(2)
	if err != nil {
		return
	}
	if _, err := l.ctxUint(3); err != nil { // tiempo restante
		return
	}
	if l.fin() || l.b[l.i] != bacAbrir(4) {
		return
	}
	l.i++
	n := bacCOV{src: src, proceso: proc, tipo: obj >> 22, inst: obj & 0x3FFFFF}
	for !l.fin() && l.b[l.i] != bacCerrar(4) {
		prop, err := l.ctxUint(0)
		if err != nil {
			return
		}
		if l.siguienteEs(1, true) {
			if _, err := l.ctxUint(1); err != nil {
				return
			}
		}
		if l.fin() || l.b[l.i] != bacAbrir(2) {
			return
		}
		l.i++
		vals, err := l.valoresEntre(2)
		if err != nil {
			return
		}
		if l.siguienteEs(3, true) {
			l.ctxUint(3)
		}
		if prop == bacPropPresentValue && len(vals) > 0 {
			n.valor, n.hay = vals[0], true
		}
	}
	if n.hay && c.onCOV != nil {
		c.onCOV(n)
	}
}

// confirmar manda una petición confirmada y espera la respuesta (2 intentos).
func (c *bacnetCli) confirmar(dst *net.UDPAddr, servicio byte, datos []byte, timeout time.Duration) (bacResp, error) {
	c.mu.Lock()
	var id byte
	ok := false
	for k := 0; k < 256; k++ {
		c.invoke++
		if _, usado := c.pend[c.invoke]; !usado {
			id, ok = c.invoke, true
			break
		}
	}
	if !ok {
		c.mu.Unlock()
		return bacResp{}, errors.New("demasiadas peticiones BACnet en curso")
	}
	ch := make(chan bacResp, 1)
	c.pend[id] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pend, id)
		c.mu.Unlock()
	}()
	// 0x00 petición confirmada · 0x05 = respuesta de hasta 1476 bytes sin segmentar
	apdu := append([]byte{0x00, 0x05, id, servicio}, datos...)
	trama := bacTrama(0x0a, true, apdu)
	for intento := 0; intento < 2; intento++ {
		if _, err := c.conn.WriteToUDP(trama, dst); err != nil {
			return bacResp{}, fmt.Errorf("no se pudo enviar a %s: %v", dst, err)
		}
		select {
		case r := <-ch:
			if r.err != nil {
				return r, r.err
			}
			return r, nil
		case <-time.After(timeout):
		case <-c.cerrado:
			return bacResp{}, errors.New("socket BACnet cerrado")
		}
	}
	return bacResp{}, fmt.Errorf("el equipo BACnet %s no respondió", dst)
}

// quienEs manda Who-Is y junta los I-Am durante la espera.
func (c *bacnetCli) quienEs(dst *net.UDPAddr, espera time.Duration) ([]bacIAm, error) {
	ch := make(chan bacIAm, 256)
	c.mu.Lock()
	c.iams = append(c.iams, ch)
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		for i, x := range c.iams {
			if x == ch {
				c.iams = append(c.iams[:i], c.iams[i+1:]...)
				break
			}
		}
		c.mu.Unlock()
	}()
	if _, err := c.conn.WriteToUDP(bacTrama(0x0b, false, []byte{0x10, 0x08}), dst); err != nil {
		if _, err2 := c.conn.WriteToUDP(bacTrama(0x0a, false, []byte{0x10, 0x08}), dst); err2 != nil {
			return nil, fmt.Errorf("no se pudo enviar Who-Is: %v", err)
		}
	}
	vistos := map[uint32]bool{}
	var out []bacIAm
	fin := time.After(espera)
	for {
		select {
		case r := <-ch:
			if !vistos[r.Instancia] && len(out) < 200 {
				vistos[r.Instancia] = true
				out = append(out, r)
			}
		case <-fin:
			return out, nil
		}
	}
}

func bacPeticionProp(tipo, inst, prop uint32, indice int) []byte {
	d := bacCtxObjID(0, tipo, inst)
	d = append(d, bacTag(1, true, bacUnsigned(prop))...)
	if indice >= 0 {
		d = append(d, bacTag(2, true, bacUnsigned(uint32(indice)))...)
	}
	return d
}

// leerProp: ReadProperty; devuelve los valores de la propiedad.
func (c *bacnetCli) leerProp(dst *net.UDPAddr, tipo, inst, prop uint32, indice int, timeout time.Duration) ([]bacValor, error) {
	r, err := c.confirmar(dst, bacSvcReadProperty, bacPeticionProp(tipo, inst, prop, indice), timeout)
	if err != nil {
		return nil, err
	}
	l := &bacLector{b: r.datos}
	for !l.fin() {
		if l.b[l.i] == bacAbrir(3) {
			l.i++
			return l.valoresEntre(3)
		}
		t, err := l.tag()
		if err != nil {
			return nil, err
		}
		if _, err := l.datos(t.lvt); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("respuesta BACnet sin valor")
}

// escribirProp: WriteProperty con prioridad; valor nil = NULL (libera esa prioridad).
func (c *bacnetCli) escribirProp(dst *net.UDPAddr, tipo, inst uint32, valor *float64, prioridad int, timeout time.Duration) error {
	d := bacPeticionProp(tipo, inst, bacPropPresentValue, -1)
	d = append(d, bacAbrir(3))
	if valor == nil {
		d = append(d, 0x00)
	} else {
		v, err := bacValorDe(tipo, *valor)
		if err != nil {
			return err
		}
		d = append(d, v...)
	}
	d = append(d, bacCerrar(3))
	d = append(d, bacTag(4, true, bacUnsigned(uint32(prioridad)))...)
	_, err := c.confirmar(dst, bacSvcWriteProperty, d, timeout)
	return err
}

// suscribirCOV: SubscribeCOV sin confirmación (vida en segundos; 0 = cancelar).
func (c *bacnetCli) suscribirCOV(dst *net.UDPAddr, proceso, tipo, inst uint32, vida int, timeout time.Duration) error {
	d := bacTag(0, true, bacUnsigned(proceso))
	d = append(d, bacCtxObjID(1, tipo, inst)...)
	if vida > 0 {
		d = append(d, bacTag(2, true, []byte{0})...) // sin confirmación
		d = append(d, bacTag(3, true, bacUnsigned(uint32(vida)))...)
	}
	_, err := c.confirmar(dst, bacSvcSubscribeCOV, d, timeout)
	return err
}

// ---------- utilidades del agente ----------

// bacDestino valida que el destino sea de la red local (o la difusión) y arma la dirección UDP.
func bacDestino(host string, puerto int, difusion bool) (*net.UDPAddr, error) {
	if puerto <= 0 {
		puerto = bacPuertoEstandar
	}
	if puerto > 65535 {
		return nil, errors.New("puerto inválido")
	}
	if difusion && host == "255.255.255.255" {
		return &net.UDPAddr{IP: net.IPv4bcast, Port: puerto}, nil
	}
	if err := hostLocal(host); err != nil {
		return nil, err
	}
	ip := net.ParseIP(host)
	if ip == nil {
		ips, err := net.LookupIP(host)
		if err != nil || len(ips) == 0 {
			return nil, fmt.Errorf("no se pudo resolver %s", host)
		}
		ip = ips[0]
	}
	return &net.UDPAddr{IP: ip, Port: puerto}, nil
}

// numeroDe convierte el valor BACnet a número para Telemetría.
func (v bacValor) numero() (float64, bool) {
	switch v.Tag {
	case 1, 2, 3, 4, 5, 9:
		if math.IsNaN(v.Num) || math.IsInf(v.Num, 0) {
			return 0, false
		}
		return redondear4(v.Num), true
	}
	return 0, false
}
