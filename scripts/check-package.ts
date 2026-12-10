import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export interface PackedFile {
  path: string;
  text: string;
}

const ALLOWED = [/^dist\//, /^schema\//, /^github-app\//, /^docs\//, /^(README|CHANGELOG)\.md$/, /^LICENSE$/, /^package\.json$/];

const SECRETS: [string, RegExp][] = [
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['PostHog key', /ph[cx]_[A-Za-z0-9]{20,}/],
  ['Versimo key', /v[dr]k_[A-Za-z0-9_-]{16,}/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['connection string with a password', /\b(postgres|postgresql|mysql|redis):\/\/[^\s:@/]+:[^\s@.]{3,}@/],
];

const INTERNAL = /\b(1password|op:\/\/|pg-one|lucaversia|ls0|clickup|tasks\.lucasia\.ai)\b/i;

function comments(path: string, text: string): number {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const seen = new Set<number>();
  const collect = (ranges: ts.CommentRange[] | undefined) => ranges?.forEach((r) => seen.add(r.pos));
  const visit = (node: ts.Node) => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(text, node.getEnd()));
    node.forEachChild(visit);
  };
  visit(source);
  collect(ts.getLeadingCommentRanges(text, source.endOfFileToken.getFullStart()));
  return seen.size;
}

export function findProblems(files: PackedFile[]): string[] {
  const problems: string[] = [];
  for (const { path, text } of files) {
    if (!ALLOWED.some((re) => re.test(path))) problems.push(`${path}: not a file the package should ship`);
    if (path.endsWith('.map')) problems.push(`${path}: source map`);
    if (/sourceMappingURL/.test(text)) problems.push(`${path}: source map link`);
    if (/^dist\/.*\.(js|d\.ts)$/.test(path)) {
      const n = comments(path, text);
      if (n > 0) problems.push(`${path}: ${n} comment${n === 1 ? '' : 's'}`);
    }
    for (const [name, re] of SECRETS) if (re.test(text)) problems.push(`${path}: possible ${name}`);
    const internal = INTERNAL.exec(text);
    if (internal) problems.push(`${path}: internal name "${internal[0]}"`);
  }
  return problems;
}

function packedFiles(root: string): PackedFile[] {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
  const [pack] = JSON.parse(out) as { files: { path: string }[] }[];
  if (!pack) throw new Error('npm pack listed nothing');
  return pack.files.map(({ path }) => ({ path, text: readFileSync(resolve(root, path), 'utf8') }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), '../..');
  const files = packedFiles(root);
  if (!files.some((f) => f.path.startsWith('dist/'))) {
    console.error('Nothing in dist. Run npm run build first.');
    process.exit(1);
  }
  const problems = findProblems(files);
  for (const p of problems) console.error(p);
  if (problems.length > 0) process.exit(1);
  console.log(`${files.length} packed files checked, nothing leaks.`);
}
