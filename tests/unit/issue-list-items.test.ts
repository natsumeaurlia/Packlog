import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Computed paths keep the root type check out of the client code, which has its own tsconfig with the DOM types.
const apiModulePath = '../../src/api.ts';
const issuesModulePath = '../../src/views/issues.ts';

describe('checklist items under an expanded issue in the list', () => {
  it('drops the overdue mark of its items once the issue is closed', async () => {
    const { window } = new JSDOM('');
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document, fetch: g.fetch, location: g.location, CSS: g.CSS };
    const parent = { id: 101, issue_key: 'DEMO-1', summary: '親課題', status_id: 1, priority_id: 3, is_closed: 0, child_count: 1 };
    const item = { id: 1, content: '資料を配る', checked: false, due_date: '2020-01-01', due_time: '' };
    Object.assign(globalThis, {
      window,
      document: window.document,
      location: { origin: 'https://tasklog.example.net', search: '' },
      CSS: { escape: (text: string) => text },
      fetch: async (path: string) =>
        Response.json(
          path.startsWith('/api/projects/DEMO/issues?')
            ? { total: 1, issues: [parent] }
            : { issue: parent, children: [], checklists: [{ id: 1, title: '準備', items: [item] }] }
        ),
    });
    const { state } = await import(apiModulePath);
    const prev = { meta: state.projectMeta, user: state.user };
    try {
      const { renderIssuesList } = await import(issuesModulePath);
      state.user = { id: 1, name: '管理者', role: 'admin' };
      state.projectMeta = {
        project: { id: 1, project_key: 'DEMO', name: 'デモ' },
        statuses: [{ id: 1, name: '未対応', color: '#E5484D' }],
        issueTypes: [],
        categories: [],
        milestones: [],
        members: [],
      };
      const container = window.document.createElement('div');
      window.document.body.append(container);
      await renderIssuesList(container, 'DEMO');
      const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
      const itemOverdue = () => container.querySelectorAll('.checklist-item-row .due-overdue').length;

      container.querySelector<InstanceType<typeof window.HTMLElement>>('[data-expand-parent]')!.click();
      await flush();
      assert.equal(itemOverdue(), 1);

      parent.is_closed = 1;
      container.querySelector<InstanceType<typeof window.HTMLElement>>('th button[data-sort]')!.click();
      await flush();
      assert.equal(itemOverdue(), 0);
    } finally {
      Object.assign(state, { projectMeta: prev.meta, user: prev.user });
      Object.assign(globalThis, saved);
    }
  });
});
