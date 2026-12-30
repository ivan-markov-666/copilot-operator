/**
 * The folder a refused command wants, when it is one the operator could sensibly allow (operator, 2026-12-30: a second
 * worktree of the repository was refused, and allowing it meant leaving the chat for Settings).
 *
 * The boundary stays where it is: nothing here opens it. It names the folder for a card — "Allow this folder" — which
 * only the operator answers, in every kind of run. And it names only the root of a git repository or worktree: the
 * folder somebody works in, never the path itself, a drive, or a folder with a project somewhere under it. Windows' own
 * folders, installed programs, the profile and what lies in its AppData and dot-folders, and the bot's own checkout are
 * never named, whatever they hold: for those the refusal stands and Settings are the way.
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { isWithin, outsidePath, type Confinement } from './confinement.js';
import { isOwnCheckout } from './workDir.js';

/** At most this many folders on one card; a line that needs more is not one step's work. */
const MOST = 3;

function repositoryRoot(path: string): string | null {
  for (let dir = path; ; ) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function neverOffered(dir: string, env: NodeJS.ProcessEnv): boolean {
  let real: string;
  try {
    // Where a junction or a link really leads.
    real = realpathSync.native(dir);
  } catch {
    return true;
  }
  if (/^[\\/]{2}/.test(real) || win32.parse(real).root.toLowerCase() === real.toLowerCase()) return true;
  const system = [env.SystemRoot, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData].filter((d): d is string => !!d);
  if (isWithin(real, system)) return true;
  const home = env.USERPROFILE;
  if (home) {
    if (isWithin(home, [real])) return true;
    if (isWithin(real, [home]) && /^(?:\.|AppData(?:$|[\\/]))/i.test(win32.relative(home, real))) return true;
  }
  return isOwnCheckout(real);
}

/** The repositories a command would have to be let into, and nothing else in its way; empty when it cannot be put so. */
export function foldersWanted(command: string, c: Confinement, env: NodeJS.ProcessEnv = process.env): string[] {
  const wanted: string[] = [];
  for (;;) {
    const reach = outsidePath(command, { ...c, roots: [...c.roots, ...wanted] });
    if (reach === null) return wanted;
    const dir = reach.path && wanted.length < MOST ? repositoryRoot(reach.path) : null;
    if (!dir || neverOffered(dir, env)) return [];
    wanted.push(dir);
  }
}

/** What the chat is told when the operator said no to the folder; asked once in a run. */
export function folderDeclined(dirs: string[]): string {
  return (
    `refused: the operator was asked to let this work into ${dirs.join(' and ')} and said no. Do not reach for it again: ` +
    'go on inside the project folders, or end `blocked` and say what cannot be done without it.'
  );
}
