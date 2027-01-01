import postgres from 'postgres';

import { createApp, type ProductEventName } from './app.js';
import { FREE_NEURONS_PER_DAY, openRouter, PATCH_MODEL, workersAi, type FreeModel, type WorkersAiBinding } from './free-ai.js';
import { healthBody, pingDb, readAppPath, type Ping, type Read } from './health.js';
import { ISSUE_CHAT_INTAKE, type IssueForward } from './issue-forward.js';
import { createOidc, type Oidc } from './oidc.js';
import {
  captureBody,
  exceptionBody,
  logFailure,
  logLine,
  POSTHOG_HOST,
  posthogKey,
  productProperties,
  traceIdFrom,
} from './obs.js';
import { PgStore } from './pg-store.js';
import { okms, type Fetcher, type Kms } from './seal.js';
import { parseSupportStaff } from './support-tickets.js';
import type { EdgeCache, UpdatesBucket } from './updates.js';
import { planLimitsFrom } from './plan-limits.js';
import { purgeVia, type RecordsEdge } from './records-edge.js';

export interface Env {
  /** "on" holds everyone to the free plan's limits: one project and 100 free AI credits a month. Off otherwise. */
  PLAN_LIMITS?: string;
  HYPERDRIVE: { connectionString: string };
  ISSUER: string;
  CLIENT_ID: string;
  APP_ORIGIN: string;
  CLIENT_SECRET: string;
  SESSION_SECRET: string;
  /** Project ingest key (phc_). Unset means capture stays off. */
  POSTHOG_PROJECT_KEY?: string;
  /** The GitHub app. All six are needed. Until then the GitHub routes answer 503. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** The R2 bucket of update bundles and assets. Unset means the update routes answer 503. */
  UPDATES?: UpdatesBucket;
  /** PKCS#8 PEM that signs update manifests. Unset means signed requests answer 503. */
  UPDATES_SIGNING_KEY?: string;
  /** Cloudflare zone id and an API token allowed to purge its cache. With both, a module change clears its record in every data centre. Unset means the purge reaches only the data centre that took the change. */
  CF_ZONE_ID?: string;
  CF_PURGE_TOKEN?: string;
  /** The mTLS client certificate for OVHcloud KMS. With OKMS_URL and OKMS_KEY_ID it seals customer keys. */
  OKMS?: Fetcher;
  /** https://<region>.okms.ovh.net/api/<okmsId> */
  OKMS_URL?: string;
  /** An AES service key with wrapKey and unwrapKey. */
  OKMS_KEY_ID?: string;
  /** The Workers AI binding that serves the free AI credits. Credits stay off unless this and the cap are set. */
  AI?: WorkersAiBinding;
  /** The most neurons free calls may use in a day, never above the account's free 10,000. */
  OPENROUTER_API_KEY?: string;
  /** A Lucaversia device token that may write issue reports. Unset means they stay in the database. */
  LUCAVERSIA_ISSUE_REPORTS_TOKEN?: string;
  /** The Cloudflare Access service token for Lucaversia. Both or neither. */
  LUCAVERSIA_ACCESS_CLIENT_ID?: string;
  LUCAVERSIA_ACCESS_CLIENT_SECRET?: string;
  AI_CREDITS_DAILY_NEURONS?: string;
  /** `on` opens the review memory for changes. */
  REVIEW_MEMORY?: string;
  /** `on` serves the setup check of a project. */
  SETUP_CHECK?: string;
  /** `on` opens the help articles and the question route. */
  HELP?: string;
  /** `on` opens the support tickets. */
  SUPPORT_TICKETS?: string;
  /** The user ids, split by commas, who may read and answer the support inbox. Unset means nobody. */
  SUPPORT_STAFF?: string;
  /** Cloudflare's version metadata binding. Its id goes in the health answer. */
  CF_VERSION_METADATA?: { id?: string };
}

/** The KMS when all three settings are present, otherwise none, so customer keys stay on v1. */
export function kmsFrom(env: Pick<Env, 'OKMS' | 'OKMS_URL' | 'OKMS_KEY_ID'>): Kms | undefined {
  if (!env.OKMS || !env.OKMS_URL || !env.OKMS_KEY_ID) return undefined;
  return okms(env.OKMS, env.OKMS_URL, env.OKMS_KEY_ID);
}

/** Sends issue chat reports to Lucaversia once its token is set, and not with half of an Access pair. */
export function issueForwardFrom(
  env: Pick<Env, 'LUCAVERSIA_ISSUE_REPORTS_TOKEN' | 'LUCAVERSIA_ACCESS_CLIENT_ID' | 'LUCAVERSIA_ACCESS_CLIENT_SECRET'>,
): IssueForward | undefined {
  const { LUCAVERSIA_ISSUE_REPORTS_TOKEN: token, LUCAVERSIA_ACCESS_CLIENT_ID: clientId, LUCAVERSIA_ACCESS_CLIENT_SECRET: clientSecret } = env;
  if (!token || !clientId !== !clientSecret) return undefined;
  const access = clientId && clientSecret ? { clientId, clientSecret } : undefined;
  return { url: ISSUE_CHAT_INTAKE, token, access };
}

/** Free AI credits when the binding and a whole number cap are both set, otherwise none. */
export function aiCreditsFrom(
  env: Pick<Env, 'AI' | 'AI_CREDITS_DAILY_NEURONS' | 'OPENROUTER_API_KEY'>,
): { model: FreeModel; patchModel: FreeModel; dailyCap: number; backup?: FreeModel } | undefined {
  const cap = Number(env.AI_CREDITS_DAILY_NEURONS);
  if (!env.AI || !Number.isSafeInteger(cap) || cap < 1) return undefined;
  const key = env.OPENROUTER_API_KEY;
  const backup = key ? openRouter(key, (input, init) => fetch(input, init)) : undefined;
  return { model: workersAi(env.AI), patchModel: workersAi(env.AI, undefined, PATCH_MODEL), dailyCap: Math.min(cap, FREE_NEURONS_PER_DAY), backup };
}

/** The record edge cache: the Workers cache, signed with the update key, purged globally when the zone settings are set. */
export function recordsEdge(env: Pick<Env, 'UPDATES_SIGNING_KEY' | 'CF_ZONE_ID' | 'CF_PURGE_TOKEN'>): RecordsEdge | undefined {
  const cache = edgeCache();
  if (!cache) return undefined;
  const { CF_ZONE_ID: zoneId, CF_PURGE_TOKEN: token } = env;
  return {
    cache,
    signingKey: env.UPDATES_SIGNING_KEY,
    purge: zoneId && token ? purgeVia({ zoneId, token }) : undefined,
  };
}

const edgeCache = (): EdgeCache | undefined =>
  (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;

function githubConfig(env: Env) {
  const { GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_SLUG || !GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET || !GITHUB_APP_PRIVATE_KEY || !GITHUB_WEBHOOK_SECRET) {
    return undefined;
  }
  return {
    appId: GITHUB_APP_ID,
    slug: GITHUB_APP_SLUG,
    clientId: GITHUB_CLIENT_ID,
    clientSecret: GITHUB_CLIENT_SECRET,
    privateKey: GITHUB_APP_PRIVATE_KEY,
    webhookSecret: GITHUB_WEBHOOK_SECRET,
  };
}

interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}

type Connect = (connectionString: string, options: { max: number; fetch_types: false }) => postgres.Sql;

const doFetch: typeof fetch = (input, init) => fetch(input, init);
let kept: { issuer: string; oidc: Oidc } | undefined;

function withTrace(res: Response, traceId: string): Response {
  const headers = new Headers(res.headers);
  headers.set('x-trace-id', traceId);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function send(key: string, body: ReturnType<typeof captureBody>, ctx: Ctx): void {
  if (!key || !body) return;
  const work = fetch(`${POSTHOG_HOST}/i/v0/e/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(
    () => undefined,
    () => undefined,
  );
  ctx.waitUntil(work);
}

/** Keeps the database open until the work that runs after the answer has settled, then closes it once. */
export function closeAfter(sql: postgres.Sql | undefined, after: Promise<unknown>[], ctx: Ctx): void {
  if (sql) ctx.waitUntil(Promise.allSettled(after).then(() => sql.end()));
}

export function createWorker(connect: Connect = postgres) {
  let cleaned = '';
  return {
    async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
      const started = Date.now();
      const traceId = traceIdFrom(request.headers.get('x-trace-id') ?? request.headers.get('traceparent'));
      const key = posthogKey(env.POSTHOG_PROJECT_KEY);
      let sql: postgres.Sql | undefined;
      // Work that runs after the answer, such as an AI review, may still need the database.
      const after: Promise<unknown>[] = [];
      const events: Array<{ name: ProductEventName; action?: string }> = [];
      try {
        sql = connect(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
        // The first request of each day, whoever makes it, also clears old lessons, so a quiet project keeps none past 90 days.
        const today = new Date().toISOString().slice(0, 10);
        if (cleaned !== today) {
          cleaned = today;
          const work = new PgStore(sql).dropOldLessons().catch((error: unknown) => logFailure('review_memory_clean_up', error));
          after.push(work);
          ctx.waitUntil(work);
        }
        const url = new URL(request.url);
        let res: Response;
        if (request.method === 'GET' && url.pathname === '/api/health') {
          const db = await pingDb(sql as unknown as Ping);
          const read = db && (await readAppPath(sql as unknown as Read));
          res = Response.json(healthBody(db, read, env.CF_VERSION_METADATA?.id), {
            status: db && read ? 200 : 503,
            headers: { 'cache-control': 'no-store' },
          });
        } else {
          if (kept?.issuer !== env.ISSUER) kept = { issuer: env.ISSUER, oidc: createOidc(env.ISSUER, doFetch) };
          const app = createApp({
            oidc: kept.oidc,
            fetch: doFetch,
            waitUntil: (promise) => {
              after.push(promise);
              ctx.waitUntil(promise);
            },
            store: new PgStore(sql),
            product: (name, action) => events.push(action ? { name, action } : { name }),
            updates: { bucket: env.UPDATES, signingKey: env.UPDATES_SIGNING_KEY, cache: edgeCache() },
            records: recordsEdge(env),
            planLimits: planLimitsFrom(env),
            config: {
              issuer: env.ISSUER,
              clientId: env.CLIENT_ID,
              clientSecret: env.CLIENT_SECRET,
              sessionSecret: env.SESSION_SECRET,
              appOrigin: env.APP_ORIGIN,
              github: githubConfig(env),
              kms: kmsFrom(env),
              issueForward: issueForwardFrom(env),
              aiCredits: aiCreditsFrom(env),
              reviewMemory: env.REVIEW_MEMORY === 'on',
              setupCheck: env.SETUP_CHECK === 'on',
              help: env.HELP === 'on',
              supportTickets: env.SUPPORT_TICKETS === 'on',
              supportStaff: parseSupportStaff(env.SUPPORT_STAFF),
            },
          });
          res = await app(request);
        }
        const traced = withTrace(res, traceId);
        const line = logLine({
          trace_id: traceId,
          level: traced.status >= 500 ? 'error' : 'info',
          event: url.pathname === '/api/health' ? 'health' : 'request',
          duration_ms: Date.now() - started,
          status: traced.status,
        });
        if (traced.status >= 500) console.error(line);
        else console.log(line);
        if (traced.status >= 500 && url.pathname !== '/api/health') send(key, exceptionBody(key, new Error('request')), ctx);
        for (const event of events) send(key, captureBody(key, event.name, productProperties(event.action)), ctx);
        return traced;
      } catch (error) {
        console.error(
          logLine({
            trace_id: traceId,
            level: 'error',
            event: 'request',
            duration_ms: Date.now() - started,
            status: 503,
          }),
        );
        send(key, exceptionBody(key, error), ctx);
        return Response.json(
          { status: 'error' },
          { status: 503, headers: { 'cache-control': 'no-store', 'x-trace-id': traceId } },
        );
      } finally {
        closeAfter(sql, after, ctx);
      }
    },
  };
}

export default createWorker();
