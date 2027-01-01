import { HttpError, json } from './http.js';
import { projectPrefix, readCapped, type UpdatesBucket } from './updates.js';

/** One page of the customer's site and the modules on it, from the top down. */
export interface SitePage {
  /** Its address on the site, such as /shop/item. */
  path: string;
  name: string;
  modules: string[];
}

export const MAX_PAGES = 300;
const MAX_MODULES = 100;
const MAX_PATH = 200;
const MAX_NAME = 80;
const MAX_MAP_BYTES = 512 * 1024;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// eslint-disable-next-line no-control-regex
const PLAIN = /^[^\u0000-\u001f\u007f]+$/;

const mapKey = (projectId: string) => `${projectPrefix(projectId)}pages.json`;

const bad = (message: string) => new HttpError(400, message);

/** The pages of a map file, checked. Anything else in the file is left out. */
export function readPages(input: unknown): SitePage[] {
  const list = (input as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(list)) throw bad('pages must be a list');
  if (list.length > MAX_PAGES) throw bad(`A map has at most ${MAX_PAGES} pages`);
  const seen = new Set<string>();
  return list.map((page: unknown, i) => {
    const { path, name, modules } = (page ?? {}) as Partial<Record<keyof SitePage, unknown>>;
    const at = `pages[${i}]`;
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH || !PLAIN.test(path)) {
      throw bad(`${at}.path must start with / and have at most ${MAX_PATH} characters`);
    }
    if (path !== '/' && path.endsWith('/')) throw bad(`${at}.path must not end with /`);
    if (seen.has(path)) throw bad(`${at}.path ${path} is in the map twice`);
    seen.add(path);
    if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME || !PLAIN.test(name)) {
      throw bad(`${at}.name must have 1 to ${MAX_NAME} characters`);
    }
    if (!Array.isArray(modules) || modules.length > MAX_MODULES || !modules.every((m) => typeof m === 'string' && SLUG.test(m))) {
      throw bad(`${at}.modules must be a list of at most ${MAX_MODULES} module names`);
    }
    return { path, name: name.trim(), modules: [...new Set(modules as string[])] };
  });
}

export function createSiteMap(deps: { bucket?: UpdatesBucket }) {
  function bucket(): UpdatesBucket {
    if (!deps.bucket) throw new HttpError(503, 'The map of pages is not set up');
    return deps.bucket;
  }

  /** Replaces the project's map. `unknown` names the modules on it that the project does not have. */
  async function put(
    projectId: string,
    listModules: () => Promise<{ module: string }[]>,
    request: Request,
    check: (input: object) => Promise<void>,
  ) {
    const b = bucket();
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder().decode(await readCapped(request, MAX_MAP_BYTES, 'A map')));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw bad('The map must be valid JSON');
    }
    const pages = readPages(input);
    await check(input as object);
    await b.put(mapKey(projectId), JSON.stringify({ pages }), { httpMetadata: { contentType: 'application/json' } });
    const known = new Set((await listModules()).map((m) => m.module));
    const unknown = [...new Set(pages.flatMap((p) => p.modules))].filter((m) => !known.has(m));
    return json({ pages: pages.length, unknown });
  }

  /** The map as last sent, or no pages while there is none. */
  async function get(projectId: string): Promise<Response> {
    const found = await bucket().get(mapKey(projectId));
    return json(found ? JSON.parse(await found.text()) : { pages: [] });
  }

  return { put, get };
}
