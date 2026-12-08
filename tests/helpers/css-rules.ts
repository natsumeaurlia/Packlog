export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

export function parseTopLevelBlocks(css: string): { header: string; body: string }[] {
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
export function findTopLevelRuleBodies(css: string, selector: string): string[] {
  const bodies: string[] = [];
  for (const { header, body } of parseTopLevelBlocks(css)) {
    if (header.startsWith('@')) continue;
    const selectors = header.split(',').map((s) => s.trim());
    if (selectors.includes(selector)) bodies.push(body);
  }
  return bodies;
}

/** Extract the bodies of all top-level @media blocks matching the normalized condition string. */
export function findMediaBlocks(css: string, condition: string): string[] {
  const normalizedTarget = condition.replace(/\s+/g, ' ').trim();
  return parseTopLevelBlocks(css)
    .filter((block) => block.header === normalizedTarget)
    .map((block) => block.body);
}
