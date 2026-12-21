package versimo

import (
	"strconv"
	"strings"
)

// StorePlatform is the app store a native release ships through.
type StorePlatform string

const (
	PlatformIOS     StorePlatform = "ios"
	PlatformAndroid StorePlatform = "android"
)

// ReleaseModule is one module and the version inside the store build.
type ReleaseModule struct {
	Module  string `json:"module"`
	Version string `json:"version"`
}

// ReleaseInput is the native release to plan.
type ReleaseInput struct {
	Release     string          `json:"release"`
	Platform    StorePlatform   `json:"platform"`
	Modules     []ReleaseModule `json:"modules"`
	Records     []ModuleRecord  `json:"records"`
	StoreSteps  []int           `json:"storeSteps,omitempty"`
	SwitchAfter *int            `json:"switchAfter,omitempty"`
	SwitchSteps []int           `json:"switchSteps,omitempty"`
}

// ReleaseWarning is a risk the release plan shows for a module.
type ReleaseWarning string

const (
	WarningLastNotInAppAlready      ReleaseWarning = "LAST_NOT_IN_APP_ALREADY"
	WarningLastNotInApp             ReleaseWarning = "LAST_NOT_IN_APP"
	WarningLastNotInAppDuringSwitch ReleaseWarning = "LAST_NOT_IN_APP_DURING_SWITCH"
	WarningNextNotInApp             ReleaseWarning = "NEXT_NOT_IN_APP"
)

// ReleaseAfter is the module state once the dry run switches on the release.
type ReleaseAfter struct {
	Last    *string `json:"last"`
	Current string  `json:"current"`
	Next    *string `json:"next"`
	Rollout int     `json:"rollout"`
}

// ReleaseRollback is where a rollback sends users after the switch.
type ReleaseRollback struct {
	To    string `json:"to"`
	InApp bool   `json:"inApp"`
}

// ReleaseModulePlan is the dry run of one module in the release.
type ReleaseModulePlan struct {
	Module   string           `json:"module"`
	From     string           `json:"from"`
	To       string           `json:"to"`
	Changed  bool             `json:"changed"`
	Ship     []string         `json:"ship"`
	KeepLast *string          `json:"keepLast"`
	DropLast *string          `json:"dropLast"`
	After    ReleaseAfter     `json:"after"`
	Rollback *ReleaseRollback `json:"rollback"`
	Warnings []ReleaseWarning `json:"warnings"`
}

// ReleaseStep is one phased store step, numbered from 1.
type ReleaseStep struct {
	Step    int `json:"step"`
	Percent int `json:"percent"`
}

// ReleaseStore is the phased store rollout.
type ReleaseStore struct {
	Steps []ReleaseStep `json:"steps"`
}

// ReleaseSwitchAfter is the share of the store release needed before Versimo switches on.
type ReleaseSwitchAfter struct {
	Store int `json:"store"`
}

// ReleaseSwitchOn is the Versimo rollout once the store guard is met.
type ReleaseSwitchOn struct {
	After ReleaseSwitchAfter `json:"after"`
	Steps []int              `json:"steps"`
}

// ReleasePlan is the dry run of a native release. The input records are not changed.
type ReleasePlan struct {
	Release    string              `json:"release"`
	Platform   StorePlatform       `json:"platform"`
	OverTheAir bool                `json:"overTheAir"`
	Store      ReleaseStore        `json:"store"`
	SwitchOn   ReleaseSwitchOn     `json:"switchOn"`
	Modules    []ReleaseModulePlan `json:"modules"`
	Records    []ModuleRecord      `json:"records"`
}

func releaseSteps(name string, value []int, minimum int) ([]int, error) {
	if len(value) == 0 {
		return nil, newError(CodeInvalidInput, name+" must be rising whole numbers from "+strconv.Itoa(minimum)+" to 100")
	}
	for i, n := range value {
		if n < minimum || n > 100 || (i > 0 && n <= value[i-1]) {
			return nil, newError(CodeInvalidInput, name+" must be rising whole numbers from "+strconv.Itoa(minimum)+" to 100")
		}
	}
	if value[len(value)-1] != 100 {
		return nil, newError(CodeInvalidInput, name+" must end at 100")
	}
	return append([]int(nil), value...), nil
}

func defaultStoreSteps(platform StorePlatform) []int {
	if platform == PlatformIOS {
		return []int{1, 2, 5, 10, 20, 50, 100}
	}
	return []int{1, 5, 20, 50, 100}
}

// PlanRelease dry runs a native release: the phased store release, then the switch on by Versimo.
func PlanRelease(input ReleaseInput, o TransitionOptions) (ReleasePlan, error) {
	if strings.TrimSpace(input.Release) == "" {
		return ReleasePlan{}, newError(CodeInvalidInput, "release must be the app version")
	}
	if input.Platform != PlatformIOS && input.Platform != PlatformAndroid {
		return ReleasePlan{}, newError(CodeInvalidInput, "platform must be ios or android")
	}
	if len(input.Modules) == 0 {
		return ReleasePlan{}, newError(CodeInvalidInput, "modules must name at least one module")
	}
	seenRecords := map[string]bool{}
	for i, record := range input.Records {
		if checked := ValidateRecord(record); !checked.OK {
			return ReleasePlan{}, newError(CodeInvalidRecord, "records["+strconv.Itoa(i)+"]: "+strings.Join(checked.Errors, "; "))
		}
		if seenRecords[record.Module] {
			return ReleasePlan{}, newError(CodeInvalidInput, "records name "+record.Module+" twice")
		}
		seenRecords[record.Module] = true
	}
	storeSteps := input.StoreSteps
	if storeSteps == nil {
		storeSteps = defaultStoreSteps(input.Platform)
	}
	storeSteps, err := releaseSteps("storeSteps", storeSteps, 1)
	if err != nil {
		return ReleasePlan{}, err
	}
	switchSteps := input.SwitchSteps
	if switchSteps == nil {
		switchSteps = []int{10, 50, 100}
	}
	switchSteps, err = releaseSteps("switchSteps", switchSteps, 1)
	if err != nil {
		return ReleasePlan{}, err
	}
	switchAfter := 100
	if input.SwitchAfter != nil {
		switchAfter = *input.SwitchAfter
	}
	if switchAfter < 1 || switchAfter > 100 {
		return ReleasePlan{}, newError(CodeInvalidInput, "switchAfter must be a whole number from 1 to 100")
	}

	seenNamed := map[string]bool{}
	byModule := make(map[string]ModuleRecord, len(input.Records))
	index := make(map[string]int, len(input.Records))
	for i, record := range input.Records {
		byModule[record.Module] = record
		index[record.Module] = i
	}
	records := append([]ModuleRecord(nil), input.Records...)
	modules := make([]ReleaseModulePlan, 0, len(input.Modules))

	for _, named := range input.Modules {
		module, version := named.Module, named.Version
		if seenNamed[module] {
			return ReleasePlan{}, newError(CodeInvalidInput, module+" is named twice")
		}
		seenNamed[module] = true
		record, ok := byModule[module]
		if !ok {
			return ReleasePlan{}, newError(CodeNotFound, "No record for module "+module)
		}
		if !IsSemver(version) {
			return ReleasePlan{}, newError(CodeInvalidInput, "Invalid semver for "+module+": "+version)
		}
		changed := version != record.Current
		if changed && mustCompare(version, record.Current) < 0 {
			return ReleasePlan{}, newError(CodeInvalidInput, module+" "+version+" must be greater than current "+record.Current)
		}
		after := record
		if changed {
			after, err = DraftNext(after, version, DraftOptions{TransitionOptions: o})
			if err != nil {
				return ReleasePlan{}, err
			}
			for _, n := range switchSteps {
				after, err = SetRollout(after, n, o)
				if err != nil {
					return ReleasePlan{}, err
				}
			}
			after, err = Promote(after, o)
			if err != nil {
				return ReleasePlan{}, err
			}
			records[index[module]] = after
		}

		ship := []string{record.Current}
		var keepLast *string
		var dropLast *string
		if changed {
			ship = []string{version, record.Current}
			keepLast = Ptr(record.Current)
		} else {
			dropLast = record.Last
		}
		warnings := []ReleaseWarning{}
		if record.Last != nil {
			switch {
			case !record.Healthy:
				warnings = append(warnings, WarningLastNotInAppAlready)
			case changed:
				warnings = append(warnings, WarningLastNotInAppDuringSwitch)
			default:
				warnings = append(warnings, WarningLastNotInApp)
			}
		}
		if !changed && record.Next != nil {
			warnings = append(warnings, WarningNextNotInApp)
		}
		var rollback *ReleaseRollback
		if after.Last != nil {
			rollback = &ReleaseRollback{To: *after.Last, InApp: changed}
		}
		modules = append(modules, ReleaseModulePlan{
			Module:   module,
			From:     record.Current,
			To:       version,
			Changed:  changed,
			Ship:     ship,
			KeepLast: keepLast,
			DropLast: dropLast,
			After: ReleaseAfter{
				Last:    after.Last,
				Current: after.Current,
				Next:    after.Next,
				Rollout: after.Rollout,
			},
			Rollback: rollback,
			Warnings: warnings,
		})
	}

	steps := make([]ReleaseStep, len(storeSteps))
	for i, percent := range storeSteps {
		steps[i] = ReleaseStep{Step: i + 1, Percent: percent}
	}
	return ReleasePlan{
		Release:    input.Release,
		Platform:   input.Platform,
		OverTheAir: false,
		Store:      ReleaseStore{Steps: steps},
		SwitchOn:   ReleaseSwitchOn{After: ReleaseSwitchAfter{Store: switchAfter}, Steps: switchSteps},
		Modules:    modules,
		Records:    records,
	}, nil
}
