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
    useSharedValue: (value: unknown) => ({ value }),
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
    act(() => jest.advanceTimersByTime(249));
    expect(onRequestClose).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(onRequestClose).toHaveBeenCalledTimes(durationMs <= 300 ? 1 : 0);
  },
);

// 重放 iPhone 的失败 finalize：坐标只用于诊断，不能提供移动证据。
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
  expect(diagnostic).toContain('TAPDIAG-2 b:1 e:0/0 f:0/1 t:1');
  expect(diagnostic).toContain('拒绝 时长:0 位移:0 接管:0 坐标:0');
  expect(diagnostic).toContain('轻触');
  expect(diagnostic).toContain('move:pan moved:false');
  act(() => jest.advanceTimersByTime(250));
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
  expect(tree.root.findByType(Text).props.children).toContain('接管:1');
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

test('toolbar suppression cannot expire during the pending close delay', () => {
  const close = mountVisual(Date.now() - 200);
  beginTap();
  endTap();
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});

test.each([40, 100, 301])('second press cancels first close before its release (%i ms)', duration => {
  const close = mountVisual();
  beginTap();
  endTap();
  act(() => jest.advanceTimersByTime(200));
  beginTap();
  endTap(duration);
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});

test.each([4, 5])('late gesture %i activation cancels pending tap close', index => {
  const close = mountVisual();
  beginTap();
  endTap();
  act(() => currentGestures()[index].handlers.onStart());
  act(() => jest.advanceTimersByTime(500));
  expect(close).not.toHaveBeenCalled();
});
