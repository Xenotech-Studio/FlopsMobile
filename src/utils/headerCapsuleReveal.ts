/**
 * 顶栏右上角胶囊（ChatScreen 后台任务/协同入口、TodayScreen 筛选入口）共用的平滑显隐参数与几何插值。
 *
 * 与 ChatScreen 既有协同入口过渡（collabCapsuleGrowStyle + collabEntryStyle）完全同源：
 * - 外层胶囊以 `justifyContent: 'flex-end'` + `overflow: 'hidden'` 从右侧锚定平滑伸缩宽度，
 *   保持右侧 ⋯ 原位不动且原生 MenuView 锚点不漂移；
 * - 新增图标格宽度 0 → slotWidth，透明度在进度 [0.35, 1] 内线性淡入（避免胶囊刚起步时图标浮出圆角边缘）；
 * - 全部纯函数带 `'worklet'` 标注，可在 Reanimated UI 线程与单元测试中直接调用。
 */

/** 展开时长（ms）：与 ChatScreen 协同入口动画（COLLAB_REOPEN_MS = 280）同一节奏族。 */
export const HEADER_CAPSULE_REVEAL_IN_MS = 240;

/** 收起时长（ms）：略快于展开，避免快速滚回或任务归零时产生拖尾感。 */
export const HEADER_CAPSULE_REVEAL_OUT_MS = 200;

/** 图标透明度淡入起点（与 ChatScreen collabEntryStyle 的 [0.35, 1] 一致）。 */
export const HEADER_CAPSULE_ICON_FADE_START = 0.35;

function clamp01(value: number): number {
  'worklet';
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** 通用单槽位透明度插值：progress <= 0.35 时为 0，[0.35, 1] 线性淡入到 1。 */
export function computeCapsuleSlotOpacity(progress: number): number {
  'worklet';
  const p = clamp01(progress);
  if (p <= HEADER_CAPSULE_ICON_FADE_START) return 0;
  return (p - HEADER_CAPSULE_ICON_FADE_START) / (1 - HEADER_CAPSULE_ICON_FADE_START);
}

/** 通用单槽位宽度插值：0 → slotWidth。 */
export function computeCapsuleSlotWidth(progress: number, slotWidth: number): number {
  'worklet';
  return clamp01(progress) * slotWidth;
}

/** 双态胶囊外宽插值（如 TodayScreen：48 ↔ 96 + hairline）。 */
export function computeTwoStateCapsuleWidth(
  progress: number,
  collapsedWidth: number,
  expandedWidth: number,
): number {
  'worklet';
  const p = clamp01(progress);
  return collapsedWidth + p * (expandedWidth - collapsedWidth);
}

/**
 * ChatScreen 三态胶囊联动宽度插值（同时驱动 后台任务 bgProgress ∈ [0,1] 与 协同入口 collabProgress ∈ [0,1]）：
 * - (0, 0) → 48 (singleWidth，单圆钮等价)
 * - (1, 0) → 88 (twoWidth，后台任务 + ⋯)
 * - (0, 1) → 88 (twoWidth，协同 + ⋯)
 * - (1, 1) → 132 (threeWidth，后台任务 + 协同 + ⋯，三格视觉中心严格 42/42 等距)
 * - 任意中间态平滑双线性插值，两个动画同时进行时无任何跳变。
 */
export function computeChatHeaderCapsuleWidth(
  bgProgress: number,
  collabProgress: number,
  singleWidth: number,
  twoWidth: number,
  threeWidth: number,
): number {
  'worklet';
  const bg = clamp01(bgProgress);
  const collab = clamp01(collabProgress);
  const baseWidth = singleWidth + bg * (twoWidth - singleWidth);
  const expandedWidth = twoWidth + bg * (threeWidth - twoWidth);
  return baseWidth + collab * (expandedWidth - baseWidth);
}
