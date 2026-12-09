import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

// Computed paths keep the root type check out of the client code, which has its own tsconfig with the DOM types.
const markdownModulePath = '../../src/markdown.ts';
const diagramModulePath = '../../src/mermaid-diagram.ts';
const { renderMarkdown } = await import(markdownModulePath);
const { diagramSvg, renderDiagram } = await import(diagramModulePath);

const { window } = new JSDOM('');
const dom = { purify: createDOMPurify(window), document: window.document };

describe('Mermaid diagrams in Markdown', () => {
  it('marks a mermaid block for the page to draw, except where external images are not allowed', () => {
    const fence = '```mermaid\nflowchart LR\n  A --> B\n```';
    assert.equal(renderMarkdown(fence, { dom }), '<pre><code class="language-mermaid">flowchart LR\n  A --&gt; B\n</code></pre>\n');
    assert.equal(renderMarkdown(fence, { dom, allowExternalImages: false }), '<pre><code>flowchart LR\n  A --&gt; B\n</code></pre>\n');
  });

  it('keeps only the SVG of a drawn diagram, sized for an image', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" onload="alert(1)"><script>alert(2)</script>' +
      '<a href="javascript:alert(3)"><rect width="10" height="10" onclick="alert(4)"/></a>' +
      '<foreignObject><div><img src="x" onerror="alert(5)"></div></foreignObject><text>label</text></svg>';
    assert.equal(
      diagramSvg(svg, dom.purify).outerHTML,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" width="10" height="20"><a><rect width="10" height="10"></rect></a><text>label</text></svg>'
    );
  });

  it('refuses a diagram with no size of its own', () => {
    const info = '<svg xmlns="http://www.w3.org/2000/svg" width="100%"><g><text x="100" y="40">v12.4.1</text></g></svg>';
    assert.throws(() => diagramSvg(info, dom.purify), { message: '図に大きさがありません' });
  });

  it('keeps a block Mermaid cannot parse as code, followed by the reason', async () => {
    const host = window.document.createElement('div');
    host.innerHTML = '<pre><code>flowchart LR\n  A --&gt;\n  ??? broken (((</code></pre>';
    // Mermaid reads the global document, which exists only in a browser.
    Object.assign(globalThis, { document: window.document });
    try {
      await renderDiagram(host.querySelector('code'));
    } finally {
      Reflect.deleteProperty(globalThis, 'document');
    }
    assert.equal(
      host.innerHTML,
      '<pre><code>flowchart LR\n  A --&gt;\n  ??? broken (((</code></pre><p class="text-sm text-muted">Mermaid の図を表示できません: Parse error on line 3:</p>'
    );
    assert.equal(window.document.body.innerHTML, '');
  });
});
