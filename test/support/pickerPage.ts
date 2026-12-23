/**
 * The model menu as the live page has it since 2026-12-23 (read once on the home account, nothing sent): the button is
 * at the top of the page, its menu holds one row, "Auto", which opens a menu of its own, and the models — Auto, Quick
 * response, Think deeper — are in that one. The group's row and its first model carry the same name, the same
 * description and the same test id (`gptSubMenuModelTrigger-AutoGroup`); only `aria-haspopup` tells them apart.
 *
 * `providers` adds rows such as GPT and Claude, which a work account has beside it (their form as read there on
 * 2026-10-24). `rowFollows`: the group's row reads the model chosen in it, as a provider's row does.
 */
export type PickerGroup = { id: string; name: string; sub?: string; models: Array<[name: string, sub?: string]> };

export const AUTO_GROUP: PickerGroup = {
  id: 'AutoGroup',
  name: 'Auto',
  sub: 'Decides how long to think',
  models: [['Auto', 'Decides how long to think'], ['Quick response', 'Answers right away'], ['Think deeper', 'Think longer for better answers']],
};

export function pickerPage(o: { providers?: PickerGroup[]; rowFollows?: boolean; chosen?: string; opensOn?: 'both' | 'hover' } = {}): string {
  const groups = [AUTO_GROUP, ...(o.providers ?? [])];
  return `<!doctype html><html><body>
<button type="button" role="button" tabindex="0" aria-haspopup="menu" aria-expanded="false" id="menu_R_68q_"></button>
<div data-test-id="chat-input-wrapper"><span role="textbox" contenteditable="true" aria-label="Message Copilot" style="display:inline-block;min-width:200px;min-height:20px"></span></div>
<script>(() => {
  const groups = ${JSON.stringify(groups)}, follows = ${JSON.stringify(o.rowFollows ?? false)}, opensOn = ${JSON.stringify(o.opensOn ?? 'both')};
  let chosen = ${JSON.stringify(o.chosen ?? 'Auto')};
  window.pressed = [];
  const b = document.getElementById('menu_R_68q_');
  const show = () => { b.innerHTML = '<div><div>' + chosen + '</div><span hidden>' + chosen + ', Model Selector</span></div>'; b.setAttribute('aria-label', chosen + ', Model Selector'); };
  const text = (name, sub) => '<span></span><span><span><div>' + name + '</div></span>' + (sub ? '<span><div>' + sub + '</div></span>' : '') + '</span>';
  let top = null, sub = null;
  const closeSub = () => { if (sub) sub.remove(); sub = null; if (top) for (const r of top.children) r.setAttribute('aria-expanded', 'false'); };
  const close = () => { closeSub(); if (top) top.remove(); top = null; b.setAttribute('aria-expanded', 'false'); };
  const openSub = (g, row) => {
    if (sub && sub.getAttribute('aria-labelledby') === row.id) return;
    closeSub();
    row.setAttribute('aria-expanded', 'true');
    sub = document.createElement('div');
    sub.setAttribute('role', 'menu'); sub.setAttribute('aria-labelledby', row.id);
    for (const [name, desc] of g.models) {
      const m = document.createElement('div');
      m.setAttribute('role', 'menuitemradio'); m.tabIndex = 0; m.dataset.testid = 'gptSubMenuModelTrigger-' + g.id;
      m.setAttribute('aria-checked', String(name === chosen)); m.innerHTML = text(name, desc);
      m.onclick = () => { window.pressed.push(g.name + ' > ' + name); chosen = name; show(); close(); };
      sub.append(m);
    }
    document.body.append(sub);
  };
  b.onclick = () => {
    if (top) return close();
    b.setAttribute('aria-expanded', 'true');
    top = document.createElement('div');
    top.setAttribute('role', 'menu'); top.setAttribute('aria-labelledby', b.id);
    groups.forEach((g, i) => {
      const row = document.createElement('div');
      row.setAttribute('role', 'menuitem'); row.tabIndex = 0; row.setAttribute('aria-haspopup', 'menu'); row.setAttribute('aria-expanded', 'false');
      row.id = 'menu_r_g' + i + '_'; row.dataset.testid = 'gptSubMenuModelTrigger-' + g.id;
      const mine = g.models.find(([n]) => n === chosen);
      row.innerHTML = follows && mine ? text(mine[0], mine[1]) : text(g.name, g.sub);
      if (opensOn === 'both') row.onclick = () => openSub(g, row);
      row.onmouseenter = () => openSub(g, row);
      top.append(row);
    });
    document.body.append(top);
  };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (sub) closeSub(); else close(); } });
  show();
})();</script></body></html>`;
}
