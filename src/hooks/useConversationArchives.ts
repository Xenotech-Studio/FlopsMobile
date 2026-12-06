import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { conversationArchives, type ConversationArchiveFrame, type Session } from '../api';

const EMPTY_IDS: string[] = [];

function validFrame(frame: ConversationArchiveFrame) {
  return Boolean(frame) && Array.isArray(frame.conversation_ids) &&
    frame.conversation_ids.every(id => typeof id === 'string') &&
    Number.isSafeInteger(frame.seq) && frame.seq >= 0 &&
    (frame.epoch === undefined || (typeof frame.epoch === 'string' && frame.epoch.length > 0));
}

export function useConversationArchives(session: Session | null) {
  const [snapshot, setSnapshot] = useState<{ session: Session; frame: ConversationArchiveFrame }>();
  const sync = useMemo(() => ({
    session,
    active: false,
    generation: 0,
    latestRead: 0,
    frame: undefined as ConversationArchiveFrame | undefined,
  }), [session]);

  const accept = useCallback((frame: ConversationArchiveFrame, authoritative: boolean) => {
    if (!sync.session || !sync.active || !validFrame(frame)) return;
    const previous = sync.frame;
    if (!authoritative && previous &&
        (previous.epoch !== frame.epoch || previous.seq >= frame.seq)) return;
    if (authoritative) sync.generation += 1;
    sync.frame = frame;
    setSnapshot({ session: sync.session, frame });
  }, [sync]);

  const refreshArchives = useCallback(async () => {
    if (!session || !sync.active) return;
    const generation = sync.generation;
    const read = ++sync.latestRead;
    const frame = await conversationArchives(session);
    if (!sync.active || generation !== sync.generation || !validFrame(frame)) return;
    const changedEpoch = Boolean(sync.frame && sync.frame.epoch !== frame.epoch);
    // A GET started before a newer read can't decide which epoch is current.
    if (changedEpoch && read !== sync.latestRead) return;
    accept(frame, changedEpoch);
  }, [accept, session, sync]);

  const applyArchiveFrame = useCallback((frame: ConversationArchiveFrame, firstOnConnection = false) => {
    if (!sync.active || !validFrame(frame)) return;
    if (!firstOnConnection && sync.frame && frame.epoch !== sync.frame.epoch) {
      void refreshArchives().catch(() => {});
      return;
    }
    accept(frame, firstOnConnection);
  }, [accept, refreshArchives, sync]);

  const setArchived = useCallback(async (id: string, archived: boolean) => {
    if (!session || !sync.active) return;
    const generation = sync.generation;
    const response = await conversationArchives(session, { id, archived });
    if (sync.active && generation === sync.generation) applyArchiveFrame(response);
  }, [applyArchiveFrame, session, sync]);

  useEffect(() => {
    if (!session) return;
    sync.active = true;
    const refresh = () => { void refreshArchives().catch(() => {}); };
    refresh();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') refresh();
    });
    return () => {
      sync.active = false;
      sync.generation += 1;
      subscription.remove();
    };
  }, [refreshArchives, session, sync]);

  const archiveIds = snapshot && snapshot.session === session ? snapshot.frame.conversation_ids : EMPTY_IDS;
  const archivedIds = useMemo(() => new Set(archiveIds), [archiveIds]);
  const archiveSupported = snapshot?.session === session && Boolean(snapshot);
  return { archiveIds, archivedIds, archiveSupported, refreshArchives, setArchived, applyArchiveFrame };
}
