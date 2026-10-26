import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Image, Text } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useAnimatedStyle } from 'react-native-reanimated';
import { ZoomableImage } from '../src/components/imageViewer/ZoomableImage';

jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  runOnJS: (callback: unknown) => callback,
  useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
  useAnimatedStyle: jest.fn((callback: () => unknown) => callback()),
  withTiming: (value: unknown) => value,
}));
jest.mock('react-native-gesture-handler', () => {
  const makeGesture = () => {
    const gesture: any = { handlers: {}, config: {} };
    for (const method of ['numberOfTaps', 'maxDuration', 'minDuration', 'maxDistance']) {
      gesture[method] = (value: number) => { gesture.config[method] = value; return gesture; };
    }
    for (const event of ['onBegin', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) {
      gesture[event] = (callback: unknown) => { gesture.handlers[event] = callback; return gesture; };
    }
    return gesture;
  };
  return {
    GestureDetector: 'GestureDetector',
    Gesture: {
      Pan: makeGesture, Pinch: makeGesture, Tap: makeGesture, LongPress: makeGesture,
      Simultaneous: (...gestures: unknown[]) => gestures,
    },
  };
});

let tree: Renderer.ReactTestRenderer;
beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_700_000_000_000);
  jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => { success(200, 200); });
});
afterEach(() => {
  act(() => tree?.unmount());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function mount(suppressedAt = 0) {
  const close = jest.fn();
  const long = jest.fn();
  act(() => { tree = Renderer.create(<ZoomableImage uri="test.png" onRequestClose={close}
    onLongPress={long} tapSuppressAt={{ value: suppressedAt } as any} />); });
  const gestures = tree.root.findByType(GestureDetector).props.gesture;
  const [pinch, pan, tap, hold] = gestures.map((g: any) => g.handlers);
  return { close, long, pinch, pan, tap, hold, gestures };
}

function transform() {
  const calls = (useAnimatedStyle as jest.Mock).mock.calls;
  return calls[calls.length - 1][0]().transform;
}

test('single tap closes immediately without a double-tap recognizer or timeout', () => {
  const { tap, close, gestures } = mount();
  expect(gestures).toHaveLength(4);
  expect(gestures[2].config.numberOfTaps).toBe(1);
  act(() => tap.onEnd({}, true));
  expect(close).toHaveBeenCalledTimes(1); // 不推进计时器
  expect(transform()[2].scale).toBe(1);
});

test('failed tap does not close and long press remains independent', () => {
  const { tap, hold, close, long, gestures } = mount();
  expect(gestures[2].config.maxDuration).toBe(300);
  expect(gestures[3].config.minDuration).toBe(380);
  act(() => { hold.onStart(); tap.onEnd({}, false); });
  expect(long).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
});

test('toolbar suppresses immediate close', () => {
  const { tap, close } = mount(Date.now());
  act(() => tap.onEnd({}, true));
  expect(close).not.toHaveBeenCalled();
});

test('pinch zoom and pan remain available; repeated taps never toggle zoom or close while zoomed', () => {
  const { tap, pinch, pan, close } = mount();
  act(() => tree.root.findByProps({ collapsable: false }).props.onLayout({
    nativeEvent: { layout: { width: 200, height: 200 } },
  }));
  act(() => {
    pinch.onStart();
    pinch.onUpdate({ scale: 2, focalX: 100, focalY: 100 });
    pinch.onEnd();
    pan.onBegin({ x: 100 });
    pan.onUpdate({ translationX: 40, translationY: 30 });
    pan.onEnd({ translationX: 40, translationY: 30, velocityX: 0, velocityY: 0 });
    tap.onEnd({}, true);
    tap.onEnd({}, true);
  });
  expect(transform()).toEqual([{ translateX: 40 }, { translateY: 30 }, { scale: 2 }]);
  expect(close).not.toHaveBeenCalled();
  act(() => {
    pinch.onStart();
    pinch.onUpdate({ scale: 0.5, focalX: 100, focalY: 100 });
    pinch.onEnd();
    tap.onEnd({}, true);
  });
  expect(close).toHaveBeenCalledTimes(1);
});

test.each([
  { x: 100, translationX: 0, translationY: 120 },
  { x: 10, translationX: 100, translationY: 0 },
])('retains down/edge dismissal: %o', ({ x, ...translation }) => {
  const { pan, close } = mount();
  act(() => { pan.onBegin({ x }); pan.onEnd({ ...translation, velocityX: 0, velocityY: 0 }); });
  expect(close).toHaveBeenCalledTimes(1);
});


test.each([0, 16, 50, 150])('image accepts a tap %ims after mount without waiting for image size', ms => {
  jest.mocked(Image.getSize).mockImplementation(() => {}); // 加载永不完成
  const { tap, close } = mount();
  expect(tree.root.findByType(Text).props.children).toBe('V4 — 未收到');
  act(() => jest.advanceTimersByTime(ms));
  act(() => tap.onBegin());
  expect(tree.root.findByType(Text).props.children).toBe(`V4 ${ms}ms 按下`);
  act(() => jest.advanceTimersByTime(30));
  act(() => tap.onEnd({}, true));
  expect(close).toHaveBeenCalledTimes(1);
  expect(tree.root.findByType(Text).props.children).toBe(`V4 ${ms}ms 接受`);
  expect(tree.root.findByType(Text).props.numberOfLines).toBe(1);
});

test('image reports a tap rejected before activation', () => {
  const { tap, close } = mount();
  act(() => jest.advanceTimersByTime(16));
  act(() => tap.onBegin());
  act(() => tap.onFinalize({}, false));
  expect(close).not.toHaveBeenCalled();
  expect(tree.root.findByType(Text).props.children).toBe('V4 16ms 拒绝');
});
