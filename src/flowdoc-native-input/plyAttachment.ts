export const FLOPS_PLY_VIEWER_URL = 'https://flops.xenotech.studio/ply-preview.html';
export const KIRI_VIEWER_URL = 'https://4d.kiriengine.com/viewer';

export function isPlyAttachment(filename?: string) {
  return typeof filename === 'string' && /\.ply$/i.test(filename.trim());
}

export function plyViewerInjection(url: string): string {
  return `
    (function () {
      if (location.href === ${JSON.stringify(FLOPS_PLY_VIEWER_URL)}) {
        try {
          const model = new URL(${JSON.stringify(url)}, location.origin);
          window.postMessage({type: 'flops-ply-model', url: model.href}, location.origin);
        } catch {
          window.postMessage({type: 'flops-ply-model', url: ''}, location.origin);
        }
      }
    })();
    true;
  `;
}
