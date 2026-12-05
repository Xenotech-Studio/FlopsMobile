import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import {
  buildHorizontalEdgeFadeStops,
  computeActionTrayWidth,
  computeContentParallaxOffset,
  computeInnerRightFadeLayout,
  computeRevealFeatherWidth,
  computeSwipeEdgeRevealOpacity,
  computeSwipeInnerFadeOpacity,
  computeSwipeSnapTarget,
  computeSwipeTranslation,
  getSwipeActionPalette,
  SWIPE_CONTENT_MAX_DRIFT,
  SWIPE_CONTENT_OVERSCROLL_MAX_DRIFT,
  SWIPE_INNER_TEXT_FADE_WIDTH,
  SWIPE_OVERSCROLL_MAX,
  SWIPE_ROW_PRESS_DELAY_MS,
  SwipeableConversationRow,
  useConversationSwipeController,
  type ConversationSwipeController,
} from '../src/components/SwipeableConversationRow';
import { ThemeProvider } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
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

test('row highlight samples tap suppression on press-in and navigation checks it again on press', async () => {
  const suppressTap = jest.fn(() => false);
  const onPress = jest.fn();
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:1"
          title="测试对话"
          onPress={onPress}
          actions={[]}
          suppressTapExternal={suppressTap}
        />
      </ThemeProvider>,
    );
  });

  const row = tree.root.find(
    (node) => node.props.accessibilityRole === 'button' && typeof node.props.onPressIn === 'function',
  );
  expect(suppressTap).not.toHaveBeenCalled();
  expect(row.props.style[1]).toBe(false);

  await act(async () => row.props.onPressIn());
  expect(suppressTap).toHaveBeenCalledTimes(1);
  expect(row.props.style[1]).toBeTruthy();

  suppressTap.mockReturnValue(true);
  await act(async () => {
    row.props.onPressOut();
    row.props.onPress();
  });
  expect(onPress).not.toHaveBeenCalled();
  expect(row.props.style[1]).toBe(false);

  await act(async () => row.props.onPressIn());
  expect(row.props.style[1]).toBe(false);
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

  // Decorative gradient edge masks never intercept touches or pollute accessibility tree
  const edgeMask = tree.root.findByProps({ testID: 'row-1-edge-reveal-fade' });
  const innerMask = tree.root.findByProps({ testID: 'row-1-inner-right-fade' });
  for (const mask of [edgeMask, innerMask]) {
    expect(mask.props.pointerEvents).toBe('none');
    expect(mask.props.accessibilityElementsHidden).toBe(true);
    expect(mask.props.importantForAccessibility).toBe('no-hide-descendants');
  }
});

test('content parallax gives noticeable leftward motion while preserving recognizable title snippets across 1-3 actions and overscroll', () => {
  for (const actionCount of [1, 2, 3]) {
    const trayWidth = computeActionTrayWidth(actionCount);
    expect(computeContentParallaxOffset(0, trayWidth)).toBe(0);
    expect(computeContentParallaxOffset(15, trayWidth)).toBe(0);

    let prevNetShift = 0;
    for (const ratio of [0.25, 0.5, 0.75, 1.0]) {
      const tx = -trayWidth * ratio;
      const counterX = computeContentParallaxOffset(tx, trayWidth);
      const netShift = tx + counterX; // screen-space displacement of text
      // Counter-translate keeps text moving slower than container while noticeably gliding left
      expect(counterX).toBeGreaterThan(0);
      expect(netShift).toBeLessThan(prevNetShift);
      expect(Math.abs(netShift)).toBeLessThanOrEqual(SWIPE_CONTENT_MAX_DRIFT + 1e-6);
      prevNetShift = netShift;
    }

    // Standard 2-action tray moves text noticeably (~33pt) yet much less than full trayWidth (166pt)
    if (actionCount === 2) {
      const fullDrift = Math.abs(-trayWidth + computeContentParallaxOffset(-trayWidth, trayWidth));
      expect(fullDrift).toBeGreaterThan(28);
      expect(fullDrift).toBeLessThan(40);
    }

    // Overscroll remains smooth and bounded (never pushes entire short title off-screen)
    const overTx = -trayWidth - SWIPE_OVERSCROLL_MAX;
    const overNetShift = overTx + computeContentParallaxOffset(overTx, trayWidth);
    expect(overNetShift).toBeLessThan(prevNetShift);
    expect(Math.abs(overNetShift)).toBeLessThanOrEqual(
      SWIPE_CONTENT_MAX_DRIFT + SWIPE_CONTENT_OVERSCROLL_MAX_DRIFT + 1e-6,
    );
  }
});

test('trailing chevron and status icon stay pinned 1:1 inside foreground edge, shielded by inner fade, single-mounted, and recycle cleanly', async () => {
  const noIcon = computeInnerRightFadeLayout(false, false);
  const runningIcon = computeInnerRightFadeLayout(true, true);
  const unreadIcon = computeInnerRightFadeLayout(true, false);

  expect(noIcon.totalWidth - noIcon.plateauWidth).toBe(SWIPE_INNER_TEXT_FADE_WIDTH);
  expect(runningIcon.plateauWidth).toBeGreaterThan(noIcon.plateauWidth);
  expect(unreadIcon.plateauWidth).toBeGreaterThan(runningIcon.plateauWidth);
  expect(unreadIcon.plateauFraction).toBeGreaterThan(0.5);
  expect(unreadIcon.plateauFraction).toBeLessThan(0.85);

  let tree!: ReactTestRenderer.ReactTestRenderer;
  const actions = [
    { id: 'pin', label: 'Pin', icon: 'pin', tone: 'neutral' as const, onPress: jest.fn() },
    { id: 'delete', label: '删除', icon: 'trash-outline', tone: 'strong' as const, onPress: jest.fn() },
  ];
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:spin-1"
          title="运行中的对话"
          timeLabel="今天 12:00"
          running
          onPress={jest.fn()}
          testID="spin-row"
          actions={actions}
        />
      </ThemeProvider>,
    );
  });

  // Trailing icons live directly inside foreground (1:1 with foreground right edge & gradient boundary), pointerEvents="none"
  const fg = tree.root.findByProps({ testID: 'spin-row-foreground' });
  const pinnedIcons = fg.findByProps({ testID: 'spin-row-trailing-icons' });
  expect(pinnedIcons.props.pointerEvents).toBe('none');
  // Single instance of InboxRunSpinner (never duplicated between ConversationRow & foreground edge layer)
  expect(tree.root.findAllByType('InboxRunSpinner' as never).length).toBe(1);
  expect(pinnedIcons.findAllByType('InboxRunSpinner' as never).length).toBe(1);

  // List recycling: switching rowId & status icon updates cleanly without stale indicator
  await act(async () => {
    tree.update(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:unread-2"
          title="复用后的未读对话"
          timeLabel="今天 12:05"
          unread
          onPress={jest.fn()}
          testID="spin-row"
          actions={actions}
        />
      </ThemeProvider>,
    );
  });
  expect(tree.root.findAllByType('InboxRunSpinner' as never).length).toBe(0);
  expect(tree.root.findAllByType('InboxUnreadCheck' as never).length).toBe(1);
  expect(fg.findByProps({ testID: 'spin-row-trailing-icons' }).findAllByType('InboxUnreadCheck' as never).length).toBe(1);

  await act(async () => {
    tree.update(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:bg-3"
          title="后台任务对话"
          timeLabel="今天 12:10"
          bgRunning
          onPress={jest.fn()}
          testID="spin-row"
          actions={actions}
        />
      </ThemeProvider>,
    );
  });
  expect(tree.root.findAllByType('InboxUnreadCheck' as never).length).toBe(0);
  expect(tree.root.findAllByType('InboxBgTaskIcon' as never).length).toBe(1);
});

test('edge reveal & inner fade masks stay invisible when closed, active mid-swipe, and leave zero overlay on fully open buttons', () => {
  expect(computeSwipeEdgeRevealOpacity(0)).toBe(0);
  expect(computeSwipeInnerFadeOpacity(0)).toBe(0);

  // Mid-swipe (including 35%, 50%, 80%): soft reveal feather is active at full strength
  for (const p of [0.2, 0.35, 0.5, 0.8]) {
    expect(computeSwipeEdgeRevealOpacity(p)).toBe(1);
    expect(computeSwipeInnerFadeOpacity(p)).toBe(1);
  }

  // Fully open: outer reveal mask is strictly 0 so Pin/Delete buttons have zero residual haze
  expect(computeSwipeEdgeRevealOpacity(0.99)).toBe(0);
  expect(computeSwipeEdgeRevealOpacity(1)).toBe(0);
  expect(computeSwipeInnerFadeOpacity(1)).toBe(1);

  expect(computeRevealFeatherWidth(0)).toBe(0);
  expect(computeRevealFeatherWidth(computeActionTrayWidth(2))).toBe(38);
});

test('horizontal edge fade stops preserve exact canvas RGB across light & dark themes without transparent-black fringes', () => {
  for (const { hex, rgbPrefix, isDark } of [
    { hex: '#f9fafb', rgbPrefix: 'rgba(249,250,251,', isDark: false },
    { hex: '#101010', rgbPrefix: 'rgba(16,16,16,', isDark: true },
  ]) {
    const outer = buildHorizontalEdgeFadeStops(hex, isDark, 'solid-to-clear', 2 / 38);
    expect(outer.colors.length).toBe(outer.locations.length);
    expect(outer.colors[0]).toBe(`${rgbPrefix}1)`);
    expect(outer.colors[outer.colors.length - 1]).toBe(`${rgbPrefix}0)`);
    for (const c of outer.colors) {
      expect(c.startsWith(rgbPrefix)).toBe(true);
    }

    const inner = buildHorizontalEdgeFadeStops(hex, isDark, 'clear-to-solid', 0.06);
    expect(inner.colors.length).toBe(inner.locations.length);
    expect(inner.colors[0]).toBe(`${rgbPrefix}0)`);
    expect(inner.colors[inner.colors.length - 1]).toBe(`${rgbPrefix}1)`);
    for (const c of inner.colors) {
      expect(c.startsWith(rgbPrefix)).toBe(true);
    }
  }
});

test('swipeable rows apply subtle unstable_pressDelay while non-swipeable rows keep immediate press feedback', async () => {
  const { ConversationRow } = require('../src/components/ConversationRow');
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:delay-1"
          title="带左滑的行"
          onPress={jest.fn()}
          actions={[{ id: 'pin', label: 'Pin', icon: 'pin', onPress: jest.fn() }]}
        />
      </ThemeProvider>,
    );
  });
  const convRow = tree.root.findByType(ConversationRow);
  expect(convRow.props.pressDelayMs).toBe(SWIPE_ROW_PRESS_DELAY_MS);
  const delayedNode = tree.root.find((n) => n.props.unstable_pressDelay !== undefined);
  expect(delayedNode.props.unstable_pressDelay).toBe(SWIPE_ROW_PRESS_DELAY_MS);
  expect(SWIPE_ROW_PRESS_DELAY_MS).toBeGreaterThanOrEqual(70);
  expect(SWIPE_ROW_PRESS_DELAY_MS).toBeLessThanOrEqual(110);

  await act(async () => {
    tree.update(
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:delay-2"
          title="无左滑的行"
          onPress={jest.fn()}
          actions={[]}
        />
      </ThemeProvider>,
    );
  });
  expect(tree.root.findByType(ConversationRow).props.pressDelayMs).toBeUndefined();
  expect(tree.root.findAll((n) => n.props.unstable_pressDelay !== undefined)).toHaveLength(0);
});

test('AppState background closes any open swipe row automatically and extraAccessibilityActions dispatch cleanly', async () => {
  const { AppState } = require('react-native');
  let appStateListener: ((state: string) => void) | null = null;
  const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, cb: any) => {
    appStateListener = cb;
    return { remove: jest.fn() };
  }) as any);

  let ctrl!: ConversationSwipeController;
  const onExtra = jest.fn();
  const composeSpy = jest.fn((g) => g);
  function Harness() {
    ctrl = useConversationSwipeController();
    return (
      <ThemeProvider>
        <SwipeableConversationRow
          rowId="conv:bg-close"
          title="可组合行"
          onPress={jest.fn()}
          controller={ctrl}
          composeForegroundGesture={composeSpy}
          extraAccessibilityActions={[{ name: 'move_up', label: '上移' }]}
          onExtraAccessibilityAction={onExtra}
          actions={[{ id: 'unpin', label: '取消 Pin', icon: 'pin-outline', onPress: jest.fn() }]}
        />
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });
    expect(composeSpy).toHaveBeenCalled();
    const closeRow = jest.fn();
    const unreg = ctrl.registerRow('conv:external', closeRow);
    ctrl.notifyRowOpened('conv:external');
    expect(ctrl.hasOpenRow()).toBe(true);

    act(() => {
      appStateListener?.('background');
    });
    expect(closeRow).toHaveBeenCalledTimes(1);
    expect(ctrl.hasOpenRow()).toBe(false);
    unreg();

    const rowPressable = tree.root.find(
      (n) => Array.isArray(n.props.accessibilityActions) && n.props.accessibilityActions.length === 2,
    );
    expect(rowPressable.props.accessibilityActions).toEqual([
      { name: 'unpin', label: '取消 Pin' },
      { name: 'move_up', label: '上移' },
    ]);
    await act(async () => {
      rowPressable.props.onAccessibilityAction({ nativeEvent: { actionName: 'move_up' } });
    });
    expect(onExtra).toHaveBeenCalledWith('move_up');
  } finally {
    spy.mockRestore();
  }
});
