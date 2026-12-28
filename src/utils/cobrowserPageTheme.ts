/**
 * CoBrowser 网页顶部背景色识别、透明合成与深浅主题相容性判断（纯函数，无 RN 依赖）。
 *
 * 产品规则（基于感知亮度、WCAG 对比度与实际顶栏文字可读性，不宣称复刻任何系统浏览器内部算法）：
 *  1. 采集优先级（零侵入、仅只读样式/meta）：
 *     - 优先读取网页声明的 `<meta name="theme-color">`（尊重 `media` 查询）；
 *     - 其次读取页面顶部实际元素计算背景色（跳过 `<img>`/`<video>`/`<canvas>`/`<iframe>`/`<svg>`），
 *       再回落至 `body` / `html` 的 `backgroundColor`；
 *     - 半透明色先自底向上合成到不透明画布色，再参与明暗与对比度判定；全透明或不可读时诚实返回 `null`。
 *  2. App 主题相容性守卫（避免突兀撞色与临界色低对比度）：
 *     - 当前 App 为浅色模式（`appIsDark === false`）：仅当网页背景同样明显偏浅（`L >= 0.50`）
 *       且与顶栏深色文字对比度 `>= 4.5`（WCAG AA）时跟随网页色；暗色或中间临界色均回落 App 浅色底。
 *     - 当前 App 为深色模式（`appIsDark === true`）：对称处理——仅当网页背景同样明显偏暗（`L <= 0.08`）
 *       且与顶栏浅色文字对比度 `>= 4.5`（WCAG AA）时跟随网页色；浅色或中间临界色均回落 App 深色底。
 *  3. 零隐私泄露：
 *     - 注入脚本仅上报颜色字段与当前 URL 协议校验所需地址，绝不读取网页正文、表单、Cookie 或 token。
 */

export const COBROWSER_THEME_MESSAGE_TYPE = 'flops_cobrowser_theme';
export const COBROWSER_THEME_MESSAGE_MAX_BYTES = 1024;
const COBROWSER_PROBE_TOKEN_RE = /^[a-zA-Z0-9:_-]{1,64}$/;
const COBROWSER_ALLOWED_MESSAGE_KEYS = new Set([
  'type',
  'token',
  'isTopFrame',
  'frameOrigin',
  'framePath',
  'metaColor',
  'headerColor',
  'bottomColor',
  'bodyColor',
  'htmlColor',
  'bodyTextColor',
  'colorScheme',
  'viewportLocked',
]);

export type ValidatedCobrowserThemeMessage = {
  type: typeof COBROWSER_THEME_MESSAGE_TYPE;
  token: string;
  isTopFrame: true;
  frameOrigin: string;
  framePath: string;
  metaColor: string;
  headerColor: string;
  bottomColor: string;
  bodyColor: string;
  htmlColor: string;
  bodyTextColor: string;
  colorScheme: 'light' | 'dark' | '';
  /** 网页是否采用根文档锁死视口的应用壳布局（如 html/body/#root overflow:hidden + 内部滚动/贴底工具栏） */
  viewportLocked: boolean;
};

export type CobrowserDocumentThemeBinding = {
  docEpoch: number;
  token: string;
  expectedOrigin: string;
  expectedPath: string;
  /** 仅保存在本机内存中的完整规范化 URL（含 query/hash），用于识别同 pathname 仅变 query/hash 的 SPA 路由切换；绝不写入日志或跨桥回传 */
  expectedFullUrl: string;
  /** 首次载入该文档时的路径（用于兼容 iOS WKWebView SPA pushState 后 frameInfo.request.URL 仍停留在首载路径的情况） */
  initialDocPath: string;
  navigationPending: boolean;
};

/**
 * 解析 http(s) URL 的规范化 origin、pathname 与仅限本机内存比对的完整 URL（含 query/hash）。
 * 绝不接受含 userinfo 或非 http(s) 协议的 URL；`normalizedFullUrl` 仅供本机内存判变，绝不跨桥或写日志。
 */
export function extractHttpOriginAndPath(
  rawUrl: unknown,
): { origin: string; pathname: string; normalizedFullUrl: string; isBareOrigin: boolean } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const origin = u.origin.toLowerCase();
    const isBareOrigin = /^https?:\/\/[^/?#]+$/i.test(trimmed);
    return {
      origin,
      pathname: u.pathname || '/',
      normalizedFullUrl: `${origin}${u.pathname || '/'}${u.search}${u.hash}`,
      isBareOrigin,
    };
  } catch {
    return null;
  }
}

/**
 * 严格内容校验：主题消息仅是纯 UI 配色数据，绝不可当作安全边界。
 * 拒绝超长、非对象、未知字段、非顶层 frame、非合法 http(s) origin、超长颜色字段或带 query/hash 的路径。
 */
export function parseStrictCobrowserThemeMessage(
  rawData: unknown,
): ValidatedCobrowserThemeMessage | null {
  if (typeof rawData !== 'string') return null;
  if (!rawData || rawData.length > COBROWSER_THEME_MESSAGE_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.type !== COBROWSER_THEME_MESSAGE_TYPE) return null;

  for (const key of Object.keys(rec)) {
    if (!COBROWSER_ALLOWED_MESSAGE_KEYS.has(key)) return null;
  }

  if (rec.isTopFrame !== true) return null;
  if (typeof rec.token !== 'string' || !COBROWSER_PROBE_TOKEN_RE.test(rec.token)) return null;

  const originInfo = extractHttpOriginAndPath(rec.frameOrigin);
  if (!originInfo || !originInfo.isBareOrigin) return null;

  if (typeof rec.framePath !== 'string' || rec.framePath.length > 512) return null;
  if (rec.framePath.includes('?') || rec.framePath.includes('#')) return null;
  const framePath = rec.framePath || '/';
  if (!framePath.startsWith('/')) return null;

  const readColorField = (v: unknown): string | null => {
    if (v === undefined || v === '') return '';
    if (typeof v !== 'string' || v.length > 64) return null;
    return v;
  };
  const metaColor = readColorField(rec.metaColor);
  const headerColor = readColorField(rec.headerColor);
  const bottomColor = readColorField(rec.bottomColor);
  const bodyColor = readColorField(rec.bodyColor);
  const htmlColor = readColorField(rec.htmlColor);
  const bodyTextColor = readColorField(rec.bodyTextColor);
  if (
    metaColor === null ||
    headerColor === null ||
    bottomColor === null ||
    bodyColor === null ||
    htmlColor === null ||
    bodyTextColor === null
  ) {
    return null;
  }

  const rawScheme = rec.colorScheme ?? '';
  if (rawScheme !== '' && rawScheme !== 'light' && rawScheme !== 'dark') return null;

  if (rec.viewportLocked !== undefined && typeof rec.viewportLocked !== 'boolean') return null;
  const viewportLocked = rec.viewportLocked === true;

  return {
    type: COBROWSER_THEME_MESSAGE_TYPE,
    token: rec.token,
    isTopFrame: true,
    frameOrigin: originInfo.origin,
    framePath,
    metaColor,
    headerColor,
    bottomColor,
    bodyColor,
    htmlColor,
    bodyTextColor,
    colorScheme: rawScheme,
    viewportLocked,
  };
}

/**
 * 校验一条通过严格结构验证的主题消息是否精确匹配当前顶层活跃文档世代与原生 frame 来源：
 *  - 导航进行中（navigationPending）拒绝一切旧文档残留消息；
 *  - token 必须严格等于当前文档世代的 probe token（阻断 A→B 迟到消息、同 URL 重载前旧消息、pre-SPA 定时消息与未注入 iframe）；
 *  - 原生提供的 `nativeEventUrl`（iOS `frameInfo.request.URL` / Android `sourceOrigin` 或 `webView.getUrl()`）
 *    必须为合法 http(s) 且 origin 与当前顶层文档一致；若原生提供完整路径（如 iOS），还需匹配当前路径或首载路径以拦截同源 iframe；
 *  - 消息内的 `frameOrigin` 与 `framePath` 须与当前顶层文档一致。
 */
export function doesThemeMessageMatchDocument(
  msg: ValidatedCobrowserThemeMessage,
  binding: CobrowserDocumentThemeBinding | null | undefined,
  nativeEventUrl: unknown,
): boolean {
  if (!binding || binding.navigationPending) return false;
  if (!binding.token || !binding.expectedOrigin) return false;
  if (msg.token !== binding.token) return false;
  if (msg.frameOrigin !== binding.expectedOrigin) return false;
  if (msg.framePath !== binding.expectedPath) return false;

  const nativeInfo = extractHttpOriginAndPath(nativeEventUrl);
  if (!nativeInfo) return false;
  if (nativeInfo.origin !== binding.expectedOrigin) return false;
  // iOS（及 Android fallback bridge）提供完整 frame URL；Android WEB_MESSAGE_LISTENER 仅提供 bare origin
  if (!nativeInfo.isBareOrigin) {
    if (
      nativeInfo.pathname !== binding.expectedPath &&
      nativeInfo.pathname !== binding.initialDocPath
    ) {
      return false;
    }
  }
  return true;
}

/** 浅色模式下允许跟随网页色的最低相对亮度（WCAG sRGB L，约对应感知明度 L* >= 76）。 */
export const COBROWSER_LIGHT_MODE_MIN_LUMINANCE = 0.5;
/** 深色模式下允许跟随网页色的最高相对亮度（WCAG sRGB L，约对应感知明度 L* <= 34）。 */
export const COBROWSER_DARK_MODE_MAX_LUMINANCE = 0.08;
/** 跟随网页色时顶栏前景文字所需的最低 WCAG AA 对比度。 */
export const COBROWSER_MIN_HEADER_CONTRAST = 4.5;

export type CobrowserSampledSurface = {
  /** 合成后的 6 位 #RRGGBB */
  hex: string;
  /** 颜色来源 */
  source: 'theme-color' | 'page-surface';
};

export type CobrowserSampledPageCanvas = {
  /** 网页主体/底端背景 6 位 #RRGGBB；全透明页面为 null */
  hex: string | null;
  /** 网页是否未声明任何非透明主体背景色 */
  isTransparent: boolean;
  /** 透明页面下正文计算文字颜色是否偏暗（用于深色 App 兜底可读性） */
  hasDarkBodyText: boolean;
};

export type CobrowserTopChromeTheme = {
  /** 最终用于顶部安全区与顶栏渐变延伸的 6 位 #RRGGBB */
  hex: string;
  /** 背景是否偏浅 */
  isLight: boolean;
  /** 适配原生状态栏（SystemBars）的内容色 */
  statusBarStyle: 'dark' | 'light';
  /** 顶栏标题的高对比度前景色 */
  foregroundColor: string;
  /** 颜色来源 */
  source: 'theme-color' | 'page-surface';
};

export type ParsedCssColor =
  | { kind: 'transparent' }
  | { kind: 'color'; r: number; g: number; b: number; a: number };

export type RawCobrowserThemeMessage = {
  type?: unknown;
  url?: unknown;
  metaColor?: unknown;
  headerColor?: unknown;
  bottomColor?: unknown;
  bodyColor?: unknown;
  htmlColor?: unknown;
  bodyTextColor?: unknown;
  colorScheme?: unknown;
};

const NAMED_CSS_COLORS: Record<string, [number, number, number]> = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  whitesmoke: [245, 245, 245],
  ghostwhite: [248, 248, 255],
  snow: [255, 250, 250],
  ivory: [255, 255, 240],
  aliceblue: [240, 248, 255],
  beige: [245, 245, 220],
  linen: [250, 240, 230],
  seashell: [255, 245, 238],
  floralwhite: [255, 250, 240],
  mintcream: [245, 255, 250],
  azure: [240, 255, 255],
  lavender: [230, 230, 250],
  gainsboro: [220, 220, 220],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  silver: [192, 192, 192],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  slategray: [112, 128, 144],
  slategrey: [112, 128, 144],
  darkslategray: [47, 79, 79],
  darkslategrey: [47, 79, 79],
  midnightblue: [25, 25, 112],
  navy: [0, 0, 128],
  darkblue: [0, 0, 139],
  blue: [0, 0, 255],
  royalblue: [65, 105, 225],
  steelblue: [70, 130, 180],
  dodgerblue: [30, 144, 255],
  indigo: [75, 0, 130],
  rebeccapurple: [102, 51, 153],
  purple: [128, 0, 128],
  red: [255, 0, 0],
  crimson: [220, 20, 60],
  darkred: [139, 0, 0],
  orange: [255, 165, 0],
  gold: [255, 215, 0],
  yellow: [255, 255, 0],
  green: [0, 128, 0],
  darkgreen: [0, 100, 0],
  teal: [0, 128, 128],
};

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampAlpha(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) => clampByte(v).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1];
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function parseRgbChannel(token: string): number | null {
  const t = token.trim();
  if (!t) return null;
  if (t.endsWith('%')) {
    const pct = Number.parseFloat(t.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampByte((pct / 100) * 255);
  }
  const num = Number.parseFloat(t);
  if (!Number.isFinite(num)) return null;
  return clampByte(num);
}

function parseAlphaToken(token: string): number | null {
  const t = token.trim();
  if (!t) return null;
  if (t.endsWith('%')) {
    const pct = Number.parseFloat(t.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampAlpha(pct / 100);
  }
  const num = Number.parseFloat(t);
  if (!Number.isFinite(num)) return null;
  return clampAlpha(num);
}

function hslToRgb(hDeg: number, sPct: number, lPct: number): [number, number, number] {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(100, sPct)) / 100;
  const l = Math.max(0, Math.min(100, lPct)) / 100;
  if (s === 0) {
    const v = clampByte(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tIn: number) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    clampByte(hue2rgb(h + 1 / 3) * 255),
    clampByte(hue2rgb(h) * 255),
    clampByte(hue2rgb(h - 1 / 3) * 255),
  ];
}

/**
 * 解析常见 CSS 颜色值（#hex、rgb/rgba、hsl/hsla、命名色与 transparent）。
 * 无法识别或超长输入返回 null，透明返回 `{ kind: 'transparent' }`。
 */
export function parseCssColor(raw: unknown): ParsedCssColor | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const lower = trimmed.toLowerCase();

  if (lower === 'transparent' || lower === 'none' || lower === 'inherit' || lower === 'initial') {
    return { kind: 'transparent' };
  }

  const named = NAMED_CSS_COLORS[lower];
  if (named) {
    return { kind: 'color', r: named[0], g: named[1], b: named[2], a: 1 };
  }

  if (lower.startsWith('#')) {
    const hex = lower.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      return {
        kind: 'color',
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{4}$/.test(hex)) {
      const a = Number.parseInt(hex[3] + hex[3], 16) / 255;
      if (a <= 0.02) return { kind: 'transparent' };
      return {
        kind: 'color',
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
        a,
      };
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      return {
        kind: 'color',
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{8}$/.test(hex)) {
      const a = Number.parseInt(hex.slice(6, 8), 16) / 255;
      if (a <= 0.02) return { kind: 'transparent' };
      return {
        kind: 'color',
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a,
      };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(lower);
  if (rgbMatch) {
    const inner = rgbMatch[1].trim();
    let channels: string[];
    let alphaPart: string | null = null;
    if (inner.includes(',')) {
      const parts = inner.split(',').map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaPart = parts[3] ?? null;
    } else {
      const slashParts = inner.split('/').map((s) => s.trim());
      if (slashParts.length > 2) return null;
      channels = slashParts[0].split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaPart = slashParts[1] ?? null;
    }
    const r = parseRgbChannel(channels[0]);
    const g = parseRgbChannel(channels[1]);
    const b = parseRgbChannel(channels[2]);
    const a = alphaPart !== null ? parseAlphaToken(alphaPart) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    if (a <= 0.02) return { kind: 'transparent' };
    return { kind: 'color', r, g, b, a };
  }

  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(lower);
  if (hslMatch) {
    const inner = hslMatch[1].trim();
    let channels: string[];
    let alphaPart: string | null = null;
    if (inner.includes(',')) {
      const parts = inner.split(',').map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaPart = parts[3] ?? null;
    } else {
      const slashParts = inner.split('/').map((s) => s.trim());
      if (slashParts.length > 2) return null;
      channels = slashParts[0].split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaPart = slashParts[1] ?? null;
    }
    const hRaw = channels[0].replace(/deg$/i, '');
    const h = Number.parseFloat(hRaw);
    const s = channels[1].endsWith('%') ? Number.parseFloat(channels[1].slice(0, -1)) : Number.NaN;
    const l = channels[2].endsWith('%') ? Number.parseFloat(channels[2].slice(0, -1)) : Number.NaN;
    const a = alphaPart !== null ? parseAlphaToken(alphaPart) : 1;
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l) || a === null) {
      return null;
    }
    if (a <= 0.02) return { kind: 'transparent' };
    const [r, g, b] = hslToRgb(h, s, l);
    return { kind: 'color', r, g, b, a };
  }

  return null;
}

/** 将半透明颜色按源覆盖（source-over）合成到不透明底色上，返回 6 位 #RRGGBB。 */
export function compositeOverHex(
  fg: { r: number; g: number; b: number; a: number },
  baseHex: string,
): string {
  if (fg.a >= 0.99) return rgbToHex(fg.r, fg.g, fg.b);
  const bg = hexToRgb(baseHex) ?? [255, 255, 255];
  const a = clampAlpha(fg.a);
  const r = fg.r * a + bg[0] * (1 - a);
  const g = fg.g * a + bg[1] * (1 - a);
  const b = fg.b * a + bg[2] * (1 - a);
  return rgbToHex(r, g, b);
}

/** WCAG 2.1 sRGB 相对亮度（0..1）。 */
export function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0.5;
  const linearize = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(rgb[0]) + 0.7152 * linearize(rgb[1]) + 0.0722 * linearize(rgb[2]);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

const DEFAULT_DARK_INK = '#111827';
const DEFAULT_LIGHT_INK = '#F9FAFB';

/**
 * 第一步：从 WebView 采样消息中提取并合成网页顶部颜色（尚未做 App 深浅相容裁剪，
 * 以便 App 切换深浅主题时无需重载网页即可实时重新判定相容性）。
 */
export function extractCobrowserSampledSurface(
  payload: unknown,
  opts?: { fallbackBaseHex?: string },
): CobrowserSampledSurface | null {
  if (!payload || typeof payload !== 'object') return null;
  const msg = payload as RawCobrowserThemeMessage;
  if (msg.type !== COBROWSER_THEME_MESSAGE_TYPE) return null;

  const fallbackCanvas =
    (opts?.fallbackBaseHex && hexToRgb(opts.fallbackBaseHex) ? opts.fallbackBaseHex : null) ??
    (msg.colorScheme === 'dark' ? '#121212' : '#ffffff');

  const htmlParsed = parseCssColor(msg.htmlColor);
  const bodyParsed = parseCssColor(msg.bodyColor);
  const headerParsed = parseCssColor(msg.headerColor);

  let surfaceHex: string | null = null;
  if (htmlParsed && htmlParsed.kind === 'color') {
    surfaceHex = compositeOverHex(htmlParsed, fallbackCanvas);
  }
  if (bodyParsed && bodyParsed.kind === 'color') {
    surfaceHex = compositeOverHex(bodyParsed, surfaceHex ?? fallbackCanvas);
  }
  if (headerParsed && headerParsed.kind === 'color') {
    surfaceHex = compositeOverHex(headerParsed, surfaceHex ?? fallbackCanvas);
  }

  const metaParsed = parseCssColor(msg.metaColor);
  if (metaParsed && metaParsed.kind === 'color') {
    const hex = compositeOverHex(metaParsed, surfaceHex ?? fallbackCanvas);
    return { hex: hex.toLowerCase(), source: 'theme-color' };
  }

  if (surfaceHex) {
    return { hex: surfaceHex.toLowerCase(), source: 'page-surface' };
  }

  return null;
}

/**
 * 提取网页主体/底端背景色（用于网页加载完毕后舞台画布与底端向渐变区延伸的同色过渡段）。
 * 优先级（尊重真实网页背景、不拿品牌 theme-color 覆盖正文底色、不固定猜色）：
 *  1. `html` + `body` 逐层合成的文档画布背景色（绝大多数网页的真实底色）；
 *  2. 若 `html` 与 `body` 均为透明（常见于将背景挂在 `#root`/`#app`/`<main>` 上的 SPA），
 *     读取视口底端非 fixed/sticky 元素的 `bottomColor`；仍为空则退回 `headerColor`；
 *  3. 若以上全部透明，诚实标记 `isTransparent: true, hex: null`，并记录正文文字是否偏暗，
 *     以便深色 App 下避免把未设背景的默认黑字页面渲染成黑底黑字。
 */
export function extractCobrowserPageCanvasSurface(
  payload: unknown,
  opts?: { fallbackBaseHex?: string },
): CobrowserSampledPageCanvas | null {
  if (!payload || typeof payload !== 'object') return null;
  const msg = payload as RawCobrowserThemeMessage;
  if (msg.type !== COBROWSER_THEME_MESSAGE_TYPE) return null;

  const fallbackCanvas =
    (opts?.fallbackBaseHex && hexToRgb(opts.fallbackBaseHex) ? opts.fallbackBaseHex : null) ??
    (msg.colorScheme === 'dark' ? '#121212' : '#ffffff');

  const htmlParsed = parseCssColor(msg.htmlColor);
  const bodyParsed = parseCssColor(msg.bodyColor);
  const bottomParsed = parseCssColor(msg.bottomColor);
  const headerParsed = parseCssColor(msg.headerColor);
  const textParsed = parseCssColor(msg.bodyTextColor);

  let hasDarkBodyText = false;
  if (textParsed && textParsed.kind === 'color') {
    const textHex = compositeOverHex(textParsed, '#ffffff');
    hasDarkBodyText = relativeLuminance(textHex) < 0.35;
  }

  let docHex: string | null = null;
  if (htmlParsed && htmlParsed.kind === 'color') {
    docHex = compositeOverHex(htmlParsed, fallbackCanvas);
  }
  if (bodyParsed && bodyParsed.kind === 'color') {
    docHex = compositeOverHex(bodyParsed, docHex ?? fallbackCanvas);
  }
  if (docHex) {
    return { hex: docHex.toLowerCase(), isTransparent: false, hasDarkBodyText };
  }

  if (bottomParsed && bottomParsed.kind === 'color') {
    return {
      hex: compositeOverHex(bottomParsed, fallbackCanvas).toLowerCase(),
      isTransparent: false,
      hasDarkBodyText,
    };
  }
  if (headerParsed && headerParsed.kind === 'color') {
    return {
      hex: compositeOverHex(headerParsed, fallbackCanvas).toLowerCase(),
      isTransparent: false,
      hasDarkBodyText,
    };
  }

  return { hex: null, isTransparent: true, hasDarkBodyText };
}

/**
 * 裁决网页区域舞台画布与底端延伸段的最终背景色：
 *  - 加载中 / 出错 / 进程退出 / 跨页切换尚未采样到新文档颜色时：统一采用 `drawerBackgroundHex`，
 *    与顶部安全区/顶栏及底部渐变遮罩完全一致，消除加载割裂与旧站闪色；
 *  - 已采样到真实网页主体背景色时：直接使用该真实色（深浅模式均尊重网页本体颜色，
 *    使网页与尾端延伸块整体进入底部渐变，同时顶栏仍独立遵守 App 深浅相容规则）；
 *  - 网页本身为全透明画布时：浅色模式或深色浅字直接沿用 `drawerBackgroundHex` 无缝衔接；
 *    仅在深色模式下检测到未设背景的默认暗字网页时回退 `#ffffff`，保证文字可读。
 */
export function resolveCobrowserPageCanvasBg(
  sampledCanvas: CobrowserSampledPageCanvas | null | undefined,
  opts: {
    loading: boolean;
    drawerBackgroundHex: string;
    appIsDark: boolean;
    hasError?: boolean;
  },
): string {
  if (opts.loading || opts.hasError || !sampledCanvas) {
    return opts.drawerBackgroundHex;
  }
  if (sampledCanvas.hex && hexToRgb(sampledCanvas.hex)) {
    return sampledCanvas.hex.toLowerCase();
  }
  if (sampledCanvas.isTransparent && opts.appIsDark && sampledCanvas.hasDarkBodyText) {
    return '#ffffff';
  }
  return opts.drawerBackgroundHex;
}

/**
 * 第二步：按当前 App 深浅主题与实际顶栏前景文字对比度裁决是否跟随网页顶部颜色。
 *  - App 浅色模式：仅当网页色同样明显偏浅（`L >= 0.50`）且与深色前景对比度 `>= 4.5` 时跟随；
 *  - App 深色模式：仅当网页色同样明显偏暗（`L <= 0.08`）且与浅色前景对比度 `>= 4.5` 时跟随；
 *  - 相反极性或中间临界色均返回 `null`，稳健回退到 App 自身主题背景。
 */
export function resolveCompatibleTopChromeTheme(
  sampled: CobrowserSampledSurface | null | undefined,
  opts: {
    appIsDark: boolean;
    /** 实际顶栏标题文字 hex（缺省取高对比度深/浅墨色） */
    headerForegroundHex?: string;
  },
): CobrowserTopChromeTheme | null {
  if (!sampled || !hexToRgb(sampled.hex)) return null;
  const cleanHex = sampled.hex.toLowerCase();
  const lum = relativeLuminance(cleanHex);

  const ink =
    opts.headerForegroundHex && hexToRgb(opts.headerForegroundHex)
      ? opts.headerForegroundHex
      : opts.appIsDark
        ? DEFAULT_LIGHT_INK
        : DEFAULT_DARK_INK;

  if (!opts.appIsDark) {
    // App 浅色模式：只跟随明显浅色且与深色文字满足 WCAG AA 对比度的网页色
    if (lum < COBROWSER_LIGHT_MODE_MIN_LUMINANCE) return null;
    if (contrastRatio(cleanHex, ink) < COBROWSER_MIN_HEADER_CONTRAST) return null;
    return {
      hex: cleanHex,
      isLight: true,
      statusBarStyle: 'dark',
      foregroundColor: ink,
      source: sampled.source,
    };
  }

  // App 深色模式：只跟随明显暗色且与浅色文字满足 WCAG AA 对比度的网页色
  if (lum > COBROWSER_DARK_MODE_MAX_LUMINANCE) return null;
  if (contrastRatio(cleanHex, ink) < COBROWSER_MIN_HEADER_CONTRAST) return null;
  return {
    hex: cleanHex,
    isLight: false,
    statusBarStyle: 'light',
    foregroundColor: ink,
    source: sampled.source,
  };
}

/** 一步解析消息并应用 App 主题相容性裁决的便捷函数。 */
export function resolveCobrowserPageTheme(
  payload: unknown,
  opts: {
    appIsDark: boolean;
    fallbackBaseHex?: string;
    headerForegroundHex?: string;
  },
): CobrowserTopChromeTheme | null {
  const sampled = extractCobrowserSampledSurface(payload, {
    fallbackBaseHex: opts.fallbackBaseHex,
  });
  return resolveCompatibleTopChromeTheme(sampled, {
    appIsDark: opts.appIsDark,
    headerForegroundHex: opts.headerForegroundHex,
  });
}

/**
 * 生成绑定到特定文档世代 `probeToken` 的只读网页顶部颜色采集脚本。
 * - 仅在顶层文档（`window.top === window.self`）执行，跳过所有 iframe；
 * - 不修改网站 DOM，不污染可枚举全局属性，不读取或上报正文/表单/Cookie/query/hash；
 * - 监听 `<head>` meta 变动、`<html>`/`<body>` 样式变动、系统深浅色切换及 SPA `popstate`/`hashchange`；
 * - 同一文档内再次注入（如 SPA 路由切换）会原子切换 activeToken、取消旧路由防抖计时并立即重采，
 *   绝不重复注册 MutationObserver，也不会让旧文档/旧路由迟到消息覆盖新文档。
 */
export function buildCobrowserThemeProbeJs(probeToken: string): string {
  const safeToken = COBROWSER_PROBE_TOKEN_RE.test(probeToken) ? probeToken : 'invalid';
  return `(function(){
  try {
    if (window.top !== window.self) return;
    if (!window.ReactNativeWebView || typeof window.ReactNativeWebView.postMessage !== 'function') return;
    var NEXT_TOKEN = '${safeToken}';
    var PROBE_SYM = typeof Symbol === 'function' ? Symbol.for('flops.cobrowser.themeProbe') : null;
    if (PROBE_SYM && document && document[PROBE_SYM] && typeof document[PROBE_SYM].updateToken === 'function') {
      document[PROBE_SYM].updateToken(NEXT_TOKEN);
      return;
    }
    var SKIP_TAGS = { IMG: 1, VIDEO: 1, CANVAS: 1, IFRAME: 1, SVG: 1, PICTURE: 1 };
    var activeToken = NEXT_TOKEN;
    var boundHref = String(window.location && window.location.href || '');
    var lastSent = '';
    var timer = null;
    var settleTimer = null;

    function readMetaThemeColor() {
      try {
        var metas = document.querySelectorAll('meta[name="theme-color" i]');
        for (var i = 0; i < metas.length; i++) {
          var m = metas[i];
          var content = (m.getAttribute('content') || '').trim();
          if (!content) continue;
          var media = (m.getAttribute('media') || '').trim();
          if (!media || (window.matchMedia && window.matchMedia(media).matches)) {
            return content.slice(0, 64);
          }
        }
      } catch (e) {}
      return '';
    }

    function readTopSurfaceColor() {
      try {
        if (!document.elementFromPoint) return '';
        var w = Math.max(2, window.innerWidth || 0);
        var el = document.elementFromPoint(Math.floor(w / 2), 4);
        var depth = 0;
        while (el && el !== document.documentElement && depth < 12) {
          depth++;
          if (!SKIP_TAGS[el.tagName]) {
            var bg = window.getComputedStyle(el).backgroundColor;
            if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
              return String(bg).slice(0, 64);
            }
          }
          el = el.parentElement;
        }
      } catch (e) {}
      return '';
    }

    function readBottomSurfaceColor() {
      try {
        if (!document.elementFromPoint) return '';
        var w = Math.max(2, window.innerWidth || 0);
        var h = Math.max(8, window.innerHeight || 0);
        var el = document.elementFromPoint(Math.floor(w / 2), h - 8);
        var depth = 0;
        while (el && el !== document.documentElement && depth < 12) {
          depth++;
          if (!SKIP_TAGS[el.tagName]) {
            var cs = window.getComputedStyle(el);
            if (cs.position !== 'fixed' && cs.position !== 'sticky') {
              var bg = cs.backgroundColor;
              if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
                return String(bg).slice(0, 64);
              }
            }
          }
          el = el.parentElement;
        }
      } catch (e) {}
      return '';
    }

    function detectViewportLocked() {
      try {
        var ih = window.innerHeight || 0;
        if (ih <= 0) return false;
        var sy = window.scrollY || window.pageYOffset || 0;
        if (sy > 2) return false;
        var docEl = document.documentElement;
        var body = document.body;
        var docH = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0);
        if (docH > ih + 4) return false;
        var htmlOv = docEl ? String(window.getComputedStyle(docEl).overflowY || '') : '';
        var bodyOv = body ? String(window.getComputedStyle(body).overflowY || '') : '';
        if (htmlOv === 'hidden' || htmlOv === 'clip' || bodyOv === 'hidden' || bodyOv === 'clip') {
          return true;
        }
        var roots = body ? body.children : null;
        if (roots && roots.length > 0 && roots.length <= 8) {
          for (var i = 0; i < roots.length; i++) {
            var c = roots[i];
            if (!c || !c.getBoundingClientRect) continue;
            var r = c.getBoundingClientRect();
            if (r.height >= ih * 0.75) {
              var cOv = String(window.getComputedStyle(c).overflowY || '');
              if (cOv === 'hidden' || cOv === 'clip' || cOv === 'auto' || cOv === 'scroll') {
                if (c.scrollHeight > c.clientHeight + 16) return true;
                var sub = c.querySelectorAll ? c.querySelectorAll('div,main,section,aside') : [];
                for (var j = 0; j < sub.length && j < 40; j++) {
                  var s = sub[j];
                  var sOv = String(window.getComputedStyle(s).overflowY || '');
                  if ((sOv === 'auto' || sOv === 'scroll') && s.scrollHeight > s.clientHeight + 16) {
                    return true;
                  }
                }
              }
            }
          }
        }
      } catch (e) {}
      return false;
    }

    function sample() {
      try {
        if (window.top !== window.self) return;
        // 若同文档 SPA 已发生 pushState/replaceState/hashchange（含仅变 query/hash），
        // 在宿主下发新世代 token 前停止沿用旧 token 上报（boundHref 仅留探针闭包内，绝不上报跨桥）。
        var currentHref = String(window.location && window.location.href || '');
        if (boundHref && currentHref && currentHref !== boundHref) return;
        var origin = String(window.location && window.location.origin || '');
        if (!/^https?:\\/\\//i.test(origin)) return;
        var pathname = String(window.location && window.location.pathname || '/').slice(0, 512);
        var bodyCs = document.body ? window.getComputedStyle(document.body) : null;
        var bodyBg = bodyCs ? String(bodyCs.backgroundColor || '').slice(0, 64) : '';
        var bodyTextColor = bodyCs ? String(bodyCs.color || '').slice(0, 64) : '';
        var htmlBg = document.documentElement ? String(window.getComputedStyle(document.documentElement).backgroundColor || '').slice(0, 64) : '';
        var scheme = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
        var viewportLocked = detectViewportLocked();
        var payload = JSON.stringify({
          type: '${COBROWSER_THEME_MESSAGE_TYPE}',
          token: activeToken,
          isTopFrame: true,
          frameOrigin: origin,
          framePath: pathname,
          metaColor: readMetaThemeColor(),
          headerColor: readTopSurfaceColor(),
          bottomColor: readBottomSurfaceColor(),
          bodyColor: bodyBg,
          htmlColor: htmlBg,
          bodyTextColor: bodyTextColor,
          colorScheme: scheme,
          viewportLocked: viewportLocked
        });
        if (payload !== lastSent) {
          lastSent = payload;
          window.ReactNativeWebView.postMessage(payload);
        }
      } catch (e) {}
    }

    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(sample, 160);
    }

    function updateToken(nextToken) {
      activeToken = nextToken;
      boundHref = String(window.location && window.location.href || '');
      lastSent = '';
      if (timer) { clearTimeout(timer); timer = null; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      sample();
      settleTimer = setTimeout(sample, 450);
    }

    if (PROBE_SYM && document) {
      try { document[PROBE_SYM] = { updateToken: updateToken, sample: sample }; } catch (e) {}
    }

    sample();
    settleTimer = setTimeout(sample, 450);

    if (typeof MutationObserver !== 'undefined') {
      try {
        var obs = new MutationObserver(schedule);
        if (document.head) {
          obs.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['content', 'media', 'name'] });
        }
        if (document.documentElement) {
          obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] });
        }
        if (document.body) {
          obs.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
        }
      } catch (e) {}
    }
    if (window.matchMedia) {
      try {
        var mq = window.matchMedia('(prefers-color-scheme: dark)');
        if (mq.addEventListener) mq.addEventListener('change', schedule);
        else if (mq.addListener) mq.addListener(schedule);
      } catch (e) {}
    }
    if (window.addEventListener) {
      try {
        window.addEventListener('popstate', schedule);
        window.addEventListener('hashchange', schedule);
      } catch (e) {}
    }
  } catch (e) {}
})();true;`;
}

/**
 * Android 专用底部滚动留白样式注入脚本（仅在 Android 使用；iOS 走原生 `contentInset`，零 DOM 修改）：
 *  - 常规文档滚动网页的 `<WebView>` 视口底沿紧贴当前聊天抽屉上沿（完整贯穿整个 96pt 底部渐变与胶囊背后），
 *    由于 `react-native-webview` 在 Android 不支持原生 `contentInset`，此处通过顶层文档单一幂等 `<style>`
 *    在 `html::after` 追加等高透明尾块（96px），尽力保证常规网页页尾可滚出渐变与胶囊上方；
 *  - 根文档锁死视口的应用壳网页（`viewportLocked=true`）已将视口底沿让开底部胶囊条，此处传 0 自动移除尾块；
 *  - 诚实边界：若目标站点启用严格 CSP（禁用内联 `<style>`），该脚本不抛错、不破坏页面，但常规文档页尾在 Android
 *    下可能无法获得该 96px 尾块留白；常规文档页的 `position: fixed; bottom: 0` 在两端仍停在抽屉上沿（受胶囊/渐变部分遮挡）。
 */
export function buildCobrowserAndroidBottomSpacerJs(heightPx: number): string {
  const safePx = Number.isFinite(heightPx) ? Math.max(0, Math.min(2000, Math.round(heightPx))) : 0;
  return `(function(){
  try {
    if (window.top !== window.self) return;
    var id = '__flops_cb_tail_spacer';
    var el = document.getElementById(id);
    if (${safePx} <= 0) {
      if (el && el.parentNode) el.parentNode.removeChild(el);
      return;
    }
    var css = 'html::after{content:"";display:block;height:${safePx}px;background:transparent;pointer-events:none;}';
    if (!el) {
      el = document.createElement('style');
      el.id = id;
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  } catch (e) {}
})();true;`;
}
