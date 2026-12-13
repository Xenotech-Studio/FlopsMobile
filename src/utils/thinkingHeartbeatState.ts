/**
 * Per-round LLM thinking heartbeat state machine (1:1 mirror of
 * `flops-chat-ui/utils/thinkingHeartbeatState.js`).
 */

export const THINKING_HEARTBEAT_DELAY_MS = 1000;
export const DEFAULT_THINKING_HEARTBEAT_TEXT = 'Thinking ...';

export type ThinkingHeartbeatEventPayload = {
  type?: string;
  content?: unknown;
  text?: unknown;
  name?: unknown;
  id?: unknown;
  arguments_delta?: unknown;
  elapsed_ms?: unknown;
  done?: unknown;
  error?: unknown;
  llm_call?: {
    run_id?: unknown;
    request_id?: unknown;
    step?: unknown;
    attempt?: unknown;
  } | null;
};

export type ThinkingHeartbeatSnapshot = {
  waiting: boolean;
  visible: boolean;
  text: string | null;
  callKey: string | null;
  disposed: boolean;
};

export type ThinkingHeartbeatController = {
  beginRun: (opts?: { resume?: boolean }) => void;
  onEvent: (payload: ThinkingHeartbeatEventPayload | null | undefined, meta?: { replayed?: boolean }) => void;
  reset: () => void;
  dispose: () => void;
  getSnapshot: () => ThinkingHeartbeatSnapshot;
};

export function extractThinkingHeartbeatCallKey(
  payload: ThinkingHeartbeatEventPayload | null | undefined,
): string | null {
  const id = payload && typeof payload === 'object' ? payload.llm_call : null;
  if (
    id &&
    typeof id === 'object' &&
    typeof id.run_id === 'string' &&
    id.run_id &&
    typeof id.request_id === 'string' &&
    id.request_id
  ) {
    return `${id.run_id}:${id.request_id}`;
  }
  return null;
}

export function isValidThinkingOutputEvent(
  payload: ThinkingHeartbeatEventPayload | null | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const type = payload.type;
  if (type === 'thinking_delta') {
    return typeof payload.content === 'string' && payload.content.length > 0;
  }
  if (!type) {
    if (payload.done === true || payload.error) return false;
    return typeof payload.content === 'string' && payload.content.length > 0;
  }
  if (type === 'tool_call_start') {
    return Boolean(
      (typeof payload.name === 'string' && payload.name.length > 0) ||
      (typeof payload.id === 'string' && payload.id.length > 0),
    );
  }
  if (type === 'tool_call_delta') {
    return typeof payload.arguments_delta === 'string' && payload.arguments_delta.length > 0;
  }
  if (type === 'tool_call_ready' || type === 'tool_start') {
    return true;
  }
  return false;
}

export function createThinkingHeartbeatController(options: {
  delayMs?: number;
  fallbackText?: string;
  onChange?: (text: string | null) => void;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
} = {}): ThinkingHeartbeatController {
  const {
    delayMs = THINKING_HEARTBEAT_DELAY_MS,
    fallbackText = DEFAULT_THINKING_HEARTBEAT_TEXT,
    onChange,
    setTimer = (cb, ms) => setTimeout(cb, ms),
    clearTimer = (id) => clearTimeout(id),
  } = options;

  const thresholdMs =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? delayMs
      : THINKING_HEARTBEAT_DELAY_MS;

  let disposed = false;
  let waiting = false;
  let visible = false;
  let callKey: string | null = null;
  let hasOutputInCurrentRound = false;
  const closedCalls = new Set<string>();
  let latestText = fallbackText;
  let emittedText: string | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const emit = (nextText: string | null) => {
    const normalized = typeof nextText === 'string' && nextText.length > 0 ? nextText : null;
    if (normalized === emittedText) return;
    emittedText = normalized;
    onChange?.(normalized);
  };

  const cancelTimer = () => {
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const armTimer = (remainingMs: number) => {
    cancelTimer();
    if (disposed || !waiting || visible) return;
    if (remainingMs <= 0) {
      visible = true;
      emit(latestText);
      return;
    }
    timerId = setTimer(() => {
      timerId = null;
      if (disposed || !waiting) return;
      visible = true;
      emit(latestText);
    }, remainingMs);
  };

  const clearWaiting = () => {
    cancelTimer();
    waiting = false;
    visible = false;
    emit(null);
  };

  const beginRun = ({ resume = false }: { resume?: boolean } = {}) => {
    if (disposed) return;
    cancelTimer();
    closedCalls.clear();
    callKey = null;
    hasOutputInCurrentRound = false;
    latestText = fallbackText;
    visible = false;
    emit(null);
    if (!resume) {
      waiting = true;
      armTimer(thresholdMs);
    } else {
      waiting = false;
    }
  };

  const onEvent = (
    payload: ThinkingHeartbeatEventPayload | null | undefined,
    meta: { replayed?: boolean } = {},
  ) => {
    if (disposed || !payload || typeof payload !== 'object') return;
    const replayed = Boolean(meta?.replayed);
    const type = payload.type;
    const frameCallKey = extractThinkingHeartbeatCallKey(payload);

    if (
      payload.error ||
      payload.done === true ||
      type === 'error' ||
      type === 'cancelled' ||
      type === 'suspended_awaiting_user' ||
      type === 'v2_reload_pending'
    ) {
      if (frameCallKey) closedCalls.add(frameCallKey);
      if (callKey) closedCalls.add(callKey);
      clearWaiting();
      return;
    }

    if (type === 'send_queue_trigger') {
      cancelTimer();
      closedCalls.clear();
      callKey = null;
      hasOutputInCurrentRound = false;
      latestText = fallbackText;
      visible = false;
      emit(null);
      if (!replayed) {
        waiting = true;
        armTimer(thresholdMs);
      } else {
        waiting = false;
      }
      return;
    }

    if (type === 'llm_retrying' || type === 'v2_step_rollback' || type === 'llm_attempt_reset') {
      if (frameCallKey) closedCalls.add(frameCallKey);
      if (callKey) closedCalls.add(callKey);
      callKey = null;
      hasOutputInCurrentRound = false;
      latestText = fallbackText;
      clearWaiting();
      return;
    }

    if (type === 'llm_call_end' || type === 'step_complete') {
      if (frameCallKey) closedCalls.add(frameCallKey);
      if (callKey && (!frameCallKey || frameCallKey === callKey)) {
        closedCalls.add(callKey);
      }
      if (type === 'step_complete') {
        callKey = null;
        hasOutputInCurrentRound = false;
      }
      clearWaiting();
      return;
    }

    if (type === 'llm_call_start') {
      if (frameCallKey && callKey && frameCallKey !== callKey) {
        closedCalls.add(callKey);
      }
      if (replayed) {
        callKey = frameCallKey;
        hasOutputInCurrentRound = false;
        return;
      }
      if (frameCallKey && closedCalls.has(frameCallKey)) {
        return;
      }
      if (callKey === null && waiting && !hasOutputInCurrentRound) {
        callKey = frameCallKey;
        return;
      }
      callKey = frameCallKey;
      hasOutputInCurrentRound = false;
      latestText = fallbackText;
      waiting = true;
      visible = false;
      emit(null);
      armTimer(thresholdMs);
      return;
    }

    if (type === 'prefill_progress') {
      if (replayed) return;
      const text =
        typeof payload.text === 'string' && payload.text.trim().length > 0
          ? payload.text
          : fallbackText;

      if (frameCallKey) {
        if (closedCalls.has(frameCallKey)) return;
        if (callKey && frameCallKey !== callKey) {
          if (!closedCalls.has(callKey) && waiting) return;
          callKey = frameCallKey;
          hasOutputInCurrentRound = false;
        } else if (!callKey) {
          callKey = frameCallKey;
        }
      } else if (hasOutputInCurrentRound) {
        return;
      }

      latestText = text;
      const elapsedMs =
        typeof payload.elapsed_ms === 'number' &&
        Number.isFinite(payload.elapsed_ms) &&
        payload.elapsed_ms >= 0
          ? payload.elapsed_ms
          : null;

      if (!waiting) {
        waiting = true;
        visible = false;
      }

      if (visible) {
        emit(latestText);
        return;
      }

      if (elapsedMs !== null) {
        const remaining = thresholdMs - elapsedMs;
        if (remaining <= 0) {
          cancelTimer();
          visible = true;
          emit(latestText);
          return;
        }
        if (timerId == null) {
          armTimer(remaining);
        }
      } else if (timerId == null) {
        armTimer(thresholdMs);
      }
      return;
    }

    if (isValidThinkingOutputEvent(payload)) {
      hasOutputInCurrentRound = true;
      if (frameCallKey) closedCalls.add(frameCallKey);
      if (callKey) closedCalls.add(callKey);
      clearWaiting();
    }
  };

  const reset = () => {
    cancelTimer();
    waiting = false;
    visible = false;
    callKey = null;
    hasOutputInCurrentRound = false;
    closedCalls.clear();
    latestText = fallbackText;
    emit(null);
  };

  const dispose = () => {
    cancelTimer();
    disposed = true;
    waiting = false;
    visible = false;
    emit(null);
  };

  const getSnapshot = (): ThinkingHeartbeatSnapshot => ({
    waiting,
    visible,
    text: visible ? latestText : null,
    callKey,
    disposed,
  });

  return {
    beginRun,
    onEvent,
    reset,
    dispose,
    getSnapshot,
  };
}
