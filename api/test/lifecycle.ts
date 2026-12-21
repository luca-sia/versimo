import { draftNext, promote, rollback, setRollout } from '../../src/index.js';
import type { ModuleRecord } from '../../src/index.js';
import type { Actor, AuditEntry, Store, StoredModule } from '../src/store.js';

export type Step =
  | { do: 'draft'; version: string; at: string }
  | { do: 'promote'; at: string }
  | { do: 'rollback'; at: string }
  | { do: 'rollout'; percent: number; at: string };

const deploy: Actor = { kind: 'deploy', userId: null, client: null };

/**
 * Writes a module the way the app does: one create entry with to = current (and
 * last when given), then every later change through the real transitions.
 */
export async function seedModule(
  store: Store,
  projectId: string,
  module: string,
  start: { last?: string | null; current: string; at: string },
  steps: Step[] = [],
): Promise<void> {
  let record: ModuleRecord = {
    module,
    last: start.last ?? null,
    current: start.current,
    next: null,
    rollout: 0,
    healthy: true,
    updatedAt: start.at,
  };
  const stored = (r: ModuleRecord): StoredModule => {
    const { history: _history, $schema: _schema, ...rest } = r;
    return { ...rest, neverStale: false, neverStaleReason: null };
  };
  const audit = (r: ModuleRecord): AuditEntry => {
    const e = r.history!.at(-1)!;
    return { module, at: e.at, action: e.action, from: e.from, to: e.to, by: 'Deploy key' };
  };
  const created: AuditEntry = { module, at: start.at, action: 'create', from: null, to: start.current, by: 'Deploy key' };
  await store.createModule(projectId, stored(record), created, deploy);
  for (const step of steps) {
    const now = Date.parse(step.at);
    record =
      step.do === 'draft'
        ? draftNext(record, step.version, { now })
        : step.do === 'promote'
          ? promote(record, { now })
          : step.do === 'rollback'
            ? rollback(record, { now })
            : setRollout(record, step.percent, { now });
    const entry = audit(record);
    const next = stored(record);
    await store.updateModule(projectId, module, () => ({ record: next, entries: [entry] }), deploy);
  }
}
