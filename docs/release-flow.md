# Native release flow

Native code ships through the store and nowhere else. Apple (App Review 2.5.2) and Google Play do not allow an app to fetch and run native code over the air, so Versimo never does. The flow is two phases:

1. **Store release, phased.** The new store build reaches users in steps. iOS uses Apple's phased release (1, 2, 5, 10, 20, 50, 100 percent, one step a day over seven days). Android uses a staged rollout (1, 5, 20, 50, 100 percent). Play does not move a staged rollout on its own, so on Android each step is a change you make in Play Console when you are ready. The plan numbers the steps from 1 (`step`), not by day.
2. **Switch on by Versimo.** Once the store release has reached `switchAfter` percent (default 100), Versimo moves each changed module to its new version in rollout steps (default 10, 50, 100) and then promotes it. Health checks and rollback work as for any module.

## Keep last only for changed modules

A changed module ships two copies in the app: the new version and the old current, which becomes `last` on promote. So once the switch is done, a rollback of a changed module goes to a copy the app has.

An unchanged module ships one copy, so the app stays small. Its old `last`, if it had one, leaves the app, but Versimo does not clear it from the record: the record still offers a rollback to it. On the new build that rollback, or marking the module unhealthy, sends users to a version the app does not ship, and the holder is empty (`NOT_IN_APP`, see [registry](registry.md)) until you roll forward. The plan says this for every module:

- `rollback` is where a rollback sends users once the switch is done, and `inApp` says whether this app ships that version. It is null when there is no last.
- `warnings` lists the risks, in this order:

| Code | When | What users of the new build get |
| --- | --- | --- |
| `LAST_NOT_IN_APP_ALREADY` | A module is already unhealthy (`healthy: false`) and has a last the app no longer ships | An empty holder from the first day, until the module is healthy again |
| `LAST_NOT_IN_APP` | An unchanged module has a last the app no longer ships | On a rollback or an unhealthy mark, an empty holder |
| `LAST_NOT_IN_APP_DURING_SWITCH` | A changed module had a last, and that old last leaves the app | Until promote, a rollback or an unhealthy mark gives an empty holder. After promote the last is the old current, which ships |
| `NEXT_NOT_IN_APP` | An unchanged module has a drafted next the app does not ship | Users in its rollout fall back to current (`FALLBACK`). If the record is unhealthy they get an empty holder when the last is not in the app |

If the record is already unhealthy, the plan gives `LAST_NOT_IN_APP_ALREADY` instead of `LAST_NOT_IN_APP` or `LAST_NOT_IN_APP_DURING_SWITCH`: the empty holder is already in force from the first day, for an unchanged module and for a changed module during the switch.

To act on a warning, ship the version the warning names in the store build, or plan a roll forward instead of a rollback for that module. For `LAST_NOT_IN_APP_ALREADY` a roll forward serves nobody before promote, so ship the old last or mark the module healthy first.

The versions inside the app are the `available` list that Swift and Kotlin pass to [`resolveRegistry`](registry.md).

## Dry run

`versimo release-plan [file]` reads `versimo.release.json` and changes nothing. It prints the store steps, the switch, the module records after the switch and, for every module, whether it changed, which versions ship, which copy is kept as last, which copy is dropped, where a rollback goes and the warnings above.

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

Without `records` in the file the command reads the module records from the API with `VERSIMO_DEPLOY_KEY`. Optional fields: `storeSteps`, `switchAfter` (1 to 100) and `switchSteps`. Both step lists rise and end at 100. Each record is checked like any record (`INVALID_RECORD` names the bad one), and a module may have only one record.

A release file that is empty, not valid JSON or not a JSON object is refused with `INVALID_INPUT`, as is `planRelease(null)` or `planRelease(undefined)`.

In code, `planRelease(input, { now, by })` gives the same plan. The input records are not changed. A module the release does not name is left alone. The dry run is the only phase Versimo runs for the store: the store steps are made in App Store Connect and Play Console.

The same cases are in `releasePlan` in [spec/vectors.json](../spec/vectors.json). TypeScript, Swift, Kotlin, Python and Go pass them.
