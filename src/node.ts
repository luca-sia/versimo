import { createRuntime as createBaseRuntime, runtimeStorageName, type RuntimeOptions, type RuntimeStorage, type VersimoRuntime } from './runtime.js';

export * from './index.js';

interface Fs {
  readFile(path: string, enc: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, opts: { encoding: 'utf8'; mode: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, opts: { recursive: true; mode: number }): Promise<unknown>;
}

interface Os {
  homedir(): string;
}

const load = <T>(name: string): Promise<T> => import('node:' + name) as Promise<T>;

export async function cacheFolder(): Promise<string> {
  const xdg = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.XDG_CACHE_HOME;
  return `${xdg || `${(await load<Os>('os')).homedir()}/.cache`}/versimo`;
}

export function fileStorage(path?: string, name = 'default'): RuntimeStorage {
  const target = async () => path ?? `${await cacheFolder()}/rtc-${name}.json`;
  return {
    async read() {
      const fs = await load<Fs>('fs/promises');
      try {
        return await fs.readFile(await target(), 'utf8');
      } catch {
        return null;
      }
    },
    async write(value) {
      const fs = await load<Fs>('fs/promises');
      const file = await target();
      const dir = file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')));
      if (dir) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, value, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, file);
    },
  };
}

export function createRuntime(options: RuntimeOptions): VersimoRuntime {
  const storage = options.storage === undefined ? fileStorage(undefined, runtimeStorageName(options)) : options.storage;
  return createBaseRuntime({ ...options, storage });
}
