# Health checks

If current fails, traffic goes back to last on its own and the fix ships as a semver patch. This page is how Versimo does the first half.

## Checks

Each module gets its own limits. Leave one out to turn it off.

| Check | Field | Fails when |
| --- | --- | --- |
| Error rate | `maxErrorRate` (0 to 1) | `errors / requests` is above it, once there are at least `minRequests` requests (default 1) |
| Latency | `maxLatencyMs` | the measured latency (usually p95) is above it |
| Custom URL | `url` | the URL does not answer with a 2xx status, or cannot be reached |

A value equal to the limit passes.

## URL safety

The check `url` and the `alert` webhook must use `http` or `https` and must not carry a username or password. A redirect from the check `url` (up to 20) is followed only when its target passes the same checks, and the final status decides the check. A check `url` that breaks these rules, a redirect to a target that breaks them or that `allowUrl` refuses, and a `url` that `allowUrl` refuses are configuration errors: the refused URL is never fetched, `check` throws `INVALID_INPUT` (naming the target for a bad redirect), and `start` passes it to `onError`. The error rate and latency checks still run first, and can still roll back and alert. Fix the `url` or `allowUrl`, because the URL is not checked until then. An `allowUrl` hook that throws, for example because a DNS lookup fails, fails closed the same way: the URL is never fetched, the error rate and latency checks still run first and can still roll back, the alert is sent only if the hook allows the webhook URL, and `check` throws the hook error at the end. The alert webhook never follows a redirect: a 3xx answer is an error.

A hosted runner must not pass tenant URLs to the monitor. Check URLs and alert webhooks are operator configuration. When a URL could be influenced by anyone else, pass an `allowUrl` hook that returns false for loopback, private, link local and metadata addresses:

```ts
const monitor = createHealthMonitor({
  store,
  checks,
  allowUrl: (url) => isPublicAddress(new URL(url).hostname),
});
```

The hook runs before the check URL fetch, before each redirect target and before the alert POST. If it throws, nothing is fetched.

## What happens on a failure

1. Current steps back to last. This is `rollback`: last becomes current, next and the rollout are cleared.
2. The history entry says why, for example `{ "action": "rollback", "by": "versimo-health", "reason": "health: errorRate" }`.
3. An alert is sent.

If there is no last, nothing changes and only the alert goes out, once per failing version.

Then draft the fix as a patch, `draftNext(record, '2.4.1', { patch: true })`, and roll it out as usual.

## Running it

```ts
import { createHealthMonitor } from 'versimo';
import { postHogObserve } from 'versimo/posthog';

const monitor = createHealthMonitor({
  store: {
    read: (module) => loadRecord(module),     // your record store
    write: (record) => saveRecord(record),
  },
  checks: {
    billing: { maxErrorRate: 0.02, maxLatencyMs: 800, url: 'https://billing.example.com/health', minRequests: 100 },
  },
  observe: postHogObserve({
    host: 'https://eu.posthog.com',
    projectId: process.env.POSTHOG_PROJECT_ID!,
    apiKey: process.env.POSTHOG_PERSONAL_API_KEY!,
  }), // or your own function, for example async (module) => ({ latencyMs: await p95(module) })
  alert: process.env.SLACK_WEBHOOK_URL, // or a function
});

const stop = monitor.start(['billing', 'sign-in'], 60_000);
```

`monitor.check('billing')` runs once, which suits a cron job or a scheduled Worker.

The numbers come from two places, and the second wins: the URL check, then `observe`. The core imports nothing from PostHog. The adapter lives in `versimo/posthog`.

## PostHog error tracking

When `observe` is `postHogObserve(...)` and a module has `maxErrorRate`, the monitor asks PostHog how many events and how many `$exception` events there were for that module and version in the last `windowMinutes` (default 5).

For this to work, tag your events with the module and the version the user got:

```ts
posthog.register({ versimo_module: 'billing', versimo_version: version });
```

The property names can be changed with `moduleProperty` and `versionProperty`. The API key needs query read access. Keep it in your secret store, never in the repo.

## Alerts

A webhook URL gets a JSON POST with `module`, `at`, `version`, `rolledBack`, `current`, `failures` and `text`. The `text` field makes it work with a Slack incoming webhook as it is:

> Versimo: billing 2.4.0 failed its health checks (errorRate). Rolled back to 2.3.1.

## Other languages

`evaluateHealth` and `checkHealth` are in every port and give the same result, checked by the `health` cases in [spec/vectors.json](../spec/vectors.json). The monitor is TypeScript only for now. In another language, measure, call `checkHealth`, and save the record when `rolledBack` is true.
