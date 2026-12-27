/**
 * 今日页「Pin 的对话」完整跨平台交互区（从零设计，基于 RNGH 2 + Reanimated 4）。
 *
 * 同一行上互斥且平滑共存五种手势：
 *  1. 轻点：进入对话（配短暂按压延迟，起手滑/滚不闪暗）。
 *  2. 纵向滚动：立即让位给外层列表。
 *  3. 左滑：露出原有黑白灰快捷钮（取消 Pin / 删除）及柔和边缘渐变与文字差速。
 *  4. 第一段半长按（260ms 轻震直角浮起）→ 菜单弹出前直接拖：平滑过渡为圆角浮卡实时让位拖拽排序，松手带初速度弹簧落位并走原子 pin move 持久化。
 *  5. 第二段长按（900ms 中震）→ 圆角浮起预览卡片 + 沿卡片边缘生长的黑白灰操作菜单（自动顶底避让）；菜单态支持：
 *     - 点击菜单项（移到最前 / 取消 Pin / 删除确认弹窗，绝不静默删除）；
 *     - 未抬手直接拽动，或抬手后重新抓住浮起预览卡拖动 → 零重影无缝交接给真实行拖拽排序，同时遮罩与菜单顺滑收拢；
 *     - 点预览卡直接进入对话，点遮罩或按返回键顺滑退场（退场过程可随时打断）。
 */
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type AccessibilityActionInfo,
  type LayoutChangeEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  Extrapolation,
  cancelAnimation,
  interpolate,
  interpolateColor,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { PRESS_SPRING_CONFIG } from '../constants/animation';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowMenu } from '../theme/shadows';
import { LIST_ROW_TITLE_SIZE } from '../theme/typography';
import {
  preparePinLiftHaptic,
  triggerPinDragGrabHaptic,
  triggerPinDropHaptic,
  triggerPinLiftHaptic,
  triggerPinMenuHaptic,
  triggerPinSlotTickHaptic,
} from '../utils/pinLiftHaptics';
import { InboxAwaitingUserIcon, InboxBgTaskIcon, InboxRunSpinner, InboxUnreadCheck } from './InboxListIndicators';
import { BouncyGlassCard } from './BouncyGlassCard';
import {
  SwipeableConversationRow,
  type ConversationSwipeAction,
  type ConversationSwipeController,
} from './SwipeableConversationRow';
import {
  PIN_DRAG_START_SLOP,
  PIN_GESTURE_TAP_SUPPRESS_MS,
  PIN_LIFT_DELAY_MS,
  PIN_MENU_EXTRA_HOLD_MS,
  PIN_MENU_GAP,
  PIN_MENU_ITEM_HEIGHT,
  PIN_MENU_VERTICAL_PADDING,
  PIN_MENU_YANK_DRAG_SLOP,
  PIN_PREVIEW_REGRAB_DRAG_SLOP,
  PIN_ROW_DEFAULT_HEIGHT,
  PIN_SCREEN_SAFE_MARGIN,
  clampPinDragTranslation,
  computeLockedSubmenuGeometry,
  computePinDragMicroX,
  computePinDraggedSettleOffset,
  computePinMenuLayout,
  computePinReorderTargetIndex,
  computePinSiblingOffset,
} from './pinnedSwipeMath';
import type {
  ConversationPinState,
  ProjectAssignmentStatus,
} from './conversationMenuHelpers';

const PIN_MENU_SUBTITLE_ITEM_HEIGHT = 54;
const PIN_MENU_SUBMENU_HEADER_HEIGHT = 44;
/** 对齐 iOS 26 原生菜单：同组内无细线，仅组间放一条轻量 hairline 分隔线（上下各 6pt 留白） */
const PIN_MENU_GROUP_DIVIDER_HEIGHT = 13;
const PIN_MENU_GLASS_CORNER_RADIUS = 28;
const PIN_MENU_FALLBACK_CORNER_RADIUS = 24;
const PIN_PREVIEW_CORNER_RADIUS = 18;
const MENU_BACKDROP_LIGHT = 'rgba(0,0,0,0.08)';
const MENU_GLASS_BACKDROP_LIGHT = 'rgba(0,0,0,0.16)';
const MENU_ANDROID_BACKDROP_LIGHT = 'rgba(0,0,0,0.16)';
const MENU_BACKDROP_DARK = 'rgba(0,0,0,0.36)';

const PHASE_IDLE = 0;
const PHASE_LIFTED = 1;
const PHASE_DRAGGING = 2;
const PHASE_MENU = 3;

function liftedRowBackground(progress: number, canvas: string, liftedSurface: string) {
  'worklet';
  if (progress <= 0) return canvas;
  if (progress >= 1) return liftedSurface;
  return interpolateColor(progress, [0, 1], [canvas, liftedSurface]);
}

/**
 * 动效物理词典（全 UI 线程驱动，兼顾 120Hz/60Hz iOS 与 Android）：
 *  - LIFT_SPRING：半长按浮起与落回，轻质量快起步、约 3% 柔和弹性，不拖泥带水。
 *  - MENU_BLOOM_SPRING：菜单沿卡片边缘弹性生长（ζ≈0.66），利落灵动不过度晃动。
 *  - SIBLING_SPRING：兄弟行实时让位（ζ≈0.75），取消硬截断，保留轻微缓冲感。
 *  - SETTLE_SPRING：松手带手指速度自然落位，与卡片降落同步完成。
 */
const LIFT_SPRING_CONFIG = {
  damping: 20,
  stiffness: 460,
  mass: 0.55,
} as const;

const MENU_BLOOM_SPRING_CONFIG = {
  damping: 19,
  stiffness: 430,
  mass: 0.6,
} as const;

/** 主菜单 ↔ 二级菜单形变弹簧（ζ≈0.52）：高度与内容同步适度 Q 弹过冲后利落落定。 */
const SUBMENU_MORPH_SPRING_CONFIG = {
  damping: 16,
  stiffness: 330,
  mass: 0.72,
} as const;

const SUBMENU_MORPH_REDUCED_MS = 120;

const SIBLING_SPRING_CONFIG = {
  damping: 23,
  stiffness: 390,
  mass: 0.6,
} as const;

const SETTLE_SPRING_BASE = {
  damping: 24,
  stiffness: 380,
  mass: 0.62,
} as const;

const MENU_EXIT_DURATION_MS = 170;
const MENU_EXIT_REDUCED_MS = 85;
const HANDOFF_COLLAPSE_DURATION_MS = 135;

/**
 * 复用与 AnimatedCircleButton.IS_IOS_LIQUID_GLASS 一致的 iOS 26+ 门控判定：
 * 仅在支持 UIGlassEffect 的 iOS 26+ 使用原生 BouncyGlassCard，
 * iOS < 26 与 Android 回退既有克制黑白灰实底卡片（不自造假玻璃）。
 */
function isIosLiquidGlassSupported(): boolean {
  return Platform.OS === 'ios' && parseFloat(String(Platform.Version)) >= 26;
}

export type PinContextMenuActionItem = {
  id: string;
  testID: string;
  label: string;
  /** 可选灰字副标题（如当前项目名 / 未分配项目 / 暂不可用 / 需先解锁） */
  subtitle?: string | null;
  /** Ionicons 图标名，与项目现有图标体系一致 */
  icon: string;
  /** 右侧附加展开箭头，指示进入二级菜单 */
  hasSubmenu?: boolean;
  /** 暂不可用/受限态：视觉弱化，不假称可用 */
  unavailable?: boolean;
  destructive?: boolean;
  /** 可选分组分隔标记（供后续扩展多组菜单项复用） */
  sectionBreakBefore?: boolean;
  onPress: () => void;
};

export type ConversationProjectSubmenuData = {
  projects: ReadonlyArray<{ id: string; name?: string | null }>;
  currentProjectId: string | null;
  hasPlacementMeta: boolean;
  isLoading: boolean;
  error: string | null;
  onRetryLoad?: () => void;
  onSelectProject: (projectId: string | null) => void;
};

export type PinnedConversationItemData = {
  id: string;
  title: string;
  timeLabel?: string | null;
  awaitingUser?: boolean;
  deleting?: boolean;
  running?: boolean;
  bgRunning?: boolean;
  unread?: boolean;
  onPress: () => void;
  onUnpin: () => void;
  onRequestDelete: () => void;
  actions: ReadonlyArray<ConversationSwipeAction>;
  /** 菜单来源：pinned 保留拖拽与移到最前，normal 为普通列表共用同款浮起预览卡 + 菜单 */
  source?: 'pinned' | 'normal';
  /** Pin 三态（缺省视为 'pinned' 以兼容旧单测） */
  pinState?: ConversationPinState;
  onPin?: () => void;
  onCollapse?: () => void;
  onRename?: () => void;
  renameDisabledReason?: string | null;
  onMarkUnread?: () => void;
  onCopyRef?: () => void;
  onShowInfo?: () => void;
  onArchive?: () => void;
  archiveUnavailable?: boolean;
  projectStatus?: ProjectAssignmentStatus;
  projectSubmenu?: ConversationProjectSubmenuData;
};

export type ActivePinMenuState = {
  item: PinnedConversationItemData;
  index: number;
  count: number;
  source?: 'pinned' | 'normal';
  anchorX: number;
  anchorY: number;
  anchorWidth: number;
  anchorHeight: number;
  hostWidth?: number;
  hostHeight?: number;
};

export type PinRowLocalVisuals = {
  localLiftSV: SharedValue<number>;
  localChargeSV: SharedValue<number>;
  localCornerSV: SharedValue<number>;
  localDragXSV: SharedValue<number>;
  localDragYSV: SharedValue<number>;
  localDragActiveSV: SharedValue<number>;
  reset: () => void;
};

export type PinnedConversationsController = {
  hostRef: React.RefObject<View | null>;
  phaseSV: SharedValue<number>;
  liftedIndexSV: SharedValue<number>;
  /** 当前行浮起强度 0→1（UI 线程弹簧：驱动第一段浮起 scale、轻阴影与直角细描边） */
  liftProgressSV: SharedValue<number>;
  /** 拖拽卡片圆角与内缩强度 0→1（第一段浮起严格保持 0 直角，仅进入拖拽态时柔化为圆角卡） */
  dragCardCornerSV: SharedValue<number>;
  /** 半长按蓄力进度 0→1（260ms→900ms 之间轻微呼吸蓄能，弹菜单时顺势释放） */
  holdChargeSV: SharedValue<number>;
  activeDragIndexSV: SharedValue<number>;
  hoverIndexSV: SharedValue<number>;
  dragTranslationYSV: SharedValue<number>;
  /** 拖拽时横向轻阻尼微跟随，松手回 0 */
  dragTranslationXSV: SharedValue<number>;
  draggedHeightSV: SharedValue<number>;
  rowHeightsSV: SharedValue<number[]>;
  /** 菜单→拖拽交接状态（共享于行与浮层，保证不松手转拖和抬手重抓同帧零重影交接） */
  menuHandingOffSV: SharedValue<number>;
  menuHandoffFadeSV: SharedValue<number>;
  /** 当前正由浮层预览卡代为展示（含平滑退场期间）的行索引，避免顶/底避让退场时出现原行与预览卡双影 */
  menuSourceIndexSV: SharedValue<number>;
  /** 普通列表行打开菜单期间隐藏原行用（UI 线程共享值，避免触发整页/全部列表行 React 重渲染） */
  menuSourceRowIdSV: SharedValue<string>;
  /** 拖拽松手触发重排后，等待 React 提交新顺序再同步归零视觉偏移，消除 1-4 帧回闪 */
  pendingReorderHoldSV: SharedValue<number>;
  /** 仅供 PinnedConversationMenuHost 订阅菜单状态（隔离 TodayScreen/ProjectScreen 800+ 视图重渲染） */
  subscribeMenu: (listener: () => void) => () => void;
  getActiveMenu: () => ActivePinMenuState | null;
  /** 注册每行本地动画共享值与重置器（预览卡重抓直接写目标行 local SV，兄弟行零订阅零 worklet 扇出） */
  registerRowVisuals: (rowKey: string, visuals: PinRowLocalVisuals) => () => void;
  getRowVisuals: (rowKey: string) => PinRowLocalVisuals | null;
  /** React 提交重排后的列表项时在 useLayoutEffect 同步释放拖拽视觉保持，实现零回闪无缝切换 */
  flushPendingReorderReset: (currentItemIds?: ReadonlyArray<string>) => void;
  /** 兼容只读 getter：读取当前菜单/隐藏行/拖拽行快照（不触发调用方重渲染） */
  readonly menuSourceRowId: string | null;
  readonly activeMenu: ActivePinMenuState | null;
  readonly activeDragRowId: string | null;
  isTapSuppressed: () => boolean;
  markTapSuppressed: () => void;
  updateRowHeight: (index: number, height: number, count: number) => void;
  syncItemCount: (count: number) => void;
  openMenu: (menu: ActivePinMenuState) => void;
  clearMenuSourceRow: () => void;
  dismissMenu: (opts?: { suppressTap?: boolean; keepDragActive?: boolean }) => void;
  /** 注册/清除二级菜单返回拦截器（Android 返回键优先从二级菜单退回主菜单） */
  setBackInterceptor: (fn: (() => boolean) | null) => void;
  /** 标记当前是否处于第一段浮起态（供纯 JS ref 版 isTapSuppressed 使用，严禁在渲染期读取 SharedValue.value） */
  setLiftActive: (active: boolean) => void;
  beginDragLock: (rowId: string) => void;
  endDragAndCommit: (
    itemId: string,
    originIndex: number,
    targetIndex: number,
    closeMenu?: boolean,
  ) => void;
  cancelAllInteractions: () => void;
  onReorder: (id: string, toVisibleIndex: number) => void;
};

/**
 * Pin 区手势与浮层菜单共享控制器（由 TodayScreen / ProjectScreen 持有，同时传给列表行与根级的
 * PinnedConversationMenuHost，保证菜单浮层在同一个 GestureHandlerRootView 内、菜单后抓卡拖拽不断触且同帧零重影）。
 */
export function usePinnedConversationsController({
  sessionKey,
  onReorder,
  onDragActiveChange,
  onMenuOpenChange,
  onMenuItemOpen,
  swipeController,
}: {
  sessionKey: string | null;
  onReorder: (id: string, toVisibleIndex: number) => void;
  onDragActiveChange?: (active: boolean) => void;
  onMenuOpenChange?: (open: boolean) => void;
  onMenuItemOpen?: (id: string) => void;
  swipeController?: ConversationSwipeController | null;
}): PinnedConversationsController {
  const hostRef = useRef<View | null>(null);
  const phaseSV = useSharedValue(PHASE_IDLE);
  const liftedIndexSV = useSharedValue(-1);
  const liftProgressSV = useSharedValue(0);
  const dragCardCornerSV = useSharedValue(0);
  const holdChargeSV = useSharedValue(0);
  const activeDragIndexSV = useSharedValue(-1);
  const hoverIndexSV = useSharedValue(-1);
  const dragTranslationYSV = useSharedValue(0);
  const dragTranslationXSV = useSharedValue(0);
  const draggedHeightSV = useSharedValue(PIN_ROW_DEFAULT_HEIGHT);
  const rowHeightsSV = useSharedValue<number[]>([]);
  const menuHandingOffSV = useSharedValue(0);
  const menuHandoffFadeSV = useSharedValue(0);
  const menuSourceIndexSV = useSharedValue(-1);
  const menuSourceRowIdSV = useSharedValue('');
  const pendingReorderHoldSV = useSharedValue(0);

  // 菜单/隐藏行/拖拽态通过 ref + 极简外部订阅管理，不放进 controller 所在屏幕的 useState：
  // 彻底避免开关菜单与拖拽起落触发 TodayScreen / ProjectScreen 及 20+ 列表行整树重渲染（Android dev 卡顿主因）。
  const activeMenuRef = useRef<ActivePinMenuState | null>(null);
  const menuSourceRowIdRef = useRef<string | null>(null);
  const activeDragRowIdRef = useRef<string | null>(null);
  const isLiftedRef = useRef(false);
  const rowHeightsRef = useRef<number[]>([]);
  const menuListenersRef = useRef<Set<() => void>>(new Set());
  const rowVisualsRef = useRef<Map<string, PinRowLocalVisuals>>(new Map());
  const pendingReorderRef = useRef<{
    itemId: string;
    targetIndex: number;
    fallbackTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const registerRowVisuals = useCallback((rowKey: string, visuals: PinRowLocalVisuals) => {
    rowVisualsRef.current.set(rowKey, visuals);
    return () => {
      if (rowVisualsRef.current.get(rowKey) === visuals) {
        rowVisualsRef.current.delete(rowKey);
      }
    };
  }, []);

  const getRowVisuals = useCallback(
    (rowKey: string): PinRowLocalVisuals | null => rowVisualsRef.current.get(rowKey) ?? null,
    [],
  );

  const notifyMenuListeners = useCallback(() => {
    menuListenersRef.current.forEach((listener) => {
      listener();
    });
  }, []);

  const subscribeMenu = useCallback((listener: () => void) => {
    menuListenersRef.current.add(listener);
    return () => {
      menuListenersRef.current.delete(listener);
    };
  }, []);

  const getActiveMenu = useCallback(() => activeMenuRef.current, []);

  const tapSuppressedUntilRef = useRef(0);
  const backInterceptorRef = useRef<(() => boolean) | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const onDragActiveChangeRef = useRef(onDragActiveChange);
  onDragActiveChangeRef.current = onDragActiveChange;
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  const onMenuItemOpenRef = useRef(onMenuItemOpen);
  onMenuItemOpenRef.current = onMenuItemOpen;
  const swipeControllerRef = useRef(swipeController);
  swipeControllerRef.current = swipeController;

  const setLiftActive = useCallback((active: boolean) => {
    isLiftedRef.current = active;
  }, []);

  const markTapSuppressed = useCallback(() => {
    tapSuppressedUntilRef.current = Date.now() + PIN_GESTURE_TAP_SUPPRESS_MS;
  }, []);

  // 严禁在 isTapSuppressed 中读取 Reanimated SharedValue.value：
  // 该回调会被 ConversationRow 的 <Pressable style={({ pressed }) => ...}> 在 React 渲染阶段同步调用，
  // 读取 SharedValue.value 既会刷屏 [Reanimated] Reading from `value` during component render，
  // 也会通过 runOnUISync 跨线程阻塞 JS 线程。全部改由纯 JS ref 维护实时状态。
  const isTapSuppressed = useCallback(() => {
    if (
      isLiftedRef.current ||
      activeDragRowIdRef.current !== null ||
      activeMenuRef.current !== null
    ) {
      return true;
    }
    return Date.now() < tapSuppressedUntilRef.current;
  }, []);

  const clearPendingReorderTimer = useCallback(() => {
    if (pendingReorderRef.current?.fallbackTimer != null) {
      clearTimeout(pendingReorderRef.current.fallbackTimer);
    }
    pendingReorderRef.current = null;
  }, []);

  const resetVisualSharedValues = useCallback(() => {
    clearPendingReorderTimer();
    cancelAnimation(liftProgressSV);
    cancelAnimation(dragCardCornerSV);
    cancelAnimation(holdChargeSV);
    cancelAnimation(dragTranslationYSV);
    cancelAnimation(dragTranslationXSV);
    cancelAnimation(menuHandoffFadeSV);
    phaseSV.value = PHASE_IDLE;
    pendingReorderHoldSV.value = 0;
    liftedIndexSV.value = -1;
    liftProgressSV.value = 0;
    dragCardCornerSV.value = 0;
    holdChargeSV.value = 0;
    activeDragIndexSV.value = -1;
    hoverIndexSV.value = -1;
    dragTranslationYSV.value = 0;
    dragTranslationXSV.value = 0;
    menuHandingOffSV.value = 0;
    menuHandoffFadeSV.value = 0;
    menuSourceIndexSV.value = -1;
    menuSourceRowIdSV.value = '';
    rowVisualsRef.current.forEach((visuals) => {
      visuals.reset();
    });
  }, [
    activeDragIndexSV,
    clearPendingReorderTimer,
    dragCardCornerSV,
    dragTranslationXSV,
    dragTranslationYSV,
    holdChargeSV,
    hoverIndexSV,
    liftProgressSV,
    liftedIndexSV,
    menuHandoffFadeSV,
    menuHandingOffSV,
    menuSourceIndexSV,
    menuSourceRowIdSV,
    pendingReorderHoldSV,
    phaseSV,
  ]);

  const flushPendingReorderReset = useCallback(
    (currentItemIds?: ReadonlyArray<string>) => {
      const pending = pendingReorderRef.current;
      if (!pending) return;
      if (pendingReorderHoldSV.value === 0) {
        clearPendingReorderTimer();
        return;
      }
      if (
        currentItemIds &&
        currentItemIds[pending.targetIndex] !== pending.itemId &&
        currentItemIds.includes(pending.itemId)
      ) {
        // React 尚未把重排后的顺序提交到本轮 commit，继续保持视觉定位等待真实重排提交。
        return;
      }
      resetVisualSharedValues();
    },
    [clearPendingReorderTimer, pendingReorderHoldSV, resetVisualSharedValues],
  );

  useEffect(
    () => () => {
      clearPendingReorderTimer();
    },
    [clearPendingReorderTimer],
  );

  const cancelAllInteractions = useCallback(() => {
    resetVisualSharedValues();
    const hadMenu = activeMenuRef.current !== null;
    activeMenuRef.current = null;
    menuSourceRowIdRef.current = null;
    activeDragRowIdRef.current = null;
    isLiftedRef.current = false;
    if (hadMenu) {
      notifyMenuListeners();
    }
    onMenuOpenChangeRef.current?.(false);
    onDragActiveChangeRef.current?.(false);
  }, [notifyMenuListeners, resetVisualSharedValues]);

  // 账号/会话切换时立即复位，防跨号残留。
  useEffect(() => {
    cancelAllInteractions();
  }, [sessionKey, cancelAllInteractions]);

  // 切后台时自动收起菜单与取消拖拽，避免回前台卡在半空态或锁死纵滚。
  useEffect(() => {
    const sub = AppState.addEventListener?.('change', (state) => {
      if (state !== 'active') {
        cancelAllInteractions();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [cancelAllInteractions]);

  const syncItemCount = useCallback(
    (count: number) => {
      const prev = rowHeightsRef.current;
      if (prev.length === count) return;
      const next = Array.from({ length: count }, (_, i) =>
        i < prev.length && prev[i] > 0 ? prev[i] : PIN_ROW_DEFAULT_HEIGHT,
      );
      rowHeightsRef.current = next;
      rowHeightsSV.value = next;
    },
    [rowHeightsSV],
  );

  const updateRowHeight = useCallback(
    (index: number, height: number, count: number) => {
      if (height <= 0 || index < 0 || index >= count) return;
      const prev = rowHeightsRef.current;
      if (prev.length === count && Math.abs((prev[index] ?? 0) - height) < 0.5) return;
      const next = Array.from({ length: count }, (_, i) =>
        i === index ? height : i < prev.length && prev[i] > 0 ? prev[i] : PIN_ROW_DEFAULT_HEIGHT,
      );
      rowHeightsRef.current = next;
      rowHeightsSV.value = next;
    },
    [rowHeightsSV],
  );

  const openMenu = useCallback(
    (menu: ActivePinMenuState) => {
      swipeControllerRef.current?.closeOpenRow();
      isLiftedRef.current = false;
      menuHandingOffSV.value = 0;
      menuHandoffFadeSV.value = 0;
      const isNormal = menu.source === 'normal';
      // 延迟到 PinnedConversationMenuHost 实际提交预览卡（useLayoutEffect）时再写 menuSourceIndexSV / menuSourceRowIdSV，
      // 彻底消除 Android Dev 浮层挂载期间“原行已隐但预览卡未出”的 ~250ms 空白空洞。
      menuSourceRowIdRef.current = isNormal ? menu.item.id : null;
      activeMenuRef.current = menu;
      notifyMenuListeners();
      onMenuItemOpenRef.current?.(menu.item.id);
      onMenuOpenChangeRef.current?.(true);
    },
    [menuHandoffFadeSV, menuHandingOffSV, notifyMenuListeners],
  );

  const clearMenuSourceRow = useCallback(() => {
    menuSourceRowIdRef.current = null;
    menuSourceRowIdSV.value = '';
  }, [menuSourceRowIdSV]);

  const setBackInterceptor = useCallback((fn: (() => boolean) | null) => {
    backInterceptorRef.current = fn;
  }, []);

  const dismissMenu = useCallback(
    (opts?: { suppressTap?: boolean; keepDragActive?: boolean }) => {
      if (opts?.suppressTap) {
        markTapSuppressed();
      }
      const hadMenu = activeMenuRef.current !== null;
      activeMenuRef.current = null;
      if (hadMenu) {
        notifyMenuListeners();
      }
      onMenuOpenChangeRef.current?.(false);
      if (!opts?.keepDragActive) {
        isLiftedRef.current = false;
        liftedIndexSV.value = -1;
        liftProgressSV.value = 0;
        dragCardCornerSV.value = 0;
        holdChargeSV.value = 0;
        rowVisualsRef.current.forEach((visuals) => {
          visuals.reset();
        });
        if (phaseSV.value === PHASE_MENU) {
          phaseSV.value = PHASE_IDLE;
        }
      }
    },
    [
      dragCardCornerSV,
      holdChargeSV,
      liftProgressSV,
      liftedIndexSV,
      markTapSuppressed,
      notifyMenuListeners,
      phaseSV,
    ],
  );

  const beginDragLock = useCallback((rowId: string) => {
    swipeControllerRef.current?.closeOpenRow();
    isLiftedRef.current = false;
    activeDragRowIdRef.current = rowId;
    onDragActiveChangeRef.current?.(true);
  }, []);

  const endDragAndCommit = useCallback(
    (itemId: string, originIndex: number, targetIndex: number, closeMenu = false) => {
      markTapSuppressed();
      const didReorder = targetIndex !== originIndex && targetIndex >= 0;
      if (didReorder) {
        triggerPinDropHaptic();
        // 先标记 pendingReorderHoldSV 并延迟到新顺序真正提交到 useLayoutEffect 时再同步清零共享值，
        // 彻底消除“onReorder 尚未提交、UI 线程已先归零偏移”造成的 1-4 帧回弹闪跳。
        clearPendingReorderTimer();
        pendingReorderHoldSV.value = 1;
        phaseSV.value = PHASE_IDLE;
        const fallbackTimer = setTimeout(() => {
          if (pendingReorderRef.current?.fallbackTimer === fallbackTimer) {
            if (pendingReorderHoldSV.value === 1) {
              resetVisualSharedValues();
            } else {
              clearPendingReorderTimer();
            }
          }
        }, 220);
        pendingReorderRef.current = { itemId, targetIndex, fallbackTimer };
        onReorderRef.current(itemId, targetIndex);
      } else {
        resetVisualSharedValues();
      }
      if (closeMenu) {
        const hadMenu = activeMenuRef.current !== null;
        activeMenuRef.current = null;
        if (hadMenu) {
          notifyMenuListeners();
        }
        onMenuOpenChangeRef.current?.(false);
      }
      activeDragRowIdRef.current = null;
      isLiftedRef.current = false;
      onDragActiveChangeRef.current?.(false);
    },
    [
      clearPendingReorderTimer,
      markTapSuppressed,
      notifyMenuListeners,
      pendingReorderHoldSV,
      phaseSV,
      resetVisualSharedValues,
    ],
  );

  const handleReorder = useCallback((id: string, toVisibleIndex: number) => {
    onReorderRef.current(id, toVisibleIndex);
  }, []);

  return useMemo(
    () => ({
      hostRef,
      phaseSV,
      liftedIndexSV,
      liftProgressSV,
      dragCardCornerSV,
      holdChargeSV,
      activeDragIndexSV,
      hoverIndexSV,
      dragTranslationYSV,
      dragTranslationXSV,
      draggedHeightSV,
      rowHeightsSV,
      menuHandingOffSV,
      menuHandoffFadeSV,
      menuSourceIndexSV,
      menuSourceRowIdSV,
      pendingReorderHoldSV,
      subscribeMenu,
      getActiveMenu,
      registerRowVisuals,
      getRowVisuals,
      flushPendingReorderReset,
      get menuSourceRowId() {
        return menuSourceRowIdRef.current;
      },
      get activeMenu() {
        return activeMenuRef.current;
      },
      get activeDragRowId() {
        return activeDragRowIdRef.current;
      },
      isTapSuppressed,
      markTapSuppressed,
      updateRowHeight,
      syncItemCount,
      openMenu,
      clearMenuSourceRow,
      dismissMenu,
      setBackInterceptor,
      setLiftActive,
      beginDragLock,
      endDragAndCommit,
      cancelAllInteractions,
      onReorder: handleReorder,
    }),
    [
      hostRef,
      phaseSV,
      liftedIndexSV,
      liftProgressSV,
      dragCardCornerSV,
      holdChargeSV,
      activeDragIndexSV,
      hoverIndexSV,
      dragTranslationYSV,
      dragTranslationXSV,
      draggedHeightSV,
      rowHeightsSV,
      menuHandingOffSV,
      menuHandoffFadeSV,
      menuSourceIndexSV,
      menuSourceRowIdSV,
      pendingReorderHoldSV,
      subscribeMenu,
      getActiveMenu,
      registerRowVisuals,
      getRowVisuals,
      flushPendingReorderReset,
      isTapSuppressed,
      markTapSuppressed,
      updateRowHeight,
      syncItemCount,
      openMenu,
      clearMenuSourceRow,
      dismissMenu,
      setBackInterceptor,
      setLiftActive,
      beginDragLock,
      endDragAndCommit,
      cancelAllInteractions,
      handleReorder,
    ],
  );
}

type PinnedRowProps = {
  item: PinnedConversationItemData;
  index: number;
  count: number;
  controller: PinnedConversationsController;
  swipeController?: ConversationSwipeController | null;
};

const PinnedConversationRow = React.memo(function PinnedConversationRow({
  item,
  index,
  count,
  controller,
  swipeController,
}: PinnedRowProps) {
  const { colors, isDark } = useAppTheme();
  const reducedMotion = useReducedMotion();
  const isAndroid = Platform.OS === 'android';
  const rowWrapRef = useRef<View>(null);
  const menuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rowSwipeOpen, setRowSwipeOpen] = useState(false);

  const canReorder = count > 1;
  const itemRef = useRef(item);
  itemRef.current = item;
  const countRef = useRef(count);
  countRef.current = count;
  const indexRef = useRef(index);
  indexRef.current = index;

  const {
    hostRef,
    phaseSV,
    liftedIndexSV,
    liftProgressSV,
    dragCardCornerSV,
    activeDragIndexSV,
    hoverIndexSV,
    dragTranslationYSV,
    dragTranslationXSV,
    draggedHeightSV,
    rowHeightsSV,
    menuHandingOffSV,
    menuHandoffFadeSV,
    menuSourceIndexSV,
    menuSourceRowIdSV,
    pendingReorderHoldSV,
    registerRowVisuals,
    isTapSuppressed,
    markTapSuppressed,
    updateRowHeight,
    openMenu,
    dismissMenu,
    setLiftActive,
    beginDragLock,
    endDragAndCommit,
    onReorder,
  } = controller;

  // 行内私有高频 SharedValue：第一段浮起蓄力、半长按拖拽、菜单直拖与预览卡重抓均仅写入本行本地值，
  // 兄弟行零订阅零 worklet 扇出（彻底消除 Android dev 拖拽/长按期间 O(N) 逐帧计算）。
  const localLiftSV = useSharedValue(0);
  const localChargeSV = useSharedValue(0);
  const localCornerSV = useSharedValue(0);
  const localDragXSV = useSharedValue(0);
  const localDragYSV = useSharedValue(0);
  const localDragActiveSV = useSharedValue(0);

  const resetLocalVisuals = useCallback(() => {
    cancelAnimation(localLiftSV);
    cancelAnimation(localChargeSV);
    cancelAnimation(localCornerSV);
    cancelAnimation(localDragXSV);
    cancelAnimation(localDragYSV);
    localLiftSV.value = 0;
    localChargeSV.value = 0;
    localCornerSV.value = 0;
    localDragXSV.value = 0;
    localDragYSV.value = 0;
    localDragActiveSV.value = 0;
  }, [localChargeSV, localCornerSV, localDragActiveSV, localDragXSV, localDragYSV, localLiftSV]);

  useEffect(() => {
    return registerRowVisuals(item.id, {
      localLiftSV,
      localChargeSV,
      localCornerSV,
      localDragXSV,
      localDragYSV,
      localDragActiveSV,
      reset: resetLocalVisuals,
    });
  }, [
    item.id,
    localChargeSV,
    localCornerSV,
    localDragActiveSV,
    localDragXSV,
    localDragYSV,
    localLiftSV,
    registerRowVisuals,
    resetLocalVisuals,
  ]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearMenuTimer = useCallback(() => {
    if (menuTimerRef.current != null) {
      clearTimeout(menuTimerRef.current);
      menuTimerRef.current = null;
    }
  }, []);

  // 行卸载或身份变化时清理定时器和左滑展开态。
  useEffect(() => {
    setRowSwipeOpen(false);
    return () => {
      clearMenuTimer();
    };
  }, [item.id, clearMenuTimer]);

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      updateRowHeight(index, h, count);
    },
    [count, index, updateRowHeight],
  );

  // Ref-backed callbacks so React Fast Refresh never traps a stale haptic/menu closure inside useCallback.
  const prepareLiftRef = useRef<() => void>(() => {});
  prepareLiftRef.current = () => {
    preparePinLiftHaptic();
  };
  const handleLiftTouchBegin = useCallback(() => {
    prepareLiftRef.current();
  }, []);

  const liftStartedRef = useRef<() => void>(() => {});
  liftStartedRef.current = () => {
    clearMenuTimer();
    setLiftActive(true);
    swipeController?.closeOpenRow();
    triggerPinLiftHaptic();
    menuTimerRef.current = setTimeout(() => {
      menuTimerRef.current = null;
      if (!mountedRef.current || phaseSV.value !== PHASE_LIFTED) return;
      phaseSV.value = PHASE_MENU;
      triggerPinMenuHaptic();
      const currentItem = itemRef.current;
      const currentIdx = indexRef.current;
      const currentCount = countRef.current;
      const fallbackH = rowHeightsSV.value[currentIdx] || PIN_ROW_DEFAULT_HEIGHT;

      const commitMenu = (
        anchorX: number,
        anchorY: number,
        anchorWidth: number,
        anchorHeight: number,
        hostWidth?: number,
        hostHeight?: number,
      ) => {
        if (!mountedRef.current || phaseSV.value === PHASE_DRAGGING) return;
        openMenu({
          item: currentItem,
          index: currentIdx,
          count: currentCount,
          anchorX,
          anchorY,
          anchorWidth,
          anchorHeight: anchorHeight > 0 ? anchorHeight : fallbackH,
          hostWidth,
          hostHeight,
        });
      };

      if (rowWrapRef.current?.measureInWindow) {
        rowWrapRef.current.measureInWindow((rx, ry, rw, rh) => {
          if (!mountedRef.current || phaseSV.value === PHASE_DRAGGING) return;
          if (hostRef.current?.measureInWindow) {
            hostRef.current.measureInWindow((hx, hy, hw, hh) => {
              commitMenu(
                rx - hx,
                ry - hy,
                rw,
                rh,
                hw > 0 ? hw : undefined,
                hh > 0 ? hh : undefined,
              );
            });
          } else {
            commitMenu(rx, ry, rw, rh);
          }
        });
      } else {
        commitMenu(0, 160, 360, fallbackH);
      }
    }, PIN_MENU_EXTRA_HOLD_MS);
  };
  const handleLiftStarted = useCallback(() => {
    liftStartedRef.current();
  }, []);

  const handleEnterDragging = useCallback(() => {
    clearMenuTimer();
    beginDragLock(itemRef.current.id);
  }, [beginDragLock, clearMenuTimer]);

  const handleYankMenuToDrag = useCallback(() => {
    clearMenuTimer();
    triggerPinDragGrabHaptic();
    dismissMenu({ keepDragActive: true });
    beginDragLock(itemRef.current.id);
  }, [beginDragLock, clearMenuTimer, dismissMenu]);

  const handleLiftReleased = useCallback(() => {
    clearMenuTimer();
    setLiftActive(false);
    markTapSuppressed();
  }, [clearMenuTimer, markTapSuppressed, setLiftActive]);

  const handleCommitReorder = useCallback(
    (itemId: string, originIdx: number, targetIdx: number) => {
      clearMenuTimer();
      endDragAndCommit(itemId, originIdx, targetIdx, false);
    },
    [clearMenuTimer, endDragAndCommit],
  );

  const composeForegroundGesture = useCallback(
    (swipePan: Parameters<NonNullable<React.ComponentProps<typeof SwipeableConversationRow>['composeForegroundGesture']>>[0]) => {
      // 互斥判定全在 UI 线程 worklet 中读取共享值完成（不依赖 React 态重渲染/重建 RNGH 手势，
      // 消除拖拽起手与菜单开关时对所有兄弟行销毁并重建原生 GestureHandler 的卡顿）。
      const holdDragPan = Gesture.Pan()
        .enabled(!rowSwipeOpen)
        .activateAfterLongPress(PIN_LIFT_DELAY_MS)
        .onBegin(() => {
          'worklet';
          if (
            phaseSV.value === PHASE_IDLE &&
            (activeDragIndexSV.value === -1 || pendingReorderHoldSV.value === 1) &&
            (menuSourceIndexSV.value === -1 || menuSourceIndexSV.value === index) &&
            menuSourceRowIdSV.value === ''
          ) {
            runOnJS(handleLiftTouchBegin)();
          }
        })
        .onStart(() => {
          'worklet';
          const canPreemptCommitHold =
            phaseSV.value === PHASE_IDLE && pendingReorderHoldSV.value === 1;
          if (
            phaseSV.value !== PHASE_IDLE ||
            (activeDragIndexSV.value !== -1 && !canPreemptCommitHold) ||
            (menuSourceIndexSV.value !== -1 && menuSourceIndexSV.value !== index) ||
            menuSourceRowIdSV.value !== ''
          ) {
            return;
          }
          if (canPreemptCommitHold) {
            pendingReorderHoldSV.value = 0;
            activeDragIndexSV.value = -1;
            hoverIndexSV.value = -1;
            dragTranslationXSV.value = 0;
            dragTranslationYSV.value = 0;
          }
          phaseSV.value = PHASE_LIFTED;
          liftedIndexSV.value = index;
          // 仅在状态边缘镜像到 controller 态值（无 90Hz 动画、无 useAnimatedStyle 订阅，零兄弟开销）。
          liftProgressSV.value = 1;
          dragCardCornerSV.value = 0;
          localDragActiveSV.value = 0;
          localCornerSV.value = 0;
          localDragXSV.value = 0;
          localDragYSV.value = 0;
          if (reducedMotion) {
            localLiftSV.value = withTiming(1, { duration: 90 });
            localChargeSV.value = 0;
          } else {
            localLiftSV.value = withSpring(1, LIFT_SPRING_CONFIG);
            localChargeSV.value = 0;
            localChargeSV.value = withTiming(1, {
              duration: PIN_MENU_EXTRA_HOLD_MS,
              easing: Easing.out(Easing.quad),
            });
          }
          runOnJS(handleLiftStarted)();
        })
        .onUpdate((e) => {
          'worklet';
          const phase = phaseSV.value;
          const heights = rowHeightsSV.value;
          const rowH = heights[index] > 0 ? heights[index] : PIN_ROW_DEFAULT_HEIGHT;

          if (phase === PHASE_LIFTED && liftedIndexSV.value === index) {
            if (canReorder && Math.abs(e.translationY) > PIN_DRAG_START_SLOP) {
              phaseSV.value = PHASE_DRAGGING;
              localDragActiveSV.value = 1;
              activeDragIndexSV.value = index;
              hoverIndexSV.value = index;
              draggedHeightSV.value = rowH;
              liftProgressSV.value = 1;
              dragCardCornerSV.value = 1;
              cancelAnimation(localChargeSV);
              localChargeSV.value = reducedMotion ? 0 : withSpring(0, LIFT_SPRING_CONFIG);
              localLiftSV.value = reducedMotion ? 1 : withSpring(1, LIFT_SPRING_CONFIG);
              localCornerSV.value = reducedMotion
                ? withTiming(1, { duration: 90 })
                : withSpring(1, LIFT_SPRING_CONFIG);
              const clampedY = clampPinDragTranslation(index, e.translationY, heights);
              localDragYSV.value = clampedY;
              localDragXSV.value = reducedMotion ? 0 : computePinDragMicroX(e.translationX);
              const nextHover = computePinReorderTargetIndex(index, clampedY, heights);
              if (nextHover !== index) {
                hoverIndexSV.value = nextHover;
                runOnJS(triggerPinSlotTickHaptic)();
              }
              runOnJS(handleEnterDragging)();
            } else if (!canReorder && Math.hypot(e.translationX, e.translationY) > 14) {
              cancelAnimation(localChargeSV);
              localChargeSV.value = 0;
              runOnJS(clearMenuTimer)();
            }
            return;
          }

          if (phase === PHASE_MENU && liftedIndexSV.value === index) {
            if (canReorder && Math.hypot(e.translationX, e.translationY) > PIN_MENU_YANK_DRAG_SLOP) {
              // 同帧零重影交接：通知浮层立即隐藏预览卡并顺滑收拢遮罩/菜单，同时真实行直接承接圆角卡片拖拽态。
              phaseSV.value = PHASE_DRAGGING;
              menuHandingOffSV.value = 1;
              menuHandoffFadeSV.value = withTiming(1, {
                duration: reducedMotion ? 60 : HANDOFF_COLLAPSE_DURATION_MS,
                easing: Easing.out(Easing.cubic),
              });
              localDragActiveSV.value = 1;
              activeDragIndexSV.value = index;
              hoverIndexSV.value = index;
              draggedHeightSV.value = rowH;
              liftProgressSV.value = 1;
              dragCardCornerSV.value = 1;
              cancelAnimation(localChargeSV);
              localChargeSV.value = 0;
              localLiftSV.value = 1;
              localCornerSV.value = 1;
              const clampedY = clampPinDragTranslation(index, e.translationY, heights);
              localDragYSV.value = clampedY;
              localDragXSV.value = reducedMotion ? 0 : computePinDragMicroX(e.translationX);
              const nextHover = computePinReorderTargetIndex(index, clampedY, heights);
              if (nextHover !== index) {
                hoverIndexSV.value = nextHover;
                runOnJS(triggerPinSlotTickHaptic)();
              }
              runOnJS(handleYankMenuToDrag)();
            }
            return;
          }

          if (phase === PHASE_DRAGGING && activeDragIndexSV.value === index) {
            const clampedY = clampPinDragTranslation(index, e.translationY, heights);
            localDragYSV.value = clampedY;
            localDragXSV.value = reducedMotion ? 0 : computePinDragMicroX(e.translationX);
            const nextHover = computePinReorderTargetIndex(index, clampedY, heights);
            if (nextHover !== hoverIndexSV.value) {
              hoverIndexSV.value = nextHover;
              runOnJS(triggerPinSlotTickHaptic)();
            }
          }
        })
        .onFinalize((e, success) => {
          'worklet';
          const phase = phaseSV.value;
          if (phase === PHASE_DRAGGING && activeDragIndexSV.value === index) {
            const finalTarget = success ? hoverIndexSV.value : index;
            const settleY = computePinDraggedSettleOffset(index, finalTarget, rowHeightsSV.value);
            phaseSV.value = PHASE_IDLE;
            const releaseVy = Math.max(-1400, Math.min(1400, e?.velocityY ?? 0));
            const onSettled = () => {
              'worklet';
              runOnJS(handleCommitReorder)(item.id, index, finalTarget);
            };
            // 位置、缩放、圆角与横边距共享同一 SETTLE_SPRING_BASE 物理曲线同步落位回平，杜绝先移动后跳变。
            if (reducedMotion) {
              localLiftSV.value = withTiming(0, { duration: 60 });
              localCornerSV.value = withTiming(0, { duration: 60 });
              localDragXSV.value = 0;
              if (Math.abs(localDragYSV.value - settleY) < 0.5) {
                localDragYSV.value = settleY;
                onSettled();
              } else {
                localDragYSV.value = withTiming(settleY, { duration: 1 }, () => {
                  onSettled();
                });
              }
            } else {
              localLiftSV.value = withSpring(0, SETTLE_SPRING_BASE);
              localCornerSV.value = withSpring(0, SETTLE_SPRING_BASE);
              localDragXSV.value = withSpring(0, SETTLE_SPRING_BASE);
              if (Math.abs(localDragYSV.value - settleY) < 0.5 && Math.abs(releaseVy) < 80) {
                localDragYSV.value = settleY;
                onSettled();
              } else {
                localDragYSV.value = withSpring(
                  settleY,
                  { ...SETTLE_SPRING_BASE, velocity: releaseVy },
                  () => {
                    onSettled();
                  },
                );
              }
            }
            return;
          }
          if (phase === PHASE_LIFTED && liftedIndexSV.value === index) {
            phaseSV.value = PHASE_IDLE;
            liftProgressSV.value = 0;
            dragCardCornerSV.value = 0;
            cancelAnimation(localChargeSV);
            localChargeSV.value = 0;
            localCornerSV.value = 0;
            if (reducedMotion) {
              localLiftSV.value = 0;
              liftedIndexSV.value = -1;
            } else {
              localLiftSV.value = withSpring(0, LIFT_SPRING_CONFIG, () => {
                if (phaseSV.value === PHASE_IDLE && liftedIndexSV.value === index) {
                  liftedIndexSV.value = -1;
                }
              });
            }
            runOnJS(handleLiftReleased)();
            return;
          }
          if (phase === PHASE_MENU && liftedIndexSV.value === index) {
            // 菜单已展开且用户抬手：保持菜单可见，复位本手势 phase，后续由浮层接管点击或重抓拖拽。
            phaseSV.value = PHASE_IDLE;
            cancelAnimation(localChargeSV);
            localChargeSV.value = 0;
          }
        });

      return Gesture.Race(swipePan, holdDragPan);
    },
    [
      rowSwipeOpen,
      phaseSV,
      activeDragIndexSV,
      pendingReorderHoldSV,
      menuSourceIndexSV,
      menuSourceRowIdSV,
      liftedIndexSV,
      index,
      liftProgressSV,
      dragCardCornerSV,
      dragTranslationXSV,
      dragTranslationYSV,
      localDragActiveSV,
      localCornerSV,
      localDragXSV,
      localDragYSV,
      localLiftSV,
      localChargeSV,
      reducedMotion,
      handleLiftTouchBegin,
      handleLiftStarted,
      rowHeightsSV,
      canReorder,
      hoverIndexSV,
      draggedHeightSV,
      handleEnterDragging,
      clearMenuTimer,
      menuHandingOffSV,
      menuHandoffFadeSV,
      handleYankMenuToDrag,
      handleCommitReorder,
      item.id,
      handleLiftReleased,
    ],
  );

  const maxShadowOpacity = isDark ? 0.34 : 0.14;

  // 外层仅订阅低频槽位/隐藏状态，绝不捕获逐帧拖拽或浮起进度；拖拽期间仅在跨槽时触发极少数次，零逐帧兄弟扇出。
  const rowSiblingStyle = useAnimatedStyle(() => {
    const dragIdx = activeDragIndexSV.value;
    const isDragged = dragIdx === index;
    const isLifted = liftedIndexSV.value === index || isDragged;
    const hiddenByMenu =
      !isDragged && menuSourceIndexSV.value === index && menuHandingOffSV.value === 0;
    const siblingOffset = isDragged
      ? 0
      : computePinSiblingOffset(index, dragIdx, hoverIndexSV.value, draggedHeightSV.value);
    return {
      zIndex: isDragged ? 20 : isLifted ? 10 : 0,
      opacity: hiddenByMenu ? 0 : 1,
      transform: [
        {
          translateY:
            !isDragged && dragIdx >= 0
              ? reducedMotion
                ? siblingOffset
                : withSpring(siblingOffset, SIBLING_SPRING_CONFIG)
              : 0,
        },
      ],
    };
  }, [index, reducedMotion]);

  // 活跃行变换与阴影：仅消费本行 local* 共享值，绝不订阅任何 controller 全局高频值，兄弟行彻底零触发。
  const { chatScreenBackground, surface } = colors;
  const rowActiveMotionStyle = useAnimatedStyle(() => {
    const isDragged = localDragActiveSV.value === 1;
    const lp = localLiftSV.value;
    const cp = Math.max(0, Math.min(1, localCornerSV.value));
    const tx = localDragXSV.value;
    const ty = localDragYSV.value;
    const chargeBoost = !isDragged && !reducedMotion && lp > 0 ? localChargeSV.value * 0.014 : 0;
    const targetScale = reducedMotion
      ? 1
      : isDragged
        ? 1 + 0.032 * lp
        : lp > 0
          ? 1 + 0.028 * lp + chargeBoost
          : 1;

    if (isAndroid) {
      // Android elevation 必须挂在有不透明 backgroundColor 的 View 上才会绘制真实阴影轮廓；
      // 仅对当前浮起/拖拽行单阈值开启不透明底色与 elevation，其余行保持透明/elevation=0 且全部命中 synchronousProps。
      const lifted = lp > 0.08;
      return {
        backgroundColor: lifted ? surface : 'transparent',
        borderRadius: 14 * cp,
        elevation: isDragged ? (lifted ? 18 : 0) : lifted ? 14 : 0,
        transform: [{ translateX: tx }, { translateY: ty }, { scale: targetScale }],
      };
    }
    return {
      elevation: isDragged ? Math.round(8 * lp) : Math.round(5 * lp),
      shadowOpacity: isDragged ? maxShadowOpacity * lp : maxShadowOpacity * 0.85 * lp,
      transform: [{ translateX: tx }, { translateY: ty }, { scale: targetScale }],
    };
  }, [isAndroid, maxShadowOpacity, reducedMotion, surface]);

  // 第一段浮起严格保持直角（borderRadius: 0、不内缩）；仅进入拖拽态时通过 localCornerSV 柔化为圆角卡片。
  const rowCardClipStyle = useAnimatedStyle(() => {
    const cp = Math.max(0, Math.min(1, localCornerSV.value));
    if (isAndroid) {
      // Android 禁止逐帧动画 marginHorizontal（触发 Yoga/ShadowTree），borderRadius 走 synchronousProps 连续平滑回正。
      return {
        borderRadius: 14 * cp,
      };
    }
    if (cp <= 0.005) {
      return {
        borderRadius: 0,
        marginHorizontal: 0,
      };
    }
    return {
      borderRadius: 14 * cp,
      marginHorizontal: 6 * cp,
    };
  }, [isAndroid]);

  // 覆盖在最上层的细描边：第一段浮起随 localLiftSV 显出直角细边，进入拖拽态时随 localCornerSV 同步过渡到 14pt 圆角。
  const liftedRingStyle = useAnimatedStyle(() => {
    const lp = Math.max(0, Math.min(1, localLiftSV.value));
    const cp = Math.max(0, Math.min(1, localCornerSV.value));
    return {
      opacity: lp,
      borderRadius: 14 * cp,
    };
  }, []);

  const foregroundBackgroundStyle = useAnimatedStyle(() => ({
    backgroundColor: liftedRowBackground(localLiftSV.value, chatScreenBackground, surface),
  }), [chatScreenBackground, surface]);

  const extraAccessibilityActions = useMemo<AccessibilityActionInfo[]>(() => {
    const list: AccessibilityActionInfo[] = [];
    if (index > 0) list.push({ name: 'move_up', label: '上移' });
    if (index < count - 1) list.push({ name: 'move_down', label: '下移' });
    return list;
  }, [index, count]);

  const handleExtraAccessibilityAction = useCallback(
    (actionName: string) => {
      if (actionName === 'move_up' && index > 0) {
        onReorder(item.id, index - 1);
      } else if (actionName === 'move_down' && index < count - 1) {
        onReorder(item.id, index + 1);
      }
    },
    [count, index, item.id, onReorder],
  );

  const liftedRingThemeStyle = useMemo(
    () => ({
      borderColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)',
    }),
    [isDark],
  );

  return (
    <Animated.View
      ref={rowWrapRef}
      collapsable={false}
      onLayout={handleLayout}
      style={[styles.rowOuter, rowSiblingStyle]}
      testID={`pin-row-wrap-${item.id}`}
    >
      <Animated.View style={[styles.rowShadowBase, rowActiveMotionStyle]}>
        <Animated.View style={[styles.rowCardClip, rowCardClipStyle]}>
          <SwipeableConversationRow
            rowId={`pin:${item.id}`}
            testID={`pin-row-${item.id}`}
            title={item.title}
            timeLabel={item.timeLabel}
            awaitingUser={item.awaitingUser}
            deleting={item.deleting}
            running={item.running}
            bgRunning={item.bgRunning}
            unread={item.unread}
            onPress={item.onPress}
            actions={item.actions}
            controller={swipeController}
            composeForegroundGesture={composeForegroundGesture}
            foregroundBackgroundStyle={foregroundBackgroundStyle}
            onSwipeOpenChange={setRowSwipeOpen}
            suppressTapExternal={isTapSuppressed}
            extraAccessibilityActions={extraAccessibilityActions}
            onExtraAccessibilityAction={handleExtraAccessibilityAction}
            collapsed={item.source === 'pinned' && item.pinState === 'collapsed'}
          />
          {/* 浮起/拖拽时的克制黑白灰细描边（位于内容之上、pointerEvents="none"，常态 opacity=0） */}
          <Animated.View
            pointerEvents="none"
            style={[styles.liftedRingOverlay, liftedRingThemeStyle, liftedRingStyle]}
          />
        </Animated.View>
      </Animated.View>
    </Animated.View>
  );
});

type PinnedConversationsSectionProps = {
  items: ReadonlyArray<PinnedConversationItemData>;
  controller: PinnedConversationsController;
  swipeController?: ConversationSwipeController | null;
  headerStyle?: object;
  titleStyle?: object;
  /** 段头右侧附加操作（如 Pin 筛选按钮，对齐下方普通对话段头） */
  headerRight?: React.ReactNode;
  /** 段头（小标题 + 筛选器）布局变化回调，供外层滚动容器基于真实坐标判断筛选器是否仍在可视区内 */
  onHeaderLayout?: (event: LayoutChangeEvent) => void;
  /** 段头右侧筛选器自身布局变化回调（相对段头），供外层精确定位原筛选按钮真实位置 */
  onHeaderRightLayout?: (event: LayoutChangeEvent) => void;
  /** 当所有 Pin 均已折叠、正常显示模式下 items 为空时，保留段头与筛选入口 */
  showWhenEmpty?: boolean;
  /** items 为空且保留段头时的轻量提示文案 */
  emptyHint?: string | null;
  /** items 为空且保留段头时的自定义空态内容（若传入则优先替代 emptyHint） */
  emptyContent?: React.ReactNode;
};

export const PinnedConversationsSection = React.memo(function PinnedConversationsSection({
  items,
  controller,
  swipeController,
  headerStyle,
  titleStyle,
  headerRight,
  onHeaderLayout,
  onHeaderRightLayout,
  showWhenEmpty = false,
  emptyHint,
  emptyContent,
}: PinnedConversationsSectionProps) {
  const { colors } = useAppTheme();
  const { syncItemCount, dismissMenu, flushPendingReorderReset } = controller;

  useEffect(() => {
    syncItemCount(items.length);
  }, [items.length, syncItemCount]);

  // React 提交拖拽重排后的新顺序时同步在绘前归零拖拽偏移，彻底消除 1-4 帧旧序闪回。
  useLayoutEffect(() => {
    flushPendingReorderReset(items.map((it) => it.id));
  }, [flushPendingReorderReset, items]);

  // 若打开菜单的 Pinned 条目被远端/本机移除，自动收起菜单防悬空引用；普通列表菜单不受此限。
  useEffect(() => {
    const currentMenu = controller.getActiveMenu();
    if (
      currentMenu &&
      (currentMenu.source ?? 'pinned') === 'pinned' &&
      !items.some((it) => it.id === currentMenu.item.id)
    ) {
      dismissMenu();
    }
  }, [controller, dismissMenu, items]);

  if (items.length === 0 && !showWhenEmpty) return null;

  return (
    <View testID="pinned-conversations-section">
      <View style={headerStyle} onLayout={onHeaderLayout}>
        <Text style={titleStyle}>Pin 的对话</Text>
        {headerRight ? (
          <>
            <View style={styles.headerSpacer} />
            <View testID="pin-section-header-right" onLayout={onHeaderRightLayout} collapsable={false}>
              {headerRight}
            </View>
          </>
        ) : null}
      </View>
      {items.length > 0 ? (
        items.map((item, idx) => (
          <PinnedConversationRow
            key={item.id}
            item={item}
            index={idx}
            count={items.length}
            controller={controller}
            swipeController={swipeController}
          />
        ))
      ) : emptyContent ? (
        emptyContent
      ) : emptyHint ? (
        <View style={styles.emptyHintRow}>
          <Text testID="pinned-empty-hint" style={[styles.emptyHintText, { color: colors.placeholder }]}>
            {emptyHint}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

type NormalConversationMenuRowProps = {
  rowId: string;
  testID?: string;
  item: PinnedConversationItemData;
  controller: PinnedConversationsController;
  swipeController?: ConversationSwipeController | null;
};

/**
 * 普通对话列表行包装器（今日页普通对话 / 搜索结果 / 项目页 Chats 共用）：
 * 保留 SwipeableConversationRow 的左滑与点击防穿透语义，并将长按统一接入同款浮起预览卡 + 真玻璃/回退长按菜单。
 */
export const NormalConversationMenuRow = React.memo(function NormalConversationMenuRow({
  rowId,
  testID,
  item,
  controller,
  swipeController,
}: NormalConversationMenuRowProps) {
  const rowWrapRef = useRef<View>(null);
  const {
    hostRef,
    menuSourceRowIdSV,
    isTapSuppressed,
    openMenu,
  } = controller;

  const itemRef = useRef(item);
  itemRef.current = item;

  // UI 线程控制普通行在菜单开启/退场期间隐去与归位，完全不触发任何 React 重渲染。
  const normalRowVisibilityStyle = useAnimatedStyle(() => ({
    opacity: menuSourceRowIdSV.value === item.id ? 0 : 1,
  }), [item.id, menuSourceRowIdSV]);

  const handleLongPress = useCallback(() => {
    if (controller.getActiveMenu() !== null || controller.activeDragRowId !== null) return;
    swipeController?.closeOpenRow();
    triggerPinMenuHaptic();
    const currentItem = itemRef.current;
    const commitMenu = (
      anchorX: number,
      anchorY: number,
      anchorWidth: number,
      anchorHeight: number,
      hostWidth?: number,
      hostHeight?: number,
    ) => {
      openMenu({
        item: { ...currentItem, source: 'normal' },
        index: -1,
        count: 0,
        source: 'normal',
        anchorX,
        anchorY,
        anchorWidth,
        anchorHeight: anchorHeight > 0 ? anchorHeight : PIN_ROW_DEFAULT_HEIGHT,
        hostWidth,
        hostHeight,
      });
    };

    if (rowWrapRef.current?.measureInWindow) {
      rowWrapRef.current.measureInWindow((rx, ry, rw, rh) => {
        if (hostRef.current?.measureInWindow) {
          hostRef.current.measureInWindow((hx, hy, hw, hh) => {
            commitMenu(
              rx - hx,
              ry - hy,
              rw,
              rh,
              hw > 0 ? hw : undefined,
              hh > 0 ? hh : undefined,
            );
          });
        } else {
          commitMenu(rx, ry, rw, rh);
        }
      });
    } else {
      commitMenu(0, 180, 360, PIN_ROW_DEFAULT_HEIGHT);
    }
  }, [controller, hostRef, openMenu, swipeController]);

  return (
    <Animated.View
      ref={rowWrapRef}
      collapsable={false}
      style={normalRowVisibilityStyle}
      testID={testID ? `${testID}-wrap` : undefined}
    >
      <SwipeableConversationRow
        rowId={rowId}
        testID={testID}
        title={item.title}
        timeLabel={item.timeLabel}
        awaitingUser={item.awaitingUser}
        deleting={item.deleting}
        running={item.running}
        bgRunning={item.bgRunning}
        unread={item.unread}
        onPress={item.onPress}
        onLongPress={handleLongPress}
        actions={item.actions}
        controller={swipeController}
        suppressTapExternal={isTapSuppressed}
      />
    </Animated.View>
  );
});

type PinMenuActionButtonProps = {
  item: PinContextMenuActionItem;
  color: string;
  subtitleColor: string;
  iconColor: string;
  chevronColor: string;
  themed: ReturnType<typeof createMenuStyles>;
  reducedMotion: boolean;
};

/** 菜单单行：支持双行灰字副标题、语义图标、二级菜单右箭头与轻量化 UI 线程按压微弹性反馈。 */
const PinMenuActionButton = React.memo(function PinMenuActionButton({
  item,
  color,
  subtitleColor,
  iconColor,
  chevronColor,
  themed,
  reducedMotion,
}: PinMenuActionButtonProps) {
  const pressScale = useSharedValue(1);
  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.value }],
  }));
  const hasSubtitle = Boolean(item.subtitle);

  return (
    <Pressable
      testID={item.testID}
      accessibilityRole="menuitem"
      accessibilityLabel={hasSubtitle ? `${item.label}，${item.subtitle}` : item.label}
      style={({ pressed }) => [
        hasSubtitle ? themed.menuItemWithSubtitle : themed.menuItem,
        item.unavailable && themed.menuItemUnavailable,
        pressed && themed.menuItemPressed,
      ]}
      onPressIn={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(0.974, PRESS_SPRING_CONFIG);
        }
      }}
      onPressOut={() => {
        if (!reducedMotion) {
          pressScale.value = withSpring(1, PRESS_SPRING_CONFIG);
        }
      }}
      onPress={item.onPress}
    >
      <Animated.View style={[themed.menuItemInner, animStyle]}>
        <View testID={`${item.testID}-icon`} style={themed.menuItemIcon}>
          <Ionicons name={item.icon as never} size={20} color={iconColor} />
        </View>
        <View style={themed.menuItemTextGroup}>
          <Text style={[themed.menuItemText, { color }]} numberOfLines={1}>
            {item.label}
          </Text>
          {hasSubtitle ? (
            <Text
              testID={`${item.testID}-subtitle`}
              style={[themed.menuItemSubtitle, { color: subtitleColor }]}
              numberOfLines={1}
            >
              {item.subtitle}
            </Text>
          ) : null}
        </View>
        {item.hasSubmenu ? (
          <View testID={`${item.testID}-chevron`} style={themed.menuItemChevron}>
            <Ionicons name="chevron-forward" size={15} color={chevronColor} />
          </View>
        ) : null}
      </Animated.View>
    </Pressable>
  );
});

type PinnedConversationMenuHostProps = {
  controller: PinnedConversationsController;
  /** 可选实时解析器：菜单打开期间若项目列表或会话元数据异步到位，立即刷新菜单项（避免陈旧闭包）。 */
  resolveMenuItem?: (id: string, source: 'pinned' | 'normal') => PinnedConversationItemData | null;
};

/**
 * 根级统一长按预览 + 菜单浮层（Pinned 与普通对话列表共用）：
 *  - 挂在 TodayScreen / ProjectScreen 根容器（同一个 GestureHandlerRootView 内，不另起 Modal UIWindow），
 *    Pinned 态支持菜单展开后不抬手或抬手重抓预览卡无缝转入拖拽排序。
 *  - iOS 26+ 复用真实原生 BouncyGlassCard（Liquid Glass），iOS < 26 与 Android 保留克制黑白灰实底。
 *  - 支持在同张玻璃/实底卡片内平滑切换「移动到项目」二级菜单。
 */
export function PinnedConversationMenuHost({
  controller,
  resolveMenuItem,
}: PinnedConversationMenuHostProps) {
  const { colors, isDark } = useAppTheme();
  const insets = useSafeAreaInsets();
  const { height: winHeight, width: winWidth } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  const isAndroid = Platform.OS === 'android';

  const {
    hostRef,
    subscribeMenu,
    getActiveMenu,
    activeDragIndexSV,
    hoverIndexSV,
    liftedIndexSV,
    liftProgressSV,
    dragCardCornerSV,
    dragTranslationYSV,
    dragTranslationXSV,
    draggedHeightSV,
    rowHeightsSV,
    menuHandingOffSV,
    menuHandoffFadeSV,
    menuSourceIndexSV,
    menuSourceRowIdSV,
    getRowVisuals,
    clearMenuSourceRow,
    dismissMenu,
    setBackInterceptor,
    beginDragLock,
    endDragAndCommit,
    onReorder,
  } = controller;

  // 仅由 MenuHost 订阅菜单开关状态，TodayScreen / ProjectScreen 及列表行完全隔离零重渲染。
  const activeMenu = useSyncExternalStore(subscribeMenu, getActiveMenu);

  // exitingMenu 仅在 activeMenu 由非空→null 的退场期间保留快照，开场不触发第二次多余 commit。
  const [exitingMenu, setExitingMenu] = useState<ActivePinMenuState | null>(null);
  const [previousActiveMenu, setPreviousActiveMenu] = useState(activeMenu);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuMounted, setSubmenuMounted] = useState(false);
  if (previousActiveMenu !== activeMenu) {
    setPreviousActiveMenu(activeMenu);
    if (activeMenu !== null) {
      setExitingMenu(null);
      setSubmenuOpen(false);
      setSubmenuMounted(false);
    } else {
      setExitingMenu(previousActiveMenu);
    }
  }
  const menuEpochRef = useRef(0);
  const submenuEpochRef = useRef(0);
  const prevSubmenuOpenRef = useRef(false);
  const lastLaidOutMenuRef = useRef<ActivePinMenuState | null>(null);
  const submenuOpenRef = useRef(submenuOpen);
  submenuOpenRef.current = submenuOpen;

  const menuProgressSV = useSharedValue(0);
  const pinnedPreviewLiftSV = useSharedValue(1);
  const isMenuClosingSV = useSharedValue(0);
  const previewPressSV = useSharedValue(0);
  const submenuProgressSV = useSharedValue(0);
  const menuHeightSV = useSharedValue(0);

  const finishCloseIfCurrent = useCallback(
    (epoch: number) => {
      if (menuEpochRef.current === epoch && getActiveMenu() === null) {
        menuSourceIndexSV.value = -1;
        clearMenuSourceRow();
        setExitingMenu(null);
      }
    },
    [clearMenuSourceRow, getActiveMenu, menuSourceIndexSV],
  );

  const finishSubmenuCloseIfCurrent = useCallback((epoch: number) => {
    if (submenuEpochRef.current === epoch) {
      setSubmenuMounted(false);
    }
  }, []);

  useEffect(() => {
    setBackInterceptor(
      submenuOpen
        ? () => {
            setSubmenuOpen(false);
            return true;
          }
        : null,
    );
    return () => setBackInterceptor(null);
  }, [setBackInterceptor, submenuOpen]);

  // Android 物理返回键：二级菜单优先退回主菜单，主菜单触发平滑退场。
  useEffect(() => {
    if (!activeMenu) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (submenuOpenRef.current) {
        setSubmenuOpen(false);
        return true;
      }
      dismissMenu({ suppressTap: true });
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [activeMenu, dismissMenu]);

  // 在预览卡实际提交到原生树的同一帧（useLayoutEffect）才隐藏原行，
  // 杜绝 Android Dev 浮层挂载耗时导致的 ~250ms 空白空洞；
  // 若同帧已发生不松手转拖，rowSiblingStyle 的 !isDragged && menuHandingOffSV === 0 仍会保证真实行可见。
  useLayoutEffect(() => {
    if (!activeMenu) return;
    const isNormal = activeMenu.source === 'normal';
    menuSourceIndexSV.value = isNormal ? -1 : activeMenu.index;
    menuSourceRowIdSV.value = isNormal ? activeMenu.item.id : '';
  }, [activeMenu, menuSourceIndexSV, menuSourceRowIdSV]);

  useEffect(() => {
    menuEpochRef.current += 1;
    const epoch = menuEpochRef.current;

    if (activeMenu) {
      submenuEpochRef.current += 1;
      cancelAnimation(menuProgressSV);
      pinnedPreviewLiftSV.value = 1;
      isMenuClosingSV.value = 0;
      previewPressSV.value = 0;
      if (reducedMotion) {
        menuProgressSV.value = withTiming(1, { duration: 100 });
      } else {
        menuProgressSV.value = withSpring(1, MENU_BLOOM_SPRING_CONFIG);
      }
      return;
    }

    // activeMenu 变为 null：若是菜单→拖拽交接，等 135ms 收拢渐隐结束再卸载；若是普通关闭，执行可打断退场动画。
    if (!exitingMenu) {
      menuProgressSV.value = 0;
      pinnedPreviewLiftSV.value = 1;
      isMenuClosingSV.value = 0;
      previewPressSV.value = 0;
      submenuProgressSV.value = 0;
      menuHeightSV.value = 0;
      setSubmenuOpen(false);
      setSubmenuMounted(false);
      prevSubmenuOpenRef.current = false;
      lastLaidOutMenuRef.current = null;
      return;
    }

    cancelAnimation(menuProgressSV);
    previewPressSV.value = 0;
    isMenuClosingSV.value = 1;

    if (menuHandingOffSV.value === 1) {
      // 交接路径：遮罩与菜单由 menuHandoffFadeSV 顺滑收拢，完成后自动卸下浮层。
      const remainingMs = reducedMotion ? 40 : HANDOFF_COLLAPSE_DURATION_MS;
      menuHandoffFadeSV.value = withTiming(
        1,
        { duration: remainingMs, easing: Easing.out(Easing.cubic) },
        () => {
          // Reorder reset may cancel the handoff animation before it settles.
          runOnJS(finishCloseIfCurrent)(epoch);
        },
      );
      return;
    }

    const exitDuration = reducedMotion ? MENU_EXIT_REDUCED_MS : MENU_EXIT_DURATION_MS;
    if (exitingMenu.source !== 'normal') {
      // The pinned row is already lifted when the menu takes over. Return its
      // color to the list canvas on the same clock as the preview geometry.
      pinnedPreviewLiftSV.value = withTiming(0, {
        duration: exitDuration,
        easing: Easing.out(Easing.cubic),
      });
    }
    menuProgressSV.value = withTiming(
      0,
      { duration: exitDuration, easing: Easing.out(Easing.cubic) },
      (finished) => {
        if (finished) {
          // 同帧在 UI 线程释放被隐藏的原行（Pinned 与普通行），彻底消除退场尾段与 React 卸载之间的空白闪白帧。
          menuSourceIndexSV.value = -1;
          menuSourceRowIdSV.value = '';
          runOnJS(finishCloseIfCurrent)(epoch);
        }
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeMenu, exitingMenu, reducedMotion]);

  const isMenuActive = activeMenu !== null;
  const displayMenu = activeMenu ?? exitingMenu;
  const displaySource: 'pinned' | 'normal' = displayMenu?.source ?? 'pinned';
  const liveItem = useMemo<PinnedConversationItemData | null>(() => {
    if (!displayMenu) return null;
    if (resolveMenuItem) {
      return resolveMenuItem(displayMenu.item.id, displaySource) ?? displayMenu.item;
    }
    return displayMenu.item;
  }, [displayMenu, displaySource, resolveMenuItem]);

  const handleOpenFromPreview = useCallback(() => {
    if (!activeMenu || !liveItem) return;
    const fn = liveItem.onPress;
    dismissMenu({ suppressTap: false });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleMoveToTop = useCallback(() => {
    if (!activeMenu || !liveItem) return;
    const id = liveItem.id;
    dismissMenu({ suppressTap: true });
    onReorder(id, 0);
  }, [activeMenu, dismissMenu, liveItem, onReorder]);

  const handlePin = useCallback(() => {
    if (!activeMenu || !liveItem?.onPin) return;
    const fn = liveItem.onPin;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleCollapse = useCallback(() => {
    if (!activeMenu || !liveItem?.onCollapse) return;
    const fn = liveItem.onCollapse;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleUnpin = useCallback(() => {
    if (!activeMenu || !liveItem) return;
    const fn = liveItem.onUnpin;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleRename = useCallback(() => {
    if (!activeMenu || !liveItem?.onRename) return;
    const fn = liveItem.onRename;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleMarkUnread = useCallback(() => {
    if (!activeMenu || !liveItem?.onMarkUnread) return;
    const fn = liveItem.onMarkUnread;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleCopyRef = useCallback(() => {
    if (!activeMenu || !liveItem?.onCopyRef) return;
    const fn = liveItem.onCopyRef;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleShowInfo = useCallback(() => {
    if (!activeMenu || !liveItem?.onShowInfo) return;
    const fn = liveItem.onShowInfo;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleArchive = useCallback(() => {
    if (!activeMenu || !liveItem?.onArchive) return;
    const fn = liveItem.onArchive;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleRequestDelete = useCallback(() => {
    if (!activeMenu || !liveItem) return;
    const fn = liveItem.onRequestDelete;
    dismissMenu({ suppressTap: true });
    fn();
  }, [activeMenu, dismissMenu, liveItem]);

  const handleOpenProjectSubmenu = useCallback(() => {
    if (!activeMenu || !liveItem?.projectSubmenu) return;
    setSubmenuMounted(true);
    setSubmenuOpen(true);
  }, [activeMenu, liveItem]);

  const handleSelectProjectFromSubmenu = useCallback(
    (projectId: string | null) => {
      if (!activeMenu || !liveItem?.projectSubmenu) return;
      const fn = liveItem.projectSubmenu.onSelectProject;
      dismissMenu({ suppressTap: true });
      fn(projectId);
    },
    [activeMenu, dismissMenu, liveItem],
  );

  const canMoveTop = Boolean(
    displayMenu && displaySource === 'pinned' && displayMenu.index > 0,
  );
  const canReorder = Boolean(
    displayMenu && displaySource === 'pinned' && displayMenu.count > 1,
  );
  const effectivePinState: ConversationPinState = liveItem?.pinState ?? (displaySource === 'pinned' ? 'pinned' : 'unpinned');

  const menuActions = useMemo<PinContextMenuActionItem[]>(() => {
    if (!liveItem) return [];
    const list: PinContextMenuActionItem[] = [];
    const pushItem = (item: PinContextMenuActionItem) => list.push(item);

    // Group 1: Desktop Tab 右键核心对话操作 + 移动到项目
    if (liveItem.onRename) {
      pushItem({
        id: 'rename',
        testID: 'pin-menu-action-rename',
        label: '重命名',
        subtitle: liveItem.renameDisabledReason ?? null,
        icon: 'pencil-outline',
        unavailable: Boolean(liveItem.renameDisabledReason),
        onPress: handleRename,
      });
    }
    if (liveItem.onMarkUnread) {
      pushItem({
        id: 'mark-unread',
        testID: 'pin-menu-action-mark-unread',
        label: '标为未读',
        icon: 'mail-unread-outline',
        onPress: handleMarkUnread,
      });
    }
    if (liveItem.projectStatus && liveItem.projectSubmenu) {
      pushItem({
        id: 'move-project',
        testID: 'pin-menu-action-move-project',
        label: '移动到项目',
        subtitle: liveItem.projectStatus.label,
        icon: 'folder-outline',
        hasSubmenu: true,
        onPress: handleOpenProjectSubmenu,
      });
    }
    if (liveItem.onCopyRef) {
      pushItem({
        id: 'copy-ref',
        testID: 'pin-menu-action-copy-ref',
        label: '复制引用',
        icon: 'link-outline',
        onPress: handleCopyRef,
      });
    }
    if (liveItem.onShowInfo) {
      pushItem({
        id: 'info',
        testID: 'pin-menu-action-info',
        label: '查看对话信息',
        icon: 'information-circle-outline',
        onPress: handleShowInfo,
      });
    }

    const hadPrimaryGroup = list.length > 0;
    let pinGroupStarted = false;
    const pushPinGroupItem = (item: PinContextMenuActionItem) => {
      list.push({
        ...item,
        sectionBreakBefore: hadPrimaryGroup && !pinGroupStarted,
      });
      pinGroupStarted = true;
    };

    // Group 2: Pin / 折叠 / 归档（按当前状态动态呈现）
    if (canMoveTop) {
      pushPinGroupItem({
        id: 'move-top',
        testID: 'pin-menu-action-move-top',
        label: '移到最前',
        icon: 'arrow-up-outline',
        onPress: handleMoveToTop,
      });
    }
    if (effectivePinState === 'pinned') {
      if (liveItem.onCollapse) {
        pushPinGroupItem({
          id: 'collapse',
          testID: 'pin-menu-action-collapse',
          label: '折叠',
          icon: 'eye-off-outline',
          onPress: handleCollapse,
        });
      }
      pushPinGroupItem({
        id: 'unpin',
        testID: 'pin-menu-action-unpin',
        label: '取消 Pin',
        icon: 'pin-outline',
        onPress: handleUnpin,
      });
    } else if (effectivePinState === 'collapsed') {
      if (liveItem.onPin) {
        pushPinGroupItem({
          id: 'pin',
          testID: 'pin-menu-action-pin',
          label: '展开到 Pin 区',
          icon: 'pin',
          onPress: handlePin,
        });
      }
      pushPinGroupItem({
        id: 'unpin',
        testID: 'pin-menu-action-unpin',
        label: '取消 Pin',
        icon: 'pin-outline',
        onPress: handleUnpin,
      });
    } else if (liveItem.onPin) {
      pushPinGroupItem({
        id: 'pin',
        testID: 'pin-menu-action-pin',
        label: 'Pin',
        icon: 'pin',
        onPress: handlePin,
      });
    }
    if (liveItem.onArchive) {
      pushPinGroupItem({
        id: 'archive',
        testID: 'pin-menu-action-archive',
        label: '归档',
        subtitle: liveItem.archiveUnavailable ? '暂不可用' : null,
        icon: 'archive-outline',
        unavailable: Boolean(liveItem.archiveUnavailable),
        onPress: handleArchive,
      });
    }

    // Group 3: 破坏性删除（始终走确认弹窗）
    pushItem({
      id: 'delete',
      testID: 'pin-menu-action-delete',
      label: '删除对话',
      icon: 'trash-outline',
      destructive: true,
      sectionBreakBefore: hadPrimaryGroup && pinGroupStarted,
      onPress: handleRequestDelete,
    });
    return list;
  }, [
    canMoveTop,
    effectivePinState,
    handleArchive,
    handleCollapse,
    handleCopyRef,
    handleMarkUnread,
    handleMoveToTop,
    handleOpenProjectSubmenu,
    handlePin,
    handleRename,
    handleRequestDelete,
    handleShowInfo,
    handleUnpin,
    liveItem,
  ]);

  const projectSubmenu = liveItem?.projectSubmenu ?? null;
  const showingProjectSubmenu = submenuOpen && projectSubmenu !== null;

  const mainMenuContentHeight = useMemo(() => {
    let h = PIN_MENU_VERTICAL_PADDING * 2;
    menuActions.forEach((action, idx) => {
      if (idx > 0 && action.sectionBreakBefore) {
        h += PIN_MENU_GROUP_DIVIDER_HEIGHT;
      }
      h += action.subtitle ? PIN_MENU_SUBTITLE_ITEM_HEIGHT : PIN_MENU_ITEM_HEIGHT;
    });
    return h;
  }, [menuActions]);

  const submenuContentHeight = useMemo(() => {
    if (!projectSubmenu) return mainMenuContentHeight;
    let rows = 1; // 未分配项目
    if (projectSubmenu.projects.length > 0) {
      rows += projectSubmenu.projects.length;
      if (projectSubmenu.error) rows += 1;
    } else {
      rows += 1; // loading / error / empty hint
    }
    return (
      PIN_MENU_VERTICAL_PADDING * 2 +
      PIN_MENU_SUBMENU_HEADER_HEIGHT +
      PIN_MENU_GROUP_DIVIDER_HEIGHT +
      rows * PIN_MENU_ITEM_HEIGHT
    );
  }, [mainMenuContentHeight, projectSubmenu]);

  const hostWidth = displayMenu?.hostWidth ?? winWidth;
  const hostHeight = displayMenu?.hostHeight ?? winHeight;
  const anchorHeight = displayMenu?.anchorHeight ?? PIN_ROW_DEFAULT_HEIGHT;
  const maxAllowedMenuHeight = Math.max(
    180,
    hostHeight -
      insets.top -
      insets.bottom -
      anchorHeight -
      PIN_MENU_GAP -
      PIN_SCREEN_SAFE_MARGIN * 2,
  );
  const clampedMainMenuHeight = Math.min(mainMenuContentHeight, maxAllowedMenuHeight);

  // 布局仅由主菜单高度决定，整个菜单生命周期内锁定 placement（上下关系）与 previewTop，
  // 切换二级菜单或返回时绝不重算翻边，也不会让预览卡突跳。
  const layout = useMemo(() => {
    if (!displayMenu) return null;
    return computePinMenuLayout(
      displayMenu.anchorY,
      displayMenu.anchorHeight,
      clampedMainMenuHeight,
      hostHeight,
      insets.top,
      insets.bottom,
    );
  }, [clampedMainMenuHeight, displayMenu, hostHeight, insets.bottom, insets.top]);

  const mainPanelGeometry = useMemo(() => {
    if (!layout || !displayMenu) return null;
    return computeLockedSubmenuGeometry(
      layout,
      displayMenu.anchorHeight,
      mainMenuContentHeight,
      hostHeight,
      insets.top,
      insets.bottom,
    );
  }, [displayMenu, hostHeight, insets.bottom, insets.top, layout, mainMenuContentHeight]);

  const submenuPanelGeometry = useMemo(() => {
    if (!layout || !displayMenu) return null;
    return computeLockedSubmenuGeometry(
      layout,
      displayMenu.anchorHeight,
      submenuContentHeight,
      hostHeight,
      insets.top,
      insets.bottom,
    );
  }, [displayMenu, hostHeight, insets.bottom, insets.top, layout, submenuContentHeight]);

  const activePanelGeometry = showingProjectSubmenu ? submenuPanelGeometry : mainPanelGeometry;
  const targetMenuHeight = activePanelGeometry?.height ?? clampedMainMenuHeight;
  const needsMainMenuScroll = mainPanelGeometry?.needsScroll ?? false;

  useLayoutEffect(() => {
    if (!displayMenu || !activePanelGeometry) return;

    const isFreshSession = lastLaidOutMenuRef.current !== displayMenu;
    if (isFreshSession) {
      lastLaidOutMenuRef.current = displayMenu;
      prevSubmenuOpenRef.current = showingProjectSubmenu;
      cancelAnimation(menuHeightSV);
      cancelAnimation(submenuProgressSV);
      menuHeightSV.value = targetMenuHeight;
      submenuProgressSV.value = showingProjectSubmenu ? 1 : 0;
      return;
    }

    const submenuChanged = prevSubmenuOpenRef.current !== showingProjectSubmenu;
    prevSubmenuOpenRef.current = showingProjectSubmenu;

    if (submenuChanged) {
      submenuEpochRef.current += 1;
      const subEpoch = submenuEpochRef.current;
      triggerPinSlotTickHaptic();

      if (showingProjectSubmenu) {
        setSubmenuMounted(true);
        if (reducedMotion) {
          submenuProgressSV.value = withTiming(1, { duration: SUBMENU_MORPH_REDUCED_MS });
          menuHeightSV.value = withTiming(targetMenuHeight, { duration: SUBMENU_MORPH_REDUCED_MS });
        } else {
          submenuProgressSV.value = withSpring(1, SUBMENU_MORPH_SPRING_CONFIG);
          menuHeightSV.value = withSpring(targetMenuHeight, SUBMENU_MORPH_SPRING_CONFIG);
        }
      } else if (!projectSubmenu) {
        // The submenu can disappear when the live item changes. Its content
        // is already gone, so restore the main panel without a crossfade.
        cancelAnimation(submenuProgressSV);
        submenuProgressSV.value = 0;
        setSubmenuMounted(false);
        menuHeightSV.value = reducedMotion
          ? withTiming(targetMenuHeight, { duration: SUBMENU_MORPH_REDUCED_MS })
          : withSpring(targetMenuHeight, SUBMENU_MORPH_SPRING_CONFIG);
      } else if (reducedMotion) {
        submenuProgressSV.value = withTiming(
          0,
          { duration: SUBMENU_MORPH_REDUCED_MS },
          (finished) => {
            if (finished) runOnJS(finishSubmenuCloseIfCurrent)(subEpoch);
          },
        );
        menuHeightSV.value = withTiming(targetMenuHeight, { duration: SUBMENU_MORPH_REDUCED_MS });
      } else {
        submenuProgressSV.value = withSpring(0, SUBMENU_MORPH_SPRING_CONFIG, (finished) => {
          if (finished) runOnJS(finishSubmenuCloseIfCurrent)(subEpoch);
        });
        menuHeightSV.value = withSpring(targetMenuHeight, SUBMENU_MORPH_SPRING_CONFIG);
      }
      return;
    }

    // 同一层级内异步内容变化（例如项目列表拉取完成后高度更新）：平滑跟手弹性更新高度
    if (menuHeightSV.value <= 0) {
      menuHeightSV.value = targetMenuHeight;
    } else if (Math.abs(menuHeightSV.value - targetMenuHeight) > 0.5) {
      menuHeightSV.value = reducedMotion
        ? withTiming(targetMenuHeight, { duration: SUBMENU_MORPH_REDUCED_MS })
        : withSpring(targetMenuHeight, SUBMENU_MORPH_SPRING_CONFIG);
    }
  }, [
    activePanelGeometry,
    displayMenu,
    finishSubmenuCloseIfCurrent,
    menuHeightSV,
    projectSubmenu,
    reducedMotion,
    showingProjectSubmenu,
    submenuProgressSV,
    targetMenuHeight,
  ]);

  const handlePreviewDragStart = useCallback(
    (rowId: string) => {
      triggerPinDragGrabHaptic();
      beginDragLock(rowId);
    },
    [beginDragLock],
  );

  const handlePreviewDragFinish = useCallback(
    (itemId: string, originIdx: number, targetIdx: number) => {
      endDragAndCommit(itemId, originIdx, targetIdx, true);
    },
    [endDragAndCommit],
  );

  const previewGesture = useMemo(() => {
    if (!activeMenu || !layout) return Gesture.Tap();
    const originIdx = activeMenu.index;
    const itemId = activeMenu.item.id;
    const shiftedDelta = layout.shiftedDelta;
    // 直接绑定目标行本地 SharedValues：即使抬手重抓预览卡拖拽，也完全不触发任何兄弟行 worklet！
    const targetVisuals = getRowVisuals(itemId);
    const targetLiftSV = targetVisuals?.localLiftSV ?? liftProgressSV;
    const targetCornerSV = targetVisuals?.localCornerSV ?? dragCardCornerSV;
    const targetDragXSV = targetVisuals?.localDragXSV ?? dragTranslationXSV;
    const targetDragYSV = targetVisuals?.localDragYSV ?? dragTranslationYSV;
    const targetDragActiveSV = targetVisuals?.localDragActiveSV ?? null;

    const previewTap = Gesture.Tap()
      .maxDistance(8)
      .onBegin(() => {
        'worklet';
        if (!reducedMotion) {
          previewPressSV.value = withSpring(1, PRESS_SPRING_CONFIG);
        }
      })
      .onFinalize(() => {
        'worklet';
        if (!reducedMotion) {
          previewPressSV.value = withSpring(0, PRESS_SPRING_CONFIG);
        }
      })
      .onEnd((_e, success) => {
        'worklet';
        if (success) {
          runOnJS(handleOpenFromPreview)();
        }
      });

    const previewDragPan = Gesture.Pan()
      .enabled(canReorder)
      .minDistance(PIN_PREVIEW_REGRAB_DRAG_SLOP)
      .onStart((e) => {
        'worklet';
        const heights = rowHeightsSV.value;
        const rowH = heights[originIdx] > 0 ? heights[originIdx] : activeMenu.anchorHeight;
        // 零重影同帧交接：预览卡瞬间隐退、真实行在完全一致的坐标接手，同时遮罩与菜单顺滑收拢。
        menuHandingOffSV.value = 1;
        menuHandoffFadeSV.value = withTiming(1, {
          duration: reducedMotion ? 60 : HANDOFF_COLLAPSE_DURATION_MS,
          easing: Easing.out(Easing.cubic),
        });
        previewPressSV.value = 0;
        liftedIndexSV.value = originIdx;
        liftProgressSV.value = 1;
        dragCardCornerSV.value = 1;
        if (targetDragActiveSV) {
          targetDragActiveSV.value = 1;
        }
        targetLiftSV.value = 1;
        targetCornerSV.value = 1;
        activeDragIndexSV.value = originIdx;
        hoverIndexSV.value = originIdx;
        draggedHeightSV.value = rowH;
        const clampedY = clampPinDragTranslation(originIdx, shiftedDelta + (e?.translationY ?? 0), heights);
        targetDragYSV.value = clampedY;
        targetDragXSV.value = reducedMotion ? 0 : computePinDragMicroX(e?.translationX ?? 0);
        runOnJS(handlePreviewDragStart)(itemId);
      })
      .onUpdate((e) => {
        'worklet';
        if (menuHandingOffSV.value !== 1) return;
        const heights = rowHeightsSV.value;
        const clampedY = clampPinDragTranslation(originIdx, shiftedDelta + e.translationY, heights);
        targetDragYSV.value = clampedY;
        targetDragXSV.value = reducedMotion ? 0 : computePinDragMicroX(e.translationX);
        const nextHover = computePinReorderTargetIndex(originIdx, clampedY, heights);
        if (nextHover !== hoverIndexSV.value) {
          hoverIndexSV.value = nextHover;
          runOnJS(triggerPinSlotTickHaptic)();
        }
      })
      .onFinalize((e, success) => {
        'worklet';
        if (menuHandingOffSV.value !== 1) return;
        const finalTarget = success ? hoverIndexSV.value : originIdx;
        const settleY = computePinDraggedSettleOffset(originIdx, finalTarget, rowHeightsSV.value);
        const releaseVy = Math.max(-1400, Math.min(1400, e?.velocityY ?? 0));
        const onSettled = () => {
          'worklet';
          runOnJS(handlePreviewDragFinish)(itemId, originIdx, finalTarget);
        };
        if (reducedMotion) {
          targetLiftSV.value = withTiming(0, { duration: 60 });
          targetCornerSV.value = withTiming(0, { duration: 60 });
          targetDragXSV.value = 0;
          if (Math.abs(targetDragYSV.value - settleY) < 0.5) {
            targetDragYSV.value = settleY;
            onSettled();
          } else {
            targetDragYSV.value = withTiming(settleY, { duration: 1 }, () => {
              onSettled();
            });
          }
        } else {
          targetLiftSV.value = withSpring(0, SETTLE_SPRING_BASE);
          targetCornerSV.value = withSpring(0, SETTLE_SPRING_BASE);
          targetDragXSV.value = withSpring(0, SETTLE_SPRING_BASE);
          if (Math.abs(targetDragYSV.value - settleY) < 0.5 && Math.abs(releaseVy) < 80) {
            targetDragYSV.value = settleY;
            onSettled();
          } else {
            targetDragYSV.value = withSpring(
              settleY,
              { ...SETTLE_SPRING_BASE, velocity: releaseVy },
              () => {
                onSettled();
              },
            );
          }
        }
      });

    return Gesture.Race(previewDragPan, previewTap);
  }, [
    activeMenu,
    layout,
    getRowVisuals,
    canReorder,
    reducedMotion,
    previewPressSV,
    handleOpenFromPreview,
    rowHeightsSV,
    menuHandingOffSV,
    menuHandoffFadeSV,
    liftedIndexSV,
    liftProgressSV,
    dragCardCornerSV,
    activeDragIndexSV,
    hoverIndexSV,
    draggedHeightSV,
    dragTranslationYSV,
    dragTranslationXSV,
    handlePreviewDragStart,
    handlePreviewDragFinish,
  ]);

  const placement = layout?.placement ?? 'below';
  const shiftedDelta = layout?.shiftedDelta ?? 0;

  const horizontalMargin = 16;
  const previewOuterLeft = displayMenu ? displayMenu.anchorX : 0;
  const previewOuterWidth = displayMenu
    ? Math.max(220, displayMenu.anchorWidth)
    : Math.max(220, hostWidth);
  const previewLeft = displayMenu
    ? Math.max(horizontalMargin, displayMenu.anchorX + horizontalMargin)
    : horizontalMargin;
  const previewWidth = displayMenu
    ? Math.min(
        hostWidth - horizontalMargin * 2,
        Math.max(220, displayMenu.anchorWidth - horizontalMargin * 2),
      )
    : 220;
  const targetPlateScaleX =
    previewOuterWidth > 0 ? Math.min(1, previewWidth / previewOuterWidth) : 1;
  // 浮卡态内容较原行（paddingHorizontal: 18）内缩至 30pt（卡片内边距 14pt）；归位时随 clampedP 连续同步滑回 18pt 零跳变。
  const contentInsetX = Math.max(
    0,
    Math.round((previewOuterWidth - previewWidth) / 2 - 4),
  );
  const menuWidth = Math.min(252, previewWidth);
  const menuLeft = Math.max(
    horizontalMargin,
    Math.min(previewLeft, hostWidth - menuWidth - horizontalMargin),
  );
  const useLiquidGlassMenu = isIosLiquidGlassSupported();
  const lightBackdropColor = useLiquidGlassMenu
    ? MENU_GLASS_BACKDROP_LIGHT
    : isAndroid
      ? MENU_ANDROID_BACKDROP_LIGHT
      : MENU_BACKDROP_LIGHT;
  const menuBackdropColor = isDark ? MENU_BACKDROP_DARK : lightBackdropColor;

  const backdropStyle = useAnimatedStyle(() => {
    const base = interpolate(menuProgressSV.value, [0, 0.8], [0, 1], Extrapolation.CLAMP);
    // 菜单→拖拽交接时遮罩在前 50%（~65ms）率先清透，让正在拖拽的卡片瞬间回到全亮清晰态。
    const fade = interpolate(menuHandoffFadeSV.value, [0, 0.5], [1, 0], Extrapolation.CLAMP);
    return {
      opacity: Math.max(0, base * fade),
    };
  });

  // 预览卡容器与原行同宽（anchorWidth），全 GPU 驱动位移动效与整体缩放：
  // 归位时位移、横宽展开（plateScaleX）、圆角、底色与图标在一条 menuProgressSV 曲线上同步收敛到与原行逐像素一致，
  // 彻底消除“先移动再瞬间放大切换”的跨端视觉断层，且 Android 全程命中 synchronousProps 零 ShadowTree 提交。
  const previewCardAnimStyle = useAnimatedStyle(() => {
    if (menuHandingOffSV.value === 1) {
      return { opacity: 0, transform: [{ translateY: 0 }, { scale: 1 }] };
    }
    const p = menuProgressSV.value;
    const clampedP = Math.max(0, Math.min(1, p));
    const slideY = -shiftedDelta * (1 - clampedP);
    const closing = isMenuClosingSV.value === 1;
    const baseScale = reducedMotion
      ? 1
      : closing
        ? 1 + 0.006 * clampedP
        : 1.036 - 0.03 * p + 0.018 * previewPressSV.value;
    return {
      opacity: 1,
      transform: [{ translateY: slideY }, { scale: baseScale }],
    };
  }, [reducedMotion, shiftedDelta]);

  const isPinnedPreview = displaySource === 'pinned';
  const { chatScreenBackground, surface } = colors;
  const previewPlateAnimStyle = useAnimatedStyle(() => {
    const clampedP = Math.max(0, Math.min(1, menuProgressSV.value));
    const closing = isMenuClosingSV.value === 1;
    const plateScaleX = 1 - (1 - targetPlateScaleX) * clampedP;
    const cornerRadius = reducedMotion
      ? closing
        ? 0
        : PIN_PREVIEW_CORNER_RADIUS
      : PIN_PREVIEW_CORNER_RADIUS * clampedP;
    const backgroundColor = isPinnedPreview
      ? liftedRowBackground(isMenuActive ? 1 : pinnedPreviewLiftSV.value, chatScreenBackground, surface)
      : chatScreenBackground;
    if (isAndroid) {
      // Android 退场一开始即撤去 elevation（避免每帧 borderRadius 变化重建阴影轮廓），仅走 synchronousProps。
      return {
        backgroundColor,
        borderRadius: cornerRadius,
        elevation: !closing && clampedP > 0.15 ? 8 : 0,
        transform: [{ scaleX: plateScaleX }],
      };
    }
    const baseShadowOpacity = isDark ? 0.34 : 0.12;
    return {
      backgroundColor,
      borderRadius: cornerRadius,
      shadowOpacity: baseShadowOpacity * clampedP,
      transform: [{ scaleX: plateScaleX }],
    };
  }, [
    chatScreenBackground,
    isAndroid,
    isDark,
    isMenuActive,
    isPinnedPreview,
    reducedMotion,
    surface,
    targetPlateScaleX,
  ]);

  const previewSurfaceTintStyle = useAnimatedStyle(() => {
    const clampedP = Math.max(0, Math.min(1, menuProgressSV.value));
    const closing = isMenuClosingSV.value === 1;
    const cornerRadius = reducedMotion
      ? closing
        ? 0
        : PIN_PREVIEW_CORNER_RADIUS
      : PIN_PREVIEW_CORNER_RADIUS * clampedP;
    return {
      backgroundColor: isPinnedPreview ? 'transparent' : surface,
      opacity: clampedP,
      borderRadius: cornerRadius,
    };
  }, [isPinnedPreview, reducedMotion, surface]);

  const previewMainAnimStyle = useAnimatedStyle(() => {
    const clampedP = Math.max(0, Math.min(1, menuProgressSV.value));
    return {
      transform: [{ translateX: contentInsetX * clampedP }],
    };
  }, [contentInsetX]);

  const previewTrailingAnimStyle = useAnimatedStyle(() => {
    const clampedP = Math.max(0, Math.min(1, menuProgressSV.value));
    return {
      transform: [{ translateX: -contentInsetX * clampedP }],
    };
  }, [contentInsetX]);

  const previewReorderIconStyle = useAnimatedStyle(() => ({
    opacity: Math.max(0, Math.min(1, menuProgressSV.value)),
  }));

  const previewChevronIconStyle = useAnimatedStyle(() => ({
    opacity: 1 - Math.max(0, Math.min(1, menuProgressSV.value)),
  }));

  // 独立高度 mapper：仅订阅 menuHeightSV（二级菜单切换时才变动），
  // 菜单开关与拖拽交接全程不触发 height 布局更新，让 menuCardAnimStyle 在 Android 上 100% 走 synchronousProps 零 ShadowTree 克隆。
  const menuHeightAnimStyle = useAnimatedStyle(() => {
    const animatedHeight =
      menuHeightSV.value > 0
        ? Math.max(PIN_MENU_ITEM_HEIGHT, menuHeightSV.value)
        : targetMenuHeight;
    return {
      height: animatedHeight,
    };
  }, [targetMenuHeight]);

  const menuCardAnimStyle = useAnimatedStyle(() => {
    const p = menuProgressSV.value;
    const hf = menuHandoffFadeSV.value;
    const t = submenuProgressSV.value;
    const isBelow = placement === 'below';
    // 主/子菜单切换中段的轻微 Q 弹呼吸形变（Reduce Motion 下完全关闭）
    const morphWave = reducedMotion
      ? 0
      : Math.sin(Math.max(0, Math.min(1, t)) * Math.PI);
    const morphScaleX = 1 + 0.015 * morphWave;
    const morphScaleY = 1 - 0.008 * morphWave;

    if (useLiquidGlassMenu) {
      // UIKit needs full alpha on UIVisualEffectView and its ancestors.
      // Keep the mounting transform invertible and use scale for both exits.
      const baseScale = reducedMotion
        ? 1
        : 0.06 + 0.94 * Math.max(0, p) * (1 - Math.min(1, hf));
      const openSlideY = reducedMotion ? 0 : (isBelow ? -14 : 14) * (1 - p);
      const handoffSlideY = reducedMotion ? 0 : (isBelow ? -10 : 10) * hf;
      return {
        opacity: 1,
        transform: [
          { translateY: openSlideY + handoffSlideY },
          { scaleX: baseScale * morphScaleX },
          { scaleY: baseScale * morphScaleY },
        ],
      };
    }
    // 非玻璃路径（iOS < 26 / Android）：仅返回 opacity + transform，100% 命中 Android synchronousUpdatesBatch 零 Yoga 重算。
    const openAlpha = interpolate(p, [0, 0.28], [0, 1], Extrapolation.CLAMP);
    const handoffAlpha = 1 - hf;
    const openScale = reducedMotion ? 1 : 0.68 + 0.32 * p;
    const handoffScale = reducedMotion ? 1 : 1 - 0.18 * hf;
    const openSlideY = reducedMotion ? 0 : (isBelow ? -18 : 18) * (1 - p);
    const handoffSlideY = reducedMotion ? 0 : (isBelow ? -12 : 12) * hf;
    const baseScale = openScale * handoffScale;
    return {
      opacity: Math.max(0, openAlpha * handoffAlpha),
      transform: [
        { translateY: openSlideY + handoffSlideY },
        { scaleX: baseScale * morphScaleX },
        { scaleY: baseScale * morphScaleY },
      ],
    };
  }, [placement, reducedMotion, useLiquidGlassMenu]);

  const mainMenuLayerAnimStyle = useAnimatedStyle(() => {
    const t = submenuProgressSV.value;
    const opacity = interpolate(t, [0.22, 0.78], [1, 0], Extrapolation.CLAMP);
    if (reducedMotion) {
      return { opacity };
    }
    const translateX = interpolate(t, [0, 1], [0, -28], Extrapolation.CLAMP);
    const scale = interpolate(t, [0, 1], [1, 0.96], Extrapolation.CLAMP);
    return {
      opacity,
      transform: [{ translateX }, { scale }],
    };
  }, [reducedMotion]);

  const submenuLayerAnimStyle = useAnimatedStyle(() => {
    const t = submenuProgressSV.value;
    const opacity = interpolate(t, [0.22, 0.78], [0, 1], Extrapolation.CLAMP);
    if (reducedMotion) {
      return { opacity };
    }
    // 允许弹簧过冲（t > 1）产生细腻的 Q 弹轻推回弹，不硬截断上限
    const translateX = interpolate(t, [0, 1], [32, 0]);
    const scale = interpolate(t, [0, 1], [0.95, 1]);
    return {
      opacity,
      transform: [{ translateX }, { scale }],
    };
  }, [reducedMotion]);

  const themed = useMemo(
    () => createMenuStyles(colors, isDark, useLiquidGlassMenu),
    [colors, isDark, useLiquidGlassMenu],
  );

  const mainMenuItemsContent = useMemo(
    () =>
      menuActions.map((action, idx) => (
        <React.Fragment key={action.id}>
          {idx > 0 && action.sectionBreakBefore ? (
            <View testID={`pin-menu-group-divider-${action.id}`} style={themed.menuGroupDivider} />
          ) : null}
          <PinMenuActionButton
            item={action}
            color={
              action.destructive
                ? colors.danger
                : action.unavailable
                  ? colors.textMuted
                  : colors.textPrimary
            }
            subtitleColor={colors.textMuted}
            iconColor={
              action.destructive
                ? colors.danger
                : action.unavailable
                  ? colors.textMuted
                  : colors.textPrimary
            }
            chevronColor={colors.textMuted}
            themed={themed}
            reducedMotion={reducedMotion}
          />
        </React.Fragment>
      )),
    [colors.danger, colors.textMuted, colors.textPrimary, menuActions, reducedMotion, themed],
  );

  const projectSubmenuContent = projectSubmenu ? (
    <View testID="pin-menu-project-submenu" style={themed.submenuContainer}>
      <Pressable
        testID="pin-menu-project-back"
        accessibilityRole="button"
        accessibilityLabel="返回上一级菜单"
        style={({ pressed }) => [themed.submenuHeader, pressed && themed.menuItemPressed]}
        onPress={() => setSubmenuOpen(false)}
      >
        <View style={themed.menuItemIcon}>
          <Ionicons name="chevron-back" size={19} color={colors.textPrimary} />
        </View>
        <Text style={[themed.submenuHeaderTitle, { color: colors.textPrimary }]} numberOfLines={1}>
          移动到项目
        </Text>
      </Pressable>
      <View style={themed.menuGroupDivider} />
      <ScrollView
        testID="pin-menu-project-list"
        style={themed.submenuScroll}
        showsVerticalScrollIndicator={false}
        bounces={false}
      >
        <Pressable
          testID="pin-menu-project-option-unassigned"
          accessibilityRole="menuitem"
          accessibilityLabel="未分配项目"
          style={({ pressed }) => [themed.menuItem, pressed && themed.menuItemPressed]}
          onPress={() => handleSelectProjectFromSubmenu(null)}
        >
          <View style={themed.menuItemInner}>
            <View style={themed.menuItemIcon}>
              <Ionicons name="close-circle-outline" size={20} color={colors.textPrimary} />
            </View>
            <View style={themed.menuItemTextGroup}>
              <Text style={[themed.menuItemText, { color: colors.textPrimary }]} numberOfLines={1}>
                未分配项目
              </Text>
            </View>
            {projectSubmenu.hasPlacementMeta && projectSubmenu.currentProjectId === null ? (
              <View testID="pin-menu-project-option-unassigned-check">
                <Ionicons name="checkmark" size={18} color={colors.textPrimary} />
              </View>
            ) : null}
          </View>
        </Pressable>

        {projectSubmenu.isLoading && projectSubmenu.projects.length === 0 ? (
          <View testID="pin-menu-project-loading" style={themed.submenuStateRow}>
            <ActivityIndicator size="small" color={colors.textSecondary} />
            <Text style={[themed.submenuStateText, { color: colors.textMuted }]}>
              加载项目列表中…
            </Text>
          </View>
        ) : null}

        {projectSubmenu.error ? (
          <Pressable
            testID="pin-menu-project-retry"
            accessibilityRole="button"
            accessibilityLabel="重新加载项目列表"
            style={({ pressed }) => [themed.submenuStateRow, pressed && themed.menuItemPressed]}
            onPress={() => projectSubmenu.onRetryLoad?.()}
          >
            <View style={themed.menuItemIcon}>
              <Ionicons name="refresh-outline" size={18} color={colors.danger} />
            </View>
            <Text style={[themed.submenuStateText, { color: colors.danger }]} numberOfLines={2}>
              {projectSubmenu.projects.length > 0
                ? '项目列表刷新失败，点击重试'
                : '加载项目失败，点击重试'}
            </Text>
          </Pressable>
        ) : null}

        {projectSubmenu.projects.map((proj) => {
          const pid = String(proj.id);
          const name = (proj.name && proj.name.trim()) || pid;
          const isCurrent = projectSubmenu.currentProjectId === pid;
          return (
            <Pressable
              key={pid}
              testID={`pin-menu-project-option-${pid}`}
              accessibilityRole="menuitem"
              accessibilityLabel={name}
              style={({ pressed }) => [themed.menuItem, pressed && themed.menuItemPressed]}
              onPress={() => handleSelectProjectFromSubmenu(pid)}
            >
              <View style={themed.menuItemInner}>
                <View style={themed.menuItemIcon}>
                  <Ionicons name="folder-outline" size={20} color={colors.textPrimary} />
                </View>
                <View style={themed.menuItemTextGroup}>
                  <Text
                    style={[themed.menuItemText, { color: colors.textPrimary }]}
                    numberOfLines={1}
                  >
                    {name}
                  </Text>
                </View>
                {isCurrent ? (
                  <View testID={`pin-menu-project-option-${pid}-check`}>
                    <Ionicons name="checkmark" size={18} color={colors.textPrimary} />
                  </View>
                ) : null}
              </View>
            </Pressable>
          );
        })}

        {!projectSubmenu.isLoading && !projectSubmenu.error && projectSubmenu.projects.length === 0 ? (
          <View testID="pin-menu-project-empty" style={themed.submenuStateRow}>
            <Text style={[themed.submenuStateText, { color: colors.textMuted }]}>暂无可用项目</Text>
          </View>
        ) : null}
      </ScrollView>
    </View>
  ) : null;

  const menuBodyContent = (
    <View style={[themed.menuContentStage, useLiquidGlassMenu && themed.menuGlassContentTint]}>
      <Animated.View
        testID="pin-menu-main-panel"
        style={[themed.menuContentLayer, mainMenuLayerAnimStyle]}
        pointerEvents={showingProjectSubmenu ? 'none' : 'auto'}
        accessibilityElementsHidden={showingProjectSubmenu}
        importantForAccessibility={showingProjectSubmenu ? 'no-hide-descendants' : 'yes'}
      >
        {needsMainMenuScroll ? (
          <ScrollView showsVerticalScrollIndicator={false} bounces={false}>
            {mainMenuItemsContent}
          </ScrollView>
        ) : (
          mainMenuItemsContent
        )}
      </Animated.View>
      {submenuMounted && projectSubmenuContent ? (
        <Animated.View
          testID="pin-menu-submenu-panel"
          style={[themed.menuContentLayer, submenuLayerAnimStyle]}
          pointerEvents={showingProjectSubmenu ? 'auto' : 'none'}
          accessibilityElementsHidden={!showingProjectSubmenu}
          importantForAccessibility={showingProjectSubmenu ? 'yes' : 'no-hide-descendants'}
        >
          {projectSubmenuContent}
        </Animated.View>
      ) : null}
    </View>
  );

  const menuVerticalAnchorStyle =
    mainPanelGeometry && layout
      ? layout.placement === 'above'
        ? { bottom: mainPanelGeometry.menuBottomInset }
        : { top: mainPanelGeometry.menuTop }
      : null;

  const previewPlate = (
    <Animated.View
      pointerEvents="none"
      style={[themed.previewCardPlate, previewPlateAnimStyle]}
    >
      <Animated.View
        pointerEvents="none"
        style={[themed.previewCardSurfaceTint, previewSurfaceTintStyle]}
      />
    </Animated.View>
  );

  return (
    <View
      ref={hostRef}
      collapsable={false}
      style={styles.menuHostRoot}
      pointerEvents="box-none"
      testID={isMenuActive ? 'pin-context-menu-host' : undefined}
    >
      {displayMenu && liveItem && layout ? (
        <>
          {/* 半透明遮罩：退场一开始即释放 pointerEvents，保证用户可立刻打断并操作底层列表 */}
          <Animated.View
            style={[styles.menuBackdropWrap, backdropStyle]}
            pointerEvents={isMenuActive ? 'auto' : 'none'}
          >
            <Pressable
              testID="pin-context-menu-backdrop"
              style={[StyleSheet.absoluteFill, { backgroundColor: menuBackdropColor }]}
              onPress={() => dismissMenu({ suppressTap: true })}
              accessibilityRole="button"
              accessibilityLabel="关闭菜单"
            />
          </Animated.View>

          {/* 浮起预览卡片：外框与真实行同宽，背景板与内容内缩随 menuProgressSV 同步收敛，归位零跳变 */}
          <GestureDetector gesture={previewGesture}>
            <Animated.View
              testID="pin-context-menu-preview"
              pointerEvents={isMenuActive ? 'auto' : 'none'}
              style={[
                themed.previewCard,
                {
                  top: layout.previewTop,
                  left: previewOuterLeft,
                  width: previewOuterWidth,
                  minHeight: displayMenu.anchorHeight,
                },
                previewCardAnimStyle,
              ]}
            >
              {isAndroid ? (
                // Android's elevation orders native siblings. Keep the
                // elevated plate inside a separate plane below the content.
                <View
                  collapsable={false}
                  pointerEvents="none"
                  style={StyleSheet.absoluteFill}
                  testID="pin-context-menu-preview-background"
                >
                  {previewPlate}
                </View>
              ) : (
                previewPlate
              )}
              <Animated.View
                style={[
                  themed.previewMain,
                  previewMainAnimStyle,
                ]}
              >
                <View style={themed.previewTitleRow}>
                  {liveItem.source === 'pinned' && liveItem.pinState === 'collapsed' ? (
                    <Ionicons name="eye-off-outline" size={14} color={colors.placeholder} />
                  ) : null}
                  <Text
                    style={[
                      themed.previewTitle,
                      { paddingRight: contentInsetX + 6 },
                      liveItem.source === 'pinned' &&
                        liveItem.pinState === 'collapsed' &&
                        themed.previewTitleCollapsed,
                    ]}
                    numberOfLines={1}
                  >
                    {liveItem.title}
                  </Text>
                </View>
                {liveItem.timeLabel ? (
                  <Text style={themed.previewMeta} numberOfLines={1}>
                    {liveItem.timeLabel}
                  </Text>
                ) : null}
              </Animated.View>
              <Animated.View style={[themed.previewTrailingGroup, previewTrailingAnimStyle]}>
                {liveItem.awaitingUser || liveItem.running || liveItem.bgRunning || liveItem.unread ? (
                  <View style={themed.previewStatusColumn}>
                    <View style={themed.previewStatusTitleAlign}>
                      {liveItem.awaitingUser ? (
                        <InboxAwaitingUserIcon />
                      ) : liveItem.running ? (
                        <InboxRunSpinner />
                      ) : liveItem.bgRunning ? (
                        <InboxBgTaskIcon />
                      ) : (
                        <InboxUnreadCheck />
                      )}
                    </View>
                    {liveItem.timeLabel ? <View style={themed.previewStatusMetaSpacer} /> : null}
                  </View>
                ) : null}
                <View style={themed.previewTrailingSlot}>
                  {canReorder ? (
                    <>
                      <Animated.View
                        style={[themed.previewTrailingIconLayer, previewChevronIconStyle]}
                      >
                        <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
                      </Animated.View>
                      <Animated.View
                        style={[themed.previewTrailingIconLayer, previewReorderIconStyle]}
                      >
                        <Ionicons name="reorder-two-outline" size={20} color={colors.textMuted} />
                      </Animated.View>
                    </>
                  ) : (
                    <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
                  )}
                </View>
              </Animated.View>
            </Animated.View>
          </GestureDetector>

          {/* Regular glass uses the system's backdrop blur for text legibility. */}
          <Animated.View
            testID="pin-context-menu-sheet"
            accessibilityRole="menu"
            pointerEvents={isMenuActive ? 'auto' : 'none'}
            style={[
              useLiquidGlassMenu ? themed.menuCardGlassHost : themed.menuCard,
              placement === 'below' ? styles.menuOriginBelow : styles.menuOriginAbove,
              menuVerticalAnchorStyle,
              {
                left: menuLeft,
                width: menuWidth,
              },
              menuHeightAnimStyle,
              menuCardAnimStyle,
            ]}
          >
            {useLiquidGlassMenu ? (
              <BouncyGlassCard
                cornerRadius={PIN_MENU_GLASS_CORNER_RADIUS}
                interactive={false}
                glassStyle="regular"
                style={themed.menuCardGlassSurface}
              >
                {menuBodyContent}
              </BouncyGlassCard>
            ) : (
              menuBodyContent
            )}
          </Animated.View>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  rowOuter: {
    position: 'relative',
  },
  rowShadowBase: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 18,
    shadowOpacity: 0,
  },
  rowCardClip: {
    overflow: 'hidden',
    borderCurve: 'continuous',
  },
  liftedRingOverlay: {
    ...StyleSheet.absoluteFillObject,
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
  },
  menuHostRoot: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 120,
    elevation: 24,
  },
  menuBackdropWrap: {
    ...StyleSheet.absoluteFillObject,
  },
  hiddenByMenuRow: {
    opacity: 0,
  },
  headerSpacer: {
    flex: 1,
  },
  emptyHintRow: {
    paddingHorizontal: 18,
    paddingBottom: 10,
  },
  emptyHintText: {
    fontSize: 13,
  },
  menuOriginBelow: {
    transformOrigin: '22% 0%',
  },
  menuOriginAbove: {
    transformOrigin: '22% 100%',
  },
});

function createMenuStyles(c: AppColors, isDark: boolean, useLiquidGlass: boolean) {
  return StyleSheet.create({
    previewCard: {
      position: 'absolute',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 12,
      paddingHorizontal: 18,
    },
    previewCardPlate: {
      ...StyleSheet.absoluteFillObject,
      borderRadius: PIN_PREVIEW_CORNER_RADIUS,
      borderCurve: 'continuous',
      backgroundColor: c.chatScreenBackground,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: isDark ? 0.34 : 0.12,
      shadowRadius: 18,
      elevation: 0,
    },
    previewCardSurfaceTint: {
      ...StyleSheet.absoluteFillObject,
      borderRadius: PIN_PREVIEW_CORNER_RADIUS,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.04)',
    },
    previewMain: {
      flex: 1,
      minWidth: 0,
    },
    previewTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    previewTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: LIST_ROW_TITLE_SIZE,
      color: c.textPrimary,
      fontWeight: '400',
    },
    previewTitleCollapsed: {
      color: c.textMuted,
    },
    previewMeta: {
      fontSize: 12,
      color: c.placeholder,
      marginTop: 2,
    },
    previewTrailingGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
    },
    previewStatusColumn: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    previewStatusTitleAlign: {
      minHeight: 20,
      justifyContent: 'center',
      alignItems: 'center',
    },
    previewStatusMetaSpacer: {
      height: 16,
      marginTop: 2,
    },
    previewTrailingSlot: {
      width: 20,
      height: 20,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    previewTrailingIconLayer: {
      ...StyleSheet.absoluteFillObject,
      alignItems: 'center',
      justifyContent: 'center',
    },
    menuCard: {
      position: 'absolute',
      borderRadius: PIN_MENU_FALLBACK_CORNER_RADIUS,
      borderCurve: 'continuous',
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)',
      overflow: 'hidden',
      ...shadowMenu,
    },
    menuCardGlassHost: {
      position: 'absolute',
    },
    menuCardGlassSurface: {
      flex: 1,
      width: '100%',
    },
    menuContentStage: {
      flex: 1,
      overflow: 'hidden',
    },
    menuGlassContentTint: {
      backgroundColor: isDark ? 'rgba(28,28,30,0.09)' : 'rgba(255,255,255,0.07)',
    },
    menuContentLayer: {
      ...StyleSheet.absoluteFillObject,
      paddingVertical: PIN_MENU_VERTICAL_PADDING,
    },
    menuItem: {
      height: PIN_MENU_ITEM_HEIGHT,
      marginHorizontal: 8,
      paddingHorizontal: 12,
      borderRadius: 12,
      borderCurve: 'continuous',
      justifyContent: 'center',
    },
    menuItemWithSubtitle: {
      height: PIN_MENU_SUBTITLE_ITEM_HEIGHT,
      marginHorizontal: 8,
      paddingHorizontal: 12,
      borderRadius: 12,
      borderCurve: 'continuous',
      justifyContent: 'center',
    },
    menuItemUnavailable: {
      opacity: 0.56,
    },
    menuItemInner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
    },
    menuItemTextGroup: {
      flex: 1,
      minWidth: 0,
      justifyContent: 'center',
    },
    menuItemPressed: {
      backgroundColor: useLiquidGlass
        ? isDark
          ? 'rgba(255,255,255,0.12)'
          : 'rgba(0,0,0,0.06)'
        : isDark
          ? 'rgba(255,255,255,0.06)'
          : 'rgba(0,0,0,0.04)',
    },
    menuItemText: {
      fontSize: 16,
      letterSpacing: -0.1,
      color: c.textPrimary,
      fontWeight: '400',
    },
    menuItemSubtitle: {
      fontSize: 12.5,
      color: c.textMuted,
      marginTop: 1,
    },
    menuItemIcon: {
      width: 24,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    menuItemChevron: {
      flexShrink: 0,
      marginLeft: 4,
    },
    submenuContainer: {
      flex: 1,
    },
    submenuHeader: {
      height: PIN_MENU_SUBMENU_HEADER_HEIGHT,
      marginHorizontal: 8,
      paddingHorizontal: 12,
      borderRadius: 12,
      borderCurve: 'continuous',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    submenuHeaderTitle: {
      flex: 1,
      fontSize: 16,
      fontWeight: '600',
    },
    submenuScroll: {
      flex: 1,
    },
    submenuStateRow: {
      minHeight: PIN_MENU_ITEM_HEIGHT,
      marginHorizontal: 8,
      paddingHorizontal: 12,
      borderRadius: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    submenuStateText: {
      flex: 1,
      fontSize: 13,
    },
    menuGroupDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: useLiquidGlass
        ? isDark
          ? 'rgba(255,255,255,0.16)'
          : 'rgba(0,0,0,0.10)'
        : c.conversationListSeparator,
      marginVertical: 6,
      marginHorizontal: 20,
    },
  });
}
