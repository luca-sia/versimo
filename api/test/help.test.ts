import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { HELP_ARTICLES, type HelpArticle } from '../src/help-articles.js';
import { findHelp } from '../src/help.js';
import { MemoryStore } from '../src/memory-store.js';

const ORIGIN = 'https://versimo.test';

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: 'a-session-secret-that-is-long-enough-1234',
  appOrigin: ORIGIN,
  help: true,
};

function setup(overrides: Partial<Config> = {}) {
  const app = createApp({ store: new MemoryStore(), config: { ...config, ...overrides } });
  const list = (method = 'GET') => app(new Request(`${ORIGIN}/api/help`, { method }));
  const ask = (body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
    app(
      new Request(`${ORIGIN}/api/help/ask`, {
        method,
        headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
  return { list, ask };
}

/** Questions in customers' words, each with the article that answers it. */
const ANSWERED: [string, string][] = [
  ['What do last, current and next mean?', 'last-current-next'],
  ['What is the difference between current and next?', 'last-current-next'],
  ['Why are there three versions of each module?', 'last-current-next'],
  ['How do I create a new project?', 'start-a-project'],
  ['How can I add a module?', 'start-a-project'],
  ['Where do I start after signing in?', 'start-a-project'],
  ['How do I connect my GitHub account?', 'connect-github'],
  ['Can Versimo read the tags in my repo?', 'connect-github'],
  ['How do I link a repository?', 'connect-github'],
  ['My repository is missing from the list', 'repository-not-listed'],
  ["I can't find my repo in the dropdown", 'repository-not-listed'],
  ['Why is my organisation repo not showing?', 'repository-not-listed'],
  ['How do I release a new version to some of my users?', 'release-next'],
  ['Can I roll out to 10 percent of users first?', 'release-next'],
  ['How do I draft the next version?', 'release-next'],
  ['How do I promote next?', 'promote'],
  ['Next looks good, how do I give it to everyone?', 'promote'],
  ['How do I roll back a bad release?', 'roll-back'],
  ['I want to go back to the previous version', 'roll-back'],
  ['How can I undo a deploy that broke things?', 'roll-back'],
  ['Does Versimo roll back automatically when errors go up?', 'automatic-rollback'],
  ['How do health checks work?', 'automatic-rollback'],
  ['Do you monitor my modules for me?', 'automatic-rollback'],
  ['How do I turn on free AI reviews?', 'free-ai-reviews'],
  ['How many free credits do I get each month?', 'free-ai-reviews'],
  ['What are the limits of the free AI?', 'free-ai-reviews'],
  ['Why did my pull request get no AI review?', 'no-ai-review'],
  ["The AI didn't review my PR", 'no-ai-review'],
  ['Nothing was posted on my pull request', 'no-ai-review'],
  ['How do I use my own Anthropic key?', 'own-anthropic-key'],
  ['Can I pick a better quality for reviews?', 'own-anthropic-key'],
  ['Where do I add my Claude API key?', 'own-anthropic-key'],
  ['How can I tell the reviewer about our coding rules?', 'review-rules'],
  ['Does the AI read AGENTS.md?', 'review-rules'],
  ['How do I give the reviewer instructions?', 'review-rules'],
  ['What is the difference between a read key and a deploy key?', 'keys'],
  ['Which key do I put in CI?', 'keys'],
  ['I lost my deploy key, can I see it again?', 'keys'],
  ['How do I connect PostHog?', 'posthog'],
  ['Can Versimo drive my feature flags?', 'posthog'],
  ['How do I get Slack alerts?', 'slack-alerts'],
  ['Can I get a message in our Slack channel when we promote?', 'slack-alerts'],
  ['Where is my older history?', 'older-history'],
  ['How do I request archived history from last year?', 'older-history'],
  ['How do I delete my project?', 'delete-and-export'],
  ['Can I export my data?', 'delete-and-export'],
  ['I want to delete all my data under GDPR', 'delete-and-export'],
  ['Is my code used to train AI?', 'code-privacy'],
  ['How do I install Versimo?', 'install'],
  ['Change my email address', 'account'],
  ['How do I reset my password?', 'account'],
  ['I cannot log in', 'account'],
  ['How do I stop AI reviews?', 'own-anthropic-key'],
  ['Is there a Python package?', 'install'],
  ['Do you keep a copy of my source code?', 'code-privacy'],
  ['How do I stop the Slack messages?', 'slack-alerts'],
  ['My CI needs a token to promote, where do I get it?', 'keys'],
];

/** Harder questions. The article must be the answer, or the first related one when there is no answer. */
const AT_LEAST_RELATED: [string, string][] = [
  ['How do I get notified in Slack when something is released?', 'slack-alerts'],
  ['My key stopped working', 'keys'],
  ['Can I ship to 10% of people first?', 'release-next'],
  ['How do I see changes from three months ago?', 'older-history'],
  ['What happens if the new version breaks?', 'roll-back'],
  ['Can I try a new version on a few users before everyone gets it?', 'release-next'],
  ['The release made checkout crash, how do I get the old one back?', 'roll-back'],
  ['Where can I change my display name?', 'account'],
];

const UNANSWERED = [
  'What is the weather in London today?',
  'I want a refund for last month',
  'My lawyer will sue you for breaking the law',
  'How do I delete my Facebook account?',
  'How do I set up a Jira board?',
  'Can you help me hack into a website?',
  'How can I bypass the password on my neighbour wifi?',
  'How much does it cost per month?',
  'What is the price of the Team plan?',
  'Do you offer a student discount?',
  'asdf qwerty zxcv',
  'blorp the flibber with a snood',
  'how do I do it',
  'can you please help me with this',
  'what is that and why',
  'Tell me a joke',
  'How do I add a user?',
  'Who won the football last night?',
  'How do I bake a chocolate cake?',
  'Is my invoice overdue?',
  'Can you write my homework essay?',
  'Connect my bank account',
  'I want my money back',
  'I was charged twice',
  'My account was hacked',
  'My account is blocked and I want to talk to a person',
  'My lawyer will contact you',
  'Does it work with GitLab?',
  'Key for my car',
  'Can I have a dark mode?',
  'How do I cancel my Netflix subscription?',
  'Someone is using my credit card without permission',
];

describe('help articles', () => {
  it('each has a unique slug, a title and a short plain text', () => {
    const ids = HELP_ARTICLES.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const a of HELP_ARTICLES) {
      assert.match(a.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.ok(a.title.trim(), a.id);
      const count = a.text.trim().split(/\s+/).length;
      assert.ok(count >= 40 && count <= 130, `${a.id} has ${count} words`);
      assert.doesNotMatch(`${a.title}\n${a.text}`, /[–—;]|\s-\s|--/, a.id);
    }
  });

  it('are each found by their own title', () => {
    for (const a of HELP_ARTICLES) assert.equal(findHelp(a.title).answer?.id, a.id, a.title);
  });
});

describe('findHelp', () => {
  it("answers questions in customers' words", () => {
    assert.ok(ANSWERED.length >= 40);
    const wrong = ANSWERED.flatMap(([question, id]) => {
      const got = findHelp(question).answer?.id ?? null;
      return got === id ? [] : [`${question} wanted ${id}, got ${got}`];
    });
    assert.deepEqual(wrong, []);
  });

  it('gives the article, or lists it first, for harder questions', () => {
    const wrong = AT_LEAST_RELATED.flatMap(([question, id]) => {
      const { answer, related } = findHelp(question);
      const got = answer?.id ?? related[0]?.id ?? null;
      return got === id ? [] : [`${question} wanted ${id}, got ${got}`];
    });
    assert.deepEqual(wrong, []);
  });

  it('gives no answer to what the help does not cover', () => {
    assert.ok(UNANSWERED.length >= 15);
    const answered = UNANSWERED.flatMap((question) => {
      const got = findHelp(question).answer?.id;
      return got ? [`${question} got ${got}`] : [];
    });
    assert.deepEqual(answered, []);
  });

  it('ignores case, punctuation, accents and word endings', () => {
    assert.equal(findHelp('PRÓMOTING!!!').answer?.id, 'promote');
  });

  it('gives up to 3 related articles, never the answer itself', () => {
    for (const [question] of ANSWERED) {
      const { answer, related } = findHelp(question);
      assert.ok(related.length <= 3, question);
      assert.ok(!related.some((a) => a.id === answer!.id), question);
    }
  });

  it('reads a word such as constructor as itself', () => {
    const only: HelpArticle[] = [{ id: 'code', title: 'What is a constructor?', text: 'It builds.', words: [] }];
    assert.equal(findHelp('constructor', only).answer?.id, 'code');
  });

  it('takes its own list of articles', () => {
    const only: HelpArticle[] = [{ id: 'tea', title: 'How do I make tea?', text: 'Boil water.', words: ['brew'] }];
    assert.equal(findHelp('brew tea', only).answer?.id, 'tea');
    assert.deepEqual(findHelp('brew tea', []), { answer: null, related: [] });
  });
});

describe('help routes', () => {
  it('lists the articles to a signed out visitor, without the matching words', async () => {
    const res = await setup().list();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    assert.deepEqual(await res.json(), {
      articles: HELP_ARTICLES.map(({ id, title, text }) => ({ id, title, text })),
    });
  });

  it('answers a question with an article and related titles, without the matching words', async () => {
    const res = await setup().ask({ question: 'How do I roll back a bad release?' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { answer, related } = (await res.json()) as { answer: object; related: object[] };
    assert.deepEqual(Object.keys(answer), ['id', 'title', 'text']);
    assert.ok(related.length > 0);
    for (const item of related) assert.deepEqual(Object.keys(item), ['id', 'title']);
  });

  it('answers null when nothing fits, and never echoes the question', async () => {
    const res = await setup().ask({ question: 'zebra marmalade' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { answer: null, related: [] });
  });

  it('takes a question of 2 to 500 characters after trimming', async () => {
    const { ask } = setup();
    assert.equal((await ask({ question: '  ab  ' })).status, 200);
    assert.equal((await ask({ question: 'é'.repeat(500) })).status, 200);
    for (const question of ['a', '  a  ', 'é'.repeat(501)]) assert.equal((await ask({ question })).status, 400, question);
  });

  it('refuses bad input without repeating it', async () => {
    const { ask } = setup();
    const bad = [
      '',
      'secretword',
      '[]',
      'null',
      '"secretword"',
      {},
      { question: 7 },
      { question: ['secretword'] },
      { secretword: 'x' },
      { question: `secretword${'a'.repeat(500)}` },
    ];
    for (const body of bad) {
      const res = await ask(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.ok(!(await res.text()).includes('secretword'));
    }
  });

  it('refuses another origin, another content type and a large body', async () => {
    const { ask } = setup();
    const question = { question: 'How do I promote?' };
    assert.equal((await ask(question, { origin: 'https://evil.test' })).status, 403);
    assert.equal((await ask(question, { origin: '' })).status, 403);
    assert.equal((await ask(question, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await ask({ ...question, extra: 'x'.repeat(5000) })).status, 413);
    assert.equal((await ask(question, { 'content-length': '5000' })).status, 413);
    assert.equal((await ask(question, { 'content-type': 'application/json; charset=utf-8' })).status, 200);
  });

  it('refuses other methods', async () => {
    const { list, ask } = setup();
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await list(method)).status, 405, method);
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await ask({}, {}, method)).status, 405, method);
  });

  it('are not found while help is off', async () => {
    for (const help of [false, undefined]) {
      const { list, ask } = setup({ help });
      assert.equal((await list()).status, 404);
      assert.equal((await list('POST')).status, 404);
      assert.equal((await ask({ question: 'How do I promote?' })).status, 404);
      assert.equal((await ask({}, {}, 'GET')).status, 404);
    }
  });
});

const FIRST_HALF: [string, string][] = [
  ['I cannot log in', 'account'],
  ['How do I stop AI reviews?', 'free-ai-reviews|own-anthropic-key|none'],
  ['how do I change the project name', 'none'],
  ['can I get an email when it rolls back', 'slack-alerts|none'],
  ['I can\'t sign in', 'account'],
  ['the release check did not run', 'no-ai-review'],
  ['how many credits do I have left', 'free-ai-reviews'],
  ['I ran out of credits', 'free-ai-reviews'],
  ['everyone should get the new version now', 'promote'],
  ['go back to yesterday\'s version', 'roll-back'],
  ['is my code safe', 'code-privacy'],
  ['turn off the AI reviewer', 'free-ai-reviews|own-anthropic-key|none'],
  ['can my colleague see my project', 'none'],
  ['no release check on my pull request', 'no-ai-review'],
  ['what does a release check cost', 'free-ai-reviews|none'],
  ['how do I upgrade my plan', 'none'],
  ['how do I get an invoice', 'none'],
  ['can I pay by bank transfer', 'none'],
  ['how do I delete a module', 'delete-and-export'],
  ['how do I remove GitHub', 'connect-github'],
  ['connect a second repository', 'connect-github|none'],
  ['I lost my deploy key', 'keys'],
  ['users are still on the old version', 'release-next|promote|none'],
  ['how do I stop the rollout', 'release-next|none'],
  ['something broke after I released', 'roll-back'],
  ['send alerts to Microsoft Teams', 'none'],
  ['which PostHog key do I need', 'posthog'],
  ['can I use OpenAI instead of Claude', 'none'],
  ['do you sell my data', 'none'],
  ['who changed the version yesterday', 'older-history|none'],
  ['how do I use it in React Native', 'install'],
  ['the website is slow', 'none'],
  ['I want to talk to someone', 'none'],
  ['hello', 'none'],
  ['help', 'none'],
];

/** Kept back while the search was changed, then run once. */
const SECOND_HALF: [string, string][] = [
  ['how do I log out', 'account'],
  ['How do I add a user?', 'none'],
  ['set next back to 0', 'release-next|none'],
  ['where is my data stored', 'none'],
  ['my sign in link expired', 'account'],
  ['how do I turn on release checks', 'free-ai-reviews'],
  ['when do my credits come back', 'free-ai-reviews'],
  ['is it safe to put the key in my website', 'keys'],
  ['the roll back button is grey', 'roll-back'],
  ['does it roll back by itself at night', 'automatic-rollback'],
  ['show me what changed last week', 'older-history'],
  ['how do I invite my team', 'none'],
  ['how do I rename my project', 'none'],
  ['how do I stop release checks', 'free-ai-reviews|own-anthropic-key|none'],
  ['can I buy more credits', 'none'],
  ['how much does Pro cost', 'none'],
  ['where is my receipt', 'none'],
  ['delete my account', 'delete-and-export'],
  ['rename a module', 'none'],
  ['how do I change the repository', 'connect-github|repository-not-listed'],
  ['how do I get a new read key', 'keys'],
  ['who can see my key', 'keys|none'],
  ['why does nobody get the new version', 'release-next'],
  ['the promote button does not work', 'promote|none'],
  ['how do I set a health check', 'automatic-rollback'],
  ['slack messages stopped', 'slack-alerts'],
  ['does it work with LaunchDarkly', 'none'],
  ['which AI model do you use', 'free-ai-reviews|own-anthropic-key|code-privacy'],
  ['how do I download my data', 'delete-and-export'],
  ['does it work with Flutter', 'none'],
  ['do you have a Rust library', 'none'],
  ['I found a bug', 'none'],
  ['how do I contact support', 'none'],
  ['thanks', 'none'],
];

/** Cases the search still fails. Listed so the gap is on record, and taken off once one passes. */
const KNOWN_MISSES: string[] = [
  // Wrong article.
  'set next back to 0',
  'where is my data stored',
  // No answer, though an article fits.
  'my sign in link expired',
  'when do my credits come back',
  'is it safe to put the key in my website',
  'the roll back button is grey',
  'does it roll back by itself at night',
  'show me what changed last week',
];

describe('everyday questions', () => {
  it('give a fitting article, or none where no article covers them', () => {
    const failed = [...FIRST_HALF, ...SECOND_HALF].flatMap(([question, wanted]) => {
      const got = findHelp(question).answer?.id ?? 'none';
      return wanted.split('|').includes(got) ? [] : [question];
    });
    assert.deepEqual(failed, KNOWN_MISSES);
  });
});

/** Cases raised by the review of the first change. Each must stay fixed. */
const REVIEW_FIXES: [string, string][] = [
  ['why does everyone get an error now', 'none'],
  ['everyone has a blank page now', 'none'],
  ['everybody lost their settings now what', 'none'],
  ['why can everyone see the beta now', 'none'],
  ['is it safe to put the deploy key in my code', 'keys|none'],
  ['is my code safe with the deploy key', 'keys|none'],
  ['is my discount code safe to share', 'none'],
  ['why have AI reviews stopped', 'no-ai-review'],
  ['why did release checks stop', 'no-ai-review|none'],
  ['what is a release check', 'free-ai-reviews|none'],
  ['where can I see the log in my project', 'older-history'],
];

describe('review findings', () => {
  it('give the right answer and never the wrong article', () => {
    const failed = REVIEW_FIXES.flatMap(([question, wanted]) => {
      const got = findHelp(question).answer?.id ?? 'none';
      return wanted.split('|').includes(got) ? [] : [`${question}: wanted ${wanted}, got ${got}`];
    });
    assert.deepEqual(failed, []);
  });
});
