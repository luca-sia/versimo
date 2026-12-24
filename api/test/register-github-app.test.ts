import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { checkVault, convertAt, createRegistration, ITEM, keysFrom, opVault, opRunner, problems, serve, slugOf, type AppKeys, type Manifest, type Op, type Vault } from '../scripts/register-github-app.js';

const manifest = JSON.parse(readFileSync(new URL('../../github-app/manifest.json', import.meta.url), 'utf8')) as Manifest;
const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n';
const answer = { id: 42, slug: 'versimo-app', client_id: 'Iv1.x', client_secret: 'cs-secret', webhook_secret: 'wh-secret', pem, owner: { login: 'luca-sia' } };

function memoryVault(opts: { saveFails?: number } = {}) {
  const items = new Map<string, AppKeys>();
  let left = opts.saveFails ?? 0;
  const vault: Vault = {
    has: async (t) => items.has(t),
    save: async (t, k) => {
      if (left-- > 0) throw new Error('1Password could not save the item.');
      items.set(t, k);
    },
    read: async (t) => items.get(t)!,
    remove: async (t) => void items.delete(t),
  };
  return { vault, items };
}

function setup(opts: { saveFails?: number; answer?: unknown; pause?: () => Promise<void>; convert?: (code: string) => Promise<unknown> } = {}) {
  const { vault, items } = memoryVault(opts);
  const lines: string[] = [];
  const codes: string[] = [];
  let n = 0;
  const clock = { now: 0 };
  const reg = createRegistration({
    manifest,
    org: 'luca-sia',
    pageUrl: 'https://box.example',
    vault,
    convert: async (code) => {
      codes.push(code);
      return opts.convert ? opts.convert(code) : (opts.answer ?? answer);
    },
    pause: opts.pause ?? (async () => undefined),
    now: () => clock.now,
    log: (l) => lines.push(l),
    token: () => ['start', 'state'][n++]!,
  });
  return { reg, items, lines, codes, clock };
}

describe('the app settings', () => {
  it('gives the Worker the address GitHub makes from the manifest name', () => {
    assert.equal(/"GITHUB_APP_SLUG": "([^"]+)"/.exec(wrangler)?.[1], slugOf(manifest.name));
    assert.equal(slugOf(manifest.name), 'versimo-app');
  });

  it('keeps the five values out of vars, where they would delete the secrets', () => {
    const vars = /"vars": \{([^}]*)\}/.exec(wrangler)![1]!;
    assert.doesNotMatch(vars, /GITHUB_(APP_ID|CLIENT_ID|CLIENT_SECRET|APP_PRIVATE_KEY|WEBHOOK_SECRET)/);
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

  it('survives any odd request while it saves, and still saves the keys', async () => {
    let go: () => void = () => undefined;
    const held = new Promise<void>((done) => (go = done));
    const t = setup({ saveFails: 1, pause: () => held });
    const server = serve(t.reg);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    // Raw, because fetch would tidy the path first.
    const raw = (path: string) =>
      new Promise<string>((done, fail) => {
        let text = '';
        const socket = connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`));
        socket.on('data', (d) => (text += d)).on('end', () => done(text)).on('error', fail);
      });
    try {
      const saving = raw('/done?code=x&state=state');
      while (!t.lines.some((l) => l.includes('trying again'))) await new Promise((done) => setTimeout(done, 5));
      for (const path of ['//', 'http://', '/%', '/done?state=%ff']) assert.match(await raw(path), /^HTTP\/1\.1 4\d\d/, path);
      go();
      assert.match(await saving, /^HTTP\/1\.1 200/);
      assert.equal(t.items.size, 1);
    } finally {
      server.close();
    }
    const broken = serve({ handle: async () => Promise.reject(new Error('x')) });
    await new Promise<void>((done) => broken.listen(0, '127.0.0.1', done));
    assert.equal((await fetch(`http://127.0.0.1:${(broken.address() as AddressInfo).port}/`)).status, 500);
    broken.close();
  });

  it('ends an hour after the link was last opened, and never during a save', async () => {
    const hour = 60 * 60 * 1000;
    const t = setup();
    assert.equal(t.reg.expire(), false);
    t.clock.now = hour - 1;
    await t.reg.handle('GET', '/start');
    t.clock.now = hour + 1;
    assert.equal(t.reg.expire(), false, 'opening the link gives it a new hour');
    t.clock.now = 2 * hour;
    assert.equal(t.reg.expire(), true);
    assert.equal(await t.reg.finished, false);
    assert.equal((await t.reg.handle('GET', '/start')).status, 410);
    assert.equal((await t.reg.handle('GET', '/done?code=x&state=state')).status, 410);

    let go: () => void = () => undefined;
    const held = new Promise<void>((done) => (go = done));
    const busy = setup({ saveFails: 1, pause: () => held });
    const saving = busy.reg.handle('GET', '/done?code=x&state=state');
    busy.clock.now = 5 * hour;
    assert.equal(busy.reg.expire(), false);
    go();
    assert.equal((await saving).status, 200);
    assert.equal(await busy.reg.finished, true);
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
  it('sends values on stdin, never as arguments, and reads them back', async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    let stored = '';
    const op: Op = async (args, input) => {
      calls.push({ args, input });
      if (args[1] === 'create') stored = input!;
      if (args[1] === 'list') return { status: 0, stdout: stored ? JSON.stringify([{ title: JSON.parse(stored).title }]) : '[]' };
      return { status: 0, stdout: stored };
    };
    const vault = opVault('V', op);
    const keys = keysFrom(answer);
    await vault.save(ITEM, keys);
    assert.deepEqual(await vault.read(ITEM), keys);
    assert.equal(await vault.has(ITEM), true);
    assert.deepEqual(calls[0]!.args.slice(0, 3), ['item', 'create', '-'], 'op reads stdin only when the dash comes first');
    for (const c of calls) assert.ok(!c.args.join(' ').includes('secret'));
    const concealed = JSON.parse(stored).fields.filter((f: { type: string }) => f.type === 'CONCEALED').map((f: { id: string }) => f.id);
    assert.deepEqual(concealed, ['client_secret', 'webhook_secret', 'private_key_base64']);
  });

  it('hands op its input through a real pipe, with the arguments as they are', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'versimo-op-'));
    const bin = join(dir, 'op');
    writeFileSync(bin, '#!/bin/sh\n[ -p /dev/stdin ] || exit 9\nprintf "%s|" "$@"\ncat\nexit 3\n', { mode: 0o755 });
    process.env.OP_BIN = bin;
    try {
      assert.deepEqual(await opRunner()(['a b', '$HOME'], 'value'), { status: 3, stdout: 'a b|$HOME|value' });
    } finally {
      delete process.env.OP_BIN;
      rmSync(dir, { recursive: true });
    }
  });

  it('kills an op that hangs, with what it started, so it can be tried again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'versimo-op-'));
    const bin = join(dir, 'op');
    writeFileSync(bin, `#!/bin/sh\nsleep 1\necho late > "${dir}/late"\n`, { mode: 0o755 });
    process.env.OP_BIN = bin;
    try {
      assert.deepEqual(await opRunner(150)(['x'], 'value'), { status: null, stdout: '' });
      await new Promise((done) => setTimeout(done, 1300));
      assert.equal(existsSync(join(dir, 'late')), false, 'nothing of it runs on');
    } finally {
      delete process.env.OP_BIN;
      rmSync(dir, { recursive: true });
    }
  });

  it('says what failed without the tool output, even when that is broken JSON', async () => {
    await assert.rejects(opVault('V', async () => ({ status: 1, stdout: 'cs-secret' })).read(ITEM), { message: '1Password could not read the item.' });
    await assert.rejects(opVault('V', async () => ({ status: 0, stdout: 'cs-secret' })).read(ITEM), { message: "1Password's answer could not be read." });
    await assert.rejects(convertAt(async () => new Response('cs-secret'))('x'), { message: "GitHub's answer could not be read." });
  });

  it('checks with a test item that it deletes, and stops when the real item exists', async () => {
    const { vault, items } = memoryVault();
    await checkVault(vault);
    assert.equal(items.size, 0);
    items.set(ITEM, keysFrom(answer));
    await assert.rejects(checkVault(vault), /already has an item/);
  });
});
