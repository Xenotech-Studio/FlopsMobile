/**
 * 今日页与项目页共用的对话列表长按菜单 + 横滑动作控制器。
 *
 * 统一封装：
 *  - Pinned 横滑（折叠 neutral / 取消 Pin strong）与普通列表横滑（Pin / 归档）
 *  - Pinned 与普通对话共用同一长按菜单功能集合（重命名 / 移动到项目二级菜单 / 复制引用 / 查看对话信息 / Pin·折叠·取消Pin / 归档 / 删除确认）
 *  - 项目归属真实状态解析（绝不把加载中/失败/未知项目冒充成「未分配项目」）
 *  - 加密重命名（自动附 k_conv_wire，未解锁子对话前置提示）与删除确认（保留 409 等服务端错误提示）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  deleteConversation,
  getConversationMeta,
  placeConversation,
  setConversationTitle,
  type ConversationListItem,
} from '../api';
import {
  ARCHIVE_UNAVAILABLE_MESSAGE,
  ARCHIVE_UNAVAILABLE_TITLE,
  buildConversationReferenceUrl,
  buildNormalSwipeActions,
  buildPinnedSwipeActions,
  getConversationPinState,
  normalizeProjectId,
  resolveConversationProjectStatus,
} from '../components/conversationMenuHelpers';
import type { PinnedConversationItemData } from '../components/PinnedConversationsSection';
import type { ConversationSwipeController } from '../components/SwipeableConversationRow';
import {
  useAwaitingUserConvMap,
  useBgTaskRunningConvMap,
  useConversationActions,
  useConversationArchiveState,
  useConversations,
  usePinnedConversations,
  useRunningConvMap,
  useUnreadConvMap,
} from '../context/ConversationContext';
import { useSession } from '../context/SessionContext';
import { useTask } from '../context/TaskContext';

type HydratedMeta = {
  flowtask_project_id: string | null;
  flowtask_folder_id: string | null;
  encrypted?: boolean;
  bound_agent_id?: string | null;
  agent_display_name?: string | null;
  message_count?: number;
};

type UseConversationListMenuOptions = {
  swipeController: ConversationSwipeController;
  onOpenConversation: (conv: ConversationListItem) => void;
  formatTimeLabel: (updatedAt?: string) => string | null;
  /** 额外本地对话集合（如项目页 projectConvs 或今日页搜索结果），供 liveItem 解析复用 */
  extraConversations?: ReadonlyArray<ConversationListItem>;
};

function hasOwnPlacementField(item: ConversationListItem | null | undefined): boolean {
  if (!item) return false;
  return Object.prototype.hasOwnProperty.call(item, 'flowtask_project_id');
}

export function useConversationListMenu({
  swipeController,
  onOpenConversation,
  formatTimeLabel,
  extraConversations,
}: UseConversationListMenuOptions) {
  const { session } = useSession();
  const convList = useConversations();
  const { archiveSupported, setArchived } = useConversationArchiveState();
  const runningMap = useRunningConvMap();
  const bgRunningMap = useBgTaskRunningConvMap();
  const unreadMap = useUnreadConvMap();
  const awaitingUserMap = useAwaitingUserConvMap();
  const {
    pinnedConversations,
    allPinnedConversations,
    pinIds,
    collapsedPinIds,
    pinConversation,
    collapsePinnedConversation,
    unpinConversation,
    reorderPinnedConversation,
  } = usePinnedConversations();
  const {
    refreshConversations,
    removeConversationOptimistic,
    updateConversationTitleOptimistic,
    updateConversationPlacementOptimistic,
    setConversationUnreadState,
  } = useConversationActions();
  const {
    projects,
    isLoadingProjects,
    projectsEverLoaded,
    projectsError,
    loadProjects,
  } = useTask();

  const [deleteConvTarget, setDeleteConvTarget] = useState<ConversationListItem | null>(null);
  const [renameTarget, setRenameTarget] = useState<ConversationListItem | null>(null);
  const [renameSubmitting, setRenameSubmitting] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const [hydratedMetaById, setHydratedMetaById] = useState<Record<string, HydratedMeta>>({});
  const [metaLoadingById, setMetaLoadingById] = useState<Record<string, boolean>>({});
  const [metaErrorById, setMetaErrorById] = useState<Record<string, string>>({});

  // 切号/登出清缓存，避免跨账号串元数据
  useEffect(() => {
    setDeleteConvTarget(null);
    setRenameTarget(null);
    setRenameSubmitting(false);
    setRenameError(null);
    setHydratedMetaById({});
    setMetaLoadingById({});
    setMetaErrorById({});
  }, [session?.user_id]);

  const sortedProjects = useMemo(
    () =>
      [...projects].sort((a, b) =>
        String(a?.name || a?.id || '').localeCompare(
          String(b?.name || b?.id || ''),
          'zh-Hans-CN',
        ),
      ),
    [projects],
  );

  /** 按 id 合并来自 convList / pinnedConversations / extraConversations 的最新完整行。 */
  const knownConvById = useMemo(() => {
    const map = new Map<string, ConversationListItem>();
    const put = (row: ConversationListItem) => {
      const prev = map.get(row.id);
      if (!prev) {
        map.set(row.id, row);
        return;
      }
      // 保留带 flowtask_project_id 归属字段的完整卡，不被缺字段的搜索行覆盖
      const merged: ConversationListItem = {
        ...prev,
        ...row,
        ...(hasOwnPlacementField(row)
          ? {
              flowtask_project_id: row.flowtask_project_id,
              flowtask_folder_id: row.flowtask_folder_id,
            }
          : hasOwnPlacementField(prev)
            ? {
                flowtask_project_id: prev.flowtask_project_id,
                flowtask_folder_id: prev.flowtask_folder_id,
              }
            : null),
      };
      map.set(row.id, merged);
    };
    extraConversations?.forEach(put);
    allPinnedConversations.forEach(put);
    convList.forEach(put);
    return map;
  }, [allPinnedConversations, convList, extraConversations]);

  const knownConvByIdRef = useRef(knownConvById);
  knownConvByIdRef.current = knownConvById;
  const hydratedMetaByIdRef = useRef(hydratedMetaById);
  hydratedMetaByIdRef.current = hydratedMetaById;
  const metaLoadingByIdRef = useRef(metaLoadingById);
  metaLoadingByIdRef.current = metaLoadingById;

  const ensureConversationPlacementMeta = useCallback(
    (conversationId: string) => {
      if (!session || !conversationId) return;
      const existing = knownConvByIdRef.current.get(conversationId);
      if (hasOwnPlacementField(existing) || hydratedMetaByIdRef.current[conversationId]) {
        return;
      }
      if (metaLoadingByIdRef.current[conversationId]) return;
      setMetaLoadingById((prev) => ({ ...prev, [conversationId]: true }));
      setMetaErrorById((prev) => {
        if (!prev[conversationId]) return prev;
        const next = { ...prev };
        delete next[conversationId];
        return next;
      });
      getConversationMeta(session, conversationId)
        .then(({ conversation }) => {
          const rec = conversation as Record<string, unknown>;
          const agentProfile = rec.agent_profile as { display_name?: string } | undefined;
          setHydratedMetaById((prev) => ({
            ...prev,
            [conversationId]: {
              flowtask_project_id: normalizeProjectId(
                typeof rec.flowtask_project_id === 'string' ? rec.flowtask_project_id : null,
              ),
              flowtask_folder_id: normalizeProjectId(
                typeof rec.flowtask_folder_id === 'string' ? rec.flowtask_folder_id : null,
              ),
              encrypted: typeof rec.encrypted === 'boolean' ? rec.encrypted : undefined,
              bound_agent_id:
                typeof rec.bound_agent_id === 'string' ? rec.bound_agent_id : null,
              agent_display_name:
                typeof agentProfile?.display_name === 'string' ? agentProfile.display_name : null,
              message_count:
                typeof rec.message_count === 'number' ? rec.message_count : undefined,
            },
          }));
        })
        .catch((e: unknown) => {
          setMetaErrorById((prev) => ({
            ...prev,
            [conversationId]: e instanceof Error ? e.message : '加载对话信息失败',
          }));
        })
        .finally(() => {
          setMetaLoadingById((prev) => {
            if (!prev[conversationId]) return prev;
            const next = { ...prev };
            delete next[conversationId];
            return next;
          });
        });
    },
    [session],
  );

  /** 打开任意长按菜单时触发：补拉项目列表（若尚未拉过）与缺失的会话归属元数据。 */
  const onMenuItemOpen = useCallback(
    (conversationId: string) => {
      if (!projectsEverLoaded && !isLoadingProjects) {
        loadProjects(false).catch(() => {});
      }
      ensureConversationPlacementMeta(conversationId);
    },
    [ensureConversationPlacementMeta, isLoadingProjects, loadProjects, projectsEverLoaded],
  );

  const handleArchiveUnavailable = useCallback(() => {
    Alert.alert(ARCHIVE_UNAVAILABLE_TITLE, ARCHIVE_UNAVAILABLE_MESSAGE);
  }, []);

  const archiveConversation = useCallback((id: string) => {
    swipeController.closeOpenRow();
    void setArchived(id, true).catch((error: unknown) => {
      Alert.alert('归档失败', error instanceof Error ? error.message : '请稍后重试');
    });
  }, [setArchived, swipeController]);

  /* ---------- 删除确认 ---------- */
  const closeDeleteConvModal = useCallback(() => setDeleteConvTarget(null), []);
  const requestDeleteConversation = useCallback(
    (conv: ConversationListItem) => {
      swipeController.closeOpenRow();
      setDeleteConvTarget(conv);
    },
    [swipeController],
  );
  const confirmDeleteConversation = useCallback(async () => {
    if (!session || !deleteConvTarget) return;
    const conv = deleteConvTarget;
    setDeleteConvTarget(null);
    const runDelete = async () => {
      try {
        await deleteConversation(session, conv.id);
        removeConversationOptimistic(conv.id);
      } catch (e) {
        const msg = e instanceof Error ? e.message : '请稍后重试';
        const pendingRecovery =
          msg.includes('删除中状态') || msg.includes('conversation_delete_pending_recovery');
        if (pendingRecovery) {
          void refreshConversations();
          Alert.alert('对话正在删除', msg, [
            { text: '稍后自动完成', style: 'cancel', onPress: () => { void refreshConversations(); } },
            { text: '立即重试', onPress: () => { void runDelete(); } },
          ]);
        } else {
          Alert.alert('删除失败', msg);
        }
      }
    };
    await runDelete();
  }, [session, deleteConvTarget, removeConversationOptimistic, refreshConversations]);

  /* ---------- 重命名 ---------- */
  const closeRenameConvModal = useCallback(() => {
    if (renameSubmitting) return;
    setRenameTarget(null);
    setRenameError(null);
  }, [renameSubmitting]);

  const requestRenameConversation = useCallback(
    (conv: ConversationListItem) => {
      swipeController.closeOpenRow();
      if (conv.locked_reason === 'need_parent') {
        Alert.alert(
          '暂无法重命名',
          '此加密子对话尚未解锁，请先打开发起它的父对话后再重命名。',
        );
        return;
      }
      setRenameError(null);
      setRenameTarget(conv);
    },
    [swipeController],
  );

  const confirmRenameConversation = useCallback(
    async (nextTitle: string) => {
      if (!session || !renameTarget || renameSubmitting) return;
      const conv = renameTarget;
      const hydrated = hydratedMetaByIdRef.current[conv.id];
      const encryptedHint =
        typeof conv.encrypted === 'boolean'
          ? conv.encrypted
          : typeof hydrated?.encrypted === 'boolean'
            ? hydrated.encrypted
            : undefined;
      setRenameSubmitting(true);
      setRenameError(null);
      try {
        const res = await setConversationTitle(session, conv.id, nextTitle, {
          encrypted: encryptedHint,
        });
        updateConversationTitleOptimistic(conv.id, res.title);
        setRenameTarget(null);
      } catch (e) {
        setRenameError(e instanceof Error ? e.message : '重命名失败，请稍后重试');
      } finally {
        setRenameSubmitting(false);
      }
    },
    [renameSubmitting, renameTarget, session, updateConversationTitleOptimistic],
  );

  /* ---------- 移动到项目 ---------- */
  const moveConversationToProject = useCallback(
    async (conv: ConversationListItem, targetProjectId: string | null) => {
      if (!session) return;
      const normTarget = normalizeProjectId(targetProjectId);
      const hydrated = hydratedMetaByIdRef.current[conv.id];
      const hasMeta = hasOwnPlacementField(conv) || Boolean(hydrated);
      const prevPid = normalizeProjectId(
        hasOwnPlacementField(conv) ? conv.flowtask_project_id : hydrated?.flowtask_project_id,
      );
      const prevFid = normalizeProjectId(
        hasOwnPlacementField(conv) ? conv.flowtask_folder_id : hydrated?.flowtask_folder_id,
      );
      if (hasMeta && prevPid === normTarget) return;

      // 乐观更新本地三份数据源，保证今日页与项目页即时响应
      updateConversationPlacementOptimistic(conv.id, normTarget, null, conv);
      setHydratedMetaById((prev) => {
        const cur = prev[conv.id];
        if (!cur && !hasMeta) return prev;
        return {
          ...prev,
          [conv.id]: {
            ...(cur ?? { flowtask_project_id: prevPid, flowtask_folder_id: prevFid }),
            flowtask_project_id: normTarget,
            flowtask_folder_id: null,
          },
        };
      });

      try {
        const result = await placeConversation(session, conv.id, {
          flowtask_project_id: normTarget,
          flowtask_folder_id: null,
        });
        updateConversationPlacementOptimistic(
          conv.id,
          result.flowtask_project_id,
          result.flowtask_folder_id,
          conv,
        );
        setHydratedMetaById((prev) => ({
          ...prev,
          [conv.id]: {
            ...(prev[conv.id] ?? { flowtask_project_id: null, flowtask_folder_id: null }),
            flowtask_project_id: result.flowtask_project_id,
            flowtask_folder_id: result.flowtask_folder_id,
          },
        }));
      } catch (e) {
        if (hasMeta) {
          updateConversationPlacementOptimistic(conv.id, prevPid, prevFid, conv);
          setHydratedMetaById((prev) => {
            if (!prev[conv.id]) return prev;
            return {
              ...prev,
              [conv.id]: {
                ...prev[conv.id],
                flowtask_project_id: prevPid,
                flowtask_folder_id: prevFid,
              },
            };
          });
        } else {
          refreshConversations().catch(() => {});
        }
        Alert.alert('移动到项目失败', e instanceof Error ? e.message : '请稍后重试');
      }
    },
    [refreshConversations, session, updateConversationPlacementOptimistic],
  );

  /* ---------- 复制引用 ---------- */
  const copyConversationReference = useCallback((conv: ConversationListItem) => {
    try {
      const url = buildConversationReferenceUrl(conv.id);
      Clipboard.setString(url);
      Alert.alert('已复制引用', '可在任意对话中粘贴以引用此对话。');
    } catch (e) {
      Alert.alert('复制引用失败', e instanceof Error ? e.message : '请稍后重试');
    }
  }, []);

  /* ---------- 查看对话信息 ---------- */
  const showConversationInfo = useCallback(
    async (conv: ConversationListItem) => {
      let encrypted = conv.encrypted;
      let boundAgentId = conv.bound_agent_id ?? null;
      let agentDisplayName: string | null = null;
      let messageCount = conv.message_count;
      let projectId: string | null | undefined = hasOwnPlacementField(conv)
        ? conv.flowtask_project_id
        : hydratedMetaByIdRef.current[conv.id]?.flowtask_project_id;
      let hasMeta = hasOwnPlacementField(conv) || Boolean(hydratedMetaByIdRef.current[conv.id]);

      if (session) {
        try {
          const { conversation } = await getConversationMeta(session, conv.id);
          const rec = conversation as Record<string, unknown>;
          const profile = rec.agent_profile as { display_name?: string } | undefined;
          if (typeof rec.encrypted === 'boolean') encrypted = rec.encrypted;
          if (typeof rec.bound_agent_id === 'string') boundAgentId = rec.bound_agent_id;
          if (typeof profile?.display_name === 'string') agentDisplayName = profile.display_name;
          if (typeof rec.message_count === 'number') messageCount = rec.message_count;
          projectId = normalizeProjectId(
            typeof rec.flowtask_project_id === 'string' ? rec.flowtask_project_id : null,
          );
          hasMeta = true;
        } catch {
          /* 网络失败时回退本地已有信息 */
        }
      }

      const projStatus = resolveConversationProjectStatus({
        hasPlacementMeta: hasMeta,
        projectId,
        projects: sortedProjects,
        isLoadingProjects,
        projectsEverLoaded,
        projectsError,
      });

      const lines: string[] = [
        `标题：${(conv.title && conv.title.trim()) || '新对话'}`,
        `对话 ID：${conv.id}`,
        `加密状态：${encrypted === true ? '端到端加密' : encrypted === false ? '明文' : '未知'}`,
        `所属项目：${projStatus.label}`,
      ];
      if (typeof messageCount === 'number') {
        lines.push(`消息条数：${messageCount}`);
      }
      if (boundAgentId) {
        lines.push(
          `绑定 Agent：${agentDisplayName ? `${agentDisplayName}（${boundAgentId}）` : boundAgentId}`,
        );
      }
      Alert.alert('对话信息', lines.join('\n'));
    },
    [isLoadingProjects, projectsError, projectsEverLoaded, session, sortedProjects],
  );

  /* ---------- 统一构建菜单与横滑数据结构 ---------- */
  const buildMenuItemData = useCallback(
    (conv: ConversationListItem, source: 'pinned' | 'normal'): PinnedConversationItemData => {
      const merged = knownConvById.get(conv.id) ?? conv;
      const hydrated = hydratedMetaById[conv.id];
      const hasPlacementMeta = hasOwnPlacementField(merged) || Boolean(hydrated);
      const currentProjectId = normalizeProjectId(
        hasOwnPlacementField(merged) ? merged.flowtask_project_id : hydrated?.flowtask_project_id,
      );
      const pinState = getConversationPinState(merged.id, pinIds, collapsedPinIds);
      const projectStatus = resolveConversationProjectStatus({
        hasPlacementMeta,
        metaLoading: Boolean(metaLoadingById[merged.id]),
        metaError: metaErrorById[merged.id] ?? null,
        projectId: currentProjectId,
        projects: sortedProjects,
        isLoadingProjects,
        projectsEverLoaded,
        projectsError,
      });

      const unread = Boolean(unreadMap[merged.id]);
      const onToggleUnread = () => {
        setConversationUnreadState(merged.id, !unread).catch((error: unknown) => {
          Alert.alert(
            unread ? '标为已读失败' : '标为未读失败',
            error instanceof Error ? error.message : '请稍后重试',
          );
        });
      };
      const onCollapse = () => collapsePinnedConversation(merged.id);
      const onArchive = archiveSupported ? () => archiveConversation(merged.id) : undefined;
      const actions =
        source === 'pinned'
          ? buildPinnedSwipeActions({ unread, onToggleUnread, pinState, onCollapse })
          : buildNormalSwipeActions({
              unread,
              onToggleUnread,
              onArchive,
              onArchiveUnavailable: handleArchiveUnavailable,
            });

      return {
        id: merged.id,
        title: (merged.title && merged.title.trim()) || '新对话',
        timeLabel: formatTimeLabel(merged.updated_at),
        awaitingUser: awaitingUserMap[merged.id],
        deleting: Boolean(merged.deleting || merged.deletion_state === 'deleting'),
        running: runningMap[merged.id],
        bgRunning: bgRunningMap[merged.id],
        unread,
        source,
        pinState,
        onPress: () => onOpenConversation(merged),
        onPin: () => pinConversation(merged.id),
        onCollapse,
        onUnpin: () => unpinConversation(merged.id),
        onRename: () => requestRenameConversation(merged),
        renameDisabledReason: merged.locked_reason === 'need_parent' ? '需先解锁' : null,
        onMarkUnread: !unread && !runningMap[merged.id] ? onToggleUnread : undefined,
        onCopyRef: () => copyConversationReference(merged),
        onShowInfo: () => {
          showConversationInfo(merged).catch(() => {});
        },
        onArchive: onArchive ?? handleArchiveUnavailable,
        archiveUnavailable: !archiveSupported,
        onRequestDelete: () => requestDeleteConversation(merged),
        projectStatus,
        projectSubmenu: {
          projects: sortedProjects,
          currentProjectId,
          hasPlacementMeta,
          isLoading: isLoadingProjects || (!projectsEverLoaded && !projectsError),
          error: projectsError,
          onRetryLoad: () => {
            loadProjects(true).catch(() => {});
            ensureConversationPlacementMeta(merged.id);
          },
          onSelectProject: (nextPid) => {
            moveConversationToProject(merged, nextPid).catch(() => {});
          },
        },
        actions,
      };
    },
    [
      archiveConversation,
      archiveSupported,
      awaitingUserMap,
      bgRunningMap,
      collapsePinnedConversation,
      collapsedPinIds,
      copyConversationReference,
      ensureConversationPlacementMeta,
      formatTimeLabel,
      handleArchiveUnavailable,
      hydratedMetaById,
      isLoadingProjects,
      knownConvById,
      loadProjects,
      setConversationUnreadState,
      metaErrorById,
      metaLoadingById,
      moveConversationToProject,
      onOpenConversation,
      pinConversation,
      pinIds,
      projectsError,
      projectsEverLoaded,
      requestDeleteConversation,
      requestRenameConversation,
      runningMap,
      showConversationInfo,
      sortedProjects,
      unpinConversation,
      unreadMap,
    ],
  );

  const resolveMenuItem = useCallback(
    (id: string, source: 'pinned' | 'normal'): PinnedConversationItemData | null => {
      const conv = knownConvById.get(id);
      if (!conv) return null;
      return buildMenuItemData(conv, source);
    },
    [buildMenuItemData, knownConvById],
  );

  return {
    pinnedConversations,
    allPinnedConversations,
    pinIds,
    collapsedPinIds,
    reorderPinnedConversation,
    onMenuItemOpen,
    buildMenuItemData,
    resolveMenuItem,
    deleteConvTarget,
    closeDeleteConvModal,
    confirmDeleteConversation,
    renameTarget,
    renameSubmitting,
    renameError,
    closeRenameConvModal,
    confirmRenameConversation,
  };
}
