/**
 * Pinned 对话区交互纯数学与布局计算（Reanimated UI 线程 worklet + Jest 单测共用）。
 * 零 UI/组件依赖，独立从零设计，不复用历史 TODO 实现。
 */

/** RNGH Pan 原生 activateAfterLongPress 阈值（ms）：按住到此进入第一段浮起可拖态并给轻震。 */
export const PIN_LIFT_DELAY_MS = 260;
/** 进入第一段浮起态后继续静止多久弹出第二段操作菜单（ms）；总长按时长 = 260 + 640 = 900ms。 */
export const PIN_MENU_EXTRA_HOLD_MS = 640;
/** 浮起态（菜单出现前）纵向拖动超过该距离即切入实时排序拖拽（pt）。 */
export const PIN_DRAG_START_SLOP = 8;
/** 菜单弹出后手指仍未抬起时，拖动超过该距离即自动收菜单并切入拖拽排序（pt）。 */
export const PIN_MENU_YANK_DRAG_SLOP = 16;
/** 菜单已展开且抬手后，重新抓起预览卡片拖动超过该距离即收菜单并接续拖拽排序（pt）。 */
export const PIN_PREVIEW_REGRAB_DRAG_SLOP = 10;
/** 拖拽/菜单结束后短暂抑制误点进对话的保护窗（ms）。 */
export const PIN_GESTURE_TAP_SUPPRESS_MS = 280;

export const PIN_ROW_DEFAULT_HEIGHT = 60;
export const PIN_DRAG_OVERSCROLL_FACTOR = 0.22;
export const PIN_DRAG_OVERSCROLL_MAX = 24;
/** 拖拽时轻微横向弹性跟随阻尼系数与上限（pt），让拇指自然滑动而不像锁死在硬轨道上。 */
export const PIN_DRAG_MICRO_X_FACTOR = 0.14;
export const PIN_DRAG_MICRO_X_MAX = 8;

export const PIN_MENU_ITEM_HEIGHT = 44;
export const PIN_MENU_VERTICAL_PADDING = 10;
export const PIN_MENU_GAP = 12;
export const PIN_SCREEN_SAFE_MARGIN = 12;

export type PinMenuLayout = {
  previewTop: number;
  menuTop: number;
  placement: 'below' | 'above';
  /** 预览卡片相对原始行顶部 Y 的垂直偏移（顶/底避让产生，接续拖拽时需补回坐标差）。 */
  shiftedDelta: number;
};

export type LockedMenuPanelGeometry = {
  /** 面板高度（已按锁定侧可用空间裁剪，绝不越出上下安全区） */
  height: number;
  /** 锁定侧实际可用最大高度（pt） */
  availableHeight: number;
  /** 内容高度超出锁定侧可用空间，需开启内部滚动 */
  needsScroll: boolean;
  /** 面板顶部 Y（placement === 'below' 时恒定紧贴预览卡下缘；'above' 时随 height 变化保持底缘紧贴预览卡上缘） */
  menuTop: number;
  /** placement === 'above' 时相对容器底部的 bottom 锚定值（恒定，height 弹簧动画时与预览卡间距严格锁定） */
  menuBottomInset: number;
};

/** 计算被拖行相对自身起始位置在 Pin 区内的合法纵向范围 [minY, maxY]。 */
export function computePinDragBounds(
  originIndex: number,
  heights: readonly number[],
): { minY: number; maxY: number } {
  'worklet';
  const count = heights.length;
  if (count <= 1 || originIndex < 0 || originIndex >= count) {
    return { minY: 0, maxY: 0 };
  }
  let above = 0;
  for (let i = 0; i < originIndex; i++) {
    above += heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
  }
  let below = 0;
  for (let i = originIndex + 1; i < count; i++) {
    below += heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
  }
  return { minY: -above, maxY: below };
}

/** 拖拽时的轻微横向跟手阻尼位移（平滑双曲软限幅，松手弹回 0）。 */
export function computePinDragMicroX(rawX: number): number {
  'worklet';
  if (!rawX) return 0;
  const scaled = rawX * PIN_DRAG_MICRO_X_FACTOR;
  const abs = Math.abs(scaled);
  const damped = (PIN_DRAG_MICRO_X_MAX * abs) / (PIN_DRAG_MICRO_X_MAX + abs);
  return scaled < 0 ? -damped : damped;
}

/** 拖拽位移限制：Pin 区内 1:1 跟手，超出顶/底边界给轻阻尼橡皮筋。 */
export function clampPinDragTranslation(
  originIndex: number,
  rawY: number,
  heights: readonly number[],
): number {
  'worklet';
  const { minY, maxY } = computePinDragBounds(originIndex, heights);
  if (rawY < minY) {
    const over = minY - rawY;
    return minY - Math.min(over * PIN_DRAG_OVERSCROLL_FACTOR, PIN_DRAG_OVERSCROLL_MAX);
  }
  if (rawY > maxY) {
    const over = rawY - maxY;
    return maxY + Math.min(over * PIN_DRAG_OVERSCROLL_FACTOR, PIN_DRAG_OVERSCROLL_MAX);
  }
  return rawY;
}

/**
 * 根据被拖行中心点 Y 实时计算目标槽位索引（0..count-1）。
 * 兼容不同行高（如有/无时间标签），越过相邻行中线即切换槽位，单调无抖动。
 */
export function computePinReorderTargetIndex(
  originIndex: number,
  translationY: number,
  heights: readonly number[],
): number {
  'worklet';
  const count = heights.length;
  if (count <= 1 || originIndex < 0 || originIndex >= count) {
    return Math.max(0, originIndex);
  }

  let originTop = 0;
  for (let i = 0; i < originIndex; i++) {
    originTop += heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
  }
  const originH = heights[originIndex] > 0 ? heights[originIndex] : PIN_ROW_DEFAULT_HEIGHT;
  const draggedCenterY = originTop + originH * 0.5 + translationY;

  let target = originIndex;
  if (translationY > 0) {
    let cursorTop = originTop + originH;
    for (let i = originIndex + 1; i < count; i++) {
      const h = heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
      if (draggedCenterY > cursorTop + h * 0.5) {
        target = i;
      } else {
        break;
      }
      cursorTop += h;
    }
  } else if (translationY < 0) {
    let cursorBottom = originTop;
    for (let i = originIndex - 1; i >= 0; i--) {
      const h = heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
      const mid = cursorBottom - h * 0.5;
      if (draggedCenterY < mid) {
        target = i;
      } else {
        break;
      }
      cursorBottom -= h;
    }
  }

  return target;
}

/** 非拖拽兄弟行的实时让位偏移（UI 线程弹簧目标）。 */
export function computePinSiblingOffset(
  index: number,
  dragIndex: number,
  hoverIndex: number,
  draggedHeight: number,
): number {
  'worklet';
  if (dragIndex < 0 || index === dragIndex || draggedHeight <= 0) return 0;
  if (dragIndex < hoverIndex && index > dragIndex && index <= hoverIndex) {
    return -draggedHeight;
  }
  if (dragIndex > hoverIndex && index >= hoverIndex && index < dragIndex) {
    return draggedHeight;
  }
  return 0;
}

/** 松手落位时被拖行应吸附到的精确位移（与最终重排后真实顶部位置零误差）。 */
export function computePinDraggedSettleOffset(
  originIndex: number,
  targetIndex: number,
  heights: readonly number[],
): number {
  'worklet';
  const count = heights.length;
  if (
    count <= 1 ||
    originIndex < 0 ||
    originIndex >= count ||
    targetIndex < 0 ||
    targetIndex >= count ||
    originIndex === targetIndex
  ) {
    return 0;
  }
  let offset = 0;
  if (targetIndex > originIndex) {
    for (let i = originIndex + 1; i <= targetIndex; i++) {
      offset += heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
    }
    return offset;
  }
  for (let i = targetIndex; i < originIndex; i++) {
    offset -= heights[i] > 0 ? heights[i] : PIN_ROW_DEFAULT_HEIGHT;
  }
  return offset;
}

/**
 * 长按预览卡片 + 操作菜单的屏幕上下安全区边界避让布局：
 *  - 优先在预览卡片下方展开菜单；
 *  - 若下方超出安全区，优先在预览卡片上方展开；
 *  - 若上下均紧张或卡片本就贴顶/贴底，自动平移 previewTop 让预览卡片与完整菜单同时落在安全区内。
 */
export function computePinMenuLayout(
  anchorY: number,
  anchorHeight: number,
  menuHeight: number,
  winHeight: number,
  insetTop: number,
  insetBottom: number,
): PinMenuLayout {
  const safeTop = insetTop + PIN_SCREEN_SAFE_MARGIN;
  const safeBottom = Math.max(safeTop + anchorHeight, winHeight - insetBottom - PIN_SCREEN_SAFE_MARGIN);
  const clampedAnchorY = Math.max(safeTop, Math.min(anchorY, safeBottom - anchorHeight));

  const belowMenuTop = clampedAnchorY + anchorHeight + PIN_MENU_GAP;
  if (belowMenuTop + menuHeight <= safeBottom) {
    return {
      previewTop: clampedAnchorY,
      menuTop: belowMenuTop,
      placement: 'below',
      shiftedDelta: clampedAnchorY - anchorY,
    };
  }

  const aboveMenuTop = clampedAnchorY - PIN_MENU_GAP - menuHeight;
  if (aboveMenuTop >= safeTop) {
    return {
      previewTop: clampedAnchorY,
      menuTop: aboveMenuTop,
      placement: 'above',
      shiftedDelta: clampedAnchorY - anchorY,
    };
  }

  // 贴近屏幕底部且上方不足：把预览卡与菜单整体上推至安全区内，优先保证菜单完整可见。
  const shiftedPreviewTop = Math.max(safeTop, safeBottom - menuHeight - PIN_MENU_GAP - anchorHeight);
  return {
    previewTop: shiftedPreviewTop,
    menuTop: Math.min(safeBottom - menuHeight, shiftedPreviewTop + anchorHeight + PIN_MENU_GAP),
    placement: 'below',
    shiftedDelta: shiftedPreviewTop - anchorY,
  };
}

/**
 * 在主菜单已锁定的上下侧（placement）与预览卡位置（previewTop）上计算子菜单或主菜单的几何尺寸：
 *  - 绝不翻转 placement（主菜单在上方则二级菜单仍在上方，主菜单在下方则二级菜单仍在下方）；
 *  - 贴近屏幕边缘或项目列表过长时，严格裁剪到锁定侧安全区可用高度并开启内部滚动，绝不越出屏幕。
 */
export function computeLockedSubmenuGeometry(
  lockedLayout: PinMenuLayout,
  anchorHeight: number,
  desiredHeight: number,
  winHeight: number,
  insetTop: number,
  insetBottom: number,
): LockedMenuPanelGeometry {
  const safeTop = insetTop + PIN_SCREEN_SAFE_MARGIN;
  const safeBottom = Math.max(
    safeTop + anchorHeight,
    winHeight - insetBottom - PIN_SCREEN_SAFE_MARGIN,
  );
  const clampedDesired = Math.max(PIN_MENU_ITEM_HEIGHT, desiredHeight);

  if (lockedLayout.placement === 'above') {
    const anchorBottomY = lockedLayout.previewTop - PIN_MENU_GAP;
    const availableHeight = Math.max(PIN_MENU_ITEM_HEIGHT, anchorBottomY - safeTop);
    const height = Math.min(clampedDesired, availableHeight);
    return {
      height,
      availableHeight,
      needsScroll: clampedDesired > availableHeight,
      menuTop: anchorBottomY - height,
      menuBottomInset: Math.max(0, winHeight - anchorBottomY),
    };
  }

  const menuTop = lockedLayout.previewTop + anchorHeight + PIN_MENU_GAP;
  const availableHeight = Math.max(PIN_MENU_ITEM_HEIGHT, safeBottom - menuTop);
  const height = Math.min(clampedDesired, availableHeight);
  return {
    height,
    availableHeight,
    needsScroll: clampedDesired > availableHeight,
    menuTop,
    menuBottomInset: Math.max(0, winHeight - (menuTop + height)),
  };
}
