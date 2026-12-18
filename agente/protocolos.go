package main

// Protocolos (v1.7): RS485/Modbus RTU, Modbus TCP y Telnet desde la Raspberry de la sede.
//
// El hub manda la configuración ("proto_config": buses serie, equipos Modbus con sus registros y consultas
// Telnet automáticas). El agente sondea cada equipo a su intervalo y le manda al hub las lecturas
// ("proto_lecturas"), además del estado de los puertos ("proto_estado"). Peticiones con id:
//   proto_escribir  escribe una bobina o un registro configurado como escribible
//   proto_leer      lectura puntual (explorador) de un rango de registros
//   proto_term_abrir / proto_term_tx / proto_term_cerrar  terminal Telnet o serie en el navegador;
//                   la salida viaja en "proto_term_rx" y el cierre en "proto_term_fin".
// Mientras una terminal usa un puerto serie, el sondeo de ese bus se pausa.
//
// v1.8: BACnet/IP y KNX (protocolos_bk.go) y la pasarela Modbus TCP → RTU por bus (pasarela.go).
//   proto_bacnet_descubrir / proto_bacnet_objetos / proto_bacnet_escribir, proto_knx_escribir /
//   proto_knx_leer (con id) y proto_knx_monitor {activo} (el agente manda cada telegrama en proto_knx_tg).

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type busCfg struct {
	ID      string `json:"id"`
	Puerto  string `json:"puerto"`
	Baudios int    `json:"baudios"`
	Paridad string `json:"paridad"`
	Datos   int    `json:"datos"`
	Parada  int    `json:"parada"`

	Pasarela *pasarelaCfg `json:"pasarela,omitempty"`
}

// mismoPuerto: misma configuración eléctrica (no hace falta reabrir el puerto).
func (b busCfg) mismoPuerto(o busCfg) bool {
	return b.Puerto == o.Puerto && b.Baudios == o.Baudios && b.Paridad == o.Paridad && b.Datos == o.Datos && b.Parada == o.Parada
}

type equipoCfg struct {
	ID        string        `json:"id"`
	Bus       string        `json:"bus,omitempty"`  // Modbus RTU por ese bus
	Host      string        `json:"host,omitempty"` // Modbus TCP
	PuertoTCP int           `json:"puertoTcp,omitempty"`
	Unidad    int           `json:"unidad"`
	Intervalo int           `json:"intervalo"`
	Timeout   int           `json:"timeout"` // ms
	Registros []registroCfg `json:"registros"`
}

type protoCfg struct {
	Buses     []busCfg      `json:"buses"`
	Equipos   []equipoCfg   `json:"equipos"`
	Consultas []consultaCfg `json:"consultas"`

	Bacnet []bacEquipoCfg `json:"bacnet"`
	KNX    *knxCfg        `json:"knx"`
}

type busRT struct {
	cfg        busCfg
	mu         sync.Mutex
	t          *rtu
	enTerminal bool
	err        string
}

// transporte abre (o reutiliza) el puerto del bus.
func (b *busRT) transporte() (modbusTransporte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.enTerminal {
		return nil, errors.New("puerto en uso por una terminal serie")
	}
	if b.t == nil {
		f, err := abrirSerie(b.cfg.Puerto, b.cfg.Baudios, b.cfg.Paridad, b.cfg.Datos, b.cfg.Parada)
		if err != nil {
			b.err = err.Error()
			return nil, err
		}
		b.t = &rtu{puerto: f, baud: b.cfg.Baudios}
		b.err = ""
	}
	return b.t, nil
}

func (b *busRT) cerrar() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.t != nil {
		b.t.Close()
		b.t = nil
	}
}

type terminal struct {
	id      string
	conn    io.ReadWriteCloser
	bus     *busRT
	in, out int64
	ultimo  time.Time
	cerrada chan struct{}
	unaVez  sync.Once
}

type protoCtl struct {
	mu      sync.Mutex
	send    func(msg)
	cfg     protoCfg
	buses   map[string]*busRT
	tcp     map[string]*mbtcp
	stop    chan struct{}
	terms   map[string]*terminal
	errores map[string]string
	gws     map[string]*pasarela

	protoExt
}

var protoGlobal = &protoCtl{buses: map[string]*busRT{}, tcp: map[string]*mbtcp{}, terms: map[string]*terminal{}, errores: map[string]string{}, gws: map[string]*pasarela{}}

func (p *protoCtl) conectar(send func(msg)) {
	p.mu.Lock()
	p.send = send
	p.mu.Unlock()
}

func (p *protoCtl) enviar(m msg) {
	p.mu.Lock()
	s := p.send
	p.mu.Unlock()
	if s != nil {
		s(m)
	}
}

func (p *protoCtl) enviarProto(tipo, id string, v any) {
	raw, err := json.Marshal(v)
	if err == nil {
		p.enviar(msg{Type: tipo, ID: id, Proto: raw})
	}
}

// manejarMensaje atiende lo que manda el hub. Devuelve true si era de Protocolos.
func (p *protoCtl) manejarMensaje(m msg) bool {
	if !strings.HasPrefix(m.Type, "proto_") {
		return false
	}
	switch m.Type {
	case "proto_config":
		var c protoCfg
		if err := json.Unmarshal(m.Proto, &c); err == nil {
			p.aplicar(c)
		}
		return true
	case "proto_term_tx":
		var a struct {
			Sesion string `json:"sesion"`
			B64    string `json:"b64"`
		}
		if json.Unmarshal(m.Proto, &a) == nil {
			p.terminalTx(a.Sesion, a.B64)
		}
		return true
	case "proto_term_cerrar":
		var a struct {
			Sesion string `json:"sesion"`
		}
		if json.Unmarshal(m.Proto, &a) == nil {
			p.terminalCerrar(a.Sesion, "cerrada desde el navegador")
		}
		return true
	case "proto_knx_monitor":
		p.knxMonitor(m.Proto)
		return true
	}
	if m.ID == "" {
		return true
	}
	go func() {
		var (
			res any
			err error
		)
		switch m.Type {
		case "proto_escribir":
			err = p.escribir(m.Proto)
		case "proto_leer":
			res, err = p.leer(m.Proto)
		case "proto_term_abrir":
			err = p.terminalAbrir(m.Proto)
		case "proto_bacnet_descubrir":
			res, err = p.bacDescubrir(m.Proto)
		case "proto_bacnet_objetos":
			res, err = p.bacObjetos(m.Proto)
		case "proto_bacnet_escribir":
			err = p.bacEscribir(m.Proto)
		case "proto_knx_escribir":
			err = p.knxEscribir(m.Proto)
		case "proto_knx_leer":
			res, err = p.knxLeer(m.Proto)
		default:
			err = fmt.Errorf("orden desconocida: %s", m.Type)
		}
		if err != nil {
			p.enviar(msg{Type: "proto_error", ID: m.ID, Message: err.Error()})
			return
		}
		raw, _ := json.Marshal(res)
		p.enviar(msg{Type: "proto_ok", ID: m.ID, Proto: raw})
	}()
	return true
}

// aplicar reemplaza la configuración: cierra lo anterior y arranca los sondeos nuevos.
func (p *protoCtl) aplicar(c protoCfg) {
	p.mu.Lock()
	if p.stop != nil {
		close(p.stop)
	}
	nuevos := map[string]busCfg{}
	for _, b := range c.Buses {
		nuevos[b.ID] = b
	}
	for id, b := range p.buses {
		// se conserva el bus si sigue igual (o si lo usa una terminal: ella lo libera al cerrarse)
		b.mu.Lock()
		enT := b.enTerminal
		n, sigue := nuevos[id]
		igual := sigue && n.mismoPuerto(b.cfg)
		b.mu.Unlock()
		if !igual && !enT {
			b.cerrar()
			delete(p.buses, id)
		}
	}
	for _, t := range p.tcp {
		t.Close()
	}
	p.tcp = map[string]*mbtcp{}
	p.cfg = c
	for _, b := range c.Buses {
		if old := p.buses[b.ID]; old != nil {
			old.mu.Lock()
			old.cfg = b
			old.mu.Unlock()
			continue
		}
		p.buses[b.ID] = &busRT{cfg: b}
	}
	if p.gws == nil {
		p.gws = map[string]*pasarela{}
	}
	// pasarelas: se reinician solo si cambió su configuración o el bus
	for id, g := range p.gws {
		b := p.buses[id]
		n, ok := nuevos[id]
		if !ok || b == nil || g.bus != b || n.Pasarela == nil || !n.Pasarela.Activo || n.Pasarela.firma() != g.firma {
			g.cerrar()
			delete(p.gws, id)
		}
	}
	for _, b := range c.Buses {
		if b.Pasarela != nil && b.Pasarela.Activo && p.gws[b.ID] == nil {
			p.gws[b.ID] = iniciarPasarela(p.buses[b.ID], *b.Pasarela)
		}
	}
	p.errores = map[string]string{}
	p.stop = make(chan struct{})
	stop := p.stop
	p.mu.Unlock()
	if len(c.Equipos)+len(c.Consultas)+len(c.Bacnet) > 0 || c.KNX != nil {
		log.Printf("Protocolos: %d buses, %d equipos Modbus, %d consultas Telnet, %d equipos BACnet, KNX %v", len(c.Buses), len(c.Equipos), len(c.Consultas), len(c.Bacnet), c.KNX != nil)
	}
	for i, e := range c.Bacnet {
		go p.sondearBACnet(e, stop, time.Duration(i)*400*time.Millisecond)
	}
	p.aplicarKNX(c.KNX, stop)
	for i, e := range c.Equipos {
		go p.sondear(e, stop, time.Duration(i)*300*time.Millisecond)
	}
	for i, q := range c.Consultas {
		go p.consultar(q, stop, time.Duration(i)*700*time.Millisecond)
	}
	p.enviarProto("proto_estado", "", p.estado())
	go p.informarEstado(stop)
}

func (p *protoCtl) transporte(e equipoCfg) (modbusTransporte, error) {
	if e.Bus != "" {
		p.mu.Lock()
		b := p.buses[e.Bus]
		p.mu.Unlock()
		if b == nil {
			return nil, fmt.Errorf("el bus %s no existe", e.Bus)
		}
		return b.transporte()
	}
	if err := hostLocal(e.Host); err != nil {
		return nil, err
	}
	dir := net.JoinHostPort(e.Host, strconv.Itoa(e.PuertoTCP))
	p.mu.Lock()
	defer p.mu.Unlock()
	t := p.tcp[dir]
	if t == nil {
		t = &mbtcp{dir: dir}
		p.tcp[dir] = t
	}
	return t, nil
}

func timeoutDe(e equipoCfg) time.Duration {
	if e.Timeout >= 100 && e.Timeout <= 10000 {
		return time.Duration(e.Timeout) * time.Millisecond
	}
	return time.Second
}

// sondear lee el equipo a su intervalo y manda las lecturas.
func (p *protoCtl) sondear(e equipoCfg, stop chan struct{}, retraso time.Duration) {
	iv := time.Duration(e.Intervalo) * time.Second
	if iv < 2*time.Second {
		iv = 10 * time.Second
	}
	select {
	case <-stop:
		return
	case <-time.After(retraso):
	}
	bloques := agrupar(e.Registros)
	for {
		datos := map[string]float64{}
		var fallos []string
		t, err := p.transporte(e)
		if err == nil {
			for _, b := range bloques {
				vals, err := leerBloque(t, byte(e.Unidad), b, timeoutDe(e))
				if err != nil {
					fallos = append(fallos, err.Error())
					if e.Bus != "" && strings.Contains(err.Error(), "puerto") { // el adaptador se desconectó: se reabre
						p.mu.Lock()
						if b := p.buses[e.Bus]; b != nil {
							go b.cerrar()
						}
						p.mu.Unlock()
					}
					continue
				}
				for k, v := range vals {
					datos[k] = v
				}
			}
		} else {
			fallos = append(fallos, err.Error())
		}
		lect := map[string]any{"tipo": "modbus", "id": e.ID, "datos": datos, "ts": time.Now().Unix()}
		if len(fallos) > 0 {
			lect["error"] = fallos[0]
		}
		p.enviarProto("proto_lecturas", "", lect)
		select {
		case <-stop:
			return
		case <-time.After(iv):
		}
	}
}

func (p *protoCtl) consultar(q consultaCfg, stop chan struct{}, retraso time.Duration) {
	iv := time.Duration(q.Intervalo) * time.Second
	if iv < 30*time.Second {
		iv = 60 * time.Second
	}
	select {
	case <-stop:
		return
	case <-time.After(retraso):
	}
	for {
		vals, aviso, err := ejecutarConsulta(q)
		lect := map[string]any{"tipo": "telnet", "id": q.ID, "datos": vals, "ts": time.Now().Unix()}
		if err != nil {
			lect["error"] = err.Error()
		} else if aviso != "" {
			lect["aviso"] = aviso
		}
		p.enviarProto("proto_lecturas", "", lect)
		select {
		case <-stop:
			return
		case <-time.After(iv):
		}
	}
}

func (p *protoCtl) estado() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	buses := map[string]any{}
	for id, b := range p.buses {
		b.mu.Lock()
		buses[id] = map[string]any{"abierto": b.t != nil, "terminal": b.enTerminal, "error": b.err}
		b.mu.Unlock()
	}
	pas := map[string]any{}
	for id, g := range p.gws {
		pas[id] = g.estado()
	}
	out := map[string]any{"puertos": puertosSerie(), "buses": buses, "terminales": len(p.terms), "pasarelas": pas}
	p.mu.Unlock()
	for k, v := range p.estadoExt() {
		out[k] = v
	}
	p.mu.Lock()
	return out
}

func (p *protoCtl) informarEstado(stop chan struct{}) {
	espera := 4 * time.Second // el primero, ya con los puertos abiertos por el sondeo
	for {
		select {
		case <-stop:
			return
		case <-time.After(espera):
		}
		p.enviarProto("proto_estado", "", p.estado())
		espera = 30 * time.Second
	}
}

// ---------- escribir y leer ----------

func (p *protoCtl) equipo(id string) (equipoCfg, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.cfg.Equipos {
		if e.ID == id {
			return e, true
		}
	}
	return equipoCfg{}, false
}

func (p *protoCtl) escribir(raw json.RawMessage) error {
	var a struct {
		Equipo string  `json:"equipo"`
		Clave  string  `json:"clave"`
		Valor  float64 `json:"valor"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return errors.New("orden inválida")
	}
	e, ok := p.equipo(a.Equipo)
	if !ok {
		return errors.New("el equipo no está configurado en el agente")
	}
	var r *registroCfg
	for i := range e.Registros {
		if e.Registros[i].Clave == a.Clave {
			r = &e.Registros[i]
		}
	}
	if r == nil {
		return errors.New("el registro no está configurado")
	}
	t, err := p.transporte(e)
	if err != nil {
		return err
	}
	var pdu []byte
	switch r.Funcion {
	case 1:
		pdu = pduEscribirBobina(uint16(r.Dir), a.Valor != 0)
	case 3:
		ws, err := codificar(*r, a.Valor)
		if err != nil {
			return err
		}
		if len(ws) == 1 {
			pdu = pduEscribirRegistro(uint16(r.Dir), ws[0])
		} else {
			pdu = pduEscribirRegistros(uint16(r.Dir), ws)
		}
	default:
		return errors.New("solo se escriben bobinas (función 1) y registros holding (función 3)")
	}
	_, err = t.pedir(byte(e.Unidad), pdu, timeoutDe(e))
	return err
}

func (p *protoCtl) leer(raw json.RawMessage) (any, error) {
	var a struct {
		Bus       string `json:"bus"`
		Host      string `json:"host"`
		PuertoTCP int    `json:"puertoTcp"`
		Unidad    int    `json:"unidad"`
		Funcion   int    `json:"funcion"`
		Dir       int    `json:"dir"`
		Cant      int    `json:"cant"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, errors.New("petición inválida")
	}
	if a.Funcion < 1 || a.Funcion > 4 || a.Dir < 0 || a.Dir > 65535 || a.Cant < 1 || a.Cant > 125 || a.Unidad < 0 || a.Unidad > 247 {
		return nil, errors.New("petición fuera de rango")
	}
	t, err := p.transporte(equipoCfg{Bus: a.Bus, Host: a.Host, PuertoTCP: a.PuertoTCP})
	if err != nil {
		return nil, err
	}
	datos, err := t.pedir(byte(a.Unidad), pduLeer(byte(a.Funcion), uint16(a.Dir), uint16(a.Cant)), 2*time.Second)
	if err != nil {
		return nil, err
	}
	vals := []int{}
	if a.Funcion <= 2 {
		for i := 0; i < a.Cant && i/8 < len(datos); i++ {
			vals = append(vals, int(datos[i/8]>>(uint(i)%8)&1))
		}
	} else {
		for i := 0; i+1 < len(datos); i += 2 {
			vals = append(vals, int(datos[i])<<8|int(datos[i+1]))
		}
	}
	return map[string]any{"valores": vals}, nil
}

// ---------- terminales ----------

var sesionRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,40}$`)

func (p *protoCtl) terminalAbrir(raw json.RawMessage) error {
	var a struct {
		Sesion string `json:"sesion"`
		Tipo   string `json:"tipo"`
		Host   string `json:"host"`
		Puerto int    `json:"puerto"`
		Bus    string `json:"bus"`
	}
	if err := json.Unmarshal(raw, &a); err != nil || !sesionRE.MatchString(a.Sesion) {
		return errors.New("sesión inválida")
	}
	p.mu.Lock()
	if len(p.terms) >= 3 {
		p.mu.Unlock()
		return errors.New("ya hay 3 terminales abiertas en este equipo")
	}
	p.mu.Unlock()
	t := &terminal{id: a.Sesion, ultimo: time.Now(), cerrada: make(chan struct{})}
	switch a.Tipo {
	case "telnet":
		c, err := dialTelnet(a.Host, a.Puerto, 8*time.Second)
		if err != nil {
			return err
		}
		t.conn = c
	case "serie":
		p.mu.Lock()
		b := p.buses[a.Bus]
		p.mu.Unlock()
		if b == nil {
			return errors.New("el bus no existe en el agente")
		}
		b.mu.Lock()
		if b.enTerminal {
			b.mu.Unlock()
			return errors.New("ya hay una terminal abierta en ese puerto")
		}
		if b.t != nil { // se suelta el puerto del sondeo
			b.t.Close()
			b.t = nil
		}
		f, err := abrirSerie(b.cfg.Puerto, b.cfg.Baudios, b.cfg.Paridad, b.cfg.Datos, b.cfg.Parada)
		if err != nil {
			b.mu.Unlock()
			return err
		}
		b.enTerminal = true
		b.mu.Unlock()
		t.conn, t.bus = f, b
	default:
		return errors.New("tipo de terminal inválido")
	}
	p.mu.Lock()
	p.terms[a.Sesion] = t
	p.mu.Unlock()
	log.Printf("Protocolos: terminal %s abierta (%s)", a.Tipo, a.Sesion)
	go p.terminalLeer(t)
	go p.terminalVigilar(t)
	return nil
}

func (p *protoCtl) terminalLeer(t *terminal) {
	buf := make([]byte, 4096)
	for {
		n, err := t.conn.Read(buf)
		if n > 0 {
			p.mu.Lock()
			t.in += int64(n)
			t.ultimo = time.Now()
			p.mu.Unlock()
			p.enviarProto("proto_term_rx", "", map[string]any{"sesion": t.id, "b64": base64.StdEncoding.EncodeToString(buf[:n])})
		}
		if err != nil {
			motivo := "el equipo cerró la conexión"
			if !errors.Is(err, io.EOF) {
				motivo = err.Error()
			}
			select {
			case <-t.cerrada:
			default:
				p.terminalCerrar(t.id, motivo)
			}
			return
		}
	}
}

// terminalVigilar cierra la terminal tras 15 min sin actividad.
func (p *protoCtl) terminalVigilar(t *terminal) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-t.cerrada:
			return
		case <-tick.C:
			p.mu.Lock()
			ocioso := time.Since(t.ultimo)
			p.mu.Unlock()
			if ocioso > 15*time.Minute {
				p.terminalCerrar(t.id, "15 minutos sin actividad")
				return
			}
		}
	}
}

func (p *protoCtl) terminalTx(id, b64 string) {
	p.mu.Lock()
	t := p.terms[id]
	p.mu.Unlock()
	if t == nil {
		return
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(data) > 8192 {
		return
	}
	if _, err := t.conn.Write(data); err == nil {
		p.mu.Lock()
		t.out += int64(len(data))
		t.ultimo = time.Now()
		p.mu.Unlock()
	}
}

func (p *protoCtl) terminalCerrar(id, motivo string) {
	p.mu.Lock()
	t := p.terms[id]
	delete(p.terms, id)
	p.mu.Unlock()
	if t == nil {
		return
	}
	t.unaVez.Do(func() {
		close(t.cerrada)
		t.conn.Close()
		if t.bus != nil {
			t.bus.mu.Lock()
			t.bus.enTerminal = false
			t.bus.mu.Unlock()
		}
		log.Printf("Protocolos: terminal %s cerrada (%s)", id, motivo)
		p.enviarProto("proto_term_fin", "", map[string]any{"sesion": id, "motivo": motivo, "bytesIn": t.in, "bytesOut": t.out})
	})
}

// cerrarTodo: al perder el hub se cierran las terminales (nadie las está viendo).
func (p *protoCtl) cerrarTerminales() {
	p.mu.Lock()
	ids := make([]string, 0, len(p.terms))
	for id := range p.terms {
		ids = append(ids, id)
	}
	p.mu.Unlock()
	for _, id := range ids {
		p.terminalCerrar(id, "se perdió la conexión con el hub")
	}
}
