import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Descendant } from 'slate';
import type { FlowDocContent, SlateDocument } from '../flowdoc-native-input';
import {
  isExpiredSignedUrl,
  isValidAttachmentUrl,
  type PendingAttachment,
} from '../chat/composerAttachments';
import type { FlopsRef, FlopsRefSource } from '../chat/flopsRefs';

export const DRAFT_DEBOUNCE_MS = 600;
export const DRAFT_MAX_BYTES = 20 * 1024;
const DRAFT_MAX_REFS = 50;
const DRAFT_MAX_ATTACHMENTS = 50;
const DRAFT_REF_CONTENT_MAX_BYTES = 64 * 1024;
const DRAFT_V2_PREFIX = '@FlopsMobile/composerDraft.v2/';
const DRAFT_V1_PREFIX = '@FlopsMobile/composerDraft.v1/';

type Account = { user_id: string; server_base_url: string };

export type DraftEditorPart =
  | { type: 'text'; text: string }
  | {
      type: 'pill';
      refKey: string;
      mention: string;
      title: string;
      isPointer: boolean;
    };

export type DraftAttachment = {
  id: string;
  name: string;
  mime: string;
  size?: number;
  status: 'uploading' | 'ready' | 'error';
  url?: string;
  localRelPath?: string;
  sourceUri?: string;
  error?: string;
  canRetry?: boolean;
};

export type ComposerDraft = {
  parts: DraftEditorPart[];
  refs: FlopsRef[];
  attachments: DraftAttachment[];
};

export type RestoredComposerDraft = {
  draft: ComposerDraft;
  warning?: string;
};

export type ComposerDraftChangeOptions = {
  explicitClear?: boolean;
  immediate?: boolean;
};

export type ComposerDraftReconciler = (
  draft: ComposerDraft,
  key: string,
) => Promise<RestoredComposerDraft> | RestoredComposerDraft;

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = Object.freeze({
  parts: [],
  refs: [],
  attachments: [],
}) as ComposerDraft;

type StoredDraftEnvelopeV2 = {
  version: 2;
  parts: DraftEditorPart[];
  refs: FlopsRef[];
  attachments: DraftAttachment[];
  updatedAt: number;
};

/**
 * Storage note: drafts are persisted in local AsyncStorage (unencrypted plaintext,
 * matching legacy v1 drafts). Keys, tokens, credentials, and decrypted titles of
 * encrypted conversations must NEVER be written into draft payloads.
 */
export function composerDraftKey(account: Account | null, conversationId: string): string | null {
  if (!account?.user_id || !conversationId) return null;
  return (
    DRAFT_V2_PREFIX +
    [account.server_base_url.replace(/\/+$/, ''), account.user_id, conversationId]
      .map(encodeURIComponent)
      .join('/')
  );
}

export function legacyComposerDraftKey(
  account: Account | null,
  conversationId: string,
): string | null {
  if (!account?.user_id || !conversationId) return null;
  return (
    DRAFT_V1_PREFIX +
    [account.server_base_url.replace(/\/+$/, ''), account.user_id, conversationId]
      .map(encodeURIComponent)
      .join('/')
  );
}

function legacyKeyFromKey(key: string): string | null {
  if (key.startsWith(DRAFT_V2_PREFIX)) {
    return DRAFT_V1_PREFIX + key.slice(DRAFT_V2_PREFIX.length);
  }
  return null;
}

function utf8ByteLengthOfChar(char: string): number {
  const cp = char.codePointAt(0)!;
  return cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
}

function boundUtf8String(text: string, maxBytes: number): { value: string; bytes: number } {
  let bytes = 0;
  let result = '';
  for (const char of text) {
    const size = utf8ByteLengthOfChar(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    result += char;
  }
  return { value: result, bytes };
}

/** Desktop stores trimmed plain text. Bound UTF-8 size without splitting surrogate pairs. */
export function boundedDraft(text: string): string {
  return boundUtf8String(text.trim(), DRAFT_MAX_BYTES).value;
}

const SECRET_KEY_PATTERN = /key|secret|token|password|credential|wire|cipher|auth/i;

function isConversationRefKind(kind: string): boolean {
  return kind === 'conversation_full' || kind === 'conversation_message';
}

function sanitizeSource(raw: unknown): FlopsRefSource | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: FlopsRefSource = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

function encryptedConversationRefTitle(source: FlopsRefSource): string {
  if (source.message_role === 'user') return '加密对话中的用户消息';
  if (source.message_role === 'assistant') return '加密对话中的Agent 工作';
  return '加密对话';
}

/** Validate and strip any sensitive fields from a FlopsRef before persisting or restoring. */
export function sanitizeDraftRef(raw: unknown): FlopsRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === 'string' ? r.key.trim() : '';
  const kind = typeof r.kind === 'string' ? r.kind.trim() : '';
  const mention = typeof r.mention_text === 'string' ? r.mention_text.trim() : '';
  if (!key || !kind || !mention) return null;

  const source = sanitizeSource(r.source);
  if (kind === 'flowdoc_full' || kind === 'flowdoc_selection') {
    if (typeof source?.doc_id !== 'string' || !source.doc_id.trim()) return null;
  } else if (kind === 'conversation_full') {
    if (typeof source?.conversation_id !== 'string' || !source.conversation_id.trim()) return null;
  } else if (kind === 'conversation_message') {
    if (typeof source?.conversation_id !== 'string' || !source.conversation_id.trim()) return null;
    const role = source.message_role;
    const hasAnchor =
      (role === 'user' && typeof source.msg_id === 'string' && source.msg_id.trim().length > 0) ||
      (role === 'assistant' && typeof source.run_id === 'string' && source.run_id.trim().length > 0);
    if (!hasAnchor) return null;
  }

  const isEncryptedConv = isConversationRefKind(kind) && Boolean(source?.encrypted);
  const rawTitle = typeof r.title === 'string' ? r.title : undefined;
  const title = isEncryptedConv ? encryptedConversationRefTitle(source || {}) : rawTitle;
  const rawContentMd = typeof r.content_md === 'string' ? r.content_md : undefined;
  const content_md = isEncryptedConv
    ? ''
    : rawContentMd !== undefined
      ? boundUtf8String(rawContentMd, DRAFT_REF_CONTENT_MAX_BYTES).value
      : undefined;
  const char_count = isEncryptedConv
    ? 0
    : typeof r.char_count === 'number' && Number.isFinite(r.char_count)
      ? r.char_count
      : undefined;
  const captured_at =
    typeof r.captured_at === 'number' && Number.isFinite(r.captured_at) ? r.captured_at : undefined;

  return {
    key,
    kind,
    ...(title !== undefined ? { title } : {}),
    ...(content_md !== undefined ? { content_md } : {}),
    ...(char_count !== undefined ? { char_count } : {}),
    ...(source ? { source } : {}),
    mention_text: mention,
    ...(captured_at !== undefined ? { captured_at } : {}),
  };
}

function sanitizeDraftAttachment(raw: unknown): DraftAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const id = typeof a.id === 'string' && a.id.trim() ? a.id.trim() : '';
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : '';
  const mime =
    typeof a.mime === 'string' && a.mime.trim() ? a.mime.trim() : 'application/octet-stream';
  const size =
    typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? a.size : undefined;
  const localRelPath =
    typeof a.localRelPath === 'string' &&
    a.localRelPath.trim() &&
    !a.localRelPath.includes('..') &&
    !a.localRelPath.startsWith('/')
      ? a.localRelPath.trim()
      : undefined;
  const sourceUri =
    typeof a.sourceUri === 'string' && a.sourceUri.trim() ? a.sourceUri.trim() : undefined;
  const rawStatus = a.status;
  const rawUrl = typeof a.url === 'string' ? a.url.trim() : undefined;
  const rawError = typeof a.error === 'string' && a.error.trim() ? a.error.trim() : undefined;

  if (!id || !name) {
    // Keep corrupted record visible instead of silently dropping it.
    return {
      id: id || `corrupt-${Math.random().toString(36).slice(2, 8)}`,
      name: name || '未知附件',
      mime,
      status: 'error',
      error: '附件记录已损坏，请重新选择',
      canRetry: false,
    };
  }

  if (rawStatus === 'ready') {
    if (!isValidAttachmentUrl(rawUrl)) {
      return {
        id,
        name,
        mime,
        ...(size !== undefined ? { size } : {}),
        status: 'error',
        ...(localRelPath ? { localRelPath } : {}),
        ...(sourceUri ? { sourceUri } : {}),
        error: '附件记录已损坏，请重新选择',
        canRetry: false,
      };
    }
    if (isExpiredSignedUrl(rawUrl)) {
      return {
        id,
        name,
        mime,
        ...(size !== undefined ? { size } : {}),
        status: 'error',
        ...(localRelPath ? { localRelPath } : {}),
        ...(sourceUri ? { sourceUri } : {}),
        error: localRelPath ? '附件链接已过期，点击重试' : '附件链接已过期，请重新选择',
        canRetry: Boolean(localRelPath),
      };
    }
    return {
      id,
      name,
      mime,
      ...(size !== undefined ? { size } : {}),
      status: 'ready',
      url: rawUrl,
      ...(sourceUri ? { sourceUri } : {}),
    };
  }

  if (rawStatus === 'uploading') {
    return {
      id,
      name,
      mime,
      ...(size !== undefined ? { size } : {}),
      status: 'uploading',
      ...(localRelPath ? { localRelPath } : {}),
      ...(sourceUri ? { sourceUri } : {}),
    };
  }

  if (rawStatus === 'error') {
    return {
      id,
      name,
      mime,
      ...(size !== undefined ? { size } : {}),
      status: 'error',
      ...(localRelPath ? { localRelPath } : {}),
      ...(sourceUri ? { sourceUri } : {}),
      error: rawError || '上传失败，点击重试',
      canRetry: typeof a.canRetry === 'boolean' ? a.canRetry : Boolean(localRelPath || sourceUri),
    };
  }

  return {
    id,
    name,
    mime,
    ...(size !== undefined ? { size } : {}),
    status: 'error',
    ...(localRelPath ? { localRelPath } : {}),
    ...(sourceUri ? { sourceUri } : {}),
    error: '附件状态异常，请重新选择',
    canRetry: false,
  };
}

export function draftFromText(text: string): ComposerDraft {
  const bounded = boundedDraft(text);
  if (!bounded) return EMPTY_COMPOSER_DRAFT;
  return {
    parts: [{ type: 'text', text: bounded }],
    refs: [],
    attachments: [],
  };
}

export function draftPlainText(draft: ComposerDraft): string {
  let out = '';
  for (const part of draft.parts) {
    out += part.type === 'text' ? part.text : part.mention;
  }
  return out;
}

export function isComposerDraftEmpty(draft: ComposerDraft): boolean {
  if (draft.attachments.length > 0) return false;
  for (const part of draft.parts) {
    if (part.type === 'pill') return false;
    if (part.text.trim().length > 0) return false;
  }
  return true;
}

/** Normalize parts, refs, and attachments while keeping exact pill position & attachment order. */
export function normalizeComposerDraft(draft: ComposerDraft): ComposerDraft {
  const validRefsByKey = new Map<string, FlopsRef>();
  for (const rawRef of (draft.refs || []).slice(0, DRAFT_MAX_REFS)) {
    const clean = sanitizeDraftRef(rawRef);
    if (clean && !validRefsByKey.has(clean.key)) {
      validRefsByKey.set(clean.key, clean);
    }
  }

  const hasValidPill = (draft.parts || []).some(
    p => p.type === 'pill' && validRefsByKey.has(p.refKey),
  );

  const normalizedParts: DraftEditorPart[] = [];
  const usedRefs: FlopsRef[] = [];
  const seenRefKeys = new Set<string>();

  if (!hasValidPill) {
    const fullText = (draft.parts || [])
      .filter((p): p is Extract<DraftEditorPart, { type: 'text' }> => p.type === 'text')
      .map(p => p.text)
      .join('');
    const bounded = boundedDraft(fullText);
    if (bounded) {
      normalizedParts.push({ type: 'text', text: bounded });
    }
  } else {
    let remainingBytes = DRAFT_MAX_BYTES;
    for (const part of draft.parts || []) {
      if (part.type === 'pill') {
        const rec = validRefsByKey.get(part.refKey);
        if (!rec) continue;
        const mention = rec.mention_text || part.mention || `@${rec.title || ''}`;
        const title = rec.title ?? part.title ?? '';
        const isPointer = !rec.content_md;
        normalizedParts.push({
          type: 'pill',
          refKey: rec.key,
          mention,
          title,
          isPointer,
        });
        if (!seenRefKeys.has(rec.key)) {
          seenRefKeys.add(rec.key);
          usedRefs.push(rec);
        }
      } else if (typeof part.text === 'string' && part.text.length > 0 && remainingBytes > 0) {
        const bounded = boundUtf8String(part.text, remainingBytes);
        remainingBytes -= bounded.bytes;
        if (bounded.value.length > 0) {
          const prev = normalizedParts[normalizedParts.length - 1];
          if (prev && prev.type === 'text') {
            prev.text += bounded.value;
          } else {
            normalizedParts.push({ type: 'text', text: bounded.value });
          }
        }
      }
    }
  }

  const attachments: DraftAttachment[] = [];
  const seenAttIds = new Set<string>();
  for (const rawAtt of (draft.attachments || []).slice(0, DRAFT_MAX_ATTACHMENTS)) {
    const clean = sanitizeDraftAttachment(rawAtt);
    if (!clean || seenAttIds.has(clean.id)) continue;
    seenAttIds.add(clean.id);
    attachments.push(clean);
  }

  return {
    parts: normalizedParts,
    refs: usedRefs,
    attachments,
  };
}

export function isSameComposerDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return JSON.stringify(normalizeComposerDraft(a)) === JSON.stringify(normalizeComposerDraft(b));
}

export function draftFromEditorState(
  doc: SlateDocument,
  refDataByKey: Map<string, FlopsRef>,
  attachments: PendingAttachment[],
): ComposerDraft {
  const parts: DraftEditorPart[] = [];
  const refs: FlopsRef[] = [];
  const seenRefKeys = new Set<string>();

  doc.forEach((para, idx) => {
    for (const node of para.children) {
      const anyNode = node as Record<string, unknown>;
      if (anyNode.type === 'ref-pill') {
        const refKey = typeof anyNode.refKey === 'string' ? anyNode.refKey : '';
        const rec = refKey ? refDataByKey.get(refKey) : undefined;
        const cleanRec = rec ? sanitizeDraftRef(rec) : null;
        if (!cleanRec) continue;
        const mention =
          cleanRec.mention_text ||
          (typeof anyNode.mention === 'string' ? anyNode.mention : '') ||
          `@${cleanRec.title || ''}`;
        parts.push({
          type: 'pill',
          refKey: cleanRec.key,
          mention,
          title: cleanRec.title || '',
          isPointer: !cleanRec.content_md,
        });
        if (!seenRefKeys.has(cleanRec.key)) {
          seenRefKeys.add(cleanRec.key);
          refs.push(cleanRec);
        }
      } else if (typeof anyNode.text === 'string' && anyNode.text.length > 0) {
        parts.push({ type: 'text', text: anyNode.text });
      }
    }
    if (idx < doc.length - 1) {
      parts.push({ type: 'text', text: '\n' });
    }
  });

  const draftAttachments: DraftAttachment[] = (attachments || []).map(a => ({
    id: a.id,
    name: a.name,
    mime: a.mime,
    ...(typeof a.size === 'number' ? { size: a.size } : {}),
    status: a.status,
    ...(a.url ? { url: a.url } : {}),
    ...(a.localRelPath ? { localRelPath: a.localRelPath } : {}),
    ...(a.uri ? { sourceUri: a.uri } : {}),
    ...(a.error ? { error: a.error } : {}),
    ...(typeof a.canRetry === 'boolean' ? { canRetry: a.canRetry } : {}),
  }));

  return normalizeComposerDraft({ parts, refs, attachments: draftAttachments });
}

export function draftToSlateDocument(draft: ComposerDraft): {
  doc: SlateDocument;
  refDataByKey: Map<string, FlopsRef>;
  content: FlowDocContent;
} {
  const refDataByKey = new Map<string, FlopsRef>();
  for (const r of draft.refs || []) {
    const clean = sanitizeDraftRef(r);
    if (clean) refDataByKey.set(clean.key, clean);
  }

  const content: FlowDocContent = [];
  const paragraphs: SlateDocument = [];
  let current: Descendant[] = [];

  const flushParagraph = () => {
    paragraphs.push({
      type: 'paragraph',
      children: current.length > 0 ? current : ([{ text: '' }] as unknown as Descendant[]),
    });
    current = [];
  };

  for (const part of draft.parts || []) {
    if (part.type === 'pill') {
      const rec = refDataByKey.get(part.refKey);
      if (!rec) continue;
      const mention = rec.mention_text || part.mention || `@${rec.title || ''}`;
      const title = rec.title || part.title || '';
      const isPointer = !rec.content_md;
      content.push({
        type: 'pill',
        refKey: rec.key,
        mention,
        title,
        isPointer,
      });
      current.push({
        type: 'ref-pill',
        refKey: rec.key,
        mention,
        title,
        isPointer,
        children: [{ text: '' }],
      } as unknown as Descendant);
    } else if (part.text.length > 0) {
      content.push({ type: 'text', text: part.text });
      const lines = part.text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 0) {
          current.push({ text: lines[i] } as unknown as Descendant);
        }
        if (i < lines.length - 1) {
          flushParagraph();
        }
      }
    }
  }

  flushParagraph();
  return { doc: paragraphs, refDataByKey, content };
}

export function parseStoredDraftV2(raw: string): RestoredComposerDraft {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      draft: EMPTY_COMPOSER_DRAFT,
      warning: '草稿数据已损坏，未能恢复原内容',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      draft: EMPTY_COMPOSER_DRAFT,
      warning: '草稿数据已损坏，未能恢复原内容',
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 2) {
    return {
      draft: EMPTY_COMPOSER_DRAFT,
      warning: '草稿数据格式不兼容，未能恢复原内容',
    };
  }

  const warnings: string[] = [];
  const rawRefs = Array.isArray(obj.refs) ? obj.refs : [];
  const validRefs: FlopsRef[] = [];
  const validRefKeys = new Set<string>();
  let invalidRefCount = 0;

  for (const r of rawRefs.slice(0, DRAFT_MAX_REFS)) {
    const clean = sanitizeDraftRef(r);
    if (clean) {
      if (!validRefKeys.has(clean.key)) {
        validRefKeys.add(clean.key);
        validRefs.push(clean);
      }
    } else {
      invalidRefCount += 1;
    }
  }

  const rawParts = Array.isArray(obj.parts) ? obj.parts : [];
  const parts: DraftEditorPart[] = [];
  let droppedPillCount = 0;

  for (const p of rawParts) {
    if (!p || typeof p !== 'object') continue;
    const item = p as Record<string, unknown>;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
    } else if (item.type === 'pill') {
      const refKey = typeof item.refKey === 'string' ? item.refKey.trim() : '';
      if (refKey && validRefKeys.has(refKey)) {
        parts.push({
          type: 'pill',
          refKey,
          mention: typeof item.mention === 'string' ? item.mention : '',
          title: typeof item.title === 'string' ? item.title : '',
          isPointer: Boolean(item.isPointer),
        });
      } else {
        droppedPillCount += 1;
      }
    }
  }

  if (invalidRefCount > 0 || droppedPillCount > 0) {
    warnings.push('部分引用数据损坏，未能恢复，请重新引用');
  }

  const rawAttachments = Array.isArray(obj.attachments) ? obj.attachments : [];
  const attachments: DraftAttachment[] = [];
  let corruptedAttCount = 0;
  for (const a of rawAttachments.slice(0, DRAFT_MAX_ATTACHMENTS)) {
    const clean = sanitizeDraftAttachment(a);
    if (clean) {
      if (clean.status === 'error' && clean.error?.includes('损坏')) {
        corruptedAttCount += 1;
      }
      attachments.push(clean);
    }
  }
  if (corruptedAttCount > 0) {
    warnings.push('部分附件记录已损坏，请重新选择');
  }

  const normalized = normalizeComposerDraft({ parts, refs: validRefs, attachments });
  return {
    draft: normalized,
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
  };
}

// Serialize reads/writes per key: a late write must never resurrect a cleared draft.
const operations = new Map<string, Promise<unknown>>();
function serial<T>(key: string, action: () => Promise<T>): Promise<T> {
  const next = (operations.get(key) || Promise.resolve()).then(action);
  const settled = next.catch(() => undefined);
  operations.set(key, settled);
  settled.then(() => {
    if (operations.get(key) === settled) operations.delete(key);
  });
  return next;
}

const live = new Map<string, Set<ComposerDraftSession>>();
const cleanupHooks = new Set<(key: string) => void>();

export function registerComposerDraftCleanup(hook: (key: string) => void): () => void {
  cleanupHooks.add(hook);
  return () => {
    cleanupHooks.delete(hook);
  };
}

async function readStoredDraft(key: string): Promise<RestoredComposerDraft> {
  const rawV2 = await AsyncStorage.getItem(key);
  if (rawV2 !== null) {
    return parseStoredDraftV2(rawV2);
  }
  const legacyKey = legacyKeyFromKey(key);
  if (legacyKey) {
    const rawV1 = await AsyncStorage.getItem(legacyKey);
    if (rawV1) {
      return { draft: draftFromText(rawV1) };
    }
  }
  return { draft: EMPTY_COMPOSER_DRAFT };
}

async function writeStoredDraft(key: string, draft: ComposerDraft): Promise<void> {
  const legacyKey = legacyKeyFromKey(key);
  if (isComposerDraftEmpty(draft)) {
    await AsyncStorage.removeItem(key);
    if (legacyKey) {
      await AsyncStorage.removeItem(legacyKey).catch(() => undefined);
    }
    return;
  }
  const envelope: StoredDraftEnvelopeV2 = {
    version: 2,
    parts: draft.parts,
    refs: draft.refs,
    attachments: draft.attachments,
    updatedAt: Date.now(),
  };
  await AsyncStorage.setItem(key, JSON.stringify(envelope));
  if (legacyKey) {
    await AsyncStorage.removeItem(legacyKey).catch(() => undefined);
  }
}

export class ComposerDraftSession {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draft: ComposerDraft = EMPTY_COMPOSER_DRAFT;
  private restoredDraft: ComposerDraft = EMPTY_COMPOSER_DRAFT;
  private inflightFlush: Promise<void> | null = null;
  private dirty = false;
  private changed = false;
  private ready = false;
  private closed = false;
  private deleted = false;

  constructor(private key: string) {
    const sessions = live.get(key) || new Set<ComposerDraftSession>();
    sessions.add(this);
    live.set(key, sessions);
  }

  async restore(
    apply: (restored: RestoredComposerDraft) => void,
    reconcile?: ComposerDraftReconciler,
  ): Promise<void> {
    try {
      let restored = await serial(this.key, () => readStoredDraft(this.key));
      if (this.closed || this.deleted || this.changed) return;
      if (reconcile) {
        const reconciled = await reconcile(restored.draft, this.key);
        const warning = [restored.warning, reconciled.warning].filter(Boolean).join('；') || undefined;
        restored = {
          draft: normalizeComposerDraft(reconciled.draft),
          ...(warning ? { warning } : {}),
        };
      }
      if (!this.closed && !this.deleted && !this.changed) {
        this.restoredDraft = restored.draft;
        this.draft = restored.draft;
        apply(restored);
      }
    } catch {
      /* Storage failure must not block typing. */
    } finally {
      this.ready = true;
    }
  }

  change(draft: ComposerDraft, opts: ComposerDraftChangeOptions = {}): void {
    if (this.closed || this.deleted) return;
    const { explicitClear = false, immediate = false } = opts;
    const normalized = normalizeComposerDraft(draft);
    const empty = isComposerDraftEmpty(normalized);

    // Native mount/reset may emit an empty document before the disk read settles.
    if (!this.ready && !this.changed && empty && !explicitClear) return;
    // Ignore native setContent echo right after restore or focus resync if nothing changed.
    if (this.ready && !explicitClear && isSameComposerDraft(normalized, this.draft)) return;

    this.changed = true;
    this.draft = normalized;
    this.dirty = true;
    clearTimeout(this.timer);
    if (empty || explicitClear || immediate) {
      this.flush().catch(() => undefined);
      return;
    }
    this.timer = setTimeout(() => {
      this.flush().catch(() => undefined);
    }, DRAFT_DEBOUNCE_MS);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.deleted) return;
    if (!this.dirty) {
      if (this.inflightFlush) await this.inflightFlush;
      return;
    }
    this.dirty = false;
    const snapshot = this.draft;
    const task = (async () => {
      try {
        await serial(this.key, () => writeStoredDraft(this.key, snapshot));
      } catch {
        if (!this.closed && !this.deleted) this.dirty = true;
      }
    })();
    this.inflightFlush = task;
    try {
      await task;
    } finally {
      if (this.inflightFlush === task) this.inflightFlush = null;
    }
  }

  invalidate(): void {
    this.deleted = true;
    this.dirty = false;
    clearTimeout(this.timer);
  }

  close(): void {
    this.flush().catch(() => undefined);
    this.closed = true;
    const sessions = live.get(this.key);
    sessions?.delete(this);
    if (!sessions?.size) live.delete(this.key);
  }
}

/**
 * Safely patch a single attachment inside an already-persisted draft (used when
 * an in-flight upload finishes after the user switched away from that conversation).
 * Never resurrects a cleared/deleted draft or re-adds a removed attachment.
 */
export async function patchPersistedDraftAttachment(
  key: string,
  attachmentId: string,
  updater: (current: DraftAttachment) => DraftAttachment | null,
): Promise<boolean> {
  if (!key || !attachmentId) return false;
  try {
    return await serial(key, async () => {
      const rawV2 = await AsyncStorage.getItem(key);
      if (rawV2 === null) return false;
      const parsed = parseStoredDraftV2(rawV2);
      const idx = parsed.draft.attachments.findIndex(a => a.id === attachmentId);
      if (idx < 0) return false;
      const updated = updater(parsed.draft.attachments[idx]);
      const nextAttachments = [...parsed.draft.attachments];
      if (updated === null) {
        nextAttachments.splice(idx, 1);
      } else {
        nextAttachments[idx] = updated;
      }
      const nextDraft = normalizeComposerDraft({
        ...parsed.draft,
        attachments: nextAttachments,
      });
      await writeStoredDraft(key, nextDraft);
      return true;
    });
  } catch {
    return false;
  }
}

export async function clearComposerDraft(
  account: Account,
  conversationId: string,
): Promise<void> {
  const key = composerDraftKey(account, conversationId);
  if (!key) return;
  live.get(key)?.forEach(session => session.invalidate());
  cleanupHooks.forEach(hook => {
    try {
      hook(key);
    } catch {
      /* best effort */
    }
  });
  const legacyKey = legacyKeyFromKey(key);
  try {
    await serial(key, async () => {
      await AsyncStorage.removeItem(key);
      if (legacyKey) {
        await AsyncStorage.removeItem(legacyKey).catch(() => undefined);
      }
    });
  } catch {
    /* best effort */
  }
}
