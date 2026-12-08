/** An inclusive span of bytes inside an object, as sent back in `Content-Range: bytes start-end/total`. */
export interface ByteRange {
  start: number;
  end: number;
}

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Resolves a `Range` header against an object of `size` bytes. Only one range is served:
 * `bytes=start-end`, `bytes=start-` and `bytes=-suffix`. Returns null when the header is
 * malformed, asks for several ranges, or no byte of it lies inside the object.
 */
export function parseByteRange(header: string, size: number): ByteRange | null {
  const match = SINGLE_RANGE.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  if (first === '' && last === '') return null;
  if (first === '') {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix === 0 || size === 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Number(last);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}
