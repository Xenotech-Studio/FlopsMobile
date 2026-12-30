import { NativeModules, Platform } from 'react-native';

export type CobrowserNativeInsetReason =
  | 'ok'
  | 'unsupported'
  | 'module_missing'
  | 'empty_id'
  | 'not_found'
  | 'webview_not_found'
  | 'ambiguous_target'
  | 'ambiguous_webview'
  | 'verify_mismatch'
  | 'cancelled'
  | 'timeout'
  | 'cleared_fallback'
  | 'clear_unconfirmed'
  | 'error';

export type CobrowserNativeInsetReceipt = {
  applied: boolean;
  appliedBottom: number;
  reason: CobrowserNativeInsetReason;
  requestToken: string;
};

type RawNativeReceipt = {
  applied?: unknown;
  appliedBottom?: unknown;
  reason?: unknown;
  requestToken?: unknown;
};

type FlopsWebViewInsetNativeModule = {
  isObscuredContentInsetsSupported?: boolean;
  isNativeReloadSupported?: boolean;
  setObscuredBottomInset?: (
    nativeId: string,
    bottomInset: number,
    requestToken: string,
  ) => Promise<RawNativeReceipt> | RawNativeReceipt | void;
  cancelObscuredBottomInset?: (nativeId: string, requestToken: string) => void;
  reloadWebView?: (
    nativeId: string,
    expectedInitialUrl: string,
    allowInitialGetReplay: boolean,
    requestToken: string,
  ) => Promise<RawNativeReloadReceipt> | RawNativeReloadReceipt | void;
  cancelReloadWebView?: (nativeId: string, requestToken: string) => void;
};

type FlopsWebViewControlNativeModule = {
  isNativeReloadSupported?: boolean;
  reloadWebView?: (
    nativeId: string,
    expectedInitialUrl: string,
    allowInitialGetReplay: boolean,
    requestToken: string,
  ) => Promise<RawNativeReloadReceipt> | RawNativeReloadReceipt | void;
  cancelReloadWebView?: (nativeId: string, requestToken: string) => void;
};

export type CobrowserNativeReloadMethod =
  | 'wkwebview_reload'
  | 'wkwebview_load_request'
  | 'android_webview_reload'
  | 'android_webview_load_url'
  | 'none';

export type CobrowserNativeReloadReason =
  | 'ok'
  | 'unsupported'
  | 'module_missing'
  | 'empty_id'
  | 'invalid_url'
  | 'not_found'
  | 'webview_not_found'
  | 'not_visible'
  | 'ambiguous_target'
  | 'ambiguous_webview'
  | 'cancelled'
  | 'unsafe_request_semantics'
  | 'reload_unavailable'
  | 'timeout'
  | 'error';

export type CobrowserNativeReloadReceipt = {
  reloaded: boolean;
  method: CobrowserNativeReloadMethod;
  reason: CobrowserNativeReloadReason;
  requestToken: string;
};

type RawNativeReloadReceipt = {
  reloaded?: unknown;
  method?: unknown;
  reason?: unknown;
  requestToken?: unknown;
};

export const COBROWSER_NATIVE_INSET_TIMEOUT_MS = 1500;
const VALID_REASONS = new Set<CobrowserNativeInsetReason>([
  'ok',
  'unsupported',
  'module_missing',
  'empty_id',
  'not_found',
  'webview_not_found',
  'ambiguous_target',
  'ambiguous_webview',
  'verify_mismatch',
  'cancelled',
  'timeout',
  'cleared_fallback',
  'clear_unconfirmed',
  'error',
]);

/**
 * 明确证明原生在触碰 `WKWebView.obscuredContentInsets` 之前即返回失败的 reason 集合。
 * 除该集合外（如 `timeout`、`error`、`verify_mismatch`），均视为“原生可能已完成写入但回执丢失/异常”，
 * 调用方必须按未知/可能已写入处理：先安全取消/显式清零并等待确认，切不可直接切回 96pt 造成叠加。
 */
const PROVABLY_NO_WRITE_REASONS = new Set<CobrowserNativeInsetReason>([
  'unsupported',
  'module_missing',
  'empty_id',
  'not_found',
  'webview_not_found',
  'ambiguous_target',
  'ambiguous_webview',
  'cancelled',
]);

export function mayHaveMutatedNativeObscuredInset(reason: CobrowserNativeInsetReason): boolean {
  return !PROVABLY_NO_WRITE_REASONS.has(reason);
}

let nextOpaqueTargetSeq = 0;
let nextOpaqueRequestSeq = 0;

/**
 * 为单个 WebView 挂载实例生成全局唯一、不含任何敏感信息（不含账号/会话/URL/tabKey）的
 * 不透明原生目标标识，用于绑定 Fabric `nativeID`（`RCTViewComponentView.nativeId`），
 * 避免泄露至 `accessibilityIdentifier` 或在重挂载/多标签间撞名。
 */
export function createOpaqueCobrowserNativeTargetId(): string {
  nextOpaqueTargetSeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `cbwv_${nextOpaqueTargetSeq}_${rand}`;
}

/**
 * 为每一次原生 inset 写入/回滚请求生成独立不透明 requestToken，确保超时或取消仅作用于该次操作，
 * 绝不会误取消同一 `nativeTargetId` 上后续发起的新请求。
 */
export function createOpaqueCobrowserNativeRequestToken(): string {
  nextOpaqueRequestSeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `cbreq_${nextOpaqueRequestSeq}_${rand}`;
}

function getNativeModule(): FlopsWebViewInsetNativeModule | null {
  if (Platform.OS !== 'ios') return null;
  const mod = NativeModules?.FlopsWebViewInsetModule as FlopsWebViewInsetNativeModule | undefined;
  return mod && typeof mod.setObscuredBottomInset === 'function' ? mod : null;
}

function normalizeReason(
  raw: unknown,
  fallback: CobrowserNativeInsetReason,
): CobrowserNativeInsetReason {
  if (typeof raw === 'string' && VALID_REASONS.has(raw as CobrowserNativeInsetReason)) {
    return raw as CobrowserNativeInsetReason;
  }
  return fallback;
}

/**
 * 当前宿主二进制与 iOS 系统版本是否具备原生 `WKWebView.obscuredContentInsets` 能力（iOS 26+）。
 * 注意：此函数仅表示能力可用，是否切换对偶 48pt 留白策略必须等待
 * `applyCobrowserObscuredBottomInset` 返回 `applied === true` 的明确回执后方可启用。
 */
export function isCobrowserObscuredInsetsSupported(): boolean {
  const mod = getNativeModule();
  return Boolean(mod?.isObscuredContentInsetsSupported);
}

/**
 * 取消指定 `nativeTargetId` 上的原生异步查找与设置：
 * - 传入非空 `requestToken`：仅取消匹配该精确 token 的单次在途操作（防止旧请求超时误杀新请求）；
 * - 不传或传空串：取消该实例上全部在途操作（仅用于卸载/失权/切账号/实例销毁）。
 */
export function cancelCobrowserObscuredBottomInset(
  nativeTargetId: string,
  requestToken = '',
): void {
  const mod = getNativeModule();
  if (!mod || typeof mod.cancelObscuredBottomInset !== 'function') return;
  const safeId = nativeTargetId.trim();
  if (!safeId) return;
  const safeToken = requestToken.trim();
  try {
    mod.cancelObscuredBottomInset(safeId, safeToken);
  } catch {
    // best-effort cancel
  }
}

/**
 * 在支持的 iOS 26+ 宿主体上，使用独立 `requestToken` 向唯一精确 `nativeID`
 * （`RCTViewComponentView.nativeId`）容器内的唯一附着 `WKWebView` 应用 `obscuredContentInsets.bottom`，
 * 并返回经原生回读核验的结构化回执。
 *
 * - 超时仅按本次 `requestToken` 精确取消，绝不误取消同实例上后续发起的新请求；
 * - 任何模块缺失、系统不支持、查找失败、目标歧义、超时、token 不匹配或原生异常均明确返回
 *   `applied: false` 及可诊断 `reason`。
 */
export async function applyCobrowserObscuredBottomInset(
  nativeTargetId: string,
  bottomInset: number,
  opts?: { timeoutMs?: number; requestToken?: string },
): Promise<CobrowserNativeInsetReceipt> {
  const requestToken =
    typeof opts?.requestToken === 'string' && opts.requestToken.trim()
      ? opts.requestToken.trim()
      : createOpaqueCobrowserNativeRequestToken();

  if (Platform.OS !== 'ios') {
    return { applied: false, appliedBottom: 0, reason: 'unsupported', requestToken };
  }
  const mod = getNativeModule();
  if (!mod || !mod.setObscuredBottomInset) {
    return { applied: false, appliedBottom: 0, reason: 'module_missing', requestToken };
  }
  if (!mod.isObscuredContentInsetsSupported) {
    return { applied: false, appliedBottom: 0, reason: 'unsupported', requestToken };
  }
  const safeId = nativeTargetId.trim();
  if (!safeId) {
    return { applied: false, appliedBottom: 0, reason: 'empty_id', requestToken };
  }
  const safeBottom =
    typeof bottomInset === 'number' && Number.isFinite(bottomInset)
      ? Math.max(0, Math.min(400, Math.round(bottomInset)))
      : 0;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : COBROWSER_NATIVE_INSET_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rawCall = mod.setObscuredBottomInset(safeId, safeBottom, requestToken);
    const nativePromise = Promise.resolve(rawCall);
    const timeoutPromise = new Promise<RawNativeReceipt>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        // 严格按本次 requestToken 取消，绝不误取消同 nativeTargetId 上后续发起的新请求
        cancelCobrowserObscuredBottomInset(safeId, requestToken);
        resolve({ applied: false, appliedBottom: 0, reason: 'timeout', requestToken });
      }, timeoutMs);
    });

    const raw = await Promise.race([nativePromise, timeoutPromise]);
    if (!raw || typeof raw !== 'object') {
      return { applied: false, appliedBottom: 0, reason: 'error', requestToken };
    }
    if (
      typeof raw.requestToken === 'string' &&
      raw.requestToken.trim() &&
      raw.requestToken.trim() !== requestToken
    ) {
      return { applied: false, appliedBottom: 0, reason: 'cancelled', requestToken };
    }
    const applied = raw.applied === true;
    const appliedBottom =
      typeof raw.appliedBottom === 'number' && Number.isFinite(raw.appliedBottom)
        ? Math.max(0, Math.round(raw.appliedBottom))
        : 0;
    const reason = normalizeReason(raw.reason, applied ? 'ok' : 'error');
    if (applied && Math.abs(appliedBottom - safeBottom) <= 1) {
      return { applied: true, appliedBottom, reason: 'ok', requestToken };
    }
    return {
      applied: false,
      appliedBottom: reason === 'verify_mismatch' ? appliedBottom : 0,
      reason: applied ? 'verify_mismatch' : reason,
      requestToken,
    };
  } catch {
    cancelCobrowserObscuredBottomInset(safeId, requestToken);
    return { applied: false, appliedBottom: 0, reason: 'error', requestToken };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * 显式清除存活原生 `WKWebView` 上已写入的 `obscuredContentInsets.bottom` 至 `0` 并等待回读确认。
 * 调用方只有在收到 `applied === true && appliedBottom === 0` 回执后，才可将 JS `contentInset.bottom`
 * 安全切回 96pt 回退策略；若清除本身无法确认，则严禁切回 96pt 以避免与残留原生 inset 叠加。
 */
export function clearCobrowserObscuredBottomInset(
  nativeTargetId: string,
  opts?: { timeoutMs?: number; requestToken?: string },
): Promise<CobrowserNativeInsetReceipt> {
  return applyCobrowserObscuredBottomInset(nativeTargetId, 0, opts);
}

const VALID_RELOAD_METHODS = new Set<CobrowserNativeReloadMethod>([
  'wkwebview_reload',
  'wkwebview_load_request',
  'android_webview_reload',
  'android_webview_load_url',
  'none',
]);

const VALID_RELOAD_REASONS = new Set<CobrowserNativeReloadReason>([
  'ok',
  'unsupported',
  'module_missing',
  'empty_id',
  'invalid_url',
  'not_found',
  'webview_not_found',
  'not_visible',
  'ambiguous_target',
  'ambiguous_webview',
  'cancelled',
  'unsafe_request_semantics',
  'reload_unavailable',
  'timeout',
  'error',
]);

/**
 * 明确证明原生在派发 `WKWebView.reload()` / `WKWebView.load(...)` / Android `WebView.reload()` / `loadUrl()`
 * 之前即已终止的 reason 集合。
 * 除该集合外（尤其是 `timeout` 与 `error`），原生命令可能已在主线程执行（仅回执延迟/丢失）或仍在排队，
 * 调用方严禁再补发 `webView.reload()`，以严格保证单次用户操作至多一次派发。
 */
const PROVABLY_NOT_DISPATCHED_RELOAD_REASONS = new Set<CobrowserNativeReloadReason>([
  'unsupported',
  'module_missing',
  'empty_id',
  'invalid_url',
  'not_found',
  'webview_not_found',
  'not_visible',
  'ambiguous_target',
  'ambiguous_webview',
  'cancelled',
  'unsafe_request_semantics',
  'reload_unavailable',
]);

export function mayHaveDispatchedNativeReload(reason: CobrowserNativeReloadReason): boolean {
  return !PROVABLY_NOT_DISPATCHED_RELOAD_REASONS.has(reason);
}

function normalizedHttpComparableKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || parsed.username || parsed.password) return null;
    const defaultPort = scheme === 'https:' ? '443' : '80';
    const portPart = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : '';
    const pathPart = parsed.pathname || '/';
    const queryPart = parsed.search || '';
    return `${scheme}//${host}${portPart}${pathPart}${queryPart}`;
  } catch {
    return null;
  }
}

/**
 * 忽略 `#fragment` 比较两个 http(s) URL 是否指向同一 HTTP 请求目标（区分 query、path、port、host、scheme）。
 */
export function cobrowserUrlsMatchIgnoringFragment(a: string, b: string): boolean {
  const ka = normalizedHttpComparableKey(a);
  const kb = normalizedHttpComparableKey(b);
  return ka !== null && kb !== null && ka === kb;
}

/**
 * 严格校验 React Native WebView `source` 是否为纯无头无体 GET URI 请求（不含 html / method!=GET / body / headers）。
 * 只有满足该条件且未发生未提交重定向或表单提交时，原生在 `currentItem == nil` 下才允许原位重放初始 GET。
 */
export function isPlainGetWebViewSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false;
  const rec = source as Record<string, unknown>;
  if (typeof rec.html === 'string' && rec.html.trim().length > 0) return false;
  if (typeof rec.uri !== 'string' || normalizedHttpComparableKey(rec.uri) === null) return false;
  if (typeof rec.method === 'string') {
    const m = rec.method.trim().toUpperCase();
    if (m.length > 0 && m !== 'GET') return false;
  } else if (rec.method !== undefined && rec.method !== null) {
    return false;
  }
  if (typeof rec.body === 'string' && rec.body.length > 0) return false;
  if (rec.body !== undefined && rec.body !== null && typeof rec.body !== 'string') return false;
  if (rec.headers !== undefined && rec.headers !== null) {
    if (Array.isArray(rec.headers)) {
      if (rec.headers.length > 0) return false;
    } else if (typeof rec.headers === 'object') {
      if (Object.keys(rec.headers as Record<string, unknown>).length > 0) return false;
    } else {
      return false;
    }
  }
  return true;
}

function getNativeReloadModule():
  | {
      reloadWebView: (
        nativeId: string,
        expectedInitialUrl: string,
        allowInitialGetReplay: boolean,
        requestToken: string,
      ) => Promise<RawNativeReloadReceipt> | RawNativeReloadReceipt | void;
      cancelReloadWebView?: (nativeId: string, requestToken: string) => void;
    }
  | null {
  if (Platform.OS === 'ios') {
    const mod = NativeModules?.FlopsWebViewInsetModule as FlopsWebViewInsetNativeModule | undefined;
    return mod && typeof mod.reloadWebView === 'function'
      ? {
          reloadWebView: mod.reloadWebView.bind(mod),
          cancelReloadWebView:
            typeof mod.cancelReloadWebView === 'function'
              ? mod.cancelReloadWebView.bind(mod)
              : undefined,
        }
      : null;
  }
  if (Platform.OS === 'android') {
    const mod = NativeModules?.FlopsWebViewControlModule as
      | FlopsWebViewControlNativeModule
      | undefined;
    return mod && typeof mod.reloadWebView === 'function'
      ? {
          reloadWebView: mod.reloadWebView.bind(mod),
          cancelReloadWebView:
            typeof mod.cancelReloadWebView === 'function'
              ? mod.cancelReloadWebView.bind(mod)
              : undefined,
        }
      : null;
  }
  return null;
}

/**
 * 取消原生主线程上尚未执行的刷新命令：
 * - 传入非空 `requestToken`：仅精确取消该次刷新命令（如超时或被新刷新取代）；
 * - 传入空串：使该 `nativeTargetId` 上此前已入队的全部刷新命令失效（用于隐藏/退后台/撤权/切会话/卸载/停止加载）。
 * 诚实异步边界：若原生主线程在取消到达前已调用 `reload()`/`load(...)`，无法跨线程撤回已发出的导航。
 */
export function cancelCobrowserReloadNative(nativeTargetId: string, requestToken = ''): void {
  const mod = getNativeReloadModule();
  if (!mod || typeof mod.cancelReloadWebView !== 'function') return;
  const safeId = nativeTargetId.trim();
  const safeToken = requestToken.trim();
  if (!safeId && !safeToken) return;
  try {
    mod.cancelReloadWebView(safeId, safeToken);
  } catch {
    // best-effort cancel
  }
}

/**
 * 当前宿主二进制是否提供权威原生零重建刷新能力：
 * - iOS：`FlopsWebViewInsetModule.reloadWebView`（按 `WKWebView.backForwardList.currentItem` 权威决策
 *   `reload()` vs 经严格语义校验的初始纯 GET `loadRequest:`，无需猜测 `onLoadEnd`、绝不重建已提交页面）；
 * - Android：`FlopsWebViewControlModule.reloadWebView`（按 `WebView.copyBackForwardList().currentItem`
 *   权威决策 `reload()` vs 经严格语义校验的初始纯 GET `loadUrl()`）。
 */
export function isCobrowserNativeReloadSupported(): boolean {
  return getNativeReloadModule() !== null;
}

export async function reloadCobrowserWebViewNative(
  nativeTargetId: string,
  expectedInitialUrl: string,
  opts?: { allowInitialGetReplay?: boolean; timeoutMs?: number; requestToken?: string },
): Promise<CobrowserNativeReloadReceipt> {
  const requestToken =
    typeof opts?.requestToken === 'string' && opts.requestToken.trim()
      ? opts.requestToken.trim()
      : createOpaqueCobrowserNativeRequestToken();

  if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
    return { reloaded: false, method: 'none', reason: 'unsupported', requestToken };
  }
  const mod = getNativeReloadModule();
  if (!mod) {
    return { reloaded: false, method: 'none', reason: 'module_missing', requestToken };
  }
  const safeId = nativeTargetId.trim();
  if (!safeId) {
    return { reloaded: false, method: 'none', reason: 'empty_id', requestToken };
  }
  const safeExpectedUrl = typeof expectedInitialUrl === 'string' ? expectedInitialUrl.trim() : '';
  const allowInitialGetReplay = opts?.allowInitialGetReplay === true;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : COBROWSER_NATIVE_INSET_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rawCall = mod.reloadWebView(safeId, safeExpectedUrl, allowInitialGetReplay, requestToken);
    const nativePromise = Promise.resolve(rawCall);
    const timeoutPromise = new Promise<RawNativeReloadReceipt>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        // 精确取消该次 requestToken（若原生主线程尚未执行将直接丢弃；若已执行则调用方严禁重投）
        cancelCobrowserReloadNative(safeId, requestToken);
        resolve({ reloaded: false, method: 'none', reason: 'timeout', requestToken });
      }, timeoutMs);
    });
    const raw = await Promise.race([nativePromise, timeoutPromise]);
    if (!raw || typeof raw !== 'object') {
      return { reloaded: false, method: 'none', reason: 'error', requestToken };
    }
    if (
      typeof raw.requestToken === 'string' &&
      raw.requestToken.trim() &&
      raw.requestToken.trim() !== requestToken
    ) {
      return { reloaded: false, method: 'none', reason: 'cancelled', requestToken };
    }
    const reloaded = raw.reloaded === true;
    const method: CobrowserNativeReloadMethod =
      typeof raw.method === 'string' &&
      VALID_RELOAD_METHODS.has(raw.method as CobrowserNativeReloadMethod)
        ? (raw.method as CobrowserNativeReloadMethod)
        : 'none';
    const reason: CobrowserNativeReloadReason =
      typeof raw.reason === 'string' &&
      VALID_RELOAD_REASONS.has(raw.reason as CobrowserNativeReloadReason)
        ? (raw.reason as CobrowserNativeReloadReason)
        : reloaded
          ? 'ok'
          : 'error';
    return { reloaded, method, reason, requestToken };
  } catch {
    cancelCobrowserReloadNative(safeId, requestToken);
    return { reloaded: false, method: 'none', reason: 'error', requestToken };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}
