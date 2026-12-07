/**
 * ListEmptyState —— 列表空态 / 筛选无结果 / 搜索待输入 / 加载失败态统一组件。
 *
 * 注意：列表加载中统一使用 `Skeleton.tsx` 中的形状匹配骨架屏，不在此组件里展示 loading 图标与文字。
 * 视觉风格遵循应用既有克制黑白灰体系：
 * - 无 emoji、无彩色插画、无重阴影；
 * - 柔和中性圆角底托 + 单色轮廓图标 + 简洁主文案 + 可选轻量副说明；
 * - 仅在当前页面已有明确可用操作时渲染克制的单色胶囊按钮（如「重试」「重置筛选」「清空搜索」「显示已折叠的对话」）。
 * - 默认 `fill=true`（搭配父列表 `contentContainerStyle={{ flexGrow: 1 }}`），在顶部栏与底栏/键盘之间自然视觉居中；
 *   iPad 宽屏下通过 `maxWidth` 限制行宽，避免文字横向拉散。
 */
import React, { useMemo } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';

export type ListEmptyStateTone = 'neutral' | 'error';

export type ListEmptyStateAction = {
  label: string;
  onPress: () => void;
  testID?: string;
  accessibilityLabel?: string;
};

export type ListEmptyStateProps = {
  /** Ionicons 图标名。 */
  icon?: string;
  /** 主标题文案（简洁直白，区分空数据 / 筛选无结果 / 搜索待输入 / 搜索无结果 / 加载失败）。 */
  title: string;
  /** 可选副说明（1–2 行克制提示）。 */
  description?: string | null;
  /** `error` 用于加载失败态，视觉上明确区别于「无数据」。 */
  tone?: ListEmptyStateTone;
  /** 紧凑模式：用于键盘弹起时的搜索面板、日历下方列表等高度受限区域。 */
  compact?: boolean;
  /** 在 flexGrow: 1 的列表容器中占满剩余空间并视觉居中。默认 true。 */
  fill?: boolean;
  /** 仅在当前场景存在直接可用操作时传入。 */
  action?: ListEmptyStateAction | null;
  testID?: string;
  titleTestID?: string;
  style?: StyleProp<ViewStyle>;
};

export function ListEmptyState({
  icon,
  title,
  description,
  tone = 'neutral',
  compact = false,
  fill = true,
  action,
  testID,
  titleTestID,
  style,
}: ListEmptyStateProps) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const isError = tone === 'error';
  const iconSize = compact ? 20 : 24;
  const resolvedIcon = icon ?? (isError ? 'alert-circle-outline' : 'albums-outline');

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        fill && styles.rootFill,
        compact ? styles.rootCompact : styles.rootRegular,
        style,
      ]}
    >
      <View style={styles.content}>
        <View
          style={[
            styles.badge,
            compact && styles.badgeCompact,
            isError && styles.badgeError,
          ]}
        >
          <Ionicons
            name={resolvedIcon as never}
            size={iconSize}
            color={isError ? colors.danger : colors.textMuted}
          />
        </View>
        <Text
          testID={titleTestID}
          style={[styles.title, isError && styles.titleError]}
          accessibilityLiveRegion={isError ? 'polite' : undefined}
        >
          {title}
        </Text>
        {description ? (
          <Text style={styles.description}>{description}</Text>
        ) : null}
        {action ? (
          <Pressable
            testID={action.testID}
            accessibilityRole="button"
            accessibilityLabel={action.accessibilityLabel ?? action.label}
            onPress={action.onPress}
            style={({ pressed }) => [
              styles.actionBtn,
              pressed && styles.actionBtnPressed,
            ]}
          >
            <Text style={styles.actionText}>{action.label}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function createStyles(c: AppColors, isDark: boolean) {
  return StyleSheet.create({
    root: {
      width: '100%',
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 32,
    },
    rootFill: {
      flexGrow: 1,
    },
    rootRegular: {
      paddingTop: 32,
      paddingBottom: 56,
    },
    rootCompact: {
      paddingTop: 20,
      paddingBottom: 28,
    },
    content: {
      width: '100%',
      maxWidth: 300,
      alignItems: 'center',
    },
    badge: {
      width: 52,
      height: 52,
      borderRadius: 16,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.045)',
      marginBottom: 14,
    },
    badgeCompact: {
      width: 44,
      height: 44,
      borderRadius: 14,
      marginBottom: 12,
    },
    badgeError: {
      backgroundColor: c.errorBg,
    },
    title: {
      fontSize: 15,
      fontWeight: '600',
      color: c.textSecondary,
      textAlign: 'center',
      lineHeight: 21,
    },
    titleError: {
      color: c.textPrimary,
    },
    description: {
      marginTop: 6,
      fontSize: 13,
      lineHeight: 19,
      color: c.textMuted,
      textAlign: 'center',
    },
    actionBtn: {
      marginTop: 16,
      minHeight: 36,
      paddingHorizontal: 16,
      paddingVertical: 8,
      borderRadius: 999,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderMuted,
    },
    actionBtnPressed: {
      backgroundColor: c.surfaceMuted,
      opacity: 0.82,
    },
    actionText: {
      fontSize: 13,
      fontWeight: '500',
      color: c.textPrimary,
    },
  });
}
