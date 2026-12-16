# Native release flow

Native code ships through the store and nowhere else. Apple (App Review 2.5.2) and Google Play do not allow an app to fetch and run native code over the air, so Versimo never does. The flow is two phases:

1. **Store release, phased.** The new store build reaches users in steps. iOS uses Apple's phased release (1, 2, 5, 10, 20, 50, 100 percent over seven days). Android uses a staged rollout (1, 5, 20, 50, 100 percent).
2. **Switch on by Versimo.** Once the store release has reached `switchAfter` percent (default 100), Versimo moves each changed module to its new version in rollout steps (default 10, 50, 100) and then promotes it. Health checks and rollback work as for any module.

## Keep last only for changed modules

A changed module ships two copies in the app: the new version and the old current, which becomes `last` on promote. An unchanged module ships one copy. Its old `last`, if it had one, leaves the app, so the app stays small and a rollback of a module that did not change is not offered a copy that is gone.

The versions inside the app are the `available` list that Swift and Kotlin pass to [`resolveRegistry`](registry.md).

## Dry run

`versimo release-plan [file]` reads `versimo.release.json` and changes nothing. It prints the store steps, the switch, the module records after the switch and, for every module, whether it changed, which versions ship, which copy is kept as last and which copy is dropped.

```json
{
  "release": "4.2.0",
  "platform": "ios",
  "modules": [
    { "module": "billing", "version": "2.5.0" },
    { "module": "sign-in", "version": "1.1.0" }
  ]
}
```

Without `records` in the file the command reads the module records from the API with `VERSIMO_DEPLOY_KEY`. Optional fields: `storeSteps`, `switchAfter` (1 to 100) and `switchSteps`. Both step lists rise and end at 100.

In code, `planRelease(input, { now, by })` gives the same plan. The input records are not changed. A module the release does not name is left alone. The dry run is the only phase Versimo runs for the store: the store steps are made in App Store Connect and Play Console.

The same cases are in `releasePlan` in [spec/vectors.json](../spec/vectors.json). TypeScript passes them. The Swift, Kotlin, Python and Go ports follow.
