#!/usr/bin/env node
import { affectedModules, allModules, type AffectedMap } from './affected.js';
import { createDeployClient } from './deploy.js';
import { httpRuntimeSource, runtimeUrl } from './runtime.js';
import { validateRuntimeFile } from './runtime-file.js';

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  exitCode?: number;
  stdin: AsyncIterable<string | Uint8Array>;
  stdout: { write(s: string): void };
  stderr: { write(s: string): void };
};

const USAGE = `Usage: versimo <command> [args]

  list
  create <module> <current> [last]
  draft <module> <version> [--patch]
  rollout <module> <0-100>
  promote <module>
  rollback <module>
  affected [map] [--all]
  defaults [file]

The module commands need VERSIMO_DEPLOY_KEY. VERSIMO_BASE defaults to https://versimo.dev.
affected reads changed files from stdin, one per line, and prints <module>=true|false
for each module in the map (default versimo.ci.json). --all turns every module on.
defaults needs VERSIMO_READ_KEY and writes the runtime file to bundle with your app
(default versimo.defaults.json).
`;

async function main(args: string[]): Promise<number> {
  const [command, module, value, extra] = args;
  const key = process.env.VERSIMO_DEPLOY_KEY;
  if (!command || command === 'help' || command === '--help') {
    process.stdout.write(USAGE);
    return command ? 0 : 2;
  }
  if (command === 'affected') return affected(args.slice(1));
  if (command === 'defaults') return defaults(module ?? 'versimo.defaults.json');
  if (!key) {
    process.stderr.write('Set VERSIMO_DEPLOY_KEY to the project deploy key.\n');
    return 2;
  }
  const versimo = createDeployClient({ key, base: process.env.VERSIMO_BASE });
  const need = (v: string | undefined): string => {
    if (!v) throw new Error(USAGE);
    return v;
  };
  const out = (x: unknown) => process.stdout.write(`${JSON.stringify(x, null, 2)}\n`);
  switch (command) {
    case 'list':
      out(await versimo.list());
      return 0;
    case 'create':
      out(await versimo.create(need(module), need(value), extra));
      return 0;
    case 'draft':
      out(await versimo.draft(need(module), need(value), { patch: extra === '--patch' }));
      return 0;
    case 'rollout':
      out(await versimo.rollout(need(module), Number(need(value))));
      return 0;
    case 'promote':
      out(await versimo.promote(need(module)));
      return 0;
    case 'rollback':
      out(await versimo.rollback(need(module)));
      return 0;
    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

async function defaults(path: string): Promise<number> {
  const readKey = process.env.VERSIMO_READ_KEY;
  if (!readKey) {
    process.stderr.write('Set VERSIMO_READ_KEY to the project read key.\n');
    return 2;
  }
  const result = await httpRuntimeSource(runtimeUrl(readKey, process.env.VERSIMO_BASE))(null);
  if (result.status !== 'changed') throw new Error('No runtime file returned.');
  const check = validateRuntimeFile(result.file);
  if (!check.ok) throw new Error(`Runtime file is not valid: ${check.errors.join(', ')}`);
  const fs = (await import('node:' + 'fs/promises')) as { writeFile(path: string, data: string): Promise<void> };
  await fs.writeFile(path, `${JSON.stringify(result.file, null, 2)}\n`);
  process.stderr.write(`Wrote ${path}\n`);
  return 0;
}

async function affected(args: string[]): Promise<number> {
  const mapPath = args.find((a) => !a.startsWith('--')) ?? 'versimo.ci.json';
  // Loaded at run time so the library build keeps no Node types.
  const fs = (await import('node:' + 'fs/promises')) as { readFile(path: string, enc: 'utf8'): Promise<string> };
  const map = JSON.parse(await fs.readFile(mapPath, 'utf8')) as AffectedMap;
  let result;
  if (args.includes('--all')) result = allModules(map);
  else {
    let input = '';
    const decoder = new TextDecoder();
    for await (const chunk of process.stdin) input += typeof chunk === 'string' ? chunk : decoder.decode(chunk);
    result = affectedModules(map, input.split('\n'));
  }
  for (const [name, on] of Object.entries(result.modules)) process.stdout.write(`${name}=${on}\n`);
  const on = Object.keys(result.modules).filter((n) => result.modules[n]);
  process.stderr.write(
    result.unmatched.length
      ? `Not in the map, so everything runs: ${result.unmatched.join(', ')}\n`
      : `Runs: ${on.length ? on.join(', ') : 'nothing'}\n`,
  );
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  },
);
