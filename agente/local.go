package main

// Panel local (v1.4): la misma vista de Control servida por el agente en la Raspberry, para una pantalla
// en el tablero (kiosco) o para operar desde la red local aunque no haya internet.
//
// Lo gobierna el hub (bloque "local" de gpio_config): encendido, puerto, acceso ("equipo" = solo
// 127.0.0.1, "red" = toda la LAN), modo ("control" o "lectura") y el PIN (llega como PBKDF2-SHA256 con
// sal: el agente nunca conoce el PIN). Los nombres y textos de los pines también vienen del hub. Cada
// acción local se informa al hub ("gpio_local"); sin conexión queda en cola (archivo local) y se envía
// al volver. Sin PIN solo se permite el acceso "equipo".

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed local
var localFS embed.FS

type localCfg struct {
	Activo bool   `json:"activo"`
	Puerto int    `json:"puerto"`
	Acceso string `json:"acceso"` // equipo | red
	Modo   string `json:"modo"`   // control | lectura
	Sal    string `json:"sal,omitempty"`
	Hash   string `json:"hash,omitempty"`
	Iter   int    `json:"iter,omitempty"`
}

type estadoPanel struct {
	Activo   bool     `json:"activo"`
	Puerto   int      `json:"puerto,omitempty"`
	Acceso   string   `json:"acceso,omitempty"`
	Error    string   `json:"error,omitempty"`
	IPs      []string `json:"ips,omitempty"`
	Sesiones int      `json:"sesiones"`
}

const (
	sesionDuracion = 12 * time.Hour
	maxSesiones    = 50
	maxIter        = 300000
)

type panelLocal struct {
	g        *gpioCtl
	mu       sync.Mutex
	cfg      localCfg
	srv      *http.Server
	addr     string
	err      string
	sesiones map[string]time.Time // sha256(token) → vence
	fallos   map[string][]time.Time
	global   []time.Time
	ahora    func() time.Time
}

// ajustarPanel enciende, ajusta o apaga el panel según lo que mandó el hub
func (g *gpioCtl) ajustarPanel(c *localCfg) {
	g.mu.Lock()
	p := g.panel
	g.mu.Unlock()
	if c == nil || !c.Activo {
		if p != nil {
			p.detener()
			g.mu.Lock()
			g.panel = nil
			g.mu.Unlock()
		}
		return
	}
	if p == nil {
		p = &panelLocal{g: g, sesiones: map[string]time.Time{}, fallos: map[string][]time.Time{}, ahora: time.Now}
		g.mu.Lock()
		g.panel = p
		g.mu.Unlock()
	}
	p.aplicar(*c)
}

func (p *panelLocal) aplicar(c localCfg) {
	if c.Puerto < 1024 || c.Puerto > 65535 {
		c.Puerto = 8085
	}
	if c.Acceso != "red" {
		c.Acceso = "equipo"
	}
	if c.Modo != "lectura" {
		c.Modo = "control"
	}
	if c.Iter <= 0 || c.Iter > maxIter {
		c.Iter = 60000
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if c.Sal != p.cfg.Sal || c.Hash != p.cfg.Hash {
		p.sesiones = map[string]time.Time{} // PIN nuevo: todos vuelven a entrar
	}
	reiniciar := p.srv == nil || c.Puerto != p.cfg.Puerto || c.Acceso != p.cfg.Acceso
	p.cfg = c
	if !reiniciar {
		return
	}
	if p.srv != nil {
		_ = p.srv.Close()
		p.srv = nil
	}
	p.err = ""
	if c.Acceso == "red" && c.Hash == "" {
		p.err = "el acceso desde la red exige un PIN"
		return
	}
	host := "127.0.0.1"
	if c.Acceso == "red" {
		host = "0.0.0.0"
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(c.Puerto)))
	if err != nil {
		p.err = fmt.Sprintf("no se pudo abrir el puerto %d: %v", c.Puerto, err)
		return
	}
	p.addr = ln.Addr().String()
	p.srv = &http.Server{
		Handler: p.rutas(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	go func(s *http.Server) { _ = s.Serve(ln) }(p.srv)
}

func (p *panelLocal) detener() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.srv != nil {
		_ = p.srv.Close()
		p.srv = nil
	}
}

func (p *panelLocal) estado() estadoPanel {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := estadoPanel{Activo: p.srv != nil, Puerto: p.cfg.Puerto, Acceso: p.cfg.Acceso, Error: p.err, Sesiones: len(p.sesiones)}
	if p.cfg.Acceso == "red" {
		e.IPs = ipsLocales()
	}
	return e
}

func ipsLocales() []string {
	out := []string{}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			out = append(out, n.IP.String())
		}
	}
	sort.Strings(out)
	return out
}

// ---------- PIN ----------

// pbkdf2SHA256 con un solo bloque de 32 bytes (RFC 8018), igual que crypto.pbkdf2Sync(…, 32, 'sha256') del hub
func pbkdf2SHA256(pass, salt []byte, iter int) []byte {
	mac := hmac.New(sha256.New, pass)
	mac.Write(salt)
	mac.Write([]byte{0, 0, 0, 1})
	u := mac.Sum(nil)
	out := append([]byte(nil), u...)
	for i := 1; i < iter; i++ {
		mac.Reset()
		mac.Write(u)
		u = mac.Sum(u[:0])
		for j := range out {
			out[j] ^= u[j]
		}
	}
	return out
}

func (p *panelLocal) pinValido(pin string) bool {
	p.mu.Lock()
	c := p.cfg
	p.mu.Unlock()
	sal, err1 := hex.DecodeString(c.Sal)
	want, err2 := hex.DecodeString(c.Hash)
	if err1 != nil || err2 != nil || len(want) != 32 || len(pin) == 0 || len(pin) > 32 {
		return false
	}
	return subtle.ConstantTimeCompare(pbkdf2SHA256([]byte(pin), sal, c.Iter), want) == 1
}

// limitado: 5 PIN errados por IP o 30 en total en 15 minutos ⇒ espera
func (p *panelLocal) limitado(ip string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	lim := p.ahora().Add(-15 * time.Minute)
	keep := func(ts []time.Time) []time.Time {
		out := ts[:0]
		for _, t := range ts {
			if t.After(lim) {
				out = append(out, t)
			}
		}
		return out
	}
	p.fallos[ip] = keep(p.fallos[ip])
	p.global = keep(p.global)
	return len(p.fallos[ip]) >= 5 || len(p.global) >= 30
}

func (p *panelLocal) fallo(ip string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	t := p.ahora()
	p.fallos[ip] = append(p.fallos[ip], t)
	p.global = append(p.global, t)
	if len(p.fallos) > 1000 { // no crecer sin límite
		p.fallos = map[string][]time.Time{ip: p.fallos[ip]}
	}
}

func hashToken(t string) string { s := sha256.Sum256([]byte(t)); return hex.EncodeToString(s[:]) }

func (p *panelLocal) nuevaSesion() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	tok := base64.RawURLEncoding.EncodeToString(b)
	p.mu.Lock()
	defer p.mu.Unlock()
	ahora := p.ahora()
	for k, v := range p.sesiones {
		if v.Before(ahora) {
			delete(p.sesiones, k)
		}
	}
	if len(p.sesiones) >= maxSesiones { // se descarta la más vieja
		var vieja string
		for k, v := range p.sesiones {
			if vieja == "" || v.Before(p.sesiones[vieja]) {
				vieja = k
			}
		}
		delete(p.sesiones, vieja)
	}
	p.sesiones[hashToken(tok)] = ahora.Add(sesionDuracion)
	return tok
}

// autorizado: sin PIN (solo posible con acceso "equipo") o con una sesión vigente
func (p *panelLocal) autorizado(r *http.Request) bool {
	p.mu.Lock()
	sinPin := p.cfg.Hash == "" && p.cfg.Acceso == "equipo"
	p.mu.Unlock()
	if sinPin {
		return true
	}
	c, err := r.Cookie("iit_local")
	if err != nil || c.Value == "" {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	v, ok := p.sesiones[hashToken(c.Value)]
	return ok && v.After(p.ahora())
}

func ipDe(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return h
}

// ---------- HTTP ----------

func escribirJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// mismoOrigen: las órdenes exigen la cabecera del panel y, si el navegador manda Origin, que sea este mismo
func mismoOrigen(r *http.Request) bool {
	if r.Header.Get("X-Requested-With") != "iit-local" {
		return false
	}
	if o := r.Header.Get("Origin"); o != "" {
		i := strings.Index(o, "://")
		if i < 0 || o[i+3:] != r.Host {
			return false
		}
	}
	return true
}

func leerCuerpo(r *http.Request, v any) error {
	b, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func (p *panelLocal) rutas() http.Handler {
	mux := http.NewServeMux()
	estaticos, _ := fs.Sub(localFS, "local")
	files := http.FileServer(http.FS(estaticos))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "método no permitido", http.StatusMethodNotAllowed)
			return
		}
		switch r.URL.Path {
		case "/", "/local.js", "/local.css":
			files.ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	mux.HandleFunc("/api/estado", func(w http.ResponseWriter, r *http.Request) {
		if !p.autorizado(r) {
			escribirJSON(w, http.StatusUnauthorized, map[string]any{"error": "pin", "equipo": p.nombreEquipo()})
			return
		}
		escribirJSON(w, http.StatusOK, p.vista())
	})
	mux.HandleFunc("/api/entrar", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !mismoOrigen(r) {
			escribirJSON(w, http.StatusForbidden, map[string]string{"error": "petición no permitida"})
			return
		}
		ip := ipDe(r)
		if p.limitado(ip) {
			escribirJSON(w, http.StatusTooManyRequests, map[string]string{"error": "demasiados intentos: espere unos minutos"})
			return
		}
		var b struct {
			Pin string `json:"pin"`
		}
		if leerCuerpo(r, &b) != nil || !p.pinValido(b.Pin) {
			p.fallo(ip)
			escribirJSON(w, http.StatusUnauthorized, map[string]string{"error": "PIN incorrecto"})
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "iit_local", Value: p.nuevaSesion(), Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: int(sesionDuracion.Seconds())})
		escribirJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/salir", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !mismoOrigen(r) {
			escribirJSON(w, http.StatusForbidden, map[string]string{"error": "petición no permitida"})
			return
		}
		if c, err := r.Cookie("iit_local"); err == nil {
			p.mu.Lock()
			delete(p.sesiones, hashToken(c.Value))
			p.mu.Unlock()
		}
		http.SetCookie(w, &http.Cookie{Name: "iit_local", Value: "", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode})
		escribirJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/accion", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !mismoOrigen(r) {
			escribirJSON(w, http.StatusForbidden, map[string]string{"error": "petición no permitida"})
			return
		}
		if !p.autorizado(r) {
			escribirJSON(w, http.StatusUnauthorized, map[string]string{"error": "pin"})
			return
		}
		p.mu.Lock()
		modo := p.cfg.Modo
		p.mu.Unlock()
		if modo != "control" {
			escribirJSON(w, http.StatusForbidden, map[string]string{"error": "el panel local está en modo solo lectura"})
			return
		}
		var b struct {
			Pin    int    `json:"pin"`
			Accion string `json:"accion"` // set | pulso
			Valor  int    `json:"valor"`
		}
		if err := leerCuerpo(r, &b); err != nil {
			escribirJSON(w, http.StatusBadRequest, map[string]string{"error": "petición inválida"})
			return
		}
		pc, ok := p.g.pinConfig(b.Pin)
		if !ok || pc.Modo != "salida" {
			escribirJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("el GPIO %d no es una salida", b.Pin)})
			return
		}
		var err error
		valor := b.Valor & 1
		switch b.Accion {
		case "set":
			if b.Valor != 0 && b.Valor != 1 {
				err = errors.New("valor debe ser 0 o 1")
				break
			}
			err = p.g.set(b.Pin, valor)
			if err == nil {
				p.g.guardar()
			}
		case "pulso":
			ms := pc.PulsoMs
			if ms < 50 || ms > 10000 {
				ms = 500
			}
			valor, err = p.g.pulso(b.Pin, ms)
		default:
			err = errors.New("acción desconocida")
		}
		if err != nil {
			escribirJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
			return
		}
		p.g.registrarLocal(map[string]any{"pin": b.Pin, "accion": b.Accion, "valor": valor, "ip": ipDe(r), "ts": time.Now().Unix()})
		p.g.informar()
		escribirJSON(w, http.StatusOK, map[string]any{"ok": true, "valor": valor})
	})
	return seguridad(mux)
}

func seguridad(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
		h.ServeHTTP(w, r)
	})
}

// ---------- vista para el panel ----------

func (g *gpioCtl) pinConfig(pin int) (pinCfg, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if la := g.lineas[pin]; la != nil {
		return la.cfg, true
	}
	return pinCfg{}, false
}

func (p *panelLocal) nombreEquipo() string {
	p.g.mu.Lock()
	defer p.g.mu.Unlock()
	return p.g.cfg.Equipo
}

type pinLocal struct {
	Pin       int     `json:"pin"`
	Nombre    string  `json:"nombre"`
	Modo      string  `json:"modo"`
	Tipo      string  `json:"tipo"`
	V         *int    `json:"v"`
	T         int64   `json:"t,omitempty"`
	Total     float64 `json:"total,omitempty"`
	Pulsos    uint64  `json:"pulsos,omitempty"`
	Unidad    string  `json:"unidad,omitempty"`
	TextoOn   string  `json:"textoOn,omitempty"`
	TextoOff  string  `json:"textoOff,omitempty"`
	PulsoMs   int     `json:"pulsoMs,omitempty"`
	Confirmar bool    `json:"confirmar,omitempty"`
	Error     string  `json:"error,omitempty"`
}

type sensorLocal struct {
	ID      string             `json:"id"`
	Nombre  string             `json:"nombre"`
	Tipo    string             `json:"tipo"`
	Valores map[string]float64 `json:"valores,omitempty"`
	Error   string             `json:"error,omitempty"`
}

func (p *panelLocal) vista() map[string]any {
	g := p.g
	p.mu.Lock()
	modo := p.cfg.Modo
	conPin := p.cfg.Hash != ""
	p.mu.Unlock()
	g.mu.Lock()
	defer g.mu.Unlock()
	pines := []pinLocal{}
	for _, c := range g.cfg.Pines {
		if c.Modo != "salida" && c.Modo != "entrada" && c.Modo != "contador" {
			continue
		}
		pl := pinLocal{Pin: c.Pin, Nombre: c.Nombre, Modo: c.Modo, Tipo: c.Tipo, Unidad: c.Unidad, TextoOn: c.TextoOn, TextoOff: c.TextoOff, PulsoMs: c.PulsoMs, Confirmar: c.Confirmar, T: g.cambios[c.Pin]}
		if pl.Nombre == "" {
			pl.Nombre = "GPIO " + strconv.Itoa(c.Pin)
		}
		if _, ok := g.lineas[c.Pin]; ok {
			v := g.valores[c.Pin]
			pl.V = &v
		}
		if c.Modo == "contador" {
			n := g.contadores[c.Pin]
			if n >= c.Base {
				n -= c.Base
			}
			f := c.Factor
			if f <= 0 {
				f = 1
			}
			pl.Pulsos, pl.Total = n, float64(n)/f
		}
		pl.Error = g.errores[c.Pin]
		pines = append(pines, pl)
	}
	sens := []sensorLocal{}
	for _, s := range g.cfg.Sensores {
		sl := sensorLocal{ID: s.ID, Nombre: s.Nombre, Tipo: s.Tipo, Valores: g.sensores[s.ID], Error: g.sensErr[s.ID]}
		if sl.Nombre == "" {
			sl.Nombre = s.ID
		}
		sens = append(sens, sl)
	}
	return map[string]any{
		"equipo": g.cfg.Equipo, "modelo": g.chip.Info().Modelo, "modo": modo, "conPin": conPin,
		"hub": g.send != nil, "pendientes": len(g.pendientes), "pines": pines, "sensores": sens, "hora": time.Now().Unix(),
	}
}
