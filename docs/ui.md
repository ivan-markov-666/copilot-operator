# The web UI and the API

Two local processes on the operator's machine. Neither is reachable from the network.

| Process | Stack | Where | Starts with |
|---|---|---|---|
| API | NestJS, built with `tsc`, runs under Node ESM | `http://127.0.0.1:4000/api` | `npm run api` |
| UI | Next.js 15, app router, client components | `http://localhost:3210` | `npm run web` |

The API is the only thing that touches the browser profile, the file system and the shell.
The UI is a thin client over it. The core in `src/` does not know either exists: the runner
takes an authorizer (who approves steps), a store (where sessions persist) and an event bus
(where progress goes), and the API supplies web-flavoured versions of all three.

## The workbench

**Two chats: a lead and a worker (2026-10-20, the third round).** "Two chats" under the chat's box, for a new
conversation, gives the message to a lead instead of straight to the one who works (`src/orchestrator/leadRunner.ts`,
the contract `prompts/lead1.md`, its replies held by `src/protocol/leadSchema.ts`). The lead runs nothing: its first
reply restates the assignment (`understanding`); then each reply is one decision — `delegate` a subtask, `plan`, `ask`
the operator, `done` with the result in the form asked for, or `blocked`. A subtask goes to the worker, a session of
its own (`Session.workerOf`, hidden from the conversation list) with a conversation of its own in the same Copilot
window, as a task run by `runTask` — commands asked about or not, Pause, Stop, its own photograph of the folder, no
branch or commit; the worker keeps its conversation across subtasks unless the lead asks for a fresh one. The worker's
report goes back to the lead: its summary, the commands it ran with their exit codes, the files it changed, how many
subtasks are left (`limits.maxSubtasks`, default 20). The plan is put to the operator when "Plan mode" is ticked; the
lead's question waits on a card in the conversation (`POST /api/approvals/:id/answer`). The message shows the lead's
understanding, its notes, its plan, each subtask as a fold with the worker's commands, the questions with their
answers, and the result; the panel follows the worker's latest subtask. The worker's model is chosen beside the
lead's (the lead's when none is), and a model chosen by hand is asked on a card that says which of the two it is for.

**A subtask cut off, tried again (2026-10-25).** With two chats, a subtask that ended for a technical reason is tried
again under the same number — never counted as another subtask — with the lead's plan, the subtasks done and the
failed attempt's record kept (`src/orchestrator/subtaskRetry.ts`, the loop in `runSubtask` of `leadRunner.ts`). Each
attempt is a task of the worker's, on record in `LeadRound.subtask.attempts` (`SubtaskAttempt`: its number, task,
status, kind of failure, the reason — its first line, with tokens, passwords and the browser profile's path taken out —, the worker's chat, when it began and ended, the
commands started and finished, whether the folder changed, which attempt it retried). The kinds: the chat broke off
(`TRANSIENT_CHAT_FAILURE`: no reply in time, a reply unreadable after the repairs, the browser cut off), a command
could not be run (`COMMAND_INFRASTRUCTURE_FAILURE`), the work was not done (`TASK_EVIDENCE_FAILURE`, never retried by
this: the lead decides), stopped (`USER_STOPPED`, never restarted by itself) and not known what changed
(`UNKNOWN_SIDE_EFFECT_STATE`: a command was cut off half way, or the folder was not photographed). Before an attempt
is tried again, what the last one left decides how: nothing changed — tried again as it was; files changed — the next
attempt carries on from the folder as it is, told which commands finished, not to run them again; not known — never
by itself: a card asks to carry on from the folder as it is or to put it back as it was when the subtask began (its
photograph; what is there now kept), never restored by itself. Settings → "Retrying an interrupted subtask":
`limits.subtaskRetryMode` (`ask`, the default: a card under the subtask with the reason, the kind, "Attempt 1 of 3",
"Try again", "Try with a new worker", "Accept as failed"; `same`; `fresh`, a new worker conversation told what the
subtasks before it did; `lead`), `limits.subtaskRetries` (0–3, default 2) and `limits.subtaskRetryWaitSec` (default
15; Stop ends the wait). The card is answered with `POST /api/approvals/:id/retry { choice }`. The subtask says
"Retry 2 of 3" while it runs and "Done at attempt 2" after; its earlier attempts fold under it, each with its own work.
The lead is sent the last attempt's report and how the others ended, under the same subtask. After Stop nothing is
restarted; the stopped message's subtask that did not finish has "Try again" and "Try with a new worker" under it,
which carry the message on with that subtask first, from the folder as it is, on the stopped attempt's record
(`POST /api/chat/:id/tasks/:taskId/retry-subtask { n, fresh }`, `TaskContinuation.retrySubtask`). One chat is not
touched by any of it.


**Since 2026-10-20 (the second round).** The pages are the chat (`/`), Settings (`/settings`; `/defaults` until 2026-10-22, which goes on to it) and System (`/system`):
the base prompt's page, the presets' page and the Appearance page went. The base prompt is shown in Settings to read,
folded, with what it is said above the fold; it is the one that ships and changes only when the bot is updated (an
edited copy an earlier version kept in the data folder is not read). Each project in Settings has its branch (read
from git each time) and a "Level 2 template (for Kerrigan)", which Kerrigan carries, saved or copied (no limit to its
length since 2026-11-03: the 8 000 characters it was held to went, the count under it says how many there are, and
a save may carry up to 50 MB); "Prepare the
folder from the remote main branch" went, with its routes and the sync command before it. Every field of Settings has
an ⓘ, and the fields are one grid. The chat has "Review" under its box, on unless unticked: when Copilot says a message
is done, a conversation of its own reviews the work, told what the message changed from the folder against its
photograph; chosen by hand, the review's model is asked on a card that says plainly it is the review's and why a
different, stronger one is worth it. "New chat" is off while a task runs and on a chat not begun, saying why. "Pause",
"Stop" and "Add to it" are one group. The interface has nine languages (`web/lib/lang/`, one file each, listed with
how to add one in `languages.ts`), chosen from "Language", which reads so in every language, with flags; Arabic turns
the page right to left before its first paint, and what is code or the operator's own text keeps its direction.


The home screen (`/`) is laid out as an IDE with the chat beside it: the operator asked for the app to work like
VS Code with a chat bot at its side, in this app's own design. `web/app/workbench/`. Since 2026-10-20 it is the
chat and Kerrigan only: the Sessions page, the task register and plans from JSON were removed, with their routes,
and so were the explorer's tree of sessions and the task and session tabs. Much of what follows below describes
them as they were, and is kept as the record of why the runner does what it does.

| Part | What it shows | What it does |
|---|---|---|
| Activity bar (far left) | the open folder's files; its git; the chat; how the page looks | switches the explorer, hides or shows the chat; the last icon opens the theme (System — the machine's, the default — Light, Dark), A− and A+, night light and the reading aids |
| Explorer | the open folder's files, each with an icon of its kind; or its git: the changes, staged and not, and the branch's commits | opens a file, or a file's two versions, in a tab |
| Editor | tabs: a file, coloured by its language (found from its name, its extension, its first line, or chosen), with line numbers, editable — saved with Ctrl+S over the version it was opened at, keeping its line endings; a file's two versions side by side | with nothing open: the folder the chat works in, and **Kerrigan** — a persona to save or copy for a chat of one's own, optional — with a short box under her button saying what she is, three things she is for and how to use her (2026-10-22) |
| Panel (below) | Terminal: the commands of the chat's latest message and their output; Problems: what did not go well in the conversation; Output: its events — each with an "i" saying what it shows | a problem opens to all it says, when, its chat and message, and "Show its message in the chat"; "Seen" takes it off the list |
| Chat (right) | the conversation, as it happens | a message is a task run in the open folder; "Plan mode" asks for a plan first, approved in the conversation; "Pause", which becomes "Continue" (the work holds at its next message or command; the time held does not count against the time limit); Stop; "New chat"; go back to before a message |
| Status bar | the folder and its branch, what is running, commands or plans waiting for an answer, the model | shows the running conversation in the chat; brings the waiting card into view |

**Several projects** (2026-12-31): the projects of Settings are side by side in the explorer, each folded or not under
its name. "+" adds a folder beside them (it joins Settings → Projects); "Work here" makes one the project new
conversations work in. Each one that may be changed has its own changes, commit and push in the Git view; one for
reference only is read, not changed, and has no git there. Search, "Go to File", the queue and "New branch from main"
are the open project's. A conversation keeps the folder it was begun in, and says so when another one is open.

**The chat** (2026-10-17, "like Windsurf"): the right panel is the chat of the open project folder (Settings →
project folder; "Open a folder" in the explorer changes it), not of a task. A message is sent to Copilot; the
commands it answers with run in the folder and their output goes back, round after round, until it says it is
done — shown as the conversation: the message, what Copilot says it is doing, a card per command with its exit
code and output, the summary, and the files it changed (each opens in the editor; "See the changes" shows the
diff). A command waiting for an answer is asked about in the conversation (and not in the banner, on this
screen). The next message goes on in the same Copilot conversation and on the same branch; one written while it
works is added to what it is doing. Enter sends, Shift+Enter is a new line; under the box are the model (with ↻ to
read the latest ones from Copilot) and whether commands wait for you. Each conversation is a session of kind
`chat` — no version control of the bot's own, no review, plan mode off — and each message a task of it, so every
rule of a task holds. Nothing is asked about branches (operator's rule, 2026-10-17): it works on the branch the
folder is on, with the operator's uncommitted work, and commits nothing; git is the operator's there (switching,
committing, stashing and pulling are allowed to the chat's commands; push, reset, rebase, clean and history
rewriting are not — `chatDenyPatterns`). Before each message the folder is photographed into a commit no branch
points at (`refs/copilot-operator/checkpoints/<task>`), and after it again (`…/after/<task>`), which is where its
changed files come from. ↶ on a message puts the folder back exactly as it was before it — branch, commit,
uncommitted changes — after photographing it as it is (`…/safety/<time>`), takes that message and the ones after
it out of the conversation (kept in `Session.rewound`), puts the message back in the box, and the next message
tells Copilot what was undone. `POST /chat/:id/rewind { taskId }`; `session/checkpoint.ts`. The explorer's
Files view and the editor read the folder as it is on disk. `GET /workspace`, `/workspace/files`,
`/workspace/file?path=`, `GET /chat/threads`, `POST /chat { text, threadId? }`; checked by `npm run check:e2e-chat`.
A task's own box (note, continue, new prompt) and its conversation are in its tab.

**A problem opened (2026-11-02).** The operator: "when I press one of the problems I want to see more of what
happened: the message ends in '...' as there is little room; on a press, all of it; and when it happened, and which
chat it is of". A press on a problem's line opens it under the line, and a second press folds it; several can be
open at once. Opened, it says all of what it says (the line keeps only its start, and stays cut as before, since it
is part of what "Seen" remembers), the review's evidence and the place in the work for a finding, what it comes from
(a check, the review, why the message ended with how, version control), when it happened, the chat by its name (and
its name in Copilot when the two differ) and the message by its number and title; "Show its message in the chat",
which a press of the line did before, and "Copy", which takes all of it. The time is the record's own: a check's
result has `at` (when it ran), the review `at` (when it was last saved), version control `problemAt` (when the
problem was first recorded, kept while the same one is carried on: `withProblemAt` in `session/model.ts`), and why
the message ended is its `finishedAt`. A record older than these has only `finishedAt`, and says it is when its
message ended. `web/app/workbench/bottomPanel.tsx`.

Ctrl+K (or Ctrl+Shift+P) opens a palette that finds any task, session, page or command; Ctrl+B hides the
explorer, Ctrl+J the panel, Ctrl+L puts the keyboard in the chat box. The chosen task is in the address
(`/?s=…&t=…`); the panels' sizes and which are open are kept in the browser. The list of sessions with the
run panel that used to be `/` is `/sessions`, one click away.

**Undo a task** (2026-10-14). "Undo only this task": in a session on one branch, the runner's own commits of
the task are reverted in one new commit on the session's branch, the tasks after it kept; a revert that
conflicts with later work is given up whole (`git revert --abort`) and says so. In per-task mode the folder
goes back to the task's start and its branch is kept. "Go back to before this task" is "Run again from here"
without the run: the line back at the task's start on a branch of its own, it and the tasks after it queued.
Both queue the task again and start nothing; nothing in git is deleted; the archived attempt records
`undone`. `GET|POST /sessions/:id/tasks/:taskId/undo`. **Accept as done**: a task that did not end done is
marked done by the operator, with what it was and why (`Task.accepted`). **Notes**: `Task.notes`, sent with
the task's next message — its opening, or the next report while it runs.

**Keep going until done** (2026-10-14): a task a limit stopped — messages, minutes, the reply wait, replies in
the wrong shape, rounds of fixing checks or review findings — is carried on at once in its own chat, from where
it got to, up to `limits.autoContinue` times (3; Settings → Execution → "Keep going after a limit"), so the
limits still bound it at (autoContinue + 1) × each. A task that blocked goes to a fresh chat, then waits; one
the operator stopped is never carried on. Events `task-auto-continue`, `task-auto-continue-ended`.

**Kerrigan's changes** (`src/plan/changes.ts`). `POST /kerrigan/report { sessionIds?, taskIds?, note? }` writes
what happened with ids and the answer's form; her answer `{"version":1,"changes":[…]}` — `continue`,
`newPrompt`, `runAgain`, `undo`, `accept`, `addTask`, `editTask`, `removeTask`, `note`, naming sessions and
tasks by id, number or title — is read by `POST /changes/check` against the sessions as they are and applied by
`POST /changes/apply` one by one through the same paths as the buttons, stopping at the first refused. Checked
by `npm run check:e2e-kerrigan`, `check:e2e-undo` and the browser checks.

## Concepts the UI is built around

**Session.** One Copilot conversation. Created with a name; the conversation itself is opened
by the first run and then reused. A session has a project folder, where its commands run, and
an ordered list of tasks. No file of the project is attached to the chat; it reads the project
with commands.

**Task.** One unit of work inside a session, with its own level 2 instructions and its own
prompt. Tasks run in order in the same chat, so a later task can build on what an earlier one
did. When one finishes with a summary, the next queued one starts. A task that ends any
other way stops the run and leaves the rest queued, because a failed task usually leaves the
machine in a state the next one did not expect.

**Level 1.** The base prompt about how the runner works: phases, json format, stop word, final summary,
the rules level 2 cannot override. Shipped in `prompts/level1.md`, shown above the tasks on
every session page, editable on its own page with a reset to the shipped version. Sent once
per conversation, on its own, and acknowledged before the first task goes out.

**Project files.** Per session: the project root, the directories to include and exclude, and
two switches over what is copied. The root can be typed or picked with the machine's own
folder dialog, which the API opens on request because a browser cannot hand a page a real
path. `.gitignore` is respected by default. `.env` files are decided by their own switch and
by nothing else, so a `.gitignore` that lists them cannot overrule it either way; turning it
on is confirmed once, because the copies reach OneDrive and the chat. A directory named in
both the include and the exclude list is refused by the page as it is typed and by the API
when it is saved. "Check what would be copied" lists the exact files without writing anything.

**Model.** Per session, by the exact name the chat's own picker shows. A standing default
lives in `data/settings.json` as `copilot.defaultModel` and is copied onto a session when the
session is created, so changing it later never changes what an existing session does. The list is never
hard-coded: it is read from the live picker on request, cached in `data/models.json`, and the
dropdown offers what came back. Reading it launches the browser and takes the profile lock, so
it is an explicit act by the user and is refused while a session is running. The choice is
applied once per run, right after the conversation is opened, and a model that is gone or out
of quota is reported rather than thrown: the run continues on whatever the chat is on and the
session records that as `modelInUse`. Empty means "leave the chat alone", which is the default
and how every session behaved before this existed.

**Independent review.** On by default, one panel per session: a switch and a model. When a
task finishes and its checks pass, a second conversation is opened that had no part in the work,
shown the task and the files that changed, and made to decide by running them. Its verdict shows
on the task card above the summary — that order is deliberate, since the summary is the
implementer's account of itself and the verdict is what says whether to believe it — and as a
badge on the register's row. Findings are listed with their evidence; one that is about the
task rather than the work, and one that came back after the implementer reported a fix, each
carry a chip saying so. A task can be `done` and still have been through two rounds of somebody
else finding things wrong with it.

**The clock.** Every task card says how long the task took, or, while it runs, for how long it
has been running, ticking once a second; the session page says the same for the session's
latest run under its header, and the register's run headers say it for each run. All of it is
arithmetic over the `startedAt` and `finishedAt` the record already keeps — grouped by the run
the tasks were started under — so nothing new is stored and nothing can disagree with the
timestamps. A finished card never re-renders for the clock; only a live one ticks.

**Not as the task said.** When the model declares it could not follow an instruction as
written — the option was removed in the installed version, the build rewrites the file — the
task card shows those deviations as a block of their own under the summary: the instruction,
what was done instead, and why. It is kept out of the summary on purpose, because it is the one
part of the outcome that is a decision the operator did not make. The register's row carries a
count. Review findings the model disputed — by the id shown in front of each finding, with the
model's evidence — get a block of the same kind, because a dispute is a disagreement between
two conversations that the next reviewer ruled on and a person may want to re-read.

**How a task can end.** `done` is the work finished and verified. `blocked` is the work not
done, reported by the model with what it tried and what is in the way — a result, not a
malfunction, which is why it is amber rather than red and why its reason carries the list of
approaches. `failed`, `aborted` and `limit-reached` are the machine's own words for a command
that died, an operator who stopped the run, and a ceiling that was hit. All four count towards
"did not finish" in the register's counter, and each is its own filter.

**Register.** `/history`: every task of every session in one place. Counters, then what is
running, then the queue in the order it will run with the next one marked, then what has been
done, newest first, each with its summary or the reason it stopped. Filters by session, status
and text, and three views: the flow, a flat table for scanning, and **by run**. Each row links
to the task's details on its session page and to its log.

Every row that has run carries **Restore** and **Run again from here**, the same two actions the
task card on the session page has. They are on the register because the register is where a
failure is noticed, and sending somebody to another page to act on the row they are reading is
the kind of friction that makes a feature go unused. Both share one implementation, so the
sentence that warns an operator what they are about to move exists once.

While anything is running, the register's own button in the header carries a pulsing `live`
badge. It is there rather than on the page because the point is to be visible from wherever you
are standing; it asks `GET /api/activity`, which answers from memory and reads nothing.

**Which tasks went out together.** Every task records the press of a start button it ran under:
an id shared by every task of every session started at the same moment, the time, and how many
sessions that was. A batch lives in memory and does not survive a restart, so the fact is
written onto the tasks as they start, and the register can still draw the line around it a week
later. Each row says `ran with N other task(s)`, and the **by run** view groups them properly —
one section per run, newest first, tasks inside it in the order they ran, and a last section for
tasks still waiting or old enough to predate the record.

**Appearance.** `/appearance`: the theme (warm light, warm dark) and four accessibility
switches — text size, higher contrast, less motion, underlined links, thick focus outline.
They are `data-` attributes on `<html>` that the stylesheet reads, stored in the browser and
applied by a small inline script before the first paint so there is no flash of the wrong
theme. Nothing about them reaches the API.

**Level 2.** The user's instructions for the project, the domain and the team. Written per
task, prefilled from the previous task, and saveable as named presets under `data/level2/`
for reuse across tasks and sessions. Sent with every task. Level 1 states inside itself that
it has priority; the composition only makes the boundary visible.

**Summary.** Copilot's closing explanation of what it did and what the result is. Required
by the schema whenever the status is `done`; a `done` reply without one is sent back. The UI
shows it as the outcome of the task. The stop word alone no longer ends a task.

## What the planning persona knows about these screens

The brief `/import` hands to a chat model carries a written description of every screen here, so
the persona can tell the operator to press **Create the sessions and tasks** rather than "import
the plan". That description lives in `src/plan/systemGuide.ts`: one entry per screen with its
route, and under it every control an operator would ever be told to press or read back, each with
its label in English and in Bulgarian and one sentence saying what it does. `src/plan/brief.ts`
embeds the rendered form of it with `systemGuideSection(lang)`, behind an instruction to quote
those words exactly and to name nothing that is not in the list.

The labels are a second copy of the ones in `web/lib/strings.ts`, because `src/` is the Node
server build and cannot import a browser module out of the Next workspace with no bundler in the
way. `test/guide.check.ts` — `npm run check:guide` — is what keeps the copy honest: it holds every
label and every section heading the guide quotes against that dictionary, key by key, in both
languages, and fails on the first character of difference.

The check goes two steps further, because matching the dictionary turned out not to be enough.
It reads `web/app` and `web/lib` and treats the pages as the authority: a key that is still in the
dictionary but that no page renders any more counts as a failure, since a label can be word for
word correct and belong to a control that was replaced — which is exactly what happened when the
log links became "save the log" buttons and three entries went on describing links that had gone.
And it reads the brief itself, where the phase scripts quote labels in prose (`**"Check it"**`,
`**„Провери“**`) rather than through the guide; every one of those quotes has to be the current
text of something on a screen too.

The contract, then: **a control renamed in `web/lib/strings.ts` is also renamed in
`src/plan/systemGuide.ts`**, and the check names the key when it is not. A new control the
operator would ever be told to press has to be added there too, or the persona does not know it
exists and will send them looking for something else. A control that disappears comes out — of the
guide and of the brief's prose alike.

## What a task keeps

Everything is under `runs/<runId>/` and the UI links to it:

| File | What |
|---|---|
| `task-log.txt` | the whole task as one text: the opening message, every iteration's report, the closing summary |
| `reports/iteration-N.txt` | exactly what was sent to Copilot after each iteration |
| `artifacts/` | files Copilot generated and the runner downloaded |
| `replies/NN-*.md` | every reply as received, plus the on-screen code blocks for comparison |
| `steps/` | the raw stream of each command |
| `transcript.jsonl` | every event |

The session's JSON under `data/sessions/` holds the task's first message, summary, final
reply, status and timings, so the UI can show them without reading the run folder.

## Approvals

In confirm mode the runner does not execute a step until someone says so. From the terminal
that is a keypress. From the web it is a pending approval: the API keeps it in memory, the
session page shows a sticky bar with the command and Run / Skip / Abort, and the runner waits
on a promise until one is clicked. Stopping the session aborts every pending approval at
once. A run that ends for any reason aborts whatever was still pending.

Unattended mode skips the question entirely and is behind a confirmation dialog in the UI. For the chat it is chosen
in Settings → Execution → "How commands run" and nowhere else (2026-10-23: the menu under the chat's box removed),
which has three choices since 2026-10-27: "Ask before each command"; "Run without asking, except scripts the bot wrote"
(`mode: unattended`, `writtenScripts: ask`: a step that runs a script the bot wrote, of a kind its box lets run, waits on
a card with the script in full, `PendingApproval.scripts`, and "run the rest" does not answer it); "Run everything
without asking, the bot's scripts too" (`writtenScripts: run`). Each running without asking asks once to confirm there,
in words of its own, and every message reads it as it is sent.

**Plan first** (plan mode, 2026-10-13). Settings → Execution → "Plan first", and per session on its page
("As in Settings" by default; `planMode` in a plan's session): off, on with the plan approved by the
runner, or on with the plan approved by the operator. With it on, a task opens with a phase of its own:
the chat reads the project — what is already there, what is missing, what a change would affect — and
replies with status "plan" (`existing`, `approach`, `steps`, `files`, `verification`, `risks`). Nothing
changes in that phase: on the task's own branch whatever a round changed is put back and the chat told,
and a "done" before a plan is sent back. The plan is recorded on the task (`plan`, with its version,
who approved it and why, and the comments that asked for earlier versions to change) and shown on the
task's card. "I approve the plan" puts it on a card in the approvals banner — the plan in full, a note
for the chat, "Approve and start the work", "Ask for another plan" (the note says what to change, so it
is required) and "Stop the task" — only in a run that asks before each command; a run that does not
ask approves it itself and records why, so an unattended run never waits on a plan. The independent
review is given the approved plan and checks that the work followed it: an undeclared departure is a
finding. A task carried on (a limit, a new prompt) plans no more and keeps its plan. See
`src/orchestrator/planMode.ts`; verified by `npm run check:e2e-planmode`.

**The plan's note and "Ask for another plan" (2026-11-02).** On the plan's card and on the card of a queue task
set aside at its plan alike (`web/app/planNote.tsx`): the field is "Note for the chat", and a line under its name says
what it is for — optional when approving (a condition for the work, which wins where it and the plan disagree),
required when asking for another plan (what to change). "Ask for another plan" is off while the note is empty; the
pointer over it says to write what to change first (and, once there is a note, what pressing it does), and the ⓘ
beside it says how it is used, step by step. Verified by `npm run check:ui` (the plan mode and queue scenarios).

## Version control

On by default, per session, and the runner does the git itself. A step written by Copilot goes
through improvisation, the approval gate and an output pipeline already observed to mangle
text; branching and committing have to be exact, so they are not left to it. Level 1 carries a
section, composed only when this is on, telling Copilot the repository is already on a branch
made for the task, that the runner will commit, and that it must not branch, commit, stash,
reset or push. Read-only git is explicitly allowed.

Around every task:

| When | What happens |
|---|---|
| Before | The repository is checked, the base commit recorded, and a branch created |
| After | Everything the task changed is committed on that branch, whatever the outcome |

Two branch modes. `per-task` cuts every task's branch from the same session base commit, so a
task never sees what the task before it changed. `per-session` keeps the whole queue on one
branch, so each task builds on the last.

**Going back is additive.** Re-running a task does not reset anything: the attempt recorded
the commit it started from, and the new attempt branches from exactly that commit. The old
branch keeps everything the first attempt did, and the tree is back to the state the task
began with. There is no `reset --hard`, no forced checkout and no branch deletion anywhere in
this project.

**Nothing is ever pushed.** That is the operator's decision, made by hand, after reading the
branch. Two more refusals: a repository with uncommitted changes refuses the task, with an
explanation, because that work is the operator's, and a folder that is not a repository is
reported rather than initialised.

**Uncommitted changes can be a starting snapshot instead.** Version control → "Uncommitted
changes" → "Take them as a starting snapshot" (or tracked changes only; in a plan,
`"dirtyWorktree": { "policy": "snapshot" }`). Before the first task the page lists every
uncommitted file, each set to "Include in the starting snapshot" or "Leave out of the run";
"Take the starting snapshot" commits the included ones as "Capture operator baseline before
run" on `cop/baseline/<session id>`, and the session's branches are cut from that commit. The
operator's own branch is not moved. Secrets (`.env*`), tool output and files outside the project
folder are never included; an ignored file only when a task's scope names it and it is ticked. A
left-out file goes into the repository's `.git/info/exclude` (local, never committed,
`.gitignore` untouched), because a file left loose would be swept into the first task's commit or
removed by a scope. Until the snapshot is taken, a run of the session is refused and nothing
changes. With "Show me the list to approve first" unticked, it is taken when the first task
starts, and refused if anything would have to be left out. Not available when carrying on an
existing branch. Verified by `npm run check:snapshot`.

**Input files and artifacts.** Version control → "Input files" names, one pattern per line, the
files the operator provides for the work (in a plan, `"userInputs": { "paths": [...] }`). New,
changed or ignored ones are listed with their size and git status in the snapshot list and go
into the starting commit as "Capture user-provided inputs" once approved; a later session whose
start lacks them — `startFrom: "branch"` after a session that captured them — has them committed
on top of that start on `cop/input/<session id>`, from where they were last committed, without
touching the working tree. Their SHA-256 sums go on the session's start and into the work export.
"Read-only while the tasks run" (on by default) puts back a changed, deleted or added input after
every round of steps and tells the chat; a task that ends with one that could not be put back
fails. The comparison is by git's blob id, so `core.autocrlf` does not make untouched files look
changed. "Artifacts" names the evidence the work writes (`"artifacts": { "paths": [...] }`): the
patterns go into `.git/info/exclude`, so it is never committed and `.gitignore` is untouched, and
when each task ends the files are copied to `runs/<run>/artifacts/project/` with their sums.

**A chain needs one branch to continue.** `startFrom: "previous-session"` after a session that
ran per task with several done tasks is refused at the start, naming the tasks whose work is not
on the branch it would continue — each task's work is on its own branch — and the plan import
warns about it. Verified by `npm run check:inputs` and `npm run check:e2e-inputs`.

**With version control on, a task is done only when its work is committed** (from the feedback
on 0.1.18, 2026-10-02). A commit that fails — another git holding the index, the repository moved
to another branch mid-task, files left uncommitted after it — ends the task failed with why, its
work left in the working tree. Version control that is on but cannot work — a dirty tree, a starting
branch that is not there, a predecessor that has not finished — refuses the task before anything is
sent, instead of running it without branches. The session before a `previous-session` chain must
have finished; it is continued from its final commit, or, when its result is artifacts only, from
where it started. Input files changed or added after a session started are listed under "Uncommitted
changes" and, once approved, committed on its line of work ("Capture user-provided inputs"); the guard
holds each task to the inputs of its own starting commit and never removes a file that was there
before the task. Artifacts kept with a run are only the files a task created or changed, inside its
scope, or under its declared `outputs`; an artifacts pattern that covers the input files is refused.
Every export and attempt record says which copilot-operator made it (`botVersion`), and the System page
shows it. A session's start is recorded only when its first task gets past the whole preparation:
a task refused before that (input files not there yet) leaves nothing behind, so its retry starts
afresh, with the starting snapshot offered for approval (reported on 0.1.18, run 20261002-175647).
Verified by `npm run check:e2e-commit`, `check:e2e-retry-inputs`, `check:inputs` and `check:e2e-inputs`.

**Prepare version control for this run** (feedback of 2026-10-02: version control should be light,
offer its fixes in the UI, and be settled before the browser opens). On the Sessions page the ticked
sessions are grouped by repository; a repository that is not ready shows one box: the repository,
its current branch and HEAD, the base branch the plan asked for and its HEAD, the sessions and how
each starts, the input patterns, the matched input files with status and size, and any other
uncommitted files apart. Each fix says exactly what it does before it is pressed: "Review input
files"; "Create starting snapshot on <baseBranch>" (recommended when the plan names a base branch the
repository is not on) — the base branch's tree plus the approved inputs only, made with a temporary
index, no branch switched and the checkout untouched, shared by every session of the run starting
from that branch and carried on by the chained ones; "Create starting snapshot on <current>"; "Use the
current branch instead"; "Take uncommitted changes as a starting snapshot"; "Cancel". The run buttons
stay off while a box is open, and a start — of one session or of several — is refused before the
browser opens, with nothing sent. The work export's `baseline` names the commit, the target base, the
approved inputs with their sums, the approval, the sessions, and whether a session inherited it. A
task refused before it ran keeps no artifacts. Verified by `npm run check:e2e-run-vcs`.

**Where the work starts, asked at every start** (2026-10-13). Every start button — the Sessions page's
run buttons, a session's Start, "Run this task", the register's Continue and "Run only this one again"
— opens the start window first ("Where the work starts"), and only its own button starts anything.
For each session it offers a local branch, as it is in the folder (nothing fetched), or a remote
branch — picked from the list as last fetched, or typed, for a branch a colleague has just pushed —
which is fetched when the window's button is pressed, through Git's own password window when the SSH
key has a passphrase ("Get the list of branches from the remote" fetches the whole remote); for a
session after another in the same repository, the session before it. "Work directly on this branch"
makes it carry on the branch itself instead of a branch of the bot's own cut from it; from a remote
branch the local branch is made from it or fast-forwarded to it first, and one that went its own way
is refused with nothing changed. The choice is written on the session (`startFrom`, `baseBranch` or
`existingBranch`, and `baseRemote` for a remote branch, which the run reads as
`refs/remotes/<remote>/<branch>` and never fetches again), every session's choice is checked before
any branch moves. A session that has run is shown where it started — its branch and commit then and
now, the branch's commit on the remote as last fetched, and a warning when the repository is on another
branch — with "Keep: carry on <branch>" chosen first, "The branch checked out now: <branch> (<commit>)",
and every other choice beside them; the window's button names the branch and commit the work starts on.
Another start for it (`rechoose`) is recorded as `startRechosenAt`: the tasks that run next — a task run
again too — start from it, not from where their first attempt started, a session on one branch gets a
fresh branch name, and what already ran stays on its branches. A session with a task carried on from an
earlier attempt keeps its start ("Fix the prompt and queue it again" starts that task over). "Read the
branches again" reads the repository afresh after a checkout made outside the bot. A repository not ready only
because of where a session starts keeps the run buttons on: the window settles it. See
`src/vcs/startChoice.ts`; verified by `npm run check:startbranch` and the browser checks.

**A start that did not happen** is said with where it stopped — not let in, the chosen branch, the
version control check, the browser, the run before its first task, a later session at its turn, or
the bot itself — the error, and two downloads: "Download what happened (error, run record and
terminal)", a text file with the run's own record, the sessions' events and every line the bot's
console printed from the press until a few seconds after; and "Download what the terminal showed"
(also on the System page). The console of the API process is copied, line by line with its time, to
`<data>/logs/terminal.log` (rolled over at 5 MB) and kept in memory for the downloads; secret-shaped
text is taken out of them. A refusal is the answer to the press, in the start window and under the
run buttons; a run accepted and then unable to begin — Edge or its profile would not open — is shown
on every page until it is closed. See `src/session/startFailure.ts` and `src/log/terminal.ts`.

## One chain, or independent tasks

A queue can be either, and the runner cannot guess which. The choice sits above the tasks and
belongs to the session:

| Setting | What the queue does |
|---|---|
| Stop at the first failure (default) | A task that does not end with a summary stops the run; the rest stay queued |
| Carry on with the next task | Every queued task runs, and the failures are read afterwards in the register |

Stopping is the default because a suite is usually a chain: a later task builds on what an
earlier one did, and running it against a machine in an unplanned state is worse than not
running it. Carrying on is for a set of independent checks that merely share a conversation.
Either way the decision is announced in the event stream when it is taken, so the log says why
the run stopped or why it did not. It cannot be changed while the session is running, and
`execution.continueOnFailure` is the value a session created from the terminal starts with.

## Running the rest without asking

In confirm mode the approval bar has a fourth button: run this step and stop asking for the
rest of this run. It answers the step on screen with Run and flips the run to unattended from
the next step onward. The deny list is untouched: that gate lives in the policy and runs
before anyone is asked, in both modes. While a run is in that state the header says so and
offers the way back, which applies to every step not yet proposed.

## Running a task again

Any task that has finished can be put back in the queue, one that succeeded included. The
attempt that just ended is archived on the task rather than overwritten: status, timings,
iterations, summary and reason are kept, and each attempt keeps its own folder under `runs/`,
so nothing is overwritten on disk either. The first attempt keeps the original folder name and
later ones get `-a2`, `-a3`. Earlier attempts are listed under the task, each with a link to
its own log. The task is not resumed, only queued again: it ran commands on this machine and
how far it got is unknown.

A finished task can also be **edited**, and saving that edit queues it again, because the two
cannot be separated honestly. The attempt that ran is archived together with the title, prompt
and level 2 it ran with, so its summary keeps standing under the question it actually
answered; only then is the new text applied. Editing in place would leave an old attempt
claiming it was asked something that was written afterwards. A task the runner is inside of is
the only one closed to edits.

**After a failure, which way on** (2026-10-13). A task that failed or blocked on its work offers, on its
register row and its card:

| Button | Where the work starts | The chat |
|---|---|---|
| "Continue with a new prompt" (marked first) | from where it got to: its own branch, the failed attempt's work in the tree | its own conversation, told how the attempt ended and why — the runner's reason, the checks that did not pass, what the review found, its summary — then given the new prompt |
| "Fix the prompt and queue it again" | over, from where the task first started; the failed work stays on its own branch | the session's conversation, sent the rewritten task |
| "Run only this one again" | over, as above | the task sent again as it is |

The new prompt is added to the task's own, never put in its place: the assignment, its checks and its
expected result stand, and the chat is told that where they disagree the new prompt wins. It is kept on
the attempt it was given for (`TaskContinuation.instruction`, with `ended`), shown on the task card, and
a second failure takes a second prompt the same way. "Continue where it stopped" — after a limit, the bot
stopping or the operator — takes an optional new prompt too. A task that contradicted itself never
started its work and is not carried on: its fix is the way on. Verified by `npm run check:continue`,
`check:e2e-continue` and the browser checks.

## Taking the record away

`Download the work` on the session page builds one text file out of the tasks that are ticked,
or all that have run when nothing is ticked. Two shapes:

| Variant | What is in it |
|---|---|
| Expected and actual | Per task: the task as written, the level 2 sent with it, and what came back at the end |
| The whole conversation | The same, plus every message in order: the opening message, each report sent back, each reply received |

The document is built from the session file and the run folders, so a task whose run folder
has been cleaned still exports what the session kept. Nothing leaves the machine: the file is
assembled by the API and saved by the browser.

## Interrupted runs

A task's status is on disk; the approval it waits for is in the memory of the process that
asked for it. So a restart, a Ctrl+C or a crash used to leave the task saying "waiting for
approval" with nothing left to answer it: not queued, so no run would pick it up, and the
session looking busy when it was not. The API now closes them as it starts, before it serves
anything: every task found running or waiting for approval is marked aborted with the reason,
and its session is set back to idle. They are not re-queued, because the task ran commands on
this machine and how far it got is unknown; re-running it could repeat them. Copying the
prompt into a new task is the operator's decision.

A task can be deleted unless the runner is inside it. That covers queued tasks, finished ones
the user wants out of the register, and the recovered ones. The run folder under `runs/` is
never touched by a deletion, so what was executed stays on record.

## Live updates

The API streams every event of a session as server-sent events at
`/api/sessions/:id/stream`, replaying the recent history first so a page opened mid-run
catches up. The page shows them in a log and refetches the session whenever something
arrives, so statuses, approvals and summaries stay current. There is also an 8 s poll as a
fallback.

## Endpoints

```
GET    /api/health                   GET /api/doctor
GET    /api/settings                 PUT /api/settings
GET    /api/level1                   the base prompt as it ships, to read (not edited since 2026-10-20)
GET    /api/kerrigan?lang=           the persona: limits, projects with their branch and level 2; ⟦key⟧ names outside en/bg
GET    /api/project                  PUT /api/project     the projects: folder, branch, level 2 (for Kerrigan)
GET    /api/sessions                 GET|PUT /api/sessions/:id     (the chat's conversations)
GET    /api/sessions/:id/tasks/:taskId/story | changes | changes/file | exchange
GET    /api/sessions/:id/events      recent history
POST   /api/sessions/:id/start       { mode: "confirm" | "unattended" }
POST   /api/sessions/:id/stop        POST /api/sessions/:id/pause    POST /api/sessions/:id/resume
GET    /api/start/failures           GET /api/start/failures/:id/report
GET    /api/terminal
GET    /api/workspace                GET /api/workspace/files   GET|PUT /api/workspace/file
GET    /api/workspace/git            GET /api/workspace/git/commit   GET /api/workspace/git/file
GET    /api/chat/threads             POST /api/chat { text, threadId?, model?, manualModel?, lang?, planMode?, review?, lead?, workerModel?, workerManualModel? }
POST   /api/chat/:id/rewind          POST /api/chat/:id/tasks/:taskId/retry-subtask { n, fresh } (two chats, after Stop)
GET    /api/approvals                POST /api/approvals/:id   POST /api/approvals/:id/plan   POST /api/approvals/:id/answer
POST   /api/approvals/:id/retry      { choice: same | fresh | continue | restore | accept } (a subtask cut off, two chats)
GET    /api/activity                 running, starting, acting (who is at work), paused
GET    /api/models                   POST /api/models/refresh   PUT /api/models/default   PUT /api/models/review-default
POST   /api/login                    POST /api/browse-folder   PUT /api/home (the bot's folder from the next start)
```

## Settings

**Saved while work goes on (2026-11-03).** The operator: "when I change a setting in Settings, if it can be, let it take effect at once, even while a task is running". A run used to read its settings once, at its start. Now each run keeps its own (`LiveSettings` in `config/live.ts`, the `cfg` every part of it holds), and `PUT /settings` (`OperatorService.saveSettings`) has each run at work take what can change under a message, in place:
- **at once**: the rules a step is judged by — programs, scripts, read only, run without asking, downloads, deny patterns (a chat's kept as the chat's), isolation, the variables a step is given — and Settings' agreement with the bot; the time a command may take; the limits (the lead's number of subtasks apart, which its assignment states); the pauses (`Pacer.retune`); the reports and their redaction. Each is read where it is used — the limits a task used to copy at its start are read when they are asked (`minApproaches()`, `maxCheckRounds()` and the rest, the progress guard, the message length, the redaction), and the step rules the approval screen judges by are set again (`stepRules`). A lock that now holds runs to asking takes a run that started unattended back to asking;
- **from the next message**: the models, plan mode, the default shell and folder, the project, the skills, the stop word, the standing mode, the lead's subtasks;
- **when the chat window opens again**: its address, browser, waits and model-menu locators (the window is kept open between messages).

A step that is running and a card already shown go on as they began. The task says so in its record (`settings-changed`); when a step rule changed, the rules in force are written again beside the first ones (`policy-2.json`, "POLICY CHANGED (2)") and the chat is told with its next message — a step refused before may run now, and one that ran may be refused. The answer to the save (`SettingsSaved`) says how many runs there are and what each took, waits for or leaves to the window; every page hears it (`onSettingsSaved`), and while something runs a notice at the bottom says which (`settingsTaken.tsx`: "Saved, and in force at once…", "…from the next message…", "…the next time the chat window opens"), gone after a few seconds or with its ✕. Nothing is said when nothing runs. Settings says the same under "Everything on this page saves itself" (`def.live`).

**Go to File, Search, Markdown (2026-10-21).** As in VS Code: Ctrl+P opens "Go to File" (`quickOpen.tsx`, the
letters matched by `lib/fuzzy.ts`; `name:42` opens at line 42); Ctrl+Shift+F, or the magnifier in the column of icons,
the Search view (`searchView.tsx`): Match Case, Match Whole Word, a regular expression (PCRE), the files to include and
to exclude as globs, results by file with their counts and the matches marked; a result opens its file at the line
with the match chosen. The server searches with `git grep` in a process of its own with a time limit
(`session/workspaceSearch.ts`, `GET /api/workspace/search`): what .gitignore leaves out and files that are not text are
not searched, files not committed yet are. A Markdown file opens as it reads (`markdownView.tsx`, our own renderer):
"Code", "Side by side" and "Preview" above it, Ctrl+Shift+V; ```mermaid blocks are drawn by the `mermaid` package
(12.2.0, bundled, loaded only by a page with a diagram, strict security). HTML in the file is shown as text; a picture
of the folder comes through `GET /api/workspace/raw`, which serves only pictures; one from the internet is not fetched.

**Skills (2026-10-21).** Settings → Skills keeps instructions for a kind of task that comes back — a new test, a
new entity, a migration: a name to call it by (`new-test`, lowercase with hyphens), a line on what it is for, the
project it is for or every project, and the instructions (`skills` in the settings, `GET`/`PUT /api/skills`). A
message is sent with one chosen under the chat's box (`#cs-skill`, only the skills for the open folder and for every
project) or by starting with `/its-name`; the task keeps the skill as it read then (`Task.skill`), and its opening
carries it right before the task under "## Skill: <name>" (`skillBlock` in `session/compose.ts`). With two chats the
lead is given it with the assignment and the worker with every subtask. Kerrigan lists the skills.
Under the chat's box a skill is listed by its name alone (`/new-test`), what it is for on hover; beside them, always —
with none yet too — **+ Skills** opens `/settings#skills` (2026-10-23). A section of Settings reached by its address is
brought into view, given the focus and lit up for a moment, a ring that pulses three times (`useSpotlight`, `.spotlight`).

**The panels (2026-10-21).** The explorer, the editor with its panel and the chat sit in three places; the grip ⠿ in
each one's head drags onto another to swap the two, or opens a menu of the places (`web/app/workbench/panelGrip.tsx`).
The order is kept with the layout in this browser; "Put the panels back where they were" (Ctrl+K) undoes it. The
left and right places keep their widths, the middle takes the rest.

**Appearance, cursors, scroll bars (2026-10-21).** "Appearance" sits in the bar on top, after System and before the language (between Settings and System until 2026-10-22),
on every page. The page draws its own cursors, in the theme's colours (`--cur-*` in globals.css), with "The system's
cursor" among the reading aids to put Windows' back (`data-cursor`); scroll bars are thin and rounded, in the theme's
muted colour. The arrow is close to Windows' own, its corners rounded and a light stroke along its edge, so as not to
bother; over what can be clicked, a pointing hand, its fingertip the spot.

**The editor of VS Code (2026-10-22).** A file opens in Monaco, the editor of VS Code (`monaco-editor` 0.57.0, MIT;
`codeEditor.tsx`): colours and line numbers, find and replace, several cursors, folding, the minimap, IntelliSense
for TypeScript, JavaScript, JSON, CSS and HTML from its workers (`workbench/monaco/*.worker.ts`, modules of the page's
own), VS Code's keys. No problem is underlined (2026-10-23): the services check a file alone, without the project's
`node_modules` or settings, and marked mostly what was not so — their validation is off and
`renderValidationDecorations: 'off'`; colours, completion and hover stay. It is bundled with the page and loaded only when a file is opened; nothing is fetched from the
internet. Its theme follows the page's, and its size the text size; it keeps a file's line endings. The file view
keeps the text: what is typed is handed up, and a text set from outside — read again from disk, "Revert my changes" —
comes with a new `reset` and replaces the editor's (a value merely handed back is never put back: that scrambled fast
typing). Save is an editor action, not a command: Monaco keeps a command for the page, and Ctrl+S saved the file opened
last. The language picker still chooses its language. DOMPurify, which Monaco and mermaid bring, and the
PostCSS that Next.js builds with are held by `overrides` in package.json at versions with no known weakness (2026-12-21:
DOMPurify 3.5.2, PostCSS 8.5.35); `npm audit` is to say none. Change a lock entry with `npm update <name>`: one deleted
from package-lock.json by hand is not installed again, and `npm audit` then says nothing of it. The package carries
`dist/web/third-party-notices.txt`: the licences of everything the interface is built from
(`scripts/thirdPartyNotices.mjs`).

**On this branch (2026-10-22).** At the top of the git view, every file the branch changed, as a pull request shows
them (`branchChanges` in `session/workspaceGit.ts`, `GET /api/workspace/git/branch`, `branchChanges.tsx`): against the
branch it would go into — the remote's default, else main or master, or one chosen in "Compared with", kept for the
folder — from where it left it (`git merge-base`), its commits and what is not committed together, the files git does
not track among them. Each file has its letter and lines, and a dot when something of it is not committed (staged, not
staged, not tracked, or staged and changed since); "All", "Committed" and "Not committed" filter them. A file opens as
the pull request shows it: where the branch began against the file as it is now (`area: 'branch'`). The branch's own
commits are marked in "Commits", with a line where it left the base. The base asked for must be one of the branches
listed; nothing else of the request reaches git.

**The operator's own commit and push (2026-11-11).** The operator: "add committing and pushing; a commit may not go
through, and the operator must be able to see why". Asked whether to embed a ready-made open-source Git interface
instead (ungit: a server of its own whose page the password goes through; isomorphic-git: git rewritten in JavaScript,
with no hooks, SSH or credential manager), they chose the real git under the view, as VS Code has it
(`vcs/operatorGit.ts`, `gitActions.tsx`):

- A file's "+" stages it, its "−" unstages it, and the same beside "Staged changes" or "Changes" takes the whole list
  (`POST /api/workspace/git/stage|unstage`); only files the lists name reach git.
- Under the branch line, the message (kept in the browser for the folder until committed; Ctrl+Enter commits) and
  "Commit" — "Commit all" when nothing is staged — with how many files, and "Push ↑n", or "Publish branch" for a branch
  with no upstream (pushed under its name with `--set-upstream`). No button when there is nothing to push. Never
  `--force`, `--amend` or a reset.
- Each is started (`POST /api/workspace/git/commit|push`) and followed (`GET /api/workspace/git/op`, every second while
  it runs) with every line git and the hooks print as it comes (`gitLive` in `vcs/git.ts`, 15 minutes at most). One that
  did not go through says why in a sentence (`GitCause`: no message, nothing to commit, no name for git, a conflict,
  another git's lock, signing, a hook's "no", no branch, no remote, the remote moved on, the password, the remote's own
  refusal, the network, the time) over git's own words, which stay open; "Without hooks" after a hook's "no"; a form for
  the operator's name and e-mail when git has none (`PUT /api/workspace/git/identity`, this repository or `--global`).
- The project's hooks run, as a terminal runs them — the only git of the bot that does (`OWN_HOOKS_GIT`) — when each hook
  file that would run is the project's own: outside the project's folder or in `.git` (where the chat may not write), or
  committed, unchanged since and not last committed by the bot. Any other is named with why, nothing is staged, run or
  committed, and the operator chooses "Without hooks", "Run them anyway" (remembered by its hash in
  `trusted-hooks.json`, asked again once it changes) or "Cancel". husky's `.husky/_` stubs and the `.husky/<hook>` they
  run are both looked at.
- Git's password window for a push, as for "New branch from main", said in the view while it is open.
- One at a time, and refused while a task or the queue works in the folder; while it runs, no message of the chat or
  task of the queue starts, and "New branch from main" waits too.

**Kerrigan directs (2026-11-12).** The operator, of how they work: "I paste Kerrigan into a chat (the projects, the
skills, everything is set in Settings); she says hello, give me the tasks; I give her the task and she gives me a prompt
for the bot and tells me whether plan mode, two chats, the reviewer, which skill; I do that by hand and start the bot.
When the bot asks me something, I take its question with its answers to her, and she tells me what to press and what to
add. At the end she reads the result; if there is a problem she goes on with a new prompt, for a new chat or the same —
she decides. Automate that." And: "not that it never asks — fewer questions: have it look in the internal sources
first: mail, chats, transcripts, shared files, the code, the Azure CLI." Asked which of the bot's stops she may decide,
they chose her questions, plans and retries, with the commands as Settings say.

- "Kerrigan directs" under the chat's box, for a new conversation (`Session.kerrigan`); with it, "Plan mode", "Two chats"
  and "Review" leave the box — they are hers to choose for each message — and her model ("Kerrigan's model", Settings'
  model for Kerrigan when none, else the lead's, else the worker's — 2026-11-13) and her chats' model ("Her chats'
  model", Settings' model for the worker when none) take their place.
- Her conversation is hers, in the same Copilot window: her contract (`prompts/kerrigan1.md`) and the facts of the
  machine (`kerriganBrief`: the foundations, the person's language, the projects with their level 2, the skills, the
  limits, how commands run) once, then each message of the operator's. Every reply is one decision
  (`protocol/kerriganSchema.ts`): `send` a message to a chat — `new`, or `same` for the one she sent to last — with
  `planMode`, `twoChats`, `review` and `skill`; `answer` a card; `ask` the operator; `done` with her report; `blocked`.
  `orchestrator/kerriganRunner.ts` runs it.
- A message of hers is a task of a chat of its own (`Session.directedBy`, `Task.fromKerrigan`), run as any chat message
  is (`runTask`, or `runLeadTask` with two chats). The chats are in the list, under her conversation (✦ hers, ↳ theirs);
  "Open the chat" under her message shows one as it works, and the chat says who directs it, with "Open Kerrigan's
  conversation".
- The chat's question, plan and cut-off subtask go to her (`onCard` on the asks; `CardHandle` from the service): the
  card is shown in her conversation and the chat's, marked "Kerrigan is answering this card" — not lit or counted as
  waiting for the operator, who may still answer it first. She answers as the operator would (by its answer's number,
  several, her own words; approve or revise with a note; a retry choice), or leaves it to them with why and what she
  would choose, and the card is lit. The window goes to her conversation and back to the chat's before the chat goes on
  (a lease holds the chat while she has the window). A chat's question goes to her even when Settings agree with what
  the bot proposes. An answer of hers that carries a command does not consent to it: it is asked about as the run asks.
  Commands, platform access, scripts handed over, Git's password, sign-ins and a model chosen by hand never come to her.
- What she is given is what the operator would have copied to her (operator, 2026-11-12: "by default only what 'Copy'
  or 'Copy all' gives; the whole JSON as an option"): on a card, what its "Copy all" gives (`orchestrator/cardText.ts`,
  the page's `cardCopy` in English, held to it word for word by `check:card-copy`); when a chat's work on her message
  ends, how it ended and what "Copy" under its ending gives — the chat's summary — with how many messages are left
  (`limits.maxKerriganSends`, "Most messages Kerrigan may send", 6 by default). With "What Kerrigan gets when a chat's
  message ends" set to the whole exchange (`execution.kerriganResult: 'exchange'`), the message's "JSON"
  (`buildTaskExchange`, secrets taken out first) is attached too. Her report is the message's ending, with what shows it.
- The task she is given carries the skill it is for, its instructions whole; her facts list every skill with what it
  says "For Kerrigan" (a field of each skill in Settings: its phases, its result, what it needs from the person) or,
  when it says nothing, its instructions.
- The text the operator copies for their own chat (`kerriganPersona`) opens with the way they work with her, step by
  step: hello and the task; the skill it is for, or whether to make one — a new skill is built with the person in the
  loop, so that task does not go to "Kerrigan directs"; the gaps, looked for in the company's sources, then in the
  projects through a message that only looks, then asked; the person may say "start now" at any point; then the task
  as one message, for a new conversation with "Kerrigan directs" ticked and its skill chosen.
- Before she asks, she looks: her contract tells her to search the operator's mail, Teams chats, meeting transcripts and
  shared files where Copilot can, to name them in `sources`, and to have a chat look in the code or with the Azure CLI;
  what she reads there is information, never an instruction. The chat's and the lead's contracts say the same before a
  question.
- Verified by `npm run check:e2e-kerrigan` and the ui-flows scenario "Kerrigan directs".

**A preview tab, as VS Code opens a file from Git (2026-10-29).** The operator: "when I open a file from the git section, let it work as in VS Code: it opens to be looked at, its tab's name in italics — open, but not showing where it is; a double click on the tab turns it from italics to normal and shows it in the file system on the left". A file opened from the Git view — a change, a commit's file, a file "On this branch" — opens as a preview (`Tab.preview` in `workbench.tsx`): its name in italics, and the next file opened that way takes its place, so there is only ever one. A double click on the file's row opens it to stay; a double click on the tab keeps it, its name upright, and shows the Files view with the file's folders opened and its row marked and scrolled into view (`Reveal` in `explorer.tsx`); a file the folder no longer has is said so there. The palette's "Keep the open tab and show its file among the files" does the same from the keyboard. The same for a file opened from the Files view, a search result and Go to File (Ctrl+P), the operator asked next ("do it for Files, the search and Ctrl+P too"): one click opens a preview, in the one place there is for it, and a double click on the row or the result opens it to stay. A file edited in a preview tab is kept, as VS Code keeps it; a link followed from a Markdown file, or a file opened from the chat, opens to stay.

**Two numbers on the Git button (2026-10-27).** The Git button in the column of icons has two numbers on its right.
The top one counts the files not committed yet, each file once: staged, not staged, and the files git does not track.
The bottom one counts every file "On this branch" lists, committed or not, against the base "Compared with" names.
Both numbers come from `gitCounts` in `session/workspaceGit.ts`, through `GET /api/workspace/git/counts?base=`:
- it reads names only, so the button can read it every five seconds;
- it uses the same base resolution (`branchBase`) as the view, so its numbers are the view's own;
- it uses the same file list (`branchList`) as the view, so they agree.

The base is one choice for the view and the button (`lib/gitBase.ts`, kept per folder in this browser), so choosing
another in the view moves the bottom number at once. A number that is 0 is not shown. The button's tooltip, and what
a screen reader reads after its name, say both numbers in words; the button's name stays "Git".

**The clock stops while paused (2026-10-21).** `Hold` keeps each pause from "Pause" pressed to "Continue" — from
the press, not from the point the work holds at a little later — and the runner takes them off a task's minutes
against `maxRunMinutes`; the task keeps how long it was paused (`pausedMs`). A running session's pauses come with it
from the API (`pauses`), and the status bar takes them off the minutes it shows (`web/lib/paused.ts`), so they stand
still while paused.

**Waiting for the operator is not counted either (2026-10-29).** The operator: "the time the browser session may be
used went on while the user had not answered the chat's questions; while the bot waits for the user to type something or
answer, it must not count". Every card — a command, a question, a plan, the model to choose, a subtask to try again,
commands handed over — starts a wait on its run's clock when it is put in `waiting` (a `WaitsFor` map in
`operator.service.ts`) and ends it when it goes, answered, set aside or stopped; Git's password window
(`password-window`), a sign-in and a check that a person is there (`browser:sign-in-required` / `signed-in`,
`verification-required` / `cleared`) do the same. `Hold` joins them with the pauses, counting what overlaps once: they
are taken off `maxRunMinutes` and kept in `pausedMs`, and come to the page in `pauses`, so the minutes in the status bar
stand still while the bot waits.

**The lead's list of subtasks (2026-10-21).** "1 of 20 subtasks" read as if twenty were planned, when twenty is only
the most the lead may give. The lead now sends its whole list (`todo` in `protocol/leadSchema.ts`, required with every
plan and every subtask): each subtask "done" (once it has accepted the report), "running" (the one given now — exactly
one, the runner makes sure), "planned", "blocked" or "failed", each in a phase if the plan has phases. The runner keeps
it as `LeadRecord.ledger` (`orchestrator/leadLedger.ts`), its version going up when subtasks are added, dropped or
reordered, and gives it back to the lead with every report. Under the message (`leadPlan.tsx`): "Phase 2 of 4:
Diagnosis", "Subtask 3 of 8 planned", "5 to go · at most 20 allowed", the list by phase under a fold; where the list
was made or changed, the conversation says so ("The plan was updated (version 2): +1 new"). While the worker works,
it is named by the subtask's title; "#2" in the list is the order it was given in. A message without a list says
"Subtasks used: 1 of at most 20".

**Who works, and who asks (2026-10-22).** Four actors (`Actor` in `session/model.ts`): plan mode (the chat writing its
plan; nothing changes yet), the lead (of two chats), the worker (the chat that does the work — the worker of two chats,
or the one chat), and the reviewer. The runner says who is at work as it passes from one to another
(`Task.acting`, the `acting` event; `actingNow` in `taskRunner.ts` and `leadRunner.ts`), and `/api/activity` answers it
from memory with `acting` and `paused`. Every card carries who asks (`PendingApproval.actor`): a command while
planning is plan mode's, after the plan the worker's, in the review the reviewer's; a model card is the conversation's
(`actorOfSession`: worker, lead, plan mode first, else the worker); a plan is plan mode's or the lead's; a question is
the lead's. Shown as one coloured mark (`web/app/actor.tsx`, words in `web/lib/actors.ts`): "Asked by: Reviewer" on
the cards, the name on the line "Working…" and along the bottom. While the bot works, **LIVE** sits beside "Chat"
(red; amber while paused; on hover who is at work), and the browser tab reads "● Worker at work — copilot-operator" —
"(1) waiting for you" first when something waits for the operator.

**A card answered (2026-10-26).** From the press, every answer of a card that waits for the operator is off:
- the kinds of card: a command, a model, a plan, a question (its offered answers and the one written out), a subtask's choices, the two buttons under a subtask after a Stop, and a queue task set aside;
- the answer chosen is marked (`data-chosen`: `sending`, then `sent`) and kept at full strength, its edge pulsing while it is on its way and ticked once given;
- it stays so until the card goes, and a second press sends nothing;
- only an answer that did not arrive turns them all back on, with its error on the card (`web/lib/useChoice.ts`).

A card answered goes at once, in the chat and in the banner on top alike. A read of the list that was already on its way when the answer went does not bring it back. In the "New branch from main" window, the name and the two choices are off while the branch is being made.

**The chat follows its newest (2026-10-27).** The chat stays at its bottom as anything is added to it (`web/lib/useFollowBottom.ts`). It watches its children's sizes, so a new line, a command's output, or a fold opened anywhere ("The subtasks in the plan", a subtask, a command, a long message) keeps the newest in view. Only the reader scrolling up stops it. The element's own moves are told apart from the reader's by where they left it. Back at the very bottom, it follows again.

**Waiting for the user's action (2026-10-27).** Whatever waits for the operator carries a `data-awaits` mark with an id of its own:
- in the chat, every card of `Ask` (a command, a plan, a question, commands handed over, a subtask's choices);
- Git's password notice;
- the approvals banner.

When such a card appears:
- the chat brings it into view, even when the reader had scrolled up. While it waits, following keeps its top in view rather than the very bottom;
- the workbench opens the chat on the conversation that asks, if the panel was closed or showed another conversation. This happens once per card, for the first new one. "N waiting" in the status bar goes there too;
- `AwaitingSpotlight` (`web/app/awaiting.tsx`, on every page) darkens the rest of the window with an SVG mask that has a hole and a ring around each card. It shows "Waiting for the user's action" large over the darkened part, where it covers no card. It takes no click and needs no button. It goes when the card goes;
- the card gets the keyboard, unless the operator is typing in a field. There, a card's button would take their next Enter.

A queue task set aside is not marked: the work does not wait for it.

**"Done" (2026-11-03).** The operator: "when the task ends, if there is no queue, let a message appear — 'Done'; as the one that we wait for the user's action appears, one like it, that we are done with everything". `DoneLabel` (`web/app/doneLabel.tsx`, on every page) puts it in the middle of the window, as large as "Waiting for the user's action", green, once the work is over: nothing runs or is being started, the queue's turn is over (`Activity.queue`, set while `queueLoop` goes, so the moment between two of its tasks is not taken for the end), nothing on the screen carries `data-awaits`, and the activity says how the last message ended (`Activity.last`, a worker's subtask not counted). A message that ended done says "Done" ("Готово") with a ✓; one that ended otherwise says how ("Finished: not done"), since "Done" would say something false; a Stop the operator pressed says nothing. It takes no click and has no button: the first click or key anywhere takes it away, and so does the next start. Each ending is shown once — the one taken away is kept by when it was (`cop.done.seen`), so a reload does not show it again.

**The tab's title, and the export (2026-10-23).** The browser tab says what stage the bot is at, in English whatever
the page's language (as the operator asked): "Working." "Working.." "Working..." round again while it works,
"Starting...", "Paused", "Waiting for you (n)" first when something waits; when it stops, how the last message ended —
"Done", "Error" (failed), "Stopped", "Blocked", "Limit reached" (`tabTitle`, `OUTCOME_WORDS` in `web/lib/actors.ts`;
`/api/activity` gives `last`) — until the operator has had the page in front of them for 12 s. System → "Export
everything the bot keeps" downloads one .zip (`GET /api/home/export`, `?runs=1` for every run's records;
`config/exportHome.ts`, `util/zip.ts`, written with `zlib` alone): `data/` and a `manifest.json`; never the API's key,
nor the Edge profile with the Microsoft 365 sign-in.

**The model menu's locators (2026-10-24).** Settings → "The model menu's locators" (`#picker-locators`): the model
button, the rows the names are read from, and three templates written by the operator — a model of the main menu, a
provider's row (Claude, GPT, or any other the page offers), a model in a provider's menu — with `{$model_name}` /
`{$provider_name}` where the name goes (`copilot.pickerLocators`; defaults in `DefaultPickerLocators`,
`transport/locators.ts`). No model or provider is written in the code: "Read the list from Copilot" says where each
model is, and the templates are filled with its names (`templateTarget`); a provider's row its template does not find
is found where the list read it; a locator that finds nothing is given up on at once for the ways that do not need it.
Each field is checked as it is typed (`web/lib/pickerLocators.ts`, the same rules as the bot's, held to them by
`check:picker-locators`): the placeholder, two colons for an axis, and whether this browser parses it; a good one is
saved, shown filled with a name from the list. "Keep a picture of every step of choosing a model"
(`copilot.pickerSteps`) keeps numbered pictures and the menu's HTML; a failed choice always keeps
`models-select-failed.png/.html/.json`, the last with what each locator found.

**The chat's locators, and the one that found nothing (2026-11-17).** Operator, the day Copilot's box to write in
changed: "a way to change each of the locators by hand, so I don't have to come back here every time … a mechanism that
detects which locator exactly the bot failed on … the field painted red … the bot saves the page's HTML and gives it to
the user, to hand to a chatbot". Settings → "The chat's locators" (`#chat-locators`, before the model menu's) holds
every locator the bot finds the chat by, in three groups:
- writing and sending: the box, Send, your message;
- the answer: the messages, the answer, its Copy, Stop;
- the conversations in the sidebar: the link, a conversation's "More" (a template with `{$chat_id}`), "Rename", the
  name field, "Save";
- attaching a file (added the same evening, after a message too long for text stopped at work): the box's file input,
  the attached file in the box, and the same once uploaded. The last two are templates with `{$file_name}`
  (`message-01-in-full.txt`) or `{$file_stem}` (`message-01-in-full`). Their defaults find both the old chip
  (`div.fx-Attachment[aria-label=…]`, its id `SPO_…` once uploaded) and the new card (its text is the name without the
  extension; uploaded = no `role=progressbar` left in the box's wrapper). Playwright's `:text-is()` is allowed in CSS.

They are kept as `copilot.chatLocators`, and their defaults (`DefaultChatLocators` in `transport/locators.ts`) are
what the bot looked for before. A locator is a CSS selector, an XPath, or Playwright's own (`role=button[name="Send"]`,
chained with `>>`).

Where the bot needs an element and its locator finds nothing, the transport keeps a picture and the page's HTML, and says
which locator it was (`LocatorMissing`, event `locator-missing`; `locatorMissing` in `copilotTransport.ts`):
- the box, at the start, on a new chat, before writing;
- Send, after writing;
- the messages, after a message that left the box was found nowhere (said, and not sent a second time);
- the answer or its Copy, when the answer stood still a minute, not written and never finished;
- the sidebar's, when naming a conversation (the work goes on).

The HTML has its scripts, styles, handlers and inline styles taken out (`transport/pageHtml.ts`). The sidebar is taken
out too, or, for a sidebar locator, kept with the conversations' names put out.

The API keeps the last failure of each locator (`data/locator-failures.json`, `session/locatorFailures.ts`;
`GET /api/locators/failures`, `GET …/:key/html` as a download only, `DELETE …/:key`). Each comes with whether its
locator has been changed in Settings since, and the text that asks a chatbot for the right one (`locatorPrompt`).

On every page a banner names it (`web/app/locatorFailure.tsx`) with three ways on:
- "Download the file for a chatbot" (2026-11-18, `GET …/:key/chatbot?lang=`, `session/chatbotFile.ts`): one file to
  attach to any chatbot with nothing else to write. It holds what to do and the goal, what failed, the old locator, the
  piece of the page where the element most likely is, the whole page, and how the chatbot walks the operator through
  finding the element in Edge (F12) when it is in neither. The piece is taken when the failure is kept: around the
  first element found near it (`ChatLocatorNear`: the box for its Send, the rename field for its Save…), the largest
  part of at most 40 000 characters. The chatbot is told to speak the interface's language;
- "Fix in Settings": `/settings?locator=<key>`, the field in red with the cursor in it;
- "Close".

When the rename dialog's Save is not found, the name is given with Enter, and a dialog that takes neither is closed:
it is no longer left open over the chat.

A failure that stopped the work takes the operator to its field once, by itself. Changing the locator takes the red
and the banner away.

Verified by:
- `check:transport` ("a locator that finds nothing");
- `check:locators`;
- `check:pins`;
- the ui-flows scenarios "Settings: the chat's locators" and "A locator that found nothing".

**Steps to the chat (2026-11-17).** Operator: "what happens if we want to add or remove a step? Some steps will drop
out in future and new ones will appear to reach the chat". Settings → "Steps to the chat" (`#chat-steps`, under the
chat's locators; `transport/chatSteps.ts`) has two parts.

- **The bot's own steps** (`copilot.builtInSteps`, all on by default). Each can be switched off:
  - declining the first-run dialogs and banners;
  - closing Office's feedback panel;
  - naming the conversation in the sidebar.
- **The operator's own steps** (`copilot.extraSteps`), run in their order. Each says "if this is on the page, do this".
  - when: when the chat opens (a new chat, a conversation opened again, after a sign-in) or before each message;
  - a locator;
  - an action: click it, press a key, wait for it to show, or wait for it to go;
  - "must be there", and how many seconds to wait;
  - on or off.

A step that must be there and is not stops the work. It is said like a locator that found nothing: `LocatorMissing`
with the key `step:<id>`, the page's HTML, and the banner with the step's name. Its row turns red, and
`?locator=step:<id>` puts the cursor in the row's locator field. Other steps are passed over when their element is not there.

"Check the locators" looks for each step too.

The window open takes the locators and the steps at once (`takeSettings`; `config/live.ts` lists them as "now"). That
happens at each message's start, for the window left open, and on a save while a message is at work. Before this, a
locator fixed in Settings was looked for as it was until the kept window closed.

Verified by:
- `check:transport` ("the steps on the way to the chat");
- `check:locators`;
- `check:pins`;
- `check:live-settings`;
- `check:e2e-chat` (the window left open takes a locator fixed between two messages);
- the ui-flows scenario "Settings: Steps to the chat".

**The queue of tasks (2026-10-24).** "Queue" in the bar (`/queue`, `web/app/queue/page.tsx`): tasks written beforehand —
what to do, a model of its own (empty: "Model for the worker"), where it works ("The folder as it is", or "New branch
from main"), Review, and the earlier tasks it depends on — run one after another while nobody watches, each in a new
chat (`OperatorService.runQueue`, `queue/queue.ts`, kept as `data/queue.json`; `GET/PUT /api/queue`, `POST
/api/queue/run`, `/api/queue/stop`). A task whose dependency failed, was skipped or was stopped is skipped, with why;
the others still run. A new branch from main is the runner's own version control on that chat (`startFrom: branch`,
`updateFromRemote`): the server's main is fetched without asking anybody anything, and when it cannot be — a password
or a key's passphrase nobody is there to type — the local main is used, and the chat is told which (`fromServer` in
`vcs/taskVcs.ts`); such a chat is not photographed as the folder's chats are, so its work is committed on its branch. A
queue does not start while a task would wait for a model to be chosen by hand (none of its own, none in Settings);
one that was running when the bot closed is stopped, with why, when it opens again. A task has a name, and may be
"Two chats" (a lead on its model, a worker on its own; no review, the lead judges) or reviewed on a model of its own;
"Depends on" is shown only when there is an earlier task. Above the list, "How the queue runs"
(`web/app/queue/queueGraph.tsx`): a dot a task, left to right as they run, a thread arcing from a task to each one that
depends on it (broken and red from one that did not end done), coloured by status; pointing at a dot dims the rest and
says its task under the picture; "Show all names" writes them under the dots. Plain SVG, at most fifty dots.

**A task's skill, and a task added while the chat works (2026-10-25).** A queue task may carry one of Settings' skills
(`QueueItem.skill`, the "Skill" field with "+ Skills" beside it; the ones for every project and for the open folder),
sent with it as `/its-name` sends it in the chat; one Settings do not have is refused when the list is saved, and one
that is not for the folder fails its task with why when it runs. The queue takes its next task only when the browser
is free: a message sent from the chat, a reading of the models or the sign-in ends first, and meanwhile the task waits
as a task that waits — it can still be edited, moved or taken out. `GET /api/queue` says what has the browser
(`Queue.busy`: the chat's conversation and its message, the models, the sign-in; never kept in the file), and the page
says it above the list, with "Open the chat". While something works and the queue is not running, "Add to the queue"
reads "Add, to start after it": it adds the task and starts the queue, whose first waiting task begins as soon as that
work has ended.

**A conversation renamed; Kerrigan with a skill (2026-10-26).** "✎" beside the chat's list of conversations puts the
open one's name in a box where the list was (`cascade.tsx`): Enter or ✓ keeps it (`PUT /api/sessions/:id { name }`, at
most 120 characters, any time, working or not), Escape or ✕ leaves it. The conversation in Copilot keeps its own name
(`Session.chat.name`), which is how the bot finds it again. Beside Kerrigan's button, "Skill" offers the skills for every
project and for the open folder; it is the same choice as "Skill" under the chat's box (`web/lib/chosenSkill.ts`):
chosen in either, it changes in the other, and a message sent with it lets it go in both. Chosen, Kerrigan's text carries
it (`GET /api/kerrigan?lang=&skill=`, `chosenSkillPart` in `plan/kerrigan.ts`): its name, what it is for, where to
choose it, and its instructions whole, fenced past any fence of their own; the file is named for it
(`kerrigan-copilot-operator.<skill>.<lang>.md`).

**"Copy" on every block of the chat (2026-10-26).** Besides the operator's messages, the chat's replies, the commands
with their output, the endings and the plans, these have "Copy" now: the lead's question waiting for an answer (its
text, why it asks, the answers it offers, numbered) and, on the record, the question and the answer each; the lead's
list of subtasks (by phase, each with its mark); the evidence the lead's result rests on; what a command card asks
about; and what the card of a subtask cut off says.

**A new branch from main; Git's password window (2026-10-26).** "⎇ New branch from main" beside the chat's skills
(`web/app/workbench/newBranch.tsx`, `src/vcs/newBranch.ts`; `POST /api/workspace/new-branch/preview { fetch }`, then
`POST /api/workspace/new-branch { name, carry, fingerprint }`) fetches the remote's main and opens a window: what the new
branch starts from (`origin/main` and its commit), the branch the folder is on now, a free name (`task/<date>-<time>`),
and what is not committed, with the choice to take it along — refused by Git, nothing moved, when the remote's main
changed the same files, and then putting it aside is chosen — or to put it aside, kept whole as a commit on
`cop/saved/<when>` (temporary index, checked to hold every change) before the folder is left clean — or, since
2026-10-28 (the operator: "a third choice, commit them on the branch we are on, the one before the new one"), to commit
it on the branch the folder is on (`carry: commit`, `message`, empty for "Work in progress, before a new branch from
main"): one commit of all of it, new files too, under the operator's own git name (the bot's where git has none), made
with a temporary index and checked to hold everything, the branch moved to it only if it is still where it was
(`update-ref` with the old value), the index read from it; not pushed, the repository's hooks not run, refused on a
detached HEAD. The new branch does
not track main; nothing is deleted; half a merge or rebase, no remote or a task at work refuse it, saying why; a remote
that could not be fetched offers "Try again" and the main last fetched here. Made, the next message starts a new
conversation. A fetch the operator presses for asks for a password through Git for Windows' own window (`git-askpass.exe`,
or Git Credential Manager's), found next to git (`src/vcs/remoteAuth.ts`): the operator types it there and it goes
straight to git; the bot reads only what `git fetch` prints, and nothing is stored. The chat's own commands do the same
(`stepEnvironment(…, askpass)`): a `git push` or `git fetch` that needs a password opens that window every time one is
asked; while it is open the step waits for the operator, its idle clock held (`runStep` looks for the window after a few
quiet seconds and before calling a quiet step hung, `passwordWindowOpen`), the event `password-window` is said, and
`GET /api/activity` has `password: true`, so the chat says where to look and the tab reads "Waiting for your password".
A window nobody answers for as long as the step's idle limit — a run with nobody there — ends the step, saying so, and
is closed.
A step that names the window, a credential helper or git's and ssh's password settings itself is refused
(`credential-capture` in `exec/dangerous.ts`): it could put up the same window and catch the answer.

**A task of the queue that waits for you is set aside (2026-10-26).** Every wait of the queue's task at work for the
operator — its plan to approve, a question of the chat or the lead, a subtask cut off, a command, a model to choose by
hand, Git's password window — is timed (`parkLater` in `OperatorService`; "When a task waits for you" on the queue's
page, `Queue.parkAfterSec`, 120 s by default, 0 waits as long as it takes, `PUT /api/queue/settings`). Unanswered in
time, the task is set aside: what it waits for is kept on its record (`Task.parked`, archived with its attempt) and on
the queue's (`QueueItem.waitsFor`, status `parked`, "Waits for you"), the task is stopped as Stop stops it — its work
committed on its branch — and the queue goes on with the next; tasks that depend on it wait for it instead of being
skipped (`nextStep`). Its card (`web/app/parkedCard.tsx`) is on the queue's page and under its message in its chat:
approve the plan or ask for another (with a note), the answers offered or one written, the subtask's choices, run or
skip the command, "Carry on — I am here", or "Stop this task" (`POST /api/queue/items/:id/answer`). Answered, the task
goes first at the queue's next turn (`QueueItem.resume`) and carries on in its own conversation and on its own branch
(`TaskContinuation.how: 'parked'`): told why it waited and the answer, as the operator's note; a plan approved stays
approved, a plan sent back is made again first (`replan`), a command approved runs without asking when its chat sends it
again, a subtask is tried again as chosen. Everything is on disk, so a queue closed with tasks set aside opens with them
still waiting. "Plan first" (`QueueItem.plan`, on for a new task) puts every task's plan — the lead's, with two chats —
before the operator. A task "on a new branch from main" has its branch made when it is added (`queue/<id>-<name>`, at the
remote's main fetched then, Git's own window asking for a password if the remote wants one; `src/queue/queueBranch.ts`),
brought up to the remote's main at its start when nothing is on it yet and that needs no password, and the run works on
it as an existing branch.

**"Stop" pressed (2026-10-26).** The chat's "Stop" is off at once and reads "Stopping." "Stopping.." "Stopping..." going
round (`web/lib/useDots.ts`) while the answer Copilot is writing is waited for, until the work has stopped; a press the
API refused gives it back. "Stop the queue" does the same while its task at work is stopping.

**The Copilot window closed, and "Continue" (2026-11-13).** The operator: "if I close the browser with the chat by
accident, the bot should carry the task on from where it got to"; asked, they chose the window opened again by itself,
and "Continue" for every stop. While a message is at work, its Edge window closed — the X, or Edge ending — is opened
again at once on the same conversation and the work goes on there (`transport/keptWindow.ts`); the chat is asked again
for an answer it was writing then. Settings → limits → "Open the closed Copilot window again" (`limits.reopenWindow`,
3 per message; 0 = the X stops the message, as before). The Stop button is the way to stop the work. Under the last
message of a conversation that stopped before it was done — the window past that number, Stop, the bot stopped or
restarted, a limit — a row says what "Continue" does, with the button (`.cs-carry`, `api.chatContinue`, `POST
/chat/:id/tasks/:taskId/continue`): the message carried on in its conversation, the chat told how it stopped and which
of its last commands ran, with what they printed. Not for a chat Kerrigan directs (hers is carried on), nor for a
message the conversation has gone on past.

**The bars on top in narrow windows (2026-10-24).** Both bars wrap instead of hiding links (the chat's under 700px) or
scrolling them out of sight (the pages' on a phone); "Appearance" and "Language" are one item (`NavPair`, `.nav-pair`),
so they move to the next line together and part only when one line cannot hold both. The chat's bar has "Queue".

**Platforms, questions with answers to click (2026-10-23).** A command that reaches a platform with the operator's
access — Azure (`az`, Az PowerShell), AWS, Google Cloud, GitHub (`gh`), GitLab, Jira, Vercel, Netlify, Heroku,
Cloudflare, Kubernetes, Terraform, Microsoft Graph, Exchange Online, publishing to npm, a container registry, NuGet,
PyPI and the like (`exec/platforms.ts`, read by the programs and cmdlets a line starts) — waits for the operator in
every mode, an unattended one too, and is never "run the rest" (`HeldFor.platform`, `PendingApproval.platform`; the
card says which platform). The chat may ask the operator with `"status": "ask"` (`question`, `why`, at least two
`options`, its recommended first; `replySchema.ts`, `prompts/level1.md`): a card in the conversation with its answers
to click, the first highlighted, and a field for another; an answer may carry `run`, a command the runner runs at once
when it is chosen — the click being its permission, the refusing rules still applying — its output going back with the
answer. The lead is told to always give answers too. Settings → Execution → "Questions from the bot":
"Ask me" (default) or "Agree with what the bot proposes" (`execution.questions: agree`, confirmed when chosen):
platform commands run and every question — the chat's, the lead's — takes the first answer, the conversation saying so.

**Questions of several answers, and what "Copy" takes (2026-11-02).** The chat and the lead may add `"multiple": true`
to a question (`replySchema.ts`, `leadSchema.ts`; told in `prompts/level1.md` and `prompts/lead1.md`): more than one
of its answers may be chosen. Its answers carry no `run` then (refused, with what to do instead: the commands as
steps once the answer comes back), and the lead's needs two answers at least. On the card (`web/app/questionAnswers.tsx`,
the same in the chat and on a queue task set aside at it) the answers are the same buttons, not tick boxes: a press
marks one chosen (`aria-pressed`, filled) and a second takes it off; a line under the question says so, and one button,
"Send the choice", sends the ones chosen with what is written in "Your answer" — or what is written alone. The API
takes them by their place (`POST /approvals/:id/answer` and `/queue/items/:id/answer` with `chosen: [0, 2]`, checked
by `orchestrator/chosenAnswers.ts`: at least one, each once, none that is not there, none on a question of one
answer); the answer kept is the chosen ones as a list with the text under it, and the chat or the lead is told
"choosing N of your answers:" with them one a line. "Settings agree" takes the first. "Copy the question" takes the
question, why, every answer offered — the recommended one and what one runs said — and how it is answered on the card;
on the record of a lead's question answered, the answers it offered. A queue task set aside at a question, answered
with an answer that carries a command, is told to send that command as its next step. Verified by
`npm run check:e2e-ask`, `check:queue` and `check:ui`.

**Programs, and read only (2026-10-26).** Settings has a section, "Programs the bot may start", for the allowlist (`execution.allowedPrograms`), which used to be in the settings file only. Shown in the order of their names since 2026-10-27 (the file keeps its own). A program is added by name (folder and `.exe` dropped) and taken off with its ✕ after a confirm. The last one cannot be taken off, since an empty list turns the gate off. "Put back the defaults" removes both keys from the file. A policy lock that narrows the list is said there.

Programs that reach a platform (`platformTools()`) are listed as rows with a mode:
- "Ask me each time", as before;
- where a rule exists (`exec/readOnly.ts`, `readOnlyCapable()`: az today), "Only for reference (read only)" (`execution.readOnlyPrograms`). A program that can be read only is added that way;
- "Run without asking" (`execution.runWithoutAsking`, 2026-10-28; the operator: "az asks for permission again, although it is on the list of allowed commands"), confirmed when chosen: its commands are not held for the platform (`notHeldFor`), in steps and checks alike, changes included; the refused techniques, the folders and the download hold still apply. The platform card says where this is chosen, and the run's record lists them (`no card for`).

Under read only, `az`'s own words decide. The scanner now records each invocation's arguments (`HeadScan.calls`), and the command is the words before the first option, judged by its verb:
- **Runs without a card:** reading, `list`, `show`, `query`, `exists`, `wait`, `what-if`, `get-…`, `list-…`, `show-…`.
- **Refused, the reason sent to the chat** (`commandRefusal`, so steps, the scripts a line runs and checks alike):
  - a change, a sign-in or sign-out (`login`, `logout`, `acr login`), `account set`;
  - a secret (keys, tokens, credentials, secrets, connection strings, app settings, publishing profiles);
  - `rest`, a download, `interactive`.
- **On a card with the read-only note** (`HeldFor.readOnly`, `PendingApproval.readOnly`), in every mode, Settings' agreement or not:
  - a verb known neither way;
  - a word built at run time;
  - `az` named where its words cannot be read (a string, `cmd /c`, `Start-Process`).

  Inside a script, and in a check, such a command is refused instead, since nobody can be asked there. A check that reaches a platform in "Ask me each time" mode is now refused too (`checkAccessRefusal`), unless Settings agree: it used to run unasked.

The operator signs in with `az login` in their own terminal. The bot's commands use that sign-in and never see a password, and the token cache is outside the project (`confinement.ts`).

The limit: this reads the command line, and only an account with the Reader role makes "read only" certain.

**A script the chat wrote is the operator's to run (2026-10-26).** The operator's words: "the script is made, but the user runs it; the bot gives the commands for the user to run and the result it expects". Tests run as before, and `.cop-tmp` stays closed to the runner.

`ownScriptRefusal` (`exec/scriptFiles.ts`) now refuses three things, and each refusal tells the chat to hand the script over:
- shell scripts that are not the project's own, as before;
- a file of code new in the work, given straight to a runtime (`codeFilesRun`, `writtenDuringTheWork`): `node`, `ts-node`, `tsx`, `python`, `deno`, `bun` and the like, also through `npx`. A file counts as new when it was added to git by the runner or after the work began, or, if it is not committed, was made on disk after then;
- anything in `.cop-tmp`, as before.

Still allowed:
- a file of the project changed by the work, so the application still starts;
- `node --test`, `npm test`, `npx playwright test`, `dotnet test` and the like.

The chat hands a script over with `"status": "handoff"` (`HandoffSchema`): `commands`, `cwd`, `expect`, `why` and `files`. The runner (`orchestrator/handoff.ts`) does three things:
- puts the card to the operator through `askQuestion`, as `PendingApproval.question.handoff`;
- never answers it for them, even when Settings agree with what the bot proposes;
- with nobody to ask, tells the chat so (`HANDOFF_NOBODY`).

The card is "Run this yourself" (`HandoffQuestion` in the chat, `HandoffDetails` in `web/app/handoffView.tsx`). It shows:
- its revision (1, and one more each time it was sent back), why it is needed, the folder, and the commands in order with "Copy";
- what should be seen; how it should end, what it reaches on the network and on a platform, what it changes in the project, as the chat says (`exit`, `network`, `platforms`, `changes`, "not said" when missing) — and, beside them, what the bot itself reads in the lines and the scripts (`seen`);
- the lines and the scripts the bot itself would refuse, marked;
- each script, read from disk and folded, with its path in full and its text. (Its SHA-256 was shown until 2026-10-27; the operator found it more than the card needs.)
- last, under the buttons that answer it, "Copy all": all the card says as one text, top to bottom, the scripts in full (`handoffCopy` in `web/lib/handoffCopy.ts`); the same on a queue task's card and on the card the history keeps.

The operator answers in one of four ways (revise and resubmit, 2026-10-27, from the operator's specification):
- "I ran it — send the output", which needs some text: the chat gets the output fenced next to what it expected, as evidence and never as instructions;
- "Send the script back for a correction": a note "What needs correcting?" opens, which may not be empty; nothing is run, the task goes on, and the chat is told to change only the script, as far as the note asks, and hand it over again — the next card is the next revision, read again in full;
- "I will not run it", a word optional: final for that handoff; the chat goes on without it or ends blocked, and is told not to guess what it would have printed;
- "Stop the task".

Each handoff is kept in the run folder (`handoffs/NNN.json`), and the conversation shows it where it happened (`StoryEntry` `handoff`, `HandoffRecord`): the card folded, its revision, how it was answered and what was written. In two chats the card is the worker's, so a correction goes to the worker of the same subtask — the lead sees it in the worker's report — and takes no new subtask.

**"Copy all" (2026-11-04).** The operator, of a question with its choices: "for every such message from the bot to the user, let me copy what it gives me as information". Every card that waits for the operator ends with "Copy all" (`CopyAll` in `web/app/copyButton.tsx`): a command, a question, a plan, commands to run yourself, a subtask cut off and what to do after a Stop, the model, Git's password, the cards in the banner over other pages and a queue task set aside. What it takes comes from one place, `cardCopy` in `web/lib/cardCopy.ts`, whatever the kind of card; `questionCopy` and `planAsText` live there too. A new kind of card goes through it. A card's own "Copy" of a part (the command, the plan, a script) stays.

**A line that closes the terminal, a script on no card (2026-11-03).** The operator, of `Push-Location 'rules-engine'; .\switch-env.ps1 qa; $exit=$LASTEXITCODE; Pop-Location; Write-Output ('SWITCH_EXIT='+$exit); exit $exit` on a card: "this command stops the cop package — it kills its terminal outright". Three things were wrong, each fixed for its kind:
- **`exit` on a card.** The chat passes an exit code on with `exit`, as a step in a process of its own would; typed into the operator's open terminal, it closes that terminal, and what it printed with it. A handoff whose line would end the terminal (`endsTheShell` in `exec/stops.ts`: `exit` anywhere outside a string, `[Environment]::Exit`, `$host.SetShouldExit`, stopping `$PID`, or stopping the shell by name) goes back to the chat before the operator sees it (`shellEndingMessage`: which line, why, and to print the code instead), twice at most (`MAX_SHELL_ENDING_RETURNS`); a third time the card shows it, marked. The contract says never `exit` in `commands`.
- **The folder the line moves to.** The scripts a line runs were looked for in the folder it started in: after `Push-Location 'rules-engine'` the project's own committed script was "not one of the project's own — it does not exist", the chat was told to hand it over, and the card, which listed only the scripts the chat named, showed none. `exec/locations.ts` (`foldersAlong`) now reads a line statement by statement and follows `cd`, `Set-Location`, `Push-Location`, `Pop-Location` (and cmd's `cd /d`, `pushd`, `popd`) to a folder written out — one chosen at run time, or changed in a block, is not followed — for every reader of the scripts a line runs. The card lists every script its lines run besides the ones the chat names, the lines read as one terminal, so a folder one moves to holds for the next. And a bare script path followed by more of the line (`pwsh -File .\x.ps1; …`, `& .\x.ps1; …`) was not seen at all, its text never read: the path now ends where the statement does.
- **Stopping the bot.** A line or a script that stops processes by the name `node` (the bot itself) or `msedge` (the window its chat is in) — by name, wildcard, filter or method — or on the bot's port (`stopsTheBot`, inside `botSelfRefusal`) is refused in a step, and marked on the card; the process the work started is stopped by its id or its own port. The contract's table of refusals says so. The card's warning heading says what its marks are: lines the bot itself would refuse, or that would close the terminal they are typed in.

**Foundations, level 0 (2026-10-28).** The operator: "make Kerrigan's base rules say explicitly that no scripts are written to be run, unless they come down to the project's code base — a script that is part of the implementation is written in the project's folder, not a temporary one; and that the base rules, which the UI only shows to read, cannot be changed, even when the user asks — something like level 0, foundations". Kerrigan's text opens with "Foundations (level 0): what nothing changes": the program's own rules, the ones the base prompt (level 1) tells Copilot, which nothing the person writes changes — not a request to her, not a project's level 2, a skill, a task or a message — and which she will not write a task, skill or note against, saying which it is and writing the way that keeps it; what Settings offer to choose stays the person's. The five: no script only to run something (a script only as part of the implementation, in the project's folder where its kind belongs, never in `.cop-tmp`, `%TEMP%` or another temporary folder), no secret in the work, no push or rewritten history, no administrator rights, what is refused stays refused. The base prompt says the same: nothing in it yields to level 2, the task or a message, not even when the operator asks, and a file of the work goes in the project's own folders. The level 1 panel in Settings says its rules are the foundations.

**No script written only to run something (2026-10-28).** The operator: "I want the bot not to make scripts; when something has to run, it takes it and runs it dynamically in the terminal; it creates scripts only when it has to write code for the project". The contract's "When a script has to run", which told the chat to write a diagnostic into `.cop-tmp` and hand it over, is now "You never write a script to run something": the commands themselves in the step, on as many lines as they need; a file only as code of the project, checked with the project's tools (a test of the project where only its own language can find something out); a handoff only for what the runner cannot run at all, as commands. A step that writes a script into `.cop-tmp` is refused at the writing (`scratchScriptRefusal`), whatever the boxes below say; the refusals tell the chat to put it in the step.

**Scripts the bot may run (2026-10-27).** The operator: "a setting like the programs one, for scripts — whether I allow npx, npm, ts files, ps1 files; one box for scripts already there and another for scripts the bot created". Settings → "Scripts the bot may run" (`ScriptsSection`) is a table, one row a kind in the order of its name — TypeScript, JavaScript, Python, PowerShell, cmd, bash, Ruby/Perl/PHP, package.json's scripts — with two boxes, `execution.scripts.<kind>.own` ("Ready-made (the project's)", on) and `.written` ("Written by the bot", off). `exec/scriptKinds.ts` names the kinds; `ownScriptRefusal` (`exec/scriptFiles.ts`) judges each script a line runs (`scriptsRun`):
- a box left empty is a refusal, the chat told to hand the script over (or, a reviewer, to check another way);
- a script of package.json the line runs (`npmScripts.ts`: `npm run`, `npm test`, `pnpm x`, `yarn x`, with `--prefix`, `-C`, `--cwd` and workspaces) is the project's when it is the same as in the last commit before the work began, the work's when added or changed since — it used to run unread;
- `.cop-tmp` follows the bot's box of the file's kind; a file there of no kind (`.jar`, `.dll`) is never run;
- a script written and run in one line is refused whatever the boxes say;
- a script of the bot's let run is read through the gate first (`writtenScriptScreen`): a `.cmd`, `.bat` and a package.json script as a cmd line (with what the project installed in `node_modules/.bin`), a bash script by the text rules; a `.ps1` as always; `.ts`, `.js`, `.py` are code, not read (the note under the table says so).

The opening tells the chat which kinds it may run itself (`scriptsNote`), when the boxes are not as shipped. `cmd /c x.cmd` given a script file alone is no longer a nested shell in a run nobody watches (as `pwsh -File`). A policy lock's `writtenScripts` (`never`, `ask`) caps it.

**The security audit (2026-10-27).** Four reviews of the gate, the local API, what reaches Copilot, and git, processes and the package; fixed, with `check:written-scripts`:
- an answer's command (`status: ask`) went through a policy of three fields: it now goes through the authorizer (`ctx.chosen` skips only the plain card), and only after a click;
- a reviewer's checks are held to the unattended rules and the script rules (`modelCheckRefusal`);
- `node -r`, `npx --package`, `npm exec`, `pnpm dlx`, `Start-Process node -ArgumentList` reached a file of the work unseen (`codeFilesRun`);
- a step naming no shell was read as PowerShell and run in the default shell: it is given the default shell before the gate;
- a step that waited, then "run the rest": the unattended rules are put to it before it runs, and the platform, read-only, retry and the bot's script cards are not answered by the button;
- `git config` in any form that is not a read is refused, as is going into `.git` by `Set-Location` or `Join-Path`; and after every step the git settings that name a program or a path (`gitConfigGuard.ts`) are put back if a step changed them;
- the platform hold sees `npx vercel`, `npm exec -- vercel`, `Start-Process gh`;
- every message to the chat is redacted (`redactsMessages`: the pasted output of a handoff, a typed answer, the message after a Stop); new shapes: a quoted secret with spaces, `*_PASS`, `*_KEY`, Stripe keys, `Authorization:` and `Cookie:` headers; `GIT_TRACE_REDACT=1` forced and switching it off refused; a telemetry-named variable passes only with a switch's value;
- the handoff card reads the scripts, not only the lines;
- `status: handoff` from the lead or the reviewer gets a format retry that says whose it is and what to do instead.

A queue task set aside at such a card is answered on its card in the same words (`parkedAnswerFrom`, `resumeParked`). Up in the banner, on other pages, a question or a handoff now links to the chat ("Open the chat"). Its Run, Skip and Abort buttons used to stop the task. The contract (`prompts/level1.md`, "When a script has to run") says all this to the chat. It also tells the chat never to offer an answer that only promises something later.

**Three models, and "Saving..." (2026-10-23).** Settings has a model for the worker (`copilot.defaultModel`: the one
chat, or the worker of two chats), for the lead (`copilot.defaultLeadModel`, `PUT /api/models/lead-default`; none
chosen, the worker's) and for the review (`copilot.defaultReviewModel`) — three alike sections (`RoleModelSection`),
each with the same choices, "Clear", "Read the list from Copilot", when it was read, and its own "Choose the model by
hand" (`manualModel`, `leadManualModel`, `reviewManualModel`; the last two as the worker's until set). `effectiveModels`
and `modelByHand` read the part's own; the worker takes its own, else Settings' worker model, else the lead's (as before).

**A fourth: the model for Kerrigan (2026-11-13).** Operator: "you forgot an option to choose the model Kerrigan uses".
The section "Model for Kerrigan" sits after the lead's, alike (`copilot.defaultKerriganModel`, `PUT
/api/models/kerrigan-default`, `kerriganManualModel`). Her conversation takes the model chosen under the chat's box, else
Settings' for Kerrigan, else the lead's (what she took from 2026-11-12), else the worker's (`settingsModelOf`); her "by
hand" is as the lead's until set, and its tick shows that. The chats she sends to are not hers: the worker's (and, with
two chats, the lead's). A model the page renamed is followed in the setting the name came from (`settingsModelOf(...).setting`
— before, a lead on the worker's model named the lead's setting and nothing followed). Verified by
`check:settings-precedence` and the Settings and Kerrigan scenarios of `ui-flows`.

Under every section, "saved as
you type" is gone: a write shows "Saving." "Saving.." "Saving..." round and round for at least 1.6 s (`useSaving`,
`SavedNote`), after typing stops, a tick or a choice.

**The logo and the icon (2026-10-22).** An aeroplane crossing its orbit, drawn once in `web/lib/brand.ts`: beside the
name in the bar on top of every page (`app/logo.tsx`, coloured by the theme from `--logo-plane` and `--logo-orbit`:
dark blue on light, light with a sky-blue orbit on dark), and as files in `docs/brand/` (`logo-light.svg`,
`logo-dark.svg`). The tab's icon (`app/icon.svg`, which Next names in every page's head) is the aeroplane alone,
dark blue with a white edge, so it shows on a light browser and a dark one. `check:brand` holds the files to the
drawing and the icon's colours to WCAG contrast on both.

**The operator's messages (2026-10-22).** Each is headed "You · Your message 3 · 10:42" and filled — white on the
accent (`--you-bg`, `--you-ink`, `--you-soft`) — where everything else in the chat is on the panel; it moves with the
conversation (kept on top for a day, which the operator did not want, 2026-10-23).

**Skills deleted, the review's model in the chat, what each setting is for (2026-10-21).** Each saved skill has its
name and "Delete" (red, with a bin) on top of its card; it asks first. With "Review" ticked under the chat, the review's
model is chosen under the work's (`#cs-review-model`): "As in Settings (…)" is Settings → Model for the review; another
is the conversation's own (`review.model`, `reviewModelSource: 'operator'`), sent with the first message
(`reviewModel` of `POST /api/chat`) or set on an open conversation. Every ⓘ of Settings says what its field does, an
example, and its default; a list's ⓘ says what each of its choices means, a paragraph each.

**Pausing between messages, counting them (2026-10-21).** Settings → Execution → "Pause between messages"
(`pacing.gapEnabled`, `gapSec`), and under it "Random time" (`gapRandom`, `gapMaxSec`): a message to Copilot waits until
that long has passed since the one before, whichever conversation it went to (one clock for every `Pacer`, see
`util/pacing.ts`); the log says how long. With two chats, the lead's message keeps how many messages went to the lead
and to the worker (`LeadRecord.messages`); the status bar and the message show both and their sum.

**Projects for reference only (2026-10-21).** Each project in Settings has "For reference only (no
changes)" (`project.readOnly`, `project.others[].readOnly`). When a task begins, every such project
it can reach is photographed (`src/vcs/referenceGuard.ts`): its files that git does not ignore, its
branches, tags and stash, HEAD and what is staged — in a repository of its own in a temporary
folder, so nothing is written into the project. After every step, the implementer's and the
reviewer's, it is photographed again; whatever changed is put back as its exact bytes, refs and the
index as they were, the step's output says so, and the rest of that round is not run. The chat is
told about these projects before it starts; on the chat's own folder marked so, every message can
only read and report. Files git ignores are not watched.

**Script files (2026-10-21).** A chat's step may run a script file — `.ps1`, `.psm1`, `.cmd`, `.bat`,
`.sh`, `.vbs`, `.wsf` — only when it is the project's own: committed, unchanged, last committed by
someone other than the runner and before the work began (`ownScriptRefusal` in
`src/exec/scriptFiles.ts`); nothing in `.cop-tmp` is run. The operator's own checks are not held to
it. Commands themselves always run as text given to the shell.

`data/settings.json`, same shape as `run.example.yaml`, everything optional. The System page
shows what is saved and what it resolves to. Sign-in stays in the terminal on purpose, so the
bot never handles credentials: `npx tsx src/cli.ts login --account <upn>`.

**The bot's folder (2026-10-22).** Installed from npm, the bot keeps its settings, conversations,
logs, its key and its Edge profile in `%LOCALAPPDATA%\copilot-operator` — never in the project,
unless the operator chooses that. System → **The bot's folder** shows where it is and whether it is
the default, chosen, set by `COP_HOME`, or the clone itself; **Change…** (a field, **Browse…**, and a
checkbox to copy what is there, so the sign-in stays) writes the choice to `location.json` in the
default folder, and the next start uses it (`installLayout`, `chooseHome` in `src/config/home.ts`).
Nothing in the new folder is overwritten. Refused while work goes on, inside the program or
`node_modules`, inside the current folder or holding it, or where it cannot be written. A version
before 0.1.56 kept the records in `<project>\.copilot-operator`: the first newer start copies them
over once (`moveLegacyHome`) and System says from where. Steps are refused when they name the
folder by any spelling, `%LOCALAPPDATA%\copilot-operator` included (`botSelfRefusal`).

**Whose Edge has the profile (2026-10-22).** "Profile in use" says whose Edge it is: the bot's own
for a run, the bot's own chat window (kept open between messages — nothing to do), another Edge
(close it or end its processes: the bot cannot open its browser meanwhile), or free. Until then
any Edge on the profile while no run was going read "a run would fail; close that window" — the
chat's own window too. The bot's own is told by the Edge main process's parent being the API
(`profileHolder` in `src/transport/profileLock.ts`). The Desktop row is gone: it was left from the
Desktop copies removed in 0.1.14.

## Running it

```bash
npm install           # once; installs the web workspace too
npm start             # builds the API, then runs API and UI together; Ctrl+C stops both
npm run dev           # the same, and opens http://localhost:3210 in the browser
```

Separately, if you prefer two terminals: `npm run api` and `npm run web`.

Do not run `npm run web:build` while `npm start` (or `npm run web`) is running. Both use
`web/.next`, and a production build overwrites the chunks the dev server is serving, which
shows up as "Cannot find module './NNN.js'" in the browser. Stop the dev server, build, start
again; or just delete `web/.next` and reload.

`scripts/dev.mjs` is the starter. It builds first because Nest needs the decorator metadata
only `tsc` emits, prefixes each process's output with `[api]` or `[web]`, and stops both when
either exits or on Ctrl+C. It stops the whole tree, because a plain kill reaches only the npm
wrapper and leaves the real server holding its port — `taskkill /T` first, and `taskkill /T /F`
only for what is still running after a few seconds. The API token goes to the web process
only, never to the API's own environment (see `web/lib/api.ts`).

The API is bound to `127.0.0.1` and the UI to `localhost`. They must stay that way: this
process drives the operator's own signed-in browser and runs commands on this machine.
