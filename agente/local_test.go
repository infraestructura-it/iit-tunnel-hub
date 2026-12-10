package main

import (
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPBKDF2VectoresRFC(t *testing.T) {
	// RFC 7914 §11 / vectores conocidos de PBKDF2-HMAC-SHA256
	if h := hex.EncodeToString(pbkdf2SHA256([]byte("password"), []byte("salt"), 1)); h != "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b" {
		t.Fatal(h)
	}
	if h := hex.EncodeToString(pbkdf2SHA256([]byte("password"), []byte("salt"), 4096)); h != "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a" {
		t.Fatal(h)
	}
}

func cfgLocal(pin, modo, acceso string) localCfg {
	sal := []byte("sal-de-prueba-16")
	c := localCfg{Activo: true, Puerto: 8085, Acceso: acceso, Modo: modo, Iter: 1000}
	if pin != "" {
		c.Sal = hex.EncodeToString(sal)
		c.Hash = hex.EncodeToString(pbkdf2SHA256([]byte(pin), sal, 1000))
	}
	return c
}

type clienteLocal struct {
	t     *testing.T
	srv   *httptest.Server
	cook  string
	extra map[string]string
}

func (c *clienteLocal) req(method, path, body string) (int, map[string]any) {
	r, _ := http.NewRequest(method, c.srv.URL+path, strings.NewReader(body))
	r.Header.Set("X-Requested-With", "iit-local")
	r.Header.Set("Content-Type", "application/json")
	for k, v := range c.extra {
		r.Header.Set(k, v)
	}
	if c.cook != "" {
		r.Header.Set("Cookie", "iit_local="+c.cook)
	}
	res, err := http.DefaultClient.Do(r)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	for _, ck := range res.Cookies() {
		if ck.Name == "iit_local" {
			c.cook = ck.Value
		}
	}
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func panelPrueba(t *testing.T, c localCfg) (*gpioCtl, *panelLocal, *clienteLocal, *time.Time) {
	g := nuevoCtlPrueba(t, t.TempDir())
	cfg := cfgPrueba
	cfg.Equipo = "Tablero bombas"
	cfg.Pines = append([]pinCfg(nil), cfgPrueba.Pines...)
	cfg.Pines[0].Nombre, cfg.Pines[0].TextoOn = "Bomba", "Encendida"
	g.aplicar(cfg, nil)
	reloj := time.Now()
	p := &panelLocal{g: g, sesiones: map[string]time.Time{}, fallos: map[string][]time.Time{}, ahora: func() time.Time { return reloj }, cfg: c}
	srv := httptest.NewServer(p.rutas())
	t.Cleanup(srv.Close)
	return g, p, &clienteLocal{t: t, srv: srv}, &reloj
}

func TestPanelLocalPINSesionYAcciones(t *testing.T) {
	g, _, cl, reloj := panelPrueba(t, cfgLocal("2468", "control", "red"))
	if code, out := cl.req("GET", "/api/estado", ""); code != 401 || out["equipo"] != "Tablero bombas" {
		t.Fatalf("sin sesión: %d %v", code, out)
	}
	for i := 0; i < 5; i++ {
		if code, _ := cl.req("POST", "/api/entrar", `{"pin":"1111"}`); code != 401 {
			t.Fatalf("PIN malo: %d", code)
		}
	}
	if code, _ := cl.req("POST", "/api/entrar", `{"pin":"2468"}`); code != 429 {
		t.Fatalf("tras 5 fallos debe esperar: %d", code)
	}
	*reloj = reloj.Add(16 * time.Minute)
	if code, _ := cl.req("POST", "/api/entrar", `{"pin":"2468"}`); code != 200 || cl.cook == "" {
		t.Fatalf("PIN correcto: %d", code)
	}
	code, out := cl.req("GET", "/api/estado", "")
	if code != 200 || out["modo"] != "control" || out["hub"] != false {
		t.Fatalf("estado: %d %v", code, out)
	}
	pines := out["pines"].([]any)
	if p0 := pines[0].(map[string]any); p0["nombre"] != "Bomba" || p0["textoOn"] != "Encendida" {
		t.Fatalf("nombres del hub: %v", p0)
	}
	// encender sin hub: se aplica y queda en cola
	if code, out := cl.req("POST", "/api/accion", `{"pin":17,"accion":"set","valor":1}`); code != 200 || out["valor"].(float64) != 1 {
		t.Fatalf("accion: %d %v", code, out)
	}
	if e := g.estado(); e.Pines["17"].V != 1 {
		t.Fatal("la salida no cambió")
	}
	if code, _ := cl.req("POST", "/api/accion", `{"pin":18,"accion":"pulso"}`); code != 200 {
		t.Fatalf("pulso: %d", code)
	}
	if code, _ := cl.req("POST", "/api/accion", `{"pin":27,"accion":"set","valor":1}`); code != 400 {
		t.Fatalf("escribir una entrada: %d", code)
	}
	if code, _ := cl.req("POST", "/api/accion", `{"pin":17,"accion":"set","valor":7}`); code != 409 {
		t.Fatalf("valor inválido: %d", code)
	}
	if _, out := cl.req("GET", "/api/estado", ""); out["pendientes"].(float64) != 2 {
		t.Fatalf("pendientes: %v", out["pendientes"])
	}
	// vuelve la conexión: las acciones locales llegan al hub
	cap := &capturador{}
	g.conectar(cap.send)
	n := 0
	for _, m := range cap.msgs {
		if m.Type == "gpio_local" {
			var a map[string]any
			_ = json.Unmarshal(m.Gpio, &a)
			if a["ip"] == "" || a["ts"] == nil {
				t.Fatalf("acción sin ip/ts: %v", a)
			}
			n++
		}
	}
	if n != 2 {
		t.Fatalf("se esperaban 2 gpio_local, llegaron %d", n)
	}
	// salir invalida la sesión
	cl.req("POST", "/api/salir", "")
	cl.cook = "x"
	if code, _ := cl.req("GET", "/api/estado", ""); code != 401 {
		t.Fatal("la sesión sigue viva tras salir")
	}
}

func TestPanelLocalProtecciones(t *testing.T) {
	_, p, cl, _ := panelPrueba(t, cfgLocal("2468", "lectura", "red"))
	cl.req("POST", "/api/entrar", `{"pin":"2468"}`)
	if code, _ := cl.req("POST", "/api/accion", `{"pin":17,"accion":"set","valor":1}`); code != 403 {
		t.Fatalf("modo lectura: %d", code)
	}
	// sin la cabecera del panel u otro origen: rechazado (CSRF)
	r, _ := http.NewRequest("POST", cl.srv.URL+"/api/entrar", strings.NewReader(`{"pin":"2468"}`))
	if res, _ := http.DefaultClient.Do(r); res.StatusCode != 403 {
		t.Fatalf("sin X-Requested-With: %d", res.StatusCode)
	}
	cl.extra = map[string]string{"Origin": "http://otro.sitio"}
	if code, _ := cl.req("POST", "/api/entrar", `{"pin":"2468"}`); code != 403 {
		t.Fatalf("otro Origin: %d", code)
	}
	cl.extra = nil
	// cambiar el PIN desde el hub cierra las sesiones
	p.aplicar(cfgLocal("9999", "control", "red"))
	if code, _ := cl.req("GET", "/api/estado", ""); code != 401 {
		t.Fatal("PIN nuevo debe pedir entrar de nuevo")
	}
	// cabeceras de seguridad y estáticos embebidos
	res, err := http.Get(cl.srv.URL + "/")
	if err != nil || res.StatusCode != 200 || !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("index: %v %v", err, res)
	}
	if res, _ := http.Get(cl.srv.URL + "/../gpio.go"); res.StatusCode != 404 {
		t.Fatalf("ruta fuera del panel: %d", res.StatusCode)
	}
}

func TestPanelLocalSinPINSoloEnElEquipo(t *testing.T) {
	_, _, cl, _ := panelPrueba(t, cfgLocal("", "control", "equipo"))
	if code, _ := cl.req("GET", "/api/estado", ""); code != 200 {
		t.Fatalf("kiosco sin PIN: %d", code)
	}
}

func puertoLibre(t *testing.T) int {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func TestPanelLocalGobernadoPorElHub(t *testing.T) {
	g := nuevoCtlPrueba(t, t.TempDir())
	port := puertoLibre(t)
	// acceso desde la red sin PIN: no abre el puerto
	c := cfgLocal("", "control", "red")
	c.Puerto = port
	g.ajustarPanel(&c)
	if e := g.estado().Local; e == nil || e.Activo || !strings.Contains(e.Error, "PIN") {
		t.Fatalf("red sin PIN: %+v", e)
	}
	c = cfgLocal("2468", "control", "equipo")
	c.Puerto = port
	g.ajustarPanel(&c)
	if e := g.estado().Local; !e.Activo {
		t.Fatalf("no arrancó: %+v", e)
	}
	res, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/api/estado")
	if err != nil || res.StatusCode != 401 {
		t.Fatalf("escucha: %v %v", err, res)
	}
	g.ajustarPanel(&localCfg{Activo: false})
	if g.estado().Local != nil {
		t.Fatal("apagado y aún informa el panel")
	}
	if _, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/"); err == nil {
		t.Fatal("el puerto sigue abierto tras apagar el panel")
	}
}
