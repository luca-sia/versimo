import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createClient,
  draftNext,
  promote as promoteRecord,
  rollback as rollbackRecord,
  setRollout,
  type ModuleRecord,
} from '../src/index.js'

const root = fileURLToPath(new URL('..', import.meta.url))

interface RecordedCall {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: Record<string, unknown>
}

interface World {
  modules: Record<string, ModuleRecord>
  required: string[]
  history: Array<Record<string, unknown>>
  calls: RecordedCall[]
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {})
      } catch (error) {
        reject(error as Error)
      }
    })
    req.on('error', reject)
  })
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function changeOptions(world: World, req: IncomingMessage, body: Record<string, unknown>) {
  const actor = req.headers['x-versimo-actor']
  return {
    by: typeof actor === 'string' ? actor : 'deploy',
    reason: typeof body.reason === 'string' ? body.reason : undefined,
  }
}

function startVersimo(world: World): Promise<{ server: ReturnType<typeof createServer>; base: string }> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const body = req.method === 'POST' ? await readBody(req) : {}
      world.calls.push({ method: req.method ?? '', path, headers: req.headers, body })
      try {
        if (req.method === 'GET' && path === '/api/deploy/settings') {
          return send(res, 200, { changeRequest: { required: world.required } })
        }
        if (req.method === 'GET' && path === '/api/deploy/modules') {
          return send(res, 200, { modules: Object.values(world.modules) })
        }
        if (req.method === 'GET' && path === '/api/deploy/history') {
          const limit = Number(url.searchParams.get('limit') ?? 50)
          return send(res, 200, { history: [...world.history].reverse().slice(0, limit) })
        }
        const runtime = /^\/api\/records\/vrk_test\/([a-z0-9-]+)\.json$/.exec(path)
        if (req.method === 'GET' && runtime) {
          const record = world.modules[runtime[1]]
          return record ? send(res, 200, record) : send(res, 404, { error: 'no record' })
        }
        if (req.method === 'POST' && path === '/api/deploy/modules') {
          const name = String(body.module ?? '')
          const record: ModuleRecord = {
            module: name,
            last: typeof body.last === 'string' ? body.last : null,
            current: String(body.current ?? ''),
            next: null,
            rollout: 0,
            healthy: true,
            updatedAt: new Date().toISOString(),
          }
          world.modules[name] = record
          return send(res, 200, { module: record })
        }
        const action = /^\/api\/deploy\/modules\/([^/]+)\/(draft|rollout|promote|rollback)$/.exec(path)
        if (req.method === 'POST' && action) {
          const name = decodeURIComponent(action[1])
          const record = world.modules[name]
          if (!record) return send(res, 404, { error: `no module ${name}` })
          const opts = changeOptions(world, req, body)
          let next: ModuleRecord
          if (action[2] === 'draft') next = draftNext(record, String(body.version ?? ''), { ...opts, patch: body.patch === true })
          else if (action[2] === 'rollout') next = setRollout(record, Number(body.rollout), opts)
          else if (action[2] === 'promote') next = promoteRecord(record, opts)
          else next = rollbackRecord(record, opts)
          world.modules[name] = next
          const entry = next.history?.at(-1)
          if (entry) world.history.push({ ...entry, module: name })
          return send(res, 200, { module: next })
        }
        return send(res, 404, { error: `no route ${req.method} ${path}` })
      } catch (error) {
        return send(res, 400, { error: (error as Error).message })
      }
    })()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({ server, base: `http://127.0.0.1:${port}` })
    })
  })
}

function runCli(args: string[], base: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', ...args],
      { cwd: root, env: { ...process.env, VERSIMO_BASE: base, VERSIMO_DEPLOY_KEY: 'vdk_test' }, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
        resolve({ code, stdout, stderr })
      },
    )
  })
}

test('release journey: CLI create, draft, rollout, promote and rollback reach the API, resolve for users and keep history', async () => {
  const world: World = { modules: {}, required: [], history: [], calls: [] }
  const { server, base } = await startVersimo(world)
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

    const client = createClient({ source: `${base}/api/records/vrk_test`, ttlMs: 0 })
    const seen = new Set<string>()
    for (let i = 0; i < 400 && seen.size < 2; i++) seen.add(await client.version('billing', { userId: `user-${i}` }))
    assert.deepEqual([...seen].sort(), ['1.0.0', '1.1.0'], 'a 25 percent rollout serves both versions')
    assert.equal(
      await client.version('billing', { userId: 'user-7' }),
      await client.version('billing', { userId: 'user-7' }),
      'a user stays on the same version',
    )

    world.required = ['ticket']
    const refused = await runCli(['promote', 'billing'], base)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /This project needs ticket on every change/)
    assert.equal(world.modules.billing?.next, '1.1.0', 'a refused change writes nothing')

    const promoted = await runCli(['promote', 'billing', '--ticket', 'LV-3365', '--reason', 'Canary healthy'], base)
    assert.equal(promoted.code, 0, promoted.stderr)
    const afterPromote = JSON.parse(promoted.stdout) as ModuleRecord
    assert.equal(afterPromote.last, '1.0.0')
    assert.equal(afterPromote.current, '1.1.0')
    assert.equal(afterPromote.next, null)
    assert.equal(afterPromote.rollout, 0)
    const promoteCall = world.calls.filter((call) => call.path.endsWith('/promote')).at(-1)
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
    const entries = JSON.parse(history.stdout) as Array<{ action: string; by?: string; module?: string }>
    assert.deepEqual(
      entries.map((entry) => entry.action),
      ['rollback', 'promote', 'rollout', 'draft'],
    )
    assert.ok(entries.every((entry) => entry.by === 'cli' && entry.module === 'billing'))

    const deployCalls = world.calls.filter((call) => call.path.startsWith('/api/deploy/'))
    assert.ok(deployCalls.length > 0)
    assert.ok(deployCalls.every((call) => call.headers.authorization === 'Bearer vdk_test'))
    assert.ok(deployCalls.every((call) => call.headers['x-versimo-actor'] === 'cli'))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('the e2e workflow runs the end-to-end journey on every pull request and push to main', () => {
  const workflow = readFileSync(join(root, '.github/workflows/e2e.yml'), 'utf8')
  assert.match(workflow, /on:\n\s+pull_request:/)
  assert.match(workflow, /push:\n\s+branches: \[main\]/)
  assert.match(workflow, /node --import tsx --test e2e\/\*\.test\.ts/)
})
