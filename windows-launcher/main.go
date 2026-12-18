// ViroLauncher — portable Windows hub for Saba's Gemini Canvas apps.
// Creator: سید صبا میری · https://viroai.ir
//
// Modes:
//   ViroLauncher.exe                 open the hub (local page in an app window)
//   ViroLauncher.exe --open <id>     open one app directly (used by desktop shortcuts)
//   ViroLauncher.exe --open-all      open every app
//   ViroLauncher.exe --serve-only    run the hub server without opening a window (testing)
package main

import (
	"bytes"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const Version = "1.0.0"

//go:embed hub
var hubFS embed.FS

// ---------------------------------------------------------------- data model

type App struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	URL             string `json:"url"`
	Desc            string `json:"desc,omitempty"`
	Emoji           string `json:"emoji,omitempty"`
	Icon            string `json:"icon,omitempty"`   // data:image/png;base64,... (256px)
	Hotkey          string `json:"hotkey,omitempty"` // one letter/digit: Alt+X in hub, Ctrl+Alt+X on desktop shortcut
	Width           int    `json:"width,omitempty"`
	Height          int    `json:"height,omitempty"`
	SeparateProfile bool   `json:"separateProfile,omitempty"`
}

type Settings struct {
	Browser     string `json:"browser"`     // auto | edge | chrome | portable | custom
	CustomPath  string `json:"customPath"`  // full path to a chromium-based browser exe
	ProxyMode   string `json:"proxyMode"`   // none | google | all
	ProxyScheme string `json:"proxyScheme"` // socks5 | http
	ProxyHost   string `json:"proxyHost"`
	ProxyPort   int    `json:"proxyPort"`
	ExtraArgs   string `json:"extraArgs"` // advanced: extra command-line flags
}

type Store struct {
	mu       sync.Mutex
	dir      string
	Apps     []App
	Settings Settings
}

func defaultSettings() Settings {
	return Settings{Browser: "auto", ProxyMode: "none", ProxyScheme: "socks5", ProxyHost: "127.0.0.1", ProxyPort: 10808}
}

// Saba's apps at the time of v1.0.0 (2026-12-18). She edits this list herself in the hub.
func seedApps() []App {
	mk := func(id, name, desc, emoji, url, key string) App {
		return App{ID: id, Name: name, Desc: desc, Emoji: emoji, URL: url, Hotkey: key, Width: 1440, Height: 920}
	}
	return []App{
		mk("comic", "کمیک‌ساز متحرک صبا", "کمیک و موشن‌کمیک فارسی با هوش مصنوعی", "💥", "https://gemini.google.com/share/1e654e5f9d5a5f2b8d842efa38613fd3", "C"),
		mk("bulk-image", "استودیو تولید انبوه تصویر و استخراج استایل", "ساخت دسته‌ای تصویر با تا ۵ عکس مرجع و استخراج استایل", "📸", "https://share.gemini.google/kQpXjTOGfgMC", "B"),
		mk("image-studio", "Studio Viro Art Gemini", "تصویر به تصویر، متن به تصویر، ۳۶۳ دستور آماده", "✨", "https://share.gemini.google/wd08ZeYK0oBX", "M"),
		mk("infographic-studio", "اینفوگرافیک‌ساز صبا", "اینفوگرافیک و پوستر فارسی با تحقیق خودکار", "📊", "https://share.gemini.google/57KOy5dy9cM7", "I"),
		mk("slide-studio", "اسلایدساز صبا", "ارائه‌ی فارسی با تم‌ها، گویندگی، خروجی PPTX/PDF", "💻", "https://share.gemini.google/vZ8y1L1bZDLp", "P"),
		mk("storybook-studio", "کتاب‌ساز کودک صبا", "کتاب قصه‌ی مصور فارسی برای کودکان", "📚", "https://share.gemini.google/DljwKYJHFML0", ""),
		mk("thumb-studio", "استودیو تامبنیل و کاور صبا", "تامبنیل یوتیوب و کاور اینستاگرام", "🎬", "https://share.gemini.google/ejYRcax4tI3H", "T"),
		mk("carousel-studio", "کاروسل‌ساز صبا", "کاروسل اینستاگرام با هوش مصنوعی", "🎠", "https://share.gemini.google/ujlarKlh91gt", "K"),
		mk("product-info", "اینفوگرافیک محصول صبا", "اینفوگرافیک محصول از روی عکس", "🛒", "https://share.gemini.google/LO50nItaJaHY", ""),
		mk("product-article", "مقاله‌نویس محصول صبا", "مقاله‌ی سئو و پست شبکه‌های اجتماعی از عکس محصول", "✍️", "https://share.gemini.google/BB1AKL2pSovp", ""),
	}
}

func exeDir() string {
	p, err := os.Executable()
	if err != nil {
		return "."
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		p = r
	}
	return filepath.Dir(p)
}

// dataDir: "data" next to the exe (portable). Falls back to the user's app-data folder
// only if the exe folder is read-only (e.g. a write-protected USB stick or Program Files).
func resolveDataDir() string {
	if d := os.Getenv("VIRO_DATA_DIR"); d != "" {
		os.MkdirAll(d, 0o755)
		return d
	}
	d := filepath.Join(exeDir(), "data")
	if err := os.MkdirAll(d, 0o755); err == nil {
		probe := filepath.Join(d, ".write-test")
		if err := os.WriteFile(probe, []byte("ok"), 0o644); err == nil {
			os.Remove(probe)
			return d
		}
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = os.TempDir()
	}
	d = filepath.Join(base, "ViroLauncher", "data")
	os.MkdirAll(d, 0o755)
	return d
}

func loadStore(dir string) *Store {
	s := &Store{dir: dir, Settings: defaultSettings()}
	if b, err := os.ReadFile(filepath.Join(dir, "apps.json")); err == nil {
		var wrap struct {
			Apps []App `json:"apps"`
		}
		if json.Unmarshal(b, &wrap) == nil {
			s.Apps = wrap.Apps
		}
	} else {
		s.Apps = seedApps()
		s.saveApps()
	}
	if s.Apps == nil {
		s.Apps = []App{}
	}
	if b, err := os.ReadFile(filepath.Join(dir, "settings.json")); err == nil {
		json.Unmarshal(b, &s.Settings)
	}
	return s
}

func writeJSONAtomic(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) saveApps() error {
	return writeJSONAtomic(filepath.Join(s.dir, "apps.json"), map[string]any{"version": Version, "apps": s.Apps})
}
func (s *Store) saveSettings() error {
	return writeJSONAtomic(filepath.Join(s.dir, "settings.json"), s.Settings)
}

func (s *Store) find(id string) (App, bool) {
	for _, a := range s.Apps {
		if a.ID == id {
			return a, true
		}
	}
	return App{}, false
}

// ---------------------------------------------------------------- validation

var idRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

func cleanApps(in []App) ([]App, error) {
	seen := map[string]bool{}
	keys := map[string]string{}
	out := make([]App, 0, len(in))
	for i, a := range in {
		a.Name = strings.TrimSpace(a.Name)
		a.URL = strings.TrimSpace(a.URL)
		if a.Name == "" {
			return nil, fmt.Errorf("اپ شماره‌ی %d اسم نداره", i+1)
		}
		u, err := url.Parse(a.URL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return nil, fmt.Errorf("لینک «%s» درست نیست (باید با https:// شروع بشه)", a.Name)
		}
		if !idRe.MatchString(a.ID) || seen[a.ID] {
			a.ID = newID()
		}
		seen[a.ID] = true
		a.Hotkey = strings.ToUpper(strings.TrimSpace(a.Hotkey))
		if a.Hotkey != "" {
			if len(a.Hotkey) != 1 || !strings.ContainsAny(a.Hotkey, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") {
				return nil, fmt.Errorf("میانبر «%s» باید یک حرف انگلیسی یا عدد باشه", a.Name)
			}
			if other, dup := keys[a.Hotkey]; dup {
				return nil, fmt.Errorf("میانبر Alt+%s هم برای «%s» هست هم «%s»", a.Hotkey, other, a.Name)
			}
			keys[a.Hotkey] = a.Name
		}
		if a.Icon != "" && !strings.HasPrefix(a.Icon, "data:image/") {
			a.Icon = ""
		}
		if a.Width < 400 || a.Width > 7680 {
			a.Width = 1440
		}
		if a.Height < 300 || a.Height > 4320 {
			a.Height = 920
		}
		out = append(out, a)
	}
	return out, nil
}

func newID() string {
	b := make([]byte, 5)
	rand.Read(b)
	return "app-" + hex.EncodeToString(b)
}

// ---------------------------------------------------------------- browser launch

type Browsers struct {
	Edge     string `json:"edge"`
	Chrome   string `json:"chrome"`
	Portable string `json:"portable"`
}

func detectBrowsers() Browsers {
	b := Browsers{}
	b.Edge = firstExisting(edgeCandidates())
	b.Chrome = firstExisting(chromeCandidates())
	b.Portable = firstExisting(portableCandidates(exeDir()))
	return b
}

func firstExisting(paths []string) string {
	for _, p := range paths {
		if p == "" {
			continue
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func portableCandidates(base string) []string {
	return []string{
		filepath.Join(base, "browser", "chrome.exe"),
		filepath.Join(base, "browser", "chrome-win64", "chrome.exe"),
		filepath.Join(base, "browser", "chrome-win", "chrome.exe"),
		filepath.Join(base, "browser", "chrome"),
	}
}

func (s *Store) browserPath() (string, error) {
	b := detectBrowsers()
	switch s.Settings.Browser {
	case "edge":
		if b.Edge != "" {
			return b.Edge, nil
		}
		return "", errors.New("مایکروسافت Edge روی این ویندوز پیدا نشد")
	case "chrome":
		if b.Chrome != "" {
			return b.Chrome, nil
		}
		return "", errors.New("گوگل کروم روی این ویندوز پیدا نشد")
	case "portable":
		if b.Portable != "" {
			return b.Portable, nil
		}
		return "", errors.New("مرورگر پرتابل توی پوشه‌ی browser کنار لانچر پیدا نشد")
	case "custom":
		if firstExisting([]string{s.Settings.CustomPath}) != "" {
			return s.Settings.CustomPath, nil
		}
		return "", errors.New("مسیر مرورگر دلخواه درست نیست")
	}
	if p := firstExisting([]string{b.Portable, b.Edge, b.Chrome}); p != "" {
		return p, nil
	}
	return "", errors.New("هیچ مرورگر Edge یا Chrome پیدا نشد. Edge رو نصب کن یا مسیر مرورگر رو توی تنظیمات بده")
}

func pacScript(st Settings) string {
	kind := "SOCKS5"
	if st.ProxyScheme == "http" {
		kind = "PROXY"
	}
	target := fmt.Sprintf("%s %s:%d", kind, st.ProxyHost, st.ProxyPort)
	if kind == "SOCKS5" {
		target += fmt.Sprintf("; SOCKS %s:%d", st.ProxyHost, st.ProxyPort)
	}
	return `function FindProxyForURL(url, host) {
  var g = ["google.com","gemini.google.com","share.gemini.google","gstatic.com","googleapis.com","googleusercontent.com","usercontent.goog","ggpht.com","youtube.com","ytimg.com","google.co","withgoogle.com","gvt1.com","gvt2.com","goo.gl","g.co","googletagmanager.com","doubleclick.net","recaptcha.net","jsdelivr.net","githubusercontent.com","github.com"];
  for (var i = 0; i < g.length; i++) { if (host === g[i] || dnsDomainIs(host, "." + g[i])) return "` + target + `"; }
  return "DIRECT";
}`
}

func proxyArgs(st Settings) []string {
	if st.ProxyPort <= 0 || st.ProxyHost == "" {
		return nil
	}
	switch st.ProxyMode {
	case "all":
		scheme := "socks5"
		if st.ProxyScheme == "http" {
			scheme = "http"
		}
		return []string{fmt.Sprintf("--proxy-server=%s://%s:%d", scheme, st.ProxyHost, st.ProxyPort), "--proxy-bypass-list=<-loopback>;127.0.0.1;localhost"}
	case "google":
		pac := base64.StdEncoding.EncodeToString([]byte(pacScript(st)))
		return []string{"--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64," + pac}
	}
	return nil
}

func profileDir(dataDir string, a *App) string {
	if a != nil && a.SeparateProfile {
		return filepath.Join(dataDir, "profiles", a.ID)
	}
	return filepath.Join(dataDir, "profile")
}

func baseArgs(userDataDir string) []string {
	return []string{
		"--user-data-dir=" + userDataDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=msImplicitSignin,msEdgeWelcomePage,msUndersideButton",
		"--lang=fa",
	}
}

func (s *Store) launchURL(target string, a *App, w, h int) error {
	bp, err := s.browserPath()
	if err != nil {
		return err
	}
	args := baseArgs(profileDir(s.dir, a))
	args = append(args, proxyArgs(s.Settings)...)
	if w > 0 && h > 0 {
		args = append(args, fmt.Sprintf("--window-size=%d,%d", w, h))
	}
	if x := strings.TrimSpace(s.Settings.ExtraArgs); x != "" {
		args = append(args, strings.Fields(x)...)
	}
	args = append(args, "--app="+target)
	cmd := exec.Command(bp, args...)
	cmd.Dir = filepath.Dir(bp)
	hideConsole(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("اجرای مرورگر نشد: %v", err)
	}
	go cmd.Wait()
	return nil
}

func (s *Store) launchApp(a App) error {
	return s.launchURL(a.URL, &a, a.Width, a.Height)
}

// ---------------------------------------------------------------- icons

// buildICO packs PNG images (any sizes ≤256) into one .ico file (PNG-in-ICO, Vista+).
func buildICO(pngs [][]byte) ([]byte, error) {
	if len(pngs) == 0 {
		return nil, errors.New("no images")
	}
	var buf bytes.Buffer
	binary.Write(&buf, binary.LittleEndian, [3]uint16{0, 1, uint16(len(pngs))})
	offset := 6 + 16*len(pngs)
	for _, p := range pngs {
		if len(p) < 24 || string(p[1:4]) != "PNG" {
			return nil, errors.New("icon image is not PNG")
		}
		w := binary.BigEndian.Uint32(p[16:20])
		h := binary.BigEndian.Uint32(p[20:24])
		if w > 256 || h > 256 || w == 0 || h == 0 {
			return nil, errors.New("icon image must be 1..256 px")
		}
		bw, bh := byte(w), byte(h)
		if w == 256 {
			bw = 0
		}
		if h == 256 {
			bh = 0
		}
		buf.Write([]byte{bw, bh, 0, 0})
		binary.Write(&buf, binary.LittleEndian, uint16(1))  // planes
		binary.Write(&buf, binary.LittleEndian, uint16(32)) // bpp
		binary.Write(&buf, binary.LittleEndian, uint32(len(p)))
		binary.Write(&buf, binary.LittleEndian, uint32(offset))
		offset += len(p)
	}
	for _, p := range pngs {
		buf.Write(p)
	}
	return buf.Bytes(), nil
}

func decodeDataURL(s string) ([]byte, error) {
	i := strings.Index(s, ";base64,")
	if !strings.HasPrefix(s, "data:image/png") || i < 0 {
		return nil, errors.New("bad data url")
	}
	return base64.StdEncoding.DecodeString(s[i+8:])
}

var unsafeName = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]`)

func safeFileName(s string) string {
	s = strings.TrimSpace(unsafeName.ReplaceAllString(s, " "))
	s = strings.Trim(s, ". ")
	if s == "" {
		s = "Viro App"
	}
	if r := []rune(s); len(r) > 80 {
		s = string(r[:80])
	}
	return s
}

// ---------------------------------------------------------------- hub server

type Hub struct {
	store    *Store
	token    string
	port     int
	mu       sync.Mutex
	lastPing time.Time
	byeAt    time.Time
	quit     chan struct{}
	quitOnce sync.Once
}

func (h *Hub) stop() { h.quitOnce.Do(func() { close(h.quit) }) }

func jsonOut(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}
func jsonErr(w http.ResponseWriter, err error) {
	jsonOut(w, 400, map[string]any{"ok": false, "error": err.Error()})
}

func (h *Hub) guard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		if host != "127.0.0.1" && host != "localhost" {
			http.Error(w, "forbidden", 403)
			return
		}
		if r.Header.Get("X-Viro-Token") != h.token && r.URL.Query().Get("t") != h.token {
			http.Error(w, "forbidden", 403)
			return
		}
		h.mu.Lock()
		h.lastPing = time.Now()
		h.byeAt = time.Time{}
		h.mu.Unlock()
		next(w, r)
	}
}

func readJSON(r *http.Request, v any) error {
	b, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func (h *Hub) routes() *http.ServeMux {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(hubFS, "hub")
	files := http.FileServer(http.FS(sub))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.Host)
		if host != "127.0.0.1" && host != "localhost" {
			http.Error(w, "forbidden", 403)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		files.ServeHTTP(w, r)
	})
	st := h.store

	mux.HandleFunc("/api/state", h.guard(func(w http.ResponseWriter, r *http.Request) {
		st.mu.Lock()
		defer st.mu.Unlock()
		jsonOut(w, 200, map[string]any{
			"ok": true, "version": Version, "apps": st.Apps, "settings": st.Settings,
			"browsers": detectBrowsers(), "dataDir": st.dir, "exe": exePath(), "platform": platformName(),
		})
	}))
	mux.HandleFunc("/api/ping", h.guard(func(w http.ResponseWriter, r *http.Request) {
		jsonOut(w, 200, map[string]any{"ok": true, "app": "viro-launcher"})
	}))
	mux.HandleFunc("/api/bye", h.guard(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		h.byeAt = time.Now()
		h.mu.Unlock()
		jsonOut(w, 200, map[string]any{"ok": true})
	}))
	mux.HandleFunc("/api/quit", h.guard(func(w http.ResponseWriter, r *http.Request) {
		jsonOut(w, 200, map[string]any{"ok": true})
		go func() { time.Sleep(300 * time.Millisecond); h.stop() }()
	}))
	mux.HandleFunc("/api/apps", h.guard(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Apps []App `json:"apps"`
		}
		if err := readJSON(r, &body); err != nil {
			jsonErr(w, err)
			return
		}
		apps, err := cleanApps(body.Apps)
		if err != nil {
			jsonErr(w, err)
			return
		}
		st.mu.Lock()
		st.Apps = apps
		err = st.saveApps()
		st.mu.Unlock()
		if err != nil {
			jsonErr(w, fmt.Errorf("ذخیره نشد: %v", err))
			return
		}
		jsonOut(w, 200, map[string]any{"ok": true, "apps": apps})
	}))
	mux.HandleFunc("/api/settings", h.guard(func(w http.ResponseWriter, r *http.Request) {
		var s Settings
		if err := readJSON(r, &s); err != nil {
			jsonErr(w, err)
			return
		}
		switch s.Browser {
		case "auto", "edge", "chrome", "portable", "custom":
		default:
			s.Browser = "auto"
		}
		switch s.ProxyMode {
		case "none", "google", "all":
		default:
			s.ProxyMode = "none"
		}
		if s.ProxyScheme != "http" {
			s.ProxyScheme = "socks5"
		}
		st.mu.Lock()
		st.Settings = s
		err := st.saveSettings()
		st.mu.Unlock()
		if err != nil {
			jsonErr(w, err)
			return
		}
		jsonOut(w, 200, map[string]any{"ok": true, "settings": s})
	}))
	mux.HandleFunc("/api/open", h.guard(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ID  string   `json:"id"`
			IDs []string `json:"ids"`
			URL string   `json:"url"` // special pages: google sign-in
		}
		if err := readJSON(r, &body); err != nil {
			jsonErr(w, err)
			return
		}
		st.mu.Lock()
		defer st.mu.Unlock()
		if body.URL != "" {
			if !strings.HasPrefix(body.URL, "https://") {
				jsonErr(w, errors.New("bad url"))
				return
			}
			if err := st.launchURL(body.URL, nil, 1100, 800); err != nil {
				jsonErr(w, err)
				return
			}
			jsonOut(w, 200, map[string]any{"ok": true, "opened": 1})
			return
		}
		ids := body.IDs
		if body.ID != "" {
			ids = append(ids, body.ID)
		}
		n := 0
		for i, id := range ids {
			a, ok := st.find(id)
			if !ok {
				continue
			}
			if i > 0 {
				time.Sleep(450 * time.Millisecond)
			}
			if err := st.launchApp(a); err != nil {
				jsonErr(w, err)
				return
			}
			n++
		}
		jsonOut(w, 200, map[string]any{"ok": true, "opened": n})
	}))
	mux.HandleFunc("/api/shortcut", h.guard(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ID    string   `json:"id"`    // app id, or "" for the hub itself
			Where string   `json:"where"` // desktop | startmenu
			PNGs  []string `json:"pngs"`  // data URLs 256/48/32/16
		}
		if err := readJSON(r, &body); err != nil {
			jsonErr(w, err)
			return
		}
		st.mu.Lock()
		defer st.mu.Unlock()
		sc := Shortcut{Target: exePath(), WorkDir: exeDir(), Where: body.Where}
		if body.ID == "" {
			sc.Name = "لانچر ویرو"
			sc.Desc = "لانچر اپ‌های جمینی صبا — viroai.ir"
		} else {
			a, ok := st.find(body.ID)
			if !ok {
				jsonErr(w, errors.New("اپ پیدا نشد"))
				return
			}
			sc.Name, sc.Desc, sc.Args = a.Name, a.Desc, `--open "`+a.ID+`"`
			if a.Hotkey != "" {
				sc.Hotkey = "CTRL+ALT+" + a.Hotkey
			}
		}
		if len(body.PNGs) > 0 {
			var pngs [][]byte
			for _, d := range body.PNGs {
				b, err := decodeDataURL(d)
				if err != nil {
					jsonErr(w, err)
					return
				}
				pngs = append(pngs, b)
			}
			ico, err := buildICO(pngs)
			if err != nil {
				jsonErr(w, err)
				return
			}
			icoDir := filepath.Join(st.dir, "icons")
			os.MkdirAll(icoDir, 0o755)
			name := body.ID
			if name == "" {
				name = "hub"
			}
			sc.Icon = filepath.Join(icoDir, name+".ico")
			if err := os.WriteFile(sc.Icon, ico, 0o644); err != nil {
				jsonErr(w, err)
				return
			}
		}
		path, err := createShortcut(sc)
		if err != nil {
			jsonErr(w, fmt.Errorf("ساخت میانبر نشد: %v", err))
			return
		}
		jsonOut(w, 200, map[string]any{"ok": true, "path": path})
	}))
	mux.HandleFunc("/api/open-folder", h.guard(func(w http.ResponseWriter, r *http.Request) {
		if err := openFolder(st.dir); err != nil {
			jsonErr(w, err)
			return
		}
		jsonOut(w, 200, map[string]any{"ok": true})
	}))
	mux.HandleFunc("/api/fetch-image", h.guard(func(w http.ResponseWriter, r *http.Request) {
		// lets the hub turn an image URL into an icon without CORS trouble
		u := r.URL.Query().Get("url")
		pu, err := url.Parse(u)
		if err != nil || (pu.Scheme != "https" && pu.Scheme != "http") {
			jsonErr(w, errors.New("لینک تصویر درست نیست"))
			return
		}
		c := &http.Client{Timeout: 20 * time.Second}
		resp, err := c.Get(u)
		if err != nil {
			jsonErr(w, fmt.Errorf("دانلود تصویر نشد: %v", err))
			return
		}
		defer resp.Body.Close()
		ct := resp.Header.Get("Content-Type")
		if resp.StatusCode != 200 || !strings.HasPrefix(ct, "image/") {
			jsonErr(w, errors.New("این لینک تصویر نیست"))
			return
		}
		w.Header().Set("Content-Type", ct)
		io.Copy(w, io.LimitReader(resp.Body, 10<<20))
	}))
	return mux
}

// watchdog: exit when the hub page says goodbye (and doesn't come back after a reload),
// when the hub window's browser process ends, or after a long silence.
func (h *Hub) watchdog() {
	start := time.Now()
	t := time.NewTicker(1 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-h.quit:
			return
		case <-t.C:
		}
		h.mu.Lock()
		last, bye := h.lastPing, h.byeAt
		h.mu.Unlock()
		switch {
		case !bye.IsZero() && time.Since(bye) > 4*time.Second:
			h.stop()
		case last.IsZero() && time.Since(start) > 3*time.Minute:
			h.stop()
		case !last.IsZero() && time.Since(last) > 6*time.Minute:
			h.stop()
		}
	}
}

func lockPath(dir string) string { return filepath.Join(dir, "hub.lock") }

// existingHub returns the URL of a hub that is already running, if any.
func existingHub(dir string) string {
	b, err := os.ReadFile(lockPath(dir))
	if err != nil {
		return ""
	}
	var lk struct {
		Port  int    `json:"port"`
		Token string `json:"token"`
	}
	if json.Unmarshal(b, &lk) != nil || lk.Port == 0 {
		return ""
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", lk.Port)
	req, _ := http.NewRequest("GET", base+"/api/ping", nil)
	req.Header.Set("X-Viro-Token", lk.Token)
	c := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := c.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return ""
	}
	return fmt.Sprintf("%s/?t=%s", base, lk.Token)
}

func (s *Store) openHubWindow(u string) error {
	bp, err := s.browserPath()
	if err != nil {
		return err
	}
	// The hub uses its own small profile so the apps' profile (and its proxy flags)
	// starts fresh with the first app window.
	args := baseArgs(filepath.Join(s.dir, "hub-ui"))
	args = append(args, "--window-size=1180,800", "--app="+u)
	cmd := exec.Command(bp, args...)
	cmd.Dir = filepath.Dir(bp)
	hideConsole(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

func runHub(st *Store, openWindow bool) error {
	if u := existingHub(st.dir); u != "" {
		if openWindow {
			return st.openHubWindow(u)
		}
		fmt.Println(u)
		return nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	tok := make([]byte, 16)
	rand.Read(tok)
	h := &Hub{store: st, token: hex.EncodeToString(tok), port: ln.Addr().(*net.TCPAddr).Port, quit: make(chan struct{})}
	writeJSONAtomic(lockPath(st.dir), map[string]any{"port": h.port, "token": h.token})
	defer os.Remove(lockPath(st.dir))
	srv := &http.Server{Handler: h.routes(), ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)
	u := fmt.Sprintf("http://127.0.0.1:%d/?t=%s", h.port, h.token)
	fmt.Println(u)
	if openWindow {
		if err := st.openHubWindow(u); err != nil {
			srv.Close()
			return err
		}
	}
	go h.watchdog()
	<-h.quit
	srv.Close()
	return nil
}

func exePath() string {
	p, _ := os.Executable()
	return p
}

func main() {
	st := loadStore(resolveDataDir())
	args := os.Args[1:]
	var err error
	switch {
	case len(args) >= 2 && args[0] == "--open":
		a, ok := st.find(args[1])
		if !ok {
			err = fmt.Errorf("اپ «%s» توی فهرست لانچر نیست. لانچر رو باز کن و دوباره میانبر بساز.", args[1])
		} else {
			err = st.launchApp(a)
		}
	case len(args) >= 1 && args[0] == "--open-all":
		for i, a := range st.Apps {
			if i > 0 {
				time.Sleep(450 * time.Millisecond)
			}
			if err = st.launchApp(a); err != nil {
				break
			}
		}
	case len(args) >= 1 && args[0] == "--serve-only":
		err = runHub(st, false)
	case len(args) >= 1 && (args[0] == "--version" || args[0] == "-v"):
		fmt.Println("ViroLauncher", Version)
	default:
		err = runHub(st, true)
	}
	if err != nil {
		showError(err.Error())
		os.Exit(1)
	}
}
