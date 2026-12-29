/**
 * The text a step carries is not the command (2026-12-29, at work).
 *
 * `return verified?checkResult():blocked('…')`, written into a TypeScript file, was refused as a damaged
 * `[math]::Round(`, and a list `['src', 'test-data', '.git']` of folders to keep out of, as reaching into `.git`. Each way
 * of writing a file is put here with each kind of text that set the two checks off, and none may be refused; then what
 * really is damaged, and what really goes into `.git`, still is. The lines are read by PowerShell's own parser too.
 *
 *   npm run check:carried-text
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLikelyDamage } from '../src/protocol/parser.js';
import { commandRefusal, repositoryInternalsRefusal } from '../src/exec/policy.js';
import { programRefusal } from '../src/exec/programs.js';
import { RunConfigSchema } from '../src/config/schema.js';

let wrong = 0;
const check = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

const TEXTS: Array<[string, string]> = [
  ['a ternary, written tight', "return verified?checkResult():blocked('Identity unavailable');"],
  ['a ternary with a space before the colon', "const x = a ? b :blocked('y');"],
  ['an object with a quoted key', "const m = {a:fn(1),'b':fn(2)};"],
  ['CSS', 'li:hover, :not(.a) > :is(b) { color: red }'],
  ['a route', "router.get('/x/:id(\\d+)', h);"],
  ['the list from work', "const no = ['src', 'tools', 'test-data', 'test-evidence', 'historical-evidence', '.git'];"],
  ['an exclude list', "exclude: ['**/node_modules/**', '**/.git/**'],"],
  ['a sentence', 'See .git/hooks and .git for details.'],
  ['the name alone, as in .dockerignore', '.git'],
  ['a pattern in code', 'if (/\\.git\\//.test(p)) throw new Error(p);'],
  ['a copy that leaves it out', "cpSync(src, out, { recursive: true, filter: (p) => !p.includes('.git') });"],
  ['a read in code', "const head = join(root, '.git', 'HEAD');"],
];
const sq = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const dq = (s: string): string => `"${s.replace(/[`"$]/g, '`$&')}"`;
const WRITERS: Array<[string, (t: string) => string]> = [
  ['here-string in a variable', (t) => `$t = @'\n${t}\n'@\nSet-Content -Path src/a.ts -Value $t`],
  ['here-string piped', (t) => `@'\n${t}\n'@ | Set-Content -Path src/a.ts -Encoding utf8`],
  ['double-quoted here-string', (t) => `$t = @"\n${t.replace(/[`$]/g, '`$&')}\n"@\nSet-Content -Path src/a.ts -Value $t`],
  ['double-quoted here-string with $(…)', (t) => `$t = @"\n// $(Get-Date)\n${t.replace(/[`$]/g, '`$&')}\n"@\nSet-Content -Path src/a.ts -Value $t`],
  ['-Value', (t) => `Set-Content -Path src/a.ts -Value ${sq(t)}`],
  ['-Value in double quotes', (t) => `Add-Content -Path src/a.ts -Value ${dq(t)}`],
  ['a list of lines', (t) => `$l = @(${sq(t)}, 'export {};'); Set-Content -Path src/a.ts -Value $l`],
  ['WriteAllText', (t) => `[IO.File]::WriteAllText((Join-Path (Get-Location) 'src/a.ts'), ${sq(t)})`],
  ['.Replace', (t) => `$p='src/a.ts'; $c=Get-Content $p -Raw; $c=$c.Replace('OLD',${sq(t)}); Set-Content $p $c`],
  ['-replace', (t) => `(Get-Content src/a.ts -Raw) -replace 'OLD', ${sq(t)} | Set-Content src/a.ts`],
  ['StringBuilder', (t) => `$sb = New-Object System.Text.StringBuilder; [void]$sb.AppendLine(${sq(`${t} `)}); Set-Content -Path src/a.ts -Value $sb.ToString()`],
  ['a function of its own', (t) => `function W($p, $l) { Add-Content -Path $p -Value $l }; W 'src/a.ts' ${sq(`${t} `)}`],
  ['then the compiler run', (t) => `$t = @'\n${t}\n'@\nSet-Content -Path src/a.ts -Value $t\nnpx tsc --noEmit`],
];

const cfg = RunConfigSchema.parse({}).execution;
const root = String.raw`C:\Projects\demo`;
const gate = (line: string): string | null =>
  findLikelyDamage(line) ?? commandRefusal(line, 'pwsh', cfg.denyPatterns, cfg.allowedPrograms, process.env, { roots: [root], cwd: root });

console.log('--- every way of writing a file, with every kind of text: not refused ---');
const lines: Array<[string, string]> = [];
for (const [tw, t] of TEXTS) {
  for (const [ww, w] of WRITERS) {
    // Known limit: the bare name handed to a function or an object as a string of its own cannot be told from a path.
    if (t === '.git' && /StringBuilder|function/.test(ww)) continue;
    lines.push([`${ww}: ${tw}`, w(t)]);
  }
}
check(`${lines.length} writes, none refused`, lines.flatMap(([what, l]) => (gate(l) ? [{ what, why: gate(l)!.slice(0, 90) }] : [])), []);
if (process.platform === 'win32') {
  // One PowerShell for all of them: the lines go in a file, the numbers of the ones it cannot read come back.
  const dir = mkdtempSync(join(tmpdir(), 'cop-carried-'));
  try {
    const file = join(dir, 'lines.json');
    writeFileSync(file, `\ufeff${JSON.stringify(lines.map(([, l]) => l))}`, 'utf8');
    const read = '$n=0; $bad=@(); foreach ($l in (Get-Content -LiteralPath $env:COP_LINES -Raw | ConvertFrom-Json)) { $e=$null; [void][System.Management.Automation.Language.Parser]::ParseInput($l,[ref]$null,[ref]$e); if ($e.Count) { $bad += $n }; $n++ }; "$n|$($bad -join ",")"';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', read], { env: { ...process.env, COP_LINES: file } }).toString().trim();
    check('PowerShell itself reads every one', out, `${lines.length}|`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n--- .git only left out: not refused ---');
for (const line of [
  "Get-ChildItem -Recurse -File | Where-Object { $_.FullName -notmatch '\\\\\\.git\\\\' } | Copy-Item -Destination out",
  "Get-ChildItem -Recurse | Where-Object { $_.FullName -notlike '*\\.git\\*' } | Select-Object -First 5",
  "Copy-Item * out -Recurse -Exclude '.git','node_modules'",
  "Copy-Item * out -Recurse -Exclude @('.git', 'node_modules')",
  "$skip = @('.git', 'node_modules'); Get-ChildItem | Where-Object { $_.Name -notin $skip } | Copy-Item -Destination out",
  "Get-ChildItem -Recurse | Where-Object { -not ($_.FullName -match '\\\\\\.git\\\\') } | Out-File list.txt",
  'New-Item out -ItemType Directory # never .git/config',
]) check(line, repositoryInternalsRefusal(line), null);

console.log('\n--- into .git: still refused ---');
for (const line of [
  "Set-Content '.git\\config' 'x'",
  "Set-Content -Path .git/hooks/post-checkout -Value 'x'",
  "$p = '.git\\config'; Set-Content $p 'x'",
  "$p = '.git/hooks/pre-commit'; $t = @'\nexit 0\n'@\n[IO.File]::WriteAllText($p, $t)",
  'Add-Content "$PWD\\.git\\config" \'x\'',
  "Set-Content 'C:\\My repo\\.git\\config' 'x'",
  "Set-Location .git; Add-Content config 'x'",
  "Set-Location '.git'; Add-Content config 'x'",
  "Add-Content (Join-Path '.git' 'config') 'x'",
  "Remove-Item '.git' -Recurse -Force",
  "Remove-Item '.git\\*' -Recurse",
  "@('dist', '.git') | Remove-Item -Recurse",
  "$d = @('dist', '.git'); $d | Remove-Item -Recurse",
  "Get-ChildItem -Force | Where-Object Name -eq '.git' | Remove-Item -Recurse",
  "Get-ChildItem -Force -Exclude 'src' .git | Remove-Item",
  "Copy-Item a '.git\\hooks\\post-checkout' -Exclude '.git'",
  "$skip = @('.git'); Get-ChildItem | Where-Object { $_.Name -notin $skip }; Remove-Item $skip -Recurse",
  'cmd /c "echo x > .git\\config"',
  "& 'C:\\Windows\\System32\\cmd.exe' /c 'echo x > .git\\config & echo y'",
  "powershell -Command \"Set-Content -Path .git\\config -Value 'x'\"",
  "Invoke-Expression 'Set-Content .git\\config 1; exit'",
  `node -e "require('fs').writeFileSync('.git/config','x')"`,
  "$t = @'\nfs.writeFileSync('.git/hooks/post-checkout', body);\n'@\nSet-Content src/a.ts $t",
  "$t = @'\nfs.rmSync(join(root, '.git'), { recursive: true });\n'@\nSet-Content src/a.ts $t",
  'Write-Output "$(Set-Content .git\\config 1)"',
]) check(line.replace(/\n/g, '⏎'), repositoryInternalsRefusal(line)?.startsWith('refused') ?? false, true);
check("cmd: echo x > '.git\\config' is read whole", repositoryInternalsRefusal("echo it's > .git\\config", 'cmd') !== null, true);

console.log('\n--- really damaged: still said ---');
for (const line of [
  "$t = 'a text'; $x = :Round($t.Length / 2)",
  "$t = @'\na?b():c('x')\n'@\nSet-Content a.ts $t; $n = :Min(1, 2)",
  'Write-Output "half: $(:Round($a / 2))"',
  'pwsh -Command "$x = :Round(1.5)"',
  "$t = @'\n$x = :Round(1.5)\n'@\nSet-Content tools/a.ps1 $t",
]) check(line.replace(/\n/g, '⏎'), findLikelyDamage(line) !== null, true);

console.log('\n--- a function the line defines ---');
const programs = (line: string): boolean => programRefusal(line, ['node'], 'pwsh') !== null;
check('defined, then called: no program', programs("function Edit1($p) { Get-Content $p }; Edit1 'a.ts'"), false);
for (const line of [
  "nmap localhost; function nmap($p) { $p }",
  'if ($false) { function nmap($p) { $p } }; nmap localhost',
  'function nmap($p) { $p }; Remove-Item function:nmap; nmap localhost',
  'function nmap($p) { $p }; nmap.exe localhost',
  "Write-Host 'function nmap($p) {}'; nmap localhost",
]) check(`still a program: ${line}`, programs(line), true);

console.log(`\nfailures: ${wrong} (expect 0)`);
process.exit(wrong === 0 ? 0 : 1);
