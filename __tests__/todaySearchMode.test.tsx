import React from 'react';
import { FlatList, Keyboard, Platform, StyleSheet, Text, TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { KeyboardAvoidingView, useKeyboardHandler, type KeyboardHandler } from 'react-native-keyboard-controller';
import { useSearchKeyboardTransition } from '../src/hooks/useSearchKeyboardTransition';
import DraggableFlatList from 'react-native-draggable-flatlist';
import { AnimatedCircleButton } from '../src/components/AnimatedCircleButton';
import { NativeTabBar } from '../src/components/NativeTabBar';
import { Fab } from '../src/components/Fab';
import { HamburgerButton } from '../src/screens/shell/HamburgerButton';
import { TodayScreen } from '../src/screens/TodayScreen';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({}), useFocusEffect: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: function KeyboardAvoider(props: Record<string, unknown>) {
    return require('react').createElement(require('react-native').View, props);
  },
  useKeyboardHandler: jest.fn(),
  useReanimatedKeyboardAnimation: () => ({ height: mockKeyboardHeight }),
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
    useAnimatedStyle: (read: () => Record<string, unknown>) => {
      const style = read();
      for (const key of Object.keys(style)) {
        Object.defineProperty(style, key, { enumerable: true, get: () => read()[key] });
      }
      return style;
    },
    useAnimatedScrollHandler: (handler: unknown) => handler,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    withSpring: (value: unknown) => value,
    useReducedMotion: () => mockReduceMotion,
    cancelAnimation: jest.fn(),
    withTiming: (value: number, config: { duration: number }, callback?: (finished: boolean) => void) => {
      if (config.duration === 0) return { value, callback };
      if (callback) mockFallbackFade(config.duration);
      callback?.(true);
      return value;
    },
    withDelay: (_delay: number, delayed: { value: number; callback?: (finished: boolean) => void }) => {
      mockKeyboardWatchdog = delayed.callback;
      return delayed.value;
    },
    runOnJS: (callback: () => void) => () => { mockToJS(); callback(); },
    runOnUI: (callback: () => void) => (...args: []) => { mockToUI(); callback(...args); },
  };
});
jest.mock('react-native-haptic-feedback', () => ({}));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('@react-native-menu/menu', () => ({ MenuView: require('react-native').View }));
const mockDraggableMount = jest.fn();
const mockToJS = jest.fn();
const mockFallbackFade = jest.fn();
const mockToUI = jest.fn();
const mockKeyboardHeight = { value: 0 };
let mockReduceMotion = false;
let mockKeyboardWatchdog: ((finished: boolean) => void) | undefined;

jest.mock('react-native-draggable-flatlist', () => {
  const ReactLib = require('react');
  return ReactLib.forwardRef(function List({
    ListHeaderComponent,
    ListFooterComponent,
  }: {
    ListHeaderComponent: React.ReactNode;
    ListFooterComponent: React.ReactNode;
  }, _ref: unknown) {
    ReactLib.useEffect(() => { mockDraggableMount(); }, []);
    return ReactLib.createElement(ReactLib.Fragment, null, ListHeaderComponent, ListFooterComponent);
  });
});

jest.mock('../src/api', () => ({}));
jest.mock('../src/context/SessionContext', () => {
  const session = { user_id: 'fixture' };
  return { useSession: () => ({ session }) };
});
jest.mock('../src/context/TaskContext', () => {
  const tasks = [{ id: 'doing', doing: true, done: false }];
  return {
    useTask: () => ({
      todayDate: new Date(2026, 11, 6), todayTasks: tasks, tasks, projects: [],
      loadTasks: jest.fn(), loadProjects: jest.fn(), shouldShowEndTodayButton: () => false,
      tasksEverLoaded: true,
    }),
  };
});
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({ colors: require('../src/theme/appColors').lightColors, isDark: false }),
}));
jest.mock('../src/context/TimeZoneContext', () => ({ useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }) }));
const mockEnsureFresh = jest.fn();
let mockIndexError: string | null = null;
let mockIndexProgress: { phase: 'preparing' } | { phase: 'updating'; done: number; total: number } | null = null;

jest.mock('../src/context/ConversationContext', () => {
  const rows = [{ id: 'history', title: '会议记录' }];
  const archivedIds = new Set();
  return {
    useConversations: () => rows,
    useSearchIndex: () => ({ rows, ensureFresh: mockEnsureFresh, progress: mockIndexProgress, error: mockIndexError }),
    useConversationArchiveState: () => ({ archivedIds }),
    useConversationPaging: () => ({}),
    useUnreadConvMap: () => ({}),
    useConversationsStatus: () => ({}),
    useConversationActions: () => ({}),
    useRowTapGuard: () => ({ setMenuOpen: jest.fn() }),
  };
});
jest.mock('../src/hooks/useConversationListMenu', () => {
  const pins = [{ id: 'pin', title: '置顶' }];
  return { useConversationListMenu: () => ({
    allPinnedConversations: pins, pinIds: ['pin'], collapsedPinIds: [],
    buildMenuItemData: (conversation: unknown) => conversation,
  }) };
});
jest.mock('../src/components/SwipeableConversationRow', () => {
  const controller = { closeOpenRow: jest.fn() };
  return {
    ConversationSwipeProvider: require('react').Fragment,
    useConversationSwipeController: () => controller,
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const controller = { dismissMenu: jest.fn() };
  return {
    PinnedConversationMenuHost: () => null,
    PinnedConversationsSection: () => null,
    NormalConversationMenuRow: () => null,
    usePinnedConversationsController: () => controller,
  };
});
jest.mock('../src/components/AnimatedCircleButton', () => ({
  AnimatedCircleButton: require('react-native').View,
  IS_IOS_LIQUID_GLASS: true,
}));
jest.mock('../src/components/NativeTabBar', () => ({ NativeTabBar: () => null }));
jest.mock('../src/components/Fab', () => ({ Fab: () => null }));
jest.mock('../src/components/BouncyGlassCard', () => ({ BouncyGlassCard: require('react-native').View }));
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/TaskRow', () => ({ TaskRow: () => null }));
jest.mock('../src/components/TaskFilterSheet', () => ({ TaskFilterSheet: () => null }));
jest.mock('../src/components/ProjectSelectSheet', () => ({ ProjectSelectSheet: () => null }));
jest.mock('../src/components/CreateTaskRegionSheet', () => ({ CreateTaskRegionSheet: () => null }));
jest.mock('../src/components/ArchivedConversationsModal', () => ({ ArchivedConversationsModal: () => null }));
jest.mock('../src/components/ConversationDeleteModal', () => ({ ConversationDeleteModal: () => null }));
jest.mock('../src/components/ConversationRenameModal', () => ({ ConversationRenameModal: () => null }));
jest.mock('../src/components/Skeleton', () => ({
  ConversationListSkeleton: () => null,
  TaskListSkeleton: () => null,
}));
jest.mock('../src/screens/shell/HamburgerButton', () => ({ HamburgerButton: () => null }));
jest.mock('../src/audio/ttsRealtime', () => ({ useTtsDeviceEnabled: () => false, setTtsDeviceEnabled: jest.fn() }));

let renderer: TestRenderer.ReactTestRenderer;
let dismiss: jest.SpyInstance;
const recordCommit = jest.fn();
let mockNativeInput = { focus: jest.fn(), blur: jest.fn(), isFocused: () => false };
const tabs = () => renderer.root.findByType(NativeTabBar);
const list = () => renderer.root.findByType(DraggableFlatList);
const searchList = () => renderer.root.findByType(FlatList);
const input = () => renderer.root.findByType(TextInput);
const bottomSearchTrigger = () => renderer.root.findAll(
  node => node.props.accessibilityLabel === '搜索对话' && typeof node.props.onPress === 'function',
)[0];
const title = (text: string) => renderer.root.findAllByType(Text).find(node => node.props.children === text);
const isHidden = (instance: TestRenderer.ReactTestInstance | null) => {
  for (let current = instance; current; current = current.parent) {
    if (current.props.accessibilityElementsHidden) return true;
  }
  return false;
};
const headerMenu = () => renderer.root.findAllByType(AnimatedCircleButton).find(node =>
  !isHidden(node) && node.props.menuActions?.some((action: { id: string }) => action.id === 'search'),
);

beforeEach(async () => {
  mockNativeInput = { focus: jest.fn(), blur: jest.fn(), isFocused: () => false };
  dismiss = jest.spyOn(Keyboard, 'dismiss');
  await act(async () => { renderer = TestRenderer.create(
    <React.Profiler id="Today" onRender={recordCommit}><TodayScreen /></React.Profiler>,
    { createNodeMock: () => mockNativeInput },
  ); });
});
afterEach(() => {
  mockIndexProgress = null;
  mockIndexError = null;
  act(() => renderer.unmount());
  jest.restoreAllMocks();
});

test('today screen uses bottom-tab layout only and removes layout switchers from header menu', () => {
  expect(tabs().props.selectedKey).toBe('conversations');
  expect(bottomSearchTrigger()).toBeDefined();
  const actions = headerMenu()!.props.menuActions as Array<{ id: string; title: string }>;
  expect(actions.map(a => a.id)).toEqual(['search', 'tts', 'broadcast']);
  expect(actions.some(a => a.id === 'top' || a.id === 'bottom')).toBe(false);
  expect(actions.some(a => a.title.includes('标签布局'))).toBe(false);
  expect(title('查看全部对话')).toBeUndefined();
  expect(title('返回置顶对话')).toBeUndefined();
});

test.each(['conversations', 'tasks'] as const)('search hides both bars and restores %s', async (origin) => {
  act(() => tabs().props.onChange(origin));
  expect(tabs().props.selectedKey).toBe(origin);
  expect(list().props.data).toHaveLength(origin === 'tasks' ? 1 : 0);

  act(() => tabs().props.onChange('search'));
  expect(headerMenu()).toBeUndefined();
  expect(isHidden(renderer.root.findByType(HamburgerButton))).toBe(true);
  let bottomBar = tabs().parent;
  while (bottomBar && bottomBar.props.accessibilityElementsHidden === undefined) {
    bottomBar = bottomBar.parent;
  }
  expect(bottomBar?.props.pointerEvents).toBe('none');
  expect(bottomBar?.props.accessibilityElementsHidden).toBe(true);
  expect(list().props.data).toHaveLength(origin === 'tasks' ? 1 : 0);
  expect(searchList().props.data).toHaveLength(0);
  expect(input().props.editable).toBe(true);
  expect(input().props.value).toBe('');
  act(() => tabs().props.onChange(origin === 'tasks' ? 'conversations' : 'tasks'));
  act(() => input().props.onChangeText('   '));
  expect(headerMenu()).toBeUndefined();
  expect(searchList().props.data).toHaveLength(0);

  act(() => input().props.onChangeText('会议'));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(title('搜索对话')).toBeDefined();
  expect(searchList().props.data).toHaveLength(1);

  const submit = input().props.onSubmitEditing;
  act(() => submit());
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(input().props.value).toBe('会议');
  expect(headerMenu()).toBeUndefined();

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  expect(dismiss).toHaveBeenCalledTimes(2);
  expect(tabs().props.selectedKey).toBe(origin);
  expect(list().props.data).toHaveLength(origin === 'tasks' ? 1 : 0);
  expect(input().props.value).toBe('');
  expect(headerMenu()).toBeDefined();
});

test('today screen omits inline all-conversations toggle and preserves pinned section across search', () => {
  expect(title('查看全部对话')).toBeUndefined();
  expect(title('返回置顶对话')).toBeUndefined();

  act(() => tabs().props.onChange('search'));
  expect(searchList().props.data).toHaveLength(0);

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  expect(tabs().props.selectedKey).toBe('conversations');
  expect(title('查看全部对话')).toBeUndefined();
});


test('search reuses the business list across repeated open/close cycles', () => {
  mockDraggableMount.mockClear();
  const samples: number[] = [];
  const cycles = process.env.FLOPS_MEASURE_TODAY_SEARCH === '1' ? 30 : 2;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const start = performance.now();
    act(() => tabs().props.onChange('search'));
    const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
    act(() => close!.props.onPress());
    samples.push(performance.now() - start);
  }
  if (cycles === 30) {
    samples.sort((a, b) => a - b);
    console.log(JSON.stringify({
      cycles, businessListMounts: mockDraggableMount.mock.calls.length,
      medianMs: samples[15], p95Ms: samples[28],
    }));
  }
  expect(mockDraggableMount).toHaveBeenCalledTimes(0);
});


test('keeps cached results available before index revalidation and cancels on quick exit', () => {
  jest.useFakeTimers();
  mockEnsureFresh.mockClear();
  try {
    act(() => tabs().props.onChange('search'));
    expect(searchList().props.data).toHaveLength(0);
    expect(mockEnsureFresh).not.toHaveBeenCalled();
    const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
    act(() => close!.props.onPress());
    act(() => jest.advanceTimersByTime(300));
    expect(mockEnsureFresh).not.toHaveBeenCalled();

    act(() => tabs().props.onChange('search'));
    keyboardFrame('onStart', 1);
    keyboardFrame('onMove', 0.8);
    expect(mockEnsureFresh).not.toHaveBeenCalled();
    keyboardFrame('onEnd', 1);
    expect(mockEnsureFresh).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});


const mockKeyboardEvents = useKeyboardHandler as jest.MockedFunction<typeof useKeyboardHandler>;
function keyboardFrame(kind: keyof KeyboardHandler, progress: number, height = 300 * progress, target = 1) {
  const handlers = mockKeyboardEvents.mock.lastCall?.[0];
  act(() => handlers?.[kind]?.({ progress, height, duration: 420, target }));
}

test('closing search waits for the keyboard hide endpoint', () => {
  act(() => tabs().props.onChange('search'));
  keyboardFrame('onStart', 1);
  keyboardFrame('onMove', 0.6);
  keyboardFrame('onEnd', 1);

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  act(() => close!.props.onPress());
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(input().props.editable).toBe(false);
  expect(headerMenu()).toBeUndefined();
  keyboardFrame('onStart', 0);
  keyboardFrame('onMove', 0.4);
  expect(headerMenu()).toBeUndefined();
  keyboardFrame('onEnd', 0);
  expect(headerMenu()).toBeDefined();
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
});

test('search opacity follows keyboard frames and ignores unrelated dismissal while open', () => {
  const onClosed = jest.fn();
  let transition!: ReturnType<typeof useSearchKeyboardTransition>;
  function Probe() {
    transition = useSearchKeyboardTransition(jest.fn(), onClosed);
    return null;
  }
  let probe!: TestRenderer.ReactTestRenderer;
  act(() => { probe = TestRenderer.create(<Probe />); });
  try {
    act(() => transition.request(1));
    keyboardFrame('onStart', 1);
    expect(transition.progress.value).toBe(0);
    keyboardFrame('onMove', 0.35);
    expect(transition.progress.value).toBeCloseTo(0.35);
    keyboardFrame('onEnd', 1);
    keyboardFrame('onInteractive', 0.4);
    expect(transition.progress.value).toBe(1);

    // Cancel while an interactive hide is already partway through.
    act(() => transition.request(-1));
    keyboardFrame('onInteractive', 0.2);
    expect(transition.progress.value).toBeCloseTo(0.5);
    keyboardFrame('onEnd', 0);
    expect(onClosed).toHaveBeenCalledTimes(1);

    // With no IME events, the watchdog permits search with a hardware keyboard.
    act(() => transition.request(1));
    act(() => mockKeyboardWatchdog?.(true));
    expect(transition.progress.value).toBe(1);

    keyboardFrame('onEnd', 0);
    act(() => transition.request(-1));
    expect(onClosed).toHaveBeenCalledTimes(2);
  } finally {
    act(() => probe.unmount());
  }
});

test('cancel during a partial keyboard show follows the ensuing hide instead of finishing the show', () => {
  act(() => tabs().props.onChange('search'));
  keyboardFrame('onStart', 1);
  keyboardFrame('onMove', 0.25);
  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  keyboardFrame('onMove', 0.4);
  expect(headerMenu()).toBeUndefined();
  keyboardFrame('onStart', 0);
  keyboardFrame('onMove', 0.2);
  keyboardFrame('onEnd', 0);
  expect(tabs().props.selectedKey).toBe('conversations');
});


test('Reduce Motion switches search without waiting for keyboard frames', () => {
  mockReduceMotion = true;
  let probe!: TestRenderer.ReactTestRenderer;
  const onOpened = jest.fn();
  const onClosed = jest.fn();
  let transition!: ReturnType<typeof useSearchKeyboardTransition>;
  function Probe() {
    transition = useSearchKeyboardTransition(onOpened, onClosed);
    return null;
  }
  try {
    act(() => { probe = TestRenderer.create(<Probe />); });
    act(() => transition.request(1));
    expect(transition.progress.value).toBe(1);
    expect(onOpened).toHaveBeenCalledTimes(1);
    act(() => transition.request(-1));
    expect(transition.progress.value).toBe(0);
    expect(onClosed).toHaveBeenCalledTimes(1);
  } finally {
    mockReduceMotion = false;
    act(() => probe.unmount());
  }
});


test('keyboard frame profile for search runs on UI thread with zero commits or bridge hops', () => {
  act(() => tabs().props.onChange('search'));
  const measure = (direction: 0 | 1) => {
    recordCommit.mockClear();
    mockToJS.mockClear();
    mockToUI.mockClear();
    keyboardFrame('onStart', direction);
    for (let frame = 1; frame < 60; frame += 1) {
      const progress = direction === 1 ? frame / 60 : 1 - frame / 60;
      mockKeyboardHeight.value = -300 * progress;
      keyboardFrame('onMove', progress);
    }
    const frames = { commits: recordCommit.mock.calls.length, uiToJs: mockToJS.mock.calls.length,
      jsToUi: mockToUI.mock.calls.length };
    keyboardFrame('onEnd', direction);
    return frames;
  };
  let parent = list().parent;
  while (parent && parent.type !== KeyboardAvoidingView) parent = parent.parent;
  const businessListInsideKeyboardAvoider = parent !== null;
  const open = measure(1);
  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  const exit = measure(0);
  mockKeyboardHeight.value = 0;
  if (process.env.FLOPS_MEASURE_TODAY_SEARCH === '1') {
    console.log(JSON.stringify({ framesPerDirection: 59, open, exit, businessListInsideKeyboardAvoider }));
  }
  expect(open).toEqual({ commits: 0, uiToJs: 0, jsToUi: 0 });
  expect(exit).toEqual(open);
  expect(businessListInsideKeyboardAvoider).toBe(false);
});

test('search pull indicator handles scroll without a JS-to-UI hop', () => {
  act(() => tabs().props.onChange('search'));
  keyboardFrame('onStart', 1);
  keyboardFrame('onEnd', 1);
  const onScroll = searchList().props.onScroll;
  expect(typeof onScroll).toBe('function');
  mockToUI.mockClear();
  mockToJS.mockClear();
  act(() => onScroll({ contentOffset: { y: -24 }, nativeEvent: { contentOffset: { y: -24 } } }));
  expect(mockToUI).not.toHaveBeenCalled();
  expect(mockToJS).not.toHaveBeenCalled();
});


function paneOpacity(listNode: TestRenderer.ReactTestInstance) {
  for (let node = listNode.parent; node; node = node.parent) {
    if (node.props.accessibilityElementsHidden !== undefined) {
      return StyleSheet.flatten(node.props.style)?.opacity ?? 1;
    }
  }
  throw new Error('Missing content pane');
}

test('content layers crossfade on keyboard geometry', () => {
  act(() => tabs().props.onChange('search'));
  keyboardFrame('onStart', 1, 300);
  expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([1, 0]);
  keyboardFrame('onMove', 0.25, 75);
  const midOpen = [paneOpacity(list()), paneOpacity(searchList())];
  // Exercise an inconsistent fraction separately from the ordinary frame.
  keyboardFrame('onMove', 1, 150);
  const staleFraction = [paneOpacity(list()), paneOpacity(searchList())];
  if (process.env.FLOPS_MEASURE_TODAY_SEARCH === '1') {
    console.log(JSON.stringify({ midOpen, staleFraction }));
  }
  expect(midOpen).toEqual([0.75, 0.25]);
  expect(staleFraction).toEqual([0.5, 0.5]);
  keyboardFrame('onEnd', 1, 300);
  expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0, 1]);

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  keyboardFrame('onStart', 0);
  keyboardFrame('onMove', 0, 120);
  expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.6, 0.4]);
  keyboardFrame('onEnd', 0);
  expect(paneOpacity(list())).toBe(1);
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
});

test('an endpoint without intermediate keyboard samples uses a fade rather than a snap', () => {
  mockFallbackFade.mockClear();
  act(() => tabs().props.onChange('search'));
  keyboardFrame('onStart', 1);
  keyboardFrame('onMove', 1);
  expect(paneOpacity(searchList())).toBe(0);
  keyboardFrame('onEnd', 1);
  expect(mockFallbackFade).toHaveBeenCalledTimes(1);
  expect(paneOpacity(searchList())).toBe(1);
});

test('search TextInput stays editable when closed and immediately arms transition on focus', () => {
  expect(input().props.editable).toBe(true);
  mockToUI.mockClear();
  act(() => input().props.onFocus());
  expect(searchList().props.data).toHaveLength(0);
  expect(paneOpacity(searchList())).toBe(0);
  expect(mockToUI).toHaveBeenCalledTimes(1);
  keyboardFrame('onStart', 1);
  keyboardFrame('onMove', 0.25);
  expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.75, 0.25]);
});

test('native keyboard start on search TextInput auto-arms before JS onFocus without affecting other inputs', () => {
  const handleSpy = jest.spyOn(require('react-native'), 'findNodeHandle').mockReturnValue(506);
  try {
    act(() => input().props.onLayout?.());
    // An unrelated TextInput (e.g. rename modal) must not auto-arm search transition.
    keyboardFrame('onStart', 1, 300, 999);
    keyboardFrame('onMove', 0.5, 150, 999);
    expect(paneOpacity(list())).toBe(1);
    expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
    keyboardFrame('onEnd', 0, 0, 999);

    // Native focus on the search TextInput itself auto-arms immediately on UI thread.
    keyboardFrame('onStart', 1, 300, 506);
    keyboardFrame('onMove', 0.3, 90, 506);
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.7, 0.3]);
    // Subsequent React onFocus preserves live progress rather than resetting it.
    act(() => input().props.onFocus());
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.7, 0.3]);
    keyboardFrame('onMove', 1, 300, 506);
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0, 1]);
  } finally {
    handleSpy.mockRestore();
  }
});

test.each(['conversations', 'tasks'] as const)('bottom search trigger opens search directly without switching NativeTabBar selectedKey from %s', origin => {
  act(() => tabs().props.onChange(origin));
  expect(tabs().props.selectedKey).toBe(origin);

  const trigger = bottomSearchTrigger();
  expect(trigger).toBeDefined();

  const bottomTabsWrap = () => {
    let node = tabs().parent;
    while (node && node.props.accessibilityElementsHidden === undefined) node = node.parent;
    return node!;
  };
  const pillOpacity = () => {
    const pill = trigger.findAll(node => node.props.pointerEvents === 'none' && node.props.style)[0];
    return StyleSheet.flatten(pill?.props.style)?.opacity;
  };

  const focusSpy = jest.spyOn(input().instance, 'focus');
  focusSpy.mockClear();
  try {
    mockToUI.mockClear();
    act(() => {
      trigger.props.onPressIn();
      trigger.props.onPressOut();
      trigger.props.onPress();
    });
    // NativeTabBar stays on the active business tab — no tab-switch animation to "search".
    expect(tabs().props.selectedKey).toBe(origin);
    expect(mockToUI).toHaveBeenCalledTimes(1);
    // Synchronous focus + simultaneous press highlight & bottom-bar departure without
    // blocking the main thread on FlatList mount before keyboard start.
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(pillOpacity()).toBe(1);
    const wrapTransform = StyleSheet.flatten(bottomTabsWrap().props.style)?.transform as Array<Record<string, number>>;
    expect(wrapTransform.find(t => 'scale' in t)?.scale).toBeLessThan(1);
    expect(wrapTransform.find(t => 'translateY' in t)?.translateY).toBeGreaterThan(0);
    expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);

    keyboardFrame('onStart', 1, 300);
    expect(searchList().props.data).toHaveLength(0);
    expect(paneOpacity(searchList())).toBe(0);
    keyboardFrame('onMove', 0.4, 120);
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.6, 0.4]);
    keyboardFrame('onEnd', 1, 300);
    expect(tabs().props.selectedKey).toBe(origin);
    expect(pillOpacity()).toBe(0);

    const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
    act(() => close!.props.onPress());
    keyboardFrame('onStart', 0, 0);
    keyboardFrame('onEnd', 0, 0);
    expect(tabs().props.selectedKey).toBe(origin);
    expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
    const restoredTransform = StyleSheet.flatten(bottomTabsWrap().props.style)?.transform as Array<Record<string, number>>;
    expect(restoredTransform.find(t => 'scale' in t)?.scale).toBe(1);
    expect(restoredTransform.find(t => 'translateY' in t)?.translateY).toBe(0);
  } finally {
    focusSpy.mockRestore();
  }
});

test('bottom search fallback opens cleanly without IME events and respects drag-out cancel + Reduce Motion', () => {
  const bottomTabsWrap = () => {
    let node = tabs().parent;
    while (node && node.props.accessibilityElementsHidden === undefined) node = node.parent;
    return node!;
  };

  // Drag-out cancel must not focus input, move bottom bar, or mount search list.
  const focusSpy = jest.spyOn(input().instance, 'focus');
  focusSpy.mockClear();
  try {
    act(() => {
      bottomSearchTrigger().props.onPressIn();
      bottomSearchTrigger().props.onPressOut();
    });
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    focusSpy.mockRestore();
  }
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
  const idleTransform = StyleSheet.flatten(bottomTabsWrap().props.style)?.transform as Array<Record<string, number>>;
  expect(idleTransform.find(t => 'scale' in t)?.scale).toBe(1);
  expect(idleTransform.find(t => 'translateY' in t)?.translateY).toBe(0);

  // Hardware keyboard / no-IME fallback: watchdog still mounts and opens search pane.
  act(() => bottomSearchTrigger().props.onPress());
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
  act(() => mockKeyboardWatchdog?.(true));
  expect(searchList().props.data).toHaveLength(0);
  expect(paneOpacity(searchList())).toBe(1);

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);

  // Reduce Motion mounts search pane immediately on press without waiting for keyboard events.
  mockReduceMotion = true;
  try {
    act(() => {
      renderer.update(<React.Profiler id="Today" onRender={recordCommit}><TodayScreen /></React.Profiler>);
    });
    act(() => bottomSearchTrigger().props.onPress());
    expect(searchList().props.data).toHaveLength(0);
    expect(paneOpacity(searchList())).toBe(1);
  } finally {
    mockReduceMotion = false;
  }
});

test('bottom search press feedback shows immediately on pressIn, clears on cancel, and respects Reduce Motion', () => {
  const pillStyle = () => {
    const pill = bottomSearchTrigger().findAll(node => node.props.pointerEvents === 'none' && node.props.style)[0];
    return StyleSheet.flatten(pill?.props.style);
  };

  expect(pillStyle()?.opacity).toBe(0);
  act(() => bottomSearchTrigger().props.onPressIn());
  expect(pillStyle()?.opacity).toBe(1);
  // Cancel gesture (pressOut without press) clears highlight and does not open search.
  act(() => bottomSearchTrigger().props.onPressOut());
  expect(pillStyle()?.opacity).toBe(0);
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);

  // Reduce Motion keeps scale fixed at 1 while still showing immediate opacity feedback.
  mockReduceMotion = true;
  try {
    act(() => {
      renderer.update(<React.Profiler id="Today" onRender={recordCommit}><TodayScreen /></React.Profiler>);
    });
    act(() => bottomSearchTrigger().props.onPressIn());
    expect(pillStyle()?.opacity).toBe(1);
    expect(pillStyle()?.transform).toEqual([{ scale: 1 }]);
    act(() => bottomSearchTrigger().props.onPressOut());
    expect(pillStyle()?.opacity).toBe(0);
  } finally {
    mockReduceMotion = false;
  }
});

test('closing search settles on physical keyboard zero frame without waiting for spring tail', () => {
  act(() => bottomSearchTrigger().props.onPress());
  keyboardFrame('onStart', 1, 300);
  keyboardFrame('onMove', 0.5, 150);
  keyboardFrame('onMove', 1, 300);
  expect(paneOpacity(searchList())).toBe(1);

  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  keyboardFrame('onStart', 0, 0);
  keyboardFrame('onMove', 0.4, 120);
  expect(headerMenu()).toBeUndefined();
  // Physical keyboard height reaches 0 before iOS spring tail emits onEnd: settle immediately.
  keyboardFrame('onMove', 0, 0);
  expect(headerMenu()).toBeDefined();
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
  // Trailing onEnd after already settling is a safe no-op.
  keyboardFrame('onEnd', 0, 0);
  expect(headerMenu()).toBeDefined();
});

test('reopening search mid-close reverses transition cleanly and supports repeated cycles', () => {
  for (let cycle = 0; cycle < 2; cycle += 1) {
    act(() => bottomSearchTrigger().props.onPress());
    keyboardFrame('onStart', 1, 300);
    keyboardFrame('onMove', 0.5, 150);
    keyboardFrame('onMove', 1, 300);
    act(() => input().props.onChangeText('旧词'));

    // Begin closing and hide keyboard halfway.
    const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
    act(() => close!.props.onPress());
    keyboardFrame('onStart', 0, 0);
    keyboardFrame('onMove', 0.4, 120);
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0.6, 0.4]);

    // Immediately re-open mid-close without waiting for hide completion.
    act(() => bottomSearchTrigger().props.onPress());
    expect(input().props.editable).toBe(true);
    expect(input().props.value).toBe('');
    expect(tabs().props.selectedKey).toBe('conversations');

    // Keyboard dips briefly to 0.3 then reverses upward to 1.0.
    keyboardFrame('onMove', 0.3, 90);
    expect(paneOpacity(searchList())).toBeCloseTo(0.4);
    keyboardFrame('onStart', 1, 300);
    keyboardFrame('onMove', 0.65, 195);
    expect(paneOpacity(searchList())).toBeCloseTo(0.7);
    keyboardFrame('onMove', 1, 300);
    expect([paneOpacity(list()), paneOpacity(searchList())]).toEqual([0, 1]);

    // Cleanly close to end the cycle.
    const close2 = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
    act(() => close2!.props.onPress());
    keyboardFrame('onStart', 0, 0);
    keyboardFrame('onMove', 0.5, 150);
    keyboardFrame('onMove', 0, 0);
    expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
    expect(headerMenu()).toBeDefined();
  }
});

test('search pane hides the header only in standby and keeps results without a filter', async () => {
  expect(title('查看全部对话')).toBeUndefined();

  const openSearchPane = () => {
    act(() => bottomSearchTrigger().props.onPress());
    keyboardFrame('onStart', 1, 300);
    keyboardFrame('onMove', 0.5, 150);
    keyboardFrame('onMove', 1, 300);
  };

  const searchPaneTexts = () => searchList().findAllByType(Text).map(node => {
    const c = node.props.children;
    return Array.isArray(c) ? c.join('') : String(c ?? '');
  });
  const searchPaneHasFilter = () => searchList().findAll(
    node => Array.isArray(node.props.actions) && node.props.actions.some((a: { id?: string }) => a.id === 'unread'),
  ).length > 0;

  // 1. Entering search shows the standby prompt without a list header or filter.
  openSearchPane();
  expect(searchList().props.data).toHaveLength(0);
  expect(searchPaneTexts()).not.toContain('搜索对话');
  expect(searchList().props.ListHeaderComponent).toBeNull();
  expect(searchPaneTexts()).toContain('输入关键词搜索对话');
  expect(searchPaneTexts().some(t => t.includes('个结果'))).toBe(false);
  expect(searchPaneHasFilter()).toBe(false);

  const setQuery = async (q: string) => {
    act(() => input().props.onChangeText(q));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  };

  // 2. Whitespace-only query stays in standby without treating empty query as match-all.
  await setQuery('   ');
  expect(searchList().props.data).toHaveLength(0);
  expect(searchPaneTexts()).not.toContain('搜索对话');
  expect(searchList().props.ListHeaderComponent).toBeNull();
  expect(searchPaneTexts()).toContain('输入关键词搜索对话');
  expect(searchPaneHasFilter()).toBe(false);

  // 3. Matching keyword keeps 搜索对话 title, shows real results + count, no filter button.
  await setQuery('会议');
  expect(searchList().props.data).toHaveLength(1);
  expect(searchPaneTexts()).toContain('搜索对话');
  expect(searchPaneTexts()).toContain('1 个结果');
  expect(searchPaneHasFilter()).toBe(false);

  // 4. Non-matching keyword keeps 搜索对话 title, shows a single no-match message, no filter button.
  await setQuery('不存在的词');
  expect(searchList().props.data).toHaveLength(0);
  expect(searchPaneTexts()).toContain('搜索对话');
  expect(searchPaneTexts()).not.toContain('0 个结果');
  expect(searchPaneTexts()).toContain('没有匹配的对话');
  expect(searchPaneHasFilter()).toBe(false);

  // 5. Clearing keyword returns cleanly to standby empty state rather than ordinary list.
  await setQuery('');
  expect(searchList().props.data).toHaveLength(0);
  expect(searchPaneTexts()).not.toContain('搜索对话');
  expect(searchList().props.ListHeaderComponent).toBeNull();
  expect(searchPaneTexts()).toContain('输入关键词搜索对话');
  expect(searchPaneTexts().some(t => t.includes('个结果'))).toBe(false);
  expect(searchPaneHasFilter()).toBe(false);

  // Exiting search closes the pane cleanly and restores the header menu.
  const close = renderer.root.findAllByType(Fab).find(node => node.props.ionicon === 'close');
  act(() => close!.props.onPress());
  keyboardFrame('onStart', 0, 0);
  keyboardFrame('onMove', 0.5, 150);
  keyboardFrame('onMove', 0, 0);
  expect(renderer.root.findAllByType(FlatList)).toHaveLength(0);
  expect(headerMenu()).toBeDefined();
});

test.each(['ios', 'android'] as const)('%s keeps short refreshes quiet and centers search progress and failure', async (platform) => {
  jest.replaceProperty(Platform, 'OS', platform);
  mockIndexProgress = { phase: 'preparing' };
  await act(async () => {
    renderer.update(<React.Profiler id="Today" onRender={recordCommit}><TodayScreen /></React.Profiler>);
  });
  act(() => bottomSearchTrigger().props.onPress());
  keyboardFrame('onStart', 1, 300);
  keyboardFrame('onMove', 0.5, 150);
  expect(title('正在准备搜索索引…')).toBeUndefined();
  expect(title('输入关键词搜索对话')).toBeUndefined();
  keyboardFrame('onMove', 1, 300);

  const update = async (delay = 0) => {
    await act(async () => {
      renderer.update(<React.Profiler id="Today" onRender={recordCommit}><TodayScreen /></React.Profiler>);
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    });
  };
  const emptyCell = () => searchList().props.ListEmptyComponent;
  expect(StyleSheet.flatten(emptyCell().props.style).justifyContent).toBe('center');
  expect(title('正在准备搜索索引…')).toBeUndefined();

  mockIndexProgress = null;
  await update();
  expect(title('输入关键词搜索对话')).toBeDefined();

  mockIndexProgress = { phase: 'preparing' };
  await update();
  act(() => input().props.onChangeText('不会命中'));
  expect(title('没有匹配的对话')).toBeUndefined();
  expect(title('正在准备搜索索引…')).toBeUndefined();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  expect(title('正在准备搜索索引…')).toBeDefined();
  expect(title('搜索对话')).toBeDefined();
  expect(emptyCell().props.children.props.children[0].props.accessibilityValue).toBeUndefined();
  expect(searchList().props.ListHeaderComponent.props.children[1]).toBeNull();

  mockIndexProgress = { phase: 'updating', done: 500, total: 1298 };
  await update();
  expect(emptyCell().props.children.props.children[0].props.accessibilityValue).toMatchObject({ now: 500, max: 1298 });
  expect(title('正在准备搜索索引…')).toBeUndefined();
  expect(title('没有匹配的对话')).toBeUndefined();

  mockIndexProgress = null;
  mockIndexError = 'offline';
  await update();
  expect(title('搜索索引更新失败')).toBeDefined();
  expect(title('搜索对话')).toBeDefined();
  expect(title('没有匹配的对话')).toBeUndefined();
  expect(title('0 个结果')).toBeUndefined();
});
