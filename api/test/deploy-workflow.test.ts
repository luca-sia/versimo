import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const diff = /git diff --quiet HEAD~1 HEAD -- ([^\n;|]+)/.exec(step);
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

describe('deploy-api.yml concurrency and checkout', () => {
  it('keeps queue: max on the deploy concurrency group', () => {
    const concurrency = workflow.slice(workflow.indexOf('concurrency:'), workflow.indexOf('\njobs:'));
    assert.match(concurrency, /^\s*group: versimo-api-deploy$/m);
    assert.match(concurrency, /^\s*cancel-in-progress: false$/m);
    assert.match(concurrency, /^\s*queue: max$/m);
  });

  it('checks out full history and disables git prompts in Decide', () => {
    const checkout = workflow.slice(workflow.indexOf('actions/checkout'), workflow.indexOf('- name: Decide'));
    assert.match(checkout, /fetch-depth: 0/);
    const decide = workflow.slice(workflow.indexOf('- name: Decide'), workflow.indexOf('\n      - ', workflow.indexOf('- name: Decide')));
    assert.match(decide, /GIT_TERMINAL_PROMPT: '0'/);
    assert.doesNotMatch(decide, /--depth/);
  });
});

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

  it('adds the GitHub app keys only by hand, to a new version of the same code', () => {
    const read = workflow.slice(workflow.indexOf('- name: Read the GitHub app keys'), workflow.indexOf('- name: Release'));
    assert.match(read, /if: env\.ACTION == 'github-app' && env\.DRY_RUN == 'false'/);
    const branch = release.slice(release.indexOf('github-app)'));
    const at = ['built "$COMMIT"', "trap 'rm -f \"$keys\"' EXIT", 'umask 077', '--secrets-file "$keys"', 'release -- promote'].map((s) => branch.indexOf(s));
    assert.ok(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]!)), `the steps are in order: ${at.join(', ')}`);
    assert.doesNotMatch(workflow, /secret put/, 'a secret never goes live outside next and promote');
  });

  it('writes the five values the Worker needs, with the private key as GitHub gave it', () => {
    const script = /node -e '([\s\S]+?)' > "\$keys"/.exec(release)![1]!;
    const env = { APP_ID: '42', CLIENT_ID: 'ci', CLIENT_SECRET: 'cs', WEBHOOK_SECRET: 'ws', PRIVATE_KEY_BASE64: Buffer.from('-----BEGIN\nkey\n').toString('base64') };
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' })), {
      GITHUB_APP_ID: '42',
      GITHUB_CLIENT_ID: 'ci',
      GITHUB_CLIENT_SECRET: 'cs',
      GITHUB_WEBHOOK_SECRET: 'ws',
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN\nkey\n',
    });
    assert.notEqual(spawnSync(process.execPath, ['-e', script], { env: { ...env, PRIVATE_KEY_BASE64: '' } }).status, 0, 'an empty value stops it');
  });

  it('uses the commit CI ran for, not the newest main', () => {
    assert.match(release, /COMMIT: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}/);
  });
});

// Run the actual workflow shell against local Git history, without live services.
describe('deploy-api.yml stale deployment guard', () => {
  const start = workflow.indexOf('- name: Decide');
  const step = workflow.slice(start, workflow.indexOf('\n      - ', start + 1));
  const script = step.split('run: |\n')[1]!.split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
  function decide(event = 'workflow_run', action = 'deploy', cwd = repo) {
    const output = join(cwd, '.git', 'decision-output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd,
      env: { ...process.env, GITHUB_EVENT_NAME: event, ACTION: action, GITHUB_OUTPUT: output, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
    });
    return { status: result.status, output: readFileSync(output, 'utf8'), stderr: result.stderr };
  }

  it('releases A then B, but skips a late second run of A', () => {
    git('remote', 'add', 'origin', repo);
    deploysAfter(['api/src/index.ts']);
    const a = git('rev-parse', 'HEAD').toString().trim();
    git('update-ref', 'refs/heads/main', a);
    assert.equal(decide().output, 'run=true\n');
    deploysAfter(['api/src/index.ts']);
    const b = git('rev-parse', 'HEAD').toString().trim();
    git('update-ref', 'refs/heads/main', b);
    assert.equal(decide().output, 'run=true\n');
    git('checkout', '--detach', a);
    assert.equal(decide().output, 'run=false\n');
    assert.equal(decide('workflow_dispatch').output, 'run=false\n');
    git('checkout', '--detach', b);
  });

  it('keeps the existing API path filter at the latest main', () => {
    deploysAfter(['docs/notes.md']);
    git('update-ref', 'refs/heads/main', 'HEAD');
    assert.equal(decide().output, 'run=false\n');
    assert.equal(decide('workflow_dispatch').output, 'run=true\n');
  });

  it('still deploys a superseded API merge when later main commits leave the API alone (LV-4290)', () => {
    deploysAfter(['api/src/index.ts']);
    const b = git('rev-parse', 'HEAD').toString().trim();
    deploysAfter(['docs/notes.md']);
    const c = git('rev-parse', 'HEAD').toString().trim();
    git('update-ref', 'refs/heads/main', c);
    git('checkout', '--detach', b);
    assert.equal(decide().output, 'run=true\n', 'B deploys, C has no API change to deploy');
    git('checkout', '--detach', c);
    assert.equal(decide().output, 'run=false\n', 'C itself has nothing to deploy');
    deploysAfter(['api/src/index.ts']);
    const d = git('rev-parse', 'HEAD').toString().trim();
    git('update-ref', 'refs/heads/main', d);
    git('checkout', '--detach', b);
    assert.equal(decide().output, 'run=false\n', 'a later API merge D will carry B');
    git('checkout', '--detach', d);
  });

  it('skips a rerun of X when main returns to the same API tree after a revert (LV-4290)', () => {
    deploysAfter(['api/src/index.ts']);
    const x = git('rev-parse', 'HEAD').toString().trim();
    const api = readFileSync(join(repo, 'api/src/index.ts'), 'utf8');
    deploysAfter(['api/src/index.ts']);
    write('api/src/index.ts', api);
    git('add', '-A');
    git('commit', '-qm', 'revert');
    const q = git('rev-parse', 'HEAD').toString().trim();
    assert.equal(spawnSync('git', ['diff', '--quiet', x, q, '--', 'api', 'src', 'package.json', 'package-lock.json'], { cwd: repo }).status, 0);
    git('update-ref', 'refs/heads/main', q);
    git('checkout', '--detach', x);
    assert.equal(decide().output, 'run=false\n', 'same tree at main does not prove no API change happened');
    assert.equal(decide('workflow_dispatch').output, 'run=false\n');
    git('checkout', '--detach', q);
  });

  it('fetches a moved main from a separate origin into a depth 2 checkout', () => {
    const root = mkdtempSync(join(tmpdir(), 'versimo-decide-origin-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const checkout = join(root, 'checkout');
    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    };
    try {
      mkdirSync(origin);
      mkdirSync(work);
      mkdirSync(checkout);
      run(origin, 'init', '-q', '--bare');
      run(work, 'init', '-q');
      put('api/src/index.ts', 'one\n');
      put('docs/notes.md', 'one\n');
      run(work, 'add', '-A');
      run(work, 'commit', '-qm', 'base');
      run(work, 'remote', 'add', 'origin', origin);
      put('docs/notes.md', 'between\n');
      run(work, 'add', '-A');
      run(work, 'commit', '-qm', 'earlier');
      put('api/src/index.ts', 'two\n');
      run(work, 'add', '-A');
      run(work, 'commit', '-qm', 'api change');
      const x = run(work, 'rev-parse', 'HEAD').toString().trim();
      run(work, 'push', '-q', 'origin', 'HEAD:main');
      put('docs/notes.md', 'two\n');
      run(work, 'add', '-A');
      run(work, 'commit', '-qm', 'docs only');
      const c = run(work, 'rev-parse', 'HEAD').toString().trim();
      run(work, 'push', '-q', 'origin', 'HEAD:main');
      run(checkout, 'init', '-q');
      run(checkout, 'remote', 'add', 'origin', origin);
      run(checkout, 'fetch', '-q', '--depth', '2', 'origin', x);
      run(checkout, 'checkout', '-q', '--detach', 'FETCH_HEAD');
      assert.equal(existsSync(join(checkout, '.git', 'shallow')), true, 'the checkout is shallow');
      assert.equal(run(checkout, 'rev-list', '--count', 'HEAD').toString().trim(), '2', 'the checkout has depth 2');
      assert.notEqual(spawnSync('git', ['cat-file', '-e', c], { cwd: checkout }).status, 0, 'the later main commit is not in the checkout yet');
      assert.equal(decide('workflow_run', 'deploy', checkout).output, 'run=true\n', 'the fetch brings main in from the separate origin');
      assert.equal(spawnSync('git', ['cat-file', '-e', c], { cwd: checkout }).status, 0, 'main was fetched into the checkout');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips a commit that main no longer contains', () => {
    deploysAfter(['api/src/index.ts']);
    const x = git('rev-parse', 'HEAD').toString().trim();
    git('checkout', '--detach', 'HEAD~1');
    deploysAfter(['docs/notes.md']);
    git('update-ref', 'refs/heads/main', 'HEAD');
    git('checkout', '--detach', x);
    assert.equal(decide().output, 'run=false\n');
    git('checkout', '--detach', 'refs/heads/main');
  });

  it('fails closed when main cannot be resolved, but permits explicit rollback and status', () => {
    git('remote', 'set-url', 'origin', join(repo, 'missing-remote'));
    assert.notEqual(decide().status, 0);
    assert.equal(decide().output, '');
    for (const action of ['rollback', 'status']) {
      assert.equal(decide('workflow_dispatch', action).output, 'run=true\n');
    }
    git('remote', 'set-url', 'origin', repo);
    git('update-ref', '-d', 'refs/heads/main');
    assert.notEqual(decide().status, 0);
    assert.equal(decide().output, '');
  });
});
