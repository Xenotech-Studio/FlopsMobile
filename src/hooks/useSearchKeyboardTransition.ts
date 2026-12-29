import { useCallback } from 'react';
import { useKeyboardHandler } from 'react-native-keyboard-controller';
import {
  cancelAnimation,
  runOnJS,
  runOnUI,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';

const NO_KEYBOARD_EVENT_MS = 350;
const FALLBACK_FADE_MS = 160;
const SPRING_SETTLE_GRACE_MS = 400;

type SearchKeyboardTransitionOptions = {
  /** Native reactTag of the search TextInput. Allows UI-thread auto-arming if
   *  UIKit fires keyboardWillShow before TextInput.onFocus reaches JS. */
  inputTarget?: Readonly<{ value: number }>;
  /** Called on JS when native focus on inputTarget auto-arms an opening transition. */
  onAutoOpen?: () => void;
  /** Called on JS when an opening transition actually begins (kb:onStart, fallback, or Reduce Motion). */
  onOpenStart?: () => void;
  /** Optional externally owned progress SharedValue (0..1) so parent chrome (e.g. chat drawer)
   *  moves in exact same-frame UI-thread lockstep with the input bar and OS keyboard. */
  externalProgress?: SharedValue<number>;
};

export function useSearchKeyboardTransition(
  onOpened: () => void,
  onClosed: () => void,
  options?: SearchKeyboardTransitionOptions,
) {
  const inputTarget = options?.inputTarget;
  const onAutoOpen = options?.onAutoOpen;
  const onOpenStart = options?.onOpenStart;
  const reduceMotion = useReducedMotion();
  const internalProgress = useSharedValue(0);
  const progress = options?.externalProgress ?? internalProgress;
  const keyboardProgress = useSharedValue(0);
  const keyboardDirection = useSharedValue(0);
  const keyboardDuration = useSharedValue(0);
  const openKeyboardHeight = useSharedValue(0);
  const sawIntermediateFrame = useSharedValue(false);
  const transition = useSharedValue(0);
  const openKeyboardStart = useSharedValue(0);
  const openOpacity = useSharedValue(0);
  const exitKeyboardStart = useSharedValue(0);
  const exitOpacity = useSharedValue(0);
  const watchdog = useSharedValue(0);
  const notifyOpenStart = useSharedValue(false);

  const settle = useCallback((direction: number) => {
    'worklet';
    cancelAnimation(watchdog);
    transition.value = 0;
    notifyOpenStart.value = false;
    progress.value = direction > 0 ? 1 : 0;
    if (direction < 0) runOnJS(onClosed)();
    else runOnJS(onOpened)();
  }, [notifyOpenStart, onClosed, onOpened, progress, transition, watchdog]);

  const fadeWithoutKeyboard = useCallback((direction: number) => {
    'worklet';
    if (transition.value !== direction) return;
    if (direction > 0 && notifyOpenStart.value && onOpenStart) {
      notifyOpenStart.value = false;
      runOnJS(onOpenStart)();
    }
    progress.value = withTiming(direction > 0 ? 1 : 0, { duration: FALLBACK_FADE_MS }, finished => {
      if (finished && transition.value === direction) settle(direction);
    });
  }, [notifyOpenStart, onOpenStart, progress, settle, transition]);

  const awaitKeyboard = useCallback((direction: number, wait: number) => {
    'worklet';
    cancelAnimation(watchdog);
    watchdog.value = 0;
    watchdog.value = withDelay(wait, withTiming(1, { duration: 0 }, finished => {
      if (finished) fadeWithoutKeyboard(direction);
    }));
  }, [fadeWithoutKeyboard, watchdog]);

  const move = useCallback((height: number, fraction: number) => {
    'worklet';
    const reference = openKeyboardHeight.value;
    const value = reference > 0 && Number.isFinite(height) ? height / reference : fraction;
    if (!Number.isFinite(value)) return;
    const next = Math.max(0, Math.min(1, value));
    const previous = keyboardProgress.value;
    keyboardProgress.value = next;
    const direction = transition.value;
    if (direction === 1) {
      // A reopen can arrive while the keyboard is still dismissing.
      openKeyboardStart.value = Math.min(openKeyboardStart.value, next);
      if (next > previous && next > 0 && (next < 1 || sawIntermediateFrame.value)) {
        sawIntermediateFrame.value = true;
        const span = 1 - openKeyboardStart.value;
        const mapped = span > 0
          ? openOpacity.value + (1 - openOpacity.value) * ((next - openKeyboardStart.value) / span)
          : 1;
        progress.value = Math.max(progress.value, Math.min(1, mapped));
        if (next >= 1) settle(1);
      }
    } else if (direction === -1) {
      // A cancel can arrive while the keyboard is still opening.
      exitKeyboardStart.value = Math.max(exitKeyboardStart.value, next);
      if (next < previous && (next > 0 || sawIntermediateFrame.value) && exitKeyboardStart.value > 0) {
        sawIntermediateFrame.value = true;
        progress.value = exitOpacity.value * (next / exitKeyboardStart.value);
        if (next <= 0) settle(-1);
      }
    }
  }, [exitKeyboardStart, exitOpacity, keyboardProgress, openKeyboardHeight, openKeyboardStart,
    openOpacity, progress, sawIntermediateFrame, settle, transition]);

  useKeyboardHandler({
    onStart: event => {
      'worklet';
      // onStart reports the destination. Only frame events provide current progress.
      const direction = event.progress > 0 ? 1 : -1;
      keyboardDirection.value = direction;
      keyboardDuration.value = event.duration;
      if (direction === 1 && event.height > 0) openKeyboardHeight.value = event.height;
      // Native UITextField focus can start the keyboard on the UI thread before
      // TextInput.onFocus reaches React. Auto-arm immediately when this event
      // belongs to the search input itself so frame 1 drives the crossfade.
      const targetTag = inputTarget ? inputTarget.value : 0;
      if (
        direction === 1 &&
        transition.value === 0 &&
        progress.value < 1 &&
        targetTag > 0 &&
        event.target === targetTag
      ) {
        if (reduceMotion) {
          if (onAutoOpen) runOnJS(onAutoOpen)();
          settle(1);
          return;
        }
        transition.value = 1;
        sawIntermediateFrame.value = false;
        openKeyboardStart.value = keyboardProgress.value;
        openOpacity.value = progress.value;
        if (onAutoOpen) runOnJS(onAutoOpen)();
      }
      if (transition.value === direction) {
        if (direction === 1 && notifyOpenStart.value && onOpenStart) {
          notifyOpenStart.value = false;
          runOnJS(onOpenStart)();
        }
        cancelAnimation(progress);
        awaitKeyboard(direction, Math.max(NO_KEYBOARD_EVENT_MS, event.duration + SPRING_SETTLE_GRACE_MS));
      }
    },
    onMove: event => {
      'worklet';
      move(event.height, event.progress);
    },
    onInteractive: event => {
      'worklet';
      move(event.height, event.progress);
    },
    onEnd: event => {
      'worklet';
      const direction = transition.value;
      const visible = event.height > 0;
      keyboardDirection.value = 0;
      keyboardProgress.value = visible ? 1 : 0;
      if (visible) openKeyboardHeight.value = event.height;
      if (direction === 0 || visible !== (direction > 0)) return;

      // Some IMEs only deliver a terminal event. There is no frame clock to
      // follow in that case, so settle with a UI fade instead of a hard cut.
      if (sawIntermediateFrame.value || progress.value === (visible ? 1 : 0)) {
        settle(direction);
      } else {
        cancelAnimation(watchdog);
        fadeWithoutKeyboard(direction);
      }
    },
  }, [awaitKeyboard, fadeWithoutKeyboard, inputTarget, keyboardDirection, keyboardDuration, keyboardProgress,
    move, notifyOpenStart, onAutoOpen, onOpenStart, openKeyboardHeight, openKeyboardStart, openOpacity, progress,
    reduceMotion, sawIntermediateFrame, settle, transition, watchdog]);

  const request = useCallback((direction: 1 | -1, requestOptions?: { notifyOnStart?: boolean }) => {
    const shouldNotify = Boolean(direction === 1 && requestOptions?.notifyOnStart);
    runOnUI(() => {
      'worklet';
      // Native focus can already have armed the opening transition on the UI
      // thread before React's onFocus reaches JS; keep tracking live frames.
      if (direction === 1 && transition.value === 1) return;
      cancelAnimation(progress);
      cancelAnimation(watchdog);
      transition.value = direction;
      notifyOpenStart.value = shouldNotify;
      sawIntermediateFrame.value = false;
      const current = keyboardProgress.value;
      if (reduceMotion || (direction > 0 && current >= 1 && keyboardDirection.value !== -1)) {
        if (direction > 0 && notifyOpenStart.value && onOpenStart) {
          notifyOpenStart.value = false;
          runOnJS(onOpenStart)();
        }
        settle(direction);
      } else if (direction < 0 && current === 0 && keyboardDirection.value !== 1) {
        fadeWithoutKeyboard(direction);
      } else {
        if (direction > 0) {
          if (keyboardDirection.value === 1 && current > 0 && current < 1) {
            progress.value = Math.max(progress.value, current);
            sawIntermediateFrame.value = true;
            if (notifyOpenStart.value && onOpenStart) {
              notifyOpenStart.value = false;
              runOnJS(onOpenStart)();
            }
          }
          openKeyboardStart.value = current;
          openOpacity.value = progress.value;
        }
        if (direction < 0) {
          exitKeyboardStart.value = current;
          exitOpacity.value = progress.value;
        }
        // Hardware keyboards, older Android and interrupted IME transitions can
        // omit events. This timeout is a fallback, not the animation clock.
        const wait = keyboardDirection.value === direction
          ? Math.max(NO_KEYBOARD_EVENT_MS, keyboardDuration.value + SPRING_SETTLE_GRACE_MS)
          : NO_KEYBOARD_EVENT_MS;
        awaitKeyboard(direction, wait);
      }
    })();
  }, [awaitKeyboard, exitKeyboardStart, exitOpacity, fadeWithoutKeyboard, keyboardDirection,
    keyboardDuration, keyboardProgress, notifyOpenStart, onOpenStart, openKeyboardStart, openOpacity, progress,
    reduceMotion, sawIntermediateFrame, settle, transition, watchdog]);

  const reset = useCallback(() => {
    runOnUI(() => {
      'worklet';
      cancelAnimation(progress);
      cancelAnimation(watchdog);
      transition.value = 0;
      notifyOpenStart.value = false;
      sawIntermediateFrame.value = false;
      progress.value = 0;
    })();
  }, [notifyOpenStart, progress, sawIntermediateFrame, transition, watchdog]);

  return { progress, keyboardProgress, openKeyboardHeight, request, reset };
}
