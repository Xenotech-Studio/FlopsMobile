/** Format comes from downloaded bytes, never from the Markdown alt/description. */
export type ShareImageFormat = 'png' | 'jpg' | 'gif' | 'webp';

export function detectShareImageFormat(
  input: unknown,
): ShareImageFormat | null {
  // blob-util iOS ascii uses NSNumber(numberWithChar:): bytes >= 128 arrive as -128..-1.
  // Validate before normalizing; do not coerce arbitrary values into a valid signature.
  if (
    !Array.isArray(input) ||
    input.some(b => !Number.isInteger(b) || b < -128 || b > 255)
  )
    return null;
  const bytes: number[] = input.map(b => (b < 0 ? b + 256 : b));
  const begins = (signature: number[]) =>
    signature.every((b, i) => bytes[i] === b);
  if (begins([137, 80, 78, 71, 13, 10, 26, 10])) return 'png';
  if (begins([255, 216, 255])) return 'jpg';
  const text = String.fromCharCode(...bytes);
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'gif';
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return 'webp';
  return null;
}

export function imageShareFilename(
  url: string,
  friendlyName: string | undefined,
  format: ShareImageFormat,
): string {
  let urlName = '';
  try {
    urlName = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    /* use safe fallback */
  }
  const name = (friendlyName || '').trim() || urlName || 'image';
  // Keep the name inside our own directory; remove controls, separators and URL metacharacters.
  const clean = Array.from(name)
    .map(c =>
      c.charCodeAt(0) < 32 ||
      c.charCodeAt(0) === 127 ||
      '/\\:*?"<>|#'.includes(c)
        ? '_'
        : c,
    )
    .join('');
  const existing = clean.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  const extension = format === 'jpg' && existing === 'jpeg' ? 'jpeg' : format;
  const stem =
    clean
      .replace(/\.[a-z0-9]{1,10}$/i, '')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 80) || 'image';
  return `${stem}.${extension}`;
}
