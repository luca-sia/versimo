import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';

const ORIGIN = 'https://versimo.test';
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijWXYZ';

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
};

async function setup(name = 'Shop') {
  const slack = { status: 200, down: false, sent: [] as { url: string; text: string; redirect?: string }[] };
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    if (slack.down) throw new Error('network');
    slack.sent.push({ url: String(input), text: JSON.parse(String(init?.body)).text, redirect: init?.redirect });
    return new Response('ok', { status: slack.status });
  }) as typeof fetch;
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'cat', email: null, name: 'Cat' });
  const project = await store.createProject(user.id, name);
  const token = await sign({ uid: user.id, name: 'Cat', email: null }, config.sessionSecret, 3600);
  const app = createApp({ store, config, fetch: fake });
  const call = (method: string, path: string, body?: unknown) =>
    app(
      new Request(`${ORIGIN}/api/projects/${project.id}${path}`, {
        method,
        headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  await call('POST', '/modules', { module: 'billing', current: '2.3.0' });
  const release = async () => {
    await call('POST', '/modules/billing/draft', { version: '2.4.0' });
    return call('POST', '/modules/billing/promote', {});
  };
  return { app, store, user, project, call, release, slack };
}

describe('slack alerts', () => {
  it('connects with a test message, keeps the URL sealed and shows only a hint', async () => {
    const { call, store, user, project, slack } = await setup();
    assert.deepEqual(await (await call('GET', '/slack')).json(), { slack: null });
    const res = await call('PUT', '/slack', { webhookUrl: HOOK });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { slack: { hint: 'WXYZ' } });
    assert.deepEqual(slack.sent, [{ url: HOOK, text: 'Versimo: alerts for Shop will arrive here.', redirect: 'manual' }]);
    const stored = await store.getSlack(user.id, project.id);
    assert.ok(stored && !stored.includes('hooks.slack.com'));
    assert.deepEqual(await (await call('GET', '/slack')).json(), { slack: { hint: 'WXYZ' } });
  });

  it('takes only a Slack incoming webhook URL', async () => {
    const { call, slack } = await setup();
    for (const webhookUrl of [
      undefined,
      'http://hooks.slack.com/services/T0/B0/x',
      'https://hooks.slack.com.evil.test/services/T0/B0/x',
      'https://user@hooks.slack.com/services/T0/B0/x',
      'https://hooks.slack.com/services/T0/B0/x?to=1',
      'https://169.254.169.254/latest',
    ]) {
      assert.equal((await call('PUT', '/slack', { webhookUrl })).status, 400, String(webhookUrl));
    }
    assert.equal(slack.sent.length, 0);
  });

  it('saves nothing when Slack refuses the test message or cannot be reached', async () => {
    const { call, slack } = await setup();
    slack.status = 404;
    assert.equal((await call('PUT', '/slack', { webhookUrl: HOOK })).status, 400);
    slack.down = true;
    assert.equal((await call('PUT', '/slack', { webhookUrl: HOOK })).status, 400);
    assert.deepEqual(await (await call('GET', '/slack')).json(), { slack: null });
  });

  it('alerts on promote and rollback, and not on draft or rollout', async () => {
    const { call, slack } = await setup();
    await call('PUT', '/slack', { webhookUrl: HOOK });
    slack.sent.length = 0;
    await call('POST', '/modules/billing/draft', { version: '2.4.0' });
    await call('POST', '/modules/billing/rollout', { rollout: 10 });
    assert.equal(slack.sent.length, 0);
    await call('POST', '/modules/billing/promote', {});
    await call('POST', '/modules/billing/rollback', {});
    assert.deepEqual(
      slack.sent.map((s) => s.text),
      [
        'Versimo: Shop / billing promoted from 2.3.0 to 2.4.0 by Cat.',
        'Versimo: Shop / billing rolled back from 2.4.0 to 2.3.0 by Cat.',
      ],
    );
  });

  it('alerts when CI releases with the deploy key', async () => {
    const { app, call, slack } = await setup();
    await call('PUT', '/slack', { webhookUrl: HOOK });
    const { deployKey } = (await (await call('POST', '/deploy-key')).json()) as { deployKey: string };
    const ci = (action: string, body: unknown) =>
      app(
        new Request(`${ORIGIN}/api/deploy/modules/billing/${action}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${deployKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    slack.sent.length = 0;
    await ci('draft', { version: '2.4.0' });
    await ci('promote', {});
    assert.deepEqual(slack.sent.map((s) => s.text), ['Versimo: Shop / billing promoted from 2.3.0 to 2.4.0 by Deploy key.']);
  });

  it('escapes names, so a project cannot ping a channel', async () => {
    const { call, release, slack } = await setup('<!channel> & co');
    await call('PUT', '/slack', { webhookUrl: HOOK });
    slack.sent.length = 0;
    await release();
    assert.equal(slack.sent[0]!.text, 'Versimo: &lt;!channel&gt; &amp; co / billing promoted from 2.3.0 to 2.4.0 by Cat.');
  });

  it('keeps the release when Slack is down, and stops after disconnect', async () => {
    const { call, release, slack } = await setup();
    await call('PUT', '/slack', { webhookUrl: HOOK });
    slack.down = true;
    assert.equal((await release()).status, 200);
    slack.down = false;
    slack.sent.length = 0;
    assert.equal((await call('DELETE', '/slack')).status, 204);
    await call('POST', '/modules/billing/rollback', {});
    assert.equal(slack.sent.length, 0);
  });
});
