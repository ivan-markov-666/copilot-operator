/**
 * The workbench's chat, like an IDE's (asked for on 2026-10-17), end to end through the API with the scripted
 * chat of test/support/fakeChat.ts.
 *
 * - the open project folder (Settings → project folder) read as it is on disk: its files and one file, nothing
 *   outside it or in .git;
 * - a message makes a conversation there with no version control of the bot's own: it runs on the branch the
 *   folder is on, with the operator's uncommitted work in it, and commits nothing;
 * - before each message the folder is photographed, after it again: its changed files are on the record;
 * - git is the operator's in the chat: switching branches is allowed, pushing is refused;
 * - the next message goes into the same Copilot conversation; one written while it works is a note;
 * - going back to before a message puts the folder exactly as it was then — branch, files, uncommitted work —
 *   takes it and the messages after it out of the conversation, keeps the folder as it was in a safety record,
 *   and tells the next message what was undone;
 * - the browser window stays open when the work on a message has ended, says so in it with an OK, and is the one
 *   the next message works in, in this conversation or a new one (2026-10-19); closed with its X between messages,
 *   the next one opens a new window; closed while a message is worked, it is opened again on its conversation and the
 *   work goes on (2026-11-13; e2e-reopen.check.ts holds the rest); Stop leaves it open; a run that is not the chat's,
 *   reading the models, and closing the program close it.
 *
 *   npm run check:e2e-chat
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { startHarness, waitFor, Tally, type Harness, type TaskView } from './support/harness.js';
import { reply } from './support/fakeChat.js';
import { chatNotice } from '../src/session/chatNotice.js';
import { ASK_AGAIN } from '../src/transport/keptWindow.js';

const t = new Tally();
const write = (file: string, text: string): string => `Set-Content -Path ${file} -Value '${text}' -Encoding utf8`;
type Sent = { threadId: string; taskId: string; noted?: boolean; needsStart: boolean };
type Thread = { id: string; name: string; turns: number };
type Full = TaskView & { notes?: Array<{ text: string; sentAt?: string }>; checkpoint?: { commit: string; branch: string }; vcs?: { files?: Array<{ path: string }>; baseCommit?: string; commit?: string } };
type ChatSession = { id: string; kind?: string; model?: string; review?: { enabled: boolean }; planMode?: string; vcs?: { enabled?: boolean }; chat?: { chatId: string }; tasks: Full[]; rewound?: Array<{ tasks: unknown[]; safety: string }> };

console.log('\n--- the chat works in the open folder, on its branch, and can go back to before any message ---');
let h: Harness | null = null;
try {
  h = await startHarness();
  const repo = h.repo;
  const file = (p: string): string | null => (existsSync(join(repo, p)) ? readFileSync(join(repo, p), 'utf8').trim() : null);
  const ws = await h.call<{ ok: boolean; isRepo: boolean; branch?: string }>('GET', '/workspace');
  t.check('the open folder is the project folder, a repository on main', [ws.ok, ws.isRepo, ws.branch], [true, true, 'main']);
  writeFileSync(join(repo, 'notes.md'), 'draft\n', 'utf8');
  const files = await h.call<{ files: string[] }>('GET', '/workspace/files');
  t.check('its files as they are on disk, one not committed yet included', files.files, ['README.md', 'notes.md']);
  t.check('one of them, as text', (await h.call<{ text: string | null }>('GET', '/workspace/file?path=notes.md')).text, 'draft\n');
  t.check('a path out of the folder is refused', (await h.raw('GET', '/workspace/file?path=../outside.txt')).status, 400);
  t.check('and so is git\'s own folder', (await h.raw('GET', '/workspace/file?path=.git/config')).status, 400);
  t.check('an empty message is refused', (await h.raw('POST', '/chat', { text: '  ' })).status, 400);

  const headBefore = h.git('rev-parse', 'HEAD');
  const first = await h.call<Sent>('POST', '/chat', { text: 'Create hi.txt holding exactly the word hi.', model: 'Think deeper' });
  t.check('a first message makes a conversation and asks nothing about where the work starts', [!!first.threadId, first.needsStart], [true, false]);
  const made = await h.call<ChatSession>('GET', `/sessions/${first.threadId}`);
  t.check('a chat conversation: no version control of its own, no review, plan mode off, the model chosen in the chat', [made.kind, made.vcs?.enabled, made.review?.enabled, made.planMode, made.model], ['chat', false, false, 'off', 'Think deeper']);

  h.chat.script(reply.steps(write('hi.txt', 'hi')), reply.done());
  const one = (await h.run(first.threadId)).tasks[0] as Full;
  t.check('it ran on main, in the folder with the operator\'s uncommitted work, and committed nothing', [one.status, h.git('rev-parse', '--abbrev-ref', 'HEAD'), h.git('rev-parse', 'HEAD'), file('hi.txt'), file('notes.md')], ['done', 'main', headBefore, 'hi', 'draft']);
  t.check('the folder before it is kept, and what it changed is on the record', [one.checkpoint?.branch, !!one.checkpoint?.commit, one.vcs?.files?.map((f) => f.path)], ['main', true, ['hi.txt']]);
  t.check('the browser window stays open when the work on the message has ended', [h.chat.opened, h.chat.closed, h.chat.windows.length], [1, 0, 1]);
  const card = h.chat.noticeUp;
  t.check('and says so in it, with the message, that it stays open, and an OK', [card?.tone, card?.title, card?.subject, card?.lines, card?.button], [
    'done',
    'The task is done',
    '“Create hi.txt holding exactly the word hi.”',
    ['Copilot finished it. What was done is in the copilot-operator chat.', 'This window stays open for your next message. You can close it at any time.'],
    'OK',
  ]);
  const signInsAfterOne = h.chat.signIns;
  const chatId = (await h.call<ChatSession>('GET', `/sessions/${first.threadId}`)).chat?.chatId;

  // A locator fixed in Settings between the two messages (2026-11-17): the window left open takes it with the next one.
  const before2 = await h.call<{ raw: Record<string, unknown> }>('GET', '/settings');
  // And the reply wait (bug hunt 2026-11-18): the window kept open went on with the one it was opened with, for days.
  await h.call('PUT', '/settings', { ...before2.raw, copilot: { ...((before2.raw.copilot as Record<string, unknown>) ?? {}), chatLocators: { send: '#my-send' }, replyTimeoutSec: 1234 } });
  const takenBefore = h.chat.settingsTaken.length;

  // The second message changes the first's file, adds one, and makes a branch: the git is the operator's here.
  const second = await h.call<Sent>('POST', '/chat', { text: 'Make hi.txt say hello, add bye.txt, and work on a new branch feature/greet.', threadId: first.threadId });
  t.check('the next message is the next task of the same conversation', [second.threadId, second.needsStart], [first.threadId, false]);
  h.chat.script(
    (m) => {
      t.check('it goes into the same Copilot conversation', m.chatId, chatId);
      t.truthy('which is told git is the operator\'s here', m.text.includes('## Working in the operator\'s folder') && m.text.includes('may switch or create a branch'), m.text.slice(-900));
      return reply.steps('git switch -c feature/greet', write('hi.txt', 'hello'), write('bye.txt', 'bye'), 'git push origin feature/greet');
    },
    (m) => {
      t.truthy('pushing is refused, switching is not', /refused/i.test(m.text), m.text.slice(0, 900));
      return reply.done('I made feature/greet, changed hi.txt to hello and added bye.txt; the push was refused.');
    },
  );
  const two = (await h.run(first.threadId)).tasks[1] as Full;
  t.check('done, on the new branch, with its changes', [two.status, h.git('rev-parse', '--abbrev-ref', 'HEAD'), file('hi.txt'), file('bye.txt')], ['done', 'feature/greet', 'hello', 'bye']);
  t.check('worked in the window the first left open: not opened again, the sign-in looked at again, the card taken away first', [h.chat.opened, h.chat.closed, h.chat.signIns - signInsAfterOne, h.chat.noticesCleared, h.chat.notices.length], [1, 0, 1, 1, 2]);
  t.check('its changed files on the record', two.vcs?.files?.map((f) => f.path).sort(), ['bye.txt', 'hi.txt']);
  t.check('the window left open took the locator fixed in Settings between the messages, and the reply wait', [h.chat.settingsTaken.length > takenBefore, h.chat.settingsTaken.at(-1)?.chatLocators, h.chat.settingsTaken.at(-1)?.replyTimeoutMs], [true, { send: '#my-send' }, 1_234_000]);

  // Back to before the second message.
  const back = await h.call<{ ok: boolean; text: string; safety: string }>('POST', `/chat/${first.threadId}/rewind`, { taskId: two.id });
  t.check('going back answers with the message, to write again', back.text, 'Make hi.txt say hello, add bye.txt, and work on a new branch feature/greet.');
  t.check('the folder is as it was before it: main, hi.txt from the first message, no bye.txt, the operator\'s draft', [h.git('rev-parse', '--abbrev-ref', 'HEAD'), h.git('rev-parse', 'HEAD'), file('hi.txt'), file('bye.txt'), file('notes.md')], ['main', headBefore, 'hi', null, 'draft']);
  const after = await h.call<ChatSession>('GET', `/sessions/${first.threadId}`);
  t.check('that message is out of the conversation, and kept on the record', [after.tasks.map((x) => x.title), after.rewound?.[0]?.tasks.length], [['Create hi.txt holding exactly the word hi.'], 1]);
  t.truthy('the folder as it was before going back is kept in a safety record', h.git('cat-file', '-t', back.safety) === 'commit' && h.git('show', `${back.safety}:bye.txt`).trim() === 'bye', back.safety);
  t.check('the branch the message made is the operator\'s, left alone', h.git('branch', '--list', 'feature/greet').replace('*', '').trim(), 'feature/greet');

  await h.call<Sent>('POST', '/chat', { text: 'Add a line to hi.txt.', threadId: first.threadId });
  h.chat.script(
    (m) => {
      t.truthy('the next message tells the chat what was undone', m.text.includes('The operator went back to before the message "Make hi.txt say hello'), m.text.slice(-900));
      return reply.steps('Get-Content hi.txt');
    },
    reply.done(),
  );
  await h.run(first.threadId);

  // A message written while it works: a note, at the next report.
  await h.call('POST', '/chat', { text: 'Then write three.txt holding exactly three.', threadId: first.threadId });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  h.chat.script(
    async () => {
      await gate;
      return reply.steps('Get-ChildItem -Name');
    },
    (m) => {
      t.truthy('a message written while it worked reaches the chat with the next report', m.text.includes('Use three, not 3.'), m.text.slice(0, 600));
      return reply.steps(write('three.txt', 'three'));
    },
    reply.done(),
  );
  t.check('the third message runs', (await h.call<{ started: boolean }>('POST', `/sessions/${first.threadId}/start`, { mode: 'unattended' })).started, true);
  await waitFor('the message to reach the chat', async () => h!.chat.sent.some((m) => m.text.includes('Then write three.txt holding exactly three.')), 20_000);
  const busy = await h.raw('POST', `/chat/${first.threadId}/rewind`, { taskId: one.id });
  t.check('going back is refused while it works', busy.status, 400);
  const noted = await h.call<Sent>('POST', '/chat', { text: 'Use three, not 3.', threadId: first.threadId });
  t.check('written while it works, a message is a note to the task in flight', noted.noted, true);
  release();
  await h.idle();

  // All the way back: the folder as it was before the first message.
  const start = await h.call<{ ok: boolean }>('POST', `/chat/${first.threadId}/rewind`, { taskId: one.id });
  t.check('back to before the first message: no hi.txt, no three.txt, the draft kept, nothing left in the conversation', [start.ok, file('hi.txt'), file('three.txt'), file('notes.md'), (await h.call<ChatSession>('GET', `/sessions/${first.threadId}`)).tasks.length], [true, null, null, 'draft', 0]);

  /*
   * "New chat" (2026-10-18): a message with no conversation named starts a new one, in a new Copilot conversation,
   * with nothing of the first in it.
   */
  const other = await h.call<Sent>('POST', '/chat', { text: 'A different question in a new conversation.', model: 'Think deeper' });
  t.truthy('a new chat is a conversation of its own', other.threadId !== first.threadId, other);
  const twoLines = "Write-Output 'line one'\nWrite-Output 'line two'";
  h.chat.script(reply.steps(write('other.txt', 'other'), twoLines), reply.done('I wrote other.txt and printed two lines.'));
  const otherRan = (await h.run(other.threadId)).tasks[0] as Full;
  const otherChat = (await h.call<ChatSession>('GET', `/sessions/${other.threadId}`)).chat?.chatId;
  t.check('it ran in a Copilot conversation of its own', [otherRan.status, !!otherChat && otherChat !== chatId], ['done', true]);
  t.check('in the same browser window, still open', [h.chat.opened, h.chat.closed, h.chat.windows.length], [1, 0, 1]);
  t.truthy('which was not told anything of the first', !h.chat.sent.filter((m) => m.chatId === otherChat).some((m) => m.text.includes('hi.txt')), h.chat.sent.filter((m) => m.chatId === otherChat).map((m) => m.text.slice(0, 120)));

  /*
   * One JSON per message (2026-10-18): everything between the bot and Copilot for that message — every message sent,
   * every reply, every command with its whole output — and nothing of the other messages.
   */
  type Entry = { kind: string; at?: string; n?: number; text?: string; attachments?: Array<{ name: string; text: string | null }>; command?: string; output?: string; exitCode?: number; outcome?: string; shell?: string; cwd?: string };
  type Exchange = { format: string; version: number; session: { id: string }; task: { id: string; message: string; status: string }; attempts: Array<{ runId: string; conversation: { chatId: string } | null; counts: Record<string, number>; entries: Entry[]; events: unknown[] }> };
  const exchange = await h.call<Exchange>('GET', `/sessions/${other.threadId}/tasks/${otherRan.id}/exchange`);
  const [attempt] = exchange.attempts;
  const kinds = (attempt?.entries ?? []).map((e) => e.kind);
  t.check('the message\'s JSON: its format, the message as written, how it ended, one attempt in its own conversation', [exchange.format, exchange.version, exchange.task.message, exchange.task.status, exchange.attempts.length, attempt?.conversation?.chatId], ['copilot-operator.task-exchange', 1, 'A different question in a new conversation.', 'done', 1, otherChat]);
  const sentToCopilot = h.chat.sent.filter((m) => m.chatId === otherChat || (!m.chatId && m.text.includes('A different question')));
  t.check('every message the bot sent, word for word, in order', (attempt?.entries ?? []).filter((e) => e.kind === 'sent').map((e) => e.text), sentToCopilot.map((m) => m.text));
  t.truthy('the task\'s own message is among them', (attempt?.entries ?? []).some((e) => e.kind === 'sent' && (e.text ?? '').includes('A different question in a new conversation.')), kinds);
  t.check('every reply, the steps and the "done" as Copilot wrote them', (attempt?.entries ?? []).filter((e) => e.kind === 'reply').length, (attempt?.counts.replies ?? -1));
  t.truthy('a reply holds what Copilot wrote', (attempt?.entries ?? []).some((e) => e.kind === 'reply' && (e.text ?? '').includes('I wrote other.txt and printed two lines.')), (attempt?.entries ?? []).filter((e) => e.kind === 'reply').map((e) => (e.text ?? '').slice(0, 200)));
  const commands = (attempt?.entries ?? []).filter((e) => e.kind === 'command');
  t.check('every command that ran, with its exit code', commands.map((c) => [c.command, c.exitCode, c.outcome]), [[write('other.txt', 'other'), 0, 'completed'], [twoLines, 0, 'completed']]);
  t.check('a command of two lines whole, and its output only what it printed', [commands[1]?.output?.split(/\r?\n/).map((l) => l.trim())], [['line one', 'line two']]);
  t.truthy('with the shell and the folder it ran in', commands.every((c) => c.shell === 'pwsh' && !!c.cwd && c.cwd.toLowerCase() === (repo ?? '').toLowerCase()), commands.map((c) => [c.shell, c.cwd]));
  t.truthy('the results file sent with the report, with what it said', (attempt?.entries ?? []).some((e) => e.kind === 'sent' && (e.attachments ?? []).some((a) => /iteration-1\.txt$/.test(a.name) && (a.text ?? '').includes('line two'))), (attempt?.entries ?? []).filter((e) => e.kind === 'sent').map((e) => e.attachments));
  t.truthy('in time order, and the run\'s own record beside it', (attempt?.entries ?? []).every((e, i, all) => i === 0 || (all[i - 1]!.at ?? '') <= (e.at ?? '')) && (attempt?.events.length ?? 0) > 0, kinds);
  t.truthy('nothing of the other conversation\'s messages in it', !JSON.stringify(exchange).includes('hi.txt'), 'hi.txt found in the other message\'s JSON');
  t.check('a task that is not there: refused', (await h.raw('GET', `/sessions/${other.threadId}/tasks/nope/exchange`)).status, 400);

  // In the language the workbench was in when the message was written.
  await h.call<Sent>('POST', '/chat', { text: 'Покажи файловете.', threadId: other.threadId, lang: 'bg' });
  h.chat.script(reply.steps('Get-ChildItem -Name'), reply.done());
  await h.run(other.threadId);
  const bg = h.chat.noticeUp;
  t.check('the card in Bulgarian, for a message written with the workbench in Bulgarian', [bg?.title, bg?.subject, bg?.lines.at(-1), bg?.button], ['Заданието е изпълнено', '„Покажи файловете.“', 'Прозорецът остава отворен за следващото ви съобщение. Можете да го затворите по всяко време.', 'ОК']);

  // Closed with its X between two messages: the next one opens a new window.
  t.check('the operator closes the window with its X', [h.chat.closeByHand(), h.chat.windows.length], [true, 0]);
  await h.call<Sent>('POST', '/chat', { text: 'List the files again.', threadId: other.threadId });
  h.chat.script(reply.steps('Get-ChildItem -Name'), reply.done());
  const openedBefore = h.chat.opened;
  const relisted = (await h.run(other.threadId)).tasks.at(-1) as Full;
  t.check('the next message opens a new window, works in it, and leaves it open', [relisted.status, h.chat.opened - openedBefore, h.chat.windows.length, h.chat.noticeUp?.tone], ['done', 1, 1, 'done']);

  /*
   * Closed with its X while a message is worked (2026-11-13, was a stop since 2026-10-19): opened again at once on its
   * conversation, and the work goes on there — the answer being written asked for again. See e2e-reopen.check.ts.
   */
  await h.call<Sent>('POST', '/chat', { text: 'Write four.txt holding exactly four.', threadId: other.threadId });
  h.chat.script(
    (m) => {
      m.world.closeByHand();
      return reply.steps(write('four.txt', 'four'));
    },
    (m) => {
      t.check('the answer that reached no window is asked for again, in the same conversation', [m.text, m.chatId], [ASK_AGAIN, otherChat]);
      return reply.steps(write('four.txt', 'four'));
    },
    reply.done(),
  );
  const cut = (await h.run(other.threadId)).tasks.at(-1) as Full;
  t.check('closed while it works: opened again on its conversation, and the message done there', [cut.status, file('four.txt'), h.chat.windows.length, h.chat.opened - openedBefore], ['done', 'four', 1, 2]);
  const cutEvents = await h.call<Array<{ type: string; message: string }>>('GET', `/sessions/${other.threadId}/events`).catch(() => [] as Array<{ type: string; message: string }>);
  t.truthy('not said as an error', !cutEvents.some((e) => e.type === 'session-error' || e.type === 'task-error'), cutEvents.filter((e) => /error/.test(e.type)).map((e) => e.message));

  const threads = await h.call<Thread[]>('GET', '/chat/threads');
  t.check('the conversations, newest first', threads.map((x) => x.name), ['chat: A different question in a new conversation.', 'chat: Create hi.txt holding exactly the word hi.']);
  t.check('a message to a conversation that is not there is refused', (await h.raw('POST', '/chat', { text: 'hello', threadId: 'nope' })).status >= 400, true);

  // Renamed (operator, 2026-10-26): what the list calls it; the conversation in Copilot keeps its own name.
  type Named = { name: string; chat?: { name?: string; chatId?: string } };
  const named = await h.call<Named>('GET', `/sessions/${other.threadId}`);
  const renamed = await h.call<Named>('PUT', `/sessions/${other.threadId}`, { name: '  Questions about four  ' });
  t.check('renamed: the list calls it so, and Copilot\'s conversation keeps its own name', [renamed.name, (await h.call<Thread[]>('GET', '/chat/threads')).find((x) => x.id === other.threadId)?.name, renamed.chat?.name], ['Questions about four', 'Questions about four', named.chat?.name]);
  t.check('a name too long is refused, and an empty one changes nothing', [(await h.raw('PUT', `/sessions/${other.threadId}`, { name: 'n'.repeat(121) })).status, (await h.call<Named>('PUT', `/sessions/${other.threadId}`, { name: '   ' })).name], [400, 'Questions about four']);
  let renamedChat = '';
  await h.call<Sent>('POST', '/chat', { text: 'Write five.txt holding exactly five.', threadId: other.threadId });
  h.chat.script((m) => {
    renamedChat = m.chatId;
    return reply.steps(write('five.txt', 'five'));
  }, reply.done());
  const afterRename = (await h.run(other.threadId)).tasks.at(-1) as Full;
  t.check('and the next message goes on in the same conversation of Copilot', [afterRename.status, renamedChat, file('five.txt')], ['done', named.chat?.chatId, 'five']);

  t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  t.check('every scripted reply was used', h.chat.pending, 0);
} catch (e) {
  t.truthy('ran without throwing', false, (e as Error).stack ?? String(e));
} finally {
  await h?.stop();
}

console.log('\n--- the window the chat leaves open: Stop leaves it, anything else that needs the browser closes it first ---');
h = null;
try {
  h = await startHarness();
  const looked = 'Get-ChildItem -Name';
  const sent = await h.call<Sent>('POST', '/chat', { text: 'Look at the files.', model: 'Think deeper' });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  h.chat.script(async () => {
    await gate;
    return reply.steps(looked);
  });
  t.check('a message runs', (await h.call<{ started: boolean }>('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' })).started, true);
  await waitFor('the message to reach the chat', async () => h!.chat.sent.some((m) => m.text.includes('Look at the files.')), 20_000);
  t.check('Stop is pressed while it works', (await h.call<{ stopping: boolean }>('POST', `/sessions/${sent.threadId}/stop`)).stopping, true);
  release();
  await h.idle();
  const stopped = (await h.session(sent.threadId)).tasks[0];
  t.check('stopped, and the window is left open, saying it was stopped', [stopped?.status, h.chat.windows.length, h.chat.noticeUp?.tone, h.chat.noticeUp?.title], ['aborted', 1, 'stopped', 'The task was stopped']);
  // Its photograph after it is not a commit: it was said as one, "committed … on undefined", for every message not done.
  t.truthy('its reason claims no commit the chat never makes', !/committed/.test(stopped?.reason ?? ''), stopped?.reason);

  // Reading the models needs the browser: the chat's window is closed first, then the models' own.
  const [opened, closed] = [h.chat.opened, h.chat.closed];
  await h.call('POST', '/models/refresh');
  t.check('reading the models closes the window the chat left open, and its own after it', [h.chat.opened - opened, h.chat.closed - closed, h.chat.windows.length], [1, 2, 0]);

  // A session's run that is not the chat's: the chat's window is closed before its own opens, and its own closed at its end.
  await h.call<Sent>('POST', '/chat', { text: 'Look at the files again.', threadId: sent.threadId });
  h.chat.script(reply.steps(looked), reply.done());
  await h.run(sent.threadId);
  t.check('the next message opens a window and leaves it open', h.chat.windows.length, 1);
  const [plain] = await h.importPlan({
    version: 1,
    sessions: [{ name: 'plain-session', onFailure: 'stop', vcs: { enabled: false }, review: { enabled: false }, tasks: [{ title: 'look', prompt: 'List the files in the repository root.' }] }],
  });
  h.chat.script(reply.steps(looked), reply.done());
  const [opened2, closed2] = [h.chat.opened, h.chat.closed];
  const ran = await h.run(plain!.id);
  t.check('a run that is not the chat\'s: the chat\'s window closed first, its own opened and closed at its end', [ran.tasks[0]?.status, h.chat.opened - opened2, h.chat.closed - closed2, h.chat.windows.length], ['done', 1, 2, 0]);
  t.check('and it said nothing in a window of its own', h.chat.notices.length, 2);

  await h.call<Sent>('POST', '/chat', { text: 'One more look.', threadId: sent.threadId });
  h.chat.script(reply.steps(looked), reply.done());
  await h.run(sent.threadId);
  t.check('a window kept open again', h.chat.windows.length, 1);

  // Closed with its X while the sign-in is looked at: in the window kept open, and in one being opened.
  type Failure = { message: string; sessions: Array<{ id: string }> };
  const failuresBefore = (await h.call<Failure[]>('GET', '/start/failures')).length;
  await h.call<Sent>('POST', '/chat', { text: 'Look once more.', threadId: sent.threadId });
  h.chat.closeOnSignIn = 1;
  let thread = await h.run(sent.threadId);
  t.check('closed while the kept window\'s sign-in is looked at: stopped, the message still queued, no window left', [thread.tasks.at(-1)?.status, h.chat.windows.length, h.chat.sent.some((m) => m.text.includes('Look once more.'))], ['queued', 0, false]);
  h.chat.closeOnSignIn = 1;
  const opened3 = h.chat.opened;
  thread = await h.run(sent.threadId);
  t.check('closed while a new window waits for the sign-in: stopped the same way, the window let go of', [thread.tasks.at(-1)?.status, h.chat.windows.length, h.chat.opened - opened3], ['queued', 0, 1]);
  const stops = (await h.call<Array<{ type: string; message: string }>>('GET', `/sessions/${sent.threadId}/events`)).filter((e) => e.type === 'session-stopped' || e.type === 'session-error').slice(-2);
  t.check('both said as stops, neither as an error', stops.map((e) => [e.type, e.message]), [
    ['session-stopped', 'the browser window was closed before the first task was sent; the tasks stay queued'],
    ['session-stopped', 'the browser window was closed before the first task was sent; the tasks stay queued'],
  ]);
  t.check('and neither recorded as a start that failed', (await h.call<Failure[]>('GET', '/start/failures')).length, failuresBefore);
  /*
   * Live test 2026-11-23: a message stopped before it was sent stayed queued; the next message written ran it first,
   * and the new one waited behind it. Now the message written after it is the one that runs, and the one never sent
   * is ended as stopped, saying why.
   */
  const unsentId = thread.tasks.at(-1)!.id;
  const next = await h.call<Sent>('POST', '/chat', { text: 'Something else instead.', threadId: sent.threadId });
  h.chat.script(reply.steps(looked), reply.done());
  thread = await h.run(sent.threadId);
  const unsent = thread.tasks.find((x) => x.id === unsentId);
  t.check('a message written after one never sent: it runs, and the one before is ended unsent', [thread.tasks.find((x) => x.id === next.taskId)?.status, unsent?.status, unsent?.reason, h.chat.windows.length], ['done', 'aborted', 'Never sent: the next message was written instead.', 1]);
  t.check('and the one never sent was never sent', [h.chat.sent.some((m) => m.text.includes('Look once more.')), h.chat.sent.some((m) => m.text.includes('Something else instead.'))], [false, true]);
  await h.stop();
  t.check('closed with the program, so every window opened was closed', [h.chat.windows.length, h.chat.opened, h.chat.closed], [0, h.chat.opened, h.chat.opened]);
  t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  t.check('every scripted reply was used', h.chat.pending, 0);
  h = null;
} catch (e) {
  t.truthy('the window scenarios ran without throwing', false, (e as Error).stack ?? String(e));
} finally {
  await h?.stop();
}

console.log('\n--- Kerrigan, the editor saving a file, and plan mode in the chat (2026-10-20) ---');
h = null;
try {
  h = await startHarness({ settings: { limits: { maxIterations: 33, maxRunMinutes: 44 }, execution: { mode: 'unattended', isolation: 'none-accepted' } } });
  // Kerrigan: the persona, in the language asked for, with this machine's limits.
  type Kerrigan = { lang: string; fileName: string; text: string; filled: boolean };
  const k = await h.call<Kerrigan>('GET', '/kerrigan?lang=en');
  t.check('Kerrigan in English: her name, the file to save her as', [k.lang, k.fileName, k.text.split('\n')[0], k.filled], ['en', 'kerrigan-copilot-operator.en.md', '# Kerrigan — a helper for copilot-operator', true]);
  t.truthy('with the limits Settings give', k.text.includes('at most 33 messages to Copilot and 44 minutes per task'), k.text.slice(0, 1500));
  t.truthy('and the chat\'s screen, named as it is', k.text.includes('"New chat"') && k.text.includes('"Plan mode"') && k.text.includes('## The chat\'s screen'), '');
  /*
   * What is new since 2026-10-20 is in her, and what went is not: Pause, Review, the editor, Settings with its
   * projects; no Sessions, no task register, no plan from JSON, no presets, no "prepare the folder".
   */
  t.truthy('she knows Pause, Review, the editor and Settings', ['"Pause"', '"Continue"', '"Review"', 'saved with Ctrl+S', '## Settings, and what is on them', '"Level 2 template (for Kerrigan)"'].every((x) => k.text.includes(x)), k.text.slice(0, 600));
  t.check('and says nothing of what went', ['Sessions page', 'task register', 'Import a plan', 'presets', 'remote main', 'Level 1 prompt'].filter((x) => k.text.includes(x)), []);
  const kb = await h.call<Kerrigan>('GET', '/kerrigan?lang=bg');
  t.check('in Bulgarian: in Bulgarian', [kb.lang, kb.fileName, kb.text.split('\n')[0]], ['bg', 'kerrigan-copilot-operator.bg.md', '# Кериган — помощник за copilot-operator']);
  // Another language of the interface: her prose in English, the controls' names left for the page, in its language.
  const kd = await h.call<Kerrigan>('GET', '/kerrigan?lang=de');
  t.check('in German: her own file, the names left to the page', [kd.lang, kd.fileName, kd.filled, kd.text.split('\n')[0]], ['de', 'kerrigan-copilot-operator.de.md', false, '# Kerrigan — a helper for copilot-operator']);
  t.truthy('as ⟦key⟧, each a key of the dictionary', kd.text.includes('**"⟦chat.newChat⟧"**') && !/⟦[^⟧]*[^\w.-⟧][^⟧]*⟧/.test(kd.text), kd.text.slice(0, 400));
  t.check('a code that is not a language: English', (await h.call<Kerrigan>('GET', '/kerrigan?lang=x!y')).lang, 'en');

  // A skill chosen beside her button (operator, 2026-10-26): it goes with her text, its instructions whole.
  t.check('with no skill chosen, none is said to be', k.text.includes('## The skill chosen'), false);
  const instructions = 'Tests live in tests/e2e, one file per page.\n```ts\ntest(\'it opens\', () => {});\n```';
  await h.call('PUT', '/skills', { skills: [{ name: 'new-test', description: 'Adding an automated test', text: instructions, projectDir: '' }] });
  const ks = await h.call<Kerrigan>('GET', '/kerrigan?lang=en&skill=new-test');
  const chosenPart = ks.text.slice(ks.text.indexOf('## The skill chosen'), ks.text.indexOf('## How you help'));
  t.check('with one: its own file, and its part after the skills', [ks.fileName, ks.text.indexOf('## The skills') < ks.text.indexOf('## The skill chosen: `/new-test`')], ['kerrigan-copilot-operator.new-test.en.md', true]);
  t.truthy('its name, what it is for, where to choose it, and its instructions whole, fenced past their own fence', chosenPart.includes('`/new-test` (every project) — Adding an automated test') && chosenPart.includes('**"Skill"**') && chosenPart.includes(`\`\`\`\`text\n${instructions}\n\`\`\`\``), chosenPart);
  const ksb = await h.call<Kerrigan>('GET', '/kerrigan?lang=bg&skill=/New-Test');
  t.truthy('in Bulgarian too, the name as typed after "/" or in capitals', ksb.fileName === 'kerrigan-copilot-operator.new-test.bg.md' && ksb.text.includes('## Избраният skill: `/new-test`') && ksb.text.includes(instructions), ksb.fileName);
  t.check('a skill Settings do not have: refused', (await h.raw('GET', '/kerrigan?lang=en&skill=nope')).status, 400);
  await h.call('PUT', '/skills', { skills: [] });

  /*
   * The projects (2026-10-20): each with its branch now and the level 2 the operator wrote for it, saved in Settings
   * and carried by Kerrigan; the level 2 of another project kept when the list is saved without it.
   */
  const projectRepo = h.repo;
  const git = (...args: string[]): string => execFileSync('git', ['-C', projectRepo, ...args], { encoding: 'utf8' }).trim();
  git('checkout', '-q', '-b', 'feature/kerrigan');
  const other = join(h.base, 'tests-repo');
  mkdirSync(other, { recursive: true });
  type Project = { name: string; rootDir: string; branch?: string; level2: string; others: Array<{ name: string; rootDir: string; branch?: string; level2: string }> };
  await h.call('PUT', '/project', { level2: 'The fixture. Tests: none. Never touch README.md.', others: [{ name: 'the tests', rootDir: other, level2: 'Where the tests live.' }] });
  const proj = await h.call<Project>('GET', '/project');
  t.check('the project: its branch now and its level 2', [proj.branch, proj.level2], ['feature/kerrigan', 'The fixture. Tests: none. Never touch README.md.']);
  t.check('the other project: its level 2, and no branch outside a repository', [proj.others[0]?.level2, proj.others[0]?.branch], ['Where the tests live.', undefined]);
  await h.call('PUT', '/project', { others: [{ name: 'the tests, renamed', rootDir: other }] });
  t.check('saved without it, the other project keeps its level 2', (await h.call<Project>('GET', '/project')).others[0]?.level2, 'Where the tests live.');
  // No limit to it (operator, 2026-11-03): two million characters, in Cyrillic four megabytes, are kept whole.
  const long = 'Ниво 2. '.repeat(250_000);
  const keptLong = await h.raw('PUT', '/project', { level2: long });
  t.check('a level 2 of megabytes is kept whole', [keptLong.status, (await h.call<Project>('GET', '/project')).level2.length], [200, long.length]);
  await h.call('PUT', '/project', { level2: 'The fixture. Tests: none. Never touch README.md.' });
  const kp = await h.call<Kerrigan>('GET', '/kerrigan?lang=en');
  const part = kp.text.slice(kp.text.indexOf('## The projects'), kp.text.indexOf('## How you help'));
  t.truthy('Kerrigan carries every project: name, folder, branch, level 2', part.includes('(the chat\'s folder)') && part.includes('`feature/kerrigan`') && part.includes('Never touch README.md') && part.includes('### the tests, renamed') && part.includes('Where the tests live.'), part);

  // What went with the pages (2026-10-20): editing the base prompt, the presets, preparing a folder from the remote main.
  const gone = await Promise.all([
    h.raw('PUT', '/level1', { content: 'x'.repeat(200) }),
    h.raw('DELETE', '/level1'),
    h.raw('GET', '/presets'),
    h.raw('POST', '/repo/prepare/preview', { dir: h.repo }),
    h.raw('POST', '/repo/prepare', { dir: h.repo, fingerprint: 'x' }),
    h.raw('GET', `/repo/sync?dir=${encodeURIComponent(h.repo)}`),
  ]);
  t.check('their routes are gone', gone.map((r) => r.status), [404, 404, 404, 404, 404, 404]);
  const l1 = await h.call<{ content: string; customised?: boolean }>('GET', '/level1');
  t.truthy('the base prompt is read as it ships, nothing to say it was changed', l1.content.length > 200 && l1.customised === undefined, Object.keys(l1));

  // The editor saving a file of the open folder.
  type Opened = { text: string | null; version?: string };
  writeFileSync(join(h.repo, 'crlf.txt'), '\ufeffone\r\ntwo\r\n', 'utf8');
  const opened = await h.call<Opened>('GET', '/workspace/file?path=crlf.txt');
  t.check('read: the text without its mark, and a version', [opened.text, typeof opened.version === 'string' && opened.version.length > 8], ['one\r\ntwo\r\n', true]);
  const saved = await h.call<{ version: string; size: number }>('PUT', '/workspace/file', { path: 'crlf.txt', text: 'one\ntwo\nthree\n', base: opened.version });
  t.check('saved over the version it was opened at: the file keeps its CRLF and its byte-order mark', readFileSync(join(h.repo, 'crlf.txt'), 'utf8'), '\ufeffone\r\ntwo\r\nthree\r\n');
  const stale = await h.raw('PUT', '/workspace/file', { path: 'crlf.txt', text: 'mine\n', base: opened.version });
  t.check('saved over a version that is no longer on disk: refused with 409, nothing written', [stale.status, readFileSync(join(h.repo, 'crlf.txt'), 'utf8')], [409, '\ufeffone\r\ntwo\r\nthree\r\n']);
  await h.call('PUT', '/workspace/file', { path: 'crlf.txt', text: 'mine\n' });
  t.check('saved with no version: over whatever is there', readFileSync(join(h.repo, 'crlf.txt'), 'utf8'), '\ufeffmine\r\n');
  /*
   * Saved while another program has the file open for a moment, without letting it be replaced \u2014 an editor, a virus
   * scanner (bug hunt 2026-11-18): it was renamed once, refused, and its `.cop-save-\u2026` file left in the project. Now
   * the move is tried again as the bot's own records' writes are, and nothing is left behind.
   */
  if (process.platform === 'win32') {
    const held = join(h.repo, 'held.txt');
    writeFileSync(held, 'before\n', 'utf8');
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f = [IO.File]::Open('${held.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 400; $f.Close()`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((done) => holder.stdout!.on('data', (d: Buffer) => d.toString().includes('held') && done()));
    const savedHeld = await h.raw('PUT', '/workspace/file', { path: 'held.txt', text: 'after\n' });
    await new Promise<void>((done) => (holder.exitCode !== null ? done() : holder.on('exit', () => done())));
    t.check('saved while another program held the file a moment: saved, and no file of its own left beside it',
      [savedHeld.status, readFileSync(held, 'utf8'), readdirSync(h.repo).filter((f) => f.includes('.cop-save-'))], [200, 'after\n', []]);
  }
  t.truthy('and the version it answered with is the new one', saved.version !== opened.version, saved);
  writeFileSync(join(h.repo, 'lf.txt'), 'a\nb\n', 'utf8');
  await h.call('PUT', '/workspace/file', { path: 'lf.txt', text: 'a\r\nb\r\nc\r\n' });
  t.check('an LF file stays LF, whatever the text sent', readFileSync(join(h.repo, 'lf.txt'), 'utf8'), 'a\nb\nc\n');
  const outside = await h.raw('PUT', '/workspace/file', { path: '../outside.txt', text: 'x' });
  const inGit = await h.raw('PUT', '/workspace/file', { path: '.git/config', text: 'x' });
  const missing = await h.raw('PUT', '/workspace/file', { path: 'not-there.txt', text: 'x' });
  writeFileSync(join(h.repo, 'bin.dat'), Buffer.from([1, 0, 2, 0]));
  const binary = await h.raw('PUT', '/workspace/file', { path: 'bin.dat', text: 'x' });
  // A file not there is 404 (second bug hunt, 2026-11-19): the editor tells it from a refusal, to offer saving it again.
  t.check('refused: a path out of the folder, git\'s own folder, a file not there (404), a binary file', [outside.status, inGit.status, missing.status, binary.status], [400, 400, 404, 400]);
  t.check('and the file not there is not made by a plain save', existsSync(join(h.repo, 'not-there.txt')), false);
  t.check('and nothing was made out of the folder', existsSync(join(h.repo, '..', 'outside.txt')), false);

  // Plan mode, chosen for a new conversation: the plan asked of the operator though commands run without asking.
  const repo = h.repo;
  const file = (p: string): string | null => (existsSync(join(repo, p)) ? readFileSync(join(repo, p), 'utf8').trim() : null);
  const planned = await h.call<Sent>('POST', '/chat', { text: 'Create plan.txt holding exactly plan.', model: 'Think deeper', planMode: true });
  t.check('a conversation started in plan mode', (await h.call<ChatSession & { planMode?: string }>('GET', `/sessions/${planned.threadId}`)).planMode, 'approve');
  h.chat.script(
    reply.plan({ files: ['plan.txt'] }),
    (m) => {
      t.truthy('the approval reaches the chat', m.text.startsWith('The operator approved your plan.'), m.text.slice(0, 200));
      return reply.steps(write('plan.txt', 'plan'));
    },
    reply.done(),
  );
  t.check('it starts without asking about commands', (await h.call<{ started: boolean }>('POST', `/sessions/${planned.threadId}/start`, { mode: 'unattended' })).started, true);
  type PlanAsk = { id: string; plan?: { title: string } };
  const ask = await waitFor('the plan to be asked about', async () => (await h!.call<PlanAsk[]>('GET', `/approvals?session=${planned.threadId}`)).find((a) => a.plan), 20_000);
  t.check('the plan waits for the operator, though the commands run without asking', ask.plan?.title, 'Create plan.txt holding exactly plan.');
  t.check('and nothing was changed yet', file('plan.txt'), null);
  await h.call('POST', `/approvals/${ask.id}/plan`, { action: 'approve' });
  await h.idle();
  const after = (await h.call<ChatSession>('GET', `/sessions/${planned.threadId}`)).tasks[0] as Full & { plan?: { approved?: { by: string } } };
  t.check('approved, the work is done, the plan on its record approved by the operator', [after.status, file('plan.txt'), after.plan?.approved?.by], ['done', 'plan', 'operator']);
  t.check('a conversation without plan mode is off', (await h.call<ChatSession & { planMode?: string }>('GET', `/sessions/${(await h.call<Sent>('POST', '/chat', { text: 'Another.', model: 'Think deeper' })).threadId}`)).planMode, 'off');
  t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
} catch (e) {
  t.truthy('the Kerrigan, editor and plan-mode scenarios ran without throwing', false, (e as Error).stack ?? String(e));
} finally {
  await h?.stop();
}

/*
 * "Pause" and "Continue" (operator, 2026-10-20): the work on a message holds at its next message to Copilot or its next
 * command, and goes on when the operator continues; the time held does not count against maxRunMinutes; Stop while
 * held sends nothing more and runs nothing more.
 */
console.log('\n--- Pause holds the work at its next message or command, Continue goes on, Stop while paused sends nothing ---');
{
  let hp: Harness | undefined;
  const realNow = Date.now;
  try {
    // A limit of one minute, and a clock moved two minutes on while the task is held: only the pause took them.
    hp = await startHarness({ settings: { limits: { maxRunMinutes: 1 } } });
    const h = hp;
    type Ev = { type: string; message: string };
    type View = { paused?: boolean; running: boolean; tasks: Array<{ status: string; reason?: string }> };
    const view = async (id: string): Promise<View> => await h.call<View>('GET', `/sessions/${id}`);
    const exists = (p: string): boolean => existsSync(join(h.repo, p));
    const quiet = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

    t.check('nothing running: there is nothing to pause', (await h.raw('POST', '/sessions/nothing-here/pause', {})).status, 400);

    // Held before a message: paused while a command runs, the report of it waits.
    const one = await h.call<Sent>('POST', '/chat', { text: 'Create slow.txt holding slow, slowly.', model: 'Think deeper' });
    h.chat.script(reply.steps(`Start-Sleep -Seconds 2; ${write('slow.txt', 'slow')}`), reply.done());
    await h.call('POST', `/sessions/${one.threadId}/start`, { mode: 'unattended' });
    await waitFor('the command to be running', async () => (await h.call<Ev[]>('GET', `/sessions/${one.threadId}/events`)).some((e) => e.type === 'step-started'), 20_000);
    t.check('"Pause" while a command runs', await h.call<{ paused: boolean }>('POST', `/sessions/${one.threadId}/pause`, {}), { paused: true });
    t.check('the conversation says it is paused', (await view(one.threadId)).paused, true);
    /*
     * The clock stops at the press (operator, 2026-10-21: "when paused, the time must stop being measured"), not at the
     * point the work holds at once the command has ended: two minutes pass here, before that point, and are not counted.
     */
    Date.now = () => realNow() + 2 * 60_000;
    const pauses = ((await view(one.threadId)) as View & { pauses?: Array<{ from: string; to?: string }> }).pauses;
    t.truthy('the pause, from the press and still open, is given with the conversation for the page', pauses?.length === 1 && !pauses[0]!.to && Date.parse(pauses[0]!.from) <= realNow(), pauses);
    await waitFor('the command to end', async () => exists('slow.txt'), 20_000);
    const sentBefore = h.chat.exchanged.length;
    await quiet(1500);
    t.check('the command running was let finish, and its report is not sent while paused', [exists('slow.txt'), h.chat.exchanged.length, h.chat.pending], [true, sentBefore, 1]);
    t.check('the task is still the same task, running', (await view(one.threadId)).tasks[0]?.status, 'running');
    t.check('"Continue"', await h.call<{ paused: boolean }>('POST', `/sessions/${one.threadId}/resume`, {}), { paused: false });
    await h.idle();
    const done = await view(one.threadId);
    t.check('it went on, and two minutes paused did not use up its one-minute limit', [done.tasks[0]?.status, done.paused, h.chat.pending], ['done', false, 0]);
    const kept = (done.tasks[0] as { pausedMs?: number } | undefined)?.pausedMs ?? 0;
    t.truthy('how long it was paused is on the task: the two minutes, from the press', kept >= 2 * 60_000 && kept < 3 * 60_000, kept);
    const said = (await h.call<Ev[]>('GET', `/sessions/${one.threadId}/events`)).map((e) => e.type);
    t.truthy('paused and continued are on its record', ['pause-asked', 'task-paused', 'resume-asked', 'task-resumed'].every((x) => said.includes(x)), said);
    Date.now = realNow;

    // Held before a command, then stopped: the command is not run and nothing more is sent.
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const two = await h.call<Sent>('POST', '/chat', { text: 'Create held.txt holding held.', model: 'Think deeper' });
    h.chat.script(async () => {
      await answered;
      return reply.steps(write('held.txt', 'held'));
    });
    await h.call('POST', `/sessions/${two.threadId}/start`, { mode: 'unattended' });
    await waitFor('Copilot to be answering', async () => h.chat.pending === 0, 20_000);
    await h.call('POST', `/sessions/${two.threadId}/pause`, {});
    answer();
    await waitFor('the reply to be held before its command', async () => (await h.call<Ev[]>('GET', `/sessions/${two.threadId}/events`)).some((e) => e.type === 'task-paused'), 20_000);
    await quiet(1000);
    t.check('the reply came while paused: its command is not run', exists('held.txt'), false);
    const sentHeld = h.chat.exchanged.length;
    await h.call('POST', `/sessions/${two.threadId}/stop`, {});
    await h.idle();
    const stopped = await view(two.threadId);
    t.check('Stop while paused: the task stopped, its command never ran, nothing more was sent', [stopped.tasks[0]?.status, exists('held.txt'), h.chat.exchanged.length], ['aborted', false, sentHeld]);

    /*
     * Held before the report of a command it ran, then stopped (2026-11-09): the report is not sent, then or on a retry.
     * The report's retries took the stop for an upload that failed, and the next attempt, no longer held, sent it.
     */
    const three = await h.call<Sent>('POST', '/chat', { text: 'Create report.txt holding report, slowly.', model: 'Think deeper' });
    h.chat.script(reply.steps(`Start-Sleep -Seconds 2; ${write('report.txt', 'report')}`), reply.done());
    await h.call('POST', `/sessions/${three.threadId}/start`, { mode: 'unattended' });
    await waitFor('the command to be running', async () => (await h.call<Ev[]>('GET', `/sessions/${three.threadId}/events`)).some((e) => e.type === 'step-started'), 20_000);
    await h.call('POST', `/sessions/${three.threadId}/pause`, {});
    await waitFor('the report to be held', async () => (await h.call<Ev[]>('GET', `/sessions/${three.threadId}/events`)).some((e) => e.type === 'task-paused'), 20_000);
    const sentReport = h.chat.exchanged.length;
    await h.call('POST', `/sessions/${three.threadId}/stop`, {});
    await h.idle();
    const third = await view(three.threadId);
    t.check('Stop while the report was held: the task stopped, its command had run, and the report was not sent', [third.tasks[0]?.status, exists('report.txt'), h.chat.exchanged.length], ['aborted', true, sentReport]);
    t.check('its answer was never asked for', h.chat.discard(), 1);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy('the Pause scenarios ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    Date.now = realNow;
    await hp?.stop();
  }
}

/*
 * What waits for the operator is not counted (operator, 2026-10-29: "the time for which the browser session may be used
 * went on while the user had not answered the chat's questions; while the bot waits for the user to type something or
 * answer, it must not count against the time the chat may be used"): a command waiting on its card, two minutes of it,
 * does not use up a one-minute limit, and the page is given the wait to leave out of the minutes it shows.
 */
console.log('\n--- what waits for the operator does not count against maxRunMinutes ---');
{
  let hw: Harness | undefined;
  const realNow = Date.now;
  try {
    hw = await startHarness({ settings: { limits: { maxRunMinutes: 1 } } });
    const h = hw;
    type Ask = { id: string; description: string };
    type View = { pauses?: Array<{ from: string; to?: string }>; tasks: Array<{ status: string; reason?: string; pausedMs?: number }> };
    const sent = await h.call<Sent>('POST', '/chat', { text: 'Create waited.txt holding waited.', model: 'Think deeper' });
    h.chat.script(reply.steps(write('waited.txt', 'waited')), reply.done());
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'confirm' });
    const card = await waitFor('the command to wait on its card', async () => (await h.call<Ask[]>('GET', `/approvals?session=${sent.threadId}`)).find((a) => a.description.includes('waited.txt')) ?? null, 20_000);
    Date.now = () => realNow() + 2 * 60_000;
    const waiting = (await h.call<View>('GET', `/sessions/${sent.threadId}`)).pauses;
    t.truthy('the wait, still open, is given with the conversation for the page', waiting?.length === 1 && !waiting[0]!.to, waiting);
    await h.call('POST', `/approvals/${card.id}`, { action: 'run' });
    await h.idle();
    const done = (await h.call<View>('GET', `/sessions/${sent.threadId}`)).tasks[0];
    t.check('two minutes on the card did not use up its one-minute limit', [done?.status, done?.reason ?? ''], ['done', done?.reason ?? '']);
    t.truthy('the time it waited is on the task: the two minutes', (done?.pausedMs ?? 0) >= 2 * 60_000 && (done?.pausedMs ?? 0) < 3 * 60_000, done?.pausedMs);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy('the waiting scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    Date.now = realNow;
    await hw?.stop();
  }
}

/*
 * The page left the conversation while the work waited (operator, 2026-11-09: "if I pause, or the bot waits for the user,
 * and the program and the computer are left for some days, then the chat goes on in a new chat on Auto: the browser loses
 * the right chat"). Before every message the window is put back on the conversation the run put it on — after a pause,
 * after a card answered, after a sign-in the session asked for meanwhile — and a conversation that will not open again
 * ends the message with that said, and nothing sent anywhere.
 */
console.log('\n--- the page left the conversation while the work waited: the next message goes back to it, never elsewhere ---');
{
  let hl: Harness | undefined;
  try {
    hl = await startHarness();
    const h = hl;
    type Ev = { type: string; message: string; level?: string };
    type Ask = { id: string; description: string };
    type View = { chat?: { chatId: string }; tasks: Array<{ id: string; status: string; reason?: string }> };
    const view = async (id: string): Promise<View> => await h.call<View>('GET', `/sessions/${id}`);
    const events = async (id: string): Promise<Ev[]> => await h.call<Ev[]>('GET', `/sessions/${id}/events`);
    const exists = (p: string): boolean => existsSync(join(h.repo, p));
    /** The conversations the messages from the `from`-th on went into. */
    const into = (from: number): string[] => [...new Set(h.chat.exchanged.slice(from).map((m) => m.chatId))];
    const card = async (id: string, file: string): Promise<Ask> =>
      await waitFor(`the command writing ${file} to wait on its card`, async () => (await h.call<Ask[]>('GET', `/approvals?session=${id}`)).find((a) => a.description.includes(file)) ?? null, 20_000);

    // Paused, and the window found on Copilot's home page — a new chat, on the default model — when the operator continues.
    const one = await h.call<Sent>('POST', '/chat', { text: 'Create away.txt holding away, slowly.', model: 'Think deeper' });
    h.chat.script(reply.steps(`Start-Sleep -Seconds 2; ${write('away.txt', 'away')}`), reply.done());
    await h.call('POST', `/sessions/${one.threadId}/start`, { mode: 'unattended' });
    await waitFor('the command to be running', async () => (await events(one.threadId)).some((e) => e.type === 'step-started'), 20_000);
    await h.call('POST', `/sessions/${one.threadId}/pause`, {});
    await waitFor('the work to hold before its next message', async () => (await events(one.threadId)).some((e) => e.type === 'task-paused'), 20_000);
    const chatId = (await view(one.threadId)).chat?.chatId;
    t.truthy('the conversation is on record before the pause', !!chatId, chatId);
    const beforePause = h.chat.exchanged.length;
    const home = h.chat.leavePage();
    await h.call('POST', `/sessions/${one.threadId}/resume`, {});
    await h.idle();
    t.check('after "Continue", the report went into the conversation, and the new chat the window showed got nothing',
      [(await view(one.threadId)).tasks[0]?.status, exists('away.txt'), into(beforePause), home?.messages.length], ['done', true, [chatId], 0]);
    const saidOne = await events(one.threadId);
    const left = saidOne.find((e) => e.type === 'browser:chat-left');
    t.check('the record says the window had left it, as a warning, and was put back', [left?.level, saidOne.some((e) => e.type === 'browser:chat-returned')], ['warn', true]);
    t.truthy('it says where the window was', /no longer on this conversation \(it shows Copilot's home page\)/.test(left?.message ?? ''), left?.message);

    // A card answered after the operator opened one of their own chats in the window, and the session ran out meanwhile.
    const theirs = h.chat.newConversation();
    theirs.messages.push({ chatId: theirs.id, text: 'the operator\'s own question', attachments: [], attached: {} });
    await h.call<Sent>('POST', '/chat', { text: 'Create card.txt holding card.', threadId: one.threadId });
    h.chat.script(reply.steps(write('card.txt', 'card')), reply.done());
    await h.call('POST', `/sessions/${one.threadId}/start`, { mode: 'confirm' });
    const ask = await card(one.threadId, 'card.txt');
    h.chat.leavePage(theirs);
    h.chat.signInOnReturn = 1;
    const [beforeCard, signIns, returns] = [h.chat.exchanged.length, h.chat.signIns, h.chat.returns.length];
    await h.call('POST', `/approvals/${ask.id}`, { action: 'run' });
    await h.idle();
    t.check('after the card, the command\'s report went into the conversation, and the operator\'s own chat got nothing more',
      [(await view(one.threadId)).tasks[1]?.status, exists('card.txt'), into(beforeCard), theirs.messages.length], ['done', true, [chatId], 1]);
    t.check('the sign-in the page asked for was waited for, once, before going back', [h.chat.signIns - signIns, h.chat.returns.slice(returns)], [1, [{ chatId, from: `conversation ${theirs.id}`, signedIn: true }]]);
    const back = (await events(one.threadId)).filter((e) => e.type === 'browser:chat-returned').at(-1);
    t.truthy('and the record says so', /Back on this conversation, after the sign-in/.test(back?.message ?? ''), back?.message);

    // The conversation will not open again (deleted in Copilot): nothing is sent, to it or anywhere else, and that is said.
    await h.call<Sent>('POST', '/chat', { text: 'Create lost.txt holding lost.', threadId: one.threadId });
    h.chat.script(reply.steps(write('lost.txt', 'lost')), reply.done());
    await h.call('POST', `/sessions/${one.threadId}/start`, { mode: 'confirm' });
    const third = await card(one.threadId, 'lost.txt');
    const elsewhere = h.chat.leavePage();
    h.chat.unopenable.add(chatId!);
    const beforeLost = h.chat.exchanged.length;
    await h.call('POST', `/approvals/${third.id}`, { action: 'run' });
    await h.idle();
    const lost = (await view(one.threadId)).tasks[2];
    // Stopped, not failed (bug hunt 2026-11-18): "failed" offered no Continue, though its own words say to carry on.
    t.check('the message ends stopped, nothing more was sent, and the new chat the window showed got nothing', [lost?.status, into(beforeLost), elsewhere?.messages.length], ['aborted', [], 0]);
    t.truthy('its reason says the conversation could not be opened again and nothing went into another chat',
      /no longer on this conversation .* could not be opened again, by its address or by its name in the sidebar, so nothing was sent, and nothing went into another chat/.test(lost?.reason ?? ''), lost?.reason);
    t.check('the record says so as an error', (await events(one.threadId)).find((e) => e.type === 'browser:chat-lost')?.level, 'error');
    // Tried once: a retry of the report would go back to its address, and wait a whole sign-in time, to say the same.
    const tried = await events(one.threadId);
    t.check('the report is not tried again and again', [tried.filter((e) => e.type === 'browser:chat-lost').length, tried.filter((e) => e.type === 'report-send-failed').length], [1, 0]);
    t.check('its report was not asked for', h.chat.discard(), 1);
    // The conversation opens again (the operator signed in, Copilot is back): "Continue" carries the message on in it.
    h.chat.unopenable.delete(chatId!);
    h.chat.script(reply.done());
    const beforeOn = h.chat.exchanged.length;
    const went = await h.call<{ started: boolean }>('POST', `/chat/${one.threadId}/tasks/${lost!.id}/continue`);
    await h.idle();
    t.check('"Continue" is offered on it, and carries it on in its own conversation to the end',
      [went.started, (await view(one.threadId)).tasks[2]?.status, into(beforeOn)], [true, 'done', [chatId]]);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy('the scenarios of a page that left its conversation ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hl?.stop();
  }
}

/*
 * The review in the chat (operator, 2026-10-20: "if the model is chosen by hand, say plainly on the card that this is the
 * model for the review, best a different one"): on for a conversation the box asks it for, off for one asked for
 * without it; its conversation's model chosen by hand on a card marked as the review's; told what the message changed,
 * from the folder against its photograph, not from the operator's own uncommitted work.
 */
console.log('\n--- the review in the chat: when asked for, its model chosen by hand on a card that says it is the review\'s ---');
{
  let hr: Harness | undefined;
  try {
    hr = await startHarness({ settings: { execution: { mode: 'unattended', isolation: 'none-accepted' } } });
    const h = hr;
    type Reviewed = { review?: { enabled: boolean }; tasks: Array<{ status: string; review?: { verdict: string } }> };
    const quiet = await h.call<Sent>('POST', '/chat', { text: 'Not reviewed.', model: 'Think deeper' });
    t.check('asked for without the box: not reviewed', (await h.call<Reviewed>('GET', `/sessions/${quiet.threadId}`)).review?.enabled, false);
    // The operator's own uncommitted work in the folder before the message: not the message's doing.
    writeFileSync(join(h.repo, 'mine.txt'), 'the operator\'s own\n', 'utf8');
    const sent = await h.call<Sent>('POST', '/chat', { text: 'Create reviewed.txt holding reviewed.', model: 'Think deeper', review: true });
    t.check('with the box ticked: reviewed', (await h.call<Reviewed>('GET', `/sessions/${sent.threadId}`)).review?.enabled, true);
    let reviewSaw = '';
    h.chat.script(
      reply.steps(write('reviewed.txt', 'reviewed')),
      reply.done('I created reviewed.txt holding the word reviewed and read it back to check that it is there.'),
      (m) => {
        reviewSaw = m.text;
        // A reviewer looks before it passes: a "pass" with no command run is refused.
        return reply.steps('Get-Content -Path reviewed.txt');
      },
      reply.pass('I read reviewed.txt and it holds exactly the word reviewed, as the task asked for.'),
    );
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    type Ask = { id: string; model?: { review?: boolean; manual?: boolean; asked: string } };
    const ask = await waitFor('the card for the review\'s model', async () => (await h.call<Ask[]>('GET', `/approvals?session=${sent.threadId}`)).find((a) => a.model?.review) ?? null, 30_000);
    t.check('no review model chosen: asked by hand, on a card marked as the review\'s', [ask.model?.review, ask.model?.manual, ask.model?.asked], [true, true, '']);
    await h.call('POST', `/approvals/${ask.id}`, { action: 'run' });
    await h.idle();
    const done = (await h.call<Reviewed>('GET', `/sessions/${sent.threadId}`)).tasks[0];
    t.check('reviewed and passed: done', [done?.status, done?.review?.verdict], ['done', 'pass']);
    t.truthy('the review was told the file the message made, and not the operator\'s own', reviewSaw.includes('reviewed.txt') && !reviewSaw.includes('mine.txt'), reviewSaw.slice(0, 900));
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy('the review scenarios ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hr?.stop();
  }
}

console.log('\n--- what the card in the window says, for each way the work on a message ends ---');
{
  const keepBg = 'Прозорецът остава отворен за следващото ви съобщение. Можете да го затворите по всяко време.';
  const blocked = chatNotice('bg', [{ title: 'Промени README', status: 'blocked', summary: 'Файлът README.md го няма.', reason: 'blocked by the chat' }]);
  t.check('blocked: unfinished, with what Copilot said', [blocked.tone, blocked.title, blocked.subject, blocked.lines], ['failed', 'Заданието приключи незавършено', '„Промени README“', ['Copilot не успя да го завърши: Файлът README.md го няма.', keepBg]]);
  const limit = chatNotice('en', [{ title: 'Big job', status: 'limit-reached', reason: 'maxIterations (12) reached' }]);
  t.check('at a limit: unfinished, with the limit', [limit.tone, limit.title, limit.lines[0]], ['failed', 'The task ended unfinished', 'It stopped at a limit from the settings: maxIterations (12) reached']);
  const failed = chatNotice('en', [{ title: 'x', status: 'failed', reason: `a command died: ${'very long '.repeat(40)}` }]);
  t.truthy('failed: the reason, cut to a line', failed.lines[0]!.startsWith('It ended with an error: a command died: very long') && failed.lines[0]!.length <= 260 && failed.lines[0]!.endsWith('…'), failed.lines[0]);
  const notStarted = chatNotice('bg', [{ title: 'x', status: 'queued' }], 'The sign-in was not completed within 900 s.');
  t.check('nothing began: could not start, and why', [notStarted.tone, notStarted.title, notStarted.lines[0]], ['failed', 'Заданието не можа да започне', 'Нищо не беше изпратено: The sign-in was not completed within 900 s.']);
  const stoppedFirst = chatNotice('en', [{ title: 'x', status: 'queued' }]);
  t.check('stopped before it was sent: stopped', [stoppedFirst.tone, stoppedFirst.title], ['stopped', 'The task was stopped']);
  const two = chatNotice('en', [{ title: 'one', status: 'done' }, { title: 'two', status: 'aborted' }]);
  t.check('two messages: each with how it ended, no single subject', [two.tone, two.title, two.subject, two.lines], ['stopped', 'The task was stopped', undefined, ['“one” — done', '“two” — stopped', 'This window stays open for your next message. You can close it at any time.']]);
  // Every language of the interface (2026-10-20): its own words, Arabic right to left, an unknown one English.
  const de = chatNotice('de', [{ title: 'Datei anlegen', status: 'done' }]);
  t.check('in German: its own words and quotes', [de.title, de.subject, de.button, de.dir], ['Die Aufgabe ist erledigt', '„Datei anlegen“', 'OK', undefined]);
  const ar = chatNotice('ar', [{ title: 'x', status: 'done' }]);
  t.check('in Arabic: right to left', [ar.title, ar.dir], ['اكتملت المهمة', 'rtl']);
  t.check('every language of the interface has its words', ['en', 'bg', 'de', 'es', 'fr', 'pt', 'ja', 'ko', 'ar'].filter((l) => l !== 'en' && chatNotice(l, [{ title: 'x', status: 'done' }]).title === 'The task is done'), []);
  t.check('a language it has no words for: English', chatNotice('xx', [{ title: 'x', status: 'done' }]).title, 'The task is done');
}

/*
 * The longest message sent as text (operator, 2026-10-22: "the most characters the chat takes as text, not as an
 * attached document; and a check that the messages made are not longer"): with the limit at 2000, the instructions
 * — far longer — go as their beginning, said to be only that, with the whole of them attached; every message sent is
 * within the limit; the run's record says so.
 */
console.log('\n--- a message longer than the limit: its beginning as text, the whole of it attached ---');
{
  let hl: Harness | undefined;
  try {
    hl = await startHarness({ settings: { limits: { maxMessageChars: 2000 } } });
    const h = hl;
    const sent = await h.call<Sent>('POST', '/chat', { text: 'Say in one sentence what this folder is.', model: 'Think deeper' });
    h.chat.script(reply.done('The folder holds a README and nothing else; nothing needed changing for this question.'));
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await h.idle();
    const over = h.chat.sent.filter((m) => m.text.length > 2000);
    t.check('no message sent as text is longer than the limit', over.map((m) => m.text.length), []);
    const long = h.chat.sent.find((m) => m.attachments.some((a) => /message-\d+-in-full\.txt$/.test(a)));
    const file = long?.attachments.find((a) => /message-\d+-in-full\.txt$/.test(a)) ?? '';
    const whole = long ? long.attached[file] ?? '' : '';
    t.truthy('the long one went as its beginning, said to be only that', !!long && long.text.includes('the whole of it is in the attached file') && long.text.includes('more than the 2000 sent as text'), long?.text.slice(-400));
    t.truthy('with the whole of it attached, of which the text is the beginning', whole.length > 2000 && whole.startsWith(long!.text.slice(0, 500)), { attached: whole.length });
    t.check('and the chat still knew it for the instructions it is', long?.contract, 'task');
    const events = await h.call<Array<{ type: string }>>('GET', `/sessions/${sent.threadId}/events`);
    t.truthy('the run\'s record says so', events.some((e) => e.type === 'message-long'), events.map((e) => e.type));
    t.check('and the task went on to its end', (await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${sent.threadId}`)).tasks[0]?.status, 'done');
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
    // The longest message the operator writes is that same setting (operator, 2026-12-22): over it, refused saying where it is set.
    const over2000 = await h.raw('POST', '/chat', { text: 'y'.repeat(2001), model: 'Think deeper' });
    t.truthy('a message longer than the setting is refused, naming the setting', over2000.status === 400 && /at most 2000 \(Settings → "Longest message to the chat as text"\)/.test(String((over2000.body as { message?: string }).message)), over2000);
    const queueOver = await h.raw('PUT', '/queue', { items: [{ id: 'q1', prompt: 'z'.repeat(2001) }] });
    t.truthy('so is a queue task longer than it', queueOver.status === 400 && /at most 2000/.test(JSON.stringify(queueOver.body)), queueOver);
  } catch (e) {
    t.truthy('the long-message scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hl?.stop();
  }
}

/*
 * No fixed 20 000 (operator, 2026-12-22: "there is a 20k limit, why? can we raise it"): it was from before a long
 * message went as its beginning with the whole attached. A message of 30 000 is taken, and reaches the chat whole.
 */
console.log('\n--- a message of 30 000 characters is taken and reaches the chat whole ---');
{
  let hl: Harness | undefined;
  try {
    hl = await startHarness({});
    const h = hl;
    const body = `Say in one sentence what this folder is. ${'Context line about the folder. '.repeat(1000)}END-OF-MESSAGE`;
    t.truthy('the message is over the old 20 000', body.length > 30_000, body.length);
    const sent = await h.call<Sent>('POST', '/chat', { text: body, model: 'Think deeper' });
    h.chat.script(reply.done('The folder holds a README and nothing else; nothing needed changing for this question.'));
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await h.idle();
    const whole = h.chat.sent.map((m) => m.text + Object.values(m.attached).join('\n')).join('\n');
    t.truthy('it reached the chat, to its last word', whole.includes(body), h.chat.sent.map((m) => m.text.length));
    t.check('and the task went on to its end', (await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${sent.threadId}`)).tasks[0]?.status, 'done');
    const queued = await h.raw('PUT', '/queue', { items: [{ id: 'q1', prompt: body }] });
    t.check('a queue task as long is taken too', queued.status, 200);
  } catch (e) {
    t.truthy('the 30 000-character scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hl?.stop();
  }
}

/*
 * A note written while the chat writes its "done" (third hunt, 2026-11-20): notes went out only with the opening and
 * with a round's report, so this one was never sent — the message ended done with the operator's word unread, though a
 * note "wins where it and the task disagree". It goes out before the "done" is accepted, and the chat answers it.
 */
console.log('\n--- a note written while the chat writes its "done" goes out before the done is accepted ---');
{
  let hn: Harness | undefined;
  try {
    hn = await startHarness({ settings: { execution: { mode: 'unattended', isolation: 'none-accepted' } } });
    const h = hn;
    const sent = await h.call<Sent>('POST', '/chat', { text: 'Write hi into note.txt.', model: 'Think deeper' });
    h.chat.script(
      reply.steps("Set-Content -Path note.txt -Value 'hi' -Encoding utf8"),
      async () => {
        // The operator adds to it while the chat answers the report: a note to the message at work.
        const noted = await h.call<{ noted?: boolean }>('POST', '/chat', { text: 'Write it in capitals: HI.', threadId: sent.threadId });
        t.check('the second message is taken as a note to the message at work', noted.noted, true);
        return reply.done('note.txt holds hi, written with Set-Content and read back with Get-Content to confirm it.');
      },
      (m) => {
        t.truthy('the note goes to the chat before its "done" is accepted', m.text.includes('Write it in capitals: HI.') && m.text.includes('before your "done" was accepted'), m.text.slice(0, 600));
        return reply.steps("Set-Content -Path note.txt -Value 'HI' -Encoding utf8");
      },
      reply.done('note.txt now holds HI in capitals, as the operator asked in the note; read back with Get-Content.'),
    );
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await h.idle();
    const task = (await h.call<{ tasks: Array<{ status: string; notes?: Array<{ sentAt?: string }> }> }>('GET', `/sessions/${sent.threadId}`)).tasks[0];
    t.check('the message ended done', task?.status, 'done');
    t.check('and the note is marked sent', task?.notes?.map((n) => !!n.sentAt), [true]);
    t.check('the note was acted on', readFileSync(join(h.repo, 'note.txt'), 'utf8').trim(), 'HI');
    t.check('every scripted reply was used', h.chat.pending, 0);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy('the late-note scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hn?.stop();
  }
}

/*
 * A run Stopped while its window waited for the sign-in (third hunt, 2026-11-20): it ended at its opening with no task
 * finished, and the sign-in it had asked for stayed asked — every later run said "Waiting for you to sign in", with the
 * chat darkened, until the program was restarted.
 */
console.log('\n--- a run stopped while it waited for the sign-in leaves no sign-in asked for after it ---');
{
  let hs: Harness | undefined;
  try {
    hs = await startHarness({ settings: { execution: { mode: 'unattended', isolation: 'none-accepted' } } });
    const h = hs;
    let fail!: (e: Error) => void;
    h.chat.signInAtStart = new Promise<void>((_, reject) => (fail = reject));
    const first = await h.call<Sent>('POST', '/chat', { text: 'Say what this folder holds.', model: 'Think deeper' });
    await h.call('POST', `/sessions/${first.threadId}/start`, { mode: 'unattended' });
    const asked = await waitFor('the sign-in to be asked for', async () => ((await h.call<{ signIn?: boolean }>('GET', '/activity')).signIn ? true : null), 15_000).catch(() => false);
    t.check('the run asks for the sign-in', asked, true);
    await h.call('POST', `/sessions/${first.threadId}/stop`);
    fail(new Error('the sign-in was not completed'));
    await h.idle();
    // Another message, in another chat, while it works: no sign-in is asked for.
    h.chat.script(reply.steps('Start-Sleep -Seconds 4'), reply.done('The folder holds a README; nothing needed changing, and the pause step ran as asked.'));
    const second = await h.call<Sent>('POST', '/chat', { text: 'Wait four seconds, then say what this folder holds.', model: 'Think deeper' });
    await h.call('POST', `/sessions/${second.threadId}/start`, { mode: 'unattended' });
    await waitFor('the second run to be working', async () => ((await h.call<{ status: string }>('GET', `/sessions/${second.threadId}`)).status === 'running' ? true : null), 15_000).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1500));
    t.check('while the next run works: no sign-in said', (await h.call<{ signIn?: boolean }>('GET', '/activity')).signIn ?? false, false);
    await h.idle();
  } catch (e) {
    t.truthy('the stale sign-in scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hs?.stop();
  }
}

/*
 * Going back needs a photograph of the folder, and there is none outside git (2026-12-15, found while checking what
 * Kerrigan says of it): the message was taken out, the files it wrote stayed, and both the page and Copilot were told
 * the folder was as before it.
 */
console.log('\n--- going back on a message in a folder outside git: refused and said, nothing taken out ---');
{
  let hg: Harness | undefined;
  try {
    hg = await startHarness({ settings: { execution: { mode: 'unattended', isolation: 'none-accepted' } } });
    const h = hg;
    rmSync(join(h.repo, '.git'), { recursive: true, force: true });
    const read = async (id: string): Promise<{ tasks: Array<{ id: string; status: string; title: string }>; rewindNote?: string }> => await h.call('GET', `/sessions/${id}`);
    h.chat.script(reply.steps("Set-Content -Path made.txt -Value 'made' -Encoding utf8"), reply.done('made.txt holds the word made, written with Set-Content as the message asked.'));
    const sent = await h.call<Sent>('POST', '/chat', { text: 'Write made.txt holding the word made.', model: 'Think deeper' });
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await h.idle();
    const ran = (await read(sent.threadId)).tasks[0]!;
    t.check('it ran, and wrote its file', [ran.status, existsSync(join(h.repo, 'made.txt'))], ['done', true]);
    const back = await h.raw('POST', `/chat/${sent.threadId}/rewind`, { taskId: ran.id });
    t.truthy('going back is refused, and why is said', back.status === 400 && /git repository with at least one commit/.test(JSON.stringify(back)), back);
    const after = await read(sent.threadId);
    t.check('the message stays, and Copilot is told of nothing undone', [after.tasks.length, after.rewindNote ?? null], [1, null]);
    // One written after it and never run changed nothing: it can be taken out as before.
    await h.call('POST', '/chat', { text: 'And another, never run.', threadId: sent.threadId });
    const waiting = (await read(sent.threadId)).tasks[1]!;
    t.check('one that never ran is taken out', [(await h.raw('POST', `/chat/${sent.threadId}/rewind`, { taskId: waiting.id })).status < 300, (await read(sent.threadId)).tasks.length], [true, 1]);
  } catch (e) {
    t.truthy('the going-back outside git scenario ran without throwing', false, (e as Error).stack ?? String(e));
  } finally {
    await hg?.stop();
  }
}

t.finish();
