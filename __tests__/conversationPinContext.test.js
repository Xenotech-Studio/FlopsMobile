import React from 'react';
import { AppState } from 'react-native';
import { act, create } from 'react-test-renderer';
import {
  ConversationProvider, usePinnedConversations, useSetActiveConversation, useConversations,
  useConversationArchiveState,
} from '../src/context/ConversationContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
const mockSession = { user_id: 'pin-test', server_base_url: 'https://x/', access_token: 't' };
jest.mock('../src/context/SessionContext', () => ({ useSession: () => ({ session: mockSession }) }));
jest.mock('../src/utils/clientInstanceId', () => ({ getOrCreateClientInstanceId: async () => 'pin-instance' }));
let mockInbox, mockCloseInbox, mockPins, mockTitle;
const mockWrites = [];
jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 20,
  fetchConversationIndex: async () => [],
  fetchConversationsByIds: async (_session, ids) => ids.includes('old') ? [{ id: 'old', title: mockTitle }] : [],
  listConversations: async (_session, opts) => ({
    conversations: opts?.limit ? [{ id: 'recent', title: 'Recent' }] : (() => { throw new Error('Unexpected full list fetch'); })(),
    hasMore: false,
  }),
  conversationPins: async (_session, ops) => {
    if (ops) {
      mockWrites.push(ops);
      mockPins = { ...mockPins, seq: mockPins.seq + 1,
        conversation_ids: ops[0].op === 'remove' ? [] : ['old'] };
    }
    return mockPins;
  },
  conversationArchives: async () => ({ conversation_ids: [], epoch: '0', seq: 0 }),
  runInboxStream: (_session, _signal, callback) => {
    mockInbox = callback;
    return new Promise(resolve => { mockCloseInbox = resolve; });
  },
}));

let probe, tree;
function Capture() {
  probe = { ...usePinnedConversations(), conversations: useConversations(), activate: useSetActiveConversation(), archives: useConversationArchiveState() };
  return null;
}
beforeEach(async () => {
  mockPins = { conversation_ids: ['old'], seq: 1, initialized: true };
  mockTitle = 'Older conversation';
  mockWrites.length = 0;
  AppState.currentState = 'active';
  await act(async () => { tree = create(<ConversationProvider><Capture /></ConversationProvider>); });
});
afterEach(async () => { await act(async () => tree.unmount()); });

test('old pin metadata refreshes on sidebar rename without changing membership or writing', async () => {
  expect(probe.pinnedConversations.map(c => c.title)).toEqual(['Older conversation']);
  mockTitle = 'Renamed remotely';
  await act(async () => { mockInbox({ type: 'sidebar_refresh' }); });
  expect(probe.pinnedConversations.map(c => c.title)).toEqual(['Renamed remotely']);
  expect(mockWrites).toHaveLength(0);
});

test('cancel pin reaches HTTP; a stale SSE echo cannot restore it; opening pins again', async () => {
  await act(async () => { probe.unpinConversation('old'); });
  expect(mockWrites).toEqual([[{ op: 'remove', id: 'old' }]]);
  expect(probe.pinnedConversations).toEqual([]);
  await act(async () => { mockInbox({ type: 'conversation_pins', seq: 1, conversation_ids: ['old'] }); });
  expect(probe.pinnedConversations).toEqual([]);
  await act(async () => { probe.activate('old'); });
  expect(mockWrites[1]).toEqual([{ op: 'add', id: 'old' }]);
  expect(probe.pinnedConversations.map(c => c.id)).toEqual(['old']);
});

test('remote deletion and reconnect follow ordered snapshots without echo writes', async () => {
  await act(async () => { mockInbox({ type: 'conversation_pins', seq: 4, conversation_ids: [] }); });
  expect(probe.pinnedConversations).toEqual([]);
  await act(async () => { mockInbox({ type: 'conversation_pins', seq: 9, conversation_ids: ['recent', 'old'] }); });
  expect(probe.pinnedConversations.map(c => c.id)).toEqual(['recent', 'old']);
  expect(mockWrites).toHaveLength(0);
});


test('chat focus reported before provider initialization still enters the pin queue', async () => {
  await act(async () => tree.unmount());
  mockPins = { conversation_ids: [], seq: 0, initialized: false };
  mockWrites.length = 0;
  function FocusedChat() {
    const activate = useSetActiveConversation();
    React.useEffect(() => { activate('old'); }, [activate]);
    return <Capture />;
  }
  await act(async () => { tree = create(<ConversationProvider><FocusedChat /></ConversationProvider>); });
  expect(mockWrites).toEqual([[{ op: 'add', id: 'old' }]]);
  expect(probe.pinnedConversations.map(c => c.id)).toEqual(['old']);
});

test('remote collapse hides only the Pin section and leaves the ordinary feed unchanged', async () => {
  const feed = probe.conversations;
  await act(async () => { mockInbox({ type: 'conversation_pins', seq: 2,
    conversation_ids: ['recent', 'old'], collapsed_ids: ['recent', 'old'] }); });
  expect(probe.pinnedConversations).toEqual([]);
  expect(probe.conversations).toBe(feed);
  expect(probe.conversations.map(c => c.id)).toContain('recent');
  await act(async () => { mockInbox({ type: 'conversation_pins', seq: 3,
    conversation_ids: ['recent', 'old'], collapsed_ids: ['old'] }); });
  expect(probe.pinnedConversations.map(c => c.id)).toEqual(['recent']);
  expect(probe.conversations).toBe(feed);
  expect(mockWrites).toHaveLength(0);
});

test('reconnecting inbox accepts archive rollback and drops callbacks from the closed stream', async () => {
  jest.useFakeTimers();
  try {
    const old = mockInbox;
    await act(async () => {
      old({ type: 'inbox_snapshot' });
      old({ type: 'conversation_archives', epoch: 'archive', seq: 9, conversation_ids: ['recent', 'old'] });
    });
    expect(probe.conversations).toEqual([]);
    expect(probe.archives.archivedIds.has('old')).toBe(true);
    expect(probe.pinIds).toContain('old');

    await act(async () => { mockCloseInbox(); });
    await act(async () => { jest.advanceTimersByTime(1000); });
    expect(mockInbox).not.toBe(old);
    await act(async () => {
      mockInbox({ type: 'inbox_snapshot' });
      mockInbox({ type: 'conversation_archives', epoch: 'archive', seq: 2, conversation_ids: [] });
      old({ type: 'conversation_archives', epoch: 'archive', seq: 10, conversation_ids: ['recent'] });
    });
    expect(probe.conversations.map(c => c.id)).toContain('recent');
    expect(probe.archives.archiveIds).toEqual([]);
    expect(probe.pinIds).toContain('old');
  } finally {
    jest.useRealTimers();
  }
});
