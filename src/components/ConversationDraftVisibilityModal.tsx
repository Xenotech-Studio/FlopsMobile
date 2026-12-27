/**
 * ConversationDraftVisibilityModal
 *
 * Mobile 独立「草稿区可见授权」管理弹窗（从聊天右上角 ⋯ 菜单进入）。
 *
 * - 与对话内容访问授权彼此独立：移除仅取消目标对话草稿区在本对话文档选择器与 Agent 目录树中的可见性，
 *   绝不撤销对话内容访问授权，也不影响按文档 ID 正常读写 FlowDoc 文档。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useSession } from '../context/SessionContext';
import { useConversations, usePinnedConversations } from '../context/ConversationContext';
import {
  grantConversationDraftVisibility,
  listConversationDraftVisibility,
  revokeConversationDraftVisibility,
  type DraftVisibilityGrantItem,
} from '../api';
import {
  FALLBACK_DRAFT_CONVERSATION_TITLE,
  buildMobileConversationTitleMap,
  sanitizeDraftConversationTitle,
} from '../screens/docs/flopsDraftSectionModel';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';

export type ConversationDraftVisibilityModalProps = {
  visible: boolean;
  conversationId: string | null;
  onClose: () => void;
};

export function ConversationDraftVisibilityModal({
  visible,
  conversationId,
  onClose,
}: ConversationDraftVisibilityModalProps) {
  const insets = useSafeAreaInsets();
  const { session } = useSession();
  const convList = useConversations();
  const { allPinnedConversations } = usePinnedConversations();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const cid = String(conversationId ?? '').trim();
  const conversationTitleById = useMemo(
    () => buildMobileConversationTitleMap([...allPinnedConversations, ...convList]),
    [allPinnedConversations, convList],
  );

  const [grants, setGrants] = useState<DraftVisibilityGrantItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAddList, setShowAddList] = useState(false);

  const load = useCallback(async () => {
    if (!session || !cid) {
      setGrants([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await listConversationDraftVisibility(session, cid);
      setGrants(items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setGrants([]);
    } finally {
      setLoading(false);
    }
  }, [session, cid]);

  useEffect(() => {
    if (visible) {
      void load();
    } else {
      setShowAddList(false);
      setError(null);
    }
  }, [visible, load]);

  const handleRevoke = useCallback(
    async (targetId: string) => {
      if (!session || !cid || !targetId) return;
      setBusyId(targetId);
      setError(null);
      try {
        await revokeConversationDraftVisibility(session, cid, targetId);
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId(null);
      }
    },
    [session, cid, load],
  );

  const handleAdd = useCallback(
    async (targetId: string) => {
      if (!session || !cid || !targetId) return;
      setBusyId(targetId);
      setError(null);
      try {
        await grantConversationDraftVisibility(session, cid, targetId);
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId(null);
      }
    },
    [session, cid, load],
  );

  const grantedIdSet = useMemo(
    () => new Set(grants.map((g) => String(g.conversation_id || '').trim()).filter(Boolean)),
    [grants],
  );

  const addableOptions = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    for (const [k, v] of conversationTitleById.entries()) {
      const id = String(k || '').trim();
      if (!id || id === cid || grantedIdSet.has(id)) continue;
      out.push({ id, label: sanitizeDraftConversationTitle(v, id) || FALLBACK_DRAFT_CONVERSATION_TITLE });
    }
    return out;
  }, [cid, conversationTitleById, grantedIdSet]);

  const resolveLabel = useCallback(
    (item: DraftVisibilityGrantItem) => {
      const id = String(item.conversation_id || '').trim();
      const fromClient = conversationTitleById.get(id);
      return (
        sanitizeDraftConversationTitle(fromClient, id) ||
        sanitizeDraftConversationTitle(item.title, id) ||
        FALLBACK_DRAFT_CONVERSATION_TITLE
      );
    },
    [conversationTitleById],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      transparent={false}
    >
      <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.header}>
          <Text style={styles.title}>草稿区可见授权</Text>
          <TouchableOpacity
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="关闭草稿区可见授权"
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
        </View>

        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          <View style={styles.hintCard}>
            <Text style={styles.hintText}>
              仅控制本对话聊天文档选择器与 Agent 目录树中的草稿区可见性；移除不会撤销对话内容访问授权，也不影响按文档 ID 正常读写 FlowDoc 文档。
            </Text>
          </View>

          {error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : null}

          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>已授权可见的他对话草稿区</Text>
            <TouchableOpacity
              onPress={() => void load()}
              disabled={loading}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Text style={styles.refreshText}>{loading ? '刷新中…' : '刷新'}</Text>
            </TouchableOpacity>
          </View>

          {loading ? (
            <View style={styles.centered}>
              <ActivityIndicator size="small" color={colors.textMuted} />
            </View>
          ) : grants.length === 0 ? (
            <View style={styles.emptyBox}>
              <Text style={styles.emptyText}>无（仅显示本对话自有草稿区）</Text>
            </View>
          ) : (
            <View style={styles.listCard}>
              {grants.map((item, idx) => {
                const id = String(item.conversation_id || '').trim();
                const label = resolveLabel(item);
                const busy = busyId === id;
                return (
                  <View
                    key={id}
                    style={[styles.row, idx > 0 ? styles.rowBorder : null]}
                  >
                    <Ionicons
                      name="folder-outline"
                      size={18}
                      color={colors.textMuted}
                      style={styles.rowIcon}
                    />
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {label}
                    </Text>
                    <TouchableOpacity
                      style={[styles.actionBtn, busy ? styles.actionBtnDisabled : null]}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityLabel={`移除 ${label} 的草稿区可见授权`}
                      onPress={() => void handleRevoke(id)}
                    >
                      <Text style={styles.actionBtnText}>{busy ? '处理中…' : '移除'}</Text>
                    </TouchableOpacity>
                  </View>
                );
              })}
            </View>
          )}

          {addableOptions.length > 0 ? (
            <View style={styles.addSection}>
              <TouchableOpacity
                style={styles.addToggleBtn}
                activeOpacity={0.7}
                onPress={() => setShowAddList((v) => !v)}
              >
                <Ionicons
                  name={showAddList ? 'chevron-down' : 'add-circle-outline'}
                  size={18}
                  color={colors.textPrimary}
                />
                <Text style={styles.addToggleText}>添加其他对话草稿区可见性</Text>
              </TouchableOpacity>
              {showAddList ? (
                <View style={styles.listCard}>
                  {addableOptions.map((opt, idx) => {
                    const busy = busyId === opt.id;
                    return (
                      <View
                        key={opt.id}
                        style={[styles.row, idx > 0 ? styles.rowBorder : null]}
                      >
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          {opt.label}
                        </Text>
                        <TouchableOpacity
                          style={[styles.actionBtn, busy ? styles.actionBtnDisabled : null]}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={`添加 ${opt.label} 的草稿区可见授权`}
                          onPress={() => void handleAdd(opt.id)}
                        >
                          <Text style={styles.actionBtnText}>{busy ? '添加中…' : '添加'}</Text>
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: c.surface },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingTop: 10,
      paddingBottom: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.borderMuted,
    },
    title: { fontSize: 18, fontWeight: '700', color: c.textHeader },
    body: { flex: 1 },
    bodyContent: { padding: 16, paddingBottom: 40 },
    hintCard: {
      padding: 12,
      borderRadius: 10,
      backgroundColor: c.surfaceMuted,
      marginBottom: 16,
    },
    hintText: { fontSize: 13, lineHeight: 19, color: c.textSecondary },
    errorBox: {
      padding: 10,
      borderRadius: 8,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: '#d66',
      marginBottom: 12,
    },
    errorText: { fontSize: 13, color: '#d66' },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 8,
    },
    sectionTitle: { fontSize: 13, fontWeight: '600', color: c.textMuted },
    refreshText: { fontSize: 13, color: c.textMuted },
    centered: { paddingVertical: 24, alignItems: 'center' },
    emptyBox: {
      paddingVertical: 20,
      paddingHorizontal: 12,
      borderRadius: 10,
      backgroundColor: c.surfaceMuted,
      alignItems: 'center',
    },
    emptyText: { fontSize: 13, color: c.textMuted },
    listCard: {
      borderRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderMuted,
      backgroundColor: c.surface,
      overflow: 'hidden',
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 12,
      paddingVertical: 11,
      gap: 8,
    },
    rowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.borderMuted,
    },
    rowIcon: { marginRight: 2 },
    rowTitle: { flex: 1, fontSize: 15, color: c.textPrimary },
    actionBtn: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderD4,
    },
    actionBtnDisabled: { opacity: 0.5 },
    actionBtnText: { fontSize: 13, color: c.textPrimary },
    addSection: { marginTop: 20 },
    addToggleBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingVertical: 8,
      marginBottom: 6,
    },
    addToggleText: { fontSize: 14, fontWeight: '500', color: c.textPrimary },
  });
}
