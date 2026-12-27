/**
 * CobrowserWorkspacePage 定向集成测试：
 *  1. 真实协议路径（GET /api/cobrowser/shared_tabs、GET /api/cobrowser/windows、GET /api/local_executor/devices）
 *     且严格只读：零 POST 写操作、零流式传输请求、零 WebView 挂载；
 *  2. 手机系统浏览器打开（Linking.openURL mock）成功与失败兜底，URL 安全拦截与复制；
 *  3. 明确人话提示（本地独立登录、非内嵌、不共享 Cookie、localhost 禁用、LAN 提示、内部页禁用）；
 *  4. 实时 SSE 同步（cobrowser_shared_tabs_changed / cobrowser_shared_selection + 乱序防覆盖）；
 *  5. 并发与会话切换（旧会话请求晚到绝不污染新会话，AbortSignal 立即取消）；
 *  6. 登录态（未登录 / 401）、设备离线 / 无授权浏览器设备 / v2 404 回落 v1 / AppState 返回前台刷新 / 卸载清理 / 横屏宽栏回归。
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
let mockIsDark = false;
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
    return {
      colors: mockIsDark ? appColors.darkColors : appColors.lightColors,
      isDark: mockIsDark,
    };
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

async function flushMicrotasks(rounds = 6) {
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
    mockIsDark = false;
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

  test('真实协议只读拉取、系统浏览器打开、本地切换不写服务端且无流式入口', async () => {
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
                canonical_url: 'https://docs.example.com/spec',
                title: 'Spec Document',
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
                shared_tab_id: 'stab-lan',
                conversation_id: 'conv-1',
                canonical_url: 'http://192.168.1.50:8080/panel',
                title: 'Office Panel',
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
      if (url.includes('/api/cobrowser/windows')) {
        return Promise.resolve(makeJsonResponse({ ok: true, windows: [] }));
      }
      if (url.includes('/api/local_executor/devices')) {
        return Promise.resolve(
          makeJsonResponse({
            devices: [
              {
                device_id: 'dev-mac',
                device_name: 'MacBook Pro',
                online: true,
                shared: false,
                capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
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
          topInset={88}
          bottomInset={120}
          viewportBottomInset={320}
        />,
      );
    });
    await flushMicrotasks();

    const text = collectAllText(tree);
    expect(text).toContain('MacBook Pro 在线');
    expect(text).toContain('Spec Document');
    expect(text).toContain('独立登录态');
    expect(text).toContain('不共享电脑 Cookie');
    // 明确不展示任何流式传输选项
    expect(text).not.toContain('流式');
    expect(text).not.toContain('投屏');

    // 点击「在手机浏览器打开」→ 调用 Linking.openURL
    const openBtn = findPressableByTestId(tree, 'cobrowser-open-local-btn')[0];
    await act(async () => {
      await openBtn.props.onPress();
    });
    expect(openUrlSpy).toHaveBeenCalledTimes(1);
    expect(openUrlSpy).toHaveBeenCalledWith('https://docs.example.com/spec');

    // 点击「复制链接」
    const copyBtn = findPressableByTestId(tree, 'cobrowser-copy-url-btn')[0];
    await act(async () => {
      copyBtn.props.onPress();
    });
    expect(Clipboard.setString).toHaveBeenCalledWith('https://docs.example.com/spec');

    // 本地切换到 localhost 标签：不发任何 POST / 服务端写请求，且禁用直接打开按钮
    const callsBeforeSwitch = fetchMock.mock.calls.length;
    const localRow = findPressableByTestId(tree, 'cobrowser-tab-row-stab-local')[0];
    await act(async () => {
      localRow.props.onPress();
    });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeSwitch);
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('指向手机自己');

    // 本地切换到 LAN 标签：允许打开，并明确提示局域网/内网及 Wi-Fi/VPN 条件
    const lanRow = findPressableByTestId(tree, 'cobrowser-tab-row-stab-lan')[0];
    await act(async () => {
      lanRow.props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('局域网 / 内网');
    expect(collectAllText(tree)).toContain('Wi-Fi');

    // 本地切换到 flops://newtab：无打开按钮也无复制按钮
    const newtabRow = findPressableByTestId(tree, 'cobrowser-tab-row-stab-newtab')[0];
    await act(async () => {
      newtabRow.props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(0);
    expect(findHostByTestId(tree, 'cobrowser-copy-url-btn')).toHaveLength(0);
    expect(collectAllText(tree)).toContain('桌面默认页');

    // 验证全程无任何写入/流式端点请求
    for (const [url, init] of fetchMock.mock.calls) {
      expect(init?.method).toBe('GET');
      expect(String(url)).not.toContain('/select');
      expect(String(url)).not.toContain('/exec');
      expect(String(url)).not.toContain('/open');
      expect(String(url)).not.toContain('/cowriter_layout');
    }

    await act(async () => {
      tree.unmount();
    });
  });

  test('系统浏览器打开失败时展示内联友好错误，不崩溃', async () => {
    openUrlSpy.mockRejectedValueOnce(new Error('No browser installed'));
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/shared_tabs')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            shared_tabs: [
              {
                shared_tab_id: 't1',
                conversation_id: 'conv-1',
                canonical_url: 'https://example.com',
                title: 'Example',
                instances: [],
              },
            ],
            shared_selection: { shared_tab_id: 't1', revision: 1 },
          }),
        );
      }
      if (url.includes('/windows')) return Promise.resolve(makeJsonResponse({ ok: true, windows: [] }));
      return Promise.resolve(makeJsonResponse({ devices: [] }));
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

    await act(async () => {
      await findPressableByTestId(tree, 'cobrowser-open-local-btn')[0].props.onPress();
    });
    expect(findHostByTestId(tree, 'cobrowser-open-error')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('无法唤起手机系统浏览器');

    await act(async () => {
      tree.unmount();
    });
  });

  test('并发与会话切换：旧会话慢响应被 abort 且绝不覆盖新会话数据', async () => {
    const convADeferred = createDeferred<Response>();
    let convASignal: AbortSignal | undefined;

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('conversation_id=conv-A') && url.includes('/shared_tabs')) {
        convASignal = init?.signal as AbortSignal | undefined;
        return convADeferred.promise;
      }
      if (url.includes('conversation_id=conv-A') && url.includes('/windows')) {
        return convADeferred.promise;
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
                instances: [],
              },
            ],
            shared_selection: { shared_tab_id: 'tab-b', revision: 1 },
          }),
        );
      }
      if (url.includes('/windows')) return Promise.resolve(makeJsonResponse({ ok: true, windows: [] }));
      return Promise.resolve(makeJsonResponse({ devices: [] }));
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
    expect(findHostByTestId(tree, 'cobrowser-loading')).toHaveLength(1);

    // 切到 conv-B，conv-A 的请求必须立刻 abort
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
    expect(convASignal?.aborted).toBe(true);
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Conv B Tab');

    // 即使 conv-A 迟到的 Promise 此时 resolve，也绝不能覆盖 conv-B
    convADeferred.resolve(
      makeJsonResponse({
        ok: true,
        shared_tabs: [
          {
            shared_tab_id: 'tab-a-stale',
            conversation_id: 'conv-A',
            canonical_url: 'https://stale.example.com',
            title: 'Stale Conv A',
            instances: [],
          },
        ],
        shared_selection: { shared_tab_id: 'tab-a-stale', revision: 99 },
      }),
    );
    await flushMicrotasks();
    const finalText = collectAllText(tree);
    expect(finalText).toContain('Conv B Tab');
    expect(finalText).not.toContain('Stale Conv A');

    await act(async () => {
      tree.unmount();
    });
  });

  test('SSE 标签同步与选态推进 + 切回前台静默刷新 + 设备离线仍允许公网本地打开', async () => {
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
        if (url.includes('/windows')) return Promise.resolve(makeJsonResponse({ ok: true, windows: [] }));
        return Promise.resolve(
          makeJsonResponse({
            devices: [
              {
                device_id: 'dev-mac',
                device_name: 'MacBook Pro',
                online: false,
                shared: false,
                capabilities: ['executor.browser'],
              },
            ],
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

      // 离线设备仍展示真实公网标签，并提示离线不影响公网本地打开
      const initialText = collectAllText(tree);
      expect(initialText).toContain('MacBook Pro 离线');
      expect(initialText).toContain('Tab One');
      expect(initialText).toContain('公网网页仍可直接在手机系统浏览器中独立打开');
      expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

      // 推送 SSE 变更 → 120ms 防抖合批刷新后拉到 Tab Two 并跟随选中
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

      // 切回前台触发一次静默对账刷新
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

  test('未登录、401 过期、无授权浏览器设备空态与 v2 404 回落 v1 兼容', async () => {
    // 1) 未登录
    mockSession = null;
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={240}
        />,
      );
    });
    expect(findHostByTestId(tree, 'cobrowser-auth-state')).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2) 登录后 401 过期
    mockSession = { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'expired' };
    fetchMock.mockResolvedValue(makeJsonResponse({ detail: 'Unauthorized' }, 401));
    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={240}
        />,
      );
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-auth-state')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('登录状态已过期');

    // 3) 无授权浏览器设备（仅共享设备）且无标签 → 诚实空态，不制造假标签
    mockSession = { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok-ok' };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/shared_tabs')) {
        return Promise.resolve(makeJsonResponse({ ok: true, shared_tabs: [], shared_selection: null }));
      }
      if (url.includes('/windows')) {
        return Promise.resolve(makeJsonResponse({ ok: true, windows: [] }));
      }
      return Promise.resolve(
        makeJsonResponse({
          devices: [
            {
              device_id: 'shared-dev',
              device_name: 'Others Mac',
              online: true,
              shared: true,
              capabilities: ['executor.browser'],
            },
          ],
        }),
      );
    });
    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-1"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={240}
        />,
      );
    });
    await flushMicrotasks();
    expect(findHostByTestId(tree, 'cobrowser-empty')).toHaveLength(1);
    expect(collectAllText(tree)).toContain('暂无可用的桌面端 CoBrowser');
    expect(collectAllText(tree)).toContain('共享给你的设备不支持浏览器访问');

    // 4) 老服务端 v2 404 时平滑回落 v1 windows
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/shared_tabs')) {
        return Promise.resolve(makeJsonResponse({ detail: 'Not Found' }, 404));
      }
      if (url.includes('/windows')) {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            windows: [
              {
                window_id: 'dev-1:win-1',
                executor_id: 'dev-1',
                owner_conversation_id: 'conv-2',
                url: 'https://legacy-fallback.example.com',
                title: 'Legacy Fallback Tab',
              },
            ],
          }),
        );
      }
      return Promise.resolve(makeJsonResponse({ devices: [] }));
    });
    await act(async () => {
      tree.update(
        <CobrowserWorkspacePage
          conversationId="conv-2"
          isFocused
          topInset={80}
          bottomInset={100}
          viewportBottomInset={240}
        />,
      );
    });
    await flushMicrotasks();
    expect(collectAllText(tree)).toContain('Legacy Fallback Tab');
    expect(findHostByTestId(tree, 'cobrowser-open-local-btn')).toHaveLength(1);

    await act(async () => {
      tree.unmount();
    });
  });
});
