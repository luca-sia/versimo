#!/usr/bin/env node
import type { AffectedResult } from './affected.js';
import { COMMANDS, findCommand, parseArgs, runCommand, usageLine } from './commands.js';
import { createDeployClient } from './deploy.js';
import { lines, proc, readBytes, readFile } from './node-io.js';
import { validateRuntimeFile } from './runtime-file.js';
import { httpRuntimeSource, runtimeUrl } from './runtime.js';

const NO_KEY = 'Set VERSIMO_DEPLOY_KEY to the project deploy key.';

const USAGE = `Usage: versimo <command> [args]

${COMMANDS.map((c) => `  ${usageLine(c)}`).join('\n')}
  defaults [file]

Changes also take --reason, --ticket and --environment. The API says which ones the project requires.
The module commands need VERSIMO_DEPLOY_KEY. VERSIMO_BASE defaults to https://versimo.dev.
affected reads changed files from stdin, one per line, and prints <module>=true|false
for each module in the map (default versimo.ci.json). --all turns every module on.
scan-pages reads the files of the repo from stdin, one per line, and prints the map of pages:
git ls-files | versimo scan-pages > versimo.pages.json
defaults needs VERSIMO_READ_KEY and writes the runtime file to bundle with your app
(default versimo.defaults.json).
`;

async function main(args: string[]): Promise<number> {
  const [name, ...rest] = args;
  if (!name || name === 'help' || name === '--help') {
    proc.stdout.write(USAGE);
    return name ? 0 : 2;
  }
  if (name === 'defaults') return defaults(rest[0] ?? 'versimo.defaults.json');
  const command = findCommand(name);
  if (!command) {
    proc.stderr.write(USAGE);
    return 2;
  }
  const input = parseArgs(command, rest);
  if ((name === 'affected' && input.all !== true) || name === 'scan-pages') {
    const files: string[] = [];
    for await (const line of lines(proc.stdin)) files.push(line);
    input.files = files;
  }
  const result = await runCommand(
    {
      client: () => {
        const key = proc.env.VERSIMO_DEPLOY_KEY;
        if (!key) throw new Error(NO_KEY);
        return createDeployClient({ key, base: proc.env.VERSIMO_BASE, actor: { kind: 'cli' } });
      },
      readFile,
      readBytes,
    },
    name,
    input,
  );
  if (name === 'affected') printAffected(result as AffectedResult);
  else proc.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

async function defaults(path: string): Promise<number> {
  const readKey = proc.env.VERSIMO_READ_KEY;
  if (!readKey) {
    proc.stderr.write('Set VERSIMO_READ_KEY to the project read key.\n');
    return 2;
  }
  const result = await httpRuntimeSource(runtimeUrl(readKey, proc.env.VERSIMO_BASE))(null);
  if (result.status !== 'changed') throw new Error('No runtime file returned.');
  const check = validateRuntimeFile(result.file);
  if (!check.ok) throw new Error(`Runtime file is not valid: ${check.errors.join(', ')}`);
  const fs = (await import('node:' + 'fs/promises')) as { writeFile(path: string, data: string): Promise<void> };
  await fs.writeFile(path, `${JSON.stringify(result.file, null, 2)}\n`);
  proc.stderr.write(`Wrote ${path}\n`);
  return 0;
}

function printAffected(result: AffectedResult): void {
  for (const [name, on] of Object.entries(result.modules)) proc.stdout.write(`${name}=${on}\n`);
  const on = Object.keys(result.modules).filter((n) => result.modules[n]);
  proc.stderr.write(
    result.unmatched.length
      ? `Not in the map, so everything runs: ${result.unmatched.join(', ')}\n`
      : `Runs: ${on.length ? on.join(', ') : 'nothing'}\n`,
  );
}

main(proc.argv.slice(2)).then(
  (code) => (proc.exitCode = code),
  (error: Error) => {
    proc.stderr.write(`${error.message}\n`);
    proc.exitCode = error.message === NO_KEY ? 2 : 1;
  },
);
