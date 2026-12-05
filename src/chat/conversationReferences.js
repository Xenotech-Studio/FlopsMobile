/** Conversation references persist identities only. Preview text stays in the picker. */
export const isConversationRef = ref => ['conversation_full', 'conversation_message'].includes(ref?.kind);
export const ENCRYPTED_REF_GUIDANCE = '加密对话只能引用到加密对话，请新建或切换到加密对话';

/** Called only after the server has accepted this exact read. Keep the key local. */
export function conversationRefNavigationKey(meta, currentKey, targetId, { decryptJson, decodeKey }) {
  for (const field of ['authorized_conversations_ciphertext', 'subagent_children_ciphertext']) {
    if (!meta?.[field]) continue;
    const scope = meta.authorized_conversation_scopes?.[targetId];
    if (field === 'authorized_conversations_ciphertext' && scope != null && (!Array.isArray(scope) || !scope.includes('read'))) continue;
    try {
      const encoded = decryptJson(meta[field], currentKey)?.[targetId];
      if (typeof encoded !== 'string') continue;
      const key = decodeKey(encoded);
      if (key?.length === 32) return key;
    } catch { /* A legacy child map may still supply this target's key. */ }
  }
  return null;
}

export function conversationRefStatus(result) {
  const labels = {
    work_replaced: '原工作已被替换', message_replaced: '原消息已被移除',
    conversation_unavailable: '对话已删除或不可访问', anchor_unavailable: '引用已失效',
    work_in_progress: '工作尚未完成', credential_required: '引用已锁定，请重新引用',
    credential_invalid: '引用已锁定，请重新引用',
    encrypted_ref_requires_encrypted_conversation: ENCRYPTED_REF_GUIDANCE,
  };
  return labels[result?.status] || result?.error || '暂时无法查看，请重试';
}

export function conversationRefCandidates(conversation) {
  const busy = new Set([conversation?.active_chat_v2_run_id, conversation?.pending_user_interaction?.run_id].filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const message of conversation?.messages || []) {
    if (message.isMeta || message.kind === 'task_event') continue;
    const preview = typeof message.content === 'string' ? message.content.slice(0, 100) : '';
    if (message.role === 'user' && message._msg_id) {
      out.push({ message_role: 'user', msg_id: message._msg_id, label: '用户消息', preview });
    } else if (message.role === 'assistant' && message.run_id && !busy.has(message.run_id) && !seen.has(message.run_id)) {
      seen.add(message.run_id);
      out.push({ message_role: 'assistant', run_id: message.run_id, label: '一轮工作', preview });
    }
  }
  return out;
}

export function buildConversationRef(conversation, anchor = null, existing = []) {
  const cid = String(conversation?.id || conversation?.conversation_id || '').trim();
  if (!cid) throw new Error('对话缺少 ID');
  const kind = anchor ? 'conversation_message' : 'conversation_full';
  const source = { conversation_id: cid, encrypted: Boolean(conversation.encrypted) };
  let suffix = '', label = '对话', mention = '@对话';
  if (anchor) {
    const user = anchor.message_role === 'user';
    const field = user ? 'msg_id' : 'run_id';
    if (!['user', 'assistant'].includes(anchor.message_role) || !anchor[field]) throw new Error('消息缺少稳定 ID，暂不支持引用');
    Object.assign(source, { message_role: anchor.message_role, [field]: anchor[field] });
    suffix = `:${anchor.message_role}:${anchor[field]}`;
    label = user ? '用户消息' : 'Agent 工作';
    mention = user ? '@消息' : '@工作';
  }
  const key = `${kind}:${cid}${suffix}`;
  const records = Array.from(existing instanceof Map ? existing.values() : existing);
  const prior = records.find(ref => ref.key === key);
  if (prior) return prior;
  const used = new Set(records.map(ref => ref.mention_text));
  const base = mention;
  for (let n = 2; used.has(mention); n += 1) mention = `${base}[${n}]`;
  const title = source.encrypted
    ? (anchor ? `加密对话中的${label}` : '加密对话')
    : `${conversation.title || '对话'}${anchor ? ` · ${label}` : ''}`;
  return { key, kind, source, title, mention_text: mention, content_md: '', char_count: 0, captured_at: Math.floor(Date.now() / 1000) };
}

/** Keys never enter a reference record, a draft, or a persisted message. */
export async function prepareConversationRefCredentials(refs, { currentId, fetchMeta, resolveKey, wrapKey }) {
  const ids = [...new Set((refs || []).filter(isConversationRef).map(ref => String(ref.source?.conversation_id || '').trim()))];
  if (!ids.length) return {};
  if (ids.includes('')) throw new Error('引用缺少对话 ID，请重新引用');
  const current = await fetchMeta(currentId);
  const encryptedTargets = [];
  for (const id of ids) {
    const target = id === currentId ? current : await fetchMeta(id);
    if (!target) throw new Error('对话已删除或不可访问');
    if (target.encrypted) encryptedTargets.push(id);
  }
  if (!encryptedTargets.length) return {};
  if (!current?.encrypted) throw new Error(ENCRYPTED_REF_GUIDANCE);
  const currentKey = await resolveKey(currentId);
  if (!currentKey || currentKey.length !== 32) throw new Error('当前对话已锁定，请解锁后重试');
  const credentials = [];
  for (const id of encryptedTargets) {
    const key = id === currentId ? currentKey : await resolveKey(id);
    if (!key || key.length !== 32) throw new Error('被引用对话已锁定，请解锁后重新引用');
    credentials.push({ conversation_id: id, target_k_conv_wire: await wrapKey(key) });
  }
  return { k_conv_wire: await wrapKey(currentKey), flops_ref_credentials: credentials };
}

/** Use the existing conversation access URL, matching Desktop flops-chat-ui. */
export function conversationRefUrl(ref) {
  const cid = String(ref?.source?.conversation_id || ref?.conversation_id || ref?.id || '').trim();
  if (!cid) throw new Error('对话缺少 ID');
  const url = new URL(`/c/${encodeURIComponent(cid)}`, 'https://flops.xenotech.studio');
  if (ref?.kind === 'conversation_message' && ref?.source) {
    const field = ref.source.message_role === 'user' ? 'msg_id' : 'run_id';
    if (ref.source[field]) url.searchParams.set(field, ref.source[field]);
  }
  return url.href;
}
