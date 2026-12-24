import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/deploy-api.yml', import.meta.url), 'utf8');

/** The working directory and pathspecs the Decide step runs its git diff with. */
function decideStep(): { cwd: string; paths: string[] } {
  const start = workflow.indexOf('- name: Decide');
  assert.ok(start >= 0, 'deploy-api.yml has a Decide step');
  const end = workflow.indexOf('\n      - ', start + 1);
  const step = workflow.slice(start, end < 0 ? undefined : end);
  const jobDefault = /defaults:\s*\n\s*run:\s*\n\s*working-directory:\s*(\S+)/.exec(workflow)?.[1] ?? '.';
  const cwd = /^\s*working-directory:\s*(\S+)/m.exec(step)?.[1] ?? jobDefault;
  const diff = /git diff --quiet HEAD~1 HEAD -- ([^;]+);/.exec(step);
  assert.ok(diff, 'the Decide step compares HEAD~1 with HEAD');
  return { cwd, paths: (diff[1] ?? '').trim().split(/\s+/) };
}

const repo = mkdtempSync(join(tmpdir(), 'versimo-decide-'));
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'pipe',
  });
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

git('init', '-q');
for (const path of ['api/package.json', 'api/src/index.ts', 'src/index.ts', 'package.json', 'docs/notes.md']) write(path, 'one\n');
git('add', '-A');
git('commit', '-qm', 'base');

after(() => rmSync(repo, { recursive: true, force: true }));

/** True when the Decide step would deploy after a commit that writes these files. */
function deploysAfter(files: string[]): boolean {
  for (const path of files) write(path, `${Math.random()}\n`);
  git('add', '-A');
  git('commit', '-qm', 'change');
  const { cwd, paths } = decideStep();
  const res = spawnSync('git', ['diff', '--quiet', 'HEAD~1', 'HEAD', '--', ...paths], { cwd: join(repo, cwd) });
  assert.ok(res.status === 0 || res.status === 1, `git diff failed: ${res.stderr}`);
  return res.status === 1;
}

describe('deploy-api.yml Decide step', () => {
  it('deploys when only a migration is added', () => {
    assert.equal(deploysAfter(['api/migrations/0099_new.sql']), true);
  });

  it('deploys when only the api scripts or config change', () => {
    assert.equal(deploysAfter(['api/scripts/release.ts']), true);
    assert.equal(deploysAfter(['api/wrangler.jsonc']), true);
  });

  it('deploys when only the shared root src changes', () => {
    assert.equal(deploysAfter(['src/index.ts']), true);
  });

  it('skips a merge that leaves the api alone', () => {
    assert.equal(deploysAfter(['docs/notes.md']), false);
  });
});

describe('deploy-api.yml Release step', () => {
  const release = workflow.slice(workflow.indexOf('- name: Release'));

  it('asks whether current was built from this commit before it uploads next', () => {
    const built = release.indexOf('release -- built "$COMMIT"');
    const upload = release.indexOf('release -- next patch');
    assert.ok(built >= 0 && upload > built, 'built is read first');
    assert.match(release, /built=\$\(npm run --silent release -- built "\$COMMIT"\)/, 'a failed read stops the step, it is not taken as "no"');
    assert.match(release, /if \[ "\$built" = yes \]; then[\s\S]*else[\s\S]*release -- next patch --commit "\$COMMIT"[\s\S]*release -- promote[\s\S]*fi/);
  });

  it('uses the commit CI ran for, not the newest main', () => {
    assert.match(release, /COMMIT: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}/);
  });
});
