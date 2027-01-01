import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { draftNext, promote as promoteRecord, rollback as rollbackRecord, setRollout, type ModuleRecord } from '../../src/index.js';
import type { DeployClient, DeployModule } from '../../src/index.js';
import { builtFrom, CommandError, next, nextPatch, probeHealth, promote, rollback, rollout, runCommand, status, waitHealthy, type HealthAnswer, type ReleaseDeps } from '../scripts/release.js';

/** A fake Cloudflare (versions with tags and a traffic split) and a fake versimo.dev record. */
function setup(opts: { healthy?: boolean; record?: Partial<ModuleRecord>; promoteFails?: 'before' | 'after'; deployFailsOnce?: string; rolloutFails?: boolean; secretChangedFor?: string[]; rollbackCancels?: boolean; networkFailures?: number; networkFailsOn?: string } = {}) {
  let rec: ModuleRecord = { module: 'api', last: null, current: '1.0.0', next: null, rollout: 0, healthy: true, updatedAt: '2026-11-30T00:00:00Z', ...opts.record };
  // The live version from before Versimo has no tag.
  const versions: { id: string; tag?: string; message?: string }[] = [{ id: 'cf-untagged' }];
  let split: { version_id: string; percentage: number }[] = [{ version_id: 'cf-untagged', percentage: 100 }];
  const deploys: string[][] = [];
  const forced: string[] = [];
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
    sendPages: async () => ({ pages: 0, unknown: [] }),
    publishBundle: async () => {
      throw new Error('not used');
    },
  };
  const calls: string[] = [];
  const uploads: string[][] = [];
  let networkLeft = opts.networkFailures ?? 0;
  const run = (cmd: string, args: string[]) => {
    assert.equal(cmd, 'npx');
    const a = args.slice(1);
    calls.push(a.slice(0, 2).join(' '));
    if (networkLeft > 0 && calls.at(-1) === (opts.networkFailsOn ?? 'deployments status')) {
      networkLeft--;
      throw new CommandError('npx wrangler failed', 'TypeError: fetch failed');
    }
    if (a[0] === 'deployments' && a[1] === 'status') return JSON.stringify({ versions: split });
    if (a[0] === 'versions' && a[1] === 'list') {
      return JSON.stringify(versions.map((v) => ({ id: v.id, annotations: v.tag ? { 'workers/tag': v.tag, ...(v.message ? { 'workers/message': v.message } : {}) } : {} })));
    }
    if (a[0] === 'versions' && a[1] === 'upload') {
      uploads.push(a);
      const tag = a[a.indexOf('--tag') + 1]!;
      const again = versions.some((v) => v.tag === tag) ? '-again' : '';
      versions.push({ id: `cf-${tag}${again}`, tag, message: a[a.indexOf('--message') + 1] });
      return `Worker Version ID: cf-${tag}${again}`;
    }
    if (a[0] === 'versions' && a[1] === 'deploy') {
      assert.ok(a.includes('--yes'));
      const specs = a.slice(2, a.indexOf('--message'));
      // Cloudflare refuses an older version once a secret has changed, and `versions deploy` cannot force it.
      if (opts.secretChangedFor?.some((id) => specs.includes(`${id}@100%`))) {
        throw new CommandError('npx wrangler versions deploy failed', 'A request to the Cloudflare API failed.\n  A secret has changed. [code: 10220]');
      }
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
    if (a[0] === 'rollback') {
      assert.ok(a.includes('--yes') && a.includes('--message'));
      const id = a[1]!;
      if (opts.rollbackCancels) return 'Aborting rollback...';
      forced.push(id);
      split = [{ version_id: id, percentage: 100 }];
      return `? The following secrets have changed since version ${id} was deployed. Please confirm you wish to continue with the rollback\n  * SESSION_SECRET\n  * CLIENT_SECRET\n🤖 Using fallback value in non-interactive context: yes\n`;
    }
    throw new Error(`unexpected wrangler ${a.join(' ')}`);
  };
  const lines: string[] = [];
  const waits: number[] = [];
  const checked: Array<string | undefined> = [];
  const replaced: Array<string | undefined> = [];
  const deps: ReleaseDeps = {
    versimo,
    run,
    healthy: async (versionId, oldId) => {
      checked.push(versionId);
      replaced.push(oldId);
      return opts.healthy ?? true;
    },
    log: (l) => lines.push(l),
    pause: (ms) => void waits.push(ms),
  };
  // `wrangler secret put` puts a new, untagged version live, outside the script.
  const secretPut = () => {
    versions.push({ id: 'cf-secret' });
    split = [{ version_id: 'cf-secret', percentage: 100 }];
  };
  return { deps, calls, uploads, waits, deploys, forced, lines, checked, replaced, secretPut, rec: () => rec, split: () => split };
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
    assert.deepEqual(t.replaced, ['cf-untagged'], 'and knows which version it replaces');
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

  it('checks the health of last after going back to it, and fails when it is not healthy', async () => {
    const t = setup();
    await next(t.deps, '1.1.0');
    await promote(t.deps);
    await next(t.deps, '1.2.0');
    await promote(t.deps);
    t.checked.length = 0;
    t.deps.healthy = async (id) => {
      t.checked.push(id);
      return false;
    };
    await assert.rejects(rollback(t.deps), /v1\.1\.0 has all the traffic but fails its health check/);
    assert.deepEqual(t.checked, ['cf-v1.1.0']);
    // The record follows the traffic even though the check failed.
    assert.deepEqual(t.split(), [{ version_id: 'cf-v1.1.0', percentage: 100 }]);
    assert.equal(t.rec().current, '1.1.0');
  });

  it('checks the health of current after taking next off, and fails when it is not healthy', async () => {
    const t = setup({ healthy: false });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    await assert.rejects(rollback(t.deps), /v1\.0\.0 has all the traffic but fails its health check/);
    assert.deepEqual(t.checked, ['cf-untagged']);
    assert.equal(t.rec().rollout, 0);
  });

  it('says the health check failed even when the record cannot be saved either', async () => {
    const t = setup({ healthy: false });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    t.deps.versimo.rollout = async () => {
      throw new Error('Versimo is down');
    };
    await assert.rejects(rollback(t.deps), /Versimo is down/);
    assert.match(t.lines.join('\n'), /fails its health check/);
  });

  it('says when current fails its health check too after a failed promote', async () => {
    const t = setup({ healthy: false });
    await next(t.deps, '1.1.0');
    await assert.rejects(promote(t.deps), /back on v1\.0\.0/);
    assert.deepEqual(t.checked, ['cf-v1.1.0', 'cf-untagged']);
    assert.match(t.lines.join('\n'), /v1\.0\.0 fails its health check too/);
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

describe('a release that adds Worker secrets', () => {
  it('uploads them with next, so nothing changes on live until promote', async () => {
    const t = setup();
    await next(t.deps, 'patch', 'a'.repeat(40), '/tmp/keys.json');
    assert.deepEqual(t.uploads.at(-1)!.slice(-2), ['--secrets-file', '/tmp/keys.json']);
    assert.equal(t.deploys.length, 0);
    const plain = setup();
    await next(plain.deps, 'patch');
    assert.ok(!plain.uploads.at(-1)!.includes('--secrets-file'));
  });
});

describe('a second deploy of the same commit', () => {
  const sha = '7bb65c0f1d2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b';

  it('sees that current was built from the commit, so no second release is made', async () => {
    const t = setup();
    assert.equal(await builtFrom(t.deps, sha), false, 'the first deploy has nothing to skip');
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    assert.equal(t.rec().current, '1.0.1');
    assert.equal(await builtFrom(t.deps, sha), true, 'the second run for this merge ends here');
    assert.equal(t.rec().last, '1.0.0', 'last still holds the code from before the merge');
  });

  it('releases another commit, and a commit that differs late in the id', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    assert.equal(await builtFrom(t.deps, '8cc65c0f1d2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b'), false);
    assert.equal(await builtFrom(t.deps, '7bb65c0f1d2fFFFFFFFFFFFFFFFFFFFFFFFFFFFF'), false);
  });

  it('is not fooled by a next that holds the commit but was never promoted', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    assert.equal(await builtFrom(t.deps, sha), false, 'current is still the old version');
  });

  it('fails when the record was promoted but the old version still serves', async () => {
    const t = setup({ promoteFails: 'after' });
    t.deps.versimo.rollback = async () => {
      throw new Error('Versimo is down');
    };
    await next(t.deps, 'patch', sha);
    await assert.rejects(promote(t.deps), /Versimo is down/);
    assert.equal(t.rec().current, '1.0.1');
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    await assert.rejects(builtFrom(t.deps, sha), /cf-v1\.0\.1.*serves cf-untagged at 100%.*npx versimo rollback api/);
  });

  it('fails when current only has a share of the traffic', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 10);
    await assert.rejects(builtFrom(t.deps, sha), (error: Error) => {
      assert.match(error.message, /serves cf-v1\.0\.1 at 90%, cf-v1\.1\.0 at 10%/);
      assert.match(error.message, /next v1\.1\.0 is rolling out.*release -- promote.*release -- rollback/);
      assert.doesNotMatch(error.message, /versimo rollback api/);
      return true;
    });
  });

  it('asks for a patch, not a rollback, when a change outside the script went live', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    t.secretPut();
    await assert.rejects(builtFrom(t.deps, sha), (error: Error) => {
      assert.match(error.message, /serves cf-secret at 100%.*outside this script.*release -- next patch.*Do not roll back/);
      assert.doesNotMatch(error.message, /versimo rollback api/);
      return true;
    });
    // The way out it names: the patch goes live and the record matches what serves.
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    assert.equal(await builtFrom(t.deps, sha), true);
  });

  it('sets the rollout to 0 before a patch when a secret changed during a rollout', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 10);
    t.secretPut();
    await assert.rejects(builtFrom(t.deps, sha), (error: Error) => {
      assert.match(error.message, /during the rollout of next v1\.1\.0.*versimo rollout api 0.*release -- next patch.*Do not roll back/);
      assert.doesNotMatch(error.message, /release -- (promote|rollback)|versimo rollback api/);
      return true;
    });
    // The way out it names: with no rollout on the record the patch is accepted and goes live.
    await t.deps.versimo.rollout('api', 0);
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    assert.equal(await builtFrom(t.deps, sha), true);
    assert.deepEqual(t.forced, []);
  });

  it('asks to finish or undo by hand when a next with no rollout stayed live', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    await next(t.deps, '1.1.0');
    const run = t.deps.run;
    t.deps.run = (cmd, args) => {
      if (args.includes('cf-v1.0.1@100%')) throw new Error('Cloudflare is down');
      return run(cmd, args);
    };
    t.deps.healthy = async () => false;
    await assert.rejects(promote(t.deps), /Cloudflare is down/);
    await assert.rejects(builtFrom(t.deps, sha), (error: Error) => {
      assert.match(error.message, /serves cf-v1\.1\.0 at 100%.*next v1\.1\.0 is live.*release -- promote.*wrangler rollback cf-v1\.0\.1 --name versimo-api.*Do not run npx versimo rollback api/);
      return true;
    });
    assert.deepEqual([t.rec().current, t.rec().next, t.rec().rollout], ['1.0.1', '1.1.0', 0]);
  });

  it('does not take a tagged upload for a change outside the script', async () => {
    const t = setup();
    await next(t.deps, 'patch', sha);
    await promote(t.deps);
    await next(t.deps, '1.0.2');
    await next(t.deps, '1.0.3');
    t.deps.run('npx', ['wrangler', 'versions', 'deploy', 'cf-v1.0.2@100%', '--message', 'by hand', '--yes']);
    await assert.rejects(builtFrom(t.deps, sha), (error: Error) => {
      assert.match(error.message, /serves cf-v1\.0\.2 at 100%.*npx versimo rollback api/);
      assert.doesNotMatch(error.message, /outside this script/);
      return true;
    });
  });

  it('refuses a commit id that is not a full hash', async () => {
    const t = setup();
    await assert.rejects(builtFrom(t.deps, 'main'), /full commit id/);
    await assert.rejects(builtFrom(t.deps, ''), /full commit id/);
  });
});

// The workflow runs the script itself and reads what built prints.
describe('the release script', () => {
  const sha = '7bb65c0f1d2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b';

  it('records the commit on next, then answers built with yes, no or an error', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'release-cli-'));
    const state = join(dir, 'state.json');
    // A fake npx in place of Wrangler: it keeps the uploaded version and the live version in a file.
    writeFileSync(
      join(dir, 'npx'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(3);
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const flag = (name) => args[args.indexOf(name) + 1];
if (args[1] === 'upload') {
  s.version = { id: 'cf-next', annotations: { 'workers/tag': flag('--tag'), 'workers/message': flag('--message') } };
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
} else if (args[1] === 'list') console.log(JSON.stringify([s.version]));
else console.log(JSON.stringify({ versions: [{ version_id: s.live, percentage: 100 }] }));
`,
    );
    chmodSync(join(dir, 'npx'), 0o755);
    const set = (live: string) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), live }));
    writeFileSync(state, JSON.stringify({ live: 'cf-old' }));

    const record = { module: 'api', last: null, current: '1.0.0', next: null as string | null, rollout: 0, healthy: true, updatedAt: '2026-11-30T00:00:00Z' };
    const server = createServer((req, res) => {
      if (req.url === '/api/deploy/modules/api/draft') record.next = '1.0.1';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ module: record, modules: [record] }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const script = fileURLToPath(new URL('../scripts/release.ts', import.meta.url));
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, VERSIMO_DEPLOY_KEY: 'vdk_test', VERSIMO_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    const release = (...args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
        execFile(process.execPath, ['--import', 'tsx', script, ...args], { env, timeout: 30_000 }, (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout, stderr }));
      });

    assert.equal((await release('next', 'patch', '--commit', sha)).code, 0);
    // What a saved promote leaves in the record.
    Object.assign(record, { last: '1.0.0', current: '1.0.1', next: null });

    set('cf-next');
    assert.deepEqual(await release('built', sha), { code: 0, stdout: 'yes\n', stderr: '' });
    assert.deepEqual(await release('built', '8cc65c0f1d2e3a4b5c6d7e8f9a0b1c2d3e4f5a6b'), { code: 0, stdout: 'no\n', stderr: '' });

    set('cf-old');
    const mismatch = await release('built', sha);
    assert.deepEqual([mismatch.code, mismatch.stdout], [1, '']);
    assert.match(mismatch.stderr, /serves cf-old at 100%/);
  });
});

describe('read only Wrangler calls on a network error', () => {
  it('tries the status read again and then reports it', async () => {
    const t = setup({ networkFailures: 2 });
    await status(t.deps);
    assert.equal(t.calls.filter((c) => c === 'deployments status').length, 3);
    assert.deepEqual(t.waits, [5000, 10000]);
    assert.ok(t.lines.some((l) => /cloudflare: cf-untagged at 100%/.test(l)));
  });

  it('tries the versions list again, so a promote still finds next', async () => {
    const t = setup({ networkFailures: 1, networkFailsOn: 'versions list' });
    await next(t.deps, '1.1.0');
    await promote(t.deps);
    assert.equal(t.rec().current, '1.1.0');
    assert.equal(t.waits.length, 1);
  });

  it('gives up after four tries with the original error', async () => {
    const t = setup({ networkFailures: 9 });
    await assert.rejects(status(t.deps), (error: unknown) => error instanceof CommandError && /fetch failed/.test(error.output));
    assert.equal(t.calls.filter((c) => c === 'deployments status').length, 4);
  });

  it('does not try again after another failure', async () => {
    const t = setup();
    const run = t.deps.run;
    let n = 0;
    t.deps.run = (cmd, args) => {
      if (args.includes('status')) {
        n++;
        throw new CommandError('npx wrangler failed', 'Authentication error [code: 10000]');
      }
      return run(cmd, args);
    };
    await assert.rejects(status(t.deps));
    assert.equal(n, 1);
  });

  it('never tries an upload or a deploy again', async () => {
    const t = setup();
    const run = t.deps.run;
    const seen: string[] = [];
    t.deps.run = (cmd, args) => {
      const a = args.slice(1, 3).join(' ');
      if (a === 'versions upload') {
        seen.push(a);
        throw new CommandError('npx wrangler failed', 'TypeError: fetch failed');
      }
      return run(cmd, args);
    };
    await assert.rejects(next(t.deps, '1.1.0'));
    assert.deepEqual(seen, ['versions upload']);
    assert.equal(t.rec().next, null, 'the record is not changed when the upload failed');
  });

  it('runs versions deploy once', async () => {
    const t = setup({ networkFailures: 9, networkFailsOn: 'versions deploy' });
    await next(t.deps, '1.1.0');
    await assert.rejects(rollout(t.deps, 25), (error: unknown) => error instanceof CommandError && /fetch failed/.test(error.output));
    assert.equal(t.calls.filter((c) => c === 'versions deploy').length, 1);
    assert.deepEqual(t.waits, []);
  });

  it('runs a forced rollback once', async () => {
    const t = setup({ secretChangedFor: ['cf-untagged'], networkFailures: 9, networkFailsOn: 'rollback cf-untagged' });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    await assert.rejects(rollback(t.deps), (error: unknown) => error instanceof CommandError && /fetch failed/.test(error.output));
    assert.equal(t.calls.filter((c) => c === 'rollback cf-untagged').length, 1);
    assert.deepEqual(t.waits, []);
  });
});

describe('the way back after a Worker secret changed', () => {
  const said = (lines: string[]) => lines.join('\n');

  it('forces current back after a failed promote and says the old secret values are live', async () => {
    const t = setup({ healthy: false, secretChangedFor: ['cf-untagged'] });
    await next(t.deps, '1.1.0');
    await assert.rejects(promote(t.deps), /back on v1\.0\.0/);
    assert.deepEqual(t.forced, ['cf-untagged']);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    assert.equal(t.rec().rollout, 0);
    assert.match(said(t.lines), /FORCED.*old secret values/);
    assert.match(said(t.lines), /SESSION_SECRET, CLIENT_SECRET/);
    assert.match(said(t.lines), /not healthy/);
  });

  it('forces current back when a rollout is rolled back', async () => {
    const t = setup({ secretChangedFor: ['cf-untagged'] });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    await rollback(t.deps);
    assert.deepEqual(t.forced, ['cf-untagged']);
    assert.equal(t.rec().rollout, 0);
    assert.doesNotMatch(said(t.lines), /not healthy/);
  });

  it('forces last back', async () => {
    const secretChangedFor: string[] = [];
    const t = setup({ secretChangedFor });
    await next(t.deps, '1.1.0');
    await promote(t.deps);
    await next(t.deps, '1.2.0');
    await promote(t.deps);
    secretChangedFor.push('cf-v1.1.0');
    await rollback(t.deps);
    assert.deepEqual(t.forced, ['cf-v1.1.0']);
    assert.equal(t.rec().current, '1.1.0');
  });

  it('never forces when Cloudflare accepts the deploy or fails for another reason', async () => {
    const t = setup({ deployFailsOnce: 'cf-v1.1.0@100%' });
    await next(t.deps, '1.1.0');
    await assert.rejects(promote(t.deps), /back on v1\.0\.0/);
    assert.deepEqual(t.forced, []);
    assert.doesNotMatch(said(t.lines), /FORCED/);

    const other = setup({ deployFailsOnce: 'cf-untagged@100%' });
    await next(other.deps, '1.1.0');
    await rollout(other.deps, 25);
    await assert.rejects(rollback(other.deps), /versions deploy failed/);
    assert.deepEqual(other.forced, []);
  });

  it('fails and leaves the record alone when the forced rollback did not move traffic', async () => {
    const t = setup({ secretChangedFor: ['cf-untagged'], rollbackCancels: true });
    await next(t.deps, '1.1.0');
    await rollout(t.deps, 25);
    await assert.rejects(rollback(t.deps), /did not move traffic/);
    assert.equal(t.rec().rollout, 25);
  });
});

describe('runCommand', () => {
  it('returns stdout, and on failure keeps what the command printed', () => {
    assert.equal(runCommand(process.execPath, ['-e', 'process.stdout.write("ok")']), 'ok');
    assert.throws(
      () => runCommand(process.execPath, ['-e', 'process.stderr.write("[code: 10220]"); process.exit(1)']),
      (error: unknown) => error instanceof CommandError && error.output.includes('[code: 10220]'),
    );
  });
});

describe('probeHealth', () => {
  const reply = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;

  it('reads the status, db, read and version of an answer', async () => {
    const body = JSON.stringify({ status: 'ok', db: 'ok', read: 'ok', version: 'cf-v1.1.0' });
    assert.deepEqual(await probeHealth(reply(200, body), 'https://v.test'), { status: 200, ok: true, db: 'ok', read: 'ok', version: 'cf-v1.1.0' });
  });

  it('is healthy only with 200, status ok, db ok and the real read path ok', async () => {
    const ok = async (status: number, body: object) => (await probeHealth(reply(status, JSON.stringify(body)), 'https://v.test')).ok;
    assert.equal(await ok(200, { status: 'ok', db: 'ok', read: 'ok' }), true);
    assert.equal(await ok(503, { status: 'ok', db: 'ok', read: 'ok' }), false);
    assert.equal(await ok(503, { status: 'error', db: 'error', read: 'error' }), false);
    assert.equal(await ok(200, { status: 'ok', db: 'error', read: 'ok' }), false);
    assert.equal(await ok(200, { status: 'ok', db: 'ok' }), false, 'a bare db ok without proof of the read path is not healthy');
    assert.equal(await ok(200, { status: 'ok', db: 'ok', read: 'error' }), false);
  });

  it('a network error or a page that is not JSON is unhealthy, not a crash', async () => {
    const broken = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    assert.deepEqual(await probeHealth(broken, 'https://v.test'), { status: null, ok: false, db: null, read: null, version: null });
    for (const body of ['<html>error</html>', 'null', '']) {
      assert.deepEqual(await probeHealth(reply(502, body), 'https://v.test'), { status: 502, ok: false, db: null, read: null, version: null });
    }
  });

  it('keeps only expected values, because the lines go to a public log', async () => {
    const body = JSON.stringify({ status: 'ok', db: 'postgres://db.internal', read: { host: 'x' }, version: 'https://db.internal/a b' });
    assert.deepEqual(await probeHealth(reply(200, body), 'https://v.test'), { status: 200, ok: false, db: null, read: null, version: null });
  });
});

describe('waitHealthy', () => {
  const answer = (version: string | null, ok = true): HealthAnswer => ({ status: ok ? 200 : 503, ok, db: ok ? 'ok' : 'error', read: ok ? 'ok' : 'error', version });
  const silence: HealthAnswer = { status: null, ok: false, db: null, read: null, version: null };
  const OLD = answer('cf-old');
  const NEW = answer('cf-new');

  /** Runs on a fake clock. The answers come in order and the last one repeats. */
  function waiting(...answers: HealthAnswer[]) {
    let ms = 0;
    let tries = 0;
    const lines: string[] = [];
    const run = (versionId?: string, oldId?: string) =>
      waitHealthy(
        {
          probe: async () => answers[Math.min(tries++, answers.length - 1)]!,
          sleep: async (wait) => void (ms += wait),
          now: () => ms,
          log: (line) => lines.push(line),
        },
        versionId,
        oldId,
      );
    return { run, lines, tries: () => tries, seconds: () => ms / 1000 };
  }

  it('passes at once when the new version answers healthy', async () => {
    const w = waiting(NEW);
    assert.equal(await w.run('cf-new', 'cf-old'), true);
    assert.deepEqual([w.tries(), w.seconds()], [1, 0]);
  });

  it('keeps waiting past 5 tries while the old version still answers healthy', async () => {
    const w = waiting(...Array<HealthAnswer>(10).fill(OLD), NEW);
    assert.equal(await w.run('cf-new', 'cf-old'), true);
    assert.deepEqual([w.tries(), w.seconds()], [11, 30]);
  });

  it('gives up after 60 seconds when the switch never comes', async () => {
    const w = waiting(OLD);
    assert.equal(await w.run('cf-new', 'cf-old'), false);
    assert.equal(w.seconds(), 60);
  });

  for (const [name, bad] of [
    ['the new version answers unhealthy', answer('cf-new', false)],
    ['the old version answers unhealthy', answer('cf-old', false)],
    ['nothing answers', silence],
    ['a third version answers', answer('cf-other')],
    ['no version is named', answer(null)],
  ] as const) {
    it(`gives up after 5 tries when ${name}`, async () => {
      const w = waiting(bad);
      assert.equal(await w.run('cf-new', 'cf-old'), false);
      assert.deepEqual([w.tries(), w.seconds()], [5, 12]);
    });
  }

  it('counts 5 bad tries in all, also after or between answers from the old version', async () => {
    const bad = answer('cf-new', false);
    const w = waiting(OLD, OLD, bad, OLD, bad, bad, bad, bad, NEW);
    assert.equal(await w.run('cf-new', 'cf-old'), false);
    assert.equal(w.tries(), 8);
  });

  it('without the old version, another version answering gets 5 tries', async () => {
    const w = waiting(OLD);
    assert.equal(await w.run('cf-new'), false);
    assert.equal(w.tries(), 5);
  });

  it('without a version, any healthy answer passes', async () => {
    assert.equal(await waiting(OLD).run(), true);
  });

  it('logs every try with its fields and the seconds since the switch, and nothing else', async () => {
    const w = waiting(OLD, silence, NEW);
    assert.equal(await w.run('cf-new', 'cf-old'), true);
    assert.deepEqual(w.lines, [
      'health try 1, 0s after the switch: status 200, db ok, read ok, version cf-old',
      'health try 2, 3s after the switch: status none, db none, read none, version none',
      'health try 3, 6s after the switch: status 200, db ok, read ok, version cf-new',
    ]);
  });

  it('a promote whose switch never comes still goes back to current', async () => {
    const t = setup();
    await next(t.deps, '1.1.0');
    const w = waiting(answer('cf-untagged'));
    t.deps.healthy = w.run;
    await assert.rejects(promote(t.deps), /failed its health check[\s\S]*back on v1\.0\.0/);
    assert.equal(w.seconds(), 60);
    assert.deepEqual(t.split(), [{ version_id: 'cf-untagged', percentage: 100 }]);
    assert.deepEqual([t.rec().current, t.rec().rollout], ['1.0.0', 0]);
  });
});
