import DOMPurify from 'dompurify';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  layout: 'dagre',
  suppressErrorRendering: true,
  // The sanitizer drops the `foreignObject` that HTML labels are drawn in.
  htmlLabels: false,
  // A diagram's own CSS and font can load URLs from other origins while it is drawn.
  secure: [...(mermaid.mermaidAPI.defaultConfig.secure ?? []), 'htmlLabels', 'themeCSS', 'fontFamily'],
});

export function diagramSvg(svg: string, purify: Pick<typeof DOMPurify, 'sanitize'> = DOMPurify): SVGSVGElement {
  const el = purify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, RETURN_DOM: true })!.firstElementChild as SVGSVGElement;
  // Mermaid fits the SVG to its container, but an image needs a size of its own, which `info` lacks.
  const { width, height } = el.viewBox.baseVal;
  if (!width) throw new Error('図に大きさがありません');
  el.setAttribute('width', String(width));
  el.setAttribute('height', String(height));
  return el;
}

export async function renderDiagram(code: Element) {
  const block = code.closest('pre') ?? code;
  try {
    const svg = diagramSvg((await mermaid.render('mermaid-svg', code.textContent)).svg);
    // As an image the diagram runs no script, loads nothing, and keeps its ids and styles out of the page.
    const img = new Image();
    img.className = 'mermaid-diagram';
    img.alt = 'Mermaid の図';
    img.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
    block.replaceWith(img);
  } catch (err) {
    const note = code.ownerDocument.createElement('p');
    note.className = 'text-sm text-muted';
    note.textContent = `Mermaid の図を表示できません: ${(err as Error).message.split('\n')[0]}`;
    block.after(note);
  }
}
