package versimo

import "testing"

func TestMatchRouteEmptyRoutePathDoesNotMatch(t *testing.T) {
	reg := RegistryRecord{Routes: []RegistryRoute{{Path: "", Holder: "x"}}}
	for _, path := range []string{"/a", "/", "/a/b", ""} {
		if got := MatchRoute(reg, path); got != nil {
			t.Errorf("MatchRoute(%q) = %+v, want nil", path, got)
		}
	}
}

func TestValidateRegistryTreatsNilSlicesAsEmpty(t *testing.T) {
	rec := RegistryRecord{
		Format:    RegistryFormat,
		Registry:  "a",
		UpdatedAt: "2026-03-12T09:30:00Z",
	}
	res := ValidateRegistry(rec)
	if !res.OK || len(res.Errors) != 0 {
		t.Errorf("ValidateRegistry(RegistryRecord with nil slices) = %+v, want ok", res)
	}
}

func TestResolveRegistryCopiesVersions(t *testing.T) {
	pinned := "1.0.0"
	last := "2.3.1"
	reg := RegistryRecord{
		Format:    RegistryFormat,
		Registry:  "a",
		UpdatedAt: "2026-03-12T09:30:00Z",
		Routes:    []RegistryRoute{},
		Holders: []RegistryHolder{
			{Holder: "home", Module: "billing", Version: &pinned},
			{Holder: "shop", Module: "billing"},
		},
	}
	modules := []ModuleRecord{{
		Module:    "billing",
		Last:      &last,
		Current:   "2.4.0",
		Healthy:   true,
		UpdatedAt: "2026-03-12T09:30:00Z",
	}}
	available := map[string][]string{"billing": []string{"1.0.0", "2.3.1"}}
	got := ResolveRegistry(reg, modules, "", available)
	if len(got) != 2 {
		t.Fatalf("got %d holders, want 2", len(got))
	}
	if got[0].Version == nil || *got[0].Version != "1.0.0" || got[0].Reason != "PINNED" {
		t.Fatalf("pinned holder = %+v", got[0])
	}
	if got[1].Version == nil || *got[1].Version != "2.3.1" || got[1].Reason != "FALLBACK" {
		t.Fatalf("fallback holder = %+v", got[1])
	}
	pinned = "9.9.9"
	last = "9.9.9"
	if got[0].Version == nil || *got[0].Version != "1.0.0" {
		t.Errorf("pinned version changed to %v", got[0].Version)
	}
	if got[1].Version == nil || *got[1].Version != "2.3.1" {
		t.Errorf("fallback version changed to %v", got[1].Version)
	}
}
