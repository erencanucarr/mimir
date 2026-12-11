package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed dashboard.html
var dashboard []byte

//go:embed extension.zip
var extensionZip []byte

// ----

type Node struct {
	Title    string `json:"title"`
	URL      string `json:"url,omitempty"`
	Children []Node `json:"children,omitempty"`
}

type Bookmarks struct {
	Rev     int64           `json:"rev"`
	Updated int64           `json:"updated"`
	Device  string          `json:"device"`
	Roots   map[string]Node `json:"roots"`
}

type Visit struct {
	Seq    int64   `json:"seq"`
	URL    string  `json:"url"`
	Title  string  `json:"title"`
	Time   float64 `json:"time"`
	Device string  `json:"device"`
}

type Data struct {
	Bookmarks Bookmarks `json:"bookmarks"`
	History   []Visit   `json:"history"`
	Seq       int64     `json:"seq"`
}

type Device struct {
	LastSeen    int64  `json:"lastSeen"`
	LastPush    int64  `json:"lastPush"`
	LastPull    int64  `json:"lastPull"`
	LastHistory int64  `json:"lastHistory"`
	Agent       string `json:"agent"`
	Version     string `json:"version"`
}

type Tab struct {
	URL   string `json:"url"`
	Title string `json:"title"`
}

type DeviceTabs struct {
	Updated int64 `json:"updated"`
	Tabs    []Tab `json:"tabs"`
}

type Message struct {
	ID    int64  `json:"id"`
	From  string `json:"from"`
	URL   string `json:"url"`
	Title string `json:"title"`
	Time  int64  `json:"time"`
}

type Version struct {
	Rev     int64  `json:"rev"`
	Updated int64  `json:"updated"`
	Device  string `json:"device"`
	Count   int    `json:"count"`
	Note    string `json:"note,omitempty"`
}

// ----

type Store struct {
	mu       sync.Mutex
	dir      string
	keep     int
	keepVers int
	maxHist  int
	data     Data
	seen     map[string]bool
	devices  map[string]*Device
	tabs     map[string]*DeviceTabs
	inbox    map[string][]Message
	versions []Version
	msgID    int64
	started  int64
	ext      []byte
	extVer   string
}

func visitKey(url string, t float64) string {
	return url + "\x00" + strconv.FormatInt(int64(t), 10)
}

func readJSON(path string, v any) {
	if b, err := os.ReadFile(path); err == nil {
		json.Unmarshal(b, v)
	}
}

func writeFile(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) writeJSONFile(name string, v any) {
	b, err := json.Marshal(v)
	if err == nil {
		err = writeFile(filepath.Join(s.dir, name), b)
	}
	if err != nil {
		log.Printf("%s: %v", name, err)
	}
}

func zipVersion(b []byte) string {
	r, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		return ""
	}
	for _, f := range r.File {
		if filepath.Base(f.Name) != "manifest.json" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return ""
		}
		defer rc.Close()
		var m struct {
			Version string `json:"version"`
		}
		json.NewDecoder(rc).Decode(&m)
		return m.Version
	}
	return ""
}

func open(dir string, keep, keepVers, maxHist int, ext []byte) (*Store, error) {
	for _, d := range []string{"backups", "versions"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o700); err != nil {
			return nil, err
		}
	}
	s := &Store{
		dir: dir, keep: keep, keepVers: keepVers, maxHist: maxHist,
		seen: map[string]bool{}, devices: map[string]*Device{}, tabs: map[string]*DeviceTabs{}, inbox: map[string][]Message{},
		started: time.Now().UnixMilli(), ext: ext, extVer: zipVersion(ext),
	}
	b, err := os.ReadFile(filepath.Join(dir, "data.json"))
	if err == nil {
		if err := json.Unmarshal(b, &s.data); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	kept := s.data.History[:0]
	for _, v := range s.data.History {
		if strings.HasPrefix(v.URL, "http://") || strings.HasPrefix(v.URL, "https://") {
			kept = append(kept, v)
			s.seen[visitKey(v.URL, v.Time)] = true
		}
	}
	s.data.History = kept
	readJSON(filepath.Join(dir, "devices.json"), &s.devices)
	readJSON(filepath.Join(dir, "tabs.json"), &s.tabs)
	readJSON(filepath.Join(dir, "inbox.json"), &s.inbox)
	readJSON(filepath.Join(dir, "versions.json"), &s.versions)
	for _, l := range s.inbox {
		for _, m := range l {
			s.msgID = max(s.msgID, m.ID)
		}
	}
	return s, nil
}

func (s *Store) save() error {
	b, err := json.Marshal(s.data)
	if err != nil {
		return err
	}
	if err := writeFile(filepath.Join(s.dir, "data.json"), b); err != nil {
		return err
	}
	return s.backup(b)
}

func (s *Store) backup(b []byte) error {
	dir := filepath.Join(s.dir, "backups")
	name := filepath.Join(dir, "data-"+time.Now().Format("2006-01-02")+".json")
	if _, err := os.Stat(name); err == nil {
		return nil
	}
	if err := os.WriteFile(name, b, 0o600); err != nil {
		return err
	}
	files, _ := filepath.Glob(filepath.Join(dir, "data-*.json"))
	sort.Strings(files)
	for len(files) > s.keep {
		os.Remove(files[0])
		files = files[1:]
	}
	return nil
}

func countRoots(roots map[string]Node) int {
	c := 0
	for _, n := range roots {
		c += count(n)
	}
	return c
}

func count(n Node) int {
	c := 0
	if n.URL != "" {
		c = 1
	}
	for _, k := range n.Children {
		c += count(k)
	}
	return c
}

func (s *Store) setBookmarks(device string, roots map[string]Node, note string) error {
	s.data.Bookmarks = Bookmarks{Rev: s.data.Bookmarks.Rev + 1, Updated: time.Now().UnixMilli(), Device: device, Roots: roots}
	if err := s.save(); err != nil {
		return err
	}
	b, _ := json.Marshal(s.data.Bookmarks)
	if err := writeFile(filepath.Join(s.dir, "versions", fmt.Sprintf("rev-%d.json", s.data.Bookmarks.Rev)), b); err != nil {
		return err
	}
	s.versions = append(s.versions, Version{s.data.Bookmarks.Rev, s.data.Bookmarks.Updated, device, countRoots(roots), note})
	for len(s.versions) > s.keepVers {
		os.Remove(filepath.Join(s.dir, "versions", fmt.Sprintf("rev-%d.json", s.versions[0].Rev)))
		s.versions = s.versions[1:]
	}
	s.writeJSONFile("versions.json", s.versions)
	return nil
}

// ----

func deviceName(r *http.Request, fallback string) string {
	name := r.Header.Get("X-Mimir-Device")
	if d, err := url.QueryUnescape(name); err == nil {
		name = d
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = strings.TrimSpace(fallback)
	}
	return name
}

func (s *Store) touch(r *http.Request, name string, f func(d *Device)) {
	if name == "" {
		return
	}
	d := s.devices[name]
	if d == nil {
		d = &Device{}
		s.devices[name] = d
	}
	d.LastSeen = time.Now().UnixMilli()
	d.Agent = r.Header.Get("User-Agent")
	if v := r.Header.Get("X-Mimir-Version"); v != "" {
		d.Version = v
	}
	if f != nil {
		f(d)
	}
	s.writeJSONFile("devices.json", s.devices)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(v); err != nil {
		fail(w, 400, "invalid body")
		return false
	}
	return true
}

// ----

func (s *Store) bookmarks(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		defer s.mu.Unlock()
		pulled := r.URL.Query().Get("rev") != strconv.FormatInt(s.data.Bookmarks.Rev, 10)
		s.touch(r, deviceName(r, ""), func(d *Device) {
			if pulled {
				d.LastPull = time.Now().UnixMilli()
			}
		})
		writeJSON(w, 200, s.data.Bookmarks)
	case http.MethodPut:
		var in struct {
			Device string          `json:"device"`
			Base   *int64          `json:"base"`
			Roots  map[string]Node `json:"roots"`
		}
		if !decode(w, r, &in) {
			return
		}
		if in.Roots == nil {
			fail(w, 400, "invalid body")
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		name := deviceName(r, in.Device)
		if in.Base != nil && *in.Base != s.data.Bookmarks.Rev {
			s.touch(r, name, nil)
			writeJSON(w, 409, map[string]any{"error": "stale", "rev": s.data.Bookmarks.Rev})
			return
		}
		if err := s.setBookmarks(name, in.Roots, ""); err != nil {
			fail(w, 500, err.Error())
			return
		}
		s.touch(r, name, func(d *Device) { d.LastPush = time.Now().UnixMilli() })
		writeJSON(w, 200, map[string]int64{"rev": s.data.Bookmarks.Rev})
	default:
		fail(w, 405, "method not allowed")
	}
}

func (s *Store) versionList(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Version, len(s.versions))
	for i, v := range s.versions {
		out[len(s.versions)-1-i] = v
	}
	writeJSON(w, 200, out)
}

func (s *Store) restore(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		fail(w, 405, "method not allowed")
		return
	}
	var in struct {
		Rev int64 `json:"rev"`
	}
	if !decode(w, r, &in) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var old Bookmarks
	b, err := os.ReadFile(filepath.Join(s.dir, "versions", fmt.Sprintf("rev-%d.json", in.Rev)))
	if err != nil || json.Unmarshal(b, &old) != nil {
		fail(w, 404, "version not found")
		return
	}
	if err := s.setBookmarks("restore", old.Roots, fmt.Sprintf("restored version %d", in.Rev)); err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]int64{"rev": s.data.Bookmarks.Rev})
}

func (s *Store) history(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var in struct {
			Device string  `json:"device"`
			Items  []Visit `json:"items"`
		}
		if !decode(w, r, &in) {
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		name := deviceName(r, in.Device)
		added := 0
		for _, v := range in.Items {
			if !(strings.HasPrefix(v.URL, "http://") || strings.HasPrefix(v.URL, "https://")) || s.seen[visitKey(v.URL, v.Time)] {
				continue
			}
			s.data.Seq++
			v.Seq = s.data.Seq
			v.Device = name
			s.data.History = append(s.data.History, v)
			s.seen[visitKey(v.URL, v.Time)] = true
			added++
		}
		if over := len(s.data.History) - s.maxHist; over > 0 {
			for _, v := range s.data.History[:over] {
				delete(s.seen, visitKey(v.URL, v.Time))
			}
			s.data.History = append([]Visit(nil), s.data.History[over:]...)
		}
		if added > 0 {
			if err := s.save(); err != nil {
				fail(w, 500, err.Error())
				return
			}
		}
		s.touch(r, name, func(d *Device) {
			if added > 0 {
				d.LastHistory = time.Now().UnixMilli()
			}
		})
		writeJSON(w, 200, map[string]int{"added": added})
	case http.MethodGet:
		q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		if limit <= 0 || limit > 1000 {
			limit = 200
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		out := []Visit{}
		for _, v := range s.data.History {
			if q == "" || strings.Contains(strings.ToLower(v.URL), q) || strings.Contains(strings.ToLower(v.Title), q) {
				out = append(out, v)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Time > out[j].Time })
		if len(out) > limit {
			out = out[:limit]
		}
		writeJSON(w, 200, map[string]any{"total": len(s.data.History), "items": out})
	default:
		fail(w, 405, "method not allowed")
	}
}

// ----

func (s *Store) tabsHandler(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var in struct {
			Device string `json:"device"`
			Tabs   []Tab  `json:"tabs"`
		}
		if !decode(w, r, &in) {
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		name := deviceName(r, in.Device)
		if name == "" {
			fail(w, 400, "device required")
			return
		}
		if len(in.Tabs) > 500 {
			in.Tabs = in.Tabs[:500]
		}
		s.tabs[name] = &DeviceTabs{Updated: time.Now().UnixMilli(), Tabs: in.Tabs}
		s.writeJSONFile("tabs.json", s.tabs)
		s.touch(r, name, nil)
		writeJSON(w, 200, map[string]int{"tabs": len(in.Tabs)})
	case http.MethodGet:
		s.mu.Lock()
		defer s.mu.Unlock()
		writeJSON(w, 200, s.tabs)
	default:
		fail(w, 405, "method not allowed")
	}
}

func (s *Store) send(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		fail(w, 405, "method not allowed")
		return
	}
	var in struct {
		To    string `json:"to"`
		URL   string `json:"url"`
		Title string `json:"title"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.To == "" || in.URL == "" {
		fail(w, 400, "to and url required")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.msgID++
	from := deviceName(r, "")
	s.inbox[in.To] = append(s.inbox[in.To], Message{ID: s.msgID, From: from, URL: in.URL, Title: in.Title, Time: time.Now().UnixMilli()})
	if l := s.inbox[in.To]; len(l) > 100 {
		s.inbox[in.To] = l[len(l)-100:]
	}
	s.writeJSONFile("inbox.json", s.inbox)
	s.touch(r, from, nil)
	writeJSON(w, 200, map[string]int64{"id": s.msgID})
}

func (s *Store) inboxHandler(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := deviceName(r, "")
	msgs := s.inbox[name]
	if msgs == nil {
		msgs = []Message{}
	}
	if len(s.inbox[name]) > 0 {
		delete(s.inbox, name)
		s.writeJSONFile("inbox.json", s.inbox)
	}
	s.touch(r, name, nil)
	writeJSON(w, 200, msgs)
}

// ----

type backupInfo struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Time int64  `json:"time"`
}

func host(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.TrimPrefix(u.Hostname(), "www.")
}

func (s *Store) stats() map[string]any {
	now := time.Now()
	day0 := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).AddDate(0, 0, -13)
	since := float64(now.AddDate(0, 0, -30).UnixMilli())
	domains := map[string]int{}
	days := make([]map[string]int, 14)
	for i := range days {
		days[i] = map[string]int{}
	}
	for _, v := range s.data.History {
		if v.Time >= since {
			if h := host(v.URL); h != "" {
				domains[h]++
			}
		}
		t := time.UnixMilli(int64(v.Time))
		if i := int(t.Sub(day0).Hours() / 24); t.After(day0) && i >= 0 && i < 14 {
			days[i][v.Device]++
		}
	}
	type kv struct {
		Host  string `json:"host"`
		Count int    `json:"count"`
	}
	top := []kv{}
	for h, c := range domains {
		top = append(top, kv{h, c})
	}
	sort.Slice(top, func(i, j int) bool {
		return top[i].Count > top[j].Count || (top[i].Count == top[j].Count && top[i].Host < top[j].Host)
	})
	if len(top) > 10 {
		top = top[:10]
	}
	daily := []map[string]any{}
	for i, d := range days {
		daily = append(daily, map[string]any{"day": day0.AddDate(0, 0, i).Format("2006-01-02"), "devices": d})
	}
	return map[string]any{"top": top, "daily": daily}
}

func (s *Store) status(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	backups := []backupInfo{}
	files, _ := filepath.Glob(filepath.Join(s.dir, "backups", "data-*.json"))
	sort.Sort(sort.Reverse(sort.StringSlice(files)))
	for _, f := range files {
		if st, err := os.Stat(f); err == nil {
			backups = append(backups, backupInfo{filepath.Base(f), st.Size(), st.ModTime().UnixMilli()})
		}
	}
	var size int64
	if st, err := os.Stat(filepath.Join(s.dir, "data.json")); err == nil {
		size = st.Size()
	}
	perDevice := map[string]int{}
	for _, v := range s.data.History {
		perDevice[v.Device]++
	}
	devices := map[string]any{}
	for name, d := range s.devices {
		tabs := 0
		if t := s.tabs[name]; t != nil {
			tabs = len(t.Tabs)
		}
		devices[name] = map[string]any{"lastSeen": d.LastSeen, "lastPush": d.LastPush, "lastPull": d.LastPull, "lastHistory": d.LastHistory, "history": perDevice[name], "agent": d.Agent, "version": d.Version, "tabs": tabs}
	}
	writeJSON(w, 200, map[string]any{
		"now":       time.Now().UnixMilli(),
		"started":   s.started,
		"bookmarks": map[string]any{"rev": s.data.Bookmarks.Rev, "updated": s.data.Bookmarks.Updated, "device": s.data.Bookmarks.Device, "count": countRoots(s.data.Bookmarks.Roots)},
		"history":   map[string]any{"total": len(s.data.History), "max": s.maxHist},
		"dataSize":  size,
		"backups":   backups,
		"devices":   devices,
		"stats":     s.stats(),
		"extension": s.extVer,
	})
}

func (s *Store) download(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(r.URL.Query().Get("name"))
	if !strings.HasPrefix(name, "data-") || !strings.HasSuffix(name, ".json") {
		fail(w, 400, "invalid name")
		return
	}
	w.Header().Set("Content-Disposition", "attachment; filename=mimir-"+name)
	http.ServeFile(w, r, filepath.Join(s.dir, "backups", name))
}

func (s *Store) extension(w http.ResponseWriter, r *http.Request) {
	if strings.HasSuffix(r.URL.Path, ".zip") {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", "attachment; filename=mimir-extension-"+s.extVer+".zip")
		w.Write(s.ext)
		return
	}
	writeJSON(w, 200, map[string]string{"version": s.extVer, "url": "/api/extension.zip"})
}

// ----

func guard(token string, next http.Handler) http.Handler {
	private := map[string]bool{"/api/bookmarks": true, "/api/history": true, "/api/tabs": true, "/api/send": true, "/api/inbox": true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Mimir-Device, X-Mimir-Version")
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		if private[r.URL.Path] && token != "" && r.Header.Get("Authorization") != "Bearer "+token {
			fail(w, 401, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8585", "listen address")
	dir := flag.String("data", "/var/lib/mimir", "data directory")
	keep := flag.Int("keep", 14, "daily backups to keep")
	keepVers := flag.Int("versions", 50, "bookmark versions to keep")
	maxHist := flag.Int("max-history", 200000, "history entries to keep")
	extPath := flag.String("extension", "", "serve this extension zip instead of the embedded one")
	flag.Parse()

	ext := extensionZip
	if *extPath != "" {
		f, err := os.Open(*extPath)
		if err != nil {
			log.Fatal(err)
		}
		ext, err = io.ReadAll(f)
		f.Close()
		if err != nil {
			log.Fatal(err)
		}
	}

	s, err := open(*dir, *keep, *keepVers, *maxHist, ext)
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/bookmarks", s.bookmarks)
	mux.HandleFunc("/api/versions", s.versionList)
	mux.HandleFunc("/api/restore", s.restore)
	mux.HandleFunc("/api/history", s.history)
	mux.HandleFunc("/api/tabs", s.tabsHandler)
	mux.HandleFunc("/api/send", s.send)
	mux.HandleFunc("/api/inbox", s.inboxHandler)
	mux.HandleFunc("/api/status", s.status)
	mux.HandleFunc("/api/backup", s.download)
	mux.HandleFunc("/api/extension", s.extension)
	mux.HandleFunc("/api/extension.zip", s.extension)
	mux.HandleFunc("/api/ping", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"name": "mimir"})
	})
	mux.HandleFunc("/{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(dashboard)
	})

	log.Printf("mimir listening on %s, data in %s, extension %s", *addr, *dir, s.extVer)
	log.Fatal(http.ListenAndServe(*addr, guard(os.Getenv("MIMIR_TOKEN"), mux)))
}
