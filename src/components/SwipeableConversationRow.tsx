/**
 * 对话列表左滑管理行 —— 今日页 / 项目页 Chats 共用。
 *
 * 设计要点：
 *  - 视觉克制：严格黑白灰层次（亮暗模式各自独立调色），不用高饱和红蓝橙块。
 *  - 跟手物理：1:1 跟随左滑，超过操作区宽度给轻阻尼回弹，松手按位移 + 速度吸附，绝不通过滑动直接触发删除。
 *  - 手势共存：收起态仅响应左滑（activeOffsetX 负向）+ failOffsetY(±10)，不干扰纵向滚动与左缘开抽屉；
 *    展开态放开右滑收起。
 *  - 互斥与收起：通过 ConversationSwipeController 保证同一时刻最多一行展开；点击空白处、点击其他行、
 *    开始滚动、向右滑或点击展开行本体均可收起。
 *  - 复用与无障碍：rowId 变更自动复位不串态；操作项同步映射为 accessibilityActions。
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
  type GestureResponderEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  type ComposedGesture,
  type GestureType,
  type PanGesture,
} from 'react-native-gesture-handler';
import Animated, {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import Ionicons from 'react-native-vector-icons/Ionicons';
import LinearGradient from 'react-native-linear-gradient';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { useAppTheme } from '../context/ThemeContext';
import { LIST_ROW_TITLE_SIZE } from '../theme/typography';
import { ConversationRow } from './ConversationRow';
import { InboxAwaitingUserIcon, InboxBgTaskIcon, InboxRunSpinner, InboxUnreadCheck } from './InboxListIndicators';

export type ConversationSwipeActionTone = 'neutral' | 'strong';

export type ConversationSwipeAction = {
  id: string;
  label: string;
  icon: string;
  tone?: ConversationSwipeActionTone;
  /** 暂不可用项（如后端未落地的归档）：视觉明显弱化，绝不假装可用，点按仍可触发如实说明提示 */
  unavailable?: boolean;
  accessibilityHint?: string;
  onPress: () => void;
};

export const SWIPE_ACTION_WIDTH = 70;
export const SWIPE_ACTION_GAP = 6;
export const SWIPE_ACTION_LEADING_GAP = 8;
export const SWIPE_ACTION_TRAILING_PAD = 12;
export const SWIPE_OVERSCROLL_FACTOR = 0.22;
export const SWIPE_OVERSCROLL_MAX = 32;
export const SWIPE_OPEN_VELOCITY = -380;
export const SWIPE_CLOSE_VELOCITY = 380;
export const SWIPE_OPEN_RATIO = 0.42;
export const SWIPE_VELOCITY_PROJECTION = 0.06;
export const SWIPE_TAP_SUPPRESS_MS = 350;
/**
 * 可左滑对话行的按压反馈短延迟（ms）：
 * 起手即横滑或纵滚时，手势在延迟到期前取消 responder，避免首帧闪暗与 Android ripple 误起；
 * 快速轻点抬手时 RN Pressability 会自动补发短高亮并正常触发 onPress。
 */
export const SWIPE_ROW_PRESS_DELAY_MS = 85;

/**
 * 差速视差（参考微信左滑）：前景裁剪框 1:1 跟手左移，内部文字以约 20% 比例随手指左移
 * （全开净移约 33pt、上限 34pt，超滑上限再缓增 5pt），既有明显跟手滑动感，
 * 又保留清晰可辨的标题片段与时间信息，不会把整段短标题推出屏外。
 */
export const SWIPE_CONTENT_DRIFT_RATIO = 0.2;
export const SWIPE_CONTENT_MAX_DRIFT = 34;
export const SWIPE_CONTENT_OVERSCROLL_DRIFT_FACTOR = 0.14;
export const SWIPE_CONTENT_OVERSCROLL_MAX_DRIFT = 5;

/**
 * 半划开右侧边缘柔和渐变蒙版几何：
 *  - 外缘羽化带（盖在动作槽上方、前景层下方）：含 2pt 实色重叠堵缝，避免亚像素 1px 裂纹，
 *    半划开时柔和化开露出的按钮边缘，全展开前平滑淡出归零，绝不在全开按钮上残留遮罩。
 *  - 内缘淡出带（前景层内部右缘，位于固定右缘图标下方）：实色平台盖住右缘图标正下方，
 *    其左侧 28pt 柔化差速移过的长标题，避免文字撞上 1:1 左移的箭头与状态图标；收起态 opacity=0。
 */
export const SWIPE_EDGE_REVEAL_FEATHER_MAX_WIDTH = 38;
export const SWIPE_EDGE_REVEAL_FEATHER_MIN_WIDTH = 24;
export const SWIPE_EDGE_REVEAL_OVERLAP = 2;
export const SWIPE_INNER_TEXT_FADE_WIDTH = 28;
export const SWIPE_TRAILING_CHEVRON_RIGHT_INSET = 18;
export const SWIPE_TRAILING_CHEVRON_SIZE = 18;
export const SWIPE_TRAILING_ICON_GAP = 8;
export const SWIPE_TRAILING_SPINNER_SIZE = 14;
export const SWIPE_TRAILING_INDICATOR_SIZE = 18;
const SWIPE_TRAILING_SHIELD_PAD = 4;

const EDGE_FADE_STEPS = 12;
const EDGE_FADE_GAMMA_LIGHT = 2.5;
const EDGE_FADE_GAMMA_DARK = 2.2;
const HORIZONTAL_START = { x: 0, y: 0.5 } as const;
const HORIZONTAL_END = { x: 1, y: 0.5 } as const;

const SWIPE_SPRING_CONFIG = {
  damping: 28,
  stiffness: 360,
  mass: 0.65,
  overshootClamping: true,
} as const;

/** 计算右侧操作槽总宽（纯函数，不依赖运行时 measure，避免 Android / 列表复用首帧测宽为 0）。 */
export function computeActionTrayWidth(actionCount: number): number {
  if (actionCount <= 0) return 0;
  return (
    SWIPE_ACTION_LEADING_GAP +
    actionCount * SWIPE_ACTION_WIDTH +
    Math.max(0, actionCount - 1) * SWIPE_ACTION_GAP +
    SWIPE_ACTION_TRAILING_PAD
  );
}

/** 拖动过程中的位置映射：右侧不越过 0，左滑超过槽宽走轻阻尼橡皮筋（绝不触发自动删除）。 */
export function computeSwipeTranslation(
  startX: number,
  translationX: number,
  trayWidth: number,
): number {
  'worklet';
  if (trayWidth <= 0) return 0;
  const raw = startX + translationX;
  if (raw >= 0) return 0;
  if (raw >= -trayWidth) return raw;
  const over = -trayWidth - raw;
  return -trayWidth - Math.min(over * SWIPE_OVERSCROLL_FACTOR, SWIPE_OVERSCROLL_MAX);
}

/** 松手吸附目标：只返回 0（收起）或 -trayWidth（展开），永远不会返回自动执行动作的状态。 */
export function computeSwipeSnapTarget(
  currentX: number,
  velocityX: number,
  trayWidth: number,
): number {
  'worklet';
  if (trayWidth <= 0) return 0;
  if (velocityX < SWIPE_OPEN_VELOCITY) return -trayWidth;
  if (velocityX > SWIPE_CLOSE_VELOCITY) return 0;
  const projected = currentX + velocityX * SWIPE_VELOCITY_PROJECTION;
  return projected < -trayWidth * SWIPE_OPEN_RATIO ? -trayWidth : 0;
}

/**
 * 差速反向位移（UI 线程 worklet）：加在前景裁剪框内部包裹层上。
 * 前景容器位移 tx ∈ [-trayWidth - overscroll, 0] 时，返回 counterX >= 0，
 * 使文字在屏幕空间的净位移仅为 tx + counterX ≈ -0.065 * |tx|（最多约 -11pt，超滑最多 -13pt），
 * 与原 18pt 左边距结合后首字始终保留在视野内，绝不把短标题整段推出屏幕。
 */
export function computeContentParallaxOffset(translateX: number, trayWidth: number): number {
  'worklet';
  if (trayWidth <= 0 || translateX >= 0) return 0;
  const effectiveRatio = Math.min(
    SWIPE_CONTENT_DRIFT_RATIO,
    SWIPE_CONTENT_MAX_DRIFT / trayWidth,
  );
  const absTx = -translateX;
  if (absTx <= trayWidth) {
    const netDrift = translateX * effectiveRatio;
    return netDrift - translateX;
  }
  const baseDrift = -trayWidth * effectiveRatio;
  const over = absTx - trayWidth;
  const overDrift = -Math.min(
    over * SWIPE_CONTENT_OVERSCROLL_DRIFT_FACTOR,
    SWIPE_CONTENT_OVERSCROLL_MAX_DRIFT,
  );
  return baseDrift + overDrift - translateX;
}

/** 半划开外缘渐变遮罩透明度：收起(0)与全开(>=0.99)严格为 0，仅在半滑露出按钮边缘阶段生效。 */
export function computeSwipeEdgeRevealOpacity(progress: number): number {
  'worklet';
  if (progress <= 0 || progress >= 0.99) return 0;
  if (progress < 0.06) return progress / 0.06;
  if (progress <= 0.86) return 1;
  return Math.max(0, (0.99 - progress) / (0.99 - 0.86));
}

/** 前景内右缘文字淡出透明度：收起(0)严格为 0（不影响 chevron 与正文），滑动即渐显柔化右缘裁剪。 */
export function computeSwipeInnerFadeOpacity(progress: number): number {
  'worklet';
  if (progress <= 0) return 0;
  if (progress >= 0.12) return 1;
  return progress / 0.12;
}

/**
 * 计算前景内右缘文字淡出带的宽度与实色平台占比：
 * 实色平台刚好衬在 1:1 跟手左移的箭头/状态图标下方，其左侧 SWIPE_INNER_TEXT_FADE_WIDTH(28pt)
 * 为柔和渐隐段，确保差速文字在到达箭头/状态图标前平滑化开、不与图标重叠。
 */
export function computeInnerRightFadeLayout(
  hasStatusIcon: boolean,
  isRunning = false,
): { totalWidth: number; plateauWidth: number; plateauFraction: number } {
  const chevronSpan = SWIPE_TRAILING_CHEVRON_RIGHT_INSET + SWIPE_TRAILING_CHEVRON_SIZE;
  const statusSpan = hasStatusIcon
    ? SWIPE_TRAILING_ICON_GAP +
      (isRunning ? SWIPE_TRAILING_SPINNER_SIZE : SWIPE_TRAILING_INDICATOR_SIZE)
    : 0;
  const plateauWidth = chevronSpan + statusSpan + SWIPE_TRAILING_SHIELD_PAD;
  const totalWidth = plateauWidth + SWIPE_INNER_TEXT_FADE_WIDTH;
  return {
    totalWidth,
    plateauWidth,
    plateauFraction: plateauWidth / totalWidth,
  };
}

/** 按操作槽宽度自适应外缘羽化带宽度（兼容 1~3 个操作钮与不同屏幕宽度）。 */
export function computeRevealFeatherWidth(trayWidth: number): number {
  if (trayWidth <= 0) return 0;
  return Math.round(
    Math.min(
      SWIPE_EDGE_REVEAL_FEATHER_MAX_WIDTH,
      Math.max(SWIPE_EDGE_REVEAL_FEATHER_MIN_WIDTH, trayWidth * 0.35),
    ),
  );
}

function rgbaFromHex(hex: string, alpha: number): string {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
  if (!m) return `rgba(0,0,0,${alpha})`;
  const clamped = Math.max(0, Math.min(1, alpha));
  const a = Number(clamped.toFixed(4));
  return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${a})`;
}

/**
 * 水平边缘渐变停靠点（感知明度 smoothstep + 主题对称 gamma，同色 RGB 仅变 alpha 杜绝泛灰）。
 *  - direction='solid-to-clear'：左实右透（外缘盖住半露出的按钮左边界）
 *  - direction='clear-to-solid'：左透右实（内缘柔化差速裁剪后的长标题右边界，并在右侧衬住固定图标）
 */
export function buildHorizontalEdgeFadeStops(
  baseHex: string,
  isDark: boolean,
  direction: 'solid-to-clear' | 'clear-to-solid',
  plateauFraction = 0,
): { colors: string[]; locations: number[] } {
  const clampedPlateau = Math.max(0, Math.min(0.85, plateauFraction));
  const alphas: number[] = [];
  const locs: number[] = [];

  if (direction === 'solid-to-clear') {
    if (clampedPlateau > 0) {
      alphas.push(1);
      locs.push(0);
    }
    for (let i = 0; i <= EDGE_FADE_STEPS; i++) {
      const t = i / EDGE_FADE_STEPS;
      const s = t * t * (3 - 2 * t);
      const alpha = isDark
        ? 1 - Math.pow(s, EDGE_FADE_GAMMA_DARK)
        : Math.pow(1 - s, EDGE_FADE_GAMMA_LIGHT);
      alphas.push(alpha);
      locs.push(Number((clampedPlateau + (1 - clampedPlateau) * t).toFixed(4)));
    }
  } else {
    for (let i = 0; i <= EDGE_FADE_STEPS; i++) {
      const t = i / EDGE_FADE_STEPS;
      const u = 1 - t;
      const s = u * u * (3 - 2 * u);
      const alpha = isDark
        ? 1 - Math.pow(s, EDGE_FADE_GAMMA_DARK)
        : Math.pow(1 - s, EDGE_FADE_GAMMA_LIGHT);
      alphas.push(alpha);
      locs.push(Number(((1 - clampedPlateau) * t).toFixed(4)));
    }
    if (clampedPlateau > 0) {
      alphas.push(1);
      locs.push(1);
    }
  }

  return {
    colors: alphas.map((a) => rgbaFromHex(baseHex, a)),
    locations: locs,
  };
}

export type SwipeActionPalette = {
  neutralBg: string;
  neutralBgPressed: string;
  neutralBorder: string;
  neutralFg: string;
  strongBg: string;
  strongBgPressed: string;
  strongBorder: string;
  strongFg: string;
};

/** 亮暗两套克制黑白灰操作钮配色：无高饱和彩色，靠明度层次区分常规操作与删除。 */
export function getSwipeActionPalette(isDark: boolean): SwipeActionPalette {
  if (isDark) {
    return {
      neutralBg: '#232326',
      neutralBgPressed: '#2f2f34',
      neutralBorder: 'rgba(255,255,255,0.06)',
      neutralFg: '#d4d4d8',
      strongBg: '#e4e4e7',
      strongBgPressed: '#d4d4d8',
      strongBorder: 'rgba(255,255,255,0.14)',
      strongFg: '#141416',
    };
  }
  return {
    neutralBg: '#e9eaec',
    neutralBgPressed: '#dcdee2',
    neutralBorder: 'rgba(0,0,0,0.05)',
    neutralFg: '#262626',
    strongBg: '#1c1c1e',
    strongBgPressed: '#0e0e10',
    strongBorder: 'rgba(0,0,0,0.08)',
    strongFg: '#f5f5f5',
  };
}

function triggerSwipeOpenHaptic() {
  if (Platform.OS !== 'ios') return;
  try {
    ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: false });
  } catch {
    /* ignore */
  }
}

export type ConversationSwipeController = {
  registerRow: (rowId: string, close: () => void) => () => void;
  notifyRowOpening: (rowId: string) => void;
  notifyRowOpened: (rowId: string) => void;
  notifyRowClosed: (rowId: string) => void;
  closeOpenRow: (opts?: { suppressTap?: boolean }) => boolean;
  hasOpenRow: () => boolean;
  getOpenRowId: () => string | null;
  markInsideOpenRowTouch: (e?: GestureResponderEvent) => void;
  handleOutsideTouchStart: (e?: GestureResponderEvent) => void;
  isTapSuppressed: (excludeRowId?: string) => boolean;
};

/** 单列表级左滑协调器：恒定引用，零 extra re-render。 */
export function useConversationSwipeController(): ConversationSwipeController {
  const rowsRef = useRef<Map<string, () => void>>(new Map());
  const openRowIdRef = useRef<string | null>(null);
  const dismissedAtRef = useRef<number>(0);
  const insideTouchTsRef = useRef<number>(-1);
  const insideTouchAtRef = useRef<number>(0);

  const controller = useMemo<ConversationSwipeController>(() => {
    const closeOpenRow = (opts?: { suppressTap?: boolean }) => {
      const currentId = openRowIdRef.current;
      if (!currentId) return false;
      openRowIdRef.current = null;
      if (opts?.suppressTap) {
        dismissedAtRef.current = Date.now();
      }
      const closer = rowsRef.current.get(currentId);
      closer?.();
      return true;
    };

    return {
      registerRow: (rowId, close) => {
        rowsRef.current.set(rowId, close);
        return () => {
          if (rowsRef.current.get(rowId) === close) {
            rowsRef.current.delete(rowId);
          }
          if (openRowIdRef.current === rowId) {
            openRowIdRef.current = null;
          }
        };
      },
      notifyRowOpening: (rowId) => {
        const prev = openRowIdRef.current;
        if (prev && prev !== rowId) {
          openRowIdRef.current = null;
          rowsRef.current.get(prev)?.();
        }
      },
      notifyRowOpened: (rowId) => {
        const prev = openRowIdRef.current;
        if (prev && prev !== rowId) {
          rowsRef.current.get(prev)?.();
        }
        openRowIdRef.current = rowId;
      },
      notifyRowClosed: (rowId) => {
        if (openRowIdRef.current === rowId) {
          openRowIdRef.current = null;
        }
      },
      closeOpenRow,
      hasOpenRow: () => openRowIdRef.current !== null,
      getOpenRowId: () => openRowIdRef.current,
      markInsideOpenRowTouch: (e) => {
        const ts = e?.nativeEvent?.timestamp;
        insideTouchTsRef.current = typeof ts === 'number' ? ts : -1;
        insideTouchAtRef.current = Date.now();
      },
      handleOutsideTouchStart: (e) => {
        if (openRowIdRef.current === null) return;
        const ts = e?.nativeEvent?.timestamp;
        if (typeof ts === 'number' && ts === insideTouchTsRef.current) return;
        if (Date.now() - insideTouchAtRef.current < 32) return;
        closeOpenRow({ suppressTap: true });
      },
      isTapSuppressed: (excludeRowId) => {
        if (openRowIdRef.current !== null && openRowIdRef.current !== excludeRowId) {
          return true;
        }
        return Date.now() - dismissedAtRef.current < SWIPE_TAP_SUPPRESS_MS;
      },
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener?.('change', (nextState) => {
      if (nextState !== 'active') {
        controller.closeOpenRow();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [controller]);

  return controller;
}

const ConversationSwipeContext = createContext<ConversationSwipeController | null>(null);

export function ConversationSwipeProvider({
  controller,
  children,
}: {
  controller: ConversationSwipeController;
  children: React.ReactNode;
}) {
  return (
    <ConversationSwipeContext.Provider value={controller}>
      {children}
    </ConversationSwipeContext.Provider>
  );
}

type SwipeableConversationRowProps = {
  rowId: string;
  title: string;
  timeLabel?: string | null;
  awaitingUser?: boolean;
  running?: boolean;
  bgRunning?: boolean;
  unread?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  actions: ReadonlyArray<ConversationSwipeAction>;
  controller?: ConversationSwipeController | null;
  testID?: string;
  /** 可选前景手势组合器（供 Pinned 对话行以 Gesture.Race 与半长按拖拽/菜单互斥共存）。 */
  composeForegroundGesture?: (swipePan: PanGesture) => ComposedGesture | GestureType;
  foregroundBackgroundStyle?: StyleProp<ViewStyle>;
  /** 外部临时禁用横滑（如 Pinned 行正处于浮起/拖拽重排/菜单展开态）。 */
  swipeDisabled?: boolean;
  /** 展开态变化通知（供 Pinned 行在横滑已展开时禁用半长按拖拽与菜单）。 */
  onSwipeOpenChange?: (isOpen: boolean) => void;
  /** 外部实时点击抑制（如 Pinned 拖拽刚结束或菜单刚关闭的防穿透窗口）。 */
  suppressTapExternal?: () => boolean;
  /** 额外无障碍自定义操作（如 Pin 行的「上移」「下移」重排操作）。 */
  extraAccessibilityActions?: ReadonlyArray<AccessibilityActionInfo>;
  onExtraAccessibilityAction?: (actionName: string) => void;
  /** Pin 列表「包含折叠」筛选下用于轻度区分已折叠 Pin 项 */
  collapsed?: boolean;
  /** 对话正处于持久化 deleting 恢复态 */
  deleting?: boolean;
};

export const SwipeableConversationRow = React.memo(function SwipeableConversationRow({
  rowId,
  title,
  timeLabel,
  awaitingUser,
  running,
  bgRunning,
  unread,
  onPress,
  onLongPress,
  actions,
  controller: controllerProp,
  testID,
  composeForegroundGesture,
  foregroundBackgroundStyle,
  swipeDisabled = false,
  onSwipeOpenChange,
  suppressTapExternal,
  extraAccessibilityActions,
  onExtraAccessibilityAction,
  collapsed = false,
  deleting = false,
}: SwipeableConversationRowProps) {
  const ctxController = useContext(ConversationSwipeContext);
  const controller = controllerProp ?? ctxController;
  const { colors, isDark } = useAppTheme();
  const palette = useMemo(() => getSwipeActionPalette(isDark), [isDark]);

  const trayWidth = computeActionTrayWidth(actions.length);
  const translateX = useSharedValue(0);
  const startX = useSharedValue(0);
  const wasOpenAtStart = useSharedValue(false);

  const [isOpen, setIsOpen] = useState(false);
  const isOpenRef = useRef(false);

  const markClosedJs = useCallback(() => {
    isOpenRef.current = false;
    setIsOpen(false);
    onSwipeOpenChange?.(false);
    controller?.notifyRowClosed(rowId);
  }, [controller, onSwipeOpenChange, rowId]);

  const markOpenedJs = useCallback(() => {
    isOpenRef.current = true;
    setIsOpen(true);
    onSwipeOpenChange?.(true);
    controller?.notifyRowOpened(rowId);
  }, [controller, onSwipeOpenChange, rowId]);

  const notifyOpeningJs = useCallback(() => {
    controller?.notifyRowOpening(rowId);
  }, [controller, rowId]);

  const closeAnimated = useCallback(() => {
    isOpenRef.current = false;
    setIsOpen(false);
    onSwipeOpenChange?.(false);
    controller?.notifyRowClosed(rowId);
    translateX.value = withSpring(0, SWIPE_SPRING_CONFIG);
  }, [controller, onSwipeOpenChange, rowId, translateX]);

  // 注册到单列表互斥控制器；卸载或 rowId 变更时立即复位，防止列表复用串态。
  useEffect(() => {
    if (!controller) return undefined;
    return controller.registerRow(rowId, closeAnimated);
  }, [controller, rowId, closeAnimated]);

  const prevRowIdRef = useRef(rowId);
  useEffect(() => {
    if (prevRowIdRef.current !== rowId) {
      prevRowIdRef.current = rowId;
      isOpenRef.current = false;
      setIsOpen(false);
      onSwipeOpenChange?.(false);
      translateX.value = 0;
      startX.value = 0;
    }
  }, [rowId, translateX, startX, onSwipeOpenChange]);

  useEffect(() => {
    if (trayWidth === 0 && isOpenRef.current) {
      closeAnimated();
    }
  }, [trayWidth, closeAnimated]);

  const panGesture = useMemo(() => {
    const enabled = trayWidth > 0 && !swipeDisabled;
    const swipePan = Gesture.Pan()
      .enabled(enabled)
      /* 收起态仅在向左拖超过 10pt 时激活，彻底避免抢占左缘右滑开抽屉；
         展开态允许向右拖超过 10pt 跟手收起。failOffsetY(±10) 保障纵向滚动优先。 */
      .activeOffsetX(isOpen ? [-10, 10] : [-10, 99999])
      .failOffsetY([-10, 10])
      .onStart(() => {
        'worklet';
        startX.value = translateX.value;
        wasOpenAtStart.value = translateX.value < -trayWidth * 0.5;
        runOnJS(notifyOpeningJs)();
      })
      .onUpdate((e) => {
        'worklet';
        translateX.value = computeSwipeTranslation(startX.value, e.translationX, trayWidth);
      })
      .onEnd((e) => {
        'worklet';
        const target = computeSwipeSnapTarget(translateX.value, e.velocityX, trayWidth);
        const opening = target !== 0;
        const clampedV = Math.max(-1800, Math.min(1800, e.velocityX));
        translateX.value = withSpring(target, {
          ...SWIPE_SPRING_CONFIG,
          velocity: clampedV,
        });
        if (opening) {
          if (!wasOpenAtStart.value) {
            runOnJS(triggerSwipeOpenHaptic)();
          }
          runOnJS(markOpenedJs)();
        } else {
          runOnJS(markClosedJs)();
        }
      })
      .onFinalize((_e, success) => {
        'worklet';
        if (success) return;
        const current = translateX.value;
        if (current === 0 || current === -trayWidth) return;
        const shouldOpen = current < -trayWidth * 0.5;
        translateX.value = withSpring(shouldOpen ? -trayWidth : 0, SWIPE_SPRING_CONFIG);
        if (shouldOpen) {
          runOnJS(markOpenedJs)();
        } else {
          runOnJS(markClosedJs)();
        }
      });
    return composeForegroundGesture ? composeForegroundGesture(swipePan) : swipePan;
  }, [
    trayWidth,
    swipeDisabled,
    isOpen,
    translateX,
    startX,
    wasOpenAtStart,
    notifyOpeningJs,
    markOpenedJs,
    markClosedJs,
    composeForegroundGesture,
  ]);

  const revealFeatherWidth = useMemo(() => computeRevealFeatherWidth(trayWidth), [trayWidth]);
  const hasStatusIcon = Boolean(awaitingUser || running || bgRunning || unread);
  const innerRightFadeLayout = useMemo(
    () => computeInnerRightFadeLayout(hasStatusIcon, Boolean(!awaitingUser && running)),
    [hasStatusIcon, awaitingUser, running],
  );
  const outerRevealFadeStops = useMemo(
    () =>
      buildHorizontalEdgeFadeStops(
        colors.chatScreenBackground,
        isDark,
        'solid-to-clear',
        revealFeatherWidth > 0 ? SWIPE_EDGE_REVEAL_OVERLAP / revealFeatherWidth : 0,
      ),
    [colors.chatScreenBackground, isDark, revealFeatherWidth],
  );
  const innerRightFadeStops = useMemo(
    () =>
      buildHorizontalEdgeFadeStops(
        colors.chatScreenBackground,
        isDark,
        'clear-to-solid',
        innerRightFadeLayout.plateauFraction,
      ),
    [colors.chatScreenBackground, isDark, innerRightFadeLayout.plateauFraction],
  );

  const foregroundStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const contentParallaxStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: computeContentParallaxOffset(translateX.value, trayWidth) }],
  }));

  const actionRevealEdgeStyle = useAnimatedStyle(() => {
    if (trayWidth <= 0) {
      return { opacity: 0, transform: [{ translateX: 0 }] };
    }
    const progress = interpolate(-translateX.value, [0, trayWidth], [0, 1], Extrapolation.CLAMP);
    const retract = interpolate(progress, [0.86, 0.99], [0, -8], Extrapolation.CLAMP);
    return {
      opacity: computeSwipeEdgeRevealOpacity(progress),
      transform: [{ translateX: translateX.value + retract }],
    };
  });

  const innerRightFadeStyle = useAnimatedStyle(() => {
    if (trayWidth <= 0) {
      return { opacity: 0 };
    }
    const progress = interpolate(-translateX.value, [0, trayWidth], [0, 1], Extrapolation.CLAMP);
    return {
      opacity: computeSwipeInnerFadeOpacity(progress),
    };
  });

  const pinTrailingIconsToEdge = actions.length > 0;

  const actionsContainerAnimStyle = useAnimatedStyle(() => {
    if (trayWidth <= 0) {
      return { opacity: 0, transform: [{ translateX: 0 }, { scale: 1 }] };
    }
    const progress = interpolate(-translateX.value, [0, trayWidth], [0, 1], Extrapolation.CLAMP);
    return {
      opacity: interpolate(progress, [0, 0.16, 1], [0, 1, 1], Extrapolation.CLAMP),
      transform: [
        { translateX: interpolate(progress, [0, 1], [14, 0], Extrapolation.CLAMP) },
        { scale: interpolate(progress, [0, 1], [0.92, 1], Extrapolation.CLAMP) },
      ],
    };
  });

  const handleContainerTouchStart = useCallback(
    (e: GestureResponderEvent) => {
      if (isOpenRef.current) {
        controller?.markInsideOpenRowTouch(e);
      }
    },
    [controller],
  );

  const suppressRowTap = useCallback(() => {
    if (isOpenRef.current) return true;
    if (suppressTapExternal?.()) return true;
    return controller?.isTapSuppressed(rowId) ?? false;
  }, [controller, rowId, suppressTapExternal]);

  const handleRowPressOverride = useCallback(() => {
    if (isOpenRef.current) {
      closeAnimated();
      return true;
    }
    if (suppressTapExternal?.()) {
      return true;
    }
    if (controller?.hasOpenRow()) {
      controller.closeOpenRow({ suppressTap: true });
      return true;
    }
    if (controller?.isTapSuppressed(rowId)) {
      return true;
    }
    return false;
  }, [closeAnimated, controller, rowId, suppressTapExternal]);

  const handleSafeLongPress = useCallback(() => {
    if (!onLongPress) return;
    if (isOpenRef.current) return;
    if (suppressTapExternal?.()) return;
    if (controller?.isTapSuppressed(rowId)) return;
    onLongPress();
  }, [onLongPress, controller, rowId, suppressTapExternal]);

  const accessibilityActions = useMemo<AccessibilityActionInfo[]>(
    () => [
      ...actions.map((a) => ({ name: a.id, label: a.label })),
      ...(extraAccessibilityActions ?? []),
    ],
    [actions, extraAccessibilityActions],
  );

  const handleAccessibilityAction = useCallback(
    (e: AccessibilityActionEvent) => {
      const actionName = e.nativeEvent.actionName;
      const action = actions.find((a) => a.id === actionName);
      if (action) {
        closeAnimated();
        action.onPress();
        return;
      }
      if (onExtraAccessibilityAction) {
        closeAnimated();
        onExtraAccessibilityAction(actionName);
      }
    },
    [actions, closeAnimated, onExtraAccessibilityAction],
  );

  return (
    <View
      style={[styles.outer, { backgroundColor: colors.chatScreenBackground }]}
      onTouchStart={handleContainerTouchStart}
      testID={testID}
    >
      {/* 右侧操作区：紧贴行右缘，仅在左滑露出时渐显并开放命中 */}
      {actions.length > 0 ? (
        <Animated.View
          style={[styles.actionsTray, actionsContainerAnimStyle]}
          pointerEvents={isOpen ? 'auto' : 'none'}
          accessibilityElementsHidden={!isOpen}
          importantForAccessibility={isOpen ? 'yes' : 'no-hide-descendants'}
        >
          {actions.map((action) => {
            const isStrong = action.tone === 'strong';
            const isUnavailable = Boolean(action.unavailable);
            const bg = isStrong ? palette.strongBg : palette.neutralBg;
            const bgPressed = isStrong ? palette.strongBgPressed : palette.neutralBgPressed;
            const border = isStrong ? palette.strongBorder : palette.neutralBorder;
            const fg = isStrong ? palette.strongFg : palette.neutralFg;
            return (
              <Pressable
                key={action.id}
                testID={testID ? `${testID}-action-${action.id}` : undefined}
                accessibilityRole="button"
                accessibilityLabel={isUnavailable ? `${action.label}（暂不可用）` : action.label}
                accessibilityHint={action.accessibilityHint}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    backgroundColor: pressed ? bgPressed : bg,
                    borderColor: border,
                    opacity: isUnavailable ? 0.48 : 1,
                  },
                ]}
                onPress={() => {
                  closeAnimated();
                  action.onPress();
                }}
              >
                <Ionicons name={action.icon as never} size={17} color={fg} />
                <Text
                  style={[styles.actionLabel, { color: fg }]}
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.2}
                >
                  {action.label}
                </Text>
              </Pressable>
            );
          })}
        </Animated.View>
      ) : null}

      {/* 半划开外缘柔和渐变蒙版：位于操作槽之上、前景之下，含 2pt 实色重叠堵缝；全开/收起时 opacity=0 不留遮罩 */}
      {actions.length > 0 && revealFeatherWidth > 0 ? (
        <Animated.View
          testID={testID ? `${testID}-edge-reveal-fade` : undefined}
          style={[
            styles.edgeRevealFade,
            {
              width: revealFeatherWidth,
              right: -(revealFeatherWidth - SWIPE_EDGE_REVEAL_OVERLAP),
            },
            actionRevealEdgeStyle,
          ]}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <LinearGradient
            colors={outerRevealFadeStops.colors}
            locations={outerRevealFadeStops.locations}
            start={HORIZONTAL_START}
            end={HORIZONTAL_END}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
        </Animated.View>
      ) : null}

      {/* 前景对话行：不透明底色 + overflow:hidden 裁剪右界；文字差速左移，右缘箭头/状态图标固定在前景右缘 1:1 随边缘左移 */}
      <GestureDetector gesture={panGesture}>
        <Animated.View
          testID={testID ? `${testID}-foreground` : undefined}
          style={[
            styles.foreground,
            { backgroundColor: colors.chatScreenBackground },
            foregroundBackgroundStyle,
            foregroundStyle,
          ]}
        >
          <Animated.View style={[styles.foregroundContent, contentParallaxStyle]}>
            <ConversationRow
              title={title}
              timeLabel={timeLabel}
              awaitingUser={awaitingUser}
              running={running}
              bgRunning={bgRunning}
              unread={unread}
              onPress={onPress}
              onLongPress={onLongPress ? handleSafeLongPress : undefined}
              suppressTap={suppressRowTap}
              onRowPressOverride={handleRowPressOverride}
              accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
              onAccessibilityAction={accessibilityActions.length > 0 ? handleAccessibilityAction : undefined}
              pressDelayMs={actions.length > 0 ? SWIPE_ROW_PRESS_DELAY_MS : undefined}
              hideTrailingIcons={pinTrailingIconsToEdge}
              collapsed={collapsed}
              deleting={deleting}
            />
          </Animated.View>
          {/* 前景内右缘淡出带：位于固定右缘图标下方，右侧实色平台衬住图标、左侧 28pt 柔化差速长标题，收起态 opacity=0 */}
          {pinTrailingIconsToEdge ? (
            <Animated.View
              testID={testID ? `${testID}-inner-right-fade` : undefined}
              style={[
                styles.innerRightFade,
                { width: innerRightFadeLayout.totalWidth },
                innerRightFadeStyle,
              ]}
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <LinearGradient
                colors={innerRightFadeStops.colors}
                locations={innerRightFadeStops.locations}
                start={HORIZONTAL_START}
                end={HORIZONTAL_END}
                style={StyleSheet.absoluteFill}
                pointerEvents="none"
              />
            </Animated.View>
          ) : null}
          {/* 右缘箭头与状态图标：直接挂在 foreground 内（不走文字差速），与前景右边界及渐变遮挡边缘保持恒定相对间距、1:1 左移 */}
          {pinTrailingIconsToEdge ? (
            <View
              testID={testID ? `${testID}-trailing-icons` : undefined}
              style={styles.trailingIconsOverlay}
              pointerEvents="none"
            >
              <View style={styles.trailingIconsMainMirror}>
                <View style={styles.trailingIconsTitleMirror}>
                  <Text
                    style={styles.trailingIconsHiddenTitle}
                    numberOfLines={1}
                    accessibilityElementsHidden
                    importantForAccessibility="no"
                  >
                    {' '}
                  </Text>
                  {awaitingUser ? (
                    <InboxAwaitingUserIcon />
                  ) : running ? (
                    <InboxRunSpinner />
                  ) : bgRunning ? (
                    <InboxBgTaskIcon />
                  ) : unread ? (
                    <InboxUnreadCheck />
                  ) : null}
                </View>
                {timeLabel ? (
                  <Text
                    style={styles.trailingIconsHiddenMeta}
                    numberOfLines={1}
                    accessibilityElementsHidden
                    importantForAccessibility="no"
                  >
                    {' '}
                  </Text>
                ) : null}
              </View>
              <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
            </View>
          ) : null}
        </Animated.View>
      </GestureDetector>
    </View>
  );
});

const styles = StyleSheet.create({
  outer: {
    position: 'relative',
    overflow: 'hidden',
  },
  foreground: {
    width: '100%',
    overflow: 'hidden',
  },
  foregroundContent: {
    width: '100%',
  },
  edgeRevealFade: {
    position: 'absolute',
    top: 0,
    bottom: 0,
  },
  innerRightFade: {
    position: 'absolute',
    top: 0,
    bottom: StyleSheet.hairlineWidth,
    right: 0,
  },
  trailingIconsOverlay: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'transparent',
  },
  trailingIconsMainMirror: {
    flex: 1,
    minWidth: 0,
  },
  trailingIconsTitleMirror: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  trailingIconsHiddenTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: LIST_ROW_TITLE_SIZE,
    fontWeight: '400',
    opacity: 0,
  },
  trailingIconsHiddenMeta: {
    fontSize: 12,
    marginTop: 2,
    opacity: 0,
  },
  actionsTray: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: SWIPE_ACTION_GAP,
    paddingLeft: SWIPE_ACTION_LEADING_GAP,
    paddingRight: SWIPE_ACTION_TRAILING_PAD,
    paddingVertical: 5,
  },
  actionBtn: {
    width: SWIPE_ACTION_WIDTH,
    height: '100%',
    minHeight: 44,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingHorizontal: 4,
  },
  actionLabel: {
    fontSize: 11,
    fontWeight: '500',
    letterSpacing: 0.1,
  },
});
