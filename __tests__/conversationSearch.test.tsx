import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { searchConversations, type ConversationListItem } from '../src/api';
import { useConversationSearch } from '../src/hooks/useConversationSearch';

jest.mock('../src/api', () => ({ searchConversations: jest.fn() }));
const request = searchConversations as jest.MockedFunction<typeof searchConversations>;
let state: ReturnType<typeof useConversationSearch>;
let renderer: TestRenderer.ReactTestRenderer;
function Probe({ query, conversations, archived, owner }: {
  query: string;
  conversations: ConversationListItem[];
  archived?: ReadonlySet<string>;
  owner?: object;
}) {
  state = useConversationSearch(conversations, query, archived, owner);
  return null;
}
const rows: ConversationListItem[] = [
  { id: 'Chat-ABC', title: 'Alpha' },
  { id: 'decrypted', title: '私人计划' },
  { id: 'untitled', title: '' },
  { id: 'locked-ABC', title: 'Alpha', locked_reason: 'need_parent' },
];
async function start(query: string, conversations = rows, archived?: ReadonlySet<string>, owner?: object) {
  const element = <Probe query={query} conversations={conversations} archived={archived} owner={owner} />;
  await act(async () => {
    if (renderer) renderer.update(element);
    else renderer = TestRenderer.create(element);
  });
}
async function render(query: string, conversations = rows, archived?: ReadonlySet<string>) {
  await start(query, conversations, archived);
  await act(async () => { jest.runAllTimers(); });
}
beforeEach(() => {
  jest.useFakeTimers();
  request.mockReset();
});
afterEach(async () => {
  await act(async () => { renderer.unmount(); });
  renderer = undefined as unknown as TestRenderer.ReactTestRenderer;
  expect(request).not.toHaveBeenCalled();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('matches local titles and IDs, ignoring case and surrounding query whitespace', async () => {
  await render(' ALpHA ');
  expect(state.rows).toEqual([rows[0]]);
  expect(state.searching).toBe(true);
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

test('keeps all results in order and only shows another batch when requested', async () => {
  const conversations = Array.from({ length: 75 }, (_, i) => ({ id: `id-${i}`, title: `match ${i}` }));
  await render('match', conversations);
  expect(state.rows).toEqual(conversations);
  expect(state.visibleRows).toEqual(conversations.slice(0, 20));
  expect(state.hasMore).toBe(true);
  await act(async () => state.loadMore());
  expect(state.visibleRows).toEqual(conversations.slice(0, 40));
  await act(async () => state.loadMore());
  await act(async () => state.loadMore());
  expect(state.visibleRows).toEqual(conversations);
  expect(state.hasMore).toBe(false);
  const previousRows = state.rows;
  await render('match', conversations);
  expect(state.rows).toBe(previousRows);
  await render('id-74', conversations);
  expect(state.rows).toEqual([conversations[74]]);
  expect(conversations).toHaveLength(75);
});

test('fast scans complete without publishing intermediate progress', async () => {
  await start('Alpha');
  expect(state.pending).toBe(true);
  expect(state.progress).toBeNull();
  await act(async () => { jest.runAllTimers(); });
  expect(state.pending).toBe(false);
  expect(state.progress).toBeNull();
});

test('progress counts visited records and cancels the scan when the query is replaced or cleared', async () => {
  let visited = 0;
  const timerNow = performance.now.bind(performance);
  jest.spyOn(performance, 'now').mockImplementation(() => timerNow() + visited * 0.05);
  const many = Array.from({ length: 10_000 }, (_, i) => ({
    id: String(i),
    get title() {
      visited += 1;
      return i === 0 ? 'replacement' : 'old';
    },
  }));
  await start('old', many);
  expect(visited).toBe(0);
  for (let i = 0; i < 100 && !state.progress; i += 1) {
    await act(async () => { jest.advanceTimersToNextTimer(); });
  }
  expect(state.progress).toEqual({ checked: visited, total: many.length });
  expect(visited).toBeGreaterThan(0);
  expect(visited).toBeLessThan(many.length);
  expect(state.rows).toEqual([]);

  await start('replacement', many);
  expect(state.progress).toBeNull();
  expect(state.rows).toEqual([]);
  await act(async () => { jest.advanceTimersByTime(1); });
  await start('   ', many);
  const cancelledAt = visited;
  await act(async () => { jest.runAllTimers(); });
  expect(visited).toBe(cancelledAt);
  expect(state.searching).toBe(false);
  expect(state.rows).toEqual([]);
});

test('a new account cannot display or finish an old scan even with the same search term', async () => {
  const oldRows = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), title: 'match' }));
  const newRows = [{ id: 'new', title: 'match' }];
  await start('match', oldRows, undefined, {});
  await act(async () => { jest.advanceTimersByTime(1); });
  await start('match', newRows, undefined, {});
  expect(state.rows).toEqual([]);
  await act(async () => { jest.runAllTimers(); });
  expect(state.rows).toEqual(newRows);
});

test('archived rows stay hidden, and inaccessible live titles mark the results incomplete', async () => {
  const conversations: ConversationListItem[] = [
    { id: 'hidden', title: 'match' },
    { id: 'locked', title: 'match', locked_reason: 'need_parent' },
    { id: 'encrypted', title: '[encrypted title]', search_title_unavailable: true },
    { id: 'visible', title: 'match' },
  ];
  await render('match', conversations, new Set(['hidden']));
  expect(state.rows.map(row => row.id)).toEqual(['visible']);
  expect(state.incomplete).toBe(true);
  await render('encrypted', conversations, new Set(['hidden', 'locked', 'encrypted']));
  expect(state.rows).toEqual([]);
  expect(state.incomplete).toBe(false);
});
