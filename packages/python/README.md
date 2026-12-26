# Versimo for Python

Resolve the last, current and next version of a module for each user. Standard library only. Python 3.10 and later.

Versimo is a release model with no staging. See the [main README](https://github.com/luca-sia/versimo/blob/main/README.md) for the idea.

## Install

```sh
pip install versimo
```

## Quick start

```python
from versimo import Client

versimo = Client("https://config.example.com/versimo")  # fetches /versimo/billing.json

version = versimo.version("billing", "user-42")
# "2.4.0" for most users, "2.5.0" for the share of users on next
```

A source can also be a function that takes the module slug and returns a record dict, or `None`:

```python
versimo = Client(lambda module: db.find_record(module), ttl_ms=15_000)
```

Records are plain dicts with the keys of the [record format](https://github.com/luca-sia/versimo/blob/main/docs/record-format.md). They are validated when fetched and cached for `ttl_ms` (30 seconds by default). If the source fails after the cache expires, the stale record is served.

## One runtime file per app

`create_runtime` loads every module of an app from one file, `/api/runtime/<key>.json`. It keeps the file in memory and checks for a new one every 30 seconds with `If-None-Match`, so most checks get a 304.

```python
import json
from versimo import create_runtime

runtime = create_runtime(key="vrk_...", defaults=json.load(open("versimo.defaults.json")))
runtime.version("billing", "user-42")
```

It reads in this order: memory, the saved copy on disk, the network, then the bundled defaults. The saved copy is written to a temporary file and renamed into place, in `~/.cache/versimo` (or `$XDG_CACHE_HOME/versimo`) as `rtc-<name>.json`, readable only by you, unless you pass `storage=FileStorage(path)`. Evaluations never raise. When nothing is known the answer is `None`.

Refreshes run on a background thread. Pass `background=False` to fetch inline, or call `refresh(force=True)` and `settle()` yourself. `refresh_ms` and `jitter_ms` set the interval. `versimo defaults` in the TypeScript CLI writes a defaults file.

## Working with records

```python
from versimo import draft_next, set_rollout, promote, resolve

record = versimo.record("billing")
record = draft_next(record, "2.6.0", by="alex")
record = set_rollout(record, 10, by="alex")
record = promote(record, by="alex")

resolve(record, "user-42")  # Resolution(version=..., channel=..., reason=..., bucket=...)
```

These functions never change the dict you pass in. They return a new one with a history entry. Saving it is your job. Pass `now=` (a `datetime`, an ISO string or milliseconds) to fix the time in tests. `plan_release` dry runs a native release and returns the store steps, the switch on, and each module's rollback and warnings. See [docs/release-flow.md](https://github.com/luca-sia/versimo/blob/main/docs/release-flow.md).

## API

| Name | Purpose |
| --- | --- |
| `bucket_for(module, user_id)` | The user's bucket, 0 to 99 |
| `resolve(record, user_id=None)` | A `Resolution` with version, channel, reason and bucket |
| `resolve_version(record, user_id=None)` | The version string |
| `draft_next`, `promote`, `rollback`, `set_rollout` | Pure record changes |
| `plan_release(input, now=None, by=None, reason=None)` | Dry run of a native store release |
| `validate_record(value)` | `ValidationResult(ok, errors)`, never raises |
| `compare_semver`, `is_semver`, `parse_semver` | Semver helpers |
| `evaluate_health`, `check_health` | Health checks and automatic rollback |
| `Client(source, ttl_ms=30000, now=None, fetch=None, timeout=10.0, rollout=None)` | `record`, `resolve`, `version`, `clear` |
| `create_runtime(source=None, key=None, base=..., storage=None, name=None, defaults=None, refresh_ms=30000, jitter_ms=None, now=None, random=None, rollout=None, background=True, timeout=5.0)` | `ready`, `record`, `resolve`, `version`, `refresh`, `settle`, `state` |
| `validate_runtime_file(value)`, `build_runtime_file(app, records)` | Runtime file helpers |
| `validate_registry(value)`, `match_route(registry, path)`, `resolve_registry(registry, modules, user_id=None, available=None)` | Module registry and router, see [docs/registry.md](https://github.com/luca-sia/versimo/blob/main/docs/registry.md) |
| `VersimoError` | Has a `code`: `INVALID_INPUT`, `INVALID_RECORD`, `NOT_FOUND` or `SOURCE_ERROR` |

The client is thread safe and blocking. Concurrent calls for one module share a single load.

The PostHog rollout adapter lives in `versimo.posthog`. The core imports nothing from it.

## Tests

```sh
cd packages/python
PYTHONPATH=src python3 -m unittest discover -s tests
```

The tests read the shared vectors in [spec/vectors.json](https://github.com/luca-sia/versimo/blob/main/spec/vectors.json).
