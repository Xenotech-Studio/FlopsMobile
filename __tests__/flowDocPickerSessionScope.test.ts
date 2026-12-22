jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-argon2', () => jest.fn());
jest.mock('../src/lib/srp', () => ({
  getCachedKConv: jest.fn(),
  wrapKConvForWire: jest.fn(() => 'mock_wrapped_k_conv_wire'),
  decryptConversationKey: jest.fn(),
  decryptMessageLocal: jest.fn((m: unknown) => m),
  decryptValue: jest.fn(),
  encryptMessageForStorage: jest.fn((m: unknown) => m),
  encryptValue: jest.fn(),
  getCachedKAgent: jest.fn(),
  getCachedKUser: jest.fn(),
  setCachedKConv: jest.fn(),
  wrapKAgentForWire: jest.fn(),
}));

import { getFlowDocTree, type Session } from '../src/api';
import { getCachedKConv, wrapKConvForWire } from '../src/lib/srp';

const mockedGetCachedKConv = getCachedKConv as jest.MockedFunction<typeof getCachedKConv>;
const mockedWrapKConvForWire = wrapKConvForWire as jest.MockedFunction<typeof wrapKConvForWire>;

const SESSION: Session = {
  server_base_url: 'https://flops.example.test/',
  access_token: 'tok_mobile_test',
  user_id: 'u_mobile_1',
} as Session;

function makeJsonResponse(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  const res = {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null),
      forEach: (cb: (v: string, k: string) => void) => cb('application/json', 'content-type'),
    },
    json: async () => body,
    text: async () => text,
    clone: () => makeJsonResponse(body, status),
  };
  return res as any;
}

describe('getFlowDocTree dual-perspective scope & X-Flops-K-Conv-Wire', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    global.fetch = origFetch;
  });

  it('Docs mode (no options) calls /api/flowdoc/tx/tree without conversation_id, scope, or wire header', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), headers: init?.headers || {} });
      return makeJsonResponse({
        ok: true,
        tree: [{ id: 'root', type: 'folder', parentId: null, name: 'Root' }],
      });
    });

    const tree = await getFlowDocTree(SESSION);
    expect(tree).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://flops.example.test/api/flowdoc/tx/tree');
    expect(calls[0].headers['X-Flops-K-Conv-Wire']).toBeUndefined();
    expect(mockedGetCachedKConv).not.toHaveBeenCalled();
  });

  it('Chat mode with encrypted conversationId sends conversation_id, scope=session, and X-Flops-K-Conv-Wire', async () => {
    const keyBytes = new Uint8Array(32).fill(7);
    mockedGetCachedKConv.mockReturnValue(keyBytes);

    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      const u = String(url);
      calls.push({ url: u, headers: init?.headers || {} });
      if (u.includes('/api/transport/pubkey')) {
        return makeJsonResponse({
          pubkey_pem: '-----BEGIN PUBLIC KEY-----\nMOCK\n-----END PUBLIC KEY-----',
        });
      }
      return makeJsonResponse({
        ok: true,
        tree: [{ id: 'root', type: 'folder', parentId: null, name: 'Root' }],
      });
    });

    await getFlowDocTree(SESSION, { conversationId: 'conv_enc_mobile_1', scope: 'session' });
    const treeCall = calls.find((c) => c.url.includes('/api/flowdoc/tx/tree'));
    expect(treeCall).toBeDefined();
    expect(treeCall!.url).toBe(
      'https://flops.example.test/api/flowdoc/tx/tree?conversation_id=conv_enc_mobile_1&scope=session',
    );
    expect(treeCall!.headers['X-Flops-K-Conv-Wire']).toBe('mock_wrapped_k_conv_wire');
    expect(mockedWrapKConvForWire).toHaveBeenCalledTimes(1);
  });

  it('Chat mode with missing/empty conversationId sends scope=session without falling back to all', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), headers: init?.headers || {} });
      return makeJsonResponse({
        ok: true,
        tree: [{ id: 'root', type: 'folder', parentId: null, name: 'Root' }],
      });
    });

    await getFlowDocTree(SESSION, { conversationId: '', scope: 'session' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://flops.example.test/api/flowdoc/tx/tree?scope=session');
    expect(calls[0].headers['X-Flops-K-Conv-Wire']).toBeUndefined();
    expect(mockedGetCachedKConv).not.toHaveBeenCalled();
  });

  it('Chat mode with plaintext conversationId omits X-Flops-K-Conv-Wire and sends conversation_id + scope=session', async () => {
    mockedGetCachedKConv.mockReturnValue(null);
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), headers: init?.headers || {} });
      return makeJsonResponse({ ok: true, tree: [] });
    });

    await getFlowDocTree(SESSION, { conversationId: 'conv_plain_1', scope: 'session' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://flops.example.test/api/flowdoc/tx/tree?conversation_id=conv_plain_1&scope=session',
    );
    expect(calls[0].headers['X-Flops-K-Conv-Wire']).toBeUndefined();
  });
});
