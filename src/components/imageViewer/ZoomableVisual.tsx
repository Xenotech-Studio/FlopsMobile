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
} from 'react-native-reanimated';
import { WebView } from 'react-native-webview';
import { buildVisualSandboxHtml } from '../../utils/visualSandbox';
import { dismissBackdropOpacity, shouldDismiss } from './zoomMath';

export type ZoomableVisualProps = {
  code: string;
  /** 'svg' | 'html'（其它按 html 处理） */
  mode: string;
  title?: string;
  onRequestClose?: () => void;
  onLongPress?: () => void;
  onDismissProgress?: (opacity: number) => void;
  style?: ViewStyle;
};

export function ZoomableVisual({
  code,
  mode,
  title,
  onRequestClose,
  onLongPress,
  onDismissProgress,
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
  /** 能否下滑关闭：由 onScroll 持续更新（未缩放 + 在顶部）。读不到就保守地不允许。 */
  const canDismiss = useSharedValue(false);
  const dismissing = useSharedValue(false);

  /* 只声明我们真正读的两个字段，而且 **zoomScale 必须按可选处理** ——
     iOS 的 WKWebView scrollView 会给，Android 的事件体里没有这一项。
     读不到就当 1（未缩放）：此时另一个条件 offsetY<=1 仍然把"正在看放大后的图"挡在外面。
     （不用 RN 的 NativeScrollEvent：那份声明把 zoomScale 标成必填，和实际事件体不符。） */
  const onScroll = React.useCallback(
    (e: { nativeEvent?: { zoomScale?: number; contentOffset?: { y?: number } } }) => {
      const n = e?.nativeEvent;
      if (!n) return;
      const zoom = typeof n.zoomScale === 'number' ? n.zoomScale : 1;
      const offsetY = n.contentOffset?.y ?? 0;
      canDismiss.value = zoom <= 1.01 && offsetY <= 1;
    },
    [canDismiss],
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

  /* 与 WebView 原生的缩放/滚动手势**同时**存在：这两个只在 WebView 不处理的空档里起作用
     （未缩放时的下滑、按住不动的长按），所以用 Simultaneous 而不是 Race —— 用 Race 会在
     WebView 先认领触摸时永远拿不到。 */
  const gesture = React.useMemo(
    () => Gesture.Simultaneous(pan, longPress),
    [pan, longPress],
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
