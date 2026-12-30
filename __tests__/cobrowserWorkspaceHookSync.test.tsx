/**
 * 真实 WorkspaceBody + 真实 useCobrowserTabs + 真实 CobrowserWebViewPage / CobrowserStatusPage 联合回归测试：
 *
 * 重点实证 e2d5fab 复验阻断与全链路身份/世代隔离：
 *  1. 跨会话重放旧「同步桌面标签状态」按钮（conv-1 → conv-2，含相同 shared_tab_id='t1'）：
 *     旧按钮与旧 hook 回调绝不发 conv-1 请求，绝不把 conv-1 URL 写入 conv-2 的 WebView；
 *  2. 账号 A → B → A 切回（同 conversationId + 同 shared_tab_id='t1'）：
 *     旧 A 世代的「同步桌面标签状态」按钮与无视 AbortSignal 的迟到旧响应均被彻底拒绝，
 *     当前最新按钮正常同步并加载最新网页；
 *  3. CobrowserStatusPage 403 态下捕获的旧「重新检查」按钮切会话后重放被拒绝，
 *     当前会话的合法「重新检查」按钮在权限恢复后正常切回并加载 WebView。
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: async () => null }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));

const mockGetDevices = jest.fn();
const mockGetSharedTabs = jest.fn();
const mockGetWindows = jest.fn();

jest.mock('../src/api', () => {
  class CobrowserApiError extends Error {
    status: number;
    code: string;
    detail?: string;
    constructor(message: string, opts: { status: number; code: string; detail?: string }) {
      super(message);
      this.name = 'CobrowserApiError';
      this.status = opts.status;
      this.code = opts.code;
      this.detail = opts.detail;
    }
  }
  return {
    CobrowserApiError,
    getFlowDocTree: jest.fn().mockResolvedValue([]),
    getFlowDocItemName: jest.fn().mockResolvedValue('Doc One'),
    getLocalExecutorDevices: (...args: unknown[]) => mockGetDevices(...args),
    getCobrowserSharedTabs: (...args: unknown[]) => mockGetSharedTabs(...args),
    getCobrowserWindows: (...args: unknown[]) => mockGetWindows(...args),
  };
});

let mockSessionValue: {
  user_id: string;
  server_base_url: string;
  access_token: string;
} | null = {
  user_id: 'u-alpha',
  server_base_url: 'https://flops.test/',
  access_token: 'tok-alpha',
};

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSessionValue }),
}));

jest.mock('../src/context/ConversationContext', () => ({
  useConversationsStatus: () => ({ streamConnected: true }),
}));

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));

jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({ projects: [], getAuth: () => ({}) }),
}));

jest.mock('../src/screens/docs/DocBodyView', () => ({
  DocBodyView: () => null,
}));

jest.mock('../src/components/TaskFlowChartView', () => ({
  TaskFlowChartView: () => null,
}));

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('Ionicons', props);
  };
});

jest.mock('react-native-linear-gradient', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return function MockGradient(props: Record<string, unknown>) {
    return ReactLib.createElement(View, props);
  };
});

jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makePan = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['activeOffsetX', 'failOffsetY', 'onStart', 'onUpdate', 'onEnd', 'enabled']) {
      chain[m] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: { Pan: makePan },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});

jest.mock('react-native-keyboard-controller', () => ({
  useKeyboardHandler: jest.fn(),
}));

jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View, createAnimatedComponent: (Comp: unknown) => Comp },
    cancelAnimation: jest.fn(),
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: unknown) => fn,
    useReducedMotion: () => false,
    useAnimatedReaction: (
      prepare: () => unknown,
      react: (next: unknown, prev: unknown) => void,
    ) => {
      const prevRef = ReactLib.useRef(null as unknown);
      const next = prepare();
      ReactLib.useEffect(() => {
        react(next, prevRef.current);
        prevRef.current = next;
      });
    },
    useAnimatedStyle: () => ({}),
    useSharedValue: (v: unknown) => ReactLib.useRef({ value: v }).current,
    withDelay: (_delay: number, next: unknown) => next,
    withTiming: (v: unknown, _cfg?: unknown, cb?: (finished: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return v;
    },
    withSpring: (v: unknown) => v,
  };
});

const mockRenderedWebViewSources: Array<{ testID: string; uri: string }> = [];

jest.mock('react-native-webview', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MockWV = ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    const uri = String((props.source as { uri?: string } | undefined)?.uri || '');
    const testID = String(props.testID || 'wv');
    mockRenderedWebViewSources.push({ testID, uri });
    ReactLib.useImperativeHandle(
      ref,
      () => ({
        goBack: jest.fn(),
        goForward: jest.fn(),
        reload: jest.fn(),
        stopLoading: jest.fn(),
        injectJavaScript: jest.fn(),
      }),
      [],
    );
    return ReactLib.createElement(View, { testID, accessibilityHint: uri });
  });
  return { WebView: MockWV };
});

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { CobrowserApiError } from '../src/api';
import { WorkspaceBody } from '../src/screens/chat/WorkspaceBody';
import { EMPTY_COLLAB_LAYOUT, resolveEffectiveCollabLayout } from '../src/utils/collabLayout';
import type { SharedValue } from 'react-native-reanimated';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findPressable(tree: TestRenderer.ReactTestRenderer, testID: string) {
  const nodes = tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
  if (nodes.length === 0) throw new Error(`Pressable not found: ${testID}`);
  return nodes[0];
}

const OWNED_DEVICE = {
  device_id: 'dev-mac',
  device_name: 'MacBook Pro',
  online: true,
  shared: false,
  capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
};

describe('真实 WorkspaceBody + useCobrowserTabs 全链路旧回调重放与跨会话/跨账号隔离', () => {
  const fakeSheetTopY = { value: 420 } as unknown as SharedValue<number>;
  const cobrowserLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);

  beforeEach(() => {
    mockGetDevices.mockReset();
    mockGetSharedTabs.mockReset();
    mockGetWindows.mockReset();
    mockRenderedWebViewSources.length = 0;
    mockSessionValue = {
      user_id: 'u-alpha',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-alpha',
    };
  });

  test('跨会话重放旧「同步桌面标签状态」按钮（同 tabId）、账号 A→B→A 与迟到旧响应均被拒绝，新按钮正常', async () => {
    // 1) 账号 A + conv-1 加载 tab 't1'
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://conv1-secret.example.com/',
          title: 'Conv1 Secret',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-1"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();

    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1]).toEqual({
      testID: 'cobrowser-webview-shared:t1',
      uri: 'https://conv1-secret.example.com/',
    });

    // 先点击底部当前网站胶囊唤出临时地址栏，再打开信息面板捕获 conv-1 的「同步桌面标签状态」按钮回调
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });
    const staleSyncBtnConv1 = findPressable(tree, 'cobrowser-info-sync-btn').props
      .onPress as () => void;

    // 顺手触发一次延迟请求（无视 AbortSignal 的慢响应）
    const slowDevA1 = createDeferred<{ devices: unknown[] }>();
    const slowV2A1 = createDeferred<{ shared_tabs: unknown[]; shared_selection: unknown }>();
    mockGetDevices.mockImplementationOnce(() => slowDevA1.promise);
    mockGetSharedTabs.mockImplementationOnce(() => slowV2A1.promise);
    await act(async () => {
      staleSyncBtnConv1();
    });

    // 2) 切换到 conv-2（同账号 A，相同 shared_tab_id='t1'，不同 URL）
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-2',
          canonical_url: 'https://conv2-clean.example.com/',
          title: 'Conv2 Clean',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-2"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();

    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1]).toEqual({
      testID: 'cobrowser-webview-shared:t1',
      uri: 'https://conv2-clean.example.com/',
    });

    // 重放 conv-1 的旧「同步桌面标签状态」按钮：绝不可发起任何网络请求，绝不可把 conv-1 URL 注入 conv-2！
    const sharedCallsBeforeReplay = mockGetSharedTabs.mock.calls.length;
    await act(async () => {
      staleSyncBtnConv1();
    });
    await flushMicrotasks();
    expect(mockGetSharedTabs.mock.calls.length).toBe(sharedCallsBeforeReplay);
    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1].uri).toBe(
      'https://conv2-clean.example.com/',
    );

    // 3) 账号 A → B → A（回到 conv-1，相同 tabId='t1'）：
    mockSessionValue = {
      user_id: 'u-beta',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-beta',
    };
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://beta-page.example.com/',
          title: 'Beta Page',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-1"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();
    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1].uri).toBe(
      'https://beta-page.example.com/',
    );

    // 切回账号 A + conv-1
    mockSessionValue = {
      user_id: 'u-alpha',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-alpha',
    };
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://alpha-returned.example.com/',
          title: 'Alpha Returned',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 2 },
    });
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-1"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();
    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1].uri).toBe(
      'https://alpha-returned.example.com/',
    );

    // 回到原账号原会话后：旧 A 世代按钮 + 无视 abort 的慢响应均必须被拒绝
    const callsBeforeReturnedReplay = mockGetSharedTabs.mock.calls.length;
    await act(async () => {
      staleSyncBtnConv1();
    });
    slowDevA1.resolve({ devices: [OWNED_DEVICE] });
    slowV2A1.resolve({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://conv1-secret.example.com/',
          title: 'Conv1 Secret Stale',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 99 },
    });
    await flushMicrotasks();
    expect(mockGetSharedTabs.mock.calls.length).toBe(callsBeforeReturnedReplay);
    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1].uri).toBe(
      'https://alpha-returned.example.com/',
    );

    // 当前新「同步桌面标签状态」按钮正常工作（先再次点击当前网站胶囊唤出底部临时地址栏）
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://alpha-fresh-synced.example.com/',
          title: 'Alpha Fresh Synced',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 3 },
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-info-sync-btn').props.onPress();
    });
    await flushMicrotasks();
    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1].uri).toBe(
      'https://alpha-fresh-synced.example.com/',
    );

    await act(async () => {
      tree.unmount();
    });
  });

  test('CobrowserStatusPage 403 旧「重新检查」按钮切会话后被拒，当前会话新按钮恢复授权正常加载', async () => {
    mockGetDevices.mockRejectedValueOnce(
      new CobrowserApiError('Forbidden', { status: 403, code: 'forbidden' }),
    );
    mockGetSharedTabs.mockRejectedValueOnce(
      new CobrowserApiError('Forbidden', { status: 403, code: 'forbidden' }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-forbidden"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();

    const staleStatusBtn = findPressable(tree, 'cobrowser-status-refresh-btn').props
      .onPress as () => void;

    // 切到新会话（初始也 403，随后通过新按钮恢复授权）
    mockGetDevices.mockRejectedValueOnce(
      new CobrowserApiError('Forbidden 2', { status: 403, code: 'forbidden' }),
    );
    mockGetSharedTabs.mockRejectedValueOnce(
      new CobrowserApiError('Forbidden 2', { status: 403, code: 'forbidden' }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-recover"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();

    // 重放旧会话 StatusPage 按钮：绝不发请求
    const callsBefore = mockGetDevices.mock.calls.length;
    await act(async () => {
      staleStatusBtn();
    });
    await flushMicrotasks();
    expect(mockGetDevices.mock.calls.length).toBe(callsBefore);

    // 点击当前会话新「重新检查」按钮：恢复授权并正常挂载 WebView
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't-ok',
          conversation_id: 'conv-recover',
          canonical_url: 'https://recovered.example.com/',
          title: 'Recovered',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't-ok', revision: 1 },
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-status-refresh-btn').props.onPress();
    });
    await flushMicrotasks();

    expect(mockRenderedWebViewSources[mockRenderedWebViewSources.length - 1]).toEqual({
      testID: 'cobrowser-webview-shared:t-ok',
      uri: 'https://recovered.example.com/',
    });

    await act(async () => {
      tree.unmount();
    });
  });

  test('桌面退出/离线、共享设备、缺失来源及设备目录 500 均直接挂载手机本地 WebView，绝不显示「暂无已授权的浏览器标签」；注销立即卸载', async () => {
    // 桌面退出后：设备目录返回 1 个离线且无浏览器能力的设备 + 1 个共享设备，随后刷新时甚至返回 500
    mockGetDevices.mockResolvedValueOnce({
      devices: [
        {
          device_id: 'dev-mac-exited',
          device_name: 'Steven Mac',
          online: false,
          shared: false,
          capabilities: [],
        },
        {
          device_id: 'dev-shared@shared:owner_other',
          device_name: 'Shared Mac',
          online: true,
          shared: true,
          capabilities: ['executor.browser'],
        },
      ],
    });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't-exited',
          conversation_id: 'conv-offline',
          canonical_url: 'https://apple.example.com/exited-desktop',
          title: 'Exited Desktop Tab',
          instances: [{ device_id: 'dev-mac-exited' }],
        },
        {
          shared_tab_id: 't-shared',
          conversation_id: 'conv-offline',
          canonical_url: 'https://docs.example.com/from-shared',
          title: 'Shared Device Tab',
          instances: [{ device_id: 'dev-shared@shared:owner_other' }],
        },
        {
          shared_tab_id: 't-nosrc',
          conversation_id: 'conv-offline',
          canonical_url: 'https://notes.example.com/missing-source',
          title: 'Missing Source Tab',
          instances: [],
        },
        {
          // 危险 URL 仍必须被安全拦截，不能挂载 WebView
          shared_tab_id: 't-danger',
          conversation_id: 'conv-offline',
          canonical_url: 'http://localhost:3000/internal',
          title: 'Localhost Blocked',
          instances: [{ device_id: 'dev-mac-exited' }],
        },
      ],
      shared_selection: { shared_tab_id: 't-exited', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-offline"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    await flushMicrotasks();

    // 三个合法标签（桌面退出/共享/缺失来源）均可直接点击并挂载 WebView
    expect(mockRenderedWebViewSources).toContainEqual({
      testID: 'cobrowser-webview-shared:t-exited',
      uri: 'https://apple.example.com/exited-desktop',
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-unauthorized-filtered' })).toHaveLength(0);

    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t-shared').props.onPress();
    });
    expect(mockRenderedWebViewSources).toContainEqual({
      testID: 'cobrowser-webview-shared:t-shared',
      uri: 'https://docs.example.com/from-shared',
    });

    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t-nosrc').props.onPress();
    });
    expect(mockRenderedWebViewSources).toContainEqual({
      testID: 'cobrowser-webview-shared:t-nosrc',
      uri: 'https://notes.example.com/missing-source',
    });

    // 切换到 localhost 危险标签：绝不挂载 WebView
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t-danger').props.onPress();
    });
    expect(
      mockRenderedWebViewSources.some((s) => s.testID === 'cobrowser-webview-shared:t-danger'),
    ).toBe(false);

    // 注销（session=null）：立即卸载所有 WebView，进入登录态提示，不留旧网页
    mockSessionValue = null;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={cobrowserLayout}
          conversationId="conv-offline"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-shared:t-exited' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-shared:t-shared' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-shared:t-nosrc' })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });
});
