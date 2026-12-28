/**
 * CoBrowser 底部走马灯胶囊（TabIndicator）与底部临时网址/信息面板（CobrowserWebViewPage）
 * 的同源实时几何定位纯函数（UI 线程 worklet 共享，无 RN 运行时副作用）。
 *
 * 设计目标：
 *  1. 单一坐标源：两者均以工作区顶沿（y = 0）为原点，直接由 `sheetTopY` / `sheetTopYMax` 驱动，
 *     不再混用静态 `viewportBottomInset` 托底，保证向上/向下任意拖动 sheet 时网址栏始终紧贴
 *     底部网站标签行正上方、零分离；
 *  2. 严禁半截裁切与虚构空间：
 *     - 浏览态（`!addressEditing`）：锚定在底部胶囊正上方（`pillTopY - DOCK_PILL_GAP`），
 *       仅当真实可用高度 `>= barHeight` 时完整显示（`visible = true, boxHeight >= barHeight`）；
 *       空间不足时整体隐藏（`visible = false, boxHeight = 0, opacity = 0`），绝不裁成半截；
 *     - 编辑聚焦态（`addressEditing`）：底部标签行临时让位，输入栏直接锚定在 sheet 顶沿上方
 *       安全区（`effectiveSheetY - DOCK_SHEET_EDIT_GAP`），释放底部胶囊占用的 38pt 真实物理空间，
 *       依然严守 `topInset + DOCK_TOP_MARGIN` 顶栏下沿红线；若连 sheet 顶沿到顶栏之间都放不下
 *       完整单行地址栏，则诚实整体隐藏，绝不虚构空间、绝不侵入顶部标题栏、绝不半截裁切；
 *  3. 信息面板按真实剩余空间动态限高并保持可滚动，不足最小可读高度（56pt）时自动折叠避让。
 */

/** 底部走马灯胶囊高度（与 WorkspaceBody styles.pill 一致）。 */
export const COBROWSER_TAB_PILL_HEIGHT = 28;
/** 底部走马灯 strip 上下阴影留白。 */
export const COBROWSER_INDICATOR_PAD = 8;
/** 底部走马灯 strip 总高。 */
export const COBROWSER_INDICATOR_STRIP_HEIGHT =
  COBROWSER_TAB_PILL_HEIGHT + COBROWSER_INDICATOR_PAD * 2;
/** 底部走马灯胶囊底沿到 sheet 顶沿的间距。 */
export const COBROWSER_INDICATOR_SHEET_GAP = 10;
/** 整条走马灯从 sheet 顶沿往上占用的总高度。 */
export const COBROWSER_INDICATOR_RESERVE =
  COBROWSER_INDICATOR_SHEET_GAP + COBROWSER_TAB_PILL_HEIGHT + COBROWSER_INDICATOR_PAD;
/** 工作区底部渐变遮罩高度（与 WorkspaceBody bottomFade 保持单一真源）。 */
export const COBROWSER_WORKSPACE_FADE_HEIGHT = 96;
/** 网页可交互视口底边探入底部渐变顶部柔和羽化区的高度（alpha 0 → ~0.38，兼顾内容进渐变与 fixed/页尾清晰可读）。 */
export const COBROWSER_WEBVIEW_FADE_OVERLAP = 24;
/** 网页可交互视口底边相对 sheet 顶沿的留空高度（96 - 24 = 72pt：严格高于 TabIndicator 顶热区 46pt 共 26pt、高于 sheet 72pt）。 */
export const COBROWSER_WEBVIEW_SHEET_CLEARANCE =
  COBROWSER_WORKSPACE_FADE_HEIGHT - COBROWSER_WEBVIEW_FADE_OVERLAP;
/** 极窄视口/键盘压缩下为可交互 WebView 保留的最小安全高度，防止原生 WebView 坍塌为 0 或负高度。 */
export const COBROWSER_WEBVIEW_MIN_HEIGHT = 80;

export type CobrowserWebViewBottomLayoutInput = {
  /** sheet 当前档（或横屏底部安全区）从工作区底沿向上占用的高度。 */
  sheetBottomInset: number;
  /** 顶部浮动 header 高度。 */
  topInset: number;
  /** 容器实测总高度（onLayout 未回调前为 0）。 */
  hostHeight: number;
};

export type CobrowserWebViewBottomLayout = {
  /** 可交互 WebView 视口相对工作区底沿的留空（使真实视口底边止于 sheetTopY - 72，iOS/Android 的 fixed/sticky 与常规页尾全可见可点，零 DOM/CSP 依赖）。 */
  webViewBottomInset: number;
  /** 独立同背景色底端延伸层高度（紧接 WebView 底边向下延伸穿过底部渐变与 sheet 背后，与网页本体无缝融入渐变）。 */
  tailExtensionHeight: number;
  /** iOS 可选柔和羽化区滚出余量（24pt）：常规滚动在 iOS 可把最后 24pt 轻羽化区也拉至 alpha=0；fixed 仍由真实视口底边承托。 */
  iosFeatherInsetBottom: number;
  /** 是否因极窄空间/键盘压缩触发了最小 WebView 高度保护钳制。 */
  clamped: boolean;
};

/** 浏览态底部临时地址栏底沿与底部网站标签胶囊上沿的间距（4pt 净空于 TabIndicator 8pt 上留白/hitSlop 之外，零重叠零抢触）。 */
export const COBROWSER_DOCK_PILL_GAP = 12;
/** 编辑聚焦态（底部标签行让位）地址栏底沿与 sheet 顶沿的安全间距。 */
export const COBROWSER_DOCK_SHEET_EDIT_GAP = 8;
/** 顶部标题/按钮栏下沿与临时地址栏/信息面板顶沿的最小安全间距。 */
export const COBROWSER_DOCK_TOP_MARGIN = 6;
/** 信息面板与地址栏卡片之间的间距。 */
export const COBROWSER_DOCK_INFO_GAP = 6;
/** 尚未测量 onLayout 时地址栏卡片的默认高度。 */
export const COBROWSER_DOCK_DEFAULT_BAR_HEIGHT = 44;
/** 信息面板在空间充裕时的最大高度。 */
export const COBROWSER_DOCK_INFO_MAX_HEIGHT = 220;
/** 信息面板保持可读可滚动的最小高度；低于该值时折叠避让，优先保住地址栏与编辑体验。 */
export const COBROWSER_DOCK_INFO_MIN_HEIGHT = 56;
/** 顶部非侵入提示条（如「继续编辑」）所需的最小无遮挡安全高度（须严格位于底部走马灯全宽触摸条与底部实色渐变之上）。 */
export const COBROWSER_BANNER_CLEARANCE_HEIGHT = 44;
/** sheet 过渡幂等在途保护的默认兜底超时（ms）：防止原生动画被异常中断未发 onChange 时永久锁死。 */
export const COBROWSER_SHEET_SNAP_IN_FLIGHT_TIMEOUT_MS = 650;

export type CobrowserBannerLayoutInput = {
  sheetTopY: number;
  sheetTopYMax: number;
  topInset: number;
  hasSheetTopY: boolean;
  bannerHeight?: number;
};

export type CobrowserBannerLayout = {
  bannerBottomY: number;
  tabStripTopY: number;
  fadeSolidTopY: number;
  /** 提示条与底部走马灯全宽触摸条、实色渐变区及 sheet 均无重叠，真实可见且可命中点击。 */
  unoccluded: boolean;
};

export type SheetSnapInFlightGuard = {
  /** 发起一次幂等在途过渡：若同一次过渡尚未完成/中断则返回 false 不重复调用；否则标记在途并执行 action。 */
  tryStart: (action: () => void) => boolean;
  /** 过渡完成、被手势/其他导航中断或组件卸载时恢复空闲态。 */
  settle: () => void;
  /** 当前是否处于在途过渡中。 */
  isInFlight: () => boolean;
};

export type TabIndicatorLayout = {
  effectiveSheetY: number;
  stripTop: number;
  pillTopY: number;
  pillBottomY: number;
  overflow: number;
  opacity: number;
};

export type CobrowserDockLayoutInput = {
  sheetTopY: number;
  sheetTopYMax: number;
  topInset: number;
  hasSheetTopY: boolean;
  /** 仅当未传 sheetTopY（如独立单测）时由容器高度与 viewportBottomInset 推导的后备底沿。 */
  fallbackAnchorBottomY?: number;
  barHeight: number;
  infoOpen: boolean;
  addressEditing: boolean;
};

export type CobrowserDockLayout = {
  /** 浮层安全盒顶沿（恒 === topInset + COBROWSER_DOCK_TOP_MARGIN，永不侵入顶栏） */
  ceilingY: number;
  /** 浮层安全盒底沿（浏览态 === pillTopY - 12；编辑态让开胶囊后 === effectiveSheetY - 8） */
  anchorBottomY: number;
  /** 地址栏卡片本体顶沿 y（= anchorBottomY - barHeight，纯 GPU translateY 定位，无巨型高度盒覆盖网页） */
  barTopY: number;
  /** 安全盒总可用高度：要么 >= barHeight 完整显示，要么 === 0 整体隐藏（数学保证零半截裁切） */
  boxHeight: number;
  /** 信息面板可用槽位高度（位于 [ceilingY, barTopY - COBROWSER_DOCK_INFO_GAP]，不可见时为 0） */
  infoSlotHeight: number;
  /** 当前空间是否足够完整呈现地址栏 */
  visible: boolean;
  /** 信息面板当前允许的最大高度（0 表示空间不足或未展开） */
  infoMaxHeight: number;
  /** 信息面板是否可见 */
  infoVisible: boolean;
  /** 浮层整体不透明度（visible=true 时恒为 1，visible=false 时恒为 0） */
  opacity: number;
  /** 真实可用高度是否不足以完整容纳单行地址栏 */
  cramped: boolean;
  /** 编辑态是否已上移/接管原底部胶囊区以换取真实可用输入空间 */
  usesSheetSafeAnchor: boolean;
};

export function computeTabIndicatorLayout(
  sheetTopY: number,
  sheetTopYMax: number,
  topInset: number,
): TabIndicatorLayout {
  'worklet';
  const effectiveSheetY = Math.min(sheetTopY, sheetTopYMax);
  const wantedStripTop =
    effectiveSheetY -
    COBROWSER_INDICATOR_SHEET_GAP -
    COBROWSER_INDICATOR_PAD -
    COBROWSER_TAB_PILL_HEIGHT;
  const minStripTop = topInset - COBROWSER_INDICATOR_PAD;
  const stripTop = Math.max(minStripTop, wantedStripTop);
  const overflow = Math.max(0, minStripTop - wantedStripTop);
  const opacity = Math.max(0, 1 - overflow / COBROWSER_TAB_PILL_HEIGHT);
  const pillTopY = stripTop + COBROWSER_INDICATOR_PAD;
  const pillBottomY = pillTopY + COBROWSER_TAB_PILL_HEIGHT;
  return {
    effectiveSheetY,
    stripTop,
    pillTopY,
    pillBottomY,
    overflow,
    opacity,
  };
}

export function computeCobrowserDockLayout(
  input: CobrowserDockLayoutInput,
): CobrowserDockLayout {
  'worklet';
  const safeBarHeight = Math.max(
    36,
    input.barHeight > 0 ? input.barHeight : COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
  );
  const ceilingY = input.topInset + COBROWSER_DOCK_TOP_MARGIN;

  let anchorBottomY: number;
  let indicatorOpacity = 1;
  let usesSheetSafeAnchor = false;

  if (input.hasSheetTopY) {
    const ind = computeTabIndicatorLayout(input.sheetTopY, input.sheetTopYMax, input.topInset);
    indicatorOpacity = ind.opacity;
    if (input.addressEditing) {
      // 编辑聚焦态：底部标签行临时让位，地址栏直接锚定在 sheet 顶沿上方真实安全区（绝不侵入顶栏）
      anchorBottomY = ind.effectiveSheetY - COBROWSER_DOCK_SHEET_EDIT_GAP;
      usesSheetSafeAnchor = true;
    } else {
      anchorBottomY = ind.pillTopY - COBROWSER_DOCK_PILL_GAP;
    }
  } else {
    anchorBottomY =
      typeof input.fallbackAnchorBottomY === 'number'
        ? input.fallbackAnchorBottomY
        : ceilingY + safeBarHeight + COBROWSER_DOCK_INFO_MAX_HEIGHT;
  }

  const rawAvailableHeight = Math.max(0, anchorBottomY - ceilingY);
  const cramped = rawAvailableHeight < safeBarHeight;
  // 防半截硬约束：只有真实可用空间 >= 完整地址栏高度（且浏览态下底部胶囊未被压没）时才呈现；
  // 极窄空间直接整体隐藏（boxHeight = 0, opacity = 0），绝不把地址栏裁成半截，也不虚构空间。
  const visible = !cramped && (input.addressEditing ? true : indicatorOpacity > 0);
  const boxHeight = visible ? rawAvailableHeight : 0;

  const rawInfoSpace =
    visible && input.infoOpen && !input.addressEditing
      ? boxHeight - safeBarHeight - COBROWSER_DOCK_INFO_GAP
      : 0;
  const infoMaxHeight =
    rawInfoSpace >= COBROWSER_DOCK_INFO_MIN_HEIGHT
      ? Math.min(COBROWSER_DOCK_INFO_MAX_HEIGHT, rawInfoSpace)
      : 0;
  const infoVisible = infoMaxHeight > 0;
  const barTopY = visible ? Math.max(ceilingY, anchorBottomY - safeBarHeight) : ceilingY;
  const infoSlotHeight = infoVisible
    ? Math.max(0, barTopY - COBROWSER_DOCK_INFO_GAP - ceilingY)
    : 0;

  return {
    ceilingY,
    anchorBottomY,
    barTopY,
    boxHeight,
    infoSlotHeight,
    visible,
    infoMaxHeight,
    infoVisible,
    opacity: visible ? 1 : 0,
    cramped,
    usesSheetSafeAnchor,
  };
}

/** 必须在 computeTabIndicatorLayout 声明之后定义，避免 worklets Babel 插件把被调 worklet 转为非提升的 const。 */
export function computeCobrowserBannerVisibility(
  input: CobrowserBannerLayoutInput,
): CobrowserBannerLayout {
  'worklet';
  const safeBannerH = Math.max(
    36,
    input.bannerHeight && input.bannerHeight > 0
      ? input.bannerHeight
      : COBROWSER_BANNER_CLEARANCE_HEIGHT,
  );
  const bannerBottomY = input.topInset + safeBannerH;
  if (!input.hasSheetTopY) {
    return {
      bannerBottomY,
      tabStripTopY: bannerBottomY + 100,
      fadeSolidTopY: bannerBottomY + 100,
      unoccluded: true,
    };
  }
  const ind = computeTabIndicatorLayout(input.sheetTopY, input.sheetTopYMax, input.topInset);
  const tabStripTopY = ind.stripTop;
  const fadeSolidTopY =
    ind.effectiveSheetY - COBROWSER_INDICATOR_SHEET_GAP - COBROWSER_TAB_PILL_HEIGHT;
  const unoccluded =
    bannerBottomY <= tabStripTopY &&
    bannerBottomY <= fadeSolidTopY &&
    bannerBottomY <= ind.effectiveSheetY;
  return {
    bannerBottomY,
    tabStripTopY,
    fadeSolidTopY,
    unoccluded,
  };
}

export function computeCobrowserWebViewBottomLayout(
  input: CobrowserWebViewBottomLayoutInput,
): CobrowserWebViewBottomLayout {
  const safeSheetBottom = Math.max(
    0,
    Number.isFinite(input.sheetBottomInset) ? input.sheetBottomInset : 0,
  );
  const desiredInset = Math.round(safeSheetBottom + COBROWSER_WEBVIEW_SHEET_CLEARANCE);
  if (input.hostHeight > 0) {
    const stageHeight = Math.max(0, Math.round(input.hostHeight - Math.max(0, input.topInset)));
    const minWebHeight = Math.min(stageHeight, COBROWSER_WEBVIEW_MIN_HEIGHT);
    const maxInset = Math.max(0, stageHeight - minWebHeight);
    if (desiredInset > maxInset) {
      return {
        webViewBottomInset: maxInset,
        tailExtensionHeight: maxInset,
        iosFeatherInsetBottom: 0,
        clamped: true,
      };
    }
  }
  return {
    webViewBottomInset: desiredInset,
    tailExtensionHeight: desiredInset,
    iosFeatherInsetBottom: COBROWSER_WEBVIEW_FADE_OVERLAP,
    clamped: false,
  };
}

export function createSheetSnapInFlightGuard(opts?: {
  timeoutMs?: number;
}): SheetSnapInFlightGuard {
  const timeoutMs = opts?.timeoutMs ?? COBROWSER_SHEET_SNAP_IN_FLIGHT_TIMEOUT_MS;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const settle = () => {
    clearTimer();
    inFlight = false;
  };

  const tryStart = (action: () => void): boolean => {
    if (inFlight) return false;
    inFlight = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      inFlight = false;
    }, timeoutMs);
    try {
      action();
    } catch {
      settle();
      throw new Error('sheet snap failed');
    }
    return true;
  };

  return {
    tryStart,
    settle,
    isInFlight: () => inFlight,
  };
}
