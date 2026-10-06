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

// 直接触发组件接到的收尾事件，保留真实的轻触判定和关闭定时器。
test.each([
  { name: 'both missing', end: {}, distance: 0, closes: true, reason: '轻触' },
  {
    name: 'x missing at boundary',
    end: { y: 114 },
    distance: 14,
    closes: true,
    reason: '轻触',
  },
  {
    name: 'x missing with y movement',
    end: { y: 115 },
    distance: 15,
    closes: false,
    reason: '位移超',
  },
  {
    name: 'y missing with x movement',
    end: { x: 115 },
    distance: 15,
    closes: false,
    reason: '位移超',
  },
  {
    name: 'invalid x',
    end: { x: NaN, y: 100 },
    distance: NaN,
    closes: false,
    reason: '坐标非法',
  },
  {
    name: 'pan takeover',
    end: {},
    distance: 0,
    takeover: 0,
    closes: false,
    reason: '接管',
  },
  {
    name: 'edge takeover',
    end: {},
    distance: 0,
    takeover: 1,
    closes: false,
    reason: '接管',
  },
  {
    name: 'pinch takeover',
    end: {},
    distance: 0,
    takeover: 4,
    closes: false,
    reason: '接管',
  },
  {
    name: 'long press',
    end: {},
    distance: 0,
    duration: 301,
    closes: false,
    reason: '时长超/非法',
  },
])(
  '$name: missing coordinates never erase available movement evidence',
  scenario => {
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
    const gestures = tree.root.findByType(GestureDetector).props.gesture;
    const tap = gestures[3].handlers;
    act(() => tap.onBegin({ x: 100, y: 100 }));
    if (scenario.takeover !== undefined) {
      act(() => gestures[scenario.takeover as number].handlers.onStart());
    }
    const durationMs = scenario.duration ?? 80;
    act(() => jest.advanceTimersByTime(durationMs));
    act(() => tap.onFinalize(scenario.end, false));
    expect(synthesize).toHaveBeenLastCalledWith({
      durationMs,
      distance: scenario.distance,
      moved: scenario.takeover !== undefined,
    });
    const diagnostic = tree.root.findByType(Text).props.children;
    expect(diagnostic).toContain('TAPDIAG-2 b:1 e:0/0 f:0/1');
    expect(diagnostic).toContain(scenario.reason);
    expect(diagnostic).toContain(`ms:${durationMs} rawD:NaN`);
    expect(diagnostic).toContain(
      `d:${scenario.distance} moved:${scenario.takeover !== undefined}`,
    );
    expect(diagnostic).toContain(
      `拒绝 时长:${durationMs > 300 ? 1 : 0} 位移:${
        scenario.distance > 14 ? 1 : 0
      }` +
        ` 接管:${scenario.takeover !== undefined ? 1 : 0} 坐标:${
          Number.isNaN(scenario.distance) ? 1 : 0
        }`,
    );
    if (!('x' in scenario.end)) expect(diagnostic).toContain('x:-');
    act(() => jest.advanceTimersByTime(250));
    expect(onRequestClose).toHaveBeenCalledTimes(scenario.closes ? 1 : 0);
  },
);
