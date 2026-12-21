/**
 * 对话页右上角「后台任务」入口按钮：
 * - count <= 0 时返回 null（无后台任务不占位、不干扰标题宽度与既有布局）；
 * - 默认作为右上角既有胶囊内的独立 icon button（variant="capsuleSegment"，不套额外圆圈/底色/阴影），
 *   图标右下角挂清晰数字角标（>99 封顶 99+），角标完全位于 48x48 格内，避免被胶囊圆角/overflow 裁切；
 * - iOS 26 玻璃胶囊态（useSystemPress=true）由外层 BouncyGlassCard interactive 统一负责按压形变，
 *   内部用 Pressable 避免嵌套玻璃圆圈或双重缩放；Android / iOS<26 走 AnimatedCircleButton iosForceWorklet。
 */
import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import {
  HEADER_CIRCLE_BTN_SIZE,
  HEADER_CIRCLE_IONICON_SIZE,
  HEADER_CIRCLE_SF_ICON_SIZE,
} from '../theme/layout';
import { shadowCircleButtonThemed } from '../theme/shadows';
import { formatBackgroundTaskBadgeCount } from '../utils/backgroundTasks';
import { AnimatedCircleButton } from './AnimatedCircleButton';

type Props = {
  count: number;
  onPress: () => void;
  /** 视觉形态：默认作为胶囊内独立格（无独立圆圈底色/阴影），兼容保留 circle 形态 */
  variant?: 'capsuleSegment' | 'circle';
  /** iOS 26+ 玻璃胶囊内由整颗 BouncyGlassCard interactive 提供按压缩放，各格使用 Pressable 不重复缩放 */
  useSystemPress?: boolean;
};

export function ChatBackgroundTasksButton({
  count,
  onPress,
  variant = 'capsuleSegment',
  useSystemPress = false,
}: Props) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(
    () => createStyles(colors, isDark, useSystemPress),
    [colors, isDark, useSystemPress],
  );
  const badgeText = formatBackgroundTaskBadgeCount(count);
  if (!badgeText) return null;

  const iconColor = isDark ? '#93c5fd' : '#2563eb';
  const a11yLabel = `后台任务，${count} 个运行中`;
  const a11yHint = '点按查看当前对话的后台任务';
  const a11yValue = { text: String(count) };
  const isSegment = variant === 'capsuleSegment';

  const badgeNode = (
    <View
      testID="chat-bg-tasks-badge"
      style={isSegment ? styles.segmentBadge : styles.circleBadge}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text
        style={isSegment ? styles.segmentBadgeText : styles.circleBadgeText}
        numberOfLines={1}
      >
        {badgeText}
      </Text>
    </View>
  );

  if (isSegment) {
    return (
      <View style={styles.slot} testID="chat-bg-tasks-button-slot">
        {useSystemPress ? (
          <Pressable
            testID="chat-bg-tasks-button"
            style={styles.segmentBtn}
            onPress={onPress}
            accessible
            accessibilityRole="button"
            accessibilityLabel={a11yLabel}
            accessibilityHint={a11yHint}
            accessibilityValue={a11yValue}
          >
            <Ionicons name="time-outline" size={HEADER_CIRCLE_IONICON_SIZE} color={iconColor} />
          </Pressable>
        ) : (
          <AnimatedCircleButton style={styles.segmentBtn} onPress={onPress} iosForceWorklet>
            <View
              testID="chat-bg-tasks-button"
              style={styles.segmentBtn}
              accessible
              accessibilityRole="button"
              accessibilityLabel={a11yLabel}
              accessibilityHint={a11yHint}
              accessibilityValue={a11yValue}
            >
              <Ionicons name="time-outline" size={HEADER_CIRCLE_IONICON_SIZE} color={iconColor} />
            </View>
          </AnimatedCircleButton>
        )}
        {badgeNode}
      </View>
    );
  }

  return (
    <View style={styles.slot} testID="chat-bg-tasks-button-slot">
      <AnimatedCircleButton
        style={styles.circleBtn}
        onPress={onPress}
        iosSfSymbol={{
          name: 'clock',
          size: HEADER_CIRCLE_SF_ICON_SIZE,
          color: iconColor,
        }}
      >
        <View
          testID="chat-bg-tasks-button"
          style={styles.segmentBtn}
          accessible
          accessibilityRole="button"
          accessibilityLabel={a11yLabel}
          accessibilityHint={a11yHint}
          accessibilityValue={a11yValue}
        >
          <Ionicons name="time-outline" size={HEADER_CIRCLE_IONICON_SIZE} color={iconColor} />
        </View>
      </AnimatedCircleButton>
      {badgeNode}
    </View>
  );
}

function createStyles(c: AppColors, isDark: boolean, useSystemPress: boolean) {
  return StyleSheet.create({
    slot: {
      position: 'relative',
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      flexShrink: 0,
    },
    segmentBtn: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      justifyContent: 'center',
      alignItems: 'center',
    },
    circleBtn: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      borderRadius: HEADER_CIRCLE_BTN_SIZE / 2,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: c.surface,
      ...shadowCircleButtonThemed(c),
    },
    /** 胶囊内角标：紧贴时钟图标右下角且完全位于 48×48 格内，不被胶囊圆角/overflow 裁切 */
    segmentBadge: {
      position: 'absolute',
      bottom: 5,
      right: 4,
      minWidth: 16,
      height: 16,
      borderRadius: 8,
      paddingHorizontal: 3.5,
      backgroundColor: isDark ? '#3b82f6' : '#2563eb',
      borderWidth: 1.5,
      borderColor: useSystemPress
        ? isDark
          ? 'rgba(28, 28, 30, 0.65)'
          : 'rgba(255, 255, 255, 0.85)'
        : c.surface,
      justifyContent: 'center',
      alignItems: 'center',
    },
    segmentBadgeText: {
      color: '#ffffff',
      fontSize: 10,
      lineHeight: 12,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      textAlign: 'center',
    },
    circleBadge: {
      position: 'absolute',
      bottom: -2,
      right: -4,
      minWidth: 18,
      height: 18,
      borderRadius: 9,
      paddingHorizontal: 4,
      backgroundColor: isDark ? '#3b82f6' : '#2563eb',
      borderWidth: 1.5,
      borderColor: c.surface,
      justifyContent: 'center',
      alignItems: 'center',
    },
    circleBadgeText: {
      color: '#ffffff',
      fontSize: 11,
      lineHeight: 13,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      textAlign: 'center',
    },
  });
}
