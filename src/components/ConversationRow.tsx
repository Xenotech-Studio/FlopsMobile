/**
 * 对话列表行 —— 今日页 / 项目页 Chats 共用，保证两处视觉一致。
 * 左：标题（+ 运行中 spinner / 未读 check）+ 下方灰色时间；右：chevron。
 * 自带 paddingHorizontal:16，外层 list 容器不要再加横向 padding（各内容自 padding 架构）。
 */
import React, { useMemo, useState } from 'react';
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
import { InboxAwaitingUserIcon, InboxBgTaskIcon, InboxRunSpinner, InboxUnreadCheck } from './InboxListIndicators';

type Props = {
  title: string;
  /** 灰色时间标签，已格式化；不传 / 空则不显示 */
  timeLabel?: string | null;
  /** 等待用户结构化回应（高风险确认/选择题/授权），最高优先级且打开会话不清除 */
  awaitingUser?: boolean;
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
   * 短暂按压视觉反馈延迟（ms，透传至 Pressable.unstable_pressDelay）：
   * 用于可横滑对话行，避免起手左滑或纵滚在首帧立即闪暗/起波纹；快点抬手仍由 Pressability 自动补亮。
   */
  pressDelayMs?: number;
  /**
   * 仅由 SwipeableConversationRow 使用：在内容差速层内保留右缘状态图标与箭头的精确排版占位，
   * 视觉本体由前景右缘固定层 1:1 跟手渲染（避免双重挂载 spinner，非左滑用法不传则走原路径）。
   */
  hideTrailingIcons?: boolean;
  /** Pin 列表「包含折叠」筛选下用于轻度区分已折叠 Pin 项（不改变普通列表外观） */
  collapsed?: boolean;
  /** 对话正处于持久化 deleting 恢复态（灰态禁用打开，显示删除中徽章） */
  deleting?: boolean;
};

export function ConversationRow({
  title,
  timeLabel,
  awaitingUser,
  running,
  bgRunning,
  unread,
  onPress,
  onLongPress,
  suppressTap,
  onRowPressOverride,
  accessibilityActions,
  onAccessibilityAction,
  pressDelayMs,
  hideTrailingIcons = false,
  collapsed = false,
  deleting = false,
}: Props) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { isRowTapSuppressed } = useRowTapGuard();
  const [showPressedHighlight, setShowPressedHighlight] = useState(false);
  const hasIndicator = Boolean(awaitingUser || running || bgRunning || unread);
  return (
    <Pressable
      style={[styles.row, deleting && styles.rowDeleting, showPressedHighlight && styles.rowPressed]}
      onPressIn={() => {
        // Pin gesture state is read at press time, outside React render.
        setShowPressedHighlight(!deleting && !isRowTapSuppressed() && !suppressTap?.());
      }}
      onPressOut={() => setShowPressedHighlight(false)}
      unstable_pressDelay={pressDelayMs}
      onPress={() => {
        if (deleting) return;
        if (isRowTapSuppressed()) return;
        if (onRowPressOverride?.()) return;
        onPress();
      }}
      onLongPress={deleting ? undefined : onLongPress}
      android_ripple={{ color: colors.surfaceMuted }}
      accessibilityRole="button"
      accessibilityLabel={deleting ? `${title}，删除中` : collapsed ? `${title}，已折叠` : undefined}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
    >
      <View style={styles.main}>
        <View style={styles.titleRow}>
          {collapsed ? (
            <View testID="conversation-row-collapsed-icon">
              <Ionicons name="eye-off-outline" size={14} color={colors.placeholder} />
            </View>
          ) : null}
          <Text style={[styles.title, (collapsed || deleting) && styles.titleCollapsed]} numberOfLines={1}>
            {title}
          </Text>
          {deleting ? (
            <View style={styles.deletingPill} testID="conversation-row-deleting-badge">
              <Text style={styles.deletingPillText}>删除中</Text>
            </View>
          ) : null}
          {/* 优先级 等待用户回应 > agent 在跑 > 后台任务在跑 > 未读，与 Web/Desktop 一致。
              四种状态四个图标：说话气泡内三个点（等待用户回应，浅色白底深灰/深色纯白）/ 转圈（agent 正在答）/
              时钟（agent 没跑但挂着后台任务）/ 对勾（未读）。 */}
          {hideTrailingIcons ? (
            hasIndicator ? (
              <View
                style={
                  !awaitingUser && running
                    ? styles.spinnerPlaceholder
                    : styles.indicatorPlaceholder
                }
              />
            ) : null
          ) : awaitingUser ? (
            <InboxAwaitingUserIcon />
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
    rowDeleting: { opacity: 0.6 },
    deletingPill: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: 'rgba(220, 38, 38, 0.12)',
    },
    deletingPillText: { fontSize: 11, color: '#dc2626', fontWeight: '500' },
    main: { flex: 1, minWidth: 0 },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    /** 字号/字重跟任务行标题统一（LIST_ROW_TITLE_SIZE / 400） */
    title: { flex: 1, minWidth: 0, fontSize: LIST_ROW_TITLE_SIZE, color: c.textPrimary, fontWeight: '400' },
    titleCollapsed: { color: c.textMuted },
    /** 灰色跟任务副标题同一个灰（placeholder） */
    meta: { fontSize: 12, color: c.placeholder, marginTop: 2 },
    spinnerPlaceholder: { width: 14, height: 14 },
    indicatorPlaceholder: { width: 18, height: 18 },
    chevronPlaceholder: { width: 18, height: 18 },
  });
}
