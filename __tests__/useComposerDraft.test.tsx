import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type AppStateStatus } from 'react-native';
import { useComposerDraft, type ApplyComposerDraft } from '../src/hooks/useComposerDraft';
import {
  composerDraftKey,
  draftFromText,
  draftPlainText,
  EMPTY_COMPOSER_DRAFT,
  legacyComposerDraftKey,
  type ComposerDraft,
  type ComposerDraftReconciler,
} from '../src/utils/composerDraft';
import { buildFlowDocFullRef } from '../src/chat/flopsRefs';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

let mockBlur: (() => void) | undefined;
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (callback: () => () => void) => {
    require('react').useEffect(() => {
      mockBlur = callback();
      return mockBlur;
    }, [callback]);
  },
}));

const accountA = { user_id: 'u1', server_base_url: 'https://test/' };
const accountB = { user_id: 'u2', server_base_url: 'https://test/' };
let change: ReturnType<typeof useComposerDraft>;
let stateChange: (state: AppStateStatus) => void;

function Composer({
  id,
  apply,
  account = accountA,
  reconcile,
  onCarry,
  onReady,
}: {
  id: string;
  apply: ApplyComposerDraft;
  account?: typeof accountA;
  reconcile?: ComposerDraftReconciler;
  onCarry?: (newKey: string, carried: ComposerDraft) => void;
  onReady?: (key: string) => void;
}) {
  change = useComposerDraft(
    composerDraftKey(account, id),
    apply,
    JSON.stringify([account.server_base_url, account.user_id]),
    reconcile,
    onCarry,
    onReady,
  );
  return null;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, cb) => {
    stateChange = cb;
    return { remove: jest.fn() };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('legacy cold start, multimodal blur, background, switch and send lifecycle', async () => {
  const legacyA = legacyComposerDraftKey(accountA, 'a')!;
  const keyA = composerDraftKey(accountA, 'a')!;
  const keyB = composerDraftKey(accountA, 'b')!;
  await AsyncStorage.setItem(legacyA, 'cold start');

  const apply = jest.fn<void, Parameters<ApplyComposerDraft>>();
  let root!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    root = TestRenderer.create(<Composer id="a" apply={apply} />);
  });
  expect(draftPlainText(apply.mock.calls[apply.mock.calls.length - 1][0].draft)).toBe('cold start');

  // Multimodal edit in conv A (text + FlowDoc ref + ready image) and blur.
  const ref = buildFlowDocFullRef('d1', '设计稿');
  const draftA: ComposerDraft = {
    parts: [
      { type: 'text', text: '看看 ' },
      { type: 'pill', refKey: ref.key, mention: ref.mention_text!, title: ref.title!, isPointer: true },
    ],
    refs: [ref],
    attachments: [
      { id: 'img-1', name: 'a.png', mime: 'image/png', status: 'ready', url: 'https://cdn.test/a.png' },
    ],
  };
  await act(async () => {
    change(draftA, { immediate: true });
    mockBlur?.();
  });

  // Switch to conv B: resets to empty, conv A is persisted.
  await act(async () => {
    root.update(<Composer id="b" apply={apply} />);
  });
  expect(apply.mock.calls[apply.mock.calls.length - 1][0].draft).toEqual(EMPTY_COMPOSER_DRAFT);
  expect(await AsyncStorage.getItem(keyA)).toContain('flowdoc_full:d1');
  expect(await AsyncStorage.getItem(legacyA)).toBeNull();

  // Edit conv B and go to background (inactive).
  await act(async () => {
    change(draftFromText('background draft'));
    stateChange('inactive');
  });
  expect(await AsyncStorage.getItem(keyB)).toContain('background draft');

  // Switch back to conv A: full multimodal draft restores.
  await act(async () => {
    root.update(<Composer id="a" apply={apply} />);
  });
  const restoredA = apply.mock.calls[apply.mock.calls.length - 1][0].draft;
  expect(restoredA.refs).toEqual([ref]);
  expect(restoredA.attachments[0]).toMatchObject({ id: 'img-1', status: 'ready', url: 'https://cdn.test/a.png' });

  // Explicit clear on send removes persisted draft cleanly.
  await act(async () => {
    change(EMPTY_COMPOSER_DRAFT, { explicitClear: true });
  });
  await act(async () => {
    root.unmount();
  });
  expect(await AsyncStorage.getItem(keyA)).toBeNull();
});

test('assigning first conversation ID retains multimodal draft within same account, isolates across accounts', async () => {
  const ref = buildFlowDocFullRef('doc-carry', '需求文档');
  const carryDraft: ComposerDraft = {
    parts: [
      { type: 'text', text: 'next ' },
      { type: 'pill', refKey: ref.key, mention: ref.mention_text!, title: ref.title!, isPointer: true },
    ],
    refs: [ref],
    attachments: [
      { id: 'f1', name: 'notes.pdf', mime: 'application/pdf', status: 'ready', url: 'https://cdn.test/notes.pdf' },
    ],
  };
  const apply = jest.fn<void, Parameters<ApplyComposerDraft>>();
  const onCarry = jest.fn();
  let root!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    root = TestRenderer.create(<Composer id="" apply={apply} onCarry={onCarry} />);
  });
  act(() => {
    change(carryDraft);
  });
  apply.mockClear();

  await act(async () => {
    root.update(<Composer id="created" apply={apply} onCarry={onCarry} />);
  });
  expect(apply).not.toHaveBeenCalled();
  expect(onCarry).toHaveBeenCalledWith(composerDraftKey(accountA, 'created'), carryDraft);
  await act(async () => {
    root.unmount();
  });
  const stored = await AsyncStorage.getItem(composerDraftKey(accountA, 'created')!);
  expect(stored).toContain('doc-carry');
  expect(stored).toContain('notes.pdf');

  // Cross-account switch from welcome screen must NOT carry into account B.
  const apply2 = jest.fn<void, Parameters<ApplyComposerDraft>>();
  await act(async () => {
    root = TestRenderer.create(<Composer id="" account={accountA} apply={apply2} />);
  });
  act(() => {
    change(carryDraft);
  });
  await act(async () => {
    root.update(<Composer id="other" account={accountB} apply={apply2} />);
  });
  expect(await AsyncStorage.getItem(composerDraftKey(accountB, 'other')!)).toBeNull();
  await act(async () => {
    root.unmount();
  });
});

test('slow async reconcile from previous conversation never overwrites newly switched conversation', async () => {
  const keyA = composerDraftKey(accountA, 'slow-a')!;
  const keyB = composerDraftKey(accountA, 'fast-b')!;
  await AsyncStorage.setItem(
    keyA,
    JSON.stringify({
      version: 2,
      parts: [{ type: 'text', text: 'from A' }],
      refs: [],
      attachments: [{ id: 'a1', name: 'a.jpg', mime: 'image/jpeg', status: 'ready', url: 'https://cdn.test/a.jpg' }],
    }),
  );
  await AsyncStorage.setItem(
    keyB,
    JSON.stringify({
      version: 2,
      parts: [{ type: 'text', text: 'from B' }],
      refs: [],
      attachments: [],
    }),
  );

  let releaseSlowA!: () => void;
  const slowGate = new Promise<void>(resolve => {
    releaseSlowA = resolve;
  });
  const reconcile: ComposerDraftReconciler = async (draft, k) => {
    if (k === keyA) await slowGate;
    return { draft };
  };

  const apply = jest.fn<void, Parameters<ApplyComposerDraft>>();
  let root!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    root = TestRenderer.create(<Composer id="slow-a" apply={apply} reconcile={reconcile} />);
  });
  // Switch to B before A's reconcile settles!
  await act(async () => {
    root.update(<Composer id="fast-b" apply={apply} reconcile={reconcile} />);
  });
  expect(draftPlainText(apply.mock.calls[apply.mock.calls.length - 1][0].draft)).toBe('from B');

  // Now release A's stale reconcile: it must NOT overwrite B!
  await act(async () => {
    releaseSlowA();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(draftPlainText(apply.mock.calls[apply.mock.calls.length - 1][0].draft)).toBe('from B');
  await act(async () => {
    root.unmount();
  });
});

test('signals readiness only for the live draft after the asynchronous read', async () => {
  const keyA = composerDraftKey(accountA, 'a')!;
  const keyB = composerDraftKey(accountA, 'b')!;
  const getItem = jest.mocked(AsyncStorage.getItem).getMockImplementation()!;
  let finishFirstRead!: (value: string | null) => void;
  jest.spyOn(AsyncStorage, 'getItem').mockImplementation(key =>
    key === keyA ? new Promise(resolve => { finishFirstRead = resolve; }) : getItem(key),
  );
  await AsyncStorage.setItem(legacyComposerDraftKey(accountA, 'b')!, 'draft for B');
  const onReady = jest.fn();
  const apply = jest.fn<void, Parameters<ApplyComposerDraft>>();
  let root!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    root = TestRenderer.create(<Composer id="a" apply={apply} onReady={onReady} />);
  });
  expect(onReady).not.toHaveBeenCalled();
  await act(async () => {
    root.update(<Composer id="b" apply={apply} onReady={onReady} />);
  });
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(onReady).toHaveBeenCalledWith(keyB);
  expect(draftPlainText(apply.mock.calls[apply.mock.calls.length - 1][0].draft)).toBe('draft for B');
  await act(async () => { finishFirstRead(null); });
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(draftPlainText(apply.mock.calls[apply.mock.calls.length - 1][0].draft)).toBe('draft for B');
  await act(async () => { root.unmount(); });
  jest.mocked(AsyncStorage.getItem).mockImplementation(getItem);
});
