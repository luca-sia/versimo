import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { createMcpServer } from '../src/mcp-server.js';
import type { CommandContext } from '../src/commands.js';

function fakeApi() {
  const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const module = { module: 'app', last: '1.0.0', current: '1.1.0', next: '1.2.0', rollout: 0, healthy: true, updatedAt: new Date().toISOString() };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/deploy/settings') return res.end(JSON.stringify({ changeRequest: { required: ['reason'] } }));
      if (req.url?.endsWith('/rollout')) module.rollout = JSON.parse(body).rollout;
      if (req.url?.endsWith('/rollback')) Object.assign(module, { next: null, rollout: 0 });
      res.end(JSON.stringify({ module }));
    });
  });
  return { seen, server };
}

test('serves the tools over stdio and runs a rollout and a rollback as the MCP client', async (t) => {
  const { seen, server } = fakeApi();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/mcp.ts'], {
    env: { ...process.env, VERSIMO_DEPLOY_KEY: 'vdk_test', VERSIMO_BASE: base },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const ask = async (method: string, params?: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    const { value } = await answers.next();
    const answer = JSON.parse(value as string) as { id: number; result: any; error?: { code: number } };
    assert.equal(answer.id, id);
    return answer;
  };

  const init = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude CLI', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'versimo');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write('not json\n');
  assert.equal(JSON.parse((await answers.next()).value as string).error.code, -32700);
  id = 0;

  const tools = await ask('tools/list');
  assert.deepEqual(
    tools.result.tools.map((x: { name: string }) => x.name),
    ['list', 'create', 'draft', 'rollout', 'promote', 'rollback', 'publish-bundle', 'history', 'affected', 'scan-pages', 'send-pages', 'release-plan'],
  );

  const refused = await ask('tools/call', { name: 'rollout', arguments: { module: 'app', share: 10 } });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /needs reason/);

  const rollout = await ask('tools/call', { name: 'rollout', arguments: { module: 'app', share: 10, reason: 'Canary' } });
  assert.equal(JSON.parse(rollout.result.content[0].text).rollout, 10);
  const rollback = await ask('tools/call', { name: 'rollback', arguments: { module: 'app', reason: 'Errors up' } });
  assert.equal(JSON.parse(rollback.result.content[0].text).next, null);

  const writes = seen.filter((s) => s.method === 'POST');
  assert.deepEqual(
    writes.map((s) => [s.url, s.body]),
    [
      ['/api/deploy/modules/app/rollout', '{"rollout":10,"reason":"Canary"}'],
      ['/api/deploy/modules/app/rollback', '{"reason":"Errors up"}'],
    ],
  );
  for (const s of seen) {
    assert.equal(s.headers.authorization, 'Bearer vdk_test');
    assert.equal(s.headers['x-versimo-actor'], 'mcp');
    assert.match(String(s.headers['x-versimo-client']), /^Claude-CLI-[0-9a-f]{6}$/);
  }
});

test('answers pings, ignores notifications and refuses unknown methods and tools', async () => {
  const labels: string[] = [];
  const server = createMcpServer({
    version: '0.0.0',
    sessionId: 'ab12cd',
    connect: (client) => {
      labels.push(client);
      return { client: () => ({}) as never, readFile: async () => '' } satisfies CommandContext;
    },
  });
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 1, method: 'ping' }), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled' }), null);
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' }), {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32601, message: 'Unknown method resources/list' },
  });
  assert.deepEqual(await server.handle({ id: 3, method: 'ping' }), { jsonrpc: '2.0', id: 3, error: { code: -32600, message: 'Invalid request' } });
  assert.equal(
    ((await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'deploy' } })) as { error: { code: number } }).error.code,
    -32602,
  );
  const init = (await server.handle({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '1999-01-01' } })) as {
    result: { protocolVersion: string };
  };
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list', arguments: {} } }), null);
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'ping' }), null);
  await server.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'affected', arguments: { all: 'yes' } } });
  assert.deepEqual(labels, ['MCP-ab12cd']);
});

test('handles malformed requests, falsy ids, older protocols, re-initialisation and tool errors', async () => {
  const labels: string[] = [];
  const server = createMcpServer({
    version: '1.2.3',
    sessionId: 'ab12cd',
    connect: (client) => {
      labels.push(client);
      return {
        client: () => {
          throw new Error('Set VERSIMO_DEPLOY_KEY');
        },
        readFile: async () => '',
      } satisfies CommandContext;
    },
  });

  for (const bad of [null, 'text', 42, []]) {
    assert.deepEqual(await server.handle(bad), {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid request' },
    });
  }
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 'req-1', method: 123 }), {
    jsonrpc: '2.0',
    id: 'req-1',
    error: { code: -32600, message: 'Invalid request' },
  });
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 0, method: 'ping' }), { jsonrpc: '2.0', id: 0, result: {} });
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: null, method: 'ping' }), { jsonrpc: '2.0', id: null, result: {} });

  const old = (await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', clientInfo: { name: 'First Client' } },
  })) as { result: { protocolVersion: string } };
  assert.equal(old.result.protocolVersion, '2024-11-05');

  const listed = (await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as {
    result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
  };
  const hints = Object.fromEntries(listed.result.tools.map((t) => [t.name, t.annotations.readOnlyHint]));
  assert.equal(hints.list, true);
  assert.equal(hints.history, true);
  assert.equal(hints.promote, false);
  assert.equal(hints.rollback, false);

  const failed = (await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list' } })) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0]?.text, 'Set VERSIMO_DEPLOY_KEY');

  const reinit = (await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Second Client' } },
  })) as { result: { protocolVersion: string } };
  assert.equal(reinit.result.protocolVersion, '2025-03-26');
  await server.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list' } });
  assert.deepEqual(labels, ['First-Client-ab12cd', 'Second-Client-ab12cd']);
});

test('tools/call refuses non-object arguments and allows missing arguments', async () => {
  let listCalls = 0;
  const server = createMcpServer({
    version: '1.0.0',
    sessionId: 'ab12cd',
    connect: () =>
      ({
        client: () =>
          ({
            list: async () => {
              listCalls++;
              return [];
            },
          }) as never,
        readFile: async () => '',
      }) satisfies CommandContext,
  });

  for (const bad of [[], [1], null, 'text', '', 42, true, new Date()]) {
    const answer = (await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list', arguments: bad },
    })) as { error?: { code: number; message: string }; result?: unknown };
    assert.equal(answer.result, undefined, JSON.stringify(bad));
    assert.equal(answer.error?.code, -32602, JSON.stringify(bad));
  }
  assert.equal(listCalls, 0);

  const missing = (await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'list' },
  })) as { result?: { isError?: boolean; content: { text: string }[] } };
  assert.equal(missing.result?.isError, undefined);
  assert.equal(missing.result?.content[0]?.text, '[]');
  assert.equal(listCalls, 1);
});
