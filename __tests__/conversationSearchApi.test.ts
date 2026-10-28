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
  });
});

test('HTTP status is preserved for sync diagnostics', async () => {
  request.mockResolvedValueOnce({ ok: false, status: 413 } as Response);
  await expect(fetchConversationsByIds(session, ['a'])).rejects.toThrow('413');
});
