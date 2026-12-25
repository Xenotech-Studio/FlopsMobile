/**
 * 今日页内联筛选器（小标题 + 筛选按钮）的可视状态与顶栏居中平衡计算。
 *
 * 基于滚动容器真实坐标与实测布局（topBar 高度、安全区、容器可视区、段头实测位置）判定，
 * 不使用写死滚动阈值；支持动态布局变化（如预览明日条出现/消失、横竖屏、安全区变化）。
 */

export type InlineFilterLayout = {
  /** 筛选器所在段头在滚动内容坐标系中的 top（含 contentContainerStyle.paddingTop） */
  top: number;
  /** 筛选器所在段头高度 */
  height: number;
};

export type InlineFilterVisibilityInput = {
  /** 当前页面/页签确实存在小标题 + 筛选器；无筛选器的页面必须为 false */
  hasInlineFilter: boolean;
  /** 当前滚动容器纵向偏移 contentOffset.y */
  scrollY: number;
  /** 内联筛选器在内容坐标系下的真实测量区域；未测量前返回 false 避免首帧闪现 */
  filterRect: InlineFilterLayout | null;
  /** 顶部遮挡底边（topBar 实测高度，兜底 insets.top + headerHeight），相对滚动容器顶边 */
  visibleTopY: number;
  /** 滚动容器可视底边（容器实测高度，可选；未测量时为 Infinity） */
  visibleBottomY?: number;
};

/**
 * 判断内联筛选器是否已经滚出当前滚动容器的可视区域（位于 topBar 之上或可视底边之外）。
 */
export function isInlineFilterOutOfView(input: InlineFilterVisibilityInput): boolean {
  if (!input.hasInlineFilter) return false;
  if (!input.filterRect || !Number.isFinite(input.filterRect.top) || !Number.isFinite(input.filterRect.height)) {
    return false;
  }
  if (input.filterRect.height <= 0) return false;
  const scrollY = Number.isFinite(input.scrollY) ? input.scrollY : 0;
  const viewportTop = input.filterRect.top - scrollY;
  const viewportBottom = viewportTop + input.filterRect.height;
  const topBound = Math.max(0, Number.isFinite(input.visibleTopY) ? input.visibleTopY : 0);
  const bottomBound =
    input.visibleBottomY != null &&
    Number.isFinite(input.visibleBottomY) &&
    input.visibleBottomY > topBound
      ? input.visibleBottomY
      : Infinity;

  return viewportBottom <= topBound || viewportTop >= bottomBound;
}

/**
 * 右上角新增筛选按钮时，为居中标题计算左侧对称平衡留白：
 * - 常规屏/常规标题：补足与新增按钮等宽的左留白，使居中标题零位移、不跳动；
 * - 窄屏或长标题：按真实剩余宽度收紧平衡留白直至 0，避免挤压标题或与左右按钮碰撞。
 */
export function computeCenteredTitleBalancePadding(params: {
  hasExtraRightButton: boolean;
  containerWidth: number;
  leftSlotWidth: number;
  rightSlotWidthWithExtra: number;
  extraRightWidth: number;
  horizontalMargin: number;
  baseCenterHorizontalPadding: number;
  measuredTitleWidth: number;
}): number {
  if (!params.hasExtraRightButton) return 0;
  if (!Number.isFinite(params.containerWidth) || params.containerWidth <= 0) return 0;
  const availableWithoutBalance = Math.max(
    0,
    params.containerWidth -
      params.horizontalMargin * 2 -
      params.leftSlotWidth -
      params.rightSlotWidthWithExtra -
      params.baseCenterHorizontalPadding * 2,
  );
  const titleWidth = Math.max(0, Number.isFinite(params.measuredTitleWidth) ? params.measuredTitleWidth : 0);
  return Math.max(0, Math.min(params.extraRightWidth, Math.floor(availableWithoutBalance - titleWidth)));
}
