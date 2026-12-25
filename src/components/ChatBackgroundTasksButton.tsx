/**
 * 对话页右上角「后台任务」入口按钮：
 * - count <= 0 时返回 null（无后台任务不占位、不干扰标题宽度与既有布局）；
 * - 默认作为右上角既有胶囊内的独立 icon button（variant="capsuleSegment"，不套额外圆圈/底色/阴影），
 *   图标与右下角数量文字均沿用顶栏普通图标的中性色（随暗色/浅色主题自动适配），数量为纯文字无圆圈底色，
 *   且完全位于格内，避免被胶囊圆角/overflow 裁切；
 * - iOS 26 玻璃胶囊态（useSystemPress=true）由外层 BouncyGlassCard interactive 统一负责按压形变，
 *   内部用 Pressable 避免嵌套玻璃圆圈或双重缩放；Android / iOS<26 走 AnimatedCircleButton iosForceWorklet。
 */
import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import {
  HEADER_CAPSULE_ICON_PRESS_OPACITY,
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
  /** 视觉形态：默认作为胶囊内独立格（44×48，左补 4pt 使时钟中心对齐胶囊左半圆圆心 24pt，无独立圆圈底色/阴影），兼容保留 circle 形态 */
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
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const badgeText = formatBackgroundTaskBadgeCount(count);
  if (!badgeText) return null;

  const iconColor = colors.textSecondary;
  const a11yLabel = `后台任务，${count} 个运行中`;
  const a11yHint = '点按查看当前对话的后台任务';
  const a11yValue = { text: String(count) };
  const isSegment = variant === 'capsuleSegment';

  const badgeNode = (
    <View
      testID="chat-bg-tasks-badge"
      style={[
        styles.badgeBase,
        badgeText.length === 1
          ? styles.badgeOneDigit
          : badgeText.length === 2
            ? styles.badgeTwoDigits
            : styles.badgeOverflow,
      ]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text
        testID="chat-bg-tasks-badge-text"
        style={[
          styles.badgeText,
          badgeText.length >= 3 ? styles.badgeTextOverflow : null,
        ]}
        numberOfLines={1}
      >
        {badgeText}
      </Text>
    </View>
  );

  const iconWithCount = (
    <View testID="chat-bg-tasks-icon-cluster" style={styles.iconCluster}>
      <Ionicons name="time-outline" size={HEADER_CIRCLE_IONICON_SIZE} color={iconColor} />
      {badgeNode}
    </View>
  );

  if (isSegment) {
    return (
      <View style={styles.segmentSlot} testID="chat-bg-tasks-button-slot">
        {useSystemPress ? (
          <Pressable
            testID="chat-bg-tasks-button"
            style={({ pressed }) => [
              styles.segmentBtn,
              styles.segmentStartPad,
              pressed ? styles.pressedFeedback : null,
            ]}
            onPress={onPress}
            accessible
            accessibilityRole="button"
            accessibilityLabel={a11yLabel}
            accessibilityHint={a11yHint}
            accessibilityValue={a11yValue}
          >
            {iconWithCount}
          </Pressable>
        ) : (
          <AnimatedCircleButton
            style={styles.segmentBtn}
            onPress={onPress}
            iosForceWorklet
            pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
          >
            <View
              testID="chat-bg-tasks-button"
              style={[styles.segmentBtn, styles.segmentStartPad]}
              accessible
              accessibilityRole="button"
              accessibilityLabel={a11yLabel}
              accessibilityHint={a11yHint}
              accessibilityValue={a11yValue}
            >
              {iconWithCount}
            </View>
          </AnimatedCircleButton>
        )}
      </View>
    );
  }

  return (
    <View style={styles.circleSlot} testID="chat-bg-tasks-button-slot">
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
          style={styles.circleInner}
          accessible
          accessibilityRole="button"
          accessibilityLabel={a11yLabel}
          accessibilityHint={a11yHint}
          accessibilityValue={a11yValue}
        >
          {iconWithCount}
        </View>
      </AnimatedCircleButton>
    </View>
  );
}

function createStyles(c: AppColors) {
  const segmentWidth = HEADER_CIRCLE_BTN_SIZE - 4;
  return StyleSheet.create({
    segmentSlot: {
      position: 'relative',
      width: segmentWidth,
      height: HEADER_CIRCLE_BTN_SIZE,
      flexShrink: 0,
    },
    circleSlot: {
      position: 'relative',
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      flexShrink: 0,
    },
    segmentBtn: {
      width: segmentWidth,
      height: HEADER_CIRCLE_BTN_SIZE,
      justifyContent: 'center',
      alignItems: 'center',
    },
    /** 胶囊最左格左补 4pt：时钟视觉中心精准落在距胶囊左端 24pt 的半圆圆心上，与中/右格形成等距分布 */
    segmentStartPad: {
      paddingLeft: 4,
    },
    pressedFeedback: {
      opacity: HEADER_CAPSULE_ICON_PRESS_OPACITY,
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
    circleInner: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      justifyContent: 'center',
      alignItems: 'center',
    },
    /** 20×20 图标定位盒：将纯文字数量直接锚定在时钟右下角外沿，随图标同步按压变浅与缩放且不偏到格边角 */
    iconCluster: {
      position: 'relative',
      width: HEADER_CIRCLE_IONICON_SIZE,
      height: HEADER_CIRCLE_IONICON_SIZE,
      justifyContent: 'center',
      alignItems: 'center',
    },
    /** 纯文字数量：无圆圈底色/描边，左对齐紧贴 20pt 时钟外环右下方（1/2 位与 99+ 均不压时钟笔画且不裁切） */
    badgeBase: {
      position: 'absolute',
    },
    badgeOneDigit: {
      left: 17,
      bottom: -4,
    },
    badgeTwoDigits: {
      left: 16,
      bottom: -5,
    },
    badgeOverflow: {
      left: 15,
      bottom: -6,
    },
    badgeText: {
      color: c.textSecondary,
      fontSize: 10,
      lineHeight: 11,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      includeFontPadding: false,
      textAlign: 'left',
    },
    badgeTextOverflow: {
      fontSize: 9.5,
      lineHeight: 11,
    },
  });
}
