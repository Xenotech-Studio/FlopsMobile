import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import {
  ArchivedConversationListSkeleton,
  ConversationListSkeleton,
  DrawerProjectsSkeleton,
  MiniAppGridSkeleton,
  TaskListSkeleton,
} from '../src/components/Skeleton';

let mockIsDark = false;
let mockReduceMotion = false;
const mockWithRepeat = jest.fn((v: unknown) => v);

jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('react-native-linear-gradient', () => (props: Record<string, unknown>) =>
  require('react').createElement(require('react-native').View, { testID: 'skeleton-shimmer-gradient', ...props }),
);
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  Easing: { inOut: () => (x: number) => x, quad: (x: number) => x },
  cancelAnimation: jest.fn(),
  useReducedMotion: () => mockReduceMotion,
  useSharedValue: (v: unknown) => require('react').useRef({ value: v }).current,
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  withDelay: (_d: number, v: unknown) => v,
  withRepeat: (v: unknown) => mockWithRepeat(v),
  withTiming: (v: unknown) => v,
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const { darkColors, lightColors } = require('../src/theme/appColors');
    return { colors: mockIsDark ? darkColors : lightColors, isDark: mockIsDark };
  },
}));

beforeEach(() => {
  mockIsDark = false;
  mockReduceMotion = false;
  mockWithRepeat.mockClear();
});

test.each([false, true])('all list skeletons render with shimmer in light and dark themes (isDark=%s)', (dark) => {
  mockIsDark = dark;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      <>
        <ConversationListSkeleton testID="conv-sk" count={3} />
        <TaskListSkeleton testID="task-sk" count={3} />
        <ArchivedConversationListSkeleton testID="arch-sk" count={3} />
        <MiniAppGridSkeleton testID="mini-sk" count={4} />
        <DrawerProjectsSkeleton testID="drawer-sk" count={2} />
      </>,
    );
  });

  expect(tree.root.findByProps({ testID: 'conv-sk' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'task-sk' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'arch-sk' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'mini-sk' })).toBeTruthy();
  expect(tree.root.findByProps({ testID: 'drawer-sk' })).toBeTruthy();
  expect(tree.root.findAllByProps({ testID: 'skeleton-shimmer-gradient' }).length).toBeGreaterThan(0);
  expect(mockWithRepeat).toHaveBeenCalled();

  act(() => tree.unmount());
});

test('skeletons fall back to static monochrome blocks under Reduce Motion', () => {
  mockReduceMotion = true;
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      <>
        <TaskListSkeleton testID="task-sk-rm" count={2} />
        <ArchivedConversationListSkeleton testID="arch-sk-rm" count={2} />
        <MiniAppGridSkeleton testID="mini-sk-rm" count={4} />
        <DrawerProjectsSkeleton testID="drawer-sk-rm" count={2} />
      </>,
    );
  });

  expect(tree.root.findAllByProps({ testID: 'skeleton-shimmer-gradient' })).toHaveLength(0);
  expect(mockWithRepeat).not.toHaveBeenCalled();

  act(() => tree.unmount());
});
