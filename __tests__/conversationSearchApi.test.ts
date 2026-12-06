jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
import { fetchConversationsByIds, type Session } from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';

jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: async () => null }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));
jest.mock('../src/utils/httpDebugLog', () => ({ fetchWithDebugLog: jest.fn() }));
const request = fetchWithDebugLog as jest.MockedFunction<typeof fetchWithDebugLog>;
const session = { server_base_url: 'https://example.test/', access_token: 'token' } as Session;

test('500 UUIDs travel in a JSON POST body with a fixed URL and return a bare card array', async () => {
  const ids = Array.from({ length: 500 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`);
  const rows = [{ id: ids[0], title: 'Found' }];
  request.mockResolvedValueOnce({ ok: true, json: async () => rows } as Response);
  expect(await fetchConversationsByIds(session, ids)).toEqual(rows);
  expect(request).toHaveBeenLastCalledWith('https://example.test/api/conversations/by_ids', {
    method: 'POST',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  }, { omitResponseBody: true });
});

test('HTTP status is preserved for sync diagnostics', async () => {
  request.mockResolvedValueOnce({ ok: false, status: 413 } as Response);
  await expect(fetchConversationsByIds(session, ['a'])).rejects.toThrow('413');
});

test('cards with encrypted titles and no local key are marked unavailable', async () => {
  const rows = [{ id: 'a', encrypted: true, title: '[encrypted title]', title_ciphertext: 'synthetic' }];
  request.mockResolvedValueOnce({ ok: true, json: async () => rows } as Response);
  expect(await fetchConversationsByIds(session, ['a'])).toEqual([
    { ...rows[0], search_title_unavailable: true },
  ]);
});

test('archive sync fetches the owner snapshot and updates one conversation', async () => {
  const { conversationArchives } = require('../src/api') as typeof import('../src/api');
  const initial = { conversation_ids: [], seq: 0 };
  const archived = { conversation_ids: ['conv/a'], seq: 1 };
  request.mockResolvedValueOnce({ ok: true, json: async () => initial } as Response);
  expect(await conversationArchives(session)).toEqual(initial);
  expect(request).toHaveBeenLastCalledWith('https://example.test/api/user/conversation-archives', {
    method: 'GET',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  });
  request.mockResolvedValueOnce({ ok: true, json: async () => archived } as Response);
  expect(await conversationArchives(session, { id: 'conv/a', archived: true })).toEqual(archived);
  expect(request).toHaveBeenLastCalledWith('https://example.test/api/user/conversation-archives/conv%2Fa', {
    method: 'PUT',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  });
  request.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
  await expect(conversationArchives(session, { id: 'missing', archived: false })).rejects.toThrow('404');
});
