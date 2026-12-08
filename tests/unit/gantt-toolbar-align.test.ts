import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findTopLevelRuleBodies } from '../helpers/css-rules.ts';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const apiModulePath = '../../src/api.ts';
const ganttModulePath = '../../src/views/gantt.ts';
const repoRoot = resolve(import.meta.dir, '../..');

interface StubElement {
  id?: string;
  innerHTML: string;
  onclick: ((e: unknown) => unknown) | null;
  onchange: ((e: unknown) => unknown) | null;
  onmousedown: ((e: unknown) => unknown) | null;
  querySelector: (selector: string) => StubElement | null;
  querySelectorAll: (selector: string) => StubElement[];
}

function createRenderContainer(): { container: StubElement; getControl: (selector: string) => StubElement | null } {
  let html = '';
  const controls = new Map<string, StubElement>();

  const container: StubElement = {
    get innerHTML() {
      return html;
    },
    set innerHTML(next: string) {
      html = next;
      controls.clear();
    },
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector(selector: string) {
      if (!selector.startsWith('#')) return null;
      const id = selector.slice(1);
      if (!html.includes(`id="${id}"`)) return null;
      let el = controls.get(selector);
      if (!el) {
        el = {
          id,
          innerHTML: '',
          onclick: null,
          onchange: null,
          onmousedown: null,
          querySelector: () => null,
          querySelectorAll: () => [],
        };
        controls.set(selector, el);
      }
      return el;
    },
    querySelectorAll: () => [],
  };

  return {
    container,
    getControl: (selector: string) => controls.get(selector) ?? null,
  };
}

function extractDivBlock(html: string, className: string): string {
  const marker = `<div class="${className}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Expected ${marker} in rendered HTML`);

  let depth = 0;
  let pos = start;
  const tagPattern = /<\/?div\b[^>]*>/g;
  tagPattern.lastIndex = start;
  for (let match = tagPattern.exec(html); match !== null; match = tagPattern.exec(html)) {
    if (match[0].startsWith('</div')) depth--;
    else depth++;
    pos = match.index + match[0].length;
    if (depth === 0) break;
  }
  return html.slice(start, pos);
}

describe('Flex alignment utilities and Gantt toolbar CSS invariants', () => {
  const css = readFileSync(resolve(repoRoot, 'src/css/tasklog.css'), 'utf8');

  it('defines the .items-start, .items-end, and .justify-end flex utilities', () => {
    assert.match(findTopLevelRuleBodies(css, '.items-start').join('\n'), /align-items:\s*flex-start\s*;/);
    assert.match(findTopLevelRuleBodies(css, '.items-end').join('\n'), /align-items:\s*flex-end\s*;/);
    assert.match(findTopLevelRuleBodies(css, '.justify-end').join('\n'), /justify-content:\s*flex-end\s*;/);
  });

  it('bottom-aligns the Gantt toolbar and gives every toolbar control a uniform 32px height', () => {
    const toolbar = findTopLevelRuleBodies(css, '.gantt-toolbar').join('\n');
    assert.match(toolbar, /display:\s*flex\s*;/);
    assert.match(toolbar, /justify-content:\s*space-between\s*;/);
    assert.match(toolbar, /align-items:\s*flex-end\s*;/);
    assert.match(toolbar, /flex-wrap:\s*wrap\s*;/);

    const controls = findTopLevelRuleBodies(css, '.gantt-toolbar-controls').join('\n');
    assert.match(controls, /display:\s*flex\s*;/);
    assert.match(controls, /align-items:\s*flex-end\s*;/);
    assert.match(controls, /flex-wrap:\s*wrap\s*;/);

    const actions = findTopLevelRuleBodies(css, '.gantt-toolbar-actions').join('\n');
    assert.match(actions, /display:\s*flex\s*;/);
    assert.match(actions, /align-items:\s*flex-end\s*;/);

    const uniformControlSelectors = [
      '.gantt-toolbar-controls .form-control',
      '.gantt-toolbar-controls .btn',
      '.gantt-toolbar-actions .btn-pill',
    ];
    for (const selector of uniformControlSelectors) {
      const rules = findTopLevelRuleBodies(css, selector).join('\n');
      assert.match(rules, /height:\s*32px\s*;/, `${selector} must enforce 32px control height`);
      assert.match(rules, /box-sizing:\s*border-box\s*;/, `${selector} must use border-box sizing`);
    }

    const formControlRules = findTopLevelRuleBodies(css, '.gantt-toolbar-controls .form-control').join('\n');
    assert.match(formControlRules, /display:\s*block\s*;/);
    const selectRules = findTopLevelRuleBodies(css, '.gantt-toolbar-controls select.form-control').join('\n');
    assert.match(selectRules, /padding-right:\s*32px\s*;/);

    const filterFieldControl = findTopLevelRuleBodies(css, '.filter-field > .form-control').join('\n');
    assert.match(filterFieldControl, /display:\s*block\s*;/);
    const assigneeControl = findTopLevelRuleBodies(css, '.assignee-filter-wrap > .form-control').join('\n');
    assert.match(assigneeControl, /flex:\s*1\s*;/);
    assert.match(assigneeControl, /min-width:\s*0\s*;/);
  });
});

describe('Gantt toolbar rendered markup', () => {
  it('renders semantic toolbar classes without inline styles and toggles filters via hidden attribute', async () => {
    const prevFetch = globalThis.fetch;
    const { state } = await import(apiModulePath);
    const prevMeta = state.projectMeta;

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          issues: [
            {
              issue_key: 'DEMO-1',
              summary: 'Toolbar alignment task',
              start_date: '2026-12-01',
              due_date: '2026-12-05',
              status_name: '未対応',
              status_color: '#E5484D',
              assignee_name: 'Alice',
              assignee_color: '#4655C4',
              is_closed: 0,
              child_count: 0,
              parent_issue_id: null,
            },
          ],
          undatedIssues: [],
          undatedCount: 2,
          milestones: [],
          truncated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as unknown as typeof fetch;

    state.projectMeta = {
      issueTypes: [{ id: 1, name: 'タスク' }],
      categories: [{ id: 1, name: 'フロントエンド' }],
      milestones: [{ id: 1, name: 'v1.0' }],
      members: [{ id: 1, name: 'Alice' }],
    };

    try {
      const { renderGantt } = await import(ganttModulePath);
      const { container, getControl } = createRenderContainer();

      await renderGantt(container, 'DEMO');

      const filterGridHtml = extractDivBlock(container.innerHTML, 'issues-filter-grid mb-2');
      assert.doesNotMatch(filterGridHtml, /\bstyle=/i);

      const toolbarHtml = extractDivBlock(container.innerHTML, 'gantt-toolbar');
      assert.match(toolbarHtml, /class="gantt-toolbar-controls"/);
      assert.match(toolbarHtml, /class="gantt-toolbar-actions"/);
      assert.match(toolbarHtml, /class="form-control gantt-date-input"[^>]*id="g-start-date"/);
      assert.match(toolbarHtml, /class="btn btn-sm gantt-today-btn"[^>]*id="g-today"/);
      assert.match(toolbarHtml, /class="gantt-nav-group"/);
      assert.match(toolbarHtml, /class="btn gantt-nav-btn"[^>]*id="g-prev"/);
      assert.match(toolbarHtml, /class="btn gantt-nav-btn"[^>]*id="g-next"/);
      assert.match(toolbarHtml, /class="form-control gantt-scale-select"[^>]*id="g-scale"/);
      assert.match(toolbarHtml, /class="form-control gantt-group-select"[^>]*id="g-group"/);
      assert.match(toolbarHtml, /class="btn-pill"[^>]*id="g-undated-btn"/);
      assert.doesNotMatch(toolbarHtml, /\bstyle=/i);

      // Toggling the filter section hides it via the native hidden attribute instead of inline display:none.
      assert.match(container.innerHTML, /<div class="mb-3">/);
      const toggleBtn = getControl('#g-toggle-filter');
      assert.ok(toggleBtn?.onclick, 'Expected filter toggle button handler');
      toggleBtn.onclick({});
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 10));
      assert.match(container.innerHTML, /<div class="mb-3" hidden>/);
    } finally {
      globalThis.fetch = prevFetch;
      state.projectMeta = prevMeta;
    }
  });
});
