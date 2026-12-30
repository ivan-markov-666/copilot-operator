/**
 * The domain the UI and the API talk about.
 *
 * A **session** is one Copilot conversation. Inside it, **tasks** run one after another,
 * each with its own level-2 instructions and its own prompt. Level 1, the contract with the
 * runner, is sent once at the start of the conversation and applies to every task in it.
 *
 * Everything here is plain data that survives a restart: sessions are JSON files under the
 * data directory, and the heavy artefacts of a task (reports, replies, step logs) live in the
 * run folder the task points at.
 */
import type { Handoff } from './handoff.js';
import type { Interruption } from './interruption.js';
import type { ChatPointer } from '../transport/chatSession.js';
import type { ShellInventory } from '../exec/shells.js';
import type { UnattendedBlock } from '../exec/policy.js';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting-approval'
  | 'done'
  /**
   * The task reached its end and the work was not done, because something was in the way.
   *
   * Kept apart from `failed` on purpose. `failed` is the machine's word: a command died, the
   * contract was broken, a check would not pass. `blocked` is a judgement reported by the model
   * doing the work — it tried several approaches, none of them worked, and it says which ones
   * and what it needs. That is a result somebody can act on, and burying it in `failed` would
   * throw away the one part of the outcome that was worth reading.
   */
  | 'blocked'
  | 'failed'
  | 'aborted'
  | 'limit-reached';

export type SessionStatus = 'idle' | 'running' | 'stopping';

/** One instruction not followed as written: which, what was done instead, and why. */
export type TaskDeviation = { instruction: string; did: string; why: string };

/** One review finding the model said was wrong: which (by id), why, and what shows it. */
export type TaskDispute = { finding: string; why: string; evidence: string };

/** The machine's tools at the time a task ran. `null` is "not found on this machine". */
export type TaskEnvironment = {
  collectedAt: string;
  os: string;
  node: string;
  npm: string | null;
  git: string | null;
  pwsh: string | null;
  powershell: string | null;
  /**
   * Which shells the machine had, and where. Optional because a task recorded before the runner
   * looked for them has no answer to give, and inventing one would be worse than the gap.
   */
  shells?: ShellInventory;
  /**
   * Which shell a step or a check that named none actually got on this run.
   *
   * Optional for the same reason `shells` is, and worth storing rather than deriving: deriving it
   * needs `execution.defaultShell`, which is not in the record, and two readers deriving it
   * separately is how the environment manifest and the export came to name different shells for
   * one run.
   */
  defaultShell?: 'pwsh' | 'powershell' | 'cmd';
  edge: { path: string; version: string | null } | null;
};

/**
 * A check a reviewer gave with a finding, kept with the task for every later attempt.
 *
 * `active` runs in the gate with the operator's checks. `suspended` is what a dispute does to
 * it: not run until the next review rules — reactivated if that review raises the finding
 * again, dropped if it does not. A derived check sends the work back like any other, but it
 * never ends a task on its own: with the rounds spent and only derived checks failing, the
 * work goes to the reviewer with those failures named, because a check written by one
 * reviewer is outranked by the next reviewer's judgement, not by a counter.
 */
export type TaskReviewCheck = {
  check: TaskCheck;
  /** The finding it came from, `r1f2` (`a2r1f2` on the task's second attempt), and what that finding said. */
  findingId: string;
  what: string;
  where?: string;
  round: number;
  /** Which attempt of the task the finding was made on. */
  attempt: number;
  state: 'active' | 'suspended' | 'dropped';
  /** Why it was dropped, when that was not a review's verdict: the task was given a new prompt. */
  droppedBecause?: string;
};

/** What editing a task, or queueing it again with changes, may change. See `applyTaskPatch` in store.ts. */
export type TaskPatch = Partial<Pick<Task, 'title' | 'level2' | 'prompt' | 'vcsPlan' | 'checks' | 'readOnly' | 'scope'>>;

/** A skill as a task carries it: its name, when it is for, and its instructions. See `skills` in config/schema.ts. */
export type TaskSkill = { name: string; description: string; text: string };

export type Task = {
  id: string;
  title: string;
  /** Level 2: project, domain and team instructions. Written by the user, saved per task. */
  level2: string;
  /** The task itself. */
  prompt: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** How long it was paused ("Pause" to "Continue"), in ms: not counted against its minutes (2026-10-21). */
  pausedMs?: number;
  /** Folder name under `runs/` holding this task's artefacts, once it has started. */
  runId?: string;
  iterations: number;
  /** The exact text that opened the task in the chat, saved so the UI can show it. */
  firstMessage?: string;
  /** Copilot's closing explanation of what was done and what the result is. */
  summary?: string;
  /** The raw markdown of the last reply, for the record. */
  finalReply?: string;
  /** Why the task ended, when it did not end with `done`. */
  reason?: string;
  /**
   * Instructions the model could not follow as written, with what it did instead and why.
   * Declared by the model in its replies and kept here, because a decision taken in a chat
   * and written only in a note is a decision nobody made.
   */
  deviations?: TaskDeviation[];
  /** Review findings the model disputed, with its evidence. The next reviewer was told. */
  disputes?: TaskDispute[];
  /**
   * Checks that reviewers gave with their findings. Not cleared by a re-run: what one review
   * noticed is arithmetic for every attempt after it.
   */
  reviewChecks?: TaskReviewCheck[];
  /**
   * Processes tied to the project that were still running when the task, or one of its
   * reviews, ended — stopped by the runner and written down with where they came from.
   */
  leftovers?: Array<{ pid: number; name: string; command: string; ports: number[]; by: string }>;
  /**
   * Set when the attempt ended on a fault of the means rather than of the work (2026-10-25): `transport`, the chat or the
   * browser failed under it (the runner's catch-all); `shell`, the commands could not be run at all. What a subtask of
   * two chats reads to say whether it may be tried again (`classifySubtaskEnd`).
   */
  failure?: { kind: 'transport' | 'shell'; detail: string };
  /**
   * A task of the queue that waited for the operator longer than the queue allows (2026-10-26): set aside, so the
   * queue went on with the next task, with what it waited for kept — to be answered when the operator is back — and,
   * once answered, carried on from where it stopped. See `Parked`.
   */
  parked?: Parked;
  /**
   * The machine's tools as they were when the task ran: the layer under the project's
   * lockfile. Two runs of one plan a day apart got different major versions of everything
   * `npm install` fetched, and this is where that difference is read from.
   */
  environment?: TaskEnvironment;
  /** Path of the consolidated text log of everything executed, relative to the run folder. */
  logFile?: string;
  /**
   * Which attempt the fields above describe. 1 for the first run, and one higher every time
   * the task is sent back to the queue. It is also what keeps the attempts apart on disk:
   * each one gets its own folder under `runs/`, so re-running never overwrites the record of
   * what happened last time.
   */
  attempt?: number;
  /**
   * Set when this attempt continues the one before it rather than starting over — "Continue" on a
   * task that stopped at the runner's limit. The next run stays in the same conversation and on
   * the same branch, and opens with "carry on from where you stopped" instead of the task again.
   */
  continuing?: TaskContinuation;
  /**
   * Where an attempt was when the bot stopped under it — power, a shutdown, Ctrl+C, a crash —
   * read from its run folder at the next start (see `session/interruption.ts`). Present on a task
   * the recovery closed as aborted; it is what lets "Continue" carry the task on in its chat and
   * tell the chat exactly which of its steps ran.
   */
  interruption?: Interruption;
  /**
   * Set when a task that ended done is given a new prompt: the next attempt works on that
   * attempt's branch, with its finished work in the tree, and is told the instruction is new and
   * builds on it. Apart from `continuing`, which carries on the same assignment where it stopped:
   * here the assignment has changed, and saying "carry on" would have the chat ignore the change.
   */
  buildsOn?: { fromAttempt: number };
  /** Attempts that have already finished, oldest first. */
  attempts?: TaskAttempt[];
  /** The press of a start button this attempt belonged to. */
  runGroup?: TaskRunGroup;
  /** What version control did for the current attempt. */
  vcs?: TaskVcs;
  /** The plan this attempt made before it changed anything, in plan mode. See `TaskPlan`. */
  plan?: TaskPlan;
  /**
   * Who is at work on it right now (operator, 2026-10-22: "show clearly what the bot is doing and who works — plan
   * mode, the lead, the worker, the reviewer"): set by the runner as the work passes from one to another, gone when
   * the attempt ends.
   */
  acting?: Acting;
  /**
   * What the operator told the chat about this task besides its prompt (2026-10-14: "the user must be able to
   * add more information to a task"): each note goes out with the next message — the opening of its next
   * attempt, or the next report while it runs — and is marked sent then. Kept across attempts.
   */
  notes?: TaskNote[];
  /** The operator accepted the task as done though it did not end so (2026-10-14), and what it was before. */
  accepted?: { at: string; note?: string; was: TaskStatus; reason?: string };
  /**
   * A chat message's checkpoint (2026-10-17): the folder as it was just before the message first ran, which
   * "go back to before this message" puts back. See `session/checkpoint.ts`.
   */
  checkpoint?: { commit: string; head: string; branch: string; at: string };
  /**
   * A message of a conversation in the two-chat mode (operator, 2026-10-20): what its lead did — each of its replies,
   * the subtasks it gave the worker, the questions it put to the operator — and the evidence of the result it
   * delivered, which is the task's `summary`. See `orchestrator/leadRunner.ts`.
   */
  lead?: LeadRecord;
  /** A worker's subtask: the lead's message it is part of, and which of its subtasks it is. */
  fromLead?: { sessionId: string; taskId: string; n: number };
  /**
   * A message of a conversation Kerrigan directs (operator, 2026-11-12): what she did — the messages she sent to the
   * chats and with which settings, the cards of theirs she answered and why, what she asked the operator, and her report,
   * which is the task's `summary`. See `orchestrator/kerriganRunner.ts`.
   */
  kerrigan?: KerriganRecord;
  /** A message Kerrigan sent to a chat: her message it is part of, and which of hers it is. */
  fromKerrigan?: { sessionId: string; taskId: string; n: number };
  /**
   * The skill the message was sent with (2026-10-21), as it read then: a later edit in Settings does not change what
   * this task was told. Sent with its opening; a worker's subtask carries its lead's.
   */
  skill?: TaskSkill;
  /**
   * Kerrigan directs (operator, 2026-11-23): the person chose "no skill" for this message of theirs, so every message she
   * sends to a chat for it goes without one. With `skill` set instead, every one goes with that skill; neither, hers to
   * choose.
   */
  noSkill?: boolean;
  /** What version control was *asked* to do for this task, as opposed to what it did. */
  vcsPlan?: TaskVcsPlan;
  /**
   * What must be true before this task is allowed to end.
   *
   * Empty or absent means the task ends when Copilot says it has, which is how every task
   * behaved before checks existed.
   */
  checks?: TaskCheck[];
  /** How the checks turned out the last time they ran. */
  checkResults?: TaskCheckResult[];
  /** Turns the independent review off for this one task. Absent means the session decides. */
  reviewEnabled?: boolean;
  /**
   * The task must not change files. The runner fails it if the working tree changed when it
   * ends, and still commits the change on its branch so nothing is lost. A flag rather than a
   * sentence, because a sentence is advice: a smoke test told to change nothing renamed the
   * page's labels when a reviewer asked.
   */
  readOnly?: boolean;
  /**
   * The paths the task may change (repository-relative files, folders or patterns). Absent means
   * anywhere. The runner puts back changes outside it after every round of steps. See `vcs/scope.ts`.
   */
  scope?: string[];
  /**
   * Files the task is to produce as evidence, repository-relative patterns. Kept with the attempt's
   * record when the task creates or changes them, as the session's artifacts are, even outside the
   * artifact patterns. See `vcs/artifacts.ts`.
   */
  outputs?: string[];
  /** Changes the runner put back because they were outside `scope`, over the whole attempt. */
  scopeReverted?: string[];
  /**
   * The files the attempt changed, read from the working tree, when no commit records them: version
   * control off, or commits off. With a commit, `vcs.files` says it.
   */
  treeChanged?: string[];
  /** The operator's input files the runner put back because the task changed them; see `UserInputs`. */
  inputsRestored?: string[];
  /** Files kept with the attempt's record under `artifacts/project/`; see `VersionControl.artifacts`. */
  artifactsKept?: Array<{ path: string; size: number; sha256: string }>;
  /** How the attempt ended, in one fixed shape the runner puts together. See `session/handoff.ts`. */
  handoff?: Handoff;
  /** What went wrong on the way, counted by the runner; the register adds them up. Absent on older tasks. */
  stats?: TaskStats;
  /**
   * Why an attempt stopped, when its status does not say it: a success, a business blocker the chat
   * reported and a plain failed check need none. `format-repair-exhausted` (limit-reached: the chat's
   * replies failed the format more times in a row than `limits.maxFormatRetries` allows; continued
   * in the same chat), `contract-conflict` (blocked before starting: the task contradicts itself),
   * `no-progress` (blocked: a loop, see orchestrator/progress.ts), `invalid-check` (failed: every
   * failing check was refused before it ran, so the checks are wrong, not the work), `environment`
   * (failed: the machine lacks the shell a step or check needs).
   */
  stopCode?: 'format-repair-exhausted' | 'contract-conflict' | 'no-progress' | 'invalid-check' | 'environment';
  /**
   * The setting whose limit ended this attempt, when one did. See `TaskLimit` and `isContinuable`.
   * Kept apart from the status: a task out of rounds of fixing still reads `failed` or `blocked`,
   * because its checks or its review did say no, but it is also one "Continue" can carry on.
   */
  limit?: TaskLimit;
  /**
   * Set on an attempt the runner started by itself, in a fresh conversation, after the one before
   * it ended blocked (`limits.retryBlockedInFreshChat`). Absent on one a person started.
   */
  freshRetry?: boolean;
  /** What the independent review concluded, once it has run. */
  review?: TaskReview;
};

/**
 * The press of a start button that a task ran under.
 *
 * Tasks do not remember who started them, and by the time anyone reads the register the batch
 * that ran them is gone: it lives in memory and does not survive a restart. So the fact is
 * written onto each task as it starts. It answers the question the register could not: which
 * of these ran together, in one window, as one decision — as opposed to happening to sit next
 * to each other because they were both queued.
 *
 * A session started on its own gets one of these too, with `sessions: 1`. There is no such
 * thing as a task that ran outside a run; there are only runs of different sizes.
 */
export type TaskRunGroup = {
  /** Shared by every task of every session started together. */
  id: string;
  startedAt: string;
  /** How many sessions that press of the button started. */
  sessions: number;
  /**
   * What the operator called this run, when they did. A plan's name is offered as the default;
   * the register groups by it, and the exports are named after it, because a file called after
   * an id is one nobody finds again.
   */
  name?: string;
};

/**
 * The same run, written onto the session rather than onto a task.
 *
 * It exists because the tasks cannot answer the question that matters after a failure: *what
 * was this run asked to do*. A task is only stamped when it starts, so a run that stopped at
 * the second task of the first session leaves no trace on the seven tasks that never got their
 * turn, nor on the two sessions that were never reached. Going back and running the rest again
 * needs all of them, so the run records its own intent here, on every session it selected, at
 * the moment it starts.
 *
 * `mode` and `onFailure` are kept for the same reason: running it again should mean running it
 * the way it was run, not the way some form happens to be set an hour later.
 */
export type SessionRunGroup = {
  id: string;
  startedAt: string;
  sessions: number;
  /** See `TaskRunGroup.name`. */
  name?: string;
  /** Where this session sat in the run's order, from 0. */
  order: number;
  /** The tasks that were queued when the run began: what this session was asked to do. */
  taskIds: string[];
  mode: 'confirm' | 'unattended';
  onFailure: 'stop' | 'continue';
};

/**
 * The names a task carries into git, when someone chose them rather than letting them be
 * derived.
 *
 * An imported plan is the reason this exists: the model that wrote the plan already knows
 * what each task is for, and "cop/invoice-csv-writer" with a commit message written in the
 * imperative reads better in `git log` than a branch named after a title someone typed into a
 * form. Both are optional and both are suggestions: the runner still sanitises the branch
 * name, still adds the prefix, and still refuses to overwrite a branch that exists.
 */
export type TaskVcsPlan = {
  /** A branch name for this task, without the prefix. Sanitised before git ever sees it. */
  branch?: string;
  /** The subject, and optionally the body, of the commit this task ends with. */
  commitMessage?: string;
};

/**
 * What has to be true before a task counts as finished.
 *
 * Every kind here is one a machine can decide on its own: an exit code, a string in some
 * output, a file on disk. That is not a limitation to work around, it is the point — this
 * runner has no language model of its own, so a check whose answer needed judgement could only
 * ever be guessed at. The judgement belongs to whoever writes the check; what happens after it
 * is arithmetic.
 */
export type TaskCheck = {
  /** What this is checking, in a few words. It travels to the chat when the check fails. */
  name: string;
  expect:
    | 'exit-zero'
    | 'exit-nonzero'
    | 'output-contains'
    | 'output-omits'
    | 'output-matches'
    | 'file-exists'
    | 'file-missing'
    | 'file-contains'
    /**
     * Nothing in the working tree that looks like tool output or secrets. Added by the runner
     * itself whenever it is going to commit; not offered to plans, because it is not a claim
     * about the work but a fact about what a commit should not carry. See `commitHygiene.ts`.
     */
    | 'commit-clean'
    /** The text of the changed files: encoding, line endings, credentials. Also added by the runner. See `contentIntegrity.ts`. */
    | 'content-clean';
  /** The command, for the exit-code and output kinds. */
  run?: string;
  shell?: 'pwsh' | 'powershell' | 'cmd';
  /** Where to run it. Empty means the session's working directory. */
  cwd?: string;
  /** The file, for the file kinds. */
  file?: string;
  /** The string, or the regular expression, the kind is asking about. */
  value?: string;
};

/**
 * Whether a session's work is checked by a second, independent conversation, and on what.
 *
 * On by default. The reasoning is the same one that makes checks worth having and then goes a
 * step further: a check tests the claims somebody thought to write down, and the implementer's
 * own verification tests the claims the implementer thought to make. Neither catches the defect
 * nobody anticipated. A conversation that had no part in the work, shown the task and the
 * result and made to run them, catches a different class — and it is cheap enough to be the
 * default rather than something remembered on the days it matters.
 */
export type ReviewSettings = {
  enabled: boolean;
  /**
   * The model the review runs on. Empty means the session's own.
   *
   * Worth setting. A fresh conversation removes attachment to the work, which is most of the
   * value, but it does not remove the model's own blind spots — the reviewer can be wrong about
   * exactly the thing the implementer was wrong about, for exactly the same reason. A different
   * model is the cheapest way to make the second opinion genuinely second.
   */
  model: string;
};

/** What an independent review concluded about a task, kept on the task as part of its record. */
export type TaskReview = {
  verdict: 'pass' | 'fail' | 'error' | 'skipped';
  /** How many review rounds the task went through. */
  rounds: number;
  /** How many commands the last reviewer ran. A pass with none is refused before it gets here. */
  stepsRun: number;
  summary?: string;
  findings?: Array<{
    /** Round and position, `r1f2`, with the attempt from the second on, `a2r1f2`: what a dispute names. Absent on records older than this. */
    id?: string;
    what: string;
    evidence: string;
    where?: string;
    /** Whose problem it is: the work, or the task that asked for it. */
    about?: 'work' | 'task';
    /** An earlier round raised the same finding at the same place, and it came back. */
    repeated?: boolean;
  }>;
  /** Set when the review itself could not be carried out, which is not the work's fault. */
  problem?: string;
  /** For `skipped`: why no review ran — switched off, or the task ended before its work reached one. */
  skippedBecause?: string;
  /** What the review actually ran on, when it differed from the session's model. */
  model?: string;
  /** When it was last recorded (2026-11-02): when the Problems panel says its findings were made. Absent on records older than that. */
  at?: string;
};

/** How one check turned out, kept on the task so the record says why it ended as it did. */
/**
 * The attempt's own counts of what went wrong on the way. Each is something the runner did, not
 * something the chat said: the register's figures (`session/metrics.ts`) are sums of these.
 */
export type TaskStats = {
  /** Replies sent back because they were not in the format. */
  formatErrors: number;
  /** Times "done" was answered with failing checks. */
  doneRejected: number;
  /** Steps refused for repeating a command that had already given the same result. */
  repeatsRefused: number;
  /** Steps the runner's gate refused (policy, repeat, missing shell, damage). */
  stepsRefused: number;
  /** Steps a person skipped or aborted from the approval screen. */
  operatorStops: number;
  /** Review rounds that failed the work. */
  reviewRejections: number;
  /** Files put back because they were outside the task's scope. */
  scopeReverts: number;
  /** Times "blocked" was sent back because fewer approaches were tried than Settings ask for. */
  blockedTooEarly?: number;
  /** Set when the task was stopped by a no-progress signal (`orchestrator/progress.ts`). */
  stoppedFor?: 'no-progress';
};

export type TaskCheckResult = {
  name: string;
  passed: boolean;
  detail: string;
  /** When it ran (2026-11-02): when the Problems panel says a check that did not pass went wrong. Absent on records older than that. */
  at?: string;
};

/**
 * A plan with its blanks removed, or nothing at all when both are blank.
 *
 * One function rather than three, because a task made in the form, a task made by an import
 * and a task edited afterwards all have to end up in the same shape on disk. An empty string
 * is how the form says "I do not want a name here", and it must leave no trace behind.
 */
export function tidyVcsPlan(plan: TaskVcsPlan | undefined): TaskVcsPlan | undefined {
  const branch = plan?.branch?.trim();
  const commitMessage = plan?.commitMessage?.trim();
  if (!branch && !commitMessage) return undefined;
  return { ...(branch ? { branch } : {}), ...(commitMessage ? { commitMessage } : {}) };
}

/**
 * What one finished attempt looked like.
 *
 * Kept on the task rather than only in the run folder, so the UI can show the history of a
 * task without reading anything from disk, and so a deleted run folder does not erase the
 * knowledge that the attempt happened at all.
 */
/** One note from the operator to the chat about a task: see `Task.notes`. */
export type TaskNote = { id: string; text: string; at: string; sentAt?: string; attempt?: number };

/**
 * What a task of the queue waited for when it was set aside (operator, 2026-10-26: "every question in a queue has a
 * timeout, since the operator may not be at the computer; the work on that task stops and the next one starts; the
 * question is kept to be answered later"): a plan to approve, a question of the chat or the lead, a subtask cut off, a
 * command waiting for the operator's word, a model to choose by hand, or a password Git asked for.
 */
export type ParkedKind = 'plan' | 'question' | 'retry' | 'command' | 'model' | 'password';

/** The operator's answer to it, given later; `resume` for what needs only the operator to be there again. */
/** Per line or script, why the runner would refuse it: what it does (`kind`) and the words, or a reason in full (`why`). */
export type HandoffWarning = {
  /** The script, as the card shows it; without one, a line of the card's own. */
  file?: string;
  /** The line: of the card's, or of the script. */
  line?: number;
  kind: 'delete' | 'format' | 'registry' | 'shutdown' | 'executionPolicy' | 'disk' | 'feature' | 'account' | 'git' | 'gitUnknown' | 'own' | 'said';
  /** The line itself, as it is written. */
  text?: string;
  why?: string;
};

/**
 * Commands the chat handed to the operator to run themselves (2026-10-26; revise and resubmit 2026-10-27): what they
 * are for, the lines, the folder, what should be seen and how it should end, what the chat says they reach and change,
 * the script files they run read from disk in full, what the runner reads in them of the network and of platforms, the
 * lines and scripts the runner would refuse outright, and which revision this is.
 */
export type HandoffCard = {
  /** 1 for the first; one more for each the operator sent back for a correction. Absent on cards from before 2026-10-27. */
  revision?: number;
  why?: string;
  commands: string[];
  cwd: string;
  expect: string;
  /** How it should end, as the chat says: an exit code, or what it prints last. */
  exit?: string;
  /** What it reaches on the network, as the chat says. */
  network?: string;
  /** What it reaches on a platform with the operator's access, as the chat says. */
  platforms?: string;
  /** What it changes in the project, as the chat says. */
  changes?: string;
  files: Array<{ path: string; abs?: string; text?: string; cut?: boolean; problem?: string }>;
  /** What the runner itself finds in the lines and the scripts: a fetch from the network, a platform reached. */
  seen?: { network?: string; platform?: string };
  /** The folder is outside the project. */
  outside?: boolean;
  /** By line or by script, the reason the runner would refuse it; a string on cards from before 2026-11-25. */
  warnings?: Array<HandoffWarning | string>;
};

/** The operator's answer to a handoff: ran it and sends what it printed; sends it back for a correction; will not run it. */
export type HandoffOutcome = 'ran' | 'revise' | 'declined';

export type ParkedAnswer =
  | { kind: 'plan'; decision: 'approve' | 'revise'; note?: string }
  | { kind: 'question'; answer: string; /** A handoff: whether the operator ran the commands (before 2026-10-27). */ ran?: boolean; /** A handoff: how the operator answered it. */ outcome?: HandoffOutcome; /** A question of several answers: the ones chosen, and what was written besides (2026-11-02). */ chosen?: string[]; written?: string }
  | { kind: 'retry'; choice: RetryChoice }
  | { kind: 'command'; decision: 'run' | 'skip' }
  | { kind: 'resume' }
  /** Stopped at its card (2026-11-18): it does not carry on, and its chat does not offer the card again. */
  | { kind: 'stopped' }
  /**
   * Let go of by the queue (2026-11-19): its task taken out, run again or started over, or set aside again in another
   * chat — every button of its card failed, Stop included, and "Continue" was refused. The card is closed, and
   * "Continue" carries the message on in its own chat.
   */
  | { kind: 'released' };

/**
 * The approved plan a task works to: its own attempt's, else, carried on, the latest one approved in the conversation it
 * carries on — back through the attempts it continues, to the one that began that conversation. Not one before it
 * (second bug hunt, 2026-11-19): a plan approved before a retry in a fresh conversation was taken by a message carried
 * on after that retry, and it went to the work on a plan its conversation never saw.
 */
export function approvedPlanOf(task: Pick<Task, 'plan' | 'continuing' | 'attempts'>): TaskPlan | undefined {
  if (task.plan?.approved) return task.plan;
  if (!task.continuing) return undefined;
  for (const a of [...(task.attempts ?? [])].reverse()) {
    if (a.plan?.approved) return a.plan;
    if (!a.continuing || a.freshRetry) return undefined;
  }
  return undefined;
}

/** Whether a set-aside task's card is over — stopped, or let go of by the queue — so that "Continue" carries it on. */
export function parkedOver(parked: { answer?: { kind: string } } | undefined): boolean {
  return !parked || parked.answer?.kind === 'stopped' || parked.answer?.kind === 'released';
}

export type Parked = {
  kind: ParkedKind;
  at: string;
  /** The card as it waited: what was asked, shown again for the answer. */
  approval: PendingApproval;
  /** The operator's answer, and when it was given; the task carries on with it at its next turn in the queue. */
  answer?: ParkedAnswer & { at: string };
};

export type TaskAttempt = {
  runId?: string;
  /** What the attempt waited for when the queue set it aside (2026-10-26), with the answer given. */
  parked?: Parked;
  /** The run this attempt belonged to. */
  runGroup?: TaskRunGroup;
  /** What the runner stopped that this attempt left running. */
  leftovers?: Task['leftovers'];
  failure?: Task['failure'];
  /** The machine's tools when this attempt ran. */
  environment?: Task['environment'];
  status: TaskStatus;
  startedAt?: string;
  finishedAt?: string;
  pausedMs?: number;
  iterations: number;
  summary?: string;
  reason?: string;
  /** What this attempt declared it could not do as written. */
  deviations?: TaskDeviation[];
  /** Review findings this attempt disputed. */
  disputes?: TaskDispute[];
  /**
   * What this attempt actually ran with.
   *
   * Snapshotted because a finished task can be edited and queued again, and without the text
   * it ran with, the record of the old attempt would claim it was asked something it never
   * was. The summary underneath it would then be an answer to a question nobody had asked.
   */
  title: string;
  prompt: string;
  level2: string;
  /** How the checks turned out for this attempt. */
  checkResults?: TaskCheckResult[];
  /**
   * The checks and the branch and commit plan this attempt ran under, for the same reason as the
   * text above: "Edit and run again" can change them too, and the plan of a failed attempt that
   * shows the conditions of the next one is not that attempt's plan. Absent on attempts recorded
   * before 2026-09-28, which fall back to the task's current ones.
   */
  checks?: TaskCheck[];
  vcsPlan?: TaskVcsPlan;
  /** What the independent review concluded about this attempt. */
  review?: TaskReview;
  /** The attempt's own counts, how it began and what the runner put back; for the register's figures. */
  stats?: TaskStats;
  continuing?: TaskContinuation;
  buildsOn?: Task['buildsOn'];
  freshRetry?: boolean;
  stopCode?: Task['stopCode'];
  limit?: TaskLimit;
  scope?: string[];
  /** Whether the task was read-only when this attempt ran; it can be changed between attempts. */
  readOnly?: boolean;
  scopeReverted?: string[];
  treeChanged?: string[];
  inputsRestored?: string[];
  artifactsKept?: Task['artifactsKept'];
  /** How this attempt ended, in the runner's fixed shape. */
  handoff?: Handoff;
  /** The plan this attempt made and worked to, in plan mode. */
  plan?: TaskPlan;
  /** What the lead did in this attempt, in the two-chat mode. */
  lead?: LeadRecord;
  /** What Kerrigan did in this attempt, in a conversation she directs. */
  kerrigan?: KerriganRecord;
  accepted?: Task['accepted'];
  /**
   * The operator undid this attempt (2026-10-14): `this` — its work taken out of the session's line by a
   * revert (`commit`), or the folder put back at its start in per-task mode (`branch`); `back` — the line
   * put back at the start of this task or of one before it, with the tasks after it queued again.
   */
  undone?: { how: 'this' | 'back'; at: string; commit?: string; branch?: string; byTask?: string };
  /**
   * What version control did for this attempt, including the commit it started from.
   *
   * This is what makes a re-run able to go back: the branch of the new attempt is cut from
   * the base commit recorded here, so it starts where the first attempt started rather than
   * where the last one ended.
   */
  vcs?: TaskVcs;
};

/**
 * How a session treats the repository it works in.
 *
 * On by default, because the alternative is a bot editing a working tree with no way back.
 * The runner does the git itself; level 1 tells Copilot that branches and commits are not its
 * job, so the two do not fight over the same repository.
 */
export type VersionControl = {
  enabled: boolean;
  /** The repository to work in. Empty means the session's project folder (`Session.projectDir`). */
  repoDir: string;
  /**
   * `per-task` gives every task its own branch, all cut from the same starting point, so a
   * task never sees the previous task's changes. `per-session` puts the whole queue on one
   * branch, so each task builds on the one before it.
   */
  branchMode: 'per-task' | 'per-session';
  /** Commit what the task changed when it ends. Off means the changes are left in the tree. */
  commitOnFinish: boolean;
  /** What every branch this project creates starts with, so they are obvious in `git branch`. */
  branchPrefix: string;
  /**
   * The name of the one branch a `per-session` run works on, without the prefix.
   *
   * Empty means it is derived from the session's name, which is what it always was. A plan
   * can set it so the branch says what the work is rather than what the session was called.
   * It has no effect in `per-task` mode, where the name comes from each task.
   *
   * With `branchNameExact`, the whole name of a branch this program made, prefix and all.
   */
  branchName?: string;
  /**
   * `branchName` is a branch this program made, used exactly as written rather than made safe as a
   * chosen name is (`plannedBranchName`). Set by "Run again from here" when it moves a session onto
   * the restore branch, or onto a fresh one (see `OperatorService.rerunFromRestore`): made safe again,
   * a name past forty characters under a prefix without a "/" came out shorter, a branch nobody had
   * made, and the run cut it from the session's start instead of carrying on the branch it was moved
   * to. Never taken from a request; it goes when the name is changed.
   */
  branchNameExact?: boolean;
  /**
   * Where this session's first branch is cut from.
   *
   *   branch            the local branch named by `baseBranch` (`main` unless said otherwise):
   *                     every session starts from the same clean code, and no session sees
   *                     another's work.
   *   previous-session  the end of the branch of the session that last committed work in this
   *                     same repository — in a run of several sessions, the one before it — so
   *                     the sessions form a chain and each carries on from the last.
   *   existing-branch   no new branch at all: every task of the session works on the local branch
   *                     `existingBranch`, exactly as named, and builds on what is already on it —
   *                     carrying on a branch that exists (a recovery branch, a feature branch the
   *                     team named). The branch must exist; a task is refused rather than run
   *                     anywhere else. `branchMode`, `branchName` and the prefix do not apply.
   *   head              wherever the repository happens to be when the session first runs. What
   *                     it always was, and what absent still means, so no existing session or
   *                     plan changes; it is the one to avoid, because "wherever it happens to be"
   *                     is usually the branch the previous session left checked out, and whether
   *                     sessions chain or not then depended on something nobody chose.
   *
   * Decided once, at the session's first run, and kept in `vcsStart`; changing it clears that, so
   * the next task that runs is cut from the new choice.
   */
  startFrom?: 'branch' | 'previous-session' | 'head' | 'existing-branch';
  /** For `startFrom: 'existing-branch'`: the local branch the session works on, exactly as named. */
  existingBranch?: string;
  /**
   * Before the session's first branch is cut (or the existing branch carried on), fetch its remote
   * and fast-forward the local branch it starts from — never anything that could lose a commit.
   * Absent means yes; `false` starts from the local branch as it is. See `updateFromRemote` in vcs/git.ts.
   */
  updateFromRemote?: boolean;
  /** The local branch `startFrom: branch` starts from, and the fallback of `previous-session`. */
  baseBranch?: string;
  /**
   * The remote `baseBranch` (or `existingBranch`) was chosen from, `origin`, when the operator picked a
   * remote branch in the start window (`vcs/startChoice.ts`). With `startFrom: branch` the session is
   * cut from the remote-tracking branch `<remote>/<baseBranch>` as the start window fetched it, never
   * from the local branch of that name; with `existing-branch` the local branch was made from, or
   * brought up to, that remote branch when the run was started. Absent: local, as it always was.
   */
  baseRemote?: string;
  /**
   * What a session's first run does when the repository has uncommitted changes. Absent is
   * `reject`, what it always was. See `DirtyWorktree` and `vcs/snapshot.ts`.
   */
  dirtyWorktree?: DirtyWorktree;
  /** Files the operator provides as the work's input. See `UserInputs` and `vcs/inputs.ts`. */
  userInputs?: UserInputs;
  /**
   * Files the work produces as evidence — reports, ZIP archives — kept with the run's record and
   * never committed. Read whether version control is on or off. See `vcs/artifacts.ts`.
   */
  artifacts?: { paths: string[] };
};

/**
 * The operator's input files: schemas, fixtures, data a task works from.
 *
 * Named by repository-relative patterns, as a task's `scope` is. Before a session's first task they
 * must be in the commit it starts from: new, changed or ignored ones go into the starting snapshot
 * (with the operator's approval unless `requireApproval` is false), and a later session whose start
 * lacks them has them committed on top of it, from where they were last captured — so every session
 * of a run sees the same inputs whatever its `startFrom`. Their SHA-256 sums are recorded on the
 * session's start.
 *
 * `readOnly` (absent means true): after every round of steps a changed, removed or added input file
 * is put back and the chat told; a task that ends with one still not put back fails.
 */
export type UserInputs = {
  paths: string[];
  readOnly?: boolean;
  requireApproval?: boolean;
};

/**
 * One input file as the session's start has it: the SHA-256 and size of its committed content, and
 * git's blob id, which is what the working tree is compared by — git's line-ending conversion makes
 * the bytes on disk differ from the committed ones without the file having changed.
 */
export type InputFile = { path: string; sha256: string; size: number; blob: string };

/**
 * Uncommitted changes in the repository before a session's first task.
 *
 *   reject                 version control does not take them: the run goes on without a branch,
 *                          as it always did (a session carrying on an existing branch is refused).
 *   snapshot               they become one commit, "Capture operator baseline before run", on a new
 *                          branch of their own, and the session starts from that commit. Tracked
 *                          changes and new files are taken; secrets, tool output and files outside
 *                          the project folder never are; an ignored file only when a task's scope
 *                          names it and the operator ticks it.
 *   tracked-only-snapshot  the same with tracked changes only; new files can only be left out.
 *
 * A file left out of a snapshot is added to the repository's own `.git/info/exclude` — local,
 * never committed, `.gitignore` untouched — because a file left loose in the tree would be swept
 * into the first task's commit, or removed by a task's scope.
 *
 * `requireApproval` (absent means true): the operator approves the exact list on the session's
 * page before the run, and a run without that approval is refused. False takes the snapshot when
 * the first task starts, and refuses when anything would have to be left out — writing to
 * `.git/info/exclude` is the operator's call.
 */
export type DirtyWorktree = {
  policy: 'reject' | 'snapshot' | 'tracked-only-snapshot';
  requireApproval?: boolean;
};

/**
 * Carrying on from an attempt that stopped before it finished, in the same conversation and on the
 * same branch. `how` says why it stopped, which is what the chat is told: the runner's limit, the
 * bot itself stopping under it (with where it was), or the operator.
 */
/**
 * Plan mode (asked for on 2026-10-13): before a task changes anything, its chat looks at the project with
 * read-only steps — what is already there, what the task needs — and replies with a plan; only once the
 * plan is approved does the work begin, and the independent review checks that the work followed it.
 *
 *   off      as before: the plan is a few lines in the first reply's notes, and work begins at once
 *   auto     plan first, approved by the runner, then the work
 *   approve  plan first, and the operator approves it, asks for another, or stops the task — in a run
 *            that asks before each command; a run without asking approves it itself, and says so
 *
 * Settings → Execution holds the default; a session may set its own (`Session.planMode`).
 */
export type PlanMode = 'off' | 'auto' | 'approve';

/** A task's plan, as its chat gave it in plan mode, and what became of it. */
export type TaskPlan = {
  /** What is already there: the files, functions and behaviour the task touches, as the chat found them. */
  existing: string;
  /** How it means to do the task. */
  approach: string;
  /** The stages, in order. */
  steps: string[];
  /** The files it expects to create or change. */
  files: string[];
  /** How it will show the result works. */
  verification: string;
  /** Risks and open questions, when it has any. */
  risks?: string;
  /** 1 for the first plan, one more for each one the operator asked for again. */
  version: number;
  at: string;
  /** Approved by the operator, with what they added, or by the runner, and why it did not ask. */
  /** `kerrigan`: she approved it in the operator's place, in a conversation she directs (2026-11-12). */
  approved?: { by: 'operator' | 'auto' | 'kerrigan'; at: string; note?: string; why?: string };
  /** What the operator asked to change in earlier versions, oldest first. */
  revisions?: Array<{ version: number; comment: string; at: string }>;
};

export type TaskContinuation = {
  fromAttempt: number;
  stoppedBecause?: string;
  /**
   * `failed`: the attempt ended failed or blocked, and the operator gave a new prompt to carry the work
   * on from where it got to (2026-10-13) — in its chat and on its branch, told how it ended and why.
   */
  /** `parked`: a task of the queue set aside while it waited for the operator, carried on once answered (2026-10-26). */
  how?: 'limit' | 'interrupted' | 'stopped' | 'failed' | 'parked';
  /** For `how: 'parked'`: what it waited for. The answer goes with the operator's notes. */
  parkedFor?: ParkedKind;
  /** For `how: 'parked'` and a plan sent back: the attempt plans again first. */
  replan?: boolean;
  interruption?: Interruption;
  /** For `how: 'limit'`: which setting, when the attempt recorded it. */
  limit?: TaskLimit;
  /**
   * The operator's new prompt for this attempt: required after a failure, optional with any other
   * Continue. Added to the task's own prompt, never put in its place — the assignment, its checks and
   * its expected result stand, and the chat is told that where they disagree, this wins. Kept with the
   * attempt it was given for, so the record shows what was asked at each step.
   */
  instruction?: string;
  /** How the attempt being carried on ended, as the chat is told it. See `endingOf`. */
  ended?: TaskEnding;
  /**
   * Two chats, after a Stop (2026-10-25): the subtask the operator chose to try again first, by its number, in a fresh
   * worker's conversation or not; the lead is then told how it went, with the plan and the reports it already has.
   */
  /** `restored`: the folder was put back to the subtask's start first (a card the queue kept, 2026-11-18). */
  retrySubtask?: { n: number; fresh?: boolean; restored?: boolean };
  /**
   * Two chats, a card the queue kept answered with "Take it as failed" (second bug hunt, 2026-11-19): the subtask by its
   * number, which the lead is told to decide without, and so not also that it was cut off, to give it again.
   */
  takenAsFailed?: { n: number };
};

/** How an attempt ended without the work being done: what is said to the chat that carries it on. */
export type TaskEnding = {
  status: TaskStatus;
  reason?: string;
  summary?: string;
  stopCode?: Task['stopCode'];
  failedChecks?: Array<{ name: string; detail: string }>;
  findings?: Array<{ what: string; where?: string; evidence: string }>;
};

export const clipText = (s: string | undefined, n: number): string | undefined => {
  const t = (s ?? '').trim();
  if (!t) return undefined;
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/**
 * How a task's latest attempt ended, for the next one to be told: its status and reason, its own
 * summary, the checks that did not pass and what the independent review found — clipped, since it
 * goes into a chat message.
 */
export function endingOf(t: Pick<Task, 'status' | 'reason' | 'summary' | 'stopCode' | 'checkResults' | 'review'>): TaskEnding {
  const failedChecks = (t.checkResults ?? []).filter((c) => !c.passed).slice(0, 10).map((c) => ({ name: c.name, detail: clipText(c.detail, 400) ?? '' }));
  const findings = t.review?.verdict === 'fail'
    ? (t.review.findings ?? []).slice(0, 10).map((f) => ({ what: clipText(f.what, 400) ?? '', ...(f.where ? { where: clipText(f.where, 200) } : {}), evidence: clipText(f.evidence, 400) ?? '' }))
    : [];
  const reason = clipText(t.reason, 2000);
  const summary = clipText(t.summary, 2000);
  return {
    status: t.status,
    ...(reason ? { reason } : {}),
    ...(summary && summary !== reason ? { summary } : {}),
    ...(t.stopCode ? { stopCode: t.stopCode } : {}),
    ...(failedChecks.length > 0 ? { failedChecks } : {}),
    ...(findings.length > 0 ? { findings } : {}),
  };
}

/**
 * Whether a task can be carried on with a new prompt after it failed: it ended failed or blocked on its
 * work. Not one that contradicted itself — it never started its work, and its way on is the fix of the
 * contradiction. A task that stopped at a limit or was stopped is continued anyway (`isContinuable`),
 * with a new prompt or without.
 */
export function canFollowUp(t: Pick<Task, 'status' | 'stopCode'>): boolean {
  return (t.status === 'failed' || t.status === 'blocked') && t.stopCode !== 'contract-conflict';
}

/**
 * The most characters any message, prompt or note of the operator's can have: the highest Settings allow for
 * `limits.maxMessageChars` (`schema.ts`). The one the operator meets is that setting (`instructionLimit`), held where the
 * settings are read; this ceiling is what the store holds them to, called without the settings.
 *
 * It was 20 000 (2026-10-13), from before a long message went as its beginning with the whole of it attached
 * (2026-10-22): kept after that, it refused what the bot could send (operator, 2026-12-22: "there is a 20k limit, why").
 */
export const INSTRUCTION_CHARS_CEILING = 1_000_000;

/** The longest message the operator can write in the chat, the queue or a note: Settings' "Longest message to the chat as text". */
export function instructionLimit(cfg: { limits: { maxMessageChars: number } }): number {
  return Math.min(INSTRUCTION_CHARS_CEILING, cfg.limits.maxMessageChars);
}

/** What a message over that limit is told: how long it is, the most, and where the most is set. */
export function tooLongProblem(what: string, length: number, limit: number): string {
  return `${what} is ${length} characters; it can be at most ${limit} (Settings → "Longest message to the chat as text").`;
}

/**
 * A limit from the settings that ended an attempt, and its value at the time.
 *
 * Every one of them is a counter or a clock the operator chose, not a judgement of the work, so a
 * task stopped by one can always be carried on in its chat with the counter started again:
 * minutes per task, messages per task, the wait for a reply, replies in the wrong shape, rounds of
 * fixing failed checks, rounds of fixing review findings. The loop guards (`no-progress`, a round
 * of refused steps) are not here: they stop a task because it was going round in circles, and
 * carrying it on would carry the circle on.
 */
export type TaskLimit = {
  setting: 'maxRunMinutes' | 'maxIterations' | 'replyTimeoutSec' | 'maxFormatRetries' | 'maxCheckRounds' | 'maxReviewRounds';
  value: number;
};

/**
 * Whether "Continue" may carry a task on where it stopped, in its chat and on its branch.
 *
 * A task that stopped before it finished qualifies (`limit-reached`, `aborted`), and so does one
 * whose ending came from a limit in the settings whatever its status says. See `TaskLimit`.
 */
export function isContinuable(t: Pick<Task, 'status' | 'limit'>): boolean {
  return t.status === 'limit-reached' || t.status === 'aborted' || (!!t.limit && (t.status === 'failed' || t.status === 'blocked'));
}

/**
 * How many times the runner ran the task again in a fresh conversation, on its own, in the run that
 * produced its latest attempt (`limits.retryBlockedInFreshChat`): the attempts at the end of its
 * history that it marked `freshRetry`, counted back to the one the operator started. A row that says
 * "retried in a fresh chat, then done" means the chat was the cause; "still blocked after 2" means
 * it was not.
 *
 * Derived, never stored. It was a counter on the task that the runner added to and nothing reset,
 * so every Run again or Continue of a task that blocked added the run's retries to the last run's:
 * the register said 2, then 4, then 6, while each run had retried twice.
 */
export function freshRetriesOfLatestRun(task: Pick<Task, 'freshRetry' | 'attempts'>): number {
  if (!task.freshRetry) return 0;
  let n = 1;
  const before = task.attempts ?? [];
  for (let i = before.length - 1; i >= 0 && before[i]?.freshRetry; i -= 1) n += 1;
  return n;
}

/** Where a session's first branch was cut from, recorded at its first run. See `startFrom`. */
export type SessionStart = {
  kind: 'branch' | 'previous-session' | 'head' | 'existing-branch' | 'snapshot';
  /** What bringing the starting branch up to its remote did, when that was asked for. See `BranchUpdate`. */
  update?: {
    branch: string;
    remote?: string;
    outcome: 'updated' | 'up-to-date' | 'ahead' | 'diverged' | 'no-remote' | 'fetch-failed' | 'failed';
    from?: string;
    to?: string;
    detail?: string;
  };
  commit: string;
  /** The branch the commit was the tip of, when there was one: `origin/main` for a remote branch. */
  branch?: string;
  /**
   * For `branch`: the remote whose branch the session started from (`branch` is then the
   * remote-tracking name, `origin/feature/x`), as fetched in the start window. Absent: a local branch.
   */
  remote?: string;
  /** For `previous-session`: the session whose work this one continues. */
  fromSession?: { id: string; name: string };
  /** Said when the start is not what was asked for: no earlier session in this repository. */
  note?: string;
  /**
   * For `snapshot`: where the repository was when the operator's changes were committed — the
   * branch and commit the snapshot sits on — and which files went in and which were left out.
   * `branch` above is the snapshot's own branch.
   */
  snapshot?: {
    fromBranch?: string;
    fromCommit: string;
    included: string[];
    leftOut: string[];
    approved: boolean;
    /**
     * Made on the base branch from the run screen: `fromCommit` is the base branch's tip (the target
     * base), the snapshot is that tree plus the approved inputs only, and the operator's checkout was
     * not touched. See `vcs/runPreflight.ts`.
     */
    onBase?: boolean;
    /** When the operator approved it. */
    approvedAt?: string;
    /** The sessions of the run in this repository that start from it, as approved. */
    sharedWith?: Array<{ id: string; name: string }>;
  };
  /**
   * The starting snapshot this session carries on, inherited through its chain (`previous-session`):
   * absent on the session that made it, which has it as `commit` with `kind: 'snapshot'`.
   */
  baseline?: { commit: string; branch?: string; fromSession?: { id: string; name: string } };
  /**
   * The operator's input files in the commit the session starts from, with their sums. `carried`:
   * they were not in the start `startFrom` chose (`onto`), so the runner committed them on top of it,
   * on `branch`, from `from` — the commit they were last captured in.
   */
  inputs?: {
    patterns: string[];
    files: InputFile[];
    readOnly: boolean;
    carried?: { onto: string; from: string; branch: string };
    /** Input files changed or added after the session started, committed on its line of work. */
    recaptured?: Array<{ commit: string; branch: string; paths: string[]; approved: boolean }>;
  };
};

/** What version control did for one task, recorded so a re-run can go back to where it began. */
export type TaskVcs = {
  branch?: string;
  /** The commit the task started from. A re-run branches from exactly this. */
  baseCommit?: string;
  /** Where the branch ended up, when something was committed. */
  commit?: string;
  /** One line per commit the task produced. */
  commits?: string[];
  /**
   * The files that commit touched, with lines added and removed.
   *
   * Recorded so the question "did this task actually change anything" has an answer on the
   * task card, without opening the repository or trusting the summary's word for it. -1 means
   * a binary file, which git counts in neither direction.
   */
  files?: Array<{ path: string; added: number; removed: number }>;
  /**
   * Committed files that look like tool output or secrets, each with why it looks that way.
   * They were pointed out to the model once and left in place, so a person should look.
   */
  suspicious?: Array<{ path: string; reason: string }>;
  /** Commits on the branch since the task started that the runner did not make: `sha email subject`. */
  foreignCommits?: string[];
  /** Set when version control was on but could not do its part, with the reason. */
  problem?: string;
  /** When `problem` was first recorded (2026-11-02), kept while the same problem is carried on. See `withProblemAt`. */
  problemAt?: string;
  /**
   * The working tree just before the runner's commit: what was changed or new. Together with
   * `afterCommit`, the two ends of the commit kept apart, so what the task said before it and what
   * the repository was after it are not read as one contradictory state.
   */
  beforeCommit?: { changed: string[] };
  /** The repository just after the runner's commit (or its attempt): branch, HEAD, and what is still uncommitted. */
  afterCommit?: { branch?: string; head?: string; clean: boolean; changed: string[] };
};

/**
 * The version-control record about to be kept, with the time its problem was first seen (2026-11-02): the time the
 * record before it had when the problem is the same one carried on, now when it is new, none when there is none. A
 * record made by spreading an older one carries that one's time, which is not trusted: only `before`'s counts.
 */
export function withProblemAt(before: TaskVcs | undefined, after: TaskVcs, now = new Date().toISOString()): TaskVcs {
  const kept: TaskVcs = { ...after };
  delete kept.problemAt;
  if (!kept.problem) return kept;
  return { ...kept, problemAt: before?.problem === kept.problem && before.problemAt ? before.problemAt : now };
}

export type Session = {
  id: string;
  name: string;
  createdAt: string;
  status: SessionStatus;
  /**
   * Where the session sits in the sessions list: smaller is higher. Set when it is created (on top),
   * by an import (the plan's sessions on top, in the plan's order) and when the operator moves it.
   * Absent on a session saved before the list could be arranged; see `sessionListKey`.
   */
  position?: number;
  /**
   * `false` when the operator has set the session aside: it is not started — not on its own, not
   * in a run of several, not by "Continue" in the register — until it is made active again. Absent
   * means active, which is what every session is when it is created or imported.
   */
  active?: boolean;
  /** Set once the conversation exists in Copilot. */
  chat?: ChatPointer;
  /** Whether the level-1 contract has already been sent in this conversation. */
  contractSent: boolean;
  /**
   * A name that lets several sessions share one Copilot conversation.
   *
   * Sessions with the same group run in the same chat: the first of them to run opens it, and
   * the rest join it instead of starting their own. Empty, which is the default, means this
   * session has a conversation of its own — which is what a session is, most of the time.
   *
   * It is a name rather than a session id because it has to be writable by a plan, and a plan
   * is written before any of these sessions exists.
   */
  conversationGroup?: string;
  /**
   * A conversation started from the workbench's chat (2026-10-17, "like Windsurf"): each message the operator
   * writes is a task of it, run at once in the same Copilot conversation and on the same branch.
   */
  kind?: 'chat';
  /**
   * The two-chat mode (operator, 2026-10-20): this conversation is the lead's, which plans and directs; its subtasks are
   * carried out by a worker, a session of its own (`workerSessionId`, made at the first subtask) with a conversation of
   * its own in the same Copilot window. The worker's model, as chosen under the chat's box.
   */
  lead?: { workerSessionId?: string; workerModel?: string; workerManualModel?: boolean };
  /** A worker's session: the chat session whose lead gives it its subtasks. It is not a conversation of the chat's list. */
  workerOf?: string;
  /**
   * Kerrigan directs this conversation (operator, 2026-11-12: "automate what I do by hand — Kerrigan in a third chat
   * writes the prompt, says plan mode, two chats, review, which skill, answers the bot's questions, judges the result"):
   * its conversation is hers, and the messages she writes go to chats of their own (`directedBy`). The model those chats
   * work on, as chosen under the chat's box; none, Settings'. `how`: what the person fixed of how her messages run.
   */
  kerrigan?: { chatModel?: string; chatManualModel?: boolean; how?: KerriganHow };
  /** A chat Kerrigan started and sends her messages to: her conversation's session. Shown in the list, under her. */
  directedBy?: string;
  /** The task of the queue this chat ran (2026-10-24): `QueueItem.id` in data/queue.json. */
  queueItem?: string;
  /** The language the workbench was in at the chat's last message, for what its window says at the end (2026-10-19). */
  lang?: string;
  /**
   * The chat went back to before a message (2026-10-17): said to the conversation with the next message, then
   * cleared — the Copilot chat still holds what was undone, and must not build on it.
   */
  rewindNote?: string;
  /** The messages a going-back took out of the conversation, kept on the record with the safety photograph. */
  rewound?: Array<{ at: string; toBefore: string; safety: string; tasks: Task[]; /** Inside the message: to before her message n, or the lead's subtask n (2026-12-03). */ part?: { send?: number; subtask?: number } }>;
  /**
   * The name of the plan this session was imported from, if any. Offered as the run's name
   * when the session is started, so a run is called what its plan was called.
   */
  planName?: string;
  /**
   * The Copilot model this conversation should run on, by the exact name the chat's own
   * picker shows. Empty means "whatever the chat is already set to", which is how every
   * session behaved before this existed and is still the default.
   *
   * The names are not an enum here on purpose: the list belongs to Microsoft, differs per
   * tenant and changes without notice, so it is read from the live picker and cached rather
   * than declared.
   */
  model?: string;
  /**
   * The model is set by hand in the Copilot window ("Set the model by hand" in the chat's picker,
   * 2026-10-17): the bot leaves the picker alone, and after signing in it waits on a card until the
   * operator has chosen the model and pressed "Ready". `model` and the model in Settings are not used.
   * A chat with no model of its own and none in Settings is chosen by hand too: that is what its picker shows.
   */
  manualModel?: boolean;
  /**
   * The operator said the model was chosen by hand in the conversation the session is in: when, and what
   * the picker button showed then. A run that comes back to that conversation is not asked again, since a
   * conversation keeps its model; a new conversation is, and so is a change of the session's model choice,
   * which clears this.
   */
  modelByHand?: { at: string; shown: string | null; asked?: string };
  /** What the picker actually reported after the last run applied the choice. */
  modelInUse?: string;
  /**
   * The last time the model was applied: what was asked, what the chat ended on, and why not when it
   * was refused. Said once per conversation at session level, it was in no task's record (live run 2026-10-04).
   */
  modelSelection?: { asked: string; current: string | null; ok: boolean; fromSettings: boolean; renamedTo?: string; reason?: string; at: string };
  /**
   * What the queue does when a task does not end with a summary.
   *
   * `stop` treats the queue as one chain: a task that fails leaves the rest queued, because a
   * failed task usually leaves the machine in a state the next one did not expect, and the
   * later tasks were written assuming the earlier ones worked. This is the default and was
   * the only behaviour before the choice existed.
   *
   * `continue` treats the tasks as independent checks that happen to share a conversation:
   * one failing says nothing about the next, so the run carries on and the failures are read
   * afterwards from the register.
   */
  onFailure?: 'stop' | 'continue';
  /** Whether the work is checked by a second, independent conversation. On unless said otherwise. */
  review?: ReviewSettings;
  /** How this session treats the repository it works in. */
  vcs?: VersionControl;
  /**
   * Who chose `model` and `review.model`: the plan they were imported from, or the operator on the
   * session's page or the run panel. The operator's word on the session outranks Settings; Settings
   * outrank the plan (operator's rule, 2026-10-06). Absent — older sessions — counts as the plan's.
   */
  modelSource?: 'plan' | 'operator';
  reviewModelSource?: 'plan' | 'operator';
  /** The commit every per-task branch of this session is cut from. Set by the first run. */
  vcsBaseCommit?: string;
  /** Where that commit came from, and why. See `VersionControl.startFrom`. */
  vcsStart?: SessionStart;
  /**
   * When the operator chose another start for this session after it had run (the start window,
   * 2026-10-13). A task's attempts from before it do not decide where its next attempt starts: a re-run
   * went back to where the task first started, on the old branch, whatever was chosen — the operator's
   * report: "the retry remains permanently bound to the session's original branch and commit".
   */
  startRechosenAt?: string;
  /** Plan mode for this session's tasks; absent follows Settings (`execution.planMode`). See `PlanMode`. */
  planMode?: PlanMode;
  /** The last run this session was part of, and what that run asked of it. */
  runGroup?: SessionRunGroup;
  /**
   * The folder the session's work is about: where its commands run and, when `vcs.repoDir` is empty,
   * the repository. Set from the Project page when the session is created.
   *
   * It used to be `mirror.rootDir`, the root of the project files copied to the Desktop and attached
   * to the chat. That feature was removed on 2026-09-30 at the operator's request; a session saved
   * before then is read with its old root as this folder. See `SessionStore.readSession`.
   */
  projectDir: string;
  tasks: Task[];
};

/**
 * What the chat's model picker offered the last time it was read, cached under `data/`.
 *
 * Reading it costs a browser launch and holds the profile lock, so it cannot happen on every
 * page load. The cache is what the UI shows; refreshing it is an explicit act by the user.
 */
export type ModelCatalogue = {
  options: Array<{
    name: string;
    raw: string;
    selected: boolean;
    disabled: boolean;
    role: string;
    group?: string;
    groupRaw?: string;
    /** Where it sits in the picker, read with the list: see `ModelLocator` in transport/copilotTransport.ts. */
    locator?: { role: string; index: number; group?: { testId?: string; index: number; name: string; vendor?: string } };
  }>;
  /** What the picker was set to when the list was read. */
  current?: string;
  readAt: string;
  /** Set when the picker was missing or unreadable, so the UI can say why the list is empty. */
  note?: string;
};

/** A saved level-2 persona the user can reuse across tasks and sessions. */
export type Level2Preset = {
  name: string;
  content: string;
  updatedAt: string;
};

/** One line of the live event stream the UI subscribes to. */
export type SessionEvent = {
  at: string;
  sessionId: string;
  taskId?: string;
  type: string;
  level: 'info' | 'warn' | 'error';
  message?: string;
  data?: Record<string, unknown>;
};

/**
 * A step waiting for a human decision: every step in confirm mode, and in any mode a step that
 * fetches from the network (see `src/exec/network.ts`).
 */
/**
 * Who works, or asks the operator something (2026-10-22): `plan` the chat writing its plan in plan mode, `lead` the
 * lead of two chats, `worker` the chat doing the work — the worker of two chats, or the one chat without them — and
 * `review` the independent reviewer.
 */
export type Actor = 'plan' | 'lead' | 'worker' | 'review' | 'kerrigan';

/** Who is at work on a task now, and since when; with the subtask the worker is on, or the review's round. */
export type Acting = { actor: Actor; since: string; subtask?: number; round?: number };

export type PendingApproval = {
  id: string;
  sessionId: string;
  taskId: string;
  stepId: number;
  description: string;
  createdAt: string;
  /** Who asks (2026-10-22): the chat writing its plan, the lead, the worker or the reviewer. Absent on older cards. */
  actor?: Actor;
  /**
   * Set when the step was held because it downloads: the reason, as the log prints it. Such a step
   * is asked about even in an unattended run, and "run the rest without asking" does not answer it.
   */
  network?: string;
  /** Set when the step reaches a platform with the operator's access (2026-10-23): its name, as the card says it. */
  platform?: string;
  /**
   * Set when the step goes into repositories outside the project folders (2026-12-30): run = add them to the projects in
   * Settings and run it; skip = refused, and not asked about again in this run. Asked in every mode.
   */
  folders?: string[];
  /**
   * Set when "Run this and the rest" cannot be given to this run (2026-11-19: offered on every card, refused at every
   * press under the default Settings, which have no isolation): what stands in the way, for the card to say instead.
   */
  runAllOff?: UnattendedBlock;
  /**
   * Set when the program is set to read only and this command could not be read as only reading (2026-10-26): why.
   * Asked in every mode, Settings' agreement or not; it may change something.
   */
  readOnly?: string;
  /**
   * Scripts the bot wrote that this step runs, which the operator's boxes let run (2026-10-27), each with its text: put
   * to the operator first unless Settings run them without asking. "Run the rest without asking" does not answer it.
   */
  scripts?: Array<{ path: string; kind: string; text?: string; cut?: boolean; problem?: string; script?: string }>;
  /**
   * Set when this is not a step but a request for the operator's hand: the chat could not be put on the
   * chosen model, and the operator is asked to choose it in the Copilot window (operator's request,
   * 2026-10-06). Answers: run = "I chose it, check and go on"; skip = "go on with the model it is on";
   * abort = stop. Asked in every mode, like a fetch.
   */
  /** `review`: the model of the review's own conversation (2026-10-20), best another, stronger one than the work's. */
  /** `role`: the lead's or the worker's conversation of the two-chat mode (2026-10-20). */
  model?: { asked: string; shown: string | null; why: string; tries: number; manual?: boolean; review?: boolean; role?: 'lead' | 'worker' };
  /**
   * Set when this is a task's plan waiting for the operator (plan mode `approve`, in a run that asks
   * before each command). Answers: approve (with a note, optionally), ask for another plan (with what to
   * change), or stop the task.
   */
  plan?: { title: string; plan: TaskPlan };
  /**
   * Set when the lead of a two-chat conversation asks the operator something only a person can answer (2026-10-20): the
   * question, why, and the choices when it gave some. Answered with text (`/approvals/:id/answer`), or the task stopped.
   */
  /**
   * `commands`: by answer, the command the bot runs when that one is chosen (2026-10-23), or null. `multiple`: more than
   * one of its answers may be chosen at a time (2026-11-02).
   */
  question?: { text: string; why?: string; options: string[]; commands?: Array<string | null>; multiple?: boolean; handoff?: HandoffCard };
  /**
   * A card of a chat Kerrigan directs, which she answers in the operator's place (2026-11-12): a question, a plan, a
   * subtask to try again. What she is doing about it: `thinking` — it went to her and she has not answered yet; `yours`
   * — she left it to the operator, with why and what she would choose. The operator may answer it first, either way.
   */
  kerrigan?: KerriganOnCard;
  /**
   * Set when a subtask of two chats failed for a technical reason and the operator is asked what to do (2026-10-25):
   * the subtask, the attempt and the most there may be, why, what the attempt left, and the choices — try it again in
   * the same worker's conversation or a fresh one, carry on from the folder as it is or put it back to the subtask's
   * start first (when what changed is not known), or take it as failed and let the lead decide.
   */
  retry?: {
    n: number;
    title: string;
    attempt: number;
    maxAttempts: number;
    category: SubtaskFailure;
    reason: string;
    sideEffects: SideEffects;
    changed: string[];
    choices: RetryChoice[];
  };
};

/** What Kerrigan is doing about a card of a chat she directs (see `PendingApproval.kerrigan`). */
export type KerriganOnCard = { state: 'thinking' | 'yours'; at: string; why?: string; suggestion?: string };

/**
 * One of Kerrigan's replies, as the chat shows it (2026-11-12). `send`: a message to a chat — new or the one she sent the
 * last to — with the settings it goes with; `answer`: a card of the chat, answered in the operator's place; `ask`: a
 * question for the operator, or a card left to them; `done`: her report; `blocked`: why it cannot go on.
 */
/**
 * How Kerrigan's messages run, as the person fixed it (operator, 2026-11-23: "let the user choose how the task is
 * developed — plan mode, two chats, review, or none of them — and an automatic mode, as Kerrigan judges"). Each left out
 * is hers to choose for each message (automatic); `'on'` / `'off'` is the person's, and the runner sends with it
 * whatever she writes. Two chats is how a chat begins: a change reaches the next new chat she sends to.
 */
export type KerriganFixed = 'on' | 'off';
export type KerriganHow = { planMode?: KerriganFixed; twoChats?: KerriganFixed; review?: KerriganFixed };

export type KerriganRound = {
  status: 'send' | 'answer' | 'ask' | 'done' | 'blocked';
  at: string;
  understanding?: string;
  notes?: string;
  /** Where she looked before she decided, as she names them: a mail, a chat, a meeting's transcript, a file, the code. */
  sources?: string[];
  send?: {
    /** Her message's number among those she sent for this one of the operator's. */
    n: number;
    title: string;
    prompt: string;
    /** A new chat, or the one she sent to last. */
    chat: 'new' | 'same';
    planMode: boolean;
    twoChats: boolean;
    review: boolean;
    skill?: string;
    /** Which of the four the person fixed (2026-11-23), so the page tells their choice from hers. */
    fixed?: Array<'planMode' | 'twoChats' | 'review' | 'skill'>;
    /** The chat's session and the task the message is, once made; how it ended, and its summary. */
    sessionId?: string;
    taskId?: string;
    status?: TaskStatus;
    summary?: string;
    /** Undone by going back to before it, or to before one of hers before it (2026-12-03): when. */
    undone?: string;
  };
  /** A card of the chat: what it asked, and what was answered — by her, or by the operator before her. */
  card?: {
    id: string;
    kind: 'question' | 'plan' | 'retry';
    sessionId: string;
    taskId: string;
    actor?: Actor;
    text: string;
    options?: string[];
    answer?: string;
    by?: 'kerrigan' | 'operator';
    /** Left to the operator: why, and what she would choose. */
    yours?: { why: string; suggestion?: string };
  };
  /** Her own question for the operator, and their answer. */
  question?: { text: string; why?: string; options: string[]; multiple?: boolean; answer?: string };
  /** `done`: her report to the operator; `blocked`: what was done, and what would let it go on. */
  report?: string;
  evidence?: string[];
  needed?: string;
};

/** What Kerrigan did for one of the operator's messages, as the chat shows it. */
export type KerriganRecord = {
  rounds: KerriganRound[];
  /** The messages she sent to chats, and the most she may for this one of the operator's. */
  sent: number;
  maxSends: number;
  /** The messages that went to her own conversation. */
  messages: number;
  /** The chats she sent to, in order: their sessions. */
  chats: string[];
};

/** What the operator, or Settings, may choose for a subtask that failed for a technical reason (2026-10-25). */
export type RetryChoice = 'same' | 'fresh' | 'continue' | 'restore' | 'accept';

/**
 * Why a subtask of two chats did not end done (operator's specification, 2026-10-25), which says whether it may be tried
 * again: only a proven, temporary technical failure is, by itself.
 *
 *   TRANSIENT_CHAT_FAILURE           the chat or the browser: an answer that never came, came cut off or out of its
 *                                    format, a page, tab or connection that failed, a control that could not be used
 *   COMMAND_INFRASTRUCTURE_FAILURE   the commands could not be run at all (the shell was not there to run them)
 *   TASK_EVIDENCE_FAILURE            the work itself: a test or build that fails, a blocker, a refused command, a check
 *   USER_STOPPED                     the operator's Stop, or the window closed by them
 *   UNKNOWN_SIDE_EFFECT_STATE        a technical failure after something may have changed, and what is not known
 */
export type SubtaskFailure = 'TRANSIENT_CHAT_FAILURE' | 'COMMAND_INFRASTRUCTURE_FAILURE' | 'TASK_EVIDENCE_FAILURE' | 'USER_STOPPED' | 'UNKNOWN_SIDE_EFFECT_STATE';

/**
 * What an attempt left behind (see `sideEffectsOf`): nothing changed in the folder and nothing cut off (`none`); changes
 * made by commands that finished (`changed`); or something that may have changed and cannot be said (`unknown`).
 */
export type SideEffects = 'none' | 'changed' | 'unknown';

/** One attempt at a subtask (2026-10-25): each its own task in the worker's session, all under the subtask's number. */
export type SubtaskAttempt = {
  attempt: number;
  taskId: string;
  status: TaskStatus;
  /** Why it did not end done; absent when it did. */
  category?: SubtaskFailure;
  /** Why, in a sentence, without what does not belong in a record (tokens, paths of the profile). */
  reason?: string;
  /** The worker's conversation it ran in. */
  chatId?: string;
  startedAt?: string;
  endedAt?: string;
  /** Its commands: how many began, and how many finished (a command cut off began and did not). */
  commands: { started: number; completed: number };
  /** Whether it changed the folder; null when that could not be read. */
  repoChanged: boolean | null;
  sideEffects?: SideEffects;
  /** The attempt this one repeats. */
  retryOf?: number;
  /** A fresh worker's conversation. */
  fresh?: boolean;
  /** It carried on from the folder as the attempt before it left it, rather than from its start. */
  continued?: boolean;
  /** The folder put back to the subtask's start before it, by the operator's choice. */
  restored?: boolean;
  /** Who chose it: by Settings, by the operator on the card, or after a Stop. */
  by?: 'settings' | 'operator' | 'after-stop';
};

/** One reply of the lead: what it decided, and what came of it. */
export type LeadRound = {
  n: number;
  at: string;
  status: 'delegate' | 'plan' | 'ask' | 'done' | 'blocked';
  understanding?: string;
  notes?: string;
  /**
   * The subtask it gave, by its task in the worker's session: the last attempt's, when it was tried again (2026-10-25),
   * with every attempt in `attempts`, the most it may take in `maxAttempts`, and the report the lead was given.
   */
  subtask?: {
    n: number;
    taskId: string;
    title: string;
    readOnly?: boolean;
    fresh?: boolean;
    attempts?: SubtaskAttempt[];
    maxAttempts?: number;
    report?: string;
    /** Undone by going back to before it, or to before a subtask before it (2026-12-03): when. */
    undone?: string;
  };
  /** The question it asked the operator, and the answer it got. */
  question?: { text: string; why?: string; options?: string[]; multiple?: boolean; answer?: string; chosen?: string[]; at?: string; by?: 'kerrigan' };
  /** This reply made the list of subtasks, or changed it: its version, and how many came and went (see `LeadLedger`). */
  ledger?: { revision: number; added: number; removed: number; total: number };
};

/**
 * One subtask of the lead's list as it plans them (2026-10-21): "done" once the lead accepted its report, "running" the one
 * given now, "planned" still to come. `n` is the subtask's number once it has been given to the worker.
 */
export type LeadTodo = { title: string; status: 'done' | 'running' | 'planned' | 'blocked' | 'failed'; phase?: string; n?: number };

/**
 * The lead's list of subtasks (operator's feedback, 2026-10-21: "1 of 20 subtasks" read as twenty planned): sent whole with
 * every plan and subtask, kept here with a version that goes up when subtasks are added, dropped or reordered, and what
 * the last change added and dropped, so the chat shows where the work is against the plan, and the limit apart.
 */
export type LeadLedger = { revision: number; items: LeadTodo[]; at: string; added?: string[]; removed?: string[] };

/** What the lead of a message did, as the chat shows it. */
export type LeadRecord = {
  rounds: LeadRound[];
  /**
   * The messages sent to Copilot for this message of the operator's (2026-10-21: "show how many messages went to the
   * second chat too, to both, and how many in all"): to the lead, and to the worker across its subtasks.
   */
  messages?: { lead: number; worker: number };
  /** How many subtasks it has given, and the most it may. */
  subtasks: number;
  maxSubtasks: number;
  /** Its list of subtasks as it plans them now, when it has sent one. */
  ledger?: LeadLedger;
  /** What it says shows the result. */
  evidence?: string[];
  /** The worker's session, the subtasks' tasks are in. */
  workerSessionId?: string;
};

export function newId(prefix = ''): string {
  const now = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rnd = Math.random().toString(36).slice(2, 6);
  return `${prefix}${stamp}-${rnd}`;
}
