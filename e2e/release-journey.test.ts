import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEPLOY_KEY, READ_KEY, serve, updatesApp } from '../api/test/updates-helpers.js'
import type { ChangeField } from '../src/change.js'
import type { DeployHistoryEntry } from '../src/deploy.js'
import { createClient, type ModuleRecord } from '../src/index.js'

const root = fileURLToPath(new URL('..', import.meta.url))

interface RecordedCall {
  path: string
  authorization: string | null
  actor: string | null
  body: Record<string, unknown>
}

/** The real versimo.dev API on a memory store, served over HTTP, keeping each request it was sent. */
async function startVersimo(required: ChangeField[], calls: RecordedCall[]) {
  const { app } = await updatesApp({ changeSettings: async () => ({ required }) })
  return serve(async (request) => {
    const text = await request.clone().text()
    calls.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      actor: request.headers.get('x-versimo-actor'),
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    })
    return app(request)
  })
}

function runCli(args: string[], base: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', ...args],
      { cwd: root, env: { ...process.env, VERSIMO_BASE: base, VERSIMO_DEPLOY_KEY: DEPLOY_KEY }, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ code, stdout, stderr })
      },
    )
  })
}

test('release journey: CLI create, draft, rollout, promote and rollback reach the API, resolve for users and keep history', async () => {
  const required: ChangeField[] = []
  const calls: RecordedCall[] = []
  const { server, base } = await startVersimo(required, calls)
  try {
    const created = await runCli(['create', 'billing', '1.0.0'], base)
    assert.equal(created.code, 0, created.stderr)
    assert.equal((JSON.parse(created.stdout) as ModuleRecord).current, '1.0.0')

    const drafted = await runCli(['draft', 'billing', '1.1.0', '--reason', 'First canary'], base)
    assert.equal(drafted.code, 0, drafted.stderr)
    assert.equal((JSON.parse(drafted.stdout) as ModuleRecord).next, '1.1.0')

    const rolled = await runCli(['rollout', 'billing', '25', '--reason', 'Five percent first'], base)
    assert.equal(rolled.code, 0, rolled.stderr)
    assert.equal((JSON.parse(rolled.stdout) as ModuleRecord).rollout, 25)

    const client = createClient({ source: `${base}/api/records/${READ_KEY}`, ttlMs: 0 })
    const seen = new Set<string>()
    for (let i = 0; i < 400 && seen.size < 2; i++) seen.add(await client.version('billing', { userId: `user-${i}` }))
    assert.deepEqual([...seen].sort(), ['1.0.0', '1.1.0'], 'a 25 percent rollout serves both versions')
    assert.equal(
      await client.version('billing', { userId: 'user-7' }),
      await client.version('billing', { userId: 'user-7' }),
      'a user stays on the same version',
    )

    required.push('ticket')
    const refused = await runCli(['promote', 'billing'], base)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /This project needs ticket on every change/)
    assert.equal((await client.record('billing')).next, '1.1.0', 'a refused change writes nothing')

    const promoted = await runCli(['promote', 'billing', '--ticket', 'LV-3365', '--reason', 'Canary healthy'], base)
    assert.equal(promoted.code, 0, promoted.stderr)
    const afterPromote = JSON.parse(promoted.stdout) as ModuleRecord
    assert.equal(afterPromote.last, '1.0.0')
    assert.equal(afterPromote.current, '1.1.0')
    assert.equal(afterPromote.next, null)
    assert.equal(afterPromote.rollout, 0)
    const promoteCall = calls.filter((call) => call.path.endsWith('/promote')).at(-1)
    assert.equal(promoteCall?.body.ticket, 'LV-3365')

    for (let i = 0; i < 20; i++) assert.equal(await client.version('billing', { userId: `user-${i}` }), '1.1.0')

    const rolledBack = await runCli(['rollback', 'billing', '--ticket', 'LV-3365', '--reason', 'Errors up'], base)
    assert.equal(rolledBack.code, 0, rolledBack.stderr)
    const afterRollback = JSON.parse(rolledBack.stdout) as ModuleRecord
    assert.equal(afterRollback.current, '1.0.0')
    assert.equal(afterRollback.last, null)
    assert.equal(await client.version('billing', { userId: 'user-1' }), '1.0.0')

    const history = await runCli(['history', '--limit', '10'], base)
    assert.equal(history.code, 0, history.stderr)
    const entries = JSON.parse(history.stdout) as DeployHistoryEntry[]
    assert.deepEqual(
      entries.map((entry) => entry.action),
      ['rollback', 'promote', 'rollout', 'draft', 'create'],
    )
    assert.ok(entries.every((entry) => entry.by === 'Deploy key' && entry.actor === 'cli' && entry.module === 'billing'))

    const deployCalls = calls.filter((call) => call.path.startsWith('/api/deploy/'))
    assert.ok(deployCalls.length > 0)
    assert.ok(deployCalls.every((call) => call.authorization === `Bearer ${DEPLOY_KEY}`))
    assert.ok(deployCalls.every((call) => call.actor === 'cli'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('CI runs the end-to-end journey when the library or the API changes, and nightly', () => {
  const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
  const job = workflow.match(/^ {2}e2e:\n([\s\S]*?)(?=^ {2}[a-z]+:\n)/m)?.[1] ?? ''
  assert.match(job, /if: needs\.changes\.outputs\.e2e == 'true'/)
  assert.match(job, /node --import tsx --test e2e\/\*\.test\.ts/)
  assert.match(job, /npm ci --prefix api/)
  assert.match(job, /tsc -p e2e\/tsconfig\.json/)
  assert.match(workflow, /e2e: \$\{\{ steps\.affected\.outputs\.e2e \}\}/)
  assert.match(workflow, /^ {2}schedule:/m)
  const map = JSON.parse(readFileSync(join(root, 'versimo.ci.json'), 'utf8'))
  assert.deepEqual(map.modules.e2e.uses, ['api', 'ts'])
})
