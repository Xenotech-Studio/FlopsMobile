import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Modal, Pressable, SafeAreaView, StyleSheet, Text, View,
} from 'react-native';
import { fetchConversationsByIds, type ConversationListItem } from '../api';
import { useConversationArchiveState } from '../context/ConversationContext';
import { useSession } from '../context/SessionContext';
import { useAppTheme } from '../context/ThemeContext';
import { ListEmptyState } from './ListEmptyState';
import { ArchivedConversationListSkeleton } from './Skeleton';

const PAGE_SIZE = 30;

export function ArchivedConversationsModal({
  onClose,
  onOpen,
}: {
  onClose: () => void;
  onOpen: (row: ConversationListItem) => void;
}) {
  const { session } = useSession();
  const { colors } = useAppTheme();
  const { archiveIds, archivedIds, refreshArchives, setArchived } = useConversationArchiveState();
  const [rows, setRows] = useState<ConversationListItem[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const request = useRef({ busy: false });

  useEffect(() => {
    void refreshArchives().catch(() => {});
  }, [refreshArchives]);

  const loadPage = useCallback(async (start: number) => {
    if (!session || request.current.busy) return;
    const current = request.current;
    current.busy = true;
    setLoading(true);
    setError(null);
    try {
      const ids = archiveIds.slice(start, start + PAGE_SIZE);
      const cards = ids.length ? await fetchConversationsByIds(session, ids) : [];
      if (request.current !== current) return;
      const byId = new Map(cards.map(card => [card.id, card]));
      const ordered = ids.flatMap(id => {
        const card = byId.get(id);
        return card ? [card] : [];
      });
      setRows(previous => start ? [...previous, ...ordered] : ordered);
      setOffset(start + ids.length);
    } catch (err) {
      if (request.current === current) {
        setError(err instanceof Error ? err.message : '无法加载已归档对话');
      }
    } finally {
      if (request.current === current) {
        current.busy = false;
        setLoading(false);
      }
    }
  }, [archiveIds, session]);

  useEffect(() => {
    request.current = { busy: false };
    setOffset(0);
    void loadPage(0);
    return () => {
      request.current = { busy: false };
    };
  }, [loadPage]);

  const refresh = useCallback(async () => {
    try {
      await refreshArchives();
      if (!request.current.busy) await loadPage(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法刷新已归档对话');
    }
  }, [loadPage, refreshArchives]);

  const restore = async (id: string) => {
    if (restoring) return;
    setRestoring(id);
    try {
      await setArchived(id, false);
    } catch (err) {
      Alert.alert('恢复失败', err instanceof Error ? err.message : '请稍后重试');
    } finally {
      setRestoring(null);
    }
  };

  const visibleRows = rows.filter(row => archivedIds.has(row.id));
  const isLoadingEmpty = visibleRows.length === 0 && !error && loading;

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={[styles.page, { backgroundColor: colors.chatScreenBackground }]}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={[styles.heading, { color: colors.textPrimary }]}>已归档的对话</Text>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
            <Text style={{ color: colors.primary }}>完成</Text>
          </Pressable>
        </View>
        <FlatList
          data={visibleRows}
          keyExtractor={row => row.id}
          refreshing={loading && offset === 0 && visibleRows.length > 0}
          onRefresh={() => void refresh()}
          onEndReached={() => {
            if (!error && offset < archiveIds.length) void loadPage(offset);
          }}
          contentContainerStyle={visibleRows.length === 0 && !isLoadingEmpty ? styles.emptyListContent : undefined}
          ListEmptyComponent={
            error ? (
              <ListEmptyState
                testID="archived-error-state"
                tone="error"
                title="已归档对话加载失败"
                description={error}
                action={{
                  label: '重试',
                  testID: 'archived-retry-button',
                  onPress: () => void refresh(),
                }}
              />
            ) : loading ? (
              <ArchivedConversationListSkeleton testID="archived-loading-state" count={6} />
            ) : offset >= archiveIds.length ? (
              <ListEmptyState
                testID="archived-empty-state"
                icon="archive-outline"
                title="暂无已归档对话"
                description="归档后的对话会收纳在这里，随时可恢复"
              />
            ) : null
          }
          ListFooterComponent={visibleRows.length === 0 ? null : error ? (
            <Pressable accessibilityRole="button" onPress={() => void refresh()}>
              <Text style={[styles.message, { color: colors.textPrimary }]}>{error} · 重试</Text>
            </Pressable>
          ) : loading ? <ActivityIndicator /> : offset < archiveIds.length ? (
            <Pressable accessibilityRole="button" onPress={() => void loadPage(offset)}>
              <Text style={[styles.message, { color: colors.primary }]}>加载更多</Text>
            </Pressable>
          ) : null}
          renderItem={({ item }) => (
            <View style={styles.row}>
              <Pressable style={styles.title} accessibilityRole="button" onPress={() => onOpen(item)}>
                <Text numberOfLines={1} style={{ color: colors.textPrimary }}>{item.title?.trim() || '新对话'}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={restoring !== null} onPress={() => void restore(item.id)}>
                <Text style={{ color: colors.primary }}>{restoring === item.id ? '恢复中…' : '恢复'}</Text>
              </Pressable>
            </View>
          )}
        />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 18 },
  heading: { fontSize: 17, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingHorizontal: 18, minHeight: 50 },
  title: { flex: 1, paddingVertical: 12 },
  emptyListContent: { flexGrow: 1 },
  message: { padding: 18, textAlign: 'center' },
});
