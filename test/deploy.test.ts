import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeployClient, VersimoError } from '../src/index.js';

function fake(status = 200, body: unknown = { module: { module: 'app', current: '1.0.1' } }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('sends each change to the deploy routes with the bearer key', async () => {
  const { calls, fetchImpl } = fake();
  const v = createDeployClient({ key: 'vdk_x', base: 'https://versimo.test/', fetch: fetchImpl });
  await v.create('app', '1.0.0', '0.9.0');
  await v.draft('app', '1.0.1', { patch: true });
  await v.rollout('app', 25);
  await v.promote('app');
  await v.rollback('app');
  assert.deepEqual(
    calls.map((c) => [c.init.method, c.url, c.init.body]),
    [
      ['POST', 'https://versimo.test/api/deploy/modules', '{"module":"app","current":"1.0.0","last":"0.9.0"}'],
      ['POST', 'https://versimo.test/api/deploy/modules/app/draft', '{"version":"1.0.1","patch":true}'],
      ['POST', 'https://versimo.test/api/deploy/modules/app/rollout', '{"rollout":25}'],
      ['POST', 'https://versimo.test/api/deploy/modules/app/promote', '{}'],
      ['POST', 'https://versimo.test/api/deploy/modules/app/rollback', '{}'],
    ],
  );
  assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer vdk_x');
});

test('lists modules with a GET and no body', async () => {
  const { calls, fetchImpl } = fake(200, { modules: [{ module: 'app' }] });
  const v = createDeployClient({ key: 'vdk_x', fetch: fetchImpl });
  assert.deepEqual(await v.list(), [{ module: 'app' }]);
  assert.equal(calls[0]!.url, 'https://versimo.dev/api/deploy/modules');
  assert.equal(calls[0]!.init.body, undefined);
});

test('turns a refusal into a VersimoError with the API reason', async () => {
  const { fetchImpl } = fake(400, { error: 'Nothing to promote: next is empty' });
  const v = createDeployClient({ key: 'vdk_x', fetch: fetchImpl });
  await assert.rejects(v.promote('app'), (e: unknown) => e instanceof VersimoError && /next is empty/.test(e.message));
});

test('names the CLI or the MCP client and adds change fields only when set', async () => {
  const { calls, fetchImpl } = fake();
  const v = createDeployClient({ key: 'vdk_x', fetch: fetchImpl, actor: { kind: 'mcp', client: 'Claude-CLI-ab12cd' } });
  await v.rollout('app', 10, { reason: ' Canary ', ticket: '', environment: 'prod' });
  await v.draft('app', '1.2.0', { ticket: 'LV-9' });
  assert.deepEqual(
    calls.map((c) => c.init.body),
    ['{"rollout":10,"reason":"Canary","environment":"prod"}', '{"version":"1.2.0","patch":false,"ticket":"LV-9"}'],
  );
  const headers = new Headers(calls[0]!.init.headers);
  assert.equal(headers.get('x-versimo-actor'), 'mcp');
  assert.equal(headers.get('x-versimo-client'), 'Claude-CLI-ab12cd');

  const cli = fake();
  await createDeployClient({ key: 'vdk_x', fetch: cli.fetchImpl, actor: { kind: 'cli' } }).promote('app');
  assert.equal(new Headers(cli.calls[0]!.init.headers).get('x-versimo-actor'), 'cli');
  assert.equal(new Headers(cli.calls[0]!.init.headers).get('x-versimo-client'), null);
});

test('reads the history and the change request settings', async () => {
  const { calls, fetchImpl } = fake(200, { history: [{ action: 'promote' }], changeRequest: { required: ['reason'] } });
  const v = createDeployClient({ key: 'vdk_x', fetch: fetchImpl });
  assert.deepEqual(await v.history(5), [{ action: 'promote' }]);
  assert.deepEqual(await v.settings(), { required: ['reason'] });
  assert.deepEqual(
    calls.map((c) => [c.init.method, c.url]),
    [
      ['GET', 'https://versimo.dev/api/deploy/history?limit=5'],
      ['GET', 'https://versimo.dev/api/deploy/settings'],
    ],
  );
});

test('treats a missing settings route as no change request rules', async () => {
  const { fetchImpl } = fake(404, { error: 'Not found' });
  assert.deepEqual(await createDeployClient({ key: 'vdk_x', fetch: fetchImpl }).settings(), { required: [] });
  await assert.rejects(createDeployClient({ key: 'vdk_x', fetch: fetchImpl }).history(), VersimoError);
});

test('maps 401 to SOURCE_ERROR, falls back to HTTP status on non-JSON errors and defaults history limit', async () => {
  const unauth = fake(401, { error: 'Bad key' });
  await assert.rejects(
    createDeployClient({ key: 'vdk_bad', fetch: unauth.fetchImpl }).list(),
    (err: unknown) => err instanceof VersimoError && err.code === 'SOURCE_ERROR' && /Bad key/.test(err.message),
  );
  const htmlFetch = (async () => new Response('<html>down</html>', { status: 502 })) as unknown as typeof fetch;
  await assert.rejects(
    createDeployClient({ key: 'vdk_x', fetch: htmlFetch }).promote('app'),
    (err: unknown) => err instanceof VersimoError && /HTTP 502/.test(err.message),
  );
  const ok = fake(200, { history: [] });
  await createDeployClient({ key: 'vdk_x', fetch: ok.fetchImpl }).history();
  assert.equal(ok.calls[0]!.url, 'https://versimo.dev/api/deploy/history?limit=50');
});
