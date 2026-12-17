import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseArgs } from '../scripts/archive-device.js';
import { KEEP_DAYS, type Plan } from '../src/archive.js';
import { moveExpiredHistory, serveArchiveRequests, verifyArchive } from '../src/archive-worker.js';
import { MemoryStore } from '../src/memory-store.js';
import type { Actor, ArchiveRequest } from '../src/store.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const dayAgo = (days: number) => ago(days).slice(0, 10);
const actor = (userId: string): Actor => ({ kind: 'app', userId, client: null });

async function tempArchive(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'versimo-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seedProject(store: MemoryStore, entries: { at: string; to: string }[]) {
  const user = await store.upsertUser({ issuer: 'https://accounts.example', subject: 'archive-owner', email: null, name: 'Catalina Secret' });
  const project = await store.createProject(user.id, 'Shop');
  const base = {
    module: 'billing',
    last: null,
    current: '1.0.0',
    next: null,
    rollout: 0,
    healthy: true,
    updatedAt: entries[0]!.at,
  };
  const first = entries[0]!;
  await store.createModule(
    project.id,
    base,
    { module: 'billing', at: first.at, action: 'create', from: null, to: first.to, by: 'Catalina Secret' },
    actor(user.id),
  );
  for (const [index, entry] of entries.slice(1).entries()) {
    await store.updateModule(
      project.id,
      'billing',
      (record) => ({
        record: { ...record, updatedAt: entry.at },
        entries: [
          {
            module: 'billing',
            at: entry.at,
            action: index % 2 === 0 ? 'draft' : 'promote',
            from: null,
            to: entry.to,
            by: 'Catalina Secret',
          },
        ],
      }),
      actor(user.id),
    );
  }
  return { user, project };
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(path)));
    else out.push(path);
  }
  return out.sort();
}

describe('archive worker', () => {
  it('uses the plan window: Free 7 days, Pro 90 days, Team 1 year', async () => {
    assert.deepEqual(KEEP_DAYS, { free: 7, pro: 90, team: 365 });
    const cases: { plan: Plan; old: number; recent: number }[] = [
      { plan: 'free', old: 8, recent: 6 },
      { plan: 'pro', old: 91, recent: 89 },
      { plan: 'team', old: 366, recent: 364 },
    ];
    for (const c of cases) {
      const store = new MemoryStore();
      const { project } = await seedProject(store, [
        { at: ago(c.old), to: '1.0.0' },
        { at: ago(c.recent), to: '1.0.1' },
      ]);
      const dir = await tempArchive({ after: () => undefined });
      const result = await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => c.plan });
      assert.equal(result.rowsArchived, 1, c.plan);
      assert.equal(result.rowsDeleted, 1, c.plan);
      const left = await store.listHistory(project.id, 10);
      assert.deepEqual(left.map((row) => row.to), ['1.0.1'], c.plan);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('moves old history to the NAS as ids only, verifies it and serves a request from there', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [
      { at: ago(30), to: '1.0.0' },
      { at: ago(10), to: '1.0.1' },
      { at: ago(1), to: '1.0.2' },
    ]);

    const moved = await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.equal(moved.rowsArchived, 2);
    assert.equal(moved.rowsDeleted, 2);
    assert.deepEqual((await store.listHistory(project.id, 10)).map((row) => row.to), ['1.0.2']);

    const bundles = await filesUnder(join(dir, 'projects', project.id));
    assert.equal(bundles.length, 1);
    const raw = await readFile(bundles[0]!, 'utf8');
    assert.equal(raw.includes('Catalina Secret'), false);
    const bundle = JSON.parse(raw) as { format: string; projectId: string; sha256: string; rows: Record<string, unknown>[] };
    assert.equal(bundle.format, 'versimo-history-archive-v1');
    assert.equal(bundle.projectId, project.id);
    assert.equal(bundle.rows.length, 2);
    for (const row of bundle.rows) {
      assert.deepEqual(Object.keys(row).sort(), ['action', 'actor', 'at', 'byUser', 'client', 'from', 'id', 'module', 'to']);
    }
    assert.deepEqual(await verifyArchive(dir), { ok: true, bundles: 1, rows: 2, errors: [] });

    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(9),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    const served = await serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.deepEqual(served.errors, []);
    assert.equal(served.served, 1);
    assert.equal(served.late, 0);
    assert.equal((await store.listArchiveRequests(project.id, 10))[0]!.status, 'done');

    const deliveryPath = join(dir, 'requests', `${made.id}.json`);
    const deliveryRaw = await readFile(deliveryPath, 'utf8');
    assert.equal(deliveryRaw.includes('Catalina Secret'), false);
    const delivery = JSON.parse(deliveryRaw) as {
      format: string;
      requestId: string;
      projectId: string;
      rows: { to: string }[];
      sha256: string;
    };
    assert.equal(delivery.format, 'versimo-archive-delivery-v1');
    assert.equal(delivery.requestId, made.id);
    assert.equal(delivery.projectId, project.id);
    assert.deepEqual(delivery.rows.map((row) => row.to), ['1.0.0', '1.0.1']);
    assert.match(delivery.sha256, /^[a-f0-9]{64}$/);
  });

  it('refuses to delete anything while an archive bundle is corrupt', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [
      { at: ago(30), to: '1.0.0' },
      { at: ago(20), to: '1.0.1' },
    ]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    await store.updateModule(
      project.id,
      'billing',
      (record) => ({
        record,
        entries: [{ module: 'billing', at: ago(15), to: '1.0.3', action: 'patch' as const, from: null, by: 'Catalina Secret' }],
      }),
      actor(user.id),
    );

    const [bundlePath] = await filesUnder(join(dir, 'projects', project.id));
    const bundle = JSON.parse(await readFile(bundlePath!, 'utf8')) as { rows: { to: string }[] };
    bundle.rows[0]!.to = '9.9.9';
    await writeFile(bundlePath!, JSON.stringify(bundle));
    const check = await verifyArchive(dir);
    assert.equal(check.ok, false);
    assert.ok(check.errors.length > 0);

    await assert.rejects(moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' }), /archive/i);
    assert.deepEqual((await store.listHistory(project.id, 10)).map((row) => row.to), ['1.0.3']);
  });

  it('parses the device command line and runs the verify command', async (t) => {
    assert.deepEqual(parseArgs(['serve', '--archive-dir', '/nas/versimo', '--plan', 'pro'], {}), {
      command: 'serve',
      archiveDir: '/nas/versimo',
      plan: 'pro',
      plansFile: null,
    });
    assert.throws(() => parseArgs(['serve'], {}), /archive-dir/);
    assert.throws(() => parseArgs(['move', '--archive-dir', '/nas', '--plan', 'gold'], {}), /unknown plan/);
    const dir = await tempArchive(t);
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/archive-device.ts', 'verify', '--archive-dir', dir], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { ok: true, bundles: 0, rows: 0, errors: [] });
  });

  it('serves by earliest due time, flags late work and retries a failed handoff', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });

    const late: ArchiveRequest = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() - 60_000).toISOString(),
    });
    const onTime: ArchiveRequest = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() + 60_000).toISOString(),
    });

    const calls: string[] = [];
    const options = {
      archiveDir: dir,
      now: NOW,
      planOf: () => 'free' as const,
      handoff: async (delivery: { requestId: string; late: boolean }) => {
        calls.push(delivery.requestId);
        if (delivery.requestId === late.id && calls.length === 1) throw new Error('NAS handoff is offline');
      },
    };
    const first = await serveArchiveRequests(store, options);
    assert.deepEqual(calls.slice(0, 2), [late.id, onTime.id]);
    assert.equal(first.served, 1);
    assert.equal(first.late, 0);
    assert.equal(first.errors.length, 1);
    assert.equal(first.errors[0]!.requestId, late.id);
    const statuses = await store.listArchiveRequests(project.id, 10);
    assert.deepEqual(
      Object.fromEntries(statuses.map((row) => [row.id, row.status])),
      { [late.id]: 'open', [onTime.id]: 'done' },
    );

    const second = await serveArchiveRequests(store, options);
    assert.equal(second.served, 1);
    assert.equal(second.late, 1);
    assert.deepEqual(second.errors, []);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((row) => row.id === late.id)!.status, 'done');
  });
});
