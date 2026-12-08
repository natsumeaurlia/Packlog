import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import DOMPurify from 'dompurify';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const ganttModulePath = '../../src/views/gantt.ts';
const repoRoot = resolve(import.meta.dir, '../..');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseTopLevelBlocks(css: string): { header: string; body: string }[] {
  const clean = stripCssComments(css);
  const blocks: { header: string; body: string }[] = [];
  let i = 0;

  while (i < clean.length) {
    const openIdx = clean.indexOf('{', i);
    if (openIdx === -1) break;
    const header = clean.slice(i, openIdx).trim().replace(/\s+/g, ' ');
    let depth = 1;
    let j = openIdx + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth++;
      else if (clean[j] === '}') depth--;
      j++;
    }
    blocks.push({ header, body: clean.slice(openIdx + 1, j - 1) });
    i = j;
  }

  return blocks;
}

/** Extract top-level CSS rule bodies (excluding nested @media blocks) matching an exact selector. */
function findTopLevelRuleBodies(css: string, selector: string): string[] {
  const bodies: string[] = [];
  for (const { header, body } of parseTopLevelBlocks(css)) {
    if (header.startsWith('@')) continue;
    const selectors = header.split(',').map((s) => s.trim());
    if (selectors.includes(selector)) bodies.push(body);
  }
  return bodies;
}

/** Extract the bodies of all top-level @media blocks matching the normalized condition string. */
function findMediaBlocks(css: string, condition: string): string[] {
  const normalizedTarget = condition.replace(/\s+/g, ' ').trim();
  return parseTopLevelBlocks(css)
    .filter((block) => block.header === normalizedTarget)
    .map((block) => block.body);
}

interface FakeElement {
  id?: string;
  dataset: Record<string, string>;
  innerHTML: string;
  onclick: ((e: unknown) => unknown) | null;
  onchange: ((e: unknown) => unknown) | null;
  onmousedown: ((e: unknown) => unknown) | null;
  querySelector: (selector: string) => FakeElement | null;
  querySelectorAll: (selector: string) => FakeElement[];
}

interface FakeGanttHarness {
  container: FakeElement;
  getHost: () => FakeElement;
  getRows: () => FakeElement[];
  getCloseButton: () => FakeElement | null;
}

function makeElement(id?: string, dataset: Record<string, string> = {}): FakeElement {
  return {
    id,
    dataset,
    innerHTML: '',
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function createFakeGanttContainer(): FakeGanttHarness {
  let html = '';
  let hostHtml = '';
  let closeBtn: FakeElement | null = null;
  let rows: FakeElement[] = [];

  const host: FakeElement = {
    id: 'gantt-sidepanel-host',
    dataset: {},
    get innerHTML() {
      return hostHtml;
    },
    set innerHTML(next: string) {
      hostHtml = next;
      closeBtn = next.includes('id="gantt-close-side"') ? makeElement('gantt-close-side') : null;
    },
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector(selector: string) {
      if (selector === '#gantt-close-side') return closeBtn;
      return null;
    },
    querySelectorAll: () => [],
  };

  const controlIds = new Set([
    '#g-toggle-filter',
    '#g-start-date',
    '#g-prev',
    '#g-next',
    '#g-today',
    '#g-scale',
    '#g-group',
    '#g-undated-btn',
  ]);
  const controls = new Map<string, FakeElement>();

  const container: FakeElement = {
    dataset: {},
    get innerHTML() {
      return html;
    },
    set innerHTML(next: string) {
      html = next;
      hostHtml = '';
      closeBtn = null;
      controls.clear();
      rows = [];
      for (const match of next.matchAll(/class="gantt-row[^"]*"\s+data-row-key="([^"]+)"/g)) {
        rows.push(makeElement(undefined, { rowKey: match[1] }));
      }
    },
    onclick: null,
    onchange: null,
    onmousedown: null,
    querySelector(selector: string) {
      if (selector === '#gantt-sidepanel-host') {
        return html.includes('id="gantt-sidepanel-host"') ? host : null;
      }
      if (controlIds.has(selector)) {
        let el = controls.get(selector);
        if (!el) {
          el = makeElement(selector.slice(1));
          controls.set(selector, el);
        }
        return el;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === '.gantt-row[data-row-key]') return rows;
      return [];
    },
  };

  return {
    container,
    getHost: () => host,
    getRows: () => rows,
    getCloseButton: () => closeBtn,
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushAsync(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for async UI update');
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 5));
  }
}

async function withTestBrowserShims(fetchImpl: (input: RequestInfo | URL) => Promise<Response>, run: () => Promise<void>): Promise<void> {
  const prevFetch = globalThis.fetch;
  const purifyRecord = DOMPurify as unknown as Record<string, unknown>;
  const prevSanitize = Object.getOwnPropertyDescriptor(purifyRecord, 'sanitize');

  globalThis.fetch = fetchImpl as typeof fetch;
  purifyRecord.sanitize = (dirty: string) => dirty;

  try {
    await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSanitize) {
      Object.defineProperty(purifyRecord, 'sanitize', prevSanitize);
    } else {
      delete purifyRecord.sanitize;
    }
  }
}

describe('Gantt sticky issue detail card CSS invariants', () => {
  const css = readFileSync(resolve(repoRoot, 'src/css/tasklog.css'), 'utf8');

  it('stretches .split-sidepanel-host across .issues-split-wrap and hides it when empty', () => {
    const hostRules = findTopLevelRuleBodies(css, '.split-sidepanel-host').join('\n');
    assert.match(hostRules, /align-self:\s*stretch\s*;/);
    assert.match(hostRules, /flex-shrink:\s*0\s*;/);

    const emptyRules = findTopLevelRuleBodies(css, '.split-sidepanel-host:empty').join('\n');
    assert.match(emptyRules, /display:\s*none\s*;/);
  });

  it('keeps .issue-slideover sticky with custom-property top/max-height and defines compact width', () => {
    const slideoverRules = findTopLevelRuleBodies(css, '.issue-slideover').join('\n');
    assert.match(slideoverRules, /position:\s*sticky\s*;/);
    assert.match(slideoverRules, /top:\s*calc\(var\(--global-header-h\)\s*\+\s*var\(--subheader-h\)\s*\+\s*14px\)\s*;/);
    assert.match(slideoverRules, /max-height:\s*calc\(100vh\s*-\s*var\(--global-header-h\)\s*-\s*var\(--subheader-h\)\s*-\s*28px\)\s*;/);
    assert.match(slideoverRules, /overflow-y:\s*auto\s*;/);

    const compactRules = findTopLevelRuleBodies(css, '.issue-slideover--compact').join('\n');
    assert.match(compactRules, /width:\s*380px\s*;/);
  });

  it('turns .split-sidepanel-host into a fixed drawer below 1280px so timeline width stays positive above it', () => {
    const breakpointPx = 1280;
    const mediaBody = findMediaBlocks(css, `@media (max-width: ${breakpointPx}px)`).join('\n');
    assert.ok(mediaBody.length > 0, `Expected an @media (max-width: ${breakpointPx}px) block for narrow viewports`);

    const mobileHostRules = findTopLevelRuleBodies(mediaBody, '.split-sidepanel-host').join('\n');
    assert.match(mobileHostRules, /position:\s*fixed\s*;/);
    assert.match(mobileHostRules, /max-width:\s*calc\(100vw\s*-\s*32px\)\s*;/);

    const mobileCardRules = findTopLevelRuleBodies(mediaBody, '.split-sidepanel-host .issue-slideover').join('\n');
    assert.match(mobileCardRules, /position:\s*static\s*;/);

    const pxVal = (text: string, pattern: RegExp, label: string): number => {
      const m = text.match(pattern);
      assert.ok(m, `Expected ${label} in CSS`);
      return Number(m[1]);
    };
    const rootRules = findTopLevelRuleBodies(css, ':root').join('\n');
    const sidebarW = pxVal(rootRules, /--sidebar-w:\s*(\d+)px\s*;/, '--sidebar-w');
    const pageContentRules = findTopLevelRuleBodies(css, '.page-content').join('\n');
    const pagePadX = pxVal(pageContentRules, /padding:\s*\d+px\s+(\d+)px/, '.page-content horizontal padding') * 2;
    const splitGap = pxVal(findTopLevelRuleBodies(css, '.issues-split-wrap').join('\n'), /gap:\s*(\d+)px\s*;/, '.issues-split-wrap gap');
    const compactW = pxVal(findTopLevelRuleBodies(css, '.issue-slideover--compact').join('\n'), /width:\s*(\d+)px\s*;/, 'compact width');
    const ganttLeftW = pxVal(findTopLevelRuleBodies(css, '.gantt-left').join('\n'), /width:\s*(\d+)px\s*;/, '.gantt-left width');

    const minInlineTimelineWidth = breakpointPx + 1 - (sidebarW + pagePadX + splitGap + compactW + ganttLeftW);
    assert.ok(minInlineTimelineWidth > 0, `Expected positive .gantt-right width above ${breakpointPx}px, got ${minInlineTimelineWidth}px`);
  });

  it('keeps every layout ancestor of .issues-split-wrap free of sticky-breaking overflow or transform rules', () => {
    const ancestors = ['html', 'body', '.app-shell', '.workspace-body', '.main-column', '.page-content', '.issues-split-wrap'];
    for (const selector of ancestors) {
      const body = findTopLevelRuleBodies(css, selector).join('\n');
      assert.doesNotMatch(
        body,
        /\boverflow(?:-[xy])?:\s*(?:hidden|auto|scroll)\b/,
        `${selector} must not set scrolling/clipping overflow that breaks position: sticky`
      );
      assert.doesNotMatch(body, /\b(?:transform|contain|perspective):/, `${selector} must not create a sticky/fixed containing block`);
    }
  });
});

describe('Gantt view markup and row click behavior', () => {
  const ganttSource = readFileSync(resolve(repoRoot, 'src/views/gantt.ts'), 'utf8');

  it('renders .split-sidepanel-host on #gantt-sidepanel-host and contains zero inline event handler attributes', () => {
    assert.match(ganttSource, /id="gantt-sidepanel-host"\s+class="split-sidepanel-host"/);
    assert.doesNotMatch(ganttSource, /\bon[a-z]+\s*=\s*["']/i);
    assert.doesNotMatch(ganttSource, /style="width:380px;"/);
  });

  it('opens the compact sidepanel on row click, closes cleanly, and leaves anchor link clicks alone', async () => {
    const ganttIssues = [
      {
        issue_key: 'DEMO-1',
        summary: 'Sticky card verification issue',
        start_date: '2026-12-01',
        due_date: '2026-12-10',
        status_name: '処理中',
        status_color: '#4488C5',
        assignee_name: 'Alice',
        assignee_color: '#4655C4',
        is_closed: 0,
        child_count: 0,
        parent_issue_id: null,
      },
      {
        issue_key: 'DEMO-2',
        summary: 'Second gantt issue',
        start_date: '2026-12-02',
        due_date: '2026-12-12',
        status_name: '未対応',
        status_color: '#E5484D',
        assignee_name: 'Bob',
        assignee_color: '#2C9A7A',
        is_closed: 0,
        child_count: 0,
        parent_issue_id: null,
      },
    ];

    const issueFetchCalls: string[] = [];
    let releaseFirstIssue: (() => void) | null = null;
    let holdNextIssueRequest = false;

    const fakeFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/gantt')) {
        return jsonResponse({ issues: ganttIssues, undatedIssues: [], undatedCount: 0, milestones: [], truncated: false });
      }
      if (url.startsWith('/api/issues/')) {
        issueFetchCalls.push(url);
        const key = decodeURIComponent(url.slice('/api/issues/'.length));
        if (holdNextIssueRequest) {
          holdNextIssueRequest = false;
          await new Promise<void>((resolvePromise) => {
            releaseFirstIssue = resolvePromise;
          });
        }
        const issue = ganttIssues.find((it) => it.issue_key === key);
        return jsonResponse({
          issue: {
            ...issue,
            description: `Details for ${key}`,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await withTestBrowserShims(fakeFetch, async () => {
      const { renderGantt } = await import(ganttModulePath);
      const harness = createFakeGanttContainer();

      await renderGantt(harness.container, 'DEMO');

      assert.match(harness.container.innerHTML, /<div id="gantt-sidepanel-host" class="split-sidepanel-host"><\/div>/);
      assert.doesNotMatch(harness.container.innerHTML, /\bonclick=/i);
      assert.equal(harness.getHost().innerHTML, '');

      const rows = harness.getRows();
      assert.equal(rows.length, 2);
      const firstRow = rows[0];
      assert.equal(firstRow.dataset.rowKey, 'DEMO-1');
      assert.ok(firstRow.onclick, 'Expected row click handler to be attached');

      // Clicking the anchor link inside a row must not open the sidepanel or hijack navigation.
      firstRow.onclick({ target: { closest: (sel: string) => (sel === 'a' ? {} : null) } });
      await flushAsync();
      assert.equal(issueFetchCalls.length, 0);
      assert.equal(harness.getHost().innerHTML, '');

      // Clicking outside the anchor opens the compact sidepanel for the row's issue.
      firstRow.onclick({ target: { closest: () => null } });
      await waitFor(() => harness.getHost().innerHTML.includes('DEMO-1'));
      assert.deepEqual(issueFetchCalls, ['/api/issues/DEMO-1']);
      assert.match(harness.getHost().innerHTML, /class="issue-slideover issue-slideover--compact"/);
      assert.match(harness.getHost().innerHTML, /DEMO-1/);
      assert.match(harness.getHost().innerHTML, /Sticky card verification issue/);
      assert.doesNotMatch(harness.getHost().innerHTML, /style="width:380px;"/);

      // Clicking the close button clears the host so :empty hides it cleanly.
      const closeBtn = harness.getCloseButton();
      assert.ok(closeBtn?.onclick, 'Expected close button click handler to be attached');
      closeBtn.onclick({});
      assert.equal(harness.getHost().innerHTML, '');

      // A slow sidepanel request must not overwrite a newer selection or reopen after close.
      holdNextIssueRequest = true;
      firstRow.onclick({ target: { closest: () => null } });
      assert.match(harness.getHost().innerHTML, /class="issue-slideover issue-slideover--compact"/);
      rows[1].onclick!({ target: { closest: () => null } });
      await waitFor(() => harness.getHost().innerHTML.includes('DEMO-2'));
      assert.match(harness.getHost().innerHTML, /DEMO-2/);

      assert.ok(releaseFirstIssue, 'Expected first issue fetch to be pending');
      releaseFirstIssue();
      await flushAsync();
      assert.match(harness.getHost().innerHTML, /DEMO-2/);
      assert.doesNotMatch(harness.getHost().innerHTML, /DEMO-1/);
    });
  });
});
