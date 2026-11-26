import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import {
  computeActionTrayWidth,
  computeSwipeSnapTarget,
  computeSwipeTranslation,
  getSwipeActionPalette,
  SWIPE_OVERSCROLL_MAX,
  SwipeableConversationRow,
  useConversationSwipeController,
  type ConversationSwipeController,
} from '../src/components/SwipeableConversationRow';
import { ThemeProvider } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('../src/api', () => ({ CONV_LIST_PAGE_SIZE: 20 }));
jest.mock('../src/context/SessionContext', () => ({ useSession: () => ({ session: null }) }));
jest.mock('../src/components/InboxListIndicators', () => ({
  InboxRunSpinner: 'InboxRunSpinner',
  InboxBgTaskIcon: 'InboxBgTaskIcon',
  InboxUnreadCheck: 'InboxUnreadCheck',
}));
jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeChain = () => {
    const chain: Record<string, any> = {};
    for (const m of [
      'enabled',
      'activeOffsetX',
      'failOffsetY',
      'onStart',
      'onUpdate',
      'onEnd',
      'onFinalize',
    ]) {
      chain[m] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: { Pan: makeChain },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (v: number) => v,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (v: unknown) => ({ value: v }),
    withSpring: (v: unknown) => v,
  };
});

function isMonochromeHex(color: string): boolean {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return true; // rgba neutral
  const r = parseInt(m[1], 16);
  const g = parseInt(m[2], 16);
  const b = parseInt(m[3], 16);
  return Math.max(r, g, b) - Math.min(r, g, b) <= 12;
}

test('swipe physics: 1:1 follow within tray, clamped right at 0, bounded rubber-band left, never auto-deletes', () => {
  const trayWidth = computeActionTrayWidth(2);
  expect(trayWidth).toBeGreaterThan(140);
  expect(trayWidth).toBeLessThan(190);

  // Right swipe from closed stays at 0 (no rightward reveal)
  expect(computeSwipeTranslation(0, 45, trayWidth)).toBe(0);
  // 1:1 tracking inside tray width
  expect(computeSwipeTranslation(0, -60, trayWidth)).toBe(-60);
  expect(computeSwipeTranslation(0, -trayWidth, trayWidth)).toBe(-trayWidth);
  // Far overswipe is rubber-banded & capped; snap still lands cleanly on -trayWidth (never triggers delete)
  const overswiped = computeSwipeTranslation(0, -trayWidth - 500, trayWidth);
  expect(overswiped).toBe(-trayWidth - SWIPE_OVERSCROLL_MAX);
  expect(computeSwipeSnapTarget(overswiped, -1200, trayWidth)).toBe(-trayWidth);

  // Flick close & shallow drag snap cleanly to 0
  expect(computeSwipeSnapTarget(-trayWidth + 20, 600, trayWidth)).toBe(0);
  expect(computeSwipeSnapTarget(-20, 0, trayWidth)).toBe(0);
  // Past 42% snaps open
  expect(computeSwipeSnapTarget(-trayWidth * 0.5, 0, trayWidth)).toBe(-trayWidth);
});

test('monochrome palette stays restrained black/white/gray in both light and dark modes', () => {
  for (const isDark of [false, true]) {
    const p = getSwipeActionPalette(isDark);
    for (const val of Object.values(p)) {
      expect(isMonochromeHex(val)).toBe(true);
    }
    expect(p.neutralBg).not.toBe(p.strongBg);
    expect(p.neutralFg).not.toBe(p.neutralBg);
    expect(p.strongFg).not.toBe(p.strongBg);
  }
});

test('single-open coordinator: opening second row closes first; outside tap closes and suppresses tap', async () => {
  let ctrl!: ConversationSwipeController;
  function Harness() {
    ctrl = useConversationSwipeController();
    return null;
  }
  await act(async () => {
    ReactTestRenderer.create(<Harness />);
  });

  const closeA = jest.fn();
  const closeB = jest.fn();
  const unregA = ctrl.registerRow('conv:a', closeA);
  const unregB = ctrl.registerRow('conv:b', closeB);

  ctrl.notifyRowOpened('conv:a');
  expect(ctrl.getOpenRowId()).toBe('conv:a');
  expect(ctrl.isTapSuppressed('conv:b')).toBe(true);
  expect(ctrl.isTapSuppressed('conv:a')).toBe(false);

  // Opening row B closes row A immediately
  ctrl.notifyRowOpening('conv:b');
  expect(closeA).toHaveBeenCalledTimes(1);
  ctrl.notifyRowOpened('conv:b');
  expect(ctrl.getOpenRowId()).toBe('conv:b');

  // Touch inside open row B does NOT close B
  ctrl.markInsideOpenRowTouch({ nativeEvent: { timestamp: 12345 } } as never);
  ctrl.handleOutsideTouchStart({ nativeEvent: { timestamp: 12345 } } as never);
  expect(closeB).not.toHaveBeenCalled();

  // Touch outside (different timestamp, after 32ms window) closes B & suppresses tap
  const origNow = Date.now;
  const base = origNow();
  Date.now = () => base + 100;
  try {
    ctrl.handleOutsideTouchStart({ nativeEvent: { timestamp: 99999 } } as never);
    expect(closeB).toHaveBeenCalledTimes(1);
    expect(ctrl.hasOpenRow()).toBe(false);
    expect(ctrl.isTapSuppressed('conv:a')).toBe(true);
  } finally {
    Date.now = origNow;
  }

  unregA();
  unregB();
});

test('SwipeableConversationRow exposes accessibility custom actions and keeps normal tap/delete confirm semantics', async () => {
  const onOpenConv = jest.fn();
  const onPin = jest.fn();
  const onRequestDelete = jest.fn();

  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:1"
          title="测试对话"
          timeLabel="今天 12:00"
          onPress={onOpenConv}
          testID="row-1"
          actions={[
            { id: 'pin', label: 'Pin', icon: 'pin', tone: 'neutral', onPress: onPin },
            { id: 'delete', label: '删除', icon: 'trash-outline', tone: 'strong', onPress: onRequestDelete },
          ]}
        />
      </ThemeProvider>,
    );
  });

  // Find the Pressable row with accessibilityActions
  const rowPressable = tree.root.find(
    (n) => Array.isArray(n.props.accessibilityActions) && n.props.accessibilityActions.length === 2,
  );
  expect(rowPressable.props.accessibilityActions).toEqual([
    { name: 'pin', label: 'Pin' },
    { name: 'delete', label: '删除' },
  ]);

  // Normal tap opens conversation
  await act(async () => {
    rowPressable.props.onPress();
  });
  expect(onOpenConv).toHaveBeenCalledTimes(1);

  // Accessibility action invokes pin and delete confirmation handler
  await act(async () => {
    rowPressable.props.onAccessibilityAction({ nativeEvent: { actionName: 'pin' } });
    rowPressable.props.onAccessibilityAction({ nativeEvent: { actionName: 'delete' } });
  });
  expect(onPin).toHaveBeenCalledTimes(1);
  expect(onRequestDelete).toHaveBeenCalledTimes(1);

  // Action button press triggers delete confirmation callback (never bypasses modal)
  const delBtn = tree.root.findByProps({ testID: 'row-1-action-delete' });
  await act(async () => {
    delBtn.props.onPress();
  });
  expect(onRequestDelete).toHaveBeenCalledTimes(2);
});
