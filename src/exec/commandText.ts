/**
 * What in a PowerShell line is code, and what is text it only carries (2026-12-29, at work).
 *
 * Two checks read the whole line as one: `return verified?checkResult():blocked('…')`, TypeScript a step was writing into a
 * file, was refused as a damaged `[math]::Round(`, and a list `['src', 'test-data', '.git']` of folders to keep out of, as
 * reaching into `.git`. CSS (`:not(…)`), a router's `:id(\d+)` and `exclude: ['**\/.git/**']` were refused the same way.
 * PowerShell runs none of it: a quoted string is text, but for the `$(…)` in a double-quoted one.
 */

/** A program given its commands as text, named bare or in quotes: then the text is code, and is read as code. */
const SHELL = String.raw`(?:cmd|pwsh|powershell|bash|sh|zsh|wsl)(?:\.exe)?`;
const RUNS_POWERSHELL_TEXT = new RegExp(
  String.raw`\b(?:Invoke-Expression|iex|Invoke-Command|icm|Start-Job)\b|ScriptBlock\]?::Create|(?:^|[\s;|&({,\\/])${SHELL}(?=$|[\s;|&)},])`,
  'i',
);
const RUNS_OTHER_TEXT =
  /(?:^|[\s;|&({\\/])(?:node|nodejs|deno|bun|tsx|ts-node|python3?|py|perl|ruby|php)(?:\.exe|\.cmd)?\s+(?:[^;|\n]*\s)?(?:-e|--eval|-p|--print|-c|-r|-)(?=$|\s)|\|\s*&?\s*(?:node|deno|bun|tsx|python3?|py|perl|ruby|php)\b/i;
const QUOTED_SHELL = new RegExp(String.raw`(["'])(?:[^"'\r\n]*[\\/])?${SHELL}\1`, 'i');

/** Where a string stood: no word character, no quote, no path character. */
export const TEXT_MARK = '\u0001';

type Piece = { kind: 'code' | 'string' | 'here'; text: string; /** Without its quotes. */ inner: string; double: boolean };

/** The line cut into code and quoted text, comments gone. A quote never closed is code from there on. */
function pieces(line: string): Piece[] {
  const out: Piece[] = [];
  let code = '';
  let i = 0;
  const push = (p: Piece): void => {
    if (code) out.push({ kind: 'code', text: code, inner: code, double: false });
    code = '';
    out.push(p);
  };
  while (i < line.length) {
    const c = line[i]!;
    const here = c === '@' ? /^@(['"])[ \t]*\r?\n/.exec(line.slice(i, i + 200)) : null;
    if (here) {
      const q = here[1]!;
      const close = new RegExp(`\\r?\\n[ \\t]*${q}@`, 'g');
      // From the header's own line end, which closes an empty here-string.
      close.lastIndex = i + here[0].length - (here[0].endsWith('\r\n') ? 2 : 1);
      const m = close.exec(line);
      if (m) {
        const end = m.index + m[0].length;
        push({ kind: 'here', text: line.slice(i, end), inner: line.slice(i + here[0].length, Math.max(i + here[0].length, m.index)), double: q === '"' });
        i = end;
        continue;
      }
    }
    if (c === '`') {
      code += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '<' && line[i + 1] === '#') {
      const end = line.indexOf('#>', i + 2);
      if (end >= 0) {
        code += ' ';
        i = end + 2;
        continue;
      }
    }
    if (c === '#' && (i === 0 || /[\s;(){}|&,]/.test(line[i - 1]!))) {
      const end = line.indexOf('\n', i);
      i = end < 0 ? line.length : end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        if (c === '"' && line[j] === '`') j += 2;
        else if (line[j] !== c) j += 1;
        else if (line[j + 1] === c) j += 2;
        else {
          closed = true;
          break;
        }
      }
      if (!closed) {
        code += line.slice(i);
        break;
      }
      push({ kind: 'string', text: line.slice(i, j + 1), inner: line.slice(i + 1, j), double: c === '"' });
      i = j + 1;
      continue;
    }
    code += c;
    i += 1;
  }
  if (code) out.push({ kind: 'code', text: code, inner: code, double: false });
  return out;
}

/** The `$(…)` parts of a double-quoted text, which PowerShell runs; each up to its own closing parenthesis. */
function subexpressions(inner: string): string {
  let out = '';
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '`') i += 1;
    else if (inner[i] === '$' && inner[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < inner.length; j += 1) {
        if (inner[j] === '(') depth += 1;
        else if (inner[j] === ')' && (depth -= 1) === 0) break;
      }
      out += ` ${inner.slice(i, j + 1)} `;
      i = j;
    }
  }
  return out;
}

/** The line with its text put as marks; `keep` says which quoted strings stay as written. */
function read(line: string, keep: (inner: string) => boolean): string {
  return pieces(line)
    .map((p) => {
      if (p.kind === 'code') return p.text;
      if (p.kind === 'string' && keep(p.inner)) return p.text;
      return p.double ? TEXT_MARK + subexpressions(p.inner) + TEXT_MARK : TEXT_MARK;
    })
    .join('');
}

/** Whether the line hands text to PowerShell or another shell to run. */
function runsShellText(line: string): boolean {
  return RUNS_POWERSHELL_TEXT.test(read(line, () => false)) || QUOTED_SHELL.test(line);
}

/**
 * The line's own PowerShell, without the text it carries. The whole line where that text is PowerShell too: given to a
 * shell to run, or written into a PowerShell script.
 */
export function powershellCode(line: string): string {
  if (runsShellText(line) || /\.psm?1\b/i.test(line)) return line;
  return read(line, () => false);
}

/** A path in or at `.git` and nothing else: `.git`, `$root\.git\config`, `C:\My repo\.git\hooks\*`. A glob `**` is a pattern. */
const GIT_PATH = /^(?!.*\*\*)(?:[^'"`,;<>|[\]\r\n]*[\\/=])?\.git(?:[\\/][^\s'"`,;<>|[\]]*)?$/i;

/**
 * The line with only those of its quoted strings that are a path in `.git`: a list in TypeScript, a sentence or a pattern
 * that names the folder is text. The whole line where its text is run as code, by any program.
 */
export function withGitPathsOnly(line: string): string {
  if (runsShellText(line) || RUNS_OTHER_TEXT.test(read(line, () => false))) return line;
  return read(line, (inner) => GIT_PATH.test(inner.trim()));
}

/**
 * The functions a line defines itself and then calls (`function Edit($p) { … }; Edit 'a.ts'`): no program is started by
 * those names, since PowerShell takes a function before a program. Only one defined outside every block, before its name
 * is used anywhere, on a line that does not touch the `function:` drive.
 */
export function ownFunctions(line: string): Set<string> {
  const code = read(line, () => false);
  const own = new Set<string>();
  if (/\bfunction:/i.test(code)) return own;
  let depth = 0;
  let at = 0;
  for (const m of code.matchAll(/(?:^|[;\n}])[ \t]*function[ \t]+([A-Za-z_][\w-]*)\s*(?=[({])/gi)) {
    for (; at < m.index + 1; at += 1) depth += code[at] === '{' || code[at] === '(' ? 1 : code[at] === '}' || code[at] === ')' ? -1 : 0;
    const name = m[1]!.toLowerCase();
    const nameAt = m.index + m[0].toLowerCase().lastIndexOf(name);
    const first = new RegExp(`(?<![\\w-])${name}(?![\\w-])`, 'i').exec(code);
    if (depth === 0 && first?.index === nameAt) own.add(name);
  }
  return own;
}
