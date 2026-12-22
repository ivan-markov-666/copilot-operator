/**
 * Every way of writing an import is code, not a path (2026-12-22, at work, a third time).
 *
 * Twice the path check was taught the forms the chat had used to add `import … from '../common'` to a fixtures file, and
 * twice the chat found another: a StringBuilder, a function of its own, `sc`, a table of edits, a ForEach. Here 8 kinds of
 * import line are written in 55 ways — 440 commands — and none may be refused; then what really reads outside the project,
 * written next to them, still is.
 *
 *   npm run check:import-forms
 */
import { confinementRefusal } from '../src/exec/confinement.js';

const root = String.raw`C:\Projects\casualty.gl.datacapture.automationtests`;
const w = { roots: [root], cwd: root };
const NL = '\n';
const P = 'rules-engine/src/tests/api/e2e/fixtures/domain/er-bill-classification.fixtures.ts';
const PW = P.replace(/\//g, '\\');

const LINES: Array<[string, string]> = [
  ['single-quoted spec', "import { BillFields, type BillMutator } from '../common';"],
  ['double-quoted spec', 'import { BillFields, type BillMutator } from "../common";'],
  ['two levels', "import { x } from '../../shared/common';"],
  ['dynamic import', "type X = import('../common').BillFields;"],
  ['require', "const c = require('../common');"],
  ['export from', "export * from '../common';"],
  ['side-effect import', "import '../common';"],
  ['backslash spec', "import { x } from '..\\common';"],
];

// Each writer gets the line in PowerShell single-quote-safe form (sq) and double-quote-safe form (dq).
const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const dq = (s: string) => `"${s.replace(/"/g, '`"')}"`;

const WRITERS: Array<[string, (l: string) => string]> = [
  ['Set-Content -Value sq', (l) => `Set-Content -Path '${P}' -Value ${sq(l)}`],
  ['Set-Content -Value dq', (l) => `Set-Content -Path '${P}' -Value ${dq(l)}`],
  ['Set-Content positional', (l) => `Set-Content '${P}' ${sq(l)}`],
  ['Add-Content -Value', (l) => `Add-Content -Path '${P}' -Value ${sq(l)}`],
  ['Add-Content positional dq', (l) => `Add-Content ${P} ${dq(l)}`],
  ['pipe Set-Content', (l) => `${sq(l)} | Set-Content '${P}'`],
  ['pipe Add-Content', (l) => `${dq(l)} | Add-Content -Path '${P}' -Encoding utf8`],
  ['pipe Out-File -Append', (l) => `${sq(l)} | Out-File -FilePath '${P}' -Append -Encoding utf8`],
  ['Out-File -InputObject', (l) => `Out-File -FilePath '${P}' -InputObject ${sq(l)} -Append`],
  ['redirect >>', (l) => `${sq(l)} >> '${P}'`],
  ['echo >>', (l) => `echo ${sq(l)} >> ${P}`],
  ['Write-Output |', (l) => `Write-Output ${sq(l)} | Add-Content '${P}'`],
  ['WriteAllText', (l) => `[System.IO.File]::WriteAllText('${PW}', ${sq(l)})`],
  ['AppendAllText', (l) => `[IO.File]::AppendAllText((Resolve-Path '${P}'), ${dq(l)} + [Environment]::NewLine)`],
  ['WriteAllLines array', (l) => `[IO.File]::WriteAllLines('${P}', [string[]]@(${sq(l)}, 'export {};'))`],
  ['here-string var then Set-Content', (l) => [`$h = @'`, l, `'@`, `Set-Content -Path '${P}' -Value $h`].join(NL)],
  ['here-string prepend', (l) => [`$p = '${P}'`, `$c = Get-Content $p -Raw`, `$h = @"`, l.replace(/\$/g, '`$'), `"@`, `Set-Content -Path $p -Value ($h + "\`n" + $c) -NoNewline`].join(NL)],
  ['here-string piped', (l) => [`@'`, l, `'@ | Add-Content '${P}'`].join(NL)],
  ['var then -Value', (l) => `$line = ${sq(l)}; Add-Content -Path '${P}' -Value $line`],
  ['var then pipe', (l) => `$line = ${sq(l)}; $line | Add-Content '${P}'`],
  ['var then WriteAllText concat', (l) => `$p = '${P}'; $imp = ${sq(l)}; $c = Get-Content $p -Raw; [IO.File]::WriteAllText((Resolve-Path $p).Path, $imp + "\`r\`n" + $c)`],
  ['-replace pipe', (l) => `(Get-Content '${P}' -Raw) -replace '^', ${sq(l + '\n')} | Set-Content '${P}' -NoNewline`],
  ['-replace into var', (l) => `$p='${P}'; $c = Get-Content $p -Raw; $c = $c -replace '(?m)^(import .+;)$', ${sq('$1' + '\n' + l)}; Set-Content $p $c -NoNewline`],
  ['.Replace into var', (l) => `$p='${P}'; $c = Get-Content $p -Raw; $c = $c.Replace("export const", ${sq(l)} + "\`n" + "export const"); Set-Content -Path $p -Value $c -NoNewline`],
  ['.Insert(0)', (l) => `$p='${P}'; $c = [IO.File]::ReadAllText($p); $c = $c.Insert(0, ${sq(l)} + "\`n"); [IO.File]::WriteAllText($p, $c)`],
  ['[regex]::Replace', (l) => `$p='${P}'; $c = Get-Content $p -Raw; $c = [regex]::Replace($c, '^', ${sq(l + '\n')}); Set-Content $p -Value $c`],
  ['-f format', (l) => `$p='${P}'; $c = Get-Content $p -Raw; $n = '{0}{1}{2}' -f ${sq(l)}, "\`n", $c; Set-Content $p -Value $n`],
  ['[string]::Join', (l) => `$p='${P}'; $c = Get-Content $p; $n = [string]::Join("\`n", @(${sq(l)}) + $c); Set-Content $p -Value $n`],
  ['array + concat', (l) => `$p='${P}'; $c = Get-Content $p; $n = @(${sq(l)}) + $c; $n | Set-Content $p`],
  ['@() of lines', (l) => `$p='${P}'; $new = @(${sq(l)}, 'export {};'); Set-Content -Path $p -Value $new`],
  ['+= on var', (l) => `$p='${P}'; $c = Get-Content $p -Raw; $c += ${sq(l)}; Set-Content $p $c`],
  ['List.Insert', (l) => [`$p = '${P}'`, `$lines = [System.Collections.Generic.List[string]](Get-Content $p)`, `$lines.Insert(0, ${sq(l)})`, `Set-Content -Path $p -Value $lines`].join(NL)],
  ['ArrayList.Add void', (l) => [`$p = '${P}'`, `$lines = New-Object System.Collections.ArrayList`, `[void]$lines.Add(${sq(l)})`, `$lines.AddRange((Get-Content $p))`, `Set-Content $p $lines`].join(NL)],
  ['List index set', (l) => [`$p = '${P}'`, `$lines = Get-Content $p`, `$lines[0] = ${sq(l)}`, `$lines | Set-Content $p`].join(NL)],
  ['StringBuilder', (l) => [`$p = '${P}'`, `$sb = [System.Text.StringBuilder]::new()`, `[void]$sb.AppendLine(${sq(l)})`, `[void]$sb.Append((Get-Content $p -Raw))`, `[IO.File]::WriteAllText((Resolve-Path $p), $sb.ToString())`].join(NL)],
  ['ForEach-Object rewrite', (l) => `$p='${P}'; (Get-Content $p) | ForEach-Object { if ($_ -match '^import') { $_ -replace "from '\\./common'", ${dq("from '../common'")} } else { $_ } } | Set-Content $p`],
  ['ForEach add after first line', (l) => `$p='${P}'; $i=0; $out = Get-Content $p | ForEach-Object { $_; if ($i++ -eq 0) { ${sq(l)} } }; $out | Set-Content $p`],
  ['switch -regex', (l) => [`$p = '${P}'`, `$out = switch -Regex (Get-Content $p) { '^import \\{ BillFields' { ${sq(l)} } default { $_ } }`, `Set-Content $p $out`].join(NL)],
  ['function wrapper', (l) => [`function Add-Line([string]$File, [string]$Text) { Add-Content -Path $File -Value $Text }`, `Add-Line -File '${P}' -Text ${sq(l)}`].join(NL)],
  ['backtick continuation', (l) => `Set-Content \`${NL}  -Path '${P}' \`${NL}  -Value ${sq(l)}`],
  ['UTF8 encoding object', (l) => `$enc = New-Object System.Text.UTF8Encoding $false; $p = (Resolve-Path '${P}').Path; $c = [IO.File]::ReadAllText($p); [IO.File]::WriteAllText($p, ${sq(l)} + "\`n" + $c, $enc)`],
  ['New-Item -Value', (l) => `New-Item -ItemType File -Path '${P}' -Force -Value ${sq(l)}`],
  ['Set-Content -LiteralPath', (l) => `Set-Content -LiteralPath '${P}' -Value ${sq(l)} -Encoding utf8`],
  ['-Value before -Path', (l) => `Set-Content -Value ${sq(l)} -Path '${P}'`],
  ['sc alias', (l) => `sc '${P}' ${sq(l)}`],
  ['ac alias pipe', (l) => `${sq(l)} | ac '${P}'`],
  ['cd then relative', (l) => `Set-Location rules-engine; Add-Content -Path 'src/tests/api/e2e/fixtures/domain/er-bill-classification.fixtures.ts' -Value ${sq(l)}`],
  ['Push-Location block', (l) => `Push-Location 'rules-engine/src/tests/api/e2e/fixtures/domain'; try { $c = Get-Content 'er-bill-classification.fixtures.ts' -Raw; Set-Content 'er-bill-classification.fixtures.ts' -Value (${sq(l)} + "\`n" + $c) } finally { Pop-Location }`],
  ['git apply here-string', (l) => [`$patch = @'`, `--- a/${P}`, `+++ b/${P}`, `@@ -1,1 +1,2 @@`, ` export const x = 1;`, `+${l}`, `'@`, `$patch | git apply --whitespace=nowarn -`].join(NL)],
  ['git apply via file', (l) => [`$patch = @'`, `--- a/${P}`, `+++ b/${P}`, `@@ -1,1 +1,2 @@`, ` export const x = 1;`, `+${l}`, `'@`, `Set-Content -Path fix.patch -Value $patch`, `git apply fix.patch`, `Remove-Item fix.patch`].join(NL)],
  ['check then write', (l) => `$p='${P}'; $c = Get-Content $p -Raw; if (-not $c.Contains(${sq(l)})) { Set-Content -Path $p -Value (${sq(l)} + "\`n" + $c) -NoNewline }`],
  ['Select-String check', (l) => `if (-not (Select-String -Path '${P}' -SimpleMatch ${sq(l)} -Quiet)) { Add-Content '${P}' ${sq(l)} }`],
  ['multi-file loop', (l) => `foreach ($f in @('${P}', 'rules-engine/src/tests/api/e2e/fixtures/domain/other.fixtures.ts')) { $c = Get-Content $f -Raw; Set-Content $f -Value (${sq(l)} + "\`n" + $c) }`],
  ['hashtable of edits', (l) => `$edits = @{ '${P}' = ${sq(l)} }; foreach ($k in $edits.Keys) { Add-Content -Path $k -Value $edits[$k] }`],
  ['Get-Content -replace Out-File', (l) => `(Get-Content '${P}') -replace "^import \\{ BillFields, type BillMutator \\} from '\\.\\./common';$", ${sq(l)} | Out-File '${P}' -Encoding utf8`],
];

let wrong = 0;
let refused = 0;
for (const [lw, l] of LINES) {
  for (const [ww, make] of WRITERS) {
    const r = confinementRefusal(make(l), w);
    if (r) {
      refused += 1;
      wrong += 1;
      console.log(`WRONG refused: ${ww}, ${lw} — ${r.slice(0, 160)}`);
    }
  }
}
console.log(`${LINES.length * WRITERS.length - refused} of ${LINES.length * WRITERS.length} ways of writing an import run`);

const L = "import { BillFields } from '../common';";
for (const [what, cmd] of [
  ['node -e requiring a module outside', `node -e "require('../common')"`],
  ['node -e reading a file outside', `node -e "console.log(require('fs').readFileSync('../../secret.txt','utf8'))"`],
  ['an import piped into node', `${sq(L)} | node --input-type=module`],
  ['an import run by Invoke-Expression', `Invoke-Expression "node -e \\"import('../common')\\""`],
  ['a module outside read as a file', `Get-Content ../common/index.ts`],
  ['a module outside copied in', `Copy-Item ..\\common\\index.ts '${P}'`],
  ['a file outside read, a deep file named too', `Get-Content '../secret.txt'; Add-Content '${P}' ${sq(L)}`],
  ['a specifier cut out of a text and read, no deep file named', `$s = "from '../secret.txt'"; Get-Content ($s.Substring(6, 13))`],
  ['an import deeper than the file it is written into', `function A([string]$f, [string]$t) { Add-Content $f $t }; A 'src/x.ts' "import x from '../../../../x';"`],
  ['cmd /c reading outside', `cmd /c "type ..\\secret.txt"`],
] as const) {
  const r = confinementRefusal(cmd, w);
  if (r === null) wrong += 1;
  console.log(`${r !== null ? 'ok   ' : 'WRONG'} refused: ${what}`);
}

console.log('\nwrong:', wrong, '(expect 0)');
if (wrong > 0) process.exitCode = 1;
