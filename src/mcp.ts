#!/usr/bin/env node
import { createDeployClient } from './deploy.js';
import { createMcpServer, rpcError } from './mcp-server.js';
import { lines, proc, readBytes, readFile } from './node-io.js';

const bytes = crypto.getRandomValues(new Uint8Array(3));
const server = createMcpServer({
  version: (JSON.parse(await readFile(new URL('../package.json', import.meta.url))) as { version: string }).version,
  sessionId: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''),
  connect: (client) => ({
    client: () => {
      const key = proc.env.VERSIMO_DEPLOY_KEY;
      if (!key) throw new Error('Set VERSIMO_DEPLOY_KEY to the project deploy key.');
      return createDeployClient({ key, base: proc.env.VERSIMO_BASE, actor: { kind: 'mcp', client } });
    },
    readFile,
    readBytes,
  }),
});

async function serve(): Promise<void> {
  for await (const line of lines(proc.stdin)) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      proc.stdout.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
      continue;
    }
    const answer = await server.handle(message);
    if (answer) proc.stdout.write(`${JSON.stringify(answer)}\n`);
  }
}

serve().catch((error: Error) => {
  proc.stderr.write(`${error.message}\n`);
  proc.exitCode = 1;
});
