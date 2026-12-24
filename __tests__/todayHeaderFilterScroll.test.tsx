/**
 * 今日页顶栏筛选图标（内联小标题+筛选器滚出可视区时出现、回到视野即隐藏）完整测试：
 * - 忠实模拟 react-native-draggable-flatlist@4.0.3 行为：显式覆盖/丢弃传入的 onScroll，
 *   仅通过真实依赖的 onScrollOffsetChange(offset) 驱动 iOS 列表与 Android 任务列表滚动；
 *   Android Pin 原生 ScrollView 保留并验证 onScroll。
 * - 真实测量原筛选按钮自身位置（button.y / height 位于 actions/row 内，而非仅测整行）、
 *   真实视口高度、顶部/底部安全区、横竖屏旋转、动态布局（预览明日条）变化。
 * - 验证 iOS/Android 复用同一过滤状态与弹层、无筛选器页面永不显示、不夺焦点、长标题窄屏防碰撞。
 */
import React from 'react';
import { FlatList, Keyboard, Platform, StyleSheet, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  computeCenteredTitleBalancePadding,
  isInlineFilterOutOfView,
} from '../src/utils/inlineFilterVisibility';
import { TodayScreen } from '../src/screens/TodayScreen';
import { HEADER_CAPSULE_ICON_PRESS_OPACITY } from '../src/theme/layout';

let mockIsIosLiquidGlass = false;
let mockSession: { user_id: string; access_token?: string } = {
  user_id: 'u1',
  access_token: 'tok-1',
};
let mockReduceMotion = false;
let mockDeferWithTiming = false;
let mockPendingTimings: Array<{
  toValue: number;
  config?: { duration?: number };
  callback?: (finished: boolean) => void;
}> = [];
let mockInsets = { top: 44, bottom: 34 };
let mockPinIds: string[] = ['pin-1', 'pin-2'];
let mockCollapsedPinIds: string[] = ['pin-2'];
let mockIsAheadOfToday = false;
let mockLastTaskFilterProps: Record<string, any> | null = null;
let mockLastDraggableFlatListProps: Record<string, any> | null = null;
let mockIosDraggableFlatListNode: any = null;
let mockAndroidTaskDraggableFlatListNode: any = null;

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
    default: {
      View: require('react-native').View,
      FlatList: require('react-native').FlatList,
      createAnimatedComponent: (Comp: unknown) => Comp,
    },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: { System: 'system' },
    interpolate: (value: number, [from, to]: number[], [start, end]: number[]) =>
      start + (end - start) * Math.max(0, Math.min(1, (value - from) / (to - from))),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedScrollHandler: (handler: unknown) => handler,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    withSpring: (value: unknown) => value,
    useReducedMotion: () => mockReduceMotion,
    cancelAnimation: jest.fn(),
    withTiming: (
      value: number,
      config?: { duration?: number },
      callback?: (finished: boolean) => void,
    ) => {
      if (mockDeferWithTiming) {
        mockPendingTimings.push({ toValue: value, config, callback });
        return value;
      }
      callback?.(true);
      return value;
    },
    withDelay: (_delay: number, value: number) => value,
    runOnJS: (fn: (...args: any[]) => void) => fn,
    runOnUI: (fn: (...args: any[]) => void) => fn,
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
/**
 * 忠实复刻 react-native-draggable-flatlist@4.0.3 的真实滚动契约（DraggableFlatList.tsx:385-406）：
 * - 显式覆盖/丢弃外层传入的 props.onScroll（绝不调用 props.onScroll）
 * - 内部 FlatList 收到 onScroll 时，仅将 contentOffset.y 转发给 props.onScrollOffsetChange(offset)
 */
jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  const { FlatList: RNFlatList, Platform: RNPlatform } = require('react-native');
  return ReactLib.forwardRef(function FaithfulDraggableFlatList403(props: any, _ref: unknown) {
    mockLastDraggableFlatListProps = props;
    const internalScrollHandler = (evt: any) => {
      const offset = props.horizontal
        ? evt?.nativeEvent?.contentOffset?.x ?? 0
        : evt?.nativeEvent?.contentOffset?.y ?? 0;
      props.onScrollOffsetChange?.(offset);
    };
    return ReactLib.createElement(RNFlatList, {
      ...props,
      testID: RNPlatform.OS === 'android' ? 'faithful-android-task-flatlist' : 'faithful-ios-flatlist',
      // 忠实复刻 4.0.3：覆盖 props.onScroll，传入的 onScroll 不会生效
      onScroll: internalScrollHandler,
      renderItem: ({ item, index }: any) =>
        props.renderItem({ item, getIndex: () => index, drag: () => {}, isActive: false }),
    });
  });
});
jest.mock('../src/api', () => ({
  createConversation: jest.fn().mockResolvedValue({ id: 'conv-new' }),
}));
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));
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
    AnimatedCircleButton: ({ children, onPress, style, menuActions, onMenuAction, iosSfSymbol, iosForceWorklet, pressOpacity }: any) =>
      ReactLib.createElement(
        TouchableOpacity,
        { onPress, style, menuActions, onMenuAction, iosSfSymbol, iosForceWorklet, pressOpacity },
        children,
      ),
  };
});
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/Fab', () => ({ Fab: () => null }));
jest.mock('../src/components/NativeTabBar', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    NativeTabBar: (props: any) =>
      ReactLib.createElement(RNView, { testID: 'mock-native-tab-bar', ...props }),
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  const stableController = { dismissMenu: jest.fn(), getActiveMenu: () => null };
  return {
    PinnedConversationsSection: ({ headerRight, onHeaderLayout, onHeaderRightLayout }: any) =>
      ReactLib.createElement(
        RNView,
        { testID: 'pinned-conversations-section' },
        ReactLib.createElement(
          RNView,
          { testID: 'pin-section-header', onLayout: onHeaderLayout },
          ReactLib.createElement(
            RNView,
            { testID: 'pin-section-header-right', onLayout: onHeaderRightLayout },
            headerRight,
          ),
        ),
      ),
    PinnedConversationMenuHost: () => null,
    NormalConversationMenuRow: () => null,
    usePinnedConversationsController: () => stableController,
  };
});
jest.mock('../src/components/SwipeableConversationRow', () => {
  const stableSwipe = { closeOpenRow: jest.fn(), handleOutsideTouchStart: jest.fn() };
  return {
    ConversationSwipeProvider: ({ children }: any) => children,
    useConversationSwipeController: () => stableSwipe,
  };
});
jest.mock('../src/components/TaskRow', () => ({ TaskRow: () => null }));
jest.mock('../src/components/TaskFilterSheet', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    TaskFilterSheet: (props: any) => {
      mockLastTaskFilterProps = props;
      return props.visible ? ReactLib.createElement(RNView, { testID: 'task-filter-sheet-open' }) : null;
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
jest.mock('../src/components/BouncyGlassCard', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    BouncyGlassCard: ({ children, ...rest }: any) =>
      ReactLib.createElement(RNView, { ...rest, isBouncyGlassCard: true }, children),
  };
});
jest.mock('../src/components/IOSStyleSwitch', () => ({ IOSStyleSwitch: () => null }));
jest.mock('../src/screens/shell/HamburgerButton', () => ({ HamburgerButton: () => null }));
jest.mock('../src/screens/shell/DrawerContext', () => ({
  useSidebarShell: () => false,
  useReportBottomTabsVisible: jest.fn(),
  useRegisterBottomTabSelect: jest.fn(),
  useDrawerOpenState: () => false,
}));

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

function scrollFlatListByTestId(tree: TestRenderer.ReactTestRenderer, testID: string, y: number) {
  const list = tree.root
    .findAllByType(FlatList)
    .find((n) => n.props.testID === testID);
  if (!list) throw new Error(`FlatList not found: ${testID}`);
  list.props.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } });
}

describe('inlineFilterVisibility pure geometry', () => {
  test('基于真实容器与原筛选按钮自身坐标判定：无筛选器/安全区/旋转/动态布局', () => {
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
        scrollY: 0,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 810,
      }),
    ).toBe(false);
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 64,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 112,
        visibleBottomY: 810,
      }),
    ).toBe(true);
    // 旋转为横屏（insets.top=0, topBar=68, visibleBottomY=369）：64 仍可见，108 才滚出
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 64,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 68,
        visibleBottomY: 369,
      }),
    ).toBe(false);
    expect(
      isInlineFilterOutOfView({
        hasInlineFilter: true,
        scrollY: 108,
        filterRect: { top: 136, height: 40 },
        visibleTopY: 68,
        visibleBottomY: 369,
      }),
    ).toBe(true);
  });

  test('居中标题平衡留白：常规屏零跳动，窄屏长标题不挤压', () => {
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
  });
});

describe('TodayScreen 忠实 DraggableFlatList@4.0.3 与原筛选按钮位置集成测试', () => {
  const origOS = Platform.OS;

  beforeEach(() => {
    mockIsIosLiquidGlass = false;
    mockSession = { user_id: 'u1', access_token: 'tok-1' };
    mockReduceMotion = false;
    mockDeferWithTiming = false;
    mockPendingTimings = [];
    mockInsets = { top: 44, bottom: 34 };
    mockPinIds = ['pin-1', 'pin-2'];
    mockCollapsedPinIds = ['pin-2'];
    mockIsAheadOfToday = false;
    mockLastTaskFilterProps = null;
    mockLastDraggableFlatListProps = null;
    mockIosDraggableFlatListNode = null;
    mockAndroidTaskDraggableFlatListNode = null;
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: origOS });
  });

  test('iOS 任务页：走真实 DraggableFlatList onScrollOffsetChange（不依赖被覆盖的 onScroll）、按原筛选按钮自身位置与旋转/安全区变化精确显隐', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss');

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 确认 DraggableFlatList 使用的是 onScrollOffsetChange，而不是会被 4.0.3 覆盖的 onScroll
    expect(typeof mockLastDraggableFlatListProps?.onScrollOffsetChange).toBe('function');
    expect(mockLastDraggableFlatListProps?.onScroll).toBeUndefined();

    act(() => {
      findTab(tree, '任务').props.onPress();
    });

    // 模拟真实布局：
    // SafeAreaView 视口 390×844；topBar=112；paddingTop=112+8=120
    // 假设段头因多行副标题总高 80（y=16, height=80），但原筛选按钮自身位于 actions(y=10) 内的 (y=4, height=36)：
    // → 按钮自身底边 = 120 + 16 + 10 + 4 + 36 = 186，而整行底边 = 120 + 16 + 80 = 216
    act(() => {
      const rootSafeArea = tree.root.findAll((n) => typeof n.props?.onLayout === 'function')[0];
      rootSafeArea.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 844 } } });
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
      });
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 16, width: 390, height: 80 } },
      });
      findHostByTestId(tree, 'today-task-section-actions')[0].props.onLayout({
        nativeEvent: { layout: { x: 280, y: 10, width: 92, height: 40 } },
      });
      findHostByTestId(tree, 'today-inline-task-filter-button')[0].props.onLayout({
        nativeEvent: { layout: { x: 48, y: 4, width: 40, height: 36 } },
      });
    });

    // scrollY = 73 → 按钮底边 186 - 73 = 113 > 112（按钮自身仍可见）→ 隐藏，且不渲染双格胶囊
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 73);
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);

    // scrollY = 74 → 按钮底边 186 - 74 = 112 <= 112（按钮自身刚滚出，即便整行还有底部 30pt）→ 立即显示在既有右上角胶囊内！
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 74);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    const rightSlot = findHostByTestId(tree, 'today-header-right-actions')[0];
    expect(rightSlot.children).toHaveLength(1);
    const capsule = findHostByTestId(tree, 'today-header-capsule')[0];
    expect(capsule.findAll((n) => n.props?.testID === 'today-header-filter-button').length).toBeGreaterThanOrEqual(1);
    expect(capsule.findAll((n) => n.props?.testID === 'today-header-menu-button').length).toBeGreaterThanOrEqual(1);
    // 筛选格无单独圆圈底色/阴影
    const filterBtn = findHostByTestId(tree, 'today-header-filter-button')[0];
    const filterSegStyle = StyleSheet.flatten(filterBtn.props.style);
    expect(filterSegStyle.width).toBe(48);
    expect(filterSegStyle.height).toBe(48);
    expect(filterSegStyle.backgroundColor).toBeUndefined();
    expect(filterSegStyle.shadowOpacity).toBeUndefined();
    expect(dismissSpy).not.toHaveBeenCalled();

    // 点击胶囊内筛选按钮 → 复用同一 TaskFilterSheet
    const pressableFilter = capsule.findAll((n) => typeof n.props?.onPress === 'function')[0];
    act(() => {
      pressableFilter.props.onPress();
    });
    expect(findHostByTestId(tree, 'task-filter-sheet-open')).toHaveLength(1);
    act(() => {
      mockLastTaskFilterProps?.onClose();
    });

    // 旋转到横屏 + 安全区变化（insets.top=0, bottom=21, topBar=68, 视口 844×390）→
    // 新 paddingTop = 68 + 8 = 76；按钮底边 = 76 + 16 + 10 + 4 + 36 = 142；
    // 当前 scrollY = 74 → 142 - 74 = 68 <= 68 仍出视野；滚回 70 → 142 - 70 = 72 > 68 立即隐藏！
    mockInsets = { top: 0, bottom: 21 };
    act(() => {
      tree.update(<TodayScreen />);
    });
    act(() => {
      const rootSafeArea = tree.root.findAll((n) => typeof n.props?.onLayout === 'function')[0];
      rootSafeArea.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 844, height: 390 } } });
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 844, height: 68 } },
      });
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);

    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 70);
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);
    expect(dismissSpy).not.toHaveBeenCalled();

    dismissSpy.mockRestore();
    act(() => {
      tree.unmount();
    });
  });

  test('iOS 26 Liquid Glass：任务页与 Pin 页筛选按钮均合入 BouncyGlassCard 单胶囊（无额外圆圈/嵌套玻璃）', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    mockIsIosLiquidGlass = true;

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // 1) Pin 页滚动出可视区 → 渲染 BouncyGlassCard 胶囊，内含 Pin MenuView + ⋯ MenuView（不套额外 AnimatedCircleButton）
    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
      });
      findHostByTestId(tree, 'pin-section-header')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 48 } },
      });
      findHostByTestId(tree, 'pin-section-header-right')[0].props.onLayout({
        nativeEvent: { layout: { x: 330, y: 4, width: 40, height: 36 } },
      });
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 60);
    });

    const pinCapsule = findHostByTestId(tree, 'today-header-capsule')[0];
    expect(pinCapsule.props.isBouncyGlassCard).toBe(true);
    expect(pinCapsule.props.cornerRadius).toBe(24);
    expect(pinCapsule.props.interactive).toBe(true);
    // 胶囊内不嵌套任何带 iosSfSymbol 的独立玻璃圆钮
    expect(pinCapsule.findAll((n) => n.props?.iosSfSymbol != null)).toHaveLength(0);
    const pinFilterMenu = pinCapsule.findAll((n) => n.props?.testID === 'today-header-filter-button')[0];
    expect(Array.isArray(pinFilterMenu.props.actions)).toBe(true);
    const headerMenuInCapsule = pinCapsule.findAll((n) => n.props?.testID === 'today-header-menu-button')[0];
    expect(Array.isArray(headerMenuInCapsule.props.actions)).toBe(true);

    // 选中「包含折叠」→ 胶囊内切换为 Pressable 清除钮，再点清除恢复；先验证两个 MenuView 按压/展开态互不干扰
    const pinFilterIcon = () => findHostByTestId(tree, 'today-header-filter-icon')[0];
    const headerMenuIcon = () => findHostByTestId(tree, 'today-header-menu-icon')[0];
    expect(StyleSheet.flatten(pinFilterIcon().props.style).opacity).toBeUndefined();
    expect(StyleSheet.flatten(headerMenuIcon().props.style).opacity).toBeUndefined();

    // 打开筛选 MenuView：仅筛选图标变浅至 HEADER_CAPSULE_ICON_PRESS_OPACITY(0.52)，右侧 ⋯ 不受影响；关闭立即恢复
    act(() => {
      pinFilterMenu.props.onOpenMenu();
    });
    expect(StyleSheet.flatten(pinFilterIcon().props.style).opacity).toBe(
      HEADER_CAPSULE_ICON_PRESS_OPACITY,
    );
    expect(StyleSheet.flatten(headerMenuIcon().props.style).opacity).toBeUndefined();
    act(() => {
      pinFilterMenu.props.onCloseMenu();
    });
    expect(StyleSheet.flatten(pinFilterIcon().props.style).opacity).toBeUndefined();

    // 打开右侧 ⋯ MenuView：仅 ⋯ 变浅至 HEADER_CAPSULE_ICON_PRESS_OPACITY(0.52)，左侧筛选图标不受影响；关闭立即恢复
    act(() => {
      headerMenuInCapsule.props.onOpenMenu();
    });
    expect(StyleSheet.flatten(headerMenuIcon().props.style).opacity).toBe(
      HEADER_CAPSULE_ICON_PRESS_OPACITY,
    );
    expect(StyleSheet.flatten(pinFilterIcon().props.style).opacity).toBeUndefined();
    act(() => {
      headerMenuInCapsule.props.onCloseMenu();
    });
    expect(StyleSheet.flatten(headerMenuIcon().props.style).opacity).toBeUndefined();

    act(() => {
      pinFilterMenu.props.onPressAction({ nativeEvent: { event: 'include_collapsed' } });
    });
    const clearPressable = pinCapsule.findAll(
      (n) => n.props?.testID === 'today-header-filter-clear-button' && typeof n.props?.style === 'function',
    )[0];
    expect(clearPressable).toBeDefined();
    expect(StyleSheet.flatten(clearPressable.props.style({ pressed: false })).opacity).toBeUndefined();
    expect(StyleSheet.flatten(clearPressable.props.style({ pressed: true })).opacity).toBe(
      HEADER_CAPSULE_ICON_PRESS_OPACITY,
    );
    expect(StyleSheet.flatten(clearPressable.props.style({ pressed: true })).backgroundColor).toBeUndefined();
    act(() => {
      clearPressable.props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);

    // 2) 切到任务页并滚出 → 同款 BouncyGlassCard 胶囊，筛选格为 Pressable（按压仅自身 0.52、无底色圆圈），点开复用 TaskFilterSheet
    act(() => {
      findHostByTestId(tree, 'mock-native-tab-bar')[0].props.onChange('tasks');
    });
    act(() => {
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 16, width: 390, height: 44 } },
      });
      findHostByTestId(tree, 'today-task-section-actions')[0].props.onLayout({
        nativeEvent: { layout: { x: 280, y: 2, width: 92, height: 40 } },
      });
      findHostByTestId(tree, 'today-inline-task-filter-button')[0].props.onLayout({
        nativeEvent: { layout: { x: 48, y: 2, width: 40, height: 36 } },
      });
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 90);
    });
    const taskCapsule = findHostByTestId(tree, 'today-header-capsule')[0];
    expect(taskCapsule.props.isBouncyGlassCard).toBe(true);
    expect(taskCapsule.findAll((n) => n.props?.iosSfSymbol != null)).toHaveLength(0);
    const taskFilterPressable = taskCapsule.findAll(
      (n) => n.props?.testID === 'today-header-filter-button' && typeof n.props?.style === 'function',
    )[0];
    expect(taskFilterPressable).toBeDefined();
    expect(StyleSheet.flatten(taskFilterPressable.props.style({ pressed: false })).opacity).toBeUndefined();
    expect(StyleSheet.flatten(taskFilterPressable.props.style({ pressed: true })).opacity).toBe(
      HEADER_CAPSULE_ICON_PRESS_OPACITY,
    );
    expect(StyleSheet.flatten(taskFilterPressable.props.style({ pressed: true })).backgroundColor).toBeUndefined();
    act(() => {
      taskFilterPressable.props.onPress();
    });
    expect(findHostByTestId(tree, 'task-filter-sheet-open')).toHaveLength(1);

    act(() => {
      tree.unmount();
    });
  });

  test('iOS Pin 页：通过忠实 DraggableFlatList onScrollOffsetChange 与 pin-section-header-right 自身位置显隐并复用 MenuView', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
      });
      findHostByTestId(tree, 'pin-section-header')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 48 } },
      });
      findHostByTestId(tree, 'pin-section-header-right')[0].props.onLayout({
        nativeEvent: { layout: { x: 330, y: 4, width: 40, height: 36 } },
      });
    });
    // paddingTop = 112 + 6 = 118；原筛选按钮自身底边 = 118 + 0 + 4 + 36 = 158
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 45);
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 46);
    });
    const headerMenu = findHostByTestId(tree, 'today-header-filter-button')[0];
    expect(Array.isArray(headerMenu.props.actions)).toBe(true);

    act(() => {
      headerMenu.props.onPressAction({ nativeEvent: { event: 'include_collapsed' } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(1);
    expect(findHostByTestId(tree, 'pin-filter-clear-button')).toHaveLength(1);

    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 10);
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);

    act(() => {
      tree.unmount();
    });
  });

  test('Android：Pin 页用原生 ScrollView onScroll、任务页用 DraggableFlatList onScrollOffsetChange，双面板互不串台，无 Pin 页永不显示', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    const measureSpy = jest
      .spyOn(View.prototype as any, 'measureInWindow')
      .mockImplementation((cb: any) => cb(200, 52, 48, 48));

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });

    // Android 任务页 DraggableFlatList 同样只用 onScrollOffsetChange，不传失效 onScroll
    expect(typeof mockLastDraggableFlatListProps?.onScrollOffsetChange).toBe('function');
    expect(mockLastDraggableFlatListProps?.onScroll).toBeUndefined();

    // 1) Pin 页（原生 ScrollView）
    act(() => {
      findHostByTestId(tree, 'today-top-bar')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 112 } },
      });
      findHostByTestId(tree, 'pin-section-header')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 44 } },
      });
      findHostByTestId(tree, 'pin-section-header-right')[0].props.onLayout({
        nativeEvent: { layout: { x: 264, y: 2, width: 40, height: 38 } },
      });
    });

    // 未滚出时独立 ⋯ 圆钮不传 pressOpacity
    const standaloneHeaderRight = findHostByTestId(tree, 'today-header-right-actions')[0];
    expect(
      standaloneHeaderRight.findAll((n) => n.props?.pressOpacity !== undefined),
    ).toHaveLength(0);

    const pinScroll = findHostByTestId(tree, 'today-android-pins-scroll')[0];
    act(() => {
      pinScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 90 } } });
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);
    expect(findHostByTestId(tree, 'today-header-menu-button')).toHaveLength(1);
    const androidCapsule = findHostByTestId(tree, 'today-header-capsule')[0];
    const androidCapsuleStyle = StyleSheet.flatten(androidCapsule.props.style);
    expect(androidCapsuleStyle.borderRadius).toBe(24);
    expect(androidCapsuleStyle.overflow).toBe('hidden');
    expect(findHostByTestId(tree, 'today-header-right-actions')[0].children).toHaveLength(1);
    // Android 胶囊内两颗 AnimatedCircleButton（筛选 & ⋯）各自独立接线 pressOpacity=0.52
    const androidCapsuleBtns = androidCapsule.findAll(
      (n) => n.props?.pressOpacity === HEADER_CAPSULE_ICON_PRESS_OPACITY,
    );
    expect(androidCapsuleBtns.length).toBeGreaterThanOrEqual(2);

    // 点开同一份 Android pin-filter-menu-popover 并选中「包含折叠」
    const headerRight = findHostByTestId(tree, 'today-header-right-actions')[0];
    act(() => {
      headerRight.findAll((n) => typeof n.props?.onPress === 'function')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);
    act(() => {
      tree.root
        .findAll((n) => n.props?.testID === 'pin-filter-option-include-collapsed' && typeof n.props?.onPress === 'function')[0]
        .props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(1);

    // 胶囊右侧 ⋯ 菜单按钮点击仍能打开 Android header-menu-card
    const androidCapsulePressables = androidCapsule.findAll((n) => typeof n.props?.onPress === 'function');
    act(() => {
      androidCapsulePressables[androidCapsulePressables.length - 1].props.onPress();
    });
    expect(findHostByTestId(tree, 'header-menu-card')[0].props.pointerEvents).toBe('auto');

    // 滚回顶部 → 隐藏胶囊，回到单 ⋯ 按钮
    act(() => {
      pinScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    expect(findHostByTestId(tree, 'today-header-filter-clear-button')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);

    // 2) 切到 Android 任务页（忠实 DraggableFlatList onScrollOffsetChange）
    act(() => {
      findTab(tree, '任务').props.onPress();
    });
    act(() => {
      findHostByTestId(tree, 'today-task-section-row')[0].props.onLayout({
        nativeEvent: { layout: { x: 0, y: 16, width: 320, height: 44 } },
      });
      findHostByTestId(tree, 'today-task-section-actions')[0].props.onLayout({
        nativeEvent: { layout: { x: 220, y: 2, width: 84, height: 40 } },
      });
      findHostByTestId(tree, 'today-inline-task-filter-button')[0].props.onLayout({
        nativeEvent: { layout: { x: 44, y: 2, width: 40, height: 36 } },
      });
      scrollFlatListByTestId(tree, 'faithful-android-task-flatlist', 120);
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);

    // 切回 Pin 页（仍在顶部 scrollY=0）→ 立即隐藏
    act(() => {
      findTab(tree, '对话').props.onPress();
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    // 窄屏下标题容器具备 minWidth: 0 且单行尾部截断
    expect(StyleSheet.flatten(findHostByTestId(tree, 'today-top-bar-center')[0].props.style)).toMatchObject({
      flex: 1,
      minWidth: 0,
    });
    expect(findHostByTestId(tree, 'today-top-bar-title')[0].props.numberOfLines).toBe(1);
    expect(findHostByTestId(tree, 'today-top-bar-title')[0].props.ellipsizeMode).toBe('tail');

    act(() => {
      tree.unmount();
    });

    // 3) 无 Pin 页面：滚动永不显示顶栏筛选按钮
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

  test('平滑过渡：关闭动画结束前保持挂载但立即禁用触摸/无障碍、快速滚动反转取消关闭、reduceMotion 即时切换', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    mockIsIosLiquidGlass = true;
    mockReduceMotion = false;
    mockDeferWithTiming = true;
    mockPendingTimings = [];

    const setupIosTaskLayouts = (t: TestRenderer.ReactTestRenderer) => {
      act(() => {
        findHostByTestId(t, 'mock-native-tab-bar')[0].props.onChange('tasks');
      });
      act(() => {
        const rootSafeArea = t.root.findAll((n) => typeof n.props?.onLayout === 'function')[0];
        rootSafeArea.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 844 } } });
        findHostByTestId(t, 'today-top-bar')[0].props.onLayout({
          nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 112 } },
        });
        findHostByTestId(t, 'today-task-section-row')[0].props.onLayout({
          nativeEvent: { layout: { x: 0, y: 16, width: 390, height: 80 } },
        });
        findHostByTestId(t, 'today-task-section-actions')[0].props.onLayout({
          nativeEvent: { layout: { x: 280, y: 10, width: 92, height: 40 } },
        });
        findHostByTestId(t, 'today-inline-task-filter-button')[0].props.onLayout({
          nativeEvent: { layout: { x: 48, y: 4, width: 40, height: 36 } },
        });
      });
    };

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });
    setupIosTaskLayouts(tree);
    // 初始状态：未滚出时不挂载胶囊，也不触发筛选胶囊入场/退场动画（过滤掉切 Tab 本身的 160ms 动画）
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);
    expect(
      mockPendingTimings.filter((t) => t.config?.duration === 240 || t.config?.duration === 200),
    ).toHaveLength(0);
    mockPendingTimings = [];

    // 1) 滚出可视区 → 挂载平滑伸缩胶囊与槽位，发起 withTiming(1, duration=240)
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 180);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    const slotOpen = findHostByTestId(tree, 'today-header-filter-slot')[0];
    expect(slotOpen.props.pointerEvents).toBe('auto');
    expect(slotOpen.props.accessibilityElementsHidden).toBe(false);
    expect(slotOpen.props.importantForAccessibility).toBe('auto');
    expect(mockPendingTimings.some((t) => t.toValue === 1 && t.config?.duration === 240)).toBe(true);

    // 2) 滚回视野 → 关闭动画未完成前保持胶囊挂载，但立即禁用触摸与无障碍，避免误触与读屏幽灵焦点
    mockPendingTimings = [];
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 40);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    const slotClosing = findHostByTestId(tree, 'today-header-filter-slot')[0];
    expect(slotClosing.props.pointerEvents).toBe('none');
    expect(slotClosing.props.accessibilityElementsHidden).toBe(true);
    expect(slotClosing.props.importantForAccessibility).toBe('no-hide-descendants');
    const closeTiming = mockPendingTimings.find((t) => t.toValue === 0 && t.config?.duration === 200);
    expect(closeTiming).toBeDefined();

    // 3) 快速滚动反转（在关闭动画完成前再次滚出）→ 旧关闭回调即使迟到也不得卸载，触摸立刻恢复
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 190);
    });
    act(() => {
      closeTiming?.callback?.(true);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    expect(findHostByTestId(tree, 'today-header-filter-slot')[0].props.pointerEvents).toBe('auto');

    // 4) 再次滚回视野并完成关闭动画 → 动画结束后干净卸载胶囊并恢复单圆钮
    mockPendingTimings = [];
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 30);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    const finalCloseTiming = mockPendingTimings.find((t) => t.toValue === 0);
    act(() => {
      finalCloseTiming?.callback?.(true);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(0);

    // 5) 低动态偏好（reduceMotion=true）→ 无定时动画，显隐即时完成
    act(() => {
      tree.unmount();
    });
    mockReduceMotion = true;
    mockPendingTimings = [];
    act(() => {
      tree = TestRenderer.create(<TodayScreen />);
    });
    setupIosTaskLayouts(tree);
    mockPendingTimings = [];
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 180);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    expect(mockPendingTimings).toHaveLength(0);
    act(() => {
      scrollFlatListByTestId(tree, 'faithful-ios-flatlist', 20);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(0);
    expect(mockPendingTimings).toHaveLength(0);

    mockDeferWithTiming = false;
    mockReduceMotion = false;
    mockIsIosLiquidGlass = false;
    act(() => {
      tree.unmount();
    });
  });

  test('Android Pin 筛选 measureInWindow 异步竞态：滚回隐藏/切tab/切会话/卸载拦截晚到回调，快速重开不被旧回调覆盖，内联与正常点击完好', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    const pendingMeasures: Array<(x: number, y: number, w: number, h: number) => void> = [];
    const measureSpy = jest
      .spyOn(View.prototype as any, 'measureInWindow')
      .mockImplementation((cb: any) => {
        pendingMeasures.push(cb);
      });

    const mountAndroidPin = () => {
      let t!: TestRenderer.ReactTestRenderer;
      act(() => {
        t = TestRenderer.create(<TodayScreen />);
      });
      act(() => {
        const rootSafeArea = t.root.findAll((n) => typeof n.props?.onLayout === 'function')[0];
        rootSafeArea.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 640 } } });
        findHostByTestId(t, 'today-top-bar')[0].props.onLayout({
          nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 112 } },
        });
        findHostByTestId(t, 'pin-section-header')[0].props.onLayout({
          nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 44 } },
        });
        findHostByTestId(t, 'pin-section-header-right')[0].props.onLayout({
          nativeEvent: { layout: { x: 264, y: 2, width: 40, height: 38 } },
        });
      });
      return t;
    };

    const scrollPin = (t: TestRenderer.ReactTestRenderer, y: number) => {
      const pinScroll = findHostByTestId(t, 'today-android-pins-scroll')[0];
      pinScroll.props.onScroll({ nativeEvent: { contentOffset: { y } } });
    };

    const tapAndroidHeaderFilter = (t: TestRenderer.ReactTestRenderer) => {
      const headerRight = findHostByTestId(t, 'today-header-right-actions')[0];
      headerRight.findAll((n) => typeof n.props?.onPress === 'function')[0].props.onPress();
    };

    const tapAndroidInlinePinFilter = (t: TestRenderer.ReactTestRenderer) => {
      const inlineBtn = findHostByTestId(t, 'pin-section-header-right')[0].findAll(
        (n) => typeof n.props?.onPress === 'function',
      )[0];
      inlineBtn.props.onPress();
    };

    // 1) 点击顶栏 Pin 筛选图标后立刻滚回（含关闭动画尚未结束的中间态）→ 晚到 measureInWindow 不得弹出菜单
    mockDeferWithTiming = true;
    const tree = mountAndroidPin();
    act(() => {
      scrollPin(tree, 100);
    });
    expect(findHostByTestId(tree, 'today-header-filter-button')).toHaveLength(1);
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    expect(pendingMeasures).toHaveLength(1);
    const staleCbAfterScrollBack = pendingMeasures.shift()!;
    // 立刻滚回顶部（胶囊尚在关闭动画中未卸载，但顶栏筛选已失效）
    act(() => {
      scrollPin(tree, 0);
    });
    expect(findHostByTestId(tree, 'today-header-capsule')).toHaveLength(1);
    act(() => {
      staleCbAfterScrollBack(200, 52, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);

    // 结束关闭动画
    act(() => {
      mockPendingTimings.forEach((item) => item.callback?.(true));
      mockPendingTimings = [];
    });
    mockDeferWithTiming = false;

    // 2) 顶栏菜单已打开后滚回隐藏 → 自动关闭不再有效的菜单
    act(() => {
      scrollPin(tree, 100);
    });
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const openCb = pendingMeasures.shift()!;
    act(() => {
      openCb(200, 52, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);
    act(() => {
      scrollPin(tree, 0);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);

    // 3) 点击顶栏图标后立刻切到「任务」tab → 晚到回调不得弹出
    act(() => {
      scrollPin(tree, 100);
    });
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const staleCbAfterTab = pendingMeasures.shift()!;
    act(() => {
      findTab(tree, '任务').props.onPress();
    });
    act(() => {
      staleCbAfterTab(200, 52, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);

    // 切回对话 tab 并验证切会话/账号拦截晚到回调
    act(() => {
      findTab(tree, '对话').props.onPress();
    });
    act(() => {
      scrollPin(tree, 100);
    });
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const staleCbAfterSession = pendingMeasures.shift()!;
    mockSession = { user_id: 'u2', access_token: 'tok-2' };
    act(() => {
      tree.update(<TodayScreen />);
    });
    act(() => {
      staleCbAfterSession(200, 52, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);

    // 4) 快速滚回再重新出现并再次点击：旧回调无论先到还是晚到都不得覆盖新锚点
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const oldReqCb = pendingMeasures.shift()!;
    act(() => {
      scrollPin(tree, 0);
    });
    act(() => {
      scrollPin(tree, 110);
    });
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const newReqCb = pendingMeasures.shift()!;
    // 情况 A：旧回调先到达（在新回调之前）→ 仍保持关闭
    act(() => {
      oldReqCb(100, 40, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);
    // 新回调到达 → 正常打开且使用新锚点 (top = 60 + 48 + 6 = 114, right = max(12, 320 - (220 + 48)) = 52)
    act(() => {
      newReqCb(220, 60, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);
    expect(StyleSheet.flatten(findHostByTestId(tree, 'pin-filter-menu-popover')[0].props.style)).toMatchObject({
      top: 114,
      right: 52,
    });

    // 情况 B：再次连续两次点击，新回调先到、旧回调后到 → 旧回调绝不覆盖新锚点
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const firstTapCb = pendingMeasures.shift()!;
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const secondTapCb = pendingMeasures.shift()!;
    act(() => {
      secondTapCb(230, 70, 48, 48);
    });
    act(() => {
      firstTapCb(90, 20, 48, 48);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);
    expect(StyleSheet.flatten(findHostByTestId(tree, 'pin-filter-menu-popover')[0].props.style)).toMatchObject({
      top: 124,
      right: 42,
    });

    // 5) 保留内联筛选菜单与锚点正常行为：滚回顶部点击内联按钮 → 正常按内联锚点打开并可选择
    act(() => {
      scrollPin(tree, 0);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);
    act(() => {
      tapAndroidInlinePinFilter(tree);
    });
    const inlineCb = pendingMeasures.shift()!;
    act(() => {
      inlineCb(260, 140, 40, 38);
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(1);
    expect(StyleSheet.flatten(findHostByTestId(tree, 'pin-filter-menu-popover')[0].props.style)).toMatchObject({
      top: 184,
      right: 20,
    });
    act(() => {
      tree.root
        .findAll(
          (n) => n.props?.testID === 'pin-filter-option-normal' && typeof n.props?.onPress === 'function',
        )[0]
        .props.onPress();
    });
    expect(findHostByTestId(tree, 'pin-filter-menu-popover')).toHaveLength(0);

    // 6) 卸载后晚到 measureInWindow 回调静默忽略，无异常
    act(() => {
      scrollPin(tree, 100);
    });
    act(() => {
      tapAndroidHeaderFilter(tree);
    });
    const unmountCb = pendingMeasures.shift()!;
    act(() => {
      tree.unmount();
    });
    expect(() => {
      act(() => {
        unmountCb(200, 52, 48, 48);
      });
    }).not.toThrow();

    measureSpy.mockRestore();
  });
});
