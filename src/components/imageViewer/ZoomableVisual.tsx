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
 *   · 未缩放时轻触关闭 → RN 侧 Tap，**立刻识别**，单/双击的区分放在自己的 JS 定时器里。
 *     不能用 Gesture.Exclusive 等双击判定失败：那会给单击加 250ms 延迟，而这个手势挂在
 *     WKWebView 之上、与 WebKit 的识别器是"谁先识别谁赢"的关系，延迟的那个必输 ——
 *     真机上表现就是"点一下没反应"。详见 singleTap 处注释。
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
  /** 同一个结论的 JS 侧镜像：轻触关闭的判定跑在 JS 定时器里（见 handleTap），读不了 shared value */
  const notZoomedJs = React.useRef(true);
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
      // 轻触关闭的判定跑在 JS 定时器里（见 handleTap），所以同一个结论也镜像一份到 ref
      notZoomedJs.current = unzoomed;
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

  /**
   * 轻触关闭。
   *
   * ## 为什么单/双击的区分**不能**交给 Gesture.Exclusive（这正是真机上关不掉的原因）
   * 本来的写法是 `Exclusive(双击noop, 单击)`，靠 GH 的 requireToFail 让单击等双击判定失败
   * （约 250ms）才落地。问题是这个手势挂在 **WKWebView 之上**，而 GH 对"外来"手势识别器
   * （WebKit 自己那套）在 RNGestureHandler.mm 里：
   *   · shouldRecognizeSimultaneouslyWithGestureRecognizer → 找不到对应 handler，返回 NO
   *   · shouldRequireFailureOf / shouldBeRequiredToFailBy → handler == nil 也返回 NO
   * 也就是说两边既不互让、也没有失败依赖，UIKit 只能按"谁先识别谁赢、另一个被取消"处理。
   * 而 Exclusive 恰好给我们的单击**人为加了 250ms 延迟** —— 一个被延迟的识别器在这场竞争里
   * 基本必输，于是回调压根不执行，表现就是"未缩放时点一下没反应"。
   *
   * 改法：让单击**立刻**识别（不挂任何 requireToFail），把"是不是双击"的判断搬到我们自己的
   * JS 定时器里 —— 第二下在 250ms 内到达就取消待执行的关闭。WebKit 插不进这个判断，
   * 也不再有延迟识别的劣势。双击缩放仍由 WebView 原生完成（我们不碰、不抢触摸）。
   */
  const pendingCloseRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapAtRef = React.useRef(0);

  const clearPendingClose = React.useCallback(() => {
    if (pendingCloseRef.current) {
      clearTimeout(pendingCloseRef.current);
      pendingCloseRef.current = null;
    }
  }, []);

  // 换图/卸载时别留下一个会把新预览关掉的定时器
  React.useEffect(() => clearPendingClose, [clearPendingClose, html]);

  const handleTap = React.useCallback(() => {
    const now = Date.now();
    const prev = lastTapAtRef.current;
    lastTapAtRef.current = now;
    clearPendingClose();
    // 第二下落在双击窗口内 → 这是双击（WebView 正在缩放），不关
    if (now - prev < DOUBLE_TAP_MAX_DELAY) return;
    pendingCloseRef.current = setTimeout(() => {
      pendingCloseRef.current = null;
      if (!notZoomedJs.current) return; // 放大态：单击不做事，留给拖动看细节
      if (tapSuppressAt && isTapSuppressed(Date.now(), tapSuppressAt.value)) return;
      onRequestClose?.();
    }, DOUBLE_TAP_MAX_DELAY);
  }, [clearPendingClose, onRequestClose, tapSuppressAt]);

  const singleTap = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        /* 不抢 WebView 的触摸：原生缩放/双击缩放要照常工作（RNGH 默认是 YES，会取消底下
           WKWebView 的触摸，上一轮已经踩过这个坑）。 */
        .cancelsTouchesInView(false)
        /* **必须看 success**：onEnd 在手势失败/被取消时也会回调（签名是 (event, success)）。
           不判断的话，按住超过 maxDuration(500ms) 再松手这种"失败的点击"也会把预览关掉。 */
        .onEnd((_e, success) => {
          if (!success) return;
          runOnJS(handleTap)();
        }),
    [handleTap],
  );

  /* 全部用 Simultaneous：这些手势只在 WebView 不处理的空档里起作用（未缩放时的下滑、
     按住不动的长按、点击）。**不再用 Exclusive** —— 它带来的延迟识别正是上面说的 bug 根因。 */
  const gesture = React.useMemo(
    () => Gesture.Simultaneous(pan, edgeSwipe, longPress, singleTap),
    [pan, edgeSwipe, longPress, singleTap],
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
