/**
 * 全屏预览一张示意图（visual）。**仍然是实时渲染源码**，不贴预渲染图。
 *
 * ## 放大为什么不糊（这块的核心）
 * 缩放交给 **WebView 自己的页面缩放**（viewport `user-scalable=yes` + `maximum-scale`；
 * Android 侧 `setBuiltInZoomControls` 默认已开）。页面缩放会让浏览器按新比例**重新布局、
 * 重新栅格化**矢量图形，所以放多大边缘都是锐的。
 *
 * 另一条路——像位图查看器那样在 RN 侧给容器套 `transform: scale`——放大的是**已经栅格化好的
 * 那一层纹理**，等于把一张位图拉大，必然模糊。所以这里**不**复用 ZoomableImage：
 * 两者的缩放语义根本不同（矢量重绘 vs 位图采样），硬塞进同一个组件只会得到糊图。
 * 共用的是上层的壳：同一个 Modal、同一个顶栏、同一个 ImageActionSheet。
 *
 * ## 手势分工
 *   · 双指缩放 / 放大后拖动 / 双击缩放 → 全部由 WebView 原生承担（锐利、跟手）
 *   · 下滑关闭 → RN 侧 Pan，但**只在"未缩放且在顶部"时才允许**（靠 onScroll 的
 *     zoomScale / contentOffset 判定）。放大后下滑属于看图平移，绝不能误关。
 *   · 长按 → RN 侧 LongPress（页面侧已用 CSS 关掉系统 callout 与选中）
 *   · 关闭永远还有顶栏按钮与返回键兜底，不把退出的唯一出路押在手势上。
 */
import React from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { WebView } from 'react-native-webview';
import { buildVisualSandboxHtml } from '../../utils/visualSandbox';
import {
  DOUBLE_TAP_MAX_DELAY,
  dismissBackdropOpacity,
  isTapSuppressed,
  isUnzoomedFromScroll,
  shouldDismiss,
  shouldDismissByEdgeSwipe,
} from './zoomMath';

export type ZoomableVisualProps = {
  code: string;
  /** 'svg' | 'html'（其它按 html 处理） */
  mode: string;
  title?: string;
  onRequestClose?: () => void;
  onLongPress?: () => void;
  onDismissProgress?: (opacity: number) => void;
  /** 工具条按钮按下的时间戳（宿主在按钮 onPressIn 写入）；见 TAP_SUPPRESS_MS */
  tapSuppressAt?: SharedValue<number>;
  style?: ViewStyle;
};

export function ZoomableVisual({
  code,
  mode,
  title,
  onRequestClose,
  onLongPress,
  onDismissProgress,
  tapSuppressAt,
  style,
}: ZoomableVisualProps) {
  const isSvg = (mode ?? '').trim().toLowerCase() === 'svg';

  /* svg：零 JS（不插 shim，CSP 也不含 script-src）——矢量图不需要脚本就能渲染和缩放，
     与文档正文内嵌那条链路的安全口径保持一致。
     html：这类 widget 往往靠 JS 画出来，不给 JS 就是白屏；对话卡片内嵌时本来就开着 JS，
     全屏沿用同一口径，不算放宽。 */
  const html = React.useMemo(
    () =>
      buildVisualSandboxHtml({
        mode: isSvg ? 'svg' : 'html',
        code,
        zoomable: true,
        fit: 'screen',
        ...(isSvg ? {} : { shim: HTML_MODE_STUB }),
      }),
    [isSvg, code],
  );

  const ty = useSharedValue(0);
  /** 当前是不是未缩放的初始适配状态（判定见 isUnzoomedFromScroll）。
   *  初值 true —— 刚打开必然是未缩放，此时轻触就该能关掉。 */
  const notZoomed = useSharedValue(true);
  /** 能否下滑关闭 = 未缩放 **且** 在顶部。比轻触关闭多一个条件：
   *  放大后滚到顶部再下滑，意图是继续平移，不该关。 */
  const canDismiss = useSharedValue(false);
  const dismissing = useSharedValue(false);
  /** 左缘返回手势的起手 x */
  const edgeStartX = useSharedValue(0);

  /* 事件体只声明我们真正读的字段，且全部按可选处理 —— zoomScale 只有 iOS 给，
     Android 靠 contentSize/layoutMeasurement 的溢出关系反推（见 isUnzoomedFromScroll）。
     （不用 RN 的 NativeScrollEvent：那份声明把 zoomScale 标成必填，和实际事件体不符。） */
  const onScroll = React.useCallback(
    (e: {
      nativeEvent?: {
        zoomScale?: number;
        contentOffset?: { y?: number };
        contentSize?: { width?: number; height?: number };
        layoutMeasurement?: { width?: number; height?: number };
      };
    }) => {
      const n = e?.nativeEvent;
      if (!n) return;
      const unzoomed = isUnzoomedFromScroll({
        zoomScale: n.zoomScale,
        contentWidth: n.contentSize?.width,
        contentHeight: n.contentSize?.height,
        layoutWidth: n.layoutMeasurement?.width,
        layoutHeight: n.layoutMeasurement?.height,
      });
      const offsetY = n.contentOffset?.y ?? 0;
      notZoomed.value = unzoomed;
      canDismiss.value = unzoomed && offsetY <= 1;
    },
    [notZoomed, canDismiss],
  );

  const reportProgress = React.useCallback(
    (v: number) => onDismissProgress?.(v),
    [onDismissProgress],
  );

  const pan = React.useMemo(
    () =>
      Gesture.Pan()
        // 只认明确向下的拖动，且要走够 24px 才接管 —— 免得轻微滑动就把预览关掉
        .activeOffsetY(24)
        .failOffsetY(-12)
        .onBegin(() => {
          dismissing.value = canDismiss.value && !!onRequestClose;
        })
        .onUpdate((e) => {
          if (!dismissing.value || e.translationY <= 0) return;
          ty.value = e.translationY;
          runOnJS(reportProgress)(dismissBackdropOpacity(e.translationY));
        })
        .onEnd((e) => {
          if (!dismissing.value) return;
          if (shouldDismiss(e.translationY, e.velocityY)) {
            if (onRequestClose) runOnJS(onRequestClose)();
            return;
          }
          ty.value = withTiming(0, { duration: 180 });
          runOnJS(reportProgress)(1);
        }),
    [ty, canDismiss, dismissing, onRequestClose, reportProgress],
  );

  /* 左缘返回：iOS 没有可拦截的系统返回（全屏 Modal 盖住导航栈，边缘返回手势接不到触摸，
     fullScreen 呈现也不回调 onRequestClose），所以在这里模拟一个。
     位图那条是搭在既有 pan 的 onEnd 上（那个 pan 任意方向都会激活）；这条不能那么做 ——
     它的 pan 只认向下（activeOffsetY(24) / failOffsetY(-12)），横向划根本不激活。
     于是单独起一个只认横向的手势，并且 **cancelsTouchesInView(false)**：
     放大态下横向拖动要留给 WebView 平移，我们只旁观、不抢触摸。 */
  const edgeSwipe = React.useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX(24)
        .failOffsetY([-24, 24])
        .cancelsTouchesInView(false)
        .onBegin((e) => {
          edgeStartX.value = e.x;
        })
        .onEnd((e) => {
          if (!notZoomed.value) return; // 放大态：这是平移，不是返回
          if (!shouldDismissByEdgeSwipe(edgeStartX.value, e.translationX, e.velocityX)) return;
          if (onRequestClose) runOnJS(onRequestClose)();
        }),
    [edgeStartX, notZoomed, onRequestClose],
  );

  const longPress = React.useMemo(
    () =>
      Gesture.LongPress()
        .minDuration(380)
        .maxDistance(12)
        .onStart(() => {
          if (onLongPress) runOnJS(onLongPress)();
        }),
    [onLongPress],
  );

  /* 双击在这条链路上是 **WebView 原生**处理的（原生缩放才不糊）。但我们仍要在 RN 侧放一个
     "什么都不做"的双击手势：它的唯一作用是把双击**吃掉**，好让下面的单击在 Exclusive 里
     等它判定失败才落地 —— 否则双击放大/缩回时，第一下就会被当成轻触把预览关掉。 */
  const doubleTapNoop = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .maxDelay(DOUBLE_TAP_MAX_DELAY)
        /* **必须关掉 cancelsTouchesInView**（RNGH 的默认是 YES）：默认值下这个手势一旦识别，
           iOS 会把触摸从底下的 WKWebView 取消掉，于是原生的双击缩放就没了 —— 正好废掉我们
           上一轮"缩放不糊"的实现。关掉之后它只是**旁观**双击：在 GH 内部把双击吃掉、
           让单击不误触发，同时触摸照常送达 WebView 由它完成缩放。 */
        .cancelsTouchesInView(false)
        .onEnd(() => {}),
    [],
  );

  /* 轻触关闭：只在未缩放时生效（与位图查看器同一套规则）。放大态下单击不做事。
     同样不抢 WebView 的触摸（单击对静态 svg 本来无副作用）。 */
  const singleTap = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        .cancelsTouchesInView(false)
        .onEnd(() => {
          if (!notZoomed.value) return;
          if (tapSuppressAt && isTapSuppressed(Date.now(), tapSuppressAt.value)) return;
          if (onRequestClose) runOnJS(onRequestClose)();
        }),
    [notZoomed, onRequestClose, tapSuppressAt],
  );

  /* 与 WebView 原生的缩放/滚动手势**同时**存在：这些只在 WebView 不处理的空档里起作用
     （未缩放时的下滑、按住不动的长按、点击），所以用 Simultaneous 而不是 Race —— 用 Race 会在
     WebView 先认领触摸时永远拿不到。点击类三者之间再用 Exclusive 排序：双击优先于单击。 */
  const gesture = React.useMemo(
    () =>
      Gesture.Simultaneous(pan, edgeSwipe, Gesture.Exclusive(doubleTapNoop, singleTap, longPress)),
    [pan, edgeSwipe, doubleTapNoop, singleTap, longPress],
  );

  const animStyle = useAnimatedStyle(() => ({ transform: [{ translateY: ty.value }] }));

  return (
    <GestureDetector gesture={gesture}>
      {/* collapsable=false：Android 上空壳 View 会被摊平，手势挂不住 */}
      <View style={[styles.root, style]} collapsable={false}>
        <Animated.View style={[styles.fill, animStyle]}>
          <WebView
            source={{ html }}
            originWhitelist={['about:*']}
            javaScriptEnabled={!isSvg}
            domStorageEnabled={false}
            cacheEnabled={false}
            incognito
            /* 缩放/平移要靠它自己的 scrollView，所以这里**必须**开滚动（与内嵌那处相反） */
            scrollEnabled
            bounces={false}
            setBuiltInZoomControls
            setDisplayZoomControls={false}
            scalesPageToFit
            onScroll={onScroll}
            setSupportMultipleWindows={false}
            allowFileAccess={false}
            allowUniversalAccessFromFileURLs={false}
            // 禁止跳外部（放行 about:/data: 初始加载）；CSP 已封网，双保险
            onShouldStartLoadWithRequest={(req) => !/^(https?|file):/i.test(req.url || '')}
            opaque={false}
            backgroundColor="transparent"
            androidLayerType="hardware"
            style={styles.web}
            accessible
            accessibilityLabel={title || '示意图'}
          />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** html 模式的最小垫片：只把 sendPrompt 垫成空实现。
 *  全屏里没有"回注到对话"这件事，但 widget 代码可能在加载时就调它，没有就抛错、可能半张图都画不出来。 */
const HTML_MODE_STUB = `(function(){
  try { if (!window.sendPrompt) window.sendPrompt = function(){ return false; }; } catch (e) {}
})();`;

const styles = StyleSheet.create({
  root: { flex: 1 },
  fill: { flex: 1 },
  web: { flex: 1, backgroundColor: 'transparent' },
});

export default ZoomableVisual;
