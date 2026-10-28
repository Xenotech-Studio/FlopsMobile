import type { ChatV2StreamStart } from '../api';
export type RegenerateSnapshot = {
  convId: string;
  start: Extract<ChatV2StreamStart, { tag: 'regenerate' }>;
};
export function createRegenerateSnapshot(
  convId: string,
  afterUserIndex: number | null,
  userCountBefore: number,
  messageId?: string,
  message?: string,
  refs?: unknown[],
): RegenerateSnapshot {
  if (
    !convId ||
    (messageId
      ? afterUserIndex != null
      : afterUserIndex == null ||
        !Number.isInteger(afterUserIndex) ||
        afterUserIndex < 0)
  ) {
    throw new Error('重新回答必须指定一个有效目标：任务消息 ID 或 user 序号');
  }
  return JSON.parse(
    JSON.stringify({
      convId,
      start: {
        tag: 'regenerate',
        ...(messageId
          ? { regenerate_after_message_id: messageId }
          : { after_user_index: (afterUserIndex || 0) + userCountBefore }),
        ...(message !== undefined ? { message } : {}),
        ...(refs ? { flops_refs: refs } : {}),
      },
    }),
  ) as RegenerateSnapshot;
}
export function confirmedRegenerate(
  snapshot: RegenerateSnapshot,
): RegenerateSnapshot {
  return {
    ...snapshot,
    start: { ...snapshot.start, confirm_non_latest_regenerate: true },
  };
}
