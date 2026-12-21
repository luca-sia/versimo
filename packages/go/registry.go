package versimo

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// RegistryFormat is the only version of the registry record shape.
const RegistryFormat = 1

// RegistryRoute opens a holder for a path.
type RegistryRoute struct {
	Path   string `json:"path"`
	Holder string `json:"holder"`
}

// RegistryHolder is a place in the app and the module that fills it.
// Version fixes one version for every user. Nil means the module record decides.
type RegistryHolder struct {
	Holder  string         `json:"holder"`
	Module  string         `json:"module"`
	Version *string        `json:"version,omitempty"`
	Props   map[string]any `json:"props,omitempty"`
}

// RegistryRecord names an app's routes, the holders behind them and the module that fills each holder.
type RegistryRecord struct {
	Schema    string           `json:"$schema,omitempty"`
	Format    int              `json:"format"`
	Registry  string           `json:"registry"`
	UpdatedAt string           `json:"updatedAt"`
	Routes    []RegistryRoute  `json:"routes"`
	Holders   []RegistryHolder `json:"holders"`
}

// RouteMatch is the holder a path opens and the params taken from the path.
type RouteMatch struct {
	Holder string
	Params map[string]string
}

// FilledHolder is a holder with the module version chosen for a user.
// Version and Channel are nil when the holder is pinned (no channel) or empty.
// Reason is one of ROLLOUT, DEFAULT, NO_USER, UNHEALTHY, PINNED, FALLBACK, NO_RECORD or NOT_IN_APP.
type FilledHolder struct {
	Holder  string
	Module  string
	Version *string
	Channel *string
	Reason  string
	Props   map[string]any
}

var (
	literalRe = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)
	paramRe   = regexp.MustCompile(`^:[A-Za-z][A-Za-z0-9_]*$`)

	registryKeys = []string{"$schema", "format", "registry", "updatedAt", "routes", "holders"}
	routeKeys    = []string{"path", "holder"}
	holderKeys   = []string{"holder", "module", "version", "props"}
)

func segmentsOf(path string) []string {
	if path == "/" {
		return nil
	}
	if path == "" {
		return []string{""}
	}
	return strings.Split(path[1:], "/")
}

func pathError(v any) string {
	path, ok := v.(string)
	if !ok || !strings.HasPrefix(path, "/") {
		return "must start with /"
	}
	if path == "/" {
		return ""
	}
	segments := segmentsOf(path)
	names := map[string]bool{}
	for i, s := range segments {
		switch {
		case s == "*":
			if i != len(segments)-1 {
				return "may use * only as the last segment"
			}
		case paramRe.MatchString(s):
			if names[s] {
				return "names " + s + " twice"
			}
			names[s] = true
		case !literalRe.MatchString(s):
			return fmt.Sprintf("has a bad segment %q", s)
		}
	}
	return ""
}

func shapeOf(path string) string {
	segments := segmentsOf(path)
	out := make([]string, len(segments))
	for i, s := range segments {
		if strings.HasPrefix(s, ":") {
			s = ":"
		}
		out[i] = s
	}
	return strings.Join(out, "/")
}

func isSlug(v any) bool {
	s, ok := v.(string)
	return ok && slugRe.MatchString(s)
}

// ValidateRegistry checks a registry record by hand. It never panics. Each error names the field.
// Pass a decoded JSON value (map[string]any) or a RegistryRecord.
func ValidateRegistry(value any) ValidationResult {
	var rec map[string]any
	switch v := value.(type) {
	case map[string]any:
		rec = v
	case nil:
		return ValidationResult{false, []string{"registry must be an object"}}
	default:
		if r, ok := v.(RegistryRecord); ok {
			if r.Routes == nil {
				r.Routes = []RegistryRoute{}
			}
			if r.Holders == nil {
				r.Holders = []RegistryHolder{}
			}
			v = r
		}
		raw, err := json.Marshal(v)
		if err != nil || json.Unmarshal(raw, &rec) != nil || rec == nil {
			return ValidationResult{false, []string{"registry must be an object"}}
		}
	}

	var errs []string
	for _, k := range sortedKeys(rec) {
		if !contains(registryKeys, k) {
			errs = append(errs, k+" is not allowed")
		}
	}
	if s, present := rec["$schema"]; present {
		if _, ok := s.(string); !ok {
			errs = append(errs, "$schema must be a string")
		}
	}
	if f, ok := rec["format"].(float64); !ok || f != RegistryFormat {
		errs = append(errs, fmt.Sprintf("format must be %d", RegistryFormat))
	}
	if !isSlug(rec["registry"]) {
		errs = append(errs, `registry must be a lower-case slug such as "shop-app"`)
	}
	if !isDateTime(rec["updatedAt"]) {
		errs = append(errs, "updatedAt must be an ISO 8601 date-time")
	}

	holders := map[string]bool{}
	holderList, holdersAreList := rec["holders"].([]any)
	if !holdersAreList {
		errs = append(errs, "holders must be an array")
	} else {
		for i, item := range holderList {
			at := fmt.Sprintf("holders[%d]", i)
			h, ok := item.(map[string]any)
			if !ok {
				errs = append(errs, at+" must be an object")
				continue
			}
			for _, k := range sortedKeys(h) {
				if !contains(holderKeys, k) {
					errs = append(errs, at+"."+k+" is not allowed")
				}
			}
			if !isSlug(h["holder"]) {
				errs = append(errs, at+".holder must be a lower-case slug")
			} else if name := h["holder"].(string); holders[name] {
				errs = append(errs, at+".holder must be unique")
			} else {
				holders[name] = true
			}
			if !isSlug(h["module"]) {
				errs = append(errs, at+".module must be a lower-case slug")
			}
			if v, present := h["version"]; present && !isSemverValue(v) {
				errs = append(errs, at+".version must be a semver string")
			}
			if p, present := h["props"]; present {
				if _, ok := p.(map[string]any); !ok {
					errs = append(errs, at+".props must be an object")
				}
			}
		}
	}

	routeList, routesAreList := rec["routes"].([]any)
	if !routesAreList {
		errs = append(errs, "routes must be an array")
	} else {
		shapes := map[string]bool{}
		for i, item := range routeList {
			at := fmt.Sprintf("routes[%d]", i)
			r, ok := item.(map[string]any)
			if !ok {
				errs = append(errs, at+" must be an object")
				continue
			}
			for _, k := range sortedKeys(r) {
				if !contains(routeKeys, k) {
					errs = append(errs, at+"."+k+" is not allowed")
				}
			}
			if bad := pathError(r["path"]); bad != "" {
				errs = append(errs, at+".path "+bad)
			} else {
				shape := shapeOf(r["path"].(string))
				if shapes[shape] {
					errs = append(errs, at+".path must be unique")
				}
				shapes[shape] = true
			}
			if !isSlug(r["holder"]) {
				errs = append(errs, at+".holder must be a lower-case slug")
			} else if holdersAreList && !holders[r["holder"].(string)] {
				errs = append(errs, at+".holder must name one of holders")
			}
		}
	}
	return ValidationResult{OK: len(errs) == 0, Errors: errs}
}

// ParseRegistry decodes JSON into a registry record and validates it.
// An invalid record returns an *Error with code INVALID_RECORD.
func ParseRegistry(data []byte) (RegistryRecord, error) {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return RegistryRecord{}, &Error{Code: CodeInvalidRecord, Message: "Invalid registry: " + err.Error(), Err: err}
	}
	return registryFromValue(raw, "registry")
}

func registryFromValue(raw any, label string) (RegistryRecord, error) {
	if r := ValidateRegistry(raw); !r.OK {
		return RegistryRecord{}, newError(CodeInvalidRecord, fmt.Sprintf("Invalid registry for %q: %s", label, strings.Join(r.Errors, "; ")))
	}
	bytes, _ := json.Marshal(raw)
	var rec RegistryRecord
	if err := json.Unmarshal(bytes, &rec); err != nil {
		return RegistryRecord{}, &Error{Code: CodeInvalidRecord, Message: "Invalid registry: " + err.Error(), Err: err}
	}
	return rec, nil
}

// MatchRoute returns the holder of the first route that matches path, or nil.
// A query, a fragment and one trailing slash are ignored. * matches the rest of the path,
// which may be empty. Params are raw segments, not decoded.
func MatchRoute(registry RegistryRecord, path string) *RouteMatch {
	clean := path
	if i := strings.IndexAny(clean, "?#"); i >= 0 {
		clean = clean[:i]
	}
	if len(clean) > 1 && strings.HasSuffix(clean, "/") {
		clean = clean[:len(clean)-1]
	}
	if !strings.HasPrefix(clean, "/") {
		return nil
	}
	parts := segmentsOf(clean)
routes:
	for _, route := range registry.Routes {
		pattern := segmentsOf(route.Path)
		params := map[string]string{}
		for i, p := range pattern {
			if p == "*" {
				rest := ""
				if i < len(parts) {
					rest = strings.Join(parts[i:], "/")
				}
				params["*"] = rest
				return &RouteMatch{Holder: route.Holder, Params: params}
			}
			if i >= len(parts) || parts[i] == "" {
				continue routes
			}
			if strings.HasPrefix(p, ":") {
				params[p[1:]] = parts[i]
			} else if p != parts[i] {
				continue routes
			}
		}
		if len(parts) == len(pattern) {
			return &RouteMatch{Holder: route.Holder, Params: params}
		}
	}
	return nil
}

func copyStringPtr(p *string) *string {
	if p == nil {
		return nil
	}
	return Ptr(*p)
}

func fillHolder(h RegistryHolder, record *ModuleRecord, userID string, available map[string][]string) FilledHolder {
	inApp := func(v string) bool {
		if available == nil {
			return true
		}
		for _, x := range available[h.Module] {
			if x == v {
				return true
			}
		}
		return false
	}
	filled := func(version, channel *string, reason string) FilledHolder {
		props := h.Props
		if props == nil {
			props = map[string]any{}
		}
		return FilledHolder{Holder: h.Holder, Module: h.Module, Version: copyStringPtr(version), Channel: copyStringPtr(channel), Reason: reason, Props: props}
	}

	if h.Version != nil {
		if inApp(*h.Version) {
			return filled(h.Version, nil, "PINNED")
		}
		return filled(nil, nil, "NOT_IN_APP")
	}
	if record == nil {
		return filled(nil, nil, "NO_RECORD")
	}
	r := Resolve(*record, userID)
	if inApp(r.Version) {
		return filled(Ptr(r.Version), Ptr(r.Channel), r.Reason)
	}
	type fallback struct {
		channel string
		version *string
	}
	var fallbacks []fallback
	if r.Reason != "UNHEALTHY" {
		fallbacks = append(fallbacks, fallback{"current", Ptr(record.Current)})
	}
	fallbacks = append(fallbacks, fallback{"last", record.Last})
	for _, f := range fallbacks {
		if f.version != nil && *f.version != r.Version && inApp(*f.version) {
			return filled(f.version, Ptr(f.channel), "FALLBACK")
		}
	}
	return filled(nil, nil, "NOT_IN_APP")
}

// ResolveRegistry fills each holder with a module version for this user, one entry per holder
// in registry order. An empty userID means there is no user.
//
// Pass a nil available when modules download. Otherwise it lists the versions of each module
// inside the installed app, and a version that is not there falls back to current, then last.
func ResolveRegistry(registry RegistryRecord, modules []ModuleRecord, userID string, available map[string][]string) []FilledHolder {
	byName := make(map[string]*ModuleRecord, len(modules))
	for i := range modules {
		byName[modules[i].Module] = &modules[i]
	}
	out := make([]FilledHolder, 0, len(registry.Holders))
	for _, h := range registry.Holders {
		out = append(out, fillHolder(h, byName[h.Module], userID, available))
	}
	return out
}
