import type { ChatMessage } from './chatLocalMessages';
import { rawMessagesToLocal } from './chatLocalMessages';
import type { ConversationMessage } from '../api';
import type { InputRecord } from './inputOutbox';

/** Capture all content before clearing native composer; receipts never clear a later draft. */
export function startInputPresentation(
  record: InputRecord,
  clear: () => void,
  publish: (item: InputRecord) => void,
): InputRecord {
  const snapshot = JSON.parse(JSON.stringify(record)) as InputRecord;
  snapshot.pending = true;
  snapshot.local_pending = false;
  clear();
  publish(snapshot);
  return snapshot;
}
export function projectInputs(
  messages: ChatMessage[],
  inputs: InputRecord[],
  conversationId: string,
): ChatMessage[] {
  const known = new Set(messages.map(m => m.client_msg_id).filter(Boolean));
  const unique = new Map(
    inputs
      .filter(
        i =>
          i.direct_input &&
          i.conversationId === conversationId &&
          !known.has(i.id),
      )
      .map(i => [i.id, i]),
  );
  const result = [...messages];
  const boundary = (i: InputRecord) =>
    Math.max(0, Math.min(i.historyLength ?? messages.length, messages.length));
  [...unique.values()]
    .sort((a, b) => boundary(a) - boundary(b))
    .forEach((i, offset) => {
      const parts = Array.isArray(i.message) ? i.message : [];
      const attachments = parts.filter(p => p.type === 'flops_attachment');
      const raw = {
        role: 'user',
        content: i.message,
        metadata: {
          client_msg_id: i.id,
          flops_refs: i.flops_refs,
          flops_attachments: attachments,
        },
      } as ConversationMessage;
      result.splice(
        boundary(i) + offset,
        0,
        ...rawMessagesToLocal([raw]).map(m => ({ ...m, _key: undefined })),
      );
    });
  return result;
}
