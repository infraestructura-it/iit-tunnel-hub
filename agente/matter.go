package main

// Matter / Thread (v1.6): el agente es el puente entre el hub y el controlador Matter de la Raspberry
// (matterjs-server de la Open Home Foundation, que deja el instalador iit-matter.sh en 127.0.0.1:5580).
//
// El hub enciende o apaga esta parte con "matter_config" (el módulo se activa por equipo, solo donde hace
// falta). Con el módulo activo el agente se conecta al WebSocket del controlador, pide "start_listening"
// y mantiene el estado de los nodos; al hub le manda "matter_estado" (como mucho uno por segundo y uno
// completo cada 30 s) con SOLO los atributos de los clusters que el hub entiende (ver matterAttrs).
//
// Órdenes del hub (con id, responde "matter_ok" o "matter_error"):
//   matter_comisionar {codigo, soloRed}           → commission_with_code
//   matter_comando {nodo, endpoint, cluster, comando, payload} → device_command
//   matter_quitar {nodo}                          → remove_node
//   matter_wifi {ssid, clave}                     → set_wifi_credentials (no se guarda en el agente)
// Si la sede tiene Thread (OpenThread Border Router), el instalador deja el "dataset" de la red en
// /etc/iit-matter/thread-dataset y el agente se lo entrega al controlador cuando este no lo tiene.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// cluster → atributos que viajan al hub. Debe coincidir con ATTRS de api/src/matter.js.
var matterAttrs = map[int][]int{
	6: {0}, 8: {0}, 40: {1, 3, 5, 10, 15}, 47: {12}, 53: {1}, 54: {4}, 55: {0}, 57: {1, 3, 5}, 69: {0},
	144: {4, 5, 8}, 145: {1}, 257: {0}, 513: {0, 17, 18},
	1024: {0}, 1026: {0}, 1027: {0}, 1029: {0}, 1030: {0}, 1037: {0}, 1066: {0},
}

var matterPathRE = regexp.MustCompile(`^(\d{1,5})/(\d{1,7})/(\d{1,7})$`)

// matterQuiere dice si un atributo "endpoint/cluster/atributo" se reenvía al hub.
func matterQuiere(ruta string) bool {
	m := matterPathRE.FindStringSubmatch(ruta)
	if m == nil {
		return false
	}
	c, _ := strconv.Atoi(m[2])
	a, _ := strconv.Atoi(m[3])
	for _, x := range matterAttrs[c] {
		if x == a {
			return true
		}
	}
	return false
}

type matterNodo struct {
	ID         int64          `json:"id"`
	Disponible bool           `json:"disponible"`
	Puente     bool           `json:"puente"`
	Atributos  map[string]any `json:"atributos"`
}

type matterServidor struct {
	SDK       string `json:"sdk"`
	Thread    bool   `json:"thread"`
	Wifi      bool   `json:"wifi"`
	Bluetooth bool   `json:"bluetooth"`
}

type matterEstado struct {
	Conectado bool            `json:"conectado"`
	Error     string          `json:"error,omitempty"`
	Servidor  matterServidor  `json:"servidor"`
	Thread    json.RawMessage `json:"thread,omitempty"`
	Nodos     []*matterNodo   `json:"nodos"`
}

// mensajes del controlador (API compatible con python-matter-server)
type mtMsg struct {
	MessageID string          `json:"message_id,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	ErrorCode *int            `json:"error_code,omitempty"`
	Details   string          `json:"details,omitempty"`
	Event     string          `json:"event,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	// server_info (primer mensaje al conectar)
	SDKVersion           string `json:"sdk_version,omitempty"`
	SchemaVersion        int    `json:"schema_version,omitempty"`
	ThreadCredentialsSet *bool  `json:"thread_credentials_set,omitempty"`
	WifiCredentialsSet   *bool  `json:"wifi_credentials_set,omitempty"`
	BluetoothEnabled     *bool  `json:"bluetooth_enabled,omitempty"`
}

type mtNodeData struct {
	NodeID     int64          `json:"node_id"`
	Available  bool           `json:"available"`
	IsBridge   bool           `json:"is_bridge"`
	Attributes map[string]any `json:"attributes"`
}

type mtResp struct {
	result json.RawMessage
	err    error
}

type matterCtl struct {
	mu         sync.Mutex
	send       func(msg)
	activo     bool
	url        string
	dataset    string // archivo con el dataset Thread (hex)
	threadInfo string // archivo con el resumen de la red Thread (json)
	stop       chan struct{}
	conn       *websocket.Conn
	wmu        sync.Mutex
	conectado  bool
	errMsg     string
	servidor   matterServidor
	nodos      map[int64]*matterNodo
	pend       map[string]chan mtResp
	seq        int
	cambio     chan struct{}
}

var matterGlobal = nuevoMatter()

func nuevoMatter() *matterCtl {
	url := os.Getenv("IIT_MATTER_URL")
	if url == "" {
		url = "ws://127.0.0.1:5580/ws"
	}
	ds := os.Getenv("IIT_MATTER_DATASET")
	if ds == "" {
		ds = "/etc/iit-matter/thread-dataset"
	}
	ti := os.Getenv("IIT_MATTER_THREAD")
	if ti == "" {
		ti = "/etc/iit-matter/thread.json"
	}
	return &matterCtl{url: url, dataset: ds, threadInfo: ti, nodos: map[int64]*matterNodo{}, pend: map[string]chan mtResp{}, cambio: make(chan struct{}, 1)}
}

// conectar engancha (o suelta, con nil) el envío al hub.
func (c *matterCtl) conectar(send func(msg)) {
	c.mu.Lock()
	c.send = send
	c.mu.Unlock()
	if send != nil {
		c.avisar()
	}
}

func (c *matterCtl) enviar(m msg) {
	c.mu.Lock()
	s := c.send
	c.mu.Unlock()
	if s != nil {
		s(m)
	}
}

// avisar marca que hay estado nuevo para mandar al hub.
func (c *matterCtl) avisar() {
	select {
	case c.cambio <- struct{}{}:
	default:
	}
}

// manejarMensaje atiende lo que manda el hub. Devuelve true si era de Matter.
func (c *matterCtl) manejarMensaje(m msg) bool {
	if !strings.HasPrefix(m.Type, "matter_") {
		return false
	}
	var a struct {
		Activo  bool            `json:"activo"`
		Codigo  string          `json:"codigo"`
		SoloRed bool            `json:"soloRed"`
		Nodo    int64           `json:"nodo"`
		Endp    int             `json:"endpoint"`
		Cluster int             `json:"cluster"`
		Comando string          `json:"comando"`
		Payload json.RawMessage `json:"payload"`
		SSID    string          `json:"ssid"`
		Clave   string          `json:"clave"`
	}
	if len(m.Matter) > 0 {
		_ = json.Unmarshal(m.Matter, &a)
	}
	if m.Type == "matter_config" {
		c.activar(a.Activo)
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
		case "matter_comisionar":
			res, err = c.comisionar(a.Codigo, a.SoloRed)
		case "matter_comando":
			err = c.comando(a.Nodo, a.Endp, a.Cluster, a.Comando, a.Payload)
		case "matter_quitar":
			err = c.quitar(a.Nodo)
		case "matter_wifi":
			if a.SSID == "" || len(a.SSID) > 32 || len(a.Clave) > 64 {
				err = errors.New("red Wi-Fi inválida")
			} else {
				_, err = c.llamar("set_wifi_credentials", map[string]any{"ssid": a.SSID, "credentials": a.Clave}, 20*time.Second)
			}
		default:
			err = fmt.Errorf("orden desconocida: %s", m.Type)
		}
		if err != nil {
			c.enviar(msg{Type: "matter_error", ID: m.ID, Message: err.Error()})
			return
		}
		raw, _ := json.Marshal(res)
		c.enviar(msg{Type: "matter_ok", ID: m.ID, Matter: raw})
	}()
	return true
}

// activar enciende o apaga la conexión con el controlador local.
func (c *matterCtl) activar(on bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if on == c.activo {
		return
	}
	c.activo = on
	if on {
		c.stop = make(chan struct{})
		go c.bucle(c.stop)
		go c.informar(c.stop)
		log.Printf("Matter: activo (%s)", c.url)
	} else {
		close(c.stop)
		if c.conn != nil {
			_ = c.conn.Close()
		}
		c.conectado = false
		c.nodos = map[int64]*matterNodo{}
		log.Printf("Matter: desactivado")
	}
}

// bucle mantiene la conexión con el controlador (reintenta con espera creciente).
func (c *matterCtl) bucle(stop chan struct{}) {
	espera := 2 * time.Second
	for {
		select {
		case <-stop:
			return
		default:
		}
		ini := time.Now()
		err := c.sesion(stop)
		c.mu.Lock()
		c.conectado = false
		if err != nil {
			c.errMsg = err.Error()
		}
		for id, ch := range c.pend {
			ch <- mtResp{err: errors.New("se perdió la conexión con el controlador Matter")}
			delete(c.pend, id)
		}
		c.mu.Unlock()
		c.avisar()
		if time.Since(ini) > time.Minute {
			espera = 2 * time.Second
		}
		select {
		case <-stop:
			return
		case <-time.After(espera):
		}
		if espera < 30*time.Second {
			espera *= 2
		}
	}
}

func (c *matterCtl) sesion(stop chan struct{}) error {
	d := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	conn, _, err := d.Dial(c.url, nil)
	if err != nil {
		return fmt.Errorf("el controlador Matter no responde en %s (¿instaló iit-matter.sh?)", c.url)
	}
	conn.SetReadLimit(16 << 20)
	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()
	defer conn.Close()
	go func() {
		<-stop
		_ = conn.Close()
	}()
	// primer mensaje: server_info
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	var info mtMsg
	if err := conn.ReadJSON(&info); err != nil {
		return fmt.Errorf("el controlador Matter no saludó: %v", err)
	}
	c.mu.Lock()
	c.aplicarInfo(info)
	c.conectado = true
	c.errMsg = ""
	c.mu.Unlock()
	log.Printf("Matter: conectado al controlador (sdk %s)", info.SDKVersion)

	// lector en segundo plano; las respuestas se entregan por message_id
	leido := make(chan error, 1)
	go func() {
		for {
			_ = conn.SetReadDeadline(time.Now().Add(5 * time.Minute))
			var m mtMsg
			if err := conn.ReadJSON(&m); err != nil {
				leido <- err
				return
			}
			c.procesar(m)
		}
	}()
	res, err := c.llamar("start_listening", nil, 60*time.Second)
	if err != nil {
		return err
	}
	var nodos []mtNodeData
	if err := json.Unmarshal(res, &nodos); err == nil {
		c.mu.Lock()
		c.nodos = map[int64]*matterNodo{}
		for _, n := range nodos {
			c.nodos[n.NodeID] = filtrarNodo(n)
		}
		c.mu.Unlock()
	}
	c.avisar()
	c.thread()
	return <-leido
}

func (c *matterCtl) aplicarInfo(m mtMsg) {
	if m.SDKVersion != "" {
		c.servidor.SDK = m.SDKVersion
	}
	if m.ThreadCredentialsSet != nil {
		c.servidor.Thread = *m.ThreadCredentialsSet
	}
	if m.WifiCredentialsSet != nil {
		c.servidor.Wifi = *m.WifiCredentialsSet
	}
	if m.BluetoothEnabled != nil {
		c.servidor.Bluetooth = *m.BluetoothEnabled
	}
}

// thread le entrega al controlador el dataset de la red Thread de la sede, si existe y no lo tiene.
func (c *matterCtl) thread() {
	c.mu.Lock()
	tiene := c.servidor.Thread
	c.mu.Unlock()
	if tiene {
		return
	}
	raw, err := os.ReadFile(c.dataset)
	if err != nil {
		return
	}
	ds := strings.TrimSpace(string(raw))
	if !regexp.MustCompile(`^[0-9a-fA-F]{20,512}$`).MatchString(ds) {
		log.Printf("Matter: dataset Thread inválido en %s", c.dataset)
		return
	}
	if _, err := c.llamar("set_thread_dataset", map[string]any{"dataset": ds}, 20*time.Second); err != nil {
		log.Printf("Matter: no se pudo entregar el dataset Thread: %v", err)
		return
	}
	c.mu.Lock()
	c.servidor.Thread = true
	c.mu.Unlock()
	log.Printf("Matter: red Thread configurada en el controlador")
	c.avisar()
}

func filtrarNodo(n mtNodeData) *matterNodo {
	out := &matterNodo{ID: n.NodeID, Disponible: n.Available, Puente: n.IsBridge, Atributos: map[string]any{}}
	for k, v := range n.Attributes {
		if matterQuiere(k) {
			out.Atributos[k] = v
		}
	}
	return out
}

// procesar atiende un mensaje del controlador: respuesta a una llamada o evento.
func (c *matterCtl) procesar(m mtMsg) {
	if m.MessageID != "" && m.Event == "" {
		c.mu.Lock()
		ch := c.pend[m.MessageID]
		delete(c.pend, m.MessageID)
		c.mu.Unlock()
		if ch != nil {
			if m.ErrorCode != nil {
				det := m.Details
				if det == "" {
					det = fmt.Sprintf("código %d", *m.ErrorCode)
				}
				ch <- mtResp{err: fmt.Errorf("el controlador Matter respondió: %s", det)}
			} else {
				ch <- mtResp{result: m.Result}
			}
		}
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	switch m.Event {
	case "node_added", "node_updated":
		var n mtNodeData
		if json.Unmarshal(m.Data, &n) == nil && n.NodeID > 0 {
			c.nodos[n.NodeID] = filtrarNodo(n)
		}
	case "node_removed":
		var id int64
		if json.Unmarshal(m.Data, &id) == nil {
			delete(c.nodos, id)
		}
	case "attribute_updated":
		var d []json.RawMessage
		if json.Unmarshal(m.Data, &d) != nil || len(d) != 3 {
			return
		}
		var id int64
		var ruta string
		var v any
		if json.Unmarshal(d[0], &id) != nil || json.Unmarshal(d[1], &ruta) != nil || json.Unmarshal(d[2], &v) != nil {
			return
		}
		if n := c.nodos[id]; n != nil && matterQuiere(ruta) {
			n.Atributos[ruta] = v
		} else {
			return
		}
	case "server_info_updated":
		var info mtMsg
		if json.Unmarshal(m.Data, &info) == nil {
			c.aplicarInfo(info)
		}
	default:
		return
	}
	c.avisar()
}

// llamar manda un comando al controlador y espera su respuesta.
func (c *matterCtl) llamar(cmd string, args any, timeout time.Duration) (json.RawMessage, error) {
	c.mu.Lock()
	conn := c.conn
	if !c.conectado || conn == nil {
		c.mu.Unlock()
		return nil, errors.New("el controlador Matter de la Raspberry no está conectado")
	}
	c.seq++
	id := fmt.Sprintf("iit-%d", c.seq)
	ch := make(chan mtResp, 1)
	c.pend[id] = ch
	c.mu.Unlock()
	body := map[string]any{"message_id": id, "command": cmd}
	if args != nil {
		body["args"] = args
	}
	c.wmu.Lock()
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	err := conn.WriteJSON(body)
	c.wmu.Unlock()
	if err != nil {
		c.mu.Lock()
		delete(c.pend, id)
		c.mu.Unlock()
		return nil, err
	}
	select {
	case r := <-ch:
		return r.result, r.err
	case <-time.After(timeout):
		c.mu.Lock()
		delete(c.pend, id)
		c.mu.Unlock()
		return nil, fmt.Errorf("el controlador Matter no respondió a tiempo (%s)", cmd)
	}
}

func (c *matterCtl) comisionar(codigo string, soloRed bool) (any, error) {
	codigo = strings.TrimSpace(codigo)
	if !regexp.MustCompile(`^(MT:[0-9A-Z.\-]{10,250}|\d{11}|\d{21})$`).MatchString(codigo) {
		return nil, errors.New("código de emparejamiento inválido")
	}
	args := map[string]any{"code": codigo}
	if soloRed {
		args["network_only"] = true
	}
	res, err := c.llamar("commission_with_code", args, 140*time.Second)
	if err != nil {
		return nil, err
	}
	var n mtNodeData
	if json.Unmarshal(res, &n) == nil && n.NodeID > 0 {
		c.mu.Lock()
		c.nodos[n.NodeID] = filtrarNodo(n)
		c.mu.Unlock()
		c.avisar()
	}
	return map[string]any{"nodo": n.NodeID}, nil
}

func (c *matterCtl) comando(nodo int64, ep, cluster int, nombre string, payload json.RawMessage) error {
	if nodo < 1 || ep < 0 || ep > 65534 || cluster < 0 {
		return errors.New("orden inválida")
	}
	// solo lo que el hub sabe pedir (On/Off/Toggle y MoveToLevelWithOnOff): el agente no ejecuta comandos libres
	permitidos := map[int][]string{6: {"On", "Off", "Toggle"}, 8: {"MoveToLevelWithOnOff"}}
	ok := false
	for _, x := range permitidos[cluster] {
		ok = ok || x == nombre
	}
	if !ok {
		return fmt.Errorf("comando no permitido: %d/%s", cluster, nombre)
	}
	var pl map[string]any
	if len(payload) > 0 {
		if err := json.Unmarshal(payload, &pl); err != nil {
			return errors.New("orden inválida")
		}
	}
	if pl == nil {
		pl = map[string]any{}
	}
	_, err := c.llamar("device_command", map[string]any{"node_id": nodo, "endpoint_id": ep, "cluster_id": cluster, "command_name": nombre, "payload": pl}, 12*time.Second)
	return err
}

func (c *matterCtl) quitar(nodo int64) error {
	if nodo < 1 {
		return errors.New("dispositivo inválido")
	}
	if _, err := c.llamar("remove_node", map[string]any{"node_id": nodo}, 25*time.Second); err != nil {
		return err
	}
	c.mu.Lock()
	delete(c.nodos, nodo)
	c.mu.Unlock()
	c.avisar()
	return nil
}

// estado arma lo que se manda al hub.
func (c *matterCtl) estado() matterEstado {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := matterEstado{Conectado: c.conectado, Servidor: c.servidor, Nodos: []*matterNodo{}}
	if !c.conectado {
		e.Error = c.errMsg
	}
	for _, n := range c.nodos {
		cp := &matterNodo{ID: n.ID, Disponible: n.Disponible, Puente: n.Puente, Atributos: map[string]any{}}
		for k, v := range n.Atributos {
			cp.Atributos[k] = v
		}
		e.Nodos = append(e.Nodos, cp)
	}
	if raw, err := os.ReadFile(c.threadInfo); err == nil && json.Valid(raw) && len(raw) < 2048 {
		e.Thread = json.RawMessage(raw)
	}
	return e
}

// informar manda el estado al hub: al cambiar (como mucho uno por segundo) y completo cada 30 s.
func (c *matterCtl) informar(stop chan struct{}) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-c.cambio:
		case <-tick.C:
		}
		raw, err := json.Marshal(c.estado())
		if err == nil {
			c.enviar(msg{Type: "matter_estado", Matter: raw})
		}
		select {
		case <-stop:
			return
		case <-time.After(time.Second):
		}
	}
}
