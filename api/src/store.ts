import type { Lesson, LessonAnswer, LessonRepo, LessonWords, MemorySettings, TaughtLesson, Teacher } from './lessons.js';
import type { ChangeFields, ModuleRecord, RegistryRecord } from '../../src/index.js';
import type { ClaimedIssueReport, IssueForwardRules } from './issue-forward.js';
import type { IssueReport, IssueReportLimits, IssueReportResult } from './issue-reports.js';
import type {
  InboxTicket,
  NewSupportTicket,
  SupportNotice,
  SupportNoticeRules,
  SupportTicket,
  SupportTicketLimits,
  SupportTicketResult,
} from './support-tickets.js';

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

export type AuditAction = 'create' | 'draft' | 'promote' | 'rollback' | 'rollout' | 'patch' | 'registry';

/** One holder whose pinned version a registry save changed. Null means no pin. */
export interface PinChange {
  holder: string;
  from: string | null;
  to: string | null;
}

/** What a registry save adds to its history line: the change fields it carried and the pins it changed. */
export interface AuditDetail {
  change: ChangeFields;
  pins: PinChange[];
}

export interface AuditEntry {
  module: string;
  at: string;
  action: AuditAction;
  from: string | null;
  to: string | null;
  by: string | null;
  /** Only a registry save has one. */
  detail?: AuditDetail | null;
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

/** An open request with its project, for the device that answers from the NAS archive. */
export interface OpenArchiveRequest extends ArchiveRequest {
  projectId: string;
}

/** The last request of a page, so the next page starts after it. */
export interface ArchiveRequestCursor {
  dueAt: string;
  createdAt: string;
  id: string;
}

/** A history row as kept in the NAS archive. The by name is left out, change fields are kept as written, and a reason is free text. */
export interface ArchivedHistoryEntry {
  id: string;
  module: string;
  at: string;
  action: AuditAction;
  from: string | null;
  to: string | null;
  byUser: string | null;
  actor: ActorKind;
  client: string | null;
  /** Only a registry save has one. Left out of the row when there is none, so older bundles keep their hashes. */
  detail?: AuditDetail;
}

/** A history row already moved into the archive, as recorded in the database. */
export interface ArchivedHistoryRef {
  id: string;
  day: string;
}

/** The repository a project is connected to through the GitHub app. */
/** A link that has a repository. */
export type LinkedRepo = GithubLink & { repo: string };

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

/** A module as stored. The same shape as a Versimo record, without the history, plus its never-stale exemption. */
export type StoredModule = Omit<ModuleRecord, 'history' | '$schema'> & {
  /** Keep this module out of the stale records report. It stays in last, current and next. */
  neverStale: boolean;
  /** Why the module is never stale, shown on its detail. Null unless neverStale. */
  neverStaleReason: string | null;
};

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
  /** Creates a project only when the owner has fewer than `limit` projects, in one step. Null at the limit. */
  createProject(ownerId: string, name: string, limit: number): Promise<Project | null>;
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
  /** The sealed Slack webhook URL. Null when the project has none, does not exist or belongs to someone else. */
  getSlack(ownerId: string, projectId: string): Promise<string | null>;
  /** The project's AI review instructions. Null when none, the project does not exist or belongs to someone else. */
  getAiInstructions(ownerId: string, projectId: string): Promise<string | null>;
  /** Saves, or with null removes, the instructions. False when the project is not the owner's. */
  setAiInstructions(ownerId: string, projectId: string, text: string | null): Promise<boolean>;
  /** The same text by project id alone, for a review that no person is signed in for. */
  aiInstructionsForProject(projectId: string): Promise<string | null>;
  /** Every lesson of the project, newest first. Empty when the project is not the owner's. */
  listLessons(ownerId: string, projectId: string): Promise<Lesson[]>;
  /** The lessons in force, for a review that no person is signed in for. Deletes those past their 90 days. */
  liveLessons(projectId: string): Promise<Lesson[]>;
  /**
   * Saves what the owner typed in, in force at once. `link` is the repository that was linked when GitHub said
   * `repo` about it, and it answers `moved` when the project is linked to another one, or none, by now. Null when
   * the project is not the owner's.
   */
  addLesson(ownerId: string, projectId: string, words: LessonWords, link: LinkedRepo, repo: LessonRepo, by: string | null): Promise<Lesson | 'full' | 'moved' | null>;
  /**
   * Marks a reply as sent to a model. False when nobody should pay for it: it was sent before, the owner does not
   * let this person teach, the repository is no longer linked, or there is no room for another lesson.
   */
  claimAnswer(projectId: string, sourceId: number, teacher: Teacher): Promise<boolean>;
  /**
   * Saves what a review comment taught: held for an answer, or in force when its kind is on auto. `seen` when
   * the comment taught before, `full` when there is no room. Null when the project is gone, or the owner stopped this
   * person from teaching or unlinked the repository since: both are checked in the same step as the save.
   */
  teachLesson(projectId: string, taught: TaughtLesson, teacher: Teacher): Promise<Lesson | 'seen' | 'full' | null>;
  /** Answers a held lesson. Null when there is no such held lesson in the owner's project. */
  answerLesson(ownerId: string, projectId: string, id: string, answer: LessonAnswer, repo: LessonRepo | null, by: string | null): Promise<Lesson | 'full' | null>;
  /** Puts new words in force in place of a live lesson, which stays as history. Null when there is no such live lesson. */
  editLesson(ownerId: string, projectId: string, id: string, words: LessonWords, repo: LessonRepo | null, by: string | null): Promise<Lesson | null>;
  /** Deletes a lesson at once, whatever its status. False when there is none. */
  deleteLesson(ownerId: string, projectId: string, id: string): Promise<boolean>;
  /** The memory's settings by project id alone. */
  memorySettings(projectId: string): Promise<MemorySettings>;
  /** False when the project is not the owner's. */
  setMemorySettings(ownerId: string, projectId: string, settings: MemorySettings): Promise<boolean>;
  /** Saves or, with null, removes the webhook. False when the project is not the owner's. */
  setSlack(ownerId: string, projectId: string, sealedUrl: string | null): Promise<boolean>;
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
  /**
   * Saves the registry, replacing any earlier one. With `history`, its entry is written in the same
   * transaction. `detail` works out the entry's detail from the registry it replaces, read inside that
   * transaction with the project locked, so overlapping saves each log the pins they really changed.
   */
  setRegistry(
    projectId: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void>;
  /** One plan's record (plan-<plan id>), or null when none was saved. */
  getPlanRecord(projectId: string, plan: string): Promise<RegistryRecord | null>;
  /** The plan ids that have a record in the project, in name order. */
  listPlanRecords(projectId: string): Promise<string[]>;
  /**
   * Saves one plan's record, replacing any earlier one. With `history`, its entry is written in the same
   * transaction, as for a registry save.
   */
  setPlanRecord(
    projectId: string,
    plan: string,
    record: RegistryRecord,
    history?: { entry: AuditEntry; actor: Actor; detail?: (before: RegistryRecord | null) => AuditDetail },
  ): Promise<void>;
  listHistory(projectId: string, limit: number): Promise<HistoryEntry[]>;
  /** The module's latest rollback still online, however many lines have followed it. */
  lastRollback(projectId: string, module: string): Promise<HistoryEntry | null>;
  servedSince(projectId: string, module: string, version: string): Promise<string | null>;
  /** Every project id, for the nightly archive and other whole-database jobs. */
  listProjectIds(): Promise<string[]>;
  /** History entries older than `before`, oldest first, with their ids and without names. */
  listHistoryBefore(projectId: string, before: string, limit: number): Promise<ArchivedHistoryEntry[]>;
  /** History entries between two days inclusive, oldest first, with their ids and without names. */
  listHistoryInDays(projectId: string, fromDay: string, toDay: string): Promise<ArchivedHistoryEntry[]>;
  /** Deletes the named history rows of one project. Returns how many were deleted. */
  deleteHistory(projectId: string, ids: string[]): Promise<number>;
  /**
   * Records the named history rows as archived and deletes them from online history in one
   * transaction. Returns how many were deleted; throws and keeps both tables unchanged when
   * fewer rows than named were online.
   */
  archiveHistory(projectId: string, rows: { id: string; at: string }[]): Promise<number>;
  /** History rows already recorded as archived, optionally only days between fromDay and toDay inclusive. */
  archivedHistory(projectId: string, fromDay?: string, toDay?: string): Promise<ArchivedHistoryRef[]>;
  /**
   * Slots whose version has not changed for at least `days`. `current` and `next` are dated from the latest entry
   * that set them, `last` from the latest promote that moved it there. A slot with no such entry (a `last` given at
   * create time, or an import) is dated from the module's earliest entry.
   */
  staleSlots(projectId: string, days: number, now?: Date): Promise<StaleSlot[]>;
  createArchiveRequest(projectId: string, request: NewArchiveRequest): Promise<ArchiveRequest>;
  listArchiveRequests(projectId: string, limit: number): Promise<ArchiveRequest[]>;
  /** The archive id this database is bound to, or null before history has been moved. */
  archiveBinding(): Promise<string | null>;
  /** Binds the database to an archive id. False when a different archive id is already bound. */
  bindArchive(archiveId: string): Promise<boolean>;
  /** Open archive requests across all projects, earliest due first, optionally after a cursor. */
  listOpenArchiveRequests(limit: number, after?: ArchiveRequestCursor): Promise<OpenArchiveRequest[]>;
  /** Marks one open archive request done. False when it is missing or already done. */
  completeArchiveRequest(id: string): Promise<boolean>;
  /** Runs `run` while holding the one archive lock. Does not run it, or wait, when another device holds it. */
  withArchiveLock<T>(run: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
  /** Projects deleted or erased, whose files must not stay in the archive. */
  listErasedProjects(): Promise<string[]>;
  /**
   * Records that the account session ended, once per logout token id, and drops records older than
   * keepSeconds. False when that token id was already recorded.
   */
  endSession(sid: string, jti: string, keepSeconds: number): Promise<boolean>;
  /** True when the person still exists and the account session, if named, has not ended. */
  sessionActive(userId: string, sid?: string): Promise<boolean>;
  /** The person this issuer knows by this subject, or null when they never signed in or were erased. */
  findUser(issuer: string, subject: string): Promise<User | null>;
  /** Removes the person with their projects, modules, history, requests and support tickets. False when there was no such person. */
  eraseUser(userId: string): Promise<boolean>;
  /**
   * Records that an account data token was used, once per token id, and drops records older than keepSeconds.
   * False when that token id was already recorded.
   */
  useAccountDataToken(jti: string, keepSeconds: number): Promise<boolean>;
  /**
   * Saves an issue chat report unless its sender or the day is full, in one step, and deletes reports older
   * than `keepDays`. Never waits for another save: it answers `busy` instead. `sender` is a hash, forgotten
   * after `keepSenderSeconds`. A report past `forwardPerSender` is saved but never sent on.
   */
  addIssueReport(report: IssueReport & { sender: string }, limits: IssueReportLimits, now?: Date): Promise<IssueReportResult>;
  /**
   * Takes the oldest report still to be sent on and holds it back from other callers for `retrySeconds`.
   * Null when there is none, the day's limit is reached, or another caller is taking one.
   */
  claimIssueReport(rules: IssueForwardRules, now?: Date): Promise<ClaimedIssueReport | null>;
  /** Records that a claimed report arrived, or that it will never be taken. */
  settleIssueReport(id: string, outcome: 'sent' | 'refused', now?: Date): Promise<void>;
  /**
   * Saves a ticket unless the project is not the person's or a limit is full, in one step, so two at once cannot
   * pass a limit. The day's limit is counted back from `createdAt`. Also deletes everybody's tickets closed more
   * than `keepDays` before it.
   */
  addSupportTicket(userId: string, ticket: NewSupportTicket, limits: SupportTicketLimits): Promise<SupportTicketResult>;
  /** The person's own tickets, newest first. */
  listSupportTickets(userId: string, limit: number): Promise<SupportTicket[]>;
  /** Null when there is no such ticket or it is someone else's. */
  getSupportTicket(userId: string, id: string): Promise<SupportTicket | null>;
  /** Closes it, or leaves a closed one unchanged. Null when there is no such ticket or it is someone else's. */
  closeSupportTicket(userId: string, id: string, now?: Date): Promise<SupportTicket | null>;
  /** Everybody's open tickets that need a person, earliest due first. For staff only. */
  listSupportInbox(limit: number): Promise<InboxTicket[]>;
  /**
   * Saves the answer of an open ticket that needs a person, in one step, so only one of two answers is kept.
   * `not_open` when it is answered or closed. Null when there is no such ticket or it needs no person.
   */
  answerSupportTicket(id: string, answer: string, staffId: string, now?: Date): Promise<InboxTicket | 'not_open' | null>;
  /**
   * Takes the oldest open ticket that needs a person and is not yet told, and holds it back from other callers
   * for `retrySeconds`. Null when there is none.
   */
  claimSupportNotice(rules: SupportNoticeRules, now?: Date): Promise<SupportNotice | null>;
  /** Records that a claimed notice arrived, or that it will never be taken. */
  settleSupportNotice(id: string, outcome: 'sent' | 'refused', now?: Date): Promise<void>;
}
