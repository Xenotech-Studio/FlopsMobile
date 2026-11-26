/**
 * 对话删除二次确认弹窗 —— 今日页 / 项目页 Chats 共用。
 * 保持既有视觉与语义（必须显式点「删除」才执行删除，绝不通过滑动直接删除）。
 */
import React, { useMemo } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowMenu } from '../theme/shadows';

type Props = {
  visible: boolean;
  conversationTitle?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
};

export function ConversationDeleteModal({
  visible,
  conversationTitle,
  onCancel,
  onConfirm,
}: Props) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const displayTitle = (conversationTitle && conversationTitle.trim()) || '新对话';

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onCancel}
    >
      <Pressable style={styles.overlay} onPress={onCancel}>
        <View style={styles.center} pointerEvents="box-none">
          <View style={styles.card} onStartShouldSetResponder={() => true}>
            <Text style={styles.title}>删除对话</Text>
            <Text style={styles.body}>
              确定要删除「{displayTitle}」吗？
            </Text>
            <View style={styles.actions}>
              <TouchableOpacity
                style={[styles.btn, styles.btnCancel]}
                onPress={onCancel}
                activeOpacity={0.75}
                accessibilityRole="button"
                accessibilityLabel="取消删除"
              >
                <Text style={styles.btnCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.btn, styles.btnDanger]}
                onPress={onConfirm}
                activeOpacity={0.75}
                accessibilityRole="button"
                accessibilityLabel="确认删除"
              >
                <Text style={styles.btnDangerText}>删除</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Pressable>
    </Modal>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    overlay: { flex: 1, backgroundColor: c.modalBackdrop },
    center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
    card: {
      backgroundColor: c.surface,
      borderRadius: 16,
      padding: 20,
      width: '100%',
      maxWidth: 340,
      borderWidth: 1,
      borderColor: c.borderMuted,
      ...shadowMenu,
    },
    title: { fontSize: 18, fontWeight: '700', color: c.textHeader, marginBottom: 8 },
    body: { fontSize: 15, color: c.textSecondary, lineHeight: 22, marginBottom: 20 },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
    btn: { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 10 },
    btnCancel: { backgroundColor: c.surfaceMuted },
    btnDanger: { backgroundColor: c.roseBg },
    btnCancelText: { fontSize: 16, color: c.textPrimary },
    btnDangerText: { fontSize: 16, fontWeight: '600', color: c.danger },
  });
}
