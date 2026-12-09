/**
 * 对话列表长按菜单与横滑操作共享纯逻辑（TodayScreen / ProjectScreen / 单测共用）。
 *
 * 重点约束：
 *  1. Pin 三态严格区分：'pinned'（Pin 区可见）/ 'collapsed'（已 Pin 但折叠，从 Pin 区隐藏仍在普通列表）/ 'unpinned'。
 *  2. 项目归属状态严格区分「未分配项目」「已分配项目」「加载中…」「加载失败」「未知项目」，
 *     绝不把元数据缺失、项目列表加载中/失败或孤立项目 ID 冒充成「未分配项目」。
 *  3. 归档使用账号级服务端状态。旧服务端保持明确的不可用提示。
 */
import type { ConversationSwipeAction } from './SwipeableConversationRow';

export type ConversationPinState = 'pinned' | 'collapsed' | 'unpinned';

export type PinListFilterMode = 'normal' | 'include_collapsed';

export const PIN_LIST_FILTER_LABELS: Record<PinListFilterMode, string> = {
  normal: '正常显示',
  include_collapsed: '包含折叠',
};

/**
 * 纯展示层筛选 Pin 列表：
 *  - 'normal'（正常显示）：仅展示未折叠 Pin；
 *  - 'include_collapsed'（包含折叠）：按原 Pin 顺序展示正常与已折叠 Pin。
 * 绝不修改 pinIds / collapsedPinIds 或其顺序。
 */
export function selectPinnedConversations<T extends { id: string }>(
  allPinnedConversations: ReadonlyArray<T>,
  collapsedPinIds: ReadonlyArray<string>,
  mode: PinListFilterMode,
): T[] {
  if (mode === 'include_collapsed') {
    return [...allPinnedConversations];
  }
  if (collapsedPinIds.length === 0) {
    return [...allPinnedConversations];
  }
  const collapsedSet = new Set(collapsedPinIds);
  return allPinnedConversations.filter((c) => !collapsedSet.has(c.id));
}

export type ProjectAssignmentStatus =
  | { kind: 'assigned'; projectId: string; label: string }
  | { kind: 'unassigned'; label: '未分配项目' }
  | { kind: 'loading'; label: '加载中…' }
  | { kind: 'error'; label: '加载失败'; errorMessage: string }
  | { kind: 'unknown'; projectId: string; label: '未知项目' };

export const ARCHIVE_UNAVAILABLE_TITLE = '归档暂不可用';
export const ARCHIVE_UNAVAILABLE_MESSAGE =
  '后端尚未提供跨端对话归档接口，当前暂不支持归档，对话状态不会被修改。';

export const CHAT_WEB_ORIGIN = 'https://flops.xenotech.studio';

/** 组装与 Desktop/Web 一致的对话引用链接（只含稳定对话 ID，不含密钥或明文）。 */
export function buildConversationReferenceUrl(conversationId: string): string {
  const cid = String(conversationId || '').trim();
  if (!cid) throw new Error('对话缺少 ID');
  return `${CHAT_WEB_ORIGIN}/c/${encodeURIComponent(cid)}`;
}

export function getConversationPinState(
  id: string,
  pinIds: ReadonlyArray<string>,
  collapsedPinIds: ReadonlyArray<string>,
): ConversationPinState {
  if (!id || !pinIds.includes(id)) return 'unpinned';
  return collapsedPinIds.includes(id) ? 'collapsed' : 'pinned';
}

export function normalizeProjectId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 解析「移动到项目」行右侧灰字展示状态。
 * 只有当会话本身已具备归属元数据（hasPlacementMeta=true）且 flowtask_project_id 明确为 null/空时，
 * 才返回 'unassigned'（「未分配项目」）；任何加载中/失败/未命中都必须如实呈现，不得冒充未分配。
 */
export function resolveConversationProjectStatus(params: {
  hasPlacementMeta: boolean;
  metaLoading?: boolean;
  metaError?: string | null;
  projectId: string | null | undefined;
  projects: ReadonlyArray<{ id: string; name?: string | null }>;
  isLoadingProjects: boolean;
  projectsEverLoaded: boolean;
  projectsError: string | null;
}): ProjectAssignmentStatus {
  const {
    hasPlacementMeta,
    metaLoading = false,
    metaError = null,
    projectId,
    projects,
    isLoadingProjects,
    projectsEverLoaded,
    projectsError,
  } = params;

  if (!hasPlacementMeta) {
    if (metaError && !metaLoading) {
      return { kind: 'error', label: '加载失败', errorMessage: metaError };
    }
    return { kind: 'loading', label: '加载中…' };
  }

  const normPid = normalizeProjectId(projectId);
  if (!normPid) {
    return { kind: 'unassigned', label: '未分配项目' };
  }

  const matched = projects.find((p) => String(p.id) === normPid);
  if (matched) {
    const displayName =
      typeof matched.name === 'string' && matched.name.trim() ? matched.name.trim() : normPid;
    return { kind: 'assigned', projectId: normPid, label: displayName };
  }

  if (isLoadingProjects || (!projectsEverLoaded && !projectsError)) {
    return { kind: 'loading', label: '加载中…' };
  }

  if (projectsError) {
    return { kind: 'error', label: '加载失败', errorMessage: projectsError };
  }

  return { kind: 'unknown', projectId: normPid, label: '未知项目' };
}

type ReadSwipeHandlers = {
  unread: boolean;
  onToggleUnread: () => void;
};

function buildReadSwipeAction({ unread, onToggleUnread }: ReadSwipeHandlers): ConversationSwipeAction {
  return {
    id: unread ? 'mark-read' : 'mark-unread',
    label: unread ? '标为已读' : '标为未读',
    icon: unread ? 'mail-open-outline' : 'mail-unread-outline',
    tone: 'neutral',
    onPress: onToggleUnread,
  };
}

export function buildPinnedSwipeActions(params: ReadSwipeHandlers & {
  pinState: ConversationPinState;
  onCollapse: () => void;
}): ConversationSwipeAction[] {
  const isCollapsed = params.pinState === 'collapsed';
  return [
    buildReadSwipeAction(params),
    {
      id: 'collapse',
      label: '折叠',
      icon: 'eye-off-outline',
      tone: 'neutral',
      unavailable: isCollapsed,
      accessibilityHint: isCollapsed ? '已折叠，可通过长按菜单展开' : undefined,
      onPress: params.onCollapse,
    },
  ];
}

export function buildNormalSwipeActions(params: ReadSwipeHandlers & {
  onArchive?: () => void;
  onArchiveUnavailable: () => void;
}): ConversationSwipeAction[] {
  return [
    buildReadSwipeAction(params),
    {
      id: 'archive',
      label: '归档',
      icon: 'archive-outline',
      tone: 'neutral',
      unavailable: !params.onArchive,
      accessibilityHint: params.onArchive ? undefined : '跨端归档接口尚未落地，暂不可用',
      onPress: params.onArchive ?? params.onArchiveUnavailable,
    },
  ];
}
