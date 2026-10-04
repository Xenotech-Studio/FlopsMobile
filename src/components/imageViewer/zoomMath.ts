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
/** 下滑关闭的位移阈值（px） */
export const DISMISS_DISTANCE = 110;
/** 下滑关闭的速度阈值（px/s）——快速一甩也该关掉，不必拖够距离 */
export const DISMISS_VELOCITY = 900;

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
