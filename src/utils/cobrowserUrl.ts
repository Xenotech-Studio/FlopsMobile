/**
 * CoBrowser 应用内 WebView URL 安全校验、远端网络语义分类与导航/弹窗拦截规则。
 *
 * 安全与隐私边界：
 *  1. 严格白名单：应用内 WebView 仅允许加载真实 `http:` / `https:` 网页；
 *     禁止 `flops:` / `about:` / `chrome:` / `javascript:` / `data:` / `file:` /
 *     `blob:` / `intent:` / `tel:` / `sms:` / `mailto:` 等非 http(s) 协议及含控制字符的地址。
 *  2. 内嵌 userinfo 拦截：拒绝加载或暴露含 `user:pass@host` 的 URL，并在展示文本中剥离 userinfo。
 *     注意：URL 的 query/fragment 本身可能含站点参数或临时 token，本模块完整保留而不擅自截断，
 *     同时绝不向任何 WebView 请求附加 Flops Bearer token 或桌面端 Cookie。
 *  3. 远端相对语义不误导：
 *     - `localhost` / `127.0.0.0/8` / `::1` / `0.0.0.0` / `host.docker.internal`
 *       在手机本地 WebView 加载会指向手机自身而非远端电脑，禁止加载并明确说明原因；
 *     - 内网 / 局域网地址允许在手机本地 WebView 尝试加载，但明确提示其相对远端电脑所在网络，
 *       能否访问取决于手机当前网络连通性。
 *  4. 网页内部跳转与弹窗拦截（`decideWebViewNavigation`）：
 *     - 主框架跳转 / 弹窗（`window.open` / `target="_blank"`）严格走白名单；
 *     - 子框架（iframe）允许 `about:blank` / `about:srcdoc`，仍严格拦截危险协议、`flops://`、
 *       `localhost`/回环与内嵌 userinfo。
 */

export type CobrowserUrlKind =
  | 'empty'
  | 'internal'
  | 'dangerous'
  | 'credentials_embedded'
  | 'remote_loopback'
  | 'remote_lan'
  | 'public_https'
  | 'public_http';

export type CobrowserUrlClassification = {
  kind: CobrowserUrlKind;
  /** 可安全交由应用内 WebView 加载的完整规范化 http(s) URL（不截断）；不可加载时为 null。 */
  loadUrl: string | null;
  /** 用于界面完整展示的文本（绝不含 user:pass@ userinfo，不擅自截断有效 http(s) URL）。 */
  displayUrl: string;
  /** 规范化 host（不含端口），不可解析时为空串。 */
  host: string;
  /** 是否允许在手机应用内 WebView 中加载。 */
  canLoadInWebView: boolean;
  /** 是否为桌面端默认新标签页 `flops://newtab`。 */
  isNewtab: boolean;
  /** 是否为非加密 http:// 地址（明文传输，可能被窃听或篡改；旧版未重编 iOS 原生二进制仍可能受 ATS 限制）。 */
  isCleartextHttp: boolean;
  /** 是否包含 query 或 fragment。 */
  hasQueryOrFragment: boolean;
  /** 短状态标签（用于工具栏/提示徽标），公网 https 为 null。 */
  badge: string | null;
  /** 给用户看的精简人话说明。 */
  explanation: string;
};

export type WebViewNavigationDecision =
  | { allow: true; normalizedUrl: string | null }
  | { allow: false; kind: CobrowserUrlKind; reason: string };

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const SCHEME_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

const INTERNAL_SCHEMES = new Set([
  'flops',
  'about',
  'chrome',
  'edge',
  'devtools',
  'chrome-extension',
  'moz-extension',
  'safari-extension',
  'view-source',
]);

const INTRANET_TLDS = [
  '.local',
  '.lan',
  '.internal',
  '.home.arpa',
  '.intranet',
  '.corp',
  '.home',
  '.localdomain',
];

const DOCKER_LOCAL_HOSTS = new Set([
  'host.docker.internal',
  'gateway.docker.internal',
  'host.containers.internal',
]);

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIpv4Octets(rawHost: string): [number, number, number, number] | null {
  const host = rawHost.toLowerCase();
  if (!host || host.includes(':')) return null;

  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    const n = host.startsWith('0x') ? Number.parseInt(host.slice(2), 16) : Number.parseInt(host, 10);
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) return null;
    return [
      Math.floor(n / 16777216) % 256,
      Math.floor(n / 65536) % 256,
      Math.floor(n / 256) % 256,
      n % 256,
    ];
  }

  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!part) return null;
    let val: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part, 8);
    } else if (/^\d+$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0 || val > 255) return null;
    nums.push(val);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function classifyIpv4Octets(octets: [number, number, number, number]): 'loopback' | 'private' | 'public' {
  const [a, b] = octets;
  if (a === 127 || a === 0) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  return 'public';
}

function classifyIpv6Host(rawHost: string): 'loopback' | 'private' | 'public' | null {
  const inner = stripBrackets(rawHost.toLowerCase());
  if (!inner.includes(':')) return null;

  const addr = inner.split('%')[0];

  const mappedDot = addr.match(/^(?:0*:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDot) {
    const octets = parseIpv4Octets(mappedDot[1]);
    return octets ? classifyIpv4Octets(octets) : 'private';
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const missing = 8 - (left.length + right.length);
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    hextets.push(Number.parseInt(g, 16));
  }

  const allZeroPrefix6 =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  if (allZeroPrefix6 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) {
    return 'loopback';
  }

  const isV4MappedHex =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (isV4MappedHex) {
    const octets: [number, number, number, number] = [
      Math.floor(hextets[6] / 256) % 256,
      hextets[6] % 256,
      Math.floor(hextets[7] / 256) % 256,
      hextets[7] % 256,
    ];
    return classifyIpv4Octets(octets);
  }

  const first = hextets[0];
  if (first >= 0xfc00 && first <= 0xfdff) return 'private';
  if (first >= 0xfe80 && first <= 0xfebf) return 'private';

  return 'public';
}

function classifyHostname(rawHostname: string): 'loopback' | 'private' | 'public' {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return 'loopback';

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'localhost.localdomain' ||
    DOCKER_LOCAL_HOSTS.has(host)
  ) {
    return 'loopback';
  }

  const ipv6 = classifyIpv6Host(host);
  if (ipv6) return ipv6;

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return classifyIpv4Octets(ipv4);

  if (INTRANET_TLDS.some((suffix) => host.endsWith(suffix))) {
    return 'private';
  }

  if (!host.includes('.')) {
    return 'private';
  }

  return 'public';
}

function redactUrlUserinfo(parsed: URL): string {
  const host = parsed.host || parsed.hostname;
  if (host) {
    return `${parsed.protocol}//${host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return parsed.href.replace(/^(https?:\/\/)[^/@]+@/i, '$1');
}

export function classifyCobrowserUrl(rawUrl: unknown): CobrowserUrlClassification {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return {
      kind: 'empty',
      loadUrl: null,
      displayUrl: '',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '无网址',
      explanation: '这个标签页目前还没有可加载的网页地址。',
    };
  }

  if (hasControlChars(trimmed)) {
    return {
      kind: 'dangerous',
      loadUrl: null,
      displayUrl: '已拦截异常地址',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '已禁用',
      explanation: '该地址包含非法控制字符，出于安全原因已禁止在应用内浏览器中加载。',
    };
  }

  const schemeMatch = trimmed.match(SCHEME_PREFIX_RE);
  const rawScheme = schemeMatch ? schemeMatch[1].toLowerCase() : '';

  if (rawScheme && INTERNAL_SCHEMES.has(rawScheme)) {
    const normalizedLower = trimmed.replace(/\/+$/, '').toLowerCase();
    const isNewtab = normalizedLower === 'flops://newtab';
    return {
      kind: 'internal',
      loadUrl: null,
      displayUrl: isNewtab ? 'flops://newtab' : `${rawScheme}://（电脑端内部页）`,
      host: '',
      canLoadInWebView: false,
      isNewtab,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: isNewtab ? '桌面默认页' : '桌面内部页',
      explanation: isNewtab
        ? '这是电脑端 CoBrowser 的新标签默认页，不是可加载的外部网页。'
        : '这是电脑端浏览器内部页面，仅在桌面端有效，不支持在手机应用内浏览器加载。',
    };
  }

  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return {
      kind: 'dangerous',
      loadUrl: null,
      displayUrl: rawScheme ? `${rawScheme}:（不支持的协议）` : '无效网址',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '已禁用',
      explanation: '仅支持在应用内浏览器加载真实的 http / https 网页，非网页协议已禁止。',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      kind: 'dangerous',
      loadUrl: null,
      displayUrl: '无效网址',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '无效链接',
      explanation: '该网页地址格式无效，无法在应用内浏览器加载。',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      kind: 'dangerous',
      loadUrl: null,
      displayUrl: '已拦截不支持的协议',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '已禁用',
      explanation: '仅支持在应用内浏览器加载真实的 http / https 网页，非网页协议已禁止。',
    };
  }

  const hostname = (parsed.hostname || '').trim();
  if (!hostname) {
    return {
      kind: 'dangerous',
      loadUrl: null,
      displayUrl: '无效网址',
      host: '',
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      badge: '无效链接',
      explanation: '该网页地址缺少有效域名，无法在应用内浏览器加载。',
    };
  }

  const isCleartextHttp = protocol === 'http:';
  const hasQueryOrFragment = Boolean(parsed.search || parsed.hash);

  if (parsed.username || parsed.password) {
    return {
      kind: 'credentials_embedded',
      loadUrl: null,
      displayUrl: redactUrlUserinfo(parsed),
      host: hostname.toLowerCase(),
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp,
      hasQueryOrFragment,
      badge: '含内嵌凭据已禁用',
      explanation: '该网址包含内嵌用户名/密码（userinfo），为保护隐私已禁止在应用内浏览器加载。',
    };
  }

  const safeHref = parsed.href;
  const hostClass = classifyHostname(hostname);

  if (hostClass === 'loopback') {
    return {
      kind: 'remote_loopback',
      loadUrl: null,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canLoadInWebView: false,
      isNewtab: false,
      isCleartextHttp,
      hasQueryOrFragment,
      badge: '仅远端本机',
      explanation:
        '这是远端电脑本机回环地址，在手机本地加载会指向手机自身而非远端电脑，已禁止加载。',
    };
  }

  if (hostClass === 'private') {
    return {
      kind: 'remote_lan',
      loadUrl: safeHref,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canLoadInWebView: true,
      isNewtab: false,
      isCleartextHttp,
      hasQueryOrFragment,
      badge: '内网 / 局域网',
      explanation:
        '该地址属于内网/局域网范围（相对远端电脑所在网络），手机本地加载能否连通取决于当前网络；使用手机本地独立登录态，不共享电脑 Cookie，也不改动电脑端或 Agent。',
    };
  }

  if (isCleartextHttp) {
    return {
      kind: 'public_http',
      loadUrl: safeHref,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canLoadInWebView: true,
      isNewtab: false,
      isCleartextHttp: true,
      hasQueryOrFragment,
      badge: 'HTTP',
      explanation:
        '非加密 HTTP 网页，传输内容可能被窃听或篡改，请避免在此输入密码或敏感信息。页面在手机应用内本地加载，使用独立登录态与 Cookie，不附带 Flops 授权，也不改动电脑端标签或 Agent。',
    };
  }

  return {
    kind: 'public_https',
    loadUrl: safeHref,
    displayUrl: safeHref,
    host: hostname.toLowerCase(),
    canLoadInWebView: true,
    isNewtab: false,
    isCleartextHttp: false,
    hasQueryOrFragment,
    badge: null,
    explanation:
      '页面在手机应用内本地加载，使用手机本地独立登录态与 Cookie，不共享电脑端登录态，不附带 Flops 授权，也不会改动电脑当前标签或 Agent 状态。',
  };
}

/**
 * 规整地址栏手工输入的网址：
 *  - 若无协议且不含空白/控制字符且形如域名或主机（不以 `//` 开头），默认补 `https://`；
 *  - 最终一律走 `classifyCobrowserUrl` 严格白名单校验（拦截危险协议、内部页、localhost、userinfo）。
 */
export function normalizeAddressBarInput(rawInput: string): CobrowserUrlClassification {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return classifyCobrowserUrl('');
  if (hasControlChars(trimmed) || /\s/.test(trimmed)) {
    return classifyCobrowserUrl(trimmed);
  }
  if (SCHEME_PREFIX_RE.test(trimmed) || trimmed.startsWith('//')) {
    return classifyCobrowserUrl(trimmed);
  }
  return classifyCobrowserUrl(`https://${trimmed}`);
}

/**
 * WebView 导航 / 弹窗拦截决策（用于 `onShouldStartLoadWithRequest` 与 `onOpenWindow`）。
 *
 * - 主框架或弹窗：严格仅放行 `classifyCobrowserUrl(url).canLoadInWebView === true`；
 * - 非弹窗子框架（iframe）：额外放行 `about:blank` / `about:srcdoc`，其余同样严格拦截
 *   `flops://`、危险协议、`localhost`/回环与内嵌 userinfo。
 */
export function decideWebViewNavigation(
  rawUrl: unknown,
  opts?: { isTopFrame?: boolean; isPopup?: boolean },
): WebViewNavigationDecision {
  const isTopFrame = opts?.isTopFrame !== false;
  const isPopup = opts?.isPopup === true;
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';

  if (!isTopFrame && !isPopup) {
    const lower = trimmed.toLowerCase();
    if (lower === 'about:blank' || lower === 'about:srcdoc') {
      return { allow: true, normalizedUrl: lower };
    }
  }

  const info = classifyCobrowserUrl(trimmed);
  if (info.canLoadInWebView && info.loadUrl) {
    return { allow: true, normalizedUrl: info.loadUrl };
  }
  return {
    allow: false,
    kind: info.kind,
    reason: info.explanation,
  };
}

/** 尝试将明文 http:// 升级为 https://（供 iOS ATS 拦截明文 HTTP 时一键重试）。 */
export function upgradeHttpToHttpsUrl(rawUrl: string): string | null {
  const info = classifyCobrowserUrl(rawUrl);
  if (!info.canLoadInWebView || !info.loadUrl || !info.isCleartextHttp) return null;
  const upgraded = info.loadUrl.replace(/^http:\/\//i, 'https://');
  const check = classifyCobrowserUrl(upgraded);
  return check.canLoadInWebView && check.loadUrl ? check.loadUrl : null;
}
