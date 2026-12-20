/**
 * 对话页右上角「后台任务」入口按钮：
 * - count <= 0 时返回 null（无后台任务不占位、不干扰标题宽度与既有布局）；
 * - count > 0 时渲染与顶栏圆钮同款的时钟图标按钮（对齐会话列表 InboxBgTaskIcon），
 *   图标右下角挂清晰数字角标（>99 封顶 99+），不含 emoji，含完整无障碍说明。
 */
import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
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
};

export function ChatBackgroundTasksButton({ count, onPress }: Props) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const badgeText = formatBackgroundTaskBadgeCount(count);
  if (!badgeText) return null;

  const iconColor = isDark ? '#93c5fd' : '#2563eb';
  const a11yLabel = `后台任务，${count} 个运行中`;

  return (
    <View
      style={styles.slot}
      testID="chat-bg-tasks-button-slot"
      accessible
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      accessibilityHint="点按查看当前对话的后台任务"
      accessibilityValue={{ text: String(count) }}
    >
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
          style={styles.iconWrap}
          accessible
          accessibilityRole="button"
          accessibilityLabel={a11yLabel}
          accessibilityHint="点按查看当前对话的后台任务"
        >
          <Ionicons name="time-outline" size={HEADER_CIRCLE_IONICON_SIZE} color={iconColor} />
        </View>
      </AnimatedCircleButton>
      <View
        testID="chat-bg-tasks-badge"
        style={styles.badge}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Text style={styles.badgeText} numberOfLines={1}>
          {badgeText}
        </Text>
      </View>
    </View>
  );
}

function createStyles(c: AppColors, isDark: boolean) {
  return StyleSheet.create({
    slot: {
      position: 'relative',
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      flexShrink: 0,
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
    iconWrap: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      justifyContent: 'center',
      alignItems: 'center',
    },
    badge: {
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
    badgeText: {
      color: '#ffffff',
      fontSize: 11,
      lineHeight: 13,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
      textAlign: 'center',
    },
  });
}
