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

export function healthBody(up: boolean): { status: 'ok' | 'error'; db: 'ok' | 'error' } {
  return up ? { status: 'ok', db: 'ok' } : { status: 'error', db: 'error' };
}
