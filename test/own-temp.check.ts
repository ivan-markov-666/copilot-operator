/**
 * A program can be given a temporary folder in the project (2026-12-30, at work).
 *
 * A test framework writes its query files to `os.tmpdir()`; the line that pointed TEMP at a folder of the project was
 * refused, as if it went to the machine's Temp. Here every way of writing it passes the gate and one is really run, with
 * a step's own environment; the machine's Temp, read or written, stays refused.
 *
 *   npm run check:own-temp
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunConfigSchema } from '../src/config/schema.js';
import { commandRefusal } from '../src/exec/policy.js';
import { stepEnvironment } from '../src/exec/stepEnv.js';

let wrong = 0;
const check = (what: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what.replace(/\n/g, '⏎')}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const cfg = RunConfigSchema.parse({}).execution;
const root = String.raw`C:\Projects\demo`;
const gate = (line: string): string | null => commandRefusal(line, 'pwsh', cfg.denyPatterns, cfg.allowedPrograms, process.env, { roots: [root], cwd: root });

console.log('--- a folder of the project: not refused ---');
for (const line of [
  "$env:TEMP = 'C:\\Projects\\demo\\.cop-tmp\\t'; npx playwright test",
  "$env:TEMP = (Resolve-Path '.cop-tmp').Path; $env:TMP = $env:TEMP; npx playwright test",
  "$t = Join-Path (Get-Location) '.cop-tmp'; New-Item -ItemType Directory -Force $t | Out-Null; $env:TEMP = $t; $env:TMP = $t; npx playwright test",
  '$env:TEMP = $env:TMP = "$PWD\\.cop-tmp"\nnpx playwright test',
  '${env:TEMP} = "$PWD\\.cop-tmp"; npx playwright test',
  '$env:TEMP="$PWD\\.cop-tmp"; New-Item -ItemType Directory -Force $env:TEMP | Out-Null; npx playwright test',
  '$old = $env:TEMP; try { $env:TEMP = "$PWD\\.cop-tmp"; npx playwright test } finally { $env:TEMP = $old }',
  '$a = $env:TEMP; $b = $env:TMP; try { $env:TEMP = "$PWD\\.cop-tmp"; $env:TMP = $env:TEMP; Get-ChildItem $env:TMP; npx playwright test } finally { $env:TEMP = $a; $env:TMP = $b }',
]) check(line, gate(line), null);

console.log("\n--- the machine's Temp, or a folder outside: still refused ---");
for (const line of [
  'Get-ChildItem $env:TEMP',
  'Get-ChildItem $env:TEMP; $env:TEMP = "$PWD\\.cop-tmp"',
  "$env:TEMP = 'C:\\Users\\x'; npx playwright test",
  "$env:TEMP = '..\\..\\x'; npx playwright test",
  '$env:TEMP = $env:USERPROFILE; npx playwright test',
  '$env:TEMP = "$env:LOCALAPPDATA\\Temp"; npx playwright test',
  '$env:TEMP = "$PWD\\.cop-tmp"; Get-ChildItem $env:TMP',
  '$env:TMP = $env:TEMP; Get-ChildItem $env:TMP',
  'if ($false) { $env:TEMP = "$PWD\\.cop-tmp" }; Get-ChildItem $env:TEMP',
  '$old = $env:TEMP; $env:TEMP = "$PWD\\.cop-tmp"; $env:TEMP = $old; Get-ChildItem $env:TEMP',
  '$old = $env:TEMP; $env:TEMP = "$PWD\\.cop-tmp"; Get-ChildItem $old; $env:TEMP = $old',
  '$old = $env:TEMP; $env:TEMP = "$PWD\\.cop-tmp"; Get-ChildItem ${old}; $env:TEMP = $old',
  '$env:TEMP = "$PWD\\.cop-tmp"; Get-ChildItem "$env:TEMP\\..\\..\\.."',
  '$env:TEMP = "$PWD\\.cop-tmp"; node "$env:TEMP\\x.js"',
  '$env:APPDATA = "$PWD\\.cop-tmp"; npx playwright test',
]) check(line, gate(line)?.startsWith('refused') ?? false, true);

if (process.platform === 'win32') {
  console.log("\n--- really run, with a step's own environment ---");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cop-own-temp-')));
  try {
    const run = (line: string): string => execFileSync('powershell.exe', ['-NoProfile', '-Command', line], { cwd: dir, env: stepEnvironment() }).toString().trim();
    const js = `const f=require('fs'),o=require('os'),p=require('path');f.writeFileSync(p.join(o.tmpdir(),'q.kql'),'x');console.log(o.tmpdir())`;
    const where = run(`$t = "$PWD\\.cop-tmp\\run"; New-Item -ItemType Directory -Force $t | Out-Null; $env:TEMP = $t; $env:TMP = $t; node -e "${js}"`);
    check("node's os.tmpdir() is the folder given", where.toLowerCase(), join(dir, '.cop-tmp', 'run').toLowerCase());
    check('and its file is there', readdirSync(join(dir, '.cop-tmp', 'run')), ['q.kql']);
    check('without that, a step has a Temp all the same', run('node -p "require(\'os\').tmpdir().length > 3"'), 'true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`\nfailures: ${wrong} (expect 0)`);
process.exit(wrong === 0 ? 0 : 1);
