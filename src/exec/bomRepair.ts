/**
 * The byte-order mark a step under Windows PowerShell 5.1 put in front of a file that had none (2026-12-21).
 *
 * Windows PowerShell 5.1 read a UTF-8 file without a BOM as Windows-1252, and wrote back what it had read as UTF-8: at work,
 * `$s = Get-Content f -Raw; … [IO.File]::WriteAllText(f, $s, (New-Object Text.UTF8Encoding $false))` turned every Cyrillic
 * letter, accent, dash and quote of the file into two or three others ("Тест" became "РўРµСЃС‚"); Add-Content wrote "?"s and
 * `>` wrote UTF-16. So under 5.1 the file commands read and write UTF-8 (`PWSH5_FILES`). But 5.1 has only one UTF-8 for them,
 * the one with a BOM, and a file written by Set-Content or `>` would then begin with three bytes it did not have, a change
 * of every such file in git. They are taken off here, after the step: from each file of the repository the step wrote — one
 * git says changed or new, written since the step began — whose version in the index has none, or that is new.
 *
 * Only where the folder is a git repository: elsewhere there is nothing to say what the file was, and a BOM is left as it is.
 */
import { execFile } from 'node:child_process';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
/** Past these, nothing is looked at: a step does not write that many files by hand. */
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;

function git(cwd: string, args: string[]): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'buffer', windowsHide: true, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }, (err, out) =>
      resolve(err ? null : (out as Buffer)),
    );
  });
}

async function startsWithBom(path: string): Promise<boolean> {
  const f = await open(path, 'r').catch(() => null);
  if (!f) return false;
  try {
    const head = Buffer.alloc(3);
    const { bytesRead } = await f.read(head, 0, 3, 0);
    return bytesRead === 3 && head.equals(BOM);
  } finally {
    await f.close().catch(() => undefined);
  }
}

/**
 * Takes off the BOM a step added, and says which files it was taken from (paths from the repository's top). `sinceMs` is when
 * the step began: a file not written since is not the step's.
 */
export async function removeAddedBoms(cwd: string, sinceMs: number): Promise<string[]> {
  const top = (await git(cwd, ['rev-parse', '--show-toplevel']))?.toString('utf8').trim();
  if (!top) return [];
  const status = await git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!status) return [];
  // `XY path\0`, and a rename's old path as one more entry after it
  const entries = status.toString('utf8').split('\0');
  const files: Array<{ path: string; tracked: boolean }> = [];
  for (let i = 0; i < entries.length && files.length < MAX_FILES; i += 1) {
    const e = entries[i]!;
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
    if (xy.includes('D')) continue;
    files.push({ path: e.slice(3), tracked: xy !== '??' && xy[0] !== 'A' });
  }
  const taken: string[] = [];
  for (const { path, tracked } of files) {
    const full = join(top, path);
    const st = await stat(full).catch(() => null);
    // A second of slack: some file systems keep the time to the second.
    if (!st?.isFile() || st.size > MAX_BYTES || st.mtimeMs < sinceMs - 1_000) continue;
    if (!(await startsWithBom(full))) continue;
    if (tracked) {
      const before = await git(top, ['cat-file', 'blob', `:${path}`]);
      if (!before || before.subarray(0, 3).equals(BOM)) continue;
    }
    const bytes = await readFile(full).catch(() => null);
    if (!bytes?.subarray(0, 3).equals(BOM)) continue;
    await writeFile(full, bytes.subarray(3)).then(
      () => taken.push(path),
      () => undefined,
    );
  }
  return taken;
}
