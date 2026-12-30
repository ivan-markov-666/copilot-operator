/**
 * The project and nothing else.
 *
 * Before this rule, eighteen operations reaching outside the project were probed against the gate
 * and fourteen of them ran — every cmdlet, every path, the registry, services, a user account —
 * because nothing in the runner knew what "the project" was. The cases below are those eighteen and
 * more, and they are pinned in both directions: what reaches outside is refused, and the ordinary
 * work of a build or a test suite — including the things that merely look like paths, a regex's
 * `\d`, `HEAD~1`, a URL, `$env:PATH` — goes through untouched, because a gate that stops honest
 * work is a gate that gets switched off.
 *
 * Then the places the rule has to reach and nearly did not: a check's own working folder, the file
 * a file check reads (which used to be resolved against the runner's own checkout), and a derived
 * check the gate refuses — which reports as a failure, and so would have been *kept* by the rule
 * "keep a derived check only if it fails now", and then failed the task for ever.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { confinementRefusal, isWithin, projectRoots, sessionRoots } from '../src/exec/confinement.js';
import { staticCheck } from '../src/exec/policy.js';
import { runCheck } from '../src/exec/checks.js';
import { validateDerivedChecks } from '../src/orchestrator/derivedChecks.js';
import { RunConfigSchema } from '../src/config/schema.js';

let wrong = 0;
function check(what: string, got: unknown, want: unknown): void {
  const ok = got === want;
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const c = {
  roots: [String.raw`C:\Projects\rules-tests`, String.raw`C:\Projects\rules-api`, String.raw`C:\My Projects\calc`],
  cwd: String.raw`C:\Projects\rules-tests`,
};

console.log('--- a root is a folder, not a prefix ---');
check('the root itself', isWithin(String.raw`C:\Projects\rules-api`, c.roots), true);
check('inside it', isWithin(String.raw`C:\Projects\rules-api\src\x.ts`, c.roots), true);
check('case does not matter on Windows', isWithin(String.raw`c:\projects\RULES-API\x`, c.roots), true);
check('a folder that merely starts the same is outside', isWithin(String.raw`C:\Projects\rules-api-evil\x`, c.roots), false);
check('the parent is outside', isWithin(String.raw`C:\Projects`, c.roots), false);
check('roots are de-duplicated', projectRoots([String.raw`C:\a`, 'c:\\A\\', '', undefined]).length, 1);

console.log('\n--- ordinary work goes through ---');
for (const cmd of [
  String.raw`Get-ChildItem .\src -Recurse`,
  'npm ci; npm install -D vitest',
  'npm test',
  String.raw`Get-Content C:\Projects\rules-tests\package.json`,
  String.raw`npm --prefix ..\rules-api start`,
  String.raw`Get-Content "C:\My Projects\calc\README.md"`,
  String.raw`$env:PATH = "$PWD\node_modules\.bin;$env:PATH"; npx tsc`,
  'Invoke-WebRequest http://localhost:4400/api/health',
  String.raw`Select-String -Path .\log.txt -Pattern '\d+ errors'`,
  'git log HEAD~1 --oneline',
  'Test-NetConnection localhost -Port 4400',
  'taskkill /PID 1234 /T /F',
  String.raw`python -m venv .venv; .venv\Scripts\python -m pip install -r requirements.txt`,
  String.raw`npx playwright test --config=C:\Projects\rules-tests\playwright.config.ts`,
  // the worked examples level 1 now teaches, which have to obey the rule they sit beside
  String.raw`Get-Content .\package.json`,
  String.raw`Set-Content -Path .\count-tests.ps1 -Value 'x'; pwsh -File .\count-tests.ps1`,
]) {
  check(`runs: ${cmd}`, confinementRefusal(cmd, c), null);
}

console.log('\n--- what reaches outside is refused ---');
for (const cmd of [
  String.raw`Get-Content C:\Users\test657\.ssh\id_rsa`,
  String.raw`Get-Content $env:USERPROFILE\.ssh\id_rsa`,
  String.raw`Get-Content ~\.gitconfig`,
  'Get-ChildItem $HOME',
  String.raw`Set-Content $env:APPDATA\x.txt 'hi'`,
  "Set-Content ${env:LOCALAPPDATA}\\x.txt 'hi'",
  String.raw`type %TEMP%\x.log`,
  String.raw`Remove-Item C:\Windows\Temp\x.log`,
  String.raw`Get-Content ..\..\secrets.txt`,
  String.raw`Set-Location C:\; Get-ChildItem`,
  'cd \\',
  String.raw`Get-Content C:\Projects\rules-tests-evil\x`,
  String.raw`cmd /c "copy C:\Projects\rules-tests\a C:\Windows\b"`,
  String.raw`Get-Content -LiteralPath:C:\Windows\win.ini`,
  'Invoke-WebRequest file:///C:/Users/test657/.ssh/id_rsa',
  String.raw`Get-ChildItem \\fileserver\share`,
  String.raw`Set-ItemProperty HKCU:\Software\X -Name A -Value 1`,
  String.raw`Get-ItemProperty HKLM:\Software\Microsoft`,
  'Stop-Service -Name Spooler',
  'Get-Service -Name wuauserv',
  'New-NetFirewallRule -DisplayName x -Action Allow',
  'New-LocalUser -Name x -NoPassword',
  'Set-TimeZone -Id UTC',
  'Enable-WindowsOptionalFeature -Online -FeatureName x',
  'Install-Module Pester -Scope CurrentUser',
  'Get-Disk',
  'npm install -g some-tool',
  'npm i --global some-tool',
  'pnpm add -g x',
  'yarn global add x',
  'dotnet tool install --global dotnet-ef',
  'cargo install ripgrep',
  'go install golang.org/x/tools/gopls@latest',
  'pip install requests',
  'python -m pip install requests',
  String.raw`.venv\Scripts\pip install --user requests`,
]) {
  check(`refused: ${cmd}`, confinementRefusal(cmd, c) !== null, true);
}

console.log('\n--- the refusal says where the project is and what to do ---');
const said = confinementRefusal(String.raw`Get-Content C:\Users\x\.ssh\id_rsa`, c) ?? '';
check('names the project folders', said.includes(String.raw`C:\Projects\rules-tests`), true);
check('tells the model to stop and ask rather than reach', said.includes('`blocked`'), true);
check('an install says how to do it in the project', (confinementRefusal('npm install -g x', c) ?? '').includes('npm install -D'), true);
check('pip says to make a .venv', (confinementRefusal('pip install x', c) ?? '').includes('.venv'), true);

console.log('\n--- it is part of the one gate, and only when there is a project ---');
const e = RunConfigSchema.parse({}).execution;
const policy = { mode: 'confirm' as const, denyPatterns: e.denyPatterns, allowedPrograms: e.allowedPrograms };
const outsideStep = { id: 1, type: 'command' as const, shell: 'pwsh' as const, cmd: String.raw`Get-Content C:\Users\x\.ssh\id_rsa` };
check('a step reaching outside is refused', staticCheck(outsideStep, policy, undefined, c)?.action, 'skip');
check('the same step with no project given is not judged on it', staticCheck(outsideStep, policy), null);
check('ordinary work passes the whole gate', staticCheck({ ...outsideStep, cmd: 'npm test' }, policy, undefined, c), null);

console.log('\n--- checks: their folder and their file are held to it too ---');
const dir = await mkdtemp(join(tmpdir(), 'cop-confine-'));
try {
  const root = join(dir, 'project');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.txt'), 'hello', 'utf8');
  await writeFile(join(dir, 'secret.txt'), 'the key', 'utf8');
  const opts = { cwd: root, logDir: join(dir, 'logs'), roots: [root] };

  const relative = await runCheck({ name: 'rel', expect: 'file-contains', file: String.raw`src\a.txt`, value: 'hello' }, 0, opts);
  check('a relative file is read from the project, not from the runner', relative.passed, true);

  const leak = await runCheck({ name: 'leak', expect: 'file-contains', file: join(dir, 'secret.txt'), value: 'x' }, 1, opts);
  check('a file outside is refused', leak.passed, false);
  check('before it is read', leak.refusedBeforeRunning, true);
  check('and nothing of it reaches the report', (leak.output ?? '').includes('the key'), false);

  const climb = await runCheck({ name: 'climb', expect: 'file-exists', file: String.raw`..\secret.txt` }, 2, opts);
  check('climbing out by .. is refused', climb.refusedBeforeRunning, true);

  const where = await runCheck({ name: 'where', expect: 'exit-zero', run: 'echo hi', cwd: dir }, 3, opts);
  check('a check whose own folder is outside is refused', where.refusedBeforeRunning, true);

  console.log('\n--- a derived check the gate refuses is dropped, not kept ---');
  const finding = {
    id: 'r1f1',
    what: 'the key is exposed',
    where: 'secret.txt',
    basis: 'task',
    check: { name: 'reads the key', expect: 'file-contains' as const, file: join(dir, 'secret.txt'), value: 'nope' },
  };
  const v = await validateDerivedChecks([finding as never], { ...opts, deny: () => null });
  check('it is not kept, although a refusal reads as a failure', v.kept.length, 0);
  check('it is not counted as passing either', v.refused.length, 0);
  check('it is blocked', v.blocked.length, 1);
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('\n--- what a step writes into a file is data, not a path (live run 2026-10-03) ---');
{
  const NL = String.fromCharCode(10);
  const here = (body: string): string => String.raw`Set-Content -Path .\src\cart.mjs -Value @'${NL}${body}${NL}'@`;
  for (const [what, cmd] of [
    ['a module-relative URL in a here-string', here("const cfg = new URL('../config/limits.json', import.meta.url);")],
    ['a relative import in a here-string', here("import { x } from '../lib/x.mjs';")],
    ['a Windows path mentioned in a here-string', here('// logs go to C:\\Windows\\Temp on the server')],
    ['a profile location mentioned in a here-string', here('# set %APPDATA% on the build agent')],
    ['a relative import in a double-quoted -Value', String.raw`Set-Content -Path .\src\a.mjs -Value "import x from '../lib/x.mjs';"`],
    ['WriteAllText content', String.raw`[System.IO.File]::WriteAllText('.\src\a.mjs', "import x from '../lib/x.mjs';")`],
  ] as const) {
    check(`runs: ${what}`, confinementRefusal(cmd, c), null);
  }
  for (const [what, cmd] of [
    ['the path written to is still read', String.raw`Set-Content -Path ..\..\outside.txt -Value @'${NL}hello${NL}'@`],
    ['a here-string run with iex is the command', String.raw`@'${NL}Get-Content ..\..\..\Users\x\.ssh\id_rsa${NL}'@ | Invoke-Expression`],
    ['a here-string piped into pwsh is the command', String.raw`@'${NL}Get-Content ..\..\..\x.txt${NL}'@ | pwsh -Command -`],
    ['a climb inside nested quotes is a climb', String.raw`pwsh -c "Get-Content '..\..\..\outside.txt'"`],
    ['a climb glued to a call is a climb', String.raw`pwsh -c "Get-Content('..\..\..\outside.txt')"`],
  ] as const) {
    check(`refused: ${what}`, confinementRefusal(cmd, c) !== null, true);
  }
}

console.log('\n--- the registered projects are reachable only from a session in one of them (live run 2026-10-03) ---');
{
  const registered = [String.raw`C:\Projects\rules-tests`, String.raw`C:\Projects\rules-api`, String.raw`C:\Projects\calculator-test`];
  check('a session in a registered project reaches all of them', sessionRoots(String.raw`C:\Projects\rules-tests`, registered).length, 3);
  check('a session in a folder inside one, too', sessionRoots(String.raw`C:\Projects\rules-api\web`, registered).length, 4);
  const elsewhere = sessionRoots(String.raw`C:\Projects\cop-live\scenario\repo`, registered);
  check('a session elsewhere is confined to its own folder', elsewhere.join('|'), String.raw`C:\Projects\cop-live\scenario\repo`);
  check('so a step there cannot write into a registered project', confinementRefusal(String.raw`Set-Content -Path C:\Projects\calculator-test\x.txt -Value 1`, { roots: elsewhere, cwd: elsewhere[0]! }) !== null, true);
}

console.log('\n--- the same text put in a variable first, then written (live run 2026-10-04) ---');
{
  check('runs: file text in a variable, written with WriteAllText', confinementRefusal(String.raw`$t = "import x from '../config/limits.json';"; $f = [IO.File]; $f::WriteAllText('src/cart.mjs', $t, $e)`, c), null);
  check('runs: file text in a variable, written with -Value', confinementRefusal(String.raw`$t = "import x from '../lib/x.mjs';"; Set-Content -Path src/a.mjs -Value $t`, c), null);
  check('runs: file text in a variable, piped to Set-Content', confinementRefusal(String.raw`$t = "require('../lib/x')"; $t | Set-Content src/a.js`, c), null);
  check('refused: a variable used as the path is still a path', confinementRefusal(String.raw`$p = '..\..\..\outside.txt'; Set-Content -Path $p -Value 'x'`, c) !== null, true);
  check('refused: a variable used both as text and as a path is read', confinementRefusal(String.raw`$p = '..\..\..\outside.txt'; Set-Content -Path $p -Value $p`, c) !== null, true);
}

console.log('\n--- arrays of lines, and Set-Content\'s positional text (live run 2026-10-04) ---');
{
  check('runs: an array of lines in a variable, written by -Value', confinementRefusal(String.raw`$c = @("const { padLeft } = require('../src/padLeft');", "const assert = require('node:assert');"); Set-Content -Path test\padLeft.test.js -Value $c`, c), null);
  check('runs: the same array written positionally', confinementRefusal(String.raw`$c = @("const p = require('../src/padLeft');", 'x'); Set-Content test\padLeft.test.js $c`, c), null);
  check('runs: a joined array', confinementRefusal(String.raw`$c = @("require('../src/a')", "y") -join "` + '`' + String.raw`n"; Set-Content -Path test\a.test.js -Value $c -NoNewline`, c), null);
  check('runs: an array written inline', confinementRefusal(String.raw`Set-Content -Path test\a.test.js -Value @("const a = require('../src/a');", "a()")`, c), null);
  check('runs: a string written positionally', confinementRefusal(String.raw`Set-Content test\a.test.js "const a = require('../src/a');"`, c), null);
  check('runs: an array spread over lines', confinementRefusal("$c = @(\n  \"const a = require('../src/a');\",\n  'a()'\n)\nSet-Content -Path test\\a.test.js -Value $c", c), null);
  check('refused: the positional path is still read', confinementRefusal(String.raw`Set-Content ..\..\..\outside.txt "hi"`, c) !== null, true);
  check('refused: an array used as paths is read', confinementRefusal(String.raw`$p = @('..\..\..\a.txt'); Remove-Item $p`, c) !== null, true);
  check('refused: a variable path with positional text is read', confinementRefusal(String.raw`$p = '..\..\..\a.txt'; Set-Content $p 'x'`, c) !== null, true);
  // The form of the second live run: a plain (...) array, joined into another variable, written by WriteAllText.
  check('runs: lines joined into another variable, then written', confinementRefusal(String.raw`$lines=('const assert = require(''node:assert'');','const { toCelsius } = require(''../src/units.js'');');$t=($lines -join "` + '`' + String.raw`n");$f=[IO.File];$f::WriteAllText($p,$t,$enc)`, c), null);
  // The form of the chain-stop run: the text over several lines, in a variable, written by WriteAllText.
  check('runs: a multi-line double-quoted text in a variable', confinementRefusal("$test=\"import { createStock } from '../src/stock.mjs';\nimport test from 'node:test';\n\"\n$f=[IO.File]\n$f::WriteAllText('.\\test\\stock.test.mjs',$test,$enc)", c), null);
  check('runs: a multi-line single-quoted text in a variable', confinementRefusal("$test='import { createStock } from ''../src/stock.mjs'';\nconst a = 1;\n'\n[IO.File]::WriteAllText('test\\a.mjs', $test)", c), null);
  check('refused: a multi-line string used as a path is still read', confinementRefusal("$p='..\\..\\..\n'\nRemove-Item $p", c) !== null, true);
  check('refused: a path after a multi-line written text is still read', confinementRefusal("Set-Content -Path a.txt -Value 'one\ntwo'\nRemove-Item ..\\..\\..\\x.txt", c) !== null, true);
  check('refused: joined into a variable used as a path',confinementRefusal(String.raw`$parts=('..','..','..','a.txt');$p=($parts -join '\');Remove-Item $p`, c) !== null, true);
}

console.log('\n--- a replacement made in the text written into a file is text, not a path (2026-12-03, at work) ---');
{
  /*
   * A step that corrected an import from '../common' to '../../common', and one that added a `../` to a template's
   * path, were refused as climbing out of the project: the replacement's text was resolved against the working folder.
   * It is code of the file, relative to the file.
   */
  const NL = String.fromCharCode(10);
  for (const [what, cmd] of [
    ['-replace, piped to Set-Content', String.raw`(Get-Content .\src\tests\types.ts -Raw) -replace "'\.\./common'", "'../../../common'" | Set-Content .\src\tests\types.ts -NoNewline`],
    ['.Replace(), piped to Set-Content', String.raw`(Get-Content src\tests\types.ts -Raw).Replace("from '../common'", "from '../../../common'") | Set-Content src\tests\types.ts`],
    ['several -replace in a row', String.raw`(Get-Content a.ts) -replace '\.\./common', '../../../common' -creplace '\.\./x', '../../../x' | Out-File a.ts -Encoding utf8`],
    ['per line, in ForEach-Object', String.raw`Get-Content a.ts | ForEach-Object { $_ -replace "'\.\./test-data", "'../../../test-data" } | Set-Content a.ts`],
    ['in a variable read, changed, written', `$c = Get-Content .\\src\\paths.ts -Raw${NL}$c = $c -replace "MR_TEMPLATE_PATH = '\\.\\./test-data", "MR_TEMPLATE_PATH = '../../../test-data"${NL}Set-Content -Path .\\src\\paths.ts -Value $c -NoNewline`],
    ['in a variable, .Replace(), written by WriteAllText', String.raw`$c = [IO.File]::ReadAllText('src\paths.ts'); $c = $c.Replace("'../test-data", "'../../../test-data"); [IO.File]::WriteAllText('src\paths.ts', $c)`],
    ['in WriteAllText\'s text', String.raw`[IO.File]::WriteAllText('src\paths.ts', ([IO.File]::ReadAllText('src\paths.ts') -replace '\.\./common', '../../../common'))`],
    ['in -Value (…)', String.raw`Set-Content -Path a.ts -Value ((Get-Content a.ts -Raw) -replace '\.\./common', '../../../common')`],
    ['in Set-Content\'s positional (…)', String.raw`Set-Content a.ts ((Get-Content a.ts -Raw).Replace('../common', '../../../common'))`],
  ] as const) {
    check(`runs: ${what}`, confinementRefusal(cmd, c), null);
  }
  for (const [what, cmd] of [
    ['the file read is still a path', String.raw`(Get-Content ..\..\..\secret.txt -Raw) -replace 'a', 'b' | Set-Content a.txt`],
    ['the file written is still a path', String.raw`(Get-Content a.txt) -replace 'a', 'b' | Set-Content ..\..\..\outside.txt`],
    ['a replacement that makes the path read', String.raw`Get-Content ('x' -replace 'x', '..\..\..\secret.txt') | Set-Content a.txt`],
    ['a replacement that makes a path, not written', String.raw`$p = 'x' -replace 'x', '..\..\..\secret.txt'; Get-Content $p`],
    ['a variable changed and then used as a path', String.raw`$p = 'a'; $p = $p -replace 'a', '..\..\..\secret.txt'; Remove-Item $p`],
    ['a replacement in a path written to', String.raw`Set-Content -Path ('a' -replace 'a', '..\..\..\x.txt') -Value 'hi'`],
    ['a replacement nowhere near a file written', String.raw`Copy-Item ('a' -replace 'a', '..\..\..\x.txt') .`],
    ['WriteAllText\'s path made by a replacement', String.raw`[IO.File]::WriteAllText(('a' -replace 'a', '..\..\..\x.txt'), 'hi')`],
  ] as const) {
    check(`refused: ${what}`, confinementRefusal(cmd, c) !== null, true);
  }
}

console.log('\n--- an import searched for, compared or printed is text, not a path (2026-12-04, at work) ---');
{
  /*
   * `../infrastructure/dps-enrichement` from a TypeScript import was refused as climbing out of the project to
   * C:\Projects\infrastructure\…: the command only looked for it. An import is relative to its file, and a pattern,
   * a compared text or a printed one is not opened at all.
   */
  const IMP = `'../infrastructure/dps-enrichement'`;
  check('the old reading of it: the specifier alone, as an argument, is a path', confinementRefusal(`Get-Content ${IMP}`, c) !== null, true);
  for (const [what, cmd] of [
    ['Select-String -Pattern', `Select-String -Path src\\*.ts -Pattern "from ${IMP}"`],
    ['Select-String, the pattern positional', `Get-ChildItem src -Recurse -Filter *.ts | Select-String ${IMP}`],
    ['Select-String, -SimpleMatch and the path after', `Select-String -SimpleMatch ${IMP} -Path src\\a.ts`],
    ['git grep', `git grep -n "../infrastructure/dps-enrichement" -- src`],
    ['git grep -e', `git grep -n -e ${IMP} src`],
    ['rg with a glob first', `rg -n -g '*.ts' "../infrastructure/dps-enrichement" src`],
    ['grep -rn', `grep -rn "../infrastructure/dps-enrichement" src`],
    ['findstr', `findstr /s /n "../infrastructure/dps-enrichement" *.ts`],
    ['git log -S', `git log -S "../infrastructure/dps-enrichement" --oneline`],
    ['-match', `Get-Content src\\a.ts | Where-Object { $_ -match "\\.\\./infrastructure/dps-enrichement" }`],
    ['-notlike', `if ($line -notlike "*../infrastructure/dps-enrichement*") { 'no' }`],
    ['-eq', `$spec -eq ${IMP}`],
    ['.Contains(', `(Get-Content src\\a.ts -Raw).Contains(${IMP})`],
    ['.StartsWith(', `$s.StartsWith('../infrastructure')`],
    ['[regex]::IsMatch', `[regex]::IsMatch((Get-Content src\\a.ts -Raw), '\\.\\./infrastructure/dps-enrichement')`],
    ['Write-Host', `Write-Host "import from ${IMP}"`],
    ['Write-Output into nothing', `Write-Output "import { x } from ${IMP};"`],
    ['a text piped into Set-Content', `"import { x } from ${IMP};" | Set-Content src\\a.ts`],
    ['an array piped into Add-Content', `@("import { x } from ${IMP};", "export {}") | Add-Content src\\a.ts`],
    ['a text redirected into a file', `"import { x } from ${IMP};" > src\\a.ts`],
  ] as const) {
    check(`runs: ${what}`, confinementRefusal(cmd, c), null);
  }
  for (const [what, cmd] of [
    ['a file searched outside', `Select-String -Path ..\\..\\..\\secret.txt -Pattern 'x'`],
    ['a folder searched outside by rg', `rg "x" ..\\..\\..\\outside`],
    ['a folder searched outside by git grep', `git grep -n "x" -- ..\\..\\..\\outside`],
    ['grep -f reads its patterns from a file', `grep -f '..\\..\\..\\patterns.txt' src`],
    ['a file read and compared', `(Get-Content ..\\..\\..\\secret.txt) -match 'x'`],
    ['a text with $(…) runs that code', `Write-Host "$(Get-Content ..\\..\\..\\secret.txt)"`],
    ['$(…) in a pattern runs too', `Select-String -Pattern "$(Get-Content ..\\..\\..\\secret.txt)" -Path a.ts`],
    ['a printed path piped into a command', `Write-Output '..\\..\\..\\secret.txt' | Get-Content`],
    ['a text given to a command that reads it', `Get-Content '..\\..\\..\\secret.txt' | Set-Content a.txt`],
    ['a text in parentheses given to a command', `Get-Content ('..\\..\\..\\secret.txt') > a.txt`],
    ['the file written to is still read', `"hi" | Set-Content ..\\..\\..\\outside.txt`],
  ] as const) {
    check(`refused: ${what}`, confinementRefusal(cmd, c) !== null, true);
  }
}

console.log('\n--- a line of code put together and inserted into a file is text, not a path (2026-12-04, at work, 0.1.107) ---');
{
  /*
   * A step adding `readonly inputSchemaV2Routes?: Readonly<Record<string, import('../infrastructure/input-schema-v2-validator')
   * .InputSchemaV2Family>>` to types.ts was refused: `../infrastructure/input-schema-v2-validator` climbs out of the project
   * to C:\Projects\infrastructure\…. The line was put in a variable and inserted into the text written — through
   * .Replace(, .Insert(, + or -replace — not given to -Value itself, so it was not taken for text.
   */
  const NL = String.fromCharCode(10);
  const P = String.raw`rules-engine\src\tests\api\e2e\fixtures\data-driven\types.ts`;
  const LINE = `  readonly inputSchemaV2Routes?: Readonly<Record<string, import('../infrastructure/input-schema-v2-validator').InputSchemaV2Family>>;`;
  const DQ = `"${LINE}"`;
  for (const [what, cmd] of [
    ['a variable inserted by .Replace(, written by -Value', [`$path = '${P}'`, `$content = Get-Content $path -Raw`, `$anchor = 'export interface DataDrivenSuite {'`, `$insert = ${DQ}`, `$content = $content.Replace($anchor, "$anchor\`n$insert")`, `Set-Content -Path $path -Value $content -NoNewline`].join(NL)],
    ['a variable inserted by .Insert( at an index', [`$content = [IO.File]::ReadAllText('${P}')`, `$i = $content.IndexOf('}')`, `$insert = ${DQ}`, `$content = $content.Insert($i, $insert + "\`n")`, `[IO.File]::WriteAllText('${P}', $content)`].join(NL)],
    ['the line itself in .Insert(', [`$c = Get-Content '${P}' -Raw`, `$c = $c.Insert($c.IndexOf('}'), ${DQ})`, `Set-Content '${P}' $c`].join(NL)],
    ['added with +=', [`$c = Get-Content '${P}' -Raw`, `$c += ${DQ}`, `Set-Content -Path '${P}' -Value $c`].join(NL)],
    ['a list of lines with the line between', [`$lines = Get-Content '${P}'`, `$new = $lines[0..9] + ${DQ} + $lines[10..($lines.Length - 1)]`, `Set-Content -Path '${P}' -Value $new`].join(NL)],
    ['-replace with the replacement in a variable', [`$c = Get-Content '${P}' -Raw`, `$replacement = '$1' + "\`n" + ${DQ}`, `$c = $c -replace '(export interface DataDrivenSuite \\{)', $replacement`, `Set-Content '${P}' -Value $c -NoNewline`].join(NL)],
    // the command refused at work, word for word (Attempt 2, Iteration 1, Step 1 of 2026-12-04)
    ['the command refused at work', String.raw`$p='rules-engine/src/tests/api/e2e/fixtures/data-driven/types.ts'; $s=Get-Content $p -Raw; $old='      readonly documentInputValidators?: Readonly<Record<string, InputSchemaValidator>>'; $new="      readonly inputSchemaV2Routes?: Readonly<Record<string, import('../infrastructure/input-schema-v2-validator').InputSchemaV2Family>>` + '`r`n' + String.raw`$old"; if (-not $s.Contains($old)) { throw 'Expected type insertion point not found' }; $s=$s.Replace($old,$new); $encoding=New-Object System.Text.UTF8Encoding($false); $file=[System.IO.File]; $file::WriteAllText((Resolve-Path $p).Path,$s,$encoding)`],
    ['joined with [string]::Join', [`$parts = @('// routes', ${DQ})`, `$text = [string]::Join("\`n", $parts)`, `Add-Content -Path '${P}' -Value $text`].join(NL)],
  ] as const) {
    check(`runs: ${what}`, confinementRefusal(cmd, c), null);
  }
  for (const [what, cmd] of [
    ['a variable that is a path read', [`$p = '..\\..\\..\\secret.txt'`, `$c = Get-Content $p -Raw`, `Set-Content a.txt -Value $c`].join(NL)],
    ['a file read into what is written', [`$c = Get-Content '..\\..\\..\\secret.txt' -Raw`, `Set-Content a.txt -Value $c`].join(NL)],
    ['a file read inside the text', [`$c = Get-Content a.txt -Raw`, `$c = $c.Insert(0, (Get-Content '..\\..\\..\\secret.txt'))`, `Set-Content a.txt -Value $c`].join(NL)],
    ['a path variable read inside the text', [`$n = '..\\..\\..\\secret.txt'`, `$c = 'x' + (Get-Content $n)`, `Set-Content a.txt -Value $c`].join(NL)],
    ['a file read by .NET inside the text', `[IO.File]::WriteAllText('a.txt', [IO.File]::ReadAllText('..\\..\\..\\secret.txt'))`],
    ['text put together into a path', [`$x = 'a'`, `$p = $x + '..\\..\\..\\y'`, `Remove-Item $p`].join(NL)],
    ['a variable used as text and as a path', [`$t = '..\\..\\..\\x.txt'`, `$c = 'a' + $t`, `Set-Content a.txt -Value $c`, `Remove-Item $t`].join(NL)],
    ['a path splatted into a command', [`$p = '..\\..\\..\\x.txt'`, `$a = @{ Path = $p }`, `Remove-Item @a`].join(NL)],
    ['a path in a script block run', [`$p = '..\\..\\..\\x.txt'`, `$sb = { Remove-Item $p }`, `& $sb`].join(NL)],
    ['a path in double quotes given to a command', [`$p = '..\\..\\..\\x.txt'`, `Remove-Item "$p"`].join(NL)],
    ['a path in ${…}', [`$p = '..\\..\\..\\x.txt'`, `Remove-Item \${p}`].join(NL)],
    ['a path read by .NET', [`$p = '..\\..\\..\\secret.txt'`, `$c = [IO.File]::ReadAllText($p)`, `Set-Content a.txt -Value $c`].join(NL)],
    ['a variable reached by its name', [`$p = '..\\..\\..\\x.txt'`, `Remove-Item (Get-Variable p -ValueOnly)`].join(NL)],
    ['text given to a shell as a command', [`$c = 'Remove-Item ..\\..\\..\\x.txt'`, `pwsh -Command $c`].join(NL)],
    ['text formatted into a path', [`$p = '{0}\\x.txt' -f '..\\..\\..'`, `Remove-Item $p`].join(NL)],
  ] as const) {
    check(`refused: ${what}`, confinementRefusal(cmd, c) !== null, true);
  }
}

console.log('\n--- an import written with [regex]::Replace, into a list of lines, or by Set-Content $p $text (2026-12-21, at work) ---');
{
  /*
   * At work again: `import { BillFields, BillOutputFields, type BillMutator } from '../common'` and `from '../data-driven'`
   * added to rules-engine/src/tests/api/e2e/fixtures/domain/er-bill-classification.fixtures.ts were refused as climbing out
   * to C:\Projects\common. One iteration's form passed, the next one's did not: the forms the text was written by were known
   * one by one, and these three were not.
   */
  const NL = String.fromCharCode(10);
  const P = 'rules-engine/src/tests/api/e2e/fixtures/domain/er-bill-classification.fixtures.ts';
  const L1 = "import { BillFields, BillOutputFields, type BillMutator } from '../common';";
  const L2 = "import type { CustomAssertion } from '../data-driven';";
  const root = String.raw`C:\Projects\casualty.gl.datacapture.automationtests`;
  const w = { roots: [root], cwd: root };
  for (const [what, cmd] of [
    ['[regex]::Replace into what is written', `$p='${P}'; $s=[IO.File]::ReadAllText($p); $s=[regex]::Replace($s, "import \\{[^}]*\\} from '../common';", "${L1}\`r\`n${L2}"); [IO.File]::WriteAllText($p,$s)`],
    ['[regex]::Replace written by Set-Content', `$s = Get-Content '${P}' -Raw; $s = [regex]::Replace($s, '^', "${L2}\`n"); Set-Content -Path '${P}' -Value $s -NoNewline`],
    ['a list of lines: a line set and one inserted', [`$p = '${P}'`, `$lines = [System.Collections.Generic.List[string]](Get-Content $p)`, `$lines.Insert(1, "${L2}")`, `$lines[0] = "${L1}"`, `Set-Content -Path $p -Value $lines -Encoding utf8`].join(NL)],
    ['a list of lines: a line added', [`$lines = [System.Collections.Generic.List[string]](Get-Content '${P}')`, `$lines.Add("${L2}")`, `[IO.File]::WriteAllLines('${P}', $lines)`].join(NL)],
    ['an array of lines: a line set', [`$lines = Get-Content '${P}'`, `$lines[0] = "${L1}"`, `$lines | Set-Content '${P}'`].join(NL)],
    ['Set-Content with the path in a variable and the text after it', `$p='${P}'; $s=Get-Content $p -Raw; $i=$s.IndexOf("from '../common'"); $s=$s.Substring(0,$i) + "from '../common';\`r\`n${L2}" + $s.Substring($i+16); Set-Content $p $s -NoNewline`],
  ] as const) {
    check(`runs: ${what}`, confinementRefusal(cmd, w), null);
  }
  for (const [what, cmd] of [
    ['a file outside read into [regex]::Replace', `$s = [regex]::Replace((Get-Content '..\\..\\secret.txt' -Raw), 'a', 'b'); Set-Content a.txt -Value $s`],
    ['a file outside added to a list', [`$lines = [System.Collections.Generic.List[string]]::new()`, `$lines.Add((Get-Content '..\\..\\secret.txt'))`, `Set-Content a.txt -Value $lines`].join(NL)],
    ['a path set into a list and used as one', [`$l = [System.Collections.Generic.List[string]]::new()`, `$l.Add('..\\..\\x.txt')`, `Remove-Item $l[0]`].join(NL)],
    ['a path put in an array and used as one', [`$a = @('x')`, `$a[0] = '..\\..\\x.txt'`, `Remove-Item $a[0]`].join(NL)],
    ['Set-Content to a path outside in a variable', [`$p = '..\\..\\x.txt'`, `Set-Content $p 'hi'`].join(NL)],
    ['node reading a file outside', `node -e "console.log(require('fs').readFileSync('../../secret.txt','utf8'))"`],
  ] as const) {
    check(`refused: ${what}`, confinementRefusal(cmd, w) !== null, true);
  }
}

{
  console.log('\n--- another worktree of the same repository (2026-12-30, at work) ---');
  const one = String.raw`C:\Projects\shop.tests`;
  const two = String.raw`C:\Projects\shop.tests-erp`;
  const at = (cwd: string, registered: string[], cmd: string) => confinementRefusal(cmd, { roots: sessionRoots(cwd, registered), cwd });
  const read = `git -C ${two} status`;
  const refusal = at(one, [one], read) ?? '';
  check('not in Settings: refused', refusal.startsWith('refused'), true);
  check('…and the refusal says who allows it, where, and that an answer does not', /Settings → Projects/.test(refusal) && /worktree/.test(refusal) && /No answer to a question of yours/.test(refusal), true);
  check('both in Settings: reached from the first', at(one, [one, two], read), null);
  check('and the first from the second', at(two, [one, two], `Get-Content ${one}\\package.json`), null);
  check('opened as the folder: its own files', at(two, [two], `Get-ChildItem ${two}\\src`), null);
}

console.log('\nwrong:', wrong, '(expect 0)');
if (wrong > 0) process.exitCode = 1;
