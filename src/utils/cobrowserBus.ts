/**
 * CoBrowser 标签与选中态跨端实时跟随总线（只读接收）。
 *
 * 来源：ConversationContext 的 inbox SSE 收到服务端广播：
 *  - `cobrowser_shared_tabs_changed`: `{ conversation_id }`
 *  - `cobrowser_shared_selection`: `{ conversation_id, selection: { shared_tab_id, revision } }`
 *
 * 与 collabLayoutBus 同款轻量模块级单例，不做 lastDetail 缓存（挂载时直接拉取权威快照），
 * 且订阅者抛错相互隔离，避免影响 inbox SSE 分发循环。
 */

export type CobrowserSharedSelectionEvent = {
  conversationId: string;
  sharedTabId: string;
  revision: number;
};

type TabsChangedListener = (conversationId: string) => void;
type SharedSelectionListener = (event: CobrowserSharedSelectionEvent) => void;

const tabsChangedListeners = new Set<TabsChangedListener>();
const sharedSelectionListeners = new Set<SharedSelectionListener>();

export function notifyCobrowserSharedTabsChanged(conversationId: string): void {
  const cid = String(conversationId || '').trim();
  if (!cid) return;
  tabsChangedListeners.forEach((fn) => {
    try {
      fn(cid);
    } catch {
      /* noop */
    }
  });
}

export function subscribeCobrowserSharedTabsChanged(fn: TabsChangedListener): () => void {
  tabsChangedListeners.add(fn);
  return () => {
    tabsChangedListeners.delete(fn);
  };
}

export function notifyCobrowserSharedSelection(event: CobrowserSharedSelectionEvent): void {
  const cid = String(event.conversationId || '').trim();
  if (!cid) return;
  const normalized: CobrowserSharedSelectionEvent = {
    conversationId: cid,
    sharedTabId: String(event.sharedTabId || '').trim(),
    revision: Math.max(0, Math.floor(Number(event.revision) || 0)),
  };
  sharedSelectionListeners.forEach((fn) => {
    try {
      fn(normalized);
    } catch {
      /* noop */
    }
  });
}

export function subscribeCobrowserSharedSelection(fn: SharedSelectionListener): () => void {
  sharedSelectionListeners.add(fn);
  return () => {
    sharedSelectionListeners.delete(fn);
  };
}
