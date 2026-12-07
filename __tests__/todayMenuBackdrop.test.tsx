import React from 'react';
import { BackHandler, Platform, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { MenuView } from '@react-native-menu/menu';
import {
  MenuDismissBackdrop,
  useNativeMenuBackdrop,
  type NativeMenuBackdropController,
} from '../src/components/NativeMenuBackdrop';
import { AnimatedCircleButton } from '../src/components/AnimatedCircleButton';
import { HeaderCircleButton } from '../src/components/HeaderCircleButton';
import { Fab } from '../src/components/Fab';
import { TodayScreen } from '../src/screens/TodayScreen';
import { AllConversationsScreen } from '../src/screens/AllConversationsScreen';

const mockSetMenuOpen = jest.fn();
const mockCloseOpenRow = jest.fn();
const mockDismissPinMenu = jest.fn();
const mockNavigate = jest.fn();
const mockCreateConversation = jest.fn().mockResolvedValue({ id: 'new-conv-1' });
const mockRefreshConversations = jest.fn();
let mockFocusEffectCallback: (() => (() => void) | void) | null = null;
let mockIsIosLiquidGlass = true;

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
  useFocusEffect: (cb: () => (() => void) | void) => {
    mockFocusEffectCallback = cb;
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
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
    interpolate: (v: number) => v,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedScrollHandler: (handler: unknown) => handler,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    withSpring: (value: unknown) => value,
    useReducedMotion: () => false,
    cancelAnimation: jest.fn(),
    withTiming: (value: number) => value,
    withDelay: (_delay: number, value: number) => value,
    runOnJS: (fn: () => void) => fn,
    runOnUI: (fn: () => void) => fn,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('@react-native-menu/menu', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    MenuView: function MockMenuView(props: Record<string, unknown>) {
      return ReactLib.createElement(View, props, props.children);
    },
  };
});
jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  return ReactLib.forwardRef(function MockList(
    { ListHeaderComponent, ListFooterComponent }: { ListHeaderComponent?: React.ReactNode; ListFooterComponent?: React.ReactNode },
    _ref: unknown,
  ) {
    return ReactLib.createElement(ReactLib.Fragment, null, ListHeaderComponent, ListFooterComponent);
  });
});
jest.mock('../src/api', () => ({
  createConversation: (...args: unknown[]) => mockCreateConversation(...args),
}));
jest.mock('../src/context/SessionContext', () => {
  const session = { user_id: 'u1', token: 't1', apiBaseUrl: 'https://example.test' };
  return { useSession: () => ({ session }) };
});
jest.mock('../src/context/TaskContext', () => {
  const tasks = [{ id: 't1', title: 'Task 1', doing: true, done: false, project_id: 'p1' }];
  const projects = [{ id: 'p1', name: 'FlopsMobile' }];
  const todayDate = new Date(2026, 11, 6);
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
  useAppTheme: () => ({ colors: require('../src/theme/appColors').lightColors, isDark: false }),
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }),
}));
jest.mock('../src/context/ConversationContext', () => {
  const rows = [{ id: 'conv-1', title: '架构复盘', updated_at: '2026-12-06T12:00:00Z' }];
  const archivedIds = new Set<string>();
  const unreadMap: Record<string, boolean> = {};
  return {
    useConversations: () => rows,
    useSearchIndex: () => ({
      rows,
      ensureFresh: jest.fn(),
      progress: null,
      dirty: false,
      error: null,
    }),
    useConversationArchiveState: () => ({ archivedIds, archiveSupported: true }),
    useConversationPaging: () => ({ hasMore: false, loadMore: jest.fn(), loadingMore: false }),
    useUnreadConvMap: () => unreadMap,
    useConversationsStatus: () => ({ pending: false, error: null }),
    useConversationActions: () => ({ refreshConversations: mockRefreshConversations }),
    useRowTapGuard: () => ({
      setMenuOpen: (...args: unknown[]) => mockSetMenuOpen(...args),
      isRowTapSuppressed: () => false,
    }),
  };
});
jest.mock('../src/hooks/useConversationListMenu', () => {
  const pins = [{ id: 'pin-1', title: '置顶对话', updated_at: '2026-12-06T12:00:00Z' }];
  return {
    useConversationListMenu: () => ({
      allPinnedConversations: pins,
      pinIds: ['pin-1'],
      collapsedPinIds: [],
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
    closeOpenRow: (...args: unknown[]) => mockCloseOpenRow(...args),
    handleOutsideTouchStart: jest.fn(),
    isTapSuppressed: () => false,
  };
  return {
    ConversationSwipeProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
    useConversationSwipeController: () => controller,
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const controller = {
    dismissMenu: (...args: unknown[]) => mockDismissPinMenu(...args),
    isTapSuppressed: () => false,
  };
  return {
    PinnedConversationMenuHost: () => null,
    PinnedConversationsSection: ({ headerRight }: { headerRight?: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, headerRight ?? null),
    NormalConversationMenuRow: () => null,
    usePinnedConversationsController: () => controller,
  };
});
jest.mock('../src/components/AnimatedCircleButton', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    AnimatedCircleButton: function MockAnimatedCircleButton(props: Record<string, unknown>) {
      return ReactLib.createElement(View, props, props.children);
    },
    get IS_IOS_LIQUID_GLASS() {
      return mockIsIosLiquidGlass;
    },
  };
});
jest.mock('../src/components/Fab', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    Fab: function MockFab(props: Record<string, unknown>) {
      return ReactLib.createElement(View, props);
    },
  };
});
jest.mock('../src/components/NativeTabBar', () => ({ NativeTabBar: () => null }));
jest.mock('../src/components/BouncyGlassCard', () => ({
  BouncyGlassCard: require('react-native').View,
}));
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/TaskRow', () => ({ TaskRow: () => null }));
jest.mock('../src/components/TaskFilterSheet', () => ({ TaskFilterSheet: () => null }));
jest.mock('../src/components/ProjectSelectSheet', () => ({ ProjectSelectSheet: () => null }));
jest.mock('../src/components/CreateTaskRegionSheet', () => ({ CreateTaskRegionSheet: () => null }));
jest.mock('../src/components/ArchivedConversationsModal', () => ({
  ArchivedConversationsModal: () => null,
}));
jest.mock('../src/components/ConversationDeleteModal', () => ({
  ConversationDeleteModal: () => null,
}));
jest.mock('../src/components/ConversationRenameModal', () => ({
  ConversationRenameModal: () => null,
}));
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

function findHostBackdrop(root: TestRenderer.ReactTestInstance, testID: string) {
  return root.findAllByProps({ testID }).find((n) => n.props.style != null) ?? null;
}

describe('useNativeMenuBackdrop & MenuDismissBackdrop', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    setPlatformOS('ios');
    mockIsIosLiquidGlass = true;
  });

  afterEach(() => {
    jest.useRealTimers();
    setPlatformOS(originalPlatformOS as 'ios' | 'android');
  });

  function createHarness(onOpenChange?: (open: boolean) => void) {
    let latest!: NativeMenuBackdropController;
    function Harness() {
      latest = useNativeMenuBackdrop({ onOpenChange });
      return (
        <MenuDismissBackdrop
          testID="native-backdrop"
          mode="native-menu"
          visible={latest.backdropActive}
          onTouchEnd={latest.onBackdropTouchEnd}
        />
      );
    }
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<Harness />);
    });
    return {
      get controller() {
        return latest;
      },
      renderer,
    };
  }

  it('mounts fullscreen responder backdrop on open, swallows outside touch, and clears immediately on release (Order A: iOS 26 swizzle)', () => {
    const onOpenChange = jest.fn();
    const harness = createHarness(onOpenChange);

    expect(findHostBackdrop(harness.renderer.root, 'native-backdrop')).toBeNull();

    act(() => harness.controller.onNativeMenuOpen());
    expect(onOpenChange).toHaveBeenCalledWith(true);

    const backdrop = findHostBackdrop(harness.renderer.root, 'native-backdrop')!;
    const flatStyle = StyleSheet.flatten(backdrop.props.style);
    expect(flatStyle.backgroundColor).toBe('rgba(0,0,0,0.001)');
    expect(flatStyle.zIndex).toBe(9000);
    expect(flatStyle.elevation).toBe(9000);
    expect(backdrop.props.onStartShouldSetResponder()).toBe(true);
    expect(backdrop.props.onMoveShouldSetResponder()).toBe(true);
    expect(backdrop.props.onResponderTerminationRequest()).toBe(false);
    expect(backdrop.props.accessible).toBe(false);
    expect(backdrop.props.importantForAccessibility).toBe('no');

    // iOS 26 bb_swizzledSendEvent emits onMenuDidDismiss on touch-down; backdrop stays alive until touch ends
    act(() => harness.controller.onNativeMenuClose());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(harness.controller.backdropActive).toBe(true);

    // Finger lifts on backdrop -> consumed outside tap finished -> backdrop clears IMMEDIATELY (zero dead zone)
    act(() => backdrop.props.onResponderRelease());
    expect(harness.controller.backdropActive).toBe(false);
    expect(findHostBackdrop(harness.renderer.root, 'native-backdrop')).toBeNull();

    act(() => harness.renderer.unmount());
  });

  it('clears immediately when touch releases slightly before onCloseMenu (Order B: iOS < 26 MenuView)', () => {
    const harness = createHarness();

    act(() => harness.controller.onNativeMenuOpen());
    const backdrop = findHostBackdrop(harness.renderer.root, 'native-backdrop')!;

    // Touch finishes on backdrop first, then MenuView emits onCloseMenu 40ms later
    act(() => backdrop.props.onResponderRelease());
    expect(harness.controller.backdropActive).toBe(true);
    act(() => {
      jest.advanceTimersByTime(40);
      harness.controller.onNativeMenuClose();
    });
    expect(harness.controller.backdropActive).toBe(false);

    act(() => harness.renderer.unmount());
  });

  it('clears immediately with zero lag when a menu item is selected (consumeNativeMenuAction)', () => {
    const onOpenChange = jest.fn();
    const harness = createHarness(onOpenChange);

    act(() => harness.controller.onNativeMenuOpen());
    act(() => harness.controller.onNativeMenuClose());
    expect(harness.controller.backdropActive).toBe(true);

    act(() => harness.controller.consumeNativeMenuAction());
    expect(harness.controller.backdropActive).toBe(false);

    act(() => harness.renderer.unmount());
  });

  it('auto-clears via 250ms fallback timer on non-touch dismiss and cancels stale timer on rapid reopen', () => {
    const harness = createHarness();

    act(() => harness.controller.onNativeMenuOpen());
    act(() => harness.controller.onNativeMenuClose());
    expect(harness.controller.backdropActive).toBe(true);

    // Rapid reopen after 100ms must cancel the old timer
    act(() => {
      jest.advanceTimersByTime(100);
      harness.controller.onNativeMenuOpen();
    });
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(harness.controller.backdropActive).toBe(true);

    // Now dismiss without touching backdrop -> fallback timer clears after 250ms
    act(() => harness.controller.onNativeMenuClose());
    act(() => {
      jest.advanceTimersByTime(249);
    });
    expect(harness.controller.backdropActive).toBe(true);
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(harness.controller.backdropActive).toBe(false);

    act(() => harness.renderer.unmount());
  });

  it('resets onOpenChange(false) when unmounted while open', () => {
    const onOpenChange = jest.fn();
    const harness = createHarness(onOpenChange);

    act(() => harness.controller.onNativeMenuOpen());
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    act(() => harness.renderer.unmount());
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('renders accessible Android/fallback popover backdrop with non-transparent hit color and dismisses on release', () => {
    const onDismiss = jest.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <MenuDismissBackdrop
          testID="popover-backdrop"
          mode="popover"
          visible
          accessibilityLabel="关闭今日菜单"
          onDismiss={onDismiss}
        />,
      );
    });

    const node = renderer.root.findAllByProps({ testID: 'popover-backdrop' }).find((n) => n.props.style != null)!;
    const flatStyle = StyleSheet.flatten(node.props.style);
    expect(flatStyle.backgroundColor).toBe('rgba(0,0,0,0.001)');
    expect(node.props.accessible).toBe(true);
    expect(node.props.accessibilityRole).toBe('button');
    expect(node.props.accessibilityLabel).toBe('关闭今日菜单');
    expect(node.props.onStartShouldSetResponder()).toBe(true);
    expect(node.props.onMoveShouldSetResponder()).toBe(true);
    expect(node.props.onResponderTerminationRequest()).toBe(false);

    act(() => node.props.onResponderRelease());
    expect(onDismiss).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
  });
});

describe('HeaderCircleButton native menu callback forwarding', () => {
  it('forwards onMenuWillShow and onMenuDidDismiss to AnimatedCircleButton', () => {
    const onMenuAction = jest.fn();
    const onMenuWillShow = jest.fn();
    const onMenuDidDismiss = jest.fn();
    const actions = [{ id: 'reload', title: '刷新文档', image: 'arrow.clockwise' }];

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <HeaderCircleButton
          ionicon="ellipsis-horizontal"
          sfSymbol="ellipsis"
          menuActions={actions}
          onMenuAction={onMenuAction}
          onMenuWillShow={onMenuWillShow}
          onMenuDidDismiss={onMenuDidDismiss}
        />,
      );
    });

    const btn = renderer.root.findByType(AnimatedCircleButton);
    expect(btn.props.menuActions).toBe(actions);
    expect(btn.props.onMenuAction).toBe(onMenuAction);
    expect(btn.props.onMenuWillShow).toBe(onMenuWillShow);
    expect(btn.props.onMenuDidDismiss).toBe(onMenuDidDismiss);

    act(() => renderer.unmount());
  });
});

describe('TodayScreen and AllConversationsScreen menu outside-tap guards', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockFocusEffectCallback = null;
    setPlatformOS('ios');
    mockIsIosLiquidGlass = true;
  });

  afterEach(() => {
    jest.useRealTimers();
    setPlatformOS(originalPlatformOS as 'ios' | 'android');
  });

  it('guards TodayScreen iOS 26 header ···, bottom + FAB, and Pin filter native menus', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    const headerBtn = renderer.root
      .findAllByType(AnimatedCircleButton)
      .find((node) => Array.isArray(node.props.menuActions) && node.props.menuActions.length > 0)!;
    const fab = renderer.root
      .findAllByType(Fab)
      .find((node) => Array.isArray(node.props.menuActions) && node.props.menuActions.length > 0)!;
    const pinFilterMenu = renderer.root
      .findAllByType(MenuView)
      .find((node) => node.props.testID === 'pin-filter-menu-button')!;

    expect(headerBtn.props.onMenuWillShow).toBeDefined();
    expect(headerBtn.props.onMenuDidDismiss).toBeDefined();
    expect(fab.props.onMenuWillShow).toBeDefined();
    expect(fab.props.onMenuDidDismiss).toBeDefined();

    // 1. Header ··· menu open -> mounts fullscreen backdrop + closes swipe/pin menus + sets row tap guard
    act(() => headerBtn.props.onMenuWillShow());
    expect(mockCloseOpenRow).toHaveBeenCalled();
    expect(mockDismissPinMenu).toHaveBeenCalled();
    expect(mockSetMenuOpen).toHaveBeenCalledWith(true);
    const headerBackdrop = findHostBackdrop(renderer.root, 'today-native-menu-backdrop')!;
    expect(headerBackdrop).toBeTruthy();

    // Outside tap dismisses ··· and releases backdrop immediately on touch end
    act(() => headerBtn.props.onMenuDidDismiss());
    act(() => headerBackdrop.props.onResponderRelease());
    expect(findHostBackdrop(renderer.root, 'today-native-menu-backdrop')).toBeNull();

    // 2. Bottom + FAB menu open -> mounts fullscreen backdrop; picking action clears immediately
    act(() => fab.props.onMenuWillShow());
    expect(findHostBackdrop(renderer.root, 'today-native-menu-backdrop')).toBeTruthy();
    act(() => fab.props.onMenuAction('newTask'));
    expect(findHostBackdrop(renderer.root, 'today-native-menu-backdrop')).toBeNull();

    // 3. Pin filter MenuView -> also mounts fullscreen backdrop on iOS
    act(() => pinFilterMenu.props.onOpenMenu());
    const pinBackdrop = findHostBackdrop(renderer.root, 'today-native-menu-backdrop')!;
    expect(pinBackdrop).toBeTruthy();
    act(() => pinFilterMenu.props.onCloseMenu());
    act(() => pinBackdrop.props.onResponderRelease());
    expect(findHostBackdrop(renderer.root, 'today-native-menu-backdrop')).toBeNull();

    act(() => renderer.unmount());
  });

  it('guards TodayScreen Android popovers with MenuDismissBackdrop and hardware BackHandler', () => {
    setPlatformOS('android');
    mockIsIosLiquidGlass = false;

    const backHandlers: Array<() => boolean | null | undefined> = [];
    const backSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_ev, handler) => {
      backHandlers.push(handler);
      return { remove: jest.fn() } as any;
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<TodayScreen />);
    });

    // Open Android header ··· popover
    const headerBtn = renderer.root
      .findAllByType(AnimatedCircleButton)
      .find((node) => typeof node.props.onPress === 'function')!;
    act(() => headerBtn.props.onPress());
    expect(mockSetMenuOpen).toHaveBeenCalledWith(true);

    const headerBackdrop = renderer.root
      .findAllByProps({ testID: 'header-menu-backdrop' })
      .find((n) => n.props.style != null)!;
    expect(StyleSheet.flatten(headerBackdrop.props.style).backgroundColor).toBe('rgba(0,0,0,0.001)');
    expect(headerBackdrop.props.onStartShouldSetResponder()).toBe(true);
    expect(headerBackdrop.props.onMoveShouldSetResponder()).toBe(true);
    expect(headerBackdrop.props.onResponderTerminationRequest()).toBe(false);

    // Outside tap closes header popover and disables permanently-mounted backdrop without unmounting
    act(() => headerBackdrop.props.onResponderRelease());
    const closedHeaderBackdrop = findHostBackdrop(renderer.root, 'header-menu-backdrop')!;
    expect(closedHeaderBackdrop.props.pointerEvents).toBe('none');
    expect(closedHeaderBackdrop.props.onStartShouldSetResponder()).toBe(false);
    expect(mockSetMenuOpen).toHaveBeenLastCalledWith(false);

    // Open Android + FAB create popover
    const createFab = renderer.root
      .findAllByType(Fab)
      .find((node) => node.props.ionicon === 'add')!;
    act(() => createFab.props.onPress());
    const openCreateBackdrop = findHostBackdrop(renderer.root, 'create-menu-backdrop')!;
    expect(openCreateBackdrop.props.pointerEvents).toBe('auto');
    expect(openCreateBackdrop.props.onStartShouldSetResponder()).toBe(true);

    // Hardware Back dismisses create popover and resets setMenuOpen(false)
    let cleanup: (() => void) | undefined;
    act(() => {
      const result = mockFocusEffectCallback?.();
      if (typeof result === 'function') cleanup = result;
    });
    expect(backHandlers.length).toBeGreaterThan(0);
    act(() => {
      expect(backHandlers[backHandlers.length - 1]()).toBe(true);
    });
    const closedCreateBackdrop = findHostBackdrop(renderer.root, 'create-menu-backdrop')!;
    expect(closedCreateBackdrop.props.pointerEvents).toBe('none');
    expect(closedCreateBackdrop.props.onStartShouldSetResponder()).toBe(false);
    expect(mockSetMenuOpen).toHaveBeenLastCalledWith(false);

    if (cleanup) cleanup();
    backSpy.mockRestore();
    act(() => renderer.unmount());
  });

  it('guards AllConversationsScreen iOS filter MenuView with fullscreen native menu backdrop', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<AllConversationsScreen />);
    });

    const filterMenu = renderer.root
      .findAllByType(MenuView)
      .find((node) => node.props.testID === 'all-conv-filter-menu-button')!;

    act(() => filterMenu.props.onOpenMenu());
    const backdrop = findHostBackdrop(renderer.root, 'all-conv-native-menu-backdrop')!;
    expect(backdrop).toBeTruthy();
    expect(mockSetMenuOpen).toHaveBeenCalledWith(true);

    act(() => filterMenu.props.onCloseMenu());
    act(() => backdrop.props.onResponderRelease());
    expect(findHostBackdrop(renderer.root, 'all-conv-native-menu-backdrop')).toBeNull();
    expect(mockSetMenuOpen).toHaveBeenLastCalledWith(false);

    act(() => renderer.unmount());
  });
});
