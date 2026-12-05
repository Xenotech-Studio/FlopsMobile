/**
 * Pin 列表筛选（「正常显示」/「包含折叠」）单元测试与交互回归：
 *  1. 纯筛选逻辑 selectPinnedConversations 与文案常量（严格「正常显示」/「包含折叠」）。
 *  2. buildPinnedSwipeActions：普通 Pin 左滑「折叠 / 取消 Pin」、包含折叠下的已折叠 Pin 左滑「展开 / 取消 Pin」。
 *  3. ConversationProvider：allPinnedConversations 全量保序、pinnedConversations 仅正常项、
 *     切换筛选零写操作/不改 Pin 或折叠状态与顺序/不影响普通对话列表、
 *     reorderPinnedConversation 在正常显示与包含折叠两态下均生成正确原子 move 且不破坏折叠状态。
 *  4. PinnedConversationsSection + PinnedConversationMenuHost：headerRight 筛选入口、
 *     全折叠空态保留段头与筛选入口、已折叠行轻度标识与无障碍、左滑展开与长按菜单回归。
 */
import React from 'react';
import { AppState, Platform, Text, TouchableOpacity } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  PIN_LIST_FILTER_LABELS,
  buildPinnedSwipeActions,
  selectPinnedConversations,
} from '../src/components/conversationMenuHelpers';
import {
  PinnedConversationMenuHost,
  PinnedConversationsSection,
  usePinnedConversationsController,
  type PinnedConversationItemData,
} from '../src/components/PinnedConversationsSection';
import {
  ConversationSwipeProvider,
  useConversationSwipeController,
} from '../src/components/SwipeableConversationRow';
import {
  ConversationProvider,
  useConversations,
  usePinnedConversations,
} from '../src/context/ConversationContext';
import { ThemeProvider } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: async () => 'pin-filter-test-instance',
}));
jest.mock('react-native-haptic-feedback', () => ({
  trigger: jest.fn(),
}));
jest.mock('../src/utils/pinLiftHaptics', () => ({
  preparePinLiftHaptic: jest.fn(),
  triggerPinLiftHaptic: jest.fn(),
  triggerPinMenuHaptic: jest.fn(),
  triggerPinDragGrabHaptic: jest.fn(),
  triggerPinSlotTickHaptic: jest.fn(),
  triggerPinDropHaptic: jest.fn(),
}));
jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  const { Text: RNText } = require('react-native');
  return function MockIonicons(props: { name: string; testID?: string }) {
    return ReactLib.createElement(RNText, { testID: props.testID }, props.name);
  };
});
jest.mock('react-native-linear-gradient', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return function MockLinearGradient(props: Record<string, unknown>) {
    return ReactLib.createElement(RNView, props);
  };
});
jest.mock('../src/components/BouncyGlassCard', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    BouncyGlassCard: function MockBouncyGlassCard(props: {
      children?: React.ReactNode;
      style?: unknown;
      testID?: string;
    }) {
      return ReactLib.createElement(
        RNView,
        { testID: props.testID ?? 'mock-bouncy-glass-card', style: props.style },
        props.children,
      );
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  function makeChainable(kind: string) {
    const g: Record<string, unknown> = { __kind: kind, __handlers: {} };
    const methods = [
      'enabled',
      'maxDistance',
      'minDistance',
      'minDuration',
      'activeOffsetX',
      'failOffsetY',
      'activateAfterLongPress',
      'shouldCancelWhenOutside',
      'onBegin',
      'onStart',
      'onUpdate',
      'onEnd',
      'onFinalize',
    ];
    for (const m of methods) {
      g[m] = (arg: unknown) => {
        (g.__handlers as Record<string, unknown>)[m] = arg;
        return g;
      };
    }
    return g;
  }
  return {
    Gesture: {
      Pan: () => makeChainable('Pan'),
      Tap: () => makeChainable('Tap'),
      LongPress: () => makeChainable('LongPress'),
      Race: (...gestures: unknown[]) => ({ __kind: 'Race', gestures }),
    },
    GestureDetector: ({
      children,
      gesture,
    }: {
      children: React.ReactNode;
      gesture: unknown;
    }) => ReactLib.createElement('GestureDetectorMock', { gesture }, children),
  };
});
jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  const AnimatedView = ReactLib.forwardRef(function AnimatedView(
    props: Record<string, unknown>,
    ref: unknown,
  ) {
    return ReactLib.createElement(RNView, { ...props, ref });
  });
  return {
    __esModule: true,
    default: { View: AnimatedView },
    View: AnimatedView,
    Easing: {
      cubic: (t: number) => t,
      out: (fn: (t: number) => number) => fn,
      inOut: (fn: (t: number) => number) => fn,
    },
    Extrapolation: { CLAMP: 'clamp' },
    cancelAnimation: jest.fn(),
    interpolate: (v: number, input: number[], output: number[]) => {
      if (v <= input[0]) return output[0];
      if (v >= input[input.length - 1]) return output[output.length - 1];
      for (let i = 0; i < input.length - 1; i++) {
        if (v >= input[i] && v <= input[i + 1]) {
          const t = (v - input[i]) / (input[i + 1] - input[i]);
          return output[i] + (output[i + 1] - output[i]) * t;
        }
      }
      return output[0];
    },
    runOnJS:
      (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        fn(...args),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useReducedMotion: () => true,
    useSharedValue: (init: unknown) => {
      const ref = ReactLib.useRef(null);
      if (ref.current === null) ref.current = { value: init };
      return ref.current;
    },
    withSpring: (to: number, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return to;
    },
    withTiming: (to: number, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return to;
    },
  };
});

let mockSession: { user_id: string; server_base_url: string; access_token: string } | null = null;
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));

let mockServerPins: {
  conversation_ids: string[];
  collapsed_ids: string[];
  seq: number;
  initialized: boolean;
} = {
  conversation_ids: ['p1', 'p2-collapsed', 'p3'],
  collapsed_ids: ['p2-collapsed'],
  seq: 1,
  initialized: true,
};
let mockPinWrites: unknown[][] = [];

const MOCK_BY_ID: Record<string, { id: string; title: string; updated_at: string }> = {
  p1: { id: 'p1', title: '正常 Pin 1', updated_at: '2026-12-04T08:00:00Z' },
  'p2-collapsed': {
    id: 'p2-collapsed',
    title: '历史折叠 Pin 2',
    updated_at: '2026-11-01T08:00:00Z',
  },
  p3: { id: 'p3', title: '正常 Pin 3', updated_at: '2026-12-04T07:00:00Z' },
};

jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 20,
  fetchConversationIndex: async () => [],
  fetchConversationsByIds: async (_session: unknown, ids: string[]) =>
    ids.map((id) => MOCK_BY_ID[id]).filter(Boolean),
  listConversations: async () => ({
    conversations: [
      { id: 'p1', title: '正常 Pin 1', updated_at: '2026-12-04T08:00:00Z' },
      { id: 'n1', title: '普通对话 1', updated_at: '2026-12-04T06:00:00Z' },
    ],
    hasMore: false,
  }),
  conversationPins: async (_session: unknown, ops?: Array<{ op: string; id?: string; collapsed?: boolean }>) => {
    if (ops) {
      const { applyPinOperations: mockApplyPinOperations } = require('../src/utils/conversationPins');
      mockPinWrites.push(ops);
      const nextIds = mockApplyPinOperations(mockServerPins.conversation_ids, ops);
      let nextCollapsed = new Set(mockServerPins.collapsed_ids);
      for (const op of ops) {
        if (op.op === 'set_collapsed' && op.id) {
          if (op.collapsed && nextIds.includes(op.id)) nextCollapsed.add(op.id);
          else nextCollapsed.delete(op.id);
        }
        if (op.op === 'remove' && op.id) {
          nextCollapsed.delete(op.id);
        }
      }
      mockServerPins = {
        ...mockServerPins,
        conversation_ids: nextIds,
        collapsed_ids: nextIds.filter((id) => nextCollapsed.has(id)),
        seq: mockServerPins.seq + 1,
      };
    }
    return mockServerPins;
  },
  runInboxStream: () => new Promise(() => {}),
}));

const originalOS = Platform.OS;
const originalVersion = Platform.Version;
function setPlatform(os: 'ios' | 'android', version: string | number) {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: os });
  Object.defineProperty(Platform, 'Version', { configurable: true, value: version });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockSession = {
    user_id: 'u-pin-filter',
    server_base_url: 'https://test.local/',
    access_token: 'tok',
  };
  mockServerPins = {
    conversation_ids: ['p1', 'p2-collapsed', 'p3'],
    collapsed_ids: ['p2-collapsed'],
    seq: 1,
    initialized: true,
  };
  mockPinWrites = [];
  AppState.currentState = 'active';
  setPlatform('ios', '26.0');
});

afterEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
  Object.defineProperty(Platform, 'Version', { configurable: true, value: originalVersion });
});

/* ---------------- 1. Pure filter & swipe helpers ---------------- */

test('selectPinnedConversations obeys exact labels, excludes collapsed in normal mode, preserves order in include_collapsed mode, and never mutates inputs', () => {
  expect(PIN_LIST_FILTER_LABELS).toEqual({
    normal: '正常显示',
    include_collapsed: '包含折叠',
  });

  const all = [
    { id: 'p1', title: 'A' },
    { id: 'p2', title: 'B (collapsed)' },
    { id: 'p3', title: 'C' },
    { id: 'p4', title: 'D (collapsed)' },
  ];
  const collapsed = ['p2', 'p4'];
  const allSnap = [...all];
  const collapsedSnap = [...collapsed];

  expect(selectPinnedConversations(all, collapsed, 'normal').map((c) => c.id)).toEqual([
    'p1',
    'p3',
  ]);
  expect(
    selectPinnedConversations(all, collapsed, 'include_collapsed').map((c) => c.id),
  ).toEqual(['p1', 'p2', 'p3', 'p4']);

  // All collapsed edge case
  expect(selectPinnedConversations(all, ['p1', 'p2', 'p3', 'p4'], 'normal')).toEqual([]);
  expect(
    selectPinnedConversations(all, ['p1', 'p2', 'p3', 'p4'], 'include_collapsed').map((c) => c.id),
  ).toEqual(['p1', 'p2', 'p3', 'p4']);

  // Inputs remain untouched
  expect(all).toEqual(allSnap);
  expect(collapsed).toEqual(collapsedSnap);
});

test('buildPinnedSwipeActions switches first action between 折叠 (pinned) and 展开 (collapsed) while keeping 取消 Pin', () => {
  const onCollapse = jest.fn();
  const onExpand = jest.fn();
  const onUnpin = jest.fn();

  const normalActions = buildPinnedSwipeActions({
    pinState: 'pinned',
    onCollapse,
    onExpand,
    onUnpin,
  });
  expect(normalActions.map((a) => ({ id: a.id, label: a.label }))).toEqual([
    { id: 'collapse', label: '折叠' },
    { id: 'unpin', label: '取消 Pin' },
  ]);
  normalActions[0].onPress();
  expect(onCollapse).toHaveBeenCalledTimes(1);
  expect(onExpand).not.toHaveBeenCalled();

  const collapsedActions = buildPinnedSwipeActions({
    pinState: 'collapsed',
    onCollapse,
    onExpand,
    onUnpin,
  });
  expect(collapsedActions.map((a) => ({ id: a.id, label: a.label }))).toEqual([
    { id: 'expand', label: '展开' },
    { id: 'unpin', label: '取消 Pin' },
  ]);
  collapsedActions[0].onPress();
  expect(onExpand).toHaveBeenCalledTimes(1);
  collapsedActions[1].onPress();
  expect(onUnpin).toHaveBeenCalledTimes(1);
});

/* ---------------- 2. ConversationProvider integration ---------------- */

test('ConversationProvider exposes allPinnedConversations with older collapsed metadata, zero writes on filter view, and accurate reorder in both modes', async () => {
  let pins!: ReturnType<typeof usePinnedConversations>;
  let convs!: ReturnType<typeof useConversations>;

  function Probe() {
    pins = usePinnedConversations();
    convs = useConversations();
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

  // Initial state: p2-collapsed is outside convList, still fetched via pinRows & preserved in exact order
  expect(pins.pinIds).toEqual(['p1', 'p2-collapsed', 'p3']);
  expect(pins.collapsedPinIds).toEqual(['p2-collapsed']);
  expect(pins.pinnedConversations.map((c) => c.id)).toEqual(['p1', 'p3']);
  expect(pins.allPinnedConversations.map((c) => ({ id: c.id, title: c.title }))).toEqual([
    { id: 'p1', title: '正常 Pin 1' },
    { id: 'p2-collapsed', title: '历史折叠 Pin 2' },
    { id: 'p3', title: '正常 Pin 3' },
  ]);
  const convListRefBefore = convs;
  expect(mockPinWrites).toHaveLength(0);

  // Reorder in includeCollapsed mode: move collapsed item p2-collapsed to top (index 0)
  let moved = false;
  await act(async () => {
    moved = pins.reorderPinnedConversation('p2-collapsed', 0, { includeCollapsed: true });
    await flushMicrotasks();
  });
  expect(moved).toBe(true);
  expect(mockPinWrites).toEqual([
    [{ op: 'move', id: 'p2-collapsed', anchor_id: 'p1', after: false }],
  ]);
  // Order updated AND p2-collapsed remains collapsed! Normal convList untouched!
  expect(pins.pinIds).toEqual(['p2-collapsed', 'p1', 'p3']);
  expect(pins.collapsedPinIds).toEqual(['p2-collapsed']);
  expect(pins.pinnedConversations.map((c) => c.id)).toEqual(['p1', 'p3']);
  expect(pins.allPinnedConversations.map((c) => c.id)).toEqual(['p2-collapsed', 'p1', 'p3']);
  expect(convs).toBe(convListRefBefore);

  // Reorder in normal mode (default includeCollapsed=false): move p3 above p1 without disturbing p2-collapsed
  await act(async () => {
    moved = pins.reorderPinnedConversation('p3', 0);
    await flushMicrotasks();
  });
  expect(moved).toBe(true);
  expect(pins.pinIds).toEqual(['p2-collapsed', 'p3', 'p1']);
  expect(pins.collapsedPinIds).toEqual(['p2-collapsed']);
  expect(pins.pinnedConversations.map((c) => c.id)).toEqual(['p3', 'p1']);

  // Collapse p3 & verify allPinnedConversations still holds all 3 in order
  await act(async () => {
    pins.collapsePinnedConversation('p3');
    await flushMicrotasks();
  });
  expect(pins.pinnedConversations.map((c) => c.id)).toEqual(['p1']);
  expect(pins.allPinnedConversations.map((c) => c.id)).toEqual(['p2-collapsed', 'p3', 'p1']);
  expect(pins.collapsedPinIds).toEqual(['p2-collapsed', 'p3']);

  // Expand p2-collapsed via pinConversation -> restores to normal pin without changing order
  await act(async () => {
    pins.pinConversation('p2-collapsed');
    await flushMicrotasks();
  });
  expect(pins.collapsedPinIds).toEqual(['p3']);
  expect(pins.pinnedConversations.map((c) => c.id)).toEqual(['p2-collapsed', 'p1']);
  expect(pins.allPinnedConversations.map((c) => c.id)).toEqual(['p2-collapsed', 'p3', 'p1']);

  await act(async () => {
    tree.unmount();
  });
});

/* ---------------- 3. PinnedConversationsSection UI & menu regression ---------------- */

test('PinnedConversationsSection renders headerRight filter entry, supports showWhenEmpty when all pins are collapsed, and shows collapsed indicator + expand/menu actions', async () => {
  const onPin = jest.fn();
  const onCollapse = jest.fn();
  const onUnpin = jest.fn();
  const onReorder = jest.fn();
  const onFilterPress = jest.fn();

  const normalItem: PinnedConversationItemData = {
    id: 'p1',
    title: '正常 Pin',
    source: 'pinned',
    pinState: 'pinned',
    onPress: jest.fn(),
    onPin,
    onCollapse,
    onUnpin,
    onRename: jest.fn(),
    onCopyRef: jest.fn(),
    onShowInfo: jest.fn(),
    onArchive: jest.fn(),
    archiveUnavailable: true,
    onRequestDelete: jest.fn(),
    actions: buildPinnedSwipeActions({
      pinState: 'pinned',
      onCollapse,
      onExpand: onPin,
      onUnpin,
    }),
  };

  const collapsedItem: PinnedConversationItemData = {
    id: 'p2',
    title: '折叠 Pin',
    source: 'pinned',
    pinState: 'collapsed',
    onPress: jest.fn(),
    onPin,
    onCollapse,
    onUnpin,
    onRename: jest.fn(),
    onCopyRef: jest.fn(),
    onShowInfo: jest.fn(),
    onArchive: jest.fn(),
    archiveUnavailable: true,
    onRequestDelete: jest.fn(),
    actions: buildPinnedSwipeActions({
      pinState: 'collapsed',
      onCollapse,
      onExpand: onPin,
      onUnpin,
    }),
  };

  let ctrl!: ReturnType<typeof usePinnedConversationsController>;
  function Harness({
    items,
    showWhenEmpty = false,
    emptyHint = null,
  }: {
    items: PinnedConversationItemData[];
    showWhenEmpty?: boolean;
    emptyHint?: string | null;
  }) {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u-ui',
      onReorder,
      swipeController: swipe,
    });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection
            items={items}
            controller={ctrl}
            swipeController={swipe}
            showWhenEmpty={showWhenEmpty}
            emptyHint={emptyHint}
            headerRight={
              <TouchableOpacity testID="custom-pin-filter" onPress={onFilterPress}>
                <Text>筛选</Text>
              </TouchableOpacity>
            }
          />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;

  // Backward compatibility: items=[] with showWhenEmpty=false returns null
  await act(async () => {
    tree = ReactTestRenderer.create(<Harness items={[]} showWhenEmpty={false} />);
  });
  expect(tree.root.findAllByProps({ testID: 'pinned-conversations-section' })).toHaveLength(0);

  // All-collapsed normal view: showWhenEmpty=true keeps header + filter entry + hint
  await act(async () => {
    tree.update(<Harness items={[]} showWhenEmpty emptyHint="已折叠 1 个 Pin 对话" />);
  });
  expect(
    tree.root.findAll(
      (n) => typeof n.type === 'string' && n.props.testID === 'pinned-conversations-section',
    ),
  ).toHaveLength(1);
  expect(tree.root.findByProps({ testID: 'custom-pin-filter' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pinned-empty-hint' }).props.children).toBe(
    '已折叠 1 个 Pin 对话',
  );

  // Include-collapsed view: normal + collapsed items rendered with subtle collapsed icon only on collapsed row
  await act(async () => {
    tree.update(<Harness items={[normalItem, collapsedItem]} showWhenEmpty />);
  });
  expect(
    tree.root.findAll(
      (n) => typeof n.type === 'string' && n.props.testID === 'conversation-row-collapsed-icon',
    ),
  ).toHaveLength(1);
  const collapsedRowNode = tree.root.findByProps({ testID: 'pin-row-p2' });
  expect(collapsedRowNode.findByProps({ accessibilityLabel: '折叠 Pin，已折叠' })).toBeTruthy();
  // Collapsed row swipe action is 展开 (expand) and invokes onPin
  const expandSwipeBtn = tree.root.findByProps({ testID: 'pin-row-p2-action-expand' });
  await act(async () => {
    expandSwipeBtn.props.onPress();
  });
  expect(onPin).toHaveBeenCalledTimes(1);

  // Open long-press menu on collapsed Pin (index 1) -> shows 移到最前, 展开到 Pin 区, 取消 Pin, plus original menu items
  await act(async () => {
    ctrl.openMenu({
      item: collapsedItem,
      index: 1,
      count: 2,
      source: 'pinned',
      anchorX: 0,
      anchorY: 160,
      anchorWidth: 390,
      anchorHeight: 60,
      hostWidth: 390,
      hostHeight: 844,
    });
  });

  expect(tree.root.findByProps({ testID: 'pin-menu-action-rename' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-copy-ref' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-info' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-move-top' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-pin' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-unpin' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pin-menu-action-delete' })).toBeTruthy();
  expect(tree.root.findAllByProps({ testID: 'pin-menu-action-collapse' })).toHaveLength(0);

  // Clicking 移到最前 invokes onReorder('p2', 0)
  await act(async () => {
    tree.root.findByProps({ testID: 'pin-menu-action-move-top' }).props.onPress();
  });
  expect(onReorder).toHaveBeenCalledWith('p2', 0);

  await act(async () => {
    tree.unmount();
  });
});
