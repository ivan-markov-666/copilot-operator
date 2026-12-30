/**
 * Who decides whether a step runs.
 *
 * The static rules (deny list, script extensions) are the same everywhere and live in
 * `policy.ts`. What differs is the human part: at the terminal it is a keypress, in the web
 * UI it is a button, and in unattended mode there is none. That difference is this interface,
 * so the runner does not know or care which one it is talking to.
 */
import type { Step } from '../protocol/replySchema.js';
import type { Actor } from '../session/model.js';
import { staticCheck, describeStep, type PolicyConfig, type PolicyDecision } from './policy.js';
import type { Confinement } from './confinement.js';
import { folderDeclined, foldersWanted } from './otherFolder.js';
import { networkFetchReason, networkFetchRefusal } from './network.js';
import { notHeldFor, scriptNetworkReason } from './policy.js';
import { platformOf, platformReason } from './platforms.js';
import { readOnlyUnclearRefusal, readOnlyVerdict } from './readOnly.js';
import { scriptText, writtenScriptsLetRun } from './scriptFiles.js';
import { effectiveShell } from './shells.js';
import type { ScriptKind } from './scriptKinds.js';
import { createInterface } from 'node:readline/promises';
import { relative } from 'node:path';
import { stdin, stdout } from 'node:process';

export type AuthorizeContext = {
  sessionId?: string;
  taskId?: string;
  iteration: number;
  /** The project folders and where the step runs. See `confinement.ts`. */
  confinement?: Confinement;
  /** Whose step it is: the chat writing its plan, the worker or the reviewer — the card says so (2026-10-22). */
  actor?: Actor;
  /**
   * The command of an answer the operator chose on the chat's question (2026-10-23): their click allowed it, so the
   * plain card is not put again. The rules still refuse, and a hold still asks.
   */
  chosen?: boolean;
};

export interface StepAuthorizer {
  authorize(step: Step, ctx: AuthorizeContext): Promise<PolicyDecision>;
}

/**
 * Why a step is being put to a person even though nobody would normally be asked — today only a
 * command that fetches from the network (see `network.ts`). Absent for an ordinary confirm-mode
 * question.
 */
export type HeldFor = {
  network?: string;
  platform?: string;
  /** A program set to read only, whose command could not be read as only reading: why (`readOnly.ts`, 2026-10-26). */
  readOnly?: string;
  /** That program. */
  readOnlyProgram?: string;
  /**
   * Scripts the bot wrote that this step runs, which the operator's boxes let run (2026-10-27): each with its text, for
   * the card. Asked about in a run without asking too, unless Settings run them (`writtenScripts: run`).
   */
  scripts?: ShownScript[];
  /** Repositories outside the project folders this step goes into, which the operator may allow (2026-12-30, `otherFolder.ts`). */
  folders?: string[];
};

/**
 * How another folder is let in, where there is somebody to ask: whether a chat working in this folder can be given one,
 * and the operator's yes made real — the folder added to the projects in Settings. Throws with why it could not be.
 */
export type FolderGrant = { may: (cwd: string) => Promise<boolean>; allow: (dirs: string[]) => Promise<void> };

/** A script the bot wrote, as the card shows it: where it is, its kind, and what is in it. */
export type ShownScript = { path: string; kind: ScriptKind; text?: string; cut?: boolean; problem?: string; script?: string };

export type Ask = (step: Step, ctx: AuthorizeContext, held?: HeldFor) => Promise<PolicyDecision>;

/**
 * Runs the static rules, then, unless unattended, asks the human through `ask`.
 *
 * A step that fetches from the network is the exception to "unless unattended": by default it is
 * asked about in every mode, with `held` saying why, because the runs nobody is watching are
 * exactly the ones in which a download followed by a second step that runs it would otherwise go
 * unseen. The operator may choose otherwise for unattended runs (`cfg.networkFetch`): `refuse`
 * answers the chat at once instead of waiting for anybody, `run` treats the fetch like any other
 * step. Only for unattended runs — a watched run shows the fetch like every other step, and the
 * person reading it is the whole point of watching. `cfg` is read on every call, not captured, so
 * a run switched to unattended half-way is judged as one from its next step on.
 *
 * `signal` is the run's Stop, and it is asked first, before any rule and before the mode: a step
 * proposed after Stop is aborted in every mode. It used to be asked only inside `ask`, which an
 * unattended run never reaches, so in a run started unattended — or switched to it by "run the rest
 * without asking" — a Stop that landed between the runner's own look at the signal and this answer
 * let one more step run.
 */
export function makeAuthorizer(cfg: PolicyConfig, askPerson: Ask, signal?: AbortSignal, grant?: FolderGrant): StepAuthorizer {
  /** This run's answers about other folders: let in for each of its tasks, two chats' worker too; said no to, not asked again. */
  const allowed = new Set<string>();
  const declined = new Set<string>();
  /** The refusal of a step for the folder it goes to, put to the operator; null when nothing stands in its way any more. */
  const letIn = async (step: Step, ctx: AuthorizeContext, blocked: PolicyDecision): Promise<{ stays: PolicyDecision } | { asked: boolean }> => {
    const c = ctx.confinement;
    // The reviewer judges the work where it is; it is given no new place to look.
    if (!grant || !c || ctx.actor === 'review') return { stays: blocked };
    const dirs = foldersWanted(step.cmd, c);
    // Only when the folder is all that stands in the way: a refused command is refused in any folder.
    if (dirs.length === 0 || staticCheck(step, cfg, undefined, { ...c, roots: [...c.roots, ...dirs] }, ctx.actor)) return { stays: blocked };
    const known = (d: string): boolean => allowed.has(d.toLowerCase());
    const ask = dirs.filter((d) => !known(d));
    if (ask.some((d) => declined.has(d.toLowerCase()))) return { stays: { action: 'skip', reason: folderDeclined(ask) } };
    if (ask.length > 0) {
      if (!(await grant.may(c.cwd))) return { stays: blocked };
      const answer = await askPerson(step, ctx, { folders: ask });
      if (answer.action === 'skip') {
        for (const d of ask) declined.add(d.toLowerCase());
        return { stays: { ...answer, reason: folderDeclined(ask) } };
      }
      if (answer.action !== 'run') return { stays: answer };
      if (signal?.aborted) return { stays: { action: 'abort', reason: 'stopped by the operator', by: 'operator' } };
      try {
        await grant.allow(ask);
      } catch (e) {
        return { stays: { action: 'skip', reason: `refused: the operator allowed ${ask.join(' and ')}, but it could not be added to the projects in Settings: ${(e as Error).message}` } };
      }
      for (const d of ask) allowed.add(d.toLowerCase());
    }
    // The run's own list, which its checks and its review read too.
    c.roots.push(...dirs);
    return { asked: ask.length > 0 };
  };
  return {
    async authorize(step, given) {
      let ctx = given;
      if (signal?.aborted) return { action: 'abort', reason: 'stopped by the operator', by: 'operator' };
      const blocked = staticCheck(step, cfg, undefined, ctx.confinement, ctx.actor);
      if (blocked) {
        const folder = await letIn(step, ctx, blocked);
        if ('stays' in folder) return folder.stays;
        // The card showed the command and said it runs: not put again as a plain one. A hold of its own still asks.
        if (folder.asked) ctx = { ...ctx, chosen: true };
        const still = staticCheck(step, cfg, undefined, ctx.confinement, ctx.actor);
        if (still) return still;
      }
      /*
       * Asked, and the run gone over to running without asking meanwhile ("run the rest without asking"): the rules of a
       * run nobody watches are put to the step before it runs (audit, 2026-10-27) — it was checked as a watched one.
       */
      /*
       * Not the step whose own card the operator answered (third hunt, 2026-11-20): "Run this and the rest" turns the run
       * unattended before its step is answered, and that step, read and pressed by a person, was then refused as one nobody
       * read (`node -e`, a nested shell) and the rest of the round skipped.
       */
      const ask = async (s: Step, c: AuthorizeContext, held?: HeldFor): Promise<PolicyDecision> => {
        const decided = await askPerson(s, c, held);
        return decided.action === 'run' && decided.by !== 'operator' && cfg.mode === 'unattended' ? (staticCheck(s, cfg, undefined, c.confinement, c.actor) ?? decided) : decided;
      };
      const cwd = ctx.confinement?.cwd;
      // Scripts the bot wrote that the operator's boxes let run (2026-10-27): what is in them goes on the card.
      const scripts: ShownScript[] =
        ctx.confinement && cfg.scripts
          ? writtenScriptsLetRun(step.cmd, ctx.confinement.cwd, ctx.confinement.workStartedAt, effectiveShell(step.shell), cfg.scripts).map((r) => {
              const read = scriptText(r);
              const path = relative(ctx.confinement!.cwd, r.file) || r.file;
              return { path, kind: r.kind!, ...('problem' in read ? { problem: read.problem } : { text: read.text, ...(read.cut ? { cut: true } : {}) }), ...(r.script ? { script: r.script.name } : {}) };
            })
          : [];
      // A fetch inside one is held as one on the line is (a `.ps1`'s is found by `scriptNetworkReason`).
      const network =
        networkFetchReason(step.cmd, cwd) ??
        (cwd ? scriptNetworkReason(step.cmd, cwd) : null) ??
        scripts.map((x) => (x.text !== undefined && x.kind !== 'ps1' ? networkFetchReason(x.text, cwd) : null)).find(Boolean) ??
        null;
      /*
       * A platform reached with the operator's access (2026-10-23): asked in every mode, unless Settings agree to it. A
       * program set to read only (2026-10-26) is not asked about when the line only reads with it; when it cannot be
       * read as reading, it is asked about in every mode, Settings' agreement or not — the operator said it must not write.
       */
      const reading = readOnlyVerdict(step.cmd, step.shell, cfg.readOnlyPrograms);
      const unclear = reading?.kind === 'unclear' ? reading : null;
      const platform = unclear
        ? (platformReason(step.cmd, step.shell) ?? platformOf(unclear.program) ?? unclear.program)
        : cfg.platformAccess === 'allow'
          ? null
          : platformReason(step.cmd, step.shell, notHeldFor(cfg, reading?.kind === 'reads' ? reading.programs : []));
      const held: HeldFor = {
        ...(platform ? { platform } : {}),
        ...(unclear ? { readOnly: unclear.why, readOnlyProgram: unclear.program } : {}),
        ...(scripts.length ? { scripts } : {}),
      };
      // The bot's scripts go on a card with their text, unless Settings run them without asking (2026-10-27).
      const scriptsAsked = scripts.length > 0 && !(cfg.mode === 'unattended' && cfg.writtenScripts === 'run');
      if (network) {
        if (cfg.mode === 'unattended' && cfg.networkFetch === 'refuse') return { action: 'skip', reason: networkFetchRefusal(network) };
        // A download Settings run without asking still waits for the card of a script the bot wrote (third hunt, 2026-11-20).
        if (!platform && !scriptsAsked && cfg.mode === 'unattended' && cfg.networkFetch === 'run') return { action: 'run' };
        return await ask(step, ctx, { network, ...held });
      }
      if (platform) return await ask(step, ctx, held);
      if (scriptsAsked) return await ask(step, ctx, held);
      if (cfg.mode === 'unattended' || ctx.chosen) return { action: 'run' };
      return await ask(step, ctx);
    },
  };
}

/** What the chat is told when a script the bot wrote waits for the operator's word and nobody is there to give it. */
export const WRITTEN_NOBODY =
  'refused: this runs a script written during this work, which the operator\'s Settings put to them first, and this run has nobody to ask. ' +
  'Put what it does in the step itself — a command may be several lines — or end blocked and say in "needed" what the operator has to run.';

/** What the chat is told when a command to a platform was held and nobody was there to allow it. */
export function platformRefusal(platform: string): string {
  return (
    `refused: this command reaches ${platform} with the operator's access, which only the operator may allow, and this run has ` +
    'nobody to ask. Do the work without it, or say in `notes` what is needed there and end `blocked`.'
  );
}

/** The terminal version: Enter runs, `s` skips, `q` aborts. */
export function terminalAuthorizer(cfg: PolicyConfig, print: (s: string) => void): StepAuthorizer {
  return makeAuthorizer(cfg, async (step, _ctx, held) => {
    print('');
    print(`  step ${step.id}: ${describeStep(step)}`);
    if (held?.network) print(`  held: ${held.network}`);
    if (held?.platform) print(`  held: it reaches ${held.platform} with your access`);
    if (held?.readOnly) print(`  held: ${held.readOnlyProgram ?? 'the program'} is set to read only, and this could not be read as only reading (${held.readOnly})`);
    for (const x of held?.scripts ?? []) {
      print(`  it runs ${x.script ? `the script "${x.script}" of ${x.path}` : x.path}, written by the bot during this work:`);
      print(x.text !== undefined ? x.text.split('\n').map((l) => `    | ${l}`).join('\n') : `    (${x.problem})`);
    }
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await rl.question('  [Enter] run  [s] skip  [q] abort > ')).trim().toLowerCase();
      if (answer === 'q') return { action: 'abort', reason: 'aborted by the operator', by: 'operator' };
      if (answer === 's') return { action: 'skip', reason: 'skipped by the operator', by: 'operator' };
      return { action: 'run' };
    } finally {
      rl.close();
    }
  });
}

/**
 * Everything runs after the static rules. Only for runs the user explicitly marked so.
 *
 * A step held for a person (a network fetch) is refused here, with the reason, because this form
 * has nobody to ask — `ask` and `refuse` come to the same thing at a terminal nobody is at. Only
 * `networkFetch: run` lets one through, and that is decided in `makeAuthorizer` before this is
 * reached. The web UI does not use it: its unattended runs keep the approval screen for exactly
 * those steps.
 */
export function unattendedAuthorizer(cfg: PolicyConfig): StepAuthorizer {
  return makeAuthorizer({ ...cfg, mode: 'unattended' }, async (_step, _ctx, held) =>
    held?.network
      ? { action: 'skip', reason: networkFetchRefusal(held.network) }
      : held?.readOnly
        ? { action: 'skip', reason: readOnlyUnclearRefusal(held.readOnlyProgram ?? 'the program', held.readOnly) }
        : held?.platform
          ? { action: 'skip', reason: platformRefusal(held.platform) }
          : held?.scripts
            ? { action: 'skip', reason: WRITTEN_NOBODY }
            : { action: 'run' },
  );
}
