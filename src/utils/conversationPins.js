/** User actions enter a serial queue. HTTP and SSE snapshots share one seq guard.
 * Pending actions are projected over snapshots, so an echo cannot undo a later click.
 * Receiving a snapshot never creates a write. */
export function applyPinOperations(ids, operations) {
  const next = [...ids];
  for (const op of operations) {
    const at = next.indexOf(op.id);
    if (op.op === 'remove') {
      if (at >= 0) next.splice(at, 1);
    } else if (op.op === 'add' || op.op === 'move') {
      if (op.op === 'add' && at >= 0) continue;
      if (op.op === 'move' && (at < 0 || (op.anchor_id && !next.includes(op.anchor_id)))) continue;
      if (op.id === op.anchor_id) continue;
      if (at >= 0) next.splice(at, 1);
      const anchor = next.indexOf(op.anchor_id);
      next.splice(anchor >= 0 ? anchor + (op.after ? 1 : 0) : op.start ? 0 : next.length, 0, op.id);
    }
  }
  return next;
}

export function pinOperationsBetween(previous, next) {
  const operations = previous.filter(id => !next.includes(id)).map(id => ({ op: 'remove', id }));
  let projected = applyPinOperations(previous, operations);
  next.forEach((id, i) => {
    if (projected[i] === id) return;
    const op = { op: projected.includes(id) ? 'move' : 'add', id,
      ...(i ? { anchor_id: next[i - 1], after: true } : { start: true }) };
    operations.push(op);
    projected = applyPinOperations(projected, [op]);
  });
  return operations;
}

/**
 * 为可见 Pin 列表中的单次拖拽/排序生成单条原子 move 操作：
 * 使用相邻可见项作 anchor_id（首位用 after:false、其余用 after:true），
 * 不会覆盖或扰动 Desktop 侧隐藏的 collapsed_ids，也不覆盖并发设备新增的 pin。
 */
export function buildVisiblePinMoveOperation(visibleIds, id, toIndex) {
  if (!Array.isArray(visibleIds) || visibleIds.length <= 1 || !id) return null;
  const fromIndex = visibleIds.indexOf(id);
  if (fromIndex < 0) return null;
  const clampedTo = Math.max(0, Math.min(visibleIds.length - 1, Math.trunc(toIndex)));
  if (fromIndex === clampedTo) return null;
  const remaining = visibleIds.filter(item => item !== id);
  if (remaining.length === 0) return null;
  if (clampedTo === 0) {
    return { op: 'move', id, anchor_id: remaining[0], after: false };
  }
  return { op: 'move', id, anchor_id: remaining[clampedTo - 1], after: true };
}

/** Project collapse intent in queue order, including remove/re-add resetting it. */
export function projectPinState(state, operations) {
  let ids = state.conversation_ids;
  let collapsed = new Set(state.collapsed_ids || []);
  let initialized = Array.isArray(state.collapsed_ids);
  for (const op of operations) {
    ids = applyPinOperations(ids, [op]);
    if (op.op === 'initialize_collapsed' && !initialized) {
      collapsed = new Set(op.collapsed_ids);
      initialized = true;
    } else if (op.op === 'set_collapsed') {
      initialized = true;
      if (op.collapsed && ids.includes(op.id)) collapsed.add(op.id);
      else collapsed.delete(op.id);
    }
    collapsed = new Set([...collapsed].filter(id => ids.includes(id)));
  }
  return { conversation_ids: ids, collapsed_ids: ids.filter(id => collapsed.has(id)), collapse_initialized: initialized };
}

export function createPinSync({ request, onChange, onError, cachedIds = [], cachedCollapsedIds = [] }) {
  let state = { conversation_ids: [...cachedIds], collapsed_ids: [...cachedCollapsedIds], seq: -1 };
  let pending = [];
  let ready = false;
  let sending = false;
  let disposed = false;
  const emit = () => {
    if (disposed) return;
    const projected = projectPinState(state, pending.flat());
    onChange(projected.conversation_ids, state.seq, projected.collapsed_ids, projected.collapse_initialized);
  };
  const receive = frame => {
    if (disposed || !frame || !Number.isSafeInteger(frame.seq) || frame.seq <= state.seq ||
        !Array.isArray(frame.conversation_ids) || !frame.conversation_ids.every(id => typeof id === 'string' && id)) return;
    if ('collapsed_ids' in frame && (!Array.isArray(frame.collapsed_ids) ||
        !frame.collapsed_ids.every(id => typeof id === 'string' && id))) return;
    state = { ...frame, conversation_ids: [...new Set(frame.conversation_ids)] };
    emit();
  };
  const drain = async () => {
    if (!ready || sending || disposed) return;
    sending = true;
    while (pending.length && !disposed) {
      const operations = pending[0];
      try {
        const frame = await request(operations);
        if (disposed) break;
        pending.shift();
        receive(frame);
        emit(); // also removes projection when SSE delivered this seq first
      } catch (error) {
        if (disposed) break;
        pending.shift();
        onError(error);
        // Ambiguous network failure: reconcile from server; never replay a stale move.
        try { receive(await request()); } catch (refreshError) { onError(refreshError); }
        emit();
      }
    }
    sending = false;
  };
  return {
    receive,
    async start(legacyIds = [], legacyCollapsedIds = []) {
      if (cachedIds.length) emit();
      try {
        let frame = await request();
        if (disposed) return;
        if (!frame.initialized && legacyIds.length) {
          frame = await request([{ op: 'initialize', conversation_ids: legacyIds }]);
        }
        if (disposed) return;
        // Only a device with saved collapsed tabs claims migration. Empty mobile state
        // must not consume the desktop's one-time migration opportunity.
        if (!Array.isArray(frame.collapsed_ids) && legacyCollapsedIds.length) {
          frame = await request([{ op: 'initialize_collapsed', collapsed_ids: legacyCollapsedIds }]);
        }
        if (disposed) return;
        receive(frame);
      } catch (error) { if (!disposed) onError(error); }
      if (!disposed) { ready = true; void drain(); }
    },
    mutate(operations) {
      if (disposed || !operations.length) return;
      pending.push(operations);
      emit();
      void drain();
    },
    dispose() { disposed = true; pending = []; },
  };
}
