import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApp, type Config } from '../src/app.js';
import { RESPONSE_HOURS } from '../src/archive.js';
import { MemoryStore } from '../src/memory-store.js';
import { sign } from '../src/session.js';
import { NEEDS_PERSON, SUPPORT_TICKET_LIMITS, TOPICS } from '../src/support-tickets.js';
import { createWorker } from '../src/worker.js';

const ORIGIN = 'https://versimo.test';
const SECRET = 'a-session-secret-that-is-long-enough-1234';
const DAY = 86_400_000;

const config: Config = {
  issuer: 'https://accounts.example/api/auth',
  clientId: 'versimo',
  clientSecret: 'client-secret',
  sessionSecret: SECRET,
  appOrigin: ORIGIN,
  supportTickets: true,
};

interface Sent {
  as?: string;
  body?: unknown;
  raw?: string;
  origin?: string | null;
  type?: string;
}

async function setup(over: Partial<Config> = {}) {
  const store = new MemoryStore();
  const app = createApp({ store, config: { ...config, ...over } });
  const person = async (subject: string) => {
    const user = await store.upsertUser({ issuer: config.issuer, subject, email: null, name: subject });
    const cookie = `versimo_session=${await sign({ uid: user.id, name: subject, email: null }, SECRET, 3600)}`;
    return { ...user, cookie };
  };
  const me = await person('me');
  const call = (method: string, path: string, { as = me.cookie, body, raw, origin = ORIGIN, type = 'application/json' }: Sent = {}) => {
    const headers: Record<string, string> = {};
    if (as) headers.cookie = as;
    if (origin) headers.origin = origin;
    const sent = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    if (sent !== undefined) headers['content-type'] = type;
    return app(new Request(`${ORIGIN}${path}`, { method, headers, body: sent }));
  };
  const open = (body: unknown = { topic: 'question', message: 'How do I roll back?' }, sent: Sent = {}) =>
    call('POST', '/api/support/tickets', { body, ...sent });
  const opened = async (body?: unknown) => {
    const res = await open(body);
    assert.equal(res.status, 201);
    return (await res.json()) as Record<string, any>;
  };
  const listed = async (as?: string) =>
    ((await (await call('GET', '/api/support/tickets', { as })).json()) as { tickets: Record<string, any>[] }).tickets;
  return { store, app, me, person, call, open, opened, listed };
}

const ROUTES = [
  ['GET', '/api/support/tickets'],
  ['POST', '/api/support/tickets'],
  ['GET', '/api/support/tickets/00000000-0000-4000-8000-000000000099'],
  ['POST', '/api/support/tickets/00000000-0000-4000-8000-000000000099/close'],
] as const;

const FIELDS = ['id', 'topic', 'message', 'projectId', 'state', 'answer', 'createdAt', 'dueAt', 'answeredAt', 'closedAt'];

describe('support tickets', () => {
  it('names the topics a person must answer', () => {
    assert.deepEqual([...TOPICS], ['question', 'problem', 'payment', 'legal', 'security', 'contract', 'person']);
    assert.deepEqual([...NEEDS_PERSON], ['payment', 'legal', 'security', 'contract', 'person']);
    assert.deepEqual(SUPPORT_TICKET_LIMITS, { open: 10, perDay: 20, keepDays: 180 });
  });

  it('is not there while the switch is off, signed in or not', async () => {
    for (const supportTickets of [false, undefined]) {
      const ctx = await setup({ supportTickets });
      for (const [method, path] of ROUTES) {
        for (const as of [ctx.me.cookie, '']) assert.equal((await ctx.call(method, path, { as })).status, 404, `${method} ${path}`);
      }
      assert.equal((await ctx.open()).status, 404);
      assert.deepEqual(await ctx.store.listSupportTickets(ctx.me.id, 50), []);
    }
  });

  it('is on in the Worker only when SUPPORT_TICKETS is exactly on', async () => {
    const sql = Object.assign(async () => [], { end: async () => {}, begin: async () => {} });
    const worker = createWorker((() => sql) as never);
    for (const [value, status] of [['on', 401], ['ON', 404], ['true', 404], [undefined, 404]] as const) {
      const env = { HYPERDRIVE: { connectionString: 'postgres://x' }, ISSUER: config.issuer, APP_ORIGIN: ORIGIN, SESSION_SECRET: SECRET, SUPPORT_TICKETS: value };
      const res = await worker.fetch(new Request(`${ORIGIN}/api/support/tickets`), env as never, { waitUntil: () => {} });
      assert.equal(res.status, status, String(value));
    }
  });

  it('needs a session, and the right Origin to write', async () => {
    const ctx = await setup();
    for (const [method, path] of ROUTES) {
      assert.equal((await ctx.call(method, path, { as: '' })).status, 401, `${method} ${path}`);
      if (method === 'POST') {
        for (const origin of [null, 'https://evil.example']) assert.equal((await ctx.call(method, path, { origin })).status, 403);
      }
    }
  });

  it('takes only its own methods and paths', async () => {
    const ctx = await setup();
    const { id } = await ctx.opened();
    for (const [path, ok] of [
      ['/api/support/tickets', ['GET', 'POST']],
      [`/api/support/tickets/${id}`, ['GET']],
      [`/api/support/tickets/${id}/close`, ['POST']],
    ] as const) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        if (!(ok as readonly string[]).includes(method)) assert.equal((await ctx.call(method, path)).status, 405, `${method} ${path}`);
      }
    }
    for (const path of ['/api/support', '/api/support/other', `/api/support/tickets/${id}/answer`, `/api/support/tickets/${id}/close/more`]) {
      for (const method of ['GET', 'POST']) assert.equal((await ctx.call(method, path)).status, 404, `${method} ${path}`);
    }
  });

  it('opens a ticket with a due date counted from when it was made', async () => {
    const ctx = await setup();
    const before = Date.now();
    const res = await ctx.open({ topic: 'problem', message: '  It\0 broke\ud800.  ' });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const ticket = (await res.json()) as Record<string, any>;
    assert.deepEqual(Object.keys(ticket).sort(), [...FIELDS].sort());
    assert.equal(ticket.topic, 'problem');
    assert.equal(ticket.message, 'It broke.');
    assert.equal(ticket.state, 'open');
    for (const field of ['projectId', 'answer', 'answeredAt', 'closedAt']) assert.equal(ticket[field], null, field);
    assert.ok(Date.parse(ticket.createdAt) >= before && Date.parse(ticket.createdAt) <= Date.now());
    assert.equal(Date.parse(ticket.dueAt) - Date.parse(ticket.createdAt), RESPONSE_HOURS.free * 3_600_000);
  });

  it('takes every topic and a message of up to 2000 characters', async () => {
    const ctx = await setup();
    for (const topic of TOPICS) await ctx.opened({ topic, message: 'x'.repeat(2000), projectId: null });
  });

  it('refuses wrong fields, naming the field and never repeating the input', async () => {
    const ctx = await setup();
    const bad: [unknown, RegExp][] = [
      [{ message: 'hello' }, /topic/],
      [{ topic: 'sekrit', message: 'hello' }, /topic/],
      [{ topic: 'question' }, /message/],
      [{ topic: 'question', message: 42 }, /message/],
      [{ topic: 'question', message: ' \0 ' }, /message/],
      [{ topic: 'question', message: 'sekrit'.repeat(400) }, /message/],
      [{ topic: 'question', message: 'hello', projectId: 'sekrit' }, /projectId/],
      [{ topic: 'question', message: 'hello', projectId: 7 }, /projectId/],
      [['sekrit'], /JSON/],
    ];
    for (const [body, names] of bad) {
      const res = await ctx.open(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      const { error } = (await res.json()) as { error: string };
      assert.match(error, names);
      assert.ok(!error.includes('sekrit'));
    }
    assert.equal((await ctx.call('POST', '/api/support/tickets', { raw: 'sekrit{' })).status, 400);
    assert.deepEqual(await ctx.listed(), []);
  });

  it('caps the request body and takes only JSON', async () => {
    const ctx = await setup();
    assert.equal((await ctx.open({ topic: 'question', message: 'hello', junk: 'x'.repeat(16 * 1024) })).status, 413);
    assert.equal((await ctx.call('POST', '/api/support/tickets', { raw: 'topic=question', type: 'text/plain' })).status, 415);
    assert.deepEqual(await ctx.listed(), []);
  });

  it('takes only a project of the person', async () => {
    const ctx = await setup();
    const other = await ctx.person('other');
    const mine = await ctx.store.createProject(ctx.me.id, 'Mine');
    const theirs = await ctx.store.createProject(other.id, 'Theirs');
    assert.equal((await ctx.opened({ topic: 'problem', message: 'hello', projectId: mine.id })).projectId, mine.id);
    for (const projectId of [theirs.id, '00000000-0000-4000-8000-000000000099']) {
      const res = await ctx.open({ topic: 'problem', message: 'hello', projectId });
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'No such project' });
    }
    assert.equal((await ctx.listed()).length, 1);
  });

  it('shows and lists only the person own tickets, newest first, at most 50', async () => {
    const ctx = await setup();
    const other = await ctx.person('other');
    const now = Date.now();
    for (let i = 0; i < 51; i++) {
      // Old enough to be outside the day's limit, and closed so the open limit never counts.
      const createdAt = new Date(now - (60 - i) * DAY).toISOString();
      const ticket = await ctx.store.addSupportTicket(ctx.me.id, { topic: 'question', message: `n${i}`, projectId: null, createdAt, dueAt: createdAt }, SUPPORT_TICKET_LIMITS);
      assert.ok(typeof ticket === 'object');
      await ctx.store.closeSupportTicket(ctx.me.id, ticket.id);
    }
    const tickets = await ctx.listed();
    assert.equal(tickets.length, 50);
    assert.equal(tickets[0]!.message, 'n50');
    assert.equal(tickets[49]!.message, 'n1');
    assert.deepEqual(await ctx.listed(other.cookie), []);

    const { id } = tickets[0]!;
    const res = await ctx.call('GET', `/api/support/tickets/${id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), tickets[0]);
    for (const [method, path] of [['GET', `/api/support/tickets/${id}`], ['POST', `/api/support/tickets/${id}/close`]] as const) {
      const theirs = await ctx.call(method, path, { as: other.cookie });
      assert.equal(theirs.status, 404);
      assert.deepEqual(await theirs.json(), { error: 'No such ticket' });
    }
    for (const bad of ['nope', '00000000-0000-4000-8000-000000000099']) {
      assert.equal((await ctx.call('GET', `/api/support/tickets/${bad}`)).status, 404);
      assert.equal((await ctx.call('POST', `/api/support/tickets/${bad}/close`)).status, 404);
    }
  });

  it('closes a ticket, and closing it again changes nothing', async () => {
    const ctx = await setup();
    const ticket = await ctx.opened();
    const res = await ctx.call('POST', `/api/support/tickets/${ticket.id}/close`);
    assert.equal(res.status, 200);
    const closed = (await res.json()) as Record<string, any>;
    assert.equal(closed.state, 'closed');
    assert.ok(Date.parse(closed.closedAt) >= Date.parse(ticket.createdAt));
    assert.deepEqual({ ...closed, state: 'open', closedAt: null }, ticket);
    await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual(await (await ctx.call('POST', `/api/support/tickets/${ticket.id}/close`)).json(), closed);
  });

  it('holds a person to 10 open tickets', async () => {
    const ctx = await setup();
    const first = await ctx.opened();
    for (let i = 1; i < 10; i++) await ctx.opened();
    const res = await ctx.open();
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    assert.match(((await res.json()) as { error: string }).error, /open tickets/);
    const other = await ctx.person('other');
    assert.equal((await ctx.open(undefined, { as: other.cookie })).status, 201);
    await ctx.call('POST', `/api/support/tickets/${first.id}/close`);
    assert.equal((await ctx.open()).status, 201);
  });

  it('holds a person to 20 new tickets in 24 hours, closed ones too', async () => {
    const ctx = await setup();
    for (let i = 0; i < 20; i++) {
      const { id } = await ctx.opened();
      await ctx.call('POST', `/api/support/tickets/${id}/close`);
    }
    const res = await ctx.open();
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    assert.match(((await res.json()) as { error: string }).error, /24 hours/);
    const other = await ctx.person('other');
    assert.equal((await ctx.open(undefined, { as: other.cookie })).status, 201);
  });

  it('answers 500 and logs no message when the store fails', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (line: string) => logged.push(line));
    const ctx = await setup();
    ctx.store.addSupportTicket = async () => { throw new Error('database down: sekrit words'); };
    const res = await ctx.open({ topic: 'question', message: 'sekrit words' });
    assert.equal(res.status, 500);
    assert.ok(!logged.join().includes('sekrit'));
  });
});
