import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import DOMPurify from 'dompurify';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const documentsModulePath = '../../src/views/documents.ts';
const markdownModulePath = '../../src/markdown.ts';

class FakeClassList {
  private readonly tokens = new Set<string>();

  add(...names: string[]) {
    for (const name of names) this.tokens.add(name);
  }

  remove(...names: string[]) {
    for (const name of names) this.tokens.delete(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

interface FocusTracker {
  active: FakeElement | null;
}

class FakeElement extends EventTarget {
  readonly tagName: string;
  id = '';
  hidden = false;
  innerHTML = '';
  textContent = '';
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly classList = new FakeClassList();
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  onclick: ((ev: Event) => unknown) | null = null;
  private readonly attrs = new Map<string, string>();
  private readonly focusTracker: FocusTracker;

  constructor(tagName: string, focusTracker: FocusTracker) {
    super();
    this.tagName = tagName.toUpperCase();
    this.focusTracker = focusTracker;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  focus(): void {
    this.focusTracker.active = this;
  }

  click(): void {
    this.focus();
    const ev = new Event('click', { bubbles: true, cancelable: true });
    this.onclick?.(ev);
    this.dispatchEvent(ev);
  }

  override dispatchEvent(event: Event): boolean {
    const chain = ancestorChain(this);
    if (!event.bubbles) {
      for (const node of chain) {
        if (node !== this) {
          EventTarget.prototype.dispatchEvent.call(node, event);
        }
      }
      return EventTarget.prototype.dispatchEvent.call(this, event);
    }
    let keepGoing = true;
    for (let i = chain.length - 1; i >= 0; i--) {
      const ok = EventTarget.prototype.dispatchEvent.call(chain[i], event);
      keepGoing = keepGoing && ok;
      if (event.cancelBubble) break;
    }
    return keepGoing;
  }

  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null;
  }

  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    const matches: T[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) matches.push(child as T);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

function ancestorChain(start: FakeElement): FakeElement[] {
  const chain: FakeElement[] = [];
  for (let cur: FakeElement | null = start; cur; cur = cur.parentElement) {
    chain.unshift(cur);
  }
  return chain;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector === '[data-md-act]') return typeof el.dataset.mdAct === 'string';
  return false;
}

function makeKeyEvent(props: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): Event & {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  keyCode: number;
} {
  const ev = new Event('keydown', { bubbles: true, cancelable: true }) as Event & {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    repeat: boolean;
    isComposing: boolean;
    keyCode: number;
  };
  Object.defineProperties(ev, {
    key: { value: props.key, configurable: true },
    metaKey: { value: props.metaKey ?? false, configurable: true },
    ctrlKey: { value: props.ctrlKey ?? false, configurable: true },
    shiftKey: { value: props.shiftKey ?? false, configurable: true },
    altKey: { value: props.altKey ?? false, configurable: true },
    repeat: { value: props.repeat ?? false, configurable: true },
    isComposing: { value: props.isComposing ?? false, configurable: true },
    keyCode: { value: props.keyCode ?? 0, configurable: true },
  });
  return ev;
}

function createDocumentEditorHarness(initial: { icon?: string; title?: string; content?: string } = {}) {
  const focusTracker: FocusTracker = { active: null };
  const form = new FakeElement('form', focusTracker);
  form.id = 'doc-edit-form';

  const switchBtn = new FakeElement('button', focusTracker);
  switchBtn.id = 'doc-preview-switch';
  switchBtn.setAttribute('role', 'switch');
  switchBtn.setAttribute('aria-checked', 'false');

  const editPane = new FakeElement('div', focusTracker);
  editPane.id = 'doc-edit-pane';

  const iconSelect = new FakeElement('select', focusTracker);
  iconSelect.id = 'doc-icon-select';
  iconSelect.value = initial.icon ?? 'file';

  const titleInput = new FakeElement('input', focusTracker);
  titleInput.id = 'doc-title-input';
  titleInput.value = initial.title ?? '設計ドキュメント';

  const textarea = new FakeElement('textarea', focusTracker);
  textarea.id = 'doc-content-ta';
  textarea.value = initial.content ?? '# 初期見出し\n\n本文です。';

  const previewBox = new FakeElement('article', focusTracker);
  previewBox.id = 'doc-preview-box';
  previewBox.hidden = true;

  editPane.appendChild(iconSelect);
  editPane.appendChild(titleInput);
  editPane.appendChild(textarea);
  form.appendChild(switchBtn);
  form.appendChild(editPane);
  form.appendChild(previewBox);

  return { focusTracker, form, switchBtn, editPane, iconSelect, titleInput, textarea, previewBox };
}

function createToolbarHarness(prefix: string, includePreviewButton: boolean) {
  const focusTracker: FocusTracker = { active: null };
  const root = new FakeElement('div', focusTracker);
  const ta = new FakeElement('textarea', focusTracker);
  const preview = new FakeElement('div', focusTracker);
  preview.style.display = 'none';
  const boldBtn = new FakeElement('button', focusTracker);
  boldBtn.dataset.mdAct = 'bold';
  root.appendChild(ta);
  root.appendChild(preview);
  root.appendChild(boldBtn);

  let toggleBtn: FakeElement | null = null;
  if (includePreviewButton) {
    toggleBtn = new FakeElement('button', focusTracker);
    toggleBtn.id = `${prefix}-toggle-preview`;
    toggleBtn.textContent = 'プレビュー';
    root.appendChild(toggleBtn);
  }
  return { root, ta, preview, boldBtn, toggleBtn };
}

let sanitizeCallCount = 0;
let originalSanitizeDescriptor: PropertyDescriptor | undefined;
let patchedDomPurify = false;

beforeAll(() => {
  const purifyObj = DOMPurify as unknown as Record<string, unknown>;
  if (typeof purifyObj.sanitize !== 'function') {
    originalSanitizeDescriptor = Object.getOwnPropertyDescriptor(purifyObj, 'sanitize');
    purifyObj.sanitize = (dirty: string) => {
      sanitizeCallCount++;
      return dirty;
    };
    patchedDomPurify = true;
  }
});

afterAll(() => {
  if (!patchedDomPurify) return;
  const purifyObj = DOMPurify as unknown as Record<string, unknown>;
  if (originalSanitizeDescriptor) {
    Object.defineProperty(purifyObj, 'sanitize', originalSanitizeDescriptor);
  } else {
    delete purifyObj.sanitize;
  }
});

describe('document editor Zenn-style preview toggle switch', () => {
  it('renders an accessible switch with role="switch", aria-checked="false", edit/preview icons, and clean markup', async () => {
    const { renderDocumentPreviewSwitchHtml, renderDocumentEditFormHtml } = await import(documentsModulePath);
    const switchHtml: string = renderDocumentPreviewSwitchHtml();

    assert.match(switchHtml, /role="switch"/);
    assert.match(switchHtml, /aria-checked="false"/);
    assert.match(switchHtml, /id="doc-preview-switch"/);
    assert.match(switchHtml, /is-edit[\s\S]*?<svg/);
    assert.match(switchHtml, /is-preview[\s\S]*?<svg/);
    assert.match(switchHtml, /プレビュー/);
    assert.doesNotMatch(switchHtml, /\son[a-z]+\s*=/i);
    assert.doesNotMatch(switchHtml, /\sstyle\s*=/i);

    const formHtml: string = renderDocumentEditFormHtml({
      initial: { icon: 'docs', title: '仕様書', content: '# 見出し' },
      restoredDraft: null,
      serverChangedSinceDraft: false,
    });
    assert.match(formHtml, /id="doc-preview-switch"/);
    assert.match(formHtml, /id="doc-preview-box"[^>]*hidden/);
    assert.doesNotMatch(formHtml, /id="doc-toggle-preview"/);
    assert.match(formHtml, /data-md-act="bold"/);
    assert.match(formHtml, /data-md-act="toggle"/);
    assert.doesNotMatch(formHtml, /\son[a-z]+\s*=/i);

    // Ensure documents.ts stays free of inline event handlers and keeps only --doc-depth inline CSS var.
    const docSource = readFileSync(resolve(import.meta.dir, '../../src/views/documents.ts'), 'utf8');
    assert.doesNotMatch(docSource, /\son[a-z]+\s*=\s*["']/i);
    const inlineStyles = [...docSource.matchAll(/style="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(inlineStyles, ['--doc-depth:${depth}']);
  });

  it('toggles preview ON on click, renders live Markdown with title/icon/unsaved edits, refreshes on async textarea input, and restores edit mode without data loss', async () => {
    const { bindDocumentPreviewSwitch } = await import(documentsModulePath);
    const h = createDocumentEditorHarness({
      icon: 'file',
      title: '初期タイトル',
      content: '初期本文',
    });

    const ctrl = bindDocumentPreviewSwitch({
      form: h.form,
      switchBtn: h.switchBtn,
      editPane: h.editPane,
      previewBox: h.previewBox,
      textarea: h.textarea,
      titleInput: h.titleInput,
      iconSelect: h.iconSelect,
    });

    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(h.editPane.hidden, false);
    assert.equal(h.previewBox.hidden, true);

    // Simulate unsaved edits before toggling preview.
    const unsavedContent = [
      '# ライブプレビュー見出し',
      '',
      '**未保存の太字テキスト** と ![図解](/api/attachments/42/download)',
      '',
      ':::details 補足事項',
      '折りたたみ内の **詳細**',
      ':::',
    ].join('\n');
    h.iconSelect.value = 'git';
    h.titleInput.value = '未保存タイトル <script>alert(1)</script>';
    h.textarea.value = unsavedContent;

    const beforeSanitize = sanitizeCallCount;
    h.switchBtn.click();

    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'true');
    assert.equal(h.form.classList.contains('is-preview'), true);
    assert.equal(h.editPane.hidden, true);
    assert.equal(h.previewBox.hidden, false);
    assert.ok(sanitizeCallCount > beforeSanitize);
    assert.match(h.previewBox.innerHTML, /<h2 class="doc-preview-title">未保存タイトル &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h2>/);
    assert.equal(h.previewBox.innerHTML.toLowerCase().includes('<script'), false);
    assert.match(h.previewBox.innerHTML, /<span class="icon-inline doc-preview-icon"><svg/);
    assert.match(h.previewBox.innerHTML, /<h1>ライブプレビュー見出し<\/h1>/);
    assert.match(h.previewBox.innerHTML, /<strong>未保存の太字テキスト<\/strong>/);
    assert.match(h.previewBox.innerHTML, /<img[^>]+src="\/api\/attachments\/42\/download"/);
    assert.match(h.previewBox.innerHTML, /<details class="fold-toggle"><summary>補足事項<\/summary>/);

    // Async upload inserting Markdown into textarea while preview is active refreshes previewBox.
    const withUploadedImage = `${unsavedContent}\n![uploaded.png](/api/attachments/99/download)\n`;
    h.textarea.value = withUploadedImage;
    h.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    assert.match(h.previewBox.innerHTML, /<img[^>]+src="\/api\/attachments\/99\/download"/);

    // Clicking again returns to edit mode and preserves all unsaved values intact.
    h.switchBtn.click();

    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(h.form.classList.contains('is-preview'), false);
    assert.equal(h.editPane.hidden, false);
    assert.equal(h.previewBox.hidden, true);
    assert.equal(h.previewBox.innerHTML, '');
    assert.equal(h.textarea.value, withUploadedImage);
    assert.equal(h.titleInput.value, '未保存タイトル <script>alert(1)</script>');
    assert.equal(h.iconSelect.value, 'git');

    // Blank title and whitespace-only content render friendly fallback labels.
    h.titleInput.value = '   ';
    h.textarea.value = '   \n  ';
    h.switchBtn.click();
    assert.match(h.previewBox.innerHTML, /無題のドキュメント/);
    assert.match(h.previewBox.innerHTML, /（内容なし）/);

    // Disposing removes the textarea input listener so previewBox is no longer mutated.
    const snapshotHtml = h.previewBox.innerHTML;
    ctrl.dispose();
    h.textarea.value = '# 破棄後の更新';
    h.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    assert.equal(h.previewBox.innerHTML, snapshotHtml);
  });

  it('toggles preview cleanly via Cmd/Ctrl + Shift + P while focused inside the editor and ignores IME or unrelated keys', async () => {
    const { bindDocumentPreviewSwitch } = await import(documentsModulePath);
    const h = createDocumentEditorHarness({
      title: 'ショートカット確認',
      content: '## キーボードテスト',
    });

    const ctrl = bindDocumentPreviewSwitch({
      form: h.form,
      switchBtn: h.switchBtn,
      editPane: h.editPane,
      previewBox: h.previewBox,
      textarea: h.textarea,
      titleInput: h.titleInput,
      iconSelect: h.iconSelect,
    });

    // Unrelated shortcuts must not trigger preview.
    const plainCmdP = makeKeyEvent({ key: 'p', metaKey: true, shiftKey: false });
    h.textarea.dispatchEvent(plainCmdP);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(plainCmdP.defaultPrevented, false);

    const altCmdShiftP = makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true, altKey: true });
    h.textarea.dispatchEvent(altCmdShiftP);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(altCmdShiftP.defaultPrevented, false);

    const repeatCmdShiftP = makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true, repeat: true });
    h.textarea.dispatchEvent(repeatCmdShiftP);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(repeatCmdShiftP.defaultPrevented, false);

    const composingShortcut = makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true, isComposing: true, keyCode: 229 });
    h.textarea.dispatchEvent(composingShortcut);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(composingShortcut.defaultPrevented, false);

    // Cmd + Shift + P from textarea enters preview and moves focus to switch inside the form.
    h.textarea.focus();
    const cmdToggleOn = makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true });
    h.textarea.dispatchEvent(cmdToggleOn);
    assert.equal(cmdToggleOn.defaultPrevented, true);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'true');
    assert.equal(h.editPane.hidden, true);
    assert.equal(h.focusTracker.active, h.switchBtn);
    assert.match(h.previewBox.innerHTML, /<h2>キーボードテスト<\/h2>/);

    // Ctrl + Shift + P from the focused switch returns to edit mode and restores focus to textarea.
    const ctrlToggleOff = makeKeyEvent({ key: 'p', ctrlKey: true, shiftKey: true });
    h.switchBtn.dispatchEvent(ctrlToggleOff);
    assert.equal(ctrlToggleOff.defaultPrevented, true);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(h.editPane.hidden, false);
    assert.equal(h.textarea.value, '## キーボードテスト');
    assert.equal(h.focusTracker.active, h.textarea);

    // Invalid form control while in preview mode exits preview so validation can focus the field.
    h.switchBtn.click();
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'true');
    h.titleInput.dispatchEvent(new Event('invalid', { bubbles: false, cancelable: true }));
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(h.editPane.hidden, false);

    // Disposing removes listeners cleanly.
    ctrl.dispose();
    h.switchBtn.click();
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    const afterDispose = makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true });
    h.textarea.dispatchEvent(afterDispose);
    assert.equal(h.switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(afterDispose.defaultPrevented, false);
  });
});

describe('markdown toolbar showPreviewButton option across editors', () => {
  it('keeps bottom preview button enabled by default for wiki, issue, and comment editors while allowing doc to hide it', async () => {
    const { renderMarkdownToolbarHtml, bindMarkdownToolbar } = await import(markdownModulePath);

    const wikiHtml: string = renderMarkdownToolbarHtml('wiki', { mention: false });
    assert.match(wikiHtml, /id="wiki-toggle-preview"/);
    assert.doesNotMatch(wikiHtml, /data-md-act="mention"/);

    const issueHtml: string = renderMarkdownToolbarHtml('issue');
    assert.match(issueHtml, /id="issue-toggle-preview"/);
    assert.match(issueHtml, /data-md-act="mention"/);

    const commentHtml: string = renderMarkdownToolbarHtml('cm');
    assert.match(commentHtml, /id="cm-toggle-preview"/);
    assert.match(commentHtml, /data-md-act="mention"/);

    const docHtml: string = renderMarkdownToolbarHtml('doc', { mention: false, showPreviewButton: false });
    assert.doesNotMatch(docHtml, /id="doc-toggle-preview"/);
    assert.doesNotMatch(docHtml, /data-md-act="mention"/);
    assert.match(docHtml, /data-md-act="bold"/);
    assert.match(docHtml, /data-md-act="image"/);
    assert.match(docHtml, /data-md-act="toggle"/);

    // Verify wiki, issue, and comment editors still toggle preview via their toolbar button.
    for (const prefix of ['wiki', 'issue', 'cm']) {
      const editor = createToolbarHarness(prefix, true);
      editor.ta.value = `**${prefix} preview**`;
      bindMarkdownToolbar(editor.root, editor.ta, editor.preview, prefix, [], { projectKey: 'TASK' });

      editor.toggleBtn!.click();
      assert.equal(editor.ta.style.display, 'none');
      assert.equal(editor.preview.style.display, 'block');
      assert.equal(editor.toggleBtn!.textContent, '編集に戻る');
      assert.match(editor.preview.innerHTML, new RegExp(`<strong>${prefix} preview</strong>`));

      editor.toggleBtn!.click();
      assert.equal(editor.ta.style.display, 'block');
      assert.equal(editor.preview.style.display, 'none');
      assert.equal(editor.toggleBtn!.textContent, 'プレビュー');
      assert.equal(editor.ta.value, `**${prefix} preview**`);
    }

    // Verify document editor toolbar works cleanly without a bottom preview button.
    const docEditor = createToolbarHarness('doc', false);
    docEditor.ta.value = 'hello';
    docEditor.ta.selectionStart = 0;
    docEditor.ta.selectionEnd = 5;
    bindMarkdownToolbar(docEditor.root, docEditor.ta, null, 'doc', [], { projectKey: 'TASK' });
    docEditor.boldBtn.click();
    assert.equal(docEditor.ta.value, '**hello**');
  });
});
