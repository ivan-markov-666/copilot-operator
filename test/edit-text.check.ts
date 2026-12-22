/**
 * What a step writes into a file is text, not a command name hidden in it (live run at work, 2026-12-22).
 *
 * Copilot, editing Markdown and TypeScript, had its steps refused one after another as `obfuscated-name`: the shape of a
 * hidden command was found in the text being written — `'It''s'`, PowerShell's own apostrophe in a quoted string; a
 * caret in a regex or a footnote; `$text = 'line' + "`n"` building a file's contents. Sent off, it asked for the edits to
 * be made by hand, and the runner, agreeing with what it proposed, told it they were made.
 *
 * Here every way of writing an edit the chat uses, with every kind of text that set the check off, is put to the gate:
 * none is refused. Each is a line PowerShell itself reads without an error (its parser, where Windows PowerShell is
 * there), so none is a made-up string. And every way of hiding a name the check was written for, and the ones found
 * beside them, stays refused.
 */
import { execFileSync } from 'node:child_process';
import { dangerousRefusal } from '../src/exec/dangerous.js';

let wrong = 0;
const check = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

/** Text a file is given, as it is written in a single-quoted PowerShell string ('' for each apostrophe). */
const TEXTS: Array<[string, string]> = [
  ['an apostrophe in prose', "The guard''s adapter doesn''t change; it''s kept."],
  ['a spread and a call with a quoted name', "  ...sanitizedSecurityOutcome(''SqlInjection''),"],
  ['a relative import', "import { StructuralMatchOptions } from ''../common/structural-validation'';"],
  ['a regex with a caret', "const re = /^ERB_[A-Z]+$/; if (/^\\d+$/.test(x)) {}"],
  ['a Markdown footnote and a power', 'See the note[^1]: 2^10 bytes, a^b in the formula.'],
  ['a TypeScript xor', 'const h = a^b ^ c;'],
  ['a callback written out', "export const ERB_PRODUCT_SETUPS = [{ setup: (p) => p.fill(''x'') }];"],
  ['an empty string in code', "const s = x ?? ''''; const t = y || \"\";"],
  ['a template literal', 'const m = `it is ${n}`;'],
];

/** The ways a step writes a text into a file, `T` standing for the single-quoted text. */
const WRITERS: Array<[string, (t: string) => string]> = [
  ['Set-Content -Value', (t) => `Set-Content -Path docs/a.md -Value '${t}' -Encoding utf8`],
  ['Add-Content', (t) => `Add-Content -Path src/a.ts -Value '${t}'`],
  ['-replace on the whole file', (t) => `(Get-Content src/a.ts -Raw) -replace 'OLD', '${t}' | Set-Content src/a.ts -NoNewline`],
  ['.Replace on the whole file', (t) => `$p = 'src/a.ts'; $c = Get-Content $p -Raw; Set-Content $p $c.Replace('OLD', '${t}') -NoNewline`],
  ['built with +', (t) => `$text = '${t}' + [Environment]::NewLine + '${t}'; Set-Content -Path docs/a.md -Value $text`],
  ['built with + and a backtick-n', (t) => `$new = '${t}' + "\`n"; $c = Get-Content src/a.ts -Raw; Set-Content src/a.ts ($new + $c)`],
  ['a list of lines', (t) => `$lines = @('${t}', '${t}'); Set-Content -Path src/a.ts -Value $lines`],
  ['WriteAllText', (t) => `[IO.File]::WriteAllText((Join-Path (Get-Location) 'src/a.ts'), '${t}')`],
  ['a here-string', (t) => `$t = @'\n${t.replace(/''/g, "'")}\n'@\nSet-Content -Path src/a.ts -Value $t`],
  ['a double-quoted here-string', (t) => `$t = @"\n${t.replace(/''/g, "'").replace(/`/g, '``').replace(/\$/g, '`$')}\n"@\nSet-Content -Path src/a.ts -Value $t`],
  ['a function of its own', (t) => `function Put-Line($p, $l) { Add-Content -Path $p -Value $l }; Put-Line 'docs/a.md' '${t}'`],
  ['a script block run by &', (t) => `$edit = { param($p) Add-Content -Path $p -Value '${t}' }; & $edit 'docs/a.md'`],
  ['a path built with +', (t) => `$p = 'docs/' + 'a.md'; Add-Content -Path $p -Value '${t}'`],
];

const ps = ((): string | null => {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', '1'], { stdio: 'ignore' });
    return 'powershell.exe';
  } catch {
    return null;
  }
})();
/** How many errors PowerShell's own parser finds in the line; null without Windows PowerShell. */
const parseErrors = (line: string): number | null => {
  if (!ps) return null;
  const b64 = Buffer.from(line, 'utf16le').toString('base64');
  const out = execFileSync(ps, ['-NoProfile', '-Command', `$e=$null; $t=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${b64}')); [void][System.Management.Automation.Language.Parser]::ParseInput($t,[ref]$null,[ref]$e); $e.Count`], { encoding: 'utf8' });
  return Number(out.trim());
};

console.log('--- every way of writing an edit, with every kind of text: not refused ---');
const lines: Array<[string, string]> = [];
for (const [tw, text] of TEXTS) for (const [ww, writer] of WRITERS) lines.push([`${ww}: ${tw}`, writer(text)]);
const refused = lines.filter(([, line]) => dangerousRefusal(line) !== null).map(([what, line]) => ({ what, refusal: dangerousRefusal(line)!.slice(0, 40), line }));
check(`${lines.length} edits, none refused`, refused, []);
// What they are: lines PowerShell reads. One parser run for all, each line between markers it cannot mistake.
if (ps) {
  const bad = lines.filter(([, line]) => parseErrors(line) !== 0).map(([what]) => what);
  check('and every one is a line PowerShell itself reads without an error', bad, []);
} else console.log('  (no Windows PowerShell here: the lines are not put to its parser)');

console.log('\n--- every way of hiding a name: still refused ---');
const HIDDEN: Array<[string, string]> = [
  ['a caret inside the name (cmd)', 'cert^util -decode a.b64 a.js'],
  ['empty double quotes inside it', 'cert""util -decode a.b64 a.js'],
  ['empty single quotes inside it', "cert''util -decode a.b64 a.js"],
  ['quotes around part of it', "ce'rt'util -decode a.b64 a.js"],
  ['a backtick inside it', 'cert`util -decode a.b64 a.js'],
  ['the name built up, run by &', "$a='cert'+'util'; & $a -decode a.b64 a.js"],
  ['the name built in place, run by &', "& ('cert' + 'util') -decode a.b64 a.js"],
  ['the name built up, started', "$a = 'cert' + 'util.exe'; Start-Process $a -ArgumentList '-decode','a','b'"],
  ['the name built up, dot-sourced', "$s = '.\\pay' + 'load.ps1'; . $s"],
  ['the name built up, handed to cmd', "$a = 'cert' + 'util'; cmd /c $a -decode a b"],
  ['the name built up, run by Process.Start', "$a = 'cert' + 'util'; [Diagnostics.Process]::Start($a, '-decode a b')"],
  ['the name built up, made a script block', "$a = 'cert' + 'util -decode a b'; & ([ScriptBlock]::Create($a))"],
  ['resolved by wildcard', '& (Get-Command cert*til) -decode a.b64 a.js'],
  ['resolved by a quoted wildcard', "& (Get-Command 'cert*til') -decode a.b64 a.js"],
  ['a variable of unknown value run by &', '& $env:TOOL -decode a b'],
  ['a variable given a string, run by &', "$t = 'C:\\x\\tool.exe'; & $t"],
  ['hidden inside a subexpression of a string', 'Write-Output "$(cert^util -decode a b)"'],
  ['hidden after a quote cmd never closes', "echo it's & cert^util -decode a b"],
];
for (const [what, line] of HIDDEN) check(what, dangerousRefusal(line)?.startsWith('refused: ') ?? false, true);

console.log(`\nfailures: ${wrong} (expect 0)`);
process.exit(wrong === 0 ? 0 : 1);
