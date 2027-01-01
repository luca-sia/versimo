import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCommand, type CommandContext } from '../src/commands.js';
import { createDeployClient, type DeployClient } from '../src/deploy.js';
import { routeOf, scanPages } from '../src/pages.js';

test('reads the address of a page from its file name', () => {
  const want: Record<string, string | null> = {
    'app/page.tsx': '/',
    'apps/web/src/app/(shop)/shop/[id]/page.tsx': '/shop/[id]',
    'app/@modal/login/page.tsx': '/login',
    'src/pages/index.tsx': '/',
    'src/pages/blog/index.astro': '/blog',
    'src/pages/blog/[slug].astro': '/blog/[slug]',
    'src/routes/about/+page.svelte': '/about',
    'index.html': '/',
    'public/help/index.html': '/help',
    'privacy.html': '/privacy',
    'src/pages/api/login.ts': null,
    'src/pages/_app.tsx': null,
    'src/pages/blog.test.tsx': null,
    'dist/index.html': null,
    '.cache/map.html': null,
    'src/components/header.tsx': null,
  };
  for (const [file, path] of Object.entries(want)) assert.equal(routeOf(file), path, file);
});

const MAP = {
  modules: {
    header: { paths: ['src/header/'] },
    checkout: { paths: ['src/checkout/'], uses: ['money'] },
    money: { paths: ['src/money/'] },
  },
};
const FILES: Record<string, string> = {
  'src/app/layout.tsx': `import { Header } from '@/header';`,
  'src/app/page.tsx': `import React from 'react';\nexport default () => null;`,
  'src/app/shop/check-out/page.tsx': `import { Box } from "../../../ui/box.js";\nconst Pay = lazy(() => import('@/checkout/form'));`,
  'src/ui/box.ts': `import '../app/shop/check-out/page';\nimport x from 'left-pad';`,
  'src/header/index.tsx': `import '@/money/price';`,
  'src/checkout/form.tsx': `import '../money/price';`,
  'src/money/price.ts': '',
};
const read = async (path: string) => {
  const text = FILES[path];
  if (text === undefined) throw new Error(`No file ${path}`);
  return text;
};

test('lists the modules a page shows, also through its layout, shared files and lazy imports', async () => {
  assert.deepEqual(await scanPages(MAP, Object.keys(FILES), read), [
    { path: '/', name: 'Home', modules: ['header'] },
    { path: '/shop/check-out', name: 'Check out', modules: ['header', 'checkout'] },
  ]);
});
test('follows the scripts of a plain HTML page', async () => {
  const files: Record<string, string> = { 'help/index.html': '<script type="module" src="/src/checkout/form.tsx"></script>', ...FILES };
  const pages = await scanPages(MAP, ['help/index.html', 'src/checkout/form.tsx'], async (path) => files[path]!);
  assert.deepEqual(pages, [{ path: '/help', name: 'Help', modules: ['checkout'] }]);
});
test('refuses a module map that is not valid', async () => {
  await assert.rejects(scanPages({ modules: {} }, [], read), /Invalid affected map/);
});

test('scan-pages prints a map that send-pages sends', async () => {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const client: DeployClient = createDeployClient({
    key: 'vdk_x',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/settings')) return Response.json({ changeRequest: { required: ['reason'] } });
      seen.push({ url, method: init.method!, body: JSON.parse(init.body as string) });
      return Response.json({ pages: 2, unknown: [] });
    }) as typeof fetch,
  });
  const files: Record<string, string> = { ...FILES, 'versimo.ci.json': JSON.stringify(MAP), 'bad.json': '[]', 'empty.json': '{}' };
  const context: CommandContext = { client: () => client, readFile: async (path) => files[path] ?? read(path) };
  const map = await runCommand(context, 'scan-pages', { files: Object.keys(FILES) });
  files['versimo.pages.json'] = JSON.stringify(map);
  await assert.rejects(runCommand(context, 'send-pages'), /needs reason/);
  assert.deepEqual(await runCommand(context, 'send-pages', { reason: 'New page' }), { pages: 2, unknown: [] });
  assert.deepEqual(seen, [
    { url: 'https://versimo.dev/api/deploy/pages', method: 'PUT', body: { ...(map as object), reason: 'New page' } },
  ]);
  await assert.rejects(runCommand(context, 'send-pages', { file: 'bad.json', reason: 'x' }), /must be an object/);
  await assert.rejects(runCommand(context, 'send-pages', { file: 'empty.json', reason: 'x' }), /needs a list called pages/);
});
