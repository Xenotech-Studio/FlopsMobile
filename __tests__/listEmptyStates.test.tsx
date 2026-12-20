import React from 'react';
import { Platform, StyleSheet, Text, TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { ListEmptyState } from '../src/components/ListEmptyState';
import { TodayScreen } from '../src/screens/TodayScreen';
import { AllConversationsScreen } from '../src/screens/AllConversationsScreen';
import { ArchivedConversationsModal } from '../src/components/ArchivedConversationsModal';
import { darkColors, lightColors } from '../src/theme/appColors';
import { HEADER_CIRCLE_BTN_SIZE } from '../src/theme/layout';

let mockIsDark = false;
let mockConvList: any[] = [];
let mockConvPending = false;
let mockConvError: string | null = null;
let mockPinIds: string[] = [];
let mockAllPinned: any[] = [];
let mockCollapsedPinIds: string[] = [];
let mockUnreadMap: Record<string, boolean> = {};
let mockSearchIndexError: string | null = null;
let mockSearchIndexProgress: { phase: 'preparing' } | null = null;
let mockTodayTasks: any[] = [];
let mockTasksLoading = false;
let mockTasksEverLoaded = true;
let mockTasksError: string | null = null;
let mockArchiveIds: string[] = [];
let mockFetchArchivedError: Error | null = null;

const mockSession = { user_id: 'u1', server_base_url: 'https://example.test/', access_token: 'tok' };
const mockTodayDate = new Date(2026, 11, 6);
const mockProjects = [{ id: 'p1', name: '项目A' }];
const mockLoadProjects = jest.fn(() => Promise.resolve());
const mockToggleTaskCompletion = jest.fn();
const mockEndToday = jest.fn();
const mockCancelAheadOfToday = jest.fn();
const mockSetArchived = jest.fn(() => Promise.resolve());
const mockLoadMore = jest.fn();
const mockSetMenuOpen = jest.fn();
const mockNav = { navigate: jest.fn() };
const mockRefreshConversations = jest.fn(() => Promise.resolve());
const mockEnsureFresh = jest.fn(() => Promise.resolve());
const mockLoadTasks = jest.fn(() => Promise.resolve());
const mockClearError = jest.fn();
const mockRefreshArchives = jest.fn(() => Promise.resolve());
const mockFetchByIds = jest.fn(async (..._args: any[]) => {
  if (mockFetchArchivedError) throw mockFetchArchivedError;
  return [];
});

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNav,
  useFocusEffect: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: (props: Record<string, unknown>) =>
    require('react').createElement(require('react-native').View, props),
  useKeyboardHandler: jest.fn(),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
}));
let mockCapturedDraggableProps: Record<string, any> | null = null;
let mockCapturedPinnedHeaderStyle: any = null;
let mockCapturedSearchFlatListProps: Record<string, any> | null = null;

jest.mock('react-native-reanimated', () => {
  const animation = { duration: () => animation, reduceMotion: () => animation };
  const RNFlatList = require('react-native').FlatList;
  return {
    __esModule: true,
    default: {
      View: require('react-native').View,
      FlatList: (props: any) => {
        mockCapturedSearchFlatListProps = props;
        return require('react').createElement(RNFlatList, props);
      },
    },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: { System: 'system' },
    interpolate: (_v: number, _i: number[], o: number[]) => o[0],
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedScrollHandler: (h: unknown) => h,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    useReducedMotion: () => false,
    cancelAnimation: jest.fn(),
    withSpring: (v: unknown) => v,
    withTiming: (v: unknown) => v,
    withDelay: (_d: number, v: unknown) => v,
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: unknown) => fn,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => (props: any) =>
  require('react').createElement(require('react-native').View, { testID: `icon:${props.name}`, color: props.color }),
);
jest.mock('@react-native-menu/menu', () => ({ MenuView: require('react-native').View }));
jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  return ReactLib.forwardRef(function MockDraggableList(
    props: any,
    _ref: unknown,
  ) {
    mockCapturedDraggableProps = props;
    const {
      data,
      ListHeaderComponent,
      ListEmptyComponent,
      ListFooterComponent,
      contentContainerStyle,
    } = props;
    return ReactLib.createElement(
      require('react-native').View,
      { testID: 'mock-draggable-list', style: contentContainerStyle },
      ListHeaderComponent,
      Array.isArray(data) && data.length === 0 ? ListEmptyComponent : null,
      ListFooterComponent,
    );
  });
});

jest.mock('../src/api', () => ({
  fetchConversationsByIds: (...args: any[]) => mockFetchByIds(...args),
  createConversation: jest.fn(),
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const { darkColors: dark, lightColors: light } = require('../src/theme/appColors');
    return { colors: mockIsDark ? dark : light, isDark: mockIsDark };
  },
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }),
}));
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({
    session: mockSession,
  }),
}));
jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({
    todayDate: mockTodayDate,
    todayTasks: mockTodayTasks,
    tasks: mockTodayTasks,
    projects: mockProjects,
    isLoadingTasks: mockTasksLoading,
    tasksEverLoaded: mockTasksEverLoaded,
    errorMessage: mockTasksError,
    loadTasks: mockLoadTasks,
    loadProjects: mockLoadProjects,
    toggleTaskCompletion: mockToggleTaskCompletion,
    shouldShowEndTodayButton: () => false,
    endToday: mockEndToday,
    clearError: mockClearError,
    isAheadOfToday: false,
    cancelAheadOfToday: mockCancelAheadOfToday,
  }),
}));
jest.mock('../src/context/ConversationContext', () => {
  const archivedIds = new Set<string>();
  return {
    useConversations: () => mockConvList,
    useSearchIndex: () => ({
      rows: mockConvList,
      ensureFresh: mockEnsureFresh,
      progress: mockSearchIndexProgress,
      dirty: false,
      error: mockSearchIndexError,
    }),
    useConversationArchiveState: () => ({
      archiveIds: mockArchiveIds,
      archivedIds,
      archiveSupported: true,
      refreshArchives: mockRefreshArchives,
      setArchived: mockSetArchived,
    }),
    useConversationPaging: () => ({ hasMore: false, loadMore: mockLoadMore }),
    useUnreadConvMap: () => mockUnreadMap,
    useConversationsStatus: () => ({ pending: mockConvPending, loading: mockConvPending, error: mockConvError }),
    useConversationActions: () => ({ refreshConversations: mockRefreshConversations }),
    useRowTapGuard: () => ({ setMenuOpen: mockSetMenuOpen, isRowTapSuppressed: () => false }),
  };
});
jest.mock('../src/hooks/useConversationListMenu', () => ({
  useConversationListMenu: () => ({
    allPinnedConversations: mockAllPinned,
    pinIds: mockPinIds,
    collapsedPinIds: mockCollapsedPinIds,
    reorderPinnedConversation: jest.fn(),
    onMenuItemOpen: jest.fn(),
    buildMenuItemData: (c: any) => ({ id: c.id, title: c.title, raw: c }),
    resolveMenuItem: jest.fn(),
    deleteConvTarget: null,
    closeDeleteConvModal: jest.fn(),
    confirmDeleteConversation: jest.fn(),
    renameTarget: null,
    renameSubmitting: false,
    renameError: null,
    closeRenameConvModal: jest.fn(),
    confirmRenameConversation: jest.fn(),
  }),
}));
jest.mock('../src/components/SwipeableConversationRow', () => {
  const controller = {
    closeOpenRow: jest.fn(),
    handleOutsideTouchStart: jest.fn(),
    isTapSuppressed: () => false,
  };
  return {
    ConversationSwipeProvider: ({ children }: { children: React.ReactNode }) => children,
    useConversationSwipeController: () => controller,
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const { View, Text: RNText } = require('react-native');
  const controller = { dismissMenu: jest.fn(), isTapSuppressed: () => false };
  return {
    PinnedConversationMenuHost: () => null,
    NormalConversationMenuRow: ({ item }: any) => ReactLib.createElement(RNText, null, item.title),
    PinnedConversationsSection: ({ headerRight, headerStyle }: any) => {
      mockCapturedPinnedHeaderStyle = headerStyle;
      return ReactLib.createElement(View, { testID: 'pinned-section-header' }, ReactLib.createElement(RNText, null, 'Pin 的对话'), headerRight);
    },
    usePinnedConversationsController: () => controller,
  };
});
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/Skeleton', () => ({
  ConversationListSkeleton: (props: any) =>
    require('react').createElement(require('react-native').View, { testID: props.testID ?? 'conv-skeleton', accessibilityLabel: 'skeleton:conversation' }),
  TaskListSkeleton: (props: any) =>
    require('react').createElement(require('react-native').View, { testID: props.testID ?? 'task-skeleton', accessibilityLabel: 'skeleton:task' }),
  ArchivedConversationListSkeleton: (props: any) =>
    require('react').createElement(require('react-native').View, { testID: props.testID ?? 'archived-skeleton', accessibilityLabel: 'skeleton:archived' }),
  MiniAppGridSkeleton: (props: any) =>
    require('react').createElement(require('react-native').View, { testID: props.testID ?? 'miniapp-skeleton', accessibilityLabel: 'skeleton:miniapp' }),
  DrawerProjectsSkeleton: (props: any) =>
    require('react').createElement(require('react-native').View, { testID: props.testID ?? 'drawer-projects-skeleton', accessibilityLabel: 'skeleton:drawer-projects' }),
}));
jest.mock('../src/components/BouncyGlassCard', () => ({ BouncyGlassCard: require('react-native').View }));
jest.mock('../src/components/AnimatedCircleButton', () => ({
  AnimatedCircleButton: require('react-native').View,
  IS_IOS_LIQUID_GLASS: false,
}));
jest.mock('../src/components/NativeTabBar', () => ({ NativeTabBar: () => null }));
jest.mock('../src/components/ProjectStyleTabButton', () => ({
  ProjectStyleTabButton: ({ label, onPress }: any) =>
    require('react').createElement(
      require('react-native').TouchableOpacity,
      { testID: `today-tab-${label}`, onPress },
      require('react').createElement(require('react-native').Text, null, label),
    ),
}));
jest.mock('../src/components/Fab', () => ({ Fab: () => null }));
jest.mock('../src/components/TaskRow', () => ({ TaskRow: () => null }));
jest.mock('../src/components/TaskFilterSheet', () => ({ TaskFilterSheet: () => null }));
jest.mock('../src/components/ProjectSelectSheet', () => ({ ProjectSelectSheet: () => null }));
jest.mock('../src/components/CreateTaskRegionSheet', () => ({ CreateTaskRegionSheet: () => null }));
jest.mock('../src/components/ConversationDeleteModal', () => ({ ConversationDeleteModal: () => null }));
jest.mock('../src/components/ConversationRenameModal', () => ({ ConversationRenameModal: () => null }));
jest.mock('../src/components/IOSStyleSwitch', () => ({ IOSStyleSwitch: () => null }));
jest.mock('../src/screens/shell/HamburgerButton', () => ({ HamburgerButton: () => null }));
jest.mock('../src/audio/ttsRealtime', () => ({
  setTtsDeviceEnabled: jest.fn(),
  useTtsDeviceEnabled: () => false,
}));
jest.mock('../src/audio/confirmEnableBroadcastMode', () => ({
  confirmEnableBroadcastMode: jest.fn(),
}));
jest.mock('../src/hooks/useResponsive', () => ({
  useResponsive: () => ({ sidebarShell: false, expanded: false }),
}));

function getAllText(tree: TestRenderer.ReactTestRenderer): string[] {
  return tree.root.findAllByType(Text).map((n) => {
    const c = n.props.children;
    return Array.isArray(c) ? c.join('') : String(c ?? '');
  });
}

beforeEach(() => {
  mockIsDark = false;
  mockConvList = [];
  mockConvPending = false;
  mockConvError = null;
  mockPinIds = [];
  mockAllPinned = [];
  mockCollapsedPinIds = [];
  mockUnreadMap = {};
  mockSearchIndexError = null;
  mockSearchIndexProgress = null;
  mockTodayTasks = [];
  mockTasksLoading = false;
  mockTasksEverLoaded = true;
  mockTasksError = null;
  mockArchiveIds = [];
  mockFetchArchivedError = null;
  mockCapturedDraggableProps = null;
  mockCapturedPinnedHeaderStyle = null;
  mockCapturedSearchFlatListProps = null;
  mockRefreshConversations.mockClear();
  mockEnsureFresh.mockClear();
  mockLoadTasks.mockClear();
  mockClearError.mockClear();
  mockRefreshArchives.mockClear();
  mockFetchByIds.mockClear();
});

test.each([false, true])('ListEmptyState renders neutral, error, and action button cleanly (isDark=%s)', (dark) => {
  mockIsDark = dark;
  const onAction = jest.fn();
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      <>
        <ListEmptyState compact icon="search-outline" title="输入关键词" />
        <ListEmptyState
          testID="empty-card"
          tone="error"
          title="加载失败"
          description="请检查网络"
          action={{ label: '重试', testID: 'retry-btn', onPress: onAction }}
        />
      </>,
    );
  });

  const texts = getAllText(tree);
  expect(texts).toContain('加载失败');
  expect(texts).toContain('请检查网络');
  expect(texts).toContain('重试');
  const colors = dark ? darkColors : lightColors;
  for (const [name, color, size] of [
    ['alert-circle-outline', colors.danger, 52],
    ['search-outline', colors.textMuted, 44],
  ] as const) {
    const icon = tree.root.findByProps({ testID: `icon:${name}` });
    expect(icon.props.color).toBe(color);
    const slot = StyleSheet.flatten(icon.parent?.parent?.props.style);
    expect(slot).toMatchObject({ width: size, height: size });
    expect(slot.backgroundColor).toBeUndefined();
  }

  const emptyRootView = tree.root
    .findAllByProps({ testID: 'empty-card' })
    .find((n) => n.props.style != null);
  const rootStyle = StyleSheet.flatten(emptyRootView!.props.style);
  expect(rootStyle.flexGrow).toBe(1);
  expect(rootStyle.alignItems).toBe('center');
  expect(rootStyle.paddingHorizontal).toBe(32);

  const retryBtn = tree.root.findByProps({ testID: 'retry-btn' });
  expect(retryBtn.props.accessibilityRole).toBe('button');
  act(() => retryBtn.props.onPress());
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(StyleSheet.flatten(retryBtn.props.style({ pressed: false })).backgroundColor).toBe(colors.surface);

  act(() => tree.unmount());
});

test('TodayScreen Pin tab distinguishes empty, loading, error, collapsed, and unavailable pins with centered layout', async () => {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<TodayScreen />);
  });

  // 1) Truly empty: centered ListEmptyState in ListEmptyComponent with flexGrow: 1 (not left-edge raw text).
  expect(tree.root.findByProps({ testID: 'today-pin-empty-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('暂无置顶对话');
  const listStyle = StyleSheet.flatten(
    tree.root.findByProps({ testID: 'mock-draggable-list' }).props.style,
  );
  expect(listStyle.flexGrow).toBe(1);

  // 2) Loading renders conversation skeleton (top-aligned, NO spinner/box/loading text, NOT "暂无置顶对话").
  mockConvPending = true;
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  const pinSkeleton = tree.root
    .findAllByProps({ testID: 'today-pin-loading-state' })
    .find((n) => n.props.accessibilityLabel != null);
  expect(pinSkeleton?.props.accessibilityLabel).toBe('skeleton:conversation');
  expect(getAllText(tree)).not.toContain('暂无置顶对话');
  expect(getAllText(tree)).not.toContain('正在加载置顶对话…');
  const loadingListStyle = StyleSheet.flatten(
    tree.root.findByProps({ testID: 'mock-draggable-list' }).props.style,
  );
  expect(loadingListStyle.flexGrow).toBeUndefined();

  // 3) Load error must NOT say "暂无置顶对话" and exposes retry action.
  mockConvPending = false;
  mockConvError = '网络超时';
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  expect(tree.root.findByProps({ testID: 'today-pin-error-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('置顶对话加载失败');
  expect(getAllText(tree)).not.toContain('暂无置顶对话');
  act(() => tree.root.findByProps({ testID: 'today-pin-retry-button' }).props.onPress());
  expect(mockRefreshConversations).toHaveBeenCalledWith({ reset: true });

  // 4) All pins collapsed shows count + action to reveal collapsed pins.
  mockConvError = null;
  mockPinIds = ['c1'];
  mockAllPinned = [{ id: 'c1', title: '置顶1' }];
  mockCollapsedPinIds = ['c1'];
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  expect(tree.root.findByProps({ testID: 'today-pin-collapsed-empty-state' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'pinned-empty-hint' }).props.children).toBe('已折叠 1 个 Pin 对话');
  act(() => tree.root.findByProps({ testID: 'today-pin-show-collapsed-button' }).props.onPress());
  expect(tree.root.findAllByProps({ testID: 'today-pin-collapsed-empty-state' })).toHaveLength(0);

  // 5) Pins exist but unavailable (e.g. archived) does NOT print "已折叠 0 个 Pin 对话".
  mockAllPinned = [];
  mockCollapsedPinIds = [];
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  expect(tree.root.findByProps({ testID: 'today-pin-unavailable-state' })).toBeTruthy();
  expect(getAllText(tree)).not.toContain('已折叠 0 个 Pin 对话');

  act(() => tree.unmount());
});

test('TodayScreen Tasks tab distinguishes empty vs load error with retry', async () => {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<TodayScreen />);
  });

  // Switch to Tasks tab: loading renders TaskListSkeleton (no spinner/text), empty renders empty state, error renders retry.
  mockTasksLoading = true;
  mockTasksEverLoaded = false;
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  act(() => tree.root.findByProps({ testID: 'today-tab-任务' }).props.onPress());
  const taskSkeleton = tree.root
    .findAllByProps({ testID: 'today-task-loading-state' })
    .find((n) => n.props.accessibilityLabel != null);
  expect(taskSkeleton?.props.accessibilityLabel).toBe('skeleton:task');
  expect(getAllText(tree)).not.toContain('暂无进行中的任务');
  expect(getAllText(tree)).not.toContain('正在加载任务…');

  mockTasksLoading = false;
  mockTasksEverLoaded = true;
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  expect(tree.root.findByProps({ testID: 'today-task-empty-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('暂无进行中的任务');

  // Task load error must show error state (NOT checkmark "暂无进行中的任务") and trigger retry.
  mockTasksError = '服务器 500';
  await act(async () => {
    tree.update(<TodayScreen />);
  });
  expect(tree.root.findByProps({ testID: 'today-task-error-state' })).toBeTruthy();
  expect(getAllText(tree)).not.toContain('暂无进行中的任务');
  act(() => tree.root.findByProps({ testID: 'today-task-retry-button' }).props.onPress());
  expect(mockClearError).toHaveBeenCalled();
  expect(mockLoadTasks).toHaveBeenCalledWith(true);

  act(() => tree.unmount());
});

test('AllConversationsScreen distinguishes empty, load error, unread filter empty, search empty, and search index error', async () => {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<AllConversationsScreen />);
  });

  // 1) Truly empty.
  expect(tree.root.findByProps({ testID: 'all-conv-empty-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('暂无历史对话');

  // 2) Load error must NOT say "暂无历史对话" and exposes retry.
  mockConvError = '网络断开';
  await act(async () => {
    tree.update(<AllConversationsScreen />);
  });
  expect(tree.root.findByProps({ testID: 'all-conv-error-state' })).toBeTruthy();
  expect(getAllText(tree)).not.toContain('暂无历史对话');
  act(() => tree.root.findByProps({ testID: 'all-conv-retry-button' }).props.onPress());
  expect(mockRefreshConversations).toHaveBeenCalledWith({ reset: true });

  // 3) Search index error with active query shows error + retry, NOT "没有匹配的对话".
  mockConvError = null;
  mockSearchIndexError = '索引失败';
  await act(async () => {
    tree.update(<AllConversationsScreen />);
  });
  act(() => tree.root.findByType(TextInput).props.onChangeText('不存在'));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(tree.root.findByProps({ testID: 'all-conv-search-error-state' })).toBeTruthy();
  expect(getAllText(tree)).not.toContain('没有匹配的对话');
  act(() => tree.root.findByProps({ testID: 'all-conv-search-retry-button' }).props.onPress());
  expect(mockEnsureFresh).toHaveBeenCalled();

  // 4) Normal search with no matches offers clear-search action.
  mockSearchIndexError = null;
  await act(async () => {
    tree.update(<AllConversationsScreen />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(tree.root.findByProps({ testID: 'all-conv-search-empty-state' })).toBeTruthy();
  act(() => tree.root.findByProps({ testID: 'all-conv-search-clear-button' }).props.onPress());
  expect(tree.root.findByType(TextInput).props.value).toBe('');

  act(() => tree.unmount());
});

test('ArchivedConversationsModal distinguishes truly empty vs load error with retry', async () => {
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <ArchivedConversationsModal onClose={jest.fn()} onOpen={jest.fn()} />,
    );
  });
  expect(tree.root.findByProps({ testID: 'archived-empty-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('暂无已归档对话');
  act(() => tree.unmount());

  // Error case must NOT show "暂无已归档对话".
  mockArchiveIds = ['arch-1'];
  mockFetchArchivedError = new Error('网络异常');
  await act(async () => {
    tree = TestRenderer.create(
      <ArchivedConversationsModal onClose={jest.fn()} onOpen={jest.fn()} />,
    );
  });
  expect(tree.root.findByProps({ testID: 'archived-error-state' })).toBeTruthy();
  expect(getAllText(tree)).toContain('已归档对话加载失败');
  expect(getAllText(tree)).not.toContain('暂无已归档对话');
  act(() => tree.root.findByProps({ testID: 'archived-retry-button' }).props.onPress());
  expect(mockRefreshArchives).toHaveBeenCalled();

  act(() => tree.unmount());
});

test.each(['ios', 'android'] as const)('TodayScreen hides vertical scroll indicators across pins, tasks, and search and tightens Pin header gap to ~60%% without shrinking top safe area (OS=%s)', async (os) => {
  const originalOS = Platform.OS;
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  try {
    mockPinIds = ['c1'];
    mockAllPinned = [{ id: 'c1', title: '置顶对话' }];

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 1) Pin tab: vertical scrollbar hidden, Pin header gap tightened below headerHeight (insets.top=44 -> headerHeight=116 -> paddingTop=122 vs old 124+8+8).
    const expectedHeaderHeight = 44 + 8 + 12 + HEADER_CIRCLE_BTN_SIZE;
    if (os === 'android') {
      const pinScroll = tree.root
        .findByProps({ testID: 'today-android-pins-pane' })
        .findByType(require('react-native').ScrollView);
      expect(pinScroll.props.showsVerticalScrollIndicator).toBe(false);
      expect(StyleSheet.flatten(pinScroll.props.contentContainerStyle).paddingTop).toBe(expectedHeaderHeight + 6);
    } else {
      expect(mockCapturedDraggableProps?.showsVerticalScrollIndicator).toBe(false);
      const pinListStyle = StyleSheet.flatten(mockCapturedDraggableProps?.contentContainerStyle);
      expect(pinListStyle.paddingTop).toBe(expectedHeaderHeight + 6);
    }
    const pinHeaderRowStyle = StyleSheet.flatten(mockCapturedPinnedHeaderStyle);
    expect(pinHeaderRowStyle.marginTop).toBe(0);
    expect(pinHeaderRowStyle.marginBottom ?? pinHeaderRowStyle.marginVertical).toBe(8);

    // 2) Tasks tab: vertical scrollbar hidden, original headerHeight + 8 spacing preserved.
    act(() => tree.root.findByProps({ testID: 'today-tab-任务' }).props.onPress());
    expect(mockCapturedDraggableProps?.showsVerticalScrollIndicator).toBe(false);
    const taskListStyle = StyleSheet.flatten(mockCapturedDraggableProps?.contentContainerStyle);
    expect(taskListStyle.paddingTop).toBe(expectedHeaderHeight + 8);

    // 3) Search pane: vertical scrollbar hidden and safe-area top inset preserved.
    act(() => tree.root.findByType(TextInput).props.onFocus());
    expect(mockCapturedSearchFlatListProps?.showsVerticalScrollIndicator).toBe(false);
    const searchListStyle = StyleSheet.flatten(mockCapturedSearchFlatListProps?.contentContainerStyle);
    expect(searchListStyle.paddingTop).toBe(44 + 8);

    act(() => tree.unmount());
  } finally {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  }
});
