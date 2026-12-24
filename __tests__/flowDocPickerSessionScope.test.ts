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

import {
  getFlowDocTree,
  grantConversationDraftVisibility,
  listConversationDraftVisibility,
  revokeConversationDraftVisibility,
  type Session,
} from '../src/api';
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

  it('list/grant/revoke draft visibility APIs hit canonical /api/conversations/{cid}/draft-visibility without /api/api', async () => {
    mockedGetCachedKConv.mockReturnValue(new Uint8Array(32).fill(9));
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    global.fetch = jest.fn(async (url: any, init: any) => {
      const u = String(url);
      calls.push({
        url: u,
        method: String(init?.method || 'GET'),
        headers: init?.headers || {},
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (u.includes('/api/transport/pubkey')) {
        return makeJsonResponse({
          pubkey_pem: '-----BEGIN PUBLIC KEY-----\nMOCK\n-----END PUBLIC KEY-----',
        });
      }
      if (init?.method === 'DELETE') {
        return makeJsonResponse({
          ok: true,
          revoked: true,
          conversation_access_retained: true,
        });
      }
      if (init?.method === 'POST') {
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({
        ok: true,
        grants: [
          {
            conversation_id: 'conv_target_1',
            title: '目标加密对话',
            encrypted: true,
            source: 'explicit',
          },
        ],
      });
    });

    // Trailing slash server_base_url
    const grants = await listConversationDraftVisibility(SESSION, 'conv_cur_1');
    expect(grants).toHaveLength(1);
    expect(grants[0].conversation_id).toBe('conv_target_1');
    const getCall = calls.find((c) => c.method === 'GET' && c.url.includes('/draft-visibility'));
    expect(getCall?.url).toBe(
      'https://flops.example.test/api/conversations/conv_cur_1/draft-visibility',
    );
    expect(getCall?.headers['X-Flops-K-Conv-Wire']).toBe('mock_wrapped_k_conv_wire');

    // Already `/api`-suffixed server_base_url must NOT produce `/api/api`
    const apiSuffixedSession: Session = {
      ...SESSION,
      server_base_url: 'https://flops.example.test/api/',
    };
    const delRes = await revokeConversationDraftVisibility(
      apiSuffixedSession,
      'conv_cur_1',
      'conv_target_1',
    );
    expect(delRes.ok).toBe(true);
    expect(delRes.revoked).toBe(true);
    expect(delRes.conversation_access_retained).toBe(true);
    const delCall = calls.find((c) => c.method === 'DELETE');
    expect(delCall?.url).toBe(
      'https://flops.example.test/api/conversations/conv_cur_1/draft-visibility/conv_target_1',
    );
    expect(delCall?.url).not.toContain('/api/api/');

    await grantConversationDraftVisibility(apiSuffixedSession, 'conv_cur_1', 'conv_target_2');
    const postCall = calls.find((c) => c.method === 'POST');
    expect(postCall?.url).toBe(
      'https://flops.example.test/api/conversations/conv_cur_1/draft-visibility',
    );
    expect(JSON.parse(postCall?.body || '{}')).toEqual({
      target_conversation_id: 'conv_target_2',
    });
  });
});
