import React from 'react';
import { Platform, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { AnimatedCircleButton } from '../src/components/AnimatedCircleButton';
import { Fab } from '../src/components/Fab';
import { NativeTabBar } from '../src/components/NativeTabBar';
import { TodayScreen } from '../src/screens/TodayScreen';

let mockIsIosLiquidGlass = false;
let mockReduceMotion = false;
let mockIsDark = false;
let mockDraggableMounts = 0;
let mockDraggableUnmounts = 0;
let mockPinnedSectionMounts = 0;
let mockTaskRowMounts = 0;
let mockTaskRowUnmounts = 0;
const mockWithSpring = jest.fn((value: unknown, ..._rest: unknown[]) => value);
const mockWithTiming = jest.fn((value: unknown, ..._rest: unknown[]) => value);
const mockCancelAnimation = jest.fn();
const mockSetMenuOpen = jest.fn();

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 24, bottom: 24 }),
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: require('react-native').View,
  useKeyboardHandler: jest.fn(),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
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
    withSpring: (value: unknown, ...rest: unknown[]) => mockWithSpring(value, ...rest),
    useReducedMotion: () => mockReduceMotion,
    cancelAnimation: (...args: unknown[]) => mockCancelAnimation(...args),
    withTiming: (value: unknown, ...rest: unknown[]) => mockWithTiming(value, ...rest),
    withDelay: (_delay: number, value: number) => value,
    runOnJS: (fn: () => void) => fn,
    runOnUI: (fn: () => void) => fn,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('@react-native-menu/menu', () => ({ MenuView: require('react-native').View }));
jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  return ReactLib.forwardRef(function MockDraggableList(
    { data = [], renderItem, ListHeaderComponent, ListFooterComponent, ListEmptyComponent }: any,
    _ref: unknown,
  ) {
    ReactLib.useEffect(() => {
      mockDraggableMounts += 1;
      return () => {
        mockDraggableUnmounts += 1;
      };
    }, []);
    return ReactLib.createElement(
      ReactLib.Fragment,
      null,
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
  const todayDate = new Date(2026, 11, 7);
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
      isAheadOfToday: false,
      cancelAheadOfToday: jest.fn(),
    }),
  };
});
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: mockIsDark ? appColors.darkColors : appColors.lightColors, isDark: mockIsDark };
  },
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }),
}));
jest.mock('../src/context/ConversationContext', () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `c-${i}`,
    title: `Conv ${i}`,
    updated_at: '2026-12-07T12:00:00Z',
  }));
  const archivedIds = new Set<string>();
  return {
    useConversations: () => rows,
    useSearchIndex: () => ({ rows, ensureFresh: jest.fn(), progress: null, dirty: false, error: null }),
    useConversationArchiveState: () => ({ archivedIds, archiveSupported: true }),
    useConversationPaging: () => ({}),
    useUnreadConvMap: () => ({}),
    useConversationsStatus: () => ({ pending: false, error: null }),
    useConversationActions: () => ({ refreshConversations: jest.fn() }),
    useRowTapGuard: () => ({
      setMenuOpen: (...args: unknown[]) => mockSetMenuOpen(...args),
      isRowTapSuppressed: () => false,
    }),
  };
});
jest.mock('../src/hooks/useConversationListMenu', () => {
  const pins = Array.from({ length: 8 }, (_, i) => ({
    id: `pin-${i}`,
    title: `Pin ${i}`,
    updated_at: '2026-12-07T12:00:00Z',
  }));
  const pinIds = pins.map((p) => p.id);
  const collapsedPinIds: string[] = [];
  return {
    useConversationListMenu: () => ({
      allPinnedConversations: pins,
      pinIds,
      collapsedPinIds,
      reorderPinnedConversation: jest.fn(),
      onMenuItemOpen: jest.fn(),
      buildMenuItemData: (c: unknown) => c,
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
  };
});
jest.mock('../src/components/SwipeableConversationRow', () => {
  const controller = {
    closeOpenRow: jest.fn(),
    handleOutsideTouchStart: jest.fn(),
    isTapSuppressed: () => false,
  };
  return {
    ConversationSwipeProvider: ({ children }: any) => children ?? null,
    useConversationSwipeController: () => controller,
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const controller = { dismissMenu: jest.fn(), isTapSuppressed: () => false };
  const PinnedConversationsSection = ReactLib.memo(function MockPinned({ items }: any) {
    ReactLib.useEffect(() => {
      mockPinnedSectionMounts += 1;
    }, []);
    return ReactLib.createElement(
      ReactLib.Fragment,
      null,
      items.map((it: any) => ReactLib.createElement(require('react-native').View, { key: it.id })),
    );
  });
  return {
    PinnedConversationMenuHost: () => null,
    PinnedConversationsSection,
    NormalConversationMenuRow: () => null,
    usePinnedConversationsController: () => controller,
  };
});
jest.mock('../src/components/AnimatedCircleButton', () => ({
  AnimatedCircleButton: (props: any) =>
    require('react').createElement(require('react-native').View, props, props.children),
  get IS_IOS_LIQUID_GLASS() {
    return mockIsIosLiquidGlass;
  },
}));
jest.mock('../src/components/Fab', () => ({
  Fab: (props: any) => require('react').createElement(require('react-native').View, props),
}));
jest.mock('../src/components/NativeTabBar', () => ({
  NativeTabBar: (props: any) => require('react').createElement(require('react-native').View, props),
}));
jest.mock('../src/components/BouncyGlassCard', () => ({
  BouncyGlassCard: require('react-native').View,
}));
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/TaskRow', () => {
  const ReactLib = require('react');
  const TaskRow = ReactLib.memo(function MockTaskRow() {
    ReactLib.useEffect(() => {
      mockTaskRowMounts += 1;
      return () => {
        mockTaskRowUnmounts += 1;
      };
    }, []);
    return ReactLib.createElement(require('react-native').View);
  });
  return { TaskRow };
});
jest.mock('../src/components/TaskFilterSheet', () => ({ TaskFilterSheet: () => null }));
jest.mock('../src/components/ProjectSelectSheet', () => ({ ProjectSelectSheet: () => null }));
jest.mock('../src/components/CreateTaskRegionSheet', () => ({ CreateTaskRegionSheet: () => null }));
jest.mock('../src/components/ConversationDeleteModal', () => ({ ConversationDeleteModal: () => null }));
jest.mock('../src/components/ConversationRenameModal', () => ({ ConversationRenameModal: () => null }));
jest.mock('../src/components/Skeleton', () => ({
  ConversationListSkeleton: () => null,
  TaskListSkeleton: () => null,
}));
jest.mock('../src/screens/shell/HamburgerButton', () => ({ HamburgerButton: () => null }));
jest.mock('../src/audio/ttsRealtime', () => ({
  useTtsDeviceEnabled: () => false,
  setTtsDeviceEnabled: jest.fn(),
}));
jest.mock('../src/audio/confirmEnableBroadcastMode', () => ({
  confirmEnableBroadcastMode: jest.fn(),
}));

const originalPlatformOS = Platform.OS;

function setPlatformOS(os: 'ios' | 'android') {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

function findHostByTestID(root: TestRenderer.ReactTestInstance, testID: string) {
  return root.findAllByProps({ testID }).find((n) => n.props.style != null) ?? null;
}

describe('TodayScreen FAB tab collapse & Android perf optimizations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReduceMotion = false;
    mockIsDark = false;
    mockDraggableMounts = 0;
    mockDraggableUnmounts = 0;
    mockPinnedSectionMounts = 0;
    mockTaskRowMounts = 0;
    mockTaskRowUnmounts = 0;
  });

  afterEach(() => {
    setPlatformOS(originalPlatformOS as 'ios' | 'android');
  });

  it('iOS 26+: collapses NativeTabBar to active business tab capsule when + menu opens, expands on dismiss/action, and leaves ··· menu unaffected', () => {
    setPlatformOS('ios');
    mockIsIosLiquidGlass = true;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    const nativeTabBar = () => renderer.root.findByType(NativeTabBar);
    const tabsWrap = () => findHostByTestID(renderer.root, 'today-native-tabs-wrap')!;
    const createFab = () =>
      renderer.root.findAllByType(Fab).find((n) => Array.isArray(n.props.menuActions))!;
    const headerBtn = () =>
      renderer.root.findAllByType(AnimatedCircleButton).find((n) => Array.isArray(n.props.menuActions))!;

    // Initially expanded with 3 items [对话, 任务, 搜索]
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['conversations', 'tasks', 'search']);
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(280);

    // Top-right ··· menu must NOT collapse the bottom tabs
    act(() => headerBtn().props.onMenuWillShow());
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['conversations', 'tasks', 'search']);
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(280);
    act(() => headerBtn().props.onMenuDidDismiss());

    // Bottom + FAB open collapses NativeTabBar to ONLY current active business tab ('conversations') + mounts backdrop
    act(() => createFab().props.onMenuWillShow());
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['conversations']);
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(128);
    expect(findHostByTestID(renderer.root, 'today-native-menu-backdrop')).toBeTruthy();
    expect(mockWithSpring).toHaveBeenCalled();

    // Outside dismiss expands back to 3 items and clears backdrop on touch release
    const backdrop = findHostByTestID(renderer.root, 'today-native-menu-backdrop')!;
    act(() => createFab().props.onMenuDidDismiss());
    act(() => backdrop.props.onResponderRelease());
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['conversations', 'tasks', 'search']);
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(280);
    expect(findHostByTestID(renderer.root, 'today-native-menu-backdrop')).toBeNull();

    // Switch to 'tasks', open + FAB -> collapses to ONLY ['tasks'], then picking action expands back
    act(() => nativeTabBar().props.onChange('tasks'));
    act(() => createFab().props.onMenuWillShow());
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['tasks']);
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(128);

    act(() => createFab().props.onMenuAction('newTask'));
    expect(nativeTabBar().props.items.map((i: any) => i.key)).toEqual(['conversations', 'tasks', 'search']);
    expect(nativeTabBar().props.selectedKey).toBe('tasks');
    expect(StyleSheet.flatten(tabsWrap().props.style).width).toBe(280);

    act(() => renderer.unmount());
  });

  it('respects Reduce Motion when collapsing/expanding bottom tabs', () => {
    setPlatformOS('ios');
    mockIsIosLiquidGlass = true;
    mockReduceMotion = true;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    const createFab = renderer.root.findAllByType(Fab).find((n) => Array.isArray(n.props.menuActions))!;
    mockWithSpring.mockClear();

    act(() => createFab.props.onMenuWillShow());
    expect(mockWithSpring).not.toHaveBeenCalled();
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-native-tabs-wrap')!.props.style).width).toBe(128);

    act(() => createFab.props.onMenuDidDismiss());
    expect(mockWithSpring).not.toHaveBeenCalled();
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-native-tabs-wrap')!.props.style).width).toBe(280);

    act(() => renderer.unmount());
  });

  it('Android: keeps both panes & all TaskRows mounted across tab switches, restores HEAD in-place FAB menu, and uses GPU-only inner slot motion without flex relayout', () => {
    setPlatformOS('android');
    mockIsIosLiquidGlass = false;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    // Reset mount counters after initial mount
    mockDraggableMounts = 0;
    mockDraggableUnmounts = 0;
    mockPinnedSectionMounts = 0;
    mockTaskRowMounts = 0;
    mockTaskRowUnmounts = 0;

    const findTab = (label: string) =>
      renderer.root.findAllByProps({ label }).find((n) => typeof n.props.onPress === 'function')!;

    // Verify Android light-gray selected pill colors aligned with iOS
    const convTab = findTab('对话');
    expect(convTab.props.activeBg).toBe('#ebebee');
    expect(convTab.props.activeFg).toBe('#3a3a3c');
    expect(convTab.props.hideActiveBg).toBe(true);

    // Permanently-mounted create & header menu cards + backdrops exist before first tap (zero conditional mount jank)
    const createCardClosed = findHostByTestID(renderer.root, 'create-menu-card')!;
    const headerCardClosed = findHostByTestID(renderer.root, 'header-menu-card')!;
    const createBackdropClosed = findHostByTestID(renderer.root, 'create-menu-backdrop')!;
    const headerBackdropClosed = findHostByTestID(renderer.root, 'header-menu-backdrop')!;
    expect(createCardClosed.props.pointerEvents).toBe('none');
    expect(StyleSheet.flatten(createCardClosed.props.style).opacity).toBe(0);
    expect(headerCardClosed.props.pointerEvents).toBe('none');
    expect(StyleSheet.flatten(headerCardClosed.props.style).opacity).toBe(0);
    expect(createBackdropClosed.props.pointerEvents).toBe('none');
    expect(headerBackdropClosed.props.pointerEvents).toBe('none');

    // Verify HEAD in-place FAB menu design: sits directly over the FAB (bottom = max(24, 12) + 4 = 28, NOT +66!),
    // rounded to match FAB, transformOrigin anchored at right bottom
    const createCardFlat = StyleSheet.flatten(createCardClosed.props.style);
    expect(createCardFlat.bottom).toBe(28);
    expect(createCardFlat.borderRadius).toBe(26);
    expect(createCardFlat.minWidth).toBe(240);
    expect(createCardFlat.transformOrigin).toBe('right bottom');

    // Repeated tab switches must NOT unmount/remount DraggableFlatList, PinnedConversationsSection, OR any TaskRow!
    act(() => findTab('任务').props.onPress());
    act(() => findTab('对话').props.onPress());
    act(() => findTab('任务').props.onPress());
    expect(mockDraggableMounts).toBe(0);
    expect(mockDraggableUnmounts).toBe(0);
    expect(mockPinnedSectionMounts).toBe(0);
    expect(mockTaskRowMounts).toBe(0);
    expect(mockTaskRowUnmounts).toBe(0);

    // Active sliding pill moved via GPU translateX to Tasks slot (slotWidth = 242 / 3)
    const slotWidth = (250 - 8) / 3;
    const pillOnTasks = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-fallback-active-pill')!.props.style);
    expect((pillOnTasks.transform as Array<Record<string, number>>)[0].translateX).toBeCloseTo(slotWidth, 2);
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-android-tasks-pane')!.props.style).opacity).toBe(1);
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-android-pins-pane')!.props.style).opacity).toBe(0);

    // Open Android + FAB: menu card grows over FAB, FAB itself fades/shrinks out, bottomTabs collapses with fixed-width GPU slots (ZERO flex animation!)
    const createFab = renderer.root.findAllByType(Fab).find((n) => n.props.ionicon === 'add')!;
    act(() => createFab.props.onPress());

    const fallbackTabs = findHostByTestID(renderer.root, 'today-fallback-tabs')!;
    const convSlotStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-tab-slot-conversations')!.props.style);
    const taskSlotStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-tab-slot-tasks')!.props.style);
    const searchSlotStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-tab-slot-search')!.props.style);
    const collapsedPillStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-fallback-active-pill')!.props.style);
    const fabWrapStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-android-fab-wrap')!.props.style);

    expect(StyleSheet.flatten(fallbackTabs.props.style).width).toBeCloseTo(slotWidth + 8, 2);
    expect(convSlotStyle.flex).toBeUndefined();
    expect(taskSlotStyle.flex).toBeUndefined();
    expect(searchSlotStyle.flex).toBeUndefined();
    expect(convSlotStyle.width).toBeCloseTo(slotWidth, 2);
    expect(taskSlotStyle.width).toBeCloseTo(slotWidth, 2);
    expect(taskSlotStyle.opacity).toBe(1);
    expect((taskSlotStyle.transform as Array<Record<string, number>>)[0].translateX).toBeCloseTo(-slotWidth, 2);
    expect((collapsedPillStyle.transform as Array<Record<string, number>>)[0].translateX).toBeCloseTo(0, 2);
    expect(convSlotStyle.opacity).toBe(0);
    expect(searchSlotStyle.opacity).toBe(0);
    expect(fabWrapStyle.opacity).toBe(0);
    expect((fabWrapStyle.transform as Array<Record<string, number>>)[0].scale).toBeCloseTo(0.8, 2);
    expect(findHostByTestID(renderer.root, 'create-menu-card')!.props.pointerEvents).toBe('auto');
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'create-menu-card')!.props.style).opacity).toBe(1);
    expect(findHostByTestID(renderer.root, 'create-menu-backdrop')!.props.pointerEvents).toBe('auto');

    // Outside tap on create-menu-backdrop closes popover, restores FAB, and expands bottomTabs back to 250
    const backdrop = findHostByTestID(renderer.root, 'create-menu-backdrop')!;
    act(() => backdrop.props.onResponderRelease());
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-fallback-tabs')!.props.style).width).toBe(250);
    expect(StyleSheet.flatten(findHostByTestID(renderer.root, 'today-android-fab-wrap')!.props.style).opacity).toBe(1);
    expect(findHostByTestID(renderer.root, 'create-menu-card')!.props.pointerEvents).toBe('none');
    expect(findHostByTestID(renderer.root, 'create-menu-backdrop')!.props.pointerEvents).toBe('none');

    act(() => renderer.unmount());
  });

  it('Android dark mode & Reduce Motion: adapts active pill/menu surface, keeps non-overlapping Pixel 6 geometry, and skips timing when reduced motion is enabled', () => {
    setPlatformOS('android');
    mockIsIosLiquidGlass = false;
    mockIsDark = true;
    mockReduceMotion = true;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    const pillStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-fallback-active-pill')!.props.style);
    const createCardStyle = StyleSheet.flatten(findHostByTestID(renderer.root, 'create-menu-card')!.props.style);
    const darkColors = require('../src/theme/appColors').darkColors;

    expect(pillStyle.backgroundColor).toBe('#323236');
    expect(createCardStyle.backgroundColor).toBe(darkColors.surface);

    const createFab = renderer.root.findAllByType(Fab).find((n) => n.props.ionicon === 'add')!;
    mockWithTiming.mockClear();
    mockWithSpring.mockClear();
    act(() => createFab.props.onPress());

    expect(mockWithTiming).not.toHaveBeenCalled();
    expect(mockWithSpring).not.toHaveBeenCalled();

    const collapsedWidth = StyleSheet.flatten(findHostByTestID(renderer.root, 'today-fallback-tabs')!.props.style).width as number;
    const menuRight = createCardStyle.right as number;
    const menuMinWidth = createCardStyle.minWidth as number;
    // On Pixel 6 logical width (~411.4dp): left capsule ends at 12 + collapsedWidth (~100.7dp),
    // while in-place menu card starts at 411.4 - right - minWidth (~145.4dp) -> clean positive gap.
    const pixel6WidthDp = 411.4;
    const leftCapsuleRightEdge = 12 + collapsedWidth;
    const rightMenuLeftEdge = pixel6WidthDp - menuRight - menuMinWidth;
    expect(rightMenuLeftEdge - leftCapsuleRightEdge).toBeGreaterThan(30);

    act(() => renderer.unmount());
  });
});
