# Guide for agents and reviewers

Versimo is an open source release model. Every module has three versions: last, current and next. Next goes to a share of users behind a flag. Promote moves next to current and current to last. If current fails, traffic goes back to last on its own, and the fix ships as a semver patch. There is no staging. Versimo's own release check reads this file.

## Where things are

- `src/` is the TypeScript library, published to npm as `versimo`. It is the reference for every port.
- `packages/` holds the Python, Go, Kotlin and Swift ports.
- `spec/vectors.json` is the test data every language must pass. `npm run spec:generate` writes it. Never edit it by hand.
- `api/` is the app API of versimo.dev, a Cloudflare Worker on Postgres. Its routes and limits are in `api/README.md`.
- `docs/` explains each part. `CHANGELOG.md` has an Unreleased section.

## Rules that must hold

- One bucketing rule, the same in every language: the same record and user always give the same version. A change to it is a breaking change.
- A change to TypeScript behaviour that ports share needs new vectors, and every port must pass them in the same change.
- The library has no runtime dependencies. The API has only the ones in `api/package.json`.
- Functions that change a record return a new one and never change their input.
- The previous version must keep working after a database migration, because a rollback runs old code on the new schema. A migration never removes or renames what the version before it reads or writes. A change that needs one says so in the changelog.
- `MemoryStore` and `PgStore` in `api/src` behave the same.
- Customer keys are sealed before they are stored. Keys, tokens and customer code never appear in logs, errors or answers.
- The GitHub client creates branches and pull requests. It never moves or deletes a branch.
- Free AI calls stay inside the daily cap. A call reserves the most it can cost before it runs.
- Whatever comes from a pull request, a webhook or a customer is untrusted.

## Making a change

- Changed behaviour needs a test, the matching docs and a line under Unreleased in `CHANGELOG.md`.
- Tests work dates out from today. No fixed dates that will expire.
- Local imports end in `.js`. Comments only where the code is not obvious.
- Write docs, comments and messages in plain British English with short sentences. No dashes or semicolons in prose.
- Never commit a secret.

## Checks

At the root: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. In `api/`: `npm run typecheck` and `npm test`. Each port's tests run from its own folder. See `CONTRIBUTING.md`.
