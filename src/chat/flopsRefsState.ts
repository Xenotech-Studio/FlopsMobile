import { normalizeFlopsRefs, type FlopsRef } from './flopsRefs';

/** 原始 metadata 与本地气泡共用的 Ref 状态；失败不能规整成空数组。 */
export type FlopsRefsView = {
  flops_refs?: FlopsRef[];
  flops_refs_ciphertext?: unknown;
  flops_refs_decryption_error?: unknown;
};

export const FLOPS_REFS_UNAVAILABLE_TEXT = '引用尚未解锁或解密失败，请重新解锁后重试。';

export function flopsRefsUnavailable(value: unknown): boolean {
  return !!value && typeof value === 'object' && (
    Object.prototype.hasOwnProperty.call(value, 'flops_refs_ciphertext') ||
    Object.prototype.hasOwnProperty.call(value, 'flops_refs_decryption_error')
  );
}

/** canonical 历史及 SSE → 本地气泡。保留错误和原密文，不展示与它同时存在的旧明文。 */
export function flopsRefsForView(metadata: unknown): FlopsRefsView {
  if (!metadata || typeof metadata !== 'object') return {};
  const meta = metadata as Record<string, unknown>;
  if (flopsRefsUnavailable(meta)) {
    return {
      ...(Object.prototype.hasOwnProperty.call(meta, 'flops_refs_ciphertext')
        ? { flops_refs_ciphertext: meta.flops_refs_ciphertext } : {}),
      flops_refs_decryption_error: meta.flops_refs_decryption_error || 'missing_key',
    };
  }
  const refs = normalizeFlopsRefs(meta.flops_refs);
  return refs.length > 0 ? { flops_refs: refs } : {};
}

/** 在复制、编辑、重发等动作之前检查；调用方展示错误后保留原消息。 */
export function requireReadableFlopsRefs(value: unknown): void {
  if (flopsRefsUnavailable(value)) throw new Error(FLOPS_REFS_UNAVAILABLE_TEXT);
}

export function requireReadableQueueMessage(item: Record<string, unknown>): void {
  requireReadableFlopsRefs(item.metadata);
  if (Object.prototype.hasOwnProperty.call(item, 'content_ciphertext') ||
      (typeof item.content === 'string' && item.content.startsWith('[encrypted '))) {
    throw new Error('待发消息尚未完整解密，请重新解锁后重试。');
  }
}
