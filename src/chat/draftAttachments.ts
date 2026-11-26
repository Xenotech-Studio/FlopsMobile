import ReactNativeBlobUtil from 'react-native-blob-util';
import type { Session } from '../api';
import {
  isExpiredSignedUrl,
  isValidAttachmentUrl,
  uploadComposerFile,
  type PendingAttachment,
} from './composerAttachments';
import {
  patchPersistedDraftAttachment,
  registerComposerDraftCleanup,
  type DraftAttachment,
} from '../utils/composerDraft';

const DRAFTS_SUBDIR = 'flops-composer-drafts';
const TRANSIENT_SCOPE = 'transient';

export type DraftAttachmentFsAdapter = {
  documentDir: () => string;
  exists: (path: string) => Promise<boolean>;
  statSize: (path: string) => Promise<number>;
  mkdir: (path: string) => Promise<void>;
  cp: (src: string, dest: string) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  writeBase64?: (path: string, base64: string) => Promise<void>;
};

function defaultFsAdapter(): DraftAttachmentFsAdapter {
  const fs = ReactNativeBlobUtil?.fs;
  return {
    documentDir: () => fs?.dirs?.DocumentDir || '',
    exists: async p => (fs?.exists ? Boolean(await fs.exists(p)) : false),
    statSize: async p => {
      if (!fs?.stat) return 0;
      const info = await fs.stat(p);
      const n = Number(info?.size ?? 0);
      return Number.isFinite(n) ? n : 0;
    },
    mkdir: async p => {
      if (fs?.mkdir) await fs.mkdir(p);
    },
    cp: async (src, dest) => {
      if (!fs?.cp) throw new Error('fs.cp unavailable');
      await fs.cp(src, dest);
    },
    unlink: async p => {
      if (fs?.unlink) await fs.unlink(p);
    },
    writeBase64: async (p, base64) => {
      if (!fs?.writeFile) throw new Error('fs.writeFile unavailable');
      await fs.writeFile(p, base64, 'base64');
    },
  };
}

let fsAdapter: DraftAttachmentFsAdapter = defaultFsAdapter();

/** Test helper: swap the filesystem adapter (e.g. to a real Node temp directory). */
export function setDraftAttachmentFsAdapterForTest(adapter: DraftAttachmentFsAdapter | null): void {
  fsAdapter = adapter ?? defaultFsAdapter();
}

function hashScope(input: string): string {
  // Deterministic 64-bit FNV-1a hex string for safe directory naming.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    // eslint-disable-next-line no-bitwise
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    // eslint-disable-next-line no-bitwise
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  // eslint-disable-next-line no-bitwise
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function scopeDirName(draftKey: string | null): string {
  return draftKey ? `s-${hashScope(draftKey)}` : TRANSIENT_SCOPE;
}

function draftsRootDir(): string {
  const base = fsAdapter.documentDir().replace(/\/+$/, '');
  return base ? `${base}/${DRAFTS_SUBDIR}` : '';
}

export function resolveStagedAttachmentPath(localRelPath?: string): string | null {
  if (!localRelPath || localRelPath.includes('..') || localRelPath.startsWith('/')) return null;
  const root = draftsRootDir();
  if (!root) return null;
  return `${root}/${localRelPath}`;
}

function toFilePath(uri: string): string | null {
  if (!uri) return null;
  if (uri.startsWith('file://')) {
    const raw = uri.slice('file://'.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  if (uri.startsWith('/')) return uri;
  return null;
}

function safeExt(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx < 0 || idx === filename.length - 1) return '';
  const ext = filename.slice(idx).replace(/[^a-zA-Z0-9.]/g, '');
  return ext.length <= 10 ? ext : '';
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'att';
}

async function ensureDir(path: string): Promise<void> {
  if (await fsAdapter.exists(path)) return;
  try {
    await fsAdapter.mkdir(path);
  } catch {
    // Directory may already exist due to concurrent staging.
  }
}

/**
 * Copy a picked local attachment (file:// or content://) into app-owned DocumentDir
 * using a relative path so it survives app restarts and iOS container UUID changes.
 */
export async function stageDraftAttachmentFile(
  draftKey: string | null,
  attId: string,
  sourceUri: string,
  filename: string,
): Promise<{ localRelPath: string; localUri: string } | null> {
  const root = draftsRootDir();
  if (!root || !sourceUri) return null;

  const folder = scopeDirName(draftKey);
  const scopePath = `${root}/${folder}`;
  const relPath = `${folder}/${safeId(attId)}${safeExt(filename)}`;
  const destPath = `${root}/${relPath}`;

  try {
    await ensureDir(root);
    await ensureDir(scopePath);
    if (await fsAdapter.exists(destPath)) {
      await fsAdapter.unlink(destPath).catch(() => undefined);
    }
    const copySource = sourceUri.startsWith('file://') ? toFilePath(sourceUri) || sourceUri : sourceUri;
    await fsAdapter.cp(copySource, destPath);
    const exists = await fsAdapter.exists(destPath);
    if (!exists) return null;
    const size = await fsAdapter.statSize(destPath);
    if (size <= 0) {
      await fsAdapter.unlink(destPath).catch(() => undefined);
      return null;
    }
    return {
      localRelPath: relPath,
      localUri: `file://${destPath}`,
    };
  } catch {
    return null;
  }
}

/**
 * 将标注后的图片 base64 写入应用沙盒内的新文件（绝不覆盖用户原图，也不覆盖旧暂存文件）。
 * 路径归属当前草稿 scope，支持切会话隔离、重启草稿恢复与失败重试。
 */
export async function stageAnnotatedAttachmentBase64(
  draftKey: string | null,
  attId: string,
  base64: string,
  mime = 'image/jpeg',
): Promise<{ localRelPath: string; localUri: string; size: number; mime: string } | null> {
  const root = draftsRootDir();
  if (!root || !base64 || !fsAdapter.writeBase64) return null;

  const cleanMime = mime === 'image/png' ? 'image/png' : 'image/jpeg';
  const ext = cleanMime === 'image/png' ? '.png' : '.jpg';
  const folder = scopeDirName(draftKey);
  const scopePath = `${root}/${folder}`;
  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const relPath = `${folder}/${safeId(attId)}-annotated-${uniqueSuffix}${ext}`;
  const destPath = `${root}/${relPath}`;

  try {
    await ensureDir(root);
    await ensureDir(scopePath);
    await fsAdapter.writeBase64(destPath, base64);
    const exists = await fsAdapter.exists(destPath);
    if (!exists) return null;
    const size = await fsAdapter.statSize(destPath);
    if (size <= 0) {
      await fsAdapter.unlink(destPath).catch(() => undefined);
      return null;
    }
    return {
      localRelPath: relPath,
      localUri: `file://${destPath}`,
      size,
      mime: cleanMime,
    };
  } catch {
    await fsAdapter.unlink(destPath).catch(() => undefined);
    return null;
  }
}

export async function verifyLocalAttachmentFile(
  localRelPath?: string,
  sourceUri?: string,
): Promise<{ uri: string; localRelPath?: string } | null> {
  const stagedPath = resolveStagedAttachmentPath(localRelPath);
  if (stagedPath) {
    try {
      if ((await fsAdapter.exists(stagedPath)) && (await fsAdapter.statSize(stagedPath)) > 0) {
        return { uri: `file://${stagedPath}`, localRelPath };
      }
    } catch {
      /* fall through */
    }
  }
  const sourcePath = sourceUri ? toFilePath(sourceUri) : null;
  if (sourcePath) {
    try {
      if ((await fsAdapter.exists(sourcePath)) && (await fsAdapter.statSize(sourcePath)) > 0) {
        return { uri: sourceUri!.startsWith('file://') ? sourceUri! : `file://${sourcePath}` };
      }
    } catch {
      /* fall through */
    }
  }
  return null;
}

export async function cleanupStagedAttachmentFile(localRelPath?: string): Promise<void> {
  const p = resolveStagedAttachmentPath(localRelPath);
  if (!p) return;
  try {
    if (await fsAdapter.exists(p)) {
      await fsAdapter.unlink(p);
    }
  } catch {
    /* best effort */
  }
}

export async function cleanupDraftScopeFiles(draftKey: string | null): Promise<void> {
  const root = draftsRootDir();
  if (!root) return;
  const scopePath = `${root}/${scopeDirName(draftKey)}`;
  try {
    if (await fsAdapter.exists(scopePath)) {
      await fsAdapter.unlink(scopePath);
    }
  } catch {
    /* best effort */
  }
}

export type DraftAttachmentPatch = Partial<
  Pick<PendingAttachment, 'status' | 'url' | 'uri' | 'localRelPath' | 'error' | 'canRetry'>
>;

export type DraftUploadUpdateListener = (attId: string, patch: DraftAttachmentPatch) => boolean | void;

type ActiveUploadEntry = {
  draftKey: string | null;
  attId: string;
  controller: AbortController;
  aborted: boolean;
  localRelPath?: string;
  uri?: string;
};

type RecentUploadOutcome = {
  patch: DraftAttachmentPatch;
  at: number;
};

const RECENT_OUTCOME_TTL_MS = 60_000;
const activeUploads = new Map<string, ActiveUploadEntry>();
const recentUploadOutcomes = new Map<string, RecentUploadOutcome>();
const listenersByKey = new Map<string, Set<DraftUploadUpdateListener>>();

function uploadMapKey(draftKey: string | null, attId: string): string {
  return `${draftKey ?? TRANSIENT_SCOPE}::${attId}`;
}

function recordRecentOutcome(draftKey: string | null, attId: string, patch: DraftAttachmentPatch): void {
  if (!draftKey) return;
  const now = Date.now();
  recentUploadOutcomes.set(uploadMapKey(draftKey, attId), { patch, at: now });
  // Prune stale entries opportunistically.
  if (recentUploadOutcomes.size > 64) {
    for (const [k, v] of recentUploadOutcomes.entries()) {
      if (now - v.at > RECENT_OUTCOME_TTL_MS) recentUploadOutcomes.delete(k);
    }
  }
}

function getRecentOutcome(draftKey: string | null, attId: string, nowMs = Date.now()): DraftAttachmentPatch | null {
  if (!draftKey) return null;
  const k = uploadMapKey(draftKey, attId);
  const entry = recentUploadOutcomes.get(k);
  if (!entry) return null;
  if (nowMs - entry.at > RECENT_OUTCOME_TTL_MS) {
    recentUploadOutcomes.delete(k);
    return null;
  }
  return entry.patch;
}

/**
 * Rebind in-flight welcome-screen uploads (`draftKey === null`) to a newly created
 * conversation key when `useComposerDraft` carries an unsent draft across `null -> key`.
 */
export function rebindTransientDraftUploads(newDraftKey: string): void {
  if (!newDraftKey) return;
  const prefix = `${TRANSIENT_SCOPE}::`;
  for (const [k, entry] of [...activeUploads.entries()]) {
    if (!k.startsWith(prefix) || entry.aborted) continue;
    activeUploads.delete(k);
    entry.draftKey = newDraftKey;
    activeUploads.set(uploadMapKey(newDraftKey, entry.attId), entry);
  }
}

export function hasActiveAttachmentUpload(draftKey: string | null, attId: string): boolean {
  const entry = activeUploads.get(uploadMapKey(draftKey, attId));
  return Boolean(entry && !entry.aborted);
}

export function getActiveAttachmentUploadInfo(
  draftKey: string | null,
  attId: string,
): { uri?: string; localRelPath?: string } | null {
  const entry = activeUploads.get(uploadMapKey(draftKey, attId));
  if (!entry || entry.aborted) return null;
  return { uri: entry.uri, localRelPath: entry.localRelPath };
}

export function subscribeDraftUploadUpdates(
  draftKey: string | null,
  listener: DraftUploadUpdateListener,
): () => void {
  const k = draftKey ?? TRANSIENT_SCOPE;
  const set = listenersByKey.get(k) || new Set<DraftUploadUpdateListener>();
  set.add(listener);
  listenersByKey.set(k, set);
  return () => {
    const existing = listenersByKey.get(k);
    existing?.delete(listener);
    if (!existing?.size) listenersByKey.delete(k);
  };
}

async function emitAttachmentUpdate(
  draftKey: string | null,
  attId: string,
  patch: DraftAttachmentPatch,
): Promise<void> {
  const k = draftKey ?? TRANSIENT_SCOPE;
  const listeners = listenersByKey.get(k);
  let handled = false;
  if (listeners && listeners.size > 0) {
    for (const fn of [...listeners]) {
      try {
        const res = fn(attId, patch);
        if (res !== false) handled = true;
      } catch {
        /* ignore subscriber error */
      }
    }
  }
  if (handled) return;
  // Conversation is currently unmounted (or listener declined as stale/unmatched):
  // patch persisted draft directly without resurrecting cleared/deleted drafts.
  if (draftKey) {
    await patchPersistedDraftAttachment(draftKey, attId, current => {
      const next: DraftAttachment = { ...current };
      if ('status' in patch && patch.status !== undefined) next.status = patch.status;
      if ('url' in patch) {
        if (patch.url) next.url = patch.url;
        else delete next.url;
      }
      if ('localRelPath' in patch) {
        if (patch.localRelPath) next.localRelPath = patch.localRelPath;
        else delete next.localRelPath;
      }
      if ('uri' in patch) {
        if (patch.uri) next.sourceUri = patch.uri;
        else delete next.sourceUri;
      }
      if ('error' in patch) {
        if (patch.error) next.error = patch.error;
        else delete next.error;
      }
      if ('canRetry' in patch) {
        if (typeof patch.canRetry === 'boolean') next.canRetry = patch.canRetry;
        else delete next.canRetry;
      }
      return next;
    });
  }
}

export function cancelDraftAttachmentUpload(
  draftKey: string | null,
  attId: string,
  localRelPath?: string,
): void {
  const mapKey = uploadMapKey(draftKey, attId);
  recentUploadOutcomes.delete(mapKey);
  const entry = activeUploads.get(mapKey);
  if (entry) {
    entry.aborted = true;
    activeUploads.delete(mapKey);
    try {
      entry.controller.abort();
    } catch {
      /* ignore */
    }
    if (entry.localRelPath) {
      cleanupStagedAttachmentFile(entry.localRelPath).catch(() => undefined);
    }
  }
  if (localRelPath && localRelPath !== entry?.localRelPath) {
    cleanupStagedAttachmentFile(localRelPath).catch(() => undefined);
  }
}

export function cancelAllDraftUploadsForKey(draftKey: string | null): void {
  const prefix = `${draftKey ?? TRANSIENT_SCOPE}::`;
  for (const k of [...recentUploadOutcomes.keys()]) {
    if (k.startsWith(prefix)) recentUploadOutcomes.delete(k);
  }
  for (const [k, entry] of [...activeUploads.entries()]) {
    if (!k.startsWith(prefix)) continue;
    entry.aborted = true;
    activeUploads.delete(k);
    try {
      entry.controller.abort();
    } catch {
      /* ignore */
    }
    if (entry.localRelPath) {
      cleanupStagedAttachmentFile(entry.localRelPath).catch(() => undefined);
    }
  }
}

/** Reset module-level upload state (tests only). */
export function resetDraftUploadsForTest(): void {
  for (const entry of activeUploads.values()) {
    entry.aborted = true;
    try {
      entry.controller.abort();
    } catch {
      /* ignore */
    }
  }
  activeUploads.clear();
  recentUploadOutcomes.clear();
  listenersByKey.clear();
}

export async function startDraftAttachmentUpload(params: {
  draftKey: string | null;
  session: Session;
  attachment: Pick<PendingAttachment, 'id' | 'name' | 'mime' | 'uri' | 'localRelPath'>;
  uploadFn?: typeof uploadComposerFile;
}): Promise<void> {
  const { draftKey, session, attachment, uploadFn = uploadComposerFile } = params;
  const mapKey = uploadMapKey(draftKey, attachment.id);

  // Cancel any prior attempt for the same attachment ID without deleting its staged file yet.
  const prev = activeUploads.get(mapKey);
  if (prev) {
    prev.aborted = true;
    activeUploads.delete(mapKey);
    try {
      prev.controller.abort();
    } catch {
      /* ignore */
    }
  }

  const controller = new AbortController();
  const entry: ActiveUploadEntry = {
    draftKey,
    attId: attachment.id,
    controller,
    aborted: false,
    localRelPath: attachment.localRelPath,
    uri: attachment.uri,
  };
  activeUploads.set(mapKey, entry);

  let uploadUri = attachment.uri || '';
  let stagedRelPath = attachment.localRelPath;

  // Stage local file into app sandbox if not yet staged (for retry across app restart).
  if (!stagedRelPath && uploadUri) {
    const staged = await stageDraftAttachmentFile(
      entry.draftKey,
      attachment.id,
      uploadUri,
      attachment.name,
    );
    if (entry.aborted) {
      if (staged?.localRelPath) cleanupStagedAttachmentFile(staged.localRelPath).catch(() => undefined);
      return;
    }
    if (staged) {
      stagedRelPath = staged.localRelPath;
      uploadUri = staged.localUri;
      entry.localRelPath = stagedRelPath;
      entry.uri = uploadUri;
      await emitAttachmentUpdate(entry.draftKey, attachment.id, {
        uri: uploadUri,
        localRelPath: stagedRelPath,
      });
    }
  } else if (stagedRelPath) {
    const verified = await verifyLocalAttachmentFile(stagedRelPath, uploadUri);
    if (entry.aborted) return;
    if (verified) {
      uploadUri = verified.uri;
      entry.uri = uploadUri;
    } else {
      const currentKey = entry.draftKey;
      const curMapKey = uploadMapKey(currentKey, attachment.id);
      const patch: DraftAttachmentPatch = {
        status: 'error',
        error: '本地文件已失效，请重新选择',
        canRetry: false,
        uri: undefined,
        localRelPath: undefined,
      };
      recordRecentOutcome(currentKey, attachment.id, patch);
      if (activeUploads.get(curMapKey) === entry) activeUploads.delete(curMapKey);
      await emitAttachmentUpdate(currentKey, attachment.id, patch);
      return;
    }
  }

  if (!uploadUri) {
    const currentKey = entry.draftKey;
    const curMapKey = uploadMapKey(currentKey, attachment.id);
    const patch: DraftAttachmentPatch = {
      status: 'error',
      error: '本地文件不可用，请重新选择',
      canRetry: false,
    };
    recordRecentOutcome(currentKey, attachment.id, patch);
    if (activeUploads.get(curMapKey) === entry) activeUploads.delete(curMapKey);
    await emitAttachmentUpdate(currentKey, attachment.id, patch);
    return;
  }

  try {
    const { url } = await uploadFn(
      session,
      { uri: uploadUri, name: attachment.name, mime: attachment.mime },
      controller.signal,
    );
    if (entry.aborted) return;
    const currentKey = entry.draftKey;
    const curMapKey = uploadMapKey(currentKey, attachment.id);

    if (!isValidAttachmentUrl(url)) {
      const localCheck = await verifyLocalAttachmentFile(stagedRelPath, uploadUri);
      const canRetrySameSession = Boolean(localCheck || uploadUri.startsWith('content://'));
      const patch: DraftAttachmentPatch = {
        status: 'error',
        error: '上传返回地址异常，点击重试',
        canRetry: canRetrySameSession,
      };
      recordRecentOutcome(currentKey, attachment.id, patch);
      if (activeUploads.get(curMapKey) === entry) activeUploads.delete(curMapKey);
      await emitAttachmentUpdate(currentKey, attachment.id, patch);
      return;
    }

    // Upload succeeded: remote URL is now durable; clean up local staging copy so disk doesn't bloat.
    if (stagedRelPath) {
      await cleanupStagedAttachmentFile(stagedRelPath);
    }
    const patch: DraftAttachmentPatch = {
      status: 'ready',
      url,
      error: undefined,
      canRetry: false,
      localRelPath: undefined,
    };
    recordRecentOutcome(currentKey, attachment.id, patch);
    if (activeUploads.get(curMapKey) === entry) activeUploads.delete(curMapKey);
    await emitAttachmentUpdate(currentKey, attachment.id, patch);
  } catch (e) {
    if (entry.aborted) return;
    const currentKey = entry.draftKey;
    const curMapKey = uploadMapKey(currentKey, attachment.id);

    const localCheck = await verifyLocalAttachmentFile(stagedRelPath, uploadUri);
    const isContentUri = uploadUri.startsWith('content://');
    const canRetrySameSession = Boolean(localCheck || isContentUri);
    const errMsg = e instanceof Error && e.message ? e.message : '上传失败';
    const patch: DraftAttachmentPatch = {
      status: 'error',
      error: canRetrySameSession ? errMsg : '本地文件已失效，请重新选择',
      canRetry: canRetrySameSession,
      uri: localCheck?.uri ?? (isContentUri ? uploadUri : undefined),
      localRelPath: localCheck?.localRelPath,
    };
    recordRecentOutcome(currentKey, attachment.id, patch);
    if (activeUploads.get(curMapKey) === entry) activeUploads.delete(curMapKey);
    await emitAttachmentUpdate(currentKey, attachment.id, patch);
  }
}

/**
 * Reconcile persisted draft attachments against live in-flight uploads, local staged files,
 * and URL validity/expiry. Never fakes a sendable 'ready' state and never silently drops items.
 */
export async function reconcileRestoredAttachments(
  draftKey: string,
  items: DraftAttachment[],
  nowMs = Date.now(),
): Promise<{ attachments: PendingAttachment[]; draftAttachments: DraftAttachment[]; warning?: string }> {
  const attachments: PendingAttachment[] = [];
  const draftAttachments: DraftAttachment[] = [];
  let hasUnrecoverable = false;

  for (const item of items) {
    const base = {
      id: item.id,
      name: item.name,
      mime: item.mime,
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
    };

    if (item.status === 'ready') {
      if (!isValidAttachmentUrl(item.url)) {
        hasUnrecoverable = true;
        const broken: PendingAttachment = {
          ...base,
          status: 'error',
          error: '附件记录已损坏，请重新选择',
          canRetry: false,
        };
        attachments.push(broken);
        draftAttachments.push({ ...base, status: 'error', error: broken.error, canRetry: false });
        continue;
      }

      if (isExpiredSignedUrl(item.url, nowMs)) {
        const local = await verifyLocalAttachmentFile(item.localRelPath, item.sourceUri);
        const expired: PendingAttachment = local
          ? {
              ...base,
              status: 'error',
              uri: local.uri,
              localRelPath: local.localRelPath,
              error: '附件链接已过期，点击重试',
              canRetry: true,
            }
          : {
              ...base,
              status: 'error',
              error: '附件链接已过期，请重新选择',
              canRetry: false,
            };
        if (!local) hasUnrecoverable = true;
        attachments.push(expired);
        draftAttachments.push({
          ...base,
          status: 'error',
          ...(expired.localRelPath ? { localRelPath: expired.localRelPath } : {}),
          ...(expired.uri ? { sourceUri: expired.uri } : {}),
          error: expired.error,
          canRetry: expired.canRetry,
        });
        continue;
      }

      // Already uploaded & valid: never re-upload. Optionally reuse local preview if still valid.
      const local = await verifyLocalAttachmentFile(item.localRelPath, item.sourceUri);
      const ready: PendingAttachment = {
        ...base,
        status: 'ready',
        url: item.url,
        ...(local?.uri ? { uri: local.uri } : {}),
      };
      attachments.push(ready);
      draftAttachments.push({
        ...base,
        status: 'ready',
        url: item.url,
        ...(local?.uri ? { sourceUri: local.uri } : {}),
      });
      continue;
    }

    if (item.status === 'uploading') {
      const liveInfo = getActiveAttachmentUploadInfo(draftKey, item.id);
      if (liveInfo) {
        const uploading: PendingAttachment = {
          ...base,
          status: 'uploading',
          uri: liveInfo.uri || item.sourceUri,
          localRelPath: liveInfo.localRelPath || item.localRelPath,
        };
        attachments.push(uploading);
        draftAttachments.push({
          ...base,
          status: 'uploading',
          ...(uploading.localRelPath ? { localRelPath: uploading.localRelPath } : {}),
          ...(uploading.uri ? { sourceUri: uploading.uri } : {}),
        });
        continue;
      }

      // Micro-race guard: upload finished between readStoredDraft and reconcileRestoredAttachments.
      const recent = getRecentOutcome(draftKey, item.id, nowMs);
      if (recent && recent.status === 'ready' && isValidAttachmentUrl(recent.url)) {
        const ready: PendingAttachment = {
          ...base,
          status: 'ready',
          url: recent.url,
        };
        attachments.push(ready);
        draftAttachments.push({ ...base, status: 'ready', url: recent.url });
        continue;
      }
      if (recent && recent.status === 'error') {
        const local = await verifyLocalAttachmentFile(
          recent.localRelPath ?? item.localRelPath,
          recent.uri ?? item.sourceUri,
        );
        const canRetry = Boolean(local || recent.canRetry);
        const failed: PendingAttachment = {
          ...base,
          status: 'error',
          ...(local?.uri ? { uri: local.uri } : recent.uri ? { uri: recent.uri } : {}),
          ...(local?.localRelPath ? { localRelPath: local.localRelPath } : {}),
          error: recent.error || (canRetry ? '上传失败，点击重试' : '本地文件已失效，请重新选择'),
          canRetry,
        };
        if (!canRetry) hasUnrecoverable = true;
        attachments.push(failed);
        draftAttachments.push({
          ...base,
          status: 'error',
          ...(failed.localRelPath ? { localRelPath: failed.localRelPath } : {}),
          ...(failed.uri ? { sourceUri: failed.uri } : {}),
          error: failed.error,
          canRetry: failed.canRetry,
        });
        continue;
      }

      // Cold restart interrupted upload: reconcile against local staged copy.
      const local = await verifyLocalAttachmentFile(item.localRelPath, item.sourceUri);
      if (local) {
        const retryable: PendingAttachment = {
          ...base,
          status: 'error',
          uri: local.uri,
          localRelPath: local.localRelPath,
          error: '上次上传中断，点击重试',
          canRetry: true,
        };
        attachments.push(retryable);
        draftAttachments.push({
          ...base,
          status: 'error',
          ...(local.localRelPath ? { localRelPath: local.localRelPath } : {}),
          sourceUri: local.uri,
          error: retryable.error,
          canRetry: true,
        });
      } else {
        hasUnrecoverable = true;
        const missing: PendingAttachment = {
          ...base,
          status: 'error',
          error: '本地文件已失效，请重新选择',
          canRetry: false,
        };
        attachments.push(missing);
        draftAttachments.push({ ...base, status: 'error', error: missing.error, canRetry: false });
      }
      continue;
    }

    // status === 'error'
    const local = await verifyLocalAttachmentFile(item.localRelPath, item.sourceUri);
    if (local) {
      const retryable: PendingAttachment = {
        ...base,
        status: 'error',
        uri: local.uri,
        localRelPath: local.localRelPath,
        error: item.error || '上传失败，点击重试',
        canRetry: true,
      };
      attachments.push(retryable);
      draftAttachments.push({
        ...base,
        status: 'error',
        ...(local.localRelPath ? { localRelPath: local.localRelPath } : {}),
        sourceUri: local.uri,
        error: retryable.error,
        canRetry: true,
      });
    } else {
      hasUnrecoverable = true;
      const missing: PendingAttachment = {
        ...base,
        status: 'error',
        error: item.error?.includes('损坏') || item.error?.includes('过期')
          ? item.error
          : '本地文件已失效，请重新选择',
        canRetry: false,
      };
      attachments.push(missing);
      draftAttachments.push({ ...base, status: 'error', error: missing.error, canRetry: false });
    }
  }

  return {
    attachments,
    draftAttachments,
    ...(hasUnrecoverable ? { warning: '部分附件未能恢复，请重试或重新选择' } : {}),
  };
}

export function pendingFromDraftAttachment(a: DraftAttachment): PendingAttachment {
  return {
    id: a.id,
    name: a.name,
    mime: a.mime,
    ...(typeof a.size === 'number' ? { size: a.size } : {}),
    status: a.status,
    ...(a.url ? { url: a.url } : {}),
    ...(a.sourceUri ? { uri: a.sourceUri } : {}),
    ...(a.localRelPath ? { localRelPath: a.localRelPath } : {}),
    ...(a.error ? { error: a.error } : {}),
    ...(typeof a.canRetry === 'boolean' ? { canRetry: a.canRetry } : {}),
  };
}

registerComposerDraftCleanup(key => {
  cancelAllDraftUploadsForKey(key);
  cleanupDraftScopeFiles(key).catch(() => undefined);
});
