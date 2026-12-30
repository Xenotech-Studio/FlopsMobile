/**
 * iOS 26+ Liquid Glass 卡片容器 —— UIVisualEffectView + UIGlassEffect 包装。
 *
 * 用法：把任意 React children 包进来；iOS 26 上自动获得：
 *  - Liquid Glass material（半透明 + 折光）
 *  - 按下时系统 interactive scale + 折光（卡片 + 内部 children 一起被放大、原生动画）
 *  - 可选 onPress 回调（tap 识别，不阻挡 children 的 touch——比如 wrap 一个 TextInput
 *    时键盘还能正常 focus）
 *
 * iOS < 26 / Android：native 端 effect = nil（透明 container），上层 callsite 自己处理
 * fallback 视觉（一般用 Platform.OS / IS_IOS_LIQUID_GLASS 分支）。
 *
 * children scaling：React 子 view 由 native 端 mount 到 effectView.contentView 内，系统
 * interactive 形变带着 children 一起 scale。这是 UIVisualEffectView 公开 API 行为、稳定
 * 可靠（比之前 BouncyButton.glassButton 那种 mount-into-button 鲁棒）。
 */
import React, { useCallback, useRef } from 'react';
import {
  Platform,
  Pressable,
  type AccessibilityRole,
  type AccessibilityState,
  type Insets,
  type StyleProp,
  type ViewStyle,
  type NativeSyntheticEvent,
  type GestureResponderEvent,
} from 'react-native';
import Reanimated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { PRESS_SPRING_CONFIG } from '../constants/animation';
import BouncyGlassCardNative from '../flowdoc-native-input/spec/BouncyGlassCardNativeComponent';

/** 与 AnimatedCircleButton / TodayScreen 底部搜索框 / ChatScreen composer 共用同一套松手回弹物理参数。 */
export const GLASS_CAPSULE_RELEASE_SPRING = { mass: 1, stiffness: 220, damping: 14 };

type Props = {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessible?: boolean;
  accessibilityRole?: AccessibilityRole;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: AccessibilityState;
  /** 卡片圆角（pt），capsule 形态传 height/2 */
  cornerRadius?: number;
  /** 是否启用 interactive 按下反馈 + onPress emit（默认 true）。
   *  若用 Reanimated 自驱动整卡 scale（AnimatedBouncyGlassCard），应传 false——
   *  否则系统 contentView scale 会和外层 scale 叠加，内容比卡片边缘放得更大。 */
  interactive?: boolean;
  /** 玻璃 tint 色（hex），缺省 = 系统无 tint */
  tintColor?: string;
  /** iOS 26+ UIGlassEffect 材质风格：'regular'（默认）| 'clear'（更高通透清澈玻璃） */
  glassStyle?: 'regular' | 'clear';
  /** tap 触发；仅 interactive=true 生效 */
  onPress?: () => void;
  /** raw touch 回调（RN 层，所有 host view 通用）；配合 interactive=false 自驱动按压动画 */
  onTouchStart?: (e: GestureResponderEvent) => void;
  onTouchEnd?: (e: GestureResponderEvent) => void;
  onTouchCancel?: (e: GestureResponderEvent) => void;
};

export function BouncyGlassCard({
  children,
  style,
  testID,
  accessible,
  accessibilityRole,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
  cornerRadius = 0,
  interactive = true,
  tintColor,
  glassStyle = 'regular',
  onPress,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
}: Props) {
  const handleNativePress = useCallback(
    (_e: NativeSyntheticEvent<Readonly<{}>>) => {
      onPress?.();
    },
    [onPress],
  );
  return (
    <BouncyGlassCardNative
      testID={testID}
      accessible={accessible}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={accessibilityState}
      style={style}
      interactive={interactive}
      cornerRadius={cornerRadius}
      tintColorHex={tintColor ?? ''}
      glassStyle={glassStyle}
      onGlassPress={handleNativePress}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      {children}
    </BouncyGlassCardNative>
  );
}

/** Reanimated 动画版：animated style 直接打到原生卡片本体（不包额外 View，
 *  不影响内部 FlowDocSlateAdapter autoHeight 测量）。配合 interactive=false +
 *  onTouch* 回调可在 JS 侧统一驱动整卡 scale。 */
export const AnimatedBouncyGlassCard = Reanimated.createAnimatedComponent(BouncyGlassCard);

export type CrossPlatformGlassCapsuleProps = {
  children?: React.ReactNode;
  /** iOS 26+ BouncyGlassCard 宿主布局与阴影（严禁传 overflow:'hidden' / borderRadius / backgroundColor）。 */
  glassStyle?: StyleProp<ViewStyle>;
  /** 可选：UI 线程 Reanimated 动画样式（例如宽度连续伸缩），直接作用于 AnimatedBouncyGlassCard / Android 兜底容器。 */
  animatedGlassStyle?: StyleProp<ViewStyle>;
  /** Android / iOS < 26 视觉等效样式（surface 底色、细边框、圆角与阴影/elevation）。 */
  fallbackStyle?: StyleProp<ViewStyle>;
  /** 胶囊圆角（pt），默认 height / 2。 */
  cornerRadius?: number;
  /** 是否开启按压玻璃质感放大反馈（iOS 26 走 UIGlassEffect interactive，Android / iOS < 26 走 PRESS_SPRING_CONFIG）。 */
  interactive?: boolean;
  /** Android / iOS < 26 按压放大倍率（默认 1.06，宽胶囊保守缩放不挤占相邻浮岛；与 TodayScreen 搜索框同源物理参数）。 */
  pressScale?: number;
  /** iOS 26+ 玻璃 tint 色（hex）。 */
  tintColor?: string;
  /** iOS 26+ 玻璃材质风格。 */
  glassStyleVariant?: 'regular' | 'clear';
  /** Android / iOS < 26 交互模式：
   *  - 'rawTouch'（默认）：raw onTouchStart/End/Cancel 驱动整卡放大，不抢子级 TextInput / Pressable 手势（同 TodayScreen 底部搜索框 / ChatScreen composer）；
   *  - 'pressable'：单动作胶囊按钮（如底部网站标签胶囊），手势取消/横滑时不误触 onPress，支持 hitSlop 与完整无障碍按钮语义。 */
  fallbackTouchMode?: 'rawTouch' | 'pressable';
  disabled?: boolean;
  hitSlop?: number | Insets;
  onPress?: () => void;
  testID?: string;
  accessible?: boolean;
  accessibilityRole?: AccessibilityRole;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: AccessibilityState;
};

/**
 * 跨平台组合胶囊容器（复用项目已调教的 BouncyGlassCard + TodayScreen/ChatScreen 同源按压弹簧）：
 * - iOS 26+：直接挂载原生 BouncyGlassCard（UIVisualEffectView + UIGlassEffect interactive），不叠加遮挡玻璃的不透明内衬；
 * - Android / iOS < 26：以 Reanimated UI 线程弹簧（PRESS_SPRING_CONFIG / GLASS_CAPSULE_RELEASE_SPRING）复刻同款按压放大反馈。
 */
export function CrossPlatformGlassCapsule({
  children,
  glassStyle,
  animatedGlassStyle,
  fallbackStyle,
  cornerRadius = 22,
  interactive = true,
  pressScale = 1.06,
  tintColor,
  glassStyleVariant = 'regular',
  fallbackTouchMode = 'rawTouch',
  disabled = false,
  hitSlop,
  onPress,
  testID,
  accessible,
  accessibilityRole,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
}: CrossPlatformGlassCapsuleProps) {
  const isGlass = Platform.OS === 'ios' && parseFloat(String(Platform.Version)) >= 26;
  const scaleSV = useSharedValue(1);
  const touchActiveRef = useRef(false);
  const pressAnimStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scaleSV.value }],
  }));

  const handlePressIn = useCallback(() => {
    if (!interactive || disabled) return;
    touchActiveRef.current = true;
    scaleSV.value = withSpring(pressScale, PRESS_SPRING_CONFIG);
  }, [interactive, disabled, pressScale, scaleSV]);

  const handlePressOut = useCallback(() => {
    touchActiveRef.current = false;
    scaleSV.value = withSpring(1, GLASS_CAPSULE_RELEASE_SPRING);
  }, [scaleSV]);

  const handleRawTouchEnd = useCallback(() => {
    const wasActive = touchActiveRef.current;
    touchActiveRef.current = false;
    scaleSV.value = withSpring(1, GLASS_CAPSULE_RELEASE_SPRING);
    if (wasActive && !disabled && onPress) {
      onPress();
    }
  }, [disabled, onPress, scaleSV]);

  const mergedA11yState =
    accessibilityState || disabled
      ? { ...accessibilityState, ...(disabled ? { disabled: true } : null) }
      : undefined;

  if (isGlass) {
    if (animatedGlassStyle) {
      return (
        <AnimatedBouncyGlassCard
          testID={testID}
          accessible={accessible}
          accessibilityRole={accessibilityRole}
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          accessibilityState={mergedA11yState}
          style={[glassStyle, animatedGlassStyle]}
          cornerRadius={cornerRadius}
          interactive={interactive && !disabled}
          tintColor={tintColor}
          glassStyle={glassStyleVariant}
          onPress={disabled ? undefined : onPress}
        >
          {children}
        </AnimatedBouncyGlassCard>
      );
    }
    return (
      <BouncyGlassCard
        testID={testID}
        accessible={accessible}
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={mergedA11yState}
        style={glassStyle}
        cornerRadius={cornerRadius}
        interactive={interactive && !disabled}
        tintColor={tintColor}
        glassStyle={glassStyleVariant}
        onPress={disabled ? undefined : onPress}
      >
        {children}
      </BouncyGlassCard>
    );
  }

  if (fallbackTouchMode === 'pressable') {
    return (
      <Reanimated.View style={[pressAnimStyle, animatedGlassStyle]} collapsable={false}>
        <Pressable
          testID={testID}
          accessible={accessible}
          accessibilityRole={accessibilityRole}
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          accessibilityState={mergedA11yState}
          style={fallbackStyle}
          disabled={disabled}
          hitSlop={hitSlop}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          onPress={disabled ? undefined : onPress}
        >
          {children}
        </Pressable>
      </Reanimated.View>
    );
  }

  return (
    <Reanimated.View
      collapsable={false}
      testID={testID}
      accessible={accessible}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={mergedA11yState}
      style={[fallbackStyle, animatedGlassStyle, pressAnimStyle]}
      onTouchStart={handlePressIn}
      onTouchEnd={handleRawTouchEnd}
      onTouchCancel={handlePressOut}
    >
      {children}
    </Reanimated.View>
  );
}
