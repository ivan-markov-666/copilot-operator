/**
 * A line that gives what it starts a temporary folder of its own (2026-12-30, at work).
 *
 * `$env:TEMP = "$PWD\.cop-tmp\run"; npx playwright test` was refused: `$env:TEMP` names a place on the machine, and the
 * check read any mention of it as going there. Giving it a value goes nowhere — it keeps the program's temporary files in
 * the project, which is what the runner wants — and the value's own path is read like every other path on the line.
 *
 * Taken out of the line, for that one check:
 *   - `$env:TEMP` or `$env:TMP` being given a value, and one of them given the other's;
 *   - either of them read after it was given a value, in the same block or one inside it: it is the new folder then;
 *   - the old value kept in a variable that is used for nothing but putting it back.
 * Read anywhere else — before, after it was put back, past the block it was set in — it is the machine's, and stays.
 */
const REF = String.raw`\$(?:env:(?:TEMP|TMP)\b|\{env:(?:TEMP|TMP)\})`;
const END = String.raw`(?=\s*(?:[;\n}]|$))`;
const nameOf = (ref: string): string => (/temp/i.test(ref) ? 'temp' : 'tmp');

export function withoutOwnTemp(line: string): string {
  if (!new RegExp(`${REF}\\s*=(?!=)`, 'i').test(line)) return line;
  // Lengths are kept, so that every index below is one in the line as given.
  let out = line;
  const blank = (from: number, to: number): void => {
    out = out.slice(0, from) + ' '.repeat(to - from) + out.slice(to);
  };

  const kept = new Set<string>();
  for (const m of line.matchAll(new RegExp(String.raw`\$(\w+)\s*=\s*(${REF})${END}`, 'gi'))) {
    const v = m[1]!;
    const all = [...line.matchAll(new RegExp(String.raw`\$(?:${v}\b|\{${v}\})`, 'gi'))].length;
    const saved = [...line.matchAll(new RegExp(String.raw`\$${v}\s*=\s*${REF}${END}`, 'gi'))].length;
    const putBack = [...line.matchAll(new RegExp(String.raw`${REF}\s*=\s*\$${v}\b${END}`, 'gi'))].length;
    if (putBack === 0 || saved !== 1 || all !== saved + putBack) continue;
    kept.add(v.toLowerCase());
    blank(m.index, m.index + m[0].length);
  }

  /** The depth of the block each variable was given its folder in; undefined while it is the machine's. */
  const own: Record<string, number | undefined> = {};
  const refs = [...out.matchAll(new RegExp(REF, 'gi'))];
  let depth = 0;
  let at = 0;
  for (const r of refs) {
    for (; at < r.index; at += 1) {
      if (line[at] === '{' && line[at - 1] !== '$') depth += 1;
      else if (line[at] === '}' && !/\$\{[\w:]*$/.test(line.slice(Math.max(0, at - 40), at))) {
        depth -= 1;
        for (const k of Object.keys(own)) if (own[k] !== undefined && depth < own[k]!) own[k] = undefined;
      }
    }
    // Past the reference itself, whose own braces (`${env:TEMP}`) open no block.
    at = r.index + r[0].length;
    const name = nameOf(r[0]);
    const rest = line.slice(at);
    const given = /^\s*=(?!=)\s*/.exec(rest);
    if (!given) {
      // The value one of them is given from the other: nothing is opened, whatever it holds.
      const asValue = new RegExp(`${REF}\\s*=\\s*$`, 'i').test(line.slice(0, r.index)) && new RegExp(`^${END}`).test(rest);
      if (asValue || own[name] !== undefined) blank(r.index, at);
      continue;
    }
    blank(r.index, at);
    const value = rest.slice(given[0].length);
    const back = /^\$(\w+)/.exec(value);
    const other = new RegExp(`^(${REF})${END}`, 'i').exec(value);
    if (back && kept.has(back[1]!.toLowerCase())) own[name] = undefined;
    else if (other) own[name] = own[nameOf(other[1]!)] === undefined ? undefined : depth;
    else own[name] = depth;
  }
  return out;
}
