import '../test-support/flopsRefsTestSetup';
import AsyncStorage from '@react-native-async-storage/async-storage';
import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { buildConversationRef, conversationRefCandidates } from '../src/chat/conversationReferences';
import { ConversationReferencesContext, ConversationReferencePill } from '../src/chat/ConversationReferences';
import { enqueueSendQueue, loadConversationForReference, prepareFlopsRefCredentials, resolveConversationRef, streamChatV2Loop, type Session } from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { aesGcmEncrypt, bytesToBase64, clearCachedKConv, getCachedKConv, setCachedKConv } from '../src/lib/srp';
import { getStoredKUser } from '../src/lib/kUserStorage';
import { rawMessagesToLocal } from '../src/utils/chatLocalMessages';
import { hydrateUserMessageToSlateDocument, serializeSlateDocumentToUserMessage } from '../src/chat/flopsRefs';

const session = { user_id: 'test-user', server_base_url: 'https://example.invalid/', access_token: 'test-token' } as Session;
const request = fetchWithDebugLog as jest.MockedFunction<typeof fetchWithDebugLog>;
const keys = { current: new Uint8Array(32).fill(1), target: new Uint8Array(32).fill(2) };
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubkey = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ref = buildConversationRef({ id: 'target', encrypted: true, title: 'private title' }, { message_role: 'assistant', run_id: 'original' });
const decode = (wire: string) => privateDecrypt({ key: rsa.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(wire, 'base64'));

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.clearAllMocks(); request.mockReset(); clearCachedKConv();
  (getStoredKUser as jest.Mock).mockResolvedValue(bytesToBase64(new Uint8Array(32).fill(9)));
  setCachedKConv('current', keys.current); setCachedKConv('target', keys.target);
  request.mockImplementation(async (url,init) => {
    if (String(url).endsWith('/meta')) return { ok: true, json: async () => ({ encrypted: true }) } as Response;
    if (String(url).endsWith('/transport/pubkey')) return { ok: true, json: async () => ({ pubkey_pem: pubkey }) } as Response;
    if (String(url).endsWith('/send_queue')) return { ok: true, json: async () => init?.method === 'POST'
      ? {protocol:2,id:JSON.parse(String(init.body)).client_msg_id,receipt:{client_msg_id:JSON.parse(String(init.body)).client_msg_id}}
      : {protocol:2,items:[]} } as Response;
    const read = jest.fn().mockResolvedValueOnce({ value: new TextEncoder().encode('data: {"done":true}\n\n'), done: false });
    return { ok: true, body: { getReader: () => ({ read }) } } as unknown as Response;
  });
});
afterEach(() => clearCachedKConv());

test.each(['chat', 'edit', 'queue'])('%s submits independent wrapped credentials with exact original ID', async mode => {
  if (mode === 'queue') await enqueueSendQueue(session, 'current', 'read @工作', [ref]);
  else await streamChatV2Loop(session, 'current', mode === 'edit'
    ? { tag: 'regenerate', after_user_index: 0, message: 'read @工作', flops_refs: [ref] }
    : { tag: 'new_message', message: 'read @工作', flops_refs: [ref] }, jest.fn());
  const call = request.mock.calls.find(([url,init]) => init?.method === 'POST' && /\/(chat_v2|send_queue)$/.test(String(url)))!;
  const body = JSON.parse(String(call[1]?.body));
  expect(body.flops_refs).toEqual([ref]);
  expect(body.flops_ref_credentials).toHaveLength(1);
  expect(decode(body.flops_ref_credentials[0].target_k_conv_wire)).toEqual(Buffer.from(keys.target));
  expect(decode(body.k_conv_wire)).toEqual(Buffer.from(keys.current));
  expect(JSON.stringify(body.flops_refs)).not.toMatch(/private title|wire|credentials/);
});

test('plaintext current is refused before any send endpoint is called', async () => {
  request.mockImplementation(async url => ({ ok: true, json: async () => ({ encrypted: String(url).includes('/target/') }) } as Response));
  await expect(enqueueSendQueue(session, 'current', 'read', [ref])).rejects.toThrow('请新建或切换到加密对话');
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/send_queue'))).toBe(false);
});

test('duplicate targets use one sidecar entry and do not mutate reference records', async () => {
  const before = JSON.stringify(ref);
  expect((await prepareFlopsRefCredentials(session, 'current', [ref, ref])).flops_ref_credentials).toHaveLength(1);
  expect(JSON.stringify(ref)).toBe(before);
});

test('a locked target fails before the queue request while current remains unlocked', async () => {
  clearCachedKConv(); setCachedKConv('current', keys.current);
  await expect(enqueueSendQueue(session, 'current', 'read', [ref])).rejects.toThrow('被引用对话已锁定');
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/send_queue'))).toBe(false);
});

test('resolver supplies current key only and never follows a replacement run', async () => {
  request.mockImplementation(async url => String(url).endsWith('/transport/pubkey')
    ? ({ ok: true, json: async () => ({ pubkey_pem: pubkey }) } as Response)
    : ({ ok: true, json: async () => ({ success: false, status: 'work_replaced' }) } as Response));
  expect(await resolveConversationRef(session, 'current', ref)).toMatchObject({ status: 'work_replaced' });
  const call = request.mock.calls.find(([url]) => String(url).endsWith('/refs/resolve'))!;
  const body = JSON.parse(String(call[1]?.body));
  expect(body.ref.source.run_id).toBe('original');
  expect(body.flops_ref_credentials).toBeUndefined();
  expect(decode(body.k_conv_wire)).toEqual(Buffer.from(keys.current));
});

const envelope = (value: unknown, key: Uint8Array) => bytesToBase64(aesGcmEncrypt(new TextEncoder().encode(JSON.stringify(value)), key));

test('persisted read credentials restore target navigation after its parent and local key are gone', async () => {
  clearCachedKConv(); setCachedKConv('current', keys.current);
  request.mockImplementation(async url => ({ ok: true, json: async () => String(url).endsWith('/transport/pubkey')
    ? { pubkey_pem: pubkey }
    : String(url).endsWith('/refs/resolve') ? { success: true, encrypted: true }
      : { encrypted: true, authorized_conversations_ciphertext: envelope({ target: bytesToBase64(keys.target) }, keys.current), authorized_conversation_scopes: { target: ['read'] } } } as Response));
  expect((await resolveConversationRef(session, 'current', ref)).success).toBe(true);
  expect(getCachedKConv('target')).toEqual(keys.target);
});

test('picker can decrypt a nested child without opening any ancestor first', async () => {
  clearCachedKConv();
  const userKey = new Uint8Array(32).fill(9), grandKey = new Uint8Array(32).fill(3), parentKey = new Uint8Array(32).fill(4);
  (getStoredKUser as jest.Mock).mockResolvedValue(bytesToBase64(userKey));
  const grand = { id: 'grand', encrypted: true, k_conv_blob: bytesToBase64(aesGcmEncrypt(grandKey, userKey)), subagent_children_ciphertext: envelope({ parent: bytesToBase64(parentKey) }, grandKey) };
  const parent = { id: 'parent', encrypted: true, k_conv_parent: 'grand', k_conv_source: 'parent_meta', subagent_children_ciphertext: envelope({ target: bytesToBase64(keys.target) }, parentKey) };
  const target = { id: 'target', encrypted: true, k_conv_parent: 'parent', k_conv_source: 'parent_meta', messages: [{ role: 'user', _msg_id: 'u', content_ciphertext: envelope('current private message', keys.target) }] };
  request.mockImplementation(async url => ({ ok: true, json: async () => String(url).includes('/grand/') ? grand : String(url).includes('/parent/') ? parent : JSON.parse(JSON.stringify(target)) } as Response));
  const conversation = await loadConversationForReference(session, 'target');
  expect(conversation.messages?.[0].content).toBe('current private message');
  expect(conversation.messages?.[0]._msg_id).toBe('u');
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/target?mark_read=false'))).toBe(true);
});

test('history preserves user identity and separates adjacent runs; picker groups an entire run once', () => {
  const messages = [
    { role: 'user', _msg_id: 'u', content: 'edited text' },
    { role: 'assistant', run_id: 'old', content: 'step 1' },
    { role: 'assistant', run_id: 'old', content: 'step 2' },
    { role: 'assistant', run_id: 'new', content: 'new work' },
    { role: 'assistant', content: 'legacy' },
  ];
  const local = rawMessagesToLocal(messages);
  expect(local).toHaveLength(4);
  expect(local[0]).toMatchObject({ _msg_id: 'u' });
  expect(local[1]).toMatchObject({ run_id: 'old' });
  expect(local[2]).toMatchObject({ run_id: 'new' });
  expect(conversationRefCandidates({ messages, active_chat_v2_run_id: 'new' }).map(c => c.msg_id || c.run_id)).toEqual(['u', 'old']);
});

test('native composer hydration and edit serialization keep pointer identity and an explicit empty clear', () => {
  const doc = hydrateUserMessageToSlateDocument('read @工作', [ref]);
  expect(serializeSlateDocumentToUserMessage(doc, new Map([[ref.key, ref]]))).toEqual({ content: 'read @工作', flops_refs: [ref] });
  expect(serializeSlateDocumentToUserMessage([{ type: 'paragraph', children: [{ text: 'removed' }] }], new Map()).flops_refs).toEqual([]);
});

test.each(['work_replaced', 'conversation_unavailable', 'credential_required', 'available'])('pill click shows %s or navigates once', async status => {
  const open = jest.fn();
  const resolve = jest.fn(async () => ({ success: status === 'available', status }));
  let tree!: Renderer.ReactTestRenderer;
  await act(async () => { tree = Renderer.create(<ConversationReferencesContext.Provider value={{ resolve, open }}><ConversationReferencePill refData={ref} style={{}} /></ConversationReferencesContext.Provider>); });
  await act(async () => { await tree.root.findAll(node => typeof node.props.onPress === 'function')[0].props.onPress(); });
  expect(resolve).toHaveBeenCalledWith(ref);
  if (status === 'available') expect(open).toHaveBeenCalledWith('target');
  else {
    expect(open).not.toHaveBeenCalled();
    const labels: Record<string, string> = { work_replaced: '原工作已被替换', conversation_unavailable: '对话已删除', credential_required: '已锁定' };
    const label = labels[status];
    expect(JSON.stringify(tree.toJSON())).toContain(label);
  }
  act(() => tree.unmount());
});

test('HTTP diagnostics mask request keys and never read the resolved conversation body', async () => {
  const debug = jest.requireActual<typeof import('../src/utils/httpDebugLog')>('../src/utils/httpDebugLog');
  const savedFetch = global.fetch;
  const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
  const clone = jest.fn(() => ({ text: async () => 'private resolved conversation' }));
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK', headers: new Headers({ 'content-type': 'application/json' }), clone } as unknown as Response));
  try {
    debug.clearHttpDebugLog();
    await debug.fetchWithDebugLog('https://example.invalid/api/conversations/current/refs/resolve', {
      method: 'POST', body: JSON.stringify({ k_conv_wire: 'private-current-key',
        flops_ref_credentials: [{ conversation_id: 'target', target_k_conv_wire: 'private-target-key' }] }),
    });
    expect(debug.getHttpDebugLogLines().join('\n')).not.toMatch(/private-/);
    expect(clone).not.toHaveBeenCalled();
  } finally { global.fetch = savedFetch; consoleLog.mockRestore(); debug.clearHttpDebugLog(); }
});
