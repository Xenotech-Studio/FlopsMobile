import { NativeModules, Platform } from 'react-native';

type FlopsWebViewInsetNativeModule = {
  isObscuredContentInsetsSupported?: boolean;
  setObscuredBottomInset?: (viewIdentifier: string, bottomInset: number) => void;
};

function getNativeModule(): FlopsWebViewInsetNativeModule | null {
  if (Platform.OS !== 'ios') return null;
  const mod = NativeModules?.FlopsWebViewInsetModule as FlopsWebViewInsetNativeModule | undefined;
  return mod && typeof mod.setObscuredBottomInset === 'function' ? mod : null;
}

/**
 * 当前宿主二进制与 iOS 系统版本是否支持原生 `WKWebView.obscuredContentInsets`（iOS 26+）。
 * - 支持时：由 WebKit 原生在保持 WebView 整框延伸至抽屉上沿的同时，将 CSS 布局视口
 *   （`100%`/`100vh`/`100dvh`/`position: fixed; bottom: 0`）收缩避让底部悬浮胶囊，
 *   且文档滚动内容仍可在胶囊与渐变背后流畅呈现，零 DOM 启发式、零域名特判；
 * - 不支持时（iOS 15–18、Android 或尚未重编原生包的旧二进制）：安全回退至纯 JS 既有行为。
 */
export function isCobrowserObscuredInsetsSupported(): boolean {
  const mod = getNativeModule();
  return Boolean(mod?.isObscuredContentInsetsSupported);
}

/**
 * 在支持的 iOS 26+ 宿主体上为指定 `testID`（UIKit `accessibilityIdentifier`）容器内的 `WKWebView`
 * 设置底部 `obscuredContentInsets`，其余平台/版本静默返回 false。
 */
export function applyCobrowserObscuredBottomInset(
  viewIdentifier: string,
  bottomInset: number,
): boolean {
  const mod = getNativeModule();
  if (!mod || !mod.isObscuredContentInsetsSupported || !mod.setObscuredBottomInset) {
    return false;
  }
  const safeId = viewIdentifier.trim();
  if (!safeId) return false;
  const safeBottom =
    typeof bottomInset === 'number' && Number.isFinite(bottomInset)
      ? Math.max(0, Math.round(bottomInset))
      : 0;
  try {
    mod.setObscuredBottomInset(safeId, safeBottom);
    return true;
  } catch {
    return false;
  }
}
