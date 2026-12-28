import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import type postgres from 'postgres';

import worker, { aiCreditsFrom, closeAfter, createWorker, type Env } from '../src/worker.js';

describe('worker', () => {
  it('follows a changed issuer in the same isolate', async () => {
    mock.method(globalThis, 'fetch', async (input: string) => {
      const issuer = input.replace('/.well-known/openid-configuration', '');
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
      });
    });
    const env = (issuer: string): Env => ({
      HYPERDRIVE: { connectionString: 'postgres://nobody@127.0.0.1:1/none' },
      ISSUER: issuer,
      CLIENT_ID: 'versimo',
      APP_ORIGIN: 'https://versimo.test',
      CLIENT_SECRET: 'client-secret',
      SESSION_SECRET: 'a-session-secret-that-is-long-enough-1234',
    });
    for (const issuer of ['https://one.example', 'https://two.example']) {
      const res = await worker.fetch(new Request('https://versimo.test/api/auth/login'), env(issuer), {
        waitUntil: () => {},
      });
      assert.match(res.headers.get('location')!, new RegExp(`^${issuer}/authorize\\?`));
    }
    mock.restoreAll();
  });
});

describe('free AI credits setting', () => {
  const AI = { run: async () => ({}) };
  it('needs both the binding and a whole number cap, and never passes the free daily amount', () => {
    assert.equal(aiCreditsFrom({}), undefined);
    assert.equal(aiCreditsFrom({ AI }), undefined);
    assert.equal(aiCreditsFrom({ AI_CREDITS_DAILY_NEURONS: '10' }), undefined);
    for (const cap of ['0', '-1', '1.5', 'many']) assert.equal(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: cap }), undefined);
    assert.equal(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: '8000' })!.dailyCap, 8000);
    assert.equal(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: '8000' })!.backup, undefined);
    assert.equal(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: '8000', OPENROUTER_API_KEY: '' })!.backup, undefined);
    assert.ok(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: '8000', OPENROUTER_API_KEY: 'sk' })!.backup);
    assert.equal(aiCreditsFrom({ OPENROUTER_API_KEY: 'sk' }), undefined);
    assert.equal(aiCreditsFrom({ AI, AI_CREDITS_DAILY_NEURONS: '50000' })!.dailyCap, 10_000);
  });
});

describe('old lessons', () => {
  it('are cleared by the first request of a day only, after the answer, and never break it', async () => {
    for (const fails of [false, true]) {
      let cleared = 0;
      const sql = Object.assign(async () => [{ ok: 1 }], {
        begin: async () => {
          cleared++;
          if (fails) throw new Error('database');
        },
        end: async () => {},
      }) as unknown as postgres.Sql;
      const worker = createWorker(() => sql);
      const pending: Promise<unknown>[] = [];
      const env = { ISSUER: 'https://accounts.example/api/auth', HYPERDRIVE: { connectionString: '' } } as Env;
      const get = () => worker.fetch(new Request('https://versimo.test/api/health'), env, { waitUntil: (p) => void pending.push(p) });
      const errors = mock.method(console, 'error', () => {});
      const logs = mock.method(console, 'log', () => {});
      try {
        // Read before the clean-up has ended, so it cannot have changed the answer.
        assert.deepEqual([(await get()).status, (await get()).status], [200, 200]);
        await Promise.all(pending);
      } finally {
        errors.mock.restore();
        logs.mock.restore();
      }
      assert.equal(cleared, 1);
    }
  });
});

describe('database connection', () => {
  it('stays open until the work after the answer has finished, then closes once', async () => {
    let ended = 0;
    const sql = { end: async () => void ended++ } as never;
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const failing = Promise.reject(new Error('review failed'));
    const kept: Promise<unknown>[] = [];
    closeAfter(sql, [slow, failing], { waitUntil: (p) => void kept.push(p) });
    assert.equal(kept.length, 1);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(ended, 0);
    finish();
    await kept[0];
    assert.equal(ended, 1);
  });

  it('closes nothing when no connection was opened', () => {
    const kept: Promise<unknown>[] = [];
    closeAfter(undefined, [], { waitUntil: (p) => void kept.push(p) });
    assert.equal(kept.length, 0);
  });
});
