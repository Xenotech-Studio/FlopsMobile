import React from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

/** Modal 原生无动画呈现；只淡出不参与命中测试的遮罩，内容从挂载起就可交互。
 * 不把手势容器 opacity 从 0 动画到 1：iOS 会跳过 alpha 接近 0 的视图命中测试。 */
export function PreviewEntrance({ children, color }: { children: React.ReactNode; color: string }) {
  const coverOpacity = useSharedValue(1);
  React.useEffect(() => {
    coverOpacity.value = withTiming(0, { duration: 180 });
    return () => cancelAnimation(coverOpacity);
  }, [coverOpacity]);
  const coverStyle = useAnimatedStyle(() => ({ opacity: coverOpacity.value }));
  return (
    <View style={styles.root}>
      {children}
      <Animated.View
        testID="preview-entrance-cover"
        pointerEvents="none"
        style={[StyleSheet.absoluteFillObject, { backgroundColor: color }, coverStyle]}
      />
    </View>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
