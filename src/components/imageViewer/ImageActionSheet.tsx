/**
 * 图片长按操作面板（底部弹出）。
 *
 * ## 为什么自己写而不用 @gorhom/bottom-sheet
 * 仓里到处在用 gorhom，但它的 BottomSheetModal 走的是 BottomSheetModalProvider 提供的 portal，
 * 而那个 Provider 挂在 NavigationContainer 里（App.tsx）。本面板要能在**全屏 Modal 之上**弹出
 * （全屏看图时长按），portal 的宿主在 Modal 外层 → 面板会被 Modal 盖住甚至根本不出现。
 * 所以这里用「自带 transparent Modal + reanimated 滑入」的最小实现：在不在全屏 Modal 里都能用，
 * 没有层级坑，总共也就几十行。
 *
 * 视觉与交互对齐仓内既有 sheet（圆角、分组、取消独立一组、点背景关闭）。
 */
import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../../context/ThemeContext';
import { shadowSheet } from '../../theme/shadows';

export type ImageAction = {
  label: string;
  onPress: () => void;
  destructive?: boolean;
  icon?: string;
};

export function ImageActionSheet({
  visible,
  actions,
  onClose,
}: {
  visible: boolean;
  actions: ImageAction[];
  onClose: () => void;
}) {
  const { colors } = useAppTheme();
  const progress = useSharedValue(0);

  React.useEffect(() => {
    progress.value = withTiming(visible ? 1 : 0, {
      duration: visible ? 200 : 140,
    });
  }, [visible, progress]);

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: (1 - progress.value) * 320 }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.value }));

  if (!visible) return null;

  return (
    <Modal
      visible
      transparent
      animationType="none"
      supportedOrientations={[
        'portrait',
        'portrait-upside-down',
        'landscape-left',
        'landscape-right',
      ]}
      onRequestClose={onClose}
    >
      {/* Measure the presented window's safe area again when it rotates. */}
      <SafeAreaProvider>
        <Animated.View
          style={[
            styles.backdrop,
            { backgroundColor: colors.modalBackdrop },
            backdropStyle,
          ]}
        />
        {/* 背景整块可点关闭；面板本身不接这层的点击 */}
        <Pressable
          style={styles.backdropHit}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="关闭操作面板"
        />
        <SafeAreaView style={styles.root} pointerEvents="box-none">
          <Animated.View
            style={[styles.sheet, sheetStyle]}
            accessibilityViewIsModal
            onAccessibilityEscape={onClose}
          >
            <ScrollView
              style={[
                styles.group,
                styles.actions,
                { backgroundColor: colors.surface },
              ]}
              bounces={false}
            >
              {actions.map((a, i) => (
                <React.Fragment key={a.label}>
                  {i > 0 ? (
                    <View
                      style={[
                        styles.sep,
                        { backgroundColor: colors.borderMuted },
                      ]}
                    />
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={a.label}
                    style={({ pressed }) => [
                      styles.row,
                      pressed ? { backgroundColor: colors.surfaceMuted } : null,
                    ]}
                    onPress={() => {
                      // 先关面板再执行：动作可能自己弹系统分享菜单，两个 present 叠一起 iOS 会吞掉
                      onClose();
                      a.onPress();
                    }}
                  >
                    {a.icon ? (
                      <Ionicons
                        name={a.icon}
                        size={22}
                        color={
                          a.destructive ? colors.danger : colors.textSecondary
                        }
                      />
                    ) : null}
                    <Text
                      style={[
                        styles.rowText,
                        styles.actionText,
                        {
                          color: a.destructive
                            ? colors.danger
                            : colors.textPrimary,
                        },
                      ]}
                    >
                      {a.label}
                    </Text>
                  </Pressable>
                </React.Fragment>
              ))}
            </ScrollView>
            <Pressable
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.group,
                styles.cancelGroup,
                {
                  backgroundColor: pressed
                    ? colors.surfaceMuted
                    : colors.surface,
                },
              ]}
              onPress={onClose}
            >
              <Text
                style={[
                  styles.rowText,
                  styles.cancelText,
                  { color: colors.textPrimary },
                ]}
              >
                取消
              </Text>
            </Pressable>
          </Animated.View>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end', padding: 12 },
  backdrop: { ...StyleSheet.absoluteFillObject },
  backdropHit: { ...StyleSheet.absoluteFillObject },
  sheet: {
    width: '100%',
    maxWidth: 480,
    maxHeight: '100%',
    alignSelf: 'center',
    gap: 10,
    ...shadowSheet,
  },
  group: { borderRadius: 24, borderCurve: 'continuous', overflow: 'hidden' },
  actions: { flexGrow: 0, flexShrink: 1 },
  cancelGroup: {
    minHeight: 56,
    padding: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    minHeight: 60,
    paddingVertical: 17,
    paddingHorizontal: 20,
    gap: 14,
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowText: { fontSize: 17, lineHeight: 24 },
  actionText: { flex: 1 },
  cancelText: { fontWeight: '600', textAlign: 'center' },
  sep: { height: StyleSheet.hairlineWidth, marginHorizontal: 20 },
});

export default ImageActionSheet;
