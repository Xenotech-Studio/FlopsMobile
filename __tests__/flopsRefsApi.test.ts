import { nativeDecrypt } from '../test-support/flopsRefsTestSetup';
import { generateKeyPairSync } from 'node:crypto';
import wire from '../test-support/flops-refs-wire.json';
import { getConversation, getMessagesBefore, getSendQueue, streamChatV2Loop, type Session } from '../src/api';
import { aesGcmEncrypt, bytesToBase64, base64ToBytes, clearCachedKConv, setCachedKConv } from '../src/lib/srp';
import { getStoredKUser } from '../src/lib/kUserStorage';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { requireReadableQueueMessage } from '../src/chat/flopsRefsState';

const request = fetchWithDebugLog as jest.MockedFunction<typeof fetchWithDebugLog>;
const session = { user_id: 'test', server_base_url: 'https://example.invalid/', access_token: 'test' } as Session;
const respond = (body: unknown) => request.mockResolvedValueOnce({ ok: true, json: async () => body } as Response);

beforeEach(() => {
  jest.clearAllMocks(); request.mockReset(); clearCachedKConv(); nativeDecrypt.mockReturnValue(null);
  (getStoredKUser as jest.Mock).mockResolvedValue(null);
});
afterEach(() => clearCachedKConv());

test('main GET unwraps K_conv with stored K_user; pagination and queue use that cache', async () => {
  (getStoredKUser as jest.Mock).mockResolvedValue(wire.user_key_base64);
  respond({ id: 'c', encrypted: true, k_conv_blob: wire.k_conv_blob, messages: [wire.stored, wire.plain] });
  expect((await getConversation(session, 'c')).conversation.messages).toEqual([wire.plain, wire.plain]);
  respond({ messages: [wire.stored] });
  expect((await getMessagesBefore(session, 'c', 10)).messages).toEqual([wire.plain]);
  respond({ items: [{ ...wire.stored, id: 'queued', captured_at: 123 }] });
  const queue = await getSendQueue(session, 'c');
  expect(queue).toEqual([{ ...wire.plain, id: 'queued', captured_at: 123 }]);
  expect(() => requireReadableQueueMessage(queue[0])).not.toThrow();
});

test('missing keys preserve ciphertext and error in GET, pagination and queue', async () => {
  respond({ id: 'locked', encrypted: true, k_conv_blob: wire.k_conv_blob, messages: [wire.stored] });
  const main = (await getConversation(session, 'locked')).conversation.messages![0];
  respond({ messages: [wire.stored] });
  const older = (await getMessagesBefore(session, 'locked', 1)).messages[0];
  respond({ items: [{ ...wire.stored, id: 'queued' }, { ...wire.plain, id: 'legacy' }] });
  const queue = await getSendQueue(session, 'locked');
  for (const message of [main, older, queue[0]]) {
    expect(message.metadata).toMatchObject({ ...wire.stored.metadata, flops_refs_decryption_error: 'missing_key' });
    expect(message.metadata).not.toHaveProperty('flops_refs');
  }
  expect(() => requireReadableQueueMessage(queue[0])).toThrow('引用尚未解锁');
  expect(queue[1].metadata).toEqual(wire.plain.metadata);
});

test('corrupt refs remain retryable in queue alongside readable content', async () => {
  setCachedKConv('c', base64ToBytes(wire.key_base64));
  respond({ items: [{ ...wire.stored, id: 'bad', metadata: { flops_refs_ciphertext: 'damaged' } }] });
  const [item] = await getSendQueue(session, 'c');
  expect(item.content).toBe(wire.plain.content);
  expect(item.metadata).toEqual({ flops_refs_ciphertext: 'damaged', flops_refs_decryption_error: 'decrypt_failed' });
  expect(() => requireReadableQueueMessage(item)).toThrow();
});

test('plaintext conversations preserve legacy semantics', async () => {
  respond({ id: 'plain', encrypted: false, messages: [wire.plain] });
  expect((await getConversation(session, 'plain')).conversation.messages).toEqual([wire.plain]);
});

test.each([wire.plain.metadata.flops_refs, [], undefined])('regenerate submits the ref snapshot or explicit clear (%j)', async refs => {
  const read = jest.fn().mockResolvedValueOnce({
    value: new TextEncoder().encode('data: {"done":true}\n\n'), done: false,
  });
  request.mockResolvedValueOnce({ ok: true, body: { getReader: () => ({ read }) } } as unknown as Response);
  await streamChatV2Loop(session, 'c', {
    tag: 'regenerate', after_user_index: 0, message: 'edited', flops_refs: refs,
  }, jest.fn());
  const body = JSON.parse(String(request.mock.calls[0][1]?.body));
  expect(body).toMatchObject({ regenerate: true, after_user_index: 0, message: 'edited' });
  if (refs === undefined) expect(body).not.toHaveProperty('flops_refs');
  else expect(body.flops_refs).toEqual(refs);
  expect(body).not.toHaveProperty('flops_refs_ciphertext');
});

const transportPubkey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
  .export({ type: 'spki', format: 'pem' }).toString();
test.each(['user_injection', 'send_queue_trigger'])('%s decrypts inner refs after SSE unwrap, and keeps failures', async type => {
  const key = base64ToBytes(wire.key_base64);
  setCachedKConv('c', key);
  const metaStates = [
    wire.plain.metadata,
    wire.stored.metadata,
    { ...wire.stored.metadata, flops_refs: [{ title: 'stale' }] },
    { flops_refs_ciphertext: 'damaged' },
  ];
  const frames = metaStates.map(metadata => {
    const inner = { type, content: wire.plain.content, metadata, _replay_from: 42 };
    return { type: 'encrypted_chunk', ciphertext: bytesToBase64(aesGcmEncrypt(
      new TextEncoder().encode(JSON.stringify(inner)), key)) };
  });
  const read = jest.fn().mockResolvedValueOnce({
    value: new TextEncoder().encode([...frames, { done: true }].map(f => `data: ${JSON.stringify(f)}\n\n`).join('')),
    done: false,
  });
  request.mockImplementation(async url => String(url).endsWith('/transport/pubkey')
    ? ({ ok: true, json: async () => ({ pubkey_pem: transportPubkey }) } as Response)
    : ({ ok: true, body: { getReader: () => ({ read }) } } as unknown as Response));
  const onEvent = jest.fn();
  await streamChatV2Loop(session, 'c', { tag: 'resume', run_id: 'run' }, onEvent);
  const events = onEvent.mock.calls.map(([event]) => event).filter(e => e.type === type);
  expect(events).toHaveLength(4);
  for (const event of events.slice(0, 3)) {
    expect(event.metadata).toEqual(wire.plain.metadata);
    expect(event.content).toBe(wire.plain.content);
    expect(event._replay_from).toBe(42);
  }
  expect(events[3].metadata).toEqual({ flops_refs_ciphertext: 'damaged', flops_refs_decryption_error: 'decrypt_failed' });
});

test('unwrapped injection with no key retains ciphertext and missing-key state', async () => {
  const event = { type: 'user_injection', content: wire.plain.content, metadata: wire.stored.metadata };
  const read = jest.fn().mockResolvedValueOnce({
    value: new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\ndata: {"done":true}\n\n`), done: false,
  });
  request.mockResolvedValueOnce({ ok: true, body: { getReader: () => ({ read }) } } as unknown as Response);
  const onEvent = jest.fn();
  await streamChatV2Loop(session, 'c', { tag: 'resume', run_id: 'run' }, onEvent);
  expect(onEvent.mock.calls[0][0].metadata).toEqual({ ...wire.stored.metadata, flops_refs_decryption_error: 'missing_key' });
});
