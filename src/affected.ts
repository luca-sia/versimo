/**
 * Change-scoped CI: which modules does a change touch, and which modules use them.
 *
 * A map names each module, the paths it owns and the modules it uses. A changed file
 * marks the module that owns it, then every module that uses that module, all the way up.
 * A changed file that no module owns and no ignore pattern covers marks every module,
 * so an unknown change never skips a test.
 *
 * Patterns are kept simple on purpose, so the rule reads the same in any CI:
 * - `dir/` matches every file under that folder
 * - `*.md` matches that file ending in any folder
 * - anything else matches that exact path
 */
export interface AffectedMap {
  modules: Record<string, { paths: string[]; uses?: string[] }>;
  /** Files that never need a test, such as docs. */
  ignore?: string[];
}

export interface AffectedResult {
  /** Every module in the map, sorted, with true when its tests should run. */
  modules: Record<string, boolean>;
  /** True when a change could not be placed, so everything runs. */
  all: boolean;
  /** Changed files no module owns and no ignore pattern covers. */
  unmatched: string[];
}

export function matchesPattern(file: string, pattern: string): boolean {
  if (pattern.endsWith('/')) return file.startsWith(pattern);
  if (pattern.startsWith('*.')) return file.endsWith(pattern.slice(1));
  return file === pattern;
}

export function validateAffectedMap(map: AffectedMap): string[] {
  const errors: string[] = [];
  const names = Object.keys(map.modules ?? {});
  if (names.length === 0) errors.push('modules: name at least one module');
  for (const name of names) {
    const mod = map.modules[name]!;
    if (!Array.isArray(mod.paths) || mod.paths.length === 0) errors.push(`${name}: paths must list at least one path`);
    for (const used of mod.uses ?? []) {
      if (!map.modules[used]) errors.push(`${name}: uses unknown module ${used}`);
      if (used === name) errors.push(`${name}: cannot use itself`);
    }
  }
  return errors;
}

export function affectedModules(map: AffectedMap, changedFiles: string[]): AffectedResult {
  const errors = validateAffectedMap(map);
  if (errors.length) throw new Error(`Invalid affected map: ${errors.join('; ')}`);
  const names = Object.keys(map.modules).sort();
  const hit = new Set<string>();
  const unmatched: string[] = [];

  for (const raw of changedFiles) {
    const file = raw.trim().replace(/^\.\//, '');
    if (!file) continue;
    const owners = names.filter((n) => map.modules[n]!.paths.some((p) => matchesPattern(file, p)));
    if (owners.length) owners.forEach((n) => hit.add(n));
    else if (!(map.ignore ?? []).some((p) => matchesPattern(file, p))) unmatched.push(file);
  }

  const all = unmatched.length > 0;
  if (all) names.forEach((n) => hit.add(n));

  // Walk up: a module that uses a hit module is hit too.
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of names) {
      if (hit.has(n)) continue;
      if ((map.modules[n]!.uses ?? []).some((u) => hit.has(u))) {
        hit.add(n);
        grew = true;
      }
    }
  }

  return { modules: Object.fromEntries(names.map((n) => [n, hit.has(n)])), all, unmatched };
}

/** Every module on, for the nightly full run. */
export function allModules(map: AffectedMap): AffectedResult {
  const names = Object.keys(map.modules).sort();
  return { modules: Object.fromEntries(names.map((n) => [n, true])), all: true, unmatched: [] };
}
