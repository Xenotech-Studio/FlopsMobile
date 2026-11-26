/**
 * 待发送图片附件手绘红线标注的纯数学与合成逻辑（无 RN 视图依赖，可直跑单测）。
 *
 * 所有笔画点都以图片归一化坐标 [0, 1] × [0, 1] 存储：
 *  - 旋转屏幕、iPad 分屏调宽或缩放时，笔画严格锁定在图片原像素位置不漂移；
 *  - 预览 SVG 与离屏 Canvas 导出复用同一套二次贝塞尔中点平滑公式，所见即所得。
 */
import type { PendingAttachment } from '../../chat/composerAttachments';

export const MARKUP_RED_COLOR = '#ef4444';
export const MARKUP_STROKE_WIDTH_RATIO = 0.009;
export const MARKUP_MAX_EXPORT_EDGE = 2048;

export type MarkupRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type MarkupPoint = {
  /** 归一化 X（相对图片自然宽，范围 [0, 1]） */
  x: number;
  /** 归一化 Y（相对图片自然高，范围 [0, 1]） */
  y: number;
};

export type MarkupStroke = {
  id: string;
  color: string;
  /** 相对 min(imageW, imageH) 的线宽比例 */
  widthRatio: number;
  points: MarkupPoint[];
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 计算图片在视口中 resizeMode="contain" 的精确渲染矩形。 */
export function computeContainRect(
  viewportW: number,
  viewportH: number,
  imageW: number,
  imageH: number,
): MarkupRect {
  if (!(viewportW > 0) || !(viewportH > 0)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (!(imageW > 0) || !(imageH > 0)) {
    return { x: 0, y: 0, width: viewportW, height: viewportH };
  }
  const ratio = Math.min(viewportW / imageW, viewportH / imageH);
  const width = imageW * ratio;
  const height = imageH * ratio;
  return {
    x: (viewportW - width) / 2,
    y: (viewportH - height) / 2,
    width,
    height,
  };
}

/**
 * 视口屏幕坐标 → 图片归一化坐标 [0, 1] × [0, 1]。
 * 支持任意 (scale, tx, ty) 绕视口中心变换，确保缩放或旋转后坐标映射精确。
 * - `clampToImage=false` 时，落点在图片边界外（超出 edgeTolerance）返回 null（用于判断起笔是否落在图上）。
 * - `clampToImage=true` 时，拖动滑出边界自动钳在 [0, 1]（圈选边缘内容时不断笔）。
 */
export function screenPointToImageNorm(
  screenX: number,
  screenY: number,
  containRect: MarkupRect,
  opts?: {
    viewportW?: number;
    viewportH?: number;
    scale?: number;
    tx?: number;
    ty?: number;
    clampToImage?: boolean;
    edgeTolerancePx?: number;
  },
): MarkupPoint | null {
  if (!(containRect.width > 0) || !(containRect.height > 0)) return null;
  const scale = opts?.scale && opts.scale > 0 ? opts.scale : 1;
  const tx = opts?.tx ?? 0;
  const ty = opts?.ty ?? 0;
  const vw = opts?.viewportW && opts.viewportW > 0 ? opts.viewportW : containRect.x * 2 + containRect.width;
  const vh = opts?.viewportH && opts.viewportH > 0 ? opts.viewportH : containRect.y * 2 + containRect.height;

  const cx = vw / 2;
  const cy = vh / 2;
  const unzoomedX = (screenX - cx - tx) / scale + cx;
  const unzoomedY = (screenY - cy - ty) / scale + cy;

  const tol = opts?.edgeTolerancePx ?? 16;
  const inside =
    unzoomedX >= containRect.x - tol &&
    unzoomedX <= containRect.x + containRect.width + tol &&
    unzoomedY >= containRect.y - tol &&
    unzoomedY <= containRect.y + containRect.height + tol;

  if (!inside && !opts?.clampToImage) return null;

  return {
    x: clamp01((unzoomedX - containRect.x) / containRect.width),
    y: clamp01((unzoomedY - containRect.y) / containRect.height),
  };
}

/** 图片归一化坐标 → 局部渲染矩形像素坐标。 */
export function imageNormToRectPoint(
  pt: MarkupPoint,
  rect: Pick<MarkupRect, 'width' | 'height'>,
): { x: number; y: number } {
  return {
    x: clamp01(pt.x) * rect.width,
    y: clamp01(pt.y) * rect.height,
  };
}

/** 计算给定渲染/导出尺寸下的实际线宽（px）。 */
export function computeStrokeWidthPx(
  width: number,
  height: number,
  widthRatio = MARKUP_STROKE_WIDTH_RATIO,
  minPx = 2.5,
  maxPx = Number.POSITIVE_INFINITY,
): number {
  const base = Math.min(width, height);
  if (!(base > 0)) return minPx;
  const raw = base * widthRatio;
  return Math.max(minPx, Math.min(maxPx, raw));
}

/** 计算导出位图尺寸：保持自然宽高比，长边上限 maxEdge（默认 2048px）避免大图 OOM。 */
export function computeExportDimensions(
  naturalW: number,
  naturalH: number,
  maxEdge = MARKUP_MAX_EXPORT_EDGE,
): { width: number; height: number } {
  if (!(naturalW > 0) || !(naturalH > 0)) {
    return { width: 1024, height: 1024 };
  }
  const longest = Math.max(naturalW, naturalH);
  if (longest <= maxEdge) {
    return { width: Math.round(naturalW), height: Math.round(naturalH) };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(naturalW * scale)),
    height: Math.max(1, Math.round(naturalH * scale)),
  };
}

/** 二次贝塞尔中点平滑 SVG path（与离屏 Canvas 绘制算法逐项一致）。 */
export function buildSmoothSvgPath(
  points: ReadonlyArray<MarkupPoint>,
  rect: Pick<MarkupRect, 'width' | 'height'>,
): string {
  if (points.length === 0 || !(rect.width > 0) || !(rect.height > 0)) return '';
  const p0 = imageNormToRectPoint(points[0], rect);
  if (points.length === 1) {
    return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} L ${(p0.x + 0.1).toFixed(2)} ${p0.y.toFixed(2)}`;
  }
  let d = `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)}`;
  if (points.length === 2) {
    const p1 = imageNormToRectPoint(points[1], rect);
    return `${d} L ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  for (let i = 1; i < points.length - 1; i++) {
    const curr = imageNormToRectPoint(points[i], rect);
    const next = imageNormToRectPoint(points[i + 1], rect);
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    d += ` Q ${curr.x.toFixed(2)} ${curr.y.toFixed(2)} ${midX.toFixed(2)} ${midY.toFixed(2)}`;
  }
  const last = imageNormToRectPoint(points[points.length - 1], rect);
  d += ` L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`;
  return d;
}

/** 解析待发送图片附件的当前可用预览 URI（规避上传完成后已清理的暂存路径）。 */
export function resolvePendingImagePreviewUri(
  att: Pick<PendingAttachment, 'mime' | 'uri' | 'url' | 'status' | 'localRelPath'>,
  fallback?: { localFailed?: boolean; remoteFailed?: boolean },
): string | undefined {
  if (!att.mime || !att.mime.startsWith('image/')) return undefined;
  // 上传成功且本地暂存副本已被清理（localRelPath 为空但 uri 仍指 flops-composer-drafts）时直接用远端 url
  const stagedCleanedUp =
    att.status === 'ready' &&
    !att.localRelPath &&
    Boolean(att.url) &&
    Boolean(att.uri && att.uri.includes('flops-composer-drafts'));
  if (stagedCleanedUp) {
    return !fallback?.remoteFailed ? att.url : undefined;
  }
  if (!fallback?.localFailed && att.uri) return att.uri;
  if (!fallback?.remoteFailed && att.url) return att.url;
  return undefined;
}

/**
 * 确认标注后原地更新 pendingAttachments 的纯状态转换：
 *  - 若会话已切换（activeDraftKey !== targetDraftKey）或附件已删除，拒绝写入，避免跨会话串写。
 *  - 保留原 id 与顺序，立即清空旧 url（绝不误用未标注的旧上传 URL），切为 uploading 触发重传。
 */
export function applyAnnotatedAttachmentReplacement(params: {
  activeDraftKey: string | null;
  targetDraftKey: string | null;
  attachments: ReadonlyArray<PendingAttachment>;
  attachmentId: string;
  annotatedUri: string;
  annotatedLocalRelPath: string;
  annotatedSize: number;
  annotatedMime: string;
}): {
  applied: boolean;
  nextAttachments: PendingAttachment[];
  updatedItem?: PendingAttachment;
  previousLocalRelPath?: string;
} {
  const {
    activeDraftKey,
    targetDraftKey,
    attachments,
    attachmentId,
    annotatedUri,
    annotatedLocalRelPath,
    annotatedSize,
    annotatedMime,
  } = params;
  if (activeDraftKey !== targetDraftKey) {
    return { applied: false, nextAttachments: [...attachments] };
  }
  const target = attachments.find((a) => a.id === attachmentId);
  if (!target) {
    return { applied: false, nextAttachments: [...attachments] };
  }
  const updatedItem: PendingAttachment = {
    id: target.id,
    name: target.name,
    mime: annotatedMime || target.mime,
    size: annotatedSize,
    status: 'uploading',
    uri: annotatedUri,
    localRelPath: annotatedLocalRelPath,
    url: undefined,
    error: undefined,
    canRetry: undefined,
  };
  const nextAttachments = attachments.map((a) => (a.id === attachmentId ? updatedItem : a));
  return {
    applied: true,
    nextAttachments,
    updatedItem,
    previousLocalRelPath: target.localRelPath,
  };
}

/** 离屏 HTML5 Canvas 合成页（零外链、封网 CSP、支持任意 JPEG/PNG + 红线平滑叠加导出）。 */
export function buildMarkupCompositorHtml(): string {
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body style="margin:0;background:transparent;"><canvas id="c"></canvas><script>
(function(){
  function post(obj){
    try { window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(obj)); } catch(e){}
  }
  window.__bakeMarkup = function(payload){
    try {
      var data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      var img = new Image();
      img.onload = function(){
        try {
          var natW = img.naturalWidth || img.width || 1024;
          var natH = img.naturalHeight || img.height || 1024;
          var maxEdge = data.maxEdge || 2048;
          var longest = Math.max(natW, natH);
          var scale = longest > maxEdge ? (maxEdge / longest) : 1;
          var outW = Math.max(1, Math.round(natW * scale));
          var outH = Math.max(1, Math.round(natH * scale));
          var canvas = document.getElementById('c');
          canvas.width = outW;
          canvas.height = outH;
          var ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, outW, outH);
          ctx.drawImage(img, 0, 0, outW, outH);
          var strokes = data.strokes || [];
          var base = Math.min(outW, outH);
          for (var s = 0; s < strokes.length; s++) {
            var st = strokes[s];
            var pts = st.points || [];
            if (!pts.length) continue;
            var lw = Math.max(3, base * (st.widthRatio || 0.009));
            ctx.strokeStyle = st.color || '#ef4444';
            ctx.fillStyle = st.color || '#ef4444';
            ctx.lineWidth = lw;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            if (pts.length === 1) {
              ctx.beginPath();
              ctx.arc(pts[0].x * outW, pts[0].y * outH, lw / 2, 0, Math.PI * 2);
              ctx.fill();
              continue;
            }
            ctx.beginPath();
            ctx.moveTo(pts[0].x * outW, pts[0].y * outH);
            if (pts.length === 2) {
              ctx.lineTo(pts[1].x * outW, pts[1].y * outH);
            } else {
              for (var i = 1; i < pts.length - 1; i++) {
                var cx = pts[i].x * outW;
                var cy = pts[i].y * outH;
                var nx = pts[i + 1].x * outW;
                var ny = pts[i + 1].y * outH;
                ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
              }
              var last = pts[pts.length - 1];
              ctx.lineTo(last.x * outW, last.y * outH);
            }
            ctx.stroke();
          }
          var outMime = data.outputMime === 'image/png' ? 'image/png' : 'image/jpeg';
          var dataUrl = outMime === 'image/png' ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.92);
          var comma = dataUrl.indexOf(',');
          var b64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
          if (!b64) {
            post({ type: 'result', jobId: data.jobId, ok: false, error: '导出图片为空' });
            return;
          }
          post({ type: 'result', jobId: data.jobId, ok: true, base64: b64, width: outW, height: outH, mime: outMime });
        } catch(err) {
          post({ type: 'result', jobId: data.jobId, ok: false, error: String(err && err.message ? err.message : err) });
        }
      };
      img.onerror = function(){
        post({ type: 'result', jobId: data.jobId, ok: false, error: '加载原图失败' });
      };
      img.src = data.dataUrl;
    } catch(err) {
      post({ type: 'result', jobId: '', ok: false, error: String(err && err.message ? err.message : err) });
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function(){ post({ type: 'ready' }); });
  } else {
    post({ type: 'ready' });
  }
})();
</script></body></html>`;
}
