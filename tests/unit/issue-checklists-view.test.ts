import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

type El = { value: string; checked: boolean; innerHTML: string; click(): void; focus(): void; dispatchEvent(event: unknown): boolean };
type Dom = { querySelector(selector: string): El | null; activeElement: El | null };
type DomWindow = { document: Dom; FormData: unknown; Event: new (type: string, init?: object) => unknown };

const window = new JSDOM('<div id="host"></div><div id="add-host"></div><div id="next"></div><div id="next-add"></div>')
  .window as unknown as DomWindow;

const modulePath = '../../src/views/issue-checklists.ts';
let mountIssueChecklists: (...args: unknown[]) => unknown;

type Item = {
  id: number;
  content: string;
  checked: number;
  assignee_id?: number | null;
  assignee_name?: string;
  due_date?: string;
  due_time?: string;
};
/** `answer` with a status other than 200 refuses the request; `current` is the item a refusal can carry. */
type Sent = { path: string; method: string; body: any; answer: (checklists: unknown, status?: number, current?: Item) => Promise<void> };

const lists = (...items: Item[][]) => items.map((list, at) => ({ id: at + 1, title: `リスト${at + 1}`, items: list }));
const item = (id: number, checked = 0, more: Partial<Item> = {}): Item => ({ id, content: `項目${id}`, checked, ...more });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let sent: Sent[] = [];
const fetchStub = (path: string, init: RequestInit) =>
  new Promise<Response>((resolve) => {
    sent.push({
      path,
      method: init.method!,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      answer: async (checklists, status = 200, current) => {
        resolve(Response.json(status === 200 ? { checklists } : { error: '保存できませんでした', current }, { status }));
        await tick();
      },
    });
  });

const browser = { window, document: window.document, FormData: window.FormData, confirm: () => true, fetch: fetchStub };
const outside = Object.fromEntries(Object.keys(browser).map((name) => [name, Reflect.get(globalThis, name)]));
beforeAll(async () => {
  Object.assign(globalThis, browser);
  ({ mountIssueChecklists } = await import(modulePath));
});
afterAll(() => {
  Object.assign(globalThis, outside);
});

const host = window.document.querySelector('#host') as El & Dom;
const addHost = window.document.querySelector('#add-host')!;
const $ = (selector: string) => host.querySelector(selector)!;
const mount = (checklists: unknown, previous?: unknown) =>
  mountIssueChecklists(host, addHost, 'TASK-1', checklists, [{ id: 7, name: '佐藤' }], previous);

function check(id: number) {
  const box = $(`#cl-check-${id}`);
  box.focus();
  box.checked = true;
  box.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function submit(form: El) {
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

describe('the checklist section of an issue', () => {
  beforeEach(() => {
    sent = [];
    host.innerHTML = '';
  });

  it('serializes checks while keeping focus and other open forms intact', async () => {
    mount(lists([item(1), item(2)], [item(3)]));
    $('[data-cl-item-edit="3"]').click();
    $('#cl-item-edit-3 [name="content"]').value = '書きかけ';
    $('#cl-items-1 [name="content"]').value = '追加する前';

    check(1);
    check(2);
    await tick();
    assert.deepEqual(
      sent.map((s) => [s.path, s.body]),
      [['/api/issues/TASK-1/checklist-items/1', { checked: true }]]
    );

    await sent[0].answer(lists([item(1, 1), item(2)], [item(3)]));
    assert.equal($('#cl-check-2').checked, true);
    assert.deepEqual([sent[1].path, sent[1].body], ['/api/issues/TASK-1/checklist-items/2', { checked: true }]);
    await sent[1].answer(lists([item(1, 1), item(2, 1)], [item(3)]));
    assert.deepEqual([$('#cl-check-1').checked, $('#cl-check-2').checked], [true, true]);
    assert.equal(window.document.activeElement, $('#cl-check-2'));
    assert.equal($('#cl-item-edit-3 [name="content"]').value, '書きかけ');
    assert.equal($('#cl-items-1 [name="content"]').value, '追加する前');
  });

  it('guards double submit, keeps failed or newly typed input, and isolates cancel', async () => {
    mount(lists([item(1)]));
    const form = $('#cl-items-1');
    $('#cl-items-1 [name="content"]').value = '新しい項目';
    submit(form);
    submit(form);
    await tick();
    assert.equal(sent.length, 1);

    await sent[0].answer(null, 400);
    assert.equal($('#cl-items-1 [name="content"]').value, '新しい項目');

    submit(form);
    await tick();
    // Typing a follow-up item while the first add is in flight must not be wiped on response.
    $('#cl-items-1 [name="content"]').value = '次の項目';
    await sent[1].answer(lists([item(1), item(3)]));
    assert.equal($('#cl-items-1 [name="content"]').value, '次の項目');
    assert.ok($('#cl-check-3'));

    // Cancelling add-list leaves an open item edit alone, and editing an in-flight add/edit preserves the newer draft.
    $('[data-cl-item-edit="1"]').click();
    $('#cl-item-edit-1 [name="content"]').value = '編集中';
    $('[data-cl-add]').click();
    $('#cl-add-form [data-cl-cancel]').click();
    assert.equal($('#cl-add-form'), null);
    assert.equal($('#cl-item-edit-1 [name="content"]').value, '編集中');

    $('[data-cl-add]').click();
    $('#cl-add-form [name="title"]').value = 'リストA';
    submit($('#cl-add-form'));
    await tick();
    $('#cl-add-form [name="title"]').value = '書き直し';
    await sent[2].answer(lists([item(1), item(3)]));
    assert.equal($('#cl-add-form [name="title"]').value, '書き直し');
    $('#cl-add-form [data-cl-cancel]').click();
  });

  /** Opens item 1, rewrites its content and submits. The save is on its way. */
  const rewriteItem = async () => {
    mount(lists([item(1)]));
    $('[data-cl-item-edit="1"]').click();
    $('#cl-item-edit-1 [name="content"]').value = '書き換え';
    submit($('#cl-item-edit-1'));
    await tick();
  };

  it('saves a field put back to its first value after an earlier save of the same form changed it', async () => {
    await rewriteItem();
    $('#cl-item-edit-1 [name="content"]').value = '項目1';
    await sent[0].answer(lists([{ ...item(1), content: '書き換え' }]));
    submit($('#cl-item-edit-1'));
    await tick();
    assert.deepEqual(
      sent.map((request) => request.body),
      [{ content: '書き換え' }, { content: '項目1' }]
    );
    await sent[1].answer(lists([item(1)]));
  });

  it('compares a form opened again during a save with what it was opened with, not with what that save sent', async () => {
    await rewriteItem();
    $('#cl-item-edit-1 [data-cl-cancel]').click();
    $('[data-cl-item-edit="1"]').click();
    $('#cl-item-edit-1 [name="due_date"]').value = '2026-12-25';
    await sent[0].answer(lists([{ ...item(1), content: '書き換え' }]));
    submit($('#cl-item-edit-1'));
    await tick();
    assert.deepEqual(
      sent.map((request) => request.body),
      [{ content: '書き換え' }, { due_date: '2026-12-25' }]
    );
    await sent[1].answer(lists([{ ...item(1), content: '書き換え', due_date: '2026-12-25' }]));
  });

  it('sends a time with its date, which another change may have cleared since the form was opened', async () => {
    const dated = item(1, 0, { due_date: '2026-12-21', due_time: '' });
    mount(lists([dated]));
    $('[data-cl-item-edit="1"]').click();
    $('#cl-item-edit-1 [name="due_time"]').value = '10:00';
    submit($('#cl-item-edit-1'));
    await tick();
    assert.deepEqual(sent[0].body, { due_date: '2026-12-21', due_time: '10:00' });
    await sent[0].answer(lists([{ ...dated, due_time: '10:00' }]));
  });

  it('sends the time the form shows: with a date typed again after it was stored empty, and without a date for the server to refuse', async () => {
    const timed = item(1, 0, { due_date: '2026-12-20', due_time: '15:00' });
    mount(lists([timed, item(2)]));
    $('[data-cl-item-edit="1"]').click();
    const [date, time] = ['due_date', 'due_time'].map((name) => $(`#cl-item-edit-1 [name="${name}"]`));
    // No change event: Enter submits before the date field is left, so the form still shows the time.
    date.value = '';
    submit($('#cl-item-edit-1'));
    await tick();
    date.value = '2026-12-25';
    await sent[0].answer(lists([{ ...timed, due_date: '', due_time: '' }, item(2)]));
    submit($('#cl-item-edit-1'));
    await tick();
    await sent[1].answer(lists([{ ...timed, due_date: '2026-12-25' }, item(2)]));

    // The date is cleared and left, which clears the time, and another time is typed. A refusal leaves it in the form.
    $('[data-cl-item-edit="1"]').click();
    const [date2, time2] = ['due_date', 'due_time'].map((name) => $(`#cl-item-edit-1 [name="${name}"]`));
    date2.value = '';
    date2.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(time2.value, '');
    time2.value = '10:00';
    submit($('#cl-item-edit-1'));
    await tick();
    await sent[2].answer(null, 400);

    // An item that never had a date: the time typed goes with its empty date, and a refusal leaves it in the form too.
    $('[data-cl-item-edit="2"]').click();
    $('#cl-item-edit-2 [name="due_time"]').value = '09:00';
    submit($('#cl-item-edit-2'));
    await tick();
    await sent[3].answer(null, 400);
    assert.deepEqual(
      [sent.map((request) => request.body), time.value, time2.value, $('#cl-item-edit-2 [name="due_time"]').value],
      [
        [
          { due_date: '' },
          { due_date: '2026-12-25', due_time: '15:00' },
          { due_date: '', due_time: '10:00' },
          { due_date: '', due_time: '09:00' },
        ],
        '15:00',
        '10:00',
        '09:00',
      ]
    );
  });

  it('sends only changed item fields, keeps non-member assignees, and rejects stale reads after redraws', async () => {
    mount(lists([item(1, 0, { assignee_id: 99, assignee_name: '管理者' }), item(2)]));
    $('[data-cl-item-edit="1"]').click();
    assert.equal($('#cl-item-edit-1 [name="assignee_id"]').value, '99');
    $('#cl-item-edit-1 [name="content"]').value = '名前だけ変更';
    submit($('#cl-item-edit-1'));
    await tick();
    assert.deepEqual(sent[0].body, { content: '名前だけ変更' });
    $('#cl-item-edit-1 [name="content"]').value = '変更後の下書き';
    await sent[0].answer(lists([item(1, 0, { assignee_id: 99, assignee_name: '管理者' }), item(2)]));
    assert.equal($('#cl-item-edit-1 [name="content"]').value, '変更後の下書き');
    $('#cl-item-edit-1 [data-cl-cancel]').click();

    $('[data-cl-item-edit="2"]').click();
    $('#cl-item-edit-2 [name="content"]').value = '書きかけ';
    $('#cl-items-1 [name="content"]').value = '並列追加';
    submit($('#cl-items-1'));
    await tick();
    await sent[1].answer(lists([item(1, 0, { assignee_id: 99, assignee_name: '管理者' }), item(2)]));
    assert.equal($('#cl-item-edit-2 [name="content"]').value, '書きかけ');

    // A stale GET started before a mutation (fetchedAtVersion=0) must not overwrite newer saved state.
    const section = mount(lists([item(1)])) as { version: number };
    const fetchedAt = section.version;
    check(1);
    await tick();
    await sent[2].answer(lists([item(1, 1)]));
    const next = window.document.querySelector('#next') as El & Dom;
    mountIssueChecklists(next, window.document.querySelector('#next-add'), 'TASK-1', lists([item(1, 0)]), [], section, fetchedAt);
    assert.equal(next.querySelector('#cl-check-1')!.checked, true);
    next.innerHTML = '';
  });
});
