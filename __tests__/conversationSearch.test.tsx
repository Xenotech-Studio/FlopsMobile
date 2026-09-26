import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { searchConversations, type ConversationListItem } from '../src/api';
import { useConversationSearch } from '../src/hooks/useConversationSearch';

jest.mock('../src/api', () => ({ searchConversations: jest.fn() }));
const request = searchConversations as jest.MockedFunction<typeof searchConversations>;
let state: ReturnType<typeof useConversationSearch>;
let renderer: TestRenderer.ReactTestRenderer;
function Probe({ query, conversations }: { query: string; conversations: ConversationListItem[] }) {
  state = useConversationSearch(conversations, query);
  return null;
}
const rows: ConversationListItem[] = [
  { id: 'Chat-ABC', title: 'Alpha' },
  { id: 'decrypted', title: '私人计划' },
  { id: 'untitled', title: '' },
  { id: 'locked-ABC', title: 'Alpha', locked_reason: 'need_parent' },
];
async function render(query: string, conversations = rows) {
  await act(async () => {
    if (renderer) renderer.update(<Probe query={query} conversations={conversations} />);
    else renderer = TestRenderer.create(<Probe query={query} conversations={conversations} />);
  });
}
beforeEach(() => { request.mockReset(); });
afterEach(async () => {
  await act(async () => { renderer.unmount(); });
  renderer = undefined as unknown as TestRenderer.ReactTestRenderer;
  expect(request).not.toHaveBeenCalled();
});

test('matches titles and IDs immediately, ignoring case and surrounding query whitespace', async () => {
  await render(' ALpHA ');
  expect(state.rows).toEqual([rows[0]]);
  expect(state.searching).toBe(true);
  expect(state.loading).toBe(false);
  expect(state.error).toBeNull();
  await render(' cHAT-abC ');
  expect(state.rows).toEqual([rows[0]]);
  await render('missing');
  expect(state.rows).toEqual([]);
  expect(state.searching).toBe(true);
  await render('  ');
  expect(state.rows).toEqual([]);
  expect(state.searching).toBe(false);
});

test('searches decrypted titles and default titles but excludes locked placeholders by title and ID', async () => {
  await render('私人');
  expect(state.rows).toEqual([rows[1]]);
  await render('新对话');
  expect(state.rows).toEqual([rows[2]]);
  await render('abc');
  expect(state.rows).toEqual([rows[0]]);
  await render('locked-ABC');
  expect(state.rows).toEqual([]);
});

test('updates results when the source changes, including title edits, deletion and account replacement', async () => {
  await render('alpha');
  const added = { id: 'new', title: 'alpha two' };
  await render('alpha', [...rows, added]);
  expect(state.rows).toEqual([rows[0], added]);
  await render('alpha', [{ ...rows[0], title: 'renamed' }, added]);
  expect(state.rows).toEqual([added]);
  await render('alpha', [rows[0]]);
  expect(state.rows).toEqual([rows[0]]);
  await render('alpha', []);
  expect(state.rows).toEqual([]);
});

test('searches every supplied conversation without slicing results and memoizes unchanged inputs', async () => {
  const conversations = Array.from({ length: 75 }, (_, i) => ({ id: `id-${i}`, title: `match ${i}` }));
  await render('match', conversations);
  expect(state.rows).toEqual(conversations);
  const previousRows = state.rows;
  await render('match', conversations);
  expect(state.rows).toBe(previousRows);
  await render('id-74', conversations);
  expect(state.rows).toEqual([conversations[74]]);
  expect(conversations).toHaveLength(75);
});
