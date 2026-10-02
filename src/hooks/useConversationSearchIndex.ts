import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchConversationIndex, fetchConversationsByIds, type Session } from '../api';
import {
  clearSnapshot, ensureSnapshot, pickRow, readSnapshotSync, schedulePersistSnapshot,
  STALE_MS, type SearchIndexSnapshot,
} from '../utils/searchIndexSnapshot';

export function useConversationSearchIndex(session: Session | null) {
  const [failure, setFailure] = useState<{ session: Session; message: string } | null>(null);
  const [snapshot, setSnapshot] = useState(() => session ? readSnapshotSync(session.user_id) : null);
  const state = useRef({ session, dirtyVersion: 0, dirty: true,
    pending: null as Promise<void> | null });
  const [syncOwner, setSyncOwner] = useState<typeof state.current | null>(null);
  // Invalidate outstanding work before effects run on an account/session change.
  if (state.current.session !== session) {
    state.current = { session, dirtyVersion: 0, dirty: true, pending: null };
  }
  const markDirty = useCallback(() => {
    const current = state.current;
    current.dirty = true;
    current.dirtyVersion += 1;
    const cached = current.session ? readSnapshotSync(current.session.user_id) : null;
    if (cached) {
      const next = { ...cached, dirty: true };
      schedulePersistSnapshot(next);
      setSnapshot(next);
    }
  }, []);

  const ensureFresh = useCallback((): Promise<void> => {
    const current = state.current;
    if (!session || current.session !== session) return Promise.resolve();
    if (current.pending) return current.pending;
    const dirtyVersion = current.dirtyVersion;
    current.pending = (async () => {
      const cached = readSnapshotSync(session.user_id) ?? await ensureSnapshot(session.user_id);
      if (state.current !== current) return;
      if (cached) setSnapshot(cached);
      if (!current.dirty && cached && !cached.dirty && Date.now() - cached.lastCheckedAt < STALE_MS) return;
      setSyncOwner(current);
      const index = await fetchConversationIndex(session);
      if (state.current !== current) return;
      const nextRows = new Map(cached?.rows);
      const present = new Set(index.map(row => row.id));
      nextRows.forEach((_, id) => { if (!present.has(id)) nextRows.delete(id); });
      const delta = index.filter(row => {
        const previous = nextRows.get(row.id);
        return previous?.updated_at !== row.updated_at || previous?.title_rev !== row.title_rev;
      });
      let offset = 0;
      const syncBatches = async () => {
        while (offset < delta.length && state.current === current) {
          const batch = delta.slice(offset, offset + 500);
          offset += 500;
          const rows = await fetchConversationsByIds(session, batch.map(row => row.id));
          if (state.current !== current) return;
          // Delete only this successful batch's missing cards; failed batches retain old rows.
          batch.forEach(row => nextRows.delete(row.id));
          const revisions = new Map(batch.map(row => [row.id, row]));
          rows.forEach(row => {
            const revision = revisions.get(row.id);
            if (revision !== undefined) nextRows.set(row.id, pickRow({
              id: row.id, title: row.title, updated_at: revision.updated_at, title_rev: revision.title_rev,
              encrypted: Boolean(row.encrypted), locked_reason: row.locked_reason,
            }));
          });
          // Copy the Map: subsequent completions must not mutate an already published snapshot.
          const partial: SearchIndexSnapshot = { userId: session.user_id, rows: new Map(nextRows),
            lastCheckedAt: cached?.lastCheckedAt ?? 0, dirty: true };
          schedulePersistSnapshot(partial);
          setSnapshot(partial);
        }
      };
      // Keep the lock until every worker settles, even if one fails. Successful batches
      // remain visible/persisted and the next focus retries only the outstanding delta.
      const results = await Promise.allSettled([syncBatches(), syncBatches()]);
      if (state.current !== current) return;
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
      current.dirty = current.dirtyVersion !== dirtyVersion;
      const next: SearchIndexSnapshot = { userId: session.user_id, rows: nextRows,
        lastCheckedAt: Date.now(), dirty: current.dirty };
      schedulePersistSnapshot(next);
      setSnapshot(next);
      setFailure(null);
    })().catch((cause: unknown) => {
      // Keep offline titles and allow the next focus to retry.
      current.dirty = true;
      if (state.current === current) {
        const message = cause instanceof Error ? cause.message : String(cause);
        console.warn('[ConversationSearchIndex] Sync failed:', message, cause);
        setFailure({ session, message });
        const cached = readSnapshotSync(session.user_id);
        if (cached) {
          const next = { ...cached, dirty: true };
          schedulePersistSnapshot(next);
          setSnapshot(next);
        }
      }
    }).finally(() => {
      current.pending = null;
      if (state.current === current) setSyncOwner(null);
    });
    return current.pending;
  }, [session]);

  useEffect(() => {
    if (!session) {
      setFailure(null);
      clearSnapshot();
      setSnapshot(null);
    } else {
      ensureFresh();
    }
    return () => { state.current = { ...state.current, pending: null }; };
  }, [session, ensureFresh]);

  const owned = snapshot?.userId === session?.user_id ? snapshot : null;
  const rows = useMemo(() => Array.from(owned?.rows.values() ?? [])
    .sort((a, b) => b.updated_at - a.updated_at)
    .map(row => ({ ...row, updated_at: new Date(row.updated_at * 1000).toISOString() })), [owned]);
  return { rows, syncing: syncOwner === state.current, error: failure?.session === session ? failure.message : null, dirty: state.current.dirty || Boolean(owned?.dirty),
    lastCheckedAt: owned?.lastCheckedAt ?? 0, ensureFresh, markDirty };
}
