import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';

const ORIGIN = 'https://versimo.test';
const PATH = '/api/issue-reports/intake';

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
};

const report = { app: 'versimo', client: 'versimo-site', page: '/', message: 'The button does nothing.' };

function setup() {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const send = (body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
    app(
      new Request(`${ORIGIN}${PATH}`, {
        method,
        headers: { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7', ...headers },
        body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
  return { store, send };
}

describe('issue report intake', () => {
  it('saves a report from a signed out visitor and echoes nothing', async () => {
    const { store, send } = setup();
    const res = await send({ ...report, extra: 'ignored' });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { received: true });
    const [saved] = store.reports();
    assert.deepEqual(
      { app: saved!.app, client: saved!.client, page: saved!.page, message: saved!.message },
      report,
    );
    assert.ok(!JSON.stringify(saved).includes('203.0.113.7'), 'the address is never kept');
  });

  it('takes a null or missing client, and keeps only the path of the page', async () => {
    const { store, send } = setup();
    assert.equal((await send({ ...report, client: null, page: '/app?code=secret#token' })).status, 201);
    assert.equal((await send({ app: 'versimo', page: '/app', message: 'x' })).status, 201);
    assert.deepEqual(store.reports().map((r) => [r.client, r.page]), [[null, '/app'], [null, '/app']]);
  });

  it('trims the message and drops characters Postgres cannot hold', async () => {
    const { store, send } = setup();
    assert.equal((await send({ ...report, message: '  a\u0000b\ud800c 😀  ' })).status, 201);
    assert.equal(store.reports()[0]!.message, 'abc 😀');
  });

  it('takes a message of 2000 characters and refuses a longer one', async () => {
    const { send } = setup();
    assert.equal((await send({ ...report, message: 'é'.repeat(2000) })).status, 201);
    assert.equal((await send({ ...report, message: 'é'.repeat(2001) })).status, 400);
  });

  it('refuses a report with a bad or missing field', async () => {
    const { store, send } = setup();
    for (const bad of [
      { app: undefined },
      { app: 'Versimo App' },
      { app: 'a'.repeat(65) },
      { client: 7 },
      { client: '<script>' },
      { page: undefined },
      { page: 'https://elsewhere.test/' },
      { page: `/${'a'.repeat(500)}` },
      { message: undefined },
      { message: ' \u0000 ' },
      { message: ['x'] },
    ]) {
      const res = await send({ ...report, ...bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.ok(!(await res.text()).includes('script'));
    }
    for (const body of ['', 'not json', '[]', 'null', '"text"']) assert.equal((await send(body)).status, 400, body);
    assert.equal(store.reports().length, 0);
  });

  it('refuses another origin, another content type, another method and a large body', async () => {
    const { store, send } = setup();
    assert.equal((await send(report, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await send(report, { origin: '' })).status, 403);
    assert.equal((await send(report, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await send(report, {}, 'GET')).status, 405);
    assert.equal((await send({ ...report, extra: 'x'.repeat(20_000) })).status, 413);
    assert.equal(store.reports().length, 0);
  });

  it('limits each sender, counting an IPv6 /64 as one sender', async () => {
    const { send } = setup();
    for (let i = 0; i < 5; i += 1) assert.equal((await send(report)).status, 201);
    const limited = await send(report);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '600');
    assert.equal((await send(report, { 'cf-connecting-ip': '203.0.113.8' })).status, 201);

    for (let i = 0; i < 5; i += 1) {
      assert.equal((await send(report, { 'cf-connecting-ip': `2001:db8:1:2::${i + 1}` })).status, 201);
    }
    assert.equal((await send(report, { 'cf-connecting-ip': '2001:0db8:0001:0002:ffff:ffff:ffff:ffff' })).status, 429);
    assert.equal((await send(report, { 'cf-connecting-ip': '2001:db8:1:3::1' })).status, 201);
  });

  it('asks the sender to try again when another report is being saved', async () => {
    const { store, send } = setup();
    store.addIssueReport = async () => 'busy';
    const res = await send(report);
    // Below 500, so the Worker does not report it as an error.
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '1');
  });

  it('deletes reports after 180 days', async () => {
    const { store } = setup();
    const limits = { perSender: 5, senderSeconds: 600, perDay: 500, keepDays: 180, keepSenderSeconds: 86_400, forwardPerSender: 3 };
    const add = (message: string, daysAgo: number) =>
      store.addIssueReport({ ...report, message, sender: message }, limits, new Date(Date.now() - daysAgo * 86_400_000));
    await add('old', 181);
    await add('recent', 179);
    await add('new', 0);
    assert.deepEqual(store.reports().map((r) => r.message), ['recent', 'new']);
  });

  it('stops taking reports once the day is full', async () => {
    const { send } = setup();
    for (let i = 0; i < 500; i += 1) {
      assert.equal((await send(report, { 'cf-connecting-ip': `10.0.${i >> 8}.${i & 255}` })).status, 201);
    }
    const res = await send(report, { 'cf-connecting-ip': '198.51.100.1' });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '3600');
  });
});
