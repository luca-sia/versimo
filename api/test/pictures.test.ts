import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createPictures, imageType, MAX_PICTURE_BYTES, MAX_PICTURES } from '../src/pictures.js';
import { sign } from '../src/session.js';
import { MemoryBucket, ORIGIN, updatesApp } from './updates-helpers.js';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (label = 'a') => new Uint8Array([...PNG, ...new TextEncoder().encode(label)]);
const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

async function board(opts: Parameters<typeof updatesApp>[0] = {}) {
  const u = await updatesApp(opts);
  assert.equal((await u.deploy('POST', '/modules', { module: 'checkout', current: '1.1.0', last: '1.0.0' })).status, 201);
  assert.equal((await u.deploy('POST', '/modules/checkout/draft', { version: '1.2.0' })).status, 200);
  const as = async (uid: string, path: string) => {
    const token = await sign({ uid, name: null, email: null }, 's'.repeat(40), 3600);
    return u.app(new Request(`${ORIGIN}/api/projects/${u.project.id}${path}`, { headers: { cookie: `versimo_session=${token}` } }));
  };
  const listed = async () =>
    ((await (await as(u.ownerId, '/pictures')).json()) as { pictures: { module: string; version: string }[] }).pictures
      .map((p) => `${p.module} ${p.version}`)
      .join(', ');
  return { ...u, as, listed };
}

describe('pictures of modules', () => {
  it('reads the type from the bytes', () => {
    assert.equal(imageType(png()), 'image/png');
    assert.equal(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(imageType(webp), 'image/webp');
    for (const text of ['', '<svg xmlns="http://www.w3.org/2000/svg"/>', '<html>', 'RIFF....WAVE']) {
      assert.equal(imageType(new TextEncoder().encode(text)), null, text);
    }
  });

  it('keeps one for each version and gives it to the owner, sandboxed and private', async () => {
    const { deploy, as, ownerId, listed } = await board();
    assert.equal((await deploy('PUT', '/pictures/checkout/1.1.0', png('live'))).status, 201);
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', webp, { 'content-type': 'text/html' })).status, 201);
    assert.equal(await listed(), 'checkout 1.1.0, checkout 1.2.0');
    const res = await as(ownerId, '/pictures/checkout/1.1.0');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.match(res.headers.get('cache-control')!, /^private/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy')!, /sandbox/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), png('live'));
    assert.equal((await as(ownerId, '/pictures/checkout/1.2.0')).headers.get('content-type'), 'image/webp');
    assert.equal((await as(ownerId, '/pictures/checkout/1.0.0')).status, 404);
  });

  it('replaces the picture of a version that is sent again', async () => {
    const { deploy, as, ownerId, bucket } = await board();
    for (const label of ['first', 'second']) assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png(label))).status, 201);
    assert.deepEqual(new Uint8Array(await (await as(ownerId, '/pictures/checkout/1.2.0')).arrayBuffer()), png('second'));
    assert.equal(bucket!.objects.size, 1);
  });

  it('refuses other files, large files, unknown modules and versions the module does not have', async () => {
    const { deploy, bucket } = await board();
    const svg = new TextEncoder().encode('<svg onload="alert(1)"/>');
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', svg, { 'content-type': 'image/png' })).status, 415);
    const large = new Uint8Array(MAX_PICTURE_BYTES + 1);
    large.set(PNG);
    const big = await deploy('PUT', '/pictures/checkout/1.2.0', large);
    assert.equal(big.status, 413);
    assert.match((await big.json()).error, /^A picture is at most/);
    assert.equal((await deploy('PUT', '/pictures/nothing/1.2.0', png())).status, 404);
    assert.equal((await deploy('PUT', '/pictures/checkout/9.9.9', png())).status, 409);
    for (const bad of ['latest', '%E0%A4%A', '..%2F..%2Fassets']) {
      assert.equal((await deploy('PUT', `/pictures/checkout/${bad}`, png())).status, 400, bad);
    }
    assert.equal(bucket!.objects.size, 0);
  });

  it('takes a version with build metadata', async () => {
    const { deploy, as, ownerId } = await board();
    assert.equal((await deploy('POST', '/modules', { module: 'cart', current: '1.0.0+build.5' })).status, 201);
    assert.equal((await deploy('PUT', `/pictures/cart/${encodeURIComponent('1.0.0+build.5')}`, png())).status, 201);
    assert.equal((await as(ownerId, `/pictures/cart/${encodeURIComponent('1.0.0+build.5')}`)).status, 200);
  });

  it('lists only versions in use, and drops the rest of the module on the next upload', async () => {
    const { deploy, listed, bucket } = await board();
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) assert.equal((await deploy('PUT', `/pictures/checkout/${v}`, png(v))).status, 201);
    assert.equal((await deploy('POST', '/modules/checkout/promote', {})).status, 200);
    assert.equal(await listed(), 'checkout 1.1.0, checkout 1.2.0');
    assert.equal(bucket!.objects.size, 3);
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png())).status, 201);
    assert.equal(bucket!.objects.size, 2);
  });

  it('does not open a retired version picture still in the bucket', async () => {
    const { deploy, as, ownerId, bucket } = await board();
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) assert.equal((await deploy('PUT', `/pictures/checkout/${v}`, png(v))).status, 201);
    assert.equal((await deploy('POST', '/modules/checkout/promote', {})).status, 200);
    assert.equal(bucket!.objects.size, 3);
    assert.equal((await as(ownerId, '/pictures/checkout/1.0.0')).status, 404);
  });

  it('hides pictures from other people and from a request with no session', async () => {
    const { deploy, as, store, app, project } = await board();
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png())).status, 201);
    const other = await store.upsertUser({ issuer: 'https://idp.test', subject: 'other', email: null, name: null });
    for (const path of ['/pictures', '/pictures/checkout/1.2.0']) {
      assert.equal((await as(other.id, path)).status, 404, path);
      assert.equal((await app(new Request(`${ORIGIN}/api/projects/${project.id}${path}`))).status, 401, path);
    }
  });

  it('needs the deploy key, and answers 503 until the bucket is set up', async () => {
    const { deploy, as, ownerId } = await board({ bucket: null });
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png(), { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png())).status, 503);
    assert.equal((await as(ownerId, '/pictures')).status, 503);
  });

  it('stops at the most pictures a project keeps, but still replaces one', async () => {
    const bucket = new MemoryBucket();
    const modules = [{ module: 'checkout', last: null, current: '1.0.0', next: '1.1.0' }] as never;
    const pictures = createPictures({ bucket });
    const send = (version: string) =>
      pictures.put('p', async () => modules, 'checkout', version, new Request(ORIGIN, { method: 'PUT', body: png() }));
    await send('1.0.0');
    for (let i = 1; i < MAX_PICTURES; i++) bucket.objects.set(`updates/p/pictures/m${i}/1.0.0`, { bytes: png(), uploaded: new Date() });
    await assert.rejects(send('1.1.0'), /already keeps/);
    assert.equal((await send('1.0.0')).status, 201);
  });

  it('does not count retired pictures of the module toward the cap', async () => {
    const bucket = new MemoryBucket();
    const modules = [{ module: 'checkout', last: null, current: '1.0.0', next: '1.1.0' }] as never;
    const pictures = createPictures({ bucket });
    const send = (version: string) =>
      pictures.put('p', async () => modules, 'checkout', version, new Request(ORIGIN, { method: 'PUT', body: png() }));
    for (let i = 0; i < MAX_PICTURES; i++) bucket.objects.set(`updates/p/pictures/checkout/0.0.${i}`, { bytes: png(), uploaded: new Date() });
    assert.equal((await send('1.0.0')).status, 201);
    assert.equal(bucket.objects.size, 1);
  });

  it('goes away with the project', async () => {
    const { deploy, app, project, ownerId, bucket } = await board();
    assert.equal((await deploy('PUT', '/pictures/checkout/1.2.0', png())).status, 201);
    const token = await sign({ uid: ownerId, name: null, email: null }, 's'.repeat(40), 3600);
    const gone = await app(
      new Request(`${ORIGIN}/api/projects/${project.id}`, { method: 'DELETE', headers: { cookie: `versimo_session=${token}`, origin: ORIGIN, 'content-type': 'application/json' } }),
    );
    assert.equal(gone.status, 204);
    assert.equal(bucket!.objects.size, 0);
  });
});
