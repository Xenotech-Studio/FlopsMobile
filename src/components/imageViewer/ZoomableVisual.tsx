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
 *   · 下滑关闭 / 左缘返回 → RN 侧 Pan（连续类手势在抬手前就提交，实测拿得到识别权）
 *   · 长按 → RN 侧 LongPress（定时器提交，同样拿得到；页面侧已用 CSS 关掉系统 callout）
 *   · 未缩放时轻触关闭 → **自行合成**：把 Tap 只当触摸生命周期探针（onBegin/onFinalize，
 *     实测可靠），轻触与否由时长+位移自己判。**不要**改回 GH 的 Tap 识别结果或 Exclusive：
 *     真机实测 Tap 在抬手那刻会被 WKWebView 挤掉（onEnd 一次都不触发）。详见 tapProbe 注释。
 *   · "是否已放大"有三个来源（onScroll 权威 / pinch 探针保守置位 / 双击按模型翻转），
 *     因为 iOS 不转发 scrollViewDidZoom，onScroll 并不保证到达。详见 zoomedRef 注释。
 *   · 关闭永远还有顶栏按钮与返回键兜底，不把退出的唯一出路押在手势上。
 */
import React from 'react';
import { StyleSheet, Text, View, type ViewStyle } from 'react-native';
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
  TAP_MAX_DURATION_MS,
  TAP_MAX_MOVE_PX,
  dismissBackdropOpacity,
  isSynthesizedTap,
  isUnzoomedFromScroll,
  shouldCloseOnTap,
  shouldDismiss,
  shouldDismissByEdgeSwipe,
} from './zoomMath';

/* 临时诊断：TAPDIAG-2 用于确认本轮 bundle。
 * 保留 b/e/f/t/z/s/zs；拒绝原因独立计数（一次可命中多项）。
 * rawD 仅展示 finalize 原始坐标差，不参与判定；move:pan 标识新版移动探针。
 * 真机确认后单独删除诊断。 */
const TAP_DIAG = true;
const TAP_DIAG_TAG = 'TAPDIAG-2';
type TapDiagKey = 'b' | 'eOk' | 'eFail' | 'fOk' | 'fFail' | 'tap';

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

  /**
   * 「是否已放大」的单一真相源（JS 侧）。
   *
   * ## 为什么不能只靠 onScroll
   * 真机实测 `s:0 / zs:-`：静止打开时 onScroll 一次都不触发。查了 react-native-webview 的
   * iOS 实现（RNCWebViewImpl.m:1047）—— 它**只**转发 `scrollViewDidScroll`，**没有**转发
   * `scrollViewDidZoom`。所以居中的双指缩放完全可能改了 zoomScale 却不产生 scroll 事件，
   * onScroll 作为"放大信号"根本不可靠（事件体里确实带 zoomScale，见 :1073，但它不一定来）。
   *
   * ## 现在的三个来源，按可靠性排序
   *   1. onScroll 的 zoomScale —— **权威**，但只在真的发生滚动时才来。来了就直接覆盖。
   *   2. 观察到双指缩放（Pinch 探针的 onStart）—— 连续类手势在抬手**前**就提交，
   *      与已证实可用的 Pan 同族，所以这个信号拿得到。偏保守：只置 true，不自行清除。
   *   3. 观察到双击 —— 按 WebKit 的双击行为建模成"在 1 ↔ 放大之间翻转"。
   *      这是三者里唯一**建模**的一条，所以只让它翻转，权威读数一到就被覆盖。
   * 宁可停在"已放大"（轻触不关，用户还能按 X / 返回 / 下滑），也不能在放大时误关。
   */
  const zoomedRef = React.useRef(false);
  const atTopRef = React.useRef(true);
  const dismissing = useSharedValue(false);
  /** 左缘返回手势的起手 x */
  const edgeStartX = useSharedValue(0);

  /** 缩放状态唯一落地点：JS ref + worklet 侧 SharedValue 一次写齐，避免两套状态发散 */
  const applyZoomState = React.useCallback(
    (zoomed: boolean, atTop: boolean = atTopRef.current) => {
      zoomedRef.current = zoomed;
      atTopRef.current = atTop;
      notZoomed.value = !zoomed;
      canDismiss.value = !zoomed && atTop;
      notZoomedJs.current = !zoomed;
    },
    [notZoomed, canDismiss],
  );

  const pendingCloseRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapAtRef = React.useRef(0);

  const clearPendingClose = React.useCallback(() => {
    if (pendingCloseRef.current) {
      clearTimeout(pendingCloseRef.current);
      pendingCloseRef.current = null;
    }
  }, []);

  /** 本次触摸的生命周期快照（按下时刻/位置、是否已被拖动类手势接管）。
   *  轻触判定全靠它 + isSynthesizedTap，不依赖 GH 的 Tap 识别裁决。 */
  const touchRef = React.useRef({ t: 0, x: 0, y: 0, moved: false });
  /** 被拖动类手势（pan / edgeSwipe / pinch）接管 → 这一把不是轻触 */
  const markMoved = React.useCallback(() => {
    touchRef.current.moved = true;
    clearPendingClose();
  }, [clearPendingClose]);

  /* ── 诊断（定性后删）────────────────────────────────────────────────── */
  const diagRef = React.useRef({ b: 0, eOk: 0, eFail: 0, fOk: 0, fFail: 0, tap: 0, s: 0, zs: '-',
    duration: 0, distance: 0, moved: 0, invalid: 0, last: '尚未判定',
  });
  const [, setDiagTick] = React.useState(0);
  const diagBump = React.useCallback((k: TapDiagKey) => {
    if (!TAP_DIAG) return;
    diagRef.current[k] += 1;
    setDiagTick((t) => t + 1);
  }, []);
  /* ── 诊断结束 ────────────────────────────────────────────────────────── */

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
      // 权威读数：直接覆盖（含解除 pinch/双击留下的保守闩锁）
      applyZoomState(!unzoomed, offsetY <= 1);
      /* 诊断（定性后删）：记下 scroll 次数与 iOS 实际上报的 zoomScale */
      if (TAP_DIAG) {
        diagRef.current.s += 1;
        diagRef.current.zs =
          typeof n.zoomScale === 'number' ? n.zoomScale.toFixed(2) : 'none';
        setDiagTick((t) => t + 1);
      }
    },
    [applyZoomState],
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
        .onStart(() => {
          runOnJS(markMoved)();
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
    [ty, canDismiss, dismissing, onRequestClose, reportProgress, markMoved],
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
        .onStart(() => {
          runOnJS(markMoved)();
        })
        .onEnd((e) => {
          if (!notZoomed.value) return; // 放大态：这是平移，不是返回
          if (!shouldDismissByEdgeSwipe(edgeStartX.value, e.translationX, e.velocityX)) return;
          if (onRequestClose) runOnJS(onRequestClose)();
        }),
    [edgeStartX, notZoomed, onRequestClose, markMoved],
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
   * 轻触关闭 —— **自行合成，不用 GH 的 Tap 识别结果**。
   *
   * 真机实测（TAPDIAG-1 b:1 e:0/0 f:0/1）：Tap 的 onBegin 会触发，但 onEnd **一次都不触发**，
   * 只在 onFinalize 收到一次失败 —— 即 Tap 在抬手那一刻被 WKWebView 的识别器挤掉了。
   * 原因见 RNTapHandler.m:131-139（Tap 只在 interactionsEnded 里置 Ended，恰与 WebKit 的
   * 识别器同刻竞争）+ RNGestureHandler.mm:562 / :513-516（对外来识别器既不互让也无失败依赖）。
   *
   * 所以这里只把 Tap 当**触摸生命周期探针**用：onBegin = 按下、onFinalize = 抬手/收尾，
   * 这两个回调实测可靠。是不是轻触由 isSynthesizedTap 自己判（时长 + 位移 + 有没有被
   * 拖动类手势接管），完全不依赖 GH 的识别裁决。
   *
   * 判定边界：
   *   · 时长 > 300ms  → 不算轻触（让给 380ms 的长按面板，两者不重叠）
   *   · 任意方向 Pan 达到 14px → 不算轻触（不读 finalize 坐标）
   *   · 期间 pan / edgeSwipe / pinch 任一接管过 → 不算轻触
   *   · 放大态        → 算轻触但**不关闭**（shouldCloseOnTap 的硬边界）
   *   · 双击第一下    → 延迟 250ms 落地，第二下按下即取消（并按模型翻转缩放态）
   */
  // 换图/卸载时别留下一个会把新预览关掉的定时器
  React.useEffect(() => clearPendingClose, [clearPendingClose, html]);

  /** 观察到双指缩放：保守置"已放大"，只有 onScroll 的权威读数能解除 */
  const markPinched = React.useCallback(() => {
    markMoved();
    applyZoomState(true);
  }, [applyZoomState, markMoved]);

  const onTouchDown = React.useCallback((x: number, y: number) => {
    // 第二下可能按到第一下的关闭期限之后才抬手，必须在按下时取消。
    clearPendingClose();
    touchRef.current = { t: Date.now(), x, y, moved: false };
  }, [clearPendingClose]);

  const onTouchUp = React.useCallback(
    (x: number | undefined, y: number | undefined) => {
      const st = touchRef.current;
      if (!st.t) return; // 没有配对的按下（例如换图期间）
      const beganAt = st.t; // st 与 touchRef.current 同址，清零前保存按下时刻
      touchRef.current.t = 0;
      // iPhone 的失败 finalize 会给 (0, 0)，只保留作诊断，绝不拿它算位移。
      // 位移由原生任意方向 Pan 的 minDistance 门槛观察，接管信号锁存在 moved。
      const durationMs = Date.now() - beganAt;
      const distance = 0;
      const accepted = isSynthesizedTap({ durationMs, distance, moved: st.moved });
      if (TAP_DIAG) {
        const reasons: string[] = [];
        if (!accepted) {
          if (!(durationMs >= 0) || durationMs > TAP_MAX_DURATION_MS) {
            diagRef.current.duration += 1;
            reasons.push('时长超/非法');
          }
          if (st.moved) {
            diagRef.current.moved += 1;
            reasons.push('接管');
          }
        }
        const rawDx = (x ?? NaN) - st.x;
        const rawDy = (y ?? NaN) - st.y;
        diagRef.current.last =
          `${accepted ? '轻触' : reasons.join('+')} x:${x ?? '-'} y:${y ?? '-'}` +
          `\nms:${durationMs} rawD:${Math.sqrt(rawDx * rawDx + rawDy * rawDy)}` +
          `\nd:- move:pan moved:${st.moved}`;
        setDiagTick((t) => t + 1);
      }
      if (!accepted) return;
      if (TAP_DIAG) diagBump('tap');

      const now = Date.now();
      const prev = lastTapAtRef.current;
      lastTapAtRef.current = now;
      clearPendingClose();
      if (beganAt - prev < DOUBLE_TAP_MAX_DELAY) {
        /* 双击的第二下：WebView 会在 1 ↔ 放大之间切换，按这个模型翻转我们的缩放态。
           这是三个信号里唯一"建模"的一条，onScroll 的权威读数一到就会覆盖它。 */
        applyZoomState(!zoomedRef.current);
        return;
      }
      // 在落地前也检查一次，避免工具条抑制窗口在 250ms 等待期间过期。
      if (!shouldCloseOnTap({
        zoomed: zoomedRef.current,
        now,
        suppressedAt: tapSuppressAt ? tapSuppressAt.value : 0,
      })) return;
      pendingCloseRef.current = setTimeout(() => {
        pendingCloseRef.current = null;
        if (
          !shouldCloseOnTap({
            zoomed: zoomedRef.current,
            now: Date.now(),
            suppressedAt: tapSuppressAt ? tapSuppressAt.value : 0,
          })
        ) {
          return;
        }
        onRequestClose?.();
      }, DOUBLE_TAP_MAX_DELAY);
    },
    [applyZoomState, clearPendingClose, diagBump, onRequestClose, tapSuppressAt],
  );

  /** 触摸生命周期探针：只用 onBegin / onFinalize（实测可靠），不看 Tap 的识别结果 */
  const tapProbe = React.useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        // 不抢 WebView 的触摸：原生缩放/双击缩放必须照常工作
        .cancelsTouchesInView(false)
        .onBegin((e) => {
          if (TAP_DIAG) runOnJS(diagBump)('b');
          runOnJS(onTouchDown)(e.x, e.y);
        })
        .onEnd((_e, success) => {
          // 实测这里不会被调到；留着仅为诊断交叉验证（定性后可删）
          if (TAP_DIAG) runOnJS(diagBump)(success ? 'eOk' : 'eFail');
        })
        .onFinalize((e, success) => {
          if (TAP_DIAG) runOnJS(diagBump)(success ? 'fOk' : 'fFail');
          runOnJS(onTouchUp)(e.x, e.y);
        }),
    [diagBump, onTouchDown, onTouchUp],
  );

  /** 双指缩放探针：只观察、不接管（cancelsTouchesInView(false)），用来置"已放大" */
  const pinchProbe = React.useMemo(
    () =>
      Gesture.Pinch()
        .cancelsTouchesInView(false)
        .onStart(() => {
          runOnJS(markPinched)();
        }),
    [markPinched],
  );

  /** 任意方向移动探针：现有下滑/右划的方向限制会漏掉上划、左划。
   * 本地 RNGH 的 RNPanHandler.m 用 translation 的平方长度比较 minDistSq，
   * 达到门槛即激活；只用 onStart，不依赖抬手事件里的任何坐标。 */
  const movementProbe = React.useMemo(
    () => Gesture.Pan()
      .minDistance(TAP_MAX_MOVE_PX)
      .cancelsTouchesInView(false)
      .onStart(() => {
        runOnJS(markMoved)();
      }),
    [markMoved],
  );

  /* 全部 Simultaneous：这些手势只在 WebView 不处理的空档里起作用，彼此也不该互斥。
     **不用 Exclusive** —— 它会给手势加延迟识别，在 WebView 之上必输（上一轮的教训）。 */
  const gesture = React.useMemo(
    () => Gesture.Simultaneous(pan, edgeSwipe, longPress, tapProbe, pinchProbe, movementProbe),
    [pan, edgeSwipe, longPress, tapProbe, pinchProbe, movementProbe],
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
        {/* 诊断条（定性后删）：pointerEvents=none，不参与任何手势 */}
        {TAP_DIAG ? (
          <View style={styles.diag} pointerEvents="none">
            <Text style={styles.diagText}>
              {`${TAP_DIAG_TAG} b:${diagRef.current.b} e:${diagRef.current.eOk}/${diagRef.current.eFail}` +
                ` f:${diagRef.current.fOk}/${diagRef.current.fFail}` +
                ` t:${diagRef.current.tap} z:${zoomedRef.current ? 1 : 0}` +
                ` s:${diagRef.current.s} zs:${diagRef.current.zs}` +
                `\n拒绝 时长:${diagRef.current.duration} 位移:${diagRef.current.distance}` +
                ` 接管:${diagRef.current.moved} 坐标:${diagRef.current.invalid}` +
                `\n${diagRef.current.last}`}
            </Text>
          </View>
        ) : null}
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
  /* 诊断条（定性后删） */
  diag: {
    position: 'absolute',
    top: 54,
    left: 8,
    right: 8,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 4,
    backgroundColor: 'rgba(255,0,0,0.78)',
  },
  diagText: { color: '#fff', fontSize: 11, fontWeight: '600' },
  root: { flex: 1 },
  fill: { flex: 1 },
  web: { flex: 1, backgroundColor: 'transparent' },
});

export default ZoomableVisual;
