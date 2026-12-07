import React, { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Animated, { cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';

const TAB_ACTIVE_ANIM_DURATION = 120;

/* TabBtn —— Android / iOS<26 fallback。布局参考 iOS NativeTabBar（icon 上 / label 下
 *  stacked，capsule 高 60pt），active 视觉对齐 iOS 柔和浅灰/深灰胶囊底 + 对比前景。
 *  使用 Pressable 替代 TouchableOpacity 避免 Android opacity 过渡拖慢感知响应，并用
 *  React.memo 减少父屏重渲染时的无效更新。 */
export const ProjectStyleTabButton = React.memo(function ProjectStyleTabButton({
  label,
  icon,
  active,
  onPress,
  activeBg,
  activeFg,
  inactiveFg,
  accessibilityRole = 'tab',
  holdPressHighlight = false,
  disabled = false,
  hideActiveBg = false,
}: {
  label: string;
  icon: string;
  active: boolean;
  onPress: () => void;
  activeBg: string;
  activeFg: string;
  inactiveFg: string;
  accessibilityRole?: 'tab' | 'button';
  holdPressHighlight?: boolean;
  disabled?: boolean;
  /** 当外层容器自己用共享滑动胶囊绘制选中底色时置 true，仅保留按钮自身的按压反馈与前景着色。 */
  hideActiveBg?: boolean;
}) {
  const fg = active ? activeFg : inactiveFg;
  const isActionButton = accessibilityRole === 'button';
  const reduceMotion = useReducedMotion();

  const v = useSharedValue(active && !hideActiveBg ? 1 : 0);
  useEffect(() => {
    if (isActionButton) {
      if (!holdPressHighlight) {
        cancelAnimation(v);
        v.value = 0;
      }
      return;
    }
    if (hideActiveBg) {
      cancelAnimation(v);
      v.value = 0;
      return;
    }
    if (reduceMotion) {
      cancelAnimation(v);
      v.value = active ? 1 : 0;
      return;
    }
    v.value = withTiming(active ? 1 : 0, { duration: TAB_ACTIVE_ANIM_DURATION });
  }, [active, hideActiveBg, holdPressHighlight, isActionButton, reduceMotion, v]);

  const bgStyle = useAnimatedStyle(() => ({ opacity: v.value }));

  const handlePress = () => {
    if (disabled) return;
    if (isActionButton) {
      cancelAnimation(v);
      v.value = 0.5;
    }
    onPress();
  };

  return (
    <Pressable
      style={tabStyles.btn}
      disabled={disabled}
      onPress={handlePress}
      onPressIn={isActionButton ? () => {
        v.value = reduceMotion ? 0.5 : withTiming(0.5, { duration: 60 });
      } : undefined}
      onPressOut={isActionButton ? () => {
        v.value = reduceMotion ? 0 : withTiming(0, { duration: 120 });
      } : undefined}
      accessibilityRole={accessibilityRole}
      accessibilityState={
        accessibilityRole === 'tab'
          ? { selected: active, disabled }
          : disabled
            ? { disabled }
            : undefined
      }
    >
      <Animated.View
        style={[tabStyles.btnBg, bgStyle, { backgroundColor: activeBg }]}
        pointerEvents="none"
      />
      <View style={tabStyles.btnContent}>
        <Ionicons name={icon as never} size={22} color={fg} />
        <Text style={[tabStyles.label, { color: fg }]} numberOfLines={1}>{label}</Text>
      </View>
    </Pressable>
  );
});

const tabStyles = StyleSheet.create({
  btn: {
    flex: 1,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 999,
    overflow: 'hidden',
  },
  btnBg: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 999 },
  btnContent: {
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    zIndex: 1,
  },
  label: { fontSize: 9, fontWeight: '600' },
});
