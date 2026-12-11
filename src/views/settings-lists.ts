import { api, esc, safeColor, toast, type ApiData } from '../api.ts';

const COLOR_STYLE = 'width:46px;height:34px;border:1px solid #ccc;border-radius:4px;';
const NO_CATEGORIES = '<tr><td colspan="4" class="text-muted">未登録</td></tr>';
type ListKind = 'status' | 'cat';
const LISTS = {
  status: { key: 'statuses', one: 'status', path: '/statuses', addForm: '#add-status-form' },
  cat: { key: 'categories', one: 'category', path: '/categories', addForm: '#add-cat-form' },
} as const;

const hex6 = (color: unknown, fallback: string) => {
  const c = safeColor(color, fallback);
  return c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c;
};

const colorPicker = (color: string) =>
  `<input type="color" name="color" value="${esc(color ? hex6(color, '#687076') : '#687076')}" style="${COLOR_STYLE}" aria-label="カラー" />
   <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="no_color" ${color ? '' : 'checked'} /> 色なし</label>`;

const field = (data: FormData, name: string) => {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
};

function catColor(form: HTMLFormElement): string {
  const data = new FormData(form);
  return data.get('no_color') ? '' : field(data, 'color');
}

function uncheckNoColorOnPick(form: HTMLFormElement) {
  const picker = form.querySelector<HTMLInputElement>('input[name="color"]');
  const noColor = form.querySelector<HTMLInputElement>('input[name="no_color"]');
  if (picker && noColor) picker.oninput = () => (noColor.checked = false);
}

function rowHtml(kind: ListKind, item: ApiData, i: number, n: number): string {
  const cells =
    kind === 'status'
      ? `<td><span class="pill pill-status" style="--pill:${safeColor(item.color, '#3E63DD')}">${esc(item.name)}</span></td>
        <td>${item.is_closed ? 'はい' : '-'}</td>
        <td><input type="checkbox" data-status-hidden ${item.hidden_on_board ? 'checked' : ''} aria-label="${esc(item.name)}をボードに表示しない" /></td>`
      : `<td>${item.color ? `<span class="pill pill-status" style="min-width:0;--pill:${safeColor(item.color)}">${esc(item.name)}</span>` : esc(item.name)}</td>
        <td class="text-xs text-muted">${item.color ? `<code>${esc(item.color)}</code>` : '-'}</td>`;
  return `<tr data-row="${kind}:${item.id}">
        ${cells}
        <td><button type="button" class="btn btn-xs" data-move="-1" ${i === 0 ? 'disabled' : ''}>上へ</button>
          <button type="button" class="btn btn-xs" data-move="1" ${i === n - 1 ? 'disabled' : ''}>下へ</button></td>
        <td><button type="button" class="btn btn-xs" data-edit>編集</button> <button type="button" class="btn btn-xs" data-del>削除</button></td>
      </tr>`;
}

const rowsHtml = (kind: ListKind, list: ApiData[]) =>
  list.map((item, i) => rowHtml(kind, item, i, list.length)).join('') || (kind === 'cat' ? NO_CATEGORIES : '');

export function statusTableHtml(statuses: ApiData[]): string {
  return `<table class="data-table" style="max-width:820px;border:1px solid #e5e5e5;">
      <thead><tr><th>状態</th><th>完了扱い</th><th>ボードに表示しない</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody data-list="status">${rowsHtml('status', statuses)}</tbody>
    </table>`;
}

export function categorySettingsHtml(categories: ApiData[]): string {
  return `<form id="add-cat-form" class="flex gap-2 mb-3 items-center" style="flex-wrap:wrap;max-width:600px;">
      <input class="form-control" name="name" required placeholder="カテゴリー名（例: フロントエンド / API）" style="flex:1;min-width:200px;" />
      ${colorPicker('')}
      <button type="submit" class="btn btn-primary">追加</button>
    </form>
    <table class="data-table" style="max-width:720px;border:1px solid #e5e5e5;">
      <thead><tr><th>カテゴリー名</th><th>カラー</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody data-list="cat">${rowsHtml('cat', categories)}</tbody>
    </table>`;
}

// A save may still be on its way when the settings page is drawn again, or the settings of another project open. What
// has to outlive a page is kept here: each project as last read, the line of saves, and the rows waiting in it.
const metas = new Map<string, ApiData>();
let turn: Promise<unknown> = Promise.resolve();
const waiting = new Set<string>();

/**
 * Reads a project for the page in the line of saves. Read beside a save, the answer could be from before that save and
 * drawn after it, or already hold the row the save is about to add.
 */
export function readProject(projectKey: string): Promise<ApiData> {
  const read = turn.then(() => api(`/api/projects/${encodeURIComponent(projectKey)}`));
  turn = read.then(
    (meta) => metas.set(projectKey, meta),
    () => undefined
  );
  return read;
}

type List = { projectKey: string; kind: ListKind; base: string; url: string };
const itemsOf = ({ projectKey, kind }: List): ApiData[] => metas.get(projectKey)?.[LISTS[kind].key] ?? [];
const idOf = (row: HTMLElement) => Number(row.dataset.row!.split(':')[1]);
const lock = (row: Element, on: boolean) =>
  row.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input').forEach((el) => (el.disabled = on));

/**
 * Draws a list where the document shows it, which need not be the page the save came from: that page may have been
 * drawn again or left since. A row with an open form or a save waiting keeps its node, so what was typed, the focus
 * and an IME composition stay; the rows around it are made again.
 */
function draw(list: List) {
  const shown = document.querySelectorAll<HTMLElement>(`[data-list="${list.kind}"]`);
  const body = [...shown].find((el) => el.dataset.project === list.projectKey);
  if (!body) return;
  const kept = new Map<string | undefined, HTMLElement>();
  for (const row of [...body.children] as HTMLElement[]) {
    const held = waiting.has(`${list.projectKey}:${row.dataset.row}`);
    if (!held && !row.querySelector('[data-edit-form]')) row.remove();
    else {
      kept.set(row.dataset.row, row);
      lock(row, held);
    }
  }
  const made = document.createElement('tbody');
  made.innerHTML = rowsHtml(list.kind, itemsOf(list));
  let prev: Element | null = null;
  for (const fresh of [...made.children] as HTMLElement[]) {
    const row = kept.get(fresh.dataset.row) ?? fresh;
    kept.delete(fresh.dataset.row);
    const next: Element | null = prev ? prev.nextElementSibling : body.firstElementChild;
    if (row !== next) body.insertBefore(row, next);
    prev = row;
  }
  for (const gone of kept.values()) gone.remove();
}

/**
 * Saves run one at a time in the order they were asked for, and the list is then drawn from what the server answered
 * instead of being read again, so no second request is left to fail or to come back out of order. Until its turn is
 * over `row` takes no other change, also on a page drawn again meanwhile.
 */
function save(list: List, row: HTMLElement | null, job: () => Promise<string | undefined>) {
  const key = `${list.projectKey}:${row?.dataset.row}`;
  if (row) {
    waiting.add(key);
    lock(row, true);
  }
  turn = turn
    .then(job)
    .then(
      (done) => done && toast(done),
      (err: Error) => toast(err.message, 'error')
    )
    .then(() => {
      waiting.delete(key);
      draw(list);
    });
}

/** Puts a saved row into its list. Where a category goes only the server knows: by name until the list is ordered by hand. */
async function place(list: List, saved: ApiData) {
  const items = itemsOf(list);
  const known = items.find((item) => item.id === saved.id);
  if (list.kind === 'cat') items.splice(0, Infinity, ...(await api(list.base)).categories);
  else if (known) Object.assign(known, saved);
  else items.push(saved);
}

function patch(list: List, row: HTMLElement, fields: Record<string, unknown>) {
  save(list, row, async () => {
    await place(list, (await api(`${list.url}/${idOf(row)}`, { method: 'PATCH', body: fields }))[LISTS[list.kind].one]);
    row.querySelector('[data-edit-form]')?.remove();
    return '更新しました';
  });
}

function move(list: List, id: number, step: number) {
  save(list, null, async () => {
    // Worked out when its turn comes: a press made before an earlier move is drawn starts from where that move left the row.
    const ids = itemsOf(list).map((item) => item.id);
    const from = ids.indexOf(id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return undefined;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    const moved = await api(`${list.url}/order`, { method: 'PUT', body: { ids } });
    itemsOf(list).splice(0, Infinity, ...moved[LISTS[list.kind].key]);
    return '並び順を変更しました';
  });
}

function remove(list: List, row: HTMLElement) {
  save(list, row, async () => {
    await api(`${list.url}/${idOf(row)}`, { method: 'DELETE' });
    itemsOf(list).splice(0, Infinity, ...itemsOf(list).filter((item) => item.id !== idOf(row)));
    return '削除しました';
  });
}

function add(list: List, form: HTMLFormElement) {
  const data = new FormData(form);
  const fields =
    list.kind === 'status'
      ? { name: data.get('name'), color: data.get('color'), is_closed: data.has('is_closed'), hidden_on_board: data.has('hidden_on_board') }
      : { name: data.get('name'), color: catColor(form) };
  save(list, null, async () => {
    const created = (await api(list.url, { method: 'POST', body: fields }))[LISTS[list.kind].one];
    form.reset();
    toast('追加しました');
    await place(list, created);
    return undefined;
  });
}

/** Turns a row into its edit form, which saves the fields that changed and closes unchanged when there are none. */
function edit(list: List, row: HTMLElement, item: ApiData) {
  const isStatus = list.kind === 'status';
  const origColor = isStatus ? hex6(item.color, '#3E63DD') : item.color ? hex6(item.color, '') : '';
  const fields = isStatus
    ? `<input type="color" name="color" value="${esc(origColor)}" style="${COLOR_STYLE}" aria-label="カラー" />
       <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="is_closed" ${item.is_closed ? 'checked' : ''} /> 完了扱い</label>`
    : colorPicker(item.color || '');
  row.innerHTML = `<td colspan="${isStatus ? 5 : 4}"><form class="flex gap-2 items-center" style="flex-wrap:wrap;" data-edit-form>
      <input class="form-control" name="name" value="${esc(item.name)}" required style="flex:1;min-width:180px;" aria-label="${isStatus ? '状態名' : 'カテゴリー名'}" />
      ${fields}<button type="submit" class="btn btn-primary btn-xs">保存</button><button type="button" class="btn btn-xs" data-edit-cancel>キャンセル</button>
    </form></td>`;
  const form = row.querySelector<HTMLFormElement>('[data-edit-form]')!;
  const close = () => {
    form.remove();
    draw(list);
  };
  uncheckNoColorOnPick(form);
  row.querySelector<HTMLElement>('[data-edit-cancel]')!.onclick = close;
  form.querySelector<HTMLInputElement>('input[name="name"]')!.focus();
  form.onsubmit = (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const name = field(data, 'name').trim();
    const changed: Record<string, unknown> = {};
    if (name !== item.name) changed.name = name;
    const nextColor = isStatus ? field(data, 'color') : catColor(form);
    if (nextColor.toLowerCase() !== origColor.toLowerCase()) changed.color = nextColor;
    if (isStatus) {
      const isClosed = data.get('is_closed') !== null;
      if (isClosed !== Boolean(item.is_closed)) {
        if (!confirm('完了扱いを変えると、この状態の課題の期限切れ表示と未完了の件数が変わります。変更しますか？')) return;
        changed.is_closed = isClosed;
      }
    }
    if (Object.keys(changed).length) patch(list, row, changed);
    else close();
  };
}

/** Wires the lists of a page drawn from what `readProject` answered. */
export function bindSettingsLists(container: HTMLElement, projectKey: string) {
  const base = `/api/projects/${encodeURIComponent(projectKey)}`;
  for (const kind of ['status', 'cat'] as const) {
    const list: List = { projectKey, kind, base, url: base + LISTS[kind].path };
    const body = container.querySelector<HTMLElement>(`[data-list="${kind}"]`);
    const addForm = container.querySelector<HTMLFormElement>(LISTS[kind].addForm);
    if (!body || !addForm) continue;
    body.dataset.project = projectKey;
    // Rows are made again after every save, so the list listens for them.
    body.onchange = (e) => {
      const box = e.target as HTMLInputElement;
      const row = box.closest<HTMLElement>('[data-row]');
      if (row && 'statusHidden' in box.dataset) patch(list, row, { hidden_on_board: box.checked });
    };
    body.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      const row = btn?.closest<HTMLElement>('[data-row]');
      const item = row && itemsOf(list).find((entry) => entry.id === idOf(row));
      if (!btn || !row || !item) return;
      if (btn.dataset.move) move(list, item.id, Number(btn.dataset.move));
      else if ('edit' in btn.dataset) edit(list, row, item);
      else if ('del' in btn.dataset && confirm('削除しますか？')) remove(list, row);
    };
    uncheckNoColorOnPick(addForm);
    addForm.onsubmit = (e) => {
      e.preventDefault();
      add(list, addForm);
    };
    draw(list);
  }
}
