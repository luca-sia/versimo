# The map of pages

The Visual view on versimo.dev draws your whole site: every page, and the modules on it. It reads a small file from your repo, `versimo.pages.json`:

```json
{
  "pages": [
    { "path": "/", "name": "Home", "modules": ["header", "hero", "footer"] },
    { "path": "/shop", "name": "Shop", "modules": ["header", "products", "footer"] },
    { "path": "/shop/checkout", "name": "Checkout", "modules": ["header", "checkout", "footer"] }
  ]
}
```

- `path` is the address of the page. A page lies under the page whose address it continues, so `/shop/checkout` lies under `/shop`.
- `modules` lists the modules on it from the top down, by their name in Versimo.
- A map has at most 300 pages. Without a map, the view shows all modules on one page.

## Make it

With a [module map](ci.md) in `versimo.ci.json`, a scan makes the first version:

```sh
git ls-files | npx versimo scan-pages > versimo.pages.json
```

It finds pages by their file names (`app/**/page.tsx`, `pages/**`, `routes/**/+page.svelte` and `*.html`), follows what each one imports, and lists the modules those files belong to. It reads files only and sends nothing. Look through the file and correct it: the scan cannot see modules that load in another way, and lists them in the order they are imported.

## Send it

The release job sends the file with the deploy key. It replaces the map sent before:

```sh
npx versimo send-pages
```

The answer names modules on the map that the project does not have, as `unknown`. They are not drawn. Only the project's owner can see the map. Versimo keeps it until the project is deleted.
