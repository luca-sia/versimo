# Versimo app map

Open `map.html` in a browser. `map.json` is its source. Built with Archify 3.5.0 (architecture, showcase quality).

- Source commit: `8e5b43fb77b5d8e3ad9cd65266a27ba920e445c2` (main), drawn 30 December 2026
- Ticket: LV-5247
- Scope: this repository, the module library, its language ports, the app API at versimo.dev and the over the air path

Other maps, linked and not repeated here:

- Platform map: `luca-sia/lucaversia` `.archify/app-map/`
- Connection map: `luca-sia/lucaversia` `.archify/app-map/connections/`
- Umbrella map: `luca-sia/lucasia` `.archify/app-map/`

## What is drawn

| Box | What it is | Where to read |
| --- | --- | --- |
| TS library | The `versimo` npm package: resolves a module version, reads the runtime file | `src/client.ts`, `src/runtime.ts` |
| Language ports | Go, Python, Kotlin and Swift. The Go registry maps holders to modules and routes to holders | `packages/`, `packages/go/registry.go`, `docs/registry.md` |
| Shared vectors | Test data that the TypeScript library and the ports must agree on | `spec/vectors.json` |
| Phone apps | React Native apps that fetch JavaScript bundles with the expo-updates protocol | `api/src/updates.ts` |
| CLI and MCP | Change modules in a project with its deploy key | `src/cli.ts`, `src/mcp-server.ts`, `src/deploy.ts` |
| versimo.dev site | The site Worker. It lives in its own repository and calls `/api` | `api/README.md` |
| versimo-api | Cloudflare Worker: projects, modules, history, public records, deploy routes, updates, GitHub app | `api/src/worker.ts`, `api/src/app.ts` |
| Edge cache | Cached public records, cleared through the Cloudflare purge API | `api/src/records-edge.ts` |
| Lucasia ID | Sign in, back channel sign out, account data | `api/src/oidc.ts`, `api/src/app.ts` |
| Postgres | Projects, modules, history, sealed keys, reached through Hyperdrive | `api/migrations/`, `api/src/pg-store.ts` |
| R2 bundles | Update bundles and assets | `api/wrangler.jsonc`, `api/src/updates.ts` |
| AI providers | PR reviews and patch drafts: Anthropic with the project's key, or free credits | `api/src/ai.ts`, `api/src/free-ai.ts` |
| PostHog, Slack | Flag shares, product events and release alerts | `api/src/posthog.ts`, `api/src/slack.ts` |
| GitHub app | Webhook: modules from `module/vX.Y.Z` tags, pull request reviews | `api/src/github.ts`, `api/src/app.ts` |
| History archive | Script on an always on device that moves old history rows out of Postgres | `api/scripts/archive-device.ts`, `api/src/archive-worker.ts` |
| Deploy API job | After CI on main: migrations, then next, then promote, released through Versimo itself | `.github/workflows/deploy-api.yml`, `api/scripts/release.ts` |
| Lucaversia | Receives issue chat reports | `api/src/issue-forward.ts` |

## Gaps

- The source says what the code does, not what is live. Whether automatic deploy is on, which optional settings the Worker holds and where the archive script runs were not checked.
- The update bundle bucket has no backup copy yet (`api/BACKUP.md`, "What is held").
- The restore steps have not been run for Versimo (`api/BACKUP.md`).
- Optional sealing of customer keys with an external key service is in the configuration as a comment only, so it is not drawn.
- npm publishing (`.github/workflows/release.yml`), the other workflows and the example apps of the ports are not drawn.
- The inside of the site Worker is not drawn: it has its own repository.

## Rebuild

From the repository root, with Archify 3.5.0 installed and `ARCHIFY_CHROME` set to a Chromium binary on Linux:

```sh
node <archify>/bin/archify.mjs finalize architecture .archify/app-map/map.json .archify/app-map/map.html \
  --repo-root "$PWD" --quality showcase --out-dir "$(mktemp -d)" --json
```

To refresh: update `meta.repository.revision`, the subtitle and the line numbers in `map.json`, run the command, then update the commit and date here.
