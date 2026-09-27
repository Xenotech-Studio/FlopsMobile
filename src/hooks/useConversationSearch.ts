import { useMemo } from 'react';
import type { ConversationListItem } from '../api';

/** 搜索全量标题索引，不受今日页已加载的分页窗口影响。 */
export function useConversationSearch(searchIndexRows: ConversationListItem[], searchQuery: string) {
  const query = searchQuery.trim().toLowerCase();
  const rows = useMemo(() => {
    if (!query) return [];
    return searchIndexRows.filter(conversation => {
      if (conversation.locked_reason) return false;
      const title = String(conversation.title || '新对话').toLowerCase();
      return title.includes(query) || String(conversation.id).toLowerCase().includes(query);
    });
  }, [searchIndexRows, query]);

  return {
    searching: Boolean(query),
    loading: false,
    rows,
    error: null,
  };
}
