import type { ModuleRecord } from '../../src/index.js';

const COLOURS = { ok: '#2e7d32', next: '#1565c0', bad: '#c62828', none: '#6e7781' } as const;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Rough width of Verdana 11px text, close enough for a badge. */
function width(text: string): number {
  let w = 0;
  for (const c of text) w += /[ijlt.,:'|!]/.test(c) ? 3.5 : /[mwMW%]/.test(c) ? 10 : /[A-Z0-9]/.test(c) ? 7.5 : 6.5;
  return Math.ceil(w) + 12;
}

/** What the badge says and its colour, from the record. */
export function badgeText(record: ModuleRecord): { label: string; value: string; colour: string } {
  if (!record.healthy) return { label: record.module, value: `v${record.current} unhealthy`, colour: COLOURS.bad };
  if (record.next && record.rollout > 0) {
    return { label: record.module, value: `v${record.current} · next v${record.next} ${record.rollout}%`, colour: COLOURS.next };
  }
  return { label: record.module, value: `v${record.current}`, colour: COLOURS.ok };
}

/** A flat two part badge in the shields.io style, as SVG. */
export function badgeSvg(label: string, value: string, colour: string): string {
  const lw = width(label);
  const vw = width(value);
  const total = lw + vw;
  const [l, v] = [escape(label), escape(value)];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${l}: ${v}"><title>${l}: ${v}</title><clipPath id="r"><rect width="${total}" height="20" rx="3"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${colour}"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${l}</text><text x="${lw + vw / 2}" y="14">${v}</text></g></svg>`;
}

/** The badge shown when the key or module is unknown, so a README never shows a broken image. */
export const UNKNOWN_BADGE = badgeSvg('versimo', 'not found', COLOURS.none);
