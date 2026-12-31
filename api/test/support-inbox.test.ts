import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { RESPONSE_HOURS } from '../src/archive.js';
import { ISSUE_CHAT_INTAKE, type IssueForward } from '../src/issue-forward.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';
import { NEEDS_PERSON, parseSupportStaff, SUGGESTED_ANSWERS, SUPPORT_NOTICE_RULES } from '../src/support-tickets.js';
import { createWorker } from '../src/worker.js';

const ORIGIN = 'https://versimo.test';
const SECRET = 'a-session-secret-that-is-long-enough-1234';
const MISSING = '00000000-0000-4000-8000-000000000099';
const target: IssueForward = { url: ISSUE_CHAT_INTAKE, token: 'ls0d_test', access: { clientId: 'id.access', clientSecret: 'secret' } };

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: SECRET,
  appOrigin: ORIGIN,
  supportTickets: true,
};

function lucaversia() {
  const other = { status: 201, down: false, sent: [] as { url: string; init: RequestInit; body: Record<string, string> }[] };
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    other.sent.push({ url: String(input), init: init!, body: JSON.parse(String(init?.body)) });
    if (other.down) throw new Error('network sekrit');
    return new Response(null, { status: other.status });
  }) as typeof fetch;
  return { other, fake };
}

interface Sent {
  as?: string;
  body?: unknown;
  raw?: string;
  origin?: string | null;
  type?: string;
}

async function setup(over: Partial<Config> = {}) {
  const store = new MemoryStore();
  const { other, fake } = lucaversia();
  const person = async (subject: string) => {
    const user = await store.upsertUser({ issuer: config.issuer, subject, email: `${subject}@example.test`, name: `Name ${subject}` });
    const cookie = `versimo_session=${await sign({ uid: user.id, name: subject, email: null }, SECRET, 3600)}`;
    return { ...user, cookie };
  };
  const me = await person('me');
  const staff = await person('staff');
  const settings: Config = { ...config, supportStaff: [staff.id], ...over };
  const app = createApp({ store, config: settings, fetch: fake });
  const call = (method: string, path: string, { as = staff.cookie, body, raw, origin = ORIGIN, type = 'application/json' }: Sent = {}) => {
    const headers: Record<string, string> = {};
    if (as) headers.cookie = as;
    if (origin) headers.origin = origin;
    const sent = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    if (sent !== undefined) headers['content-type'] = type;
    return app(new Request(`${ORIGIN}${path}`, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : sent }));
  };
  const open = async (body: Record<string, unknown> = {}, as = me.cookie) => {
    const res = await call('POST', '/api/support/tickets', { as, body: { topic: 'payment', message: 'sekrit words', ...body } });
    assert.equal(res.status, 201);
    return (await res.json()) as Record<string, any>;
  };
  const inbox = async () => {
    const res = await call('GET', '/api/support/inbox');
    assert.equal(res.status, 200);
    return (await res.json()) as { tickets: Record<string, any>[]; more: boolean };
  };
  const answer = (id: string, body: unknown = { answer: 'Here you are.' }, sent: Sent = {}) =>
    call('POST', `/api/support/inbox/${id}/answer`, { body, ...sent });
  return { store, app, other, me, staff, person, call, open, inbox, answer };
}

const ROUTES = ['/api/support/inbox', `/api/support/inbox/${MISSING}/answer`];
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const TICKET = ['id', 'topic', 'message', 'projectId', 'state', 'answer', 'createdAt', 'dueAt', 'answeredAt', 'closedAt'];

const later = (seconds: number) => new Date(Date.now() + seconds * 1000);

describe('support inbox access', () => {
  it('is not there while the switch is off', async () => {
    const ctx = await setup({ supportTickets: false });
    for (const path of ROUTES) {
      for (const method of METHODS) {
        for (const as of [ctx.staff.cookie, ctx.me.cookie, '']) {
          assert.equal((await ctx.call(method, path, { as })).status, 404, `${method} ${path}`);
        }
      }
    }
  });

  it('asks a signed out caller to sign in', async () => {
    const ctx = await setup();
    for (const path of ROUTES) {
      for (const method of METHODS) {
        for (const origin of [ORIGIN, 'https://evil.example']) {
          assert.equal((await ctx.call(method, path, { as: '', origin })).status, 401, `${method} ${path}`);
        }
      }
    }
  });

  it('looks like an unknown route to anyone who is not staff, whatever the method and Origin', async () => {
    for (const supportStaff of [undefined, [], [MISSING]]) {
      const ctx = await setup(supportStaff ? { supportStaff } : { supportStaff: undefined });
      const unknown = await (await ctx.call('GET', '/api/nothing', { as: ctx.me.cookie })).json();
      assert.deepEqual(unknown, { error: 'Not found' });
      for (const path of ROUTES) {
        for (const method of METHODS) {
          for (const origin of [ORIGIN, null, 'https://evil.example']) {
            for (const as of [ctx.me.cookie, ctx.staff.cookie]) {
              const res = await ctx.call(method, path, { as, origin });
              assert.equal(res.status, 404, `${method} ${path}`);
              assert.deepEqual(await res.json(), unknown);
            }
          }
        }
      }
    }
  });

  it('gives staff 403 for a wrong Origin, then 405 for a wrong method', async () => {
    const ctx = await setup();
    for (const [path, ok] of [[ROUTES[0]!, 'GET'], [ROUTES[1]!, 'POST']] as const) {
      for (const method of METHODS) {
        if (method !== 'GET') {
          for (const origin of [null, 'https://evil.example']) {
            assert.equal((await ctx.call(method, path, { origin })).status, 403, `${method} ${path}`);
          }
        }
        if (method !== ok) assert.equal((await ctx.call(method, path)).status, 405, `${method} ${path}`);
      }
    }
  });

  it('has no other paths', async () => {
    const ctx = await setup();
    for (const path of ['/api/support/inbox/x', `/api/support/inbox/${MISSING}/close`, `/api/support/inbox/${MISSING}/answer/more`]) {
      for (const method of ['GET', 'POST']) assert.equal((await ctx.call(method, path)).status, 404, `${method} ${path}`);
    }
  });

  it('reads the staff list from the Worker var', async () => {
    const a = 'aaaaaaaa-0000-4000-8000-000000000001';
    const b = 'bbbbbbbb-0000-4000-8000-000000000002';
    assert.deepEqual(parseSupportStaff(undefined), []);
    assert.deepEqual(parseSupportStaff(''), []);
    assert.deepEqual(parseSupportStaff(' , ,'), []);
    assert.deepEqual(parseSupportStaff(`  ${a.toUpperCase()} , nobody, ${b},,*,${a}x`), [a, b]);
  });

  it('lets the Worker var SUPPORT_STAFF name the staff', async () => {
    const uid = 'aaaaaaaa-0000-4000-8000-000000000001';
    const cookie = `versimo_session=${await sign({ uid, name: 'x', email: null }, SECRET, 3600)}`;
    // Every query answers one row, so the session counts as active.
    const sql = Object.assign(async () => [{ id: uid, active: true }], { end: async () => {}, begin: async () => {} });
    const worker = createWorker((() => sql) as never);
    for (const [value, status] of [[` ${uid.toUpperCase()} `, 405], ['', 404], [undefined, 404]] as const) {
      const env = { HYPERDRIVE: { connectionString: 'postgres://x' }, ISSUER: config.issuer, APP_ORIGIN: ORIGIN, SESSION_SECRET: SECRET, SUPPORT_TICKETS: 'on', SUPPORT_STAFF: value };
      const request = new Request(`${ORIGIN}/api/support/inbox`, { method: 'DELETE', headers: { cookie, origin: ORIGIN } });
      const res = await worker.fetch(request, env as never, { waitUntil: () => {} });
      assert.equal(res.status, status, String(value));
    }
  });
});

describe('support inbox', () => {
  it('lists open tickets that need a person, with who wrote them, earliest due first', async () => {
    const ctx = await setup();
    const project = await ctx.store.createProject(ctx.me.id, 'Shop');
    for (const topic of ['question', 'problem']) await ctx.open({ topic });
    const second = await ctx.open({ topic: 'legal' });
    const first = await ctx.open({ topic: 'security', projectId: project.id });
    const closed = await ctx.open({ topic: 'person' });
    await ctx.call('POST', `/api/support/tickets/${closed.id}/close`, { as: ctx.me.cookie });
    const createdAt = new Date().toISOString();
    const early = await ctx.store.addSupportTicket(
      ctx.me.id,
      { topic: 'contract', message: 'Due soon', projectId: null, createdAt, dueAt: later(60).toISOString() },
      { open: 10, perDay: 20, keepDays: 180 },
    );
    assert.ok(typeof early === 'object');

    const { tickets, more } = await ctx.inbox();
    assert.equal(more, false);
    assert.deepEqual(tickets.map((t) => t.id), [early.id, second.id, first.id]);
    const from = { name: 'Name me', email: 'me@example.test' };
    assert.deepEqual(tickets[1], { ...second, from, projectName: null, suggestedAnswer: SUGGESTED_ANSWERS.legal });
    assert.deepEqual(tickets[2], { ...first, from, projectName: 'Shop', suggestedAnswer: SUGGESTED_ANSWERS.security });
  });

  it('shows at most 50 and says when there are more', async () => {
    const ctx = await setup();
    const now = Date.now();
    const add = async (i: number) => {
      const user = await ctx.person(`p${i}`);
      const createdAt = new Date(now).toISOString();
      await ctx.store.addSupportTicket(
        user.id,
        { topic: 'person', message: `n${i}`, projectId: null, createdAt, dueAt: new Date(now + (100 - i) * 1000).toISOString() },
        { open: 10, perDay: 20, keepDays: 180 },
      );
    };
    for (let i = 0; i < 50; i++) await add(i);
    assert.equal((await ctx.inbox()).more, false);
    await add(50);
    const { tickets, more } = await ctx.inbox();
    assert.equal(more, true);
    assert.equal(tickets.length, 50);
    assert.equal(tickets[0]!.message, 'n50');
    assert.equal(tickets[49]!.message, 'n1');
  });

  it('saves an answer that only its customer then sees', async () => {
    const ctx = await setup();
    const other = await ctx.person('other');
    const ticket = await ctx.open();
    const theirs = await ctx.open({}, other.cookie);
    const res = await ctx.answer(ticket.id.toUpperCase(), { answer: '  All\0 sorted.  ' });
    assert.equal(res.status, 200);
    const done = (await res.json()) as Record<string, any>;
    assert.deepEqual(Object.keys(done).sort(), [...TICKET, 'from', 'projectName', 'suggestedAnswer'].sort());
    assert.equal(done.state, 'answered');
    assert.equal(done.answer, 'All sorted.');
    assert.ok(Date.parse(done.answeredAt) >= Date.parse(ticket.createdAt));

    const mine = (await (await ctx.call('GET', `/api/support/tickets/${ticket.id}`, { as: ctx.me.cookie })).json()) as Record<string, any>;
    assert.deepEqual(Object.keys(mine).sort(), [...TICKET].sort());
    assert.equal(mine.answer, 'All sorted.');
    assert.equal(mine.state, 'answered');
    const list = (await (await ctx.call('GET', '/api/support/tickets', { as: other.cookie })).json()) as { tickets: unknown[] };
    assert.deepEqual(list.tickets, [theirs]);
    assert.equal((await ctx.call('GET', `/api/support/tickets/${ticket.id}`, { as: other.cookie })).status, 404);
    assert.deepEqual((await ctx.inbox()).tickets.map((t) => t.id), [theirs.id]);
    for (const t of await ctx.store.listSupportTickets(ctx.me.id, 50)) assert.deepEqual(Object.keys(t).sort(), [...TICKET].sort());
  });

  it('takes an answer of 1 to 4000 characters and never repeats it', async () => {
    const ctx = await setup();
    const { id } = await ctx.open();
    for (const body of [{}, { answer: 7 }, { answer: '  ' }, { answer: 'sekrit'.repeat(700) }]) {
      const res = await ctx.answer(id, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
      assert.deepEqual(await res.json(), { error: 'Send an answer of 1 to 4000 characters' });
    }
    assert.equal((await ctx.answer(id, undefined, { raw: 'sekrit{' })).status, 400);
    assert.equal((await ctx.answer(id, undefined, { raw: 'answer=x', type: 'text/plain' })).status, 415);
    assert.equal((await ctx.answer(id, { answer: 'x', junk: 'y'.repeat(16 * 1024) })).status, 413);
    assert.equal((await ctx.answer(id, { answer: 'x'.repeat(4000) })).status, 200);
  });

  it('answers 404 for no such ticket or an easy topic, and 409 once answered or closed', async () => {
    const ctx = await setup();
    const easy = await ctx.open({ topic: 'question' });
    const answered = await ctx.open();
    const closed = await ctx.open();
    await ctx.call('POST', `/api/support/tickets/${closed.id}/close`, { as: ctx.me.cookie });
    assert.equal((await ctx.answer(answered.id)).status, 200);
    for (const id of ['nope', MISSING, easy.id]) {
      const res = await ctx.answer(id);
      assert.equal(res.status, 404, id);
      assert.deepEqual(await res.json(), { error: 'No such ticket' });
    }
    const before = await ctx.store.listSupportTickets(ctx.me.id, 50);
    for (const id of [answered.id, closed.id]) assert.equal((await ctx.answer(id, { answer: 'Again' })).status, 409);
    assert.deepEqual(await ctx.store.listSupportTickets(ctx.me.id, 50), before);
  });

  it('gives one of two answers sent at once a 409', async () => {
    const ctx = await setup();
    const { id } = await ctx.open();
    const both = await Promise.all([ctx.answer(id), ctx.answer(id)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  });

  it('keeps the answering person out of the export', async () => {
    const ctx = await setup();
    const { id } = await ctx.open();
    await ctx.answer(id);
    const exported = await ctx.store.listSupportTickets(ctx.me.id, 50);
    assert.deepEqual(Object.keys(exported[0]!).sort(), [...TICKET].sort());
    assert.ok(!JSON.stringify(exported).includes(ctx.staff.id));
    assert.ok(await ctx.store.eraseUser(ctx.staff.id));
    assert.equal((await ctx.store.getSupportTicket(ctx.me.id, id))!.answer, 'Here you are.');
  });

  it('has a short suggested answer for each topic a person answers', () => {
    assert.deepEqual(Object.keys(SUGGESTED_ANSWERS).sort(), [...NEEDS_PERSON].sort());
    for (const [topic, text] of Object.entries(SUGGESTED_ANSWERS)) {
      assert.match(text, /^Thank you/, topic);
      assert.doesNotMatch(text, /[-;\u2010-\u2015]/, topic);
      const sentences = text.split(/(?<=[.?!]) /).length;
      assert.ok(sentences >= 2 && sentences <= 4, topic);
    }
    assert.match(SUGGESTED_ANSWERS.security!, /do not send (any )?keys or passwords/);
  });
});

describe('support notice', () => {
  const CUSTOMER = /sekrit|Name me|me@example\.test|Sekrit Shop/;

  it('tells Lucaversia of a ticket that needs a person, with nothing of the customer', async () => {
    const ctx = await setup({ issueForward: target });
    const project = await ctx.store.createProject(ctx.me.id, 'Sekrit Shop');
    await ctx.open({ topic: 'question' });
    assert.equal(ctx.other.sent.length, 0);
    const ticket = await ctx.open({ projectId: project.id });
    assert.equal(ctx.other.sent.length, 1);
    const { url, init, body } = ctx.other.sent[0]!;
    assert.equal(url, ISSUE_CHAT_INTAKE);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal);
    assert.deepEqual(init.headers, {
      'content-type': 'application/json',
      authorization: 'Bearer ls0d_test',
      'cf-access-client-id': 'id.access',
      'cf-access-client-secret': 'secret',
    });
    assert.deepEqual(Object.keys(body), ['app', 'client', 'page', 'message']);
    assert.deepEqual([body.app, body.client, body.page], ['versimo', null, `/app/support?ticket=${ticket.id}`]);
    for (const part of ['payment', ticket.dueAt, `${ORIGIN}/app/support?ticket=${ticket.id}`]) {
      assert.ok(body.message!.includes(part), part);
    }
    assert.doesNotMatch(JSON.stringify(body), CUSTOMER);
    assert.equal(Date.parse(ticket.dueAt) - Date.parse(ticket.createdAt), RESPONSE_HOURS.free * 3_600_000);
    // Told once, and it does not use the issue reports.
    await ctx.inbox();
    await ctx.open({ topic: 'question' });
    assert.equal(ctx.other.sent.length, 1);
    assert.equal(ctx.store.reports().length, 0);
  });

  it('gives notices of one topic different pages so each is a separate report', async () => {
    const ctx = await setup({ issueForward: target });
    const first = await ctx.open();
    const second = await ctx.open();
    assert.equal(ctx.other.sent.length, 2);
    const pages = ctx.other.sent.map((s) => s.body.page);
    assert.deepEqual(pages, [`/app/support?ticket=${first.id}`, `/app/support?ticket=${second.id}`]);
    assert.notEqual(pages[0], pages[1]);
  });

  it('does nothing without a token, and tells once there is one', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const ctx = await setup();
    let claims = 0;
    const claim = ctx.store.claimSupportNotice.bind(ctx.store);
    ctx.store.claimSupportNotice = (...args) => {
      claims += 1;
      return claim(...args);
    };
    await ctx.open();
    await ctx.inbox();
    assert.deepEqual([ctx.other.sent.length, claims, logged.mock.callCount()], [0, 0, 0]);
    const app = createApp({ store: ctx.store, config: { ...config, supportStaff: [ctx.staff.id], issueForward: target }, fetch: (async () => new Response(null, { status: 201 })) as typeof fetch });
    assert.equal((await app(new Request(`${ORIGIN}/api/support/inbox`, { headers: { cookie: ctx.staff.cookie } }))).status, 200);
    assert.equal(await claim(SUPPORT_NOTICE_RULES, later(3600)), null);
    assert.equal(claims, 2);
  });

  it('does not change the answer when Lucaversia fails, and tries again later', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (line: string) => logged.push(line));
    const ctx = await setup({ issueForward: target });
    ctx.other.status = 401;
    await ctx.open();
    await ctx.open();
    // The second request passes over the held one and tries only its own.
    assert.equal(ctx.other.sent.length, 2);
    ctx.other.down = true;
    await ctx.open();
    assert.equal((await ctx.inbox()).tickets.length, 3);
    assert.equal(ctx.other.sent.length, 3);
    assert.equal(logged.length, 3);
    assert.match(logged[0]!, /"event":"support_notice".*"name":"IssueForward401"/);
    assert.doesNotMatch(logged.join(), /sekrit|network/);
    // Held back for 600 seconds.
    assert.equal(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(590)), null);
    assert.ok(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(610)));
  });

  it('sends at most 3 a request, oldest first, and stops at the first failure', async (t) => {
    t.mock.method(console, 'error', () => {});
    const ctx = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await ctx.open()).id);
      await new Promise((done) => setTimeout(done, 2));
    }
    const told: string[] = [];
    let status = 500;
    const app = createApp({
      store: ctx.store,
      config: { ...config, supportStaff: [ctx.staff.id], issueForward: target },
      fetch: (async (_: unknown, init: RequestInit) => {
        told.push(JSON.parse(String(init.body)).message.split('ticket=')[1]);
        return new Response(null, { status });
      }) as typeof fetch,
    });
    const look = () => app(new Request(`${ORIGIN}/api/support/inbox`, { headers: { cookie: ctx.staff.cookie } }));
    await look();
    assert.deepEqual(told, ids.slice(0, 1));
    status = 201;
    await look();
    assert.deepEqual(told.slice(1), ids.slice(1, 4));
    await look();
    assert.deepEqual(told.slice(4), ids.slice(4));
  });

  it('does not try a refused one again', async () => {
    for (const status of [400, 413]) {
      const ctx = await setup({ issueForward: target });
      ctx.other.status = status;
      await ctx.open();
      assert.equal(ctx.other.sent.length, 1);
      assert.equal(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(3600)), null);
    }
  });

  it('gives up after 20 tries and never tells of a ticket that is no longer open', async () => {
    const ctx = await setup();
    const { id } = await ctx.open();
    for (let i = 0; i < 20; i++) assert.ok(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(i * 601)), String(i));
    assert.equal(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(21 * 601)), null);
    const closed = await ctx.open();
    await ctx.call('POST', `/api/support/tickets/${closed.id}/close`, { as: ctx.me.cookie });
    const answered = await ctx.open();
    await ctx.answer(answered.id);
    assert.notEqual(id, answered.id);
    assert.equal(await ctx.store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(22 * 601)), null);
  });

  it('runs after the answer when the Worker can wait', async () => {
    const ctx = await setup();
    const waiting: Promise<unknown>[] = [];
    let release = () => {};
    const app = createApp({
      store: ctx.store,
      config: { ...config, issueForward: target },
      waitUntil: (p) => void waiting.push(p),
      fetch: (() => new Promise((done) => (release = () => done(new Response(null, { status: 201 }))))) as typeof fetch,
    });
    const res = await app(
      new Request(`${ORIGIN}/api/support/tickets`, {
        method: 'POST',
        headers: { cookie: ctx.me.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ topic: 'payment', message: 'hello' }),
      }),
    );
    assert.equal(res.status, 201);
    assert.equal(waiting.length, 1);
    await new Promise((done) => setTimeout(done, 5));
    release();
    await waiting[0];
  });

  it('logs no message and no answer when the store fails', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (line: string) => logged.push(line));
    const ctx = await setup({ issueForward: target });
    ctx.store.claimSupportNotice = async () => { throw new Error('sekrit words'); };
    const { id } = await ctx.open();
    ctx.store.answerSupportTicket = async () => { throw new Error('sekrit answer'); };
    assert.equal((await ctx.answer(id, { answer: 'sekrit answer' })).status, 500);
    assert.equal(logged.length, 2);
    assert.doesNotMatch(logged.join(), /sekrit/);
  });
});
