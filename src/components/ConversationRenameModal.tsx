/**
 * 重命名对话弹窗 —— 与 ConversationDeleteModal 同套视觉语言，供今日页与项目页共用。
 * 对齐 Desktop RenameConversationModal 规则：trim 后非空、最长 200 字、未改动禁用确认；
 * 提交中保留弹窗并展示错误，不静默吞掉加密对话未解锁等失败原因。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowMenu } from '../theme/shadows';

type Props = {
  visible: boolean;
  initialTitle?: string | null;
  submitting?: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: (nextTitle: string) => void;
};

export function ConversationRenameModal({
  visible,
  initialTitle,
  submitting = false,
  errorMessage = null,
  onCancel,
  onConfirm,
}: Props) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [value, setValue] = useState('');
  const inputRef = useRef<TextInput>(null);

  const normalizedInitial = (initialTitle ?? '').trim();

  useEffect(() => {
    if (!visible) return;
    setValue(normalizedInitial);
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [visible, normalizedInitial]);

  const trimmed = value.trim();
  const canSubmit = !submitting && trimmed.length > 0 && trimmed !== normalizedInitial;

  const handleSubmit = () => {
    if (canSubmit) {
      onConfirm(trimmed);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!submitting) onCancel();
      }}
    >
      <KeyboardAvoidingView
        style={styles.kav}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable
          style={styles.overlay}
          onPress={() => {
            if (!submitting) onCancel();
          }}
        >
          <View style={styles.center} pointerEvents="box-none">
            <View
              style={styles.card}
              onStartShouldSetResponder={() => true}
              testID="conversation-rename-modal"
            >
              <Text style={styles.title}>重命名对话</Text>
              <TextInput
                ref={inputRef}
                testID="conversation-rename-input"
                style={styles.input}
                value={value}
                onChangeText={setValue}
                placeholder="输入新的对话名称"
                placeholderTextColor={colors.placeholder}
                maxLength={200}
                returnKeyType="done"
                editable={!submitting}
                selectTextOnFocus
                onSubmitEditing={handleSubmit}
              />
              {errorMessage ? (
                <Text style={styles.errorText} testID="conversation-rename-error">
                  {errorMessage}
                </Text>
              ) : null}
              <View style={styles.actions}>
                <TouchableOpacity
                  testID="conversation-rename-cancel"
                  style={[styles.btn, styles.btnCancel]}
                  onPress={onCancel}
                  disabled={submitting}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel="取消重命名"
                >
                  <Text style={styles.btnCancelText}>取消</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  testID="conversation-rename-confirm"
                  style={[styles.btn, styles.btnConfirm, !canSubmit && styles.btnDisabled]}
                  onPress={handleSubmit}
                  disabled={!canSubmit}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel="确认重命名"
                >
                  {submitting ? (
                    <ActivityIndicator size="small" color={colors.surface} />
                  ) : (
                    <Text style={styles.btnConfirmText}>确定</Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    kav: { flex: 1 },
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
    title: { fontSize: 18, fontWeight: '700', color: c.textHeader, marginBottom: 12 },
    input: {
      borderWidth: 1,
      borderColor: c.borderMuted,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 15,
      color: c.textPrimary,
      backgroundColor: c.chatScreenBackground,
      marginBottom: 12,
    },
    errorText: {
      fontSize: 13,
      color: c.danger,
      lineHeight: 18,
      marginBottom: 12,
    },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 4 },
    btn: {
      paddingVertical: 10,
      paddingHorizontal: 16,
      borderRadius: 10,
      minWidth: 68,
      alignItems: 'center',
      justifyContent: 'center',
    },
    btnCancel: { backgroundColor: c.surfaceMuted },
    btnConfirm: { backgroundColor: c.textPrimary },
    btnDisabled: { opacity: 0.4 },
    btnCancelText: { fontSize: 16, color: c.textPrimary },
    btnConfirmText: { fontSize: 16, fontWeight: '600', color: c.surface },
  });
}
