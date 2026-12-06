import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ConversationListItem } from '../api';

const SNAPSHOT_KEY = '@FlopsMobile/searchIndexSnapshot.v1';
export const STALE_MS = 24 * 60 * 60 * 1000;
export type SearchIndexRow = Pick<ConversationListItem, 'id' | 'title' | 'locked_reason' | 'search_title_unavailable'> & {
  updated_at: number;
  // Missing in legacy snapshots/servers: preserve absence so revision 0 triggers a refresh.
  title_rev?: number;
  encrypted: boolean;
};
export type SearchIndexSnapshot = {
  userId: string;
  rows: Map<string, SearchIndexRow>;
  lastCheckedAt: number;
  dirty: boolean;
};
let memo: SearchIndexSnapshot | null = null;
let revision = 0;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

// Import-time warmup follows conversationSnapshot; never resurrect data after logout.
const warmup = (async () => {
  const version = revision;
  try {
    const raw = await AsyncStorage.getItem(SNAPSHOT_KEY);
    if (!raw || version !== revision) return;
    const value = JSON.parse(raw);
    if (value.v !== 1 || typeof value.userId !== 'string' || !Array.isArray(value.rows)) return;
    memo = {
      userId: value.userId,
      rows: new Map(value.rows.map((row: SearchIndexRow) => [row.id, pickRow(row)])),
      lastCheckedAt: typeof value.lastCheckedAt === 'number' ? value.lastCheckedAt : 0,
      dirty: value.dirty !== false,
    };
  } catch { /* Cache is optional. */ }
})();

/** Explicit allowlist: no ciphertext, keys or layout survives in memory or on disk. */
export function pickRow(row: SearchIndexRow): SearchIndexRow {
  const unavailable = row.search_title_unavailable ?? (row.encrypted && (!row.title || row.title === '[encrypted title]'));
  return { id: row.id, updated_at: row.updated_at, title_rev: row.title_rev, encrypted: Boolean(row.encrypted),
    title: unavailable ? undefined : row.title, locked_reason: row.locked_reason,
    search_title_unavailable: row.encrypted ? unavailable : undefined };
}
export function readSnapshotSync(userId: string): SearchIndexSnapshot | null {
  return userId && memo?.userId === userId ? memo : null;
}
export async function ensureSnapshot(userId: string) {
  await warmup;
  return readSnapshotSync(userId);
}
export function schedulePersistSnapshot(snapshot: SearchIndexSnapshot): void {
  revision += 1;
  memo = snapshot;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (memo) {
      AsyncStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
        ...memo, v: 1, rows: Array.from(memo.rows.values(), pickRow),
      })).catch(() => {});
    }
  }, 800);
}
export function clearSnapshot(): void {
  revision += 1;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  memo = null;
  AsyncStorage.removeItem(SNAPSHOT_KEY).catch(() => {});
}
