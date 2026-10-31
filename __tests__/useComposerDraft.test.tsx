import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type AppStateStatus } from 'react-native';
import { useComposerDraft } from '../src/hooks/useComposerDraft';
import { composerDraftKey } from '../src/utils/composerDraft';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
let mockBlur: (() => void) | undefined;
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (callback: () => (() => void)) => {
    require('react').useEffect(() => { mockBlur = callback(); return mockBlur; }, [callback]);
  },
}));
const account = { user_id: 'u', server_base_url: 'https://test/' };
let change: ReturnType<typeof useComposerDraft>;
let stateChange: (state: AppStateStatus) => void;
function Composer({ id, apply }: { id: string; apply: (text: string) => void }) {
  change = useComposerDraft(composerDraftKey(account, id), apply);
  return null;
}
beforeEach(async () => {
  await AsyncStorage.clear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, cb) => {
    stateChange = cb; return { remove: jest.fn() };
  });
});
afterEach(() => { jest.restoreAllMocks(); });

test('native mount empty, navigation blur, background, switch and send lifecycle', async () => {
  const a = composerDraftKey(account, 'a')!;
  await AsyncStorage.setItem(a, 'cold start');
  const apply = jest.fn(); let root!: TestRenderer.ReactTestRenderer;
  await act(async () => { root = TestRenderer.create(<Composer id="a" apply={apply} />); });
  expect(apply).toHaveBeenLastCalledWith('cold start');
  act(() => { change('blur draft'); mockBlur?.(); });
  await act(async () => { root.update(<Composer id="b" apply={apply} />); });
  expect(apply).toHaveBeenLastCalledWith('');
  expect(await AsyncStorage.getItem(a)).toBe('blur draft');
  await act(async () => { change('background draft'); stateChange('inactive'); });
  expect(await AsyncStorage.getItem(composerDraftKey(account, 'b')!)).toBe('background draft');
  await act(async () => { root.update(<Composer id="a" apply={apply} />); });
  expect(apply).toHaveBeenLastCalledWith('blur draft');
  await act(async () => { change('', true); });
  await act(async () => { root.unmount(); });
  expect(await AsyncStorage.getItem(a)).toBeNull();
});

test('assigning first conversation ID retains typing while first message is in flight', async () => {
  const apply = jest.fn(); let root!: TestRenderer.ReactTestRenderer;
  await act(async () => { root = TestRenderer.create(<Composer id="" apply={apply} />); });
  act(() => { change('next unsent message'); });
  apply.mockClear();
  await act(async () => { root.update(<Composer id="created" apply={apply} />); });
  expect(apply).not.toHaveBeenCalled();
  await act(async () => { root.unmount(); });
  expect(await AsyncStorage.getItem(composerDraftKey(account, 'created')!)).toBe('next unsent message');
});
