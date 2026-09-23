import { useCallback, useEffect, useState } from 'react';
import { searchConversations, type ConversationListItem, type Session } from '../api';

/** 搜索独立于 ConversationContext，清空输入不会丢失原列表或分页位置。 */
export function useConversationSearch(session: Session | null, searchQuery: string) {
  const query = searchQuery.trim();
  const [result, setResult] = useState<{
    session: Session;
    query: string;
    rows: ConversationListItem[];
    error: string | null;
  } | null>(null);

  useEffect(() => {
    setResult(null);
    if (!session || !query) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(() => {
      searchConversations(session, query, controller.signal).then(
        rows => {
          if (active) setResult({ session, query, rows, error: null });
        },
        error => {
          if (active) setResult({ session, query, rows: [], error: error instanceof Error ? error.message : '搜索失败，请重试' });
        },
      );
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [session, query]);

  const removeResult = useCallback((id: string) => {
    setResult(previous => previous ? { ...previous, rows: previous.rows.filter(row => row.id !== id) } : previous);
  }, []);
  const current = result?.session === session && result?.query === query ? result : null;
  return {
    removeResult,
    searching: Boolean(query),
    loading: Boolean(session && query && !current),
    rows: current?.rows ?? [],
    error: current?.error ?? null,
  };
}
