import {extractInjectionImages, type UserMessageImage} from '../chat/userMessageMedia';
import {normalizeFlopsAttachments, type FlopsAttachment, type ChatMessage, type StreamBlock} from './chatLocalMessages';

export type Injection = {
  id?: string; _msg_id?: string | null; client_msg_id?: string;
  content?: unknown; text?: string; content_ciphertext?: unknown;
  metadata?: Record<string, unknown> | null;
  images?: UserMessageImage[];
  attachments?: FlopsAttachment[];
};
export function injectionKeys(value: Injection): string[] {
  const client = value.client_msg_id || value.metadata?.client_msg_id || value.id;
  return [...(client ? [`input:${client}`] : []), ...(value._msg_id ? [`message:${value._msg_id}`] : [])];
}
export function sameInjection(a: Injection, b: Injection): boolean {
  const keys = new Set(injectionKeys(a));
  return injectionKeys(b).some(key => keys.has(key));
}
export function injectionText(value: Injection, allowFallback = true): string {
  const content = value.content ?? value.text;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('') : '';
  if (text.trim() || !allowFallback) return text;
  if (value.images?.length || Array.isArray(content) && content.some(p => p?.type === 'image_url' || p?.type === 'image')) return '图片消息';
  if (value.attachments?.length || Array.isArray(value.metadata?.flops_attachments) && value.metadata.flops_attachments.length ||
      Array.isArray(content) && content.some(p => p?.type === 'flops_attachment')) return '附件消息';
  if (Array.isArray(value.metadata?.flops_refs) && value.metadata.flops_refs.length) return '引用消息';
  if (value.content_ciphertext || value.metadata?.decrypt_error) return '消息暂时无法解密，请解锁会话后重试';
  return '';
}
export function injectionAttachments(value: Injection): FlopsAttachment[] {
  const parts = Array.isArray(value.content)
    ? value.content.filter(part => part?.type === 'flops_attachment') : [];
  const files = normalizeFlopsAttachments(value.metadata?.flops_attachments);
  const byUrl = new Map<string, FlopsAttachment>();
  for (const file of [...normalizeFlopsAttachments(parts), ...files, ...(value.attachments ?? [])]) {
    if (/^https?:\/\/[^\s]+$/i.test(file.url)) byUrl.set(file.url, { ...byUrl.get(file.url), ...file });
  }
  return [...byUrl.values()];
}
export function injectionBlock(value: Injection): Extract<StreamBlock, {type:'user_injection'}> {
  return {...value, type:'user_injection', arrival:'injection',
    images: value.images ?? extractInjectionImages(value.content, value.metadata),
    attachments: injectionAttachments(value),
    content:injectionText(value, !Array.isArray(value.metadata?.flops_refs) || !value.metadata.flops_refs.length),
    client_msg_id: String(value.client_msg_id || value.metadata?.client_msg_id || value.id || '') || undefined};
}
export function upsertInjection(blocks: StreamBlock[], value: Injection): StreamBlock[] {
  const block = injectionBlock(value);
  if (!injectionText(value) && !block.images?.length && !block.attachments?.length) return blocks;
  const index = blocks.findIndex(b => b.type === 'user_injection' && sameInjection(b, block));
  return index < 0 ? [...blocks, block] : blocks.map((b,i) => i===index ? {...b,...block} : b);
}
export function injectionBlocks(messages: readonly unknown[]): Injection[] {
  return messages.flatMap<Injection>(m => {
    const message = m as ChatMessage | undefined;
    if (message?.role === 'user' && message.arrival === 'injection') {
      return [{...message, metadata: {flops_refs: message.flops_refs}}];
    }
    const blocks = (m as {blocks?: StreamBlock[]})?.blocks;
    return Array.isArray(blocks) ? blocks.filter(b => b.type === 'user_injection') : [];
  });
}
export function reconcileInjections<T extends Injection>(pending: T[], blocks: readonly unknown[]): T[] {
  const next = pending.filter(item => !blocks.some(block => injectionText(block as Injection) && sameInjection(item,block as Injection)));
  return next.length===pending.length ? pending : next;
}

export function withoutPersistedInjections(blocks: StreamBlock[], messages: readonly unknown[]): StreamBlock[] {
  const persisted = injectionBlocks(messages);
  return blocks.filter(block => block.type !== 'user_injection' ||
    !persisted.some(saved => injectionText(saved) && sameInjection(block, saved)));
}
