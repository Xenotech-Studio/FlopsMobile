/**
 * 今日页顶栏筛选图标（内联小标题+筛选器滚出可视区时出现、回到视野即隐藏）完整测试：
 * - 纯几何计算：顶部/底部安全区、横竖屏、动态布局高度变化、无硬编码滚动阈值、标题居中零跳动与窄屏长标题
 * - TodayScreen 真实集成（iOS & Android）：
 *   - 任务页：滚出显示 → 点击复用同一 TaskFilterSheet → 滚回隐藏 → 预览明日动态高度变化自动校准
 *   - Pin 对话页：有 Pin 时滚出显示 → 点击复用同一 Pin 筛选菜单与清除态 → 滚回隐藏
 *   - 无筛选器页面（无 Pin 的对话页、搜索态）：滚动永不显示
 *   - 位置切换不夺焦点、不改动既有「今日菜单」按钮
 */
import React from 'react';
import { Keyboard, Platform, StyleSheet, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  computeCenteredTitleBalancePadding,
  isInlineFilterOutOfView,
} from '../src/utils/inlineFilterVisibility';
import { TodayScreen } from '../src/screens/TodayScreen';

let mockIsIosLiquidGlass = false;
let mockInsets = { top: 44, bottom: 34 };
let mockPinIds: string[] = ['pin-1', 'pin-2'];
let mockCollapsedPinIds: string[] = ['pin-2'];
let mockIsAheadOfToday = false;
let mockLastTaskFilterProps: Record<string, any> | null = null;
let mockIosListOnScroll: ((e: any) => void) | null = null;
let mockAndroidTaskOnScroll: ((e: any) => void) | null = null;
let mockPinHeaderOnLayout: ((e: any) => void) | null = null;

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => mockInsets,
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: require('react-native').View,
  useKeyboardHandler: jest.fn(),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
}));
jest.mock('react-native-reanimated', () => {
  const animation = { duration: () => animation, reduceMotion: () => animation };
  return {
    __esModule: true,
    default: { View: require('react-native').View, FlatList: require('react-native').FlatList },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: { System: 'system' },
    interpolate: (value: number, [from, to]: number[], [start, end]: number[]) =>
      start + (end - start) * Math.max(0, Math.min(1, (value - from) / (to - from))),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedScrollHandler: (handler: unknown) => handler,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    withSpring: (value: unknown) => value,
    useReducedMotion: () => false,
    cancelAnimation: jest.fn(),
    withTiming: (value: unknown) => value,
    withDelay: (_delay: number, value: number) => value,
    runOnJS: (fn: () => void) => fn,
    runOnUI: (fn: () => void) => fn,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('@react-native-menu/menu', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    MenuView: ({ children, ...rest }: any) => ReactLib.createElement(RNView, rest, children),
  };
});
jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  const { View: RNView, Platform: RNPlatform } = require('react-native');
  return ReactLib.forwardRef(function MockDraggableList(
    { data = [], renderItem, ListHeaderComponent, ListFooterComponent, ListEmptyComponent, onScroll }: any,
    _ref: unknown,
  ) {
    if (RNPlatform.OS === 'android') mockAndroidTaskOnScroll = onScroll ?? null;
    else mockIosListOnScroll = onScroll ?? null;
    return ReactLib.createElement(
      RNView,
      { testID: 'mock-draggable-flatlist', onScroll },
      ListHeaderComponent,
      data.length > 0
        ? data.map((item: any, index: number) =>
            ReactLib.createElement(
              ReactLib.Fragment,
              { key: item.id ?? index },
              renderItem({ item, drag: () => {} }),
            ),
          )
        : ListEmptyComponent,
      ListFooterComponent,
    );
  });
});
jest.mock('../src/api', () => ({
  createConversation: jest.fn().mockResolvedValue({ id: 'conv-new' }),
}));
jest.mock('../src/context/SessionContext', () => {
  const session = { user_id: 'u1' };
  return { useSession: () => ({ session }) };
});
jest.mock('../src/context/TaskContext', () => {
  const projects = [{ id: 'p1', name: 'FlopsMobile' }];
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    id: `t-${i}`,
    title: `Task ${i}`,
    doing: true,
    done: false,
    project_id: 'p1',
  }));
  const todayDate = new Date(2026, 11, 20);
  return {
    useTask: () => ({
      todayDate,
      todayTasks: tasks,
      tasks,
      projects,
      isLoadingTasks: false,
      tasksEverLoaded: true,
      loadTasks: jest.fn(),
      loadProjects: jest.fn(),
      shouldShowEndTodayButton: () => false,
      toggleTaskCompletion: jest.fn(),
      endToday: jest.fn(),
      isAheadOfToday: mockIsAheadOfToday,
      cancelAheadOfToday: jest.fn(),
      clearError: jest.fn(),
      errorMessage: null,
    }),
  };
});
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }),
}));
jest.mock('../src/context/ConversationContext', () => {
  const rows = [
    { id: 'pin-1', title: 'Pin 1', updated_at: '2026-12-20T10:00:00Z' },
    { id: 'pin-2', title: 'Pin 2', updated_at: '2026-12-20T09:00:00Z' },
  ];
  const archivedIds = new Set<string>();
  return {
    useConversations: () => rows,
    useSearchIndex: () => ({ rows, ensureFresh: jest.fn(), progress: null, dirty: false, error: null }),
    useConversationArchiveState: () => ({ archivedIds, archiveSupported: true }),
    useConversationPaging: () => ({}),
    useUnreadConvMap: () => ({}),
    useConversationsStatus: () => ({ pending: false, error: null }),
    useConversationActions: () => ({ refreshConversations: jest.fn() }),
    useRowTapGuard: () => ({ setMenuOpen: jest.fn(), isRowTapSuppressed: () => false }),
  };
});
jest.mock('../src/hooks/useConversationListMenu', () => ({
  useConversationListMenu: () => {
    const allPinned = mockPinIds.map((id) => ({
      id,
      title: `Title ${id}`,
      updated_at: '2026-12-20T10:00:00Z',
    }));
    return {
      allPinnedConversations: allPinned,
      pinIds: mockPinIds,
      collapsedPinIds: mockCollapsedPinIds,
      reorderPinnedConversation: jest.fn(),
      onMenuItemOpen: jest.fn(),
      buildMenuItemData: (c: any) => ({ id: c.id, title: c.title, actions: [] }),
      resolveMenuItem: jest.fn(),
      deleteConvTarget: null,
      closeDeleteConvModal: jest.fn(),
      confirmDeleteConversation: jest.fn(),
      renameTarget: null,
      renameSubmitting: false,
      renameError: null,
      closeRenameConvModal: jest.fn(),
      confirmRenameConversation: jest.fn(),
    };
  },
}));
jest.mock('../src/hooks/useConversationSearch', () => ({
  useConversationSearch: () => ({
    searching: false,
    rows: [],
    visibleRows: [],
    hasMore: false,
    loadMore: jest.fn(),
    incomplete: false,
    progress: null,
  }),
}));
jest.mock('../src/hooks/useSearchKeyboardTransition', () => ({
  useSearchKeyboardTransition: () => ({
    progress: { value: 0 },
    keyboardProgress: { value: 0 },
    request: jest.fn(),
  }),
}));
jest.mock('../src/audio/ttsVoice', () => ({
  useTtsDeviceEnabled: () => false,
  setTtsDeviceEnabled: jest.fn(),
}));
jest.mock('../src/audio/confirmEnableBroadcastMode', () => ({
  confirmEnableBroadcastMode: jest.fn(),
}));
jest.mock('../src/components/AnimatedCircleButton', () => {
  const ReactLib = require('react');
  const { TouchableOpacity } = require('react-native');
  return {
    get IS_IOS_LIQUID_GLASS() {
      return mockIsIosLiquidGlass;
    },
    AnimatedCircleButton: ({ children, onPress, style, menuActions, onMenuAction, iosSfSymbol }: any) =>
      ReactLib.createElement(
        TouchableOpacity,
        { onPress, style, menuActions, onMenuAction, iosSfSymbol },
        children,
      ),
  };
});
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/Fab', () => ({
  Fab: () => null,
}));
jest.mock('../src/components/NativeTabBar', () => {
  const ReactLib = require('react');
  const { TouchableOpacity, View } = require('react-native');
  return {
    NativeTabBar: ({ items = [], onSelect }: any) =>
      ReactLib.createElement(
        View,
        { testID: 'mock-native-tab-bar' },
        items.map((it: any) =>
          ReactLib.createElement(TouchableOpacity, {
            key: it.key,
            testID: `switch-tab-${it.key}`,
            onPress: () => onSelect?.(it.key),
          }),
        ),
      ),
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const stableController = { dismissMenu: jest.fn(), getActiveMenu: () => null };
  return {
    PinnedConversationsSection: ({ headerRight, onHeaderLayout }: any) => {
      mockPinHeaderOnLayout = onHeaderLayout ?? null;
      return ReactLib.createElement(
        View,
        { testID: 'pinned-conversations-section' },
        ReactLib.createElement(View, { testID: 'pin-section-header', onLayout: onHeaderLayout }, headerRight),
      );
    },
    PinnedConversationMenuHost: () => null,
    NormalConversationMenuRow: () => null,
    usePinnedConversationsController: () => stableController,
  };
});
jest.mock('../src/components/SwipeableConversationRow', () => {
  const stableSwipe = {
    closeOpenRow: jest.fn(),
    handleOutsideTouchStart: jest.fn(),
  };
  return {
    ConversationSwipeProvider: ({ children }: any) => children,
    useConversationSwipeController: () => stableSwipe,
  };
});
jest.mock('../src/components/TaskRow', () => ({
  TaskRow: () => null,
}));
jest.mock('../src/components/TaskFilterSheet', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    TaskFilterSheet: (props: any) => {
      mockLastTaskFilterProps = props;
      return props.visible ? ReactLib.createElement(View, { testID: 'task-filter-sheet-open' }) : null;
    },
  };
});
jest.mock('../src/components/ProjectSelectSheet', () => ({ ProjectSelectSheet: () => null }));
jest.mock('../src/components/CreateTaskRegionSheet', () => ({ CreateTaskRegionSheet: () => null }));
jest.mock('../src/components/ConversationRenameModal', () => ({ ConversationRenameModal: () => null }));
jest.mock('../src/components/ConversationDeleteModal', () => ({ ConversationDeleteModal: () => null }));
jest.mock('../src/components/NativeMenuBackdrop', () => ({
  MenuDismissBackdrop: () => null,
  useNativeMenuBackdrop: () => ({
    backdropActive: false,
    onNativeMenuOpen: jest.fn(),
    onNativeMenuClose: jest.fn(),
    consumeNativeMenuAction: jest.fn(),
    onBackdropTouchEnd: jest.fn(),
  }),
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/Skeleton', () => ({
  ConversationListSkeleton: () => null,
  TaskListSkeleton: () => null,
}));
jest.mock('../src/components/ListEmptyState', () => ({ ListEmptyState: () => null }));
jest.mock('../src/components/BouncyGlassCard', () => ({
  BouncyGlassCard: ({ children }: any) => children,
}));
jest.mock('../src/components/IOSStyleSwitch', () => ({ IOSStyleSwitch: () => null }));
jest.mock('../src/screens/shell/HamburgerButton', () => ({
  HamburgerButton: () => null,
}));
jest.mock('../src/screens/shell/DrawerContext', () => ({
  useSidebarShell: () => false,
  useReportBottomTabsVisible: jest.fn(),
  useRegisterBottomTabSelect: jest.fn(),
  useDrawerOpenState: () => false,
}));

describe('inlineFilterVisibility pure geometry', () => {
  test('基于真实容器坐标判定：无筛选器永为 false、未测量为 false、动态布局与安全区自适应', () => {
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: false,
        scrollY: 500,
        filterRect: { top: 120, height: 40 },
        visibleTopY: 112,
      }),
    ).toBe(false);

    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 500,
        filterRect: null,
        visibleTopY: 112,
      }),
    ).toBe(false);

    // 初始位置：top=136, height=40, bottom=176 > visibleTopY=112 → 可见
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 0,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 844,
      }),
    ).toBe(false);

    // 滚动 63pt：bottom=113 > 112 → 仍在视野内
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 63,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 844,
      }),
    ).toBe(false);

    // 滚动 64pt：bottom=112 <= 112 → 刚好滚出顶栏可视区
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 64,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 844,
      }),
    ).toBe(true);

    // 动态布局（预览明日条多出 44pt，top=180）：同一 scrollY=64 仍在视野内
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 64,
        filterRect: { top: 180, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 844,
      }),
    ).toBe(false);

    // 横屏/安全区变化（visibleTopY=68）：scrollY=64 仍在视野内，scrollY=108 才滚出
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 64,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 68,
        visibleBottomY: 390,
      }),
    ).toBe(false);
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 108,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 68,
        visibleBottomY: 390,
      }),
    ).toBe(true);
  });

  test('居中标题平衡留白：常规屏零跳动，窄屏长标题不挤压、不碰撞', () => {
    // iPhone 390pt + 常规日期 100pt → 补满 56pt（48+8），中心零位移
    expect(
      computeCenteredTitleBalancePadding({
        hasExtraRightButton: true,
        containerWidth: 390,
        leftSlotWidth: 48,
        rightSlotWidthWithExtra: 104,
        extraRightWidth: 56,
        horizontalMargin: 16,
        baseCenterHorizontalPadding: 8,
        measuredTitleWidth: 100,
      }),
    ).toBe(56);

    // 窄屏 320pt + 长标题 180pt → 退回 0pt，把全部可用宽度让给标题截断展示
    expect(
      computeCenteredTitleBalancePadding({
        hasExtraRightButton: true,
        containerWidth: 320,
        leftSlotWidth: 48,
        rightSlotWidthWithExtra: 104,
        extraRightWidth: 56,
        horizontalMargin: 16,
        baseCenterHorizontalPadding: 8,
        measuredTitleWidth: 180,
      }),
    ).toBe(0);

    // 无额外按钮 → 恒为 0
    expect(
      computeCenteredTitleBalancePadding({
        hasExtraRightButton: false,
        containerWidth: 390,
        leftSlotWidth: 48,
        rightSlotWidthWithExtra: 104,
        extraRightWidth: 56,
        horizontalMargin: 16,
        baseCenterHorizontalPadding: 8,
        measuredTitleWidth: 100,
      }),
    ).toBe(0);
  });
});

function findHostByTestId(tree: TestRenderer.ReactTestRenderer, testID: string) {
  return tree.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === testID);
}

function findTab(tree: TestRenderer.ReactTestRenderer, label: '对话' | '任务') {
  const node = tree.root
    .findAllByProps({ label })
    .find((n) => typeof n.props?.onPress === 'function');
  if (!node) throw new Error(`Tab button not found: ${label}`);
  return node;
}

describe('TodayScreen scroll-aware header filter integration', () => {
  const origOS = Platform.OS;

  beforeEach(() => {
    mockIsIosLiquidGlass = false;
    mockInsets = { top: 44, bottom: 34 };
    mockPinIds = ['pin-1', 'pin-2'];
    mockCollapsedPinIds = ['pin-2'];
    mockIsAheadOfToday = false;
    mockLastTaskFilterProps = null;
    mockIosListOnScroll = null;
    mockAndroidTaskOnScroll = null;
    mockPinHeaderOnLayout = null;
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: origOS });
  });

  test('iOS：任务页滚动出视野显示顶栏筛选按钮、点开原 TaskFilterSheet、滚回隐藏且保留原今日菜单，不夺焦点', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss');

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 切到任务 Tab
    act(() => {
      findTab(tree, '任务').props.onPress();
    });

    // 上报真实 topBar 高度与任务段头位置（topBar=112, row y=16, height=40）
    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
      });
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 16, width: 390, height: 40 } },
      });
    });

    // 初始 scrollY=0：内联筛选器可见 → 顶栏筛选按钮隐藏，原今日菜单保留
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    expect(tree.root.findAll((n) => typeof n.type === 'string' && n.props?.accessibilityLabel === '今日菜单')).toHaveLength(1);

    // 向下滚动 120pt → 内联筛选器滚出 topBar 可视区 → 顶栏筛选按钮出现
    act(() => {
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 120 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);
    expect(tree.root.findAll((n) => typeof n.type === 'string' && n.props?.accessibilityLabel === '今日菜单')).toHaveLength(1);
    expect(dismissSpy).not.toHaveBeenCalled();

    // 点击顶栏筛选按钮 → 打开同一份 TaskFilterSheet 并复用同一 statusLevel 状态
    const headerFilterView = findHostByTestId(tree, 'today-header-filter-button')[0];
    expect(headerFilterView.props.accessibilityRole).toBe('button');
    expect(headerFilterView.props.accessibilityLabel).toBe('任务筛选');
    const headerFilterBtn = tree.root.findAll((n) => n.props?.iosSfSymbol?.name === 'line.3.horizontal.decrease')[0];
    act(() => {
      headerFilterBtn.props.onPress();
    });
    expect(findHostByTestId(tree, 'task-filter-sheet-open')).toHaveLength(1);
    expect(mockLastTaskFilterProps?.statusLevel).toBe(3);

    // 改筛选条件（共用同一状态）并关闭 sheet
    act(() => {
      mockLastTaskFilterProps?.onStatusLevelChange(2);
      mockLastTaskFilterProps?.onClose();
    });
    expect(mockLastTaskFilterProps?.statusLevel).toBe(2);

    // 滚回顶部 → 内联筛选器重新进入视野 → 顶栏筛选按钮立即隐藏
    act(() => {
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 10 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    expect(dismissSpy).not.toHaveBeenCalled();

    // 动态布局变化：段头因「预览明日」提示下移到 y=60 → 原先 80pt 滚动量下仍可见、120pt 才滚出
    act(() => {
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 60, width: 390, height: 40 } },
      });
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 80 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    act(() => {
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 120 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);

    dismissSpy.mockRestore();
    act(() => {
      tree.unmount();
    });
  });

  test('iOS：Pin 对话页滚动出视野显示顶栏筛选 MenuView，复用同一折叠筛选状态并在滚回后隐藏', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
      });
      mockPinHeaderOnLayout?.({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 40 } },
      });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    // 滚动出视野 → 显示顶栏 Pin 筛选 MenuView
    act(() => {
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 90 } } });
    });
    const headerMenu = findHostByTestId(tree, 'today-header-filter-button')[0];
    expect(Array.isArray(headerMenu.props.actions)).toBe(true);

    // 选择「包含折叠」→ 与内联筛选共享状态，切为清除键
    act(() => {
      headerMenu.props.onPressAction({ nativeEvent: { event: 'include_collapsed' } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(1);
    expect(findHostByTestId(tree, 'pin-filter-clear-button')).toHaveLength(1);

    // 滚回顶部 → 顶栏清除键立即隐藏，内联清除键保持选中态
    act(() => {
      mockIosListOnScroll?.({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'pin-filter-clear-button')).toHaveLength(1);

    act(() => {
      tree.unmount();
    });
  });

  test('Android：Pin 对话页滚动出视野显示顶栏筛选按钮，复用同一筛选菜单与清除态，无 Pin 页面不显示', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    const measureSpy = jest
      .spyOn(View.prototype as any, 'measureInWindow')
      .mockImplementation((cb: any) => cb(200, 52, 48, 48));

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 上报真实 topBar 高度(112)与 Pin 段头位置(y=0, height=40)
    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 112 } },
      });
      mockPinHeaderOnLayout?.({
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 40 } },
      });
    });

    // 初始 scrollY=0 → 隐藏
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    // Android Pin ScrollView 向下滚 90pt → Pin 筛选器滚出 → 顶栏出现筛选按钮
    const pinScroll = findHostByTestId(tree, 'today-android-pins-scroll')[0];
    act(() => {
      pinScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 90 } } });
    });
    const headerBtn = findHostByTestId(tree, 'today-header-filter-button')[0];
    expect(headerBtn.props.accessibilityLabel).toBe('筛选 Pin 对话');

    // 点击顶栏筛选按钮 → 打开同一份 Android pin-filter-menu-popover
    const headerRight = findHostByTestId(tree, 'today-header-right-actions')[0];
    const headerTriggerTouchable = headerRight.findAll((n) => typeof n.props?.onPress === 'function')[0];
    act(() => {
      headerTriggerTouchable.props.onPress();
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);

    // 选择「包含折叠」→ 顶栏按钮与内联按钮同步切到清除态
    act(() => {
      const opt = tree.root.findAll(
        (n) => n.props?.testID === 'pin-filter-option-include-collapsed' && typeof n.props?.onPress === 'function',
      )[0];
      opt.props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(1);
    expect(findHostByTestId(tree, 'pin-filter-clear-button')).toHaveLength(1);

    // 点击顶栏清除按钮 → 同步复位
    const headerClearTouchable = findHostByTestId(tree, 'today-header-right-actions')[0]
      .findAll((n) => typeof n.props?.onPress === 'function')[0];
    act(() => {
      headerClearTouchable.props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);

    // 滚回顶部 → 隐藏
    act(() => {
      pinScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    // 窄屏下标题容器具备 minWidth: 0 且单行尾部截断，避免长标题碰撞右侧双按钮
    const titleWrap = findHostByTestId(tree, 'today-top-bar-center')[0];
    expect(StyleSheet.flatten(titleWrap.props.style)).toMatchObject({ flex: 1, minWidth: 0 });
    const titleNode = findHostByTestId(tree, 'today-top-bar-title')[0];
    expect(titleNode.props.numberOfLines).toBe(1);
    expect(titleNode.props.ellipsizeMode).toBe('tail');

    act(() => {
      tree.unmount();
    });

    // 无 Pin 页面（无小标题+筛选器）：即使滚动也不显示顶栏筛选按钮
    mockPinIds = [];
    mockCollapsedPinIds = [];
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });
    act(() => {
      findHostByTestId(tree, 'today-android-pins-scroll')[0].props.onScroll({
        nativeEvent: { contentOffset: { y: 300 } },
      });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);

    act(() => {
      tree.unmount();
    });
    measureSpy.mockRestore();
  });

  test('Android：双保活面板滚动互不串台（任务页滚出显示，切回顶部 Pin 页立即隐藏）', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 切到任务页并触发测量 + 向下滚动
    act(() => {
      findTab(tree, '任务').props.onPress();
    });
    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 112 } },
      });
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 16, width: 360, height: 40 } },
      });
      mockAndroidTaskOnScroll?.({ nativeEvent: { contentOffset: { y: 150 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);

    // 切回对话（Pin）页（Pin 页仍在顶部 scrollY=0）→ 顶栏筛选按钮立即隐藏
    act(() => {
      findTab(tree, '对话').props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    act(() => {
      tree.unmount();
    });
  });
});
