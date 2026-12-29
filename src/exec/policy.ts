/**
 * The gate every step passes before it runs.
 *
 * The bot executes commands written by a language model on a real Windows machine, so this
 * file is the difference between a useful tool and an accident. Two layers:
 *
 *   deny list   patterns that are refused outright, in both modes
 *   confirm     in confirm mode a human sees each step and decides
 *
 * The deny list is not a security boundary. A determined model could phrase a destructive
 * command in a way no regex catches. It is a guard against the ordinary case: a plausible
 * suggestion that would wipe a folder. Real isolation is a separate account or a sandbox,
 * which the README recommends.
 */
import { withGitPathsOnly } from './commandText.js';
import type { Step } from '../protocol/replySchema.js';
import { effectiveShell, type Shell } from './shells.js';
import { dangerousRefusal } from './dangerous.js';
import { findShellExecuteTrap } from './shellExecuteTrap.js';
import { batchArgumentRefusal } from './batchArguments.js';
import { inlineCodeRefusal, programRefusal, startProcessTargets } from './programs.js';
import { unattendedIsolationRefusal, type IsolationClaim } from './isolation.js';
import { confinementRefusal, type Confinement, withoutFileContents } from './confinement.js';
import { botSelfRefusal, networkFetchReason, networkFetchRefusal } from './network.js';
import { ownScriptRefusal, scratchScriptRefusal, scriptFileRefusal, type ScriptRun } from './scriptFiles.js';
import type { ScriptRules, WrittenScriptsChoice } from './scriptKinds.js';
import { DENY_DEFAULTS, type DenyKind } from '../config/schema.js';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readOnlyRefusal, readOnlyUnaskedRefusal, readOnlyUnclearRefusal, readOnlyVerdict } from './readOnly.js';
import { platformReason } from './platforms.js';
import { scanCommandHeads } from './commandHeads.js';

/*
 * `by: 'operator'` marks a decision a person made on the approval screen or at the terminal; without
 * it a skip or an abort is the runner's own refusal. The step's record says which, so the chat is
 * never told a person stopped a step that a rule declined, or the other way round.
 */
export type PolicyDecision =
  // `by: 'operator'` on a run: the person pressed this step's own card, having read it (third hunt, 2026-11-20).
  | { action: 'run'; by?: 'operator' }
  | { action: 'skip'; reason: string; by?: 'operator' }
  | { action: 'abort'; reason: string; by?: 'operator' };

export type PolicyConfig = {
  mode: 'confirm' | 'unattended';
  denyPatterns: string[];
  /** The programs a command may start. Empty disables the allowlist. See `programs.ts`. */
  allowedPrograms: string[];
  /** What the operator says contains this runner. See `isolation.ts`. Defaults to none. */
  isolation?: IsolationClaim;
  /** An administrator's `policy.lock.json` forbids unattended runs on this machine. */
  lockedToConfirm?: boolean;
  /**
   * What an unattended run does with a step that fetches from the network: put it to the operator,
   * refuse it back to the chat, or run it. Absent means `ask`. A step-by-step run asks about every
   * step whatever this says. See `execution.networkFetch` in `schema.ts`.
   */
  networkFetch?: NetworkFetchChoice;
  /**
   * A command that reaches a platform with the operator's access (`platforms.ts`): put to the operator in every mode,
   * or `allow`ed, when Settings say to agree with what the bot proposes (`execution.questions: agree`).
   */
  platformAccess?: 'ask' | 'allow';
  /**
   * Programs on the allowlist set to read only (2026-10-26): their commands that only read run without a card, the ones
   * that change something are refused, the ones that cannot be read are asked about in every mode. See `readOnly.ts`.
   */
  readOnlyPrograms?: string[];
  /**
   * Programs that reach a platform, set by the operator to run without asking (2026-10-28): not held for the platform.
   */
  runWithoutAsking?: string[];
  /**
   * The operator's boxes for scripts (2026-10-27): for each kind, whether the project's own may run and whether the
   * bot's may. Absent, the defaults: the project's run, the bot's are handed over. See `scriptKinds.ts`.
   */
  scripts?: ScriptRules;
  /**
   * What an unattended run does with a script the bot wrote that its box lets run: put it on a card with its text first
   * (`ask`, the default), or run it as any other step (`run`). A run that asks before every step asks about these too.
   */
  writtenScripts?: WrittenScriptsChoice;
  /** The lists passed over in this run, by the operator's setting (2026-11-25): an empty allowlist is their choice. See `config/runRules.ts`. */
  rulesIgnored?: boolean;
};

/** No list of programs, and by the operator's choice: what stands in for the list where nobody watches is not asked for. */
const listPassedOver = (cfg: { rulesIgnored?: boolean; allowedPrograms: string[] }): boolean => !!cfg.rulesIgnored && cfg.allowedPrograms.length === 0;

export type NetworkFetchChoice = 'ask' | 'refuse' | 'run';

export function describeStep(step: Step): string {
  // The shell it will really be read by, not the one this file used to assume: a line in the
  // log that names an interpreter the machine has not got explains the wrong failure.
  return `[${effectiveShell(step.shell)}] ${step.cmd}`;
}

/** Returns the first deny pattern that matches, or null. */
export function matchDenyPattern(text: string, patterns: string[]): string | null {
  for (const p of patterns) {
    try {
      if (new RegExp(p, 'i').test(text)) return p;
    } catch {
      // An invalid pattern in the config must not silently disable the whole deny list.
      if (text.toLowerCase().includes(p.toLowerCase())) return p;
    }
  }
  return null;
}


/** git's own options before its subcommand that take the next word as their value: `-C dir`, `-c k=v`, `--git-dir x`. */
const GIT_OPTION_VALUE = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)$/;
/** Subcommands that write or read by their arguments: one of those known only when it runs may be the writing one. */
const GIT_BY_ARGUMENTS = new Set(['remote', 'branch', 'tag', 'config', 'reflog', 'notes', 'stash', 'worktree', 'submodule', 'symbolic-ref', 'bisect', 'sparse-checkout']);

const programName = (head: string): string => head.replace(/^["']|["']$/g, '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();

/**
 * Every git invocation on a line, as git reads it (third hunt, 2026-11-20): `git <subcommand> …`, whatever the head's
 * spelling (`git.exe`, a path, `& 'C:\…\git.exe'`), with the quotes resolved and git's own options before the subcommand
 * left out, whichever they are. `null` for one whose subcommand — or, for a subcommand that writes by its arguments, an
 * argument — is known only when it runs (a variable, a splat), and for git started by Start-Process, whose words sit in
 * `-ArgumentList`. The deny list's patterns read the line as written, and `git.exe push`, `git "push"`,
 * `git --no-optional-locks push`, `git -P push` and `$a=@('push'); git @a` each ran past them.
 */
export function gitAsRead(command: string, shell: Shell): Array<string | null> {
  const out: Array<string | null> = [];
  for (const call of scanCommandHeads(command, shell === 'cmd' ? 'cmd' : 'pwsh').calls) {
    if (programName(call.head) !== 'git') continue;
    const args = call.args;
    let i = 0;
    while (i < args.length && !args[i]!.dynamic && args[i]!.literal.startsWith('-')) i += GIT_OPTION_VALUE.test(args[i]!.literal) ? 2 : 1;
    const sub = args[i];
    if (!sub) continue;
    if (sub.dynamic || (GIT_BY_ARGUMENTS.has(sub.literal.toLowerCase()) && args.slice(i + 1).some((a) => a.dynamic))) {
      out.push(null);
      continue;
    }
    out.push(['git', ...args.slice(i).map((a) => a.literal)].join(' '));
  }
  for (const target of startProcessTargets(command)) if (programName(target) === 'git') out.push(null);
  return out;
}

/**
 * What in a text the deny list refuses: the text it matched as written (`text` with its place in it — in the line with
 * its quotes out, whose line breaks are the same), a git invocation as git reads it, or a git whose command is known
 * only when it runs.
 */
export type DenyHit = { pattern: string; as: 'written'; text: string; line: number } | { pattern: string; as: 'read'; text: string } | { pattern: string; as: 'unknown' };

/** What the deny list refuses in a text, first first, or null. */
export function denyHit(command: string, shell: Shell, denyPatterns: string[]): DenyHit | null {
  const plain = command.replace(/\bgit\.exe\b/gi, 'git').replace(/["'`‘’“”]/g, '');
  for (const text of [command, plain]) {
    const pattern = matchDenyPattern(text, denyPatterns);
    if (pattern === null) continue;
    const at = placeOf(text, pattern);
    return { pattern, as: 'written', text: at.text, line: text.slice(0, at.index).split('\n').length };
  }
  for (const read of gitAsRead(command, shell)) {
    const pattern = matchDenyPattern(read ?? 'git push', denyPatterns);
    if (pattern !== null) return read === null ? { pattern, as: 'unknown' } : { pattern, as: 'read', text: read };
  }
  return null;
}

/** Where a pattern that matches a text does, and what it matched. */
function placeOf(text: string, pattern: string): { index: number; text: string } {
  try {
    const m = new RegExp(pattern, 'i').exec(text);
    return { index: m?.index ?? 0, text: m?.[0] ?? '' };
  } catch {
    const index = Math.max(0, text.toLowerCase().indexOf(pattern.toLowerCase()));
    return { index, text: text.slice(index, index + pattern.length) };
  }
}

/** What the deny list refuses in a text, in words: what it does, the line of the text (left out where it is not known), and the line itself. */
export type DenyWords = { kind: DenyKind | 'own' | 'gitUnknown'; line?: number; text?: string; matched: string };

/** The most of one refused line that is quoted. */
const MAX_QUOTED = 200;

/** What words the deny list refuses do: the first default pattern that says so of them, else it is the list itself. */
function kindOf(...said: string[]): DenyKind | 'own' {
  for (const text of said) {
    const hit = DENY_DEFAULTS.find((d) => new RegExp(d.pattern, 'i').test(text));
    if (hit) return hit.kind;
  }
  return 'own';
}

/**
 * What the deny list refuses in a text, in words, or null (operator, 2026-11-25: the card for commands to run oneself,
 * and then every refused step, showed the pattern — a regular expression nobody reads). What matched over several lines
 * is quoted as it matched: its first line alone does not say why.
 */
export function denyWords(text: string, shell: Shell, denyPatterns: string[]): DenyWords | null {
  const hit = denyHit(text, shell, denyPatterns);
  if (!hit) return null;
  const lines = text.split(/\r?\n/);
  let at = hit.as === 'written' ? hit.line : 0;
  if (hit.as !== 'written') {
    const read = hit.as === 'read' ? hit.text : null;
    at = lines.findIndex((l) => gitAsRead(l, shell).includes(read)) + 1;
  }
  const matched = hit.as === 'unknown' ? '' : hit.text.replace(/\s+/g, ' ').trim();
  const line = (lines[at - 1] ?? '').trim();
  const several = hit.as === 'written' && hit.text.trim().includes('\n');
  const quoted = (several ? matched : line || matched).slice(0, MAX_QUOTED);
  return {
    kind: hit.as === 'unknown' ? 'gitUnknown' : kindOf(hit.text, line),
    ...(at > 0 ? { line: at } : {}),
    ...(quoted ? { text: quoted } : {}),
    matched: matched.slice(0, MAX_QUOTED),
  };
}

/** The same, as the chat and the records are told it. */
const DENY_SAID: Record<Exclude<DenyWords['kind'], 'own'>, string> = {
  delete: 'it deletes a folder with everything in it',
  format: 'it formats a drive',
  registry: 'it changes the Windows registry',
  shutdown: 'it shuts down or restarts the computer',
  executionPolicy: 'it lets PowerShell run any script without restriction',
  disk: 'it changes disks, the boot settings or the shadow copies',
  feature: 'it turns off a Windows feature',
  account: 'it creates a Windows account or adds one to a group',
  git: 'it changes something in Git that a step may not change',
  gitUnknown:
    'it runs git with its command — or the words that decide whether it changes something — known only when it runs (a variable, a splat, ' +
    'Start-Process), and git commands that change something are refused. Write the git command out in full',
};

/**
 * Why the operator's deny list refuses a line, or null: the line as written, the line with `git.exe` read as `git` and
 * its quotes taken out (`cmd /c "git.exe push"`), and every git invocation as git reads it (`gitAsRead`). A git whose
 * subcommand is known only when it runs is refused wherever the list refuses `git push`, the plainest git write.
 */
export function denyPatternRefusal(command: string, shell: Shell, denyPatterns: string[]): string | null {
  const w = denyWords(command, shell, denyPatterns);
  if (!w) return null;
  const list = "on the operator's list of refused commands";
  // One of the operator's own: what in the line it is about, which is all there is to say of it.
  const said = w.kind === 'own' ? `${list}${w.matched ? ` because of "${w.matched}"` : ''}` : `${list}: ${DENY_SAID[w.kind]}`;
  return w.text ? `${said} — ${w.text}` : said;
}

/** `git config`'s switches that read, and the ones that take the next word as their value. */
const GIT_CONFIG_READS = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|--list|-l|get|list)$/;
const GIT_CONFIG_VALUE = /^(?:--type|-t|--file|-f|--blob|--default|--comment|--value)$/;
const GIT_CONFIG_WRITES = /^(?:set|unset|edit|rename-section|remove-section|-e|--edit|--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section)$/;

/** Whether a line runs `git config` in any form that is not plainly a read: one key looked up, or a listing. */
function gitConfigWrites(command: string): boolean {
  for (const call of scanCommandHeads(command, 'pwsh').calls) {
    if (call.head.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase() !== 'git') continue;
    const args = call.args;
    let i = 0;
    // git's own options before the subcommand: `-C dir`, `-c k=v`, `--git-dir x`, `--no-pager`.
    while (i < args.length && args[i]!.literal.startsWith('-')) i += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(args[i]!.literal) ? 2 : 1;
    if (args[i]?.literal.toLowerCase() !== 'config') continue;
    const rest = args.slice(i + 1);
    if (rest.some((a) => a.dynamic)) return true;
    let reads = false;
    const words: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k]!.literal;
      const flag = w.includes('=') && w.startsWith('-') ? w.slice(0, w.indexOf('=')) : w;
      if (GIT_CONFIG_WRITES.test(flag)) return true;
      if (GIT_CONFIG_READS.test(flag)) {
        reads = true;
        continue;
      }
      if (flag.startsWith('-')) {
        if (!w.includes('=') && GIT_CONFIG_VALUE.test(flag)) k++;
        continue;
      }
      words.push(w);
    }
    // `git config user.name` looks one key up; with a value after it, it sets one.
    if (!reads && words.length !== 1) return true;
    if (reads && words.length > 2) return true;
  }
  return false;
}

/** Code — JavaScript, TypeScript, Python — that writes, moves or deletes something in `.git`, wherever it stands in the line. */
const CODE_WRITES_GIT =
  /\b(?:(?:writeFile|appendFile|createWriteStream|rm|rmdir|unlink|rename|copyFile|cp|mkdir|chmod|symlink|link|outputFile|write_text|rmtree|remove|copytree|move)(?:Sync)?|open(?:Sync)?(?=\s*\([^\n]*,\s*['"`][wa]))\s*\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*?(?:\b(?:join|resolve|Path)\([^()\n]*?)?['"`\\/]\.git(?=['"`\\/])/i;

/** Quoted text, or several with commas between, bare or in one pair of parentheses. */
const TEXT_LIST = String.raw`(?:'(?:[^']|'')*'|"[^"$]*")(?:\s*,\s*(?:'(?:[^']|'')*'|"[^"$]*"))*`;
const TEXT_OPERAND = String.raw`(?:@?\(\s*${TEXT_LIST}\s*\)|${TEXT_LIST})`;
/** What leaves things out: `-ne`, `-notlike`, `-notin`, `-Exclude`, and `-not (… -match …)`. */
const LEFT_OUT = [
  new RegExp(String.raw`(-[ci]?(?:ne|not(?:like|match|in|contains))\s+|-Exclude\s+)${TEXT_OPERAND}`, 'gi'),
  new RegExp(String.raw`((?:-not|!)\s*\(\s*[^()'"]*-[ci]?(?:eq|like|match|in|contains)\s+)${TEXT_OPERAND}`, 'gi'),
  new RegExp(String.raw`((?:-not\s*|!)\$[\w.]+\.(?:Contains|StartsWith|EndsWith)\(\s*)${TEXT_OPERAND}`, 'gi'),
];

/**
 * The line as far as `.git` goes: without the contents of the files it writes, without what it leaves out by name, and
 * with no text but paths in that folder. A list kept in a variable and used only to leave out is left out with it.
 */
function gitPathsIn(command: string): string {
  let line = withoutFileContents(command);
  for (const m of [...line.matchAll(new RegExp(String.raw`\$(\w+)\s*=\s*${TEXT_OPERAND}`, 'g'))]) {
    const uses = [...line.matchAll(new RegExp(String.raw`\$${m[1]}\b`, 'gi'))].length - 1;
    const out = [...line.matchAll(new RegExp(String.raw`(?:-[ci]?notin\s+|-Exclude\s+)\$${m[1]}\b|\$${m[1]}\s+-[ci]?notcontains\b`, 'gi'))].length;
    if (uses > 0 && uses === out) line = line.replace(m[0], () => `$${m[1]} = ''`);
  }
  for (const re of LEFT_OUT) line = line.replace(re, (_m, lead: string) => `${lead}''`);
  return withGitPathsOnly(line);
}

/**
 * A step that reaches into the repository's own machinery: a path inside `.git`, or a git setting
 * written to stay. Built in, like `dangerous.ts`, because the operator's deny list is editable and
 * this is not a matter of taste.
 *
 * Found on 2026-09-27: the runner's own git — the branch before a task, `add` and `commit` after
 * it, `status` for the commit-clean check — runs whatever hooks, filters and fsmonitor the
 * repository's config names. A step could write `.git\hooks\post-checkout`, or `git config
 * core.fsmonitor <program>`, and the *runner* would then execute it: no approval, no allowlist, no
 * step log. The runner now starts git with those switched off (`src/vcs/git.ts`); this stops the
 * step from setting them up in the first place. Reading history through git is unaffected — the
 * contract already tells the chat to use git commands, never the folder.
 */
export function repositoryInternalsRefusal(command: string, shell: Shell | 'sh' = 'pwsh'): string | null {
  /*
   * A path inside `.git`, and since the audit of 2026-10-27 the folder itself in a line that goes into it or writes:
   * `Set-Location .git; Add-Content config …` and `Add-Content (Join-Path .git config) …` reached the config with no
   * `.git\` in the line. A line that only names it (`Where-Object Name -ne '.git'`) is left alone.
   *
   * And so is text that names it (2026-12-29, at work): a file's contents, a list in the code being written, a filter that
   * leaves it out — see `gitPathsIn`. cmd and bash quote differently, and are read whole. Code being written that itself
   * writes there (`writeFileSync('.git/hooks/…')`) is still refused: the program that runs it is not read later.
   */
  const line = shell === 'cmd' || shell === 'sh' ? command : gitPathsIn(command);
  const intoGitDir =
    CODE_WRITES_GIT.test(command) ||
    /(^|[\s'"=(\\/,;])\.git[\\/]/i.test(line) ||
    (/(^|[\s'"=(\\/,;])\.git(?=$|[\s'"),;|])/i.test(line) &&
      /\b(Set-Location|sl|cd|chdir|pushd|Push-Location|Join-Path|Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item|Rename-Item|Tee-Object|sc|ac|ni|cp|copy|mv|move|rm|del|ren)\b|>/i.test(line));
  /*
   * A git setting written: every `git config` that is not plainly a read (audit, 2026-10-27). The form that wanted a
   * bare key and a value let `git config "filter.x.clean" "node fmt.js"`, `--type=bool`, `-z`, `git.exe config` and
   * the scopes past, and the runner's own git then ran the filter. `--config-env` sets a key for one command, as -c does.
   */
  const setting = gitConfigWrites(command) || /\bgit(?:\.exe)?\b[^|;\n]*\s--config-env\b/i.test(command);
  // `git -c key=value <command>` sets the key for that one command — and some keys name a program
  // git then starts (hooks, fsmonitor, the pager, the editor, credential helpers, filters, diff and
  // merge drivers, aliases), which the allowlist never sees. Those keys are refused inline as well.
  const inline =
    /\bgit\b[^|;\n]*?\s-c\s*["']?(?:core\.(?:hooksPath|fsmonitor|sshCommand|gitProxy|editor|pager|askPass|alternateRefsCommand|attributesFile)|credential\.|gpg\.|diff\.[^\s=]*\.(?:command|textconv)|difftool\.|mergetool\.|merge\.[^\s=]*\.driver|filter\.|alias\.|sequence\.editor|uploadpack\.|receive\.|http\.proxy|url\.)/i.test(
      command,
    );
  if (!intoGitDir && !setting && !inline) return null;
  return (
    "refused: this reaches into the repository's own machinery (the .git folder, or a git setting written to stay). " +
    'The runner owns the repository and runs git itself; hooks and settings placed there would run as the runner. ' +
    'Read history with git commands (git log, git show, git diff) and leave .git alone. ' +
    "To leave the folder out of something, say so where it is left out: -Exclude '.git', or Where-Object { $_.Name -ne '.git' }."
  );
}

/**
 * Why a command line must not run, or null. The one gate for a step's command and for a
 * check's command alike: the deny list, then the forms that are not dangerous but cannot work
 * (see `shellExecuteTrap.ts`) — refused for the same reason a check that would hang is refused,
 * because the alternative is an iteration spent on a symptom.
 */
export function commandRefusal(
  command: string,
  shell: Shell,
  denyPatterns: string[],
  allowedPrograms: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  /**
   * The project folders and where this command runs. Absent only where there is no project to
   * speak of — a check run by hand, a test of some other rule. Every path that runs a command for a
   * task passes it: the implementer's steps and checks, and the reviewer's steps and derived checks.
   */
  confinement?: Confinement,
  /** Programs set to read only: a command of theirs that changes something is refused. See `readOnly.ts`. */
  readOnlyPrograms: string[] = [],
): string | null {
  // The built-in refusals first, because the operator's list can add to them and must not be
  // able to stand in for them: a config written before they existed, or edited since, still gets
  // them. See `dangerous.ts` for what is on the list and why each one is.
  const technique = dangerousRefusal(command);
  if (technique) return technique;
  // Before the operator's list: no configuration makes it right for a step to drive the bot.
  const self = botSelfRefusal(command);
  if (self) return self;
  const internals = repositoryInternalsRefusal(command, shell);
  if (internals) return internals;
  const hit = denyPatternRefusal(command, shell, denyPatterns);
  if (hit) return hit;
  // Where it reaches, before which program it is: a binary named by a path outside the project is
  // better refused for being outside than for not being on a list, and a cmdlet — which the
  // allowlist never sees — is only caught here. See `confinement.ts`.
  if (confinement) {
    const reach = confinementRefusal(command, confinement);
    if (reach) return reach;
  }
  // The allowlist after the known-bad floor and the operator's deny list, so their precise
  // messages win, and this catches the long tail neither of them was ever going to enumerate: a
  // program that is simply not part of this project's toolchain. See `programs.ts`.
  const offlist = programRefusal(command, allowedPrograms, shell);
  if (offlist) return offlist;
  // A program on the list but set to read only, asked to change something (2026-10-26).
  const writes = readOnlyRefusal(command, shell, readOnlyPrograms);
  if (writes) return writes;
  const trap = findShellExecuteTrap(command, shell, env);
  if (trap) return trap;
  // A batch file's arguments read again by cmd.exe (work, 2026-12-22): see `batchArguments.ts`.
  const batch = batchArgumentRefusal(command, shell, confinement?.cwd, env);
  if (batch) return batch;
  /*
   * The scripts this line runs, read from disk and put through the same gate as the line. Only
   * where the command's folder is known: that is every path that runs a command for a task.
   */
  if (confinement) {
    return scriptFileRefusal(command, confinement.cwd, (text) =>
      dangerousRefusal(text) ??
      botSelfRefusal(text) ??
      repositoryInternalsRefusal(text) ??
      denyPatternRefusal(text, 'pwsh', denyPatterns) ??
      confinementRefusal(text, confinement) ??
      programRefusal(text, allowedPrograms) ??
      // Inside a script nothing is put to the operator command by command: one that cannot be read as reading is refused.
      readOnlyUnaskedRefusal(text, undefined, readOnlyPrograms) ??
      batchArgumentRefusal(text, 'pwsh', confinement.cwd, env),
    );
  }
  return null;
}

/**
 * The gate for a check's command — the task's own checks and the reviewer's — which runs with
 * nobody asked. A download in one is therefore refused rather than held, and the scripts it runs
 * are read like a step's. One function, so the two callers cannot drift apart again (they had: the
 * reviewer's checks refused downloads, the plan's did not).
 */
export function checkCommandRefusal(
  command: string,
  shell: Shell,
  cfg: Pick<PolicyConfig, 'denyPatterns' | 'allowedPrograms' | 'readOnlyPrograms'> & { questions?: 'ask' | 'agree' },
  confinement: Confinement,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const refusal = commandRefusal(command, shell, cfg.denyPatterns, cfg.allowedPrograms, env, confinement, cfg.readOnlyPrograms ?? []);
  if (refusal) return refusal;
  const access = checkAccessRefusal(command, shell, cfg);
  if (access) return access;
  const network = networkFetchReason(command, confinement.cwd) ?? scriptNetworkReason(command, confinement.cwd);
  return network ? networkFetchRefusal(network) : null;
}

/**
 * The gate for a check the reviewer wrote (audit, 2026-10-27): a check's gate, and the rules for the chat's own steps
 * in a run nobody watches, since such a check is kept and run at every later gate with no one asked — no allowed
 * interpreter evaluating a string, no shell inside a shell, and only the scripts the operator's boxes let run. Refused,
 * the finding stands without its check, as for any check the runner will not run.
 */
export function modelCheckRefusal(
  command: string,
  shell: Shell,
  cfg: Pick<PolicyConfig, 'denyPatterns' | 'allowedPrograms' | 'readOnlyPrograms' | 'scripts' | 'rulesIgnored'> & { questions?: 'ask' | 'agree' },
  confinement: Confinement,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return (
    checkCommandRefusal(command, shell, cfg, confinement, env) ??
    (listPassedOver(cfg) ? null : inlineCodeRefusal(command)) ??
    ownScriptRefusal(command, confinement.cwd, confinement.workStartedAt, shell, { rules: cfg.scripts, reviewer: true, screen: writtenScriptScreen(cfg, confinement, env) })
  );
}

/**
 * A check reaching a platform with the operator's access, which a step puts to the operator every time (2026-10-26):
 * a check has nobody to put it to, so it is refused unless Settings agree with what the bot proposes. A program set to
 * read only passes with a command that only reads; one that cannot be read as reading is refused.
 */
export function checkAccessRefusal(command: string, shell: Shell, cfg: Pick<PolicyConfig, 'readOnlyPrograms' | 'runWithoutAsking'> & { questions?: 'ask' | 'agree' }): string | null {
  const reading = readOnlyVerdict(command, shell, cfg.readOnlyPrograms);
  if (reading?.kind === 'unclear') return readOnlyUnclearRefusal(reading.program, reading.why);
  const platform = cfg.questions === 'agree' ? null : platformReason(command, shell, notHeldFor(cfg, reading?.kind === 'reads' ? reading.programs : []));
  if (!platform) return null;
  return `refused: this check reaches ${platform} with the operator's access, which only the operator may allow, and a check runs with nobody asked. Check it another way, or do it in a step, where it is put to the operator.`;
}

/**
 * The gate a script the bot wrote is read through when the operator's box lets it run (2026-10-27): its text, as a
 * line of its own. A `.ps1` is read by `scriptFileRefusal` in every case; a `.cmd` or `.bat` and a script of package.json
 * (which npm hands to cmd) by the whole gate for cmd; a bash script by the rules that read text — refused techniques,
 * the bot's own things, the repository's machinery, the deny list, the project's folders — since what it starts are
 * bash's tools, not Windows programs. A script of package.json may start what the project installed
 * (`node_modules/.bin`). A file of code (`.ts`, `.js`, `.py`) is code, and is not read.
 */
export function writtenScriptScreen(cfg: Pick<PolicyConfig, 'denyPatterns' | 'allowedPrograms' | 'readOnlyPrograms'>, confinement: Confinement, env: NodeJS.ProcessEnv = process.env): (run: ScriptRun, text: string) => string | null {
  return (run, text) => {
    if (run.kind === 'cmd') return commandRefusal(text, 'cmd', cfg.denyPatterns, cfg.allowedPrograms, env, confinement, cfg.readOnlyPrograms ?? []);
    if (run.kind === 'npm') {
      const bin = join(dirname(run.file), 'node_modules', '.bin');
      const installed = existsSync(bin) ? readdirSync(bin).map((n) => n.replace(/\.(?:cmd|ps1|exe)$/i, '')) : [];
      const allowed = cfg.allowedPrograms.length ? [...cfg.allowedPrograms, ...installed] : [];
      return commandRefusal(text, 'cmd', cfg.denyPatterns, allowed, env, confinement, cfg.readOnlyPrograms ?? []);
    }
    if (run.kind === 'sh') {
      const deny = denyPatternRefusal(text, 'pwsh', cfg.denyPatterns);
      return dangerousRefusal(text) ?? botSelfRefusal(text) ?? repositoryInternalsRefusal(text, 'sh') ?? (deny ? `refused: ${deny}` : null) ?? confinementRefusal(text, confinement);
    }
    return null;
  };
}

/**
 * The programs whose platform a command is not held for: those set to run without asking (2026-10-28), and those set to
 * read only whose every command on the line only reads.
 */
export function notHeldFor(cfg: Pick<PolicyConfig, 'runWithoutAsking'>, reading: readonly string[]): Set<string> | undefined {
  const all = [...(cfg.runWithoutAsking ?? []), ...reading].map((p) => p.trim().toLowerCase().replace(/\.(?:exe|cmd)$/, '')).filter(Boolean);
  return all.length ? new Set(all) : undefined;
}

/** A fetch inside a script the line runs — held or refused exactly as one on the line would be. */
export function scriptNetworkReason(command: string, cwd: string): string | null {
  let found: string | null = null;
  scriptFileRefusal(command, cwd, (text) => {
    found = networkFetchReason(text, cwd);
    return null;
  });
  return found;
}



/**
 * Why an unattended run may not begin at all, or null.
 *
 * Both conditions are about the same thing: an unattended run has given up the person who made
 * every other rule survivable, so the two things that stand in for them have to be there. Nowhere
 * to run and nobody watching is refused outright; an empty allowlist and nobody watching means
 * nothing at all limits a step.
 *
 * Asked in two places on purpose. At the entrance — `start`, `startBatch`, the CLI, and the button
 * that turns a running session unattended — so the operator is told once, before anything begins,
 * what to set and where. And again in `staticCheck`, because the entrance is a courtesy and the
 * step gate is the rule: a path that reached execution another way still finds it there.
 *
 * It is deliberately *not* a warning. The first version of this refused each step as it arrived,
 * which technically held the line and in practice turned the ordinary "Run sessions" button into a
 * run where every step came back refused — a gate that breaks the working bot is a gate that gets
 * switched off, and the fix was to make the condition reachable rather than to soften it.
 */
/**
 * What keeps a run from going on unasked, by kind (2026-11-19): the same rule as `unattendedPrecondition`, for a card to
 * say in the operator's language, with where it is changed, instead of offering "Run this and the rest" to refuse it.
 */
export type UnattendedBlock = 'lock' | 'isolation' | 'allowlist';
export function unattendedBlock(cfg: Pick<PolicyConfig, 'allowedPrograms' | 'isolation' | 'lockedToConfirm' | 'rulesIgnored'>): UnattendedBlock | null {
  if (cfg.lockedToConfirm) return 'lock';
  if (unattendedIsolationRefusal('unattended', cfg.isolation ?? 'none')) return 'isolation';
  if (!cfg.rulesIgnored && (!cfg.allowedPrograms || cfg.allowedPrograms.length === 0)) return 'allowlist';
  return null;
}

export function unattendedPrecondition(cfg: Pick<PolicyConfig, 'mode' | 'allowedPrograms' | 'isolation' | 'lockedToConfirm' | 'rulesIgnored'>): string | null {
  if (cfg.mode !== 'unattended') return null;
  if (cfg.lockedToConfirm) {
    return 'refused: this machine\'s policy.lock.json forbids unattended runs. Run this task step by step.';
  }
  const unisolated = unattendedIsolationRefusal(cfg.mode, cfg.isolation ?? 'none');
  if (unisolated) return unisolated;
  if (!cfg.rulesIgnored && (!cfg.allowedPrograms || cfg.allowedPrograms.length === 0)) {
    return (
      'refused: an unattended run requires execution.allowedPrograms to name the programs this project ' +
      'may start. With the allowlist empty and nobody watching, nothing limits what a step can run. ' +
      'Fill in the allowlist, or run this task step by step.'
    );
  }
  return null;
}

/**
 * Applies the automatic rules. Returns null when the step is acceptable so far, or a
 * decision when it is refused without asking anyone.
 */
export function staticCheck(
  step: Step,
  cfg: PolicyConfig,
  env: NodeJS.ProcessEnv = process.env,
  confinement?: Confinement,
  /** Whose step: the reviewer is told to check another way, since a review hands nothing over. */
  actor?: string,
): PolicyDecision | null {
  /*
   * The project's own scripts, and the bot's only where the operator's box lets them (2026-10-21, boxes 2026-10-27): a
   * script the chat wrote is otherwise not run, however it is called, and one it is let run is read first. First, so
   * the chat is told that, and not the older advice of the shared gate to write a script in one step and run it in the
   * next. See `scriptFiles.ts`.
   */
  if (confinement) {
    // No script written only to be run (operator, 2026-10-28): one written into .cop-tmp is refused at the writing.
    const scratch = scratchScriptRefusal(step.cmd, actor === 'review');
    if (scratch) return { action: 'skip', reason: scratch };
    const own = ownScriptRefusal(step.cmd, confinement.cwd, confinement.workStartedAt, effectiveShell(step.shell), {
      rules: cfg.scripts,
      reviewer: actor === 'review',
      screen: writtenScriptScreen(cfg, confinement, env),
    });
    if (own) return { action: 'skip', reason: own };
  }
  // Screened against the shell that will actually read it: the traps in `shellExecuteTrap.ts`
  // are shell-specific, so screening for one interpreter and running in another finds nothing.
  const reason = commandRefusal(step.cmd, effectiveShell(step.shell), cfg.denyPatterns, cfg.allowedPrograms, env, confinement, cfg.readOnlyPrograms ?? []);
  if (reason) return { action: 'skip', reason };

  /*
   * Autonomy is graded: an unattended run carries strictly more restrictions than a watched one,
   * because the thing that makes a watched run safe — a person reading each line — is exactly what
   * an unattended run has removed.
   *
   * The precondition is the same one the entrances ask before anything starts; it is asked again
   * here because the entrance is a courtesy and this is the path nothing goes round. The second
   * rule is about an allowlisted interpreter used to evaluate a string, or a shell wrapped in a
   * shell, which escapes the allowlist by construction: watched, a person can judge it; unwatched,
   * it makes the list meaningless.
   */
  if (cfg.mode === 'unattended') {
    const precondition = unattendedPrecondition(cfg);
    if (precondition) return { action: 'skip', reason: precondition };
    const inline = listPassedOver(cfg) ? null : inlineCodeRefusal(step.cmd);
    if (inline) return { action: 'skip', reason: inline };
  }
  return null;
}
