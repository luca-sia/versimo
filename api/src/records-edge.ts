import type { EdgeCache } from './updates.js';

/**
 * Seconds a data centre may keep a record when it missed the purge. A purge through the Workers cache
 * reaches only the data centre that ran it, so this is the longest a stale record can be served there.
 */
export const RECORD_EDGE_TTL = 60;

/** The edge cache for module records, and what keeps it right. */
export interface RecordsEdge {
  cache: EdgeCache;
  /** PKCS#8 PEM. With it every record answer carries x-versimo-signature. */
  signingKey?: string;
  /** Clears the same URLs in every data centre, for example through the Cloudflare purge API. Failures never fail a change. */
  purge?: (urls: string[]) => Promise<void>;
}

/**
 * The cache key of one module's record. It names the project and the module and never the read key,
 * so one purge clears the record whichever key asked for it, and a key can never be read back from the cache.
 */
export const recordCacheUrl = (origin: string, projectId: string, module: string): string =>
  `${origin.replace(/\/+$/, '')}/_edge/records/${projectId}/${module}.json`;

/** The Cloudflare purge API for a zone. The token is read from the Worker's settings and never logged. */
export function purgeVia(
  cf: { zoneId: string; token: string },
  doFetch: typeof fetch = fetch,
): (urls: string[]) => Promise<void> {
  return async (urls) => {
    if (urls.length === 0) return;
    const res = await doFetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cf.zoneId)}/purge_cache`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cf.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ files: urls }),
    });
    if (!res.ok) throw new Error(`Cloudflare purge answered ${res.status}`);
  };
}
