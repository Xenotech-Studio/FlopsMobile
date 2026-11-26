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
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
  type GestureResponderEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import Ionicons from 'react-native-vector-icons/Ionicons';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { useAppTheme } from '../context/ThemeContext';
import { ConversationRow } from './ConversationRow';

export type ConversationSwipeActionTone = 'neutral' | 'strong';

export type ConversationSwipeAction = {
  id: string;
  label: string;
  icon: string;
  tone?: ConversationSwipeActionTone;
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
      strongBg: '#3a3a40',
      strongBgPressed: '#494951',
      strongBorder: 'rgba(255,255,255,0.10)',
      strongFg: '#fafafa',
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

  return useMemo<ConversationSwipeController>(() => {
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
  running?: boolean;
  bgRunning?: boolean;
  unread?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  actions: ReadonlyArray<ConversationSwipeAction>;
  controller?: ConversationSwipeController | null;
  testID?: string;
};

export function SwipeableConversationRow({
  rowId,
  title,
  timeLabel,
  running,
  bgRunning,
  unread,
  onPress,
  onLongPress,
  actions,
  controller: controllerProp,
  testID,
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
    controller?.notifyRowClosed(rowId);
  }, [controller, rowId]);

  const markOpenedJs = useCallback(() => {
    isOpenRef.current = true;
    setIsOpen(true);
    controller?.notifyRowOpened(rowId);
  }, [controller, rowId]);

  const notifyOpeningJs = useCallback(() => {
    controller?.notifyRowOpening(rowId);
  }, [controller, rowId]);

  const closeAnimated = useCallback(() => {
    isOpenRef.current = false;
    setIsOpen(false);
    controller?.notifyRowClosed(rowId);
    translateX.value = withSpring(0, SWIPE_SPRING_CONFIG);
  }, [controller, rowId, translateX]);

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
      translateX.value = 0;
      startX.value = 0;
    }
  }, [rowId, translateX, startX]);

  useEffect(() => {
    if (trayWidth === 0 && isOpenRef.current) {
      closeAnimated();
    }
  }, [trayWidth, closeAnimated]);

  const panGesture = useMemo(() => {
    const enabled = trayWidth > 0;
    return Gesture.Pan()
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
  }, [trayWidth, isOpen, translateX, startX, wasOpenAtStart, notifyOpeningJs, markOpenedJs, markClosedJs]);

  const foregroundStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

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
    return controller?.isTapSuppressed(rowId) ?? false;
  }, [controller, rowId]);

  const handleRowPressOverride = useCallback(() => {
    if (isOpenRef.current) {
      closeAnimated();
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
  }, [closeAnimated, controller, rowId]);

  const handleSafeLongPress = useCallback(() => {
    if (!onLongPress) return;
    if (isOpenRef.current) return;
    if (controller?.isTapSuppressed(rowId)) return;
    onLongPress();
  }, [onLongPress, controller, rowId]);

  const accessibilityActions = useMemo<AccessibilityActionInfo[]>(
    () => actions.map((a) => ({ name: a.id, label: a.label })),
    [actions],
  );

  const handleAccessibilityAction = useCallback(
    (e: AccessibilityActionEvent) => {
      const action = actions.find((a) => a.id === e.nativeEvent.actionName);
      if (!action) return;
      closeAnimated();
      action.onPress();
    },
    [actions, closeAnimated],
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
            const bg = isStrong ? palette.strongBg : palette.neutralBg;
            const bgPressed = isStrong ? palette.strongBgPressed : palette.neutralBgPressed;
            const border = isStrong ? palette.strongBorder : palette.neutralBorder;
            const fg = isStrong ? palette.strongFg : palette.neutralFg;
            return (
              <Pressable
                key={action.id}
                testID={testID ? `${testID}-action-${action.id}` : undefined}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    backgroundColor: pressed ? bgPressed : bg,
                    borderColor: border,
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

      {/* 前景对话行：不透明底色盖住背后操作区，跟手左滑 */}
      <GestureDetector gesture={panGesture}>
        <Animated.View
          style={[
            styles.foreground,
            { backgroundColor: colors.chatScreenBackground },
            foregroundStyle,
          ]}
        >
          <ConversationRow
            title={title}
            timeLabel={timeLabel}
            running={running}
            bgRunning={bgRunning}
            unread={unread}
            onPress={onPress}
            onLongPress={onLongPress ? handleSafeLongPress : undefined}
            suppressTap={suppressRowTap}
            onRowPressOverride={handleRowPressOverride}
            accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
            onAccessibilityAction={accessibilityActions.length > 0 ? handleAccessibilityAction : undefined}
          />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    position: 'relative',
    overflow: 'hidden',
  },
  foreground: {
    width: '100%',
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
