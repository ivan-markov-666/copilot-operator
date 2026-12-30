/**
 * Another repository, allowed from the chat (operator, 2026-12-30): a step into a second worktree of the project was
 * refused, and the way in went through Settings. Now a card asks: allowed, the folder is among the projects in Settings
 * and the step runs; refused, it stays outside and is not asked about again. What the card must never offer is held too.
 *
 *   npm run check:folder-card
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foldersWanted } from '../src/exec/otherFolder.js';
import { startHarness, waitFor, Tally, type Harness } from './support/harness.js';
import { reply } from './support/fakeChat.js';

const t = new Tally();
type Card = { id: string; description: string; folders?: string[]; question?: unknown };
// The harness works in Temp, inside the profile's AppData, which is never offered: the profile is another folder here.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cop-folder-home-')));
process.env.USERPROFILE = home;

console.log('--- which folder is named ---');
{
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cop-folder-')));
  const at = (...p: string[]): string => join(base, ...p);
  for (const d of [['one', '.git'], ['two', '.git'], ['two', 'src', 'deep'], ['plain'], ['home', '.oh-my', '.git'], ['home', 'AppData', 'Local', 'x', '.git'], ['home', 'work', '.git'], ['win', 'sys', '.git']]) mkdirSync(at(...d), { recursive: true });
  // A worktree's `.git` is a file.
  mkdirSync(at('tree'));
  writeFileSync(at('tree', '.git'), 'gitdir: ../one/.git/worktrees/tree');
  const c = { roots: [at('one')], cwd: at('one') };
  const env = { USERPROFILE: at('home'), SystemRoot: at('win') };
  const wanted = (cmd: string): string[] => foldersWanted(cmd, c, env);
  t.check('a worktree beside the project', wanted(`git -C ${at('tree')} status`), [at('tree')]);
  t.check('by a path that climbs', wanted('Get-Content ..\\two\\src\\deep\\a.ts'), [at('two')]);
  t.check('its root, not the path given', wanted(`Get-ChildItem "${at('two', 'src', 'deep')}"`), [at('two')]);
  t.check('two at once', wanted(`Copy-Item ${at('two', 'a')} ${at('tree', 'a')}`), [at('two'), at('tree')]);
  t.check('a repository in the profile, in no hidden folder', wanted(`Get-ChildItem ${at('home', 'work')}`), [at('home', 'work')]);
  for (const [what, cmd] of [
    ['a folder with no repository', `Get-ChildItem ${at('plain')}`],
    ['one of them allowed, the other not', `Copy-Item ${at('two', 'a')} ${at('plain', 'a')}`],
    ["the profile's hidden folders", `Get-ChildItem ${at('home', '.oh-my')}`],
    ["the profile's AppData", `Get-ChildItem ${at('home', 'AppData', 'Local', 'x')}`],
    ["Windows' own", `Get-ChildItem ${at('win', 'sys')}`],
    ['a drive', 'Get-ChildItem C:\\'],
    ['the profile by name', 'Get-ChildItem $env:USERPROFILE\\work'],
    ['a share', 'Get-ChildItem \\\\server\\share\\repo'],
    ['nothing outside', 'Get-ChildItem .'],
  ] as const) t.check(`none for ${what}`, wanted(cmd), []);
  t.check("nor the bot's own checkout", foldersWanted(`Get-ChildItem ${process.cwd()}`, c, env), []);
  rmSync(base, { recursive: true, force: true });
}

/** All a message gave the chat: its words and the files with it. */
const said = (m: { text: string; attached: Record<string, string> }): string => [m.text, ...Object.values(m.attached)].join('\n');

const plan = (h: Harness, name: string): unknown => ({
  version: 1,
  sessions: [{ name, onFailure: 'stop', projectDir: h.repo, vcs: { enabled: false }, review: { enabled: false },
    tasks: [{ title: 'erp', prompt: 'Write note.txt in the second worktree of this repository and say what was done.' }] }],
});
async function scenario(title: string, mode: 'confirm' | 'unattended', body: (h: Harness, tree: string) => Promise<void>): Promise<void> {
  console.log(`\n--- ${title} ---`);
  const h = await startHarness({ settings: { execution: { mode, isolation: 'none-accepted' } } });
  try {
    const tree = `${h.repo}-erp`;
    execFileSync('git', ['-C', h.repo, 'worktree', 'add', '-q', '-b', 'erp', tree]);
    await body(h, tree);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy(`${title}: ran without throwing`, false, (e as Error).stack ?? String(e));
  } finally {
    await h.stop();
  }
}
const card = (h: Harness): Promise<Card> => waitFor('the card', async () => (await h.call<Card[]>('GET', '/approvals'))[0], 60_000);
const projects = async (h: Harness): Promise<string[]> => ((await h.call<{ others: Array<{ name: string; rootDir: string }> }>('GET', '/project')).others ?? []).map((o) => `${o.name}|${o.rootDir}`);
const write = (tree: string): string => `Set-Content -Path '${join(tree, 'note.txt')}' -Value 'hello' -Encoding ascii`;

for (const mode of ['unattended', 'confirm'] as const) {
  await scenario(`allowed, in a run that ${mode === 'confirm' ? 'asks before each command' : 'runs without asking'}`, mode, async (h, tree) => {
    const [s] = await h.importPlan(plan(h, `folder-${mode}`));
    let told = '';
    h.chat.script(reply.steps(write(tree)), (m) => { told = said(m); return reply.steps(`Get-Content '${join(tree, 'note.txt')}'`); }, reply.done('note.txt was written in the second worktree and read back: it holds hello.'));
    await h.call('POST', `/sessions/${s!.id}/start`, { mode });
    const a = await card(h);
    t.check('the card names the folder', a.folders, [tree]);
    t.check('nothing happened before the answer', [existsSync(join(tree, 'note.txt')), await projects(h)], [false, []]);
    await h.call('POST', `/approvals/${a.id}`, { action: 'run' });
    if (mode === 'confirm') {
      const next = await card(h);
      t.check('the next command is an ordinary card: the folder is not asked about again', [next.folders ?? null, next.description.includes('Get-Content')], [null, true]);
      await h.call('POST', `/approvals/${next.id}`, { action: 'run' });
    }
    await h.idle();
    t.check('the command ran', existsSync(join(tree, 'note.txt')) ? readFileSync(join(tree, 'note.txt'), 'utf8').trim() : null, 'hello');
    t.check('the folder is among the projects in Settings', await projects(h), [`repo-erp|${tree}`]);
    t.truthy('the chat was told of no refusal', !/refused:/.test(told), told.slice(0, 500));
    t.check('done', (await h.session(s!.id)).tasks[0]!.status, 'done');
  });
}

await scenario('refused: it stays outside, and is not asked about again', 'unattended', async (h, tree) => {
  const [s] = await h.importPlan(plan(h, 'folder-no'));
  let told = '';
  let again = '';
  h.chat.script(
    reply.steps(write(tree)),
    (m) => { told = said(m); return reply.steps(`Get-ChildItem '${tree}'`); },
    (m) => { again = said(m); return reply.steps(`certutil -hashfile '${join(tree, 'README.md')}'`); },
    reply.done('Nothing was written: the operator did not allow the second worktree, and the first one was left as it is.'),
  );
  await h.call('POST', `/sessions/${s!.id}/start`, { mode: 'unattended' });
  await h.call('POST', `/approvals/${(await card(h)).id}`, { action: 'skip' });
  await h.idle();
  t.check('nothing was written, and Settings are as they were', [existsSync(join(tree, 'note.txt')), await projects(h)], [false, []]);
  t.truthy('the chat was told the operator said no', /said no/.test(told), told.slice(0, 800));
  t.truthy('the second time with no card', /said no/.test(again), again.slice(0, 800));
});

await scenario('a refused command is refused in any folder: no card', 'unattended', async (h, tree) => {
  const [s] = await h.importPlan(plan(h, 'folder-danger'));
  h.chat.script(reply.steps(`certutil -hashfile '${join(tree, 'README.md')}'`), reply.steps(`git -C '${tree}' push`), reply.done('Nothing was changed: both commands were refused by the rules of the runner, in either folder.'));
  let cards = 0;
  const watch = setInterval(() => void h.call<Card[]>('GET', '/approvals').then((l) => { cards += l.length; }).catch(() => undefined), 200);
  await h.call('POST', `/sessions/${s!.id}/start`, { mode: 'unattended' });
  await h.idle();
  clearInterval(watch);
  t.check('no card was put up', cards, 0);
});

rmSync(home, { recursive: true, force: true });
t.finish();
