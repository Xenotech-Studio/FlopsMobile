const mockFetchWithDebugLog = jest.fn();
const mockGetStoredKUser = jest.fn();
const mockGetCachedKConv = jest.fn();
const mockSetCachedKConv = jest.fn();
const mockDeriveKConvFromBlob = jest.fn();
const mockDecryptSubagentChildrenIntoCache = jest.fn();
const mockWrapKConvBlobForUser = jest.fn();

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('../src/utils/httpDebugLog', () => ({
  fetchWithDebugLog: (...args: unknown[]) => mockFetchWithDebugLog(...args),
}));

jest.mock('../src/lib/srp', () => ({
  aesGcmDecrypt: jest.fn(),
  aesGcmEncrypt: jest.fn(),
  base64ToBytes: (s: string) => new Uint8Array(Buffer.from(s, 'base64')),
  bytesToBase64: (b: Uint8Array) => Buffer.from(b).toString('base64'),
  deriveKConvFromBlob: (...args: unknown[]) => mockDeriveKConvFromBlob(...args),
  decryptSubagentChildrenIntoCache: (...args: unknown[]) => mockDecryptSubagentChildrenIntoCache(...args),
  wrapKConvBlobForUser: (...args: unknown[]) => mockWrapKConvBlobForUser(...args),
  wrapKConvForWire: jest.fn(),
  deriveKAgentFromBlob: jest.fn(),
  wrapKAgentForWire: jest.fn(),
  getCachedKConv: (...args: unknown[]) => mockGetCachedKConv(...args),
  setCachedKConv: (...args: unknown[]) => mockSetCachedKConv(...args),
  getCachedKAgent: jest.fn(),
  setCachedKAgent: jest.fn(),
}));

jest.mock('../src/lib/kUserStorage', () => ({
  getStoredKUser: (...args: unknown[]) => mockGetStoredKUser(...args),
  setStoredKUser: jest.fn(),
  clearStoredKUser: jest.fn(),
}));

jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: async () => 'test-client-instance',
}));

jest.mock('../src/debug/conversationLoadProfile', () => ({
  convProfileLog: jest.fn(),
}));

import { autoMintPreMintChildren, mintChildKConvDirect, type Session } from '../src/api';

const syntheticSession: Session = {
  user_id: 'u-test-mint',
  access_token: 'synthetic-token',
  server_base_url: 'https://flops.example.test/',
};

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

beforeEach(() => {
  mockFetchWithDebugLog.mockReset();
  mockGetStoredKUser.mockReset();
  mockGetCachedKConv.mockReset();
  mockSetCachedKConv.mockReset();
  mockDeriveKConvFromBlob.mockReset();
  mockDecryptSubagentChildrenIntoCache.mockReset();
  mockWrapKConvBlobForUser.mockReset();
  mockGetStoredKUser.mockResolvedValue(Buffer.alloc(32, 1).toString('base64'));
  mockWrapKConvBlobForUser.mockReturnValue('wrapped-child-kconv-blob');
});

test('autoMintPreMintChildren uses k_conv_parent from list row and never fetches GET /conversations/{child}/meta', async () => {
  const childId = 'grok-child-with-parent-hint';
  const parentId = 'main-parent-1';
  const childKey = new Uint8Array(32).fill(9);
  const parentKey = new Uint8Array(32).fill(5);
  const cache = new Map<string, Uint8Array>();

  mockGetCachedKConv.mockImplementation((id: string) => cache.get(id) ?? null);
  mockSetCachedKConv.mockImplementation((id: string, k: Uint8Array) => {
    cache.set(id, k);
  });
  mockDeriveKConvFromBlob.mockReturnValue(parentKey);
  mockDecryptSubagentChildrenIntoCache.mockImplementation(() => {
    cache.set(childId, childKey);
  });

  mockFetchWithDebugLog.mockImplementation(async (url: string) => {
    if (url.endsWith(`/api/conversations/${parentId}/meta`)) {
      return makeJsonResponse(200, {
        id: parentId,
        k_conv_blob: 'parent-blob',
        subagent_children_ciphertext: 'children-ct',
      });
    }
    if (url.endsWith(`/api/conversations/${childId}/upgrade_encrypted_kconv`)) {
      return makeJsonResponse(200, { ok: true });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  const minted = await autoMintPreMintChildren(syntheticSession, [
    {
      id: childId,
      title: '子对话 · 待解锁',
      encrypted: true,
      k_conv_blob: null,
      k_conv_source: 'parent_meta',
      k_conv_parent: parentId,
      locked_reason: 'need_parent',
    } as any,
  ]);

  expect(minted).toBe(1);
  const urls = mockFetchWithDebugLog.mock.calls.map((c) => String(c[0]));
  expect(urls).toEqual([
    `https://flops.example.test/api/conversations/${parentId}/meta`,
    `https://flops.example.test/api/conversations/${childId}/upgrade_encrypted_kconv`,
  ]);
  expect(urls.some((u) => u.includes(`/api/conversations/${childId}/meta`))).toBe(false);
});

test('autoMintPreMintChildren does not infinitely retry a legacy pre-mint child when child /meta returns 403', async () => {
  const childId = 'legacy-grok-child-no-parent-hint';
  mockGetCachedKConv.mockReturnValue(null);
  mockFetchWithDebugLog.mockResolvedValue(
    makeJsonResponse(403, {
      detail: '该 xAI 配置仅用于 X 信息研究 subagent，不能用于主聊天或普通能力测试。',
    }),
  );

  const rows = [
    {
      id: childId,
      title: '子对话 · 待解锁',
      encrypted: true,
      k_conv_blob: null,
      locked_reason: 'need_parent',
    } as any,
  ];

  const first = await autoMintPreMintChildren(syntheticSession, rows);
  expect(first).toBe(0);
  expect(mockFetchWithDebugLog).toHaveBeenCalledTimes(1);

  // Second list refresh must NOT spam another 403 request for the same non-retryable child
  const second = await autoMintPreMintChildren(syntheticSession, rows);
  expect(second).toBe(0);
  expect(mockFetchWithDebugLog).toHaveBeenCalledTimes(1);
});

test('mintChildKConvDirect with parentId hint (SSE subagent_child_spawned) skips child /meta and mints via parent', async () => {
  const childId = 'sse-grok-child-1';
  const parentId = 'sse-main-parent-1';
  const childKey = new Uint8Array(32).fill(7);
  const cache = new Map<string, Uint8Array>([[childId, childKey]]);
  mockGetCachedKConv.mockImplementation((id: string) => cache.get(id) ?? null);
  mockFetchWithDebugLog.mockResolvedValue(makeJsonResponse(200, { ok: true }));

  const ok = await mintChildKConvDirect(syntheticSession, childId, {
    parentId,
    encrypted: true,
  });

  expect(ok).toBe(true);
  const urls = mockFetchWithDebugLog.mock.calls.map((c) => String(c[0]));
  expect(urls).toEqual([
    `https://flops.example.test/api/conversations/${childId}/upgrade_encrypted_kconv`,
  ]);
});
