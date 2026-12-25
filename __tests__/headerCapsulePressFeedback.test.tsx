/**
 * 多按钮顶栏胶囊内 AnimatedCircleButton（旧 iOS iosForceWorklet & Android 真实路径）单图标按压变浅测试：
 * - 不 mock AnimatedCircleButton 本身，直接驱动真实 RNGH Tap 手势的 onBegin / onFinalize / onEnd；
 * - 验证按压独立性（仅被按图标变浅，同胶囊兄弟图标保持 opacity=1）、取消/松手即刻恢复、disabled 复位；
 * - 验证未传 pressOpacity 的独立圆钮完全不受影响。
 */
import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

type TapHandlers = {
  onBegin?: () => void;
  onFinalize?: () => void;
  onEnd?: (e: unknown, success: boolean) => void;
};

const capturedGestures: TapHandlers[] = [];

jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: {
    Tap: () => {
      const handlers: TapHandlers = {};
      capturedGestures.push(handlers);
      const chain: any = {
        enabled: () => chain,
        maxDuration: () => chain,
        maxDistance: () => chain,
        hitSlop: () => chain,
        onBegin: (fn: () => void) => {
          handlers.onBegin = fn;
          return chain;
        },
        onFinalize: (fn: () => void) => {
          handlers.onFinalize = fn;
          return chain;
        },
        onEnd: (fn: (e: unknown, success: boolean) => void) => {
          handlers.onEnd = fn;
          return chain;
        },
      };
      return chain;
    },
  },
}));

jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return {
    __esModule: true,
    default: {
      View: RNView,
    },
    useSharedValue: (initial: unknown) => ReactLib.useRef({ value: initial }).current,
    useAnimatedStyle: (read: () => Record<string, unknown>) => {
      const style = read();
      for (const key of Object.keys(style)) {
        Object.defineProperty(style, key, {
          enumerable: true,
          configurable: true,
          get: () => read()[key],
        });
      }
      return style;
    },
    withSpring: (v: unknown) => v,
    runOnJS: (fn: (...args: any[]) => void) => fn,
  };
});

jest.mock('../src/flowdoc-native-input/spec/BouncyButtonViewNativeComponent', () => {
  const ReactLib = require('react');
  const { View: RNView } = require('react-native');
  return (props: any) => ReactLib.createElement(RNView, props, props.children);
});

import { AnimatedCircleButton } from '../src/components/AnimatedCircleButton';
import { HEADER_CAPSULE_ICON_PRESS_OPACITY } from '../src/theme/layout';

describe('AnimatedCircleButton per-icon capsule pressOpacity (real Android / iosForceWorklet path)', () => {
  const origOS = Platform.OS;

  beforeEach(() => {
    capturedGestures.length = 0;
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: origOS });
  });

  test('同胶囊两颗图标按压完全独立：按下左侧仅左侧轻微变浅，松开/取消（含不触发 onEnd）立即恢复 1', () => {
    const onPressA = jest.fn();
    const onPressB = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <View testID="capsule">
          <AnimatedCircleButton
            style={{ width: 44, height: 48 }}
            onPress={onPressA}
            iosForceWorklet
            pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
          >
            <Text>A</Text>
          </AnimatedCircleButton>
          <AnimatedCircleButton
            style={{ width: 48, height: 48 }}
            onPress={onPressB}
            iosForceWorklet
            pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
          >
            <Text>B</Text>
          </AnimatedCircleButton>
        </View>,
      );
    });

    expect(capturedGestures).toHaveLength(2);
    const [btnA, btnB] = tree.root.findAllByType(AnimatedCircleButton);
    const viewA = btnA.findAllByType(View)[0];
    const viewB = btnB.findAllByType(View)[0];

    // 静息态两颗均为 1
    expect(StyleSheet.flatten(viewA.props.style).opacity).toBe(1);
    expect(StyleSheet.flatten(viewB.props.style).opacity).toBe(1);

    // 按下 A：仅 A 变浅至 0.52，B 仍为 1
    expect(HEADER_CAPSULE_ICON_PRESS_OPACITY).toBe(0.52);
    act(() => {
      capturedGestures[0].onBegin?.();
    });
    expect(StyleSheet.flatten(viewA.props.style).opacity).toBe(HEADER_CAPSULE_ICON_PRESS_OPACITY);
    expect(StyleSheet.flatten(viewB.props.style).opacity).toBe(1);

    // 手势被取消（手指移出/系统打断：仅触发 onFinalize，不触发 onEnd）→ 立刻恢复 1 且不误触发 onPress
    act(() => {
      capturedGestures[0].onFinalize?.();
    });
    expect(StyleSheet.flatten(viewA.props.style).opacity).toBe(1);
    expect(StyleSheet.flatten(viewB.props.style).opacity).toBe(1);
    expect(onPressA).not.toHaveBeenCalled();

    // 正常点击 B：仅 B 变浅 → 松开恢复 1 并触发 onPressB
    act(() => {
      capturedGestures[1].onBegin?.();
    });
    expect(StyleSheet.flatten(viewA.props.style).opacity).toBe(1);
    expect(StyleSheet.flatten(viewB.props.style).opacity).toBe(HEADER_CAPSULE_ICON_PRESS_OPACITY);
    act(() => {
      capturedGestures[1].onEnd?.({}, true);
      capturedGestures[1].onFinalize?.();
    });
    expect(StyleSheet.flatten(viewB.props.style).opacity).toBe(1);
    expect(onPressB).toHaveBeenCalledTimes(1);

    act(() => {
      tree.unmount();
    });
  });

  test('旧 iOS (Platform.OS=ios + iosForceWorklet) 同样支持按压变浅，disabled 中途置 true 立即复位，独立圆钮（无 pressOpacity）不受影响', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const onPress = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <View testID="root">
          <AnimatedCircleButton
            style={{ width: 48, height: 48 }}
            onPress={onPress}
            iosForceWorklet
            pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
          >
            <Text>capsule-seg</Text>
          </AnimatedCircleButton>
          <AnimatedCircleButton
            style={{ width: 48, height: 48 }}
            onPress={onPress}
            iosForceWorklet
          >
            <Text>standalone</Text>
          </AnimatedCircleButton>
        </View>,
      );
    });

    const [segBtn, standaloneBtn] = tree.root.findAllByType(AnimatedCircleButton);
    const segView = segBtn.findAllByType(View)[0];
    const standaloneView = standaloneBtn.findAllByType(View)[0];

    act(() => {
      capturedGestures[0].onBegin?.();
      capturedGestures[1].onBegin?.();
    });
    expect(StyleSheet.flatten(segView.props.style).opacity).toBe(HEADER_CAPSULE_ICON_PRESS_OPACITY);
    // 独立圆钮未传 pressOpacity → opacity 不被修改
    expect(StyleSheet.flatten(standaloneView.props.style).opacity).toBeUndefined();

    // 按压中途变为 disabled → 立即复位为 1
    act(() => {
      tree.update(
        <View testID="root">
          <AnimatedCircleButton
            style={{ width: 48, height: 48 }}
            onPress={onPress}
            iosForceWorklet
            disabled
            pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
          >
            <Text>capsule-seg</Text>
          </AnimatedCircleButton>
          <AnimatedCircleButton
            style={{ width: 48, height: 48 }}
            onPress={onPress}
            iosForceWorklet
          >
            <Text>standalone</Text>
          </AnimatedCircleButton>
        </View>,
      );
    });
    expect(StyleSheet.flatten(segView.props.style).opacity).toBe(1);

    act(() => {
      tree.unmount();
    });
  });
});
