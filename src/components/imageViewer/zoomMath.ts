/**
 * 全屏看图的几何计算。纯函数，**同时给 UI 线程 worklet 和单测用**。
 *
 * 每个函数都带 'worklet' 指令：Reanimated 的 babel 插件据此把它们编进 UI 线程，
 * 而它们在 JS 线程上仍然是普通函数（所以可以直接进 jest）。
 * 几何算错的表现是"图能被拖出屏幕外再也拉不回来"或"双指缩放时图从手指底下跑掉"，
 * 这类 bug 肉眼复现困难、单测却很好锁，所以坚持把数学从手势代码里拆出来。
 */

/** 缩放下限/上限。下限就是 1（= contain 适配尺寸），再小没有意义（留白而已）。 */
export const MIN_SCALE = 1;
export const MAX_SCALE = 6;
/** 双击放大的目标倍数 */
export const DOUBLE_TAP_SCALE = 2.5;
/**
 * 判定双击的最大间隔。**单击关闭的响应速度由它决定**：单击手势要等双击判定失败后才落地，
 * 所以这个值就是"轻触 → 关闭"的感知延迟。默认 500 太迟钝，收到 250 让关闭跟手，
 * 同时仍够一次有意的双击。要调手感就改这里。
 */
export const DOUBLE_TAP_MAX_DELAY = 250;
/**
 * 工具条按钮按下后，这段时间内的单击一律不当作"轻触关闭"。
 *
 * 顶栏的关闭/更多、多图的左右翻页都是浮在画面之上的 Pressable。它们与手势层是**兄弟节点**，
 * 按理说触摸会被它们吃掉、不会漏到下面的手势，但这依赖两个平台的命中测试细节；
 * 与其赌，不如让按钮在 onPressIn（按下，必定早于单击手势的 onEnd）打一个时间戳，
 * 手势侧看到就跳过。多花几行，换"点更多按钮不会顺手把预览关掉"的确定性。
 */
export const TAP_SUPPRESS_MS = 400;
/** 下滑关闭的位移阈值（px） */
export const DISMISS_DISTANCE = 110;
/** 下滑关闭的速度阈值（px/s）——快速一甩也该关掉，不必拖够距离 */
export const DISMISS_VELOCITY = 900;

/**
 * 左缘返回手势的起手区宽度（px）。
 *
 * ## 为什么要自己做这个
 * Android 的物理/手势返回已经被 Modal 的 onRequestClose 接住了（RN 的 Android Modal 是
 * Dialog，返回键由它消费），不需要额外代码。但 iOS **压根没有**可拦截的系统返回：
 * 全屏 Modal 盖住了导航栈，导航控制器的边缘返回手势根本接不到触摸，而 fullScreen 呈现
 * 也不会回调 onRequestClose。所以 iOS 这边是**模拟**一个左缘返回：从屏幕左缘往右拖，
 * 按"返回 = 退出预览这一层"处理。
 */
export const EDGE_SWIPE_WIDTH = 40;
/** 左缘返回的位移阈值（px） */
export const EDGE_SWIPE_DISTANCE = 80;
/** 左缘返回的速度阈值（px/s） */
export const EDGE_SWIPE_VELOCITY = 500;

/**
 * contain 适配：把 natural 尺寸塞进 box，保持比例、不放大也不裁切。
 * 任一边拿不到（0/负/NaN）时返回 box 本身 —— 调用方此时还没量到真实尺寸，
 * 用 box 兜着能让手势逻辑有个合法的边界，不会算出 NaN 传染到 transform。
 */
export function fitSize(
  natW: number,
  natH: number,
  boxW: number,
  boxH: number,
): { w: number; h: number } {
  'worklet';
  if (!(natW > 0) || !(natH > 0) || !(boxW > 0) || !(boxH > 0)) {
    return { w: boxW > 0 ? boxW : 0, h: boxH > 0 ? boxH : 0 };
  }
  const r = Math.min(boxW / natW, boxH / natH);
  return { w: natW * r, h: natH * r };
}

/**
 * 当前缩放下，平移在每个轴上的允许幅度（±该值）。
 * 内容比视口小 → 0（钉在中间，不允许拖走）；比视口大 → 允许拖到边缘刚好贴边。
 */
export function panBound(contentSize: number, boxSize: number, scale: number): number {
  'worklet';
  const scaled = contentSize * scale;
  if (!(scaled > boxSize)) return 0;
  return (scaled - boxSize) / 2;
}

export function clamp(v: number, lo: number, hi: number): number {
  'worklet';
  if (!(hi > lo)) return lo === 0 ? 0 : lo;
  const r = v < lo ? lo : v > hi ? hi : v;
  // 归一 -0 → 0：钳到 -bound 且 bound 为 0 时会得到 -0，虽然参与运算无差别，
  // 但它会让相等判断（含测试里的 toBe/toEqual）出现"看起来一样却不等"的坑。
  return r === 0 ? 0 : r;
}

/**
 * 把平移钳进允许范围。注意 bound 为 0 时结果恒为 0 —— 内容小于视口就居中，
 * 这是"松手后图自动回到正中"的来源。
 */
export function clampTranslation(
  tx: number,
  ty: number,
  contentW: number,
  contentH: number,
  boxW: number,
  boxH: number,
  scale: number,
): { x: number; y: number } {
  'worklet';
  const bx = panBound(contentW, boxW, scale);
  const by = panBound(contentH, boxH, scale);
  return { x: clamp(tx, -bx, bx), y: clamp(ty, -by, by) };
}

/**
 * 以某个焦点为锚缩放后的新平移量 —— 让手指（或双击点）底下的那个像素**原地不动**。
 *
 * 推导：内容点 p 落在屏幕偏移 s = t + p·scale（s/t 都相对视口中心）。
 * 焦点 f 在旧状态对应的内容点是 p = (f − t0)/s0；要它在新状态仍落在 f：
 *   t1 = f − p·s1 = f − (f − t0)·s1/s0
 * 不做这一步的话，缩放总是绕视口中心发生，手指按住的位置会漂走。
 */
export function focalTranslation(
  focalX: number,
  focalY: number,
  startTx: number,
  startTy: number,
  startScale: number,
  nextScale: number,
): { x: number; y: number } {
  'worklet';
  if (!(startScale > 0)) return { x: startTx, y: startTy };
  const k = nextScale / startScale;
  return {
    x: focalX - (focalX - startTx) * k,
    y: focalY - (focalY - startTy) * k,
  };
}

/** 下滑关闭的判定：位移够远**或**甩得够快。 */
export function shouldDismiss(translationY: number, velocityY: number): boolean {
  'worklet';
  return translationY > DISMISS_DISTANCE || velocityY > DISMISS_VELOCITY;
}

/**
 * 下滑过程中的背景不透明度：跟手渐隐，给"往下丢出去"的实感。
 * 只在往下拖时变化；往上拖（负值）保持全黑，避免上滑也把背景拉透。
 */
export function dismissBackdropOpacity(translationY: number): number {
  'worklet';
  if (!(translationY > 0)) return 1;
  const p = translationY / (DISMISS_DISTANCE * 2.5);
  return clamp(1 - p, 0.25, 1);
}

/**
 * 这一把拖动算不算"左缘返回"：必须**从左缘起手**，而且往右拖够远或甩够快。
 *
 * 起手位置是硬条件 —— 不加这条，画面中间随便往右一划就会关掉预览，
 * 和"放大后拖动看细节"直接打架。
 */
export function shouldDismissByEdgeSwipe(
  startX: number,
  translationX: number,
  velocityX: number,
): boolean {
  'worklet';
  if (!(startX >= 0) || startX > EDGE_SWIPE_WIDTH) return false;
  return translationX > EDGE_SWIPE_DISTANCE || velocityX > EDGE_SWIPE_VELOCITY;
}

/* ══════════════════════════════════════════════════════════════════════════
   「轻触」的自行合成
   ──────────────────────────────────────────────────────────────────────────
   示意图全屏那条链路**不能**用 GH 的 Tap 识别结果：真机实测 Tap 在抬手那一刻会被
   WKWebView 的识别器挤掉（onEnd 一次都不触发，只在 onFinalize 收到一次失败）。
   但 onBegin / onFinalize 这两个回调是**实测会触发**的，所以把它们当"按下/抬手"的探针，
   轻触与否由我们自己按时长 + 位移 + 有没有被拖动手势接管来判定。
   ══════════════════════════════════════════════════════════════════════════ */

/** 超过这个时长就不算轻触，让给长按（长按面板在 380ms，两者不重叠） */
export const TAP_MAX_DURATION_MS = 300;
/** 超过这个位移就不算轻触（手指必然有抖动，所以不能要求 0） */
export const TAP_MAX_MOVE_PX = 14;

/** 一次触摸是不是"轻触"。moved = 期间已被 pan/pinch 等拖动类手势接管。 */
export function isSynthesizedTap(t: {
  durationMs: number;
  distance: number;
  moved: boolean;
}): boolean {
  if (t.moved) return false;
  if (!(t.durationMs >= 0) || t.durationMs > TAP_MAX_DURATION_MS) return false;
  if (!(t.distance >= 0) || t.distance > TAP_MAX_MOVE_PX) return false;
  return true;
}

/**
 * 轻触最终要不要关闭预览。
 * **放大态一律不关** —— 这是硬边界：放大时用户在看细节，误关最伤。
 */
export function shouldCloseOnTap(s: {
  zoomed: boolean;
  now: number;
  suppressedAt: number;
}): boolean {
  if (s.zoomed) return false;
  if (isTapSuppressed(s.now, s.suppressedAt)) return false;
  return true;
}

/** 这次单击是否该被工具条按钮的按下抑制掉（见 TAP_SUPPRESS_MS）。 */
export function isTapSuppressed(now: number, suppressedAt: number): boolean {
  'worklet';
  if (!(suppressedAt > 0)) return false;
  const dt = now - suppressedAt;
  return dt >= 0 && dt < TAP_SUPPRESS_MS;
}

/** 溢出判定的容差（px）。WebKit 的 contentSize 常带零点几像素的舍入，
 *  1px 容差会把"其实没放大"判成放大。 */
const OVERFLOW_TOLERANCE = 4;

/**
 * 从 WebView 的滚动事件判断"当前是不是未缩放的初始适配状态"。
 *
 * 示意图的缩放发生在 WebView 内部，RN 侧看不到 scale，只能从滚动事件反推。两个信号：
 *   · `zoomScale` —— iOS 的 WKWebView scrollView 会给，**它是权威值**
 *   · 内容是否溢出视口 —— 只给**拿不到 zoomScale 的平台**（Android）当替代信号
 *
 * ## 为什么不再"两个信号都查、任一说放大就判放大"
 * 那是本函数的第一版写法，结果把整条轻触关闭给关死了：两个启发式叠加，任何一个误报
 * （WebKit 的 contentSize 舍入、SVG 比例导致的零点几像素溢出……）都会让判定永久返回
 * "已放大"，于是"未缩放时轻触关闭"在真机上永远不触发。
 *
 * 现在的规则是**有权威值就只信权威值**：iOS 给了 zoomScale 就只看它，不再叠加溢出推断；
 * 只有在压根拿不到 zoomScale 时才退到溢出推断，并且带 4px 容差。
 */
export function isUnzoomedFromScroll(e: {
  zoomScale?: number;
  contentWidth?: number;
  contentHeight?: number;
  layoutWidth?: number;
  layoutHeight?: number;
}): boolean {
  'worklet';
  // 权威信号：拿到了就只看它（0 或负数视为没拿到）
  if (typeof e.zoomScale === 'number' && e.zoomScale > 0) {
    return e.zoomScale <= 1.01;
  }
  const cw = e.contentWidth ?? 0;
  const ch = e.contentHeight ?? 0;
  const lw = e.layoutWidth ?? 0;
  const lh = e.layoutHeight ?? 0;
  // 尺寸还没量到（0）时不当作溢出，否则刚打开就判成"放大"、单击关不掉
  if (lw > 0 && cw > lw + OVERFLOW_TOLERANCE) return false;
  if (lh > 0 && ch > lh + OVERFLOW_TOLERANCE) return false;
  return true;
}

/** 从 url 猜一个用于保存的文件名；猜不出给个带时间戳的保底名。 */
export function filenameFromUrl(url: string, fallbackExt = 'jpg'): string {
  const raw = String(url || '').split(/[?#]/)[0];
  const last = raw.split('/').filter(Boolean).pop() || '';
  const decoded = (() => {
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  })();
  if (decoded && /\.[a-z0-9]{2,5}$/i.test(decoded)) return decoded;
  return `image-${Date.now()}.${fallbackExt}`;
}

/** 只有 http(s) 才能走下载/保存（与 attachmentDownload 的 resolveDownloadUrl 同口径）。 */
export function isSaveableUrl(url: string): boolean {
  return /^https?:\/\//i.test(String(url || '').trim());
}
