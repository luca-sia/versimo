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

interface ProjectRow extends Project {
  ownerId: string;
  github?: GithubLink | null;
  posthog?: PosthogStored | null;
  ai?: AiStored | null;
  keys?: Partial<Record<KeyKind, string | null>>;
}

/** An in-memory Store for tests and local runs. Same rules as the Postgres one. */
export class MemoryStore implements Store {
  private users = new Map<string, User>();
  private projects = new Map<string, ProjectRow>();
  private modules = new Map<string, Map<string, StoredModule>>();
  private registries = new Map<string, RegistryRecord>();
  private history: (HistoryEntry & { projectId: string })[] = [];
  private archive: (ArchiveRequest & { projectId: string })[] = [];
  private ended = new Map<string, { sid: string; at: number }>();
  private usedTokens = new Map<string, number>();
  private credits = new Map<string, Map<string, number>>();
  private creditDays = new Map<string, number>();
  private ids = 0;

  private id(): string {
    this.ids += 1;
    return `00000000-0000-4000-8000-${String(this.ids).padStart(12, '0')}`;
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

  async createProject(ownerId: string, name: string): Promise<Project> {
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
    this.projects.delete(projectId);
    this.modules.delete(projectId);
    this.registries.delete(projectId);
    this.history = this.history.filter((h) => h.projectId !== projectId);
    this.archive = this.archive.filter((a) => a.projectId !== projectId);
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
    this.history.push(stamp(entry, actor, projectId));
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
    for (const entry of entries) this.history.push(stamp(entry, actor, projectId));
    return { ...record };
  }

  async getRegistry(projectId: string): Promise<RegistryRecord | null> {
    const found = this.registries.get(projectId);
    return found ? structuredClone(found) : null;
  }

  async setRegistry(projectId: string, record: RegistryRecord): Promise<void> {
    // Postgres refuses an unknown project through the foreign key, so this does too.
    if (!this.projects.has(projectId)) throw new Error(`No project ${projectId}`);
    this.registries.set(projectId, structuredClone(record));
  }

  async listHistory(projectId: string, limit: number): Promise<HistoryEntry[]> {
    return this.history
      .filter((h) => h.projectId === projectId)
      .slice(-limit)
      .reverse()
      .map(({ projectId: _, ...entry }) => entry);
  }

  async servedSince(projectId: string, module: string, version: string): Promise<string | null> {
    const found = this.history.filter((h) => h.projectId === projectId && h.module === module && h.to === version && h.action !== 'rollout');
    return found.at(-1)?.at ?? null;
  }

  async staleSlots(projectId: string, days: number, now = new Date()): Promise<StaleSlot[]> {
    const cutoff = now.getTime() - days * 86_400_000;
    const out: StaleSlot[] = [];
    const modules = [...(this.modules.get(projectId)?.values() ?? [])].sort((a, b) => a.module.localeCompare(b.module));
    for (const m of modules) {
      for (const slot of ['last', 'current', 'next'] as const) {
        const version = m[slot];
        if (!version) continue;
        const mine = this.history.filter((h) => h.projectId === projectId && h.module === m.module);
        // `last` only ever gets its version through a promote, which writes from = that version.
        const found =
          mine
            .filter((h) => h.action !== 'rollout' && (slot === 'last' ? h.action === 'promote' && h.from === version : h.to === version))
            .at(-1) ?? mine[0];
        if (found && Date.parse(found.at) <= cutoff) out.push({ module: m.module, slot, version, at: found.at });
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

  async endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean> {
    const cutoff = Date.now() - keepSeconds * 1000;
    for (const [id, row] of this.ended) if (row.at <= cutoff) this.ended.delete(id);
    if (this.ended.has(jti)) return false;
    this.ended.set(jti, { sid, at: Date.now() });
    return true;
  }

  async sessionEnded(sid: string): Promise<boolean> {
    return [...this.ended.values()].some((row) => row.sid === sid);
  }

  async findUser(issuer: string, subject: string): Promise<User | null> {
    return this.users.get(`${issuer} ${subject}`) ?? null;
  }

  async eraseUser(userId: string): Promise<boolean> {
    const key = [...this.users].find(([, u]) => u.id === userId)?.[0];
    if (key === undefined) return false;
    this.users.delete(key);
    this.credits.delete(userId);
    for (const [id, p] of [...this.projects]) {
      if (p.ownerId !== userId) continue;
      this.projects.delete(id);
      this.modules.delete(id);
      this.registries.delete(id);
      this.history = this.history.filter((h) => h.projectId !== id);
      this.archive = this.archive.filter((a) => a.projectId !== id);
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

function strip({ ownerId: _, github: __, posthog: ___, keys: ____, ai: _____, ...project }: ProjectRow): Project {
  return { ...project };
}

function stamp(entry: AuditEntry, actor: Actor, projectId: string): HistoryEntry & { projectId: string } {
  return { ...entry, byUser: actor.userId, actor: actor.kind, client: actor.client, projectId };
}
