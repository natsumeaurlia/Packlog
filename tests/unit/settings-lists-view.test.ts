import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const viewModulePath = '../../src/views/settings-lists.ts';

describe('the status settings list', () => {
  it('keeps the edit form and what was typed when the save is refused', async () => {
    const { window } = new JSDOM('');
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document, fetch: g.fetch, FormData: g.FormData };
    Object.assign(globalThis, {
      window,
      document: window.document,
      FormData: window.FormData,
      fetch: async () => Response.json({ error: { code: 'BAD_REQUEST', message: '状態名を入力してください' } }, { status: 400 }),
    });
    try {
      const { statusTableHtml, bindSettingsLists } = await import(viewModulePath);
      const statuses = [{ id: 1, name: '未対応', color: '#E5484D', is_closed: 0 }];
      const container = window.document.createElement('div');
      container.innerHTML = statusTableHtml(statuses);
      window.document.body.append(container);
      // As the settings page does, a refresh draws the list again from what is saved.
      bindSettingsLists(
        container,
        'TASK',
        { statuses, categories: [] },
        async () => void (container.innerHTML = statusTableHtml(statuses))
      );

      container.querySelector<InstanceType<typeof window.HTMLElement>>('[data-edit-status="1"]')!.click();
      const form = container.querySelector<InstanceType<typeof window.HTMLFormElement>>('[data-status-edit-form]')!;
      form.querySelector<InstanceType<typeof window.HTMLInputElement>>('input[name="name"]')!.value = '  ';
      form.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(
        container.querySelector<InstanceType<typeof window.HTMLInputElement>>('[data-status-edit-form] input[name="name"]')?.value,
        '  '
      );
    } finally {
      Object.assign(globalThis, saved);
    }
  });
});
