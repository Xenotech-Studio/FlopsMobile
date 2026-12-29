/**
 * CoBrowser 聊天抽屉停稳状态机（纯逻辑、可独立单测）：
 *
 * 目标：
 *  - 拖拽调整聊天抽屉高度及吸附弹簧动画期间，冻结网页视口参考顶沿（`settledTopY`），
 *    避免 WebView 逐帧重排与原生 `obscuredContentInsets` 反复抖动；
 *  - 抽屉落到最终吸附档位停稳后，一次性提交最终精确位置（一次拖拽最多调整一次网页视口；
 *    若拖后松手回弹回原档位，则触发 0 次调整）；
 *  - 抽屉本身、底部渐变遮罩、走马灯胶囊/点点与三浮岛工具栏继续由实时 `sheetTopY` 逐帧动画，不受本状态机阻滞；
 *  - 区分并正确处理：用户手势拖拽、回弹同档/停死档位、连续快速拖拽/中途打断吸附、程序化档位切换、
 *    软键盘升降动画、横竖屏旋转/容器高度变化、过顶溶解关闭、切换会话与组件卸载（过期回调与定时器全部拒绝）。
 */

export const COBROWSER_SHEET_REST_CONFIRM_MS = 140;
export const COBROWSER_SHEET_SNAP_FALLBACK_MS = 900;
export const COBROWSER_SHEET_EPSILON_PT = 0.5;

export type CobrowserSheetSettlePhase = 'idle' | 'dragging' | 'snapping' | 'dismissing';

export type ExpectedSheetVisualTopYInput = {
  collabSideBySide: boolean;
  collabHostHeight: number;
  headerHeight: number;
  bottomInset: number;
  snapHeights: readonly number[];
  detentIndex: number;
  /** 键盘动画偏移量（<= 0，例如 -300 表示键盘 300pt 高）。 */
  kbAnimHeight: number;
};

/**
 * 与 `ChatScreen` 中 `collabSheetVisualTopY` 完全同源的静止位置纯函数：
 * 在任意停稳档位与静止键盘高度下，给出像素级精确的视觉顶沿 y。
 */
export function computeExpectedSheetVisualTopY(
  input: ExpectedSheetVisualTopYInput,
): number | undefined {
  const {
    collabSideBySide,
    collabHostHeight,
    headerHeight,
    bottomInset,
    snapHeights,
    detentIndex,
    kbAnimHeight,
  } = input;
  if (!Number.isFinite(collabHostHeight) || collabHostHeight <= 0) {
    return undefined;
  }
  const safeKbAnim = Number.isFinite(kbAnimHeight) ? kbAnimHeight : 0;
  if (collabSideBySide) {
    const safeBottom = Number.isFinite(bottomInset) ? Math.max(0, bottomInset) : 0;
    return Math.max(0, collabHostHeight + safeKbAnim - safeBottom);
  }
  if (!snapHeights.length) return undefined;
  const clampedIdx = Math.max(0, Math.min(snapHeights.length - 1, Math.round(detentIndex)));
  const detentHeight = snapHeights[clampedIdx] ?? snapHeights[snapHeights.length - 1] ?? 0;
  const safeHeader = Number.isFinite(headerHeight) ? Math.max(0, headerHeight) : 0;
  const detentTopY = Math.max(safeHeader, collabHostHeight - detentHeight);
  const kb = Math.max(0, -safeKbAnim);
  const kbShift = Math.min(kb, Math.max(0, detentTopY - safeHeader));
  return detentTopY - kbShift;
}

export type CobrowserSheetSettleCallbacks = {
  /** 当停稳位置发生有效变更（>= 0.5pt）或初始化/重置时触发，每次拖拽最多触发一次。 */
  onCommit: (nextSettledTopY: number | undefined) => void;
  /** 通知 UI 线程是否需要临时监听位置静止（仅在松手后等待同档回弹/停死档位确认期间为 true，其余全为 false）。 */
  onRestWatchChange?: (watching: boolean) => void;
  /** 读取当前最新视觉顶沿（供兜底定时器或键盘停稳时拉取最新实时值）。 */
  readLiveVisualTopY: () => number | undefined;
  /** 可注入定时器，便于单测确定性推进时间。 */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  restConfirmMs?: number;
  snapFallbackMs?: number;
};

export type CobrowserSheetSettleController = {
  /** 读取当前已提交的停稳顶沿与内部阶段（便于调试与测试断言）。 */
  getState: () => {
    phase: CobrowserSheetSettlePhase;
    settledTopY: number | undefined;
    keyboardAnimating: boolean;
    snappingToDifferentDetent: boolean;
    gen: number;
    disposed: boolean;
  };
  /** 首次测量、旋转、容器尺寸变化时同步停稳位置；`force=true`（如旋转/横竖屏切换）会立即结束旧拖拽态并同步。 */
  syncInitialOrLayout: (nextTopY: number | undefined, opts?: { force?: boolean }) => void;
  /** 手指开始拖拽抽屉把手：递增代次、清理旧定时器并冻结网页视口。 */
  onDragStart: () => void;
  /** 手指过顶松手触发关闭协同模式：溶解期间不再触发网页重排。 */
  onDragDismissCommit: () => void;
  /** 手指松手或手势被系统取消（未关闭协同模式）：进入待停稳阶段，等待 onAnimate/onChange 或位置静止确认。 */
  onDragEnd: (releaseLiveTopY?: number) => void;
  /** BottomSheet 开始吸附动画（含拖拽松手后吸附与程序化 snapToIndex）：保持冻结直至 onChange 停稳。 */
  onAnimateStart: (fromIndex: number, toIndex: number) => void;
  /** BottomSheet 动画真正结束并落定到目标档位（由 gorhom animateToPositionCompleted(true) 触发）：一次提交最终位置。 */
  onChangeSettled: (index: number, exactSettledTopY: number | undefined) => void;
  /** 仅在 rest-watch 期间采样实时位置：若仍在回弹移动则重置静止计时器。 */
  onLivePositionSample: (liveTopY: number) => void;
  /** 软键盘动画状态更新：动画期间冻结，停稳（open/closed）且抽屉空闲时一次提交最终位置。 */
  onKeyboardMotion: (animating: boolean, settledVisualTopY?: number) => void;
  /** 切换会话、收起/重开工作区时重置全部在途状态，阻断旧会话过期定时器和回调。 */
  onReset: (nextTopY: number | undefined) => void;
  /** 组件卸载时彻底清理并永久屏蔽晚到回调。 */
  dispose: () => void;
};

export function createCobrowserSheetSettleController(
  callbacks: CobrowserSheetSettleCallbacks,
): CobrowserSheetSettleController {
  const setTimer = callbacks.setTimeoutFn ?? setTimeout;
  const clearTimer = callbacks.clearTimeoutFn ?? clearTimeout;
  const restConfirmMs = callbacks.restConfirmMs ?? COBROWSER_SHEET_REST_CONFIRM_MS;
  const snapFallbackMs = callbacks.snapFallbackMs ?? COBROWSER_SHEET_SNAP_FALLBACK_MS;

  let disposed = false;
  let gen = 0;
  let phase: CobrowserSheetSettlePhase = 'idle';
  let snappingToDifferentDetent = false;
  let keyboardAnimating = false;
  let settledTopY: number | undefined;
  let restWatching = false;
  let lastObservedTopY: number | undefined;
  let restTimer: ReturnType<typeof setTimeout> | null = null;
  let snapFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const setRestWatch = (next: boolean) => {
    if (restWatching === next) return;
    restWatching = next;
    callbacks.onRestWatchChange?.(next);
  };

  const clearTimers = () => {
    if (restTimer !== null) {
      clearTimer(restTimer);
      restTimer = null;
    }
    if (snapFallbackTimer !== null) {
      clearTimer(snapFallbackTimer);
      snapFallbackTimer = null;
    }
  };

  const commitIfChanged = (nextTopY: number | undefined, allowUndefined = false) => {
    if (disposed) return;
    if (nextTopY === undefined) {
      if (allowUndefined && settledTopY !== undefined) {
        settledTopY = undefined;
        callbacks.onCommit(undefined);
      }
      return;
    }
    if (!Number.isFinite(nextTopY)) return;
    const rounded = Math.round(nextTopY * 2) / 2;
    if (settledTopY !== undefined && Math.abs(rounded - settledTopY) < COBROWSER_SHEET_EPSILON_PT) {
      return;
    }
    settledTopY = rounded;
    callbacks.onCommit(rounded);
  };

  const scheduleRestCheck = (capturedGen: number) => {
    if (restTimer !== null) {
      clearTimer(restTimer);
      restTimer = null;
    }
    restTimer = setTimer(() => {
      restTimer = null;
      if (disposed || gen !== capturedGen || phase !== 'snapping' || snappingToDifferentDetent) {
        return;
      }
      setRestWatch(false);
      phase = 'idle';
      if (keyboardAnimating) {
        return;
      }
      const latest = callbacks.readLiveVisualTopY();
      const target =
        typeof latest === 'number' && Number.isFinite(latest) ? latest : lastObservedTopY;
      commitIfChanged(target);
    }, restConfirmMs);
  };

  return {
    getState: () => ({
      phase,
      settledTopY,
      keyboardAnimating,
      snappingToDifferentDetent,
      gen,
      disposed,
    }),

    syncInitialOrLayout: (nextTopY, opts) => {
      if (disposed) return;
      const force = Boolean(opts?.force);
      if (!force) {
        // 非强制同步仅用于首次初始化（settledTopY === undefined）；
        // 已停稳后绝不凭旧档位覆盖实际停稳位置（如 finalize 取消停在非档位 530 或停死他档）。
        if (settledTopY !== undefined || phase !== 'idle' || keyboardAnimating) {
          return;
        }
        commitIfChanged(nextTopY, false);
        return;
      }
      gen += 1;
      clearTimers();
      setRestWatch(false);
      phase = 'idle';
      snappingToDifferentDetent = false;
      commitIfChanged(nextTopY, true);
    },

    onDragStart: () => {
      if (disposed) return;
      gen += 1;
      clearTimers();
      setRestWatch(false);
      phase = 'dragging';
      snappingToDifferentDetent = false;
      lastObservedTopY = undefined;
    },

    onDragDismissCommit: () => {
      if (disposed) return;
      gen += 1;
      clearTimers();
      setRestWatch(false);
      phase = 'dismissing';
      snappingToDifferentDetent = false;
    },

    onDragEnd: (releaseLiveTopY) => {
      if (disposed) return;
      // 若已被 onAnimateStart 接管、处于关闭溶解态或并非拖拽态（例如 finalize 重复回调），忽略
      if (phase !== 'dragging') return;
      phase = 'snapping';
      snappingToDifferentDetent = false;
      lastObservedTopY =
        typeof releaseLiveTopY === 'number' && Number.isFinite(releaseLiveTopY)
          ? releaseLiveTopY
          : callbacks.readLiveVisualTopY();
      setRestWatch(true);
      scheduleRestCheck(gen);
    },

    onAnimateStart: (fromIndex, toIndex) => {
      if (disposed || phase === 'dismissing') return;
      gen += 1;
      clearTimers();
      setRestWatch(false);
      phase = 'snapping';
      snappingToDifferentDetent = toIndex >= 0 && toIndex !== fromIndex;
      const capturedGen = gen;
      if (snappingToDifferentDetent) {
        // 正常由 gorhom animateToPositionCompleted(true) -> onChange 精确收口；
        // 仅作极端异常下的安全兜底，且必须校验代次未变、未再被拖起。
        snapFallbackTimer = setTimer(() => {
          snapFallbackTimer = null;
          if (disposed || gen !== capturedGen || phase !== 'snapping') return;
          snappingToDifferentDetent = false;
          phase = 'idle';
          if (keyboardAnimating) return;
          commitIfChanged(callbacks.readLiveVisualTopY());
        }, snapFallbackMs);
      } else {
        lastObservedTopY = callbacks.readLiveVisualTopY();
        setRestWatch(true);
        scheduleRestCheck(capturedGen);
      }
    },

    onChangeSettled: (_index, exactSettledTopY) => {
      if (disposed || phase === 'dismissing' || phase === 'dragging') return;
      clearTimers();
      setRestWatch(false);
      snappingToDifferentDetent = false;
      phase = 'idle';
      if (keyboardAnimating) {
        // 键盘仍在升降动画中：等待键盘停稳后合并为一次视口同步
        return;
      }
      commitIfChanged(exactSettledTopY);
    },

    onLivePositionSample: (liveTopY) => {
      if (
        disposed ||
        phase !== 'snapping' ||
        snappingToDifferentDetent ||
        !restWatching ||
        !Number.isFinite(liveTopY)
      ) {
        return;
      }
      if (
        lastObservedTopY === undefined ||
        Math.abs(liveTopY - lastObservedTopY) >= COBROWSER_SHEET_EPSILON_PT
      ) {
        lastObservedTopY = liveTopY;
        scheduleRestCheck(gen);
      }
    },

    onKeyboardMotion: (animating, settledVisualTopY) => {
      if (disposed) return;
      keyboardAnimating = animating;
      if (animating) {
        // 键盘升降动画中冻结视口，不逐帧重排
        return;
      }
      if (phase === 'idle') {
        const target =
          typeof settledVisualTopY === 'number' && Number.isFinite(settledVisualTopY)
            ? settledVisualTopY
            : callbacks.readLiveVisualTopY();
        commitIfChanged(target);
      }
    },

    onReset: (nextTopY) => {
      if (disposed) return;
      gen += 1;
      clearTimers();
      setRestWatch(false);
      phase = 'idle';
      snappingToDifferentDetent = false;
      keyboardAnimating = false;
      lastObservedTopY = undefined;
      commitIfChanged(nextTopY, true);
    },

    dispose: () => {
      disposed = true;
      gen += 1;
      clearTimers();
      setRestWatch(false);
    },
  };
}
