# Versimo for Go

Resolve the last, current and next version of a module for each user. Standard library only. Go 1.22 and later.

Versimo is a release model with no staging. See the [main README](../../README.md) for the idea.

## Install

```sh
go get github.com/luca-sia/versimo/packages/go
```

## Quick start

```go
import (
	"context"

	versimo "github.com/luca-sia/versimo/packages/go"
)

client, _ := versimo.NewClient(versimo.ClientOptions{
	URL: "https://config.example.com/versimo", // fetches /versimo/billing.json
})

version, err := client.Version(context.Background(), "billing", "user-42")
// "2.4.0" for most users, "2.5.0" for the share of users on next
```

Use `Source` instead of `URL` to load records from your own store. Return `nil, nil` when a module does not exist.

```go
client, _ := versimo.NewClient(versimo.ClientOptions{
	Source: func(ctx context.Context, module string) (*versimo.ModuleRecord, error) {
		return store.Find(ctx, module)
	},
	TTL: 15 * time.Second,
})
```

Records are validated when fetched and cached for `TTL` (30 seconds by default). If the source fails after the cache expires, the stale record is served. Read the error code with `errors.As`:

```go
var ve *versimo.Error
if errors.As(err, &ve) && ve.Code == versimo.CodeNotFound { ... }
```

## One runtime file per app

`NewRuntime` loads every module of an app from one file, `/api/runtime/<key>.json`. It keeps the file in memory and checks for a new one every 30 seconds with `If-None-Match`, so most checks get a 304.

```go
defaults, _ := os.ReadFile("versimo.defaults.json")
rt := versimo.NewRuntime(versimo.RuntimeOptions{Key: "vrk_...", Defaults: defaults})
version, ok := rt.Version(ctx, "billing", "user-42")
```

It reads in this order: memory, the saved copy on disk, the network, then the bundled defaults. The saved copy is written to a temporary file and renamed into place, in `~/.cache/versimo` (or `$XDG_CACHE_HOME/versimo`) as `rtc-<name>.json`, readable only by you. Evaluations never fail or log. When nothing is known `ok` is false.

Refreshes run in a goroutine. Set `Inline` to fetch on the calling goroutine, or call `Refresh(ctx, true)` yourself. `Refresh` and `Jitter` set the interval. `versimo defaults` in the TypeScript CLI writes a defaults file.

The core imports no vendor SDK. To take the rollout share from PostHog flags, use the `posthog` package:

```go
import "github.com/luca-sia/versimo/packages/go/posthog"

rollout, _ := posthog.NewRollout(posthog.Options{APIKey: "phc_..."})
rt := versimo.NewRuntime(versimo.RuntimeOptions{Key: "vrk_...", Rollout: rollout})
```

## Working with records

```go
rec, _ := client.Record(ctx, "billing")
rec, _ = versimo.DraftNext(rec, "2.6.0", versimo.DraftOptions{TransitionOptions: versimo.TransitionOptions{By: "alex"}})
rec, _ = versimo.SetRollout(rec, 10, versimo.TransitionOptions{By: "alex"})
rec, _ = versimo.Promote(rec, versimo.TransitionOptions{By: "alex"})

res := versimo.Resolve(rec, "user-42") // Version, Channel, Reason, Bucket
```

These functions return a new record and never change the one you pass in. Saving it is your job. Set `Now` in `TransitionOptions` to fix the time in tests. `ValidateRecord` takes decoded JSON or a `ModuleRecord`, and `ParseRecord` decodes and validates bytes.

`PlanRelease(input, options)` dry runs a native release and returns a `ReleasePlan` with the store steps, the switch on, and each module's rollback and warnings. See [docs/release-flow.md](../../docs/release-flow.md).

## Module registry and router

```go
reg, _ := versimo.ParseRegistry(data)
match := versimo.MatchRoute(reg, "/orders/42?tab=items") // Holder "order", Params {"id": "42"}
filled := versimo.ResolveRegistry(reg, modules, "user-42", nil)
```

`ResolveRegistry` returns one `FilledHolder` per holder. Pass `available`, the versions of each module inside the installed app, when the app cannot download modules. `ValidateRegistry` takes decoded JSON or a `RegistryRecord`. See [docs/registry.md](../../docs/registry.md).

## Tests

```sh
cd packages/go
go test ./...
```

The tests read the shared vectors in [spec/vectors.json](../../spec/vectors.json).
