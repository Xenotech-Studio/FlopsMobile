import type { ChatV2StreamStart } from '../api';
export type RegenerateAnchor = {
  userMessageId?: string;
  replyMessageId?: string;
  reprocessMessageId?: string;
};
type AnchorMessage = {role: string; _msg_id?: string; arrival?: string; isMeta?: boolean};

/** Shared by reply, empty reply, error and edit controls. Never cross an unacknowledged input. */
export function resolveRegenerateAnchor(messages: readonly AnchorMessage[], index: number): RegenerateAnchor | null {
  for (let i = Math.min(index, messages.length - 1); i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m._msg_id) return {replyMessageId: m._msg_id};
    if (m.arrival === 'injection') continue;
    if (m.role === 'user' && !m.isMeta) return m._msg_id ? {userMessageId: m._msg_id} : null;
    if (m.role === 'task_event') return m._msg_id ? {reprocessMessageId: m._msg_id} : null;
  }
  return null;
}
export const MISSING_REGENERATE_ANCHOR = '这条消息尚无可用的历史身份，请等待同步或重新加载后重试；不会重答其他回合。';
export type RegenerateSnapshot = {
  convId: string;
  start: Extract<ChatV2StreamStart, { tag: 'regenerate' }>;
};
export function createRegenerateSnapshot(
  convId: string, anchor: RegenerateAnchor | null, message?: string, refs?: unknown[],
): RegenerateSnapshot {
  const userId = anchor?.userMessageId?.trim();
  const replyId = anchor?.replyMessageId?.trim();
  const eventId = anchor?.reprocessMessageId?.trim();
  if (!convId || [userId, replyId, eventId].filter(Boolean).length !== 1) {
    throw new Error(MISSING_REGENERATE_ANCHOR);
  }
  if (message !== undefined && !userId) throw new Error('编辑消息必须使用用户消息 ID');
  return JSON.parse(JSON.stringify({
    convId,
    start: {
      tag: 'regenerate',
      ...(userId ? {regenerate_user_message_id: userId}
        : replyId ? {regenerate_reply_message_id: replyId}
        : {regenerate_after_message_id: eventId}),
      ...(message !== undefined ? {message} : {}),
      ...(refs ? {flops_refs: refs} : {}),
    },
  })) as RegenerateSnapshot;
}
/** Only a local projection: a missing input in the window never prevents a server request. */
export function findRegenerateTarget(messages: readonly AnchorMessage[], snapshot: RegenerateSnapshot): number {
  const s = snapshot.start;
  if (s.regenerate_user_message_id) return messages.findIndex(m => m.role === 'user' && !m.isMeta && m.arrival !== 'injection' && m._msg_id === s.regenerate_user_message_id);
  if (s.regenerate_after_message_id) return messages.findIndex(m => m.role === 'task_event' && m._msg_id === s.regenerate_after_message_id);
  const reply = messages.findIndex(m => m.role === 'assistant' && m._msg_id === s.regenerate_reply_message_id);
  for (let i = reply - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.arrival !== 'injection' && ((m.role === 'user' && !m.isMeta) || m.role === 'task_event')) return i;
  }
  return -1;
}
export function confirmedRegenerate(snapshot: RegenerateSnapshot): RegenerateSnapshot {
  return {...snapshot, start: {...snapshot.start, confirm_non_latest_regenerate: true}};
}
