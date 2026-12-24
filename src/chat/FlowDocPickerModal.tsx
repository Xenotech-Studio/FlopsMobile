/**
 * FlowDocPickerModal
 *
 * 在 chat composer 里点 "+" 时弹出的 FlowDoc 文档选择器。Modal 全屏，复用 DocsSidebar
 * 的折叠树渲染；搜索时平铺全树中匹配的可引用文档，选中后回调 onPickDoc。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useSession } from '../context/SessionContext';
import { useConversations, usePinnedConversations } from '../context/ConversationContext';
import {
  getFlowDocTree,
  revokeConversationDraftVisibility,
  type FlowDocTreeItem,
} from '../api';
import { DocsSidebar } from '../screens/docs/DocsSidebar';
import {
  buildMobileConversationTitleMap,
  filterMobilePickerSearchItems,
  partitionMobileDocsDrafts,
} from '../screens/docs/flopsDraftSectionModel';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';

export type FlowDocPickerModalProps = {
  visible: boolean;
  /** 当前对话 ID（新建未落库对话为空字符串）：用于聊天视角服务端过滤，缺失时严格隐藏草稿不回退全量。 */
  conversationId?: string | null;
  onClose: () => void;
  onPickDoc: (docId: string, name: string, docType?: string) => void;
  /** Modal dismiss 动画走完之后才 fire；iOS 走 Modal.onDismiss，Android 在 visible
   *  从 true → false 时用 useEffect 触发（无原生 dismiss 回调）。
   *  caller 用来"等模态彻底消失之后再 focus underlying input"。 */
  onAfterDismiss?: () => void;
};

const SELECTABLE_DOC_TYPES = new Set([
  'document',
  /* 网页 / 论文 / 转写也允许被引用 — 跟 web composer 一致；mobile 暂时不会渲染它们，但 agent 可以读 */
  'webpage',
  'paper',
  'transcription',
]);

export function FlowDocPickerModal({
  visible,
  conversationId = null,
  onClose,
  onPickDoc,
  onAfterDismiss,
}: FlowDocPickerModalProps) {
  const insets = useSafeAreaInsets();
  const { session } = useSession();
  const convList = useConversations();
  const { allPinnedConversations } = usePinnedConversations();
  const conversationTitleById = useMemo(
    () => buildMobileConversationTitleMap([...allPinnedConversations, ...convList]),
    [allPinnedConversations, convList],
  );
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const cid = String(conversationId ?? '').trim();
  const scopeKey = `${session?.user_id || ''}::${cid}`;
  const lastScopeKeyRef = useRef<string>(scopeKey);
  const reqSeqRef = useRef(0);

  const searchInputRef = useRef<TextInput>(null);
  const [query, setQuery] = useState('');
  const [tree, setTree] = useState<FlowDocTreeItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedQuery = query.trim().toLowerCase();
  // 聊天视角本地搜索：跳过系统容器；若无对话上下文则严格过滤所有草稿节点（fail-closed）。
  const searchResults = useMemo(
    () =>
      filterMobilePickerSearchItems(tree, normalizedQuery, SELECTABLE_DOC_TYPES, {
        mode: 'session',
        currentConversationId: cid,
      }),
    [tree, normalizedQuery, cid],
  );

  // 切换对话或退出登录时立刻清空旧会话的树缓存，绝不把上一对话的草稿闪现到当前对话。
  useEffect(() => {
    if (lastScopeKeyRef.current !== scopeKey) {
      lastScopeKeyRef.current = scopeKey;
      reqSeqRef.current += 1;
      setTree([]);
      setError(null);
    }
  }, [scopeKey]);

  useEffect(() => {
    if (!visible) setQuery('');
  }, [visible]);

  const load = useCallback(
    async (isRefresh: boolean) => {
      if (!session) return;
      const mySeq = ++reqSeqRef.current;
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        // 聊天视角：始终传 scope='session' 与当前 conversationId（含加密对话 X-Flops-K-Conv-Wire），
        // 无 conversationId 时服务端与本地双层 fail-closed 隐藏草稿，绝不回退全量用户草稿。
        const next = await getFlowDocTree(session, {
          conversationId: cid || undefined,
          scope: 'session',
        });
        if (mySeq !== reqSeqRef.current) return;
        setTree(next);
      } catch (e) {
        if (mySeq !== reqSeqRef.current) return;
        // 刷新失败时清理草稿节点（防止撤权/切会话后旧草稿残留），仅保留非草稿目录或空态
        setTree((prev) =>
          partitionMobileDocsDrafts(prev, { mode: 'session', currentConversationId: '' }).mainItems,
        );
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (mySeq === reqSeqRef.current) {
          if (isRefresh) setRefreshing(false);
          else setLoading(false);
        }
      }
    },
    [session, cid],
  );

  /* 每次打开选择器都按当前对话上下文重新拉取，确保授权变更/撤权即时生效 */
  useEffect(() => {
    if (visible) load(false);
  }, [visible, load]);

  /* Android 没有 Modal.onDismiss 回调；用 visible 状态从 true → false 的 useEffect
     模拟"动画结束后再 fire onAfterDismiss"。InteractionManager 帮忙等一帧。 */
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    if (Platform.OS === 'ios') {
      prevVisibleRef.current = visible;
      return;
    }
    if (prevVisibleRef.current && !visible) {
      requestAnimationFrame(() => {
        onAfterDismiss?.();
      });
    }
    prevVisibleRef.current = visible;
  }, [visible, onAfterDismiss]);

  const handleRevokeDraftVisibility = useCallback(
    async (targetSessionId: string) => {
      if (!session || !cid || !targetSessionId) return;
      try {
        await revokeConversationDraftVisibility(session, cid, targetSessionId);
        await load(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [session, cid, load],
  );

  const onSelect = useCallback(
    (item: FlowDocTreeItem) => {
      if (SELECTABLE_DOC_TYPES.has(item.type)) {
        onPickDoc(item.id, item.name || '', item.type);
        onClose();
      }
      /* folder / cooperateInbox：折叠状态由 DocsSidebar 内部管，这里不动 */
    },
    [onPickDoc, onClose],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      onDismiss={onAfterDismiss}
      onShow={() => searchInputRef.current?.focus()}
      transparent={false}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.container, { paddingTop: insets.top }]}
      >
        <View style={styles.header}>
          <Text style={styles.title}>选择 FlowDoc 文档</Text>
          <TouchableOpacity
            onPress={onClose}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
        </View>
        <View style={styles.searchBar}>
          <Ionicons name="search" size={18} color={colors.textMuted} />
          <TextInput
            ref={searchInputRef}
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="搜索文档"
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="搜索文档"
            autoFocus
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
          />
          {query ? (
            <TouchableOpacity
              onPress={() => { setQuery(''); searchInputRef.current?.focus(); }}
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Ionicons name="close-circle" size={18} color={colors.textMuted} />
            </TouchableOpacity>
          ) : null}
        </View>
        <DocsSidebar
          items={normalizedQuery ? searchResults : tree}
          emptyText={normalizedQuery ? '无匹配文档' : '暂无文档'}
          selectedId={null}
          loading={loading}
          refreshing={refreshing}
          error={error}
          onRefresh={() => load(true)}
          onSelect={onSelect}
          draftsSectionMode="session"
          currentConversationId={cid}
          conversationTitleById={conversationTitleById}
          hideDraftsSection={Boolean(normalizedQuery)}
          onRevokeDraftVisibility={cid ? handleRevokeDraftVisibility : undefined}
        />
      </KeyboardAvoidingView>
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
      paddingTop: 8,
      paddingBottom: 12,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.borderMuted,
    },
    searchBar: {
      flexDirection: 'row',
      alignItems: 'center',
      marginHorizontal: 16,
      marginVertical: 10,
      paddingHorizontal: 10,
      borderRadius: 10,
      backgroundColor: c.surfaceMuted,
    },
    searchInput: {
      flex: 1,
      minWidth: 0,
      paddingHorizontal: 8,
      paddingVertical: 10,
      fontSize: 16,
      color: c.textPrimary,
    },
    title: { fontSize: 18, fontWeight: '700', color: c.textHeader },
  });
}
