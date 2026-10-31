import AsyncStorage from '@react-native-async-storage/async-storage';
import { boundedDraft, clearComposerDraft, ComposerDraftSession, composerDraftKey, DRAFT_DEBOUNCE_MS, DRAFT_MAX_BYTES } from '../src/utils/composerDraft';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
const account = { user_id: 'u1', server_base_url: 'https://example.test/' };
const key = composerDraftKey(account, 'a')!;
const sessions: ComposerDraftSession[] = [];
function open(k = key) { const s = new ComposerDraftSession(k); sessions.push(s); return s; }
async function read(s: ComposerDraftSession) {
  const apply = jest.fn(); await s.restore(apply); return apply;
}
beforeEach(async () => { await AsyncStorage.clear(); jest.useFakeTimers(); jest.clearAllMocks(); });
afterEach(async () => {
  sessions.splice(0).forEach(s => s.close());
  await Promise.resolve(); jest.useRealTimers();
});

test('debounce saves latest text, restoring trims like Desktop', async () => {
  const s = open(); await read(s);
  s.change('one'); jest.advanceTimersByTime(500); s.change(' two ');
  jest.advanceTimersByTime(500); expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS); await s.flush();
  expect(await read(open())).toHaveBeenCalledWith('two');
});
test('switch/unmount flushes original conversation, never copies into the next', async () => {
  const a = open(); await read(a); a.change('A'); a.close();
  const b = open(composerDraftKey(account, 'b')!); expect(await read(b)).toHaveBeenCalledWith('');
  b.change('B'); b.close(); expect(await read(open())).toHaveBeenCalledWith('A');
});
test('cold module restart restores persisted draft without memory', async () => {
  const s = open(); await read(s); s.change('重启\n😀'); await s.flush(); s.close();
  let Fresh!: typeof ComposerDraftSession;
  jest.isolateModules(() => { Fresh = require('../src/utils/composerDraft').ComposerDraftSession; });
  const fresh = new Fresh(key); expect(await read(fresh)).toHaveBeenCalledWith('重启\n😀'); fresh.close();
});
test('send clear cancels pending debounce and survives restart', async () => {
  const s = open(); await read(s); s.change('sent'); s.change('', true);
  jest.runAllTimers(); await s.flush(); expect(await read(open())).toHaveBeenCalledWith('');
});
test('mount empty event does not erase disk; typing before restore wins', async () => {
  await AsyncStorage.setItem(key, 'saved'); const s = open(); s.change('');
  expect(await read(s)).toHaveBeenCalledWith('saved');
  const next = open(); const restored = jest.fn(); const pending = next.restore(restored);
  next.change('new typing'); await pending; expect(restored).not.toHaveBeenCalled();
  await next.flush(); expect(await read(open())).toHaveBeenCalledWith('new typing');
});
test('late restore cannot update an unmounted screen', async () => {
  const s = open(); const apply = jest.fn(); const pending = s.restore(apply); s.close();
  await pending; expect(apply).not.toHaveBeenCalled();
});
test('delete cancels live timers and prevents unmount from resurrecting draft', async () => {
  const s = open(); await read(s); s.change('deleted'); await s.flush(); s.change('pending');
  await clearComposerDraft(account, 'a'); s.change('late native event'); s.close();
  jest.runAllTimers(); expect(await read(open())).toHaveBeenCalledWith('');
});
test('account/server isolation, no welcome draft, UTF-8 20KB ceiling', () => {
  expect(composerDraftKey({ ...account, user_id: 'u2' }, 'a')).not.toBe(key);
  expect(composerDraftKey({ ...account, server_base_url: 'https://other.test' }, 'a')).not.toBe(key);
  expect(composerDraftKey(account, '')).toBeNull(); expect(composerDraftKey(null, 'a')).toBeNull();
  expect(Buffer.byteLength(boundedDraft('😀'.repeat(10000)))).toBe(DRAFT_MAX_BYTES);
  expect(Buffer.byteLength(boundedDraft('中'.repeat(10000)))).toBeLessThanOrEqual(DRAFT_MAX_BYTES);
});
test('storage failure is nonfatal and flush can retry', async () => {
  const s = open(); await read(s); s.change('retry');
  (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await s.flush(); await s.flush(); expect(await read(open())).toHaveBeenCalledWith('retry');
});
