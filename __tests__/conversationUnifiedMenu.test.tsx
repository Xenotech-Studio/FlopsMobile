import React from 'react';
import { Alert, BackHandler, Platform, StyleSheet, View } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  ARCHIVE_UNAVAILABLE_MESSAGE,
  ARCHIVE_UNAVAILABLE_TITLE,
  buildConversationReferenceUrl,
  buildNormalSwipeActions,
  buildPinnedSwipeActions,
  getConversationPinState,
  resolveConversationProjectStatus,
} from '../src/components/conversationMenuHelpers';
import {
  PIN_MENU_GAP,
  PIN_SCREEN_SAFE_MARGIN,
  computeLockedSubmenuGeometry,
  computePinMenuLayout,
} from '../src/components/pinnedSwipeMath';
import { ConversationRenameModal } from '../src/components/ConversationRenameModal';
import {
  NormalConversationMenuRow,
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
  useConversationActions,
  useConversations,
  usePinnedConversations,
  useProjectConversations,
} from '../src/context/ConversationContext';
import { ThemeProvider, useAppTheme } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('../src/components/InboxListIndicators', () => ({
  InboxRunSpinner: 'InboxRunSpinner',
  InboxBgTaskIcon: 'InboxBgTaskIcon',
  InboxUnreadCheck: 'InboxUnreadCheck',
}));
jest.mock('../src/components/BouncyGlassCard', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  return {
    BouncyGlassCard: ({ children, ...rest }: any) =>
      ReactLib.createElement(RnView, { testID: 'pin-menu-liquid-glass-card', ...rest }, children),
    AnimatedBouncyGlassCard: RnView,
  };
});
jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: async () => 'unified-menu-test-instance',
}));
jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeHandler = () => {
    const chain: Record<string, any> = {};
    for (const m of [
      'enabled',
      'activeOffsetX',
      'failOffsetY',
      'activateAfterLongPress',
      'minDistance',
      'maxDistance',
      'onBegin',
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
    Gesture: {
      Pan: makeHandler,
      Tap: makeHandler,
      Race: (..._items: any[]) => makeHandler(),
    },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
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

let mockSession: any = { user_id: 'u-unified', server_base_url: 'https://x/', access_token: 'tok' };
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));

let mockServerPins = {
  conversation_ids: ['c1', 'c2'],
  collapsed_ids: [] as string[],
  seq: 1,
  initialized: true,
};
const mockPinOps: any[] = [];

jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 20,
  fetchConversationIndex: async () => [],
  fetchConversationsByIds: async (_s: unknown, ids: string[]) =>
    ids.map((id) => ({
      id,
      title: `Title ${id}`,
      updated_at: '2026-12-04T10:00:00Z',
      flowtask_project_id: id === 'c1' ? 'proj-1' : null,
      flowtask_folder_id: null,
    })),
  listConversations: async (_s: unknown, opts?: { flowtaskProjectId?: string }) => {
    const all = [
      {
        id: 'c1',
        title: 'Title c1',
        updated_at: '2026-12-04T10:00:00Z',
        flowtask_project_id: 'proj-1',
        flowtask_folder_id: null,
      },
      {
        id: 'c2',
        title: 'Title c2',
        updated_at: '2026-12-04T09:00:00Z',
        flowtask_project_id: null,
        flowtask_folder_id: null,
      },
      {
        id: 'c3',
        title: 'Title c3',
        updated_at: '2026-12-04T08:00:00Z',
        flowtask_project_id: 'proj-2',
        flowtask_folder_id: null,
      },
    ];
    const filtered = opts?.flowtaskProjectId
      ? all.filter((c) => c.flowtask_project_id === opts.flowtaskProjectId)
      : all;
    return { conversations: filtered, hasMore: false, total: filtered.length };
  },
  conversationPins: async (_s: unknown, ops?: any[]) => {
    if (ops) {
      mockPinOps.push(ops);
      const { projectPinState } = require('../src/utils/conversationPins');
      const next = projectPinState(mockServerPins, ops);
      mockServerPins = {
        ...mockServerPins,
        seq: mockServerPins.seq + 1,
        conversation_ids: next.conversation_ids,
        collapsed_ids: next.collapsed_ids,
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
  mockPinOps.length = 0;
  mockServerPins = {
    conversation_ids: ['c1', 'c2'],
    collapsed_ids: [],
    seq: 1,
    initialized: true,
  };
  await AsyncStorage.clear();
  (Clipboard.setString as jest.Mock).mockClear();
});

/* ---------------- 1. Swipe actions & Pin collapse semantics ---------------- */

test('Pinned swipe has 折叠 (neutral) + 取消 Pin (strong); Normal swipe has Pin + 归档 (unavailable)', () => {
  const onCollapse = jest.fn();
  const onUnpin = jest.fn();
  const pinnedActions = buildPinnedSwipeActions({ onCollapse, onUnpin });
  expect(pinnedActions.map((a) => ({ id: a.id, label: a.label, tone: a.tone }))).toEqual([
    { id: 'collapse', label: '折叠', tone: 'neutral' },
    { id: 'unpin', label: '取消 Pin', tone: 'strong' },
  ]);

  const onPin = jest.fn();
  const onArchiveUnavailable = jest.fn();
  const normalUnpinned = buildNormalSwipeActions({
    pinState: 'unpinned',
    onPin,
    onUnpin,
    onArchiveUnavailable,
  });
  expect(
    normalUnpinned.map((a) => ({
      id: a.id,
      label: a.label,
      tone: a.tone,
      unavailable: Boolean(a.unavailable),
    })),
  ).toEqual([
    { id: 'pin', label: 'Pin', tone: 'neutral', unavailable: false },
    { id: 'archive', label: '归档', tone: 'neutral', unavailable: true },
  ]);

  // Collapsed pin in normal list still shows 'Pin' (tapping restores it from collapsed back into Pin section)
  const normalCollapsed = buildNormalSwipeActions({
    pinState: 'collapsed',
    onPin,
    onUnpin,
    onArchiveUnavailable,
  });
  expect(normalCollapsed[0].id).toBe('pin');
  expect(normalCollapsed[0].label).toBe('Pin');

  // Visible pin in normal list allows unpinning
  const normalVisiblePinned = buildNormalSwipeActions({
    pinState: 'pinned',
    onPin,
    onUnpin,
    onArchiveUnavailable,
  });
  expect(normalVisiblePinned[0].id).toBe('unpin');
  expect(normalVisiblePinned[0].label).toBe('取消 Pin');
  expect(normalVisiblePinned[1].unavailable).toBe(true);
});

test('collapsePinnedConversation hides from pinnedConversations while keeping item in convList, and pinConversation expands it back', async () => {
  let pinsApi!: ReturnType<typeof usePinnedConversations>;
  let convs!: ReturnType<typeof useConversations>;
  let actionsApi!: ReturnType<typeof useConversationActions>;
  let proj1Convs!: ReturnType<typeof useProjectConversations>;
  let proj2Convs!: ReturnType<typeof useProjectConversations>;

  function Probe() {
    pinsApi = usePinnedConversations();
    convs = useConversations();
    actionsApi = useConversationActions();
    proj1Convs = useProjectConversations('proj-1');
    proj2Convs = useProjectConversations('proj-2');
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

  expect(pinsApi.pinnedConversations.map((c) => c.id)).toEqual(['c1', 'c2']);
  expect(convs.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  expect(getConversationPinState('c1', pinsApi.pinIds, pinsApi.collapsedPinIds)).toBe('pinned');

  // Collapse c1 -> hidden from Pin section, still present in normal convList and pinIds
  await act(async () => {
    pinsApi.collapsePinnedConversation('c1');
    await flushMicrotasks();
  });
  expect(mockPinOps[mockPinOps.length - 1]).toEqual([
    { op: 'set_collapsed', id: 'c1', collapsed: true },
  ]);
  expect(pinsApi.pinnedConversations.map((c) => c.id)).toEqual(['c2']);
  expect(convs.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
  expect(getConversationPinState('c1', pinsApi.pinIds, pinsApi.collapsedPinIds)).toBe('collapsed');

  // Re-pin collapsed c1 -> sends set_collapsed: false and restores to original Pin slot
  await act(async () => {
    pinsApi.pinConversation('c1');
    await flushMicrotasks();
  });
  expect(mockPinOps[mockPinOps.length - 1]).toEqual([
    { op: 'set_collapsed', id: 'c1', collapsed: false },
  ]);
  expect(pinsApi.pinnedConversations.map((c) => c.id)).toEqual(['c1', 'c2']);

  // Optimistic title & placement updates propagate to convList, pinRows, and projectConvs
  await act(async () => {
    actionsApi.updateConversationTitleOptimistic('c1', '新标题 c1');
    actionsApi.updateConversationPlacementOptimistic('c1', 'proj-2', null);
  });
  expect(convs.find((c) => c.id === 'c1')?.title).toBe('新标题 c1');
  expect(convs.find((c) => c.id === 'c1')?.flowtask_project_id).toBe('proj-2');
  expect(pinsApi.pinnedConversations.find((c) => c.id === 'c1')?.title).toBe('新标题 c1');
  expect(proj1Convs.map((c) => c.id)).toEqual([]);
  expect(proj2Convs.map((c) => c.id)).toEqual(['c1', 'c3']);

  await act(async () => {
    tree.unmount();
  });
});

/* ---------------- 2. Project status resolver never fakes 未分配项目 ---------------- */

test('resolveConversationProjectStatus strictly distinguishes unassigned vs loading vs error vs unknown vs assigned', () => {
  const projects = [{ id: 'p1', name: '核心项目' }];

  // Missing placement metadata (e.g. search row / placeholder) -> loading or error, NEVER 未分配项目
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: false,
      metaLoading: true,
      projectId: undefined,
      projects,
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: null,
    }),
  ).toEqual({ kind: 'loading', label: '加载中…' });

  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: false,
      metaLoading: false,
      metaError: 'network down',
      projectId: undefined,
      projects,
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: null,
    }),
  ).toEqual({ kind: 'error', label: '加载失败', errorMessage: 'network down' });

  // Explicitly null projectId with valid metadata -> 未分配项目
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: true,
      projectId: null,
      projects,
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: null,
    }),
  ).toEqual({ kind: 'unassigned', label: '未分配项目' });

  // Matched project -> assigned name
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: true,
      projectId: 'p1',
      projects,
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: null,
    }),
  ).toEqual({ kind: 'assigned', projectId: 'p1', label: '核心项目' });

  // Non-null projectId while projects still loading -> 加载中… (never 未分配项目)
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: true,
      projectId: 'p2',
      projects: [],
      isLoadingProjects: true,
      projectsEverLoaded: false,
      projectsError: null,
    }),
  ).toEqual({ kind: 'loading', label: '加载中…' });

  // Non-null projectId when projects failed to load -> 加载失败 (never 未分配项目)
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: true,
      projectId: 'p2',
      projects: [],
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: '503 unavailable',
    }),
  ).toEqual({ kind: 'error', label: '加载失败', errorMessage: '503 unavailable' });

  // Non-null projectId absent from loaded project list (deleted/archived/foreign) -> 未知项目 (never 未分配项目)
  expect(
    resolveConversationProjectStatus({
      hasPlacementMeta: true,
      projectId: 'orphan-p9',
      projects,
      isLoadingProjects: false,
      projectsEverLoaded: true,
      projectsError: null,
    }),
  ).toEqual({ kind: 'unknown', projectId: 'orphan-p9', label: '未知项目' });

  expect(buildConversationReferenceUrl('conv/123')).toBe(
    'https://flops.xenotech.studio/c/conv%2F123',
  );
});

/* ---------------- 3. Unified Glass & Fallback Menu + Project Submenu + Normal Row ---------------- */

test('NormalConversationMenuRow opens unified Liquid Glass menu with project submenu, icons, archive blocker notice, and Android back handling', async () => {
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  const setPlatform = (os: 'ios' | 'android', version: string | number) => {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
    Object.defineProperty(Platform, 'Version', { value: version, configurable: true });
  };

  let backHandlerFn: (() => boolean) | null = null;
  const backSpy = jest
    .spyOn(BackHandler, 'addEventListener')
    .mockImplementation((_ev: any, cb: () => boolean) => {
      backHandlerFn = cb;
      return {
        remove: () => {
          backHandlerFn = null;
        },
      } as any;
    });
  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation(function (this: any, ...args: unknown[]) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.includes('row-')) {
        cb(0, 220, 390, 62);
      } else {
        cb(0, 0, 390, 844);
      }
    });

  const onRename = jest.fn();
  const onSelectProject = jest.fn();
  const onCopyRef = jest.fn();
  const onShowInfo = jest.fn();
  const onPin = jest.fn();
  const onUnpin = jest.fn();
  const onArchive = jest.fn();
  const onDelete = jest.fn();
  const onMenuItemOpen = jest.fn();
  let ctrl!: PinnedConversationsController;
  let setPreference!: ReturnType<typeof useAppTheme>['setPreference'];

  function CaptureThemePreference() {
    setPreference = useAppTheme().setPreference;
    return null;
  }

  const normalItem: PinnedConversationItemData = {
    id: 'n1',
    title: '普通对话 A',
    timeLabel: '今天 10:00',
    source: 'normal',
    pinState: 'unpinned',
    onPress: jest.fn(),
    onPin,
    onUnpin,
    onRename,
    onCopyRef,
    onShowInfo,
    onArchive,
    archiveUnavailable: true,
    onRequestDelete: onDelete,
    projectStatus: { kind: 'assigned', projectId: 'p1', label: 'FlowSeries' },
    projectSubmenu: {
      projects: [
        { id: 'p1', name: 'FlowSeries' },
        { id: 'p2', name: 'FlopsMobile' },
      ],
      currentProjectId: 'p1',
      hasPlacementMeta: true,
      isLoading: false,
      error: null,
      onSelectProject,
    },
    actions: buildNormalSwipeActions({
      pinState: 'unpinned',
      onPin,
      onUnpin,
      onArchiveUnavailable: onArchive,
    }),
  };

  function Harness() {
    const swipe = useConversationSwipeController();
    ctrl = usePinnedConversationsController({
      sessionKey: 'u-unified',
      onReorder: jest.fn(),
      onMenuItemOpen,
      swipeController: swipe,
    });
    return (
      <ThemeProvider>
        <CaptureThemePreference />
        <ConversationSwipeProvider controller={swipe}>
          <PinnedConversationsSection items={[]} controller={ctrl} swipeController={swipe} />
          <NormalConversationMenuRow
            rowId="conv:n1"
            testID="conv-row-n1"
            item={normalItem}
            controller={ctrl}
            swipeController={swipe}
          />
          <PinnedConversationMenuHost controller={ctrl} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  let tree!: ReactTestRenderer.ReactTestRenderer;
  try {
    setPlatform('ios', '26.0');
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    // Trigger long-press on normal row
    const rowPressable = tree.root.find(
      (n) => typeof n.props.onLongPress === 'function' && Array.isArray(n.props.accessibilityActions),
    );
    await act(async () => {
      rowPressable.props.onLongPress();
    });

    expect(onMenuItemOpen).toHaveBeenCalledWith('n1');
    expect(ctrl.activeMenu?.source).toBe('normal');

    // Both themes request the same native material without a glass tint.
    const { BouncyGlassCard: MockedGlass } = require('../src/components/BouncyGlassCard');
    const glassNodes = tree.root.findAllByType(MockedGlass);
    expect(glassNodes).toHaveLength(1);
    expect(glassNodes[0].props.cornerRadius).toBe(28);
    expect(glassNodes[0].props.glassStyle).toBe('regular');
    expect(glassNodes[0].props.tintColor).toBeUndefined();
    const menuContentColor = () =>
      StyleSheet.flatten(glassNodes[0].props.children.props.style).backgroundColor;
    const menuBackdropColor = () =>
      StyleSheet.flatten(tree.root.findByProps({ testID: 'pin-context-menu-backdrop' }).props.style)
        .backgroundColor;
    expect(menuContentColor()).toBe('rgba(255,255,255,0.07)');
    expect(menuBackdropColor()).toBe('rgba(0,0,0,0.16)');
    await act(async () => setPreference('dark'));
    expect(tree.root.findByType(MockedGlass)).toBe(glassNodes[0]);
    expect(glassNodes[0].props.glassStyle).toBe('regular');
    expect(menuContentColor()).toBe('rgba(28,28,30,0.09)');
    expect(menuBackdropColor()).toBe('rgba(0,0,0,0.36)');
    await act(async () => setPreference('system'));

    // Icon precedes label text inside each row (aligned with iOS 26 native menu)
    const renameRow = tree.root.findByProps({ testID: 'pin-menu-action-rename' });
    const renameDescendants = renameRow.findAll(() => true);
    const iconIdx = renameDescendants.findIndex(
      (n) => n.props.testID === 'pin-menu-action-rename-icon',
    );
    const labelIdx = renameDescendants.findIndex((n) => n.props.children === '重命名');
    expect(iconIdx).toBeGreaterThan(-1);
    expect(labelIdx).toBeGreaterThan(iconIdx);

    // Every unified menu item renders with its semantic icon
    const iconOf = (tid: string) =>
      tree.root.findByProps({ testID: `${tid}-icon` }).findByType('Ionicons' as any).props.name;
    expect(iconOf('pin-menu-action-rename')).toBe('pencil-outline');
    expect(iconOf('pin-menu-action-move-project')).toBe('folder-outline');
    expect(iconOf('pin-menu-action-copy-ref')).toBe('link-outline');
    expect(iconOf('pin-menu-action-info')).toBe('information-circle-outline');
    expect(iconOf('pin-menu-action-pin')).toBe('pin');
    expect(iconOf('pin-menu-action-archive')).toBe('archive-outline');
    expect(iconOf('pin-menu-action-delete')).toBe('trash-outline');

    // Move to project shows gray subtitle + right chevron
    expect(
      tree.root.findByProps({ testID: 'pin-menu-action-move-project-subtitle' }).props.children,
    ).toBe('FlowSeries');
    expect(
      tree.root.findByProps({ testID: 'pin-menu-action-move-project-chevron' }),
    ).toBeTruthy();

    // Archive honestly displays '暂不可用' subtitle
    expect(
      tree.root.findByProps({ testID: 'pin-menu-action-archive-subtitle' }).props.children,
    ).toBe('暂不可用');

    // Tap '移动到项目' opens in-place project submenu inside the same Glass card
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-move-project' }).props.onPress();
    });
    expect(tree.root.findByProps({ testID: 'pin-menu-project-submenu' })).toBeTruthy();
    expect(tree.root.findByType(MockedGlass)).toBe(glassNodes[0]);
    expect(tree.root.findByProps({ testID: 'pin-menu-project-option-p1-check' })).toBeTruthy();
    expect(tree.root.findAllByProps({ testID: 'pin-menu-project-option-unassigned-check' })).toHaveLength(0);

    // Back press from submenu returns to main menu (does not close menu yet)
    expect(backHandlerFn).not.toBeNull();
    await act(async () => {
      backHandlerFn?.();
    });
    expect(ctrl.activeMenu).not.toBeNull();
    expect(tree.root.findAllByProps({ testID: 'pin-menu-project-submenu' })).toHaveLength(0);
    expect(tree.root.findByType(MockedGlass)).toBe(glassNodes[0]);

    // Reopening at the same anchor starts a fresh main menu.
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-move-project' }).props.onPress();
    });
    const previousMenu = ctrl.activeMenu!;
    await act(async () => {
      ctrl.dismissMenu();
      ctrl.openMenu({ ...previousMenu });
    });
    expect(tree.root.findAllByProps({ testID: 'pin-menu-project-submenu' })).toHaveLength(0);
    expect(tree.root.findByType(MockedGlass)).toBe(glassNodes[0]);

    // Open submenu again and pick 'p2' -> calls onSelectProject('p2') and closes menu
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-move-project' }).props.onPress();
    });
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-project-option-p2' }).props.onPress();
    });
    expect(onSelectProject).toHaveBeenCalledWith('p2');
    expect(ctrl.activeMenu).toBeNull();

    // Verify archive tap calls honest handler (never fakes hiding) after tap-suppress guard window expires
    const origNow = Date.now;
    const baseNow = origNow();
    Date.now = () => baseNow + 400;
    try {
      await act(async () => {
        rowPressable.props.onLongPress();
      });
      await act(async () => {
        tree.root.findByProps({ testID: 'pin-menu-action-archive' }).props.onPress();
      });
      expect(onArchive).toHaveBeenCalledTimes(1);

      // Verify iOS < 26 fallback omits BouncyGlassCard
      Date.now = () => baseNow + 900;
      setPlatform('ios', '18.0');
      await act(async () => {
        tree.update(<Harness />);
      });
      await act(async () => {
        rowPressable.props.onLongPress();
      });
      expect(tree.root.findAllByType(MockedGlass)).toHaveLength(0);
      expect(tree.root.findByProps({ testID: 'pin-menu-action-rename' })).toBeTruthy();
    } finally {
      Date.now = origNow;
    }
  } finally {
    setPlatform(originalOS as 'ios' | 'android', originalVersion);
    backSpy.mockRestore();
    measureSpy.mockRestore();
    await act(async () => {
      tree?.unmount();
    });
  }
});

/* ---------------- 3b. Submenu placement lock & safe-area clamping ---------------- */

test('computeLockedSubmenuGeometry locks placement (never flips above<->below) and clamps long submenus inside safe area', () => {
  const winHeight = 844;
  const insetTop = 47;
  const insetBottom = 34;
  const anchorHeight = 62;
  const safeTop = insetTop + PIN_SCREEN_SAFE_MARGIN;
  const safeBottom = winHeight - insetBottom - PIN_SCREEN_SAFE_MARGIN;

  // Lower-half row: main menu (360pt) opens ABOVE preview card
  const aboveLayout = computePinMenuLayout(620, anchorHeight, 360, winHeight, insetTop, insetBottom);
  expect(aboveLayout.placement).toBe('above');

  // Short submenu (160pt) MUST remain ABOVE anchored to previewTop - gap (NOT flip below!)
  const shortSubAbove = computeLockedSubmenuGeometry(
    aboveLayout,
    anchorHeight,
    160,
    winHeight,
    insetTop,
    insetBottom,
  );
  expect(shortSubAbove.height).toBe(160);
  expect(shortSubAbove.needsScroll).toBe(false);
  expect(shortSubAbove.menuTop + shortSubAbove.height).toBe(aboveLayout.previewTop - PIN_MENU_GAP);
  expect(shortSubAbove.menuBottomInset).toBe(winHeight - (aboveLayout.previewTop - PIN_MENU_GAP));

  // Long submenu (900pt) on locked ABOVE side clamps inside safeTop and enables scroll
  const longSubAbove = computeLockedSubmenuGeometry(
    aboveLayout,
    anchorHeight,
    900,
    winHeight,
    insetTop,
    insetBottom,
  );
  expect(longSubAbove.needsScroll).toBe(true);
  expect(longSubAbove.menuTop).toBeGreaterThanOrEqual(safeTop);
  expect(longSubAbove.menuTop + longSubAbove.height).toBe(aboveLayout.previewTop - PIN_MENU_GAP);

  // Upper-half row: main menu (360pt) opens BELOW preview card
  const belowLayout = computePinMenuLayout(180, anchorHeight, 360, winHeight, insetTop, insetBottom);
  expect(belowLayout.placement).toBe('below');

  // Long submenu (900pt) on locked BELOW side stays BELOW, clamps inside safeBottom, enables scroll
  const longSubBelow = computeLockedSubmenuGeometry(
    belowLayout,
    anchorHeight,
    900,
    winHeight,
    insetTop,
    insetBottom,
  );
  expect(longSubBelow.needsScroll).toBe(true);
  expect(longSubBelow.menuTop).toBe(belowLayout.previewTop + anchorHeight + PIN_MENU_GAP);
  expect(longSubBelow.menuTop + longSubBelow.height).toBeLessThanOrEqual(safeBottom);
});

test('PinnedConversationMenuHost keeps menu anchored above preview card when entering and returning from project submenu', async () => {
  const originalOS = Platform.OS;
  const originalVersion = Platform.Version;
  Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
  Object.defineProperty(Platform, 'Version', { value: '26.2', configurable: true });

  let measureCall = 0;
  const measureSpy = jest
    .spyOn(View.prototype as any, 'measureInWindow')
    .mockImplementation((cb: any) => {
      const idx = measureCall++;
      if (idx % 2 === 0) {
        // 1st measureInWindow: NormalConversationMenuRow rowRef (lower-half row -> opens ABOVE)
        cb(0, 620, 390, 62);
      } else {
        // 2nd measureInWindow: PinnedConversationMenuHost hostRef
        cb(0, 0, 390, 844);
      }
    });

  let tree!: ReactTestRenderer.ReactTestRenderer;
  const item: PinnedConversationItemData = {
    id: 'n-bottom',
    title: '底部普通对话',
    timeLabel: '刚刚',
    source: 'normal',
    pinState: 'unpinned',
    actions: [{ id: 'pin', label: 'Pin', icon: 'pin', tone: 'neutral', onPress: jest.fn() }],
    onPress: jest.fn(),
    onPin: jest.fn(),
    onUnpin: jest.fn(),
    onRename: jest.fn(),
    onCopyRef: jest.fn(),
    onShowInfo: jest.fn(),
    onArchive: jest.fn(),
    onRequestDelete: jest.fn(),
    projectStatus: { kind: 'unassigned', label: '未分配项目' },
    projectSubmenu: {
      projects: [{ id: 'p1', name: 'FlowSeries' }],
      currentProjectId: null,
      hasPlacementMeta: true,
      isLoading: false,
      error: null,
      onSelectProject: jest.fn(),
    },
  };

  function Harness() {
    const swipeController = useConversationSwipeController();
    const menuController = usePinnedConversationsController({
      sessionKey: 'u-unified',
      onReorder: jest.fn(),
      swipeController,
    });
    return (
      <ThemeProvider>
        <ConversationSwipeProvider controller={swipeController}>
          <NormalConversationMenuRow
            rowId="n-bottom"
            testID="normal-bottom-menu-row"
            controller={menuController}
            swipeController={swipeController}
            item={item}
          />
          <PinnedConversationMenuHost controller={menuController} />
        </ConversationSwipeProvider>
      </ThemeProvider>
    );
  }

  try {
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    const rowPressable = tree.root.find(
      (n) => typeof n.props.onLongPress === 'function' && Array.isArray(n.props.accessibilityActions),
    );
    await act(async () => {
      rowPressable.props.onLongPress();
    });

    const getSheetAnchor = () => {
      const sheet = tree.root.findByProps({ testID: 'pin-context-menu-sheet' });
      const styles = Array.isArray(sheet.props.style) ? sheet.props.style : [sheet.props.style];
      const merged = Object.assign({}, ...styles.filter(Boolean));
      return { top: merged.top, bottom: merged.bottom };
    };

    const mainAnchor = getSheetAnchor();
    expect(mainAnchor.top).toBeUndefined();
    expect(typeof mainAnchor.bottom).toBe('number');

    // Enter project submenu -> bottom anchor MUST stay identical (no flip to below!)
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-action-move-project' }).props.onPress();
    });
    expect(tree.root.findByProps({ testID: 'pin-menu-project-submenu' })).toBeTruthy();
    const submenuAnchor = getSheetAnchor();
    expect(submenuAnchor.top).toBeUndefined();
    expect(submenuAnchor.bottom).toBe(mainAnchor.bottom);

    // Return to main menu -> bottom anchor MUST remain identical
    await act(async () => {
      tree.root.findByProps({ testID: 'pin-menu-project-back' }).props.onPress();
    });
    const backAnchor = getSheetAnchor();
    expect(backAnchor.top).toBeUndefined();
    expect(backAnchor.bottom).toBe(mainAnchor.bottom);
  } finally {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    Object.defineProperty(Platform, 'Version', { value: originalVersion, configurable: true });
    measureSpy.mockRestore();
    await act(async () => {
      tree?.unmount();
    });
  }
});

/* ---------------- 4. ConversationRenameModal validation & error surfacing ---------------- */

test('ConversationRenameModal trims input, disables empty/unchanged submit, and surfaces errors', async () => {
  const onCancel = jest.fn();
  const onConfirm = jest.fn();
  let tree!: ReactTestRenderer.ReactTestRenderer;

  await act(async () => {
    tree = ReactTestRenderer.create(
      <ThemeProvider>
        <ConversationRenameModal
          visible
          initialTitle="原标题"
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </ThemeProvider>,
    );
  });

  const confirmBtn = () => tree.root.findByProps({ testID: 'conversation-rename-confirm' });
  const input = () => tree.root.findByProps({ testID: 'conversation-rename-input' });

  // Unchanged initial title -> disabled
  expect(confirmBtn().props.disabled).toBe(true);

  // Whitespace only -> disabled
  await act(async () => {
    input().props.onChangeText('   ');
  });
  expect(confirmBtn().props.disabled).toBe(true);

  // Valid new title -> enabled & trims on confirm
  await act(async () => {
    input().props.onChangeText('  新对话标题  ');
  });
  expect(confirmBtn().props.disabled).toBe(false);
  await act(async () => {
    confirmBtn().props.onPress();
  });
  expect(onConfirm).toHaveBeenCalledWith('新对话标题');

  // Surfaces error message cleanly
  await act(async () => {
    tree.update(
      <ThemeProvider>
        <ConversationRenameModal
          visible
          initialTitle="原标题"
          errorMessage="加密对话尚未解锁"
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </ThemeProvider>,
    );
  });
  expect(tree.root.findByProps({ testID: 'conversation-rename-error' }).props.children).toBe(
    '加密对话尚未解锁',
  );
  expect(ARCHIVE_UNAVAILABLE_TITLE).toBe('归档暂不可用');
  expect(ARCHIVE_UNAVAILABLE_MESSAGE).toContain('跨端对话归档接口');

  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  alertSpy.mockRestore();

  await act(async () => {
    tree.unmount();
  });
});

/* ---------------- 5. Real setConversationTitle & deleteConversation API contract ---------------- */

test('setConversationTitle sends k_conv_wire for encrypted conversations, refuses unlocked-missing key, and deleteConversation surfaces 409 detail.message', async () => {
  jest.resetModules();
  const mockFetch = jest.fn();
  const mockGetCachedKConv = jest.fn();
  const mockWrapKConvForWire = jest.fn(() => 'wrapped-wire-b64');

  jest.isolateModules(() => {
    jest.doMock('../src/utils/httpDebugLog', () => ({
      fetchWithDebugLog: mockFetch,
    }));
    jest.doMock('../src/utils/composerDraft', () => ({
      clearComposerDraft: jest.fn(async () => {}),
    }));
    jest.doMock('../src/lib/kUserStorage', () => ({
      getStoredKUser: jest.fn(async () => null),
      setStoredKUser: jest.fn(),
      clearStoredKUser: jest.fn(),
    }));
    jest.doMock('../src/lib/srp', () => ({
      getCachedKConv: mockGetCachedKConv,
      setCachedKConv: jest.fn(),
      wrapKConvForWire: mockWrapKConvForWire,
      base64ToBytes: jest.fn(),
      bytesToBase64: jest.fn(),
      deriveKConvFromBlob: jest.fn(),
      decryptSubagentChildrenIntoCache: jest.fn(),
    }));
  });

  let apiMod: typeof import('../src/api');
  jest.isolateModules(() => {
    jest.doMock('../src/utils/httpDebugLog', () => ({ fetchWithDebugLog: mockFetch }));
    jest.doMock('../src/utils/composerDraft', () => ({ clearComposerDraft: jest.fn(async () => {}) }));
    jest.doMock('../src/lib/kUserStorage', () => ({
      getStoredKUser: jest.fn(async () => null),
      setStoredKUser: jest.fn(),
      clearStoredKUser: jest.fn(),
    }));
    jest.doMock('../src/lib/srp', () => ({
      getCachedKConv: mockGetCachedKConv,
      setCachedKConv: jest.fn(),
      wrapKConvForWire: mockWrapKConvForWire,
      base64ToBytes: jest.fn(),
      bytesToBase64: jest.fn(),
      deriveKConvFromBlob: jest.fn(),
      decryptSubagentChildrenIntoCache: jest.fn(),
    }));
    apiMod = jest.requireActual('../src/api');
  });

  const sess = { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok' };

  // 1) Plaintext rename sends title without k_conv_wire
  mockGetCachedKConv.mockReturnValue(null);
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ ok: true, title: '改名后', title_user_set: true }),
  });
  const plainRes = await apiMod!.setConversationTitle(sess, 'c-plain', ' 改名后 ', { encrypted: false });
  expect(plainRes).toEqual({ ok: true, title: '改名后', title_user_set: true });
  expect(mockFetch).toHaveBeenCalledWith(
    'https://flops.test/api/conversations/c-plain/title',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ title: '改名后' }),
    }),
  );

  // 2) Encrypted rename with missing K_conv fails closed before hitting /title
  mockFetch.mockClear();
  mockGetCachedKConv.mockReturnValue(null);
  await expect(
    apiMod!.setConversationTitle(sess, 'c-enc-locked', '新名', { encrypted: true }),
  ).rejects.toThrow('加密对话尚未解锁');
  expect(mockFetch).not.toHaveBeenCalled();

  // 3) Encrypted rename with cached K_conv fetches transport pubkey & sends k_conv_wire
  mockGetCachedKConv.mockReturnValue(new Uint8Array(32).fill(7));
  mockFetch
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ pubkey_pem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----' }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, title: '加密新名', title_user_set: true }),
    });
  const encRes = await apiMod!.setConversationTitle(sess, 'c-enc', '加密新名', { encrypted: true });
  expect(encRes.title).toBe('加密新名');
  expect(mockWrapKConvForWire).toHaveBeenCalledTimes(1);
  expect(mockFetch).toHaveBeenLastCalledWith(
    'https://flops.test/api/conversations/c-enc/title',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ title: '加密新名', k_conv_wire: 'wrapped-wire-b64' }),
    }),
  );

  // 4) DELETE 409 encrypted_children_depend_on_this surfaces detail.message instead of [object Object]
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status: 409,
    json: async () => ({
      detail: {
        error: 'encrypted_children_depend_on_this',
        message: '此对话托管着 2 个加密子对话的密钥；直接删除会让它们永久无法解密。',
      },
    }),
  });
  await expect(apiMod!.deleteConversation(sess, 'c-parent')).rejects.toThrow(
    '此对话托管着 2 个加密子对话的密钥',
  );
});
