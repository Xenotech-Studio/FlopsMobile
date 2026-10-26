import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { ZoomableVisual } from '../src/components/imageViewer/ZoomableVisual';
import * as zoomMath from '../src/components/imageViewer/zoomMath';

jest.mock('react-native-webview', () => ({ WebView: 'WebView' }));
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    runOnJS: (callback: unknown) => callback,
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    useAnimatedStyle: (callback: () => unknown) => callback(),
    withTiming: (value: unknown) => value,
  };
});
jest.mock('react-native-gesture-handler', () => {
  const makeGesture = () => {
    const gesture: Record<string, unknown> = { handlers: {} };
    for (const method of [
      'activeOffsetY',
      'failOffsetY',
      'activeOffsetX',
      'cancelsTouchesInView',
      'minDuration',
      'minDistance',
      'maxDistance',
      'numberOfTaps',
    ]) {
      gesture[method] = () => gesture;
    }
    for (const event of [
      'onBegin',
      'onStart',
      'onUpdate',
      'onEnd',
      'onFinalize',
    ]) {
      gesture[event] = (callback: unknown) => {
        (gesture.handlers as Record<string, unknown>)[event] = callback;
        return gesture;
      };
    }
    return gesture;
  };
  return {
    GestureDetector: 'GestureDetector',
    Gesture: {
      Pan: makeGesture,
      LongPress: makeGesture,
      Tap: makeGesture,
      Pinch: makeGesture,
      Simultaneous: (...gestures: unknown[]) => gestures,
    },
  };
});

let tree: Renderer.ReactTestRenderer;
beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_700_000_000_000);
});
afterEach(() => {
  act(() => tree?.unmount());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test.each([80, 300, 301])(
  'finalize uses the press timestamp after resetting it (%i ms)',
  durationMs => {
    const onRequestClose = jest.fn();
    const synthesize = jest.spyOn(zoomMath, 'isSynthesizedTap');
    act(() => {
      tree = Renderer.create(
        <ZoomableVisual
          code="<svg/>"
          mode="svg"
          onRequestClose={onRequestClose}
        />,
      );
    });
    const tap = tree.root.findByType(GestureDetector).props.gesture[3].handlers;
    act(() => tap.onBegin({ x: 100, y: 100 }));
    act(() => jest.advanceTimersByTime(durationMs));
    // iPhone 的失败收尾也必须合成轻触，不依赖 onEnd 或 success=true。
    act(() => tap.onFinalize({ x: 100, y: 100 }, false));
    expect(synthesize).toHaveBeenLastCalledWith({
      durationMs,
      distance: 0,
      moved: false,
    });
    // 时间戳仍应被消费：重复收尾不能再合成一次。
    act(() => tap.onFinalize({ x: 100, y: 100 }, false));
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledTimes(durationMs <= 300 ? 1 : 0);
  },
);

// 重放 iPhone 的失败 finalize：完全不读坐标，抬手后无需推进定时器即关闭。
test.each([
  { name: 'zero coordinates', end: { x: 0, y: 0 } },
  { name: 'missing coordinates', end: {} },
  { name: 'partial coordinates', end: { y: 900 } },
  { name: 'invalid coordinates', end: { x: NaN, y: Infinity } },
])('$name: finalize cannot reject a stationary tap as movement', ({ end }) => {
  const close = mountVisual();
  const tap = currentGestures()[3].handlers;
  act(() => tap.onBegin({ x: 200, y: 447 }));
  act(() => jest.advanceTimersByTime(79));
  act(() => tap.onFinalize(end, false));
  const diagnostic = tree.root.findByType(Text).props.children;
  expect(diagnostic).toBe('V4 0ms 接受');
  expect(close).toHaveBeenCalledTimes(1);
});

function mountVisual(suppressedAt = 0) {
  const close = jest.fn();
  act(() => {
    tree = Renderer.create(<ZoomableVisual code="<svg/>" mode="svg"
      onRequestClose={close} tapSuppressAt={{ value: suppressedAt } as any} />);
  });
  return close;
}

function currentGestures() {
  return tree.root.findByType(GestureDetector).props.gesture;
}

function beginTap() {
  act(() => currentGestures()[3].handlers.onBegin({ x: 200, y: 447 }));
}

function endTap(duration = 79) {
  act(() => jest.advanceTimersByTime(duration));
  act(() => currentGestures()[3].handlers.onFinalize({ x: 0, y: 0 }, false));
}

test.each([0, 1, 4, 5])('gesture %i takeover still prevents tap dismissal', index => {
  const close = mountVisual();
  beginTap();
  act(() => currentGestures()[index].handlers.onStart());
  endTap();
  expect(tree.root.findByType(Text).props.children).toBe('V4 0ms 拒绝');
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});

test('zoomed scroll state prevents tap dismissal', () => {
  const close = mountVisual();
  act(() => tree.root.findByType('WebView' as any).props.onScroll({
    nativeEvent: { zoomScale: 2 },
  }));
  beginTap();
  endTap();
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});

test('recent toolbar press suppresses immediate tap close', () => {
  const close = mountVisual(Date.now() - 200);
  beginTap();
  endTap();
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});

test('pinch without scroll stays zoomed across repeated taps; authoritative scroll restores closing', () => {
  const close = mountVisual();
  act(() => currentGestures()[4].handlers.onStart());
  expect(tree.root.findByType(Text).props.children).toBe('V4 — 未收到');
  beginTap();
  endTap();
  beginTap();
  endTap();
  expect(close).not.toHaveBeenCalled();
  expect(tree.root.findByType(Text).props.children).toBe('V4 79ms 拒绝');
  act(() => tree.root.findByType('WebView' as any).props.onScroll({
    nativeEvent: { zoomScale: 1 },
  }));
  beginTap();
  endTap();
  expect(close).toHaveBeenCalledTimes(1);
});

test('SVG disables native double tap with no injected JS and retains native pinch and scroll', () => {
  mountVisual();
  const props = tree.root.findByType('WebView' as any).props;
  expect(props.suppressDoubleTapZoom).toBe(true);
  expect(props.javaScriptEnabled).toBe(false);
  expect(props.source.html).not.toContain('<script');
  expect(props.source.html).toContain('touch-action:manipulation');
  expect(props.source.html).toContain('user-scalable=yes');
  expect(props.scrollEnabled).toBe(true);
  expect(props.setBuiltInZoomControls).toBe(true);
});

test.each(['down', 'edge', 'long'])("visual retains %s gesture", kind => {
  const close = jest.fn();
  const long = jest.fn();
  act(() => { tree = Renderer.create(<ZoomableVisual code="<svg/>" mode="svg"
    onRequestClose={close} onLongPress={long} />); });
  act(() => tree.root.findByType('WebView' as any).props.onScroll({
    nativeEvent: { zoomScale: 1, contentOffset: { y: 0 } },
  }));
  const [pan, edge, hold] = currentGestures().map((g: any) => g.handlers);
  beginTap();
  if (kind === 'down') {
    act(() => { pan.onBegin(); pan.onStart(); pan.onEnd({ translationY: 120, velocityY: 0 }); });
  } else if (kind === 'edge') {
    act(() => { edge.onBegin({ x: 10 }); edge.onStart(); edge.onEnd({ translationX: 100, velocityX: 0 }); });
  } else {
    act(() => jest.advanceTimersByTime(380));
    act(() => hold.onStart());
  }
  endTap();
  expect(close).toHaveBeenCalledTimes(kind === 'long' ? 0 : 1);
  expect(long).toHaveBeenCalledTimes(kind === 'long' ? 1 : 0);
});


test.each([0, 16, 50, 150])('visual accepts a tap %ims after mount, before any WebView load/layout event', ms => {
  const close = mountVisual();
  expect(tree.root.findByType(Text).props.children).toBe('V4 — 未收到');
  act(() => jest.advanceTimersByTime(ms));
  beginTap();
  expect(tree.root.findByType(Text).props.children).toBe(`V4 ${ms}ms 按下`);
  endTap(30);
  expect(close).toHaveBeenCalledTimes(1);
  expect(tree.root.findByType(Text).props.children).toBe(`V4 ${ms}ms 接受`);
  expect(tree.root.findByType(Text).props.numberOfLines).toBe(1);
});

test('diagnostic records rejected early taps as well as accepted ones', () => {
  const close = mountVisual(Date.now());
  act(() => jest.advanceTimersByTime(16));
  beginTap();
  endTap(30);
  expect(close).not.toHaveBeenCalled();
  expect(tree.root.findByType(Text).props.children).toBe('V4 16ms 拒绝');
});
