/**
 * The allowlist: which external programs a command line is permitted to start.
 *
 * Every other gate in this runner asks "is this one of the things we know to be bad?" — the
 * deny list and `dangerous.ts` both work that way, and both say, in as many words, that it is a
 * race the writer eventually wins. This gate asks the opposite question, the one a security team
 * asks of a tool it is being told to trust: "what is this thing allowed to run at all?" For a
 * runner whose whole job is to build and test software, the answer is a *finite* list — the
 * project's toolchain and a handful of ordinary inspection utilities — where the set of bad
 * things is infinite. Naming the small set is more honest, and more defensible, than chasing the
 * large one, so a program that is neither known-good nor known-bad is refused rather than run.
 *
 * What this is not: a boundary. Allowing `node` allows `node -e "<anything>"`; allowing a shell
 * allows a script inside it. The allowlist raises the floor — an unknown binary dropped on the
 * machine, a living-off-the-land tool not yet on the deny list — it does not seal the room. The
 * room is sealed by isolation (a separate account or a sandbox), which the README recommends and
 * which nothing in software here replaces. This sits *on top of* `dangerous.ts`, never instead of
 * it: the known-bad floor is checked first, so its precise message wins, and this catches the
 * long tail the floor was never going to enumerate.
 *
 * Deliberately generous where the cost of a wrong answer differs. Mistaking a real external
 * program for a shell built-in lets it through — but `dangerous.ts` and, in confirm mode, a human
 * are still in the way. Mistaking a built-in (`Get-ChildItem`, `ls`, `if`) for an external
 * program refuses honest work and breaks a run. The second error is the worse one for a tool that
 * has to keep working, so the classifier errs towards "built-in", and the allowlist's job is the
 * clear case: a token that really is an external executable and really is not on the list.
 *
 * An empty `allowedPrograms` turns the gate off, so a machine can opt out and nothing that ran
 * before this existed starts failing on an upgrade.
 */
import { ownFunctions } from './commandText.js';
import { extname } from 'node:path';

import { scanCommandHeads } from './commandHeads.js';

/**
 * Windows executable extensions. A token carrying one of these names a program by file, whatever
 * the stem, so it is always checked; a token with any other extension (`config.json`, `app.ts`)
 * is an argument, not a program head, and is left alone.
 */
const EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.com', '.bat', '.cmd', '.ps1', '.msi', '.scr', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.cpl',
]);

/**
 * Bare names that begin a statement but are not external programs: PowerShell language keywords,
 * the common cmdlet aliases, and the `cmd` built-ins. Kept to the forms that actually turn up at
 * the head of a build or test command; anything shaped `Verb-Noun` is treated as a cmdlet by rule
 * and does not need listing here. Lower-cased on both sides at the point of use.
 */
const SHELL_WORDS = new Set([
  // PowerShell language
  'if', 'else', 'elseif', 'switch', 'for', 'foreach', 'while', 'do', 'until', 'function', 'filter',
  'param', 'begin', 'process', 'end', 'return', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
  'trap', 'data', 'in', 'exit',
  // PowerShell common aliases (bare)
  'ls', 'dir', 'gci', 'gc', 'cat', 'type', 'cd', 'chdir', 'sl', 'pushd', 'popd', 'gl', 'pwd',
  'cp', 'copy', 'cpi', 'mv', 'move', 'mi', 'rm', 'del', 'erase', 'ri', 'rd', 'rmdir',
  'ni', 'md', 'mkdir', 'ren', 'rename', 'echo', 'write', 'cls', 'clear',
  'gi', 'gp', 'sp', 'si', 'gm', 'gu', 'gv', 'sv', 'select', 'where', 'foreach-object', 'where-object',
  'sort', 'group', 'measure', 'ft', 'fl', 'fw', 'fh', 'oh', 'out-host', 'tee',
  'sls', 'gcm', 'gmo', 'ipmo', 'man', 'help', 'more', 'h', 'history', 'r',
  '%', '?', // ForEach-Object and Where-Object, as `ls | % { $_.Name }` writes them
  'gsv', 'gps', 'ps', 'kill', 'sleep', 'start', 'saps', 'spps', 'sasv', 'spsv',
  'iwr', 'irm', 'wget', 'curl', // PowerShell aliases for Invoke-WebRequest/Invoke-RestMethod; the raw .exe forms are allowlisted by name if wanted, and iwr|iex is caught by dangerous.ts
  // cmd built-ins
  'set', 'call', 'goto', 'rem', 'pause', 'title', 'color', 'path', 'prompt', 'setlocal', 'endlocal',
  'pushd', 'popd', 'ver', 'vol', 'date', 'time', 'exist', 'not', 'defined', 'errorlevel',
]);

/**
 * The name at the head of every command a line invokes. Read by `commandHeads.ts`, which follows
 * PowerShell's command and expression modes (or `cmd`'s rules for a `cmd` step), so strings,
 * operators, array values, method arguments and hashtable keys are not mistaken for programs, and
 * a command nested in a script block, a subexpression or after an assignment is not missed.
 */
export function commandHeads(command: string, shell?: string): string[] {
  return scanCommandHeads(command, shell).heads;
}

/**
 * The external-program name a statement head invokes, normalised for the allowlist, or null when
 * the head is not an external program (a cmdlet, an alias, a keyword, a variable, a parameter, or
 * a token carrying a non-executable extension). Directory and extension are stripped, so
 * `C:\tools\Foo.EXE`, `.\foo`, and `foo` all reduce to `foo`.
 */
export function externalProgram(head: string): string | null {
  const token = head.trim();
  if (!token) return null;
  if (token.startsWith('$') || token.startsWith('-') || token.startsWith('@') || token.startsWith('.') && token.length === 1) return null;
  if (token.includes('$')) return null; // an expanded name is not a literal program; dangerous.ts handles the assembled-name trick

  const leaf = token.replace(/^.*[\\/]/, '').replace(/^['"]|['"]$/g, '');
  const ext = extname(leaf).toLowerCase();
  const stem = ext ? leaf.slice(0, -ext.length) : leaf;
  if (!stem) return null;

  // A token with an extension names a program only when that extension is an executable one; a
  // `.json`, `.ts` or `.txt` at the head is a file being acted on, not a program being run.
  if (ext && !EXECUTABLE_EXTENSIONS.has(ext)) return null;

  const lower = stem.toLowerCase();
  // `Verb-Noun` with no extension is a cmdlet, not a program on disk.
  if (!ext && /^[a-z][a-z]*-[a-z][a-z0-9]*$/i.test(stem)) return null;
  if (!ext && SHELL_WORDS.has(lower)) return null;

  return lower;
}

/**
 * An allowlisted program used as a general-purpose code evaluator, or a shell wrapped inside a
 * shell — the two forms that make the allowlist meaningless — or null.
 *
 * Both are ordinary and useful, which is why they are refused only where nobody is watching.
 * `node -e "<anything>"` is `node`, which is allowlisted, and it runs whatever string follows;
 * `cmd /c "<anything>"` is `cmd`, which is allowlisted, and the program it really starts sits
 * inside a quoted argument where `commandHeads` cannot see it, so the allowlist never gets to
 * judge it. In confirm mode that is fine: a person reads the line and decides. In an unattended
 * run there is no person, and an allowlist that any allowlisted interpreter can be used to escape
 * is a statement nobody should be asked to trust.
 *
 * Deliberately narrow, and an *additional* restriction, so a form it fails to recognise leaves the
 * run exactly where it was rather than opening anything. The honest way to do the same work is to
 * put the code in a file the project keeps and run that file, where it can be read afterwards.
 */
/*
 * Each pattern requires the evaluating switch to come before the first argument that is not a
 * switch, which is what tells `node -e "<code>"` apart from `node server.js -p 3000` — the second
 * is a port for the application and has nothing to do with evaluation. Matching the switch
 * anywhere on the line refused honest work, which is the error this gate can least afford.
 */
const INLINE_CODE: Array<{ what: string; pattern: RegExp }> = [
  { what: 'node -e', pattern: /\bnode(\.exe)?\s+(-\S+\s+)*?-(e|-eval|p|-print)\b/i },
  /*
   * Code piped into an interpreter that has no script to run: the same thing as `-e`, spelled through
   * stdin. Seen live on 2026-10-03: refused `node -e`, the chat sent `'…' | node` in its next step and
   * it ran. An interpreter given a script file after the pipe (`| node tools/format.js`) is not this.
   */
  { what: 'code piped into an interpreter', pattern: /\|\s*&?\s*(node|deno|bun|python3?|py|ruby|perl|php)(\.exe)?(\s+-)?\s*($|[;|)&])/im },
  { what: 'deno eval', pattern: /\bdeno(\.exe)?\s+eval\b/i },
  { what: 'bun -e', pattern: /\bbun(\.exe)?\s+(-\S+\s+)*?-e\b/i },
  { what: 'python -c', pattern: /\b(python3?|py)(\.exe)?\s+(-\S+\s+)*?-c\b/i },
  { what: 'perl -e', pattern: /\bperl(\.exe)?\s+(-\S+\s+)*?-e\b/i },
  { what: 'ruby -e', pattern: /\bruby(\.exe)?\s+(-\S+\s+)*?-e\b/i },
  { what: 'php -r', pattern: /\bphp(\.exe)?\s+(-\S+\s+)*?-r\b/i },
  { what: 'a nested PowerShell', pattern: /\b(pwsh|powershell)(\.exe)?\s+(-\S+\s+)*?-c(ommand)?\b/i },
  /*
   * A nested cmd — but not one given a script file and nothing else (2026-10-27): `cmd /c tools\build.cmd` is how a
   * `.cmd` or `.bat` is run, as `pwsh -File` runs a `.ps1`, and the file is read by the script rules
   * (`scriptFiles.ts`) where no line is; `cmd /c "a & b"` and `cmd /c x.bat & calc` are still code the list cannot see.
   */
  { what: 'a nested cmd', pattern: /\bcmd(\.exe)?\s+(\/\S+\s+)*?\/c\b(?!\s+["']?[^\s"'&|<>^]+\.(?:cmd|bat)["']?(?:[ \t]+[^&|<>^\n;'"]*)?\s*(?:$|[;\n]))/i },
];

/*
 * A bash brace list in a word, `er-bill-{classification,totals,status}.fixtures.ts` (live run 2026-12-22): PowerShell has no
 * such expansion and does not parse the line, and the runner read `classification` as a program not on the list — a
 * refusal that sent the chat after the wrong thing. Read outside quotes and here-strings; `@{…}`, `${…}` and a script block
 * after a space are not one.
 */
const BRACE_LIST = /[\w.\\/*-](?<!\.(?:ForEach|Where))\{[\w.\\/*-]*(?:,[\w.\\/*-]*)+\}/;
function braceList(command: string): string | null {
  const bare = command
    .replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g, ' ')
    .replace(/'(?:[^']|'')*'|"(?:[^"`]|""|`[\s\S])*"/g, "''");
  const m = BRACE_LIST.exec(bare);
  if (!m) return null;
  // the whole word, for the message
  const start = bare.lastIndexOf(' ', m.index) + 1;
  const end = bare.slice(m.index + m[0].length).search(/[\s;|&)]|$/);
  return bare.slice(start, m.index + m[0].length + end);
}

/** Shells whose start through `Start-Process` is a nested shell however the arguments are spelled. */
const SHELLS = new Set(['pwsh', 'powershell', 'cmd', 'wsl', 'bash', 'sh']);

/**
 * The programs a line asks `Start-Process` (or `saps`, or `start` at the head of a statement) to
 * start. The cmdlet takes its program as `-FilePath`, or as the first argument that is not a
 * switch; the arguments the program gets sit in `-ArgumentList`, where neither `commandHeads` nor
 * the nested-shell patterns above can see them — which is why a shell started this way is judged
 * by its name alone. Best effort, like `commandHeads`: switches that take a value are skipped with
 * it, the handful that take none are skipped alone.
 */
export function startProcessTargets(command: string): string[] {
  const targets: string[] = [];
  const NO_VALUE = new Set(['wait', 'nonewwindow', 'passthru', 'usenewenvironment', 'loaduserprofile', 'confirm', 'whatif', 'verbose', 'debug']);
  const re = /(?:\b(Start-Process|saps)\b|(?:^|[|;&(\n{])\s*(start))\s+([^|;\n)]*)/gi;
  for (const m of command.matchAll(re)) {
    const rest = m[3] ?? '';
    const tokens = rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let target: string | null = null;
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i]!;
      if (t.startsWith('-')) {
        const name = t.slice(1).replace(/:.*$/, '').toLowerCase();
        if (name === 'filepath' || name === 'path') {
          target = t.includes(':') ? t.slice(t.indexOf(':') + 1) : (tokens[i + 1] ?? null);
          break;
        }
        if (!NO_VALUE.has(name) && !t.includes(':')) i += 1;
        continue;
      }
      target = t;
      break;
    }
    if (target) targets.push(target.replace(/^["']|["']$/g, ''));
  }
  return targets;
}

export function inlineCodeRefusal(command: string): string | null {
  for (const target of startProcessTargets(command)) {
    const program = externalProgram(target);
    if (program && SHELLS.has(program)) {
      return (
        `refused in an unattended run: Start-Process starting \`${program}\` is a shell inside a shell, whose real ` +
        `command sits in -ArgumentList where no check can see it. Start the program itself (Start-Process node ...), ` +
        `or run this task in confirm mode where a person reads the line.`
      );
    }
  }
  for (const { what, pattern } of INLINE_CODE) {
    if (pattern.test(command)) {
      return (
        `refused in an unattended run: \`${what}\` uses an allowed program to run code that the allowlist ` +
        `cannot see, so the list stops meaning anything when nobody is watching. Put the code in a file the ` +
        `project keeps and run that file, or run this task in confirm mode where a person reads the line.`
      );
    }
  }
  return null;
}

/** Ways of starting a program that no command head shows, so the allowlist cannot judge which program it is. */
const PROGRAM_STARTED_UNSEEN: Array<{ what: string; pattern: RegExp }> = [
  { what: 'through .NET (System.Diagnostics.Process)', pattern: /\[\s*(?:System\.)?Diagnostics\.Process(?:StartInfo)?\s*\]|\bNew-Object\b[^|;\n]*?\b(?:System\.)?Diagnostics\.Process(?:StartInfo)?\b/i },
  { what: 'through WMI (Win32_Process Create)', pattern: /\bInvoke-(?:Cim|Wmi)Method\b[^|;\n]*\bCreate\b|\bWin32_Process\b[^|;\n]*\.Create\s*\(/i },
  { what: 'through a COM object', pattern: /\bNew-Object\b[^|;\n]*\s-ComObject\b|\[\s*(?:System\.)?Activator\s*\]\s*::\s*CreateInstance/i },
];

/**
 * Why a command may not run under the allowlist, or null.
 *
 * `allowedPrograms` entries are matched by stem, case-insensitively, with any executable
 * extension ignored, so `git`, `git.exe` and `GIT` are one entry. An empty list disables the
 * gate. The message names the program and says where to allow it, because a false positive here
 * is a legitimate tool this project happens to need, and the fix is one line of config — not a
 * reason to weaken the gate for everyone.
 */
export function programRefusal(command: string, allowedPrograms: string[], shell: string = 'pwsh'): string | null {
  const braces = shell === 'cmd' ? null : braceList(command);
  if (braces) {
    return (
      `refused: PowerShell does not expand \`${braces}\` into several names, as bash does — it cannot even read the line ` +
      '("Missing argument in parameter list"). Name each file: `@(\'a.ts\', \'b.ts\') | ForEach-Object { … }`, or ' +
      '`Get-ChildItem <folder> -Filter \'er-bill-*.ts\'`.'
    );
  }
  if (!allowedPrograms || allowedPrograms.length === 0) return null;
  const allowed = new Set(
    allowedPrograms.map((p) => p.trim().toLowerCase().replace(/\.(exe|com|bat|cmd|ps1|msi)$/i, '')).filter(Boolean),
  );
  /*
   * Fail-closed: a line that cannot be read with certainty is a line whose programs are not known,
   * and an allowlist that cannot name the programs has nothing to check them against. What makes
   * a line uncertain — an unclosed string or bracket, a program chosen through a variable — is
   * never needed by honest work, so refusing it costs a rewrite and guessing could cost the gate.
   */
  const scan = scanCommandHeads(command, shell);
  if (scan.uncertain) {
    return (
      `refused: the runner could not tell which programs this line starts (${scan.uncertain}). ` +
      // The advice for the case at hand: a here-string with text on its header line got the general one, which does not say what to change (live run 2026-10-04).
      (/here-string/.test(scan.uncertain)
        ? "PowerShell itself rejects it too: nothing may follow @' or @\" on its line — the text starts on the next line, and '@ or \"@ closes it at the very start of a line of its own."
        : 'Write it so every program is named literally — close each quote and bracket, and call a program by its ' +
          'name or a literal path rather than through a variable or an expression.')
    );
  }
  /*
   * A program started where no head is (third hunt, 2026-11-20): through .NET, WMI or a COM object, or by Start-Process
   * given a name known only when it runs. `[Diagnostics.Process]::Start('nmap', …)` and `$p='nmap'; Start-Process $p`
   * ran a program the list does not name.
   */
  const unseen = PROGRAM_STARTED_UNSEEN.find((u) => u.pattern.test(command));
  if (unseen) {
    return (
      `refused: this starts a program ${unseen.what}, where the runner cannot tell which program it is, and only the programs in ` +
      'execution.allowedPrograms may start. Call the program by its name, as a command of its own.'
    );
  }
  const chosenLater = startProcessTargets(command).find((t) => /^[$@(]/.test(t) || t.includes('$'));
  if (chosenLater) {
    return (
      `refused: Start-Process is given "${chosenLater}", a program known only when it runs, and only the programs in ` +
      'execution.allowedPrograms may start. Name the program literally.'
    );
  }
  // What `Start-Process` is asked to start is a program this line starts, as much as a head is; a function of its own is not.
  const own = shell === 'cmd' ? new Set<string>() : ownFunctions(command);
  for (const head of [...scan.heads.filter((h) => !own.has(h.toLowerCase())), ...startProcessTargets(command)]) {
    const program = externalProgram(head);
    if (program && !allowed.has(program)) {
      return (
        `refused: "${program}" is not in execution.allowedPrograms. This machine runs only the project's ` +
        `declared toolchain; if ${program} is a legitimate part of this project's build or tests, add it to ` +
        `execution.allowedPrograms. Do not rename or wrap it to get it past.`
      );
    }
  }
  return null;
}
