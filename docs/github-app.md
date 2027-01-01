# GitHub app

The Versimo GitHub app connects a repository to a Versimo project. It does two things and no more:

1. It reads the repository's tags to find your modules and their versions.
2. It opens pull requests for drafts and patches, with auto merge turned on, so they merge once your checks are green.

It never pushes to `main`. Every change arrives as a normal pull request that your branch rules and reviews apply to.

## Modules and versions come from tags

Tag each release of a module as `module/vX.Y.Z`:

```sh
git tag -s billing/v2.4.0 -m "billing 2.4.0"
git push origin billing/v2.4.0
```

The module is a lower-case slug, the same rule as the record's `module` field. Other tags, such as `v1.0.0` or `packages/go/v0.2.0`, are ignored.

For a module with no record yet, Versimo starts one from its tags: current is the newest stable version, last is the one before it, next is empty and rollout is 0. Pre-release tags such as `billing/v2.5.0-rc.1` are listed but never become current on their own. You choose when to draft next.

## Permissions

| Permission | Level | Why |
| --- | --- | --- |
| Metadata | Read | Required by GitHub for every app |
| Contents | Write | Read code, tags and the [guide files](../api/README.md#the-repository-guide) the release check uses, and create the branch a pull request comes from |
| Pull requests | Write | Open pull requests, turn on auto merge and post the release check |

Events: `create` (a new tag adds its module) and `pull_request` (release check on opened, reopened, pushed to or ready pull requests when the project has an AI key or free credits), and `pull_request_review_comment` (an answer to one of Versimo's comments can teach the project's release check memory). An app registered before December 2026 has to be given the last one by hand, under Permissions and events. GitHub also sends `installation` events, so uninstalling the app disconnects its projects.

GitHub has no permission for "create branches but not push to main". Contents write is the narrowest level that lets an app open a pull request from its own branch. Versimo keeps the promise in two ways:

- **In the code.** The client in `versimo/github` has exactly one write: it creates a new branch from the base, commits to it and opens a pull request. It creates refs and never updates or deletes one, and it refuses a head branch named `main`, `master`, the default branch or the base. There is no code path that moves an existing branch.
- **In your repository.** Add a branch ruleset on your default branch that requires a pull request before merging. Then no app, Versimo included, can push to it directly.

Auto merge needs "Allow auto-merge" on in the repository's settings. When it is off, the pull request still opens and Versimo tells you auto merge could not be turned on.

## Using it from code

The pieces the Versimo app uses are in the library, under `versimo/github`. They use `fetch` and WebCrypto only, so they run on Node 20, Cloudflare Workers and Deno.

```ts
import { createAppJwt, getInstallationToken, createGitHub, recordFromTags } from 'versimo/github';

const jwt = await createAppJwt({ appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY });
const { token } = await getInstallationToken({ jwt, installationId });
const github = createGitHub({ token });

const modules = await github.moduleVersions('acme', 'shop');
// { billing: ['2.4.0', '2.3.1'], search: ['1.0.0'] }
const record = recordFromTags('billing', modules.billing!);

const pr = await github.openPullRequest({
  owner: 'acme',
  repo: 'shop',
  head: 'versimo/billing-v2.4.1',
  title: 'billing 2.4.1',
  files: [{ path: 'src/billing/fix.ts', content: '...' }],
});
// { number: 7, url: '...', autoMerge: true }
```

Check webhooks before you trust them:

```ts
import { verifyWebhookSignature } from 'versimo/github';

const body = await request.text();
if (!(await verifyWebhookSignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256')))) {
  return new Response('bad signature', { status: 401 });
}
```

## Registering the app

This is done once, by the owner of the `luca-sia` organisation. The manifest is in [`github-app/manifest.json`](../github-app/manifest.json).

1. Run `api/scripts/register-github-app.ts` on a machine that can write to the password vault, behind a private https address. It prints one link. The steps are in [api/README.md](../api/README.md#registering-the-github-app).
2. Open the link, sign in to GitHub and press Create once. GitHub makes the keys (its [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)) and the script saves them in the vault. Nobody copies a code or a key.
3. Run the Deploy API workflow with the action `github-app`. It gives the keys to the API Worker in a new version, through next and promote.

Keep "Request user authorization (OAuth) during installation" on, as the manifest sets it. The API checks with the installer's own token that they can see the installation before it connects a repo.

The webhook and callback URLs in the manifest point at the API Worker on `versimo.dev`: `/api/github/webhook` and `/app/github/callback`.

## Connecting a repo in the app

On a project, Connect GitHub sends you to `GET /api/projects/:id/github/connect`, which goes on to GitHub. If the app is not installed yet, GitHub asks which repos it may see. If it is installed in one place, that one is used. If it is installed in several, you pick the account. `GET /api/projects/:id/github/install` always opens GitHub's install page, to add an account or a repo. Back in the app, a single repo connects at once. With several, you pick one. Only repos you can push to yourself are offered. In an organisation where you may only ask for the app, an owner approves it first, then you press Connect GitHub again. Every module with a stable tag is added to the project, and later a new module's first stable tag adds it. Tags never change a module that exists.
