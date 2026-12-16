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
