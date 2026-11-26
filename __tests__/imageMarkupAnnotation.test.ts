import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  applyAnnotatedAttachmentReplacement,
  buildMarkupCompositorHtml,
  buildSmoothSvgPath,
  computeContainRect,
  computeExportDimensions,
  computeStrokeWidthPx,
  imageNormToRectPoint,
  MARKUP_RED_COLOR,
  resolvePendingImagePreviewUri,
  screenPointToImageNorm,
} from '../src/components/imageViewer/imageMarkupMath';
import {
  buildOutboundChatMessage,
  readyAttachmentsToFlops,
  type PendingAttachment,
} from '../src/chat/composerAttachments';
import {
  cancelDraftAttachmentUpload,
  reconcileRestoredAttachments,
  resetDraftUploadsForTest,
  setDraftAttachmentFsAdapterForTest,
  stageAnnotatedAttachmentBase64,
  startDraftAttachmentUpload,
  subscribeDraftUploadUpdates,
  type DraftAttachmentFsAdapter,
} from '../src/chat/draftAttachments';
import { composerDraftKey } from '../src/utils/composerDraft';
import type { Session } from '../src/api';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-blob-util', () => ({ fs: { dirs: { DocumentDir: '' } } }));

const account = { user_id: 'u-markup', server_base_url: 'https://example.test/' };
const session = { ...account, access_token: 'tok' } as Session;
const keyA = composerDraftKey(account, 'conv-a')!;
const keyB = composerDraftKey(account, 'conv-b')!;

let tmpRoot = '';
let docDir = '';

function makeFsAdapter(getDocDir: () => string): DraftAttachmentFsAdapter {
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
    writeBase64: async (p, b64) => {
      await fs.writeFile(p, Buffer.from(b64, 'base64'));
    },
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetDraftUploadsForTest();
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'flops-markup-'));
  docDir = path.join(tmpRoot, 'Documents');
  await fs.mkdir(docDir, { recursive: true });
  setDraftAttachmentFsAdapterForTest(makeFsAdapter(() => docDir));
});

afterEach(async () => {
  resetDraftUploadsForTest();
  setDraftAttachmentFsAdapterForTest(null);
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('contain rect and coordinate mapping remain exact across portrait, landscape rotation, and zoom/pan', () => {
  // Portrait phone (400x800) displaying 1600x800 landscape image -> 400x200 centered at y=300
  const portraitRect = computeContainRect(400, 800, 1600, 800);
  expect(portraitRect).toEqual({ x: 0, y: 300, width: 400, height: 200 });

  // Center of image maps to (0.5, 0.5)
  const centerNorm = screenPointToImageNorm(200, 400, portraitRect, {
    viewportW: 400,
    viewportH: 800,
  });
  expect(centerNorm).toEqual({ x: 0.5, y: 0.5 });

  // After rotating to landscape (800x400), same normalized point lands on exact image center
  const landscapeRect = computeContainRect(800, 400, 1600, 800);
  expect(landscapeRect).toEqual({ x: 0, y: 0, width: 800, height: 400 });
  expect(imageNormToRectPoint(centerNorm!, landscapeRect)).toEqual({ x: 400, y: 200 });

  // Zoomed 2x + panned (+40, -20) around viewport center (200, 400)
  // Screen point (240, 380) corresponds to unzoomed center (200, 400) -> norm (0.5, 0.5)
  const zoomedNorm = screenPointToImageNorm(240, 380, portraitRect, {
    viewportW: 400,
    viewportH: 800,
    scale: 2,
    tx: 40,
    ty: -20,
  });
  expect(zoomedNorm).toEqual({ x: 0.5, y: 0.5 });

  // Far outside image without clamp returns null; with clamp returns [0, 1] edge
  expect(
    screenPointToImageNorm(200, 50, portraitRect, {
      viewportW: 400,
      viewportH: 800,
      clampToImage: false,
    }),
  ).toBeNull();
  expect(
    screenPointToImageNorm(200, 50, portraitRect, {
      viewportW: 400,
      viewportH: 800,
      clampToImage: true,
    }),
  ).toEqual({ x: 0.5, y: 0 });
});

test('smooth SVG path, stroke width, export dimensions, and strict CSP compositor HTML', () => {
  const rect = { width: 400, height: 200 };
  const pathStr = buildSmoothSvgPath(
    [
      { x: 0.1, y: 0.2 },
      { x: 0.5, y: 0.5 },
      { x: 0.9, y: 0.8 },
    ],
    rect,
  );
  expect(pathStr).toContain('M 40.00 40.00');
  expect(pathStr).toContain('Q 200.00 100.00');
  expect(pathStr).toContain('L 360.00 160.00');

  expect(computeStrokeWidthPx(400, 200, 0.01, 2.5, 8)).toBe(2.5);
  expect(computeStrokeWidthPx(1200, 1200, 0.009, 3)).toBeCloseTo(10.8, 3);
  expect(computeExportDimensions(4000, 3000, 2048)).toEqual({ width: 2048, height: 1536 });
  expect(computeExportDimensions(800, 600, 2048)).toEqual({ width: 800, height: 600 });

  const html = buildMarkupCompositorHtml();
  expect(html).toContain("default-src 'none'");
  expect(html).toContain('window.__bakeMarkup');
  expect(html).toContain(MARKUP_RED_COLOR);
});

test('confirming markup writes new sandbox file (never overwrites original), clears stale URL, persists draft & sends annotated URL, blocks cross-conversation write', async () => {
  // Original user photo on disk
  const origPhotoPath = path.join(tmpRoot, 'DCIM_IMG_001.jpg');
  const origBytes = Buffer.from('original-photo-bytes');
  await fs.writeFile(origPhotoPath, origBytes);

  const initialAttachments: PendingAttachment[] = [
    {
      id: 'att-img-1',
      name: 'IMG_001.jpg',
      mime: 'image/jpeg',
      size: origBytes.length,
      status: 'ready',
      uri: `file://${origPhotoPath}`,
      url: 'https://cos.example.test/old-unannotated.jpg',
    },
    {
      id: 'att-other',
      name: 'note.pdf',
      mime: 'application/pdf',
      status: 'ready',
      url: 'https://cos.example.test/note.pdf',
    },
  ];

  // Bake annotated bytes into a brand-new sandbox file
  const annotatedBytes = Buffer.from('annotated-red-circle-image-bytes');
  const staged = await stageAnnotatedAttachmentBase64(
    keyA,
    'att-img-1',
    annotatedBytes.toString('base64'),
    'image/jpeg',
  );
  expect(staged).not.toBeNull();
  expect(staged!.localUri).not.toContain('DCIM_IMG_001.jpg');
  // Original photo untouched
  expect(await fs.readFile(origPhotoPath)).toEqual(origBytes);

  // Cross-conversation write MUST be blocked
  const blocked = applyAnnotatedAttachmentReplacement({
    activeDraftKey: keyB,
    targetDraftKey: keyA,
    attachments: initialAttachments,
    attachmentId: 'att-img-1',
    annotatedUri: staged!.localUri,
    annotatedLocalRelPath: staged!.localRelPath,
    annotatedSize: staged!.size,
    annotatedMime: staged!.mime,
  });
  expect(blocked.applied).toBe(false);
  expect(blocked.nextAttachments[0].url).toBe('https://cos.example.test/old-unannotated.jpg');

  // Same conversation applies in place, preserves order, clears stale URL immediately
  const applied = applyAnnotatedAttachmentReplacement({
    activeDraftKey: keyA,
    targetDraftKey: keyA,
    attachments: initialAttachments,
    attachmentId: 'att-img-1',
    annotatedUri: staged!.localUri,
    annotatedLocalRelPath: staged!.localRelPath,
    annotatedSize: staged!.size,
    annotatedMime: staged!.mime,
  });
  expect(applied.applied).toBe(true);
  expect(applied.nextAttachments.map(a => a.id)).toEqual(['att-img-1', 'att-other']);
  expect(applied.updatedItem).toMatchObject({
    id: 'att-img-1',
    status: 'uploading',
    url: undefined,
    localRelPath: staged!.localRelPath,
    uri: staged!.localUri,
  });
  // Before re-upload completes, readyAttachmentsToFlops MUST NOT include old URL
  expect(readyAttachmentsToFlops(applied.nextAttachments).map(a => a.url)).toEqual([
    'https://cos.example.test/note.pdf',
  ]);

  // Simulate cold restart before upload completes: reconciled draft preserves annotated local file (retryable)
  const reconciled = await reconcileRestoredAttachments(keyA, [
    {
      id: 'att-img-1',
      name: 'IMG_001.jpg',
      mime: 'image/jpeg',
      size: staged!.size,
      status: 'uploading',
      localRelPath: staged!.localRelPath,
      sourceUri: staged!.localUri,
    },
  ]);
  expect(reconciled.attachments[0]).toMatchObject({
    id: 'att-img-1',
    status: 'error',
    canRetry: true,
    localRelPath: staged!.localRelPath,
  });
  expect(reconciled.attachments[0].url).toBeUndefined();

  // Upload annotated file -> ready with NEW annotated URL
  const uploadedUris: string[] = [];
  await startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: applied.updatedItem!,
    uploadFn: async (_sess, file) => {
      uploadedUris.push(file.uri);
      return { url: 'https://cos.example.test/new-annotated.jpg' };
    },
  });
  expect(uploadedUris).toEqual([staged!.localUri]);

  // Outbound send payload contains ONLY the annotated URL, never old URL
  const readyList: PendingAttachment[] = [
    {
      ...applied.updatedItem!,
      status: 'ready',
      url: 'https://cos.example.test/new-annotated.jpg',
      localRelPath: undefined,
    },
  ];
  const outbound = buildOutboundChatMessage('看红圈这里', readyAttachmentsToFlops(readyList));
  expect(JSON.stringify(outbound)).toContain('https://cos.example.test/new-annotated.jpg');
  expect(JSON.stringify(outbound)).not.toContain('old-unannotated.jpg');

  // Preview URI resolver switches seamlessly to remote annotated URL once staged file cleaned up
  expect(resolvePendingImagePreviewUri(readyList[0])).toBe(
    'https://cos.example.test/new-annotated.jpg',
  );
});

test('async upload race: late original upload resolution after markup confirm cannot overwrite annotated URL', async () => {
  const origPath = path.join(tmpRoot, 'race_orig.jpg');
  await fs.writeFile(origPath, Buffer.from('orig-race-bytes'));

  let resolveOriginalUpload!: (v: { url: string }) => void;
  const origUploadPromise = new Promise<{ url: string }>(r => {
    resolveOriginalUpload = r;
  });

  const receivedPatches: Array<{ attId: string; patch: any }> = [];
  const unsub = subscribeDraftUploadUpdates(keyA, (attId, patch) => {
    receivedPatches.push({ attId, patch });
    return true;
  });

  // Start Upload #1 (original unannotated photo)
  const upload1 = startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: {
      id: 'att-race',
      name: 'race.jpg',
      mime: 'image/jpeg',
      uri: `file://${origPath}`,
    },
    uploadFn: () => origUploadPromise,
  });

  // While Upload #1 is still in flight, user confirms markup -> stages annotated file, cancels Upload #1, starts Upload #2
  const staged = await stageAnnotatedAttachmentBase64(
    keyA,
    'att-race',
    Buffer.from('annotated-race-bytes').toString('base64'),
    'image/jpeg',
  );
  expect(staged).not.toBeNull();
  cancelDraftAttachmentUpload(keyA, 'att-race');

  const upload2 = startDraftAttachmentUpload({
    draftKey: keyA,
    session,
    attachment: {
      id: 'att-race',
      name: 'race.jpg',
      mime: 'image/jpeg',
      uri: staged!.localUri,
      localRelPath: staged!.localRelPath,
    },
    uploadFn: async () => ({ url: 'https://cos.example.test/annotated-race-win.jpg' }),
  });

  await upload2;
  // Now Upload #1 resolves LATE with stale original URL — MUST be ignored!
  resolveOriginalUpload({ url: 'https://cos.example.test/stale-original-lose.jpg' });
  await upload1;
  unsub();

  const readyPatches = receivedPatches.filter(p => p.patch.status === 'ready');
  expect(readyPatches).toHaveLength(1);
  expect(readyPatches[0].patch.url).toBe('https://cos.example.test/annotated-race-win.jpg');
  // Original user photo on disk remains untouched
  expect((await fs.readFile(origPath)).toString()).toBe('orig-race-bytes');
});
