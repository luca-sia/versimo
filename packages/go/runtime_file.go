package versimo

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"
	"unicode/utf16"
)

// RuntimeFormat is the format number of a runtime file.
const RuntimeFormat = 1

// RuntimeModule is one module in a runtime file: a record without history.
type RuntimeModule struct {
	Module    string  `json:"module"`
	Last      *string `json:"last"`
	Current   string  `json:"current"`
	Next      *string `json:"next"`
	Rollout   int     `json:"rollout"`
	Healthy   bool    `json:"healthy"`
	UpdatedAt string  `json:"updatedAt"`
}

// RuntimeFile holds every module of one app.
type RuntimeFile struct {
	Schema    string          `json:"$schema,omitempty"`
	Format    int             `json:"format"`
	App       string          `json:"app"`
	Revision  int64           `json:"revision"`
	UpdatedAt string          `json:"updatedAt"`
	Modules   []RuntimeModule `json:"modules"`
	Signature *string         `json:"signature"`
}

var runtimeKeys = []string{"$schema", "format", "app", "revision", "updatedAt", "modules", "signature"}

const maxSafeInt = 1<<53 - 1

// ValidateRuntimeFile checks a runtime file. It never panics. Each error names the field.
// Pass a decoded JSON value (map[string]any) or a RuntimeFile.
func ValidateRuntimeFile(value any) ValidationResult {
	var file map[string]any
	switch v := value.(type) {
	case map[string]any:
		file = v
	case nil:
	default:
		raw, err := json.Marshal(v)
		if err == nil {
			_ = json.Unmarshal(raw, &file)
		}
	}
	if file == nil {
		return ValidationResult{false, []string{"file must be an object"}}
	}

	var errs []string
	for _, k := range sortedKeys(file) {
		if !contains(runtimeKeys, k) {
			errs = append(errs, k+" is not allowed")
		}
	}
	if s, present := file["$schema"]; present {
		if _, ok := s.(string); !ok {
			errs = append(errs, "$schema must be a string")
		}
	}
	if f, ok := file["format"].(float64); !ok || f != RuntimeFormat {
		errs = append(errs, fmt.Sprintf("format must be %d", RuntimeFormat))
	}
	if app, ok := file["app"].(string); !ok || len(utf16.Encode([]rune(app))) == 0 || len(utf16.Encode([]rune(app))) > 200 {
		errs = append(errs, "app must be a string of 1 to 200 characters")
	}
	if rev := file["revision"]; !isInt(rev) || rev.(float64) < 0 || rev.(float64) > maxSafeInt {
		errs = append(errs, "revision must be a whole number of 0 or more")
	}
	if !isDateTime(file["updatedAt"]) {
		errs = append(errs, "updatedAt must be an ISO 8601 date-time")
	}
	if sig := file["signature"]; sig != nil {
		if _, ok := sig.(string); !ok {
			errs = append(errs, "signature must be a string or null")
		}
	}
	modules, ok := file["modules"].([]any)
	if !ok {
		errs = append(errs, "modules must be an array")
		return ValidationResult{false, errs}
	}
	seen := map[string]bool{}
	for i, m := range modules {
		path := fmt.Sprintf("modules[%d]", i)
		rec, isMap := m.(map[string]any)
		if isMap {
			if _, present := rec["history"]; present {
				errs = append(errs, path+".history is not allowed")
			}
			if _, present := rec["$schema"]; present {
				errs = append(errs, path+".$schema is not allowed")
			}
			plain := make(map[string]any, len(rec))
			for k, v := range rec {
				if k != "history" && k != "$schema" {
					plain[k] = v
				}
			}
			m = plain
		}
		for _, e := range ValidateRecord(m).Errors {
			errs = append(errs, path+"."+e)
		}
		if name, isString := rec["module"].(string); isMap && isString {
			if seen[name] {
				errs = append(errs, path+".module must be unique")
			}
			seen[name] = true
		}
	}
	return ValidationResult{OK: len(errs) == 0, Errors: errs}
}

// ParseRuntimeFile decodes JSON into a runtime file and validates it.
// An invalid file returns an *Error with code INVALID_RECORD.
func ParseRuntimeFile(data []byte) (RuntimeFile, error) {
	var raw any
	if err := json.Unmarshal(data, &raw); err != nil {
		return RuntimeFile{}, &Error{Code: CodeInvalidRecord, Message: "Invalid runtime file: " + err.Error(), Err: err}
	}
	if r := ValidateRuntimeFile(raw); !r.OK {
		return RuntimeFile{}, newError(CodeInvalidRecord, "Invalid runtime file: "+r.Errors[0])
	}
	bytes, err := json.Marshal(raw)
	if err != nil {
		return RuntimeFile{}, &Error{Code: CodeInvalidRecord, Message: "Invalid runtime file: " + err.Error(), Err: err}
	}
	var file RuntimeFile
	if err := json.Unmarshal(bytes, &file); err != nil {
		return RuntimeFile{}, &Error{Code: CodeInvalidRecord, Message: "Invalid runtime file: " + err.Error(), Err: err}
	}
	return file, nil
}

// epochMillis reads a date-time as JavaScript's Date.parse does, with 0 for anything else.
func epochMillis(s string) int64 {
	idx := dateTimeRe.FindStringSubmatchIndex(s)
	if idx == nil {
		return 0
	}
	group := func(i int) string {
		if idx[2*i] < 0 {
			return ""
		}
		return s[idx[2*i]:idx[2*i+1]]
	}
	t := time.Date(atoi(group(1)), time.Month(atoi(group(2))), atoi(group(3)),
		atoi(group(4)), atoi(group(5)), atoi(group(6)), 0, time.UTC)
	ms := t.UnixMilli()
	if frac := group(7); frac != "" {
		ms += int64(atoi((frac[1:] + "00")[:3]))
	}
	if group(8) != "" {
		offset := int64(atoi(group(8))*60+atoi(group(9))) * 60_000
		if s[idx[16]-1] == '+' {
			ms -= offset
		} else {
			ms += offset
		}
	}
	return ms
}

// BuildRuntimeFile makes the runtime file for an app: modules sorted by name, revision the newest change.
func BuildRuntimeFile(app string, modules []RuntimeModule) RuntimeFile {
	sorted := append([]RuntimeModule{}, modules...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Module < sorted[j].Module })
	var newest int64
	for _, m := range sorted {
		if ms := epochMillis(m.UpdatedAt); ms > newest {
			newest = ms
		}
	}
	return RuntimeFile{
		Format:    RuntimeFormat,
		App:       app,
		Revision:  newest,
		UpdatedAt: time.UnixMilli(newest).UTC().Format("2006-01-02T15:04:05.000Z"),
		Modules:   sorted,
	}
}

// RuntimeModuleOf drops the history of a record.
func RuntimeModuleOf(r ModuleRecord) RuntimeModule {
	return RuntimeModule{Module: r.Module, Last: r.Last, Current: r.Current, Next: r.Next,
		Rollout: r.Rollout, Healthy: r.Healthy, UpdatedAt: r.UpdatedAt}
}
