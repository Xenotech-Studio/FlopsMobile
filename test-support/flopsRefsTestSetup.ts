// 仅替换 RN 原生桥/登录状态/网络；信封和消息加解密使用实际实现。
import { TextEncoder, TextDecoder } from 'node:util';
import { webcrypto, createDecipheriv } from 'node:crypto';
import { NativeModules } from 'react-native';

jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('react-native-argon2', () => jest.fn());
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: jest.fn(async () => null) }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));
jest.mock('../src/utils/httpDebugLog', () => ({ fetchWithDebugLog: jest.fn() }));

Object.defineProperty(global, 'crypto', { value: webcrypto, configurable: true });
Object.assign(global, { TextEncoder, TextDecoder,
  atob: (text: string) => Buffer.from(text, 'base64').toString('binary'),
  btoa: (text: string) => Buffer.from(text, 'binary').toString('base64'),
});

export const nativeDecrypt = jest.fn<string | null, [string, string]>(() => null);
NativeModules.FlopsCrypto = { decryptAesGcmUtf8: nativeDecrypt };

/** 独立 Node AES 实现模拟原生桥契约；移动端原生二进制仍需设备验收。 */
export function decryptNativeEnvelope(key: string, ciphertext: string): string {
  const blob = Buffer.from(ciphertext, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(-16));
  return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]).toString('utf8');
}
