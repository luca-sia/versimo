import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, findCommand, inputSchema, parseArgs, runCommand, usageLine, type CommandContext } from '../src/commands.js';
import type { ChangeSettings } from '../src/change.js';
import type { DeployClient } from '../src/deploy.js';
import { VersimoError } from '../src/types.js';

function fakeContext(required: ChangeSettings['required'] = [], files: Record<string, string> = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return { name };
    };
  const client = {
    list: record('list'),
    create: record('create'),
    draft: record('draft'),
    rollout: record('rollout'),
    promote: record('promote'),
    rollback: record('rollback'),
    history: record('history'),
    settings: async () => {
      calls.push(['settings']);
      return { required };
    },
  } as unknown as DeployClient;
  const context: CommandContext = {
    client: () => client,
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`No file ${path}`);
      return text;
    },
  };
  return { calls, context };
}

test('runs each module command on the deploy client with its arguments', async () => {
  const { calls, context } = fakeContext();
  await runCommand(context, 'list');
  await runCommand(context, 'create', { module: 'app', current: '1.0.0', last: '0.9.0' });
  await runCommand(context, 'draft', { module: 'app', version: '1.1.0', patch: true, ticket: 'LV-1' });
  await runCommand(context, 'rollout', { module: 'app', share: 25 });
  await runCommand(context, 'promote', { module: 'app' });
  await runCommand(context, 'rollback', { module: 'app', reason: 'Errors up' });
  await runCommand(context, 'history', { limit: 5 });
  assert.deepEqual(
    calls.filter((c) => c[0] !== 'settings'),
    [
      ['list'],
      ['create', 'app', '1.0.0', '0.9.0', {}],
      ['draft', 'app', '1.1.0', { patch: true, ticket: 'LV-1' }],
      ['rollout', 'app', 25, {}],
      ['promote', 'app', {}],
      ['rollback', 'app', { reason: 'Errors up' }],
      ['history', 5],
    ],
  );
  assert.equal(calls.filter((c) => c[0] === 'settings').length, 5);
});

test('refuses a change that misses a field the project needs, before any write', async () => {
  const { calls, context } = fakeContext(['reason', 'ticket']);
  await assert.rejects(runCommand(context, 'rollout', { module: 'app', share: 10, reason: 'Canary' }), {
    message: 'This project needs ticket on every change. Add it and try again.',
  });
  await assert.rejects(runCommand(context, 'promote', { module: 'app', reason: '  ' }), {
    message: 'This project needs reason, ticket on every change. Add them and try again.',
  });
  assert.deepEqual(calls, [['settings'], ['settings']]);
  await runCommand(context, 'promote', { module: 'app', reason: 'Healthy', ticket: 'LV-2' });
  assert.deepEqual(calls.at(-1), ['promote', 'app', { reason: 'Healthy', ticket: 'LV-2' }]);
  await runCommand(context, 'list');
  assert.deepEqual(calls.at(-1), ['list']);
});

test('refuses an unknown command, an unknown field, a missing field and a wrong type', async () => {
  const { calls, context } = fakeContext();
  await assert.rejects(runCommand(context, 'deploy'), { message: 'Unknown command deploy' });
  await assert.rejects(runCommand(context, 'promote', { module: 'app', force: true }), { message: 'promote does not take force' });
  await assert.rejects(runCommand(context, 'rollout', { module: 'app' }), { message: 'rollout needs share' });
  await assert.rejects(runCommand(context, 'rollout', { module: 'app', share: '10' }), { message: 'share must be a number' });
  await assert.rejects(runCommand(context, 'affected', { files: [1] }), { message: 'files must be a list of text' });
  assert.deepEqual(calls, []);
});

test('says which modules changed files touch from the map', async () => {
  const map = JSON.stringify({ modules: { api: { paths: ['api/'] }, web: { paths: ['web/'] } } });
  const { context } = fakeContext([], { 'versimo.ci.json': map, 'other.json': map });
  assert.deepEqual(await runCommand(context, 'affected', { files: ['api/src/app.ts'] }), {
    modules: { api: true, web: false },
    all: false,
    unmatched: [],
  });
  assert.deepEqual(await runCommand(context, 'affected', { map: 'other.json', all: true }), {
    modules: { api: true, web: true },
    all: true,
    unmatched: [],
  });
});

test('reads positional arguments and flags for a command', () => {
  const draft = findCommand('draft')!;
  assert.deepEqual(parseArgs(draft, ['app', '1.1.0', '--patch', '--reason', 'Fix login', '--ticket=LV-7']), {
    module: 'app',
    version: '1.1.0',
    patch: true,
    reason: 'Fix login',
    ticket: 'LV-7',
  });
  assert.deepEqual(parseArgs(findCommand('rollout')!, ['app', '25']), { module: 'app', share: 25 });
  assert.deepEqual(parseArgs(findCommand('history')!, ['--limit', '3']), { limit: 3 });
  assert.throws(() => parseArgs(findCommand('rollout')!, ['app', 'half']), { message: 'share must be a number' });
  assert.throws(() => parseArgs(findCommand('promote')!, ['app', 'extra']), { message: 'promote takes no more arguments: extra' });
  assert.throws(() => parseArgs(findCommand('promote')!, ['app', '--force']), { message: 'promote does not take --force' });
  assert.throws(() => parseArgs(findCommand('promote')!, ['app', '--reason']), { message: '--reason needs a value' });
  assert.throws(() => parseArgs(findCommand('affected')!, ['--files', 'a']), { message: 'affected does not take --files' });
  assert.deepEqual(parseArgs(draft, ['app', '1.1.0', '--patch=false']), { module: 'app', version: '1.1.0', patch: false });
  assert.deepEqual(parseArgs(draft, ['app', '1.1.0', '--patch=true']), { module: 'app', version: '1.1.0', patch: true });
  assert.throws(() => parseArgs(draft, ['app', '1.1.0', '--patch=no']), { message: '--patch takes true or false' });
});

test('describes every command the same way for the CLI and the MCP', () => {
  assert.deepEqual(
    COMMANDS.map((c) => usageLine(c)),
    [
      'list',
      'create <module> <current> [last]',
      'draft <module> <version> [--patch]',
      'rollout <module> <share>',
      'promote <module>',
      'rollback <module>',
      'publish-bundle <module> <version> --platform <platform> --runtime-version <runtime-version> [--dir <dir>]',
      'history [--limit n]',
      'affected [map] [--all]',
      'scan-pages [map]',
      'send-pages [file]',
      'release-plan [plan] [--by <by>]',
    ],
  );
  assert.deepEqual(inputSchema(findCommand('rollout')!), {
    type: 'object',
    properties: {
      module: { type: 'string', description: 'The module name.' },
      share: { type: 'number', description: 'The share of users, 0 to 100.' },
      reason: { type: 'string', description: 'Why this change is made.' },
      ticket: { type: 'string', description: 'The ticket id for this change.' },
      environment: { type: 'string', description: 'The environment this change is for.' },
    },
    required: ['module', 'share'],
    additionalProperties: false,
  });
  assert.deepEqual(Object.keys((inputSchema(findCommand('list')!) as { properties: object }).properties), []);
});

test('refuses a release file that is not a JSON object with a Versimo error', async () => {
  for (const body of ['', '  ', '{', 'null', '[]', '"text"']) {
    const { context } = fakeContext([], { 'versimo.release.json': body });
    await assert.rejects(
      runCommand(context, 'release-plan', {}),
      (e: unknown) => e instanceof VersimoError && e.code === 'INVALID_INPUT' && /release/.test(e.message),
      body,
    );
  }
});

test('dry runs a native release from a file, with the records in it or from the API', async () => {
  const rec = { module: 'app', last: '1.0.0', current: '1.1.0', next: null, rollout: 0, healthy: true, updatedAt: '2026-03-12T09:30:00Z' };
  const release = { release: '4.2.0', platform: 'ios', modules: [{ module: 'app', version: '1.2.0' }] };
  const { calls, context } = fakeContext([], {
    'versimo.release.json': JSON.stringify({ ...release, records: [rec] }),
    'api.json': JSON.stringify(release),
  });
  const own = (await runCommand(context, 'release-plan', {})) as { modules: { keepLast: string }[]; overTheAir: boolean };
  assert.equal(own.overTheAir, false);
  assert.equal(own.modules[0]!.keepLast, '1.1.0');
  assert.deepEqual(calls, []);
  const fromApi = fakeContext([], { 'api.json': JSON.stringify(release) });
  const list = fromApi.context.client() as unknown as { list: () => Promise<unknown> };
  list.list = async () => [rec];
  const viaApi = (await runCommand(fromApi.context, 'release-plan', { plan: 'api.json' })) as { modules: { to: string }[] };
  assert.equal(viaApi.modules[0]!.to, '1.2.0');
});

test('parseArgs and runCommand refuse empty, non-finite and bare-flag arguments while allowing 0', async () => {
  const rollout = findCommand('rollout')!;
  for (const args of [['app', ''], ['app', 'Infinity'], ['app', 'NaN']]) {
    assert.throws(
      () => parseArgs(rollout, args),
      (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && /share must be a number/.test(err.message),
      JSON.stringify(args),
    );
  }
  assert.throws(
    () => parseArgs(findCommand('history')!, ['--limit=']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && /limit must be a number/.test(err.message),
  );
  assert.throws(
    () => parseArgs(findCommand('promote')!, ['app', '--']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && /does not take --/.test(err.message),
  );
  assert.deepEqual(parseArgs(findCommand('promote')!, ['app', '--reason=a=b']), { module: 'app', reason: 'a=b' });

  const { calls, context } = fakeContext();
  await assert.rejects(runCommand(context, 'rollout', { module: 'app', share: Number.NaN }), { message: 'share must be a number' });
  await assert.rejects(runCommand(context, 'rollout', { module: 'app', share: Number.POSITIVE_INFINITY }), { message: 'share must be a number' });
  await assert.rejects(runCommand(context, 'rollout', { module: '', share: 0 }), { message: 'rollout needs module' });
  await assert.rejects(runCommand(context, 'affected', { files: 'api/a.ts' }), { message: 'files must be a list of text' });
  assert.deepEqual(calls, []);
  await runCommand(context, 'rollout', { module: 'app', share: 0 });
  assert.deepEqual(calls.at(-1), ['rollout', 'app', 0, {}]);
});

test('parseArgs refuses an extra positional after a flag instead of overwriting it', () => {
  assert.throws(
    () => parseArgs(findCommand('promote')!, ['--module', 'app', 'extra']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === 'promote takes no more arguments: extra',
  );
  assert.throws(
    () => parseArgs(findCommand('rollout')!, ['app', '--share', '25', '50']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === 'rollout takes no more arguments: 50',
  );
  assert.throws(
    () => parseArgs(findCommand('rollout')!, ['--share', '25', 'app', '50']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === 'rollout takes no more arguments: 50',
  );
  assert.deepEqual(parseArgs(findCommand('rollout')!, ['--share', '25', 'app']), { module: 'app', share: 25 });
  assert.deepEqual(parseArgs(findCommand('rollout')!, ['--module', 'app', '25']), { module: 'app', share: 25 });
});

test('parseArgs refuses a flag that replaces a positional or another flag', () => {
  assert.throws(
    () => parseArgs(findCommand('rollout')!, ['app', '25', '--share', '50']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === '--share is given more than once',
  );
  assert.throws(
    () => parseArgs(findCommand('rollout')!, ['app', '25', '--module', 'web']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === '--module is given more than once',
  );
  assert.throws(
    () => parseArgs(findCommand('history')!, ['--limit', '3', '--limit', '5']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === '--limit is given more than once',
  );
  assert.throws(
    () => parseArgs(findCommand('promote')!, ['app', '--reason', 'A', '--reason', 'B']),
    (err: unknown) => err instanceof VersimoError && err.code === 'INVALID_INPUT' && err.message === '--reason is given more than once',
  );
  assert.deepEqual(parseArgs(findCommand('rollout')!, ['app', '25', '--reason', 'Canary']), { module: 'app', share: 25, reason: 'Canary' });
  assert.deepEqual(parseArgs(findCommand('promote')!, ['--module', 'app', '--reason', 'Healthy']), { module: 'app', reason: 'Healthy' });
});
