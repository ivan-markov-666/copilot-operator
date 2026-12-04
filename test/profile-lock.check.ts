/**
 * The lock on the browser profile: whose it is, by the process and not by its id alone.
 *
 * 2026-12-03, at work: the lock of a bot that had gone named process 11636, by then a `svchost.exe`, and every run was
 * refused "already in use by copilot-operator" until the file was moved aside by hand. Windows reuses ids, so a lock is
 * held only while the process under its id is the one that wrote it — created before the lock was taken. A lock found
 * stale is kept aside and taken over; one whose owner cannot be told is left, with what to do; a lock of a live bot is
 * never touched. And a browser that fails to open lets go of the lock it took.
 *
 *   npm run check:profile-lock
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { acquireProfileLock, profileLockOwner, setProcessStartForChecks, type ProcessStart } from '../src/transport/profileLock.js';
import { CopilotTransport } from '../src/transport/copilotTransport.js';

let wrong = 0;
function check(what: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong += 1;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const root = mkdtempSync(join(tmpdir(), 'cop-profile-lock-'));
let n = 0;
/** A profile folder with a lock in it, written by `pid` at `startedAt`. */
const profile = (lock?: { pid: number; startedAt: string } | string): string => {
  const dir = join(root, `p${(n += 1)}`);
  mkdirSync(dir, { recursive: true });
  if (lock !== undefined) {
    writeFileSync(join(dir, '.cop-lock.json'), typeof lock === 'string' ? lock : JSON.stringify(lock));
  }
  return dir;
};
const lockOf = (dir: string): { pid?: number; startedAt?: string } | null => {
  try {
    return JSON.parse(readFileSync(join(dir, '.cop-lock.json'), 'utf8'));
  } catch {
    return null;
  }
};
const kept = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('.cop-lock.stale-')) : []);
const thrown = (f: () => unknown): string => {
  try {
    f();
    return '';
  } catch (e) {
    return (e as Error).message;
  }
};

const OTHER = 11_636;
const TAKEN = '2026-12-02T08:40:17.353Z';
const at = Date.parse(TAKEN);
const processes = new Map<number, ProcessStart>();
setProcessStartForChecks((pid) => processes.get(pid) ?? 'gone');

try {
  console.log('--- the incident: the id of the bot that wrote the lock is now another program ---');
  {
    processes.set(OTHER, { created: at + 3 * 3_600_000, name: 'svchost.exe' });
    const dir = profile({ pid: OTHER, startedAt: TAKEN });
    let handle: ReturnType<typeof acquireProfileLock> | undefined;
    const said = thrown(() => (handle = acquireProfileLock(dir)));
    check('taken, not refused "already in use"', said, '');
    check('the lock is now this process', lockOf(dir)?.pid, process.pid);
    check('why it was taken over is said', /11636 is now svchost\.exe.*reused/.test(handle?.recovered?.why ?? ''), true);
    check('and the old lock kept aside, as it was', kept(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')).pid), [OTHER]);
    check('the System page does not call it the owner', profileLockOwner(dir), process.pid);
    handle?.release();
    check('let go of: the lock gone', lockOf(dir), null);
  }

  console.log('\n--- a lock of a process that is gone ---');
  {
    processes.delete(OTHER);
    const dir = profile({ pid: OTHER, startedAt: TAKEN });
    check('the System page: no owner', profileLockOwner(dir), null);
    const handle = acquireProfileLock(dir);
    check('taken over, and kept aside', [lockOf(dir)?.pid, kept(dir).length, /no longer running/.test(handle.recovered?.why ?? '')], [process.pid, 1, true]);
    handle.release();
  }

  console.log('\n--- a lock of a bot that is running is never taken ---');
  {
    processes.set(OTHER, { created: at - 60_000, name: 'node.exe' });
    const dir = profile({ pid: OTHER, startedAt: TAKEN });
    const said = thrown(() => acquireProfileLock(dir));
    check('refused, naming it', /already in use by copilot-operator \(process 11636/.test(said), true);
    check('its lock untouched, nothing kept aside', [lockOf(dir), kept(dir)], [{ pid: OTHER, startedAt: TAKEN }, []]);
    check('the System page: it is the owner', profileLockOwner(dir), OTHER);
  }

  console.log('\n--- whose it is cannot be told: left as it is, with what to do ---');
  {
    processes.set(OTHER, 'unknown');
    const dir = profile({ pid: OTHER, startedAt: TAKEN });
    const said = thrown(() => acquireProfileLock(dir));
    check('refused, saying it may be stale and was not taken over', /may be stale, and it was not taken over because whose it is could not be verified/.test(said), true);
    check('and how to move it aside', /Rename-Item -LiteralPath '.*\.cop-lock\.json' -NewName '\.cop-lock\.stale\.json'/.test(said), true);
    check('its lock untouched', lockOf(dir), { pid: OTHER, startedAt: TAKEN });
    processes.set(OTHER, { created: at - 60_000, name: 'node.exe' });
    const undated = profile({ pid: OTHER, startedAt: 'yesterday' });
    check('a lock that does not say when it was taken, its id running: not taken either', [/could not be verified/.test(thrown(() => acquireProfileLock(undated))), lockOf(undated)?.pid], [true, OTHER]);
  }

  console.log('\n--- a lock cut short in writing, and this process\'s own ---');
  {
    const cut = profile('{"pid": 116');
    const handle = acquireProfileLock(cut);
    check('unreadable: taken over', [lockOf(cut)?.pid, kept(cut).length], [process.pid, 1]);
    handle.release();
    const own = profile({ pid: process.pid, startedAt: TAKEN });
    const again = acquireProfileLock(own);
    check("this process's own, left before: taken again, nothing kept aside", [lockOf(own)?.pid, kept(own).length, again.recovered], [process.pid, 0, undefined]);
    again.release();
  }

  console.log('\n--- letting go removes only the lock this process wrote ---');
  {
    processes.delete(OTHER);
    const dir = profile();
    const handle = acquireProfileLock(dir);
    // Another bot found it stale (say this one hung) and took it over.
    const theirs = { pid: OTHER, startedAt: new Date().toISOString() };
    writeFileSync(join(dir, '.cop-lock.json'), JSON.stringify(theirs));
    handle.release();
    check("another's lock is left", lockOf(dir), theirs);
  }

  console.log('\n--- only the newest stale locks are kept ---');
  {
    processes.delete(OTHER);
    const dir = profile();
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(dir, '.cop-lock.json'), JSON.stringify({ pid: OTHER, startedAt: TAKEN }));
      acquireProfileLock(dir).release();
      await new Promise((r) => setTimeout(r, 5));
    }
    check('three kept', kept(dir).length, 3);
  }

  console.log('\n--- a browser that fails to open lets go of the lock ---');
  {
    const dir = profile();
    const transport = new CopilotTransport({ profileDir: dir, transportDir: join(root, 'transport'), chatUrl: 'about:blank', channel: 'no-such-browser-channel', headless: true, replyTimeoutMs: 1000, signInTimeoutMs: 1000 } as never);
    const said = await transport.open().then(() => '', (e: Error) => e.message);
    check('the opening failed', said !== '', true);
    check('and left no lock behind', lockOf(dir), null);
    check('so the next start is not refused', thrown(() => acquireProfileLock(dir).release()), '');
  }

  console.log('\n--- with real processes: a reused id, and the bot that wrote the lock ---');
  {
    setProcessStartForChecks();
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => setTimeout(r, 1_000));
    try {
      const reused = profile({ pid: other.pid!, startedAt: new Date(Date.now() - 3_600_000).toISOString() });
      const said = thrown(() => acquireProfileLock(reused).release());
      check('a running process created after the lock was taken: not its owner, taken over', [said, kept(reused).length], ['', 1]);
      const live = profile({ pid: other.pid!, startedAt: new Date().toISOString() });
      check('the same process, the lock taken after it started: its owner, refused', /already in use by copilot-operator/.test(thrown(() => acquireProfileLock(live))), true);
      check('and its lock untouched', lockOf(live)?.pid, other.pid);
    } finally {
      other.kill();
    }
  }
} finally {
  setProcessStartForChecks();
  rmSync(root, { recursive: true, force: true });
}

console.log(wrong === 0 ? '\nall good' : `\n${wrong} wrong`);
process.exit(wrong === 0 ? 0 : 1);
