import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDeployClient, createMcpServer } from '../../src/index.js';
import type { ChangeSettings } from '../../src/change.js';
import { createApp, type Config } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';

const config: Config = {
  issuer: 'https://id.test',
  clientId: 'versimo',
  clientSecret: 'secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};

const KEY = `vdk_${'k'.repeat(40)}`;

async function project(rules: ChangeSettings = { required: [] }) {
  const store = new MemoryStore();
  const user = await store.upsertUser({ issuer: config.issuer, subject: 'cat', email: null, name: 'Catalin Magirescu' });
  const { id } = await store.createProject(user.id, 'Lucasia');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(KEY));
  await store.setKey(user.id, id, 'deploy', [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const app = createApp({ store, config, changeSettings: async () => rules });
  const fetchApp = ((url: string, init: RequestInit) => app(new Request(url, init))) as unknown as typeof fetch;
  let id2 = 0;
  const server = createMcpServer({
    version: '0.0.0',
    sessionId: 'ab12cd',
    connect: (client) => ({
      client: () => createDeployClient({ key: KEY, base: config.appOrigin, fetch: fetchApp, actor: { kind: 'mcp', client } }),
      readFile: async () => '{}',
    }),
  });
  const tool = async (name: string, args: object = {}) => {
    const answer = (await server.handle({ jsonrpc: '2.0', id: ++id2, method: 'tools/call', params: { name, arguments: args } })) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    return answer.result;
  };
  await server.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'Claude-CLI' } } });
  return { app, fetchApp, tool };
}

describe('MCP against the API', () => {
  it('releases a module and shows the user and the MCP client in the history', async () => {
    const { tool } = await project();
    assert.equal((await tool('create', { module: 'app', current: '1.0.0', last: '0.9.0' })).isError, undefined);
    await tool('draft', { module: 'app', version: '1.1.0' });
    await tool('rollout', { module: 'app', share: 25 });
    const rolledBack = await tool('rollback', { module: 'app' });
    assert.equal(rolledBack.isError, undefined);
    assert.equal(JSON.parse(rolledBack.content[0]!.text).current, '0.9.0');

    const history = JSON.parse((await tool('history', { limit: 10 })).content[0]!.text) as {
      action: string;
      by: string;
      actor: string;
      client: string;
    }[];
    assert.deepEqual(
      history.map((h) => h.action),
      ['rollback', 'rollout', 'draft', 'create'],
    );
    for (const h of history) assert.deepEqual([h.by, h.actor, h.client], ['Catalin Magirescu', 'mcp', 'Claude-CLI-ab12cd']);
  });

  it('enforces the change request rules in the MCP and again in the API', async () => {
    const { tool, fetchApp } = await project({ required: ['reason', 'ticket'] });
    const refused = await tool('create', { module: 'app', current: '1.0.0', reason: 'New service' });
    assert.equal(refused.isError, true);
    assert.equal(refused.content[0]!.text, 'This project needs ticket on every change. Add it and try again.');
    assert.equal((await tool('create', { module: 'app', current: '1.0.0', reason: 'New service', ticket: 'LV-1' })).isError, undefined);

    const raw = await fetchApp(`${config.appOrigin}/api/deploy/modules/app/promote`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(raw.status, 400);
    assert.deepEqual(await raw.json(), { error: 'This project needs reason, ticket on every change. Add them and try again.' });
  });
});
