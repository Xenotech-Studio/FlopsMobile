/**
 * useCobrowserTabs 共享标签加载、设备目录解耦与会话/账号切换回归测试：
 *  - 桌面端退出/离线、共享设备、无浏览器能力、无来源实例（instances=[]）及设备目录 403/500/挂起时，
 *    均不影响当前会话合法浏览器标签直接加载；
 *  - 设备目录 401（账号登录态失效）仍立即清空旧缓存并 abort 在途请求；
 *  - v2 返回 403（会话无权访问）而设备目录挂起时，立即失效旧缓存并 abort；
 *  - 不与 v1 并发；仅在旧版服务端（v2 404）或 v2 空且存在仅支持 v1 设备时顺序回退 v1；
 *  - 注销、账号/会话切换当帧同步清空可见标签，旧 refresh 闭包与迟到旧响应彻底拒绝，SSE 事件实时收敛。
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
  user_id: 'u1',
  server_base_url: 'https://flops.test/',
  access_token: 'tok-1',
};

let mockStreamConnected = true;

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSessionValue }),
}));

jest.mock('../src/context/ConversationContext', () => ({
  useConversationsStatus: () => ({ streamConnected: mockStreamConnected }),
}));

import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { CobrowserApiError } from '../src/api';
import { useCobrowserTabs, type UseCobrowserTabsResult } from '../src/hooks/useCobrowserTabs';
import {
  notifyCobrowserSharedSelection,
  notifyCobrowserSharedTabsChanged,
} from '../src/utils/cobrowserBus';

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

const OWNED_V2_DEVICE = {
  device_id: 'dev-mac',
  device_name: 'MacBook Pro',
  online: true,
  shared: false,
  capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
};

const OWNED_LEGACY_DEVICE = {
  device_id: 'dev-old',
  device_name: 'Old Mac',
  online: true,
  shared: false,
  capabilities: ['executor.browser'],
};

describe('useCobrowserTabs: 独立并发结算、fail-closed 与协议回退', () => {
  let latest: UseCobrowserTabsResult;

  function Harness({
    conversationId,
    enabled = true,
  }: {
    conversationId: string | null;
    enabled?: boolean;
  }) {
    latest = useCobrowserTabs({ conversationId, enabled });
    return null;
  }

  beforeEach(() => {
    mockGetDevices.mockReset();
    mockGetSharedTabs.mockReset();
    mockGetWindows.mockReset();
    mockSessionValue = {
      user_id: 'u1',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-1',
    };
    mockStreamConnected = true;
  });

  test('设备目录 403/500 或挂起时不阻塞本会话标签直接加载（含桌面退出/共享/无来源标签），但目录 401 立即触发登录失效', async () => {
    // 1) 设备目录返回 500，但 v2 正常返回来自已退出/离线、共享、无来源设备及合法标签：全部立即加载
    mockGetDevices.mockRejectedValueOnce(
      new CobrowserApiError('Device catalog down', { status: 500, code: 'http_error' }),
    );
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't-offline',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/offline',
          title: 'Offline Desktop Tab',
          instances: [{ device_id: 'dev-exited' }],
        },
        {
          shared_tab_id: 't-shared',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/shared',
          title: 'Shared Device Tab',
          instances: [{ device_id: 'mac-b@shared:owner_u2' }],
        },
        {
          shared_tab_id: 't-no-source',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/no-source',
          title: 'Missing Source Tab',
          instances: [],
        },
      ],
      shared_selection: { shared_tab_id: 't-offline', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();

    expect(latest.tabKeys).toEqual(['shared:t-offline', 'shared:t-shared', 'shared:t-no-source']);
    expect(latest.error).toBeNull();
    expect(latest.forbiddenError).toBeNull();
    expect(latest.authExpired).toBe(false);
    expect(mockGetWindows).not.toHaveBeenCalled();

    // 2) 设备目录返回 403 且 v2 仍挂起时，不清空现有标签也不报错；待 v2 返回后正常更新
    const dev403Deferred = createDeferred<unknown>();
    const v2NextDeferred = createDeferred<unknown>();
    mockGetDevices.mockImplementationOnce(() => dev403Deferred.promise);
    mockGetSharedTabs.mockImplementationOnce(() => v2NextDeferred.promise);
    act(() => {
      latest.refresh({ silent: true });
    });
    dev403Deferred.reject(new CobrowserApiError('Devices Forbidden', { status: 403, code: 'forbidden' }));
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t-offline', 'shared:t-shared', 'shared:t-no-source']);
    expect(latest.forbiddenError).toBeNull();

    v2NextDeferred.resolve({
      shared_tabs: [
        {
          shared_tab_id: 't-offline',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/v2-still-works',
          title: 'Still Works',
          instances: [],
        },
      ],
      shared_selection: { shared_tab_id: 't-offline', revision: 2 },
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t-offline']?.urlInfo.loadUrl).toBe(
      'https://docs.example.com/v2-still-works',
    );

    // 3) 设备目录返回 401（账号 token 失效）而 v2 永不结束时，必须立即清空旧缓存并 abort 在途 v2 请求
    const dev401Deferred = createDeferred<unknown>();
    const v2HungDeferred = createDeferred<unknown>();
    let capturedV2Signal: AbortSignal | undefined;
    mockGetDevices.mockImplementationOnce(() => dev401Deferred.promise);
    mockGetSharedTabs.mockImplementationOnce((_s: unknown, _cid: unknown, opts?: { signal?: AbortSignal }) => {
      capturedV2Signal = opts?.signal;
      return v2HungDeferred.promise;
    });

    act(() => {
      latest.refresh({ silent: true });
    });
    dev401Deferred.reject(new CobrowserApiError('Unauthorized', { status: 401, code: 'unauthorized' }));
    await flushMicrotasks();

    expect(latest.tabs).toEqual([]);
    expect(latest.tabKeys).toEqual([]);
    expect(latest.authExpired).toBe(true);
    expect(capturedV2Signal?.aborted).toBe(true);

    // 晚到的 v2 响应绝不可复活已失效会话数据
    v2HungDeferred.resolve({
      shared_tabs: [
        {
          shared_tab_id: 't-offline',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/zombie',
          title: 'Zombie',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
    });
    await flushMicrotasks();
    expect(latest.tabs).toEqual([]);

    await act(async () => {
      tree.unmount();
    });
  });

  test('桌面退出导致设备目录移除原设备而同轮 v2 挂起或 503 时，仅刷新离线元数据、不隐藏已有标签', async () => {
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/a',
          title: 'Doc A',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t1']);
    expect(latest.tabByKey['shared:t1']?.hasOnlineDevice).toBe(true);

    // 桌面退出后目录先返回空列表，v2 挂起随后 503
    const devDeferred = createDeferred<{ devices: unknown[] }>();
    const v2Deferred = createDeferred<unknown>();
    mockGetDevices.mockImplementationOnce(() => devDeferred.promise);
    mockGetSharedTabs.mockImplementationOnce(() => v2Deferred.promise);

    act(() => {
      latest.refresh({ silent: true });
    });

    devDeferred.resolve({ devices: [] });
    await flushMicrotasks();
    // 已有标签仍保留，仅元数据更新为未在线
    expect(latest.tabKeys).toEqual(['shared:t1']);
    expect(latest.tabByKey['shared:t1']?.hasOnlineDevice).toBe(false);

    v2Deferred.reject(new CobrowserApiError('Service Unavailable', { status: 503, code: 'http_error' }));
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t1']);
    expect(latest.error).toContain('Service Unavailable');

    await act(async () => {
      tree.unmount();
    });
  });

  test('v2 先返回 403 而目录挂起时，立即失效旧缓存并 abort 目录请求', async () => {
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/a',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t1']);

    const devDeferred = createDeferred<unknown>();
    const v2Deferred = createDeferred<unknown>();
    let capturedDevSignal: AbortSignal | undefined;
    mockGetDevices.mockImplementationOnce((_s: unknown, opts?: { signal?: AbortSignal }) => {
      capturedDevSignal = opts?.signal;
      return devDeferred.promise;
    });
    mockGetSharedTabs.mockImplementationOnce(() => v2Deferred.promise);

    act(() => {
      latest.refresh({ silent: true });
    });

    v2Deferred.reject(new CobrowserApiError('No permission', { status: 403, code: 'forbidden' }));
    await flushMicrotasks();

    expect(latest.tabs).toEqual([]);
    expect(latest.forbiddenError).toContain('No permission');
    expect(capturedDevSignal?.aborted).toBe(true);

    await act(async () => {
      tree.unmount();
    });
  });

  test('v2 空且存在仅 v1 自有设备时顺序回退 v1（绝不与 v2 并发）', async () => {
    const devDeferred = createDeferred<{ devices: unknown[] }>();
    const v2Deferred = createDeferred<{ shared_tabs: unknown[] }>();
    mockGetDevices.mockImplementationOnce(() => devDeferred.promise);
    mockGetSharedTabs.mockImplementationOnce(() => v2Deferred.promise);
    mockGetWindows.mockResolvedValueOnce({
      windows: [
        {
          window_id: 'dev-old:w1',
          executor_id: 'dev-old',
          owner_conversation_id: 'conv-legacy',
          url: 'https://legacy.example.com',
          title: 'Legacy Page',
        },
      ],
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-legacy" />);
    });
    expect(mockGetWindows).not.toHaveBeenCalled();

    devDeferred.resolve({ devices: [OWNED_LEGACY_DEVICE] });
    await flushMicrotasks();
    expect(mockGetWindows).not.toHaveBeenCalled();

    v2Deferred.resolve({ shared_tabs: [] });
    await flushMicrotasks();
    expect(mockGetWindows).toHaveBeenCalledTimes(1);
    expect(latest.tabKeys).toEqual(['legacy:dev-old:w1']);

    await act(async () => {
      tree.unmount();
    });
  });

  test('账号 / 会话切换同步清空可见态，SSE 事件实时推进 selection 与增量刷新', async () => {
    jest.useFakeTimers();
    try {
      mockGetDevices.mockResolvedValue({ devices: [OWNED_V2_DEVICE] });
      mockGetSharedTabs.mockResolvedValueOnce({
        shared_tabs: [
          {
            shared_tab_id: 't1',
            conversation_id: 'conv-1',
            canonical_url: 'https://a.example.com',
            title: 'A',
            instances: [{ device_id: 'dev-mac' }],
          },
          {
            shared_tab_id: 't2',
            conversation_id: 'conv-1',
            canonical_url: 'https://b.example.com',
            title: 'B',
            instances: [{ device_id: 'dev-mac' }],
          },
        ],
        shared_selection: { shared_tab_id: 't1', revision: 1 },
      });

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<Harness conversationId="conv-1" />);
      });
      await flushMicrotasks();
      expect(latest.remoteSelectedKey).toBe('shared:t1');

      // SSE 推进远端激活标签
      act(() => {
        notifyCobrowserSharedSelection({
          conversationId: 'conv-1',
          sharedTabId: 't2',
          revision: 2,
        });
      });
      expect(latest.remoteSelectedKey).toBe('shared:t2');

      // SSE 通知标签变更，经 120ms 防抖静默刷新
      mockGetSharedTabs.mockResolvedValueOnce({
        shared_tabs: [
          {
            shared_tab_id: 't2',
            conversation_id: 'conv-1',
            canonical_url: 'https://b.example.com',
            title: 'B',
            instances: [],
          },
        ],
        shared_selection: { shared_tab_id: 't2', revision: 2 },
      });
      act(() => {
        notifyCobrowserSharedTabsChanged('conv-1');
      });
      act(() => {
        jest.advanceTimersByTime(150);
      });
      await flushMicrotasks();
      expect(latest.tabKeys).toEqual(['shared:t2']);
      expect(latest.tabByKey['shared:t2']?.provenance).toBe('shared_tab');
      expect(latest.tabByKey['shared:t2']?.devices).toEqual([]);

      // 注销（session=null）：当帧立即清零且无标签残留
      mockSessionValue = null;
      await act(async () => {
        tree.update(<Harness conversationId="conv-1" />);
      });
      expect(latest.hasSession).toBe(false);
      expect(latest.tabs).toEqual([]);
      expect(latest.tabKeys).toEqual([]);

      // 切换账号：挂起新请求，但可见态必须当帧立即清零
      const nextDev = createDeferred<unknown>();
      const nextV2 = createDeferred<unknown>();
      mockGetDevices.mockImplementationOnce(() => nextDev.promise);
      mockGetSharedTabs.mockImplementationOnce(() => nextV2.promise);
      mockSessionValue = {
        user_id: 'u2',
        server_base_url: 'https://flops.test/',
        access_token: 'tok-2',
      };
      await act(async () => {
        tree.update(<Harness conversationId="conv-1" />);
      });
      expect(latest.tabs).toEqual([]);
      expect(latest.tabKeys).toEqual([]);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('旧会话/旧账号（含 A→B→A 切回）refresh 闭包绝不发起请求；无视 abort 的延迟旧响应绝不污染当前会话', async () => {
    // 1) 账号 A + conv-1 加载成功，捕获旧 refresh 闭包
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://acc-a-conv1.example.com/',
          title: 'A Conv1',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe('https://acc-a-conv1.example.com/');

    const staleRefreshConv1 = latest.refresh;

    // 发起一轮延迟请求（模拟底层 fetch 无视 AbortSignal 仍迟到 resolve）
    const delayedDevA1 = createDeferred<{ devices: unknown[] }>();
    const delayedV2A1 = createDeferred<{ shared_tabs: unknown[]; shared_selection: unknown }>();
    mockGetDevices.mockImplementationOnce(() => delayedDevA1.promise);
    mockGetSharedTabs.mockImplementationOnce(() => delayedV2A1.promise);
    act(() => {
      latest.refresh({ silent: true });
    });

    // 2) 切到 conv-2（同账号 A，且服务端返回相同 tabId 't1'）
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-2',
          canonical_url: 'https://acc-a-conv2.example.com/',
          title: 'A Conv2',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });
    await act(async () => {
      tree.update(<Harness conversationId="conv-2" />);
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe('https://acc-a-conv2.example.com/');

    // 重放 conv-1 的旧 refresh 闭包：绝不可发任何网络请求！
    const devCallsBefore = mockGetDevices.mock.calls.length;
    const v2CallsBefore = mockGetSharedTabs.mock.calls.length;
    act(() => {
      staleRefreshConv1();
    });
    await flushMicrotasks();
    expect(mockGetDevices.mock.calls.length).toBe(devCallsBefore);
    expect(mockGetSharedTabs.mock.calls.length).toBe(v2CallsBefore);
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe('https://acc-a-conv2.example.com/');

    // 3) 账号 A → B → A（回到 conv-1）：世代已推进，旧 conv-1/A 闭包与无视 abort 的旧响应必须全部被拒绝
    mockSessionValue = {
      user_id: 'u2',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-2',
    };
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://acc-b-conv1.example.com/',
          title: 'B Conv1',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });
    await act(async () => {
      tree.update(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe('https://acc-b-conv1.example.com/');

    mockSessionValue = {
      user_id: 'u1',
      server_base_url: 'https://flops.test/',
      access_token: 'tok-1',
    };
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://acc-a-returned-v2.example.com/',
          title: 'A Returned V2',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 2 },
    });
    await act(async () => {
      tree.update(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe(
      'https://acc-a-returned-v2.example.com/',
    );

    // 即使回到了账号 A + conv-1，旧世代的 staleRefreshConv1 仍必须被拒绝且不发请求
    const devCallsAfterReturn = mockGetDevices.mock.calls.length;
    const v2CallsAfterReturn = mockGetSharedTabs.mock.calls.length;
    act(() => {
      staleRefreshConv1();
    });
    await flushMicrotasks();
    expect(mockGetDevices.mock.calls.length).toBe(devCallsAfterReturn);
    expect(mockGetSharedTabs.mock.calls.length).toBe(v2CallsAfterReturn);

    // 无视 AbortSignal 的延迟旧响应落地：绝不可把 acc-a-returned-v2 覆盖回旧 URL！
    delayedDevA1.resolve({ devices: [OWNED_V2_DEVICE] });
    delayedV2A1.resolve({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://stale-old-epoch.example.com/',
          title: 'Stale Old Epoch',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 99 },
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe(
      'https://acc-a-returned-v2.example.com/',
    );

    // 最新 refresh 回调正常工作
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://acc-a-fresh-v3.example.com/',
          title: 'A Fresh V3',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 3 },
    });
    act(() => {
      latest.refresh();
    });
    await flushMicrotasks();
    expect(latest.tabByKey['shared:t1']?.urlInfo.loadUrl).toBe(
      'https://acc-a-fresh-v3.example.com/',
    );

    await act(async () => {
      tree.unmount();
    });
  });

  test('真实后端 token 失效（设备目录先返回 403 Invalid access token 而 v2 挂起）立即清空并标记 authExpired；对话已删（v2 返回 404 Conversation not found）立即清态且不误回退 v1', async () => {
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/live',
          title: 'Live',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 1 },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<Harness conversationId="conv-1" />);
    });
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t1']);

    // 1) 对话被删除后 v2 返回 404 Conversation not found：立即清空旧缓存、不误回退 v1
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockRejectedValueOnce(
      new CobrowserApiError('当前对话不存在或已被删除', {
        status: 404,
        code: 'conversation_not_found',
        detail: 'Conversation not found',
      }),
    );
    act(() => {
      latest.refresh({ silent: true });
    });
    await flushMicrotasks();
    expect(latest.tabs).toEqual([]);
    expect(latest.tabKeys).toEqual([]);
    expect(latest.error).toContain('不存在或已被删除');
    expect(mockGetWindows).not.toHaveBeenCalled();

    // 恢复会话标签
    mockGetDevices.mockResolvedValueOnce({ devices: [OWNED_V2_DEVICE] });
    mockGetSharedTabs.mockResolvedValueOnce({
      shared_tabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/live2',
          title: 'Live 2',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      shared_selection: { shared_tab_id: 't1', revision: 2 },
    });
    act(() => {
      latest.refresh({ silent: true });
    });
    await flushMicrotasks();
    expect(latest.tabKeys).toEqual(['shared:t1']);

    // 2) 真实后端 get_current_user_id 在 token 撤销后返回 403 {"detail":"Invalid access token"}：
    //    即使先由 /api/local_executor/devices 返回而 v2 挂起，也必须立即清空并 abort v2
    const devInvalidTok = createDeferred<unknown>();
    const v2Hung = createDeferred<unknown>();
    let capturedV2Signal: AbortSignal | undefined;
    mockGetDevices.mockImplementationOnce(() => devInvalidTok.promise);
    mockGetSharedTabs.mockImplementationOnce((_s: unknown, _cid: unknown, opts?: { signal?: AbortSignal }) => {
      capturedV2Signal = opts?.signal;
      return v2Hung.promise;
    });
    act(() => {
      latest.refresh({ silent: true });
    });
    devInvalidTok.reject(
      new CobrowserApiError('无权访问该执行端 (403)', {
        status: 403,
        code: 'forbidden',
        detail: 'Invalid access token',
      }),
    );
    await flushMicrotasks();
    expect(latest.tabs).toEqual([]);
    expect(latest.authExpired).toBe(true);
    expect(capturedV2Signal?.aborted).toBe(true);

    await act(async () => {
      tree.unmount();
    });
  });
});
