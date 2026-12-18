package main

// Protocolos (v1.8): BACnet/IP y KNX en el controlador de Protocolos.
//
// BACnet: equipos con sus objetos (Present_Value); sondeo al intervalo y, con COV, suscripción a los
// cambios (vida 300 s, renovada cada 240 s). Escribir solo objetos configurados, prioridad 8–16.
// KNX: un túnel a la interfaz de la sede; los telegramas de las direcciones con Telemetría se juntan y
// se mandan como lecturas; el monitor de bus reenvía cada telegrama al hub mientras haya alguien mirando.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"sync"
	"time"
)

type bacObjCfg struct {
	Clave     string `json:"clave"`
	Tipo      string `json:"tipo"`
	Instancia uint32 `json:"instancia"`
}

type bacEquipoCfg struct {
	ID        string      `json:"id"`
	Host      string      `json:"host"`
	Puerto    int         `json:"puerto"`
	Instancia uint32      `json:"instancia"`
	Intervalo int         `json:"intervalo"`
	COV       bool        `json:"cov"`
	Objetos   []bacObjCfg `json:"objetos"`
}

type knxDirCfg struct {
	Ga         string `json:"ga"`
	Clave      string `json:"clave"`
	Dpt        string `json:"dpt"`
	Telemetria bool   `json:"telemetria"`
	Escribible bool   `json:"escribible"`
	Leer       int    `json:"leer"` // s entre lecturas (0 = solo escuchar)
}

type knxCfg struct {
	Host        string      `json:"host"`
	Puerto      int         `json:"puerto"`
	Direcciones []knxDirCfg `json:"direcciones"`
}

// estado de BACnet y KNX dentro de protoCtl
type protoExt struct {
	bac      *bacnetCli
	bacErr   string
	bacSubs  map[string]bool // equipo/clave suscritos por COV
	knx      *knxTunel
	knxCfg   *knxCfg
	knxDirs  map[uint16]knxDirCfg
	knxErr   string
	knxPend  map[string]float64
	knxMon   bool
	knxTgSeg int
	knxSeg   int64
	knxEsp   map[uint16][]chan knxTelegrama
	covPend  map[string]map[string]float64
	extMu    sync.Mutex
}

func (p *protoCtl) bacnet() (*bacnetCli, error) {
	p.extMu.Lock()
	defer p.extMu.Unlock()
	if p.bac != nil {
		return p.bac, nil
	}
	c, err := abrirBACnet(bacPuertoEstandar)
	if err != nil {
		p.bacErr = err.Error()
		return nil, err
	}
	c.onCOV = p.alCOV
	p.bac, p.bacErr = c, ""
	return c, nil
}

func objTipo(o bacObjCfg) (uint32, bool) {
	t, ok := bacTipos[o.Tipo]
	return t, ok && o.Tipo != "device"
}

func (p *protoCtl) bacEquipo(id string) (bacEquipoCfg, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.cfg.Bacnet {
		if e.ID == id {
			return e, true
		}
	}
	return bacEquipoCfg{}, false
}

// sondearBACnet lee los Present_Value del equipo; con COV además mantiene las suscripciones.
func (p *protoCtl) sondearBACnet(e bacEquipoCfg, stop chan struct{}, retraso time.Duration) {
	iv := time.Duration(e.Intervalo) * time.Second
	if iv < 5*time.Second {
		iv = 30 * time.Second
	}
	select {
	case <-stop:
		return
	case <-time.After(retraso):
	}
	var ultimaSus time.Time
	defer func() { // al cambiar la configuración se cancelan las suscripciones
		if e.COV && !ultimaSus.IsZero() {
			if c, err := p.bacnet(); err == nil {
				if dst, err := bacDestino(e.Host, e.Puerto, false); err == nil {
					for i, o := range e.Objetos {
						if t, ok := objTipo(o); ok {
							c.suscribirCOV(dst, covProceso(e.Instancia, i), t, o.Instancia, 0, 500*time.Millisecond)
						}
					}
				}
			}
		}
	}()
	for {
		datos := map[string]float64{}
		var fallos []string
		c, err := p.bacnet()
		var dst *net.UDPAddr
		if err == nil {
			dst, err = bacDestino(e.Host, e.Puerto, false)
		}
		if err != nil {
			fallos = append(fallos, err.Error())
		} else {
			for _, o := range e.Objetos {
				t, ok := objTipo(o)
				if !ok {
					continue
				}
				vs, err := c.leerProp(dst, t, o.Instancia, bacPropPresentValue, -1, 1500*time.Millisecond)
				if err != nil {
					fallos = append(fallos, fmt.Sprintf("%s: %v", o.Clave, err))
					if len(fallos) >= 3 && len(datos) == 0 { // equipo caído: no se insiste objeto por objeto
						break
					}
					continue
				}
				if len(vs) > 0 {
					if v, ok := vs[0].numero(); ok {
						datos[o.Clave] = v
					}
				}
			}
			if e.COV && len(datos) > 0 && time.Since(ultimaSus) > 240*time.Second {
				ultimaSus = time.Now()
				var sinCOV []string
				for i, o := range e.Objetos {
					if t, ok := objTipo(o); ok {
						if err := c.suscribirCOV(dst, covProceso(e.Instancia, i), t, o.Instancia, 300, 1500*time.Millisecond); err != nil {
							sinCOV = append(sinCOV, o.Clave)
						}
					}
				}
				if len(sinCOV) > 0 {
					p.enviarProto("proto_lecturas", "", map[string]any{"tipo": "bacnet", "id": e.ID, "datos": map[string]float64{}, "parcial": true, "aviso": fmt.Sprintf("sin COV (se sondea): %v", sinCOV), "ts": time.Now().Unix()})
				}
			}
		}
		lect := map[string]any{"tipo": "bacnet", "id": e.ID, "datos": datos, "ts": time.Now().Unix()}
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

// covProceso: identificador de suscripción estable por equipo y objeto.
func covProceso(inst uint32, i int) uint32 { return (inst%100000)*100 + uint32(i) + 1 }

// alCOV recibe una notificación: busca el equipo por su IP y el objeto, y la junta para enviarla.
func (p *protoCtl) alCOV(n bacCOV) {
	v, ok := n.valor.numero()
	if !ok {
		return
	}
	p.mu.Lock()
	var eq, clave string
	for _, e := range p.cfg.Bacnet {
		if !e.COV {
			continue
		}
		if ip := net.ParseIP(e.Host); ip != nil && !ip.Equal(n.src.IP) {
			continue
		}
		for _, o := range e.Objetos {
			if t, ok := objTipo(o); ok && t == n.tipo && o.Instancia == n.inst {
				eq, clave = e.ID, o.Clave
			}
		}
		if eq != "" {
			break
		}
	}
	p.mu.Unlock()
	if eq == "" {
		return
	}
	p.extMu.Lock()
	if p.covPend == nil {
		p.covPend = map[string]map[string]float64{}
	}
	primero := p.covPend[eq] == nil
	if primero {
		p.covPend[eq] = map[string]float64{}
	}
	p.covPend[eq][clave] = v
	p.extMu.Unlock()
	if primero { // se juntan los cambios de 1 s
		time.AfterFunc(time.Second, func() {
			p.extMu.Lock()
			d := p.covPend[eq]
			delete(p.covPend, eq)
			p.extMu.Unlock()
			p.enviarProto("proto_lecturas", "", map[string]any{"tipo": "bacnet", "id": eq, "datos": d, "parcial": true, "cov": true, "ts": time.Now().Unix()})
		})
	}
}

func (p *protoCtl) bacDescubrir(raw json.RawMessage) (any, error) {
	var a struct {
		Destino  string `json:"destino"`
		Puerto   int    `json:"puerto"`
		Segundos int    `json:"segundos"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, errors.New("petición inválida")
	}
	if a.Segundos < 1 || a.Segundos > 10 {
		a.Segundos = 3
	}
	dst, err := bacDestino(a.Destino, a.Puerto, true)
	if err != nil {
		return nil, err
	}
	c, err := p.bacnet()
	if err != nil {
		return nil, err
	}
	eqs, err := c.quienEs(dst, time.Duration(a.Segundos)*time.Second)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for _, e := range eqs {
		item := map[string]any{"instancia": e.Instancia, "host": e.Host, "puerto": e.Puerto, "vendor": e.Vendor}
		if d, err := bacDestino(e.Host, e.Puerto, false); err == nil {
			if vs, err := c.leerProp(d, 8, e.Instancia, bacPropObjectName, -1, time.Second); err == nil && len(vs) > 0 {
				item["nombre"] = vs[0].Texto
			}
		} else {
			continue // I-Am desde fuera de la red local: se ignora
		}
		out = append(out, item)
	}
	return map[string]any{"equipos": out, "puertoLocal": c.puerto}, nil
}

// bacObjetos lista los objetos de un equipo (Object_List elemento por elemento) con nombre, unidad y valor.
func (p *protoCtl) bacObjetos(raw json.RawMessage) (any, error) {
	var a struct {
		Host      string `json:"host"`
		Puerto    int    `json:"puerto"`
		Instancia uint32 `json:"instancia"`
	}
	if err := json.Unmarshal(raw, &a); err != nil || a.Instancia > 4194302 {
		return nil, errors.New("petición inválida")
	}
	dst, err := bacDestino(a.Host, a.Puerto, false)
	if err != nil {
		return nil, err
	}
	c, err := p.bacnet()
	if err != nil {
		return nil, err
	}
	vs, err := c.leerProp(dst, 8, a.Instancia, bacPropObjectList, 0, 2*time.Second)
	if err != nil {
		return nil, err
	}
	if len(vs) == 0 {
		return nil, errors.New("el equipo no informó su lista de objetos")
	}
	total := int(vs[0].Num)
	out := []map[string]any{}
	fin := time.Now().Add(25 * time.Second)
	for i := 1; i <= total && len(out) < 200 && time.Now().Before(fin); i++ {
		ov, err := c.leerProp(dst, 8, a.Instancia, bacPropObjectList, i, 1500*time.Millisecond)
		if err != nil || len(ov) == 0 || ov[0].Tag != 12 {
			continue
		}
		tn := bacTipoNombre(ov[0].ObjTipo)
		if tn == "" || tn == "device" {
			continue
		}
		o := map[string]any{"tipo": tn, "instancia": ov[0].ObjInst}
		if nv, err := c.leerProp(dst, ov[0].ObjTipo, ov[0].ObjInst, bacPropObjectName, -1, time.Second); err == nil && len(nv) > 0 {
			o["nombre"] = nv[0].Texto
		}
		if ov[0].ObjTipo <= 2 {
			if uv, err := c.leerProp(dst, ov[0].ObjTipo, ov[0].ObjInst, bacPropUnits, -1, time.Second); err == nil && len(uv) > 0 {
				o["unidadBacnet"] = int(uv[0].Num)
			}
		}
		if pv, err := c.leerProp(dst, ov[0].ObjTipo, ov[0].ObjInst, bacPropPresentValue, -1, time.Second); err == nil && len(pv) > 0 {
			if v, ok := pv[0].numero(); ok {
				o["valor"] = v
			}
		}
		out = append(out, o)
	}
	return map[string]any{"total": total, "objetos": out}, nil
}

func (p *protoCtl) bacEscribir(raw json.RawMessage) error {
	var a struct {
		Equipo    string   `json:"equipo"`
		Clave     string   `json:"clave"`
		Valor     *float64 `json:"valor"`
		Prioridad int      `json:"prioridad"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return errors.New("orden inválida")
	}
	if a.Prioridad < 8 || a.Prioridad > 16 {
		return errors.New("prioridad entre 8 y 16 (1–7 quedan para seguridad y control crítico)")
	}
	e, ok := p.bacEquipo(a.Equipo)
	if !ok {
		return errors.New("el equipo no está configurado en el agente")
	}
	for _, o := range e.Objetos {
		if o.Clave != a.Clave {
			continue
		}
		t, ok := objTipo(o)
		if !ok || t == 0 || t == 3 || t == 13 {
			return errors.New("ese objeto no se puede escribir")
		}
		dst, err := bacDestino(e.Host, e.Puerto, false)
		if err != nil {
			return err
		}
		c, err := p.bacnet()
		if err != nil {
			return err
		}
		return c.escribirProp(dst, t, o.Instancia, a.Valor, a.Prioridad, 2*time.Second)
	}
	return errors.New("el objeto no está configurado")
}

// ---------- KNX ----------

func (p *protoCtl) aplicarKNX(c *knxCfg, stop chan struct{}) {
	p.extMu.Lock()
	viejo := p.knx
	mismo := viejo != nil && c != nil && p.knxCfg != nil && p.knxCfg.Host == c.Host && p.knxCfg.Puerto == c.Puerto
	p.knxCfg = c
	p.knxDirs = map[uint16]knxDirCfg{}
	if c != nil {
		for _, d := range c.Direcciones {
			if ga, err := knxGA(d.Ga); err == nil {
				p.knxDirs[ga] = d
			}
		}
	}
	if !mismo {
		p.knx = nil
		p.knxErr = ""
	}
	p.extMu.Unlock()
	if !mismo && viejo != nil {
		viejo.Close()
	}
	if c == nil {
		return
	}
	go p.mantenerKNX(*c, stop)
	go p.leerKNXPeriodico(stop)
}

// mantenerKNX abre el túnel y lo reabre si se cae (espera creciente hasta 60 s).
func (p *protoCtl) mantenerKNX(c knxCfg, stop chan struct{}) {
	espera := 2 * time.Second
	for {
		select {
		case <-stop:
			return
		default:
		}
		p.extMu.Lock()
		t := p.knx
		p.extMu.Unlock()
		if t == nil {
			nt, err := conectarKNX(c.Host, c.Puerto, p.alTelegrama)
			p.extMu.Lock()
			if err != nil {
				p.knxErr = err.Error()
			} else {
				p.knx, p.knxErr, t = nt, "", nt
				espera = 2 * time.Second
				log.Printf("Protocolos: túnel KNX con %s (dirección %s)", nt.dir, knxIATexto(nt.ia))
			}
			p.extMu.Unlock()
			p.enviarProto("proto_lecturas", "", p.lecturaKNX(nil))
		}
		var caido chan struct{}
		if t != nil {
			caido = t.cerrado
		}
		select {
		case <-stop:
			return
		case <-caido:
			p.extMu.Lock()
			if p.knx == t {
				p.knx = nil
				if e := t.motivo(); e != nil {
					p.knxErr = e.Error()
				}
			}
			p.extMu.Unlock()
			p.enviarProto("proto_lecturas", "", p.lecturaKNX(nil))
		case <-time.After(espera):
			if t == nil && espera < 60*time.Second {
				espera *= 2
			}
		}
	}
}

func (p *protoCtl) lecturaKNX(datos map[string]float64) map[string]any {
	p.extMu.Lock()
	defer p.extMu.Unlock()
	if datos == nil {
		datos = map[string]float64{}
	}
	l := map[string]any{"tipo": "knx", "id": "bus", "datos": datos, "parcial": true, "ts": time.Now().Unix(), "conectado": p.knx != nil}
	if p.knx != nil {
		l["ia"] = knxIATexto(p.knx.ia)
	}
	if p.knx == nil && p.knxErr != "" {
		l["error"] = p.knxErr
	}
	return l
}

// alTelegrama: telegrama del bus (indicación).
func (p *protoCtl) alTelegrama(t knxTelegrama) {
	if !t.Grupo {
		return
	}
	p.extMu.Lock()
	d, conocida := p.knxDirs[t.Dst]
	var valor *float64
	if conocida && t.APCI != 0 {
		if v, err := knxDecodificar(d.Dpt, t.Corto, t.Pequeno, t.Datos); err == nil {
			valor = &v
		}
	}
	// respuestas esperadas por una lectura puntual
	if t.APCI == 1 {
		for _, ch := range p.knxEsp[t.Dst] {
			select {
			case ch <- t:
			default:
			}
		}
	}
	enviarPend := false
	if valor != nil { // todas las direcciones conocidas (el hub pasa a Telemetría solo las marcadas)
		if p.knxPend == nil {
			p.knxPend = map[string]float64{}
			enviarPend = true
		}
		p.knxPend[d.Clave] = *valor
	}
	mon := p.knxMon
	if mon {
		seg := time.Now().Unix()
		if seg != p.knxSeg {
			p.knxSeg, p.knxTgSeg = seg, 0
		}
		p.knxTgSeg++
		mon = p.knxTgSeg <= 50
	}
	p.extMu.Unlock()
	if enviarPend {
		time.AfterFunc(time.Second, func() {
			p.extMu.Lock()
			d := p.knxPend
			p.knxPend = nil
			p.extMu.Unlock()
			l := p.lecturaKNX(d)
			p.enviarProto("proto_lecturas", "", l)
		})
	}
	if mon {
		tg := map[string]any{"ts": time.Now().UnixMilli(), "src": knxIATexto(t.Src), "dst": knxGATexto(t.Dst), "tipo": t.tipo(), "hex": t.hex()}
		if valor != nil {
			tg["valor"] = *valor
		}
		p.enviarProto("proto_knx_tg", "", tg)
	}
}

func (p *protoCtl) tunelKNX() (*knxTunel, error) {
	p.extMu.Lock()
	defer p.extMu.Unlock()
	if p.knxCfg == nil {
		return nil, errors.New("KNX no está configurado en este equipo")
	}
	if p.knx == nil {
		if p.knxErr != "" {
			return nil, errors.New(p.knxErr)
		}
		return nil, errors.New("conectando con la interfaz KNX…")
	}
	return p.knx, nil
}

func (p *protoCtl) knxEscribir(raw json.RawMessage) error {
	var a struct {
		Ga    string  `json:"ga"`
		Valor float64 `json:"valor"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return errors.New("orden inválida")
	}
	ga, err := knxGA(a.Ga)
	if err != nil {
		return err
	}
	p.extMu.Lock()
	d, ok := p.knxDirs[ga]
	p.extMu.Unlock()
	if !ok || !d.Escribible {
		return errors.New("esa dirección no está configurada como escribible")
	}
	corto, peq, datos, err := knxCodificar(d.Dpt, a.Valor)
	if err != nil {
		return err
	}
	t, err := p.tunelKNX()
	if err != nil {
		return err
	}
	if err := t.enviar(ga, 2, corto, peq, datos); err != nil {
		return err
	}
	{ // el propio telegrama no vuelve por el túnel: se refleja
		v, _ := knxDecodificar(d.Dpt, corto, peq, datos)
		p.enviarProto("proto_lecturas", "", p.lecturaKNX(map[string]float64{d.Clave: v}))
	}
	return nil
}

// knxLeer manda GroupValueRead y espera la respuesta (3 s).
func (p *protoCtl) knxLeer(raw json.RawMessage) (any, error) {
	var a struct {
		Ga string `json:"ga"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, errors.New("petición inválida")
	}
	ga, err := knxGA(a.Ga)
	if err != nil {
		return nil, err
	}
	p.extMu.Lock()
	d, ok := p.knxDirs[ga]
	p.extMu.Unlock()
	if !ok {
		return nil, errors.New("esa dirección no está configurada")
	}
	t, err := p.tunelKNX()
	if err != nil {
		return nil, err
	}
	ch := make(chan knxTelegrama, 1)
	p.extMu.Lock()
	if p.knxEsp == nil {
		p.knxEsp = map[uint16][]chan knxTelegrama{}
	}
	p.knxEsp[ga] = append(p.knxEsp[ga], ch)
	p.extMu.Unlock()
	defer func() {
		p.extMu.Lock()
		l := p.knxEsp[ga]
		for i, x := range l {
			if x == ch {
				p.knxEsp[ga] = append(l[:i], l[i+1:]...)
				break
			}
		}
		if len(p.knxEsp[ga]) == 0 {
			delete(p.knxEsp, ga)
		}
		p.extMu.Unlock()
	}()
	if err := t.enviar(ga, 0, true, 0, nil); err != nil {
		return nil, err
	}
	select {
	case tg := <-ch:
		v, err := knxDecodificar(d.Dpt, tg.Corto, tg.Pequeno, tg.Datos)
		res := map[string]any{"hex": tg.hex(), "src": knxIATexto(tg.Src)}
		if err == nil {
			res["valor"] = v
		}
		return res, nil
	case <-time.After(3 * time.Second):
		return nil, errors.New("ningún equipo respondió la lectura (¿la dirección tiene la bandera de lectura en ETS?)")
	}
}

// leerKNXPeriodico manda GroupValueRead a las direcciones con "leer" > 0.
func (p *protoCtl) leerKNXPeriodico(stop chan struct{}) {
	ultimo := map[uint16]time.Time{}
	for {
		select {
		case <-stop:
			return
		case <-time.After(5 * time.Second):
		}
		p.extMu.Lock()
		t := p.knx
		var tocan []uint16
		for ga, d := range p.knxDirs {
			if d.Leer > 0 && time.Since(ultimo[ga]) >= time.Duration(d.Leer)*time.Second {
				tocan = append(tocan, ga)
			}
		}
		p.extMu.Unlock()
		if t == nil {
			continue
		}
		for i, ga := range tocan {
			if i >= 10 { // máx. 10 lecturas por vuelta (no saturar el bus)
				break
			}
			ultimo[ga] = time.Now()
			t.enviar(ga, 0, true, 0, nil)
			time.Sleep(100 * time.Millisecond)
		}
	}
}

func (p *protoCtl) knxMonitor(raw json.RawMessage) {
	var a struct {
		Activo bool `json:"activo"`
	}
	if json.Unmarshal(raw, &a) == nil {
		p.extMu.Lock()
		p.knxMon = a.Activo
		p.extMu.Unlock()
	}
}

func (p *protoCtl) estadoExt() map[string]any {
	p.extMu.Lock()
	defer p.extMu.Unlock()
	out := map[string]any{}
	if p.bac != nil || p.bacErr != "" {
		b := map[string]any{"error": p.bacErr}
		if p.bac != nil {
			b["puertoLocal"] = p.bac.puerto
		}
		out["bacnet"] = b
	}
	if p.knxCfg != nil {
		k := map[string]any{"conectado": p.knx != nil, "error": p.knxErr, "monitor": p.knxMon}
		if p.knx != nil {
			k["ia"] = knxIATexto(p.knx.ia)
		}
		out["knx"] = k
	}
	return out
}
