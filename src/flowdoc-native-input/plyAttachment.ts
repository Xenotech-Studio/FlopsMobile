export const KIRI_VIEWER_URL = 'https://4d.kiriengine.com/viewer';

export function isPlyAttachment(filename?: string) {
  return typeof filename === 'string' && /\.ply$/i.test(filename.trim());
}
