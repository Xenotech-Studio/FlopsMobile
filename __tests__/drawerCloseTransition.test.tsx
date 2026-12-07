import React from 'react';
import { BackHandler, Platform } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { DrawerShell } from '../src/screens/shell/DrawerShell';
import type { DrawerHandle } from '../src/screens/shell/DrawerContext';

type SpringTask = {
  target: { value: number };
  toValue: number;
  config: any;
  callback?: (finished?: boolean) => void;
};

type CapturedPan = {
  callbacks: Record<string, (...args: any[]) => any>;
};

let mockFixed = false;
let mockExpanded = false;
let mockReduceMotion = false;
let mockHandle: DrawerHandle;
let mockPaneProps: any = null;
let mockMainPaneCtrl: any = null;
let mockFocusCleanups: Array<() => void> = [];
let mockSharedValues: any[] = [];
let mockSpringCalls: SpringTask[] = [];
let mockReactions: Array<{
  prepare: () => any;
  react: (curr: any, prev: any) => void;
  prev: any;
}> = [];
let mockCapturedPans: CapturedPan[] = [];
let mockMountedLog: string[] = [];
let mockActiveStageTarget: any = null;

jest.mock('../src/hooks/useResponsive', () => ({
  useResponsive: () => ({
    sidebarShell: mockFixed,
    sidebarDefaultOpen: mockFixed,
    sidebarWidth: 300,
    expanded: mockExpanded,
  }),
}));

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({
    colors: {
      drawerBackground: '#f5f5f5',
      chatScreenBackground: '#ffffff',
      borderMuted: '#e5e5e5',
      textSecondary: '#666666',
    },
    isDark: false,
  }),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (cb: () => any) => {
    const ReactMock = require('react');
    ReactMock.useEffect(() => {
      const cleanup = cb();
      if (typeof cleanup === 'function') {
        mockFocusCleanups.push(cleanup);
      }
      return cleanup;
    }, [cb]);
  },
}));

jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));

jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: {
    Pan: () => {
      const entry: CapturedPan = { callbacks: {} };
      mockCapturedPans.push(entry);
      const chain: any = new Proxy(
        {},
        {
          get: (_target, prop: string) => {
            if (prop === 'onBegin' || prop === 'onUpdate' || prop === 'onEnd' || prop === 'onFinalize') {
              return (cb: (...args: any[]) => any) => {
                entry.callbacks[prop] = cb;
                return chain;
              };
            }
            return () => chain;
          },
        },
      );
      return chain;
    },
  },
}));

jest.mock('react-native-reanimated', () => {
  const ReactMock = require('react');
  const { View } = require('react-native');

  function makeShared(initialValue: any) {
    let current = initialValue;
    const sv = {
      get value() {
        return current;
      },
      set value(next: any) {
        if (next && typeof next === 'object' && next.__anim === 'spring') {
          mockSpringCalls.push({
            target: sv,
            toValue: next.toValue,
            config: next.config,
            callback: next.callback,
          });
          return;
        }
        current = next;
      },
    };
    return sv;
  }

  return {
    __esModule: true,
    default: { View },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    interpolateColor: () => '#000',
    useReducedMotion: () => mockReduceMotion,
    useSharedValue: (value: any) => {
      const ref = ReactMock.useRef(null);
      if (!ref.current) {
        ref.current = makeShared(value);
        mockSharedValues.push(ref.current);
      }
      return ref.current;
    },
    useAnimatedStyle: () => ({}),
    useAnimatedProps: () => ({}),
    useAnimatedReaction: (prepare: () => any, react: (curr: any, prev: any) => void) => {
      const ref = ReactMock.useRef(null);
      if (!ref.current) {
        ref.current = { prepare, react, prev: null };
        mockReactions.push(ref.current);
      } else {
        ref.current.prepare = prepare;
        ref.current.react = react;
      }
    },
    withSpring: (toValue: number, config?: any, callback?: (finished?: boolean) => void) => ({
      __anim: 'spring',
      toValue,
      config,
      callback,
    }),
    withTiming: (toValue: number) => toValue,
    runOnJS: (fn: any) => fn,
  };
});

jest.mock('../src/utils/screenInfo', () => ({
  getScreenCornerRadius: async () => 0,
  inferScreenCornerRadius: () => 0,
  isSquareScreen: () => true,
}));

jest.mock('../src/utils/clientCompatBus', () => ({ subscribeClientOutdated: () => () => {} }));
jest.mock('../src/screens/shell/DividerHandle', () => ({
  DividerHandle: () => null,
  dividerHandleStyles: {},
}));
jest.mock('../src/screens/shell/ProfileSheet', () => ({ ProfileSheet: () => null }));
jest.mock('../src/screens/shell/DrawerContent', () => ({
  DrawerContent: () => {
    mockHandle = require('../src/screens/shell/DrawerContext').useDrawer();
    return null;
  },
}));
jest.mock('../src/screens/shell/DrawerTargetStageView', () => ({
  DrawerTargetStageView: ({ target }: any) => {
    const ReactMock = require('react');
    mockActiveStageTarget = target;
    ReactMock.useEffect(() => {
      mockActiveStageTarget = target;
      return () => {
        mockActiveStageTarget = null;
      };
    }, [target]);
    return null;
  },
}));

function mockMakeTrackedScreen(label: string) {
  return (props: any) => {
    const ReactMock = require('react');
    const id = props?.projectId
      ? `${label}:${props.projectId}`
      : props?.conversationIdOverride
        ? `${label}:${props.conversationIdOverride}`
        : label;
    ReactMock.useEffect(() => {
      mockMountedLog.push(`mount:${id}`);
      return () => {
        mockMountedLog.push(`unmount:${id}`);
      };
    }, [id]);
    return null;
  };
}

jest.mock('../src/screens/TodayScreen', () => ({ TodayScreen: mockMakeTrackedScreen('Today') }));
jest.mock('../src/screens/ProjectScreen', () => ({ ProjectScreen: mockMakeTrackedScreen('Project') }));
jest.mock('../src/screens/DocsScreen', () => ({ DocsScreen: mockMakeTrackedScreen('Docs') }));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: mockMakeTrackedScreen('Chat') }));
jest.mock('../src/screens/MiniAppListScreen', () => ({ MiniAppListScreen: mockMakeTrackedScreen('MiniApps') }));
jest.mock('../src/screens/AllConversationsScreen', () => ({
  AllConversationsScreen: mockMakeTrackedScreen('AllConversations'),
}));
jest.mock('../src/navigation/MainPaneNavigator', () => ({ MainPaneNavigator: () => null }));
jest.mock('../src/screens/shell/MainPaneContext', () => ({
  MainPaneProvider: ({ children, ...props }: any) => {
    mockPaneProps = props;
    return children;
  },
  useMainPaneController: () => mockMainPaneCtrl,
  useMainPaneIsSecondary: () => false,
  useMainPaneDocsTreeOpen: () => null,
}));

function flushReactions() {
  for (const r of mockReactions) {
    const curr = r.prepare();
    if (curr !== r.prev) {
      const prev = r.prev;
      r.prev = curr;
      r.react(curr, prev);
    }
  }
}

function getProgressSV() {
  return mockSharedValues[0];
}

function getCompactClosingSV() {
  return mockSharedValues[2];
}

function openDrawerFully() {
  act(() => {
    mockHandle.open();
  });
  const openTask = mockSpringCalls[mockSpringCalls.length - 1];
  act(() => {
    openTask.target.value = 1;
    openTask.callback?.(true);
    flushReactions();
  });
}

const originalOS = Platform.OS;
const originalVersion = Platform.Version;
const originalIsPadDescriptor = Object.getOwnPropertyDescriptor(Platform, 'isPad');

beforeEach(() => {
  mockFixed = false;
  mockExpanded = false;
  mockReduceMotion = false;
  mockPaneProps = null;
  mockMainPaneCtrl = null;
  mockFocusCleanups = [];
  mockSharedValues = [];
  mockSpringCalls = [];
  mockReactions = [];
  mockCapturedPans = [];
  mockMountedLog = [];
  mockActiveStageTarget = null;
  (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();
  Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
  Object.defineProperty(Platform, 'isPad', { configurable: true, get: () => false });
});

afterEach(() => {
  Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  Object.defineProperty(Platform, 'Version', { value: originalVersion, configurable: true });
  if (originalIsPadDescriptor) {
    Object.defineProperty(Platform, 'isPad', originalIsPadDescriptor);
  }
});

describe('DrawerShell simultaneous haptic, spring close, and real target stage', () => {
  test('tapping another page starts haptic, close spring, and lightweight real target stage immediately on tap, then hands off to full screen once near closed', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      expect(mockMountedLog).toEqual(['mount:Today']);
      openDrawerFully();
      expect(getProgressSV().value).toBe(1);

      mockSpringCalls = [];
      (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();

      // Tap 全部会话
      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });

      // 1) Haptic, close spring, drawer highlight, AND real target stage view ALL start simultaneously on tap (zero rAF pause!)
      expect(ReactNativeHapticFeedback.trigger).toHaveBeenCalledTimes(1);
      expect(mockSpringCalls.length).toBe(1);
      expect(mockSpringCalls[0].toValue).toBe(0);
      expect(mockHandle.active).toEqual({ kind: 'allConversations' });
      expect(mockActiveStageTarget).toEqual({ kind: 'allConversations' });
      expect(getCompactClosingSV().value).toBe(true);

      // 2) Full heavy screen has NOT blocked initial frames yet (progress = 0.65, 0.25)
      act(() => {
        getProgressSV().value = 0.65;
        flushReactions();
        getProgressSV().value = 0.25;
        flushReactions();
      });
      expect(mockMountedLog).toEqual(['mount:Today']);
      expect(mockActiveStageTarget).toEqual({ kind: 'allConversations' });

      // 3) Crossing threshold (<= 0.05) commits full AllConversationsScreen and unmounts stage view seamlessly
      act(() => {
        getProgressSV().value = 0.04;
        flushReactions();
      });
      expect(mockMountedLog).toEqual(['mount:Today', 'unmount:Today', 'mount:AllConversations']);
      expect(mockActiveStageTarget).toBeNull();

      // 4) Spring completion clears compactClosing
      act(() => {
        getProgressSV().value = 0;
        mockSpringCalls[0].callback?.(true);
        flushReactions();
      });
      expect(getCompactClosingSV().value).toBe(false);
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('new chat (+ 新对话) stages immediately and clears stage view when full ChatScreen commits', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      mockSpringCalls = [];
      const newChatTarget = { kind: 'chat' as const, nonce: 1001, createEncrypted: true };

      act(() => {
        mockHandle.setActive(newChatTarget);
      });
      expect(mockSpringCalls.length).toBe(1);
      expect(mockSpringCalls[0].toValue).toBe(0);
      expect(mockActiveStageTarget).toEqual(newChatTarget);

      act(() => {
        getProgressSV().value = 0.03;
        flushReactions();
      });
      expect(mockMountedLog).toEqual(['mount:Today', 'unmount:Today', 'mount:Chat']);
      expect(mockActiveStageTarget).toBeNull();
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('tapping same page closes immediately via spring without mounting stage view or remounting screen', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      mockSpringCalls = [];
      mockMountedLog = [];
      (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();

      act(() => {
        mockHandle.setActive({ kind: 'today' });
      });

      expect(mockSpringCalls.length).toBe(1);
      expect(mockSpringCalls[0].toValue).toBe(0);
      expect(mockActiveStageTarget).toBeNull();
      expect(ReactNativeHapticFeedback.trigger).toHaveBeenCalledTimes(1);

      act(() => {
        getProgressSV().value = 0;
        mockSpringCalls[0].callback?.(true);
        flushReactions();
      });
      expect(mockMountedLog).toEqual([]);
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('rapid repeated taps mid-close switch stage immediately to latest target, skip intermediate full mount, and avoid duplicate haptic', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      mockSpringCalls = [];
      (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();

      // Tap 1: 全部会话
      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });
      expect(mockActiveStageTarget).toEqual({ kind: 'allConversations' });
      expect(ReactNativeHapticFeedback.trigger).toHaveBeenCalledTimes(1);

      // Mid-close at progress = 0.6, rapidly tap Project p2
      act(() => {
        getProgressSV().value = 0.6;
        flushReactions();
        mockHandle.setActive({ kind: 'project', projectId: 'p2', projectName: 'DesignSystem' });
      });

      expect(mockHandle.active).toEqual({ kind: 'project', projectId: 'p2', projectName: 'DesignSystem' });
      expect(mockActiveStageTarget).toEqual({ kind: 'project', projectId: 'p2', projectName: 'DesignSystem' });
      expect(ReactNativeHapticFeedback.trigger).toHaveBeenCalledTimes(1);

      // Reaches threshold -> mounts ONLY Project:p2 (never mounted AllConversations!)
      act(() => {
        getProgressSV().value = 0.03;
        flushReactions();
      });
      expect(mockMountedLog).toEqual(['mount:Today', 'unmount:Today', 'mount:Project:p2']);
      expect(mockActiveStageTarget).toBeNull();
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('mid-close swipe gesture: dragging back open cancels target and clears stage; dragging closed commits target', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      const closeGesturePeek = mockCapturedPans[4];
      expect(closeGesturePeek).toBeDefined();

      // Case 1: Drag back open -> cancels switch and restores Today
      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });
      act(() => {
        getProgressSV().value = 0.55;
        flushReactions();
        closeGesturePeek.callbacks.onBegin?.();
        closeGesturePeek.callbacks.onUpdate?.({ translationX: 60 });
      });
      expect(getProgressSV().value).toBeGreaterThan(0.55);
      expect(getProgressSV().value).toBeLessThan(0.95);

      act(() => {
        closeGesturePeek.callbacks.onEnd?.({ velocityX: 300 });
      });
      expect(mockHandle.active).toEqual({ kind: 'today' });
      expect(mockActiveStageTarget).toBeNull();
      expect(mockMountedLog).toEqual(['mount:Today']);

      // Case 2: Tap Project p1, catch mid-close, and flick closed -> commits Project p1!
      openDrawerFully();
      act(() => {
        mockHandle.setActive({ kind: 'project', projectId: 'p1', projectName: 'FlopsMobile' });
      });
      act(() => {
        getProgressSV().value = 0.55;
        flushReactions();
        closeGesturePeek.callbacks.onBegin?.();
        closeGesturePeek.callbacks.onUpdate?.({ translationX: -80 });
        closeGesturePeek.callbacks.onEnd?.({ velocityX: -600 });
      });
      act(() => {
        getProgressSV().value = 0.02;
        flushReactions();
      });
      expect(mockMountedLog).toEqual(['mount:Today', 'unmount:Today', 'mount:Project:p1']);
      expect(mockActiveStageTarget).toBeNull();
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('Reduce Motion closes and switches immediately without spring or stage view', async () => {
    mockReduceMotion = true;
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      act(() => {
        mockHandle.open();
      });
      expect(getProgressSV().value).toBe(1);
      expect(mockSpringCalls.length).toBe(0);

      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });

      expect(mockSpringCalls.length).toBe(0);
      expect(getProgressSV().value).toBe(0);
      expect(mockActiveStageTarget).toBeNull();
      expect(mockMountedLog).toEqual(['mount:Today', 'unmount:Today', 'mount:AllConversations']);
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('iPad portrait overlay protects drawer-initiated close from MainPaneProvider onNavigation and commits pending target on rotation', async () => {
    Object.defineProperty(Platform, 'isPad', { configurable: true, get: () => true });
    mockFixed = false;
    mockExpanded = false;
    mockMainPaneCtrl = {
      goToday: jest.fn(),
      goDocs: jest.fn(),
      goMiniApps: jest.fn(),
      goAllConversations: jest.fn(),
      goProject: jest.fn(),
      openChat: jest.fn(),
      setSwipeBackEnabled: jest.fn(),
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      mockSpringCalls = [];

      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });
      expect(mockSpringCalls.length).toBe(1);
      expect(mockActiveStageTarget).toEqual({ kind: 'allConversations' });

      act(() => {
        mockPaneProps.onNavigation();
      });
      expect(getProgressSV().value).toBe(1);
      expect(mockMainPaneCtrl.goAllConversations).not.toHaveBeenCalled();

      mockFixed = true;
      mockExpanded = true;
      act(() => {
        renderer.update(<DrawerShell />);
      });
      expect(mockMainPaneCtrl.goAllConversations).toHaveBeenCalledTimes(1);
      expect(getProgressSV().value).toBe(0);
      expect(mockActiveStageTarget).toBeNull();
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('RootStack blur commits pending target and clears stage; Android BackHandler ignores presses while closing', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    Object.defineProperty(Platform, 'Version', { value: 36, configurable: true });
    let backCb: (() => boolean) | null = null;
    const addSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_ev: any, cb: any) => {
      backCb = cb;
      return { remove: jest.fn() };
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<DrawerShell />);
    });

    try {
      openDrawerFully();
      mockSpringCalls = [];
      (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();

      act(() => {
        mockHandle.setActive({ kind: 'allConversations' });
      });
      expect(getCompactClosingSV().value).toBe(true);
      expect(backCb).toBeTruthy();

      act(() => {
        getProgressSV().value = 0.4;
        expect(backCb!()).toBe(true);
      });
      expect(mockSpringCalls.length).toBe(1);
      expect(ReactNativeHapticFeedback.trigger).toHaveBeenCalledTimes(1);

      expect(mockFocusCleanups.length).toBeGreaterThanOrEqual(2);
      act(() => {
        for (const cleanup of mockFocusCleanups) cleanup();
      });
      expect(getProgressSV().value).toBe(0);
      expect(getCompactClosingSV().value).toBe(false);
      expect(mockActiveStageTarget).toBeNull();
      expect(mockMountedLog).toContain('mount:AllConversations');
    } finally {
      addSpy.mockRestore();
      act(() => renderer.unmount());
    }
  });
});
