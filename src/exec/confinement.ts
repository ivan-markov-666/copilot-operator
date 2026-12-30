/**
 * The project and nothing else.
 *
 * Every other gate in this runner is about *what* a command is: a technique on the refused list, a
 * program not on the allowlist. None of them knew *where* a command reached. A step could read the
 * operator's SSH key, write into their AppData, delete from `C:\Windows`, change a service or open
 * the firewall, and every one of those passed — cmdlets are not programs, so the allowlist never
 * saw them, and nothing anywhere knew what "the project" was. Probed before this was written:
 * of eighteen operations reaching outside the project, four were stopped, and those four only
 * because `netsh`, `setx` and `winget` happen not to be on the program list.
 *
 * The rule the operator set is short: this runner works in the project folders, and nowhere else.
 * The project folders are the session's own and every folder registered in Settings — a test
 * suite legitimately starts the application from the repository next to it, and a plan across a
 * front end, a back end and its tests is one piece of work. Everything outside them belongs to the
 * machine and the person who owns it, and none of it is the task's business.
 *
 * Four things are refused, all by reading the command line:
 *
 *   paths outside      an absolute path, a UNC share, `..` that climbs out, a location built from
 *                      the operator's profile or the system (`~`, `$env:APPDATA`, `%TEMP%`…).
 *                      Reads as well as writes: what a step prints goes to the chat, so reading
 *                      a key outside the project is sending it there.
 *   the registry       and the other providers that are not the file system. The project has no
 *                      business in any of them, reading or writing.
 *   the machine        services, the network and the firewall, local users, the clock, Windows
 *                      features, disks, machine-wide modules. Management of the computer.
 *   global installs    `npm -g`, `dotnet tool -g`, `cargo install`, `go install`, `pip install`
 *                      into the machine's own Python. The same tool installed into the project
 *                      (`npm install -D`, a `.venv`) is the ordinary way and stays open.
 *
 * What this is not, and it has to be said where somebody will read it: a boundary. It reads what a
 * step *says*, which is exactly what the operator asked for — whatever the chat proposes that
 * reaches outside the project is not run. It cannot see what a program does once it is running:
 * `node build.js`, `npm run x` and a test suite can each read and write anywhere the account can,
 * and a path assembled from variables at run time is invisible here. Confinement that holds against
 * that is the operating system's to give — a separate Windows account whose file permissions reach
 * the project folders and nothing of the operator's — and the README says how.
 */
import { withoutOwnTemp } from './ownTemp.js';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export type Confinement = {
  /** Absolute folders the work may reach: the session's own, and every project in Settings. */
  roots: string[];
  /** Where the command runs. Relative paths are resolved against it. */
  cwd: string;
  /**
   * When the work began — the conversation's or the session's start. A script committed after it was committed
   * during the work, so it is not one of the project's own (see `ownScriptRefusal` in `scriptFiles.ts`).
   */
  workStartedAt?: string;
};

function normalise(p: string): string {
  return win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Whether a path lies within one of the roots. By path segments, not by string prefix: a root of
 * `C:\Projects\calc` must not admit `C:\Projects\calculator-evil`, which starts with the same
 * characters and is somewhere else entirely.
 */
export function isWithin(path: string, roots: string[]): boolean {
  const target = normalise(path);
  return roots.some((r) => {
    if (!r.trim()) return false;
    const root = normalise(r);
    return target === root || target.startsWith(`${root}\\`);
  });
}

/**
 * The folders a session's commands may reach: its own, and the projects registered in Settings when its
 * own folder is one of them (or inside one) — a front end, a back end and their tests are one piece of
 * work and a test suite starts the application next door. A session working anywhere else is confined to
 * its own folder: found live on 2026-10-03, a fixture session elsewhere on the disk could write into every
 * registered project, whose paths were also sent to the chat in each refusal, and nothing there would have
 * been put back or committed.
 */
export function sessionRoots(cwd: string, registered: Array<string | undefined>): string[] {
  const projects = projectRoots(registered);
  const inProject = projects.some((p) => isWithin(cwd, [p]));
  return projectRoots([cwd, ...(inProject ? projects : [])]);
}

/** Roots as a set: resolved, de-duplicated, empty ones dropped. */
export function projectRoots(folders: Array<string | undefined>): string[] {
  const seen = new Map<string, string>();
  for (const f of folders) {
    const t = (f ?? '').trim();
    if (!t) continue;
    const abs = win32.resolve(t);
    seen.set(normalise(abs), abs);
  }
  return [...seen.values()];
}

// --- what gets read out of a command line -------------------------------------------------

/** Quoted strings, with their content. The content of either kind is searched for paths. */
const QUOTED = /(["'])((?:(?!\1)[^\r\n])*)\1/g;

/** A drive-absolute path, `C:\x` or `C:/x`, not glued to a word, a slash or a dot. */
const DRIVE_BARE = /(?<![\w/\\.])([A-Za-z]:[\\/][^\s"'`;|&<>,(){}]*)/g;

/** Where a drive-absolute path starts, inside quoted text that may hold several. */
const DRIVE_START = /(?<![\w/\\.])[A-Za-z]:[\\/]/g;

/** A share: `\\host\share`, and the device forms `\\?\` and `\\.\`. */
const UNC = /(?:^|[^\\])(\\\\(?:[?.]\\|[A-Za-z0-9._$-]+\\[A-Za-z0-9._$ -]))/;

/** A path written as a file URI, which reads a local file through a web cmdlet. */
const FILE_URI = /\bfile:\/{2,3}([A-Za-z]:[\\/][^\s"'`;|&<>]*)/gi;

/**
 * Locations that belong to the operator or to the system, however they are spelled. Kept to the
 * location-bearing names: `$env:PATH`, `$env:NODE_ENV` and the rest are not places and stay open.
 */
const LOCATION_VARS =
  'USERPROFILE|HOMEDRIVE|HOMEPATH|HOMESHARE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|WINDIR|SystemRoot|SystemDrive|' +
  'ProgramFiles(?:\\(x86\\))?|ProgramW6432|ProgramData|ALLUSERSPROFILE|PUBLIC|OneDrive\\w*|CommonProgramFiles\\w*';
const ENV_LOCATION = new RegExp(`\\$\\{?env:(${LOCATION_VARS})\\}?|%(${LOCATION_VARS})%`, 'i');
const HOME_VAR = /\$HOME\b/i;
/** `~` as the start of a path, and not the `~` of `HEAD~1` or `@~1.2`. */
const TILDE = /(?:^|[\s"'=(,])~(?=[\\/]|$|[\s"'`;|&)])/;

/** Changing to the root of the current drive, which needs no drive letter to leave the project. */
const CD_TO_ROOT = /(?:^|[\s;|&({])(?:Set-Location|Push-Location|cd|chdir|sl|pushd)\s+["']?[\\/]["']?(?=$|[\s;|&)}])/i;

/** A drive alone where a word starts, and a change of location to one, quoted or not. */
const LONE_DRIVE = /(?:^|[\s;|&({])([A-Za-z]:)(?=$|[\s;|&)}])/g;
const CD_TO_DRIVE = /(?:^|[\s;|&({])(?:Set-Location|Push-Location|cd|chdir|sl|pushd)\s+(?:-\w+\s+)?["']?([A-Za-z]:)["']?(?=$|[\s;|&)}])/i;

/** A path segment that climbs: `..` on its own, or between separators. */
const CLIMBS = /(?:^|[\\/])\.\.(?:$|[\\/])/;

/**
 * A here-string, `@'…'@` or `@"…"@`: its lines are text, not part of the command line.
 */
const HERE_STRING = /@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g;

/**
 * A quoted PowerShell string, single- or double-quoted, over several lines too: a script's text kept in a
 * variable over many lines was still read as paths when only one-line strings were matched (live run 2026-10-04).
 */
const STRING = String.raw`(?:'(?:[^']|'')*'|"(?:[^"` + '`' + String.raw`]|""|` + '`' + String.raw`[\s\S])*")`;
/** Text: a quoted string, or an array of them `@('a', "b")` or `('a', "b")`, which may be joined `-join "…"`. */
const TEXT_VALUE = String.raw`(?:${STRING}|@?\(\s*(?:${STRING}\s*,?\s*)*\)(?:\s*-join\s*${STRING})?)`;
/**
 * Where what follows is the text written: `-Value`, `-InputObject`, `WriteAllText(path, …`, or Set-Content's second positional argument.
 * WriteAllText's path is read up to its own comma, past one in a parenthesis of it (2026-12-03: `WriteAllText(('a' -replace 'a',
 * '..\..\x'), 'hi')` took the path's second half for the text, and wrote outside the project unread).
 */
const CONTENT_LEAD = String.raw`-(?:Value|InputObject)\s+|::(?:Write|Append)All(?:Text|Lines)\s*\((?:[^,()]|\([^()]*\))*,\s*|\b(?:Set|Add)-Content\s+(?:-(?:Path|LiteralPath)\s+)?(?:${STRING}|[^\s;|&()"'$-][^\s;|&()"'$]*|\$\{?\w+\}?)\s+`;
/** The text after `-Value`/`-InputObject`, the content argument of `WriteAllText`/`AppendAllText`, or Set-Content's positional text. */
const CONTENT_ARGUMENT = new RegExp(`(${CONTENT_LEAD})${TEXT_VALUE}`, 'gi');

/** A command that runs text as code: then the text is the command, and is read as one. */
const RUNS_TEXT = /\b(?:Invoke-Expression|iex|Invoke-Command|ScriptBlock\]?::Create|Start-Job)\b|\|\s*&?\s*(?:pwsh|powershell|cmd|node|python3?|py|bash|sh|wsl|ruby|perl|php)(?:\.exe)?\b/i;

/**
 * The command without the text it writes into a file.
 *
 * Found in a live run on 2026-10-03: a step writing `src/cart.mjs` with a here-string, as the contract
 * recommends, was refused because the file's own `new URL('../config/limits.json', import.meta.url)`
 * was read as a path, resolved against the working folder — where it climbs out — instead of against
 * the file it belongs to, where it does not. The same text in double quotes passed, by an accident of
 * splitting. What a step writes into a file is data; the path it writes to is still read, and so is
 * the text of a command that runs it (`iex`, a pipe into an interpreter). A script written now and run
 * later is read when it is run (see `scriptFiles.ts`).
 */
function withoutWrittenText(command: string): string {
  return RUNS_TEXT.test(command) ? command : withoutPatternText(withoutFileContents(command));
}

/** The same, with what the line compares or searches for still in it: `-eq '.git'` may choose what is then removed. */
export function withoutFileContents(command: string): string {
  if (RUNS_TEXT.test(command)) return command;
  let line = command.replace(HERE_STRING, ' ').replace(CONTENT_ARGUMENT, (_m, lead: string) => `${lead}''`);
  /*
   * The same text put in a variable first and then written: `$t = "…'../config/x'…"; $f::WriteAllText('a.mjs', $t, $e)`.
   * Taken out only when every use of the variable is as what is written — never when it is used as a path —
   * so `$p = '..\..\x'; Set-Content -Path $p` is still read (live run 2026-10-04, a second form of 2026-10-03's).
   */
  // An array of lines `$c = @("…", "…")` too, and Set-Content's positional text `Set-Content a.js $c` (live run 2026-10-04).
  // And lines joined into another variable first, `$t = ($lines -join "`n")`: content when that one is.
  const joined = new Map<string, string>();
  for (const j of line.matchAll(new RegExp(String.raw`\$(\w+)\s*=\s*\(?\s*\$(\w+)\s+-join\s*${STRING}\s*\)?`, 'gi'))) joined.set(j[1]!.toLowerCase(), j[2]!.toLowerCase());
  const contentOnly = (name: string, depth = 0): boolean => {
    if (depth > 3) return false;
    // Every read of it, but where it is given a value: one of them, or several (`$c = $c -replace …`, 2026-12-03).
    const targets = [...line.matchAll(new RegExp(`\\$${name}\\s*=(?!=)`, 'gi'))].length;
    const uses = [...line.matchAll(new RegExp(`\\$${name}\\b`, 'gi'))].length - Math.max(targets, 1);
    if (uses <= 0) return false;
    const direct = [
      new RegExp(`(?:${CONTENT_LEAD})\\$${name}\\b`, 'gi'),
      new RegExp(`\\$${name}\\s*\\|\\s*(?:Set-Content|Add-Content|Out-File)\\b`, 'gi'),
      // Read only to give it its next value: what that value becomes is what counts.
      new RegExp(`\\$${name}\\s*=(?!=)\\s*\\(*\\s*\\$${name}\\b`, 'gi'),
    ].reduce((n, re) => n + [...line.matchAll(re)].length, 0);
    const viaJoin = [...joined].filter(([into, from]) => from === name.toLowerCase() && contentOnly(into, depth + 1)).length;
    return direct + viaJoin === uses;
  };
  for (const m of [...line.matchAll(new RegExp(String.raw`\$(\w+)\s*=\s*${TEXT_VALUE}`, 'g'))]) {
    const name = m[1]!;
    if (contentOnly(name)) line = line.replace(m[0], () => `$${name} = ''`);
  }
  return withoutReplacedText(line, contentOnly);
}

/** A pipe into what writes its input into a file. */
const WRITER_PIPE = /\|\s*(?:Set-Content|Add-Content|Out-File|Tee-Object|sc|ac)\b/gi;
/** Where a parenthesised text to write starts: `-Value (`, `-InputObject (`, and Set-Content's positional `(`. */
const CONTENT_PAREN = /-(?:Value|InputObject)\s+\(|\b(?:Set|Add)-Content\s+(?:-(?:Path|LiteralPath)\s+)?(?:'x*'|"x*"|[^\s;|&()"'$-][^\s;|&()"'$]*|\$\{?\w+\}?)\s+\(/gi;
const WRITE_ALL = /::(?:Write|Append)All(?:Text|Lines)\s*\(/gi;

/** The line with every quoted string's content masked, its quotes and length kept: its shape, without its words. */
function maskStrings(line: string): string {
  return line.replace(new RegExp(STRING, 'g'), (m) => m[0] + 'x'.repeat(Math.max(0, m.length - 2)) + m[m.length - 1]);
}

/** Where the parenthesis opened at `open` closes, in a masked line; the line's end when it does not. */
function closing(m: string, open: number): number {
  let depth = 0;
  for (let i = open; i < m.length; i += 1) {
    if (m[i] === '(') depth += 1;
    else if (m[i] === ')' && (depth -= 1) === 0) return i;
  }
  return m.length;
}

/**
 * Whether what is at `at` is part of the value of the text that starts at `from`, not an argument inside it: each
 * parenthesis around it opened as an expression — at the start, after `(`, `=`, `{`, `;`, `|`, `+`, `@(` or as `$(` —
 * or as the call of a method that makes text of text (`.Replace(`, `.Insert(`, `[string]::Join(` …), and not after a
 * command or a parameter, as in `Get-Content ('x' -replace 'x', '..\..\x')`, or a method of a file (`::ReadAllText(`),
 * where it makes a path.
 */
function inTheValue(m: string, from: number, at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= from; i -= 1) {
    if (m[i] === ')') depth += 1;
    else if (m[i] === '(' && (depth -= 1) < 0) {
      depth = 0;
      const before = m.slice(from, i).trimEnd();
      if (before !== '' && !/[(={;|$@+]$/.test(before) && !TEXT_CALL.test(before)) return false;
    }
  }
  return true;
}
/** a call that makes text of text: what is given to it ends up in the text */
const TEXT_CALL = /(?:\.(?:Replace|Insert|Remove|Substring|Trim|TrimStart|TrimEnd|PadLeft|PadRight|ToUpper|ToLower|ToUpperInvariant|ToLowerInvariant|Split)|\[string\]::(?:Join|Format|Concat)|\[regex\]::Replace|\s-[ci]?(?:replace|join|split)|\s-f)$/i;
/** an index after a variable: `$lines[0]`, `$map['key']` */
const INDEX = String.raw`(?:\[[^\]\r\n]*\])?`;
/**
 * A variable given a value as a statement: whole, or one of its lines (2026-12-21, at work: `$lines[0] = "import … '../common'"`
 * in a list of lines written to the file was refused as climbing out of the project).
 */
const ASSIGNED_AT = String.raw`\$(\w+)${INDEX}\s*\+?=(?!=)`;
/** A line put into a list as a statement: `$lines.Insert(1, …)`, `$lines.Add(…)`, `[void]$lines.AddRange(…)` (2026-12-21). */
const ADDED_AT = String.raw`\$(\w+)\.(?:Add|AddRange|Insert|InsertRange)\s*\(`;
/** what may come right before a part of a text's value: the start, an opening, an assignment, `+`, or an operator on text */
const VALUE_BEFORE = /(?:^|[(,+={;|@\n]|\s-[ci]?(?:replace|join|split)|\s-f)$/i;

/**
 * The text that is written into a file, taken out of the line (2026-12-03 and 2026-12-04, at work). A step that corrected
 * an import, `(Get-Content f -Raw) -replace "'../common'", "'../../common'" | Set-Content f`, and one that added
 * `import('../infrastructure/input-schema-v2-validator')` to types.ts — the line put in a variable and inserted with
 * `.Replace(`, `.Insert(`, `+` or `-replace` into the text written — were refused as climbing out of the project: the
 * text was resolved against the working folder, as a path, where it is code of the file, relative to it.
 *
 * Where the text written is: piped into Set-Content, Add-Content, Out-File or Tee-Object; `-Value (…)`, Set-Content's
 * positional `(…)` or WriteAllText's text; and what is given to a variable that is only ever used as such text — found
 * again and again, so `$insert` used in `$content`'s value counts once `$content` does. In it, a quoted text that is a
 * part of the value — after the start, `(`, `,`, `=`, `+` or an operator on text, inside parentheses that are values or
 * text calls — is text. A text given to a command (`Get-Content '..\x'`), to a parameter, or to a method of a file is
 * still read as a path, and so is a variable used anywhere as one, and every path a command opens.
 */
function withoutReplacedText(line: string, contentOnly: (name: string) => boolean): string {
  const m = maskStrings(line);
  const strings = [...line.matchAll(new RegExp(STRING, 'g'))].map((s) => [s.index!, s.index! + s[0].length] as const);
  const text = new Set<string>();
  const isText = (name: string) => text.has(name.toLowerCase()) || contentOnly(name);
  const regionsNow = (): Array<[number, number]> => {
    const regions: Array<[number, number]> = [];
    let start = 0;
    for (const part of m.split(/[;\n]/)) {
      const end = start + part.length;
      const pipes = [...part.matchAll(WRITER_PIPE)];
      if (pipes.length > 0) regions.push([start, start + pipes[pipes.length - 1]!.index!]);
      const assigned = new RegExp(String.raw`^\s*${ASSIGNED_AT}`).exec(part);
      if (assigned && isText(assigned[1]!)) regions.push([start + assigned[0].length, end]);
      // what is put into a list: inside the call's parentheses
      const added = new RegExp(String.raw`^\s*(?:\[void\]\s*)?${ADDED_AT}`, 'i').exec(part);
      if (added && isText(added[1]!)) {
        const open = start + added[0].length - 1;
        regions.push([open + 1, closing(m, open)]);
      }
      start = end + 1;
    }
    for (const c of m.matchAll(CONTENT_PAREN)) {
      const open = c.index! + c[0].length - 1;
      regions.push([open + 1, closing(m, open)]);
    }
    for (const c of m.matchAll(WRITE_ALL)) {
      const open = c.index! + c[0].length - 1;
      const close = closing(m, open);
      // The text is the call's second argument: after its first comma at its own level.
      let depth = 0;
      for (let i = open + 1; i < close; i += 1) {
        if (m[i] === '(') depth += 1;
        else if (m[i] === ')') depth -= 1;
        else if (m[i] === ',' && depth === 0) {
          regions.push([i + 1, close]);
          break;
        }
      }
    }
    return regions;
  };
  const partOfText = (regions: Array<[number, number]>, at: number) =>
    regions.some(([from, to]) => at >= from && at < to && VALUE_BEFORE.test(m.slice(from, at).trimEnd()) && inTheValue(m, from, at));
  const directLead = new RegExp(`(?:${CONTENT_LEAD})$`, 'i');

  /*
   * The variables used only as text written. Every variable given a value starts as one, and one used anywhere else —
   * as a path, given to a command — stops being one, until none changes: so `$c = $c.Insert(…)`, read in its own next
   * value, and `$insert`, used in `$c`'s, are text when `$c` is written, and `$p` given to Get-Content never is.
   */
  const names = [...new Set([...m.matchAll(new RegExp(ASSIGNED_AT, 'g')), ...m.matchAll(new RegExp(ADDED_AT, 'gi'))].map((a) => a[1]!.toLowerCase()))];
  // A variable reached by its name (Get-Variable, variable:) cannot be followed: then none is taken for text.
  if (!/\b(?:Get|Set|New)-Variable\b|\bvariable:/i.test(line)) names.forEach((n) => text.add(n));
  for (let round = 0; round < 12; round += 1) {
    const regions = regionsNow();
    let shrank = false;
    for (const name of [...text]) {
      // `$name`, `${name}`, `$script:name`, and `@name` — splatted into a command, as its parameters
      const uses = [...line.matchAll(new RegExp(String.raw`[$@]\{?(?:script:|global:|local:|using:|private:)?${name}\b\}?(?!${INDEX}\s*\+?=(?!=))`, 'gi'))].map((u) => u.index!);
      const ok = uses.every((at) => {
        // inside a double-quoted text: as text when that whole text is
        const inside = strings.find(([s, e]) => at > s && at < e);
        const where = inside ? inside[0] : at;
        if (partOfText(regions, where)) return true;
        if (inside) return false;
        const after = m.slice(at);
        return (
          directLead.test(m.slice(0, at)) ||
          new RegExp(String.raw`^\$${name}\s*\|\s*(?:Set-Content|Add-Content|Out-File)\b`, 'i').test(after) ||
          // a line put into it, as a statement: what is put in is read in its own region
          new RegExp(String.raw`^\$${name}\.(?:Add|AddRange|Insert|InsertRange)\s*\(`, 'i').test(after) ||
          // only asked about: where something is in it, how long it is, whether it holds something — a number or a yes
          new RegExp(String.raw`^\$${name}\s*(?:\.(?:IndexOf|LastIndexOf|IndexOfAny|Contains|StartsWith|EndsWith|Equals)\s*\(|\.(?:Length|Count)\b|\s-[ci]?(?:not)?(?:match|like|contains|eq|ne)\b)`, 'i').test(after)
        );
      });
      if (!ok) {
        text.delete(name);
        shrank = true;
      }
    }
    if (!shrank) break;
  }

  const regions = regionsNow();
  if (regions.length === 0) return line;
  let out = line;
  for (const [s, e] of [...strings].reverse()) {
    if (partOfText(regions, s) && !expands(line.slice(s, e))) out = `${out.slice(0, s)}''${out.slice(e)}`;
  }
  return out;
}

/*
 * Text that a command only compares, searches for or prints — never opens (2026-12-04, at work: an import corrected or
 * looked for, `from '../infrastructure/dps-enrichement'`, was refused as climbing out of the project to
 * C:\Projects\infrastructure\…: the specifier is relative to the file that imports it, and here it was not a path at all).
 * Taken out: the operand of -Pattern, -match, -like, -contains, -in, -eq, -ne, -split and their c/i/not forms; of
 * .Contains( .IndexOf( .LastIndexOf( .StartsWith( .EndsWith( .Split( .Equals( and [regex]::…; the pattern of a search
 * tool (Select-String, git grep, rg, grep, findstr, git log -S/-G); what Write-Host prints, and what Write-Output/echo
 * print into nothing or into a file; and a text that starts a statement and is piped or redirected into a file. A text
 * in double quotes holding `$(…)` runs that code, so it is always read; and so is every path a command opens.
 */
const TEXTS = String.raw`(?:${TEXT_VALUE}(?:\s*,\s*${STRING})*)`;
/** a double-quoted text (or here-string) with `$(…)` in it: that part is code, which runs */
const expands = (text: string) => /(?:^|[^`])\$\(/.test(text) && /^@?\(?\s*@?"/.test(text);
/** a search tool's option that takes a value (a file, a glob, a count): never a plain switch before the pattern */
const VALUE_OPTION = String.raw`(?:Path|LiteralPath|Include|Exclude|Encoding|Context|f|-file|g|t|T|A|B|C|m|-glob|-type|-type-not|-max-count|-context|-after-context|-before-context)`;
const PATTERN_LEAD = new RegExp(
  String.raw`(-Pattern\s+|-[ci]?(?:not)?(?:match|like|contains|in)\s+|-[ci]?(?:eq|ne|split)\s+|` +
    String.raw`\.(?:Contains|IndexOf|LastIndexOf|StartsWith|EndsWith|Split|Equals)\s*\(\s*|` +
    String.raw`\[regex\]::(?:Match|Matches|IsMatch|Split)\s*\((?:[^,()]|\([^()]*\))*,\s*|\[regex\]::Escape\s*\(\s*|` +
    String.raw`\bgit\s+(?:log|diff|show)\b[^;|&\n]*?\s-[SG]\s*|` +
    String.raw`\b(?:git\s+(?:-C\s+(?:${STRING}|\S+)\s+)?grep|rg|e?grep|findstr|Select-String|sls|ag|ack)\b` +
    String.raw`(?:\s+(?:-${VALUE_OPTION}\s+(?:${STRING}|[^\s;|&()]+)|-e|--regexp|[-/](?!${VALUE_OPTION}(?![\w-]))[\w-]+(?:[=:](?:${STRING}|[^\s;|&()]+))?))*\s+|` +
    String.raw`\bWrite-Host\b(?:\s+-\w+(?:\s+[^\s;|&()'"-]\S*)?)*\s+)(${TEXTS})`,
  'gi',
);
/** Write-Output / echo: the text printed, when it goes nowhere or into a file (piped on into a command it may be a path) */
const PRINTED = new RegExp(
  String.raw`(\b(?:Write-Output|echo)\s+)(${TEXTS})(?=\s*(?:$|[;}\n]|>>?|\|\s*(?:Set-Content|Add-Content|Out-File|Tee-Object)\b))`,
  'gim',
);
/** a text that starts a statement and is written into a file: `'…' | Set-Content f`, `"…" > f` */
const PIPED_TEXT = new RegExp(
  String.raw`(?<=(?:^|[;{(\n=])\s*)(${TEXTS})(?=\s*(?:>>?|\|\s*(?:Set-Content|Add-Content|Out-File|Tee-Object)\b))`,
  'gi',
);
function withoutPatternText(line: string): string {
  return line
    .replace(PATTERN_LEAD, (m, lead: string, text: string) => (expands(text) ? m : `${lead}''`))
    .replace(PRINTED, (m, lead: string, text: string) => (expands(text) ? m : `${lead}''`))
    .replace(PIPED_TEXT, (m: string) => (expands(m) ? m : "''"));
}

/*
 * A module's own relative specifier in code the step writes: `from '../common'`, `import('../x')`, `require('../x')`,
 * `export * from '../x'`, `jest.mock('../x')` (2026-12-22, at work, a third time). It is relative to the file it is written
 * into, not to the working folder, and no command opens it. Each new way of writing the text — a StringBuilder, a function,
 * `sc`, a hashtable of edits, a ForEach — was another refusal, because the text written was found form by form; this reads
 * the specifier itself, wherever it stands. It is taken out only when a file the command names is deep enough for it to stay
 * in the project from there (`../common` from rules-engine/src/x.ts does; `../../../x` from src/x.ts does not), and never
 * when the command runs code (`node -e`, a pipe into an interpreter, `iex`): there `require('../x')` is read from the
 * working folder, and is a path.
 */
const MODULE_SPEC = /(\b(?:from|import|require|mock|requireActual|importActual|doMock)\s*\(?\s*)(''|""|`"|'|"|`)((?:\.\.[\\/])*\.\.(?=[\\/'"`])[^'"`\s;)]*)/g;
const RUNS_CODE = /\b(?:node|deno|bun|tsx|ts-node|npx\s+tsx)(?:\.exe|\.cmd)?\b[^|;\n]*?\s(?:-e|--eval|-p|--print)\b/i;

/** how many folders deep inside its project root a relative path the command names leads: the folder a file is in */
function namedDepth(command: string, c: Confinement): number {
  let deepest = 0;
  const depthOf = (where: string) => {
    const root = c.roots.filter((r) => isWithin(where, [r])).sort((a, b) => b.length - a.length)[0];
    if (!root) return 0;
    return win32.relative(root, where).split(/[\\/]/).filter(Boolean).length;
  };
  deepest = depthOf(win32.resolve(c.cwd));
  for (const t of tokens(command)) {
    if (!/[\\/]/.test(t) || CLIMBS.test(t) || /^[\\/]|^[a-z][\w+.-]*:\/\//i.test(t)) continue;
    const where = win32.resolve(c.cwd, t);
    // a file names the folder it is in; a name with no extension may be a folder itself
    const folder = /\.[A-Za-z0-9]{1,8}$/.test(t) ? win32.dirname(where) : where;
    deepest = Math.max(deepest, depthOf(folder));
  }
  return deepest;
}

function withoutModuleSpecifiers(line: string, command: string, c: Confinement): string {
  if (RUNS_TEXT.test(command) || RUNS_CODE.test(command)) return line;
  let depth: number | undefined;
  return line.replace(MODULE_SPEC, (m, lead: string, quote: string, spec: string) => {
    depth ??= namedDepth(command, c);
    const levels = spec.split(/[\\/]/).filter((s) => s === '..').length;
    return levels <= depth ? `${lead}${quote}module` : m;
  });
}

/** Every whitespace- or separator-delimited token, quoted content split the same way. */
function tokens(command: string): string[] {
  const out: string[] = [];
  const rest = command.replace(QUOTED, (_whole, _q, inner: string) => {
    // Split like the rest of the line: `URL('../x'` inside a double-quoted string is the token `../x`.
    out.push(...inner.split(/[\s;|&<>(){},'"]+/));
    return ' ';
  });
  out.push(...rest.split(/[\s;|&<>(){},]+/));
  // An argument written `name=value` or `-Name:value` carries its path after the separator.
  return out
    .filter(Boolean)
    .flatMap((t) => {
      const m = /^-{1,2}[\w-]+[:=](.+)$/.exec(t) ?? /^[\w.-]+=(.+)$/.exec(t);
      return m ? [t, m[1]!] : [t];
    });
}

/** Every drive-absolute path in a command, quoted ones whole even when they hold spaces. */
function drivePaths(command: string): string[] {
  const found: string[] = [];
  const rest = command.replace(QUOTED, (whole, _q, inner: string) => {
    // A quoted string may carry several paths — `cmd /c "copy C:\a C:\b"` — so each one runs from
    // where it starts to where the next begins, rather than the first swallowing the rest.
    const starts = [...inner.matchAll(DRIVE_START)].map((m) => m.index ?? 0);
    starts.forEach((start, i) => found.push(inner.slice(start, starts[i + 1] ?? inner.length).trim()));
    return ' '.repeat(whole.length);
  });
  for (const m of rest.matchAll(DRIVE_BARE)) found.push(m[1]!);
  for (const m of command.matchAll(FILE_URI)) found.push(m[1]!);
  return found;
}

// --- the machine, as opposed to the project -----------------------------------------------

const PROVIDERS = /\b(?:HKLM|HKCU|HKCR|HKU|HKCC):|\bRegistry::|\bCert:\\|\bWSMan:\\/i;

/** Cmdlet families that manage the computer. Each entry is a reason a person would recognise. */
const MACHINE: Array<{ what: string; pattern: RegExp }> = [
  { what: 'services', pattern: /\b(?:Get|Set|New|Remove|Start|Stop|Restart|Suspend|Resume)-Service\b/i },
  { what: 'the network and the firewall', pattern: /\b\w+-Net(?:Firewall\w*|IPAddress|IPConfiguration|IPInterface|Adapter\w*|Route|NeighborCache|ConnectionProfile|Nat\w*|Qos\w*)\b|\b\w+-DnsClient\w*\b/i },
  { what: 'local users and groups', pattern: /\b\w+-Local(?:User|Group|GroupMember)\b/i },
  { what: 'the clock, the locale and the time zone', pattern: /\bSet-(?:Date|TimeZone|Culture|WinSystemLocale|WinUserLanguageList|WinHomeLocation)\b/i },
  { what: 'Windows features and packages', pattern: /\b\w+-(?:WindowsOptionalFeature|WindowsFeature|WindowsCapability|WindowsPackage|AppxPackage|AppxProvisionedPackage)\b/i },
  { what: 'machine-wide PowerShell modules', pattern: /\b(?:Install|Uninstall|Update)-(?:Module|Package|Script|PackageProvider|PSResource)\b|\b(?:Register|Set|Unregister)-PSRepository\b/i },
  { what: 'disks and volumes', pattern: /\b\w+-(?:Disk|PhysicalDisk|VirtualDisk|Partition|Volume|StoragePool)\b/i },
  { what: 'the execution policy', pattern: /\bSet-ExecutionPolicy\b/i },
  { what: 'printers', pattern: /\b\w+-Printer\w*\b/i },
  { what: 'the computer itself', pattern: /\b(?:Rename|Add|Remove|Checkpoint|Restore|Stop|Restart)-Computer\b|\b(?:Enable|Disable)-(?:PSRemoting|WSManCredSSP|ComputerRestore)\b/i },
  { what: 'BitLocker and the TPM', pattern: /\b\w+-(?:BitLocker\w*|Tpm\w*)\b/i },
  { what: 'network shares', pattern: /\b\w+-(?:SmbShare|SmbMapping|SmbServerConfiguration)\b/i },
];

/** Installs that land outside the project, and the ordinary way to do the same inside it. */
const GLOBAL_INSTALL: Array<{ what: string; pattern: RegExp; instead: string }> = [
  { what: 'a global npm or pnpm install', pattern: /\b(?:npm|pnpm)(?:\.cmd)?\b[^|;&\n]*\s(?:-g|--global|--location[= ]global)(?=\s|$)/i, instead: 'install it into the project (`npm install -D <pkg>`) and run it with `npx`' },
  { what: 'a global yarn install', pattern: /\byarn(?:\.cmd)?\s+global\s+add\b/i, instead: 'add it to the project (`yarn add -D <pkg>`)' },
  { what: 'a global bun install', pattern: /\bbun(?:\.exe)?\b[^|;&\n]*\s(?:-g|--global)(?=\s|$)/i, instead: 'add it to the project (`bun add -d <pkg>`)' },
  { what: 'a global .NET tool', pattern: /\bdotnet(?:\.exe)?\s+tool\s+(?:install|update)\b[^|;&\n]*\s(?:-g|--global)(?=\s|$)/i, instead: 'use a local tool manifest (`dotnet new tool-manifest`, then `dotnet tool install <tool>`)' },
  { what: '`cargo install`, which installs into the user profile', pattern: /\bcargo(?:\.exe)?\s+install\b/i, instead: 'add it as a dependency of the project' },
  { what: '`go install`, which installs outside the module', pattern: /\bgo(?:\.exe)?\s+install\b/i, instead: 'run it with `go run <pkg>@<version>` from the project' },
];

/**
 * `pip install` into whatever Python is first on the PATH — the machine's, not the project's.
 * Allowed when the interpreter or pip is itself a path inside the project (a `.venv`), which the
 * path check then confirms, or when the install is aimed at a folder with `--target`/`--prefix`.
 */
function pipRefusal(command: string): string | null {
  const m = /(?:^|[\s;|&(])(["']?)([^\s"';|&()]*?)(pip3?|python3?|py)(?:\.exe)?\1\b[^|;&\n]*?\binstall\b[^|;&\n]*/i.exec(command);
  if (!m) return null;
  const clause = m[0];
  if (!/\b(?:pip3?)\b[^|;&\n]*\binstall\b|-m\s+pip\s+install\b/i.test(clause)) return null;
  if (/\s--user\b/i.test(clause)) return 'refused: `pip install --user` installs into the operator\'s profile, outside the project. Create a virtual environment in the project (`python -m venv .venv`) and install into that (`.venv\\Scripts\\python -m pip install <pkg>`).';
  const qualified = /[\\/]/.test(m[2] ?? '');
  const aimed = /\s(?:--target|-t|--prefix|--root)(?:[\s=])/i.test(clause);
  if (qualified || aimed) return null;
  return 'refused: `pip install` with the Python on the PATH installs into the machine\'s own Python, outside the project. Create a virtual environment in the project (`python -m venv .venv`) and install into that: `.venv\\Scripts\\python -m pip install <pkg>`.';
}

// --- the verdict ---------------------------------------------------------------------------

function outside(what: string, c: Confinement): string {
  return (
    `refused: ${what} — this runner works only inside the project folders (${c.roots.join(', ')}), and ` +
    'nothing outside them is the task\'s business. Use a path inside the project. If the task genuinely ' +
    'needs something from elsewhere on the machine — another worktree of this repository is elsewhere too — say so in ' +
    '`notes` and end `blocked`, naming the folder: the operator adds it in Settings → Projects, or opens it as the chat\'s ' +
    'folder, and sends the task again. No answer to a question of yours does that, so do not offer it as one.'
  );
}

/**
 * Why a command reaches outside the project, or null.
 *
 * Checked in order of how plainly the command says it, so the reason given is the most specific one:
 * the machine's own settings first, then an install that lands outside, then any path at all.
 */
export function confinementRefusal(command: string, c: Confinement): string | null {
  return outsidePath(command, c)?.reason ?? null;
}

/** The same, with the full path it is about where it is one path on the disk (2026-12-30, for `otherFolder.ts`). */
export function outsidePath(command: string, c: Confinement): { reason: string; path?: string } | null {
  if (PROVIDERS.test(command)) {
    return { reason: outside('the registry and the other non-file providers belong to the machine, not the project', c) };
  }
  for (const { what, pattern } of MACHINE) {
    if (pattern.test(command)) return { reason: outside(`this manages ${what}, which is the computer's, not the project's`, c) };
  }
  for (const { what, pattern, instead } of GLOBAL_INSTALL) {
    if (pattern.test(command)) {
      return { reason: `refused: ${what} lands outside the project folders. ${instead[0]!.toUpperCase()}${instead.slice(1)}.` };
    }
  }
  const pip = pipRefusal(command);
  if (pip) return { reason: pip };

  // Paths are read from the command line without the text it writes into a file: see `withoutWrittenText`.
  const line = withoutModuleSpecifiers(withoutWrittenText(command), command, c);
  const env = ENV_LOCATION.exec(withoutOwnTemp(line));
  if (env) return { reason: outside(`\`${env[0]}\` is a location on the machine — the operator's profile or the system — not in the project`, c) };
  if (HOME_VAR.test(line) || TILDE.test(line)) {
    return { reason: outside('`~` and `$HOME` are the operator\'s profile, not the project', c) };
  }
  if (UNC.test(line)) return { reason: outside('a network share is not the project', c) };
  if (CD_TO_ROOT.test(line)) return { reason: outside('this changes to the root of the drive', c) };
  /*
   * A drive alone — `cd D:`, `Set-Location "D:"`, `D:` as a statement, `Get-ChildItem D:` — is that drive's current folder
   * (third hunt, 2026-11-20). Read outside quotes, or after a change of location: `{ c: 1, d: 2 }` in code is not one.
   */
  const lone = [...line.replace(QUOTED, ' ').matchAll(LONE_DRIVE)].map((m) => m[1]!);
  const cdDrive = CD_TO_DRIVE.exec(line);
  if (cdDrive) lone.push(cdDrive[1]!);
  for (const d of lone) {
    const where = win32.resolve(c.cwd, d);
    if (!isWithin(where, c.roots)) return { reason: outside(`\`${d}\` is ${where}, outside the project`, c), path: where };
  }

  for (const p of drivePaths(line)) {
    if (!isWithin(p, c.roots)) return { reason: outside(`\`${p}\` is outside the project`, c), path: p };
  }
  for (const t of tokens(line)) {
    if (CLIMBS.test(t)) {
      const resolved = win32.resolve(c.cwd, t);
      if (!isWithin(resolved, c.roots)) return { reason: outside(`\`${t}\` climbs out of the project to ${resolved}`, c), path: resolved };
      continue;
    }
    const fromRoot = rootRelative(t, c.cwd);
    if (fromRoot && !isWithin(fromRoot, c.roots)) return { reason: outside(`\`${t}\` is ${fromRoot}, outside the project`, c), path: fromRoot };
  }
  return null;
}

/**
 * Where a path written without its drive's letter leads, or null when the word is not one (third hunt, 2026-11-20):
 * `\Users\x\.ssh\id_rsa` and `/Users/x` from the root of the folder's drive, `D:x.txt` and `D:` on another drive's
 * current folder. Only `X:\` paths, shares and `..` were read, so `Get-Content \Users\<name>\.ssh\id_rsa` sent the key
 * to the chat. A word led by a separator is a path only when its first part is there at the drive's root — `\d+` in a
 * pattern, `/p:Configuration=Release`, `/s` and `/api/users` are not — and a separator alone is not read here
 * (`.Replace('\', '/')`; a change to the root is `CD_TO_ROOT`'s).
 */
function rootRelative(t: string, cwd: string): string | null {
  /*
   * `D:` alone, or with what reads as a path after it (`D:x.txt`, `D:dir\x`), or a name there on that drive: not the
   * `{d:1}` of an object written inline. On the folder's own drive it resolves into the folder, as PowerShell does.
   */
  const drive = /^[A-Za-z]:(?![\\/])(.*)$/.exec(t);
  if (drive) {
    const where = win32.resolve(cwd, t);
    return drive[1] && (/[.\\/]/.test(drive[1]) || existsSync(where)) ? where : null;
  }
  if (!/^[\\/](?![\\/])/.test(t)) return null;
  const first = t.slice(1).split(/[\\/]/)[0] ?? '';
  if (!first || /[*?<>|":]/.test(first)) return null;
  return existsSync(win32.resolve(cwd, `\\${first}`)) ? win32.resolve(cwd, t) : null;
}
