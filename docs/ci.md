# Change-scoped CI

Test only what changed and every module that uses it. Run everything nightly.

## The map

Put `versimo.ci.json` at the root of the repo. Name each module, the paths it owns and the modules it uses:

```json
{
  "modules": {
    "shared": { "paths": ["packages/shared/"] },
    "web": { "paths": ["apps/web/"], "uses": ["shared"] },
    "api": { "paths": ["apps/api/"], "uses": ["shared"] }
  },
  "ignore": ["docs/", "*.md"]
}
```

Paths are kept simple, so the rule reads the same everywhere:

- `dir/` matches every file under that folder
- `*.md` matches that file ending in any folder
- anything else matches that exact path

## The rule

1. A changed file marks the module that owns it.
2. Every module that uses a marked module is marked too, all the way up.
3. A changed file that no module owns and no ignore pattern covers marks every module. An unknown change never skips a test, and that includes a change to the map itself or to the workflow.

## In CI

`versimo affected` reads changed files on stdin and prints `<module>=true|false`, ready for `$GITHUB_OUTPUT`. `--all` turns every module on.

```yaml
- id: affected
  run: |
    set -o pipefail
    git diff --name-only --no-renames "$BASE"...HEAD | npx versimo affected >> "$GITHUB_OUTPUT"
```

`--no-renames` lists both sides of a moved file, so moving a file out of a module still tests that module. `pipefail` makes a failed diff fail the step instead of turning every module off.

Then gate each job on `needs.changes.outputs.<module> == 'true'`. Run the full set on a nightly `schedule` with `--all`.

A skipped job counts as passed for a required check. A matrix job should skip its steps instead of the whole job, so its check names stay the same. This repo's own [CI workflow](../.github/workflows/ci.yml) does both.

In code, `affectedModules(map, files)` returns the same answer.
