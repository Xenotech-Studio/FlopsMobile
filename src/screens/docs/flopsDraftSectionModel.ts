import type { FlowDocTreeItem } from '../../api';

export const FLOPS_DRAFTS_SECTION_TITLE = 'Flops草稿区';
export const DRAFT_ROOT_FOLDER_NAME = 'tmp';
export const SESSION_DRAFT_PREFIX = 'session-drafts-';
export const FALLBACK_DRAFT_CONVERSATION_TITLE = '未命名对话';
export const CURRENT_DRAFT_CONVERSATION_TITLE = '当前对话';

export function sanitizeDraftConversationTitle(raw: unknown, sessionId = ''): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (lower.startsWith('[encrypted')) return '';
  if (s === '（加密对话）' || s === '(加密对话)' || s === '子对话 · 待解锁') return '';
  if (s.startsWith(SESSION_DRAFT_PREFIX)) return '';
  if (sessionId) {
    const sid = sessionId.trim();
    if (s === sid || s === `对话 · ${sid.slice(0, 8)}`) return '';
  }
  return s;
}

export type ConversationTitleLookup = Map<string, string> | Record<string, string> | null;

export function buildMobileConversationTitleMap(
  conversations: ReadonlyArray<{
    id?: string | null;
    title?: string | null;
    locked_reason?: string | null;
  }> | null | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(conversations) || conversations.length === 0) return map;
  for (let i = 0; i < conversations.length; i += 1) {
    const item = conversations[i];
    if (!item || item.locked_reason) continue;
    const cid = String(item.id ?? '').trim();
    if (!cid) continue;
    const clean = sanitizeDraftConversationTitle(item.title, cid);
    if (clean) map.set(cid, clean);
  }
  return map;
}

function lookupConversationTitle(
  conversationTitleById: ConversationTitleLookup | undefined,
  sessionId: string,
): string {
  if (!conversationTitleById || !sessionId) return '';
  if (conversationTitleById instanceof Map) {
    const v = conversationTitleById.get(sessionId);
    return typeof v === 'string' ? v.trim() : '';
  }
  const v = conversationTitleById[sessionId];
  return typeof v === 'string' ? v.trim() : '';
}

function disambiguateDraftGroupLabels(groups: MobileDraftGroup[]): void {
  const reserved = new Set(groups.map((g) => g.label));
  const claimed = new Set<string>();
  const nextIdxByBase = new Map<string, number>();
  for (const g of groups) {
    const base = g.label;
    if (!claimed.has(base)) {
      claimed.add(base);
      continue;
    }
    let n = nextIdxByBase.get(base) || 2;
    let candidate = `${base} (${n})`;
    while (claimed.has(candidate) || reserved.has(candidate)) {
      n += 1;
      candidate = `${base} (${n})`;
    }
    nextIdxByBase.set(base, n + 1);
    claimed.add(candidate);
    g.label = candidate;
  }
}

export type MobileDraftSectionMode = 'all' | 'session';

export type MobileDraftPartitionOptions = {
  mode?: MobileDraftSectionMode;
  currentConversationId?: string | null;
  /** 本机已解密的对话标题映射（仅用于本人已解锁/已授权可见分组的友好展示，绝不触发新授权）。 */
  conversationTitleById?: ConversationTitleLookup;
};

export type MobileDraftGroup = {
  sessionId: string;
  folderId: string;
  label: string;
  isCurrent: boolean;
  readOnly: boolean;
  items: FlowDocTreeItem[];
  latestTs: number;
};

export type MobileDraftPartition = {
  mode: MobileDraftSectionMode;
  showSection: boolean;
  mainItems: FlowDocTreeItem[];
  groups: MobileDraftGroup[];
  totalItems: number;
  draftNodeIds: Set<string>;
  protectedContainerIds: Set<string>;
};

function extractSessionDraftId(node: FlowDocTreeItem): string {
  if (!node || node.type !== 'folder') return '';
  const meta = node.meta && typeof node.meta === 'object' ? node.meta : null;
  const ds = meta && typeof meta._draftSection === 'object' && meta._draftSection !== null
    ? (meta._draftSection as Record<string, unknown>)
    : null;
  if (ds?.role === 'session' && typeof ds.sessionId === 'string' && ds.sessionId.trim()) {
    return ds.sessionId.trim();
  }
  const metaSid = typeof meta?.sessionId === 'string' ? meta.sessionId.trim() : '';
  if (meta?.systemRole === 'session_draft_area' && metaSid) return metaSid;
  const rawName = String(node.name ?? '').trim();
  if (rawName.startsWith(SESSION_DRAFT_PREFIX)) {
    const rest = rawName.slice(SESSION_DRAFT_PREFIX.length).trim();
    if (rest) return rest;
  }
  return '';
}

function isDraftRootFolder(
  node: FlowDocTreeItem,
  rootId: string | null,
  childrenByParent: Map<string, FlowDocTreeItem[]>,
): boolean {
  if (!node || node.type !== 'folder') return false;
  if (rootId != null && String(node.parentId ?? '') !== String(rootId)) return false;
  const meta = node.meta && typeof node.meta === 'object' ? node.meta : null;
  const ds = meta && typeof meta._draftSection === 'object' && meta._draftSection !== null
    ? (meta._draftSection as Record<string, unknown>)
    : null;
  if (ds?.role === 'root' || meta?.systemRole === 'session_drafts_root') return true;
  if (String(node.name ?? '').trim() !== DRAFT_ROOT_FOLDER_NAME) return false;
  const kids = childrenByParent.get(String(node.id)) ?? [];
  // 空的普通用户 /tmp 目录（无 systemRole 且无 session-drafts-* 子节点）必须保留在正常目录中
  return kids.some((k) => Boolean(extractSessionDraftId(k)));
}

/**
 * Partition DFS-ordered FlowDocTreeItem[] across both perspectives:
 * - `mode === 'all'` (Docs mode): always shows bottom 「Flops草稿区」 (collapsed by default in UI),
 *   listing all user drafts organized by conversation.
 * - `mode === 'session'` (Chat picker/sidebar):
 *   - If `currentConversationId` is missing/empty: fail-closed, hide ALL drafts (`showSection: false`, `groups: []`),
 *     NEVER fall back to all user drafts.
 *   - Otherwise: show 「Flops草稿区」 ONLY when accessible draft items exist (`totalItems > 0`),
 *     with current conversation first and other authorized conversations marked `readOnly`.
 */
export function partitionMobileDocsDrafts(
  items: FlowDocTreeItem[],
  options?: MobileDraftPartitionOptions,
): MobileDraftPartition {
  const mode: MobileDraftSectionMode = options?.mode === 'session' ? 'session' : 'all';
  const currentCid = String(options?.currentConversationId ?? '').trim();
  const titleLookup = options?.conversationTitleById ?? null;
  const draftNodeIds = new Set<string>();
  const protectedContainerIds = new Set<string>();

  if (!Array.isArray(items) || items.length === 0) {
    return {
      mode,
      showSection: mode === 'all',
      mainItems: [],
      groups: [],
      totalItems: 0,
      draftNodeIds,
      protectedContainerIds,
    };
  }

  const rootNode = items.find((it) => (it.level ?? 0) === 0 || it.parentId == null) ?? null;
  const rootId = rootNode ? String(rootNode.id) : null;

  const childrenByParent = new Map<string, FlowDocTreeItem[]>();
  for (const it of items) {
    const pk = it.parentId == null ? '' : String(it.parentId);
    const list = childrenByParent.get(pk);
    if (list) list.push(it);
    else childrenByParent.set(pk, [it]);
  }

  const hiddenTmpRootIds = new Set<string>();
  const sessionFolderMap = new Map<string, FlowDocTreeItem[]>();

  for (const it of items) {
    if (isDraftRootFolder(it, rootId, childrenByParent)) {
      const nid = String(it.id);
      protectedContainerIds.add(nid);
      const kids = childrenByParent.get(nid) ?? [];
      const meta = it.meta && typeof it.meta === 'object' ? it.meta : null;
      const ds = meta && typeof meta._draftSection === 'object' && meta._draftSection !== null
        ? (meta._draftSection as Record<string, unknown>)
        : null;
      const hasLegacyFormal = Boolean(ds?.hasLegacyFormalChildren) || kids.some((k) => !extractSessionDraftId(k));
      if (!hasLegacyFormal) {
        hiddenTmpRootIds.add(nid);
      }
    }
    const sid = extractSessionDraftId(it);
    if (sid) {
      const nid = String(it.id);
      protectedContainerIds.add(nid);
      const arr = sessionFolderMap.get(sid);
      if (arr) arr.push(it);
      else sessionFolderMap.set(sid, [it]);
    }
  }

  const mainItems: FlowDocTreeItem[] = [];
  const groupItemsBySession = new Map<string, FlowDocTreeItem[]>();
  let activeSession: { sid: string; folderLevel: number } | null = null;

  for (const it of items) {
    const level = it.level ?? 0;
    const nid = String(it.id);

    if (activeSession != null) {
      if (level > activeSession.folderLevel) {
        draftNodeIds.add(nid);
        const relLevel = Math.max(1, level - activeSession.folderLevel);
        const list = groupItemsBySession.get(activeSession.sid);
        const rebased = { ...it, level: relLevel };
        if (list) list.push(rebased);
        else groupItemsBySession.set(activeSession.sid, [rebased]);
        continue;
      }
      activeSession = null;
    }

    if (hiddenTmpRootIds.has(nid)) {
      continue;
    }

    const sid = extractSessionDraftId(it);
    if (sid) {
      draftNodeIds.add(nid);
      activeSession = { sid, folderLevel: level };
      continue;
    }

    mainItems.push(it);
  }

  // Missing conversation context in chat mode: strictly fail-closed and hide ALL drafts!
  if (mode === 'session' && !currentCid) {
    return {
      mode,
      showSection: false,
      mainItems,
      groups: [],
      totalItems: 0,
      draftNodeIds,
      protectedContainerIds,
    };
  }

  const groups: MobileDraftGroup[] = [];
  let totalItems = 0;

  for (const [sessionId, folderNodes] of sessionFolderMap.entries()) {
    const desc = groupItemsBySession.get(sessionId) ?? [];
    if (desc.length === 0) continue;
    totalItems += desc.length;
    const primary = folderNodes[0];
    const meta = primary.meta && typeof primary.meta === 'object' ? primary.meta : null;
    const ds = meta && typeof meta._draftSection === 'object' && meta._draftSection !== null
      ? (meta._draftSection as Record<string, unknown>)
      : null;

    const isCurrent = mode === 'session' && (Boolean(ds?.isCurrent) || sessionId === currentCid);
    const readOnly = mode === 'session'
      ? (typeof ds?.readOnly === 'boolean' ? ds.readOnly : !isCurrent)
      : false;
    const serverTitle = sanitizeDraftConversationTitle(ds?.conversationTitle, sessionId);
    const clientTitle = sanitizeDraftConversationTitle(
      lookupConversationTitle(titleLookup, sessionId),
      sessionId,
    );
    const convTitle = mode === 'session' ? (serverTitle || clientTitle) : (clientTitle || serverTitle);
    const label = convTitle || (isCurrent ? CURRENT_DRAFT_CONVERSATION_TITLE : FALLBACK_DRAFT_CONVERSATION_TITLE);

    let latestTs = primary.updatedAt || primary.createdAt || 0;
    for (const d of desc) {
      const ts = d.updatedAt || d.createdAt || 0;
      if (ts > latestTs) latestTs = ts;
    }
    groups.push({
      sessionId,
      folderId: String(primary.id),
      label,
      isCurrent,
      readOnly,
      items: desc,
      latestTs,
    });
  }

  groups.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.latestTs !== b.latestTs) return b.latestTs - a.latestTs;
    return a.sessionId.localeCompare(b.sessionId);
  });

  disambiguateDraftGroupLabels(groups);

  return {
    mode,
    showSection: mode === 'all' ? true : totalItems > 0,
    mainItems,
    groups,
    totalItems,
    draftNodeIds,
    protectedContainerIds,
  };
}

/**
 * Search filter for Mobile chat FlowDocPickerModal:
 * - Never matches `/tmp` or `session-drafts-*` system containers.
 * - When `mode === 'session'` and `currentConversationId` is empty, excludes ALL draft items
 *   (defense-in-depth fail-closed even if any draft node were present in memory).
 */
export function filterMobilePickerSearchItems(
  items: FlowDocTreeItem[],
  query: string,
  selectableTypes: Set<string>,
  options?: MobileDraftPartitionOptions,
): FlowDocTreeItem[] {
  const q = query.trim().toLowerCase();
  if (!q || !Array.isArray(items) || items.length === 0) return [];
  const partition = partitionMobileDocsDrafts(items, options);
  const blockAllDrafts = partition.mode === 'session' && !partition.showSection;
  return items
    .filter((item) => {
      if (!selectableTypes.has(item.type)) return false;
      const nid = String(item.id);
      if (partition.protectedContainerIds.has(nid)) return false;
      if (blockAllDrafts && partition.draftNodeIds.has(nid)) return false;
      return (item.name?.trim() || item.id).toLowerCase().includes(q);
    })
    .map((item) => ({ ...item, level: 1, children: [] }));
}
