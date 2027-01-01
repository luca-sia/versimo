import { readExport, type BundlePlatform } from './bundle.js';
import { affectedModules, allModules, type AffectedMap, type AffectedResult } from './affected.js';
import { CHANGE_FIELDS, changeFields, changeRefusal, missingChangeFields } from './change.js';
import type { DeployClient } from './deploy.js';
import { scanPages, type SitePage } from './pages.js';
import { planRelease, type ReleaseInput, type ReleasePlan } from './release.js';
import { VersimoError } from './types.js';

export type ParamType = 'string' | 'number' | 'boolean' | 'lines';

export interface CommandParam {
  name: string;
  type: ParamType;
  description: string;
  required?: boolean;
  /** Taken in order from the command line instead of a flag. */
  positional?: boolean;
}

export interface CommandContext {
  /** The deploy client, made only for commands that call the API. */
  client(): DeployClient;
  readFile(path: string): Promise<string>;
  /** Raw file bytes. Without it, commands that upload files are refused. */
  readBytes?(path: string): Promise<Uint8Array<ArrayBuffer>>;
}

export type CommandInput = Record<string, unknown>;

export interface Command {
  name: string;
  description: string;
  params: CommandParam[];
  /** Changes modules, so the project's change request rules apply. */
  write: boolean;
  run(context: CommandContext, input: CommandInput): Promise<unknown>;
}

const MODULE: CommandParam = { name: 'module', type: 'string', description: 'The module name.', required: true, positional: true };

const CHANGE_PARAMS: CommandParam[] = [
  { name: 'reason', type: 'string', description: 'Why this change is made.' },
  { name: 'ticket', type: 'string', description: 'The ticket id for this change.' },
  { name: 'environment', type: 'string', description: 'The environment this change is for.' },
];

const text = (input: CommandInput, name: string) => input[name] as string;

const write = (
  name: string,
  description: string,
  params: CommandParam[],
  run: (client: DeployClient, input: CommandInput) => Promise<unknown>,
): Command => ({
  name,
  description,
  params: [...params, ...CHANGE_PARAMS],
  write: true,
  run: (context, input) => run(context.client(), input),
});

export const COMMANDS: readonly Command[] = [
  {
    name: 'list',
    description: 'List the modules of the project with their last, current and next versions.',
    params: [],
    write: false,
    run: (context) => context.client().list(),
  },
  write(
    'create',
    'Create a module with its current version and an optional last version.',
    [
      MODULE,
      { name: 'current', type: 'string', description: 'The version most users get.', required: true, positional: true },
      { name: 'last', type: 'string', description: 'The version a rollback returns to.', positional: true },
    ],
    (client, input) => client.create(text(input, 'module'), text(input, 'current'), input.last as string | undefined, changeFields(input)),
  ),
  write(
    'draft',
    'Draft the next version of a module, with no traffic yet.',
    [
      MODULE,
      { name: 'version', type: 'string', description: 'The next version.', required: true, positional: true },
      { name: 'patch', type: 'boolean', description: 'Replace a next version that has traffic with a patch.' },
    ],
    (client, input) =>
      client.draft(text(input, 'module'), text(input, 'version'), { patch: input.patch === true, ...changeFields(input) }),
  ),
  write(
    'rollout',
    'Send a share of users to the next version.',
    [MODULE, { name: 'share', type: 'number', description: 'The share of users, 0 to 100.', required: true, positional: true }],
    (client, input) => client.rollout(text(input, 'module'), input.share as number, changeFields(input)),
  ),
  write('promote', 'Make the next version current for everyone.', [MODULE], (client, input) =>
    client.promote(text(input, 'module'), changeFields(input)),
  ),
  write('rollback', 'Roll a module back to its current or last version.', [MODULE], (client, input) =>
    client.rollback(text(input, 'module'), changeFields(input)),
  ),
  {
    name: 'publish-bundle',
    description:
      'Publish the update bundle of a module version for one platform and runtime version from an expo export folder. Uploads only new assets.',
    params: [
      MODULE,
      { name: 'version', type: 'string', description: 'The module version this bundle is.', required: true, positional: true },
      { name: 'platform', type: 'string', description: 'ios or android.', required: true },
      { name: 'runtime-version', type: 'string', description: 'The runtime version the bundle was built for.', required: true },
      { name: 'dir', type: 'string', description: 'The expo export folder. Default dist.' },
      ...CHANGE_PARAMS,
    ],
    write: true,
    run: (context, input) => publishBundle(context, input),
  },
  {
    name: 'history',
    description: 'Show the project history, newest first, with who made each change and from which client.',
    params: [{ name: 'limit', type: 'number', description: 'How many entries, 1 to 500. Default 50.' }],
    write: false,
    run: (context, input) => context.client().history(input.limit as number | undefined),
  },
  {
    name: 'affected',
    description: 'Say which modules a set of changed files touches, from the module map.',
    params: [
      { name: 'map', type: 'string', description: 'The module map file. Default versimo.ci.json.', positional: true },
      { name: 'files', type: 'lines', description: 'The changed files, one per entry.' },
      { name: 'all', type: 'boolean', description: 'Turn every module on.' },
    ],
    write: false,
    run: async (context, input): Promise<AffectedResult> => {
      const map = JSON.parse(await context.readFile((input.map as string | undefined) ?? 'versimo.ci.json')) as AffectedMap;
      return input.all === true ? allModules(map) : affectedModules(map, (input.files as string[] | undefined) ?? []);
    },
  },
  {
    name: 'scan-pages',
    description: 'List the pages of the site and the modules on each, from the files of the repo and the module map. Changes nothing.',
    params: [
      { name: 'map', type: 'string', description: 'The module map file. Default versimo.ci.json.', positional: true },
      { name: 'files', type: 'lines', description: 'The files of the repo, one per entry.' },
    ],
    write: false,
    run: async (context, input): Promise<{ pages: SitePage[] }> => {
      const map = await readJson(context, (input.map as string | undefined) ?? 'versimo.ci.json', 'module map');
      return { pages: await scanPages(map as unknown as AffectedMap, (input.files as string[] | undefined) ?? [], context.readFile) };
    },
  },
  {
    name: 'send-pages',
    description: 'Send the map of pages, which the visual canvas on versimo.dev draws. It replaces the map sent before.',
    params: [
      { name: 'file', type: 'string', description: 'The map file. Default versimo.pages.json.', positional: true },
      ...CHANGE_PARAMS,
    ],
    write: true,
    run: async (context, input) => {
      const { pages } = await readJson(context, (input.file as string | undefined) ?? 'versimo.pages.json', 'map of pages');
      if (!Array.isArray(pages)) throw refuse('the map of pages needs a list called pages');
      return context.client().sendPages(pages as SitePage[], changeFields(input));
    },
  },
  {
    name: 'release-plan',
    description:
      'Dry run a native release: the phased store steps, the switch on by Versimo and which modules keep a last copy. Changes nothing.',
    params: [
      { name: 'plan', type: 'string', description: 'The release file. Default versimo.release.json.', positional: true },
      { name: 'by', type: 'string', description: 'Who is shown as making the changes in the dry run.' },
    ],
    write: false,
    run: async (context, input): Promise<ReleasePlan> => {
      const file = await readJson(context, (input.plan as string | undefined) ?? 'versimo.release.json', 'release file');
      const plan = file as unknown as Omit<ReleaseInput, 'records'> & Partial<Pick<ReleaseInput, 'records'>>;
      const records = plan.records ?? (await context.client().list()).map((m) => ({ ...m }));
      return planRelease({ ...plan, records }, input.by === undefined ? {} : { by: input.by as string });
    },
  },
];

async function readJson(context: CommandContext, path: string, what: string): Promise<Record<string, unknown>> {
  const source = await context.readFile(path);
  let file: unknown;
  try {
    file = JSON.parse(source);
  } catch {
    throw refuse(`${what} must be valid JSON`);
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file)) throw refuse(`${what} must be an object`);
  return file as Record<string, unknown>;
}

const MISSING_BATCH = 2000;

async function publishBundle(context: CommandContext, input: CommandInput) {
  const platform = text(input, 'platform');
  if (platform !== 'ios' && platform !== 'android') throw refuse('platform must be ios or android');
  if (!context.readBytes) throw refuse('publish-bundle needs file access');
  const found = await readExport(context.readBytes, (input.dir as string | undefined) ?? 'dist', platform as BundlePlatform);
  const client = context.client();
  const files = [found.launchAsset, ...found.assets];
  const hashes = [...new Set(files.map((f) => f.hash))];
  const missing = new Set<string>();
  for (let i = 0; i < hashes.length; i += MISSING_BATCH) {
    for (const h of await client.missingAssets(hashes.slice(i, i + MISSING_BATCH))) missing.add(h);
  }
  const uploaded = new Set<string>();
  for (const f of files) {
    if (!missing.has(f.hash) || uploaded.has(f.hash)) continue;
    await client.uploadAsset(f.hash, f.bytes, f.contentType);
    uploaded.add(f.hash);
  }
  const strip = ({ bytes: _bytes, ...rest }: (typeof files)[number]) => rest;
  const bundle = await client.publishBundle(
    text(input, 'module'),
    {
      version: text(input, 'version'),
      platform: platform as BundlePlatform,
      runtimeVersion: text(input, 'runtime-version'),
      launchAsset: strip(found.launchAsset),
      assets: found.assets.map(strip),
    },
    changeFields(input),
  );
  return { bundle, uploaded: uploaded.size, reused: hashes.length - uploaded.size };
}

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name);
}

const refuse = (message: string) => new VersimoError('INVALID_INPUT', message);

function check(command: Command, input: CommandInput): CommandInput {
  const out: CommandInput = {};
  for (const key of Object.keys(input)) {
    if (!command.params.some((p) => p.name === key)) throw refuse(`${command.name} does not take ${key}`);
  }
  for (const param of command.params) {
    const value = input[param.name];
    if (value === undefined || value === null || value === '') {
      if (param.required) throw refuse(`${command.name} needs ${param.name}`);
      continue;
    }
    const ok =
      param.type === 'lines'
        ? Array.isArray(value) && value.every((v) => typeof v === 'string')
        : param.type === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : typeof value === param.type;
    if (!ok) throw refuse(`${param.name} must be ${param.type === 'lines' ? 'a list of text' : `a ${param.type}`}`);
    out[param.name] = value;
  }
  return out;
}

/** Runs one command for the CLI or the MCP, with the same checks and the same change request rules. */
export async function runCommand(context: CommandContext, name: string, input: CommandInput = {}): Promise<unknown> {
  const command = findCommand(name);
  if (!command) throw refuse(`Unknown command ${name}`);
  const checked = check(command, input);
  if (command.write) {
    const missing = missingChangeFields(await context.client().settings(), checked);
    if (missing.length) throw refuse(changeRefusal(missing));
  }
  return command.run(context, checked);
}

/** Reads `<positional...> --flag value --switch` for one command. */
export function parseArgs(command: Command, args: string[]): CommandInput {
  const input: CommandInput = {};
  const positional = command.params.filter((p) => p.positional);
  const convert = (param: CommandParam, raw: string) => {
    if (param.type !== 'number') return raw;
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n)) throw refuse(`${param.name} must be a number`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      while (positional[0] && Object.hasOwn(input, positional[0].name)) positional.shift();
      const param = positional.shift();
      if (!param) throw refuse(`${command.name} takes no more arguments: ${arg}`);
      input[param.name] = convert(param, arg);
      continue;
    }
    const [flag, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    const param = command.params.find((p) => p.name === flag && p.type !== 'lines');
    if (!param) throw refuse(`${command.name} does not take --${flag}`);
    if (Object.hasOwn(input, flag)) throw refuse(`--${flag} is given more than once`);
    if (param.type === 'boolean') {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw refuse(`--${flag} takes true or false`);
      input[flag] = inline !== 'false';
      continue;
    }
    const raw = inline ?? args[++i];
    if (raw === undefined) throw refuse(`--${flag} needs a value`);
    input[flag] = convert(param, raw);
  }
  return input;
}

/** The command line for one command, from its params. */
export function usageLine(command: Command): string {
  const parts = command.params
    .filter((p) => !CHANGE_FIELDS.includes(p.name as never) && p.type !== 'lines')
    .map((p) => {
      if (p.positional) return p.required ? `<${p.name}>` : `[${p.name}]`;
      const flag = p.type === 'boolean' ? `--${p.name}` : `--${p.name} ${p.type === 'number' ? 'n' : `<${p.name}>`}`;
      return p.required ? flag : `[${flag}]`;
    });
  return [command.name, ...parts].join(' ');
}

/** A JSON Schema for one command's input, as an MCP tool takes it. */
export function inputSchema(command: Command): object {
  const properties: Record<string, object> = {};
  for (const p of command.params) {
    properties[p.name] =
      p.type === 'lines' ? { type: 'array', items: { type: 'string' }, description: p.description } : { type: p.type, description: p.description };
  }
  const required = command.params.filter((p) => p.required).map((p) => p.name);
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}
