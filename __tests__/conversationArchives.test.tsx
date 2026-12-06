import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { conversationArchives, type ConversationArchiveFrame, type Session } from '../src/api';
import { useConversationArchives } from '../src/hooks/useConversationArchives';

jest.mock('../src/api', () => ({ conversationArchives: jest.fn() }));
const fetchArchives = jest.mocked(conversationArchives);
const owner = { user_id: 'archive-test-owner' } as Session;
const other = { user_id: 'archive-test-other' } as Session;

test('archive rejects stale snapshots and ignores the previous account response', async () => {
  let state!: ReturnType<typeof useConversationArchives>;
  let tree!: ReactTestRenderer.ReactTestRenderer;
  let finishPrevious!: (frame: ConversationArchiveFrame) => void;
  function Harness({ session }: { session: Session }) {
    state = useConversationArchives(session);
    return null;
  }

  fetchArchives.mockResolvedValueOnce({ conversation_ids: [], seq: 0 });
  await act(async () => {
    tree = ReactTestRenderer.create(<Harness session={owner} />);
  });
  expect(state.archiveSupported).toBe(true);

  fetchArchives.mockResolvedValueOnce({ conversation_ids: ['pinned'], seq: 1 });
  await act(async () => state.setArchived('pinned', true));
  expect(state.archiveIds).toEqual(['pinned']);
  expect(fetchArchives).toHaveBeenLastCalledWith(owner, { id: 'pinned', archived: true });

  await act(async () => {
    state.applyArchiveFrame({ conversation_ids: ['other-device'], seq: 3 });
    state.applyArchiveFrame({ conversation_ids: ['pinned'], seq: 2 });
  });
  expect(state.archiveIds).toEqual(['other-device']);

  fetchArchives.mockImplementationOnce(() => new Promise(resolve => { finishPrevious = resolve; }));
  let previous!: Promise<void>;
  await act(async () => { previous = state.refreshArchives(); });
  fetchArchives.mockResolvedValueOnce({ conversation_ids: [], seq: 0 });
  await act(async () => { tree.update(<Harness session={other} />); });
  await act(async () => {
    finishPrevious({ conversation_ids: ['private'], seq: 4 });
    await previous;
  });
  expect(state.archiveIds).toEqual([]);

  await act(async () => tree.unmount());
});

test('first archive snapshot on a new connection accepts rollback and fences older HTTP responses', async () => {
  let state!: ReturnType<typeof useConversationArchives>;
  let tree!: ReactTestRenderer.ReactTestRenderer;
  let resolveRead!: (frame: ConversationArchiveFrame) => void;
  let resolveWrite!: (frame: ConversationArchiveFrame) => void;
  function Harness() {
    state = useConversationArchives(owner);
    return null;
  }

  fetchArchives.mockResolvedValueOnce({ conversation_ids: ['before'], epoch: 'generation-a', seq: 9 });
  await act(async () => { tree = ReactTestRenderer.create(<Harness />); });

  fetchArchives
    .mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveWrite = resolve; }));
  let read!: Promise<void>;
  let write!: Promise<void>;
  await act(async () => {
    read = state.refreshArchives();
    write = state.setArchived('before', false);
  });

  await act(async () => {
    state.applyArchiveFrame({ conversation_ids: ['restored-backup'], epoch: 'generation-a', seq: 4 }, true);
    resolveRead({ conversation_ids: ['old-read'], epoch: 'generation-a', seq: 9 });
    resolveWrite({ conversation_ids: ['old-write'], epoch: 'generation-a', seq: 10 });
    await Promise.all([read, write]);
  });
  expect(state.archiveIds).toEqual(['restored-backup']);

  await act(async () => {
    state.applyArchiveFrame({ conversation_ids: ['latest'], epoch: 'generation-a', seq: 7 });
    state.applyArchiveFrame({ conversation_ids: ['duplicate'], epoch: 'generation-a', seq: 7 });
  });
  expect(state.archiveIds).toEqual(['latest']);
  await act(async () => tree.unmount());
});

test('unexpected epoch is adopted only from the current GET', async () => {
  let state!: ReturnType<typeof useConversationArchives>;
  let tree!: ReactTestRenderer.ReactTestRenderer;
  function Harness() {
    state = useConversationArchives(owner);
    return null;
  }
  fetchArchives.mockResolvedValueOnce({ conversation_ids: [], epoch: '0', seq: 0 });
  await act(async () => { tree = ReactTestRenderer.create(<Harness />); });

  fetchArchives
    .mockResolvedValueOnce({ conversation_ids: ['written'], epoch: 'durable', seq: 1 })
    .mockResolvedValueOnce({ conversation_ids: ['confirmed'], epoch: 'durable', seq: 2 });
  await act(async () => state.setArchived('written', true));
  expect(fetchArchives).toHaveBeenLastCalledWith(owner);
  expect(state.archiveIds).toEqual(['confirmed']);

  fetchArchives.mockResolvedValueOnce({ conversation_ids: ['confirmed'], epoch: 'durable', seq: 2 });
  await act(async () => {
    state.applyArchiveFrame({ conversation_ids: ['stale-other-epoch'], epoch: 'old', seq: 999 });
  });
  expect(state.archiveIds).toEqual(['confirmed']);
  await act(async () => tree.unmount());
});
