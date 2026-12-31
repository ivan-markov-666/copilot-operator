/**
 * Everything the web UI can do, in one service.
 *
 * The runner itself does not know it is being driven from a browser. This service supplies
 * the three things that differ from the terminal: where approvals come from (a pending list
 * the UI resolves), where events go (the bus, streamed as SSE), and how a run is stopped
 * (an AbortController per session).
 */
import { pageModelFor, sameModel } from '../transport/modelMatch.js';
import { Injectable } from '@nestjs/common';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { readFile as readFileText } from 'node:fs/promises';
import { LocatorFailures, type LocatorFailure } from '../session/locatorFailures.js';
import { chatbotFile } from '../session/chatbotFile.js';
import { CHAT_LOCATOR_KEYS, locatorPrompt, pickerFailureKey, pickerKeyOf, resolveChatLocators, resolvePickerLocators, type ChatLocatorKey, type PickerFailureKey, type PickerLocatorKey } from '../transport/locators.js';
import { LocatorMissing, type LocatorCheck } from '../transport/copilotTransport.js';
import { isStepKey, stepKey, stepPrompt } from '../transport/chatSteps.js';
import { basename, join, resolve } from 'node:path';
import { chosenHome, defaultHome, installLayout } from '../config/layout.js';
import { chooseHome, homeRefusal, movedFrom } from '../config/home.js';

import { SessionStore, DEFAULT_VCS, DEFAULT_REVIEW, readStoreJson, StoreFileUnusable, writeFileAtomically } from '../session/store.js';
import { carriesOn, checkItems, emptyQueue, holdsChat, itemTitle, mergeItems, nextStep, rebaseEdit, parkAfterMs, parkedAnswerFrom, skippedBecause, statusOfTask, waitsByHand, MAX_PARK_AFTER_SEC, PARKED_WORDS, type Queue, type QueueBusy, type QueueItem, type QueueStatus } from '../queue/queue.js';
import { branchStart, madeFromRemote, makeQueueBranch, refreshQueueBranch } from '../queue/queueBranch.js';
import { EventBus } from '../session/events.js';
import type {
  Session,
  Task,
  ParkedKind,
  Level2Preset,
  PendingApproval,
  SessionEvent,
  ModelCatalogue,
  ReviewSettings,
  TaskReview,
  TaskRunGroup,
  VersionControl,
} from '../session/model.js';
import { isContinuable, parkedOver, INSTRUCTION_CHARS_CEILING, instructionLimit, tooLongProblem, newId, withProblemAt, type Acting, type Actor, type HandoffCard, type HandoffOutcome, type KerriganHow, type PlanMode, type RetryChoice, type TaskPlan } from '../session/model.js';
import { handoffOutcomeOf, handoffResultMessage } from '../orchestrator/handoff.js';
import { runSession, queuedToRun, failedWhileOpening, pickerOptions, type CardHandle, type PlanAnswer, type QuestionAnswer } from '../orchestrator/taskRunner.js';
import { Hold, WaitsFor } from '../orchestrator/hold.js';
import { ANSWER_MOVES_NOTHING, chosenAnswer, chosenSaid } from '../orchestrator/chosenAnswers.js';
import { exportFileName, exportMachine, writeAttemptRecord } from '../session/exports.js';
import { suggestRunName } from '../session/runName.js';
import { buildStory, type Story } from '../session/story.js';
import { buildTaskExchange } from '../session/taskExchange.js';
import { chatNotice } from '../session/chatNotice.js';
import { runRules } from '../config/runRules.js';
import { kerriganBrief, kerriganFileName, kerriganPersona, type KerriganFacts } from '../plan/kerrigan.js';
import { branchChanges, gitCounts, workspaceCommit, workspaceGit, workspaceGitVersions, type GitArea } from '../session/workspaceGit.js';
import { chatCode } from '../transport/chatSession.js';
import { type PlanCheck } from '../plan/schema.js';

/** The folders the operator works in: the default new sessions start on, and the rest by name. */
/** The longest name a conversation or a session may be given (2026-10-26). */
export const MAX_SESSION_NAME = 120;

/** A skill (2026-10-21): instructions for a kind of task, sent with the message it is chosen for. */
/** `forKerrigan` (2026-11-12): its phases, its result and what it needs from the person, for Kerrigan; may be empty. */
export type Skill = { name: string; description: string; text: string; projectDir: string; forKerrigan: string };
/*
 * Its instructions have no limit of their own (operator, 2026-10-25: "remove the limit; say how many characters there
 * are instead"): the message they go with is held to Settings' `limits.maxMessageChars` like every other — longer, its
 * beginning goes as text and the whole of it attached.
 */
export const MAX_SKILL_DESCRIPTION = 300;
/** What a skill says for Kerrigan is short (2026-11-12): its phases, its result, what it needs. */
export const MAX_SKILL_FOR_KERRIGAN = 3000;
export const MAX_SKILLS = 50;
/** What follows `/` at the start of a message: lowercase letters, digits and hyphens, 2 to 40 of them. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;

/** One project as Settings show it: its folder, whether it is a repository and on which branch, and its level 2. */
export type ProjectEntry = {
  name: string;
  rootDir: string;
  repoOk: boolean;
  repoProblem?: string;
  /** The branch checked out there now; 'HEAD' when it is on none (a detached HEAD). Absent outside a repository. */
  branch?: string;
  /** What the operator wrote about the project, for Kerrigan. */
  level2: string;
  /** For reference only: nothing in it may change while the bot works (see `vcs/referenceGuard.ts`). */
  readOnly: boolean;
};

/** A project of Settings as the workbench's tree shows it. */
export type WorkspaceProject = WorkspaceInfo & { readOnly: boolean; active: boolean };
export type ProjectDefault = ProjectEntry & { others: ProjectEntry[] };

/**
 * A settings file or a policy lock that cannot be used: answered 409 with its own message on every route
 * (see `server.ts`), so a start passes it on rather than answering it as a start that did not happen.
 */
function unusableConfig(e: unknown): boolean {
  return e instanceof SettingsUnusableError || e instanceof PolicyLockUnusableError;
}

/** `20261013-102231` from an ISO time, in this machine's time as the file's contents are, for a file name. */
function fileStamp(iso: string): string {
  return localTime(iso).replace(/[-:]/g, '').replace(/\..*$/, '').replace(' ', '-');
}

/** Windows paths: case and the slash direction do not make two folders. */
function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return a.trim() !== '' && norm(a) === norm(b);
}

/** Why a queue's task waits to carry on, in its own chat, at the queue's next run (2026-11-18). */
const CARRIES_ON_AFTER = (what: string): string => `${what}; it carries on from where it stopped, in its own chat, when the queue is run again`;

/** A card answered after it went: by Kerrigan, another tab, or its work having ended (2026-11-18). */
export const CARD_GONE = 'That card is not waiting any more: it was answered, or its work ended.';
/** A card pressed as the queue sets its task aside (second bug hunt, 2026-11-19). */
/**
 * A set-aside task whose chat went on past it (second bug hunt, 2026-11-19): a message written there since. Answered, the
 * older message ran again after the newer one, in the same conversation, where "Continue" carries on only the last.
 */
export const PARKED_PASSED = 'The conversation has gone on past this task in its chat (a message was written there since), so its answer cannot carry it on: Stop it here, and say what it still needs in a new message in its chat.';
export const SET_ASIDE_NOW = "The queue has just set this task aside, as it waited for you: answer it on the queue's page, where it waits now.";
/** "Run this and the rest" where the run may not go on unasked: said, and the card kept (2026-11-18). */
/** How long a task of the queue waits for a sign-in Copilot asks for: as long as it takes, a week (2026-11-19). */
export const QUEUE_SIGN_IN_WAIT_SEC = 7 * 24 * 3600;
/** Said when "Sign in to Copilot" is pressed while a run's own window waits for the sign-in (2026-11-19). */
export const SIGN_IN_IN_THE_RUNS_WINDOW = 'The Copilot window the work opened is waiting for you to sign in: sign in there — it may be behind this one — and the work goes on by itself.';
/** Said when a set-aside task's card is pressed after the queue let go of it (2026-11-19). */
export const PARKED_RELEASED = 'Its card is closed now: "Continue" under its message carries it on in its own chat.';
/** Said when "Continue" is pressed on a message answered on its card in the queue (2026-11-19). */
export const PARKED_ALREADY_ANSWERED =
  'This card was answered already, on another page: the queue carries the task on with that answer. To stop it, use Stop on the queue\'s page.';
/** Why a message never sent was ended when the next one was written (live test 2026-11-23). */
export const NEVER_SENT_SUPERSEDED = 'Never sent: the next message was written instead.';
export const PARKED_ANSWERED ="This message was answered on its card, and the queue carries it on with that answer: at the queue's next turn, or when the queue is run.";
export const RUN_ALL_REFUSED = (why: string): string => `"Run this and the rest" cannot be given here — ${why} Nothing was run: "Run" runs this step.`;

/** Whether a folder is another, or inside it: Windows paths, as `sameFolder` reads them. */
function folderInside(inner: string, outer: string): boolean {
  const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return inner.trim() !== '' && outer.trim() !== '' && (norm(inner) === norm(outer) || norm(inner).startsWith(`${norm(outer)}\\`));
}
import { saveWorkspaceFile, workspaceFile, workspaceFiles, workspaceInfo, workspaceRaw, type WorkspaceInfo } from '../session/workspace.js';
import { searchWorkspace, type SearchOptions, type SearchResult } from '../session/workspaceSearch.js';
import { restoreCheckpoint } from '../session/checkpoint.js';
import { readInterruption } from '../session/interruption.js';
import { baseRefOf, commitInterrupted, nextAttemptBranch, repoDirOf, trackedRepoOf, sessionBranchName } from '../vcs/taskVcs.js';
import { branchExists, changedFilesBetween, fileAt, git, repoUnusableReason, type ChangedFile } from '../vcs/git.js';
import { makeAuthorizer, type StepAuthorizer } from '../exec/authorizer.js';
import type { PolicyDecision } from '../exec/policy.js';
import { pickFolder, type FolderPick } from './folderPicker.js';
import { findEdgeUsingProfile, profileHolder } from '../transport/profileLock.js';
import { assessIsolation, readIsolationSignals } from '../exec/isolation.js';
import { unattendedBlock, unattendedPrecondition, type PolicyConfig } from '../exec/policy.js';
import { createTransport, type ChatTransport } from '../transport/chatTransport.js';
import { composeHandoff } from '../session/handoff.js';
import { appendRunLog, appendSessionLog, readRunLog, type RunLogEntry, type RunLogType } from '../session/runLog.js';
import { StartFailures, failureReport, refOf, type StartFailureRef, type StartStage } from '../session/startFailure.js';
import { formatTerminal, localTime, terminalLines, terminalLogFile } from '../log/terminal.js';
import { redactSecrets } from '../exec/redaction.js';
import { workingDirFor, isWorkingDirProblem } from '../exec/workDir.js';
import { contractConflictsWithFixes, type ContractConflict, type ContractTree } from '../orchestrator/contract.js';
import { checkRefusalForOperator, lineRefusal } from '../orchestrator/taskRunner.js';
import { preferredShell } from '../exec/shells.js';
import { sessionRoots } from '../exec/confinement.js';
import { dirtyPolicy } from '../vcs/snapshot.js';
import { runVcsPreflight, type RunVcsGroup } from '../vcs/runPreflight.js';
import { inputSettings, normalisePatterns } from '../vcs/inputs.js';
import { createNewBranch, planNewBranch, putBackAside, setAsideUncommitted, type NewBranchPlan, type NewBranchResult } from '../vcs/newBranch.js';
import { commitAsOperator, identityOf, pushAsOperator, setIdentity, stageFiles, TrustedHooks, type GitOp, type HookChoice } from '../vcs/operatorGit.js';
import { askpassProgram, closePasswordWindows } from '../vcs/remoteAuth.js';
import { planApprovedMessage, planReviseMessage } from '../orchestrator/planMode.js';
import { leadPlanApproved, leadPlanRevise } from '../orchestrator/leadRunner.js';
import { coveredByArtifacts } from '../vcs/artifacts.js';
import { botVersion } from '../config/version.js';
import { exportFileName as homeExportName, exportPlan, exportSizes, writeExport } from '../config/exportHome.js';
import type { Writable } from 'node:stream';
import { settingsOf, SettingsUnusableError } from './settings.js';
import { PolicyLockUnusableError } from '../config/lockedPolicy.js';
import type { ResolvedConfig } from '../config/schema.js';
import { LiveSettings, mergedChange, type LiveChange } from '../config/live.js';

/**
 * A run in progress. `mode` is mutable on purpose: the operator can decide, in the middle of
 * a run, that they have seen enough and the rest should not stop for them. Nothing else about
 * the run changes, and the deny list keeps applying either way, because that gate is in the
 * policy and runs before anyone is asked.
 */
type Running = {
  controller: AbortController;
  startedAt: string;
  mode: 'confirm' | 'unattended';
  /** The policy this run started under, so "run the rest without asking" can be judged against it. */
  policy: PolicyConfig;
  /** "Pause" and "Continue" on the chat: see `Hold`. */
  hold: Hold;
  /** The run's settings, which take what is saved while it goes on (2026-11-03). See `config/live.ts`. */
  live: LiveSettings;
};

/**
 * The rules each step of a run is judged by, from its settings: at the start, and again when a save changes them while
 * it goes on (2026-11-03). The mode is not among them: it is the start's, and "run the rest without asking" changes it.
 */
function stepRules(cfg: ResolvedConfig): Omit<PolicyConfig, 'mode'> {
  return {
    denyPatterns: cfg.execution.denyPatterns,
    allowedPrograms: cfg.execution.allowedPrograms,
    isolation: cfg.execution.isolation,
    lockedToConfirm: cfg.policyLock?.maxMode === 'confirm',
    networkFetch: cfg.execution.networkFetch,
    platformAccess: cfg.execution.questions === 'agree' ? 'allow' : 'ask',
    readOnlyPrograms: cfg.execution.readOnlyPrograms,
    runWithoutAsking: cfg.execution.runWithoutAsking,
    scripts: cfg.execution.scripts,
    writtenScripts: cfg.execution.writtenScripts,
    rulesIgnored: !!cfg.execution.rulesIgnored,
  };
}

/** What a save from Settings did to the work going on: what each run took at once, and what waits. */
export type SettingsSaved = { ok: true; running: number } & LiveChange;

/**
 * Something waiting for the operator. `resolvePlan`: a plan waiting for approval, answered with the
 * operator's note; the plain `resolve` reaches it too — a stop, the end of the run, "run the rest without
 * asking" — and is read as stop, stop and approve.
 */
type Waiting = {
  approval: PendingApproval;
  resolve: (d: PolicyDecision) => void;
  resolvePlan?: (a: { decision: 'approve' | 'revise' | 'stop'; note?: string; by?: 'kerrigan' }) => void;
  /** The lead's question (two chats): the operator's answer — or Kerrigan's in their place (2026-11-12) —, or a stop. */
  resolveAnswer?: (a: { answer: string; ran?: boolean; outcome?: HandoffOutcome; chosen?: string[]; written?: string; by?: 'kerrigan' } | 'stop') => void;
  /** A subtask that failed for a technical reason (two chats, 2026-10-25): what the operator chose for it, or a stop. */
  resolveRetry?: (choice: RetryChoice | 'stop') => void;
};

/** The languages of the page, by their names in English: the language Kerrigan writes to the person in (2026-11-12). */
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  bg: 'Bulgarian',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  ja: 'Japanese',
  ko: 'Korean',
  pt: 'Portuguese',
  ar: 'Arabic',
};

/** Who has the browser profile: a conversation's run, a read of the model list, or the sign-in. */
type BrowserHolder = { kind: 'run'; sessionId: string } | { kind: 'models' } | { kind: 'login' } | { kind: 'locators' };

/** Who is asking for the browser, so a refusal can be said in terms of what they pressed. */
type BrowserAsk = BrowserHolder;

/**
 * The answer to a start: started, or why not — with the failure on record when it did not, so the page
 * can offer what happened as a file (see `session/startFailure.ts`).
 */
export type StartReply = { started: boolean; reason?: string; failure?: StartFailureRef };

/** How one finished run went, counted over the tasks that were queued when it started. */
export type RunTally = {
  ran: number;
  failed: number;
  /**
   * Tasks the operator stopped (`aborted`): not failures. Counted with the failures, a session stopped in a
   * batch was recorded "failed" and could stop the batch as a broken chain (live run 2026-10-03).
   */
  stopped?: number;
  /** Tasks that never started, because the chain stopped or the operator did. */
  leftQueued: number;
  failedTitles: string[];
  /** Set when the run itself threw, rather than a task inside it failing. */
  error?: string;
  /** Whether the queue stopped because the operator asked it to hold between tasks. */
  paused?: boolean;
  /** Why the session was refused at its turn before anything of it ran (see `RunDeps.vcsGate`); its tasks stay queued. */
  refused?: string;
};

/**
 * What starting again from one task would do, before anybody agrees to it.
 *
 * A re-run of a single task is already possible and is not this. This is the question people
 * actually ask after a failure in the middle of a run of nine tasks: put the code back to
 * before the one that broke, and do that one and everything after it again — including the
 * tasks that never got their turn and the sessions that were never reached.
 *
 * It is a preview for the same reason `restore` is: it moves a repository and it re-queues
 * finished work, and both of those are things somebody should see written down first.
 */
export type RestartPlan = {
  ok: boolean;
  problem?: string;
  /** The run the task belonged to, when it belonged to one. */
  runId?: string;
  runStartedAt?: string;
  /** The task everything starts again from. */
  from: { sessionId: string; sessionName: string; taskId: string; title: string; status: Task['status'] };
  /** Every task that would be queued again, in the order they would run. */
  tasks: Array<{
    sessionId: string;
    sessionName: string;
    taskId: string;
    title: string;
    status: Task['status'];
    /** Already queued, so it is re-run by being left alone rather than by being reset. */
    alreadyQueued: boolean;
  }>;
  /** The sessions those tasks belong to, in the order the run had them. */
  sessions: Array<{ id: string; name: string; tasks: number }>;
  /**
   * One per repository among them: what going back would do to it.
   *
   * Several sessions usually share one repository, and then there is one entry here. When they
   * do not, each is taken back to before the earliest of its own affected tasks, which is the
   * same rule applied per repository rather than a rule about the first one only.
   */
  restores: Array<{
    repoDir: string;
    ok: boolean;
    problem?: string;
    forTask: string;
    baseCommit?: string;
    branchName?: string;
    leftBehind: string[];
    keptOn?: string;
    /**
     * Later sessions of the run in the same repository that the restart moves onto a new branch (see
     * `rerunFromRestore`), each with its own commits that stay on the branch it leaves. Listed apart from
     * `leftBehind`, which holds only the first session's line; a commit is named once.
     */
    laterSessions?: Array<{ sessionName: string; branch: string; commits: string[] }>;
  }>;
  /**
   * How the original run was started, which is how this one will be unless told otherwise. A run
   * with no record of its own — `cop run` from the terminal, or one from before runs were recorded —
   * is `confirm`.
   */
  mode: 'confirm' | 'unattended';
  /**
   * Why this machine would refuse the run unattended now, when `mode` says it was: isolation no
   * longer accepted here, a policy lock added since. `restartFrom` refuses that run before anything
   * moves; the dialog offers it step by step instead, which is always allowed, and says why.
   */
  unattendedRefused?: string;
  onFailure: 'stop' | 'continue';
  /** A session it would run is set aside on the Sessions page: refused before anything moves, whatever is asked. */
  inactive?: boolean;
};

const INACTIVE_REASON = 'the session is inactive; make it active on the Sessions page to run it';

/** A session the store already holds that a plan would create all over again. */
export type PlanDuplicate = { name: string; sessionId: string; createdAt: string; tasks: number };

/** A checked plan, plus what importing it would duplicate. */
export type PlanCheckResult = PlanCheck & { duplicates: PlanDuplicate[] };

/**
 * One task, with the session it belongs to, for the registry page. The registry is the one
 * place that answers "what has run, what is running and what is next" across every session,
 * so it carries the session's identity on every row rather than making the page join them.
 */
export type RegistryEntry = {
  sessionId: string;
  sessionName: string;
  sessionStatus: Session['status'];
  sessionRunning: boolean;
  /** Whether the session is one chain (a failed task stops the rest) or independent tasks. */
  sessionOnFailure: 'stop' | 'continue';
  /** Where the session sat in the last run that selected it, so a continuation keeps that order. */
  sessionRunOrder?: number;
  chatUrl?: string;
  taskId: string;
  title: string;
  status: Task['status'];
  /** 1-based position in the session's task list, which is also the order they run in. */
  position: number;
  /** 1-based position among the session's still-queued tasks; absent once it has started. */
  queuePosition?: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  iterations: number;
  summary?: string;
  reason?: string;
  runId?: string;
  /** The press of a start button this task ran under, once it has run. */
  runGroup?: TaskRunGroup;
  /** What an independent review concluded, in the short form a row has space for. */
  review?: { verdict: TaskReview['verdict']; findings: number; stepsRun: number };
  /** How many instructions the model declared it could not follow as written. */
  deviations?: number;
  /** How many review findings the model disputed. */
  disputes?: number;
  /** The task must not change files. */
  readOnly?: boolean;
  /** The paths the task may change; absent means anywhere. */
  scope?: string[];
  stopCode?: Task['stopCode'];
  /** The setting whose limit ended the attempt, when one did. See `TaskLimit`. */
  limit?: Task['limit'];
  /** "Continue" can carry it on where it stopped, in its chat and on its branch. See `isContinuable`. */
  continuable?: boolean;
  /** This attempt's branch, the commit its work was put in, and why nothing was, for "Continue" to say. */
  branch?: string;
  commit?: string;
  vcsProblem?: string;
  /** The session is set aside (`Session.active` false): its tasks are not offered to run. */
  sessionInactive?: boolean;
  /** How many times the runner ran it again in a fresh chat after it blocked, on its own, in the run of its latest attempt. */
  autoRetries?: number;
  /** Which attempt the row describes. 1 unless the task has been run again. */
  attempt?: number;
  /**
   * The attempts that came before this one, oldest first.
   *
   * On the row rather than a click away, because the question a re-run raises is always the
   * same one — what happened the last time, and why did it not work — and the register is
   * where a re-run is started from. Each attempt keeps its own run folder, so the log of the
   * attempt that failed is still there to be read next to the one that replaced it.
   */
  attempts?: Array<{
    attempt: number;
    status: Task['status'];
    startedAt?: string;
    finishedAt?: string;
    durationMs?: number;
    iterations: number;
    summary?: string;
    reason?: string;
    runId?: string;
    branch?: string;
    /** How many files that attempt's commit changed; absent when it committed nothing. */
    changedFiles?: number;
  }>;
  /** How many files this attempt's commit changed; absent when it committed nothing. */
  changedFiles?: number;
  /** Aborted because the bot itself stopped under it, and not continued yet. */
  interrupted?: boolean;
};

/**
 * Why the browser cannot be had now, said in terms of what was pressed. The sentences a start, a
 * batch and the model picker gave before there was one rule for all three are kept where they still
 * apply, so the page reads as it did.
 */
function browserRefusal(held: BrowserHolder, ask: BrowserAsk): string {
  const modelsWhileRunning = 'A session is running and it is using the browser profile. Stop it first, then read the models.';
  const loginWhileBusy = 'The browser profile is in use right now. Sign in once the run, or the reading of the models, has finished.';
  // The sign-in window holds the profile until the operator has signed in and it closes.
  if (held.kind === 'login') {
    return ask.kind === 'login'
      ? 'The sign-in window is already open. Finish signing in there.'
      : 'the sign-in window is open and has the browser profile; finish signing in first';
  }
  if (ask.kind === 'login') return loginWhileBusy;
  // "Check the locators" (2026-11-17) holds the browser for the moment it looks.
  if (held.kind === 'locators') {
    return ask.kind === 'locators'
      ? 'The locators are already being checked.'
      : "the chat's locators are being checked in the browser; start this once that has finished";
  }
  if (ask.kind === 'locators') return 'The browser profile is in use right now (a run, or a reading of the models). Check the locators once it has finished.';
  if (held.kind === 'models') {
    return ask.kind === 'models'
      ? 'The model list is already being read.'
      : 'the model list is being read from the chat, which has the browser; start this once it has finished';
  }
  // A conversation running.
  if (ask.kind === 'models') return modelsWhileRunning;
  return ask.sessionId === held.sessionId
    ? 'already running'
    : 'another conversation is running, and the browser takes one run at a time; start this one once it has finished';
}

/** What the Git view said about the project's hooks: none of them (`skip`), or these run although flagged, each as shown then. */
function hookChoiceOf(input: { hooks?: unknown; trust?: unknown }): HookChoice {
  const trust = Array.isArray(input.trust)
    ? input.trust
        .filter((t): t is { path: string; sha: string } => !!t && typeof (t as { path?: unknown }).path === 'string' && typeof (t as { sha?: unknown }).sha === 'string')
        .slice(0, 100)
        .map((t) => ({ path: t.path, sha: t.sha }))
    : [];
  return { hooks: input.hooks === 'skip' ? 'skip' : 'auto', ...(trust.length > 0 ? { trust } : {}) };
}

/** A folder as compared: absolute, forward slashes, no trailing slash, and case folded as Windows does. */
function normaliseDir(dir: string): string {
  if (!dir.trim()) return '';
  return resolve(dir.trim()).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Whether two folders, as `normaliseDir` gives them, are one folder or one is inside the other. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

@Injectable()
export class OperatorService {
  /** Where this install keeps its prompts and its records. See `config/layout.ts`. */
  readonly layout = installLayout();
  readonly projectRoot = this.layout.projectRoot;
  readonly dataDir = this.layout.dataDir;
  /** The chat's locators that found nothing, the last time for each (2026-11-17): the banner's and Settings' red fields. */
  readonly locatorFailures = new LocatorFailures(join(this.layout.dataDir, 'locator-failures.json'));
  readonly settings = settingsOf(this.layout);
  readonly store = new SessionStore(this.dataDir, join(this.layout.promptsDir, 'level1.md'));
  readonly bus = new EventBus();
  /** Starts that did not get as far as a first task, for the page to show and offer as a file. */
  readonly startFailures = new StartFailures();

  private readonly running = new Map<string, Running>();
  /**
   * Who is at work in each session's message now, as its runner says it (2026-10-22: "show clearly who works"):
   * for `activity`, which every page asks on a timer and answers from memory. Gone when the message ends.
   */
  private readonly acting = new Map<string, Acting>();
  /**
   * How the last message ended (2026-10-23: the tab reads "Done", "Error" and the like when the work stops, for an
   * operator in another window): a worker's subtask is not the message.
   */
  private lastOutcome: { status: string; at: string; sessionId: string; byOperator?: boolean } | null = null;
  /**
   * The runs the operator stopped: their Stop, "Stop the queue", Stop or "Abort task" on a card (bug hunt 2026-11-18).
   * Only such a stop is theirs and says nothing at the end ("Done" is not shown); a window closed past the times it is
   * opened again, a conversation lost, the program closed, are said.
   */
  private readonly stoppedByOperator = new Set<string>();
  /**
   * Whether a conversation's latest message ended by the operator's own Stop, by its session: read by the queue, which
   * only that stops (2026-11-19: a conversation lost, which ends a message stopped so that "Continue" is offered,
   * stopped the whole queue left running).
   */
  private readonly endedByOperator = new Map<string, boolean>();
  /** Where Git asks the operator for a password now, in its own window (2026-10-26): the step waits for it. */
  private readonly passwordAsked = new Map<string, string>();
  /**
   * Where the Copilot window of a run waits for the operator to sign in (2026-11-19): said on the tab and in the chat,
   * and "Sign in to Copilot" points to that window rather than refusing because of it.
   */
  private readonly signInAsked = new Map<string, string>();
  /** A reading of Copilot's page — the models, "Check the locators" — waits for the operator to sign in (2026-11-19). */
  private readingSignIn = false;
  private readonly followsActing = this.bus.subscribe('*', (e) => {
    if (e.type === 'acting' && e.data) this.acting.set(e.sessionId, e.data as Acting);
    // A chat locator that found nothing (2026-11-17): kept for the banner and Settings.
    else if (e.type === 'browser:locator-missing' && e.data) this.recordLocatorFailure(e.data);
    else if (e.type === 'browser:locator-found' && e.data) this.locatorFound(e.data);
    else if (e.type === 'browser:models-read' || e.type === 'browser:model-selected') this.pickerWorked(e.type, e.data as Record<string, unknown> | undefined);
    else if (e.type === 'browser:chat-named' || e.type === 'browser:attached' || e.type === 'browser:locator-worked-around') this.chatPartWorked(e.type.slice('browser:'.length), e.data as Record<string, unknown> | undefined);
    else if (e.type === 'browser:sign-in-required' || e.type === 'browser:verification-required') {
      // The Copilot window waits for the operator to sign in, or to show a person is there: not counted (2026-10-29).
      this.holdOf(e.sessionId)?.waitFor(`${e.type}:${e.sessionId}`);
      if (e.type === 'browser:sign-in-required') this.signInAsked.set(e.sessionId, e.at);
    } else if (e.type === 'browser:signed-in' || e.type === 'browser:verification-cleared') {
      this.holdOf(e.sessionId)?.waited(`${e.type === 'browser:signed-in' ? 'browser:sign-in-required' : 'browser:verification-required'}:${e.sessionId}`);
      if (e.type === 'browser:signed-in') this.signInAsked.delete(e.sessionId);
    } else if (e.type === 'password-window') {
      const open = (e.data as { open?: unknown; id?: unknown } | undefined)?.open === true;
      if (open) this.passwordAsked.set(e.sessionId, e.at);
      else this.passwordAsked.delete(e.sessionId);
      // Git's own window waits for the operator's password: not counted either (2026-10-29).
      if (open) this.holdOf(e.sessionId)?.waitFor(`pw:${e.sessionId}`);
      else this.holdOf(e.sessionId)?.waited(`pw:${e.sessionId}`);
      // In the queue, a password nobody types sets the task aside, as an unanswered card does (2026-10-26).
      if (open) {
        const step = Number((e.data as { id?: unknown } | undefined)?.id) || 0;
        this.parkLater({ id: `pw-${e.sessionId}`, sessionId: e.sessionId, taskId: e.taskId ?? '', stepId: step, description: 'Git asked for a password in its own window', createdAt: e.at }, 'password');
      } else this.unparkLater(`pw:${e.sessionId}`);
    } else if (e.type === 'task-finished') {
      this.acting.delete(e.sessionId);
      this.passwordAsked.delete(e.sessionId);
      this.signInAsked.delete(e.sessionId);
      for (const key of [`pw:${e.sessionId}`, `browser:sign-in-required:${e.sessionId}`, `browser:verification-required:${e.sessionId}`]) this.holdOf(e.sessionId)?.waited(key);
      const status = (e.data as { status?: unknown } | undefined)?.status;
      if (typeof status === 'string' && !this.workerLeads.has(e.sessionId)) {
        const byOperator = status === 'aborted' && this.stoppedByOperator.has(this.runKey(e.sessionId));
        this.lastOutcome = { status, at: e.at, sessionId: e.sessionId, ...(byOperator ? { byOperator: true } : {}) };
        this.endedByOperator.set(e.sessionId, byOperator);
      }
    }
  });
  /**
   * What waits for the operator: every card, by its id. Each one put here starts a wait on its run's clock and its going
   * — answered, set aside, stopped — ends it, so a task's minutes, and its limit, leave out the time it waited
   * (operator, 2026-10-29: "while the bot waits for the user to type something or answer, it must not count").
   */
  private readonly waiting = new WaitsFor<Waiting>((id, w, begins) => {
    const hold = this.holdOf(w.approval.sessionId);
    if (begins) hold?.waitFor(`card:${id}`);
    else hold?.waited(`card:${id}`);
  });
  /** The clock of the run a session's work belongs to: its own, or its lead's for a worker. */
  private holdOf(sessionId: string): Hold | undefined {
    return this.running.get(this.runKey(sessionId))?.hold;
  }
  /**
   * The workers of the two-chat mode, by the session of the lead they work for (2026-10-20); and since 2026-11-12 the
   * chats Kerrigan directs, by her conversation's session, and their workers by their chat. A worker's steps and cards
   * carry its own session's id, while the run, its mode and its Stop are the lead's — or Kerrigan's: they are looked up
   * through this, up the chain.
   */
  private readonly workerLeads = new Map<string, string>();

  /** The session whose run a session's steps belong to: its own, or the one up its chain whose run it is. */
  private runKey(sessionId: string): string {
    let key = sessionId;
    for (let i = 0; i < 4 && !this.running.has(key); i++) {
      const up = this.workerLeads.get(key);
      if (!up) break;
      key = up;
    }
    return this.running.has(key) ? key : sessionId;
  }

  /** Whether a session is this one or below it: its worker, a chat Kerrigan directs, that chat's worker. */
  private under(sessionId: string, top: string): boolean {
    let key = sessionId;
    for (let i = 0; i < 4; i++) {
      if (key === top) return true;
      const up = this.workerLeads.get(key);
      if (!up) return false;
      key = up;
    }
    return false;
  }
  private ready: Promise<void> | null = null;
  /**
   * What has the browser now: one session's run, a batch, or a read of the model list.
   *
   * The Edge profile takes one writer, and every way into a chat window goes through here: a
   * start, a batch, and reading the models. Each used to look only at its own kind — a start
   * refused only while a batch ran, a batch only a second batch — so while one session ran on its
   * own, starting another or a batch of others opened a second window on the same profile, which
   * fails minutes later with a message about a closed browser. The profile lock is no help inside
   * one process: it waves through a lock this process already holds.
   *
   * Taken at the entrance before its first wait, so two presses that arrive together cannot both
   * find it free, and given back when the window it was taken for has closed or the entrance has
   * refused. See `claimBrowser`.
   */
  private browser: BrowserHolder | null = null;
  /**
   * The workbench chat's window, left open when the work on a message has ended (2026-10-19: "when the work on one
   * chat message is done, the browser is not to close, so that if the work goes on with another message it is open
   * already"). Given to the chat's next message, in this conversation or a new one, so it does not open again.
   *
   * Not a claim on the browser (`browser`): nothing is using it. Whatever takes the browser next and is not a message
   * of the chat — a session's run, a batch, signing in, reading the models — closes it first (`closeChatWindow`),
   * since the profile takes one window. The operator closes it with its X whenever they like; that is found when it
   * is next wanted (`keptChatWindow`), and it is closed when the program is.
   */
  private chatWindow: ChatTransport | null = null;

  /**
   * One-time startup work, run lazily on the first request that needs the store.
   *
   * The recovery pass is part of it on purpose: no request should ever see a task still
   * claiming to wait for an approval that died with the previous process.
   */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      await this.store.init();
      const recovered = await this.store.recoverInterrupted();
      for (const r of recovered) {
        this.bus.publish({
          sessionId: r.sessionId,
          taskId: r.taskId,
          type: 'task-recovered',
          level: 'warn',
          message: `"${r.title}" was left unfinished by an earlier run and has been marked aborted`,
        });
        // What it had changed goes onto its branch, and its record into its run folder, as a
        // finished task's would. See `commitInterrupted` and `writeAttemptRecord`.
        await this.settleRecovered(r.sessionId, r.taskId).catch((e: unknown) =>
          console.warn(`[api] could not settle "${r.title}": ${(e as Error).message}`),
        );
      }
      if (recovered.length > 0) {
        console.log(`[api] closed ${recovered.length} task(s) left unfinished by an earlier run`);
      }
    })();
    return this.ready;
  }

  /**
   * Closes the loose ends of one task the previous process left unfinished: commits its work on its
   * branch, says so on the task, and writes the attempt's plan, work and runner into its run folder.
   */
  private async settleRecovered(sessionId: string, taskId: string): Promise<void> {
    const session = await this.store.getSession(sessionId);
    const task = session?.tasks.find((t) => t.id === taskId);
    if (!session || !task) return;
    const vcs = await commitInterrupted(session, task, task.reason ?? 'interrupted', this.bus);
    const cfg = await this.settings.load();
    // Where it had got to, from its run folder, so "Continue" can tell the chat exactly that.
    const interruption = task.runId ? await readInterruption(join(cfg.resolved.runsDir, task.runId)) : null;
    const settled = await this.store.updateSession(sessionId, (s) => {
      const t = s.tasks.find((x) => x.id === taskId);
      if (!t) return;
      if (interruption) t.interruption = interruption;
      if (vcs?.commit) {
        t.vcs = withProblemAt(t.vcs, vcs);
        t.reason = `${t.reason ?? ''} What it had changed is committed on ${vcs.branch} as ${vcs.commit?.slice(0, 8)}.`.trim();
      }
      // The same fixed-shape ending a task the runner finished gets; the steps the bot never
      // reached are the interruption's own record of them.
      t.handoff = composeHandoff(
        t,
        (interruption?.steps ?? [])
          .filter((x) => x.state !== 'finished')
          .map((x) => ({ command: x.command ?? `step ${x.id}`, why: x.state === 'cut' ? 'cut off when the bot stopped' : 'not reached before the bot stopped' })),
      );
    });
    const ended = settled.tasks.find((t) => t.id === taskId);
    if (!ended) return;
    await writeAttemptRecord(settled, ended, cfg.resolved.runsDir, exportMachine(cfg));
  }

  /** Runs the startup work now, so it does not wait for the first request. */
  async bootstrap(): Promise<void> {
    await this.init();
    // At once, not at the queue's first use (2026-11-19): a chat shows a set-aside task's card before the queue is read.
    await this.recoverQueue().catch((e: unknown) => console.error('[queue] could not be recovered at the start:', (e as Error).message));
  }

  // --- level 1 --------------------------------------------------------------------------

  async getLevel1(): Promise<{ content: string }> {
    await this.init();
    return await this.store.getLevel1();
  }

  // --- sessions and tasks ---------------------------------------------------------------

  async listSessions(): Promise<Array<Session & { running: boolean; paused: boolean; pauses?: Array<{ from: string; to?: string }> }>> {
    await this.init();
    const all = await this.store.listSessions();
    // The pauses of the run going on, for the page to take them off the minutes it shows (2026-10-21).
    return all.map((s) => ({ ...s, running: this.running.has(s.id), paused: this.running.get(this.runKey(s.id))?.hold.held ?? false, ...this.pausesOf(s.id) }));
  }

  async getSession(
    id: string,
  ): Promise<(Session & { running: boolean; paused: boolean; pauses?: Array<{ from: string; to?: string }>; pending: PendingApproval[]; runMode?: 'confirm' | 'unattended' }) | null> {
    await this.init();
    const s = await this.store.getSession(id);
    if (!s) return null;
    const pending = [...this.waiting.values()].filter((w) => w.approval.sessionId === id).map((w) => w.approval);
    /*
     * Held or not, as its run is: a chat Kerrigan directs is held with hers (bug hunt 2026-11-18: "Pause" there held her
     * run, `pause` goes up the chain, but the chat read its own id, so the button never said "Continue").
     */
    return { ...s, running: this.running.has(id), paused: this.running.get(this.runKey(id))?.hold.held ?? false, ...this.pausesOf(id), pending, runMode: this.running.get(id)?.mode };
  }

  /** The pauses of the run going on in a session, from "Pause" to "Continue"; none when nothing runs or it was never paused. */
  private pausesOf(id: string): { pauses?: Array<{ from: string; to?: string }> } {
    const pauses = this.running.get(this.runKey(id))?.hold.pauses ?? [];
    return pauses.length > 0 ? { pauses } : {};
  }

  async updateSession(
    id: string,
    patch: {
      name?: string;
      model?: string;
      /** The model set by hand in the Copilot window; see `Session.manualModel`. */
      manualModel?: boolean;
      onFailure?: 'stop' | 'continue';
      conversationGroup?: string;
      projectDir?: string;
      vcs?: Partial<VersionControl>;
      review?: Partial<ReviewSettings>;
      active?: boolean;
      /** Plan mode for this session; empty follows Settings. See `PlanMode`. */
      planMode?: PlanMode | '';
      /** Two chats: the worker's model, or by hand. */
      workerModel?: string;
      workerManualModel?: boolean;
      /** Kerrigan directs: what the person fixed of how her messages run (2026-11-23); see `KerriganHow`. */
      kerriganHow?: KerriganHow;
    },
  ): Promise<Session> {
    await this.init();
    if (patch.active !== undefined && this.running.has(id)) {
      throw new Error('This session is running; its status can be changed once it has stopped.');
    }
    /*
     * A conversation renamed (operator, 2026-10-26: "an option to rename the chats"): any time, working or not — it is
     * what the list calls it. The conversation in Copilot keeps its own name (`Session.chat.name`), which is how the bot
     * finds it again.
     */
    if (patch.name !== undefined && patch.name.trim().length > MAX_SESSION_NAME) throw new Error(`A name can be at most ${MAX_SESSION_NAME} characters.`);
    const updated = await this.store.updateSession(id, (s) => {
      const before = { model: s.model, manualModel: s.manualModel };
      if (patch.name !== undefined) s.name = patch.name.trim() || s.name;
      if (patch.active === true) delete s.active;
      else if (patch.active === false) s.active = false;
      if (patch.onFailure === 'stop' || patch.onFailure === 'continue') s.onFailure = patch.onFailure;
      // An empty string is a real choice here: it means "leave the chat on whatever it is".
      if (patch.model !== undefined) {
        s.model = patch.model.trim() || undefined;
        // Chosen on the session's page: the operator's own word, which outranks Settings.
        s.modelSource = s.model ? 'operator' : undefined;
      }
      if (typeof patch.manualModel === 'boolean') {
        if (patch.manualModel) s.manualModel = true;
        else delete s.manualModel;
      }
      // Another choice of model: what was set by hand in the conversation is not what is asked for any more.
      if ((patch.model !== undefined || typeof patch.manualModel === 'boolean') && (s.model !== before.model || !!s.manualModel !== !!before.manualModel)) {
        delete s.modelByHand;
      }
      // The worker's model (two chats), kept on the lead's session and given to its worker below.
      if (s.lead && (patch.workerModel !== undefined || typeof patch.workerManualModel === 'boolean')) {
        const manual = typeof patch.workerManualModel === 'boolean' ? patch.workerManualModel : !!s.lead.workerManualModel;
        const model = patch.workerModel !== undefined ? patch.workerModel.trim() : (s.lead.workerModel ?? '');
        s.lead = { ...s.lead, workerManualModel: manual || undefined, workerModel: manual ? undefined : model || undefined };
      }
      // Kerrigan's (2026-11-12): the same fields are the model of the chats she sends to — the ones she makes from now on.
      if (s.kerrigan && (patch.workerModel !== undefined || typeof patch.workerManualModel === 'boolean')) {
        const manual = typeof patch.workerManualModel === 'boolean' ? patch.workerManualModel : !!s.kerrigan.chatManualModel;
        const model = patch.workerModel !== undefined ? patch.workerModel.trim() : (s.kerrigan.chatModel ?? '');
        s.kerrigan = { ...(manual ? { chatManualModel: true } : {}), ...(!manual && model ? { chatModel: model } : {}), ...(s.kerrigan.how ? { how: s.kerrigan.how } : {}) };
      }
      /*
       * How her messages run, as the person fixes it (operator, 2026-11-23) — while she works too: read at each message
       * she sends; two chats, at her next new chat.
       */
      if (s.kerrigan && patch.kerriganHow !== undefined) {
        const how = kerriganHowOf(patch.kerriganHow);
        if (how) s.kerrigan = { ...s.kerrigan, how };
        else {
          const { how: _gone, ...rest } = s.kerrigan;
          s.kerrigan = rest;
        }
      }
      // The same for the group: clearing it gives this session its conversation back. It does
      // not move the conversation it is already in; that history is where it is.
      if (patch.conversationGroup !== undefined) s.conversationGroup = patch.conversationGroup.trim() || undefined;
      if (patch.review) {
        // Empty model means "the session's own", which is a real choice and not a missing one.
        const merged = { ...DEFAULT_REVIEW, ...s.review, ...patch.review };
        s.review = { enabled: merged.enabled !== false, model: (merged.model ?? '').trim() };
        if (patch.review.model !== undefined) s.reviewModelSource = s.review.model ? 'operator' : undefined;
      }
      if (patch.projectDir !== undefined) s.projectDir = patch.projectDir.trim();
      if (patch.planMode !== undefined) {
        if (patch.planMode === 'off' || patch.planMode === 'auto' || patch.planMode === 'approve') s.planMode = patch.planMode;
        else delete s.planMode;
      }
      if (patch.vcs) {
        const merged = { ...DEFAULT_VCS, ...s.vcs, ...patch.vcs };
        // A prefix is what makes the bot's branches recognisable in `git branch`, so an empty
        // one is treated as "I did not mean to change this" rather than as a choice.
        merged.branchPrefix = merged.branchPrefix.trim() || DEFAULT_VCS.branchPrefix;
        merged.repoDir = merged.repoDir.trim();
        if (merged.enabled) {
          const reason = repoUnusableReason(merged.repoDir || s.projectDir || '');
          if (reason) throw new Error(reason);
        }
        if (merged.baseBranch !== undefined) merged.baseBranch = merged.baseBranch.trim();
        if (merged.existingBranch !== undefined) merged.existingBranch = merged.existingBranch.trim();
        /*
         * The session page names local branches: a start or a branch changed there is a local one, and
         * the remote the start window chose it from last time no longer applies (see `baseRemote`).
         */
        const pointMoved =
          (patch.vcs.startFrom !== undefined && patch.vcs.startFrom !== s.vcs?.startFrom) ||
          (patch.vcs.baseBranch !== undefined && patch.vcs.baseBranch.trim() !== (s.vcs?.baseBranch ?? '').trim()) ||
          (patch.vcs.existingBranch !== undefined && patch.vcs.existingBranch.trim() !== (s.vcs?.existingBranch ?? '').trim());
        if (pointMoved && patch.vcs.baseRemote === undefined) delete merged.baseRemote;
        if (merged.baseRemote !== undefined && !merged.baseRemote.trim()) delete merged.baseRemote;
        // Only the two known fields, and absent when it says what absent says: reject, asking first.
        const dirty = dirtyPolicy(merged);
        if (dirty.policy === 'reject') delete merged.dirtyWorktree;
        else merged.dirtyWorktree = { policy: dirty.policy, ...(dirty.requireApproval ? {} : { requireApproval: false }) };
        // Input files and artifacts: patterns as the matching reads them, absent when there are none.
        const inputPaths = normalisePatterns(merged.userInputs?.paths ?? []);
        if (inputPaths.length === 0) delete merged.userInputs;
        else {
          merged.userInputs = {
            paths: inputPaths,
            ...(merged.userInputs?.readOnly === false ? { readOnly: false } : {}),
            ...(merged.userInputs?.requireApproval === false ? { requireApproval: false } : {}),
          };
        }
        const artifactPaths = normalisePatterns(merged.artifacts?.paths ?? []);
        if (artifactPaths.length === 0) delete merged.artifacts;
        else merged.artifacts = { paths: artifactPaths };
        // Artifacts are kept out of git; one that covers the input files would keep them out too.
        const hidden = coveredByArtifacts(merged.userInputs?.paths ?? [], artifactPaths);
        if (hidden.length > 0) {
          throw new Error(
            `An artifacts pattern covers the input files ${hidden.map((h) => `"${h}"`).join(', ')}: artifacts are kept out of git, so the inputs would be too. ` +
              'Name only the folders the evidence is written to, not a whole project folder.',
          );
        }
        // New inputs are settled again at the next task: the recorded ones are no longer the whole list.
        if (JSON.stringify(merged.userInputs ?? null) !== JSON.stringify(s.vcs?.userInputs ?? null) && s.vcsStart?.inputs) {
          s.vcsStart = { ...s.vcsStart, inputs: undefined };
        }
        // Only the program marks a name as one of its own branches, and a name changed is not that one.
        const stillOwn = !!s.vcs?.branchNameExact && (merged.branchName ?? '').trim() === (s.vcs.branchName ?? '').trim();
        if (stillOwn) merged.branchNameExact = true;
        else delete merged.branchNameExact;
        /*
         * Where the session starts is fixed at its first run. A new choice clears that record, so
         * the next task to run is cut from what was chosen now; the tasks that already ran keep
         * their own base commits, which is what a re-run of them goes back to.
         */
        const startChanged =
          (merged.startFrom ?? 'head') !== (s.vcs?.startFrom ?? 'head') ||
          (merged.baseBranch || 'main') !== (s.vcs?.baseBranch || 'main') ||
          (merged.existingBranch ?? '') !== (s.vcs?.existingBranch ?? '') ||
          (merged.baseRemote ?? '') !== (s.vcs?.baseRemote ?? '') ||
          (merged.updateFromRemote !== false) !== (s.vcs?.updateFromRemote !== false) ||
          merged.repoDir.toLowerCase() !== (s.vcs?.repoDir ?? '').trim().toLowerCase();
        if (startChanged) {
          s.vcsBaseCommit = undefined;
          s.vcsStart = undefined;
        }
        s.vcs = merged;
      }
    });
    // The worker's model (two chats): given to the worker's session too, which asks again for one chosen by hand.
    const workerId = updated.lead?.workerSessionId;
    if (workerId && (patch.workerModel !== undefined || typeof patch.workerManualModel === 'boolean')) {
      await this.store
        .updateSession(workerId, (w) => {
          w.manualModel = updated.lead?.workerManualModel ? true : undefined;
          w.model = updated.lead?.workerManualModel ? undefined : updated.lead?.workerModel;
          w.modelSource = w.model ? 'operator' : undefined;
          delete w.modelByHand;
        })
        .catch(() => undefined);
    }
    return updated;
  }

  /**
   * A note to the chat about a task (2026-10-14): queued, running or waiting, it goes out with the task's
   * next message — at once, in effect, for a task that is running. See `Task.notes`.
   */
  async addTaskNote(sessionId: string, taskId: string, text: string): Promise<Task> {
    await this.init();
    const limit = instructionLimit(await this.settings.load());
    if (text.trim().length > limit) throw new Error(tooLongProblem('The note', text.trim().length, limit));
    const task = await this.store.addTaskNote(sessionId, taskId, text);
    const running = this.running.has(sessionId) && ['running', 'waiting-approval'].includes(task.status);
    this.bus.publish({ sessionId, taskId, type: 'task-note-added', level: 'info',
      message: running ? 'a note from the operator; it goes to the chat with the next report' : 'a note from the operator; it goes to the chat when the task runs next',
      data: { length: text.trim().length, running } });
    return task;
  }

  /**
   * The story of one attempt, assembled from its run folder: what was sent, what the chat
   * answered, what ran with its output, the review rounds, how it ended. Read while it runs
   * (the page polls) and afterwards; `runId` picks an earlier attempt.
   */
  async taskStory(sessionId: string, taskId: string, runId?: string): Promise<Story | null> {
    const cfg = await this.settings.load();
    const s = await this.store.getSession(sessionId);
    const t = s?.tasks.find((x) => x.id === taskId);
    const chosen = resolveRunId(t, runId);
    if (!t || !chosen) return null;
    const current = chosen === t.runId;
    // An earlier attempt is read with its own record, so the closing summary is that attempt's.
    const attempt = current ? t : (t.attempts ?? []).find((a) => a.runId === chosen);
    const view: Task = current || !attempt ? t : { ...t, ...attempt, status: attempt.status, attempts: undefined };
    const live = current && this.running.has(sessionId) && (t.status === 'running' || t.status === 'waiting-approval');
    return await buildStory(cfg.resolved.runsDir, chosen, view, live);
  }

  /** Files a task produced, so the UI can list reports and downloaded scripts. */
  /**
   * What a task changed in the repository: the files, between the commit it started from and the
   * commit it produced. `runId` picks an earlier attempt. Read from git each time rather than kept
   * on the record, so what is shown is the repository's own account; the record only says which
   * two commits to compare.
   *
   * There is something to show only when version control was on and the task committed: a task
   * that changed nothing, or ran with version control off, left no commit to compare, and the
   * answer says which.
   */
  async taskChanges(
    sessionId: string,
    taskId: string,
    runId?: string,
  ): Promise<{ ok: boolean; problem?: string; repoDir?: string; branch?: string; base?: string; commit?: string; files: ChangedFile[] }> {
    const found = await this.changesOf(sessionId, taskId, runId);
    if ('problem' in found) return { ok: false, problem: found.problem, files: [] };
    const listed = await changedFilesBetween(found.dir, found.base, found.commit);
    if (listed.problem) return { ok: false, problem: `the repository no longer has these commits: ${listed.problem}`, files: [] };
    return { ok: true, repoDir: found.dir, branch: found.branch, base: found.base, commit: found.commit, files: listed.files };
  }

  /**
   * One changed file, before and after, as text. Only a file the task changed can be asked for:
   * the path is checked against that list, so this cannot be used to read anything else in the
   * repository's history. A binary file, or one over 2 MB on either side, is said to be so rather
   * than returned.
   */
  async taskChangeFile(
    sessionId: string,
    taskId: string,
    path: string,
    runId?: string,
  ): Promise<{ path: string; oldPath?: string; status: string; before: string | null; after: string | null; binary: boolean; tooLarge: boolean }> {
    const found = await this.changesOf(sessionId, taskId, runId);
    if ('problem' in found) throw new Error(found.problem);
    const listed = await changedFilesBetween(found.dir, found.base, found.commit);
    const file = listed.files.find((f) => f.path === path);
    if (!file) throw new Error('That file is not one this task changed.');
    const MAX = 2 * 1024 * 1024;
    const before = file.status === 'A' ? { bytes: null, tooLarge: false } : await fileAt(found.dir, found.base, file.oldPath ?? file.path, MAX);
    const after = file.status === 'D' ? { bytes: null, tooLarge: false } : await fileAt(found.dir, found.commit, file.path, MAX);
    // Git's own test for binary: a NUL byte in the first 8000.
    const binary = [before.bytes, after.bytes].some((b) => !!b && b.subarray(0, 8000).includes(0));
    const text = (b: Buffer | null): string | null => (b === null || binary ? null : b.toString('utf8').replace(/^\uFEFF/, ''));
    return {
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      status: file.status,
      before: text(before.bytes),
      after: text(after.bytes),
      binary,
      tooLarge: before.tooLarge || after.tooLarge,
    };
  }

  /** The repository and the two commits a task's changes lie between, or why there are none. */
  private async changesOf(
    sessionId: string,
    taskId: string,
    runId?: string,
  ): Promise<{ dir: string; base: string; commit: string; branch?: string } | { problem: string }> {
    await this.init();
    const session = await this.store.getSession(sessionId);
    const task = session?.tasks.find((t) => t.id === taskId);
    if (!session || !task) return { problem: 'No such task.' };
    const chosen = runId ? resolveRunId(task, runId) : task.runId;
    if (runId && !chosen) return { problem: 'That attempt is not one of this task\'s.' };
    const vcs = !chosen || chosen === task.runId ? task.vcs : (task.attempts ?? []).find((a) => a.runId === chosen)?.vcs;
    if (!vcs?.baseCommit || !vcs.commit) {
      return {
        problem: vcs?.branch
          ? 'This attempt committed nothing, so there are no changes to show.'
          : 'Version control was not on for this attempt, so its changes were not recorded.',
      };
    }
    const dir = repoDirOf(session);
    if (!dir) return { problem: 'The session has no repository folder set.' };
    return { dir, base: vcs.baseCommit, commit: vcs.commit, branch: vcs.branch };
  }

  /**
   * Everything that passed between the bot and Copilot for one task — every message sent, every reply, every
   * command with its whole output — every attempt of it and nothing of the tasks around it (2026-10-18: one JSON per
   * message of the chat). See `taskExchange.ts`.
   */
  async taskExchange(sessionId: string, taskId: string): Promise<{ fileName: string; content: string }> {
    await this.init();
    const session = await this.store.getSession(sessionId);
    const task = session?.tasks.find((t) => t.id === taskId);
    if (!session || !task) throw new Error('No such task.');
    const cfg = await this.settings.load();
    const document = await buildTaskExchange(cfg.resolved.runsDir, session, task);
    // The conversation's code and the message's place in it, then its first words: findable among a day's files.
    const label = `${chatCode(session.id)}-${String(session.tasks.indexOf(task) + 1).padStart(2, '0')}-${task.title}`;
    return { fileName: exportFileName('exchange', label), content: JSON.stringify(document, null, 2) };
  }

  // --- running --------------------------------------------------------------------------

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /**
   * Takes the browser for `ask`, or says why it cannot have it. Synchronous on purpose (see
   * `browser`). What it hands back is what `releaseBrowser` is given, so a release that comes late
   * cannot free a browser somebody else has taken since.
   */
  private claimBrowser(ask: BrowserAsk): { holder: BrowserHolder } | { refused: string } {
    if (this.browser) return { refused: browserRefusal(this.browser, ask) };
    const holder: BrowserHolder = ask.kind === 'run' ? { kind: 'run', sessionId: ask.sessionId } : { kind: ask.kind };
    this.browser = holder;
    return { holder };
  }

  /** Why a run of `sessionId` could not have the browser now, without taking it; null when it could. */
  private browserBusyFor(sessionId: string): string | null {
    return this.browser ? browserRefusal(this.browser, { kind: 'run', sessionId }) : null;
  }

  private releaseBrowser(holder: BrowserHolder): void {
    if (this.browser === holder) this.browser = null;
  }

  /** The window the chat left open, if it is still there; one the operator closed with its X is let go of. */
  private async keptChatWindow(): Promise<ChatTransport | undefined> {
    const window = this.chatWindow;
    if (!window) return undefined;
    if (window.isOpen()) return window;
    this.chatWindow = null;
    await window.close().catch(() => undefined);
    return undefined;
  }

  private keepChatWindow(window: ChatTransport): void {
    // One at a time, as the profile allows: an earlier one still held is closed rather than lost open.
    const earlier = this.chatWindow;
    this.chatWindow = window;
    if (earlier && earlier !== window) void earlier.close().catch(() => undefined);
  }

  /** Closes the window the chat left open, before something else takes the browser. Said on the console. */
  private async closeChatWindow(why: string): Promise<void> {
    const window = this.chatWindow;
    if (!window) return;
    this.chatWindow = null;
    if (window.isOpen()) console.log(`[chat] the window the chat left open is closed: ${why}`);
    await window.close().catch(() => undefined);
  }

  /** The card in the chat's window once the work on a message has ended (see `session/chatNotice.ts`). */
  private async chatWindowNotice(sessionId: string, tally: RunTally): Promise<void> {
    const window = this.chatWindow;
    if (!window?.isOpen()) return;
    const s = await this.store.getSession(sessionId);
    if (!s) return;
    const ids = new Set(s.runGroup?.taskIds ?? []);
    const tasks = s.tasks.filter((t) => ids.has(t.id)).map((t) => ({ title: t.title, status: t.status, reason: t.reason, summary: t.summary }));
    if (tasks.length === 0) return;
    // Refused at its turn, nothing of it began: said as a start that could not happen, not as a stop.
    await window.showNotice(chatNotice(s.lang || 'en', tasks, tally.error ?? tally.refused)).catch(() => undefined);
  }

  /** The program is closing: so is the window the chat left open. */
  async onModuleDestroy(): Promise<void> {
    // The queue's loop lets go; its file still says running, and the next start says what was in flight (`recoverQueue`).
    this.queueClosing = true;
    await this.closeChatWindow('the program is closing');
  }

  /**
   * Starts the session's queued tasks in the background. Returns immediately; progress
   * arrives on the event stream. One run at a time, of this session or any other.
   */
  async start(
    sessionId: string,
    mode: 'confirm' | 'unattended' = 'confirm',
  ): Promise<StartReply> {
    const pressedAt = new Date().toISOString();
    // One conversation at a time is not a policy, it is the browser profile: a second run
    // does not get a second browser, it gets an error about a closed one. Whatever has the
    // browser now — another conversation, a read of the models, the sign-in — the start is refused where
    // the reason can still be read, rather than three minutes later in a stack trace.
    const claim = this.claimBrowser({ kind: 'run', sessionId });
    if ('refused' in claim) return await this.notStarted({ stage: 'refused', message: claim.refused, sessionIds: [sessionId], pressedAt });
    let runId: string | undefined;
    try {
      // Set aside: said first, before the preflight judges a session that will not run.
      if ((await this.store.getSession(sessionId))?.active === false) {
        this.releaseBrowser(claim.holder);
        return await this.notStarted({ stage: 'refused', message: INACTIVE_REASON, sessionIds: [sessionId], pressedAt });
      }
      // Named after what it is a run of.
      const chosenName = await this.suggestRunName([sessionId]);
      const runGroup: TaskRunGroup = { id: newId('r-'), startedAt: new Date().toISOString(), sessions: 1, name: chosenName };
      runId = runGroup.id;
      const before = await this.store.getSession(sessionId);
      const earlyRefusal = !before ? 'no such session' : queuedToRun(before).length === 0 ? 'no queued tasks' : await this.unattendedRefusal(mode, before);
      if (earlyRefusal) {
        this.releaseBrowser(claim.holder);
        // No run log for a session that does not exist: the id is the caller's, and may be anything.
        return await this.notStarted({ stage: 'refused', message: earlyRefusal, sessionIds: [sessionId], pressedAt, ...(before ? { runId } : {}) });
      }
      // Recorded by `beginRun` once the start is accepted, not here: see `recordOnSession`.
      // Version control first, before anything opens the browser: see `vcs/runPreflight.ts`.
      const notReady = await this.runPreflight(runGroup.id, [sessionId]);
      if (notReady) {
        this.releaseBrowser(claim.holder);
        return await this.notStarted({ stage: 'preflight', message: notReady, sessionIds: [sessionId], pressedAt, runId });
      }
      // A message of the chat is given the window the last one left open, while it is still there (see `chatWindow`).
      const chat = before?.kind === 'chat';
      const lent = chat ? await this.keptChatWindow() : undefined;
      const begun = await this.beginRun(sessionId, mode, lent, runGroup, undefined, { recordOnSession: true, pressedAt, chatWindow: chat });
      if (!begun.started) {
        this.releaseBrowser(claim.holder);
        return await this.notStarted({ stage: 'refused', message: begun.reason ?? 'not started', sessionIds: [sessionId], pressedAt, runId });
      }
      // The window closes before the run's promise settles (see `runSession`), so the browser is
      // free again exactly when it is. The chat's stays open, and says in it that the work has ended.
      void begun.done
        .then((tally) => (chat ? this.chatWindowNotice(sessionId, tally) : undefined))
        .catch(() => undefined)
        .finally(() => this.releaseBrowser(claim.holder));
      return { started: true };
    } catch (e) {
      this.releaseBrowser(claim.holder);
      if (unusableConfig(e)) throw e;
      // Said with the error itself, and on record with the console of those moments, rather than as a bare 500.
      console.error('[start] the session could not be started:', (e as Error).stack ?? (e as Error).message);
      return await this.notStarted({ stage: 'error', message: (e as Error).message, sessionIds: [sessionId], pressedAt, runId });
    }
  }

  /**
   * A start that did not happen, put on record (`session/startFailure.ts`) and in the run's log when it
   * had a run, and said on the console, so the terminal shows it as well. `answered`: the reply to the
   * press carries it; false for one found after the start was accepted, which every page then shows.
   */
  private async notStarted(f: {
    stage: StartStage;
    message: string;
    sessionIds: string[];
    pressedAt: string;
    runId?: string;
    answered?: boolean;
  }): Promise<{ started: false; reason: string; failure: StartFailureRef }> {
    const sessions: Array<{ id: string; name: string }> = [];
    for (const id of f.sessionIds) {
      const s = await this.store.getSession(id).catch(() => null);
      sessions.push({ id, name: s?.name ?? id });
    }
    const recorded = this.startFailures.record({
      pressedAt: f.pressedAt,
      stage: f.stage,
      message: f.message,
      ...(f.runId ? { runId: f.runId } : {}),
      sessions,
      answered: f.answered !== false,
    });
    console.warn(`[start] the work did not start (${f.stage}${f.runId ? `, run ${f.runId}` : ''}): ${f.message}`);
    if (f.runId) {
      const cfg = await this.settings.load().catch(() => null);
      if (cfg) {
        await appendRunLog(cfg.resolved.runsDir, f.runId, [
          { at: recorded.at, type: 'start-failed', message: f.message, data: { stage: f.stage, failure: recorded.id, sessions: f.sessionIds } },
        ]).catch(() => undefined);
      }
    }
    return { started: false, reason: f.message, failure: refOf(recorded) };
  }

  /** The starts that did not get as far as a first task, newest first: see `session/startFailure.ts`. */
  recentStartFailures(unansweredOnly: boolean): StartFailureRef[] {
    return this.startFailures.recent({ unansweredOnly }).slice(0, 10).map(refOf);
  }

  /**
   * One of them as a file: what failed and where, the run's record, the sessions' events from the press,
   * and the console lines from the press to a few seconds after — secret-shaped text taken out.
   */
  /**
   * A chat locator that found nothing where the bot needed it (the transport's `locator-missing`, operator 2026-11-17:
   * "a mechanism that detects which locator exactly the bot failed on"): kept as the last one for that locator, for the
   * banner on every page and the field in red in Settings.
   */
  /**
   * A locator said to find nothing, found after all (second bug hunt, 2026-11-19: the box, once a slow sign-in was done):
   * its failure goes — the banner, the red field — unless its locator was changed in Settings since.
   */
  private locatorFound(detail: Record<string, unknown>): void {
    if (typeof detail.key !== 'string' || typeof detail.locator !== 'string') return;
    void this.locatorFailures.dismiss(detail.key, detail.locator).catch(() => undefined);
  }

  /**
   * The model menu read, or a model chosen in it (2026-11-24): its button and its rows found what they are for, so a
   * failure kept for them goes. Not a failure of the templates, which other ways of choosing a model go round.
   */
  private pickerWorked(event: string, detail: Record<string, unknown> | undefined): void {
    if (event === 'models-read' || event === 'browser:models-read') {
      if (!(Number(detail?.count) > 0)) return;
    }
    this.dismissFailuresOf((['button', 'rows'] as PickerLocatorKey[]).map(pickerFailureKey));
  }

  /**
   * A part of the chat that did what it is for (2026-11-24: a file's "uploaded" stayed red in Settings for days after the
   * page took files again): a conversation named, a file attached and seen uploaded, or a locator the bot found another
   * way round. A failure kept for its locators goes: there is nothing for the operator to do.
   */
  private chatPartWorked(event: string, detail: Record<string, unknown> | undefined): void {
    if (event === 'chat-named') this.dismissFailuresOf(['conversationLink', 'chatMore', 'renameItem', 'renameInput', 'renameSave']);
    else if (event === 'attached') this.dismissFailuresOf(detail?.uploaded === true ? ['uploadInput', 'attachment', 'attachmentUploaded'] : []);
    else if (typeof detail?.key === 'string') this.dismissFailuresOf([detail.key]);
  }

  private dismissFailuresOf(keys: string[]): void {
    if (keys.length === 0) return;
    void this.locatorFailures
      .list()
      .then(async (kept) => {
        for (const k of keys) if (kept.some((f) => f.key === k)) await this.locatorFailures.dismiss(k);
      })
      .catch(() => undefined);
  }

  recordLocatorFailure(detail: Record<string, unknown>): void {
    const key = detail.key;
    if (typeof key !== 'string' || !((CHAT_LOCATOR_KEYS as readonly string[]).includes(key) || isStepKey(key) || pickerKeyOf(key)) || typeof detail.locator !== 'string') return;
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
    const html = str(detail.html);
    const picture = str(detail.picture);
    const url = str(detail.url);
    const piece = str(detail.piece);
    const around = str(detail.around);
    void this.locatorFailures
      .record({
        key: key as LocatorFailure['key'],
        ...(str(detail.name) ? { name: str(detail.name) } : {}),
        locator: detail.locator,
        at: new Date().toISOString(),
        why: str(detail.why) ?? '',
        stopped: detail.stopped !== false,
        ...(html ? { html } : {}),
        ...(picture ? { picture } : {}),
        ...(url ? { url } : {}),
        ...(piece ? { piece, ...(around ? { around } : {}) } : {}),
      })
      .catch((e: unknown) => console.error(`[locators] the locator of "${key}" found nothing, and that could not be kept for the banner: ${(e as Error).message}`));
  }

  /**
   * The failures kept, each with whether its locator has been changed in Settings since (then it is no longer the one
   * that found nothing, and the banner and the red go), whether its HTML is there to download, and the text for a
   * chatbot. The files' places are not given out: the HTML is downloaded through the API.
   */
  async listLocatorFailures(): Promise<Array<Omit<LocatorFailure, 'html' | 'picture'> & { html: boolean; changed: boolean; prompt: string }>> {
    const cfg = await this.settings.load();
    const inForce = resolveChatLocators(cfg.copilot.chatLocators).locators;
    const pickerInForce = resolvePickerLocators(cfg.copilot.pickerLocators).locators;
    // A step's (2026-11-17): changed when its locator is, or it is switched off, made not required, or gone.
    const steps = new Map(cfg.copilot.extraSteps.map((s) => [stepKey(s.id), s]));
    return (await this.locatorFailures.list()).map(({ html, picture: _picture, piece: _piece, around: _around, ...f }) => {
      const step = isStepKey(f.key) ? steps.get(f.key) : undefined;
      const picker = pickerKeyOf(f.key);
      return {
        ...f,
        ...(step?.name ? { name: step.name } : {}),
        html: !!html && existsSync(html),
        changed: isStepKey(f.key) ? !step || step.off || step.locator !== f.locator || (f.stopped && !step.must) : picker ? pickerInForce[picker] !== f.locator : inForce[f.key as ChatLocatorKey] !== f.locator,
        prompt: isStepKey(f.key) ? stepPrompt(step ?? { name: f.name ?? '', action: 'click' }, f.locator) : locatorPrompt(f.key as ChatLocatorKey | PickerFailureKey, f.locator),
      };
    });
  }

  /** The page's HTML kept with a failure, to download: only a file in the bot's runs folder. */
  async locatorFailureHtml(key: string): Promise<{ fileName: string; content: string }> {
    const f = await this.locatorFailures.get(key);
    if (!f?.html) throw new Error(`No HTML is kept for the "${key}" locator.`);
    const content = await this.keptFailureFile(key, f.html, 'HTML');
    const stamp = f.at.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    // A step's key holds a colon, which a Windows file name cannot.
    return { fileName: `copilot-page-${key.replace(/[^\w-]/g, '-')}-${stamp}.html`, content };
  }

  /**
   * The one file for a chatbot (operator, 2026-11-18: "everything in one file; the user takes it and sends it to the
   * chat, and that is all"): what to do, the goal, what failed, the old locator, the piece of the page where the element
   * most likely is, the whole page, and how to find it by hand when it is in neither. See `session/chatbotFile.ts`.
   * Made from what is kept, also for a failure kept before the piece was (then without it).
   */
  async locatorFailureChatbotFile(key: string, lang?: string): Promise<{ fileName: string; content: string }> {
    const f = await this.locatorFailures.get(key);
    if (!f) throw new Error(`No failure is kept for the "${key}" locator.`);
    const page = f.html ? await this.keptFailureFile(key, f.html, 'HTML').catch(() => '') : '';
    const piece = f.piece ? await this.keptFailureFile(key, f.piece, 'piece of HTML').catch(() => '') : '';
    const cfg = await this.settings.load();
    const step = isStepKey(f.key) ? cfg.copilot.extraSteps.find((s) => stepKey(s.id) === f.key) : undefined;
    const content = chatbotFile({ failure: f, step, piece, page, ...(lang ? { lang } : {}) });
    const stamp = f.at.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return { fileName: `for-chatbot-${key.replace(/[^\w-]/g, '-')}-${stamp}.txt`, content };
  }

  /** A file kept with a failure, read: only one in the bot's runs folder. */
  private async keptFailureFile(key: string, path: string, what: string): Promise<string> {
    const cfg = await this.settings.load();
    const runs = resolve(cfg.resolved.runsDir);
    const file = resolve(path);
    const inside = relative(runs, file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
      throw new Error(`The ${what} kept for the "${key}" locator is not in the bot's runs folder.`);
    }
    return await readFileText(file, 'utf8').catch(() => {
      throw new Error(`The ${what} kept for the "${key}" locator is gone (${file}).`);
    });
  }

  async startFailureReport(id: string): Promise<{ fileName: string; content: string }> {
    await this.init();
    const f = this.startFailures.get(id);
    if (!f) throw new Error('That failed start is not known to this process (was the bot restarted since?). Its console is still in the terminal log: System → "Download what the terminal showed".');
    const cfg = await this.settings.load();
    const from = new Date(new Date(f.pressedAt).getTime() - 2_000).toISOString();
    const to = new Date(new Date(f.at).getTime() + 5_000).toISOString();
    const events = f.sessions.flatMap((s) => this.bus.recent(s.id)).filter((e) => e.at >= from).sort((a, b) => a.at.localeCompare(b.at));
    const text = failureReport(f, {
      runLog: await readRunLog(cfg.resolved.runsDir, f.runId),
      events,
      terminal: terminalLines({ from, to, max: 2_000 }),
      terminalFile: terminalLogFile(),
      version: botVersion(),
    });
    return { fileName: `copilot-operator-not-started-${fileStamp(f.at)}.txt`, content: redactSecrets(text, cfg.report.redactPatterns) };
  }

  /** What the bot's console showed: the latest lines kept in memory, as a file. See `log/terminal.ts`. */
  /** How much an export of the bot's folder would hold (2026-10-23): its data, and its runs' records. */
  exportSizes(): { data: number; dataFiles: number; runs: number; runsFiles: number } {
    return exportSizes(this.layout);
  }

  /**
   * Everything the bot has kept, as one .zip (operator, 2026-10-23): `data/` — the key and the Edge profile left out,
   * the manifest says why — and `runs/` when asked for.
   */
  /** Written to the download as it goes (2026-11-19): see `writeExport`. Its name first, for the download's header. */
  exportHome(runs: boolean): { fileName: string; write: (out: Writable) => Promise<unknown> } {
    const now = new Date();
    const plan = exportPlan(this.layout, { runs, version: botVersion(), now });
    return { fileName: homeExportName(now), write: (out) => writeExport(plan, out) };
  }

  async terminalReport(): Promise<{ fileName: string; content: string }> {
    const cfg = await this.settings.load();
    const lines = terminalLines({ max: 5_000 });
    const file = terminalLogFile();
    const head = [
      "copilot-operator — what the terminal showed (the bot's console)",
      `Version: ${botVersion()}`,
      `${lines.length} line(s), the latest kept in memory${file ? `; everything since the bot started is in ${file}` : ''}.`,
      '',
      '',
    ].join('\n');
    return { fileName: `copilot-operator-terminal-${fileStamp(new Date().toISOString())}.txt`, content: redactSecrets(`${head}${formatTerminal(lines)}\n`, cfg.report.redactPatterns) };
  }

  /**
   * Begins the run `start` asked for, and hands back a promise that settles when it is over and says how it went.
   * One at a time: the browser profile is single-writer, so two conversations at once is not slower, it is a
   * failure with a message about a closed browser.
   */
  private async beginRun(
    sessionId: string,
    mode: 'confirm' | 'unattended',
    /** A browser that is already open: the one the chat left open (see `chatWindow`); otherwise the run opens one. */
    transport?: ChatTransport,
    /** The press of a start button this belongs to, stamped onto every task it reaches. */
    runGroup?: TaskRunGroup,
    /** Only these queued tasks, when the operator chose some; the rest stay queued. */
    onlyTasks?: ReadonlySet<string>,
    how: {
      /**
       * Write `runGroup` onto the session as its run (`Session.runGroup`), with the tasks it is
       * taking — once every reason to refuse the start has been looked at, and only then.
       *
       * A single start wrote it before anything was checked, so a start refused for having nothing
       * queued, for an unattended precondition, or for running already left a run on the session
       * that never happened: it replaced the record of the run actually in progress; and for a session that
       * does not exist, the write threw and the start answered 500.
       */
      recordOnSession?: boolean;
      /** When the start was asked for; a run that fails before its first task is recorded from then. */
      pressedAt?: string;
      /** A message of the workbench's chat: the window it opens is kept for the next one (see `chatWindow`). */
      chatWindow?: boolean;
    } = {},
  ): Promise<{ started: boolean; reason?: string; done: Promise<RunTally> }> {
    await this.init();
    const idle: RunTally = { ran: 0, failed: 0, leftQueued: 0, failedTitles: [] };
    if (this.running.has(sessionId)) return { started: false, reason: 'already running', done: Promise.resolve(idle) };
    // The operator's own commit or push still running in the folder: a run's git would go under it (2026-11-11).
    const gitBusy = this.gitOpBusy();
    if (gitBusy) return { started: false, reason: gitBusy, done: Promise.resolve(idle) };
    const session = await this.store.getSession(sessionId);
    if (!session) return { started: false, reason: 'no such session', done: Promise.resolve(idle) };
    // Set aside by the operator on the Sessions page: not started by anything until made active.
    if (session.active === false) {
      return { started: false, reason: INACTIVE_REASON, done: Promise.resolve(idle) };
    }
    const queuedIds = queuedToRun(session, onlyTasks).map((t) => t.id);
    if (queuedIds.length === 0) return { started: false, reason: 'no queued tasks', done: Promise.resolve(idle) };

    const loaded = await this.settings.load();
    // A chat conversation's git is the operator's: switching branches and committing are allowed there (2026-10-17).
    // And the lists passed over where Settings say so, in a conversation Kerrigan directs or always (2026-11-25).
    const goesBy = { chat: session.kind === 'chat', kerrigan: !!session.kerrigan };
    const cfg: ResolvedConfig = { ...loaded, execution: { ...loaded.execution, ...runRules(loaded, goesBy) } };
    // The run's own settings; a save while it goes on changes them in place (`saveSettings`), and these rules with them.
    const runCfg = { ...cfg, execution: { ...cfg.execution, mode } } as ResolvedConfig;
    /*
     * A task of the queue (bug hunt 2026-11-18): nobody is there to choose a model by hand, so the model it names, or
     * Settings name, is chosen by the bot, whatever Settings say — "by hand" is on by default, and every task of the
     * queue waited on its model's card and was set aside. One with no model named is refused at "Run the queue"
     * (`queueWithoutModel`). The models are taken when a message starts, so a save under the run does not undo it.
     */
    if (session.queueItem) runCfg.copilot = { ...runCfg.copilot, manualModel: false, leadManualModel: false, reviewManualModel: false, kerriganManualModel: false };
    /*
     * And a sign-in Copilot asks for is waited for as long as it takes (second bug hunt, 2026-11-19): a queue left
     * overnight whose account was signed out failed each task after fifteen minutes, skipping what depended on it, where
     * signed in in the morning it carries on by itself. The wait is not counted, and the run's Stop ends it.
     */
    if (session.queueItem) runCfg.copilot = { ...runCfg.copilot, signInTimeoutSec: Math.max(runCfg.copilot.signInTimeoutSec, QUEUE_SIGN_IN_WAIT_SEC) };
    const live = new LiveSettings(runCfg, goesBy.chat, loaded, goesBy.kerrigan);
    const policy: PolicyConfig = { mode, ...stepRules(runCfg) };
    /*
     * An unattended run that cannot legally execute anything is stopped here, where the operator
     * is looking, rather than starting and returning every step refused. The step gate holds the
     * same rule and is what actually enforces it; this is so the answer arrives once, before a
     * browser is opened and a conversation is started, and names the setting to change.
     */
    const precondition = unattendedPrecondition(policy);
    if (precondition) return { started: false, reason: precondition, done: Promise.resolve(idle) };
    if (how.recordOnSession && runGroup) {
      // The tasks this run takes, as worked out above, so the record and the run cannot disagree.
      await this.store.updateSession(sessionId, (s) => {
        s.runGroup = { ...runGroup, order: 0, taskIds: queuedIds, mode, onFailure: s.onFailure === 'continue' ? 'continue' : 'stop' };
      });
    }
    const controller = new AbortController();
    /*
     * The same authorizer in both modes. It used to be `unattendedAuthorizer` here for an unattended
     * run, which has no way to ask anybody; but a step that fetches from the network is put to the
     * operator whatever the mode (see `network.ts`), and the approval screen is where that happens.
     * `makeAuthorizer` reads `policy.mode` on every step, so an unattended run still asks about
     * nothing else.
     */
    const authorizer: StepAuthorizer = this.webAuthorizer(policy, controller.signal);

    const startedAt = new Date().toISOString();
    const hold = new Hold();
    this.running.set(sessionId, { controller, startedAt, mode, policy, hold, live });
    this.stoppedByOperator.delete(sessionId);
    // Who was at work in a run of it that ended without saying so is not who is at work in this one.
    this.acting.delete(sessionId);
    {
      const asLead = await this.store.getSession(sessionId);
      if (asLead?.lead?.workerSessionId) this.workerLeads.set(asLead.lead.workerSessionId, sessionId);
      // Kerrigan's (2026-11-12): the chats she directs, and their workers, are hers to speak for from the start.
      if (asLead?.kerrigan) {
        for (const s of await this.store.listSessions()) {
          if (s.directedBy !== sessionId) continue;
          this.workerLeads.set(s.id, sessionId);
          if (s.lead?.workerSessionId) this.workerLeads.set(s.lead.workerSessionId, s.id);
        }
      }
    }
    this.bus.publish({ sessionId, type: 'run-requested', level: 'info', message: `starting in ${mode} mode` });
    // Said at the start of every run, in both modes, because it is the one fact about this tool a
    // data-protection team needs and the one an operator forgets: the reports leave the machine.
    this.bus.publish({
      sessionId,
      type: 'upload-notice',
      level: 'info',
      message:
        // Project files are no longer mirrored to the chat (removed in 0.1.14): only the reports go (live run 2026-10-03).
        "every report of this run — each step's terminal output, the check results, the reviewer's transcripts — is " +
        "uploaded into the Copilot chat and stored in the signed-in account's OneDrive and Copilot history, inside the " +
        'tenant; secret-shaped strings are redacted first',
    });

    const done = runSession(sessionId, {
      cfg: runCfg,
      live,
      store: this.store,
      bus: this.bus,
      authorizer,
      signal: controller.signal,
      // The mode as it is now, not as it was: "run the rest without asking" changes it mid-run,
      // and the policy.json of a later task must say so.
      currentMode: () => this.running.get(sessionId)?.mode ?? mode,
      // The Desktop copies follow the work while it happens, not only before the run.
      // The session decides whether its tasks are one chain or a set of independent checks.
      continueOnFailure: session.onFailure === 'continue',
      transport,
      runGroup,
      onlyTasks,
      vcsGate: async (s) => {
        const refused = await this.sessionVcsGate(s, onlyTasks);
        // In the run's own log, where the export finds it: it was only in the live events (live run 2026-10-04).
        if (refused && runGroup) {
          await appendRunLog(cfg.resolved.runsDir, runGroup.id, [
            { at: new Date().toISOString(), type: 'run-preflight-refused', message: `refused at its turn: ${refused}`, data: { sessions: [s.id], atTurn: true } },
          ]).catch(() => undefined);
        }
        return refused;
      },
      // Opening a window of its own: the one the chat left open goes first, since the profile takes one.
      ...(transport
        ? {}
        : {
            beforeBrowser: async () => {
              await this.closeChatWindow('another run needs the browser');
              if (runGroup) await this.browserRequested(runGroup.id, [sessionId]);
            },
          }),
      ...(how.chatWindow ? { chatWindow: { keep: (window: ChatTransport) => this.keepChatWindow(window) } } : {}),
      // The page is the source of the model names: Settings and the saved list follow it (see `ModelHooks`).
      models: {
        locate: async (name) => (await this.store.getModels())?.options.find((o) => sameModel(o.name, name))?.locator,
        askHelp: (ask) => this.askModelHelp(ask, controller.signal),
        renamedDefault: async (which, from, to) => {
          const now = (await this.settings.load()).copilot;
          if (which === 'model' && (now.defaultModel ?? '').trim() === from) await this.setDefaultModel(to);
          if (which === 'review' && (now.defaultReviewModel ?? '').trim() === from) await this.setDefaultReviewModel(to);
          if (which === 'lead' && (now.defaultLeadModel ?? '').trim() === from) await this.setDefaultLeadModel(to);
          if (which === 'kerrigan' && (now.defaultKerriganModel ?? '').trim() === from) await this.setDefaultKerriganModel(to);
        },
        seen: async (options, current) => {
          await this.store.saveModels({ options, current: current ?? undefined, readAt: new Date().toISOString() });
        },
      },
      // Plan mode `approve`: the plan is put to the operator on the approvals card.
      approvePlan: (ask) => this.askPlanApproval(ask, controller.signal),
      // The two-chat mode (2026-10-20): the lead's questions, and the worker the run speaks for too.
      askQuestion: (ask) => this.askLeadQuestion(ask, controller.signal),
      askSubtaskRetry: (ask) => this.askSubtaskRetry(ask, controller.signal),
      onWorker: (workerId, parent) => this.workerLeads.set(workerId, parent ?? sessionId),
      // A conversation Kerrigan directs (2026-11-12): the facts she is told, and the skills she sends with.
      kerrigan: {
        brief: async () => await this.kerriganBriefText((await this.store.getSession(sessionId))?.lang ?? session.lang, sessionId),
        skill: async (name, dir) => {
          const found = await this.skillFor(name, dir).catch(() => null);
          return found ? { name: found.name, description: found.description, text: found.text } : null;
        },
      },
      hold,
    })
      .then(async (outcome) => {
        const tally = { ...(await this.tally(sessionId, queuedIds)), paused: outcome.paused, ...(outcome.refused ? { refused: outcome.refused } : {}) };
        // Refused at its turn in a run that was going: nothing of it began, and nobody was answered with it.
        if (outcome.refused && tally.ran === 0) {
          await this.notStarted({ stage: 'at-turn', message: outcome.refused, sessionIds: [sessionId], pressedAt: how.pressedAt ?? startedAt, ...(runGroup ? { runId: runGroup.id } : {}), answered: false });
        }
        return tally;
      })
      .catch(async (e: unknown) => {
        this.bus.publish({ sessionId, type: 'run-failed', level: 'error', message: (e as Error).message });
        const tally = { ...(await this.tally(sessionId, queuedIds)), error: (e as Error).message };
        /*
         * Failed before any task of it began — the browser, the profile, the sign-in, the model: the start
         * was answered "started" already, so the failure is shown on every page, with the console (2026-10-13).
         */
        // Not when the operator stopped it: that is an answer, not a failure to show.
        if (tally.ran === 0 && !controller.signal.aborted) {
          console.error('[start] the run ended before its first task:', (e as Error).stack ?? (e as Error).message);
          await this.notStarted({ stage: failedWhileOpening(e) ? 'browser' : 'run', message: (e as Error).message, sessionIds: [sessionId], pressedAt: how.pressedAt ?? startedAt, ...(runGroup ? { runId: runGroup.id } : {}), answered: false });
        }
        return tally;
      })
      .finally(async () => {
        for (const [id, w] of this.waiting) {
          if (this.runKey(w.approval.sessionId) === sessionId) {
            w.resolve({ action: 'abort', reason: 'the run ended' });
            this.waiting.delete(id);
          }
        }
        /*
         * A Stop that landed as the run ended (bug hunt 2026-11-18): the run had written "idle", and was only adding up
         * how it went, when `stop` wrote "stopping" over it, which nothing undid: the conversation read as working for
         * good — "Stopping…", Go back refused, New chat off — until the next message. Before the run is let go of, so no
         * other run of the session can have begun.
         */
        await this.store.updateSession(sessionId, (s) => {
          if (s.status === 'stopping') s.status = 'idle';
        }).catch(() => undefined);
        /*
         * A sign-in or a password asked for by this run, never answered (third hunt, 2026-11-20): a run Stopped, or out of
         * time, while its window waited for the sign-in ended with no task finished, and the entry stayed — every later run
         * said "waiting for you to sign in", and "Sign in to Copilot" was refused, until the program was restarted.
         */
        for (const id of [...this.signInAsked.keys()]) if (id === sessionId || this.runKey(id) === sessionId) this.signInAsked.delete(id);
        for (const id of [...this.passwordAsked.keys()]) if (id === sessionId || this.runKey(id) === sessionId) this.passwordAsked.delete(id);
        this.running.delete(sessionId);
        this.stoppedByOperator.delete(sessionId);
      });

    return { started: true, done };
  }

  /**
   * How a finished run went, read from the tasks it was given rather than from its return
   * value.
   *
   * Only the tasks that were queued when the run began are counted, so a session that already
   * held a failure from last week does not make today's run look failed.
   */
  private async tally(sessionId: string, taskIds: string[]): Promise<RunTally> {
    const session = await this.store.getSession(sessionId);
    const tally: RunTally = { ran: 0, failed: 0, leftQueued: 0, failedTitles: [] };
    for (const id of taskIds) {
      const task = session?.tasks.find((t) => t.id === id);
      if (!task) continue;
      if (task.status === 'queued') {
        tally.leftQueued += 1;
        continue;
      }
      tally.ran += 1;
      if (task.status === 'aborted') {
        tally.stopped = (tally.stopped ?? 0) + 1;
        continue;
      }
      if (task.status !== 'done') {
        tally.failed += 1;
        tally.failedTitles.push(task.title);
      }
    }
    return tally;
  }

  /** Asks the run to stop after the current step. Pending approvals are aborted at once. */
  /**
   * "Pause" on the chat (operator, 2026-10-20): the running work holds at its next message to Copilot or its next
   * command, and the button becomes "Continue". A reply being written and a command running are let finish.
   */
  pause(asked: string): { paused: boolean } {
    // A chat Kerrigan directs is paused with her run (2026-11-12).
    const sessionId = this.runKey(asked);
    const r = this.running.get(sessionId);
    if (!r) throw new Error('Nothing of this conversation is running, so there is nothing to pause.');
    if (r.hold.pause()) {
      this.bus.publish({ sessionId, type: 'pause-asked', level: 'info', message: 'paused by the operator: the work holds at its next message or command, until Continue' });
    }
    return { paused: true };
  }

  /** "Continue": the paused work goes on from where it held. A run that has ended meanwhile has nothing to go on with. */
  resume(asked: string): { paused: boolean } {
    const sessionId = this.runKey(asked);
    const r = this.running.get(sessionId);
    if (r?.hold.resume()) this.bus.publish({ sessionId, type: 'resume-asked', level: 'info', message: 'continued by the operator' });
    return { paused: false };
  }

  async stop(asked: string, by: 'operator' | 'bot' = 'operator'): Promise<{ stopping: boolean }> {
    // A chat Kerrigan directs is stopped with her run (2026-11-12): it is one run.
    const sessionId = this.runKey(asked);
    const r = this.running.get(sessionId);
    if (!r) return { stopping: false };
    if (by === 'operator') this.stoppedByOperator.add(sessionId);
    r.controller.abort();
    for (const [id, w] of this.waiting) {
      if (this.runKey(w.approval.sessionId) === sessionId) {
        w.resolve({ action: 'abort', reason: 'stopped by the operator', by: 'operator' });
        this.waiting.delete(id);
      }
    }
    await this.store.updateSession(sessionId, (s) => {
      s.status = 'stopping';
    });
    // The running step is cut off, not waited for: said as it is (live run 2026-10-03). An answer the chat is writing
    // is waited for, so the conversation is left whole; the choice of model and the sign-in end at once (2026-10-17).
    this.bus.publish({ sessionId, type: 'stop-requested', level: 'warn', message: 'stopping now: nothing more is sent, a step still running is cut off, and an answer Copilot is writing is waited for first' });
    return { stopping: true };
  }

  // --- running several sessions in turn -------------------------------------------------

  /**
   * Whether the bot is working right now, and nothing else.
   *
   * Every page asks this on a timer so the register's own button can say `live`, which is the
   * only reason it is separate from the registry: the registry reads every session off disk to
   * answer a question this one answers from two fields already in memory. A poll that costs a
   * directory walk every few seconds, on every page, to light up a dot would be a bad trade.
   */
  activity(): { running: boolean; sessions: number; starting: boolean; acting?: Acting; paused?: boolean; password?: boolean; signIn?: boolean; queue?: boolean; parked?: number; last?: { status: string; at: string } } {
    /*
     * A run being started — its version control checked before the browser opens — is not running yet
     * and not idle either: `starting` says so, so "nothing is happening" is not read in that moment.
     */
    const starting = this.running.size === 0 && this.browser?.kind === 'run';
    // Who is at work in the run going now — the lead's session says when its worker is (2026-10-22) — and whether it is held.
    const [id, run] = [...this.running.entries()][0] ?? [];
    const acting = id ? this.acting.get(id) : undefined;
    return {
      running: this.running.size > 0,
      sessions: this.running.size,
      starting,
      ...(acting ? { acting } : {}),
      ...(run?.hold?.held ? { paused: true } : {}),
      // Git asks for a password in its own window, and the work waits for it (2026-10-26).
      ...(this.passwordAsked.size > 0 ? { password: true } : {}),
      // Copilot's window waits for the operator to sign in (2026-11-19): the work goes on by itself once signed in.
      ...((this.signInAsked.size > 0 && this.running.size > 0) || this.readingSignIn ? { signIn: true } : {}),
      // The queue still has its turn going, between one of its tasks and the next (2026-11-03): the work is not over.
      ...(this.queueLoop ? { queue: true } : {}),
      // Tasks of the queue set aside, waiting for the operator's answer on their cards (2026-11-19): the work is not over.
      ...(this.queueParked > 0 ? { parked: this.queueParked } : {}),
      // How the last message ended, while nothing runs: what the tab says until the operator has looked.
      ...(this.running.size === 0 && this.lastOutcome ? { last: { status: this.lastOutcome.status, at: this.lastOutcome.at, ...(this.lastOutcome.byOperator ? { byOperator: true } : {}) } } : {}),
    };
  }

  /**
   * Runs the queued tasks of several sessions, one session after another.
   *
   * The order is the order the ids arrive in, which is the order the operator ticked them.
   * `onFailure` is the same question the task queue already asks, one level up: `stop` treats
   * the sessions as a chain, `continue` treats them as separate pieces of work that happen to
   * have been started together.
   */
  /**
   * What to call a run nobody named. The rule and the reasoning are in `session/runName.ts`;
   * this only fetches the sessions it needs to answer over.
   */
  async suggestRunName(sessionIds: string[], about?: string): Promise<string> {
    return suggestRunName(await this.store.listSessions(), sessionIds, about);
  }

  /**
   * Why a batch in this mode may not begin on this machine now, or null when it may: the entrance
   * rule (`unattendedPrecondition`) asked of the settings as they are at this moment. One place, for
   * the batch and for "Run again from here", which has to ask it before it moves anything.
   */
  private async unattendedRefusal(mode: 'confirm' | 'unattended', session: Pick<Session, 'kind' | 'kerrigan'>): Promise<string | null> {
    const cfg = await this.settings.load();
    const rules = runRules(cfg, { chat: session.kind === 'chat', kerrigan: !!session.kerrigan });
    return unattendedPrecondition({
      mode,
      allowedPrograms: rules.allowedPrograms,
      rulesIgnored: rules.rulesIgnored,
      isolation: cfg.execution.isolation,
      lockedToConfirm: cfg.policyLock?.maxMode === 'confirm',
    });
  }

  // --- plans ----------------------------------------------------------------------------

  // --- the workspace and its chat (2026-10-17, "like Windsurf") ------------------------------

  /** The project folder the workbench has open: Settings → the default project. */
  async workspace(): Promise<WorkspaceInfo> {
    await this.init();
    const cfg = await this.settings.load();
    return await workspaceInfo(cfg.project?.rootDir ?? '', cfg.project?.name ?? '');
  }

  // --- a new branch from main, from the chat (2026-10-26) --------------------------------------------------------

  /** Why the folder's branch may not be changed now: a task at work, the queue between its tasks, or the operator's own commit or push. */
  private branchBusy(): string | null {
    if (this.running.size > 0 || this.browser?.kind === 'run') return 'A task is working: stop it or let it finish first; the branch is not changed under it.';
    if (this.queueLoop) return 'The queue is running: stop it first; the branch is not changed under its tasks.';
    return this.gitOpBusy();
  }

  // --- the operator's own commit and push, from the Git view (2026-11-11, see `vcs/operatorGit.ts`) ------------------

  /** The commit or push of the operator's that runs now, or ran last: what the Git view follows. One at a time. */
  private gitOp: GitOp | null = null;
  /** Hook files the operator said to run although they were not the project's own, each as it was then. */
  private readonly trustedHooks = new TrustedHooks(join(this.dataDir, 'trusted-hooks.json'));

  /** Why nothing else may change the folder's git now: the operator's commit or push still running. */
  private gitOpBusy(): string | null {
    if (this.gitOp?.state !== 'running') return null;
    return this.gitOp.kind === 'commit'
      ? 'Git is committing in the project folder (the Git view follows it): let it finish first.'
      : 'Git is pushing from the project folder (the Git view follows it): let it finish first.';
  }

  // --- several projects in the tree (operator, 2026-12-31) ----------------------------------------------------------

  /**
   * The projects of Settings as the tree and the Git view show them, side by side: the one the chat's new conversations
   * work in (`active`), the others that may be changed, and the ones for reference only, each by its name.
   */
  async workspaceProjects(): Promise<WorkspaceProject[]> {
    const p = (await this.settings.load()).project;
    const all = [{ rootDir: p.rootDir, name: p.name, readOnly: p.readOnly === true, active: true }, ...p.others.map((o) => ({ rootDir: o.rootDir, name: o.name, readOnly: o.readOnly === true, active: false }))].filter((x) => x.rootDir?.trim());
    const read = await Promise.all(all.map(async (x) => ({ ...(await workspaceInfo(x.rootDir, x.name ?? '')), readOnly: x.readOnly, active: x.active })));
    return read.sort((a, b) => Number(a.readOnly && !a.active) - Number(b.readOnly && !b.active) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  /** "Add a folder": one more project beside the ones there, none of them replaced. The first of all is the chat's own. */
  async addWorkspaceProject(dir: string): Promise<WorkspaceProject[]> {
    const target = dir.trim();
    if (!target || !existsSync(target) || !statSync(target).isDirectory()) throw new Error(`The folder ${target || '(none)'} does not exist on this machine.`);
    if ((await this.settings.load()).project.rootDir?.trim()) await this.allowFolders([target]);
    else await this.openProjectFolder(target);
    return await this.workspaceProjects();
  }

  /**
   * A folder the workbench reads or changes: the open one, or `dir`, another project of Settings. Any other folder is
   * refused (`sameOpenFolder`), and one for reference only is not written to (`write`): the bot puts back every change
   * found there after a step, the operator's too.
   */
  private async folderOf(dir?: string, write = false): Promise<WorkspaceInfo> {
    let ws = await this.workspace();
    if (dir && !sameFolder(dir, ws.dir)) {
      const other = (await this.settings.load()).project.others.find((o) => sameFolder(o.rootDir, dir));
      if (!other) this.sameOpenFolder(ws.dir, dir);
      else {
        if (write && other.readOnly) throw new Error(`${other.name} is for reference only (Settings → Projects): nothing in it is changed from here.`);
        ws = await workspaceInfo(other.rootDir, other.name);
      }
    }
    if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open: open one first.');
    return ws;
  }

  /** The folder the Git view acts in, when nothing else is changing its git; else why not. */
  private async gitFolder(at?: string): Promise<string> {
    const ws = await this.folderOf(at, true);
    const busy = this.branchBusy();
    if (busy) throw new Error(busy);
    return ws.dir;
  }

  /** The commit or push running now, or the last one. */
  gitOpState(): GitOp | null {
    return this.gitOp;
  }

  /** Files of the Git view's lists staged or unstaged; the folder's git as it is then. */
  async gitStage(how: 'stage' | 'unstage', which: string[] | 'all', at?: string): Promise<Awaited<ReturnType<typeof workspaceGit>>> {
    const dir = await this.gitFolder(at);
    await stageFiles(dir, how, which);
    return await workspaceGit(dir);
  }

  /** Starts a commit or a push and answers at once with it; the Git view reads it again while it runs (`gitOpState`). */
  private startGitOp(kind: GitOp['kind'], dir: string, run: (update: (patch: Partial<GitOp>) => void) => Promise<void>, extra: Partial<GitOp> = {}): GitOp {
    const op: GitOp = { id: newId('g-'), dir, kind, state: 'running', startedAt: new Date().toISOString(), command: kind === 'commit' ? 'git commit' : 'git push', output: '', hooks: 'none', ...extra };
    this.gitOp = op;
    const update = (patch: Partial<GitOp>): void => {
      // A later one replaces this one only once this one has ended, so nothing is written into another's record.
      if (this.gitOp?.id === op.id) Object.assign(op, patch);
    };
    void run(update)
      .catch((e: unknown) => update({ state: 'failed', cause: 'unknown', output: `${op.output}${op.output ? '\n' : ''}${(e as Error).message}\n`, endedAt: new Date().toISOString() }))
      .finally(() => {
        if (op.state === 'running') update({ state: 'failed', cause: 'unknown', endedAt: new Date().toISOString() });
        console.log(`[git] ${op.kind} in ${dir}: ${op.state}${op.cause ? ` (${op.cause})` : ''}${op.commit ? ` ${op.commit.slice(0, 8)}` : ''}${op.target ? ` → ${op.target}` : ''}`);
      });
    return op;
  }

  /** The operator's commit of what is staged, or of everything (`all`), with the project's hooks as `hooks`/`trust` say. */
  async gitCommit(input: { message?: unknown; all?: unknown; hooks?: unknown; trust?: unknown }, at?: string): Promise<GitOp> {
    const dir = await this.gitFolder(at);
    const message = typeof input.message === 'string' ? input.message.slice(0, 20_000) : '';
    const all = input.all === true;
    const choice = hookChoiceOf(input);
    return this.startGitOp('commit', dir, (update) => commitAsOperator(dir, { message, all, ...choice }, this.trustedHooks, update), { message, all });
  }

  /** The operator's push of the branch the folder is on, to its upstream or published (see `pushAsOperator`). */
  async gitPush(input: { hooks?: unknown; trust?: unknown }, at?: string): Promise<GitOp> {
    const dir = await this.gitFolder(at);
    return this.startGitOp('push', dir, (update) => pushAsOperator(dir, hookChoiceOf(input), this.trustedHooks, update));
  }

  /** The operator's name and e-mail as git has them for the open folder's repository. */
  async gitIdentity(dir?: string): Promise<{ name: string; email: string }> {
    const ws = await this.folderOf(dir);
    return await identityOf(ws.dir);
  }

  /** The operator's name and e-mail set for git, in this repository or for all of theirs: what a first commit asks for. */
  async setGitIdentity(input: { name?: unknown; email?: unknown; global?: unknown }, at?: string): Promise<{ name: string; email: string }> {
    const dir = await this.gitFolder(at);
    await setIdentity(dir, { name: typeof input.name === 'string' ? input.name : '', email: typeof input.email === 'string' ? input.email : '', global: input.global === true });
    return await identityOf(dir);
  }

  /**
   * What a new branch from main would start from (see `vcs/newBranch.ts`). With `fetch`, the remote's main is fetched
   * first — through Git's own password window when the remote asks for one, which the bot never reads; without, what
   * was last fetched here.
   */
  async newBranchPreview(fetch: boolean): Promise<NewBranchPlan> {
    const ws = await this.workspace();
    if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open: open one first.');
    const busy = this.branchBusy();
    if (busy) throw new Error(busy);
    return await planNewBranch(ws.dir, { fetch, askpass: fetch ? await askpassProgram() : null });
  }

  /** The branch made and checked out, the uncommitted changes taken to it, put aside or committed where they are, as the operator chose. */
  async newBranchCreate(input: { name?: unknown; carry?: unknown; fingerprint?: unknown; message?: unknown }): Promise<NewBranchResult> {
    const ws = await this.workspace();
    if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open: open one first.');
    const busy = this.branchBusy();
    if (busy) throw new Error(busy);
    const carry = input.carry === 'aside' || input.carry === 'commit' ? input.carry : 'take';
    /*
     * The work of a queue's task set aside on "the folder as it is" (2026-11-19): taken to the new branch, it carried on
     * without it, Copilot not told; put aside, nobody knew whose it was. Put aside, it is kept for that task and put back
     * when it carries on; taken along, refused, saying so; committed, it stays on the task's branch.
     */
    const onNow = ws.isRepo ? (await git(ws.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null))?.stdout || null : null;
    const owners = await this.folderOwners(onNow);
    if (owners.length > 0 && carry === 'take' && (await git(ws.dir, ['status', '--porcelain']).catch(() => null))?.stdout.trim()) {
      throw new Error(`What is not committed here is the work of the queue's task "${itemTitle(owners[0]!.item)}", set aside while it waits for you: taken to the new branch, it would carry on without it. Put it aside instead — it is put back when that task carries on — or commit it, or answer the task's card first.`);
    }
    const made = await createNewBranch(ws.dir, {
      name: typeof input.name === 'string' ? input.name : '',
      carry,
      fingerprint: typeof input.fingerprint === 'string' ? input.fingerprint : '',
      ...(typeof input.message === 'string' && input.message.trim() ? { message: input.message.trim().slice(0, 2000) } : {}),
      // The saved branch under the bot's own prefix, as its other branches are.
      prefix: DEFAULT_VCS.branchPrefix,
    });
    if (made.ok && made.saved && owners.length > 0) await this.leftoversOf(onNow, '', made.saved.branch);
    return made;
  }

  /** The open folder's code, searched as VS Code's Search view does (2026-10-21, see `workspaceSearch.ts`). */
  async workspaceSearch(query: string, opts: SearchOptions): Promise<SearchResult> {
    const ws = await this.workspace();
    if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open.');
    return await searchWorkspace(ws.dir, query, opts);
  }

  /** A file of the open folder as its bytes, with its type: an image a Markdown preview shows (2026-10-21). */
  async workspaceRaw(path: string, dir?: string): Promise<{ bytes: Buffer; type: string }> {
    const ws = await this.folderOf(dir);
    return await workspaceRaw(ws.dir, path);
  }

  async workspaceFiles(dir?: string): Promise<{ dir: string; files: string[]; truncated: boolean }> {
    const ws = await this.folderOf(dir);
    return { dir: ws.dir, ...(await workspaceFiles(ws.dir)) };
  }

  async workspaceFile(path: string, dir?: string): Promise<{ path: string; text: string | null; binary: boolean; tooLarge: boolean; size: number; version?: string }> {
    const ws = await this.folderOf(dir);
    return await workspaceFile(ws.dir, path);
  }

  /**
   * A file opened in one folder, read or saved after another was opened (second bug hunt, 2026-11-19): its path was
   * taken in the folder open now, and Ctrl+S wrote one folder's edit into the other's file of the same name. Refused.
   */
  private sameOpenFolder(open: string, dir: string): never {
    throw new Error(`That file was opened in ${dir}, and the folder open now is ${open}: nothing was read or saved there. Open ${dir} again to save it.`);
  }

  /** The editor's text saved over a file of the open folder, over the version it was made on (see `saveWorkspaceFile`). */
  async saveWorkspaceFile(path: string, text: string, base?: string, dir?: string, again = false): Promise<{ path: string; version: string; size: number }> {
    const ws = await this.folderOf(dir, true);
    const saved = await saveWorkspaceFile(ws.dir, path, text, base, again);
    console.log(`[editor] saved ${saved.path} (${saved.size} bytes)`);
    return saved;
  }

  /** The open folder's git, as an IDE's Source Control view shows it (see `workspaceGit.ts`). Read-only. */
  async workspaceGit(dir?: string): Promise<Awaited<ReturnType<typeof workspaceGit>>> {
    const ws = await this.folderOf(dir);
    return await workspaceGit(ws.dir);
  }

  /** Everything the branch changed against a base, as a pull request shows it (see `branchChanges`). Read-only. */
  async workspaceBranch(base?: string, dir?: string): Promise<Awaited<ReturnType<typeof branchChanges>>> {
    const ws = await this.folderOf(dir);
    return await branchChanges(ws.dir, base);
  }

  /** The two numbers on the Git button: files not committed, and files on this branch against `base` (see `gitCounts`). */
  async workspaceGitCounts(base?: string, dir?: string): Promise<Awaited<ReturnType<typeof gitCounts>>> {
    const ws = await this.folderOf(dir).catch(() => null);
    if (!ws) return { isRepo: false, uncommitted: 0, branch: null };
    return await gitCounts(ws.dir, base);
  }

  async workspaceCommit(sha: string, dir?: string): Promise<Awaited<ReturnType<typeof workspaceCommit>>> {
    const ws = await this.folderOf(dir);
    return await workspaceCommit(ws.dir, sha);
  }

  async workspaceGitFile(area: GitArea, path: string, commit?: string, dir?: string): Promise<Awaited<ReturnType<typeof workspaceGitVersions>>> {
    const ws = await this.folderOf(dir);
    return await workspaceGitVersions(ws.dir, area, path, commit);
  }

  /**
   * Kerrigan (2026-10-20): the persona the operator may give to a chat of their own, in the language asked for, with
   * this machine's limits in it and the projects of Settings — each one's folder, its branch now, and the level 2 the
   * operator wrote for it. Nothing is sent anywhere: the page saves it or copies it. See `plan/kerrigan.ts`; in a
   * language she is not written out in, the page fills in the names of the controls (`filled: false`).
   */
  async kerrigan(lang: string, skill?: string): Promise<{ lang: string; fileName: string; text: string; filled: boolean }> {
    const { facts, chosen } = await this.kerriganFacts(skill);
    const text = kerriganPersona(lang, facts);
    return { lang, fileName: kerriganFileName(lang, chosen?.name), text, filled: lang === 'en' || lang === 'bg' };
  }

  /**
   * The facts of this machine for Kerrigan when she directs a conversation herself (2026-11-12): the same as her text's,
   * with the person's language, how many messages she may send to chats, and how the chats' commands run in this run.
   */
  private async kerriganBriefText(lang: string | undefined, sessionId: string): Promise<string> {
    const cfg = await this.settings.load();
    const { facts } = await this.kerriganFacts();
    const mode = this.running.get(this.runKey(sessionId))?.mode ?? cfg.execution.mode;
    return kerriganBrief({ ...facts, language: LANGUAGE_NAMES[lang ?? 'en'] ?? 'English', maxSends: cfg.limits.maxKerriganSends ?? 6, commands: mode === 'unattended' ? 'auto' : 'ask', rulesIgnored: runRules(cfg, { chat: true, kerrigan: true }).rulesIgnored });
  }

  /** What Kerrigan is told of this machine: its limits, the projects with their notes, the skills; a skill chosen, too. */
  private async kerriganFacts(skill?: string): Promise<{ facts: KerriganFacts; chosen?: Skill }> {
    const cfg = await this.settings.load();
    const p = await this.project();
    const projects = [
      ...(p.rootDir ? [{ name: p.name, rootDir: p.rootDir, ...(p.branch ? { branch: p.branch } : {}), level2: p.level2, chat: true, ...(p.readOnly ? { readOnly: true } : {}) }] : []),
      ...p.others.map((o) => ({ name: o.name, rootDir: o.rootDir, ...(o.branch ? { branch: o.branch } : {}), level2: o.level2, ...(o.readOnly ? { readOnly: true } : {}) })),
    ];
    // The skills, each with the name of the project it is for.
    const nameOf = (dir: string): string => [{ name: p.name || p.rootDir, rootDir: p.rootDir }, ...p.others].find((x) => x.rootDir && sameFolder(x.rootDir, dir))?.name ?? dir;
    const all = (await this.skills()).skills;
    const skills = all.map((k) => ({ name: k.name, description: k.description, ...(k.projectDir ? { project: nameOf(k.projectDir) } : {}), forKerrigan: k.forKerrigan, text: k.text }));
    // The skill chosen beside her button (2026-10-26): its instructions go with her text.
    const asked = skill?.trim().replace(/^\//, '').toLowerCase();
    const chosen = asked ? all.find((k) => k.name === asked) : undefined;
    if (asked && !chosen) throw new Error(`There is no skill called "${asked}" in Settings → Skills.`);
    const facts: KerriganFacts = {
      version: botVersion(),
      skills,
      maxIterations: cfg.limits.maxIterations,
      maxMessageChars: cfg.limits.maxMessageChars,
      maxRunMinutes: cfg.limits.maxRunMinutes,
      autoContinue: cfg.limits.autoContinue ?? 0,
      maxReviewRounds: cfg.limits.maxReviewRounds ?? 2,
      maxSubtasks: cfg.limits.maxSubtasks ?? 20,
      projects,
      ...(chosen ? { chosenSkill: { name: chosen.name, description: chosen.description, text: chosen.text, ...(chosen.projectDir ? { project: nameOf(chosen.projectDir) } : {}) } } : {}),
    };
    return { facts, ...(chosen ? { chosen } : {}) };
  }

  /** The chat's conversations, newest first. */
  async chatThreads(): Promise<Array<{ id: string; name: string; createdAt: string; status: Session['status']; turns: number; running: boolean; repoDir: string; kerrigan?: boolean; directedBy?: string }>> {
    await this.init();
    return (await this.store.listSessions())
      // A worker's session (two chats) is not a conversation of the list: it is shown under its lead's messages.
      .filter((s) => s.kind === 'chat' && !s.workerOf)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => ({
        id: s.id,
        name: s.name,
        createdAt: s.createdAt,
        status: s.status,
        turns: s.tasks.length,
        // A chat Kerrigan directs runs in her run (2026-11-12): running while a message of its is at work in it.
        running: this.running.has(s.id) || (!!s.directedBy && this.running.has(this.runKey(s.id)) && s.tasks.some((t) => t.status === 'running' || t.status === 'waiting-approval')),
        repoDir: s.vcs?.repoDir || s.projectDir,
        ...(s.kerrigan ? { kerrigan: true } : {}),
        ...(s.directedBy ? { directedBy: s.directedBy } : {}),
      }));
  }

  /**
   * A message written in the chat. With no conversation yet, one is made in the open project folder: a session of
   * kind `chat`, one branch for all of it, reviewed by a conversation of its own unless "Review" under the box is
   * unticked (2026-10-20), plan mode as chosen there, so each message is answered as it would be in an IDE's chat. The message becomes a task of it, queued; the caller starts it (the start window
   * the first time, where the work starts being asked once). While the conversation is working, the message is a
   * note to the task in flight, which the chat gets with its next report.
   */
  async chatSend(input: { text: string; threadId?: string; model?: string; manualModel?: boolean; lang?: string; planMode?: boolean; review?: boolean; reviewModel?: string; lead?: boolean; workerModel?: string; workerManualModel?: boolean; skill?: string; kerrigan?: boolean; chatModel?: string; chatManualModel?: boolean; kerriganHow?: KerriganHow; noSkill?: boolean }): Promise<{ threadId: string; taskId: string; noted?: boolean; needsStart: boolean }> {
    await this.init();
    const text = (input.text ?? '').trim();
    if (!text) throw new Error('The message is empty.');
    const limit = instructionLimit(await this.settings.load());
    if (text.length > limit) throw new Error(tooLongProblem('The message', text.length, limit));
    let session = input.threadId ? await this.store.getSession(input.threadId) : null;
    if (input.threadId && (!session || session.kind !== 'chat')) throw new Error('That conversation is not there any more. Start a new one.');
    // The skill chosen for this message, as it reads now: the task keeps this copy whatever is edited later.
    const skill = input.skill?.trim() ? await this.skillFor(input.skill, session?.projectDir ?? (await this.workspace()).dir) : undefined;
    if (session) {
      const inFlight = session.tasks.find((t) => t.status === 'running' || t.status === 'waiting-approval');
      // A chat Kerrigan directs, while she works (2026-11-12): a note to its message at work, or to her.
      if (session.directedBy && !this.running.has(session.id) && this.running.has(this.runKey(session.id))) {
        if (skill) throw new Error('Kerrigan is at work with this chat: write to her conversation, or Stop her first.');
        if (inFlight) {
          await this.addTaskNote(session.id, inFlight.id, text);
          return { threadId: session.id, taskId: inFlight.id, noted: true, needsStart: false };
        }
        throw new Error('Kerrigan is at work with this chat: write to her conversation, or Stop her first.');
      }
      /*
       * While the run starts — the window opening, the sign-in, the model's card — its message is still queued (2026-11-18:
       * "Add to it" then made a message of its own, refused to start and left waiting). The note goes with that message,
       * which takes the notes not sent yet with its opening.
       */
      const atWork = inFlight ?? (this.running.has(session.id) ? session.tasks.find((t) => t.status === 'queued') : undefined);
      if (atWork && this.running.has(session.id)) {
        if (skill) throw new Error(`A skill goes with a new message, and this one would be a note to the message at work. Send /${skill.name} when it has finished.`);
        await this.addTaskNote(session.id, atWork.id, text);
        return { threadId: session.id, taskId: atWork.id, noted: true, needsStart: false };
      }
      /*
       * A message that was never sent (live test 2026-11-23): stopped on the model's card, it stayed queued, shown as
       * stopped — and the next message's start ran it first, the new one left waiting behind it. A message written after
       * it is what the operator wants now: the one before it is ended as stopped, never sent, and only Continue on the
       * last message carries anything on. One set aside by the queue waits for its card and is left as it is.
       */
      if (!this.running.has(session.id) && !this.running.has(this.runKey(session.id))) {
        const unsent = session.tasks.filter((t) => t.status === 'queued' && !t.parked);
        if (unsent.length > 0) {
          const at = new Date().toISOString();
          session = await this.store.updateSession(session.id, (s) => {
            for (const t of s.tasks) {
              if (t.status !== 'queued' || t.parked) continue;
              t.status = 'aborted';
              t.finishedAt = at;
              t.reason = NEVER_SENT_SUPERSEDED;
            }
          });
          for (const t of unsent) {
            this.bus.publish({ sessionId: session.id, taskId: t.id, type: 'task-superseded', level: 'info', message: `"${t.title}" was never sent; the next message was written instead` });
          }
        }
      }
    } else {
      const ws = await this.workspace();
      if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open.');
      const title = text.split(/\r?\n/)[0]!.trim().slice(0, 60);
      const created = await this.store.createSession(`chat: ${title}`, ws.dir);
      session = await this.store.updateSession(created.id, (s) => {
        s.kind = 'chat';
        s.onFailure = 'continue';
        /*
         * The review as chosen under the box (operator, 2026-10-20): the box is on unless unticked, and the page always
         * says which. A second conversation checks the work when it says it is done, and sends back what it finds; it
         * was off for the chat from 2026-10-17. Asked for without the box — the API on its own, a script — it stays off.
         */
        s.review = { enabled: input.review === true, model: input.reviewModel?.trim() ?? '' };
        // The review's model chosen beside the box (2026-10-21) is the operator's word, as the work's is.
        if (s.review.model) s.reviewModelSource = 'operator';
        // Plan mode as chosen under the box (2026-10-20, "as in Claude Code"): the plan first, approved by the operator.
        s.planMode = input.planMode ? 'approve' : 'off';
        /*
         * No version control of the bot's own (2026-10-17): no branch, no commit, no question about where the work
         * starts. The chat works on the branch the folder is on, with what is in it, as an IDE's chat does; each
         * message is photographed before it runs instead, so the operator can go back to before it.
         */
        s.vcs = { ...(s.vcs ?? DEFAULT_VCS), enabled: false, repoDir: '' };
        s.projectDir = ws.dir;
        /*
         * Two chats (operator, 2026-10-20): this conversation is the lead's, and a worker carries out its subtasks. The
         * lead judges the worker's reports, so there is no review of its own.
         */
        /*
         * Kerrigan directs (operator, 2026-11-12): the conversation is hers, and she chooses plan mode, two chats, the review
         * and the skill for each message she sends to a chat of its own. The model of those chats, as chosen beside hers.
         */
        if (input.kerrigan) {
          const how = kerriganHowOf(input.kerriganHow);
          s.kerrigan = {
            ...(input.chatManualModel ? { chatManualModel: true } : {}),
            ...(!input.chatManualModel && input.chatModel?.trim() ? { chatModel: input.chatModel.trim() } : {}),
            ...(how ? { how } : {}),
          };
          s.review = { enabled: false, model: '' };
          s.planMode = 'off';
        } else if (input.lead) {
          s.lead = {
            ...(input.workerManualModel ? { workerManualModel: true } : {}),
            ...(!input.workerManualModel && input.workerModel?.trim() ? { workerModel: input.workerModel.trim() } : {}),
          };
          s.review = { enabled: false, model: '' };
        }
        // The model chosen in the chat for this conversation: the operator's word, which outranks Settings.
        if (input.manualModel) s.manualModel = true;
        else if (input.model?.trim()) {
          s.model = input.model.trim();
          s.modelSource = 'operator';
        }
      });
      this.bus.publish({ sessionId: session.id, type: 'chat-started', level: 'info', message: `a conversation in ${ws.dir}` });
    }
    const task = await this.store.addTask(session.id, {
      title: text.split(/\r?\n/)[0]!.trim().slice(0, 80) || 'message',
      level2: '',
      prompt: text,
      ...(skill ? { skill: { name: skill.name, description: skill.description, text: skill.text } } : {}),
      // "No skill" for a message to Kerrigan (2026-11-23): every message she sends for it goes without one.
      ...(!skill && input.noSkill && session.kerrigan ? { noSkill: true } : {}),
    });
    // The language the workbench is in, for what the chat's window says when the work has ended (`chatWindowNotice`).
    if (input.lang && session.lang !== input.lang) {
      await this.store.updateSession(session.id, (s) => {
        s.lang = input.lang;
      });
    }
    // After going back, the conversation is told with this message: it still holds what was undone.
    await this.moveRewindNote(session.id, task.id);
    return { threadId: session.id, taskId: task.id, needsStart: false };
  }

  /** What going back undid, told to the conversation with the next message that goes to it: a new one, or one carried on. */
  private async moveRewindNote(sessionId: string, taskId: string): Promise<void> {
    const pending = (await this.store.getSession(sessionId))?.rewindNote;
    if (!pending) return;
    await this.store.addTaskNote(sessionId, taskId, pending);
    await this.store.updateSession(sessionId, (s) => {
      s.rewindNote = undefined;
    });
  }

  // --- the queue of tasks (2026-10-24) ----------------------------------------------------------------
  //
  // Tasks written beforehand, each run in a new chat on its own model while nobody watches; one that failed takes
  // the tasks that depend on it with it, and the queue goes on with the next. See `queue/queue.ts`.

  private readonly queueFile = join(this.dataDir, 'queue.json');
  private queueTurn: Promise<unknown> = Promise.resolve();
  private queueLoop: Promise<void> | null = null;
  private queueRecovered = false;
  /** The recovery under way, so two calls at once do it once; let go when it could not be written, to be tried again. */
  private queueRecovering: Promise<void> | null = null;
  /** The ending of the queue's task at work, until it is written: written again when the queue's loop ends (2026-11-19). */
  private queueEnding: { id: string; ended: Partial<QueueItem> } | null = null;
  /** The program is closing: the queue's loop stops where it is. */
  private queueClosing = false;
  /** The session of the queue's task at work now (2026-10-26): where a wait for the operator is timed, to park it. */
  private readonly queueAtWork = new Set<string>();
  /**
   * Cards whose task the queue is setting aside now (second bug hunt, 2026-11-19): a press on one is refused, and said
   * where to answer. Taken as the setting aside went on, the answer was lost: the task stopped and was set aside all the
   * same, and asked for it again.
   */
  private readonly parking = new Set<string>();
  /** The timers of the waits of the queue's task at work: a card, by its id; a password window, by `pw:` and the session. */
  private readonly parkTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Commands the operator approved on a parked task's card, run without asking when its chat sends them again. */
  private readonly approvedAhead = new Map<string, string[]>();
  /** Branches made for tasks of the queue, one edit of the list at a time. */
  private branchTurn: Promise<unknown> = Promise.resolve();

  /**
   * How many of the queue's tasks are set aside, waiting for the operator, as last read (2026-11-19): the work is not
   * over while one waits, and "Finished: aborted" — the queue's own stop to set it aside — was said instead.
   */
  private queueParked = 0;

  /**
   * The queue as it is on disk: empty when it was never written. One that is there but cannot be read is refused, never
   * read as empty (2026-11-19: the next change wrote the empty queue over it, every task and card kept in it lost).
   */
  private async readQueue(): Promise<Queue> {
    const q = await readStoreJson<Partial<Queue>>(this.queueFile);
    if (q === undefined) {
      this.queueParked = 0;
      return emptyQueue();
    }
    if (!q || typeof q !== 'object' || Array.isArray(q)) throw new StoreFileUnusable(this.queueFile, 'does not hold a queue');
    this.queueParked = Array.isArray(q.items) ? q.items.filter((x) => x?.status === 'parked').length : 0;
    return {
      items: Array.isArray(q.items) ? q.items : [],
      running: q.running === true,
      updatedAt: q.updatedAt ?? '',
      ...(typeof q.parkAfterSec === 'number' ? { parkAfterSec: q.parkAfterSec } : {}),
    };
  }

  /** Changes the queue in a turn of its own, so two changes never write over each other. */
  private changeQueue(change: (q: Queue) => void): Promise<Queue> {
    const run = async () => {
      const q = await this.readQueue();
      change(q);
      q.updatedAt = new Date().toISOString();
      delete q.busy;
      await writeFileAtomically(this.queueFile, JSON.stringify(q, null, 2));
      this.queueParked = q.items.filter((x) => x.status === 'parked').length;
      return q;
    };
    const done = this.queueTurn.then(run, run);
    this.queueTurn = done.catch(() => undefined);
    return done;
  }

  /**
   * Changes put aside before a task (2026-11-18): when they are the work of one task on "the folder as it is" that waits
   * to carry on — set aside at a card, stopped with the queue — on the branch they were left on, that task gets them back
   * when it carries on (`putBackAside`). Two such tasks there: whose is whose cannot be told, and they stay where they
   * were put, as said.
   */
  private async leftoversOf(onBranch: string | null, except: string, saved: string): Promise<void> {
    const owners = await this.folderOwners(onBranch, except);
    if (owners.length === 1) {
      const owner = owners[0]!.item.id;
      await this.changeQueue((x) => this.setQueueItem(x, owner, { setAside: [...(x.items.find((i) => i.id === owner)?.setAside ?? []), saved] }));
      return;
    }
    /*
     * Two or more such tasks (2026-11-19): whose each change is cannot be told, and nobody was told where the work went.
     * Each is told, in its chat, where it is kept; none has it put back, which would lay another's work on it.
     */
    for (const o of owners) {
      await this.store.addTaskNote(o.sessionId, o.taskId, `What was not committed in the folder on ${onBranch} — yours, or another set-aside task's of the queue that works there too — was put aside on the branch ${saved} while you waited. It is not put back by itself, since it cannot be told whose each change is: take back what is yours from there (git restore --source ${saved} -- <path>).`).catch(() => undefined);
    }
  }

  /**
   * The queue's tasks on "the folder as it is", set aside or carrying on at their next turn, whose work began on
   * `onBranch`: whose uncommitted changes the folder there holds.
   */
  private async folderOwners(onBranch: string | null, except = ''): Promise<Array<{ item: QueueItem; sessionId: string; taskId: string }>> {
    if (!onBranch) return [];
    const q = await this.readQueue();
    const owners: Array<{ item: QueueItem; sessionId: string; taskId: string }> = [];
    for (const x of q.items) {
      if (x.id === except || x.branch !== 'folder' || !x.sessionId || !holdsChat(x)) continue;
      const s = await this.store.getSession(x.sessionId);
      const t = s?.tasks.find((k) => k.parked && !k.parked.answer) ?? s?.tasks.at(-1);
      if (s && t && !s.vcs?.enabled && t.checkpoint?.branch === onBranch) owners.push({ item: x, sessionId: s.id, taskId: t.id });
    }
    return owners;
  }

  private setQueueItem(q: Queue, id: string, patch: Partial<QueueItem>): void {
    const item = q.items.find((x) => x.id === id);
    if (!item) return;
    Object.assign(item, patch);
    for (const key of Object.keys(patch) as Array<keyof QueueItem>) if (patch[key] === undefined) delete item[key];
  }

  /**
   * A queue that was running when the bot last closed: not running now, and its task in flight stopped. A parked task
   * stays parked, with what it waits for, and an answered one still carries on at the queue's next turn (2026-10-26).
   */
  private async recoverQueue(): Promise<void> {
    if (this.queueRecovered) return;
    /*
     * Marked done once it has been written (second bug hunt, 2026-11-19): marked before, a write that failed once — the
     * file held a moment by a virus scanner — left a task "running" until the program was started again.
     */
    this.queueRecovering ??= this.recoverQueueOnce().then(
      () => {
        this.queueRecovered = true;
      },
      (e: unknown) => {
        this.queueRecovering = null;
        throw e;
      },
    );
    await this.queueRecovering;
  }

  private async recoverQueueOnce(): Promise<void> {
    const q = await this.readQueue();
    /*
     * The cards of set-aside tasks the queue does not hold any more (2026-11-19) — taken out, run again, the queue's file
     * lost, before this was looked after — closed, so their messages are carried on in their chats.
     */
    for (const s of await this.store.listSessions().catch(() => [] as Session[])) {
      if (!s.queueItem || !s.tasks.some((t) => t.parked && !parkedOver(t.parked))) continue;
      const item = q.items.find((x) => x.id === s.queueItem);
      if (!item || item.sessionId !== s.id || !holdsChat(item)) await this.releaseFromQueue(s.id, s.queueItem, undefined);
    }
    if (!q.running && !q.items.some((x) => x.status === 'running')) return;
    await this.changeQueue((x) => {
      x.running = false;
      for (const item of x.items) {
        /*
         * It carries on, in its own chat, when the queue is run again (bug hunt 2026-11-18): marked stopped, every task
         * that depends on it was skipped at the next run, and only "Run again", which starts it over, was left.
         */
        if (item.status === 'running') {
          Object.assign(item, item.sessionId
            ? { status: 'waiting', resume: true, why: CARRIES_ON_AFTER('the bot was closed while it ran'), endedAt: new Date().toISOString() }
            : { status: 'waiting', why: undefined });
        }
      }
    });
  }

  /**
   * A chat the queue lets go of (2026-11-19): its set-aside task's card closed — "Continue" carries the message on there —
   * and, when the task had work put aside by a task after it, where that work is said in the chat, since nothing will
   * put it back now.
   */
  private async releaseFromQueue(sessionId: string, itemId: string, setAside?: string[]): Promise<void> {
    const s = await this.store.getSession(sessionId);
    if (!s || s.queueItem !== itemId) return;
    const open = s.tasks.find((t) => t.parked && !parkedOver(t.parked));
    if (open) {
      await this.store.updateSession(sessionId, (x) => {
        const t = x.tasks.find((y) => y.id === open.id);
        if (t?.parked && !parkedOver(t.parked)) t.parked.answer = { kind: 'released', at: new Date().toISOString() };
      }).catch(() => undefined);
      this.bus.publish({ sessionId, taskId: open.id, type: 'queue-released', level: 'info', message: 'the queue does not hold this task any more: its card is closed, and "Continue" carries it on here' });
    }
    const last = open ?? s.tasks.at(-1);
    for (const saved of setAside ?? []) {
      if (last) await this.store.addTaskNote(sessionId, last.id, `What you had changed and not committed was put aside on the branch ${saved} while you waited, and the queue no longer puts it back. Take back what you need from there (git restore --source ${saved} -- <path>).`).catch(() => undefined);
      this.bus.publish({ sessionId, type: 'queue-put-back', level: 'warn', message: `what it had not committed is kept on ${saved}; the queue no longer puts it back`, data: { saved } });
    }
  }

  async queue(): Promise<Queue> {
    await this.recoverQueue();
    return await this.withBusy(await this.readQueue());
  }

  /**
   * The queue as the page is shown it: with what has the browser now, when it is not the queue's own task (2026-10-25)
   * — a message working in the chat, a reading of the models, the sign-in. The queue's next task starts after it.
   */
  private async withBusy(q: Queue): Promise<Queue> {
    const holder = this.browser;
    if (!holder) return q;
    if (holder.kind !== 'run') return { ...q, busy: { kind: holder.kind } };
    if (q.items.some((x) => x.status === 'running' && x.sessionId === holder.sessionId)) return q;
    const s = await this.store.getSession(holder.sessionId);
    const at = s?.tasks.find((t) => t.status === 'running' || t.status === 'waiting-approval') ?? s?.tasks.find((t) => t.status === 'queued');
    const busy: QueueBusy = { kind: 'chat', sessionId: holder.sessionId, title: at?.title ?? s?.name.replace(/^chat: /, '') ?? '' };
    return { ...q, busy };
  }

  /**
   * The list as the page edits it: added, changed, moved, taken out, put back to wait ("Run again"). `seen` is the list
   * the page had read: the edit is put onto the queue as it is now (`rebaseEdit`), so a page that read it before a change
   * — a second tab — drops no task added since and puts back none taken out (second bug hunt, 2026-11-19).
   */
  async setQueue(items: unknown, seen?: unknown): Promise<Queue> {
    await this.recoverQueue();
    const checked = checkItems(items, instructionLimit(await this.settings.load()));
    if ('problem' in checked) throw new Error(checked.problem);
    const read = seen === undefined ? undefined : checkItems(seen, Number.MAX_SAFE_INTEGER);
    if (read && 'problem' in read) throw new Error(`The list the page had read could not be used: ${read.problem}`);
    // A skill is one of Settings' (2026-10-25); whether it is for the folder is said when the task runs, in its chat.
    const { skills } = await this.skills();
    /*
     * Only a task that will run with it (bug hunt 2026-11-18): one done, failed or skipped with a skill taken out of
     * Settings since blocked every edit of the queue, and cannot itself be edited. A new one, one whose skill changes,
     * and one that waits or is put back to wait are held to Settings' skills.
     */
    const before = new Map((await this.readQueue()).items.map((x) => [x.id, x]));
    const runs = (x: (typeof checked.items)[number]): boolean => {
      const was = before.get(x.id);
      if (was && carriesOn(was, x)) return false;
      return !was || was.skill !== x.skill || (x.status ?? was.status) === 'waiting';
    };
    const unknown = checked.items.findIndex((x) => x.skill && runs(x) && !skills.some((k) => k.name === x.skill));
    if (unknown >= 0) {
      const name = checked.items[unknown]!.skill!;
      throw new Error(`Task ${unknown + 1} is sent with the skill "${name}", which is not in Settings → Skills${skills.length > 0 ? `; there are ${skills.map((k) => k.name).join(', ')}` : ''}.`);
    }
    let problem: string | undefined;
    let letGo: QueueItem[] = [];
    const q = await this.changeQueue((x) => {
      const merged = mergeItems(x.items, read ? rebaseEdit(x.items, read.items, checked.items) : checked.items);
      if ('problem' in merged) problem = merged.problem;
      else {
        letGo = x.items.filter((was) => holdsChat(was) && !merged.items.some((now) => now.id === was.id && now.sessionId === was.sessionId && holdsChat(now)));
        x.items = merged.items;
      }
    });
    if (problem) throw new Error(problem);
    // Taken out, run again or started over (2026-11-19): its chat's card closed, so its message is carried on there.
    for (const was of letGo) await this.releaseFromQueue(was.sessionId!, was.id, was.setAside);
    return await this.withBusy(await this.makeQueueBranches(q));
  }

  /**
   * The branches of the tasks "on a new branch from main" that have none yet (2026-10-26), made now, while the operator
   * is at the page: the remote's main fetched once — through Git's own window if it asks for a password — and a branch
   * made at it for each, not checked out. A branch that cannot be made now is made when the task starts.
   */
  private makeQueueBranches(q: Queue): Promise<Queue> {
    const run = async (): Promise<Queue> => {
      const need = q.items.filter((x) => x.branch === 'main' && x.status === 'waiting' && !x.branchName);
      if (need.length === 0) return q;
      const ws = await this.workspace();
      if (!ws.ok || !ws.isRepo) return q;
      const start = await branchStart(ws.dir, await askpassProgram());
      const made: Array<{ id: string; patch: Partial<QueueItem> }> = [];
      for (const item of need) {
        if ('problem' in start) {
          made.push({ id: item.id, patch: { why: `no branch could be made for it yet (${start.problem}); one is made when it starts` } });
          continue;
        }
        const branch = await makeQueueBranch(ws.dir, item.id, itemTitle(item), start);
        made.push({ id: item.id, patch: 'problem' in branch ? { why: `no branch could be made for it yet (${branch.problem}); one is made when it starts` } : { branchName: branch.branch, branchBase: branch.base, branchFrom: start.from, why: undefined } });
      }
      return await this.changeQueue((x) => {
        for (const m of made) {
          const item = x.items.find((i) => i.id === m.id);
          // Still a task that needs it: an edit meanwhile may have taken it out or changed where it works.
          if (item && item.branch === 'main' && !item.branchName) this.setQueueItem(x, m.id, m.patch);
        }
      });
    };
    const done = this.branchTurn.then(run, run);
    this.branchTurn = done.catch(() => undefined);
    return done;
  }

  /** The queue's own settings, from its page (2026-10-26): how long a task may wait for the operator before it is parked. */
  async setQueueSettings(input: { parkAfterSec?: unknown }): Promise<Queue> {
    const sec = Number(input?.parkAfterSec);
    if (!Number.isFinite(sec) || sec < 0 || sec > MAX_PARK_AFTER_SEC) throw new Error(`The wait is a number of seconds, from 0 (as long as it takes) to ${MAX_PARK_AFTER_SEC}.`);
    return await this.withBusy(await this.changeQueue((x) => {
      x.parkAfterSec = Math.round(sec);
    }));
  }

  /** Runs the waiting tasks one after another, in the background; the page follows `queue()`. */
  async runQueue(): Promise<Queue> {
    await this.init();
    await this.recoverQueue();
    if (this.queueLoop) throw new Error('The queue is running already.');
    const q = await this.readQueue();
    if (!nextStep(q.items)) throw new Error('No task in the queue is waiting. Add one, or put one back with "Run again".');
    const ws = await this.workspace();
    if (!ws.ok) throw new Error(ws.problem ?? 'No project folder is open: open one in the chat first.');
    const unnamed = this.queueWithoutModel(q.items.filter((x) => x.status === 'waiting' && !x.resume), await this.settings.load());
    if (unnamed) throw new Error(unnamed);
    const started = await this.changeQueue((x) => {
      x.running = true;
    });
    this.queueLoop = this.runQueueLoop()
      .catch((e: unknown) => console.error('[queue] the queue stopped:', (e as Error).stack ?? (e as Error).message))
      .finally(() => {
        this.queueLoop = null;
        void this.settleQueue();
      });
    return await this.withBusy(started);
  }

  /**
   * The queue's loop is over: the queue not running, and no task left "running" (second bug hunt, 2026-11-19). A task
   * whose end could not be written — the file held a moment as it ended — stayed running for good: it could not be
   * taken out or edited, Stop did nothing to it, and what depended on it waited until the program was started again.
   * Its end is written now, as it ended; one whose end is not known carries on in its chat at the next run, as after a
   * restart. Tried again a few times, the file being the one that would not be written.
   */
  private async settleQueue(): Promise<void> {
    const left = this.queueEnding;
    this.queueEnding = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.changeQueue((x) => {
          x.running = false;
          for (const item of x.items) {
            if (item.status !== 'running') continue;
            if (left?.id === item.id) this.setQueueItem(x, item.id, left.ended);
            else
              Object.assign(item, item.sessionId
                ? { status: 'waiting', resume: true, why: CARRIES_ON_AFTER('the queue stopped while it ran'), endedAt: new Date().toISOString() }
                : { status: 'waiting', why: undefined });
          }
        });
        return;
      } catch (e) {
        if (attempt >= 4) {
          console.error('[queue] the queue could not be written as stopped:', (e as Error).message);
          return;
        }
        await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
      }
    }
  }

  /**
   * Tasks that would wait for the operator to choose their model by hand: none of their own, and no "Model for the
   * worker" in Settings — a chat that names no model is asked for it by hand (`modelByHand`), and nobody is there.
   */
  private queueWithoutModel(items: QueueItem[], cfg: Pick<ResolvedConfig, 'copilot'>): string | null {
    const said = items.flatMap((x) =>
      waitsByHand(x, cfg.copilot).map((part) =>
        part === 'model'
          ? `"${itemTitle(x)}" has no model of its own, and Settings have no "${x.lead ? 'Model for the lead' : 'Model for the worker'}"`
          : `"${itemTitle(x)}" is reviewed, with no model for the review of its own, and Settings have no "Model for the review"`,
      ),
    );
    if (said.length === 0) return null;
    return `${said.join('; ')}: ${said.length === 1 ? 'it' : 'they'} would wait for you to choose a model by hand. Choose the model in the task, or in Settings.`;
  }

  /** Stops the queue: the task at work is stopped as the chat's Stop does, and the rest wait. */
  async stopQueue(): Promise<Queue> {
    const q = await this.changeQueue((x) => {
      x.running = false;
    });
    const at = q.items.find((x) => x.status === 'running');
    if (at?.sessionId) await this.stop(at.sessionId).catch(() => undefined);
    return await this.withBusy(q);
  }

  // --- a task of the queue set aside while it waits for the operator (2026-10-26) ---------------------------------
  //
  // Operator: "if I run a queue, every question has a timeout, since I may not be at the computer to answer; the work
  // on that task stops and the next one starts; the question is kept, for me to answer later, and everything is kept
  // even when the program is closed." A card of the task at work — a plan, a question, a subtask cut off, a command, a
  // model to choose — or Git's password window, unanswered for as long as the queue allows: the task is stopped as
  // Stop stops it (its work committed on its branch), the card kept on its record, and the queue goes on.

  /** What a card asks for, as a parked task keeps it. */
  private parkedKindOf(a: PendingApproval): ParkedKind {
    return a.plan ? 'plan' : a.question ? 'question' : a.retry ? 'retry' : a.model ? 'model' : 'command';
  }

  /** A card of the queue's task at work, timed: unanswered for as long as the queue allows, the task is parked. */
  private parkLater(approval: PendingApproval, kind: ParkedKind = this.parkedKindOf(approval)): void {
    const key = this.runKey(approval.sessionId);
    if (!this.queueAtWork.has(key)) return;
    const timerKey = kind === 'password' ? `pw:${approval.sessionId}` : approval.id;
    // Read again a few times when queue.json is busy (third hunt, 2026-11-20): one failed read set no timer, said nothing.
    const readSoon = async (): Promise<Queue> => {
      for (let i = 0; ; i++) {
        try {
          return await this.readQueue();
        } catch (e) {
          if (i >= 3) throw e;
          await new Promise((r) => setTimeout(r, 1_000 * (i + 1)));
        }
      }
    };
    void readSoon().then((q) => {
      const ms = parkAfterMs(q);
      if (ms === null || this.parkTimers.has(timerKey)) return;
      const timer = setTimeout(() => {
        this.parkTimers.delete(timerKey);
        const still = kind === 'password' ? this.passwordAsked.has(approval.sessionId) : this.waiting.has(approval.id);
        if (!still) return;
        if (kind !== 'password') this.parking.add(approval.id);
        void this.park(key, approval, kind, ms)
          .catch((e: unknown) => console.error('[queue] the task could not be set aside:', (e as Error).message))
          .finally(() => this.parking.delete(approval.id));
      }, ms);
      timer.unref?.();
      this.parkTimers.set(timerKey, timer);
    }).catch((e: unknown) => {
      this.bus.publish({ sessionId: approval.sessionId, taskId: approval.taskId, type: 'queue-park-unread', level: 'warn',
        message: `the queue could not be read, so this card is not set aside when its time is up; it waits here: ${(e as Error).message}` });
    });
  }

  private unparkLater(timerKey: string): void {
    const timer = this.parkTimers.get(timerKey);
    if (timer) clearTimeout(timer);
    this.parkTimers.delete(timerKey);
  }

  /** The queue's task at work set aside: what it waits for kept on its record and on the queue's, then stopped. */
  private async park(key: string, approval: PendingApproval, kind: ParkedKind, waitedMs: number): Promise<void> {
    if (!this.queueAtWork.has(key)) return;
    const s = await this.store.getSession(key);
    const task = s?.tasks.find((t) => t.status === 'running' || t.status === 'waiting-approval');
    if (!s || !task) return;
    const at = new Date().toISOString();
    await this.store.updateSession(key, (x) => {
      const t = x.tasks.find((y) => y.id === task.id);
      if (t) t.parked = { kind, at, approval };
    });
    await this.changeQueue((x) => {
      const item = x.items.find((i) => i.sessionId === key && i.status === 'running');
      if (item) this.setQueueItem(x, item.id, { waitsFor: { kind, at, approval } });
    });
    this.bus.publish({ sessionId: key, taskId: task.id, type: 'task-parked', level: 'warn', data: { kind },
      message: `set aside after waiting ${Math.round(waitedMs / 1000)} s for the operator (${kind}); the queue goes on with the next task, and what it waits for is kept to be answered later` });
    // Git's own window, left on screen by the step it asked for: closed, so it does not ask for nothing.
    if (kind === 'password') {
      const ask = await askpassProgram();
      if (ask) await closePasswordWindows(ask, new Date(Date.parse(approval.createdAt) - 5_000)).catch(() => 0);
    }
    // Set aside by the queue, not stopped by the operator: its ending is said.
    await this.stop(key, 'bot').catch(() => undefined);
  }

  /**
   * The operator's answer to a parked task, given when they are back (2026-10-26): kept on the task's record, and the
   * task waits to carry on from where it stopped — at the queue's next turn, before the others; when the queue is not
   * running, when it is run. `stop` leaves it stopped.
   */
  async answerParked(itemId: string, input: Record<string, unknown>): Promise<Queue> {
    await this.recoverQueue();
    const q = await this.readQueue();
    const item = q.items.find((x) => x.id === itemId);
    /*
     * A card the queue does not hold any more (2026-11-19): its task taken out, run again or started over, or set aside
     * again in another chat. Every button failed, Stop included, and "Continue" was refused: the card is closed now, at
     * any press, and "Continue" carries its message on in its own chat. A Stop of it is simply taken.
     */
    const from = typeof input?.sessionId === 'string' ? input.sessionId : undefined;
    /*
     * Answered already, on another page, and waiting to carry on with that answer (third hunt, 2026-11-20): a copy of the
     * card not yet refreshed was read as one the queue let go of, and its press overwrote the answer with "let go" — a
     * plan approved was asked for again, a pasted output lost — and a Stop was said taken while the task went on.
     */
    if (item && item.status !== 'parked' && holdsChat(item) && (!from || from === item.sessionId)) throw new Error(PARKED_ALREADY_ANSWERED);
    if (!item || item.status !== 'parked' || !item.sessionId || (from && from !== item.sessionId)) {
      const of = from ?? (item?.status === 'parked' ? undefined : item?.sessionId);
      if (of) await this.releaseFromQueue(of, itemId);
      if (input?.stop === true && of) return await this.queue();
      if (!item) throw new Error(`That task is not in the queue any more. ${PARKED_RELEASED}`);
      // The card of another run of it (bug hunt 2026-11-18): it answered the card the queue's task waits on now, unseen.
      if (from && item.sessionId && from !== item.sessionId) throw new Error(`That card is of another run of this task: what the task waits for now is on the queue's page. ${PARKED_RELEASED}`);
      throw new Error(`That task is not waiting for an answer. ${PARKED_RELEASED}`);
    }
    const s = await this.store.getSession(item.sessionId);
    const task = s?.tasks.find((t) => t.parked && !t.parked.answer);
    // Stopped whatever its record says (2026-11-18): a Stop that failed with the record gone left the task, and the ones
    // that depend on it, waiting for good.
    if (input?.stop === true) {
      // Said on the record too, so its chat does not offer the card again (bug hunt 2026-11-18).
      if (s && task) {
        await this.store.updateSession(s.id, (x) => {
          const t = x.tasks.find((y) => y.id === task.id);
          if (t?.parked && !t.parked.answer) t.parked.answer = { kind: 'stopped', at: new Date().toISOString() };
        }).catch(() => undefined);
      }
      // Its work put aside by a task after it is not put back now (2026-11-19): where it is, said in its chat.
      if (item.setAside?.length) await this.releaseFromQueue(item.sessionId, itemId, item.setAside);
      return await this.withBusy(await this.changeQueue((x) => this.setQueueItem(x, itemId, { status: 'stopped', why: 'stopped by the operator at its card', waitsFor: undefined, setAside: undefined })));
    }
    if (!s || !task?.parked) throw new Error('What that task waited for is not on its record any more; run it again.');
    if (s.tasks.at(-1)?.id !== task.id) throw new Error(PARKED_PASSED);
    const answer = parkedAnswerFrom(task.parked, input);
    if ('problem' in answer) throw new Error(answer.problem);
    await this.store.updateSession(s.id, (x) => {
      const t = x.tasks.find((y) => y.id === task.id);
      if (t?.parked) t.parked.answer = { ...answer, at: new Date().toISOString() };
    });
    const next = await this.changeQueue((x) =>
      this.setQueueItem(x, itemId, { status: 'waiting', resume: true, why: x.running ? 'answered: it carries on after the task at work' : 'answered: it carries on when the queue is run' }),
    );
    this.bus.publish({ sessionId: s.id, taskId: task.id, type: 'task-answered', level: 'info', message: `the operator answered what the task waited for (${task.parked.kind}); it carries on at the queue's next turn` });
    return await this.withBusy(next);
  }

  private async runQueueLoop(): Promise<void> {
    const now = () => new Date().toISOString();
    for (;;) {
      if (this.queueClosing) return;
      const q = await this.readQueue();
      if (!q.running) return;
      const step = nextStep(q.items);
      if (!step) return;
      if ('skip' in step) {
        await this.changeQueue((x) => this.setQueueItem(x, step.skip.id, { status: 'skipped', why: skippedBecause(step.because), endedAt: now() }));
        continue;
      }
      /*
       * Its turn comes when the browser is free (operator, 2026-10-25: "I add a task while one sent from the chat runs;
       * the new one starts after it"): whatever has it — a message of the chat, a reading of the models, the sign-in —
       * ends first. It waits as a task that waits, so it can still be edited, moved or taken out, and the queue is read
       * again before it is taken.
       */
      if (this.browser) {
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }
      const item = step.run;
      // An answered parked task keeps its chat: it carries on there.
      await this.changeQueue((x) =>
        this.setQueueItem(x, item.id, { status: 'running', startedAt: now(), why: undefined, endedAt: undefined, waitsFor: undefined, resume: undefined, ...(item.resume ? {} : { sessionId: undefined }) }),
      );
      const ended = await this.runQueueItem(item).catch((e: unknown): { status: QueueStatus; why: string } => ({ status: 'failed', why: (e as Error).message }));
      // Kept until written: a write that fails ends the loop, and the end is written when it is over (`settleQueue`).
      this.queueEnding = { id: item.id, ended: { ...ended, endedAt: now() } };
      await this.changeQueue((x) => this.setQueueItem(x, item.id, this.queueEnding!.ended));
      this.queueEnding = null;
      // Stopped — from the queue, or the chat's Stop: the rest wait for the operator. Parked: the queue goes on.
      if (ended.status === 'stopped') return;
      // Stopped with the queue, to carry on at the next run: the loop sees the queue stopped and ends (2026-11-18).
      if (ended.status === 'waiting' && !(await this.readQueue()).running) return;
    }
  }

  /** One task of the queue, in a new chat — or, answered after it was parked, in its own — to its end. */
  private async runQueueItem(item: QueueItem): Promise<{ status: QueueStatus; why?: string; sessionId?: string; resume?: boolean }> {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /*
     * Whether the queue still runs, as last read when queue.json is busy or unreadable for a moment (third hunt,
     * 2026-11-20): a lock held a second longer than the reads wait made this poll — once a second for the whole task —
     * throw, the task was ended "failed" while its chat's run went on, and its cards were never set aside.
     */
    let lastRunning = true;
    const stillRunning = async (): Promise<boolean> => {
      try {
        lastRunning = (await this.readQueue()).running;
      } catch {
        /* as last read */
      }
      return lastRunning;
    };
    // Read afresh each time: the browser is let go of by other work while this waits.
    const holder = (): BrowserHolder | null => this.browser;
    // The browser may be the chat's, or a reading of the models': the task waits its turn.
    // Stopped before it began: it waits as it did (2026-11-18), not "stopped", which skipped what depends on it.
    while (holder()) {
      if (this.queueClosing || !(await stillRunning())) return { status: 'waiting', why: undefined };
      await pause(1_000);
    }
    const ws = await this.workspace();
    if (!ws.ok) return { status: 'failed', why: ws.problem ?? 'no project folder is open' };
    const cfg = await this.settings.load();

    let sessionId: string;
    let taskId: string;
    /** Carried on with "Continue" in its own chat: stopped with the queue, or the bot closed under it (2026-11-18). */
    let carryOn = false;
    if (item.resume && item.sessionId) {
      const s0 = await this.store.getSession(item.sessionId);
      const answered = s0?.tasks.find((t) => t.parked?.answer && !parkedOver(t.parked));
      const last = s0?.tasks.at(-1);
      if (!s0 || !last) return { status: 'failed', why: 'its chat is not there any more; run it again' };
      /*
       * A carry-on that fails before it carries on (third hunt, 2026-11-20): the chat was kept with an answered card — its
       * "Continue" refused as "the queue carries it on", which it would not now, and no card on the queue's page — and its
       * work put aside by a task after it was never named. The queue lets go of it, saying where that work is.
       */
      const failed = async (why: string): Promise<{ status: QueueStatus; why: string; sessionId: string }> => {
        const left = (await this.readQueue()).items.find((x) => x.id === item.id)?.setAside ?? item.setAside;
        await this.releaseFromQueue(s0.id, item.id, left);
        await this.changeQueue((x) => this.setQueueItem(x, item.id, { setAside: undefined })).catch(() => undefined);
        return { status: 'failed', why, sessionId: s0.id };
      };
      /*
       * Back on the branch it began on, a task on "the folder as it is" (bug hunt 2026-11-18): it carried on on whatever
       * branch the task after it left the folder on — one made for another task. What that left uncommitted is put
       * aside first, kept whole and not pushed, as before a task on a branch of its own.
       */
      const began = (answered ?? last).checkpoint?.branch;
      if (ws.isRepo && !s0.vcs?.enabled && began) {
        const onNow = (await git(ws.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null))?.stdout || null;
        if (onNow !== began) {
          const aside = await setAsideUncommitted(ws.dir, `the queue's task "${itemTitle(item)}" carries on on ${began}, where it began, and the folder held changes left on ${onNow ?? 'a detached HEAD'}`);
          if (aside && 'problem' in aside) return await failed(`what was not committed in the folder could not be put aside before it: ${aside.problem}`);
          // Kept for whose it is first (2026-11-19): a switch that failed after it said nothing of where it went.
          if (aside && 'saved' in aside) await this.leftoversOf(onNow, item.id, aside.saved);
          const back = await git(ws.dir, ['switch', began]);
          if (!back.ok) return await failed(`it could not be put back on ${began}, where it began: ${(back.stderr || back.stdout).trim().slice(0, 300)}${aside ? `; what was not committed in the folder is kept on ${aside.saved}, not pushed` : ''}`);
          this.bus.publish({ sessionId: s0.id, type: 'queue-back-on-branch', level: 'info',
            message: `back on ${began}, where it began, before it carries on (the folder was on ${onNow ?? 'a detached HEAD'})${aside ? `; what was not committed there is kept on ${aside.saved}, not pushed` : ''}`,
            data: { branch: began, was: onNow, ...(aside ? { saved: aside.saved } : {}) } });
        }
      }
      // Its own work, put aside by a task after it on a branch of its own (2026-11-18): put back before it carries on.
      for (const saved of item.setAside ?? []) {
        const back = ws.isRepo && !s0.vcs?.enabled ? await putBackAside(ws.dir, saved) : { problem: 'it no longer works on the folder as it is' };
        await this.changeQueue((x) => this.setQueueItem(x, item.id, { setAside: (x.items.find((i) => i.id === item.id)?.setAside ?? []).filter((n) => n !== saved) }));
        this.bus.publish({ sessionId: s0.id, type: 'queue-put-back', level: 'problem' in back ? 'warn' : 'info',
          message: 'problem' in back
            ? `what it had not committed, put aside on ${saved} by a task after it, could not be put back: ${back.problem}`
            : `what it had not committed (${back.files} file(s)), put aside on ${saved} by a task after it, is back in the folder, not committed`,
          data: { saved, ...('problem' in back ? { problem: back.problem } : { files: back.files }) } });
        if ('problem' in back) await this.store.addTaskNote(s0.id, (answered ?? last).id, `What you had changed and not committed was put aside on the branch ${saved} while you waited, and could not be put back: ${back.problem}. Take back what you need from there (git restore --source ${saved} -- <path>).`).catch(() => undefined);
      }
      if (answered) {
        const carried = await this.resumeParked(item.sessionId, ws.dir);
        if ('problem' in carried) return await failed(carried.problem);
        taskId = carried.taskId;
      } else {
        // Finished in its chat meanwhile, or ended there in a way "Continue" does not carry on: as it ended.
        if (last.status !== 'queued' && !isContinuable(last)) {
          const status = statusOfTask(last.status);
          return { status, ...(status !== 'done' ? { why: last.reason ?? `it ended ${last.status}` } : {}), sessionId: s0.id };
        }
        taskId = last.id;
        carryOn = true;
      }
      sessionId = item.sessionId;
    } else {
      // Settings may have changed since the queue was started.
      const unnamed = this.queueWithoutModel([item], cfg);
      if (unnamed) return { status: 'failed', why: unnamed };
      // Its own branch, made when it was added (2026-10-26): brought up to the remote's main if nothing is on it yet.
      let branchName = item.branch === 'main' && ws.isRepo ? item.branchName : undefined;
      if (branchName && item.branchBase) {
        if (!(await branchExists(ws.dir, branchName))) branchName = undefined;
        else {
          const fresh = await refreshQueueBranch(ws.dir, branchName, item.branchBase, item.branchFrom);
          if (fresh.moved) await this.changeQueue((x) => this.setQueueItem(x, item.id, { branchBase: fresh.base, ...(fresh.from ? { branchFrom: fresh.from } : {}) }));
        }
      }
      // Not made when it was added — no repository then, or no main to make it from: made now, asking nobody anything.
      // As it is now: brought up to the remote's main just above, it was made from that.
      let branchFrom = (await this.readQueue()).items.find((x) => x.id === item.id)?.branchFrom ?? item.branchFrom;
      if (item.branch === 'main' && ws.isRepo && !branchName) {
        const start = await branchStart(ws.dir, null);
        if ('problem' in start) return { status: 'failed', why: `no branch could be made for it: ${start.problem}` };
        const made = await makeQueueBranch(ws.dir, item.id, itemTitle(item), start);
        if ('problem' in made) return { status: 'failed', why: `no branch could be made for it: ${made.problem}` };
        branchName = made.branch;
        branchFrom = start.from;
        await this.changeQueue((x) => this.setQueueItem(x, item.id, { branchName: made.branch, branchBase: made.base, branchFrom: start.from }));
      }
      if (item.branch === 'main' && !ws.isRepo) return { status: 'failed', why: `${ws.dir} is not a git repository, so there is no main to make a branch from` };
      // As the chat's box sends a first message: the model, plan first, the review and its model, two chats, the skill.
      const sent = await this.chatSend({
        text: item.prompt,
        ...(item.model ? { model: item.model } : {}),
        ...(item.plan ? { planMode: true } : {}),
        review: item.review,
        ...(item.reviewModel ? { reviewModel: item.reviewModel } : {}),
        ...(item.lead ? { lead: true, ...(item.workerModel ? { workerModel: item.workerModel } : {}) } : {}),
        ...(item.skill ? { skill: item.skill } : {}),
      });
      sessionId = sent.threadId;
      taskId = sent.taskId;
      await this.store.updateSession(sessionId, (s) => {
        s.name = `queue: ${itemTitle(item)}`;
        s.queueItem = item.id;
        // The runner's own version control on the branch made for it, its work committed there (`existing-branch`).
        if (branchName) s.vcs = { ...DEFAULT_VCS, enabled: true, repoDir: ws.dir, commitOnFinish: true, startFrom: 'existing-branch', existingBranch: branchName };
      });
      // Where its branch came from, told with its opening message: the local main when the server's could not be read.
      if (branchName) {
        await this.store.addTaskNote(
          sessionId,
          taskId,
          branchFrom && !(await madeFromRemote(ws.dir, branchFrom))
            ? `This task works on its own branch ${branchName}, made from the local \`${branchFrom}\`: the server's main could not be fetched without asking for a password, and a run never types one. Do not try to fetch or pull it.`
            : `This task works on its own branch ${branchName}, made from the server's main (${branchFrom ?? 'origin/main'}). Do not switch to another branch.`,
        ).catch(() => undefined);
      }
      await this.changeQueue((x) => this.setQueueItem(x, item.id, { sessionId }));
    }
    /*
     * On a branch of its own, in a folder another task left changes in (2026-11-18): those are put aside, kept whole on a
     * branch of their own and never pushed, as "New branch from main" puts them aside — or the task is refused for them,
     * and so is every task that depends on it, in a queue nobody is watching. Left alone when the folder is already on
     * this task's own branch: what is there is its own work, carried on.
     */
    const runOn = (await this.store.getSession(sessionId))?.vcs;
    if (ws.isRepo && runOn?.enabled && runOn.startFrom === 'existing-branch' && runOn.existingBranch) {
      const onNow = (await git(ws.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null))?.stdout || null;
      if (onNow !== runOn.existingBranch) {
        const aside = await setAsideUncommitted(ws.dir, `the queue's task "${itemTitle(item)}" works on its own branch ${runOn.existingBranch}, and the folder held changes left on ${onNow ?? 'a detached HEAD'}`);
        if (aside && 'problem' in aside) return { status: 'failed', why: `what was not committed in the folder could not be put aside before it: ${aside.problem}`, sessionId };
        if (aside) {
          this.bus.publish({ sessionId, type: 'queue-set-aside', level: 'warn',
            message: `what was not committed in the folder (${aside.files} file(s), on ${onNow ?? 'a detached HEAD'}) was put aside on ${aside.saved}, not pushed, before this task started on its own branch` });
          await this.leftoversOf(onNow, item.id, aside.saved);
        }
      }
    }
    /*
     * A message of the chat sent meanwhile has the browser: this one starts after it, never refused for it. The browser
     * is looked at and taken in the same moment — `start` takes it before it awaits anything.
     */
    while (holder()) {
      if (this.queueClosing || !(await stillRunning())) return { status: 'waiting', resume: true, why: CARRIES_ON_AFTER('the queue was stopped before it began'), sessionId };
      await pause(1_000);
    }
    this.queueAtWork.add(sessionId);
    /** Stopped with the queue: it carries on at the next run rather than counting as stopped (2026-11-18). */
    let asked = false;
    try {
      const reply: { started: boolean; reason?: string } = carryOn
        ? await this.chatContinue(sessionId, taskId).catch((e: unknown) => ({ started: false, reason: (e as Error).message }))
        : await this.start(sessionId, cfg.execution.mode);
      if (!reply.started) return { status: 'failed', why: reply.reason ?? 'it did not start', sessionId };
      // Until its run has ended and its window let the browser go, so the next one can have it.
      while (this.running.has(sessionId) || (holder()?.kind === 'run' && (holder() as { sessionId?: string }).sessionId === sessionId)) {
        if (this.queueClosing) return { status: 'waiting', resume: true, why: CARRIES_ON_AFTER('the bot was closed while it ran'), sessionId };
        if (!asked && !(await stillRunning())) {
          asked = true;
          await this.stop(sessionId).catch(() => undefined);
        }
        await pause(1_000);
      }
    } finally {
      this.queueAtWork.delete(sessionId);
    }
    const task = (await this.store.getSession(sessionId))?.tasks.find((t) => t.id === taskId);
    // Set aside while it waited for the operator: what for, said; the card is on its record and on the queue's.
    if (task?.parked && !task.parked.answer) {
      // Its ending says so, rather than "stopped by the operator": nobody stopped it.
      const why = `waits for you: ${PARKED_WORDS[task.parked.kind]}`;
      await this.store.updateSession(sessionId, (x) => {
        const t = x.tasks.find((y) => y.id === taskId);
        if (t) t.reason = `set aside by the queue while it waited for you; it ${why}`;
      });
      return { status: 'parked', why, sessionId };
    }
    // Stopped with the queue ("Stop the queue … the rest wait"): it carries on, in its own chat, at the next run.
    if ((asked || !(await stillRunning())) && task && (task.status === 'queued' || isContinuable(task))) {
      return { status: 'waiting', resume: true, why: CARRIES_ON_AFTER('the queue was stopped while it ran'), sessionId };
    }
    const byOperator = this.endedByOperator.get(sessionId) === true;
    this.endedByOperator.delete(sessionId);
    /*
     * Stopped by nobody — its conversation lost, its window closed past the times it is opened again (2026-11-19): it
     * ended stopped so that its chat offers "Continue", but only the operator's Stop stops the queue. It failed: what
     * depends on it is skipped, the others run, and its chat carries it on when the operator chooses.
     */
    const status = task?.status === 'aborted' && !byOperator ? 'failed' : statusOfTask(task?.status);
    return { status, ...(status !== 'done' ? { why: task?.reason ?? `it ended ${task?.status ?? 'without a record'}` } : {}), sessionId };
  }

  /**
   * A parked task, answered, carried on in its own chat from where it stopped (2026-10-26): the answer does what it
   * says — a plan approved stays approved, a plan sent back is made again first, a command approved runs without asking
   * when its chat sends it again, a subtask cut off is tried again as chosen — and it goes to the chat as the operator's
   * note with the attempt that carries the task on.
   */
  private async resumeParked(sessionId: string, dir: string): Promise<{ taskId: string } | { problem: string }> {
    const s = await this.store.getSession(sessionId);
    // Not one stopped at its card (2026-11-18): that is an answer that does not carry it on.
    const task = s?.tasks.find((t) => t.parked?.answer && !parkedOver(t.parked));
    const p = task?.parked;
    const a = p?.answer;
    if (!s || !task || !p || !a || a.kind === 'stopped' || a.kind === 'released') return { problem: 'its answer is not on its record any more; run it again' };
    // Only the last message of a conversation is carried on, as "Continue" holds it (2026-11-19).
    if (s.tasks.at(-1)?.id !== task.id) return { problem: 'its chat went on past it (a message was written there since), so it is not carried on: say what it still needs in a new message there' };
    const continuing: NonNullable<Task['continuing']> = { fromAttempt: task.attempt ?? 1, stoppedBecause: task.reason, how: 'parked', parkedFor: p.kind };
    let note = '';
    let approvedPlan: TaskPlan | undefined;
    const command = p.approval.description.replace(/^\[[\w-]+\]\s*/, '');
    /*
     * The lead's plan, with two chats (bug hunt 2026-11-18): told in the lead's words. The single chat's said to reply
     * with status "continue", which is not the lead's, and it was asked again for its format.
     */
    const ofLead = !!task.lead;
    if (a.kind === 'plan') {
      const revised = a.note?.trim() || 'Make the plan more concrete: name the files and the stages.';
      if (a.decision === 'approve' && p.approval.plan) {
        approvedPlan = { ...p.approval.plan.plan, approved: { by: 'operator', at: a.at, ...(a.note?.trim() ? { note: a.note.trim() } : {}) } };
        // Carried on, the lead may give as many subtasks again as Settings allow (see `runLeadTask`).
        note = ofLead ? leadPlanApproved(approvedPlan.approved!, Math.max(1, (await this.settings.load()).limits.maxSubtasks ?? 20)) : planApprovedMessage(approvedPlan.approved!);
      } else {
        continuing.replan = true;
        note = ofLead ? leadPlanRevise(revised, p.approval.plan?.plan.version ?? 1) : planReviseMessage(revised, p.approval.plan?.plan.version ?? 1);
      }
    } else if (a.kind === 'question') {
      const handed = p.approval.question?.handoff;
      const q = p.approval.question;
      const asked = `You asked: ${q?.text ?? ''}\n\n`;
      // An answer chosen that carries a command (2026-11-02): the card says it runs it, so the chat is told to.
      const run = q && !a.chosen ? q.commands?.[q.options.indexOf(a.answer)] : undefined;
      note = handed
        ? handoffResultMessage(handed, handoffOutcomeOf(a.outcome, a.ran), a.answer)
        : a.chosen
          ? `${asked}The operator answered your question, ${chosenSaid({ chosen: a.chosen, ...(a.written ? { written: a.written } : {}) })}\n\n${ANSWER_MOVES_NOTHING}`
          : `${asked}The operator answers: ${a.answer}${run ? `\n\nThat answer carries a command: send \`${run}\` as your next step.` : `\n\n${ANSWER_MOVES_NOTHING}`}`;
    } else if (a.kind === 'retry' && p.approval.retry) {
      const r = p.approval.retry;
      const worker = await this.store.getSession(p.approval.sessionId);
      if (a.choice === 'accept') {
        /*
         * With what its last attempt ended on (bug hunt 2026-11-18): the lead was given only that it failed, where the
         * run itself gives it the subtask's report.
         */
        const last = worker?.tasks.find((t) => t.id === p.approval.taskId);
        const ended = last ? [`Its last attempt ended ${last.status}${last.reason ? `: ${last.reason}` : ''}.`, ...(last.summary?.trim() ? ['', 'The worker\'s summary:', '', last.summary.trim()] : [])] : [];
        note = [`Subtask ${r.n} (${r.title}) is taken as failed, at the operator's word: decide what to do next without it.`, ...(ended.length > 0 ? ['', ...ended] : [])].join('\n');
        continuing.takenAsFailed = { n: r.n };
      } else {
        if (a.choice === 'restore') {
          /*
           * To the subtask's start, its first attempt's photograph, as the run puts it back (bug hunt 2026-11-18): the
           * card's own task is the last attempt's, whose photograph holds what the attempts before it changed.
           */
          const first = [...(task.lead?.rounds ?? [])].reverse().find((x) => x.subtask?.n === r.n)?.subtask?.attempts?.[0]?.taskId ?? p.approval.taskId;
          const cp = worker?.tasks.find((t) => t.id === first)?.checkpoint;
          const back = cp ? await restoreCheckpoint(dir, cp) : { ok: false as const, problem: 'the subtask\'s start was not photographed' };
          if (!back.ok) return { problem: `the folder could not be put back to the subtask's start (${back.problem}); carry the message on in its chat with "Continue", or run the task again` };
        }
        // Put back: the next attempt is told it starts over, not to carry on from what the last one left.
        continuing.retrySubtask = { n: r.n, ...(a.choice === 'fresh' ? { fresh: true } : {}), ...(a.choice === 'restore' ? { restored: true } : {}) };
      }
    } else if (a.kind === 'command') {
      if (a.decision === 'run') {
        this.approvedAhead.set(sessionId, [...(this.approvedAhead.get(sessionId) ?? []), command.trim()]);
        note = `The command you were waiting to run is approved now: ${command}\n\nSend it again and it runs.`;
      } else note = `The command ${command} is not approved: do without it.`;
    } else {
      note =
        p.kind === 'password'
          ? 'The operator is here now: run again the git command that waited for a password; Git asks for it in its own window, which the operator answers.'
          : 'The operator is here now: the model is chosen by hand in the Copilot window when it is asked for.';
    }
    await this.store.rerunTask(sessionId, task.id, {}, continuing);
    if (approvedPlan) {
      await this.store.updateSession(sessionId, (x) => {
        const t = x.tasks.find((y) => y.id === task.id);
        if (t) t.plan = approvedPlan;
      });
    }
    if (note) await this.store.addTaskNote(sessionId, task.id, note);
    this.bus.publish({ sessionId, taskId: task.id, type: 'task-resumed', level: 'info', message: `carried on with the operator's answer to what it waited for (${p.kind})` });
    return { taskId: task.id };
  }

  // --- skills (2026-10-21) ----------------------------------------------------------------------------

  /** The skills in Settings, and how long what each is for may be. */
  async skills(): Promise<{ skills: Skill[]; maxDescription: number; maxForKerrigan: number }> {
    const cfg = await this.settings.load();
    return {
      skills: (cfg.skills ?? []).map((k) => ({ name: k.name, description: k.description ?? '', text: k.text ?? '', projectDir: k.projectDir ?? '', forKerrigan: k.forKerrigan ?? '' })),
      maxDescription: MAX_SKILL_DESCRIPTION,
      maxForKerrigan: MAX_SKILL_FOR_KERRIGAN,
    };
  }

  /**
   * Stores the list as given, held to the rules: a name to type after `/` — lowercase, digits and hyphens, each used
   * once — instructions that are there, of any length, a project that is one of Settings' or every project.
   */
  async setSkills(list: Array<Record<string, unknown>>): Promise<{ skills: Skill[]; maxDescription: number; maxForKerrigan: number }> {
    if (!Array.isArray(list)) throw new Error('The skills come as a list.');
    if (list.length > MAX_SKILLS) throw new Error(`There can be at most ${MAX_SKILLS} skills.`);
    const cfg = await this.settings.load();
    const folders = [cfg.project.rootDir, ...cfg.project.others.map((o) => o.rootDir)].filter((d) => d?.trim());
    const seen = new Set<string>();
    const skills: Skill[] = list.map((k) => {
      const name = String(k?.name ?? '').trim().toLowerCase();
      if (!SKILL_NAME.test(name)) throw new Error(`"${name || '(no name)'}" cannot be a skill's name: 2 to 40 lowercase letters, digits and hyphens, as typed after / — new-test, new-entity, db-migration.`);
      if (seen.has(name)) throw new Error(`Two skills are named "${name}". The name is how a message calls one, so each needs its own.`);
      seen.add(name);
      const description = String(k?.description ?? '').trim();
      if (description.length > MAX_SKILL_DESCRIPTION) throw new Error(`What "${name}" is for is longer than ${MAX_SKILL_DESCRIPTION} characters; one line is enough.`);
      const text = String(k?.text ?? '');
      if (!text.trim()) throw new Error(`The skill "${name}" has no instructions: write what the chat should know and do for this kind of task.`);
      const projectDir = String(k?.projectDir ?? '').trim();
      if (projectDir && !folders.some((f) => sameFolder(f, projectDir))) throw new Error(`The skill "${name}" is for ${projectDir}, which is not one of the projects in Settings.`);
      const forKerrigan = String(k?.forKerrigan ?? '').trim();
      if (forKerrigan.length > MAX_SKILL_FOR_KERRIGAN) throw new Error(`What "${name}" says for Kerrigan is longer than ${MAX_SKILL_FOR_KERRIGAN} characters: its phases, its result and what it needs, in a few lines.`);
      return { name, description, text, projectDir, forKerrigan };
    });
    await this.settings.update((raw) => ({ ...raw, skills }));
    return await this.skills();
  }

  /** The skill a message calls, for the folder it works in: one for every project, or one for this one. */
  private async skillFor(asked: string, dir: string): Promise<Skill> {
    const name = asked.trim().replace(/^\//, '').toLowerCase();
    const { skills } = await this.skills();
    const fits = skills.filter((k) => !k.projectDir || (dir && sameFolder(k.projectDir, dir)));
    const found = fits.find((k) => k.name === name);
    if (found) return found;
    const other = skills.find((k) => k.name === name);
    if (other) throw new Error(`The skill "${name}" is for ${other.projectDir}, not for the folder this chat works in.`);
    throw new Error(`There is no skill called "${name}"${fits.length > 0 ? `; there are ${fits.map((k) => k.name).join(', ')}` : ''}. Skills are written in Settings → Skills.`);
  }

  /**
   * Back to before a message of the chat (2026-10-17): the folder put back exactly as it was just before that
   * message ran — branch, commit, uncommitted changes — and that message and every one after it taken out of the
   * conversation, because they did not happen. They stay on the record (`Session.rewound`), and the folder as it
   * was before going back is kept as a safety photograph. The Copilot conversation still holds them, so its next
   * message says what was undone. See `session/checkpoint.ts`.
   */
  async chatRewind(threadId: string, taskId: string): Promise<{ ok: boolean; problem?: string; message?: string; text?: string; safety?: string }> {
    await this.init();
    const session = await this.store.getSession(threadId);
    if (!session || session.kind !== 'chat') return { ok: false, problem: 'That conversation is not there any more.' };
    if (this.running.has(threadId) || session.status !== 'idle') return { ok: false, problem: 'The conversation is working. Stop it first, then go back.' };
    const at = session.tasks.findIndex((t) => t.id === taskId);
    if (at < 0) return { ok: false, problem: 'That message is not in the conversation.' };
    const task = session.tasks[at]!;
    // A message that never ran changed nothing: it is only taken out, with the ones after it.
    const firstRan = session.tasks.slice(at).find((t) => t.startedAt || t.checkpoint);
    const dir = session.projectDir?.trim() || '';
    /*
     * One that ran with no photograph before it (a folder outside git, or with no commit yet) cannot be undone. Until
     * 2026-12-15 it was taken out all the same, and the page and Copilot were told the folder was as before it, with
     * every file it had written still there; or, one after it having a photograph, the folder went back only to that.
     */
    if (firstRan && !firstRan.checkpoint) {
      return {
        ok: false,
        problem:
          `The folder cannot be put back to before this message: it was not recorded before "${firstRan.title}" ran. That needs a git repository with at least one commit ` +
          '(git init, then a first commit); messages sent after that can be gone back on. Nothing was changed.',
      };
    }
    let safety: string | undefined;
    if (firstRan?.checkpoint) {
      const other = await this.runningIn(dir);
      if (other) return { ok: false, problem: `Session "${other.name}" is running in this folder. Stop it first.` };
      const done = await restoreCheckpoint(dir, firstRan.checkpoint);
      if (!done.ok) return { ok: false, problem: done.problem };
      safety = done.safety;
    }
    const removed = session.tasks.slice(at);
    const titles = removed.map((t) => `"${t.title}"`).join(', ');
    await this.store.updateSession(threadId, (s) => {
      s.tasks = s.tasks.slice(0, at);
      s.rewound = [...(s.rewound ?? []), { at: new Date().toISOString(), toBefore: taskId, safety: safety ?? '', tasks: removed }];
      s.rewindNote =
        `The operator went back to before the message "${task.title}": the folder is again exactly as it was then` +
        `${firstRan?.checkpoint ? ` (on ${firstRan.checkpoint.branch || 'commit ' + firstRan.checkpoint.head.slice(0, 8)})` : ''}, and that message and the ` +
        `${removed.length > 1 ? `${removed.length - 1} after it were` : 'ones after it were'} undone (${titles}). Forget what was done for them; ` +
        'work from the folder as it is now.';
    });
    const message = `went back to before "${task.title}": ${removed.length} message(s) taken out${safety ? `, the folder as it was is kept as ${safety.slice(0, 8)}` : ''}`;
    const cfg = await this.settings.load();
    await appendSessionLog(cfg.resolved.runsDir, threadId, { type: 'chat-rewind', message, data: { taskId, removed: removed.map((t) => t.id), safety } }).catch(() => undefined);
    this.bus.publish({ sessionId: threadId, type: 'chat-rewind', level: 'info', message, data: { taskId, removed: removed.length, safety } });
    return { ok: true, message, text: task.prompt, ...(safety ? { safety } : {}) };
  }

  /**
   * Back to before one of the messages a message of the operator's was carried out in (2026-12-03, at work: "going back
   * puts the branch as it was at its start"): with Kerrigan directing, one message of the operator's is all of her
   * messages to her chats — a migration in stages — and two chats is all of the lead's subtasks, so going back to
   * before it undid every stage. Here the folder goes back to before her message `send`, or the lead's subtask
   * `subtask`, as that message's own photograph has it; the operator's message stays, its rounds from there marked
   * undone, and the conversations that did them are told so with the next message that goes to them.
   */
  async chatRewindPart(threadId: string, taskId: string, part: { send?: number; subtask?: number }): Promise<{ ok: boolean; problem?: string; message?: string; safety?: string }> {
    await this.init();
    const session = await this.store.getSession(threadId);
    if (!session || session.kind !== 'chat') return { ok: false, problem: 'That conversation is not there any more.' };
    if (this.running.has(threadId) || this.running.has(this.runKey(threadId)) || session.status !== 'idle') return { ok: false, problem: 'The conversation is working. Stop it first, then go back.' };
    const task = session.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, problem: 'That message is not in the conversation.' };
    const n = part.send ?? part.subtask;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return { ok: false, problem: 'Which of its messages to go back to before was not said.' };

    // Where it was carried out, and every one from it on: her messages, or the lead's subtasks.
    type Part = { n: number; title: string; sessionId: string; taskId: string };
    let parts: Part[];
    if (part.send !== undefined) {
      parts = (task.kerrigan?.rounds ?? []).flatMap((r) => (r.send?.sessionId && r.send.taskId ? [{ n: r.send.n, title: r.send.title, sessionId: r.send.sessionId, taskId: r.send.taskId }] : []));
    } else {
      const worker = session.lead?.workerSessionId ?? '';
      const first = new Map<number, Part>();
      for (const r of task.lead?.rounds ?? []) {
        const s = r.subtask;
        if (!s || first.has(s.n)) continue;
        // Its first attempt's photograph: the folder before the subtask, whatever its attempts did after.
        first.set(s.n, { n: s.n, title: s.title, sessionId: worker, taskId: s.attempts?.[0]?.taskId ?? s.taskId });
      }
      parts = [...first.values()];
    }
    const target = parts.find((p) => p.n === n);
    const what = part.send !== undefined ? `Kerrigan's message ${n}` : `subtask ${n}`;
    if (!target) return { ok: false, problem: `There is no ${what} in that message.` };
    const cp = (await this.store.getSession(target.sessionId))?.tasks.find((t) => t.id === target.taskId)?.checkpoint;
    if (!cp) return { ok: false, problem: `The folder before ${what} was not photographed, so there is nothing to go back to.` };
    const dir = session.projectDir?.trim() || '';
    const other = await this.runningIn(dir);
    if (other) return { ok: false, problem: `Session "${other.name}" is running in this folder. Stop it first.` };
    const done = await restoreCheckpoint(dir, cp);
    if (!done.ok) return { ok: false, problem: done.problem };

    const at = new Date().toISOString();
    const undone = parts.filter((p) => p.n >= n);
    const titles = undone.map((p) => `${p.n}. "${p.title}"`).join(', ');
    await this.store.updateTask(threadId, taskId, (t) => {
      for (const r of t.kerrigan?.rounds ?? []) if (part.send !== undefined && r.send && r.send.n >= n) r.send.undone = at;
      for (const r of t.lead?.rounds ?? []) if (part.subtask !== undefined && r.subtask && r.subtask.n >= n) r.subtask.undone = at;
    });
    const whose = part.send !== undefined ? 'your messages to the chats' : 'the subtasks';
    await this.store.updateSession(threadId, (s) => {
      s.rewound = [...(s.rewound ?? []), { at, toBefore: taskId, safety: done.safety, tasks: [], part: part.send !== undefined ? { send: n } : { subtask: n } }];
      s.rewindNote =
        `The operator went back to before ${what} ("${target.title}") of the message "${task.title}": the folder is again exactly as it was ` +
        `then (on ${cp.branch || 'commit ' + cp.head.slice(0, 8)}), and what ${whose} from it on did is undone (${titles}). What came before it stays. ` +
        'Forget what was done for the undone ones; work from the folder as it is now.';
    });
    // The conversations that did them still hold it: told with the next message that goes to each.
    for (const id of new Set(undone.map((p) => p.sessionId))) {
      await this.store
        .updateSession(id, (s) => {
          s.rewindNote =
            'The operator went back to before work done in this conversation: the folder is again exactly as it was before ' +
            `${what} ("${target.title}"), and what was done from then on here is undone. Forget it; work from the folder as it is now.`;
        })
        .catch(() => undefined);
    }
    const message = `went back to before ${what} "${target.title}" of "${task.title}": ${undone.length} undone, the folder as it was is kept as ${done.safety.slice(0, 8)}`;
    const cfg = await this.settings.load();
    await appendSessionLog(cfg.resolved.runsDir, threadId, { type: 'chat-rewind', message, data: { taskId, part, undone: undone.map((p) => p.n), safety: done.safety } }).catch(() => undefined);
    this.bus.publish({ sessionId: threadId, type: 'chat-rewind', level: 'info', message, data: { taskId, part, undone: undone.length, safety: done.safety } });
    return { ok: true, message, safety: done.safety };
  }

  // --- the repository, read-only, for the workbench (2026-10-14) ------------------------------

  // --- Kerrigan: what happened, and her changes to existing work (2026-10-14) ---------------------

  // --- approvals ------------------------------------------------------------------------

  /**
   * Asks the operator to choose the model in the Copilot window, when the runner could not (operator's
   * request, 2026-10-06). It waits on the approvals card like a held step, in every mode, until it is
   * answered or the run is stopped.
   */
  askModelHelp(
    ask: { sessionId: string; asked: string; shown: string | null; why: string; tries: number; manual?: boolean; review?: boolean; role?: 'lead' | 'worker'; actor?: Actor },
    signal: AbortSignal,
  ): Promise<'recheck' | 'continue' | 'stop'> {
    return new Promise((resolveAnswer) => {
      if (signal.aborted) {
        resolveAnswer('stop');
        return;
      }
      const approval: PendingApproval = {
        id: newId('a-'),
        sessionId: ask.sessionId,
        taskId: '',
        stepId: 0,
        description: `${ask.asked ? `Choose "${ask.asked}" in the Copilot window` : 'Choose the model in the Copilot window'}${ask.review ? ' for the review' : ask.role ? ` for the ${ask.role}` : ''}`,
        createdAt: new Date().toISOString(),
        ...(ask.actor ? { actor: ask.actor } : {}),
        model: { asked: ask.asked, shown: ask.shown, why: ask.why, tries: ask.tries, ...(ask.manual ? { manual: true } : {}), ...(ask.review ? { review: true } : {}), ...(ask.role ? { role: ask.role } : {}) },
      };
      this.waiting.set(approval.id, {
        approval,
        resolve: (d) => resolveAnswer(d.action === 'run' ? 'recheck' : d.action === 'skip' ? 'continue' : 'stop'),
      });
      this.parkLater(approval);
      this.bus.publish({ sessionId: ask.sessionId, type: 'approval-requested', level: 'warn',
        message: `choose "${ask.asked}" in the Copilot window, then answer on the card`, data: { approvalId: approval.id, model: approval.model } });
    });
  }

  /**
   * The lead's question for the operator (two chats, 2026-10-20): what only a person can decide, on a card in the
   * conversation, waiting in every mode — an unattended run included, since nobody else can answer it — until it is
   * answered or the task is stopped.
   */
  askLeadQuestion(
    ask: { sessionId: string; taskId: string; question: string; why?: string; options: string[]; commands?: Array<string | null>; multiple?: boolean; handoff?: HandoffCard; actor?: Actor; onCard?: (card: CardHandle<QuestionAnswer>) => void },
    signal: AbortSignal,
  ): Promise<{ answer: string; ran?: boolean; outcome?: HandoffOutcome; chosen?: string[]; written?: string; by?: 'kerrigan' } | 'stop'> {
    return new Promise((resolveAnswer) => {
      if (signal.aborted) {
        resolveAnswer('stop');
        return;
      }
      const approval: PendingApproval = {
        id: newId('a-'),
        sessionId: ask.sessionId,
        taskId: ask.taskId,
        stepId: 0,
        description: ask.handoff
          ? `The chat hands over commands to run yourself: ${ask.handoff.commands.join(' ; ')}`
          : `${(ask.actor ?? 'lead') === 'lead' ? 'The lead asks' : 'The chat asks'}: ${ask.question}`,
        createdAt: new Date().toISOString(),
        // The lead's, or since 2026-10-23 the chat's own (plan mode's or the worker's).
        actor: ask.actor ?? 'lead',
        question: {
          text: ask.question,
          ...(ask.why ? { why: ask.why } : {}),
          options: ask.options,
          ...(ask.commands?.some(Boolean) ? { commands: ask.commands } : {}),
          ...(ask.multiple ? { multiple: true } : {}),
          ...(ask.handoff ? { handoff: ask.handoff } : {}),
        },
      };
      this.waiting.set(approval.id, {
        approval,
        // A stop, the end of the run, "abort" on the card: the task stops at the question.
        resolve: () => resolveAnswer('stop'),
        resolveAnswer,
      });
      this.parkLater(approval);
      this.bus.publish({ sessionId: ask.sessionId, taskId: ask.taskId, type: 'approval-requested', level: 'warn',
        message: `the lead asks the operator: ${ask.question}`, data: { approvalId: approval.id, question: approval.question } });
      ask.onCard?.(this.cardHandle(approval.id, (a, why) => this.answerQuestion(approval.id, a.text, undefined, undefined, a.chosen, { by: 'kerrigan', why })));
    });
  }

  /** The operator's answer to the lead's question. */
  /**
   * A subtask of two chats that failed for a technical reason, put to the operator (2026-10-25): a card under the subtask
   * with why, which attempt it was, what it left, and the choices; it waits until one is chosen, or the task is stopped.
   * Answered with `answerRetry`; "abort" on the card, a Stop or the end of the run stop the task.
   */
  askSubtaskRetry(ask: { sessionId: string; taskId: string; retry: NonNullable<PendingApproval['retry']>; onCard?: (card: CardHandle<RetryChoice>) => void }, signal: AbortSignal): Promise<RetryChoice | 'stop'> {
    return new Promise((resolveRetry) => {
      if (signal.aborted) {
        resolveRetry('stop');
        return;
      }
      const approval: PendingApproval = {
        id: newId('a-'),
        sessionId: ask.sessionId,
        taskId: ask.taskId,
        stepId: 0,
        description: `Subtask ${ask.retry.n} (${ask.retry.title}) did not finish, attempt ${ask.retry.attempt} of ${ask.retry.maxAttempts}: ${ask.retry.reason || ask.retry.category}`,
        createdAt: new Date().toISOString(),
        actor: 'lead',
        retry: ask.retry,
      };
      this.waiting.set(approval.id, { approval, resolve: () => resolveRetry('stop'), resolveRetry });
      this.parkLater(approval);
      this.bus.publish({ sessionId: ask.sessionId, taskId: ask.taskId, type: 'approval-requested', level: 'warn',
        message: `subtask ${ask.retry.n} did not finish (attempt ${ask.retry.attempt} of ${ask.retry.maxAttempts}): the operator is asked what to do`, data: { approvalId: approval.id, retry: ask.retry } });
      ask.onCard?.(this.cardHandle(approval.id, (choice, why) => this.answerRetry(approval.id, choice, { by: 'kerrigan', why })));
    });
  }

  /** The operator's choice for a subtask that failed for a technical reason: one of the card's own. */
  answerRetry(approvalId: string, choice: string, as?: { by: 'kerrigan'; why: string }): { ok: boolean; problem?: string } {
    if (this.parking.has(approvalId)) return { ok: false, problem: SET_ASIDE_NOW };
    const w = this.waiting.get(approvalId);
    if (!w?.resolveRetry || !w.approval.retry) return { ok: false, problem: 'No subtask is waiting for a choice under that id.' };
    if (!w.approval.retry.choices.includes(choice as RetryChoice)) return { ok: false, problem: `"${choice}" is not one of this card's choices: ${w.approval.retry.choices.join(', ')}.` };
    this.waiting.delete(approvalId);
    w.resolveRetry(choice as RetryChoice);
    this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-decided', level: 'info',
      message: `${as ? 'Kerrigan' : 'the operator'} chose for subtask ${w.approval.retry.n}: ${choice}${as?.why ? ` — ${as.why}` : ''}`, data: { approvalId, retry: choice, ...(as ? { by: as.by } : {}) } });
    return { ok: true };
  }

  /**
   * A card, handed to Kerrigan to answer in the operator's place (2026-11-12): answered through the same way as their
   * press, said to be hers; marked with what she is doing about it, which the card shows.
   */
  private cardHandle<A>(id: string, answer: (a: A, why: string) => { ok: boolean; problem?: string }): CardHandle<A> {
    return {
      id,
      open: () => this.waiting.has(id),
      answer: (a, why) => (this.waiting.has(id) ? answer(a, why) : { ok: false, problem: 'The card was answered already.' }),
      mark: (state) => {
        const w = this.waiting.get(id);
        if (!w) return;
        if (state) w.approval.kerrigan = state;
        else delete w.approval.kerrigan;
        this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-kerrigan', level: state?.state === 'yours' ? 'warn' : 'info',
          message: state?.state === 'yours' ? `Kerrigan leaves the card to the operator: ${state.why ?? ''}` : state ? 'the card went to Kerrigan' : 'the card is the operator\'s again', data: { approvalId: id, kerrigan: state } });
      },
    };
  }

  /**
   * Two chats, after a Stop (2026-10-25): "do not start a task again by itself after Stop; when the operator carries on in
   * the same conversation, let a chosen failed subtask be tried again, with the plan and the reports kept". The message
   * is carried on with that subtask first (`TaskContinuation.retrySubtask`), then the lead goes on; the run is started
   * as a message of the chat is.
   */
  async chatRetrySubtask(threadId: string, taskId: string, n: number, fresh: boolean): Promise<StartReply> {
    await this.init();
    const session = await this.store.getSession(threadId);
    if (!session || session.kind !== 'chat') throw new Error('That conversation is not there any more.');
    if (this.running.has(threadId)) throw new Error('The conversation is working: stop it first, or let it finish.');
    const task = session.tasks.find((t) => t.id === taskId);
    if (!task?.lead) throw new Error('That message is not one of two chats.');
    if (task.status !== 'aborted') throw new Error('Only a message that was stopped has a subtask to try again: the others carry on by themselves, or end.');
    const sub = [...task.lead.rounds].reverse().find((r) => r.subtask?.n === n)?.subtask;
    if (!sub) throw new Error(`The message has no subtask ${n}.`);
    const last = sub.attempts?.at(-1);
    if (last?.status === 'done') throw new Error(`Subtask ${n} was done; it is not done again.`);
    /*
     * A queue task set aside, or answered on its card (third hunt, 2026-11-20): tried again here, its record moved into
     * the attempts and the queue's card failed at every press but Stop, the task and those after it waiting for good.
     */
    if (task.parked && !task.parked.answer) throw new Error('This message waits for an answer on its card in the queue: answer it there, and the queue carries it on.');
    if (!parkedOver(task.parked)) throw new Error(PARKED_ANSWERED);
    // The browser first, as for Continue (2026-11-18): nothing changes when it is not free.
    const busy = this.browserBusyFor(threadId);
    if (busy) throw new Error(busy);
    await this.store.rerunTask(threadId, taskId, {}, { fromAttempt: task.attempt ?? 1, stoppedBecause: task.reason, how: 'stopped', retrySubtask: { n, ...(fresh ? { fresh: true } : {}) } });
    const cfg = await this.settings.load();
    return await this.start(threadId, cfg.execution.mode);
  }

  /**
   * "Continue" under a message that stopped before it was done (operator, 2026-11-13: "for every stop" — a window closed
   * past the times it is opened again, Stop, the bot itself stopped or restarted, a limit): carried on in its conversation
   * from where it got to. The chat is told how it stopped and, for one that was stopped, which of its last commands ran,
   * with the end of what they printed, which was cut off and which never ran — read from its run folder — rather than
   * only that it was stopped, after which it ran its inspections again (live run, 2026-10-03). Only the last message of
   * a conversation: one the conversation has gone on past is not carried on in it. A chat Kerrigan directs is hers.
   */
  async chatContinue(threadId: string, taskId: string): Promise<StartReply> {
    await this.init();
    const session = await this.store.getSession(threadId);
    if (!session || session.kind !== 'chat') throw new Error('That conversation is not there any more.');
    if (this.running.has(this.runKey(threadId))) throw new Error('The conversation is working: stop it first, or let it finish.');
    const task = session.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('That message is not in this conversation.');
    /*
     * A chat Kerrigan directs: her messages are carried on in her conversation. One the operator wrote there while she
     * was not at work is theirs, and Continue carries it on as in any chat (bug hunt 2026-11-18: it ran, and when it
     * stopped nothing could carry it on).
     */
    if (session.directedBy && task.fromKerrigan) throw new Error('Kerrigan sent this message: carry her conversation on instead.');
    if (session.tasks.at(-1)?.id !== taskId) throw new Error('Only the last message of a conversation is carried on: the conversation has gone on past this one.');
    /*
     * The browser first (2026-11-18): the message was put back on the queue and then refused the browser — another
     * conversation, the queue, a read of the models had it — and was left "waiting to start", with no Continue and only
     * "Go back" under it. Now nothing changes when the browser is not free.
     */
    // A queue task set aside is answered on its card (2026-11-18): carried on here, its queue entry lost what it waited for.
    if (task.parked && !task.parked.answer) throw new Error('This message waits for an answer on its card in the queue: answer it there, and the queue carries it on.');
    /*
     * Answered on its card, the queue carries it on with the answer (2026-11-19): carried on here instead, the answer was
     * filed under the attempt before and lost — a plan approved was asked for again, a question's answer never sent.
     */
    if (!parkedOver(task.parked)) throw new Error(PARKED_ANSWERED);
    const busy = this.browserBusyFor(threadId);
    if (busy) throw new Error(busy);
    const cfg = await this.settings.load();
    /*
     * A message never sent (2026-11-18): stopped while the window opened, the sign-in was awaited or the model chosen, its
     * start refused, or the bot closed first. It is sent now as it is: not "carried on", which Copilot never saw begin.
     */
    if (task.status === 'queued') return await this.start(threadId, cfg.execution.mode);
    if (!isContinuable(task)) {
      throw new Error(task.status === 'done' ? 'This message is done.' : 'Only a message that stopped before it was done is carried on; write the next message instead.');
    }
    const stoppedAt = task.status === 'aborted' && !task.interruption && task.runId ? await readInterruption(join(cfg.resolved.runsDir, task.runId)).catch(() => null) : null;
    const queued = await this.store.continueTask(threadId, taskId, stoppedAt);
    // After going back, the conversation is told with the message that carries on, as with a new one (2026-11-18).
    await this.moveRewindNote(threadId, taskId);
    await appendSessionLog(cfg.resolved.runsDir, threadId, {
      type: 'continue',
      message: `"${queued.title}" carried on as attempt ${queued.attempt ?? 1}, from where it stopped: ${task.reason ?? task.status}`,
      data: { taskId, attempt: queued.attempt, was: task.status },
    }).catch(() => undefined);
    this.bus.publish({ sessionId: threadId, taskId, type: 'task-requeued', level: 'info', message: `"${queued.title}" carried on from where it stopped` });
    return await this.start(threadId, cfg.execution.mode);
  }

  answerQuestion(approvalId: string, text: string, ran?: boolean, outcome?: string, chosen?: unknown, as?: { by: 'kerrigan'; why: string }): { ok: boolean; problem?: string } {
    if (this.parking.has(approvalId)) return { ok: false, problem: SET_ASIDE_NOW };
    const w = this.waiting.get(approvalId);
    if (!w?.resolveAnswer) return { ok: false, problem: 'No question of the lead is waiting under that id.' };
    // Kerrigan never answers commands handed over to run (2026-11-12): those are the operator's.
    if (as && w.approval.question?.handoff) return { ok: false, problem: 'Commands handed over to run are the operator\'s to answer.' };
    const who = as ? 'Kerrigan' : 'the operator';
    // A question of several answers (2026-11-02): the ones chosen, by their place, and what was written besides.
    if (chosen !== undefined && w.approval.question && !w.approval.question.handoff) {
      const many = chosenAnswer(w.approval.question, chosen, text);
      if ('problem' in many) return { ok: false, problem: many.problem };
      this.waiting.delete(approvalId);
      w.resolveAnswer({ ...many, ...(as ? { by: as.by } : {}) });
      this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-decided', level: 'info',
        message: `${who} chose ${many.chosen.length} of the answers${as?.why ? ` — ${as.why}` : ''}`, data: { approvalId, question: true, ...(as ? { by: as.by } : {}) } });
      return { ok: true };
    }
    /*
     * Commands handed over (2026-10-26): what they printed; sent back for a correction, which needs what to correct
     * (2026-10-27); or that the operator will not run them, with a word or none.
     */
    const handed = !!w.approval.question?.handoff;
    const how = handoffOutcomeOf(outcome, ran);
    if (handed && how === 'ran' && !text.trim()) return { ok: false, problem: 'Paste what the commands printed first.' };
    if (handed && how === 'revise' && !text.trim()) return { ok: false, problem: 'Say what to correct first.' };
    if (!handed && !text.trim()) return { ok: false, problem: 'Write the answer first.' };
    this.waiting.delete(approvalId);
    w.resolveAnswer(handed ? { answer: text.trim(), ran: how === 'ran', outcome: how } : { answer: text.trim(), ...(as ? { by: as.by } : {}) });
    this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-decided', level: 'info',
      message: `${who} answered: ${text.trim().slice(0, 200)}${as?.why ? ` — ${as.why}` : ''}`, data: { approvalId, question: true, ...(as ? { by: as.by } : {}) } });
    return { ok: true };
  }

  /**
   * A task's plan, put to the operator (plan mode `approve`, in a run that asks before each command): it
   * waits on the approvals card, on every page, until it is approved, sent back for another, or the task
   * is stopped. See `PlanMode`.
   */
  askPlanApproval(ask: { sessionId: string; taskId: string; title: string; plan: TaskPlan; actor?: Actor; onCard?: (card: CardHandle<PlanAnswer>) => void }, signal: AbortSignal): Promise<{ decision: 'approve' | 'revise' | 'stop'; note?: string; by?: 'kerrigan' }> {
    return new Promise((resolveAnswer) => {
      if (signal.aborted) {
        resolveAnswer({ decision: 'stop' });
        return;
      }
      const approval: PendingApproval = {
        id: newId('a-'),
        sessionId: ask.sessionId,
        taskId: ask.taskId,
        stepId: 0,
        description: `The plan of "${ask.title}" (version ${ask.plan.version})`,
        createdAt: new Date().toISOString(),
        // The chat that wrote it in plan mode, or the lead's plan of two chats.
        actor: ask.actor ?? 'plan',
        plan: { title: ask.title, plan: ask.plan },
      };
      this.waiting.set(approval.id, {
        approval,
        resolve: (d) => resolveAnswer(d.action === 'run' ? { decision: 'approve' } : { decision: 'stop' }),
        resolvePlan: resolveAnswer,
      });
      this.parkLater(approval);
      this.bus.publish({ sessionId: ask.sessionId, taskId: ask.taskId, type: 'approval-requested', level: 'warn',
        message: `the plan of "${ask.title}" (version ${ask.plan.version}) is waiting for you to approve it`, data: { approvalId: approval.id, plan: true } });
      ask.onCard?.(this.cardHandle(approval.id, (a, why) => this.decidePlan(approval.id, a.decision, a.note, { by: 'kerrigan', why })));
    });
  }

  /**
   * Answers a plan waiting for approval: approve it (with a note the chat is given beside it), ask for
   * another (saying what to change), or stop the task.
   */
  decidePlan(approvalId: string, action: 'approve' | 'revise' | 'stop', note?: string, as?: { by: 'kerrigan'; why: string }): { ok: boolean; problem?: string } {
    if (this.parking.has(approvalId)) return { ok: false, problem: SET_ASIDE_NOW };
    const w = this.waiting.get(approvalId);
    if (!w || !w.resolvePlan) return { ok: false, problem: 'That plan is not waiting any more.' };
    const text = (note ?? '').trim();
    if (action === 'revise' && !text) return { ok: false, problem: 'Say what to change in the plan, so the chat knows what the next one must do differently.' };
    // Held to the ceiling only, the settings not read here: the plan's answer that carries it is held to them, longer going as a file.
    if (text.length > INSTRUCTION_CHARS_CEILING) return { ok: false, problem: tooLongProblem('The note', text.length, INSTRUCTION_CHARS_CEILING) };
    this.waiting.delete(approvalId);
    if (action === 'stop' && !as) this.stoppedByOperator.add(this.runKey(w.approval.sessionId));
    w.resolvePlan({ decision: action, ...(text ? { note: text } : {}), ...(as ? { by: as.by } : {}) });
    this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-decided', level: 'info',
      message: `plan: ${action}${text ? ' (with a note)' : ''}${as ? `, by Kerrigan${as.why ? ` — ${as.why}` : ''}` : ''}`, data: { approvalId, action, plan: true, ...(as ? { by: as.by } : {}) } });
    // The operator's Stop on the plan of a chat inside another's run stops the run (see `decide`); Kerrigan's is her own.
    if (action === 'stop' && !as && this.runKey(w.approval.sessionId) !== w.approval.sessionId) void this.stop(w.approval.sessionId).catch(() => undefined);
    return { ok: true };
  }

  /** What waits for the operator; of one session, its worker's included (two chats: they are asked in its conversation). */
  pendingApprovals(sessionId?: string): PendingApproval[] {
    // Kerrigan's (2026-11-12): the cards of the chats she directs, and of their workers, are shown in hers too.
    return [...this.waiting.values()]
      .map((w) => w.approval)
      .filter((a) => !sessionId || this.under(a.sessionId, sessionId))
      .map((a) => {
        const off = this.runAllOff(a);
        return off ? { ...a, runAllOff: off } : a;
      });
  }

  /**
   * What keeps "Run this and the rest" from this command's card, read as the card is shown (2026-11-19): under the
   * default Settings — no isolation — it was offered on every card and refused at every press. Only a command's card
   * has it, and not one that downloads or reaches a platform, which is asked about in every run anyway.
   */
  private runAllOff(a: PendingApproval): PendingApproval['runAllOff'] {
    if (a.plan || a.question || a.retry || a.model || a.network || a.platform || a.folders) return undefined;
    const run = this.running.get(this.runKey(a.sessionId));
    if (!run || run.mode === 'unattended') return undefined;
    return unattendedBlock(run.policy) ?? undefined;
  }

  /**
   * Answers one pending approval.
   *
   * `run-all` is `run` plus a decision about everything after it: the run stops asking. It is
   * here rather than as a separate endpoint because it is the answer to the question on
   * screen, and because the step in front of the operator is the one that earns their trust
   * in the rest. The deny list is untouched by it.
   */
  decide(approvalId: string, action: 'run' | 'skip' | 'abort' | 'run-all'): { ok: boolean; problem?: string } {
    if (this.parking.has(approvalId)) return { ok: false, problem: SET_ASIDE_NOW };
    const w = this.waiting.get(approvalId);
    // Said (bug hunt 2026-11-18): answered "ok: false" with 200, the press looked taken, and the card went on waiting.
    if (!w) return { ok: false, problem: CARD_GONE };
    /*
     * "Run this and the rest" where the run may not go on unasked (policy.lock.json, an empty allowlist, the isolation):
     * it ran the step as "Run", the next was asked again, and nothing said why (bug hunt 2026-11-18). Refused before the
     * card is answered, with the reason; "Run" is there for this step.
     */
    if (action === 'run-all') {
      const run = this.running.get(this.runKey(w.approval.sessionId));
      const blocked = run && run.mode !== 'unattended' ? unattendedPrecondition({ ...run.policy, mode: 'unattended' }) : null;
      if (blocked) return { ok: false, problem: RUN_ALL_REFUSED(blocked) };
    }
    this.waiting.delete(approvalId);
    if (action === 'abort') this.stoppedByOperator.add(this.runKey(w.approval.sessionId));

    if (action === 'run-all') this.setRunMode(this.runKey(w.approval.sessionId), 'unattended');

    const decision: PolicyDecision =
      action === 'run' || action === 'run-all'
        ? { action: 'run', by: 'operator' }
        : action === 'skip'
          ? { action: 'skip', reason: 'skipped by the operator', by: 'operator' }
          : { action: 'abort', reason: 'aborted by the operator', by: 'operator' };
    w.resolve(decision);
    this.bus.publish({ sessionId: w.approval.sessionId, taskId: w.approval.taskId, type: 'approval-decided', level: 'info',
      message: `step ${w.approval.stepId}: ${action}`, data: { approvalId, action } });
    /*
     * "Stop" on the card that asks for the model to be chosen by hand (2026-11-18): the run stops, as the chat's own Stop
     * stops it — nothing failed, the operator stopped. Only the card was answered before: the work then ended "failed"
     * with two chats or Kerrigan, with no Continue, and a single chat was said as a start that did not happen. On the card
     * of a model the bot could not choose, a failure it is, and is said with what the page offers.
     */
    if (w.approval.model?.manual && action === 'abort') void this.stop(w.approval.sessionId).catch(() => undefined);
    /*
     * "Stop the task" or "Abort task" on a card of a conversation inside another's run — the worker of two chats, a chat
     * Kerrigan directs (bug hunt 2026-11-18): it ended only that conversation's task, and the lead, or Kerrigan, was told
     * it stopped and went on. The operator stopped the work: the run stops, as the chat's Stop stops it.
     */
    else if (action === 'abort' && this.runKey(w.approval.sessionId) !== w.approval.sessionId) void this.stop(w.approval.sessionId).catch(() => undefined);
    return { ok: true };
  }

  /**
   * Switches a run between asking and not asking, while it is running.
   *
   * Going to `unattended` also releases whatever is already waiting, because leaving a step
   * on screen asking a question nobody will answer again is the one outcome this must not
   * produce. Going back to `confirm` only affects steps that have not been proposed yet.
   */
  setRunMode(sessionId: string, mode: 'confirm' | 'unattended'): { ok: boolean; mode?: 'confirm' | 'unattended'; reason?: string } {
    const run = this.running.get(sessionId);
    if (!run) return { ok: false };
    if (run.mode === mode) return { ok: true, mode };

    /*
     * "Run the rest without asking" is a request to become an unattended run, so it answers to the
     * same preconditions as one started that way. Refusing here keeps the button honest: it cannot
     * hand out an autonomy the run would not have been allowed to start with.
     */
    if (mode === 'unattended') {
      const blocked = unattendedPrecondition({ ...run.policy, mode });
      if (blocked) return { ok: false, reason: blocked };
    }

    run.mode = mode;
    /*
     * The authorizer's rules read the mode from this same policy object, so it changes with the run.
     * Without this line "run the rest without asking" stopped the asking but left the rules believing
     * a person was watching: the extra unattended rule — no allowed interpreter evaluating a string,
     * no shell inside a shell — was never applied to the steps that followed, exactly the steps no
     * one would read.
     */
    run.policy.mode = mode;
    this.bus.publish({
      sessionId,
      type: 'run-mode-changed',
      level: mode === 'unattended' ? 'warn' : 'info',
      message:
        mode === 'unattended'
          ? 'the rest of this run will execute without asking; denied patterns are still refused'
          : 'every further step will be shown for approval again',
      data: { mode },
    });

    if (mode === 'unattended') {
      for (const [id, w] of this.waiting) {
        if (this.runKey(w.approval.sessionId) !== sessionId) continue;
        // A fetch waits for its own answer: "run the rest without asking" is not an answer to it; nor is a question, nor
        // a platform reached with the operator's access, a read-only program's unclear line, a subtask's retry, or a
        // script the bot wrote that Settings put to the operator first (audit, 2026-10-27: these were let go).
        if (w.approval.network || w.approval.model || w.approval.question || w.approval.plan || w.approval.platform || w.approval.readOnly || w.approval.retry || w.approval.folders) continue;
        if (w.approval.scripts && run.policy.writtenScripts !== 'run') continue;
        // Being set aside by the queue (2026-11-19): its answer is given on the queue's page.
        if (this.parking.has(id)) continue;
        this.waiting.delete(id);
        w.resolve({ action: 'run' });
      }
    }
    return { ok: true, mode };
  }

  runMode(sessionId: string): 'confirm' | 'unattended' | undefined {
    return this.running.get(sessionId)?.mode;
  }


  private webAuthorizer(policy: PolicyConfig, signal: AbortSignal): StepAuthorizer {
    return makeAuthorizer(policy, (step, ctx, held) =>
      new Promise<PolicyDecision>((resolvePromise) => {
        // A stopped run answers before anything else, the mode included: "run the rest without
        // asking" is permission to run the steps of a run that is going, not of one that was stopped.
        if (signal.aborted) {
          resolvePromise({ action: 'abort', reason: 'stopped by the operator', by: 'operator' });
          return;
        }
        // The operator may have pressed "run the rest without asking" on an earlier step.
        // This is checked per step rather than captured once, which is what makes the switch
        // take effect from the very next step instead of the next run. A held step is the
        // exception: it is asked about in an unattended run too, which is the point of holding it.
        const forTheOperator = !!(held?.folders || held?.network || held?.platform || held?.readOnly || (held?.scripts && policy.writtenScripts !== 'run'));
        if (!forTheOperator && this.running.get(this.runKey(ctx.sessionId ?? ''))?.mode === 'unattended') {
          resolvePromise({ action: 'run' });
          return;
        }
        // Approved on the card of the task while the queue had it set aside (2026-10-26): once, as it was approved.
        const ahead = this.approvedAhead.get(this.runKey(ctx.sessionId ?? '')) ?? this.approvedAhead.get(ctx.sessionId ?? '');
        const at = ahead ? ahead.indexOf(step.cmd.trim()) : -1;
        if (ahead && at >= 0) {
          ahead.splice(at, 1);
          this.bus.publish({ sessionId: ctx.sessionId ?? '', taskId: ctx.taskId, type: 'approval-decided', level: 'info', message: `run without asking: the operator approved it on the task's card while the queue had it set aside: ${step.cmd}` });
          resolvePromise({ action: 'run' });
          return;
        }

        const approval: PendingApproval = {
          id: newId('a-'),
          sessionId: ctx.sessionId ?? '',
          taskId: ctx.taskId ?? '',
          stepId: step.id,
          description: `[${step.shell ?? 'pwsh'}] ${step.cmd}`,
          createdAt: new Date().toISOString(),
          ...(ctx.actor ? { actor: ctx.actor } : {}),
          ...(held?.network ? { network: held.network } : {}),
          ...(held?.platform ? { platform: held.platform } : {}),
          ...(held?.folders ? { folders: held.folders } : {}),
          ...(held?.readOnly ? { readOnly: held.readOnly } : {}),
          ...(held?.scripts ? { scripts: held.scripts } : {}),
        };
        this.waiting.set(approval.id, { approval, resolve: resolvePromise });
        this.parkLater(approval);
        this.bus.publish({ sessionId: approval.sessionId, taskId: approval.taskId, type: 'approval-requested', level: 'warn',
          message: held
            ? `held for the operator — ${[held.folders ? `it goes into ${held.folders.join(', ')}, outside the project folders` : '', held.platform ? `it reaches ${held.platform} with the operator's access` : '', held.readOnly ? `set to read only, and ${held.readOnly}` : '', held.network ?? ''].filter(Boolean).join('; ')}: ${approval.description}`
            : `waiting for approval: ${approval.description}`,
          data: { ...approval } });
      }),
      signal,
      { may: (cwd) => this.mayGetFolders(cwd), allow: (dirs) => this.allowFolders(dirs) },
    );
  }

  /** Only a chat working in one of the projects reaches the others (`sessionRoots`): elsewhere a yes would hold for one message. */
  private async mayGetFolders(cwd: string): Promise<boolean> {
    const p = (await this.settings.load()).project;
    return [p.rootDir, ...p.others.map((o) => o.rootDir)].some((d) => !!d?.trim() && folderInside(cwd, d));
  }

  /** The operator's yes on the card (2026-12-30): the folders among the projects in Settings, each under a name of its own. */
  private async allowFolders(dirs: string[]): Promise<void> {
    const p = await this.project();
    const others = p.others.map((o) => ({ name: o.name, rootDir: o.rootDir, level2: o.level2, readOnly: o.readOnly === true }));
    for (const dir of dirs) {
      if ([p.rootDir, ...others.map((o) => o.rootDir)].some((d) => d && sameFolder(d, dir))) continue;
      const taken = new Set([p.name, ...others.map((o) => o.name)].map((n) => (n ?? '').toLowerCase()));
      const base = basename(dir) || dir;
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} (${n})`;
      others.push({ name, rootDir: dir, level2: '', readOnly: false });
    }
    await this.setProject({ others });
  }

  // --- events ---------------------------------------------------------------------------

  recentEvents(sessionId: string): SessionEvent[] {
    return this.bus.recent(sessionId);
  }

  // --- version control ----------------------------------------------------------------------

  /**
   * The run's version control preflight: why the run may not start, said before anything opens the
   * browser, creates a task attempt or emits `task-started`; null when it may.
   *
   * Recorded as it happens, in the run's own log (`session/runLog.ts`) and on each session's event
   * stream: `run-preflight-started`, one `repository-preflight` per repository, `baseline-created` for
   * a starting snapshot taken on the run screen, `snapshot-approval-required` where the operator has a
   * fix to press, then `run-preflight-passed` or `run-preflight-refused`. The browser is asked for
   * only after a pass (`browser-launch-requested`), so the export can show the order.
   */
  private async runPreflight(runId: string, sessionIds: string[], onlyTasks?: ReadonlySet<string>): Promise<string | null> {
    const cfg = await this.settings.load();
    const log: RunLogEntry[] = [];
    const note = (type: RunLogType, message: string, data: Record<string, unknown>, ids: string[], level: 'info' | 'warn' = 'info'): void => {
      log.push({ at: new Date().toISOString(), type, message, data });
      for (const id of ids) this.bus.publish({ sessionId: id, type, level, message, data: { runId, ...data } });
    };
    note('run-preflight-started', `version control preflight for ${sessionIds.length} session(s), before the browser opens`, { sessions: sessionIds }, sessionIds);
    const groups = await this.runVcs(sessionIds, onlyTasks);
    for (const g of groups) {
      const ids = g.sessions.map((x) => x.id);
      const first = ids[0] ? await this.store.getSession(ids[0]) : null;
      const start = first?.vcsStart;
      // Said once, in the first run after the snapshot: a re-run clears `startedAt`, so earlier attempts count too.
      const untouched = !!first && !first.tasks.some((t) => t.startedAt || (t.attempts ?? []).some((a) => a.startedAt));
      if (start?.kind === 'snapshot' && start.snapshot?.approved && untouched) {
        note('baseline-created', `starting snapshot ${start.commit.slice(0, 8)} on ${start.branch ?? '?'}, approved ${start.snapshot.approvedAt ?? ''}${start.snapshot.onBase ? ` on top of "${start.snapshot.fromBranch}"` : ''}`, {
          repoDir: g.repoDir,
          commit: start.commit,
          branch: start.branch,
          approvedAt: start.snapshot.approvedAt,
          onBase: !!start.snapshot.onBase,
          included: start.snapshot.included.length,
        }, ids);
      }
      note('repository-preflight', `${g.repoDir}: ${g.ready ? 'ready' : g.problem ?? 'needs your approval'}`, {
        repoDir: g.repoDir,
        ready: g.ready,
        branch: g.branch,
        head: g.head,
        ...(g.baseBranch ? { baseBranch: g.baseBranch, baseHead: g.baseHead } : {}),
        ...(g.workBranch ? { workBranch: g.workBranch } : {}),
        ...(g.carry ? { carry: g.carry } : {}),
        sessions: g.sessions.map((x) => ({ id: x.id, name: x.name, startFrom: x.startFrom, role: x.role, started: x.started })),
        inputPatterns: g.inputPatterns,
        inputs: g.inputs.map((e) => e.path),
        unrelated: g.unrelated.map((u) => u.path),
        ...(g.problem ? { problem: g.problem } : {}),
      }, ids, g.ready ? 'info' : 'warn');
      const fixes = g.actions.filter((a) => a.available && a.id !== 'review-inputs').map((a) => a.id);
      if (!g.ready && fixes.length > 0) {
        const label: Record<string, string> = {
          'snapshot-on-base': `Create starting snapshot on ${g.baseBranch ?? 'the base branch'}`,
          'snapshot-here': `Create starting snapshot on ${g.branch ?? 'HEAD'}`,
          'use-current-branch': `Use the current branch instead of ${g.baseBranch ?? 'the base branch'}`,
          'allow-snapshot': 'Take uncommitted changes as a starting snapshot',
        };
        note('snapshot-approval-required', `${g.repoDir}: nothing runs until what is not committed there is dealt with. Commit what is not committed in the folder (the Git view), or put it aside ("⎇ New branch from main" → "Put them aside"), then run it again.`, { repoDir: g.repoDir, actions: fixes }, ids, 'warn');
      }
    }
    const open = groups.filter((g) => !g.ready);
    // A task that contradicts itself, said here too: found at its start, it had already cut a branch and used an attempt.
    const contradictions: string[] = [];
    const reposBefore = new Set<string>();
    for (const id of sessionIds) {
      const s = await this.store.getSession(id);
      const repo = s ? trackedRepoOf(s) : '';
      const afterOthers = !!repo && reposBefore.has(resolve(repo).toLowerCase());
      if (repo) reposBefore.add(resolve(repo).toLowerCase());
      const said = s ? await this.contractRefusal(s, onlyTasks, afterOthers) : null;
      if (said) {
        contradictions.push(said);
        // Said once here as what it is; the refusal below names it again with everything else in the way.
        note('task-contract-refused', said, { session: id, contract: true }, [id], 'warn');
      }
    }
    const parts = [
      ...(open.length > 0
        ? [
            'Version control is not ready for this run, so nothing was opened or sent. ' +
              open.map((g) => `${g.repoDir}: ${g.problem ?? 'it needs your approval'}`).join(' ') +
              ' Commit what is not committed in the folder (the Git view), or put it aside ("⎇ New branch from main" → "Put them aside"), then run it again.',
          ]
        : []),
      ...(contradictions.length > 0 ? [`${open.length > 0 ? '' : 'Nothing was opened or sent. '}${contradictions.join(' ')}`] : []),
    ];
    const reason = parts.length === 0 ? null : parts.join(' ');
    if (reason) note('run-preflight-refused', reason, { repositories: open.map((g) => g.repoDir) }, sessionIds, 'warn');
    else note('run-preflight-passed', `version control is ready in ${groups.length} repositor${groups.length === 1 ? 'y' : 'ies'}; the browser may open`, { repositories: groups.map((g) => g.repoDir) }, sessionIds);
    await appendRunLog(cfg.resolved.runsDir, runId, log).catch(() => undefined);
    return reason;
  }

  /**
   * Version control for the sessions of a run, one group per repository, with what can be done about
   * it from the run screen. See `vcs/runPreflight.ts`. Only sessions that have something queued count.
   */
  async runVcs(sessionIds: string[], onlyTasks?: ReadonlySet<string>): Promise<RunVcsGroup[]> {
    await this.init();
    const sessions: Session[] = [];
    for (const id of sessionIds) {
      const s = await this.store.getSession(id);
      if (s && queuedToRun(s, onlyTasks).length > 0) sessions.push(s);
    }
    return await runVcsPreflight(sessions, () => this.store.listSessions());
  }

  /**
   * Why the session's next task cannot start because it contradicts itself — read-only and scoped, or
   * a file check that needs a change the task may not make — or null. The part of the contract that
   * depends on the branch the runner will choose is checked at the task's start, once that is known.
   */
  private async contractRefusal(session: Session, onlyTasks?: ReadonlySet<string>, afterOthers = false): Promise<string | null> {
    const next = queuedToRun(session, onlyTasks)[0];
    if (!next) return null;
    const conflicts = await this.contractFor(session, next, afterOthers);
    return conflicts.length === 0
      ? null
      : `The task "${next.title}" of "${session.name}" contradicts itself, so it was not started and stays queued: ${conflicts.map((c) => c.text).join(' ')} Press "Run this task" on it, in the register or on the session's page, and the smallest change that removes it is offered there; or change the prompt, the checks, the scope or read-only on the session's page, and start again.`;
  }

  /**
   * Each way the task contradicts itself, judged as its next attempt would start, with the ways out
   * (see `ContractFix`). The one judgement behind the refusal at a run's start and behind the fixes
   * the pages offer, so a fix offered is a fix for the refusal the operator was shown.
   */
  private async contractFor(session: Session, next: Task, afterOthers = false): Promise<ContractConflict[]> {
    const cfg = await this.settings.load();
    const work = workingDirFor(session, cfg.resolved.cwd);
    if (isWorkingDirProblem(work)) return [];
    /*
     * The branch the task will be on, where that is known before the run: so a check that expects another
     * branch is refused here too, not after the browser opened and a branch was cut (live run 2026-10-04).
     */
    const prefix = session.vcs?.branchPrefix || 'cop/';
    // By the runner's own rules for the attempt's branch; a task that has run is judged as the attempt it would be queued as.
    const branch = !session.vcs?.enabled
      ? undefined
      : session.vcs.startFrom === 'existing-branch'
        ? session.vcs.existingBranch?.trim() || undefined
        : session.vcs.branchMode === 'per-session'
          ? sessionBranchName(session)
          : nextAttemptBranch({ ...session, vcs: { ...session.vcs, branchPrefix: prefix } }, next);
    const files = await this.contractTree(session, afterOthers).catch((): ContractTree => 'unknown');
    // Input files are carried onto a first start from their last capture: not judged before it (see `contract.ts`).
    const carried = !session.vcsBaseCommit ? inputSettings(session.vcs)?.patterns : undefined;
    const conflicts = await contractConflictsWithFixes(next, work.cwd, repoDirOf(session) || work.cwd, { branch, files, carried }).catch(() => [] as ContractConflict[]);
    // A plan check the runner refuses for its own command line can never run: the task could never pass.
    const roots = sessionRoots(work.cwd, [cfg.project.rootDir, ...cfg.project.others.map((o) => o.rootDir)]);
    const shell = preferredShell(cfg.execution.defaultShell);
    for (const c of next.checks ?? []) {
      const run = c.run?.trim();
      if (!run) continue;
      const why = lineRefusal(run, c.shell ?? shell, c.cwd ? resolve(work.cwd, c.cwd) : work.cwd, cfg.execution, roots);
      if (why) {
        conflicts.push({
          text: `The check "${c.name}" is refused by the runner for its own command line, so it can never run and the task could never pass: ${checkRefusalForOperator(why)}.`,
          fixes: [{ kind: 'drop-check', check: c.name }],
        });
      }
    }
    return conflicts;
  }

  /**
   * Where the next task's file checks can be judged before the run: see `ContractTree`. The folder holds
   * the task's tree only when nothing is still to happen to it first — no update from a remote, no
   * earlier session of the batch in the same repository (`afterOthers`) — and otherwise the commit the
   * task starts from is read where it is already known, or the checks wait for the task's start.
   */
  private async contractTree(session: Session, afterOthers: boolean): Promise<ContractTree> {
    const repo = trackedRepoOf(session);
    if (!repo) return 'tree';
    if (session.vcsBaseCommit) {
      if (session.vcs?.branchMode !== 'per-session') return { ref: session.vcsBaseCommit };
      // A started session goes on from where its last task left its branch: the folder, when still on it.
      const last = [...session.tasks].reverse().find((t) => t.vcs?.branch)?.vcs?.branch;
      const now = await git(repo, ['branch', '--show-current']);
      return last && now.ok && now.stdout === last ? 'tree' : 'unknown';
    }
    if (session.vcsStart?.commit) return { ref: session.vcsStart.commit };
    const how = session.vcs?.startFrom ?? 'head';
    if (how === 'head') return afterOthers ? 'unknown' : 'tree';
    if (how === 'previous-session') return 'unknown';
    const branch = how === 'existing-branch' ? session.vcs?.existingBranch?.trim() : session.vcs?.baseBranch?.trim() || 'main';
    if (!branch) return 'unknown';
    // A remote branch chosen in the start window: its remote-tracking branch, as that window fetched it.
    const ref = how === 'branch' ? baseRefOf(session.vcs).ref : `refs/heads/${branch}`;
    // Brought up to its remote first: what that brings is known only then.
    if (session.vcs?.updateFromRemote !== false && !(how === 'branch' && session.vcs?.baseRemote)) {
      const remotes = await git(repo, ['remote']);
      if (!remotes.ok || remotes.stdout.trim() !== '') return 'unknown';
    }
    const tip = await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return tip.ok && tip.stdout ? { ref: tip.stdout } : 'unknown';
  }

  /**
   * The same rule for one session that has not started, when its turn comes: see `RunDeps.vcsGate`.
   * A session that has started is past its first preparation; its tasks are prepared as they come.
   */
  private async sessionVcsGate(session: Session, onlyTasks?: ReadonlySet<string>): Promise<string | null> {
    const contradiction = await this.contractRefusal(session, onlyTasks);
    if (contradiction) return contradiction;
    if (!session.vcs?.enabled || session.vcsBaseCommit) return null;
    if (queuedToRun(session, onlyTasks).length === 0) return null;
    const [group] = await runVcsPreflight([session], () => this.store.listSessions());
    if (!group || group.ready) return null;
    // The panel is named only where it has a fix to offer: for a chain waiting on its predecessor the remedy is that one's Continue (live run 2026-10-04).
    const panel = group.actions.some((a) => a.available && a.id !== 'review-inputs');
    return `Version control is not ready for "${session.name}", so it did not start and its tasks stay queued: ${group.problem ?? 'it needs your approval'}${panel ? ' Commit what is not committed in the folder (the Git view), or put it aside ("⎇ New branch from main" → "Put them aside"), then run it again.' : ''}`;
  }

  /** Recorded in the run's log just before the browser is opened for it: see `runPreflight`. */
  private async browserRequested(runId: string, sessionIds: string[]): Promise<void> {
    const cfg = await this.settings.load();
    const entry: RunLogEntry = { at: new Date().toISOString(), type: 'browser-launch-requested', message: 'the version control preflight passed; opening the browser', data: { sessions: sessionIds } };
    for (const id of sessionIds) this.bus.publish({ sessionId: id, type: entry.type, level: 'info', message: entry.message, data: { runId, ...entry.data } });
    await appendRunLog(cfg.resolved.runsDir, runId, [entry]).catch(() => undefined);
  }

  /**
   * A session running right now whose commands run in this folder, inside it, or in a folder around it.
   *
   * By where its commands run, the rule `workingDirFor` decides it by: the repository, else the
   * project folder, else `execution.cwd`. Compared as folders, not as equal paths: an audit with
   * version control off whose project is the repository's `web` folder works in the tree a checkout
   * rewrites, and so does a session whose folder holds the repository. Only the same path used to
   * count, and a restore changed files under such a session in the middle of its task.
   */
  private async runningIn(dir: string): Promise<Session | undefined> {
    const here = normaliseDir(dir);
    if (!here) return undefined;
    for (const id of this.running.keys()) {
      const s = await this.store.getSession(id);
      if (!s) continue;
      const there = normaliseDir(repoDirOf(s) || (await this.settings.load()).resolved.cwd);
      if (there && overlaps(here, there)) return s;
    }
    return undefined;
  }

  // --- the project being worked on ---------------------------------------------------------

  /**
   * The folder new sessions start pointed at, and whether it can carry version control.
   *
   * The repository check travels with it because the two questions are always asked together:
   * somewhere to work, and whether that somewhere can be branched and committed.
   */
  /**
   * "Open a folder" in the workbench (second bug hunt, 2026-11-19): the folder becomes the project. It kept the name,
   * the level 2 and "for reference only" of the one before — a folder opened to work in was then for reference only,
   * every change put back, and Kerrigan given another project's notes. One of the other projects comes with its own,
   * and the one before takes its place among them; any other folder comes with what it had when it was the project
   * before, or with nothing, and the one before is remembered with its own.
   */
  async openProjectFolder(dir: string): Promise<ProjectDefault> {
    const target = dir.trim();
    if (!target || !existsSync(target)) throw new Error(`The folder ${target || '(none)'} does not exist on this machine.`);
    type Entry = { rootDir: string; name: string; level2: string; readOnly: boolean };
    await this.settings.update((raw) => {
      const current = ((raw.project as Record<string, unknown>) ?? {}) as Partial<Entry> & { others?: Array<Partial<Entry>>; earlier?: Array<Partial<Entry>> };
      const was: Entry = { rootDir: (current.rootDir ?? '').trim(), name: (current.name ?? '').trim(), level2: current.level2 ?? '', readOnly: current.readOnly === true };
      if (was.rootDir && sameFolder(was.rootDir, target)) return raw;
      const others = (current.others ?? []) as Entry[];
      let earlier = ((current.earlier ?? []) as Entry[]).filter((e) => e.rootDir && !sameFolder(e.rootDir, target) && !(was.rootDir && sameFolder(e.rootDir, was.rootDir)));
      const i = others.findIndex((o) => o.rootDir && sameFolder(o.rootDir, target));
      let next: Entry;
      let nextOthers = others;
      if (i >= 0) {
        const o = others[i]!;
        next = { rootDir: o.rootDir, name: o.name ?? '', level2: o.level2 ?? '', readOnly: o.readOnly === true };
        nextOthers = was.rootDir
          ? others.map((x, j) => (j === i ? { name: was.name || basename(was.rootDir) || was.rootDir, rootDir: was.rootDir, level2: was.level2, readOnly: was.readOnly } : x))
          : others.filter((_, j) => j !== i);
      } else {
        const before = ((current.earlier ?? []) as Entry[]).find((e) => e.rootDir && sameFolder(e.rootDir, target));
        next = { rootDir: target, name: before?.name ?? '', level2: before?.level2 ?? '', readOnly: before?.readOnly === true };
        if (was.rootDir && (was.name || was.level2.trim() || was.readOnly)) earlier = [was, ...earlier].slice(0, 20);
      }
      return { ...raw, project: { ...current, ...next, others: nextOthers, earlier } };
    });
    return await this.project();
  }

  async project(): Promise<ProjectDefault> {
    const cfg = await this.settings.load();
    const rootDir = (cfg.project?.rootDir ?? '').trim();
    /*
     * The branch each folder is on now (operator, 2026-10-20: "show which branch is chosen"), read from git each
     * time, since the operator switches it by hand and the chat works on whatever is checked out.
     */
    const entry = async (name: string, dir: string, level2: string, readOnly: boolean): Promise<ProjectEntry> => {
      const problem = dir ? repoUnusableReason(dir) : 'no folder';
      const branch = dir && problem === null ? await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null) : null;
      return {
        name,
        rootDir: dir,
        repoOk: dir !== '' && problem === null,
        ...(dir && problem ? { repoProblem: problem } : {}),
        ...(branch?.ok && branch.stdout ? { branch: branch.stdout } : {}),
        level2,
        readOnly,
      };
    };
    const main = await entry((cfg.project?.name ?? '').trim(), rootDir, cfg.project?.level2 ?? '', cfg.project?.readOnly === true);
    const others = await Promise.all((cfg.project?.others ?? []).map((o) => entry(o.name, o.rootDir, o.level2 ?? '', o.readOnly === true)));
    return { ...main, others };
  }

  /**
   * Stores the project folder and the other folders the operator works in. A field left out
   * of the patch is kept; an empty `rootDir` clears the default, which is a real choice: it
   * means new sessions go back to starting with nothing chosen.
   *
   * A folder that is not a git repository is allowed here, because this setting is about where
   * the work is, not about version control. What it cannot do is silently promise version
   * control, so the answer says, for each folder, whether it can carry it. What is refused is a
   * folder that is not there, a name used twice, and the default listed again among the others
   * — each of those would be a setting that looks filled in and points nowhere.
   */
  /**
   * Settings saved from their page (operator, 2026-11-03: "when I change a setting, if it can be, let it take effect at
   * once, even while a task is running"). Each run at work takes what can change under a message into its own settings
   * at once — the rules its steps are judged by with them — and the answer says, for the page to show, what did and
   * what waits for the next message or the next chat window. See `config/live.ts`.
   */
  async saveSettings(body: Record<string, unknown>): Promise<SettingsSaved> {
    const saved = await this.settings.save(body);
    const changes: LiveChange[] = [];
    for (const run of this.running.values()) {
      changes.push(run.live.take(saved));
      Object.assign(run.policy, stepRules(run.live.cfg));
      // A lock that holds runs to asking now holds this one too, whatever it started as.
      if (run.policy.lockedToConfirm && run.mode === 'unattended') {
        run.mode = 'confirm';
        run.policy.mode = 'confirm';
      }
    }
    return { ok: true, running: this.running.size, ...mergedChange(changes) };
  }

  async setProject(patch: {
    rootDir?: string;
    name?: string;
    level2?: string;
    readOnly?: boolean;
    others?: Array<{ name: string; rootDir: string; level2?: string; readOnly?: boolean }>;
  }): Promise<ProjectDefault> {
    // Worked out from the file in its turn (see `Settings.update`), so a model chosen at the same
    // moment is kept, and a refusal below leaves the file as it was.
    await this.settings.update((raw) => {
      const current = ((raw.project as Record<string, unknown>) ?? {}) as {
        rootDir?: string;
        name?: string;
        level2?: string;
        readOnly?: boolean;
        others?: Array<{ name: string; rootDir: string; level2?: string; readOnly?: boolean }>;
      };
      const rootDir = patch.rootDir !== undefined ? patch.rootDir.trim() : (current.rootDir ?? '').trim();
      const readOnly = patch.readOnly !== undefined ? patch.readOnly === true : current.readOnly === true;
      const name = patch.name !== undefined ? patch.name.trim() : (current.name ?? '').trim();
      const level2 = patch.level2 !== undefined ? patch.level2 : (current.level2 ?? '');
      // No limit to its length (operator, 2026-11-03: "remove the limit, so it can take megabytes if need be"): each goes
      // into Kerrigan whole, and only the size of a request (`server.ts`) bounds it.
      if (rootDir && !existsSync(rootDir)) throw new Error(`The folder ${rootDir} does not exist on this machine.`);

      /*
       * A project's level 2 is kept with it when the list comes without one — renamed or moved, or saved by a page that
       * does not know the field — matched by its folder, then by its name.
       */
      const before = current.others ?? [];
      const others = (patch.others ?? before).map((o) => {
        const was = before.find((b) => sameFolder(b.rootDir ?? '', o.rootDir ?? '')) ?? before.find((b) => (b.name ?? '').trim() === (o.name ?? '').trim());
        return {
          name: (o.name ?? '').trim(),
          rootDir: (o.rootDir ?? '').trim(),
          level2: o.level2 !== undefined ? o.level2 : (was?.level2 ?? ''),
          // Kept like the level 2 when the list comes without it: a page that does not know the box must not clear it.
          readOnly: o.readOnly !== undefined ? o.readOnly === true : was?.readOnly === true,
        };
      });
      const seen = new Set<string>();
      for (const o of others) {
        if (!o.name) throw new Error(`Every other project needs a name; the one at ${o.rootDir || '(no folder)'} has none.`);
        if (!o.rootDir) throw new Error(`The project "${o.name}" needs a folder.`);
        if (!existsSync(o.rootDir)) throw new Error(`The folder ${o.rootDir} for "${o.name}" does not exist on this machine.`);
        if (sameFolder(o.rootDir, rootDir)) throw new Error(`${o.rootDir} is already the default project; it does not need listing again.`);
        const key = o.name.toLowerCase();
        if (seen.has(key)) throw new Error(`Two projects are named "${o.name}". Names are how the folders are told apart, so each needs its own.`);
        seen.add(key);
      }
      /*
       * A project that may be changed inside one for reference only (bug hunt 2026-11-18): every change made in it would
       * be put back after each step, so no task there could finish. Refused, with what to do. Not the chat's own folder
       * (second bug hunt, 2026-11-19): inside one for reference only, every message there only reads and reports, as
       * Kerrigan's text says and the chat is told — and "Open a folder" can make it so, after which every save of the
       * projects, a name or a level 2, was refused for it.
       */
      const chats = { name: name || rootDir, rootDir, readOnly };
      const all = [chats, ...others].filter((p) => p.rootDir);
      for (const w of all.filter((p) => !p.readOnly && p !== chats)) {
        const r = all.find((p) => p.readOnly && p !== w && folderInside(w.rootDir, p.rootDir));
        if (r) {
          throw new Error(`${w.name} (${w.rootDir}) is inside ${r.name} (${r.rootDir}), which is for reference only: every change made in it would be put back after each step. Untick "for reference only" on ${r.name}, or list for reference only the folders of it beside ${w.name}.`);
        }
      }

      // What the removed Desktop copies left in the stored project is dropped with the next save.
      const { mirror: _m, desktop: _d, mirrorToDesktop: _t, ...rest } = current as typeof current & { mirror?: unknown; desktop?: unknown; mirrorToDesktop?: unknown };
      return { ...raw, project: { ...rest, rootDir, name, level2, readOnly, others } };
    });
    return await this.project();
  }

  // --- the model catalogue ----------------------------------------------------------------

  /**
   * What the picker offered when it was last read, plus the model new sessions start on.
   *
   * The two travel together because the UI shows them in one place: a list to choose from,
   * and which of them is the standing choice.
   */
  async models(): Promise<
    | (ModelCatalogue & { defaultModel: string; defaultLeadModel: string; defaultKerriganModel: string; defaultReviewModel: string })
    | { defaultModel: string; defaultLeadModel: string; defaultKerriganModel: string; defaultReviewModel: string; options: []; readAt: null }
  > {
    await this.init();
    const cfg = await this.settings.load();
    const cached = await this.store.getModels();
    const defaultModel = cfg.copilot.defaultModel ?? '';
    const defaultReviewModel = cfg.copilot.defaultReviewModel ?? '';
    const defaultLeadModel = cfg.copilot.defaultLeadModel ?? '';
    const defaultKerriganModel = cfg.copilot.defaultKerriganModel ?? '';
    return cached
      ? { ...cached, defaultModel, defaultLeadModel, defaultKerriganModel, defaultReviewModel }
      : { defaultModel, defaultLeadModel, defaultKerriganModel, defaultReviewModel, options: [], readAt: null };
  }

  /**
   * Sets the model a new session's independent review starts on. An empty name clears it,
   * which means the review runs on the session's own model — the weaker choice, and the one
   * every session had before this existed.
   */
  /** Sets the model the lead of two chats starts on (2026-10-23). An empty name leaves its chat on whatever it is. */
  async setDefaultLeadModel(name: string): Promise<{ defaultLeadModel: string }> {
    await this.init();
    await this.settings.update((raw) => ({ ...raw, copilot: { ...((raw.copilot as Record<string, unknown>) ?? {}), defaultLeadModel: name.trim() } }));
    this.bus.publish({
      sessionId: '*',
      type: 'default-lead-model-changed',
      level: 'info',
      message: name.trim() ? `the lead of two chats will start on ${name.trim()}` : 'the lead of two chats leaves the chat on its model',
    });
    return { defaultLeadModel: name.trim() };
  }

  /** Sets the model Kerrigan's conversation starts on (2026-11-13). An empty name: the lead's, else the worker's. */
  async setDefaultKerriganModel(name: string): Promise<{ defaultKerriganModel: string }> {
    await this.init();
    await this.settings.update((raw) => ({ ...raw, copilot: { ...((raw.copilot as Record<string, unknown>) ?? {}), defaultKerriganModel: name.trim() } }));
    this.bus.publish({
      sessionId: '*',
      type: 'default-kerrigan-model-changed',
      level: 'info',
      message: name.trim() ? `Kerrigan will start on ${name.trim()}` : "Kerrigan starts on the lead's model",
    });
    return { defaultKerriganModel: name.trim() };
  }

  async setDefaultReviewModel(name: string): Promise<{ defaultReviewModel: string }> {
    await this.init();
    await this.settings.update((raw) => ({ ...raw, copilot: { ...((raw.copilot as Record<string, unknown>) ?? {}), defaultReviewModel: name.trim() } }));
    this.bus.publish({
      sessionId: '*',
      type: 'default-review-model-changed',
      level: 'info',
      message: name.trim() ? `new sessions will be reviewed by ${name.trim()}` : 'new sessions will be reviewed by their own model',
    });
    return { defaultReviewModel: name.trim() };
  }

  /**
   * Sets the model new sessions will start on. An empty name clears it.
   *
   * Stored in `data/settings.json` next to the rest of the configuration rather than in the
   * model cache, because it is a preference of this operator, not a fact about the chat: a
   * refresh of the list must not be able to change it, and clearing the cache must not lose it.
   */
  async setDefaultModel(name: string): Promise<{ defaultModel: string }> {
    await this.init();
    await this.settings.update((raw) => ({ ...raw, copilot: { ...((raw.copilot as Record<string, unknown>) ?? {}), defaultModel: name.trim() } }));
    this.bus.publish({
      sessionId: '*',
      type: 'default-model-changed',
      level: 'info',
      message: name.trim() ? `new sessions will start on ${name.trim()}` : 'new sessions will start on the chat default',
    });
    return { defaultModel: name.trim() };
  }

  /**
   * Reads the model picker from the live chat and caches what it says.
   *
   * Expensive and exclusive: it launches the browser with the bot profile, which is the same
   * profile a run needs, so it cannot happen while a session is running. That is also why the
   * UI never does this by itself — the user asks for it, and knows a window will open.
   *
   * Nothing here decides what a "valid" model is. Whatever the chat lists is what the user
   * gets to choose from, which is the only way this keeps working when Microsoft changes the
   * line-up.
   */
  /**
   * "Sign in" from Settings: what `cop login` does, from the page.
   *
   * Opens Edge with the bot's own profile — the one in Settings, which is the one every run uses —
   * and waits for the operator to sign in to Microsoft 365 Copilot. With an account, the profile is
   * signed out first and the chat asked for that account, because Edge on a work machine otherwise
   * signs the profile in with whatever account Windows knows. The bot never types a credential:
   * the person signs in, completes any verification, and the window closes once the chat is there.
   *
   * The request stays open until then (up to `copilot.signInTimeoutSec`). It takes the browser like
   * a run does, so it is refused while a run or a reading of the models has it, and they are while
   * it is open.
   */
  async login(account?: string): Promise<{ ok: boolean; accounts: string[]; account?: string; matched?: boolean; message: string }> {
    const upn = account?.trim() || undefined;
    if (upn && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(upn)) {
      throw new Error(`"${upn}" is not an account address. Give the work or school address, for example name@company.com, or leave it empty.`);
    }
    // The run's own window waits for exactly that (2026-11-19): it was refused "once the run has finished", which never came.
    if (this.signInAsked.size > 0 && this.running.size > 0) throw new Error(SIGN_IN_IN_THE_RUNS_WINDOW);
    const claim = this.claimBrowser({ kind: 'login' });
    if ('refused' in claim) throw new Error(claim.refused);
    let transport: ChatTransport | null = null;
    try {
      await this.init();
      const cfg = await this.settings.load();
      transport = createTransport({
        // The box to write in by Settings' locator (2026-11-17): the sign-in ends when it shows; one that finds nothing is kept.
        ...(cfg.copilot.chatLocators ? { chatLocators: cfg.copilot.chatLocators } : {}),
        builtInSteps: cfg.copilot.builtInSteps,
        extraSteps: cfg.copilot.extraSteps,
        onEvent: (event, detail) => {
          if (event === 'locator-missing' && detail) this.recordLocatorFailure(detail);
        },
        profileDir: cfg.resolved.profileDir,
        transportDir: join(cfg.resolved.runsDir, '_login'),
        chatUrl: cfg.copilot.url,
        channel: cfg.copilot.channel,
        // Always on screen, whatever Settings say: a person has to see the window to sign in.
        headless: false,
        replyTimeoutMs: 60_000,
        signInTimeoutMs: cfg.copilot.signInTimeoutSec * 1000,
        humanWaitMs: cfg.copilot.signInTimeoutSec * 1000,
        keepFailurePage: cfg.copilot.keepFailurePage,
      });
      await this.closeChatWindow('signing in needs the browser');
      await transport.open();
      if (upn) {
        await transport.signOut();
        await transport.gotoChatAs(upn, cfg.copilot.url);
      }
      await transport.ensureSignedIn(upn ? undefined : cfg.copilot.url);
      const accounts = await transport.findAccountsInPage();
      if (!upn) {
        return {
          ok: true,
          accounts,
          message: accounts.length > 0 ? `Signed in. The page shows: ${accounts.join(', ')}.` : 'Signed in.',
        };
      }
      const matched = accounts.some((a) => a.toLowerCase() === upn.toLowerCase());
      if (matched) return { ok: true, accounts, account: upn, matched, message: `Signed in as ${upn}.` };
      if (accounts.length > 0) {
        return {
          ok: false,
          accounts,
          account: upn,
          matched,
          message: `Signed in, but not as ${upn}: the page shows ${accounts.join(', ')}. Sign in again and choose "Use another account".`,
        };
      }
      return { ok: true, accounts, account: upn, message: `Signed in. The account could not be read from the page, so ${upn} is not confirmed.` };
    } finally {
      // Always closed: a window left open keeps the profile locked, and the next run would fail on it.
      await transport?.close().catch(() => undefined);
      this.releaseBrowser(claim.holder);
    }
  }

  async refreshModels(): Promise<ModelCatalogue> {
    // Asked of the one claim every window goes through (see `browser`), before anything is waited
    // for. It used to count the sessions running, which is none in the moment between two
    // sessions of a batch, while the batch's window is still open.
    const claim = this.claimBrowser({ kind: 'models' });
    if ('refused' in claim) throw new Error(claim.refused);
    let transport: ChatTransport | null = null;
    try {
      await this.init();
      const cfg = await this.settings.load();
      transport = createTransport({
        profileDir: cfg.resolved.profileDir,
        transportDir: join(cfg.resolved.runsDir, '_models'),
        chatUrl: cfg.copilot.url,
        channel: cfg.copilot.channel,
        headless: cfg.copilot.headless,
        keepFailurePage: cfg.copilot.keepFailurePage,
        // The rows' locator reads the names (Settings' own, 2026-10-24).
        ...pickerOptions(cfg),
        onEvent: (event, detail) => this.onReadingEvent(event, detail),
      });
      await this.closeChatWindow('reading the models needs the browser');
      await transport.open();
      await transport.ensureSignedIn(undefined, { boxNotWaited: true });
      const { options, current, note } = await transport.listModels();
      const catalogue: ModelCatalogue = { options, current: current ?? undefined, readAt: new Date().toISOString(), note };
      await this.store.saveModels(catalogue);
      // A saved choice the page now offers under another name follows it here, as a run does (see `modelMatch.ts`).
      const saved = cfg.copilot;
      const work = (saved.defaultModel ?? '').trim();
      const review = (saved.defaultReviewModel ?? '').trim();
      const lead = (saved.defaultLeadModel ?? '').trim();
      const kerrigan = (saved.defaultKerriganModel ?? '').trim();
      const workNow = work ? pageModelFor(work, options) : null;
      const reviewNow = review ? pageModelFor(review, options) : null;
      const leadNow = lead ? pageModelFor(lead, options) : null;
      const kerriganNow = kerrigan ? pageModelFor(kerrigan, options) : null;
      if (workNow && !sameModel(workNow.name, work)) await this.setDefaultModel(workNow.name);
      if (reviewNow && !sameModel(reviewNow.name, review)) await this.setDefaultReviewModel(reviewNow.name);
      if (leadNow && !sameModel(leadNow.name, lead)) await this.setDefaultLeadModel(leadNow.name);
      if (kerriganNow && !sameModel(kerriganNow.name, kerrigan)) await this.setDefaultKerriganModel(kerriganNow.name);
      return catalogue;
    } finally {
      this.readingSignIn = false;
      await transport?.close().catch(() => undefined);
      this.releaseBrowser(claim.holder);
    }
  }

  /**
   * What the window of a reading says (the models, "Check the locators"): a locator that found nothing is kept; a sign-in
   * it waits for is said on the tab and on the page that asked (2026-11-19), where there was only a button that went on
   * turning.
   */
  private onReadingEvent(event: string, detail?: Record<string, unknown>): void {
    if (event === 'locator-missing' && detail) this.recordLocatorFailure(detail);
    if (event === 'locator-found' && detail) this.locatorFound(detail);
    if (event === 'models-read') this.pickerWorked(event, detail);
    if (event === 'sign-in-required') this.readingSignIn = true;
    if (event === 'signed-in') this.readingSignIn = false;
  }

  /**
   * "Check the locators" (operator, 2026-11-17): the Copilot window opened as for reading the models, each of the chat's
   * locators looked for (`checkLocators`, which only reads and looks), and the window closed. One that found nothing is
   * kept as a failure (its field red, its HTML kept); one found whose failure is still kept has it taken away: it works
   * again. The box itself not found: the chat did not open, said for the box, the others not looked for.
   */
  async checkLocators(): Promise<{ checkedAt: string; results: LocatorCheck[] }> {
    const claim = this.claimBrowser({ kind: 'locators' });
    if ('refused' in claim) throw new Error(claim.refused);
    let transport: ChatTransport | null = null;
    try {
      await this.init();
      const cfg = await this.settings.load();
      transport = createTransport({
        profileDir: cfg.resolved.profileDir,
        transportDir: join(cfg.resolved.runsDir, '_locators'),
        chatUrl: cfg.copilot.url,
        channel: cfg.copilot.channel,
        headless: cfg.copilot.headless,
        keepFailurePage: cfg.copilot.keepFailurePage,
        ...pickerOptions(cfg),
        onEvent: (event, detail) => this.onReadingEvent(event, detail),
      });
      await this.closeChatWindow('checking the locators needs the browser');
      await transport.open();
      let results: LocatorCheck[];
      try {
        // A step of the operator's own that is not there does not stop a check, which only reads: each is looked for below.
        await transport.ensureSignedIn(undefined, { stepsLookOnly: true, boxNotWaited: true });
        results = await transport.checkLocators();
      } catch (e) {
        if (!(e instanceof LocatorMissing) || e.key !== 'composer') throw e;
        results = CHAT_LOCATOR_KEYS.map((key): LocatorCheck => (key === 'composer' ? { key, status: 'none', count: 0 } : { key, status: 'not-here', count: 0, note: 'noChat' }));
      }
      // Found now: no longer a failure, whatever was kept.
      const kept = await this.locatorFailures.list();
      for (const r of results) if (r.status === 'found' && kept.some((f) => f.key === r.key)) await this.locatorFailures.dismiss(r.key);
      return { checkedAt: new Date().toISOString(), results };
    } finally {
      this.readingSignIn = false;
      await transport?.close().catch(() => undefined);
      this.releaseBrowser(claim.holder);
    }
  }

  // --- the registry ---------------------------------------------------------------------

  // --- environment ----------------------------------------------------------------------

  /** Opens the machine's own folder dialog and reports what was picked. */
  async browseFolder(start?: string): Promise<FolderPick> {
    return await pickFolder(start);
  }

  /**
   * The bot's folder chosen on the System page (operator, 2026-10-22): `dir`, or `null` for the default; with `copy`,
   * what is in the folder now goes there too. Read at the next start; refused while work goes on, for a clone, or for
   * a folder that cannot be the bot's.
   */
  async setHome(dir: string | null, copy: boolean): Promise<{ home: string; copied: string[]; aside: string[]; asideDir?: string; restart: true }> {
    const layout = this.layout;
    if (layout.mode !== 'package') throw new Error('A clone keeps its records in the clone (data/ and runs/); start it with COP_DATA_DIR set to keep them elsewhere.');
    if (layout.homeFrom === 'env') throw new Error(`COP_HOME places the bot's folder (${layout.homeDir}); change or remove it where it is set.`);
    if (this.running.size > 0) throw new Error('Work is going on: stop it, or let it end, before moving the bot\'s folder.');
    if (dir !== null) {
      const refused = homeRefusal(dir, layout);
      if (refused) throw new Error(refused);
    }
    if (copy) {
      // Its files are in use while its window is open: closed first, as another run would close it.
      await this.closeChatWindow('the bot\'s folder is being copied');
      const cfg = await this.settings.load();
      const holders = findEdgeUsingProfile(cfg.resolved.profileDir);
      if (Array.isArray(holders) && holders.length > 0) throw new Error(`Edge has the bot's profile open (pid ${holders.slice(0, 4).map((h) => h.pid).join(', ')}): close that window, then copy.`);
    }
    /*
     * A profile the settings name in the folder left behind would stay there: it follows the folder instead. Before the
     * copy, so the settings copied over say so too; for this process it is the same folder, the default one.
     */
    await this.settings.update((raw) => {
      const copilot = (raw.copilot as Record<string, unknown> | undefined) ?? {};
      if (typeof copilot.profileDir === 'string' && resolve(copilot.profileDir).toLowerCase() === resolve(join(layout.homeDir, 'edge-profile')).toLowerCase()) {
        const { profileDir: _gone, ...rest } = copilot;
        return { ...raw, copilot: rest };
      }
      return raw;
    });
    const chosen = chooseHome(layout, dir, copy);
    console.log(`[home] the bot's folder will be ${chosen.home} from its next start${chosen.copied.length ? ` (copied: ${chosen.copied.join(', ')})` : ''}${chosen.asideDir ? `; what it had put aside in ${chosen.asideDir}` : ''}`);
    return { ...chosen, restart: true };
  }

  async doctor(): Promise<Record<string, unknown>> {
    const cfg = await this.settings.load();
    const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
    const holders = findEdgeUsingProfile(cfg.resolved.profileDir);
    // Whose Edge it is: the bot's own — a run's, or its chat window kept open between messages — or another's.
    const holder = profileHolder(holders, process.pid);
    const layout = this.layout;
    return {
      // Which copilot-operator this is: `cop --version` without a terminal.
      version: botVersion(),
      node: process.versions.node,
      edge: edge ?? null,
      profileDir: cfg.resolved.profileDir,
      profileExists: existsSync(cfg.resolved.profileDir),
      profileHeldBy: Array.isArray(holders) ? holders.map((h) => h.pid) : 'unknown',
      /*
       * Whose Edge holds the profile (2026-10-22). While a run is going, Edge is open on it by the runner; between
       * messages the chat's window stays open by the bot too, and the warning "close this Edge window, a run would
       * fail" was shown then, when it was false: it counted only runs. An Edge the bot's API started is its own.
       */
      profileHolder: holder === 'own' ? (this.running.size > 0 ? 'own-run' : 'own-window') : holder,
      botRunning: this.running.size > 0,
      // The bot's folder (2026-10-22): where it is, where it would be by default, and what was chosen for the next start.
      install: layout.mode,
      home: layout.homeDir,
      homeFrom: layout.homeFrom,
      homeDefault: layout.mode === 'package' ? defaultHome() : null,
      homeNext: layout.mode === 'package' && layout.homeFrom !== 'env' ? (chosenHome() ?? defaultHome()) : null,
      homeMovedFrom: movedFrom(layout.homeDir),
      settingsFile: join(this.dataDir, 'settings.json'),
      cwd: cfg.resolved.cwd,
      runsDir: cfg.resolved.runsDir,
      dataDir: this.dataDir,
      mode: cfg.execution.mode,
      /*
       * Where the bot is running. The only thing that actually contains a command once it runs, and
       * until now the one thing the System page could not show: a machine that ignored the README's
       * recommendation looked exactly like one that had followed it. The claim is the operator's and
       * is shown as a claim; the signals are what can be read. See `exec/isolation.ts`.
       */
      isolation: assessIsolation(cfg.execution.isolation, readIsolationSignals()),
      folderDialog: process.platform === 'win32',
    };
  }
}

/**
 * Which run folder a request may read.
 *
 * Without a `runId` it is the task's current one. With one, it must be a run this task owns:
 * the current attempt or one of the archived ones. Anything else returns null rather than a
 * path, so a crafted id cannot walk out of the task's own history.
 */
function resolveRunId(task: Task | undefined, requested?: string): string | null {
  if (!task) return null;
  if (!requested) return task.runId ?? null;
  const owned = [task.runId, ...(task.attempts ?? []).map((a) => a.runId)].filter(Boolean) as string[];
  return owned.includes(requested) ? requested : null;
}

/** What the person fixed of how Kerrigan's messages run, kept only as it can be: each 'on' or 'off', or left to her. */
export function kerriganHowOf(raw: unknown): KerriganHow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const how: KerriganHow = {};
  for (const key of ['planMode', 'twoChats', 'review'] as const) {
    const v = (raw as Record<string, unknown>)[key];
    if (v === 'on' || v === 'off') how[key] = v;
  }
  return Object.keys(how).length > 0 ? how : undefined;
}
