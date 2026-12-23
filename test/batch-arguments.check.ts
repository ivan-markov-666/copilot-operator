/**
 * A batch file's arguments read a second time by cmd.exe (work, 2026-12-22).
 *
 * `& '.\node_modules\.bin\playwright.cmd' test … --grep-invert '@load|@schema-gate' --output='…'` ran `schema-gate` as a
 * command: cmd.exe, which runs every .cmd, read the `|` as a pipe; Playwright never got `--output` and wiped its default
 * test-results folder, evidence files in it.
 *
 * Every form here is run for real, in Windows PowerShell 5.1 and in PowerShell 7 where it is installed, against an
 * npm-like shim in a scratch project whose program writes down the arguments it got. The gate must refuse exactly the
 * forms whose arguments arrive changed, and let through the ones that arrive whole. And the call it proposes instead,
 * run the same way, must deliver every argument as written.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandRefusal } from '../src/exec/policy.js';

let wrong = 0;
const check = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

const root = mkdtempSync(join(tmpdir(), 'cop-batch-args-'));
const out = join(root, 'got.json');
const project = (dir: string): void => {
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'tool'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'tool', 'cli.js'), `require('fs').writeFileSync(process.env.BATCH_OUT, JSON.stringify(process.argv.slice(2)));\n`);
  // npm's own shim, as node_modules\.bin\playwright.cmd is written.
  const shim = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\tool\\cli.js" %*', '',
  ].join('\r\n');
  writeFileSync(join(dir, 'node_modules', '.bin', 'tool.cmd'), shim);
  writeFileSync(join(dir, 'node_modules', '.bin', 'tool2.cmd'), shim);
  writeFileSync(join(dir, 'node_modules', '.bin', 'tool2.ps1'), `& node "$PSScriptRoot/../tool/cli.js" $args\r\nexit $LASTEXITCODE\r\n`);
};
project(root);
project(join(root, 'sub'));

const shells = ['powershell', 'pwsh'].filter((s) => {
  try {
    execFileSync(s, ['-NoProfile', '-Command', '1'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});

/** The arguments the program got when PowerShell ran the line in `dir`, or null when it never ran. */
const run = (shell: string, line: string, dir = root): string[] | null => {
  rmSync(out, { force: true });
  try {
    execFileSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', line], { cwd: dir, env: { ...process.env, BATCH_OUT: out }, stdio: 'ignore', timeout: 60_000 });
  } catch {
    /* cmd.exe's "is not recognized" ends it with an exit code; what the program got is what counts */
  }
  return existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as string[]) : null;
};

type Form = [what: string, line: string, args: string[]];
const T = ".\\node_modules\\.bin\\tool.cmd";
const MANGLED: Form[] = [
  ['the work line itself', `& '${T}' test --grep-invert '@load|@schema-gate' --output='test-results/x'`, ['test', '--grep-invert', '@load|@schema-gate', '--output=test-results/x']],
  ['a pipe in double quotes', `& '${T}' --grep "@a|@b"`, ['--grep', '@a|@b']],
  ['joined to its option', `& '${T}' --grep='@a|@b'`, ['--grep=@a|@b']],
  ['an ampersand', `& '${T}' 'a&b'`, ['a&b']],
  ['a redirect (writes a file)', `& '${T}' 'a>zz.txt'`, ['a>zz.txt']],
  ['a caret', `& '${T}' 'a^b'`, ['a^b']],
  ['an environment variable by %', `& '${T}' '%PATHEXT%'`, ['%PATHEXT%']],
  ['through a variable', `$g = '@a|@b'; & '${T}' --grep $g`, ['--grep', '@a|@b']],
  ['called without &', `${T} --grep '@a|@b'`, ['--grep', '@a|@b']],
  ['without the extension, no .ps1 beside it', `& '.\\node_modules\\.bin\\tool' --grep '@a|@b'`, ['--grep', '@a|@b']],
  ['after Set-Location into the project', `Set-Location -LiteralPath 'sub'; & '${T}' --grep '@a|@b'`, ['--grep', '@a|@b']],
  ['a space, but a quote of its own', `& '${T}' 'say "a|b"'`, ['say "a|b"']],
];
const WHOLE: Form[] = [
  ['a space in it', `& '${T}' --grep '@a |@b'`, ['--grep', '@a |@b']],
  ['nothing cmd.exe reads', `& '${T}' test --list --workers=6`, ['test', '--list', '--workers=6']],
  ['node and the script itself', `& node '.\\node_modules\\tool\\cli.js' --grep '@a|@b'`, ['--grep', '@a|@b']],
  ['the .ps1 beside the .cmd, by the name alone', `& '.\\node_modules\\.bin\\tool2' --grep '@a|@b'`, ['--grep', '@a|@b']],
];

const gate = (line: string): string | null => commandRefusal(line, 'pwsh', [], [], process.env, { roots: [root], cwd: root });

for (const shell of shells) {
  for (const [what, line, args] of MANGLED) check(`${shell}: really changed — ${what}`, JSON.stringify(run(shell, line)) === JSON.stringify(args), false);
  for (const [what, line, args] of WHOLE) check(`${shell}: really whole — ${what}`, run(shell, line), args);
}
rmSync(join(root, 'zz.txt'), { force: true });

for (const [what, line, args] of MANGLED) {
  const reason = gate(line);
  check(`refused — ${what}`, /batch file/.test(reason ?? ''), true);
  const proposed = /`(& node '[^`]+)` — that is what/.exec(reason ?? '')?.[1];
  check(`  it names the node call — ${what}`, Boolean(proposed), true);
  const dir = line.startsWith('Set-Location') ? join(root, 'sub') : root;
  const prefix = line.startsWith('$g') ? "$g = '@a|@b'; " : '';
  // Windows PowerShell 5.1 loses a " inside an argument for every program, node.exe too: the refusal says so.
  if (args.some((x) => x.includes('"'))) check(`  it says how 5.1 loses the quote — ${what}`, /5\.1 also loses a "/.test(reason ?? ''), true);
  for (const shell of shells) if (proposed && !(shell === 'powershell' && args.some((x) => x.includes('"')))) check(`  ${shell}: the node call delivers it whole — ${what}`, run(shell, prefix + proposed, dir), args);
}
for (const [what, line] of WHOLE) check(`let through — ${what}`, gate(line), null);
check('let through — a cmd step, cmd reads its own line once', commandRefusal(`${T} --grep "@a|@b"`, 'cmd', [], [], process.env, { roots: [root], cwd: root }), null);
check('let through — a pipe to an .exe', gate(`git log -1 --format='%H|%s'`), null);

rmSync(root, { recursive: true, force: true });
console.log(wrong ? `\n${wrong} WRONG` : '\nall ok');
process.exit(wrong ? 1 : 0);
