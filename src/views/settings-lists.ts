import { api, esc, safeColor, toast, type ApiData } from '../api.ts';

const COLOR_STYLE = 'width:46px;height:34px;border:1px solid #ccc;border-radius:4px;';
type ListKind = 'status' | 'cat';

const hex6 = (color: unknown, fallback: string) => {
  const c = safeColor(color, fallback);
  return c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c;
};

const moveBtns = (kind: ListKind, id: number, i: number, n: number) =>
  `<button type="button" class="btn btn-xs" data-move="${kind}:${id}:-1" ${i === 0 ? 'disabled' : ''}>上へ</button>
   <button type="button" class="btn btn-xs" data-move="${kind}:${id}:1" ${i === n - 1 ? 'disabled' : ''}>下へ</button>`;

const colorPicker = (color: string) =>
  `<input type="color" name="color" value="${esc(color ? hex6(color, '#687076') : '#687076')}" style="${COLOR_STYLE}" aria-label="カラー" />
   <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="no_color" ${color ? '' : 'checked'} /> 色なし</label>`;

function catColor(form: HTMLFormElement): string {
  const data = new FormData(form);
  return data.get('no_color') ? '' : String(data.get('color') || '');
}

function uncheckNoColorOnPick(form: HTMLFormElement) {
  const picker = form.querySelector<HTMLInputElement>('input[name="color"]');
  const noColor = form.querySelector<HTMLInputElement>('input[name="no_color"]');
  if (picker && noColor) picker.oninput = () => (noColor.checked = false);
}

export function statusTableHtml(statuses: ApiData[]): string {
  const rows = statuses
    .map(
      (s, i) => `<tr data-row="status:${s.id}">
        <td><span class="pill pill-status" style="--pill:${safeColor(s.color, '#3E63DD')}">${esc(s.name)}</span></td>
        <td>${s.is_closed ? 'はい' : '-'}</td>
        <td><input type="checkbox" data-status-hidden="${s.id}" ${s.hidden_on_board ? 'checked' : ''} aria-label="${esc(s.name)}をボードに表示しない" /></td>
        <td>${moveBtns('status', s.id, i, statuses.length)}</td>
        <td><button type="button" class="btn btn-xs" data-edit="status:${s.id}">編集</button> <button type="button" class="btn btn-xs" data-del-status="${s.id}">削除</button></td>
      </tr>`
    )
    .join('');
  return `<table class="data-table" style="max-width:820px;border:1px solid #e5e5e5;">
      <thead><tr><th>状態</th><th>完了扱い</th><th>ボードに表示しない</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

export function categorySettingsHtml(categories: ApiData[]): string {
  const rows = categories
    .map(
      (c, i) => `<tr data-row="cat:${c.id}">
        <td>${c.color ? `<span class="pill pill-status" style="min-width:0;--pill:${safeColor(c.color)}">${esc(c.name)}</span>` : esc(c.name)}</td>
        <td class="text-xs text-muted">${c.color ? `<code>${esc(c.color)}</code>` : '-'}</td>
        <td>${moveBtns('cat', c.id, i, categories.length)}</td>
        <td><button type="button" class="btn btn-xs" data-edit="cat:${c.id}">編集</button> <button type="button" class="btn btn-xs" data-del-cat="${c.id}">削除</button></td>
      </tr>`
    )
    .join('');
  return `<form id="add-cat-form" class="flex gap-2 mb-3 items-center" style="flex-wrap:wrap;max-width:600px;">
      <input class="form-control" name="name" required placeholder="カテゴリー名（例: フロントエンド / API）" style="flex:1;min-width:200px;" />
      ${colorPicker('')}
      <button type="submit" class="btn btn-primary">追加</button>
    </form>
    <table class="data-table" style="max-width:720px;border:1px solid #e5e5e5;">
      <thead><tr><th>カテゴリー名</th><th>カラー</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="text-muted">未登録</td></tr>'}</tbody>
    </table>`;
}

export function bindSettingsLists(container: HTMLElement, projectKey: string, meta: ApiData, refresh: () => Promise<void>) {
  const base = `/api/projects/${encodeURIComponent(projectKey)}`;
  const spec = (kind: ListKind) =>
    kind === 'status'
      ? { list: meta.statuses as ApiData[], path: '/statuses' }
      : { list: meta.categories as ApiData[], path: '/categories' };

  /** Draws the lists again once the request is saved. A request that fails leaves the page, and an open form, as it is. */
  async function send(method: 'POST' | 'PATCH' | 'PUT', path: string, body: Record<string, unknown>, done: string): Promise<boolean> {
    try {
      await api(`${base}${path}`, { method, body });
    } catch (err) {
      toast((err as Error).message, 'error');
      return false;
    }
    toast(done);
    await refresh();
    return true;
  }

  /**
   * Swaps a row with its neighbour and sends the whole order in one request, which the server applies at once, as rows
   * added before ordering existed share 0.
   */
  let moving = false;
  container.querySelectorAll<HTMLButtonElement>('[data-move]').forEach((btn) => {
    btn.onclick = () => {
      const [kind, idStr, dirStr] = btn.dataset.move!.split(':');
      const { list, path } = spec(kind as ListKind);
      const order = [...list];
      const from = order.findIndex((item) => item.id === Number(idStr));
      const to = from + Number(dirStr);
      // A second press before the lists are drawn again would send the same order once more.
      if (moving || from < 0 || to < 0 || to >= order.length) return;
      moving = true;
      [order[from], order[to]] = [order[to], order[from]];
      void send('PUT', `${path}/order`, { ids: order.map((item) => item.id) }, '並び順を変更しました').finally(() => (moving = false));
    };
  });

  const pendingHidden = new Map<string, Promise<void>>();
  container.querySelectorAll<HTMLInputElement>('[data-status-hidden]').forEach((box) => {
    let committed = box.checked;
    box.onchange = () => {
      const id = box.dataset.statusHidden!;
      const next = box.checked;
      box.disabled = true;
      const run = (pendingHidden.get(id) ?? Promise.resolve()).then(async () => {
        if (await send('PATCH', `/statuses/${id}`, { hidden_on_board: next }, '更新しました')) committed = next;
        else box.checked = committed;
        if (pendingHidden.get(id) === run) box.disabled = false;
      });
      pendingHidden.set(id, run);
    };
  });

  container.querySelectorAll<HTMLElement>('[data-edit]').forEach((btn) => {
    btn.onclick = () => {
      const [kind, id] = btn.dataset.edit!.split(':') as [ListKind, string];
      const { list, path } = spec(kind);
      const item = list.find((entry) => String(entry.id) === id);
      const row = container.querySelector<HTMLElement>(`[data-row="${kind}:${id}"]`);
      if (!item || !row) return;
      const isStatus = kind === 'status';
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
      uncheckNoColorOnPick(form);
      row.querySelector<HTMLElement>('[data-edit-cancel]')!.onclick = () => void refresh();
      form.querySelector<HTMLInputElement>('input[name="name"]')!.focus();
      form.onsubmit = (e) => {
        e.preventDefault();
        const data = new FormData(form);
        const name = String(data.get('name') ?? '').trim();
        const patch: Record<string, unknown> = {};
        if (name !== item.name) patch.name = name;
        const nextColor = isStatus ? String(data.get('color') ?? '') : catColor(form);
        if (nextColor.toLowerCase() !== origColor.toLowerCase()) patch.color = nextColor;
        if (isStatus) {
          const isClosed = data.get('is_closed') !== null;
          if (isClosed !== Boolean(item.is_closed)) {
            if (!confirm('完了扱いを変えると、この状態の課題の期限切れ表示と未完了の件数が変わります。変更しますか？')) return;
            patch.is_closed = isClosed;
          }
        }
        if (Object.keys(patch).length === 0) return void refresh();
        void send('PATCH', `${path}/${item.id}`, patch, '更新しました');
      };
    };
  });

  const addCat = container.querySelector<HTMLFormElement>('#add-cat-form');
  if (addCat) {
    uncheckNoColorOnPick(addCat);
    addCat.onsubmit = (e) => {
      e.preventDefault();
      void send('POST', '/categories', { name: new FormData(addCat).get('name'), color: catColor(addCat) }, '追加しました');
    };
  }
}
