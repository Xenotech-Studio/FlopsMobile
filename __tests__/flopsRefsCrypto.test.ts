import { nativeDecrypt, decryptNativeEnvelope } from '../test-support/flopsRefsTestSetup';
import wire from '../test-support/flops-refs-wire.json';
import { aesGcmEncrypt, base64ToBytes, bytesToBase64, decryptMessageLocal } from '../src/lib/srp';

const key = base64ToBytes(wire.key_base64);
const metadata = (msg: Record<string, unknown>) => msg.metadata as Record<string, unknown>;
const encrypt = (value: unknown) => bytesToBase64(aesGcmEncrypt(new TextEncoder().encode(JSON.stringify(value)), key));

beforeEach(() => nativeDecrypt.mockReset().mockReturnValue(null));

test.each(['native', 'fallback', 'native-throws'])(
  'real backend envelope decodes with %s without modifying stored data', mode => {
    if (mode === 'native') nativeDecrypt.mockImplementation(decryptNativeEnvelope);
    if (mode === 'native-throws') nativeDecrypt.mockImplementation(() => { throw new Error('bridge unavailable'); });
    const before = JSON.stringify(wire.stored);
    expect(decryptMessageLocal(wire.stored, key)).toEqual(wire.plain);
    expect(JSON.stringify(wire.stored)).toBe(before);
    expect(metadata(decryptMessageLocal(wire.empty, key))).toEqual({ flops_refs: [] });
    expect(nativeDecrypt).toHaveBeenCalledWith(wire.key_base64, wire.stored.metadata.flops_refs_ciphertext);
  },
);

test('Mobile encryption roundtrip interoperates with an independent AES implementation', () => {
  const refs = wire.plain.metadata.flops_refs;
  const ciphertext = encrypt(refs);
  expect(JSON.parse(decryptNativeEnvelope(wire.key_base64, ciphertext))).toEqual(refs);
  expect(metadata(decryptMessageLocal({ metadata: { flops_refs_ciphertext: ciphertext } }, key))).toEqual({ flops_refs: refs });
});

test.each([null, new Uint8Array(32).fill(1)])('missing/wrong key preserves ciphertext and allows retry', badKey => {
  const stored = { ...wire.stored, metadata: { ...wire.stored.metadata, flops_refs: [{ title: 'stale' }] } };
  const failed = decryptMessageLocal(stored, badKey);
  expect(metadata(failed)).toMatchObject({
    flops_refs_ciphertext: wire.stored.metadata.flops_refs_ciphertext,
    flops_refs_decryption_error: badKey ? 'decrypt_failed' : 'missing_key',
  });
  expect(metadata(failed)).not.toHaveProperty('flops_refs');
  expect(metadata(decryptMessageLocal(failed, key))).toEqual(wire.plain.metadata);
});

test.each(['', null, 'invalid-base64', 'json-object'])('damaged refs (%s) do not break content decryption', value => {
  const ciphertext = value === 'json-object' ? encrypt({}) : value;
  const failed = decryptMessageLocal({ ...wire.stored, metadata: { flops_refs_ciphertext: ciphertext } }, key);
  expect(failed.content).toBe(wire.plain.content);
  expect(metadata(failed)).toEqual({ flops_refs_ciphertext: ciphertext, flops_refs_decryption_error: 'decrypt_failed' });
});

test('legacy plaintext, absent refs and repeated reads keep their shape', () => {
  expect(decryptMessageLocal(wire.plain, null)).toEqual(wire.plain);
  expect(decryptMessageLocal(wire.plain, key)).toEqual(wire.plain);
  expect(decryptMessageLocal({ role: 'user', content: 'hello' }, key)).toEqual({ role: 'user', content: 'hello' });
  expect(decryptMessageLocal(decryptMessageLocal(wire.stored, key), key)).toEqual(wire.plain);
});
