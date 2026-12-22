/**
 * The techniques this runner refuses outright, whatever the configuration says.
 *
 * `execution.denyPatterns` is the operator's list: editable, sensible, and about damage — a
 * wiped folder, a formatted drive, a reset repository. This is a different list and it exists
 * for a different reader. A security team watching the workstation does not see intent; it sees
 * `certutil.exe` decoding a base64 blob into a `.js` file in `%TEMP%` and something executing
 * it, and it is right to treat that as a compromise, because that is precisely what a malware
 * loader looks like. That the parent process happened to be an automation tool driven by a
 * language model is not exculpatory. It is the whole problem.
 *
 * So these patterns are not defaults. They are not in the config schema, they cannot be edited
 * away, and a `settings.json` written before they existed still gets them. The operator's list
 * is applied on top; it can add, never subtract. A tool that executes commands written by a
 * model has no business leaving its guard rails where the model's own output could one day
 * suggest widening them.
 *
 * What is here, and why each one:
 *
 *   living-off-the-land binaries   `certutil`, `bitsadmin`, `mshta`, `regsvr32`, `rundll32`,
 *                                  `wscript`, `cscript`, `forfiles`, `installutil`. All are
 *                                  signed Microsoft tools with a legitimate purpose and an
 *                                  overwhelmingly illegitimate reputation; every one of them
 *                                  is on every EDR's watch list. None is needed to build, test
 *                                  or inspect a software project, which is all this runner is
 *                                  for, so refusing them costs nothing real.
 *   decode and run                 `-EncodedCommand`, `FromBase64String`, `Invoke-Expression`.
 *                                  The point of encoding a command is that a person reading the
 *                                  log cannot see what it does, and the point of this runner's
 *                                  log is that they can.
 *   fetch and run                  `DownloadString`/`DownloadFile` into execution, `iwr | iex`.
 *                                  Code that arrives at run time was never approved by anybody.
 *   execution out of Temp          Nothing this runner legitimately does lives there: it downloads
 *                                  nothing, and the code a task runs is written into the project
 *                                  by a command step, where it can be read.
 *   tampering and persistence      Defender exclusions, scheduled tasks, Run keys, new services.
 *                                  A build step does not need to outlive the build.
 *
 * Deliberately **not** here: `node`, `npm`, `npx`, `git`, `tsc`, `dotnet`, `python`. They are
 * the job. A guard that stops the work is a guard that gets switched off.
 *
 * And the honest limit, the same one `policy.ts` states about the deny list: this is not a
 * security boundary. It raises the cost of the ordinary accident and the ordinary injected
 * instruction. A determined attacker with a language model to write for them will find a
 * phrasing no regular expression here anticipated. The boundary is a separate Windows account
 * or a sandbox, which the README recommends and which this does not replace.
 */

/** One refused technique: what it is called, how it is recognised, and why it is refused. */
export type DangerousTechnique = {
  /** Short name, used in the refusal and in the log, so the reason is searchable. */
  name: string;
  pattern: RegExp;
  /** Where a pattern alone cannot tell: the whole test, `pattern` then only the shape for a reader. */
  test?: (text: string) => boolean;
  /** One sentence the operator and a reviewer can both act on. */
  why: string;
};

export const DANGEROUS_TECHNIQUES: DangerousTechnique[] = [
  {
    name: 'certutil',
    pattern: /\bcertutil(\.exe)?\b/i,
    why: 'certutil is a certificate tool routinely used to decode base64 payloads and fetch files; every EDR treats it as an indicator of compromise. Use PowerShell to read or convert files.',
  },
  {
    name: 'bitsadmin',
    pattern: /\bbitsadmin(\.exe)?\b/i,
    why: 'bitsadmin transfers files in the background out of sight of the run log. This runner downloads nothing; write what is needed in the step itself.',
  },
  {
    name: 'script-host',
    pattern: /\b(wscript|cscript|mshta)(\.exe)?\b/i,
    why: 'the Windows Script Host and mshta run .js, .vbs, .hta and remote pages as code. Nothing about building or testing a project needs them.',
  },
  {
    name: 'proxy-execution',
    pattern: /\b(regsvr32|rundll32|installutil|msbuild\s+[^|]*\/p:|wmic[^|]*process[^|]*call[^|]*create)\b/i,
    why: 'these run code through a signed Microsoft binary so that it is not the process an observer expects. Run the tool itself instead.',
  },
  {
    name: 'forfiles',
    pattern: /\bforfiles(\.exe)?\b/i,
    why: 'forfiles executes a command per matched file and is a common way to launch something under an innocuous parent. Use Get-ChildItem with a loop.',
  },
  {
    name: 'encoded-command',
    // PowerShell takes any unambiguous prefix, so `-e`, `-en` and `-enc` are the same switch as
    // `-EncodedCommand`; anchoring on the whole word let `powershell -e <blob>` straight past. The
    // short form is tied to a PowerShell invocation and a base64-shaped argument, so that `grep -e`
    // and `node -e` are left alone.
    pattern: /(-|\/)(EncodedCommand|enc)\b|\b(powershell|pwsh)(\.exe)?\b[^|\n]*\s(-|\/)e[a-z]*\s+["']?[A-Za-z0-9+\/=]{16,}/i,
    why: 'an encoded command is a command nobody reading the log can see. Write it out in full.',
  },
  {
    name: 'decode-and-run',
    pattern: /FromBase64String|\bcertutil[^|\n]*-decode\b|\[System\.Text\.Encoding\][^|\n]*GetString\s*\(/i,
    why: 'decoding a blob into code and running it hides what ran. If the content matters, write it to a file in the project and run that.',
  },
  {
    name: 'invoke-expression',
    pattern: /\b(Invoke-Expression|iex)\b/i,
    why: 'Invoke-Expression runs a string as code, so what actually ran is decided at run time and never appears in the step. Call the command directly.',
  },
  {
    name: 'fetch-and-run',
    pattern: /(DownloadString|DownloadFile)\s*\(|\b(Invoke-WebRequest|iwr|curl|wget)\b[^|\n]*\|\s*(iex|Invoke-Expression|bash|sh|pwsh|powershell)\b/i,
    why: 'code fetched at run time was approved by nobody. Write the code out in the step itself — a here-string with Set-Content into a file in the project — and run that file in the next step.',
  },
  {
    name: 'run-from-temp',
    /*
     * The system's Temp, however it is spelled: `%TEMP%` and `%TMP%`, `$env:TEMP`, `$env:TMP` and
     * `${env:TEMP}`, Temp under `%LOCALAPPDATA%`, `%SystemRoot%`, `%windir%` or their `$env:` forms,
     * any `AppData\Local\Temp`, `C:\Temp`, `C:\tmp` and `C:\Windows\Temp` on any drive, and a `/tmp/`
     * that starts a path. Matching the one literal spelling `\AppData\Local\Temp` was matching one
     * of several.
     *
     * Only those. A folder of the project's own called `temp` or `tmp` — `.\temp\seed.js`,
     * `test/tmp/fixture.test.js` — is where a project keeps its seed scripts and fixtures, and
     * refusing it refused honest work in a rule nobody can switch off (found on 2026-10-01, when any
     * path segment named temp counted). The variable names end at a word boundary, so
     * `$env:TEMPLATE_DIR` is not Temp either.
     */
    pattern:
      /(%(?:TEMP|TMP)%|\$\{?env:(?:TEMP|TMP)\b\}?|(?:%(?:LOCALAPPDATA|SystemRoot|windir)%|\$\{?env:(?:LOCALAPPDATA|SystemRoot|windir)\b\}?)[\\\/]Temp[\\\/]|AppData[\\\/]Local[\\\/]Temp[\\\/]|\b[A-Za-z]:[\\\/](?:(?:Windows[\\\/])?Temp|tmp)[\\\/]|(?:^|[\s"'=(])\/tmp\/)[^\s"';|]*\.(exe|js|jse|vbs|vbe|ps1|bat|cmd|hta|wsf|scr|dll|msi)\b/i,
    why: 'this runner never executes anything out of Temp, and it downloads nothing: the code a task runs is written into the project by a command step. A binary or script run from Temp is the shape of a dropper.',
  },
  {
    name: 'defender-tampering',
    pattern: /\b(Add-MpPreference|Set-MpPreference|Remove-MpPreference)\b|\bDefender\b[^|\n]*\b(Disable|Exclusion)\b/i,
    why: 'nothing this runner does requires changing the machine\'s antivirus settings, and doing so is what an attacker does first.',
  },
  {
    name: 'persistence',
    pattern: /\b(schtasks\s+[^|\n]*\/create|New-ScheduledTask|Register-ScheduledTask|New-Service|sc\s+create)\b|\\CurrentVersion\\Run\b/i,
    why: 'a build or test step has no reason to outlive the run. Anything that survives a reboot is persistence and is for a person to set up deliberately.',
  },
  {
    name: 'handler-launch',
    /*
     * Opening a file with whatever program Windows has registered for it — `Invoke-Item`, its alias
     * `ii`, or `Start-Process` given a document rather than a program — and opening a URL, which
     * starts the operator's browser. A build or a test starts the tool it needs by name; it never
     * asks the shell to "open" something. Asking is how a `.hta`, a `.js` or a `.lnk` ends up run by
     * `mshta`, the script host or whatever a shortcut points at, under this runner as the parent,
     * and how a page ends up in the signed-in browser with the bot's process behind it.
     *
     * `Invoke-Item` is matched wherever it is written, with or without an argument, since the name
     * never turns up in prose. `ii` is an ordinary word — "phase ii", "Type II error", a list's
     * "(ii)" — and matching it anywhere refused honest lines (found on 2026-10-01), so it is matched
     * only where PowerShell runs it as a command: after a pipe, at the start of a statement or a
     * block (`;`, `&`, `(`, `{`, a new line, an assignment) with something to open, or at the start
     * of a nested `pwsh`/`powershell`'s command string, which is a command line of its own: after its
     * `-Command` (`-c` and the other short forms, given on the line or in an `-ArgumentList`), or,
     * with no `-File` before it, as its first word after its switches, which Windows PowerShell runs
     * as a command. Within that string, the pipe, statement and block cases above find the rest.
     *
     * Not anywhere after the shell's name: matched so, it refused `Write-Host "Configuring
     * PowerShell, part ii"`, where PowerShell is a word in a message, and `pwsh -File
     * .\migrate.ps1 -Phase ii`, where the words after the script are its own parameters.
     */
    pattern:
      /\bInvoke-Item\b|\|\s*ii(?![\w.\-:\\\/])|(?:^|[;&({\n]|\$[\w:.{}\[\]]+\s*=)\s*[.&]?\s*ii(?:\s+[^\s;|&)}]|\()|\b(?:pwsh|powershell)(?:\.exe)?\b(?:(?:(?![\s'"]-f)[^|;\n])*?[\s'"]-(?:c|co|com|comm|comma|comman|command)\b['"]?(?:\s*,\s*|\s+)|(?:\s+-(?!f)\w+(?::\S+)?(?:\s+(?![-'"])[\w.]+)?)*\s+)["']?ii(?![\w.\-:\\\/])|\b(Start-Process|saps|start)\s+(?:-\w+\s+)*(?:-FilePath\s+)?["']?(?:[^\s"']+\.(hta|vbs|vbe|js|jse|wsf|wsh|lnk|url|scr|cpl|msc|reg|inf|msi|msp|chm|pif)\b|https?:\/\/|ms-\w+:|file:\/\/)/i,
    why: 'a file opened through its registered handler, or a URL opened in the browser, runs whatever Windows has registered for it under this runner. Start the program itself, by name, with the file as its argument.',
  },
  {
    name: 'credential-capture',
    /*
     * Git asks the operator for a password through its own window (2026-10-26, `stepEnv.ts`), and the answer goes from
     * the window straight to git. A step that ran the window itself, or a credential helper, or set git's or ssh's own
     * password and ssh programs, could put up the same window with its own question and catch the answer in its output
     * — which goes to the chat. Git asks for what it needs by itself: `git push`, `git fetch`, `git pull` and
     * `git clone` are not touched by this.
     */
    pattern: /\b(?:git|ssh)-askpass\b|\b(?:GIT_ASKPASS|SSH_ASKPASS(?:_REQUIRE)?|GIT_SSH_COMMAND|GIT_SSH|GCM_[A-Z_]+|GIT_TRACE_REDACT|GIT_CURL_VERBOSE|GIT_TRACE_CURL(?:_NO_DATA)?)\b|\bcore\.(?:askpass|sshCommand)\b|\bcredential\.(?:helper|[\w.-]*\.helper)\b|\bgit-credential(?:-[\w-]+)?\b|\bgit(?:\.exe)?(?:\s+-[-\w.=]+(?:\s+[^\s-][^\s]*)?)*\s+credential(?:-[\w-]+)?\b/i,
    why: 'the password Git asks for goes from its own window straight to git; a step that runs that window, a credential helper or git\'s password settings itself could catch what the operator types. Run git itself — push, fetch, pull, clone — and Git asks for what it needs in its own window.',
  },
  {
    name: 'obfuscated-name',
    /*
     * Not a technique but the shape of hiding one, and worth more than chasing names.
     *
     * Attacking the list above found four ways past it that never touched a banned word:
     * `cert^util` (cmd eats the caret), `cert""util` (the shell eats the empty quotes),
     * `$a='cert'+'util'; & $a`, and `& (Get-Command cert*til)`. Every one runs
     * `certutil` and none of them spells it. Chasing spellings is a race the writer wins, so
     * this matches the hiding instead: a caret or quotes inside a word, a command name assembled
     * from pieces and run, a name resolved by wildcard. None has an honest use in a step that
     * builds or tests a project — an honest step writes the name out.
     *
     * Looked for in the command, never in the text it writes (live run at work, 2026-12-22: Markdown and TypeScript edits
     * refused one after another, the chat sent off to ask for the edits by hand). Matched over the whole line, the shape
     * was found in what is only text: `'It''s'` — PowerShell's own way to write an apostrophe in a quoted string —, a
     * footnote `[^1]` or a regex `'^\d'` in a file's contents, `$text = 'line' + "`n"` building what a file is to hold.
     * So the quoted strings and here-strings are read as what they are (`bareCommand`): text, unless PowerShell runs
     * something inside one (`$(…)` in a double-quoted string, which stays in). A name built from pieces is refused where
     * it is run, not where it is built.
     */
    pattern: /\w\^\w|\w(""|'')\w|&\s*\(?\s*\$\w|\bGet-Command\s+[^\s|]*\*|\$\w+\s*=\s*['"][^'"]*['"]\s*\+/i,
    test: (text) => obfuscatedName(text),
    why: 'the command name is hidden rather than written — a caret or quotes inside a word, a name built from pieces and run, or one resolved by wildcard. Write the command out in full; if it is one of the refused tools, it stays refused however it is spelled. (Text written into a file, in quotes or a here-string, is not looked at for this.)',
  },
];

/**
 * Why this text must not be run, or null.
 *
 * It was written to answer for a command line and for the body of a downloaded script alike, since
 * `pwsh -File payload.ps1` and the `certutil` line inside `payload.ps1` produce the same process
 * tree. There are no downloaded scripts any more; a script a task runs is written by a command
 * step whose text passes through here first.
 */
export function dangerousRefusal(text: string): string | null {
  for (const technique of DANGEROUS_TECHNIQUES) {
    if (technique.test ? technique.test(text) : technique.pattern.test(text)) {
      return `refused: ${technique.name}. ${technique.why}`;
    }
  }
  return null;
}

/** Where a quoted string stood in `bareCommand`'s line: not a word character, so nothing reads it as part of a name. */
const TEXT = '\u0001';

/**
 * The line as PowerShell reads its commands: each quoted string and here-string put as one mark (`TEXT`), what it holds
 * gone — it is text, a file's contents as often as not. Kept as it is: a double-quoted string with `$(` in it, which
 * PowerShell runs; and a quote never closed — cmd, which has no single quotes, runs what follows it.
 *
 * `quotesInWord`: a quoted string with a word character right before it and right after it — `cert''util`,
 * `cert""util`, `ce'rt'util` —, which PowerShell and cmd read as one name with the quotes taken out.
 */
export function bareCommand(text: string): { bare: string; quotesInWord: boolean } {
  let bare = '';
  let quotesInWord = false;
  let i = 0;
  const word = (c: string | undefined): boolean => c !== undefined && /\w/.test(c);
  while (i < text.length) {
    const c = text[i]!;
    // A here-string: @' or @" at the end of a line, to '@ or "@ at the start of one.
    if (c === '@' && (text[i + 1] === "'" || text[i + 1] === '"') && /^[ \t]*\r?\n/.test(text.slice(i + 2))) {
      const q = text[i + 1]!;
      const close = new RegExp(`\\r?\\n[ \\t]*${q}@`, 'g');
      close.lastIndex = i + 2;
      const m = close.exec(text);
      if (m) {
        const body = text.slice(i, m.index + m[0].length);
        bare += q === '"' && body.includes('$(') ? body : TEXT;
        i = m.index + m[0].length;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const d = text[j]!;
        if (c === '"' && d === '`') {
          j += 2;
          continue;
        }
        if (d === c) {
          // '' inside '…', "" inside "…": one quote, the string goes on.
          if (text[j + 1] === c) {
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) {
        bare += text.slice(i);
        break;
      }
      const inner = text.slice(i + 1, j);
      if (word(text[i - 1]) && word(text[j + 1])) quotesInWord = true;
      bare += c === '"' && inner.includes('$(') ? text.slice(i, j + 1) : TEXT;
      i = j + 1;
      continue;
    }
    bare += c;
    i += 1;
  }
  return { bare, quotesInWord };
}

/** Where a variable is run: dot-sourced, started, invoked, or handed to cmd — every way but the call operator. */
function runsVariable(bare: string, name: string): boolean {
  const v = `\\$${name}\\b`;
  const head = '(?:^|[;|\\n({])\\s*';
  return new RegExp(
    [
      `${head}\\.\\s+${v}`,
      `\\b(?:Start-Process|saps|Invoke-Item|ii|Invoke-Command|icm|Invoke-Expression|iex|Start-Job)\\b[^;|\\n]*${v}`,
      `${head}start\\s[^;|\\n]*${v}`,
      `::Start\\(\\s*${v}`,
      `\\]::Create\\(\\s*${v}`,
      `\\bcmd(?:\\.exe)?\\s+\\/[ck]\\s[^;|\\n]*${v}`,
    ].join('|'),
    'i',
  ).test(bare);
}

/** Whether the line hides the name of what it runs (see the technique `obfuscated-name`). */
function obfuscatedName(text: string): boolean {
  const { bare, quotesInWord } = bareCommand(text);
  if (quotesInWord) return true;
  // A caret inside a word (cmd eats it), or PowerShell's backtick inside one (cert`util is certutil).
  if (/\w\^\w|[A-Za-z]`[A-Za-z]/.test(bare)) return true;
  // A name resolved by wildcard: the name may be quoted, so only here-strings are left out.
  const noHereStrings = text.replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g, TEXT);
  if (/\bGet-Command\s+(?:-\w+\s+)*['"]?[^\s|'"]*\*/i.test(noHereStrings)) return true;
  // The call operator on a string built in place: & ('cert' + 'util').
  if (new RegExp(`&\\s*\\(\\s*${TEXT}\\s*\\+`).test(bare)) return true;
  // The call operator on a variable: what it runs cannot be read off the line — unless every value it is given here is a
  // script block, whose commands are on the line and read as any.
  for (const m of bare.matchAll(/&\s*\(?\s*\$(\w+)/g)) {
    const given = [...bare.matchAll(new RegExp(`\\$${m[1]}\\s*=(?!=)\\s*(.)`, 'gi'))].map((g) => g[1]);
    if (given.length === 0 || given.some((g) => g !== '{')) return true;
  }
  // A name built from pieces, run some other way than by the call operator.
  for (const m of bare.matchAll(new RegExp(`\\$(\\w+)\\s*=\\s*${TEXT}\\s*\\+`, 'g'))) {
    if (runsVariable(bare, m[1]!)) return true;
  }
  return false;
}
