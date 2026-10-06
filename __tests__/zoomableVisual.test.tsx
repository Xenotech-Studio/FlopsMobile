import React from 'react';
import Renderer, { act } from 'react-test-renderer';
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
