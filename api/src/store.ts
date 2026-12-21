import type { ModuleRecord, RegistryRecord } from '../../src/index.js';

export interface User {
  id: string;
  email: string | null;
  name: string | null;
}

export interface Identity {
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
}

export interface Project {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export type AuditAction = 'create' | 'draft' | 'promote' | 'rollback' | 'rollout' | 'patch';

export interface AuditEntry {
  module: string;
  at: string;
  action: AuditAction;
  from: string | null;
  to: string | null;
  by: string | null;
}

export type ActorKind = 'app' | 'cli' | 'mcp' | 'deploy' | 'github';

export interface Actor {
  kind: ActorKind;
  userId: string | null;
  client: string | null;
}

export interface HistoryEntry extends AuditEntry {
  byUser: string | null;
  actor: ActorKind;
  client: string | null;
}

/** A request for history older than the plan keeps online. Days are YYYY-MM-DD. */
export interface NewArchiveRequest {
  requestedBy: string | null;
  fromDay: string;
  toDay: string;
  dueAt: string;
}

export interface ArchiveRequest extends NewArchiveRequest {
  id: string;
  createdAt: string;
  status: 'open' | 'done';
}

/** The repository a project is connected to through the GitHub app. */
export interface GithubLink {
  installationId: number;
  /** owner/name, or null while the person still has to pick a repository. */
  repo: string | null;
}

/** The PostHog project a project writes its flags to. The key stays sealed in the store. */
export interface PosthogStored {
  region: 'eu' | 'us';
  projectId: number;
  sealedKey: string;
}

/** A project's AI review setting: the quality picked and the customer's own Anthropic key, sealed. No key means free credits. */
export interface AiStored {
  quality: 'fast' | 'balanced' | 'best';
  sealedKey: string | null;
}

/** Free AI credits a person used in one month, given as its first day (YYYY-MM-01, UTC). */
export interface AiCreditMonth {
  month: string;
  used: number;
}

/** A read key fetches records. A deploy key also changes modules, for CI. */
export type KeyKind = 'read' | 'deploy';

export interface KeyOwner {
  projectId: string;
  ownerId: string;
}

/** A module as stored. The same shape as a Versimo record, without the history. */
export type StoredModule = Omit<ModuleRecord, 'history' | '$schema'>;

/** One of a module's slots whose version has not changed for long enough. */
export interface StaleSlot {
  module: string;
  slot: 'last' | 'current' | 'next';
  version: string;
  at: string;
}

/**
 * Everything the API keeps. Every call that takes an owner id only sees that
 * owner's projects, so one person can never read or change another's.
 */
export interface Store {
  upsertUser(identity: Identity): Promise<User>;
  listProjects(ownerId: string): Promise<Project[]>;
  createProject(ownerId: string, name: string): Promise<Project>;
  /** Null when the project does not exist or belongs to someone else. */
  getProject(ownerId: string, projectId: string): Promise<Project | null>;
  renameProject(ownerId: string, projectId: string, name: string): Promise<Project | null>;
  deleteProject(ownerId: string, projectId: string): Promise<boolean>;
  /** Null when the project is not connected, does not exist or belongs to someone else. */
  getGithub(ownerId: string, projectId: string): Promise<GithubLink | null>;
  /** Connects or, with null, disconnects a repository. False when the project is not the owner's. */
  setGithub(ownerId: string, projectId: string, link: GithubLink | null): Promise<boolean>;
  /** Ids of every project connected to this repository through this installation. */
  projectsForRepo(installationId: number, repo: string): Promise<string[]>;
  /** Disconnects every project from an installation that was removed. Returns how many. */
  clearInstallation(installationId: number): Promise<number>;
  /** Null when the project has no PostHog, does not exist or belongs to someone else. */
  getPosthog(ownerId: string, projectId: string): Promise<PosthogStored | null>;
  /** Connects or, with null, disconnects PostHog. False when the project is not the owner's. */
  setPosthog(ownerId: string, projectId: string, link: PosthogStored | null): Promise<boolean>;
  /** Null when AI review is not set up for the project, it does not exist or belongs to someone else. */
  getAi(ownerId: string, projectId: string): Promise<AiStored | null>;
  /** Saves or, with null, removes the AI setting. False when the project is not the owner's. */
  setAi(ownerId: string, projectId: string, link: AiStored | null): Promise<boolean>;
  /** The AI setting and owner of a project the GitHub webhook found by its repository. Null when it has none. */
  aiForProject(projectId: string): Promise<(AiStored & { ownerId: string }) | null>;
  /**
   * Takes one free credit and reserves `units` of the day's cap, in one step: false when the person has
   * used `perPerson` this month or the reservation would pass `dayCap`.
   */
  takeAiCredit(ownerId: string, month: string, perPerson: number, day: string, units: number, dayCap: number): Promise<boolean>;
  /** Gives back a person's credit whose call failed. */
  returnAiCredit(ownerId: string, month: string): Promise<void>;
  /** Corrects the day's count by `change` once a call's real cost is known. */
  settleAiUnits(day: string, change: number): Promise<void>;
  listAiCredits(ownerId: string): Promise<AiCreditMonth[]>;
  /** Whether the project has a key of this kind. Null when the project does not exist or belongs to someone else. */
  hasKey(ownerId: string, projectId: string, kind: KeyKind): Promise<boolean | null>;
  /** Stores the hash of a new key or, with null, removes it. False when the project is not the owner's. */
  setKey(ownerId: string, projectId: string, kind: KeyKind, hash: string | null): Promise<boolean>;
  /** The project whose key of this kind has this hash, or null. */
  projectForKey(kind: KeyKind, hash: string): Promise<KeyOwner | null>;
  listModules(projectId: string): Promise<StoredModule[]>;
  /** Adds a module and its create entry. False when the slug is taken. */
  createModule(projectId: string, module: StoredModule, entry: AuditEntry, actor: Actor): Promise<boolean>;
  /**
   * Reads the module, applies `change` and writes the result and the new
   * history entries in one transaction. Null when the module does not exist.
   */
  updateModule(
    projectId: string,
    module: string,
    change: (record: StoredModule) => { record: StoredModule; entries: AuditEntry[] },
    actor: Actor,
  ): Promise<StoredModule | null>;
  /** The project's module registry, or null when none was saved. */
  getRegistry(projectId: string): Promise<RegistryRecord | null>;
  /** Saves the registry, replacing any earlier one. */
  setRegistry(projectId: string, record: RegistryRecord): Promise<void>;
  listHistory(projectId: string, limit: number): Promise<HistoryEntry[]>;
  servedSince(projectId: string, module: string, version: string): Promise<string | null>;
  /**
   * Slots whose version has not changed for at least `days`. `current` and `next` are dated from the latest entry
   * that set them, `last` from the latest promote that moved it there. A slot with no such entry (a `last` given at
   * create time, or an import) is dated from the module's earliest entry.
   */
  staleSlots(projectId: string, days: number, now?: Date): Promise<StaleSlot[]>;
  createArchiveRequest(projectId: string, request: NewArchiveRequest): Promise<ArchiveRequest>;
  listArchiveRequests(projectId: string, limit: number): Promise<ArchiveRequest[]>;
  /**
   * Records that the account session ended, once per logout token id, and drops records older than
   * keepSeconds. False when that token id was already recorded.
   */
  endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean>;
  sessionEnded(sid: string): Promise<boolean>;
  /** The person this issuer knows by this subject, or null when they never signed in or were erased. */
  findUser(issuer: string, subject: string): Promise<User | null>;
  /** Removes the person with their projects, modules, history and requests. False when there was no such person. */
  eraseUser(userId: string): Promise<boolean>;
  /**
   * Records that an account data token was used, once per token id, and drops records older than keepSeconds.
   * False when that token id was already recorded.
   */
  useAccountDataToken(jti: string, keepSeconds: number): Promise<boolean>;
}
