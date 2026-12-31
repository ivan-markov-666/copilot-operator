/**
 * The browser flows of the workbench — the chat and Kerrigan, which is what is left since 2026-10-20 — and the release
 * gate that should keep them honest.
 *
 * test/ui.check.ts covers what a page looks like: text sizes, widths, labels. This file covers what a page *does*:
 *
 * - the release: `.github/workflows/publish.yml` must run `npm run check:ui` (and install the browser it drives)
 *   before `npm publish`, or no browser check guards a release;
 * - both languages having the same keys and placeholders, and Bulgarian fitting on a phone;
 * - the approvals banner: "run the rest without asking" really switches the run, "Abort task" really stops it, a
 *   download is never offered "the rest", and the card names the session;
 * - a start that could not begin, said on every page with what happened as a file;
 * - Settings that gate autonomy, and the number fields that used to fight the typing;
 * - the chat: commands in the conversation, copy, the exchange as JSON, going back, "New chat", the panel under the
 *   editor; plan mode, asked about in the conversation; a long message folded; a long ending with "Copy" under it;
 *   the drop-downs' arrows off their text;
 * - the home screen: only the chat, Kerrigan saved and copied, the "i"s;
 * - the appearance menu in the bar on top: System, light and dark, A− and A+, night light and the reading aids;
 * - the editor: colour by language, an edit kept across tabs and saved, a change on disk asked about;
 * - the Git view, and the changes of a message by keyboard, their buttons in pairs.
 *
 * The browser is Playwright's headless Chromium with a fresh profile, pointed only at the loopback port of the check's
 * own API, which serves the static build in `dist/web` exactly as `npx cop start` does. The chat is the scripted one
 * of test/support/fakeChat.ts; the steps it sends run for real in a throwaway repository. Nothing here opens Edge or
 * Copilot or touches the operator's data.
 *
 *   npm run check:ui            (builds the package, then runs test/ui.check.ts and this file)
 *   npm run check:ui-flows      (this file alone, on an interface already built with `npm run build:package`)
 *
 * Set COP_UI_SHOTS to a folder to keep a screenshot of every scenario that fails; COP_UI_ONLY to run only the
 * scenarios whose title has that text.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Route, type Response as PwResponse } from 'playwright';
import { makeRepo, startHarness, waitFor, Tally, type Harness, type SessionView } from './support/harness.js';
import { reply } from './support/fakeChat.js';
import { setTransportFactory, type ChatTransport } from '../src/transport/chatTransport.js';
import { dict } from '../web/lib/strings.js';
import { LANGUAGES } from '../web/lib/lang/languages.js';
import { RIGHT_TO_LEFT } from '../web/lib/themeScript.js';
import { RunConfigSchema } from '../src/config/schema.js';

const t = new Tally();
const root = join(import.meta.dirname, '..');
const webDir = join(root, 'dist', 'web');
const shots = process.env.COP_UI_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const en = dict.en as Record<string, string>;
const bg = dict.bg as Record<string, string>;

/*
 * The editor of a file is VS Code's (Monaco, 2026-10-22), whose text is not in a textarea of the page: read through
 * the editor itself, which its element carries as `copEditor` (web/app/workbench/codeEditor.tsx).
 */
type MonacoLike = { getValue(): string; getSelection(): { positionLineNumber: number } | null; getModel(): { getValueInRange(r: unknown): string } | null };
/** The text of the editor shown in `scope`, once it is ready. */
async function editorText(scope: Locator): Promise<string> {
  const host = scope.locator('.ed-monaco[data-ready]');
  await host.waitFor({ timeout: 30_000 });
  return await host.evaluate((el) => (el as unknown as { copEditor: MonacoLike }).copEditor.getValue());
}
/** Where its cursor is: the line, and the text chosen. */
async function editorCursor(scope: Locator): Promise<{ line: number; chosen: string }> {
  const host = scope.locator('.ed-monaco[data-ready]');
  await host.waitFor({ timeout: 30_000 });
  return await host.evaluate((el) => {
    const e = (el as unknown as { copEditor: MonacoLike }).copEditor;
    const s = e.getSelection();
    return { line: s?.positionLineNumber ?? 0, chosen: s ? (e.getModel()?.getValueInRange(s) ?? '') : '' };
  });
}

type Plan = { version: 1; onFailure?: 'stop' | 'continue'; sessions: Array<Record<string, unknown>> };
type Approval = { id: string; sessionId: string; stepId: number; description: string; network?: string };
type Raw = { raw: { execution?: Record<string, unknown>; limits?: Record<string, unknown>; copilot?: Record<string, unknown> } };
type Card = SessionView['tasks'][number] & {
  startedAt?: string;
  scope?: string[];
  stopCode?: string;
  checks?: Array<{ name: string; expect: string; run?: string }>;
  scopeReverted?: string[];
  freshRetry?: boolean;
  vcs?: { branch?: string; baseCommit?: string; commit?: string; files?: Array<{ path: string }>; foreignCommits?: string[]; suspicious?: Array<{ path: string; reason: string }> };
};
const cards = async (h: Harness, id: string): Promise<Card[]> => (await h.session(id)).tasks as Card[];

const greeting = {
  title: 'write-greeting',
  prompt: 'Create hello.txt in the repository root holding exactly the word hi, and nothing else.',
  checks: [{ name: 'greeting written', expect: 'file-contains', file: 'hello.txt', value: 'hi' }],
};
/** A task that writes one file, with no checks of its own. */
const task = (title: string, file: string): Record<string, unknown> => ({
  title,
  prompt: `Create ${file} in the repository root holding exactly the word ${title.split('-')[0]}, and nothing else.`,
  checks: [],
});
const session = (h: Harness, name: string, tasks: unknown[] = [greeting]): Record<string, unknown> => ({
  name,
  onFailure: 'stop',
  vcs: { enabled: true, repoDir: h.repo, branchMode: 'per-session', branchName: name },
  review: { enabled: false },
  tasks,
});
const planFor = (h: Harness, name: string, tasks: unknown[] = [greeting]): Plan => ({ version: 1, sessions: [session(h, name, tasks)] });
const write = (file: string, text: string): string => `Set-Content -Path ${file} -Value '${text}' -Encoding utf8`;

// ---------------------------------------------------------------------------------------------
// The release gate. Read first: if publishing never runs the browser checks, every browser check
// guards only the machines where somebody remembered to run them. The gate is `npm run check:ui`,
// the name the plain `check:all` already uses for them.
// ---------------------------------------------------------------------------------------------

console.log('\n--- release gate: publishing runs the browser checks ---');
{
  const workflow = readFileSync(join(root, '.github', 'workflows', 'publish.yml'), 'utf8');
  const lines = workflow.split(/\r?\n/);
  // A command counts on any line that is not a comment, with or without `run:` in front of it, so a
  // step written as one `run: |` block with the commands on lines of their own counts the same, and
  // so does an install with flags (`npx playwright install --with-deps chromium`).
  const at = (re: RegExp): number => lines.findIndex((l) => !/^\s*#/.test(l) && re.test(l));
  const plainCheck = at(/\bnpm run check\s*$/);
  const install = at(/\bnpx playwright install\b.*\bchromium\b/);
  const ui = at(/\bnpm run check:ui\b/);
  const publish = at(/\bnpm publish\b/);
  t.truthy('publish.yml runs the plain checks before publishing', plainCheck >= 0 && publish > plainCheck, { plainCheck, publish });
  // Without this step a release went out with not one browser check run.
  t.truthy('publish.yml runs npm run check:ui', ui >= 0, 'no "npm run check:ui" step in .github/workflows/publish.yml');
  // A fresh windows-latest runner has no Chromium, and the browser checks cannot start without one.
  t.truthy('it installs Chromium first, after npm run check and before npm publish', install > plainCheck && ui > install && publish > ui, { plainCheck, install, ui, publish });

  // The same question for every check, not only the browser ones: whatever `check:all` runs, the
  // workflow runs before it publishes, so a check added there cannot be left out of the release.
  const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  const parts = (scripts['check:all'] ?? '').split('&&').map((p) => p.trim()).filter(Boolean);
  t.truthy('package.json has a check:all that runs the checks', parts.length > 0, scripts['check:all']);
  const command = (l: string): string => l.trim().replace(/^-\s*/, '').replace(/^run:\s*/, '').trim();
  const missing = parts.filter((p) => {
    const i = lines.findIndex((l) => !/^\s*#/.test(l) && command(l) === p);
    return i < 0 || i > publish;
  });
  t.check('publish.yml runs every part of check:all before npm publish', missing, []);
  // And this file is one of them: check:ui is the gate that runs it.
  t.truthy('check:ui runs this file', /\btest\/ui-flows\.check\.ts\b/.test(scripts['check:ui'] ?? ''), scripts['check:ui']);
}

// ---------------------------------------------------------------------------------------------
// The two languages, as data. A key in one and not the other shows the raw key, or English in the
// middle of a Bulgarian page; a placeholder in one and not the other shows "{n}" or drops a number.
// ---------------------------------------------------------------------------------------------

console.log('\n--- languages: every one has English\'s keys and placeholders, and "Language" stays in English ---');
{
  const holes = (text: string): string => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',');
  const codes = LANGUAGES.map((l) => l.code);
  t.check('every language of the list has its dictionary', codes.filter((c) => !(c in dict)), []);
  t.check('and nine of them (2026-10-20)', codes, ['en', 'bg', 'de', 'es', 'fr', 'pt', 'ja', 'ko', 'ar']);
  // The script that turns the page before its first paint keeps its own list; it must be the registry's.
  t.check('the pre-paint script\'s right-to-left languages are the registry\'s', RIGHT_TO_LEFT, LANGUAGES.filter((l) => l.dir === 'rtl').map((l) => l.code));
  for (const code of codes.filter((c) => c !== 'en')) {
    const other = (dict as unknown as Record<string, Record<string, string>>)[code] ?? {};
    const missing = Object.keys(en).filter((k) => !(k in other));
    const extra = Object.keys(other).filter((k) => !(k in en));
    const differ = Object.keys(en).filter((k) => k in other && holes(en[k]!) !== holes(other[k]!)).map((k) => `${k}: en {${holes(en[k]!)}} ${code} {${holes(other[k]!)}}`);
    const empty = Object.keys(other).filter((k) => !(other[k] ?? '').trim());
    t.check(`${code}: keys missing, keys extra, placeholders that differ, texts left empty`, [missing, extra, differ, empty], [[], [], [], []]);
    t.check(`${code}: "Language" is "Language"`, other['lang.label'], 'Language');
  }
}

if (!existsSync(join(webDir, 'index.html'))) {
  console.error('dist/web has no built interface: run `npm run build:package` first.');
  t.truthy('the interface is built', false, 'dist/web/index.html is missing');
  t.finish();
}

let browser: Browser | null = null;

/**
 * One scenario: a harness of its own, a fresh browser context, and every uncaught page error failing
 * it — an error seen in a page nobody asserted on is still a page that broke.
 */
/** "Copy all" (2026-11-04): the last button on a card the bot addressed to the operator; pressed, what it copied. */
async function copiedFrom(page: Page, card: Locator): Promise<string> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  const button = card.getByRole('button').last();
  t.check('"Copy all", the last button on the card', [((await button.textContent()) ?? '').trim(), await button.getAttribute('aria-label')], [en['copy.all'], en['copy.allWhy']]);
  await button.click();
  return (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
}

async function scenario(
  title: string,
  settings: Record<string, unknown>,
  body: (h: Harness, page: Page, url: (p: string) => string, context: BrowserContext) => Promise<void>,
): Promise<void> {
  // COP_UI_ONLY runs only the scenarios whose title has this text, while working on one; the release gate sets none.
  if (process.env.COP_UI_ONLY && !title.includes(process.env.COP_UI_ONLY)) return;
  console.log(`\n--- ${title} ---`);
  const h = await startHarness({ settings, webDir });
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
  const pageErrors: string[] = [];
  context.on('page', (p) => p.on('pageerror', (e) => pageErrors.push(`${p.url().replace(/^https?:\/\/[^/]+/, '')}: ${e.message}`)));
  /*
   * The chat's "Review" off, as the box remembers it, in every scenario but the one about it: a review is a
   * conversation of its own with replies of its own, and a scenario about something else scripts none for it.
   */
  if (!title.includes('REVIEW')) await context.addInitScript(() => {
    try {
      if (localStorage.getItem('cop.chat.review') === null) localStorage.setItem('cop.chat.review', 'off');
    } catch {
      /* no storage: the box is on, and the scenario says so by failing */
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const url = (p: string): string => `http://127.0.0.1:${h.api.port}${p}`;
  try {
    await body(h, page, url, context);
    t.check('the pages threw no uncaught errors', pageErrors, []);
    t.check('the chat was never asked for a reply it had no script for', h.chat.problems, []);
  } catch (e) {
    t.truthy(`${title}: ran without throwing`, false, (e as Error).stack ?? String(e));
    if (pageErrors.length > 0) console.log(`      page errors: ${JSON.stringify(pageErrors)}`);
    if (shots) await page.screenshot({ path: join(shots, `${title.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`), fullPage: true }).catch(() => undefined);
  } finally {
    await settle(h);
    await context.close();
    await h.stop();
  }
}

/** Leaves nothing running before the server goes: a waiting step aborted, a run stopped. */
async function settle(h: Harness): Promise<void> {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const a = await h.call<{ running: boolean }>('GET', '/activity').catch(() => ({ running: false }));
    if (!a.running) return;
    for (const s of await h.call<Array<{ id: string; running?: boolean }>>('GET', '/sessions').catch(() => [])) {
      if (s.running) await h.call('POST', `/sessions/${s.id}/stop`).catch(() => undefined);
    }
    for (const w of await h.call<Approval[]>('GET', '/approvals').catch(() => [])) {
      await h.call('POST', `/approvals/${w.id}`, { action: 'abort' }).catch(() => undefined);
    }
    await sleep(300);
  }
}

const settingsOf = async (h: Harness): Promise<Raw['raw']> => (await h.call<Raw>('GET', '/settings')).raw;
/** Whether an element shows up within `ms`, without failing when it does not. */
const appears = async (loc: ReturnType<Page['locator']>, ms: number): Promise<boolean> => await loc.waitFor({ timeout: ms }).then(() => true, () => false);
try {
  browser = await chromium.launch({ headless: true });

  /*
   * The banner is where the operator decides, from any page. "Run the rest without asking" must turn
   * the run unattended, not only answer the step on screen; "Abort task" must stop the task before the
   * next step; a download is never offered "the rest" and says why it is being asked about; and in a
   * run of several the card must say which session is asking, by name.
   */
  await scenario('the approvals banner: run the rest, abort, a download on its own, the session by name', {}, async (h, page, url) => {
    const [rest, abort, fetcher] = await h.importPlan({
      version: 1,
      sessions: [session(h, 'run-rest', [task('both-steps', 'one.txt')]), session(h, 'abort-me', [task('never-two', 'a.txt')]), session(h, 'fetcher', [task('fetch-it', 'x')])],
    });

    // Two steps in one reply; the results are held at the chat until the run mode has been read.
    let reached = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    h.chat.script(reply.steps(write('one.txt', 'one'), write('two.txt', 'two')), async () => {
      reached = true;
      await gate;
      return reply.done();
    });
    await h.call('POST', `/sessions/${rest!.id}/start`, { mode: 'confirm' });
    await page.goto(url('/settings'));
    const card = page.locator('.approval-banner .approval').first();
    await card.waitFor();
    const link = card.getByRole('link');
    await waitFor('the card to name its session', async () => (await link.textContent()) === 'run-rest', 10_000).catch(() => undefined);
    t.check('the card shows the session name, not its id', await link.textContent(), 'run-rest');
    const stepCopied = await copiedFrom(page, card);
    t.truthy('"Copy all": its heading and the command', stepCopied.startsWith(`${en['approval.title']!.replace('{n}', '1')}\n\n\`\`\`\n`), stepCopied);
    await card.getByRole('button', { name: 'Run this and the rest without asking' }).click();
    const confirm = page.getByRole('alertdialog');
    await confirm.waitFor({ timeout: 3_000 });
    await confirm.getByRole('button', { name: 'OK' }).click();
    try {
      await waitFor('both steps to run and their results to reach the chat', async () => reached, 30_000);
      const now = await h.call<{ runMode?: string; running?: boolean }>('GET', `/sessions/${rest!.id}`);
      t.check('the run is now unattended', [now.running, now.runMode], [true, 'unattended']);
      t.check('both steps ran, the second without a question', [existsSync(join(h.repo, 'one.txt')), existsSync(join(h.repo, 'two.txt'))], [true, true]);
    } finally {
      release();
    }
    await h.idle();
    t.check('and the task finished', (await cards(h, rest!.id))[0]!.status, 'done');

    // Abort: the task stops at the step on screen, and the one after it never runs.
    h.chat.script(reply.steps(write('a.txt', 'a'), write('b.txt', 'b')));
    await h.call('POST', `/sessions/${abort!.id}/start`, { mode: 'confirm' });
    const abortCard = page.locator('.approval-banner .approval', { hasText: 'abort-me' });
    await abortCard.waitFor();
    await abortCard.getByRole('button', { name: 'Abort task' }).click();
    await h.idle();
    t.check('Abort ends the task aborted, and neither step ran', [(await cards(h, abort!.id))[0]!.status, existsSync(join(h.repo, 'a.txt')), existsSync(join(h.repo, 'b.txt'))], ['aborted', false, false]);

    // A download: asked about on its own, never "the rest".
    h.chat.script(reply.steps('curl https://example.com -o x'));
    await h.call('POST', `/sessions/${fetcher!.id}/start`, { mode: 'confirm' });
    const fetchCard = page.locator('.approval-banner .approval', { hasText: 'curl https://example.com' });
    await fetchCard.waitFor();
    await waitFor('the fetch card to name its session', async () => (await fetchCard.getByRole('link').textContent()) === 'fetcher', 10_000).catch(() => undefined);
    t.check('its card names the session', await fetchCard.getByRole('link').textContent(), 'fetcher');
    t.check('the network note is shown', await fetchCard.getByText(en['approval.network']!).isVisible(), true);
    t.check('and there is no "run the rest" button on it', await fetchCard.getByRole('button', { name: 'Run this and the rest without asking' }).count(), 0);
    t.check('only Run, Skip and Abort task', await fetchCard.locator('button:not(.copy-btn)').allTextContents(), ['Run', 'Skip', 'Abort task']);
    await fetchCard.getByRole('button', { name: 'Abort task' }).click();
    await h.idle();
    t.check('aborted, and nothing was fetched', [(await cards(h, fetcher!.id))[0]!.status, existsSync(join(h.repo, 'x'))], ['aborted', false]);
  });

  /*
   * A run accepted and then unable to begin — here the browser would not open — is said on every page, with
   * the error, where it stopped and the files, until it is closed (2026-10-13).
   */
  await scenario('a run that could not begin is said on every page, with what happened as a file', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create hello.txt holding hi.', model: 'Think deeper' });
    setTransportFactory(() => ({
      open: async () => {
        throw new Error('browserType.launchPersistentContext: the profile is in use by another Edge (ui check)');
      },
      close: async () => undefined,
      // Never open, so never closed with its X: what the runner asks of a window that failed (2026-10-19).
      isOpen: () => false,
      closedOutside: () => false,
    }) as unknown as ChatTransport);
    t.check('the chat\'s start is accepted', (await h.call<{ started: boolean }>('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' })).started, true);
    await h.idle();
    await page.goto(url('/system'));
    const notice = page.getByRole('alert').filter({ hasText: en['startfail.later']! });
    await notice.waitFor({ timeout: 15_000 });
    const said = (await notice.textContent()) ?? '';
    t.truthy('on another page: the run could not begin, the error, and where it stopped', said.includes('profile is in use by another Edge') && said.includes(en['startfail.stage.browser']!), said);
    const href = (await notice.getByRole('link', { name: en['startfail.download']! }).getAttribute('href')) ?? '';
    const file = await page.request.get(href.startsWith('http') ? href : url(href.replace(/^https?:\/\/[^/]+/, '')));
    const text = await file.text();
    t.truthy('its file has the error, the run\'s record and the console', file.ok() && text.includes('profile is in use') && /browser-launch-requested/.test(text) && /What the terminal showed/.test(text), text.slice(0, 800));
    t.check('nothing of the message ran', (await cards(h, sent.threadId))[0]!.status, 'queued');
    await notice.getByRole('button', { name: en['startfail.dismiss']!, exact: true }).click();
    await notice.waitFor({ state: 'detached' });
    await page.goto(url('/settings'));
    await sleep(6_000);
    t.check('closed, it does not come back', await page.getByRole('alert').filter({ hasText: en['startfail.later']! }).count(), 0);
  });

  /*
   * The Execution settings: the three choices that decide how much a run may do alone are written as
   * chosen and read back; the number fields let a value be typed without being clamped under the cursor,
   * clamp once when left, and a value still waiting to be saved is saved when the page is left. Each write
   * starts from the settings as they are now, so a model chosen elsewhere is not put back.
   */
  await scenario('Settings that gate autonomy, number fields typed freely, a pending value saved on leaving', {}, async (h, page, url) => {
    await page.goto(url('/settings'));
    const fetchSel = page.locator('#network-fetch');
    await waitFor('the settings to load', async () => !(await fetchSel.isDisabled()), 10_000);
    // Chosen after the page read the settings, as another section or another tab would.
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await fetchSel.selectOption('refuse');
    /*
     * How commands run is chosen here only (operator, 2026-10-23: the chat's menu removed): running without asking is
     * confirmed first, and "Cancel" keeps asking before each command.
     */
    t.check('three ways to run commands (2026-10-27)', await page.locator('#start-mode option').allTextContents(), [en['exec.startModeAsk'], en['exec.startModeAutoAsk'], en['exec.startModeAuto']]);
    await page.locator('#start-mode').selectOption('unattended-ask');
    const sure = page.getByRole('alertdialog');
    await sure.waitFor({ timeout: 5_000 });
    t.truthy('running commands without asking is confirmed first', ((await sure.textContent()) ?? '').includes(en['exec.modeAutoConfirm']!.split('.')[0]!), await sure.textContent());
    await sure.getByRole('button', { name: en['dialog.cancel']!, exact: true }).click();
    await sure.waitFor({ state: 'detached' });
    t.check('"Cancel": it still asks before each command, and nothing is saved', [await page.locator('#start-mode').inputValue(), (await settingsOf(h)).execution?.mode === 'unattended'], ['confirm', false]);
    // Everything without asking, the bot's own scripts too: confirmed in words of its own, saved as both settings.
    await page.locator('#start-mode').selectOption('unattended');
    const all = page.getByRole('alertdialog');
    await all.waitFor({ timeout: 5_000 });
    t.truthy('running the bot\'s scripts without asking too is confirmed in its own words', ((await all.textContent()) ?? '').includes(en['exec.modeAutoAllConfirm']!.split(',')[0]!) && ((await all.textContent()) ?? '').includes('scripts the bot wrote'), await all.textContent());
    await all.getByRole('button', { name: 'OK' }).click();
    await waitFor('both to be saved', async () => {
      const e = (await settingsOf(h)).execution as { mode?: string; writtenScripts?: string } | undefined;
      return e?.mode === 'unattended' && e.writtenScripts === 'run' ? true : null;
    }, 10_000).catch(() => undefined);
    t.check('"everything without asking": mode and the bot\'s scripts saved', [((await settingsOf(h)).execution as { writtenScripts?: string } | undefined)?.writtenScripts, (await settingsOf(h)).execution?.mode], ['run', 'unattended']);
    await page.locator('#start-mode').selectOption('unattended-ask');
    await waitFor('the bot\'s scripts asked again', async () => (((await settingsOf(h)).execution as { writtenScripts?: string } | undefined)?.writtenScripts === 'ask' ? true : null), 10_000).catch(() => undefined);
    t.check('back to "except scripts the bot wrote": no dialog from an unattended mode, the scripts asked again', [await page.getByRole('alertdialog').count(), ((await settingsOf(h)).execution as { writtenScripts?: string } | undefined)?.writtenScripts], [0, 'ask']);
    // The bot's questions (2026-10-23): agreeing with what it proposes is confirmed too, and "Cancel" keeps asking.
    t.check('"Questions from the bot": "Ask me" by default', await page.locator('#questions').inputValue(), 'ask');
    await page.locator('#questions').selectOption('agree');
    const agreeing = page.getByRole('alertdialog');
    await agreeing.waitFor({ timeout: 5_000 });
    t.truthy('agreeing with what the bot proposes is confirmed first', ((await agreeing.textContent()) ?? '').includes(en['exec.questionsAgreeConfirm']!.split('.')[0]!), await agreeing.textContent());
    await agreeing.getByRole('button', { name: en['dialog.cancel']!, exact: true }).click();
    await agreeing.waitFor({ state: 'detached' });
    t.check('"Cancel": it still asks', [await page.locator('#questions').inputValue(), (await settingsOf(h)).execution?.questions === 'agree'], ['ask', false]);
    await page.locator('#questions').selectOption('agree');
    await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
    await waitFor('agreeing to be saved', async () => ((await settingsOf(h)).execution?.questions === 'agree' ? true : null), 10_000).catch(() => undefined);
    t.check('"OK": saved', (await settingsOf(h)).execution?.questions, 'agree');
    await page.locator('#isolation').selectOption('vm');
    const exec = await waitFor('the three choices to be saved', async () => {
      const e = (await settingsOf(h)).execution ?? {};
      return e.networkFetch === 'refuse' && e.mode === 'unattended' && e.isolation === 'vm' ? e : null;
    }, 15_000).catch(async () => (await settingsOf(h)).execution ?? {});
    t.check('raw.execution holds them', [exec.networkFetch, exec.mode, exec.isolation], ['refuse', 'unattended', 'vm']);
    await page.reload();
    await waitFor('the settings to load again', async () => !(await fetchSel.isDisabled()), 10_000);
    t.check('after a reload the selects show them', [await fetchSel.inputValue(), await page.locator('#start-mode').inputValue(), await page.locator('#isolation').inputValue()], ['refuse', 'unattended-ask', 'vm']);

    const minutes = page.locator('#max-minutes');
    await minutes.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('10');
    t.check('max minutes: select all and type 10 keeps 10 while focused', [await minutes.inputValue(), await page.evaluate(() => document.activeElement?.id)], ['10', 'max-minutes']);
    await page.keyboard.press('Tab');
    t.check('and 10 once left', await minutes.inputValue(), '10');
    await waitFor('max minutes to be saved', async () => (await settingsOf(h)).limits?.maxRunMinutes === 10, 10_000).catch(() => undefined);
    t.check('saved as 10', (await settingsOf(h)).limits?.maxRunMinutes, 10);

    const replyWait = page.locator('#reply-timeout');
    await replyWait.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('99999');
    await page.keyboard.press('Tab');
    t.check('the reply wait: 99999 becomes 10800 when left', await replyWait.inputValue(), '10800');
    await waitFor('the reply wait to be saved', async () => (await settingsOf(h)).copilot?.replyTimeoutSec === 10800, 10_000).catch(() => undefined);
    t.check('saved as 10800', (await settingsOf(h)).copilot?.replyTimeoutSec, 10800);

    // A subtask cut off, with two chats (2026-10-25): "Ask me", 2 and 15 at first; at most 3; the three kept in `limits`.
    t.check('"Retrying an interrupted subtask": Ask me, 2 and 15 at first', [await page.locator('#subtask-retry-mode').inputValue(), await page.locator('#subtask-retries').inputValue(), await page.locator('#subtask-retry-wait').inputValue()], ['ask', '2', '15']);
    await page.locator('#subtask-retry-mode').selectOption('fresh');
    const subRetries = page.locator('#subtask-retries');
    await subRetries.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('9');
    await page.keyboard.press('Tab');
    t.check('at most 3 technical retries: 9 becomes 3 when left', await subRetries.inputValue(), '3');
    const subWait = page.locator('#subtask-retry-wait');
    await subWait.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('30');
    await page.keyboard.press('Tab');
    const kept = await waitFor('the three to be saved', async () => {
      const l = (await settingsOf(h)).limits ?? {};
      return l.subtaskRetryMode === 'fresh' && l.subtaskRetries === 3 && l.subtaskRetryWaitSec === 30 ? l : null;
    }, 10_000).catch(async () => (await settingsOf(h)).limits ?? {});
    t.check('saved in limits', [kept.subtaskRetryMode, kept.subtaskRetries, kept.subtaskRetryWaitSec], ['fresh', 3, 30]);

    const retries = page.locator('#retry-blocked');
    await retries.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('3');
    // Straight to another page, inside the pause before the save.
    await page.locator('nav a[href="/system"]').click();
    await waitFor('the System page', async () => new URL(page.url()).pathname === '/system', 10_000);
    await waitFor('the retry count to be saved', async () => (await settingsOf(h)).limits?.retryBlockedInFreshChat === 3, 10_000).catch(() => undefined);
    const after = await settingsOf(h);
    t.check('a value typed just before leaving is saved (3)', after.limits?.retryBlockedInFreshChat, 3);
    t.check('the default model chosen meanwhile is still set', after.copilot?.defaultModel, 'Think deeper');
    t.check('and the choices above are still as made', [after.execution?.networkFetch, after.execution?.mode, after.execution?.isolation], ['refuse', 'unattended', 'vm']);
  });

  /*
   * The workbench's chat, like an IDE's (2026-10-17): written to, it works in the open folder on the branch it is
   * on, asking nothing about branches — the commands run there and show in the conversation with their output, the
   * summary and the changed files after them, the file opens in the editor; the next message goes on in the same
   * conversation; going back to before a message puts the folder as it was and takes the later messages out.
   */
  await scenario('the chat works in the open folder: commands in the conversation, the file opens, the next message goes on', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await page.goto(url('/'));
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.waitFor();
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'README.md' }).waitFor();
    t.truthy('the explorer shows the open folder\'s files, and the chat what it works on', ((await page.locator('.cs-welcome').textContent()) ?? '').includes(h.repo), await page.locator('.cs-welcome').textContent());
    // How commands run is Settings' alone (2026-10-23): the chat has no menu for it, and runs as Settings say (here without asking).
    t.check('no menu for how commands run under the chat', await page.locator('#cs-mode').count(), 0);
    // No model in Settings: the model is set by hand, the entry that replaced "Whatever the chat is on" (2026-10-17).
    const picker = page.getByRole('combobox', { name: en['chat.model']! });
    t.check('with no model in Settings the picker is on "Set the model by hand", its first entry', [(await picker.locator('option:checked').textContent())?.trim(), (await picker.locator('option').first().textContent())?.trim()], [en['chat.modelByHand'], en['chat.modelByHand']]);

    h.chat.script(reply.steps(write('hi.txt', 'hi')), reply.done('I wrote hi.txt holding the word hi and read it back to check it.'));
    await input.fill('Create hi.txt holding the word hi.');
    await input.press('Enter');
    const chat = page.locator('.cs-body');
    // Signed in, the run waits on the card at the top of the workbench while the model is chosen in the Copilot window.
    const banner = page.locator('.approval-banner');
    await banner.getByText(en['approval.manualTitle']!).waitFor({ timeout: 30_000 });
    t.check('signed in, it waits on the card at the top of the workbench, with nothing sent', h.chat.sent.length, 0);
    // One way on, not two that did the same (2026-10-19), and Stop.
    t.check('the card offers "Ready — continue" and "Stop", nothing else', await banner.locator('.approval').last().locator('button:not(.copy-btn)').allTextContents(), [en['approval.manualReady'], en['approval.modelStop']]);
    const modelCopied = await copiedFrom(page, banner.locator('.approval').last());
    t.truthy('"Copy all": what to do and what the picker shows', modelCopied.startsWith(`${en['approval.manualTitle']}\n\n`) && modelCopied.includes(en['approval.modelShown']!.split('{shown}')[0]!), modelCopied);
    h.chat.currentModel = 'GPT 5.6 Sol Think deeper';
    await banner.getByRole('button', { name: en['approval.manualReady']!, exact: true }).click();
    await chat.getByText('I wrote hi.txt holding the word hi').waitFor({ timeout: 30_000 });
    const thread = (await h.call<Array<{ id: string }>>('GET', '/chat/threads'))[0]!.id;
    t.check('"Ready" pressed, it ran on the model chosen by hand', (await h.call<{ modelInUse?: string }>('GET', `/sessions/${thread}`)).modelInUse, 'GPT 5.6 Sol Think deeper');
    t.check('it worked on main, the branch the folder is on, and committed nothing', [h.git('rev-parse', '--abbrev-ref', 'HEAD'), h.git('log', '--format=%s')], ['main', 'initial']);
    t.truthy('the model is chosen under the box, with a button to read the latest ones', (await page.getByRole('combobox', { name: en['chat.model']! }).count()) === 1 && (await page.getByRole('button', { name: en['chat.readModels']! }).count()) === 1);
    // The command's card comes with the task's story, read on a poll of its own: it can follow the summary by a moment.
    await chat.locator('.cs-cmd').first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.truthy('the message, its command and the summary are in the conversation', ((await chat.textContent()) ?? '').includes('Create hi.txt holding the word hi.') && (await chat.locator('.cs-cmd').count()) === 1 && ((await chat.locator('.cs-cmd').textContent()) ?? '').includes('Set-Content -Path hi.txt'), await chat.textContent());
    // Copy on a message (2026-10-19): the message itself on the clipboard, and the button says so.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    const copyMine = chat.locator('.cs-turn').first().getByRole('button', { name: en['chat.copyMessage']!, exact: true });
    await copyMine.click();
    t.check('"Copy" on your message: the message on the clipboard, and "Copied" on the button', [await page.evaluate(() => navigator.clipboard.readText()), ((await copyMine.textContent()) ?? '').trim()], ['Create hi.txt holding the word hi.', en['copy.copied']]);
    const copyCommand = chat.locator('.cs-cmd').first().getByRole('button', { name: en['chat.copyCommand']!, exact: true });
    await copyCommand.click();
    // A command that printed nothing is copied as the command alone, ready to paste into a terminal.
    t.check('and on a command that printed nothing: the command itself', await page.evaluate(() => navigator.clipboard.readText()), write('hi.txt', 'hi'));

    // The message's whole exchange with Copilot, as a file of its own (2026-10-18).
    const [exchangeFile] = await Promise.all([page.waitForEvent('download'), chat.locator('.cs-turn').first().getByRole('link', { name: en['chat.exchange']! }).click()]);
    const exchange = JSON.parse(readFileSync((await exchangeFile.path())!, 'utf8')) as { task: { message: string }; attempts: Array<{ entries: Array<{ kind: string; command?: string; exitCode?: number }> }> };
    t.check('"⤓ JSON" on the message saves its exchange: the message, and the command that ran with its exit code', [exchange.task.message, exchange.attempts[0]?.entries.filter((e) => e.kind === 'command').map((e) => [e.command, e.exitCode])], ['Create hi.txt holding the word hi.', [[write('hi.txt', 'hi'), 0]]]);
    t.truthy('named for its conversation and message', /^copilot-operator-exchange-.+-01-.+\.json$/.test(exchangeFile.suggestedFilename()), exchangeFile.suggestedFilename());
    await chat.getByRole('button', { name: /^hi\.txt/ }).click();
    const editor = page.locator('.wb-file-pane:not([hidden])');
    t.check('the changed file opens in the editor, as it is on disk', (await editorText(editor)).trim(), 'hi');
    await page.getByRole('button', { name: en['wb.refresh']!, exact: true }).first().click();
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'hi.txt' }).waitFor();
    t.truthy('and is in the explorer', true);

    let firstChat = '';
    firstChat = h.chat.sent.find((m) => m.contract === 'task')?.chatId ?? '';
    h.chat.script(
      (m) => {
        t.check('the next message goes into the same Copilot conversation', m.chatId, firstChat);
        return reply.steps(write('bye.txt', 'bye'));
      },
      reply.done('I wrote bye.txt holding the word bye and read it back to check it.'),
    );
    await input.fill('Now bye.txt holding bye.');
    await input.press('Enter');
    await chat.getByText('I wrote bye.txt holding the word bye').waitFor({ timeout: 30_000 });
    t.check('two messages in the conversation, both files in the folder', [await chat.locator('.cs-turn').count(), existsSync(join(h.repo, 'hi.txt')), existsSync(join(h.repo, 'bye.txt'))], [2, true, true]);
    const askedFor = (await h.call<Array<{ type: string }>>('GET', `/sessions/${thread}/events`)).filter((e) => e.type === 'model-help-asked').length;
    t.check('the model was asked for once: the second message, in the same conversation, was not held', askedFor, 1);
    t.check('and the conversation is in the list', await page.getByRole('combobox', { name: en['chat.thread']! }).locator('option').allTextContents(), [en['chat.newThread'], 'Create hi.txt holding the word hi.']);

    // Back to before the second message: its file gone, the message out of the conversation and back in the box.
    await chat.locator('.cs-turn').nth(1).getByRole('button', { name: en['chat.rewind']! }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
    await waitFor('the second message to be gone', async () => (await chat.locator('.cs-turn').count()) === 1, 10_000).catch(() => undefined);
    t.check('back to before it: one message left, its file gone, the first one\'s kept', [await chat.locator('.cs-turn').count(), existsSync(join(h.repo, 'bye.txt')), existsSync(join(h.repo, 'hi.txt'))], [1, false, true]);
    t.check('and the message is back in the box, to send again or change', await input.inputValue(), 'Now bye.txt holding bye.');

    // The panel under the editor shows this chat's commands; a new chat clears it (2026-10-19).
    const panelTab = (key: string) => page.getByRole('tablist', { name: en['wb.panel']! }).getByRole('tab', { name: en[key]! });
    const panelBody = page.locator('.wb-bottom-body');
    await panelTab('wb.terminal').click();
    await panelBody.getByText('Set-Content -Path hi.txt', { exact: false }).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.truthy('before: the terminal shows this chat\'s command', ((await panelBody.textContent()) ?? '').includes('Set-Content -Path hi.txt'), await panelBody.textContent());

    // "New chat", by its name (it was a bare "+"): an empty conversation, the one before kept in the list.
    const newChat = page.getByRole('button', { name: en['chat.newChat']!, exact: true });
    await newChat.click();
    await panelBody.getByText(en['wb.newChatTerminal']!).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const terminalNow = (await panelBody.textContent()) ?? '';
    await panelTab('wb.problems').click();
    const problemsNow = (await panelBody.textContent()) ?? '';
    t.check('"New chat" clears the terminal and the problems of the chat before', [terminalNow.includes(en['wb.newChatTerminal']!), terminalNow.includes('hi.txt'), problemsNow.includes(en['wb.newChatProblems']!)], [true, false, true]);
    await panelTab('wb.terminal').click();
    await page.locator('.cs-welcome').waitFor();
    const threadPicker = page.getByRole('combobox', { name: en['chat.thread']! });
    t.check('"New chat": a new, empty conversation, the one before still in the list', [await threadPicker.inputValue(), await chat.locator('.cs-turn').count(), (await threadPicker.locator('option').allTextContents()).includes('Create hi.txt holding the word hi.')], ['', 0, true]);
    t.check('and, already on a new one, it has nothing more to do', await newChat.isDisabled(), true);
  });

  /*
   * Live test 2026-11-23, the first message stopped on the model's card: under it, while its window opened and the card
   * waited, "Waiting for the message before it to finish" — with no message before it; stopped, "Waiting to start"
   * beside the note that it had stopped, which said Copilot would be told how it stopped (it had never seen it); the
   * terminal said "Reading…" for good. The next message then ran the stopped one, and showed nothing of it.
   */
  await scenario('a message stopped on the model card: said as starting, then as not sent; the next message runs, not it', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await page.goto(url('/'));
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.waitFor();
    const chat = page.locator('.cs-body');
    const banner = page.locator('.approval-banner');
    await input.fill('First, never sent.');
    await input.press('Enter');
    await banner.getByText(en['approval.manualTitle']!).waitFor({ timeout: 30_000 });
    const first = chat.locator('.cs-turn').first();
    await first.getByText(en['chat.starting']!).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const whileCard = (await first.textContent()) ?? '';
    t.check('while its window opens and the model is chosen: "starting", not "waiting for the message before it"', [whileCard.includes(en['chat.starting']!), whileCard.includes(en['chat.waitingTurn']!)], [true, false]);
    await banner.getByRole('button', { name: en['approval.modelStop']!, exact: true }).click();
    const carry = chat.locator('.cs-carry');
    await carry.waitFor({ timeout: 30_000 });
    await page.waitForTimeout(500);
    const stopped = (await first.textContent()) ?? '';
    t.check('stopped: no "Waiting to start" under it; the note says it was not sent, and Continue sends it', [stopped.includes(en['chat.queued']!), (await carry.textContent())?.includes(en['chat.notSentNote']!), (await carry.textContent())?.includes(en['chat.carryOnNote']!)], [false, true, false]);
    const panelBody = page.locator('.wb-bottom-body');
    await page.getByRole('tablist', { name: en['wb.panel']! }).getByRole('tab', { name: en['wb.terminal']! }).click();
    await panelBody.getByText(en['wb.noSteps']!).waitFor({ timeout: 20_000 }).catch(() => undefined);
    t.check('the terminal says it ran nothing, not "Reading…" for good', [((await panelBody.textContent()) ?? '').includes(en['wb.noSteps']!), ((await panelBody.textContent()) ?? '').includes(en['wb.loading']!)], [true, false]);

    // The next message: it runs, and the one never sent stays unsent.
    h.chat.script(reply.steps(write('second.txt', 'two')), reply.done('I wrote second.txt holding two and read it back to check it.'));
    await input.fill('Second, the one wanted.');
    await input.press('Enter');
    await banner.getByText(en['approval.manualTitle']!).waitFor({ timeout: 30_000 }).catch(() => undefined);
    h.chat.currentModel = 'GPT 5.6 Sol Think deeper';
    await banner.getByRole('button', { name: en['approval.manualReady']!, exact: true }).click().catch(() => undefined);
    await chat.getByText('I wrote second.txt holding two').waitFor({ timeout: 30_000 });
    const sentNow = h.chat.sent.map((m) => m.text);
    t.check('only the second went to Copilot', [sentNow.some((x) => x.includes('First, never sent.')), sentNow.some((x) => x.includes('Second, the one wanted.')), existsSync(join(h.repo, 'second.txt'))], [false, true, true]);
    await first.getByText('Never sent: the next message was written instead.').waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.truthy('and the first says it was never sent', ((await first.textContent()) ?? '').includes('Never sent: the next message was written instead.'), await first.textContent());
  });

  /*
   * The Git view (2026-10-19: "let the Commits button show Git as VS Code does"): the open folder's changes, each file
   * with its letter, opening its two versions side by side in the editor; and the branch's commits, each opening to
   * its files, which open the same way.
   */
  await scenario('the Git view: the changes and the commits, each file opening its two versions in the editor', {}, async (h, page, url) => {
    writeFileSync(join(h.repo, 'README.md'), '# fixture\nmore\n', 'utf8');
    writeFileSync(join(h.repo, 'new.txt'), 'brand new\n', 'utf8');
    await page.goto(url('/'));
    await page.getByRole('button', { name: en['wb.viewCommits']!, exact: true }).click();
    const side = page.locator('.wb-side');
    await side.getByRole('button', { name: new RegExp(`^${en['git.changes']!}`) }).waitFor();
    const rows = side.locator('.wb-git-files li');
    await rows.nth(1).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const listed = await rows.evaluateAll((els) => els.map((li) => [li.querySelector('.wb-row-name')?.textContent ?? '', li.querySelector('.wb-git-status')?.textContent ?? '']));
    t.check('the changes: the file changed (M) and the one git does not track (U)', listed, [['README.md', 'M'], ['new.txt', 'U']]);
    t.truthy('on the branch it is on', ((await side.locator('.wb-git-branch').textContent()) ?? '').includes('main'), await side.locator('.wb-git-branch').textContent());

    await rows.first().locator('.wb-row').click();
    const tab = page.getByRole('tablist', { name: en['wb.openTabs']! }).getByRole('tab', { name: `README.md (${en['git.workingTree']})` });
    await tab.waitFor();
    const editor = page.locator('.wb-gitdiff');
    await editor.locator('.diff-row').first().waitFor();
    const sides = await editor.locator('.diff-row').evaluateAll((trs) => trs.map((tr) => [tr.querySelector('.code.l')?.textContent ?? '', tr.querySelector('.code.r')?.textContent ?? '']));
    t.check('a changed file opens in the editor: as it was on the left, as it is on the right', sides, [['# fixture', '# fixture'], ['', 'more']]);

    const commits = side.locator('.wb-commits > li');
    t.check('the commits of the branch', await commits.locator('.wb-row-name').allTextContents(), ['initial']);
    await commits.first().getByRole('button', { name: /initial/ }).click();
    const files = commits.first().locator('.wb-git-files li');
    await files.first().waitFor();
    t.check('a commit opens to its files', await files.evaluateAll((els) => els.map((li) => [li.querySelector('.wb-row-name')?.textContent ?? '', li.querySelector('.wb-git-status')?.textContent ?? ''])), [['README.md', 'A']]);
    await files.first().getByRole('button').click();
    const short = h.git('rev-parse', '--short=7', 'HEAD');
    await page.getByRole('tablist', { name: en['wb.openTabs']! }).getByRole('tab', { name: `README.md (${short})` }).waitFor();
    await page.locator('.wb-gitdiff .diff-row').first().waitFor();
    t.check('and its file opens the same way: nothing before, the commit\'s version after', await page.locator('.wb-gitdiff .diff-row').evaluateAll((trs) => trs.map((tr) => [tr.querySelector('.code.l')?.textContent ?? '', tr.querySelector('.code.r')?.textContent ?? ''])), [['', '# fixture']]);
    t.check('reading it changed nothing in the repository', h.git('status', '--porcelain').split('\n').map((l) => l.trim()).sort(), ['?? new.txt', 'M README.md']);
  });

  /*
   * The operator's own commit and push from the Git view (operator, 2026-11-11: "add committing and pushing; a commit
   * may not go through, and the operator must be able to see why"; the project's hooks run "unless a hook was changed").
   * A file staged with its "+"; a commit the project's pre-commit stops, said why over the hook's own words, then made
   * "Without hooks"; a push of it; a hook that is not the project's own named, with nothing run until "Run them anyway".
   */
  await scenario('the Git view commits and pushes: a file staged, a hook\'s "no" shown with why, the push, a hook not the project\'s own asked about', {}, async (h, page, url) => {
    const remote = join(h.base, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    h.git('remote', 'add', 'origin', remote);
    h.git('push', '-q', '-u', 'origin', 'main');
    writeFileSync(join(h.repo, 'README.md'), '# fixture\nmore\n', 'utf8');
    writeFileSync(join(h.repo, 'new.txt'), 'brand new\n', 'utf8');
    // The project's own pre-commit, in .git: it runs without asking, and says no.
    writeFileSync(join(h.repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "lint: README.md has a trailing space" >&2\nexit 1\n', 'utf8');
    await page.goto(url('/'));
    await page.getByRole('button', { name: en['wb.viewCommits']!, exact: true }).click();
    const side = page.locator('.wb-side');
    await side.getByRole('button', { name: new RegExp(`^${en['git.changes']!}`) }).waitFor();
    await side.getByRole('button', { name: en['git.stageFile']!.replace('{path}', 'new.txt'), exact: true }).click();
    await side.getByRole('button', { name: new RegExp(`^${en['git.staged']!}`) }).waitFor();
    const listOf = async (title: string): Promise<string[]> =>
      await side.locator('.wb-git-section').filter({ has: page.getByRole('button', { name: new RegExp(`^${title}`) }) }).locator('.wb-git-files li .wb-row-name').allTextContents();
    t.check('"+" stages the file: staged, the other change left', [await listOf(en['git.staged']!), await listOf(en['git.changes']!)], [['new.txt'], ['README.md']]);

    const commitButton = side.locator('.wb-git-buttons button.primary');
    t.truthy('"Commit" waits for a message', await commitButton.isDisabled(), await commitButton.getAttribute('title'));
    await side.getByRole('textbox', { name: en['git.message']!, exact: true }).fill('Add new.txt');
    t.check('"Commit", with how many files', [(await commitButton.evaluate((b) => { const c = b.cloneNode(true) as HTMLElement; c.querySelector('.wb-badge')?.remove(); return c.textContent ?? ''; })).replace(/\s+/g, ' ').trim(), await commitButton.locator('.wb-badge').textContent()], [`✓ ${en['git.commit']}`, '1']);
    await commitButton.click();
    const result = side.locator('.wb-git-op');
    await side.locator('.wb-git-op.s-failed').waitFor({ timeout: 20_000 });
    t.check('the hook said no: "did not go through", why in a sentence, and the hook\'s own words, open', [
      (await result.locator('.wb-git-op-head strong').textContent())?.trim(),
      (await result.locator('.wb-git-why').first().textContent())?.trim(),
      ((await result.locator('.wb-git-output pre').textContent()) ?? '').includes('lint: README.md has a trailing space'),
      await result.locator('.wb-git-output').evaluate((d) => (d as HTMLDetailsElement).open),
    ], [en['git.op.commitFailed'], en['git.why.hook'], true, true]);
    t.check('nothing was committed', h.git('log', '-1', '--format=%s'), 'initial');
    await result.getByRole('button', { name: en['git.hooks.skip']!, exact: true }).click();
    await side.locator('.wb-git-op.s-done').waitFor({ timeout: 20_000 });
    t.check('"Without hooks": committed, said so; the message box emptied; the other change left', [
      ((await result.locator('.wb-git-op-head strong').textContent()) ?? '').startsWith('Committed '),
      h.git('log', '-1', '--format=%s'),
      h.git('show', '--name-only', '--format=', 'HEAD'),
      await side.getByRole('textbox', { name: en['git.message']!, exact: true }).inputValue(),
      h.git('status', '--porcelain'),
    ], [true, 'Add new.txt', 'new.txt', '', 'M README.md']);

    const pushButton = side.locator('.wb-git-buttons button').filter({ hasText: en['git.push']!.replace(' ↑{n}', '') });
    await waitFor('the push to say what goes', async () => (((await pushButton.textContent()) ?? '').includes('↑1') ? true : null), 10_000).catch(() => undefined);
    t.check('"Push ↑1": one commit to go', ((await pushButton.textContent()) ?? '').trim(), en['git.push']!.replace('{n}', '1'));
    await pushButton.click();
    await side.locator('.wb-git-op.s-done').filter({ hasText: en['git.op.pushed']!.replace('{target}', 'origin/main') }).waitFor({ timeout: 30_000 });
    t.check('pushed: the remote has it', execFileSync('git', ['-C', remote, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), h.git('rev-parse', 'HEAD'));

    // A hooks folder in the project, its hook not committed: named with why, nothing run or committed until the operator says.
    rmSync(join(h.repo, '.git', 'hooks', 'pre-commit'));
    const mark = join(h.base, 'hook-ran.txt').replace(/\\/g, '/');
    mkdirSync(join(h.repo, '.githooks'), { recursive: true });
    writeFileSync(join(h.repo, '.githooks', 'pre-commit'), `#!/bin/sh\necho ran > "${mark}"\n`, 'utf8');
    h.git('config', 'core.hooksPath', '.githooks');
    await side.getByRole('textbox', { name: en['git.message']!, exact: true }).fill('Update README');
    await waitFor('"Commit all"', async () => (((await commitButton.textContent()) ?? '').includes(en['git.commitAll']!) ? true : null), 10_000).catch(() => undefined);
    t.truthy('nothing staged: "Commit all"', ((await commitButton.textContent()) ?? '').includes(en['git.commitAll']!), await commitButton.textContent());
    await commitButton.click();
    await side.locator('.wb-git-op.s-hooks').waitFor({ timeout: 20_000 });
    t.check('asked: the hook named, with why; nothing run, staged or committed', [
      ((await result.locator('.wb-git-hooks li').first().textContent()) ?? '').replace(/\s+/g, ' ').trim(),
      existsSync(mark),
      h.git('log', '-1', '--format=%s'),
    ], [`.githooks/pre-commit — ${en['git.hookWhy.not-committed']} ${en['git.hooks.open']}`, false, 'Add new.txt']);
    await result.getByRole('button', { name: en['git.hooks.trust']!, exact: true }).click();
    await side.locator('.wb-git-op.s-done').waitFor({ timeout: 20_000 });
    t.check('"Run them anyway": the hook ran, everything committed', [existsSync(mark), h.git('log', '-1', '--format=%s'), h.git('status', '--porcelain')], [true, 'Update README', '']);
  });

  /*
   * A preview tab, as VS Code opens a file from Source Control (operator, 2026-10-29: "it opens to be looked at, its
   * tab's name in italics; a double click on the tab turns it from italics to normal and shows it in the file system on
   * the left"): one preview at a time, the next file from Git in its place; a double click keeps it and shows the file.
   */
  await scenario('the Git view opens a file as a preview: in italics, replaced by the next, kept and shown in Files by a double click on its tab', {}, async (h, page, url) => {
    mkdirSync(join(h.repo, 'src', 'deep'), { recursive: true });
    writeFileSync(join(h.repo, 'src', 'deep', 'one.ts'), 'export const one = 1;\n', 'utf8');
    writeFileSync(join(h.repo, 'gone.txt'), 'soon gone\n', 'utf8');
    h.git('add', '.');
    h.git('-c', 'user.name=op', '-c', 'user.email=op@example.com', 'commit', '-q', '-m', 'deep');
    writeFileSync(join(h.repo, 'src', 'deep', 'one.ts'), 'export const one = 2;\n', 'utf8');
    writeFileSync(join(h.repo, 'README.md'), '# fixture\nmore\n', 'utf8');
    h.git('rm', '-q', 'gone.txt');
    await page.goto(url('/'));
    const gitButton = page.getByRole('button', { name: en['wb.viewCommits']!, exact: true });
    await gitButton.click();
    const side = page.locator('.wb-side');
    const row = (name: string): Locator => side.locator('.wb-git-files li').filter({ hasText: name }).first().locator('.wb-row');
    await row('one.ts').waitFor({ timeout: 10_000 });
    const tabs = page.getByRole('tablist', { name: en['wb.openTabs']! }).locator('.wb-tab');
    const look = async (): Promise<Array<[string, boolean, string]>> =>
      await tabs.evaluateAll((els) => els.map((el) => [el.querySelector('.wb-tab-label')?.textContent ?? '', el.classList.contains('preview'), getComputedStyle(el.querySelector('.wb-tab-label')!).fontStyle]));
    const readme = `README.md (${en['git.workingTree']})`;
    const one = `one.ts (${en['git.workingTree']})`;

    await row('README.md').click();
    await tabs.first().waitFor();
    t.check('a file from Git opens as a preview: its name in italics', await look(), [[readme, true, 'italic']]);
    t.truthy('its tooltip says what a double click does', ((await tabs.first().getByRole('tab').getAttribute('title')) ?? '').includes(en['wb.previewHint']!), await tabs.first().getByRole('tab').getAttribute('title'));
    await row('one.ts').click();
    await tabs.filter({ hasText: 'one.ts' }).waitFor();
    t.check('the next file from Git takes its place: still one tab, a preview', await look(), [[one, true, 'italic']]);

    await tabs.first().getByRole('tab').dblclick();
    const shown = side.locator('.wb-tree-list [data-path="src/deep/one.ts"]');
    await shown.waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.check('a double click on the tab keeps it: its name upright', await look(), [[one, false, 'normal']]);
    t.check(
      'and shows the file among the files: the Files view on, its folders opened, its row marked and in view',
      [await page.getByRole('button', { name: en['wb.viewFiles']!, exact: true }).getAttribute('aria-pressed'), await shown.count(), await shown.evaluate((el) => el.classList.contains('sel')).catch(() => false), await shown.isVisible().catch(() => false)],
      ['true', 1, true, true],
    );

    await gitButton.click();
    await row('README.md').click();
    await tabs.nth(1).waitFor();
    t.check('the kept tab stays; the next file from Git opens a preview beside it', await look(), [[one, false, 'normal'], [readme, true, 'italic']]);
    await row('README.md').dblclick();
    await waitFor('README.md to be kept', async () => ((await look())[1]?.[1] === false ? true : null), 5_000).catch(() => undefined);
    t.check('a double click on the file opens it to stay', await look(), [[one, false, 'normal'], [readme, false, 'normal']]);

    await row('gone.txt').click();
    await tabs.nth(2).waitFor();
    await tabs.nth(2).getByRole('tab').dblclick();
    const note = side.getByRole('status').filter({ hasText: 'gone.txt' });
    await note.waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.check('a file the folder no longer has: kept, and said so among the files', [(await look())[2]?.[1], await note.textContent().catch(() => '')], [false, en['wb.revealGone']!.replace('{name}', 'gone.txt')]);

    await page.keyboard.press('Control+K');
    t.check('the palette has the double click\'s command for the open tab', await page.getByRole('option', { name: en['wb.cmdKeepTab']! }).count().catch(() => 0), 1);
    await page.keyboard.press('Escape');
    t.check('looking changed nothing in the repository', h.git('status', '--porcelain').split('\n').map((l) => l.trim()).sort(), ['D  gone.txt', 'M README.md', 'M src/deep/one.ts']);
  });

  /*
   * The same preview for the files, the search and Go to File (operator, 2026-10-29: "do it for Files, the search and
   * Ctrl+P too"): one click opens a preview in the one place there is for it, a double click opens to stay.
   */
  await scenario('the files, the search and Go to File open a preview too; a double click opens to stay', {}, async (h, page, url) => {
    mkdirSync(join(h.repo, 'src', 'deep'), { recursive: true });
    writeFileSync(join(h.repo, 'a.txt'), 'alpha needle\n', 'utf8');
    writeFileSync(join(h.repo, 'b.txt'), 'beta\n', 'utf8');
    writeFileSync(join(h.repo, 'src', 'deep', 'c.ts'), 'export const c = 3;\n', 'utf8');
    await page.goto(url('/'));
    const tree = page.getByRole('tree', { name: en['wb.files']! });
    await tree.getByRole('button', { name: 'a.txt' }).waitFor();
    const tabs = page.getByRole('tablist', { name: en['wb.openTabs']! }).locator('.wb-tab');
    const look = async (): Promise<Array<[string, boolean]>> => await tabs.evaluateAll((els) => els.map((el) => [el.querySelector('.wb-tab-label')?.textContent ?? '', el.classList.contains('preview')]));
    const settle = async (what: string, want: Array<[string, boolean]>): Promise<Array<[string, boolean]>> => {
      await waitFor(what, async () => (JSON.stringify(await look()) === JSON.stringify(want) ? true : null), 5_000).catch(() => undefined);
      return await look();
    };

    await tree.getByRole('button', { name: 'a.txt' }).click();
    t.check('a file of the tree opens as a preview', await settle('a.txt as a preview', [['a.txt', true]]), [['a.txt', true]]);
    await tree.getByRole('button', { name: 'b.txt' }).click();
    t.check('the next one takes its place', await settle('b.txt in its place', [['b.txt', true]]), [['b.txt', true]]);
    await tree.getByRole('button', { name: 'b.txt' }).dblclick();
    t.check('a double click on its row opens it to stay', await settle('b.txt kept', [['b.txt', false]]), [['b.txt', false]]);
    await tree.getByRole('button', { name: 'a.txt' }).click();
    t.check('and the next file opens a preview beside it', await settle('a.txt beside it', [['b.txt', false], ['a.txt', true]]), [['b.txt', false], ['a.txt', true]]);

    await page.keyboard.press('Control+p');
    const quick = page.getByRole('dialog', { name: en['quick.label']! });
    await quick.waitFor();
    await quick.getByRole('combobox').fill('c.ts');
    await quick.getByRole('option').first().waitFor();
    await quick.getByRole('combobox').press('Enter');
    t.check('Go to File (Ctrl+P): a preview, in the place of the one there was', await settle('c.ts as the preview', [['b.txt', false], ['c.ts', true]]), [['b.txt', false], ['c.ts', true]]);

    await page.keyboard.press('Control+Shift+f');
    const box = page.getByRole('textbox', { name: en['search.input']!, exact: true });
    await box.fill('needle');
    const hit = page.locator('.sv-match').first();
    await hit.waitFor({ timeout: 10_000 });
    await hit.click();
    t.check('a search result: a preview, in the place of the one there was', await settle('a.txt as the preview', [['b.txt', false], ['a.txt', true]]), [['b.txt', false], ['a.txt', true]]);
    await hit.dblclick();
    t.check('a double click on the result opens it to stay', await settle('a.txt kept', [['b.txt', false], ['a.txt', false]]), [['b.txt', false], ['a.txt', false]]);
  });

  /*
   * "On this branch" (operator, 2026-10-22: "show all the files changed on this branch, as a pull request does, not
   * only the ones not committed; and of them, which are not committed yet"): against main, the branch's files committed
   * and not, a dot on the ones not committed, a filter, a file opening as the pull request shows it, the branch's
   * commits marked with a line where it began; another base chosen and kept.
   */
  await scenario('the Git view, "On this branch": every file the branch changed as a pull request shows it, the ones not committed marked', {}, async (h, page, url) => {
    const initial = h.git('rev-parse', '--short=7', 'HEAD');
    h.git('checkout', '-q', '-b', 'feature');
    writeFileSync(join(h.repo, 'feat.txt'), 'a\n', 'utf8');
    h.git('add', 'feat.txt');
    h.git('-c', 'user.name=op', '-c', 'user.email=op@example.com', 'commit', '-q', '-m', 'feature work');
    h.git('branch', 'other');
    writeFileSync(join(h.repo, 'feat.txt'), 'a\nb\n', 'utf8');
    writeFileSync(join(h.repo, 'loose.txt'), 'loose\n', 'utf8');
    await page.goto(url('/'));
    await page.getByRole('button', { name: en['wb.viewCommits']!, exact: true }).click();
    const side = page.locator('.wb-side');
    const branch = side.locator('.wb-branch');
    await branch.locator('.wb-git-files li').nth(1).waitFor({ timeout: 15_000 });
    const rows = async (): Promise<string[][]> =>
      await branch.locator('.wb-git-files li').evaluateAll((els) => els.map((li) => [li.querySelector('.wb-row-name')?.textContent ?? '', li.querySelector('.wb-git-status')?.textContent ?? '', li.querySelector('.wb-uncommitted')?.className ?? '']));
    t.check(
      'against main: the branch\'s files, committed and not, a dot on the ones not committed',
      [await side.locator('#wb-branch-base').inputValue(), await branch.locator('.wb-branch-counts > span').allTextContents(), await rows()],
      ['main', [en['git.branchCounts']!.replace('{ahead}', '1').replace('{behind}', '0'), `${en['git.branchFiles']!.replace('{files}', '2')} · +3 −0`], [['feat.txt', 'A', 'wb-uncommitted u-changes'], ['loose.txt', 'A', 'wb-uncommitted u-untracked']]],
    );
    const filter = branch.getByRole('tablist', { name: en['git.filter']! });
    await filter.getByRole('tab', { name: en['git.filterCommitted']!.replace('{n}', '1') }).click();
    t.check('"Committed": the one in a commit of the branch', (await rows()).map((r) => r[0]), ['feat.txt']);
    await filter.getByRole('tab', { name: en['git.filterUncommitted']!.replace('{n}', '2') }).click();
    t.check('"Not committed": the two with something not committed', (await rows()).map((r) => r[0]), ['feat.txt', 'loose.txt']);
    await filter.getByRole('tab', { name: en['git.filterAll']!.replace('{n}', '2') }).click();

    await branch.locator('.wb-git-files li').first().getByRole('button').click();
    await page.getByRole('tablist', { name: en['wb.openTabs']! }).getByRole('tab', { name: 'feat.txt (⎇ main)' }).waitFor();
    await page.locator('.wb-gitdiff .diff-row').first().waitFor();
    t.check(
      'a file opens as the pull request shows it: nothing where the branch began, all of it as it is now',
      await page.locator('.wb-gitdiff .diff-row').evaluateAll((trs) => trs.map((tr) => [tr.querySelector('.code.l')?.textContent ?? '', tr.querySelector('.code.r')?.textContent ?? ''])),
      [['', 'a'], ['', 'b']],
    );
    const commits = side.locator('.wb-commits > li');
    t.check(
      'the branch\'s own commit marked, and a line where it left main',
      [await commits.evaluateAll((lis) => lis.map((li) => [li.querySelector('.wb-row-name')?.textContent ?? '', li.classList.contains('on-branch')])), ((await side.locator('.wb-branch-start').textContent()) ?? '').trim()],
      [[['feature work', true], ['initial', false]], en['git.branchStart']!.replace('{base}', 'main').replace('{sha}', initial)],
    );

    await side.locator('#wb-branch-base').selectOption('other');
    const against = en['git.branchCounts']!.replace('{ahead}', '0').replace('{behind}', '0');
    await waitFor('the counts against "other"', async () => (await branch.locator('.wb-branch-ahead').textContent()) === against, 10_000).catch(() => undefined);
    t.check('against another branch: only what is not committed is new to it', await branch.locator('.wb-branch-counts > span').allTextContents(), [against, `${en['git.branchFiles']!.replace('{files}', '2')} · +2 −0`]);
    await page.reload();
    await page.getByRole('button', { name: en['wb.viewCommits']!, exact: true }).click();
    await side.locator('#wb-branch-base').waitFor();
    await waitFor('the base to be read', async () => (await side.locator('#wb-branch-base').inputValue()) === 'other', 10_000).catch(() => undefined);
    t.check('the base chosen is kept for the folder', await side.locator('#wb-branch-base').inputValue(), 'other');
    t.check('reading it changed nothing in the repository', h.git('status', '--porcelain').split('\n').map((l) => l.trim()).sort(), ['?? loose.txt', 'M feat.txt']);
  });

  /*
   * Two numbers on the Git button (operator, 2026-10-27: "two counters stuck to the Git button: one the changed files
   * not committed, the other all the files changed on this branch"): above, the files not committed; below, every file
   * "On this branch" lists, against the branch it is compared with; neither shown at 0; another base chosen in the
   * view moves the second at once.
   */
  await scenario('the Git button: the files not committed above, the files on this branch below, as the Git view counts them', {}, async (h, page, url) => {
    const counted = page.waitForResponse((r) => r.url().includes('/api/workspace/git/counts'));
    await page.goto(url('/'));
    await counted;
    await page.waitForTimeout(300);
    const gitButton = page.getByRole('button', { name: en['wb.viewCommits']!, exact: true });
    const numbers = async (): Promise<string[][]> => [await gitButton.locator('.wb-act-badge.uncommitted').allTextContents(), await gitButton.locator('.wb-act-badge.branch').allTextContents()];
    t.check('a clean main with no other branch: no number on the button', [await numbers(), await gitButton.getAttribute('title')], [[[], []], en['wb.viewCommits']]);

    const commit = (m: string): string => h.git('-c', 'user.name=op', '-c', 'user.email=op@example.com', 'commit', '-q', '-m', m);
    h.git('checkout', '-q', '-b', 'feature');
    writeFileSync(join(h.repo, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(join(h.repo, 'b.txt'), 'b\n', 'utf8');
    h.git('add', '-A');
    commit('feature work');
    h.git('branch', 'other');
    writeFileSync(join(h.repo, 'a.txt'), 'a\nmore\n', 'utf8');
    writeFileSync(join(h.repo, 'c.txt'), 'c\n', 'utf8');
    await waitFor('the numbers to be read again', async () => (JSON.stringify(await numbers()) === JSON.stringify([['2'], ['3']]) ? true : null), 15_000).catch(() => undefined);
    const uncommittedSaid = en['git.badgeUncommitted']!.replace('{n}', '2');
    const branchSaid = en['git.badgeBranch']!.replace('{n}', '3').replace('{base}', 'main');
    t.check(
      'two files not committed (one changed, one new), three on the branch against main; the button says which is which',
      [await numbers(), await gitButton.getAttribute('title'), ((await page.locator(`#${(await gitButton.getAttribute('aria-describedby'))!}`).textContent()) ?? '').trim()],
      [[['2'], ['3']], `${en['wb.viewCommits']} · ${uncommittedSaid} · ${branchSaid}`, `${uncommittedSaid} · ${branchSaid}`],
    );
    const [act, bar, icon, above, below] = await Promise.all([gitButton.boundingBox(), page.locator('.wb-activity').boundingBox(), gitButton.locator('svg').boundingBox(), gitButton.locator('.wb-act-badge.uncommitted').boundingBox(), gitButton.locator('.wb-act-badge.branch').boundingBox()]);
    // The icon's line runs down its middle; a number covering it would hide what the button is.
    const stem = icon!.x + icon!.width / 2 + 1;
    t.check(
      'stuck to the button, on its right, clear of the icon\'s line: not committed above, the branch below, inside the bar',
      [above!.y + above!.height <= below!.y, above!.y >= act!.y - 1, below!.y + below!.height <= act!.y + act!.height + 1, above!.x >= stem, below!.x >= stem, Math.max(above!.x + above!.width, below!.x + below!.width) <= bar!.x + bar!.width],
      [true, true, true, true, true, true],
    );

    await gitButton.click();
    const branch = page.locator('.wb-side .wb-branch');
    const filter = branch.getByRole('tablist', { name: en['git.filter']! });
    await filter.waitFor({ timeout: 15_000 });
    t.check('the Git view counts the same', await filter.getByRole('tab').allTextContents(), [en['git.filterAll']!.replace('{n}', '3'), en['git.filterCommitted']!.replace('{n}', '2'), en['git.filterUncommitted']!.replace('{n}', '2')]);
    await page.locator('#wb-branch-base').selectOption('other');
    await waitFor('the branch number against "other"', async () => (JSON.stringify(await numbers()) === JSON.stringify([['2'], ['2']]) ? true : null), 4_000).catch(() => undefined);
    t.check('another base chosen in the view: the branch number follows it at once', [await numbers(), (await gitButton.getAttribute('title'))?.includes(en['git.badgeBranch']!.replace('{n}', '2').replace('{base}', 'other'))], [[['2'], ['2']], true]);

    h.git('add', '-A');
    commit('more');
    await waitFor('the numbers after the commit', async () => (JSON.stringify(await numbers()) === JSON.stringify([[], ['2']]) ? true : null), 15_000).catch(() => undefined);
    t.check('all committed: no number above; the branch still has its two against "other"', await numbers(), [[], ['2']]);
  });

  /*
   * The conversation open in the chat is forgotten only when the API no longer has it (2026-10-20). Any failed read
   * forgot it: the page reloaded while its first read was out, or the bot was restarting, and the chat came back on a
   * new conversation — the checks that open one through this browser's storage and reload failed on it.
   */
  await scenario('the open conversation outlives a read that failed; only one the API does not have is forgotten', {}, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Keep me open.', model: 'Think deeper' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    let failed = 0;
    const route = `**/api/sessions/${threadId}`;
    await page.route(route, async (r) => {
      if (r.request().method() === 'GET' && failed < 2) {
        failed += 1;
        await r.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"the bot is restarting"}' });
      } else await r.fallback();
    });
    await page.reload();
    await waitFor('the reads to fail', async () => failed >= 2, 10_000).catch(() => undefined);
    t.check('two reads failed on the way', failed, 2);
    t.check('the conversation is still the one kept in this browser', await page.evaluate(() => localStorage.getItem('cop.chat.thread')), threadId);
    await page.locator('.cs-turn').first().waitFor({ timeout: 15_000 });
    t.check('and the next read opens it', await page.locator('#cs-thread').inputValue(), threadId);
    await page.unroute(route);
    await page.evaluate(() => localStorage.setItem('cop.chat.thread', '20200101-000000-gone'));
    await page.reload();
    await waitFor('the unknown conversation to be forgotten', async () => (await page.evaluate(() => localStorage.getItem('cop.chat.thread'))) === null, 10_000).catch(() => undefined);
    t.check('one the API does not have (404) is forgotten, and the chat is on a new conversation', [await page.evaluate(() => localStorage.getItem('cop.chat.thread')), await page.locator('#cs-thread').inputValue()], [null, '']);
  });

  /*
   * A long message of the operator's folds to its first three lines, fading out, with an arrow that opens it and
   * closes it again; a short one shows as it is (2026-10-19). "Copy" copies all of it, folded or not.
   */
  await scenario('a long message in the chat folds to three lines, and the arrow opens it', {}, async (h, page, url) => {
    const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long instruction for the chat.`).join('\n');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: long, model: 'Think deeper' });
    await h.call('POST', '/chat', { text: 'Short one.', threadId });
    await page.goto(url('/'));
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const turns = page.locator('.cs-turn');
    await turns.nth(1).waitFor();
    const first = turns.first();
    const fold = first.locator('.cs-fold');
    await first.getByRole('button', { name: en['chat.foldOpen']!, exact: true }).waitFor();
    const shut = await fold.evaluate((el) => ({ shown: el.clientHeight, whole: el.scrollHeight, line: parseFloat(getComputedStyle(el).lineHeight) }));
    t.truthy('folded: about three lines of twelve shown, blurring out', shut.shown <= shut.line * 3 + 2 && shut.whole > shut.shown * 2 && (await first.locator('.cs-fold-blur').count()) === 1, shut);
    await first.getByRole('button', { name: en['chat.foldOpen']!, exact: true }).click();
    const opened = await fold.evaluate((el) => ({ shown: el.clientHeight, whole: el.scrollHeight }));
    const close = first.getByRole('button', { name: en['chat.foldClose']!, exact: true });
    t.truthy('the arrow opens it whole', opened.shown >= opened.whole - 1 && (await close.getAttribute('aria-expanded')) === 'true' && (await first.locator('.cs-fold-blur').count()) === 0, opened);
    await close.click();
    t.check('and folds it again', await first.getByRole('button', { name: en['chat.foldOpen']!, exact: true }).getAttribute('aria-expanded'), 'false');
    t.check('a short message: no arrow, nothing hidden', [await turns.nth(1).locator('.cs-fold-toggle').count(), await turns.nth(1).locator('.cs-fold.folded').count()], [0, 0]);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await first.getByRole('button', { name: en['chat.copyMessage']!, exact: true }).click();
    // The Windows clipboard hands the lines back with CRLF; the text is what counts.
    t.check('folded, "Copy" still copies all of it', (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), long);
  });

  /*
   * Kerrigan with a skill (operator, 2026-10-26: "a second Skill drop-down beside Kerrigan's; chosen in either, it
   * changes in the other; the skill, when chosen, goes with Kerrigan's text"): the two choices are one, both ways, and
   * what is copied or saved carries the skill, its instructions whole; a message sent with it lets it go in both.
   */
  await scenario('Kerrigan with a skill: the Skill beside her and the chat\'s change together, and her text carries it', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Think deeper' } }, async (h, page, url) => {
    await h.call('PUT', '/skills', { skills: [{ name: 'new-test', description: 'Adding an automated test', text: 'Tests live in tests/e2e, one file per page.', projectDir: '' }] });
    await page.goto(url('/'));
    const beside = page.locator('#kerrigan-skill');
    const chat = page.locator('#cs-skill');
    await beside.waitFor();
    await chat.waitFor();
    // Its name, the list and its ⓘ on one line, the ⓘ to the right of the list, as Kerrigan's is of her button (2026-10-27).
    const box = async (l: ReturnType<typeof page.locator>) => (await l.boundingBox())!;
    const [list, skillInfo, skillName, her, herInfo] = await Promise.all([box(beside), box(page.locator('.kerrigan-skill .info-btn')), box(page.locator('.kerrigan-skill label')), box(page.getByRole('button', { name: en['kerrigan.button']!, exact: true })), box(page.locator('.kerrigan > .row > .info-btn'))]);
    const middle = (b: { y: number; height: number }): number => Math.round(b.y + b.height / 2);
    t.check('the Skill\'s ⓘ to the right of its list and on its line, its name to the left, as Kerrigan\'s ⓘ is to hers', [skillInfo.x >= list.x + list.width, Math.abs(middle(skillInfo) - middle(list)) <= 3, skillName.x + skillName.width <= list.x, Math.abs(middle(skillName) - middle(list)) <= 3, herInfo.x >= her.x + her.width, Math.abs(middle(herInfo) - middle(her)) <= 3], [true, true, true, true, true, true]);
    t.check('beside Kerrigan, as under the chat\'s box: none, or /new-test', [await beside.locator('option').allTextContents(), await chat.locator('option').allTextContents(), await beside.inputValue(), await chat.inputValue()], [[en['chat.skillNone'], '/new-test'], [en['chat.skillNone'], '/new-test'], '', '']);
    await beside.selectOption('new-test');
    t.check('chosen beside Kerrigan: chosen in the chat too', await chat.inputValue(), 'new-test');
    await chat.selectOption('');
    t.check('none in the chat: none beside Kerrigan', await beside.inputValue(), '');
    await chat.selectOption('new-test');
    t.check('chosen in the chat: chosen beside Kerrigan', await beside.inputValue(), 'new-test');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    const kerrigan = page.getByRole('button', { name: en['kerrigan.button']!, exact: true });
    await kerrigan.click();
    await page.getByRole('menu', { name: en['kerrigan.menu']! }).getByRole('menuitem', { name: en['kerrigan.copy']! }).click();
    await page.locator('.kerrigan [role="status"]').waitFor({ timeout: 10_000 });
    const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    t.truthy('copied: her text with the skill, its instructions whole', copied.includes('## The skill chosen: `/new-test`') && copied.includes('Tests live in tests/e2e, one file per page.'), copied.slice(copied.indexOf('## The skill chosen'), copied.indexOf('## The skill chosen') + 400));
    await kerrigan.click();
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('menu').getByRole('menuitem', { name: en['kerrigan.save']! }).click()]);
    t.check('saved: a file named for the skill', file.suggestedFilename(), 'kerrigan-copilot-operator.new-test.en.md');
    // A message sent with it lets it go, in both.
    h.chat.script(reply.done('I looked at the folder: it holds README.md and nothing else the message names.'));
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Say what is in the folder.');
    await input.press('Enter');
    await waitFor('the choice to be let go', async () => ((await beside.inputValue()) === '' ? true : null), 10_000).catch(() => undefined);
    t.check('sent with it: none chosen any more, beside Kerrigan and in the chat', [await beside.inputValue(), await chat.inputValue()], ['', '']);
    await page.locator('.cs-end').first().waitFor({ timeout: 30_000 });
  });

  /*
   * "New branch from main" (operator, 2026-10-26): beside the skills; its window fetches the remote's main and says
   * what the branch starts from; changes that cannot be taken across are said, and putting them aside is chosen; made,
   * the folder is on the new branch, the work kept, and the next message starts a new conversation.
   */
  await scenario('"New branch from main": the window, a change that cannot come along put aside, the branch made', {}, async (h, page, url) => {
    const remote = join(h.base, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    h.git('remote', 'add', 'origin', remote);
    h.git('push', '-q', '-u', 'origin', 'main');
    // Somebody else moves the remote's main on, changing README.md.
    const other = join(h.base, 'other');
    execFileSync('git', ['clone', '-q', '--config', 'core.autocrlf=false', remote, other], { stdio: 'ignore' });
    writeFileSync(join(other, 'README.md'), 'moved on by the team\n');
    execFileSync('git', ['-C', other, '-c', 'user.name=Team', '-c', 'user.email=team@example.com', 'commit', '-q', '-am', 'the team moved main on']);
    execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'main']);
    const theirs = execFileSync('git', ['-C', other, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    // And here, the same file changed and not committed, with a new file.
    writeFileSync(join(h.repo, 'README.md'), 'mine, not committed\n');
    writeFileSync(join(h.repo, 'notes.txt'), 'my notes\n');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'An earlier conversation.', model: 'Think deeper' });
    await page.goto(url('/'));
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const open = page.getByRole('button', { name: en['nb.button']!, exact: true });
    await open.waitFor();
    t.truthy('beside the skills, under the chat\'s box', (await page.locator('.cs-skills .cs-new-branch').count()) === 1, await page.locator('.cs-skills').textContent());
    await open.click();
    const box = page.getByRole('dialog', { name: en['nb.title']! });
    await box.waitFor();
    await box.locator('#nb-name').waitFor({ timeout: 30_000 });
    t.check('read: what it starts from, the branch now, a free name, what is not committed', [
      ((await box.locator('.nb-from').textContent()) ?? '').includes(en['nb.from']!.replace('{target}', 'origin/main').replace('{commit}', theirs.slice(0, 8))),
      ((await box.textContent()) ?? '').includes(en['nb.now']!.replace('{branch}', 'main')),
      /^task\/\d{8}-\d{4}$/.test(await box.locator('#nb-name').inputValue()),
      ((await box.locator('.nb-dirty legend').textContent()) ?? '').trim(),
      await box.locator('.nb-files code').allTextContents(),
    ], [true, true, true, en['nb.dirty']!.replace('{n}', '2'), ['README.md', 'notes.txt']]);
    await box.locator('#nb-name').fill('task/login-test');
    t.check('"Take them" chosen at first', await box.getByRole('radio', { name: new RegExp(en['nb.take']!) }).isChecked(), true);
    // The third choice (2026-10-28): commit them on the branch the folder is on, with a message of one's own.
    const commitHere = box.getByRole('radio', { name: new RegExp(en['nb.commit']!.replace('{branch}', 'main')) });
    t.check('a third choice: "Commit them on main", no message field until chosen', [await commitHere.count(), await commitHere.isDisabled(), await box.locator('#nb-message').count()], [1, false, 0]);
    await commitHere.check();
    t.check('chosen: the commit\'s message, the default said in it', [await box.getByLabel(en['nb.commitMessage']!).count(), await box.locator('#nb-message').getAttribute('placeholder')], [1, 'Work in progress, before a new branch from main']);
    await box.getByRole('radio', { name: new RegExp(en['nb.take']!) }).check();
    t.check('back to "Take them": the message field gone', await box.locator('#nb-message').count(), 0);
    await box.getByRole('button', { name: en['nb.make']!, exact: true }).click();
    await box.locator('.err').waitFor({ timeout: 30_000 });
    t.check('they cannot come along: said, "Put them aside" chosen, and nothing moved', [
      ((await box.locator('.err').textContent()) ?? '').startsWith('The uncommitted changes cannot be taken to the new branch'),
      await box.getByRole('radio', { name: new RegExp(en['nb.aside']!) }).isChecked(),
      h.git('symbolic-ref', '--short', 'HEAD'),
      readFileSync(join(h.repo, 'README.md'), 'utf8'),
    ], [true, true, 'main', 'mine, not committed\n']);
    // Refused, the folder can be read again from here (bug hunt 2026-11-18: only Make was left), the name kept.
    const readAgain = box.getByRole('button', { name: en['nb.tryAgain']!, exact: true });
    t.check('"Try again" beside Make once making was refused', await readAgain.count(), 1);
    await readAgain.click();
    await box.locator('.err').waitFor({ state: 'detached', timeout: 30_000 });
    await box.locator('#nb-name').waitFor({ timeout: 30_000 });
    t.check('read again: the name kept, "Put them aside" still chosen', [await box.locator('#nb-name').inputValue(), await box.getByRole('radio', { name: new RegExp(en['nb.aside']!) }).isChecked()], ['task/login-test', true]);
    await box.getByRole('button', { name: en['nb.make']!, exact: true }).click();
    await box.waitFor({ state: 'detached', timeout: 30_000 });
    const saved = h.git('for-each-ref', '--format=%(refname:short)', 'refs/heads/cop/saved/');
    t.check('made: on the new branch at the remote\'s main, the folder clean, the changes kept on a branch of their own', [
      h.git('symbolic-ref', '--short', 'HEAD'),
      h.git('rev-parse', 'HEAD'),
      h.git('status', '--porcelain'),
      h.git('show', `${saved}:README.md`),
      h.git('show', `${saved}:notes.txt`),
    ], ['task/login-test', theirs, '', 'mine, not committed', 'my notes']);
    t.truthy('said in the chat, and the next message starts a new conversation', ((await page.locator('.cs-body').textContent()) ?? '').includes('The folder is on the new branch task/login-test') && (await page.locator('#cs-thread').inputValue()) === '', await page.locator('.cs-body').textContent());
  });

  /*
   * Renaming a conversation (operator, 2026-10-26): ✎ beside the list, the name in a box where the list was; Enter or
   * ✓ keeps it, Escape or ✕ leaves it; an empty name cannot be saved; none on a new chat not begun.
   */
  await scenario('a conversation renamed: ✎ beside the list, Enter keeps the name, Escape leaves it', {}, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Look at the project and say what it is.', model: 'Think deeper' });
    await page.goto(url('/'));
    t.check('a new chat not begun: nothing to rename', await page.getByRole('button', { name: en['chat.rename']!, exact: true }).count(), 0);
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const pencil = page.getByRole('button', { name: en['chat.rename']!, exact: true });
    await pencil.waitFor();
    const shown = async (): Promise<string> => ((await page.locator('#cs-thread option:checked').textContent()) ?? '').trim();
    t.check('the conversation by its first message, and ✎ beside it', [await shown(), (await pencil.textContent())?.trim()], ['Look at the project and say what it is.', '✎']);
    await pencil.click();
    const box = page.getByRole('textbox', { name: en['chat.renameLabel']!, exact: true });
    t.check('✎: the name in a box, chosen whole, where the list was', [await box.inputValue(), await box.evaluate((el) => document.activeElement === el && (el as HTMLInputElement).selectionStart === 0 && (el as HTMLInputElement).selectionEnd === (el as HTMLInputElement).value.length), await page.locator('#cs-thread').count()], ['Look at the project and say what it is.', true, 0]);
    await box.fill('   ');
    t.check('an empty name cannot be saved', await page.getByRole('button', { name: en['chat.renameSave']!, exact: true }).isDisabled(), true);
    await box.fill('Project tour');
    await box.press('Escape');
    t.check('Escape: the list again, the name as it was', [await page.locator('#cs-thread').count(), await shown(), (await h.call<{ name: string }>('GET', `/sessions/${threadId}`)).name], [1, 'Look at the project and say what it is.', 'chat: Look at the project and say what it is.']);
    await pencil.click();
    await box.fill('Project tour');
    await box.press('Enter');
    await page.locator('#cs-thread').waitFor({ timeout: 5_000 });
    t.check('Enter: kept, and the list calls it so', [await shown(), (await h.call<{ name: string }>('GET', `/sessions/${threadId}`)).name], ['Project tour', 'Project tour']);
    await page.reload();
    await page.locator('#cs-thread').waitFor();
    await waitFor('the list to read again', async () => ((await shown()) === 'Project tour' ? true : null), 10_000).catch(() => undefined);
    t.check('and after a reload', await shown(), 'Project tour');
    await pencil.click();
    await box.fill('Never kept');
    await page.getByRole('button', { name: en['chat.renameCancel']!, exact: true }).click();
    t.check('✕: left as it was', [await shown(), (await h.call<{ name: string }>('GET', `/sessions/${threadId}`)).name], ['Project tour', 'Project tour']);
  });

  /*
   * System (2026-10-22): no Desktop row; whose Edge has the profile, said by whose it is — the chat's own window, kept
   * open between messages, was shown as "a run would fail; close that window"; and the bot's folder, chosen there for
   * the next start. The API under the check is a clone, which keeps its records in the clone, so the page is shown an
   * installed copy's report; what the API does with the choice is release.check's and package.check's.
   */
  await scenario("System: the bot's folder chosen for the next start, whose Edge has the profile, and no Desktop", {}, async (h, page, url) => {
    const fill = (key: string, vars: Record<string, string | number>): string => en[key]!.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
    const real = await h.call<Record<string, unknown>>('GET', '/doctor');
    const home = 'C:\\Users\\op\\AppData\\Local\\copilot-operator';
    let report: Record<string, unknown> = {
      ...real,
      install: 'package',
      home,
      homeFrom: 'default',
      homeDefault: home,
      homeNext: home,
      homeMovedFrom: { from: 'C:\\.copilot-operator', at: '2026-10-22T07:00:00.000Z', stillThere: true },
      profileDir: `${home}\\edge-profile`,
      profileExists: true,
      profileHolder: 'own-window',
      profileHeldBy: [101, 102, 103],
      folderDialog: true,
    };
    const puts: Array<{ dir: string | null; copy: boolean }> = [];
    await page.route('**/api/doctor', (r) => r.fulfill({ json: report }));
    await page.route('**/api/home', async (r) => {
      const body = r.request().postDataJSON() as { dir: string | null; copy: boolean };
      puts.push(body);
      report = { ...report, homeNext: body.dir ?? home };
      await r.fulfill({ json: { home: body.dir ?? home, copied: body.copy ? ['data', 'edge-profile'] : [], aside: body.copy ? ['data'] : [], ...(body.copy ? { asideDir: 'D:\\bot.before-20261119-093005' } : {}), restart: true } });
    });
    await page.route('**/api/browse-folder', (r) => r.fulfill({ json: { ok: true, path: 'D:\\bot' } }));

    await page.goto(url('/system'));
    const row = page.locator('tr.sys-home');
    await row.waitFor();
    t.check('no Desktop on the page any more', (await page.locator('th').allTextContents()).filter((x) => /desktop/i.test(x)), []);
    // An npm install has no src/cli.ts (second bug hunt, 2026-11-19): the sign-in command is the cop one.
    t.check('the sign-in command, as an npm install runs it', await page.locator('pre.sys-signin-cmd').textContent(), 'npx cop login --account you@yourtenant.org');
    t.check("the bot's folder, by default", [await row.locator('.sys-home-dir').textContent(), await row.locator('.badge').textContent()], [home, en['sys.homeFromDefault']]);
    t.truthy('where its records were copied from, for the operator to delete', ((await row.locator('.sys-home-moved').textContent()) ?? '').includes('C:\\.copilot-operator'), await row.textContent());
    // When, in the page's language (English's dates are en-GB), not the browser's: it read 10/22/2026 on a Bulgarian page.
    const when = await page.evaluate(() => new Date('2026-10-22T07:00:00.000Z').toLocaleString('en-GB', { hour12: false }));
    t.truthy("and when, as the page's language writes dates", ((await row.locator('.sys-home-moved').textContent()) ?? '').includes(when), `${when} in ${await row.locator('.sys-home-moved').textContent()}`);
    const use = page.locator('tr.sys-profile-use td');
    t.check("the chat's own window is said as the bot's own, nothing to close", [await use.textContent(), await use.locator('.err').count()], [fill('sys.profileOwnWindow', { n: 3 }), 0]);
    t.check('no "Back to the default" while the default is used', await row.locator('.sys-home-reset').count(), 0);

    await row.getByRole('button', { name: en['sys.homeChange']!, exact: true }).click();
    const ask = row.locator('.sys-home-ask');
    await ask.waitFor();
    t.check('Change… asks, starting from the folder in use', await ask.locator('input.sys-home-input').inputValue(), home);
    await ask.getByRole('button', { name: en['mirror.browse']!, exact: true }).click();
    await waitFor('the picked folder in the field', async () => (await ask.locator('input.sys-home-input').inputValue()) === 'D:\\bot', 10_000);
    t.check('copying what is there is offered, and on', await ask.locator('input.sys-home-copy').isChecked(), true);
    t.truthy('the question names the folder', ((await ask.textContent()) ?? '').includes(fill('sys.homeAsk', { dir: 'D:\\bot' })), await ask.textContent());
    await ask.getByRole('button', { name: en['sys.homeUse']!, exact: true }).click();
    await row.locator('.sys-home-saved').waitFor();
    t.check('Use this folder sends the folder, with the copy', puts, [{ dir: 'D:\\bot', copy: true }]);
    t.check('and says to start the bot again, and where what the folder had was put aside', await row.locator('.sys-home-saved').textContent(), `${fill('sys.homeSaved', { dir: 'D:\\bot' })} ${fill('sys.homeAside', { parts: 'data', dir: 'D:\\bot.before-20261119-093005' })}`);
    await waitFor('the next start named', async () => (await row.locator('.sys-home-next').count()) === 1, 10_000);
    t.check('the row says which folder the next start uses, this one still in use', [await row.locator('.sys-home-next').textContent(), await row.locator('.sys-home-dir').textContent()], [fill('sys.homeNext', { dir: 'D:\\bot' }), home]);

    await row.getByRole('button', { name: en['sys.homeReset']!, exact: true }).click();
    t.check('Back to the default asks the same, for the default folder', await row.locator('input.sys-home-input').inputValue(), home);
    await row.locator('input.sys-home-copy').uncheck();
    await row.getByRole('button', { name: en['sys.homeUse']!, exact: true }).click();
    await waitFor('the default chosen', async () => puts.length === 2, 10_000);
    t.check('the default is sent as null, without the copy when it is off', puts[1], { dir: null, copy: false });
    await waitFor('the next-start note gone', async () => (await row.locator('.sys-home-next').count()) === 0, 10_000);

    // Everything the bot keeps, as one .zip (2026-10-23): offered here, its runs only when ticked.
    const exportLink = page.locator('a.sys-export-link');
    t.truthy('System offers an export of everything the bot keeps', /\/api\/home\/export(\?token=|$)/.test((await exportLink.getAttribute('href')) ?? ''), await exportLink.getAttribute('href'));
    await page.locator('#export-runs').check();
    t.truthy('with every run\'s records when ticked', ((await exportLink.getAttribute('href')) ?? '').includes('runs=1'), await exportLink.getAttribute('href'));

    // Another Edge, a run's own, and a look that failed: each said for what it is.
    for (const [holder, key, err] of [
      ['other', 'sys.profileHeld', 1],
      ['own-run', 'sys.profileBot', 0],
      ['unknown', 'sys.profileUnknown', 0],
      ['free', 'sys.profileFree', 0],
    ] as const) {
      report = { ...report, profileHolder: holder, profileHeldBy: holder === 'free' ? [] : holder === 'unknown' ? 'unknown' : [7, 8] };
      await page.reload();
      await use.waitFor();
      t.check(`whose Edge — ${holder}`, [await use.textContent(), await use.locator('.err').count()], [fill(key, { n: 2, pids: '7, 8' }), err]);
    }

    // COP_HOME and a clone: no Change…, and the badge says why.
    for (const [install, from, badge] of [['package', 'env', 'sys.homeFromEnv'], ['checkout', 'checkout', 'sys.homeFromCheckout']] as const) {
      report = { ...report, install, homeFrom: from, homeNext: null, homeDefault: install === 'package' ? home : null, homeMovedFrom: null };
      await page.reload();
      await row.waitFor();
      t.check(`set by ${from}: said, and not changed here`, [await row.locator('.badge').textContent(), await row.getByRole('button').count()], [en[badge], 0]);
    }
  });

  /*
   * The home screen after 2026-10-20: only the chat in the right panel, no Sessions, task register or plan from JSON
   * anywhere; Kerrigan on the home screen, saved as a file or copied, in the page's language; and an "i" beside the
   * panel's three tabs and beside Kerrigan, each saying what it is.
   */
  await scenario('the home screen: only the chat, Kerrigan saved and copied, and the "i"s say what each part is', {}, async (h, page, url) => {
    await page.goto(url('/'));
    const kerrigan = page.getByRole('button', { name: en['kerrigan.button']!, exact: true });
    await kerrigan.waitFor();
    t.check('the right panel has the chat alone', await page.getByRole('tablist', { name: en['wb.chatPanel']! }).getByRole('tab').allTextContents(), [en['wb.chatTab']]);
    t.check('the bar on top links the queue, Settings and System, and nothing of the sessions', await page.locator('.wb-menu a').allTextContents(), [en['nav.queue'], en['nav.defaults'], en['nav.system']]);
    t.check('no "Write in the chat", "Import a plan" or "Ask Kerrigan" on the home screen', await page.locator('.wb-welcome').getByRole('button').allTextContents(), [`${en['kerrigan.button']} ▾`, 'i']);
    // The tab's icon (2026-10-22): the aeroplane, named by the page and served with it.
    const iconHref = await page.locator('head link[rel="icon"]').first().getAttribute('href');
    t.truthy('the page names its icon, the aeroplane', !!iconHref && /icon\.svg/.test(iconHref), iconHref);
    const icon = await page.request.get(url(iconHref ?? '/icon.svg'));
    t.check('and it is served as an SVG', [icon.status(), (icon.headers()['content-type'] ?? '').split(';')[0]], [200, 'image/svg+xml']);
    t.truthy('the logo is beside the name in the bar on top', (await page.locator('.wb-brand svg.brand-logo').count()) === 1, await page.locator('.wb-brand').innerHTML());
    // What Kerrigan is, in the room under her button (operator, 2026-10-22: "short and clear; no empty space there").
    const aboutBox = page.locator('.wb-welcome .kerrigan-about');
    t.check('under her button: what Kerrigan is, four things she is for, and four steps to use her', [await aboutBox.getByRole('heading').textContent(), await aboutBox.locator('ul > li').count(), await aboutBox.locator('ol > li').count()], [en['kerrigan.aboutTitle'], 4, 4]);
    const aboutText = (await aboutBox.textContent()) ?? '';
    t.truthy('and how to use her, by the names of her menu\'s items', aboutText.includes(`“${en['kerrigan.copy']}”`) && aboutText.includes(`“${en['kerrigan.save']}”`) && aboutText.includes(en['kerrigan.aboutNote']!), aboutText);
    // Operator, 2026-11-18: she knows the program in full and can be asked about it; the file for a chatbot is for her too.
    t.truthy('she can be asked anything about the program, the locator file goes to her, and she is taken again after an update', aboutText.includes('ask it anything about it') && aboutText.includes(`“${en['chatloc.file']}”`) && aboutText.includes(en['kerrigan.aboutFresh']!), aboutText);
    t.check(
      'right under the button',
      await page.evaluate(() => document.querySelector('.wb-welcome .kerrigan-about')!.getBoundingClientRect().top >= document.querySelector('.wb-welcome .kerrigan')!.getBoundingClientRect().bottom - 1),
      true,
    );

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await kerrigan.click();
    const menu = page.getByRole('menu', { name: en['kerrigan.menu']! });
    await menu.waitFor();
    t.check('Kerrigan opens two ways to take her', await menu.getByRole('menuitem').allTextContents(), [en['kerrigan.save'], en['kerrigan.copy']]);
    await menu.getByRole('menuitem', { name: en['kerrigan.copy']! }).click();
    await page.getByRole('status').filter({ hasText: /Copied \(\d+ characters\)/ }).waitFor();
    const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    t.truthy('copied: the persona, what copilot-operator is and how to write a task for it', copied.startsWith('# Kerrigan') && copied.includes('## What copilot-operator is') && copied.includes('## How you help') && copied.includes('"New chat"'), copied.slice(0, 300));
    t.check('with this machine\'s limits in it', /at most 60 messages to Copilot and 240 minutes per task/.test(copied), true);

    await kerrigan.click();
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('menu').getByRole('menuitem', { name: en['kerrigan.save']! }).click()]);
    t.check('saved as a Markdown file named for her and the language', file.suggestedFilename(), 'kerrigan-copilot-operator.en.md');
    t.check('holding the same text', readFileSync((await file.path())!, 'utf8').replace(/\r\n/g, '\n'), copied);

    await page.getByRole('button', { name: en['kerrigan.infoLabel']!, exact: true }).click();
    const about = page.getByRole('dialog', { name: en['kerrigan.infoLabel']! });
    await about.waitFor();
    t.truthy('the "i" beside her says what she is, and that she is optional', ((await about.textContent()) ?? '').includes('works just as well without her'), await about.textContent());
    await page.keyboard.press('Escape');
    await about.waitFor({ state: 'detached' });
    t.check('Escape closes it and gives the keyboard back to the "i"', await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), en['kerrigan.infoLabel']);

    for (const [label, info] of [['wb.terminalInfoLabel', 'wb.terminalInfo'], ['wb.problemsInfoLabel', 'wb.problemsInfo'], ['wb.outputInfoLabel', 'wb.outputInfo']] as const) {
      await page.getByRole('button', { name: en[label]!, exact: true }).click();
      const box = page.getByRole('dialog', { name: en[label]! });
      await box.waitFor();
      const first = en[info]!.split('\n\n')[0]!;
      t.truthy(`"${en[label]}": its "i" says what it shows`, ((await box.textContent()) ?? '').includes(first), await box.textContent());
      // A click elsewhere closes it too.
      await page.locator('.wb-welcome h2').click();
      await box.waitFor({ state: 'detached' });
    }

    const chooseLanguage = async (native: RegExp): Promise<void> => {
      await page.getByRole('button', { name: 'Language', exact: true }).first().click();
      await page.getByRole('menuitemradio', { name: native }).click();
    };
    await chooseLanguage(/Български/);
    await page.getByRole('button', { name: bg['kerrigan.button']!, exact: true }).click();
    await page.getByRole('menu').getByRole('menuitem', { name: bg['kerrigan.copy']! }).click();
    await page.getByRole('status').filter({ hasText: /Копирано/ }).waitFor();
    t.truthy('in Bulgarian, she is in Bulgarian', (await page.evaluate(() => navigator.clipboard.readText())).startsWith('# Кериган'), '');
    /*
     * In a language she is not written out in (German): her prose is English, and the names she quotes are the ones on
     * this screen, in German, filled in by the page (2026-10-20).
     */
    const de = (dict as unknown as Record<string, Record<string, string>>).de!;
    await chooseLanguage(/Deutsch/);
    await page.getByRole('button', { name: de['kerrigan.button']!, exact: true }).click();
    await page.getByRole('menu').getByRole('menuitem', { name: de['kerrigan.copy']! }).click();
    await page.getByRole('status').filter({ hasText: de['kerrigan.copied']!.split('{')[0]!.trim().slice(0, 12) }).waitFor();
    const german = await page.evaluate(() => navigator.clipboard.readText());
    t.truthy('in German: the controls by their German names, none left unfilled', german.includes(`**"${de['chat.newChat']}"**`) && german.includes(`**"${de['chat.pause']}"**`) && !german.includes('⟦'), german.slice(0, 300));
    await chooseLanguage(/English/);

    await page.goto(url('/settings'));
    await page.locator('nav').first().waitFor();
    const navLinks = await page.locator('header nav a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    t.check('the other pages\' navigation has no Sessions, task register or plan from JSON', navLinks.filter((x) => x === '/sessions' || x === '/history' || x === '/import'), []);
    // The queue between the chat and Settings since 2026-10-24.
    t.check('the navigation: the chat, the queue, Settings and System, nothing else (2026-10-20; the queue 2026-10-24)', navLinks.filter((x) => x !== null), ['/', '/queue', '/settings', '/system']);
    t.check('the other pages have the logo beside the name too', await page.locator('header .brand-link svg.brand-logo').count(), 1);
    for (const gone of ['/sessions', '/history', '/import', '/level1', '/presets', '/appearance']) {
      const r = await page.request.get(url(gone));
      t.truthy(`${gone} is not a page any more`, r.status() === 404 || !(await r.text()).includes('<main'), r.status());
    }
  });

  /*
   * How the page looks, from the bar on top, between Settings and System (2026-10-21; it was the last icon on the left):
   * the theme — System by default, which follows the machine — Light and Dark; the text a step smaller or larger;
   * night light and the reading aids, the system's cursor among them.
   */
  await scenario('the appearance menu in the bar on top: System by default, light and dark, A− and A+, night light and the reading aids', {}, async (_h, page, url) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(url('/'));
    const html = (name: string): Promise<string | undefined> => page.evaluate((n) => document.documentElement.dataset[n], name);
    await page.getByRole('button', { name: en['wb.appearance']!, exact: true }).waitFor();
    const order = await page.locator('.wb-menu').evaluate((nav) => Array.from(nav.children).map((c) => (c.textContent ?? '').trim()));
    // System and Appearance swapped (operator, 2026-10-22): Settings, System, Appearance, then the language; the queue first (2026-10-24).
    t.check('in the bar on top, after the queue, Settings and System, with the language', [order.slice(0, 3), order[3]!.startsWith(en['nav.appearance']!) && order[3]!.includes('Language')], [[en['nav.queue'], en['nav.defaults'], en['nav.system']], true]);
    t.check('and no longer in the column of icons', await page.locator('.wb-activity').getByRole('button', { name: en['wb.appearance']!, exact: true }).count(), 0);
    // Cursors of the page's own, by the theme; the system's when asked for (2026-10-21).
    t.truthy('the page draws its own cursor', (await page.evaluate(() => getComputedStyle(document.body).cursor)).includes('url('), await page.evaluate(() => getComputedStyle(document.body).cursor));
    // Over what can be clicked, a hand, the fingertip its spot (operator, 2026-10-21: "a click hand"); elsewhere the
    // arrow, its tip the spot. Not the same picture in other colours.
    {
      const arrow = await page.evaluate(() => getComputedStyle(document.body).cursor);
      const hand = await page.getByRole('button', { name: en['wb.appearance']!, exact: true }).evaluate((b) => getComputedStyle(b).cursor);
      const shape = (c: string): string => c.replace(/%23[0-9a-f]{6}/gi, '');
      t.truthy('a hand over a button, the arrow elsewhere: two pictures, each with its spot', / 10 2, pointer$/.test(hand) && / 5 3, default$/.test(arrow) && shape(hand) !== shape(arrow), { hand: hand.slice(-30), arrow: arrow.slice(-30) });
    }
    t.check('nothing chosen: the theme is the machine\'s, here dark, before and after the page has loaded', await html('theme'), 'dark');
    await page.getByRole('button', { name: en['wb.appearance']!, exact: true }).click();
    const menu = page.getByRole('dialog', { name: en['wb.appearance']! });
    await menu.waitFor();
    const theme = (key: string) => menu.getByRole('button', { name: en[key]!, exact: true });
    t.check('System is the one pressed', await theme('theme.system').getAttribute('aria-pressed'), 'true');
    await theme('theme.light').click();
    t.check('Light: the page is light', await html('theme'), 'light');
    // The logo in the theme's colours (2026-10-22): dark blue on light; on dark, light with a sky-blue orbit.
    const logo = async (): Promise<string[]> => [
      await page.locator('.wb-brand .brand-plane').evaluate((p) => getComputedStyle(p).fill),
      await page.locator('.wb-brand ellipse').evaluate((e) => getComputedStyle(e).stroke),
    ];
    t.check('the logo beside the name, dark blue on light', await logo(), ['rgb(13, 42, 66)', 'rgb(13, 42, 66)']);
    await theme('theme.system').click();
    t.check('System again: dark, as the machine is', await html('theme'), 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await waitFor('the page to follow the machine', async () => (await html('theme')) === 'light', 5_000).catch(() => undefined);
    t.check('and it follows the machine when that changes', await html('theme'), 'light');
    await theme('theme.dark').click();
    t.check('Dark: dark whatever the machine', await html('theme'), 'dark');
    t.check('the logo on dark: the aeroplane light, its orbit sky blue', await logo(), ['rgb(227, 238, 249)', 'rgb(90, 182, 244)']);

    const larger = menu.getByRole('button', { name: en['ap.larger']!, exact: true });
    const smaller = menu.getByRole('button', { name: en['ap.smaller']!, exact: true });
    t.check('the A− and A+ buttons read so', [((await smaller.textContent()) ?? '').trim(), ((await larger.textContent()) ?? '').trim()], ['A−', 'A+']);
    await larger.click();
    await larger.click();
    t.check('A+ twice: two steps larger', await html('textsize'), 'huge');
    for (let i = 0; i < 6; i++) await smaller.click();
    t.check('A− six times: the smallest of the eight', [await html('textsize'), await smaller.isDisabled()], ['smallest', true]);

    const aid = (key: string) => menu.getByRole('checkbox', { name: en[key]! });
    await aid('ap.night').check();
    const veil = await page.evaluate(() => getComputedStyle(document.documentElement, '::after').getPropertyValue('content'));
    t.check('night light: on, a warm veil over the page', [await html('night'), veil !== 'none' && veil !== ''], ['on', true]);
    t.truthy('and the page is still pressed through it', await page.getByRole('button', { name: en['kerrigan.button']!, exact: true }).isEnabled(), '');
    await aid('ap.links').check();
    await aid('ap.motion').check();
    t.check('underlined links and less motion', [await html('links'), await html('motion')], ['underline', 'reduced']);
    const darkCursor = await page.evaluate(() => getComputedStyle(document.body).cursor);
    await aid('ap.systemCursor').check();
    t.check('the system\'s cursor: the page\'s own is put away', [await html('cursor'), await page.evaluate(() => getComputedStyle(document.body).cursor)], ['system', 'default']);
    await aid('ap.systemCursor').uncheck();
    await theme('theme.light').click();
    const lightCursor = await page.evaluate(() => getComputedStyle(document.body).cursor);
    t.truthy('and its own again, drawn for each theme', lightCursor.includes('url(') && darkCursor.includes('url(') && lightCursor !== darkCursor, { lightCursor: lightCursor.slice(0, 80), darkCursor: darkCursor.slice(0, 80) });
    await theme('theme.dark').click();
    await page.reload();
    t.check('kept in this browser, from before the first paint', [await html('theme'), await html('textsize'), await html('night'), await html('links')], ['dark', 'smallest', 'on', 'underline']);
    await page.getByRole('button', { name: en['wb.appearance']!, exact: true }).click();
    await page.getByRole('dialog', { name: en['wb.appearance']! }).getByRole('button', { name: en['ap.reset']! }).click();
    t.check('back to the defaults: the machine\'s theme, normal text, no veil', [await html('theme'), await html('textsize'), await html('night')], ['light', 'normal', 'off']);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: en['wb.appearance']! }).waitFor({ state: 'detached' });
    t.check('Escape closes the menu', true, true);
    t.check('it is not a link to Settings', await page.getByRole('button', { name: en['wb.appearance']!, exact: true }).evaluate((b) => b.tagName), 'BUTTON');

    // The Appearance page went (2026-10-20): the menu is where all of it is.
    await page.goto(url('/settings'));
    t.check('no page of its own in the navigation', await page.locator('nav a[href="/appearance"]').count(), 0);
    const pages = await page.locator('header nav').first().evaluate((nav) => Array.from(nav.children).map((c) => (c.textContent ?? '').trim()));
    // After System, Appearance and the language as one (2026-10-24).
    const pair = pages.findIndex((p) => p.startsWith(en['nav.appearance']!) && p.includes('Language'));
    t.truthy('on the other pages too, after System, with the language', pages.indexOf(en['nav.system']!) === pages.indexOf(en['nav.defaults']!) + 1 && pair === pages.indexOf(en['nav.system']!) + 1, pages);
    // The old address of Settings goes on to the new one, with its #part.
    await page.goto(url('/defaults#skills'));
    await page.waitForURL(/\/settings(\.html)?#skills$/, { timeout: 10_000 }).catch(() => undefined);
    t.truthy('/defaults goes on to /settings, its #part kept', /\/settings(\.html)?#skills$/.test(page.url()), page.url());
  });

  /*
   * The panels moved as in VS Code (operator, 2026-10-21: "the chat where 'Open a file from the explorer' is, and that
   * one where the chat was"): a grip dragged onto another panel swaps the two; its menu puts a panel in a place; the
   * order is kept; the palette puts it back.
   */
  await scenario('the panels: dragged onto another they swap, the grip\'s menu moves one, the order is kept, the palette puts it back', {}, async (_h, page, url) => {
    await page.goto(url('/'));
    await page.locator('.wb-chat .wb-grip').waitFor();
    const places = async (): Promise<string[]> =>
      await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.wb-body > [data-area]'))
          .filter((e) => !e.hidden)
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
          .map((e) => e.dataset.area ?? ''),
      );
    t.check('as they start: the files, the editor, the chat', await places(), ['side', 'center', 'chat']);
    await page.locator('.wb-chat .wb-grip').dragTo(page.locator('.wb-center'));
    await waitFor('the two to swap', async () => (await places()).join() === 'side,chat,center', 5_000).catch(() => undefined);
    t.check('the chat dragged onto the editor: the two swap', await places(), ['side', 'chat', 'center']);
    const chatBox = await page.locator('.wb-chat').boundingBox();
    const editorBox = await page.locator('.wb-center').boundingBox();
    t.truthy('the middle takes what is left: the chat is now the wide one', !!chatBox && !!editorBox && chatBox.width > editorBox.width, { chatBox, editorBox });
    await page.reload();
    await page.locator('.wb-chat .wb-grip').waitFor();
    t.check('kept in this browser', await places(), ['side', 'chat', 'center']);
    await page.locator('.wb-side .wb-grip').click();
    const menu = page.getByRole('menu', { name: en['wb.move']!.replace('{name}', en['wb.explorer']!) });
    await menu.waitFor();
    t.check('the grip\'s menu: the three places, the one it is in not offered', [await menu.getByRole('menuitem').allTextContents(), await menu.getByRole('menuitem', { name: en['wb.moveLeft']! }).isDisabled()], [[en['wb.moveLeft'], en['wb.moveCenter'], en['wb.moveRight']], true]);
    await menu.getByRole('menuitem', { name: en['wb.moveRight']! }).click();
    await waitFor('the explorer to move right', async () => (await places()).at(-1) === 'side', 5_000).catch(() => undefined);
    t.check('"To the right": the files go right, and what was there takes their place', await places(), ['center', 'chat', 'side']);
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: en['wb.cmdResetLayout']! }).or(page.getByRole('button', { name: en['wb.cmdResetLayout']! })).first().click();
    await waitFor('the panels to be put back', async () => (await places()).join() === 'side,center,chat', 5_000).catch(() => undefined);
    t.check('the palette puts them back where they were', await places(), ['side', 'center', 'chat']);
  });

  /*
   * What each setting is for (operator, 2026-10-21: "more information in the i of the Execution options; it must be clear
   * what each one is for; look at the other options too"): every ⓘ of Settings opens and says something; in Execution,
   * each number's says its default, and each list's names every one of its choices.
   */
  /*
   * The three models (operator, 2026-10-23): the worker's, the lead's, the review's — alike, each with the choices the
   * model for new conversations had, and its own "by hand"; and "Saving." "Saving.." "Saving..." under a section after
   * a change, where "saved as you type" was.
   */
  /*
   * And Kerrigan's (operator, 2026-11-13: "you forgot an option to choose the model Kerrigan uses"): a fourth section, after
   * the lead's, alike; her "by hand" shows the lead's until it is set, as the runner takes it.
   */
  await scenario('Settings: the worker\'s, the lead\'s, Kerrigan\'s and the review\'s model alike, each its own "by hand", and "Saving..." after a change', {}, async (h, page, url) => {
    // The list read from the scripted chat, as "Read the list from Copilot" does.
    await h.call('POST', '/models/refresh');
    await page.goto(url('/settings'));
    const sections = ['model', 'lead-model', 'kerrigan-model', 'review'];
    await page.locator('section#kerrigan-model select').waitFor();
    const titles = [en['def.modelTitle'], en['def.leadTitle'], en['def.kerriganTitle'], en['def.reviewTitle']];
    t.check('four sections, in order: the worker, the lead, Kerrigan, the review', await page.locator('section.panel h2').evaluateAll((hs) => hs.map((x) => x.textContent ?? '')).then((all) => all.filter((x) => titles.includes(x))), titles);
    const options = async (id: string): Promise<string[]> => await page.locator(`section#${id} select option`).allTextContents();
    const [worker, lead, kerrigan, review] = await Promise.all(sections.map(options));
    t.truthy('the same choices in each, the first leaving the chat as it is', [lead, kerrigan, review].every((x) => JSON.stringify(x) === JSON.stringify(worker)) && worker[0] === en['def.modelNone'], { worker, lead, kerrigan, review });
    const controls = async (id: string): Promise<string[]> => await page.locator(`section#${id} button:not(.info-btn)`).allTextContents();
    t.check('and the same buttons, the list\'s date, and a "by hand" of its own', [await controls('lead-model'), await controls('kerrigan-model'), await controls('review'), await page.locator('section#kerrigan-model .field-after').count(), await page.locator('section input[type="checkbox"][id^="manual-"]').count()], [await controls('model'), await controls('model'), await controls('model'), 1, 4]);
    t.check('no "saved as you type" under any section', await page.getByText('saved as you type').count(), 0);

    await page.locator('section#lead-model select').selectOption('Think deeper');
    const note = page.locator('section#lead-model .saving');
    await note.waitFor({ timeout: 3_000 });
    const seen = new Set<string>();
    const until = Date.now() + 1_400;
    while (Date.now() < until) {
      const text = await note.textContent().catch(() => null);
      if (text) seen.add(text);
      await page.waitForTimeout(90);
    }
    t.check('"Saving" with its dots going one, two, three', [...seen].filter((x) => /^Saving\.{1,3}$/.test(x)).sort(), ['Saving.', 'Saving..', 'Saving...']);
    await waitFor('the lead\'s model saved', async () => ((await h.call<{ defaultLeadModel: string }>('GET', '/models')).defaultLeadModel === 'Think deeper' ? true : null), 10_000).catch(() => undefined);
    t.check("the lead's model saved, the worker's untouched", [(await h.call<{ defaultLeadModel: string; defaultModel: string }>('GET', '/models')).defaultLeadModel, (await h.call<{ defaultModel: string }>('GET', '/models')).defaultModel], ['Think deeper', '']);
    await note.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
    t.check('and the dots go once it is saved', await note.count(), 0);

    // Each part's own "by hand" (the harness has the worker's off): the lead's ticked, the worker's left as it was.
    t.check("the lead's and the review's, not set, show the worker's", [await page.locator('#manual-model').isChecked(), await page.locator('#manual-lead-model').isChecked(), await page.locator('#manual-review-model').isChecked()], [false, false, false]);
    await page.locator('#manual-lead-model').check();
    await page.locator('section#lead-model .saving').waitFor({ timeout: 3_000 });
    await waitFor('the lead\'s by hand saved', async () => (((await settingsOf(h)).copilot as { leadManualModel?: boolean } | undefined)?.leadManualModel === true ? true : null), 10_000).catch(() => undefined);
    const copilot = ((await settingsOf(h)).copilot ?? {}) as { manualModel?: boolean; leadManualModel?: boolean; reviewManualModel?: boolean; kerriganManualModel?: boolean };
    t.check("a tick saves that part's alone, with \"Saving...\" under it", [copilot.leadManualModel, copilot.manualModel, copilot.reviewManualModel, copilot.kerriganManualModel], [true, false, undefined, undefined]);

    // Kerrigan's: her model saved on its own; her "by hand", not set, shows the lead's (ticked now), then her own.
    await page.locator('section#kerrigan-model select').selectOption('GPT 5.6 Think deeper');
    await waitFor("Kerrigan's model saved", async () => ((await h.call<{ defaultKerriganModel?: string }>('GET', '/models')).defaultKerriganModel === 'GPT 5.6 Think deeper' ? true : null), 10_000).catch(() => undefined);
    const saved = await h.call<{ defaultKerriganModel?: string; defaultLeadModel: string; defaultModel: string }>('GET', '/models');
    t.check("Kerrigan's model saved, the lead's and the worker's untouched", [saved.defaultKerriganModel, saved.defaultLeadModel, saved.defaultModel], ['GPT 5.6 Think deeper', 'Think deeper', '']);
    const said = en['def.kerriganSaved']!.replace('{name}', 'GPT 5.6 Think deeper');
    // Said once "Saving..." has gone.
    await waitFor("Kerrigan's section says it is saved", async () => (((await page.locator('section#kerrigan-model').textContent()) ?? '').includes(said) ? true : null), 10_000).catch(() => undefined);
    t.truthy('and the section says so', ((await page.locator('section#kerrigan-model').textContent()) ?? '').includes(said), await page.locator('section#kerrigan-model').textContent());
    await page.reload();
    await page.locator('#manual-kerrigan-model').waitFor();
    await waitFor("Kerrigan's \"by hand\" read", async () => ((await page.locator('#manual-kerrigan-model').isDisabled()) ? null : true), 10_000).catch(() => undefined);
    t.check("her \"by hand\", not set, shows the lead's (ticked), not the worker's", [await page.locator('#manual-kerrigan-model').isChecked(), await page.locator('#manual-model').isChecked()], [true, false]);
    await page.locator('#manual-kerrigan-model').uncheck();
    await waitFor("Kerrigan's by hand saved", async () => (((await settingsOf(h)).copilot as { kerriganManualModel?: boolean } | undefined)?.kerriganManualModel === false ? true : null), 10_000).catch(() => undefined);
    const after = ((await settingsOf(h)).copilot ?? {}) as { leadManualModel?: boolean; kerriganManualModel?: boolean };
    t.check('unticked: hers saved as off, the lead\'s still on', [after.kerriganManualModel, after.leadManualModel], [false, true]);
  });

  /*
   * Live test 2026-11-23: the four "by hand" boxes unticked one after another, quickly — the page showed all four
   * unticked, the file kept only the last. Each box read the file before the others had written it. The writes are held
   * back here so that they overlap every time, as they did against the real API.
   */
  await scenario('Settings: four "by hand" boxes changed quickly are all four kept, whatever section they are in', {}, async (h, page, url) => {
    await h.call('POST', '/models/refresh');
    await page.goto(url('/settings'));
    const ids = ['manual-model', 'manual-lead-model', 'manual-kerrigan-model', 'manual-review-model'];
    for (const id of ids) await waitFor(`#${id} read`, async () => ((await page.locator(`#${id}`).isDisabled()) ? null : true), 10_000);
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 400));
      await route.continue();
    });
    for (const id of ids) await page.locator(`#${id}`).check();
    const all = async (): Promise<unknown[]> => {
      const c = ((await settingsOf(h)).copilot ?? {}) as Record<string, unknown>;
      return [c.manualModel, c.leadManualModel, c.kerriganManualModel, c.reviewManualModel];
    };
    await waitFor('the four saved', async () => ((await all()).every((x) => x === true) ? true : null), 10_000).catch(() => undefined);
    await page.waitForTimeout(1_000);
    t.check('the file has all four ticked', await all(), [true, true, true, true]);
    await page.unroute('**/api/settings');
    await page.reload();
    for (const id of ids) await waitFor(`#${id} read again`, async () => ((await page.locator(`#${id}`).isDisabled()) ? null : true), 10_000);
    t.check('and the page, read again, shows all four ticked', await Promise.all(ids.map((id) => page.locator(`#${id}`).isChecked())), [true, true, true, true]);
  });

  /*
   * The model menu's locators (operator, 2026-10-24: "an option in Settings to edit the general locators … help for each
   * value and how it can be found … an option to keep what the inspection finds"): five fields with their ⓘ and their
   * defaults shown; a locator checked as it is typed and not saved while something is wrong with it; a good one saved,
   * shown filled with a name from the list read; "Default" puts the default back; the step pictures saved as ticked.
   */
  await scenario("Settings: the model menu's locators, checked as typed, saved, put back to the default; the step pictures", {}, async (h, page, url) => {
    const { DefaultPickerLocators } = await import('../src/transport/locators.js');
    await h.call('POST', '/models/refresh');
    await page.goto(url('/settings'));
    const section = page.locator('section#picker-locators');
    await section.locator('#picker-model').waitFor();
    t.check('the section, after the models', await page.locator('section.panel').evaluateAll((all) => all.map((s) => s.id).filter((id) => ['review', 'picker-locators', 'execution'].includes(id))), ['review', 'picker-locators', 'execution']);
    const fields = section.locator('input.picker-locator');
    t.check('five locators, in order, each with its ⓘ', [await fields.evaluateAll((els) => els.map((e) => e.id)), await section.locator('.picker-field .info-btn').count()], [
      ['picker-button', 'picker-rows', 'picker-model', 'picker-provider', 'picker-providerModel'], 5,
    ]);
    t.check('each empty, with its default shown in it', await fields.evaluateAll((els) => els.map((e) => [(e as HTMLInputElement).value, (e as HTMLInputElement).placeholder])), [
      ['', DefaultPickerLocators.button], ['', DefaultPickerLocators.rows], ['', DefaultPickerLocators.model], ['', DefaultPickerLocators.provider], ['', DefaultPickerLocators.providerModel],
    ]);
    // The list read from the scripted chat: Auto first, GPT's "GPT 5.6 Think deeper" in a provider.
    const noteOf = (id: string) => section.locator(`.picker-field:has(#${id}) .picker-note`);
    t.check('each template shown filled with a name from the list read', [await noteOf('picker-model').textContent(), await noteOf('picker-provider').textContent(), await noteOf('picker-providerModel').textContent()], [
      `${en['loc.isDefault']} ${en['loc.example'].replace('{name}', 'Auto')} //div[text()='Auto']/parent::span/parent::span/parent::div`,
      `${en['loc.isDefault']} ${en['loc.example'].replace('{name}', 'GPT')} //div[text()='GPT']/parent::span/parent::span/parent::div[contains(@aria-haspopup, 'menu')]`,
      `${en['loc.isDefault']} ${en['loc.example'].replace('{name}', 'GPT 5.6 Think deeper')} //div[text()='GPT 5.6 Think deeper']/parent::span/parent::span/parent::div[not(contains(@aria-haspopup, 'menu'))]`,
    ]);
    const saved = async (): Promise<Record<string, string> | undefined> => ((await settingsOf(h)).copilot as { pickerLocators?: Record<string, string> } | undefined)?.pickerLocators;
    const errorOf = (id: string) => section.locator(`.picker-field:has(#${id}) .err`);

    await page.locator('#picker-model').fill("//div[text()='{$model_name}']/parent:span");
    t.check('one colon for an axis: said at once', await errorOf('picker-model').textContent(), en['loc.twoColons'].split('{axis}').join('parent'));
    await page.locator('#picker-model').fill("//div[text()='Think deeper']/parent::span");
    t.check('no placeholder: said, with the one it needs', await errorOf('picker-model').textContent(), en['loc.noPlaceholder'].replace('{ph}', '{$model_name}'));
    await page.locator('#picker-model').fill("//div[text()='{$model_name}'");
    t.truthy('an XPath the browser cannot read: said', ((await errorOf('picker-model').textContent()) ?? '').startsWith(en['loc.badXPath'].replace('{msg}', '')), await errorOf('picker-model').textContent());
    await page.locator('#picker-button').fill('button[');
    t.truthy('a CSS selector the browser cannot read: said', ((await errorOf('picker-button').textContent()) ?? '').startsWith(en['loc.badCss'].replace('{msg}', '')), await errorOf('picker-button').textContent());
    await page.waitForTimeout(1_600);
    t.check('none of them saved', await saved(), undefined);

    await page.locator('#picker-button').fill('');
    await page.locator('#picker-model').fill("//b[text()='{$model_name}']/parent::li");
    t.check('a good one: no error, and shown filled', [await errorOf('picker-model').count(), await noteOf('picker-model').textContent()], [0, `${en['loc.example'].replace('{name}', 'Auto')} //b[text()='Auto']/parent::li`]);
    await waitFor('the locator saved', async () => ((await saved())?.model ? true : null), 10_000).catch(() => undefined);
    t.check('saved after the typing stops, the others left out', await saved(), { model: "//b[text()='{$model_name}']/parent::li" });
    await section.locator('.picker-field:has(#picker-model) button', { hasText: en['loc.default'] }).click();
    await waitFor('the default put back', async () => ((await saved()) === undefined ? true : null), 10_000).catch(() => undefined);
    t.check('"Default": the field empty, nothing saved for it', [await page.locator('#picker-model').inputValue(), await saved()], ['', undefined]);

    t.check('the step pictures: off by default', await page.locator('#picker-steps').isChecked(), false);
    await page.locator('#picker-steps').check();
    await waitFor('the step pictures saved', async () => (((await settingsOf(h)).copilot as { pickerSteps?: boolean } | undefined)?.pickerSteps === true ? true : null), 10_000).catch(() => undefined);
    const where = (await section.locator('.picker-dirs').textContent()) ?? '';
    t.check('ticked, saved; and where they are kept is said', [((await settingsOf(h)).copilot as { pickerSteps?: boolean }).pickerSteps, /_browser/.test(where) && /_models/.test(where)], [true, true]);
  });

  /*
   * The chat's own locators (operator, 2026-11-17: "a field in Settings to set it by hand", after the work page's box to
   * write in changed): the box to write in, in a section of its own before the model menu's, as those are: the default
   * shown in the field, checked as typed, saved, "Default" puts it back.
   */
  await scenario("Settings: the chat's locators — the box to write in, saved, put back to the default", {}, async (h, page, url) => {
    const { DefaultChatLocators } = await import('../src/transport/locators.js');
    await page.goto(url('/settings'));
    const section = page.locator('section#chat-locators');
    await section.locator('#chat-composer').waitFor();
    t.check('its own section, titled, before the model menu\'s', [await section.locator('h2').textContent(), await page.locator('section.panel').evaluateAll((all) => all.map((s) => s.id).filter((id) => ['chat-locators', 'picker-locators'].includes(id)))], [en['chatloc.title'], ['chat-locators', 'picker-locators']]);
    t.check('the box to write in: named, with its ⓘ, empty, its default shown in it', [await section.locator('label[for="chat-composer"]').textContent(), await page.locator('#chat-composer').inputValue(), await page.locator('#chat-composer').getAttribute('placeholder')], [en['chatloc.composer'], '', DefaultChatLocators.composer]);
    // Every locator the bot finds the chat by (2026-11-17, the same day): three groups, each field its ⓘ and its default.
    t.check("four groups, in order (an attached file's since the same evening)", await section.locator('.locator-group > h3').allTextContents(), [en['chatloc.group.write'], en['chatloc.group.attach'], en['chatloc.group.answer'], en['chatloc.group.conversations']]);
    const ids = await section.locator('input.picker-locator').evaluateAll((els) => els.map((e) => [e.id, (e as HTMLInputElement).placeholder]));
    t.check('every locator, in order, each with its default shown', ids, (['composer', 'send', 'userMessage', 'uploadInput', 'attachment', 'attachmentUploaded', 'uploadError', 'turn', 'answer', 'copy', 'stop', 'conversationLink', 'chatMore', 'renameItem', 'renameInput', 'renameSave'] as const).map((k) => [`chat-${k}`, DefaultChatLocators[k]]));
    t.check('each with its ⓘ', await section.locator('.picker-field .info-btn').count(), 16);
    // An attached file's: its default (Playwright's :text-is in CSS) not refused; a template with neither of its places is.
    await page.locator('#chat-attachment').fill(DefaultChatLocators.attachment);
    t.check("an attached file's default, with Playwright's :text-is: not refused", await section.locator('.picker-field:has(#chat-attachment) .err').count(), 0);
    await page.locator('#chat-attachment').fill('[data-file="{$file_stem}"]');
    t.check('its name without the extension will do for its place', await section.locator('.picker-field:has(#chat-attachment) .err').count(), 0);
    await page.locator('#chat-attachment').fill('.chip');
    t.check('neither place: said', await section.locator('.picker-field:has(#chat-attachment) .err').textContent(), en['loc.noPlaceholder'].replace('{ph}', '{$file_name}'));
    await page.locator('#chat-attachment').fill('');
    await page.locator('#chat-chatMore').fill('button[data-more]');
    t.check('the template without its place for the id: said', await section.locator('.picker-field:has(#chat-chatMore) .err').textContent(), en['loc.noPlaceholder'].replace('{ph}', '{$chat_id}'));
    await page.locator('#chat-chatMore').fill('');
    await page.locator('#chat-send').fill('[data-test-id="chat-input-wrapper"] >> role=button[name="Send it"]');
    t.check("Playwright's own form, chained: not refused", await section.locator('.picker-field:has(#chat-send) .err').count(), 0);
    await page.locator('#chat-send').fill('');
    const saved = async (): Promise<Record<string, string> | undefined> => ((await settingsOf(h)).copilot as { chatLocators?: Record<string, string> } | undefined)?.chatLocators;
    // Not an unclosed bracket: the browser closes that one itself at the end, as CSS does.
    await page.locator('#chat-composer').fill('span[role=="textbox"]');
    t.truthy('a CSS selector the browser cannot read: said, and not saved', ((await section.locator('.err').textContent()) ?? '').startsWith(en['loc.badCss'].replace('{msg}', '')), await section.locator('.err').textContent());
    await page.waitForTimeout(1_600);
    t.check('nothing saved for it', await saved(), undefined);
    await page.locator('#chat-composer').fill('[data-chat-input-pill] [data-lexical-editor="true"]');
    await waitFor('the box locator saved', async () => ((await saved())?.composer ? true : null), 10_000).catch(() => undefined);
    t.check('a good one: saved after the typing stops, under copilot.chatLocators', [await section.locator('.err').count(), await saved()], [0, { composer: '[data-chat-input-pill] [data-lexical-editor="true"]' }]);
    t.check("the model menu's locators untouched", ((await settingsOf(h)).copilot as { pickerLocators?: unknown } | undefined)?.pickerLocators, undefined);
    await section.locator('.picker-field:has(#chat-composer) button', { hasText: en['loc.default'] }).click();
    await waitFor('the default put back', async () => ((await saved()) === undefined ? true : null), 10_000).catch(() => undefined);
    t.check('"Default": the field empty, nothing saved for it', [await page.locator('#chat-composer').inputValue(), await saved()], ['', undefined]);
  });

  /*
   * Found 2026-11-18 (bug hunt): a save made at once — "Default" pressed, "Must be there" ticked — was written over by
   * the typing's own save, still waiting its 0.9 s, with the older value: the field showed one thing, the file said
   * another. What waits is dropped when a save is made at once.
   */
  await scenario('Settings: a typed save still waiting does not write over one made at once', {}, async (h, page, url) => {
    await page.goto(url('/settings'));
    const locators = page.locator('section#chat-locators');
    await locators.locator('#chat-composer').waitFor();
    type Copilot = { chatLocators?: Record<string, string>; extraSteps?: Array<Record<string, unknown>> };
    const copilotOf = async (): Promise<Copilot> => ((await settingsOf(h)).copilot as Copilot | undefined) ?? {};
    await page.locator('#chat-composer').fill('[data-typed-then-default]');
    await locators.locator('.picker-field:has(#chat-composer) button', { hasText: en['loc.default'] }).click();
    await page.waitForTimeout(1_800);
    t.check('typed, then "Default" at once: the field empty, and nothing saved for it after the pause', [await page.locator('#chat-composer').inputValue(), (await copilotOf()).chatLocators?.composer], ['', undefined]);

    const steps = page.locator('section#chat-steps');
    await steps.getByRole('button', { name: en['steps.add'] }).click();
    const row = steps.locator('.step-row').first();
    await row.waitFor();
    const id = (await row.getAttribute('data-step')) ?? '';
    await page.locator(`#step-name-${id}`).fill('Typed then ticked');
    await page.locator(`#step-locator-${id}`).fill('role=button[name="Chat"]');
    await page.locator(`#step-must-${id}`).check();
    await page.waitForTimeout(1_800);
    const saved = (await copilotOf()).extraSteps?.find((s) => s.id === id);
    t.check('typed, then "Must be there" ticked at once: saved ticked, with what was typed', [saved?.must, saved?.name, saved?.locator], [true, 'Typed then ticked', 'role=button[name="Chat"]']);
  });

  /*
   * A locator that found nothing (operator, 2026-11-17: "after it fails, the user is taken to the place where the
   * locator is updated, the field painted red … the bot saves the page's HTML and gives it to the user"): a banner on
   * every page with the way to its field, the HTML and the text for a chatbot; in Settings the field in red with the
   * same under it, the cursor in it; changed there, the red and the banner go. One that stopped the work takes the
   * operator to its field once, by itself.
   */
  await scenario('A locator that found nothing: the banner, its field in red in Settings, fixed there; taken there once', {}, async (h, page, url) => {
    const { DefaultChatLocators } = await import('../src/transport/locators.js');
    const dir = join(h.runsDir, 'some-run', 'failures');
    mkdirSync(dir, { recursive: true });
    const html = join(dir, 'locator-send-1.html');
    writeFileSync(html, '<!doctype html><html><body><div data-test-id="chat-input-wrapper"></div></body></html>', 'utf8');
    // One the work went on without: the banner, not taken anywhere.
    h.ops.recordLocatorFailure({ key: 'send', locator: DefaultChatLocators.send, why: 'after the message was written in the box', stopped: false, html });
    await waitFor('kept', async () => ((await h.call<unknown[]>('GET', '/locators/failures')).length ? true : null), 10_000).catch(() => undefined);
    await page.goto(url('/system'));
    const banner = page.locator('.locator-failure[data-locator="send"]');
    await banner.waitFor({ timeout: 15_000 });
    t.check('the banner: what was not found, the locator, and the ways on', [
      await banner.locator('strong').textContent(),
      ((await banner.textContent()) ?? '').includes(DefaultChatLocators.send),
      await banner.locator('a', { hasText: en['chatloc.fix'] }).getAttribute('href'),
      // One file for a chatbot (2026-11-18), first: a download link, the attribute there, empty; the interface's language.
      (await banner.locator('a', { hasText: en['chatloc.file'] }).getAttribute('download')) !== null,
      /\/locators\/failures\/send\/chatbot\?lang=en/.test((await banner.locator('a', { hasText: en['chatloc.file'] }).getAttribute('href')) ?? ''),
      await banner.locator('.row > a').first().textContent(),
      // No longer two things to do apart: no HTML link, no text to copy.
      await banner.locator('button', { hasText: /chatbot/i }).count(),
    ], [en['chatloc.warnTitle'].replace('{name}', en['chatloc.send']), true, '/settings?locator=send#chat-locators', true, true, en['chatloc.file'], 0]);
    t.truthy('and the page stayed where it was', page.url().includes('/system'), page.url());

    await banner.locator('a', { hasText: en['chatloc.fix'] }).click();
    await page.waitForURL(/\/settings\?locator=send/, { timeout: 15_000 });
    const field = page.locator('.picker-field[data-locator-field="send"]');
    await field.locator('.locator-failure').waitFor({ timeout: 15_000 });
    await waitFor('the cursor in the field', async () => ((await page.evaluate(() => document.activeElement?.id)) === 'chat-send' ? true : null), 10_000).catch(() => undefined);
    t.check('in Settings: the field in red, the cursor in it, what to do under it, no banner over the page', [
      await field.evaluate((el) => el.classList.contains('locator-failed')),
      await page.evaluate(() => document.activeElement?.id),
      await page.locator('#chat-send').getAttribute('aria-invalid'),
      await field.locator('.locator-failure a', { hasText: en['chatloc.file'] }).count(),
      await page.locator('.locator-failure').count(),
    ], [true, 'chat-send', 'true', 1, 1]);

    await page.locator('#chat-send').fill('#new-send');
    await waitFor('the red gone', async () => ((await field.evaluate((el) => el.classList.contains('locator-failed'))) ? null : true), 15_000).catch(() => undefined);
    t.check('changed there: saved, and the red and its note gone', [((await settingsOf(h)).copilot as { chatLocators?: Record<string, string> } | undefined)?.chatLocators, await field.evaluate((el) => el.classList.contains('locator-failed')), await field.locator('.locator-failure').count()], [{ send: '#new-send' }, false, 0]);
    await page.goto(url('/system'));
    await page.waitForTimeout(1_500);
    t.check('and no banner for it any more', await page.locator('.locator-failure').count(), 0);

    // One that stopped the work: taken to its field, once.
    h.ops.recordLocatorFailure({ key: 'copy', locator: DefaultChatLocators.copy, why: "in Copilot's answers", stopped: true });
    await page.goto(url('/system'));
    const taken = await page.waitForURL(/\/settings\?locator=copy/, { timeout: 20_000 }).then(() => true, () => false);
    t.check('one that stopped the work: taken to its field', [taken, page.url().includes('locator=copy')], [true, true]);
    await page.goto(url('/system'));
    await page.locator('.locator-failure[data-locator="copy"]').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
    t.check('once: back on another page, it stays there, with the banner', [page.url().includes('/system'), await page.locator('.locator-failure[data-locator="copy"] strong').textContent()], [true, en['chatloc.failTitle'].replace('{name}', en['chatloc.copy'])]);
    await page.locator('.locator-failure[data-locator="copy"] button', { hasText: en['chatloc.dismiss'] }).click();
    await waitFor('closed', async () => ((await h.call<unknown[]>('GET', '/locators/failures')).length === 0 ? true : null), 10_000).catch(() => undefined);
    // The list keeps Send's as changed (the page shows none such); Copy's, closed, is gone from it.
    const left = await h.call<Array<{ key: string; changed: boolean }>>('GET', '/locators/failures');
    t.check('closed: gone from the page and from the list; what is left is only the one changed since', [await page.locator('.locator-failure').count(), left.map((x) => [x.key, x.changed])], [0, [['send', true]]]);
  });

  /*
   * The same for the model menu's (operator, 2026-11-24: the models could not be read, and nothing said which locator):
   * the banner, its field in red in "The model menu's locators" with the file for a chatbot, the cursor in it; changed
   * there, the red goes.
   */
  await scenario('A locator of the model menu that found nothing: the banner, its field in red in Settings, fixed there', {}, async (h, page, url) => {
    const { DefaultPickerLocators } = await import('../src/transport/locators.js');
    h.ops.recordLocatorFailure({ key: 'picker:button', locator: DefaultPickerLocators.button, why: 'the model button was not on the page when the list of models was read', stopped: false });
    await waitFor('kept', async () => ((await h.call<unknown[]>('GET', '/locators/failures')).length ? true : null), 10_000).catch(() => undefined);
    await page.goto(url('/system'));
    const banner = page.locator('.locator-failure[data-locator="picker:button"]');
    await banner.waitFor({ timeout: 15_000 });
    t.check('the banner names it as the model menu\'s, and leads to its section', [await banner.locator('strong').textContent(), await banner.locator('a', { hasText: en['chatloc.fix'] }).getAttribute('href'), /\/locators\/failures\/picker%3Abutton\/chatbot/.test((await banner.locator('a', { hasText: en['chatloc.file'] }).getAttribute('href')) ?? '')], [en['chatloc.pickerTitle']!.replace('{name}', en['loc.button']!), '/settings?locator=picker%3Abutton#picker-locators', true]);
    await banner.locator('a', { hasText: en['chatloc.fix'] }).click();
    const field = page.locator('section#picker-locators .picker-field[data-locator-field="button"]');
    await field.locator('.locator-failure').waitFor({ timeout: 15_000 });
    await waitFor('the cursor in the field', async () => ((await page.evaluate(() => document.activeElement?.id)) === 'picker-button' ? true : null), 10_000).catch(() => undefined);
    t.check('its field in red, the cursor in it, the file under it', [await field.evaluate((el) => el.classList.contains('locator-failed')), await page.evaluate(() => document.activeElement?.id), await field.locator('.locator-failure a', { hasText: en['chatloc.file'] }).count()], [true, 'picker-button', 1]);
    await page.locator('#picker-button').fill('#new-model-button');
    await waitFor('the red gone', async () => ((await field.evaluate((el) => el.classList.contains('locator-failed'))) ? null : true), 15_000).catch(() => undefined);
    t.check('changed there: saved, and the red gone', [((await settingsOf(h)).copilot as { pickerLocators?: Record<string, string> } | undefined)?.pickerLocators, await field.locator('.locator-failure').count()], [{ button: '#new-model-button' }, 0]);
  });

  /*
   * "Check the locators" (operator, 2026-11-17): a button in the section; what each locator found under its field —
   * found, not found (and red, with what to do), not on the page then and why — and a line with the count.
   */
  await scenario('Settings: "Check the locators" — what each found under its field, the one not found in red', {}, async (h, page, url) => {
    h.chat.locatorFinds = {
      copy: { key: 'copy', status: 'none', count: 0 },
      stop: { key: 'stop', status: 'not-here', count: 0, note: 'writing' },
      composer: { key: 'composer', status: 'found', count: 1 },
    };
    await page.goto(url('/settings'));
    const section = page.locator('section#chat-locators');
    await section.locator('#chat-composer').waitFor();
    const button = section.locator('.locator-check button', { hasText: en['chatloc.check'] });
    t.check('the button, with its ⓘ', [await button.count(), await section.locator('.locator-check .info-btn').count()], [1, 1]);
    await button.click();
    await section.locator('.locator-check-done').waitFor({ timeout: 20_000 });
    const said = async (key: string): Promise<[string | null, string | null]> => {
      const p = section.locator(`.picker-field[data-locator-field="${key}"] .locator-checked`);
      return [await p.getAttribute('data-status'), await p.textContent()];
    };
    t.check('under each field, what it found', [await said('composer'), await said('copy'), await said('stop')], [
      ['found', `✓ ${en['chatloc.found'].replace('{n}', '1')}`],
      ['none', `✗ ${en['chatloc.notFound']}`],
      ['not-here', `– ${en['chatloc.notHere']} ${en['chatloc.note.writing']}`],
    ]);
    // Every locator but the two set above as not found: counted from the list, which grew with `uploadError` (2026-11-23).
    const { CHAT_LOCATOR_KEYS } = await import('../src/transport/locators.js');
    t.check('and the count', await section.locator('.locator-check-done').textContent(), en['chatloc.checkDone'].replace('{found}', String(CHAT_LOCATOR_KEYS.length - 2)).replace('{none}', '1').replace('{other}', '1'));
    const copy = section.locator('.picker-field[data-locator-field="copy"]');
    await waitFor('the one not found in red', async () => ((await copy.evaluate((el) => el.classList.contains('locator-failed'))) ? true : null), 15_000).catch(() => undefined);
    t.check('the one not found: in red, with what to do under it', [await copy.evaluate((el) => el.classList.contains('locator-failed')), await copy.locator('.locator-failure').count()], [true, 1]);
    t.check('one window, opened and closed again', [h.chat.locatorChecks, h.chat.windows.filter((w) => w.isOpen()).length], [1, 0]);
  });

  /*
   * "Steps to the chat" (operator, 2026-11-17: "what happens if we want to add or remove a step?"): the bot's own, each
   * switched off; one of the operator's own added, filled in, saved as typed; a key the bot cannot press said; a step
   * that failed in red with what to do, its row brought into view by the banner's link, which leads to this section.
   */
  await scenario('Settings: "Steps to the chat" — the bot\'s own switched off, one of your own added and saved, in red when it failed', {}, async (h, page, url) => {
    await page.goto(url('/settings'));
    const section = page.locator('section#chat-steps');
    await section.locator('#step-builtin-popups').waitFor();
    t.check("its own section, after the chat's locators", [await section.locator('h2').textContent(), await page.locator('section.panel').evaluateAll((all) => all.map((s) => s.id).filter((id) => ['chat-locators', 'chat-steps', 'picker-locators'].includes(id)))], [en['steps.title'], ['chat-locators', 'chat-steps', 'picker-locators']]);
    t.check("the bot's own: three, each on, each with its ⓘ", [await section.locator('input[id^="step-builtin-"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked)), await section.locator('.locator-group').first().locator('.info-btn').count()], [[true, true, true], 3]);
    type Copilot = { builtInSteps?: Record<string, boolean>; extraSteps?: Array<Record<string, unknown>> };
    const copilotOf = async (): Promise<Copilot> => ((await settingsOf(h)).copilot as Copilot | undefined) ?? {};
    await page.locator('#step-builtin-nameChat').uncheck();
    await waitFor('naming switched off, saved', async () => ((await copilotOf()).builtInSteps?.nameChat === false ? true : null), 10_000).catch(() => undefined);
    t.check('naming switched off: saved, the others as they were', (await copilotOf()).builtInSteps, { popups: true, feedbackPanel: true, nameChat: false });

    t.check('none of your own yet', await section.getByText(en['steps.none']).count(), 1);
    await section.getByRole('button', { name: en['steps.add'] }).click();
    const row = section.locator('.step-row').first();
    await row.waitFor();
    const id = (await row.getAttribute('data-step')) ?? '';
    await waitFor('the cursor in its name', async () => ((await page.evaluate(() => document.activeElement?.id)) === `step-name-${id}` ? true : null), 5_000).catch(() => undefined);
    t.check('a step added: numbered, the cursor in its name', [await row.locator('.step-head strong').textContent(), await page.evaluate(() => document.activeElement?.id)], [en['steps.number'].replace('{n}', '1'), `step-name-${id}`]);
    t.check('with no locator yet: said', await row.getByText(en['steps.noLocator']).count(), 1);
    await page.locator(`#step-name-${id}`).fill('Chat mode');
    await page.locator(`#step-locator-${id}`).fill('role=button[name="Chat"][pressed=false]');
    await page.locator(`#step-action-${id}`).selectOption('press');
    await page.locator(`#step-key-${id}`).fill('Hyper');
    t.check('a key the bot cannot press: said', await row.locator('.err').textContent(), en['steps.badKey']);
    await page.locator(`#step-key-${id}`).fill('Escape');
    t.check('a key it can: nothing said', await row.locator('.err').count(), 0);
    await page.locator(`#step-must-${id}`).check();
    const saved = await waitFor('the step saved', async () => {
      const s = (await copilotOf()).extraSteps?.[0];
      return s && s.key === 'Escape' && s.must === true && s.name === 'Chat mode' ? s : null;
    }, 10_000).catch(() => null);
    t.check('saved as typed', saved ? [saved.id, saved.name, saved.when, saved.locator, saved.action, saved.key, saved.must, saved.waitSec, saved.off] : null, [id, 'Chat mode', 'message', 'role=button[name="Chat"][pressed=false]', 'press', 'Escape', true, 2, false]);
    await page.locator(`#step-locator-${id}`).fill('//span/parent:div');
    t.check('an XPath axis with one colon: said, as for the chat\'s locators', await row.locator('.err').textContent(), en['loc.twoColons'].split('{axis}').join('parent'));
    await page.locator(`#step-locator-${id}`).fill('role=button[name="Chat"][pressed=false]');

    // A second one, moved above the first.
    await section.getByRole('button', { name: en['steps.add'] }).click();
    await section.locator('.step-row').nth(1).waitFor();
    const second = (await section.locator('.step-row').nth(1).getAttribute('data-step')) ?? '';
    await page.locator(`#step-name-${second}`).fill('Close the upload banner');
    await section.locator('.step-row').nth(1).getByRole('button', { name: en['steps.up'] }).click();
    const order = await waitFor('the order saved', async () => {
      const list = (await copilotOf()).extraSteps ?? [];
      return list.length === 2 && list[0]?.id === second ? list.map((s) => s.id) : null;
    }, 10_000).catch(() => null);
    t.check('moved up: the order on the page and saved', [await section.locator('.step-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-step'))), order], [[second, id], [second, id]]);
    await page.locator(`#step-on-${second}`).uncheck();
    await waitFor('switched off, saved', async () => ((await copilotOf()).extraSteps?.[0]?.off === true ? true : null), 10_000).catch(() => undefined);
    t.check('switched off: kept, faded, saved as off', [await section.locator(`.step-row[data-step="${second}"]`).evaluate((el) => el.classList.contains('step-off')), (await copilotOf()).extraSteps?.[0]?.off], [true, true]);

    await waitFor('its locator saved as it is now', async () => ((await copilotOf()).extraSteps?.find((s) => s.id === id)?.locator === 'role=button[name="Chat"][pressed=false]' ? true : null), 10_000).catch(() => undefined);

    // It failed at work: in red here, and the banner elsewhere leads to it.
    h.ops.recordLocatorFailure({ key: `step:${id}`, name: 'Chat mode', locator: 'role=button[name="Chat"][pressed=false]', why: 'before a message: found nothing within 2 s', stopped: false });
    await page.goto(url('/queue'));
    const banner = page.locator(`.locator-failure[data-locator="step:${id}"]`);
    await banner.waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.check('the banner: the step by its name', await banner.locator('strong').textContent(), en['chatloc.warnTitle'].replace('{name}', 'Chat mode'));
    t.check('its "Fix in Settings": to the steps\' section, the step named', await banner.getByRole('link', { name: en['chatloc.fix'] }).getAttribute('href'), `/settings?locator=step%3A${id}#chat-steps`);
    await banner.getByRole('link', { name: en['chatloc.fix'] }).click();
    const red = page.locator(`.step-row[data-step="${id}"]`);
    await waitFor('the step in red', async () => ((await red.evaluate((el) => el.classList.contains('locator-failed')).catch(() => false)) ? true : null), 15_000).catch(() => undefined);
    t.check('the step that failed: in red, what to do under it, the cursor in its locator', [await red.evaluate((el) => el.classList.contains('locator-failed')), await red.locator('.locator-failure').count(), await page.evaluate(() => document.activeElement?.id)], [true, 1, `step-locator-${id}`]);
  });

  /*
   * The bars on top in narrow windows (operator, 2026-10-24: "the Queue button is not seen on the chat's page; see that
   * the navigation wraps well on small screens; Appearance and Language always on one line together, unless there is not
   * room for both"): every link and both buttons on screen at every width, wrapped rather than hidden or scrolled away,
   * the two buttons side by side, and no page wider than its window.
   */
  await scenario('the bars on top in narrow windows: every link on screen, Appearance and Language together', {}, async (_h, page, url) => {
    for (const lang of ['en', 'bg']) {
      await page.evaluate((l) => localStorage.setItem('cop.locale', l), lang).catch(() => undefined);
      for (const [path, bar] of [['/', '.wb-menu'], ['/settings', '.top nav']] as const) {
        await page.goto(url(path));
        await page.locator(`${bar} .nav-pair`).waitFor();
        for (const width of [360, 480, 640, 900, 1280]) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(150);
          // Written inline: a named function in here is wrapped by the bundler in a helper the page does not have.
          const seen = await page.evaluate((sel) => {
            const nav = document.querySelector(sel)!;
            const parts = [...nav.querySelectorAll(':scope > a'), ...nav.querySelectorAll('.nav-pair > *')];
            const onScreen = parts.every((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().left >= -1 && el.getBoundingClientRect().right <= window.innerWidth + 1 && getComputedStyle(el).display !== 'none');
            const [a, b] = [...nav.querySelectorAll('.nav-pair > *')].map((el) => el.getBoundingClientRect());
            const room = nav.getBoundingClientRect().width >= a!.width + b!.width + 4;
            return { onScreen, together: !room || Math.abs(a!.top - b!.top) < 4, over: document.documentElement.scrollWidth - document.documentElement.clientWidth };
          }, bar);
          t.check(`${lang} ${path} at ${width}px: every link and both buttons on screen, the two together, nothing wider than the window`, [seen.onScreen, seen.together, seen.over <= 1], [true, true, true]);
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  /*
   * The queue of tasks (operator, 2026-10-24): written on its page — what to do, its model, where it works, the earlier
   * tasks it depends on — then run; one that fails takes the one that depends on it with it, the rest are said as they
   * end, each with its chat to open; "Run again", editing and taking one out.
   */
  await scenario('the queue: tasks written with their model and what they depend on, run, one failed and the one after it skipped', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Auto' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    await h.call('POST', '/models/refresh');
    await page.goto(url('/queue'));
    await page.locator('#queue-prompt').waitFor();
    t.check('"Queue" in the bar, after "Chat", and it is this page', [await page.locator('nav a').evaluateAll((as) => as.map((a) => a.textContent?.trim() ?? '').slice(0, 3)), await page.locator('nav a[aria-current="page"]').textContent()], [[en['nav.workbench'], en['nav.queue'], en['nav.defaults']], en['nav.queue']]);
    t.check('empty, said so; nothing to run', [await page.locator('#queue').getByText(en['q.empty']).count(), await page.getByRole('button', { name: en['q.run'] }).isDisabled()], [1, true]);

    // Nothing earlier to depend on: no "Depends on" at all (operator, 2026-10-24: its "no earlier task" said nothing).
    t.check('the first task: no "Depends on"', await page.locator('.queue-depends').count(), 0);
    // Two chats: the model is the lead's, the worker's own beside it, and no review of its own (the lead judges).
    await page.locator('#queue-lead').check();
    t.check('"Two chats": the lead\'s model, the worker\'s, and no review', [await page.locator('label[for="queue-model"]').textContent(), await page.locator('#queue-worker-model').count(), await page.locator('#queue-review').count()], [en['q.leadModel'], 1, 0]);
    await page.locator('#queue-lead').uncheck();
    t.check('one chat: the review, and its model while it is ticked', [await page.locator('#queue-review').isChecked(), await page.locator('#queue-review-model').count(), await page.locator('#queue-worker-model').count()], [true, 1, 0]);
    await page.locator('#queue-name').fill('Summary');
    await page.locator('#queue-prompt').fill('Find the old report and summarise it.');
    await page.locator('#queue-model').selectOption('Think deeper');
    await page.locator('#queue-review').uncheck();
    t.check('unticked, the review\'s model goes', await page.locator('#queue-review-model').count(), 0);
    // Not about plans: the work at once ("Plan first" is on for a new task since 2026-10-26).
    await page.locator('#queue-plan').uncheck();
    await page.getByRole('button', { name: en['q.add'] }).click();
    await page.locator('.queue-item').first().waitFor();
    await page.locator('#queue-prompt').fill('Turn the summary into a slide.');
    await page.locator('#queue-lead').check();
    await page.locator('#queue-worker-model').selectOption('Think deeper');
    t.check('a second task: "Depends on" offers the first, by its name', await page.locator('.queue-dep').allTextContents(), ['#1 Summary']);
    await page.locator('.queue-dep input').first().check();
    // Not about plans: the work at once ("Plan first" is on for a new task since 2026-10-26).
    await page.locator('#queue-plan').uncheck();
    await page.getByRole('button', { name: en['q.add'] }).click();
    await page.locator('.queue-item').nth(1).waitFor();
    const meta = await page.locator('.queue-item .queue-meta').allTextContents();
    t.check('two tasks, waiting; the first by its name, on its model; the second two chats, depending on the first', [
      await page.locator('.queue-item .queue-status').allTextContents(),
      await page.locator('.queue-item .queue-title').allTextContents(),
      meta[0]!.includes('Think deeper'),
      meta[1]!.includes(en['q.leadOn']) && meta[1]!.includes(en['q.workerIs'].replace('{model}', 'Think deeper')) && meta[1]!.includes(en['q.dependsOnList'].replace('{list}', '#1')),
    ], [[en['q.waiting'], en['q.waiting']], ['Summary', 'Turn the summary into a slide.'], true, true]);
    const saved = (await h.call<{ items: Array<Record<string, unknown>> }>('GET', '/queue')).items;
    t.check('kept as written: the name, two chats with the worker\'s model, no review', [saved[0]!.name, saved[0]!.review, saved[1]!.lead, saved[1]!.workerModel, saved[1]!.review], ['Summary', false, true, 'Think deeper', false]);
    t.check('the form empty again for the next', [await page.locator('#queue-prompt').inputValue(), await page.locator('#queue-name').inputValue()], ['', '']);

    // The picture: a dot a task, a thread from the first to the second, the names when asked for, one on pointing.
    const graph = page.locator('.queue-graph');
    t.check('the picture: two dots, numbered, and one thread between them', [await graph.locator('.qg-task').count(), await graph.locator('.qg-n').allTextContents(), await graph.locator('svg[role="img"] path.qg-thread').count()], [2, ['1', '2'], 1]);
    t.check('no names on it until asked for', await graph.locator('.qg-name').count(), 0);
    await graph.locator('.qg-task').first().hover();
    t.check('pointing at a dot: its number and name', ((await graph.locator('.qg-tip strong').textContent()) ?? '').replace(/\s+/g, ' ').trim(), '1. Summary');
    await page.mouse.move(0, 0);
    await graph.getByLabel(en['q.showNames']).check();
    t.check('"Show all names": every name under its dot', await graph.locator('.qg-name').allTextContents(), ['Summary', 'Turn the summa…']);

    // Editing a task: its words in the form, under its number; "Cancel" leaves it as it was.
    await page.locator('.queue-item').nth(1).getByRole('button', { name: en['q.edit'] }).click();
    t.check('"Edit": the task in the form, under its number', [await page.locator('#queue-add-title').textContent(), await page.locator('#queue-prompt').inputValue()], [en['q.editTitle'].replace('{n}', '2'), 'Turn the summary into a slide.']);
    await page.getByRole('button', { name: en['q.cancel'] }).click();

    h.chat.script(reply.steps('Get-ChildItem'), reply.blocked());
    await page.getByRole('button', { name: en['q.run'] }).click();
    await page.getByRole('button', { name: en['q.stop'] }).waitFor({ timeout: 10_000 }).catch(() => undefined);
    await waitFor('the queue to end', async () => ((await h.call<{ running: boolean }>('GET', '/queue')).running ? null : true), 60_000).catch(() => undefined);
    await page.getByRole('button', { name: en['q.run'] }).waitFor({ timeout: 15_000 });
    await page.locator('.queue-item.is-skipped').waitFor({ timeout: 15_000 });
    t.check('the first failed, the second skipped for it, and why', [await page.locator('.queue-item .queue-status').allTextContents(), await page.locator('.queue-item').nth(1).locator('.queue-why').textContent()], [
      [en['q.failed'], en['q.skipped']],
      'it depends on "Summary", which failed',
    ]);
    t.check('the one that ran has its chat to open; the skipped one none', [await page.locator('.queue-item').nth(0).getByRole('link', { name: en['q.openChat'] }).count(), await page.locator('.queue-item').nth(1).getByRole('link', { name: en['q.openChat'] }).count()], [1, 0]);
    t.check('said under the button', await page.locator('.queue-controls [role="status"]').textContent(), en['q.counts'].replace('{waiting}', '0').replace('{done}', '0').replace('{failed}', '2'));

    await page.locator('.queue-item').nth(1).getByRole('button', { name: en['q.again'] }).click();
    await page.locator('.queue-item.is-waiting').waitFor({ timeout: 5_000 });
    t.check('"Run again": the skipped one waits again', await page.locator('.queue-item .queue-status').allTextContents(), [en['q.failed'], en['q.waiting']]);
    await page.locator('.queue-item').nth(0).getByRole('button', { name: en['q.remove'] }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
    await waitFor('the first taken out', async () => ((await h.call<{ items: unknown[] }>('GET', '/queue')).items.length === 1 ? true : null), 10_000).catch(() => undefined);
    const left = (await h.call<{ items: Array<{ prompt: string; dependsOn: string[] }> }>('GET', '/queue')).items;
    t.check('"Remove": taken out, and the one that depended on it no longer does', left.map((x) => [x.prompt, x.dependsOn]), [['Turn the summary into a slide.', []]]);
    await page.locator('.queue-item').nth(1).waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
    t.check('and the page agrees', await page.locator('.queue-item').count(), 1);
  });

  /*
   * The queue while a message sent from the chat works (operator, 2026-10-25: "I think of another task for after it, go
   * to Queue and add it; the new one starts after the one running"), and a task's skill: what works is said above the
   * list, "Add" reads that it starts after it and starts the queue, the task waits as a task that waits, then runs, with
   * its skill, and the list says so.
   */
  /*
   * Third hunt (2026-11-20): the edit form was sent with the list of the last poll, not with the task as it was when
   * "Edit" was pressed — another tab's change to the same task, read meanwhile, was undone by a save that changed only
   * the model; and a task taken out in another tab came back as a new one.
   */
  await scenario('the queue: saving an edit keeps what another tab changed meanwhile, and a task taken out stays out', { copilot: { defaultModel: 'Auto' } }, async (h, page, url) => {
    await h.call('PUT', '/queue', { items: [{ id: 'q1', prompt: 'Write the summary.', model: 'Auto', dependsOn: [] }, { id: 'q2', prompt: 'Write the slides.', model: 'Auto', dependsOn: [] }] });
    await page.goto(url('/queue'));
    await page.locator('.queue-item').nth(0).getByRole('button', { name: en['q.edit'] }).click();
    // Another tab changes what task 1 does, and the page reads it before Save.
    const now = (await h.call<{ items: Array<Record<string, unknown>> }>('GET', '/queue')).items;
    await h.call('PUT', '/queue', { items: now.map((x) => (x.id === 'q1' ? { ...x, prompt: 'Write the summary, in Bulgarian.' } : x)), seen: now });
    await page.waitForTimeout(7_000);
    await page.locator('#queue-name').fill('Summary');
    await page.getByRole('button', { name: en['q.save'], exact: true }).click();
    await waitFor('the name saved', async () => ((await h.call<{ items: Array<{ id: string; name?: string }> }>('GET', '/queue')).items.find((x) => x.id === 'q1')?.name === 'Summary' ? true : null), 10_000).catch(() => undefined);
    const after = (await h.call<{ items: Array<{ id: string; name?: string; prompt: string }> }>('GET', '/queue')).items.find((x) => x.id === 'q1');
    t.check("the name saved, the other tab's words kept", [after?.name, after?.prompt], ['Summary', 'Write the summary, in Bulgarian.']);

    // Task 2 taken out in another tab while its edit is open: said, not added back.
    await page.locator('.queue-item').nth(1).getByRole('button', { name: en['q.edit'] }).click();
    const list = (await h.call<{ items: Array<Record<string, unknown>> }>('GET', '/queue')).items;
    await h.call('PUT', '/queue', { items: list.filter((x) => x.id !== 'q2'), seen: list });
    await page.waitForTimeout(7_000);
    await page.locator('#queue-name').fill('Slides');
    await page.getByRole('button', { name: en['q.save'], exact: true }).click();
    await page.waitForTimeout(1_000);
    const ids = (await h.call<{ items: Array<{ id: string }> }>('GET', '/queue')).items.map((x) => x.id);
    t.check('the task taken out is not added back', ids, ['q1']);
    t.truthy('and the page says why', ((await page.locator('.err').allTextContents()).join(' ')).includes(en['q.editGone']!), await page.locator('.err').allTextContents());
  });

  await scenario('the queue while the chat works: a task added starts after it, with its skill', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Auto' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    await h.call('POST', '/models/refresh');
    await h.call('PUT', '/skills', { skills: [{ name: 'new-test', description: 'Adding an automated test', text: 'Tests live in tests/e2e, one file per page.', projectDir: '' }] });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let queueText = '';
    h.chat.script(
      async () => {
        await held;
        return reply.steps(write('chat.txt', 'chat'));
      },
      reply.done('I wrote chat.txt in the project folder, holding the word chat, as the message asked.'),
      (m) => {
        queueText = m.text;
        return reply.done('I wrote the test for the login page in tests/e2e, as the skill says.');
      },
    );
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create chat.txt holding the word chat.', model: 'Think deeper' });
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/queue'));
    const busy = page.locator('.queue-busy');
    t.truthy('what works in the chat is said above the list, with the way to it', await appears(busy, 15_000) && ((await busy.textContent()) ?? '').includes(en['q.busyIdle']!.replace('{what}', en['q.busyChat']!.replace('{title}', 'Create chat.txt holding the word chat.'))) && (await busy.getByRole('link', { name: en['q.openChat']! }).count()) === 1, await busy.textContent().catch(() => ''));
    // The skill, as the chat's box offers it: none, or one of Settings'; and the way to Settings' skills beside it.
    t.check('the skill: none, or /new-test; "+ Skills" beside it', [await page.locator('#queue-skill option').allTextContents(), await page.locator('.queue-skill-pick a').getAttribute('href')], [[en['chat.skillNone'], '/new-test'], '/settings#skills']);
    await page.locator('#queue-prompt').fill('Add a test for the login page.');
    await page.locator('#queue-model').selectOption('Think deeper');
    await page.locator('#queue-review').uncheck();
    // Not about plans: the work at once ("Plan first" is on for a new task since 2026-10-26).
    await page.locator('#queue-plan').uncheck();
    await page.locator('#queue-skill').selectOption('new-test');
    const add = page.getByRole('button', { name: en['q.addAfter']!, exact: true });
    t.truthy('"Add" says it starts after the work in progress', await appears(add, 5_000), await page.locator('#queue-add .row button').allTextContents());
    await add.click();
    await page.locator('.queue-item').first().waitFor();
    await waitFor('the queue to be running', async () => ((await h.call<{ running: boolean }>('GET', '/queue')).running ? true : null), 10_000).catch(() => undefined);
    await page.getByRole('button', { name: en['q.stop']! }).waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.check('added and started: the task waits, and its skill is shown', [await page.locator('.queue-item .queue-status').allTextContents(), ((await page.locator('.queue-item .queue-meta').textContent()) ?? '').includes(en['q.skillIs']!.replace('{name}', 'new-test')), (await h.call<{ items: Array<{ skill?: string }> }>('GET', '/queue')).items[0]!.skill], [[en['q.waiting']], true, 'new-test']);
    await waitFor('the line to say the queue waits', async () => ((await busy.textContent().catch(() => '')) ?? '').includes(en['q.busyRunning']!.split('{what}')[0]!) || null, 10_000).catch(() => undefined);
    t.truthy('the line says the queue waits for it', ((await busy.textContent()) ?? '').includes(en['q.busyRunning']!.replace('{what}', en['q.busyChat']!.replace('{title}', 'Create chat.txt holding the word chat.'))), await busy.textContent());
    release();
    await page.locator('.queue-item.is-done').waitFor({ timeout: 60_000 });
    t.truthy('once the message ended, the task ran and was done, sent with its skill', queueText.includes('## Skill: new-test'), queueText.slice(-500));
    await busy.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('and nothing is said to be working any more', await busy.count(), 0);
  });

  /*
   * A task of the queue that waits for the operator (operator, 2026-10-26): its plan unanswered for as long as the queue
   * allows, it is set aside — "Waits for you", its plan kept on its card on the queue's page and under its message in
   * its chat — and approved there later, it waits to carry on first.
   */
  await scenario('the queue: a plan nobody approves in time is set aside, its card kept, approved later', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Auto' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    await h.call('PUT', '/queue/settings', { parkAfterSec: 2 });
    await h.call('PUT', '/queue', { items: [{ id: 'p1', name: 'Planned', prompt: 'Write plan.txt holding plan.', model: 'Think deeper', dependsOn: [], branch: 'folder', review: false, plan: true }] });
    h.chat.script(reply.plan({ files: ['plan.txt'] }));
    await h.call('POST', '/queue/run');
    await waitFor('the plan to be set aside', async () => ((await h.call<{ running: boolean; items: Array<{ status: string }> }>('GET', '/queue')).items[0]!.status === 'parked' ? true : null), 60_000);
    await page.goto(url('/queue'));
    const row = page.locator('.queue-item').first();
    await row.locator('.pk').waitFor();
    t.check('the wait before a task is set aside, as set', await page.locator('#queue-park-after').inputValue(), '2');
    t.check('"Waits for you", and its plan on its card', [(await row.locator('.queue-status').textContent())?.trim(), await row.locator('.pk .plan-view').count(), (await row.locator('.pk-head strong').textContent())?.trim()], [en['q.parked'], 1, en['pk.title']]);
    const parkedCopied = await copiedFrom(page, row.locator('.pk'));
    t.truthy('"Copy all": since when it waits, for what, and the plan', parkedCopied.startsWith(`${en['pk.title']}\n\n`) && parkedCopied.includes(en['pk.waitsPlan']!) && parkedCopied.includes(`## ${en['pm.approach']}`), parkedCopied);
    t.check('"Plan first" is on for a new task', await page.locator('#queue-plan').isChecked(), true);
    // Under its message in its chat too.
    const sessionId = (await h.call<{ items: Array<{ sessionId?: string }> }>('GET', '/queue')).items[0]!.sessionId!;
    const chat = await page.context().newPage();
    await chat.goto(url('/'));
    await chat.evaluate((id) => localStorage.setItem('cop.chat.thread', id), sessionId);
    await chat.reload();
    await chat.locator('.cs-parked .pk').waitFor({ timeout: 15_000 });
    t.check('in its chat, the same card under its message', await chat.locator('.cs-parked .pk').getByRole('button', { name: en['pk.approve']!, exact: true }).count(), 1);
    await chat.close();
    t.check('"Ask for another plan" waits for a note', await row.getByRole('button', { name: en['pk.revise']!, exact: true }).isDisabled(), true);
    // The same note and button as on the plan's card (2026-11-02): what the note is for, the pointer and the ⓘ saying how.
    t.check('the note and its button as on the plan\'s card', [(await row.locator('.pk .pm-note-hint').textContent())?.trim(), await row.getByRole('button', { name: en['pk.revise']!, exact: true }).getAttribute('title'), await row.getByRole('button', { name: en['info.about']!.replace('{name}', en['pk.revise']!), exact: true }).count()], [en['pm.noteHint'], en['pm.reviseOffWhy'], 1]);
    await row.getByLabel(en['pm.note']!).fill('Keep it short.');
    t.check('with a note, "Ask for another plan" is on', await row.getByRole('button', { name: en['pk.revise']!, exact: true }).isEnabled(), true);
    // Pressed (2026-10-26): its other answers and the note off, "Approve" marked, while the answer goes.
    let releaseAnswer!: () => void;
    const answerHeld = new Promise<void>((r) => (releaseAnswer = r));
    const parkedAnswers = /\/api\/queue\/items\/[^/]+\/answer$/;
    await page.route(parkedAnswers, async (r) => {
      await answerHeld;
      await r.fallback();
    });
    await row.getByRole('button', { name: en['pk.approve']!, exact: true }).click();
    await row.locator('.pk [data-chosen="sending"]').waitFor({ timeout: 5_000 });
    t.check('approving: "Approve" marked, "Ask for another plan", "Stop" and the note off', [await row.getByRole('button', { name: en['pk.approve']!, exact: true }).getAttribute('data-chosen'), await row.getByRole('button', { name: en['pk.revise']!, exact: true }).isDisabled(), await row.getByRole('button', { name: en['pk.stop']!, exact: true }).isDisabled(), await row.getByLabel(en['pm.note']!).isDisabled()], ['sending', true, true, true]);
    releaseAnswer();
    await page.unroute(parkedAnswers);
    await waitFor('the task to wait to carry on', async () => ((await row.locator('.queue-status').textContent())?.trim() === en['q.waiting'] ? true : null), 10_000).catch(() => undefined);
    const after = (await h.call<{ items: Array<{ status: string; resume?: boolean }> }>('GET', '/queue')).items[0]!;
    t.check('approved: it waits to carry on first, and the card has gone', [after.status, after.resume, (await row.locator('.queue-status').textContent())?.trim(), await row.locator('.pk').count()], ['waiting', true, en['q.waiting'], 0]);
  });

  // "Stop the queue" pressed while its task works (2026-10-26, as the chat's "Stop"): off, its dots going round, until it has stopped.
  await scenario('the queue stopped while its task works: "Stopping the queue." until it has stopped', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Auto' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    h.chat.script(async () => {
      await answered;
      return reply.steps(write('q.txt', 'q'));
    });
    await h.call('PUT', '/queue', { items: [{ id: 'q1', prompt: 'Create q.txt holding q.', model: 'Think deeper', dependsOn: [], branch: 'folder', review: false }] });
    await page.goto(url('/queue'));
    await page.getByRole('button', { name: en['q.run']!, exact: true }).click();
    const stopQueue = page.getByRole('button', { name: en['q.stop']!, exact: true });
    await stopQueue.waitFor({ timeout: 10_000 });
    await waitFor('the task to be answering', async () => (h.chat.pending === 0 ? true : null), 20_000).catch(() => undefined);
    await stopQueue.click();
    const button = page.locator('.queue-controls button').first();
    const word = en['q.stopping']!;
    await waitFor('the button to say it is stopping', async () => (((await button.textContent()) ?? '').startsWith(word) ? true : null), 10_000).catch(() => undefined);
    t.check('pressed: off, "Stopping the queue" with its dots', [await button.isDisabled(), /^Stopping the queue\.{1,3}$/.test(((await button.textContent()) ?? '').trim())], [true, true]);
    answer();
    // It waits to carry on in its own chat at the next run (2026-11-18): marked stopped, what depended on it was skipped.
    await page.locator('.queue-item.is-waiting .queue-why').waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: en['q.run']!, exact: true }).waitFor({ timeout: 10_000 });
    t.check('stopped: the task waits to carry on and says so, and "Run the queue" is back, to carry it on', [
      await page.locator('.queue-item .queue-status').allTextContents(),
      ((await page.locator('.queue-item .queue-why').textContent()) ?? '').includes('it carries on from where it stopped'),
      await page.getByRole('button', { name: en['q.run']!, exact: true }).isDisabled(),
    ], [[en['q.waiting']], true, false]);
  });

  await scenario('Settings: every ⓘ says what its field is for; in Execution each number its default, each list all its choices', {}, async (h, page, url) => {
    await page.goto(url('/settings'));
    await page.locator('#execution input#max-iterations').waitFor();
    await page.locator('#gap-on').check();
    await page.locator('#gap-random').check();
    await page.locator('#gap-max').waitFor();
    /** The ⓘ of the field whose control has this id, opened: its text; closed again after. */
    const tipOf = async (id: string): Promise<string> => {
      const button = page.locator('.settings-field').filter({ has: page.locator(`[id="${id}"]`) }).locator('.info-btn').first();
      await button.click();
      const pop = page.locator('.info-pop');
      await pop.waitFor({ timeout: 3_000 });
      const text = ((await pop.textContent()) ?? '').trim();
      await button.click();
      await pop.waitFor({ state: 'detached', timeout: 3_000 }).catch(() => undefined);
      return text;
    };
    const defaults: Record<string, number> = { 'auto-continue': 3, 'min-approaches': 2, 'max-review-rounds': 2, 'retry-blocked': 2, 'max-iterations': 60, 'max-minutes': 240, 'max-subtasks': 20, 'reply-timeout': 900, 'max-message-chars': 120000, 'gap-sec': 60, 'gap-max': 90 };
    const noDefault: string[] = [];
    for (const [id, value] of Object.entries(defaults)) {
      const text = await tipOf(id);
      if (!new RegExp(`Default[^.:]*: ${value}\\b`).test(text)) noDefault.push(`${id}: ${text.slice(-80)}`);
    }
    t.check('each number of Execution says its default in its ⓘ', noDefault, []);
    const unnamed: string[] = [];
    for (const id of ['isolation', 'start-mode', 'network-fetch']) {
      const text = await tipOf(id);
      for (const label of await page.locator(`select#${id} option`).allTextContents()) {
        const head = label.split(' — ')[0]!.trim();
        if (!text.includes(head)) unnamed.push(`${id}: ${head}`);
      }
    }
    t.check('each list of Execution names every one of its choices in its ⓘ', unnamed, []);
    {
      const button = page.locator('.settings-field').filter({ has: page.locator('[id="network-fetch"]') }).locator('.info-btn').first();
      await button.click();
      const bold = await page.locator('.info-pop strong').allTextContents();
      await button.click();
      const heads = (await page.locator('select#network-fetch option').allTextContents()).map((l) => l.split(' — ')[0]!.trim());
      t.truthy('a choice that opens its paragraph is in bold', heads.every((x) => bold.includes(x)), { bold, heads });
    }
    const buttons = page.locator('main .info-btn');
    const thin: string[] = [];
    const n = await buttons.count();
    for (let i = 0; i < n; i++) {
      const b = buttons.nth(i);
      await b.scrollIntoViewIfNeeded();
      await b.click();
      const pop = page.locator('.info-pop');
      await pop.waitFor({ timeout: 3_000 });
      const title = ((await pop.locator('.pop-title').textContent()) ?? '').trim();
      const body = ((await pop.textContent()) ?? '').replace(title, '').trim();
      if (body.length < 80) thin.push(`${title}: ${body}`);
      await b.click();
      await pop.waitFor({ state: 'detached', timeout: 3_000 }).catch(() => undefined);
    }
    t.truthy('every ⓘ on the page opens', n >= 25, n);
    t.check('and says more than a few words', thin, []);
  });

  /*
   * The programs the bot may start (operator, 2026-10-26: "a way to add and switch off the programs the bot uses; az, for
   * reference only"): a name with a folder said and not saved; az added from Settings goes on the list read only, under
   * the platforms with its name and the note on signing in; "Ask me each time" saved; gh, with no rule, only asked
   * about; one taken off after asking; the last never; the defaults put back.
   */
  await scenario('Settings: programs the bot may start — az added read only, its mode, one taken off, the defaults back', {}, async (h, page, url) => {
    type Exec = { allowedPrograms?: string[]; readOnlyPrograms?: string[]; runWithoutAsking?: string[] };
    const settings = async (): Promise<Exec> => (await h.call<{ raw: { execution?: Exec } }>('GET', '/settings')).raw.execution ?? {};
    const defaults = RunConfigSchema.parse({}).execution.allowedPrograms;
    await page.goto(url('/settings'));
    const section = page.locator('#programs');
    await section.locator('.prog-chip').first().waitFor();
    t.check('the list as the bot comes with it, as chips', await section.locator('.prog-chip code').count(), defaults.length);
    const shown = await section.locator('.prog-chip code').allTextContents();
    t.check('in the order of their names (2026-10-27), whatever the file\'s order', shown, [...shown].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
    t.truthy('…which is not the file\'s own', shown.join() !== defaults.filter((p) => shown.includes(p)).join(), shown.slice(0, 6));
    const add = section.locator('#prog-add');
    const addButton = section.getByRole('button', { name: en['prog.addButton']!, exact: true });
    await add.fill('C:\\tools\\az.exe');
    await addButton.click();
    await section.locator('.err').waitFor();
    t.check('a name with a folder: said, and nothing saved', [((await section.locator('.err').textContent()) ?? '').trim(), (await settings()).allowedPrograms], [en['prog.badName'], undefined]);
    await add.fill('az');
    await add.press('Enter');
    const mode = section.locator('#prog-mode-az');
    await mode.waitFor();
    await waitFor('az to be saved', async () => ((await settings()).allowedPrograms?.includes('az') ? true : null), 10_000);
    const saved = await settings();
    const row = section.locator('.prog-platform').filter({ has: page.locator('#prog-mode-az') });
    t.check('az added: on the list, read only, under the platforms with its name, the note on signing in shown', [saved.allowedPrograms?.length, saved.readOnlyPrograms, await mode.inputValue(), ((await row.textContent()) ?? '').includes('Azure (az)'), await section.locator('.prog-note').count()], [defaults.length + 1, ['az'], 'read-only', true, 1]);
    t.check('its three ways, the ask one first', await mode.locator('option').allTextContents(), [en['prog.modeAsk'], en['prog.modeReadOnly'], en['prog.modeRun']]);
    // Run without asking (operator, 2026-10-28: "az asks again although it is on the list"): confirmed first, then saved.
    await mode.selectOption('run');
    const sure = page.getByRole('alertdialog');
    await sure.waitFor({ timeout: 5_000 });
    t.truthy('running it without asking is confirmed first, naming it', ((await sure.textContent()) ?? '').includes('Azure (az)'), await sure.textContent());
    await sure.getByRole('button', { name: 'OK' }).click();
    await waitFor('run without asking to be saved', async () => ((await settings()).runWithoutAsking?.includes('az') ? true : null), 10_000).catch(() => undefined);
    t.check('"Run without asking": saved, not read only any more, the note says it', [(await settings()).runWithoutAsking, (await settings()).readOnlyPrograms, await mode.inputValue(), await section.locator('.prog-run-note').count()], [['az'], [], 'run', 1]);
    await mode.selectOption('ask');
    await waitFor('the mode to be saved', async () => ((await settings()).readOnlyPrograms?.length === 0 && (await settings()).runWithoutAsking?.length === 0 ? true : null), 10_000);
    t.check('"Ask me each time": neither read only nor without asking, the notes gone, az still on the list', [(await settings()).readOnlyPrograms, (await settings()).runWithoutAsking, await section.locator('.prog-note').count(), (await settings()).allowedPrograms?.includes('az')], [[], [], 0, true]);
    await add.fill('gh');
    await addButton.click();
    await section.locator('#prog-mode-gh').waitFor();
    t.check('gh, with no rule: asked about each time, with no "read only" to choose, "without asking" there', [await section.locator('#prog-mode-gh').inputValue(), await section.locator('#prog-mode-gh option').allTextContents()], ['ask', [en['prog.modeAsk'], en['prog.modeRun']]]);
    await add.fill('GH.exe');
    await addButton.click();
    await waitFor('"already on the list"', async () => (((await section.locator('.err').textContent().catch(() => '')) ?? '').includes('gh') ? true : null), 5_000).catch(() => undefined);
    t.check('the same program again: said, not added twice', [((await section.locator('.err').textContent()) ?? '').trim(), (await settings()).allowedPrograms?.filter((x) => x === 'gh').length], [en['prog.already']!.replace('{name}', 'gh'), 1]);
    // Taken off after asking; a command that starts it is refused from then on.
    const tar = section.locator('.prog-chip').filter({ has: page.locator('code', { hasText: /^tar$/ }) });
    await tar.getByRole('button').click();
    const confirm = page.getByRole('alertdialog');
    await confirm.waitFor();
    await confirm.getByRole('button', { name: en['prog.removeOk']!, exact: true }).click();
    await waitFor('tar to be taken off', async () => ((await settings()).allowedPrograms?.includes('tar') === false ? true : null), 10_000);
    t.check('tar taken off, after asking', [(await settings()).allowedPrograms?.includes('tar'), await tar.count()], [false, 0]);
    // The last one stays: an empty list would let a command start anything.
    const raw = (await h.call<{ raw: Record<string, unknown> }>('GET', '/settings')).raw;
    await h.call('PUT', '/settings', { ...raw, execution: { ...((raw.execution as Record<string, unknown>) ?? {}), allowedPrograms: ['git'], readOnlyPrograms: [] } });
    await page.reload();
    await section.locator('.prog-chip').first().waitFor();
    const lastOne = section.locator('.prog-chip').getByRole('button');
    t.check('one left: its ✕ off, saying why', [await section.locator('.prog-chip').count(), await lastOne.isDisabled(), await lastOne.getAttribute('title')], [1, true, en['prog.lastWhy']]);
    await section.getByRole('button', { name: en['prog.restore']!, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
    await waitFor('the defaults back', async () => ((await settings()).allowedPrograms === undefined ? true : null), 10_000);
    await waitFor('the chips back', async () => ((await section.locator('.prog-chip').count()) === defaults.length ? true : null), 10_000).catch(() => undefined);
    t.check('the defaults back: the lists gone from the file, the chips as the bot comes with them', [(await settings()).allowedPrograms, (await settings()).readOnlyPrograms, (await settings()).runWithoutAsking, await section.locator('.prog-chip').count()], [undefined, undefined, undefined, defaults.length]);
  });

  /*
   * az set to read only, in the conversation (2026-10-26): a command that changes something is refused and the chat is
   * told why, with nobody asked; one the bot cannot read waits on a card that says so, in a run without asking too, and
   * is skipped there. Nothing here starts az.
   */
  await scenario('az read only in the chat: a change refused back to the chat, one that cannot be read asked on a card that says so', { execution: { mode: 'unattended', isolation: 'none-accepted', allowedPrograms: [...RunConfigSchema.parse({}).execution.allowedPrograms, 'az'], readOnlyPrograms: ['az'] } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: "Look at the web app's log.", model: 'Think deeper' });
    h.chat.script(
      reply.steps('az webapp create -n app -g rg -p plan'),
      reply.steps('az webapp log tail -n app -g rg'),
      reply.done('The change was refused because az is read only here, and the log was not read: the operator skipped it.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-ask').filter({ hasText: 'az webapp log tail' });
    await card.waitFor({ timeout: 30_000 });
    // What the chat is sent of a step goes in the attached report, with the message.
    const told = h.chat.sent.map((m) => [m.text, ...Object.values(m.attached)].join('\n')).find((x) => x.includes('az webapp create')) ?? '';
    t.truthy('the change was refused, and the chat told why, with nobody asked', /changes something, and az is set to read only here/.test(told), told.slice(0, 400));
    t.check('the card: Azure, the read-only note, and no "run the rest"', [((await card.textContent()) ?? '').includes('Azure (az)'), await card.locator('.cs-read-only').textContent(), await card.getByRole('button', { name: en['chat.askRunAll']!, exact: true }).count()], [true, en['approval.readOnly'], 0]);
    await card.getByRole('button', { name: en['chat.askSkip']!, exact: true }).click();
    await page.locator('.cs-body').getByText('The change was refused because az is read only here').waitFor({ timeout: 30_000 });
    await h.idle();
    const approvals = await h.call<unknown[]>('GET', '/approvals');
    t.check('skipped: nothing waits any more', approvals.length, 0);
  });

  /*
   * A second worktree allowed from the conversation (operator, 2026-12-30): the card names the folder and says what
   * allowing it does, has no "run the rest", and its button allows it: the step runs and Settings have the folder.
   */
  await scenario('another repository: allowed on its card in the chat, and among the projects after it', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    // The profile is elsewhere for this one: the harness works in its AppData, which is never offered.
    const profile = process.env.USERPROFILE;
    process.env.USERPROFILE = join(h.repo, 'nobody');
    try {
      const tree = `${h.repo}-erp`;
      h.git('worktree', 'add', '-q', '-b', 'erp', tree);
      const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write note.txt in the second worktree.', model: 'Think deeper' });
      h.chat.script(reply.steps(`Set-Content -Path '${join(tree, 'note.txt')}' -Value 'hello' -Encoding ascii`), reply.done('note.txt was written in the second worktree, which the operator allowed for this work.'));
      await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
      await page.goto(url('/'));
      await page.locator('#cs-thread').waitFor();
      await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
      await page.reload();
      const card = page.locator('.cs-ask').filter({ has: page.locator('[data-folders]') });
      await card.waitFor({ timeout: 30_000 });
      t.check('the card: the folder and what allowing it does; no "run the rest"', [await card.locator('[data-folders]').textContent(), await card.getByRole('button', { name: en['chat.askRunAll']!, exact: true }).count(), await card.getByRole('button', { name: en['chat.askRun']!, exact: true }).count()], [en['approval.folders']!.replace('{folders}', tree), 0, 0]);
      await card.getByRole('button', { name: en['approval.folderRun']!, exact: true }).click();
      await page.locator('.cs-body').getByText('note.txt was written in the second worktree').waitFor({ timeout: 30_000 });
      await h.idle();
      t.check('it ran there, and the folder is among the projects', [existsSync(join(tree, 'note.txt')), (await h.call<{ others: Array<{ rootDir: string }> }>('GET', '/project')).others.map((o) => o.rootDir)], [true, [tree]]);
    } finally {
      process.env.USERPROFILE = profile;
    }
  });

  /*
   * A script the chat wrote is the operator's to run (operator, 2026-10-26): the runner refuses it, the chat hands it
   * over, and the card says what to run, where, what should be seen, with the script in full and where it is, and its
   * revision; "Send the script back for a correction" opens a note that must be written first; "I ran it — send the
   * output" waits for what was pasted, and the chat gets it; the conversation keeps the card, answered (2026-10-27).
   */
  await scenario('"Run this yourself": a script the chat wrote, handed over in full as revision 1, its output sent back, kept in the history', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Find out which claims the token carries.', model: 'Think deeper' });
    const run = 'npx tsx tools/inspect.ts';
    h.chat.script(
      reply.steps("New-Item -ItemType Directory -Force tools | Out-Null; Set-Content -NoNewline -Path tools/inspect.ts -Value 'console.log(42)'", run),
      reply.handoff([run], 'It prints 42.', { why: 'To read the claims, which no command here can show.', files: ['tools/inspect.ts'], exit: 'Exit code 0.' }),
      reply.done('The inspection printed 42 when the operator ran it themselves, as expected, so the claims are the ones the script reads.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-handoff');
    await card.waitFor({ timeout: 30_000 });
    t.check('the card: "Run this yourself", why, the commands, what should be seen', [((await card.locator('.cs-ask-head strong').textContent()) ?? '').trim(), ((await card.textContent()) ?? '').includes('To read the claims'), ((await card.locator('.ho-commands').textContent()) ?? '').trim(), ((await card.textContent()) ?? '').includes('It prints 42.')], [en['ho.title'], true, run, true]);
    const file = card.locator('details.ho-file');
    await file.locator('summary').click();
    t.check('the script, folded, with where it is in full and its text; no SHA-256 any more', [((await file.locator('summary code').textContent()) ?? '').trim(), ((await file.locator('.ho-abs code').textContent()) ?? '').trim(), ((await file.locator('pre').textContent()) ?? '').trim(), await card.locator('.ho-sha').count()], ['tools/inspect.ts', join(h.repo, 'tools', 'inspect.ts'), 'console.log(42)', 0]);
    t.check('revision 1, and what it should do besides, "not said" where the chat said nothing', [((await card.locator('.ho-revision').textContent()) ?? '').trim(), await card.locator('.ho-said').count(), ((await card.locator('.ho-declared').textContent()) ?? '').includes(en['ho.notSaid']!)], [en['ho.revision']!.replace('{n}', '1'), 4, true]);
    // Sent back for a correction: a note first, which may not be empty; opened and closed again here, nothing sent.
    const revise = card.getByRole('button', { name: en['ho.revise']!, exact: true });
    await revise.click();
    const sendBack = card.getByRole('button', { name: en['ho.reviseSend']!, exact: true });
    t.check('"Send the script back for a correction": the note "What needs correcting?", required, its button off while empty', [await card.getByLabel(en['ho.reviseNote']!).getAttribute('aria-required'), await sendBack.isDisabled(), await revise.getAttribute('aria-expanded')], ['true', true, 'true']);
    await card.getByLabel(en['ho.reviseNote']!).fill('Print only the names.');
    t.check('written, it can be sent', await sendBack.isDisabled(), false);
    await revise.click();
    t.check('pressed again, the note is put away, nothing sent', [await sendBack.count(), (await h.call<unknown[]>('GET', '/approvals')).length], [0, 1]);
    t.check('"I will not run it" is there beside them', await card.getByRole('button', { name: en['ho.notRun']!, exact: true }).count(), 1);
    // "Copy all" (operator, 2026-11-04): the last thing on the card, all it says, the script it keeps folded too.
    const copied = await copiedFrom(page, card);
    t.check(
      'it copies the card: the text, the folder, the commands, what should be seen, how it ends, the script in full',
      [
        en['ho.intro'], 'To read the claims, which no command here can show.', `${en['ho.folder']} ${h.repo}`, `${en['ho.commands']}\n\`\`\`\n${run}\n\`\`\``,
        `${en['ho.expect']}\nIt prints 42.`, `${en['ho.exit']} Exit code 0.`, `${en['ho.network']} ${en['ho.notSaid']}`,
        `tools/inspect.ts — ${en['ho.files']}`, join(h.repo, 'tools', 'inspect.ts'), '```\nconsole.log(42)\n```',
      ].filter((part) => !copied.includes(part!)),
      [],
    );
    const send = card.getByRole('button', { name: en['ho.send']!, exact: true });
    t.check('"I ran it — send the output" waits for what was pasted', await send.isDisabled(), true);
    await card.getByLabel(en['ho.output']!).fill('42');
    await send.click();
    await card.waitFor({ state: 'detached', timeout: 10_000 });
    await page.locator('.cs-body').getByText('The inspection printed 42 when the operator ran it themselves').waitFor({ timeout: 30_000 });
    const told = h.chat.sent.map((m) => m.text).find((x) => x.includes('The operator ran the commands you handed over')) ?? '';
    t.truthy('the chat got what was pasted, beside what it expected', told.includes('```\n42\n```') && told.includes('You expected: It prints 42.'), told.slice(0, 400));
    const record = page.locator('.ho-record');
    await record.first().waitFor({ timeout: 15_000 });
    t.check('the conversation keeps the card: revision 1, run by you, what it printed', [((await record.locator(':scope > details > summary').textContent()) ?? '').replace(/\s+/g, ' ').trim(), ((await record.locator('pre').last().textContent()) ?? '').trim()], [`${en['ho.historyTitle']!.replace('{n}', '1')} · ${en['ho.historyRan']}`, '42']);
    await record.locator(':scope > details > summary').click();
    await record.getByRole('button', { name: en['copy.allWhy']!, exact: true }).click();
    t.check('and "Copy all" there takes the same text', (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), copied);
  });

  /*
   * Which scripts the bot may run (operator, 2026-10-27): a row for each kind, in the order of its name; the box for the
   * project's on and the bot's off as shipped; a box ticked saved at once and shown after a reload, with the note; the
   * defaults put back after asking.
   */
  await scenario('Settings: scripts the bot may run — the rows by name, a box ticked and kept, the defaults back', {}, async (h, page, url) => {
    type Exec = { scripts?: Record<string, { own?: boolean; written?: boolean }> };
    const settings = async (): Promise<Exec> => (await h.call<{ raw: { execution?: Exec } }>('GET', '/settings')).raw.execution ?? {};
    await page.goto(url('/settings'));
    const section = page.locator('#scripts');
    await section.locator('tbody tr').first().waitFor();
    const names = (await section.locator('tbody th').allTextContents()).map((x) => x.replace(/\s+\.\S.*$/, '').trim());
    t.check('a row for each kind, in the order of their names', names, [...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
    t.check('eight kinds, package.json\'s scripts among them', [names.length, names.includes(en['scr.npm']!)], [8, true]);
    const ts = section.locator('#scr-ts-written');
    await waitFor('the boxes to be read', async () => !(await ts.isDisabled()), 10_000);
    t.check('as shipped: the project\'s on, the bot\'s off, for every kind', [await section.locator('input[id$="-own"]:checked').count(), await section.locator('input[id$="-written"]:checked').count()], [8, 0]);
    t.check('no note while none of the bot\'s may run', await section.locator('.prog-note').count(), 0);
    await ts.check();
    await waitFor('the box to be saved', async () => ((await settings()).scripts?.ts?.written === true ? true : null), 10_000).catch(() => undefined);
    t.check('the bot\'s TypeScript ticked: saved, the note shown', [(await settings()).scripts?.ts?.written, await section.locator('.prog-note').count()], [true, 1]);
    await section.locator('#scr-ps1-own').uncheck();
    await waitFor('the other box to be saved', async () => ((await settings()).scripts?.ps1?.own === false ? true : null), 10_000).catch(() => undefined);
    await page.reload();
    await waitFor('the boxes to be read again', async () => !(await section.locator('#scr-ts-written').isDisabled().catch(() => true)), 10_000);
    t.check('after a reload: both kept', [await section.locator('#scr-ts-written').isChecked(), await section.locator('#scr-ps1-own').isChecked()], [true, false]);
    t.check('the ⓘ beside each column', await section.locator('thead .scripts-head button').count(), 2);
    await section.getByRole('button', { name: en['scr.restore']!, exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
    await waitFor('the defaults back', async () => ((await settings()).scripts === undefined ? true : null), 10_000).catch(() => undefined);
    t.check('the defaults back: gone from the file, the boxes as shipped', [(await settings()).scripts, await section.locator('input[id$="-written"]:checked').count()], [undefined, 0]);
  });

  /*
   * A script the bot wrote, its box ticked, in a run without asking but for the bot's scripts (2026-10-27): the step that
   * runs it waits on a card with the script in full; allowed, it runs, and the chat gets what it printed.
   */
  await scenario('the bot\'s script, its box ticked: on a card with its text, then run', { execution: { mode: 'unattended', isolation: 'none-accepted', scripts: { js: { written: true } }, writtenScripts: 'ask' } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Add two and two with a script.', model: 'Think deeper' });
    h.chat.script(
      reply.steps("New-Item -ItemType Directory -Force tools | Out-Null; Set-Content -NoNewline -Path tools/count.js -Value 'console.log(2 + 2)'"),
      reply.steps('node tools/count.js'),
      reply.done('The script the bot wrote printed 4 when the operator allowed it, which is two and two.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-ask').filter({ has: page.locator('.cs-written-scripts') });
    await card.waitFor({ timeout: 30_000 });
    t.check('the card says it runs a script the bot wrote, and shows it in full', [((await card.locator('.cs-written-scripts .reason').textContent()) ?? '').trim(), ((await card.locator('.cs-written-scripts summary code').textContent()) ?? '').replace(/\\/g, '/').trim(), ((await card.locator('.cs-written-scripts pre').textContent()) ?? '').trim()], [en['approval.scripts'], 'tools/count.js', 'console.log(2 + 2)']);
    await card.getByRole('button', { name: en['chat.askRun']!, exact: true }).click();
    await page.locator('.cs-body').getByText('The script the bot wrote printed 4').waitFor({ timeout: 30_000 });
    const told = h.chat.sent.map((m) => [m.text, ...Object.values(m.attached)].join('\n')).find((x) => x.includes('node tools/count.js')) ?? '';
    t.truthy('allowed, it ran: what it printed went to the chat', /\b4\b/.test(told), told.slice(0, 400));
  });

  /*
   * Skills (operator, 2026-10-21): written in Settings, chosen under the chat's box or with /its-name at the start of a
   * message; the message shows which; an unknown name is said, not sent.
   */
  await scenario('skills: written in Settings, chosen under the box or with /its-name, shown on the message', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    /*
     * The way there from the chat (operator, 2026-10-23): "+ Skills" beside the skills, with none yet too, opens
     * Settings at its skills, which light up for a moment to show where they are.
     */
    await page.goto(url('/'));
    const toSkills = page.getByRole('link', { name: en['chat.skillsLink']!, exact: true });
    await toSkills.waitFor();
    t.check('with no skill yet: no picker, but the way to add one', [await page.locator('#cs-skill').count(), await toSkills.getAttribute('title')], [0, en['chat.skillsLinkWhy']]);
    await toSkills.click();
    await waitFor('Settings at its skills', async () => new URL(page.url()).pathname === '/settings' || null, 10_000);
    const section = page.locator('section#skills');
    await waitFor('the skills to light up', async () => (await section.getAttribute('class'))?.includes('spotlight') || null, 10_000).catch(() => undefined);
    t.check('it opens Settings at its skills', [new URL(page.url()).pathname, new URL(page.url()).hash], ['/settings', '#skills']);
    t.check('which light up, are in view and have the focus', [
      ((await section.getAttribute('class')) ?? '').includes('spotlight'),
      await section.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top < window.innerHeight && r.bottom > 0; }),
      await section.evaluate((el) => document.activeElement === el),
    ], [true, true, true]);
    await waitFor('the light to go out', async () => !((await section.getAttribute('class')) ?? '').includes('spotlight') || null, 8_000).catch(() => undefined);
    t.check('for a moment only', ((await section.getAttribute('class')) ?? '').includes('spotlight'), false);
    const add = page.locator('.skill-new');
    await add.waitFor();
    await add.getByLabel(en['skills.name']!, { exact: true }).fill('new-test');
    await add.getByLabel(en['skills.description']!, { exact: true }).fill('Adding an automated test');
    // No limit to the instructions (operator, 2026-10-25): how many characters there are is said under them instead.
    const instructions = add.getByLabel(en['skills.text']!, { exact: true });
    const long = 'Keep each test to one behaviour. '.repeat(300);
    await instructions.fill(long);
    t.check(
      'the instructions take more than the 8 000 there were, and say how many there are',
      [await instructions.getAttribute('maxlength'), (await instructions.inputValue()).length, ((await add.locator('.skill-count').textContent()) ?? '').trim()],
      [null, long.length, en['skills.count']!.replace('{n}', long.length.toLocaleString('en'))],
    );
    await instructions.fill('Tests live in tests/e2e, one file per page.');
    // For Kerrigan (operator, 2026-11-12): its phases, its result and what it needs, in a few lines.
    const forKerrigan = add.getByLabel(en['skills.forKerrigan']!, { exact: true });
    t.check('a field for Kerrigan, a few lines at most', [await forKerrigan.count(), await forKerrigan.getAttribute('maxlength')], [1, '3000']);
    await forKerrigan.fill('Phases: find the page, write the test, run it. Result: a passing test. Needs: the page.');
    await page.getByRole('button', { name: en['skills.add']!, exact: true }).click();
    await waitFor('the skill to be saved', async () => (await h.call<{ skills: Array<{ name: string }> }>('GET', '/skills')).skills.length === 1, 10_000).catch(() => undefined);
    t.check('added in Settings, with what it says for Kerrigan', (await h.call<{ skills: Array<{ name: string; text: string; forKerrigan: string }> }>('GET', '/skills')).skills.map((k) => [k.name, k.text, k.forKerrigan]), [['new-test', 'Tests live in tests/e2e, one file per page.', 'Phases: find the page, write the test, run it. Result: a passing test. Needs: the page.']]);
    // What Kerrigan gets when a chat's message ends (2026-11-12): what "Copy" gives, unless the whole exchange is asked for.
    const kerriganResult = page.locator('#kerrigan-result');
    t.check('what Kerrigan gets at the end of a message: what "Copy" gives, by default', [await kerriganResult.inputValue(), await kerriganResult.locator('option').allTextContents()], ['copy', [en['exec.kerriganResultCopy'], en['exec.kerriganResultExchange']]]);
    await kerriganResult.selectOption('exchange');
    await waitFor('the choice to be saved', async () => ((await h.call<{ raw: { execution?: { kerriganResult?: string } } }>('GET', '/settings')).raw.execution?.kerriganResult === 'exchange') || null, 10_000).catch(() => undefined);
    t.check('the whole exchange, when chosen, saved', (await h.call<{ raw: { execution?: { kerriganResult?: string } } }>('GET', '/settings')).raw.execution?.kerriganResult, 'exchange');
    // When Kerrigan cannot decide by herself (2026-11-23): she asks, by default; or decides herself; or the task stops.
    const kerriganAsks = page.locator('#kerrigan-asks');
    t.check('when Kerrigan cannot decide: she asks, by default', [await kerriganAsks.inputValue(), await kerriganAsks.locator('option').allTextContents()], ['ask', [en['exec.kerriganAsksAsk'], en['exec.kerriganAsksDecide'], en['exec.kerriganAsksFail']]]);
    await kerriganAsks.selectOption('fail');
    await waitFor('the choice to be saved', async () => ((await h.call<{ raw: { execution?: { kerriganAsks?: string } } }>('GET', '/settings')).raw.execution?.kerriganAsks === 'fail') || null, 10_000).catch(() => undefined);
    t.check('"the task stops", when chosen, saved beside the other', [(await h.call<{ raw: { execution?: { kerriganAsks?: string; kerriganResult?: string } } }>('GET', '/settings')).raw.execution?.kerriganAsks, (await h.call<{ raw: { execution?: { kerriganResult?: string } } }>('GET', '/settings')).raw.execution?.kerriganResult], ['fail', 'exchange']);
    // The bot's lists passed over (2026-11-25): never, by default, with nothing said; chosen, it is saved and an alert says what it means.
    const ignoreRules = page.locator('#ignore-rules');
    t.check('the rules for commands: kept, by default', [await ignoreRules.inputValue(), await ignoreRules.locator('option').allTextContents(), await page.locator('#ignore-rules-on').count()], ['never', [en['exec.ignoreRulesNever'], en['exec.ignoreRulesKerrigan'], en['exec.ignoreRulesAlways']], 0]);
    await ignoreRules.selectOption('kerrigan');
    const ignoring = async () => (await h.call<{ raw: { execution?: { ignoreRules?: string } } }>('GET', '/settings')).raw.execution?.ignoreRules;
    await waitFor('the choice to be saved', async () => ((await ignoring()) === 'kerrigan') || null, 10_000).catch(() => undefined);
    t.check('set aside when Kerrigan directs: saved, and said in an alert', [await ignoring(), await page.locator('#ignore-rules-on').textContent()], ['kerrigan', en['exec.ignoreRulesOn']]);
    await ignoreRules.selectOption('never');
    await waitFor('the choice to be taken back', async () => ((await ignoring()) === 'never') || null, 10_000).catch(() => undefined);
    // Saved is not yet shown: the page lists it once it has read the list again (seen to lag on a loaded machine, 2026-10-28).
    await page.locator('.skill-entry:not(.skill-new)').first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.check('and listed there, the form empty again', [await page.locator('.skill-entry:not(.skill-new)').count(), await add.getByLabel(en['skills.name']!, { exact: true }).inputValue()], [1, '']);

    await page.goto(url('/'));
    const pick = page.locator('#cs-skill');
    await pick.waitFor();
    // By name alone (operator, 2026-10-23); what it is for on hover.
    t.check('under the chat\'s box: none, or the skill, by its name alone', await pick.locator('option').allTextContents(), [en['chat.skillNone'], '/new-test']);
    t.check('what it is for, on hover', await pick.locator('option').nth(1).getAttribute('title'), 'Adding an automated test');
    t.check('and beside it, still, the way to Settings', await page.getByRole('link', { name: en['chat.skillsLink']!, exact: true }).count(), 1);
    // Right beside the menu (operator, 2026-10-23: "closer to the Skills drop-down"), not at the far end of the line.
    const menuBox = await pick.boundingBox();
    const linkBox = await page.getByRole('link', { name: en['chat.skillsLink']!, exact: true }).boundingBox();
    t.truthy('"+ Skills" right after the menu', !!menuBox && !!linkBox && linkBox.x - (menuBox.x + menuBox.width) >= 0 && linkBox.x - (menuBox.x + menuBox.width) <= 12, { menuBox, linkBox });
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('/nope do it');
    await input.press('Enter');
    await page.locator('.cs-system').getByText('/nope').waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.truthy('an unknown name is said, with the ones there are, and nothing is sent', ((await page.locator('.cs-body').textContent()) ?? '').includes('/new-test') && h.chat.sent.length === 0, await page.locator('.cs-body').textContent());
    h.chat.script(reply.done('The test was added where the skill says; it passes, as its output shows.'));
    await input.fill('/new-test add a test for the login page');
    await input.press('Enter');
    await page.locator('.cs-skill-chip').waitFor({ timeout: 30_000 });
    t.check('the message shows its skill, and is the rest of what was typed', [((await page.locator('.cs-skill-chip').textContent()) ?? '').trim(), ((await page.locator('.cs-user').first().textContent()) ?? '').includes('add a test for the login page')], [en['chat.skillUsed']!.replace('{name}', 'new-test'), true]);
    await page.locator('.cs-end').waitFor({ timeout: 30_000 });
    t.truthy('and Copilot was given the skill with it', h.chat.sent.some((m) => m.text.includes('## Skill: new-test')), h.chat.sent.map((m) => m.text.slice(0, 80)));
    t.check('the next message starts without a skill', await pick.inputValue(), '');

    // Deleted from Settings (operator, 2026-10-21: "an option to delete a skill"): Delete at the top of its card, named
    // for it, asks first; No keeps it, Delete deletes it.
    await page.goto(url('/settings'));
    const del = page.getByRole('button', { name: en['skills.removeOne']!.replace('{name}', 'new-test'), exact: true });
    await del.waitFor();
    t.check('Delete is on top of the skill, beside its name', [((await page.locator('.skill-entry:not(.skill-new) .skill-head').textContent()) ?? '').trim(), await del.isVisible()], [`/new-test${en['skills.remove']}`, true]);
    await del.click();
    const ask = page.getByRole('alertdialog');
    await ask.waitFor({ timeout: 3_000 });
    t.truthy('it asks first, naming the skill', ((await ask.textContent()) ?? '').includes(en['skills.removeConfirm']!.replace('{name}', 'new-test')), await ask.textContent());
    await ask.getByRole('button', { name: en['dialog.cancel']!, exact: true }).click();
    t.check('answered no: kept', (await h.call<{ skills: unknown[] }>('GET', '/skills')).skills.length, 1);
    await del.click();
    await page.getByRole('alertdialog').getByRole('button', { name: en['skills.remove']!, exact: true }).click();
    await waitFor('the skill to be deleted', async () => (await h.call<{ skills: unknown[] }>('GET', '/skills')).skills.length === 0, 10_000).catch(() => undefined);
    // And from the page, which redraws after the answer: under the whole suite's load, a moment after the API.
    await page.locator('.skill-entry:not(.skill-new)').first().waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('answered Delete: gone from the settings and the page', [(await h.call<{ skills: unknown[] }>('GET', '/skills')).skills.length, await page.locator('.skill-entry:not(.skill-new)').count()], [0, 0]);
  });

  /*
   * Go to File and the Search view, as in VS Code (operator, 2026-10-21): Ctrl+P finds a file by a few letters and opens
   * it, at a line with :N; Ctrl+Shift+F searches the code, its toggles narrow it, a result opens its file at the match.
   */
  await scenario('Go to File (Ctrl+P) and the Search view (Ctrl+Shift+F), as in VS Code', {}, async (h, page, url) => {
    mkdirSync(join(h.repo, 'src', 'deep'), { recursive: true });
    writeFileSync(join(h.repo, 'src', 'deep', 'thing.ts'), 'const a = 1;\nconst b = 2;\nexport const needle = a + b;\nconst Needle2 = needle;\n');
    await page.goto(url('/'));
    await page.locator('.wb-side .file-ico').first().waitFor();
    t.check('the files are shown, and the Search view is not, until asked for', await page.locator('.sv').isVisible(), false);
    await page.keyboard.press('Control+p');
    const quick = page.getByRole('dialog', { name: en['quick.label']! });
    await quick.waitFor();
    await quick.getByRole('combobox').fill('thng');
    const first = quick.getByRole('option').first();
    t.truthy('a few letters of the name find the file, the letters marked, its folder beside it', ((await first.textContent()) ?? '').includes('thing.ts') && ((await first.textContent()) ?? '').includes('src/deep') && (await first.locator('mark.qo-hit').count()) > 0, await first.textContent());
    await quick.getByRole('combobox').fill('thing:3');
    await quick.getByRole('combobox').press('Enter');
    const pane = page.locator('.wb-file-pane:not([hidden])');
    // Named for its file, as the textarea was: Monaco's own input takes the label it is given (it is not drawn: attached).
    await page.getByRole('textbox', { name: en['ed.label']!.replace('{path}', 'src/deep/thing.ts') }).waitFor({ state: 'attached', timeout: 30_000 });
    const at = async (): Promise<number> => (await editorCursor(pane)).line;
    await waitFor('the cursor to be on line 3', async () => (await at()) === 3, 5_000).catch(() => undefined);
    t.check('name:3 opens it at line 3', await at(), 3);

    await page.keyboard.press('Control+Shift+f');
    const box = page.getByRole('textbox', { name: en['search.input']!, exact: true });
    await box.waitFor();
    await waitFor('the box to take the keys', async () => await box.evaluate((el) => el === document.activeElement), 3_000).catch(() => undefined);
    t.check('Ctrl+Shift+F: the Search view, its box ready', await box.evaluate((el) => el === document.activeElement), true);
    await box.fill('needle');
    const status = page.locator('.sv-message').first();
    await waitFor('the results', async () => /results in/.test((await status.textContent()) ?? ''), 10_000).catch(() => undefined);
    t.check('found as one types, any case: how many in how many files', (await status.textContent())?.trim(), en['search.results']!.replace('{n}', '3').replace('{files}', '1'));
    t.check('the file with its count, the matches marked', [await page.locator('.sv-file-head .sv-count').first().textContent(), await page.locator('.sv-match mark.sv-hit').count()], ['3', 3]);
    await page.getByRole('button', { name: en['search.matchCase']!, exact: true }).click();
    await waitFor('Match Case to narrow it', async () => ((await status.textContent()) ?? '').startsWith('2 '), 10_000).catch(() => undefined);
    t.check('Match Case narrows it', (await status.textContent())?.trim(), en['search.results']!.replace('{n}', '2').replace('{files}', '1'));
    await page.getByRole('button', { name: en['search.matchCase']!, exact: true }).click();
    await waitFor('back to any case', async () => ((await status.textContent()) ?? '').startsWith('3 '), 10_000).catch(() => undefined);
    await page.getByRole('button', { name: en['search.wholeWord']!, exact: true }).click();
    await waitFor('Match Whole Word to narrow it', async () => ((await status.textContent()) ?? '').startsWith('2 '), 10_000).catch(() => undefined);
    t.check('Match Whole Word: needle, not Needle2', (await status.textContent())?.trim(), en['search.results']!.replace('{n}', '2').replace('{files}', '1'));
    await page.locator('.sv-match').nth(1).click();
    await waitFor('the file to open at the match', async () => (await at()) === 4, 5_000).catch(() => undefined);
    const chosen = (await editorCursor(pane)).chosen;
    t.check('a result opens its file at that line, the match chosen', [await at(), chosen], [4, 'needle']);
    await page.getByRole('button', { name: en['search.regex']!, exact: true }).click();
    await box.fill('needle(');
    await waitFor('the pattern to be refused', async () => ((await status.textContent()) ?? '').includes(en['search.problem']!.split('{why}')[0]!), 10_000).catch(() => undefined);
    t.truthy('a regular expression that is not valid is said under the box', ((await status.textContent()) ?? '').startsWith(en['search.problem']!.split('{why}')[0]!), await status.textContent());
    // The panel has one grip, the shown view's: the Search view kept while the files are shown carries none.
    t.check('one grip for the side panel while searching', await page.locator('.wb-side .wb-grip').count(), 1);
    await page.keyboard.press('Control+Shift+e');
    await page.locator('.wb-side .file-ico').first().waitFor();
    t.check('one grip for the side panel back on the files, the Search view kept but hidden', [await page.locator('.wb-side .wb-grip').count(), await page.locator('.sv').count(), await page.locator('.sv').isVisible()], [1, 1, false]);
  });

  /*
   * A Markdown file as it reads (operator, 2026-10-21), mermaid diagrams drawn: by default as it reads; Code shows its
   * text; Side by side both; a link to another file of the folder opens it.
   */
  await scenario('Markdown as it reads: headings, a table, code, a mermaid diagram drawn; Code and side by side', {}, async (h, page, url) => {
    mkdirSync(join(h.repo, 'docs'), { recursive: true });
    writeFileSync(join(h.repo, 'docs', 'other.md'), '# The other one\n');
    // A "%" that is no escape (second bug hunt, 2026-11-19): decodeURI threw, and the whole page went with it.
    writeFileSync(join(h.repo, 'docs', '50%.md'), '# Half\n');
    writeFileSync(
      join(h.repo, 'docs', 'guide.md'),
      [
        '# The guide',
        '',
        'Some **bold** and `code`, and [the other file](other.md).',
        '',
        'Half of it: [fifty](50%.md), and a picture ![odd](odd%zz.png).',
        '',
        '- one',
        '- [x] done',
        '',
        '| Name | Count |',
        '|:-----|------:|',
        '| a    |     1 |',
        '',
        '```ts',
        'const x: number = 1;',
        '```',
        '',
        '```mermaid',
        'flowchart LR',
        '  A[Start] --> B{Ready?}',
        '  B -->|yes| C[Go]',
        '```',
        '',
      ].join('\n'),
    );
    await page.goto(url('/'));
    await page.locator('.wb-side .file-ico').first().waitFor();
    await page.keyboard.press('Control+p');
    const quick = page.getByRole('dialog', { name: en['quick.label']! });
    await quick.getByRole('combobox').fill('guide.md');
    await quick.getByRole('combobox').press('Enter');
    const md = page.locator('.ed-preview .md');
    await md.waitFor();
    t.check('opened as it reads: the heading, the list with its box, the table aligned, the code coloured', [
      await md.locator('h1').textContent(),
      await md.locator('li.md-task input[type=checkbox]').isChecked(),
      await md.locator('td').nth(1).evaluate((el) => (el as HTMLElement).style.textAlign),
      (await md.locator('pre.md-code span').count()) > 0,
    ], ['The guide', true, 'right', true]);
    await md.locator('.md-mermaid svg').waitFor({ timeout: 30_000 }).catch(() => undefined);
    t.truthy('the mermaid block drawn as its diagram', (await md.locator('.md-mermaid svg').count()) === 1 && ((await md.locator('.md-mermaid').textContent()) ?? '').includes('Ready?'), await md.locator('.md-mermaid').innerHTML().catch(() => ''));
    t.check('and not as its text', await page.locator('.ed-body.ed-show-preview .ed-code').isVisible(), false);
    await page.getByRole('button', { name: en['ed.viewCode']!, exact: true }).click();
    await page.locator('.ed-monaco[data-ready]').waitFor({ timeout: 30_000 });
    t.check('Code: its text to edit', [await page.locator('.ed-code .ed-monaco').isVisible(), await page.locator('.ed-preview').count()], [true, 0]);
    await page.getByRole('button', { name: en['ed.viewSplit']!, exact: true }).click();
    await page.locator('.ed-monaco[data-ready]').waitFor({ timeout: 30_000 });
    t.check('Side by side: both', [await page.locator('.ed-code .ed-monaco').isVisible(), await page.locator('.ed-preview .md').isVisible()], [true, true]);
    await page.getByRole('button', { name: en['ed.viewPreview']!, exact: true }).click();
    await md.getByRole('link', { name: 'the other file' }).click();
    await page.locator('.wb-tab').filter({ hasText: 'other.md' }).waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.check('a link to another file of the folder opens it', await page.locator('.wb-tab').filter({ hasText: 'other.md' }).count(), 1);
    await page.locator('.wb-tab').filter({ hasText: 'guide.md' }).click();
    await md.getByRole('link', { name: 'fifty' }).click();
    await page.locator('.wb-tab').filter({ hasText: '50%.md' }).waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.check('a link with a "%" that is no escape: the page drawn, the file of that name opened', [await page.locator('.wb-tab').filter({ hasText: '50%.md' }).count(), await page.locator('.part-failed').count()], [1, 0]);

    // Keys from where the operator is (second bug hunt, 2026-11-19): Ctrl+Shift+V did nothing from the file as it reads,
    // and in the editor Monaco took Ctrl+K and Ctrl+L, so the palette and the chat did not open from there.
    await page.locator('.ed-preview .md h1').filter({ hasText: 'Half' }).waitFor();
    await page.locator('.ed-preview .md h1').filter({ hasText: 'Half' }).click();
    await page.keyboard.press('Control+Shift+V');
    await page.locator('.ed-code .ed-monaco[data-ready]').waitFor({ timeout: 30_000 }).catch(() => undefined);
    t.check('Ctrl+Shift+V from the file as it reads: its text to edit', [await page.locator('.wb-file-pane:not([hidden]) .ed-code .ed-monaco').isVisible().catch(() => false), await page.locator('.wb-file-pane:not([hidden]) .ed-preview').count()], [true, 0]);
    await page.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: en['wb.palette']! });
    await palette.waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.check('Ctrl+K in the editor: the palette', await palette.isVisible().catch(() => false), true);
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
    await page.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+l');
    await waitFor('the chat to take the keys', async () => page.evaluate(() => !!document.activeElement?.closest('.wb-chat')), 5_000).catch(() => undefined);
    t.check('Ctrl+L in the editor: the chat, ready to write in', await page.evaluate(() => !!document.activeElement?.closest('.wb-chat')), true);
  });

  /*
   * The pause between messages, in Settings (operator, 2026-10-21): a box; ticked, the seconds and a second box for a
   * random time; that one ticked, the longest.
   */
  await scenario('Settings: the pause between messages, its seconds and a random time appearing as the boxes are ticked', {}, async (h, page, url) => {
    await page.goto(url('/settings'));
    const on = page.getByRole('checkbox', { name: en['exec.gap']!, exact: true });
    await on.waitFor();
    t.check('off at first, nothing under it', [await on.isChecked(), await page.locator('#gap-sec').count(), await page.locator('#gap-random').count()], [false, 0, 0]);
    await on.check();
    await page.locator('#gap-sec').waitFor();
    t.check('ticked: the seconds, 60, and the box for a random time', [await page.locator('#gap-sec').inputValue(), await page.locator('#gap-random').count(), await page.locator('#gap-max').count()], ['60', 1, 0]);
    await page.getByRole('checkbox', { name: en['exec.gapRandom']!, exact: true }).check();
    await page.locator('#gap-max').waitFor();
    t.check('a random time: the longest, 90', await page.locator('#gap-max').inputValue(), '90');
    await waitFor('the settings to be saved', async () => {
      const p = ((await h.call<{ raw: Record<string, unknown> }>('GET', '/settings')).raw.pacing ?? {}) as { gapEnabled?: boolean; gapRandom?: boolean };
      return p.gapEnabled === true && p.gapRandom === true;
    }, 10_000).catch(() => undefined);
    const saved = ((await h.call<{ raw: Record<string, unknown> }>('GET', '/settings')).raw.pacing ?? {}) as Record<string, unknown>;
    t.check('saved', [saved.gapEnabled, saved.gapRandom], [true, true]);
    await on.uncheck();
    t.check('unticked: the rest goes', [await page.locator('#gap-sec').count(), await page.locator('#gap-random').count()], [0, 0]);
  });

  /*
   * The editor (2026-10-20, "as an IDE"): a file opens in colour by its language, found by itself; edited, it is
   * marked on its tab, keeps the edit across a change of tab, and is saved with Ctrl+S, keeping its line endings; a
   * change on disk under an edit is asked about, and one with no edit is followed.
   */
  await scenario('the editor: coloured by its language, edited, kept across tabs, saved; a change on disk asked about', {}, async (h, page, url) => {
    const ts = join(h.repo, 'greet.ts');
    writeFileSync(ts, 'export const a = 1;\r\nexport function f(): number {\r\n  return a; // the answer\r\n}\r\n');
    writeFileSync(join(h.repo, 'notes.txt'), 'plain\n');
    await page.goto(url('/'));
    const files = page.getByRole('tree', { name: en['wb.files']! });
    await files.getByRole('button', { name: 'greet.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    const shown = (): Locator => page.locator('.wb-file-pane:not([hidden]) .ed-monaco');
    // The editor of VS Code (Monaco, 2026-10-22): its colours are its tokens' classes, its line numbers its own.
    const colours = async (): Promise<number> => await shown().locator('.view-lines').evaluate((el) => new Set([...el.querySelectorAll('span span')].flatMap((s) => s.className.match(/\bmtk\d+\b/g) ?? [])).size);
    await editorText(pane);
    t.check('found by itself: TypeScript', ((await pane.locator('.ed-lang option:checked').textContent()) ?? '').trim(), en['ed.langAuto']!.replace('{name}', 'TypeScript'));
    await waitFor('the colours', async () => (await colours()) >= 4, 10_000).catch(() => undefined);
    t.truthy('in colour: keywords, a number, a comment, each its own', (await colours()) >= 4, await shown().locator('.view-lines').innerHTML());
    t.check('with line numbers', (await shown().locator('.line-numbers').allTextContents()).map((n) => n.trim()), ['1', '2', '3', '4', '5']);
    t.check('and an icon of its kind on its tab', await page.getByRole('tab', { name: /greet\.ts/ }).locator('svg.file-ico').count(), 1);
    await pane.locator('.ed-lang').selectOption('plain');
    await waitFor('plain text', async () => (await colours()) <= 1, 10_000).catch(() => undefined);
    t.check('chosen by hand, plain text: no colours', await colours(), 1);
    await pane.locator('.ed-lang').selectOption('auto');

    await shown().locator('.view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// edited');
    await page.getByRole('tab', { name: /greet\.ts/ }).locator('.wb-unsaved').waitFor();
    t.check('edited: "Not saved", and a dot on its tab', ((await pane.locator('.ed-bar [role="status"]').textContent()) ?? '').trim(), en['ed.unsaved']);
    await files.getByRole('button', { name: 'notes.txt' }).click();
    await editorText(page.locator('.wb-file-pane:not([hidden])'));
    // Opened with one click it was a preview; edited, it is kept, as VS Code keeps it (2026-10-29), so notes.txt opens beside it.
    t.check('edited, its preview is kept: notes.txt opens beside it', await page.getByRole('tablist', { name: en['wb.openTabs']! }).locator('.wb-tab').evaluateAll((els) => els.map((el) => [el.querySelector('.wb-tab-label')?.textContent ?? '', el.classList.contains('preview')])), [['greet.ts', false], ['notes.txt', true]]);
    await page.getByRole('tab', { name: /greet\.ts/ }).click();
    t.truthy('another tab and back: the edit is still there', (await editorText(page.locator('.wb-file-pane:not([hidden])'))).endsWith('// edited'), '');
    await shown().locator('.view-lines').click();
    await page.keyboard.press('Control+S');
    await page.locator('.wb-file-pane:not([hidden]) .ed-bar').getByText(en['ed.saved']!).waitFor();
    const onDisk = readFileSync(ts, 'utf8');
    t.check('Ctrl+S: saved on disk, its CRLF line endings kept', [onDisk.endsWith('}\r\n// edited'), (onDisk.match(/\r\n/g) ?? []).length, onDisk.includes('\n') && !/[^\r]\n/.test(onDisk)], [true, 4, true]);
    t.check('and the dot is gone', await page.getByRole('tab', { name: /greet\.ts/ }).locator('.wb-unsaved').count(), 0);

    // A change on disk with no edit: followed. Under an edit: asked about.
    writeFileSync(ts, 'export const a = 2;\r\n');
    // As on disk, its line endings too: VS Code's editor keeps a file's CRLF, where the textarea before it showed LF.
    await waitFor('the editor to follow the disk', async () => (await editorText(pane)) === 'export const a = 2;\r\n', 10_000).catch(() => undefined);
    t.check('no edit: it follows the change on disk', await editorText(pane), 'export const a = 2;\r\n');
    await shown().locator('.view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// mine');
    writeFileSync(ts, 'export const a = 3;\r\n');
    const conflict = page.locator('.wb-file-pane:not([hidden]) .ed-conflict');
    await conflict.waitFor({ timeout: 10_000 });
    t.truthy('under an edit: it says the file changed on disk, and asks', ((await conflict.textContent()) ?? '').includes(en['ed.changedOnDisk']!), await conflict.textContent());
    await conflict.getByRole('button', { name: en['ed.saveOver']! }).click();
    await page.locator('.wb-file-pane:not([hidden]) .ed-bar').getByText(en['ed.saved']!).waitFor();
    t.check('"Save over it": the edit is on disk', readFileSync(ts, 'utf8'), 'export const a = 2;\r\n// mine');

    // Tab indents, and Ctrl+Z takes it back, as in VS Code.
    await shown().locator('.view-lines').click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Tab');
    t.truthy('Tab indents the line', (await editorText(pane)).startsWith('  export'), await editorText(pane));
    await page.keyboard.press('Control+Z');
    t.truthy('and Ctrl+Z takes it back', (await editorText(pane)).startsWith('export'), await editorText(pane));

    /*
     * Typed fast, it stays as typed (2026-10-22: the text handed up and back a render later was put back into the
     * editor, and a burst of keys came out scrambled), and "Revert my changes" still puts the file back.
     */
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\nconst quick = [1, 2, 3].map((n) => n * 2);', { delay: 0 });
    await sleep(500);
    t.truthy('typed fast: exactly as typed, where it was typed', (await editorText(pane)).endsWith('\nconst quick = [1, 2, 3].map((n) => n * 2);'), await editorText(pane));
    await pane.getByRole('button', { name: en['ed.revert']!, exact: true }).click();
    await waitFor('the file put back', async () => (await editorText(pane)) === readFileSync(ts, 'utf8'), 5_000).catch(() => undefined);
    t.check('"Revert my changes": the file as it is on disk again', await editorText(pane), readFileSync(ts, 'utf8'));

    /*
     * The editor of VS Code (operator, 2026-10-22: Monaco): IntelliSense for TypeScript, from its worker — a member of a
     * type offered after the dot, with its type.
     */
    writeFileSync(join(h.repo, 'user.ts'), 'interface User {\n  name: string;\n  email: string;\n}\nconst u: User = { name: "a", email: "b" };\n');
    await files.getByRole('button', { name: 'user.ts' }).click();
    const userPane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(userPane);
    await userPane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('u.');
    const suggest = page.locator('.suggest-widget .monaco-list-row');
    await suggest.first().waitFor({ timeout: 20_000 }).catch(() => undefined);
    t.truthy('IntelliSense: the members of the type, after the dot', (await suggest.allTextContents()).some((s) => s.startsWith('email')) && (await suggest.allTextContents()).some((s) => s.startsWith('name')), await suggest.allTextContents());
    await page.keyboard.press('Escape');

    /*
     * No problems underlined (operator, 2026-10-23: "it does not see node_modules; hide the underlining altogether"):
     * a package the editor cannot see, and a type that is wrong, are not marked — before, both were, in red.
     */
    writeFileSync(join(h.repo, 'wrong.ts'), "import { thing } from 'a-package-in-node-modules';\nconst n: number = 'text';\nexport { thing, n };\n");
    await files.getByRole('button', { name: 'wrong.ts' }).click();
    const wrongPane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(wrongPane);
    // The language service answers within a second or two; given three.
    await page.waitForTimeout(3_000);
    t.check('nothing underlined, of any kind', await wrongPane.locator('.squiggly-error, .squiggly-warning, .squiggly-info, .squiggly-hint').count(), 0);
  });

  /*
   * Found 2026-11-19 (second bug hunt): an edit not saved lived only in the page — Settings in the bar on top, a reload,
   * the page opening Settings by itself at a locator that found nothing, lost it without a word. And "Open a folder"
   * kept the tabs of the folder before, whose Ctrl+S wrote one folder's edit into the other's file of the same name, and
   * the project kept the name, level 2 and "for reference only" of the one before. Now each folder keeps its tabs and
   * edits in this browser; a file is saved only in the folder it was opened in; a folder opened is the project with its own.
   */
  /*
   * A file deleted or renamed under an edit (second bug hunt, 2026-11-19): the tab kept the old text with nothing said,
   * and a save failed with "There is no file". Said now, the edit kept, and saved there again at a press.
   */
  await scenario('the editor: a file deleted under an edit is said, and saved there again', {}, async (h, page, url) => {
    writeFileSync(join(h.repo, 'gone.ts'), 'export const g = 1;\n');
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'gone.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// mine');
    await page.getByRole('tab', { name: /gone\.ts/ }).locator('.wb-unsaved').waitFor();
    rmSync(join(h.repo, 'gone.ts'));
    const notice = pane.locator('.ed-gone');
    await notice.waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.check('deleted under the edit: said, the edit still there', [await notice.isVisible().catch(() => false), (await editorText(pane)).endsWith('// mine')], [true, true]);
    await notice.getByRole('button', { name: en['ed.saveAgain']!, exact: true }).click();
    await notice.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('saved there again, with the edit; the notice gone', [existsSync(join(h.repo, 'gone.ts')) ? readFileSync(join(h.repo, 'gone.ts'), 'utf8') : null, await notice.count()], ['export const g = 1;\n// mine', 0]);
  });

  /*
   * Third hunt (2026-11-20): an edit kept for a file that is gone when the page comes back. Only the server's "no such
   * file" was shown, the edit out of reach and "Save it here again" with it.
   */
  await scenario('the editor: a file gone when the page comes back brings its edit back, said, and saved there again', {}, async (h, page, url) => {
    writeFileSync(join(h.repo, 'later.ts'), 'export const l = 1;\n');
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'later.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// kept');
    await page.getByRole('tab', { name: /later\.ts/ }).locator('.wb-unsaved').waitFor();
    await page.waitForTimeout(800);
    // The page left, the file deleted meanwhile, the page back.
    await page.goto(url('/settings'));
    rmSync(join(h.repo, 'later.ts'));
    await page.goto(url('/'));
    const back = page.locator('.wb-file-pane:not([hidden])');
    const notice = back.locator('.ed-gone');
    await notice.waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.check('back with the file gone: said, the edit shown, not saved', [await notice.isVisible().catch(() => false), (await editorText(back).catch(() => '')).endsWith('// kept'), await page.getByRole('tab', { name: /later\.ts/ }).locator('.wb-unsaved').count()], [true, true, 1]);
    await notice.getByRole('button', { name: en['ed.saveAgain']!, exact: true }).click().catch(() => undefined);
    await notice.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('saved there again, with the edit', existsSync(join(h.repo, 'later.ts')) ? readFileSync(join(h.repo, 'later.ts'), 'utf8') : null, 'export const l = 1;\n// kept');
  });

  /*
   * Found by a check that failed under load (2026-12-15): the editor asks for the file every few seconds, and an answer that
   * came after the typing had begun was taken as if there were no edit yet: what was typed went, without a word.
   */
  await scenario('the editor: an answer asked for before the typing began does not write over it', {}, async (h, page, url) => {
    const file = join(h.repo, 'slow.ts');
    writeFileSync(file, 'export const s = 1;\n');
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'slow.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    // The next time the file is asked for, its answer is held until `go`; with `first`, as the file was before it was held.
    const hold = async (first: boolean): Promise<{ asked: Promise<void>; go: () => void; given: Promise<void> }> => {
      let asked = (): void => undefined;
      let go = (): void => undefined;
      let given = (): void => undefined;
      const out = { asked: new Promise<void>((r) => (asked = r)), go: () => go(), given: new Promise<void>((r) => (given = r)) };
      const gate = new Promise<void>((r) => (go = r));
      await page.route(
        (u) => u.pathname.endsWith('/workspace/file') && u.searchParams.get('path') === 'slow.ts',
        async (route) => {
          if (route.request().method() !== 'GET') return await route.fallback();
          const early = first ? await route.fetch() : null;
          asked();
          await gate;
          await route.fulfill({ response: early ?? (await route.fetch()) });
          given();
        },
        { times: 1 },
      );
      return out;
    };
    const typed = await hold(false);
    await typed.asked;
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// typed meanwhile');
    await page.getByRole('tab', { name: /slow\.ts/ }).locator('.wb-unsaved').waitFor();
    writeFileSync(file, 'export const s = 2;\n');
    typed.go();
    await typed.given;
    await page.waitForTimeout(700);
    t.check('what was typed is still there, not saved', [(await editorText(pane)).endsWith('// typed meanwhile'), await page.getByRole('tab', { name: /slow\.ts/ }).locator('.wb-unsaved').count()], [true, 1]);
    const kept = await page.evaluate(() => localStorage.getItem('cop.drafts.v1') ?? '');
    t.truthy('and kept in the browser', kept.includes('// typed meanwhile'), kept.slice(0, 300));
    await pane.locator('.ed-conflict').waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.check('the change on disk is said', await pane.locator('.ed-conflict').count(), 1);

    // The same with a save in between: the answer holds the file as it was before it.
    await pane.locator('.ed-conflict').getByRole('button', { name: en['ed.saveOver']!, exact: true }).click();
    await pane.locator('.ed-conflict').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    const saved = await hold(true);
    await saved.asked;
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(', and saved');
    await page.keyboard.press('Control+s');
    await page.getByRole('tab', { name: /slow\.ts/ }).locator('.wb-unsaved').waitFor({ state: 'detached' });
    saved.go();
    await saved.given;
    await page.waitForTimeout(700);
    t.check('saved while an answer was on its way: the editor keeps what was saved', [(await editorText(pane)).endsWith('// typed meanwhile, and saved'), readFileSync(file, 'utf8').endsWith('// typed meanwhile, and saved')], [true, true]);
  });

  // Third hunt (2026-11-20): a second browser tab, its editor clean, dropped the first tab's kept edit when the file changed.
  await scenario("the editor: a second browser tab does not drop the first one's kept edit", {}, async (h, page, url, context) => {
    writeFileSync(join(h.repo, 'both.ts'), 'export const b = 1;\n');
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'both.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    // The second tab opens with the folder's tabs, both.ts among them, clean.
    const second = await context.newPage();
    second.setDefaultTimeout(15_000);
    await second.goto(url('/'));
    await editorText(second.locator('.wb-file-pane:not([hidden])'));
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// first tab');
    await page.getByRole('tab', { name: /both\.ts/ }).locator('.wb-unsaved').waitFor();
    const keptBy = await page.waitForFunction(() => (localStorage.getItem('cop.drafts.v1') ?? '').includes('// first tab'), undefined, { timeout: 15_000 }).then(() => true, () => false);
    t.check('kept as it is typed', keptBy, true);
    // The chat changes it on disk: the clean second tab follows it.
    writeFileSync(join(h.repo, 'both.ts'), 'export const b = 2;\n');
    await second.waitForFunction(() => document.querySelector('.wb-file-pane:not([hidden]) .ed-monaco')?.textContent?.includes('b = 2'), undefined, { timeout: 15_000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    const kept = await page.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem('cop.drafts.v1') ?? '{}')));
    t.truthy("the first tab's edit is still kept", kept.includes('// first tab'), kept.slice(0, 300));
    await second.close();
  });

  // Third hunt (2026-11-20): with nothing kept by the browser, a link inside the app left the edit without a word.
  await scenario('the editor: an edit the browser could not keep is asked about before a link inside the app', {}, async (h, page, url, context) => {
    await context.addInitScript(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        if (key === 'cop.drafts.v1') throw new DOMException('full', 'QuotaExceededError');
        return set.call(this, key, value);
      };
    });
    writeFileSync(join(h.repo, 'unkept.ts'), 'export const u = 1;\n');
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'unkept.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// not kept');
    await page.getByRole('tab', { name: /unkept\.ts/ }).locator('.wb-unsaved').waitFor();
    await page.waitForTimeout(800);
    await page.locator('.wb-menu').getByRole('link', { name: en['nav.defaults']!, exact: true }).click();
    const asked = page.getByRole('alertdialog');
    await asked.waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.truthy('asked first, saying the edit would be lost', (await asked.textContent().catch(() => '') ?? '').includes(en['ed.leaveUnkept']!), await asked.textContent().catch(() => 'no dialog'));
    await asked.getByRole('button', { name: en['dialog.cancel']!, exact: true }).click().catch(() => undefined);
    await page.waitForTimeout(500);
    t.check('"Cancel": still here, the edit still there', [new URL(page.url()).pathname, (await editorText(page.locator('.wb-file-pane:not([hidden])'))).endsWith('// not kept')], ['/', true]);
  });

  // Third hunt (2026-11-20): why "Open a folder" did not open one was said only on the welcome page, behind an open file.
  await scenario('the workbench: an "Open a folder" that fails is said over an open file', {}, async (h, page, url) => {
    writeFileSync(join(h.repo, 'open.ts'), 'export const o = 1;\n');
    await page.route('**/api/browse-folder', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, reason: 'A folder dialog is already open.' }) }));
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'open.ts' }).click();
    await editorText(page.locator('.wb-file-pane:not([hidden])'));
    await page.getByRole('button', { name: en['chat.openFolder']!, exact: true }).first().click();
    const said = page.locator('.wb-problem');
    await said.waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.truthy('said, over the open file', (await said.textContent().catch(() => '') ?? '').includes('A folder dialog is already open.'), await said.count());
    await said.getByRole('button').click().catch(() => undefined);
    t.check('and closed at a press', await said.count(), 0);
  });

  /*
   * Several projects side by side (operator, 2026-12-31): a second one added beside the first, a third for reference only;
   * each its files in the tree and — those that may be changed — its git; the same file of two is two tabs, each saved
   * in its own project. And the bug it came with: another project opened, the conversation on the screen went on in the
   * folder before without a word.
   */
  await scenario('several projects: side by side in the tree and the Git view, and a conversation says which it works in', { execution: { mode: 'unattended', isolation: 'none-accepted' }, copilot: { defaultModel: 'Think deeper' } }, async (h, page, url) => {
    const two = join(h.base, 'second');
    const ref = join(h.base, 'manual');
    for (const d of [two, ref]) {
      mkdirSync(d, { recursive: true });
      await makeRepo(d);
    }
    writeFileSync(join(h.repo, 'same.ts'), 'export const x = 1;\n');
    writeFileSync(join(two, 'same.ts'), 'export const x = 2;\n');
    writeFileSync(join(two, 'only-two.ts'), 'export {};\n');
    writeFileSync(join(ref, 'read.ts'), 'export const r = 3;\n');
    const settings = await h.call<{ raw: Record<string, Record<string, unknown> | undefined> }>('GET', '/settings');
    await h.call('PUT', '/settings', { ...settings.raw, project: { ...(settings.raw.project ?? {}), others: [{ name: 'manual', rootDir: ref, level2: '', readOnly: true }] } });
    await page.route('**/api/browse-folder', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, path: two }) }));
    await page.goto(url('/'));
    const section = (dir: string): Locator => page.locator(`.wb-side .wb-project[data-project="${dir.replace(/\\/g, '\\\\')}"]`);
    await section(h.repo).getByRole('button', { name: 'same.ts' }).waitFor();
    await page.getByRole('button', { name: en['wb.addFolder']!, exact: true }).click();
    await section(two).waitFor();
    const listed = await h.call<Array<{ dir: string; active: boolean; readOnly: boolean }>>('GET', '/workspace/projects');
    t.check('added beside the first, none replaced; the one for reference last', [listed.filter((p) => p.active).map((p) => p.dir), listed.some((p) => p.dir === two && !p.readOnly), listed.at(-1)?.dir], [[h.repo], true, ref]);
    t.check('the reference one says so and has no "Work here"', [await section(ref).locator('.wb-project-tag').textContent(), await section(ref).locator('.wb-project-work').count()], [en['wb.referenceTag'], 0]);

    // The same file of two projects.
    await section(two).locator('.wb-project-name').click();
    await section(two).getByRole('button', { name: 'same.ts' }).dblclick();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    t.check('the second project\'s own file opened', (await editorText(pane)).trim(), 'export const x = 2;');
    await section(h.repo).getByRole('button', { name: 'same.ts' }).dblclick();
    await page.waitForFunction(() => document.querySelectorAll('.wb-tab').length === 2);
    t.check('and the first\'s in a tab of its own', (await editorText(pane)).trim(), 'export const x = 1;');
    await page.locator('.wb-tab').filter({ hasText: 'second' }).getByRole('tab').click();
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// two');
    await page.locator('.wb-tab').filter({ hasText: 'second' }).locator('.wb-unsaved').waitFor();
    t.check('only its own tab is marked as edited', await page.locator('.wb-unsaved').count(), 1);
    await page.keyboard.press('Control+S');
    await pane.locator('.ed-bar').getByText(en['ed.saved']!).waitFor();
    t.check('saved in its own project only', [readFileSync(join(two, 'same.ts'), 'utf8'), readFileSync(join(h.repo, 'same.ts'), 'utf8')], ['export const x = 2;\n// two', 'export const x = 1;\n']);
    await section(ref).locator('.wb-project-name').click();
    await section(ref).getByRole('button', { name: 'read.ts' }).dblclick();
    await editorText(pane);
    t.check('a file for reference: said, and refused by the server too', [((await pane.locator('.ed-bar').textContent()) ?? '').includes(en['wb.referenceTag']!), (await h.raw('PUT', '/workspace/file', { path: 'read.ts', text: 'x', dir: ref })).status, (await h.raw('GET', `/workspace/files?dir=${encodeURIComponent(h.base)}`)).status], [true, 400, 400]);

    // Git: each that may be changed, by itself.
    await page.getByRole('button', { name: en['wb.viewCommits']!, exact: true }).click();
    await section(two).locator('.wb-git-file').filter({ hasText: 'only-two.ts' }).first().waitFor();
    await section(h.repo).locator('.wb-git-file').filter({ hasText: 'same.ts' }).first().waitFor();
    t.check('the git of the two, not of the one for reference', [await page.locator('.wb-side .wb-project').count(), await section(ref).count(), await section(h.repo).locator('.wb-git-file').filter({ hasText: 'only-two.ts' }).count()], [2, 0, 0]);
    await section(two).locator('.wb-git-message').fill('Second project');
    await section(two).locator('.wb-git-buttons .primary').first().click();
    await section(two).locator('.wb-git-op.s-done').waitFor({ timeout: 20_000 });
    const subject = (dir: string): string => execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim();
    t.check('committed in the second only, and said only there', [subject(two), subject(h.repo), await section(h.repo).locator('.wb-git-op').count()], ['Second project', 'initial', 0]);

    if (process.env.COP_SHOT) await page.screenshot({ path: `${process.env.COP_SHOT}-git.png` });
    // A conversation begun in the first, then "Work here" on the second.
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Say where you are.', model: 'Think deeper' });
    h.chat.script(reply.steps("Set-Content -Path where.txt -Value 'first'"), reply.done('I wrote where.txt in the folder this conversation works in and read it back.'));
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await h.idle();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    await page.locator('.cs-body').getByText('I wrote where.txt').first().waitFor();
    t.check('in its own project: nothing to say', await page.locator('.cs-elsewhere').count(), 0);
    await section(two).locator('.wb-project-work').click();
    await page.waitForFunction(() => (document.querySelector('#cs-thread') as HTMLSelectElement | null)?.value === '');
    t.check('"Work here": the chat goes to a new conversation, both projects still there', [await section(h.repo).count(), await section(two).locator('.wb-project-tag.here').count()], [1, 1]);
    await page.locator('#cs-thread').selectOption(threadId);
    const said = page.locator('.cs-elsewhere');
    await said.waitFor();
    t.truthy('the older conversation says where it works, and the box names that folder', ((await said.textContent()) ?? '').includes(h.repo) && !((await page.locator('#cs-input').getAttribute('placeholder')) ?? '').includes('second'), await said.textContent());
    if (process.env.COP_SHOT) await page.screenshot({ path: `${process.env.COP_SHOT}-tree.png` });
    await said.getByRole('button').click();
    await page.getByRole('checkbox', { name: en['chat.review']! }).uncheck();
    h.chat.script(reply.steps("Set-Content -Path where.txt -Value 'second'"), reply.done('I wrote where.txt in the second project, where this conversation was begun.'));
    await page.locator('#cs-input').fill('Say where you are.');
    await page.locator('#cs-input').press('Enter');
    await page.locator('.cs-body').getByText('I wrote where.txt in the second project').first().waitFor({ timeout: 40_000 });
    await h.idle();
    t.check('a new message runs in the project chosen', [readFileSync(join(two, 'where.txt'), 'utf8').trim(), readFileSync(join(h.repo, 'where.txt'), 'utf8').trim()], ['second', 'first']);
  });

  // Third hunt (2026-11-20): the same folder spelled another way — a slash at its end — lost its tabs and its edits.
  await scenario('the editor: the same folder spelled another way keeps its tabs and edits', {}, async (h, page, url) => {
    writeFileSync(join(h.repo, 'spelled.ts'), 'export const s = 1;\n');
    const raw = (await h.call<{ raw: Record<string, Record<string, unknown> | undefined> }>('GET', '/settings')).raw;
    await h.call('PUT', '/settings', { ...raw, project: { ...(raw.project ?? {}), rootDir: `${h.repo}\\`, others: [] } });
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'spelled.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// spelled');
    await page.getByRole('tab', { name: /spelled\.ts/ }).locator('.wb-unsaved').waitFor();
    await page.waitForTimeout(800);
    // Another folder, then this one again, picked as the dialog spells it: without the slash.
    const other = join(h.base, 'another-folder');
    mkdirSync(other, { recursive: true });
    await h.call('POST', '/workspace/open', { dir: other });
    await h.call('POST', '/workspace/open', { dir: h.repo });
    t.check('(the folder is now spelled without the slash)', (await h.call<{ dir: string }>('GET', '/workspace')).dir, h.repo);
    await page.reload();
    const tab = page.getByRole('tab', { name: /spelled\.ts/ });
    await tab.locator('.wb-unsaved').waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.truthy('opened again without the slash: its tab and its edit back', (await tab.locator('.wb-unsaved').count()) === 1 && (await editorText(page.locator('.wb-file-pane:not([hidden])')).catch(() => '')).endsWith('// spelled'), await tab.count());
  });

  await scenario('the editor: an edit not saved survives Settings and a reload; each folder its own tabs; a file saved only where it was opened', {}, async (h, page, url) => {
    const a = h.repo;
    const b = join(h.base, 'other');
    mkdirSync(b, { recursive: true });
    writeFileSync(join(a, 'greet.ts'), 'export const a = 1;\n');
    writeFileSync(join(b, 'greet.ts'), 'export const b = 2;\n');
    const raw = (await h.call<{ raw: Record<string, Record<string, unknown> | undefined> }>('GET', '/settings')).raw;
    await h.call('PUT', '/settings', { ...raw, project: { ...(raw.project ?? {}), rootDir: a, name: 'alpha', level2: 'Notes of alpha.', readOnly: false, others: [] } });
    await page.goto(url('/'));
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'greet.ts' }).click();
    const pane = page.locator('.wb-file-pane:not([hidden])');
    await editorText(pane);
    await pane.locator('.ed-monaco .view-lines').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// kept');
    const tab = page.getByRole('tab', { name: /greet\.ts/ });
    await tab.locator('.wb-unsaved').waitFor();

    await page.locator('.wb-menu').getByRole('link', { name: en['nav.defaults']!, exact: true }).click();
    await page.waitForURL(/\/settings/);
    await page.goto(url('/'));
    await tab.locator('.wb-unsaved').waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.truthy('Settings and back: its tab open again, the edit there, not saved', (await tab.locator('.wb-unsaved').count()) === 1 && (await editorText(page.locator('.wb-file-pane:not([hidden])'))).endsWith('// kept'), await editorText(page.locator('.wb-file-pane:not([hidden])')).catch(() => ''));
    await page.reload();
    await tab.locator('.wb-unsaved').waitFor({ timeout: 15_000 }).catch(() => undefined);
    t.truthy('a reload: the same', (await tab.locator('.wb-unsaved').count()) === 1 && (await editorText(page.locator('.wb-file-pane:not([hidden])'))).endsWith('// kept'), '');
    t.check('nothing saved meanwhile', readFileSync(join(a, 'greet.ts'), 'utf8'), 'export const a = 1;\n');

    // Another folder opened: the project, with its own; the tabs its own.
    await h.call('POST', '/workspace/open', { dir: b });
    const project = async (): Promise<Record<string, unknown>> => ((await h.call<{ raw: Record<string, Record<string, unknown>> }>('GET', '/settings')).raw.project ?? {}) as Record<string, unknown>;
    const onB = await project();
    t.check('another folder opened: the project, with nothing of the one before', [onB.rootDir, onB.name, onB.level2, onB.readOnly], [b, '', '', false]);
    await page.reload();
    await page.getByRole('tree', { name: en['wb.files']! }).getByRole('button', { name: 'greet.ts' }).waitFor();
    t.check('its tabs its own: none of the folder before', await page.getByRole('tab', { name: /greet\.ts/ }).count(), 0);
    const into = await h.raw('PUT', '/workspace/file', { path: 'greet.ts', text: 'export const a = 1;\n// kept', dir: a });
    t.check('a file opened in the folder before, saved now: refused, the other folder\'s file untouched', [into.status, readFileSync(join(b, 'greet.ts'), 'utf8')], [400, 'export const b = 2;\n']);

    // Back: the project with its own name and notes, its tab and its edit, saved where it was opened.
    await h.call('POST', '/workspace/open', { dir: a });
    const onA = await project();
    t.check('opened again: the project with its own name and notes', [onA.rootDir, onA.name, onA.level2], [a, 'alpha', 'Notes of alpha.']);
    await page.reload();
    await tab.locator('.wb-unsaved').waitFor({ timeout: 15_000 }).catch(() => undefined);
    await page.locator('.wb-file-pane:not([hidden]) .ed-monaco .view-lines').click();
    await page.keyboard.press('Control+S');
    await page.locator('.wb-file-pane:not([hidden]) .ed-bar').getByText(en['ed.saved']!).waitFor();
    t.check('its edit saved in its own folder', [readFileSync(join(a, 'greet.ts'), 'utf8'), readFileSync(join(b, 'greet.ts'), 'utf8')], ['export const a = 1;\n// kept', 'export const b = 2;\n']);
    await page.reload();
    await editorText(page.locator('.wb-file-pane:not([hidden])'));
    t.check('saved: nothing kept for it any more', await tab.locator('.wb-unsaved').count(), 0);
  });

  /*
   * Plan mode in the chat (2026-10-20, "as in Claude Code"): turned on under the box, the message first gets a plan,
   * asked about in the conversation — even with commands run without asking — and the work only after it is approved.
   */
  await scenario('plan mode in the chat: the plan asked about in the conversation, then the work', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await page.goto(url('/'));
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.waitFor();
    const plan = page.getByRole('checkbox', { name: en['chat.planMode']! });
    t.check('plan mode is off at first', await plan.isChecked(), false);
    await plan.check();
    const note = 'Keep it to one word.';
    h.chat.script(
      reply.plan({ files: ['planned.txt'] }),
      (m) => {
        t.truthy('the approval and its note reach the chat', m.text.startsWith('The operator approved your plan.') && m.text.includes(note), m.text.slice(0, 300));
        return reply.steps(write('planned.txt', 'planned'));
      },
      reply.done('I wrote planned.txt as the plan said and read it back to check it.'),
    );
    await input.fill('Create planned.txt holding the word planned.');
    await input.press('Enter');
    const card = page.locator('.cs-plan-ask .approval');
    await card.waitFor({ timeout: 30_000 });
    t.truthy('the plan is asked about in the conversation, though commands run without asking', ((await card.textContent()) ?? '').includes('create the file'), await card.textContent());
    t.check('with its three answers', await card.locator('button:not(.copy-btn):not(.info-btn)').allTextContents(), [en['pm.approve'], en['pm.revise'], en['pm.stop']]);
    t.check('and says who asks: plan mode', await card.locator('.actor-chip').textContent(), 'Asked by: Plan mode');
    // "Copy" on the plan (operator, 2026-10-21): the whole plan, under its headings, at its top and at its foot.
    t.check('"Copy" at the plan\'s top and at its foot', await card.locator('.plan-view .copy-btn').count(), 2);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await card.locator('.plan-view .copy-btn').first().click();
    const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    t.truthy(
      'it copies the plan whole: what is there, the approach, the steps numbered, the files, how it is shown done',
      copied.startsWith(`## ${en['pm.existing']}\n\nOnly README.md`) && copied.includes(`## ${en['pm.steps']}\n\n1. create the file\n2. read it back`) && copied.includes('- `planned.txt`') && copied.includes(`## ${en['pm.verification']}`),
      copied,
    );
    const planCopied = await copiedFrom(page, card);
    t.truthy('"Copy all" under its answers: its heading, what it says, the plan', planCopied.startsWith(en['pm.cardTitle']!.split('{title}')[0]!) && planCopied.includes(en['pm.cardWhy']!) && planCopied.endsWith(copied), planCopied);
    t.check('and not in the banner over the workbench', await page.locator('.approval-banner .approval').count(), 0);
    t.check('nothing was changed before it is approved', existsSync(join(h.repo, 'planned.txt')), false);
    /*
     * The note and "Ask for another plan" (operator, 2026-11-02: "it cannot be pressed without text in the field ... an i
     * button, or a hint when the mouse is over the button"; "make the field's information clearer"): the field named
     * plainly with what it is for under its name, the button off and saying why until the note says what to change, its ⓘ
     * saying how, in the card's own words.
     */
    const noteBox = card.getByRole('textbox', { name: en['pm.note']! });
    const hint = card.locator('.pm-note-hint');
    t.check('the note named plainly, what it is for under its name and read with the field', [(await card.locator(`label[for="${await noteBox.getAttribute('id')}"]`).textContent())?.trim(), (await hint.textContent())?.trim(), await noteBox.getAttribute('aria-describedby')], [en['pm.note'], en['pm.noteHint'], await hint.getAttribute('id')]);
    const revise = card.getByRole('button', { name: en['pm.revise']!, exact: true });
    t.check('"Ask for another plan" off while the note is empty, the pointer over it saying what to do first', [await revise.isDisabled(), await revise.getAttribute('title')], [true, en['pm.reviseOffWhy']]);
    await noteBox.fill('   ');
    t.check('spaces are no note', await revise.isDisabled(), true);
    const about = en['info.about']!.replace('{name}', en['pm.revise']!);
    await card.getByRole('button', { name: about, exact: true }).click();
    const how = ((await page.getByRole('dialog', { name: about }).textContent()) ?? '');    t.truthy('its ⓘ says how, naming the field and the buttons as the card does', how.includes(`Write in “${en['pm.note']}”`) && how.includes(`Press “${en['pm.revise']}”`) && how.includes(`With “${en['pm.approve']}”`) && !how.includes('{'), how);
    await page.keyboard.press('Escape');
    await noteBox.fill(note);
    t.check('with a note, on, the pointer over it saying what it does', [await revise.isEnabled(), await revise.getAttribute('title')], [true, en['pm.reviseWhy']]);
    await card.getByRole('button', { name: en['pm.approve']!, exact: true }).click();
    await page.locator('.cs-body').getByText('I wrote planned.txt as the plan said').waitFor({ timeout: 30_000 });
    t.check('approved: the work, then done', [existsSync(join(h.repo, 'planned.txt'))], [true]);
    const shown = page.locator('details.cs-plan');
    await shown.waitFor();
    t.check('the approved plan stays under the message, folded', ((await shown.locator('summary').textContent()) ?? '').trim(), en['chat.planShown']!.replace('{v}', '1'));
    const thread = (await h.call<Array<{ id: string }>>('GET', '/chat/threads'))[0]!.id;
    t.check('the conversation keeps plan mode', (await h.call<{ planMode?: string }>('GET', `/sessions/${thread}`)).planMode, 'approve');
    // The box answers the click at once, before the API has; `uncheck` fails on a box that waits for the server.
    await plan.uncheck();
    await waitFor('plan mode off for the conversation', async () => ((await h.call<{ planMode?: string }>('GET', `/sessions/${thread}`)).planMode === 'off' ? true : null), 10_000).catch(() => undefined);
    t.check('turned off under the box, for this conversation', (await h.call<{ planMode?: string }>('GET', `/sessions/${thread}`)).planMode, 'off');
  });

  /*
   * Who works, said everywhere (operator, 2026-10-22: "show clearly what the bot is doing and who works"; "a LIVE mark
   * beside Chat while the bot works"; "and in the tab that says copilot-operator"; "make it easier to see where my
   * prompts are"): LIVE beside Chat saying who, the tab's title, the working line and the status bar naming the
   * worker, the command card saying who asks, the operator's own message headed and kept in sight; all of it gone
   * when the work ends.
   */
  await scenario('who works, said: LIVE beside Chat, the tab\'s title, the working line, the card; the operator\'s message headed', { execution: { mode: 'confirm' } }, async (h, page, url) => {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create live.txt holding live.', model: 'Think deeper' });
    h.chat.script(
      async () => {
        await answered;
        return reply.steps(write('live.txt', 'live'));
      },
      reply.done('I wrote live.txt holding the word live and read it back to check that it is there.'),
    );
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const tab = page.getByRole('tablist', { name: en['wb.chatPanel']! }).getByRole('tab');
    const badge = tab.locator('.wb-live-badge');
    await page.locator('.cs-turn').first().waitFor();
    t.check('idle: no LIVE beside Chat, and the tab is the name alone', [await badge.count(), await page.title()], [0, 'copilot-operator']);
    const head = page.locator('.cs-turn').first().locator('.cs-user-head');
    t.check("the operator's message is headed: You, Your message 1, and its time", [await head.locator('.cs-user-who').textContent(), await head.locator('.cs-user-n').textContent(), /^\d{2}:\d{2}$/.test((await head.locator('time').textContent()) ?? '')], [en['chat.you'], 'Your message 1', true]);
    // It moves with the conversation (2026-10-23: it stayed on top, which the operator did not want), and is filled.
    t.check('it moves with the conversation, not kept on top', await page.locator('.cs-user-row').first().evaluate((el) => getComputedStyle(el).position), 'static');
    const filled = await page.locator('.cs-user').first().evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--you-bg)';
      document.body.append(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return [getComputedStyle(el).backgroundColor, want, getComputedStyle(el).color];
    });
    t.check('and filled in its own colour, white on the accent', [filled[0] === filled[1], filled[2]], [true, 'rgb(255, 255, 255)']);

    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'confirm' });
    await badge.waitFor({ timeout: 15_000 });
    await waitFor('who is at work to be said', async () => ((await badge.getAttribute('aria-label')) ?? '').includes(en['actor.worker']!) || null, 15_000).catch(() => undefined);
    t.check('working: LIVE beside Chat, saying who', [await badge.textContent(), await badge.getAttribute('aria-label')], ['LIVE', 'The bot is working — Worker']);
    // "Working." "Working.." "Working..." in the tab, going round (2026-10-23).
    const titles = new Set<string>();
    for (const until = Date.now() + 2_000; Date.now() < until; ) {
      titles.add(await page.title());
      await page.waitForTimeout(120);
    }
    t.check('the tab says the bot is working, its dots going round', [...titles].filter((x) => /^Working\.{1,3} — copilot-operator$/.test(x)).sort(), ['Working. — copilot-operator', 'Working.. — copilot-operator', 'Working... — copilot-operator']);
    await page.locator('.cs-working .actor-chip').waitFor();
    t.check('the working line and the status bar name the worker', [await page.locator('.cs-working .actor-chip').textContent(), await page.locator('.wb-statusbar .actor-chip').textContent()], [en['actor.worker'], en['actor.worker']]);

    answer();
    const ask = page.locator('.cs-ask');
    await ask.waitFor({ timeout: 20_000 });
    t.check('the command card says who asks', await ask.locator('.actor-chip').textContent(), 'Asked by: Worker');
    await waitFor('the tab to say something waits', async () => (await page.title()) === 'Waiting for you (1) — copilot-operator' || null, 10_000).catch(() => undefined);
    t.check('the tab says first that something waits for the operator', await page.title(), 'Waiting for you (1) — copilot-operator');
    // What the card asks about, to copy (operator, 2026-10-26: "see whether other blocks of the chat lack a copy button").
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await ask.getByRole('button', { name: en['chat.copyAsked']!, exact: true }).click();
    t.check('"Copy" on the card: what it asks about, as shown', (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), ((await ask.locator('pre.cs-out').textContent()) ?? '').replace(/\r\n/g, '\n'));
    const askCopied = await copiedFrom(page, ask);
    t.truthy('"Copy all" under its answers: its heading and the command', askCopied.startsWith(`${en['chat.askTitle']}\n\n\`\`\`\n`), askCopied);
    await ask.getByRole('button', { name: en['chat.askRun']!, exact: true }).click();
    await page.locator('.cs-body').getByText('I wrote live.txt holding the word live').waitFor({ timeout: 30_000 });
    await waitFor('LIVE to go', async () => (await badge.count()) === 0 || null, 15_000).catch(() => undefined);
    await waitFor('the tab to say it is done', async () => (await page.title()) === 'Done — copilot-operator' || null, 10_000).catch(() => undefined);
    t.check('ended: no LIVE, the tab says "Done", no working line', [await badge.count(), await page.title(), await page.locator('.cs-working').count()], [0, 'Done — copilot-operator', 0]);
  });

  /*
   * The chat's question (operator, 2026-10-23: "answers to click; a command the chat wants run by hand is a button,
   * and the bot runs it"): a card in the conversation, asked by the worker, its recommended answer first and
   * highlighted, the command an answer carries said on it; clicked, the bot runs it and the work goes on.
   */
  await scenario('the chat asks: its answers to click, the recommended first, one that runs a command run by the bot', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write asked.txt once I agree.', model: 'Think deeper' });
    h.chat.script(
      reply.ask('Shall I write asked.txt now?', [{ answer: 'Yes, write it', run: write('asked.txt', 'yes') }, 'Not yet']),
      reply.done('asked.txt was written by the command of the answer chosen, and read back: it holds yes.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-question');
    await card.waitFor({ timeout: 30_000 });
    t.check('the card: the chat asks, and says who', [((await card.locator('.cs-ask-head strong').textContent()) ?? '').trim(), await card.locator('.actor-chip').textContent()], [en['chat.question'], 'Asked by: Worker']);
    const options = card.locator('.cs-options button');
    t.check('its answers in order, the first the recommended one, highlighted', [await options.count(), await options.first().getAttribute('title'), ((await options.first().getAttribute('class')) ?? '').includes('primary')], [2, en['chat.optionRecommended'], true]);
    t.truthy('the answer that carries a command says what it runs', ((await options.first().locator('.cs-option-run').textContent()) ?? '').includes("Set-Content -Path asked.txt"), await options.first().textContent());
    // "Copy" (operator, 2026-11-02): the answers offered, the recommended one and what one runs said, and how it is answered.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await card.getByRole('button', { name: en['chat.copyQuestion']!, exact: true }).click();
    const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    t.check('"Copy" takes the question, its answers in order and how it is answered', copied,
      `Shall I write asked.txt now?\n\n${en['chat.copyOne']}\n1. Yes, write it (${en['chat.optionRecommended']})\n   ${en['chat.optionRuns']!.replace('{cmd}', write('asked.txt', 'yes'))}\n2. Not yet\n\n${en['chat.copyWrite']!.replace('{answer}', en['lead.answer']!).replace('{send}', en['lead.send']!)}`);
    t.check('"Copy all" under its answers: who asks, and all of that', await copiedFrom(page, card), `${en['chat.question']}\n\n${copied}`);
    await options.first().click();
    await page.locator('.cs-body').getByText('asked.txt was written by the command').waitFor({ timeout: 30_000 });
    t.check('clicked: the bot ran it, and the work went on to its end', existsSync(join(h.repo, 'asked.txt')) ? readFileSync(join(h.repo, 'asked.txt'), 'utf8').trim() : null, 'yes');
  });

  /*
   * A question of several answers (operator, 2026-11-02: "more than one choice — I do not want them to look like radio
   * buttons or check boxes"): the same buttons, a press marks one chosen and a second takes it off, and one button sends
   * the ones chosen with what is written; "Copy" says more than one may be chosen, and how.
   */
  await scenario('the chat asks a question of several answers: pressed to choose, sent together', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write picked.txt with the words I choose.', model: 'Think deeper' });
    let told = '';
    h.chat.script(
      reply.ask('Which words should picked.txt hold?', ['alpha', 'beta', 'gamma'], undefined, true),
      (m) => {
        told = m.text;
        return reply.steps(write('picked.txt', 'alpha gamma'));
      },
      reply.done('picked.txt holds alpha and gamma, as the operator chose, and was read back to check it.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-question');
    await card.waitFor({ timeout: 30_000 });
    const send = card.getByRole('button', { name: en['chat.sendChosen']!, exact: true });
    const pressed = async (): Promise<Array<string | null>> => card.locator('.cs-options button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-pressed')));
    t.check(
      'a line says more than one may be chosen; none chosen yet, "Send the choice" off, and no "Send the answer"',
      [(await card.locator('.cs-many-hint').textContent())?.trim(), await pressed(), await send.isDisabled(), await card.getByRole('button', { name: en['lead.send']!, exact: true }).count()],
      [en['chat.manyHint']!.replace('{send}', en['chat.sendChosen']!).replace('{answer}', en['lead.answer']!), ['false', 'false', 'false'], true, 0],
    );
    t.check('the answers are the same buttons: no tick boxes, no round buttons', await card.locator('input[type="checkbox"], input[type="radio"]').count(), 0);
    for (const word of ['gamma', 'beta', 'alpha', 'beta']) await card.getByRole('button', { name: word, exact: true }).click();
    t.check('pressed, chosen; pressed again, taken off; nothing sent yet', [await pressed(), await send.isEnabled(), told], [['true', 'false', 'true'], true, '']);    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await card.getByRole('button', { name: en['chat.copyQuestion']!, exact: true }).click();
    const copied = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    t.check('"Copy" says more than one may be chosen, and how it is answered', copied,
      `Which words should picked.txt hold?\n\n${en['chat.copyMany']!.replace('{send}', en['chat.sendChosen']!)}\n1. alpha (${en['chat.optionRecommended']})\n2. beta\n3. gamma\n\n${en['chat.copyWriteMany']!.replace('{answer}', en['lead.answer']!).replace('{send}', en['chat.sendChosen']!)}`);
    await card.getByRole('textbox', { name: en['lead.answer']! }).fill('On one line.');
    await send.click();
    await page.locator('.cs-body').getByText('picked.txt holds alpha and gamma').waitFor({ timeout: 30_000 });
    t.check('sent: the chat is told the ones chosen, in their order, and what was written', told.split('\n\nGo on')[0],
      'The operator answered your question ("Which words should picked.txt hold?"), choosing 2 of your answers:\n\n- alpha\n- gamma\n\nAnd wrote:\n\nOn one line.');
  });

  /*
   * The chat follows its newest (operator, 2026-10-27: "the chat scrolls down by itself, so the user sees the latest;
   * scrolled up to older events, the automatic scrolling stops until the user scrolls back to the very bottom; opening
   * 'The subtasks in the plan', and every fold like it, must not change that: we keep seeing the latest").
   */
  await scenario('the chat follows its newest: "The subtasks in the plan" opened keeps it there, scrolled up it stays put, back at the bottom it follows again', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    const long = Array.from({ length: 30 }, (_, i) => `Point ${i + 1}: the assignment, understood at length, so that the conversation is taller than the chat.`).join('\n\n');
    let releaseWorker!: () => void;
    const workerHeld = new Promise<void>((r) => (releaseWorker = r));
    const todo = ['Survey the project', 'Write a.txt', 'Write b.txt', 'Write c.txt', 'Read them back', 'Say what was done'].map((title, i) => ({ title, status: i === 0 ? 'running' : 'planned' }));
    h.chat.script(
      reply.lead.delegate({ title: 'Survey the project' }, { understanding: long, todo }),
      async () => {
        await workerHeld;
        return reply.steps('Get-ChildItem -Name');
      },
      reply.done('The project folder holds README.md at its root, and nothing else that the assignment names.'),
      reply.lead.done('The survey was all there was to do: the folder holds README.md and nothing else the assignment names.'),
    );
    await page.goto(url('/'));
    await page.getByRole('checkbox', { name: en['chat.lead']! }).check();
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Say at length what the assignment is, then survey the project.');
    await input.press('Enter');
    const body = page.locator('.cs-body');
    const fold = page.locator('.cs-lead-progress details.cs-ledger');
    await fold.waitFor({ timeout: 30_000 });
    const gap = async (): Promise<number> => await body.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
    await waitFor('the chat at its newest', async () => ((await gap()) <= 24 ? true : null), 10_000).catch(() => undefined);
    t.check('taller than the chat, and shown at its newest', [await body.evaluate((el) => el.scrollHeight > el.clientHeight * 1.5), (await gap()) <= 24], [true, true]);
    await fold.locator('summary').click();
    await waitFor('the list to open', async () => ((await fold.locator('.cs-todo').count()) === 6 ? true : null), 5_000).catch(() => undefined);
    await sleep(300);
    t.check('"The subtasks in the plan" opened: its list open, and the chat still at its newest', [await fold.evaluate((d) => (d as HTMLDetailsElement).open), await fold.locator('.cs-todo').count(), (await gap()) <= 24], [true, 6, true]);

    // Scrolled up by the operator, to read: it stays on what they are reading while the work goes on and adds to it.
    const box = (await body.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -900);
    await waitFor('the wheel to scroll', async () => ((await gap()) > 300 ? true : null), 5_000).catch(() => undefined);
    const reading = async (): Promise<string> => await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.textContent?.slice(0, 80) ?? '', [box.x + 40, box.y + box.height / 2]);
    const before = await reading();
    t.truthy('scrolled up by the operator, away from the newest', (await gap()) > 300 && before.startsWith('Point '), `${await gap()}px from the bottom, reading "${before}"`);
    releaseWorker();
    await page.locator('.cs-lead-turn > .cs-end').waitFor({ timeout: 30_000 });
    await sleep(500);
    t.check('the work went on to its end below; the chat stayed on what the operator was reading', [await reading(), (await gap()) > 300], [before, true]);

    // Back at the very bottom: following again, the next message and its answer in view as they come.
    await page.mouse.wheel(0, 100_000);
    await waitFor('back at the bottom', async () => ((await gap()) <= 24 ? true : null), 5_000).catch(() => undefined);
    h.chat.script(reply.lead.done('Asked again: still nothing to change, the folder holds README.md alone at its root.', [], { understanding: 'Say once more what is in the folder; nothing to change.' }));
    await input.fill('And once more, say what is there.');
    await input.press('Enter');
    await body.getByText('Asked again: still nothing to change').waitFor({ timeout: 30_000 });
    await sleep(300);
    t.check('back at the bottom, it follows again: the next answer at the newest', (await gap()) <= 24, true);
  });

  /*
   * A question brings itself into view (operator, 2026-10-27: "if the bot asks something — a command to run, a question,
   * anything — the chat moves to it, wherever the user had scrolled; a big label in the centre, 'Waiting for the user's
   * action', well seen, that needs no button and goes when the user answers; the rest of the screen darkened, only the
   * place that waits left lit"). Typing in the chat's box when a card comes, the box keeps the keyboard.
   */
  await scenario('a question brings itself into view wherever the chat was scrolled; "Waiting for the user\'s action" over the darkened rest until it is answered', { execution: { mode: 'confirm' } }, async (h, page, url) => {
    const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of what the folder holds, said at length so the conversation is taller than the chat.`).join('\n\n');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Say at length what the folder holds.', model: 'Think deeper' });
    h.chat.script(reply.done(long));
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'confirm' });
    await h.idle();
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const body = page.locator('.cs-body');
    await body.getByText('Line 30 of what the folder holds').waitFor({ timeout: 30_000 });
    const box = (await body.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100_000);
    await waitFor('the chat at its top', async () => ((await body.evaluate((el) => el.scrollTop)) === 0 ? true : null), 5_000).catch(() => undefined);
    t.check('scrolled to the top, nothing waiting: no label, nothing darkened', [await body.evaluate((el) => el.scrollTop), await page.locator('.awaiting').count()], [0, 0]);

    h.chat.script(reply.steps(write('q.txt', 'q')), reply.done('q.txt was written by the command the operator let run, holding the letter q.'));
    await h.call('POST', '/chat', { text: 'Write q.txt.', threadId });
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'confirm' });
    const card = page.locator('.cs-ask');
    const label = page.locator('.awaiting-label');
    await card.waitFor({ timeout: 30_000 });
    await label.waitFor({ timeout: 5_000 });
    await sleep(400);
    const [c, b, l, ring] = await Promise.all([card.boundingBox(), body.boundingBox(), label.boundingBox(), page.locator('.awaiting-ring').first().boundingBox()]);
    t.check(
      'the card brought into view though the chat was at its top, and given the keyboard',
      [c!.y >= b!.y - 1 && c!.y + c!.height <= b!.y + b!.height + 1, (await page.evaluate(() => document.activeElement?.getAttribute('data-awaits') ?? '')) === (await card.getAttribute('data-awaits'))],
      [true, true],
    );
    const apart = (p: { x: number; y: number; width: number; height: number }, q: { x: number; y: number; width: number; height: number }): boolean => p.x + p.width <= q.x || q.x + q.width <= p.x || p.y + p.height <= q.y || q.y + q.height <= p.y;
    t.check(
      '"Waiting for the user\'s action": large, off the card, with nothing to press',
      [((await label.textContent()) ?? '').trim(), parseFloat(await label.evaluate((el) => getComputedStyle(el).fontSize)) >= 24, apart(l!, c!), await page.locator('.awaiting button').count()],
      [en['awaiting.title'], true, true, 0],
    );
    t.check(
      'the rest darkened, the card left lit inside a ring, and nothing of it takes a click',
      [await page.locator('.awaiting-shade').count(), ring!.x <= c!.x && ring!.y <= c!.y && ring!.x + ring!.width >= c!.x + c!.width && ring!.y + ring!.height >= c!.y + c!.height, await page.locator('.awaiting').evaluate((el) => getComputedStyle(el).pointerEvents)],
      [1, true, 'none'],
    );
    await card.getByRole('button', { name: en['chat.askRun']!, exact: true }).click();
    await label.waitFor({ state: 'detached', timeout: 10_000 });
    t.check('answered: the label and the darkening go by themselves', await page.locator('.awaiting').count(), 0);
    await body.getByText('q.txt was written by the command').waitFor({ timeout: 30_000 });
    await h.idle();

    // Writing in the chat's box when the next card comes: the box keeps the keyboard, so nothing typed goes to the card.
    let releaseR!: () => void;
    const heldR = new Promise<void>((r) => (releaseR = r));
    h.chat.script(
      async () => {
        await heldR;
        return reply.steps(write('r.txt', 'r'));
      },
      reply.done('r.txt was written by the command the operator let run, holding the letter r.'),
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Write r.txt.');
    await input.press('Enter');
    await waitFor('the box to be free again', async () => ((await input.isEnabled()) && (await input.inputValue()) === '' ? true : null), 10_000);
    await input.click();
    await page.keyboard.type('and then ');
    releaseR();
    await page.locator('.cs-ask').waitFor({ timeout: 30_000 });
    await label.waitFor({ timeout: 5_000 });
    await sleep(300);
    await page.keyboard.type('more');
    t.check('typing when the card came: the box kept the keyboard and every letter', [await page.evaluate(() => document.activeElement?.id ?? ''), await input.inputValue()], ['cs-input', 'and then more']);
    await page.locator('.cs-ask').getByRole('button', { name: en['chat.askRun']!, exact: true }).click();
    await body.getByText('r.txt was written by the command').waitFor({ timeout: 30_000 });
  });

  /*
   * A question in a conversation the chat does not show, with the chat's panel closed (2026-10-27): the panel opens on
   * the conversation that asks, its card lit.
   */
  await scenario('a question in a conversation not shown, the chat closed: the chat opens on the conversation that asks', { execution: { mode: 'confirm' } }, async (h, page, url) => {
    const a = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Say hello.', model: 'Think deeper' });
    h.chat.script(reply.done('Hello: nothing was asked for but a greeting, and nothing in the folder was changed.'));
    await h.call('POST', `/sessions/${a.threadId}/start`, { mode: 'confirm' });
    await h.idle();
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), a.threadId);
    await page.reload();
    await page.locator('.cs-body').getByText('Hello: nothing was asked for').waitFor({ timeout: 30_000 });
    await page.locator('.wb-chat-tabs').getByRole('button', { name: en['wb.toggleChat']!, exact: true }).click();
    t.check('the chat closed', await page.locator('aside.wb-chat').isHidden(), true);

    const b = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write c.txt.', model: 'Think deeper' });
    h.chat.script(reply.steps(write('c.txt', 'c')), reply.done('c.txt was written by the command the operator let run, holding the letter c.'));
    await h.call('POST', `/sessions/${b.threadId}/start`, { mode: 'confirm' });
    const card = page.locator('.cs-ask');
    await card.waitFor({ timeout: 30_000 });
    await waitFor('the conversation that asks to be the one shown', async () => ((await page.locator('#cs-thread').inputValue()) === b.threadId ? true : null), 10_000).catch(() => undefined);
    await page.locator('.awaiting-label').waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.check('the chat opened, on the conversation that asks, its card lit', [await page.locator('aside.wb-chat').isVisible(), await page.locator('#cs-thread').inputValue(), await page.locator('.awaiting-label').count()], [true, b.threadId, 1]);
    await card.getByRole('button', { name: en['chat.askRun']!, exact: true }).click();
    await page.locator('.cs-body').getByText('c.txt was written by the command').waitFor({ timeout: 30_000 });
  });

  /*
   * A problem opened (operator, 2026-11-02: "when I press one of the problems I want to see more of what happened: the
   * message ends in '...' as there is little room; on a press, all of it; and when it happened, and which chat it is
   * of"): the line its start, cut to fit; a press opens it under the line — all of it, what it comes from, when, the
   * chat and the message — with "Show its message in the chat" and "Copy", which takes all of it; a second press folds it.
   */
  /*
   * A setting saved while work goes on (operator, 2026-11-03: "when I change a setting, if it can be, let it take effect
   * at once, even while a task is running"): the page says what the work made of it — in force at once, from the next
   * message, or when the chat window opens again — and says nothing when nothing is at work.
   */
  await scenario('a setting saved while work goes on: at once, from the next message, with the window; nothing with nothing at work', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const [s] = await h.importPlan(planFor(h, 'live-settings', [task('live', 'live.txt')]));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let asked = false;
    h.chat.script(
      async () => {
        asked = true;
        await gate;
        return reply.steps(write('live.txt', 'live'));
      },
      reply.done(),
    );
    await h.call('POST', `/sessions/${s!.id}/start`, { mode: 'unattended' });
    try {
      await waitFor('the run to wait for the chat', async () => asked, 30_000);
      await page.goto(url('/settings'));
      t.check('the page says which settings a message at work takes at once', await page.getByText(en['def.live']).count(), 1);
      const notice = page.getByTestId('settings-taken');
      const said = async (): Promise<string> => (await notice.locator('.settings-taken-lines').innerText()).trim();
      await page.locator('#max-iterations').fill('45');
      await notice.waitFor({ timeout: 8_000 });
      t.check('a limit saved: in force at once for the work going on', await said(), en['live.now']);
      await notice.getByRole('button', { name: en['live.close'] }).click();
      t.check('closed with its ✕', await notice.count(), 0);
      await page.locator('#max-subtasks').fill('7');
      await notice.waitFor({ timeout: 8_000 });
      // At once since 2026-11-18, as every limit is: the lead is told how many are left with each report.
      t.check("the lead's subtasks: in force at once too", await said(), en['live.now']);
      await notice.getByRole('button', { name: en['live.close'] }).click();
      await page.locator('#reply-timeout').fill('700');
      await notice.waitFor({ timeout: 8_000 });
      // At once since 2026-11-18: the window open is handed it (it kept the one it was opened with, for days).
      t.check("the reply's wait: in force at once, the open window too", await said(), en['live.now']);
      await notice.getByRole('button', { name: en['live.close'] }).click();
    } finally {
      release();
    }
    await h.idle();
    await page.locator('#max-iterations').fill('46');
    await waitFor('the save with nothing at work', async () => (await settingsOf(h)).limits?.maxIterations === 46, 8_000);
    t.check('with nothing at work, nothing is said', await appears(page.getByTestId('settings-taken'), 1_500), false);
  });

  /*
   * "Done" (operator, 2026-11-03: "when the task ends, if there is no queue, let a message appear — 'Done', as the one
   * that we wait for the user's action does"): in the middle of the window once the work is over, gone at the first
   * click, not again after a reload; a message that ended otherwise says how it ended instead.
   */
  await scenario('"Done" once the work is over: gone at a click, not again after a reload; otherwise how it ended', { execution: { mode: 'unattended', isolation: 'none-accepted' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    const [ok, notOk] = await h.importPlan({ version: 1, sessions: [session(h, 'done-label', [task('done', 'done.txt')]), session(h, 'ended-label', [task('ended', 'ended.txt')])] });
    await page.goto(url('/settings'));
    const label = page.getByTestId('done-label');
    t.check('nothing said before any work', await appears(label, 2_500), false);
    h.chat.script(reply.steps(write('done.txt', 'done')), reply.done());
    await h.call('POST', `/sessions/${ok!.id}/start`, { mode: 'unattended' });
    await h.idle();
    await label.waitFor({ timeout: 10_000 });
    t.truthy('the work over: "Done" in the middle of the window', ((await label.textContent()) ?? '').includes(en['done.label']!), await label.textContent());
    const box = await label.boundingBox();
    t.truthy('in the middle of the window', !!box && Math.abs(box.x + box.width / 2 - 640) < 4 && Math.abs(box.y + box.height / 2 - 450) < 4, box);
    await page.mouse.click(20, 880);
    t.check('the first click takes it away', await label.count(), 0);
    await page.reload();
    t.check('not shown again after a reload', await appears(label, 3_000), false);
    h.chat.script(reply.steps('Get-ChildItem -Name'), reply.blocked());
    await h.call('POST', `/sessions/${notOk!.id}/start`, { mode: 'unattended' });
    await h.idle();
    await label.waitFor({ timeout: 10_000 });
    t.check('a message that did not end done says how it ended', ((await label.textContent()) ?? '').trim(), en['done.ended']!.replace('{status}', en['status.blocked']!));
    await page.keyboard.press('Shift');
    t.check('a key takes it away too', await label.count(), 0);
  });

  await scenario('a problem opened: all of what it says, when, its chat and message; a second press folds it', { execution: { mode: 'unattended', isolation: 'none-accepted' }, limits: { retryBlockedInFreshChat: 0 } }, async (h, page, url) => {
    const needed = Array.from({ length: 5 }, (_, i) => `part ${i + 1} of what is needed: the file the message names, put back where it was, with what it held`).join('; ');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Bring the missing file back.', model: 'Think deeper' });
    h.chat.script(reply.steps('Get-ChildItem'), reply.blocked(undefined, needed));
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await h.idle();
    const s = await h.session(threadId);
    const task = s.tasks[0]!;
    const reason = task.reason ?? '';
    t.truthy('the message ended blocked, on a reason longer than the line keeps', task.status === 'blocked' && reason.length > 200 && reason.includes('part 5 of what is needed') && !!task.finishedAt, task);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    await page.getByRole('tablist', { name: en['wb.panel']! }).getByRole('tab', { name: en['wb.problems']! }).click();
    const row = page.locator('.wb-problems li').first();
    const line = row.locator('.wb-problem-line .wb-row');
    await line.waitFor({ timeout: 15_000 });
    const name = row.locator('.wb-row-name');
    t.check('the line: its start, cut to fit, folded', [await name.textContent(), await name.evaluate((el) => el.scrollWidth > el.clientWidth), await line.getAttribute('aria-expanded'), await row.locator('.wb-problem-more').count(), await line.getAttribute('title')], [reason.slice(0, 200), true, 'false', 0, en['wb.problemMoreWhy']]);

    await line.click();
    const more = row.locator('.wb-problem-more');
    await more.waitFor({ timeout: 5_000 });
    const when = await page.evaluate((iso) => new Date(iso).toLocaleString('en-GB', { hour12: false }), task.finishedAt!);
    const shown = ((await page.locator('#cs-thread option:checked').textContent()) ?? '').trim();
    const copilot = s.chat?.name && s.chat.name !== shown ? s.chat.name : '';
    const chat = copilot ? `${shown} (${en['wb.problemInCopilot']!.replace('{name}', copilot)})` : shown;
    const facts = await more.locator('dl').evaluate((dl) => [...dl.querySelectorAll('dt')].map((dt) => [dt.textContent ?? '', dt.nextElementSibling?.textContent ?? '']));
    t.check('pressed: all of it, uncut, under the line', [await more.locator('.wb-problem-full').textContent(), await line.getAttribute('aria-expanded'), await line.getAttribute('title')], [reason, 'true', en['wb.problemLessWhy']]);
    t.check('what it comes from, when, the chat (as the chat names it) and the message', [shown, facts], [
      'Bring the missing file back.',
      [
        [en['wb.problemWhat'], en['wb.problemFromStop']!.replace('{status}', en['status.blocked']!)],
        [en['wb.problemWhen'], when],
        [en['wb.problemChat'], chat],
        [en['wb.problemMessage'], `1. ${task.title}`],
      ],
    ]);
    await more.getByRole('button', { name: en['wb.problemCopy']! }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    t.truthy('"Copy": all of it, with when, the chat and the message', copied.startsWith(reason) && copied.includes(`${en['wb.problemWhen']}: ${when}`) && copied.includes(`${en['wb.problemChat']}: ${chat}`) && copied.includes(`${en['wb.problemMessage']}: 1. ${task.title}`), copied);
    await more.getByRole('button', { name: en['wb.problemShow']!, exact: true }).click();
    t.check('"Show its message in the chat" is there, and leaves it open', await more.count(), 1);
    await line.click();
    t.check('a second press folds it', [await row.locator('.wb-problem-more').count(), await line.getAttribute('aria-expanded')], [0, 'false']);
  });

  /*
   * A card answered (operator, 2026-10-26: "when one of the possibilities is chosen, make the other inputs for the same
   * thing inactive"): from the press every answer of the card is off, the one chosen marked and at full strength, until
   * the card goes; a second press sends nothing; an answer that did not arrive gives them all back, its error on the
   * card. In the banner on top, a read of the list already on its way when the answer went does not bring the card
   * back with its answers on again.
   */
  await scenario('a card answered: its other answers off at once, the one chosen marked; given back only when it did not arrive', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write which.txt as I say.', model: 'Think deeper' });
    h.chat.script(reply.ask('Which word goes in which.txt?', ['first', 'second']), reply.done('The operator chose the second word for which.txt, and nothing else was asked for in this message.'));
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const card = page.locator('.cs-question');
    await card.waitFor({ timeout: 30_000 });
    const options = card.locator('.cs-options button');
    const box = card.locator('textarea');
    const send = card.getByRole('button', { name: en['lead.send']!, exact: true });
    const stop = card.getByRole('button', { name: en['lead.stop']!, exact: true });
    const offNow = async (): Promise<boolean[]> => [await options.nth(0).isDisabled(), await options.nth(1).isDisabled(), await box.isDisabled(), await send.isDisabled(), await stop.isDisabled()];
    await box.fill('my own words');
    let posts = 0;
    let fail = true;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const answers = /\/api\/approvals\/[^/?]+\/answer$/;
    await page.route(answers, async (r) => {
      posts += 1;
      if (fail) return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ statusCode: 400, message: 'The answer did not arrive.', error: 'Bad Request' }) });
      await held;
      await r.fallback();
    });
    // Did not arrive: every answer back on, nothing marked, why said on the card.
    await options.nth(1).click();
    await card.locator('.err').waitFor({ timeout: 5_000 });
    t.check('an answer that did not arrive: all of them on again, none marked, why said', [await offNow(), await card.locator('[data-chosen]').count(), ((await card.locator('.err').textContent()) ?? '').trim()], [[false, false, false, false, false], 0, 'The answer did not arrive.']);
    // On its way: the others off, the box too, the one chosen marked; a second press sends nothing.
    fail = false;
    await options.nth(1).dblclick();
    await card.locator('[data-chosen="sending"]').waitFor({ timeout: 5_000 });
    t.check('chosen: every answer off, the box too, the one chosen marked "on its way"', [await offNow(), await options.nth(1).getAttribute('data-chosen'), await card.locator('[data-chosen]').count(), await card.locator('.err').count()], [[true, true, true, true, true], 'sending', 1, 0]);
    t.check('the one chosen at full strength, the others faded', [await options.nth(1).evaluate((b) => getComputedStyle(b).opacity), await options.nth(0).evaluate((b) => getComputedStyle(b).opacity)], ['1', '0.45']);
    await sleep(500);
    t.check('pressed twice, sent once (and once before, that did not arrive)', posts, 2);
    release();
    await card.waitFor({ state: 'detached', timeout: 10_000 });
    await page.locator('.cs-body').getByText('The operator chose the second word for which.txt').waitFor({ timeout: 30_000 });
    await page.unroute(answers);
    await h.idle();

    // The banner on top, on another page: a command of a conversation that asks before each one.
    const second = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Write b.txt.', model: 'Think deeper' });
    h.chat.script(reply.steps(write('b.txt', 'b')), reply.done('b.txt was written by the command the operator let run, holding the letter b.'));
    let decided = false;
    let stale = '';
    const lists = /\/api\/approvals(\?|$)/;
    await page.route(lists, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      // After the answer, every read of the list is one made before it: the card still in it.
      if (decided && stale) return r.fulfill({ status: 200, contentType: 'application/json', body: stale });
      const res = await r.fetch();
      const body = await res.text();
      if (!decided && body.includes('b.txt')) stale = body;
      await r.fulfill({ response: res, body }).catch(() => undefined);
    });
    let releaseDecide!: () => void;
    const decideHeld = new Promise<void>((r) => (releaseDecide = r));
    const decides = /\/api\/approvals\/[^/?]+$/;
    await page.route(decides, async (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      decided = true;
      await decideHeld;
      await r.fallback();
    });
    await h.call('POST', `/sessions/${second.threadId}/start`, { mode: 'confirm' });
    await page.goto(url('/settings'));
    const banner = page.locator('.approval-banner .approval', { hasText: 'b.txt' });
    await banner.waitFor({ timeout: 30_000 });
    await waitFor('a read of the list with the card in it', async () => stale !== '' || null, 10_000);
    const run = banner.getByRole('button', { name: en['approval.run']!, exact: true });
    await run.click();
    await banner.locator('[data-chosen="sending"]').waitFor({ timeout: 5_000 });
    // "Copy all" is no answer, and stays on.
    const buttons = banner.locator('button:not(.copy-btn)');
    t.check('in the banner: Run marked, and none of its answers on', [await run.getAttribute('data-chosen'), (await buttons.evaluateAll((bs) => bs.map((b) => (b as HTMLButtonElement).disabled))).every(Boolean), await buttons.count()], ['sending', true, 4]);
    releaseDecide();
    t.truthy('answered, the card goes', await banner.waitFor({ state: 'detached', timeout: 5_000 }).then(() => true, () => false), await page.locator('.approval-banner').count());
    let back = 0;
    for (const until = Date.now() + 4_500; Date.now() < until; await sleep(150)) back = Math.max(back, await banner.count());
    t.check('and the reads made before the answer do not bring it back', back, 0);
    await page.unroute(lists);
    await page.unroute(decides);
    await h.idle();
    t.check('the command ran', existsSync(join(h.repo, 'b.txt')), true);
  });

  /*
   * "Pause" turns into "Continue" (operator, 2026-10-20): pressed, the work holds and the chat and the status bar
   * say so; "Continue" goes on to the end.
   */
  await scenario('"Pause" holds the chat\'s work and turns into "Continue", which goes on', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create later.txt holding later.', model: 'Think deeper' });
    h.chat.script(
      async () => {
        await answered;
        return reply.steps(write('later.txt', 'later'));
      },
      reply.done('I wrote later.txt holding the word later and read it back to check that it is there.'),
    );
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const pause = page.getByRole('button', { name: en['chat.pause']!, exact: true });
    const resume = page.getByRole('button', { name: en['chat.resume']!, exact: true });
    await pause.waitFor({ timeout: 15_000 });
    t.check('while it works: "Pause" beside "Stop"', await page.locator('.cs-bar button').allTextContents().then((all) => all.filter((x) => x === en['chat.pause'] || x === en['chat.stop'])), [en['chat.pause'], en['chat.stop']]);
    await pause.click();
    t.truthy('pressed, it turns into "Continue" at once', await appears(resume, 1_000), await page.locator('.cs-compose').textContent());
    t.truthy('the conversation says it is paused', await appears(page.locator('.cs-paused'), 5_000), null);
    t.check('the server holds it', (await h.call<{ paused?: boolean }>('GET', `/sessions/${threadId}`)).paused, true);
    t.truthy('and the status bar says so', await appears(page.locator('.wb-statusbar .wb-paused'), 10_000), await page.locator('.wb-statusbar').textContent());
    answer();
    await waitFor('the reply to be held before its command', async () => (await h.call<Array<{ type: string }>>('GET', `/sessions/${threadId}/events`)).some((e) => e.type === 'task-paused'), 15_000).catch(() => undefined);
    t.check('its command does not run while paused', existsSync(join(h.repo, 'later.txt')), false);
    await resume.click();
    await page.locator('.cs-body').getByText('I wrote later.txt holding the word later and read it back to check that it is there.').waitFor({ timeout: 30_000 });
    t.check('"Continue": the work went on to its end', readFileSync(join(h.repo, 'later.txt'), 'utf8').trim(), 'later');
    await waitFor('the buttons to go', async () => (await pause.count()) + (await resume.count()) === 0, 10_000).catch(() => undefined);
    t.check('ended: neither button is left, nor the note', [await pause.count(), await resume.count(), await page.locator('.cs-paused').count()], [0, 0, 0]);
  });

  /*
   * "Stop" pressed (operator, 2026-10-26): it is off at once and reads "Stopping." "Stopping.." "Stopping..." going
   * round, while the answer Copilot is writing is waited for; then the work has stopped and it goes.
   */
  await scenario('"Stop" pressed: off at once, "Stopping." with its dots going round, until the work has stopped', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create later.txt holding later.', model: 'Think deeper' });
    h.chat.script(async () => {
      await answered;
      return reply.steps(write('later.txt', 'later'));
    });
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await page.goto(url('/'));
    await page.locator('#cs-thread').waitFor();
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const stopButton = page.getByRole('button', { name: en['chat.stop']!, exact: true });
    await stopButton.waitFor({ timeout: 15_000 });
    await waitFor('the chat to be writing its answer', async () => (h.chat.pending === 0 ? true : null), 15_000).catch(() => undefined);
    await stopButton.click();
    const stoppingButton = page.locator('.cs-actions button.cs-stop');
    const seen: string[] = [];
    for (const until = Date.now() + 2_400; Date.now() < until; await sleep(60)) {
      const label = ((await stoppingButton.textContent().catch(() => '')) ?? '').trim();
      if (label && seen.at(-1) !== label) seen.push(label);
    }
    const word = en['chat.stoppingNow']!;
    t.check('pressed: off at once', [await stoppingButton.isDisabled(), await stoppingButton.getAttribute('aria-busy')], [true, 'true']);
    t.truthy('"Stopping." then "Stopping.." then "Stopping...", and again from the start', seen[0] === `${word}.` && seen.join('|').includes(`${word}.|${word}..|${word}...|${word}.`), seen);
    answer();
    await waitFor('the work to stop', async () => ((await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${threadId}`)).tasks[0]!.status === 'aborted' ? true : null), 30_000).catch(() => undefined);
    await stoppingButton.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('stopped: the message ended so, and the button has gone', [(await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${threadId}`)).tasks[0]!.status, await stoppingButton.count()], ['aborted', 0]);

    // "Continue" under the stopped message (2026-11-13): what it does, then the message carried on from where it got to.
    const carry = page.locator('.cs-carry');
    await carry.waitFor({ timeout: 10_000 });
    t.check('under the stopped message: "Continue", saying what it does', [((await carry.getByRole('button').textContent()) ?? '').trim(), ((await carry.textContent()) ?? '').includes(en['chat.carryOnNote']!)], [en['chat.carryOn'], true]);
    h.chat.script(reply.steps(write('later.txt', 'later')), reply.done());
    await carry.getByRole('button', { name: en['chat.carryOn']!, exact: true }).click();
    const statusNow = async (): Promise<string> => (await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${threadId}`)).tasks[0]!.status;
    await waitFor('the message carried on, and done', async () => ((await statusNow()) === 'done' ? true : null), 30_000).catch(() => undefined);
    await carry.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    t.check('carried on: done, its file written, and "Continue" gone', [await statusNow(), existsSync(join(h.repo, 'later.txt')), await carry.count()], ['done', true, 0]);
  });

  /*
   * The controls under the chat's box and on a message (2026-10-20): the arrow of a drop-down sits after its text,
   * not on it; a long ending has "Copy" under it too, a short one only beside it.
   */
  await scenario('the chat\'s drop-downs keep their arrow off the text, and a long ending has "Copy" under it too', {}, async (h, page, url) => {
    const long = Array.from({ length: 14 }, (_, i) => `Sentence ${i + 1} of what was done, which goes on for a while so the ending is long.`).join('\n\n');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Do a long thing.', model: 'Think deeper' });
    h.chat.script(reply.steps('Get-ChildItem -Name'), reply.done(long));
    t.check('it runs', (await h.call<{ started: boolean }>('POST', `/sessions/${threadId}/start`, { mode: 'unattended' })).started, true);
    await h.idle();
    await h.call('POST', '/chat', { text: 'And a short one.', threadId });
    h.chat.script(reply.steps('Get-ChildItem -Name'), reply.done());
    await h.call('POST', `/sessions/${threadId}/start`, { mode: 'unattended' });
    await h.idle();
    await page.goto(url('/'));
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    const ends = page.locator('.cs-end');
    await ends.nth(1).waitFor();
    const copies = async (i: number): Promise<number> => await ends.nth(i).getByRole('button', { name: en['chat.copySummary']!, exact: true }).count();
    await waitFor('the long ending to be measured', async () => (await copies(0)) === 2, 5_000).catch(() => undefined);
    t.check('a long ending: "Copy" beside it and under it; a short one: beside it only', [await copies(0), await copies(1)], [2, 1]);
    for (const id of ['cs-model', 'cs-thread']) {
      const room = await page.locator(`#${id}`).evaluate((el) => {
        const s = getComputedStyle(el);
        return { right: parseFloat(s.paddingRight), arrowAt: parseFloat(s.backgroundPositionX) || 0 };
      });
      t.truthy(`#${id}: room on the right for its arrow`, room.right >= 22, room);
    }
  });

  /*
   * Text that ran out of its box (operator, 2026-11-11, a photo: "the container of the text ends, and the text goes
   * on"). A finished message's ending listed paths with no space in them; the ending is a row (its mark, the text, its
   * Copy), and the text's column grew as wide as the longest path, so every line of it wrapped that wide, past the
   * green box, and the whole chat scrolled sideways. Whatever the text — a path, a word longer than the box, a code
   * line — it stays inside its box, in the ending and in the operator's own message, and the chat never scrolls sideways.
   */
  await scenario('a long path in an ending or a message stays inside its box, and the chat does not scroll sideways', {}, async (h, page, url) => {
    const path = 'automation/rules-engine/src/CAS.DataCapture.RulesEngine.Infrastructure/Workflows/Activities/DPS/TrimDuplicateChargesActivityWithAVeryLongName.cs';
    const summary = [
      'Pass 2 found exactly one test: DUP-01 only, with the local fixture and model evidence already in place.',
      '',
      `- ${path}`,
      `- ${path.replace(/\//g, '\\')}`,
      `- \`${path}\``,
      '',
      `A word longer than any box: ${'x'.repeat(220)}.`,
      '',
      '```',
      `Get-ChildItem -Recurse ${path} | Select-Object -ExpandProperty FullName | Out-String -Width 400`,
      '```',
      '',
      'Nothing else was changed.',
    ].join('\n');
    const { threadId } = await h.call<{ threadId: string }>('POST', '/chat', { text: `Look at ${path} and ${path.replace(/\//g, '\\')} and say what they do.`, model: 'Think deeper' });
    h.chat.script(reply.steps('Get-ChildItem -Name'), reply.done(summary));
    t.check('it runs', (await h.call<{ started: boolean }>('POST', `/sessions/${threadId}/start`, { mode: 'unattended' })).started, true);
    await h.idle();
    await page.goto(url('/'));
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), threadId);
    await page.reload();
    await page.locator('.cs-end').waitFor({ timeout: 30_000 });
    await page.locator('.cs-end').getByText('Nothing else was changed.').waitFor();
    /** Everything in the box whose right or left edge is outside it, by more than a pixel. */
    const outside = (selector: string) =>
      page.locator(selector).first().evaluate((box) => {
        const edge = box.getBoundingClientRect();
        const out: string[] = [];
        for (const el of Array.from(box.querySelectorAll('*'))) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > edge.right + 1 || r.left < edge.left - 1) out.push(`${el.tagName.toLowerCase()}.${(el as HTMLElement).className || ''} ${Math.round(r.left)}–${Math.round(r.right)} in ${Math.round(edge.left)}–${Math.round(edge.right)}`);
        }
        return out.slice(0, 6);
      });
    t.check('the ending: nothing outside its box', await outside('.cs-end'), []);
    t.check("the operator's message: nothing outside its box", await outside('.cs-user'), []);
    const sideways = await page.locator('.cs-body').evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    t.truthy('the chat does not scroll sideways', sideways.scroll <= sideways.client + 1, sideways);
    // Wrapped, not cut: the path is all there, to copy and to read.
    t.truthy('the path is still whole in the text', ((await page.locator('.cs-end').textContent()) ?? '').includes(path), path);
    // A word is broken only in the text: the ending's "Copy" keeps its word on one line, however long the text beside it.
    const copy = page.locator('.cs-end > .copy-btn');
    const copyLines = await copy.evaluate((el) => {
      const s = getComputedStyle(el);
      const line = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.3;
      return Math.round((el.getBoundingClientRect().height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom) - parseFloat(s.borderTopWidth) - parseFloat(s.borderBottomWidth)) / line);
    });
    t.check('"Copy" beside the ending: one line, its word whole', copyLines, 1);
  });

  /*
   * Bulgarian: chosen from the nav, said to the browser as lang="bg" for screen readers, remembered
   * across a reload, and — being longer than English almost everywhere — still fitting on a phone.
   */
  await scenario('in Bulgarian: chosen, remembered, and no page scrolls sideways on a phone', {}, async (h, page, url) => {
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create hello.txt holding hi.', model: 'Think deeper' });
    h.chat.script(reply.steps(write('hello.txt', 'hi')), reply.done());
    await h.run(sent.threadId);
    await page.goto(url('/settings'));
    const sessionsLink = page.locator('nav a[href="/settings"]');
    await sessionsLink.waitFor();
    await page.getByRole('button', { name: 'Language', exact: true }).first().click();
    await page.getByRole('menuitemradio', { name: /Български/ }).click();
    const lang = async (): Promise<[string, string]> => [((await sessionsLink.textContent()) ?? '').trim(), await page.evaluate(() => document.documentElement.lang)];
    await waitFor('the nav in Bulgarian', async () => (await lang())[0] === bg['nav.defaults'], 5_000).catch(() => undefined);
    t.check('the nav speaks Bulgarian and the page says lang="bg"', await lang(), [bg['nav.defaults'], 'bg']);
    await page.reload();
    await waitFor('the language to come back', async () => (await lang())[1] === 'bg', 5_000).catch(() => undefined);
    t.check('both survive a reload', await lang(), [bg['nav.defaults'], 'bg']);

    await page.setViewportSize({ width: 360, height: 780 });
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), sent.threadId);
    const pages = ['/', '/settings', '/system'];
    const wide: Record<string, number> = {};
    for (const size of ['normal', 'giant']) {
      await page.evaluate((textSize) => localStorage.setItem('cop.appearance', JSON.stringify({ textSize })), size);
      for (const p of pages) {
        await page.goto(url(p));
        await page.waitForLoadState('networkidle');
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (over > 1) wide[`${size} ${p}`] = over;
      }
    }
    t.check('in Bulgarian, pages wider than a phone screen (pixels too wide)', wide, {});
    t.check('and it was Bulgarian throughout', await page.evaluate(() => document.documentElement.lang), 'bg');
  });

  /*
   * The chat's controls of 2026-10-20: "Review" on by default and sent with the first message; "New chat" off on a chat
   * not begun and while a task runs, each time saying why when pointed at; "Pause", "Stop" and "Add to it" on one line;
   * the review's model asked by hand on a card that says so plainly; the files' icons without a frame.
   */
  await scenario('the chat\'s REVIEW box, "New chat" off while it works, "Pause", "Stop" and "Add to it" on one line', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await page.goto(url('/'));
    const review = page.getByRole('checkbox', { name: en['chat.review']! });
    await review.waitFor();
    t.check('"Review" is on by default', await review.isChecked(), true);
    const newChat = page.getByRole('button', { name: en['chat.newChat']!, exact: true });
    t.check('a new chat not begun: "New chat" off', await newChat.getAttribute('aria-disabled'), 'true');
    await newChat.hover();
    t.truthy('and it says why when pointed at', await appears(page.locator('#cs-new-tip').filter({ hasText: en['chat.newChatFresh']! }), 3_000), await page.locator('#cs-new-tip').textContent().catch(() => ''));
    await page.locator('.wb-side .file-ico').first().waitFor();
    t.check('the files have their icons without a frame', [await page.locator('.wb-side .file-ico').count() > 0, await page.locator('.wb-side .file-ico rect').count()], [true, 0]);

    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    h.chat.script(
      async () => {
        await answered;
        return reply.steps(write('checked.txt', 'checked'));
      },
      reply.done('I created checked.txt holding the word checked and read it back to check that it is there.'),
      reply.steps('Get-Content -Path checked.txt'),
      reply.pass('I read checked.txt and it holds exactly the word checked, as the task asked for.'),
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Create checked.txt holding the word checked.');
    await input.press('Enter');
    const pause = page.getByRole('button', { name: en['chat.pause']!, exact: true });
    await pause.waitFor({ timeout: 20_000 });
    const thread = (await h.call<Array<{ id: string }>>('GET', '/chat/threads'))[0]!.id;
    t.check('the first message took "Review" with it', (await h.call<{ review?: { enabled: boolean } }>('GET', `/sessions/${thread}`)).review?.enabled, true);
    await waitFor('"New chat" to go off', async () => (await newChat.getAttribute('aria-disabled')) === 'true', 10_000).catch(() => undefined);
    t.check('while it works: "New chat" off', await newChat.getAttribute('aria-disabled'), 'true');
    await newChat.hover();
    t.truthy('saying it comes on once it ends or is stopped', await appears(page.locator('#cs-new-tip').filter({ hasText: en['chat.newChatRunning']! }), 3_000), await page.locator('#cs-new-tip').textContent().catch(() => ''));
    await newChat.click({ force: true });
    t.check('pressed anyway, it does nothing: the conversation stays', await page.locator('#cs-thread').inputValue(), thread);
    const rows = await Promise.all([pause, page.getByRole('button', { name: en['chat.stop']!, exact: true }), page.getByRole('button', { name: en['chat.sendNote']!, exact: true })].map(async (b) => Math.round((await b.boundingBox())?.y ?? -1)));
    t.truthy('"Pause", "Stop" and "Add to it" on one line', rows.every((y) => y === rows[0] && y >= 0), rows);
    answer();

    // The review's conversation: its model chosen by hand (none named for it), on a card that says it is the review's.
    const card = page.locator('.approval').filter({ has: page.locator('.approval-review') });
    await card.waitFor({ timeout: 30_000 });
    t.truthy('the card says plainly it is the review\'s, and why another, stronger model', ((await card.locator('.approval-review').textContent()) ?? '').includes(en['approval.reviewModelTitle']!) && ((await card.locator('.approval-review').textContent()) ?? '').includes('stronger'), await card.textContent());
    await card.getByRole('button', { name: en['approval.manualReady']!, exact: true }).click();
    await page.locator('.cs-body').getByText('I created checked.txt holding the word checked').waitFor({ timeout: 30_000 });
    await waitFor('the work to end', async () => (await h.call<{ running: boolean }>('GET', `/sessions/${thread}`)).running === false, 30_000).catch(() => undefined);
    const ended = (await h.call<{ tasks: Array<{ status: string; review?: { verdict: string } }> }>('GET', `/sessions/${thread}`)).tasks[0];
    t.check('reviewed and passed', [ended?.status, ended?.review?.verdict], ['done', 'pass']);
    await waitFor('"New chat" to come on', async () => (await newChat.getAttribute('aria-disabled')) === null, 10_000).catch(() => undefined);
    t.check('ended: "New chat" on again', await newChat.getAttribute('aria-disabled'), null);
    await review.uncheck();
    await waitFor('the review off for the conversation', async () => (await h.call<{ review?: { enabled: boolean } }>('GET', `/sessions/${thread}`)).review?.enabled === false, 10_000).catch(() => undefined);
    t.check('unticked: off for this conversation', (await h.call<{ review?: { enabled: boolean } }>('GET', `/sessions/${thread}`)).review?.enabled, false);
  });

  /*
   * The review's model in the chat (operator, 2026-10-21: "is the review model used by the chat? If so, put it in the
   * chat as an option, with its drop-down"): under the work's while "Review" is ticked; Settings' one unless another is
   * chosen; the choice goes with the first message, the review runs on it, and an open conversation's can be changed.
   */
  await scenario("the review's model beside the work's in the chat: Settings' unless chosen here, and the review runs on it", { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await h.call('POST', '/models/refresh');
    await h.call('PUT', '/models/review-default', { model: 'Think deeper' });
    await page.goto(url('/'));
    const review = page.getByRole('checkbox', { name: en['chat.review']! });
    await review.waitFor();
    t.check('"Review" unticked: no model for it', [await review.isChecked(), await page.locator('#cs-review-model').count()], [false, 0]);
    await review.check();
    const pick = page.locator('#cs-review-model');
    await pick.waitFor();
    t.check(
      "ticked: the review's model under the work's, Settings' one chosen",
      [await page.locator('.cs-models .cs-pick-label').allTextContents(), ((await pick.locator('option').first().textContent()) ?? '').trim(), await pick.inputValue()],
      [[en['chat.workModel'], en['chat.reviewModel']], en['chat.reviewModelDefault']!.replace('{model}', 'Think deeper'), ''],
    );
    await pick.selectOption('GPT 5.6 Think deeper');
    h.chat.script(
      reply.steps(write('hello.txt', 'hello')),
      reply.done('I created hello.txt holding the word hello and read it back to check that it is there.'),
      reply.steps('Get-Content -Path hello.txt'),
      reply.pass('I read hello.txt and it holds exactly the word hello, as the message asked for.'),
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Create hello.txt holding the word hello.');
    /*
     * The start answering late, as it does on a busy machine: the conversation's first read comes back before it, and
     * the read "Send" makes when it is done must not blank the chat to the welcome (2026-10-21: it read the conversation
     * of the render before the message made one; a review model chosen then went to the next new conversation).
     */
    await page.route('**/sessions/*/start', async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    const started = page.waitForResponse((r) => r.request().method() === 'POST' && /\/sessions\/[^/]+\/start$/.test(new URL(r.url()).pathname), { timeout: 20_000 });
    await input.press('Enter');
    await started;
    await page.waitForTimeout(400);
    t.check('the first message answered late: its conversation stays on the screen', [await page.locator('.cs-welcome').count(), await page.locator('.cs-user').count() > 0], [0, true]);
    await page.unroute('**/sessions/*/start');
    const thread = await waitFor('the conversation', async () => (await h.call<Array<{ id: string }>>('GET', '/chat/threads'))[0]?.id, 20_000);
    type Rev = { review?: { enabled: boolean; model: string }; reviewModelSource?: string; running?: boolean };
    const first = await h.call<Rev>('GET', `/sessions/${thread}`);
    t.check("the first message took the review's model with it, as the operator's", [first.review?.enabled, first.review?.model, first.reviewModelSource], [true, 'GPT 5.6 Think deeper', 'operator']);
    type Ended = Rev & { tasks: Array<{ status: string; review?: { verdict: string } }> };
    const ended = async (): Promise<Ended> => await h.call<Ended>('GET', `/sessions/${thread}`);
    await waitFor('the work and its review to end', async () => { const e = await ended(); return e.tasks[0]?.status === 'done' && e.running === false; }, 45_000).catch(() => undefined);
    const task = (await ended()).tasks[0];
    t.check('reviewed and passed', [task?.status, task?.review?.verdict], ['done', 'pass']);
    t.truthy("and the review was put on the model chosen here, not Settings' one", h.chat.modelRequests.includes('GPT 5.6 Think deeper'), { asked: h.chat.modelRequests });
    /*
     * A read of the conversation begun before the choice and answered after it (2026-12-23, on a busy machine): it holds
     * the old model, and must not put it back in the box. Held here on purpose; then what the box says is watched.
     */
    await waitFor('the box to be free again after the work', async () => await pick.isEnabled(), 15_000);
    let held = 0;
    let letGo = (): void => undefined;
    const chosenNow = new Promise<void>((r) => { letGo = r; });
    const oldRead = async (route: Route): Promise<void> => {
      if (route.request().method() !== 'GET' || held > 0) return route.continue();
      held += 1;
      const response = await route.fetch();
      await chosenNow;
      await route.fulfill({ response });
    };
    await page.route(`**/sessions/${thread}`, oldRead);
    await waitFor('a read of the conversation under way', async () => held > 0, 15_000);
    await page.waitForTimeout(300);
    const written = page.waitForResponse((r) => r.request().method() !== 'GET' && r.url().endsWith(`/sessions/${thread}`), { timeout: 20_000 });
    await pick.selectOption('');
    await written;
    // After the read the choice itself makes, so nothing newer covers it for the seconds until the next poll.
    await page.waitForTimeout(600);
    letGo();
    const said = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      said.add(await pick.inputValue());
      await page.waitForTimeout(50);
    }
    await page.unroute(`**/sessions/${thread}`, oldRead);
    t.check('a read begun before the choice, answered after it: the old model never back in the box', [...said], ['']);
    await waitFor("the conversation to follow Settings' again", async () => (await h.call<Rev>('GET', `/sessions/${thread}`)).review?.model === '', 10_000).catch(() => undefined);
    const after = await h.call<Rev>('GET', `/sessions/${thread}`);
    t.check("Settings' one chosen again on the open conversation: its own is cleared", [after.review?.model, after.reviewModelSource ?? null, await pick.inputValue()], ['', null, '']);
  });

  /*
   * Two chats (operator, 2026-10-20): ticked for a new conversation, the message goes to a lead, whose understanding of
   * it, notes, subtasks (each a fold with the worker's commands) and question are shown in the conversation; the
   * question is answered on its card; the result is the message's ending. The worker is not a conversation of the
   * list, and the panel follows its commands.
   */
  await scenario('two chats: the lead understands, the worker\'s subtask is folded under it, its question answered on a card', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await page.goto(url('/'));
    const two = page.getByRole('checkbox', { name: en['chat.lead']! });
    await two.waitFor();
    t.check('"Two chats" is off at first, and "Review" is there', [await two.isChecked(), await page.getByRole('checkbox', { name: en['chat.review']! }).count()], [false, 1]);
    await two.check();
    t.check('ticked: the worker\'s model beside the lead\'s, and no "Review" (the lead judges the worker)', [await page.locator('#cs-worker-model').count(), await page.getByRole('checkbox', { name: en['chat.review']! }).count()], [1, 0]);
    // The two pickers one under the other, lined up, whatever the length of "Lead" and "Worker" in the language.
    const lead = await page.locator('#cs-model').boundingBox();
    const worker = await page.locator('#cs-worker-model').boundingBox();
    t.truthy('the lead\'s model and the worker\'s, one under the other and lined up', !!lead && !!worker && Math.abs(lead.x - worker.x) < 1 && worker.y > lead.y, JSON.stringify({ lead, worker }));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let releaseWorker!: () => void;
    const workerHeld = new Promise<void>((r) => (releaseWorker = r));
    h.chat.script(
      reply.lead.delegate(
        { title: 'Survey the project' },
        {
          understanding: 'Create done.txt holding done; report it in one sentence.',
          notes: 'First I look at what is there.',
          todo: [{ title: 'Survey the project', status: 'running', phase: 'Survey' }, { title: 'Write done.txt', status: 'planned', phase: 'Work' }, { title: 'Read it back', status: 'planned', phase: 'Verification' }],
        },
      ),
      async () => {
        await workerHeld;
        return reply.steps('Get-ChildItem -Name');
      },
      reply.done('The project folder holds README.md at its root, and nothing else that the assignment names.'),
      reply.lead.ask('Should done.txt go at the root, or in a folder of its own?', ['at the root', 'in a folder'], {
        notes: 'The assignment does not say where.',
        todo: [{ title: 'Survey the project', status: 'done', phase: 'Survey' }, { title: 'Write done.txt', status: 'planned', phase: 'Work' }, { title: 'Read it back', status: 'planned', phase: 'Verification' }, { title: 'Say it in one sentence', status: 'planned', phase: 'Report' }],
      }),
      async (m) => {
        t.truthy('the answer chosen on the card reached the lead', m.text.includes('at the root'), m.text.slice(0, 200));
        await held;
        return reply.lead.done('Nothing needed writing: the survey showed the folder, and the operator chose the root; done.txt is to go there.');
      },
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Create done.txt holding done, and say in one sentence what was done.');
    await input.press('Enter');
    await page.locator('.cs-lead-say').filter({ hasText: 'Create done.txt holding done; report it in one sentence.' }).waitFor({ timeout: 30_000 });
    t.truthy('the lead\'s understanding of the task, said as such', ((await page.locator('.cs-lead-say').first().textContent()) ?? '').includes(en['lead.understood']!), await page.locator('.cs-lead-say').first().textContent());
    const gap = await page.locator('.cs-lead-say').first().evaluate((el) => parseFloat(getComputedStyle(el).paddingInlineStart));
    t.truthy('what the lead says keeps off the line beside it', gap >= 6, `padding-inline-start ${gap}px`);
    // While the worker works: the subtask by its title — "Subtask 1 of 3 planned" is its place in the plan, not a number.
    const workingOn = en['lead.workingOn']!.replace('{title}', 'Survey the project');
    await page.locator('.cs-working').filter({ hasText: workingOn }).waitFor({ timeout: 30_000 }).catch(() => undefined);
    t.check(
      'while the worker works: what it is on, by its title, and the place of it in the plan',
      [((await page.locator('.cs-working').textContent()) ?? '').includes(workingOn), (await page.locator('.cs-lead-progress strong').first().textContent())?.trim()],
      [true, en['lead.subtaskOf']!.replace('{n}', '1').replace('{total}', '3')],
    );
    releaseWorker();
    const sub = page.locator('details.cs-subtask').first();
    await sub.waitFor({ timeout: 30_000 });
    t.truthy('the subtask, folded under the lead\'s message, marked as only reading', ((await sub.locator('summary').textContent()) ?? '').includes(en['lead.subtask']!.replace('{n}', '1').replace('{title}', 'Survey the project')) && ((await sub.locator('summary').textContent()) ?? '').includes(en['lead.readOnly']!), await sub.locator('summary').textContent());
    const card = page.locator('.cs-question');
    await card.waitFor({ timeout: 30_000 });
    // Who asks, on the card (2026-10-22); and who is at work, on the line under the message: the lead, waiting for the answer.
    t.check('the question says it is the lead who asks', await card.locator('.actor-chip').textContent(), 'Asked by: Lead');
    await waitFor('the lead at work on the line', async () => (await page.locator('.cs-lead-turn .cs-working .actor-chip').textContent().catch(() => '')) === en['actor.lead'] || null, 10_000).catch(() => undefined);
    t.check('and the working line names the lead', await page.locator('.cs-lead-turn .cs-working .actor-chip').textContent(), en['actor.lead']);
    await sub.locator('summary').click();
    t.truthy('in it, the worker\'s command', ((await sub.textContent()) ?? '').includes('Get-ChildItem -Name'), await sub.textContent());
    // Both chats' messages and their sum (operator, 2026-10-21), along the bottom and under the message.
    await waitFor('the status bar to count both chats', async () => /messages: lead \d+, worker \d+, \d+ in all/.test((await page.locator('.wb-statusbar').textContent()) ?? ''), 10_000).catch(() => undefined);
    const line = (await page.locator('.wb-statusbar').textContent()) ?? '';
    const [, ld, wk, all] = /messages: lead (\d+), worker (\d+), (\d+) in all/.exec(line) ?? [];
    t.truthy('the status bar counts the lead\'s messages, the worker\'s, and the two together', !!ld && Number(ld) > 0 && Number(wk) > 0 && Number(all) === Number(ld) + Number(wk), line);
    t.truthy('and so does the message', /Messages: lead \d+ · worker \d+ · \d+ in all/.test((await page.locator('.cs-lead-count').textContent()) ?? ''), await page.locator('.cs-lead-count').textContent());
    /*
     * Where the work is against the lead's plan (operator's feedback, 2026-10-21: "1 of 20 subtasks" read as twenty
     * planned): the lead's own list — its phase, the subtasks done of the planned, the ones left — and the limit apart.
     */
    await waitFor('the list to change', async () => (await page.locator('.cs-ledger-change').count()) === 2, 10_000).catch(() => undefined);
    t.check(
      'where the list was made, and where it changed, said in the conversation',
      await page.locator('.cs-ledger-change').allTextContents(),
      [en['lead.ledgerFirst']!.replace('{n}', '3'), en['lead.ledgerChanged']!.replace('{v}', '2').replace('{what}', en['lead.ledgerAdded']!.replace('{n}', '1'))],
    );
    const progress = page.locator('.cs-lead-progress');
    t.check(
      'the phase, the subtasks done of the planned, the ones left, and the limit apart',
      [(await progress.locator('.cs-lead-phase').textContent())?.trim(), (await progress.locator('strong').first().textContent())?.trim(), (await progress.locator('p.muted').textContent())?.trim()],
      [en['lead.phase']!.replace('{n}', '2').replace('{total}', '4').replace('{title}', 'Work'), en['lead.doneOf']!.replace('{done}', '1').replace('{total}', '4'), en['lead.left']!.replace('{left}', '3').replace('{max}', '20')],
    );
    t.truthy('and no count of the limit as if it were the plan', !/\b\d+ of 20 subtasks\b/.test((await page.locator('.cs-lead-turn').textContent()) ?? ''), await page.locator('.cs-lead-turn').textContent());
    await progress.locator('details.cs-ledger > summary').click();
    t.check(
      'the list under its fold, by phase, each with what it is at',
      await progress.locator('.cs-todo').evaluateAll((els) => els.map((el) => [el.querySelector('.cs-todo-mark')?.textContent, el.querySelector('.cs-todo-title')?.textContent])),
      [['✓', 'Survey the project'], ['○', 'Write done.txt'], ['○', 'Read it back'], ['○', 'Say it in one sentence']],
    );
    // "Copy" on the lead's list, its question and its answer (operator, 2026-10-26).
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url('') });
    const clipboard = async (): Promise<string> => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
    await progress.getByRole('button', { name: en['lead.copyList']!, exact: true }).click();
    t.truthy('the list copied, by phase, each with its mark', /## Survey\n✓ Survey the project/.test(await clipboard()) && (await clipboard()).includes('○ Write done.txt'), await clipboard());
    await card.getByRole('button', { name: en['chat.copyQuestion']!, exact: true }).click();
    // With how it is answered (operator, 2026-11-02: "the different answers too, and that one can be written in the field").
    t.check('the question waiting copied, with why it is asked, the answers it offers and how it is answered', await clipboard(),
      `Should done.txt go at the root, or in a folder of its own?\n\nthe assignment names a folder that is there twice\n\n${en['chat.copyOne']}\n1. at the root (${en['chat.optionRecommended']})\n2. in a folder\n\n${en['chat.copyWrite']!.replace('{answer}', en['lead.answer']!).replace('{send}', en['lead.send']!)}`);
    t.truthy('the lead\'s question, with its choices',((await card.textContent()) ?? '').includes('Should done.txt go at the root') && (await card.getByRole('button', { name: 'at the root', exact: true }).count()) === 1, await card.textContent());
    /*
     * Answered, the card goes at once (2026-10-20: it stayed, answered, until the next read of the list) — here every
     * read of the list is the API's answer at the time it was asked, arriving late, so neither the next read nor one
     * already on its way when the answer went may decide it.
     */
    const lists = /\/api\/approvals(\?|$)/;
    let onTheWay = 0;
    await page.route(lists, async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const res = await r.fetch();
      onTheWay += 1;
      await sleep(2_500);
      onTheWay -= 1;
      await r.fulfill({ response: res }).catch(() => undefined);
    });
    // A read with the question in it is on its way, and lands a while before any read made after the answer.
    await waitFor('a read of the list to be on its way', async () => onTheWay > 0, 10_000);
    await sleep(1_000);
    await card.getByRole('button', { name: 'at the root', exact: true }).click();
    t.truthy('answered, the card goes at once', await card.waitFor({ state: 'detached', timeout: 1_000 }).then(() => true, () => false), await page.locator('.cs-lead-turn').textContent());
    let back = 0;
    for (const until = Date.now() + 3_000; Date.now() < until; await sleep(100)) back = Math.max(back, await card.count());
    t.check('and the read that was on its way when the answer went does not bring it back', back, 0);
    await page.unroute(lists);
    release();
    await page.locator('.cs-end').getByText('Nothing needed writing').waitFor({ timeout: 30_000 });
    t.truthy('asked and answered, on the record of the message', ((await page.locator('.cs-lead-qa').textContent()) ?? '').includes('at the root'), await page.locator('.cs-lead-qa').textContent());
    const qa = page.locator('.cs-lead-qa');
    await qa.getByRole('button', { name: en['chat.copyQuestion']!, exact: true }).click();
    const copiedQuestion = await clipboard();
    await qa.getByRole('button', { name: en['chat.copyAnswer']!, exact: true }).click();
    t.check('on the record, the question (with why and the answers it offered) and the answer each copied', [copiedQuestion, await clipboard()],
      [`Should done.txt go at the root, or in a folder of its own?\n\nthe assignment names a folder that is there twice\n\n${en['chat.copyOffered']}\n1. at the root (${en['chat.optionRecommended']})\n2. in a folder`, 'at the root']);
    t.check('the worker is not a conversation of the list', await page.locator('#cs-thread option').count(), 2);
    t.check('the started conversation shows how it began: "Two chats" ticked and fixed', [await two.isChecked(), await two.isDisabled()], [true, true]);
    await page.getByRole('tab', { name: en['wb.terminal']!, exact: true }).click();
    await waitFor('the panel to show the worker\'s command', async () => ((await page.locator('.wb-terminal').textContent()) ?? '').includes('Get-ChildItem'), 10_000).catch(() => undefined);
    t.truthy('the panel follows the worker\'s commands', ((await page.locator('.wb-terminal').textContent()) ?? '').includes('Get-ChildItem'), await page.locator('.wb-terminal').textContent());
  });

  /*
   * Kerrigan directs (operator, 2026-11-12): ticked for a new conversation, plan mode, two chats and the review are hers
   * to choose and leave the box, with her model and her chats' model in their place. Her understanding, where she looked,
   * the message she sent with its settings and "Open the chat"; a card of the chat she is answering is marked so and not
   * lit as waiting for the operator; one she leaves to them says why and what she would choose, and is lit; answered
   * there, her chat goes on, and her report is the message's ending. The chat she sent to is in the list under her, and
   * says who directs it.
   */
  await scenario('Kerrigan directs: her message to a chat, a card she is on and one she leaves to the operator, her report', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    // Settings' model for Kerrigan (2026-11-13): hers, beside the worker's her chats take.
    await h.call('PUT', '/models/kerrigan-default', { model: 'GPT 5.6 Think deeper' });
    await page.goto(url('/'));
    const directs = page.getByRole('checkbox', { name: en['chat.kerrigan']! });
    await directs.waitFor();
    t.check('"Kerrigan directs" is off at first', await directs.isChecked(), false);
    await page.getByRole('checkbox', { name: en['chat.lead']! }).check();
    await directs.check();
    t.check(
      'ticked: "Two chats" off and gone with "Plan mode" and "Review" (hers to choose); her model and her chats\' model instead',
      [await page.getByRole('checkbox', { name: en['chat.lead']! }).count(), await page.getByRole('checkbox', { name: en['chat.planMode']! }).count(), await page.getByRole('checkbox', { name: en['chat.review']! }).count(), await page.locator('#cs-model').count(), await page.locator('#cs-chats-model').count()],
      [0, 0, 0, 1, 1],
    );
    const shownIn = async (id: string): Promise<string> => ((await page.locator(`${id} option:checked`).textContent()) ?? '').trim();
    t.check("none chosen under the box: hers as Settings' model for Kerrigan, her chats' as the worker's", [await shownIn('#cs-model'), await shownIn('#cs-chats-model')], [
      en['chat.modelDefault']!.replace('{model}', 'GPT 5.6 Think deeper'),
      en['chat.modelDefault']!.replace('{model}', 'Think deeper'),
    ]);
    let thinking!: () => void;
    const held = new Promise<void>((r) => (thinking = r));
    h.chat.script(
      reply.kerrigan.send('Create done.txt at the root holding exactly the word done, and read it back with Get-Content.', {
        understanding: 'Goal: done.txt holding done. Result: one sentence of what was done.',
        sources: ['The task itself; the team\'s chat says nothing about done.txt'],
        title: 'Write done.txt',
      }),
      reply.ask('Overwrite done.txt if it is there already?', ['Overwrite it', 'Keep the old one'], 'it may be there'),
      async () => {
        await held;
        return reply.kerrigan.ask({ why: 'Overwriting a file you may have written cannot be undone.', suggestion: 'Overwrite it' });
      },
      reply.steps(write('done.txt', 'done'), 'Get-Content done.txt'),
      reply.done('I wrote done.txt with Set-Content and read it back: it holds done.'),
      reply.kerrigan.done('Done: done.txt is at the root and holds done; the chat read it back with Get-Content.'),
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Create done.txt holding done, and say in one sentence what was done.');
    await input.press('Enter');
    const understood = page.locator('.cs-lead-say').filter({ hasText: 'Goal: done.txt holding done.' });
    await understood.waitFor({ timeout: 30_000 });
    t.truthy('her understanding of the task, said as hers', ((await understood.textContent()) ?? '').includes(en['kz.understood']!), await understood.textContent());
    t.truthy('where she looked', ((await page.locator('.cs-kz-sources').first().textContent()) ?? '').includes('the team\'s chat says nothing'), await page.locator('.cs-kz-sources').first().textContent());
    const sent = page.locator('.cs-kz-send').first();
    await sent.waitFor({ timeout: 30_000 });
    t.truthy('her message to the chat, numbered, as a new chat, with "Open the chat"', ((await sent.locator('.cs-who').textContent()) ?? '').startsWith('Message 1 to the chat') && ((await sent.textContent()) ?? '').includes(en['kz.newChat']!) && (await sent.getByRole('button', { name: en['kz.openChat']!, exact: true }).count()) === 1, await sent.textContent());

    // The card, while she is on it: marked so, and not lit as waiting for the operator.
    const card = page.locator('.cs-kz-card');
    await card.waitFor({ timeout: 30_000 });
    await waitFor('the card to say she is on it', async () => ((await card.getAttribute('class')) ?? '').includes('s-thinking') || null, 15_000).catch(() => undefined);
    t.truthy('a card she is answering says so', ((await card.textContent()) ?? '').includes(en['kz.thinking']!), await card.textContent());
    await sleep(600);
    t.check('and is not lit as waiting for the operator', await page.locator('.awaiting-label').count(), 0);
    thinking();

    // Left to the operator: why and what she would choose; lit now.
    await waitFor('the card left to the operator', async () => ((await card.getAttribute('class')) ?? '').includes('s-yours') || null, 30_000);
    t.truthy('left to the operator, with why and what she would choose', ((await card.textContent()) ?? '').includes('Overwriting a file you may have written cannot be undone.') && ((await card.textContent()) ?? '').includes(en['kz.suggests']!.replace('{answer}', 'Overwrite it')), await card.textContent());
    await page.locator('.awaiting-label').waitFor({ timeout: 10_000 }).catch(() => undefined);
    t.check('and lit as waiting for the operator', await page.locator('.awaiting-label').count(), 1);
    await sleep(500);
    const [noteBox, bodyBox] = await Promise.all([page.locator('.cs-kz-on-card').boundingBox(), page.locator('.cs-body').boundingBox()]);
    t.truthy('brought into view with her word above it, not only the card', !!noteBox && !!bodyBox && noteBox.y >= bodyBox.y - 1 && noteBox.y + noteBox.height <= bodyBox.y + bodyBox.height + 1, JSON.stringify({ noteBox, bodyBox }));
    // Found by this check (2026-11-12): the chat jumped to the chat that asked, away from her conversation, which shows the card too.
    t.truthy('the chat stays on her conversation, where the card is', ((await page.locator('#cs-thread').evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? '')) ?? '').startsWith('✦ '), await page.locator('#cs-thread').evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? ''));
    await card.getByRole('button', { name: 'Keep the old one', exact: true }).click();

    await page.locator('.cs-kz-turn .cs-end.s-done').waitFor({ timeout: 30_000 });
    t.truthy('her report is the message\'s ending', ((await page.locator('.cs-kz-turn .cs-end').textContent()) ?? '').includes('Done: done.txt is at the root and holds done'), await page.locator('.cs-kz-turn .cs-end').textContent());
    const answered = page.locator('.cs-kz-answer').first();
    t.truthy('on her record: the card, and that the operator answered it after she left it', ((await answered.textContent()) ?? '').includes('Overwrite done.txt if it is there already?') && ((await answered.textContent()) ?? '').includes(en['kz.youAnswered']!.replace('{answer}', 'Keep the old one')) && ((await answered.textContent()) ?? '').includes('Overwriting a file you may have written cannot be undone.'), await answered.textContent());
    t.truthy('how many messages went to chats and to her', /Messages to chats: 1 of 6/.test((await page.locator('.cs-kz-count').textContent()) ?? ''), await page.locator('.cs-kz-count').textContent());
    t.check('the started conversation shows how it began: "Kerrigan directs" ticked and fixed', [await directs.isChecked(), await directs.isDisabled()], [true, true]);

    // The chat she sent to: in the list, under her conversation; opened, it says who directs it.
    const options = await page.locator('#cs-thread option').allTextContents();
    t.truthy('her conversation and, under it, the chat she sent to', options.length === 3 && options[1]!.startsWith('✦ ') && options[2]!.includes('↳ Kerrigan 1: Write done.txt'), options);
    await sent.getByRole('button', { name: en['kz.openChat']!, exact: true }).click();
    await page.locator('.cs-directed').waitFor({ timeout: 10_000 });
    t.truthy('the chat says Kerrigan directs it, with the way back to her', ((await page.locator('.cs-directed').textContent()) ?? '').includes(en['kz.directedBy']!), await page.locator('.cs-directed').textContent());
    t.truthy('and holds her message, done', ((await page.locator('.cs-body').textContent()) ?? '').includes('Create done.txt at the root holding exactly the word done') && (await page.locator('.cs-end.s-done').count()) === 1, '');
    await page.getByRole('button', { name: en['kz.openHers']!, exact: true }).click();
    await page.locator('.cs-kz-turn').waitFor({ timeout: 10_000 });
    t.check('back in her conversation', await page.locator('.cs-kz-send').count(), 1);
  });

  /*
   * How her messages run, fixed by the person (operator, 2026-11-23: "let the user choose plan mode, two chats, the
   * review, or none of them — or automatic, as Kerrigan judges"; "the skill too"): with "Kerrigan directs" ticked, the
   * three are each "Automatic", "On" or "Off", and "Skill" offers "Automatic" and "No skill" first. "Two chats" on leaves
   * no review to choose. What was fixed goes with the message; her card tells it from hers, off ones too; changed while
   * she works, it is the conversation's.
   */
  await scenario('Kerrigan directs: the person fixes plan mode, two chats, the review and the skill; her card tells theirs from hers', { execution: { mode: 'unattended', isolation: 'none-accepted' } }, async (h, page, url) => {
    await h.call('PUT', '/models/default', { model: 'Think deeper' });
    await h.call('PUT', '/skills', { skills: [{ name: 'new-test', description: 'Adding an automated test', text: 'Tests live in tests/e2e.', projectDir: '' }] });
    await page.goto(url('/'));
    const directs = page.getByRole('checkbox', { name: en['chat.kerrigan']! });
    await directs.waitFor();
    t.check('without Kerrigan: no choice of three', await page.locator('.cs-kz-how').count(), 0);
    await directs.check();
    const how = (key: string) => page.locator(`#cs-kz-${key}`);
    const shown = async (key: string): Promise<string> => ((await how(key).locator('option:checked').textContent()) ?? '').trim();
    t.check('ticked: plan mode, two chats and the review, each automatic at first', [await shown('planMode'), await shown('twoChats'), await shown('review')], [en['kz.auto'], en['kz.auto'], en['kz.auto']]);
    t.check('each offers Automatic, On, Off', await how('planMode').locator('option').allTextContents(), [en['kz.auto'], en['kz.on'], en['kz.off']]);
    t.check('"Skill" offers Automatic and No skill first', (await page.locator('#cs-skill option').allTextContents()).slice(0, 3), [en['kz.auto'], en['chat.skillNone'], '/new-test']);
    await how('twoChats').selectOption('on');
    t.check('"Two chats" on: no review to choose, shown off', [await how('review').isDisabled(), await shown('review')], [true, en['kz.off']]);
    await how('twoChats').selectOption('off');
    await how('planMode').selectOption('off');
    await how('review').selectOption('off');
    t.check('"Two chats" off again: the review is to choose', await how('review').isDisabled(), false);
    await page.locator('#cs-skill').selectOption('-');

    let got: Record<string, unknown> = {};
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/api\/chat$/.test(new URL(r.url()).pathname)) got = JSON.parse(r.postData() ?? '{}') as Record<string, unknown>;
    });
    h.chat.script(
      reply.kerrigan.send('Create done.txt at the root holding exactly the word done, and read it back with Get-Content.', { understanding: 'Goal: done.txt holding done.', title: 'Write done.txt', planMode: true, review: true, skill: 'new-test' }),
      reply.steps(write('done.txt', 'done'), 'Get-Content done.txt'),
      reply.done('I wrote done.txt with Set-Content and read it back: it holds done.'),
      reply.kerrigan.done('Done: done.txt is at the root and holds done; the chat read it back with Get-Content.'),
    );
    const input = page.getByRole('textbox', { name: en['chat.input']! });
    await input.fill('Create done.txt holding done.');
    await input.press('Enter');
    await page.locator('.cs-kz-turn .cs-end.s-done').waitFor({ timeout: 30_000 });
    t.check('sent with what was fixed, and no skill', [got.kerrigan, Object.fromEntries(Object.entries((got.kerriganHow ?? {}) as Record<string, string>).sort()), got.noSkill, got.skill], [true, { planMode: 'off', review: 'off', twoChats: 'off' }, true, undefined]);
    const sent = page.locator('.cs-kz-send').first();
    const chip = async (key: string): Promise<string> => ((await sent.locator(`[data-fixed="${key}"]`).textContent()) ?? '').trim();
    t.check('her card: each fixed one marked as yours, the off ones shown too', [await chip('planMode'), await chip('review'), await chip('skill')], [
      `${en['kz.without']!.replace('{what}', en['kz.planMode']!)} · ${en['kz.byYou']}`,
      `${en['kz.without']!.replace('{what}', en['kz.review']!)} · ${en['kz.byYou']}`,
      `${en['chat.skillNone']} · ${en['kz.byYou']}`,
    ]);
    t.check('after the message, "Skill" is back on Automatic', await page.locator('#cs-skill option:checked').textContent(), en['kz.auto']);

    // The started conversation: its own choice, changeable — kept on it.
    const threadId = ((await page.locator('#cs-thread').inputValue()) ?? '').trim();
    await how('planMode').selectOption('');
    await waitFor('the change kept on the conversation', async () => {
      const s = await h.call<{ kerrigan?: { how?: Record<string, string> } }>('GET', `/sessions/${threadId}`);
      return JSON.stringify(s.kerrigan?.how) === JSON.stringify({ twoChats: 'off', review: 'off' }) || null;
    }, 10_000);
    t.check('plan mode back to hers on the conversation', await shown('planMode'), en['kz.auto']);
    await h.call('PUT', '/skills', { skills: [] });
  });

  /*
   * A subtask cut off, tried again (operator, 2026-10-25): with Settings' "Ask me", a card under the subtask with the
   * reason, the kind and "Attempt 1 of 3", and its three buttons; still there after the page is reloaded; "Try again"
   * runs it under the same number — "Retry 2 of 3" while it runs, "Done at attempt 2" after, the attempt before folded
   * under it with how it ended. Never shown as a subtask of its own.
   */
  const retrySettings = { execution: { mode: 'unattended', isolation: 'none-accepted' }, limits: { retryBlockedInFreshChat: 0, subtaskRetryWaitSec: 0 }, report: { uploadRetries: 0 } };
  const retryWorkerDone = 'I wrote result.txt in the project folder and read it back: it holds exactly the word hello, as the subtask asked.';
  const retryLeadDone = 'The work is finished: the worker wrote result.txt and read it back, and it holds exactly the word hello, as the assignment asked.';
  const cutOff = (): string => {
    throw new Error('net::ERR_CONNECTION_RESET: the answer stopped coming');
  };
  const openThread = async (page: Page, url: (p: string) => string, id: string): Promise<void> => {
    await page.goto(url('/'));
    await page.evaluate((x) => localStorage.setItem('cop.chat.thread', x), id);
    await page.reload();
  };
  await scenario('two chats: a subtask cut off asks on a card that outlives a reload, is tried again, its attempts shown', retrySettings, async (h, page, url) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    h.chat.script(
      reply.lead.delegate({ title: 'Write result.txt', readOnly: false, goal: 'Create result.txt holding exactly the word hello.' }, { understanding: 'A file result.txt holding hello; said what was done.' }),
      cutOff,
      async () => {
        await held;
        return reply.steps(write('result.txt', 'hello'));
      },
      reply.done(retryWorkerDone),
      reply.lead.done(retryLeadDone),
    );
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create result.txt holding hello, and say what was done.', model: 'Think deeper', lead: true });
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await openThread(page, url, sent.threadId);
    const card = page.locator('.cs-retry');
    await card.waitFor({ timeout: 30_000 });
    const sub = page.locator('details.cs-subtask');
    t.check(
      'the card: which subtask, "Attempt 1 of 3", the kind of failure, the reason, and its three choices',
      [
        (await card.locator('.cs-ask-head strong').textContent())?.trim(),
        await card.locator('.badge').allTextContents(),
        ((await card.textContent()) ?? '').includes('ERR_CONNECTION_RESET'),
        await card.locator('.row').getByRole('button').allTextContents(),
      ],
      [en['retry.title']!.replace('{n}', '1'), [en['retry.attempt']!.replace('{k}', '1').replace('{m}', '3'), en['retry.catTransient']], true, [en['retry.same'], en['retry.fresh'], en['retry.accept']]],
    );
    const retryCopied = await copiedFrom(page, card);
    t.truthy('"Copy all" under its choices: which subtask, why, and the choices', retryCopied.startsWith(`${en['retry.title']!.replace('{n}', '1')}\n`) && retryCopied.includes('ERR_CONNECTION_RESET') && retryCopied.includes(`1. ${en['retry.same']}`) && retryCopied.includes(`3. ${en['retry.accept']}`), retryCopied);
    // The worker's session is read on its own, every second and a half: its attempt ended a moment before the card.
    t.truthy('beside the subtask\'s title too: "Attempt 1 of 3"', await appears(sub.locator(':scope > summary .cs-attempt').filter({ hasText: en['retry.attempt']!.replace('{k}', '1').replace('{m}', '3') }), 10_000), await sub.locator(':scope > summary').textContent());
    // The page reloaded under it (14): the card is asked for again and is there, the run still waiting on it.
    await page.reload();
    t.truthy('after a reload, the card is still there', await appears(page.locator('.cs-retry'), 15_000), await page.locator('.cs-lead-turn').textContent().catch(() => ''));
    await page.locator('.cs-retry').getByRole('button', { name: en['retry.same']!, exact: true }).click();
    t.truthy('chosen, the card goes', await page.locator('.cs-retry').waitFor({ state: 'detached', timeout: 5_000 }).then(() => true, () => false), '');
    const retrying = en['retry.retrying']!.replace('{k}', '2').replace('{m}', '3');
    t.truthy('while it is tried again: "Retry 2 of 3"', await appears(sub.locator(':scope > summary .cs-attempt').filter({ hasText: retrying }), 15_000), await sub.locator(':scope > summary').textContent());
    t.check('and the attempt before folded under it', ((await sub.locator('.cs-attempts > summary').textContent()) ?? '').trim(), en['retry.earlier']!.replace('{n}', '1'));
    release();
    await page.locator('.cs-end').filter({ hasText: 'The work is finished' }).waitFor({ timeout: 30_000 });
    await waitFor('"Done at attempt 2"', async () => ((await sub.locator(':scope > summary').textContent()) ?? '').includes(en['retry.doneAt']!.replace('{k}', '2')) || null, 10_000).catch(() => undefined);
    t.check('one subtask, not two: done at attempt 2', [await sub.count(), ((await sub.locator(':scope > summary').textContent()) ?? '').includes(en['retry.doneAt']!.replace('{k}', '2'))], [1, true]);
    if (!(await sub.evaluate((d) => (d as HTMLDetailsElement).open))) await sub.locator(':scope > summary').first().click();
    await sub.locator('.cs-attempts > summary').click();
    const before = sub.locator('.cs-attempt-line').first();
    t.truthy(
      'the attempt before: its number, how it ended, what it ran, and that the folder did not change',
      ((await before.textContent()) ?? '').includes(en['retry.attempt']!.replace('{k}', '1').replace('{m}', '3')) &&
        ((await before.textContent()) ?? '').includes(en['retry.catTransient']!) &&
        ((await before.textContent()) ?? '').includes(en['retry.commands']!.replace('{started}', '0').replace('{completed}', '0')) &&
        ((await before.textContent()) ?? '').includes(en['retry.repoSame']!),
      await before.textContent(),
    );
  });

  /*
   * After a Stop (2026-10-25): the subtask is not tried again by itself; under it, "Try again" and "Try with a new worker"
   * carry the message on with it first, under its own number, and the lead goes on.
   */
  await scenario('two chats: after Stop, a subtask that did not finish is tried again from under it', retrySettings, async (h, page, url) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    h.chat.script(
      reply.lead.delegate({ title: 'Write result.txt', readOnly: false, goal: 'Create result.txt holding exactly the word hello.' }, { understanding: 'A file result.txt holding hello; said what was done.' }),
      async () => {
        await held;
        return reply.steps(write('result.txt', 'hello'));
      },
    );
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Create result.txt holding hello, and say what was done.', model: 'Think deeper', lead: true });
    await h.call('POST', `/sessions/${sent.threadId}/start`, { mode: 'unattended' });
    await waitFor('the worker to be answering', async () => h.chat.pending === 0 || null, 20_000);
    await h.call('POST', `/sessions/${sent.threadId}/stop`, {});
    release();
    await h.idle();
    await openThread(page, url, sent.threadId);
    const group = page.getByRole('group', { name: en['retry.afterStop']! });
    t.truthy('under the stopped subtask: try it again, or with a new worker', await appears(group, 15_000) && (await group.locator('button:not(.copy-btn)').allTextContents()).join('|') === [en['retry.same'], en['retry.fresh']].join('|'), await page.locator('.cs-lead-turn').textContent());
    const afterStop = await copiedFrom(page, group);
    t.truthy('"Copy all": the subtask, what can be done, the two answers', afterStop.includes(en['retry.afterStopWhy']!) && afterStop.includes(`1. ${en['retry.same']}`) && afterStop.includes(`2. ${en['retry.fresh']}`), afterStop);
    t.check('nothing was tried again by itself', (await h.call<{ tasks: Array<{ status: string }> }>('GET', `/sessions/${sent.threadId}`)).tasks.map((x) => x.status), ['aborted']);
    h.chat.script(reply.steps(write('result.txt', 'hello')), reply.done(retryWorkerDone), reply.lead.done(retryLeadDone));
    /*
     * Pressed (2026-10-26): both off and the one pressed marked while it goes, once however often it is pressed; and not
     * on again between the answer and the next read of the conversation, held here a while.
     */
    let tries = 0;
    let releaseRetry!: () => void;
    const retryHeld = new Promise<void>((r) => (releaseRetry = r));
    const retries = /\/api\/chat\/[^/]+\/tasks\/[^/]+\/retry-subtask$/;
    await page.route(retries, async (r) => {
      tries += 1;
      await retryHeld;
      await r.fallback();
    });
    const same = group.getByRole('button', { name: en['retry.same']!, exact: true });
    const fresh = group.getByRole('button', { name: en['retry.fresh']!, exact: true });
    await same.dblclick();
    await group.locator('[data-chosen="sending"]').waitFor({ timeout: 5_000 });
    t.check('pressed: both off, the one pressed marked', [await same.isDisabled(), await fresh.isDisabled(), await same.getAttribute('data-chosen'), await fresh.getAttribute('data-chosen')], [true, true, 'sending', null]);
    const reads = new RegExp(`/api/sessions/${sent.threadId}$`);
    await page.route(reads, async (r) => {
      if (r.request().method() === 'GET') await sleep(2_000);
      await r.fallback();
    });
    releaseRetry();
    let onAgain = false;
    for (const until = Date.now() + 1_800; Date.now() < until; await sleep(100)) {
      const states = await group.locator('button:not(.copy-btn)').evaluateAll((bs) => bs.map((b) => (b as HTMLButtonElement).disabled)).catch(() => [] as boolean[]);
      if (states.some((off) => !off)) onAgain = true;
    }
    t.check('and not on again before the conversation is read; sent once', [onAgain, tries], [false, 1]);
    await page.unroute(reads);
    await page.unroute(retries);
    await page.locator('.cs-end').filter({ hasText: 'The work is finished' }).waitFor({ timeout: 30_000 });
    const sub = page.locator('details.cs-subtask');
    await waitFor('"Done at attempt 2"', async () => ((await sub.locator(':scope > summary').textContent()) ?? '').includes(en['retry.doneAt']!.replace('{k}', '2')) || null, 10_000).catch(() => undefined);
    t.check('done at attempt 2, one subtask, and no "try again" under it any more', [await sub.count(), ((await sub.locator(':scope > summary').textContent()) ?? '').includes(en['retry.doneAt']!.replace('{k}', '2')), await page.getByRole('group', { name: en['retry.afterStop']! }).count()], [1, true, 0]);
    if (!(await sub.evaluate((d) => (d as HTMLDetailsElement).open))) await sub.locator(':scope > summary').first().click();
    await sub.locator('.cs-attempts > summary').click();
    t.truthy('the attempt the Stop ended, kept: "Stopped"', ((await sub.locator('.cs-attempt-line').first().textContent()) ?? '').includes(en['retry.catStopped']!), await sub.locator('.cs-attempt-line').first().textContent());
  });

  /*
   * "Language" (operator, 2026-10-20): the button reads "Language" in every language, opens the nine with their flags,
   * each in its own name, the one in use ticked; Arabic turns the page right to left and back. On the chat's screen,
   * System is beside Settings in the bar on top.
   */
  await scenario('the "Language" menu: nine languages with flags, "Language" in every one, Arabic right to left', {}, async (_h, page, url) => {
    await page.goto(url('/'));
    const top = page.locator('.wb-menu');
    await top.getByRole('link', { name: en['nav.system']!, exact: true }).waitFor();
    t.check('on the chat\'s screen: the queue, Settings and System on top', await top.getByRole('link').evaluateAll((as) => as.map((a) => a.getAttribute('href'))), ['/queue', '/settings', '/system']);
    const button = top.getByRole('button', { name: 'Language', exact: true });
    await button.click();
    const items = page.getByRole('menuitemradio');
    t.check('nine languages, each with its flag', [await items.count(), await page.locator('.lang-list .flag').count()], [9, 9]);
    t.check('the one in use is ticked', await page.getByRole('menuitemradio', { checked: true }).allTextContents().then((x) => x.map((v) => v.replace(/✓/g, '').trim())), ['English']);
    t.check('flags drawn, not emoji', await page.locator('.lang-list .flag').first().evaluate((el) => el.tagName.toLowerCase()), 'svg');
    const ja = (dict as unknown as Record<string, Record<string, string>>).ja!;
    await page.getByRole('menuitemradio', { name: /日本語/ }).click();
    await waitFor('the page in Japanese', async () => (await page.evaluate(() => document.documentElement.lang)) === 'ja', 10_000).catch(() => undefined);
    t.check('chosen Japanese: the page in Japanese, and "Language" still in English', [await page.evaluate(() => document.documentElement.lang), ((await top.getByRole('link', { name: ja['nav.defaults']!, exact: true }).textContent()) ?? '').trim(), await button.textContent().then((x) => (x ?? '').replace('▾', '').trim())], ['ja', ja['nav.defaults'], 'Language']);
    await button.click();
    await page.getByRole('menuitemradio', { name: /العربية/ }).click();
    await waitFor('the page right to left', async () => (await page.evaluate(() => document.documentElement.dir)) === 'rtl', 10_000).catch(() => undefined);
    t.check('chosen Arabic: right to left', await page.evaluate(() => [document.documentElement.dir, document.documentElement.lang]), ['rtl', 'ar']);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    t.truthy('and nothing scrolls sideways', over <= 1, over);
    await page.reload();
    await waitFor('the language to come back', async () => (await page.evaluate(() => document.documentElement.lang)) === 'ar', 10_000).catch(() => undefined);
    t.check('remembered: still Arabic and right to left after a reload', await page.evaluate(() => [document.documentElement.dir, document.documentElement.lang]), ['rtl', 'ar']);
    await top.getByRole('button', { name: 'Language', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /English/ }).click();
    await waitFor('the page left to right', async () => (await page.evaluate(() => document.documentElement.dir)) === 'ltr', 10_000).catch(() => undefined);
    t.check('back to English: left to right', await page.evaluate(() => [document.documentElement.dir, document.documentElement.lang]), ['ltr', 'en']);
  });

  /*
   * The changes view, by keyboard only once it is open: n walks the changes and marks the one it is on,
   * ] moves to the next file, a folded stretch opens on a click, Escape closes and puts the focus back
   * on the button that opened it.
   */
  await scenario('the changes of a message, by keyboard: n, ], a folded stretch, Escape; its buttons in pairs', {}, async (h, page, url) => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(h.repo, 'a-lines.txt'), `${lines.join('\r\n')}\r\n`);
    h.git('add', '-A');
    h.git('commit', '-q', '-m', 'sixty lines');
    const sent = await h.call<{ threadId: string }>('POST', '/chat', { text: 'Change line 10 and line 50 of a-lines.txt, and create b-new.txt.', model: 'Think deeper' });
    h.chat.script(
      reply.steps(
        "$l = Get-Content a-lines.txt; $l[9] = 'line 10 changed'; $l[49] = 'line 50 changed'; Set-Content -Path a-lines.txt -Value $l -Encoding utf8",
        write('b-new.txt', 'brand new'),
      ),
      reply.done(),
    );
    const ran = (await h.run(sent.threadId)).tasks[0] as Card;
    t.check('done, both files on its record', [ran.status, (ran.vcs?.files ?? []).map((f) => f.path).sort()], ['done', ['a-lines.txt', 'b-new.txt']]);

    await page.goto(url('/'));
    await page.evaluate((id) => localStorage.setItem('cop.chat.thread', id), sent.threadId);
    await page.reload();
    const row = page.locator('.cs-turn').first();
    await row.getByRole('button', { name: /See the changes \(2 file\(s\)\)/ }).click();
    const view = page.getByRole('dialog');
    await view.locator('tr.diff-row').first().waitFor();
    const counter = async (): Promise<string> => ((await view.locator('thead .diff-where').textContent()) ?? '').trim();
    t.check('two changes, none chosen yet, said right above "Before" and "After"', await counter(), 'change – of 2');
    const where = await view.locator('thead tr').evaluateAll((trs) => trs.map((tr) => tr.textContent?.trim() ?? ''));
    t.check('the counter is the heading\'s first row, over "Before" and "After"', [where[0], where[1]], ['change – of 2', `${en['diff.before']}${en['diff.after']}`]);
    // In pairs that keep together (2026-10-20): each pair on one line while the view has the room.
    const top = async (name: string): Promise<number> => Math.round((await view.getByRole('button', { name, exact: true }).boundingBox())!.y);
    const topOf = async (text: string): Promise<number> => Math.round((await view.locator('label.option-inline', { hasText: text }).boundingBox())!.y);
    t.check('"Previous change" and "Next change" on one line', (await top(en['diff.prevChange']!)) === (await top(en['diff.nextChange']!)), true);
    t.check('"Show the whole file" and "Wrap long lines" on one line', (await topOf(en['diff.whole']!)) === (await topOf(en['diff.wrap']!)), true);
    await page.keyboard.press('n');
    await page.keyboard.press('n');
    t.check('n twice: change 2 of 2', (await counter()).toLowerCase(), 'change 2 of 2');
    const current = view.locator('tr.diff-row.current');
    t.check('one row is marked as the current change, the second one', [await current.count(), ((await current.textContent()) ?? '').includes('line 50 changed')], [1, true]);
    const inView = await waitFor('the current change to be scrolled into view', async () =>
      page.evaluate(() => {
        const r = document.querySelector('tr.diff-row.current')?.getBoundingClientRect();
        const b = document.querySelector('.diff-scroll')?.getBoundingClientRect();
        return !!r && !!b && r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
      }), 5_000).catch(() => false);
    t.check('and it is visible in the scrolled pane', inView, true);

    const middle = view.locator('td.code.l').filter({ hasText: /^line 30$/ });
    t.check('line 30 is folded away at first', await middle.count(), 0);
    const gaps = await view.locator('tr.diff-gap button').allTextContents();
    const widest = gaps.map((g) => Number(g.match(/(\d+)/)?.[1] ?? 0)).reduce((a, b) => Math.max(a, b), 0);
    await view.locator('tr.diff-gap button', { hasText: new RegExp(`\\b${widest} unchanged`) }).click();
    await middle.first().waitFor({ timeout: 5_000 }).catch(() => undefined);
    t.check('clicking the fold between the changes shows its lines', await middle.count(), 1);

    await page.keyboard.press(']');
    t.truthy('] selects the second file', ((await view.locator('.diff-file.on').textContent()) ?? '').includes('b-new.txt') && (await view.locator('.diff-name').textContent()) === 'b-new.txt', await view.locator('.diff-file.on').textContent());
    await page.keyboard.press('Escape');
    await view.waitFor({ state: 'detached' });
    t.truthy('Escape closes it and the focus is back on "See the changes"', /^See the changes/.test((await page.evaluate(() => document.activeElement?.textContent?.trim())) ?? ''), await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200)));
  });
} finally {
  await browser?.close();
}

t.finish();
