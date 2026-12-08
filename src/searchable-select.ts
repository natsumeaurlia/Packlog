import { avatarHtml, esc, ICONS } from './api.ts';
import { isImeComposing } from './ime.ts';

let instance = 0;
/** Closes the panel that is open, if any: at most one is open at a time. */
let closeOpenPanel: (() => void) | null = null;

/**
 * Turns a native `<select>` into a searchable dropdown: a box that opens a panel with a search field over the
 * choices. The select stays in the page, hidden, and holds the value, so its `change` listeners keep working. The
 * empty option is not listed; a selection is cleared with the × in the box, or Backspace or Delete on it. With `avatarColors`, each choice whose
 * value is in the map shows an avatar of that colour.
 */
export function makeSearchable(select: HTMLSelectElement, avatarColors?: Map<string, string>): void {
  const id = `ss-${++instance}`;
  const choices = [...select.options].filter((o) => o.value !== '').map((o) => ({ value: o.value, label: o.text }));
  const avatar = (c: { value: string; label: string }) =>
    avatarColors?.has(c.value) ? avatarHtml(c.label, avatarColors.get(c.value), 'avatar-sm') : '';

  const wrap = document.createElement('div');
  wrap.className = 'ss';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.id = `${id}-trigger`;
  trigger.className = 'form-control ss-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  wrap.appendChild(trigger);
  select.hidden = true;
  select.after(wrap);
  const label = select.id ? document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(select.id)}"]`) : null;
  if (label) label.htmlFor = trigger.id;

  const current = choices.find((c) => c.value === select.value);
  trigger.innerHTML = current
    ? `<span class="ss-value">${avatar(current)}<span class="ss-value-text">${esc(current.label)}</span></span>
       <span class="ss-clear" role="button" aria-label="選択を解除" title="選択を解除">${ICONS.close}</span>`
    : '<span class="ss-value"></span>';

  const commit = (value: string) => {
    close();
    if (value === select.value) return;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  let panel: HTMLElement | null = null;
  // Capture phase: a click that another control stops still closes the panel.
  const closeOnOutsideClick = (e: MouseEvent) => {
    if (!wrap.contains(e.target as Node)) close();
  };
  function close() {
    panel?.remove();
    panel = null;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', closeOnOutsideClick, true);
    if (closeOpenPanel === close) closeOpenPanel = null;
  }

  function open() {
    closeOpenPanel?.();
    document.querySelectorAll('.dropdown-menu').forEach((el) => el.remove());
    panel = document.createElement('div');
    panel.className = 'dropdown-menu ss-panel';
    panel.innerHTML = `
      <div class="ss-search">${ICONS.search}<input type="text" role="combobox" aria-expanded="true" aria-controls="${id}-list" aria-autocomplete="list" autocomplete="off" aria-label="絞り込み" /></div>
      <ul class="ss-options" role="listbox" id="${id}-list">
        ${choices
          .map(
            (c, i) =>
              `<li role="option" id="${id}-opt-${i}" data-value="${esc(c.value)}" aria-selected="${c.value === select.value}">${avatar(c)}<span>${esc(c.label)}</span></li>`
          )
          .join('')}
        <li class="ss-empty" hidden>該当するものはありません</li>
      </ul>`;
    wrap.appendChild(panel);
    trigger.setAttribute('aria-expanded', 'true');
    closeOpenPanel = close;
    document.addEventListener('click', closeOnOutsideClick, true);

    const input = panel.querySelector<HTMLInputElement>('input')!;
    const items = [...panel.querySelectorAll<HTMLLIElement>('li[role="option"]')];
    const empty = panel.querySelector<HTMLElement>('.ss-empty')!;
    const visible = () => items.filter((li) => !li.hidden);
    let active: HTMLLIElement | undefined;
    const activate = (li: HTMLLIElement | undefined) => {
      active?.classList.remove('active');
      active = li;
      if (!li) return input.removeAttribute('aria-activedescendant');
      li.classList.add('active');
      input.setAttribute('aria-activedescendant', li.id);
      li.scrollIntoView({ block: 'nearest' });
    };
    activate(items.find((li) => li.dataset.value === select.value) ?? items[0]);

    input.oninput = () => {
      const query = input.value.trim().toLowerCase();
      for (const li of items) li.hidden = !!query && !(li.textContent || '').toLowerCase().includes(query);
      empty.hidden = visible().length > 0;
      activate(visible()[0]);
    };
    input.onkeydown = (e) => {
      if (isImeComposing(e)) return;
      const list = visible();
      const at = active ? list.indexOf(active) : -1;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.length) activate(list[(at + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (active && !active.hidden) commit(active.dataset.value!);
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') e.preventDefault();
        close();
        if (e.key === 'Escape') trigger.focus();
      }
    };
    panel.querySelector<HTMLElement>('.ss-options')!.onclick = (e) => {
      const li = (e.target as HTMLElement).closest<HTMLLIElement>('li[role="option"]');
      if (li) commit(li.dataset.value!);
    };
    panel.onmousemove = (e) => {
      const li = (e.target as HTMLElement).closest<HTMLLIElement>('li[role="option"]');
      if (li && li !== active) activate(li);
    };
    input.focus();
  }

  trigger.onclick = (e) => {
    e.stopPropagation();
    if ((e.target as HTMLElement).closest('.ss-clear')) return commit('');
    if (panel?.isConnected) close();
    else open();
  };
  trigger.onkeydown = (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'ArrowDown' && !panel?.isConnected) {
      e.preventDefault();
      open();
    } else if ((e.key === 'Backspace' || e.key === 'Delete') && select.value !== '') {
      e.preventDefault();
      commit('');
    }
  };
}
