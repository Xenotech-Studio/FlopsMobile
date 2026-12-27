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

    expect(callOrder.slice(0, 2).sort()).toEqual(['devices', 'v2']);
    expect(callOrder[2]).toBe('v1');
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

  test('并发阻断重放：设备目录先返 401/403/500 且 v2 永不返回时，立刻令旧缓存与旧按钮回调失效并 abort v2', async () => {
    for (const failStatus of [401, 403, 500] as const) {
      openUrlSpy.mockClear();
      (Clipboard.setString as jest.Mock).mockClear();

      let round = 1;
      const neverSettlingV2 = createDeferred<Response>();
      const round2Devices = createDeferred<Response>();
      let round2V2Signal: AbortSignal | undefined;

      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (round === 1) {
          if (url.includes('/api/cobrowser/shared_tabs')) {
            return Promise.resolve(
              makeJsonResponse({
                ok: true,
                shared_tabs: [
                  {
                    shared_tab_id: 'stab-cached',
                    conversation_id: 'conv-1',
                    canonical_url: 'https://cached.example.com/item',
                    title: 'Cached Authorized Tab',
                    instances: [{ device_id: 'dev-mac', state: 'live' }],
                  },
                ],
                shared_selection: { shared_tab_id: 'stab-cached', revision: 1 },
              }),
            );
          }
          return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
        }
        if (url.includes('/api/cobrowser/shared_tabs')) {
          round2V2Signal = init?.signal as AbortSignal | undefined;
          return neverSettlingV2.promise;
        }
        return round2Devices.promise;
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

      // 保存刷新前按钮的旧 onPress 闭包，模拟渲染间隙或缓存回调误触
      const staleOpenPress = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
      const staleCopyPress = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress;

      round = 2;
      await act(async () => {
        findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
      });

      // 仅设备目录返回 401/403/500，v2 永不 resolve/reject
      round2Devices.resolve(makeJsonResponse({ detail: `Status ${failStatus}` }, failStatus));
      await flushMicrotasks();

      // 必须立刻 abort v2，且 UI 立刻清除旧缓存、绝不等 v2
      expect(round2V2Signal?.aborted).toBe(true);
      expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
      expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
      expect(collectAllText(tree)).not.toContain('Cached Authorized Tab');
      if (failStatus === 401) {
        expect(findHostByTestId(tree, 'cobrowser-auth-state')).toHaveLength(1);
      } else if (failStatus === 403) {
        expect(findHostByTestId(tree, 'cobrowser-forbidden-state')).toHaveLength(1);
      } else {
        expect(findHostByTestId(tree, 'cobrowser-device-verify-error')).toHaveLength(1);
      }

      // 触发旧按钮闭包也必须被 authEpoch + tabsRef 双重拦下
      await act(async () => {
        await staleOpenPress();
        staleCopyPress();
      });
      expect(openUrlSpy).not.toHaveBeenCalled();
      expect(Clipboard.setString).not.toHaveBeenCalled();

      await act(async () => {
        tree.unmount();
      });
    }
  });

  test('并发阻断重放：设备目录先成功移除原设备且 v2 永不返回，旧缓存立刻过滤不可点；手动重试恢复且旧轮晚到不撤销新状态', async () => {
    let round = 1;
    const round2V2 = createDeferred<Response>();
    const round2Devices = createDeferred<Response>();

    fetchMock.mockImplementation((url: string) => {
      if (round === 1) {
        if (url.includes('/api/cobrowser/shared_tabs')) {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-1',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://owned.example.com/a',
                  title: 'Round1 Tab',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
            }),
          );
        }
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      if (round === 2) {
        if (url.includes('/api/cobrowser/shared_tabs')) return round2V2.promise;
        return round2Devices.promise;
      }
      // round === 3：恢复正常
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-recovered',
                conversation_id: 'conv-1',
                canonical_url: 'https://recovered.example.com/ok',
                title: 'Recovered Tab',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-recovered', revision: 3 },
          }),
        );
      }
      return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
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

    const staleOpenPress = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
    expect(collectAllText(tree)).toContain('Round1 Tab');

    // 第 2 轮：设备目录先成功返回 []（原设备已不在目录中），v2 保持挂起永不返回
    round = 2;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    round2Devices.resolve(makeJsonResponse({ devices: [] }));
    await flushMicrotasks();

    // 不等 v2 返回，旧缓存立刻被过滤且不可打开/复制，旧按钮回调也被拒绝
    expect(findHostByTestId(tree, 'cobrowser-source-unverifiable')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('Round1 Tab');
    await act(async () => {
      await staleOpenPress();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();

    // 第 3 轮：在 round2V2 仍挂起的情况下，用户手动点「重试」恢复成功
    round = 3;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-retry-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Recovered Tab');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    // 随后第 2 轮遗留的 v2 突然晚到返回 401 → 必须被请求代次 seq 丢弃，绝不撤销第 3 轮恢复态
    round2V2.resolve(makeJsonResponse({ detail: 'Stale Round2 401' }, 401));
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Recovered Tab');
    expect(findHostByTestId(tree, 'cobrowser-auth-state')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    await act(async () => {
      tree.unmount();
    });
  });

  test('并发阻断重放：v2 先返 401/403 且设备目录永不返回时，立刻失效旧缓存并 abort 目录请求；v1 回退返 403 同理', async () => {
    let round = 1;
    const round2DevicesNever = createDeferred<Response>();
    const round2V2 = createDeferred<Response>();
    let round2DevicesSignal: AbortSignal | undefined;

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (round === 1) {
        if (url.includes('/api/cobrowser/shared_tabs')) {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-1',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://owned.example.com/v2',
                  title: 'V2 Cached Tab',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
            }),
          );
        }
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      if (round === 2) {
        if (url.includes('/api/local_executor/devices')) {
          round2DevicesSignal = init?.signal as AbortSignal | undefined;
          return round2DevicesNever.promise;
        }
        return round2V2.promise;
      }
      // round === 3：测试 v1 回退时返回 403 立刻清旧态
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(makeJsonResponse({ detail: 'Not Found' }, 404));
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_LEGACY_PC] }));
      }
      if (url.includes('/api/cobrowser/windows')) {
        return Promise.resolve(makeJsonResponse({ detail: 'V1 Forbidden' }, 403));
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
    expect(collectAllText(tree)).toContain('V2 Cached Tab');

    // 第 2 轮：v2 先返 403，设备目录永不返回 → 立刻清空旧缓存并 abort 设备目录请求
    round = 2;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    round2V2.resolve(makeJsonResponse({ detail: 'V2 Forbidden' }, 403));
    await flushMicrotasks();

    expect(round2DevicesSignal?.aborted).toBe(true);
    expect(findHostByTestId(tree, 'cobrowser-forbidden-state')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('V2 Cached Tab');

    // 第 3 轮：v2 404 → 顺序回退 v1 返回 403 → 同样进入 forbidden-state 且无任何可打开项
    round = 3;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-retry-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-forbidden-state')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('同 key 有实例→无实例→恢复实例且 canonical URL(含 query/fragment)变化：旧 onPress 拒绝，最新按钮正常', async () => {
    let stage: 'v1_auth' | 'no_inst' | 'v2_new_url' | 'v3_query_frag' = 'v1_auth';
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      if (url.includes('/api/cobrowser/shared_tabs')) {
        if (stage === 'v1_auth') {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-same',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://old.example.com/page?k=1#a',
                  canonical_revision: 1,
                  generation: 1,
                  title: 'Old Page',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-same', revision: 1 },
            }),
          );
        }
        if (stage === 'no_inst') {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-same',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://old.example.com/page?k=1#a',
                  canonical_revision: 1,
                  generation: 1,
                  title: 'Old Page',
                  instances: [],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-same', revision: 1 },
            }),
          );
        }
        if (stage === 'v2_new_url') {
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: [
                {
                  shared_tab_id: 'stab-same',
                  conversation_id: 'conv-1',
                  canonical_url: 'https://new.example.com/page?k=2#b',
                  canonical_revision: 2,
                  generation: 1,
                  title: 'New Page',
                  instances: [{ device_id: 'dev-mac', state: 'live' }],
                },
              ],
              shared_selection: { shared_tab_id: 'stab-same', revision: 2 },
            }),
          );
        }
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-same',
                conversation_id: 'conv-1',
                canonical_url: 'https://new.example.com/page?k=2#c',
                canonical_revision: 2,
                generation: 1,
                title: 'New Page Frag C',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-same', revision: 2 },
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

    // 保留第 1 阶段按钮的旧 onPress（捕获旧 URL）
    const oldOpenPress = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
    const oldCopyPress = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress;

    // 第 2 阶段：同 key 变为无实例 → 保守禁用，旧回调无效
    stage = 'no_inst';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    await act(async () => {
      await oldOpenPress();
      oldCopyPress();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    // 第 3 阶段：同 key 恢复实例且 canonical URL 改变 → 旧回调必须直接拒绝（既不开旧链接也不悄悄跳新链接）
    stage = 'v2_new_url';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      await oldOpenPress();
      oldCopyPress();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    // 第 3 阶段的最新按钮正常工作，并保留其闭包供第 4 阶段 fragment 变化测试
    const v2OpenPress = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
    const v2CopyPress = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress;
    await act(async () => {
      await v2OpenPress();
      v2CopyPress();
    });
    expect(openUrlSpy).toHaveBeenCalledTimes(1);
    expect(openUrlSpy).toHaveBeenCalledWith('https://new.example.com/page?k=2#b');
    expect(Clipboard.setString).toHaveBeenCalledWith('https://new.example.com/page?k=2#b');

    // 第 4 阶段：仅 fragment 由 #b 变为 #c → v2 旧回调被拒，最新按钮打开/复制 #c
    openUrlSpy.mockClear();
    (Clipboard.setString as jest.Mock).mockClear();
    stage = 'v3_query_frag';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      await v2OpenPress();
      v2CopyPress();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
      findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledWith('https://new.example.com/page?k=2#c');
    expect(Clipboard.setString).toHaveBeenCalledWith('https://new.example.com/page?k=2#c');

    await act(async () => {
      tree.unmount();
    });
  });

  test('同 key 同 URL 撤销后重新授权 + 系统打开异步期间 URL 变更 + 多账户与悬挂请求边界', async () => {
    let devicesList: Array<Record<string, unknown>> = [OWNED_V2_MAC];
    let currentUrl = 'https://same.example.com/doc?t=1';
    let hangU2 = false;
    const u2HangDeferred = createDeferred<Response>();

    fetchMock.mockImplementation((url: string) => {
      if (hangU2) return u2HangDeferred.promise;
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: devicesList }));
      }
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-same',
                conversation_id: 'conv-1',
                canonical_url: currentUrl,
                canonical_revision: 1,
                generation: 1,
                title: 'Same URL Tab',
                instances: [{ device_id: 'dev-mac', state: 'live' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-same', revision: 1 },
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

    const beforeRevokeOpen = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
    const beforeRevokeCopy = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress;

    // 1) 撤权（移除设备）→ 2) 恢复完全相同的设备与相同 URL
    devicesList = [];
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-source-unverifiable')).toHaveLength(1);

    devicesList = [OWNED_V2_MAC];
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-retry-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    // 撤权前捕获的旧闭包即使在同 URL 重新授权后也必须被 authEpoch 拒绝
    await act(async () => {
      await beforeRevokeOpen();
      beforeRevokeCopy();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    // 最新按钮发起异步 Linking.openURL，在等待期间 URL 的 query 发生变化 → 旧 Linking 失败绝不污染新 URL 卡片
    const inFlightOpen = createDeferred<void>();
    openUrlSpy.mockImplementationOnce(() => inFlightOpen.promise);
    const u1FreshOpen = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress;
    const u1FreshCopy = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress;
    await act(async () => {
      u1FreshOpen();
    });

    currentUrl = 'https://same.example.com/doc?t=2';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    inFlightOpen.reject(new Error('stale open failed'));
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-error')).toHaveLength(0);

    // 多账户切换（u1 -> u2，先悬挂再加载同 key/URL）：u1 的旧回调始终被拒，u2 最新按钮可用
    mockSession = {
      user_id: 'u2',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-u2',
    };
    hangU2 = true;
    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={260}
        />,
      );
    });
    openUrlSpy.mockClear();
    (Clipboard.setString as jest.Mock).mockClear();
    await act(async () => {
      await u1FreshOpen();
      u1FreshCopy();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    // u2 加载完成（即使与 u1 同 key、同 URL），u1 旧闭包仍被拒，u2 新按钮正常
    hangU2 = false;
    mockSession = {
      user_id: 'u2',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-u2-ready',
    };
    await act(async () => {
      tree.update(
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
    await act(async () => {
      await u1FreshOpen();
      u1FreshCopy();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(Clipboard.setString).not.toHaveBeenCalled();

    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
      findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledWith('https://same.example.com/doc?t=2');
    expect(Clipboard.setString).toHaveBeenCalledWith('https://same.example.com/doc?t=2');

    await act(async () => {
      tree.unmount();
    });
  });
});
