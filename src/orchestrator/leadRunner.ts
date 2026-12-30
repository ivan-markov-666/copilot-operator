/**
 * The two-chat mode (operator, 2026-10-20): "chat A takes the whole, complex task — it breaks it into steps, checks
 * that it understands it, plans, and directs; chat B carries out the small technical tasks — reads files, runs tests,
 * debugs, whatever it takes — and reports back to A. One LLM controls the process at a high level and knows what is to
 * be achieved; the other does the separate technical tasks. The browser is not closed between the two chats."
 *
 * So a message of such a conversation is run here, not by `runTask`. The conversation of the chat's session is the
 * lead's (A): it is given the lead's contract (`prompts/lead1.md`) and the assignment, and every reply of it is one
 * decision in the shape `protocol/leadSchema.ts` holds it to — a subtask for the worker, the plan, a question for the
 * operator, the result, or a stop. The worker (B) is a session of its own (`Session.workerOf`), made at the first
 * subtask, with a conversation of its own in the same Copilot window; each subtask is a task of it, run by `runTask`
 * as any chat message is, with everything that comes with that — commands asked about or not, Pause, Stop, the
 * checkpoint of the folder, the limits. The window goes from one conversation to the other and back (as the review's
 * does); it is never closed between them. The worker keeps its conversation across subtasks, so what it learnt of
 * the project stays with it, unless the lead asks for a fresh one.
 *
 * What the operator sees is the lead's record on the message (`Task.lead`): its understanding of the assignment, its
 * notes, its plan, the subtasks with the worker's commands under each, its questions with their answers, and the
 * result, which is the message's summary. The folder is photographed before the message and after it, so its changes
 * are shown and "go back" works for the whole of it.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatLost, isReplyTimeout, WindowClosed, type ChatTransport } from '../transport/chatTransport.js';
import { CLOSED_NOT_REOPENED } from '../transport/keptWindow.js';
import type { ReplyCapture } from '../transport/copilotTransport.js';
import { buildChatName, chatCode, savePointer, type ChatPointer } from '../transport/chatSession.js';
import { RunLog } from '../log/runLog.js';
import { gapFrom, Pacer } from '../util/pacing.js';
import { restoreCheckpoint, takeAfter, takeCheckpoint } from '../session/checkpoint.js';
import { commitFiles } from '../vcs/git.js';
import { buildStory } from '../session/story.js';
import { operatorNotesSection, whyItStopped } from '../session/compose.js';
import { describeDeviations } from '../protocol/replySchema.js';
import { leadFormatErrorMessage, parseLeadReply, UNDERSTANDING_FIRST, type Subtask } from '../protocol/leadSchema.js';
import { describePlan, planFrom } from './planMode.js';
import { ANSWER_MOVES_NOTHING, chosenSaid, NOBODY_ACTED } from './chosenAnswers.js';
import { closeLedger, describeLedger, nextLedger } from './leadLedger.js';
import { classifySubtaskEnd, describeAttempts, FAILURE_WORDS, retryMessage, retryPlan, sanitizedReason, sideEffectsOf, stepFacts, stepsOf, type RetryMode, type StepFacts } from './subtaskRetry.js';
import { ACTOR_WORDS, applySessionModel, enterSessionConversation, holdsWhilePaused, limitsMessageLength, redactsMessages, runTask, Sink, speakFor, staysOnItsChat, StoppedSend, type RunDeps, type TaskOutcome } from './taskRunner.js';
import type { Acting, Actor, LeadRecord, LeadRound, RetryChoice, Session, SubtaskAttempt, Task, TaskLimit, TaskPlan } from '../session/model.js';
import { approvedPlanOf } from '../session/model.js';
import { DEFAULT_VCS } from '../session/store.js';

/** The facts the assignment is sent with. */
export type AssignmentFacts = {
  workDir: string;
  maxSubtasks: number;
  maxIterations: number;
  maxRunMinutes: number;
  /** Whether the operator approves the lead's plan before the work goes on. */
  planApproval: boolean;
  /** The projects for reference only (2026-10-21): the worker reads them and changes nothing there. */
  reference?: Array<{ name: string; dir: string }>;
};

/** The assignment as the lead is given it: the operator's message, and what the runner tells it about the work. */
export function assignmentMessage(task: Pick<Task, 'title' | 'prompt' | 'skill'>, n: number, facts: AssignmentFacts, again: boolean): string {
  return [
    again
      ? 'New assignment in this same conversation. The lead\'s contract you were given at the start still applies unchanged: the same format, the same rules. Restate this assignment in "understanding" in your first reply to it.'
      : '',
    `## Assignment ${n}: ${task.title.trim() || 'untitled'}`,
    '',
    task.prompt.trim(),
    '',
    // The operator's skill for this kind of work (2026-10-21): the lead plans by it, and every subtask carries it to the worker.
    ...(task.skill?.text.trim()
      ? [
          `## Skill: ${task.skill.name}`,
          '',
          ...(task.skill.description.trim() ? [`For: ${task.skill.description.trim()}`, ''] : []),
          'The operator\'s instructions for this kind of work. Plan and judge the work by them; the worker is given them with every subtask.',
          '',
          task.skill.text.trim(),
          '',
        ]
      : []),
    '## What the runner tells you',
    '',
    `- The project folder, where the worker's commands run: ${facts.workDir || '(none is open)'}.`,
    `- You may give the worker at most ${facts.maxSubtasks} subtask(s) for this assignment. Each subtask may take the worker up to ${facts.maxIterations} messages and ${facts.maxRunMinutes} minutes.`,
    facts.planApproval
      ? '- The operator approves plans: when you send "plan", the work waits for their answer.'
      : '- Plans are not put to the operator here: send "plan" all the same, so it is on record; the work goes on at once.',
    ...((facts.reference?.length ?? 0) > 0
      ? [
          `- For reference only, changed by nothing: ${facts.reference!.map((p) => `${p.name} (${p.dir})`).join(', ')}. The worker may read them and run what only reads; whatever it changes there is put back. Plan no change in them; if the result needs one, say so to the operator.`,
        ]
      : []),
    '- Reply in the lead\'s format.',
  ]
    .filter((l, i) => l !== '' || i > 0)
    .join('\n')
    .trim();
}

/**
 * "Continue" on a message of the lead's that stopped before its result (a limit, Stop, the bot closed): in the same
 * conversation, told why it stopped, to carry on from where the work got to — the subtasks and their reports are above
 * it — rather than to start the assignment again.
 */
export function continuationMessage(task: Pick<Task, 'title' | 'continuing'>, n: number, facts: AssignmentFacts, unreported?: { n: number; title: string }, committed = true): string {
  const instruction = task.continuing?.instruction?.trim();
  return [
    `Continue assignment ${n}: ${task.title.trim() || 'untitled'}, in this same conversation. ${task.continuing ? whyItStopped(task.continuing, committed) : ''}`.trim(),
    '',
    'Do not start over: the subtasks so far and the worker\'s reports are above in this conversation. Say in "notes" where the work got to, and carry on from there in the lead\'s format.',
    ...(unreported
      ? ['', `Subtask ${unreported.n} (${unreported.title}) was cut off when the work stopped, and has no report: what it did is not known. Give it again, or a subtask that checks what it left, if the work still needs it. The next subtask you give is number ${unreported.n + 1}.`]
      : []),
    ...(instruction ? ['', 'The operator adds this, which wins where it and the assignment disagree:', '', instruction] : []),
    '',
    `You may give the worker up to ${facts.maxSubtasks} more subtask(s) for it.`,
  ].join('\n');
}

/** A subtask, as the worker is given it: a task of its own, written so that someone who knows nothing else can do it. */
export function subtaskPrompt(sub: Subtask, n: number): string {
  return [
    `This task comes from the lead of the work, not straight from the operator: it is subtask ${n} of a larger assignment. Your closing summary is your report to the lead — put in it exactly what the lead asks for under "Report back", with the evidence (commands, their output, files and lines), not only your conclusions.`,
    '',
    `## Goal`,
    sub.goal.trim(),
    ...(sub.context.trim() ? ['', '## What you need to know', sub.context.trim()] : []),
    ...(sub.steps.length > 0 ? ['', '## How to go about it', ...sub.steps.map((s, i) => `${i + 1}. ${s}`)] : []),
    '',
    '## Report back',
    sub.report.trim(),
    ...(sub.doneWhen.trim() ? ['', '## Done when', sub.doneWhen.trim()] : []),
    ...(sub.readOnly ? ['', 'This subtask changes nothing: read, run and diagnose, but do not create, change or delete a file.'] : []),
  ].join('\n');
}

/** A subtask as the lead gave it: what the worker is sent for it, once it has its number. */
type Given = { title: string; readOnly: boolean; fresh: boolean; prompt: (n: number) => string };

function givenOf(sub: Subtask): Given {
  return { title: sub.title, readOnly: sub.readOnly, fresh: sub.freshWorker, prompt: (n) => subtaskPrompt(sub, n) };
}

/**
 * What the lead is told when it carries on after a Stop and the operator had one subtask tried again first (2026-10-25):
 * the usual "continue", then that subtask's report under its own number.
 */
export function afterStopRetryMessage(continuation: string, n: number, report: string): string {
  return [continuation, '', `Before you go on: the operator had subtask ${n} tried again after the Stop, under its own number — it is not a new subtask. Its report:`, '', report].join('\n');
}

/** How a subtask ended, in the report's words. */
function endedAs(status: TaskOutcome['status']): string {
  switch (status) {
    case 'done':
      return 'done';
    case 'blocked':
      return 'blocked — the worker could not finish it';
    case 'limit-reached':
      return 'stopped at a limit of the settings, unfinished';
    case 'aborted':
      return 'stopped';
    default:
      return 'failed';
  }
}

/**
 * How many subtasks the lead has left, as it is told: never below none (second bug hunt, 2026-11-19). Settings lowered
 * under what was given already told it "Subtasks left: -3 of 5".
 */
export function subtasksLeft(given: number, max: number): string {
  return given > max ? `0 (${given} given; Settings now allow ${max})` : `${max - given} of ${max}`;
}

/** What the lead is told when it has no subtask left. */
export function noSubtasksLeft(max: number, given = max): string {
  return [
    given > max
      ? `No subtask is left: ${given} have been given, and Settings now allow ${max}. Do not send "delegate" again.`
      : `No subtask is left: all ${max} of this assignment have been used. Do not send "delegate" again.`,
    'Deliver what the work has found (status "done", with what is missing said plainly in "answer"), or stop (status "blocked", with what would let it go on in "needed").',
  ].join('\n');
}

/** What the lead is told when it gives a subtask that changes the folder before the operator approved its plan. */
export const PLAN_BEFORE_CHANGES = [
  'That subtask was not given to the worker: it changes the folder ("readOnly": false), and the operator approves plans in this conversation, so nothing changes before your plan is approved.',
  'Send your plan first ("status": "plan"). A survey that changes nothing ("readOnly": true) may still be given before it.',
].join('\n');

/** The plan, as the lead is told it was approved. */
export function leadPlanApproved(approval: NonNullable<TaskPlan['approved']>, left: number): string {
  return [
    approval.by === 'operator'
      ? 'The operator approved your plan.'
      : approval.by === 'kerrigan'
        ? 'Kerrigan, who directs this work for the operator, approved your plan.'
        : 'Your plan is on record; the operator is not asked about plans in this conversation.',
    ...(approval.note?.trim() ? ['', `With this from ${approval.by === 'kerrigan' ? 'her' : 'the operator'}, which wins where it and the plan disagree:`, '', approval.note.trim()] : []),
    '',
    `Carry it out now: give the worker the first subtask of it (status "delegate"). Subtasks left: ${left}.`,
  ].join('\n');
}

/** The operator — or Kerrigan in their place (2026-11-12) — asked the lead for another plan. */
export function leadPlanRevise(comment: string, version: number, byKerrigan = false): string {
  return [
    `${byKerrigan ? 'Kerrigan, who directs this work for the operator,' : 'The operator'} read version ${version} of your plan and asks for another. What to change:`,
    '',
    comment.trim(),
    '',
    'Send the whole revised plan (status "plan"), not only what changed. You may give the worker a subtask first if you need to find something out for it.',
  ].join('\n');
}

/** The operator's answer to the lead's question. */
export function operatorAnswerMessage(answer: string, left: number, many?: { chosen: string[]; written?: string }, by: boolean | 'kerrigan' | 'runner' = false): string {
  // A question of several answers (2026-11-02): the ones chosen, one a line, and what was written besides.
  const from = by === true ? 'kerrigan' : by || 'operator';
  // Taken by the runner as recommended (2026-12-22), not "the operator answers": nobody did.
  const who = from === 'kerrigan' ? 'Kerrigan, who directs this work for the operator,' : from === 'runner' ? 'The runner, Settings agreeing with what you propose,' : 'The operator';
  const said = many ? [`${who} answered your question, ` + chosenSaid(many)] : [`${who} ${from === 'runner' ? 'took your recommended answer' : 'answers your question'}:`, '', answer.trim()];
  return [...said, ...(from === 'operator' ? [] : ['', NOBODY_ACTED]), '', `Go on in the lead's format. Subtasks left: ${left}.`, ...(from === 'operator' ? ['', ANSWER_MOVES_NOTHING] : [])].join('\n');
}

/** Nobody can answer the lead's question (a run with no page to ask on). */
export const NOBODY_TO_ASK =
  'Nobody can answer a question in this run: decide it yourself, the way that keeps the most options open, say the assumption in "notes", and go on.';

export async function runLeadTask(transport: ChatTransport, session: Session, task: Task, deps: RunDeps): Promise<TaskOutcome> {
  const { cfg, store, bus, signal } = deps;
  const attempt = task.attempt ?? 1;
  const runId = task.runId ?? `${session.id}-${task.id}${attempt > 1 ? `-a${attempt}` : ''}`;
  const log = new RunLog(runId, cfg.resolved.runsDir);
  const sink = new Sink(log, bus, session.id, task.id);
  const taskLogPath = log.path('task-log.txt');
  await mkdir(log.path('replies'), { recursive: true });
  await mkdir(log.path('messages'), { recursive: true });
  const record = async (heading: string, body: string): Promise<void> => {
    await appendFile(taskLogPath, `\n${'='.repeat(78)}\n${heading}\n${'='.repeat(78)}\n${body.trimEnd()}\n`, 'utf8').catch(() => undefined);
  };
  const setTask = async (mutate: (t: Task) => void): Promise<void> => {
    await store.updateTask(session.id, task.id, mutate);
  };
  // Who is at work on the message now (2026-10-22): the lead, or the worker on a subtask it was given.
  const actingNow = async (actor: Actor, more: Omit<Acting, 'actor' | 'since'> = {}): Promise<void> => {
    const acting: Acting = { actor, since: new Date().toISOString(), ...more };
    await setTask((t) => {
      t.acting = acting;
    });
    sink.event('acting', acting, `at work now: ${ACTOR_WORDS[actor]}${more.subtask ? ` (subtask ${more.subtask})` : ''}`);
  };
  /** "Most subtasks the lead may give", as Settings have it now: saved during the message, it counts at once (bug hunt 2026-11-18). */
  const max = (): number => Math.max(1, cfg.limits.maxSubtasks ?? 20);
  /*
   * The most subtasks this attempt may have given in all: `max`, and as many again as the attempt before had given when a
   * subtask is tried again after a Stop, its record carried on (2026-10-25), or when the message is carried on (2026-11-18).
   */
  let givenBefore = 0;
  const lead: LeadRecord = { rounds: [], subtasks: 0, maxSubtasks: max() };
  const limit = (): number => (lead.maxSubtasks = givenBefore + max());
  const saveLead = async (): Promise<void> => {
    const copy = JSON.parse(JSON.stringify(lead)) as LeadRecord;
    await setTask((t) => {
      t.lead = copy;
      t.iterations = copy.rounds.length;
    });
  };

  // From here the message's minutes are counted, its pauses taken off (2026-10-21).
  const leadStartedAt = Date.now();
  await setTask((t) => {
    t.status = 'running';
    t.runId = runId;
    t.runGroup = deps.runGroup;
    t.startedAt = new Date().toISOString();
    t.lead = { rounds: [], subtasks: 0, maxSubtasks: max() };
  });
  await writeFile(taskLogPath, `TASK: ${task.title}\nSESSION: ${session.name} (${session.id})\nRUN: ${runId}\nSTARTED: ${new Date().toISOString()}\nMODE: lead and worker\n`, 'utf8');
  sink.event('task-started', { runId, title: task.title, lead: true }, `task "${task.title}" starting with a lead and a worker (run ${runId})`);
  await actingNow('lead');

  // The folder before the message, for "go back" and for what the whole of it changed.
  const chatDir = session.projectDir?.trim() ?? '';
  let checkpoint = task.checkpoint;
  if (!checkpoint && chatDir) {
    const cp = await takeCheckpoint(chatDir, task.id).catch((e: unknown) => ({ problem: (e as Error).message }));
    if ('problem' in cp) sink.event('chat-checkpoint-missing', { problem: cp.problem }, `no way back to before this message: ${cp.problem}`, 'warn');
    else {
      checkpoint = cp;
      await setTask((t) => {
        t.checkpoint = cp;
      });
      sink.event('chat-checkpoint', { commit: cp.commit, branch: cp.branch, head: cp.head }, `the folder before this message is kept as ${cp.commit.slice(0, 8)} (on ${cp.branch || cp.head.slice(0, 8)})`);
    }
  }

  const pacer = new Pacer({
    enabled: cfg.pacing.enabled,
    settleMs: cfg.pacing.settleMs,
    maxMessagesPerHour: cfg.pacing.maxMessagesPerHour,
    gapMs: gapFrom(cfg.pacing),
    signal,
    onGap: (ms) => sink.event('pacing-gap', { ms, lead: true }, `the next message to the lead waits ${Math.ceil(ms / 1000)} s: Settings ask for a pause between messages`),
  });
  // The pauses as Settings have them when one is saved while the lead works (2026-11-03); the worker's task says the rest.
  const unlive =
    deps.live?.onChange(() =>
      pacer.retune({ enabled: cfg.pacing.enabled, settleMs: cfg.pacing.settleMs, maxMessagesPerHour: cfg.pacing.maxMessagesPerHour, gapMs: gapFrom(cfg.pacing) }),
    ) ?? (() => undefined);
  let limitHit: TaskLimit | undefined;

  /*
   * Paused (see `Hold`): the lead's next message waits, as the worker's do in `runTask`. True when the run was stopped
   * while it was held.
   */
  const holdHere = async (): Promise<boolean> => {
    const hold = deps.hold;
    if (!hold?.held || signal?.aborted) return false;
    const from = Date.now();
    sink.event('task-paused', { before: 'message', lead: true }, 'paused by the operator: nothing more is sent to the lead until Continue');
    await hold.until(signal);
    const stopped = !!signal?.aborted;
    sink.event('task-resumed', { heldMs: Date.now() - from, stopped }, stopped ? 'stopped while paused' : 'continued by the operator');
    return stopped;
  };
  // No message to the lead longer than Settings allow as text: the rest goes attached (2026-10-22).
  // Each one into the lead's own conversation, the window put back on it when it has left it (2026-11-09).
  const leadChat = redactsMessages(limitsMessageLength(holdsWhilePaused(staysOnItsChat(transport, signal), holdHere), {
    get max() {
      return cfg.limits.maxMessageChars;
    },
    dir: log.path('messages'),
    onLong: ({ chars, max, file }) =>
      sink.event('message-long', { chars, max, file, lead: true }, `a message to the lead of ${chars} characters is over the ${max} sent as text: its beginning is sent, the whole of it attached as ${file}`, 'warn'),
  }), {
    patterns: cfg.report.redactPatterns,
    onRedacted: (hits) => sink.event('message-redacted', { redactions: hits, lead: true }, `secrets taken out of a message to the lead before it was sent: ${hits.map((h) => `${h.name} ×${h.count}`).join(', ')}`, 'warn'),
  });

  let sent = 0;
  let replies = 0;
  /** One message to the lead, and its reply. */
  /*
   * `withNotes` false for the contract (third hunt, 2026-11-20): its reply is not read, and a note sent with it went with
   * the rules of the conversation instead of with the work — the assignment, after it, carries them.
   */
  const tell = async (text: string, withNotes = true): Promise<string> => {
    await pacer.throttleSend();
    // The operator's notes written while the work goes on ("Add to it") go to the lead with its next message.
    const notes = withNotes ? await store.takeUnsentNotes(session.id, task.id).catch(() => []) : [];
    const message = notes.length > 0 ? `${text}\n\n${operatorNotesSection(notes, true)}` : text;
    if (notes.length > 0) sink.event('operator-note-sent', { notes: notes.length, with: 'lead' }, `${notes.length} note(s) from the operator go to the lead`);
    const before = await leadChat.sendAndConfirm(message);
    sent += 1;
    // Counted for the operator, with the worker's (2026-10-21): shown under the message and in the status bar.
    lead.messages = { lead: sent, worker: lead.messages?.worker ?? 0 };
    await saveLead();
    await writeFile(log.path('messages', `${String(sent).padStart(2, '0')}.md`), message, 'utf8').catch(() => undefined);
    sink.event('message-sent', { n: sent, chars: message.length, lead: true, chatId: session.chat?.chatId ?? null }, `message ${sent} sent to the lead (${message.length} chars)`);
    await record(`TO THE LEAD (${sent})`, message);
    const reply: ReplyCapture = await leadChat.waitForReply(before);
    replies += 1;
    await writeFile(log.path('replies', `${String(replies).padStart(2, '0')}-lead.md`), reply.markdown, 'utf8').catch(() => undefined);
    await record(`FROM THE LEAD (${replies})`, reply.markdown);
    await pacer.settle();
    await registerLeadChat();
    return reply.markdown;
  };

  /** The lead's conversation, put on record and named once it exists. */
  const registerLeadChat = async (): Promise<void> => {
    if (session.chat) return;
    const chatId = await transport.currentChatId().catch(() => null);
    if (!chatId) return;
    const asked = buildChatName(chatCode(session.id), session.name);
    const saved = await transport.nameChat(chatId, asked).catch(() => false as const);
    const chat: ChatPointer = {
      chatId,
      url: `${cfg.copilot.url.replace(/\/chat.*$/, '')}/chat/conversation/${chatId}?es=SSR`,
      name: saved || asked,
      ...(saved !== false ? {} : { named: false }),
      runId,
      createdAt: new Date().toISOString(),
    };
    session.chat = chat;
    await store.updateSession(session.id, (s) => {
      s.chat = chat;
    });
    await savePointer(log.path('chat.json'), chat).catch(() => undefined);
    sink.event('chat-registered', { ...chat, lead: true }, `the lead's chat: ${chat.name}`);
  };

  const finish = async (status: TaskOutcome['status'], reason?: string, summary?: string): Promise<TaskOutcome> => {
    // What the whole of the message changed: the folder against its photograph from before it.
    let vcs: Task['vcs'];
    if (checkpoint && chatDir) {
      const after = await takeAfter(chatDir, task.id, checkpoint).catch((e: unknown) => ({ problem: (e as Error).message }));
      if (!('problem' in after)) vcs = { baseCommit: checkpoint.commit, commit: after.commit, files: await commitFiles(chatDir, after.commit).catch(() => []) };
    }
    await saveLead();
    await setTask((t) => {
      if (vcs) t.vcs = vcs;
      t.status = status;
      delete t.acting;
      t.finishedAt = new Date().toISOString();
      const held = deps.hold?.pausedSince(leadStartedAt) ?? 0;
      if (held > 0) t.pausedMs = held;
      t.summary = summary;
      t.reason = reason;
      t.logFile = 'task-log.txt';
      if (limitHit) t.limit = limitHit;
    });
    await record(`TASK ${status.toUpperCase()}`, [summary ?? '', reason ? `Reason: ${reason}` : ''].filter(Boolean).join('\n\n') || '(no details)');
    sink.event('task-finished', { status, reason, iterations: lead.rounds.length, subtasks: lead.subtasks, lead: true }, `task "${task.title}" ${status}${reason ? `: ${reason}` : ''}`);
    unlive();
    await log.close();
    return { status, iterations: lead.rounds.length, summary, reason };
  };

  /** The worker's session: made at the first subtask, with the chat's folder and the worker's model. */
  const workerSession = async (): Promise<Session> => {
    const now = await store.getSession(session.id);
    const id = now?.lead?.workerSessionId;
    const existing = id ? await store.getSession(id) : null;
    if (existing) {
      deps.onWorker?.(existing.id, session.id);
      lead.workerSessionId = existing.id;
      return existing;
    }
    const made = await store.createSession(`worker: ${session.name.replace(/^chat: /, '')}`, session.projectDir ?? '');
    const lead2 = now?.lead ?? {};
    const worker = await store.updateSession(made.id, (s) => {
      s.kind = 'chat';
      s.workerOf = session.id;
      s.onFailure = 'continue';
      /*
       * No version control of its own, as the chat has none (2026-10-17): the worker works on the branch the folder is
       * on, and each subtask is photographed instead. A session is made with it on, and the first worker made a branch
       * of the operator's repository and committed on it (found by the check, 2026-10-20).
       */
      s.vcs = { ...(s.vcs ?? DEFAULT_VCS), enabled: false, repoDir: '' };
      s.projectDir = session.projectDir ?? '';
      // The lead judges the worker's reports; there is no review of its own.
      s.review = { enabled: false, model: '' };
      s.planMode = 'off';
      /*
       * The worker's model as chosen under the chat's box; with none chosen, the lead's — by hand when the lead's is.
       * A worker with no model of its own would be asked about by hand on every conversation that named one.
       */
      /*
       * The worker's model as chosen under the chat's box; with none chosen, Settings' model for the worker (2026-10-23:
       * three models in Settings — the worker's, the lead's, the review's); with none there either, the lead's, by hand
       * when the lead's is — as before Settings had one for each.
       */
      const own = lead2.workerModel?.trim();
      const fromSettings = (cfg.copilot.defaultModel ?? '').trim();
      if (lead2.workerManualModel || (!own && !fromSettings && now?.manualModel)) s.manualModel = true;
      else if (own || (!fromSettings && now?.model?.trim())) {
        s.model = own || now?.model?.trim();
        s.modelSource = 'operator';
      }
      if (session.lang) s.lang = session.lang;
    });
    await store.updateSession(session.id, (s) => {
      s.lead = { ...(s.lead ?? {}), workerSessionId: worker.id };
    });
    lead.workerSessionId = worker.id;
    deps.onWorker?.(worker.id, session.id);
    sink.event('worker-made', { workerSessionId: worker.id }, 'a worker for the lead\'s subtasks');
    return worker;
  };

  /** The worker's report of a subtask, as the lead is given it: its last attempt's, with how the earlier ones went. */
  const reportOf = async (workerId: string, taskId: string, out: TaskOutcome, n: number, title: string, tries?: { attempts: SubtaskAttempt[]; maxAttempts: number }): Promise<string> => {
    const w = await store.getSession(workerId);
    const t = w?.tasks.find((x) => x.id === taskId);
    const steps = await stepsOfTask(t);
    const commands = steps.slice(-25).map((s) => `- \`${s.command.replace(/\s+/g, ' ').slice(0, 160)}\` → ${s.exitCode ?? s.outcome ?? '?'}`);
    const files = (t?.vcs?.files ?? []).map((f) => f.path);
    const last = tries?.attempts.at(-1);
    const attempts = tries ? describeAttempts(tries.attempts, tries.maxAttempts) : '';
    return [
      `Report of subtask ${n} (${title}): ${endedAs(out.status)}.`,
      // Which kind of ending it was (2026-10-25), and the attempts, when it was tried more than once.
      ...(last?.category ? ['', `It ended for this reason: ${FAILURE_WORDS[last.category]}.`] : []),
      ...(attempts ? ['', attempts] : []),
      '',
      '### The worker\'s report',
      (t?.summary ?? out.summary ?? '').trim() || '(the worker gave no summary)',
      ...(out.status !== 'done' && (t?.reason ?? out.reason) ? ['', `### Why it ended so`, (t?.reason ?? out.reason ?? '').trim()] : []),
      ...(commands.length > 0 ? ['', `### The commands it ran, and their exit codes${steps.length > 25 ? ` (the last 25 of ${steps.length})` : ''}`, ...commands] : ['', 'It ran no command.']),
      '',
      files.length > 0 ? `Files it changed: ${files.join(', ')}.` : 'It changed no file.',
      ...((t?.deviations?.length ?? 0) > 0 ? ['', describeDeviations(t!.deviations!)] : []),
      '',
      `Subtasks left: ${subtasksLeft(lead.subtasks, limit())}.`,
      // Its own list, as it sent it last, to send again with the next subtask (2026-10-21).
      ...(lead.ledger ? ['', describeLedger(lead.ledger, lead.subtasks, limit())] : []),
      'Reply in the lead\'s format: the next subtask, the plan, a question for the operator, or the result.',
    ].join('\n');
  };

  /** The steps of a worker's task, as its run folder has them. */
  const stepsOfTask = async (t: Task | undefined): Promise<ReturnType<typeof stepsOf>> => {
    const story = t?.runId ? await buildStory(cfg.resolved.runsDir, t.runId, t, false).catch(() => null) : null;
    return stepsOf(story?.entries ?? []);
  };

  /*
   * Trying a subtask again (operator's specification, 2026-10-25; see `subtaskRetry.ts`): as Settings say, at most so
   * many times more, so far apart. Only for two chats.
   */
  const retrying = {
    // As Settings have them when a subtask is tried again (2026-11-03: a save takes effect at once).
    get mode(): RetryMode {
      return (cfg.limits.subtaskRetryMode ?? 'ask') as RetryMode;
    },
    get maxAttempts(): number {
      return 1 + Math.max(0, Math.min(3, cfg.limits.subtaskRetries ?? 2));
    },
    get waitMs(): number {
      return Math.max(0, cfg.limits.subtaskRetryWaitSec ?? 15) * 1000;
    },
  };
  /** A pause the run's Stop ends. */
  const pauseFor = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (ms <= 0 || signal?.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });

  /** What the subtasks done before this one reported, for a fresh worker's conversation, which has not seen them. */
  const predecessors = (before: number): Array<{ n: number; title: string; report: string }> =>
    lead.rounds.flatMap((r) =>
      r.subtask && r.subtask.n < before && r.subtask.report && (r.subtask.attempts?.at(-1)?.status ?? 'done') === 'done' ? [{ n: r.subtask.n, title: r.subtask.title, report: r.subtask.report }] : [],
    );

  /** One attempt at a subtask: a task of the worker's, in its conversation (a fresh one when asked), carried out there. */
  const runAttempt = async (given: Given, n: number, attempt: number, prompt: string, fresh: boolean): Promise<{ out: TaskOutcome; done: Task; workerId: string } | { stopped: true; taskId: string }> => {
    let worker = await workerSession();
    if (fresh && worker.chat) {
      worker = await store.updateSession(worker.id, (s) => {
        s.chat = undefined;
        s.contractSent = false;
        s.modelByHand = undefined;
      });
      sink.event('worker-fresh', { n, attempt }, `subtask ${n}${attempt > 1 ? `, attempt ${attempt},` : ''} goes to a fresh worker conversation`);
    }
    const made = await store.addTask(worker.id, {
      title: attempt > 1 ? `${n}. ${given.title} (attempt ${attempt})` : `${n}. ${given.title}`,
      level2: '',
      prompt,
      reviewEnabled: false,
      readOnly: given.readOnly,
      ...(task.skill ? { skill: task.skill } : {}),
    });
    await store.updateTask(worker.id, made.id, (t) => {
      t.fromLead = { sessionId: session.id, taskId: task.id, n };
    });
    // Gone back to before work the worker did (2026-12-03): told with its next subtask.
    const back = (await store.getSession(worker.id))?.rewindNote;
    if (back) {
      await store.addTaskNote(worker.id, made.id, back);
      await store.updateSession(worker.id, (s) => {
        s.rewindNote = undefined;
      });
    }
    // The attempt at work is the subtask's task the chat shows, from its first command.
    const sub = currentRound!.subtask!;
    sub.taskId = made.id;
    sub.attempts = [
      ...(sub.attempts ?? []).filter((a) => a.attempt !== attempt),
      { attempt, taskId: made.id, status: 'running', startedAt: new Date().toISOString(), commands: { started: 0, completed: 0 }, repoChanged: null, ...(fresh ? { fresh: true } : {}) },
    ];
    await saveLead();
    sink.event(attempt > 1 ? 'subtask-retried' : 'subtask-given', { n, taskId: made.id, title: given.title, attempt, readOnly: given.readOnly, fresh }, attempt > 1 ? `subtask ${n} tried again, attempt ${attempt} of ${sub.maxAttempts}: ${given.title}` : `subtask ${n} to the worker: ${given.title}`);
    await actingNow('worker', { subtask: n });

    // To the worker's conversation, in the same window.
    speakFor(transport, worker.id);
    const freshChat = !worker.chat;
    await enterSessionConversation(transport, worker, { closeOnFailure: false });
    const model = await applySessionModel(transport, worker, bus, cfg, store, deps.models, freshChat, signal);
    if (model.refused) {
      speakFor(transport, session.id);
      if (signal?.aborted) return { stopped: true, taskId: made.id };
      throw new Error(`The worker's conversation could not be put on its model: ${model.refused}`);
    }
    const current = (await store.getSession(worker.id)) as Session;
    const subtask = current.tasks.find((x) => x.id === made.id) as Task;
    // Every message the worker's task sends is counted as the worker's, as it goes.
    const counted = new Proxy(transport, {
      get(target, key) {
        if (key === 'sendAndConfirm') {
          return async (...args: Parameters<ChatTransport['sendAndConfirm']>) => {
            const r = await target.sendAndConfirm(...args);
            lead.messages = { lead: lead.messages?.lead ?? sent, worker: (lead.messages?.worker ?? 0) + 1 };
            await saveLead();
            return r;
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const out = await runTask(counted, current, subtask, { ...deps, approvePlan: undefined });
    speakFor(transport, session.id);
    if (transport.closedOutside()) throw new WindowClosed();
    if (signal?.aborted) return { stopped: true, taskId: made.id };
    sink.event('subtask-ended', { n, status: out.status, attempt }, `subtask ${n}${attempt > 1 ? ` (attempt ${attempt})` : ''} ${out.status}`);
    const done = ((await store.getSession(worker.id))?.tasks.find((x) => x.id === made.id) ?? subtask) as Task;
    return { out, done, workerId: worker.id };
  };

  /** The round whose subtask is being worked: an attempt writes itself on it. */
  let currentRound: LeadRound | null = null;

  /**
   * One subtask, to its end: tried, and tried again when it failed for a technical reason and Settings, or the operator
   * on its card, say so (2026-10-25) — under the same number, never counted as another subtask, each attempt on record —
   * then back to the lead with the report of its last attempt and how the others went. `resume`: after a Stop, the
   * subtask the operator chose to try again, with the attempts it already had, carried on from the folder as it is.
   */
  const runSubtask = async (given: Given, round: LeadRound, resume?: { n: number; fresh: boolean; restored?: boolean; from: NonNullable<LeadRound['subtask']>; firstPrompt: string }): Promise<{ report: string } | 'stopped'> => {
    let n: number;
    if (resume) n = resume.n;
    else {
      lead.subtasks += 1;
      n = lead.subtasks;
    }
    const firstPrompt = resume ? resume.firstPrompt : given.prompt(n);
    round.subtask = {
      n,
      taskId: resume?.from.taskId ?? '',
      title: given.title,
      ...(given.readOnly ? { readOnly: true } : {}),
      ...(given.fresh ? { fresh: true } : {}),
      attempts: [...(resume?.from.attempts ?? [])],
      maxAttempts: Math.max(retrying.maxAttempts, (resume?.from.attempts?.length ?? 0) + 1),
    };
    currentRound = round;
    const sub = round.subtask;
    await saveLead();

    let attempt = (sub.attempts?.length ?? 0) + 1;
    // Put back to its start before (a card the queue kept, 2026-11-18): told it starts over, not to carry on.
    let how: { fresh: boolean; continued: boolean; restored: boolean; by?: SubtaskAttempt['by'] } = resume ? { fresh: resume.fresh, continued: !resume.restored, restored: !!resume.restored, by: 'after-stop' } : { fresh: given.fresh, continued: false, restored: false };
    // What the attempt before left, for the next one's message: what finished, what was cut off, what changed so far.
    let previous: { why: string; done: StepFacts['done']; cutOff: string[] } | undefined;
    let changedSoFar: string[] = [];
    if (resume && resume.from.attempts?.length) {
      const last = resume.from.attempts.at(-1)!;
      const w = lead.workerSessionId ? await store.getSession(lead.workerSessionId) : null;
      const lastTask = w?.tasks.find((x) => x.id === last.taskId);
      const facts = stepFacts(await stepsOfTask(lastTask));
      previous = { why: last.reason ? `${FAILURE_WORDS[last.category ?? 'USER_STOPPED']}: ${last.reason}` : FAILURE_WORDS[last.category ?? 'USER_STOPPED'], done: facts.done, cutOff: facts.cutOff };
      // Put back to the subtask's start: nothing the attempts before changed is there any more.
      changedSoFar = resume.restored ? [] : [...new Set(resume.from.attempts.flatMap((a) => (w?.tasks.find((x) => x.id === a.taskId)?.vcs?.files ?? []).map((f) => f.path)))];
    }
    let ended: { out: TaskOutcome; done: Task; workerId: string } | undefined;

    for (;;) {
      const prompt =
        attempt === 1 || !previous
          ? firstPrompt
          : retryMessage(firstPrompt, { n, attempt, maxAttempts: sub.maxAttempts!, why: previous.why, continued: how.continued, restored: how.restored, fresh: how.fresh, done: previous.done, cutOff: previous.cutOff, changed: changedSoFar, predecessors: predecessors(n) });
      let one: Awaited<ReturnType<typeof runAttempt>>;
      try {
        one = await runAttempt(given, n, attempt, prompt, how.fresh);
      } catch (e) {
        // Its record closed, not left "running": the window closed by the operator, or the chat failing under the lead.
        const open = sub.attempts?.find((a) => a.attempt === attempt && a.status === 'running');
        if (open) {
          const theirs = e instanceof WindowClosed || e instanceof StoppedSend || !!signal?.aborted;
          Object.assign(open, { status: theirs ? 'aborted' : 'failed', category: theirs ? 'USER_STOPPED' : 'TRANSIENT_CHAT_FAILURE', reason: sanitizedReason((e as Error).message), endedAt: new Date().toISOString() });
          await saveLead().catch(() => undefined);
        }
        throw e;
      }
      const mark = sub.attempts!.find((a) => a.attempt === attempt)!;
      Object.assign(mark, { ...(how.continued && attempt > 1 ? { continued: true } : {}), ...(how.restored ? { restored: true } : {}), ...(attempt > 1 ? { retryOf: attempt - 1 } : {}), ...(how.by ? { by: how.by } : {}) });
      if ('stopped' in one) {
        Object.assign(mark, { status: 'aborted', category: 'USER_STOPPED', reason: 'stopped by the operator', endedAt: new Date().toISOString() });
        await saveLead();
        return 'stopped';
      }
      ended = one;
      const facts = stepFacts(await stepsOfTask(one.done));
      const category = classifySubtaskEnd(one.done);
      const side = sideEffectsOf(one.done, facts);
      const workerNow = await store.getSession(one.workerId);
      Object.assign(mark, {
        status: one.done.status,
        ...(category ? { category: category !== 'TASK_EVIDENCE_FAILURE' && category !== 'USER_STOPPED' && side.state === 'unknown' ? 'UNKNOWN_SIDE_EFFECT_STATE' : category } : {}),
        ...(category ? { reason: sanitizedReason(one.done.reason ?? one.out.reason) } : {}),
        ...(workerNow?.chat?.chatId ? { chatId: workerNow.chat.chatId } : {}),
        endedAt: new Date().toISOString(),
        commands: { started: facts.started, completed: facts.completed },
        repoChanged: one.done.vcs?.commit ? side.changed.length > 0 : null,
        sideEffects: side.state,
      } satisfies Partial<SubtaskAttempt>);
      changedSoFar = [...new Set([...changedSoFar, ...side.changed])];
      await saveLead();

      const plan = retryPlan({ category, sideEffects: side.state, mode: retrying.mode, attempt, maxAttempts: sub.maxAttempts!, canAsk: !!deps.askSubtaskRetry });
      if (category && category !== 'TASK_EVIDENCE_FAILURE') {
        sink.event('subtask-attempt-failed', { n, attempt, category: mark.category, sideEffects: side.state, plan: plan.do }, `subtask ${n}, attempt ${attempt} of ${sub.maxAttempts}: ${FAILURE_WORDS[mark.category!]} (${side.why})${plan.do === 'lead' ? ` — to the lead: ${plan.why}` : ''}`, 'warn');
      }
      if (plan.do === 'lead') break;
      let choice: RetryChoice;
      let by: SubtaskAttempt['by'];
      if (plan.do === 'ask') {
        const got = await deps.askSubtaskRetry!({
          sessionId: one.workerId,
          taskId: one.done.id,
          retry: { n, title: given.title, attempt, maxAttempts: sub.maxAttempts!, category: plan.category, reason: mark.reason ?? '', sideEffects: side.state, changed: side.changed, choices: plan.choices },
        });
        if (got === 'stop' || signal?.aborted) return 'stopped';
        if (got === 'accept') {
          sink.event('subtask-retry-declined', { n, attempt }, `subtask ${n}: the operator takes it as failed; the lead decides`);
          break;
        }
        choice = got;
        by = 'operator';
      } else {
        choice = plan.choice;
        by = 'settings';
      }
      /*
       * What the next attempt starts from. Put back to the subtask's start only at the operator's word — never by itself;
       * carried on from the folder as it is when something changed, the commands that finished not to be run again.
       */
      let restored = false;
      if (choice === 'restore') {
        const firstTask = (await store.getSession(one.workerId))?.tasks.find((x) => x.id === sub.attempts![0]!.taskId);
        const cp = firstTask?.checkpoint;
        const back = cp && chatDir ? await restoreCheckpoint(chatDir, cp) : { ok: false as const, problem: 'the subtask\'s start was not photographed' };
        if (!back.ok) {
          sink.event('subtask-restore-failed', { n, problem: back.problem }, `subtask ${n}: the folder could not be put back to the subtask's start (${back.problem}); the lead decides`, 'error');
          break;
        }
        restored = true;
        changedSoFar = [];
        sink.event('subtask-restored', { n, safety: back.safety }, `subtask ${n}: the folder put back to how it was when the subtask began, at the operator's word (what it was is kept as ${back.safety.slice(0, 8)})`);
      }
      how = { fresh: choice === 'fresh', continued: !restored && (choice === 'continue' || side.state === 'changed'), restored, by };
      previous = { why: `${FAILURE_WORDS[mark.category ?? 'TRANSIENT_CHAT_FAILURE']}${mark.reason ? `: ${mark.reason}` : ''}`, done: facts.done, cutOff: facts.cutOff };
      if (retrying.waitMs > 0) {
        sink.event('subtask-retry-wait', { n, ms: retrying.waitMs }, `subtask ${n} is tried again in ${Math.round(retrying.waitMs / 1000)} s`);
        await pauseFor(retrying.waitMs);
        if (signal?.aborted) return 'stopped';
      }
      attempt += 1;
    }

    await actingNow('lead');
    // Back to the lead's conversation.
    const leadNow = (await store.getSession(session.id)) as Session;
    await enterSessionConversation(transport, leadNow, { closeOnFailure: false });
    const back = await applySessionModel(transport, leadNow, bus, cfg, store, deps.models, false, signal);
    if (back.refused) {
      if (signal?.aborted) return 'stopped';
      throw new Error(`The lead's conversation could not be put on its model again: ${back.refused}`);
    }
    const report = await reportOf(ended!.workerId, ended!.done.id, ended!.out, n, given.title, { attempts: sub.attempts!, maxAttempts: sub.maxAttempts! });
    // Kept with the subtask: what a fresh worker trying a later one is told was done before it.
    sub.report = report.slice(0, 6000);
    await saveLead();
    return { report };
  };

  try {
    const facts: AssignmentFacts = {
      workDir: chatDir,
      maxSubtasks: max(),
      maxIterations: cfg.limits.maxIterations,
      maxRunMinutes: cfg.limits.maxRunMinutes,
      planApproval: session.planMode === 'approve' && !!deps.approvePlan,
      reference: [
        ...(cfg.project.readOnly && cfg.project.rootDir ? [{ name: cfg.project.name || cfg.project.rootDir, dir: cfg.project.rootDir }] : []),
        ...cfg.project.others.filter((o) => o.readOnly).map((o) => ({ name: o.name, dir: o.rootDir })),
      ],
    };
    const n = session.tasks.findIndex((x) => x.id === task.id) + 1;
    const contract = (await store.getLead1()).content.trim();
    // Carried on in its own conversation: told why it stopped, and to go on from there (see `continuationMessage`).
    const carryingOn = !!task.continuing && !!session.contractSent;
    /*
     * The attempt carried on (bug hunt 2026-11-18): its subtasks are counted on, not numbered from 1 again under the
     * reports of 1 to k above in the conversation, and one it was cut off in, with no report, is named to the lead.
     */
    const prior = carryingOn ? task.attempts?.at(-1)?.lead : undefined;
    const lastGiven = prior ? [...prior.rounds].reverse().find((r) => r.subtask)?.subtask : undefined;
    // Not one tried again first, nor one the operator took as failed on its card (2026-11-19): the lead is told that.
    const unreported = lastGiven && !lastGiven.report && !task.continuing?.retrySubtask && task.continuing?.takenAsFailed?.n !== lastGiven.n ? { n: lastGiven.n, title: lastGiven.title } : undefined;
    const assignment = carryingOn ? continuationMessage(task, n || 1, facts, unreported, !!session.vcs?.enabled) : assignmentMessage(task, n || 1, facts, !!session.contractSent);
    await setTask((t) => {
      t.firstMessage = session.contractSent ? assignment : `${contract}\n\n---\n\n${assignment}`;
    });
    await record('OPENING MESSAGE', session.contractSent ? assignment : `${contract}\n\n---\n\n${assignment}`);

    if (signal?.aborted) return await finish('aborted', 'stopped before the assignment was sent');
    let markdown: string;
    if (!session.contractSent) {
      await tell(contract, false);
      session.contractSent = true;
      await store.updateSession(session.id, (s) => {
        s.contractSent = true;
      });
    }
    /*
     * After a Stop, the subtask the operator chose to try again (2026-10-25): first, under its own number, on the record
     * the stopped attempt left — its rounds, its list of subtasks, the subtasks given, its worker — carried on from the
     * folder as it is; then the lead is told to carry on, with that subtask's report.
     */
    const retryFirst = carryingOn ? task.continuing?.retrySubtask : undefined;
    /*
     * The rounds of the attempt before, copied with its record when a subtask is tried again after a Stop: not this
     * attempt's to count against its limit (bug hunt 2026-11-18: a Stop near the last round ended the next attempt at
     * the limit as soon as the retried subtask's report went out).
     */
    let roundsBefore = 0;
    const before = retryFirst ? task.attempts?.at(-1)?.lead : undefined;
    const from = before && retryFirst ? [...before.rounds].reverse().find((r) => r.subtask?.n === retryFirst.n)?.subtask : undefined;
    if (retryFirst && before && from) {
      roundsBefore = before.rounds.length;
      lead.rounds = JSON.parse(JSON.stringify(before.rounds)) as LeadRound[];
      lead.subtasks = before.subtasks;
      if (before.ledger) lead.ledger = before.ledger;
      if (before.workerSessionId) lead.workerSessionId = before.workerSessionId;
      givenBefore = before.subtasks;
      limit();
      const w = before.workerSessionId ? await store.getSession(before.workerSessionId) : null;
      const firstId = from.attempts?.[0]?.taskId ?? from.taskId;
      const firstTask = w?.tasks.find((x) => x.id === firstId);
      // A subtask from before there were attempts: its one attempt, as its task had it.
      const attempts: SubtaskAttempt[] = from.attempts?.length
        ? from.attempts
        : [{ attempt: 1, taskId: from.taskId, status: firstTask?.status ?? 'aborted', category: 'USER_STOPPED', reason: 'stopped by the operator', commands: { started: 0, completed: 0 }, repoChanged: null }];
      const round: LeadRound = { n: lead.rounds.length + 1, at: new Date().toISOString(), status: 'delegate', notes: `Subtask ${retryFirst.n} tried again after the Stop, at the operator's word.` };
      lead.rounds.push(round);
      await saveLead();
      sink.event('subtask-retry-after-stop', { n: retryFirst.n, fresh: !!retryFirst.fresh }, `subtask ${retryFirst.n} is tried again after the Stop, at the operator's word${retryFirst.fresh ? ', by a fresh worker' : ''}`);
      const ran = await runSubtask(
        { title: from.title, readOnly: !!from.readOnly, fresh: !!retryFirst.fresh, prompt: () => firstTask?.prompt ?? '' },
        round,
        { n: retryFirst.n, fresh: !!retryFirst.fresh, ...(retryFirst.restored ? { restored: true } : {}), from: { ...from, attempts }, firstPrompt: firstTask?.prompt ?? '' },
      );
      if (ran === 'stopped') return await finish('aborted', 'stopped by the operator');
      markdown = await tell(afterStopRetryMessage(assignment, retryFirst.n, ran.report));
    } else {
      if (prior) {
        lead.subtasks = prior.subtasks;
        givenBefore = prior.subtasks;
        limit();
        await saveLead();
      }
      markdown = await tell(assignment);
    }

    const maxFormat = (): number => Math.max(0, cfg.limits.maxFormatRetries ?? 2);
    let formatRetries = 0;
    // A message carried on was restated when it began: its first reply now need not do it again.
    let understood = carryingOn;
    let planVersion = 0;
    let revisions: TaskPlan['revisions'] = [];
    /*
     * Whether a plan of this message was approved: in this attempt, or, carried on, in one before it (a plan approved on
     * a card the queue kept, or before a Stop) — what lets a subtask that changes the folder go to the worker.
     */
    let planApproved = !!approvedPlanOf(task);
    const maxRounds = (): number => Math.max(1, cfg.limits.maxIterations);

    for (;;) {
      if (signal?.aborted) return await finish('aborted', 'stopped by the operator');
      if (lead.rounds.length - roundsBefore >= maxRounds()) {
        limitHit = { setting: 'maxIterations', value: maxRounds() };
        return await finish('limit-reached', `maxIterations (${maxRounds()}) reached: the lead's replies`);
      }
      const parsed = parseLeadReply(markdown);
      if (!parsed.ok) {
        formatRetries += 1;
        if (formatRetries > maxFormat()) {
          limitHit = { setting: 'maxFormatRetries', value: maxFormat() };
          return await finish('limit-reached', `maxFormatRetries (${maxFormat()}) reached: the lead's replies did not match its format (${parsed.detail})`);
        }
        sink.event('lead-format-retry', { reason: parsed.reason, detail: parsed.detail, retry: formatRetries }, `the lead's reply did not match its format, asked again (${formatRetries} of ${maxFormat()})`, 'warn');
        markdown = await tell(leadFormatErrorMessage(parsed, formatRetries, maxFormat()));
        continue;
      }
      const r = parsed.reply;
      if (!understood && !r.understanding) {
        formatRetries += 1;
        if (formatRetries > maxFormat()) {
          limitHit = { setting: 'maxFormatRetries', value: maxFormat() };
          return await finish('limit-reached', `maxFormatRetries (${maxFormat()}) reached: the lead did not restate the assignment`);
        }
        markdown = await tell(UNDERSTANDING_FIRST);
        continue;
      }
      formatRetries = 0;
      understood = true;
      const round: LeadRound = {
        n: lead.rounds.length + 1,
        at: new Date().toISOString(),
        status: r.status,
        ...(r.understanding ? { understanding: r.understanding } : {}),
        ...(r.notes ? { notes: r.notes } : {}),
      };
      lead.rounds.push(round);
      /*
       * Plans approved by the operator, and none approved yet (bug hunt 2026-11-18): only the contract asked the lead to
       * wait, and a subtask that changes the folder went to the worker all the same. A survey that changes nothing may
       * go before the plan, as the contract says; anything else waits for the plan's approval.
       */
      const beforePlan = r.status === 'delegate' && !!r.subtask && facts.planApproval && !planApproved && !r.subtask.readOnly;
      /*
       * Its list of subtasks, as this reply sends it (2026-10-21); the subtask given now is the running one. Only one that
       * is given (second bug hunt, 2026-11-19): one held back for the plan was numbered as given, and the next one given
       * took the same number.
       */
      const giving = r.status === 'delegate' && r.subtask && lead.subtasks < limit() && !beforePlan ? { title: r.subtask.title, n: lead.subtasks + 1 } : undefined;
      const listed = nextLedger(lead.ledger, r.todo, round.at, giving);
      lead.ledger = listed.ledger;
      if (listed.change) {
        round.ledger = listed.change;
        const { revision, added, removed, total } = listed.change;
        sink.event(
          'lead-ledger',
          { round: round.n, ...listed.change },
          revision === 1
            ? `the lead's list: ${total} subtask(s)`
            : `the lead's list changed (version ${revision}): ${total} subtask(s)${added > 0 ? `, ${added} new` : ''}${removed > 0 ? `, ${removed} dropped` : ''}${added === 0 && removed === 0 ? ', in another order' : ''}`,
        );
      }
      await saveLead();
      sink.event('lead-reply', { round: round.n, status: r.status }, `the lead: ${r.status}${r.subtask ? ` — ${r.subtask.title}` : ''}`);

      switch (r.status) {
        case 'delegate': {
          if (lead.subtasks >= limit()) {
            markdown = await tell(noSubtasksLeft(limit(), lead.subtasks));
            break;
          }
          if (beforePlan) {
            sink.event('lead-plan-first', { round: round.n, title: r.subtask!.title }, `the lead gave a subtask that changes the folder before its plan was approved; told to send the plan first: ${r.subtask!.title}`, 'warn');
            markdown = await tell(PLAN_BEFORE_CHANGES);
            break;
          }
          const ran = await runSubtask(givenOf(r.subtask!), round);
          if (ran === 'stopped') return await finish('aborted', 'stopped by the operator');
          markdown = await tell(ran.report);
          break;
        }
        case 'plan': {
          planVersion += 1;
          const plan = planFrom(r.plan!, planVersion, revisions);
          await setTask((t) => {
            t.plan = plan;
          });
          await record(`THE LEAD'S PLAN (version ${planVersion})`, describePlan(plan));
          let approved: NonNullable<TaskPlan['approved']>;
          if (facts.planApproval && deps.approvePlan) {
            const answer = await deps.approvePlan({ sessionId: session.id, taskId: task.id, title: task.title, plan, actor: 'lead' });
            if (answer.decision === 'stop' || signal?.aborted) return await finish('aborted', 'the operator stopped the task at the lead\'s plan');
            if (answer.decision === 'revise') {
              revisions = [...(revisions ?? []), { version: planVersion, comment: answer.note ?? '', at: new Date().toISOString() }];
              await setTask((t) => {
                if (t.plan) t.plan.revisions = revisions;
              });
              markdown = await tell(leadPlanRevise(answer.note ?? '', planVersion, answer.by === 'kerrigan'));
              break;
            }
            approved = { by: answer.by === 'kerrigan' ? 'kerrigan' : 'operator', at: new Date().toISOString(), ...(answer.note?.trim() ? { note: answer.note.trim() } : {}) };
          } else {
            approved = { by: 'auto', at: new Date().toISOString(), why: 'plans are not put to the operator in this conversation' };
          }
          await setTask((t) => {
            if (t.plan) t.plan.approved = approved;
          });
          planApproved = true;
          markdown = await tell(leadPlanApproved(approved, Math.max(0, limit() - lead.subtasks)));
          break;
        }
        case 'ask': {
          round.question = { text: r.question!, ...(r.why ? { why: r.why } : {}), ...(r.options.length > 0 ? { options: r.options } : {}), ...(r.multiple ? { multiple: true } : {}) };
          await saveLead();
          /*
           * Settings agree with what the bot proposes (2026-10-23): the lead's recommended answer, its first, is taken
           * and said; with no answers given, it is told to go on as it proposes.
           */
          // Kerrigan directs (2026-11-12): the question goes to its card, which she answers, whatever Settings say.
          if (cfg.execution.questions === 'agree' && !deps.directed) {
            const agreed = r.options[0] ?? 'Go on as you propose.';
            round.question.answer = agreed;
            round.question.at = new Date().toISOString();
            await saveLead();
            sink.event('question-agreed', { round: round.n, question: r.question, answer: agreed },
              `the lead asked: ${r.question} — answered as it recommends (Settings agree with what the bot proposes): ${agreed}`);
            markdown = await tell(operatorAnswerMessage(agreed, Math.max(0, limit() - lead.subtasks), undefined, 'runner'));
            break;
          }
          if (!deps.askQuestion) {
            markdown = await tell(NOBODY_TO_ASK);
            break;
          }
          sink.event('lead-question', { round: round.n, question: r.question }, `the lead asks the operator: ${r.question}`, 'warn');
          const got = await deps.askQuestion({ sessionId: session.id, taskId: task.id, question: r.question!, ...(r.why ? { why: r.why } : {}), options: r.options, ...(r.multiple ? { multiple: true } : {}), actor: 'lead' });
          if (got === 'stop' || signal?.aborted) return await finish('aborted', 'the operator stopped the task at the lead\'s question');
          round.question.answer = got.answer;
          if (got.chosen) round.question.chosen = got.chosen;
          if (got.by === 'kerrigan') round.question.by = 'kerrigan';
          round.question.at = new Date().toISOString();
          await saveLead();
          sink.event('lead-question-answered', { round: round.n, ...(got.by ? { by: got.by } : {}) }, got.by === 'kerrigan' ? 'Kerrigan answered the lead' : 'the operator answered the lead');
          markdown = await tell(operatorAnswerMessage(got.answer, Math.max(0, limit() - lead.subtasks), got.chosen ? { chosen: got.chosen, ...(got.written ? { written: got.written } : {}) } : undefined, got.by === 'kerrigan'));
          break;
        }
        case 'done': {
          lead.evidence = r.evidence;
          // Delivered: the subtask it was on was accepted with it.
          lead.ledger = closeLedger(lead.ledger, 'done');
          return await finish('done', undefined, r.answer);
        }
        case 'blocked': {
          lead.ledger = closeLedger(lead.ledger, 'blocked');
          return await finish('blocked', `the lead could not take it further: ${r.needed ?? ''}`.trim(), r.summary);
        }
      }
    }
  } catch (e) {
    const message = (e as Error).message;
    if (e instanceof StoppedSend || signal?.aborted) return await finish('aborted', 'stopped by the operator; nothing more was sent');
    if (isReplyTimeout(e)) {
      limitHit = { setting: 'replyTimeoutSec', value: e.seconds };
      return await finish('limit-reached', `replyTimeoutSec (${e.seconds}) reached: ${message}`);
    }
    // Why, as the kept window says it (2026-11-13): not opened again by Settings, past the times allowed, or not found.
    if (e instanceof WindowClosed || transport.closedOutside()) return await finish('aborted', e instanceof WindowClosed ? e.message : CLOSED_NOT_REOPENED);
    // A conversation the window could not be put back on, nothing sent: stopped, and Continue tries it again (2026-11-18).
    if (e instanceof ChatLost) {
      sink.event('chat-lost', { chatId: e.chatId, found: e.found }, message, 'warn');
      return await finish('aborted', message);
    }
    sink.event('task-error', { error: message, stack: (e as Error).stack }, message, 'error');
    return await finish('failed', message);
  }
}
