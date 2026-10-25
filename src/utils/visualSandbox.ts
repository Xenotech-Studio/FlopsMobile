/**
 * visual（示意图 / 图卡）的沙箱 HTML 组装 + SVG 宽高比解析。纯函数，无 RN 依赖。
 *
 * 两个调用方共用这一份，别再各自拷一遍 —— CSP 那串字符在 Web/Desktop/移动端是**逐字一致**的
 * 契约，散成多份就迟早漂移：
 *   · 对话图卡 screens/chat-cards/VisualWidgetCard.tsx —— 带 shim（自测高 + sendPrompt 回注），
 *     需要 JS，CSP 含 script-src
 *   · 文档正文 flowdoc-native-input/FlowDocBlocks.tsx —— svg 静态渲染，**零 JS**：
 *     不插 shim、CSP 不含 script-src，外加 WebView 侧 javaScriptEnabled={false}
 *
 * ## 为什么文档正文那条可以不要 JS
 * 图卡要 JS 是为了两件事：把自身高度 post 回原生，以及 sendPrompt 回注。文档里这两件都不需要——
 * 回注是对话专属；高度则可以**在原生侧**从 SVG 的 viewBox/width/height 解出宽高比，交给 Yoga 的
 * aspectRatio 一次算出来（见 parseSvgAspect）。于是文档正文里那个 WebView 一行 JS 都不跑，
 * 比对话图卡更严。
 */

/** postMessage 哨兵字段名（与 Web WIDGET_MSG_SENTINEL 一致） */
export const VISUAL_MSG_SENTINEL = '__flops_widget';

/** 单次回注文本上限（与 Web WIDGET_ECHO_MAX_TEXT 同口径） */
export const VISUAL_ECHO_MAX_TEXT = 4000;

/**
 * 封网 CSP：不给任何网络出口，只放行内联样式与 data: 图片字体。
 *
 * `connect-src` / `media-src` 都没单独写 → 回落 `default-src 'none'`，fetch / XHR / WebSocket /
 * sendBeacon 全封，所以图里写死一个外链也发不出去（不泄 IP）。
 *
 * allowInlineScript=false 时连 `script-src` 一起去掉 —— 脚本回落到 default-src 'none' 即被禁。
 * **含 script-src 的那一串与 Web/Desktop 逐字一致，不要改字序/空格。**
 */
export function visualSandboxCsp(allowInlineScript: boolean): string {
  return (
    "default-src 'none'; " +
    (allowInlineScript ? "script-src 'unsafe-inline'; " : '') +
    "style-src 'unsafe-inline'; " +
    "img-src data:; font-src data:; base-uri 'none'; form-action 'none'"
  );
}

export type VisualSandboxOptions = {
  /** 'svg' → 套居中包裹层；其它一律按 html（作者自管排版） */
  mode: string;
  code: string;
  /**
   * 给定时写入 `data-theme` / `color-scheme`。
   * **文档正文故意不传**：带上主题，切深浅色就会改变 html 字符串 → 整页 WebView 全部重载。
   * 静态 svg 的配色本来就是作者画死的（跟 PNG 镜像一样不跟随主题），不传反而自洽。
   */
  theme?: 'light' | 'dark';
  /** 要烘进 `<head>` 的脚本；不传 = 不插 `<script>`，CSP 同步去掉 script-src（零 JS） */
  shim?: string;
  /**
   * 全屏预览用：放开页面自身的缩放（viewport 允许 user-scalable + maximum-scale）。
   *
   * **这是"放大不糊"的关键**：缩放交给 WebView 的页面缩放，浏览器会按新比例**重新布局、
   * 重新栅格化**矢量图，边缘始终锐利。如果改成在 RN 侧给容器套 `transform: scale`，
   * 放大的是已经栅格化好的那一层纹理，等于拉大一张位图——必然模糊。
   *
   * 顺带关掉长按呼出的系统 callout 与文字选择：全屏里长按是我们自己的操作面板。
   */
  zoomable?: boolean;
  /**
   * 'width'（默认）= 只限宽，高度随内容，内嵌在正文里用；
   * 'screen' = 同时限高并垂直居中，整张图不超过一屏 —— 全屏预览用。
   *
   * 'screen' 还有个要紧的副作用：缩放为 1 时内容正好一屏、没有可滚动区域，
   * 于是向下拖动不会被 WebView 的滚动吃掉，下滑关闭才判得稳。
   */
  fit?: 'width' | 'screen';
};

/**
 * 组装沙箱 HTML：CSP +（可选）shim + 作者代码。
 * 传 {mode, code, theme, shim} 时的产物与对话图卡历史实现逐字相同。
 */
export function buildVisualSandboxHtml(opts: VisualSandboxOptions): string {
  const { mode, code, theme, shim, zoomable, fit } = opts;
  const csp = visualSandboxCsp(!!shim);
  const htmlAttrs = theme ? ` data-theme="${theme}" style="color-scheme:${theme}"` : '';
  const body = mode === 'svg' ? `<div class="flops-vw-svg-wrap">${code || ''}</div>` : code || '';
  /* 缩放上限与 RN 侧的 MAX_SCALE 同口径；user-scalable=yes 是 iOS WKWebView 放开
     双指缩放的开关（Android 侧另由 setBuiltInZoomControls 控制，默认已开）。 */
  const viewport = zoomable
    ? 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=6, user-scalable=yes'
    : 'width=device-width, initial-scale=1';
  const extraCss =
    (zoomable
      ? // 长按归我们（弹操作面板），别让系统 callout / 选中高亮插进来
        `html{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;}` +
        // manipulation 保留 pan/pinch，禁用双击；只用于全屏，不影响内嵌图卡。
        `html,body{touch-action:manipulation;}`
      : '') +
    (fit === 'screen'
      ? // 一屏装下并垂直居中；缩放为 1 时内容不超过视口 ⇒ 没有可滚动区域 ⇒ 下滑关闭判得稳
        `html,body{height:100%;}` +
        `.flops-vw-svg-wrap{min-height:100%;align-items:center;}` +
        `.flops-vw-svg-wrap>svg{max-height:100%;}`
      : '');
  return (
    `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta name="viewport" content="${viewport}">` +
    `<style>html,body{margin:0;padding:0;background:transparent;` +
    `font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif;}` +
    // 滚动条轨道无论何时都不显示（同 Web 版；WebView 内是独立文档，宿主样式进不来）
    `html{scrollbar-width:none;-ms-overflow-style:none;}` +
    `html::-webkit-scrollbar,body::-webkit-scrollbar{display:none;width:0;height:0;}` +
    // 只在 svg 模式的包裹层限宽：html 模式作者自管排版
    `.flops-vw-svg-wrap{display:flex;justify-content:center;}` +
    `.flops-vw-svg-wrap>svg{max-width:100%;height:auto;display:block;}` +
    extraCss +
    `</style>` +
    (shim ? `<script>${shim}</script>` : '') +
    `</head><body>${body}</body></html>`
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   SVG 宽高比解析
   ══════════════════════════════════════════════════════════════════════════ */

/** 宽高比可接受区间。越界一律当解析失败（返回 null）而**不是**夹到边界：
 *  夹了就等于把图拉变形，比不渲染更糟。真实示意图基本都在 0.3–4 之间，
 *  这个区间只用来挡畸形/恶意值（aspect=0.001 会让一屏宽的块长到几万 px 高）。 */
const ASPECT_MIN = 0.02;
const ASPECT_MAX = 50;

/** 长度值 + 单位。比值只在**两边单位相同**时才有意义（10cm/5cm = 2 成立，10cm/5px 不成立）。 */
const LENGTH_RE = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*([a-z%]*)\s*$/i;

function parseLength(raw: string | undefined): { n: number; unit: string } | null {
  if (typeof raw !== 'string') return null;
  const m = LENGTH_RE.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return { n, unit: (m[2] || '').toLowerCase() };
}

/**
 * 取根 `<svg …>` 开标签原文。
 * 手写扫描而不是 `/<svg[^>]*>/`：属性值里完全可能出现 `>`（比如 `aria-label="a > b"`），
 * 正则会在那里提前截断，漏掉后面的 viewBox。扫描时跳过引号内的内容。
 */
function rootSvgTag(src: string): string | null {
  const start = src.search(/<svg[\s/>]/i);
  if (start < 0) return null;
  let quote: string | null = null;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '>') return src.slice(start, i + 1);
  }
  return null;
}

const ATTR_RE = /([a-zA-Z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function tagAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(tag)) !== null) {
    const key = m[1].toLowerCase();
    // 同名属性取首次出现（与浏览器一致）
    if (!(key in out)) out[key] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

/**
 * 从 SVG 源码解析宽高比（width / height）。解析不出返回 null —— 调用方据此出占位，
 * **不要自己兜一个默认比例**：猜错了就是挂载后高度突变，正是我们要避免的抖动。
 *
 * 优先级（对齐浏览器的固有尺寸推导）：
 *   1. 根标签上 width + height 且单位相同、非百分比 → 直接相除
 *   2. 否则看 viewBox 的后两位（宽、高）
 *
 * 先剥 XML 注释：注释里藏一个 `<svg …>` 会让我们解到假的根标签。
 */
export function parseSvgAspect(code: string): number | null {
  if (typeof code !== 'string' || !code.trim()) return null;
  const src = code.replace(/<!--[\s\S]*?-->/g, '');
  const tag = rootSvgTag(src);
  if (!tag) return null;
  const attrs = tagAttrs(tag);

  const w = parseLength(attrs.width);
  const h = parseLength(attrs.height);
  if (w && h && w.unit === h.unit && w.unit !== '%' && w.n > 0 && h.n > 0) {
    return sanitizeAspect(w.n / h.n);
  }

  const vb = attrs.viewbox;
  if (typeof vb === 'string' && vb.trim()) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      return sanitizeAspect(parts[2] / parts[3]);
    }
  }
  return null;
}

function sanitizeAspect(aspect: number): number | null {
  if (!Number.isFinite(aspect) || aspect <= 0) return null;
  if (aspect < ASPECT_MIN || aspect > ASPECT_MAX) return null;
  return aspect;
}
