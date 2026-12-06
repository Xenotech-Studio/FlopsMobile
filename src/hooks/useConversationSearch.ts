import { useEffect, useMemo, useState } from 'react';
import type { ConversationListItem } from '../api';

const EMPTY_ROWS: ConversationListItem[] = [];
const EMPTY_IDS: ReadonlySet<string> = new Set();
const PAGE_SIZE = 20;
const SLICE_ROWS = 2048;
const SLICE_MS = 5;
const PROGRESS_DELAY_MS = 150;
const PROGRESS_INTERVAL_MS = 80;

export function useConversationSearch(
  searchIndexRows: ConversationListItem[],
  searchQuery: string,
  archivedIds: ReadonlySet<string> = EMPTY_IDS,
  owner?: object | null,
) {
  const query = searchQuery.trim().toLowerCase();
  const job = useMemo(() => ({ query, source: searchIndexRows, archivedIds, owner }),
    [query, searchIndexRows, archivedIds, owner]);
  const [scan, setScan] = useState<{
    job: typeof job;
    rows: ConversationListItem[];
    checked: number;
    complete: boolean;
    incomplete: boolean;
    limit: number;
  }>();

  useEffect(() => {
    setScan(undefined);
    if (!job.query || job.source.length === 0) return;
    const rows: ConversationListItem[] = [];
    let incomplete = false;
    let checked = 0;
    let timer: ReturnType<typeof setTimeout>;
    let reportAt = performance.now() + PROGRESS_DELAY_MS;

    const step = () => {
      const deadline = performance.now() + SLICE_MS;
      const end = Math.min(checked + SLICE_ROWS, job.source.length);
      while (checked < end) {
        const row = job.source[checked++];
        if (!job.archivedIds.has(row.id)) {
          if (row.locked_reason || row.search_title_unavailable) {
            incomplete = true;
          } else if (String(row.title || '新对话').toLowerCase().includes(job.query) ||
              String(row.id).toLowerCase().includes(job.query)) {
            rows.push(row);
          }
        }
        // Amortize clock reads without letting a large slice monopolize JS.
        if (checked % 16 === 0 && performance.now() >= deadline) break;
      }

      if (checked === job.source.length) {
        setScan({ job, rows, checked, complete: true, incomplete, limit: PAGE_SIZE });
        return;
      }
      const now = performance.now();
      if (now >= reportAt) {
        setScan({ job, rows: EMPTY_ROWS, checked, complete: false, incomplete, limit: PAGE_SIZE });
        reportAt = now + PROGRESS_INTERVAL_MS;
      }
      timer = setTimeout(step, 0);
    };

    timer = setTimeout(step, 0);
    return () => clearTimeout(timer);
  }, [job]);

  const current = scan?.job === job ? scan : undefined;
  const rows = current?.rows ?? EMPTY_ROWS;
  const limit = current?.limit ?? PAGE_SIZE;
  const visibleRows = useMemo(() => rows.slice(0, limit), [rows, limit]);
  const pending = Boolean(query && job.source.length && !current?.complete);
  return {
    searching: Boolean(query),
    rows,
    visibleRows,
    hasMore: rows.length > limit,
    loadMore: () => setScan(previous =>
      previous?.job === job && previous.complete && previous.limit < previous.rows.length
        ? { ...previous, limit: previous.limit + PAGE_SIZE }
        : previous,
    ),
    pending,
    progress: pending && current ? { checked: current.checked, total: job.source.length } : null,
    incomplete: current?.complete === true && current.incomplete,
  };
}
