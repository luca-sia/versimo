import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { checkVault, convertAt, createRegistration, ITEM, keysFrom, opVault, problems, slugOf, type AppKeys, type Manifest, type Op, type Vault } from '../scripts/register-github-app.js';

const manifest = JSON.parse(readFileSync(new URL('../../github-app/manifest.json', import.meta.url), 'utf8')) as Manifest;
const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n';
const answer = { id: 42, slug: 'versimo-app', client_id: 'Iv1.x', client_secret: 'cs-secret', webhook_secret: 'wh-secret', pem, owner: { login: 'luca-sia' } };

function memoryVault(opts: { saveFails?: number } = {}) {
  const items = new Map<string, AppKeys>();
  let left = opts.saveFails ?? 0;
  const vault: Vault = {
    has: (t) => items.has(t),
    save: (t, k) => {
      if (left-- > 0) throw new Error('1Password could not save the item.');
      items.set(t, k);
    },
    read: (t) => items.get(t)!,
    remove: (t) => void items.delete(t),
  };
  return { vault, items };
}

function setup(opts: { saveFails?: number; answer?: unknown; convert?: (code: string) => Promise<unknown> } = {}) {
  const { vault, items } = memoryVault(opts);
  const lines: string[] = [];
  const codes: string[] = [];
  let n = 0;
  const reg = createRegistration({
    manifest,
    org: 'luca-sia',
    pageUrl: 'https://box.example',
    vault,
    convert: async (code) => {
      codes.push(code);
      return opts.convert ? opts.convert(code) : (opts.answer ?? answer);
    },
    pause: async () => undefined,
    log: (l) => lines.push(l),
    token: () => ['start', 'state'][n++]!,
  });
  return { reg, items, lines, codes };
}

describe('the app settings', () => {
  it('gives the Worker the address GitHub makes from the manifest name', () => {
    assert.equal(/"GITHUB_APP_SLUG": "([^"]+)"/.exec(wrangler)?.[1], slugOf(manifest.name));
    assert.equal(slugOf(manifest.name), 'versimo-app');
  });
});

describe('registering the GitHub app', () => {
  it('posts the manifest to GitHub, with the code coming back to this page', async () => {
    const t = setup();
    assert.equal(t.reg.link, 'https://box.example/start');
    const res = await t.reg.handle('GET', '/start');
    assert.equal(res.status, 200);
    assert.match(res.html, /action="https:\/\/github\.com\/organizations\/luca-sia\/settings\/apps\/new\?state=state"/);
    const sent = JSON.parse(/name="manifest" value="([^"]+)"/.exec(res.html)![1]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))) as Manifest;
    assert.deepEqual(sent, { ...manifest, redirect_url: 'https://box.example/done' });
  });

  it('swaps the code once, saves the keys, reads them back and shows none of them', async () => {
    const t = setup();
    const res = await t.reg.handle('GET', '/done?code=the-code&state=state');
    const again = await t.reg.handle('GET', '/done?code=the-code&state=state');
    assert.equal(res.status, 200);
    assert.deepEqual(again, res);
    assert.deepEqual(t.codes, ['the-code']);
    assert.equal(await t.reg.finished, true);
    const saved = t.items.get(ITEM)!;
    assert.deepEqual([saved.app_id, saved.client_secret, saved.webhook_secret], ['42', 'cs-secret', 'wh-secret']);
    assert.equal(Buffer.from(saved.private_key_base64, 'base64').toString(), pem);
    const shown = res.html + t.lines.join('\n');
    for (const secret of ['the-code', 'cs-secret', 'wh-secret', 'PRIVATE KEY', saved.private_key_base64]) assert.ok(!shown.includes(secret));
  });

  it('refuses a wrong state, a missing code, another path and another method', async () => {
    const t = setup();
    assert.equal((await t.reg.handle('GET', '/done?code=x&state=other')).status, 400);
    assert.equal((await t.reg.handle('GET', '/done?code=x')).status, 400);
    assert.equal((await t.reg.handle('GET', '/done?state=state')).status, 400);
    assert.equal((await t.reg.handle('GET', '/')).status, 404);
    assert.equal((await t.reg.handle('POST', '/start')).status, 405);
    assert.deepEqual(t.codes, []);
  });

  it('tries 1Password again, so one failed save loses nothing', async () => {
    const t = setup({ saveFails: 2 });
    assert.equal((await t.reg.handle('GET', '/done?code=x&state=state')).status, 200);
    assert.equal(t.items.size, 1);
    assert.deepEqual(t.codes, ['x']);
  });

  it('tries GitHub again on a network fault, and not after a refusal', async () => {
    let calls = 0;
    const flaky = setup({ convert: async () => (++calls < 3 ? Promise.reject(new Error('GitHub could not be reached.')) : answer) });
    assert.equal((await flaky.reg.handle('GET', '/done?code=x&state=state')).status, 200);
    const refused = setup({ convert: convertAt(async () => new Response('', { status: 404 })) });
    assert.equal((await refused.reg.handle('GET', '/done?code=x&state=state')).status, 502);
    assert.equal(refused.codes.length, 1);
    assert.equal(await refused.reg.finished, false);
    assert.ok(!refused.lines.join().includes('code=x'));
  });

  it('saves the keys of an app with another address or account too, but does not call it done', async () => {
    const t = setup({ answer: { ...answer, slug: 'versimo-app-2', owner: { login: 'someone' } } });
    const res = await t.reg.handle('GET', '/done?code=x&state=state');
    assert.match(res.html, /with a question/);
    assert.equal(t.items.get(ITEM)!.slug, 'versimo-app-2');
    assert.equal(await t.reg.finished, false);
    assert.deepEqual(problems(answer, manifest, 'luca-sia'), []);
    assert.equal(problems({ ...answer, owner: undefined }, manifest, 'luca-sia').length, 1);
    assert.throws(() => keysFrom({ ...answer, pem: undefined }), /no pem/);
  });
});

describe('the 1Password vault', () => {
  it('sends values on stdin, never as arguments, and reads them back', () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    let stored = '';
    const op: Op = (args, input) => {
      calls.push({ args, input });
      if (args[1] === 'create') stored = input!;
      if (args[1] === 'list') return { status: 0, stdout: stored ? JSON.stringify([{ title: JSON.parse(stored).title }]) : '[]' };
      return { status: 0, stdout: stored };
    };
    const vault = opVault('V', op);
    const keys = keysFrom(answer);
    vault.save(ITEM, keys);
    assert.deepEqual(vault.read(ITEM), keys);
    assert.equal(vault.has(ITEM), true);
    for (const c of calls) assert.ok(!c.args.join(' ').includes('secret'));
    const concealed = JSON.parse(stored).fields.filter((f: { type: string }) => f.type === 'CONCEALED').map((f: { id: string }) => f.id);
    assert.deepEqual(concealed, ['client_secret', 'webhook_secret', 'private_key_base64']);
  });

  it('says what failed without the tool output', () => {
    assert.throws(() => opVault('V', () => ({ status: 1, stdout: 'cs-secret' })).read(ITEM), { message: '1Password could not read the item.' });
  });

  it('checks with a test item that it deletes, and stops when the real item exists', () => {
    const { vault, items } = memoryVault();
    checkVault(vault);
    assert.equal(items.size, 0);
    items.set(ITEM, keysFrom(answer));
    assert.throws(() => checkVault(vault), /already has an item/);
  });
});
