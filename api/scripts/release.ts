/**
 * Releases the versimo.dev API through Versimo itself: next goes up as a tagged
 * Cloudflare version, gets a share of traffic, then is promoted or rolled back.
 * Every step is recorded on versimo.dev as module `api`, with the deploy key.
 *
 *   npm run release -- status
 *   npm run release -- next 1.1.0       upload v1.1.0, 0% of traffic
 *   npm run release -- next patch       the same, one patch above current
 *                      --secrets-file f adds the Worker secrets in f (JSON) to that version only
 *   npm run release -- rollout 10       10% of requests on next
 *   npm run release -- promote          next to 100%, checked, or back to current
 *   npm run release -- rollback         next off, or current back to last, checked
 *
 * Needs VERSIMO_DEPLOY_KEY and a Wrangler login. Migrations run before `next`
 * and must stay readable by current and last, so a rollback never meets a schema
 * it cannot read.
 *
 * Going back can be refused once a Worker secret has changed (Cloudflare error
 * 10220). Only then is the older version forced, and it runs with its old secret
 * values. The output says so.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { compareSemver, createDeployClient, isSemver, type DeployClient, type DeployModule } from '../../src/index.js';

export const MODULE = 'api';
const WRANGLER = 'wrangler@4.168.0';
const WORKER = 'versimo-api';

/** Runs a command and returns its output, or throws a CommandError with what it printed. */
export type Run = (cmd: string, args: string[]) => string;

export class CommandError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
}

export const runCommand: Run = (cmd, args) => {
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) throw new CommandError(`${cmd} ${args.slice(0, 3).join(' ')} failed`, `${res.stdout}\n${res.stderr}`);
  return res.stdout;
};

export interface ReleaseDeps {
  versimo: DeployClient;
  run: Run;
  /** Waits between tries of a read only call. Optional: tests leave it out and do not wait. */
  pause?: (ms: number) => void;
  /**
   * Answers true when the live API is healthy, and when a version id is given, that version
   * answers. `oldId` is the version it replaces: while that one still answers, it waits longer.
   */
  healthy: (versionId?: string, oldId?: string) => Promise<boolean>;
  log: (line: string) => void;
}

interface CfVersion {
  id: string;
  annotations?: Record<string, string>;
}

/** The commit goes into the upload message, so a later run can tell which commit a version holds. */
const COMMIT_LENGTH = 12;
const commitNote = (commit: string) => `commit ${commit.slice(0, COMMIT_LENGTH)}`;

const tagOf = (version: string) => `v${version}`;

function wrangler(deps: ReleaseDeps, args: string[]): string {
  return deps.run('npx', [WRANGLER, ...args]);
}

/** A failure to reach Cloudflare at all, as Node and Wrangler print it. Nothing was changed by the call. */
const networkError = (error: unknown) =>
  error instanceof CommandError && /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EPIPE|socket hang up|network error/i.test(error.output);

const READ_TRIES = 4;
const READ_WAIT_MS = 5000;

/**
 * A read only Wrangler call (deployments status, versions list), tried again after a network
 * error. Never used for upload, deploy or rollback: those change traffic and run once.
 */
function wranglerRead(deps: ReleaseDeps, args: string[]): string {
  for (let attempt = 1; ; attempt++) {
    try {
      return wrangler(deps, args);
    } catch (error) {
      if (!networkError(error) || attempt >= READ_TRIES) throw error;
      deps.log(`wrangler ${args.slice(0, 2).join(' ')} could not reach Cloudflare (try ${attempt} of ${READ_TRIES}). Trying again.`);
      deps.pause?.(READ_WAIT_MS * attempt);
    }
  }
}

function liveSplit(deps: ReleaseDeps): { version_id: string; percentage: number }[] {
  const status = JSON.parse(wranglerRead(deps, ['deployments', 'status', '--json'])) as { versions?: { version_id: string; percentage: number }[] };
  return status.versions ?? [];
}

/** The newest Cloudflare version with this Versimo version's tag. Wrangler lists the last 10, oldest first. */
function idForTag(deps: ReleaseDeps, version: string): string | null {
  const list = JSON.parse(wranglerRead(deps, ['versions', 'list', '--json'])) as CfVersion[];
  return list.filter((v) => v.annotations?.['workers/tag'] === tagOf(version)).at(-1)?.id ?? null;
}

/** Current's id: by its tag, or for the first release, the live version that is not next. */
function currentId(deps: ReleaseDeps, record: DeployModule, nextId: string | null = null): string {
  const tagged = idForTag(deps, record.current);
  if (tagged) return tagged;
  const others = liveSplit(deps).filter((v) => v.version_id !== nextId);
  if (others.length !== 1) throw new Error(`Cannot find current v${record.current} on Cloudflare: it has no tag and more than one version is live.`);
  return others[0]!.version_id;
}

function deploy(deps: ReleaseDeps, specs: [string, number][], message: string) {
  const args = ['versions', 'deploy', ...specs.map(([id, pct]) => `${id}@${pct}%`), '--message', message, '--yes'];
  wrangler(deps, args);
}

const refusedOverSecrets = (error: unknown) => error instanceof CommandError && /code: 10220\b/.test(error.output);

/** The secret names Wrangler lists before it forces a rollback. */
function changedSecrets(output: string): string[] {
  const [, listed] = output.split('secrets have changed since');
  return [...(listed ?? '').matchAll(/^\s*\* (\S+)/gm)].map((m) => m[1]!);
}

/**
 * All traffic back to an older version. `versions deploy` cannot force, so when Cloudflare
 * refuses because a secret changed, `wrangler rollback` does it: it tries without force,
 * then forces on that refusal only. With its output piped it answers its own prompt.
 */
async function goBack(deps: ReleaseDeps, versionId: string, message: string) {
  try {
    deploy(deps, [[versionId, 100]], message);
    return;
  } catch (error) {
    if (!refusedOverSecrets(error)) throw error;
  }
  deps.log(`Cloudflare refused to go back to ${versionId} because a Worker secret changed after it was deployed (error 10220).`);
  const output = wrangler(deps, ['rollback', versionId, '--name', WORKER, '--message', message, '--yes']);
  const live = liveSplit(deps);
  if (live.length !== 1 || live[0]!.version_id !== versionId) throw new Error(`wrangler rollback did not move traffic to ${versionId}. Check: npx wrangler deployments status`);
  const names = changedSecrets(output).join(', ') || 'not listed by Wrangler';
  deps.log(`FORCED: ${versionId} is live again with its old secret values. Secrets changed since then: ${names}.`);
  deps.log('If a secret was changed because it leaked or was revoked, set it again and release a patch now.');
  if (!(await deps.healthy())) deps.log(`Warning: ${versionId} is not healthy. Its old secret values may no longer work.`);
}

async function record(deps: ReleaseDeps): Promise<DeployModule> {
  const found = (await deps.versimo.list()).find((m) => m.module === MODULE);
  if (!found) throw new Error(`versimo.dev has no module "${MODULE}". Create it first: npx versimo create ${MODULE} <live version>`);
  return found;
}

export async function status(deps: ReleaseDeps) {
  const r = await record(deps);
  deps.log(`versimo: last ${r.last ?? '-'}, current ${r.current}, next ${r.next ?? '-'} at ${r.rollout}%, ${r.healthy ? 'healthy' : 'unhealthy'}`);
  for (const v of liveSplit(deps)) deps.log(`cloudflare: ${v.version_id} at ${v.percentage}%`);
}

/** The next patch above current, and above a draft next that has no traffic yet. */
export function nextPatch(r: Pick<DeployModule, 'current' | 'next'>): string {
  const base = r.next && compareSemver(r.next, r.current) > 0 ? r.next : r.current;
  const [, major, minor, patch, pre] = /^(\d+)\.(\d+)\.(\d+)(-[^+]*)?/.exec(base)!;
  return pre ? `${major}.${minor}.${patch}` : `${major}.${minor}.${Number(patch) + 1}`;
}

export async function next(deps: ReleaseDeps, requested: string, commit?: string, secretsFile?: string) {
  const r = await record(deps);
  const version = requested === 'patch' ? nextPatch(r) : requested;
  if (!isSemver(version) || compareSemver(version, r.current) <= 0) {
    throw new Error(`next must be a semver above current v${r.current}.`);
  }
  if (r.next && r.rollout > 0) throw new Error(`next v${r.next} has ${r.rollout}% of traffic. Promote it or roll it back first.`);
  // Upload first: a version with no traffic changes nothing, and Versimo only records next once it exists.
  wrangler(deps, ['versions', 'upload', '--tag', tagOf(version), '--message', `versimo-api ${tagOf(version)}${commit ? ` (${commitNote(commit)})` : ''}`, ...(secretsFile ? ['--secrets-file', secretsFile] : [])]);
  await deps.versimo.draft(MODULE, version);
  deps.log(`next v${version} uploaded with no traffic. Run rollout to give it a share.`);
}

/**
 * True when current was uploaded from this commit and serves all traffic. A second Deploy API run
 * for the same merge then ends with no release, so last keeps the code from before it (LV-4150).
 *
 * The record alone does not say what is live: a promote can be saved while traffic goes back
 * (LV-4157). That mismatch throws, so the run does not end green with the old code serving.
 * The error names the way out of the state it found (LV-4162).
 */
export async function builtFrom(deps: ReleaseDeps, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{12,64}$/i.test(commit)) throw new Error('built needs a full commit id.');
  const r = await record(deps);
  const list = JSON.parse(wranglerRead(deps, ['versions', 'list', '--json'])) as CfVersion[];
  const current = list.filter((v) => v.annotations?.['workers/tag'] === tagOf(r.current)).at(-1);
  if (!current?.annotations?.['workers/message']?.includes(commitNote(commit))) return false;
  const live = liveSplit(deps);
  if (live.some((v) => v.version_id === current.id && v.percentage === 100)) return true;
  const serving = live.map((v) => `${v.version_id} at ${v.percentage}%`).join(', ') || 'nothing';
  // `wrangler secret put` puts a new, untagged version live. The untagged version from before the first release is older than current.
  const changedOutside = list.slice(list.indexOf(current) + 1).some((v) => !v.annotations?.['workers/tag'] && live.some((l) => l.version_id === v.id));
  const nextId = r.next ? list.filter((v) => v.annotations?.['workers/tag'] === tagOf(r.next!)).at(-1)?.id : undefined;
  // Checked before the rollout: after an outside change, promote and rollback can both force current live on its old secrets.
  let wayOut = 'If a promote failed and the record was not corrected, run npx versimo rollback api, then run the deploy again.';
  if (changedOutside) {
    const release = 'release a patch (npm run release -- next patch, then promote). Do not roll back.';
    wayOut =
      r.next && r.rollout > 0
        ? `A secret or other change outside this script went live during the rollout of next v${r.next}. Set the rollout to 0 (npx versimo rollout api 0), then ${release}`
        : `A secret or other change outside this script went live. ${release[0]!.toUpperCase()}${release.slice(1)}`;
  } else if (r.next && r.rollout > 0) {
    wayOut = `next v${r.next} is rolling out. Finish it with npm run release -- promote, or take it off with npm run release -- rollback.`;
  } else if (live.some((l) => l.version_id === nextId)) {
    wayOut = `next v${r.next} is live but has no rollout on the record. Finish it with npm run release -- promote, or go back to current by hand (npx wrangler rollback ${current.id} --name ${WORKER}). Do not run npx versimo rollback api.`;
  }
  throw new Error(`The record says current v${r.current} (${current.id}) was built from this commit, but Cloudflare serves ${serving}. ${wayOut}`);
}

export async function rollout(deps: ReleaseDeps, share: number) {
  if (!Number.isInteger(share) || share < 1 || share > 99) throw new Error('rollout takes a whole share from 1 to 99. Use promote for 100.');
  const r = await record(deps);
  if (!r.next) throw new Error('There is no next to roll out.');
  const nextId = idForTag(deps, r.next);
  if (!nextId) throw new Error(`next v${r.next} is not uploaded to Cloudflare.`);
  const curId = currentId(deps, r, nextId);
  // Saved first: rollback takes next off only when the record says it has traffic.
  await deps.versimo.rollout(MODULE, share);
  deploy(deps, [[curId, 100 - share], [nextId, share]], `versimo-api ${tagOf(r.next)} at ${share}%`);
  deps.log(`next v${r.next} serves ${share}% of requests.`);
}

export async function promote(deps: ReleaseDeps) {
  const r = await record(deps);
  if (!r.next) throw new Error('There is no next to promote.');
  const nextId = idForTag(deps, r.next);
  if (!nextId) throw new Error(`next v${r.next} is not uploaded to Cloudflare.`);
  const curId = currentId(deps, r, nextId);
  let reason: string;
  try {
    deploy(deps, [[nextId, 100]], `versimo-api ${tagOf(r.next)} promoted`);
    if (!(await deps.healthy(nextId, curId))) throw new Error('it failed its health check');
    await deps.versimo.promote(MODULE);
    deps.log(`v${r.next} is current. v${r.current} is last.`);
    return;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  // The record is saved by the API being released, so traffic goes back before the record is read or changed.
  await goBack(deps, curId, `versimo-api back to ${tagOf(r.current)}`);
  deps.log(`Traffic is back on v${r.current}.`);
  if (!(await deps.healthy(curId))) deps.log(`Warning: v${r.current} fails its health check too. Check the database: GET /api/health`);
  const after = await record(deps);
  if (after.current === r.next) await deps.versimo.rollback(MODULE);
  else await deps.versimo.rollout(MODULE, 0);
  throw new Error(`v${r.next} was not promoted: ${reason}. Traffic is back on v${r.current}.`);
}

/**
 * Traffic back, the record corrected, then an error if the version now serving is not healthy.
 * The record follows the traffic either way; the error turns a workflow run red.
 */
async function backTo(deps: ReleaseDeps, versionId: string, version: string, message: string, save: () => Promise<unknown>) {
  await goBack(deps, versionId, message);
  const healthy = await deps.healthy(versionId);
  const failed = `v${version} has all the traffic but fails its health check. Check GET /api/health and the database, then fix forward with a patch.`;
  // Said before the record is saved: the save goes through the same API and can fail too.
  if (!healthy) deps.log(`Warning: ${failed}`);
  await save();
  if (!healthy) throw new Error(failed);
}

export async function rollback(deps: ReleaseDeps) {
  const r = await record(deps);
  if (r.next && r.rollout > 0) {
    const curId = currentId(deps, r, idForTag(deps, r.next));
    await backTo(deps, curId, r.current, `versimo-api ${tagOf(r.next)} rolled back`, () => deps.versimo.rollout(MODULE, 0));
    deps.log(`next v${r.next} has no traffic again. current v${r.current} serves everyone and is healthy.`);
    return;
  }
  if (!r.last) throw new Error('Nothing to roll back to: last is empty.');
  const lastId = idForTag(deps, r.last);
  if (!lastId) throw new Error(`last v${r.last} has no Cloudflare tag. Roll back by hand: npx wrangler rollback`);
  await backTo(deps, lastId, r.last, `versimo-api back to ${tagOf(r.last)}`, () => deps.versimo.rollback(MODULE));
  deps.log(`v${r.last} is current again and healthy. Ship the fix as a patch.`);
}

/** One answer of GET /api/health. Holds only values that may go to a public log. */
export interface HealthAnswer {
  /** The HTTP status, or null when nothing answered. */
  status: number | null;
  /** 200 with the database up and a real read path (projects and modules). */
  ok: boolean;
  db: string | null;
  read: string | null;
  /** The Worker version that answered. */
  version: string | null;
}

const okOrError = (value: unknown) => (value === 'ok' || value === 'error' ? value : null);

/** Asks GET /api/health once. Anything unexpected in the answer is left out, never passed on. */
export async function probeHealth(doFetch: typeof fetch, base: string): Promise<HealthAnswer> {
  let status: number | null = null;
  let body: Partial<Record<'status' | 'db' | 'read' | 'version', unknown>> | null = null;
  try {
    const res = await doFetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000), headers: { 'cache-control': 'no-store' } });
    status = res.status;
    body = (await res.json()) as Partial<Record<string, unknown>> | null;
  } catch {
    // No answer, or not JSON: unhealthy.
  }
  const db = okOrError(body?.db);
  const read = okOrError(body?.read);
  const version = typeof body?.version === 'string' && /^[\w.-]{1,64}$/.test(body.version) ? body.version : null;
  return { status, ok: status === 200 && body?.status === 'ok' && db === 'ok' && read === 'ok', db, read, version };
}

const HEALTH_TRIES = 5;
const HEALTH_WAIT_MS = 3000;
const SWITCH_LIMIT_MS = 60_000;

/**
 * True once the API answers healthy, from `versionId` when one is given: a promote is checked
 * against the version it promoted, not just any healthy answer. Five bad tries end it. Cloudflare
 * can take a while to switch, so a healthy answer from `oldId`, the version being replaced, is
 * not a bad try: it waits for the switch, up to a minute in all.
 */
export async function waitHealthy(
  deps: { probe: () => Promise<HealthAnswer>; sleep: (ms: number) => Promise<void>; now: () => number; log: (line: string) => void },
  versionId?: string,
  oldId?: string,
): Promise<boolean> {
  const started = deps.now();
  let bad = 0;
  for (let attempt = 1; ; attempt++) {
    const a = await deps.probe();
    const elapsed = deps.now() - started;
    deps.log(
      `health try ${attempt}, ${Math.round(elapsed / 1000)}s after the switch: status ${a.status ?? 'none'}, db ${a.db ?? 'none'}, read ${a.read ?? 'none'}, version ${a.version ?? 'none'}`,
    );
    if (a.ok && (!versionId || a.version === versionId)) return true;
    const notSwitched = a.ok && oldId !== undefined && a.version === oldId;
    if (notSwitched ? elapsed >= SWITCH_LIMIT_MS : ++bad >= HEALTH_TRIES) return false;
    await deps.sleep(HEALTH_WAIT_MS);
  }
}

async function main(argv: string[]) {
  const key = process.env.VERSIMO_DEPLOY_KEY;
  if (!key) throw new Error('Set VERSIMO_DEPLOY_KEY.');
  const base = process.env.VERSIMO_BASE ?? 'https://versimo.dev';
  const deps: ReleaseDeps = {
    versimo: createDeployClient({ key, base }),
    run: runCommand,
    healthy: (versionId, oldId) =>
      waitHealthy(
        {
          probe: () => probeHealth(fetch, base),
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
          now: Date.now,
          log: (line) => console.log(line),
        },
        versionId,
        oldId,
      ),
    log: (line) => console.log(line),
  };
  deps.pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const [command, arg] = argv;
  if (command === 'status') return status(deps);
  // Prints yes or no and nothing else, so a workflow can read it.
  if (command === 'built' && arg) return console.log((await builtFrom({ ...deps, log: (line) => console.error(line) }, arg)) ? 'yes' : 'no');
  if (command === 'next' && arg) {
    const { values } = parseArgs({ args: argv.slice(2), options: { commit: { type: 'string' }, 'secrets-file': { type: 'string' } } });
    return next(deps, arg, values.commit, values['secrets-file']);
  }
  if (command === 'rollout' && arg) return rollout(deps, Number(arg));
  if (command === 'promote') return promote(deps);
  if (command === 'rollback') return rollback(deps);
  throw new Error('Use: status | built <commit> | next <version> [--commit <commit>] [--secrets-file <file>] | rollout <1-99> | promote | rollback');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
