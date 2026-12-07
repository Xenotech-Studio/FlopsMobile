const KIRI_ROOT_URL = 'https://kiri4d.xenotech.studio/';
export const KIRI_VIEWER_URL = `${KIRI_ROOT_URL}?attachment=1`;

export function isPlyAttachment(filename?: string) {
  return typeof filename === 'string' && /\.ply$/i.test(filename.trim());
}

// Only known public object paths go in a navigation URL. Everything else uses
// the viewer's message channel, including query-signed and opaque model URLs.
export function kiriPreviewUrl(url: string, ply: boolean): string {
  const publicObject = /^https:\/\/(?:flowtask-1302933783\.cos\.ap-guangzhou\.myqcloud\.com\/CHAT_FILES|holo-1302933783\.cos\.ap-guangzhou\.myqcloud\.com\/WEBSITE)\/[^?#\s]+$/i.test(url);
  const extension = ply ? /\.ply$/i : /\.splatv$/i;
  return publicObject && extension.test(url) ? `${KIRI_ROOT_URL}?model=${encodeURIComponent(url)}` : KIRI_VIEWER_URL;
}

export function kiriViewerInjection(url: string, ply: boolean): string {
  return `
    (function () {
      if (location.href === ${JSON.stringify(KIRI_VIEWER_URL)}) {
        try {
          const model = new URL(${JSON.stringify(url)}, 'https://flops.xenotech.studio');
          window.postMessage({type: 'flops-viewer-model', url: model.href, ply: ${JSON.stringify(ply)}}, location.origin);
        } catch {
          window.postMessage({type: 'flops-viewer-model', url: '', ply: ${JSON.stringify(ply)}}, location.origin);
        }
      }
    })();
    true;
  `;
}
