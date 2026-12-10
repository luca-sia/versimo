package versimo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net/http"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

// RuntimeFetch is one answer from a runtime source. Unchanged means 304.
type RuntimeFetch struct {
	Unchanged bool
	Body      []byte
	ETag      string
}

// RuntimeSource fetches the runtime file, sending etag as If-None-Match when it is not empty.
type RuntimeSource func(ctx context.Context, etag string) (RuntimeFetch, error)

// RuntimeStorage keeps the saved copy. Read returns nil when there is none.
type RuntimeStorage interface {
	Read() ([]byte, error)
	Write(data []byte) error
}

// RuntimeOptions configure NewRuntime. Set Source, URL or Key.
type RuntimeOptions struct {
	Source RuntimeSource
	URL    string
	// Key is the app read key. The URL is then <Base>/api/runtime/<Key>.json.
	Key  string
	Base string
	// HTTPClient makes the requests of a URL or Key source.
	HTTPClient *http.Client
	// Storage keeps the saved copy. Default is a private file in the user cache folder.
	Storage   RuntimeStorage
	NoStorage bool
	// Name names the default saved copy. Default is a hash of the URL.
	Name string
	// Defaults is the bundled runtime file JSON, used when there is nothing else.
	Defaults []byte
	// Refresh is the time between fetches. Default 30 seconds.
	Refresh time.Duration
	// Jitter is the most added at random to Refresh. Default Refresh / 10.
	Jitter *time.Duration
	// Timeout caps one fetch. Default 5 seconds.
	Timeout time.Duration
	Now     func() time.Time
	Random  func() float64
	Rollout RolloutSource
	// Inline runs due fetches inside the evaluation that found them due, after it has read memory.
	Inline bool
}

// RuntimeState describes where the runtime's copy came from.
type RuntimeState struct {
	Origin        string // "disk", "network", "defaults" or "none"
	Revision      *int64
	ETag          string
	NextRefreshAt time.Time
	Fetches       int
}

// Runtime serves module records from memory, refreshed from one runtime file per app.
// Evaluations never fail and never wait on the network once a copy is in memory.
// It is safe for concurrent use.
type Runtime struct {
	source   RuntimeSource
	storage  RuntimeStorage
	defaults *RuntimeFile
	refresh  time.Duration
	jitter   time.Duration
	timeout  time.Duration
	now      func() time.Time
	random   func() float64
	rollout  RolloutSource
	inline   bool

	start   sync.Mutex
	started bool

	mu            sync.Mutex
	modules       map[string]RuntimeModule
	file          *RuntimeFile
	etag          string
	origin        string
	nextRefreshAt time.Time
	dueNow        bool
	fetches       int
	inflight      chan struct{}
}

// RuntimeURL is the address of the runtime file for an app read key.
func RuntimeURL(key, base string) string {
	if base == "" {
		base = "https://versimo.dev"
	}
	return strings.TrimRight(base, "/") + "/api/runtime/" + url.PathEscape(key) + ".json"
}

// RuntimeStorageName is the saved copy name: name, else a hash of the runtime URL, else "default".
func RuntimeStorageName(name, runtimeURL string) string {
	if name != "" {
		return name
	}
	if runtimeURL == "" {
		return "default"
	}
	h := uint32(0x811c9dc5)
	for _, unit := range utf16.Encode([]rune(runtimeURL)) {
		h = (h ^ uint32(unit)) * 0x01000193
	}
	return fmt.Sprintf("app-%08x", h)
}

// HTTPRuntimeSource fetches the runtime file from a URL with If-None-Match.
// With no client the request is bounded by its context only.
func HTTPRuntimeSource(address string, hc *http.Client) RuntimeSource {
	if hc == nil {
		hc = &http.Client{}
	}
	return func(ctx context.Context, etag string) (RuntimeFetch, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return RuntimeFetch{}, err
		}
		req.Header.Set("accept", "application/json")
		if etag != "" {
			req.Header.Set("if-none-match", etag)
		}
		res, err := hc.Do(req)
		if err != nil {
			return RuntimeFetch{}, err
		}
		defer res.Body.Close()
		if res.StatusCode == http.StatusNotModified {
			return RuntimeFetch{Unchanged: true}, nil
		}
		if res.StatusCode < 200 || res.StatusCode > 299 {
			return RuntimeFetch{}, fmt.Errorf("runtime file returned %d", res.StatusCode)
		}
		body, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
		if err != nil {
			return RuntimeFetch{}, err
		}
		return RuntimeFetch{Body: body, ETag: res.Header.Get("etag")}, nil
	}
}

// CacheFolder is $XDG_CACHE_HOME/versimo, or ~/.cache/versimo.
// It is empty when no home folder is known.
func CacheFolder() string {
	base := os.Getenv("XDG_CACHE_HOME")
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			if u, uerr := user.Current(); uerr == nil {
				home = u.HomeDir
			}
		}
		if home == "" {
			return ""
		}
		base = filepath.Join(home, ".cache")
	}
	return filepath.Join(base, "versimo")
}

// FileStorage keeps the saved copy in one private file, written to a temporary file and renamed into place.
type FileStorage struct{ Path string }

// NewFileStorage stores the copy named name in the cache folder.
func NewFileStorage(name string) FileStorage {
	return FileStorage{Path: filepath.Join(CacheFolder(), "rtc-"+name+".json")}
}

func (s FileStorage) Read() ([]byte, error) {
	data, err := os.ReadFile(s.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

func (s FileStorage) Write(data []byte) error {
	folder := filepath.Dir(s.Path)
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(folder, "rtc-*.tmp")
	if err != nil {
		return err
	}
	_, err = tmp.Write(data)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), s.Path)
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return err
}

type savedCopy struct {
	ETag *string         `json:"etag"`
	Body json.RawMessage `json:"body"`
}

func parseRuntime(body []byte) *RuntimeFile {
	file, err := ParseRuntimeFile(body)
	if err != nil {
		return nil
	}
	return &file
}

// NewRuntime makes a runtime. Call Ready once at start, or let the first evaluation do it.
func NewRuntime(o RuntimeOptions) *Runtime {
	r := &Runtime{refresh: o.Refresh, timeout: o.Timeout, now: o.Now, random: o.Random,
		rollout: o.Rollout, inline: o.Inline, origin: "none", modules: map[string]RuntimeModule{}}
	if r.refresh <= 0 {
		r.refresh = 30 * time.Second
	}
	r.jitter = r.refresh / 10
	if o.Jitter != nil {
		r.jitter = *o.Jitter
	}
	if r.timeout <= 0 {
		r.timeout = 5 * time.Second
	}
	if r.now == nil {
		r.now = time.Now
	}
	if r.random == nil {
		r.random = rand.Float64
	}
	address := o.URL
	if address == "" && o.Key != "" {
		address = RuntimeURL(o.Key, o.Base)
	}
	r.source = o.Source
	if r.source == nil && address != "" {
		r.source = HTTPRuntimeSource(address, o.HTTPClient)
	}
	switch {
	case o.NoStorage:
	case o.Storage != nil:
		r.storage = o.Storage
	case CacheFolder() != "":
		r.storage = NewFileStorage(RuntimeStorageName(o.Name, address))
	}
	if o.Defaults != nil {
		r.defaults = parseRuntime(o.Defaults)
	}
	return r
}

func (r *Runtime) use(file *RuntimeFile, origin, etag string) {
	r.file = file
	r.etag = etag
	r.origin = origin
	r.modules = make(map[string]RuntimeModule, len(file.Modules))
	for _, m := range file.Modules {
		r.modules[m.Module] = m
	}
}

func (r *Runtime) call(etag string) (RuntimeFetch, error) {
	ctx, cancel := context.WithTimeout(context.Background(), r.timeout)
	defer cancel()
	type answer struct {
		fetch RuntimeFetch
		err   error
	}
	done := make(chan answer, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				done <- answer{err: fmt.Errorf("runtime source panicked: %v", p)}
			}
		}()
		f, err := r.source(ctx, etag)
		done <- answer{f, err}
	}()
	select {
	case a := <-done:
		return a.fetch, a.err
	case <-ctx.Done():
		return RuntimeFetch{}, ctx.Err()
	}
}

func (r *Runtime) fetchOnce() {
	r.mu.Lock()
	r.fetches++
	etag := r.etag
	r.mu.Unlock()

	result, err := r.call(etag)
	var file *RuntimeFile
	if err == nil && !result.Unchanged {
		file = parseRuntime(result.Body)
	}

	r.mu.Lock()
	jitter := math.Floor(r.random() * float64(r.jitter.Milliseconds()+1))
	r.nextRefreshAt = r.now().Add(r.refresh + time.Duration(jitter)*time.Millisecond)
	if err != nil {
		r.mu.Unlock()
		return
	}
	if result.Unchanged {
		if r.file != nil && r.origin != "defaults" {
			r.origin = "network"
		}
		r.mu.Unlock()
		return
	}
	if file == nil || (r.file != nil && r.origin == "network" && file.Revision < r.file.Revision) {
		r.mu.Unlock()
		return
	}
	r.use(file, "network", result.ETag)
	storage := r.storage
	r.mu.Unlock()

	if storage != nil {
		saved := savedCopy{Body: result.Body}
		if result.ETag != "" {
			saved.ETag = &result.ETag
		}
		if data, err := json.Marshal(saved); err == nil {
			_ = storage.Write(data)
		}
	}
}

// begin claims the next fetch when one is due, or always with force. It returns
// the channel of a fetch already running instead, and nil when none is due.
func (r *Runtime) begin(force bool) (done chan struct{}, mine bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.source == nil {
		return nil, false
	}
	if r.inflight != nil {
		return r.inflight, false
	}
	if !force && !r.dueNow && r.now().Before(r.nextRefreshAt) {
		return nil, false
	}
	r.dueNow = false
	r.inflight = make(chan struct{})
	return r.inflight, true
}

func (r *Runtime) run(done chan struct{}) {
	defer func() {
		r.mu.Lock()
		r.inflight = nil
		r.mu.Unlock()
		close(done)
	}()
	r.fetchOnce()
}

// Refresh fetches now when a fetch is due, or always with force, and waits for it.
// When a fetch is already running it waits for that one.
func (r *Runtime) Refresh(ctx context.Context, force bool) {
	done, mine := r.begin(force)
	if done == nil {
		return
	}
	if mine {
		r.run(done)
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (r *Runtime) kick() {
	done, mine := r.begin(false)
	if !mine {
		return
	}
	if r.inline {
		r.run(done)
		return
	}
	go r.run(done)
}

// Ready loads the saved copy, or waits for the first fetch when there is none,
// then falls back to the defaults. Only the first call does any work. The wait
// is bounded by the runtime Timeout, not by ctx.
func (r *Runtime) Ready(ctx context.Context) {
	r.start.Lock()
	defer r.start.Unlock()
	if r.started {
		return
	}
	r.started = true
	if r.storage != nil {
		if raw, err := r.storage.Read(); err == nil && len(raw) > 0 {
			var saved savedCopy
			if json.Unmarshal(raw, &saved) == nil {
				if file := parseRuntime(saved.Body); file != nil {
					etag := ""
					if saved.ETag != nil {
						etag = *saved.ETag
					}
					r.mu.Lock()
					r.use(file, "disk", etag)
					r.dueNow = true
					r.mu.Unlock()
					return
				}
			}
		}
	}
	r.Refresh(ctx, true)
	r.mu.Lock()
	if r.file == nil && r.defaults != nil {
		r.use(r.defaults, "defaults", "")
	}
	r.mu.Unlock()
}

// Record returns the record of a module from memory, or nil when there is none.
func (r *Runtime) Record(ctx context.Context, module string) *ModuleRecord {
	r.Ready(ctx)
	r.mu.Lock()
	m, ok := r.modules[module]
	r.mu.Unlock()
	r.kick()
	if !ok {
		return nil
	}
	rec := ModuleRecord{Module: m.Module, Last: m.Last, Current: m.Current, Next: m.Next,
		Rollout: m.Rollout, Healthy: m.Healthy, UpdatedAt: m.UpdatedAt}
	if r.rollout != nil && rec.Next != nil {
		if share, ok := r.share(ctx, module); ok && share >= 0 && share <= 100 {
			rec.Rollout = share
		}
	}
	return &rec
}

func (r *Runtime) share(ctx context.Context, module string) (share int, ok bool) {
	defer func() {
		if recover() != nil {
			share, ok = 0, false
		}
	}()
	return r.rollout(ctx, module)
}

// Resolve works out the version this user gets, or nil when the module is unknown.
func (r *Runtime) Resolve(ctx context.Context, module, userID string) *Resolution {
	rec := r.Record(ctx, module)
	if rec == nil {
		return nil
	}
	res := Resolve(*rec, userID)
	return &res
}

// Version is Resolve without the explanation. ok is false when the module is unknown.
func (r *Runtime) Version(ctx context.Context, module, userID string) (string, bool) {
	res := r.Resolve(ctx, module, userID)
	if res == nil {
		return "", false
	}
	return res.Version, true
}

// State reports where the copy in memory came from.
func (r *Runtime) State() RuntimeState {
	r.mu.Lock()
	defer r.mu.Unlock()
	s := RuntimeState{Origin: r.origin, ETag: r.etag, NextRefreshAt: r.nextRefreshAt, Fetches: r.fetches}
	if r.file != nil {
		rev := r.file.Revision
		s.Revision = &rev
	}
	return s
}
