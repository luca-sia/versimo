import type postgres from 'postgres';

import type {
  Actor,
  AiCreditMonth,
  AiStored,
  ArchiveRequest,
  ArchiveRequestCursor,
  ArchivedHistoryEntry,
  ArchivedHistoryRef,
  AuditDetail,
  AuditEntry,
  GithubLink,
  LinkedRepo,
  HistoryEntry,
  Identity,
  KeyKind,
  KeyOwner,
  NewArchiveRequest,
  OpenArchiveRequest,
  PosthogStored,
  Project,
  StaleSlot,
  Store,
  StoredModule,
  User,
} from './store.js';
import type { ClaimedIssueReport, IssueForwardRules } from './issue-forward.js';
import { DEFAULT_MEMORY_SETTINGS, LESSON_KEEP_DAYS, letsTeach, linkedTo, MAX_HELD_LESSONS, MAX_LIVE_LESSONS, type Lesson, type LessonAnswer, type LessonRepo, type LessonWords, type MemorySettings, type TaughtLesson, type Teacher, repoAfterEdit } from './lessons.js';
import type { IssueReport, IssueReportLimits, IssueReportResult } from './issue-reports.js';
import {
  NEEDS_PERSON,
  type InboxTicket,
  type NewSupportTicket,
  type SupportNotice,
  type SupportNoticeRules,
  type SupportTicket,
  type SupportTicketLimits,
  type SupportTicketResult,
} from './support-tickets.js';
import type { RegistryRecord } from '../../src/index.js';

const KEY_COLUMN: Record<KeyKind, string> = { read: 'read_key_hash', deploy: 'deploy_key_hash' };

type Sql = postgres.Sql;

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

const toProject = (r: postgres.Row): Project => ({
  id: r.id,
  name: r.name,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toModule = (r: postgres.Row): StoredModule => ({
  module: r.module,
  last: r.last,
  current: r.current,
  next: r.next,
  rollout: r.rollout,
  healthy: r.healthy,
  updatedAt: iso(r.updated_at),
  neverStale: r.never_stale === true,
  neverStaleReason: r.never_stale_reason ?? null,
});

const toLesson = (r: postgres.Row): Lesson => ({
  id: r.id,
  kind: r.kind,
  text: r.body,
  path: r.path,
  status: r.status,
  replaces: r.replaces,
  source: r.source_url === null ? null : { url: r.source_url, login: r.taught_by },
  repo: { id: Number(r.repo_id), private: r.repo_private },
  approvedBy: r.approved_by,
  createdAt: iso(r.created_at),
  endedAt: r.ended_at === null ? null : iso(r.ended_at),
});

const toEntry = (r: postgres.Row): HistoryEntry => ({
  module: r.module,
  at: iso(r.at),
  action: r.action,
  from: r.from_version,
  to: r.to_version,
  by: r.by_name,
  ...(r.detail ? { detail: r.detail as AuditDetail } : {}),
  byUser: r.by_user,
  actor: r.actor_kind,
  client: r.actor_client,
});

const toArchiveRequest = (r: postgres.Row): ArchiveRequest => ({
  id: r.id,
  requestedBy: r.requested_by,
  fromDay: r.from_day,
  toDay: r.to_day,
  createdAt: iso(r.created_at),
  dueAt: iso(r.due_at),
  status: r.status,
});

const toArchivedEntry = (r: postgres.Row): ArchivedHistoryEntry => ({
  id: String(r.id),
  module: r.module,
  at: iso(r.at),
  action: r.action,
  from: r.from_version,
  to: r.to_version,
  byUser: r.by_user,
  actor: r.actor_kind,
  client: r.actor_client,
  ...(r.detail ? { detail: r.detail as AuditDetail } : {}),
});

const toTicket = (r: postgres.Row): SupportTicket => ({
  id: r.id,
  topic: r.topic,
  message: r.message,
  projectId: r.project_id,
  state: r.state,
  answer: r.answer,
  createdAt: iso(r.created_at),
  dueAt: iso(r.due_at),
  answeredAt: r.answered_at === null ? null : iso(r.answered_at),
  closedAt: r.closed_at === null ? null : iso(r.closed_at),
});

const toInboxTicket = (r: postgres.Row): InboxTicket => ({
  ...toTicket(r),
  from: { name: r.from_name, email: r.from_email },
  projectName: r.project_name,
});

const ARCHIVE_LOCK_KEY = 760_402_685;
const ISSUE_REPORT_LOCK = 760_402_686;
const ISSUE_FORWARD_LOCK = 760_402_687;

async function countLessons(tx: postgres.TransactionSql, projectId: string, status: Lesson['status']): Promise<number> {
  const [row] = await tx`select count(*)::int as n from review.lessons where project_id = ${projectId} and status = ${status}`;
  return row!.n;
}

async function settingsIn(tx: postgres.TransactionSql, projectId: string): Promise<MemorySettings> {
  const [row] = await tx`select teach, teachers, auto_kinds from review.settings where project_id = ${projectId}`;
  return row ? { teach: row.teach, teachers: row.teachers, auto: row.auto_kinds } : structuredClone(DEFAULT_MEMORY_SETTINGS);
}

/** Ends a live lesson that another one takes the place of. False when it is not live. */
async function replaceLesson(tx: postgres.TransactionSql, projectId: string, id: string, by: string): Promise<boolean> {
  const rows = await tx`
    update review.lessons set status = 'replaced', ended_at = now()
    where project_id = ${projectId} and id = ${id} and status = 'live' returning id`;
  // Held lessons that were to replace the old one now replace the new one, so a later yes leaves one in force.
  if (rows.length > 0) await tx`update review.lessons set replaces = ${by} where project_id = ${projectId} and replaces = ${id} and status = 'held' and id <> ${by}`;
  return rows.length > 0;
}

/** The Store on Postgres 18, through Hyperdrive in the Worker or a plain URL in tests. */
export class PgStore implements Store {
  constructor(private sql: Sql) {}

  async upsertUser(identity: Identity): Promise<User> {
    const [row] = await this.sql`
      insert into users (issuer, subject, email, name)
      values (${identity.issuer}, ${identity.subject}, ${identity.email}, ${identity.name})
      on conflict (issuer, subject)
      do update set email = excluded.email, name = excluded.name, seen_at = now()
      returning id, email, name`;
    return { id: row!.id, email: row!.email, name: row!.name };
  }

  async listProjects(ownerId: string): Promise<Project[]> {
    const rows = await this.sql`
      select id, name, created_at, updated_at from projects
      where owner_id = ${ownerId} order by created_at, id`;
    return rows.map(toProject);
  }

  async createProject(ownerId: string, name: string): Promise<Project>;
  async createProject(ownerId: string, name: string, limit: number): Promise<Project | null>;
  async createProject(ownerId: string, name: string, limit?: number): Promise<Project | null> {
    if (limit === undefined) {
      const [row] = await this.sql`
        insert into projects (owner_id, name) values (${ownerId}, ${name})
        returning id, name, created_at, updated_at`;
      return toProject(row!);
    }
    return this.sql.begin(async (tx): Promise<Project | null> => {
      // Lock the owner's row so parallel creates line up and count accurately.
      await tx`select id from users where id = ${ownerId} for update`;
      const [count] = await tx`select count(*)::int as n from projects where owner_id = ${ownerId}`;
      if (count!.n >= limit) return null;
      const [row] = await tx`
        insert into projects (owner_id, name) values (${ownerId}, ${name})
        returning id, name, created_at, updated_at`;
      return toProject(row!);
    });
  }

  async listProjectIds(): Promise<string[]> {
    const rows = await this.sql`select id from projects order by created_at, id`;
    return rows.map((r) => String(r.id));
  }

  async getProject(ownerId: string, projectId: string): Promise<Project | null> {
    const [row] = await this.sql`
      select id, name, created_at, updated_at from projects
      where id = ${projectId} and owner_id = ${ownerId}`;
    return row ? toProject(row) : null;
  }

  async renameProject(ownerId: string, projectId: string, name: string): Promise<Project | null> {
    const [row] = await this.sql`
      update projects set name = ${name}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id, name, created_at, updated_at`;
    return row ? toProject(row) : null;
  }

  async deleteProject(ownerId: string, projectId: string): Promise<boolean> {
    const rows = await this.sql`
      delete from projects where id = ${projectId} and owner_id = ${ownerId} returning id`;
    return rows.length > 0;
  }

  async getGithub(ownerId: string, projectId: string): Promise<GithubLink | null> {
    const [row] = await this.sql`
      select github_installation_id, github_repo from projects
      where id = ${projectId} and owner_id = ${ownerId} and github_installation_id is not null`;
    return row ? { installationId: Number(row.github_installation_id), repo: row.github_repo } : null;
  }

  async setGithub(ownerId: string, projectId: string, link: GithubLink | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set github_installation_id = ${link?.installationId ?? null},
        github_repo = ${link?.repo ?? null}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id`;
    return rows.length > 0;
  }

  async getPosthog(ownerId: string, projectId: string): Promise<PosthogStored | null> {
    const [row] = await this.sql`
      select posthog_region, posthog_project_id, posthog_key from projects
      where id = ${projectId} and owner_id = ${ownerId} and posthog_key is not null`;
    return row
      ? { region: row.posthog_region, projectId: Number(row.posthog_project_id), sealedKey: row.posthog_key }
      : null;
  }

  async setPosthog(ownerId: string, projectId: string, link: PosthogStored | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set posthog_region = ${link?.region ?? null},
        posthog_project_id = ${link?.projectId ?? null}, posthog_key = ${link?.sealedKey ?? null}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id`;
    return rows.length > 0;
  }

  async getAi(ownerId: string, projectId: string): Promise<AiStored | null> {
    const [row] = await this.sql`
      select ai_quality, ai_key from projects
      where id = ${projectId} and owner_id = ${ownerId} and ai_quality is not null`;
    return row ? { quality: row.ai_quality, sealedKey: row.ai_key } : null;
  }

  async setAi(ownerId: string, projectId: string, link: AiStored | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set ai_quality = ${link?.quality ?? null}, ai_key = ${link?.sealedKey ?? null}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id`;
    return rows.length > 0;
  }

  async aiForProject(projectId: string): Promise<(AiStored & { ownerId: string }) | null> {
    const [row] = await this.sql`
      select owner_id, ai_quality, ai_key from projects where id = ${projectId} and ai_quality is not null`;
    return row ? { ownerId: row.owner_id, quality: row.ai_quality, sealedKey: row.ai_key } : null;
  }

  async takeAiCredit(ownerId: string, month: string, perPerson: number, day: string, units: number, dayCap: number): Promise<boolean> {
    if (perPerson < 1 || units > dayCap) return false;
    const none = new Error('no credit left');
    try {
      await this.sql.begin(async (tx) => {
        // The row lock on the day makes calls queue here, so neither limit can be passed.
        const total = await tx`
          insert into ai_credit_days as t (day, units) values (${day}, ${units})
          on conflict (day) do update set units = t.units + ${units} where t.units + ${units} <= ${dayCap}
          returning units`;
        if (total.length === 0) throw none;
        const own = await tx`
          insert into ai_credits as c (owner_id, month, used) values (${ownerId}, ${month}, 1)
          on conflict (owner_id, month) do update set used = c.used + 1 where c.used < ${perPerson}
          returning used`;
        if (own.length === 0) throw none;
      });
      return true;
    } catch (error) {
      if (error === none) return false;
      throw error;
    }
  }

  async returnAiCredit(ownerId: string, month: string): Promise<void> {
    await this.sql`update ai_credits set used = used - 1 where owner_id = ${ownerId} and month = ${month} and used > 0`;
  }

  async settleAiUnits(day: string, change: number): Promise<void> {
    await this.sql`update ai_credit_days set units = greatest(units + ${change}, 0) where day = ${day}`;
  }

  async listAiCredits(ownerId: string): Promise<AiCreditMonth[]> {
    const rows = await this.sql`
      select to_char(month, 'YYYY-MM-DD') as month, used from ai_credits where owner_id = ${ownerId} order by month`;
    return rows.map((r) => ({ month: r.month as string, used: r.used as number }));
  }

  async projectsForRepo(installationId: number, repo: string): Promise<string[]> {
    const rows = await this.sql`
      select id from projects
      where github_installation_id = ${installationId} and lower(github_repo) = lower(${repo})
      order by created_at, id`;
    return rows.map((r) => r.id as string);
  }

  async clearInstallation(installationId: number): Promise<number> {
    const rows = await this.sql`
      update projects set github_installation_id = null, github_repo = null, updated_at = now()
      where github_installation_id = ${installationId}
      returning id`;
    return rows.length;
  }

  async getSlack(ownerId: string, projectId: string): Promise<string | null> {
    const [row] = await this.sql`
      select slack_webhook from projects
      where id = ${projectId} and owner_id = ${ownerId} and slack_webhook is not null`;
    return row ? row.slack_webhook : null;
  }

  async setSlack(ownerId: string, projectId: string, sealedUrl: string | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set slack_webhook = ${sealedUrl}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id`;
    return rows.length > 0;
  }

  async getAiInstructions(ownerId: string, projectId: string): Promise<string | null> {
    const [row] = await this.sql`
      select ai_instructions from projects
      where id = ${projectId} and owner_id = ${ownerId} and ai_instructions is not null`;
    return row ? row.ai_instructions : null;
  }

  async setAiInstructions(ownerId: string, projectId: string, text: string | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set ai_instructions = ${text}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId}
      returning id`;
    return rows.length > 0;
  }

  async aiInstructionsForProject(projectId: string): Promise<string | null> {
    const [row] = await this.sql`select ai_instructions from projects where id = ${projectId} and ai_instructions is not null`;
    return row ? row.ai_instructions : null;
  }

  async listLessons(ownerId: string, projectId: string): Promise<Lesson[]> {
    await this.dropOldLessons();
    const rows = await this.inMemory(projectId, ownerId, (tx) => tx`
      select * from review.lessons where project_id = ${projectId} order by created_at desc, id`);
    return (rows ?? []).map(toLesson);
  }

  async liveLessons(projectId: string): Promise<Lesson[]> {
    await this.dropOldLessons();
    const rows = await this.inMemory(projectId, null, (tx) => tx`
      select * from review.lessons where project_id = ${projectId} and status = 'live' order by created_at desc, id`);
    return (rows ?? []).map(toLesson);
  }

  /** For every project, so a quiet one does not keep its history longer than it says. */
  async dropOldLessons(): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`select set_config('review.clean_up', 'on', true)`;
      await tx`delete from review.lessons where ended_at <= now() - make_interval(days => ${LESSON_KEEP_DAYS})`;
      await tx`delete from review.answers where read_at <= now() - make_interval(days => ${LESSON_KEEP_DAYS})`;
    });
  }

  /**
   * Runs `work` with the project locked, so two changes at once cannot pass a limit, and named, because the
   * tables show no rows of a project that the transaction has not named. `work` also gets the repository that is
   * linked, which cannot change while it runs. Null when the project does not exist
   * or, with an owner given, belongs to someone else.
   */
  private inMemory<T>(projectId: string, ownerId: string | null, work: (tx: postgres.TransactionSql, link: GithubLink | null) => Promise<T>): Promise<T | null> {
    return this.sql.begin(async (tx): Promise<T | null> => {
      const [project] = await tx`
        select github_installation_id, github_repo from projects where id = ${projectId} and (${ownerId}::uuid is null or owner_id = ${ownerId}) for update`;
      if (!project) return null;
      await tx`select set_config('review.project', ${projectId}, true)`;
      return work(tx, project.github_installation_id === null ? null : { installationId: Number(project.github_installation_id), repo: project.github_repo });
    }) as Promise<T | null>;
  }

  async addLesson(ownerId: string, projectId: string, words: LessonWords, link: LinkedRepo, repo: LessonRepo, by: string | null): Promise<Lesson | 'full' | 'moved' | null> {
    return this.inMemory(projectId, ownerId, async (tx, linked) => {
      if (!linkedTo(linked, link)) return 'moved' as const;
      if ((await countLessons(tx, projectId, 'live')) >= MAX_LIVE_LESSONS) return 'full' as const;
      const [row] = await tx`
        insert into review.lessons (project_id, kind, body, path, status, repo_id, repo_private, approved_by)
        values (${projectId}, ${words.kind}, ${words.text}, ${words.path}, 'live', ${repo.id}, ${repo.private}, ${by}) returning *`;
      return toLesson(row!);
    });
  }

  async claimAnswer(projectId: string, sourceId: number, teacher: Teacher): Promise<boolean> {
    const claimed = await this.inMemory(projectId, null, async (tx, linked) => {
      const settings = await settingsIn(tx, projectId);
      if (!linkedTo(linked, teacher) || !letsTeach(settings, teacher)) return false;
      if (settings.auto.length === 0 && (await countLessons(tx, projectId, 'held')) >= MAX_HELD_LESSONS) return false;
      const rows = await tx`
        insert into review.answers (project_id, source_id) values (${projectId}, ${sourceId}) on conflict do nothing returning source_id`;
      return rows.length > 0;
    });
    return claimed ?? false;
  }

  async teachLesson(projectId: string, taught: TaughtLesson, teacher: Teacher): Promise<Lesson | 'seen' | 'full' | null> {
    return this.inMemory(projectId, null, async (tx, linked) => {
      const settings = await settingsIn(tx, projectId);
      if (!linkedTo(linked, teacher) || !letsTeach(settings, teacher)) return null;
      const { source } = taught;
      const [seen] = await tx`select 1 from review.lessons where project_id = ${projectId} and source_id = ${source.id}`;
      if (seen) return 'seen' as const;
      const [old] = taught.replaces
        ? // It may have been replaced while the model was reading, so this follows it to the one in force now.
          await tx`
            with recursive heirs as (
              select id, status from review.lessons where project_id = ${projectId} and id = ${taught.replaces}
              union
              select l.id, l.status from review.lessons l join heirs h on l.replaces = h.id
              where l.project_id = ${projectId} and l.status in ('live', 'replaced')
            )
            select id from heirs where status = 'live' limit 1`
        : [];
      const room = (await countLessons(tx, projectId, 'live')) - (old ? 1 : 0) < MAX_LIVE_LESSONS;
      // The model never read words that came later, so those are replaced only on the owner's yes.
      const auto = room && settings.auto.includes(taught.kind) && (old?.id ?? null) === taught.replaces;
      if (!auto && (await countLessons(tx, projectId, 'held')) >= MAX_HELD_LESSONS) return 'full' as const;
      const [row] = await tx`
        insert into review.lessons
          (project_id, kind, body, path, status, replaces, source_id, source_url, taught_by, repo_id, repo_private, approved_by)
        values (${projectId}, ${taught.kind}, ${taught.text}, ${taught.path}, ${auto ? 'live' : 'held'}, ${old?.id ?? null},
          ${source.id}, ${source.url}, ${source.login}, ${taught.repo.id}, ${taught.repo.private}, ${auto ? 'auto' : null})
        returning *`;
      if (auto && old) await replaceLesson(tx, projectId, old.id, row!.id);
      return toLesson(row!);
    });
  }

  async answerLesson(ownerId: string, projectId: string, id: string, answer: LessonAnswer, repo: LessonRepo | null, by: string | null): Promise<Lesson | 'full' | null> {
    return this.inMemory(projectId, ownerId, async (tx) => {
      const [held] = await tx`select * from review.lessons where project_id = ${projectId} and id = ${id} and status = 'held'`;
      if (!held) return null;
      if (answer.answer === 'no') {
        const [row] = await tx`
          update review.lessons set status = 'refused', ended_at = now() where project_id = ${projectId} and id = ${id} returning *`;
        return toLesson(row!);
      }
      if (held.replaces) await replaceLesson(tx, projectId, held.replaces, id);
      // Counted after the old one made room. Nothing was changed when there was no old one to replace.
      if ((await countLessons(tx, projectId, 'live')) >= MAX_LIVE_LESSONS) return 'full' as const;
      const about = answer.answer === 'amend' ? repoAfterEdit(toLesson(held).repo, repo) : toLesson(held).repo;
      const words: LessonWords = answer.answer === 'amend' ? answer.words : { kind: held.kind, text: held.body, path: held.path };
      if (answer.answer === 'auto') {
        await tx`
          insert into review.settings as s (project_id, auto_kinds) values (${projectId}, ${tx.json([words.kind])})
          on conflict (project_id) do update set auto_kinds = s.auto_kinds || excluded.auto_kinds where not s.auto_kinds ? ${words.kind}`;
      }
      const [row] = await tx`
        update review.lessons set status = 'live', approved_by = ${by}, kind = ${words.kind}, body = ${words.text}, path = ${words.path},
          repo_id = ${about.id}, repo_private = ${about.private}
        where project_id = ${projectId} and id = ${id} returning *`;
      return toLesson(row!);
    });
  }

  async editLesson(ownerId: string, projectId: string, id: string, words: LessonWords, repo: LessonRepo | null, by: string | null): Promise<Lesson | null> {
    return this.inMemory(projectId, ownerId, async (tx) => {
      const [old] = await tx`select * from review.lessons where project_id = ${projectId} and id = ${id} and status = 'live'`;
      if (!old) return null;
      const about = repoAfterEdit(toLesson(old).repo, repo);
      // source_id stays on the old row, so the comment still counts as seen while that row is kept.
      const [row] = await tx`
        insert into review.lessons (project_id, layer, stack, kind, body, path, status, replaces, source_url, taught_by, repo_id, repo_private, approved_by)
        select project_id, layer, stack, ${words.kind}, ${words.text}, ${words.path}, 'live', id, source_url, taught_by,
          ${about.id}::bigint, ${about.private}::boolean, ${by}
        from review.lessons where project_id = ${projectId} and id = ${id}
        returning *`;
      await replaceLesson(tx, projectId, id, row!.id);
      return toLesson(row!);
    });
  }

  async deleteLesson(ownerId: string, projectId: string, id: string): Promise<boolean> {
    const rows = await this.inMemory(projectId, ownerId, async (tx) => {
      // The history closes up around it, so an older lesson still leads to the one in force.
      await tx`
        update review.lessons l set replaces = gone.replaces from review.lessons gone
        where gone.project_id = ${projectId} and gone.id = ${id} and l.project_id = ${projectId} and l.replaces = gone.id and l.status <> 'held'`;
      return tx`delete from review.lessons where project_id = ${projectId} and id = ${id} returning id`;
    });
    return (rows?.length ?? 0) > 0;
  }

  async memorySettings(projectId: string): Promise<MemorySettings> {
    return (await this.inMemory(projectId, null, (tx) => settingsIn(tx, projectId))) ?? structuredClone(DEFAULT_MEMORY_SETTINGS);
  }

  async setMemorySettings(ownerId: string, projectId: string, { teach, teachers, auto }: MemorySettings): Promise<boolean> {
    const rows = await this.inMemory(projectId, ownerId, (tx) => tx`
      insert into review.settings (project_id, teach, teachers, auto_kinds)
      values (${projectId}, ${teach}, ${tx.json(teachers)}, ${tx.json(auto)})
      on conflict (project_id) do update
        set teach = excluded.teach, teachers = excluded.teachers, auto_kinds = excluded.auto_kinds
      returning project_id`);
    return (rows?.length ?? 0) > 0;
  }

  async hasKey(ownerId: string, projectId: string, kind: KeyKind): Promise<boolean | null> {
    const [row] = await this.sql`
      select ${this.sql(KEY_COLUMN[kind])} is not null as has_key from projects
      where id = ${projectId} and owner_id = ${ownerId}`;
    return row ? Boolean(row.has_key) : null;
  }

  async setKey(ownerId: string, projectId: string, kind: KeyKind, hash: string | null): Promise<boolean> {
    const rows = await this.sql`
      update projects set ${this.sql(KEY_COLUMN[kind])} = ${hash}, updated_at = now()
      where id = ${projectId} and owner_id = ${ownerId} returning id`;
    return rows.length === 1;
  }

  async projectForKey(kind: KeyKind, hash: string): Promise<KeyOwner | null> {
    const [row] = await this.sql`
      select id, owner_id from projects where ${this.sql(KEY_COLUMN[kind])} = ${hash}`;
    return row ? { projectId: String(row.id), ownerId: String(row.owner_id) } : null;
  }

  async listModules(projectId: string): Promise<StoredModule[]> {
    const rows = await this.sql`
      select module, last, current, next, rollout, healthy, updated_at, never_stale, never_stale_reason from modules
      where project_id = ${projectId} order by module`;
    return rows.map(toModule);
  }

  async createModule(projectId: string, m: StoredModule, entry: AuditEntry, actor: Actor): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const rows = await tx`
        insert into modules (project_id, module, last, current, next, rollout, healthy, updated_at, never_stale, never_stale_reason)
        values (${projectId}, ${m.module}, ${m.last}, ${m.current}, ${m.next}, ${m.rollout}, ${m.healthy}, ${m.updatedAt}, ${m.neverStale}, ${m.neverStaleReason})
        on conflict do nothing
        returning module`;
      if (rows.length === 0) return false;
      await insertEntries(tx, projectId, [entry], actor);
      await touch(tx, projectId);
      return true;
    }) as Promise<boolean>;
  }

  async updateModule(
    projectId: string,
    module: string,
    change: (record: StoredModule) => { record: StoredModule; entries: AuditEntry[] },
    actor: Actor,
  ): Promise<StoredModule | null> {
    return this.sql.begin(async (tx) => {
      const [row] = await tx`
        select module, last, current, next, rollout, healthy, updated_at, never_stale, never_stale_reason from modules
        where project_id = ${projectId} and module = ${module}
        for update`;
      if (!row) return null;
      const { record: m, entries } = change(toModule(row));
      await tx`
        update modules set last = ${m.last}, current = ${m.current}, next = ${m.next},
          rollout = ${m.rollout}, healthy = ${m.healthy}, updated_at = ${m.updatedAt},
          never_stale = ${m.neverStale}, never_stale_reason = ${m.neverStaleReason}
        where project_id = ${projectId} and module = ${module}`;
      await insertEntries(tx, projectId, entries, actor);
      await touch(tx, projectId);
      return m;
    }) as Promise<StoredModule | null>;
  }

  async getRegistry(projectId: string): Promise<RegistryRecord | null> {
    const [row] = await this.sql`select record from registries where project_id = ${projectId}`;
    return row ? (row.record as RegistryRecord) : null;
  }

  async setRegistry(
    projectId: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      // Lock the project row first: a first save has no registry row to lock yet, and overlapping saves must line up.
      await tx`select id from projects where id = ${projectId} for update`;
      let entry = history?.entry;
      if (history?.detail && entry) {
        const [row] = await tx`select record from registries where project_id = ${projectId}`;
        entry = { ...entry, detail: history.detail(row ? (row.record as RegistryRecord) : null) };
      }
      await tx`
        insert into registries (project_id, record, updated_at)
        values (${projectId}, ${tx.json(record as unknown as postgres.JSONValue)}, now())
        on conflict (project_id) do update set record = excluded.record, updated_at = now()`;
      if (history && entry) await insertEntries(tx, projectId, [entry], history.actor);
      await touch(tx, projectId);
    });
  }

  async getPlanRecord(projectId: string, plan: string): Promise<RegistryRecord | null> {
    const [row] = await this.sql`select record from plan_records where project_id = ${projectId} and plan = ${plan}`;
    return row ? (row.record as RegistryRecord) : null;
  }

  async listPlanRecords(projectId: string): Promise<string[]> {
    const rows = await this.sql`select plan from plan_records where project_id = ${projectId} order by plan`;
    return rows.map((r) => String(r.plan));
  }

  async setPlanRecord(
    projectId: string,
    plan: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      // Lock the project row first: a first save has no row to lock yet, and overlapping saves must line up.
      await tx`select id from projects where id = ${projectId} for update`;
      let entry = history?.entry;
      if (history?.detail && entry) {
        const [row] = await tx`select record from plan_records where project_id = ${projectId} and plan = ${plan}`;
        entry = { ...entry, detail: history.detail(row ? (row.record as RegistryRecord) : null) };
      }
      await tx`
        insert into plan_records (project_id, plan, record, updated_at)
        values (${projectId}, ${plan}, ${tx.json(record as unknown as postgres.JSONValue)}, now())
        on conflict (project_id, plan) do update set record = excluded.record, updated_at = now()`;
      if (history && entry) await insertEntries(tx, projectId, [entry], history.actor);
      await touch(tx, projectId);
    });
  }

  async listHistory(projectId: string, limit: number): Promise<HistoryEntry[]> {
    const rows = await this.sql`
      select module, at, action, from_version, to_version, by_user, by_name, actor_kind, actor_client, detail from history
      where project_id = ${projectId} order by id desc limit ${limit}`;
    return rows.map(toEntry);
  }

  async lastRollback(projectId: string, module: string): Promise<HistoryEntry | null> {
    const [row] = await this.sql`
      select module, at, action, from_version, to_version, by_user, by_name, actor_kind, actor_client, detail from history
      where project_id = ${projectId} and module = ${module} and action = 'rollback' order by id desc limit 1`;
    return row ? toEntry(row) : null;
  }

  async listHistoryBefore(projectId: string, before: string, limit: number): Promise<ArchivedHistoryEntry[]> {
    const rows = await this.sql`
      select id::text as id, module, at, action, from_version, to_version, by_user, actor_kind, actor_client, detail from history
      where project_id = ${projectId} and at < ${before}::timestamptz
      order by at, id limit ${limit}`;
    return rows.map(toArchivedEntry);
  }

  async listHistoryInDays(projectId: string, fromDay: string, toDay: string): Promise<ArchivedHistoryEntry[]> {
    const next = new Date(Date.parse(`${toDay}T00:00:00.000Z`) + 86_400_000).toISOString();
    const rows = await this.sql`
      select id::text as id, module, at, action, from_version, to_version, by_user, actor_kind, actor_client, detail from history
      where project_id = ${projectId} and at >= ${`${fromDay}T00:00:00.000Z`}::timestamptz and at < ${next}::timestamptz
      order by at, id`;
    return rows.map(toArchivedEntry);
  }

  async deleteHistory(projectId: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    if (!ids.every((id) => /^[0-9]+$/.test(id))) throw new Error('history ids must be digits');
    const rows = await this.sql.unsafe(`delete from history where project_id = $1 and id in (${ids.join(',')}) returning id`, [projectId]);
    return rows.length;
  }

  async archiveHistory(projectId: string, rows: { id: string; at: string }[]): Promise<number> {
    if (rows.length === 0) return 0;
    if (!rows.every((row) => /^[0-9]+$/.test(row.id))) throw new Error('history ids must be digits');
    const ids = rows.map((row) => row.id);
    return this.sql.begin(async (tx) => {
      for (const row of rows) {
        await tx`
          insert into archived_history (project_id, history_id, day)
          values (${projectId}, ${row.id}, ${row.at.slice(0, 10)})
          on conflict (project_id, history_id) do nothing`;
      }
      const deleted = await tx.unsafe(`delete from history where project_id = $1 and id in (${ids.join(',')}) returning id`, [projectId]);
      if (deleted.length !== rows.length) {
        throw new Error(`archived ${rows.length} rows but deleted ${deleted.length} for project ${projectId}`);
      }
      return deleted.length;
    }) as Promise<number>;
  }

  async archivedHistory(projectId: string, fromDay?: string, toDay?: string): Promise<ArchivedHistoryRef[]> {
    const rows =
      fromDay !== undefined && toDay !== undefined
        ? await this.sql`
            select history_id, day from archived_history
            where project_id = ${projectId} and day >= ${fromDay} and day <= ${toDay}
            order by day, history_id`
        : await this.sql`
            select history_id, day from archived_history
            where project_id = ${projectId} order by day, history_id`;
    return rows.map((row) => ({ id: String(row.history_id), day: String(row.day) }));
  }

  async servedSince(projectId: string, module: string, version: string): Promise<string | null> {
    const [row] = await this.sql`
      select at from slot_timestamps
      where project_id = ${projectId} and module = ${module} and kind = 'served' and version = ${version}`;
    return row ? iso(row.at) : null;
  }

  async staleSlots(projectId: string, days: number, now = new Date()): Promise<StaleSlot[]> {
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const rows = await this.sql`
      select s.module, s.slot, s.version, h.at
      from (
        select module, 'last' as slot, last as version from modules
        where project_id = ${projectId} and not never_stale and last is not null and last <> ''
        union all
        select module, 'current', current from modules
        where project_id = ${projectId} and not never_stale and current is not null and current <> ''
        union all
        select module, 'next', next from modules
        where project_id = ${projectId} and not never_stale and next is not null and next <> ''
      ) s
      left join slot_timestamps m on m.project_id = ${projectId} and m.module = s.module
        and m.version = s.version and m.kind = case when s.slot = 'last' then 'promoted' else 'served' end
      left join slot_timestamps f on f.project_id = ${projectId} and f.module = s.module and f.kind = 'first' and f.version = ''
      cross join lateral (select coalesce(m.at, f.at) as at) h
      where h.at is not null and h.at <= ${cutoff}::timestamptz`;
    const order = { last: 0, current: 1, next: 2 };
    return rows
      .map((r): StaleSlot => ({ module: r.module, slot: r.slot, version: r.version, at: iso(r.at) }))
      .sort((a, b) => a.module.localeCompare(b.module) || order[a.slot] - order[b.slot]);
  }

  async createArchiveRequest(projectId: string, request: NewArchiveRequest): Promise<ArchiveRequest> {
    const [row] = await this.sql`
      insert into archive_requests (project_id, requested_by, from_day, to_day, due_at)
      values (${projectId}, ${request.requestedBy}, ${request.fromDay}, ${request.toDay}, ${request.dueAt})
      returning id, requested_by, to_char(from_day, 'YYYY-MM-DD') as from_day, to_char(to_day, 'YYYY-MM-DD') as to_day,
        created_at, due_at, status`;
    return toArchiveRequest(row!);
  }

  async listArchiveRequests(projectId: string, limit: number): Promise<ArchiveRequest[]> {
    const rows = await this.sql`
      select id, requested_by, to_char(from_day, 'YYYY-MM-DD') as from_day, to_char(to_day, 'YYYY-MM-DD') as to_day,
        created_at, due_at, status from archive_requests
      where project_id = ${projectId} order by created_at desc, id limit ${limit}`;
    return rows.map(toArchiveRequest);
  }

  async listOpenArchiveRequests(limit: number, after?: ArchiveRequestCursor): Promise<OpenArchiveRequest[]> {
    let cursor: { due_at: string; created_at: string; id: string } | undefined;
    if (after) {
      const [row] = await this.sql<{ due_at: string; created_at: string; id: string }[]>`
        select due_at::text as due_at, created_at::text as created_at, id::text as id
        from archive_requests where id = ${after.id}::uuid`;
      cursor = row ?? { due_at: after.dueAt, created_at: after.createdAt, id: after.id };
    }
    const rows = cursor
      ? await this.sql`
          select id, project_id, requested_by, to_char(from_day, 'YYYY-MM-DD') as from_day,
            to_char(to_day, 'YYYY-MM-DD') as to_day, created_at, due_at, status from archive_requests
          where status = 'open'
            and (due_at, created_at, id) > ((${cursor.due_at}::text)::timestamptz, (${cursor.created_at}::text)::timestamptz, ${cursor.id}::uuid)
          order by due_at, created_at, id limit ${limit}`
      : await this.sql`
          select id, project_id, requested_by, to_char(from_day, 'YYYY-MM-DD') as from_day,
            to_char(to_day, 'YYYY-MM-DD') as to_day, created_at, due_at, status from archive_requests
          where status = 'open' order by due_at, created_at, id limit ${limit}`;
    return rows.map((r) => ({ ...toArchiveRequest(r), projectId: String(r.project_id) }));
  }

  async archiveBinding(): Promise<string | null> {
    const [row] = await this.sql`select archive_id from archive_binding where id = true`;
    return row ? String(row.archive_id) : null;
  }

  async bindArchive(archiveId: string): Promise<boolean> {
    const rows = await this.sql`
      insert into archive_binding (id, archive_id) values (true, ${archiveId})
      on conflict (id) do nothing returning archive_id`;
    if (rows.length === 1) return true;
    const [row] = await this.sql`select archive_id from archive_binding where id = true`;
    return row !== undefined && String(row.archive_id) === archiveId;
  }

  async withArchiveLock<T>(run: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    // A session lock, so it needs one connection for the whole run and another for the work.
    const held = await this.sql.reserve();
    try {
      const [row] = await held`select pg_try_advisory_lock(${ARCHIVE_LOCK_KEY}) as locked`;
      if (row?.locked !== true) return { ran: false };
      try {
        return { ran: true, value: await run() };
      } finally {
        await held`select pg_advisory_unlock(${ARCHIVE_LOCK_KEY})`;
      }
    } finally {
      held.release();
    }
  }

  async listErasedProjects(): Promise<string[]> {
    const rows = await this.sql`select project_id from erased_projects`;
    return rows.map((r) => String(r.project_id));
  }

  async completeArchiveRequest(id: string): Promise<boolean> {
    const rows = await this.sql`
      update archive_requests set status = 'done' where id = ${id} and status = 'open' returning id`;
    return rows.length === 1;
  }

  async endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean> {
    await this.sql`delete from ended_sessions where ended_at <= now() - make_interval(secs => ${keepSeconds})`;
    const rows = await this.sql`
      insert into ended_sessions (jti, sid) values (${jti}, ${sid}) on conflict (jti) do nothing returning jti`;
    return rows.length === 1;
  }

  async sessionActive(userId: string, sid?: string): Promise<boolean> {
    const rows = sid
      ? await this.sql`
          select 1 from users where id = ${userId}
            and not exists (select 1 from ended_sessions where sid = ${sid})`
      : await this.sql`select 1 from users where id = ${userId}`;
    return rows.length === 1;
  }

  async findUser(issuer: string, subject: string): Promise<User | null> {
    const [row] = await this.sql`select id, email, name from users where issuer = ${issuer} and subject = ${subject}`;
    return row ? { id: row.id, email: row.email, name: row.name } : null;
  }

  async eraseUser(userId: string): Promise<boolean> {
    // Projects, modules, history, registries, archive requests and support tickets go with the person by cascade.
    const rows = await this.sql`delete from users where id = ${userId} returning id`;
    return rows.length === 1;
  }

  async useAccountDataToken(jti: string, keepSeconds: number): Promise<boolean> {
    await this.sql`delete from account_data_tokens where used_at <= now() - make_interval(secs => ${keepSeconds})`;
    const rows = await this.sql`
      insert into account_data_tokens (jti) values (${jti}) on conflict (jti) do nothing returning jti`;
    return rows.length === 1;
  }

  async addSupportTicket(userId: string, ticket: NewSupportTicket, limits: SupportTicketLimits): Promise<SupportTicketResult> {
    const at = Date.parse(ticket.createdAt);
    const dayStart = new Date(at - 86_400_000).toISOString();
    const keptFrom = new Date(at - limits.keepDays * 86_400_000).toISOString();
    return this.sql.begin(async (tx): Promise<SupportTicketResult> => {
      // Lock the person's row so parallel saves line up and count accurately.
      await tx`select id from users where id = ${userId} for update`;
      if (ticket.projectId !== null) {
        // Held until the save is done, so the project cannot be deleted in between.
        const [project] = await tx`select id from projects where id = ${ticket.projectId} and owner_id = ${userId} for key share`;
        if (!project) return 'no_project';
      }
      await tx`delete from support_tickets where closed_at <= ${keptFrom}`;
      const [own] = await tx`
        select count(*) filter (where state = 'open')::int as open, count(*) filter (where created_at > ${dayStart})::int as day
        from support_tickets where user_id = ${userId}`;
      if (own!.open >= limits.open) return 'open_limit';
      if (own!.day >= limits.perDay) return 'day_limit';
      const [row] = await tx`
        insert into support_tickets (user_id, project_id, topic, message, created_at, due_at)
        values (${userId}, ${ticket.projectId}, ${ticket.topic}, ${ticket.message}, ${ticket.createdAt}, ${ticket.dueAt})
        returning *`;
      return toTicket(row!);
    }) as Promise<SupportTicketResult>;
  }

  async listSupportTickets(userId: string, limit: number): Promise<SupportTicket[]> {
    const rows = await this.sql`
      select * from support_tickets where user_id = ${userId} order by created_at desc, id desc limit ${limit}`;
    return rows.map(toTicket);
  }

  async getSupportTicket(userId: string, id: string): Promise<SupportTicket | null> {
    const [row] = await this.sql`select * from support_tickets where id = ${id} and user_id = ${userId}`;
    return row ? toTicket(row) : null;
  }

  async closeSupportTicket(userId: string, id: string, now = new Date()): Promise<SupportTicket | null> {
    const [row] = await this.sql`
      update support_tickets set state = 'closed', closed_at = ${now.toISOString()}
      where id = ${id} and user_id = ${userId} and state <> 'closed'
      returning *`;
    return row ? toTicket(row) : this.getSupportTicket(userId, id);
  }

  async listSupportInbox(limit: number): Promise<InboxTicket[]> {
    const rows = await this.sql`
      select t.*, u.name as from_name, u.email as from_email, p.name as project_name
      from support_tickets t join users u on u.id = t.user_id left join projects p on p.id = t.project_id
      where t.state = 'open' and t.topic in ${this.sql([...NEEDS_PERSON])}
      order by t.due_at, t.created_at, t.id limit ${limit}`;
    return rows.map(toInboxTicket);
  }

  async answerSupportTicket(id: string, answer: string, staffId: string, now = new Date()): Promise<InboxTicket | 'not_open' | null> {
    const [row] = await this.sql`
      with done as (
        update support_tickets set state = 'answered', answer = ${answer}, answered_at = ${now.toISOString()}, answered_by = ${staffId}
        where id = ${id} and state = 'open' and topic in ${this.sql([...NEEDS_PERSON])}
        returning *)
      select done.*, u.name as from_name, u.email as from_email, p.name as project_name
      from done join users u on u.id = done.user_id left join projects p on p.id = done.project_id`;
    if (row) return toInboxTicket(row);
    // Nothing changed. This only says why.
    const [there] = await this.sql`select 1 from support_tickets where id = ${id} and topic in ${this.sql([...NEEDS_PERSON])}`;
    return there ? 'not_open' : null;
  }

  async claimSupportNotice(rules: SupportNoticeRules, now = new Date()): Promise<SupportNotice | null> {
    const at = now.toISOString();
    const until = new Date(now.getTime() + rules.retrySeconds * 1000).toISOString();
    // One statement: a row another caller is taking is skipped, and one it has taken is held back.
    const [row] = await this.sql`
      update support_tickets set notify_tries = notify_tries + 1, notify_after = ${until}
      where id = (
        select id from support_tickets
        where state = 'open' and topic in ${this.sql([...NEEDS_PERSON])} and notified_at is null and not notify_refused
          and notify_tries < ${rules.maxTries} and (notify_after is null or notify_after <= ${at})
        order by created_at, id limit 1
        for update skip locked)
      returning id::text as id, topic, due_at`;
    return row ? { id: row.id, topic: row.topic, dueAt: iso(row.due_at) } : null;
  }

  async settleSupportNotice(id: string, outcome: 'sent' | 'refused', now = new Date()): Promise<void> {
    if (outcome === 'sent') await this.sql`update support_tickets set notified_at = ${now.toISOString()} where id = ${id}`;
    else await this.sql`update support_tickets set notify_refused = true where id = ${id}`;
  }

  async claimIssueReport(rules: IssueForwardRules, now = new Date()): Promise<ClaimedIssueReport | null> {
    const at = now.toISOString();
    const dayStart = new Date(now.getTime() - 86_400_000).toISOString();
    const oldest = new Date(now.getTime() - rules.maxAgeDays * 86_400_000).toISOString();
    const until = new Date(now.getTime() + rules.retrySeconds * 1000).toISOString();
    return this.sql.begin(async (tx): Promise<ClaimedIssueReport | null> => {
      // One claim at a time, so the day's limit holds. Whoever holds the lock sends the waiting reports.
      const [lock] = await tx`select pg_try_advisory_xact_lock(${ISSUE_FORWARD_LOCK}) as locked`;
      if (!lock!.locked) return null;
      const [day] = await tx`
        select count(*)::int as n from issue_reports
        where forwarded_at > ${dayStart} or (forwarded_at is null and not forward_refused and forward_after > ${at})`;
      if (day!.n >= rules.perDay) return null;
      const [row] = await tx`
        update issue_reports set forward_tries = forward_tries + 1, forward_after = ${until}
        where id = (
          select id from issue_reports
          where forwarded_at is null and not forward_refused and forward_tries < ${rules.maxTries}
            and (forward_after is null or forward_after <= ${at}) and created_at > ${oldest}
          order by created_at limit 1)
        returning id::text as id, app, client, page, message`;
      return row ? { id: row.id, app: row.app, client: row.client, page: row.page, message: row.message } : null;
    });
  }

  async settleIssueReport(id: string, outcome: 'sent' | 'refused', now = new Date()): Promise<void> {
    if (outcome === 'sent') await this.sql`update issue_reports set forwarded_at = ${now.toISOString()} where id = ${id}`;
    else await this.sql`update issue_reports set forward_refused = true where id = ${id}`;
  }

  async addIssueReport(
    report: IssueReport & { sender: string },
    limits: IssueReportLimits,
    now = new Date(),
  ): Promise<IssueReportResult> {
    const at = now.toISOString();
    const windowStart = new Date(now.getTime() - limits.senderSeconds * 1000).toISOString();
    const dayStart = new Date(now.getTime() - 86_400_000).toISOString();
    const senderStart = new Date(now.getTime() - limits.keepSenderSeconds * 1000).toISOString();
    const keptFrom = new Date(now.getTime() - limits.keepDays * 86_400_000).toISOString();
    // A full sender is turned away before the lock, so a flood from one place stays cheap.
    const [before] = await this.sql`
      select count(*)::int as n from issue_reports where sender = ${report.sender} and created_at > ${windowStart}`;
    if (before!.n >= limits.perSender) return 'sender_limit';
    return this.sql.begin(async (tx): Promise<IssueReportResult> => {
      // One save at a time, so neither limit can be passed. Nobody waits for it: a waiting call holds a connection.
      const [lock] = await tx`select pg_try_advisory_xact_lock(${ISSUE_REPORT_LOCK}) as locked`;
      if (!lock!.locked) return 'busy';
      await tx`delete from issue_reports where created_at <= ${keptFrom}`;
      await tx`update issue_reports set sender = null where sender is not null and created_at <= ${senderStart}`;
      const [own] = await tx`
        select count(*) filter (where created_at > ${windowStart})::int as n, count(*)::int as kept
        from issue_reports where sender = ${report.sender}`;
      if (own!.n >= limits.perSender) return 'sender_limit';
      const [day] = await tx`select count(*)::int as n from issue_reports where created_at > ${dayStart}`;
      if (day!.n >= limits.perDay) return 'day_limit';
      await tx`
        insert into issue_reports (app, client, page, message, sender, created_at, forward_refused)
        values (${report.app}, ${report.client}, ${report.page}, ${report.message}, ${report.sender}, ${at},
          ${own!.kept >= limits.forwardPerSender})`;
      return 'saved';
    });
  }
}

async function insertEntries(tx: postgres.TransactionSql, projectId: string, entries: AuditEntry[], actor: Actor) {
  for (const e of entries) {
    await tx`
      insert into history (project_id, module, at, action, from_version, to_version, by_user, by_name, actor_kind, actor_client, detail)
      values (${projectId}, ${e.module}, ${e.at}, ${e.action}, ${e.from}, ${e.to}, ${actor.userId}, ${e.by}, ${actor.kind}, ${actor.client},
        ${e.detail ? tx.json(e.detail as unknown as postgres.JSONValue) : null})`;
  }
}

async function touch(tx: postgres.TransactionSql, projectId: string) {
  await tx`update projects set updated_at = now() where id = ${projectId}`;
}
