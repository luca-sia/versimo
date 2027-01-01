# Versimo

A release model with no staging.

Every module of your product (billing, sign-in, search) has three versions: **last**, **current** and **next**. Next is user acceptance testing on live, behind a flag that reaches a percentage of your users. When next is good, you promote it. Next becomes current and current becomes last. If current fails its health checks, users go back to last on their own, and the fix ships as a semver patch.

Versimo is the small, dependency-free library that answers one question: which version of this module should this user get?

- Ports for TypeScript, Python, Go, Kotlin and Swift, all with zero runtime dependencies
- Node 20 and later, modern browsers and React Native
- Deterministic bucketing, so a user stays on the same version as the rollout grows
- Pure functions for promote, rollback, rollout and draft
- Health checks (error rate, latency, a custom URL) with automatic rollback, alerts and PostHog error tracking
- A hand-written record validator and a JSON Schema
- An OpenFeature compatible provider, with no OpenFeature import
- Hosted records: apps read their modules from versimo.dev with a read key, and CI changes them with a deploy key and the `versimo` command
- Change-scoped CI: `versimo affected` says which modules a change touches and which modules use them
- A map of your pages: `versimo scan-pages` and `versimo send-pages` show on versimo.dev which modules are on which page, see [docs/pages.md](docs/pages.md)
- A status badge per module for your README

Site: [versimo.dev](https://versimo.dev)

## Languages

Every port gives the same answer for the same record and user. They are checked against the same [test vectors](spec/vectors.json).

| Language | Package | Install | Docs |
| --- | --- | --- | --- |
| TypeScript and JavaScript, including React Native | Versimo for TypeScript | `npm install versimo` | This page |
| Python 3.10 and later | Versimo for Python | `pip install versimo` | [packages/python](packages/python/README.md) |
| Go 1.22 and later | Versimo for Go | `go get github.com/luca-sia/versimo/packages/go` | [packages/go](packages/go/README.md) |
| Kotlin and Android | Versimo for Kotlin | `dev.versimo:versimo` from GitHub Packages, which needs a GitHub token. Not on Maven Central or JitPack yet | [packages/kotlin](packages/kotlin/README.md) |
| Swift and iOS | Versimo for Swift | SwiftPM URL `https://github.com/luca-sia/versimo` | [packages/swift](packages/swift/README.md) |

Writing another port? See [docs/porting.md](docs/porting.md).

## Install

The rest of this page uses TypeScript.

```sh
npm install versimo
```

It needs Node 20 or later. Each release is published from GitHub Actions with npm provenance.

## Quick start

```ts
import { createClient } from 'versimo';

const versimo = createClient({
  source: 'https://config.example.com/versimo', // fetches /versimo/billing.json
  ttlMs: 30_000,
});

const version = await versimo.version('billing', { userId: 'user-42' });
// "2.4.0" for most users, "2.5.0" for the share of users on next
```

Load the version your code asks for. How you do that is up to you. It might be a dynamic import, a feature branch of a service, or a route to another deployment.

You can also work with a record directly:

```ts
import { resolveVersion, draftNext, setRollout, promote } from 'versimo';

let record = await versimo.record('billing');
record = draftNext(record, '2.6.0', { by: 'alex' });
record = setRollout(record, 10, { by: 'alex' });
record = promote(record, { by: 'alex' });
```

These functions never change the record you pass in. They return a new one with a history entry. Saving it is your job.

### Hosted on versimo.dev

Create a project on [versimo.dev](https://versimo.dev/app/) and your apps read their records with the project's read key:

```ts
const versimo = createClient({ source: `https://versimo.dev/api/records/${VERSIMO_READ_KEY}` });
```

CI changes them with the deploy key:

```sh
export VERSIMO_DEPLOY_KEY=...
npx versimo draft billing 2.6.0
npx versimo rollout billing 10
npx versimo promote billing
```

If a promoted release goes wrong, roll it back to the last good version with the same key:

```sh
npx versimo rollback billing
```

A change can carry `--reason`, `--ticket` and `--environment`. When the API says a project requires them, the command refuses a change without them.

AI assistants get the same commands through the MCP server, with the same key and the same rules. Every change shows in the history as made with the deploy key, by the CLI or by the assistant, for example `MCP: Claude-CLI-ab12cd`:

```json
{ "mcpServers": { "versimo": { "command": "npx", "args": ["-y", "-p", "versimo", "versimo-mcp"], "env": { "VERSIMO_DEPLOY_KEY": "..." } } } }
```

`npx versimo history` shows the same history from the command line.

And CI can test only what changed, on a checkout with the base branch history fetched:

```sh
set -o pipefail
git diff --name-only --no-renames origin/main...HEAD | npx versimo affected
```

[docs/ci.md](docs/ci.md) explains both flags and how to gate jobs on the result.

The read key also serves a badge for each module: `https://versimo.dev/api/records/<read key>/billing.svg`.

## The record

```json
{
  "module": "billing",
  "last": "2.3.1",
  "current": "2.4.0",
  "next": "2.5.0",
  "rollout": 10,
  "healthy": true,
  "updatedAt": "2026-03-12T09:30:00Z"
}
```

The full format is in [docs/record-format.md](docs/record-format.md). The JSON Schema is at [schema/module-record.schema.json](schema/module-record.schema.json).

## Docs

- [Concepts](docs/concepts.md): the model in plain words
- [Usage](docs/usage.md): server, browser, React, React Native, OpenFeature and PostHog
- [Health checks](docs/health.md): automatic rollback, alerts and PostHog
- [Porting](docs/porting.md): the algorithm and the test vectors, for new languages
- [Record format](docs/record-format.md)
- [API reference](docs/api.md)
- [Change-scoped CI](docs/ci.md): test only what changed and what uses it, everything nightly
- [GitHub app](docs/github-app.md): connect a repo, modules from tags, pull requests with auto merge
- [Module registry and router](docs/registry.md): map routes and app holders to modules
- [Native release flow](docs/release-flow.md): phased store steps, Versimo switch on and dry run plans
- [Android Play Feature Delivery](docs/android-feature-delivery.md): install large optional modules on demand
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## Licence

MIT. Copyright 2026 Lucasia Ltd.

---

Thinks with Lucasia.ai
