/** One round trip to Postgres. True only when the database answers 1. */

export interface Ping {
  (strings: TemplateStringsArray, ...values: readonly unknown[]): Promise<ReadonlyArray<{ ok?: unknown }>>;
}

export async function pingDb(sql: Ping): Promise<boolean> {
  try {
    const rows = await sql`select 1 as ok`;
    const ok = rows[0]?.ok;
    return ok === 1 || ok === '1';
  } catch {
    return false;
  }
}

/** A read through the app's real tables. */
export interface Read {
  (strings: TemplateStringsArray, ...values: readonly unknown[]): Promise<ReadonlyArray<Record<string, unknown>>>;
}

/**
 * Reads the real path the app uses: the newest project and module rows with the columns the
 * record path maps. An empty database is healthy; a missing table or column is not.
 */
export async function readAppPath(sql: Read): Promise<boolean> {
  try {
    await sql`select id, name, created_at, updated_at from projects order by created_at, id limit 1`;
    await sql`select project_id, module, last, current, next, rollout, healthy, updated_at from modules order by project_id, module limit 1`;
    return true;
  } catch {
    return false;
  }
}

export interface HealthBody {
  status: 'ok' | 'error';
  db: 'ok' | 'error';
  /** Proves a real read path (the projects and modules tables), not only a select 1. */
  read: 'ok' | 'error';
  /** The Worker version id serving this answer, so a deploy can prove which version is live. */
  version?: string;
}

export function healthBody(db: boolean, read: boolean, version?: string): HealthBody {
  const body: HealthBody = {
    status: db && read ? 'ok' : 'error',
    db: db ? 'ok' : 'error',
    read: read ? 'ok' : 'error',
  };
  return version ? { ...body, version } : body;
}
