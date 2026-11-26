import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  clearComposerDraft,
  ComposerDraftSession,
  composerDraftKey,
  type ComposerDraft,
} from '../src/utils/composerDraft';
import {
  hasActiveAttachmentUpload,
  rebindTransientDraftUploads,
  reconcileRestoredAttachments,
  resetDraftUploadsForTest,
  resolveStagedAttachmentPath,
  setDraftAttachmentFsAdapterForTest,
  stageDraftAttachmentFile,
  startDraftAttachmentUpload,
  subscribeDraftUploadUpdates,
  type DraftAttachmentFsAdapter,
} from '../src/chat/draftAttachments';
import type { Session } from '../src/api';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-blob-util', () => ({ fs: { dirs: { DocumentDir: '' } } }));

const account = { user_id: 'u1', server_base_url: 'https://example.test/' };
const session = { ...account, access_token: 'secret-token' } as Session;
const keyA = composerDraftKey(account, 'conv-a')!;

let tmpRoot = '';
let docDir = '';

function makeRealFsAdapter(getDocDir: () => string): DraftAttachmentFsAdapter {
  return {
    documentDir: getDocDir,
    exists: async p => {
      try {
        await fs.access(p);
        return true;
      } catch {
        return false;
      }
    },
    statSize: async p => {
      const st = await fs.stat(p);
      return st.size;
    },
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
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'flops-draft-att-'));
  docDir = path.join(tmpRoot, 'container-1', 'Documents');
  await fs.mkdir(docDir, { recursive: true });
  setDraftAttachmentFsAdapterForTest(makeRealFsAdapter(() => docDir));
});

afterEach(async () => {
  resetDraftUploadsForTest();
  setDraftAttachmentFsAdapterForTest(null);
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function createSourceFile(name: string, content = 'hello-binary-data'): Promise<string> {
  const filePath = path.join(tmpRoot, name);
  await fs.writeFile(filePath, content);
  return `file://${filePath}`;
}

test('staged file survives iOS container UUID change via relative path and cleans up on upload success', async () => {
  const srcUri = await createSourceFile('picked.jpg', 'jpeg-bytes');
  const staged = await stageDraftAttachmentFile(keyA, 'att-1', srcUri, 'picked.jpg');
  expect(staged).not.toBeNull();

  // Delete original picker temp file (simulating iOS tmp purge on restart).
  await fs.rm(srcUri.replace('file://', ''), { force: true });

  // Simulate iOS container UUID change by moving Documents to container-2.
  const newDocDir = path.join(tmpRoot, 'container-2', 'Documents');
  await fs.mkdir(path.dirname(newDocDir), { recursive: true });
  await fs.rename(docDir, newDocDir);
  docDir = newDocDir;

  // Cold restart reconciliation: interrupted upload with intact staged file becomes retryable error.
  const reconciled = await reconcileRestoredAttachments(keyA, [
    {
      id: 'att-1',
      name: 'picked.jpg',
      mime: 'image/jpeg',
      status: 'uploading',
      localRelPath: staged!.localRelPath,
      sourceUri: srcUri,
    },
  ]);
  expect(reconciled.attachments[0]).toMatchObject({
    id: 'att-1',
    status: 'error',
    canRetry: true,
    error: '上次上传中断，点击重试',
    localRelPath: staged!.localRelPath,
  });
  expect(reconciled.attachments[0].uri).toContain('container-2/Documents/flops-composer-drafts/');

  // Retry succeeds and deletes staged copy; subsequent restore is ready with NO re-upload.
  const updates: Array<[string, any]> = [];
  const unsub = subscribeDraftUploadUpdates(keyA, (id, patch) => {
    updates.push([id, patch]);
  });
  const uploadFn = jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/picked.jpg' });
  await startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: reconciled.attachments[0],
    uploadFn,
  });
  unsub();

  expect(uploadFn).toHaveBeenCalledTimes(1);
  expect(updates[updates.length - 1][1]).toMatchObject({
    status: 'ready',
    url: 'https://cdn.example.test/picked.jpg',
    localRelPath: undefined,
  });
  // Staged file removed after upload succeeded.
  const stagedAbs = resolveStagedAttachmentPath(staged!.localRelPath)!;
  await expect(fs.access(stagedAbs)).rejects.toThrow();

  // Next restore stays ready without triggering any upload.
  const afterReady = await reconcileRestoredAttachments(keyA, [
    {
      id: 'att-1',
      name: 'picked.jpg',
      mime: 'image/jpeg',
      status: 'ready',
      url: 'https://cdn.example.test/picked.jpg',
    },
  ]);
  expect(afterReady.attachments[0]).toMatchObject({
    id: 'att-1',
    status: 'ready',
    url: 'https://cdn.example.test/picked.jpg',
  });
  expect(uploadFn).toHaveBeenCalledTimes(1);
});

test('background upload finishing after switching conversations patches persisted draft cleanly', async () => {
  const srcUri = await createSourceFile('doc.pdf', '%PDF-1.7');
  const draft: ComposerDraft = {
    parts: [{ type: 'text', text: '发给你看' }],
    refs: [],
    attachments: [
      { id: 'att-bg', name: 'doc.pdf', mime: 'application/pdf', status: 'uploading', sourceUri: srcUri },
    ],
  };
  const s = new ComposerDraftSession(keyA);
  await s.restore(() => {});
  s.change(draft, { immediate: true });
  await s.flush();
  s.close(); // User switched away from Conv A!

  let resolveUpload!: (v: { url: string }) => void;
  const uploadFn = jest.fn(
    () =>
      new Promise<{ url: string }>(resolve => {
        resolveUpload = resolve;
      }),
  );

  const running = startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: { id: 'att-bg', name: 'doc.pdf', mime: 'application/pdf', uri: srcUri },
    uploadFn,
  });

  // While still uploading, switching back to Conv A reconnects to live upload (no false error!).
  await new Promise(r => setTimeout(r, 20));
  expect(hasActiveAttachmentUpload(keyA, 'att-bg')).toBe(true);
  const mid = await reconcileRestoredAttachments(keyA, draft.attachments);
  expect(mid.attachments[0].status).toBe('uploading');

  // Finish upload while Conv A is unmounted (no subscribers).
  resolveUpload({ url: 'https://cdn.example.test/doc.pdf' });
  await running;

  // Reopen Conv A: attachment is now ready with COS URL, zero re-upload.
  const s2 = new ComposerDraftSession(keyA);
  const apply = jest.fn();
  await s2.restore(apply);
  s2.close();
  expect(apply.mock.calls[0][0].draft.attachments[0]).toMatchObject({
    id: 'att-bg',
    status: 'ready',
    url: 'https://cdn.example.test/doc.pdf',
  });
});

test('deleting conversation aborts in-flight upload, deletes staged file, and prevents resurrection', async () => {
  const srcUri = await createSourceFile('video.mp4', 'mp4-bytes');
  const draft: ComposerDraft = {
    parts: [],
    refs: [],
    attachments: [{ id: 'att-del', name: 'video.mp4', mime: 'video/mp4', status: 'uploading', sourceUri: srcUri }],
  };
  const s = new ComposerDraftSession(keyA);
  await s.restore(() => {});
  s.change(draft, { immediate: true });
  await s.flush();
  s.close();

  let capturedSignal: AbortSignal | undefined;
  let resolveUpload!: (v: { url: string }) => void;
  const uploadFn = jest.fn((_sess, _file, signal?: AbortSignal) => {
    capturedSignal = signal;
    return new Promise<{ url: string }>(resolve => {
      resolveUpload = resolve;
    });
  });

  const running = startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: { id: 'att-del', name: 'video.mp4', mime: 'video/mp4', uri: srcUri },
    uploadFn,
  });
  await new Promise(r => setTimeout(r, 20));

  // Delete conversation while upload is still in flight.
  await clearComposerDraft(account, 'conv-a');
  expect(capturedSignal?.aborted).toBe(true);
  expect(hasActiveAttachmentUpload(keyA, 'att-del')).toBe(false);

  // Even if the underlying promise later resolves, draft must NOT resurrect.
  resolveUpload({ url: 'https://cdn.example.test/video.mp4' });
  await running;
  expect(await AsyncStorage.getItem(keyA)).toBeNull();
});

test('missing local temp file on cold restart reports clear unrecoverable error (never fakes ready)', async () => {
  const missingUri = `file://${path.join(tmpRoot, 'vanished.png')}`;
  const res = await reconcileRestoredAttachments(keyA, [
    {
      id: 'att-gone',
      name: 'vanished.png',
      mime: 'image/png',
      status: 'uploading',
      localRelPath: 's-missing/att-gone.png',
      sourceUri: missingUri,
    },
  ]);
  expect(res.attachments[0]).toMatchObject({
    id: 'att-gone',
    status: 'error',
    canRetry: false,
    error: '本地文件已失效，请重新选择',
  });
  expect(res.warning).toContain('未能恢复');
});

test('auth failure (401/403) preserves staged file for retry after relogin', async () => {
  const srcUri = await createSourceFile('report.txt', 'report content');
  const updates: Array<[string, any]> = [];
  const unsub = subscribeDraftUploadUpdates(keyA, (id, patch) => {
    updates.push([id, patch]);
  });

  const uploadFn = jest.fn().mockRejectedValue(new Error('登录状态已失效，请重新登录后重试'));
  await startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: { id: 'att-auth', name: 'report.txt', mime: 'text/plain', uri: srcUri },
    uploadFn,
  });
  unsub();

  const last = updates[updates.length - 1][1];
  expect(last).toMatchObject({
    status: 'error',
    error: '登录状态已失效，请重新登录后重试',
    canRetry: true,
  });
  expect(last.localRelPath).toBeTruthy();
  const stagedAbs = resolveStagedAttachmentPath(last.localRelPath)!;
  await expect(fs.access(stagedAbs)).resolves.toBeUndefined();
});

test('rebindTransientDraftUploads delivers in-flight welcome upload to newly created conversation', async () => {
  const srcUri = await createSourceFile('welcome-img.png', 'png-data');
  let resolveUpload!: (v: { url: string }) => void;
  const uploadFn = jest.fn(
    () =>
      new Promise<{ url: string }>(resolve => {
        resolveUpload = resolve;
      }),
  );

  // Upload starts on welcome screen (draftKey = null).
  const running = startDraftAttachmentUpload({
    draftKey: null,
    session,
    attachment: { id: 'att-welcome', name: 'welcome-img.png', mime: 'image/png', uri: srcUri },
    uploadFn,
  });
  await new Promise(r => setTimeout(r, 20));
  expect(hasActiveAttachmentUpload(null, 'att-welcome')).toBe(true);

  // First conversation ID is assigned -> rebind active uploads and subscribe under keyA.
  rebindTransientDraftUploads(keyA);
  expect(hasActiveAttachmentUpload(null, 'att-welcome')).toBe(false);
  expect(hasActiveAttachmentUpload(keyA, 'att-welcome')).toBe(true);

  const received: Array<[string, any]> = [];
  const unsub = subscribeDraftUploadUpdates(keyA, (id, patch) => {
    received.push([id, patch]);
    return true;
  });

  resolveUpload({ url: 'https://cdn.example.test/welcome-img.png' });
  await running;
  unsub();

  expect(received).toHaveLength(1);
  expect(received[0][0]).toBe('att-welcome');
  expect(received[0][1]).toMatchObject({
    status: 'ready',
    url: 'https://cdn.example.test/welcome-img.png',
  });
});

test('micro-race: upload finishing right before reconcile resolves straight to ready without false interrupt', async () => {
  const srcUri = await createSourceFile('race.pdf', '%PDF-race');
  const draft: ComposerDraft = {
    parts: [{ type: 'text', text: 'race' }],
    refs: [],
    attachments: [{ id: 'att-race', name: 'race.pdf', mime: 'application/pdf', status: 'uploading', sourceUri: srcUri }],
  };
  const s = new ComposerDraftSession(keyA);
  await s.restore(() => {});
  s.change(draft, { immediate: true });
  await s.flush();
  s.close();

  // Simulate upload finishing while listener declines (e.g., restore hasn't mounted attachments yet).
  const staleUnsub = subscribeDraftUploadUpdates(keyA, () => false);
  const uploadFn = jest.fn().mockResolvedValue({ url: 'https://cdn.example.test/race.pdf' });
  await startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: { id: 'att-race', name: 'race.pdf', mime: 'application/pdf', uri: srcUri },
    uploadFn,
  });
  staleUnsub();

  // Even if reconcile receives stale 'uploading' snapshot read 1ms earlier, recent outcome yields 'ready'!
  const reconciled = await reconcileRestoredAttachments(keyA, draft.attachments);
  expect(reconciled.attachments[0]).toMatchObject({
    id: 'att-race',
    status: 'ready',
    url: 'https://cdn.example.test/race.pdf',
  });
});

test('Android content:// staging failure keeps auth error message in same session, fails honestly after cold restart', async () => {
  // Simulate cp failing for a restricted content:// URI.
  const baseAdapter = makeRealFsAdapter(() => docDir);
  setDraftAttachmentFsAdapterForTest({
    ...baseAdapter,
    cp: async () => {
      throw new Error('EACCES');
    },
  });

  const updates: Array<[string, any]> = [];
  const unsub = subscribeDraftUploadUpdates(keyA, (id, patch) => {
    updates.push([id, patch]);
    return true;
  });

  const uploadFn = jest.fn().mockRejectedValue(new Error('登录状态已失效，请重新登录后重试'));
  await startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: {
      id: 'att-content',
      name: 'android-doc.pdf',
      mime: 'application/pdf',
      uri: 'content://com.android.providers.downloads.documents/document/42',
    },
    uploadFn,
  });
  unsub();

  expect(updates[updates.length - 1][1]).toMatchObject({
    status: 'error',
    error: '登录状态已失效，请重新登录后重试',
    canRetry: true,
  });

  // After cold restart, content:// permission is gone -> honestly marked unrecoverable.
  resetDraftUploadsForTest();
  const cold = await reconcileRestoredAttachments(keyA, [
    {
      id: 'att-content',
      name: 'android-doc.pdf',
      mime: 'application/pdf',
      status: 'error',
      sourceUri: 'content://com.android.providers.downloads.documents/document/42',
      error: '登录状态已失效，请重新登录后重试',
      canRetry: true,
    },
  ]);
  expect(cold.attachments[0]).toMatchObject({
    id: 'att-content',
    status: 'error',
    canRetry: false,
    error: '本地文件已失效，请重新选择',
  });
});
