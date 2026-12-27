const IDENT = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)';
export const SEMVER_PATTERN =
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)` +
  `(?:-(${IDENT}(?:\\.${IDENT})*))?` +
  `(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`;

const SEMVER = new RegExp(SEMVER_PATTERN);

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function isSemver(value: unknown): value is string {
  return typeof value === 'string' && SEMVER.test(value);
}

export function parseSemver(value: string): ParsedSemver {
  const m = SEMVER.exec(value);
  if (!m) throw new TypeError(`Invalid semver: ${JSON.stringify(value)}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

const isNumeric = (s: string) => /^\d+$/.test(s);

function cmpNumeric(a: string, b: string): -1 | 0 | 1 {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns -1, 0 or 1. Build metadata is ignored, as the semver spec says. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const ma = SEMVER.exec(a);
  if (!ma) throw new TypeError(`Invalid semver: ${JSON.stringify(a)}`);
  const mb = SEMVER.exec(b);
  if (!mb) throw new TypeError(`Invalid semver: ${JSON.stringify(b)}`);
  for (const i of [1, 2, 3] as const) {
    const c = cmpNumeric(ma[i]!, mb[i]!);
    if (c !== 0) return c;
  }
  const xp = ma[4] ? ma[4].split('.') : [];
  const yp = mb[4] ? mb[4].split('.') : [];
  if (xp.length === 0 && yp.length === 0) return 0;
  if (xp.length === 0) return 1;
  if (yp.length === 0) return -1;
  const len = Math.max(xp.length, yp.length);
  for (let i = 0; i < len; i++) {
    const p = xp[i];
    const q = yp[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = isNumeric(p);
    const qn = isNumeric(q);
    if (pn && qn) return cmpNumeric(p, q);
    if (pn) return -1;
    if (qn) return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
