package versimo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

type runtimeVectors struct {
	RuntimeValidation []struct {
		Name   string   `json:"name"`
		File   any      `json:"file"`
		OK     bool     `json:"ok"`
		Errors []string `json:"errors"`
	} `json:"runtimeValidation"`
	RuntimeBuild []struct {
		Name     string          `json:"name"`
		App      string          `json:"app"`
		Modules  []RuntimeModule `json:"modules"`
		Expected json.RawMessage `json:"expected"`
	} `json:"runtimeBuild"`
	Runtime []struct {
		Name      string          `json:"name"`
		Saved     *string         `json:"saved"`
		Defaults  json.RawMessage `json:"defaults"`
		RefreshMs int64           `json:"refreshMs"`
		JitterMs  int64           `json:"jitterMs"`
		Random    float64         `json:"random"`
		Responses []struct {
			Status string          `json:"status"`
			File   json.RawMessage `json:"file"`
			ETag   string          `json:"etag"`
		} `json:"responses"`
		Steps []struct {
			At       int64          `json:"at"`
			Module   string         `json:"module"`
			UserID   *string        `json:"userId"`
			Expected map[string]any `json:"expected"`
		} `json:"steps"`
	} `json:"runtime"`
}

func loadRuntimeVectors(t *testing.T) runtimeVectors {
	t.Helper()
	data, err := os.ReadFile("../../spec/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v runtimeVectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.RuntimeValidation) == 0 || len(v.RuntimeBuild) == 0 || len(v.Runtime) == 0 {
		t.Fatal("no runtime vectors")
	}
	return v
}

func TestRuntimeValidationVectors(t *testing.T) {
	for _, c := range loadRuntimeVectors(t).RuntimeValidation {
		r := ValidateRuntimeFile(c.File)
		words := []string{}
		for _, e := range r.Errors {
			words = append(words, strings.SplitN(e, " ", 2)[0])
		}
		if r.OK != c.OK || !reflect.DeepEqual(words, c.Errors) {
			t.Errorf("%s: got %v %v, want %v %v", c.Name, r.OK, r.Errors, c.OK, c.Errors)
		}
	}
}

func TestParseRuntimeFileAcceptsWholeNumbersAsFloats(t *testing.T) {
	cases := []struct {
		name   string
		format string
		rev    string
		roll   string
	}{
		{"format", "1.0", "1000", "10"},
		{"revision decimal", "1", "1000.0", "10"},
		{"revision exponent", "1", "1e3", "10"},
		{"rollout", "1", "1000", "10.0"},
	}
	for _, c := range cases {
		body := fmt.Sprintf(`{"format":%s,"app":"shop","revision":%s,"updatedAt":"2026-03-12T09:30:00Z","modules":[{"module":"billing","last":null,"current":"1.0.0","next":"2.0.0","rollout":%s,"healthy":true,"updatedAt":"2026-03-12T09:30:00Z"}],"signature":null}`, c.format, c.rev, c.roll)
		file, err := ParseRuntimeFile([]byte(body))
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if file.Format != 1 || file.Revision != 1000 || len(file.Modules) != 1 || file.Modules[0].Rollout != 10 {
			t.Errorf("%s: got %+v", c.name, file)
		}
	}
}

func TestRuntimeBuildVectors(t *testing.T) {
	for _, c := range loadRuntimeVectors(t).RuntimeBuild {
		got, err := json.Marshal(BuildRuntimeFile(c.App, c.Modules))
		if err != nil {
			t.Fatal(err)
		}
		var want bytes.Buffer
		if err := json.Compact(&want, c.Expected); err != nil {
			t.Fatal(err)
		}
		if string(got) != want.String() {
			t.Errorf("%s:\n got  %s\n want %s", c.Name, got, want.String())
		}
	}
}

type memoryStorage struct{ data []byte }

func (m *memoryStorage) Read() ([]byte, error) { return m.data, nil }
func (m *memoryStorage) Write(d []byte) error  { m.data = append([]byte{}, d...); return nil }

func TestRuntimeScenarioVectors(t *testing.T) {
	for _, c := range loadRuntimeVectors(t).Runtime {
		clock := time.UnixMilli(0)
		sent := []any{}
		store := &memoryStorage{}
		if c.Saved != nil {
			store.data = []byte(*c.Saved)
		}
		source := func(_ context.Context, etag string) (RuntimeFetch, error) {
			if etag == "" {
				sent = append(sent, nil)
			} else {
				sent = append(sent, etag)
			}
			r := c.Responses[min(len(sent), len(c.Responses))-1]
			switch r.Status {
			case "error":
				return RuntimeFetch{}, errors.New("offline")
			case "unchanged":
				return RuntimeFetch{Unchanged: true}, nil
			}
			return RuntimeFetch{Body: r.File, ETag: r.ETag}, nil
		}
		var defaults []byte
		if len(c.Defaults) > 0 && string(c.Defaults) != "null" {
			defaults = c.Defaults
		}
		jitter := time.Duration(c.JitterMs) * time.Millisecond
		rt := NewRuntime(RuntimeOptions{
			Source: source, Storage: store, Defaults: defaults,
			Refresh: time.Duration(c.RefreshMs) * time.Millisecond, Jitter: &jitter,
			Now: func() time.Time { return clock }, Random: func() float64 { return c.Random },
			Inline: true,
		})
		ctx := context.Background()
		for _, step := range c.Steps {
			clock = time.UnixMilli(step.At)
			user := ""
			if step.UserID != nil {
				user = *step.UserID
			}
			var version any
			if v, ok := rt.Version(ctx, step.Module, user); ok {
				version = v
			}
			rt.Refresh(ctx, false)
			st := rt.State()
			var revision, etag, savedEtag any
			if st.Revision != nil {
				revision = float64(*st.Revision)
			}
			if st.ETag != "" {
				etag = st.ETag
			}
			if store.data != nil {
				var saved map[string]any
				_ = json.Unmarshal(store.data, &saved)
				savedEtag = saved["etag"]
			}
			got := map[string]any{
				"version": version, "origin": st.Origin, "revision": revision, "etag": etag,
				"fetches": float64(st.Fetches), "nextRefreshAt": float64(st.NextRefreshAt.UnixMilli()),
				"sent": append([]any{}, sent...), "savedEtag": savedEtag,
			}
			if !reflect.DeepEqual(got, step.Expected) {
				t.Errorf("%s at %d:\n got  %v\n want %v", c.Name, step.At, got, step.Expected)
			}
		}
	}
}

func runtimeBody(current string, revision int64) []byte {
	file := BuildRuntimeFile("shop", []RuntimeModule{{Module: "billing", Current: current, UpdatedAt: "2026-03-12T09:30:00Z"}})
	file.Revision = revision
	data, _ := json.Marshal(file)
	return data
}

func TestRuntimeOriginRequestsStayUnderOnePerThousand(t *testing.T) {
	clock := time.UnixMilli(0)
	fetches := 0
	rt := NewRuntime(RuntimeOptions{
		Source: func(context.Context, string) (RuntimeFetch, error) {
			fetches++
			return RuntimeFetch{Unchanged: fetches > 1, Body: runtimeBody("1.0.0", 1), ETag: `"a"`}, nil
		},
		NoStorage: true, Now: func() time.Time { return clock }, Inline: true,
	})
	ctx := context.Background()
	rt.Ready(ctx)
	fetches = 0
	evaluations := 100_000
	for i := 0; i < evaluations; i++ {
		clock = time.UnixMilli(int64(i) * 10)
		if v, _ := rt.Version(ctx, "billing", fmt.Sprintf("user-%d", i%500)); v != "1.0.0" {
			t.Fatalf("got %q", v)
		}
	}
	if fetches == 0 || float64(fetches)/float64(evaluations) >= 0.001 {
		t.Fatalf("%d requests for %d evaluations", fetches, evaluations)
	}
}

func TestRuntimeHungSourceFallsBackToDefaults(t *testing.T) {
	block := make(chan struct{})
	t.Cleanup(func() { close(block) })
	rt := NewRuntime(RuntimeOptions{
		Source: func(context.Context, string) (RuntimeFetch, error) {
			<-block
			return RuntimeFetch{}, errors.New("late")
		},
		NoStorage: true, Defaults: runtimeBody("0.9.0", 1), Timeout: 20 * time.Millisecond,
	})
	start := time.Now()
	v, ok := rt.Version(context.Background(), "billing", "u1")
	if !ok || v != "0.9.0" || rt.State().Origin != "defaults" {
		t.Fatalf("got %q %v %+v", v, ok, rt.State())
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("waited too long")
	}
}

func TestRuntimeHTTPSourceSendsETagAndReads304(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.URL.EscapedPath()+" "+r.Header.Get("if-none-match"))
		mu.Unlock()
		if r.Header.Get("if-none-match") == `"a"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("etag", `"a"`)
		_, _ = w.Write(runtimeBody("2.0.0", 5))
	}))
	defer srv.Close()
	store := &memoryStorage{}
	rt := NewRuntime(RuntimeOptions{Key: "vrk_x/y", Base: srv.URL + "/", Storage: store})
	ctx := context.Background()
	if v, _ := rt.Version(ctx, "billing", "u1"); v != "2.0.0" {
		t.Fatalf("got %q", v)
	}
	rt.Refresh(ctx, true)
	st := rt.State()
	if st.Origin != "network" || st.ETag != `"a"` || st.Fetches != 2 {
		t.Fatalf("state %+v", st)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"/api/runtime/vrk_x%2Fy.json ", `/api/runtime/vrk_x%2Fy.json "a"`}
	if !reflect.DeepEqual(seen, want) {
		t.Fatalf("requests %q", seen)
	}
	if !bytes.Contains(store.data, []byte(`"etag":"\"a\""`)) {
		t.Fatalf("saved %s", store.data)
	}
}

func TestRuntimeFileStorageIsPrivateAndNamedByURL(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	name := RuntimeStorageName("", RuntimeURL("rk_a", ""))
	if name != "app-c5eb4b44" {
		t.Fatalf("name %s", name)
	}
	if RuntimeStorageName("", RuntimeURL("rk_b", "")) == name || RuntimeStorageName("shop", "x") != "shop" || RuntimeStorageName("", "") != "default" {
		t.Fatal("names")
	}
	store := NewFileStorage(name)
	if err := store.Write([]byte("{}")); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.Read(); string(got) != "{}" {
		t.Fatalf("read %s", got)
	}
	file, _ := os.Stat(store.Path)
	folder, _ := os.Stat(filepath.Dir(store.Path))
	if file.Mode().Perm() != 0o600 || folder.Mode().Perm() != 0o700 {
		t.Fatalf("modes %v %v", file.Mode().Perm(), folder.Mode().Perm())
	}
	entries, _ := os.ReadDir(filepath.Dir(store.Path))
	if len(entries) != 1 {
		t.Fatalf("left %d files", len(entries))
	}
}

func TestRuntimeSavedCopyIsServedBeforeTheNetwork(t *testing.T) {
	saved, _ := json.Marshal(map[string]any{"etag": `"s"`, "body": json.RawMessage(runtimeBody("1.0.0", 1))})
	store := &memoryStorage{data: saved}
	release := make(chan struct{})
	rt := NewRuntime(RuntimeOptions{
		Source: func(ctx context.Context, etag string) (RuntimeFetch, error) {
			<-release
			return RuntimeFetch{Body: runtimeBody("2.0.0", 2), ETag: `"n"`}, nil
		},
		Storage: store,
	})
	ctx := context.Background()
	if v, _ := rt.Version(ctx, "billing", "u1"); v != "1.0.0" || rt.State().Origin != "disk" {
		t.Fatalf("got %q %+v", v, rt.State())
	}
	close(release)
	rt.Refresh(ctx, false)
	if v, _ := rt.Version(ctx, "billing", "u1"); v != "2.0.0" {
		t.Fatalf("after fetch got %q", v)
	}
}

func TestRuntimeRolloutOverridesOnlyAValidShare(t *testing.T) {
	file := BuildRuntimeFile("shop", []RuntimeModule{{Module: "billing", Current: "2.4.0", Next: Ptr("2.5.0"), Rollout: 0, Healthy: true, UpdatedAt: "2026-03-12T09:30:00Z"}})
	body, _ := json.Marshal(file)
	share := 100
	rt := NewRuntime(RuntimeOptions{
		NoStorage: true, Defaults: body,
		Rollout: func(context.Context, string) (int, bool) { return share, true },
	})
	ctx := context.Background()
	if r := rt.Record(ctx, "billing"); r.Rollout != 100 {
		t.Fatalf("got %d", r.Rollout)
	}
	share = 150
	if r := rt.Record(ctx, "billing"); r.Rollout != 0 {
		t.Fatalf("got %d", r.Rollout)
	}
	if rt.Record(ctx, "search") != nil {
		t.Fatal("unknown module")
	}
}

func TestCoreNeverReferencesAVendor(t *testing.T) {
	vendors := regexp.MustCompile(`(?i)posthog|datadog|appconfig`)
	files, _ := filepath.Glob("*.go")
	checked := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		checked++
		if vendors.Match(data) {
			t.Errorf("%s references a vendor", f)
		}
	}
	if checked < 5 {
		t.Fatalf("checked %d files", checked)
	}
}

func TestRuntimeTimeoutAboveFiveSecondsIsKept(t *testing.T) {
	if testing.Short() {
		t.Skip("waits over 5 seconds")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(5200 * time.Millisecond)
		_, _ = w.Write(runtimeBody("2.0.0", 5))
	}))
	defer srv.Close()
	rt := NewRuntime(RuntimeOptions{URL: srv.URL, NoStorage: true, Timeout: 8 * time.Second, Defaults: runtimeBody("0.9.0", 1)})
	if v, _ := rt.Version(context.Background(), "billing", "u1"); v != "2.0.0" {
		t.Fatalf("got %q", v)
	}
}

func TestCacheFolderIsNeverRelative(t *testing.T) {
	t.Setenv("XDG_CACHE_HOME", "")
	t.Setenv("HOME", "")
	if got := CacheFolder(); got != "" && !filepath.IsAbs(got) {
		t.Fatalf("relative folder %q", got)
	}
}
