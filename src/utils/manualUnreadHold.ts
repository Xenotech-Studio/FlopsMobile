export type ManualUnreadHoldMap = Record<string, true>;

export function setManualUnreadHold(prev: ManualUnreadHoldMap, id: string): ManualUnreadHoldMap {
  const key = String(id || '').trim();
  if (!key || prev[key] === true) return prev;
  return { ...prev, [key]: true };
}

export function clearManualUnreadHold(prev: ManualUnreadHoldMap, id: string): ManualUnreadHoldMap {
  const key = String(id || '').trim();
  if (!key || !(key in prev)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

export function applyInboxUnreadToMobileState(params: {
  unreadMap: Record<string, boolean>;
  holdMap: ManualUnreadHoldMap;
  conversationId: string;
  unread: boolean;
  reason?: string;
  activeConversationId: string | null;
}): { unreadMap: Record<string, boolean>; holdMap: ManualUnreadHoldMap } {
  const id = String(params.conversationId || '').trim();
  if (!id) return { unreadMap: params.unreadMap, holdMap: params.holdMap };
  const nextUnread = { ...params.unreadMap };
  let nextHold = params.holdMap;

  if (!params.unread) {
    delete nextUnread[id];
    nextHold = clearManualUnreadHold(nextHold, id);
    return { unreadMap: nextUnread, holdMap: nextHold };
  }

  const isActive = Boolean(params.activeConversationId && id === params.activeConversationId);
  if (params.reason === 'manual') {
    nextUnread[id] = true;
    if (isActive) {
      nextHold = setManualUnreadHold(nextHold, id);
    }
    return { unreadMap: nextUnread, holdMap: nextHold };
  }

  // 非手动（run 结束）未读沿用既有「正看着的对话即已读」守卫；若该活跃会话已被手动保护则保留。
  if (!isActive || nextHold[id]) {
    nextUnread[id] = true;
  } else {
    delete nextUnread[id];
  }
  return { unreadMap: nextUnread, holdMap: nextHold };
}

export function reconcileMobileHoldWithSnapshot(
  prevHold: ManualUnreadHoldMap,
  snapshotUnread: Record<string, boolean>,
  snapshotManualUnread?: Record<string, boolean> | null,
  activeConversationId?: string | null,
): ManualUnreadHoldMap {
  const keys = Object.keys(prevHold);
  let changed = false;
  const next: ManualUnreadHoldMap = {};
  for (const id of keys) {
    if (snapshotUnread[id] === true) {
      next[id] = true;
    } else {
      changed = true;
    }
  }
  const activeId = String(activeConversationId || '').trim();
  if (activeId && snapshotUnread[activeId] === true && snapshotManualUnread?.[activeId] === true) {
    if (next[activeId] !== true) {
      next[activeId] = true;
      changed = true;
    }
  }
  return changed ? next : prevHold;
}

export function reconcileMobileHoldWithConversationRows(
  prevHold: ManualUnreadHoldMap,
  rows: ReadonlyArray<{ id: string; chat_v2_unread?: boolean; chat_v2_unread_manual?: boolean }>,
  activeConversationId: string | null,
): ManualUnreadHoldMap {
  const activeId = String(activeConversationId || '').trim();
  let next = prevHold;
  for (const r of rows) {
    const id = String(r?.id || '').trim();
    if (!id) continue;
    if (!r.chat_v2_unread) {
      next = clearManualUnreadHold(next, id);
    } else if (activeId && id === activeId && r.chat_v2_unread_manual) {
      next = setManualUnreadHold(next, id);
    }
  }
  return next;
}
