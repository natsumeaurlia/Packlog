import DOMPurify from 'dompurify';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  layout: 'dagre',
  suppressErrorRendering: true,
  // SVG sanitization drops foreignObject, where HTML labels live, and diagram CSS or fonts could fetch external URLs during layout.
  htmlLabels: false,
  secure: ['htmlLabels', 'themeCSS', 'fontFamily'],
});

export function diagramSvg(svg: string) {
  const el = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, RETURN_DOM: true })?.querySelector('svg');
  const box = el?.viewBox.baseVal;
  if (!el || !box?.width) throw new Error('図に大きさがありません');
  el.setAttribute('width', String(box.width));
  el.setAttribute('height', String(box.height));
  return el;
}

export async function renderDiagram(code: Element) {
  const block = code.closest('pre') ?? code;
  try {
    const svg = diagramSvg((await mermaid.render('mermaid-svg', code.textContent)).svg);
    const src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
    // An <img> runs no script and keeps the diagram's ids, styles and links out of the page.
    block.replaceWith(Object.assign(new Image(), { className: 'mermaid-diagram', alt: 'Mermaid の図', src }));
  } catch (err) {
    const textContent = `Mermaid の図を表示できません: ${(err as Error).message.split('\n')[0]}`;
    block.after(Object.assign(code.ownerDocument.createElement('p'), { className: 'text-sm text-muted', textContent }));
  }
}
