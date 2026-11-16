import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Gesture } from 'react-native-gesture-handler';
import { runOnJS, runOnUI, useSharedValue } from 'react-native-reanimated';
import { AppState } from 'react-native';

/** Clamp against the content pane, not the window: sidebar toggles change capacity. */
export function collabColumnWidth(width: number, ratio: number): number {
  'worklet';
  const minimum = Math.min(320, width / 2);
  return Math.max(minimum, Math.min(width - minimum, width * ratio));
}

export function collabWorkspaceActive(
  presumedAvailable: boolean,
  dismissedPreference: boolean,
  sideBySide: boolean,
): boolean {
  return presumedAvailable && (sideBySide || !dismissedPreference);
}

/** One UI-owned snapshot keeps shell, frozen layout and transform atomic. */
export type CollabColumnPresentation = {
  enabled: boolean; defer: boolean; host: number; ratio: number;
  left: number; right: number; live: number; originX: number;
  phase: 'idle' | 'dragging' | 'settling'; generation: number; ready: string[];
};

export function useCollabColumns(enabled = true, deferLayout = true) {
  const presentation = useSharedValue<CollabColumnPresentation>({
    enabled, defer: deferLayout, host: 0, ratio: 3 / 5,
    left: 0, right: 0, live: 0, originX: 0, phase: 'idle', generation: 0, ready: [],
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const scheduleClear = useCallback((generation: number, delay: number) => {
    if (!mounted.current) return;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      runOnUI((token: number) => {
        'worklet';
        const s = presentation.value;
        if (s.generation === token && s.phase === 'settling') {
          presentation.value = { ...s, phase: 'idle' };
        }
      })(generation);
    }, delay);
  }, [presentation]);
  const finish = useCallback((absoluteX?: number) => {
    'worklet';
    const s = presentation.value;
    if (s.phase !== 'dragging') return;
    const generation = s.generation + 1;
    const live = absoluteX === undefined ? s.live
      : collabColumnWidth(s.host, s.ratio + (absoluteX - s.originX) / s.host);
    // Frozen width and transform denominator change in the SAME UI transaction.
    presentation.value = { ...s, live, left: live, right: s.host - live,
      ratio: live / s.host, phase: 'settling', generation, ready: [] };
    runOnJS(scheduleClear)(generation, 600);
  }, [presentation, scheduleClear]);
  useEffect(() => {
    runOnUI((active: boolean, defer: boolean) => {
      'worklet';
      const s = presentation.value;
      const live = collabColumnWidth(s.host, s.ratio);
      presentation.value = { ...s, enabled: active, defer, live, left: live,
        right: s.host - live, phase: 'idle', generation: s.generation + 1, ready: [] };
    })(enabled, deferLayout);
  }, [enabled, deferLayout, presentation]);
  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') runOnUI(finish)();
    });
    return () => {
      mounted.current = false;
      subscription.remove();
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [finish]);
  const setHostWidth = useCallback((host: number) => {
    if (!Number.isFinite(host) || host <= 0) return;
    runOnUI((next: number) => {
      'worklet';
      const s = presentation.value;
      if (next === s.host) return;
      const live = collabColumnWidth(next, s.ratio);
      // Capacity changes cancel the old gesture coordinate space and its timers.
      presentation.value = { ...s, host: next, live, left: live, right: next - live,
        phase: 'idle', generation: s.generation + 1, ready: [] };
    })(host);
  }, [presentation]);
  const onContentLayout = useCallback((pane: string, measuredWidth: number) => {
    runOnUI((part: string, width: number) => {
      'worklet';
      const s = presentation.value;
      if (!s.enabled || s.phase !== 'settling') return;
      const expected = part === 'left' ? s.left : s.right;
      if (Math.abs(width - expected) > 1) return;
      if (s.ready.includes(part)) return;
      const ready = [...s.ready, part];
      presentation.value = { ...s, ready };
      if (ready.length === 3) runOnJS(scheduleClear)(s.generation, 80);
    })(pane, measuredWidth);
  }, [presentation, scheduleClear]);
  const gesture = useMemo(() => Gesture.Pan().enabled(enabled).minDistance(0)
    // Keep the shared native DividerHandle's touch-down/up spring alive.
    .cancelsTouchesInView(false)
    .onBegin(event => {
      const s = presentation.value;
      if (!s.enabled || s.host <= 0) return;
      presentation.value = { ...s, originX: event.absoluteX, phase: 'dragging', generation: s.generation + 1, ready: [] };
    })
    .onUpdate(event => {
      const s = presentation.value;
      if (!s.enabled || s.phase !== 'dragging') return;
      const live = collabColumnWidth(s.host, s.ratio + (event.absoluteX - s.originX) / s.host);
      presentation.value = { ...s, live,
        left: s.defer ? s.left : live, right: s.defer ? s.right : s.host - live };
    })
    .onFinalize((event, success) => {
      // Use window coordinates: the handle itself moves, and recognizers may
      // reset translation at activation. Include the final touch on release.
      finish(success ? event.absoluteX : undefined);
    }), [enabled, presentation, finish]);
  return { presentation, gesture, setHostWidth, onContentLayout };
}
