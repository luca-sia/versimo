/**
 * Registers the GitHub app from github-app/manifest.json with one press, and puts its keys
 * straight into 1Password. Nobody copies a code or a key.
 *
 *   OP_VAULT="Versimo Deploy" PAGE_URL=https://box.example.ts.net npx tsx scripts/register-github-app.ts check
 *   OP_VAULT="Versimo Deploy" PAGE_URL=https://box.example.ts.net npx tsx scripts/register-github-app.ts serve
 *
 * `serve` listens on 127.0.0.1 only and prints one link. Put a private HTTPS address in front of it
 * (PAGE_URL), such as `tailscale serve`, never a public one. The link opens GitHub with the manifest
 * filled in. After Create, GitHub sends the browser back here with a code that works once, within an
 * hour. This process swaps it for the keys, saves them in 1Password, reads them back and stops.
 *
 * It stops by itself an hour after the link was last opened, but never while it swaps or saves.
 *
 * `check` proves that the vault can be written and read, with a test item that it deletes again.
 *
 * Needs a 1Password service account token in OP_SERVICE_ACCOUNT_TOKEN that can write to OP_VAULT.
 * The output never holds the code, a key or a secret.
 */
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export const ITEM = 'versimo-github-app';

export interface Manifest {
  name: string;
  redirect_url: string;
  default_permissions: Record<string, string>;
  [key: string]: unknown;
}

/** What the deploy reads, by field name. The private key is base64, so it stays on one line. */
export interface AppKeys {
  app_id: string;
  slug: string;
  client_id: string;
  client_secret: string;
  webhook_secret: string;
  private_key_base64: string;
}

export interface Vault {
  save(title: string, keys: AppKeys): Promise<void>;
  read(title: string): Promise<AppKeys>;
  remove(title: string): Promise<void>;
  has(title: string): Promise<boolean>;
}

const FIELDS = ['app_id', 'slug', 'client_id', 'client_secret', 'webhook_secret', 'private_key_base64'] as const;
const PLAIN: readonly string[] = ['app_id', 'slug', 'client_id'];

const same = (a: AppKeys, b: AppKeys) => FIELDS.every((f) => a[f] === b[f]);

/** The slug GitHub makes from an app name. */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** What is wrong with a complete app. Its keys are saved all the same: GitHub shows them only once. */
export function problems(answer: unknown, manifest: Manifest, org: string): string[] {
  const a = answer as { slug?: string; owner?: { login?: string } };
  const found: string[] = [];
  if (a.owner?.login?.toLowerCase() !== org.toLowerCase()) found.push(`The app was made on another account, not on ${org}.`);
  if (a.slug !== slugOf(manifest.name)) found.push(`The app's address is ${a.slug}, not ${slugOf(manifest.name)}.`);
  return found;
}

/** Reads GitHub's answer to the code. Throws without repeating any value from it. */
export function keysFrom(answer: unknown): AppKeys {
  const a = (answer ?? {}) as Record<string, unknown>;
  const text = (key: string) => {
    const value = a[key];
    if (typeof value !== 'string' || !value) throw new Error(`GitHub's answer has no ${key}.`);
    return value;
  };
  if (typeof a.id !== 'number') throw new Error("GitHub's answer has no id.");
  const pem = text('pem');
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem)) throw new Error("GitHub's answer has no private key.");
  return {
    app_id: String(a.id),
    slug: text('slug'),
    client_id: text('client_id'),
    client_secret: text('client_secret'),
    webhook_secret: text('webhook_secret'),
    private_key_base64: Buffer.from(pem).toString('base64'),
  };
}

export interface RegistrationDeps {
  manifest: Manifest;
  org: string;
  /** Where the browser reaches this page, without a trailing slash. */
  pageUrl: string;
  vault: Vault;
  /** Swaps the code at GitHub. */
  convert: (code: string) => Promise<unknown>;
  pause: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** Random parts of the link and the state. Set by tests. */
  token?: () => string;
  now?: () => number;
}

export interface Reply {
  status: number;
  html: string;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.75rem 1.25rem}</style><h1>${escapeHtml(title)}</h1>${body}</html>`;

/** GitHub's code lives this long too. */
const OPEN_MS = 60 * 60 * 1000;
const CODE_TRIES = 5;
/** About ten minutes, so a short 1Password outage loses nothing. */
const SAVE_TRIES = 40;
const MAX_WAIT_MS = 15_000;

export function createRegistration(deps: RegistrationDeps) {
  const token = deps.token ?? (() => randomBytes(24).toString('base64url'));
  const start = `/${token()}`;
  const state = token();
  const now = deps.now ?? Date.now;
  let opened = now();
  let expired = false;
  let work: Promise<Reply> | undefined;
  let finish: (ok: boolean) => void = () => undefined;
  const finished = new Promise<boolean>((done) => (finish = done));

  const isState = (given: string | null) => {
    const a = Buffer.from(given ?? '');
    const b = Buffer.from(state);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  /** The code works once and the keys exist nowhere else, so every step after it is tried again. */
  async function retry<T>(what: string, tries: number, step: () => T | Promise<T>): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await step();
      } catch (error) {
        if (i >= tries || (error as { final?: boolean }).final) throw error;
        deps.log(`${what} failed, trying again.`);
        await deps.pause(Math.min(2000 * i, MAX_WAIT_MS));
      }
    }
  }

  async function register(code: string): Promise<Reply> {
    let made = false;
    try {
      const answer = await retry('Swapping the code', CODE_TRIES, () => deps.convert(code));
      made = true;
      const keys = keysFrom(answer);
      let saved = false;
      await retry('Saving to 1Password', SAVE_TRIES, async () => {
        if (!saved && !(await deps.vault.has(ITEM))) await deps.vault.save(ITEM, keys);
        saved = true;
        if (!same(await deps.vault.read(ITEM), keys)) throw new Error('1Password holds something else than what was saved.');
      });
      deps.log(`Registered ${keys.slug}, app id ${keys.app_id}, client id ${keys.client_id}. Keys saved in 1Password item ${ITEM} and read back.`);
      const wrong = problems(answer, deps.manifest, deps.org);
      if (wrong.length) {
        deps.log(`Look at the app before it goes live. ${wrong.join(' ')}`);
        finish(false);
        return { status: 200, html: page('Saved, with a question', `<p>The keys are saved. ${escapeHtml(wrong.join(' '))} You can close this page, Claude takes it from here.</p>`) };
      }
      finish(true);
      return { status: 200, html: page('Done', '<p>The app is registered and its keys are saved. You can close this page.</p>') };
    } catch (error) {
      deps.log(`Stopped: ${error instanceof Error ? error.message : 'unknown error'}`);
      finish(false);
      const next = made ? 'The app was made, but its keys were not saved.' : 'GitHub did not hand over the keys.';
      return { status: 502, html: page('Not finished', `<p>${next} Nothing is live. You can close this page, Claude takes it from here.</p>`) };
    }
  }

  async function handle(method: string, path: string): Promise<Reply> {
    let url: URL;
    try {
      url = new URL(path, 'http://page');
    } catch {
      return { status: 400, html: page('Wrong link', '') };
    }
    if (method !== 'GET') return { status: 405, html: page('Not allowed', '') };
    if (expired) return { status: 410, html: page('Too late', '<p>This link has ended. Ask for a new one.</p>') };
    if (url.pathname === start) {
      opened = now();
      const manifest = JSON.stringify({ ...deps.manifest, redirect_url: `${deps.pageUrl}/done` });
      const action = `https://github.com/organizations/${encodeURIComponent(deps.org)}/settings/apps/new?state=${encodeURIComponent(state)}`;
      return {
        status: 200,
        html: page(
          `Register ${deps.manifest.name}`,
          `<p>This opens GitHub. Sign in if it asks, then press Create once.</p><form method="post" action="${escapeHtml(action)}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}"><button>Open GitHub</button></form><script>document.forms[0].submit()</script>`,
        ),
      };
    }
    if (url.pathname === '/done') {
      const code = url.searchParams.get('code');
      if (!isState(url.searchParams.get('state')) || !code) return { status: 400, html: page('Wrong link', '<p>Open the link you were sent again.</p>') };
      // A reload gets the answer of the first visit. The code is never swapped twice.
      return (work ??= register(code));
    }
    return { status: 404, html: page('Not found', '') };
  }

  /** Ends an unused page after its time. A swap or save that has begun always runs to its own end. */
  function expire(): boolean {
    if (work || expired || now() - opened < OPEN_MS) return false;
    expired = true;
    deps.log('Nobody used the link in time. Nothing was registered here.');
    finish(false);
    return true;
  }

  return { link: `${deps.pageUrl}${start}`, handle, expire, finished };
}

/** The web server. No request, however odd, may end the process: it may hold keys that are not saved yet. */
export function serve(registration: Pick<ReturnType<typeof createRegistration>, 'handle'>): Server {
  const server = createServer((req, res) => {
    res.on('error', () => undefined);
    registration
      .handle(req.method ?? 'GET', req.url ?? '/')
      .catch((): Reply => ({ status: 500, html: page('Something went wrong', '') }))
      .then((reply) => {
        res.writeHead(reply.status, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-robots-tag': 'noindex',
        });
        res.end(reply.html);
      })
      .catch(() => res.destroy());
  });
  // A save can take minutes, and the last page waits for it.
  server.requestTimeout = 0;
  return server;
}

/** Swaps the code. GitHub needs no sign-in for it. The code goes in the path, so errors never show the URL. */
export const convertAt =
  (doFetch: typeof fetch) =>
  async (code: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await doFetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'versimo-register', 'x-github-api-version': '2022-11-28' },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error('GitHub could not be reached.');
    }
    if (res.ok) {
      // The parser's own error can quote the text it read, which holds the keys.
      return res.json().catch(() => {
        throw Object.assign(new Error("GitHub's answer could not be read."), { final: true });
      });
    }
    throw Object.assign(new Error(`GitHub answered ${res.status} to the code.`), { final: res.status < 500 });
  };

const OP_TIMEOUT_MS = 30_000;

export type Op = (args: string[], input?: string) => Promise<{ status: number | null; stdout: string }>;

/**
 * op ignores its input unless it is a real pipe, and Node hands a child a socket. `cat` makes it a pipe.
 * A call that hangs is killed with everything it started, so a late save cannot follow the next try.
 */
export const opRunner =
  (timeoutMs = OP_TIMEOUT_MS): Op =>
  (args, input) =>
    new Promise((done) => {
      const bin = process.env.OP_BIN || 'op';
      const [cmd, argv] = input === undefined ? [bin, args] : ['sh', ['-c', 'cat | "$0" "$@"', bin, ...args]];
      const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
      const out: Buffer[] = [];
      const end = (status: number | null) => {
        clearTimeout(timer);
        done({ status, stdout: status === null ? '' : Buffer.concat(out).toString('utf8') });
      };
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // It ended by itself just now.
        }
        end(null);
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stdin.on('error', () => undefined);
      child.on('error', () => end(null));
      child.on('close', (code) => end(code));
      child.stdin.end(input ?? '');
    });

/** 1Password through its command line. Values go in on stdin, so they are never in a process list. */
export function opVault(vault: string, op: Op = opRunner()): Vault {
  const must = async (what: string, args: string[], input?: string) => {
    const res = await op(args, input);
    if (res.status !== 0) throw new Error(`1Password could not ${what}.`);
    return res.stdout;
  };
  // The parser's own error can quote the text it read, which holds the keys.
  const parse = <T>(text: string): T => {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error("1Password's answer could not be read.");
    }
  };
  return {
    async has(title) {
      const items = parse<Array<{ title: string }>>((await must('list the vault', ['item', 'list', '--vault', vault, '--format', 'json'])) || '[]');
      return items.some((i) => i.title === title);
    },
    async save(title, keys) {
      const item = {
        title,
        category: 'API_CREDENTIAL',
        fields: FIELDS.map((f) => ({ id: f, label: f, type: PLAIN.includes(f) ? 'STRING' : 'CONCEALED', value: keys[f] })),
      };
      // op reads its input only when the dash comes first.
      await must('save the item', ['item', 'create', '-', '--vault', vault, '--format', 'json'], JSON.stringify(item));
    },
    async read(title) {
      const item = parse<{ fields?: Array<{ label?: string; value?: string }> }>(await must('read the item', ['item', 'get', title, '--vault', vault, '--format', 'json']));
      return Object.fromEntries(FIELDS.map((f) => [f, item.fields?.find((x) => x.label === f)?.value ?? ''])) as unknown as AppKeys;
    },
    async remove(title) {
      await must('delete the item', ['item', 'delete', title, '--vault', vault]);
    },
  };
}

/** Saves, reads back and deletes a test item of the same shape, and makes sure the real one is not there yet. */
export async function checkVault(vault: Vault): Promise<void> {
  if (await vault.has(ITEM)) throw new Error(`1Password already has an item ${ITEM}. Look at it before you register again.`);
  const title = `${ITEM}-test-${randomBytes(4).toString('hex')}`;
  const random = () => randomBytes(20).toString('hex');
  const keys: AppKeys = {
    app_id: '1',
    slug: 'test',
    client_id: 'test',
    client_secret: random(),
    webhook_secret: random(),
    private_key_base64: randomBytes(1700).toString('base64'),
  };
  await vault.save(title, keys);
  try {
    if (!same(await vault.read(title), keys)) throw new Error('1Password gave back something else than what was saved.');
  } finally {
    await vault.remove(title);
  }
}

async function main([command]: string[]) {
  const { OP_VAULT, PAGE_URL, GITHUB_ORG = 'luca-sia', PORT = '8791' } = process.env;
  if (!OP_VAULT) throw new Error('Set OP_VAULT.');
  const vault = opVault(OP_VAULT);
  if (command === 'check') {
    await checkVault(vault);
    return console.log('1Password: saved, read back and deleted a test item.');
  }
  if (command !== 'serve') throw new Error('Use: check | serve');
  if (!PAGE_URL || new URL(PAGE_URL).protocol !== 'https:') throw new Error('Set PAGE_URL to the private https address of this page.');
  await checkVault(vault);
  const registration = createRegistration({
    manifest: JSON.parse(readFileSync(new URL('../../github-app/manifest.json', import.meta.url), 'utf8')) as Manifest,
    org: GITHUB_ORG,
    pageUrl: PAGE_URL.replace(/\/+$/, ''),
    vault,
    convert: convertAt(fetch),
    pause: (ms) => new Promise((done) => setTimeout(done, ms)),
    log: (line) => console.log(line),
  });
  const server = serve(registration);
  server.listen(Number(PORT), '127.0.0.1', () => console.log(`Open: ${registration.link}`));
  const clock = setInterval(() => registration.expire(), 60_000);
  const ok = await registration.finished;
  clearInterval(clock);
  // Leaves time for the last page to reach the browser.
  setTimeout(() => process.exit(ok ? 0 : 1), 5000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : 'failed');
    process.exit(1);
  });
}
