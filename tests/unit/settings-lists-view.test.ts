import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const viewModulePath = '../../src/views/settings-lists.ts';

const lists = [
  { label: 'status', html: 'statusTableHtml', key: 'statuses', edit: '[data-edit-status="1"]', form: '[data-status-edit-form]' },
  { label: 'category', html: 'categorySettingsHtml', key: 'categories', edit: '[data-edit-cat="1"]', form: '[data-cat-edit-form]' },
] as const;

describe('the status and category settings lists', () => {
  for (const list of lists) {
    it(`keeps the ${list.label} edit form and what was typed when the save is refused`, async () => {
      const { window } = new JSDOM('');
      const g = globalThis as Record<string, unknown>;
      const saved = { window: g.window, document: g.document, fetch: g.fetch, FormData: g.FormData };
      Object.assign(globalThis, {
        window,
        document: window.document,
        FormData: window.FormData,
        fetch: async () => Response.json({ error: { code: 'BAD_REQUEST', message: '名前を入力してください' } }, { status: 400 }),
      });
      try {
        const view = await import(viewModulePath);
        const rows = [{ id: 1, name: '未対応', color: '#E5484D', is_closed: 0 }];
        const container = window.document.createElement('div');
        container.innerHTML = view[list.html](rows);
        window.document.body.append(container);
        // As the settings page does, a refresh draws the list again from what is saved.
        view.bindSettingsLists(
          container,
          'TASK',
          { statuses: [], categories: [], [list.key]: rows },
          async () => void (container.innerHTML = view[list.html](rows))
        );

        container.querySelector<InstanceType<typeof window.HTMLElement>>(list.edit)!.click();
        const form = container.querySelector<InstanceType<typeof window.HTMLFormElement>>(list.form)!;
        form.querySelector<InstanceType<typeof window.HTMLInputElement>>('input[name="name"]')!.value = '  ';
        form.dispatchEvent(new window.Event('submit', { cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(container.querySelector<InstanceType<typeof window.HTMLInputElement>>(`${list.form} input[name="name"]`)?.value, '  ');
      } finally {
        Object.assign(globalThis, saved);
      }
    });
  }
});
