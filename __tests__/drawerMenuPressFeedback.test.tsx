import React from 'react';
import { StyleSheet, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  DrawerContent,
  MENU_ROW_PRESS_CANCEL_SLOP,
  MENU_ROW_PRESS_RELEASE_MS,
  getDrawerRowPressOverlayColor,
} from '../src/screens/shell/DrawerContent';
import { DrawerProvider, type DrawerHandle } from '../src/screens/shell/DrawerContext';
import type { DrawerActive } from '../src/navigation/types';
import { darkColors, lightColors } from '../src/theme/appColors';

type CapturedManualGesture = {
  cancelsTouchesInView?: boolean;
  shouldCancelWhenOutside?: boolean;
  callbacks: Record<string, (...args: any[]) => any>;
};

let mockIsDark = false;
let mockReduceMotion = false;
let mockManualGestures: CapturedManualGesture[] = [];
let mockTimingCalls: Array<{ toValue: unknown; config: unknown }> = [];
let mockCancelCalls = 0;

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
}));

jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  Gesture: {
    Pan: () => {
      const chain: any = new Proxy({}, { get: () => () => chain });
      return chain;
    },
    Manual: () => {
      const entry: CapturedManualGesture = { callbacks: {} };
      mockManualGestures.push(entry);
      const chain: any = {
        cancelsTouchesInView: (val: boolean) => {
          entry.cancelsTouchesInView = val;
          return chain;
        },
        shouldCancelWhenOutside: (val: boolean) => {
          entry.shouldCancelWhenOutside = val;
          return chain;
        },
        onTouchesDown: (cb: (...args: any[]) => any) => {
          entry.callbacks.onTouchesDown = cb;
          return chain;
        },
        onTouchesMove: (cb: (...args: any[]) => any) => {
          entry.callbacks.onTouchesMove = cb;
          return chain;
        },
        onTouchesUp: (cb: (...args: any[]) => any) => {
          entry.callbacks.onTouchesUp = cb;
          return chain;
        },
        onTouchesCancelled: (cb: (...args: any[]) => any) => {
          entry.callbacks.onTouchesCancelled = cb;
          return chain;
        },
        onFinalize: (cb: (...args: any[]) => any) => {
          entry.callbacks.onFinalize = cb;
          return chain;
        },
      };
      return chain;
    },
  },
}));

jest.mock('react-native-reanimated', () => {
  const ReactMock = require('react');
  const { View: RNView } = require('react-native');
  return {
    __esModule: true,
    default: { View: RNView },
    cancelAnimation: () => {
      mockCancelCalls += 1;
    },
    useReducedMotion: () => mockReduceMotion,
    useSharedValue: (initial: unknown) => ReactMock.useRef({ value: initial }).current,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => ({ __animatedStyleGetter: fn }),
    withSpring: (value: unknown) => value,
    withTiming: (toValue: unknown, config?: unknown) => {
      mockTimingCalls.push({ toValue, config });
      return toValue;
    },
    runOnJS: (fn: unknown) => fn,
  };
});

jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('../src/components/Skeleton', () => ({ DrawerProjectsSkeleton: () => null }));
jest.mock('../src/components/BouncyGlassCard', () => ({ BouncyGlassCard: require('react-native').View }));
jest.mock('../src/components/AnimatedCircleButton', () => ({ IS_IOS_LIQUID_GLASS: true }));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const { darkColors: dark, lightColors: light } = require('../src/theme/appColors');
    return {
      colors: mockIsDark ? dark : light,
      isDark: mockIsDark,
    };
  },
}));
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({
    session: { user_id: 'u1', server_base_url: 'https://example.test/', access_token: 'tok' },
    serverBaseUrl: 'https://example.test/',
  }),
}));
jest.mock('../src/api', () => ({
  getCurrentUserInfo: jest.fn(() => Promise.resolve(null)),
}));
jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({
    projects: [{ id: 'p1', name: '项目A' }],
    loadProjects: jest.fn(() => Promise.resolve()),
  }),
}));

function makeDrawer(active: DrawerActive, setActive = jest.fn()): DrawerHandle {
  return {
    open: jest.fn(),
    close: jest.fn(),
    toggle: jest.fn(),
    active,
    setActive,
    presentProfileSheet: jest.fn(),
  };
}

function getRowAndOverlay(tree: TestRenderer.ReactTestRenderer, label: string) {
  const pressables = tree.root.findAll(
    (node) => node.props.accessibilityRole === 'button' && typeof node.props.onPress === 'function',
  );
  const index = pressables.findIndex((p) => p.props.accessibilityLabel === label);
  expect(index).toBeGreaterThanOrEqual(0);
  const pressable = pressables[index];
  const overlay = pressable.findAllByType(View).find((v) => {
    const styles = Array.isArray(v.props.style) ? v.props.style : [v.props.style];
    return styles.some((s: any) => s && typeof s.__animatedStyleGetter === 'function');
  });
  expect(overlay).toBeDefined();
  const overlayStyles = Array.isArray(overlay!.props.style)
    ? overlay!.props.style
    : [overlay!.props.style];
  const getter = overlayStyles.find((s: any) => s && typeof s.__animatedStyleGetter === 'function')
    .__animatedStyleGetter as () => { opacity: number };
  const flatOverlay = StyleSheet.flatten(
    overlayStyles.filter((s: any) => !s?.__animatedStyleGetter),
  );
  const flatRow = StyleSheet.flatten(pressable.props.style);
  const gesture = mockManualGestures[index];
  expect(gesture).toBeDefined();
  return { pressable, overlay: overlay!, readOpacity: () => getter().opacity, flatOverlay, flatRow, gesture };
}

beforeEach(() => {
  mockIsDark = false;
  mockReduceMotion = false;
  mockManualGestures = [];
  mockTimingCalls = [];
  mockCancelCalls = 0;
});

test('MenuRow reaches peak press opacity immediately on touch-down without blocking parent gestures, and recovers cleanly on release', async () => {
  const setActive = jest.fn();
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <DrawerProvider value={makeDrawer({ kind: 'today' }, setActive)}>
        <DrawerContent />
      </DrawerProvider>,
    );
  });

  const { pressable, readOpacity, gesture } = getRowAndOverlay(tree, '全部会话');
  const manager = { activate: jest.fn(), fail: jest.fn() };

  // Must remain passive so ScrollView scroll and drawer left-swipe are never blocked.
  expect(gesture.cancelsTouchesInView).toBe(false);
  expect(gesture.shouldCancelWhenOutside).toBe(true);
  expect(readOpacity()).toBe(0);

  // Measure row layout and press down.
  act(() => {
    pressable.props.onLayout({ nativeEvent: { layout: { width: 260, height: 48 } } });
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 100, y: 24 }], allTouches: [{ x: 100, y: 24 }] },
      manager,
    );
  });

  // Immediate peak on frame 0: NO withTiming ramp-in, NO manager.activate().
  expect(readOpacity()).toBe(1);
  expect(mockTimingCalls).toHaveLength(0);
  expect(manager.activate).not.toHaveBeenCalled();

  // Release: settles via release timing and fails manual recognizer to reset cleanly.
  act(() => {
    gesture.callbacks.onTouchesUp({ numberOfTouches: 0, changedTouches: [], allTouches: [] }, manager);
    gesture.callbacks.onFinalize();
  });
  expect(mockTimingCalls).toEqual([{ toValue: 0, config: { duration: MENU_ROW_PRESS_RELEASE_MS } }]);
  expect(readOpacity()).toBe(0);
  expect(manager.fail).toHaveBeenCalled();

  // Rapid second press cancels any in-flight release and hits peak immediately again.
  const cancelsBefore = mockCancelCalls;
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 100, y: 24 }], allTouches: [{ x: 100, y: 24 }] },
      manager,
    );
  });
  expect(mockCancelCalls).toBeGreaterThan(cancelsBefore);
  expect(readOpacity()).toBe(1);

  act(() => tree.unmount());
});

test('MenuRow clears press feedback immediately on drag-out, scroll/swipe slop, touch cancel, and multi-touch', async () => {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <DrawerProvider value={makeDrawer({ kind: 'today' })}>
        <DrawerContent />
      </DrawerProvider>,
    );
  });

  const { pressable, readOpacity, gesture } = getRowAndOverlay(tree, '项目A');
  act(() => {
    pressable.props.onLayout({ nativeEvent: { layout: { width: 260, height: 48 } } });
  });

  // 1) Small wobble within slop keeps peak press active; moving past slop cancels immediately without timing lag.
  const m1 = { activate: jest.fn(), fail: jest.fn() };
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 100, y: 24 }], allTouches: [{ x: 100, y: 24 }] },
      m1,
    );
    gesture.callbacks.onTouchesMove(
      { numberOfTouches: 1, changedTouches: [{ x: 104, y: 26 }], allTouches: [{ x: 104, y: 26 }] },
      m1,
    );
  });
  expect(readOpacity()).toBe(1);

  act(() => {
    gesture.callbacks.onTouchesMove(
      {
        numberOfTouches: 1,
        changedTouches: [{ x: 100, y: 24 + MENU_ROW_PRESS_CANCEL_SLOP + 2 }],
        allTouches: [{ x: 100, y: 24 + MENU_ROW_PRESS_CANCEL_SLOP + 2 }],
      },
      m1,
    );
  });
  expect(readOpacity()).toBe(0);
  expect(mockTimingCalls).toHaveLength(0);
  expect(m1.fail).toHaveBeenCalled();

  // 2) Dragging outside row bounds cancels immediately.
  const m2 = { activate: jest.fn(), fail: jest.fn() };
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 10, y: 4 }], allTouches: [{ x: 10, y: 4 }] },
      m2,
    );
    gesture.callbacks.onTouchesMove(
      { numberOfTouches: 1, changedTouches: [{ x: 10, y: -2 }], allTouches: [{ x: 10, y: -2 }] },
      m2,
    );
  });
  expect(readOpacity()).toBe(0);
  expect(m2.fail).toHaveBeenCalled();

  // 3) System/parent gesture cancellation (e.g. drawer swipe or ScrollView takeover) clears immediately.
  const m3 = { activate: jest.fn(), fail: jest.fn() };
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 100, y: 24 }], allTouches: [{ x: 100, y: 24 }] },
      m3,
    );
    gesture.callbacks.onTouchesCancelled({ numberOfTouches: 0, changedTouches: [], allTouches: [] }, m3);
  });
  expect(readOpacity()).toBe(0);
  expect(mockTimingCalls).toHaveLength(0);
  expect(m3.fail).toHaveBeenCalled();

  // 4) Multi-touch down never highlights.
  const m4 = { activate: jest.fn(), fail: jest.fn() };
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 2, changedTouches: [{ x: 100, y: 24 }], allTouches: [{ x: 100, y: 24 }, { x: 140, y: 24 }] },
      m4,
    );
  });
  expect(readOpacity()).toBe(0);
  expect(m4.fail).toHaveBeenCalled();

  act(() => tree.unmount());
});

test.each([false, true])('MenuRow distinguishes pressed feedback from selected state in light and dark themes (isDark=%s)', async (dark) => {
  mockIsDark = dark;
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <DrawerProvider value={makeDrawer({ kind: 'today' })}>
        <DrawerContent />
      </DrawerProvider>,
    );
  });

  const activeRow = getRowAndOverlay(tree, '今天');
  const inactiveRow = getRowAndOverlay(tree, '全部会话');

  // Selected row keeps existing active background fill; unselected row has no base fill.
  expect(activeRow.flatRow.backgroundColor).toBe(dark ? darkColors.surfaceMuted : '#e1e1e4');
  expect(inactiveRow.flatRow.backgroundColor).toBeUndefined();

  // Press overlays are distinct between active and inactive rows, and non-transparent in both themes.
  expect(activeRow.flatOverlay.backgroundColor).toBe(getDrawerRowPressOverlayColor(dark, true));
  expect(inactiveRow.flatOverlay.backgroundColor).toBe(getDrawerRowPressOverlayColor(dark, false));
  expect(activeRow.flatOverlay.backgroundColor).not.toBe(inactiveRow.flatOverlay.backgroundColor);

  // Already-active row still hits full press overlay peak on touch-down, then restores cleanly.
  const manager = { activate: jest.fn(), fail: jest.fn() };
  act(() => {
    activeRow.gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 50, y: 20 }], allTouches: [{ x: 50, y: 20 }] },
      manager,
    );
  });
  expect(activeRow.readOpacity()).toBe(1);
  expect(activeRow.pressable.props.accessibilityState).toEqual({ selected: true });
  expect(inactiveRow.pressable.props.accessibilityState).toEqual({ selected: false });
  expect(activeRow.pressable.props.accessibilityRole).toBe('button');
  expect(activeRow.pressable.props.accessibilityLabel).toBe('今天');

  act(() => tree.unmount());
});

test('MenuRow honors Reduce Motion on release and supports non-touch Pressable fallback', async () => {
  mockReduceMotion = true;
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <DrawerProvider value={makeDrawer({ kind: 'today' })}>
        <DrawerContent />
      </DrawerProvider>,
    );
  });

  const { pressable, readOpacity, gesture } = getRowAndOverlay(tree, '文档');
  const manager = { activate: jest.fn(), fail: jest.fn() };

  // Non-touch fallback (accessibility/keyboard) reaches peak immediately and resets without timing under Reduce Motion.
  act(() => pressable.props.onPressIn());
  expect(readOpacity()).toBe(1);
  act(() => pressable.props.onPressOut());
  expect(readOpacity()).toBe(0);
  expect(mockTimingCalls).toHaveLength(0);

  // Touch path under Reduce Motion also resets straight to 0 on lift without withTiming.
  act(() => {
    gesture.callbacks.onTouchesDown(
      { numberOfTouches: 1, changedTouches: [{ x: 40, y: 20 }], allTouches: [{ x: 40, y: 20 }] },
      manager,
    );
    gesture.callbacks.onTouchesUp({ numberOfTouches: 0, changedTouches: [], allTouches: [] }, manager);
  });
  expect(readOpacity()).toBe(0);
  expect(mockTimingCalls).toHaveLength(0);

  act(() => tree.unmount());
});
