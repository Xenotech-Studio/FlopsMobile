import React from 'react';
import { NativeModules, Platform, Vibration } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { DrawerShell } from '../src/screens/shell/DrawerShell';
import { type DrawerHandle } from '../src/screens/shell/DrawerContext';
import { triggerDrawerHaptic } from '../src/utils/pinLiftHaptics';

type CapturedPan = {
  callbacks: Record<string, (...args: any[]) => any>;
};

let mockHandle: DrawerHandle;
let mockCapturedPans: CapturedPan[] = [];

jest.mock('../src/hooks/useResponsive', () => ({
  useResponsive: () => ({
    sidebarShell: false,
    sidebarDefaultOpen: false,
    sidebarWidth: 300,
    expanded: false,
  }),
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({ colors: {}, isDark: false }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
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
  return {
    __esModule: true,
    default: { View },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    interpolateColor: () => '#000',
    useSharedValue: (value: any) => ReactMock.useRef({ value }).current,
    useAnimatedStyle: () => ({}),
    useAnimatedProps: () => ({}),
    useAnimatedReaction: () => {},
    withTiming: (value: any) => value,
    withSpring: (value: any) => value,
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
jest.mock('../src/screens/shell/DrawerTargetStageView', () => ({ DrawerTargetStageView: () => null }));
jest.mock('../src/screens/TodayScreen', () => ({ TodayScreen: () => null }));
jest.mock('../src/screens/ProjectScreen', () => ({ ProjectScreen: () => null }));
jest.mock('../src/screens/DocsScreen', () => ({ DocsScreen: () => null }));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/screens/MiniAppListScreen', () => ({ MiniAppListScreen: () => null }));
jest.mock('../src/screens/AllConversationsScreen', () => ({ AllConversationsScreen: () => null }));
jest.mock('../src/navigation/MainPaneNavigator', () => ({ MainPaneNavigator: () => null }));
jest.mock('../src/screens/shell/MainPaneContext', () => ({
  MainPaneProvider: ({ children }: any) => children,
  useMainPaneController: () => null,
  useMainPaneIsSecondary: () => false,
  useMainPaneDocsTreeOpen: () => null,
}));

const originalOS = Platform.OS;
const originalVersion = Platform.Version;
const originalFlopsHaptics = NativeModules.FlopsHapticsModule;

function setPlatform(os: 'ios' | 'android', version: string | number) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  Object.defineProperty(Platform, 'Version', { value: version, configurable: true });
}

afterEach(() => {
  setPlatform(originalOS as 'ios' | 'android', originalVersion);
  if (originalFlopsHaptics === undefined) {
    delete NativeModules.FlopsHapticsModule;
  } else {
    NativeModules.FlopsHapticsModule = originalFlopsHaptics;
  }
  (ReactNativeHapticFeedback.trigger as jest.Mock).mockClear();
  mockCapturedPans = [];
});

test('triggerDrawerHaptic keeps iOS impactLight unchanged and routes Android through native module, API 29+ predefined effects, and API < 29 fallback', () => {
  const hapticTrigger = ReactNativeHapticFeedback.trigger as jest.Mock;
  const vibrateSpy = jest.spyOn(Vibration, 'vibrate').mockImplementation(() => {});

  try {
    // iOS: unchanged impactLight with enableVibrateFallback: true
    setPlatform('ios', '26.0');
    triggerDrawerHaptic('open');
    triggerDrawerHaptic('close');
    triggerDrawerHaptic('threshold');
    expect(hapticTrigger.mock.calls).toEqual([
      ['impactLight', { enableVibrateFallback: true }],
      ['impactLight', { enableVibrateFallback: true }],
      ['impactLight', { enableVibrateFallback: true }],
    ]);
    expect(vibrateSpy).not.toHaveBeenCalled();

    // Android Tier 1: native FlopsHapticsModule present
    const nativeOpen = jest.fn();
    const nativeClose = jest.fn();
    const nativeThreshold = jest.fn();
    NativeModules.FlopsHapticsModule = {
      triggerDrawerOpen: nativeOpen,
      triggerDrawerClose: nativeClose,
      triggerDrawerThreshold: nativeThreshold,
    };
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    triggerDrawerHaptic('open');
    triggerDrawerHaptic('close');
    triggerDrawerHaptic('threshold');
    expect(nativeOpen).toHaveBeenCalledTimes(1);
    expect(nativeClose).toHaveBeenCalledTimes(1);
    expect(nativeThreshold).toHaveBeenCalledTimes(1);
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy).not.toHaveBeenCalled();

    // Android Tier 2: pre-rebuild APK on API >= 29 -> predefined hardware effects (zero 20ms buzz)
    delete NativeModules.FlopsHapticsModule;
    setPlatform('android', 36);
    hapticTrigger.mockClear();
    triggerDrawerHaptic('open');
    triggerDrawerHaptic('close');
    triggerDrawerHaptic('threshold');
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
      ['effectTick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);
    expect(vibrateSpy).not.toHaveBeenCalled();

    // Android Tier 3: pre-rebuild APK on API < 29 -> short single vibration fallback
    setPlatform('android', 28);
    hapticTrigger.mockClear();
    triggerDrawerHaptic('open');
    triggerDrawerHaptic('threshold');
    expect(hapticTrigger).not.toHaveBeenCalled();
    expect(vibrateSpy.mock.calls).toEqual([[8], [6]]);
  } finally {
    vibrateSpy.mockRestore();
  }
});

test('DrawerShell Android button toggle, peek tap, and swipe/flick close each fire exactly one semantic haptic (no onTouchEnd duplicate)', async () => {
  const hapticTrigger = ReactNativeHapticFeedback.trigger as jest.Mock;
  delete NativeModules.FlopsHapticsModule;
  setPlatform('android', 36);

  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<DrawerShell />);
  });

  try {
    // 1) Button toggle open -> single effectHeavyClick
    hapticTrigger.mockClear();
    act(() => mockHandle.toggle());
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);

    // 2) Button toggle close -> single effectHeavyClick
    hapticTrigger.mockClear();
    act(() => mockHandle.toggle());
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);

    // 3) Peek tap close (pure tap without drag) -> single effectHeavyClick
    act(() => mockHandle.open());
    hapticTrigger.mockClear();
    const peekOverlay = renderer.root.find((n) => typeof n.props.onTouchEnd === 'function');
    // closeGesturePeek is created right after handlePan/edgeIntercept/sidebarPan/openGesture (index 4)
    const closeGesturePeek = mockCapturedPans[4];
    expect(closeGesturePeek).toBeDefined();
    act(() => {
      closeGesturePeek.callbacks.onBegin?.();
      peekOverlay.props.onTouchEnd();
    });
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);

    // 4) Fast left flick on peek overlay followed by RN onTouchEnd -> ONLY ONE haptic (no duplicate!)
    act(() => mockHandle.open());
    hapticTrigger.mockClear();
    act(() => {
      closeGesturePeek.callbacks.onBegin?.();
      closeGesturePeek.callbacks.onUpdate?.({ translationX: -20 });
      closeGesturePeek.callbacks.onEnd?.({ velocityX: -650 });
      peekOverlay.props.onTouchEnd();
    });
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectHeavyClick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);

    // 5) Drag past threshold on peek overlay followed by onEnd + RN onTouchEnd -> ONLY ONE threshold tick!
    act(() => mockHandle.open());
    hapticTrigger.mockClear();
    act(() => {
      closeGesturePeek.callbacks.onBegin?.();
      closeGesturePeek.callbacks.onUpdate?.({ translationX: -80 });
      closeGesturePeek.callbacks.onEnd?.({ velocityX: -120 });
      peekOverlay.props.onTouchEnd();
    });
    expect(hapticTrigger.mock.calls).toEqual([
      ['effectTick', { enableVibrateFallback: false, ignoreAndroidSystemSettings: false }],
    ]);
  } finally {
    act(() => renderer.unmount());
  }
});
