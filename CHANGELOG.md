# Changelog

All notable changes are listed here. This project follows [semver](https://semver.org).

## Unreleased

- Map of pages for the visual canvas. `versimo scan-pages` lists the site's pages and the modules on each from the files of the repo, and `versimo send-pages` sends the map with the deploy key. `PUT /api/deploy/pages` keeps it, and only the project's owner can read it. See [docs/pages.md](docs/pages.md)
- Pictures of modules for the visual board. A release job sends one PNG, JPEG or WebP of up to 512 KB for a version with `PUT /api/deploy/pictures/:module/:version`, and only the project's owner can see it. Pictures of versions that are no longer last, current or next go away. See [api/README.md](api/README.md#pictures-of-modules)
- Setup check: `GET /api/projects/:id/setup-check` says in plain words what one project's own settings show is wrong or missing, and what to do. It only reads, asks no outside service and uses no AI. Off unless the Worker var `SETUP_CHECK` is `on`. See [api/README.md](api/README.md#setup-check)
- Help articles and answers without AI. `GET /api/help` lists the articles and `POST /api/help/ask` finds the one that fits a question, signed out too. Both are off unless the Worker var `HELP` is `on`. See [api/README.md](api/README.md#help)
- Support tickets. A signed in person can write a ticket, see its state and close it at `/api/support/tickets`, and tickets are part of the account export and erase. Off unless the Worker var `SUPPORT_TICKETS` is `on`. Needs migration 0022. Staff named in `SUPPORT_STAFF` answer the tickets that need a person at `/api/support/inbox`, with a suggested answer for each topic, and the Versimo team is told of each such ticket without the customer's words or details. Needs migration 0023. See [api/README.md](api/README.md#support-tickets)
- `GET /api/projects/:id/ai` shows the new credit costs: 2, 30 and 60 for a review on Fast, Balanced and Best, and `fixCredits` of twice that for a fix. Nothing is charged from them yet. Free calls still take one credit each and an own key none.
- AI reviews remember what a team taught them. Answers to Versimo's review comments on GitHub, from people who can push, can become short lessons that later reviews read, once the project's owner turns that on. Each waits for the project owner's yes, no, auto or amend at `/api/projects/:id/memory`, and belongs to one repository. Needs migration 0021 and the app's `pull_request_review_comment` event. See [api/README.md](api/README.md#the-memory-of-ai-reviews)
- AI reviews put each point that names a changed line in its own comment on that line, up to 20 on a pull request, or 5 on free credits. The other points stay in the review itself, and so does a point on a line or quoted code that an earlier review commented on. See [api/README.md](api/README.md#ai-review-on-your-own-key)
- Free AI reviews run on gpt-oss-120b with a prompt that asks for proof, and with little thinking so a change of ordinary size ends in time. On a long change they give points to check in one comment, with no verdict, and say that a person should read it too. See [api/README.md](api/README.md#free-ai-credits)
- Versimo's AI review is now called a release check, in its GitHub comments, API messages and docs. Routes, fields and settings keep their names.

## 0.6.1

- AI review instructions: `GET`, `PUT` and `DELETE /api/projects/:id/ai-instructions` keep up to 4,000 characters of the team's own text per project, and every AI review sends them first, before the repository guide. They are background for the reviewer, not orders. Needs migration 0020. See [api/README.md](api/README.md#ai-review-instructions)
- The optional repository guide has one four second limit for getting the installation token and reading the files. A slow token no longer holds up a review. See [api/README.md](api/README.md#the-repository-guide)
- AI reviews know the repository. They read `.versimo/review.md`, `.versimo/memory.md` and the first of `AGENTS.md`, `AGENT.md` and `CLAUDE.md` from the default branch when they exist, and the comment names the files that were read. The size is capped, and lower on free credits. See [api/README.md](api/README.md#the-repository-guide)
- Port parity fixes. TypeScript `compareSemver` now keeps precision on large numeric identifiers. All four ports reject positive fractional seconds at `24:00:00`. Python and Kotlin replace lone UTF-16 surrogates when bucketing. Python, Go and Kotlin accept whole floats (and Kotlin `Int`) in runtime files. Python also counts runtime `app` length in UTF-16 code units and clamps pre-1970 and year `0000` revisions to `0`. Shared test vectors in `spec/vectors.json` cover these cases and extra rollout edges.
- AI review checks push access with GitHub for every pull request author, rather than trusting `author_association`. Members whose membership of the GitHub organisation is private are still reviewed, and members or collaborators with read access only are skipped. See [api/README.md](api/README.md)
- Sign-in and GitHub connect tokens carry the step they were made for and are accepted only there. Tokens with missing or malformed fields are refused. A session is refused when its account is erased. Someone part way through signing in or connecting GitHub during the release is asked to start again. See [api/README.md](api/README.md#sign-in-and-sessions)
- Connect GitHub works when the app is already installed: `GET /api/projects/:id/github/connect` finds the person's installations, asks which one when there are several, and starts an install when there is none. A failed call to GitHub now goes back to the app with `github=failed`. See [docs/github-app.md](docs/github-app.md#connecting-a-repo-in-the-app)
- Tighter input and upstream error answers in the app API. Rollout requires a number, draft version requires a string, and JSON bodies with NUL characters or lone surrogates answer 400. Sign-in return paths refuse control characters, and GitHub webhooks handle null bodies and bad installation ids without a 500. Update assets answer 404 or 503 instead of 304 when missing or unset, and manual patch drafts answer with a reason, 400 or 502 on missing tags, revoked keys, existing draft branches and upstream outages. An existing draft branch answers 400 and names the branch.
- An existing draft branch answer now says to close the old pull request if needed and delete its branch before retrying. Closing a pull request keeps its branch, so retrying still failed. See [api/README.md](api/README.md#ai-patch-drafts-after-a-rollback)
- Fixed API concurrency races. Project creation checks the plan limit in the same step as the insert. Update asset uploads and bundle publishes only create a file that is not there yet, and uploads that arrive at the same moment can never pass a project's storage limit. Deleting a project or an account stops its keys first, then removes the update files, then the rows, so a delete that fails part way can be asked for again.
- `npm run ai-compare` runs review prompts and models on the same broken and clean changes, and counts the bugs found and the false alarms. It showed that asking the free model to go through every function raised a false alarm on clean code nine times out of nine, against five out of nine with the earlier prompt, and found no more bugs. AI reviews use the earlier prompt again. See [api/README.md](api/README.md#checking-the-model)
- `npm run ai-check` and `npm run ai-compare` count a bug only when one point of the review names both the bug and its place, and accept a verdict with formatting or a reason after it. Indented sibling list points stay separate, while deeper lines remain detail of the point above. See [api/README.md](api/README.md#checking-the-model)
- `npm run ai-check` now runs four short live review cases (an empty list bug, a file with two bugs in two functions, a clean file, and a change that breaks a rule in the repository guide) through the real review prompt and checks that every planted bug is named. See [api/README.md](api/README.md#checking-the-model)
- The GitHub app is named Versimo App (`github.com/apps/versimo-app`). It is registered with one press: a script saves its keys in the password vault, and the Deploy API workflow's `github-app` action gives them to the API in a new version. See [docs/github-app.md](docs/github-app.md#registering-the-app)
- Guarded `modulesFromTags` against prototype property names like `constructor`, `recordFromTags` against invalid module slugs and dates, `parseArgs` against extra positional arguments overwriting flags, and MCP `tools/call` against non-object `arguments`.
- `parseArgs` refuses a flag that repeats a positional or an earlier flag, so `rollout app 25 --share 50` is refused instead of using 50 silently.
- The GitHub webhook reads at most 25 MB, the largest payload GitHub sends, and answers 413 to a larger body.
- `PUT /api/projects/:id/github` answers 409 when GitHub refuses a revoked or expired token, and 502 when GitHub fails to list repositories or read module versions, instead of 500. Module versions are read before saving the new link, so a failed import leaves the earlier link in place. See [api/README.md](api/README.md#endpoints)
- An API release waits up to about 60 seconds for Cloudflare to switch while the old version still answers and is healthy, and logs every health try. An unhealthy new version, or no answer, still goes back after 5 tries. See [api/README.md](api/README.md#releasing)

## 0.6.0

- Free plan limits: with the Worker var `PLAN_LIMITS` set to `on`, a person may own one project (a second `POST /api/projects` answers 403 in plain English) and gets 100 free AI credits a month, read from the plan limits. Off by default. Until plans are stored per person, everyone is on the free plan. See [api/README.md](api/README.md#plan-limits)
- Plan records: a project stores one registry shaped record per plan (`plan-free`, `plan-starter` and so on) with `PUT /api/deploy/plans/<plan id>`, and an app holding the read key reads it at `/api/records/<read key>/plan-<plan id>.json`, in the shape it was saved, with the same edge cache, purge and signature as module records. A save writes a `registry` history line. A module of the same name wins over the record. Needs migration 0019. See [api/README.md](api/README.md)
- A registry save (`PUT /api/deploy/registry`) writes one `registry` line to the history, with who, when, the change fields and the pins that changed, on both stores. It shows in `GET /api/deploy/history`. The pins are worked out inside the save, so overlapping saves each log their own. The archive keeps the line's detail. Needs migration 0017. See [api/README.md](api/README.md)
- Issue chat reports can be sent on to the Lucasia team, off until its token is set, at most 10 a day. Needs migration 0018. See [api/README.md](api/README.md#issue-reports)
- The app API takes reports from the issue chat on versimo.dev at `POST /api/issue-reports/intake`, size and rate limited, and keeps them in its own database. Needs migration 0016. See [api/README.md](api/README.md#data)
- The Kotlin package supports apps on Kotlin 2.2 and newer. It is built with Kotlin 2.5.0, and CI builds a Kotlin 2.2.0 app against it
- The versimo.dev API release can go back after a Worker secret has changed. Cloudflare refuses that (error 10220), so the release script forces it only then, says the older version runs with its old secret values and lists the changed secrets
- Free AI credits in the app API, switched on with a daily cap of 8,000 neurons: 100 basic reviews or patch drafts a person each month, for projects that ask for them and have no key of their own. They run on Cloudflare Workers AI inside a daily cap, with free OpenRouter models that keep no data as an optional backup. Needs migration 0013. See [api/README.md](api/README.md#free-ai-credits)
- The release workflow also publishes the Python package to PyPI (trusted publishing) and the Kotlin package to GitHub Packages. The Python and Kotlin versions now match npm, and a test keeps all three equal
- URL safety. The health monitor's check `url` and `alert` webhook must use `http` or `https` without a username or password, and a new `allowUrl` option can refuse addresses such as loopback or metadata. Check URL redirects are still followed, but each target must pass the same checks. An invalid or refused target is reported as an `INVALID_INPUT` error, naming the target for a bad redirect, and rolls nothing back by itself. The error rate and latency checks still run first, and an `allowUrl` hook that throws fails closed and has its error thrown after them. The alert webhook no longer follows redirects, so set it to its final address. The Python clients accept only `http` and `https`, on redirects too, and no longer use an opener set with `urllib.request.install_opener`. The API refuses sign-in endpoints that are not on the issuer's origin. See [docs/health.md](docs/health.md#url-safety)
- History archive on always-on devices: history past the plan window moves to a NAS archive and archive requests are answered from it. One device works at a time, and deleted or erased projects are removed from the archive on the next run. Needs migrations 0014 and 0015. See [api/README.md](api/README.md#archive-on-devices)
- Native release flow: `planRelease` and `versimo release-plan` dry run a phased store release, then the switch on by Versimo, and keep a last copy only for modules the release changes. The plan names where each rollback goes and warns when the app does not ship it (`LAST_NOT_IN_APP_ALREADY` for a module that is already unhealthy, `LAST_NOT_IN_APP`, `LAST_NOT_IN_APP_DURING_SWITCH`, `NEXT_NOT_IN_APP`). Empty release input is refused with `INVALID_INPUT`. Native code is never fetched over the air. Vectors in `releasePlan`. See [docs/release-flow.md](docs/release-flow.md)
- The Swift, Kotlin, Python and Go ports of `planRelease` pass the `releasePlan` vectors.
- Edge cache for module records. The API serves `/api/records/:readKey/:module.json` from the Workers cache for up to 60 seconds, purges a module's record on every change (new, draft, rollout, promote, rollback, project delete), signs the body with `x-versimo-signature` when the update key is set, and can purge every data centre through the Cloudflare API when `CF_ZONE_ID` and `CF_PURGE_TOKEN` are set. The read key is still checked on every read. See [api/README.md](api/README.md#edge-cache-for-records)
- Registry records: one record per app names its routes and the holders (screens and slots) behind them, and which module fills each holder. `matchRoute` finds the holder for a path and `resolveRegistry` says which module and version fills each holder for a user. Native apps pass `available` and fall back to a version they ship. TypeScript, Swift, Kotlin, Python and Go pass the same vectors. See [docs/registry.md](docs/registry.md)
- Kotlin: `OnDemandFeatures` for Android Play Feature Delivery. A large optional module is installed on demand through a `FeatureInstaller` the app supplies, and Versimo still picks its version. See [docs/android-feature-delivery.md](docs/android-feature-delivery.md)

## 0.5.0

- One runtime file per app. `createRuntime({ key })` loads every module from `/api/runtime/<read key>.json` and serves evaluations from memory
- Refreshes send `If-None-Match` and a 304 costs no body. Interval and jitter are options. A slow origin times out after 5 seconds
- A saved copy is read on start before the first fetch: `localStorage` in a browser, a private file in the user cache folder in Node. The order is memory, saved copy, network, bundled defaults. Evaluations never throw
- `versimo defaults` writes the defaults file to bundle with your app
- The API serves the runtime file with a strong ETag and 304
- PostHog moved out of the core. Import `postHogRollout`, `postHogFlagKey`, `rolloutFromFlag` and `POSTHOG_DISTINCT_ID` from `versimo/posthog`
- Breaking: the health monitor `posthog` option is gone. Pass `observe: postHogObserve({ host, projectId, apiKey })` from `versimo/posthog` instead, or error rate checks stop
- Python, Go, Kotlin and Swift get the runtime and the same vectors. Python moves PostHog to `versimo.posthog` and Go to its `posthog` package
- `versimo-mcp`, an MCP server over stdio with the same commands as the `versimo` command and a read only `history`. The CLI and the MCP share one command layer, so they take the same input and apply the same rules
- Changes take `reason`, `ticket` and `environment`. The command reads the project's rules from `GET /api/deploy/settings` and refuses a change that misses a required field. The API checks again
- The history records who made each change: the app, the CLI, an MCP client such as `Claude-CLI-ab12cd`, the deploy key or GitHub. `createDeployClient` takes an `actor` and gains `history` and `settings`
- Bucketing is unchanged

## 0.4.0

- Change-scoped CI. `versimo affected` reads changed files and a module map (`versimo.ci.json`) and says which modules to test: the ones that changed and every module that uses them. A file the map does not know runs everything. `affectedModules` does the same in code
- This repo's CI now tests only the affected languages on each pull request and push, and everything nightly at 02:17 UTC
- README covers hosted records, the deploy command, change-scoped CI and the status badge

## 0.3.0

- Apps read their records from versimo.dev with the project's read key: `createClient({ source: 'https://versimo.dev/api/records/<read key>' })`
- `createDeployClient` and the `versimo` command change a project's modules from CI with its deploy key: `create`, `draft`, `rollout`, `promote`, `rollback`, `list`
- The app API signs in through Lucasia ID: endpoints and keys from discovery, a nonce, the ID token checked before a session starts, and the client secret sent as `client_secret_basic`
- PostHog flags drive next. `postHogRollout` reads the share on next for each module from the PostHog flag `versimo-<module>`, so a rollout change needs no deploy. Bucketing stays with Versimo, so users land on the same version in every language. No user data is sent to PostHog.
- `createClient` takes a `rollout` option that overrides the record's share
- Python (`PostHogRollout`) and Go (`NewPostHogRollout`) get the same
- `posthog` section in `spec/vectors.json`
- The app API writes each module's share to the project's own PostHog flag, so the slider on versimo.dev drives next. Connect with `PUT /api/projects/:id/posthog`. The personal key is sealed at rest

## 0.2.0

- Versimo for Python, Go, Kotlin and Swift, in `packages/`
- Shared language-neutral test vectors in `spec/vectors.json`, generated from the TypeScript code with `npm run spec:generate`
- `bucketFor` works on engines without `TextEncoder`, such as older React Native
- Docs for React Native and for porting to other languages
- A release workflow that publishes to npm with provenance

## 0.1.0

First release.

- Module record format and JSON Schema (2020-12)
- `resolveVersion` and `resolve` with deterministic bucketing
- `draftNext`, `promote`, `rollback` and `setRollout`, all pure, all logging history
- `validateRecord`, hand-written
- `createClient` with an in-memory cache, a TTL and stale-on-error
- `VersimoProvider`, OpenFeature compatible by structure
- Semver helpers
