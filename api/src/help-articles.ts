/** One help article. `words` are other words customers use for it. They are for matching only and are never sent out. */
export interface HelpArticle {
  readonly id: string;
  readonly title: string;
  /** Plain text, with a blank line between paragraphs. */
  readonly text: string;
  readonly words: readonly string[];
}

export const HELP_ARTICLES: readonly HelpArticle[] = [
  {
    id: 'last-current-next',
    title: 'What do last, current and next mean?',
    text: `Each module has three versions.

Current is the version most users get. Next is the new version you are testing with a share of your users. It can be empty. Last is the version that was current before, and it is your way back.

The same user always lands in the same place, so they do not flip between versions on each visit. Your app needs to give a user id for that. Without one, the user gets current. If a module is marked unhealthy, users get last when there is one.`,
    words: ['versions', 'slots'],
  },
  {
    id: 'start-a-project',
    title: 'How do I start a project and add a module?',
    text: `Sign in with your Lucasia account. If you have no project yet, type a name under Make your first project and press Add project. Later you can add more in Settings, under Project.

A module is one part of your product that you release on its own, such as billing or search. On the Modules page, type its name in lower case, give its current version, such as 1.0.0, and press Add module. You can also give a last version.

If you connect a GitHub repository, modules are added from its tags.`,
    words: ['create', 'setup', 'signup'],
  },
  {
    id: 'connect-github',
    title: 'How do I connect GitHub?',
    text: `Open Settings, then Integrations, and press Connect GitHub on the GitHub repository card. On GitHub you choose which repositories the Versimo app can see. Back in Versimo, pick the repository for your project if there is more than one.

Versimo adds one module for each module name that has a stable tag, such as billing/v2.4.0. Tags never change a module you already have.

In an organisation where you can only ask for the app, an owner must approve it first. Then press Connect GitHub again.

To stop, press Disconnect GitHub. The app stays installed until you remove it on GitHub.`,
    words: ['disconnect', 'link', 'repository', 'tags'],
  },
  {
    id: 'repository-not-listed',
    title: 'Why is my repository missing from the list?',
    text: `Versimo lists only repositories that the Versimo app can see and that you can push to yourself.

If yours is not there, press Change what the app can see on GitHub, under the list on the GitHub repository card. Add the repository there.

The list is kept for a short time. If you see the button Choose a repository or Choose another repository, press it to load the list again. In an organisation, an owner may need to approve the app first.`,
    words: ['repository', 'dropdown', 'github', 'absent'],
  },
  {
    id: 'release-next',
    title: 'How do I release a new version to a share of users?',
    text: `On the Modules page, find your module. In the Next column, type a version higher than current and press Draft. Next starts at 0%, so nobody gets it yet.

Then move the Next share slider. At 10%, about one user in ten gets next. Raising the share only adds users, so nobody on next is moved back.

Apps that read records from Versimo pick up the change after their cache time. They need to give a user id to put users on next.`,
    words: ['rollout', 'roll', 'draft', 'percent', 'percentage', 'canary', 'gradual', 'slider', 'deploy', 'ship'],
  },
  {
    id: 'promote',
    title: 'How do I promote next?',
    text: `When next has run for long enough and looks good, press Promote on the module's row on the Modules page.

Next becomes current, so everyone gets it. The old current becomes last, so you can go back to it. Next is then empty and its share goes back to 0%.

The change shows in the project history. Your apps pick it up after their cache time.`,
    words: ['promotion', 'everyone', 'everybody'],
  },
  {
    id: 'roll-back',
    title: 'How do I roll back to the last version?',
    text: `On the Modules page, press Roll back on the module's row. Last becomes current again. The failed version and any next are dropped.

After that, last is empty until your next promote. The Roll back button stays off while there is no last.

To fix the problem, draft a patch such as 2.4.1 and release it as usual. If your project has a connected repository and release checks set up, Versimo also tries to draft the fix as a pull request for you to check. It needs tags for both versions. On free credits it uses one.`,
    words: ['rollback', 'revert', 'undo', 'previous', 'break', 'broke', 'broken', 'bad', 'fail', 'crash', 'patch'],
  },
  {
    id: 'automatic-rollback',
    title: 'Does Versimo roll back on its own?',
    text: `Not by itself in the hosted app. versimo.dev does not watch your modules.

Automatic rollback comes from the health monitor in the versimo library, which runs in your own code. You set limits for each module, such as an error rate, a latency or a health check URL. When current fails a check, the monitor moves your record back to last and sends an alert. If there is no last, it only alerts.

To keep versimo.dev in step, have your code report the rollback with your deploy key.`,
    words: ['automatic', 'automatically', 'monitor', 'monitoring', 'health', 'checks', 'errors', 'latency', 'unhealthy', 'watch'],
  },
  {
    id: 'free-ai-reviews',
    title: 'How do I turn on free release checks, and what are the limits?',
    text: `Connect your GitHub repository. Then open Settings, Integrations, and press Use free credits on the Release checks card.

You get 100 credits a month, shared by your projects. One release check or patch draft uses one. They reset on the 1st (UTC). Everyone on free credits also shares a daily amount, which can run out first.

The free AI is a basic model and can be wrong. On a long change it gives points to check, with no verdict. Your code is sent to Cloudflare, or as a backup to OpenRouter and the model provider it picks.`,
    words: ['credits', 'limit', 'reviewer', 'quota'],
  },
  {
    id: 'no-ai-review',
    title: 'Why did my pull request get no release check?',
    text: `Check that the project has a connected repository, and either free credits turned on or your own key.

Drafts are skipped. So are pull requests from people who cannot push to the repository. A release check starts when a pull request is opened, reopened, pushed to or marked ready. If you have just turned release checks on, push a commit.

A very large change gets no release check, and you get a note instead. With free credits, your 100 or the shared daily amount may be used up. A new pull request normally gets a note about that.`,
    words: ['pr', 'comment', 'skipped', 'posted'],
  },
  {
    id: 'own-anthropic-key',
    title: 'How do I use my own Anthropic key, and what are the quality choices?',
    text: `Open Settings, Integrations. On the Release checks card, paste your key, choose a Quality and press Connect key. The key is checked with Anthropic, then sealed. Only its last characters are shown.

The choices are Fast, Balanced and Best. Fast is the quickest. Best uses the strongest model. Anthropic bills the owner of the key, and no free credits are used.

To change the quality later, choose it and press Save. Press Remove key to stop. Release checks then stop too.`,
    words: ['claude', 'api', 'byok', 'model', 'fast', 'balanced', 'best', 'review'],
  },
  {
    id: 'review-rules',
    title: 'How do I tell the release check about our rules?',
    text: `Write them in Settings, Integrations, on the Release check instructions card, and press Save instructions. You can use up to 4,000 characters. Do not put passwords or keys there.

The release check also reads guide files from your default branch: .versimo/review.md, .versimo/memory.md, and the first of AGENTS.md, AGENT.md or CLAUDE.md. A change to a guide counts once it is merged.

These are background for the release check. They cannot make it approve a change or hide a finding.`,
    words: ['instructions', 'guide', 'guidelines', 'coding', 'standards', 'conventions', 'agents', 'reviewer'],
  },
  {
    id: 'keys',
    title: 'What are the read key and the deploy key?',
    text: `Create them in Settings, under Keys.

The read key lets your apps read module records, which hold version numbers and the share on next. It is fine inside a browser or app bundle.

The deploy key lets your CI add, draft, roll out, promote and roll back modules. Keep it in CI secrets only.

Each key is shown once, so copy it then. A key stops working when it is rotated or removed. If you lose one, rotate it and update your app or CI. An old read key may still get answers cached for a short time.`,
    words: ['token', 'secret', 'ci', 'rotate', 'lost', 'pipeline', 'expired', 'invalid'],
  },
  {
    id: 'posthog',
    title: 'How do I connect PostHog?',
    text: `Open Settings, Integrations, and find PostHog flags. Choose the region, give your project number and a personal API key with feature flag read and write. Then press Connect PostHog.

Each module gets a flag named after it, such as versimo-billing. The Next share slider writes it. Only the module name and the share are sent.

If PostHog cannot be updated, your change is still saved. Disconnecting leaves the flags in your PostHog.`,
    words: ['feature', 'flags', 'analytics'],
  },
  {
    id: 'slack-alerts',
    title: 'How do I get alerts in Slack?',
    text: `Create an incoming webhook in Slack. Then open Settings, Integrations, find Slack alerts, paste the address and press Save and send test. A test message is sent first.

After that, each promote and rollback posts one line to your channel. Drafting next and moving the share post nothing. Versimo does not send email alerts.

To stop the messages, press Remove webhook.`,
    words: ['notification', 'notifications', 'notify', 'notified', 'channel', 'webhook'],
  },
  {
    id: 'older-history',
    title: 'Where is my older history, and how do I ask for it?',
    text: `The History page shows the last 50 changes to your project. The free plan keeps 7 days of history online.

For anything older, open Settings, Project, and find History archive and your data. Choose the From and To days, then press Ask for this range.

The request appears on the same card. It shows whether it is done, or the date the answer is due.`,
    words: ['archive', 'archived', 'past', 'ago', 'changes', 'log', 'audit'],
  },
  {
    id: 'delete-and-export',
    title: 'How do I delete a project, or export or delete my data?',
    text: `To delete a project, open Settings, Project, and press Delete project. Its modules, history, keys and app update files go with it, and apps using its keys stop getting records. This cannot be undone. Flags in your PostHog stay there. You cannot delete a single module on its own.

For a copy of your Versimo data, use data export in your Lucasia account. The copy does not include your keys. Deleting your Lucasia account also erases your Versimo data.

Archived history is removed later, not at the same moment.`,
    words: ['remove', 'erase', 'download', 'gdpr'],
  },
  {
    id: 'code-privacy',
    title: 'Where does my code go during a release check?',
    text: `It depends on how the project pays for release checks.

A release check sends the changed code, the pull request title and description, and your review instructions, guide files and lessons.

With free credits, these go to Cloudflare, which does not train on prompts or keep them. As a backup they can go to OpenRouter and the model provider it picks. Each backup request asks for zero data retention and no data collection.

With your own Anthropic key, they go only to Anthropic, under the terms you have with them.

No code goes to the free model unless the project has asked for free credits.`,
    words: ['privacy', 'private', 'train', 'training', 'send', 'sent', 'stored', 'source', 'cloudflare', 'openrouter'],
  },
  {
    id: 'install',
    title: 'How do I install the library, and which languages are there?',
    text: `For TypeScript and JavaScript, including React Native, run npm install versimo. It needs Node 20 or later.

For Python 3.10 and later, run pip install versimo.

For Go 1.22 and later, run go get github.com/luca-sia/versimo/packages/go.

For Kotlin and Android, add dev.versimo:versimo from GitHub Packages, which needs a GitHub token.

For Swift and iOS, add https://github.com/luca-sia/versimo with Swift Package Manager.

Each language gives the same answer for the same record and user.`,
    words: ['package', 'sdk', 'npm', 'pip', 'python', 'golang', 'typescript', 'javascript', 'kotlin', 'android', 'swift', 'ios', 'node', 'react'],
  },
  {
    id: 'account',
    title: 'How do I change my name, email or password?',
    text: `You sign in to Versimo with your Lucasia account. Your name, email and password belong to that account, so change them there and not in Versimo. Versimo never receives your password.

Versimo reads your name and verified email each time you sign in. After a change, press Sign out and sign in again to see it here.`,
    words: ['reset', 'address', 'login', 'password', 'username', 'profile'],
  },
];
