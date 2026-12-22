import type { FlowDocTreeItem } from '../../api';

export const FLOPS_DRAFTS_SECTION_TITLE = 'Flops草稿区';
export const DRAFT_ROOT_FOLDER_NAME = 'tmp';
export const SESSION_DRAFT_PREFIX = 'session-drafts-';

export type MobileDraftGroup = {
  sessionId: string;
  folderId: string;
  label: string;
  items: FlowDocTreeItem[];
  latestTs: number;
};

export type MobileDraftPartition = {
  mainItems: FlowDocTreeItem[];
  groups: MobileDraftGroup[];
  totalItems: number;
  draftNodeIds: Set<string>;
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
  if (kids.length === 0) return true;
  return kids.some((k) => Boolean(extractSessionDraftId(k)));
}

/**
 * Partition DFS-ordered FlowDocTreeItem[] into:
 * - `mainItems`: normal user directory (pure `/tmp` draft root and all `session-drafts-*` subtrees removed)
 * - `groups`: conversation-grouped draft items for the bottom collapsible 「Flops草稿区」 section
 */
export function partitionMobileDocsDrafts(items: FlowDocTreeItem[]): MobileDraftPartition {
  const draftNodeIds = new Set<string>();
  if (!Array.isArray(items) || items.length === 0) {
    return { mainItems: [], groups: [], totalItems: 0, draftNodeIds };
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
      const kids = childrenByParent.get(String(it.id)) ?? [];
      const meta = it.meta && typeof it.meta === 'object' ? it.meta : null;
      const ds = meta && typeof meta._draftSection === 'object' && meta._draftSection !== null
        ? (meta._draftSection as Record<string, unknown>)
        : null;
      const hasLegacyFormal = Boolean(ds?.hasLegacyFormalChildren) || kids.some((k) => !extractSessionDraftId(k));
      if (!hasLegacyFormal) {
        hiddenTmpRootIds.add(String(it.id));
      }
    }
    const sid = extractSessionDraftId(it);
    if (sid) {
      const arr = sessionFolderMap.get(sid);
      if (arr) arr.push(it);
      else sessionFolderMap.set(sid, [it]);
    }
  }

  // Walk DFS array: collect each session-drafts-* subtree and exclude pure /tmp & session subtrees from mainItems
  const mainItems: FlowDocTreeItem[] = [];
  const groupItemsBySession = new Map<string, FlowDocTreeItem[]>();
  let activeSession: { sid: string; folderLevel: number } | null = null;

  for (const it of items) {
    const level = it.level ?? 0;
    const nid = String(it.id);

    if (activeSession != null) {
      if (level > activeSession.folderLevel) {
        draftNodeIds.add(nid);
        // Rebase level so direct children of session-drafts-* start at level 1 inside the group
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
    const convTitle = typeof ds?.conversationTitle === 'string' ? ds.conversationTitle.trim() : '';
    const label = convTitle || `对话 · ${sessionId.slice(0, 8)}`;
    let latestTs = primary.updatedAt || primary.createdAt || 0;
    for (const d of desc) {
      const ts = d.updatedAt || d.createdAt || 0;
      if (ts > latestTs) latestTs = ts;
    }
    groups.push({
      sessionId,
      folderId: String(primary.id),
      label,
      items: desc,
      latestTs,
    });
  }

  groups.sort((a, b) => {
    if (a.latestTs !== b.latestTs) return b.latestTs - a.latestTs;
    return a.sessionId.localeCompare(b.sessionId);
  });

  return { mainItems, groups, totalItems, draftNodeIds };
}
