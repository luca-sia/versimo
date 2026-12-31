import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { loadMigrations } from '../scripts/migrate.js';
import { buildRuntimeFile, validateRuntimeFile, type RegistryRecord } from '../../src/index.js';
import { MemoryStore } from '../src/memory-store.js';
import { MAX_HELD_LESSONS, MAX_LIVE_LESSONS, type Lesson, type LessonWords, type MemorySettings, type TaughtLesson, type Teacher } from '../src/lessons.js';
import { PgStore } from '../src/pg-store.js';
import { SUPPORT_NOTICE_RULES, SUPPORT_TICKET_LIMITS, type SupportTicket } from '../src/support-tickets.js';
import type { Actor, AuditEntry, Store, StoredModule } from '../src/store.js';
import { seedModule } from './lifecycle.js';

const identity = (subject: string) => ({ issuer: 'https://accounts.example', subject, email: null, name: subject });

const billing: StoredModule = {
  module: 'billing',
  last: null,
  current: '1.0.0',
  next: null,
  rollout: 0,
  healthy: true,
  updatedAt: '2026-11-25T10:00:00.000Z',
  neverStale: false,
  neverStaleReason: null,
};

const entry = (action: AuditEntry['action'], to: string): AuditEntry => ({
  module: 'billing',
  at: '2026-11-25T10:00:00.000Z',
  action,
  from: null,
  to,
  by: 'Catalin',
});

const app = (userId: string): Actor => ({ kind: 'app', userId, client: null });

const SHOP = { installationId: 42, repo: 'acme/shop' };
const REPO = { id: 77, private: true };
const PUSH = { teach: 'push' as const, teachers: [], auto: [] };
const DANA: Teacher = { login: 'dana', permission: 'write', ...SHOP };

/** The rules of the review memory, which the Postgres suite also runs as the owner of its tables. */
function memoryContract(make: () => Promise<Store>) {
  describe('review memory', () => {
    const words = (text: string, over: Partial<LessonWords> = {}): LessonWords => ({ kind: 'fact', text, path: null, ...over });
    let comment = 9_000_000_000;
    const taught = (text: string, over: Partial<TaughtLesson> = {}): TaughtLesson => ({
      ...words(text),
      replaces: null,
      source: { id: ++comment, url: `https://github.com/acme/shop/pull/7#discussion_r${comment}`, login: 'dana' },
      repo: { id: 77, private: false },
      ...over,
    });
    const people = async (name: string) => {
      const store = await make();
      const a = await store.upsertUser(identity(`${name}-a`));
      const b = await store.upsertUser(identity(`${name}-b`));
      const p = await store.createProject(a.id, 'Shop');
      const q = await store.createProject(b.id, 'Theirs');
      for (const [owner, project] of [[a, p], [b, q]] as const) {
        await store.setGithub(owner.id, project.id, SHOP);
        await store.setMemorySettings(owner.id, project.id, PUSH);
      }
      return { store, a, b, p, q };
    };
    const teach = (store: Store, id: string, lesson: TaughtLesson) => store.teachLesson(id, lesson, DANA);
    const is = (lesson: Lesson | string | null): Lesson => {
      assert.ok(lesson && typeof lesson === 'object', String(lesson));
      return lesson;
    };
    const live = async (store: Store, id: string) => (await store.liveLessons(id)).map((l) => l.text).sort();

    it('holds what a comment taught until the owner answers, and never teaches from one comment twice', async () => {
      const { store, a, p } = await people('hold');
      const lesson = taught('The gateway checks sign-in.', { path: 'src/pay' });
      const held = is(await teach(store, p.id, lesson));
      const { id: _, ...source } = lesson.source;
      assert.equal(held.status, 'held');
      assert.equal(held.path, 'src/pay');
      assert.deepEqual(held.source, source);
      assert.equal(await teach(store, p.id, lesson), 'seen');
      assert.deepEqual(await live(store, p.id), []);
      const yes = is(await store.answerLesson(a.id, p.id, held.id, { answer: 'yes' }, null, 'Cat'));
      assert.equal(yes.status, 'live');
      assert.equal(yes.approvedBy, 'Cat');
      assert.deepEqual(await live(store, p.id), ['The gateway checks sign-in.']);
      // Answered once, so it cannot be answered again.
      assert.equal(await store.answerLesson(a.id, p.id, held.id, { answer: 'no' }, null, 'Cat'), null);
    });

    it('refuses on no, takes new words on amend, and stops asking about a kind on auto', async () => {
      const { store, a, p } = await people('answers');
      const [no, amend, auto] = [is(await teach(store, p.id, taught('One'))), is(await teach(store, p.id, taught('Two'))), is(await teach(store, p.id, taught('Three')))];
      const refused = is(await store.answerLesson(a.id, p.id, no.id, { answer: 'no' }, null, 'Cat'));
      assert.equal(refused.status, 'refused');
      assert.ok(refused.endedAt);
      await store.answerLesson(a.id, p.id, amend.id, { answer: 'amend', words: words('Two, better', { kind: 'convention', path: 'src' }) }, null, 'Cat');
      await store.answerLesson(a.id, p.id, auto.id, { answer: 'auto' }, null, 'Cat');
      assert.deepEqual(await live(store, p.id), ['Three', 'Two, better']);
      assert.deepEqual(await store.memorySettings(p.id), { ...PUSH, auto: ['fact'] });
      const next = is(await teach(store, p.id, taught('Four')));
      assert.equal(next.status, 'live');
      assert.equal(next.approvedBy, 'auto');
      assert.equal(is(await teach(store, p.id, taught('Five', { kind: 'convention' }))).status, 'held');
    });

    it('keeps one version in force when a lesson replaces another or is edited', async () => {
      const { store, a, p } = await people('replace');
      const first = is(await store.addLesson(a.id, p.id, words('Old'), SHOP, REPO, 'Cat'));
      const held = is(await teach(store, p.id, taught('New', { replaces: first.id })));
      assert.equal(held.replaces, first.id);
      // Until the answer the old one still counts.
      assert.deepEqual(await live(store, p.id), ['Old']);
      await store.answerLesson(a.id, p.id, held.id, { answer: 'yes' }, null, 'Cat');
      assert.deepEqual(await live(store, p.id), ['New']);
      const edited = is(await store.editLesson(a.id, p.id, held.id, words('Newer'), null, 'Cat'));
      assert.deepEqual(edited.source, held.source);
      assert.deepEqual(await live(store, p.id), ['Newer']);
      const all = await store.listLessons(a.id, p.id);
      assert.deepEqual(all.map((l) => [l.text, l.status]).sort(), [['New', 'replaced'], ['Newer', 'live'], ['Old', 'replaced']]);
      assert.equal(await store.editLesson(a.id, p.id, held.id, words('Late'), null, 'Cat'), null);
      assert.equal(await store.deleteLesson(a.id, p.id, held.id), true);
      assert.equal((await store.listLessons(a.id, p.id)).length, 2);
      assert.equal(await store.deleteLesson(a.id, p.id, held.id), false);
    });

    it('leaves one in force when the lesson it replaces was changed first', async () => {
      const { store, a, p } = await people('changed-first');
      const first = is(await store.addLesson(a.id, p.id, words('Old'), SHOP, REPO, null));
      const [one, two] = [is(await teach(store, p.id, taught('One', { replaces: first.id }))), is(await teach(store, p.id, taught('Two', { replaces: first.id })))];
      const edited = is(await store.editLesson(a.id, p.id, first.id, words('Edited'), null, null));
      // The model was still reading when the owner made the edit.
      const late = is(await teach(store, p.id, taught('Late', { replaces: first.id })));
      assert.equal(late.replaces, edited.id);
      for (const [held, text] of [[one, 'One'], [two, 'Two'], [late, 'Late']] as const) {
        await store.answerLesson(a.id, p.id, held.id, { answer: 'yes' }, null, null);
        assert.deepEqual(await live(store, p.id), [text]);
      }
      const waiting = is(await teach(store, p.id, taught('Waiting', { replaces: late.id })));
      await store.setMemorySettings(a.id, p.id, { teach: 'push', teachers: [], auto: ['fact'] });
      // The words in force are not the ones the model read, so it asks even on auto.
      assert.equal(is(await teach(store, p.id, taught('Stale', { replaces: first.id }))).status, 'held');
      assert.deepEqual(await live(store, p.id), ['Late']);
      await teach(store, p.id, taught('Auto', { replaces: late.id }));
      assert.deepEqual(await live(store, p.id), ['Auto']);
      await store.answerLesson(a.id, p.id, waiting.id, { answer: 'yes' }, null, null);
      assert.deepEqual(await live(store, p.id), ['Waiting']);
    });

    it('still finds the lesson in force after one between was deleted', async () => {
      const { store, a, p } = await people('gap');
      const first = is(await store.addLesson(a.id, p.id, words('One'), SHOP, REPO, null));
      const second = is(await store.editLesson(a.id, p.id, first.id, words('Two'), null, null));
      const third = is(await store.editLesson(a.id, p.id, second.id, words('Three'), null, null));
      assert.equal(await store.deleteLesson(a.id, p.id, second.id), true);
      const late = is(await teach(store, p.id, taught('Late', { replaces: first.id })));
      assert.equal(late.replaces, third.id);
      assert.equal(await store.deleteLesson(a.id, p.id, third.id), true);
      assert.equal((await store.listLessons(a.id, p.id)).find((l) => l.id === late.id)?.replaces, null);
    });

    it('lets one reply be read once, by each project', async () => {
      const { store, p } = await people('claims');
      const other = await people('claims-other');
      assert.deepEqual((await Promise.all([1, 2, 3].map(() => store.claimAnswer(p.id, 900, DANA)))).filter(Boolean), [true]);
      assert.equal(await store.claimAnswer(p.id, 901, DANA), true);
      assert.equal(await other.store.claimAnswer(other.p.id, 900, DANA), true);
      assert.equal(await store.claimAnswer('00000000-0000-4000-8000-000000000000', 900, DANA), false);
    });

    it('keeps every change when several arrive at once', async () => {
      const { store, a, p } = await people('at-once');
      const same = taught('Same');
      const twice = await Promise.all([teach(store, p.id, same), teach(store, p.id, same)]);
      assert.equal(twice.filter((l) => l === 'seen').length, 1);
      const fact = is(await teach(store, p.id, taught('A fact')));
      const convention = is(await teach(store, p.id, taught('A convention', { kind: 'convention' })));
      await Promise.all([fact, convention].map((l) => store.answerLesson(a.id, p.id, l.id, { answer: 'auto' }, null, null)));
      assert.deepEqual((await store.memorySettings(p.id)).auto.sort(), ['convention', 'fact']);
    });

    it('remembers the repository, and keeps one that was ever private that way', async () => {
      const { store, a, p } = await people('repo');
      const open = { id: 77, private: false };
      const typed = is(await store.addLesson(a.id, p.id, words('Typed'), SHOP, open, null));
      assert.deepEqual(typed.repo, open);
      const closed = is(await store.editLesson(a.id, p.id, typed.id, words('Typed again'), { id: 77, private: true }, null));
      assert.deepEqual(closed.repo, { id: 77, private: true });
      const reopened = is(await store.editLesson(a.id, p.id, closed.id, words('And again'), open, null));
      assert.deepEqual(reopened.repo, { id: 77, private: true });
      const held = is(await teach(store, p.id, taught('Held')));
      // Without an answer from GitHub, new words count as private.
      const amended = is(await store.answerLesson(a.id, p.id, held.id, { answer: 'amend', words: words('Amended') }, null, null));
      assert.deepEqual(amended.repo, { id: 77, private: true });
      // What the linked repository is now says nothing about a lesson from another one.
      const elsewhere = is(await store.editLesson(a.id, p.id, is(await store.addLesson(a.id, p.id, words('Open'), SHOP, open, null)).id, words('Open again'), { id: 88, private: false }, null));
      assert.deepEqual(elsewhere.repo, { id: 77, private: true });
    });

    it('saves a typed lesson only while the repository it is about is linked', async () => {
      const { store, a, p } = await people('moved');
      const add = () => store.addLesson(a.id, p.id, words('Typed'), SHOP, REPO, null);
      for (const link of [null, { installationId: 42, repo: null }, { installationId: 42, repo: 'acme/blog' }, { installationId: 43, repo: 'acme/shop' }]) {
        await store.setGithub(a.id, p.id, link);
        assert.equal(await add(), 'moved', JSON.stringify(link));
      }
      await store.setGithub(a.id, p.id, { installationId: 42, repo: 'Acme/Shop' });
      assert.deepEqual(is(await add()).repo, REPO);
      await store.setGithub(a.id, p.id, { installationId: 42, repo: 'acme/blog' });
      assert.deepEqual((await store.listLessons(a.id, p.id)).map((l) => l.repo), [REPO]);
    });

    it('saves and pays for nothing once the owner stopped the teacher or unlinked the repository', async () => {
      const { store, a, p } = await people('revoked');
      const tries = async (teacher: Teacher) => [
        await store.claimAnswer(p.id, ++comment, teacher),
        (await store.teachLesson(p.id, taught('Late'), teacher)) !== null,
      ];
      const auto = ['fact' as const];
      for (const [settings, teacher, may] of [
        [{ teach: 'push', teachers: [], auto }, DANA, true],
        [{ teach: 'push', teachers: [], auto }, { ...DANA, permission: 'none' }, false],
        [{ teach: 'off', teachers: ['dana'], auto }, { ...DANA, permission: 'admin' }, false],
        [{ teach: 'admin', teachers: [], auto }, DANA, false],
        [{ teach: 'admin', teachers: [], auto }, { ...DANA, permission: 'admin' }, true],
        [{ teach: 'named', teachers: ['cat'], auto }, { ...DANA, permission: 'admin' }, false],
        [{ teach: 'named', teachers: ['dana'], auto }, { ...DANA, login: 'Dana' }, true],
      ] as [MemorySettings, Teacher, boolean][]) {
        await store.setMemorySettings(a.id, p.id, settings);
        assert.deepEqual(await tries(teacher), [may, may], JSON.stringify([settings, teacher]));
      }
      await store.setMemorySettings(a.id, p.id, PUSH);
      for (const link of [null, { installationId: 42, repo: 'acme/blog' }]) {
        await store.setGithub(a.id, p.id, link);
        assert.deepEqual(await tries(DANA), [false, false]);
      }
    });

    it('forgets after 90 days which replies were read', async (t) => {
      const { store, p } = await people('forgets');
      assert.equal(await store.claimAnswer(p.id, 900, DANA), true);
      if (store instanceof MemoryStore) t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 91 * 86_400_000 });
      else return t.skip('the clean-up of the database has its own test');
      assert.equal(await store.claimAnswer(p.id, 900, DANA), true);
    });

    it('never replaces a lesson of another project', async () => {
      const { store, a, b, p, q } = await people('cross');
      const theirs = is(await store.addLesson(b.id, q.id, words('Theirs'), SHOP, REPO, null));
      const held = is(await teach(store, p.id, taught('Mine', { replaces: theirs.id })));
      assert.equal(held.replaces, null);
      await store.answerLesson(a.id, p.id, held.id, { answer: 'yes' }, null, null);
      assert.deepEqual(await live(store, q.id), ['Theirs']);
      assert.deepEqual(await live(store, p.id), ['Mine']);
    });

    it('lets nobody but the owner read or change it', async () => {
      const { store, a, b, p, q } = await people('owner');
      const mine = is(await store.addLesson(a.id, p.id, words('Mine'), SHOP, REPO, null));
      const held = is(await teach(store, p.id, taught('Held')));
      for (const project of [p.id, q.id]) {
        assert.equal(await store.answerLesson(b.id, project, held.id, { answer: 'yes' }, null, null), null);
        assert.equal(await store.editLesson(b.id, project, mine.id, words('Theirs'), null, null), null);
        assert.equal(await store.deleteLesson(b.id, project, mine.id), false);
      }
      assert.deepEqual(await store.listLessons(b.id, p.id), []);
      assert.equal(await store.addLesson(b.id, p.id, words('Theirs'), SHOP, REPO, null), null);
      assert.equal(await store.setMemorySettings(b.id, p.id, { teach: 'admin', teachers: [], auto: [] }), false);
      assert.deepEqual(await live(store, p.id), ['Mine']);
      assert.deepEqual(await live(store, q.id), []);
    });

    it('keeps the settings, and deletes everything with the project', async () => {
      const { store, a } = await people('settings');
      const p = await store.createProject(a.id, 'New');
      await store.setGithub(a.id, p.id, SHOP);
      assert.deepEqual(await store.memorySettings(p.id), { teach: 'off', teachers: [], auto: [] });
      const off = { teach: 'off' as const, teachers: [], auto: [] };
      assert.equal(await store.setMemorySettings(a.id, p.id, off), true);
      assert.deepEqual(await store.memorySettings(p.id), off);
      const settings = { teach: 'named' as const, teachers: ['dana', 'cat'], auto: ['false-alarm' as const] };
      assert.equal(await store.setMemorySettings(a.id, p.id, settings), true);
      assert.deepEqual(await store.memorySettings(p.id), settings);
      await store.addLesson(a.id, p.id, words('Mine'), SHOP, REPO, null);
      await store.deleteProject(a.id, p.id);
      assert.deepEqual(await store.liveLessons(p.id), []);
      assert.deepEqual(await store.memorySettings(p.id), { teach: 'off', teachers: [], auto: [] });
      assert.equal(await teach(store, p.id, taught('Late')), null);
    });

    it('holds a full memory at its limits, also when two are added at once', async () => {
      const { store, a, p } = await people('full');
      const held = is(await teach(store, p.id, taught('Held')));
      for (let i = 1; i < MAX_LIVE_LESSONS; i++) await store.addLesson(a.id, p.id, words(`Lesson ${i}`), SHOP, REPO, null);
      const both = await Promise.all([store.addLesson(a.id, p.id, words('Last'), SHOP, REPO, null), store.addLesson(a.id, p.id, words('Too many'), SHOP, REPO, null)]);
      assert.equal(both.filter((l) => l === 'full').length, 1);
      assert.equal(await store.answerLesson(a.id, p.id, held.id, { answer: 'auto' }, null, null), 'full');
      assert.equal((await store.listLessons(a.id, p.id)).find((l) => l.id === held.id)?.status, 'held');
      assert.deepEqual((await store.memorySettings(p.id)).auto, []);
      // One that takes the place of another still fits.
      const first = (await store.liveLessons(p.id))[0]!;
      const swap = is(await teach(store, p.id, taught('Swap', { replaces: first.id })));
      assert.equal(is(await store.answerLesson(a.id, p.id, swap.id, { answer: 'yes' }, null, null)).status, 'live');
      for (let i = 2; i <= MAX_HELD_LESSONS; i++) assert.equal(is(await teach(store, p.id, taught(`Held ${i}`))).status, 'held');
      assert.equal(await teach(store, p.id, taught('One more')), 'full');
      assert.equal(await store.claimAnswer(p.id, 900, DANA), false, 'nobody pays for a lesson with no room');
    });
  });
}

/** The same contract for every Store, so the memory one in tests behaves like Postgres. */
function contract(name: string, make: () => Promise<Store>) {
  describe(`${name} store`, () => {
    describe('support tickets', () => {
      const DAY = 86_400_000;
      const ask = (ago = 0, over: { message?: string; projectId?: string | null } = {}) => {
        const createdAt = new Date(Date.now() - ago).toISOString();
        return { topic: 'problem' as const, message: 'Broken', projectId: null, createdAt, dueAt: new Date(Date.parse(createdAt) + 30 * DAY).toISOString(), ...over };
      };
      const is = (ticket: SupportTicket | string | null): SupportTicket => {
        assert.ok(ticket && typeof ticket === 'object', String(ticket));
        return ticket;
      };
      const two = async (name: string) => {
        const store = await make();
        const me = await store.upsertUser(identity(`${name}-me`));
        const other = await store.upsertUser(identity(`${name}-other`));
        const add = async (ago = 0, over: Parameters<typeof ask>[1] = {}, userId = me.id) =>
          store.addSupportTicket(userId, ask(ago, over), SUPPORT_TICKET_LIMITS);
        return { store, me, other, add };
      };

      it('saves, lists newest first and closes only the person own', async () => {
        const { store, me, other, add } = await two('support-own');
        const sent = ask(1000);
        const old = is(await store.addSupportTicket(me.id, sent, SUPPORT_TICKET_LIMITS));
        assert.deepEqual(old, { id: old.id, ...sent, state: 'open', answer: null, answeredAt: null, closedAt: null });
        const young = is(await add(0, { message: 'Again' }));
        assert.deepEqual(await store.listSupportTickets(me.id, 50), [young, old]);
        assert.deepEqual(await store.listSupportTickets(me.id, 1), [young]);
        assert.deepEqual(await store.getSupportTicket(me.id, old.id), old);
        assert.deepEqual(await store.listSupportTickets(other.id, 50), []);
        assert.equal(await store.getSupportTicket(other.id, old.id), null);
        assert.equal(await store.closeSupportTicket(other.id, old.id), null);
        const at = new Date();
        const closed = is(await store.closeSupportTicket(me.id, old.id, at));
        assert.deepEqual(closed, { ...old, state: 'closed', closedAt: at.toISOString() });
        assert.deepEqual(await store.closeSupportTicket(me.id, old.id, new Date(at.getTime() + 5000)), closed);
      });

      it('takes only the person own project, and keeps the ticket when the project goes', async () => {
        const { store, me, other, add } = await two('support-project');
        const mine = await store.createProject(me.id, 'Shop');
        const theirs = await store.createProject(other.id, 'Theirs');
        assert.equal(await add(0, { projectId: theirs.id }), 'no_project');
        const ticket = is(await add(0, { projectId: mine.id }));
        assert.equal(ticket.projectId, mine.id);
        await store.deleteProject(me.id, mine.id);
        assert.deepEqual(await store.listSupportTickets(me.id, 50), [{ ...ticket, projectId: null }]);
      });

      it('holds the limits, also when two are saved at once', async () => {
        const { store, me, add } = await two('support-limits');
        for (let i = 1; i < SUPPORT_TICKET_LIMITS.open; i++) is(await add());
        const both = await Promise.all([add(), add()]);
        assert.equal(both.filter((t) => t === 'open_limit').length, 1);
        for (const t of await store.listSupportTickets(me.id, 50)) await store.closeSupportTicket(me.id, t.id);
        for (let i = SUPPORT_TICKET_LIMITS.open; i < SUPPORT_TICKET_LIMITS.perDay - 1; i++) {
          await store.closeSupportTicket(me.id, is(await add()).id);
        }
        const last = await Promise.all([add(), add()]);
        assert.equal(last.filter((t) => t === 'day_limit').length, 1);
      });

      it('counts only the last 24 hours towards the day limit', async () => {
        const { store, me, add } = await two('support-day');
        for (let i = 0; i < SUPPORT_TICKET_LIMITS.perDay; i++) await store.closeSupportTicket(me.id, is(await add(DAY + 60_000)).id);
        is(await add());
      });

      it('deletes tickets closed more than 180 days ago when one is next saved, for everybody', async () => {
        const { store, me, other, add } = await two('support-old');
        const gone = is(await add(200 * DAY));
        const kept = is(await add(200 * DAY));
        const open = is(await add(200 * DAY));
        await store.closeSupportTicket(me.id, gone.id, new Date(Date.now() - 181 * DAY));
        await store.closeSupportTicket(me.id, kept.id, new Date(Date.now() - 179 * DAY));
        assert.equal((await store.listSupportTickets(me.id, 50)).length, 3);
        is(await add(0, {}, other.id));
        assert.deepEqual((await store.listSupportTickets(me.id, 50)).map((t) => t.id).sort(), [kept.id, open.id].sort());
      });

      // The inbox and the notices are everybody's, so each test looks only for its own tickets.
      const person = async (name: string) => {
        const { store, me, other } = await two(name);
        const add = async (topic: 'payment' | 'legal' | 'question', dueInDays: number, userId = me.id) => {
          const createdAt = new Date().toISOString();
          const dueAt = new Date(Date.now() + dueInDays * DAY).toISOString();
          return is(await store.addSupportTicket(userId, { topic, message: 'Help', projectId: null, createdAt, dueAt }, SUPPORT_TICKET_LIMITS));
        };
        return { store, me, staff: other, add };
      };

      it('lists the open tickets that need a person, earliest due first, with who wrote them', async () => {
        const { store, me, add } = await person('support-inbox');
        const project = await store.createProject(me.id, 'Shop');
        const late = await add('payment', -1000);
        const early = is(
          await store.addSupportTicket(
            me.id,
            { topic: 'legal', message: 'Help', projectId: project.id, createdAt: new Date().toISOString(), dueAt: new Date(Date.now() - 2000 * DAY).toISOString() },
            SUPPORT_TICKET_LIMITS,
          ),
        );
        await add('question', -3000);
        await store.closeSupportTicket(me.id, (await add('payment', -3000)).id);
        const from = { name: 'support-inbox-me', email: null };
        assert.deepEqual(await store.listSupportInbox(2), [
          { ...early, from, projectName: 'Shop' },
          { ...late, from, projectName: null },
        ]);
        assert.equal((await store.listSupportInbox(1)).length, 1);
        await store.eraseUser(me.id);
      });

      it('takes one answer only, also when two come at once', async () => {
        const { store, me, staff, add } = await person('support-answer');
        const ticket = await add('payment', 1);
        const at = new Date();
        const both = await Promise.all([
          store.answerSupportTicket(ticket.id, 'One', staff.id, at),
          store.answerSupportTicket(ticket.id, 'Two', staff.id, at),
        ]);
        assert.equal(both.filter((r) => r === 'not_open').length, 1);
        const done = both.find((r) => r !== 'not_open');
        assert.ok(done && typeof done === 'object');
        const { from, projectName, ...saved } = done;
        assert.deepEqual(from, { name: 'support-answer-me', email: null });
        assert.equal(projectName, null);
        assert.deepEqual(saved, { ...ticket, state: 'answered', answer: saved.answer, answeredAt: at.toISOString() });
        assert.deepEqual(await store.getSupportTicket(me.id, ticket.id), saved);

        const easy = await add('question', 1);
        assert.equal(await store.answerSupportTicket(easy.id, 'No', staff.id), null);
        assert.equal(await store.answerSupportTicket('00000000-0000-4000-8000-999999999999', 'No', staff.id), null);
        const closed = await add('payment', 1);
        await store.closeSupportTicket(me.id, closed.id);
        assert.equal(await store.answerSupportTicket(closed.id, 'No', staff.id), 'not_open');
        assert.equal((await store.getSupportTicket(me.id, closed.id))!.answer, null);

        // An erased staff member leaves the answer.
        await store.eraseUser(staff.id);
        assert.deepEqual(await store.getSupportTicket(me.id, ticket.id), saved);
        await store.eraseUser(me.id);
      });

      it('hands each waiting notice to one caller, and again after a wait', async () => {
        const { store, me, add } = await person('support-notice');
        const later = (seconds: number) => new Date(Date.now() + seconds * 1000);
        // Holds back whatever earlier tests left waiting.
        while (await store.claimSupportNotice(SUPPORT_NOTICE_RULES));
        await add('question', 1);
        const ticket = await add('payment', 1);
        const notice = { id: ticket.id, topic: 'payment', dueAt: ticket.dueAt };
        const both = await Promise.all([store.claimSupportNotice(SUPPORT_NOTICE_RULES), store.claimSupportNotice(SUPPORT_NOTICE_RULES)]);
        assert.deepEqual(both.filter(Boolean), [notice]);
        const mine = async (seconds: number) => {
          const found = [];
          for (let claimed; (claimed = await store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(seconds))); ) found.push(claimed.id);
          return found.filter((id) => id === ticket.id).length;
        };
        assert.equal(await mine(590), 0);
        assert.equal(await mine(1300), 1);
        await store.settleSupportNotice(ticket.id, 'sent');
        assert.equal(await mine(5000), 0);
        const refused = await add('legal', 1);
        await store.settleSupportNotice(refused.id, 'refused');
        const found = [];
        for (let claimed; (claimed = await store.claimSupportNotice(SUPPORT_NOTICE_RULES, later(9000))); ) found.push(claimed.id);
        assert.ok(!found.includes(refused.id));
        await store.eraseUser(me.id);
      });

      it('erases them with the person', async () => {
        const { store, me, other, add } = await two('support-erase');
        is(await add());
        const theirs = is(await add(0, {}, other.id));
        await store.eraseUser(me.id);
        assert.deepEqual(await store.listSupportTickets(me.id, 50), []);
        assert.deepEqual(await store.listSupportTickets(other.id, 50), [theirs]);
      });
    });

    it('keeps issue reports within the sender and day limits, then forgets the sender', async () => {
      const store = await make();
      const limits = { perSender: 2, senderSeconds: 600, perDay: 4, keepDays: 180, keepSenderSeconds: 86_400, forwardPerSender: 3 };
      // A day ahead, so no other report falls in the windows.
      const start = Date.now() + 2 * 86_400_000;
      const add = (sender: string, seconds: number) =>
        store.addIssueReport(
          { app: 'versimo', client: null, page: '/', message: 'Broken', sender },
          limits,
          new Date(start + seconds * 1000),
        );
      // Sent at once, some may be busy, but never more than the limit are saved.
      const first = await Promise.all(Array.from({ length: 4 }, () => add('a', 0)));
      assert.ok(first.every((r) => r === 'saved' || r === 'busy' || r === 'sender_limit'));
      let saved = first.filter((r) => r === 'saved').length;
      assert.ok(saved >= 1 && saved <= 2, String(first));
      for (; saved < 2; saved += 1) assert.equal(await add('a', 0), 'saved');
      assert.equal(await add('a', 0), 'sender_limit');
      assert.equal(await add('b', 1), 'saved');
      // The window has passed for the first sender.
      assert.equal(await add('a', 601), 'saved');
      assert.equal(await add('c', 602), 'day_limit');
      assert.equal(await add('c', 86_400 + 602), 'saved');
    });

    it('hands each waiting report to one caller, within the day limit, until it is settled', async () => {
      const store = await make();
      // Far enough ahead that no report of another test is young enough to be claimed.
      const start = Date.now() + 400 * 86_400_000;
      const rules = { perDay: 2, maxTries: 2, maxAgeDays: 7, retrySeconds: 600 };
      const at = (seconds: number) => new Date(start + seconds * 1000);
      const limits = { perSender: 5, senderSeconds: 600, perDay: 500, keepDays: 1000, keepSenderSeconds: 86_400, forwardPerSender: 3 };
      for (const [i, message] of ['a', 'b', 'c'].entries()) {
        await store.addIssueReport({ app: 'versimo', client: null, page: '/', message, sender: message }, limits, at(i));
      }
      const both = await Promise.all([store.claimIssueReport(rules, at(10)), store.claimIssueReport(rules, at(10))]);
      const first = both.find((r) => r)!;
      assert.equal(first.message, 'a');
      assert.ok(both.filter((r) => r).length === 1 || both.map((r) => r?.message).sort().join() === 'a,b');
      const second = both.find((r) => r && r !== first) ?? (await store.claimIssueReport(rules, at(11)));
      assert.equal(second!.message, 'b');
      assert.equal(await store.claimIssueReport(rules, at(12)), null, 'two in flight fill the day');
      await store.settleIssueReport(first.id, 'sent', at(13));
      await store.settleIssueReport(second!.id, 'refused', at(13));
      const third = await store.claimIssueReport(rules, at(14));
      assert.equal(third!.message, 'c');
      // It failed: tried once more after the wait, then left alone.
      assert.equal((await store.claimIssueReport(rules, at(700)))?.message, 'c');
      assert.equal(await store.claimIssueReport(rules, at(1400)), null);
    });

    it('counts a sender past the rate window and holds back what is over the forwarding share', async () => {
      const store = await make();
      const start = Date.now() + 500 * 86_400_000;
      const limits = { perSender: 2, senderSeconds: 600, perDay: 500, keepDays: 1000, keepSenderSeconds: 86_400, forwardPerSender: 3 };
      const add = (message: string, seconds: number) =>
        store.addIssueReport({ app: 'versimo', client: null, page: '/', message, sender: 'share' }, limits, new Date(start + seconds * 1000));
      for (const [i, seconds] of [0, 1, 700, 701, 1400].entries()) assert.equal(await add(`s${i}`, seconds), 'saved');
      const rules = { perDay: 50, maxTries: 1, maxAgeDays: 7, retrySeconds: 600 };
      const sent: string[] = [];
      for (;;) {
        const next = await store.claimIssueReport(rules, new Date(start + 1500 * 1000));
        if (!next) break;
        sent.push(next.message);
        await store.settleIssueReport(next.id, 'sent', new Date(start + 1500 * 1000));
      }
      assert.deepEqual(sent, ['s0', 's1', 's2']);
    });

    it('takes AI credits up to each limit, exactly, and gives them back', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('credits-a'));
      const b = await store.upsertUser(identity('credits-b'));
      const now = new Date();
      // Next month, which starts with nothing used.
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
      const take = (owner: string, units = 10) => store.takeAiCredit(owner, month, 3, month, units, 40);
      const first = await Promise.all(Array.from({ length: 5 }, () => take(a.id)));
      assert.equal(first.filter(Boolean).length, 3);
      assert.equal(await take(b.id), true);
      assert.equal(await take(b.id, 1), false);
      // A settled call frees what it did not use, and a returned credit frees the person only.
      await store.settleAiUnits(month, -5);
      await store.returnAiCredit(a.id, month);
      assert.equal(await take(a.id, 6), false);
      assert.equal(await take(a.id, 5), true);
      assert.deepEqual(await store.listAiCredits(a.id), [{ month, used: 3 }]);
      await store.eraseUser(a.id);
      assert.deepEqual(await store.listAiCredits(a.id), []);
      // The day's count stays.
      assert.equal(await take(b.id, 1), false);
    });

    it('keeps one user per issuer and subject', async () => {
      const store = await make();
      const first = await store.upsertUser(identity('same'));
      const again = await store.upsertUser({ ...identity('same'), email: 'new@example.com' });
      assert.equal(first.id, again.id);
      assert.equal(again.email, 'new@example.com');
      const other = await store.upsertUser(identity('other'));
      assert.notEqual(first.id, other.id);
    });

    it('scopes projects to their owner', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('owner-a'));
      const b = await store.upsertUser(identity('owner-b'));
      const p = await store.createProject(a.id, 'Shop');
      assert.equal((await store.getProject(a.id, p.id))?.name, 'Shop');
      assert.equal(await store.getProject(b.id, p.id), null);
      assert.equal(await store.renameProject(b.id, p.id, 'X'), null);
      assert.equal(await store.deleteProject(b.id, p.id), false);
      assert.deepEqual(
        (await store.listProjects(a.id)).map((x) => x.id),
        [p.id],
      );
      assert.deepEqual(await store.listProjects(b.id), []);
    });

    it('holds parallel project creates to the given limit per owner', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('limit-a'));
      const b = await store.upsertUser(identity('limit-b'));
      const first = await Promise.all(['One', 'Two', 'Three', 'Four', 'Five'].map((name) => store.createProject(a.id, name, 1)));
      assert.equal(first.filter(Boolean).length, 1);
      assert.equal((await store.listProjects(a.id)).length, 1);
      assert.equal(await store.createProject(a.id, 'Six', 1), null);
      assert.ok(await store.createProject(b.id, 'Other', 1));
      const more = await Promise.all(['A', 'B', 'C'].map((name) => store.createProject(a.id, name, 2)));
      assert.equal(more.filter(Boolean).length, 1);
      assert.equal((await store.listProjects(a.id)).length, 2);
    });

    it('creates a module once and writes modules and history together', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('mods'));
      const p = await store.createProject(u.id, 'Shop');
      assert.equal(await store.createModule(p.id, billing, entry('create', '1.0.0'), app(u.id)), true);
      assert.equal(await store.createModule(p.id, billing, entry('create', '1.0.0'), app(u.id)), false);

      const updated = await store.updateModule(
        p.id,
        'billing',
        (m) => ({
          record: { ...m, next: '1.1.0', updatedAt: '2026-11-25T11:00:00.000Z' },
          entries: [{ ...entry('draft', '1.1.0'), at: '2026-11-25T11:00:00.000Z' }],
        }),
        app(u.id),
      );
      assert.equal(updated?.next, '1.1.0');
      assert.equal(await store.updateModule(p.id, 'search', (m) => ({ record: m, entries: [] }), app(u.id)), null);

      const [mod] = await store.listModules(p.id);
      assert.deepEqual(mod, { ...billing, next: '1.1.0', updatedAt: '2026-11-25T11:00:00.000Z' });
      const history = await store.listHistory(p.id, 10);
      assert.deepEqual(
        history.map((h) => [h.action, h.to, h.by, h.byUser, h.actor, h.client]),
        [
          ['draft', '1.1.0', 'Catalin', u.id, 'app', null],
          ['create', '1.0.0', 'Catalin', u.id, 'app', null],
        ],
      );
    });

    it('finds a module\'s latest rollback behind any number of later lines', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('rolled'));
      const p = await store.createProject(u.id, 'Shop');
      await store.createModule(p.id, billing, entry('create', '1.0.0'), app(u.id));
      assert.equal(await store.lastRollback(p.id, 'billing'), null);
      const write = (entries: AuditEntry[]) => store.updateModule(p.id, 'billing', (m) => ({ record: m, entries }), app(u.id));
      await write([entry('rollback', '1.0.0'), entry('rollback', '1.0.1')]);
      await write(Array.from({ length: 501 }, () => entry('rollout', '50')));
      assert.equal((await store.lastRollback(p.id, 'billing'))?.to, '1.0.1');
      assert.equal(await store.lastRollback(p.id, 'search'), null);
    });

    it('connects a repository to the owner\'s project only', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('gh-a'));
      const b = await store.upsertUser(identity('gh-b'));
      const p = await store.createProject(a.id, 'Shop');
      assert.equal(await store.getGithub(a.id, p.id), null);
      assert.equal(await store.setGithub(b.id, p.id, { installationId: 7, repo: 'acme/shop' }), false);
      assert.equal(await store.setGithub(a.id, p.id, { installationId: 7, repo: null }), true);
      assert.deepEqual(await store.getGithub(a.id, p.id), { installationId: 7, repo: null });
      assert.deepEqual(await store.projectsForRepo(7, 'acme/shop'), []);
      assert.equal(await store.setGithub(a.id, p.id, { installationId: 7, repo: 'Acme/Shop' }), true);
      assert.equal(await store.getGithub(b.id, p.id), null);
      assert.deepEqual(await store.projectsForRepo(7, 'acme/shop'), [p.id]);
      assert.deepEqual(await store.projectsForRepo(8, 'acme/shop'), []);
      assert.deepEqual((await store.getProject(a.id, p.id))?.name, 'Shop');
      assert.equal(await store.setGithub(a.id, p.id, null), true);
      assert.equal(await store.getGithub(a.id, p.id), null);
    });

    it('keeps one PostHog connection per project, for its owner only', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('ph-a'));
      const b = await store.upsertUser(identity('ph-b'));
      const p = await store.createProject(a.id, 'Shop');
      assert.equal(await store.getPosthog(a.id, p.id), null);
      const link = { region: 'eu' as const, projectId: 256908, sealedKey: 'v1.iv.data' };
      assert.equal(await store.setPosthog(b.id, p.id, link), false);
      assert.equal(await store.setPosthog(a.id, p.id, link), true);
      assert.deepEqual(await store.getPosthog(a.id, p.id), link);
      assert.equal(await store.getPosthog(b.id, p.id), null);
      assert.deepEqual(await store.getProject(a.id, p.id).then((x) => Object.keys(x!).sort()), ['createdAt', 'id', 'name', 'updatedAt']);
      assert.equal(await store.setPosthog(a.id, p.id, null), true);
      assert.equal(await store.getPosthog(a.id, p.id), null);
    });

    it('keeps one Slack webhook per project, for its owner only', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('slack-a'));
      const b = await store.upsertUser(identity('slack-b'));
      const p = await store.createProject(a.id, 'Shop');
      assert.equal(await store.getSlack(a.id, p.id), null);
      assert.equal(await store.setSlack(b.id, p.id, 'v1.iv.data'), false);
      assert.equal(await store.setSlack(a.id, p.id, 'v1.iv.data'), true);
      assert.equal(await store.getSlack(a.id, p.id), 'v1.iv.data');
      assert.equal(await store.getSlack(b.id, p.id), null);
      assert.deepEqual(Object.keys((await store.getProject(a.id, p.id))!).sort(), ['createdAt', 'id', 'name', 'updatedAt']);
      assert.equal(await store.setSlack(a.id, p.id, null), true);
      assert.equal(await store.getSlack(a.id, p.id), null);
    });

    it('keeps one AI key per project, for its owner, and finds it for the webhook', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('ai-a'));
      const b = await store.upsertUser(identity('ai-b'));
      const p = await store.createProject(a.id, 'Shop');
      assert.equal(await store.getAi(a.id, p.id), null);
      assert.equal(await store.aiForProject(p.id), null);
      const link = { quality: 'balanced' as const, sealedKey: 'v1.iv.data' };
      assert.equal(await store.setAi(b.id, p.id, link), false);
      assert.equal(await store.setAi(a.id, p.id, link), true);
      assert.deepEqual(await store.getAi(a.id, p.id), link);
      assert.equal(await store.getAi(b.id, p.id), null);
      assert.deepEqual(await store.aiForProject(p.id), { ...link, ownerId: a.id });
      assert.deepEqual(await store.getProject(a.id, p.id).then((x) => Object.keys(x!).sort()), ['createdAt', 'id', 'name', 'updatedAt']);
      assert.equal(await store.setAi(a.id, p.id, null), true);
      assert.equal(await store.aiForProject(p.id), null);
    });

    it('keeps one AI review instructions text per project, for its owner only', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('instructions-a'));
      const b = await store.upsertUser(identity('instructions-b'));
      const p = await store.createProject(a.id, 'Shop');
      const other = await store.createProject(a.id, 'Other');
      assert.equal(await store.getAiInstructions(a.id, p.id), null);
      assert.equal(await store.aiInstructionsForProject(p.id), null);
      assert.equal(await store.setAiInstructions(b.id, p.id, 'Theirs.'), false);
      assert.equal(await store.setAiInstructions(a.id, p.id, 'Check money maths first.'), true);
      assert.equal(await store.getAiInstructions(a.id, p.id), 'Check money maths first.');
      assert.equal(await store.getAiInstructions(b.id, p.id), null);
      assert.equal(await store.aiInstructionsForProject(p.id), 'Check money maths first.');
      assert.equal(await store.aiInstructionsForProject(other.id), null);
      assert.equal(await store.setAiInstructions(a.id, p.id, null), true);
      assert.equal(await store.getAiInstructions(a.id, p.id), null);
      assert.equal(await store.aiInstructionsForProject(p.id), null);
    });

    memoryContract(make);

    it('keeps one read and one deploy key hash per project, for its owner only', async () => {
      const store = await make();
      const a = await store.upsertUser(identity('rk-a'));
      const b = await store.upsertUser(identity('rk-b'));
      const p = await store.createProject(a.id, 'Shop');
      const read = 'a'.repeat(64);
      const deploy = 'b'.repeat(64);
      assert.equal(await store.hasKey(a.id, p.id, 'read'), false);
      assert.equal(await store.hasKey(b.id, p.id, 'read'), null);
      assert.equal(await store.setKey(b.id, p.id, 'read', read), false);
      assert.equal(await store.projectForKey('read', read), null);
      assert.equal(await store.setKey(a.id, p.id, 'read', read), true);
      assert.equal(await store.setKey(a.id, p.id, 'deploy', deploy), true);
      assert.equal(await store.hasKey(a.id, p.id, 'read'), true);
      assert.deepEqual(await store.projectForKey('read', read), { projectId: p.id, ownerId: a.id });
      assert.deepEqual(await store.projectForKey('deploy', deploy), { projectId: p.id, ownerId: a.id });
      assert.equal(await store.projectForKey('deploy', read), null);
      assert.deepEqual(await store.getProject(a.id, p.id).then((x) => Object.keys(x!).sort()), ['createdAt', 'id', 'name', 'updatedAt']);
      assert.equal(await store.setKey(a.id, p.id, 'read', null), true);
      assert.equal(await store.projectForKey('read', read), null);
      assert.equal(await store.hasKey(a.id, p.id, 'deploy'), true);
    });

    it('clears every project of a removed installation', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('gh-clear'));
      const p = await store.createProject(u.id, 'Shop');
      const q = await store.createProject(u.id, 'Blog');
      await store.setGithub(u.id, p.id, { installationId: 99, repo: 'acme/shop' });
      await store.setGithub(u.id, q.id, { installationId: 99, repo: 'acme/blog' });
      assert.equal(await store.clearInstallation(99), 2);
      assert.equal(await store.getGithub(u.id, p.id), null);
      assert.equal(await store.clearInstallation(99), 0);
    });

    it('records a module the GitHub app created, with no user', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('gh-mod'));
      const p = await store.createProject(u.id, 'Shop');
      assert.equal(await store.createModule(p.id, billing, { ...entry('create', '1.0.0'), by: 'GitHub' }, { kind: 'github', userId: null, client: null }), true);
      assert.deepEqual((await store.listHistory(p.id, 10)).map((h) => [h.by, h.byUser, h.actor]), [['GitHub', null, 'github']]);
    });

    it('finds when a version last became a channel, ignoring rollout steps', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('served'));
      const p = await store.createProject(u.id, 'Shop');
      const at = (ago: number) => new Date(Date.now() - ago).toISOString();
      await store.createModule(p.id, billing, { ...entry('create', '1.0.0'), at: at(4000) }, app(u.id));
      const step = (action: AuditEntry['action'], to: string, ago: number) =>
        store.updateModule(p.id, 'billing', (m) => ({ record: m, entries: [{ ...entry(action, to), at: at(ago) }] }), app(u.id));
      await step('draft', '1.1.0', 3000);
      await step('rollout', '1.1.0', 2000);
      await step('promote', '1.0.0', 1000);
      const history = await store.listHistory(p.id, 10);
      assert.equal(await store.servedSince(p.id, 'billing', '1.1.0'), history.find((h) => h.action === 'draft')!.at);
      assert.equal(await store.servedSince(p.id, 'billing', '1.0.0'), history.find((h) => h.action === 'promote')!.at);
      assert.equal(await store.servedSince(p.id, 'billing', '9.9.9'), null);
      assert.equal(await store.servedSince(p.id, 'search', '1.0.0'), null);
    });

    it('dates each slot from the change that put its version there, using the transitions the app writes', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('stale'));
      const p = await store.createProject(u.id, 'Shop');
      const other = await store.createProject(u.id, 'Other');
      const now = new Date('2026-12-16T12:00:00.000Z');
      const day = 86_400_000;
      const ago = (n: number) => new Date(now.getTime() - n * day).toISOString();
      // last and current moved at 35 days, next was drafted at 10, a later rollout does not date it.
      await seedModule(store, p.id, 'billing', { current: '1.0.0', at: ago(60) }, [
        { do: 'draft', version: '1.1.0', at: ago(40) },
        { do: 'promote', at: ago(35) },
        { do: 'draft', version: '1.2.0', at: ago(10) },
        { do: 'rollout', percent: 50, at: ago(1) },
      ]);
      await seedModule(store, p.id, 'fresh', { current: '1.0.0', at: ago(29) });
      // A last given at create time, as the modules route and the GitHub import write it.
      await seedModule(store, p.id, 'imported', { last: '0.9.0', current: '1.0.0', at: ago(300) });
      // An old current promoted today: last changed today, so it is not stale.
      await seedModule(store, p.id, 'promoted', { current: '1.0.0', at: ago(60) }, [
        { do: 'draft', version: '1.1.0', at: ago(55) },
        { do: 'promote', at: ago(0) },
      ]);
      // A rollback puts the old version back as current, dated from the rollback.
      await seedModule(store, p.id, 'search', { current: '2.0.0', at: ago(50) }, [
        { do: 'draft', version: '2.1.0', at: ago(45) },
        { do: 'promote', at: ago(40) },
        { do: 'rollback', at: ago(32) },
      ]);
      await seedModule(store, other.id, 'elsewhere', { current: '1.0.0', at: ago(90) });

      assert.deepEqual(await store.staleSlots(p.id, 30, now), [
        { module: 'billing', slot: 'last', version: '1.0.0', at: ago(35) },
        { module: 'billing', slot: 'current', version: '1.1.0', at: ago(35) },
        { module: 'imported', slot: 'last', version: '0.9.0', at: ago(300) },
        { module: 'imported', slot: 'current', version: '1.0.0', at: ago(300) },
        { module: 'search', slot: 'current', version: '2.0.0', at: ago(32) },
      ]);
      assert.deepEqual((await store.staleSlots(p.id, 36, now)).map((s) => [s.module, s.slot]), [
        ['imported', 'last'],
        ['imported', 'current'],
      ]);
      assert.deepEqual((await store.staleSlots(p.id, 10, now)).map((s) => [s.module, s.slot, s.version]), [
        ['billing', 'last', '1.0.0'],
        ['billing', 'current', '1.1.0'],
        ['billing', 'next', '1.2.0'],
        ['fresh', 'current', '1.0.0'],
        ['imported', 'last', '0.9.0'],
        ['imported', 'current', '1.0.0'],
        ['search', 'current', '2.0.0'],
      ]);
      assert.deepEqual(await store.staleSlots(other.id, 30, now), [
        { module: 'elsewhere', slot: 'current', version: '1.0.0', at: ago(90) },
      ]);
    });

    it('leaves a module marked never stale out of the stale report until unmarked', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('never-stale'));
      const p = await store.createProject(u.id, 'Shop');
      const now = new Date('2026-12-16T12:00:00.000Z');
      const ago = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
      await seedModule(store, p.id, 'kill-switch', { current: '1.0.0', at: ago(60) });
      await seedModule(store, p.id, 'other', { current: '1.0.0', at: ago(60) });
      const before = (await store.listModules(p.id)).find((m) => m.module === 'kill-switch')!;
      const marked = await store.updateModule(
        p.id,
        'kill-switch',
        (m) => ({ record: { ...m, neverStale: true, neverStaleReason: 'Kill switch' }, entries: [] }),
        app(u.id),
      );
      assert.equal(marked?.neverStale, true);
      assert.equal(marked?.neverStaleReason, 'Kill switch');
      assert.equal(marked?.updatedAt, before.updatedAt);
      assert.equal((await store.listHistory(p.id, 10)).length, 2);
      const listed = (await store.listModules(p.id)).find((m) => m.module === 'kill-switch')!;
      assert.equal(listed.neverStale, true);
      assert.equal(listed.neverStaleReason, 'Kill switch');
      assert.equal(listed.updatedAt, before.updatedAt);
      assert.deepEqual(
        (await store.staleSlots(p.id, 30, now)).map((s) => s.module),
        ['other'],
      );
      const cleared = await store.updateModule(
        p.id,
        'kill-switch',
        (m) => ({ record: { ...m, neverStale: false, neverStaleReason: null }, entries: [] }),
        app(u.id),
      );
      assert.equal(cleared?.neverStale, false);
      assert.equal(cleared?.neverStaleReason, null);
      assert.deepEqual(
        (await store.staleSlots(p.id, 30, now)).map((s) => s.module),
        ['kill-switch', 'other'],
      );
    });

    it('records the MCP client that made a change with the deploy key', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('mcp-mod'));
      const p = await store.createProject(u.id, 'Shop');
      const mcp: Actor = { kind: 'mcp', userId: null, client: 'Claude-CLI-ab12cd' };
      assert.equal(await store.createModule(p.id, billing, entry('create', '1.0.0'), mcp), true);
      const [h] = await store.listHistory(p.id, 10);
      assert.deepEqual([h!.byUser, h!.actor, h!.client], [null, 'mcp', 'Claude-CLI-ab12cd']);
    });

    it('lists modules that build the same valid runtime file every time', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('runtime'));
      const p = await store.createProject(u.id, 'Shop');
      const at = (ago: number) => new Date(Date.now() - ago).toISOString();
      for (const [module, ago] of [['search', 3000], ['billing', 1000], ['a-b', 2000]] as const) {
        await store.createModule(p.id, { ...billing, module, updatedAt: at(ago) }, { ...entry('create', '1.0.0'), module }, app(u.id));
      }
      const first = buildRuntimeFile(p.id, await store.listModules(p.id));
      const second = buildRuntimeFile(p.id, await store.listModules(p.id));
      assert.equal(JSON.stringify(first), JSON.stringify(second));
      assert.deepEqual(first.modules.map((m) => m.module), ['a-b', 'billing', 'search']);
      assert.equal(first.revision, Math.max(...first.modules.map((m) => Date.parse(m.updatedAt))));
      assert.deepEqual(validateRuntimeFile(first), { ok: true, errors: [] });
    });

    it('deletes a project with its modules and history', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('gone'));
      const p = await store.createProject(u.id, 'Shop');
      await store.createModule(p.id, billing, entry('create', '1.0.0'), app(u.id));
      assert.equal(await store.deleteProject(u.id, p.id), true);
      assert.deepEqual(await store.listModules(p.id), []);
      assert.deepEqual(await store.listHistory(p.id, 10), []);
    });

    it('keeps archive requests per project, newest first, and drops them with the project', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('archive'));
      const p = await store.createProject(u.id, 'Shop');
      const other = await store.createProject(u.id, 'Other');
      const first = await store.createArchiveRequest(p.id, {
        requestedBy: u.id,
        fromDay: '2025-01-01',
        toDay: '2025-03-31',
        dueAt: '2026-11-25T10:00:00.000Z',
      });
      assert.deepEqual(
        [first.requestedBy, first.fromDay, first.toDay, first.dueAt, first.status],
        [u.id, '2025-01-01', '2025-03-31', '2026-11-25T10:00:00.000Z', 'open'],
      );
      const second = await store.createArchiveRequest(p.id, { ...first, fromDay: '2025-04-01', toDay: '2025-04-01' });
      assert.equal(await store.archiveBinding(), null);
      assert.equal(await store.bindArchive('archive-a'), true);
      assert.equal(await store.bindArchive('archive-a'), true);
      assert.equal(await store.bindArchive('archive-b'), false);
      assert.equal(await store.archiveBinding(), 'archive-a');
      assert.deepEqual((await store.listArchiveRequests(p.id, 50)).map((r) => r.id), [second.id, first.id]);
      assert.deepEqual((await store.listArchiveRequests(p.id, 1)).map((r) => r.id), [second.id]);
      assert.deepEqual(await store.listArchiveRequests(other.id, 50), []);
      await store.deleteProject(u.id, p.id);
      assert.deepEqual(await store.listArchiveRequests(p.id, 50), []);
    });

    it('keeps one registry per project, replaces it and drops it with the project', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('registry'));
      const p = await store.createProject(u.id, 'Shop');
      const other = await store.createProject(u.id, 'Other');
      const registry: RegistryRecord = {
        format: 1,
        registry: 'shop-app',
        updatedAt: '2026-03-12T09:30:00Z',
        routes: [{ path: '/orders/:id', holder: 'order' }],
        holders: [{ holder: 'order', module: 'billing', version: '1.0.0', props: { layout: 'detail', columns: [1, 2] } }],
      };
      assert.equal(await store.getRegistry(p.id), null);
      await store.setRegistry(p.id, registry);
      assert.deepEqual(await store.getRegistry(p.id), registry);
      assert.equal(await store.getRegistry(other.id), null);
      const next: RegistryRecord = { ...registry, updatedAt: '2026-04-01T00:00:00Z', holders: [{ holder: 'order', module: 'billing' }] };
      await store.setRegistry(p.id, next);
      assert.deepEqual(await store.getRegistry(p.id), next);
      assert.equal(await store.getRegistry(other.id), null);
      await assert.rejects(store.setRegistry(crypto.randomUUID(), registry));
      assert.equal(await store.deleteProject(u.id, p.id), true);
      assert.equal(await store.getRegistry(p.id), null);
    });

    it('keeps one record per plan in a project, replaces it, lists the plans and drops them with the project', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('plan-records'));
      const p = await store.createProject(u.id, 'Shop');
      const other = await store.createProject(u.id, 'Other');
      const record: RegistryRecord = {
        format: 1,
        registry: 'plan-free',
        updatedAt: '2026-12-10T09:00:00Z',
        routes: [],
        holders: [{ holder: 'versimo', module: 'versimo', props: { projects: 1, aiCreditsPerMonth: 100 } }],
      };
      assert.equal(await store.getPlanRecord(p.id, 'free'), null);
      await store.setPlanRecord(p.id, 'free', record);
      await store.setPlanRecord(p.id, 'starter', { ...record, registry: 'plan-starter' });
      assert.deepEqual(await store.getPlanRecord(p.id, 'free'), record);
      assert.deepEqual(await store.listPlanRecords(p.id), ['free', 'starter']);
      assert.equal(await store.getPlanRecord(other.id, 'free'), null);
      assert.equal(await store.getRegistry(p.id), null);
      const next: RegistryRecord = { ...record, updatedAt: '2026-12-11T00:00:00Z' };
      await store.setPlanRecord(p.id, 'free', next);
      assert.deepEqual(await store.getPlanRecord(p.id, 'free'), next);
      await assert.rejects(store.setPlanRecord(crypto.randomUUID(), 'free', record));
      assert.equal(await store.deleteProject(u.id, p.id), true);
      assert.equal(await store.getPlanRecord(p.id, 'free'), null);
      assert.deepEqual(await store.listPlanRecords(p.id), []);
    });

    it('writes a registry history line in the same save, with its change fields and pins', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('registry-history'));
      const p = await store.createProject(u.id, 'Shop');
      const registry: RegistryRecord = {
        format: 1,
        registry: 'shop-app',
        updatedAt: '2026-03-12T09:30:00Z',
        routes: [{ path: '/orders/:id', holder: 'order' }],
        holders: [{ holder: 'order', module: 'billing', version: '1.0.0' }],
      };
      const line: AuditEntry = {
        module: 'registry:shop-app',
        at: '2026-11-25T11:00:00.000Z',
        action: 'registry',
        from: null,
        to: null,
        by: 'Catalin',
        detail: { change: { reason: 'Pin billing', ticket: 'LV-1' }, pins: [{ holder: 'order', from: null, to: '1.0.0' }] },
      };
      await store.setRegistry(p.id, registry, { entry: line, actor: app(u.id) });
      await store.setRegistry(p.id, registry);
      const history = await store.listHistory(p.id, 10);
      assert.equal(history.length, 1);
      assert.equal(history[0]!.action, 'registry');
      assert.equal(history[0]!.module, 'registry:shop-app');
      assert.deepEqual(history[0]!.detail, line.detail);
      assert.equal(history[0]!.by, 'Catalin');
      assert.equal(history[0]!.actor, 'app');
      // A registry line is not a module slot, so it dates nothing.
      assert.equal(await store.servedSince(p.id, 'registry:shop-app', '1.0.0'), null);
      assert.deepEqual(await store.staleSlots(p.id, 1), []);
    });

    it('works out the pins of overlapping registry saves against the registry each one replaced', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('registry-race'));
      const p = await store.createProject(u.id, 'Shop');
      const at = (version: string): RegistryRecord => ({
        format: 1,
        registry: 'shop-app',
        updatedAt: '2026-03-12T09:30:00Z',
        routes: [],
        holders: [{ holder: 'order', module: 'billing', version }],
      });
      const save = (version: string) =>
        store.setRegistry(p.id, at(version), {
          entry: { module: 'registry:shop-app', at: new Date().toISOString(), action: 'registry', from: null, to: null, by: 'Catalin' },
          actor: app(u.id),
          detail: (before) => ({
            change: {},
            pins: [{ holder: 'order', from: before?.holders[0]?.version ?? null, to: version }],
          }),
        });
      await save('1.0.0');
      await Promise.all([save('1.1.0'), save('1.2.0')]);
      const pins = (await store.listHistory(p.id, 10)).reverse().map((h) => h.detail!.pins[0]);
      assert.deepEqual(pins[0], { holder: 'order', from: null, to: '1.0.0' });
      assert.deepEqual(pins[1]!.from, '1.0.0');
      assert.deepEqual(pins[2]!.from, pins[1]!.to);
      assert.deepEqual(new Set([pins[1]!.to, pins[2]!.to]), new Set(['1.1.0', '1.2.0']));
    });

    it('covers a first registry save and overlapping first saves', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('registry-first-race'));
      const p = await store.createProject(u.id, 'Shop');
      const rec = (version: string): RegistryRecord => ({
        format: 1,
        registry: 'shop-app',
        updatedAt: '2026-03-12T09:30:00Z',
        routes: [],
        holders: [{ holder: 'order', module: 'billing', version }],
      });
      const save = (version: string) =>
        store.setRegistry(p.id, rec(version), {
          entry: { module: 'registry:shop-app', at: new Date().toISOString(), action: 'registry', from: null, to: null, by: null },
          actor: app(u.id),
          detail: (before) => ({ change: {}, pins: [{ holder: 'order', from: before?.holders[0]?.version ?? null, to: version }] }),
        });
      await Promise.all([save('1.0.0'), save('1.1.0')]);
      const pins = (await store.listHistory(p.id, 10)).reverse().map((h) => h.detail!.pins[0]!);
      assert.equal(pins.length, 2);
      assert.equal(pins[0]!.from, null);
      assert.equal(pins[1]!.from, pins[0]!.to);
    });

    it('lists history before a time without names, deletes named rows and completes open archive requests', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('archive-worker'));
      const p = await store.createProject(u.id, 'Shop');
      const q = await store.createProject(u.id, 'Other');
      const early = '2025-01-01T10:00:00.000Z';
      const late = '2025-06-01T10:00:00.000Z';
      await store.createModule(p.id, { ...billing, updatedAt: early }, { ...entry('create', '1.0.0'), at: early, by: 'Catalina' }, app(u.id));
      await store.updateModule(
        p.id,
        'billing',
        (m) => ({
          record: { ...m, updatedAt: late },
          entries: [{ ...entry('draft', '1.0.1'), at: late, by: 'Catalina', from: '1.0.0' }],
        }),
        app(u.id),
      );
      assert.ok((await store.listProjectIds()).includes(p.id));
      const older = await store.listHistoryBefore(p.id, '2025-03-01T00:00:00.000Z', 10);
      assert.equal(older.length, 1);
      assert.deepEqual(
        { module: older[0]!.module, at: older[0]!.at, to: older[0]!.to, byUser: older[0]!.byUser, actor: older[0]!.actor },
        { module: 'billing', at: early, to: '1.0.0', byUser: u.id, actor: 'app' },
      );
      assert.equal('by' in older[0]!, false);
      assert.equal('name' in older[0]!, false);
      const inDays = await store.listHistoryInDays(p.id, '2025-06-01', '2025-06-01');
      assert.deepEqual(inDays.map((h) => h.to), ['1.0.1']);
      assert.equal(await store.deleteHistory(p.id, [older[0]!.id]), 1);
      assert.equal(await store.deleteHistory(p.id, [older[0]!.id]), 0);
      const latest = await store.listHistoryBefore(p.id, '2025-07-01T00:00:00.000Z', 10);
      assert.equal(await store.archiveHistory(p.id, latest), 1);
      assert.deepEqual(await store.archivedHistory(p.id), [{ id: latest[0]!.id, day: '2025-06-01' }]);
      assert.deepEqual(await store.archivedHistory(p.id, '2025-06-01', '2025-06-01'), [{ id: latest[0]!.id, day: '2025-06-01' }]);
      assert.deepEqual(await store.archivedHistory(p.id, '2025-06-02', '2025-06-30'), []);
      await assert.rejects(store.archiveHistory(p.id, latest), /deleted 0/);
      assert.deepEqual((await store.listHistory(p.id, 10)).map((h) => h.to), []);
      assert.deepEqual(await store.archivedHistory(p.id), [{ id: latest[0]!.id, day: '2025-06-01' }]);
      assert.equal(await store.servedSince(p.id, 'billing', '1.0.0'), early);
      assert.deepEqual(
        (await store.staleSlots(p.id, 30, new Date('2026-12-31T00:00:00.000Z'))).map((s) => [s.module, s.slot, s.version, s.at]),
        [['billing', 'current', '1.0.0', early]],
      );

      const later = await store.createArchiveRequest(p.id, { requestedBy: u.id, fromDay: '2024-01-01', toDay: '2024-02-01', dueAt: '2026-12-20T00:00:00.000Z' });
      const sooner = await store.createArchiveRequest(q.id, { requestedBy: u.id, fromDay: '2024-01-01', toDay: '2024-02-01', dueAt: '2026-12-19T00:00:00.000Z' });
      const open = await store.listOpenArchiveRequests(10);
      assert.deepEqual(open.map((r) => [r.id, r.projectId]), [[sooner.id, q.id], [later.id, p.id]]);
      const firstPage = await store.listOpenArchiveRequests(1);
      assert.deepEqual(firstPage.map((r) => r.id), [sooner.id]);
      const secondPage = await store.listOpenArchiveRequests(1, { dueAt: firstPage[0]!.dueAt, createdAt: firstPage[0]!.createdAt, id: firstPage[0]!.id });
      assert.deepEqual(secondPage.map((r) => r.id), [later.id]);
      assert.equal(await store.completeArchiveRequest(sooner.id), true);
      assert.equal(await store.completeArchiveRequest(sooner.id), false);
      assert.deepEqual((await store.listOpenArchiveRequests(10)).map((r) => r.id), [later.id]);
    });

    it('keeps online history and archive evidence unchanged when a batch is rejected', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('archive-partial'));
      const p = await store.createProject(u.id, 'Shop');
      const early = '2025-01-01T10:00:00.000Z';
      const late = '2025-06-01T10:00:00.000Z';
      await store.createModule(p.id, { ...billing, updatedAt: early }, { ...entry('create', '1.0.0'), at: early, by: 'Catalina' }, app(u.id));
      await store.updateModule(
        p.id,
        'billing',
        (m) => ({
          record: { ...m, updatedAt: late },
          entries: [{ ...entry('draft', '1.0.1'), at: late, by: 'Catalina', from: '1.0.0' }],
        }),
        app(u.id),
      );
      const rows = await store.listHistoryBefore(p.id, '2025-07-01T00:00:00.000Z', 10);
      assert.equal(rows.length, 2);
      const onlineBefore = await store.listHistory(p.id, 10);
      const archivedBefore = await store.archivedHistory(p.id);
      await assert.rejects(
        store.archiveHistory(p.id, [rows[0]!, { id: '999999999', at: late }]),
        /archived 2 rows but deleted 1/,
      );
      assert.deepEqual(await store.listHistory(p.id, 10), onlineBefore);
      assert.deepEqual(await store.archivedHistory(p.id), archivedBefore);
      await assert.rejects(store.archiveHistory(p.id, [rows[0]!, rows[0]!]), /archived 2 rows but deleted 1/);
      assert.deepEqual(await store.listHistory(p.id, 10), onlineBefore);
      assert.deepEqual(await store.archivedHistory(p.id), archivedBefore);
    });

    it('remembers which projects were deleted or erased', async () => {
      const store = await make();
      const u = await store.upsertUser(identity('erased-projects'));
      const deleted = await store.createProject(u.id, 'Deleted');
      const erased = await store.createProject(u.id, 'Erased');
      await store.deleteProject(u.id, deleted.id);
      await store.eraseUser(u.id);
      const ids = await store.listErasedProjects();
      assert.ok(ids.includes(deleted.id));
      assert.ok(ids.includes(erased.id));
    });

    it('records an ended session once per token id', async () => {
      const store = await make();
      const me = await store.upsertUser(identity('ended-once'));
      const sid = `sid-${crypto.randomUUID()}`;
      const jti = `jti-${crypto.randomUUID()}`;
      assert.equal(await store.sessionActive(me.id, sid), true);
      assert.equal(await store.endSession(sid, jti, 3600), true);
      assert.equal(await store.sessionActive(me.id, sid), false);
      assert.equal(await store.endSession(sid, jti, 3600), false);
      assert.equal(await store.endSession(sid, `${jti}-2`, 3600), true);
      assert.equal(await store.sessionActive(me.id, `${sid}-other`), true);
    });

    it('drops ended sessions older than the time to keep them', async () => {
      const store = await make();
      const me = await store.upsertUser(identity('ended-old'));
      const sid = `sid-${crypto.randomUUID()}`;
      await store.endSession(sid, `jti-${crypto.randomUUID()}`, 3600);
      await store.endSession(`${sid}-later`, `jti-${crypto.randomUUID()}`, 0);
      assert.equal(await store.sessionActive(me.id, sid), true);
    });

    it('reports a session active only while the person exists and the sid has not ended', async () => {
      const store = await make();
      const me = await store.upsertUser(identity('active-me'));
      const other = await store.upsertUser(identity('active-other'));
      const sid = `sid-${crypto.randomUUID()}`;
      assert.equal(await store.sessionActive(me.id), true);
      assert.equal(await store.sessionActive(me.id, sid), true);
      assert.equal(await store.sessionActive(crypto.randomUUID()), false);
      assert.equal(await store.sessionActive(crypto.randomUUID(), sid), false);

      await store.endSession(sid, `jti-${crypto.randomUUID()}`, 3600);
      assert.equal(await store.sessionActive(me.id, sid), false);
      assert.equal(await store.sessionActive(me.id, `${sid}-other`), true);
      assert.equal(await store.sessionActive(me.id), true);

      await store.eraseUser(me.id);
      assert.equal(await store.sessionActive(me.id), false);
      assert.equal(await store.sessionActive(me.id, `${sid}-other`), false);
      assert.equal(await store.sessionActive(other.id), true);

      const rejoined = await store.upsertUser(identity('active-me'));
      assert.equal(await store.sessionActive(me.id), false);
      assert.equal(await store.sessionActive(rejoined.id), true);
    });

    it('finds a person by issuer and subject, and not after erase', async () => {
      const store = await make();
      const other = await store.upsertUser(identity('first'));
      const me = await store.upsertUser(identity('second'));
      assert.deepEqual(await store.findUser(identity('second').issuer, 'second'), me);
      assert.equal(await store.findUser(identity('second').issuer, 'missing'), null);
      assert.equal(await store.findUser('https://other.example', 'second'), null);
      assert.equal(await store.eraseUser(me.id), true);
      assert.equal(await store.findUser(identity('second').issuer, 'second'), null);
      assert.deepEqual(await store.findUser(identity('first').issuer, 'first'), other);
    });

    it('erases a person with their projects, modules, history, registry and archive requests', async () => {
      const store = await make();
      const me = await store.upsertUser(identity('erase-me'));
      const other = await store.upsertUser(identity('erase-other'));
      const mine = await store.createProject(me.id, 'Shop');
      const theirs = await store.createProject(other.id, 'Other');
      await store.createModule(mine.id, billing, entry('create', '1.0.0'), app(me.id));
      await store.setRegistry(mine.id, {
        format: 1,
        registry: 'shop',
        updatedAt: '2026-03-12T09:30:00Z',
        routes: [],
        holders: [],
      });
      await store.createArchiveRequest(mine.id, {
        requestedBy: me.id,
        fromDay: '2025-01-01',
        toDay: '2025-01-31',
        dueAt: '2026-11-25T10:00:00.000Z',
      });
      await store.createModule(theirs.id, billing, entry('create', '1.0.0'), app(other.id));

      assert.equal(await store.eraseUser(me.id), true);
      assert.deepEqual(await store.listProjects(me.id), []);
      assert.equal(await store.getProject(me.id, mine.id), null);
      assert.deepEqual(await store.listModules(mine.id), []);
      assert.deepEqual(await store.listHistory(mine.id, 10), []);
      assert.equal(await store.getRegistry(mine.id), null);
      assert.deepEqual(await store.listArchiveRequests(mine.id, 50), []);
      assert.deepEqual((await store.listProjects(other.id)).map((p) => p.id), [theirs.id]);
      assert.equal((await store.listModules(theirs.id)).length, 1);
      assert.equal(await store.eraseUser(me.id), false);
    });

    it('records an account data token once per token id', async () => {
      const store = await make();
      const jti = `jti-${crypto.randomUUID()}`;
      assert.equal(await store.useAccountDataToken(jti, 3600), true);
      assert.equal(await store.useAccountDataToken(jti, 3600), false);
      assert.equal(await store.useAccountDataToken(`${jti}-2`, 3600), true);
    });

    it('drops used account data tokens older than the time to keep them', async () => {
      const store = await make();
      const jti = `jti-${crypto.randomUUID()}`;
      await store.useAccountDataToken(jti, 3600);
      await store.useAccountDataToken(`jti-${crypto.randomUUID()}`, 0);
      assert.equal(await store.useAccountDataToken(jti, 3600), true);
    });
  });
}

contract('memory', async () => new MemoryStore());

describe('postgres sessionActive query count', () => {
  it('checks the person and the ended session in one query', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    const fakeSql = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: parts.join('?'), values });
      return [{ '?column?': 1 }];
    }) as unknown as postgres.Sql;
    const store = new PgStore(fakeSql);
    const uid = '11111111-1111-4111-8111-111111111111';
    assert.equal(await store.sessionActive(uid, 'sid-1'), true);
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0]!.values, [uid, 'sid-1']);
    assert.match(queries[0]!.text, /users/);
    assert.match(queries[0]!.text, /ended_sessions/);

    queries.length = 0;
    assert.equal(await store.sessionActive(uid), true);
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0]!.values, [uid]);
  });
});

describe('postgres AI review instructions queries', () => {
  it('reads and writes instructions only for the owner of the project', async () => {
    const queries: { text: string; values: unknown[] }[] = [];
    let rows: Record<string, unknown>[] = [];
    const fakeSql = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: parts.join('?'), values });
      return rows;
    }) as unknown as postgres.Sql;
    const store = new PgStore(fakeSql);
    const uid = '11111111-1111-4111-8111-111111111111';
    const pid = '22222222-2222-4222-8222-222222222222';

    rows = [{ ai_instructions: 'Check money first.' }];
    assert.equal(await store.getAiInstructions(uid, pid), 'Check money first.');
    assert.match(queries[0]!.text, /select ai_instructions from projects\s+where id = \? and owner_id = \? and ai_instructions is not null/);
    assert.deepEqual(queries[0]!.values, [pid, uid]);

    rows = [{ ai_instructions: 'Check money first.' }];
    assert.equal(await store.aiInstructionsForProject(pid), 'Check money first.');
    assert.match(queries[1]!.text, /select ai_instructions from projects where id = \? and ai_instructions is not null/);
    assert.deepEqual(queries[1]!.values, [pid]);

    rows = [{ id: pid }];
    assert.equal(await store.setAiInstructions(uid, pid, 'Look at money first.'), true);
    assert.match(queries[2]!.text, /update projects set ai_instructions = \?, updated_at = now\(\)\s+where id = \? and owner_id = \?\s+returning id/);
    assert.deepEqual(queries[2]!.values, ['Look at money first.', pid, uid]);

    rows = [];
    assert.equal(await store.setAiInstructions(uid, pid, null), false);
    assert.deepEqual(queries[3]!.values, [null, pid, uid]);
  });
});

// Runs when DATABASE_URL points at an empty Postgres. CI starts Postgres 18 for it.
const url = process.env.DATABASE_URL;
if (url) {
  const sql = postgres(url, { onnotice: () => {} });
  // The migration has its own begin and commit, so it runs on a single connection.
  const migrate = async () => {
    const one = postgres(url, { max: 1, onnotice: () => {} });
    for (const m of loadMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)))) {
      await one.unsafe(m.sql).simple();
    }
    await one.end();
  };
  before(async () => {
    await sql.unsafe('drop schema if exists review cascade; drop table if exists issue_reports, ai_credits, ai_credit_days, erased_projects, archived_history, support_tickets, archive_binding, slot_timestamps, account_data_tokens, registries, plan_records, archive_requests, history, modules, projects, users, ended_sessions cascade');
    await migrate();
  });
  after(() => sql.end());
  contract('postgres', async () => new PgStore(sql));

  describe('postgres review memory', () => {
    // CI signs in as a superuser, whom row level security never binds. So this takes the role that owns the
    // tables in production: no superuser, but their owner.
    const owner = 'versimo_memory_test';
    const asOwner = postgres(url, { max: 2, fetch_types: false, onnotice: () => {}, connection: { options: `-c role=${owner}` } });
    before(async () => {
      await sql.unsafe(`do $$ begin create role ${owner}; exception when duplicate_object then null; end $$`);
      await sql.unsafe(`
        grant usage on schema public to ${owner};
        grant all on all tables in schema public to ${owner};
        alter schema review owner to ${owner};
        alter table review.lessons owner to ${owner};
        alter table review.answers owner to ${owner};
        alter table review.settings owner to ${owner};`).simple();
    });
    after(() => asOwner.end());

    memoryContract(async () => new PgStore(asOwner));

    const two = async (name: string) => {
      const store = new PgStore(asOwner);
      const user = await store.upsertUser({ issuer: 'https://accounts.example', subject: name, email: null, name: null });
      return { store, user, mine: await store.createProject(user.id, 'Mine'), theirs: await store.createProject(user.id, 'Theirs') };
    };

    it('shows a transaction no rows but those of the project it named', async () => {
      const { store, user, mine, theirs } = await two('memory-rls');
      for (const p of [mine, theirs]) {
        await store.setGithub(user.id, p.id, SHOP);
        await store.addLesson(user.id, p.id, { kind: 'fact', text: p.name, path: null }, SHOP, REPO, null);
        await store.setMemorySettings(user.id, p.id, { teach: 'admin', teachers: [], auto: [] });
      }
      const seen = await asOwner.begin(async (tx) => {
        await tx`select set_config('review.project', ${mine.id}, true)`;
        const changed = await tx`update review.lessons set body = 'x' where project_id = ${theirs.id} returning id`;
        const settings = await tx`select project_id from review.settings`;
        return { bodies: (await tx`select body from review.lessons`).map((r) => r.body), changed: changed.length, settings: settings.map((r) => r.project_id) };
      });
      assert.deepEqual(seen, { bodies: ['Mine'], changed: 0, settings: [mine.id] });
      // With no project named, also after another transaction on the same connection, there is nothing to see.
      for (let i = 0; i < 4; i++) assert.equal((await asOwner`select 1 from review.lessons`).length, 0);
      await assert.rejects(
        asOwner.begin(async (tx) => {
          await tx`select set_config('review.project', ${mine.id}, true)`;
          await tx`insert into review.lessons (project_id, kind, body, status, repo_id, repo_private) values (${theirs.id}, 'fact', 'planted', 'live', 77, true)`;
        }),
        /row-level security/,
      );
    });

    it('waits for a change of the settings or the link that is on its way, and then follows it', async () => {
      const { store, user, mine } = await two('memory-race');
      const dana: Teacher = { ...DANA };
      const late = (n: number): TaughtLesson => ({ kind: 'fact', text: 'Late', path: null, replaces: null, source: { id: n, url: 'https://github.com/acme/shop/pull/7#discussion_r1', login: 'dana' }, repo: REPO });
      let n = 0;
      for (const change of ['off', 'unlink'] as const) {
        await store.setGithub(user.id, mine.id, SHOP);
        await store.setMemorySettings(user.id, mine.id, { ...PUSH, auto: ['fact'] });
        const waiting = await sql.begin(async (tx) => {
          await tx`select 1 from projects where id = ${mine.id} for update`;
          if (change === 'off') await tx`update review.settings set teach = 'off' where project_id = ${mine.id}`;
          else await tx`update projects set github_repo = 'acme/blog' where id = ${mine.id}`;
          const work = Promise.all([store.claimAnswer(mine.id, ++n, dana), store.teachLesson(mine.id, late(++n), dana)]);
          await new Promise((done) => setTimeout(done, 100));
          return { work };
        });
        assert.deepEqual(await waiting.work, [false, null], change);
      }
      assert.deepEqual(await store.liveLessons(mine.id), []);
    });

    it('deletes replaced and refused lessons after 90 days, for every project', async () => {
      const { store, mine: busy, theirs: quiet } = await two('memory-old');
      for (const [text, days] of [['Kept', 89], ['Gone', 91]] as const) {
        await sql`
          insert into review.lessons (project_id, kind, body, status, repo_id, repo_private, ended_at)
          values (${quiet.id}, 'fact', ${text}, 'replaced', 77, true, now() - make_interval(days => ${days}))`;
      }
      for (const days of [89, 91]) await sql`insert into review.answers values (${quiet.id}, ${days}, now() - make_interval(days => ${days}))`;
      await store.liveLessons(busy.id);
      const left = await sql`select body from review.lessons where project_id = ${quiet.id}`;
      assert.deepEqual(left.map((r) => r.body), ['Kept']);
      const answers = await sql`select source_id::int as id from review.answers where project_id = ${quiet.id}`;
      assert.deepEqual(answers.map((r) => r.id), [89]);
    });
  });

  describe('postgres support tickets', () => {
    const ask = () => {
      const now = new Date().toISOString();
      return { topic: 'question' as const, message: 'Hello', projectId: null, createdAt: now, dueAt: now };
    };

    it('waits for another save of the same person, so two cannot pass a limit', async () => {
      const store = new PgStore(sql);
      const user = await store.upsertUser(identity('support-lock'));
      for (let i = 1; i < SUPPORT_TICKET_LIMITS.open; i++) await store.addSupportTicket(user.id, ask(), SUPPORT_TICKET_LIMITS);
      const waiting = await sql.begin(async (tx) => {
        await tx`select id from users where id = ${user.id} for update`;
        await tx`insert into support_tickets (user_id, topic, message, due_at) values (${user.id}, 'question', 'Tenth', now())`;
        const work = store.addSupportTicket(user.id, ask(), SUPPORT_TICKET_LIMITS);
        await new Promise((done) => setTimeout(done, 100));
        return { work };
      });
      assert.equal(await waiting.work, 'open_limit');
    });

    it('closes an answered ticket and keeps the answer, and checks the state at the database too', async () => {
      const store = new PgStore(sql);
      const user = await store.upsertUser(identity('support-answered'));
      const ticket = await store.addSupportTicket(user.id, ask(), SUPPORT_TICKET_LIMITS);
      assert.ok(typeof ticket === 'object');
      for (const bad of [
        sql`update support_tickets set state = 'closed' where id = ${ticket.id}`,
        sql`update support_tickets set closed_at = now() where id = ${ticket.id}`,
        sql`update support_tickets set state = 'answered' where id = ${ticket.id}`,
        sql`update support_tickets set answered_at = now() where id = ${ticket.id}`,
        sql`update support_tickets set topic = 'other' where id = ${ticket.id}`,
        sql`update support_tickets set message = '' where id = ${ticket.id}`,
        sql`update support_tickets set answer = ${'x'.repeat(4001)} where id = ${ticket.id}`,
      ]) await assert.rejects(Promise.resolve(bad), /check constraint/);
      await sql`update support_tickets set state = 'answered', answer = 'Press rollback.', answered_at = now() where id = ${ticket.id}`;
      const closed = await store.closeSupportTicket(user.id, ticket.id);
      assert.equal(closed?.state, 'closed');
      assert.equal(closed?.answer, 'Press rollback.');
      assert.ok(closed?.answeredAt);
    });
  });

  describe('postgres support inbox', () => {
    it('keeps who answered, forgets an erased one, and can run the migration again', async () => {
      const store = new PgStore(sql);
      const user = await store.upsertUser(identity('support-by'));
      const staff = await store.upsertUser(identity('support-by-staff'));
      const now = new Date().toISOString();
      const ticket = await store.addSupportTicket(user.id, { topic: 'payment', message: 'Help', projectId: null, createdAt: now, dueAt: now }, SUPPORT_TICKET_LIMITS);
      assert.ok(typeof ticket === 'object');
      await migrate();
      await store.answerSupportTicket(ticket.id, 'Done.', staff.id);
      const by = async () => (await sql`select answered_by from support_tickets where id = ${ticket.id}`)[0]!.answered_by;
      assert.equal(await by(), staff.id);
      await store.eraseUser(staff.id);
      assert.equal(await by(), null);
      await store.eraseUser(user.id);
    });
  });

  describe('postgres issue reports', () => {
    const limits = { perSender: 1, senderSeconds: 600, perDay: 1000, keepDays: 180, keepSenderSeconds: 86_400, forwardPerSender: 3 };
    const report = (sender: string) => ({ app: 'versimo', client: null, page: '/', message: 'Broken', sender });

    it('answers busy at once while another save holds the lock, and still refuses a full sender', async () => {
      const store = new PgStore(sql);
      assert.equal(await store.addIssueReport(report('full'), limits), 'saved');
      const holder = postgres(url, { max: 1, onnotice: () => {} });
      try {
        await holder.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(760402686)`;
          assert.equal(await store.addIssueReport(report('other'), limits), 'busy');
          assert.equal(await store.addIssueReport(report('full'), limits), 'sender_limit');
        });
      } finally {
        await holder.end();
      }
      assert.equal(await store.addIssueReport(report('other'), limits), 'saved');
    });

    it('deletes reports older than the kept days when the next one is saved', async () => {
      const store = new PgStore(sql);
      const old = new Date(Date.now() - 181 * 86_400_000).toISOString();
      await sql`insert into issue_reports (app, page, message, created_at) values ('versimo', '/', 'Old', ${old})`;
      assert.equal(await store.addIssueReport(report('new'), limits), 'saved');
      const [row] = await sql`select count(*)::int as n from issue_reports where message = 'Old'`;
      assert.equal(row!.n, 0);
    });
  });

  describe('postgres schema', () => {
    it('rejects a bad slug and a rollout over 100 at the database too', async () => {
      const store = new PgStore(sql);
      const u = await store.upsertUser(identity('schema'));
      const p = await store.createProject(u.id, 'Shop');
      await assert.rejects(store.createModule(p.id, { ...billing, module: 'Bad Slug' }, entry('create', '1.0.0'), app(u.id)));
      await assert.rejects(store.createModule(p.id, { ...billing, rollout: 101 }, entry('create', '1.0.0'), app(u.id)));
    });

    it('pages open archive requests at microsecond precision across equal due dates', async () => {
      const store = new PgStore(sql);
      const u = await store.upsertUser(identity('page-micro'));
      const p = await store.createProject(u.id, 'Shop');
      const inserted = await sql<{ id: string }[]>`
        insert into archive_requests (project_id, requested_by, from_day, to_day, created_at, due_at)
        values
          (${p.id}, ${u.id}, '2024-01-01', '2024-01-02', '2026-01-01T00:00:00.123456Z', '2026-12-19T00:00:00.000000Z'),
          (${p.id}, ${u.id}, '2024-01-01', '2024-01-02', '2026-01-01T00:00:00.123789Z', '2026-12-19T00:00:00.000000Z'),
          (${p.id}, ${u.id}, '2024-01-01', '2024-01-02', '2026-01-01T00:00:00.124000Z', '2026-12-19T00:00:00.000000Z')
        returning id::text as id`;
      const own = new Set(inserted.map((row) => row.id));
      const seen: string[] = [];
      let after = undefined;
      for (;;) {
        const page = await store.listOpenArchiveRequests(1, after);
        if (page.length === 0) break;
        assert.equal(page[0]!.status, 'open');
        if (own.has(page[0]!.id)) seen.push(page[0]!.id);
        after = { dueAt: page[0]!.dueAt, createdAt: page[0]!.createdAt, id: page[0]!.id };
      }
      assert.equal(seen.length, 3);
      assert.deepEqual([...seen].sort(), [...own].sort());
    });

    it('dates slots for history written by code that knows nothing of slot_timestamps', async () => {
      const store = new PgStore(sql);
      const u = await store.upsertUser(identity('old-code'));
      const p = await store.createProject(u.id, 'Shop');
      await sql`
        insert into history (project_id, module, at, action, from_version, to_version, by_user, by_name, actor_kind)
        values (${p.id}, 'billing', '2025-01-01T10:00:00Z', 'promote', '1.0.0', '1.1.0', ${u.id}, 'Old', 'app')`;
      assert.equal(await store.servedSince(p.id, 'billing', '1.1.0'), '2025-01-01T10:00:00.000Z');
      const rows = await sql<{ kind: string; version: string }[]>`
        select kind, version from slot_timestamps where project_id = ${p.id} order by kind`;
      assert.deepEqual(rows.map((r) => [r.kind, r.version]), [['first', ''], ['promoted', '1.0.0'], ['served', '1.1.0']]);
    });

    it('lets only one device hold the archive lock', async () => {
      const otherSql = postgres(url, { onnotice: () => {} });
      const first = new PgStore(sql);
      const second = new PgStore(otherSql);
      const outer = await first.withArchiveLock(async () => second.withArchiveLock(async () => 'second ran'));
      assert.deepEqual(outer, { ran: true, value: { ran: false } });
      assert.deepEqual(await second.withArchiveLock(async () => 'free again'), { ran: true, value: 'free again' });
      await otherSql.end();
    });

    it('applies the migration twice without error', async () => {
      await migrate();
    });
  });
} else {
  it.skip('postgres store (set DATABASE_URL to run)');
}
