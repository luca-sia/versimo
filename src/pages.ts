/**
 * The map of a site's pages: which modules are on which page. The visual canvas on versimo.dev draws it.
 *
 * A scan fills it from the file names a framework turns into addresses, and from what each page
 * imports. The module map that `affected` uses says which module a file belongs to.
 */
import { matchesPattern, validateAffectedMap, type AffectedMap } from './affected.js';

export interface SitePage {
  /** Its address on the site, such as /shop/item. */
  path: string;
  name: string;
  /** The modules on it, from the top down. */
  modules: string[];
}

const CODE = '(?:tsx|jsx|ts|js|mdx|vue|svelte|astro)';
/** File names that are pages, with the part that holds the address. */
const ROUTES = [
  new RegExp(`(?:^|/)app/(?:(.*)/)?page\\.${CODE}$`),
  new RegExp(`(?:^|/)routes/(?:(.*)/)?\\+page\\.svelte$`),
  new RegExp(`(?:^|/)pages/(.*)\\.${CODE}$`),
  /^(?:public\/|src\/|site\/)?(.*)\.html$/,
];
const NOT_PAGES = /(?:^|\/)\.|(?:^|\/)(?:node_modules|dist|build|coverage|test|tests|__tests__)\/|\.(?:test|spec|stories|d)\.[a-z]+$|(?:^|\/)pages\/(?:api\/|_)/;

/** The address a file is served at, or null when it is not a page. */
export function routeOf(file: string): string | null {
  if (NOT_PAGES.test(file)) return null;
  for (const route of ROUTES) {
    const found = route.exec(file);
    if (!found) continue;
    const parts = (found[1] ?? '').split('/').filter((part) => part && !/^\(.*\)$/.test(part) && !part.startsWith('@'));
    if (parts.at(-1) === 'index') parts.pop();
    return `/${parts.join('/')}`;
  }
  return null;
}

function nameOf(path: string): string {
  if (path === '/') return 'Home';
  const last = path.slice(path.lastIndexOf('/') + 1).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return last ? last[0]!.toUpperCase() + last.slice(1) : path;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|<script[^>]*\ssrc=)["']([^"']+)["']/g;
const ENDINGS = ['', '.tsx', '.ts', '.jsx', '.js', '.vue', '.svelte', '.astro', '/index.tsx', '/index.ts', '/index.jsx', '/index.js'];

function join(from: string, to: string): string {
  const parts = from.split('/').slice(0, -1);
  for (const part of to.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

/** The file in the repo an import means, or null for a package. `/` is the root, and `@/` is the nearest src folder, then the root. */
function fileOf(from: string, name: string, files: Set<string>): string | null {
  const bases: string[] = [];
  if (name.startsWith('.')) bases.push(join(from, name));
  else if (name.startsWith('/')) bases.push(name.slice(1));
  else if (/^[@~]\//.test(name)) {
    const src = from.lastIndexOf('src/');
    if (src >= 0) bases.push(from.slice(0, src + 4) + name.slice(2));
    bases.push(name.slice(2));
  }
  for (const base of bases) {
    // TypeScript source imports a .ts file under its built name.
    for (const stem of [base, base.replace(/\.js$/, '')]) {
      for (const ending of ENDINGS) if (files.has(stem + ending)) return stem + ending;
    }
  }
  return null;
}

/** The files around every page below them, outermost first, such as the one with the header. */
function layoutsOf(page: string, files: Set<string>): string[] {
  const parts = page.split('/').slice(0, -1);
  return parts.flatMap((_, i) => {
    const folder = parts.slice(0, i + 1).join('/');
    return ['layout.tsx', 'layout.jsx', 'layout.js', '+layout.svelte', '_app.tsx', '_app.jsx', '_app.js']
      .map((name) => `${folder}/${name}`)
      .filter((file) => files.has(file));
  });
}

/** Lists the pages of a repo and the modules each one shows, in the order it imports them. */
export async function scanPages(map: AffectedMap, list: string[], read: (path: string) => Promise<string>): Promise<SitePage[]> {
  const errors = validateAffectedMap(map);
  if (errors.length) throw new Error(`Invalid affected map: ${errors.join('; ')}`);
  const files = new Set(list.map((file) => file.trim().replace(/^\.\//, '')).filter(Boolean));
  const names = Object.keys(map.modules);
  const ownerOf = (file: string) => names.find((name) => map.modules[name]!.paths.some((p) => matchesPattern(file, p)));
  const imports = new Map<string, Promise<string[]>>();
  const importsOf = (file: string) => {
    let found = imports.get(file);
    if (!found) {
      found = read(file).then((text) =>
        [...text.matchAll(IMPORT)].flatMap(([, name]) => fileOf(file, name!, files) ?? []),
      );
      imports.set(file, found);
    }
    return found;
  };

  const pages = new Map<string, SitePage>();
  for (const file of [...files].sort()) {
    const path = routeOf(file);
    if (!path || pages.has(path)) continue;
    const modules = new Set<string>();
    const seen = new Set<string>();
    const visit = async (at: string): Promise<void> => {
      if (seen.has(at)) return;
      seen.add(at);
      const owner = ownerOf(at);
      if (owner) modules.add(owner);
      for (const next of await importsOf(at)) {
        const other = ownerOf(next);
        // What another module is made of is its own business.
        if (other && other !== owner) modules.add(other);
        else await visit(next);
      }
    };
    for (const start of [...layoutsOf(file, files), file]) await visit(start);
    pages.set(path, { path, name: nameOf(path), modules: [...modules] });
  }
  return [...pages.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}
