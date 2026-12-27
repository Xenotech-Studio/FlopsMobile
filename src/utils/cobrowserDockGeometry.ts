/**
 * CoBrowser 底部走马灯胶囊（TabIndicator）与底部临时网址/信息面板（CobrowserWebViewPage）
 * 的同源实时几何定位纯函数（UI 线程 worklet 共享，无 RN 运行时副作用）。
 *
 * 设计目标：
 *  1. 单一坐标源：两者均以工作区顶沿（y = 0）为原点，直接由 `sheetTopY` / `sheetTopYMax` 驱动，
 *     不再混用静态 `viewportBottomInset` 托底，保证向上/向下任意拖动 sheet 时网址栏始终紧贴
 *     底部网站标签行正上方、零分离；
 *  2. 严格边界约束：浮层盒严格限定在 `[topInset + DOCK_TOP_MARGIN, pillTopY - DOCK_PILL_GAP]`
 *     区间内，高档位或软键盘压缩视口时信息面板按实际剩余空间自动缩高并保持可滚动（或空间不足时
 *     自动折叠避让），数学保证绝不侵入顶部标题/按钮栏，也绝不盖住底部走马灯胶囊手势区。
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

/** 底部临时地址栏底沿与底部网站标签胶囊上沿的间距。 */
export const COBROWSER_DOCK_PILL_GAP = 8;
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
  /** 浮层安全盒底沿（同源紧贴 pillTopY - COBROWSER_DOCK_PILL_GAP，永不盖住底部胶囊） */
  anchorBottomY: number;
  /** 安全盒高度（= max(0, anchorBottomY - ceilingY)） */
  boxHeight: number;
  /** 信息面板当前允许的最大高度（0 表示空间不足已折叠避让） */
  infoMaxHeight: number;
  /** 信息面板是否可见 */
  infoVisible: boolean;
  /** 浮层整体不透明度（空间极度压缩时平滑淡出，避免截断残影） */
  opacity: number;
  /** 当前空间是否不足以完整容纳单行地址栏 */
  cramped: boolean;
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
  if (input.hasSheetTopY) {
    const ind = computeTabIndicatorLayout(input.sheetTopY, input.sheetTopYMax, input.topInset);
    anchorBottomY = ind.pillTopY - COBROWSER_DOCK_PILL_GAP;
    indicatorOpacity = ind.opacity;
  } else {
    anchorBottomY =
      typeof input.fallbackAnchorBottomY === 'number'
        ? input.fallbackAnchorBottomY
        : ceilingY + safeBarHeight + COBROWSER_DOCK_INFO_MAX_HEIGHT;
  }

  const boxHeight = Math.max(0, anchorBottomY - ceilingY);
  const rawInfoSpace = input.infoOpen
    ? boxHeight - safeBarHeight - COBROWSER_DOCK_INFO_GAP
    : 0;
  const infoMaxHeight =
    input.infoOpen && rawInfoSpace >= COBROWSER_DOCK_INFO_MIN_HEIGHT
      ? Math.min(COBROWSER_DOCK_INFO_MAX_HEIGHT, rawInfoSpace)
      : 0;
  const infoVisible = infoMaxHeight > 0;
  const cramped = boxHeight < safeBarHeight;

  let opacity = 1;
  if (cramped) {
    if (input.addressEditing && boxHeight >= 32) {
      opacity = 1;
    } else {
      opacity = Math.max(0, Math.min(1, boxHeight / safeBarHeight)) * indicatorOpacity;
    }
  }

  return {
    ceilingY,
    anchorBottomY,
    boxHeight,
    infoMaxHeight,
    infoVisible,
    opacity,
    cramped,
  };
}
