import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  boundedDraft,
  clearComposerDraft,
  ComposerDraftSession,
  composerDraftKey,
  DRAFT_DEBOUNCE_MS,
  DRAFT_MAX_BYTES,
  draftFromEditorState,
  draftFromText,
  draftPlainText,
  draftToSlateDocument,
  EMPTY_COMPOSER_DRAFT,
  legacyComposerDraftKey,
  parseStoredDraftV2,
  patchPersistedDraftAttachment,
  sanitizeDraftRef,
  type ComposerDraft,
  type RestoredComposerDraft,
} from '../src/utils/composerDraft';
import { buildFlowDocFullRef, serializeSlateDocumentToUserMessage, type FlopsRef } from '../src/chat/flopsRefs';
import { buildOutboundChatMessage, readyAttachmentsToFlops, type PendingAttachment } from '../src/chat/composerAttachments';

const { buildConversationRef } = require('../src/chat/conversationReferences.js') as {
  buildConversationRef: (
    conversation: { id: string; encrypted?: boolean; title?: string },
    anchor?: { message_role: 'user' | 'assistant'; msg_id?: string; run_id?: string } | null,
    existing?: FlopsRef[] | Map<string, FlopsRef>,
  ) => FlopsRef;
};

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const account = { user_id: 'u1', server_base_url: 'https://example.test/' };
const key = composerDraftKey(account, 'a')!;
const legacyKey = legacyComposerDraftKey(account, 'a')!;
const sessions: ComposerDraftSession[] = [];

function open(k = key) {
  const s = new ComposerDraftSession(k);
  sessions.push(s);
  return s;
}

async function read(s: ComposerDraftSession): Promise<jest.Mock<void, [RestoredComposerDraft]>> {
  const apply = jest.fn<void, [RestoredComposerDraft]>();
  await s.restore(apply);
  return apply;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(async () => {
  sessions.splice(0).forEach(s => s.close());
  await Promise.resolve();
  jest.useRealTimers();
});

test('debounce saves latest text, restoring trims like Desktop', async () => {
  const s = open();
  await read(s);
  s.change(draftFromText('one'));
  jest.advanceTimersByTime(500);
  s.change(draftFromText(' two '));
  jest.advanceTimersByTime(500);
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  jest.advanceTimersByTime(DRAFT_DEBOUNCE_MS);
  await s.flush();
  const apply = await read(open());
  expect(apply).toHaveBeenCalledTimes(1);
  expect(draftPlainText(apply.mock.calls[0][0].draft)).toBe('two');
});

test('legacy v1 plain text migrates seamlessly and never resurrects after clear or overwrite', async () => {
  await AsyncStorage.setItem(legacyKey, '  旧版文字草稿\n第二行  ');
  const first = open();
  const apply1 = await read(first);
  expect(draftPlainText(apply1.mock.calls[0][0].draft)).toBe('旧版文字草稿\n第二行');

  // Editing writes v2 and removes v1.
  first.change(draftFromText('更新后草稿'), { immediate: true });
  await first.flush();
  expect(await AsyncStorage.getItem(legacyKey)).toBeNull();
  expect(await AsyncStorage.getItem(key)).not.toBeNull();

  // Clearing removes both v2 and v1 so legacy never resurrects.
  await AsyncStorage.setItem(legacyKey, 'should also be cleared');
  first.change(EMPTY_COMPOSER_DRAFT, { explicitClear: true });
  await first.flush();
  expect(await AsyncStorage.getItem(key)).toBeNull();
  expect(await AsyncStorage.getItem(legacyKey)).toBeNull();
  const apply2 = await read(open());
  expect(draftPlainText(apply2.mock.calls[0][0].draft)).toBe('');
});

test('preserves multimodal refs, inline text position, images, and files in exact order', async () => {
  const docRef = buildFlowDocFullRef('doc-123', '项目架构设计文档');
  const convRef = buildConversationRef(
    { id: 'conv-secret', encrypted: true, title: '机密标题绝不可落盘' },
    { message_role: 'assistant', run_id: 'run-42' },
  ) as FlopsRef;

  const refMap = new Map<string, FlopsRef>([
    [docRef.key, docRef],
    [convRef.key, convRef],
  ]);

  // Interleaved text, literal mention text, two ref pills across two lines.
  const editorDoc = [
    {
      type: 'paragraph' as const,
      children: [
        { text: '请先看 ' },
        {
          type: 'ref-pill',
          refKey: docRef.key,
          mention: docRef.mention_text!,
          title: docRef.title!,
          isPointer: true,
          children: [{ text: '' }],
        },
        { text: `（纯字 ${docRef.mention_text} 不应变卡片）` },
      ],
    },
    {
      type: 'paragraph' as const,
      children: [
        { text: '再对比 ' },
        {
          type: 'ref-pill',
          refKey: convRef.key,
          mention: convRef.mention_text!,
          title: convRef.title!,
          isPointer: true,
          children: [{ text: '' }],
        },
        { text: ' 的结论' },
      ],
    },
  ];

  const attachments: PendingAttachment[] = [
    {
      id: 'att-img-1',
      name: 'photo.jpg',
      mime: 'image/jpeg',
      size: 20480,
      status: 'ready',
      url: 'https://cdn.example.test/files/photo.jpg',
    },
    {
      id: 'att-pdf-2',
      name: 'spec.pdf',
      mime: 'application/pdf',
      size: 51200,
      status: 'ready',
      url: 'https://cdn.example.test/files/spec.pdf',
    },
  ];

  const saved = draftFromEditorState(editorDoc as any, refMap, attachments);
  const s = open();
  await read(s);
  s.change(saved, { immediate: true });
  await s.flush();
  s.close();

  // Verify raw AsyncStorage payload contains no secrets or decrypted encrypted-conv title.
  const rawStored = await AsyncStorage.getItem(key);
  expect(rawStored).toBeTruthy();
  expect(rawStored).not.toContain('机密标题绝不可落盘');
  expect(rawStored).not.toMatch(/k_conv_wire|flops_ref_credentials|access_token/i);

  // Cold module restart restore.
  let Fresh!: typeof ComposerDraftSession;
  jest.isolateModules(() => {
    Fresh = require('../src/utils/composerDraft').ComposerDraftSession;
  });
  const fresh = new Fresh(key);
  const apply = jest.fn<void, [RestoredComposerDraft]>();
  await fresh.restore(apply);
  fresh.close();

  const restored = apply.mock.calls[0][0];
  expect(restored.warning).toBeUndefined();
  expect(restored.draft.attachments.map(a => a.id)).toEqual(['att-img-1', 'att-pdf-2']);

  // Hydrate back into editor doc + refMap and verify send serialization matches original.
  const hydrated = draftToSlateDocument(restored.draft);
  expect(hydrated.doc).toHaveLength(2);
  expect((hydrated.doc[0].children[1] as any).type).toBe('ref-pill');
  expect((hydrated.doc[0].children[1] as any).refKey).toBe(docRef.key);
  // Literal text containing mention_text stays plain text, NOT converted to a duplicate pill.
  expect((hydrated.doc[0].children[2] as any).text).toContain(`纯字 ${docRef.mention_text}`);
  expect((hydrated.doc[1].children[1] as any).type).toBe('ref-pill');
  expect((hydrated.doc[1].children[1] as any).refKey).toBe(convRef.key);

  const serialized = serializeSlateDocumentToUserMessage(hydrated.doc, hydrated.refDataByKey);
  expect(serialized.flops_refs).toEqual([docRef, convRef]);
  expect(serialized.content).toBe(
    `请先看 ${docRef.mention_text}（纯字 ${docRef.mention_text} 不应变卡片）\n再对比 ${convRef.mention_text} 的结论`,
  );

  // Verify attachments rebuild exact outbound payload (image_url + flops_attachment in order).
  const outbound = buildOutboundChatMessage(
    serialized.content,
    readyAttachmentsToFlops(restored.draft.attachments as PendingAttachment[]),
  );
  expect(Array.isArray(outbound)).toBe(true);
  expect(outbound).toEqual([
    { type: 'text', text: serialized.content },
    { type: 'image_url', image_url: { url: 'https://cdn.example.test/files/photo.jpg' } },
    {
      type: 'flops_attachment',
      url: 'https://cdn.example.test/files/photo.jpg',
      filename: 'photo.jpg',
      presentation: 'url_only',
      mime_type: 'image/jpeg',
    },
    {
      type: 'flops_attachment',
      url: 'https://cdn.example.test/files/spec.pdf',
      filename: 'spec.pdf',
      presentation: 'url_only',
      mime_type: 'application/pdf',
    },
  ]);
});

test('sanitizeDraftRef strips secret keys and enforces encrypted conversation safety', () => {
  const dirty = {
    key: 'conversation_message:c1:assistant:r1',
    kind: 'conversation_message',
    title: 'SECRET PLAINTEXT TITLE',
    content_md: 'SECRET CONTENT',
    char_count: 99,
    mention_text: '@工作',
    source: {
      conversation_id: 'c1',
      encrypted: true,
      message_role: 'assistant',
      run_id: 'r1',
      k_conv_wire: 'LEAK',
      access_token: 'LEAK',
      secretKey: 'LEAK',
    },
  };
  const clean = sanitizeDraftRef(dirty)!;
  expect(clean.title).toBe('加密对话中的Agent 工作');
  expect(clean.content_md).toBe('');
  expect(clean.char_count).toBe(0);
  expect(clean.source).toEqual({
    conversation_id: 'c1',
    encrypted: true,
    message_role: 'assistant',
    run_id: 'r1',
  });
});

test('corrupted storage JSON, broken refs, and invalid/expired attachments never fake sendable state', () => {
  // 1. Corrupt JSON
  const badJson = parseStoredDraftV2('{not valid json');
  expect(badJson.draft).toEqual(EMPTY_COMPOSER_DRAFT);
  expect(badJson.warning).toContain('损坏');

  // 2. Broken ref pill + invalid ready attachment + expired signed URL
  const pastSec = Math.floor(Date.now() / 1000) - 3600;
  const payload = JSON.stringify({
    version: 2,
    parts: [
      { type: 'text', text: '保留这段文字' },
      { type: 'pill', refKey: 'flowdoc_full:missing', mention: '@坏引用', title: '坏引用', isPointer: true },
    ],
    refs: [
      { key: 'flowdoc_full:missing', kind: 'flowdoc_full', mention_text: '@坏引用', source: {} }, // missing doc_id!
    ],
    attachments: [
      { id: 'bad-url', name: 'bad.png', mime: 'image/png', status: 'ready', url: 'file:///not-remote.png' },
      {
        id: 'expired-cos',
        name: 'old.pdf',
        mime: 'application/pdf',
        status: 'ready',
        url: `https://bucket.cos.ap-shanghai.myqcloud.com/a.pdf?q-sign-time=${pastSec - 600};${pastSec}`,
      },
    ],
  });
  const parsed = parseStoredDraftV2(payload);
  expect(draftPlainText(parsed.draft)).toBe('保留这段文字');
  expect(parsed.draft.refs).toEqual([]);
  expect(parsed.warning).toContain('引用');
  expect(parsed.warning).toContain('附件');
  expect(parsed.draft.attachments).toHaveLength(2);
  expect(parsed.draft.attachments[0]).toMatchObject({
    id: 'bad-url',
    status: 'error',
    canRetry: false,
  });
  expect(parsed.draft.attachments[1]).toMatchObject({
    id: 'expired-cos',
    status: 'error',
    canRetry: false,
  });
  expect(parsed.draft.attachments[1].error).toContain('过期');
});

test('switch/unmount flushes original conversation, never copies into the next', async () => {
  const a = open();
  await read(a);
  a.change(draftFromText('A'));
  a.close();
  const b = open(composerDraftKey(account, 'b')!);
  const applyB = await read(b);
  expect(draftPlainText(applyB.mock.calls[0][0].draft)).toBe('');
  b.change(draftFromText('B'));
  b.close();
  const applyA = await read(open());
  expect(draftPlainText(applyA.mock.calls[0][0].draft)).toBe('A');
});

test('send clear cancels pending debounce and survives restart', async () => {
  const s = open();
  await read(s);
  s.change(draftFromText('sent'));
  s.change(EMPTY_COMPOSER_DRAFT, { explicitClear: true });
  jest.runAllTimers();
  await s.flush();
  const apply = await read(open());
  expect(draftPlainText(apply.mock.calls[0][0].draft)).toBe('');
});

test('mount empty event does not erase disk; post-restore echo skips write; typing before restore wins', async () => {
  await AsyncStorage.setItem(legacyKey, 'saved');
  const s = open();
  s.change(EMPTY_COMPOSER_DRAFT);
  const apply1 = await read(s);
  expect(draftPlainText(apply1.mock.calls[0][0].draft)).toBe('saved');

  // Native setContent echo of exact restored draft does not trigger redundant write.
  (AsyncStorage.setItem as jest.Mock).mockClear();
  s.change(apply1.mock.calls[0][0].draft);
  jest.runAllTimers();
  await s.flush();
  expect(AsyncStorage.setItem).not.toHaveBeenCalled();

  const next = open();
  const restored = jest.fn();
  const pending = next.restore(restored);
  next.change(draftFromText('new typing'));
  await pending;
  expect(restored).not.toHaveBeenCalled();
  await next.flush();
  const apply2 = await read(open());
  expect(draftPlainText(apply2.mock.calls[0][0].draft)).toBe('new typing');
});

test('late restore cannot update an unmounted screen', async () => {
  const s = open();
  const apply = jest.fn();
  const pending = s.restore(apply);
  s.close();
  await pending;
  expect(apply).not.toHaveBeenCalled();
});

test('delete cancels live timers and prevents unmount from resurrecting draft', async () => {
  const s = open();
  await read(s);
  s.change(draftFromText('deleted'));
  await s.flush();
  s.change(draftFromText('pending'));
  await clearComposerDraft(account, 'a');
  s.change(draftFromText('late native event'));
  s.close();
  jest.runAllTimers();
  const apply = await read(open());
  expect(draftPlainText(apply.mock.calls[0][0].draft)).toBe('');
});

test('patchPersistedDraftAttachment updates existing item and never resurrects deleted draft', async () => {
  const draft: ComposerDraft = {
    parts: [{ type: 'text', text: 'hello' }],
    refs: [],
    attachments: [{ id: 'att-1', name: 'a.png', mime: 'image/png', status: 'uploading' }],
  };
  const s = open();
  await read(s);
  s.change(draft, { immediate: true });
  await s.flush();
  s.close();

  const updated = await patchPersistedDraftAttachment(key, 'att-1', cur => ({
    ...cur,
    status: 'ready',
    url: 'https://cdn.example.test/a.png',
  }));
  expect(updated).toBe(true);
  const apply1 = await read(open());
  expect(apply1.mock.calls[0][0].draft.attachments[0]).toMatchObject({
    id: 'att-1',
    status: 'ready',
    url: 'https://cdn.example.test/a.png',
  });

  // Clear draft and verify patch does NOT resurrect it.
  await clearComposerDraft(account, 'a');
  const afterDelete = await patchPersistedDraftAttachment(key, 'att-1', cur => ({
    ...cur,
    status: 'ready',
    url: 'https://cdn.example.test/a.png',
  }));
  expect(afterDelete).toBe(false);
  expect(await AsyncStorage.getItem(key)).toBeNull();
});

test('account/server isolation, no welcome draft, UTF-8 20KB ceiling', () => {
  expect(composerDraftKey({ ...account, user_id: 'u2' }, 'a')).not.toBe(key);
  expect(composerDraftKey({ ...account, server_base_url: 'https://other.test' }, 'a')).not.toBe(key);
  expect(composerDraftKey(account, '')).toBeNull();
  expect(composerDraftKey(null, 'a')).toBeNull();
  expect(Buffer.byteLength(boundedDraft('😀'.repeat(10000)))).toBe(DRAFT_MAX_BYTES);
  expect(Buffer.byteLength(boundedDraft('中'.repeat(10000)))).toBeLessThanOrEqual(DRAFT_MAX_BYTES);
});

test('storage failure is nonfatal and flush can retry', async () => {
  const s = open();
  await read(s);
  s.change(draftFromText('retry'));
  (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('disk'));
  await s.flush();
  await s.flush();
  const apply = await read(open());
  expect(draftPlainText(apply.mock.calls[0][0].draft)).toBe('retry');
});
