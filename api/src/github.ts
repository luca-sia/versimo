import { createAppJwt, createGitHub, getInstallationToken, type FileChange } from '../../src/github/index.js';

import type { EarlierComment, LineComment } from './review-points.js';

export interface GithubConfig {
  /** The GitHub App id. */
  appId: string;
  /** The app's URL name, as in github.com/apps/<slug>. */
  slug: string;
  /** The app's private key, PEM. */
  privateKey: string;
  webhookSecret: string;
  /** OAuth client id and secret of the app, to check who installed it. */
  clientId: string;
  clientSecret: string;
  /** Default https://api.github.com. */
  apiUrl?: string;
  /** Default https://github.com. */
  webUrl?: string;
}

/** A guide file is optional, so a slow answer is not waited for. */
const GUIDE_TIMEOUT_MS = 4_000;
/** Pages of 100 read from one list. */
const MAX_PAGES = 50;

/** The start of an answer as text, without downloading the rest. */
async function readStart(res: Response, maxBytes: number): Promise<{ text: string; cut: boolean }> {
  const decoder = new TextDecoder();
  let text = '';
  let left = maxBytes;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength > left) {
      text += decoder.decode(value.subarray(0, left), { stream: true });
      await reader.cancel();
      return { text, cut: true };
    }
    text += decoder.decode(value, { stream: true });
    left -= value.byteLength;
  }
  return { text: text + decoder.decode(), cut: false };
}

const API = 'https://api.github.com';
const WEB = 'https://github.com';

function headers(token: string): HeadersInit {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': 'versimo',
    'x-github-api-version': '2022-11-28',
  };
}

/** One place the app is installed: a person's own account or an organisation. */
export interface Installation {
  id: number;
  account: string;
}

/** GitHub answered a non-2xx HTTP status. */
export class GithubStatusError extends Error {
  override name = 'GithubStatusError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What the API Worker asks of GitHub. One instance per request is fine. */
export function githubApp(config: GithubConfig, doFetch: typeof fetch) {
  const api = (config.apiUrl ?? API).replace(/\/+$/, '');
  const web = (config.webUrl ?? WEB).replace(/\/+$/, '');

  async function installationToken(installationId: number, signal?: AbortSignal): Promise<string> {
    const jwt = await createAppJwt({ appId: config.appId, privateKey: config.privateKey });
    const fetchWithSignal: typeof doFetch = signal ? (input, init) => doFetch(input, { ...init, signal }) : doFetch;
    return (await getInstallationToken({ jwt, installationId, fetch: fetchWithSignal, apiUrl: api })).token;
  }

  const isOwn = (user?: { login?: string; type?: string } | null) => user?.type === 'Bot' && user.login === `${config.slug}[bot]`;

  /** Up to 5,000 entries. What is past them is left out. */
  async function pages<T>(token: string, path: string, pick: (body: any) => T[]): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const res = await doFetch(`${api}${path}${sep}per_page=100&page=${page}`, { headers: headers(token) });
      if (!res.ok) throw new GithubStatusError(res.status, `GitHub ${path}: ${res.status}`);
      const batch = pick(await res.json());
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  return {
    installUrl(state: string): string {
      return `${web}/apps/${encodeURIComponent(config.slug)}/installations/new?state=${encodeURIComponent(state)}`;
    },

    /** Asks who the person is without installing anything, for an app they may already have. */
    authorizeUrl(state: string): string {
      return `${web}/login/oauth/authorize?client_id=${encodeURIComponent(config.clientId)}&state=${encodeURIComponent(state)}`;
    },

    /** The person's own token for a callback code, or null when GitHub does not accept the code. */
    async userToken(code: string): Promise<string | null> {
      const res = await doFetch(`${web}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'versimo' },
        body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, code }),
      });
      if (!res.ok) return null;
      const { access_token: token } = (await res.json()) as { access_token?: unknown };
      return typeof token === 'string' && token ? token : null;
    },

    /**
     * The installations the person can really see. The installation id in the
     * callback URL can be forged, so we ask GitHub with the person's own token.
     * Suspended installations are left out, because they can read nothing.
     */
    async userInstallations(token: string): Promise<Installation[]> {
      const installs = await pages(
        token,
        '/user/installations',
        (b) => (b.installations ?? []) as { id: number; account?: { login?: string } | null; suspended_at?: string | null }[],
      );
      return installs.filter((i) => !i.suspended_at).map((i) => ({ id: i.id, account: i.account?.login ?? String(i.id) }));
    },

    /**
     * owner/name of every repository in the installation that this person can
     * push to. The app may see more than they do, and it opens branches, so its
     * own list must never stand in for theirs.
     */
    async userRepositories(token: string, installationId: number): Promise<string[]> {
      const repos = await pages(
        token,
        `/user/installations/${installationId}/repositories`,
        (b) => (b.repositories ?? []) as { full_name: string; permissions?: { push?: boolean } }[],
      );
      return repos
        .filter((r) => r.permissions?.push === true)
        .map((r) => r.full_name)
        .sort((a, b) => a.localeCompare(b));
    },

    /** Modules and versions from the repository's module/vX.Y.Z tags. */
    async moduleVersions(installationId: number, repo: string): Promise<Record<string, string[]>> {
      const [owner, name] = repo.split('/') as [string, string];
      const token = await installationToken(installationId);
      return createGitHub({ token, fetch: doFetch, apiUrl: api }).moduleVersions(owner, name);
    },

    /** What this person may do in the repository. A public repo gives everyone read. */
    async permission(installationId: number, repo: string, login: string): Promise<'admin' | 'write' | 'none'> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, { headers: headers(token) });
      if (!res.ok) throw new Error(`GitHub permission ${repo}: ${res.status}`);
      const { permission } = (await res.json()) as { permission?: unknown };
      return permission === 'admin' || permission === 'write' ? permission : 'none';
    },

    /** The pull request's diff, as GitHub renders it. */
    async pullDiff(installationId: number, repo: string, number: number): Promise<string> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}/pulls/${number}`, {
        headers: { ...headers(token), accept: 'application/vnd.github.diff' },
      });
      if (!res.ok) throw new Error(`GitHub diff ${repo}#${number}: ${res.status}`);
      return res.text();
    },

    /** The diff between two refs and the files it changes, skipping removed ones. */
    async compare(installationId: number, repo: string, base: string, head: string): Promise<{ diff: string; files: string[] }> {
      const token = await installationToken(installationId);
      const ref = (r: string) => encodeURIComponent(r).replace(/%2F/g, '/');
      const url = `${api}/repos/${repo}/compare/${ref(base)}...${ref(head)}`;
      const [info, diff] = await Promise.all([
        doFetch(url, { headers: headers(token) }),
        doFetch(url, { headers: { ...headers(token), accept: 'application/vnd.github.diff' } }),
      ]);
      if (!info.ok || !diff.ok) throw new Error(`GitHub compare ${repo} ${base}...${head}: ${info.status}/${diff.status}`);
      const body = (await info.json()) as { files?: { filename: string; status: string }[] };
      const files = (body.files ?? []).filter((f) => f.status !== 'removed').map((f) => f.filename);
      return { diff: await diff.text(), files };
    },

    /** One file's text at a ref. */
    async fileAt(installationId: number, repo: string, ref: string, path: string): Promise<string> {
      const token = await installationToken(installationId);
      const file = path.split('/').map(encodeURIComponent).join('/');
      const res = await doFetch(`${api}/repos/${repo}/contents/${file}?ref=${encodeURIComponent(ref)}`, {
        headers: { ...headers(token), accept: 'application/vnd.github.raw+json' },
      });
      if (!res.ok) throw new Error(`GitHub file ${repo}:${path}@${ref}: ${res.status}`);
      return res.text();
    },

    /**
     * The start of each of these files on the default branch, in this order, leaving out those that do not
     * exist. Never read from the pull request, or its author could write the rules for their own review.
     */
    async defaultBranchFiles(
      installationId: number,
      repo: string,
      paths: readonly string[],
      maxBytes: number,
    ): Promise<{ path: string; text: string; cut: boolean }[]> {
      const signal = AbortSignal.timeout(GUIDE_TIMEOUT_MS);
      const token = await installationToken(installationId, signal);
      const found = await Promise.all(
        paths.map(async (path) => {
          // With no ref, GitHub answers from the default branch.
          const res = await doFetch(`${api}/repos/${repo}/contents/${path}`, {
            headers: { ...headers(token), accept: 'application/vnd.github.raw+json' },
            signal,
          });
          if (res.status === 404) return [];
          if (!res.ok) throw new GithubStatusError(res.status, `GitHub file ${repo}:${path}: ${res.status}`);
          return [{ path, ...(await readStart(res, maxBytes)) }];
        }),
      );
      return found.flat();
    },

    /** Opens a pull request from a new branch. Auto merge stays off, so a person reviews it. */
    async openPatchPr(
      installationId: number,
      repo: string,
      input: { head: string; title: string; body: string; files: FileChange[] },
    ): Promise<{ number: number; url: string }> {
      const [owner, name] = repo.split('/') as [string, string];
      const token = await installationToken(installationId);
      const pr = await createGitHub({ token, fetch: doFetch, apiUrl: api }).openPullRequest({
        owner,
        repo: name,
        head: input.head,
        title: input.title,
        body: input.body,
        files: input.files,
        autoMerge: false,
      });
      return { number: pr.number, url: pr.url };
    },

    /** GitHub's id of the repository and whether it is private. */
    async repository(installationId: number, repo: string): Promise<{ id: number; private: boolean }> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}`, { headers: headers(token) });
      if (!res.ok) throw new GithubStatusError(res.status, `GitHub repository ${repo}: ${res.status}`);
      const found = (await res.json()) as { id: number; private?: boolean };
      if (!Number.isSafeInteger(found.id)) throw new Error(`GitHub repository ${repo}: no id`);
      return { id: found.id, private: found.private !== false };
    },

    /** One comment on a line of a pull request, when this app wrote it. */
    async ownComment(installationId: number, repo: string, id: number): Promise<{ path: string; body: string } | null> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}/pulls/comments/${id}`, { headers: headers(token) });
      if (res.status === 404) return null;
      if (!res.ok) throw new GithubStatusError(res.status, `GitHub comment ${repo}: ${res.status}`);
      const c = (await res.json()) as { user?: { login?: string; type?: string } | null; path: string; body?: string };
      return isOwn(c.user) ? { path: c.path, body: c.body ?? '' } : null;
    },

    /** Answers in the thread of a comment on a line. */
    async replyTo(installationId: number, repo: string, number: number, id: number, body: string): Promise<void> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}/pulls/${number}/comments/${id}/replies`, {
        method: 'POST',
        headers: { ...headers(token), 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) throw new GithubStatusError(res.status, `GitHub reply ${repo}#${number}: ${res.status}`);
    },

    /** The comments on lines that this app's earlier reviews left on the pull request, resolved ones too. */
    async earlierComments(installationId: number, repo: string, number: number): Promise<EarlierComment[]> {
      const token = await installationToken(installationId);
      const all = await pages(
        token,
        `/repos/${repo}/pulls/${number}/comments`,
        (b) =>
          (b ?? []) as {
            user?: { login?: string; type?: string } | null;
            in_reply_to_id?: number;
            path: string;
            line?: number | null;
            diff_hunk?: string;
            body?: string;
          }[],
      );
      // With some of them left out, a point could be made again.
      if (all.length >= MAX_PAGES * 100) throw new Error(`Too many comments on ${repo}#${number}`);
      return all
        .filter((c) => isOwn(c.user) && !c.in_reply_to_id)
        // The hunk ends with the line the comment is on, after its "+" or space.
        .map((c) => ({ path: c.path, line: c.line ?? null, code: (c.diff_hunk ?? '').split('\n').at(-1)!.slice(1), body: c.body ?? '' }));
    },

    /**
     * Posts a review that neither approves nor blocks, with its comments on their lines. False when GitHub
     * refuses the lines, for example because the branch has moved. Then nothing was posted.
     */
    async commentReview(
      installationId: number,
      repo: string,
      number: number,
      commitId: string,
      body: string,
      comments: readonly LineComment[] = [],
    ): Promise<boolean> {
      const token = await installationToken(installationId);
      const res = await doFetch(`${api}/repos/${repo}/pulls/${number}/reviews`, {
        method: 'POST',
        headers: { ...headers(token), 'content-type': 'application/json' },
        body: JSON.stringify({ commit_id: commitId, event: 'COMMENT', body, ...(comments.length ? { comments: comments.map((c) => ({ ...c, side: 'RIGHT' })) } : {}) }),
      });
      if (res.status === 422 && comments.length) return false;
      if (!res.ok) throw new Error(`GitHub review ${repo}#${number}: ${res.status}`);
      return true;
    },
  };
}

export type GithubApp = ReturnType<typeof githubApp>;
