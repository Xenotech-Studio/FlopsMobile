import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredKUser } from '../lib/kUserStorage';
import {
  aesGcmEncrypt,
  aesGcmDecrypt,
  base64ToBytes,
  bytesToBase64,
} from '../lib/srp';

export type InputScope = { server_base_url: string; user_id: string };
export type InputRecord = {
  id: string;
  conversationId: string;
  message: string | Array<Record<string, unknown>>;
  flops_refs: unknown[];
  direct_subagent?: Record<string, unknown>;
  direct_input: boolean;
  createdAt: number;
  historyLength?: number;
  pending?: boolean;
  local_pending?: boolean;
};
export type InputReceipt = {
  client_msg_id: string;
  state?: string;
  message_id?: string;
  delivered_at?: string;
};
export type InputResponse = {
  protocol?: number;
  receipt?: InputReceipt | null;
  cancelled?: boolean;
  id?: string;
};

/** UUID v4 works in RN and non-secure WebViews; never fall back to weak randomness. */
export function newInputId(): string {
  const bytes = new Uint8Array(16);
  const crypto = (
    globalThis as unknown as {
      crypto?: { getRandomValues(a: Uint8Array): Uint8Array };
    }
  ).crypto;
  if (!crypto?.getRandomValues)
    throw new Error('安全随机数不可用，请重新启动客户端');
  crypto.getRandomValues(bytes);
  // eslint-disable-next-line no-bitwise
  bytes[6] = (bytes[6] & 15) | 64;
  // eslint-disable-next-line no-bitwise
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
    12,
    16,
  )}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const prefix = (scope: InputScope) =>
  `@FlopsMobile/input-v2:${encodeURIComponent(
    scope.server_base_url,
  )}:${encodeURIComponent(scope.user_id)}:`;
const locks = new Map<string, Promise<unknown>>();
async function serialized<T>(
  key: string,
  action: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  locks.set(key, next);
  try {
    return await next;
  } finally {
    if (locks.get(key) === next) locks.delete(key);
  }
}
async function storageKey(): Promise<Uint8Array> {
  const encoded = await getStoredKUser();
  if (!encoded)
    throw new Error('待发消息需要本机密钥，请登录解锁后重试；现有密文不会删除');
  return base64ToBytes(encoded);
}
async function decode(raw: string): Promise<InputRecord> {
  return JSON.parse(
    new TextDecoder().decode(
      aesGcmDecrypt(base64ToBytes(raw), await storageKey()),
    ),
  ) as InputRecord;
}
export async function retainInput(
  scope: InputScope,
  record: InputRecord,
): Promise<InputRecord> {
  const name = prefix(scope) + record.id;
  return serialized(name, async () => {
    const old = await AsyncStorage.getItem(name);
    if (old) {
      const existing = await decode(old);
      if (
        existing.conversationId &&
        record.conversationId &&
        existing.conversationId !== record.conversationId
      ) {
        throw new Error('该发送记录属于另一对话，请返回原对话重试');
      }
      if (existing.conversationId || !record.conversationId) return existing;
      // Bind a welcome-screen draft to the newly created conversation without changing its payload.
      record = { ...existing, conversationId: record.conversationId };
    }
    const encrypted = aesGcmEncrypt(
      new TextEncoder().encode(JSON.stringify(record)),
      await storageKey(),
    );
    await AsyncStorage.setItem(name, bytesToBase64(encrypted));
    return record;
  });
}
export async function listInputs(
  scope: InputScope,
  conversationId: string,
): Promise<InputRecord[]> {
  const names = (await AsyncStorage.getAllKeys()).filter(name =>
    name.startsWith(prefix(scope)),
  );
  const rows: InputRecord[] = [];
  for (const name of names) {
    const raw = await AsyncStorage.getItem(name);
    if (raw) {
      const row = await decode(raw);
      if (row.conversationId === conversationId) rows.push(row);
    }
  }
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}
export function acknowledgeInput(
  scope: InputScope,
  id: string,
  response: InputResponse,
): Promise<void> {
  if (response.protocol !== 2 || response.receipt?.client_msg_id !== id) {
    return Promise.reject(
      new Error('服务端尚未确认持久接收；消息已保留，请刷新或升级后重试'),
    );
  }
  const name = prefix(scope) + id;
  return serialized(name, () => AsyncStorage.removeItem(name));
}
export function discardInput(scope: InputScope, id: string): Promise<void> {
  const name = prefix(scope) + id;
  return serialized(name, () => AsyncStorage.removeItem(name));
}
export function pendingInput(item: {
  state?: unknown;
  message_id?: unknown;
  delivered_at?: unknown;
}): boolean {
  return (
    !item.message_id &&
    !item.delivered_at &&
    !['delivered', 'completed', 'cancelled', 'failed'].includes(
      String(item.state),
    )
  );
}
export function cancellationOutcome(
  result: InputResponse,
  id: string,
): { remove: boolean; message: string } {
  if (
    result.protocol !== 2 ||
    (result.receipt && result.receipt.client_msg_id !== id)
  ) {
    throw new Error('未收到匹配的取消回执，消息已保留，请刷新后重试');
  }
  if (result.cancelled || result.receipt?.state === 'cancelled')
    return { remove: true, message: '已取消待发消息' };
  if (result.receipt && !pendingInput(result.receipt))
    return {
      remove: true,
      message:
        result.receipt.state === 'failed'
          ? '本次处理已结束，已移除过期的待发显示；消息记录仍保留。'
          : '这条消息已进入对话，已移除过期的待发显示；此操作不会撤回消息或停止回复。',
    };
  return {
    remove: false,
    message: '服务端尚未完成接收，消息已保留并刷新状态；请稍后重试取消。',
  };
}
