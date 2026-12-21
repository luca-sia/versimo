import type postgres from 'postgres';

import type {
  Actor,
  AiCreditMonth,
  AiStored,
  ArchiveRequest,
  AuditEntry,
  GithubLink,
  HistoryEntry,
  Identity,
  KeyKind,
  KeyOwner,
  NewArchiveRequest,
  PosthogStored,
  Project,
  StaleSlot,
  Store,
  StoredModule,
  User,
} from './store.js';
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
});

const toEntry = (r: postgres.Row): HistoryEntry => ({
  module: r.module,
  at: iso(r.at),
  action: r.action,
  from: r.from_version,
  to: r.to_version,
  by: r.by_name,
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

  async createProject(ownerId: string, name: string): Promise<Project> {
    const [row] = await this.sql`
      insert into projects (owner_id, name) values (${ownerId}, ${name})
      returning id, name, created_at, updated_at`;
    return toProject(row!);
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
      select module, last, current, next, rollout, healthy, updated_at from modules
      where project_id = ${projectId} order by module`;
    return rows.map(toModule);
  }

  async createModule(projectId: string, m: StoredModule, entry: AuditEntry, actor: Actor): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const rows = await tx`
        insert into modules (project_id, module, last, current, next, rollout, healthy, updated_at)
        values (${projectId}, ${m.module}, ${m.last}, ${m.current}, ${m.next}, ${m.rollout}, ${m.healthy}, ${m.updatedAt})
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
        select module, last, current, next, rollout, healthy, updated_at from modules
        where project_id = ${projectId} and module = ${module}
        for update`;
      if (!row) return null;
      const { record: m, entries } = change(toModule(row));
      await tx`
        update modules set last = ${m.last}, current = ${m.current}, next = ${m.next},
          rollout = ${m.rollout}, healthy = ${m.healthy}, updated_at = ${m.updatedAt}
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

  async setRegistry(projectId: string, record: RegistryRecord): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`
        insert into registries (project_id, record, updated_at)
        values (${projectId}, ${tx.json(record as unknown as postgres.JSONValue)}, now())
        on conflict (project_id) do update set record = excluded.record, updated_at = now()`;
      await touch(tx, projectId);
    });
  }

  async listHistory(projectId: string, limit: number): Promise<HistoryEntry[]> {
    const rows = await this.sql`
      select module, at, action, from_version, to_version, by_user, by_name, actor_kind, actor_client from history
      where project_id = ${projectId} order by id desc limit ${limit}`;
    return rows.map(toEntry);
  }

  async servedSince(projectId: string, module: string, version: string): Promise<string | null> {
    const [row] = await this.sql`
      select at from history
      where project_id = ${projectId} and module = ${module} and to_version = ${version} and action <> 'rollout'
      order by id desc limit 1`;
    return row ? iso(row.at) : null;
  }

  async staleSlots(projectId: string, days: number, now = new Date()): Promise<StaleSlot[]> {
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const rows = await this.sql`
      select s.module, s.slot, s.version, h.at
      from (
        select module, 'last' as slot, last as version from modules
        where project_id = ${projectId} and last is not null and last <> ''
        union all
        select module, 'current', current from modules
        where project_id = ${projectId} and current is not null and current <> ''
        union all
        select module, 'next', next from modules
        where project_id = ${projectId} and next is not null and next <> ''
      ) s
      left join lateral (
        select at from history
        where project_id = ${projectId} and module = s.module and action <> 'rollout'
          and (
            (s.slot = 'last' and action = 'promote' and from_version = s.version)
            or (s.slot <> 'last' and to_version = s.version)
          )
        order by id desc limit 1
      ) m on true
      left join lateral (
        select at from history
        where project_id = ${projectId} and module = s.module
        order by id asc limit 1
      ) f on true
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

  async endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean> {
    await this.sql`delete from ended_sessions where ended_at <= now() - make_interval(secs => ${keepSeconds})`;
    const rows = await this.sql`
      insert into ended_sessions (jti, sid) values (${jti}, ${sid}) on conflict (jti) do nothing returning jti`;
    return rows.length === 1;
  }

  async sessionEnded(sid: string): Promise<boolean> {
    const rows = await this.sql`select 1 from ended_sessions where sid = ${sid} limit 1`;
    return rows.length === 1;
  }

  async findUser(issuer: string, subject: string): Promise<User | null> {
    const [row] = await this.sql`select id, email, name from users where issuer = ${issuer} and subject = ${subject}`;
    return row ? { id: row.id, email: row.email, name: row.name } : null;
  }

  async eraseUser(userId: string): Promise<boolean> {
    // Projects, modules, history, registries and archive requests go with the person by cascade.
    const rows = await this.sql`delete from users where id = ${userId} returning id`;
    return rows.length === 1;
  }

  async useAccountDataToken(jti: string, keepSeconds: number): Promise<boolean> {
    await this.sql`delete from account_data_tokens where used_at <= now() - make_interval(secs => ${keepSeconds})`;
    const rows = await this.sql`
      insert into account_data_tokens (jti) values (${jti}) on conflict (jti) do nothing returning jti`;
    return rows.length === 1;
  }
}

async function insertEntries(tx: postgres.TransactionSql, projectId: string, entries: AuditEntry[], actor: Actor) {
  for (const e of entries) {
    await tx`
      insert into history (project_id, module, at, action, from_version, to_version, by_user, by_name, actor_kind, actor_client)
      values (${projectId}, ${e.module}, ${e.at}, ${e.action}, ${e.from}, ${e.to}, ${actor.userId}, ${e.by}, ${actor.kind}, ${actor.client})`;
  }
}

async function touch(tx: postgres.TransactionSql, projectId: string) {
  await tx`update projects set updated_at = now() where id = ${projectId}`;
}
