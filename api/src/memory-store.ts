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

interface ProjectRow extends Project {
  ownerId: string;
  github?: GithubLink | null;
  posthog?: PosthogStored | null;
  slack?: string | null;
  aiInstructions?: string | null;
  ai?: AiStored | null;
  keys?: Partial<Record<KeyKind, string | null>>;
}

/** An in-memory Store for tests and local runs. Same rules as the Postgres one. */
export class MemoryStore implements Store {
  private users = new Map<string, User>();
  private projects = new Map<string, ProjectRow>();
  private modules = new Map<string, Map<string, StoredModule>>();
  private registries = new Map<string, RegistryRecord>();
  private planRecords = new Map<string, RegistryRecord>();
  private history: (HistoryEntry & { projectId: string; id: string })[] = [];
  private archive: (ArchiveRequest & { projectId: string })[] = [];
  private archiveId: string | null = null;
  private archived = new Map<string, Map<string, string>>();
  private slotTimes = new Map<string, string>();
  private erased = new Set<string>();
  private archiveLocked = false;
  private ended = new Map<string, { sid: string; at: number }>();
  private usedTokens = new Map<string, number>();
  private issueReports: (IssueReport & {
    id: string;
    sender: string | null;
    at: number;
    sentAt?: number;
    after?: number;
    tries: number;
    refused?: boolean;
  })[] = [];
  private tickets: TicketRow[] = [];
  private lessons: (Lesson & { projectId: string; sourceId: number | null })[] = [];
  private memory = new Map<string, MemorySettings>();
  private answersRead = new Map<string, number>();
  private credits = new Map<string, Map<string, number>>();
  private creditDays = new Map<string, number>();
  private ids = 0;

  private id(): string {
    this.ids += 1;
    return `00000000-0000-4000-8000-${String(this.ids).padStart(12, '0')}`;
  }

  async claimIssueReport(rules: IssueForwardRules, now = new Date()): Promise<ClaimedIssueReport | null> {
    const at = now.getTime();
    const waiting = (r: (typeof this.issueReports)[number]) => r.sentAt === undefined && !r.refused;
    const today = this.issueReports.filter((r) => (r.sentAt ?? 0) > at - 86_400_000 || (waiting(r) && (r.after ?? 0) > at));
    if (today.length >= rules.perDay) return null;
    const next = this.issueReports
      .filter((r) => waiting(r) && r.tries < rules.maxTries && (r.after ?? 0) <= at && r.at > at - rules.maxAgeDays * 86_400_000)
      .sort((a, b) => a.at - b.at)[0];
    if (!next) return null;
    next.tries += 1;
    next.after = at + rules.retrySeconds * 1000;
    return { id: next.id, app: next.app, client: next.client, page: next.page, message: next.message };
  }

  async settleIssueReport(id: string, outcome: 'sent' | 'refused', now = new Date()): Promise<void> {
    const found = this.issueReports.find((r) => r.id === id);
    if (!found) return;
    if (outcome === 'sent') found.sentAt = now.getTime();
    else found.refused = true;
  }

  async addIssueReport(
    report: IssueReport & { sender: string },
    limits: IssueReportLimits,
    now = new Date(),
  ): Promise<IssueReportResult> {
    const at = now.getTime();
    this.issueReports = this.issueReports.filter((r) => r.at > at - limits.keepDays * 86_400_000);
    for (const r of this.issueReports) if (r.at <= at - limits.keepSenderSeconds * 1000) r.sender = null;
    const own = this.issueReports.filter((r) => r.sender === report.sender);
    if (own.filter((r) => r.at > at - limits.senderSeconds * 1000).length >= limits.perSender) return 'sender_limit';
    if (this.issueReports.filter((r) => r.at > at - 86_400_000).length >= limits.perDay) return 'day_limit';
    this.issueReports.push({ ...report, id: this.id(), at, tries: 0, refused: own.length >= limits.forwardPerSender });
    return 'saved';
  }

  /** The saved issue reports, for tests. No route reads them. */
  reports(): readonly (IssueReport & { sender: string | null })[] {
    return this.issueReports;
  }

  async addSupportTicket(userId: string, ticket: NewSupportTicket, limits: SupportTicketLimits): Promise<SupportTicketResult> {
    // No await between the counts and the insert, so parallel calls run one after another, as the locked Postgres transaction does.
    const at = Date.parse(ticket.createdAt);
    if (ticket.projectId !== null && !this.owns(userId, ticket.projectId)) return 'no_project';
    this.tickets = this.tickets.filter((t) => t.closedAt === null || Date.parse(t.closedAt) > at - limits.keepDays * 86_400_000);
    const own = this.tickets.filter((t) => t.userId === userId);
    if (own.filter((t) => t.state === 'open').length >= limits.open) return 'open_limit';
    if (own.filter((t) => Date.parse(t.createdAt) > at - 86_400_000).length >= limits.perDay) return 'day_limit';
    const row = { id: this.id(), ...ticket, state: 'open' as const, answer: null, answeredAt: null, closedAt: null, userId, notifyTries: 0 };
    this.tickets.push(row);
    return toTicket(row);
  }

  async listSupportTickets(userId: string, limit: number): Promise<SupportTicket[]> {
    return this.tickets
      .filter((t) => t.userId === userId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map(toTicket);
  }

  async getSupportTicket(userId: string, id: string): Promise<SupportTicket | null> {
    const row = this.tickets.find((t) => t.id === id && t.userId === userId);
    return row ? toTicket(row) : null;
  }

  async closeSupportTicket(userId: string, id: string, now = new Date()): Promise<SupportTicket | null> {
    const row = this.tickets.find((t) => t.id === id && t.userId === userId);
    if (!row) return null;
    if (row.state !== 'closed') Object.assign(row, { state: 'closed', closedAt: now.toISOString() });
    return toTicket(row);
  }

  async listSupportInbox(limit: number): Promise<InboxTicket[]> {
    return this.tickets
      .filter((t) => t.state === 'open' && NEEDS_PERSON.includes(t.topic))
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((t) => this.inboxTicket(t));
  }

  async answerSupportTicket(id: string, answer: string, staffId: string, now = new Date()): Promise<InboxTicket | 'not_open' | null> {
    const row = this.tickets.find((t) => t.id === id && NEEDS_PERSON.includes(t.topic));
    if (!row) return null;
    if (row.state !== 'open') return 'not_open';
    Object.assign(row, { state: 'answered', answer, answeredAt: now.toISOString(), answeredBy: staffId });
    return this.inboxTicket(row);
  }

  async claimSupportNotice(rules: SupportNoticeRules, now = new Date()): Promise<SupportNotice | null> {
    const at = now.getTime();
    const next = this.tickets
      .filter((t) => t.state === 'open' && NEEDS_PERSON.includes(t.topic) && t.notifiedAt === undefined && !t.notifyRefused)
      .filter((t) => t.notifyTries < rules.maxTries && (t.notifyAfter ?? 0) <= at)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))[0];
    if (!next) return null;
    next.notifyTries += 1;
    next.notifyAfter = at + rules.retrySeconds * 1000;
    return { id: next.id, topic: next.topic, dueAt: next.dueAt };
  }

  async settleSupportNotice(id: string, outcome: 'sent' | 'refused', now = new Date()): Promise<void> {
    const found = this.tickets.find((t) => t.id === id);
    if (!found) return;
    if (outcome === 'sent') found.notifiedAt = now.getTime();
    else found.notifyRefused = true;
  }

  private inboxTicket(row: TicketRow): InboxTicket {
    const { name, email } = [...this.users.values()].find((u) => u.id === row.userId)!;
    const project = row.projectId === null ? undefined : this.projects.get(row.projectId);
    return { ...toTicket(row), from: { name, email }, projectName: project?.name ?? null };
  }

  async upsertUser(identity: Identity): Promise<User> {
    const key = `${identity.issuer} ${identity.subject}`;
    const existing = this.users.get(key);
    const user: User = { id: existing?.id ?? this.id(), email: identity.email, name: identity.name };
    this.users.set(key, user);
    return user;
  }

  async listProjects(ownerId: string): Promise<Project[]> {
    return [...this.projects.values()].filter((p) => p.ownerId === ownerId).map(strip);
  }

  async createProject(ownerId: string, name: string): Promise<Project>;
  async createProject(ownerId: string, name: string, limit: number): Promise<Project | null>;
  async createProject(ownerId: string, name: string, limit?: number): Promise<Project | null> {
    // No await between this count and the insert, so parallel calls run one after another, as the locked Postgres transaction does.
    if (limit !== undefined) {
      let count = 0;
      for (const p of this.projects.values()) if (p.ownerId === ownerId) count += 1;
      if (count >= limit) return null;
    }
    const now = new Date().toISOString();
    const row: ProjectRow = { id: this.id(), ownerId, name, createdAt: now, updatedAt: now };
    this.projects.set(row.id, row);
    this.modules.set(row.id, new Map());
    return strip(row);
  }

  async getProject(ownerId: string, projectId: string): Promise<Project | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId ? strip(row) : null;
  }

  async renameProject(ownerId: string, projectId: string, name: string): Promise<Project | null> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return null;
    row.name = name;
    row.updatedAt = new Date().toISOString();
    return strip(row);
  }

  async deleteProject(ownerId: string, projectId: string): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    this.dropProject(projectId);
    return true;
  }

  async getGithub(ownerId: string, projectId: string): Promise<GithubLink | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId && row.github ? { ...row.github } : null;
  }

  async setGithub(ownerId: string, projectId: string, link: GithubLink | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.github = link ? { ...link } : null;
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async getPosthog(ownerId: string, projectId: string): Promise<PosthogStored | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId && row.posthog ? { ...row.posthog } : null;
  }

  async setPosthog(ownerId: string, projectId: string, link: PosthogStored | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.posthog = link ? { ...link } : null;
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async getAi(ownerId: string, projectId: string): Promise<AiStored | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId && row.ai ? { ...row.ai } : null;
  }

  async setAi(ownerId: string, projectId: string, link: AiStored | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.ai = link ? { ...link } : null;
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async aiForProject(projectId: string): Promise<(AiStored & { ownerId: string }) | null> {
    const row = this.projects.get(projectId);
    return row?.ai ? { ownerId: row.ownerId, ...row.ai } : null;
  }

  async takeAiCredit(ownerId: string, month: string, perPerson: number, day: string, units: number, dayCap: number): Promise<boolean> {
    const total = this.creditDays.get(day) ?? 0;
    const own = this.credits.get(ownerId) ?? new Map<string, number>();
    const used = own.get(month) ?? 0;
    if (total + units > dayCap || used >= perPerson) return false;
    this.creditDays.set(day, total + units);
    this.credits.set(ownerId, own.set(month, used + 1));
    return true;
  }

  async returnAiCredit(ownerId: string, month: string): Promise<void> {
    const own = this.credits.get(ownerId);
    const used = own?.get(month) ?? 0;
    if (used > 0) own!.set(month, used - 1);
  }

  async settleAiUnits(day: string, change: number): Promise<void> {
    const total = this.creditDays.get(day);
    if (total !== undefined) this.creditDays.set(day, Math.max(total + change, 0));
  }

  async listAiCredits(ownerId: string): Promise<AiCreditMonth[]> {
    return [...(this.credits.get(ownerId) ?? [])].map(([month, used]) => ({ month, used })).sort((a, b) => a.month.localeCompare(b.month));
  }

  async projectsForRepo(installationId: number, repo: string): Promise<string[]> {
    const key = repo.toLowerCase();
    return [...this.projects.values()]
      .filter((p) => p.github?.installationId === installationId && p.github.repo?.toLowerCase() === key)
      .map((p) => p.id);
  }

  async clearInstallation(installationId: number): Promise<number> {
    let n = 0;
    for (const p of this.projects.values()) {
      if (p.github?.installationId === installationId) {
        p.github = null;
        n += 1;
      }
    }
    return n;
  }

  async hasKey(ownerId: string, projectId: string, kind: KeyKind): Promise<boolean | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId ? Boolean(row.keys?.[kind]) : null;
  }

  async setKey(ownerId: string, projectId: string, kind: KeyKind, hash: string | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.keys = { ...row.keys, [kind]: hash };
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async projectForKey(kind: KeyKind, hash: string): Promise<KeyOwner | null> {
    for (const row of this.projects.values()) {
      if (row.keys?.[kind] === hash) return { projectId: row.id, ownerId: row.ownerId };
    }
    return null;
  }

  async listModules(projectId: string): Promise<StoredModule[]> {
    return [...(this.modules.get(projectId)?.values() ?? [])]
      .sort((a, b) => a.module.localeCompare(b.module))
      .map((m) => ({ ...m }));
  }

  async createModule(projectId: string, module: StoredModule, entry: AuditEntry, actor: Actor): Promise<boolean> {
    const set = this.modules.get(projectId);
    if (!set || set.has(module.module)) return false;
    set.set(module.module, { ...module });
    const row = { ...stamp(entry, actor, projectId), id: this.id() };
    this.history.push(row);
    this.rememberHistory(row);
    return true;
  }

  async updateModule(
    projectId: string,
    module: string,
    change: (record: StoredModule) => { record: StoredModule; entries: AuditEntry[] },
    actor: Actor,
  ): Promise<StoredModule | null> {
    const current = this.modules.get(projectId)?.get(module);
    if (!current) return null;
    const { record, entries } = change({ ...current });
    this.modules.get(projectId)!.set(module, { ...record });
    for (const entry of entries) {
      const row = { ...stamp(entry, actor, projectId), id: this.id() };
      this.history.push(row);
      this.rememberHistory(row);
    }
    return { ...record };
  }

  async getRegistry(projectId: string): Promise<RegistryRecord | null> {
    const found = this.registries.get(projectId);
    return found ? structuredClone(found) : null;
  }

  async setRegistry(
    projectId: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void> {
    // Postgres refuses an unknown project through the foreign key, so this does too.
    if (!this.projects.has(projectId)) throw new Error(`No project ${projectId}`);
    // No await between this read and the write, so saves run one after another, as the locked Postgres transaction does.
    const before = this.registries.get(projectId) ?? null;
    this.registries.set(projectId, structuredClone(record));
    if (history) {
      const entry = structuredClone(history.entry);
      if (history.detail) entry.detail = history.detail(before ? structuredClone(before) : null);
      const row = { ...stamp(entry, history.actor, projectId), id: this.id() };
      this.history.push(row);
      this.rememberHistory(row);
    }
  }

  async getPlanRecord(projectId: string, plan: string): Promise<RegistryRecord | null> {
    const found = this.planRecords.get(`${projectId}/${plan}`);
    return found ? structuredClone(found) : null;
  }

  async listPlanRecords(projectId: string): Promise<string[]> {
    return [...this.planRecords.keys()]
      .filter((k) => k.startsWith(`${projectId}/`))
      .map((k) => k.slice(projectId.length + 1))
      .sort();
  }

  async setPlanRecord(
    projectId: string,
    plan: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void> {
    if (!this.projects.has(projectId)) throw new Error(`No project ${projectId}`);
    const key = `${projectId}/${plan}`;
    const before = this.planRecords.get(key) ?? null;
    this.planRecords.set(key, structuredClone(record));
    if (history) {
      const entry = structuredClone(history.entry);
      if (history.detail) entry.detail = history.detail(before ? structuredClone(before) : null);
      const row = { ...stamp(entry, history.actor, projectId), id: this.id() };
      this.history.push(row);
      this.rememberHistory(row);
    }
  }

  async listHistory(projectId: string, limit: number): Promise<HistoryEntry[]> {
    return this.history
      .filter((h) => h.projectId === projectId)
      .slice(-limit)
      .reverse()
      .map(({ projectId: _, id: __, ...entry }) => entry);
  }

  async lastRollback(projectId: string, module: string): Promise<HistoryEntry | null> {
    const row = [...this.history].reverse().find((h) => h.projectId === projectId && h.module === module && h.action === 'rollback');
    if (!row) return null;
    const { projectId: _, id: __, ...entry } = row;
    return entry;
  }

  private rememberHistory(row: HistoryEntry & { projectId: string }): void {
    // A registry save is not a module's slot, so it dates nothing.
    if (row.action === 'registry') return;
    if (row.action !== 'rollout' && row.to !== null) this.slotTimes.set(slotKey(row.projectId, row.module, 'served', row.to), row.at);
    if (row.action === 'promote' && row.from !== null) this.slotTimes.set(slotKey(row.projectId, row.module, 'promoted', row.from), row.at);
    const first = slotKey(row.projectId, row.module, 'first', '');
    if (!this.slotTimes.has(first)) this.slotTimes.set(first, row.at);
  }

  async servedSince(projectId: string, module: string, version: string): Promise<string | null> {
    return this.slotTimes.get(slotKey(projectId, module, 'served', version)) ?? null;
  }

  async listProjectIds(): Promise<string[]> {
    return [...this.projects.keys()];
  }

  async listHistoryBefore(projectId: string, before: string, limit: number): Promise<ArchivedHistoryEntry[]> {
    const cutoff = Date.parse(before);
    return this.history
      .filter((h) => h.projectId === projectId && Date.parse(h.at) < cutoff)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(({ id, module, at, action, from, to, byUser, actor, client, detail }) => ({
        id, module, at, action, from, to, byUser, actor, client, ...(detail ? { detail: structuredClone(detail) } : {}),
      }));
  }

  async listHistoryInDays(projectId: string, fromDay: string, toDay: string): Promise<ArchivedHistoryEntry[]> {
    return this.history
      .filter((h) => h.projectId === projectId && h.at.slice(0, 10) >= fromDay && h.at.slice(0, 10) <= toDay)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
      .map(({ id, module, at, action, from, to, byUser, actor, client, detail }) => ({
        id, module, at, action, from, to, byUser, actor, client, ...(detail ? { detail: structuredClone(detail) } : {}),
      }));
  }

  async deleteHistory(projectId: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const remove = new Set(ids);
    const before = this.history.length;
    this.history = this.history.filter((h) => h.projectId !== projectId || !remove.has(h.id));
    return before - this.history.length;
  }

  async archiveHistory(projectId: string, rows: { id: string; at: string }[]): Promise<number> {
    if (rows.length === 0) return 0;
    const remove = new Set(rows.map((row) => row.id));
    const matched = this.history.filter((h) => h.projectId === projectId && remove.has(h.id)).length;
    if (matched !== rows.length) {
      throw new Error(`archived ${rows.length} rows but deleted ${matched} for project ${projectId}`);
    }
    this.history = this.history.filter((h) => h.projectId !== projectId || !remove.has(h.id));
    let project = this.archived.get(projectId);
    if (!project) {
      project = new Map();
      this.archived.set(projectId, project);
    }
    for (const row of rows) project.set(row.id, row.at.slice(0, 10));
    return rows.length;
  }

  async archivedHistory(projectId: string, fromDay?: string, toDay?: string): Promise<ArchivedHistoryRef[]> {
    return [...(this.archived.get(projectId) ?? new Map<string, string>())]
      .filter(([, day]) => (fromDay === undefined || day >= fromDay) && (toDay === undefined || day <= toDay))
      .map(([id, day]) => ({ id, day }));
  }

  async staleSlots(projectId: string, days: number, now = new Date()): Promise<StaleSlot[]> {
    const cutoff = now.getTime() - days * 86_400_000;
    const out: StaleSlot[] = [];
    const modules = [...(this.modules.get(projectId)?.values() ?? [])].sort((a, b) => a.module.localeCompare(b.module));
    for (const m of modules) {
      if (m.neverStale) continue;
      for (const slot of ['last', 'current', 'next'] as const) {
        const version = m[slot];
        if (!version) continue;
        // `last` only ever gets its version through a promote, which writes from = that version.
        const found =
          this.slotTimes.get(slotKey(projectId, m.module, slot === 'last' ? 'promoted' : 'served', version)) ??
          this.slotTimes.get(slotKey(projectId, m.module, 'first', ''));
        if (found && Date.parse(found) <= cutoff) out.push({ module: m.module, slot, version, at: found });
      }
    }
    return out;
  }

  async createArchiveRequest(projectId: string, request: NewArchiveRequest): Promise<ArchiveRequest> {
    const row = { ...request, id: this.id(), createdAt: new Date().toISOString(), status: 'open' as const };
    this.archive.push({ ...row, projectId });
    return row;
  }

  async listArchiveRequests(projectId: string, limit: number): Promise<ArchiveRequest[]> {
    return this.archive
      .filter((a) => a.projectId === projectId)
      .reverse()
      .slice(0, limit)
      .map(({ projectId: _, ...row }) => row);
  }

  private dropProject(projectId: string): void {
    this.projects.delete(projectId);
    this.modules.delete(projectId);
    this.registries.delete(projectId);
    for (const key of [...this.planRecords.keys()]) if (key.startsWith(`${projectId}/`)) this.planRecords.delete(key);
    this.history = this.history.filter((h) => h.projectId !== projectId);
    this.archive = this.archive.filter((a) => a.projectId !== projectId);
    this.archived.delete(projectId);
    for (const key of [...this.slotTimes.keys()]) if (key.startsWith(`${projectId}\0`)) this.slotTimes.delete(key);
    this.lessons = this.lessons.filter((l) => l.projectId !== projectId);
    this.memory.delete(projectId);
    for (const key of [...this.answersRead.keys()]) if (key.startsWith(`${projectId} `)) this.answersRead.delete(key);
    for (const t of this.tickets) if (t.projectId === projectId) t.projectId = null;
    this.erased.add(projectId);
  }

  async withArchiveLock<T>(run: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.archiveLocked) return { ran: false };
    this.archiveLocked = true;
    try {
      return { ran: true, value: await run() };
    } finally {
      this.archiveLocked = false;
    }
  }

  async listErasedProjects(): Promise<string[]> {
    return [...this.erased];
  }

  async archiveBinding(): Promise<string | null> {
    return this.archiveId;
  }

  async bindArchive(archiveId: string): Promise<boolean> {
    if (this.archiveId === null) {
      this.archiveId = archiveId;
      return true;
    }
    return this.archiveId === archiveId;
  }

  async listOpenArchiveRequests(limit: number, after?: ArchiveRequestCursor): Promise<OpenArchiveRequest[]> {
    return this.archive
      .filter((a) => a.status === 'open')
      .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .filter((a) => {
        if (!after) return true;
        return (
          Date.parse(a.dueAt) - Date.parse(after.dueAt) ||
          a.createdAt.localeCompare(after.createdAt) ||
          a.id.localeCompare(after.id)
        ) > 0;
      })
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async completeArchiveRequest(id: string): Promise<boolean> {
    const row = this.archive.find((a) => a.id === id && a.status === 'open');
    if (!row) return false;
    row.status = 'done';
    return true;
  }

  async endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean> {
    const cutoff = Date.now() - keepSeconds * 1000;
    for (const [id, row] of this.ended) if (row.at <= cutoff) this.ended.delete(id);
    if (this.ended.has(jti)) return false;
    this.ended.set(jti, { sid, at: Date.now() });
    return true;
  }

  async sessionActive(userId: string, sid?: string): Promise<boolean> {
    if (![...this.users.values()].some((u) => u.id === userId)) return false;
    return !sid || ![...this.ended.values()].some((row) => row.sid === sid);
  }

  async getSlack(ownerId: string, projectId: string): Promise<string | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId ? (row.slack ?? null) : null;
  }

  async setSlack(ownerId: string, projectId: string, sealedUrl: string | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.slack = sealedUrl;
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async getAiInstructions(ownerId: string, projectId: string): Promise<string | null> {
    const row = this.projects.get(projectId);
    return row && row.ownerId === ownerId ? (row.aiInstructions ?? null) : null;
  }

  async setAiInstructions(ownerId: string, projectId: string, text: string | null): Promise<boolean> {
    const row = this.projects.get(projectId);
    if (!row || row.ownerId !== ownerId) return false;
    row.aiInstructions = text;
    row.updatedAt = new Date().toISOString();
    return true;
  }

  async aiInstructionsForProject(projectId: string): Promise<string | null> {
    return this.projects.get(projectId)?.aiInstructions ?? null;
  }

  private owns(ownerId: string, projectId: string): boolean {
    return this.projects.get(projectId)?.ownerId === ownerId;
  }

  private lessonsOf(projectId: string, status?: Lesson['status']) {
    const cutoff = Date.now() - LESSON_KEEP_DAYS * 86_400_000;
    const old = new Set(this.lessons.filter((l) => l.endedAt !== null && Date.parse(l.endedAt) <= cutoff).map((l) => l.id));
    if (old.size) {
      this.lessons = this.lessons.filter((l) => !old.has(l.id));
      for (const l of this.lessons) if (l.replaces && old.has(l.replaces)) l.replaces = null;
    }
    return this.lessons.filter((l) => l.projectId === projectId && (!status || l.status === status));
  }

  private newLesson(projectId: string, words: LessonWords, over: Partial<Lesson> & Pick<Lesson, 'status' | 'repo'>, sourceId: number | null = null): Lesson {
    const lesson = {
      id: this.id(),
      ...pickWords(words),
      replaces: null,
      source: null,
      approvedBy: null,
      createdAt: new Date().toISOString(),
      endedAt: null,
      ...structuredClone(over),
      projectId,
      sourceId,
    };
    this.lessons.unshift(lesson);
    return bare(lesson);
  }

  /** Ends the live lesson that another one takes the place of. */
  private replaceLesson(projectId: string, id: string | null, by: string): void {
    const old = this.lessonsOf(projectId, 'live').find((l) => l.id === id);
    if (!old) return;
    // Held lessons that were to replace the old one now replace the new one, so a later yes leaves one in force.
    for (const l of this.lessonsOf(projectId, 'held')) if (l.replaces === id && l.id !== by) l.replaces = by;
    Object.assign(old, { status: 'replaced', endedAt: new Date().toISOString() });
  }

  async listLessons(ownerId: string, projectId: string): Promise<Lesson[]> {
    return this.owns(ownerId, projectId) ? this.lessonsOf(projectId).map(bare) : [];
  }

  async liveLessons(projectId: string): Promise<Lesson[]> {
    return this.lessonsOf(projectId, 'live').map(bare);
  }

  async addLesson(ownerId: string, projectId: string, words: LessonWords, link: LinkedRepo, repo: LessonRepo, by: string | null): Promise<Lesson | 'full' | 'moved' | null> {
    if (!this.owns(ownerId, projectId)) return null;
    if (!linkedTo(this.projects.get(projectId)?.github, link)) return 'moved';
    if (this.lessonsOf(projectId, 'live').length >= MAX_LIVE_LESSONS) return 'full';
    return this.newLesson(projectId, words, { status: 'live', repo, approvedBy: by });
  }

  private lets(projectId: string, teacher: Teacher): boolean {
    return linkedTo(this.projects.get(projectId)?.github, teacher) && letsTeach(this.settingsOf(projectId), teacher);
  }

  async claimAnswer(projectId: string, sourceId: number, teacher: Teacher): Promise<boolean> {
    if (!this.lets(projectId, teacher)) return false;
    if (this.settingsOf(projectId).auto.length === 0 && this.lessonsOf(projectId, 'held').length >= MAX_HELD_LESSONS) return false;
    const cutoff = Date.now() - LESSON_KEEP_DAYS * 86_400_000;
    for (const [key, at] of this.answersRead) if (at <= cutoff) this.answersRead.delete(key);
    const key = `${projectId} ${sourceId}`;
    if (this.answersRead.has(key)) return false;
    this.answersRead.set(key, Date.now());
    return true;
  }

  async teachLesson(projectId: string, taught: TaughtLesson, teacher: Teacher): Promise<Lesson | 'seen' | 'full' | null> {
    if (!this.lets(projectId, teacher)) return null;
    if (this.lessonsOf(projectId).some((l) => l.sourceId === taught.source.id)) return 'seen';
    const live = this.lessonsOf(projectId, 'live');
    // It may have been replaced while the model was reading, so this follows it to the one in force now.
    let replaces = taught.replaces;
    while (replaces && !live.some((l) => l.id === replaces)) {
      replaces = this.lessonsOf(projectId).find((l) => l.replaces === replaces && (l.status === 'live' || l.status === 'replaced'))?.id ?? null;
    }
    const room = live.length - (replaces ? 1 : 0) < MAX_LIVE_LESSONS;
    // The model never read words that came later, so those are replaced only on the owner's yes.
    const auto = room && this.settingsOf(projectId).auto.includes(taught.kind) && replaces === taught.replaces;
    if (!auto && this.lessonsOf(projectId, 'held').length >= MAX_HELD_LESSONS) return 'full';
    const { id, ...source } = taught.source;
    const lesson = this.newLesson(projectId, taught, { status: auto ? 'live' : 'held', replaces, source, repo: taught.repo, approvedBy: auto ? 'auto' : null }, id);
    if (auto) this.replaceLesson(projectId, replaces, lesson.id);
    return lesson;
  }

  async answerLesson(ownerId: string, projectId: string, id: string, answer: LessonAnswer, repo: LessonRepo | null, by: string | null): Promise<Lesson | 'full' | null> {
    const row = this.owns(ownerId, projectId) ? this.lessonsOf(projectId, 'held').find((l) => l.id === id) : undefined;
    if (!row) return null;
    if (answer.answer === 'no') return bare(Object.assign(row, { status: 'refused', endedAt: new Date().toISOString() }));
    const live = this.lessonsOf(projectId, 'live');
    if (live.length - (live.some((l) => l.id === row.replaces) ? 1 : 0) >= MAX_LIVE_LESSONS) return 'full';
    this.replaceLesson(projectId, row.replaces, id);
    Object.assign(row, { status: 'live', approvedBy: by }, answer.answer === 'amend' ? { ...pickWords(answer.words), repo: repoAfterEdit(row.repo, repo) } : {});
    if (answer.answer === 'auto') {
      const settings = this.settingsOf(projectId);
      this.memory.set(projectId, { ...settings, auto: [...new Set([...settings.auto, row.kind])] });
    }
    return bare(row);
  }

  async editLesson(ownerId: string, projectId: string, id: string, words: LessonWords, repo: LessonRepo | null, by: string | null): Promise<Lesson | null> {
    const old = this.owns(ownerId, projectId) ? this.lessonsOf(projectId, 'live').find((l) => l.id === id) : undefined;
    if (!old) return null;
    const lesson = this.newLesson(projectId, words, { status: 'live', replaces: id, source: old.source, repo: repoAfterEdit(old.repo, repo), approvedBy: by });
    this.replaceLesson(projectId, id, lesson.id);
    return lesson;
  }

  async deleteLesson(ownerId: string, projectId: string, id: string): Promise<boolean> {
    const gone = this.owns(ownerId, projectId) ? this.lessonsOf(projectId).find((l) => l.id === id) : undefined;
    if (!gone) return false;
    this.lessons = this.lessons.filter((l) => l.id !== id);
    // The history closes up around it, so an older lesson still leads to the one in force.
    for (const l of this.lessons) if (l.replaces === id) l.replaces = l.status === 'held' ? null : gone.replaces;
    return true;
  }

  private settingsOf(projectId: string): MemorySettings {
    return structuredClone(this.memory.get(projectId) ?? DEFAULT_MEMORY_SETTINGS);
  }

  async memorySettings(projectId: string): Promise<MemorySettings> {
    return this.settingsOf(projectId);
  }

  async setMemorySettings(ownerId: string, projectId: string, settings: MemorySettings): Promise<boolean> {
    if (!this.owns(ownerId, projectId)) return false;
    this.memory.set(projectId, structuredClone(settings));
    return true;
  }

  async findUser(issuer: string, subject: string): Promise<User | null> {
    return this.users.get(`${issuer} ${subject}`) ?? null;
  }

  async eraseUser(userId: string): Promise<boolean> {
    const key = [...this.users].find(([, u]) => u.id === userId)?.[0];
    if (key === undefined) return false;
    this.users.delete(key);
    this.credits.delete(userId);
    this.tickets = this.tickets.filter((t) => t.userId !== userId);
    for (const t of this.tickets) if (t.answeredBy === userId) t.answeredBy = undefined;
    for (const [id, p] of [...this.projects]) {
      if (p.ownerId !== userId) continue;
      this.dropProject(id);
    }
    return true;
  }

  async useAccountDataToken(jti: string, keepSeconds: number): Promise<boolean> {
    const cutoff = Date.now() - keepSeconds * 1000;
    for (const [id, at] of this.usedTokens) if (at <= cutoff) this.usedTokens.delete(id);
    if (this.usedTokens.has(jti)) return false;
    this.usedTokens.set(jti, Date.now());
    return true;
  }
}

type TicketRow = SupportTicket & {
  userId: string;
  answeredBy?: string;
  notifiedAt?: number;
  notifyAfter?: number;
  notifyTries: number;
  notifyRefused?: boolean;
};

/** The customer's fields by name, so the inbox's own never reach them or their export. */
const toTicket = (t: TicketRow): SupportTicket => ({
  id: t.id,
  topic: t.topic,
  message: t.message,
  projectId: t.projectId,
  state: t.state,
  answer: t.answer,
  createdAt: t.createdAt,
  dueAt: t.dueAt,
  answeredAt: t.answeredAt,
  closedAt: t.closedAt,
});

const pickWords = ({ kind, text, path }: LessonWords): LessonWords => ({ kind, text, path });

function bare({ projectId: _, sourceId: __, ...lesson }: Lesson & { projectId: string; sourceId: number | null }): Lesson {
  return structuredClone(lesson);
}

function strip({ ownerId: _, github: __, posthog: ___, keys: ____, ai: _____, slack: ______, aiInstructions: _______, ...project }: ProjectRow): Project {
  return { ...project };
}

function slotKey(projectId: string, module: string, kind: 'served' | 'promoted' | 'first', version: string): string {
  return `${projectId}\0${module}\0${kind}\0${version}`;
}

function stamp(entry: AuditEntry, actor: Actor, projectId: string): HistoryEntry & { projectId: string } {
  return { ...entry, byUser: actor.userId, actor: actor.kind, client: actor.client, projectId };
}
