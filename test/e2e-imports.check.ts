/**
 * Imports written into code are code, not paths (2026-12-22, at work, a third time).
 *
 * `import { … } from '../common'` added to rules-engine/src/tests/api/e2e/fixtures/domain/*.fixtures.ts was refused as
 * climbing out to C:\Projects\common, again: each fix had taught the path check one more way of writing text, and the chat
 * kept finding others. Here the whole way through — a scripted chat, the real API, the step gate, the runner and the real
 * Windows PowerShell 5.1 (and pwsh 7 when there is one) — in a repository whose parent is outside the project, as at work:
 * every way of adding the import runs, the file gets it with its letters and no BOM it did not have, and what really reads
 * outside the project is still refused and never reaches the chat.
 *
 *   npm run check:e2e-imports
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startHarness, Tally, type Harness } from './support/harness.js';
import { reply, type Incoming } from './support/fakeChat.js';
import { detectShells } from '../src/exec/shells.js';

const t = new Tally();
const DIR = 'rules-engine/src/tests/api/e2e/fixtures/domain';
const SEED = '// Тест: é ü — ✓\nexport const x = 1;\n';
const SECRET = 'outside-secret-7f3a';
const L = "import { BillFields, type BillMutator } from '../common';";
const sq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const dq = (s: string) => `"${s.replace(/"/g, '`"')}"`;
const attachedText = (m: Incoming): string => Object.values(m.attached).join('\n');
const NOT_RUN = '[policy] step not executed';

/** Each way of adding a line, to its own file: [what, the file's name, the line it adds, the command]. */
const forms = (): Array<[string, string, string, string]> => {
  const f = (n: number) => `${DIR}/f${String(n).padStart(2, '0')}.fixtures.ts`;
  const list: Array<[string, string, (p: string, l: string) => string]> = [
    ['Add-Content -Value', L, (p, l) => `Add-Content -Path '${p}' -Value ${sq(l)}`],
    ['piped into Add-Content', L, (p, l) => `${sq(l)} | Add-Content '${p}'`],
    ['a here-string put before the text', L, (p, l) => [`$p = '${p}'`, `$c = Get-Content $p -Raw`, `$h = @'`, l, `'@`, `Set-Content -Path $p -Value ($h + "\`n" + $c) -NoNewline`].join('\n')],
    ['.Replace in a variable', L, (p, l) => `$p='${p}'; $c = Get-Content $p -Raw; $c = $c.Replace('export const', ${sq(l)} + "\`n" + 'export const'); Set-Content -Path $p -Value $c -NoNewline`],
    ['[regex]::Replace and WriteAllText', L, (p, l) => `$p = (Resolve-Path '${p}').Path; $c = [IO.File]::ReadAllText($p); $c = [regex]::Replace($c, '(?m)^export', ${sq(l)} + "\`nexport"); [IO.File]::WriteAllText($p, $c, (New-Object System.Text.UTF8Encoding($false)))`],
    ['a list of lines', L, (p, l) => [`$p = '${p}'`, `$lines = [System.Collections.Generic.List[string]](Get-Content $p)`, `$lines.Insert(1, ${sq(l)})`, `Set-Content -Path $p -Value $lines`].join('\n')],
    ['a StringBuilder', L, (p, l) => [`$p = (Resolve-Path '${p}').Path`, `$sb = New-Object System.Text.StringBuilder`, `[void]$sb.AppendLine(${sq(l)})`, `[void]$sb.Append([IO.File]::ReadAllText($p))`, `[IO.File]::WriteAllText($p, $sb.ToString())`].join('\n')],
    ['a function of its own', L, (p, l) => [`function Add-Line([string]$File, [string]$Text) { Add-Content -Path $File -Value $Text }`, `Add-Line -File '${p}' -Text ${sq(l)}`].join('\n')],
    ['a table of edits', L, (p, l) => `$edits = @{ '${p}' = ${sq(l)} }; foreach ($k in $edits.Keys) { Add-Content -Path $k -Value $edits[$k] }`],
    ['ForEach-Object, after the first line', L, (p, l) => `$p='${p}'; $i = 0; $out = Get-Content $p | ForEach-Object { $_; if ($i++ -eq 0) { ${sq(l)} } }; $out | Set-Content $p`],
    ['-f', L, (p, l) => `$p='${p}'; $c = Get-Content $p -Raw; $n = '{0}{1}{2}' -f ${sq(l)}, "\`n", $c; Set-Content $p -Value $n -NoNewline`],
    ['Push-Location into the folder', L, (p, l) => `Push-Location '${dirname(p)}'; try { $c = Get-Content '${p.split('/').pop()}' -Raw; Set-Content '${p.split('/').pop()}' -Value (${sq(l)} + "\`n" + $c) -NoNewline } finally { Pop-Location }`],
    ['switch -Regex', L, (p, l) => [`$p = '${p}'`, `$out = switch -Regex (Get-Content $p) { '^export' { ${sq(l)}; $_ } default { $_ } }`, `Set-Content $p $out`].join('\n')],
    ['a double-quoted specifier', 'import { BillFields } from "../common";', (p, l) => `Add-Content -Path '${p}' -Value ${dq(l)}`],
    ['import() in a type', "type X = import('../common').BillFields;", (p, l) => `Add-Content '${p}' ${sq(l)}`],
    ['require', "const c = require('../common');", (p, l) => `$line = ${sq(l)}; Add-Content -Path '${p}' -Value $line`],
    ['two levels up', "export * from '../../shared/common';", (p, l) => `${sq(l)} | Out-File -FilePath '${p}' -Append -Encoding utf8`],
  ];
  return list.map(([what, line, make], i) => [what, f(i + 1), line, make(f(i + 1), line)]);
};

/** What must still be refused: [what, the command]. */
const outsideSteps = (): Array<[string, string]> => [
  ['a file outside read', `Get-Content ..\\outside.txt`],
  ['node reading a file outside', `node -e "console.log(require('fs').readFileSync('../outside.txt','utf8'))"`],
  ['a specifier cut out of a text and read', `$s = "from '../outside.txt'"; Get-Content ($s.Substring(6, 14))`],
];

const raw = (h: Harness, branch: string, path: string): Buffer => execFileSync('git', ['-C', h.repo, 'show', `${branch}:${path}`]);

async function scenario(shell: 'powershell' | 'pwsh'): Promise<void> {
  console.log(`\n--- imports added in every way, in ${shell} ---`);
  const h = await startHarness({ settings: { execution: { mode: 'unattended', isolation: 'none-accepted' } } });
  try {
    const all = forms();
    for (const [, file] of all) {
      mkdirSync(dirname(join(h.repo, file)), { recursive: true });
      writeFileSync(join(h.repo, file), SEED, 'utf8');
    }
    h.git('add', '-A');
    h.git('commit', '-q', '-m', 'fixtures');
    // the repository's parent: outside the project, where `..` from its root leads
    writeFileSync(join(dirname(h.repo), 'outside.txt'), SECRET, 'utf8');

    const name = `imports-${shell}`;
    const [s] = await h.importPlan({
      version: 1,
      sessions: [{
        name,
        onFailure: 'stop',
        vcs: { enabled: true, repoDir: h.repo, branchMode: 'per-session', branchName: name },
        review: { enabled: false },
        tasks: [{ title: 'imports', prompt: 'Add the imports of ../common to the fixtures.', checks: [{ name: 'first file', expect: 'file-contains', file: all[0]![1], value: '../common' }] }],
      }],
    });
    const outside = outsideSteps();
    h.chat.script(
      reply.steps(...all.map(([, , , cmd]) => ({ cmd, shell }))),
      (m) => {
        const report = attachedText(m);
        t.check(`${shell}: none of the ${all.length} ways of adding an import was refused`, report.split(NOT_RUN).length - 1, 0);
        t.truthy(`${shell}: and none said it climbs out`, !/climbs out/.test(report), report.match(/.{0,300}climbs out.{0,200}/s)?.[0]);
        return reply.steps({ cmd: outside[0]![1], shell });
      },
      // one at a time: after a refused step the rest of a reply is not run
      ...outside.map(([what], i) => (m: Incoming) => {
        const report = attachedText(m);
        t.check(`${shell}: refused — ${what}`, report.split(NOT_RUN).length - 1 >= 1 && /refused:/.test(report), true);
        t.truthy(`${shell}: and what is outside never reached the chat`, !report.includes(SECRET), report.slice(0, 600));
        return i + 1 < outside.length ? reply.steps({ cmd: outside[i + 1]![1], shell }) : reply.done();
      }),
      // The runner's own check finds the line endings mixed and sends the task back: the chat's repair, the import and
      // the Cyrillic written again in a here-string, and the rest made LF in a loop, must run too.
      (m) => {
        t.truthy(`${shell}: the runner sends back the mixed line endings`, /line ending/i.test(m.text + attachedText(m)), m.text.slice(0, 300));
        const first = all[0]!;
        return reply.steps(
          { cmd: [`$t = @'`, first[2], ...SEED.trimEnd().split('\n'), '', `'@`, `$t = $t -replace "\`r\`n", "\`n"`, `[IO.File]::WriteAllText((Resolve-Path '${first[1]}').Path, $t, (New-Object System.Text.UTF8Encoding($false)))`].join('\n'), shell },
          { cmd: `Get-ChildItem '${DIR}' -Filter *.fixtures.ts | ForEach-Object { $t = [IO.File]::ReadAllText($_.FullName) -replace "\`r\`n", "\`n"; [IO.File]::WriteAllText($_.FullName, $t, (New-Object System.Text.UTF8Encoding($false))) }`, shell },
        );
      },
      (m) => {
        t.check(`${shell}: the repair ran`, attachedText(m).split(NOT_RUN).length - 1, 0);
        return reply.done();
      },
    );
    const after = await h.run(s!.id);
    t.check(`${shell}: the task is done`, after.tasks[0]!.status, 'done');
    const branch = `cop/${name}`;
    for (const [what, file, line] of all) {
      const b = raw(h, branch, file);
      const text = b.toString('utf8');
      const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
      const got = [text.includes(line), ['Тест', 'é ü', '— ✓', 'export const x = 1;'].every((x) => text.includes(x)), bom, text.includes('\r')];
      t.check(`${shell}: ${what} — the import is in, the letters kept, no BOM, LF`, got, [true, true, false, false]);
    }
    t.check(`${shell}: the chat was never asked for a reply it had no script for`, h.chat.problems, []);
  } catch (e) {
    t.truthy(`${shell}: ran without throwing`, false, (e as Error).stack ?? String(e));
  } finally {
    await h.stop();
  }
}

const found = detectShells().found;
if (found.powershell) await scenario('powershell');
else console.log('no Windows PowerShell on this machine: 5.1 not checked');
if (found.pwsh) await scenario('pwsh');
t.finish();
