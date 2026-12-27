/**
 * CobrowserWorkspacePage 真实 React 组件回归测试：
 *  1. 真实服务端契约：优先仅调 GET /api/cobrowser/shared_tabs + GET /api/local_executor/devices，
 *     绝不并发调用有副作用的 v1 GET /api/cobrowser/windows；仅在 v2 404 或旧版仅 v1 设备且 v2 空时顺序回退；
 *  2. 设备目录失败 / 缺设备 / 共享设备（shared=true 与 @shared: 格式）/ 授权撤销一律 fail-closed，
 *     区分「暂时无法验证设备授权」「未授权已隐藏」「无标签」；
 *  3. 403 / 401 刷新时立即清除全部受影响旧标签，旧标签绝不可继续打开或复制；
 *  4. 账号/会话切换同步失效，旧 Linking.openURL 回调在切换后绝不回写新会话/新账号；
 *  5. 完整展示未截断 URL（含 query/fragment），精简准确提示内网与本机独立访问，不宣称无凭据；
 *  6. 零 POST 写操作、零流式传输入口、SSE 实时同步与切回前台刷新。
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

  test('现代服务端仅调 v2 shared_tabs + devices（不并发调用 v1 windows），完整展示未截断 URL 与精简提示', async () => {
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
              {
                shared_tab_id: 'stab-newtab',
                conversation_id: 'conv-1',
                canonical_url: 'flops://newtab',
                title: '',
                instances: [],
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

    // 绝不调用 v1 /api/cobrowser/windows
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/cobrowser/windows'))).toBe(
      false,
    );

    // URL 完整渲染且无 numberOfLines 截断
    const urlTextNode = findHostByTestId(tree, 'cobrowser-selected-url')[0];
    expect(urlTextNode.props.children).toBe(longUrl);
    expect(urlTextNode.props.numberOfLines).toBeUndefined();

    const text = collectAllText(tree);
    expect(text).toContain('完整链接含查询参数或片段');
    expect(text).not.toContain('无凭据');
    expect(text).not.toContain('流式');

    // 打开系统浏览器发送完整用户可见 URL
    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledWith(longUrl);

    // 复制完整 URL
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0].props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith(longUrl);

    // 切到内网标签：提示相对远端网络与连通性，不写“只有同一 Wi-Fi/VPN”
    const callsBeforeSwitch = fetchMock.mock.calls.length;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-lan')[0].props.onPress();
    });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeSwitch);
    const lanText = collectAllText(tree);
    expect(lanText).toContain('内网/局域网');
    expect(lanText).toContain('网络连通性');
    expect(lanText).not.toContain('仅当手机连在同一 Wi-Fi');

    // 切到 localhost 标签：禁用直接打开
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-local')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    // 切到 flops://newtab：禁用打开与复制
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-tab-row-stab-newtab')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('设备目录失败（fail-closed）：首次与刷新失败均清除旧标签且明确提示「暂时无法验证设备授权」', async () => {
    let devicesShouldFail = true;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-1',
                conversation_id: 'conv-1',
                canonical_url: 'https://sensitive.example.com/app',
                title: 'Sensitive App',
                instances: [{ device_id: 'dev-mac' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-1', revision: 1 },
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        if (devicesShouldFail) {
          return Promise.resolve(makeJsonResponse({ detail: 'Internal Error' }, 500));
        }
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

    // 1) 目录失败 → 不展示标签、不提供打开/复制、明确区分「暂时无法验证」与「无标签」
    expect(findHostByTestId(tree, 'cobrowser-device-verify-error')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-empty')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('暂时无法验证设备授权');
    expect(collectAllText(tree)).not.toContain('Sensitive App');

    // 2) 重试恢复 → 正常展示
    devicesShouldFail = false;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-retry-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Sensitive App');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    // 3) 刷新时目录再次失败 → 立刻清除旧标签，不再可打开或复制
    devicesShouldFail = true;
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-device-verify-error')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('Sensitive App');

    await act(async () => {
      tree.unmount();
    });
  });

  test('缺设备 / 共享设备授权撤销：被撤销或 @shared: 标签自动隐藏且区分于普通无标签', async () => {
    let devicesPayload: Array<Record<string, unknown>> = [OWNED_V2_MAC];
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 'stab-owned',
                conversation_id: 'conv-1',
                canonical_url: 'https://owned.example.com',
                title: 'Owned Tab',
                instances: [{ device_id: 'dev-mac' }],
              },
              {
                shared_tab_id: 'stab-shared',
                conversation_id: 'conv-1',
                canonical_url: 'https://shared-secret.example.com',
                title: 'Shared Secret Tab',
                instances: [{ device_id: 'teammate-mac@shared:u2' }],
              },
            ],
            shared_selection: { shared_tab_id: 'stab-owned', revision: 1 },
          }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(makeJsonResponse({ devices: devicesPayload }));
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

    // 初始：只显示 Owned Tab，绝不显示 @shared: 标签
    expect(collectAllText(tree)).toContain('Owned Tab');
    expect(collectAllText(tree)).not.toContain('Shared Secret Tab');

    // 设备目录里移除 dev-mac（如设备注销/权限撤销）→ 刷新后旧标签立刻消失，显示未授权已隐藏态
    devicesPayload = [];
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-unauthorized-filtered')).toHaveLength(1);
    expect(findHostByTestId(tree, 'cobrowser-empty')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('Owned Tab');

    await act(async () => {
      tree.unmount();
    });
  });

  test('403 权限拒绝立即清除先前已加载的旧标签，绝不留存可打开/复制按钮，且不回退 v1', async () => {
    let return403 = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        if (return403) {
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
        return Promise.resolve(makeJsonResponse({ devices: [OWNED_V2_MAC] }));
      }
      throw new Error(`403 时不应回退调用: ${url}`);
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
    expect(collectAllText(tree)).toContain('Private Page');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    // 后续刷新返回 403 → 必须清空旧标签并阻止打开/复制
    return403 = true;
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

  test('会话/账号切换同步失效并阻断旧 Linking.openURL 回调写入新会话', async () => {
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
    expect(collectAllText(tree)).toContain('Conv A Tab');

    // 触发 conv-A 的 Linking.openURL（挂起未返回）
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });

    // 在 Linking.openURL 返回前切到 conv-B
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
    expect(collectAllText(tree)).not.toContain('Conv A Tab');

    // 旧的 conv-A Linking.openURL 此时抛错 → 绝不能把 openError 写到 conv-B 上
    linkingDeferred.reject(new Error('No browser for conv-A'));
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-open-error')).toHaveLength(0);
    expect(collectAllText(tree)).not.toContain('无法唤起手机系统浏览器');

    // 切换账号（token 变更）同步清空旧账号可见态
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
    // 切换当帧即不可见旧账号标签
    expect(collectAllText(tree)).not.toContain('Conv B Tab');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('顺序 v1 fallback 契约：仅在 v2 404 或旧版 v1 设备且 v2 空时按序回退，且仍执行设备授权过滤', async () => {
    const callOrder: string[] = [];
    let mode: 'v2_404' | 'legacy_device_empty_v2' = 'v2_404';

    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/cobrowser/shared_tabs')) {
        callOrder.push('v2');
        if (mode === 'v2_404') {
          return Promise.resolve(makeJsonResponse({ detail: 'Not Found' }, 404));
        }
        return Promise.resolve(
          makeJsonResponse({ ok: true, shared_tabs: [], shared_selection: null }),
        );
      }
      if (url.includes('/api/local_executor/devices')) {
        callOrder.push('devices');
        return Promise.resolve(
          makeJsonResponse({
            devices: mode === 'v2_404' ? [OWNED_V2_MAC] : [OWNED_LEGACY_PC],
          }),
        );
      }
      if (url.includes('/api/cobrowser/windows')) {
        callOrder.push('v1');
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            windows: [
              {
                window_id:
                  mode === 'v2_404' ? 'dev-mac:win-1' : 'dev-old-pc:win-1',
                executor_id: mode === 'v2_404' ? 'dev-mac' : 'dev-old-pc',
                owner_conversation_id: 'conv-1',
                url: 'https://legacy-ok.example.com',
                title: mode === 'v2_404' ? 'V1 Fallback 404' : 'V1 Legacy Executor',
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

    // 1) v2 404 → 先完成 v2+devices，再顺序调用 v1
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

    expect(callOrder.indexOf('v1')).toBeGreaterThan(callOrder.indexOf('v2'));
    expect(callOrder.indexOf('v1')).toBeGreaterThan(callOrder.indexOf('devices'));
    expect(collectAllText(tree)).toContain('V1 Fallback 404');
    expect(collectAllText(tree)).not.toContain('Forbidden V1 Shared');

    // 2) v2 返回空 + 存在仅 v1 能力自有桌面端 → 顺序回退 v1
    callOrder.length = 0;
    mode = 'legacy_device_empty_v2';
    await act(async () => {
      findPressableByTestId(tree, 'cobrowser-refresh-btn')[0].props.onPress();
    });
    await flushMicrotasks();
    expect(callOrder).toEqual(['v2', 'devices', 'v1']);
    expect(collectAllText(tree)).toContain('V1 Legacy Executor');
    expect(collectAllText(tree)).not.toContain('Forbidden V1 Shared');

    await act(async () => {
      tree.unmount();
    });
  });

  test('SSE 标签同步与选态推进 + 切回前台刷新', async () => {
    jest.useFakeTimers();
    try {
      let version = 1;
      fetchMock.mockImplementation((url: string) => {
        if (url.includes('/shared_tabs')) {
          const tabs =
            version === 1
              ? [
                  {
                    shared_tab_id: 't1',
                    conversation_id: 'conv-1',
                    canonical_url: 'https://one.example.com',
                    title: 'Tab One',
                    instances: [{ device_id: 'dev-mac' }],
                  },
                ]
              : [
                  {
                    shared_tab_id: 't1',
                    conversation_id: 'conv-1',
                    canonical_url: 'https://one.example.com',
                    title: 'Tab One',
                    instances: [{ device_id: 'dev-mac' }],
                  },
                  {
                    shared_tab_id: 't2',
                    conversation_id: 'conv-1',
                    canonical_url: 'https://two.example.com',
                    title: 'Tab Two',
                    instances: [{ device_id: 'dev-mac' }],
                  },
                ];
          return Promise.resolve(
            makeJsonResponse({
              ok: true,
              shared_tabs: tabs,
              shared_selection: { shared_tab_id: version === 1 ? 't1' : 't2', revision: version },
            }),
          );
        }
        return Promise.resolve(
          makeJsonResponse({
            devices: [{ ...OWNED_V2_MAC, online: false }],
          }),
        );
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

      expect(collectAllText(tree)).toContain('MacBook Pro 离线');
      expect(collectAllText(tree)).toContain('Tab One');

      version = 2;
      await act(async () => {
        notifyCobrowserSharedTabsChanged('conv-1');
        notifyCobrowserSharedSelection({ conversationId: 'conv-1', sharedTabId: 't2', revision: 2 });
        jest.advanceTimersByTime(150);
      });
      await flushMicrotasks();
      expect(collectAllText(tree)).toContain('Tab Two');
      expect(findHostByTestId(tree, 'cobrowser-selected-url')[0].props.children).toBe(
        'https://two.example.com/',
      );

      const countBeforeActive = fetchMock.mock.calls.length;
      await act(async () => {
        appStateListener?.('active');
      });
      await flushMicrotasks();
      expect(fetchMock.mock.calls.length).toBeGreaterThan(countBeforeActive);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
