/**
 * A batch file reads its arguments a second time, as cmd.exe.
 *
 * Work, 2026-12-22: `& '.\node_modules\.bin\playwright.cmd' test … --grep-invert '@load|@schema-gate' --output='…'`.
 * PowerShell passed `@load|@schema-gate` as it should, without quotes because it holds no space; but a `.cmd` or `.bat`
 * is run by cmd.exe, which read the line again and took the `|` for a pipe: "'schema-gate' is not recognized", EPIPE,
 * and Playwright, never told `--output`, wiped its default test-results folder, evidence files in it.
 *
 * Seen on this machine in Windows PowerShell 5.1 and in PowerShell 7.6, every way of quoting (single, double, joined
 * `--grep='a|b'`, a variable, `^|`): an argument with no space in it reaches cmd.exe bare, so `|` and `&` start another
 * command, `>` and `<` redirect (`'a>b'` wrote the file b), `^` is dropped, and `%NAME%` is replaced. One with a space
 * is put in double quotes by PowerShell and arrives whole — unless it holds a `"` of its own, which ends those quotes.
 *
 * So the step is refused before it runs, with the call that does not go through cmd.exe: node and the script the
 * `.cmd` would have started, read out of the `.cmd` itself (npm's shims name it), or the `.ps1` beside it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

import type { Shell } from './shells.js';

/** One word of a statement: its text as written, and its value as PowerShell gives it to a program. */
type Word = { text: string; value: string; variable?: string };

/** Splits the command into statements at `;`, `|`, newlines and brackets outside quotes, each into its words. */
function statements(command: string): Word[][] {
  const out: Word[][] = [];
  let words: Word[] = [];
  let text = '';
  let value = '';
  let quote: "'" | '"' | null = null;
  let started = false;
  const word = (): void => {
    if (started) {
      const variable = /^\$([A-Za-z_][\w]*)$/.exec(text)?.[1];
      words.push({ text, value, ...(variable ? { variable } : {}) });
    }
    text = '';
    value = '';
    started = false;
  };
  const statement = (): void => {
    word();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      text += ch;
      if (ch === "'" && command[i + 1] === "'") {
        value += "'";
        text += "'";
        i += 1;
      } else if (ch === "'") quote = null;
      else value += ch;
      continue;
    }
    if (quote === '"') {
      text += ch;
      if (ch === '`' && i + 1 < command.length) {
        text += command[i + 1];
        value += command[i + 1];
        i += 1;
      } else if (ch === '"' && command[i + 1] === '"') {
        value += '"';
        text += '"';
        i += 1;
      } else if (ch === '"') quote = null;
      else value += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      text += ch;
      continue;
    }
    if (ch === '`' && command[i + 1] === '\n') {
      i += 1;
      word();
      continue;
    }
    if (ch === '`' && i + 1 < command.length) {
      started = true;
      text += ch + command[i + 1];
      value += command[i + 1];
      i += 1;
      continue;
    }
    if (ch === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i += 1;
      statement();
      continue;
    }
    if (';|\n{}()'.includes(ch) || (ch === '&' && command[i + 1] === '&')) {
      if (ch === '&') i += 1;
      statement();
      continue;
    }
    if (/\s/.test(ch)) {
      word();
      continue;
    }
    started = true;
    text += ch;
    value += ch;
  }
  statement();
  return out;
}

/** What a variable holds, when the command gives it a literal before the place it is used. */
function literalAssignments(command: string): Map<string, string> {
  const held = new Map<string, string>();
  const re = /\$([A-Za-z_]\w*)\s*=\s*('(?:[^']|'')*'|"(?:[^"`$]|`.|"")*")/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const raw = m[2]!;
    held.set(m[1]!.toLowerCase(), raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw.slice(1, -1).replace(/`(.)/g, '$1').replace(/""/g, '"'));
  }
  return held;
}

const BATCH = /\.(?:cmd|bat)$/i;

/** The batch file PowerShell would run for this call target, or null: by its extension, or the first file found for it. */
function batchOf(target: string, cwd: string | undefined, env: NodeJS.ProcessEnv): string | null {
  if (BATCH.test(target)) return target;
  if (win32.extname(target) !== '' || target.includes('$')) return null;
  const pick = (base: string): string | null | undefined => {
    if (existsSync(`${base}.ps1`) || existsSync(`${base}.exe`) || existsSync(`${base}.com`)) return null;
    for (const ext of ['.cmd', '.bat']) if (existsSync(`${base}${ext}`)) return `${base}${ext}`;
    return undefined;
  };
  if (/[\\/]/.test(target)) {
    if (!cwd) return null;
    const found = pick(win32.resolve(cwd, target));
    return found ? `${target}${win32.extname(found)}` : null;
  }
  if (!/^[\w.-]+$/.test(target)) return null;
  for (const dir of (env.PATH ?? env.Path ?? '').split(';').filter(Boolean)) {
    const found = pick(win32.join(dir, target));
    if (found === null) return null;
    if (found) return found;
  }
  return null;
}

/** What makes cmd.exe change an argument, or null. */
function mangled(value: string, env: NodeJS.ProcessEnv): string | null {
  const special = /[&|<>^]/.exec(value)?.[0];
  if (special && (!/\s/.test(value) || value.includes('"'))) {
    return {
      '|': '`|` starts a pipe into another command',
      '&': '`&` starts another command',
      '>': '`>` writes what is printed into a file',
      '<': '`<` reads a file as the input',
      '^': '`^` is dropped',
    }[special]!;
  }
  const name = /%([A-Za-z_][\w()]*)%/.exec(value)?.[1];
  if (name && Object.keys(env).some((k) => k.toLowerCase() === name.toLowerCase())) return `\`%${name}%\` is replaced by the environment variable's value`;
  return null;
}

/** The script the batch file starts with node, as npm's shims name it, or null. */
function scriptOfShim(batch: string, cwd: string | undefined): string | null {
  const onDisk = win32.isAbsolute(batch) ? batch : cwd ? win32.resolve(cwd, batch) : null;
  if (!onDisk) return null;
  let text: string;
  try {
    text = readFileSync(onDisk, 'utf8');
  } catch {
    return null;
  }
  const rel = /"%dp0%\\([^"%]+?\.[cm]?js)"/i.exec(text)?.[1];
  return rel ? win32.normalize(win32.join(win32.dirname(batch), rel)) : null;
}

/**
 * Why a PowerShell step must not run as written because a batch file it calls would get other arguments than it
 * says, or null. Not for a cmd step: what the chat writes there is cmd's own line, read once.
 */
export function batchArgumentRefusal(command: string, shell: Shell, cwd?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (shell === 'cmd') return null;
  const held = literalAssignments(command);
  let here = cwd;
  for (const words of statements(command)) {
    const first = words[0]!;
    // Where the command moves to, so a relative batch file is looked for where it runs.
    if (/^(?:set-location|cd|sl|push-location|pushd|chdir)$/i.test(first.text)) {
      const to = words.slice(1).find((w) => !w.text.startsWith('-'));
      if (to && here && !to.text.includes('$')) here = win32.resolve(here, to.value);
      continue;
    }
    const call = first.text === '&' || first.text === '.' ? 1 : 0;
    const target = words[call];
    if (!target || (call === 0 && (target.text.startsWith('$') || target.text.startsWith('-')))) continue;
    const batch = batchOf(target.value, here, env);
    if (!batch) continue;
    for (const arg of words.slice(call + 1)) {
      const value = arg.variable ? held.get(arg.variable.toLowerCase()) : arg.text.includes('$') && arg.text.includes('"') ? null : arg.value;
      if (value === undefined || value === null) continue;
      const what = mangled(value, env);
      if (!what) continue;
      const script = scriptOfShim(batch, here);
      const quotedScript = script ? `'${script.replace(/'/g, "''")}'` : null;
      const rest = words.slice(call + 1).map((w) => w.text).join(' ');
      return (
        `${target.value} is a batch file, and Windows runs a batch file through cmd.exe, which reads its arguments a ` +
        `second time as its own command line — whatever PowerShell's quotes were: in the argument ${arg.text}, ${what}. ` +
        `The program would get other arguments than written, and what follows would run as something else ` +
        `(work, 2026-12-22: '@load|@schema-gate' in a playwright.cmd line ran 'schema-gate' as a command, the --output after ` +
        `it never reached Playwright, and it wiped its default test-results folder). An argument with a space in it is ` +
        `safe; this one has none. Call the program without cmd.exe: ` +
        (quotedScript
          ? `\`& node ${quotedScript} ${rest}\` — that is what ${target.value} runs.`
          : `node and the program's own .js file, as \`& node '<the .js file>' ${rest}\`, or the .ps1 beside the .cmd.`) +
        (value.includes('"') ? ' Windows PowerShell 5.1 also loses a " inside an argument on the way to any program: there write it as \\".' : '')
      );
    }
  }
  return null;
}
