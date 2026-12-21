/**
 * Runs the Versimo archive on an always-on device or a local machine.
 *
 *   npm run archive -- init --archive-dir /mnt/nas/versimo
 *   DATABASE_URL=postgres://... npm run archive -- nightly --archive-dir /mnt/nas/versimo
 *   DATABASE_URL=postgres://... npm run archive -- move --archive-dir /mnt/nas/versimo --plan free
 *   DATABASE_URL=postgres://... npm run archive -- serve --archive-dir /mnt/nas/versimo --plans plans.json
 *   npm run archive -- verify --archive-dir /mnt/nas/versimo
 *
 * --plans reads a JSON object of project id to plan (free, pro or team). Projects not
 * named use --plan, which defaults to free while plans are not stored yet.
 */
import { readFile } from 'node:fs/promises';

import postgres from 'postgres';

import type { Plan } from '../src/archive.js';
import { erasedLeftovers, initializeArchive, moveExpiredHistory, runArchiveNightly, serveArchiveRequests, verifyArchive } from '../src/archive-worker.js';
import { PgStore } from '../src/pg-store.js';

export const USAGE =
  'usage: archive-device.ts <init|move|serve|nightly|verify> --archive-dir <dir> [--plan free|pro|team] [--plans <json-file>]';

interface Options {
  command: 'init' | 'move' | 'serve' | 'nightly' | 'verify';
  archiveDir: string;
  plan: Plan;
  plansFile: string | null;
}

const COMMANDS = new Set(['init', 'move', 'serve', 'nightly', 'verify']);
const PLANS = new Set(['free', 'pro', 'team']);

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Options {
  let command = '';
  let archiveDir = env.VERSIMO_ARCHIVE_DIR ?? '';
  let plan = env.VERSIMO_ARCHIVE_PLAN ?? 'free';
  let plansFile = env.VERSIMO_ARCHIVE_PLANS ?? null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--archive-dir' || arg === '--plan' || arg === '--plans') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      if (arg === '--archive-dir') archiveDir = value;
      else if (arg === '--plan') plan = value;
      else plansFile = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`);
    } else if (!command) {
      command = arg;
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  if (!COMMANDS.has(command)) throw new Error(`expected a command: ${USAGE}`);
  if (!archiveDir) throw new Error(`--archive-dir is required (or set VERSIMO_ARCHIVE_DIR). ${USAGE}`);
  if (!PLANS.has(plan)) throw new Error(`unknown plan ${plan}, expected free, pro or team`);
  return { command: command as Options['command'], archiveDir, plan: plan as Plan, plansFile };
}

async function readPlansFile(path: string | null): Promise<Record<string, Plan>> {
  if (!path) return {};
  const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--plans must be a JSON object of project id to plan');
  const out: Record<string, Plan> = {};
  for (const [projectId, plan] of Object.entries(parsed)) {
    if (typeof plan !== 'string' || !PLANS.has(plan)) throw new Error(`plan for ${projectId} must be free, pro or team`);
    out[projectId] = plan as Plan;
  }
  return out;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'init') {
    const marker = await initializeArchive(options.archiveDir);
    process.stdout.write(`${JSON.stringify(marker, null, 2)}\n`);
    return;
  }
  if (options.command === 'verify') {
    const result = await verifyArchive(options.archiveDir);
    // With a database, also report files left over from deleted or erased projects.
    if (process.env.DATABASE_URL) {
      const db = postgres(process.env.DATABASE_URL, { onnotice: () => {}, max: 1 });
      try {
        for (const path of await erasedLeftovers(new PgStore(db), options.archiveDir)) {
          result.errors.push(`${path}: belongs to an erased project`);
        }
      } finally {
        await db.end({ timeout: 5 });
      }
      result.ok = result.errors.length === 0;
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required for move, serve and nightly');
  const plans = await readPlansFile(options.plansFile);
  const planOf = (projectId: string): Plan => plans[projectId] ?? options.plan;
  const sql = postgres(url, { onnotice: () => {}, max: 2 });
  try {
    const store = new PgStore(sql);
    const result =
      options.command === 'move'
        ? await moveExpiredHistory(store, { archiveDir: options.archiveDir, planOf })
        : options.command === 'serve'
          ? await serveArchiveRequests(store, { archiveDir: options.archiveDir, planOf })
          : await runArchiveNightly(store, { archiveDir: options.archiveDir, planOf });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    const errors =
      options.command === 'serve'
        ? (result as Awaited<ReturnType<typeof serveArchiveRequests>>).errors
        : options.command === 'nightly'
          ? (result as Awaited<ReturnType<typeof runArchiveNightly>>).serve.errors
          : [];
    if (errors.length > 0) process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const invoked = process.argv[1] ?? '';
if (invoked.endsWith('archive-device.ts') || invoked.endsWith('archive-device.js')) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
