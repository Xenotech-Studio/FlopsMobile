import { useMemo } from 'react';
import type { ConversationListItem } from '../api';

/** 搜索内存中已加载、已解密的完整列表，不受今日页展示分页影响。 */
export function useConversationSearch(convList: ConversationListItem[], searchQuery: string) {
  const query = searchQuery.trim().toLowerCase();
  const rows = useMemo(() => {
    if (!query) return [];
    return convList.filter(conversation => {
      if (conversation.locked_reason) return false;
      const title = String(conversation.title || '新对话').toLowerCase();
      return title.includes(query) || String(conversation.id).toLowerCase().includes(query);
    });
  }, [convList, query]);

  return {
    searching: Boolean(query),
    loading: false,
    rows,
    error: null,
  };
}
