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
  | 'error';

export type CobrowserNativeInsetReceipt = {
  applied: boolean;
  appliedBottom: number;
  reason: CobrowserNativeInsetReason;
};

type RawNativeReceipt = {
  applied?: unknown;
  appliedBottom?: unknown;
  reason?: unknown;
};

type FlopsWebViewInsetNativeModule = {
  isObscuredContentInsetsSupported?: boolean;
  setObscuredBottomInset?: (
    nativeId: string,
    bottomInset: number,
  ) => Promise<RawNativeReceipt> | RawNativeReceipt | void;
  cancelObscuredBottomInset?: (nativeId: string) => void;
};

const DEFAULT_APPLY_TIMEOUT_MS = 1500;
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
  'error',
]);

let nextOpaqueTargetSeq = 0;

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

function getNativeModule(): FlopsWebViewInsetNativeModule | null {
  if (Platform.OS !== 'ios') return null;
  const mod = NativeModules?.FlopsWebViewInsetModule as FlopsWebViewInsetNativeModule | undefined;
  return mod && typeof mod.setObscuredBottomInset === 'function' ? mod : null;
}

function normalizeReason(raw: unknown, fallback: CobrowserNativeInsetReason): CobrowserNativeInsetReason {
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
 * 取消指定 `nativeTargetId` 上任何在途的原生异步查找与设置，避免卸载/失权/切账号/重挂载后旧操作落到错误视图。
 */
export function cancelCobrowserObscuredBottomInset(nativeTargetId: string): void {
  const mod = getNativeModule();
  if (!mod || typeof mod.cancelObscuredBottomInset !== 'function') return;
  const safeId = nativeTargetId.trim();
  if (!safeId) return;
  try {
    mod.cancelObscuredBottomInset(safeId);
  } catch {
    // best-effort cancel
  }
}

/**
 * 在支持的 iOS 26+ 宿主体上，向唯一精确 `nativeID`（`RCTViewComponentView.nativeId`）容器内的
 * 唯一附着 `WKWebView` 应用 `obscuredContentInsets.bottom`，并返回经原生回读核验的结构化回执。
 *
 * 任何模块缺失、系统不支持、查找失败、目标歧义、超时或原生异常均明确返回 `applied: false`
 * 及可诊断 `reason`，供调用方保守回退至 96pt `contentInset` 策略。
 */
export async function applyCobrowserObscuredBottomInset(
  nativeTargetId: string,
  bottomInset: number,
  opts?: { timeoutMs?: number },
): Promise<CobrowserNativeInsetReceipt> {
  if (Platform.OS !== 'ios') {
    return { applied: false, appliedBottom: 0, reason: 'unsupported' };
  }
  const mod = getNativeModule();
  if (!mod || !mod.setObscuredBottomInset) {
    return { applied: false, appliedBottom: 0, reason: 'module_missing' };
  }
  if (!mod.isObscuredContentInsetsSupported) {
    return { applied: false, appliedBottom: 0, reason: 'unsupported' };
  }
  const safeId = nativeTargetId.trim();
  if (!safeId) {
    return { applied: false, appliedBottom: 0, reason: 'empty_id' };
  }
  const safeBottom =
    typeof bottomInset === 'number' && Number.isFinite(bottomInset)
      ? Math.max(0, Math.min(400, Math.round(bottomInset)))
      : 0;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_APPLY_TIMEOUT_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rawCall = mod.setObscuredBottomInset(safeId, safeBottom);
    const nativePromise = Promise.resolve(rawCall);
    const timeoutPromise = new Promise<RawNativeReceipt>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        cancelCobrowserObscuredBottomInset(safeId);
        resolve({ applied: false, appliedBottom: 0, reason: 'timeout' });
      }, timeoutMs);
    });

    const raw = await Promise.race([nativePromise, timeoutPromise]);
    if (!raw || typeof raw !== 'object') {
      return { applied: false, appliedBottom: 0, reason: 'error' };
    }
    const applied = raw.applied === true;
    const appliedBottom =
      typeof raw.appliedBottom === 'number' && Number.isFinite(raw.appliedBottom)
        ? Math.max(0, Math.round(raw.appliedBottom))
        : 0;
    const reason = normalizeReason(raw.reason, applied ? 'ok' : 'error');
    if (applied && Math.abs(appliedBottom - safeBottom) <= 1) {
      return { applied: true, appliedBottom, reason: 'ok' };
    }
    return {
      applied: false,
      appliedBottom: 0,
      reason: applied ? 'verify_mismatch' : reason,
    };
  } catch {
    return { applied: false, appliedBottom: 0, reason: 'error' };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}
