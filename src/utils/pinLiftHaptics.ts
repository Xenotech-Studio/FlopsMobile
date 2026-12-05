import { NativeModules, Platform, Vibration } from 'react-native';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';

type FlopsHapticsNativeModule = {
  preparePinLift?: () => void;
  triggerPinLift?: () => void;
  triggerPinMenu?: () => void;
  triggerPinDragGrab?: () => void;
  triggerPinSlotTick?: () => void;
  triggerPinDrop?: () => void;
  triggerDrawerOpen?: () => void;
  triggerDrawerClose?: () => void;
  triggerDrawerThreshold?: () => void;
};

export type DrawerHapticKind = 'open' | 'close' | 'threshold';

type AndroidPredefinedEffectType = 'effectClick' | 'effectHeavyClick' | 'effectTick';

const ANDROID_PREDEFINED_OPTIONS = {
  enableVibrateFallback: false,
  ignoreAndroidSystemSettings: false,
} as const;

function getNativeHapticsModule(): FlopsHapticsNativeModule | undefined {
  return NativeModules?.FlopsHapticsModule as FlopsHapticsNativeModule | undefined;
}

function getAndroidApiLevel(): number {
  const version = Platform.Version;
  if (typeof version === 'number') {
    return Number.isFinite(version) ? version : 0;
  }
  const parsed = parseInt(String(version ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Android crisp haptic dispatcher:
 * 1. Primary (post-rebuild APK): `FlopsHapticsModule.<method>()` -> `View.performHapticFeedback`
 *    with semantic `HapticFeedbackConstants.*` (respects Touch Feedback settings & intensity).
 * 2. Immediate JS fallback (pre-rebuild APK on Android 10 / API 29+): `react-native-haptic-feedback`
 *    predefined hardware effects (`effectClick` / `effectHeavyClick` / `effectTick` ->
 *    `VibrationEffect.createPredefined(...)`). Never uses `longPress`/`clockTick` from that library
 *    because its `VibrateWithHapticConstant` passes the enum int as milliseconds to `v.vibrate(ms)`.
 * 3. Legacy fallback (pre-rebuild APK on Android < 10 / API < 29): short single vibration.
 */
function triggerAndroidSemanticHaptic(
  nativeMethod: Exclude<keyof FlopsHapticsNativeModule, 'preparePinLift'>,
  predefinedEffect: AndroidPredefinedEffectType,
  legacyDurationMs: number,
): void {
  const nativeMod = getNativeHapticsModule();
  const fn = nativeMod?.[nativeMethod];
  if (typeof fn === 'function') {
    fn();
    return;
  }
  if (getAndroidApiLevel() >= 29) {
    ReactNativeHapticFeedback.trigger(predefinedEffect, ANDROID_PREDEFINED_OPTIONS);
    return;
  }
  Vibration.vibrate(legacyDurationMs);
}

/**
 * Pre-warms the iOS Taptic Engine on finger-down (`onBegin`, 260ms before Stage 1 lift)
 * so the Stage 1 transient fires with minimal cold-start latency. No vibration or sound.
 */
export function preparePinLiftHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      const nativeMod = getNativeHapticsModule();
      if (typeof nativeMod?.preparePinLift === 'function') {
        nativeMod.preparePinLift();
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Stage 1 Pinned conversation lift haptic (260ms):
 * - iOS: prefers native `FlopsHapticsModule.triggerPinLift` (pre-warmed single `.rigid`
 *   impact at intensity 1.0, zero audio); falls back to single `'rigid'` via
 *   `react-native-haptic-feedback` if the running dev binary lacks `FlopsHapticsModule`.
 * - Android: native `EFFECT_HEAVY_CLICK` (`USAGE_TOUCH`) via `FlopsHapticsModule`, or
 *   predefined `'effectHeavyClick'` on API 29+ before native rebuild.
 */
export function triggerPinLiftHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      const nativeMod = getNativeHapticsModule();
      if (typeof nativeMod?.triggerPinLift === 'function') {
        nativeMod.triggerPinLift();
        return;
      }
      ReactNativeHapticFeedback.trigger('rigid', { enableVibrateFallback: false });
    } else if (Platform.OS === 'android') {
      triggerAndroidSemanticHaptic('triggerPinLift', 'effectHeavyClick', 10);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Stage 2 Pinned conversation menu haptic (900ms) & normal conversation long-press menu:
 * - iOS: `'impactMedium'` (unchanged).
 * - Android: native `LONG_PRESS` via `FlopsHapticsModule`, or predefined
 *   `EFFECT_HEAVY_CLICK` (`'effectHeavyClick'`) on API 29+ before native rebuild.
 */
export function triggerPinMenuHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      ReactNativeHapticFeedback.trigger('impactMedium', { enableVibrateFallback: false });
    } else if (Platform.OS === 'android') {
      triggerAndroidSemanticHaptic('triggerPinMenu', 'effectHeavyClick', 16);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Menu-to-drag handoff / re-grabbing the floating preview card to reorder:
 * - iOS: `'impactLight'` (unchanged).
 * - Android: native `DRAG_START`/`GESTURE_START`/`CONTEXT_CLICK` via `FlopsHapticsModule`,
 *   or predefined `EFFECT_CLICK` (`'effectClick'`) on API 29+ before native rebuild.
 */
export function triggerPinDragGrabHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: false });
    } else if (Platform.OS === 'android') {
      triggerAndroidSemanticHaptic('triggerPinDragGrab', 'effectClick', 10);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Drag reorder slot crossing / submenu toggle:
 * - iOS: `'selection'` (unchanged).
 * - Android: native `SEGMENT_TICK`/`CLOCK_TICK` via `FlopsHapticsModule`, or predefined
 *   `EFFECT_TICK` (`'effectTick'`) on API 29+ before native rebuild.
 */
export function triggerPinSlotTickHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      ReactNativeHapticFeedback.trigger('selection', { enableVibrateFallback: false });
    } else if (Platform.OS === 'android') {
      triggerAndroidSemanticHaptic('triggerPinSlotTick', 'effectTick', 6);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Drag reorder settle drop:
 * - iOS: `'impactLight'` (unchanged).
 * - Android: native `GESTURE_END`/`CONTEXT_CLICK` via `FlopsHapticsModule`, or predefined
 *   `EFFECT_CLICK` (`'effectClick'`) on API 29+ before native rebuild.
 */
export function triggerPinDropHaptic(): void {
  try {
    if (Platform.OS === 'ios') {
      ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: false });
    } else if (Platform.OS === 'android') {
      triggerAndroidSemanticHaptic('triggerPinDrop', 'effectClick', 8);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Global drawer open / close / swipe-threshold haptic:
 * - iOS: `'impactLight'` with `{ enableVibrateFallback: true }` (100% unchanged).
 * - Android:
 *   - open / close: native `EFFECT_HEAVY_CLICK` (`USAGE_TOUCH`) via `FlopsHapticsModule`,
 *     or predefined `'effectHeavyClick'` on API 29+ before native rebuild.
 *   - swipe threshold: native `GESTURE_THRESHOLD_ACTIVATE`/`CLOCK_TICK`, or predefined
 *     `'effectTick'` on API 29+ before native rebuild.
 */
export function triggerDrawerHaptic(kind: DrawerHapticKind = 'open'): void {
  try {
    if (Platform.OS === 'ios') {
      ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: true });
    } else if (Platform.OS === 'android') {
      if (kind === 'threshold') {
        triggerAndroidSemanticHaptic('triggerDrawerThreshold', 'effectTick', 6);
      } else if (kind === 'close') {
        triggerAndroidSemanticHaptic('triggerDrawerClose', 'effectHeavyClick', 8);
      } else {
        triggerAndroidSemanticHaptic('triggerDrawerOpen', 'effectHeavyClick', 8);
      }
    }
  } catch {
    /* ignore */
  }
}
