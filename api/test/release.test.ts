import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { draftNext, promote as promoteRecord, rollback as rollbackRecord, setRollout, type ModuleRecord } from '../../src/index.js';
import type { DeployClient, DeployModule } from '../../src/index.js';
import { answersHealthy, next, nextPatch, promote, rollback, rollout, status, type ReleaseDeps } from '../scripts/release.js';

/** A fake Cloudflare (versions with tags and a traffic split) and a fake versimo.dev record. */
function setup(opts: { healthy?: boolean; record?: Partial<ModuleRecord>; promoteFails?: 'before' | 'after'; deployFailsOnce?: string; rolloutFails?: boolean } = {}) {
  let rec: ModuleRecord = { module: 'api', last: null, current: '1.0.0', next: null, rollout: 0, healthy: true, updatedAt: '2026-11-30T00:00:00Z', ...opts.record };
  // The live version from before Versimo has no tag.
  const versions: { id: string; tag?: string }[] = [{ id: 'cf-untagged' }];
  let split: { version_id: string; percentage: number }[] = [{ version_id: 'cf-untagged', percentage: 100 }];
  const deploys: string[][] = [];
  const out = (r: ModuleRecord) => ({ ...r }) as DeployModule;
  const versimo: DeployClient = {
    list: async () => [out(rec)],
    create: async () => out(rec),
    draft: async (_m, v) => out((rec = draftNext(rec, v))),
    rollout: async (_m, n) => {
      if (opts.rolloutFails) throw new Error('Versimo is down');
      return out((rec = setRollout(rec, n)));
    },
    promote: async () => {
      if (opts.promoteFails === 'before') throw new Error('Versimo is down');
      rec = promoteRecord(rec);
      if (opts.promoteFails === 'after') throw new Error('No reply');
      return out(rec);
    },
    rollback: async () => out((rec = rollbackRecord(rec))),
    history: async () => [],
    settings: async () => ({ required: [] }),
    missingAssets: async () => [],
    uploadAsset: async () => undefined,
    publishBundle: async () => {
      throw new Error('not used');
    },
  };
  const run = (cmd: string, args: string[]) => {
    assert.equal(cmd, 'npx');
    const a = args.slice(1);
    if (a[0] === 'deployments' && a[1] === 'status') return JSON.stringify({ versions: split });
    if (a[0] === 'versions' && a[1] === 'list') {
      return JSON.stringify(versions.map((v) => ({ id: v.id, annotations: v.tag ? { 'workers/tag': v.tag } : {} })));
    }
    if (a[0] === 'versions' && a[1] === 'upload') {
      const tag = a[a.indexOf('--tag') + 1]!;
      const again = versions.some((v) => v.tag === tag) ? '-again' : '';
      versions.push({ id: `cf-${tag}${again}`, tag });
      return `Worker Version ID: cf-${tag}${again}`;
    }
    if (a[0] === 'versions' && a[1] === 'deploy') {
      assert.ok(a.includes('--yes'));
      const specs = a.slice(2, a.indexOf('--message'));
      deploys.push(specs);
      split = specs.map((s) => {
        const [id, pct] = s.split('@') as [string, string];
        return { version_id: id, percentage: Number(pct.replace('%', '')) };
      });
      if (opts.deployFailsOnce === specs[0]) {
        opts.deployFailsOnce = undefined;
        throw new Error('npx wrangler versions deploy failed');
      }
      return '';
    }
    throw new Error(`unexpected wrangler ${a.join(' ')}`);
  };
  const lines: string[] = [];
  const checked: Array<string | undefined> = [];
  const deps: ReleaseDeps = {
    versimo,
    run,
    healthy: async (versionId) => {
      checked.push(versionId);
      return opts.healthy ?? true;
    },
    log: (l) => lines.push(l),
  };
  return { deps, deploys, lines, checked, rec: () => rec, split: () => split };
}

describe('API release through Versimo', () => {
  it('uploads next with no traffic, splits it with the untagged live version, then promotes it', async () => {
    const t = setup();
    await next(t.deps, '1.1.0');
    assert.equal(t.rec().next, '1.1.0');
    assert.equal(t.deploys.length, 0, 'uploading deploys nothing');

    await rollout(t.deps, 10);
    assert.deepEqual(t.deploys.at(-1), ['cf-untagged@90%', 'cf-v1.1.0@10%']);
    assert.equal(t.rec().rollout, 10);

    await promote(t.deps);
    assert.deepEqual(t.deploys.at(-1), ['cf-v1.1.0@100%']);
    assert.deepEqual([t.rec().last, t.rec().current, t.rec().next], ['1.0.0', '1.1.0', null]);
    assert.deepEqual(t.checked, ['cf-v1.1.0'], 'the health check asks for the promoted version');
  });

  it('puts all traffic back on current when next fails its health check after promote', async () => {
    const t = setup({ healthy: false });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    await assert.rejects(promote(t.deps), /failed its health check[\s\S]*back on v1\.0\.0/);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    assert.equal(t.rec().current, '1.0.0');
    assert.equal(t.rec().rollout, 0);
  });

  for (const promoteFails of ['before', 'after'] as const) {
    it(`puts traffic and the record back on current when the promote fails ${promoteFails} it is saved`, async () => {
      const t = setup({ promoteFails });
      await next(t.deps, '1.1.0');
      await rollout(t.deps, 25);
      await assert.rejects(promote(t.deps), /back on v1\.0\.0/);
      assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
      assert.equal(t.rec().current, '1.0.0');
      assert.equal(t.rec().rollout, 0);
    });
  }

  it('puts all traffic back on current when the promote deploy fails after it was applied', async () => {
    const t = setup({ deployFailsOnce: 'cf-v1.1.0@100%' });
    await next(t.deps, '1.1.0');
    await assert.rejects(promote(t.deps), /back on v1\.0\.0/);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    assert.equal(t.rec().current, '1.0.0');
  });

  it('gives next no traffic when the rollout cannot be saved', async () => {
    const t = setup({ rolloutFails: true });
    await next(t.deps, '1.1.0');
    await assert.rejects(rollout(t.deps, 25), /Versimo is down/);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
  });

  it('can roll back a rollout whose deploy failed', async () => {
    const t = setup({ deployFailsOnce: 'cf-untagged@75%' });
    await next(t.deps, '1.1.0');
    await assert.rejects(rollout(t.deps, 25), /deploy failed/);
    await rollback(t.deps);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    assert.equal(t.rec().rollout, 0);
  });

  it('uses the newest upload when a version is uploaded again', async () => {
    const t = setup();
    await next(t.deps, '1.1.0');
    await next(t.deps, '1.1.0');
    await promote(t.deps);
    assert.deepEqual(t.deploys.at(-1), ['cf-v1.1.0-again@100%']);
  });

  it('rolls back a next with traffic to current, then current to a tagged last', async () => {
    const t = setup();
    await next(t.deps, '1.1.0');
    await promote(t.deps);
    await next(t.deps, '1.2.0');
    await rollout(t.deps, 5);
    assert.deepEqual(t.deploys.at(-1), ['cf-v1.1.0@95%', 'cf-v1.2.0@5%']);

    await rollback(t.deps);
    assert.deepEqual(t.deploys.at(-1), ['cf-v1.1.0@100%']);
    assert.equal(t.rec().rollout, 0);

    await promote(t.deps);
    await rollback(t.deps);
    assert.deepEqual(t.deploys.at(-1), ['cf-v1.1.0@100%']);
    assert.deepEqual([t.rec().current, t.rec().next], ['1.1.0', null]);
  });

  it('refuses a lower version, a share outside 1 to 99, a second next with traffic and an untagged last', async () => {
    const t = setup();
    await assert.rejects(next(t.deps, '0.9.0'), /above current/);
    await assert.rejects(next(t.deps, 'latest'), /above current/);
    await assert.rejects(rollout(t.deps, 10), /no next/);
    await next(t.deps, '1.1.0');
    for (const share of [0, 100, 2.5]) await assert.rejects(rollout(t.deps, share), /1 to 99/);
    await rollout(t.deps, 50);
    await assert.rejects(next(t.deps, '1.2.0'), /50% of traffic/);

    const old = setup({ record: { last: '0.9.0' } });
    await assert.rejects(rollback(old.deps), /no Cloudflare tag/);
    assert.equal(old.deploys.length, 0);
  });

  it('shows the record and the live split', async () => {
    const t = setup();
    await status(t.deps);
    assert.match(t.lines[0]!, /current 1\.0\.0, next - at 0%/);
    assert.match(t.lines[1]!, /cf-untagged at 100%/);
  });

  it('picks one patch above current, or above a draft next, for next patch', async () => {
    assert.equal(nextPatch({ current: '1.0.0', next: null }), '1.0.1');
    assert.equal(nextPatch({ current: '1.0.0', next: '1.0.4' }), '1.0.5');
    assert.equal(nextPatch({ current: '1.2.0', next: '1.0.4' }), '1.2.1');
    assert.equal(nextPatch({ current: '2.0.0-rc.1', next: null }), '2.0.0');
    const t = setup();
    await next(t.deps, 'patch');
    assert.equal(t.rec().next, '1.0.1');
  });
});

describe('answersHealthy', () => {
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it('needs 200, status ok, db ok and the real read path ok', async () => {
    assert.equal(await answersHealthy(reply(200, { status: 'ok', db: 'ok', read: 'ok' }), 'https://v.test'), true);
    assert.equal(await answersHealthy(reply(503, { status: 'error', db: 'error', read: 'error' }), 'https://v.test'), false);
    assert.equal(await answersHealthy(reply(200, { status: 'ok', db: 'error', read: 'ok' }), 'https://v.test'), false);
    assert.equal(await answersHealthy(reply(200, { status: 'ok', db: 'ok' }), 'https://v.test'), false, 'a bare db ok without proof of the read path is not healthy');
    assert.equal(await answersHealthy(reply(200, { status: 'ok', db: 'ok', read: 'error' }), 'https://v.test'), false);
  });
  it('with a version id, needs that version to be the one answering', async () => {
    const live = reply(200, { status: 'ok', db: 'ok', read: 'ok', version: 'cf-v1.1.0' });
    assert.equal(await answersHealthy(live, 'https://v.test', 'cf-v1.1.0'), true);
    assert.equal(await answersHealthy(live, 'https://v.test', 'cf-v1.2.0'), false);
    assert.equal(await answersHealthy(reply(200, { status: 'ok', db: 'ok', read: 'ok' }), 'https://v.test', 'cf-v1.1.0'), false);
  });
  it('a network error is unhealthy, not a crash', async () => {
    const broken = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    assert.equal(await answersHealthy(broken, 'https://v.test'), false);
  });
});
