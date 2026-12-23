import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseArgs } from '../scripts/archive-device.js';
import { KEEP_DAYS, type Plan } from '../src/archive.js';
import { initializeArchive, moveExpiredHistory, runArchiveNightly, serveArchiveRequests, verifyArchive } from '../src/archive-worker.js';
import { MemoryStore } from '../src/memory-store.js';
import type { Actor, ArchiveRequest, ArchivedHistoryEntry } from '../src/store.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const dayAgo = (days: number) => ago(days).slice(0, 10);
const actor = (userId: string): Actor => ({ kind: 'app', userId, client: null });

async function tempArchive(t: { after: (fn: () => Promise<void>) => void }, initialize = true) {
  const dir = await mkdtemp(join(tmpdir(), 'versimo-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (initialize) await initializeArchive(dir);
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
    neverStale: false,
    neverStaleReason: null,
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

  it('keeps a registry line detail through the archive and the delivery, and rows without one keep the old shape', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    const detail = { change: { reason: 'Pin help', ticket: 'LV-1' }, pins: [{ holder: 'help', from: '1.0.0', to: '1.1.0' }] };
    await store.setRegistry(
      project.id,
      { format: 1, registry: 'shop-app', updatedAt: ago(30), routes: [], holders: [] },
      { entry: { module: 'registry:shop-app', at: ago(29), action: 'registry', from: null, to: null, by: 'Catalina Secret', detail }, actor: actor(user.id) },
    );
    assert.deepEqual((await store.listHistoryBefore(project.id, ago(1), 10)).filter((r) => r.action === 'registry').map((r) => r.detail), [detail]);

    const moved = await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.equal(moved.rowsDeleted, 2);
    const bundles = await filesUnder(join(dir, 'projects', project.id));
    const bundle = JSON.parse(await readFile(bundles[0]!, 'utf8')) as { rows: Record<string, unknown>[] };
    const registryRow = bundle.rows.find((row) => row.action === 'registry')!;
    assert.deepEqual(registryRow.detail, detail);
    assert.equal('detail' in bundle.rows.find((row) => row.action !== 'registry')!, false);
    assert.deepEqual(await verifyArchive(dir), { ok: true, bundles: 1, rows: 2, errors: [] });

    await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(9),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    await serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    const delivered = (await filesUnder(dir)).filter((f) => f.includes('deliver') || f.includes('request'));
    const text = (await Promise.all(delivered.map((f) => readFile(f, 'utf8')))).join('\n');
    assert.ok(text.includes('LV-1'), 'the delivery carries the detail');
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

  it('refuses a missing or uninitialized archive and leaves requests open', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });

    const missing = join(dir, 'unmounted-nas');
    const check = await verifyArchive(missing);
    assert.equal(check.ok, false);
    assert.match(check.errors[0]!, /not initialized/);
    await assert.rejects(serveArchiveRequests(store, { archiveDir: missing, now: NOW, planOf: () => 'free' }), /archive/i);
    assert.deepEqual(await filesUnder(missing), []);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'open');

    const bare = await tempArchive(t, false);
    assert.equal((await verifyArchive(bare)).ok, false);
    const initialized = await initializeArchive(bare);
    assert.match(initialized.archiveId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await verifyArchive(bare), { ok: true, bundles: 0, rows: 0, errors: [] });
  });

  it('keeps slot and version timestamps after history is archived', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { project } = await seedProject(store, [
      { at: ago(30), to: '1.0.0' },
      { at: ago(20), to: '1.1.0' },
    ]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.deepEqual(await store.listHistory(project.id, 10), []);
    assert.deepEqual(await store.staleSlots(project.id, 7, NOW), [
      { module: 'billing', slot: 'current', version: '1.0.0', at: ago(30) },
    ]);
    assert.equal(await store.servedSince(project.id, 'billing', '1.0.0'), ago(30));
    assert.equal(await store.servedSince(project.id, 'billing', '1.1.0'), ago(20));
  });

  it('pages past failed requests instead of starving later ones', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    const dueAt = new Date(NOW.getTime() + DAY).toISOString();
    const made: ArchiveRequest[] = [];
    for (let i = 0; i < 501; i += 1) {
      made.push(
        await store.createArchiveRequest(project.id, {
          requestedBy: user.id,
          fromDay: dayAgo(31),
          toDay: dayAgo(29),
          dueAt,
        }),
      );
    }
    let calls = 0;
    const served = await serveArchiveRequests(store, {
      archiveDir: dir,
      now: NOW,
      planOf: () => 'free',
      handoff: async () => {
        calls += 1;
        if (calls <= 500) throw new Error('handoff offline');
      },
    });
    assert.equal(calls, 501);
    assert.equal(served.served, 1);
    assert.equal(served.errors.length, 500);
    const statuses = new Map((await store.listArchiveRequests(project.id, 600)).map((r) => [r.id, r.status]));
    assert.equal(statuses.get(made[0]!.id), 'open');
    assert.equal(statuses.get(made[500]!.id), 'done');
  });

  it('deduplicates overlapping bundles, rejects conflicting copies and merges online rows', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [
      { at: ago(30), to: '1.0.0' },
      { at: ago(1), to: '1.0.1' },
    ]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });

    const [bundlePath] = await filesUnder(join(dir, 'projects', project.id));
    const bundle = JSON.parse(await readFile(bundlePath!, 'utf8')) as { rows: ArchivedHistoryEntry[] };
    const duplicateDir = join(dir, 'projects', project.id);
    const duplicate = { ...bundle, rows: [bundle.rows[0]!] };
    const duplicateHash = createHash('sha256').update(JSON.stringify(duplicate.rows)).digest('hex');
    await mkdir(duplicateDir, { recursive: true });
    await writeFile(join(duplicateDir, `${duplicateHash}.json`), JSON.stringify({ ...duplicate, sha256: duplicateHash }));

    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(0),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    const served = await serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.deepEqual(served.errors, []);
    assert.equal(served.served, 1);
    const delivery = JSON.parse(await readFile(join(dir, 'requests', `${made.id}.json`), 'utf8')) as { rows: { to: string }[] };
    assert.deepEqual(delivery.rows.map((r) => r.to), ['1.0.0', '1.0.1']);

    const conflict = { ...bundle, rows: [{ ...bundle.rows[0]!, to: '9.9.9' }] };
    const conflictHash = createHash('sha256').update(JSON.stringify(conflict.rows)).digest('hex');
    await writeFile(join(duplicateDir, `${conflictHash}.json`), JSON.stringify({ ...conflict, sha256: conflictHash }));
    const late = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() + 2 * DAY).toISOString(),
    });
    const second = await serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    assert.equal(second.served, 0);
    assert.match(second.errors[0]!.message, /conflicting history rows/);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === late.id)!.status, 'open');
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

  it('refuses an archive whose expected bundles are missing and leaves requests open', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    await rm(join(dir, 'projects'), { recursive: true });
    const verification = await verifyArchive(dir);
    assert.equal(verification.ok, false);
    assert.ok(verification.errors.some((error) => /missing/.test(error)));
    await assert.rejects(serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' }), /archive/i);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'open');
  });

  it('refuses a stale same-id archive snapshot and keeps requests open', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: '2026-11-01T00:00:00.000Z', to: '1.0.0' }]);
    const initial = await readFile(join(dir, 'versimo-archive-marker.json'), 'utf8');
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    await rm(join(dir, 'projects'), { recursive: true });
    await writeFile(join(dir, 'versimo-archive-marker.json'), initial);
    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(0),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });

    const verification = await verifyArchive(dir, store);
    assert.equal(verification.ok, false);
    assert.ok(verification.errors.some((error) => /missing archived history row/.test(error)));
    await assert.rejects(serveArchiveRequests(store, { archiveDir: dir, now: NOW, planOf: () => 'free' }), /archive verification failed/);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'open');
  });

  it('serves retry-created overlapping bundles by unique row identity', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: '2026-11-01T00:00:00.000Z', to: '1.0.0' }]);
    await store.updateModule(
      project.id,
      'billing',
      (record) => ({
        record,
        entries: [{ module: 'billing', at: '2026-12-10T13:00:00.000Z', action: 'draft', from: null, to: '2', by: null }],
      }),
      actor(user.id),
    );
    const original = store.archiveHistory.bind(store);
    store.archiveHistory = async () => {
      throw new Error('connection lost before archive commit');
    };
    await assert.rejects(moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' }), /connection lost/);
    store.archiveHistory = original;
    const retry = await moveExpiredHistory(store, { archiveDir: dir, now: new Date('2026-12-18T12:00:00.000Z'), planOf: () => 'free' });
    assert.equal(retry.rowsArchived, 2);
    assert.equal(retry.rowsDeleted, 2);
    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: '2026-11-01',
      toDay: '2026-12-17',
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    const verification = await verifyArchive(dir, store);
    assert.deepEqual(verification, { ok: true, bundles: 2, rows: 3, errors: [] });
    let delivered: string[] = [];
    const serving = await serveArchiveRequests(store, {
      archiveDir: dir,
      now: new Date('2026-12-18T12:00:00.000Z'),
      planOf: () => 'free',
      handoff: async (delivery) => {
        delivered = delivery.rows.map((row) => row.id);
      },
    });
    assert.deepEqual(serving, { served: 1, late: 0, errors: [] });
    assert.equal(delivered.length, 2);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'done');
  });

  it('refuses a different initialized empty archive for a database bound to another archive', async (t) => {
    const dir = await tempArchive(t);
    const other = await tempArchive(t);
    const store = new MemoryStore();
    const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    await moveExpiredHistory(store, { archiveDir: dir, now: NOW, planOf: () => 'free' });
    const made = await store.createArchiveRequest(project.id, {
      requestedBy: user.id,
      fromDay: dayAgo(31),
      toDay: dayAgo(29),
      dueAt: new Date(NOW.getTime() + DAY).toISOString(),
    });
    const marker = await initializeArchive(other);
    assert.notEqual(marker.archiveId, (await store.archiveBinding())!);
    assert.deepEqual(await verifyArchive(other), { ok: true, bundles: 0, rows: 0, errors: [] });
    await assert.rejects(serveArchiveRequests(store, { archiveDir: other, now: NOW, planOf: () => 'free' }), /bound/);
    assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'open');
  });

  for (const between of ['listHistoryInDays', 'archivedHistory'] as const) {
    it(`keeps a row that another device moves right after ${between} is read`, async (t) => {
      const dir = await tempArchive(t);
      const store = new MemoryStore();
      const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
      const made = await store.createArchiveRequest(project.id, {
        requestedBy: user.id,
        fromDay: dayAgo(31),
        toDay: dayAgo(29),
        dueAt: new Date(NOW.getTime() + DAY).toISOString(),
      });
      const real = store[between].bind(store) as (...args: unknown[]) => Promise<unknown>;
      let moved = false;
      (store as unknown as Record<string, unknown>)[between] = async (...args: unknown[]) => {
        const result = await real(...args);
        // Only the read for the request's own days, not the whole-archive check.
        if (!moved && args.length > 1) {
          moved = true;
          const lock = store.withArchiveLock;
          store.withArchiveLock = async (run) => ({ ran: true, value: await run() });
          await moveExpiredHistory(store, { archiveDir: dir, now: NOW });
          store.withArchiveLock = lock;
        }
        return result;
      };
      let delivered: (string | null)[] = [];
      const served = await serveArchiveRequests(store, {
        archiveDir: dir,
        now: NOW,
        handoff: async (delivery) => {
          delivered = delivery.rows.map((row) => row.to);
        },
      });
      assert.equal(moved, true);
      assert.deepEqual(served.errors, []);
      assert.deepEqual(delivered, ['1.0.0']);
      assert.equal((await store.listArchiveRequests(project.id, 10)).find((r) => r.id === made.id)!.status, 'done');
    });
  }

  it('lets one of two runs at the same time do the work and the other leave cleanly', async (t) => {
    const dir = await tempArchive(t);
    const store = new MemoryStore();
    await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
    const results = await Promise.all([
      runArchiveNightly(store, { archiveDir: dir, now: NOW }),
      runArchiveNightly(store, { archiveDir: dir, now: NOW }),
    ]);
    assert.deepEqual(results.map((r) => r.move.rowsArchived).sort(), [0, 1]);
    assert.deepEqual(results.map((r) => r.move.skipped ?? false).sort(), [false, true]);
  });

  for (const how of ['deleting the project', 'erasing the account'] as const) {
    it(`removes the bundles and deliveries of a project after ${how}`, async (t) => {
      const dir = await tempArchive(t);
      const store = new MemoryStore();
      const { user, project } = await seedProject(store, [{ at: ago(30), to: '1.0.0' }]);
      await store.createArchiveRequest(project.id, {
        requestedBy: user.id,
        fromDay: dayAgo(31),
        toDay: dayAgo(29),
        dueAt: new Date(NOW.getTime() + DAY).toISOString(),
      });
      await runArchiveNightly(store, { archiveDir: dir, now: NOW });
      assert.equal((await filesUnder(dir)).length, 3); // marker, bundle, delivery
      if (how === 'deleting the project') await store.deleteProject(user.id, project.id);
      else await store.eraseUser(user.id);
      await runArchiveNightly(store, { archiveDir: dir, now: NOW });
      assert.deepEqual(await filesUnder(dir), [join(dir, 'versimo-archive-marker.json')]);
      const marker = await initializeArchive(dir);
      assert.deepEqual(marker.bundles, []);
      assert.deepEqual(await verifyArchive(dir, store), { ok: true, bundles: 0, rows: 0, errors: [] });
    });
  }
});
