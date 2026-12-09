import { defineHandler } from 'void';
import { parseByteRange } from '#server/byte-range.ts';
import { apiContext } from '#server/context.ts';
import { attachmentContentType, requireAttachment } from '#server/files.ts';
import { error } from '#server/http.ts';

/** Types a browser shows from the app's own origin without running anything the uploader wrote. */
const SHOWN_INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|(audio|video)\/[\w.+-]+)$/;

// Rebuilt from the checked parts alone, so a browser cannot read another type out of the stored value. Other images
// keep their type so `<img>` can draw an SVG, which runs no script there. Anything else goes out as a generic type,
// which `nosniff` keeps a page of this origin from loading as script or style.
function servedType(contentType: string): string {
  const [essence, ...params] = contentType.split(';').map((part) => part.trim().toLowerCase());
  if (!SHOWN_INLINE.test(essence) && !/^image\/[\w.+-]+$/.test(essence)) return 'application/octet-stream';
  const charset = params.find((param) => /^charset=("?)[\w.-]+\1$/.test(param))?.replaceAll('"', '');
  return charset ? `${essence}; ${charset}` : essence;
}

const MISSING_IN_STORAGE = 'ストレージ上にファイルが見つかりません';

// Download attachment. A `Range` header is answered with 206 so video players can seek.
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  if (att.is_folder) return error('ファイルが見つかりません', 404);

  const contentType = servedType(attachmentContentType(att.content_type, att.filename));
  const inline =
    new URL(c.req.url).searchParams.get('download') !== '1' && SHOWN_INLINE.test(contentType.split(';')[0].trim().toLowerCase());
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`);
  // The uploader chooses the type. HTML or SVG opened as a page of this origin would run its scripts with the reader's session.
  if (!inline) headers.set('Content-Security-Policy', "sandbox; default-src 'none'");

  const key = att.r2_key!;
  const rangeHeader = c.req.header('Range');
  if (rangeHeader === undefined) {
    const obj = await env.STORAGE.get(key);
    if (!obj) return error(MISSING_IN_STORAGE, 404);
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { headers });
  }

  const head = await env.STORAGE.head(key);
  if (!head) return error(MISSING_IN_STORAGE, 404);
  const range = parseByteRange(rangeHeader, head.size);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const length = range.end - range.start + 1;
  const obj = await env.STORAGE.get(key, { range: { offset: range.start, length } });
  if (!obj) return error(MISSING_IN_STORAGE, 404);
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`);
  headers.set('Content-Length', String(length));
  return new Response(obj.body, { status: 206, headers });
});
