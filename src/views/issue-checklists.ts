import { api, esc, formatDateWithTime, optionsHtml, toast, type ApiData } from '../api.ts';

/** What the チェックリスト section of an issue shows, and where. */
interface Section {
  host: HTMLElement;
  /** Where the add button goes while the issue has no checklist. */
  addHost: HTMLElement;
  base: string;
  members: ApiData[];
  checklists: ApiData[];
  /** The checklist or item open in its edit form, at most one at a time. */
  editing: { kind: 'list' | 'item'; id: number } | null;
  adding: boolean;
  /** The last change sent. Each answers with the whole list, so it waits for the one before and never draws over a newer one. */
  sending: Promise<unknown>;
  /** Changes sent and not answered yet. */
  pending: number;
}

const doneCount = (list: ApiData) => (list.items || []).filter((it: ApiData) => it.checked).length;

function itemHtml({ editing, members }: Section, it: ApiData): string {
  if (editing?.kind === 'item' && editing.id === it.id) {
    // An assignee outside the members, such as a space admin, stays an option, so saving the content keeps them.
    const outside = it.assignee_id && !members.some((m) => m.id === it.assignee_id) ? [{ id: it.assignee_id, name: it.assignee_name }] : [];
    return `<form class="flex items-center gap-2" data-cl-item-edit-form="${it.id}" style="padding:6px 16px;flex-wrap:wrap;">
          <input class="form-control" name="content" value="${esc(it.content)}" maxlength="1000" required style="flex:1;min-width:180px;" aria-label="項目の内容" />
          <select class="form-control" name="assignee_id" style="width:auto;" aria-label="担当者">
            <option value="">担当者なし</option>${optionsHtml([...members, ...outside], it.assignee_id ?? '')}
          </select>
          <input class="form-control" type="date" name="due_date" value="${esc(it.due_date || '')}" style="width:auto;" aria-label="期限日" />
          <input class="form-control issue-time-input" type="time" name="due_time" value="${esc(it.due_time || '')}" aria-label="期限時刻" ${it.due_time ? '' : 'hidden'} />
          <button type="button" class="btn btn-xs" data-cl-time-toggle>${it.due_time ? '時刻を外す' : '時刻を設定'}</button>
          <button type="submit" class="btn btn-xs btn-primary">保存</button>
          <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
        </form>`;
  }
  const side = [
    it.assignee_name ? esc(it.assignee_name) : '',
    it.due_date ? `期限 ${esc(formatDateWithTime(it.due_date, it.due_time))}` : '',
  ]
    .filter(Boolean)
    .join(' / ');
  return `<div class="flex justify-between items-center gap-2" style="padding:6px 16px;">
        <label class="flex items-center gap-2" style="flex:1;min-width:0;cursor:pointer;">
          <input type="checkbox" data-cl-check="${it.id}" ${it.checked ? 'checked' : ''} />
          <span style="${it.checked ? 'text-decoration:line-through;color:#888;' : ''}word-break:break-word;">${esc(it.content)}</span>
        </label>
        <div class="flex items-center gap-2" style="flex-shrink:0;">
          ${side ? `<span class="text-xs text-muted">${side}</span>` : ''}
          <button type="button" class="btn btn-xs" data-cl-item-edit="${it.id}">編集</button>
          <button type="button" class="btn btn-xs" data-cl-item-del="${it.id}">削除</button>
        </div>
      </div>`;
}

function listHtml(section: Section, list: ApiData): string {
  const { editing } = section;
  const items: ApiData[] = list.items || [];
  const head =
    editing?.kind === 'list' && editing.id === list.id
      ? `<form class="flex items-center gap-2" data-cl-rename-form="${list.id}" style="flex:1;">
            <input class="form-control" name="title" value="${esc(list.title)}" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
            <button type="submit" class="btn btn-xs btn-primary">保存</button>
            <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
          </form>`
      : `<div class="flex items-center gap-2" style="min-width:0;">
            <strong style="word-break:break-word;">${esc(list.title)}</strong>
            <span class="board-count-pill">${doneCount(list)}/${items.length}</span>
          </div>
          <div class="flex items-center gap-2" style="flex-shrink:0;">
            <button type="button" class="btn btn-xs" data-cl-rename="${list.id}">名前を変更</button>
            <button type="button" class="btn btn-xs" data-cl-del="${list.id}">削除</button>
          </div>`;
  return `<div style="border-bottom:1px solid #ececec;padding-bottom:6px;">
        <div class="flex justify-between items-center gap-2" style="padding:8px 16px;">${head}</div>
        ${items.map((it) => itemHtml(section, it)).join('')}
        <form class="flex items-center gap-2" data-cl-item-form="${list.id}" style="padding:6px 16px;">
          <input class="form-control" name="content" placeholder="項目を追加" maxlength="1000" required style="flex:1;" aria-label="追加する項目" />
          <button type="submit" class="btn btn-xs">追加</button>
        </form>
      </div>`;
}

const ADD_FORM = `<form class="flex items-center gap-2" id="cl-add-form" style="padding:8px 16px;">
        <input class="form-control" name="title" placeholder="チェックリスト名" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
        <button type="submit" class="btn btn-xs btn-primary">追加</button>
        <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
      </form>`;

/** A selector that finds a form again once the section is drawn anew. */
function formKey(form: HTMLFormElement): string {
  const name = form.getAttributeNames().find((n) => n.startsWith('data-cl-'));
  return name ? `[${name}="${form.getAttribute(name)}"]` : `#${form.id}`;
}

/** Draws the section, carrying over each form still in it as it is, typed text and sending mark included, but `saved`. */
function render(section: Section, saved?: HTMLFormElement) {
  const { host, addHost, checklists, adding } = section;
  // Without checklists the section is only an add button beside 子課題を追加, so an issue that has none looks as before.
  const empty = checklists.length === 0 && !adding;
  const active = document.activeElement as HTMLElement | null;
  const forms = [...host.querySelectorAll('form')].filter((form) => form !== saved);
  addHost.innerHTML = empty
    ? '<button type="button" class="btn-pill" style="height:30px;" data-cl-add>+ チェックリストを追加</button>'
    : '';
  host.innerHTML = empty
    ? ''
    : `<div class="card mb-3">
          <div class="card-header">
            <span>チェックリスト</span>
            ${adding ? '' : '<button type="button" class="btn btn-xs" data-cl-add>+ チェックリストを追加</button>'}
          </div>
          ${checklists.map((list) => listHtml(section, list)).join('')}
          ${adding ? ADD_FORM : ''}
        </div>`;
  for (const form of forms) host.querySelector(formKey(form))?.replaceWith(form);
  const check = active?.dataset.clCheck;
  (check ? host.querySelector<HTMLElement>(`[data-cl-check="${check}"]`) : host.contains(active) ? active : null)?.focus();
}

/** Sends a change after the ones before it. Saving it closes the open form it came from and no other. */
function send(section: Section, path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>, form?: HTMLFormElement) {
  section.pending++;
  const sent = section.sending
    .then(() => api(`${section.base}${path}`, { method, body }))
    .finally(() => section.pending--)
    .then(
      (res) => {
        section.checklists = res.checklists ?? section.checklists;
        if (form?.id === 'cl-add-form' && form.isConnected) section.adding = false;
        else if (form?.isConnected && !form.dataset.clItemForm) section.editing = null;
        render(section, form);
        return true;
      },
      (err: Error) => {
        toast(err.message, 'error');
        return false;
      }
    );
  section.sending = sent;
  return sent;
}

function onClick(section: Section, e: MouseEvent) {
  const button = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!button) return;
  const { clAdd, clCancel, clTimeToggle, clRename, clItemEdit, clDel, clItemDel } = button.dataset;
  if (clAdd !== undefined) {
    section.adding = true;
    render(section);
    section.host.querySelector<HTMLInputElement>('#cl-add-form input')?.focus();
  } else if (clCancel !== undefined || clRename || clItemEdit) {
    if (clCancel !== undefined) section.adding = false;
    section.editing = clRename ? { kind: 'list', id: Number(clRename) } : clItemEdit ? { kind: 'item', id: Number(clItemEdit) } : null;
    render(section);
  } else if (clTimeToggle !== undefined) {
    toggleTime(button);
  } else if (clDel && confirm('このチェックリストを項目ごと削除しますか？')) {
    void send(section, `/checklists/${clDel}`, 'DELETE');
  } else if (clItemDel && confirm('この項目を削除しますか？')) {
    void send(section, `/checklist-items/${clItemDel}`, 'DELETE');
  }
}

function onSubmit(section: Section, e: SubmitEvent) {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  if (form.dataset.sending) return;
  form.dataset.sending = '1';
  const [path, method, body] = formRequest(form);
  void send(section, path, method, body, form).then((ok) => {
    delete form.dataset.sending;
    const list = form.dataset.clItemForm;
    if (ok && list) section.host.querySelector<HTMLInputElement>(`[data-cl-item-form="${list}"] input`)?.focus();
  });
}

function onChange(section: Section, e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.dataset.clCheck) {
    const checked = input.checked;
    void send(section, `/checklist-items/${input.dataset.clCheck}`, 'PATCH', { checked }).then((ok) => ok || (input.checked = !checked));
  } else if (input.name === 'due_date' && !input.value) input.form!.querySelector<HTMLInputElement>('input[name="due_time"]')!.value = '';
}

/** The request a submitted form sends: its path below the issue, its method and its body. */
function formRequest(form: HTMLFormElement): [string, 'POST' | 'PATCH', Record<string, unknown>] {
  const fd = new FormData(form);
  const { clItemForm, clRenameForm, clItemEditForm } = form.dataset;
  if (clItemForm) return [`/checklists/${clItemForm}/items`, 'POST', { content: fd.get('content') }];
  if (clRenameForm) return [`/checklists/${clRenameForm}`, 'PATCH', { title: fd.get('title') }];
  if (!clItemEditForm) return ['/checklists', 'POST', { title: fd.get('title') }];
  const select = form.querySelector('select')!;
  // An assignee left as it was is not sent, so one who can no longer be assigned stays while the rest is saved.
  const assignee = select.selectedOptions[0]?.defaultSelected ? {} : { assignee_id: select.value ? Number(select.value) : null };
  const due = { due_date: fd.get('due_date') || '', due_time: fd.get('due_time') || '' };
  return [`/checklist-items/${clItemEditForm}`, 'PATCH', { content: fd.get('content'), ...assignee, ...due }];
}

/** Shows or hides the time input of an item's edit form, emptying it when hidden. */
function toggleTime(button: HTMLElement) {
  const time = button.closest('form')!.querySelector<HTMLInputElement>('input[name="due_time"]')!;
  time.hidden = !time.hidden;
  if (time.hidden) time.value = '';
  button.textContent = time.hidden ? '時刻を設定' : '時刻を外す';
}

/**
 * The チェックリスト section of the issue detail: a card per issue with each checklist, its 完了数/全数 and its items.
 * The hosts keep one handler for each kind of event, which tells the controls apart by their data attributes.
 * It returns how to put the section, open forms and changes still sending included, in place of the hosts of the issue drawn anew.
 */
export function mountIssueChecklists(host: HTMLElement, addHost: HTMLElement, issueKey: string, checklists: ApiData[], members: ApiData[]) {
  const base = `/api/issues/${encodeURIComponent(issueKey)}`;
  const section: Section = {
    host,
    addHost,
    base,
    members,
    checklists,
    editing: null,
    adding: false,
    sending: Promise.resolve(),
    pending: 0,
  };
  host.onclick = (e) => onClick(section, e);
  addHost.onclick = (e) => onClick(section, e);
  host.onsubmit = (e) => onSubmit(section, e);
  host.onchange = (e) => onChange(section, e);
  render(section);
  return (hosts: HTMLElement[], fetched: ApiData[]) => {
    hosts[0].replaceWith(host);
    hosts[1].replaceWith(addHost);
    // A list fetched while a change is sending may predate it, and the change answers with the whole list anyway.
    if (section.pending) return;
    section.checklists = fetched;
    render(section);
  };
}
