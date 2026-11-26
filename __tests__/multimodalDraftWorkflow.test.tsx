import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import {
  clearComposerDraft,
  composerDraftKey,
  draftFromEditorState,
  draftToSlateDocument,
  EMPTY_COMPOSER_DRAFT,
  legacyComposerDraftKey,
} from '../src/utils/composerDraft';
import { useComposerDraft } from '../src/hooks/useComposerDraft';
import {
  cancelDraftAttachmentUpload,
  pendingFromDraftAttachment,
  rebindTransientDraftUploads,
  reconcileRestoredAttachments,
  resetDraftUploadsForTest,
  setDraftAttachmentFsAdapterForTest,
  startDraftAttachmentUpload,
  subscribeDraftUploadUpdates,
  type DraftAttachmentFsAdapter,
} from '../src/chat/draftAttachments';
import {
  buildOutboundChatMessage,
  readyAttachmentsToFlops,
  type PendingAttachment,
} from '../src/chat/composerAttachments';
import {
  buildFlowDocFullRef,
  serializeSlateDocumentToUserMessage,
  type FlopsRef,
} from '../src/chat/flopsRefs';
import {
  slateDocumentToContent,
  type SlateDocument,
} from '../src/flowdoc-native-input/FlowDocSlateAdapter';
import type { FlowDocContent } from '../src/flowdoc-native-input/FlowDocInput';
import { startInputPresentation } from '../src/utils/inputPresentation';
import type { Session } from '../src/api';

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
jest.mock('react-native-blob-util', () => ({ fs: { dirs: { DocumentDir: '' } } }));
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (callback: () => (() => void) | void) => {
    require('react').useEffect(() => callback(), [callback]);
  },
}));

/**
 * Mirrors ChatScreen's exact composer + native FlowDocInput echo + attachment upload wiring,
 * exercising real AsyncStorage, real temp-dir filesystem, native setContent async echo,
 * iPhone remount & iPad in-place switching, send/fail semantics, and cold restarts.
 */
type ComposerHarnessHandle = {
  getState: () => {
    doc: SlateDocument;
    refs: FlopsRef[];
    attachments: PendingAttachment[];
    warning: string;
    error: string;
    sent: Array<{ message: unknown; flops_refs: unknown[] }>;
  };
  typeText: (doc: SlateDocument) => void;
  insertRef: (ref: FlopsRef, prefixText?: string, suffixText?: string) => void;
  addAttachment: (
    file: { id: string; uri: string; name: string; mime: string; size?: number },
    uploadFn: (
      sess: Session,
      file: { uri: string; name: string; mime: string },
      signal?: AbortSignal,
    ) => Promise<{ url: string }>,
  ) => Promise<void>;
  retryAttachment: (
    id: string,
    uploadFn: (
      sess: Session,
      file: { uri: string; name: string; mime: string },
      signal?: AbortSignal,
    ) => Promise<{ url: string }>,
  ) => Promise<void>;
  send: () => boolean;
};

function ComposerHarness({
  session,
  conversationId,
  handleRef,
}: {
  session: Session;
  conversationId: string;
  handleRef: React.MutableRefObject<ComposerHarnessHandle | null>;
}) {
  const [composerDoc, setComposerDoc] = useState<SlateDocument>([
    { type: 'paragraph', children: [{ text: '' }] },
  ]);
  const composerDocRef = useRef<SlateDocument>(composerDoc);
  const composerRefDataByKeyRef = useRef<Map<string, FlopsRef>>(new Map());
  const [_pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');
  const sentRef = useRef<Array<{ message: unknown; flops_refs: unknown[] }>>([]);

  const draftKey = composerDraftKey(session, conversationId);
  const draftKeyRef = useRef<string | null>(draftKey);
  draftKeyRef.current = draftKey;

  const updateDraftRef = useRef<ReturnType<typeof useComposerDraft> | null>(null);

  // Simulates native FlowDocInputView.setContentJson async emitContentChange() echo!
  const emitNativeEcho = useCallback((content: FlowDocContent) => {
    const { doc } = draftToSlateDocument({
      parts: content.map(p =>
        p.type === 'pill'
          ? {
              type: 'pill',
              refKey: p.refKey,
              mention: p.mention,
              title: p.title,
              isPointer: p.isPointer,
            }
          : { type: 'text', text: p.type === 'text' ? p.text : '' },
      ),
      refs: [...composerRefDataByKeyRef.current.values()],
      attachments: [],
    });
    queueMicrotask(() => {
      composerDocRef.current = doc;
      setComposerDoc(doc);
      updateDraftRef.current?.(
        draftFromEditorState(doc, composerRefDataByKeyRef.current, pendingAttachmentsRef.current),
      );
    });
  }, []);

  const updateComposerDraft = useComposerDraft(
    draftKey,
    (restored, meta) => {
      const { doc, refDataByKey, content } = draftToSlateDocument(restored.draft);
      const nextAtts = restored.draft.attachments.map(pendingFromDraftAttachment);
      composerDocRef.current = doc;
      composerRefDataByKeyRef.current = refDataByKey;
      pendingAttachmentsRef.current = nextAtts;
      setComposerDoc(doc);
      setPendingAttachments(nextAtts);
      setWarning(meta.isReset ? '' : restored.warning || '');
      emitNativeEcho(content);
    },
    JSON.stringify([session.server_base_url, session.user_id]),
    async (draft, key) => {
      if (!draft.attachments.length) return { draft };
      const reconciled = await reconcileRestoredAttachments(key, draft.attachments);
      return {
        draft: { ...draft, attachments: reconciled.draftAttachments },
        ...(reconciled.warning ? { warning: reconciled.warning } : {}),
      };
    },
    newKey => {
      rebindTransientDraftUploads(newKey);
    },
  );
  updateDraftRef.current = updateComposerDraft;

  const commitAttachments = useCallback(
    (updater: (prev: PendingAttachment[]) => PendingAttachment[]) => {
      const next = updater(pendingAttachmentsRef.current);
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
      updateComposerDraft(
        draftFromEditorState(composerDocRef.current, composerRefDataByKeyRef.current, next),
        { immediate: true },
      );
    },
    [updateComposerDraft],
  );

  useLayoutEffect(() => {
    const subscribedKey = draftKey;
    return subscribeDraftUploadUpdates(subscribedKey, (attId, patch) => {
      if (draftKeyRef.current !== subscribedKey) return false;
      if (!pendingAttachmentsRef.current.some(a => a.id === attId)) return false;
      commitAttachments(prev =>
        prev.map(a => {
          if (a.id !== attId) return a;
          const next: PendingAttachment = { ...a };
          if ('status' in patch && patch.status !== undefined) next.status = patch.status;
          if ('url' in patch) next.url = patch.url;
          if ('uri' in patch) next.uri = patch.uri;
          if ('localRelPath' in patch) next.localRelPath = patch.localRelPath;
          if ('error' in patch) next.error = patch.error;
          if ('canRetry' in patch) next.canRetry = patch.canRetry;
          return next;
        }),
      );
      return true;
    });
  }, [draftKey, commitAttachments]);

  handleRef.current = {
    getState: () => ({
      doc: composerDocRef.current,
      refs: [...composerRefDataByKeyRef.current.values()],
      attachments: pendingAttachmentsRef.current,
      warning,
      error,
      sent: sentRef.current,
    }),
    typeText: doc => {
      composerDocRef.current = doc;
      setComposerDoc(doc);
      updateComposerDraft(
        draftFromEditorState(doc, composerRefDataByKeyRef.current, pendingAttachmentsRef.current),
        { immediate: true },
      );
    },
    insertRef: (ref, prefixText = '', suffixText = ' ') => {
      composerRefDataByKeyRef.current.set(ref.key, ref);
      const prevChildren = composerDocRef.current[0]?.children || [];
      const nextDoc: SlateDocument = [
        {
          type: 'paragraph',
          children: [
            ...prevChildren.filter(n => (n as any).type === 'ref-pill' || (n as any).text !== ''),
            ...(prefixText ? [{ text: prefixText } as any] : []),
            {
              type: 'ref-pill',
              refKey: ref.key,
              mention: ref.mention_text || `@${ref.title || ''}`,
              title: ref.title || '',
              isPointer: !ref.content_md,
              children: [{ text: '' }],
            } as any,
            ...(suffixText ? [{ text: suffixText } as any] : []),
          ],
        },
      ];
      composerDocRef.current = nextDoc;
      setComposerDoc(nextDoc);
      updateComposerDraft(
        draftFromEditorState(nextDoc, composerRefDataByKeyRef.current, pendingAttachmentsRef.current),
        { immediate: true },
      );
      // Verify FlowDocContent round-trip stays valid.
      expect(slateDocumentToContent(nextDoc).some(p => p.type === 'pill' && p.refKey === ref.key)).toBe(true);
    },
    addAttachment: async (file, uploadFn) => {
      const nextItem: PendingAttachment = {
        id: file.id,
        name: file.name,
        mime: file.mime,
        size: file.size,
        uri: file.uri,
        status: 'uploading',
      };
      commitAttachments(prev => [...prev, nextItem]);
      await startDraftAttachmentUpload({
        draftKey: draftKeyRef.current,
        session,
        attachment: nextItem,
        uploadFn,
      });
    },
    retryAttachment: async (id, uploadFn) => {
      const target = pendingAttachmentsRef.current.find(a => a.id === id);
      if (!target || !target.canRetry) return;
      commitAttachments(prev =>
        prev.map(a => (a.id === id ? { ...a, status: 'uploading', error: undefined } : a)),
      );
      await startDraftAttachmentUpload({
        draftKey: draftKeyRef.current,
        session,
        attachment: target,
        uploadFn,
      });
    },
    send: () => {
      const unready = pendingAttachmentsRef.current.filter(a => a.status !== 'ready' || !a.url);
      if (unready.length > 0) {
        setError(
          unready.some(a => a.status === 'error')
            ? '有附件上传失败或已失效，请重试、重选或移除后再发送'
            : '附件尚未上传完成，请处理后再发送',
        );
        return false;
      }
      const ser = serializeSlateDocumentToUserMessage(
        composerDocRef.current,
        composerRefDataByKeyRef.current,
      );
      const ready = readyAttachmentsToFlops(pendingAttachmentsRef.current);
      if (!ser.content.trim() && !ser.flops_refs.length && !ready.length) return false;
      const outbound = buildOutboundChatMessage(ser.content.trim(), ready);
      startInputPresentation(
        {
          id: 'msg-1',
          conversationId,
          message: outbound,
          flops_refs: ser.flops_refs,
          direct_input: true,
          createdAt: Date.now(),
        },
        () => {
          for (const att of pendingAttachmentsRef.current) {
            cancelDraftAttachmentUpload(draftKeyRef.current, att.id, att.localRelPath);
          }
          pendingAttachmentsRef.current = [];
          setPendingAttachments([]);
          setWarning('');
          setError('');
          const emptyDoc: SlateDocument = [{ type: 'paragraph', children: [{ text: '' }] }];
          composerDocRef.current = emptyDoc;
          composerRefDataByKeyRef.current = new Map();
          updateComposerDraft(EMPTY_COMPOSER_DRAFT, { explicitClear: true, immediate: true });
          setComposerDoc(emptyDoc);
        },
        item => {
          sentRef.current.push({ message: item.message, flops_refs: item.flops_refs });
        },
      );
      return true;
    },
  };

  return null;
}

const sessionA = {
  user_id: 'user-a',
  server_base_url: 'https://server-a.invalid/',
  access_token: 'tok-secret-a',
} as Session;
const sessionB = {
  user_id: 'user-b',
  server_base_url: 'https://server-a.invalid/',
  access_token: 'tok-secret-b',
} as Session;

let tmpRoot = '';
let docDir = '';

function makeFs(getDir: () => string): DraftAttachmentFsAdapter {
  return {
    documentDir: getDir,
    exists: async p => {
      try {
        await fs.access(p);
        return true;
      } catch {
        return false;
      }
    },
    statSize: async p => (await fs.stat(p)).size,
    mkdir: async p => {
      await fs.mkdir(p, { recursive: true });
    },
    cp: async (src, dest) => {
      await fs.copyFile(src, dest);
    },
    unlink: async p => {
      await fs.rm(p, { recursive: true, force: true });
    },
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetDraftUploadsForTest();
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'flops-e2e-workflow-'));
  docDir = path.join(tmpRoot, 'Documents');
  await fs.mkdir(docDir, { recursive: true });
  setDraftAttachmentFsAdapterForTest(makeFs(() => docDir));
  jest.spyOn(AppState, 'addEventListener').mockImplementation(() => ({ remove: jest.fn() }));
});

afterEach(async () => {
  resetDraftUploadsForTest();
  setDraftAttachmentFsAdapterForTest(null);
  jest.restoreAllMocks();
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function flushAll() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 15));
    }
  });
}

test('full iPhone remount & iPad in-place switch + cold restart + blocked/retry/success send + isolation', async () => {
  // Seed legacy v1 plain-text draft in conv-legacy to verify backwards compatibility.
  await AsyncStorage.setItem(legacyComposerDraftKey(sessionA, 'conv-legacy')!, '旧版纯文本草稿');

  const imgPath = path.join(tmpRoot, 'shot.png');
  const pdfPath = path.join(tmpRoot, 'design.pdf');
  await fs.writeFile(imgPath, 'png-binary');
  await fs.writeFile(pdfPath, '%PDF-binary');

  const handleRef: React.MutableRefObject<ComposerHarnessHandle | null> = { current: null };
  let root!: TestRenderer.ReactTestRenderer;

  // 1. Mount Conv A (iPhone/iPad) and compose text + FlowDoc ref + encrypted Conv ref + ready image + failing PDF.
  await act(async () => {
    root = TestRenderer.create(
      <ComposerHarness session={sessionA} conversationId="conv-1" handleRef={handleRef} />,
    );
  });
  await flushAll();

  const docRef = buildFlowDocFullRef('doc-99', '产品规划');
  const convRef = buildConversationRef(
    { id: 'enc-conv-7', encrypted: true, title: '不可泄漏的加密标题' },
    { message_role: 'user', msg_id: 'm-1' },
  );

  const uploadImg = jest.fn().mockResolvedValue({ url: 'https://cos.invalid/shot.png' });
  const uploadPdfFail = jest.fn().mockRejectedValue(new Error('登录状态已失效，请重新登录后重试'));

  await act(async () => {
    handleRef.current!.insertRef(docRef, '先看 ', ' 再核对 ');
    handleRef.current!.insertRef(convRef, '', ' 细节');
    await handleRef.current!.addAttachment(
      { id: 'att-img', uri: `file://${imgPath}`, name: 'shot.png', mime: 'image/png', size: 10 },
      uploadImg,
    );
    await handleRef.current!.addAttachment(
      { id: 'att-pdf', uri: `file://${pdfPath}`, name: 'design.pdf', mime: 'application/pdf', size: 11 },
      uploadPdfFail,
    );
  });
  await flushAll();

  expect(handleRef.current!.getState().attachments.map(a => `${a.id}:${a.status}`)).toEqual([
    'att-img:ready',
    'att-pdf:error',
  ]);

  // 2. Sending while PDF is in error MUST block and preserve full draft intact!
  await act(async () => {
    expect(handleRef.current!.send()).toBe(false);
  });
  await flushAll();
  expect(handleRef.current!.getState().error).toContain('重试、重选或移除');
  expect(handleRef.current!.getState().refs).toHaveLength(2);
  expect(handleRef.current!.getState().attachments).toHaveLength(2);

  // 3. iPad-style in-place switch to conv-legacy: restores legacy v1 draft, does NOT leak Conv 1.
  await act(async () => {
    root.update(<ComposerHarness session={sessionA} conversationId="conv-legacy" handleRef={handleRef} />);
  });
  await flushAll();
  expect(
    serializeSlateDocumentToUserMessage(
      handleRef.current!.getState().doc,
      new Map(handleRef.current!.getState().refs.map(r => [r.key, r])),
    ).content,
  ).toBe('旧版纯文本草稿');
  expect(handleRef.current!.getState().attachments).toEqual([]);

  // 4. iPhone-style unmount + cold app restart (reset module upload memory + delete original picker temp files!).
  await act(async () => {
    root.unmount();
  });
  await flushAll();
  resetDraftUploadsForTest();
  await fs.rm(imgPath, { force: true });
  await fs.rm(pdfPath, { force: true });

  // Verify privacy: persisted storage never contains access token or encrypted conversation title.
  const rawStored = await AsyncStorage.getItem(composerDraftKey(sessionA, 'conv-1')!);
  expect(rawStored).toBeTruthy();
  expect(rawStored).not.toContain('不可泄漏的加密标题');
  expect(rawStored).not.toContain('tok-secret-a');

  // 5. Cross-account isolation: user-b opening same conversation ID sees empty composer.
  await act(async () => {
    root = TestRenderer.create(
      <ComposerHarness session={sessionB} conversationId="conv-1" handleRef={handleRef} />,
    );
  });
  await flushAll();
  expect(handleRef.current!.getState().refs).toEqual([]);
  expect(handleRef.current!.getState().attachments).toEqual([]);
  await act(async () => {
    root.unmount();
  });

  // 6. Cold-restart reopen Conv 1 as user-a:
  //    - Both refs restored as usable FlopsRef objects + inline ref-pills (surviving native echo!)
  //    - Image restored as 'ready' with ZERO duplicate upload
  //    - PDF restored as 'error' with canRetry=true via staged sandbox file (even though original picker file was deleted!)
  await act(async () => {
    root = TestRenderer.create(
      <ComposerHarness session={sessionA} conversationId="conv-1" handleRef={handleRef} />,
    );
  });
  await flushAll();

  const restoredState = handleRef.current!.getState();
  expect(restoredState.refs.map(r => r.key)).toEqual([docRef.key, convRef.key]);
  expect(restoredState.attachments[0]).toMatchObject({
    id: 'att-img',
    status: 'ready',
    url: 'https://cos.invalid/shot.png',
  });
  expect(restoredState.attachments[1]).toMatchObject({
    id: 'att-pdf',
    status: 'error',
    canRetry: true,
    error: '登录状态已失效，请重新登录后重试',
  });
  expect(uploadImg).toHaveBeenCalledTimes(1); // Never re-uploaded!

  // 7. Retry PDF upload succeeds -> send succeeds -> payload carries both original refs + image + PDF -> draft cleared!
  const uploadPdfOk = jest.fn().mockResolvedValue({ url: 'https://cos.invalid/design.pdf' });
  await act(async () => {
    await handleRef.current!.retryAttachment('att-pdf', uploadPdfOk);
  });
  await flushAll();
  expect(uploadPdfOk).toHaveBeenCalledTimes(1);

  await act(async () => {
    expect(handleRef.current!.send()).toBe(true);
  });
  await flushAll();

  const sent = handleRef.current!.getState().sent;
  expect(sent).toHaveLength(1);
  expect(sent[0].flops_refs).toEqual([docRef, convRef]);
  expect(sent[0].message).toEqual([
    { type: 'text', text: `先看 ${docRef.mention_text} 再核对 ${convRef.mention_text} 细节` },
    { type: 'image_url', image_url: { url: 'https://cos.invalid/shot.png' } },
    {
      type: 'flops_attachment',
      url: 'https://cos.invalid/shot.png',
      filename: 'shot.png',
      presentation: 'url_only',
      mime_type: 'image/png',
    },
    {
      type: 'flops_attachment',
      url: 'https://cos.invalid/design.pdf',
      filename: 'design.pdf',
      presentation: 'url_only',
      mime_type: 'application/pdf',
    },
  ]);

  // Unmount and verify sent draft does NOT resurrect!
  await act(async () => {
    root.unmount();
  });
  await flushAll();
  expect(await AsyncStorage.getItem(composerDraftKey(sessionA, 'conv-1')!)).toBeNull();

  // Delete conv-legacy and verify v1 key is gone.
  await clearComposerDraft(sessionA, 'conv-legacy');
  expect(await AsyncStorage.getItem(legacyComposerDraftKey(sessionA, 'conv-legacy')!)).toBeNull();
});
