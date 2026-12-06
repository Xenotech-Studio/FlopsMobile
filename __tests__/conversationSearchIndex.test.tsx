import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetchConversationIndex, fetchConversationsByIds, type Session } from '../src/api';
import { useConversationSearchIndex } from '../src/hooks/useConversationSearchIndex';
import { clearSnapshot, readSnapshotSync, STALE_MS } from '../src/utils/searchIndexSnapshot';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('../src/api', () => ({ fetchConversationIndex: jest.fn(), fetchConversationsByIds: jest.fn() }));
const index = fetchConversationIndex as jest.MockedFunction<typeof fetchConversationIndex>;
const cards = fetchConversationsByIds as jest.MockedFunction<typeof fetchConversationsByIds>;
const session = { user_id: 'u' } as Session;
let state: ReturnType<typeof useConversationSearchIndex>;
let renderer: TestRenderer.ReactTestRenderer;
function Probe({ account }: { account: Session | null }) {
  state = useConversationSearchIndex(account);
  return null;
}
async function mount(account: Session | null = session) {
  await act(async () => { renderer = TestRenderer.create(<Probe account={account} />); });
}
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  clearSnapshot();
  index.mockResolvedValue([{ id: 'a', updated_at: 1 }]);
  cards.mockResolvedValue([{ id: 'a', title: 'Decrypted', encrypted: true }]);
});
afterEach(async () => {
  await act(async () => { renderer?.unmount(); });
  clearSnapshot();
  jest.useRealTimers();
});

test('startup builds all titles; clean focus is cached and TTL checks only the index', async () => {
  await mount();
  expect(state.rows[0].title).toBe('Decrypted');
  await act(async () => { await state.ensureFresh(); });
  expect(index).toHaveBeenCalledTimes(1);
  jest.setSystemTime(Date.now() + STALE_MS + 1);
  await act(async () => { await state.ensureFresh(); });
  expect(index).toHaveBeenCalledTimes(2);
  expect(cards).toHaveBeenCalledTimes(1);
});

test('dirty is lazy; delta adds, changes and removes missing batch responses', async () => {
  await mount();
  index.mockResolvedValue([{ id: 'a', updated_at: 2 }, { id: 'b', updated_at: 3 }]);
  cards.mockResolvedValue([{ id: 'b', title: 'new' }]);
  await act(async () => { state.markDirty(); });
  expect(index).toHaveBeenCalledTimes(1);
  await act(async () => { await state.ensureFresh(); });
  expect(state.rows.map(row => row.id)).toEqual(['b']);
  index.mockResolvedValue([]);
  await act(async () => { state.markDirty(); await state.ensureFresh(); });
  expect(state.rows).toEqual([]);
  expect(cards).toHaveBeenCalledTimes(2);
});

test('concurrent refreshes share a lock and preserve dirty events during a request', async () => {
  await mount();
  let resolve!: (rows: Array<{ id: string; updated_at: number }>) => void;
  index.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => {
    state.markDirty();
    const first = state.ensureFresh();
    expect(state.ensureFresh()).toBe(first);
    state.markDirty();
    resolve([{ id: 'a', updated_at: 1 }]);
    await first;
  });
  expect(state.dirty).toBe(true);
  expect(index).toHaveBeenCalledTimes(2);
});

test('over 500 rows are batched, uncapped, and persisted with only allowed fields', async () => {
  index.mockResolvedValue(Array.from({ length: 501 }, (_, i) => ({ id: String(i), updated_at: i })));
  cards.mockImplementation(async (_, ids) => ids.map(id => ({ id, title: id,
    cowriter_layout: { private: true }, title_ciphertext: 'secret', k_conv_blob: 'key' })));
  await mount();
  expect(cards.mock.calls.map(call => call[1].length)).toEqual([500, 1]);
  expect(state.rows).toHaveLength(501);
  expect(readSnapshotSync('other')).toBeNull();
  await act(async () => { jest.advanceTimersByTime(800); });
  const raw = await AsyncStorage.getItem('@FlopsMobile/searchIndexSnapshot.v1');
  expect(raw).not.toMatch(/cowriter_layout|title_ciphertext|k_conv_blob/);
  expect(JSON.parse(raw!).rows).toHaveLength(501);
});

test('logout invalidates in-flight responses and clears plaintext cache', async () => {
  await mount();
  let resolve!: (rows: Array<{ id: string; updated_at: number }>) => void;
  index.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  let pending!: Promise<void>;
  await act(async () => { state.markDirty(); pending = state.ensureFresh(); });
  await act(async () => { renderer.update(<Probe account={null} />); });
  await act(async () => { resolve([{ id: 'a', updated_at: 4 }]); await pending; });
  expect(state.rows).toEqual([]);
  expect(readSnapshotSync('u')).toBeNull();
});

test('offline failure keeps cached titles and permits retry', async () => {
  await mount();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  index.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { state.markDirty(); await state.ensureFresh(); });
  expect(state.rows[0].title).toBe('Decrypted');
  expect(state.dirty).toBe(true);
  expect(state.error).toBe('offline');
  expect(state.progress).toBeNull();
  expect(warn).toHaveBeenCalledWith('[ConversationSearchIndex] Sync failed');
  await act(async () => { await state.ensureFresh(); });
  expect(state.dirty).toBe(false);
  expect(state.error).toBeNull();
  warn.mockRestore();
});


test('failed second batch retains successful rows and retries only outstanding cards', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await mount();
  index.mockResolvedValue(Array.from({ length: 800 }, (_, i) => ({ id: String(i), updated_at: i })));
  cards.mockImplementation(async (_, ids) => ids.map(id => ({ id, title: id })));
  cards.mockResolvedValueOnce(Array.from({ length: 500 }, (_, i) => ({ id: String(i), title: 'partial' })));
  cards.mockRejectedValueOnce(new Error('获取搜索卡片失败: 503'));
  await act(async () => { state.markDirty(); await state.ensureFresh(); });
  expect(state.rows).toHaveLength(500);
  expect(state.rows.every(row => row.title === 'partial')).toBe(true);
  expect(state.error).toContain('503');
  expect(state.dirty).toBe(true);
  await act(async () => { await state.ensureFresh(); });
  expect(state.rows).toHaveLength(800);
  expect(state.error).toBeNull();
  expect(state.dirty).toBe(false);
  expect(cards.mock.calls.slice(1).map(call => call[1].length)).toEqual([500, 300, 300]);
  warn.mockRestore();
});

test('same updated_at with a new title_rev refreshes the cached title and persists the revision', async () => {
  index.mockResolvedValue([{ id: 'a', updated_at: 1, title_rev: 0 }]);
  await mount();
  index.mockResolvedValue([{ id: 'a', updated_at: 1, title_rev: 1 }]);
  cards.mockResolvedValue([{ id: 'a', title: 'Renamed' }]);
  await act(async () => { state.markDirty(); await state.ensureFresh(); });
  expect(state.rows[0].title).toBe('Renamed');
  expect(readSnapshotSync('u')?.rows.get('a')).toMatchObject({ updated_at: 1, title_rev: 1 });
  await act(async () => { jest.advanceTimersByTime(800); });
  const raw = await AsyncStorage.getItem('@FlopsMobile/searchIndexSnapshot.v1');
  expect(JSON.parse(raw!).rows[0].title_rev).toBe(1);
  await act(async () => { state.markDirty(); await state.ensureFresh(); });
  expect(cards).toHaveBeenCalledTimes(2);
});

test('TTL catches a rename without a dirty event, including legacy cached rows without title_rev', async () => {
  await mount();
  index.mockResolvedValue([{ id: 'a', updated_at: 1, title_rev: 0 }]);
  cards.mockResolvedValue([{ id: 'a', title: 'Previously renamed' }]);
  jest.setSystemTime(Date.now() + STALE_MS + 1);
  await act(async () => { await state.ensureFresh(); });
  expect(state.rows[0].title).toBe('Previously renamed');
  expect(readSnapshotSync('u')?.rows.get('a')?.title_rev).toBe(0);
  index.mockResolvedValue([{ id: 'a', updated_at: 1, title_rev: 1 }]);
  cards.mockResolvedValue([{ id: 'a', title: 'Renamed again' }]);
  jest.setSystemTime(Date.now() + STALE_MS + 1);
  await act(async () => { await state.ensureFresh(); });
  expect(state.rows[0].title).toBe('Renamed again');
  expect(cards).toHaveBeenCalledTimes(3);
});


test('syncing covers index and card requests, then clears on success and failure', async () => {
  let resolveIndex!: (rows: Awaited<ReturnType<typeof fetchConversationIndex>>) => void;
  let resolveCards!: (rows: Awaited<ReturnType<typeof fetchConversationsByIds>>) => void;
  index.mockReturnValueOnce(new Promise(resolve => { resolveIndex = resolve; }));
  cards.mockReturnValueOnce(new Promise(resolve => { resolveCards = resolve; }));
  await mount();
  expect(state.progress).toEqual({ phase: 'preparing' });
  await act(async () => { resolveIndex([{ id: 'a', updated_at: 1 }]); });
  expect(state.progress).toEqual({ phase: 'updating', done: 0, total: 1 });
  await act(async () => { resolveCards([{ id: 'a', title: 'Ready' }]); });
  expect(state.syncing).toBe(false);
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  let rejectIndex!: (reason: Error) => void;
  index.mockReturnValueOnce(new Promise((_, reject) => { rejectIndex = reject; }));
  let pending!: Promise<void>;
  await act(async () => { state.markDirty(); pending = state.ensureFresh(); });
  expect(state.syncing).toBe(true);
  await act(async () => { rejectIndex(new Error('offline')); await pending; });
  expect(state.syncing).toBe(false);
  expect(state.error).toBe('offline');
  warn.mockRestore();
});

test('an obsolete request cannot clear syncing for a new session', async () => {
  let resolveOld!: (rows: Awaited<ReturnType<typeof fetchConversationIndex>>) => void;
  let resolveNew!: (rows: Awaited<ReturnType<typeof fetchConversationIndex>>) => void;
  index.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  await mount();
  index.mockReturnValueOnce(new Promise(resolve => { resolveNew = resolve; }));
  await act(async () => { renderer.update(<Probe account={{ user_id: 'other' } as Session} />); });
  expect(state.syncing).toBe(true);
  await act(async () => { resolveOld([]); });
  expect(state.syncing).toBe(true);
  await act(async () => { resolveNew([]); });
  expect(state.syncing).toBe(false);
});


test('two concurrent batches publish out of order, preserve snapshots, and bound new requests', async () => {
  const all = Array.from({ length: 1201 }, (_, i) => ({ id: String(i), updated_at: 1 }));
  index.mockResolvedValue(all);
  const releases = new Map<string, () => void>();
  cards.mockImplementation((_, ids) => new Promise(resolve => {
    releases.set(ids[0], () => resolve(ids.filter(id => id !== '0').map(id => ({ id, title: id }))));
  }));
  await mount();
  expect(cards).toHaveBeenCalledTimes(2);
  expect(state.rows).toHaveLength(0);
  expect(state.syncing).toBe(true);
  await act(async () => { releases.get('500')!(); });
  expect(state.rows).toHaveLength(500);
  expect(state.dirty).toBe(true);
  expect(cards).toHaveBeenCalledTimes(3);
  const partial = readSnapshotSync('u');
  await act(async () => { releases.get('1000')!(); });
  expect(state.rows).toHaveLength(701);
  expect(state.progress).toEqual({ phase: 'updating', done: 701, total: 1201 });
  expect(partial?.rows.size).toBe(500);
  expect(state.syncing).toBe(true);
  await act(async () => { releases.get('0')!(); });
  expect(state.rows).toHaveLength(1200);
  expect(state.rows.some(row => row.id === '0')).toBe(false);
  expect(state.rows.some(row => row.id === '500')).toBe(true);
  expect(state.syncing).toBe(false);
  expect(state.dirty).toBe(false);
});

test('a failed batch keeps old rows while a concurrent success deletes only its missing ids', async () => {
  const all = Array.from({ length: 501 }, (_, i) => ({ id: String(i), updated_at: 1 }));
  index.mockResolvedValue(all);
  cards.mockImplementation(async (_, ids) => ids.map(id => ({ id, title: 'old' })));
  await mount();
  index.mockResolvedValue(all.map(row => ({ ...row, updated_at: 2 })));
  let rejectFirst!: (reason: Error) => void;
  let resolveSecond!: (rows: Awaited<ReturnType<typeof fetchConversationsByIds>>) => void;
  cards.mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject; }));
  cards.mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; }));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  let pending!: Promise<void>;
  await act(async () => { state.markDirty(); pending = state.ensureFresh(); });
  await act(async () => { rejectFirst(new Error('503')); });
  expect(state.syncing).toBe(true);
  expect(state.ensureFresh()).toBe(pending);
  await act(async () => { resolveSecond([]); await pending; });
  expect(state.rows).toHaveLength(500);
  expect(state.rows.some(row => row.id === '500')).toBe(false);
  expect(state.rows.every(row => row.title === 'old')).toBe(true);
  expect(state.dirty).toBe(true);
  expect(state.syncing).toBe(false);
  expect(state.error).toBe('503');
  warn.mockRestore();
});

test('logout discards concurrent card responses and never schedules remaining batches', async () => {
  index.mockResolvedValue(Array.from({ length: 1201 }, (_, i) => ({ id: String(i), updated_at: 1 })));
  const releases: Array<() => void> = [];
  cards.mockImplementation((_, ids) => new Promise(resolve => {
    releases.push(() => resolve(ids.map(id => ({ id, title: 'private' }))));
  }));
  await mount();
  expect(cards).toHaveBeenCalledTimes(2);
  await act(async () => { renderer.update(<Probe account={null} />); });
  expect(state.syncing).toBe(false);
  expect(cards.mock.calls[0][2]?.aborted).toBe(true);
  await act(async () => { releases.forEach(resolve => resolve()); });
  expect(cards).toHaveBeenCalledTimes(2);
  expect(state.rows).toEqual([]);
  expect(readSnapshotSync('u')).toBeNull();
});
