import React from 'react';
import { Platform } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { DrawerShell } from '../src/screens/shell/DrawerShell';
import { type DrawerHandle } from '../src/screens/shell/DrawerContext';

let mockFixed = true;
let mockHandle: DrawerHandle;
let mockPane: any;
let mockWidth: any;
jest.mock('../src/hooks/useResponsive', () => ({ useResponsive: () => ({ sidebarShell: mockFixed, sidebarDefaultOpen: mockFixed, sidebarWidth: 300, expanded: true }) }));
jest.mock('../src/context/ThemeContext', () => ({ useAppTheme: () => ({ colors: {}, isDark: false }) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: { Pan: () => { const chain: any = new Proxy({}, { get: () => () => chain }); return chain; } },
}));
jest.mock('react-native-reanimated', () => {
  const ReactMock = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true, default: { View }, Extrapolation: { CLAMP: 'clamp' },
    useSharedValue: (value: any) => ReactMock.useRef({ value }).current,
    useAnimatedStyle: () => ({}), useAnimatedProps: () => ({}), useAnimatedReaction: () => {},
    withTiming: (value: any) => value, withSpring: (value: any) => value,
    runOnJS: (fn: any) => fn,
  };
});
jest.mock('../src/utils/screenInfo', () => ({ getScreenCornerRadius: async () => 0, inferScreenCornerRadius: () => 0, isSquareScreen: () => true }));
jest.mock('../src/utils/clientCompatBus', () => ({ subscribeClientOutdated: () => () => {} }));
jest.mock('../src/screens/shell/DividerHandle', () => ({ DividerHandle: () => null, dividerHandleStyles: {} }));
jest.mock('../src/screens/shell/ProfileSheet', () => ({ ProfileSheet: () => null }));
jest.mock('../src/screens/shell/DrawerContent', () => ({ DrawerContent: () => { mockHandle = require('../src/screens/shell/DrawerContext').useDrawer(); return null; } }));
jest.mock('../src/screens/TodayScreen', () => ({ TodayScreen: () => null }));
jest.mock('../src/screens/ProjectScreen', () => ({ ProjectScreen: () => null }));
jest.mock('../src/screens/DocsScreen', () => ({ DocsScreen: () => null }));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/screens/MiniAppListScreen', () => ({ MiniAppListScreen: () => null }));
jest.mock('../src/navigation/MainPaneNavigator', () => ({ MainPaneNavigator: () => null }));
jest.mock('../src/screens/shell/MainPaneContext', () => ({
  MainPaneProvider: ({ children, ...props }: any) => { mockPane = props; mockWidth = props.globalSidebarAnimWidth; return children; },
  useMainPaneController: () => null, useMainPaneIsSecondary: () => false, useMainPaneDocsTreeOpen: () => null,
}));
let renderer: TestRenderer.ReactTestRenderer;
beforeEach(async () => {
  jest.useFakeTimers(); mockFixed = true;
  Object.defineProperty(Platform, 'isPad', { configurable: true, get: () => true });
  await act(async () => { renderer = TestRenderer.create(<DrawerShell />); });
});
afterEach(() => { act(() => renderer.unmount()); jest.useRealTimers(); });
function select(kind: 'today' | 'chat' | 'docs') { act(() => mockHandle.setActive({ kind })); }
function advance(ms = 900) { act(() => jest.advanceTimersByTime(ms)); }

test('leaving docs inside 500ms cancels the pending collapse', () => {
  select('docs'); advance(200); select('today'); advance();
  expect(mockWidth.value).toBe(300);
});
test('nested navigation leaving docs invalidates its pending collapse', () => {
  select('docs'); advance(200);
  act(() => mockPane.onActiveChange({ kind: 'today' })); advance();
  expect(mockWidth.value).toBe(300);
});
test('docs closes at 500ms, reopening does not close again, and Today is preserved', () => {
  select('docs'); advance(499); expect(mockWidth.value).toBe(300);
  advance(1); expect(mockWidth.value).toBe(0);
  act(() => mockHandle.open()); advance(); expect(mockWidth.value).toBe(300);
  act(() => mockHandle.close()); select('today'); expect(mockWidth.value).toBe(300);
});
test.each([true, false])('Chat defaults closed and remembers explicit choices independently (fixed=%s)', fixed => {
  mockFixed = fixed; act(() => renderer.update(<DrawerShell />));
  act(() => mockPane.onActiveChange({ kind: 'chat', conversationId: 'a' }));
  expect(mockWidth.value).toBe(0);
  act(() => mockHandle.open()); expect(mockWidth.value).toBe(300);
  act(() => mockPane.onActiveChange({ kind: 'today' })); expect(mockWidth.value).toBe(300);
  act(() => mockPane.onActiveChange({ kind: 'chat', conversationId: 'b' })); expect(mockWidth.value).toBe(300);
  act(() => mockHandle.close()); expect(mockWidth.value).toBe(0);
  act(() => mockPane.onActiveChange({ kind: 'today' })); expect(mockWidth.value).toBe(300);
  act(() => mockPane.onActiveChange({ kind: 'chat', conversationId: 'a' })); expect(mockWidth.value).toBe(0);
});
test('rotation shares memory and project shares Today preference', () => {
  select('chat'); act(() => mockPane.settleGlobalSidebarOpen(false));
  mockFixed = false; act(() => renderer.update(<DrawerShell />)); expect(mockWidth.value).toBe(0);
  select('today'); expect(mockWidth.value).toBe(300);
  act(() => mockHandle.setActive({ kind: 'project', projectId: 'p' }));
  act(() => mockHandle.close()); select('today'); expect(mockWidth.value).toBe(0);
  mockFixed = true; act(() => renderer.update(<DrawerShell />)); expect(mockWidth.value).toBe(0);
});
test('first Chat defaults closed regardless of Today and a new shell forgets explicit choices', () => {
  select('chat'); expect(mockWidth.value).toBe(0);
  select('today'); expect(mockWidth.value).toBe(300);
  select('chat'); expect(mockWidth.value).toBe(0);
  act(() => mockHandle.open()); expect(mockWidth.value).toBe(300);
  act(() => renderer.unmount());
  act(() => { renderer = TestRenderer.create(<DrawerShell />); });
  expect(mockWidth.value).toBe(300);
  act(() => mockHandle.close());
  select('chat'); expect(mockWidth.value).toBe(0);
});
test('rapid docs re-entry gets a fresh deadline and repeated selection keeps it', () => {
  select('docs'); advance(200); select('today'); select('docs');
  advance(300); expect(mockWidth.value).toBe(300);
  select('docs'); advance(199); expect(mockWidth.value).toBe(300);
  advance(1); expect(mockWidth.value).toBe(0);
});
