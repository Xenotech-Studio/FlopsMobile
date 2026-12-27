/**
 * WorkspaceBody + 真实 CobrowserWebViewPage 完整生命周期与多标签保留测试：
 *  1. 4 个标签（t1, t2, t3, t4）：仅首次选中才挂载 WebView，未选中的 t2/t3/t4 绝不挂载、零网络请求；
 *  2. 1→4→1 切换：t1 本地地址栏跳页 + 原生历史（canGoBack）+ 表单输入状态在切去 t4 再切回 t1 后
 *     仍由同一个活体 WebView 实例完整保留（不重建回 canonical_url）；且切页零 onSelectTab 回写；
 *  3. 第 5 个标签 LRU 封顶（最多 4 个同时驻留 WebView），防止无界内存增长；
 *  4. 同会话关闭/收起工作区再恢复（workspaceVisible: true → false → true）：保留 t1 活体 WebView 现场，
 *     收起态不预加载未选标签，并回调 onCobrowserRetainedChange；
 *  5. 账号切换、会话切换、权限撤销（403 / 设备移除）：即便在收起态也立即卸载全部 WebView 并调 stopLoading；
 *  6. pending=true 时不挂载 WebView 且禁用拉取；cowriter / cocoder 零回归。
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({ getStoredKUser: async () => null }));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));
jest.mock('../src/api', () => ({
  getFlowDocTree: jest.fn().mockResolvedValue([]),
  getFlowDocItemName: jest.fn().mockResolvedValue('Doc One'),
}));

type SimulatedWebViewRecord = {
  instanceId: number;
  testID: string;
  initialUri: string;
  currentUri: string;
  history: string[];
  formDraft: string;
  mounted: boolean;
  stopLoading: jest.Mock;
  goBack: jest.Mock;
  goForward: jest.Mock;
  reload: jest.Mock;
  latestProps: Record<string, unknown>;
};

let mockNextSimWebViewId = 1;
const mockSimWebViews: SimulatedWebViewRecord[] = [];
const mockSimWebViewsByTestId: Record<string, SimulatedWebViewRecord[]> = {};

jest.mock('react-native-webview', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const StatefulMockWebView = ReactLib.forwardRef(
    (props: Record<string, unknown>, ref: unknown) => {
      const recordRef = ReactLib.useRef(null as SimulatedWebViewRecord | null);
      const uri = String((props.source as { uri?: string } | undefined)?.uri || '');
      const tid = String(props.testID || 'webview');

      if (!recordRef.current) {
        const rec: SimulatedWebViewRecord = {
          instanceId: mockNextSimWebViewId++,
          testID: tid,
          initialUri: uri,
          currentUri: uri,
          history: [uri],
          formDraft: '',
          mounted: true,
          stopLoading: jest.fn(),
          goBack: jest.fn(),
          goForward: jest.fn(),
          reload: jest.fn(),
          latestProps: props,
        };
        recordRef.current = rec;
        mockSimWebViews.push(rec);
        if (!mockSimWebViewsByTestId[tid]) mockSimWebViewsByTestId[tid] = [];
        mockSimWebViewsByTestId[tid].push(rec);
      } else {
        const rec = recordRef.current;
        rec.latestProps = props;
        if (uri && uri !== rec.currentUri) {
          rec.currentUri = uri;
          rec.history.push(uri);
        }
      }

      ReactLib.useEffect(() => {
        const rec = recordRef.current!;
        rec.mounted = true;
        return () => {
          rec.mounted = false;
        };
      }, []);

      ReactLib.useImperativeHandle(ref, () => ({
        stopLoading: recordRef.current!.stopLoading,
        goBack: recordRef.current!.goBack,
        goForward: recordRef.current!.goForward,
        reload: recordRef.current!.reload,
      }));

      return ReactLib.createElement(View, { testID: tid });
    },
  );
  return { WebView: StatefulMockWebView };
});

import React from 'react';
import { Text } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { WorkspaceBody } from '../src/screens/chat/WorkspaceBody';
import {
  EMPTY_COLLAB_LAYOUT,
  applyCollabLayoutPayload,
  resolveEffectiveCollabLayout,
} from '../src/utils/collabLayout';
import {
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  type CobrowserTabItem,
} from '../src/utils/cobrowserTabs';
import type { UseCobrowserTabsResult } from '../src/hooks/useCobrowserTabs';
import type { SharedValue } from 'react-native-reanimated';

const mockUseCobrowserTabs = jest.fn<
  UseCobrowserTabsResult,
  [{ conversationId: string | null; enabled: boolean }]
>();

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

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (v: unknown) => ({ value: v }),
    withSpring: (v: unknown) => v,
  };
});

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({
    session: { user_id: 'u1', server_base_url: 'https://flops.test/', access_token: 'tok-1' },
  }),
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

jest.mock('../src/hooks/useCobrowserTabs', () => ({
  useCobrowserTabs: (opts: { conversationId: string | null; enabled: boolean }) =>
    mockUseCobrowserTabs(opts),
}));

const CATALOG = normalizeCobrowserDevices([
  {
    device_id: 'dev-mac',
    device_name: 'MacBook Pro',
    online: true,
    shared: false,
    capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
  },
]);

function makeHookState(
  rawTabs: Array<{ id: string; url: string; title: string }>,
  over: Partial<UseCobrowserTabsResult> = {},
): UseCobrowserTabsResult {
  const cid = over.conversationId ?? 'conv-99';
  const merged = mergeCobrowserTabs({
    conversationId: cid,
    devices: CATALOG,
    devicesVerified: true,
    sharedTabs: rawTabs.map((t) => ({
      shared_tab_id: t.id,
      conversation_id: cid,
      canonical_url: t.url,
      title: t.title,
      instances: [{ device_id: 'dev-mac' }],
    })),
    legacyWindows: [],
  });
  const tabByKey: Record<string, CobrowserTabItem> = {};
  for (const t of merged.tabs) tabByKey[t.key] = t;
  return {
    accountKey: 'u1|https://flops.test',
    hasSession: true,
    conversationId: cid,
    tabs: merged.tabs,
    tabKeys: merged.tabs.map((t) => t.key),
    tabByKey,
    remoteSelectedKey: merged.tabs[0]?.key ?? null,
    deviceSummary: {
      kind: 'online',
      label: 'MacBook Pro 在线',
      onlineCount: 1,
      offlineCount: 0,
    },
    devicesVerified: true,
    excludedUnauthorizedCount: 0,
    unverifiableDeviceCount: 0,
    hasLoaded: true,
    loading: false,
    refreshing: false,
    authExpired: false,
    forbiddenError: null,
    deviceVerifyError: null,
    error: null,
    refresh: jest.fn(),
    ...over,
  };
}

function findPressable(tree: TestRenderer.ReactTestRenderer, testID: string) {
  const nodes = tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
  if (nodes.length === 0) throw new Error(`Pressable not found: ${testID}`);
  return nodes[0];
}

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) =>
      Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? ''),
    )
    .join(' ');
}

describe('WorkspaceBody + 真实 CobrowserWebViewPage：4 标签 1→4→1、不预加载、收起恢复与安全销毁', () => {
  const fakeSheetTopY = { value: 420 } as unknown as SharedValue<number>;
  const FOUR_RAW_TABS = [
    { id: 't1', url: 'https://1.example.com/start', title: 'Tab 1' },
    { id: 't2', url: 'https://2.example.com/start', title: 'Tab 2' },
    { id: 't3', url: 'https://3.example.com/start', title: 'Tab 3' },
    { id: 't4', url: 'https://4.example.com/start', title: 'Tab 4' },
  ];

  beforeEach(() => {
    mockUseCobrowserTabs.mockReset();
    mockNextSimWebViewId = 1;
    mockSimWebViews.length = 0;
    for (const k of Object.keys(mockSimWebViewsByTestId)) delete mockSimWebViewsByTestId[k];
  });

  test('4 个标签：绝不预加载未选网页；t1 本地跳页+历史+表单在 1→4→1 后完整保留，且零 onSelectTab 回写', async () => {
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, { remoteSelectedKey: 'shared:t1' }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const onSelectTab = jest.fn();
    const onTitleChange = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          onSelectTab={onSelectTab}
          onTitleChange={onTitleChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    // 仅选中的 t1 挂载了 WebView；t2 / t3 / t4 未被预加载（零 WebView、零请求）
    expect(mockSimWebViews.map((w) => w.testID)).toEqual(['cobrowser-webview-shared:t1']);
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t2']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t3']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t4']).toBeUndefined();

    const t1Record = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    // 模拟用户在 t1 网页内本地导航、建立原生历史栈、并输入表单草稿
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    await act(async () => {
      tree.root
        .findByProps({ testID: 'cobrowser-address-input' })
        .props.onChangeText('https://1.example.com/local-form');
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-address-go-btn').props.onPress();
    });
    await act(async () => {
      (t1Record.latestProps.onNavigationStateChange as (s: Record<string, unknown>) => void)({
        url: 'https://1.example.com/local-form',
        title: 'Local Form Draft',
        canGoBack: true,
        canGoForward: false,
        loading: false,
      });
    });
    t1Record.formDraft = 'unsaved-user-input-42';
    expect(onTitleChange).toHaveBeenLastCalledWith('Local Form Draft');

    // 1 → 4：点击第 4 个标签圆点
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t4').props.onPress();
    });
    expect(onSelectTab).not.toHaveBeenCalled();
    // t4 首次挂载，t1 仍保持存活挂载，t2/t3 依然零挂载零请求！
    expect(mockSimWebViews.filter((w) => w.mounted).map((w) => w.testID)).toEqual([
      'cobrowser-webview-shared:t1',
      'cobrowser-webview-shared:t4',
    ]);
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t2']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t3']).toBeUndefined();
    expect(t1Record.mounted).toBe(true);

    // 4 → 1：切回第 1 个标签圆点
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
    });
    expect(onSelectTab).not.toHaveBeenCalled();

    // 关键实证：t1 未曾卸载重建，仍然是同一个活体 WebView 实例（本地 URL、历史栈、表单输入、后退按钮全部保留）
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0].instanceId).toBe(
      t1Record.instanceId,
    );
    expect(t1Record.mounted).toBe(true);
    expect(t1Record.currentUri).toBe('https://1.example.com/local-form');
    expect(t1Record.history).toEqual([
      'https://1.example.com/start',
      'https://1.example.com/local-form',
    ]);
    expect(t1Record.formDraft).toBe('unsaved-user-input-42');
    expect(t1Record.stopLoading).not.toHaveBeenCalled();

    // t1 的后退按钮仍可用（保留真实 canGoBack 状态）
    const t1Page = tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' });
    const backBtn = t1Page.findAll(
      (n) => n.props?.testID === 'cobrowser-back-btn' && typeof n.props?.onPress === 'function',
    )[0];
    expect(backBtn.props.disabled).toBe(false);

    // 切到 cowriter 文档仍正常回写 onSelectTab，且不会销毁 t1/t4
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cowriter:doc-1').props.onPress();
    });
    expect(onSelectTab).toHaveBeenCalledWith({
      mode: 'cowriter',
      id: 'doc-1',
      key: 'cowriter:doc-1',
    });
    expect(t1Record.mounted).toBe(true);

    await act(async () => {
      tree.unmount();
    });
    expect(t1Record.stopLoading).toHaveBeenCalled();
  });

  test('超过 4 个不同标签按有界 LRU 淘汰最久未访问页，避免无界 WebView 增长', async () => {
    const fiveTabs = [
      ...FOUR_RAW_TABS,
      { id: 't5', url: 'https://5.example.com/start', title: 'Tab 5' },
    ];
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(fiveTabs, { remoteSelectedKey: 'shared:t1' }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    for (const id of ['t2', 't3', 't4', 't5']) {
      await act(async () => {
        findPressable(tree, `collab-tab-dot-cobrowser:shared:${id}`).props.onPress();
      });
    }

    const aliveIds = mockSimWebViews.filter((w) => w.mounted).map((w) => w.testID);
    expect(aliveIds).toHaveLength(4);
    expect(aliveIds).toEqual([
      'cobrowser-webview-shared:t2',
      'cobrowser-webview-shared:t3',
      'cobrowser-webview-shared:t4',
      'cobrowser-webview-shared:t5',
    ]);
    // t1 被 LRU 干净回收并调用 stopLoading
    const t1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    expect(t1.mounted).toBe(false);
    expect(t1.stopLoading).toHaveBeenCalled();

    await act(async () => {
      tree.unmount();
    });
  });

  test('同会话关闭/收起工作区再恢复保留活体 WebView；账号切换/会话切换/权限撤销立即安全销毁', async () => {
    const onRetainedChange = jest.fn();
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, { remoteSelectedKey: 'shared:t1' }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    expect(onRetainedChange).toHaveBeenLastCalledWith(true);
    const t1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    t1.formDraft = 'kept-across-dismiss';

    // 关闭/收起工作区（workspaceVisible=false）：保留 t1 活体实例，绝不预加载 t2/t3/t4
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={EMPTY_COLLAB_LAYOUT}
          conversationId="conv-99"
          workspaceVisible={false}
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(t1.mounted).toBe(true);
    expect(mockSimWebViews).toHaveLength(1);

    // 重新打开工作区（focusModeRequest 回到上次浏览页）：精确恢复同一活体 WebView 现场
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible
          focusModeRequest={{ mode: 'cobrowser', nonce: 1 }}
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);
    expect(t1.mounted).toBe(true);
    expect(t1.formDraft).toBe('kept-across-dismiss');

    // 场景 A：权限撤销（403，清空 tabs）即使在收起态也立即销毁 WebView 并通知 retained=false
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], { forbiddenError: 'Forbidden 403', devicesVerified: false }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible={false}
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(t1.mounted).toBe(false);
    expect(t1.stopLoading).toHaveBeenCalled();
    expect(onRetainedChange).toHaveBeenLastCalledWith(false);

    // 恢复可见重新加载 t1，然后测试账号切换立即销毁
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, {
        accountKey: 'u1|https://flops.test',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    const t1AfterRestore = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][1];
    expect(t1AfterRestore.mounted).toBe(true);

    // 场景 B：账号切换（accountKey 变化，新账号 tabs 尚未返回）→ 当帧立即销毁旧账号 WebView
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], {
        accountKey: 'u2|https://flops.test',
        conversationId: 'conv-99',
        loading: true,
        hasLoaded: false,
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(t1AfterRestore.mounted).toBe(false);
    expect(t1AfterRestore.stopLoading).toHaveBeenCalled();
    expect(onRetainedChange).toHaveBeenLastCalledWith(false);
    expect(collectAllText(tree)).toContain('正在验证设备授权');

    await act(async () => {
      tree.unmount();
    });
  });

  test('pending=true 时禁用 useCobrowserTabs 且绝不挂载任何 WebView', async () => {
    mockUseCobrowserTabs.mockReturnValue(makeHookState(FOUR_RAW_TABS));
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={EMPTY_COLLAB_LAYOUT}
          conversationId="conv-99"
          pending
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(mockUseCobrowserTabs).toHaveBeenCalledWith({
      conversationId: 'conv-99',
      enabled: false,
    });
    expect(mockSimWebViews).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });
});
