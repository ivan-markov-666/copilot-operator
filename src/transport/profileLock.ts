/**
 * Guards the browser profile directory.
 *
 * Chromium profiles are single-writer. If any Edge process already has this profile open,
 * a second launch does not get its own browser: it hands the request to the running one and
 * exits, which Playwright then reports as
 *
 *   Target page, context or browser has been closed
 *
 * a message that says nothing about the actual cause. That failure has already been seen in
 * practice, with leftover `msedge.exe` processes still holding the profile from an earlier
 * run. So the profile is checked and locked before the browser is launched, and the error
 * says what to do.
 */
import { writeFileSync, readFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { winPsEnv } from '../exec/winps.js';

export type ProfileUser = { pid: number; commandLine: string; /** The process that started it. */ parentPid?: number };

/**
 * Edge processes that currently have this profile open.
 *
 * Windows only, via CIM. A failure to query is reported as "unknown" rather than "none", so
 * a broken check never silently claims the profile is free.
 */
export function findEdgeUsingProfile(profileDir: string): ProfileUser[] | 'unknown' {
  // The folder as text, not a pattern: -like read a [ or ] in a path as a wildcard (2026-10-22).
  const script =
    `$dir = '${profileDir.replace(/'/g, "''")}'; ` +
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ` +
    `Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($dir, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ` +
    `Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress`;

  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: winPsEnv(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.status !== 0 || typeof res.stdout !== 'string') return 'unknown';

  const text = res.stdout.trim();
  if (text.length === 0) return [];
  try {
    type Row = { ProcessId: number; ParentProcessId?: number; CommandLine: string };
    const parsed = JSON.parse(text) as Row | Row[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map((p) => ({ pid: p.ProcessId, commandLine: p.CommandLine ?? '', ...(typeof p.ParentProcessId === 'number' ? { parentPid: p.ParentProcessId } : {}) }));
  } catch {
    return 'unknown';
  }
}

/**
 * Whose the Edge holding the profile is (2026-10-22: the System page called the bot's own chat window — kept open
 * between messages — a stray Edge that "would make a run fail"). Edge's main process is the one whose parent is not
 * itself an Edge holding the profile; the others are its children. When every main process was started by `owner` —
 * the bot's API, whose browser Playwright launches as its child — it is the bot's own.
 */
export function profileHolder(users: ProfileUser[] | 'unknown', owner: number): 'free' | 'own' | 'other' | 'unknown' {
  if (users === 'unknown') return 'unknown';
  if (users.length === 0) return 'free';
  const pids = new Set(users.map((u) => u.pid));
  const mains = users.filter((u) => u.parentPid === undefined || !pids.has(u.parentPid));
  return mains.length > 0 && mains.every((m) => m.parentPid === owner) ? 'own' : 'other';
}

/** A lock as it is written: the bot process that took it, and when. */
type HeldLock = { pid: number; startedAt: string };

/** What a process id is now: when the process under it was created, or gone, or not known (the query failed). */
export type ProcessStart = { created: number; name: string } | 'gone' | 'unknown';

/** Reads when the process now under an id was created, synchronously: the lock is taken before the browser opens. */
function readProcessStart(pid: number): ProcessStart {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return 'gone';
  }
  if (process.platform !== 'win32') return 'unknown';
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}"; ` +
    "if ($p) { @{ name = $p.Name; created = $p.CreationDate.ToFileTimeUtc() } | ConvertTo-Json -Compress } else { 'gone' }";
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { env: winPsEnv(), encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (res.status !== 0 || typeof res.stdout !== 'string') return 'unknown';
  const text = res.stdout.trim();
  if (text === 'gone') return 'gone';
  try {
    const row = JSON.parse(text) as { name?: unknown; created?: unknown };
    if (typeof row.created !== 'number' || row.created <= 0) return 'unknown';
    return { created: Math.round(row.created / 10_000 - 11_644_473_600_000), name: typeof row.name === 'string' ? row.name : '' };
  } catch {
    return 'unknown';
  }
}

let processStartOf: (pid: number) => ProcessStart = readProcessStart;
/** For the checks: what a process id is, without real processes. Undefined puts the real one back. */
export function setProcessStartForChecks(read?: (pid: number) => ProcessStart): void {
  processStartOf = read ?? readProcessStart;
}

/** Slack between when a process was created and when it wrote its lock: one clock, read twice. */
const STARTED_SLACK_MS = 1_000;

/**
 * Whether the process that wrote a lock still holds it. An id alone is not enough (2026-12-03, at work: the lock of
 * a bot that had gone named process 11636, by then a `svchost.exe`, and every run was refused "already in use" until
 * the file was moved by hand): Windows reuses ids. The writer was running when it wrote the lock, so it was created
 * before `startedAt`; a process under the same id created after it is another one. Not known when the id is taken and
 * its process cannot be read.
 */
export function lockState(held: HeldLock): { state: 'held' } | { state: 'stale'; why: string } | { state: 'unknown'; why: string } {
  if (held.pid === process.pid) return { state: 'held' };
  const at = Date.parse(held.startedAt);
  const now = processStartOf(held.pid);
  if (now === 'gone') return { state: 'stale', why: `process ${held.pid} is no longer running` };
  if (now === 'unknown') return { state: 'unknown', why: `process ${held.pid} is running, and when it was started could not be read` };
  if (!Number.isFinite(at)) return { state: 'unknown', why: `process ${held.pid} is running, and the lock does not say when it was taken` };
  if (now.created > at + STARTED_SLACK_MS) {
    return { state: 'stale', why: `process ${held.pid} is now ${now.name || 'another program'}, started ${new Date(now.created).toISOString()} — after the lock was taken, so its id was reused` };
  }
  return { state: 'held' };
}

function readLock(lockPath: string): HeldLock | null {
  try {
    const held = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown; startedAt?: unknown };
    return typeof held.pid === 'number' ? { pid: held.pid, startedAt: typeof held.startedAt === 'string' ? held.startedAt : '' } : null;
  } catch {
    return null;
  }
}

/** The bot process whose lock is on the profile, while it holds it: the API that opened the browser on it. */
export function profileLockOwner(profileDir: string): number | null {
  const held = readLock(join(profileDir, '.cop-lock.json'));
  return held && lockState(held).state === 'held' ? held.pid : null;
}

/** A lock found stale and put aside: whose it was, why, and where the file was kept. */
export type LockRecovery = { pid: number; startedAt: string; why: string; keptAs: string };
export type LockHandle = { release: () => void; recovered?: LockRecovery };

/** How many stale locks put aside are kept, newest first. */
const KEPT_STALE = 3;

/** A stale lock kept as `.cop-lock.stale-<time>.json`, and only the newest few of those. */
function putAside(profileDir: string, lockPath: string, held: HeldLock | null, why: string): LockRecovery {
  const keptAs = join(profileDir, `.cop-lock.stale-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  try {
    renameSync(lockPath, keptAs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  try {
    const old = readdirSync(profileDir).filter((f) => /^\.cop-lock\.stale-.*\.json$/.test(f)).sort().reverse();
    for (const f of old.slice(KEPT_STALE)) unlinkSync(join(profileDir, f));
  } catch {
    /* keeping a few more is no harm */
  }
  return { pid: held?.pid ?? 0, startedAt: held?.startedAt ?? '', why, keptAs };
}

/**
 * Takes the lock, or explains why it cannot.
 *
 * A stale lock (its process gone, or its id now another process's) is put aside, kept as `.cop-lock.stale-<time>.json`,
 * and taken over, because a crashed run would otherwise leave the profile unusable until someone moved a file they have
 * never heard of. A lock whose owner cannot be told is not touched: the error says what was found and what to do. The
 * lock is created only if no other is there at that moment, so two starting at once do not both take it; and only the
 * lock this process wrote is removed when it lets go, or when it exits.
 */
export function acquireProfileLock(profileDir: string): LockHandle {
  mkdirSync(profileDir, { recursive: true });
  const lockPath = join(profileDir, '.cop-lock.json');
  let recovered: LockRecovery | undefined;

  if (existsSync(lockPath)) {
    const held = readLock(lockPath);
    // An unreadable lock file is a write cut short: stale by definition. This process's own, left by a window it opened
    // before, is its to take again.
    const own = held?.pid === process.pid;
    const state = own
      ? ({ state: 'stale', why: "it is this process's own" } as const)
      : held
        ? lockState(held)
        : ({ state: 'stale', why: 'the lock file could not be read' } as const);
    if (state.state === 'held') {
      throw new Error(
        `The browser profile at ${profileDir} is already in use by copilot-operator ` +
          `(process ${held!.pid}, started ${held!.startedAt}). Wait for that run to finish, or stop it.`,
      );
    }
    if (state.state === 'unknown') {
      throw new Error(
        `The browser profile at ${profileDir} could not be opened: its lock names ${state.why}. ` +
          'It may be stale, and it was not taken over because whose it is could not be verified.\n' +
          `Check whether another copilot-operator is running (it answers on its port, 4000 by default). If none is, move the lock aside:\n` +
          `  Rename-Item -LiteralPath '${lockPath.replace(/'/g, "''")}' -NewName '.cop-lock.stale.json'`,
      );
    }
    if (own) unlinkSync(lockPath);
    else recovered = putAside(profileDir, lockPath, held, state.why);
  }

  const users = findEdgeUsingProfile(profileDir);
  if (Array.isArray(users) && users.length > 0) {
    const pids = users.map((u) => u.pid).join(', ');
    throw new Error(
      `Microsoft Edge is already running with this profile (process ${pids}), so a new ` +
        `browser cannot be launched and Playwright would fail with "Target page, context or ` +
        `browser has been closed".\n` +
        `Close that Edge window, or end those processes:\n` +
        `  Stop-Process -Id ${users.map((u) => u.pid).join(',')} -Force\n` +
        `Profile: ${profileDir}`,
    );
  }

  const mine: HeldLock = { pid: process.pid, startedAt: new Date().toISOString() };
  try {
    // Only if none is there: of two starting at once, one takes it and the other is told.
    writeFileSync(lockPath, JSON.stringify(mine), { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const other = readLock(lockPath);
    if (other?.pid !== process.pid) {
      throw new Error(
        `The browser profile at ${profileDir} was taken by another copilot-operator just now ` +
          `(process ${other?.pid ?? 'unknown'}). Wait for that run to finish, or stop it.`,
      );
    }
    writeFileSync(lockPath, JSON.stringify(mine), 'utf8');
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    // Only the lock this process wrote: never another's that took over a lock it found stale.
    const now = readLock(lockPath);
    if (now && now.pid === mine.pid && now.startedAt === mine.startedAt) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    }
  };
  process.once('exit', release);
  return { release, ...(recovered ? { recovered } : {}) };
}
