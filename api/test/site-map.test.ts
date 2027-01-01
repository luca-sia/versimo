import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sign } from '../src/session.js';
import { MAX_PAGES, readPages } from '../src/site-map.js';
import { ORIGIN, updatesApp } from './updates-helpers.js';

const page = (path: string, ...modules: string[]) => ({ path, name: `Page ${path}`, modules });
const send = (pages: unknown, more: object = {}) => new TextEncoder().encode(JSON.stringify({ pages, ...more }));

async function shop(opts: Parameters<typeof updatesApp>[0] = {}) {
  const u = await updatesApp(opts);
  assert.equal((await u.deploy('POST', '/modules', { module: 'checkout', current: '1.1.0' })).status, 201);
  const as = async (uid: string) => {
    const token = await sign({ uid, name: null, email: null }, 's'.repeat(40), 3600);
    return u.app(new Request(`${ORIGIN}/api/projects/${u.project.id}/pages`, { headers: { cookie: `versimo_session=${token}` } }));
  };
  return { ...u, as };
}

describe('the map of pages', () => {
  it('keeps the last map sent, gives it to the owner only, and names unknown modules', async () => {
    const { deploy, as, ownerId, app, project, store } = await shop();
    assert.deepEqual(await (await as(ownerId)).json(), { pages: [] });
    assert.equal((await deploy('PUT', '/pages', send([page('/old')]))).status, 200);
    const pages = [page('/', 'checkout'), page('/shop', 'header', 'checkout')];
    const res = await deploy('PUT', '/pages', send(pages, { secret: 'left out' }));
    assert.deepEqual(await res.json(), { pages: 2, unknown: ['header'] });
    assert.deepEqual(await (await as(ownerId)).json(), { pages });
    const other = await store.upsertUser({ issuer: 'https://idp.test', subject: 'other', email: null, name: null });
    assert.equal((await as(other.id)).status, 404);
    assert.equal((await app(new Request(`${ORIGIN}/api/projects/${project.id}/pages`))).status, 401);
  });

  it('refuses what is not a map, with the reason', async () => {
    const { deploy, bucket } = await shop();
    for (const [body, reason] of [
      [new TextEncoder().encode('{'), /valid JSON/],
      [new TextEncoder().encode('null'), /pages must be a list/],
      [send({}), /pages must be a list/],
      [send([null]), /pages\[0\]\.path must start/],
      [send([page('shop')]), /path must start/],
      [send([page('/a'.repeat(101))]), /at most 200/],
      [send([page('/shop/')]), /must not end/],
      [send([page('/a'), page('/a')]), /pages\[1\]\.path \/a is in the map twice/],
      [send([{ ...page('/'), name: ' ' }]), /name must have/],
      [send([page('/', 'Not A Slug')]), /modules must be/],
      [send(Array.from({ length: MAX_PAGES + 1 }, (_, i) => page(`/${i}`))), /at most 300 pages/],
    ] as const) {
      const res = await deploy('PUT', '/pages', body);
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: string }).error, reason);
    }
    assert.equal((await deploy('PUT', '/pages', new Uint8Array(512 * 1024 + 1))).status, 413);
    assert.equal(bucket!.objects.size, 0);
  });

  it('lists a module on a page once', () => {
    assert.deepEqual(readPages({ pages: [page('/', 'a', 'b', 'a')] })[0]!.modules, ['a', 'b']);
  });

  it('goes away with the project', async () => {
    const { deploy, bucket, app, ownerId, project } = await shop();
    await deploy('PUT', '/pages', send([page('/')]));
    assert.equal(bucket!.objects.size, 1);
    const token = await sign({ uid: ownerId, name: null, email: null }, 's'.repeat(40), 3600);
    const gone = await app(
      new Request(`${ORIGIN}/api/projects/${project.id}`, {
        method: 'DELETE',
        headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' },
      }),
    );
    assert.ok(gone.ok, String(gone.status));
    assert.equal(bucket!.objects.size, 0);
  });
});
