import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRuntimeFile } from '../src/index.js';
import { makeRecord } from './helpers.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function run(env: Record<string, string>, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, ['--import', 'tsx', cli, ...args], { env: { ...process.env, ...env } }, (error, _out, stderr) =>
      done({ code: error ? Number(error.code ?? 1) : 0, stderr }),
    );
  });
}

test('versimo defaults writes the runtime file for the read key', async () => {
  const file = buildRuntimeFile('shop', [makeRecord({ updatedAt: new Date().toISOString() })]);
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json', etag: '"x"' });
    res.end(JSON.stringify(file));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const dir = mkdtempSync(join(tmpdir(), 'versimo-cli-'));
  try {
    const out = join(dir, 'defaults.json');
    const ok = await run({ VERSIMO_READ_KEY: 'rk_test', VERSIMO_BASE: `http://127.0.0.1:${port}` }, ['defaults', out]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), file);
    assert.deepEqual(paths, ['/api/runtime/rk_test.json']);
    const missing = await run({ VERSIMO_READ_KEY: '' }, ['defaults', out]);
    assert.equal(missing.code, 2);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
