import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

// Computed paths keep the root type check out of the client code, which has its own tsconfig with the DOM types.
const markdownModulePath = '../../src/markdown.ts';
const diagramModulePath = '../../src/mermaid-diagram.ts';
const { renderMarkdown } = await import(markdownModulePath);

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
const purify = createDOMPurify(window);
const dom = { purify, document: window.document };
const BROWSER_GLOBALS = ['window', 'document', 'CSSStyleSheet', 'XMLSerializer', 'Image', 'DOMParser', 'SVGElement'] as const;

Object.assign(window.SVGElement.prototype, {
  getBBox: () => ({ x: 0, y: 0, width: 40, height: 20 }),
  getComputedTextLength: () => 40,
});

let diagramSvg: (svg: string) => { outerHTML: string };
let renderDiagram: (code: unknown) => Promise<void>;

beforeAll(async () => {
  for (const key of BROWSER_GLOBALS) Object.assign(globalThis, { [key]: window[key] });
  Object.assign(createDOMPurify, purify);
  ({ diagramSvg, renderDiagram } = await import(diagramModulePath));
});

afterAll(() => {
  for (const key of BROWSER_GLOBALS) Reflect.deleteProperty(globalThis, key);
  for (const key of Object.keys(purify)) Reflect.deleteProperty(createDOMPurify, key);
});

async function draw(source: string) {
  const host = window.document.createElement('div');
  const code = host.appendChild(window.document.createElement('pre')).appendChild(window.document.createElement('code'));
  code.textContent = source;
  await renderDiagram(code);
  const img = host.querySelector('img');
  return {
    host,
    img,
    svg: img ? decodeURIComponent(img.getAttribute('src')!.slice('data:image/svg+xml,'.length)) : null,
    error: host.querySelector('p')?.textContent ?? null,
  };
}

describe('Mermaid diagrams in Markdown', () => {
  it('marks a mermaid block for the page to draw, except where external images are not allowed', () => {
    const fence = '```mermaid\nflowchart LR\n  A --> B\n```';
    assert.equal(renderMarkdown(fence, { dom }), '<pre><code class="language-mermaid">flowchart LR\n  A --&gt; B\n</code></pre>\n');
    assert.equal(renderMarkdown(fence, { dom, allowExternalImages: false }), '<pre><code>flowchart LR\n  A --&gt; B\n</code></pre>\n');
  });

  it('keeps only SVG and filter elements in a drawn diagram, sized for an image', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" onload="alert(1)" hidden><script>alert(2)</script>' +
      '<filter id="f"><feGaussianBlur stdDeviation="1"/></filter>' +
      '<a href="javascript:alert(3)" download="x"><rect width="10" height="10" onclick="alert(4)"/></a>' +
      '<foreignObject><div><img src="x" onerror="alert(5)"></div></foreignObject><text>label</text></svg>';
    assert.equal(
      diagramSvg(svg).outerHTML,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" width="10" height="20">' +
        '<filter id="f"><feGaussianBlur stdDeviation="1"></feGaussianBlur></filter>' +
        '<a><rect width="10" height="10"></rect></a><text>label</text></svg>'
    );
  });

  it('draws SVG text labels into an <img> and strips foreignObject', async () => {
    const flow = await draw('flowchart LR\n  A[Hello] --> B[World]');
    assert.equal(flow.img?.className, 'mermaid-diagram');
    assert.equal(flow.img?.getAttribute('alt'), 'Mermaid の図');
    assert.ok(flow.svg?.includes('Hello') && flow.svg.includes('World'));
    assert.ok(!flow.svg?.includes('foreignObject'));

    const journey = await draw('journey\n  title Plan\n  section Day\n    Ship: 5: Team');
    assert.ok(journey.svg?.includes('Ship'));
    assert.ok(!journey.svg?.includes('foreignObject'));
  });

  it('ignores directives that set htmlLabels, themeCSS, fontFamily or default secure keys', async () => {
    const init = await draw(
      '%%{init: {"theme": "forest", "maxTextSize": 5, "htmlLabels": true, "flowchart": {"htmlLabels": true}, ' +
        '"themeCSS": ".node rect { fill: rgb(1, 2, 3); }", "fontFamily": "InjectedFont"}}%%\n' +
        'flowchart LR\n  A[DirectiveLabel]'
    );
    assert.equal(init.error, null);
    assert.ok(init.svg?.includes('#cde498'));
    assert.ok(init.svg?.includes('DirectiveLabel'));
    assert.ok(!init.svg?.includes('foreignObject'));
    assert.ok(!init.svg?.includes('rgb(1, 2, 3)'));
    assert.ok(!init.svg?.includes('InjectedFont'));

    const frontmatter = await draw(
      '---\nconfig:\n  theme: forest\n  htmlLabels: true\n  themeCSS: ".node rect { fill: rgb(4, 5, 6); }"\n  fontFamily: InjectedFrontFont\n---\n' +
        'flowchart LR\n  A[FrontLabel]'
    );
    assert.equal(frontmatter.error, null);
    assert.ok(frontmatter.svg?.includes('#cde498'));
    assert.ok(frontmatter.svg?.includes('FrontLabel'));
    assert.ok(!frontmatter.svg?.includes('rgb(4, 5, 6)'));
    assert.ok(!frontmatter.svg?.includes('InjectedFrontFont'));
  });

  it('does not draw class="mermaid" elements on window load', async () => {
    window.document.body.innerHTML = renderMarkdown('<div class="mermaid">flowchart LR\n  A --> B</div>', { dom });
    try {
      window.dispatchEvent(new window.Event('load'));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(window.document.body.innerHTML, '<div class="mermaid">flowchart LR\n  A --&gt; B</div>');
    } finally {
      window.document.body.innerHTML = '';
    }
  });

  it('refuses a diagram with no size of its own', async () => {
    assert.throws(() => diagramSvg('<svg xmlns="http://www.w3.org/2000/svg" width="100%"></svg>'), {
      message: '図に大きさがありません',
    });
    const info = await draw('info');
    assert.equal(info.img, null);
    assert.equal(info.error, 'Mermaid の図を表示できません: 図に大きさがありません');
  });

  it('keeps a block Mermaid cannot parse as code, followed by the reason', async () => {
    const broken = await draw('flowchart LR\n  A -->\n  ??? broken (((');
    assert.equal(
      broken.host.innerHTML,
      '<pre><code>flowchart LR\n  A --&gt;\n  ??? broken (((</code></pre><p class="text-sm text-muted">Mermaid の図を表示できません: Parse error on line 3:</p>'
    );
    assert.equal(window.document.body.innerHTML, '');
  });
});
