import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { searchConversations, type ConversationListItem, type Session } from '../src/api';
import { useConversationSearch } from '../src/hooks/useConversationSearch';

jest.mock('../src/api', () => ({ searchConversations: jest.fn() }));
const request = searchConversations as jest.MockedFunction<typeof searchConversations>;
const session: Session = { user_id: 'u', access_token: 't', server_base_url: 'https://example.test/' };
let state: ReturnType<typeof useConversationSearch>;
let renderer: TestRenderer.ReactTestRenderer;
function Probe({ query, account = session }: { query: string; account?: Session }) {
  state = useConversationSearch(account, query);
  return null;
}
const rows = [{ id: 'a', title: 'alpha' }] as ConversationListItem[];
async function render(query: string, account = session) {
  await act(async () => {
    if (renderer) renderer.update(<Probe query={query} account={account} />);
    else renderer = TestRenderer.create(<Probe query={query} account={account} />);
  });
}
async function tick(ms: number) {
  await act(async () => { jest.advanceTimersByTime(ms); });
}
beforeEach(() => { jest.useFakeTimers(); request.mockReset(); });
afterEach(async () => {
  await act(async () => { renderer.unmount(); });
  renderer = undefined as unknown as TestRenderer.ReactTestRenderer;
  jest.useRealTimers();
});

test('debounces for 300ms, returns results and clears without another request', async () => {
  request.mockResolvedValue(rows);
  await render('a');
  await tick(200);
  await render(' alpha ');
  await tick(299);
  expect(request).not.toHaveBeenCalled();
  expect(state.loading).toBe(true);
  await tick(1);
  expect(request).toHaveBeenCalledWith(session, 'alpha', expect.any(AbortSignal));
  expect(state.rows).toEqual(rows);
  await render('  ');
  expect(state.searching).toBe(false);
  expect(state.rows).toEqual([]);
  await tick(300);
  expect(request).toHaveBeenCalledTimes(1);
});

test('aborts stale requests and ignores late results after query changes', async () => {
  let resolveOld!: (value: ConversationListItem[]) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  request.mockResolvedValueOnce([]);
  await render('old');
  await tick(300);
  const signal = request.mock.calls[0][2];
  await render('new');
  expect(signal?.aborted).toBe(true);
  await tick(300);
  await act(async () => { resolveOld(rows); });
  expect(state.rows).toEqual([]);
  expect(state.loading).toBe(false);
});

test('keeps failure separate from no matches and reissues on account change', async () => {
  request.mockRejectedValueOnce(new Error('offline'));
  await render('alpha');
  await tick(300);
  expect(state.error).toBe('offline');
  request.mockResolvedValueOnce(rows);
  await render('alpha', { ...session, user_id: 'other' });
  expect(state.rows).toEqual([]);
  expect(state.loading).toBe(true);
  await tick(300);
  expect(state.error).toBeNull();
  expect(state.rows).toEqual(rows);
});

test('clear and unmount cancel queued or in-flight searches', async () => {
  await render('a');
  await render('');
  await tick(300);
  expect(request).not.toHaveBeenCalled();
  request.mockImplementation(() => new Promise(() => {}));
  await render('b');
  await tick(300);
  await act(async () => { renderer.unmount(); });
  expect(request.mock.calls[0][2]?.aborted).toBe(true);
});
