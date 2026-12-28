/**
 * Splits a written review into comments on the lines they are about. It reads the model's plain text, so
 * it works the same for every model. A point that names no line of the change stays in the review itself.
 */
export interface LineComment {
  path: string;
  line: number;
  body: string;
}

/** A comment on a line that an earlier review of the same pull request left. */
export interface EarlierComment {
  path: string;
  /** Where the line is now, or null when the code has changed since. */
  line: number | null;
  /** The text of the line it was left on. */
  code: string;
  body: string;
}

/** The most comments on one pull request, over all its reviews. The points after that stay in the review itself. */
export const MAX_LINE_COMMENTS = 20;
/** Free reviews raise more false alarms, so they get fewer. */
export const MAX_FREE_LINE_COMMENTS = 5;

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

/** A file name as git writes it in a diff. One with accents or quotes stands in quotes, each byte outside ASCII as an octal number. */
export function gitPath(name: string): string {
  if (!/^".*"$/.test(name)) return name;
  const bytes = [...name.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)].map(([, octal, escaped, text]) =>
    octal ? Buffer.of(parseInt(octal, 8)) : Buffer.from(text ?? ESCAPES[escaped!] ?? escaped!),
  );
  return Buffer.concat(bytes).toString('utf8');
}

/** The lines of the new version that a diff shows, by file. GitHub takes comments only on these. */
export function linesInDiff(diff: string): Map<string, Map<number, string>> {
  const files = new Map<string, Map<number, string>>();
  let lines: Map<number, string> | undefined;
  let at = 0;
  // What is left of the hunk, so a changed line that starts with "++ b/" is not taken for a file header.
  let before = 0;
  let after = 0;
  for (const row of diff.split('\n')) {
    if (before > 0 || after > 0) {
      const mark = row[0];
      if (mark === '\\') continue;
      if (mark !== '+') before--;
      if (mark !== '-') {
        after--;
        lines?.set(at++, row.slice(1));
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk) {
      before = Number(hunk[1] ?? 1);
      at = Number(hunk[2]);
      after = Number(hunk[3] ?? 1);
    } else if (row.startsWith('diff --git ')) lines = undefined;
    else if (row.startsWith('+++ ')) {
      const name = gitPath(row.slice(4).trimEnd());
      if (name.startsWith('b/')) files.set(name.slice(2), (lines = new Map()));
    }
  }
  return files;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Finds "src/a.ts:12", "`src/a.ts` (line 12)" and "src/a.ts, lines 12-14", for files in the change only. */
function placeFinder(paths: string[]): RegExp | null {
  if (paths.length === 0) return null;
  const names = [...paths].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  // Every gap has a limit, or a long run of spaces after a name takes seconds to read.
  return new RegExp(`(?<![\\w./-])(${names})[\\s*_\`"'\\])]{0,20}(?::\\s{0,20}(?:lines?\\s{1,20})?L?|[\\s,(–-]{1,20}(?:(?:at|on|around)\\s{1,20})?lines?\\s{1,20})(\\d+)`, 'i');
}

/** The file of the change with this name. Models change the case of a name, so that only counts when one file fits. */
function fileNamed(name: string, files: Map<string, unknown>): string | undefined {
  if (files.has(name)) return name;
  const fits = [...files.keys()].filter((p) => p.toLowerCase() === name.toLowerCase());
  return fits.length === 1 ? fits[0] : undefined;
}

/** The code a point quotes, first to last, leaving out code blocks and bare names such as `total`. */
function quotes(point: string): string[] {
  return [...point.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1/gm, '').matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1]!.trim())
    .filter((code) => code.length >= 6 && !/^\w+$/.test(code));
}

/**
 * The line a point is about. Models often miscount lines, so the code a point quotes decides when the line
 * it names holds none of it: the first quote found in the file wins, at the place nearest to the named line.
 * A bare name is not enough, because it also matches where the function starts, and neither is the name of a file
 * in the change, because it also matches where that file is imported.
 */
function settle(point: string, path: string, named: number, files: Map<string, Map<number, string>>): number | null {
  const lines = files.get(path)!;
  const names = [...files.keys()].map((f) => f.toLowerCase()).flatMap((f) => [f, f.slice(f.lastIndexOf('/') + 1)]);
  const quoted = quotes(point).filter((code) => !names.includes(code.toLowerCase().replace(/:L?\d+(?:-L?\d+)?$/i, '')));
  if (quoted.some((code) => lines.get(named)?.includes(code))) return named;
  for (const code of quoted) {
    const holding = [...lines].filter(([, text]) => text.includes(code)).map(([line]) => line);
    if (holding.length) return holding.reduce((best, line) => (Math.abs(line - named) < Math.abs(best - named) ? line : best));
  }
  return lines.has(named) ? named : null;
}

/**
 * Where the text after the last list item starts, or -1. As in Markdown, a paragraph at the edge after a blank row is
 * not part of the item. When an earlier item has one too, the model explains its points that way, so it all stays.
 */
function closing(blocks: readonly { point: boolean; rows: string[]; prose?: number }[]): number {
  const points = blocks.filter((b) => b.point);
  return points.slice(0, -1).some((b) => b.prose) ? -1 : (points.at(-1)?.prose ?? -1);
}

/** The text of a list item without its marker, with what hung under it moved to the left. */
function unlist(rows: string[]): string {
  const marker = /^\s*(?:[-*+•]|\d+[.)])\s+/.exec(rows[0]!)?.[0].length ?? 0;
  const [first, ...rest] = rows;
  const hang = new RegExp(`^ {0,${marker}}`);
  return [first!.slice(marker), ...rest.map((r) => r.replace(hang, ''))].join('\n').trim();
}

/**
 * True when an earlier review already commented on this line, or quoted the same code in this file. It may
 * still be a new problem, and the words differ from one review to the next, so nothing here can tell. Text
 * that stands on several lines, such as a closing bracket, only counts on the same line.
 */
function commentedOn(point: LineComment, files: Map<string, Map<number, string>>, earlier: readonly EarlierComment[]): boolean {
  const lines = files.get(point.path)!;
  const code = lines.get(point.line)!.trim();
  const alone = [...lines.values()].filter((l) => l.trim() === code).length === 1;
  // A file name in backticks is not code, and most points have one.
  const quoted = quotes(point.body).filter((q) => ![...files.keys()].some((p) => q.startsWith(p)));
  return earlier.some(
    (e) =>
      e.path === point.path &&
      ((e.code.trim() === code && (alone || e.line === point.line)) || quotes(e.body).some((q) => quoted.includes(q))),
  );
}

/**
 * `limit` is for the whole pull request, so the comments that earlier reviews left count towards it. A point
 * on code they commented on stays in the review itself: that never piles up on the line, and never hides a new problem.
 */
export function splitReview(
  text: string,
  diff: string,
  { limit = MAX_LINE_COMMENTS, earlier = [] }: { limit?: number; earlier?: readonly EarlierComment[] } = {},
): { body: string; comments: LineComment[] } {
  const whole = { body: text, comments: [] };
  const files = linesInDiff(diff);
  const place = placeFinder([...files.keys()]);
  if (!place) return whole;

  // Blocks of the review: a point, or the text around the points.
  const blocks: { point: boolean; rows: string[]; item?: boolean; prose?: number }[] = [];
  let fence = '';
  let indent: number | undefined;
  for (const row of text.split(/\r?\n/)) {
    const mark = /^\s*(```|~~~)/.exec(row)?.[1];
    const last = blocks.at(-1);
    if (fence || mark) {
      if (!fence) fence = mark!;
      else if (mark === fence) fence = '';
      if (last) last.rows.push(row);
      else blocks.push({ point: false, rows: [row] });
      continue;
    }
    const depth = row.length - row.trimStart().length;
    const item = /^\s*(?:[-*+•]|\d+[.)])\s/.test(row) && depth <= (indent ?? depth);
    const opens = place.exec(row);
    const led = !item && depth === 0 && opens !== null && /^[\s*_`"'[(]*$/.test(row.slice(0, opens.index));
    if (item || led) {
      indent = depth;
      blocks.push({ point: true, rows: [row], item });
    } else if (!last || /^#{1,6}\s/.test(row)) blocks.push({ point: false, rows: [row] });
    else {
      if (last.item && depth === 0 && row && !last.rows.at(-1)!.trim()) last.prose ??= last.rows.length;
      last.rows.push(row);
    }
  }
  const end = closing(blocks);
  if (end > 0) {
    const at = blocks.map((b) => b.point).lastIndexOf(true);
    blocks.splice(at + 1, 0, { point: false, rows: blocks[at]!.rows.splice(end) });
  }

  const comments: LineComment[] = [];
  const kept: string[] = [];
  const room = limit - earlier.length;
  for (const { point, rows } of blocks) {
    const found = point ? place.exec(rows.join('\n')) : null;
    const path = found && fileNamed(found[1]!, files);
    const line = path ? settle(rows.join('\n'), path, Number(found[2]), files) : null;
    const comment = path && line !== null ? { path, line, body: unlist(rows) } : null;
    if (comment && comments.length < room && !comments.some((c) => c.path === comment.path && c.line === comment.line) && !commentedOn(comment, files, earlier)) comments.push(comment);
    else kept.push(rows.join('\n').trimEnd());
  }
  if (comments.length === 0) return whole;
  const count = comments.length === 1 ? '1 point is on the line it is about.' : `${comments.length} points are on the lines they are about.`;
  const [verdict = '', ...others] = kept.join('\n').split('\n');
  return { body: [verdict, count, others.join('\n').trim()].filter(Boolean).join('\n\n'), comments };
}
