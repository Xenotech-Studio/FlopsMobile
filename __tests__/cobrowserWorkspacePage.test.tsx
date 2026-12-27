/**
 * CobrowserWorkspacePage 真实 React 组件回归测试：
 *  1. 真实服务端契约：优先仅调 GET /api/cobrowser/shared_tabs + GET /api/local_executor/devices，
 *     不并发调用有副作用的 v1 GET /api/cobrowser/windows；仅在 v2 404 或旧版仅 v1 设备且 v2 空时顺序回退；
 *  2. 关键重放：设备目录成功但移除原设备 + 同轮 v2 返回 503 → 必须在 503 提前返回前同步重过滤旧缓存，
 *     旧标签立刻消失、不可点击/打开/复制，且显示「无法验证标签来源」而非误称未授权；
 *  3. 关键重放：服务端返回无设备实例的 canonical 共享标签（instances=[]）→ 明确标为「无法验证来源」并保守禁用
 *     打开/复制，不误称未授权，也不无条件放开；混合已授权标签时互不干扰；
 *  4. 设备目录失败（500）fail-closed、明确未授权（@shared: / 无浏览器能力）隐藏、403 清旧标签；
 *  5. 账号/会话切换同步失效并阻断旧 Linking.openURL 回调回写；
 *  6. 完整展示未截断 URL（含 query/fragment），精简准确提示内网与本机独立访问，SSE 与回前台刷新。
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: async () => null }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));

import React from 'react';
import { AppState, Linking, Text } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import Clipboard from '@react-native-clipboard/clipboard';
import { CobrowserWorkspacePage } from '../src/screens/chat/CobrowserWorkspacePage';
import {
  notifyCobrowserSharedSelection,
  notifyCobrowserSharedTabsChanged,
} from '../src/utils/cobrowserBus';
import type { Session } from '../src/api';

let mockSession: Session | null = {
  user_id: 'u1',
  server_base_url: 'https://flops.test/',
  access_token: 'tok-u1',
};
let mockStreamConnected = true;
let appStateListener: ((state: string) => void) | null = null;

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('Ionicons', props);
  };
});

jest.mock('@react-native-clipboard/clipboard', () => ({
  setString: jest.fn(),
}));

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));

jest.mock('../src/context/ConversationContext', () => ({
  useConversationsStatus: () => ({ streamConnected: mockStreamConnected }),
}));

jest.mock('../src/utils/httpDebugLog', () => ({
  fetchWithDebugLog: (input: RequestInfo | URL, init?: RequestInit) =>
    (globalThis.fetch as typeof fetch)(input, init),
}));

const OWNED_V2_MAC = {
  device_id: 'dev-mac',
  device_name: 'MacBook Pro',
  online: true,
  shared: false,
  capabilities: ['executor.shell', 'executor.browser', 'executor.browser.shared_tabs.v2'],
};

const OWNED_LEGACY_PC = {
  device_id: 'dev-old-pc',
  device_name: 'Legacy PC',
  online: true,
  shared: false,
  capabilities: ['executor.shell', 'executor.browser'],
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) =>
      Array.isArray(n.props.children)
        ? n.props.children.filter((c: unknown) => c != null && c !== false).join('')
        : String(n.props.children ?? ''),
    )
    .join(' ');
}

function findHostByTestId(tree: TestRenderer.ReactTestRenderer, testID: string) {
  return tree.root.findAll((n) => typeof n.type === 'string' && n.props?.testID === testID);
}

function findPressableByTestId(tree: TestRenderer.ReactTestRenderer, testID: string) {
  return tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('CobrowserWorkspacePage', () => {
  let openUrlSpy: jest.SpyInstance;
  let appStateSpy: jest.SpyInstance;
  let fetchMock: jest.Mock;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSession = {
      user_id: 'u1',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-u1',
    };
    mockStreamConnected = true;
    appStateListener = null;

    openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(true as never);
    appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
      appStateListener = handler as (s: string) => void;
      return {
        remove: jest.fn(() => {
          appStateListener = null;
        }),
      } as unknown as ReturnType<typeof AppState.addEventListener>;
    });

    fetchMock = jest.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    openUrlSpy.mockRestore();
    appStateSpy.mockRestore();
    globalThis.fetch = origFetch;
  });

  test('重放：设备目录成功但移除原设备 + 同轮 v2 返回 503，旧缓存立刻重过滤不可再打开/复制', async () => {
    let round = 1;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        if (round === 1) {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-1',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://app.example.com/secret',
                  title: 'Cached Tab On Removed Device',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
            }),
          );
        }
        return Promise.resolve(makeJsonResponse({ detail: 'Service Unavailable' }, 503));
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(
          makeJsonResponse({ devices: round === 1 ? [OWNED_V2_MAC] : [] }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();

    // 第 1 轮正常展示且可打开
    expect(collectAllText(tree)).toContain('Cached Tab On Removed Device');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    // 第 2 轮：设备目录成功返回 []（原设备 dev-mac 已移除），同时 v2 shared_tabs 返回 503
    round = 2;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();

    // 旧缓存必须已被同步过滤清空，绝不可继续打开或复制，且显示「无法验证标签来源」而非误称未授权
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-source-unverifiable')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-unauthorized-filtered')).toHaveLength(0);
    const text = collectAllText(tree);
    expect(text).toContain('无法验证标签来源');
    expect(text).toContain('503');
    expect(text).not.toContain('Cached Tab On Removed Device');

    await act(async () => {
      tree.unmount();
    });
  });

  test('重放：设备目录将原设备降级为无浏览器权限 + 同轮 v2 返回 503，旧缓存立刻归入未授权隐藏不可点击', async () => {
    let round = 1;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        if (round === 1) {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-1',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://app.example.com/private',
                  title: 'Revoked Browser Cap Tab',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
            }),
          );
        }
        return Promise.resolve(makeJsonResponse({ detail: 'Service Unavailable' }, 503));
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(
          makeJsonResponse({
            devices:
              round === 1
                ? [OWNED_V2_MAC]
                : [{ ...OWNED_V2_MAC, capabilities: ['executor.shell'] }],
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    round = 2;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();

    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-unauthorized-filtered')).toHaveLength(1);
    expect(collectAllText(tree)).not.toContain('Revoked Browser Cap Tab');

    await act(async () => {
      tree.unmount();
    });
  });

  test('重放：无设备实例 canonical 共享标签（instances=[]）标为「无法验证来源」并保守禁用，不误称未授权', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-no-inst',
                conversation_id: 'conv-1',
                canonical_url: 'https://docs.example.com/closed-last-replica',
                title: 'Closed Replica Canonical Tab',
                instances: [],
              },
              {
                shared_tab_id: 'stab-auth',
                conversation_id: 'conv-1',
                canonical_url: 'https://verified.example.com/ok',
                title: 'Verified Device Tab',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-no-inst', revision: 1 },
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();

    // 停在无实例 canonical 标签：保守禁用打开/复制，明确显示「无法验证来源」，不误称未授权
    expect(findHostByTestId(tree, 'cobrowser-unauthorized-filtered')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    const noInstText = collectAllText(tree);
    expect(noInstText).toContain('Closed Replica Canonical Tab');
    expect(noInstText).toContain('无法验证来源');
    expect(noInstText).toContain('不代表判定为未授权');
    expect(openUrlSpy).not.toHaveBeenCalled();

    // 切到同对话的已授权设备标签：正常允许打开
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-auth')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);
    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledWith('https://verified.example.com/ok');

    await act(async () => {
      tree.unmount();
    });
  });

  test('现代服务端仅调 v2 shared_tabs + devices（不并发调用 v1），完整展示未截断 URL 与精简内网提示', async () => {
    const longUrl =
      'https://docs.example.com/team/spec/very-long-document-path-without-truncation?token=demo_tok_999&mode=view#sec-2';
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-docs',
                conversation_id: 'conv-1',
                canonical_url: longUrl,
                title: 'Spec Document',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
              {
                shared_tab_id: 'stab-lan',
                conversation_id: 'conv-1',
                canonical_url: 'http://192.168.1.50:8080/panel',
                title: 'Office Panel',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
              {
                shared_tab_id: 'stab-local',
                conversation_id: 'conv-1',
                canonical_url: 'http://localhost:3000/admin',
                title: 'Local Dev',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-docs', revision: 2 },
            shared_order_revision: 1,
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      throw new Error(`不应并发调用非预期接口: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={88}
          bottomInset={120}
          viewportBottomInset={320}
        />,
      );
    });
    await flushMicrotasks();

    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/cobrowser/windows'))).toBe(
      false,
    );
    const urlTextNode = findHostByTestId(tree, 'cobrowser-selected-url')[0];
    expect(urlTextNode.props.children).toBe(longUrl);
    expect(urlTextNode.props.numberOfLines).toBeUndefined();
    expect(collectAllText(tree)).toContain('完整链接含查询参数或片段');
    expect(collectAllText(tree)).not.toContain('无凭据');

    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledWith(longUrl);

    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith(longUrl);

    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-lan')[0].props.onPress();
    });
    const lanText = collectAllText(tree);
    expect(lanText).toContain('内网/局域网');
    expect(lanText).toContain('网络连通性');
    expect(lanText).not.toContain('仅当手机连在同一 Wi-Fi');

    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-local')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('设备目录 500 失败 fail-closed、403 清除旧标签且不回退 v1', async () => {
    let phase: 'dev500' | 'ok' | 'tab403' = 'dev500';
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        if (phase === 'tab403') {
          return Promise.resolve(makeJsonResponse({ detail: 'Forbidden' }, 403));
        }
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-1',
                conversation_id: 'conv-1',
                canonical_url: 'https://private.example.com',
                title: 'Private Page',
                instances: [{ device_id: 'dev-mac' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        if (phase === 'dev500') {
          return Promise.resolve(makeJsonResponse({ detail: 'Internal Error' }, 500));
        }
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      throw new Error(`不应调用: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-device-verify-error')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    phase = 'ok';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-retry-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Private Page');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    phase = 'tab403';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-forbidden-state')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('Private Page');

    await act(async () => {
      tree.unmount();
    });
  });

  test('账号/会话切换同步失效并阻断旧 Linking.openURL 回调写入新会话', async () => {
    const linkingDeferred = createDeferred<void>();
    openUrlSpy.mockImplementationOnce(() => linkingDeferred.promise);

    fetchMock.mockImplementation((url: string) => {
      if (url.includes('conversation_id=conv-A') && url.includes('/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'tab-a',
                conversation_id: 'conv-A',
                canonical_url: 'https://a.example.com',
                title: 'Conv A Tab',
                instances: [{ device_id: 'dev-mac' }],
              },
            ],
            shared_selection: { shared_tab_id: 'tab-a', revision: 1 },
          }),
        );
      }
      if (url.includes('conversation_id=conv-B') && url.includes('/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'tab-b',
                conversation_id: 'conv-B',
                canonical_url: 'https://b.example.com',
                title: 'Conv B Tab',
                instances: [{ device_id: 'dev-mac' }],
              },
            ],
            shared_selection: { shared_tab_id: 'tab-b', revision: 1 },
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-A"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });

    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-B"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Conv B Tab');

    linkingDeferred.reject(new Error('No browser for conv-A'));
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-error')).toHaveLength(0);

    // 切换账号同步清空可见态
    mockSession = {
      user_id: 'u2',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-u2',
    };
    const u2Pending = createDeferred<Response>();
    fetchMock.mockImplementation(() => u2Pending.promise);
    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-B"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    expect(collectAllText(tree)).not.toContain('Conv B Tab');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('顺序 v1 fallback 契约 + SSE 实时同步 + 回前台刷新', async () => {
    const callOrder: string[] = [];
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        callOrder.push('v2');
        return Promise.resolve(
          makeJsonResponse({ ok: true, shared_tabs: [], shared_selection: null }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        callOrder.push('devices');
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_LEGACY_PC] }));
      }
      if (url.includes('/api/cobrowser/windows')) {
        callOrder.push('v1');
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            windows: [
              {
                window_id: 'dev-old-pc:win-1',
                executor_id: 'dev-old-pc',
                owner_conversation_id: 'conv-1',
                url: 'https://legacy-ok.example.com',
                title: 'V1 Legacy Executor',
              },
              {
                window_id: 'teammate@shared:u2:win-9',
                executor_id: 'teammate@shared:u2',
                owner_conversation_id: 'conv-1',
                url: 'https://forbidden-v1.example.com',
                title: 'Forbidden V1 Shared',
              },
            ],
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          useDocumentPageWidth
          topInset={64}
          bottomInset={24}
          viewportBottomInset={24}
        />,
      );
    });
    await flushMicrotasks();

    expect(callOrder).toEqual(['v2', 'devices', 'v1']);
    expect(collectAllText(tree)).toContain('V1 Legacy Executor');
    expect(collectAllText(tree)).not.toContain('Forbidden V1 Shared');

    // SSE 触发刷新 + 回前台刷新
    jest.useFakeTimers();
    try {
      const beforeSse = fetchMock.mock.calls.length;
      await act(async () => {
        notifyCobrowserSharedTabsChanged('conv-1');
        notifyCobrowserSharedSelection({ conversationId: 'conv-1', sharedTabId: 't-new', revision: 2 });
        jest.advanceTimersByTime(150);
      });
      await flushMicrotasks();
      expect(fetchMock.mock.calls.length).toBeGreaterThan(beforeSse);

      const beforeActive = fetchMock.mock.calls.length;
      await act(async () => {
        appStateListener?.('active');
      });
      await flushMicrotasks();
      expect(fetchMock.mock.calls.length).toBeGreaterThan(beforeActive);
    } finally {
      jest.useRealTimers();
    }

    await act(async () => {
      tree.unmount();
    });
  });
});
