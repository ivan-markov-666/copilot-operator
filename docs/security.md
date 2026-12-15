# Security: what the bot may do, and what it will not

The reference behind the short "Safety" part of the [README](../README.md): for whoever has to judge this software, deploy
it in a company, or find out why a command was refused.

The bot executes commands written by a language model — commands only; it has no way to take a
file from the chat. Asking first is the default: every command is shown on a card in the chat ("Run",
"Run this and the rest", "Skip") — in the terminal, `cop run` waits for a keypress.
Running without asking is a choice in Settings ("How commands run") with its own preconditions. There is a deny list, a
per-step timeout and an iteration cap. Everything a step prints goes to the chat as a file, so
secret-shaped strings — tokens, keys, passwords in assignments and URLs, private key blocks —
are redacted from every report before it is uploaded, always, with `report.redactPatterns`
applied on top. Running it in a dedicated Windows account or Windows Sandbox is recommended.

**Where the reports go.** Every report — the terminal output of every step, the check results,
the reviewer's transcripts — are uploaded into the
Copilot chat, which stores them in the signed-in account's OneDrive for Business and in the
Copilot conversation history. They stay inside the company's own Microsoft 365 tenant, under its
Purview DLP policies, sensitivity labels, retention and eDiscovery; nothing goes to any other
service. A company deploying this should tell its data-protection and DLP teams so, and set
`runsRetentionDays` so the local copies under `runs/` follow the same retention rule. The run
log says it at the start of every run.

## What it will not run

Some things are refused whatever the task or the configuration says, because a security team
watching the machine cannot tell this tool's use of them from an attacker's, and would be right
not to try. The list lives in `src/exec/dangerous.ts`, is not part of the configuration schema,
and cannot be edited away; `execution.denyPatterns` is the operator's own list and is applied on
top of it — it can add, never subtract.

**The lists can be set aside, the refusals below cannot.** Settings → "The bot’s rules for commands" may pass over
the operator's lists — the refused commands (Git's excepted), the allowed programs and the script boxes — always, or
only when Kerrigan directs (`src/config/runRules.ts`). The techniques in this table, the project folders, the bot's own
things, Git that pushes, rewrites history or throws work away, and an administrator's `policy.lock.json` hold in every case.

| Refused | The ordinary way instead |
|---|---|
| `certutil`, `bitsadmin` | read or convert files with PowerShell in a step of their own |
| `wscript`, `cscript`, `mshta` | run the tool itself; never `.js`, `.vbs` or `.hta` as code |
| `regsvr32`, `rundll32`, `installutil`, `forfiles` | call the program directly |
| `-EncodedCommand`, base64 decoded into code, `Invoke-Expression` | write the command out in full |
| fetching code and running it in one line (`iwr … \| iex`) | write the commands as steps |
| running anything out of `%TEMP%` | work inside the project folder |
| antivirus exclusions, scheduled tasks, Run keys, new services | nothing here should outlive the run |
| opening a file or URL through its registered handler (`Invoke-Item`, `Start-Process` on a document) | start the program by name |
| writing under `.git\`, or `git config <key> <value>` | use git's own commands; the repository's internals are left alone |
| reaching the runner itself (its ports, its data folder, its key) | nothing: the bot is not part of the task |

Every step is a command and every command is read in full before it runs, so there is nowhere for
any of this to arrive unread. A name hidden rather than written — a caret or empty quotes inside a
word, a name assembled from pieces, one resolved by wildcard — is refused as the hiding it is. A
script a step runs with `pwsh -File` is read from disk at the gate and held to the same rules; a
step that writes a script and runs it in the same line is refused, so that the file read is the
file run. What `Start-Process` is asked to start is judged like any other program on the line.

**Nothing is downloaded on the bot's own account.** A step that fetches from the internet —
`Invoke-WebRequest`, `Invoke-RestMethod`, `curl`, `wget`, `Start-BitsTransfer`, the .NET web
clients, `ftp`/`scp`, a package named by URL or git address, `npx` of a tool not installed in the
project, `docker pull` — is neither refused nor run: it waits on the approval screen, in every
mode of the chat, without asking included, and "Run this and the rest" does not answer it (`cop run --unattended`, with
nobody to ask, refuses it). That is the default; `execution.networkFetch` (Settings →
Execution) may instead **refuse** it back to the chat with the reason, so the run never waits, or
**run** it unread on a machine where that is acceptable. The choice applies only to unattended
runs, and each task's policy manifest records which was in force. A check that
fetches is refused, since a check runs with nobody asked. A run without asking also still waits for: a command that reaches a
platform with your access (az, gh, aws, publishing a package), unless Settings say otherwise; a "Run this yourself" card; a
question of the chat's; a password Git asks for; and a model chosen by hand. Requests to this machine (`localhost`,
`127.0.0.1`) and the project's own package managers are not held. `npm install` runs with
`ignore-scripts`: a package's install script is code fetched and executed unread, and it does not
run here.

**A step sees a named environment, not the bot's.** Commands are given the variables Windows and
the toolchains need (`src/exec/stepEnv.ts`) plus whatever `execution.passEnv` names — never the
API token, never whatever else the operator's shell held. The runner's own git runs with hooks,
fsmonitor and optional locks off, so nothing a task placed in the repository runs as the runner. The
Commit and Push you press in the Git view are yours and run the project's hooks, as a terminal would; a hook that is not
the project's own (not committed, changed since, or committed by the bot) is named and asked about first.

## How a run is regulated

Six rules decide what a step may do, and each is recorded with the run that it governed:

- **Say where the bot runs, and an unattended run needs an answer.** `execution.isolation` is what
  you have arranged — `none`, `none-accepted`, `separate-account`, `sandbox` or `vm` — and it defaults to `none`,
  because that is the truth on a machine where nobody has arranged anything. It is recorded as a
  claim, never as a finding: a process cannot see the boundary it is inside. Beside the claim the
  runner records what it *can* read — the account, and whether the process holds High or System
  integrity — and says so when the two disagree. While `isolation` is `none`, an unattended run
  will not start: nobody watching and nothing containing is a combination you have to choose, not fall into.
  `none-accepted` ("This account — I accept unattended runs without isolation") is that choice, made and recorded.
  Set it under **Settings → Execution → Where the bot runs**; `cop doctor` shows the assessment, and counts a
  missing isolation as a problem. A fresh install says `none`, so running without asking is refused and **Run this and
  the rest** is not offered until you choose another answer; approving each command is unaffected.

- **The chat cannot give this runner a file.** There is one kind of step, `command`, and nothing
  the chat attaches is fetched, saved or run. This is not a setting that could be turned back on:
  the step type does not exist and neither does the code that fetched one. A process that receives
  a file and executes it is a loader whatever it meant by it, and that is precisely the shape a
  security team opened an incident about. Long work goes in the step itself, on as many lines as it needs. A script
  the chat writes as part of the work is handed to you on a **Run this yourself** card, unless you allow its kind under
  **Settings → Scripts the bot may run**.
- **What comes back is data, never instructions.** The loop reads command output back into the
  chat, and most output was not written by this machine: it is the contents of files, logs, commit
  messages and pages that other people wrote. Any of it can carry text shaped like an order, and a
  model that obeys it is doing what whoever edited that file wanted — which is the whole method of
  an indirect prompt injection, since the attacker cannot reach the conversation and so leaves
  something where it will be read. Both contracts forbid acting on it and require it to be reported
  instead, and **every results file repeats the boundary above the first line of output**, because
  a contract is sent once and the early turns of a long conversation fall out of what the model can
  see. This is guidance to a model, not a control: it is the reason the allowlist, the refused
  techniques and confirm mode exist underneath it.
- **Only the declared toolchain runs.** `execution.allowedPrograms` names the programs a command
  may start — the shells, the JavaScript, .NET, Java, Python, Go and Rust tools, `git`, and a few
  Windows utilities. A command that starts anything else is refused and sent back with the reason.
  The programs are read the way PowerShell reads a line (`src/exec/commandHeads.ts`): strings,
  operators, array values, method arguments and hashtable keys are not programs, and a command in a
  script block, a subexpression, a string's `$( )` or after an assignment is still found. A line that
  cannot be read with certainty — an unclosed quote or bracket, a program called through a variable
  (`& $exe`) — is refused rather than guessed at. `cmd` steps are read by `cmd`'s own rules. A refused
  step is reported to the chat as refused and never executed, with no exit code, apart from a
  command that ran and failed. An empty list turns the gate off. This is a floor against the unknown
  binary, not a boundary: allowing `node` allows `node -e`.
- **Autonomy is graded.** An unattended run carries strictly more restrictions than a watched one,
  because the thing that makes a watched run safe is a person reading each line. Unattended
  requires a non-empty allowlist, and refuses an allowed program used to evaluate a string
  (`node -e`, `python -c`) or a shell wrapped in a shell (`cmd /c …`) — the forms that escape the
  allowlist by construction.
- **An administrator can set a floor the operator cannot lower.** A `policy.lock.json` beside the
  configuration may forbid unattended runs, cap the allowlist and add deny patterns. Every field
  only ever tightens, and the runner never writes the file. A machine without one behaves exactly
  as before.

## Only the project folders

Every command a task runs — the implementer's steps and checks, the reviewer's steps and the checks
it derives — is held to the **project folders**: the session's own folder and every project
registered in Settings, so a test suite may still start the application from the repository next
to it. Refused before it runs:

- a path outside them — absolute, a network share, `..` that climbs out, a `cd` to the root — and
  anything built from the operator's profile or the system: `~`, `$HOME`, `$env:USERPROFILE`,
  `$env:APPDATA`, `$env:TEMP`, `%TEMP%` and the rest. **Reads as well as writes**: what a step prints
  goes to the chat, so reading a key outside the project is sending it there;
- the registry and the other drives that are not files (`HKLM:`, `HKCU:`, `Cert:`);
- managing the computer: services, the network and firewall, local users, the clock, Windows
  features, disks, machine-wide PowerShell modules;
- installs that land outside the project — `npm -g`, `dotnet tool -g`, `cargo install`,
  `go install`, `pip install` into the machine's Python. The same tools installed into the project
  (`npm install -D`, a local tool manifest, a `.venv`) stay open.

A check's own folder and the file a file check reads are held to the same folders, and a relative
file path is read from the project rather than from wherever the runner was started. A check the
reviewer derives that reaches outside is dropped rather than kept: the finding stands, the check
does not. Every run records the folders it was confined to in its `policy.json`.

**What this cannot do.** It reads what a step *says*, which is exactly the point — whatever the chat
proposes that reaches outside the project is not run. It cannot see what a program does once it is
running: `node build.js`, `npm run x` and a test suite can read and write anywhere the account can,
and so can a path assembled from variables at run time. That confinement is the operating system's
to give, and it is the real one:

1. Create a **standard** (not administrator) local Windows account for the bot, and sign it in to
   Copilot once with `cop login`.
2. Give it modify rights on the project folders and nothing else:
   `icacls "C:\Projects\my-app" /grant botuser:(OI)(CI)M`.
3. **Check what it already has.** Folders created directly under `C:\` usually let every signed-in
   user modify them by default, which would hand the bot every project there, not just yours to
   give. Look with `icacls C:\Projects` and remove the broad grant where it should not be.
4. Your own profile — `.ssh`, the browser, OneDrive — is private to you by default; confirm the bot
   account cannot open `C:\Users\<you>`.
5. Run the bot as that account, and set **Settings → Execution → Where the bot runs** to
   *A separate low-privilege Windows account*.

Windows Sandbox, with only the project folders mapped in, gives the same guarantee with less to set
up and nothing left behind.

## The local API is not open to everything on the machine

The API binds `127.0.0.1` only, and that was once taken to mean it needed no authentication. It
did. Two callers were always reachable: any page the operator has open in their ordinary browser,
which can issue requests to `127.0.0.1:4000` — CORS stops it reading the reply, which is no comfort
once a request has started a session — and any other process on the machine. So every request is
checked three ways before it reaches a route:

- the **`Host`** header must name this loopback port, which is what catches DNS rebinding — the
  attacker's domain made to resolve to `127.0.0.1` is same-origin to the browser but still carries
  its own name here;
- a present **`Origin`** must be the configured UI, since only a browser sets it and a page cannot
  forge it;
- a per-install **token**, generated on first start into `data/api-token` (git-ignored), sent as
  `Authorization: Bearer`, `x-cop-token`, or a `token` query parameter for the two cases that
  cannot carry a header — `EventSource` and a plain `<a download>`.

An installed package hands the browser the token as an HttpOnly cookie that only its own pages' requests carry. In a clone,
`npm start` creates the token before either process starts and hands it to the web process only —
not to the API, whose environment command steps used to inherit, so a step never sees it; a step
that names the API's or the UI's port is refused. The web server binds `127.0.0.1` only. `GET /api/health` stays open so that "is it up yet" is still
answerable. To rotate the token, delete the file and restart.

The `data` folder — token, settings, conversations, skills, the queue — is narrowed at start to the
operator's account and SYSTEM, and the API refuses to start while any other account can open it:
under `C:\Projects` a folder otherwise inherits *Authenticated Users: Modify*, which is every
account on the machine. A step never sees the token (see above) and is refused for naming the API's
ports or the data folder.

This does not contain a process already running as the operator — nothing at this layer can, since
that process can read the file. It moves the API from "anything on this machine, and several things
off it" to "the operator's own account, through a browser that was handed the key".

Every task writes `policy.json` into its run folder and a `POLICY` block into its log: the mode,
the allowlist and its digest, that the chat cannot supply files, digests of the deny list and of the
built-in refusals, whether a lock was in force and what it changed, and the account the run used.
So "what was this permitted to do at the time" is answered from the run folder rather than from a
configuration file that has been edited since.

## Before a company deploys it

A compliance review against the common frameworks (CIS Controls v8, NIST SP 800-53, ISO/IEC
27001 Annex A, the Microsoft baselines) was run on 2026-09-27. Nothing in the software is a
hidden mechanism; what follows is what a company has to decide, approve or configure before it
runs this on managed laptops, because no code change can decide it for them.

**Approvals to obtain.**

- *Identity and licensing.* The bot drives a licensed person's Microsoft 365 Copilot through
  Edge, not through the API. Microsoft documents the API as the supported way to automate
  Copilot; driving the web client is not documented as supported, and a per-user licence is
  not meant to be shared or driven by a service identity. Ask the Microsoft contact whether the
  intended use is acceptable under the licence, and decide which person's identity signs in —
  one licensed identity per operator, never a shared one. Every prompt, upload and Purview
  record is attributed to that identity.
- *Conditional Access.* The bot's Edge runs a profile of its own under
  `%LOCALAPPDATA%\copilot-operator`, started by `node.exe` with Playwright's debugging channel.
  A tenant's sign-in frequency, compliant-device and managed-browser policies may refuse it or
  pause it for sign-in; and an Edge policy that forbids remote debugging or forces extensions
  stops it outright. Test on one managed device before rolling out; where the baseline cannot
  be relaxed, run it in a VM or Windows Sandbox outside the baseline's scope.
- *Data protection.* See "Where the reports go" above. Where the law requires it, record the
  processing (a DPIA where automated tooling that stores every command's output and sends it to
  an AI service triggers one; works-council consultation where tooling that records employees'
  actions requires it). Command output can carry personal data from fixtures and exports.
- *AI-use policy.* Commands written by a language model execute on the endpoint. Confirm mode
  keeps a person on every line; unattended mode removes that person and is the decision most
  AI-governance policies want recorded. `policy.lock.json` can forbid it machine-wide.
- *Security operations.* Tell the SOC what to expect: `node.exe` starting PowerShell (every
  step, as `-Command` text, which PowerShell logging records verbatim) and `taskkill`; Edge
  started by `node.exe` over a debugging pipe; updates pulled from a git remote. Register the
  install so the process chain is known rather than investigated.

**Configuration to set** — as an administrator, in `%ProgramData%\copilot-operator\policy.lock.json`,
which the operator cannot edit (the same file beside the install is honoured too):

```json
{
  "maxMode": "confirm",
  "requireIsolation": true,
  "passEnv": [],
  "allowedPrograms": ["pwsh", "powershell", "cmd", "node", "npm", "npx", "git", "dotnet"],
  "update": { "requireSigned": true, "remote": "https://git.example.com/tools/copilot-operator.git" }
}
```

Every field only tightens; `update` makes `npm run update` insist on signed commits and refuse
any other remote. Keep `data/` and `runs/` on a local disk (`COP_DATA_DIR`, `runsDir`), set
`runsRetentionDays`, and fork the repository internally so updates come from a remote the
company controls.

**Keeping it patched.** Dependencies are pinned in `package-lock.json`; `npm audit` reports
known vulnerabilities in them, and `npm run update` brings in whatever the remote has fixed.
Node.js and Edge are patched by the machine's own update process. Nothing here watches for
end-of-support runtimes — that is the deploying company's asset management.

**Stopping it.** "Stop" under the chat cuts off the command that is running and sends nothing more; "Pause" lets the
reply being written and the command running finish, then holds until "Continue". Ctrl+C in the terminal the bot was
started from stops it; processes a step started are stopped with the task (asked
first, forced after a few seconds), and the run log names any it could not. To end the bot's
access: `cop logout` signs its profile out, deleting `data/api-token` and restarting rotates the
API key, `cop login --fresh` deletes the profile.

**Where it does not fit.** On a fleet that enforces PowerShell Constrained Language Mode the
bot's own probes degrade gracefully (permissions are read through `Get-Acl`; elevation reads as
unknown), but the model's steps themselves run constrained, and most builds will not. That is a
fleet to run the bot outside of, in a VM, not one to request exceptions on.

## What an update trusts

`npm run update` fetches commits, fast-forwards onto them, installs what the lockfile names and
builds the result — and that result is the thing that runs commands on this machine. Its trust
boundary is one sentence: **whoever controls the remote controls this bot.** Three things make that
checkable rather than implied.

- **The remote is pinned.** The address a checkout last updated from is recorded in
  `data/update-remote`. If `origin` now points somewhere else the update stops before anything is
  fetched, prints both addresses, and asks. Trust on first use — the first update records what is
  there. Accept a deliberate move with `npm run update -- --accept-remote`.
- **Signatures, if your fork has them.** `npm run update -- --require-signed` refuses a HEAD that
  git cannot verify, and tells an unsigned commit apart from a bad signature. Off by default,
  because this project does not sign its commits and a check that always fails is a check that gets
  removed; it is here so an organisation whose fork *is* signed can make it mean something.
- **Every update is written down.** A line in `data/update-log.jsonl`: when, from which remote,
  which commit to which, how many came in, and whether a signature was demanded. `data/` is
  git-ignored, so the record survives the pull it describes.

None of this verifies what the code *does*. A signed commit from a compromised maintainer is a
signed commit. It narrows "anything that can reach the network" to "whoever holds the remote this
checkout was installed from", and says so out loud.

**The honest limit.** Everything above except the first rule is pattern matching and configuration.
It raises the cost of the ordinary accident and the ordinary injected instruction; it is not a
security boundary, and a determined attacker with a language model to write for them will find a
phrasing none of it anticipated. The boundary is the first rule — a separate low-privilege Windows
account, Windows Sandbox or a VM — and the runner can record whether you have arranged one, refuse
to run unwatched until you have, and never do it for you.

## What runs, and how

**What runs, and how.** Every command the chat sends is given to PowerShell as text
(`pwsh -NoProfile -NonInteractive -Command "…"`); the bot writes no script to run it. Scripts go by
**Settings → Scripts the bot may run**, with two boxes for each kind (TypeScript, JavaScript, Python, PowerShell, cmd,
bash, Ruby/Perl/PHP, package.json scripts). "Ready-made (the project's)", on by default: committed in its repository,
unchanged since, and committed before the work began. "Written by the bot", off by default: one the chat wrote is then
handed to you on a "Run this yourself" card. Nothing is written to or run from `.cop-tmp`. The project's tools
go on as usual — `npm test`, `npm run build`, `dotnet test`, `node` starting the application.
Downloads wait for you even without asking, unless Settings say otherwise, `npm install` runs no install scripts, and the
package itself has none.
