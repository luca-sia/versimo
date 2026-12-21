package versimo

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

type vectors struct {
	Bucket []struct {
		Module string `json:"module"`
		UserID string `json:"userId"`
		Bucket int    `json:"bucket"`
	} `json:"bucket"`
	Resolve []struct {
		Name     string         `json:"name"`
		Record   map[string]any `json:"record"`
		UserID   *string        `json:"userId"`
		Expected struct {
			Version string `json:"version"`
			Channel string `json:"channel"`
			Reason  string `json:"reason"`
			Bucket  *int   `json:"bucket"`
		} `json:"expected"`
	} `json:"resolve"`
	Transitions []struct {
		Name     string         `json:"name"`
		Op       string         `json:"op"`
		Args     map[string]any `json:"args"`
		Record   map[string]any `json:"record"`
		Now      string         `json:"now"`
		By       string         `json:"by"`
		Reason   string         `json:"reason"`
		Expected map[string]any `json:"expected"`
		Error    string         `json:"error"`
	} `json:"transitions"`
	Validation []struct {
		Name   string   `json:"name"`
		Record any      `json:"record"`
		OK     bool     `json:"ok"`
		Errors []string `json:"errors"`
	} `json:"validation"`
	Semver struct {
		Compare []struct {
			A        string `json:"a"`
			B        string `json:"b"`
			Expected int    `json:"expected"`
		} `json:"compare"`
		Valid []struct {
			Value string `json:"value"`
			Valid bool   `json:"valid"`
		} `json:"valid"`
	} `json:"semver"`
	RegistryValidation []struct {
		Name     string   `json:"name"`
		Registry any      `json:"registry"`
		OK       bool     `json:"ok"`
		Errors   []string `json:"errors"`
	} `json:"registryValidation"`
	RegistryRoute []struct {
		Name     string         `json:"name"`
		Registry map[string]any `json:"registry"`
		Path     string         `json:"path"`
		Expected *struct {
			Holder string            `json:"holder"`
			Params map[string]string `json:"params"`
		} `json:"expected"`
	} `json:"registryRoute"`
	RegistryResolve []struct {
		Name      string              `json:"name"`
		Registry  map[string]any      `json:"registry"`
		Modules   []map[string]any    `json:"modules"`
		UserID    *string             `json:"userId"`
		Available map[string][]string `json:"available"`
		Expected  []struct {
			Holder  string         `json:"holder"`
			Module  string         `json:"module"`
			Version *string        `json:"version"`
			Channel *string        `json:"channel"`
			Reason  string         `json:"reason"`
			Props   map[string]any `json:"props"`
		} `json:"expected"`
	} `json:"registryResolve"`
	Health []struct {
		Name        string          `json:"name"`
		Record      map[string]any  `json:"record"`
		Checks      json.RawMessage `json:"checks"`
		Observation json.RawMessage `json:"observation"`
		Now         string          `json:"now"`
		By          string          `json:"by"`
		Expected    map[string]any  `json:"expected"`
		Error       string          `json:"error"`
	} `json:"health"`
	ReleasePlan []struct {
		Name     string          `json:"name"`
		Input    json.RawMessage `json:"input"`
		Now      string          `json:"now"`
		By       string          `json:"by"`
		Expected map[string]any  `json:"expected"`
		Error    string          `json:"error"`
	} `json:"releasePlan"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile("../../spec/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func toRecord(t *testing.T, raw map[string]any) ModuleRecord {
	t.Helper()
	rec, err := recordFromValue(raw, "vector")
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func TestBucketVectors(t *testing.T) {
	for _, c := range loadVectors(t).Bucket {
		if got := BucketFor(c.Module, c.UserID); got != c.Bucket {
			t.Errorf("BucketFor(%q, %q) = %d, want %d", c.Module, c.UserID, got, c.Bucket)
		}
	}
}

func TestResolveVectors(t *testing.T) {
	for _, c := range loadVectors(t).Resolve {
		user := ""
		if c.UserID != nil {
			user = *c.UserID
		}
		got := Resolve(toRecord(t, c.Record), user)
		want := Resolution{Version: c.Expected.Version, Channel: c.Expected.Channel, Reason: c.Expected.Reason, Bucket: c.Expected.Bucket}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v, want %+v", c.Name, got, want)
		}
	}
}

func TestTransitionVectors(t *testing.T) {
	for _, c := range loadVectors(t).Transitions {
		now, err := time.Parse(time.RFC3339Nano, c.Now)
		if err != nil {
			t.Fatal(err)
		}
		opts := TransitionOptions{By: c.By, Now: now, Reason: c.Reason}
		rec := toRecord(t, c.Record)
		before, _ := json.Marshal(rec)

		var out ModuleRecord
		switch c.Op {
		case "promote":
			out, err = Promote(rec, opts)
		case "rollback":
			out, err = Rollback(rec, opts)
		case "setRollout":
			n := c.Args["n"].(float64)
			if n != float64(int(n)) {
				// The int parameter rules out a fraction at compile time.
				if c.Error != string(CodeInvalidInput) {
					t.Errorf("%s: fraction should be an error case", c.Name)
				}
				continue
			}
			out, err = SetRollout(rec, int(n), opts)
		case "draftNext":
			patch, _ := c.Args["patch"].(bool)
			out, err = DraftNext(rec, c.Args["version"].(string), DraftOptions{TransitionOptions: opts, Patch: patch})
		default:
			t.Fatalf("%s: unknown op %s", c.Name, c.Op)
		}

		if c.Error != "" {
			var ve *Error
			if !errors.As(err, &ve) || string(ve.Code) != c.Error {
				t.Errorf("%s: want error %s, got %v", c.Name, c.Error, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		var got map[string]any
		bytes, _ := json.Marshal(out)
		_ = json.Unmarshal(bytes, &got)
		if !reflect.DeepEqual(got, c.Expected) {
			t.Errorf("%s:\n got  %v\n want %v", c.Name, got, c.Expected)
		}
		if after, _ := json.Marshal(rec); string(after) != string(before) {
			t.Errorf("%s: input record was changed", c.Name)
		}
	}
}

func TestValidationVectors(t *testing.T) {
	for _, c := range loadVectors(t).Validation {
		r := ValidateRecord(c.Record)
		if r.OK != c.OK {
			t.Errorf("%s: ok = %v, want %v (%v)", c.Name, r.OK, c.OK, r.Errors)
		}
		fields := []string{}
		for _, e := range r.Errors {
			fields = append(fields, strings.SplitN(e, " ", 2)[0])
		}
		if !reflect.DeepEqual(fields, c.Errors) {
			t.Errorf("%s: error fields %v, want %v", c.Name, fields, c.Errors)
		}
	}
}

func TestSemverVectors(t *testing.T) {
	v := loadVectors(t)
	for _, c := range v.Semver.Compare {
		got, err := CompareSemver(c.A, c.B)
		if err != nil || got != c.Expected {
			t.Errorf("CompareSemver(%q, %q) = %d, %v, want %d", c.A, c.B, got, err, c.Expected)
		}
	}
	for _, c := range v.Semver.Valid {
		if got := IsSemver(c.Value); got != c.Valid {
			t.Errorf("IsSemver(%q) = %v, want %v", c.Value, got, c.Valid)
		}
	}
}

func TestHealthVectors(t *testing.T) {
	for _, c := range loadVectors(t).Health {
		now, err := time.Parse(time.RFC3339Nano, c.Now)
		if err != nil {
			t.Fatal(err)
		}
		var checks HealthChecks
		var obs HealthObservation
		if json.Unmarshal(c.Checks, &checks) != nil || json.Unmarshal(c.Observation, &obs) != nil {
			// The Go types rule out this input, such as a fraction for a count or a string limit.
			if c.Error != string(CodeInvalidInput) {
				t.Errorf("%s: input the types reject should be an error case", c.Name)
			}
			continue
		}
		rec := toRecord(t, c.Record)
		before, _ := json.Marshal(rec)
		res, err := CheckHealth(rec, checks, obs, TransitionOptions{By: c.By, Now: now})
		if c.Error != "" {
			var ve *Error
			if !errors.As(err, &ve) || string(ve.Code) != c.Error {
				t.Errorf("%s: want error %s, got %v", c.Name, c.Error, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		var got map[string]any
		bytes, _ := json.Marshal(res)
		_ = json.Unmarshal(bytes, &got)
		if !reflect.DeepEqual(got, c.Expected) {
			t.Errorf("%s:\n got  %v\n want %v", c.Name, got, c.Expected)
		}
		if after, _ := json.Marshal(rec); string(after) != string(before) {
			t.Errorf("%s: input record was changed", c.Name)
		}
	}
}

func toRegistry(t *testing.T, raw map[string]any) RegistryRecord {
	t.Helper()
	rec, err := registryFromValue(raw, "vector")
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func TestRegistryValidationVectors(t *testing.T) {
	for _, c := range loadVectors(t).RegistryValidation {
		r := ValidateRegistry(c.Registry)
		if r.OK != c.OK {
			t.Errorf("%s: ok = %v, want %v (%v)", c.Name, r.OK, c.OK, r.Errors)
		}
		fields := []string{}
		for _, e := range r.Errors {
			fields = append(fields, strings.SplitN(e, " ", 2)[0])
		}
		if !reflect.DeepEqual(fields, c.Errors) {
			t.Errorf("%s: error fields %v, want %v", c.Name, fields, c.Errors)
		}
	}
}

func TestRegistryRouteVectors(t *testing.T) {
	for _, c := range loadVectors(t).RegistryRoute {
		got := MatchRoute(toRegistry(t, c.Registry), c.Path)
		if c.Expected == nil {
			if got != nil {
				t.Errorf("%s: got %+v, want no match", c.Name, got)
			}
			continue
		}
		if got == nil {
			t.Errorf("%s: no match, want %s", c.Name, c.Expected.Holder)
			continue
		}
		if got.Holder != c.Expected.Holder || !reflect.DeepEqual(got.Params, c.Expected.Params) {
			t.Errorf("%s: got %+v, want %+v", c.Name, got, c.Expected)
		}
	}
}

func TestRegistryResolveVectors(t *testing.T) {
	for _, c := range loadVectors(t).RegistryResolve {
		modules := []ModuleRecord{}
		for _, m := range c.Modules {
			modules = append(modules, toRecord(t, m))
		}
		user := ""
		if c.UserID != nil {
			user = *c.UserID
		}
		got := ResolveRegistry(toRegistry(t, c.Registry), modules, user, c.Available)
		if len(got) != len(c.Expected) {
			t.Errorf("%s: %d holders, want %d", c.Name, len(got), len(c.Expected))
			continue
		}
		for i, e := range c.Expected {
			g := got[i]
			if g.Holder != e.Holder || g.Module != e.Module || !reflect.DeepEqual(g.Version, e.Version) ||
				!reflect.DeepEqual(g.Channel, e.Channel) || g.Reason != e.Reason || !reflect.DeepEqual(g.Props, e.Props) {
				t.Errorf("%s: holder %d got %+v, want %+v", c.Name, i, g, e)
			}
		}
	}
}

func TestRegistryExampleLoads(t *testing.T) {
	data, err := os.ReadFile("../../schema/examples/registry.json")
	if err != nil {
		t.Fatal(err)
	}
	reg, err := ParseRegistry(data)
	if err != nil {
		t.Fatal(err)
	}
	if len(reg.Holders) != 4 || reg.Holders[0].Holder != "home" {
		t.Errorf("holders = %+v", reg.Holders)
	}
	if m := MatchRoute(reg, "/orders/7"); m == nil || m.Params["id"] != "7" {
		t.Errorf("match = %+v", m)
	}
	if reg.Holders[3].Version == nil || *reg.Holders[3].Version != "1.0.0" {
		t.Errorf("pinned version = %v", reg.Holders[3].Version)
	}
}

func TestRegistryRefusesAnInvalidRecord(t *testing.T) {
	_, err := ParseRegistry([]byte(`{"format":2}`))
	var ve *Error
	if !errors.As(err, &ve) || ve.Code != CodeInvalidRecord {
		t.Errorf("want INVALID_RECORD, got %v", err)
	}
	if _, err := ParseRegistry([]byte(`{`)); !errors.As(err, &ve) || ve.Code != CodeInvalidRecord {
		t.Errorf("bad JSON: want INVALID_RECORD, got %v", err)
	}
}

func TestReleasePlanVectors(t *testing.T) {
	cases := loadVectors(t).ReleasePlan
	if len(cases) != 33 {
		t.Fatalf("releasePlan cases = %d, want 33", len(cases))
	}
	for _, c := range cases {
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(c.Input, &raw); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		ruledOut := false
		var mods []json.RawMessage
		if err := json.Unmarshal(raw["modules"], &mods); err != nil {
			ruledOut = true
		} else {
			for _, m := range mods {
				var mo map[string]json.RawMessage
				var mod, ver string
				if json.Unmarshal(m, &mo) != nil || json.Unmarshal(mo["module"], &mod) != nil || json.Unmarshal(mo["version"], &ver) != nil {
					ruledOut = true
					break
				}
			}
		}
		var input ReleaseInput
		if err := json.Unmarshal(c.Input, &input); err != nil {
			ruledOut = true
		}
		if ruledOut {
			if c.Error != string(CodeInvalidInput) && c.Error != string(CodeInvalidRecord) {
				t.Errorf("%s: input the types reject should be an error case", c.Name)
			}
			continue
		}
		now, err := time.Parse(time.RFC3339Nano, c.Now)
		if err != nil {
			t.Fatal(err)
		}
		before, _ := json.Marshal(input)
		got, err := PlanRelease(input, TransitionOptions{By: c.By, Now: now})
		if c.Error != "" {
			var ve *Error
			if !errors.As(err, &ve) || string(ve.Code) != c.Error {
				t.Errorf("%s: want error %s, got %v", c.Name, c.Error, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		var gotMap map[string]any
		bytes, _ := json.Marshal(got)
		_ = json.Unmarshal(bytes, &gotMap)
		if !reflect.DeepEqual(gotMap, c.Expected) {
			t.Errorf("%s:\n got  %v\n want %v", c.Name, gotMap, c.Expected)
		}
		if after, _ := json.Marshal(input); string(after) != string(before) {
			t.Errorf("%s: input was changed", c.Name)
		}
	}
}
