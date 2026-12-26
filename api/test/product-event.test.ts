import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config, type ProductEventName } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';

const config: Config = {
  issuer: 'https://idp.example',
  clientId: 'versimo',
  clientSecret: 'client secret:+/',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: 'https://versimo.test',
};

async function sessionCookie(userId: string): Promise<string> {
  const token = await sign({ uid: userId, name: null, email: null }, config.sessionSecret, 3600);
  return `versimo_session=${token}`;
}

describe('product events', () => {
  it('records project and release actions with no personal data', async () => {
    const seen: Array<{ name: ProductEventName; action?: string }> = [];
    const store = new MemoryStore();
    const user = await store.upsertUser({ issuer: config.issuer, subject: 'user-1', email: null, name: null });
    const app = createApp({
      store,
      config,
      product: (name, action) => seen.push(action ? { name, action } : { name }),
    });
    const session = await sessionCookie(user.id);
    const call = (method: string, path: string, body?: unknown) =>
      app(
        new Request(config.appOrigin + path, {
          method,
          headers: { cookie: session, origin: config.appOrigin, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );

    const created = await call('POST', '/api/projects', { name: 'Billing' });
    assert.equal(created.status, 201);
    const project = ((await created.json()) as { project: { id: string } }).project;
    assert.equal((await call('PATCH', `/api/projects/${project.id}`, { name: 'Billing two' })).status, 200);
    assert.equal(
      (await call('POST', `/api/projects/${project.id}/modules`, { module: 'billing', current: '1.0.0' })).status,
      201,
    );
    assert.equal(
      (await call('POST', `/api/projects/${project.id}/modules/billing/draft`, { version: '1.1.0' })).status,
      200,
    );
    assert.equal((await call('DELETE', `/api/projects/${project.id}`)).status, 204);

    assert.deepEqual(
      seen.map((event) => event.name),
      ['project_created', 'project_renamed', 'module_created', 'module_released', 'project_deleted'],
    );
    assert.equal(seen[3]?.action, 'draft');
    const text = JSON.stringify(seen);
    assert.equal(text.includes('Billing'), false);
    assert.equal(text.includes(user.id), false);
    assert.equal(text.includes('user-1'), false);
  });
});
