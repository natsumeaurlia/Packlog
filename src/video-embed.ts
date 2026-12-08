import type { MarkedExtension, Token, Tokens } from 'marked';
import { esc } from './api.ts';

/** File extensions the inline player is offered for. */
const VIDEO_FILE = /\.(mp4|webm|mov|m4v|ogv)$/i;

/** Stands in for the page's own origin when resolving paths; only paths that keep it are played. */
const OWN_ORIGIN = 'https://tasklog.invalid';

/** Whitespace and backslashes: the URL parser drops tabs and newlines and reads `\` as `/`, so `/\t/host` or `/\host` would become `//host`. */
const UNSAFE_URL_CHARS = /[\s\\]/;

/** `href` resolved when it is a path on this origin (`/...`, never `//host`), otherwise null. */
function sameOriginUrl(href: string): URL | null {
  const raw = href.trim();
  if (!raw.startsWith('/') || raw.startsWith('//') || UNSAFE_URL_CHARS.test(raw)) return null;
  const url = new URL(raw, OWN_ORIGIN);
  // Dot segments can collapse `/x/..//host` into a pathname that a browser reads as protocol-relative.
  return url.origin === OWN_ORIGIN && !url.pathname.startsWith('//') ? url : null;
}

/** Named character references that turn up in URLs; any other stays as written and is escaped on output. */
const NAMED_REFERENCES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['colon', ':'],
  ['sol', '/'],
  ['bsol', '\\'],
  ['period', '.'],
  ['quest', '?'],
  ['num', '#'],
  ['equals', '='],
  ['percnt', '%'],
  ['Tab', '\t'],
  ['NewLine', '\n'],
]);

/**
 * Markdown link destinations and labels may contain HTML character references (`&amp;`, `&#58;`),
 * which a browser would decode in marked's own output. Decoding them first lets the safety checks
 * see the URL the browser would follow, and `esc` writes each character back exactly once.
 */
function decodeReferences(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (reference, name: string) => {
    if (!name.startsWith('#')) return NAMED_REFERENCES.get(name) ?? reference;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : reference;
  });
}

/** A link or embed token's destination and label with character references decoded. */
function linkParts(token: Tokens.Link | Tokens.Image): { href: string; label: string } {
  return { href: decodeReferences(token.href), label: decodeReferences(token.text) };
}

/** A URL scheme such as `https:` or `javascript:` at the start of an href. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * True when following `href` could leave for another host or run code: a scheme other than
 * http(s), a protocol-relative `//host`, or a path that only looks local (see `sameOriginUrl`).
 * Relative links such as `./demo.mp4` and absolute http(s) URLs are safe.
 */
function isUnsafeHref(href: string): boolean {
  const raw = href.trim();
  if (raw.startsWith('/')) return sameOriginUrl(raw) === null;
  if (UNSAFE_URL_CHARS.test(raw)) return true;
  return URL_SCHEME.test(raw) && !/^https?:/i.test(raw);
}

/** True when a media `src` loads from this origin, the only source CSP `media-src 'self'` plays. */
export function isSameOriginPath(href: string): boolean {
  return sameOriginUrl(href) !== null;
}

export interface VideoEmbed {
  src: string;
  filename: string;
}

/** True when `name` ends in a video extension, ignoring case. */
export function isVideoFilename(name: string): boolean {
  return VIDEO_FILE.test(name.trim());
}

/** True when a link's label or its URL path (without query or hash) names a video file. */
function namesVideo(href: string, label: string): boolean {
  return isVideoFilename(label) || isVideoFilename(href.trim().replace(/[?#].*$/, ''));
}

/**
 * The same-origin URL a Markdown link or embed plays from, or null. CSP allows media only from
 * `'self'`, so absolute, protocol-relative and non-http URLs stay ordinary links. The link is a
 * video when either its label or its path (without query or hash) ends in a video extension.
 */
export function videoEmbedFor(href: string, label: string): VideoEmbed | null {
  const url = sameOriginUrl(href);
  if (!url || !namesVideo(href, label)) return null;
  const filename = label.trim() || url.pathname.split('/').pop() || 'video';
  return { src: `${url.pathname}${url.search}${url.hash}`, filename };
}

function videoOfToken(token: Token): VideoEmbed | null {
  if (token.type !== 'link' && token.type !== 'image') return null;
  const { href, label } = linkParts(token as Tokens.Link | Tokens.Image);
  return videoEmbedFor(href, label);
}

function downloadLinkHtml({ src, filename }: VideoEmbed): string {
  return `<a href="${esc(src)}" download="${esc(filename)}">${esc(filename)}</a>`;
}

/** The inline player: a block-level `<figure>`, so it never sits inside a `<p>`. */
export function videoFigureHtml(video: VideoEmbed): string {
  return `<figure class="md-video-embed"><video class="md-video-player" controls playsinline preload="metadata" src="${esc(video.src)}"></video><figcaption class="md-video-caption">${downloadLinkHtml(video)}</figcaption></figure>\n`;
}

function trimBreaks(html: string): string {
  return html.replace(/^(\s|<br>)+|(\s|<br>)+$/g, '');
}

/**
 * Renders a run of inline tokens with every top-level video link pulled out as a figure. The text
 * between them keeps its order, each piece passed through `wrap`. Returns false when the run has
 * no video, so marked renders it as usual.
 */
function splitAroundVideos(
  tokens: Token[] | undefined,
  parseInline: (run: Token[]) => string,
  wrap: (html: string) => string
): string | false {
  if (!tokens?.some((t) => videoOfToken(t))) return false;
  const parts: string[] = [];
  let run: Token[] = [];
  const flush = () => {
    const html = trimBreaks(parseInline(run));
    if (html) parts.push(wrap(html));
    run = [];
  };
  for (const token of tokens) {
    const video = videoOfToken(token);
    if (!video) {
      run.push(token);
      continue;
    }
    flush();
    parts.push(videoFigureHtml(video));
  }
  flush();
  return parts.join('');
}

/** Image tokens inside a link, which must not render an `<a>` of their own. Filled by `walkTokens` per parse. */
const imagesInsideLinks = new WeakSet<Token>();

function markImages(tokens: Token[] | undefined) {
  for (const token of tokens ?? []) {
    if (token.type === 'image') imagesInsideLinks.add(token);
    if ('tokens' in token) markImages(token.tokens);
  }
}

/**
 * Plays same-origin video links (`[a.mp4](/api/attachments/1/download)` or `![a.mp4](...)`) inline.
 * A video link standing in a paragraph or list item becomes a `<figure>` and the paragraph is
 * split around it. A video nested in other inline markup (emphasis, a heading) stays a link, and a
 * nested video embed becomes one, because a figure there would break the surrounding block.
 */
export const videoEmbedExtension: MarkedExtension = {
  walkTokens(token) {
    if (token.type === 'link') markImages(token.tokens);
  },
  renderer: {
    paragraph(token) {
      return splitAroundVideos(
        token.tokens,
        (run) => this.parser.parseInline(run),
        (html) => `<p>${html}</p>\n`
      );
    },
    text(token) {
      return splitAroundVideos(
        'tokens' in token ? token.tokens : undefined,
        (run) => this.parser.parseInline(run),
        (html) => html
      );
    },
    image(token) {
      const { href, label } = linkParts(token);
      if (!namesVideo(href, label)) return false;
      // A video embed is never an `<img>`. It becomes a link, or only its label inside another link or when the URL is unsafe.
      if (imagesInsideLinks.has(token) || isUnsafeHref(href)) return esc(label);
      const video = videoOfToken(token);
      if (video) return downloadLinkHtml(video);
      return `<a href="${esc(href.trim())}">${esc(label || href)}</a>`;
    },
    link(token) {
      // A video link that could leave for another host or run code (`//host`, `data:`, `javascript:`) shows only its label.
      const { href, label } = linkParts(token);
      return namesVideo(href, label) && isUnsafeHref(href) ? esc(label) : false;
    },
  },
};
