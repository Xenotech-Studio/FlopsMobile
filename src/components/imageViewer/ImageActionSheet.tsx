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
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppTheme } from '../../context/ThemeContext';

export type ImageAction = {
  label: string;
  onPress: () => void;
  destructive?: boolean;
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
  const insets = useSafeAreaInsets();
  const progress = useSharedValue(0);

  React.useEffect(() => {
    progress.value = withTiming(visible ? 1 : 0, { duration: visible ? 200 : 140 });
  }, [visible, progress]);

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: (1 - progress.value) * 320 }],
  }));
  const backdropStyle = useAnimatedStyle(() => ({ opacity: progress.value }));

  if (!visible) return null;

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose}>
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, backdropStyle]} />
        {/* 背景整块可点关闭；面板本身不接这层的点击 */}
        <Pressable style={styles.backdropHit} onPress={onClose} accessibilityLabel="关闭操作面板" />
        <Animated.View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, 10) },
            sheetStyle,
          ]}
        >
          <View style={[styles.group, { backgroundColor: colors.surface }]}>
            {actions.map((a, i) => (
              <React.Fragment key={a.label}>
                {i > 0 ? (
                  <View style={[styles.sep, { backgroundColor: colors.borderMuted }]} />
                ) : null}
                <Pressable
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
                  <Text
                    style={[
                      styles.rowText,
                      { color: a.destructive ? colors.danger : colors.textPrimary },
                    ]}
                  >
                    {a.label}
                  </Text>
                </Pressable>
              </React.Fragment>
            ))}
          </View>
          <Pressable
            style={[styles.group, styles.cancelGroup, { backgroundColor: colors.surface }]}
            onPress={onClose}
          >
            <Text style={[styles.rowText, styles.cancelText, { color: colors.textPrimary }]}>
              取消
            </Text>
          </Pressable>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.45)' },
  backdropHit: { ...StyleSheet.absoluteFillObject },
  sheet: { paddingHorizontal: 10, gap: 8 },
  group: { borderRadius: 14, overflow: 'hidden' },
  cancelGroup: { marginTop: 0 },
  row: { paddingVertical: 15, alignItems: 'center', justifyContent: 'center' },
  rowText: { fontSize: 16 },
  cancelText: { fontWeight: '600', paddingVertical: 15 },
  sep: { height: StyleSheet.hairlineWidth, marginHorizontal: 0 },
});

export default ImageActionSheet;
