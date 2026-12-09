import React from 'react';
import { AppState, BackHandler, NativeModules, Platform, StyleSheet, Text, Vibration, View } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import {
  applyPinOperations,
  buildVisiblePinMoveOperation,
  createPinSync,
} from '../src/utils/conversationPins';
import {
  PIN_DRAG_MICRO_X_MAX,
  PIN_DRAG_START_SLOP,
  PIN_LIFT_DELAY_MS,
  PIN_MENU_EXTRA_HOLD_MS,
  PIN_MENU_YANK_DRAG_SLOP,
  PIN_PREVIEW_REGRAB_DRAG_SLOP,
  clampPinDragTranslation,
  computePinDragBounds,
  computePinDragMicroX,
  computePinDraggedSettleOffset,
  computePinMenuLayout,
  computePinReorderTargetIndex,
  computePinSiblingOffset,
} from '../src/components/pinnedSwipeMath';
import {
  PinnedConversationMenuHost,
  PinnedConversationsSection,
  usePinnedConversationsController,
  type PinnedConversationItemData,
  type PinnedConversationsController,
} from '../src/components/PinnedConversationsSection';
import {
  ConversationSwipeProvider,
  useConversationSwipeController,
} from '../src/components/SwipeableConversationRow';
import {
  ConversationProvider,
  usePinnedConversations,
} from '../src/context/ConversationContext';
import {
  triggerPinDropHaptic,
  triggerPinSlotTickHaptic,
} from '../src/utils/pinLiftHaptics';
import { buildPinnedSwipeActions } from '../src/components/conversationMenuHelpers';
import { ThemeProvider, useAppTheme } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('../src/components/BouncyGlassCard', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  return {
    BouncyGlassCard: ({ children, ...rest }: any) =>
      ReactLib.createElement(RnView, { testID: 'pin-menu-liquid-glass-card', ...rest }, children),
    AnimatedBouncyGlassCard: RnView,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('../src/components/InboxListIndicators', () => ({
  InboxRunSpinner: 'InboxRunSpinner',
  InboxBgTaskIcon: 'InboxBgTaskIcon',
  InboxUnreadCheck: 'InboxUnreadCheck',
}));
jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: async () => 'pin-ui-test-instance',
}));

// Capturable RNGH mock so tests can drive real Gesture.Pan / Gesture.Tap / Gesture.Race worklets.
type MockGestureNode = {
  kind: 'Pan' | 'Tap' | 'Race';
  config: Record<string, any>;
  callbacks: Record<string, (...args: any[]) => void>;
  children?: MockGestureNode[];
};
const mockCapturedGestures: MockGestureNode[] = [];

jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeHandler = (kind: 'Pan' | 'Tap') => {
    const node: MockGestureNode = { kind, config: {}, callbacks: {} };
    const chain: Record<string, any> = { __node: node };
    for (const cfg of [
      'enabled',
      'activeOffsetX',
      'failOffsetY',
      'activateAfterLongPress',
      'minDistance',
      'maxDistance',
    ]) {
      chain[cfg] = (val: unknown) => {
        node.config[cfg] = val;
        return chain;
      };
    }
    for (const cb of ['onBegin', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) {
      chain[cb] = (fn: (...args: any[]) => void) => {
        node.callbacks[cb] = fn;
        return chain;
      };
    }
    return chain;
  };
  return {
    Gesture: {
      Pan: () => makeHandler('Pan'),
      Tap: () => makeHandler('Tap'),
      Race: (...items: any[]) => ({
        __node: {
          kind: 'Race',
          config: {},
          callbacks: {},
          children: items.map((it) => it.__node),
        },
      }),
    },
    GestureDetector: ({ gesture, children }: { gesture: any; children: React.ReactNode }) => {
      if (gesture?.__node) {
        mockCapturedGestures.push(gesture.__node);
      }
      return ReactLib.createElement(ReactLib.Fragment, null, children);
    },
  };
});

jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  return {
    __esModule: true,
    default: { View: RnView },
    Easing: {
      out: (fn: (t: number) => number) => fn,
      quad: (t: number) => t * t,
      cubic: (t: number) => t * t * t,
    },
    Extrapolation: { CLAMP: 'clamp' },
    cancelAnimation: jest.fn(),
    interpolate: (v: number) => v,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (v: unknown) => {
      const ref = ReactLib.useRef(null);
      if (ref.current === null) ref.current = { value: v };
      return ref.current;
    },
    withSpring: (v: unknown, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      cb?.(true);
      return v;
    },
    withTiming: (v: unknown, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      cb?.(true);
      return v;
    },
  };
});

// Session & API mocks for ConversationProvider integration tests
let mockSession: any = { user_id: 'u-pin-1', server_base_url: 'https://x/', access_token: 'tok' };
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));

let mockServerPins: { conversation_ids: string[]; collapsed_ids: string[]; seq: number; initialized: boolean } = {
  conversation_ids: ['c1', 'c2', 'c3'],
  collapsed_ids: [],
  seq: 1,
  initialized: true,
};
let mockFailNextPinWrite = false;
const mockPinWriteCalls: any[] = [];

jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 20,
  fetchConversationIndex: async () => [],
  fetchConversationsByIds: async (_s: unknown, ids: string[]) =>
    ids.map((id) => ({ id, title: `Title ${id}`, updated_at: '2026-12-03T10:00:00Z' })),
  listConversations: async () => ({
    conversations: [
      { id: 'c1', title: 'Title c1', updated_at: '2026-12-03T10:00:00Z' },
      { id: 'c2', title: 'Title c2', updated_at: '2026-12-03T09:00:00Z' },
      { id: 'c3', title: 'Title c3', updated_at: '2026-12-03T08:00:00Z' },
    ],
    hasMore: false,
  }),
  conversationPins: async (_s: unknown, ops?: any[]) => {
    if (ops) {
      mockPinWriteCalls.push(ops);
      if (mockFailNextPinWrite) {
        mockFailNextPinWrite = false;
        throw new Error('server write rejected');
      }
      const { applyPinOperations: applyOps } = require('../src/utils/conversationPins');
      mockServerPins = {
        ...mockServerPins,
        seq: mockServerPins.seq + 1,
        conversation_ids: applyOps(mockServerPins.conversation_ids, ops),
      };
    }
    return mockServerPins;
  },
  runInboxStream: () => new Promise(() => {}),
  autoMintPreMintChildren: async () => 0,
  mintChildKConvDirect: async () => false,
}));

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

beforeEach(async () => {
  mockCapturedGestures.length = 0;
  mockPinWriteCalls.length = 0;
  mockFailNextPinWrite = false;
  (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();
  mockSession = { user_id: 'u-pin-1', server_base_url: 'https://x/', access_token: 'tok' };
  mockServerPins = {
    conversation_ids: ['c1', 'c2', 'c3'],
    collapsed_ids: [],
    seq: 1,
    initialized: true,
  };
  await AsyncStorage.clear();
});

/* ---------------- 1. Pin reorder contract, rollback & cold-restart cache ---------------- */

test('buildVisiblePinMoveOperation produces atomic neighbor-anchored move and preserves hidden collapsed pins', () => {
  // Visible: ['a', 'b', 'c'], Full (with Desktop collapsed 'hidden1' and 'hidden2'):
  const full = ['hidden1', 'a', 'hidden2', 'b', 'c'];
  const visible = ['a', 'b', 'c'];

  // Move 'c' to index 0 (top): anchored before 'a'
  const toTop = buildVisiblePinMoveOperation(visible, 'c', 0);
  expect(toTop).toEqual({ op: 'move', id: 'c', anchor_id: 'a', after: false });
  expect(applyPinOperations(full, [toTop!])).toEqual(['hidden1', 'c', 'a', 'hidden2', 'b']);

  // Move 'a' to index 2 (bottom): anchored after 'c'
  const toBottom = buildVisiblePinMoveOperation(visible, 'a', 2);
  expect(toBottom).toEqual({ op: 'move', id: 'a', anchor_id: 'c', after: true });
  expect(applyPinOperations(full, [toBottom!])).toEqual(['hidden1', 'hidden2', 'b', 'c', 'a']);

  // Move 'c' to index 1 (middle): anchored after 'a'
  const toMid = buildVisiblePinMoveOperation(visible, 'c', 1);
  expect(toMid).toEqual({ op: 'move', id: 'c', anchor_id: 'a', after: true });
  expect(applyPinOperations(full, [toMid!])).toEqual(['hidden1', 'a', 'c', 'hidden2', 'b']);

  // No-ops
  expect(buildVisiblePinMoveOperation(visible, 'b', 1)).toBeNull();
  expect(buildVisiblePinMoveOperation(visible, 'unknown', 0)).toBeNull();
  expect(buildVisiblePinMoveOperation(['only'], 'only', 0)).toBeNull();
});

test('createPinSync emits cachedIds immediately on cold start, reconciles to server, and rolls back failed move', async () => {
  const emitted: string[][] = [];
  const errors: unknown[] = [];
  let serverIds = ['a', 'b', 'c'];
  let serverSeq = 4;
  let shouldReject = false;

  const sync = createPinSync({
    request: async (ops: any) => {
      if (!ops) {
        return { conversation_ids: serverIds, collapsed_ids: [], seq: serverSeq, initialized: true };
      }
      if (shouldReject) {
        shouldReject = false;
        throw new Error('500 conflict');
      }
      serverSeq += 1;
      serverIds = applyPinOperations(serverIds, ops);
      return { conversation_ids: serverIds, collapsed_ids: [], seq: serverSeq, initialized: true };
    },
    onChange: (ids: string[]) => {
      emitted.push([...ids]);
    },
    onError: (err: unknown) => {
      errors.push(err);
    },
    cachedIds: ['c', 'a', 'b'],
    cachedCollapsedIds: [],
  });

  // Cold-start with cached order ['c', 'a', 'b'] before server truth ['a', 'b', 'c'] arrives
  await sync.start();
  expect(emitted[0]).toEqual(['c', 'a', 'b']);
  expect(emitted[emitted.length - 1]).toEqual(['a', 'b', 'c']);

  // Optimistic move that fails on server must roll back to server truth ['a', 'b', 'c']
  shouldReject = true;
  const moveOp = buildVisiblePinMoveOperation(['a', 'b', 'c'], 'c', 0);
  expect(moveOp).not.toBeNull();
  sync.mutate([moveOp!]);
  expect(emitted[emitted.length - 1]).toEqual(['c', 'a', 'b']); // optimistic
  await flushMicrotasks();
  expect(errors).toHaveLength(1);
  expect(emitted[emitted.length - 1]).toEqual(['a', 'b', 'c']); // rolled back
});

test('ConversationProvider reorderPinnedConversation persists across cold restart, rolls back on error, and isolates accounts', async () => {
  let probe: ReturnType<typeof usePinnedConversations>;
  function Probe() {
    probe = usePinnedConversations();
    return null;
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ConversationProvider>
        <Probe />
      </ConversationProvider>,
    );
    await flushMicrotasks();
  });

  expect(probe!.pinnedConversations.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);

  // Reorder c3 to top (index 0)
  let moved = false;
  await act(async () => {
    moved = probe!.reorderPinnedConversation('c3', 0);
    await flushMicrotasks();
  });
  expect(moved).toBe(true);
  expect(mockPinWriteCalls).toEqual([[{ op: 'move', id: 'c3', anchor_id: 'c1', after: false }]]);
  expect(probe!.pinnedConversations.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);

  // Verify persisted cache snapshot in AsyncStorage matches new order & user_id
  const rawCache = await AsyncStorage.getItem('@FlopsMobile/pinSnapshot.v1');
  expect(rawCache).toBeTruthy();
  expect(JSON.parse(rawCache!)).toMatchObject({
    userId: 'u-pin-1',
    conversation_ids: ['c3', 'c1', 'c2'],
  });

  // Failed reorder rolls back to authoritative order ['c3', 'c1', 'c2']
  mockFailNextPinWrite = true;
  await act(async () => {
    probe!.reorderPinnedConversation('c2', 0);
    await flushMicrotasks();
  });
  expect(probe!.pinnedConversations.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);

  // Cold restart remount under same user keeps persisted order ['c3', 'c1', 'c2']
  await act(async () => {
    tree.unmount();
  });
  await act(async () => {
    tree = ReactTestRenderer.create(
      <ConversationProvider>
        <Probe />
      </ConversationProvider>,
    );
    await flushMicrotasks();
  });
  expect(probe!.pinnedConversations.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);

  // Logout clears pin cache
  mockSession = null;
  await act(async () => {
    tree.update(
      <ConversationProvider>
        <Probe />
      </ConversationProvider>,
    );
    await flushMicrotasks();
  });
  expect(await AsyncStorage.getItem('@FlopsMobile/pinSnapshot.v1')).toBeNull();
  await act(async () => {
    tree.unmount();
  });
});

/* ---------------- 2. Pure worklet drag math & menu screen-edge avoidance ---------------- */

test('pinned drag math computes exact bounds, rubber-band clamp, mixed-height targets, sibling offsets & settle delta', () => {
  const heights = [60, 80, 60];
  expect(computePinDragBounds(1, heights)).toEqual({ minY: -60, maxY: 60 });
  expect(clampPinDragTranslation(1, 20, heights)).toBe(20);
  // Rubber-band beyond bounds is damped & capped
  expect(clampPinDragTranslation(1, -200, heights)).toBeLessThan(-60);
  expect(clampPinDragTranslation(1, -200, heights)).toBeGreaterThan(-90);
  expect(clampPinDragTranslation(1, 200, heights)).toBeGreaterThan(60);
  expect(clampPinDragTranslation(1, 200, heights)).toBeLessThan(90);

  // Target index with mixed heights [60, 80, 60]:
  // Row 0 (center=30) dragging down: row 1 center=100 (dy>70), row 2 center=170 (dy>140)
  expect(computePinReorderTargetIndex(0, 65, heights)).toBe(0);
  expect(computePinReorderTargetIndex(0, 75, heights)).toBe(1);
  expect(computePinReorderTargetIndex(0, 145, heights)).toBe(2);

  // Row 2 (center=170) dragging up: row 1 center=100 (dy<-70), row 0 center=30 (dy<-140)
  expect(computePinReorderTargetIndex(2, -65, heights)).toBe(2);
  expect(computePinReorderTargetIndex(2, -75, heights)).toBe(1);
  expect(computePinReorderTargetIndex(2, -145, heights)).toBe(0);

  // Sibling offsets
  expect(computePinSiblingOffset(1, -1, -1, 60)).toBe(0);
  expect(computePinSiblingOffset(1, 0, 2, 60)).toBe(-60); // dragged down past row 1 -> row 1 shifts up
  expect(computePinSiblingOffset(1, 2, 0, 60)).toBe(60); // dragged up past row 1 -> row 1 shifts down
  expect(computePinSiblingOffset(2, 0, 1, 60)).toBe(0); // not crossed

  // Exact settle offsets
  expect(computePinDraggedSettleOffset(0, 2, heights)).toBe(140); // 80 + 60
  expect(computePinDraggedSettleOffset(2, 0, heights)).toBe(-140); // -(60 + 80)
  expect(computePinDraggedSettleOffset(1, 1, heights)).toBe(0);

  // Horizontal micro-give: zero at 0, symmetric, smooth hyperbolic cap below PIN_DRAG_MICRO_X_MAX
  expect(computePinDragMicroX(0)).toBe(0);
  expect(computePinDragMicroX(20)).toBeGreaterThan(0);
  expect(computePinDragMicroX(-20)).toBeCloseTo(-computePinDragMicroX(20), 6);
  expect(Math.abs(computePinDragMicroX(400))).toBeLessThan(PIN_DRAG_MICRO_X_MAX);
  expect(Math.abs(computePinDragMicroX(-400))).toBeLessThan(PIN_DRAG_MICRO_X_MAX);
});

test('computePinMenuLayout opens below when room exists, flips above near bottom, and avoids clipping on compact screens', () => {
  // Ample space below
  const below = computePinMenuLayout(180, 62, 148, 844, 47, 34);
  expect(below.placement).toBe('below');
  expect(below.shiftedDelta).toBe(0);
  expect(below.menuTop).toBeGreaterThan(below.previewTop + 62);
  expect(below.menuTop + 148).toBeLessThanOrEqual(844 - 34 - 16);

  // Near bottom of screen -> flips above preview card
  const above = computePinMenuLayout(700, 62, 148, 844, 47, 34);
  expect(above.placement).toBe('above');
  expect(above.menuTop + 148).toBeLessThan(above.previewTop);
  expect(above.menuTop).toBeGreaterThanOrEqual(47 + 12);

  // Very near top -> preview shifts down below safe top and menu fits below
  const nearTop = computePinMenuLayout(20, 62, 148, 600, 47, 34);
  expect(nearTop.previewTop).toBeGreaterThanOrEqual(47 + 12);
  expect(nearTop.menuTop + 148).toBeLessThanOrEqual(600 - 34 - 16);
});

/* ---------------- 3. Component gesture state machine, menu & accessibility ---------------- */

function makeTestItems(
  ids: string[],
  callbacks: {
    onPress: jest.Mock;
    onUnpin: jest.Mock;
    onCollapse?: jest.Mock;
    onDelete: jest.Mock;
  },
): PinnedConversationItemData[] {
  return ids.map((id, i) => ({
    id,
    title: `Pin 对话 ${i + 1}`,
    timeLabel: `12:0${i}`,
    running: i === 0,
    onPress: () => callbacks.onPress(id),
    onUnpin: () => callbacks.onUnpin(id),
    onRequestDelete: () => callbacks.onDelete(id),
    actions: buildPinnedSwipeActions({
      pinState: 'pinned',
      unread: false,
      onToggleUnread: jest.fn(),
      onCollapse: () => callbacks.onCollapse?.(id),
    }),
  }));
}

function findRowHoldPan(rowIndex: number): MockGestureNode {
  // Each PinnedConversationRow mounts one Gesture.Race(swipePan, holdDragPan)
  const races = mockCapturedGestures.filter(
    (g) =>
      g.kind === 'Race' &&
      g.children?.some((c) => c.config.activateAfterLongPress === PIN_LIFT_DELAY_MS),
  );
  const race = races[rowIndex];
  const hold = race?.children?.find((c) => c.config.activateAfterLongPress === PIN_LIFT_DELAY_MS);
  if (!hold) throw new Error(`holdDragPan not found for row ${rowIndex}`);
  return hold;
}

function findPreviewDragPan(): MockGestureNode {
  const races = mockCapturedGestures.filter(
    (g) =>
      g.kind === 'Race' &&
      g.children?.some((c) => c.config.minDistance === PIN_PREVIEW_REGRAB_DRAG_SLOP),
  );
  const race = races[races.length - 1];
  const pan = race?.children?.find((c) => c.config.minDistance === PIN_PREVIEW_REGRAB_DRAG_SLOP);
  if (!pan) throw new Error('previewDragPan not found');
  return pan;
}

test('PinnedConversationsSection supports tap, swipe actions, accessibility reorder, and single-pin edge case', async () => {
  const onPress = jest.fn();
  const onUnpin = jest.fn();
  const onCollapse = jest.fn();
  const onDelete = jest.fn();
  const onReorder = jest.fn();

  function Harness({ ids }: { ids: string[] }) {
    const swipe = useConversationSwipeController();
    const ctrl = usePinnedConversationsController({
      sessionKey: 'u1',
      onReorder,
      swipeController: swipe,
    });
    const items = makeTestItems(ids, { onPress, onUnpin, onCollapse, onDelete });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(<Harness ids={['p1', 'p2', 'p3']} />);
  });

  // Tap row 1 opens conversation
  const { ConversationRow } = require('../src/components/ConversationRow');
  const rowNodes = tree.root.findAllByType(ConversationRow);
  expect(rowNodes).toHaveLength(3);
  await act(async () => {
    rowNodes[0].props.onPress();
  });
  expect(onPress).toHaveBeenCalledWith('p1');

  const collapsePill = tree.root.findByProps({ testID: 'pin-row-p2-action-collapse' });
  expect(tree.root.findAllByProps({ testID: 'pin-row-p2-action-unpin' })).toHaveLength(0);
  await act(async () => {
    collapsePill.props.onPress();
  });
  expect(onCollapse).toHaveBeenCalledWith('p2');
  expect(onUnpin).not.toHaveBeenCalled();

  // VoiceOver / TalkBack move_up & move_down actions
  expect(rowNodes[0].props.accessibilityActions.map((a: any) => a.name)).toEqual([
    'mark-unread',
    'collapse',
    'move_down',
  ]);
  expect(rowNodes[1].props.accessibilityActions.map((a: any) => a.name)).toEqual([
    'mark-unread',
    'collapse',
    'move_up',
    'move_down',
  ]);
  expect(rowNodes[2].props.accessibilityActions.map((a: any) => a.name)).toEqual([
    'mark-unread',
    'collapse',
    'move_up',
  ]);

  await act(async () => {
    rowNodes[1].props.onAccessibilityAction({ nativeEvent: { actionName: 'move_up' } });
    rowNodes[1].props.onAccessibilityAction({ nativeEvent: { actionName: 'move_down' } });
  });
  expect(onReorder).toHaveBeenNthCalledWith(1, 'p2', 0);
  expect(onReorder).toHaveBeenNthCalledWith(2, 'p2', 2);

  // Single pinned item: no move_up/move_down actions
  await act(async () => {
    tree.update(<Harness ids={['p1']} />);
  });
  const singleRow = tree.root.findByType(ConversationRow);
  expect(singleRow.props.accessibilityActions.map((a: any) => a.name)).toEqual(['mark-unread', 'collapse']);
});

test('semi-long-press drag before menu opens locks scroll, suppresses menu, and commits reorder', async () => {
  jest.useFakeTimers();
  const onPress = jest.fn();
  const onUnpin = jest.fn();
  const onDelete = jest.fn();
  const onReorder = jest.fn();
  const onDragActiveChange = jest.fn();
  let ctrl!: PinnedConversationsController;

  function Harness() {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u1',
      onReorder,
      onDragActiveChange,
      swipeController: swipe,
    });
    const items = makeTestItems(['p1', 'p2', 'p3'], { onPress, onUnpin, onDelete });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    const holdRow0 = findRowHoldPan(0);
    act(() => {
      holdRow0.callbacks.onStart?.();
    });
    // Stage 1 lift (260ms..900ms) MUST stay strictly square (dragCardCornerSV === 0) while lifted!
    expect(PIN_LIFT_DELAY_MS).toBe(260);
    expect(PIN_MENU_EXTRA_HOLD_MS).toBe(640);
    expect(PIN_LIFT_DELAY_MS + PIN_MENU_EXTRA_HOLD_MS).toBe(900);
    expect(ctrl.liftProgressSV.value).toBe(1);
    expect(ctrl.dragCardCornerSV.value).toBe(0);

    // Early Stage 1 release (cancel before Stage 2 menu): stays square, menu never opens
    act(() => {
      holdRow0.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu).toBeNull();
    expect(ctrl.dragCardCornerSV.value).toBe(0);
    expect(ctrl.liftProgressSV.value).toBe(0);

    // Stage 1 -> drag transitions dragCardCornerSV to 1 (rounded drag card) and suppresses menu
    act(() => {
      holdRow0.callbacks.onStart?.();
      expect(ctrl.dragCardCornerSV.value).toBe(0);
      // Move vertically past PIN_DRAG_START_SLOP before menu timer expires
      holdRow0.callbacks.onUpdate?.({ translationX: 0, translationY: PIN_DRAG_START_SLOP + 120 });
    });
    expect(ctrl.dragCardCornerSV.value).toBe(1);

    expect(onDragActiveChange).toHaveBeenCalledWith(true);
    // Advancing past extra hold time must NOT open menu since drag already started
    act(() => {
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 100);
    });
    expect(ctrl.activeMenu).toBeNull();
    expect(tree.root.findAllByProps({ testID: 'pin-context-menu-sheet' })).toHaveLength(0);

    // Finalize drop -> settles & commits reorder of p1 to index 2, unlocks scroll
    act(() => {
      holdRow0.callbacks.onFinalize?.({}, true);
    });
    expect(onReorder).toHaveBeenCalledWith('p1', 2);
    expect(onDragActiveChange).toHaveBeenLastCalledWith(false);
  } finally {
    jest.useRealTimers();
  }
});

test('long-press menu shows preview & actions, supports move-to-top/unpin/delete confirm/Back, and seamless menu->drag handoff', async () => {
  jest.useFakeTimers();
  const onPress = jest.fn();
  const onUnpin = jest.fn();
  const onDelete = jest.fn();
  const onReorder = jest.fn();
  const onDragActiveChange = jest.fn();
  let backHandler: (() => boolean) | null = null;
  const backSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((_evt: any, cb: any) => {
    backHandler = cb;
    return { remove: jest.fn() };
  }) as any);

  let ctrl!: PinnedConversationsController;
  function Harness({ ids = ['p1', 'p2', 'p3'] }: { ids?: string[] }) {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u1',
      onReorder,
      onDragActiveChange,
      swipeController: swipe,
    });
    const items = makeTestItems(ids, { onPress, onUnpin, onDelete });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation(function (this: any, ...args: unknown[]) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.startsWith('pin-row-wrap-')) {
        cb(320, 200, 390, 62);
      } else {
        // Host container at iPad split-pane offset x=320 to verify local-coordinate conversion!
        cb(320, 0, 390, 844);
      }
    });

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    // 1) Long-press index 0 -> menu opens WITHOUT '移到最前', and host-local anchorX is 0 (320 - 320)
    const holdRow0 = findRowHoldPan(0);
    act(() => {
      holdRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow0.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu?.anchorX).toBe(0);
    expect(ctrl.activeMenu?.anchorY).toBe(200);
    expect(tree.root.findByProps({ testID: 'pin-context-menu-preview' })).toBeTruthy();
    expect(tree.root.findAllByProps({ testID: 'pin-menu-action-move-top' })).toHaveLength(0);
    expect(tree.root.findByProps({ testID: 'pin-menu-action-unpin' })).toBeTruthy();
    expect(tree.root.findByProps({ testID: 'pin-menu-action-delete' })).toBeTruthy();

    // Android hardware Back dismisses menu
    act(() => {
      expect(backHandler?.()).toBe(true);
    });
    expect(ctrl.activeMenu).toBeNull();

    // 2) Long-press index 2 -> menu opens WITH '移到最前'; tapping it calls onReorder('p3', 0)
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow2 = findRowHoldPan(2);
    act(() => {
      holdRow2.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow2.callbacks.onFinalize?.({}, true);
    });
    const moveTopBtn = tree.root.findByProps({ testID: 'pin-menu-action-move-top' });
    await act(async () => {
      moveTopBtn.props.onPress();
    });
    expect(onReorder).toHaveBeenCalledWith('p3', 0);
    expect(ctrl.activeMenu).toBeNull();

    // 3) Long-press index 1 -> tapping '删除对话' calls onDelete (confirmation modal), NOT silent delete
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow1 = findRowHoldPan(1);
    act(() => {
      holdRow1.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow1.callbacks.onFinalize?.({}, true);
    });
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-delete' }).props.onPress();
    });
    expect(onDelete).toHaveBeenCalledWith('p2');
    expect(ctrl.activeMenu).toBeNull();

    // 4) Continuous finger yank from open menu without lifting -> dismisses menu & commits reorder!
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow2Yank = findRowHoldPan(2);
    act(() => {
      holdRow2Yank.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
    });
    expect(ctrl.activeMenu?.item.id).toBe('p3');
    act(() => {
      holdRow2Yank.callbacks.onUpdate?.({
        translationX: 0,
        translationY: -(PIN_MENU_YANK_DRAG_SLOP + 130),
      });
    });
    expect(ctrl.activeMenu).toBeNull();
    expect(onDragActiveChange).toHaveBeenCalledWith(true);
    act(() => {
      holdRow2Yank.callbacks.onFinalize?.({}, true);
    });
    expect(onReorder).toHaveBeenLastCalledWith('p3', 0);
    expect(onDragActiveChange).toHaveBeenLastCalledWith(false);

    // 5) Lift finger after menu opens, then re-grab floating preview card to drag-reorder!
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow0Regrab = findRowHoldPan(0);
    act(() => {
      holdRow0Regrab.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow0Regrab.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu?.item.id).toBe('p1');
    const previewDragPan = findPreviewDragPan();
    act(() => {
      previewDragPan.callbacks.onStart?.();
      previewDragPan.callbacks.onUpdate?.({ translationX: 0, translationY: 130 });
      previewDragPan.callbacks.onFinalize?.({}, true);
    });
    expect(onReorder).toHaveBeenLastCalledWith('p1', 2);
    expect(ctrl.activeMenu).toBeNull();
    expect(onDragActiveChange).toHaveBeenLastCalledWith(false);

    // 6) Remote removal of active menu item auto-dismisses menu
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness ids={['p1', 'p2', 'p3']} />);
    });
    const holdRow1Remove = findRowHoldPan(1);
    act(() => {
      holdRow1Remove.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow1Remove.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu?.item.id).toBe('p2');
    await act(async () => {
      tree.update(<Harness ids={['p1', 'p3']} />);
    });
    expect(ctrl.activeMenu).toBeNull();
  } finally {
    measureSpy.mockRestore();
    backSpy.mockRestore();
    jest.useRealTimers();
  }
});

test('AppState background and account switch cancel active menu and unlock scroll', async () => {
  jest.useFakeTimers();
  let appStateCb: ((s: string) => void) | null = null;
  const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((_t: any, cb: any) => {
    appStateCb = cb;
    return { remove: jest.fn() };
  }) as any);
  const onDragActiveChange = jest.fn();
  let ctrl!: PinnedConversationsController;

  function Harness({ sessionKey }: { sessionKey: string }) {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey,
      onReorder: jest.fn(),
      onDragActiveChange,
      swipeController: swipe,
    });
    const items = makeTestItems(['p1', 'p2'], {
      onPress: jest.fn(),
      onUnpin: jest.fn(),
      onDelete: jest.fn(),
    });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation(function (this: any, ...args: unknown[]) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.startsWith('pin-row-wrap-')) {
        cb(0, 180, 390, 62);
      } else {
        cb(0, 0, 390, 844);
      }
    });

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness sessionKey="user-A" />);
    });
    const hold0 = findRowHoldPan(0);
    act(() => {
      hold0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      hold0.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu).not.toBeNull();

    // Backgrounding dismisses menu & unlocks scroll
    act(() => {
      appStateCb?.('background');
    });
    expect(ctrl.activeMenu).toBeNull();
    expect(onDragActiveChange).toHaveBeenLastCalledWith(false);

    // Re-open, then switch account -> cancels cleanly
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness sessionKey="user-A" />);
    });
    const hold0Again = findRowHoldPan(0);
    act(() => {
      hold0Again.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      hold0Again.callbacks.onFinalize?.({}, true);
    });
    expect(ctrl.activeMenu).not.toBeNull();

    await act(async () => {
      tree.update(<Harness sessionKey="user-B" />);
    });
    expect(ctrl.activeMenu).toBeNull();
  } finally {
    measureSpy.mockRestore();
    appStateSpy.mockRestore();
    jest.useRealTimers();
  }
});

test('Stage 1/2 and drag haptics keep iOS rigid/impactMedium/impactLight unchanged and dispatch semantic Android native haptics with API 29+ predefined fallback', async () => {
  jest.useFakeTimers();
  const hapticTrigger = ReactNativeHapticFeedback.trigger as jest.Mock;
  const vibrateSpy = jest.spyOn(Vibration, 'vibrate').mockImplementation(() => {});
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  const originalFlopsHaptics = NativeModules.FlopsHapticsModule;
  const setPlatform = (os: 'ios' | 'android', version?: string | number) => {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
    if (version !== undefined) {
      Object.defineProperty(Platform, 'Version', { value: version, configurable: true });
    }
  };
  const setPlatformOS = (os: 'ios' | 'android') => setPlatform(os);

  let ctrl!: PinnedConversationsController;
  function Harness() {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u1',
      onReorder: jest.fn(),
      swipeController: swipe,
    });
    const items = makeTestItems(['p1', 'p2', 'p3'], {
      onPress: jest.fn(),
      onUnpin: jest.fn(),
      onDelete: jest.fn(),
    });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation(function (this: any, ...args: unknown[]) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.startsWith('pin-row-wrap-')) {
        cb(0, 180, 390, 62);
      } else {
        cb(0, 0, 390, 844);
      }
    });

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    // Verify fallback library enum & real JS wrapper pass 'impactHeavy' straight to RNHapticFeedback TurboModule
    const actualTypes = jest.requireActual('react-native-haptic-feedback/lib/commonjs/types');
    expect(actualTypes.HapticFeedbackTypes.impactHeavy).toBe('impactHeavy');
    const nativeTriggerMock = jest.fn();
    jest.isolateModules(() => {
      jest.doMock('react-native-haptic-feedback/lib/commonjs/codegenSpec/NativeHapticFeedback', () => ({
        __esModule: true,
        default: { trigger: nativeTriggerMock },
      }));
      const realLib = jest.requireActual('react-native-haptic-feedback/lib/commonjs/index');
      realLib.default.trigger('impactHeavy', { enableVibrateFallback: false });
    });
    expect(nativeTriggerMock).toHaveBeenCalledTimes(1);
    expect(nativeTriggerMock).toHaveBeenCalledWith('impactHeavy', {
      enableVibrateFallback: false,
      ignoreAndroidSystemSettings: false,
    });

    // --- iOS with FlopsHapticsModule present (primary Core Haptics path) ---
    const nativePrepare = jest.fn();
    const nativeTrigger = jest.fn();
    NativeModules.FlopsHapticsModule = {
      preparePinLift: nativePrepare,
      triggerPinLift: nativeTrigger,
    };
    setPlatformOS('ios');
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    // 1) onBegin pre-warms Core Haptics with zero vibration; onStart fires triggerPinLift exactly once
    const holdRow0 = findRowHoldPan(0);
    act(() => {
      holdRow0.callbacks.onBegin?.();
    });
    expect(nativePrepare).toHaveBeenCalledTimes(1);
    expect(nativeTrigger).not.toHaveBeenCalled();
    expect(hapticTrigger).not.toHaveBeenCalled();

    act(() => {
      holdRow0.callbacks.onStart?.();
    });
    expect(nativeTrigger).toHaveBeenCalledTimes(1);
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy).not.toHaveBeenCalled();

    // Early release before Stage 2 -> no second haptic
    act(() => {
      holdRow0.callbacks.onFinalize?.({}, true);
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 100);
    });
    expect(nativeTrigger).toHaveBeenCalledTimes(1);
    expect(hapticTrigger).not.toHaveBeenCalled();

    // 2) Full Stage 1 -> Stage 2 hold -> Stage 1 Core Haptics once, Stage 2 impactMedium once
    nativePrepare.mockClear();
    nativeTrigger.mockClear();
    hapticTrigger.mockClear();
    act(() => {
      holdRow0.callbacks.onBegin?.();
      holdRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
    });
    expect(nativePrepare).toHaveBeenCalledTimes(1);
    expect(nativeTrigger).toHaveBeenCalledTimes(1);
    expect(hapticTrigger.mock.calls).toEqual([
      ['impactMedium', { enableVibrateFallback: false }],
    ]);

    // 3) Menu-yank grab stays subtle 'impactLight' (does NOT invoke Core Haptics Stage 1 lift)
    nativeTrigger.mockClear();
    hapticTrigger.mockClear();
    act(() => {
      holdRow0.callbacks.onUpdate?.({
        translationX: 0,
        translationY: PIN_MENU_YANK_DRAG_SLOP + 20,
      });
    });
    expect(nativeTrigger).not.toHaveBeenCalled();
    expect(hapticTrigger.mock.calls).toEqual([
      ['impactLight', { enableVibrateFallback: false }],
    ]);
    act(() => {
      holdRow0.callbacks.onFinalize?.({}, true);
    });

    // 4) Preview re-grab after lifting finger also stays 'impactLight'
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow1 = findRowHoldPan(1);
    nativeTrigger.mockClear();
    hapticTrigger.mockClear();
    act(() => {
      holdRow1.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow1.callbacks.onFinalize?.({}, true);
    });
    expect(nativeTrigger).toHaveBeenCalledTimes(1);
    expect(hapticTrigger.mock.calls).toEqual([
      ['impactMedium', { enableVibrateFallback: false }],
    ]);

    const previewDragPan = findPreviewDragPan();
    nativeTrigger.mockClear();
    hapticTrigger.mockClear();
    act(() => {
      previewDragPan.callbacks.onStart?.();
    });
    expect(nativeTrigger).not.toHaveBeenCalled();
    expect(hapticTrigger.mock.calls).toEqual([
      ['impactLight', { enableVibrateFallback: false }],
    ]);
    act(() => {
      previewDragPan.callbacks.onFinalize?.({}, true);
    });

    // --- iOS fallback when native module is absent (pre-rebuild binary) -> single 'rigid' ---
    delete NativeModules.FlopsHapticsModule;
    hapticTrigger.mockClear();
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const fallbackHoldRow0 = findRowHoldPan(0);
    act(() => {
      fallbackHoldRow0.callbacks.onBegin?.();
      fallbackHoldRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      fallbackHoldRow0.callbacks.onFinalize?.({}, true);
    });
    expect(hapticTrigger.mock.calls).toEqual([
      ['rigid', { enableVibrateFallback: false }],
      ['impactMedium', { enableVibrateFallback: false }],
    ]);

    // --- Android Tier 1: native FlopsHapticsModule (View.performHapticFeedback) ---
    const nativeTriggerMenu = jest.fn();
    const nativeTriggerDragGrab = jest.fn();
    const nativeTriggerSlotTick = jest.fn();
    const nativeTriggerDrop = jest.fn();
    NativeModules.FlopsHapticsModule = {
      preparePinLift: nativePrepare,
      triggerPinLift: nativeTrigger,
      triggerPinMenu: nativeTriggerMenu,
      triggerPinDragGrab: nativeTriggerDragGrab,
      triggerPinSlotTick: nativeTriggerSlotTick,
      triggerPinDrop: nativeTriggerDrop,
    };
    nativePrepare.mockClear();
    nativeTrigger.mockClear();
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const androidNativeHoldRow0 = findRowHoldPan(0);
    act(() => {
      androidNativeHoldRow0.callbacks.onBegin?.();
      androidNativeHoldRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      androidNativeHoldRow0.callbacks.onUpdate?.({
        translationX: 0,
        translationY: PIN_MENU_YANK_DRAG_SLOP + 20,
      });
      androidNativeHoldRow0.callbacks.onFinalize?.({}, true);
    });
    expect(nativePrepare).not.toHaveBeenCalled();
    expect(nativeTrigger).toHaveBeenCalledTimes(1);
    expect(nativeTriggerMenu).toHaveBeenCalledTimes(1);
    expect(nativeTriggerDragGrab).toHaveBeenCalledTimes(1);
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy).not.toHaveBeenCalled();

    // --- Android Tier 2: pre-rebuild APK on API >= 29 -> predefined hardware effects ---
    delete NativeModules.FlopsHapticsModule;
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const androidPredefinedHoldRow0 = findRowHoldPan(0);
    act(() => {
      androidPredefinedHoldRow0.callbacks.onBegin?.();
      androidPredefinedHoldRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      androidPredefinedHoldRow0.callbacks.onUpdate?.({
        translationX: 0,
        translationY: PIN_MENU_YANK_DRAG_SLOP + 20,
      });
      androidPredefinedHoldRow0.callbacks.onFinalize?.({}, true);
    });
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
      ['effectClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);
    expect(vibrateSpy).not.toHaveBeenCalled();

    // --- Android Tier 3: pre-rebuild APK on API < 29 -> legacy Vibration fallback ---
    setPlatform('android', 28);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const androidLegacyHoldRow0 = findRowHoldPan(0);
    act(() => {
      androidLegacyHoldRow0.callbacks.onBegin?.();
      androidLegacyHoldRow0.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      androidLegacyHoldRow0.callbacks.onFinalize?.({}, true);
    });
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy.mock.calls).toEqual([[10], [16]]);
  } finally {
    if (originalFlopsHaptics === undefined) {
      delete NativeModules.FlopsHapticsModule;
    } else {
      NativeModules.FlopsHapticsModule = originalFlopsHaptics;
    }
    setPlatform(originalOS as 'ios' | 'android', originalVersion);
    vibrateSpy.mockRestore();
    measureSpy.mockRestore();
    jest.useRealTimers();
  }
});

test('Slot tick and drop haptics preserve iOS selection/impactLight and route Android through native FlopsHapticsModule or API 29+ predefined fallback', () => {
  const hapticTrigger = ReactNativeHapticFeedback.trigger as jest.Mock;
  const vibrateSpy = jest.spyOn(Vibration, 'vibrate').mockImplementation(() => {});
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  const originalFlopsHaptics = NativeModules.FlopsHapticsModule;
  const setPlatform = (os: 'ios' | 'android', version: string | number) => {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
    Object.defineProperty(Platform, 'Version', { value: version, configurable: true });
  };

  try {
    setPlatform('ios', '18.0');
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    triggerPinSlotTickHaptic();
    triggerPinDropHaptic();
    expect(hapticTrigger.mock.calls).toEqual([
      ['selection', { enableVibrateFallback: false }],
      ['impactLight', { enableVibrateFallback: false }],
    ]);
    expect(vibrateSpy).not.toHaveBeenCalled();

    const nativeSlotTick = jest.fn();
    const nativeDrop = jest.fn();
    NativeModules.FlopsHapticsModule = {
      triggerPinSlotTick: nativeSlotTick,
      triggerPinDrop: nativeDrop,
    };
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    triggerPinSlotTickHaptic();
    triggerPinDropHaptic();
    expect(nativeSlotTick).toHaveBeenCalledTimes(1);
    expect(nativeDrop).toHaveBeenCalledTimes(1);
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy).not.toHaveBeenCalled();

    delete NativeModules.FlopsHapticsModule;
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    triggerPinSlotTickHaptic();
    triggerPinDropHaptic();
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectTick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
      ['effectClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);
    expect(vibrateSpy).not.toHaveBeenCalled();

    setPlatform('android', 28);
    hapticTrigger.mockClear();
    vibrateSpy.mockClear();
    triggerPinSlotTickHaptic();
    triggerPinDropHaptic();
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy.mock.calls).toEqual([[6], [8]]);
  } finally {
    if (originalFlopsHaptics === undefined) {
      delete NativeModules.FlopsHapticsModule;
    } else {
      NativeModules.FlopsHapticsModule = originalFlopsHaptics;
    }
    setPlatform(originalOS as 'ios' | 'android', originalVersion);
    vibrateSpy.mockRestore();
  }
});

test('Pinned menu card renders native BouncyGlassCard on iOS 26+, falls back cleanly on iOS < 26 and Android, and renders semantic icons on every option', async () => {
  jest.useFakeTimers();
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  const setPlatform = (os: 'ios' | 'android', version: string | number) => {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
    Object.defineProperty(Platform, 'Version', { value: version, configurable: true });
  };

  const onUnpin = jest.fn();
  const onDelete = jest.fn();
  const onReorder = jest.fn();
  let ctrl!: PinnedConversationsController;
  let setThemePreference!: (pref: 'light' | 'dark' | 'system') => void;

  function InnerHarness() {
    const { setPreference } = useAppTheme();
    setThemePreference = setPreference;
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u1',
      onReorder,
      swipeController: swipe,
    });
    const items = makeTestItems(['p1', 'p2', 'p3'], {
      onPress: jest.fn(),
      onUnpin,
      onDelete,
    });
    return (
      <ConversationSwipeProvider controller={swipe}>
        <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
        <PinnedConversationMenuHost controller={ctrl} />
      </ConversationSwipeProvider>
    );
  }

  function Harness() {
    return (
      <ThemeProvider>
        <InnerHarness />
      </ThemeProvider>
    );
  }

  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation(function (this: any, ...args: unknown[]) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.startsWith('pin-row-wrap-')) {
        cb(0, 180, 390, 62);
      } else {
        cb(0, 0, 390, 844);
      }
    });

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    // 1) iOS 26+ -> uses native BouncyGlassCard (cornerRadius=28, interactive=false) + all 3 icons
    setPlatform('ios', '26.0');
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });
    const holdRow2 = findRowHoldPan(2);
    act(() => {
      holdRow2.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow2.callbacks.onFinalize?.({}, true);
    });
    const { BouncyGlassCard: MockedGlassCard } = require('../src/components/BouncyGlassCard');
    const glassNodes = tree.root.findAllByType(MockedGlassCard);
    expect(glassNodes).toHaveLength(1);
    expect(glassNodes[0].props.cornerRadius).toBe(28);
    expect(glassNodes[0].props.interactive).toBe(false);
    expect(tree.root.findAllByProps({ testID: 'pin-context-menu-preview-background' })).toHaveLength(0);

    const getBackdropBg = () =>
      StyleSheet.flatten(tree.root.findByProps({ testID: 'pin-context-menu-backdrop' }).props.style)
        .backgroundColor;

    const getIconName = (actionTestId: string) =>
      tree.root.findByProps({ testID: `${actionTestId}-icon` }).findByType('Ionicons' as any).props.name;
    expect(getBackdropBg()).toBe('rgba(0,0,0,0.16)');
    expect(getIconName('pin-menu-action-move-top')).toBe('arrow-up-outline');
    expect(getIconName('pin-menu-action-unpin')).toBe('pin-outline');
    expect(getIconName('pin-menu-action-delete')).toBe('trash-outline');

    // Menu actions remain clickable inside BouncyGlassCard
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-unpin' }).props.onPress();
    });
    expect(onUnpin).toHaveBeenCalledWith('p3');
    expect(ctrl.activeMenu).toBeNull();

    // 2) iOS < 26 -> does NOT mount BouncyGlassCard, keeps solid fallback + icons
    setPlatform('ios', '18.5');
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow1Ios18 = findRowHoldPan(1);
    act(() => {
      holdRow1Ios18.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow1Ios18.callbacks.onFinalize?.({}, true);
    });
    expect(tree.root.findAllByType(MockedGlassCard)).toHaveLength(0);
    expect(getBackdropBg()).toBe('rgba(0,0,0,0.08)');
    expect(getIconName('pin-menu-action-move-top')).toBe('arrow-up-outline');
    expect(getIconName('pin-menu-action-unpin')).toBe('pin-outline');
    expect(getIconName('pin-menu-action-delete')).toBe('trash-outline');

    // Dismiss via backdrop
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-context-menu-backdrop' }).props.onPress();
    });
    expect(ctrl.activeMenu).toBeNull();

    // 3) Android -> does NOT mount BouncyGlassCard, keeps solid fallback + icons + clickability
    setPlatform('android', 34);
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const holdRow2Android = findRowHoldPan(2);
    act(() => {
      holdRow2Android.callbacks.onStart?.();
      jest.advanceTimersByTime(PIN_MENU_EXTRA_HOLD_MS + 10);
      holdRow2Android.callbacks.onFinalize?.({}, true);
    });
    expect(tree.root.findAllByType(MockedGlassCard)).toHaveLength(0);
    expect(getBackdropBg()).toBe('rgba(0,0,0,0.16)');
    await act(async () => setThemePreference('dark'));
    expect(getBackdropBg()).toBe('rgba(0,0,0,0.36)');
    await act(async () => setThemePreference('system'));
    const androidPreview = tree.root.findByProps({ testID: 'pin-context-menu-preview' });
    const background = androidPreview.findByProps({ testID: 'pin-context-menu-preview-background' });
    expect(background.props.collapsable).toBe(false);
    expect(background.props.pointerEvents).toBe('none');
    expect(background.findAllByType(Text)).toHaveLength(0);
    expect(androidPreview.findAllByType(Text).length).toBeGreaterThan(0);
    expect(getIconName('pin-menu-action-delete')).toBe('trash-outline');
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-delete' }).props.onPress();
    });
    expect(onDelete).toHaveBeenCalledWith('p3');
    expect(ctrl.activeMenu).toBeNull();
  } finally {
    setPlatform(originalOS as 'ios' | 'android', originalVersion);
    measureSpy.mockRestore();
    jest.useRealTimers();
  }
});

test('drag reorder defers visual SV reset until reordered items commit (no 67ms snap-back glitch)', async () => {
  jest.useFakeTimers();
  const callbacks = { onPress: jest.fn(), onUnpin: jest.fn(), onDelete: jest.fn() };
  let ctrl!: PinnedConversationsController;
  let reorderRequested: [string, number] | null = null;
  const onReorder = jest.fn((id: string, toIdx: number) => {
    reorderRequested = [id, toIdx];
  });

  function Harness({ ids }: { ids: string[] }) {
    const swipe = useConversationSwipeController();
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <Inner ids={ids} swipe={swipe} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }
  function Inner({
    ids,
    swipe,
  }: {
    ids: string[];
    swipe: ReturnType<typeof useConversationSwipeController>;
  }) {
    ctrl = usePinnedConversationsController({
      sessionKey: 'u-settle-1',
      onReorder,
      swipeController: swipe,
    });
    return (
      <View>
        <PinnedConversationsSection
          items={makeTestItems(ids, callbacks)}
          controller={ctrl}
          swipeController={swipe}
        />
        <PinnedConversationMenuHost controller={ctrl} />
      </View>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness ids={['p1', 'p2', 'p3']} />);
    });

    const holdRow0 = findRowHoldPan(0);
    act(() => {
      holdRow0.callbacks.onStart?.();
      holdRow0.callbacks.onUpdate?.({ translationX: 0, translationY: 130 });
      holdRow0.callbacks.onFinalize?.({ velocityY: 0 }, true);
    });

    // Reorder callback fired, but React hasn't committed ['p2', 'p3', 'p1'] yet:
    // activeDragIndexSV & pendingReorderHoldSV MUST remain held so rows don't flash back to old slots!
    expect(reorderRequested).toEqual(['p1', 2]);
    expect(ctrl.pendingReorderHoldSV.value).toBe(1);
    expect(ctrl.activeDragIndexSV.value).toBe(0);
    expect(ctrl.hoverIndexSV.value).toBe(2);

    // Committing the reordered array synchronously flushes the visual hold inside useLayoutEffect!
    await act(async () => {
      tree.update(<Harness ids={['p2', 'p3', 'p1']} />);
    });
    expect(ctrl.pendingReorderHoldSV.value).toBe(0);
    expect(ctrl.activeDragIndexSV.value).toBe(-1);
    expect(ctrl.hoverIndexSV.value).toBe(-1);
  } finally {
    jest.useRealTimers();
  }
});

test('isTapSuppressed never reads SharedValue.value during React Pressable render while still guarding lift/drag/menu', async () => {
  const callbacks = { onPress: jest.fn(), onUnpin: jest.fn(), onDelete: jest.fn() };
  let ctrl!: PinnedConversationsController;

  function Harness() {
    const swipe = useConversationSwipeController();
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <Inner swipe={swipe} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }
  function Inner({ swipe }: { swipe: ReturnType<typeof useConversationSwipeController> }) {
    ctrl = usePinnedConversationsController({
      sessionKey: 'u-strict-1',
      onReorder: jest.fn(),
      swipeController: swipe,
    });
    return (
      <View>
        <PinnedConversationsSection
          items={makeTestItems(['p1', 'p2'], callbacks)}
          controller={ctrl}
          swipeController={swipe}
        />
        <PinnedConversationMenuHost controller={ctrl} />
      </View>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(<Harness />);
  });

  // Instrument phaseSV & activeDragIndexSV to throw if read from JS inside isTapSuppressed
  const svReadSpy = jest.fn();
  for (const sv of [ctrl.phaseSV, ctrl.activeDragIndexSV] as any[]) {
    let inner = sv.value;
    Object.defineProperty(sv, 'value', {
      configurable: true,
      get() {
        svReadSpy();
        return inner;
      },
      set(v) {
        inner = v;
      },
    });
  }

  // Idle -> not suppressed, 0 SharedValue reads
  expect(ctrl.isTapSuppressed()).toBe(false);
  expect(svReadSpy).toHaveBeenCalledTimes(0);

  // Stage 1 lift -> suppressed via JS ref, 0 SharedValue reads
  act(() => {
    ctrl.setLiftActive(true);
  });
  expect(ctrl.isTapSuppressed()).toBe(true);
  expect(svReadSpy).toHaveBeenCalledTimes(0);

  // Dragging -> suppressed via activeDragRowIdRef, 0 SharedValue reads
  act(() => {
    ctrl.beginDragLock('p1');
  });
  expect(ctrl.isTapSuppressed()).toBe(true);
  expect(svReadSpy).toHaveBeenCalledTimes(0);

  // Pressable style callback on ConversationRow evaluated with pressed:true -> 0 SharedValue reads
  const pressables = tree.root.findAll(
    (node) => typeof node.props?.style === 'function' && node.props?.accessibilityRole === 'button',
  );
  expect(pressables.length).toBeGreaterThan(0);
  pressables[0].props.style({ pressed: true });
  expect(svReadSpy).toHaveBeenCalledTimes(0);
});

test('Android Stage 1 lift applies opaque background + elevation shadow on rowShadowBase (zero at rest, right-angle in Stage 1, respects Reduce Motion) without changing iOS', async () => {
  const Reanimated = require('react-native-reanimated');
  const capturedWorklets: Array<() => Record<string, any>> = [];
  const origUseAnimatedStyle = Reanimated.useAnimatedStyle;
  const origUseReducedMotion = Reanimated.useReducedMotion;
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  let mockReduced = false;
  Reanimated.useAnimatedStyle = (fn: () => Record<string, any>) => {
    capturedWorklets.push(fn);
    return {};
  };
  Reanimated.useReducedMotion = () => mockReduced;
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  Object.defineProperty(Platform, 'Version', { value: 36, configurable: true });

  let ctrl!: PinnedConversationsController;
  function Harness() {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u-shadow',
      onReorder: jest.fn(),
      swipeController: swipe,
    });
    const items = makeTestItems(['p1', 'p2'], {
      onPress: jest.fn(),
      onUnpin: jest.fn(),
      onDelete: jest.fn(),
    });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={items} controller={ctrl} swipeController={swipe} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });
    // Per row, useAnimatedStyle order: rowSiblingStyle (0), rowActiveMotionStyle (1), rowCardClipStyle (2), ...
    // Find the first worklet that returns { elevation, backgroundColor, transform } for row 0
    const row0MotionWorklet = capturedWorklets.find((fn) => {
      const res = fn();
      return typeof res?.elevation === 'number' && 'backgroundColor' in res && Array.isArray(res?.transform);
    });
    expect(row0MotionWorklet).toBeDefined();

    // At rest: transparent background, zero elevation, scale 1
    const restStyle = row0MotionWorklet!();
    expect(restStyle.elevation).toBe(0);
    expect(restStyle.backgroundColor).toBe('transparent');
    expect(restStyle.borderRadius).toBe(0);
    expect(restStyle.transform).toEqual([{ translateX: 0 }, { translateY: 0 }, { scale: 1 }]);

    // Stage 1 lift on row 0: opaque surface background, elevation 14, right-angle borderRadius 0, peak scale 1.042
    const holdRow0 = findRowHoldPan(0);
    act(() => {
      holdRow0.callbacks.onStart?.();
    });
    const stage1Style = row0MotionWorklet!();
    expect(stage1Style.elevation).toBe(14);
    expect(stage1Style.backgroundColor).not.toBe('transparent');
    expect(stage1Style.borderRadius).toBe(0);
    expect(stage1Style.transform[2].scale).toBeCloseTo(1.042, 3);

    // Reduce Motion: keeps shadow elevation 14 while disabling scale boost (scale = 1)
    mockReduced = true;
    capturedWorklets.length = 0;
    mockCapturedGestures.length = 0;
    await act(async () => {
      tree.update(<Harness />);
    });
    const reducedMotionWorklet = capturedWorklets.find((fn) => {
      const res = fn();
      return typeof res?.elevation === 'number' && 'backgroundColor' in res && Array.isArray(res?.transform);
    });
    expect(reducedMotionWorklet).toBeDefined();
    const reducedStage1 = reducedMotionWorklet!();
    expect(reducedStage1.elevation).toBe(14);
    expect(reducedStage1.transform[2].scale).toBe(1);
  } finally {
    Reanimated.useAnimatedStyle = origUseAnimatedStyle;
    Reanimated.useReducedMotion = origUseReducedMotion;
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    Object.defineProperty(Platform, 'Version', { value: originalVersion, configurable: true });
    act(() => tree?.unmount());
  }
});
