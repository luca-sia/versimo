# Module registry and router

A registry record says which module fills each place in an app and which path opens which place. The app ships the places (holders: screens and slots on screens). The registry and the module records decide what goes in them, so a new page built from modules the app already knows needs no store release.

The schema is [schema/registry-record.schema.json](../schema/registry-record.schema.json). An example is [schema/examples/registry.json](../schema/examples/registry.json).

```json
{
  "format": 1,
  "registry": "shop-app",
  "updatedAt": "2026-03-12T09:30:00Z",
  "routes": [
    { "path": "/orders/:id", "holder": "order" },
    { "path": "/help/*", "holder": "help" }
  ],
  "holders": [
    { "holder": "order", "module": "billing", "props": { "layout": "detail" } },
    { "holder": "help", "module": "help-pages", "version": "1.0.0" }
  ]
}
```

## Fields

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `$schema` | string | no | Link to the schema, for editors |
| `format` | 1 | yes | Version of this record shape |
| `registry` | slug | yes | Name of the registry, usually the app |
| `updatedAt` | ISO 8601 date-time | yes | Time of the last change |
| `routes` | array of `{ path, holder }` | yes | Checked in order, the first match wins |
| `holders` | array of `{ holder, module, version?, props? }` | yes | Holder names are unique |

A route path is `/` alone, or literal segments, `:name` segments and an optional final `*` that matches the rest of the path, including nothing. Two routes may not have the same shape, so `/a/:x` and `/a/:y` clash. Every route holder must be listed in `holders`.

A holder takes its version from its module record, through `resolve`, so rollout, health and rollback work the same as for any module. `version` fixes one version for every user instead. `props` are handed to the module as they are.

## Use

```ts
import { matchRoute, resolveRegistry, validateRegistry } from 'versimo';

const match = matchRoute(registry, '/orders/42?tab=items');
// { holder: 'order', params: { id: '42' } }
const filled = resolveRegistry(registry, moduleRecords, { userId });
// [{ holder: 'order', module: 'billing', version: '2.4.0', channel: 'current', reason: 'DEFAULT', props: { layout: 'detail' } }, ...]
```

A query, a fragment and one trailing slash are ignored. Params are the raw path segments, not decoded.

Swift has `RegistryRecord(json:)`, `matchRoute`, `resolveRegistry` and `validateRegistry`. Kotlin has `RegistryRecord.fromJson`, `matchRoute`, `resolveRegistry` and `validateRegistry`. Python has `validate_registry`, `match_route` and `resolve_registry`, which take the record as a dict and return `RouteMatch` and `FilledHolder` objects. Go has `ParseRegistry`, `ValidateRegistry`, `MatchRoute` and `ResolveRegistry`. All five pass the same vectors in [spec/vectors.json](../spec/vectors.json).

## React Native, Swift and Kotlin

A React Native app downloads module bundles through the update server, so it leaves out `available` and gets whatever version the record resolves to.

Swift and Kotlin apps cannot download native code. They ship every version they may need and pass `available`, the versions of each module inside the installed app. When the resolved version is not there, the holder falls back to current, then last, with reason `FALLBACK`. A record marked unhealthy never falls back to current: only last, else `NOT_IN_APP`. When no version is there, the holder is empty with reason `NOT_IN_APP`, and the app shows its built in screen. A holder whose module has no record is empty with reason `NO_RECORD`.

| Reason | Version comes from |
| --- | --- |
| `ROLLOUT`, `DEFAULT`, `NO_USER`, `UNHEALTHY` | The module record, as `resolve` says |
| `PINNED` | The holder `version` |
| `FALLBACK` | Current or last, because the resolved version is not in the app |
| `NOT_IN_APP` | Nothing, no usable version is in the app |
| `NO_RECORD` | Nothing, the module has no record |

## Serving a registry from the API

CI saves the project's registry with the deploy key. The record is checked with `validateRegistry` first, and a bad one answers 400 with every reason and leaves the saved one alone.

```
PUT /api/deploy/registry     body: the registry record, answers { registry }
GET /api/deploy/registry     answers { registry }, or 404 when none is saved
```

A holder `version` pins every user to that version, so a save is a release change. When the project asks for change fields (`GET /api/deploy/settings`), send `reason`, `ticket` or `environment` next to the record's own keys. A save without a required one answers 400. They are taken off before the record is checked, so the saved record is the registry alone. A save writes no history line yet (LV-3079).

An app holding the read key asks for its holders already filled for one user:

```
GET /api/registry/<read key>.json?user=<user id>&path=/orders/42
```

The user comes from the `versimo-user-id` header or `?user=`, at most 128 printable characters, and `?user=` wins when both are sent. Prefer the header: a query string reaches request logs on the way, a header does not. With no user the answer is the stable version, as `resolve` gives it. `path` is optional: when sent, `match` holds the result of `matchRoute` (`{ holder, params }` or `null`).

```json
{
  "registry": "shop-app",
  "updatedAt": "2026-03-12T09:30:00Z",
  "routes": [{ "path": "/orders/:id", "holder": "order" }],
  "holders": [{ "holder": "order", "module": "billing", "version": "2.0.0", "channel": "next", "reason": "ROLLOUT", "props": { "layout": "detail" } }],
  "match": { "holder": "order", "params": { "id": "42" } }
}
```

The holders come from `resolveRegistry` over the project's module records, so a user falls in the same rollout bucket here as in the router. The answer differs per user, so it is `private` with `Vary: versimo-user-id`, has a strong ETag and answers 304 to `If-None-Match`. A bad key, or a project with no registry, answers 404. A user id over 128 characters or with a control character answers 400.

The answer is not signed yet: an app trusts it through TLS and the read key, the same as the runtime file. A signed record is LV-3078.

Swift and Kotlin apps that pass `available` cannot use the filled holders. A filled holder carries a version, so `resolveRegistry` would treat it as a pin and skip the fallback to current and last. They need the raw record, which this route does not send. Until LV-3078 adds a read key route for it, CI fetches the raw record with `GET /api/deploy/registry` at build time and ships it in the app, and the app takes the module records from the runtime file (`GET /api/runtime/<read key>.json`) and fills the holders itself. A registry change then reaches those apps with the next store release, while module rollouts still reach them through the runtime file.

Needs migration `0009_registries.sql`.
