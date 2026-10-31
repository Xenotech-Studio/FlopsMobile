import AsyncStorage from '@react-native-async-storage/async-storage';

export const DRAFT_DEBOUNCE_MS = 600;
export const DRAFT_MAX_BYTES = 20 * 1024;
type Account = { user_id: string; server_base_url: string };

export function composerDraftKey(account: Account | null, conversationId: string): string | null {
  if (!account?.user_id || !conversationId) return null;
  return '@FlopsMobile/composerDraft.v1/' +
    [account.server_base_url.replace(/\/+$/, ''), account.user_id, conversationId]
      .map(encodeURIComponent).join('/');
}

/** Desktop stores trimmed plain text. Bound UTF-8 size without splitting surrogate pairs. */
export function boundedDraft(text: string): string {
  let bytes = 0;
  let result = '';
  for (const char of text.trim()) {
    const cp = char.codePointAt(0)!;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + size > DRAFT_MAX_BYTES) break;
    bytes += size;
    result += char;
  }
  return result;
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

export class ComposerDraftSession {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private text = '';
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

  async restore(apply: (text: string) => void): Promise<void> {
    try {
      const raw = await serial(this.key, () => AsyncStorage.getItem(this.key));
      if (!this.closed && !this.deleted && !this.changed) apply(boundedDraft(raw || ''));
    } catch { /* Storage failure must not block typing. */ }
    finally { this.ready = true; }
  }

  change(text: string, explicitClear = false): void {
    if (this.closed || this.deleted) return;
    // Native mount/reset may emit an empty document before the disk read settles.
    if (!this.ready && !this.changed && !text && !explicitClear) return;
    this.changed = true;
    this.text = boundedDraft(text);
    this.dirty = true;
    clearTimeout(this.timer);
    if (!this.text) { this.flush(); return; }
    this.timer = setTimeout(() => { this.flush(); }, DRAFT_DEBOUNCE_MS);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.dirty || this.deleted) return;
    this.dirty = false;
    const text = this.text;
    try {
      await serial(this.key, () => text
        ? AsyncStorage.setItem(this.key, text) : AsyncStorage.removeItem(this.key));
    } catch {
      if (!this.closed && !this.deleted) this.dirty = true;
    }
  }

  invalidate(): void {
    this.deleted = true;
    this.dirty = false;
    clearTimeout(this.timer);
  }

  close(): void {
    this.flush();
    this.closed = true;
    const sessions = live.get(this.key);
    sessions?.delete(this);
    if (!sessions?.size) live.delete(this.key);
  }
}

export async function clearComposerDraft(account: Account, conversationId: string): Promise<void> {
  const key = composerDraftKey(account, conversationId);
  if (!key) return;
  live.get(key)?.forEach(session => session.invalidate());
  try { await serial(key, () => AsyncStorage.removeItem(key)); } catch { /* best effort */ }
}
