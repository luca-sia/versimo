import { createRuntime as createBaseRuntime, type RuntimeOptions, type RuntimeStorage, type VersimoRuntime } from './runtime.js';

export * from './index.js';

interface Fs {
  readFile(path: string, enc: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, enc: 'utf8'): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, opts: { recursive: true }): Promise<unknown>;
}

interface Os {
  tmpdir(): string;
}

const load = <T>(name: string): Promise<T> => import('node:' + name) as Promise<T>;

export function fileStorage(path?: string, name = 'default'): RuntimeStorage {
  const target = async () => path ?? `${(await load<Os>('os')).tmpdir()}/rtc-${name}.json`;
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
      if (dir) await fs.mkdir(dir, { recursive: true });
      const tmp = `${file}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, value, 'utf8');
      await fs.rename(tmp, file);
    },
  };
}

export function createRuntime(options: RuntimeOptions): VersimoRuntime {
  const storage = options.storage === undefined ? fileStorage(undefined, options.name) : options.storage;
  return createBaseRuntime({ ...options, storage });
}
