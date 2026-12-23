/**
 * The model menu of 2026-12-23: the plain models moved into a menu of their own, opened by a row that is called as the
 * first of them ("Auto"). Read and chosen from, on a page made as the live one is (`support/pickerPage.ts`): the list,
 * every model of it, a place saved before the page changed, and with a work account's providers beside it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { CopilotTransport, type ModelLocator } from '../src/transport/copilotTransport.js';
import { Tally } from './support/harness.js';
import { pickerPage, type PickerGroup } from './support/pickerPage.js';

const t = new Tally();
const PROVIDERS: PickerGroup[] = [
  { id: 'OpenAI', name: 'GPT', sub: 'OpenAI', models: [['GPT-6.2 Think deeper'], ['GPT-6.2 Quick response']] },
  { id: 'Anthropic', name: 'Claude', sub: 'Anthropic', models: [['Sonnet 5.5'], ['Opus 5.5']] },
];
const root = mkdtempSync(join(tmpdir(), 'cop-picker-'));
let made = 0;
const browser = await chromium.launch({ headless: true });

type Event = { type: string; detail?: Record<string, unknown> };
const on = async <T>(html: string, act: (tr: CopilotTransport, page: Page, events: Event[]) => Promise<T>): Promise<T> => {
  const page = await browser.newPage();
  const events: Event[] = [];
  const tr = new CopilotTransport({
    profileDir: '', transportDir: join(root, String((made += 1))), chatUrl: 'about:blank', channel: 'chromium', headless: true, replyTimeoutMs: 1000, signInTimeoutMs: 1000,
    modelSettleMs: 50, modelBeforePressMs: 20, modelPollMs: 100, modelAppearMs: 1500, modelAttempts: 2,
    onEvent: (type: string, detail?: Record<string, unknown>) => events.push({ type, detail }),
  } as ConstructorParameters<typeof CopilotTransport>[0]);
  (tr as unknown as { page: Page }).page = page;
  await page.setContent(html);
  try {
    return await act(tr, page, events);
  } finally {
    await page.close();
  }
};
const pressed = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { pressed: string[] }).pressed);
/** The plain models are the page's own, not a provider's: named in the list as they were before they moved. */
const PLAIN = [['', 'Auto'], ['', 'Quick response'], ['', 'Think deeper']];

const jobs: Array<() => Promise<void>> = [];
for (const [what, o] of [['as at home', {}], ['its row reading the model chosen in it', { rowFollows: true, chosen: 'Think deeper' }], ['opened by the mouse only', { opensOn: 'hover' as const }]] as const) {
  jobs.push(() => on(pickerPage(o), async (tr) => {
    const read = await tr.listModels();
    t.check(`${what}: the list, no provider made of the row "Auto"`, read.options.map((x) => [x.group ?? '', x.name]), PLAIN);
    t.check(`${what}: the one in force`, read.options.filter((x) => x.selected).map((x) => x.name), [o && 'chosen' in o ? o.chosen : 'Auto']);
  }));
}
for (const rowFollows of [false, true]) {
  for (const [start, name] of [['Auto', 'Quick response'], ['Auto', 'Think deeper'], ['Think deeper', 'Auto']] as const) {
    jobs.push(() => on(pickerPage({ rowFollows, chosen: start }), async (tr, page) => {
      const got = await tr.selectModel(name);
      t.check(`from "${start}" to "${name}"${rowFollows ? ', the row reading what is chosen' : ''}`, [got.ok, got.current, await pressed(page)], [true, name, [`Auto > ${name}`]]);
    }));
  }
}
// A list saved before the change: the model in the main menu, with no group. "Auto" there is now a row that opens a menu.
for (const [start, name, index] of [['Auto', 'Think deeper', 2], ['Think deeper', 'Auto', 0]] as const) {
  jobs.push(() => on(pickerPage({ chosen: start }), async (tr, page, events) => {
    const got = await tr.selectModel(name, { locator: { role: 'menuitemradio', index } as ModelLocator });
    t.check(`"${name}" by a place saved before the change`, [got.ok, got.current, await pressed(page)], [true, name, [`Auto > ${name}`]]);
    const steps = events.filter((e) => e.type === 'model-step').map((e) => e.detail ?? {});
    t.check('  not waited for where it is no more, and the row that opens a menu not pressed for it', [steps.filter((d) => Number(d.looks ?? 0) > 2).length, steps.filter((d) => d.step === 'model pressed').length], [0, 1]);
    t.check('  and no locator said to be broken for it', events.filter((e) => /locator-(missing|failed)/.test(e.type)).length, 0);
  }));
}
// The page without test ids: told by the description the row shares with its model.
jobs.push(() => on(pickerPage().replaceAll('.dataset.testid =', '.dataset.none ='), async (tr) => {
  t.check('with no test ids: the list the same', (await tr.listModels()).options.map((x) => [x.group ?? '', x.name]), PLAIN);
}));
// A list read by the version before: its models under a provider called "Auto".
jobs.push(() => on(pickerPage(), async (tr, page) => {
  const got = await tr.selectModel('Think deeper', { locator: { role: 'menuitemradio', index: 2, group: { name: 'Auto', index: 0, testId: 'gptSubMenuModelTrigger-AutoGroup' } } as ModelLocator });
  t.check('by a place saved under a provider called "Auto"', [got.ok, got.current, await pressed(page)], [true, 'Think deeper', ['Auto > Think deeper']]);
}));
for (const rowFollows of [false, true]) {
  jobs.push(() => on(pickerPage({ providers: PROVIDERS, rowFollows, chosen: 'GPT-6.2 Think deeper' }), async (tr) => {
    const read = await tr.listModels();
    t.check(`a work account${rowFollows ? ', the rows reading what is chosen' : ''}: every model, the providers' under them`, read.options.map((x) => [x.group ? 'provider' : '', x.name]), [
      ...PLAIN, ['provider', 'GPT-6.2 Think deeper'], ['provider', 'GPT-6.2 Quick response'], ['provider', 'Sonnet 5.5'], ['provider', 'Opus 5.5'],
    ]);
  }));
  for (const [name, by] of [['Think deeper', 'Auto > Think deeper'], ['Quick response', 'Auto > Quick response'], ['Opus 5.5', 'Claude > Opus 5.5'], ['GPT-6.2 Quick response', 'GPT > GPT-6.2 Quick response']] as const) {
    jobs.push(() => on(pickerPage({ providers: PROVIDERS, rowFollows, chosen: 'GPT-6.2 Think deeper' }), async (tr, page) => {
      const got = await tr.selectModel(name);
      t.check(`a work account${rowFollows ? ', the rows reading what is chosen' : ''}: "${name}"`, [got.ok, got.current, await pressed(page)], [true, name, [by]]);
    }));
  }
}

try {
  // Eight pages at a time: each on its own, and none waits for another.
  const queue = [...jobs];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await job();
  }));
} finally {
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
t.finish();
