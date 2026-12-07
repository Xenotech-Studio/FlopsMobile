import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

const DEFAULT_IOS_DISMISS_TAIL_MS = 250;
const RECENT_TOUCH_RELEASE_WINDOW_MS = 150;
const DEFAULT_Z_INDEX = 9000;
const DEFAULT_ELEVATION = 9000;

export interface UseNativeMenuBackdropOptions {
  /** Mirror open state into row-tap guards (e.g. ConversationContext.setMenuOpen). */
  onOpenChange?: (open: boolean) => void;
  /** Fallback tail duration on iOS before auto-releasing the backdrop after dismiss. */
  dismissTailMs?: number;
}

export interface NativeMenuBackdropController {
  /** Whether the fullscreen transparent tap-catcher backdrop should be mounted. */
  backdropActive: boolean;
  /** Wire to BouncyButton/AnimatedCircleButton/Fab `onMenuWillShow` or MenuView `onOpenMenu`. */
  onNativeMenuOpen: () => void;
  /** Wire to BouncyButton/AnimatedCircleButton/Fab `onMenuDidDismiss` or MenuView `onCloseMenu`. */
  onNativeMenuClose: () => void;
  /**
   * Call immediately when the user picks a real menu item (`onMenuAction` / `onPressAction`).
   * Clears the backdrop with zero post-dismiss dead zone so sheets / search / navigation react immediately.
   */
  consumeNativeMenuAction: () => void;
  /**
   * Pass to `MenuDismissBackdrop`'s `onTouchEnd` in `mode="native-menu"`.
   * Once the penetrating outside tap finishes (`onResponderRelease` / `onResponderTerminate`),
   * releases the backdrop right away so the user's very next tap works without waiting for the fallback timer.
   */
  onBackdropTouchEnd: () => void;
}

/**
 * Shared lifecycle guard for native iOS UIMenu triggers (`AnimatedCircleButton` / `Fab` /
 * `HeaderCircleButton` on iOS 26+ and `@react-native-menu/menu` `MenuView` on iOS < 26).
 *
 * UIKit pull-down menus do not prevent app-layer React Native touch handlers (`Pressable`,
 * `TouchableOpacity`, rows, RNGH) from receiving an outside dismiss tap. Mounting a fullscreen
 * transparent responder view while the menu is open consumes that outside tap without blocking
 * UIKit's higher-layer menu platter or drag-to-select, and clears as soon as the consumed touch
 * ends (or on menu item selection, with a 250ms fallback timer for non-touch dismissals).
 */
export function useNativeMenuBackdrop(
  options?: UseNativeMenuBackdropOptions,
): NativeMenuBackdropController {
  const dismissTailMs = options?.dismissTailMs ?? DEFAULT_IOS_DISMISS_TAIL_MS;
  const onOpenChangeRef = useRef(options?.onOpenChange);
  onOpenChangeRef.current = options?.onOpenChange;

  const [backdropActive, setBackdropActive] = useState(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef(false);
  const dismissingRef = useRef(false);
  const touchReleasedAtRef = useRef(0);

  const clearDismissTimer = useCallback(() => {
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, []);

  const deactivateBackdrop = useCallback(() => {
    clearDismissTimer();
    activeRef.current = false;
    dismissingRef.current = false;
    touchReleasedAtRef.current = 0;
    setBackdropActive(false);
  }, [clearDismissTimer]);

  const onNativeMenuOpen = useCallback(() => {
    clearDismissTimer();
    activeRef.current = true;
    dismissingRef.current = false;
    touchReleasedAtRef.current = 0;
    setBackdropActive(true);
    onOpenChangeRef.current?.(true);
  }, [clearDismissTimer]);

  const onNativeMenuClose = useCallback(() => {
    onOpenChangeRef.current?.(false);
    if (!activeRef.current) return;

    if (Platform.OS !== 'ios') {
      deactivateBackdrop();
      return;
    }

    const releasedRecently =
      touchReleasedAtRef.current > 0 &&
      Date.now() - touchReleasedAtRef.current <= RECENT_TOUCH_RELEASE_WINDOW_MS;
    if (releasedRecently) {
      deactivateBackdrop();
      return;
    }

    dismissingRef.current = true;
    clearDismissTimer();
    dismissTimerRef.current = setTimeout(() => {
      dismissTimerRef.current = null;
      activeRef.current = false;
      dismissingRef.current = false;
      touchReleasedAtRef.current = 0;
      setBackdropActive(false);
    }, dismissTailMs);
  }, [clearDismissTimer, deactivateBackdrop, dismissTailMs]);

  const consumeNativeMenuAction = useCallback(() => {
    const wasActive = activeRef.current;
    deactivateBackdrop();
    if (wasActive) {
      onOpenChangeRef.current?.(false);
    }
  }, [deactivateBackdrop]);

  const onBackdropTouchEnd = useCallback(() => {
    touchReleasedAtRef.current = Date.now();
    if (dismissingRef.current) {
      deactivateBackdrop();
    }
  }, [deactivateBackdrop]);

  useEffect(() => {
    return () => {
      clearDismissTimer();
      if (activeRef.current) {
        activeRef.current = false;
        onOpenChangeRef.current?.(false);
      }
    };
  }, [clearDismissTimer]);

  return {
    backdropActive,
    onNativeMenuOpen,
    onNativeMenuClose,
    consumeNativeMenuAction,
    onBackdropTouchEnd,
  };
}

export interface MenuDismissBackdropProps {
  visible: boolean;
  /**
   * - `'popover'`: JS-rendered dropdown/popover backdrop (Android / fallback). Captures outside
   *   taps & drags and calls `onDismiss` on release, with TalkBack/VoiceOver dismiss button role.
   * - `'native-menu'`: iOS native UIMenu tap-catcher. Consumes penetrating outside touches without
   *   interfering with UIKit's modal menu accessibility focus, and notifies `onTouchEnd` on release/terminate.
   */
  mode?: 'popover' | 'native-menu';
  /**
   * When true, keeps the host View mounted while `visible=false` and toggles `pointerEvents`
   * instead of unmounting. Eliminates Android Fabric view creation/destruction jank during
   * 80ms popover open animations while preserving identical hit-test capture when visible.
   */
  alwaysMounted?: boolean;
  /** Called on responder release in `'popover'` mode to close the JS menu. */
  onDismiss?: () => void;
  /** Called on responder release/terminate in `'native-menu'` mode to clear the backdrop early. */
  onTouchEnd?: () => void;
  accessibilityLabel?: string;
  testID?: string;
  zIndex?: number;
  elevation?: number;
}

/**
 * Fullscreen transparent responder layer that swallows outside taps and drags while a menu is open.
 * Uses `rgba(0,0,0,0.001)` (visually invisible) rather than `'transparent'` so Android's view
 * hierarchy never skips hit-testing on the backdrop.
 */
export const MenuDismissBackdrop = React.memo(function MenuDismissBackdrop({
  visible,
  mode = 'popover',
  alwaysMounted = false,
  onDismiss,
  onTouchEnd,
  accessibilityLabel = '关闭菜单',
  testID,
  zIndex = DEFAULT_Z_INDEX,
  elevation = DEFAULT_ELEVATION,
}: MenuDismissBackdropProps) {
  if (!visible && !alwaysMounted) return null;

  const isPopover = mode === 'popover';
  const active = visible;
  const handleRelease = active ? (isPopover ? onDismiss : onTouchEnd) : undefined;
  const handleTerminate = active ? (isPopover ? undefined : onTouchEnd) : undefined;

  return (
    <View
      testID={testID}
      accessible={isPopover && active}
      accessibilityRole={isPopover && active ? 'button' : undefined}
      accessibilityLabel={isPopover && active ? accessibilityLabel : undefined}
      importantForAccessibility={isPopover ? (active ? 'yes' : 'no-hide-descendants') : 'no'}
      accessibilityElementsHidden={!isPopover || !active}
      collapsable={false}
      pointerEvents={active ? 'auto' : 'none'}
      style={[
        StyleSheet.absoluteFill,
        styles.backdrop,
        !active ? styles.inactive : null,
        zIndex !== DEFAULT_Z_INDEX || elevation !== DEFAULT_ELEVATION
          ? { zIndex, elevation }
          : null,
      ]}
      onStartShouldSetResponder={() => active}
      onMoveShouldSetResponder={() => active}
      onResponderTerminationRequest={() => false}
      onResponderRelease={handleRelease}
      onResponderTerminate={handleTerminate}
    />
  );
});

const styles = StyleSheet.create({
  backdrop: {
    backgroundColor: 'rgba(0,0,0,0.001)',
    zIndex: DEFAULT_Z_INDEX,
    elevation: DEFAULT_ELEVATION,
  },
  inactive: {
    elevation: 0,
    zIndex: -1,
  },
});
