import type { FlopsRef } from './flopsRefs';
export type RefAnchor = { message_role: 'user' | 'assistant'; msg_id?: string; run_id?: string; label?: string; preview?: string };
export type RefConversation = {
  id?: string; conversation_id?: string; title?: string; encrypted?: boolean;
  active_chat_v2_run_id?: string; pending_user_interaction?: { run_id?: string };
  messages?: Array<{ role?: string; content?: unknown; _msg_id?: string; run_id?: string; isMeta?: boolean; kind?: string }>;
};
export function isConversationRef(ref: unknown): boolean;
export const ENCRYPTED_REF_GUIDANCE: string;
export function conversationRefNavigationKey(meta: {
  authorized_conversations_ciphertext?: string; authorized_conversation_scopes?: Record<string, string[]>;
  subagent_children_ciphertext?: string;
} | null, currentKey: Uint8Array, targetId: string, crypto: {
  decryptJson: (ciphertext: string, key: Uint8Array) => Record<string, unknown>;
  decodeKey: (encoded: string) => Uint8Array;
}): Uint8Array | null;
export function conversationRefStatus(result: { status?: string; error?: string }): string;
export function conversationRefCandidates(conversation: RefConversation): RefAnchor[];
export function buildConversationRef(conversation: RefConversation, anchor?: RefAnchor | null, existing?: FlopsRef[] | Map<string, FlopsRef>): FlopsRef;
export function prepareConversationRefCredentials(refs: unknown[] | undefined, options: {
  currentId: string;
  fetchMeta: (id: string) => Promise<{ encrypted?: boolean } | null>;
  resolveKey: (id: string) => Promise<Uint8Array | null>;
  wrapKey: (key: Uint8Array) => Promise<string>;
}): Promise<{ k_conv_wire?: string; flops_ref_credentials?: Array<{ conversation_id: string; target_k_conv_wire: string }> }>;
export function conversationRefUrl(ref: FlopsRef | RefConversation): string;
