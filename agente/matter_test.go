package main

// Pruebas del puente Matter (v1.6) contra un controlador simulado con la misma API WebSocket que
// matterjs-server / python-matter-server: server_info al conectar, start_listening, eventos,
// commission_with_code, device_command, remove_node y set_thread_dataset.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type fakeMatter struct {
	mu       sync.Mutex
	conn     *websocket.Conn
	nodos    map[int64]map[string]any
	dataset  string
	threadOK bool
	comandos []string
}

func (f *fakeMatter) nodo(id int64) map[string]any {
	return map[string]any{"node_id": id, "available": true, "is_bridge": false, "attributes": f.nodos[id]}
}

func (f *fakeMatter) servir(t *testing.T) *httptest.Server {
	up := websocket.Upgrader{}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		f.mu.Lock()
		f.conn = c
		ok := f.threadOK
		f.mu.Unlock()
		_ = c.WriteJSON(map[string]any{"fabric_id": 1, "compressed_fabric_id": 2, "schema_version": 11, "min_supported_schema_version": 9,
			"sdk_version": "matter.js-prueba", "wifi_credentials_set": false, "thread_credentials_set": ok, "bluetooth_enabled": true})
		for {
			var m struct {
				ID   string         `json:"message_id"`
				Cmd  string         `json:"command"`
				Args map[string]any `json:"args"`
			}
			if c.ReadJSON(&m) != nil {
				return
			}
			f.mu.Lock()
			res := any(nil)
			var evento map[string]any
			switch m.Cmd {
			case "start_listening":
				lista := []any{}
				for id := range f.nodos {
					lista = append(lista, f.nodo(id))
				}
				res = lista
			case "set_thread_dataset":
				f.dataset, _ = m.Args["dataset"].(string)
			case "commission_with_code":
				f.nodos[7] = map[string]any{"0/40/1": "Eve", "0/40/3": "Eve Energy", "0/53/1": 3.0, "1/6/0": false, "1/144/8": 15000.0, "1/29/0": []any{1, 2}}
				res = f.nodo(7)
				evento = map[string]any{"event": "node_added", "data": f.nodo(7)}
			case "device_command":
				f.comandos = append(f.comandos, m.Args["command_name"].(string))
				id := int64(m.Args["node_id"].(float64))
				f.nodos[id]["1/6/0"] = m.Args["command_name"] == "On"
				evento = map[string]any{"event": "attribute_updated", "data": []any{id, "1/6/0", m.Args["command_name"] == "On"}}
			case "remove_node":
				delete(f.nodos, int64(m.Args["node_id"].(float64)))
			default:
				_ = c.WriteJSON(map[string]any{"message_id": m.ID, "error_code": 9, "details": "comando desconocido"})
				f.mu.Unlock()
				continue
			}
			f.mu.Unlock()
			_ = c.WriteJSON(map[string]any{"message_id": m.ID, "result": res})
			if evento != nil {
				_ = c.WriteJSON(evento)
			}
		}
	}))
}

// recolector de lo que el agente le manda al hub
type hubFalso struct {
	mu   sync.Mutex
	msgs []msg
}

func (h *hubFalso) send(m msg) { h.mu.Lock(); h.msgs = append(h.msgs, m); h.mu.Unlock() }

func (h *hubFalso) esperar(t *testing.T, cond func(msg) bool) msg {
	t.Helper()
	fin := time.Now().Add(8 * time.Second)
	for time.Now().Before(fin) {
		h.mu.Lock()
		for i := len(h.msgs) - 1; i >= 0; i-- {
			if cond(h.msgs[i]) {
				m := h.msgs[i]
				h.mu.Unlock()
				return m
			}
		}
		h.mu.Unlock()
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("no llegó el mensaje esperado")
	return msg{}
}

func estadoDe(m msg) matterEstado {
	var e matterEstado
	_ = json.Unmarshal(m.Matter, &e)
	return e
}

func TestMatterQuiereSoloClustersConocidos(t *testing.T) {
	for _, r := range []string{"1/6/0", "0/40/3", "1/1026/0", "1/144/8", "0/53/1"} {
		if !matterQuiere(r) {
			t.Errorf("%s debería viajar", r)
		}
	}
	for _, r := range []string{"1/29/0", "0/40/2", "0/53/9", "1/6/16384", "x/6/0", "1/6"} {
		if matterQuiere(r) {
			t.Errorf("%s no debería viajar", r)
		}
	}
}

func TestMatterPuente(t *testing.T) {
	dir := t.TempDir()
	fm := &fakeMatter{nodos: map[int64]map[string]any{
		3: {"0/40/1": "Aqara", "0/40/3": "Sensor T/H", "1/1026/0": 2215.0, "1/1029/0": 4870.0, "0/47/12": 180.0, "0/53/1": 2.0, "0/62/0": "certificados que no deben salir"},
	}}
	srv := fm.servir(t)
	defer srv.Close()
	ds := filepath.Join(dir, "thread-dataset")
	if err := os.WriteFile(ds, []byte("0e080000000000010000000300000f35060004001fffe0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := nuevoMatter()
	c.url = "ws" + strings.TrimPrefix(srv.URL, "http")
	c.dataset = ds
	c.threadInfo = filepath.Join(dir, "no-existe.json")
	h := &hubFalso{}
	c.conectar(h.send)

	// sin activar no se conecta ni informa
	time.Sleep(100 * time.Millisecond)
	if len(h.msgs) != 0 {
		t.Fatalf("no debería informar sin activar: %v", h.msgs)
	}
	c.manejarMensaje(msg{Type: "matter_config", Matter: json.RawMessage(`{"activo":true}`)})
	defer c.activar(false)

	m := h.esperar(t, func(m msg) bool { e := estadoDe(m); return m.Type == "matter_estado" && e.Conectado && len(e.Nodos) == 1 && e.Servidor.Thread })
	e := estadoDe(m)
	if e.Servidor.SDK != "matter.js-prueba" || !e.Servidor.Bluetooth {
		t.Errorf("servidor: %+v", e.Servidor)
	}
	n := e.Nodos[0]
	if n.ID != 3 || n.Atributos["1/1026/0"] != 2215.0 || n.Atributos["0/47/12"] != 180.0 {
		t.Errorf("nodo: %+v", n)
	}
	if _, ok := n.Atributos["0/62/0"]; ok {
		t.Errorf("un cluster desconocido viajó al hub")
	}
	fm.mu.Lock()
	if !strings.HasPrefix(fm.dataset, "0e0800") {
		t.Errorf("el dataset Thread no llegó al controlador: %q", fm.dataset)
	}
	fm.mu.Unlock()

	// emparejar con código
	c.manejarMensaje(msg{Type: "matter_comisionar", ID: "a1", Matter: json.RawMessage(`{"codigo":"3497-011-2332"}`)})
	r := h.esperar(t, func(m msg) bool { return m.ID == "a1" })
	if r.Type != "matter_error" { // con guiones no es un código válido para el agente: el hub lo limpia antes
		t.Fatalf("esperaba error con un código mal formado: %+v", r)
	}
	c.manejarMensaje(msg{Type: "matter_comisionar", ID: "a2", Matter: json.RawMessage(`{"codigo":"34970112332"}`)})
	r = h.esperar(t, func(m msg) bool { return m.ID == "a2" })
	if r.Type != "matter_ok" || !strings.Contains(string(r.Matter), `"nodo":7`) {
		t.Fatalf("emparejar: %+v %s", r, r.Matter)
	}
	h.esperar(t, func(m msg) bool { e := estadoDe(m); return m.Type == "matter_estado" && len(e.Nodos) == 2 })

	// encender: llega el comando y el atributo actualizado vuelve en el estado
	c.manejarMensaje(msg{Type: "matter_comando", ID: "b1", Matter: json.RawMessage(`{"nodo":7,"endpoint":1,"cluster":6,"comando":"On","payload":{}}`)})
	if r := h.esperar(t, func(m msg) bool { return m.ID == "b1" }); r.Type != "matter_ok" {
		t.Fatalf("encender: %+v", r)
	}
	h.esperar(t, func(m msg) bool {
		for _, n := range estadoDe(m).Nodos {
			if n.ID == 7 && n.Atributos["1/6/0"] == true {
				return true
			}
		}
		return false
	})
	// comandos fuera de la lista no se ejecutan
	c.manejarMensaje(msg{Type: "matter_comando", ID: "b2", Matter: json.RawMessage(`{"nodo":7,"endpoint":1,"cluster":257,"comando":"UnlockDoor","payload":{}}`)})
	if r := h.esperar(t, func(m msg) bool { return m.ID == "b2" }); r.Type != "matter_error" {
		t.Fatalf("un comando no permitido se aceptó: %+v", r)
	}
	fm.mu.Lock()
	if len(fm.comandos) != 1 {
		t.Errorf("comandos que llegaron al controlador: %v", fm.comandos)
	}
	fm.mu.Unlock()

	// error del controlador → matter_error con el detalle
	c.manejarMensaje(msg{Type: "matter_wifi", ID: "c1", Matter: json.RawMessage(`{"ssid":"Oficina","clave":"secreta"}`)})
	if r := h.esperar(t, func(m msg) bool { return m.ID == "c1" }); r.Type != "matter_error" || !strings.Contains(r.Message, "comando desconocido") {
		t.Fatalf("wifi: %+v", r)
	}

	// quitar
	c.manejarMensaje(msg{Type: "matter_quitar", ID: "d1", Matter: json.RawMessage(`{"nodo":3}`)})
	if r := h.esperar(t, func(m msg) bool { return m.ID == "d1" }); r.Type != "matter_ok" {
		t.Fatalf("quitar: %+v", r)
	}
	h.esperar(t, func(m msg) bool { e := estadoDe(m); return m.Type == "matter_estado" && len(e.Nodos) == 1 && e.Nodos[0].ID == 7 })

	// el controlador se cae → estado desconectado con el motivo
	h.mu.Lock()
	h.msgs = nil
	h.mu.Unlock()
	fm.mu.Lock()
	_ = fm.conn.Close() // la conexión ya tomada por el WebSocket no la cierra CloseClientConnections
	fm.mu.Unlock()
	h.esperar(t, func(m msg) bool { return m.Type == "matter_estado" && !estadoDe(m).Conectado && estadoDe(m).Error != "" })
	// y se reconecta solo
	h.esperar(t, func(m msg) bool { return m.Type == "matter_estado" && estadoDe(m).Conectado })
}

func TestMatterSinControlador(t *testing.T) {
	c := nuevoMatter()
	c.url = "ws://127.0.0.1:1/ws"
	h := &hubFalso{}
	c.conectar(h.send)
	c.activar(true)
	defer c.activar(false)
	m := h.esperar(t, func(m msg) bool { return m.Type == "matter_estado" && !estadoDe(m).Conectado && estadoDe(m).Error != "" })
	if !strings.Contains(estadoDe(m).Error, "iit-matter.sh") {
		t.Errorf("el motivo debería orientar a instalar el controlador: %q", estadoDe(m).Error)
	}
	c.manejarMensaje(msg{Type: "matter_comando", ID: "x", Matter: json.RawMessage(`{"nodo":1,"endpoint":1,"cluster":6,"comando":"On"}`)})
	if r := h.esperar(t, func(m msg) bool { return m.ID == "x" }); r.Type != "matter_error" {
		t.Fatalf("sin controlador debería fallar: %+v", r)
	}
}
