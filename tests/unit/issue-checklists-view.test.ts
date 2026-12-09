import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const viewModulePath = '../../src/views/issue-checklists.ts';

type Dom = JSDOM['window'];
type Input = InstanceType<Dom['HTMLInputElement']>;
type Form = InstanceType<Dom['HTMLFormElement']>;
type Item = { id: number; content: string; checked: boolean; assignee_id: number | null; assignee_name: string | null; due_date: string };
type Answer = { status: number; data: unknown };
type Sent = { method: string; path: string; body: Record<string, unknown> };

const item = (id: number, extra: Partial<Item> = {}): Item => ({
  id,
  content: `項目${id}`,
  checked: false,
  assignee_id: null,
  assignee_name: null,
  due_date: '',
  ...extra,
});

/**
 * Mounts the section of one checklist with `items` in a jsdom page, over a stand-in server that applies a change as it
 * arrives and holds its answer until the test lets it through. `refuse` answers a request with an error instead.
 */
async function withSection(
  items: Item[],
  run: (page: Awaited<ReturnType<typeof mount>>) => Promise<void>,
  refuse?: (path: string, body: Record<string, unknown>) => Answer | undefined
) {
  const { window } = new JSDOM('');
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, fetch: g.fetch, FormData: g.FormData };
  const held: (() => void)[] = [];
  const sent: Sent[] = [];
  const answer = (path: string, body: Record<string, unknown>): Answer => {
    const target = items.find((it) => path.endsWith(`/checklist-items/${it.id}`));
    if (target) Object.assign(target, body);
    if (path.endsWith('/items')) items.push(item(items.length + 1, { content: String(body.content) }));
    return { status: 200, data: { checklists: [{ id: 1, title: '準備', items: structuredClone(items) }] } };
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    FormData: window.FormData,
    fetch: (path: string, init: { method: string; body?: string }) => {
      const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      sent.push({ method: init.method, path, body });
      const { status, data } = refuse?.(path, body) ?? answer(path, body);
      return new Promise((resolve) => held.push(() => resolve(Response.json(data, { status }))));
    },
  });
  try {
    await run(await mount(window, items, held, sent));
  } finally {
    Object.assign(globalThis, saved);
  }
}

async function mount(window: Dom, items: Item[], held: (() => void)[], sent: Sent[]) {
  const { mountIssueChecklists } = await import(viewModulePath);
  const [host, addHost] = [window.document.createElement('div'), window.document.createElement('div')];
  window.document.body.append(host, addHost);
  mountIssueChecklists(host, addHost, 'TASK-1', [{ id: 1, title: '準備', items: structuredClone(items) }], [{ id: 1, name: '管理者' }]);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    window,
    host,
    sent,
    box: (id: number) => host.querySelector<Input>(`[data-cl-check="${id}"]`)!,
    click: (selector: string) => host.querySelector<InstanceType<Dom['HTMLElement']>>(selector)!.click(),
    check(id: number) {
      const box = host.querySelector<Input>(`[data-cl-check="${id}"]`)!;
      box.checked = !box.checked;
      box.dispatchEvent(new window.Event('change', { bubbles: true }));
    },
    submit: (form: Form) => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })),
    /** Lets the oldest answer held through. */
    async next() {
      await flush();
      held.shift()!();
      await flush();
    },
    /** Lets the answers through, the newest first, until none is held. */
    async answerNewestFirst() {
      await flush();
      while (held.length) {
        held.pop()!();
        await flush();
      }
    },
  };
}

describe('the checklist section of an issue', () => {
  it('shows every quick check once their answers are in, whatever order they come back in', async () => {
    await withSection([item(1), item(2)], async (page) => {
      page.check(1);
      page.check(2);
      await page.answerNewestFirst();
      assert.deepEqual([page.box(1).checked, page.box(2).checked], [true, true]);
    });
  });

  it('keeps the focus on a checkbox through the redraw after its change is saved', async () => {
    await withSection([item(1), item(2)], async (page) => {
      page.box(2).focus();
      page.check(2);
      await page.answerNewestFirst();
      assert.equal(page.window.document.activeElement, page.box(2));
    });
  });

  it('sends a form once while its answer is awaited', async () => {
    await withSection([item(1)], async (page) => {
      const form = page.host.querySelector<Form>('[data-cl-item-form="1"]')!;
      form.querySelector('input')!.value = '資料を配る';
      page.submit(form);
      page.submit(form);
      await page.answerNewestFirst();
      assert.equal(page.sent.length, 1);
    });
  });

  it('keeps what was typed when a save fails, and unchecks a box whose save failed', async () => {
    const refused = () => ({ status: 400, data: { error: { code: 'TIME_WITHOUT_DATE', message: '期限日を入れてください' } } });
    await withSection(
      [item(1)],
      async (page) => {
        page.check(1);
        await page.answerNewestFirst();
        assert.equal(page.box(1).checked, false);

        page.click('[data-cl-item-edit="1"]');
        const form = page.host.querySelector<Form>('[data-cl-item-edit-form="1"]')!;
        form.querySelector<Input>('input[name="content"]')!.value = '直した内容';
        page.submit(form);
        await page.answerNewestFirst();
        assert.equal(page.host.querySelector<Input>('[data-cl-item-edit-form="1"] input[name="content"]')!.value, '直した内容');
      },
      refused
    );
  });

  it('keeps the open forms and what is typed in them when another change is saved', async () => {
    await withSection([item(1), item(2)], async (page) => {
      page.click('[data-cl-item-edit="2"]');
      page.host.querySelector<Input>('[data-cl-item-edit-form="2"] input[name="content"]')!.value = '書きかけ';
      page.host.querySelector<Input>('[data-cl-item-form="1"] input')!.value = '追加の書きかけ';
      page.check(1);
      await page.answerNewestFirst();
      assert.deepEqual(
        [
          page.host.querySelector<Input>('[data-cl-item-edit-form="2"] input[name="content"]')?.value,
          page.host.querySelector<Input>('[data-cl-item-form="1"] input')!.value,
        ],
        ['書きかけ', '追加の書きかけ']
      );
    });
  });

  it('keeps what was typed in an edit that fails after another change was saved', async () => {
    const refused = (path: string, body: Record<string, unknown>) =>
      path.endsWith('/checklist-items/2') && 'content' in body
        ? { status: 400, data: { error: { message: '保存できません' } } }
        : undefined;
    await withSection(
      [item(1), item(2)],
      async (page) => {
        page.check(1);
        page.click('[data-cl-item-edit="2"]');
        const form = page.host.querySelector<Form>('[data-cl-item-edit-form="2"]')!;
        form.querySelector<Input>('input[name="content"]')!.value = '直した内容';
        page.submit(form);
        await page.answerNewestFirst();
        assert.equal(page.host.querySelector<Input>('[data-cl-item-edit-form="2"] input[name="content"]')?.value, '直した内容');
      },
      refused
    );
  });

  it('keeps an item being added as sent through another save, so sending it again adds it once', async () => {
    await withSection([item(1)], async (page) => {
      const form = () => page.host.querySelector<Form>('[data-cl-item-form="1"]')!;
      page.check(1);
      form().querySelector('input')!.value = '一度だけ';
      page.submit(form());
      await page.next();
      assert.equal(form().querySelector('input')!.value, '一度だけ');
      page.submit(form());
      await page.answerNewestFirst();
      assert.deepEqual([page.sent.filter((s) => s.method === 'POST').length, form().querySelector('input')!.value], [1, '']);
    });
  });

  it('keeps an assignee who is not a member of the project selected in the edit form', async () => {
    await withSection([item(1, { assignee_id: 9, assignee_name: 'スペース管理者' })], async (page) => {
      page.click('[data-cl-item-edit="1"]');
      assert.equal(page.host.querySelector<InstanceType<Dom['HTMLSelectElement']>>('select[name="assignee_id"]')!.value, '9');
    });
  });
});
