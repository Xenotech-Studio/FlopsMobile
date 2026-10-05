/**
 * 全屏看图的几何。
 *
 * 这些函数跑在 UI 线程 worklet 里，真机上出错的表现是"图被拖出屏幕拉不回来"、"双指缩放时图
 * 从手指底下滑走"、"松手后图歪着不回正" —— 都属于肉眼难复现、但数学上好锁的那类。
 * 所以手势接线不写测试，几何必须写。
 */
import {
  DISMISS_DISTANCE,
  DISMISS_VELOCITY,
  DOUBLE_TAP_MAX_DELAY,
  EDGE_SWIPE_DISTANCE,
  EDGE_SWIPE_VELOCITY,
  EDGE_SWIPE_WIDTH,
  MAX_SCALE,
  MIN_SCALE,
  TAP_MAX_DURATION_MS,
  TAP_MAX_MOVE_PX,
  TAP_SUPPRESS_MS,
  clamp,
  clampTranslation,
  dismissBackdropOpacity,
  filenameFromUrl,
  fitSize,
  focalTranslation,
  isSaveableUrl,
  isSynthesizedTap,
  isTapSuppressed,
  isUnzoomedFromScroll,
  panBound,
  shouldCloseOnTap,
  shouldDismiss,
  shouldDismissByEdgeSwipe,
} from '../src/components/imageViewer/zoomMath';

describe('fitSize（contain 适配）', () => {
  it('宽图按宽度贴合，高度等比缩小', () => {
    expect(fitSize(2000, 1000, 400, 800)).toEqual({ w: 400, h: 200 });
  });

  it('高图按高度贴合', () => {
    expect(fitSize(1000, 2000, 400, 800)).toEqual({ w: 400, h: 800 });
  });

  it('小图不放大（contain 的 min 取到 1 以下才缩，这里只验证比例正确）', () => {
    const r = fitSize(100, 50, 400, 800);
    expect(r.w / r.h).toBeCloseTo(2, 10);
  });

  it('尺寸缺失时退化成视口，不产出 NaN（NaN 会污染 transform 让整张图消失）', () => {
    expect(fitSize(0, 0, 400, 800)).toEqual({ w: 400, h: 800 });
    expect(fitSize(NaN, 10, 400, 800)).toEqual({ w: 400, h: 800 });
    expect(Number.isNaN(fitSize(0, 0, 0, 0).w)).toBe(false);
  });
});

describe('panBound / clampTranslation（拖不出屏幕）', () => {
  it('内容比视口小 → 不允许平移（松手必须回正中）', () => {
    expect(panBound(200, 400, 1)).toBe(0);
    expect(clampTranslation(999, -999, 200, 100, 400, 800, 1)).toEqual({ x: 0, y: 0 });
  });

  it('内容比视口大 → 允许拖到刚好贴边', () => {
    // 400 宽内容放大 2 倍 = 800，视口 400 → 每侧可拖 200
    expect(panBound(400, 400, 2)).toBe(200);
    expect(clampTranslation(500, 0, 400, 400, 400, 400, 2).x).toBe(200);
    expect(clampTranslation(-500, 0, 400, 400, 400, 400, 2).x).toBe(-200);
  });

  it('范围内的平移原样保留', () => {
    expect(clampTranslation(50, -30, 400, 400, 400, 400, 2)).toEqual({ x: 50, y: -30 });
  });

  it('两个轴各自独立钳位（宽超高不超时只钳 y）', () => {
    // 内容 400x100，视口 400x400，scale 2 → 宽 800>400 可拖；高 200<400 不可拖
    const r = clampTranslation(300, 300, 400, 100, 400, 400, 2);
    expect(r.x).toBe(200);
    expect(r.y).toBe(0);
  });
});

describe('focalTranslation（手指底下的像素原地不动）', () => {
  it('从 1 倍放大时，焦点处的内容保持在焦点处', () => {
    // 焦点在中心右侧 100px，放大到 2 倍
    const t = focalTranslation(100, 0, 0, 0, 1, 2);
    // 推导：t1 = f - (f - t0) * s1/s0 = 100 - 100*2 = -100
    expect(t.x).toBe(-100);
    expect(t.y).toBe(0);
  });

  it('缩回原倍数时平移回到原点（可逆）', () => {
    const up = focalTranslation(100, 60, 0, 0, 1, 3);
    const back = focalTranslation(100, 60, up.x, up.y, 3, 1);
    expect(back.x).toBeCloseTo(0, 10);
    expect(back.y).toBeCloseTo(0, 10);
  });

  it('焦点就是中心时等价于绕中心缩放（平移不变）', () => {
    expect(focalTranslation(0, 0, 0, 0, 1, 2)).toEqual({ x: 0, y: 0 });
  });

  it('startScale 非法时原样返回，不产出 NaN', () => {
    expect(focalTranslation(10, 10, 5, 6, 0, 2)).toEqual({ x: 5, y: 6 });
  });
});

describe('下滑关闭判定', () => {
  it('拖够距离就关', () => {
    expect(shouldDismiss(DISMISS_DISTANCE + 1, 0)).toBe(true);
    expect(shouldDismiss(DISMISS_DISTANCE - 1, 0)).toBe(false);
  });

  it('甩得够快也关（不必拖够距离）', () => {
    expect(shouldDismiss(20, DISMISS_VELOCITY + 1)).toBe(true);
  });

  it('往上拖不关', () => {
    expect(shouldDismiss(-300, -2000)).toBe(false);
  });

  it('背景跟手渐隐，但上拖时保持全黑', () => {
    expect(dismissBackdropOpacity(0)).toBe(1);
    expect(dismissBackdropOpacity(-50)).toBe(1);
    expect(dismissBackdropOpacity(DISMISS_DISTANCE)).toBeLessThan(1);
    // 永不全透明：留一点底色，免得关闭瞬间露出背后内容
    expect(dismissBackdropOpacity(99999)).toBeGreaterThanOrEqual(0.25);
  });
});

describe('左缘返回手势（iOS 没有可拦截的系统返回，这里模拟一个）', () => {
  it('从左缘起手 + 往右拖够远 → 返回', () => {
    expect(shouldDismissByEdgeSwipe(0, EDGE_SWIPE_DISTANCE + 1, 0)).toBe(true);
    expect(shouldDismissByEdgeSwipe(EDGE_SWIPE_WIDTH, EDGE_SWIPE_DISTANCE + 1, 0)).toBe(true);
  });

  it('从左缘起手 + 甩够快 → 返回（不必拖够距离）', () => {
    expect(shouldDismissByEdgeSwipe(5, 20, EDGE_SWIPE_VELOCITY + 1)).toBe(true);
  });

  it('**不是从左缘起手一律不返回** —— 否则画面中间随手往右一划就把预览关了', () => {
    expect(shouldDismissByEdgeSwipe(EDGE_SWIPE_WIDTH + 1, 500, 2000)).toBe(false);
    expect(shouldDismissByEdgeSwipe(200, 500, 2000)).toBe(false);
  });

  it('往左拖不返回（方向必须向右）', () => {
    expect(shouldDismissByEdgeSwipe(5, -500, -2000)).toBe(false);
  });

  it('拖得不够远也不够快 → 不返回（回弹）', () => {
    expect(shouldDismissByEdgeSwipe(5, EDGE_SWIPE_DISTANCE - 1, EDGE_SWIPE_VELOCITY - 1)).toBe(false);
  });

  it('起手 x 为负（异常坐标）不误判', () => {
    expect(shouldDismissByEdgeSwipe(-10, 500, 2000)).toBe(false);
  });
});

describe('轻触关闭的两道闸：工具条抑制 + 未缩放判定', () => {
  it('工具条按钮刚按下 → 这次单击不当作关闭', () => {
    const now = 1_000_000;
    expect(isTapSuppressed(now, now)).toBe(true);
    expect(isTapSuppressed(now, now - (TAP_SUPPRESS_MS - 1))).toBe(true);
  });

  it('超过抑制窗口 / 从未按过按钮 → 正常关闭', () => {
    const now = 1_000_000;
    expect(isTapSuppressed(now, now - TAP_SUPPRESS_MS)).toBe(false);
    expect(isTapSuppressed(now, now - 10_000)).toBe(false);
    expect(isTapSuppressed(now, 0)).toBe(false); // 初值 0 = 没按过
  });

  it('时间戳在未来（时钟跳变）也不误判成抑制', () => {
    expect(isTapSuppressed(1000, 5000)).toBe(false);
  });

  it('示意图：iOS 给了 zoomScale，>1 一律判放大（单击不关）', () => {
    expect(isUnzoomedFromScroll({ zoomScale: 1 })).toBe(true);
    expect(isUnzoomedFromScroll({ zoomScale: 1.005 })).toBe(true); // 容一点浮点毛刺
    expect(isUnzoomedFromScroll({ zoomScale: 1.5 })).toBe(false);
    expect(isUnzoomedFromScroll({ zoomScale: 2.5 })).toBe(false);
  });

  it('示意图：Android 没有 zoomScale，靠"内容是否溢出视口"反推', () => {
    // 未缩放：fit:screen 下内容正好一屏
    expect(
      isUnzoomedFromScroll({ contentWidth: 390, contentHeight: 800, layoutWidth: 390, layoutHeight: 800 }),
    ).toBe(true);
    // 放大：滚动范围超出视口
    expect(
      isUnzoomedFromScroll({ contentWidth: 780, contentHeight: 1600, layoutWidth: 390, layoutHeight: 800 }),
    ).toBe(false);
    // 只有一个方向溢出也算放大
    expect(
      isUnzoomedFromScroll({ contentWidth: 780, contentHeight: 800, layoutWidth: 390, layoutHeight: 800 }),
    ).toBe(false);
  });

  it('尺寸还没量到（0）时不判成放大 —— 否则刚打开就关不掉', () => {
    expect(isUnzoomedFromScroll({})).toBe(true);
    expect(isUnzoomedFromScroll({ contentWidth: 390, contentHeight: 800 })).toBe(true);
    expect(isUnzoomedFromScroll({ layoutWidth: 0, layoutHeight: 0 })).toBe(true);
  });

  it('权威值说放大就放大（哪怕没检测到溢出）', () => {
    expect(
      isUnzoomedFromScroll({
        zoomScale: 2,
        contentWidth: 390,
        contentHeight: 800,
        layoutWidth: 390,
        layoutHeight: 800,
      }),
    ).toBe(false);
  });

  /* ── 真机 bug 回归（iPhone：未缩放时轻触关不掉预览）──────────────────────────
     旧实现把两个启发式叠加："zoomScale 说没放大" 但 "contentSize 溢出视口" 时判成已放大。
     WebKit 的 contentSize 带舍入、SVG 比例也可能让它多出几像素，于是判定长期返回"已放大"，
     轻触关闭在真机上永远不触发。现在：拿到 zoomScale 就只信它。 */
  it('回归：zoomScale 说未缩放时，即便 contentSize 溢出也必须判未缩放', () => {
    expect(
      isUnzoomedFromScroll({
        zoomScale: 1,
        contentWidth: 1200,
        contentHeight: 2400,
        layoutWidth: 390,
        layoutHeight: 800,
      }),
    ).toBe(true);
  });

  it('回归：contentSize 只多出几像素（舍入）不算放大', () => {
    expect(
      isUnzoomedFromScroll({
        contentWidth: 390.5,
        contentHeight: 800.4,
        layoutWidth: 390,
        layoutHeight: 800,
      }),
    ).toBe(true);
  });

  it('zoomScale 上报成 0 / 负数（量不到）→ 当作没拿到，退回溢出推断', () => {
    // 没溢出 → 未缩放
    expect(
      isUnzoomedFromScroll({ zoomScale: 0, contentWidth: 390, contentHeight: 800, layoutWidth: 390, layoutHeight: 800 }),
    ).toBe(true);
    // 溢出 → 放大
    expect(
      isUnzoomedFromScroll({ zoomScale: -1, contentWidth: 780, contentHeight: 800, layoutWidth: 390, layoutHeight: 800 }),
    ).toBe(false);
  });

  it('单击落地延迟由双击窗口决定，取值要跟手（~250ms）', () => {
    expect(DOUBLE_TAP_MAX_DELAY).toBeLessThanOrEqual(300);
    expect(DOUBLE_TAP_MAX_DELAY).toBeGreaterThanOrEqual(200);
  });
});

/* 示意图全屏那条链路不能用 GH 的 Tap 识别结果（真机实测 onEnd 一次都不触发，Tap 在抬手
   那刻被 WKWebView 挤掉），轻触改为自行合成。这里锁住合成的判定边界。 */
describe('自行合成的「轻触」判定', () => {
  const tap = (o: Partial<Parameters<typeof isSynthesizedTap>[0]>) =>
    isSynthesizedTap({ durationMs: 80, distance: 2, moved: false, ...o });

  it('又快又稳的点 → 是轻触', () => {
    expect(tap({})).toBe(true);
    expect(tap({ durationMs: 0, distance: 0 })).toBe(true);
  });

  it('被拖动类手势接管过 → 不是轻触（下滑/左缘返回/双指缩放都会置 moved）', () => {
    expect(tap({ moved: true })).toBe(false);
    // 即便又快又稳，只要接管过就不算
    expect(tap({ moved: true, durationMs: 10, distance: 0 })).toBe(false);
  });

  it('按住太久 → 不是轻触（让给 380ms 的长按面板，两者不重叠）', () => {
    expect(tap({ durationMs: TAP_MAX_DURATION_MS })).toBe(true);
    expect(tap({ durationMs: TAP_MAX_DURATION_MS + 1 })).toBe(false);
    expect(tap({ durationMs: 1000 })).toBe(false);
    expect(TAP_MAX_DURATION_MS).toBeLessThan(380); // 不许和长按窗口重叠
  });

  it('位移超阈值 → 不是轻触；手指抖动要容得下', () => {
    expect(tap({ distance: TAP_MAX_MOVE_PX })).toBe(true);
    expect(tap({ distance: TAP_MAX_MOVE_PX + 1 })).toBe(false);
    expect(TAP_MAX_MOVE_PX).toBeGreaterThanOrEqual(8); // 真手指不可能 0 位移
  });

  it('异常数值（负数/NaN）不当作轻触', () => {
    expect(tap({ durationMs: -1 })).toBe(false);
    expect(tap({ distance: NaN })).toBe(false);
    expect(tap({ durationMs: NaN })).toBe(false);
  });
});

describe('轻触最终是否关闭 —— 放大态是硬边界', () => {
  it('**放大态一律不关**（iOS 上 onScroll 不保证到达，所以这条必须由状态位兜住）', () => {
    expect(shouldCloseOnTap({ zoomed: true, now: 1_000_000, suppressedAt: 0 })).toBe(false);
    // 即便没有任何工具条抑制，放大态也不关
    expect(shouldCloseOnTap({ zoomed: true, now: 5, suppressedAt: 0 })).toBe(false);
  });

  it('未放大且没按过工具条 → 关闭', () => {
    expect(shouldCloseOnTap({ zoomed: false, now: 1_000_000, suppressedAt: 0 })).toBe(true);
  });

  it('刚按过工具条按钮 → 不关（点"更多"不该顺手关掉预览）', () => {
    const now = 1_000_000;
    expect(shouldCloseOnTap({ zoomed: false, now, suppressedAt: now })).toBe(false);
    expect(shouldCloseOnTap({ zoomed: false, now, suppressedAt: now - 10_000 })).toBe(true);
  });
});

describe('clamp / 缩放区间', () => {
  it('clamp 基本行为与非法区间兜底', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
    expect(clamp(5, 10, 0)).toBe(10); // hi<lo → 取 lo，不返回 NaN
  });

  it('缩放下限是 1（= contain 尺寸），上限留足放大空间', () => {
    expect(MIN_SCALE).toBe(1);
    expect(MAX_SCALE).toBeGreaterThanOrEqual(4);
  });
});

describe('filenameFromUrl / isSaveableUrl', () => {
  it('从 url 取带扩展名的文件名', () => {
    expect(filenameFromUrl('https://x.com/a/b/pic.png')).toBe('pic.png');
    expect(filenameFromUrl('https://x.com/a/b/pic.jpeg?v=2#frag')).toBe('pic.jpeg');
  });

  it('中文/转义文件名能解回来', () => {
    expect(filenameFromUrl('https://x.com/%E5%9B%BE%E7%89%87.png')).toBe('图片.png');
  });

  it('没有扩展名时给带时间戳的保底名（不返回空串）', () => {
    const n = filenameFromUrl('https://x.com/a/b/');
    expect(n).toMatch(/^image-\d+\.jpg$/);
    expect(filenameFromUrl('')).toMatch(/^image-\d+\.jpg$/);
  });

  it('只有 http(s) 可保存 —— data:/file: 不交给下载器（与 attachmentDownload 同口径）', () => {
    expect(isSaveableUrl('https://x.com/a.png')).toBe(true);
    expect(isSaveableUrl('http://x.com/a.png')).toBe(true);
    expect(isSaveableUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isSaveableUrl('file:///tmp/a.png')).toBe(false);
    expect(isSaveableUrl('')).toBe(false);
  });
});
