/**
 * 对话列表行 —— 今日页 / 项目页 Chats 共用，保证两处视觉一致。
 * 左：标题（+ 运行中 spinner / 未读 check）+ 下方灰色时间；右：chevron。
 * 自带 paddingHorizontal:16，外层 list 容器不要再加横向 padding（各内容自 padding 架构）。
 */
import React, { useMemo } from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../context/ThemeContext';
import { useRowTapGuard } from '../context/ConversationContext';
import type { AppColors } from '../theme/appColors';
import { LIST_ROW_TITLE_SIZE } from '../theme/typography';
import { InboxBgTaskIcon, InboxRunSpinner, InboxUnreadCheck } from './InboxListIndicators';

type Props = {
  title: string;
  /** 灰色时间标签，已格式化；不传 / 空则不显示 */
  timeLabel?: string | null;
  /** chat_v2 agent 在跑 */
  running?: boolean;
  /** agent 没跑但会话名下还有后台任务在跑（数据源只有 inbox SSE，见 useBgTaskRunningConvMap） */
  bgRunning?: boolean;
  unread?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  /** 额外实时点击/按下高亮抑制函数（如左滑菜单已展开或刚收起时） */
  suppressTap?: () => boolean;
  /** 点击前拦截（返回 true 表示本次点击已被消费，不再触发 onPress） */
  onRowPressOverride?: () => boolean;
  accessibilityActions?: AccessibilityActionInfo[];
  onAccessibilityAction?: (event: AccessibilityActionEvent) => void;
  /**
   * 仅由 SwipeableConversationRow 使用：在内容差速层内保留右缘状态图标与箭头的精确排版占位，
   * 视觉本体由前景右缘固定层 1:1 跟手渲染（避免双重挂载 spinner，非左滑用法不传则走原路径）。
   */
  hideTrailingIcons?: boolean;
};

export function ConversationRow({
  title,
  timeLabel,
  running,
  bgRunning,
  unread,
  onPress,
  onLongPress,
  suppressTap,
  onRowPressOverride,
  accessibilityActions,
  onAccessibilityAction,
  hideTrailingIcons = false,
}: Props) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  /* 菜单开/刚关时的行点击守卫。必须在 style callback / onPress 里**实时**调用（读 ref 现值），
   *  不能用 render 快照——iOS 原生 UIMenu dismiss→穿透全程不触发 re-render，快照永远滞后而闪一下。 */
  const { isRowTapSuppressed } = useRowTapGuard();
  const hasIndicator = Boolean(running || bgRunning || unread);
  return (
    <Pressable
      style={({ pressed }) => [
        styles.row,
        pressed && !isRowTapSuppressed() && !suppressTap?.() && styles.rowPressed,
      ]}
      onPress={() => {
        if (isRowTapSuppressed()) return;
        if (onRowPressOverride?.()) return;
        onPress();
      }}
      onLongPress={onLongPress}
      android_ripple={{ color: colors.surfaceMuted }}
      accessibilityRole="button"
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
    >
      <View style={styles.main}>
        <View style={styles.titleRow}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          {/* 优先级 agent 在跑 > 后台任务在跑 > 未读，与 Desktop 的 tab 一致。
              三种状态三个图标：转圈（agent 正在答）/ 时钟（agent 没跑但挂着后台任务）/ 对勾（未读）。
              后台任务不能也用转圈——那会让人以为 agent 在答。 */}
          {hideTrailingIcons ? (
            hasIndicator ? (
              <View style={running ? styles.spinnerPlaceholder : styles.indicatorPlaceholder} />
            ) : null
          ) : running ? (
            <InboxRunSpinner />
          ) : bgRunning ? (
            <InboxBgTaskIcon />
          ) : unread ? (
            <InboxUnreadCheck />
          ) : null}
        </View>
        {timeLabel ? (
          <Text style={styles.meta} numberOfLines={1}>
            {timeLabel}
          </Text>
        ) : null}
      </View>
      {hideTrailingIcons ? (
        <View style={styles.chevronPlaceholder} />
      ) : (
        <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
      )}
    </Pressable>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 12,
      paddingHorizontal: 18,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.conversationListSeparator,
    },
    /** 按下：背景压暗（比 activeOpacity 渐隐反馈更强）。iOS 用半透明黑叠色；Android 走 ripple。 */
    rowPressed: { backgroundColor: 'rgba(0,0,0,0.04)' },
    main: { flex: 1, minWidth: 0 },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    /** 字号/字重跟任务行标题统一（LIST_ROW_TITLE_SIZE / 400） */
    title: { flex: 1, minWidth: 0, fontSize: LIST_ROW_TITLE_SIZE, color: c.textPrimary, fontWeight: '400' },
    /** 灰色跟任务副标题同一个灰（placeholder） */
    meta: { fontSize: 12, color: c.placeholder, marginTop: 2 },
    spinnerPlaceholder: { width: 14, height: 14 },
    indicatorPlaceholder: { width: 18, height: 18 },
    chevronPlaceholder: { width: 18, height: 18 },
  });
}
