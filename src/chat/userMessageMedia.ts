/** User image extraction mirrors Desktop/Web flops-chat-ui/userMessageMedia.js. */
export type UserMessageImage = {
  url: string;
  key: string;
  filename: string;
  mimeType: string;
};

type Part = Record<string, unknown>;
const isPart = (value: unknown): value is Part =>
  value !== null && typeof value === 'object';

/** Metadata restores attachment twins only for arrays with no existing attachment part. */
export function reconstructUserParts(
  content: unknown,
  metadata?: unknown,
): unknown {
  const attachments = isPart(metadata) ? metadata.flops_attachments : undefined;
  if (
    !Array.isArray(content) ||
    !Array.isArray(attachments) ||
    !attachments.length
  )
    return content;
  if (content.some(p => isPart(p) && p.type === 'flops_attachment'))
    return content;
  return [
    ...content,
    ...attachments.filter(isPart).map((a, j) => ({
      type: 'flops_attachment',
      url: String(a.url || ''),
      filename: String(a.filename || 'attachment'),
      ...(a.mime_type ? { mime_type: a.mime_type } : {}),
      _fromMeta: true,
      _i: j,
    })),
  ];
}

function filenameFromUrl(url: string): string {
  try {
    const clean = url.split('?')[0].split('#')[0];
    return decodeURIComponent(clean.substring(clean.lastIndexOf('/') + 1));
  } catch {
    return '';
  }
}

/** Only image_url parts create cards; attachment twins supply names/MIME, never extra images. */
export function extractUserMessageImages(
  content: unknown,
  metadata?: unknown,
): UserMessageImage[] {
  const parts = reconstructUserParts(content, metadata);
  if (!Array.isArray(parts)) return [];
  const twinByUrl = new Map<string, { filename: string; mimeType: string }>();
  for (const p of parts) {
    if (isPart(p) && p.type === 'flops_attachment') {
      const url = typeof p.url === 'string' ? p.url.trim() : '';
      if (url && !twinByUrl.has(url)) {
        twinByUrl.set(url, {
          filename: typeof p.filename === 'string' ? p.filename.trim() : '',
          mimeType: typeof p.mime_type === 'string' ? p.mime_type.trim() : '',
        });
      }
    }
  }
  const out: UserMessageImage[] = [];
  const seen = new Set<string>();
  parts.forEach((part: unknown, i: number) => {
    if (!isPart(part) || part.type !== 'image_url') return;
    const iu = part.image_url;
    const rawUrl =
      typeof iu === 'string' ? iu : isPart(iu) ? iu.url : undefined;
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!url || seen.has(url)) return;
    seen.add(url);
    const twin = twinByUrl.get(url);
    const twinName = twin?.filename || '';
    const urlName = filenameFromUrl(url);
    const hasExt = (name: string) => /\.[a-z0-9]{1,5}$/i.test(name);
    const filename = hasExt(twinName)
      ? twinName
      : hasExt(urlName)
      ? urlName
      : twinName || urlName || 'image';
    out.push({ url, key: `i-${i}`, filename, mimeType: twin?.mimeType || '' });
  });
  return out;
}

/** Keep the local text API while preserving text parts from multimodal server history. */
export function userMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isPart)
    .filter(p => p.type === 'text' && typeof p.text === 'string')
    .map(p => p.text)
    .join('\n');
}

export function extractInjectionImages(content: unknown, metadata?: unknown): UserMessageImage[] {
  return filterInjectionImages(extractUserMessageImages(content, metadata));
}

export function filterInjectionImages(images: UserMessageImage[] = []): UserMessageImage[] {
  return images.filter(({ url, filename }) =>
    !/\.ply$/i.test(filename) && (
      /^https?:\/\/[^\s]+$/i.test(url) ||
      /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(url)
    ),
  );
}
