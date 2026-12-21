/**
 * Files edited under Windows PowerShell 5.1 keep their letters, and no BOM they did not have (2026-12-21, at work).
 *
 * 5.1 read a UTF-8 file without a BOM as Windows-1252: `$s = Get-Content f -Raw; … [IO.File]::WriteAllText(f, $s, UTF-8)`
 * — the form the chat wrote at work — turned "Тест" into "РўРµСЃС‚"; Add-Content wrote Cyrillic as "?"; `>` wrote UTF-16.
 * Run here through the runner, in the real powershell.exe, in a git repository and in a folder that is not one.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStep } from '../src/exec/runner.js';
import { detectShells } from '../src/exec/shells.js';
const findShell = (s: 'pwsh' | 'powershell'): string | null => detectShells().found[s];

let wrong = 0;
function check(what: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const TEXT = '// Тест: é ü — “quotes” ✓\nexport const a = 1;\n';
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const read = (p: string): { bom: boolean; text: string } => {
  const b = readFileSync(p);
  return b[0] === 0xff && b[1] === 0xfe ? { bom: false, text: `UTF-16: ${b.toString('utf16le')}` } : { bom: b.subarray(0, 3).equals(BOM), text: b.toString('utf8').replace(/^\uFEFF/, '') };
};

async function main(): Promise<void> {
  if (!findShell('powershell')) {
    console.log('no Windows PowerShell on this machine: nothing to check');
    return;
  }
  const base = mkdtempSync(join(tmpdir(), 'cop-encoding-'));
  try {
    const repo = join(base, 'repo');
    const plain = join(base, 'plain');
    for (const d of [repo, plain]) execFileSync('powershell.exe', ['-NoProfile', '-Command', `New-Item -ItemType Directory -Force '${d}' | Out-Null`]);
    const g = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=check', '-c', 'user.email=check@example.invalid', ...args], { stdio: 'pipe' });
    g('init', '-q');
    const files = ['raw.ts', 'set.ts', 'pipe.ts', 'add.ts', 'redirect.ts'];
    for (const f of files) writeFileSync(join(repo, f), TEXT, 'utf8');
    writeFileSync(join(repo, 'hasbom.ts'), Buffer.concat([BOM, Buffer.from(TEXT, 'utf8')]));
    g('add', '-A');
    g('commit', '-q', '-m', 'files');
    writeFileSync(join(plain, 'raw.ts'), TEXT, 'utf8');

    const step = async (cwd: string, command: string) =>
      await runStep({ id: 1, shell: 'powershell', command, cwd, logPath: join(base, 'steps.log'), idleTimeoutMs: 60_000, hardTimeoutMs: 120_000 });
    const forms: Array<[string, string]> = [
      ['raw.ts', "$p='raw.ts'; $s=Get-Content $p -Raw; $s=$s.Replace('a = 1','a = 2'); [IO.File]::WriteAllText((Resolve-Path $p).Path,$s,(New-Object System.Text.UTF8Encoding($false)))"],
      ['set.ts', "$p='set.ts'; $s=Get-Content $p -Raw; Set-Content -Path $p -Value $s.Replace('a = 1','a = 2') -NoNewline"],
      ['pipe.ts', "(Get-Content pipe.ts) -replace 'a = 1','a = 2' | Set-Content pipe.ts"],
      ['add.ts', "Add-Content -Path add.ts -Value '// добавено'"],
      ['redirect.ts', "$s = Get-Content redirect.ts -Raw; $s.Replace('a = 1','a = 2') > redirect.ts"],
      ['hasbom.ts', "$s = Get-Content hasbom.ts -Raw; Set-Content hasbom.ts $s.Replace('a = 1','a = 2') -NoNewline"],
      ['new.ts', "Set-Content new.ts '// ново ✓'"],
    ];
    for (const [file, command] of forms) {
      const r = await step(repo, command);
      check(`${file}: the step ran`, [r.outcome, r.exitCode], ['completed', 0]);
    }
    const kept = (file: string, words: string[]) => {
      const f = read(join(repo, file));
      return words.every((w) => f.text.includes(w)) ? 'kept' : f.text.slice(0, 50);
    };
    const letters = ['Тест', 'é ü', '— “quotes” ✓'];
    for (const f of ['raw.ts', 'set.ts', 'pipe.ts', 'redirect.ts']) {
      check(`${f}: its letters kept, and edited`, [kept(f, [...letters, 'a = 2']), read(join(repo, f)).bom], ['kept', false]);
    }
    check('add.ts: the Cyrillic line added as written, no BOM', [kept('add.ts', [...letters, '// добавено']), read(join(repo, 'add.ts')).bom], ['kept', false]);
    check('hasbom.ts: edited, and the BOM it had kept', [kept('hasbom.ts', [...letters, 'a = 2']), read(join(repo, 'hasbom.ts')).bom], ['kept', true]);
    check('new.ts: a new file, its letters and no BOM', [kept('new.ts', ['// ново ✓']), read(join(repo, 'new.ts')).bom], ['kept', false]);
    check('nothing else changed: git sees only the edits', String(g('status', '--porcelain')).split('\n').filter(Boolean).sort(), [' M add.ts', ' M hasbom.ts', ' M pipe.ts', ' M raw.ts', ' M redirect.ts', ' M set.ts', '?? new.ts']);

    const r = await step(plain, forms[0]![1]);
    check('outside git: the step ran and the letters are kept', [r.outcome, read(join(plain, 'raw.ts')).text.includes('Тест')], ['completed', true]);

    const pwsh = findShell('pwsh');
    if (pwsh) {
      writeFileSync(join(repo, 'seven.ts'), TEXT, 'utf8');
      const s = await runStep({ id: 2, shell: 'pwsh', command: "$s = Get-Content seven.ts -Raw; Set-Content seven.ts $s.Replace('a = 1','a = 2') -NoNewline", cwd: repo, logPath: join(base, 'steps.log') });
      check('PowerShell 7 as it was: UTF-8 without a BOM', [s.outcome, kept('seven.ts', [...letters, 'a = 2']), read(join(repo, 'seven.ts')).bom], ['completed', 'kept', false]);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  console.log('\nwrong:', wrong, '(expect 0)');
  if (wrong > 0) process.exitCode = 1;
}
void main();
