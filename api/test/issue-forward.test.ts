import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { forwardIssueReports, ISSUE_CHAT_INTAKE, ISSUE_FORWARD_RULES, type IssueForward } from '../src/issue-forward.js';
import { ISSUE_REPORT_LIMITS } from '../src/issue-reports.js';
import { MemoryStore } from '../src/memory-store.js';
import { issueForwardFrom } from '../src/worker.js';

const ORIGIN = 'https://versimo.test';
const target: IssueForward = { url: ISSUE_CHAT_INTAKE, token: 'ls0d_test', access: { clientId: 'id.access', clientSecret: 'secret' } };

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
};

function lucaversia() {
  const other = { status: 201, down: false, sent: [] as { url: string; init: RequestInit; body: Record<string, unknown> }[] };
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    if (other.down) throw new Error('network');
    other.sent.push({ url: String(input), init: init!, body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: other.status });
  }) as typeof fetch;
  return { other, fake };
}

const add = (store: MemoryStore, message: string, daysAgo = 0) =>
  store.addIssueReport(
    { app: 'versimo', client: 'versimo-site', page: '/', message, sender: message },
    { ...ISSUE_REPORT_LIMITS },
    new Date(Date.now() - daysAgo * 86_400_000),
  );

describe('issue report forwarding', () => {
  const send = (app: ReturnType<typeof createApp>, message: string) =>
    app(
      new Request(`${ORIGIN}/api/issue-reports/intake`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ app: 'versimo', client: 'versimo-site', page: '/', message }),
      }),
    );

  it('sends a saved report once, with the token and the Access pair', async () => {
    const { other, fake } = lucaversia();
    const app = createApp({ store: new MemoryStore(), config: { ...config, issueForward: target }, fetch: fake });
    assert.equal((await send(app, 'Broken')).status, 201);
    assert.equal(other.sent.length, 1);
    const { url, init, body } = other.sent[0]!;
    assert.equal(url, 'https://lucaversia.dev/api/issue-reports/chat');
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(init.headers, {
      'content-type': 'application/json',
      authorization: 'Bearer ls0d_test',
      'cf-access-client-id': 'id.access',
      'cf-access-client-secret': 'secret',
    });
    assert.deepEqual(body, { app: 'versimo', client: 'versimo-site', page: '/', message: 'Broken' });
    assert.equal((await send(app, 'Also broken')).status, 201);
    assert.deepEqual(other.sent.map((s) => s.body.message), ['Broken', 'Also broken']);
  });

  it('sends nothing while it is off', async () => {
    const { other, fake } = lucaversia();
    const app = createApp({ store: new MemoryStore(), config, fetch: fake });
    assert.equal((await send(app, 'Broken')).status, 201);
    assert.equal(other.sent.length, 0);
  });

  it('answers the visitor the same when Lucaversia is down or shows its login', async () => {
    const { other, fake } = lucaversia();
    const app = createApp({ store: new MemoryStore(), config: { ...config, issueForward: target }, fetch: fake });
    other.down = true;
    assert.equal((await send(app, 'One')).status, 201);
    other.down = false;
    other.status = 302;
    assert.equal((await send(app, 'Two')).status, 201);
  });

  it('tries a failed report again after the wait, and not one that was refused', async () => {
    const { other, fake } = lucaversia();
    const store = new MemoryStore();
    await add(store, 'first');
    other.status = 503;
    await assert.rejects(forwardIssueReports(store, target, fake), { name: 'IssueForward503' });
    other.status = 201;
    await forwardIssueReports(store, target, fake);
    assert.equal(other.sent.length, 1, 'still held back');
    const later = new Date(Date.now() + (ISSUE_FORWARD_RULES.retrySeconds + 1) * 1000);
    const again = await store.claimIssueReport(ISSUE_FORWARD_RULES, later);
    assert.equal(again?.message, 'first');
    await store.settleIssueReport(again!.id, 'refused');
    assert.equal(await store.claimIssueReport(ISSUE_FORWARD_RULES, new Date(later.getTime() + 3_600_000)), null);
  });

  it('keeps to the day limit, three at a time, oldest first, and leaves old reports', async () => {
    const { other, fake } = lucaversia();
    const store = new MemoryStore();
    await add(store, 'stale', 8);
    for (let i = 0; i < 12; i += 1) await add(store, `r${String(i).padStart(2, '0')}`, (12 - i) / 1000);
    await forwardIssueReports(store, target, fake);
    assert.deepEqual(other.sent.map((s) => s.body.message), ['r00', 'r01', 'r02']);
    for (let i = 0; i < 5; i += 1) await forwardIssueReports(store, target, fake);
    assert.equal(other.sent.length, ISSUE_FORWARD_RULES.perDay);
  });

  it('sends at most three reports of one sender a day, and saves them all', async () => {
    const { other, fake } = lucaversia();
    const store = new MemoryStore();
    const app = createApp({ store, config: { ...config, issueForward: target }, fetch: fake });
    for (let i = 0; i < 5; i += 1) assert.equal((await send(app, `r${i}`)).status, 201);
    assert.deepEqual(other.sent.map((s) => s.body.message), ['r0', 'r1', 'r2']);
    assert.equal(store.reports().length, 5);
  });

  it('is on only with a token and a whole Access pair or none', () => {
    const access = { LUCAVERSIA_ACCESS_CLIENT_ID: 'id', LUCAVERSIA_ACCESS_CLIENT_SECRET: 'secret' };
    assert.equal(issueForwardFrom({}), undefined);
    assert.equal(issueForwardFrom(access), undefined);
    assert.equal(issueForwardFrom({ LUCAVERSIA_ISSUE_REPORTS_TOKEN: 't', LUCAVERSIA_ACCESS_CLIENT_ID: 'id' }), undefined);
    assert.equal(issueForwardFrom({ LUCAVERSIA_ISSUE_REPORTS_TOKEN: 't' })?.access, undefined);
    assert.deepEqual(issueForwardFrom({ LUCAVERSIA_ISSUE_REPORTS_TOKEN: 't', ...access }), {
      url: ISSUE_CHAT_INTAKE,
      token: 't',
      access: { clientId: 'id', clientSecret: 'secret' },
    });
  });
});
