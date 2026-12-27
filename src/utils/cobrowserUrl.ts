/**
 * CoBrowser URL 安全校验、远端网络可达性分类与手机系统浏览器本地打开封装。
 *
 * 安全边界：
 *  1. 严格白名单：只允许真实 `http:` / `https:` URL 调用系统浏览器；
 *     禁止 `flops:` / `about:` / `chrome:` / `javascript:` / `data:` / `file:` /
 *     `blob:` / `intent:` / `tel:` / `sms:` / `mailto:` 等所有非 http(s) scheme。
 *  2. 凭据零透传：拒绝直接打开包含内嵌 userinfo（`user:pass@host`）的 URL，
 *     并在展示/复制前剥离凭据；绝不向目标 URL 附加 Flops token 或桌面端 Cookie。
 *  3. 远端相对含义不误导：
 *     - `localhost` / `127.0.0.0/8` / `::1` / `0.0.0.0` / `host.docker.internal`
 *       在手机上指向手机自身而非远端电脑，禁止直接本地打开并明确说明原因；
 *     - 私有网段 / 局域网 / 内网域名允许本地尝试打开，但必须显式提示仅当手机与远端电脑
 *       处于同一 Wi-Fi / VPN 时可达。
 *  4. 跨平台打开：不依赖 `Linking.canOpenURL`（Android 11+ 未声明 `<queries>` 时可能误判 false），
 *     通过严格白名单校验后直接调用 `Linking.openURL`，并对无系统浏览器等失败做友好兜底。
 */
import { Linking } from 'react-native';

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
  /** 可安全传给系统浏览器的规范化 http(s) URL；不可打开时为 null。 */
  openUrl: string | null;
  /** 脱敏后用于界面展示的文本（绝不含 user:pass@ 凭据，也不暴露敏感内部页细节）。 */
  displayUrl: string;
  /** 规范化 host（不含端口，IPv6 保留方括号或规范小写），不可解析时为空串。 */
  host: string;
  /** 是否允许调用手机系统浏览器直接打开。 */
  canOpenLocally: boolean;
  /** 是否允许复制脱敏后的 URL（仅标准 http(s) 且不含凭据时为 true）。 */
  canCopyUrl: boolean;
  /** 是否为桌面端默认新标签页 `flops://newtab`。 */
  isNewtab: boolean;
  /** 是否为非加密 http:// 公网或内网地址。 */
  isCleartextHttp: boolean;
  /** 短状态标签（用于卡片徽标），公网 https 为 null。 */
  badge: string | null;
  /** 给用户看的人话说明（明确本地独立登录、网络可达性或禁用原因）。 */
  explanation: string;
};

export type OpenCobrowserUrlResult =
  | { ok: true; openedUrl: string }
  | { ok: false; reason: 'blocked' | 'open_failed'; message: string };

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

/** 解析标准点分十进制 IPv4，以及可能未被 polyfill 归一化的八进制/十六进制/单整数 IPv4。 */
function parseIpv4Octets(rawHost: string): [number, number, number, number] | null {
  const host = rawHost.toLowerCase();
  if (!host || host.includes(':')) return null;

  // 纯十进制/十六进制单整数形式（如 2130706433 / 0x7f000001）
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

/** 展开 IPv6（含 ::ffff:a.b.c.d / ::ffff:7f00:1 等 IPv4 映射）并判定本机回环 / 内网 / 公网。 */
function classifyIpv6Host(rawHost: string): 'loopback' | 'private' | 'public' | null {
  const inner = stripBrackets(rawHost.toLowerCase());
  if (!inner.includes(':')) return null;

  // 去掉 zone index（如 fe80::1%en0）
  const addr = inner.split('%')[0];

  // IPv4-mapped 点分形式：::ffff:127.0.0.1 或 0:0:0:0:0:ffff:192.168.1.1
  const mappedDot = addr.match(/^(?:0*:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDot) {
    const octets = parseIpv4Octets(mappedDot[1]);
    return octets ? classifyIpv4Octets(octets) : 'private';
  }

  // 解析完整 8 组 16-bit hextets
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

  // IPv4-mapped hex 形式：0:0:0:0:0:ffff:xxxx:yyyy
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

  // ULA fc00::/7 (fc00..fdff) 或 link-local fe80::/10 (fe80..febf)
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

  // 单标签主机名（如 http://gitlab/、http://nas:8080）通常是局域网/公司内网服务
  if (!host.includes('.')) {
    return 'private';
  }

  return 'public';
}

function redactUrlCredentials(parsed: URL): string {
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
      openUrl: null,
      displayUrl: '',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '无网址',
      explanation: '这个标签页目前还没有可打开的网页地址。',
    };
  }

  if (hasControlChars(trimmed)) {
    return {
      kind: 'dangerous',
      openUrl: null,
      displayUrl: '已拦截异常地址',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '已禁用',
      explanation: '该地址包含非法控制字符，出于安全原因已禁止在手机浏览器中打开。',
    };
  }

  const schemeMatch = trimmed.match(SCHEME_PREFIX_RE);
  const rawScheme = schemeMatch ? schemeMatch[1].toLowerCase() : '';

  if (rawScheme && INTERNAL_SCHEMES.has(rawScheme)) {
    const normalizedLower = trimmed.replace(/\/+$/, '').toLowerCase();
    const isNewtab = normalizedLower === 'flops://newtab';
    return {
      kind: 'internal',
      openUrl: null,
      displayUrl: isNewtab ? 'flops://newtab' : `${rawScheme}://（电脑端内部页）`,
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab,
      isCleartextHttp: false,
      badge: isNewtab ? '桌面默认页' : '桌面内部页',
      explanation: isNewtab
        ? '这是电脑端 CoBrowser 的新标签默认页，不是可跳转的网页地址，无需在手机浏览器打开。'
        : '这是电脑端浏览器内部页面，仅在桌面端有效，不支持在手机系统浏览器中打开。',
    };
  }

  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return {
      kind: 'dangerous',
      openUrl: null,
      displayUrl: rawScheme ? `${rawScheme}:（不支持的协议）` : '无效网址',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '已禁用',
      explanation: '仅支持打开真实的 http / https 网页链接，非网页协议已禁止直接打开。',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      kind: 'dangerous',
      openUrl: null,
      displayUrl: '无效网址',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '无效链接',
      explanation: '该网页地址格式无效，无法在手机系统浏览器中打开。',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      kind: 'dangerous',
      openUrl: null,
      displayUrl: '已拦截不支持的协议',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '已禁用',
      explanation: '仅支持打开真实的 http / https 网页链接，非网页协议已禁止直接打开。',
    };
  }

  const hostname = (parsed.hostname || '').trim();
  if (!hostname) {
    return {
      kind: 'dangerous',
      openUrl: null,
      displayUrl: '无效网址',
      host: '',
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp: false,
      badge: '无效链接',
      explanation: '该网页地址缺少有效域名，无法在手机系统浏览器中打开。',
    };
  }

  const isCleartextHttp = protocol === 'http:';

  // 严禁转发或展示内嵌账号密码（user:pass@host）
  if (parsed.username || parsed.password) {
    return {
      kind: 'credentials_embedded',
      openUrl: null,
      displayUrl: redactUrlCredentials(parsed),
      host: hostname.toLowerCase(),
      canOpenLocally: false,
      canCopyUrl: false,
      isNewtab: false,
      isCleartextHttp,
      badge: '含凭据已禁用',
      explanation: '该网址包含内嵌账号凭据，为保护隐私已禁止直接打开，也不会跨端传递凭据。',
    };
  }

  const safeHref = parsed.href;
  const hostClass = classifyHostname(hostname);

  if (hostClass === 'loopback') {
    return {
      kind: 'remote_loopback',
      openUrl: null,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canOpenLocally: false,
      canCopyUrl: true,
      isNewtab: false,
      isCleartextHttp,
      badge: '仅远端本机',
      explanation:
        '这是远端电脑本机地址（localhost / 回环地址），仅在那台电脑上可访问。在手机上打开会指向手机自己而非远端电脑，因此已禁用直接打开。',
    };
  }

  if (hostClass === 'private') {
    return {
      kind: 'remote_lan',
      openUrl: safeHref,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canOpenLocally: true,
      canCopyUrl: true,
      isNewtab: false,
      isCleartextHttp,
      badge: '局域网 / 内网',
      explanation:
        '这是远端电脑所在网络的局域网 / 内网地址，仅当手机连在同一 Wi-Fi 或 VPN 时才打得开。打开后会跳到手机系统浏览器独立访问，不同步电脑登录态，也不会改动电脑端标签或 Agent。',
    };
  }

  if (isCleartextHttp) {
    return {
      kind: 'public_http',
      openUrl: safeHref,
      displayUrl: safeHref,
      host: hostname.toLowerCase(),
      canOpenLocally: true,
      canCopyUrl: true,
      isNewtab: false,
      isCleartextHttp: true,
      badge: 'HTTP',
      explanation:
        '将跳出到手机系统浏览器打开（非此处内嵌显示），使用手机本地独立登录态，不共享电脑 Cookie，也不会改动电脑当前标签或 Agent 状态。',
    };
  }

  return {
    kind: 'public_https',
    openUrl: safeHref,
    displayUrl: safeHref,
    host: hostname.toLowerCase(),
    canOpenLocally: true,
    canCopyUrl: true,
    isNewtab: false,
    isCleartextHttp: false,
    badge: null,
    explanation:
      '将跳出到手机系统浏览器打开（非此处内嵌显示），使用手机本地独立登录态，不共享电脑 Cookie，也不会改动电脑当前标签或 Agent 状态。',
  };
}

export async function openCobrowserUrlLocally(
  rawUrl: unknown,
  opener: (url: string) => Promise<unknown> = (u) => Linking.openURL(u),
): Promise<OpenCobrowserUrlResult> {
  const info = classifyCobrowserUrl(rawUrl);
  if (!info.canOpenLocally || !info.openUrl) {
    return {
      ok: false,
      reason: 'blocked',
      message: info.explanation,
    };
  }
  try {
    await opener(info.openUrl);
    return { ok: true, openedUrl: info.openUrl };
  } catch {
    return {
      ok: false,
      reason: 'open_failed',
      message: '无法唤起手机系统浏览器，请确认手机已安装默认浏览器后重试，或复制链接手动打开。',
    };
  }
}
