# Working on copilot-operator

For whoever changes the code: running it from a clone, the checks, how it is put together, releasing. To use the program,
see the [README](../README.md).

## Working on it from a clone

```bash
npm install                                          # root and the web workspace
npx tsx src/cli.ts login --account you@tenant.org    # sign in once; the Edge profile is reused
npx tsx src/cli.ts doctor                            # check the machine
```

A pull, a merge or a switch of branch leaves `node_modules` as it was; when what it brought in
names a package that is not installed, or another version of one, `npm start` and the package build
(`npm pack`, `npm publish`) say which and stop before building anything: `npm install` again.

The bot never types credentials. `login` opens Edge, waits for the chat to appear, checks
that the right account is signed in, and stores nothing but the browser profile.

## The web UI

```bash
npm start        # builds the API, then runs it and the UI together; Ctrl+C stops both
```

Then open http://localhost:3210. `npm run dev` does the same and opens the browser for you.
The two can also run separately: `npm run api` (NestJS on 127.0.0.1:4000) and `npm run web`
(Next.js on localhost:3210).

### Updating a clone that has been used

```bash
npm run update              # back up, pull, install, build
npm run update -- --check   # say what would happen, change nothing
```

**A pull cannot lose what you have entered.** Everything this program records lives in `data/`
(settings, conversations, skills, the queue, the model list) and `runs/` (every log and report of every task). Both are in `.gitignore`,
every write in `src/` goes to one of them, and git does not know they exist.

What a pull *can* do is refuse to start. `npm run update` deals with each reason in turn: it
copies `data/` to `data-backups/<timestamp>/` before touching anything, refuses to run while the
bot is (swapping the code under a run in flight is the one thing here that could really break
something), puts any local edits to tracked files into a named stash and tells you the command to
get them back, pulls **fast-forward only** so no merge is ever made on your behalf, and then
reinstalls and rebuilds — because a `dist/` older than its `src/` runs the previous version and
reports the previous version's bugs.

Run it with `--check` first if you want to see what it would do. When nothing has come in it
installs and builds nothing; `--rebuild` forces both. It uses `npm ci`, and only when the pull
actually moved a dependency: `npm install` may rewrite `package-lock.json`, and a rewritten
lockfile is a tracked file that differs from the commit — which is one of the phantom local
changes this is here to stop.

**`npm warn allow-scripts ... esbuild`** on a machine whose npm requires install scripts to be
approved is expected and usually harmless. esbuild gets its Windows binary from an optional
dependency (`@esbuild/win32-x64`), which installs without any script; the blocked `postinstall`
only revalidates it. Check with `npx tsx --version` — if that answers, `npm run check` will run.
If it does not, `npm approve-scripts esbuild` and install again.

If files looked modified that you never edited, that was line endings: two Windows machines, one
with `core.autocrlf` set and one without. `.gitattributes` settles it.

### One task from the terminal

```bash
cp run.example.yaml run.yaml                # then edit it
npx tsx src/cli.ts run run.yaml
```

`cop run` keeps its records beside the run.yaml and reads the base prompt from there, so it is for a clone. [`docs/testing.md`](testing.md)
is the first-time procedure of the first version (September 2026): kept as a record, not current instructions.

## Checks

```bash
npm run check          # the offline checks, one after another
npm run check:all      # the types, all of them, the interface and the package: about 75 minutes
npm run check:parallel # the same, several at a time: about half the time
```

`check:parallel` (`scripts/check-parallel.mjs`) runs 2 to 4 at a time (`-- --jobs N`), the slowest first by the
times of the last run, the few that use what the machine shares (the clipboard, processes, the profile lock) alone
after the others, and `check:release` last. A check that fails among the others is run again alone and said as
"failed under load": still a failure. Each check's output is kept in a file under the temp folder, named at the end
with the failures and the slowest ten. `-- --only e2e` runs only the checks whose name holds "e2e".

Each one prints what it exercised rather than asserting silently, so a failure is readable.

Two checks open the real Copilot and are run by hand only, seldom, with the bot stopped and its profile signed in:
`npm run check:live-models` and `npm run check:live-chat` (which leaves one chat in the history). When Copilot changes its page,
take the new HTML into `test/live-page.check.ts`, which holds the default locators to the page as it last was.

## Releasing a new version

```bash
npm version patch                 # updates package.json, commits, tags vX.Y.Z
git push origin main vX.Y.Z
npm pack                          # builds and packs; look at what is in it
npm publish copilot-operator-X.Y.Z.tgz
```

Today the package is published by hand, as above. `.github/workflows/publish.yml` is there to do it from the tag — types,
checks, build, publish through npm's Trusted Publishing, with provenance and no npm token stored — once GitHub Actions can run
on the repository; a tag whose version does not match `package.json` stops it before anything is built.

## How it is put together

| Piece | File | State |
|---|---|---|
| DOM locators for the Copilot web app | `src/transport/locators.ts` | captured from the live app |
| Command runner, dual timeouts, process-tree kill | `src/exec/runner.ts` | implemented, checked |
| Chat naming and reattach after re-login | `src/transport/chatSession.ts` | implemented, checked |
| The lead and the worker; Kerrigan directing | `src/orchestrator/leadRunner.ts`, `src/orchestrator/kerriganRunner.ts` | run live |
| Photographs of the folder, going back | `src/session/checkpoint.ts` | implemented, checked |
| Covering message for the results file | `src/protocol/reporter.ts` | implemented, checked |
| The bot's folder: default, chosen on System, moved out of the project once | `src/config/layout.ts`, `src/config/home.ts` | implemented, checked |
| Pacing, send cap, backoff | `src/util/pacing.ts` | implemented, checked |
| Playwright transport | `src/transport/copilotTransport.ts` | implemented; locators looked at live on 2026-12-15 |
| Reply parser and the JSON contract | `src/protocol/parser.ts`, `replySchema.ts` | implemented, checked |
| Report file, splitting, redaction | `src/exec/reportFile.ts` | implemented, checked |
| Deny list and the confirm gate | `src/exec/policy.ts` | implemented, checked |
| Config schema and loader | `src/config/schema.ts` | implemented |
| The loop, per task and per session | `src/orchestrator/taskRunner.ts` | run live end to end |
| Conversations, tasks, skills, the queue on disk | `src/session/` | implemented, checked |
| API | `src/api/` (NestJS) | implemented, exercised over HTTP |
| Web UI | `web/` (Next.js) | implemented |
| CLI | `src/cli.ts` | implemented |

Design and findings:

- [`docs/ui.md`](ui.md) — the web UI and the API: design notes by date; parts describe pages since removed
- [`docs/architecture.md`](architecture.md) — the whole design
- [`docs/locators-findings.md`](locators-findings.md) — what the live Copilot DOM looks like and why
- [`docs/tech-stack-research.md`](tech-stack-research.md) — why Playwright and not the alternatives
- [`docs/deferred.md`](deferred.md) — designed, argued and deliberately not built yet, with the reasoning kept

## What Kerrigan knows

Kerrigan (`src/plan/kerrigan.ts`) is the persona the home screen hands out, saved as a file or
copied, for a chat of the operator's own choosing: what copilot-operator is, how a task is best
written for its chat, and the names of the chat's controls, so it can say press "New chat" rather
than "start over". She is optional: the bot's chat does not need her. The names live in
`src/plan/systemGuide.ts`, and `test/guide.check.ts` pins every one of them to the interface's
own words (`web/lib/lang/`) in English and Bulgarian. Renaming a control in the interface therefore breaks that check by name, and a
new control the operator would ever be told to press has to be added to the guide as well, or the
persona does not know it exists. The same check reads the pages themselves, so a label that is
still in the dictionary but that nothing renders any more fails too, and it holds the labels
Kerrigan quotes in her own prose to the same standard.

She knows the whole program, not only how to write a task (2026-11-18): every screen of the guide is in her
text, the cards and notices shown on every page included, so the operator can just ask her how something works.
She also takes the file a locator's notice gives ("Download the file for a chatbot") and answers with the new
locator. She is given as a file to attach, not pasted: a chat's box refuses a text as long as hers; what is too detailed
for a helper stays out (`EVERY_PAGE_SKIP` in `kerrigan.ts`).
She carries the version and the settings of the moment she is taken, so she is taken again after an update.

## Notable findings

These cost real investigation and are worth knowing before touching the code.

- **Code blocks cannot be read from the DOM.** They are virtualized and interleave line
  numbers with the code. A valid JSON reply came back from `innerText` with a chunk missing.
  The message-level "Copy Response" button plus clipboard access is the only safe read.
- **Enter does not send.** The composer is a contenteditable span; the Send button must be
  clicked.
- **A message cannot be only an attachment.** Text is mandatory, so the covering message is
  part of the protocol rather than decoration.
- **Uploads go through the user's OneDrive.** The chat says so. A file has finished uploading when its
  chip shows no progress any more (the old page marked it with an `SPO_` id).
- **Copilot destroys `[name]:` in its own output.** `[math]::Round($x, 2)` reaches the
  runner as `:Round($x, 2)`, even inside a fenced code block, because `[label]:` is markdown
  for a link reference. `[pscustomobject]` and `[double]$x` survive, since the damage needs
  the colon. The prompts forbid that form and the runner refuses a command that arrives
  wrecked rather than executing something nobody wrote.
- **`lastChatMessage` is not the whole answer.** It is the answer body; the copy button is
  its sibling. A wait built on `[data-testid="lastChatMessage"] [data-testid="CopyButtonTestId"]`
  never completes. The anchor is the last `copilot-message-div`.
