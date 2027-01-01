import Anthropic from '@anthropic-ai/sdk';

import {
  draftNext,
  promote,
  rollback,
  setRollout,
  buildRuntimeFile,
  matchRoute,
  resolveRegistry,
  validateRecord,
  validateRegistry,
  VersimoError,
  type ModuleRecord,
  type RegistryRecord,
} from '../../src/index.js';
import {
  CHANGE_FIELDS,
  changeFields,
  changeRefusal,
  isClientLabel,
  missingChangeFields,
  NO_CHANGE_RULES,
  type ChangeSettings,
} from '../../src/change.js';
import { parseModuleTag, recordFromTags, verifyWebhookSignature } from '../../src/github/index.js';
import {
  AGENT_GUIDE_PATHS,
  checkAnthropicKey,
  draftPatch,
  isQuality,
  MAX_GUIDE_BYTES,
  MAX_PATCH_INPUT_CHARS,
  nextPatch,
  NO_CREDITS,
  NONE_TODAY,
  paidBy,
  patchFits,
  patchUnits,
  qualityName,
  QUALITIES,
  REVIEW_GUIDE_PATHS,
  reviewComment,
  reviewFits,
  reviewPullRequest,
  reviewUnits,
  TOO_SLOW,
  UNAVAILABLE,
  withGuide,
  withLessons,
  findLesson,
  teachUnits,
  MAX_INSTRUCTIONS_CHARS,
  type AiLink,
  type Guide,
  type Quality,
  type Spent,
} from './ai.js';
import { creditCost } from './credit-costs.js';
import { FREE_NEURONS_PER_DAY, FreeTimeout, FREE_TIMEOUT_MS, type FreeModel } from './free-ai.js';
import { archiveRequest, RESPONSE_HOURS, type Plan } from './archive.js';
import { badgeSvg, badgeText, UNKNOWN_BADGE } from './badge.js';
import { MAX_FREE_LINE_COMMENTS, MAX_LINE_COMMENTS, splitReview } from './review-points.js';
import {
  lessonsUsed,
  lessonWords,
  ownWords,
  MAX_LIVE_LESSONS,
  memorySettings,
  pickLessons,
  taughtReply,
  tooShortToTeach,
  type LessonAnswer,
  type LessonRepo,
  letsTeach,
  type Teacher,
  type LessonWords,
} from './lessons.js';
import { githubApp, GithubStatusError, type GithubConfig } from './github.js';
import { HELP_ARTICLES, type HelpArticle } from './help-articles.js';
import { findHelp, HELP_BODY_MAX, parseQuestion } from './help.js';
import { HttpError, json, sentEtags } from './http.js';
import {
  ISSUE_REPORT_BODY_MAX,
  ISSUE_REPORT_LIMITS,
  parseIssueReport,
  senderHash,
} from './issue-reports.js';
import { forwardIssueReports, type IssueForward } from './issue-forward.js';
import { createOidc, type Oidc } from './oidc.js';
import { logFailure, type ProductEventName } from './obs.js';

export type { ProductEventName };
import { isRegion, keyHint, posthog, type PosthogLink, type SyncResult } from './posthog.js';
import { seal, unseal, type Kms } from './seal.js';
import { FREE_PLAN_LIMITS, projectLimitSentence, type PlanLimits, type PlanLimitsOf } from './plan-limits.js';
import { recordCacheUrl, RECORD_EDGE_TTL, type RecordsEdge } from './records-edge.js';
import { createPictures } from './pictures.js';
import { createSiteMap } from './site-map.js';
import { createUpdates, signBody, type UpdatesDeps } from './updates.js';
import { checkSetup } from './setup-check.js';
import { isSlackWebhook, postSlack, slackText } from './slack.js';
import {
  parseSupportAnswer,
  parseSupportTicket,
  sendSupportNotices,
  SUGGESTED_ANSWERS,
  SUPPORT_INBOX_MAX,
  SUPPORT_TICKET_BODY_MAX,
  SUPPORT_TICKET_LIMITS,
  SUPPORT_TICKET_LIST_MAX,
  type InboxTicket,
} from './support-tickets.js';
import { cookie, pkceChallenge, randomToken, readCookie, sign, verify } from './session.js';
import type { Actor, ActorKind, AuditEntry, KeyKind, KeyOwner, LinkedRepo, PinChange, Project, Store, StoredModule } from './store.js';

export interface Config {
  /** The OIDC issuer, https://lucasia.ai/api/auth. Its endpoints come from discovery. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** At least 32 characters. Signs the session and sign in cookies. */
  sessionSecret: string;
  /** Where the app lives, https://versimo.dev. */
  appOrigin: string;
  /** The GitHub app. Without it the GitHub routes answer 503. */
  github?: GithubConfig;
  /** The KMS that seals customer keys. Without it they are sealed with SESSION_SECRET (v1). */
  kms?: Kms;
  /** Where saved issue chat reports are sent on. Without it they stay in the database. */
  issueForward?: IssueForward;
  /**
   * Opens the review memory for changes. Without it a memory can only be read, exported and deleted. The version
   * that opens it must come after one that already exports it, so a rollback never leaves lessons out of an export.
   */
  reviewMemory?: boolean;
  /** Serves the setup check of a project. Without it the route answers 404. */
  setupCheck?: boolean;
  /** Opens the help articles and the question route. Without it both answer 404. */
  help?: boolean;
  /** Opens the support tickets. Without it those routes answer 404. */
  supportTickets?: boolean;
  /** The user ids, in lower case, who may read and answer the support inbox. Without any, nobody. */
  supportStaff?: readonly string[];
  /** Free AI credits on a basic model, spending at most `dailyCap` units a day in all. Without it there are none. */
  aiCredits?: { model: FreeModel; patchModel?: FreeModel; dailyCap: number; backup?: FreeModel };
}

export interface Deps {
  store: Store;
  config: Config;
  fetch?: typeof fetch;
  /** Pass one to keep discovery and keys between apps. */
  oidc?: Oidc;
  /** Keeps work running after the answer is sent, such as an AI review. Without it the work is awaited. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The change request fields a project needs on every change. Default: none. */
  changeSettings?: (projectId: string) => Promise<ChangeSettings>;
  /** A project or release action. The name and the action only. */
  product?: (name: ProductEventName, action?: string) => void;
  /** The update server bucket, signing key and edge cache. Without a bucket the update routes answer 503. */
  updates?: UpdatesDeps;
  /** What each person's plan allows. Without it there are no project limits and the free credits are the free plan's. */
  planLimits?: PlanLimitsOf;
  /** The edge cache of module records, purged per module on every change. Without it every read goes to the store. */
  records?: RecordsEdge;
}

interface Session {
  uid: string;
  name: string | null;
  email: string | null;
  actor?: ActorKind;
  client?: string | null;
  /** The account session at the issuer this session came from. */
  sid?: string;
}

const DEPLOY_KEY = 'Deploy key';

const historyLimit = (url: URL): number => {
  const n = Math.trunc(Number(url.searchParams.get('limit')));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 50;
};

const GITHUB_ACTOR: Actor = { kind: 'github', userId: null, client: null };

/** The holders whose pinned version differs between the saved registry and the new one. */
function changedPins(before: RegistryRecord | null, after: RegistryRecord): PinChange[] {
  const pin = (r: RegistryRecord | null) => new Map((r?.holders ?? []).map((h) => [h.holder, h.version ?? null]));
  const was = pin(before);
  const now = pin(after);
  const out: PinChange[] = [];
  for (const holder of new Set([...was.keys(), ...now.keys()])) {
    const from = was.get(holder) ?? null;
    const to = now.get(holder) ?? null;
    if (from !== to) out.push({ holder, from, to });
  }
  return out;
}

const actorOf = (s: Session): Actor => {
  const kind = s.actor ?? 'app';
  return { kind, userId: kind === 'app' ? s.uid : null, client: s.client ?? null };
};

interface SignIn {
  state: string;
  nonce: string;
  verifier: string;
  back: string;
}

const SESSION = 'versimo_session';
const SIGN_IN = 'versimo_signin';
const SIGN_IN_PURPOSE = 'signin';
const ID_TOKEN = 'versimo_id_token';
const LOGOUT = '/api/auth/logout';
const LOGOUT_BODY_MAX = 16 * 1024;
const EXPORT_HISTORY_MAX = 1_000_000;
const SESSION_TTL = 7 * 24 * 3600;
const SIGN_IN_TTL = 10 * 60;
const CALLBACK = '/app/callback';
const GITHUB_CALLBACK = '/app/github/callback';
const GITHUB_STATE_TTL = 15 * 60;
/** GitHub does not send a webhook payload over 25 MB. */
const GITHUB_WEBHOOK_BODY_MAX = 25 * 1024 * 1024;
const GITHUB_STATE_PURPOSE = 'github-state';
const GITHUB_PERSON = 'versimo_github';
const GITHUB_PERSON_TTL = 15 * 60;
const GITHUB_PERSON_PURPOSE = 'github-person';
const GITHUB_REPOS_FAILED = 'GitHub did not list the repositories. Try again later, or disconnect and connect again.';
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const POSTHOG_PURPOSE = 'posthog-key';
const AI_PURPOSE = 'anthropic-key';
const SLACK_PURPOSE = 'slack-webhook';
const REVIEW_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);
/** With less time than this left, a free model is not called. */
const MIN_CALL_MS = 3_000;
/** A push to an open pull request does not repeat the note that the credits are used up. */
const CREDIT_NOTE_ACTIONS = new Set(['opened', 'reopened', 'ready_for_review']);
/** The first day of this calendar month, UTC. */
const thisMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;
const today = () => new Date().toISOString().slice(0, 10);
/** A patch draft reads at most this many changed files. More than that is not a patch. */
const MAX_PATCH_SOURCE_FILES = 20;

/** Reads a request body up to `max` bytes, cancelling the stream as soon as it goes over. */
async function cappedBytes(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

async function cappedText(request: Request, max: number): Promise<string | null> {
  const bytes = await cappedBytes(request, max);
  return bytes && new TextDecoder().decode(bytes);
}

interface PatchJob {
  installationId: number;
  repo: string;
  module: string;
  failed: string;
  good: string;
  note: string;
  link: AiLink;
}

type PatchOutcome =
  | { kind: 'pr'; version: string; number: number; url: string }
  | { kind: 'none'; reason: string }
  | { kind: 'too-big' }
  | { kind: 'refused' };

interface GithubState {
  uid: string;
  project: string;
  /** The installation the person picked, when they have several. */
  installation?: number;
}

/** The person's own GitHub token, sealed in a short cookie so they can pick from what they can see. */
interface GithubPerson {
  uid: string;
  project: string;
  installation: number;
  token: string;
  exp: number;
}

const redirect = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
};

/** Only paths inside the app, so the return address cannot send someone off site. */
function safeBack(value: string | null): string {
  if (!value || !value.startsWith('/app') || value.startsWith('//') || value.includes('\\') || /\p{Cc}/u.test(value)) {
    return '/app';
  }
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Postgres text and jsonb cannot hold a NUL character or a lone surrogate.
const LONE_SURROGATE = /\p{Surrogate}/u;

function hasBadText(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === 'string') {
      if (value.includes('\0') || LONE_SURROGATE.test(value)) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (key.includes('\0') || LONE_SURROGATE.test(key)) return true;
        stack.push(item);
      }
    }
  }
  return false;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw new HttpError(400, 'Send a JSON object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'Send a JSON object');
  }
  if (hasBadText(value)) {
    throw new HttpError(400, 'Text cannot hold NUL characters or lone surrogates');
  }
  return value as Record<string, unknown>;
}

function projectName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 1 || name.length > 80) throw new HttpError(400, 'A project name is 1 to 80 characters');
  return name;
}

const KEY_PREFIX: Record<KeyKind, string> = { read: 'vrk_', deploy: 'vdk_' };
const KEY_ROUTE: Record<string, KeyKind> = { 'read-key': 'read', 'deploy-key': 'deploy' };
const isKey = (kind: KeyKind, value: string | undefined): value is string =>
  !!value && value.startsWith(KEY_PREFIX[kind]) && /^[A-Za-z0-9_-]{32,64}$/.test(value.slice(4));
const PLAN_PREFIX = 'plan-';
const PLAN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A plan id from a route, or a 404. */
function planId(value: string): string {
  if (!PLAN_ID.test(value)) throw new HttpError(404, 'Not found');
  return value;
}
const RECORD_FILE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;
const BADGE_FILE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.svg$/;
const RUNTIME_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'if-none-match',
  'access-control-expose-headers': 'etag',
};

const REGISTRY_CORS = {
  ...RUNTIME_CORS,
  'access-control-allow-headers': 'if-none-match, versimo-user-id',
  'access-control-expose-headers': 'etag, x-versimo-signature',
};

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const toRecord = (m: StoredModule): ModuleRecord => ({
  module: m.module,
  last: m.last,
  current: m.current,
  next: m.next,
  rollout: m.rollout,
  healthy: m.healthy,
  updatedAt: m.updatedAt,
  history: [],
});

const isStable = (v: string) => !/^[^+]*-/.test(v);

const fromRecord = (r: ModuleRecord): StoredModule => ({
  module: r.module,
  last: r.last,
  current: r.current,
  next: r.next,
  rollout: r.rollout,
  healthy: r.healthy,
  updatedAt: r.updatedAt,
  neverStale: false,
  neverStaleReason: null,
});

const MAX_NEVER_STALE_REASON = 200;
const DEFAULT_NEVER_STALE_REASON = 'Marked never stale';

export function createApp(deps: Deps) {
  const tell = (name: ProductEventName, action?: string) => {
    try {
      deps.product?.(name, action);
    } catch {
      // Analytics never changes the answer.
    }
  };
  const { store, config } = deps;
  const doFetch = deps.fetch ?? fetch;
  const changeSettings = deps.changeSettings ?? (async () => NO_CHANGE_RULES);
  const updates = createUpdates(deps.updates);
  const pictures = createPictures({ bucket: deps.updates?.bucket });
  const siteMap = createSiteMap({ bucket: deps.updates?.bucket });

  async function checkChange(projectId: string, input: object): Promise<void> {
    const missing = missingChangeFields(await changeSettings(projectId), input);
    if (missing.length) throw new HttpError(400, changeRefusal(missing));
  }
  const oidc = deps.oidc ?? createOidc(config.issuer, doFetch);

  function refused(error: unknown, headers: string[]): Response {
    logFailure('sign_in', error);
    return redirect('/app?signin=failed', headers);
  }

  async function session(request: Request): Promise<Session | null> {
    const s = await verify<Session>(readCookie(request, SESSION), config.sessionSecret);
    if (!s || typeof s.uid !== 'string' || !UUID.test(s.uid)) return null;
    if (s.sid !== undefined && typeof s.sid !== 'string') return null;
    if (!(await store.sessionActive(s.uid, s.sid))) return null;
    return s;
  }

  async function requireSession(request: Request): Promise<Session> {
    const s = await session(request);
    if (!s) throw new HttpError(401, 'Sign in first');
    // Cookies are SameSite=Lax. Checking Origin on writes closes the rest.
    if (request.method !== 'GET' && request.headers.get('origin') !== config.appOrigin) {
      throw new HttpError(403, 'Wrong origin');
    }
    return s;
  }

  async function login(url: URL): Promise<Response> {
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48);
    const back = safeBack(url.searchParams.get('return'));
    let target: URL;
    try {
      target = new URL((await oidc.endpoints()).authorize);
    } catch (error) {
      return refused(error, []);
    }
    target.search = new URLSearchParams({
      response_type: 'code',
      client_id: config.clientId,
      redirect_uri: config.appOrigin + CALLBACK,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: 'S256',
    }).toString();
    const signIn = await sign({ state, nonce, verifier, back } satisfies SignIn, config.sessionSecret, SIGN_IN_TTL, {
      purpose: SIGN_IN_PURPOSE,
    });
    return redirect(target.toString(), [cookie(SIGN_IN, signIn, CALLBACK, SIGN_IN_TTL)]);
  }

  /** Swaps the code for tokens, checks the ID token and reads the profile of the same subject. */
  async function identify(code: string, signIn: SignIn) {
    const endpoints = await oidc.endpoints();
    // client_secret_basic: both halves are form encoded before the base64 (RFC 6749, 2.3.1).
    const basic = btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`);
    const tokenResponse = await doFetch(endpoints.token, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.appOrigin + CALLBACK,
        code_verifier: signIn.verifier,
      }),
    });
    if (!tokenResponse.ok) throw new Error(`token-${tokenResponse.status}`);
    const tokens = (await tokenResponse.json()) as { access_token?: unknown; id_token?: unknown };
    const { subject, sid } = await oidc.identity(tokens.id_token, { clientId: config.clientId, nonce: signIn.nonce });
    if (typeof tokens.access_token !== 'string') throw new Error('access-token-missing');

    // The issuer keeps name and email out of the ID token, so they come from userinfo.
    const infoResponse = await doFetch(endpoints.userinfo, {
      redirect: 'manual',
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' },
    });
    if (!infoResponse.ok) throw new Error(`userinfo-${infoResponse.status}`);
    const info = (await infoResponse.json()) as {
      sub?: unknown;
      email?: unknown;
      email_verified?: unknown;
      name?: unknown;
    };
    if (info.sub !== subject) throw new Error('userinfo-subject');
    return {
      issuer: config.issuer,
      subject,
      email: info.email_verified === true && typeof info.email === 'string' ? info.email : null,
      name: typeof info.name === 'string' ? info.name : null,
      sid,
      idToken: tokens.id_token as string,
    };
  }

  async function callback(request: Request, url: URL): Promise<Response> {
    const clear = cookie(SIGN_IN, '', CALLBACK, 0);
    if (url.searchParams.get('error')) return redirect('/app?signin=cancelled', [clear]);
    const signIn = await verify<SignIn>(readCookie(request, SIGN_IN), config.sessionSecret, { purpose: SIGN_IN_PURPOSE });
    const code = url.searchParams.get('code');
    if (
      !signIn ||
      typeof signIn.state !== 'string' ||
      !signIn.state ||
      typeof signIn.nonce !== 'string' ||
      !signIn.nonce ||
      typeof signIn.verifier !== 'string' ||
      !signIn.verifier ||
      typeof signIn.back !== 'string' ||
      !code ||
      url.searchParams.get('state') !== signIn.state
    ) {
      return redirect('/app?signin=expired', [clear]);
    }

    let identity: Awaited<ReturnType<typeof identify>>;
    try {
      identity = await identify(code, signIn);
    } catch (error) {
      return refused(error, [clear]);
    }

    const { sid, idToken, ...profile } = identity;
    const user = await store.upsertUser(profile);
    const token = await sign(
      { uid: user.id, name: user.name, email: user.email, ...(sid ? { sid } : {}) } satisfies Session,
      config.sessionSecret,
      SESSION_TTL,
    );
    return redirect(safeBack(signIn.back), [
      clear,
      cookie(SESSION, token, '/', SESSION_TTL),
      // Sent back only on sign-out, where the issuer needs it as the hint.
      cookie(ID_TOKEN, idToken, LOGOUT, SESSION_TTL),
    ]);
  }

  /** Clears the Versimo cookies and names the issuer address that ends the account session, when there is one. */
  async function logout(request: Request): Promise<Response> {
    const hint = readCookie(request, ID_TOKEN);
    let next: string | null = null;
    if (hint) {
      try {
        const { endSession } = await oidc.endpoints();
        if (endSession) {
          const target = new URL(endSession);
          target.searchParams.set('id_token_hint', hint);
          target.searchParams.set('client_id', config.clientId);
          target.searchParams.set('post_logout_redirect_uri', `${config.appOrigin}/app`);
          next = target.toString();
        }
      } catch (error) {
        logFailure('sign_out', error);
      }
    }
    const res = json({ ok: true, next });
    res.headers.append('set-cookie', cookie(SESSION, '', '/', 0));
    res.headers.append('set-cookie', cookie(ID_TOKEN, '', LOGOUT, 0));
    return res;
  }

  /** OIDC Back-Channel Logout 1.0: the issuer posts a signed token when an account session ends. */
  async function backChannelLogout(request: Request): Promise<Response> {
    const invalid = () => json({ error: 'invalid_request' }, 400);
    const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded') return invalid();
    if (Number(request.headers.get('content-length') ?? 0) > LOGOUT_BODY_MAX) return invalid();
    const body = await cappedText(request, LOGOUT_BODY_MAX);
    if (body === null) return invalid();
    const tokens = new URLSearchParams(body).getAll('logout_token');
    if (tokens.length !== 1) return invalid();
    let ended: { sid: string; jti: string };
    try {
      ended = await oidc.logoutToken(tokens[0], { clientId: config.clientId });
    } catch (error) {
      logFailure('back_channel_logout', error);
      return invalid();
    }
    // The record outlives every session it could refuse.
    if (!(await store.endSession(ended.sid, ended.jti, SESSION_TTL))) return invalid();
    return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
  }

  /**
   * Lucasia ID asks here, with a signed token, to export, check or erase one person's data. The token is the proof,
   * so there is no session or Origin check, and nothing is read or changed before it verifies. A token acts once.
   * Every bad request gets the same plain 400.
   */
  async function accountData(request: Request): Promise<Response> {
    const invalid = () => json({ error: 'invalid_request' }, 400, { 'cache-control': 'no-store' });
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      return invalid();
    }
    if (Number(request.headers.get('content-length') ?? 0) > LOGOUT_BODY_MAX) return invalid();
    const text = await cappedText(request, LOGOUT_BODY_MAX);
    if (text === null) return invalid();
    const tokens = new URLSearchParams(text).getAll('account_data_token');
    if (tokens.length !== 1) return invalid();
    let ask: Awaited<ReturnType<Oidc['accountDataToken']>>;
    try {
      ask = await oidc.accountDataToken(tokens[0], { clientId: config.clientId });
    } catch (error) {
      logFailure('account_data', error);
      return invalid();
    }
    if (!(await store.useAccountDataToken(ask.jti, SESSION_TTL))) return invalid();
    const answer = (body: Record<string, unknown>) => json(body, 200, { 'cache-control': 'no-store' });
    const user = await store.findUser(config.issuer, ask.subject);
    if (!user) return answer({ status: 'none' });
    if (ask.action === 'check') return answer({ status: 'clear' });
    if (ask.action === 'erase') {
      const projects = await store.listProjects(user.id);
      const names = new Map<string, string[]>();
      for (const p of projects) {
        names.set(p.id, [
          ...(await store.listModules(p.id)).map((m) => m.module),
          ...(await store.listPlanRecords(p.id)).map((plan) => `${PLAN_PREFIX}${plan}`),
        ]);
      }
      for (const p of projects) await revokeKeys(user.id, p.id);
      for (const p of projects) await updates.deleteProject(p.id);
      await store.eraseUser(user.id);
      for (const [id, modules] of names) await purgeRecords(id, modules);
      return answer({ status: 'erased' });
    }
    const projects = [];
    for (const p of await store.listProjects(user.id)) {
      const github = await store.getGithub(user.id, p.id);
      const posthog = await store.getPosthog(user.id, p.id);
      const ai = await store.getAi(user.id, p.id);
      projects.push({
        ...p,
        github,
        // The sealed keys and key hashes stay out of the file: a person's own export is not a way to read them.
        posthog: posthog && { region: posthog.region, projectId: posthog.projectId },
        ai: ai && { quality: ai.quality },
        slack: (await store.getSlack(user.id, p.id)) !== null,
        aiInstructions: await store.getAiInstructions(user.id, p.id),
        reviewMemory: { lessons: await store.listLessons(user.id, p.id), settings: await store.memorySettings(p.id) },
        keys: {
          read: (await store.hasKey(user.id, p.id, 'read')) === true,
          deploy: (await store.hasKey(user.id, p.id, 'deploy')) === true,
        },
        modules: await store.listModules(p.id),
        registry: await store.getRegistry(p.id),
        planRecords: await Promise.all(
          (await store.listPlanRecords(p.id)).map(async (plan) => ({ plan, record: await store.getPlanRecord(p.id, plan) })),
        ),
        history: await store.listHistory(p.id, EXPORT_HISTORY_MAX),
        archiveRequests: await store.listArchiveRequests(p.id, EXPORT_HISTORY_MAX),
      });
    }
    const aiCredits = await store.listAiCredits(user.id);
    const supportTickets = await store.listSupportTickets(user.id, EXPORT_HISTORY_MAX);
    return answer({ status: 'ok', data: { user: { email: user.email, name: user.name }, projects, aiCredits, supportTickets } });
  }

  async function project(s: Session, id: string | undefined) {
    if (!id || !UUID.test(id)) throw new HttpError(404, 'No such project');
    const p = await store.getProject(s.uid, id);
    if (!p) throw new HttpError(404, 'No such project');
    return p;
  }

  async function createModule(s: Session, projectId: string, request: Request) {
    const input = await body(request);
    await checkChange(projectId, input);
    const now = new Date().toISOString();
    const record: ModuleRecord = {
      module: typeof input.module === 'string' ? input.module : '',
      last: typeof input.last === 'string' && input.last !== '' ? input.last : null,
      current: typeof input.current === 'string' ? input.current : '',
      next: null,
      rollout: 0,
      healthy: true,
      updatedAt: now,
    };
    const check = validateRecord(record);
    if (!check.ok) throw new HttpError(400, check.errors.join('. '));
    const entry: AuditEntry = {
      module: record.module,
      at: now,
      action: 'create',
      from: null,
      to: record.current,
      by: s.name ?? s.email,
    };
    const ok = await store.createModule(projectId, fromRecord(record), entry, actorOf(s));
    if (!ok) throw new HttpError(409, `A module called ${record.module} already exists`);
    await purgeRecords(projectId, [record.module]);
    const synced = await syncShares(s.uid, projectId, [fromRecord(record)]);
    tell('module_created', 'create');
    return json({ module: fromRecord(record), posthog: synced }, 201);
  }

  async function changeModule(s: Session, projectId: string, module: string, action: string, request: Request) {
    const input = await body(request);
    await checkChange(projectId, input);
    const by = s.name ?? s.email ?? undefined;
    const apply = (r: ModuleRecord): ModuleRecord => {
      switch (action) {
        case 'draft':
          if (typeof input.version !== 'string') throw new HttpError(400, 'version must be a string');
          return draftNext(r, input.version, { by, patch: input.patch === true });
        case 'promote':
          return promote(r, { by });
        case 'rollback':
          return rollback(r, { by });
        case 'rollout':
          if (typeof input.rollout !== 'number') throw new HttpError(400, 'Rollout must be an integer from 0 to 100');
          return setRollout(r, input.rollout, { by });
        default:
          throw new HttpError(404, 'Not found');
      }
    };
    let released: AuditEntry[] = [];
    const updated = await store.updateModule(
      projectId,
      module,
      (stored) => {
        const next = apply(toRecord(stored));
        const entries: AuditEntry[] = (next.history ?? []).map((h) => ({
          module,
          at: h.at,
          action: h.action,
          from: h.from,
          to: h.to,
          by: h.by ?? null,
        }));
        released = entries.filter((e) => e.action === 'promote' || e.action === 'rollback');
        return {
          record: { ...fromRecord(next), neverStale: stored.neverStale, neverStaleReason: stored.neverStaleReason },
          entries,
        };
      },
      actorOf(s),
    );
    if (!updated) throw new HttpError(404, 'No such module');
    await purgeRecords(projectId, [module]);
    await alertSlack(s.uid, projectId, released);
    tell('module_released', action);
    const posthog = await syncShares(s.uid, projectId, [updated]);
    if (action === 'rollback') {
      // A rollback asks for a patch draft on its own when the project has an AI key and a repository.
      const job = await patchJob(s.uid, projectId, module, typeof input.note === 'string' ? input.note : '');
      if (job) {
        const work = runPatch(job).catch((error) => {
          logFailure('ai_patch', error);
        });
        if (deps.waitUntil) deps.waitUntil(work);
        else await work;
        return json({ module: updated, posthog, patch: 'queued' });
      }
    }
    return json({ module: updated, posthog });
  }

  /** Posts releases and rollbacks to the project's Slack. A failure is logged and never undoes the change. */
  async function alertSlack(uid: string, projectId: string, entries: AuditEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const failed = (error: unknown) => logFailure('slack_alert', error);
    try {
      // Read before answering, while the database is open. Only the POSTs run after.
      const sealed = await store.getSlack(uid, projectId);
      if (!sealed) return;
      const url = await unseal(sealed, config.sessionSecret, SLACK_PURPOSE, config.kms);
      if (!url) throw new Error('slack-unreadable');
      const name = (await store.getProject(uid, projectId))?.name ?? '';
      const work = (async () => {
        for (const e of entries) {
          const did = e.action === 'promote' ? 'promoted' : 'rolled back';
          const text = `Versimo: ${name} / ${e.module} ${did} from ${e.from} to ${e.to} by ${e.by ?? 'unknown'}.`;
          await postSlack(url, slackText(text), doFetch);
        }
      })().catch(failed);
      if (deps.waitUntil) deps.waitUntil(work);
      else await work;
    } catch (error) {
      failed(error);
    }
  }

  async function slackProject(s: Session, projectId: string, projectTitle: string, request: Request): Promise<Response> {
    const method = request.method;
    const answer = (url: string) => json({ slack: { hint: url.slice(-4) } });
    if (method === 'DELETE') {
      await store.setSlack(s.uid, projectId, null);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET') {
      const sealed = await store.getSlack(s.uid, projectId);
      if (!sealed) return json({ slack: null });
      const url = await unseal(sealed, config.sessionSecret, SLACK_PURPOSE, config.kms);
      return url ? answer(url) : json({ slack: null, error: 'The saved webhook can no longer be read. Add it again.' });
    }
    if (method === 'PUT') {
      const url = (await body(request)).webhookUrl;
      if (!isSlackWebhook(url)) throw new HttpError(400, 'webhookUrl must be a Slack incoming webhook (https://hooks.slack.com/services/...)');
      try {
        await postSlack(url, slackText(`Versimo: alerts for ${projectTitle} will arrive here.`), doFetch);
      } catch {
        throw new HttpError(400, 'Slack did not accept a message on that webhook.');
      }
      await store.setSlack(s.uid, projectId, await seal(url, config.sessionSecret, SLACK_PURPOSE, config.kms));
      return answer(url);
    }
    throw new HttpError(405, 'Method not allowed');
  }

  async function aiInstructionsProject(s: Session, projectId: string, request: Request): Promise<Response> {
    const method = request.method;
    if (method === 'DELETE') {
      await store.setAiInstructions(s.uid, projectId, null);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET') return json({ instructions: await store.getAiInstructions(s.uid, projectId) });
    if (method === 'PUT') {
      const text = (await body(request)).instructions;
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'instructions must be some text. To remove them, send DELETE.');
      if ([...text.trim()].length > MAX_INSTRUCTIONS_CHARS) throw new HttpError(400, `instructions can be at most ${MAX_INSTRUCTIONS_CHARS} characters`);
      await store.setAiInstructions(s.uid, projectId, text.trim());
      return json({ instructions: text.trim() });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /**
   * The memory of the project's AI reviews: GET all of it, POST a lesson, PUT the settings, and PUT, DELETE
   * or POST an answer to one lesson.
   */
  async function memoryProject(s: Session, projectId: string, id: string | undefined, action: string | undefined, request: Request): Promise<Response> {
    const method = request.method;
    if (!config.reviewMemory && method !== 'GET' && method !== 'DELETE') throw new HttpError(503, 'The release check memory is not open yet');
    const by = s.name ?? s.email;
    const words = (input: Record<string, unknown>): LessonWords => {
      const read = lessonWords(input);
      if ('error' in read) throw new HttpError(400, read.error);
      return read;
    };
    // The linked repository, and what GitHub says about it now. Null when none is linked.
    const linked = async (): Promise<{ link: LinkedRepo; repo: LessonRepo } | null> => {
      const link = config.github ? await store.getGithub(s.uid, projectId) : null;
      if (!link?.repo) return null;
      try {
        return { link: { ...link, repo: link.repo }, repo: await github().repository(link.installationId, link.repo) };
      } catch (error) {
        logFailure('ai_review_memory_repo', error);
        throw new HttpError(502, 'Could not reach GitHub. Try again.');
      }
    };
    const full = () => new HttpError(409, `The memory holds up to ${MAX_LIVE_LESSONS} lessons. Delete one first.`);
    if (!id) {
      if (method === 'GET') {
        return json({ lessons: await store.listLessons(s.uid, projectId), settings: await store.memorySettings(projectId) });
      }
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const given = words(await body(request));
      const about = await linked();
      if (!about) throw new HttpError(409, 'Connect a repository first. Every lesson belongs to one.');
      const lesson = await store.addLesson(s.uid, projectId, given, about.link, about.repo, by);
      if (lesson === 'full') throw full();
      if (lesson === 'moved') throw new HttpError(409, 'The repository was changed just now. Try again.');
      if (!lesson) throw new HttpError(404, 'No such project');
      return json({ lesson }, 201);
    }
    if (id === 'settings' && !action) {
      if (method !== 'PUT') throw new HttpError(405, 'Method not allowed');
      const settings = memorySettings(await body(request));
      if ('error' in settings) throw new HttpError(400, settings.error);
      if (!(await store.setMemorySettings(s.uid, projectId, settings))) throw new HttpError(404, 'No such project');
      return json({ settings });
    }
    if (!UUID.test(id)) throw new HttpError(404, 'No such lesson');
    if (action === 'answer') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const input = await body(request);
      const { answer } = input;
      if (answer !== 'yes' && answer !== 'no' && answer !== 'auto' && answer !== 'amend') {
        throw new HttpError(400, 'answer must be yes, no, auto or amend');
      }
      const given: LessonAnswer = answer === 'amend' ? { answer, words: words(input) } : { answer };
      const lesson = await store.answerLesson(s.uid, projectId, id, given, answer === 'amend' ? ((await linked())?.repo ?? null) : null, by);
      if (lesson === 'full') throw full();
      if (!lesson) throw new HttpError(404, 'No lesson is waiting for this answer');
      return json({ lesson });
    }
    if (action) throw new HttpError(404, 'Not found');
    if (method === 'PUT') {
      const lesson = await store.editLesson(s.uid, projectId, id, words(await body(request)), (await linked())?.repo ?? null, by);
      if (!lesson) throw new HttpError(404, 'No such lesson in force');
      return json({ lesson });
    }
    if (method === 'DELETE') {
      if (!(await store.deleteLesson(s.uid, projectId, id))) throw new HttpError(404, 'No such lesson');
      return new Response(null, { status: 204 });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /** The project's PostHog with its key opened, 'off' when not connected, null when the key cannot be opened. */
  async function posthogLink(uid: string, projectId: string): Promise<PosthogLink | null | 'off'> {
    const stored = await store.getPosthog(uid, projectId);
    if (!stored) return 'off';
    const apiKey = await unseal(stored.sealedKey, config.sessionSecret, POSTHOG_PURPOSE, config.kms);
    return apiKey ? { region: stored.region, projectId: stored.projectId, apiKey } : null;
  }

  /**
   * Writes each module's share to its PostHog flag. A PostHog failure never
   * undoes the change: the module is saved, and the answer says 'failed'.
   */
  async function syncShares(uid: string, projectId: string, modules: StoredModule[]): Promise<SyncResult> {
    const link = await posthogLink(uid, projectId);
    if (link === 'off') return 'off';
    if (!link) return 'failed';
    const client = posthog(link, doFetch);
    try {
      for (const m of modules) await client.setShare(m.module, m.rollout);
      return 'synced';
    } catch (error) {
      logFailure('posthog_sync', error);
      return 'failed';
    }
  }

  async function keyProject(s: Session, projectId: string, kind: KeyKind, method: string): Promise<Response> {
    const field = kind === 'read' ? 'readKey' : 'deployKey';
    if (method === 'GET') return json({ [field]: Boolean(await store.hasKey(s.uid, projectId, kind)) });
    if (method === 'POST') {
      // A new key replaces the old one. Only its hash is kept, so it is shown this one time.
      const key = `${KEY_PREFIX[kind]}${randomToken(32)}`;
      await store.setKey(s.uid, projectId, kind, await sha256(key));
      return json({ [field]: key }, 201);
    }
    if (method === 'DELETE') {
      await store.setKey(s.uid, projectId, kind, null);
      return new Response(null, { status: 204 });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /**
   * CI changes modules with the project's deploy key, sent as a bearer token.
   * Changes go through the same rules and history as the app, by "Deploy key",
   * with the CLI or MCP and its client label when the caller names itself.
   */
  async function deploy(request: Request, parts: string[]): Promise<Response> {
    const key = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const owner = isKey('deploy', key) ? await store.projectForKey('deploy', await sha256(key)) : null;
    if (!owner) throw new HttpError(401, 'Send a valid deploy key');
    const actor = deployActor(request, owner);
    const [, , collection, moduleName, action, extra] = parts;
    if (collection === 'history' && !moduleName && request.method === 'GET') {
      return json({ history: await store.listHistory(owner.projectId, historyLimit(new URL(request.url))) });
    }
    if (collection === 'settings' && !moduleName && request.method === 'GET') {
      return json({ changeRequest: await changeSettings(owner.projectId) });
    }
    if (collection === 'stale' && !moduleName && request.method === 'GET') {
      const raw = new URL(request.url).searchParams.get('days');
      if (raw !== null && !/^\d+$/.test(raw)) throw new HttpError(400, 'days must be a whole number from 1 to 365');
      const days = raw === null ? 30 : Number(raw);
      if (days < 1 || days > 365) throw new HttpError(400, 'days must be a whole number from 1 to 365');
      return json({ stale: await store.staleSlots(owner.projectId, days) });
    }
    if (collection === 'registry' && !moduleName) {
      if (request.method === 'GET') {
        const registry = await store.getRegistry(owner.projectId);
        if (!registry) throw new HttpError(404, 'No registry saved');
        return json({ registry });
      }
      if (request.method === 'PUT') return putRegistry(actor, owner.projectId, request);
    }
    if (collection === 'plans' && moduleName && !action) {
      if (request.method === 'GET') {
        const record = await store.getPlanRecord(owner.projectId, planId(moduleName));
        if (!record) throw new HttpError(404, 'No record saved for that plan');
        return json({ record });
      }
      if (request.method === 'PUT') return putPlanRecord(actor, owner.projectId, planId(moduleName), request);
    }
    if (collection === 'plans' && !moduleName && request.method === 'GET') {
      return json({ plans: await store.listPlanRecords(owner.projectId) });
    }
    if (collection === 'assets' && moduleName && !action) {
      if (moduleName === 'missing' && request.method === 'POST') return updates.missingAssets(owner.projectId, await body(request));
      if (request.method === 'PUT') return updates.putAsset(owner.projectId, moduleName, request);
    }
    if (collection === 'bundles' && moduleName && !action && request.method === 'POST') {
      const input = await body(request);
      await checkChange(owner.projectId, input);
      return updates.publishBundle(owner.projectId, await store.listModules(owner.projectId), moduleName, input, actorOf(actor));
    }
    if (collection === 'pictures' && moduleName && action && !extra && request.method === 'PUT') {
      return pictures.put(owner.projectId, () => store.listModules(owner.projectId), moduleName, action, request);
    }
    if (collection === 'pages' && !moduleName && request.method === 'PUT') {
      return siteMap.put(owner.projectId, () => store.listModules(owner.projectId), request, (input) => checkChange(owner.projectId, input));
    }
    if (collection !== 'modules' || extra) throw new HttpError(404, 'Not found');
    if (!moduleName && request.method === 'GET') return json({ modules: await store.listModules(owner.projectId) });
    if (!moduleName && request.method === 'POST') return createModule(actor, owner.projectId, request);
    if (moduleName && action && request.method === 'POST') {
      return changeModule(actor, owner.projectId, moduleName, action, request);
    }
    throw new HttpError(404, 'Not found');
  }

  /**
   * Replaces the project's registry. A holder `version` pins every user, so this is a release change and
   * carries the project's required change fields like any other. They travel next to the record's keys
   * and are taken off before the record is checked and saved.
   */
  async function putRegistry(s: Session, projectId: string, request: Request): Promise<Response> {
    const input = await body(request);
    await checkChange(projectId, input);
    const record = Object.fromEntries(Object.entries(input).filter(([k]) => !(CHANGE_FIELDS as readonly string[]).includes(k)));
    const result = validateRegistry(record);
    if (!result.ok) throw new HttpError(400, result.errors.join('; '));
    const saved = record as unknown as RegistryRecord;
    const entry: AuditEntry = {
      module: `registry:${saved.registry}`,
      at: new Date().toISOString(),
      action: 'registry',
      from: null,
      to: null,
      by: s.name ?? s.email,
    };
    const change = changeFields(input);
    await store.setRegistry(projectId, saved, {
      entry,
      actor: actorOf(s),
      detail: (before) => ({ change, pins: changedPins(before, saved) }),
    });
    return json({ registry: record });
  }

  /**
   * Replaces one plan's record. It has the shape of a registry record and is named plan-<plan id>. It is
   * served at /api/records/<read key>/plan-<plan id>.json, so a change shows at once in this app and
   * within the edge cache time elsewhere, with no deploy. Like a registry save it is a release change and
   * carries the project's required change fields.
   */
  async function putPlanRecord(s: Session, projectId: string, plan: string, request: Request): Promise<Response> {
    const input = await body(request);
    await checkChange(projectId, input);
    const record = Object.fromEntries(Object.entries(input).filter(([k]) => !(CHANGE_FIELDS as readonly string[]).includes(k)));
    const result = validateRegistry(record);
    if (!result.ok) throw new HttpError(400, result.errors.join('; '));
    const saved = record as unknown as RegistryRecord;
    if (saved.registry !== `plan-${plan}`) throw new HttpError(400, `registry must be plan-${plan} for this plan`);
    const entry: AuditEntry = {
      module: `registry:${saved.registry}`,
      at: new Date().toISOString(),
      action: 'registry',
      from: null,
      to: null,
      by: s.name ?? s.email,
    };
    const change = changeFields(input);
    await store.setPlanRecord(projectId, plan, saved, {
      entry,
      actor: actorOf(s),
      detail: (before) => ({ change, pins: changedPins(before, saved) }),
    });
    await purgeRecords(projectId, [saved.registry]);
    return json({ record });
  }

  /**
   * The project's registry for an app holding the read key. With no raw flag the answer has every
   * holder filled for one user, from ?user= or the versimo-user-id header, with the same bucketing
   * as the router, and is private to the caller. The raw route sends the saved record unchanged for
   * native apps that fill it themselves with available. Both carry x-versimo-signature when the
   * update signing key is set.
   */
  async function publicRegistry(request: Request, file: string | undefined, raw = false): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...REGISTRY_CORS, 'access-control-max-age': '86400' } });
    }
    const missing = () => json({ error: 'Not found' }, 404, REGISTRY_CORS);
    const key = raw ? file : file?.endsWith('.json') ? file.slice(0, -5) : undefined;
    if (!isKey('read', key)) return missing();
    const owner = await store.projectForKey('read', await sha256(key));
    if (!owner) return missing();
    const registry = await store.getRegistry(owner.projectId);
    if (!registry) return missing();
    let text: string;
    let cacheControl: string;
    let vary: string | undefined;
    if (raw) {
      text = JSON.stringify(registry);
      cacheControl = 'public, max-age=15';
    } else {
      const url = new URL(request.url);
      const user = url.searchParams.get('user') ?? request.headers.get('versimo-user-id') ?? '';
      if (user.length > 128 || [...user].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
        return json({ error: 'user must be at most 128 printable characters' }, 400, REGISTRY_CORS);
      }
      const path = url.searchParams.get('path');
      const answer: Record<string, unknown> = {
        registry: registry.registry,
        updatedAt: registry.updatedAt,
        routes: registry.routes,
        holders: resolveRegistry(registry, await store.listModules(owner.projectId), user ? { userId: user } : {}),
      };
      if (path !== null) answer.match = matchRoute(registry, path);
      text = JSON.stringify(answer);
      cacheControl = 'private, max-age=15';
      vary = 'versimo-user-id';
    }
    const headers: Record<string, string> = {
      ...REGISTRY_CORS,
      etag: `"${await sha256(text)}"`,
      'cache-control': cacheControl,
      ...(vary ? { vary } : {}),
    };
    const pem = deps.updates?.signingKey;
    if (pem) {
      try {
        headers['x-versimo-signature'] = await signBody(pem, text);
      } catch (error) {
        logFailure('registry_sign', error);
      }
    }
    const sent = sentEtags(request);
    if (sent.includes(headers.etag!) || sent.includes('*')) return new Response(null, { status: 304, headers });
    return new Response(text, { headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
  }

  function deployActor(request: Request, owner: KeyOwner): Session {
    const kind = request.headers.get('x-versimo-actor');
    const client = request.headers.get('x-versimo-client');
    if (!kind && client !== null) throw new HttpError(400, 'Send x-versimo-actor with x-versimo-client');
    if (!kind) return { uid: owner.ownerId, name: DEPLOY_KEY, email: null, actor: 'deploy' };
    if (kind !== 'cli' && kind !== 'mcp') throw new HttpError(400, 'x-versimo-actor must be cli or mcp');
    if (client !== null && !isClientLabel(client)) throw new HttpError(400, 'x-versimo-client must be letters, digits, dots, dashes or underscores');
    if (kind === 'mcp' && client === null) throw new HttpError(400, 'Send the MCP client as x-versimo-client, for example Claude-CLI-ab12cd');
    return { uid: owner.ownerId, name: DEPLOY_KEY, email: null, actor: kind, client };
  }

  /** One module's record for an app holding the project's read key. Every miss is the same 404. */
  async function publicRecord(key: string | undefined, file: string | undefined): Promise<Response> {
    const missing = () => json({ error: 'Not found' }, 404, { 'access-control-allow-origin': '*' });
    const slug = file?.match(RECORD_FILE)?.[1];
    if (!isKey('read', key) || !slug) return missing();
    const owner = await store.projectForKey('read', await sha256(key));
    if (!owner) return missing();
    const edge = deps.records;
    const cacheKey = new Request(recordCacheUrl(config.appOrigin, owner.projectId, slug), { method: 'GET' });
    const answer = (body: string, signature: string | null, state: 'hit' | 'miss' | null) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=15',
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'x-versimo-signature, x-versimo-edge',
      };
      if (signature) headers['x-versimo-signature'] = signature;
      if (state) headers['x-versimo-edge'] = state;
      return new Response(body, { headers });
    };
    const cached = await edge?.cache.match(cacheKey);
    if (cached) return answer(await cached.text(), cached.headers.get('x-versimo-signature'), 'hit');
    const found = (await store.listModules(owner.projectId)).find((m) => m.module === slug);
    // A module of that name wins. Otherwise plan-<plan id> is that plan's record, in the shape it was saved.
    const plan = !found && slug.startsWith(PLAN_PREFIX) ? await store.getPlanRecord(owner.projectId, slug.slice(PLAN_PREFIX.length)) : null;
    if (!found && !plan) return missing();
    const body = JSON.stringify(found ? toRecord(found) : plan);
    if (!edge) return answer(body, null, null);
    // A set but unusable signing key must not take record reads down: log it and serve the record unsigned.
    let signature: string | null = null;
    if (edge.signingKey) {
      try {
        signature = await signBody(edge.signingKey, body);
      } catch (error) {
        logFailure('record_sign', error);
      }
    }
    const stored = new Response(body, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${RECORD_EDGE_TTL}, s-maxage=${RECORD_EDGE_TTL}`,
        ...(signature ? { 'x-versimo-signature': signature } : {}),
      },
    });
    const put = edge.cache.put(cacheKey, stored).catch((error) => logFailure('record_edge_put', error));
    if (deps.waitUntil) deps.waitUntil(put);
    else await put;
    return answer(body, signature, 'miss');
  }

  /**
   * Stops apps and CI before a project's files are deleted. The rows stay until the files are gone, so a delete
   * that fails part way can be asked for again and still knows which files to remove.
   */
  async function revokeKeys(ownerId: string, projectId: string): Promise<void> {
    await store.setKey(ownerId, projectId, 'read', null);
    await store.setKey(ownerId, projectId, 'deploy', null);
  }

  /** Clears the edge copy of these modules, here and through the global purge hook. A failure is logged and never undoes the change. */
  async function purgeRecords(projectId: string, modules: string[]): Promise<void> {
    const edge = deps.records;
    if (!edge || modules.length === 0) return;
    const urls = modules.map((m) => recordCacheUrl(config.appOrigin, projectId, m));
    const work = Promise.all([
      ...urls.map((u) => edge.cache.delete?.(new Request(u, { method: 'GET' }))),
      edge.purge?.(urls),
    ]).then(
      () => undefined,
      (error) => logFailure('record_edge_purge', error),
    );
    if (deps.waitUntil) deps.waitUntil(work);
    else await work;
  }

  /** Every module of the project in one runtime file, for an app holding the read key. Sends 304 when the ETag matches. */
  async function publicRuntime(request: Request, file: string | undefined): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...RUNTIME_CORS, 'access-control-max-age': '86400' } });
    }
    const missing = () => json({ error: 'Not found' }, 404, RUNTIME_CORS);
    const key = file?.endsWith('.json') ? file.slice(0, -5) : undefined;
    if (!isKey('read', key)) return missing();
    const owner = await store.projectForKey('read', await sha256(key));
    if (!owner) return missing();
    const appId = (await sha256(owner.projectId)).slice(0, 16);
    const body = JSON.stringify(buildRuntimeFile(appId, await store.listModules(owner.projectId)));
    const headers = { ...RUNTIME_CORS, etag: `"${await sha256(body)}"`, 'cache-control': 'public, max-age=15' };
    const sent = sentEtags(request);
    if (sent.includes(headers.etag) || sent.includes('*')) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
  }

  /** The expo-updates manifest of one module, or one of its assets, for an app holding the read key. */
  async function publicUpdate(request: Request, kind: string, key: string | undefined, name: string): Promise<Response> {
    const owner = isKey('read', key) ? await store.projectForKey('read', await sha256(key)) : null;
    if (!owner) return json({ error: 'Not found' }, 404);
    if (kind === 'update-assets') return updates.asset(request, owner.projectId, name);
    const found = (await store.listModules(owner.projectId)).find((m) => m.module === name);
    if (!found) return json({ error: 'Not found' }, 404);
    const servedSince = (version: string) => store.servedSince(owner.projectId, name, version);
    return updates.manifest(request, key!, toRecord(found), owner.projectId, servedSince);
  }

  /** A status badge for a README. Same read key as the records. Unknown keys and modules get a grey badge, not an error. */
  async function publicBadge(key: string | undefined, file: string | undefined): Promise<Response> {
    const svg = (body: string, maxAge: number) =>
      new Response(body, {
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': `public, max-age=${maxAge}`,
          'access-control-allow-origin': '*',
        },
      });
    const slug = file?.match(BADGE_FILE)?.[1];
    if (!isKey('read', key) || !slug) return svg(UNKNOWN_BADGE, 60);
    const owner = await store.projectForKey('read', await sha256(key));
    const found = owner ? (await store.listModules(owner.projectId)).find((m) => m.module === slug) : undefined;
    if (!found) return svg(UNKNOWN_BADGE, 60);
    const t = badgeText(toRecord(found));
    return svg(badgeSvg(t.label, t.value, t.colour), 60);
  }

  /** Marks a module never stale, or clears it, without changing its versions, rollout or updated date. */
  async function neverStale(s: Session, projectId: string, module: string, request: Request): Promise<Response> {
    const input = await body(request);
    if (typeof input.neverStale !== 'boolean') throw new HttpError(400, 'neverStale must be true or false');
    let reason: string | null = null;
    if (input.neverStale) {
      if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
        throw new HttpError(400, 'reason must be text');
      }
      const trimmed = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (trimmed.length > MAX_NEVER_STALE_REASON) {
        throw new HttpError(400, `reason must be at most ${MAX_NEVER_STALE_REASON} characters`);
      }
      reason = trimmed || DEFAULT_NEVER_STALE_REASON;
    } else if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
      throw new HttpError(400, 'reason must be text');
    }
    const updated = await store.updateModule(
      projectId,
      module,
      (stored) => ({ record: { ...stored, neverStale: input.neverStale as boolean, neverStaleReason: reason }, entries: [] }),
      actorOf(s),
    );
    if (!updated) throw new HttpError(404, 'No such module');
    return json({ module: updated });
  }

  async function posthogProject(s: Session, projectId: string, request: Request): Promise<Response> {
    const method = request.method;
    if (method === 'DELETE') {
      // The flags stay in PostHog. Apps keep the last share they read until someone changes it there.
      await store.setPosthog(s.uid, projectId, null);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET') {
      const link = await posthogLink(s.uid, projectId);
      if (link === 'off') return json({ posthog: null });
      if (!link) return json({ posthog: null, error: 'The saved PostHog key can no longer be read. Connect again.' });
      return json({ posthog: { region: link.region, projectId: link.projectId, keyHint: keyHint(link.apiKey) } });
    }
    if (method === 'PUT') {
      const input = await body(request);
      const region = input.region;
      const phProject = Number(input.projectId);
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      if (!isRegion(region)) throw new HttpError(400, 'region must be eu or us');
      if (!Number.isSafeInteger(phProject) || phProject <= 0) throw new HttpError(400, 'projectId must be the PostHog project number');
      if (apiKey.length < 10 || apiKey.length > 200 || /\s/.test(apiKey)) throw new HttpError(400, 'apiKey must be a PostHog personal API key');
      const link: PosthogLink = { region, projectId: phProject, apiKey };
      let accepted: boolean;
      try {
        accepted = await posthog(link, doFetch).check();
      } catch {
        accepted = false;
      }
      if (!accepted) {
        throw new HttpError(400, 'PostHog did not accept that key for this project. It needs feature flag read and write.');
      }
      await store.setPosthog(s.uid, projectId, {
        region,
        projectId: phProject,
        sealedKey: await seal(apiKey, config.sessionSecret, POSTHOG_PURPOSE, config.kms),
      });
      const synced = await syncShares(s.uid, projectId, await store.listModules(projectId));
      return json({ posthog: { region, projectId: phProject, keyHint: keyHint(apiKey) }, synced });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /** The limits of the person's plan: the free plan's when plan limits are not wired in. */
  async function limitsOf(uid: string): Promise<PlanLimits> {
    return deps.planLimits ? deps.planLimits(uid) : FREE_PLAN_LIMITS;
  }

  /** This month's free credits, or undefined while they are switched off. */
  async function creditsOf(uid: string) {
    if (!config.aiCredits) return undefined;
    const month = thisMonth();
    const used = (await store.listAiCredits(uid)).find((c) => c.month === month)?.used ?? 0;
    const { aiCreditsPerMonth: monthly } = await limitsOf(uid);
    return { monthly, used, left: Math.max(monthly - used, 0) };
  }

  /** The project's AI review: the customer's own Anthropic key, shown back only as a hint, or free credits. */
  async function aiProject(s: Session, projectId: string, request: Request): Promise<Response> {
    const method = request.method;
    const qualities = Object.fromEntries(
      (Object.keys(QUALITIES) as Quality[]).map((q) => [q, { credits: creditCost('review', q), fixCredits: creditCost('fix', q) }]),
    );
    if (method === 'DELETE') {
      await store.setAi(s.uid, projectId, null);
      return new Response(null, { status: 204 });
    }
    const onCredits = { quality: 'fast', keyHint: null, ownKey: false };
    if (method === 'GET') {
      const stored = await store.getAi(s.uid, projectId);
      const credits = await creditsOf(s.uid);
      if (!stored?.sealedKey) return json({ ai: stored && credits ? onCredits : null, qualities, credits });
      const apiKey = await unseal(stored.sealedKey, config.sessionSecret, AI_PURPOSE, config.kms);
      if (!apiKey) return json({ ai: null, qualities, credits, error: 'The saved key can no longer be read. Add it again.' });
      return json({ ai: { quality: stored.quality, keyHint: keyHint(apiKey), ownKey: true }, qualities, credits });
    }
    if (method === 'PUT') {
      const input = await body(request);
      const quality = input.quality;
      if (!isQuality(quality)) throw new HttpError(400, 'quality must be fast, balanced or best');
      const given = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      let apiKey = given;
      if (!given) {
        // Only the quality changes. The saved key stays.
        const stored = await store.getAi(s.uid, projectId);
        if (!stored?.sealedKey && config.aiCredits) {
          if (quality !== 'fast') throw new HttpError(400, 'Free credits run at fast quality. Add your Anthropic API key for balanced or best.');
          await store.setAi(s.uid, projectId, { quality, sealedKey: null });
          return json({ ai: onCredits, qualities, credits: await creditsOf(s.uid) });
        }
        const saved = stored?.sealedKey ? await unseal(stored.sealedKey, config.sessionSecret, AI_PURPOSE, config.kms) : null;
        if (!saved) throw new HttpError(400, 'Add your Anthropic API key');
        apiKey = saved;
      } else {
        if (!/^sk-ant-[A-Za-z0-9_-]{20,200}$/.test(given)) throw new HttpError(400, 'apiKey must be an Anthropic API key (sk-ant-...)');
        let accepted: boolean;
        try {
          accepted = await checkAnthropicKey(given, doFetch);
        } catch {
          throw new HttpError(502, 'Could not reach Anthropic to check the key. Try again.');
        }
        if (!accepted) throw new HttpError(400, 'Anthropic did not accept that key.');
      }
      await store.setAi(s.uid, projectId, { quality, sealedKey: await seal(apiKey, config.sessionSecret, AI_PURPOSE, config.kms) });
      return json({ ai: { quality, keyHint: keyHint(apiKey), ownKey: true }, qualities });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /**
   * What the project's own settings say is wrong. It calls no outside service, only the KMS to open a
   * sealed value. A failed read fails the whole request, so a report never looks complete with a part missing.
   */
  async function setupCheck(s: Session, projectId: string, request: Request): Promise<Response> {
    if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const opens = async (sealed: string, purpose: string) =>
      (await unseal(sealed, config.sessionSecret, purpose, config.kms)) !== null;
    const [github, ai, credits, posthogKey, slack, modules, readKey] = await Promise.all([
      store.getGithub(s.uid, projectId),
      store.getAi(s.uid, projectId).then(async (stored) => {
        if (!stored) return 'off' as const;
        if (!stored.sealedKey) return 'credits' as const;
        return (await opens(stored.sealedKey, AI_PURPOSE)) ? ('own-key' as const) : ('own-key-unreadable' as const);
      }),
      creditsOf(s.uid),
      posthogLink(s.uid, projectId),
      store.getSlack(s.uid, projectId).then(async (sealed) => ({
        unreadable: sealed !== null && !(await opens(sealed, SLACK_PURPOSE)),
      })),
      store.listModules(projectId),
      store.hasKey(s.uid, projectId, 'read'),
    ]);
    const findings = checkSetup({
      github,
      ai,
      credits,
      posthogUnreadable: posthogKey === null,
      slackUnreadable: slack.unreadable,
      modules,
      readKey: readKey === true,
    });
    return json({ findings, checkedAt: new Date().toISOString() });
  }

  /** Requests for history older than the plan keeps online. Everyone is on the free plan until plans are stored. */
  async function archiveRequests(s: Session, projectId: string, request: Request): Promise<Response> {
    const plan: Plan = 'free';
    const responseHours = RESPONSE_HOURS[plan];
    if (request.method === 'GET') {
      const requests = await store.listArchiveRequests(projectId, historyLimit(new URL(request.url)));
      return json({ requests, plan, responseHours });
    }
    if (request.method === 'POST') {
      const checked = archiveRequest(await body(request), s.uid, plan, new Date());
      if (typeof checked === 'string') throw new HttpError(400, checked);
      return json({ request: await store.createArchiveRequest(projectId, checked), plan, responseHours }, 201);
    }
    throw new HttpError(405, 'Method not allowed');
  }

  /** Adds the project's saved review instructions and its memory to a link. */
  async function withProject(link: AiLink, projectId: string): Promise<AiLink & { projectId: string }> {
    const instructions = await store.aiInstructionsForProject(projectId);
    const lessons = await store.liveLessons(projectId).catch((error: unknown) => {
      // A review without its memory is better than none.
      logFailure('ai_review_memory', error);
      return [];
    });
    return { ...link, projectId, ...(instructions ? { instructions } : {}), lessons };
  }

  /**
   * The own key of the first connected project that has one, otherwise free credits for the first that
   * asked for them. Read before answering. Patch drafts can run on a free model of their own.
   */
  async function reviewKey(projectIds: string[], use: 'review' | 'patch' = 'review'): Promise<(AiLink & { projectId: string }) | null> {
    let free: (AiLink & { projectId: string }) | null = null;
    for (const id of projectIds) {
      const stored = await store.aiForProject(id);
      if (!stored) continue;
      if (stored.sealedKey) {
        const apiKey = await unseal(stored.sealedKey, config.sessionSecret, AI_PURPOSE, config.kms);
        if (apiKey) return withProject({ quality: stored.quality, apiKey }, id);
      } else if (config.aiCredits) {
        const model = (use === 'patch' && config.aiCredits.patchModel) || config.aiCredits.model;
        free ??= await withProject({ quality: 'fast', free: { ownerId: stored.ownerId, model } }, id);
      }
    }
    return free;
  }

  /**
   * Makes one model call. A free call first takes a credit and reserves the most it can cost from today's
   * cap, then settles to what it did cost. A failed call gives the credit back and keeps the reservation.
   * With none left, or on a timeout, it returns why instead of a result. `mayUseBackup` false keeps the call
   * from the backup provider.
   */
  async function onCredit<T>(
    link: AiLink,
    started: number,
    units: (model: FreeModel) => number,
    call: (link: AiLink, spent?: Spent) => Promise<T>,
    mayUseBackup = true,
  ): Promise<{ result: T } | { used: boolean } | { slow: true } | { unavailable: true }> {
    if (!link.free || !config.aiCredits) return { result: await call(link) };
    const { ownerId, model } = link.free;
    const { dailyCap } = config.aiCredits;
    const backup = mayUseBackup ? config.aiCredits.backup : undefined;
    const month = thisMonth();
    const day = today();
    const timeLeft = () => started + FREE_TIMEOUT_MS - Date.now();
    if (timeLeft() < MIN_CALL_MS) return { unavailable: true };
    const timed = (on: FreeModel): AiLink => ({
      quality: 'fast',
      free: { ownerId, backup: on === backup, model: { units: on.units, run: (request) => on.run({ ...request, timeoutMs: Math.max(timeLeft(), 0) }) } },
    });
    const monthly = (await limitsOf(ownerId)).aiCreditsPerMonth;
    const take = (neurons: number, cap: number) => store.takeAiCredit(ownerId, month, monthly, day, neurons, cap);
    const onBackup = async (other: FreeModel) => {
      try {
        return { result: await call(timed(other)) };
      } catch (error) {
        console.error(`backup AI failed: ${error instanceof Error ? error.message : 'unknown'}`);
        await store.returnAiCredit(ownerId, month);
        return { unavailable: true as const };
      }
    };
    const reserved = units(model);
    if (!(await take(reserved, Math.min(dailyCap, FREE_NEURONS_PER_DAY)))) {
      // The backup costs no neurons, so only the person's own limit applies to it.
      if (backup && (await take(0, 2 ** 31 - 1))) return onBackup(backup);
      return { used: (await creditsOf(ownerId))?.left === 0 };
    }
    let cost = reserved;
    try {
      return { result: await call(timed(model), (n) => (cost = n)) };
    } catch (error) {
      if (backup && timeLeft() >= MIN_CALL_MS) return await onBackup(backup);
      if (error instanceof FreeTimeout) return { slow: true };
      await store.returnAiCredit(ownerId, month);
      throw error;
    } finally {
      if (cost !== reserved) await store.settleAiUnits(day, cost - reserved);
    }
  }

  /**
   * Whether the pull request's author can push to the repo. Always asked of GitHub, never trusted from
   * author_association.
   */
  async function fromTeam(installationId: number, repo: string, pull: any): Promise<boolean> {
    const login = pull.user?.login;
    if (typeof login !== 'string' || !login) return false;
    try {
      return (await github().permission(installationId, repo, login)) !== 'none';
    } catch (error) {
      logFailure('ai_review_author', error);
      return false;
    }
  }

  /** What the repository says about itself. A review goes ahead without it when GitHub does not answer. */
  async function repoGuide(installationId: number, repo: string): Promise<Guide> {
    try {
      const files = await github().defaultBranchFiles(installationId, repo, [...REVIEW_GUIDE_PATHS, ...AGENT_GUIDE_PATHS], MAX_GUIDE_BYTES);
      const agent = files.find((f) => (AGENT_GUIDE_PATHS as readonly string[]).includes(f.path) && f.text.trim());
      return files.filter((f) => (REVIEW_GUIDE_PATHS as readonly string[]).includes(f.path) || f === agent);
    } catch (error) {
      logFailure('ai_review_guide', error);
      return [];
    }
  }

  /** Reviews one pull request and posts the result. */
  async function reviewPull(installationId: number, repo: string, pull: any, action: string, link: AiLink): Promise<void> {
    const started = Date.now();
    const app = github();
    const number = Number(pull.number);
    const [diff, files] = await Promise.all([app.pullDiff(installationId, repo, number), repoGuide(installationId, repo)]);
    const post = async (text: string) => {
      await app.commentReview(installationId, repo, number, String(pull.head?.sha ?? ''), text);
    };
    const change = { repo, title: String(pull.title ?? ''), body: String(pull.body ?? ''), diff, instructions: link.instructions };
    const lessons = pickLessons(link.lessons ?? [], {
      title: change.title,
      diff,
      repo: { id: Number(pull.base?.repo?.id), private: pull.base?.repo?.private === true },
    });
    const input = withLessons(link, withGuide(link, change, files), lessons);
    if (!reviewFits(link, input)) return post(reviewComment({ kind: 'too-big' }, link));
    const call = await onCredit(
      link,
      started,
      (model) => reviewUnits(model, input),
      (on, spent) => reviewPullRequest(on, input, doFetch, spent),
    );
    if ('result' in call) {
      const { result } = call;
      const used = result.kind === 'review' ? lessonsUsed(result.text, result.lessons ?? []) : '';
      if (result.kind === 'review') {
        if (!result.whole && splitReview(result.text, diff).comments.length) {
          // Without the earlier comments a point could be made again on every push, so then it all goes in one comment.
          const earlier = await app.earlierComments(installationId, repo, number).catch((error: unknown) => {
            logFailure('ai_review_earlier', error);
            return null;
          });
          if (earlier) {
            const { body, comments } = splitReview(result.text, diff, { limit: link.free ? MAX_FREE_LINE_COMMENTS : MAX_LINE_COMMENTS, earlier });
            const text = reviewComment({ ...result, text: body + used }, link, input.guide);
            if (await app.commentReview(installationId, repo, number, String(pull.head?.sha ?? ''), text, comments)) return;
          }
        }
      }
      return post(reviewComment(result.kind === 'review' ? { ...result, text: result.text + used } : result, link, input.guide));
    }
    if ('slow' in call) return post(TOO_SLOW);
    if (!CREDIT_NOTE_ACTIONS.has(action)) return;
    if ('unavailable' in call) return post(UNAVAILABLE);
    return post(call.used ? NO_CREDITS : NONE_TODAY);
  }

  /** The person with GitHub's word on their access, or null when their answers do not teach the project. */
  async function teacherFor(installationId: number, repo: string, projectId: string, login: string): Promise<Teacher | null> {
    const settings = await store.memorySettings(projectId);
    // Asks GitHub only when the setting leaves it open.
    if (!letsTeach(settings, { login, permission: 'admin' })) return null;
    const permission = await github().permission(installationId, repo, login);
    return letsTeach(settings, { login, permission }) ? { login, permission, installationId, repo } : null;
  }

  /** Learns from an answer to one of Versimo's own review comments, and says in the thread what it noted. */
  async function learnFrom(installationId: number, payload: any, link: AiLink & { projectId: string }): Promise<void> {
    const started = Date.now();
    const app = github();
    const { comment } = payload;
    const repo = String(payload.repository.full_name);
    const login = String(comment.user.login);
    const point = await app.ownComment(installationId, repo, comment.in_reply_to_id);
    const asked = point && (await teacherFor(installationId, repo, link.projectId, login));
    if (!asked) return;
    const reply = ownWords(comment.body);
    const about = { id: Number(payload.repository.id), private: payload.repository.private !== false };
    const known = pickLessons(link.lessons ?? [], {
      title: reply,
      diff: `diff --git a/${point.path} b/${point.path}\n+${point.body.replace(/\n/g, ' ')}`,
      repo: about,
    });
    const input = { path: point.path, comment: point.body, reply, known };
    // GitHub can deliver a reply twice, also at the same moment, and every model call costs the owner. This also reads
    // the setting and the link again, in one step with the claim.
    if (!(await store.claimAnswer(link.projectId, comment.id, asked))) return;
    // The comment can quote a private lesson, so a private thread never goes to the backup provider.
    const call = await onCredit(link, started, (model) => teachUnits(model, input), (on, spent) => findLesson(on, input, doFetch, spent), !about.private);
    if (!('result' in call) || !call.result) return;
    // The model took a while, so GitHub is asked again. The save itself checks the setting and the link once more.
    const teacher = await teacherFor(installationId, repo, link.projectId, login);
    if (!teacher) return;
    const lesson = await store.teachLesson(link.projectId, {
      ...call.result,
      source: { id: comment.id, url: String(comment.html_url), login },
      repo: about,
    }, teacher);
    if (!lesson || typeof lesson === 'string') return;
    await app.replyTo(installationId, repo, Number(payload.pull_request.number), comment.in_reply_to_id, taughtReply(lesson));
  }

  /**
   * What a patch draft needs, read while the database is open: the key, the repository and the
   * versions of the module's latest rollback. Null when any of them is missing.
   */
  async function patchJob(uid: string, projectId: string, module: string, note: string): Promise<PatchJob | null> {
    if (!config.github) return null;
    const gh = await store.getGithub(uid, projectId);
    if (!gh?.repo) return null;
    const link = await reviewKey([projectId], 'patch');
    if (!link) return null;
    const entry = await store.lastRollback(projectId, module);
    if (!entry?.from || !entry.to) return null;
    const why = note.trim().slice(0, 2000) || `${module} v${entry.from} was rolled back to v${entry.to}.`;
    return { installationId: gh.installationId, repo: gh.repo, module, failed: entry.from, good: entry.to, note: why, link };
  }

  /** Drafts a semver patch for a rolled back version and opens it as a pull request for a person to review. */
  async function runPatch(job: PatchJob): Promise<PatchOutcome> {
    const started = Date.now();
    const app = github();
    const tag = (v: string) => `${job.module}/v${v}`;
    const githubDown = (error: unknown) => {
      logFailure('ai_patch_github', error);
      return new HttpError(502, 'Could not reach GitHub. Try again.');
    };
    let compared: { diff: string; files: string[] };
    try {
      compared = await app.compare(job.installationId, job.repo, tag(job.good), tag(job.failed));
    } catch (error) {
      if (error instanceof Error && /^GitHub compare .*: 404\/404$/.test(error.message)) {
        return { kind: 'none', reason: `GitHub does not have both tags ${tag(job.good)} and ${tag(job.failed)}.` };
      }
      throw githubDown(error);
    }
    const { diff, files } = compared;
    if (files.length === 0) return { kind: 'none', reason: `Nothing changed between v${job.good} and v${job.failed}.` };
    if (files.length > MAX_PATCH_SOURCE_FILES || diff.length > MAX_PATCH_INPUT_CHARS) return { kind: 'too-big' };
    let sources: { path: string; content: string }[];
    try {
      sources = await Promise.all(
        files.map(async (path) => ({ path, content: await app.fileAt(job.installationId, job.repo, tag(job.failed), path) })),
      );
    } catch (error) {
      throw githubDown(error);
    }
    const input = { repo: job.repo, module: job.module, failed: job.failed, good: job.good, note: job.note, diff, files: sources };
    if (!patchFits(job.link, input)) return { kind: 'too-big' };
    const call = await onCredit(
      job.link,
      started,
      (model) => patchUnits(model, input),
      async (on, spent) => {
        try {
          return await draftPatch(on, input, doFetch, spent);
        } catch (error) {
          if (error instanceof FreeTimeout) throw error;
          logFailure('ai_patch_model', error);
          if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
            throw new HttpError(400, 'Anthropic did not accept your saved API key. Update it and try again.');
          }
          if (!on.free && error instanceof Anthropic.RateLimitError) {
            throw new HttpError(502, 'Anthropic is limiting requests on your API key. Try again later.');
          }
          if (!on.free && error instanceof Anthropic.BadRequestError) {
            throw new HttpError(400, 'Anthropic refused the request. Check the credit and limits on your Anthropic account.');
          }
          throw new HttpError(502, on.free ? 'Could not reach the AI model. Try again.' : 'Could not reach Anthropic. Try again.');
        }
      },
    );
    if ('slow' in call) return { kind: 'none', reason: TOO_SLOW };
    if ('unavailable' in call) return { kind: 'none', reason: UNAVAILABLE };
    if (!('result' in call)) return { kind: 'none', reason: call.used ? NO_CREDITS : NONE_TODAY };
    const { result } = call;
    if (result.kind !== 'patch') return result;
    const version = nextPatch(job.failed);
    const head = `versimo/patch-${job.module}-v${version}`;
    let pr: { number: number; url: string };
    try {
      pr = await app.openPatchPr(job.installationId, job.repo, {
        head,
        title: `${job.module} v${version}: ${result.summary}`,
        body: [
          `${job.module} v${job.failed} failed and was rolled back to v${job.good}.`,
          '',
          `What went wrong: ${job.note}`,
          '',
          `This is an AI draft of the v${version} patch. Read it and test it before you merge. Auto merge is off.`,
          '',
          `Changed: ${result.files.map((f) => `\`${f.path}\``).join(', ')}`,
          '',
          `<sub>Versimo AI patch draft, ${qualityName(job.link)} quality, ${paidBy(job.link)}.</sub>`,
        ].join('\n'),
        files: result.files,
      });
    } catch (error) {
      const status = error instanceof Error ? Number(/^GitHub \S+ \S+: (\d{3}) /.exec(error.message)?.[1] ?? NaN) : NaN;
      if (status === 422 && error instanceof Error && /git\/refs: 422 Reference already exists$/.test(error.message)) {
        throw new HttpError(400, `The branch ${head} already exists. Closing the old pull request does not delete its branch. Close the old pull request if needed and delete its branch before retrying.`);
      }
      // GitHub answered and said no, so trying again would not help. Only an outage is a 502.
      const refused = error instanceof VersimoError && (error.code !== 'SOURCE_ERROR' || status < 500);
      if (refused) throw error;
      throw githubDown(error);
    }
    return { kind: 'pr', version, number: pr.number, url: pr.url };
  }

  /** Asks for a patch draft now and waits for it, so the app can show the pull request or why there is none. */
  async function aiPatch(s: Session, projectId: string, module: string, request: Request): Promise<Response> {
    const input = await body(request);
    if (!(await reviewKey([projectId]))) throw new HttpError(400, 'Add your Anthropic API key first');
    const gh = await store.getGithub(s.uid, projectId);
    if (!config.github || !gh?.repo) throw new HttpError(400, 'Connect a GitHub repository first');
    const job = await patchJob(s.uid, projectId, module, typeof input.note === 'string' ? input.note : '');
    if (!job) throw new HttpError(400, `${module} has no rollback to fix`);
    return json({ patch: await runPatch(job) });
  }

  function github() {
    if (!config.github) throw new HttpError(503, 'The GitHub app is not set up yet');
    return githubApp(config.github, doFetch);
  }

  /** Adds the modules a repository's tags name and the project does not have yet. */
  async function importModules(projectId: string, modules: Record<string, string[]>, by: string, actor: Actor) {
    const imported: string[] = [];
    for (const [name, versions] of Object.entries(modules)) {
      const record = recordFromTags(name, versions);
      if (!record) continue;
      const entry: AuditEntry = { module: name, at: record.updatedAt, action: 'create', from: null, to: record.current, by };
      if (await store.createModule(projectId, fromRecord(record), entry, actor)) imported.push(name);
    }
    // A module of a plan record's name wins over the record, so the cached copy must go.
    await purgeRecords(projectId, imported);
    return imported;
  }

  async function githubInstall(s: Session, projectId: string): Promise<Response> {
    const app = github();
    const state = await sign({ uid: s.uid, project: projectId } satisfies GithubState, config.sessionSecret, GITHUB_STATE_TTL, {
      purpose: GITHUB_STATE_PURPOSE,
    });
    return redirect(app.installUrl(state));
  }

  /**
   * Connects an app that is already installed. GitHub does not send people back
   * from its install page when there is nothing new to install, so this asks who
   * they are instead, and the callback finds their installations.
   */
  async function githubConnect(s: Session, projectId: string, url: URL): Promise<Response> {
    const app = github();
    const picked = Number(url.searchParams.get('installation'));
    const state: GithubState = { uid: s.uid, project: projectId };
    if (Number.isSafeInteger(picked) && picked > 0) state.installation = picked;
    return redirect(app.authorizeUrl(await sign(state, config.sessionSecret, GITHUB_STATE_TTL, { purpose: GITHUB_STATE_PURPOSE })));
  }

  const githubPersonPath = (projectId: string) => `/api/projects/${projectId}/github`;

  async function githubPersonCookie(person: Omit<GithubPerson, 'exp'>): Promise<string> {
    const text = JSON.stringify({ ...person, exp: Date.now() + GITHUB_PERSON_TTL * 1000 } satisfies GithubPerson);
    const sealed = await seal(text, config.sessionSecret, GITHUB_PERSON_PURPOSE);
    return cookie(GITHUB_PERSON, sealed, githubPersonPath(person.project), GITHUB_PERSON_TTL);
  }

  /** The person's GitHub token, only for the same person, project and installation. */
  async function githubPersonToken(request: Request, s: Session, projectId: string, installationId: number): Promise<string | null> {
    const text = await unseal(readCookie(request, GITHUB_PERSON) ?? '', config.sessionSecret, GITHUB_PERSON_PURPOSE);
    if (!text) return null;
    const person = JSON.parse(text) as GithubPerson;
    const same = person.uid === s.uid && person.project === projectId && person.installation === installationId;
    return same && person.exp > Date.now() ? person.token : null;
  }

  async function githubCallback(request: Request, url: URL): Promise<Response> {
    const app = github();
    const s = await session(request);
    const rawState = await verify<GithubState>(url.searchParams.get('state') ?? undefined, config.sessionSecret, {
      purpose: GITHUB_STATE_PURPOSE,
    });
    const state =
      rawState &&
      typeof rawState.uid === 'string' &&
      UUID.test(rawState.uid) &&
      typeof rawState.project === 'string' &&
      UUID.test(rawState.project)
        ? rawState
        : null;
    if (url.searchParams.get('setup_action') === 'request') {
      // They may only ask for the app. Nothing is connected until an owner approves it, whatever else they can see.
      const project = s && state?.uid === s.uid ? `project=${encodeURIComponent(state.project)}&` : '';
      return redirect(`/app?${project}github=requested`);
    }
    if (!s || !state || state.uid !== s.uid) return redirect('/app?github=expired');
    const back = (result: string, cookies: string[] = []) =>
      redirect(`/app?project=${encodeURIComponent(state.project)}&github=${result}`, cookies);
    if (!(await store.getProject(s.uid, state.project))) return redirect('/app?github=expired');

    const code = url.searchParams.get('code');
    const given = url.searchParams.get('installation_id');
    let installationId = given === null ? (state.installation ?? null) : Number(given);
    if (!code || (installationId !== null && (!Number.isSafeInteger(installationId) || installationId <= 0))) return back('cancelled');
    try {
      const token = await app.userToken(code);
      if (!token) return back('denied');
      const installs = await app.userInstallations(token);
      if (installationId === null) {
        if (installs.length === 0) return await githubInstall(s, state.project);
        if (installs.length > 1) {
          // Only names to show. The pick comes back through githubConnect and is checked again.
          const accounts = installs.slice(0, 50).map((i) => `${i.id}:${i.account}`).join(',');
          return redirect(`/app?project=${encodeURIComponent(state.project)}&github=account&accounts=${encodeURIComponent(accounts)}`);
        }
        installationId = installs[0]!.id;
      }
      if (!installs.some((i) => i.id === installationId)) return back('denied');

      const repos = await app.userRepositories(token, installationId);
      const linked = await store.getGithub(s.uid, state.project);
      const kept = linked?.installationId === installationId && linked.repo && repos.includes(linked.repo) ? linked.repo : null;
      const repo = kept ?? (repos.length === 1 ? repos[0]! : null);
      await store.setGithub(s.uid, state.project, { installationId, repo });
      const person = [await githubPersonCookie({ uid: s.uid, project: state.project, installation: installationId, token })];
      if (!repo) return back('choose', person);
      await importModules(state.project, await app.moduleVersions(installationId, repo), s.name ?? s.email ?? 'GitHub', actorOf(s));
      return back('connected', person);
    } catch (error) {
      logFailure('github_callback', error);
      return back('failed');
    }
  }

  async function githubProject(s: Session, projectId: string, request: Request): Promise<Response> {
    const method = request.method;
    if (method === 'DELETE') {
      await store.setGithub(s.uid, projectId, null);
      return new Response(null, { status: 204, headers: { 'set-cookie': cookie(GITHUB_PERSON, '', githubPersonPath(projectId), 0) } });
    }
    const link = await store.getGithub(s.uid, projectId);
    if (method === 'GET') {
      if (!link) return json({ github: null, repos: [], listed: false });
      const token = await githubPersonToken(request, s, projectId, link.installationId);
      if (!token) return json({ github: link, repos: [], listed: false });
      const app = github();
      try {
        return json({ github: link, repos: await app.userRepositories(token, link.installationId), listed: true });
      } catch (error) {
        // The link is still shown, so the person can disconnect it.
        logFailure('github_repositories', error);
        return json({ github: link, repos: [], listed: false, error: GITHUB_REPOS_FAILED });
      }
    }
    if (method === 'PUT') {
      if (!link) throw new HttpError(409, 'Install the GitHub app for this project first');
      const wanted = (await body(request)).repo;
      if (typeof wanted !== 'string' || !REPO.test(wanted)) throw new HttpError(400, 'repo must be owner/name');
      const token = await githubPersonToken(request, s, projectId, link.installationId);
      if (!token) throw new HttpError(409, 'That list of repositories is too old. Refresh the page and choose again.');
      const app = github();
      let repos: string[];
      try {
        repos = await app.userRepositories(token, link.installationId);
      } catch (error) {
        logFailure('github_repositories', error);
        const status = error instanceof GithubStatusError && error.status === 401 ? 409 : 502;
        throw new HttpError(status, GITHUB_REPOS_FAILED);
      }
      const repo = repos.find((r) => r.toLowerCase() === wanted.toLowerCase());
      if (!repo) throw new HttpError(400, `You and the GitHub app both need write access to ${wanted}`);
      // Read the tags before saving the link, so a GitHub failure leaves the earlier link unchanged.
      let versions: Record<string, string[]>;
      try {
        versions = await app.moduleVersions(link.installationId, repo);
      } catch (error) {
        logFailure('github_versions', error);
        throw new HttpError(502, 'Could not read the repository tags from GitHub. Try again later.');
      }
      const next = { installationId: link.installationId, repo };
      await store.setGithub(s.uid, projectId, next);
      const imported = await importModules(projectId, versions, s.name ?? s.email ?? 'GitHub', actorOf(s));
      return json({ github: next, imported });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  async function githubWebhook(request: Request): Promise<Response> {
    if (!config.github) throw new HttpError(503, 'The GitHub app is not set up yet');
    const signature = request.headers.get('x-hub-signature-256');
    if (!signature) throw new HttpError(401, 'Bad signature');
    const tooLarge = () => new HttpError(413, 'Too large');
    if (Number(request.headers.get('content-length') ?? 0) > GITHUB_WEBHOOK_BODY_MAX) throw tooLarge();
    const raw = await cappedBytes(request, GITHUB_WEBHOOK_BODY_MAX);
    if (!raw) throw tooLarge();
    const ok = await verifyWebhookSignature(config.github.webhookSecret, raw, signature);
    if (!ok) throw new HttpError(401, 'Bad signature');
    let payload: any;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw new HttpError(400, 'Send a JSON object');
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new HttpError(400, 'Send a JSON object');
    }
    const event = request.headers.get('x-github-event');
    const rawInstallation = payload.installation?.id;
    const installationId =
      typeof rawInstallation === 'number' && Number.isSafeInteger(rawInstallation) && rawInstallation > 0
        ? rawInstallation
        : null;

    if (event === 'installation' && payload.action === 'deleted' && installationId !== null) {
      return json({ cleared: await store.clearInstallation(installationId) }, 202);
    }
    if (event === 'create' && payload.ref_type === 'tag' && installationId !== null) {
      const tag = parseModuleTag(String(payload.ref ?? ''));
      const repo = String(payload.repository?.full_name ?? '');
      if (!tag || !isStable(tag.version) || !REPO.test(repo)) return json({ ignored: true }, 202);
      const created: string[] = [];
      for (const projectId of await store.projectsForRepo(installationId, repo)) {
        const done = await importModules(projectId, { [tag.module]: [tag.version] }, 'GitHub', GITHUB_ACTOR);
        if (done.length) created.push(projectId);
      }
      return json({ module: tag.module, version: tag.version, projects: created.length }, 202);
    }
    if (event === 'pull_request' && REVIEW_ACTIONS.has(payload.action) && installationId !== null) {
      const repo = String(payload.repository?.full_name ?? '');
      const pull = payload.pull_request;
      if (!REPO.test(repo) || !pull || pull.draft || !Number.isSafeInteger(Number(pull.number))) return json({ ignored: true }, 202);
      const link = await reviewKey(await store.projectsForRepo(installationId, repo));
      if (!link) return json({ ignored: true }, 202);
      // Pull requests from outside the team would spend the owner's key or credits, so only the team's get a review.
      if (!(await fromTeam(installationId, repo, pull))) return json({ ignored: true }, 202);
      // GitHub waits only ten seconds for an answer, so the review runs after it.
      const work = reviewPull(installationId, repo, pull, String(payload.action), link).catch((error) => {
        logFailure('ai_review', error);
      });
      if (deps.waitUntil) deps.waitUntil(work);
      else await work;
      return json({ review: 'queued' }, 202);
    }
    if (event === 'pull_request_review_comment' && payload.action === 'created' && installationId !== null) {
      const { comment } = payload;
      const repo = String(payload.repository?.full_name ?? '');
      const answers =
        comment?.user?.type === 'User' && typeof comment.body === 'string' && [comment.id, comment.in_reply_to_id, payload.repository?.id, payload.pull_request?.number].every(Number.isSafeInteger);
      if (!config.reviewMemory || !REPO.test(repo) || !answers || tooShortToTeach(ownWords(comment.body))) return json({ ignored: true }, 202);
      const link = await reviewKey(await store.projectsForRepo(installationId, repo));
      if (!link) return json({ ignored: true }, 202);
      const work = learnFrom(installationId, payload, link).catch((error) => logFailure('ai_review_learn', error));
      if (deps.waitUntil) deps.waitUntil(work);
      else await work;
      return json({ learning: 'queued' }, 202);
    }
    return json({ ignored: true }, 202);
  }

  /**
   * The body of a JSON POST from the site that needs no session: same origin only and at most `max` bytes.
   */
  async function siteJson(request: Request, max: number): Promise<string> {
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (request.headers.get('origin') !== config.appOrigin) throw new HttpError(403, 'Wrong origin');
    const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'Send JSON');
    const tooLarge = () => new HttpError(413, 'Too large');
    if (Number(request.headers.get('content-length') ?? 0) > max) throw tooLarge();
    const text = await cappedText(request, max);
    if (text === null) throw tooLarge();
    return text;
  }

  /** The help articles and the question that finds one. The question is never stored, logged or echoed. */
  async function help(request: Request, path: string): Promise<Response> {
    if (!config.help) throw new HttpError(404, 'Not found');
    // The matching words stay here.
    const shown = ({ id, title, text }: HelpArticle) => ({ id, title, text });
    if (path === '/api/help') {
      if (request.method !== 'GET') throw new HttpError(405, 'Method not allowed');
      return json({ articles: HELP_ARTICLES.map(shown) }, 200, { 'cache-control': 'public, max-age=300' });
    }
    const { answer, related } = findHelp(parseQuestion(await siteJson(request, HELP_BODY_MAX)));
    return json({ answer: answer && shown(answer), related: related.map(({ id, title }) => ({ id, title })) });
  }

  /** The issue chat on versimo.dev. Anyone may write, so nothing of the report is echoed or logged. */
  async function issueReport(request: Request): Promise<Response> {
    const text = await siteJson(request, ISSUE_REPORT_BODY_MAX);
    const report = parseIssueReport(text);
    // Cloudflare sets this header itself, so a caller cannot choose it.
    const sender = await senderHash(config.sessionSecret, request.headers.get('cf-connecting-ip') ?? 'unknown');
    const result = await store.addIssueReport({ ...report, sender }, ISSUE_REPORT_LIMITS);
    if (result === 'saved') {
      if (config.issueForward) {
        // Saved already, so a failed send never changes the answer. It is tried again when a later report arrives.
        const sending = forwardIssueReports(store, config.issueForward, doFetch).catch((error) => logFailure('issue_forward', error));
        if (deps.waitUntil) deps.waitUntil(sending);
        else await sending;
      }
      return json({ received: true }, 201);
    }
    // Not a 5xx: the Worker reports those as errors, and a stranger can cause this answer at will.
    if (result === 'busy') return json({ error: 'Busy. Try again' }, 429, { 'retry-after': '1' });
    const wait = result === 'sender_limit' ? ISSUE_REPORT_LIMITS.senderSeconds : 3600;
    return json({ error: 'Too many reports. Try again later' }, 429, { 'retry-after': String(wait) });
  }

  /** Tells Lucaversia of waiting tickets after the answer. It never changes the answer. */
  async function tellSupport(): Promise<void> {
    if (!config.issueForward) return;
    const sending = sendSupportNotices(store, config.issueForward, config.appOrigin, doFetch).catch((error) =>
      logFailure('support_notice', error),
    );
    if (deps.waitUntil) deps.waitUntil(sending);
    else await sending;
  }

  /** The inbox of the staff. To anyone else signed in it looks like a route that does not exist. */
  async function supportInbox(request: Request, id: string | undefined): Promise<Response> {
    const s = await session(request);
    if (!s) throw new HttpError(401, 'Sign in first');
    if (!config.supportStaff?.includes(s.uid.toLowerCase())) throw new HttpError(404, 'Not found');
    const method = request.method;
    if (method !== 'GET' && request.headers.get('origin') !== config.appOrigin) throw new HttpError(403, 'Wrong origin');
    if (method !== (id === undefined ? 'GET' : 'POST')) throw new HttpError(405, 'Method not allowed');
    const shown = (ticket: InboxTicket) => ({ ...ticket, suggestedAnswer: SUGGESTED_ANSWERS[ticket.topic] });
    if (id === undefined) {
      const tickets = await store.listSupportInbox(SUPPORT_INBOX_MAX + 1);
      await tellSupport();
      return json({ tickets: tickets.slice(0, SUPPORT_INBOX_MAX).map(shown), more: tickets.length > SUPPORT_INBOX_MAX });
    }
    const answer = parseSupportAnswer(await siteJson(request, SUPPORT_TICKET_BODY_MAX));
    const result = UUID.test(id) ? await store.answerSupportTicket(id.toLowerCase(), answer, s.uid) : null;
    if (!result) throw new HttpError(404, 'No such ticket');
    if (result === 'not_open') throw new HttpError(409, 'That ticket is not open');
    return json(shown(result));
  }

  /** The support tickets of the signed in person. The message is never logged and never sent anywhere. */
  async function support(request: Request, parts: string[]): Promise<Response> {
    const [, , collection, id, action, extra] = parts;
    if (!config.supportTickets) throw new HttpError(404, 'Not found');
    if (collection === 'inbox' && (id === undefined || (action === 'answer' && !extra))) return supportInbox(request, id);
    if (collection !== 'tickets' || (action !== undefined && action !== 'close') || extra) {
      throw new HttpError(404, 'Not found');
    }
    const s = await requireSession(request);
    const method = request.method;
    if (id === undefined) {
      if (method === 'GET') return json({ tickets: await store.listSupportTickets(s.uid, SUPPORT_TICKET_LIST_MAX) });
      if (method === 'POST') return openSupportTicket(s, request);
      throw new HttpError(405, 'Method not allowed');
    }
    if (method !== (action ? 'POST' : 'GET')) throw new HttpError(405, 'Method not allowed');
    let ticket = null;
    if (UUID.test(id)) {
      ticket = action
        ? await store.closeSupportTicket(s.uid, id.toLowerCase())
        : await store.getSupportTicket(s.uid, id.toLowerCase());
    }
    if (!ticket) throw new HttpError(404, 'No such ticket');
    return json(ticket);
  }

  async function openSupportTicket(s: Session, request: Request): Promise<Response> {
    const input = parseSupportTicket(await siteJson(request, SUPPORT_TICKET_BODY_MAX));
    // Everyone is on the free plan until plans are stored.
    const plan: Plan = 'free';
    const now = Date.now();
    const result = await store.addSupportTicket(
      s.uid,
      { ...input, createdAt: new Date(now).toISOString(), dueAt: new Date(now + RESPONSE_HOURS[plan] * 3_600_000).toISOString() },
      SUPPORT_TICKET_LIMITS,
    );
    if (result === 'no_project') throw new HttpError(404, 'No such project');
    if (result === 'open_limit' || result === 'day_limit') {
      const error =
        result === 'open_limit'
          ? `You have ${SUPPORT_TICKET_LIMITS.open} open tickets. Close one to write a new one`
          : `You have written ${SUPPORT_TICKET_LIMITS.perDay} tickets in 24 hours. Try again later`;
      return json({ error }, 429, { 'retry-after': '3600' });
    }
    await tellSupport();
    return json(result, 201);
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const method = request.method;

    if (url.pathname === CALLBACK && method === 'GET') return callback(request, url);
    if (url.pathname === GITHUB_CALLBACK && method === 'GET') return githubCallback(request, url);
    // GitHub signs its webhooks, so this sits before the session and Origin checks.
    if (url.pathname === '/api/github/webhook' && method === 'POST') return githubWebhook(request);
    if (url.pathname === '/api/auth/login' && method === 'GET') return login(url);
    // The issuer signs its logout tokens, so this sits before the session and Origin checks.
    if (url.pathname === '/api/auth/back-channel-logout' && method === 'POST') return backChannelLogout(request);
    // The issuer signs its account data tokens too, so this sits before the session and Origin checks.
    if (url.pathname === '/api/auth/account-data' && method === 'POST') return accountData(request);
    if (url.pathname === LOGOUT && method === 'POST') return logout(request);
    // The issue chat works signed out, so this sits before the session check and checks the Origin itself.
    if (url.pathname === '/api/issue-reports/intake') return issueReport(request);
    // Help works signed out too.
    if (url.pathname === '/api/help' || url.pathname === '/api/help/ask') return help(request, url.pathname);
    if (url.pathname === '/api/me' && method === 'GET') {
      // 200 with a null user when signed out, so the app can ask without a console error.
      const s = await session(request);
      return json({ user: s ? { id: s.uid, name: s.name, email: s.email } : null });
    }

    if (parts[0] === 'api' && parts[1] === 'records' && parts.length === 4 && method === 'GET') {
      try {
        if (parts[3]?.endsWith('.svg')) return await publicBadge(parts[2], parts[3]);
        return await publicRecord(parts[2], parts[3]);
      } catch (error) {
        logFailure('record', error);
        return json({ error: 'Something went wrong' }, 500, { 'access-control-allow-origin': '*' });
      }
    }

    if (parts[0] === 'api' && parts[1] === 'runtime' && parts.length === 3 && (method === 'GET' || method === 'OPTIONS')) {
      try {
        return await publicRuntime(request, parts[2]);
      } catch (error) {
        logFailure('runtime', error);
        return json({ error: 'Something went wrong' }, 500, RUNTIME_CORS);
      }
    }

    if (
      parts[0] === 'api' &&
      parts[1] === 'registry' &&
      (parts.length === 3 || (parts.length === 4 && parts[3] === 'raw.json')) &&
      (method === 'GET' || method === 'OPTIONS')
    ) {
      try {
        return await publicRegistry(request, parts[2], parts.length === 4);
      } catch (error) {
        logFailure('registry', error);
        return json({ error: 'Something went wrong' }, 500, REGISTRY_CORS);
      }
    }

    if (parts[0] === 'api' && (parts[1] === 'updates' || parts[1] === 'update-assets') && parts.length === 4 && method === 'GET') {
      return publicUpdate(request, parts[1], parts[2], parts[3]!);
    }

    if (parts[0] === 'api' && parts[1] === 'deploy') return deploy(request, parts);
    if (parts[0] === 'api' && parts[1] === 'support') return support(request, parts);

    if (parts[0] !== 'api' || parts[1] !== 'projects') throw new HttpError(404, 'Not found');
    const s = await requireSession(request);
    const [, , id, sub, moduleName, action, extra] = parts;

    if (!id) {
      if (method === 'GET') return json({ projects: await store.listProjects(s.uid) });
      if (method === 'POST') {
        const name = projectName((await body(request)).name);
        let p: Project | null;
        if (deps.planLimits) {
          const { projects } = await deps.planLimits(s.uid);
          p = await store.createProject(s.uid, name, projects);
          if (!p) throw new HttpError(403, projectLimitSentence(projects));
        } else {
          p = await store.createProject(s.uid, name);
        }
        tell('project_created');
        return json({ project: p, modules: [] }, 201);
      }
      throw new HttpError(405, 'Method not allowed');
    }

    const p = await project(s, id);
    if (!sub) {
      if (method === 'GET') return json({ project: p, modules: await store.listModules(p.id) });
      if (method === 'PATCH') {
        const renamed = await store.renameProject(s.uid, p.id, projectName((await body(request)).name));
        if (renamed) tell('project_renamed');
        return json({ project: renamed });
      }
      if (method === 'DELETE') {
        const names = [
          ...(await store.listModules(p.id)).map((m) => m.module),
          ...(await store.listPlanRecords(p.id)).map((plan) => `${PLAN_PREFIX}${plan}`),
        ];
        await revokeKeys(s.uid, p.id);
        await purgeRecords(p.id, names);
        await updates.deleteProject(p.id);
        if (!(await store.deleteProject(s.uid, p.id))) throw new HttpError(404, 'No such project');
        tell('project_deleted');
        return new Response(null, { status: 204 });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (sub === 'github' && !moduleName) return githubProject(s, p.id, request);
    if (sub === 'posthog' && !moduleName) return posthogProject(s, p.id, request);
    if (sub === 'ai' && !moduleName) return aiProject(s, p.id, request);
    if (sub === 'ai-instructions' && !moduleName) return aiInstructionsProject(s, p.id, request);
    if (sub === 'memory' && !extra) return memoryProject(s, p.id, moduleName, action, request);
    if (sub === 'slack' && !moduleName) return slackProject(s, p.id, p.name, request);
    if (sub === 'setup-check' && !moduleName && config.setupCheck) return setupCheck(s, p.id, request);
    const kind = Object.hasOwn(KEY_ROUTE, sub) ? KEY_ROUTE[sub] : undefined;
    if (kind && !moduleName) return keyProject(s, p.id, kind, method);
    if (sub === 'github' && moduleName === 'install' && !action && method === 'GET') return githubInstall(s, p.id);
    if (sub === 'github' && moduleName === 'connect' && !action && method === 'GET') return githubConnect(s, p.id, url);
    if (sub === 'history' && !moduleName && method === 'GET') {
      return json({ history: await store.listHistory(p.id, historyLimit(url)) });
    }
    if (sub === 'pages' && !moduleName && method === 'GET') return siteMap.get(p.id);
    if (sub === 'pictures' && method === 'GET') {
      if (!moduleName) return pictures.list(p.id, await store.listModules(p.id));
      if (action && !extra) return pictures.get(p.id, moduleName, action);
    }
    if (sub === 'archive-requests' && !moduleName) return archiveRequests(s, p.id, request);
    if (sub === 'modules' && !moduleName && method === 'POST') return createModule(s, p.id, request);
    if (sub === 'modules' && moduleName && action === 'ai-patch' && !extra && method === 'POST') {
      return aiPatch(s, p.id, moduleName, request);
    }
    if (sub === 'modules' && moduleName && action === 'never-stale' && !extra && method === 'POST') {
      return neverStale(s, p.id, moduleName, request);
    }
    if (sub === 'modules' && moduleName && !action && method === 'GET') {
      const found = (await store.listModules(p.id)).find((m) => m.module === moduleName);
      if (!found) throw new HttpError(404, 'No such module');
      return json({ module: found });
    }
    if (sub === 'modules' && moduleName && action && !extra && method === 'POST') {
      return changeModule(s, p.id, moduleName, action, request);
    }
    throw new HttpError(404, 'Not found');
  }

  return async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (error instanceof VersimoError) return json({ error: error.message }, 400);
      logFailure('request', error);
      return json({ error: 'Something went wrong' }, 500);
    }
  };
}
