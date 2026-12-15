/**
 * The default locators against the page as it was on 2026-12-15 (one look at the live Copilot, every locator in the state
 * it shows in): each finds its element, and only it.
 *
 * The pieces below are the live page's own HTML, with the classes, styles and drawings taken out and the account's
 * address replaced. When Copilot changes, take the new page's pieces here and make the defaults find them beside the old.
 *
 * What it caught that day: the model button had lost its id (`gptModeSwitcher`) and carries the model in its label
 * ("Auto, Model Selector"), so the default in Settings found nothing and only a fallback in the code did; and the sent
 * message's locator found its hidden heading ("You said:") too, two elements for one message.
 *
 *   npm run check:live-page
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { CopilotTransport } from '../src/transport/copilotTransport.js';
import {
  CHAT_ID,
  CHAT_LOCATOR_KEYS,
  DefaultChatLocators,
  DefaultPickerLocators,
  fillFileLocator,
  MODEL_NAME,
  playwrightSelector,
  type ChatLocatorKey,
} from '../src/transport/locators.js';
import { en } from '../web/lib/lang/en.js';
import { bg } from '../web/lib/lang/bg.js';
import { SYSTEM_GUIDE } from '../src/plan/systemGuide.js';
import { Tally } from './support/harness.js';

const t = new Tally();
const FILE = 'locator-probe.txt';
const ID = 'cdb73461-9cf4-47e5-8cf8-82e2f0d270f1';

const header = (model: string): string =>
  `<header><button type="button" role="button" tabindex="0" aria-haspopup="menu" id="menu_R_68qi_" aria-label="${model}, Model Selector" aria-labelledby="_R_dm8q_"><div><div id="shown">${model}</div><span hidden="" id="_R_dm8q_">${model}, Model Selector</span></div></button>` +
  '<button type="button" aria-label="Commercial data protection badge." role="button">b</button><button type="button" aria-label="Temporary chat" aria-pressed="false">t</button></header>';

const NOTICE =
  '<div data-testid="common-composer-banner"><div role="alert" aria-labelledby="fui-_r_id_"><div><span id="fui-_r_id_">Uploading from device will send a copy to OneDrive (work/school).</span> <a href="https://example.invalid/files">Manage uploads</a></div><div></div><div><button type="button" aria-label="Dismiss upload message">x</button></div></div></div>';
const chip = (uploading: boolean): string =>
  `<div aria-label="Attached files, 1 item" class="fx-AttachmentList" role="group"><div data-composer-chip="composer-file-1"><div><div class="fx-Attachment" id="composer-attachment-composer-file-1"><span class="fx-Attachment__primaryAction"><span class="fx-Attachment__media">${uploading ? '<span><div role="progressbar" aria-label="Uploading" data-state="indeterminate"><div></div></div></span>' : ''}</span><span class="fx-Attachment__content"><span aria-hidden="true">locator-probe</span><span>locator-probe</span></span><span class="fx-Attachment__secondaryContent">Text file</span></span><button aria-label="Remove ${FILE}" class="fx-Attachment__dismissButton">x</button></div></div></div></div>`;
const SEND = '<button type="button" aria-label="Send">s</button>';
const STOP = '<button type="button" aria-label="Stop generating">s</button>';
const box = (o: { over?: string; chips?: string; slot?: string } = {}): string =>
  '<input id="upload-file-button" multiple="" tabindex="-1" type="file" style="display:none">' +
  `<div data-test-id="chat-input-wrapper" id="m365-chat-input-shared-container">${o.over ?? ''}<div data-chat-input-root="">${o.chips ?? ''}<span aria-hidden="true">Message Copilot</span>` +
  '<span role="textbox" contenteditable="true" tabindex="0" aria-label="Message Copilot" aria-multiline="true" data-lexical-editor="true" style="display:inline-block;min-width:200px;min-height:20px"><p dir="ltr"><br></p></span>' +
  '<button type="button" aria-label="Add attachments" aria-haspopup="menu">+</button><input hidden="" multiple="" aria-label="Upload files (PDF, Word, Excel, images)" type="file">' +
  `<button type="button" aria-label="Start dictation">d</button><div data-composer-send-slot="">${o.slot ?? SEND}</div></div><div role="status"></div><div role="alert"></div></div>`;

const said =
  '<div role="article" tabindex="0" aria-labelledby="user-message-_r_oe_-title user-message-_r_oe_" aria-setsize="2" aria-posinset="1"><h5 id="user-message-_r_oe_-title" style="user-select:none">You said: </h5>' +
  '<div id="user-message-_r_oe_"><div dir="auto" data-testid="chatOutput"><div>Write the numbers from 1 to 80.</div></div></div></div>';
const answered = (done: boolean): string =>
  `<div data-testid="m365-chat-llm-web-ui-chat-message"><div data-testid="chatQuestion">${said}</div><div data-testid="copilot-message-div"><div data-testid="markdown-reply">1 2 3</div>${done ? '<div data-testid="CopyButtonContainerTestId"><div><button type="button" aria-label="Copy Response" data-testid="CopyButtonTestId">c</button></div></div>' : ''}</div></div>`;
const sidebar = `<nav><div><a href="/chat/conversation/${ID}?es=SSR">op/locator check</a><button type="button" role="button" aria-haspopup="menu" aria-expanded="false" id="menu_r_p4_" data-chat-history-more-button-conversation-id="${ID}">…</button></div></nav>`;
const moreMenu =
  '<div popover="auto" role="menu" aria-label="Conversation Menu" style="display:block"><div role="menu" aria-labelledby="menu_r_p4_">' +
  ['Share', 'Pin', 'Rename', 'Delete'].map((n) => `<div role="menuitem" tabindex="0" aria-label="${n}" class="fx-MenuItem"><span class="fx-MenuItem__icon"></span><span class="fx-MenuItem__content">${n}</span></div>`).join('') +
  '</div></div>';
const renameDialog =
  '<div role="dialog" aria-modal="true"><div><h2>Rename chat</h2><div><span><input required="" maxlength="50" id="new-session-name" aria-label="Chat name" type="text" value="op/locator check"></span></div><div><button type="button" aria-busy="false">Save</button><button type="button">Cancel</button></div></div></div>';

const menu = (style: string): string =>
  `<div id="models" style="${style}"><div role="menu" aria-labelledby="menu_R_68qi_" tabindex="-1">` +
  ([['Magic', 'Auto', 'Decides how long to think'], ['Chat', 'Quick response', 'Answers right away'], ['Reasoning', 'Think deeper', 'Think longer for better answers']] as const)
    .map(([id, name, sub]) => `<div role="menuitemradio" tabindex="0" data-testid="gptSubMenuModelTrigger-${id}" data-name="${name}" aria-checked="${name === 'Auto'}"><span></span><span><span><div>${name}</div></span><span><div>${sub}</div></span></span></div>`)
    .join('') +
  '</div></div>';

const page_ = (...parts: string[]): string => `<!doctype html><html><body>${parts.join('\n')}</body></html>`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const counts = async (html: string): Promise<Partial<Record<ChatLocatorKey, number>>> => {
    await page.setContent(html);
    const out: Partial<Record<ChatLocatorKey, number>> = {};
    for (const key of CHAT_LOCATOR_KEYS) {
      const selector = playwrightSelector(fillFileLocator(DefaultChatLocators[key].split(CHAT_ID).join(ID), FILE));
      const n = await page.locator(selector).count();
      if (n > 0) out[key] = n;
    }
    return out;
  };

  console.log('--- what Settings and Kerrigan say the defaults are ---');
{
  const said: Array<[string, string]> = [['loc.buttonWhy', DefaultPickerLocators.button], ['chatloc.userMessageWhy', DefaultChatLocators.userMessage]];
  for (const [lang, words] of [['en', en], ['bg', bg]] as const)
    t.check(`${lang}: the ⓘ names the default in force`, said.filter(([k, d]) => !(words as Record<string, string>)[k]?.includes(d)).map(([k]) => k), []);
  const guide = JSON.stringify(SYSTEM_GUIDE);
  t.check('Kerrigan names them too', said.filter(([, d]) => !guide.includes(JSON.stringify(d).slice(1, -1))).map(([k]) => k), []);
}

console.log('\n--- every default, in the state of the page it shows in ---');
  t.check('a new chat: the box, its Send, its file input', await counts(page_(header('Auto'), box())), { composer: 1, send: 1, uploadInput: 1 });
  const early = await counts(page_(header('Auto'), box({ chips: chip(true) })));
  t.check('a file still uploading: attached, not uploaded', [(early.attachment ?? 0) > 0, early.attachmentUploaded ?? 0], [true, 0]);
  const up = await counts(page_(header('Auto'), box({ over: NOTICE, chips: chip(false) })));
  t.check('uploaded', [(up.attachment ?? 0) > 0, up.attachmentUploaded], [true, 1]);
  t.check('Copilot writing: Stop, no Copy yet', await counts(page_(header('Auto'), answered(false), box({ slot: STOP }))), { composer: 1, userMessage: 1, turn: 1, answer: 1, stop: 1, uploadInput: 1 });
  t.check('answered, in the sidebar: one message sent, not its heading too', await counts(page_(sidebar, header('Auto'), answered(true), box())), { composer: 1, send: 1, userMessage: 1, turn: 1, answer: 1, copy: 1, conversationLink: 1, chatMore: 1, uploadInput: 1 });
  t.check('and it is the message', await page.locator(playwrightSelector(DefaultChatLocators.userMessage)).first().innerText(), 'Write the numbers from 1 to 80.');
  t.check('the menu of a conversation: Rename, one', (await counts(page_(sidebar, box(), moreMenu))).renameItem, 1);
  const dialog = await counts(page_(sidebar, box(), renameDialog));
  t.check('the rename dialog: its field and its Save', [dialog.renameInput, dialog.renameSave], [1, 1]);

  console.log('\n--- the model menu ---');
  await page.setContent(page_(header('Auto'), box(), menu('display:block')));
  const n = async (s: string): Promise<number> => await page.locator(playwrightSelector(s)).count();
  t.check('the button, with no id, by its label', await n(DefaultPickerLocators.button), 1);
  t.check('its rows', await n(DefaultPickerLocators.rows), 3);
  t.check('each model by the template', [await n(DefaultPickerLocators.model.split(MODEL_NAME).join('Auto')), await n(DefaultPickerLocators.model.split(MODEL_NAME).join('Quick response')), await n(DefaultPickerLocators.model.split(MODEL_NAME).join('Think deeper'))], [1, 1, 1]);
  await page.setContent('<button id="gptModeSwitcher" aria-label="Model Selector">Auto</button>');
  t.check('the button as it was before, once', await n(DefaultPickerLocators.button), 1);

  console.log('\n--- the bot reads the models there, and chooses one ---');
  const dir = mkdtempSync(join(tmpdir(), 'cop-live-page-'));
  try {
    const transport = new CopilotTransport({ profileDir: '', transportDir: dir, chatUrl: 'about:blank', channel: 'chromium', headless: true, replyTimeoutMs: 1000, signInTimeoutMs: 1000, modelSettleMs: 50, modelBeforePressMs: 20, modelPollMs: 100, modelAppearMs: 1500, modelAttempts: 2 });
    (transport as unknown as { page: Page }).page = page;
    const live = page_(
      header('Auto'),
      box(),
      menu('display:none'),
      `<script>
        const m = document.getElementById('models'), b = document.getElementById('menu_R_68qi_');
        b.onclick = () => { m.style.display = m.style.display === 'none' ? 'block' : 'none'; };
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') m.style.display = 'none'; });
        for (const r of m.querySelectorAll('[data-name]')) r.onclick = () => {
          for (const o of m.querySelectorAll('[data-name]')) o.setAttribute('aria-checked', String(o === r));
          document.getElementById('shown').textContent = r.dataset.name; b.setAttribute('aria-label', r.dataset.name + ', Model Selector'); m.style.display = 'none';
        };
      </script>`,
    );
    await page.setContent(live);
    const read = await transport.listModels();
    t.check('the list', [read.current, read.options.map((o) => [o.name, o.selected])], ['Auto', [['Auto', true], ['Quick response', false], ['Think deeper', false]]]);
    const chosen = await transport.selectModel('Think deeper');
    t.check('one chosen', [chosen.ok, chosen.current], [true, 'Think deeper']);

    // Cowork's own button may carry the label too, and stand first: the one known by its id is the chat's.
    await page.setContent('<button aria-label="Cowork, Model Selector">Cowork model</button><button id="gptModeSwitcher" aria-label="Model Selector">Auto</button>');
    t.check('two that show: the one with the id', await transport.currentModel(), 'Auto');
    // The button empty of text: its label says the model, without the comma.
    await page.setContent('<button aria-label="Auto, Model Selector" style="width:40px;height:20px"></button>');
    t.check('the model from the label alone', await transport.currentModel(), 'Auto');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}

t.finish();
