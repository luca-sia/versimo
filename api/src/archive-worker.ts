import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { KEEP_DAYS, type Plan } from './archive.js';
import type { ArchiveRequestCursor, ArchivedHistoryEntry, AuditDetail, Store } from './store.js';

export const ARCHIVE_FORMAT = 'versimo-history-archive-v1';
export const DELIVERY_FORMAT = 'versimo-archive-delivery-v1';
export const ARCHIVE_MARKER = 'versimo-archive-marker.json';
export const ARCHIVE_MARKER_FORMAT = 'versimo-history-archive-device-v1';

const DAY_MS = 86_400_000;
const BATCH = 500;
const ROW_KEYS = ['action', 'actor', 'at', 'byUser', 'client', 'from', 'id', 'module', 'to'].sort();
/** Only a registry save has a detail. A row without one has none of the key, so bundles written before it keep their hashes. */
const ROW_KEYS_WITH_DETAIL = [...ROW_KEYS, 'detail'].sort();

export interface ArchiveMarkerBundle {
  projectId: string;
  sha256: string;
  rows: number;
  days: Record<string, number>;
}

export interface ArchiveMarker {
  format: typeof ARCHIVE_MARKER_FORMAT;
  version: 1;
  archiveId: string;
  createdAt: string;
  bundles: ArchiveMarkerBundle[];
}

export interface ArchiveBundle {
  format: typeof ARCHIVE_FORMAT;
  version: 1;
  projectId: string;
  exportedAt: string;
  rows: ArchivedHistoryEntry[];
  sha256: string;
}

export interface ArchiveDelivery {
  format: typeof DELIVERY_FORMAT;
  version: 1;
  requestId: string;
  projectId: string;
  requestedBy: string | null;
  plan: Plan;
  fromDay: string;
  toDay: string;
  preparedAt: string;
  dueAt: string;
  late: boolean;
  rows: ArchivedHistoryEntry[];
  sha256: string;
}

export interface VerifyResult {
  ok: boolean;
  bundles: number;
  rows: number;
  errors: string[];
}

export interface MoveOptions {
  archiveDir: string;
  now?: Date;
  planOf?: (projectId: string) => Plan | Promise<Plan>;
}

export interface MoveResult {
  projects: number;
  bundles: number;
  rowsArchived: number;
  rowsDeleted: number;
  /** Another device holds the archive lock, so this run did nothing. */
  skipped?: true;
}

export interface ServeOptions {
  archiveDir: string;
  now?: Date;
  clock?: () => Date;
  planOf?: (projectId: string) => Plan | Promise<Plan>;
  handoff?: (delivery: ArchiveDelivery) => Promise<void>;
}

export interface ServeResult {
  served: number;
  late: number;
  errors: { requestId: string; message: string }[];
  skipped?: true;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const cleanDetail = (detail: AuditDetail): AuditDetail => ({
  change: { ...detail.change },
  pins: detail.pins.map((pin) => ({ holder: pin.holder, from: pin.from, to: pin.to })),
});

const cleanRow = (row: ArchivedHistoryEntry): ArchivedHistoryEntry => ({
  id: row.id,
  module: row.module,
  at: row.at,
  action: row.action,
  from: row.from,
  to: row.to,
  byUser: row.byUser,
  actor: row.actor,
  client: row.client,
  ...(row.detail ? { detail: cleanDetail(row.detail) } : {}),
});

const compareIds = (a: string, b: string): number => {
  if (/^[0-9]+$/.test(a) && /^[0-9]+$/.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a.localeCompare(b);
};

const sortRows = (rows: ArchivedHistoryEntry[]): ArchivedHistoryEntry[] =>
  rows
    .map(cleanRow)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || compareIds(a.id, b.id));

const mergeRows = (lists: ArchivedHistoryEntry[][]): ArchivedHistoryEntry[] => {
  const byId = new Map<string, ArchivedHistoryEntry>();
  for (const list of lists) {
    for (const raw of list) {
      const row = cleanRow(raw);
      const existing = byId.get(row.id);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(row)) throw new Error(`conflicting history rows with id ${row.id}`);
        continue;
      }
      byId.set(row.id, row);
    }
  }
  return sortRows([...byId.values()]);
};

const isDetail = (value: unknown): value is AuditDetail => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { change, pins } = value as Record<string, unknown>;
  if (typeof change !== 'object' || change === null || Array.isArray(change)) return false;
  if (!Object.values(change).every((v) => v === undefined || typeof v === 'string')) return false;
  return (
    Array.isArray(pins) &&
    pins.every(
      (p) =>
        typeof p === 'object' && p !== null && typeof p.holder === 'string' &&
        (p.from === null || typeof p.from === 'string') && (p.to === null || typeof p.to === 'string'),
    )
  );
};

const isRow = (value: unknown): value is ArchivedHistoryEntry => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row).sort();
  const expected = 'detail' in row ? ROW_KEYS_WITH_DETAIL : ROW_KEYS;
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return false;
  if ('detail' in row && !isDetail(row.detail)) return false;
  return (
    typeof row.id === 'string' &&
    typeof row.module === 'string' &&
    typeof row.at === 'string' &&
    typeof row.action === 'string' &&
    typeof row.actor === 'string' &&
    (row.from === null || typeof row.from === 'string') &&
    (row.to === null || typeof row.to === 'string') &&
    (row.byUser === null || typeof row.byUser === 'string') &&
    (row.client === null || typeof row.client === 'string')
  );
};

const safeId = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new Error(`unsafe archive id: ${id}`);
  return id;
};

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
};

const atomicWrite = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
};

const markerPath = (archiveDir: string): string => join(archiveDir, ARCHIVE_MARKER);

const parseManifestBundle = (value: unknown): ArchiveMarkerBundle => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('archive marker has an invalid bundle entry');
  const entry = value as Partial<ArchiveMarkerBundle>;
  if (typeof entry.projectId !== 'string' || !entry.projectId) throw new Error('archive marker bundle has no project id');
  safeId(entry.projectId);
  if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('archive marker bundle has an invalid checksum');
  if (typeof entry.rows !== 'number' || !Number.isInteger(entry.rows) || entry.rows < 0) throw new Error('archive marker bundle has an invalid row count');
  if (typeof entry.days !== 'object' || entry.days === null || Array.isArray(entry.days)) throw new Error('archive marker bundle has no day counts');
  const days: Record<string, number> = {};
  let total = 0;
  for (const [day, count] of Object.entries(entry.days as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('archive marker bundle has an invalid day');
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) throw new Error('archive marker bundle has an invalid day count');
    days[day] = count;
    total += count;
  }
  if (total !== entry.rows) throw new Error('archive marker bundle day counts do not add up to its rows');
  return { projectId: entry.projectId, sha256: entry.sha256, rows: entry.rows, days };
};

const parseMarker = (text: string): ArchiveMarker => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error('archive marker is not valid JSON', { cause: err });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('archive marker is not an object');
  const marker = value as Partial<ArchiveMarker>;
  if (marker.format !== ARCHIVE_MARKER_FORMAT || marker.version !== 1) throw new Error('unknown archive marker format');
  if (typeof marker.archiveId !== 'string' || !marker.archiveId) throw new Error('archive marker has no id');
  if (typeof marker.createdAt !== 'string' || Number.isNaN(Date.parse(marker.createdAt))) throw new Error('archive marker has no time');
  if (!Array.isArray(marker.bundles)) throw new Error('archive marker has no bundle manifest');
  return {
    format: ARCHIVE_MARKER_FORMAT,
    version: 1,
    archiveId: marker.archiveId,
    createdAt: marker.createdAt,
    bundles: marker.bundles.map(parseManifestBundle),
  };
};

const manifestFor = (projectId: string, hash: string, rows: ArchivedHistoryEntry[]): ArchiveMarkerBundle => {
  const days: Record<string, number> = {};
  for (const row of rows) {
    const day = row.at.slice(0, 10);
    days[day] = (days[day] ?? 0) + 1;
  }
  return { projectId, sha256: hash, rows: rows.length, days };
};

const canonicalDays = (days: Record<string, number>): string =>
  JSON.stringify(Object.keys(days).sort().map((day) => [day, days[day]]));

const mergeManifest = (bundles: ArchiveMarkerBundle[], entry: ArchiveMarkerBundle): ArchiveMarkerBundle[] => [
  ...bundles.filter((bundle) => bundle.projectId !== entry.projectId || bundle.sha256 !== entry.sha256),
  entry,
].sort((a, b) => a.projectId.localeCompare(b.projectId) || a.sha256.localeCompare(b.sha256));

const writeMarker = async (archiveDir: string, marker: ArchiveMarker): Promise<void> => {
  await atomicWrite(markerPath(archiveDir), `${JSON.stringify(marker, null, 2)}\n`);
  const back = parseMarker(await readFile(markerPath(archiveDir), 'utf8'));
  if (back.archiveId !== marker.archiveId || JSON.stringify(back.bundles) !== JSON.stringify(marker.bundles)) {
    throw new Error('archive marker read back does not match');
  }
};

/** Writes the marker that identifies an archive directory. Safe to run on an existing archive. */
export async function initializeArchive(archiveDir: string, now = new Date()): Promise<ArchiveMarker> {
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  try {
    return parseMarker(await readFile(markerPath(archiveDir), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const marker: ArchiveMarker = {
    format: ARCHIVE_MARKER_FORMAT,
    version: 1,
    archiveId: randomUUID(),
    createdAt: now.toISOString(),
    bundles: [],
  };
  await writeMarker(archiveDir, marker);
  return parseMarker(await readFile(markerPath(archiveDir), 'utf8'));
}

async function readArchiveMarker(archiveDir: string): Promise<ArchiveMarker> {
  let text: string;
  try {
    text = await readFile(markerPath(archiveDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`archive is not initialized: ${markerPath(archiveDir)} is missing`, { cause: err });
    }
    throw err;
  }
  return parseMarker(text);
}

async function assertArchiveMarker(archiveDir: string, expectedId: string): Promise<void> {
  const marker = await readArchiveMarker(archiveDir);
  if (marker.archiveId !== expectedId) throw new Error(`archive at ${archiveDir} is not the archive that started this run`);
}

const parseArchive = (text: string, expectedProjectId: string | null): { ok: true; bundle: ArchiveBundle } | { ok: false; error: string } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'not valid JSON' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'not an archive object' };
  const bundle = value as Partial<ArchiveBundle>;
  if (bundle.format !== ARCHIVE_FORMAT || bundle.version !== 1) return { ok: false, error: 'unknown archive format' };
  if (typeof bundle.projectId !== 'string' || !bundle.projectId) return { ok: false, error: 'missing project id' };
  if (expectedProjectId !== null && bundle.projectId !== expectedProjectId) return { ok: false, error: 'project id does not match its folder' };
  if (typeof bundle.exportedAt !== 'string' || Number.isNaN(Date.parse(bundle.exportedAt))) return { ok: false, error: 'missing export time' };
  if (!Array.isArray(bundle.rows)) return { ok: false, error: 'missing rows' };
  if (!bundle.rows.every(isRow)) return { ok: false, error: 'a row has extra fields or the wrong shape' };
  const rows = bundle.rows.map(cleanRow);
  const expected = sha256(JSON.stringify(rows));
  if (typeof bundle.sha256 !== 'string' || bundle.sha256 !== expected) return { ok: false, error: 'checksum mismatch' };
  return {
    ok: true,
    bundle: { format: ARCHIVE_FORMAT, version: 1, projectId: bundle.projectId, exportedAt: bundle.exportedAt, rows, sha256: expected },
  };
};

const projectsRoot = (archiveDir: string): string => join(archiveDir, 'projects');

const bundlePath = (archiveDir: string, projectId: string, hash: string): string =>
  join(projectsRoot(archiveDir), safeId(projectId), `${hash}.json`);

const jsonFiles = async (dir: string): Promise<string[]> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
};

type ArchiveEvidence = Pick<Store, 'archiveBinding' | 'listProjectIds' | 'archivedHistory'>;

export async function verifyArchive(archiveDir: string, store?: ArchiveEvidence): Promise<VerifyResult> {
  let marker: ArchiveMarker;
  try {
    marker = await readArchiveMarker(archiveDir);
  } catch (err) {
    return { ok: false, bundles: 0, rows: 0, errors: [err instanceof Error ? err.message : String(err)] };
  }
  const errors: string[] = [];
  if (store) {
    const bound = await store.archiveBinding();
    if (bound !== null && bound !== marker.archiveId) {
      errors.push(`archive at ${archiveDir} is not the archive bound to this store`);
    }
  }
  const expected = new Map(marker.bundles.map((bundle) => [`${bundle.projectId}:${bundle.sha256}`, bundle]));
  const found = new Set<string>();
  const archivedRows = new Map<string, Map<string, ArchivedHistoryEntry>>();
  let bundles = 0;
  let rows = 0;
  let dirs: string[];
  try {
    dirs = (await readdir(projectsRoot(archiveDir), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (expected.size > 0) errors.push(`${projectsRoot(archiveDir)}: archive projects directory is missing`);
      dirs = [];
    } else {
      throw err;
    }
  }
  for (const projectId of dirs) {
    const dir = join(projectsRoot(archiveDir), projectId);
    for (const name of await jsonFiles(dir)) {
      bundles += 1;
      const path = join(dir, name);
      const fileHash = name.slice(0, -'.json'.length);
      const parsed = parseArchive(await readFile(path, 'utf8'), projectId);
      const key = `${projectId}:${fileHash}`;
      const wanted = expected.get(key);
      if (wanted) found.add(key);
      if (!parsed.ok) {
        errors.push(`${path}: ${parsed.error}`);
        continue;
      }
      rows += parsed.bundle.rows.length;
      if (parsed.bundle.sha256 !== fileHash) {
        errors.push(`${path}: bundle checksum does not match its file name`);
        continue;
      }
      let projectRows = archivedRows.get(projectId);
      if (!projectRows) {
        projectRows = new Map();
        archivedRows.set(projectId, projectRows);
      }
      for (const row of parsed.bundle.rows) {
        if (!projectRows.has(row.id)) projectRows.set(row.id, row);
      }
      if (wanted) {
        const actual = manifestFor(projectId, parsed.bundle.sha256, parsed.bundle.rows);
        if (actual.rows !== wanted.rows || canonicalDays(actual.days) !== canonicalDays(wanted.days)) {
          errors.push(`${path}: bundle rows do not match the archive marker`);
        }
      }
    }
  }
  for (const [key, wanted] of expected) {
    if (!found.has(key)) errors.push(`${bundlePath(archiveDir, wanted.projectId, wanted.sha256)}: archived bundle is missing`);
  }
  if (store) {
    for (const projectId of await store.listProjectIds()) {
      const projectRows = archivedRows.get(projectId);
      for (const expectedRow of await store.archivedHistory(projectId)) {
        const actual = projectRows?.get(expectedRow.id);
        if (!actual) {
          errors.push(`archive is missing archived history row ${expectedRow.id} for project ${projectId} on ${expectedRow.day}`);
        } else if (actual.at.slice(0, 10) !== expectedRow.day) {
          errors.push(`archived history row ${expectedRow.id} for project ${projectId} does not match its recorded day ${expectedRow.day}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, bundles, rows, errors };
}

export function archiveCutoff(plan: Plan, now: Date): string {
  if (!Object.prototype.hasOwnProperty.call(KEEP_DAYS, plan)) throw new Error(`unknown archive plan: ${String(plan)}`);
  return new Date(now.getTime() - KEEP_DAYS[plan] * DAY_MS).toISOString();
}

async function resolvePlan(planOf: (projectId: string) => Plan | Promise<Plan>, projectId: string): Promise<Plan> {
  const plan = await planOf(projectId);
  if (!Object.prototype.hasOwnProperty.call(KEEP_DAYS, plan)) throw new Error(`unknown archive plan for ${projectId}: ${String(plan)}`);
  return plan;
}

const readProjectRows = async (archiveDir: string, projectId: string): Promise<ArchivedHistoryEntry[]> => {
  const dir = join(projectsRoot(archiveDir), safeId(projectId));
  const lists: ArchivedHistoryEntry[][] = [];
  for (const name of await jsonFiles(dir)) {
    const path = join(dir, name);
    const parsed = parseArchive(await readFile(path, 'utf8'), projectId);
    if (!parsed.ok) throw new Error(`${path}: ${parsed.error}`);
    lists.push(parsed.bundle.rows);
  }
  return mergeRows(lists);
};

/** Files in the archive that belong to deleted or erased projects, as paths. */
export async function erasedLeftovers(store: Pick<Store, 'listErasedProjects'>, archiveDir: string): Promise<string[]> {
  const names = async (dir: string): Promise<string[]> => {
    try {
      return (await readdir(dir)).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  };
  const requests = join(archiveDir, 'requests');
  const projectIds = await names(projectsRoot(archiveDir));
  const files = await names(requests);
  // Nothing to check in an empty archive, so the database is not asked.
  if (projectIds.length === 0 && files.length === 0) return [];
  const erased = new Set(await store.listErasedProjects());
  const out = projectIds.filter((projectId) => erased.has(projectId)).map((projectId) => join(projectsRoot(archiveDir), projectId));
  for (const name of files) {
    const path = join(requests, name);
    // A temporary file is a write that never finished. Under the lock nobody is still writing it.
    if (name.endsWith('.tmp')) {
      out.push(path);
    } else if (name.endsWith('.json')) {
      const { projectId } = JSON.parse(await readFile(path, 'utf8')) as Partial<ArchiveDelivery>;
      if (projectId !== undefined && erased.has(projectId)) out.push(path);
    }
  }
  return out;
}

/** Removes the archive copies of deleted and erased projects. Only for the archive this database is bound to. */
async function purgeErased(store: Store, archiveDir: string): Promise<void> {
  let marker: ArchiveMarker;
  try {
    marker = await readArchiveMarker(archiveDir);
  } catch {
    return; // verifyArchive reports why the marker cannot be read.
  }
  const bound = await store.archiveBinding();
  if (bound !== null && bound !== marker.archiveId) return;
  const erased = new Set(await store.listErasedProjects());
  // The manifest goes first: a run stopped half way leaves extra files for the next run, not missing bundles.
  const bundles = marker.bundles.filter((bundle) => !erased.has(bundle.projectId));
  if (bundles.length !== marker.bundles.length) await writeMarker(archiveDir, { ...marker, bundles });
  for (const path of await erasedLeftovers(store, archiveDir)) await rm(path, { recursive: true, force: true });
}

const movedNothing = (): MoveResult => ({ projects: 0, bundles: 0, rowsArchived: 0, rowsDeleted: 0, skipped: true });
const servedNothing = (): ServeResult => ({ served: 0, late: 0, errors: [], skipped: true });

export async function moveExpiredHistory(store: Store, options: MoveOptions): Promise<MoveResult> {
  const held = await store.withArchiveLock(() => move(store, options));
  return held.ran ? held.value : movedNothing();
}

async function move(store: Store, options: MoveOptions): Promise<MoveResult> {
  const now = options.now ?? new Date();
  const planOf = options.planOf ?? (() => 'free' as const);
  await purgeErased(store, options.archiveDir);
  const verified = await verifyArchive(options.archiveDir, store);
  if (!verified.ok) throw new Error(`archive verification failed: ${verified.errors.slice(0, 3).join('; ')}`);
  const marker = await readArchiveMarker(options.archiveDir);
  const bound = await store.archiveBinding();
  if (bound === null) {
    if (!(await store.bindArchive(marker.archiveId))) throw new Error('archive is bound to another archive id');
  } else if (bound !== marker.archiveId) {
    throw new Error(`archive at ${options.archiveDir} is not the archive bound to this store`);
  }

  let projects = 0;
  let bundles = 0;
  let rowsArchived = 0;
  let rowsDeleted = 0;
  for (const projectId of await store.listProjectIds()) {
    projects += 1;
    const plan = await resolvePlan(planOf, projectId);
    const before = archiveCutoff(plan, now);
    for (;;) {
      const rows = await store.listHistoryBefore(projectId, before, BATCH);
      if (rows.length === 0) break;
      const clean = sortRows(rows);
      const hash = sha256(JSON.stringify(clean));
      const path = bundlePath(options.archiveDir, projectId, hash);
      if (await pathExists(path)) {
        const existing = parseArchive(await readFile(path, 'utf8'), projectId);
        if (!existing.ok) throw new Error(`${path}: ${existing.error}`);
        if (existing.bundle.sha256 !== hash || JSON.stringify(existing.bundle.rows) !== JSON.stringify(clean)) {
          throw new Error(`${path}: existing archive bundle does not match the rows to move`);
        }
      } else {
        await assertArchiveMarker(options.archiveDir, marker.archiveId);
        const bundle: ArchiveBundle = {
          format: ARCHIVE_FORMAT,
          version: 1,
          projectId,
          exportedAt: now.toISOString(),
          rows: clean,
          sha256: hash,
        };
        await atomicWrite(path, `${JSON.stringify(bundle, null, 2)}\n`);
        const back = parseArchive(await readFile(path, 'utf8'), projectId);
        if (!back.ok) throw new Error(`${path}: ${back.error}`);
        if (back.bundle.sha256 !== hash || JSON.stringify(back.bundle.rows) !== JSON.stringify(clean)) {
          throw new Error(`${path}: archive read back does not match the rows written`);
        }
        bundles += 1;
      }
      const currentMarker = await readArchiveMarker(options.archiveDir);
      if (currentMarker.archiveId !== marker.archiveId) {
        throw new Error(`archive at ${options.archiveDir} is not the archive that started this run`);
      }
      const entry = manifestFor(projectId, hash, clean);
      const manifestBundles = mergeManifest(currentMarker.bundles, entry);
      if (JSON.stringify(manifestBundles) !== JSON.stringify(currentMarker.bundles)) {
        await writeMarker(options.archiveDir, { ...currentMarker, bundles: manifestBundles });
      }
      await assertArchiveMarker(options.archiveDir, marker.archiveId);
      let deleted: number;
      try {
        deleted = await store.archiveHistory(projectId, clean);
      } catch (err) {
        // Deleted while this run had its rows. The next run removes what was just written.
        if ((await store.listErasedProjects()).includes(projectId)) break;
        throw err;
      }
      if (deleted !== clean.length) {
        throw new Error(`archived ${clean.length} rows but deleted ${deleted} for project ${projectId}`);
      }
      rowsArchived += clean.length;
      rowsDeleted += deleted;
    }
  }
  return { projects, bundles, rowsArchived, rowsDeleted };
}

const defaultHandoff = (archiveDir: string, archiveId: string) => async (delivery: ArchiveDelivery): Promise<void> => {
  await assertArchiveMarker(archiveDir, archiveId);
  const path = join(archiveDir, 'requests', `${safeId(delivery.requestId)}.json`);
  await atomicWrite(path, `${JSON.stringify(delivery, null, 2)}\n`);
  const back = JSON.parse(await readFile(path, 'utf8')) as Partial<ArchiveDelivery>;
  if (
    back.format !== DELIVERY_FORMAT ||
    back.requestId !== delivery.requestId ||
    back.sha256 !== delivery.sha256 ||
    JSON.stringify(back.rows) !== JSON.stringify(delivery.rows)
  ) {
    throw new Error(`handoff read back does not match for request ${delivery.requestId}`);
  }
  await assertArchiveMarker(archiveDir, archiveId);
};

export async function serveArchiveRequests(store: Store, options: ServeOptions): Promise<ServeResult> {
  const held = await store.withArchiveLock(() => serve(store, options));
  return held.ran ? held.value : servedNothing();
}

async function serve(store: Store, options: ServeOptions): Promise<ServeResult> {
  const fixedNow = options.now;
  const clock = options.clock ?? (fixedNow ? () => fixedNow : () => new Date());
  const planOf = options.planOf ?? (() => 'free' as const);
  await purgeErased(store, options.archiveDir);
  const verified = await verifyArchive(options.archiveDir, store);
  if (!verified.ok) throw new Error(`archive verification failed: ${verified.errors.slice(0, 3).join('; ')}`);
  const marker = await readArchiveMarker(options.archiveDir);
  const bound = await store.archiveBinding();
  if (bound !== null && bound !== marker.archiveId) {
    throw new Error(`archive at ${options.archiveDir} is not the archive bound to this store`);
  }
  const handoff = options.handoff ?? defaultHandoff(options.archiveDir, marker.archiveId);

  const projectRows = new Map<string, ArchivedHistoryEntry[]>();
  let served = 0;
  let late = 0;
  const errors: ServeResult['errors'] = [];
  let after: ArchiveRequestCursor | undefined;
  for (;;) {
    const open = await store.listOpenArchiveRequests(BATCH, after);
    if (open.length === 0) break;
    for (const request of open) {
      try {
        const plan = await resolvePlan(planOf, request.projectId);
        // Online rows first, then the moved list, then the files: a row moved in between is in one of them.
        const online = await store.listHistoryInDays(request.projectId, request.fromDay, request.toDay);
        const expectedRows = await store.archivedHistory(request.projectId, request.fromDay, request.toDay);
        let archived = projectRows.get(request.projectId);
        const cached = new Set(archived?.map((row) => row.id));
        if (!archived || expectedRows.some((row) => !cached.has(row.id))) {
          archived = await readProjectRows(options.archiveDir, request.projectId);
          projectRows.set(request.projectId, archived);
        }
        const inRange = archived.filter((row) => {
          const day = row.at.slice(0, 10);
          return day >= request.fromDay && day <= request.toDay;
        });
        const actualRows = new Map(inRange.map((row) => [row.id, row]));
        for (const expectedRow of expectedRows) {
          const actual = actualRows.get(expectedRow.id);
          if (!actual || actual.at.slice(0, 10) !== expectedRow.day) {
            throw new Error(`archive coverage is incomplete for project ${request.projectId} on ${expectedRow.day}`);
          }
        }
        const clean = mergeRows([inRange, online]);
        const at = clock();
        const isLate = at.getTime() > Date.parse(request.dueAt);
        const delivery: ArchiveDelivery = {
          format: DELIVERY_FORMAT,
          version: 1,
          requestId: request.id,
          projectId: request.projectId,
          requestedBy: request.requestedBy,
          plan,
          fromDay: request.fromDay,
          toDay: request.toDay,
          preparedAt: at.toISOString(),
          dueAt: request.dueAt,
          late: isLate,
          rows: clean,
          sha256: sha256(JSON.stringify(clean)),
        };
        await handoff(delivery);
        const done = await store.completeArchiveRequest(request.id);
        if (!done) throw new Error('request was closed before the handoff finished');
        served += 1;
        if (isLate) late += 1;
      } catch (err) {
        errors.push({ requestId: request.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    const last = open.at(-1)!;
    after = { dueAt: last.dueAt, createdAt: last.createdAt, id: last.id };
    if (open.length < BATCH) break;
  }
  return { served, late, errors };
}

export async function runArchiveNightly(
  store: Store,
  options: MoveOptions & ServeOptions,
): Promise<{ move: MoveResult; serve: ServeResult }> {
  const held = await store.withArchiveLock(async () => {
    const moved = await move(store, options);
    return { move: moved, serve: await serve(store, options) };
  });
  return held.ran ? held.value : { move: movedNothing(), serve: servedNothing() };
}
