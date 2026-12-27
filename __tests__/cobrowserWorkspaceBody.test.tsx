/**
 * WorkspaceBody 上下分屏 / 横屏分栏 & 多标签 CoBrowser 走马灯集成回归测试：
 *  - 对话中的每个真实 CoBrowser 标签页在底部走马灯中各自占一个独立圆点，与文档/项目标签同构；
 *  - 点击不同浏览器标签圆点直接在上区切换对应应用内 WebView 页面，且绝不调用 onSelectTab 回写服务端；
 *  - 网页实时标题更新自动同步到底部胶囊与 onTitleChange；
 *  - 纯聊天本地入口（focusModeRequest）直接落焦远端激活的浏览器标签页，零回写；
 *  - 走马灯 ±1 窗口限制同时挂载的活跃 WebView 数量（避免多标签内存膨胀）；
 *  - 授权失效/清空时立即卸载全部 WebView 并切回 CobrowserStatusPage；
 *  - pending=true 时不挂载任何 WebView，也不触发 CoBrowser 拉取；cocoder / cowriter 保持零回归。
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

const mockUseCobrowserTabs = jest.fn<UseCobrowserTabsResult, [{ conversationId: string | null; enabled: boolean }]>();
const mockWebViewPage = jest.fn();
const mockStatusPage = jest.fn();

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

jest.mock('../src/screens/chat/CobrowserWebViewPage', () => ({
  CobrowserWebViewPage: (props: Record<string, unknown>) => {
    mockWebViewPage(props);
    const ReactLib = require('react');
    const { Text: RNText } = require('react-native');
    const tab = props.tab as CobrowserTabItem;
    return ReactLib.createElement(
      RNText,
      { testID: `mock-webview-page-${tab.key}` },
      `WEBVIEW:${tab.key}:${tab.title}`,
    );
  },
  CobrowserStatusPage: (props: Record<string, unknown>) => {
    mockStatusPage(props);
    const ReactLib = require('react');
    const { Text: RNText } = require('react-native');
    return ReactLib.createElement(RNText, { testID: 'mock-cobrowser-status-page' }, 'COBROWSER_STATUS_PAGE');
  },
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
  const merged = mergeCobrowserTabs({
    conversationId: 'conv-99',
    devices: CATALOG,
    devicesVerified: true,
    sharedTabs: rawTabs.map((t) => ({
      shared_tab_id: t.id,
      conversation_id: 'conv-99',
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
    conversationId: 'conv-99',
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

function collectAllText(tree: TestRenderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join(' ');
}

function findPressable(tree: TestRenderer.ReactTestRenderer, testID: string) {
  const nodes = tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
  if (nodes.length === 0) throw new Error(`Pressable not found: ${testID}`);
  return nodes[0];
}

describe('WorkspaceBody multi-tab in-app CoBrowser carousel integration', () => {
  const fakeSheetTopY = { value: 420 } as unknown as SharedValue<number>;

  beforeEach(() => {
    mockUseCobrowserTabs.mockReset();
    mockWebViewPage.mockClear();
    mockStatusPage.mockClear();
  });

  test('2 个真实 CoBrowser 标签各自作为底部走马灯独立点点，点击圆点直接切换网页且零 onSelectTab 回写', async () => {
    const hookState = makeHookState(
      [
        { id: 't1', url: 'https://github.com/flow/flops', title: 'Flops Repo' },
        { id: 't2', url: 'https://reactnative.dev/docs', title: 'RN Docs' },
      ],
      { remoteSelectedKey: 'shared:t1' },
    );
    mockUseCobrowserTabs.mockReturnValue(hookState);

    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const onTitleChange = jest.fn();
    const onSelectTab = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          useDocumentPageWidth
          onTitleChange={onTitleChange}
          onSelectTab={onSelectTab}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    // 当前聚焦在第一个浏览器标签页（胶囊显示其标题），第二个浏览器标签页是独立圆点
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t1' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'collab-tab-dot-cobrowser:shared:t2' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'collab-tab-dot-cowriter:doc-1' }).length).toBeGreaterThan(0);
    expect(onTitleChange).toHaveBeenLastCalledWith('Flops Repo');
    expect(mockStatusPage).not.toHaveBeenCalled();

    // 点击第二个浏览器圆点 → 切换到 RN Docs，绝不回写 onSelectTab
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t2' }).length).toBeGreaterThan(0);
    expect(onTitleChange).toHaveBeenLastCalledWith('RN Docs');
    expect(onSelectTab).not.toHaveBeenCalled();

    // 网页实时标题回调更新当前胶囊与 header 标题
    const t2Call = [...mockWebViewPage.mock.calls]
      .reverse()
      .find((c) => (c[0].tab as CobrowserTabItem).key === 'shared:t2');
    expect(t2Call).toBeTruthy();
    expect(t2Call![0].isFocused).toBe(true);
    expect(t2Call![0].topInset).toBe(84);
    expect(t2Call![0].viewportBottomInset).toBeGreaterThan(310);

    await act(async () => {
      (t2Call![0].onLiveTitleChange as (k: string, t: string) => void)('shared:t2', 'React Native Guide');
    });
    expect(onTitleChange).toHaveBeenLastCalledWith('React Native Guide');

    // 点击 cowriter 文档圆点 → 仍正常回调 onSelectTab（不破坏文档协同）
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cowriter:doc-1').props.onPress();
    });
    expect(onSelectTab).toHaveBeenCalledWith({ mode: 'cowriter', id: 'doc-1', key: 'cowriter:doc-1' });

    await act(async () => {
      tree.unmount();
    });
  });

  test('多标签 ±1 窗口限制同时挂载的 WebView 数量，避免多网页同时常驻内存', async () => {
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(
        [
          { id: 't1', url: 'https://1.example.com', title: 'Tab 1' },
          { id: 't2', url: 'https://2.example.com', title: 'Tab 2' },
          { id: 't3', url: 'https://3.example.com', title: 'Tab 3' },
          { id: 't4', url: 'https://4.example.com', title: 'Tab 4' },
        ],
        { remoteSelectedKey: 'shared:t1' },
      ),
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

    // tabs 序列为 [cocoder:, shared:t1(selected), shared:t2, shared:t3, shared:t4]
    // 仅 ±1 邻页挂载：t1 与 t2 挂载，t3 与 t4 未挂载
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t1' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t2' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t3' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t4' })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('已有 cowriter 文档时，经 focusModeRequest 直接切到远端激活的浏览器标签，且授权失效后立即卸载所有 WebView', async () => {
    const onSelectTab = jest.fn();
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(
        [
          { id: 't1', url: 'https://1.example.com', title: 'Tab 1' },
          { id: 't2', url: 'https://2.example.com', title: 'Tab 2' },
        ],
        { remoteSelectedKey: 'shared:t2' },
      ),
    );
    const docLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 3,
      layout: {
        active_mode: 'cowriter',
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={docLayout}
          conversationId="conv-doc"
          onSelectTab={onSelectTab}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });

    // 触发本地浏览器切焦 → 直接落到远端激活的 shared:t2，零回写
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={docLayout}
          conversationId="conv-doc"
          focusModeRequest={{ mode: 'cobrowser', nonce: 1 }}
          onSelectTab={onSelectTab}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t2' }).length).toBeGreaterThan(0);
    expect(onSelectTab).not.toHaveBeenCalled();

    // 模拟设备授权 403 / 失效：清空 tabs → 全部 WebView 立即卸载，留在浏览器状态页而不跳回文档
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], {
        forbiddenError: 'Forbidden 403',
        devicesVerified: false,
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={docLayout}
          conversationId="conv-doc"
          focusModeRequest={{ mode: 'cobrowser', nonce: 1 }}
          onSelectTab={onSelectTab}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t1' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'mock-webview-page-shared:t2' })).toHaveLength(0);
    expect(collectAllText(tree)).toContain('COBROWSER_STATUS_PAGE');
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:' }).length).toBeGreaterThan(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('pending=true 时禁用 useCobrowserTabs 并且不挂载任何 WebView 或状态页', async () => {
    mockUseCobrowserTabs.mockReturnValue(makeHookState([]));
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
    expect(mockUseCobrowserTabs).toHaveBeenCalledWith({ conversationId: 'conv-99', enabled: false });
    expect(mockWebViewPage).not.toHaveBeenCalled();
    expect(mockStatusPage).not.toHaveBeenCalled();

    await act(async () => {
      tree.unmount();
    });
  });
});
