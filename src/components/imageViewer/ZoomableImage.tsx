/**
 * 可缩放/拖动的图片面板（微信看图那套手势）。**只负责内容，不含 Modal 外壳**——
 * 这样全屏查看器和既有的附件预览弹窗能共用同一套手势，不会出现两份缩放实现。
 *
 * 手势：
 *   · 双指捏合缩放，以手指焦点为锚（focalTranslation），手指底下的像素原地不动
 *   · 放大后单指拖动，边界钳在 panBound 内（拖不出屏幕）
 *   · 双击在 1 ↔ 2.5 倍之间切换，以双击点为锚
 *   · 未放大时单指下滑 = 关闭（跟手渐隐，松手按距离/速度判定）
 *   · 单击关闭（仅未放大时；放大态的单击留给看细节，不误关）
 *   · 长按 → onLongPress（宿主弹 bottom sheet）
 *
 * 几何全部在 zoomMath.ts，带 'worklet' 指令、有单测。这里只做手势接线与动画。
 */
import React from 'react';
import { Image, StyleSheet, View, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import {
  DOUBLE_TAP_MAX_DELAY,
  DOUBLE_TAP_SCALE,
  MAX_SCALE,
  MIN_SCALE,
  clampTranslation,
  dismissBackdropOpacity,
  fitSize,
  focalTranslation,
  isTapSuppressed,
  shouldDismiss,
  shouldDismissByEdgeSwipe,
} from './zoomMath';

export type ZoomableImageProps = {
  uri: string;
  /** 未放大时下滑/单击触发；不传则这两个手势不生效（嵌在非全屏容器里时可以不传） */
  onRequestClose?: () => void;
  /** 长按触发（宿主据此弹操作面板） */
  onLongPress?: () => void;
  /** 跟手渐隐的回调：把 0–1 的不透明度交给宿主去染背景 */
  onDismissProgress?: (opacity: number) => void;
  /** 工具条按钮按下的时间戳（宿主在按钮 onPressIn 写入）；见 TAP_SUPPRESS_MS */
  tapSuppressAt?: SharedValue<number>;
  style?: ViewStyle;
};

export function ZoomableImage({
  uri,
  onRequestClose,
  onLongPress,
  onDismissProgress,
  tapSuppressAt,
  style,
}: ZoomableImageProps) {
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  // 手势开始时的快照（pinch/pan 都要以它为基准，不能边算边读当前值）
  const startScale = useSharedValue(1);
  const startTx = useSharedValue(0);
  const startTy = useSharedValue(0);
  /** 本次单指拖动是否被判成"下滑关闭"（在 onBegin 就定下来，避免中途改语义） */
  const dismissing = useSharedValue(false);
  /** 本次拖动的起手 x（判"左缘返回"用） */
  const startEdgeX = useSharedValue(0);

  /* 视口与图片自然尺寸：worklet 里要用，所以放 shared value。
     这几个是彼此独立的标量，各自直接写即可（不像 TaskFlowChartView 那个"视口三元组"
     必须原子落地——那边三个值互相约束，这里不会出现半套状态导致的错误几何）。 */
  const boxW = useSharedValue(0);
  const boxH = useSharedValue(0);
  const natW = useSharedValue(0);
  const natH = useSharedValue(0);

  const [ready, setReady] = React.useState(false);

  const onLayout = React.useCallback(
    (e: LayoutChangeEvent) => {
      const { width, height } = e.nativeEvent.layout;
      if (width > 0) boxW.value = width;
      if (height > 0) boxH.value = height;
    },
    [boxW, boxH],
  );

  React.useEffect(() => {
    // 换图：复位缩放/位移，否则上一张的放大状态会套到新图上
    scale.value = 1;
    tx.value = 0;
    ty.value = 0;
    setReady(false);
    natW.value = 0;
    natH.value = 0;
    if (!uri) return;
    let cancelled = false;
    Image.getSize(
      uri,
      (w, h) => {
        if (cancelled || !(w > 0) || !(h > 0)) return;
        natW.value = w;
        natH.value = h;
        setReady(true);
      },
      () => {
        // 拿不到自然尺寸（部分 data: / 异常图）：仍然显示，contain 由 RN 自己做，
        // 几何退化成"内容=视口"，缩放仍可用，只是边界按视口算。
        if (!cancelled) setReady(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [uri, scale, tx, ty, natW, natH]);

  const reportProgress = React.useCallback(
    (v: number) => {
      onDismissProgress?.(v);
    },
    [onDismissProgress],
  );

  const pinch = React.useMemo(
    () =>
      Gesture.Pinch()
        .onStart(() => {
          startScale.value = scale.value;
          startTx.value = tx.value;
          startTy.value = ty.value;
        })
        .onUpdate((e) => {
          const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, startScale.value * e.scale));
          // 焦点换算到"相对视口中心"的坐标系，与 focalTranslation 的推导一致
          const fx = e.focalX - boxW.value / 2;
          const fy = e.focalY - boxH.value / 2;
          const t = focalTranslation(fx, fy, startTx.value, startTy.value, startScale.value, next);
          scale.value = next;
          const fit = fitSize(natW.value, natH.value, boxW.value, boxH.value);
          const c = clampTranslation(t.x, t.y, fit.w, fit.h, boxW.value, boxH.value, next);
          tx.value = c.x;
          ty.value = c.y;
        })
        .onEnd(() => {
          // 回弹到合法范围（捏到小于 1 时弹回 1 并居中）
          if (scale.value <= MIN_SCALE) {
            scale.value = withTiming(MIN_SCALE, { duration: 160 });
            tx.value = withTiming(0, { duration: 160 });
            ty.value = withTiming(0, { duration: 160 });
            return;
          }
          const fit = fitSize(natW.value, natH.value, boxW.value, boxH.value);
          const c = clampTranslation(tx.value, ty.value, fit.w, fit.h, boxW.value, boxH.value, scale.value);
          tx.value = withTiming(c.x, { duration: 120 });
          ty.value = withTiming(c.y, { duration: 120 });
        }),
    [scale, tx, ty, startScale, startTx, startTy, boxW, boxH, natW, natH],
  );

  const pan = React.useMemo(
    () =>
      Gesture.Pan()
        .onBegin((e) => {
          startTx.value = tx.value;
          startTy.value = ty.value;
          // 未放大 → 这一把是"下滑关闭"；放大 → 是"拖动看细节"。开头定死，中途不变。
          dismissing.value = scale.value <= MIN_SCALE + 0.01 && !!onRequestClose;
          // 起手位置：用来判"左缘返回"（见 shouldDismissByEdgeSwipe）
          startEdgeX.value = e.x;
        })
        .onUpdate((e) => {
          if (dismissing.value) {
            ty.value = startTy.value + e.translationY;
            // 横向给一点跟手，但不要让图飞出去
            tx.value = startTx.value + e.translationX * 0.4;
            runOnJS(reportProgress)(dismissBackdropOpacity(ty.value));
            return;
          }
          const fit = fitSize(natW.value, natH.value, boxW.value, boxH.value);
          const c = clampTranslation(
            startTx.value + e.translationX,
            startTy.value + e.translationY,
            fit.w,
            fit.h,
            boxW.value,
            boxH.value,
            scale.value,
          );
          tx.value = c.x;
          ty.value = c.y;
        })
        .onEnd((e) => {
          if (dismissing.value) {
            /* 下滑关闭，或从左缘往右拖的"返回"。两者复用同一个 pan：不另起手势就不会和
               既有的捏合/拖动抢识别权。两者都只在未放大时可能发生（dismissing 已含该条件）。 */
            if (
              shouldDismiss(e.translationY, e.velocityY) ||
              shouldDismissByEdgeSwipe(startEdgeX.value, e.translationX, e.velocityX)
            ) {
              if (onRequestClose) runOnJS(onRequestClose)();
              return;
            }
            tx.value = withTiming(0, { duration: 180 });
            ty.value = withTiming(0, { duration: 180 });
            runOnJS(reportProgress)(1);
            return;
          }
          const fit = fitSize(natW.value, natH.value, boxW.value, boxH.value);
          const c = clampTranslation(tx.value, ty.value, fit.w, fit.h, boxW.value, boxH.value, scale.value);
          tx.value = withTiming(c.x, { duration: 120 });
          ty.value = withTiming(c.y, { duration: 120 });
        }),
    [scale, tx, ty, startTx, startTy, dismissing, startEdgeX, boxW, boxH, natW, natH, onRequestClose, reportProgress],
  );

  const doubleTap = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .maxDuration(260)
        // 双击两下之间的最大间隔；它同时决定了单击关闭的落地延迟（见常量注释）
        .maxDelay(DOUBLE_TAP_MAX_DELAY)
        /* 看 success：onEnd 在手势失败/被取消时同样回调（签名 (event, success)） */
        .onEnd((e, success) => {
          if (!success) return;
          if (scale.value > MIN_SCALE + 0.01) {
            scale.value = withTiming(MIN_SCALE, { duration: 180 });
            tx.value = withTiming(0, { duration: 180 });
            ty.value = withTiming(0, { duration: 180 });
            return;
          }
          const fx = e.x - boxW.value / 2;
          const fy = e.y - boxH.value / 2;
          const t = focalTranslation(fx, fy, 0, 0, MIN_SCALE, DOUBLE_TAP_SCALE);
          const fit = fitSize(natW.value, natH.value, boxW.value, boxH.value);
          const c = clampTranslation(t.x, t.y, fit.w, fit.h, boxW.value, boxH.value, DOUBLE_TAP_SCALE);
          scale.value = withTiming(DOUBLE_TAP_SCALE, { duration: 180 });
          tx.value = withTiming(c.x, { duration: 180 });
          ty.value = withTiming(c.y, { duration: 180 });
        }),
    [scale, tx, ty, boxW, boxH, natW, natH],
  );

  /* 轻触关闭：只在**未缩放**（回到初始适配尺寸）时生效 —— 刚打开、双击缩回、或捏合回弹到 1
     都算。放大态下单击不做事，留给拖动平移看细节，避免误关。
     与双击的冲突由下面的 Exclusive 处理：单击要等双击判定失败才落地。 */
  const singleTap = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        /* 看 success：不判断的话，按住超过 maxDuration(500ms) 再松手这种"失败的点击"
           也会把预览关掉 —— 和长按弹面板叠在一起尤其难查。 */
        .onEnd((_e, success) => {
          if (!success) return;
          if (scale.value > MIN_SCALE + 0.01) return;
          if (tapSuppressAt && isTapSuppressed(Date.now(), tapSuppressAt.value)) return;
          if (onRequestClose) runOnJS(onRequestClose)();
        }),
    [scale, onRequestClose, tapSuppressAt],
  );

  const longPress = React.useMemo(
    () =>
      Gesture.LongPress()
        .minDuration(380)
        // 允许手指有一点抖动；超了就让 pan 接管（避免"想拖却弹出菜单"）
        .maxDistance(12)
        .onStart(() => {
          if (onLongPress) runOnJS(onLongPress)();
        }),
    [onLongPress],
  );

  /* 组合：缩放与拖动可同时进行；三个"点击类"手势互斥，双击优先于单击，长按最后。
     长按与 pan 的边界由 maxDistance 分开：按住不动 → 长按；动了 → pan。 */
  const gesture = React.useMemo(
    () => Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap, longPress)),
    [pinch, pan, doubleTap, singleTap, longPress],
  );

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      {/* collapsable=false：Android 上空壳 View 会被摊平，手势挂不住 */}
      <View style={[styles.root, style]} onLayout={onLayout} collapsable={false}>
        <Animated.View style={[styles.fill, animStyle]}>
          {uri ? (
            <Image
              source={{ uri }}
              style={styles.fill}
              resizeMode="contain"
              // 放大时用更清晰的采样；ready 只用来避免首帧闪一下错尺寸
              fadeDuration={ready ? 0 : 150}
            />
          ) : null}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: 'hidden' },
  fill: { flex: 1, width: '100%', height: '100%' },
});

export default ZoomableImage;
