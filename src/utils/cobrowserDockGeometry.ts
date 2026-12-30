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
/** iOS 26+ `WKWebView.obscuredContentInsets.bottom` 的目标底部遮挡高度（覆盖走马灯胶囊与 10pt 净空，不裁切 WebView 整框）。 */
export const COBROWSER_OBSCURED_PILL_INSET = COBROWSER_INDICATOR_RESERVE + 2;
/** 网页视口真实可用高度低于该阈值时整体收起隐藏（保活不卸载、不虚构最小高度、绝不侵入抽屉或顶栏）。 */
export const COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT = 24;

export type CobrowserWebViewViewportLayoutInput = {
  sheetTopY: number;
  sheetTopYMax: number;
  hasSheetTopY: boolean;
  topInset: number;
  bannerVisible: boolean;
  bannerHeight: number;
  hostHeight: number;
  fallbackSheetBottomInset: number;
  /** 宿主原生是否支持 iOS 26+ `WKWebView.obscuredContentInsets`（仅 iOS 26+ 新二进制为 true）。 */
  usesNativeObscuredInsets?: boolean;
};

export type CobrowserWebViewViewportLayout = {
  /** 网页舞台顶沿 y（= topInset + bannerVisible 时的提示条高） */
  stageTopY: number;
  /** 实时钳制后的聊天抽屉顶沿 y */
  effectiveSheetY: number;
  /** WebView 实际视口底沿 y（恒对齐当前抽屉上沿 effectiveSheetY，不按网页 DOM 启发式分类切换） */
  viewportBottomY: number;
  /** WebView 实际视口高度（>= 24pt 为真实高度；< 24pt 为 0 整体隐藏，不虚构最小高度） */
  viewportHeight: number;
  /** 是否使用实时计算出的精确高度（有 sheetTopY 或已测量 hostHeight 时为 true） */
  usesLiveHeight: boolean;
  /** 仅在无 sheetTopY 且未测量 hostHeight 的独立兜底场景下使用的底部留空 */
  fallbackBottomMargin: number;
  /** 视口当前是否具备真实可见可交互高度 */
  visible: boolean;
  /** iOS 26+ 原生 `WKWebView.obscuredContentInsets.bottom`（收缩 CSS 布局视口避让底部胶囊而不截断滚动背景；不支持时为 0） */
  obscuredBottomInset: number;
  /**
   * 页尾滚出底部遮挡所需的滚动留白：
   * - iOS 26+（`usesNativeObscuredInsets = true`）：恒等于 `obscuredBottomInset`（正常 48pt），
   *   使文档滚动页 `maxScrollY = contentSize - H + O` 恰好把页尾停在胶囊上方，
   *   同时使 `height: 100%; overflow: hidden` 非文档滚动页满足 `(H - O) + O === H`（`maxScrollY === 0`，零多余文档滚动）；
   * - iOS 15–18 / Android 回退：96pt（极窄平滑缩减，隐藏态归 0）。
   */
  scrollBottomInset: number;
};

/**
 * 计算视口底沿紧贴抽屉上沿时，页尾完整滚出 96pt 底部渐变与胶囊所需的底部滚动余量。
 * 正常高度下返回 96pt；极窄空间下按 `viewportHeight - 24pt` 平滑缩减，避免 inset 大于视口本身。
 */
export function computeCobrowserWebViewScrollBottomInset(viewportHeight: number): number {
  'worklet';
  if (typeof viewportHeight !== 'number' || !Number.isFinite(viewportHeight)) {
    return COBROWSER_WORKSPACE_FADE_HEIGHT;
  }
  if (viewportHeight < COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT) return 0;
  return Math.min(
    COBROWSER_WORKSPACE_FADE_HEIGHT,
    Math.max(0, Math.round(viewportHeight - COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT)),
  );
}

/**
 * 计算 iOS 26+ `WKWebView.obscuredContentInsets.bottom`：
 * 正常高度下返回 48pt（覆盖底部走马灯胶囊并保 10pt 净空），极窄空间下按 `viewportHeight - 24pt`
 * 平滑缩减防止 CSS 布局视口归零；不支持原生 API 或视口隐藏时恒为 0。
 */
export function computeCobrowserObscuredBottomInset(
  viewportHeight: number,
  usesNativeObscuredInsets: boolean,
): number {
  'worklet';
  if (!usesNativeObscuredInsets) return 0;
  if (typeof viewportHeight !== 'number' || !Number.isFinite(viewportHeight)) {
    return COBROWSER_OBSCURED_PILL_INSET;
  }
  if (viewportHeight < COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT) return 0;
  return Math.min(
    COBROWSER_OBSCURED_PILL_INSET,
    Math.max(0, Math.round(viewportHeight - COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT)),
  );
}

/**
 * 与 WorkspaceBody 底部渐变遮罩 / TabIndicator 共享同一实时坐标源（`sheetTopY` / `sheetTopYMax`）
 * 的统一 WebView 视口布局纯函数（UI 线程 worklet，零页面类型猜测、零域名特判）：
 *  - 所有网页的视口底沿统一实时紧贴当前聊天抽屉上沿（`effectiveSheetY`），既不整屏延伸到抽屉背后，
 *    也不在渐变上方过早截断，更不因异步列表、视口外元素或弹窗锁滚而反复跳变宿主视口高度；
 *  - 内容在滚动中自然贯穿 96pt 底部渐变与胶囊背后，同时通过 `scrollBottomInset = 96pt`（iOS 原生
 *    `contentInset.bottom` / Android 幂等尾块）为文档页尾预留滚出渐变与胶囊上方的空间；
 *  - 极端压缩（可用高度 < 24pt）：整体缩至 `height: 0, visible: false`（不卸载 WebView 保护草稿，不虚构最小高度）。
 */
export function computeCobrowserWebViewViewportLayout(
  input: CobrowserWebViewViewportLayoutInput,
): CobrowserWebViewViewportLayout {
  'worklet';
  const safeTopInset =
    typeof input.topInset === 'number' && Number.isFinite(input.topInset)
      ? Math.max(0, input.topInset)
      : 0;
  const safeBannerH = input.bannerVisible
    ? Math.max(
        0,
        input.bannerHeight > 0 ? input.bannerHeight : COBROWSER_BANNER_CLEARANCE_HEIGHT,
      )
    : 0;
  const stageTopY = safeTopInset + safeBannerH;

  const usesNativeObscured = Boolean(input.usesNativeObscuredInsets);

  if (input.hasSheetTopY) {
    const effectiveSheetY = Math.min(input.sheetTopY, input.sheetTopYMax);
    const rawHeight = Math.max(0, effectiveSheetY - stageTopY);
    const visible = rawHeight >= COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT;
    const viewportHeight = visible ? rawHeight : 0;
    const viewportBottomY = visible ? stageTopY + viewportHeight : stageTopY;
    const obscuredBottomInset = visible
      ? computeCobrowserObscuredBottomInset(viewportHeight, usesNativeObscured)
      : 0;
    const scrollBottomInset = !visible
      ? 0
      : usesNativeObscured
        ? obscuredBottomInset
        : computeCobrowserWebViewScrollBottomInset(viewportHeight);
    return {
      stageTopY,
      effectiveSheetY,
      viewportBottomY,
      viewportHeight,
      usesLiveHeight: true,
      fallbackBottomMargin: 0,
      visible,
      obscuredBottomInset,
      scrollBottomInset,
    };
  }

  const safeFallbackSheet =
    typeof input.fallbackSheetBottomInset === 'number' &&
    Number.isFinite(input.fallbackSheetBottomInset)
      ? Math.max(0, input.fallbackSheetBottomInset)
      : 0;
  const safeHostH =
    typeof input.hostHeight === 'number' && Number.isFinite(input.hostHeight)
      ? Math.max(0, input.hostHeight)
      : 0;

  if (safeHostH > 0) {
    const effectiveSheetY = Math.max(0, safeHostH - safeFallbackSheet);
    const rawHeight = Math.max(0, effectiveSheetY - stageTopY);
    const visible = rawHeight >= COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT;
    const viewportHeight = visible ? rawHeight : 0;
    const viewportBottomY = visible ? stageTopY + viewportHeight : stageTopY;
    const obscuredBottomInset = visible
      ? computeCobrowserObscuredBottomInset(viewportHeight, usesNativeObscured)
      : 0;
    const scrollBottomInset = !visible
      ? 0
      : usesNativeObscured
        ? obscuredBottomInset
        : computeCobrowserWebViewScrollBottomInset(viewportHeight);
    return {
      stageTopY,
      effectiveSheetY,
      viewportBottomY,
      viewportHeight,
      usesLiveHeight: true,
      fallbackBottomMargin: 0,
      visible,
      obscuredBottomInset,
      scrollBottomInset,
    };
  }

  const fallbackObscured = usesNativeObscured ? COBROWSER_OBSCURED_PILL_INSET : 0;
  return {
    stageTopY,
    effectiveSheetY: 0,
    viewportBottomY: 0,
    viewportHeight: 0,
    usesLiveHeight: false,
    fallbackBottomMargin: Math.round(safeFallbackSheet),
    visible: true,
    obscuredBottomInset: fallbackObscured,
    scrollBottomInset: usesNativeObscured ? fallbackObscured : COBROWSER_WORKSPACE_FADE_HEIGHT,
  };
}

/** 浏览态与编辑态底部展开三岛工具栏底沿与 sheet 顶沿的安全间距（原地替代走马灯胶囊，不再双行堆叠）。 */
export const COBROWSER_DOCK_PILL_GAP = 12;
/** 底部三岛工具栏（浏览态/编辑态原地替代底部标签行）底沿与 sheet 顶沿的安全间距。 */
export const COBROWSER_DOCK_SHEET_EDIT_GAP = 8;
/** 顶部标题/按钮栏下沿与临时地址栏/信息面板顶沿的最小安全间距。 */
export const COBROWSER_DOCK_TOP_MARGIN = 6;
/** 信息面板与地址栏卡片之间的间距。 */
export const COBROWSER_DOCK_INFO_GAP = 6;
/** 尚未测量 onLayout 时三岛工具栏的默认高度（44pt 浮岛）。 */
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
  /** 地址栏编辑态跟随键盘顶沿（复用 TodayScreen 底部搜索框的同源 kbAnimHeight 紧贴策略）：
   *  仅当 followKeyboardWhenEditing=true 且 hostHeight > 0 时生效；缺省保持原有 sheetTopY 锚点。 */
  followKeyboardWhenEditing?: boolean;
  /** 实时键盘高度（非负 pt，来自 Math.max(0, -kbAnimHeight.value)）。 */
  keyboardHeight?: number;
  /** 地址编辑过渡进度（0 = 浏览态三浮岛，1 = 编辑态键盘上方；由 useSearchKeyboardTransition 随真实键盘帧驱动，缺省按 addressEditing 0/1 处理）。 */
  editTransitionProgress?: number;
  /** 本轮软键盘展开目标高度（pt，来自 useKeyboardHandler.onStart 实测，不硬编码键盘高度；0 表示无软键盘/物理键盘）。 */
  openKeyboardHeight?: number;
  /** 工作区容器总高（pt），用于计算距屏底/键盘顶沿的坐标。 */
  hostHeight?: number;
  /** 底部安全区高度（pt，键盘收起时贴合 home indicator / 导航栏，键盘弹起后平滑收敛至 12pt 净空）。 */
  bottomSafeInset?: number;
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

export type CobrowserNavControlMode =
  | 'disabled'
  | 'direct_back'
  | 'direct_forward'
  | 'expand_trigger'
  | 'dual_arrows';

/**
 * 左侧导航浮岛四态纯函数判定：
 * - 空历史（!back && !forward）：禁用单圆钮；
 * - 仅有后退历史（back && !forward）：单圆钮 `<`，点击直接后退；
 * - 仅有前进历史（!back && forward）：单圆钮 `>`，点击直接前进（无需盲点禁用 `<` 找前进）；
 * - 同时存在后退与前进历史（back && forward）：
 *   - 默认收起为单圆钮 `<`（expand_trigger），首次点击展开为左右双箭头胶囊 `[ < | > ]`（不导航）；
 *   - 展开后（dual_arrows）再次点击具体 `<` / `>` 执行实际导航。
 */
export function resolveCobrowserNavControlMode(
  canGoBack: boolean,
  canGoForward: boolean,
  navExpanded: boolean,
): CobrowserNavControlMode {
  if (!canGoBack && !canGoForward) return 'disabled';
  if (canGoBack && !canGoForward) return 'direct_back';
  if (!canGoBack && canGoForward) return 'direct_forward';
  return navExpanded ? 'dual_arrows' : 'expand_trigger';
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

  const browseAnchorBottomY = input.hasSheetTopY
    ? computeTabIndicatorLayout(input.sheetTopY, input.sheetTopYMax, input.topInset)
        .effectiveSheetY - COBROWSER_DOCK_SHEET_EDIT_GAP
    : typeof input.fallbackAnchorBottomY === 'number'
      ? input.fallbackAnchorBottomY
      : ceilingY + safeBarHeight + COBROWSER_DOCK_INFO_MAX_HEIGHT;

  let anchorBottomY: number;
  let usesSheetSafeAnchor = false;

  const rawEditP =
    typeof input.editTransitionProgress === 'number' &&
    Number.isFinite(input.editTransitionProgress)
      ? Math.max(0, Math.min(1, input.editTransitionProgress))
      : input.addressEditing
        ? 1
        : 0;

  if (
    rawEditP > 0 &&
    input.followKeyboardWhenEditing &&
    typeof input.hostHeight === 'number' &&
    Number.isFinite(input.hostHeight) &&
    input.hostHeight > 0
  ) {
    // 复刻 TodayScreen 底部搜索框键盘跟随公式：
    // 键盘收起时保留 restingGap = max(bottomSafeInset, 12) + 4，随键盘高度 0→30pt 平滑收敛至 12pt 紧贴键盘顶沿。
    // 关键：在 editTransitionProgress ∈ (0, 1) 的展开/退出过渡期，从浏览态基准 browseAnchorBottomY
    // 连续插值到真实目标键盘顶沿（hostHeight - openKeyboardHeight - 12）并受实时键盘顶沿上钳，
    // 彻底消除旧版「点击瞬间键盘=0 先瞬移至屏底再弹回键盘上方」的 300pt+ 跳变！
    const kbH =
      typeof input.keyboardHeight === 'number' && Number.isFinite(input.keyboardHeight)
        ? Math.max(0, input.keyboardHeight)
        : 0;
    const openKbH =
      typeof input.openKeyboardHeight === 'number' && Number.isFinite(input.openKeyboardHeight)
        ? Math.max(0, input.openKeyboardHeight)
        : 0;
    const safeBottom =
      typeof input.bottomSafeInset === 'number' && Number.isFinite(input.bottomSafeInset)
        ? Math.max(0, input.bottomSafeInset)
        : 0;
    const restingGap = Math.max(safeBottom, 12) + 4;
    const gap = kbH >= 30 ? 12 : restingGap + ((12 - restingGap) * kbH) / 30;
    const liveKbBottomY = input.hostHeight - kbH - gap;

    if (rawEditP >= 0.999) {
      anchorBottomY = liveKbBottomY;
    } else if (openKbH > 0) {
      const targetKbGap = openKbH >= 30 ? 12 : restingGap + ((12 - restingGap) * openKbH) / 30;
      const targetKbBottomY = input.hostHeight - openKbH - targetKbGap;
      const blended = browseAnchorBottomY + (targetKbBottomY - browseAnchorBottomY) * rawEditP;
      anchorBottomY = Math.min(liveKbBottomY, blended);
    } else {
      anchorBottomY = browseAnchorBottomY + (liveKbBottomY - browseAnchorBottomY) * rawEditP;
    }
    usesSheetSafeAnchor = true;
  } else if (input.hasSheetTopY) {
    // 单层原地过渡：展开后的三岛浏览器工具栏与编辑栏均原地替代底部走马灯胶囊，
    // 直接锚定在实时抽屉顶沿上方安全间距处（不双行堆叠、不改变 WebView 视口与留白）。
    anchorBottomY = browseAnchorBottomY;
    usesSheetSafeAnchor = true;
  } else {
    anchorBottomY = browseAnchorBottomY;
  }

  const rawAvailableHeight = Math.max(0, anchorBottomY - ceilingY);
  const cramped = rawAvailableHeight < safeBarHeight;
  // 防半截硬约束：只有真实可用空间 >= 完整工具栏高度时才呈现；
  // 极窄空间直接整体隐藏（boxHeight = 0, opacity = 0），绝不把工具栏裁成半截，也不虚构空间。
  const visible = !cramped;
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

export type CobrowserTabIndicatorTransition = {
  /** 活跃 CoBrowser 小胶囊自身透明度（iOS 26+ Liquid Glass 恒为 1，严禁置 0）。 */
  opacity: number;
  /** 活跃 CoBrowser 小胶囊自身缩放（p >= 0.015 立即 0.001 无缝交接给同位置同尺寸的中心玻璃胶囊）。 */
  scale: number;
  translateY: number;
  /** 其余非活跃小圆点的渐隐透明度（普通 View，非玻璃，展开前段 0→0.24 柔和淡出）。 */
  dotOpacity: number;
  /** 其余非活跃小圆点的微缩比例（1.0 → 0.6）。 */
  dotScale: number;
};

/**
 * 底部小胶囊（TabIndicator）与三浮岛中心胶囊共享同一 `toolbarProgress`（0=小胶囊，1=三浮岛）的像素级连续交接：
 * - `p < 0.015`：小胶囊静止在位；
 * - `p >= 0.015`（首帧！）：活跃小胶囊在像素完全一致的位置与尺寸（同 `pillW × 28pt`、同 `pillOffsetX`、同标题文字）
 *   无缝交接给 `CobrowserBottomDock` 内的单一 `AnimatedBouncyGlassCard` 连续形变，彻底消除旧版 28pt→40pt 阶跃硬切；
 * - 同行小圆点（非玻璃 View）在 `p: 0 → 0.24` 内柔和淡出微缩，不再一帧瞬灭；
 * - iOS 26+ Liquid Glass 下活跃胶囊祖先恒维持 `opacity === 1`、以 `scale = 0.001` 收隐。
 */
export function computeCobrowserTabIndicatorTransition(
  toolbarProgress: number,
  useLiquidGlass: boolean,
): CobrowserTabIndicatorTransition {
  'worklet';
  const p = Math.max(0, Math.min(1, Number.isFinite(toolbarProgress) ? toolbarProgress : 0));
  const handoffP = 0.015;
  const dotFadeT = Math.max(0, Math.min(1, p / 0.24));
  const dotOpacity = 1 - dotFadeT;
  const dotScale = 1 - 0.35 * dotFadeT;

  if (p >= handoffP) {
    return {
      opacity: useLiquidGlass ? 1 : 0,
      // iOS 26 Liquid Glass：以屏外 translateY:-10000 收隐而非压扁至 scale:0.001，
      // 防止重复 0.001↔1.0 奇异缩放导致 UIGlassEffect 丢失玻璃背景与边框。
      scale: useLiquidGlass ? 1 : 0.001,
      translateY: useLiquidGlass ? -10000 : 0,
      dotOpacity,
      dotScale,
    };
  }
  return {
    opacity: 1,
    scale: 1,
    translateY: 0,
    dotOpacity,
    dotScale,
  };
}

export type CobrowserTabPillOffsetInput = {
  scrollable: boolean;
  pillX: number;
  pillWidth: number;
  /** 静态态（<=8 项）下为居中簇宽度；横滚态（>8 项）下为 ScrollView 可视视口宽度。 */
  viewportWidth: number;
  /** 横滚态下内部 tabStripRow 在 contentContainer 内的 x 起点（含 paddingHorizontal）。 */
  rowX?: number;
  /** 横滚态下 ScrollView 当前横向滚动偏移量（contentOffset.x）。 */
  scrollOffsetX?: number;
};

/**
 * 计算当前激活小胶囊相对屏幕水平中心的真实位移（pt）：
 * - 静态态（<=8 项）：直接以居中簇中心为参考点（`pillCenter - clusterWidth / 2`）；
 * - 横滚态（>8 项）：将胶囊在内容轨道里的中心减去实时 `scrollOffsetX`，再与居中 ScrollView 视口中心对齐，
 *   并在可视视口边界内安全钳制，避免滚动条边缘或弹性回弹瞬间把展开起点拉到屏幕外。
 */
export function computeCobrowserTabPillOffsetX(input: CobrowserTabPillOffsetInput): number {
  const pillW = Number.isFinite(input.pillWidth) ? Math.max(0, input.pillWidth) : 0;
  const pillX = Number.isFinite(input.pillX) ? input.pillX : 0;
  const viewportW = Number.isFinite(input.viewportWidth) ? Math.max(0, input.viewportWidth) : 0;
  if (pillW <= 0 || viewportW <= 0) return 0;

  if (!input.scrollable) {
    const pillCenter = pillX + pillW / 2;
    return pillCenter - viewportW / 2;
  }

  const rowX = Number.isFinite(input.rowX) ? (input.rowX as number) : 0;
  const scrollOffsetX = Number.isFinite(input.scrollOffsetX) ? (input.scrollOffsetX as number) : 0;
  const pillViewportCenter = rowX + pillX + pillW / 2 - scrollOffsetX;
  const rawOffset = pillViewportCenter - viewportW / 2;
  const maxAbsOffset = Math.max(0, viewportW / 2);
  return Math.max(-maxAbsOffset, Math.min(maxAbsOffset, rawOffset));
}

/**
 * 计算左右圆形浮岛（`<` 与 `∨`）展开前藏在当前激活小胶囊背后的水平起始偏移量（pt）：
 * 即使在 >8 项横滚栏里激活胶囊靠最左或最右，两侧圆钮也始终从胶囊实际所在位置的后方滑出，不会在空中突现。
 */
export function computeCobrowserSideIslandStartOffsets(
  fullCenterWidth: number,
  pillWidth: number,
  pillOffsetX: number,
): { leftStartOffset: number; rightStartOffset: number } {
  'worklet';
  if (!Number.isFinite(fullCenterWidth) || fullCenterWidth <= 0) {
    return { leftStartOffset: 108, rightStartOffset: 108 };
  }
  const safePillW =
    Number.isFinite(pillWidth) && pillWidth > 0 ? pillWidth : fullCenterWidth * 0.52;
  const safeOffsetX = Number.isFinite(pillOffsetX) ? pillOffsetX : 0;
  const baseOffset = Math.max(48, (fullCenterWidth - safePillW) / 2 + 44);
  return {
    leftStartOffset: Math.max(12, baseOffset + safeOffsetX),
    rightStartOffset: Math.max(12, baseOffset - safeOffsetX),
  };
}

export type CobrowserToolbarMorphTransforms = {
  browseRowTranslateY: number;
  leftTranslateX: number;
  leftTranslateY: number;
  leftScale: number;
  leftOpacity: number;
  centerWidthFactor: number;
  centerHeight: number;
  centerTranslateY: number;
  centerScaleX: number;
  centerScaleY: number;
  centerOpacity: number;
  /** 中心胶囊内「折叠态标题（🌐 网页标题）」的柔和淡出透明度（p: 0→0.24）。 */
  collapsedLabelOpacity: number;
  /** 中心胶囊内「展开态居中网址（🔒 domain）」的柔和淡入透明度（p: 0.26→0.56，与标题零重叠）。 */
  expandedAddressOpacity: number;
  /** 中心胶囊内左右操作图标（≡ / ↻）的柔和淡入透明度（p: 0.32→0.64）。 */
  centerChromeOpacity: number;
  rightTranslateX: number;
  rightTranslateY: number;
  rightScale: number;
  rightOpacity: number;
  editInputTranslateY: number;
  editInputScaleX: number;
  editInputScaleY: number;
  editInputOpacity: number;
  editCancelTranslateX: number;
  editCancelTranslateY: number;
  editCancelScale: number;
  editCancelOpacity: number;
};

/**
 * 纯 GPU transform 驱动的小胶囊↔三浮岛展开与地址编辑键盘同步 worklet：
 * - 不动画化 BouncyGlassCard 布局 width/height，消除每帧 Yoga 重排与 layoutSubviews/UICornerConfiguration 重建卡顿；
 * - iOS 26+ Liquid Glass 下隐藏统一使用 `translateY: -10000` + `scale: 1` + `opacity: 1`（绝不把 UIGlassEffect 压成 0.001
 *   亚像素矩阵，避免多次展开/收起/编辑后玻璃背景与边框彻底丢失）；
 * - 中心胶囊内「小胶囊标题」与「展开态网址」在 `p ∈ [0, 0.24]` 与 `[0.26, 0.56]` 严格互斥交叉淡显，零重叠、零长时间空白、零重排。
 */
export function computeCobrowserToolbarMorphTransforms(
  toolbarProgress: number,
  editProgress: number,
  useLiquidGlass: boolean,
  sideStartOffset = 108,
): CobrowserToolbarMorphTransforms {
  'worklet';
  const p = Math.max(0, Math.min(1, Number.isFinite(toolbarProgress) ? toolbarProgress : 0));
  const e = Math.max(0, Math.min(1, Number.isFinite(editProgress) ? editProgress : 0));
  const safeSideOffset =
    Number.isFinite(sideStartOffset) && sideStartOffset > 0 ? sideStartOffset : 108;
  const expandHandoff = 0.015;
  const sideRevealStart = 0.14;
  const editHandoff = 0.22;
  const editCancelStart = 0.24;
  const offscreenY = -10000;

  const browseRowTranslateY = (1 - p) * 6;

  let leftTranslateX = safeSideOffset;
  let leftTranslateY = useLiquidGlass ? offscreenY : 0;
  let leftScale = useLiquidGlass ? 1 : 0.001;
  let leftOpacity = useLiquidGlass ? 1 : 0;
  let centerWidthFactor = 0.56;
  let centerHeight = COBROWSER_TAB_PILL_HEIGHT;
  let centerTranslateY = useLiquidGlass ? offscreenY : 0;
  let centerScaleX = useLiquidGlass ? 1 : 0.001;
  let centerScaleY = useLiquidGlass ? 1 : 0.001;
  let centerOpacity = useLiquidGlass ? 1 : 0;
  let collapsedLabelOpacity = 0;
  let expandedAddressOpacity = 0;
  let centerChromeOpacity = 0;
  let editInputTranslateY = useLiquidGlass ? offscreenY : 0;
  let editInputScale = useLiquidGlass ? 1 : 0.001;
  let editInputOpacity = useLiquidGlass ? 1 : 0;
  let editCancelTranslateX = -20;
  let editCancelTranslateY = useLiquidGlass ? offscreenY : 0;
  let editCancelScale = useLiquidGlass ? 1 : 0.001;
  let editCancelOpacity = useLiquidGlass ? 1 : 0;

  if (useLiquidGlass) {
    // ── Browse 3-island state (strictly disjoint from TabIndicator p < 0.015 and Edit e >= 0.22) ──
    if (p >= expandHandoff && e < editHandoff) {
      const editTuckT = e / editHandoff;
      centerTranslateY = 0;
      centerWidthFactor = (0.56 + 0.44 * p) * (1 - 0.04 * editTuckT);
      centerHeight =
        COBROWSER_TAB_PILL_HEIGHT + (COBROWSER_DOCK_DEFAULT_BAR_HEIGHT - COBROWSER_TAB_PILL_HEIGHT) * p;
      centerScaleX = centerWidthFactor;
      centerScaleY = (0.72 + 0.28 * p) * (1 - 0.04 * editTuckT);
      collapsedLabelOpacity = Math.max(0, Math.min(1, 1 - p / 0.24)) * (1 - editTuckT);
      expandedAddressOpacity = Math.max(0, Math.min(1, (p - 0.26) / 0.3)) * (1 - editTuckT);
      centerChromeOpacity = Math.max(0, Math.min(1, (p - 0.32) / 0.32)) * (1 - editTuckT);

      if (p >= sideRevealStart) {
        const sideT = (p - sideRevealStart) / (1 - sideRevealStart);
        leftTranslateY = 0;
        leftScale = (0.68 + 0.32 * sideT) * (1 - 0.16 * editTuckT);
        leftTranslateX = (1 - sideT) * safeSideOffset + editTuckT * 26;
      } else {
        leftTranslateY = offscreenY;
        leftScale = 1;
        leftTranslateX = safeSideOffset;
      }
    } else {
      leftTranslateX = safeSideOffset;
      leftTranslateY = offscreenY;
      leftScale = 1;
      centerTranslateY = offscreenY;
      centerWidthFactor = 0.56;
      centerHeight = COBROWSER_TAB_PILL_HEIGHT;
      centerScaleX = 1;
      centerScaleY = 1;
      collapsedLabelOpacity = 0;
      expandedAddressOpacity = 0;
      centerChromeOpacity = 0;
    }

    // ── Edit input + cancel X state (strictly disjoint from Browse e < 0.22) ──
    if (e >= editHandoff) {
      const editT = (e - editHandoff) / (1 - editHandoff);
      editInputTranslateY = 0;
      editInputScale = 0.94 + 0.06 * editT;
      if (e >= editCancelStart) {
        const cancelT = (e - editCancelStart) / (1 - editCancelStart);
        editCancelTranslateY = 0;
        editCancelScale = 0.78 + 0.22 * cancelT;
        editCancelTranslateX = cancelT >= 1 ? 0 : -(1 - cancelT) * 16;
      }
    }
  } else {
    // Android / iOS < 26: pure GPU transform + smooth opacity for edit & side reveal (zero layout thrash)
    const editBrowseFade = Math.max(0, Math.min(1, 1 - e / 0.32));
    const browseActive = p >= expandHandoff ? 1 : 0;
    const sideT = Math.max(0, Math.min(1, (p - sideRevealStart) / (1 - sideRevealStart)));

    centerOpacity = browseActive * editBrowseFade;
    centerWidthFactor = (0.56 + 0.44 * p) * (1 - 0.04 * (1 - editBrowseFade));
    centerHeight =
      COBROWSER_TAB_PILL_HEIGHT +
      (COBROWSER_DOCK_DEFAULT_BAR_HEIGHT - COBROWSER_TAB_PILL_HEIGHT) * p;
    centerScaleX = browseActive > 0 ? centerWidthFactor : 0.001;
    centerScaleY =
      browseActive > 0 ? (0.72 + 0.28 * p) * (1 - 0.04 * (1 - editBrowseFade)) : 0.001;
    collapsedLabelOpacity = Math.max(0, Math.min(1, 1 - p / 0.24)) * editBrowseFade;
    expandedAddressOpacity = Math.max(0, Math.min(1, (p - 0.26) / 0.3)) * editBrowseFade;
    centerChromeOpacity = Math.max(0, Math.min(1, (p - 0.32) / 0.32)) * editBrowseFade;

    leftOpacity = Math.max(0, Math.min(1, (p - sideRevealStart) / 0.36)) * editBrowseFade;
    leftScale = (0.68 + 0.32 * sideT) * (1 - 0.16 * (1 - editBrowseFade));
    leftTranslateX = (1 - sideT) * safeSideOffset + (1 - editBrowseFade) * 24;

    const editReveal = Math.max(0, Math.min(1, (e - 0.18) / 0.34));
    const cancelReveal = Math.max(0, Math.min(1, (e - 0.24) / 0.34));
    editInputOpacity = editReveal;
    editInputScale = 0.92 + 0.08 * e;
    editCancelOpacity = cancelReveal;
    editCancelScale = 0.78 + 0.22 * e;
    editCancelTranslateX = e >= 1 ? 0 : -(1 - e) * 16;
  }

  return {
    browseRowTranslateY,
    leftTranslateX,
    leftTranslateY,
    leftScale,
    leftOpacity,
    centerWidthFactor,
    centerHeight,
    centerTranslateY,
    centerScaleX,
    centerScaleY,
    centerOpacity,
    collapsedLabelOpacity,
    expandedAddressOpacity,
    centerChromeOpacity,
    rightTranslateX: leftTranslateX === 0 ? 0 : -leftTranslateX,
    rightTranslateY: leftTranslateY,
    rightScale: leftScale,
    rightOpacity: leftOpacity,
    editInputTranslateY,
    editInputScaleX: editInputScale,
    editInputScaleY: editInputScale,
    editInputOpacity,
    editCancelTranslateX,
    editCancelTranslateY,
    editCancelScale,
    editCancelOpacity,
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
