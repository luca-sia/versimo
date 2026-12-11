export interface NodeProcess {
  argv: string[];
  env: Record<string, string | undefined>;
  exitCode?: number;
  stdin: AsyncIterable<string | Uint8Array>;
  stdout: { write(s: string): void };
  stderr: { write(s: string): void };
}

export const proc = (globalThis as unknown as { process: NodeProcess }).process;

export async function readFile(path: string | URL): Promise<string> {
  const fs = (await import('node:' + 'fs/promises')) as { readFile(path: string | URL, enc: 'utf8'): Promise<string> };
  return fs.readFile(path, 'utf8');
}

export async function readBytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const fs = (await import('node:' + 'fs/promises')) as { readFile(path: string): Promise<Uint8Array> };
  return new Uint8Array(await fs.readFile(path));
}

export async function* lines(input: AsyncIterable<string | Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of input) {
    rest += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = rest.indexOf('\n')) >= 0) {
      yield rest.slice(0, at);
      rest = rest.slice(at + 1);
    }
  }
  if (rest) yield rest;
}
