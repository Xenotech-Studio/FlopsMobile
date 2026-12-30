/**
 * WorkspaceBody + 真实 CobrowserWebViewPage 完整生命周期与多标签保留测试：
 *  1. 4 个标签（t1..t4）：仅首次选中才挂载 WebView，未选中的 t2/t3/t4 绝不挂载、零网络请求；
 *     t1 本地地址栏跳页 + 原生历史（canGoBack）+ 表单输入草稿在 1→4→1 后由同一活体实例完整保留，零 onSelectTab 回写；
 *  2. 5 个标签（t1..t5）：绝不静默 LRU 淘汰第 1 个标签，t1 的未提交草稿/历史/本地地址仍完整保留；
 *     系统 memoryWarning 仅弹提示，点击「释放后台页」须经 Alert 说明会丢未保存内容并确认后才释放；
 *  3. 纯聊天第 5 标签收起（workspaceVisible=false, layout=EMPTY_COLLAB_LAYOUT）再经浏览器入口重开：
 *     精确回到第 5 标签（绝不回错到第 1 标签、绝不误挂载未访问页）；
 *  4. 隐藏期间远端 canonical_url 变更绝不触发后台自动加载，恢复可见后保留原页并给明确「同步查看」入口；
 *  5. 账号切换、会话切换、权限撤销（403 / 设备移除）：即便在收起态也立即安全销毁全部 WebView 并调 stopLoading；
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
  injectJavaScript: jest.Mock;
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
          injectJavaScript: jest.fn(),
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

      ReactLib.useImperativeHandle(
        ref,
        () => ({
          stopLoading: recordRef.current!.stopLoading,
          goBack: recordRef.current!.goBack,
          goForward: recordRef.current!.goForward,
          reload: recordRef.current!.reload,
          injectJavaScript: recordRef.current!.injectJavaScript,
        }),
        [],
      );

      return ReactLib.createElement(View, { testID: tid });
    },
  );
  return { WebView: StatefulMockWebView };
});

import React from 'react';
import { Alert, AppState, Keyboard, Platform, ScrollView, Text } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { WorkspaceBody } from '../src/screens/chat/WorkspaceBody';
import {
  EMPTY_COLLAB_LAYOUT,
  applyCollabLayoutPayload,
  resolveEffectiveCollabLayout,
} from '../src/utils/collabLayout';
import {
  COBROWSER_SHEET_REST_CONFIRM_MS,
  createCobrowserSheetSettleController,
} from '../src/utils/cobrowserSheetSettle';
import {
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  type CobrowserTabItem,
} from '../src/utils/cobrowserTabs';
import type { UseCobrowserTabsResult } from '../src/hooks/useCobrowserTabs';
import {
  CobrowserBottomDock,
  type CobrowserBottomDockHandlers,
  type CobrowserBottomDockProps,
} from '../src/screens/chat/CobrowserWebViewPage';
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
  const makeChain = () => {
    const handlers: Record<string, unknown> = {};
    const chain: Record<string, unknown> = { __handlers: handlers };
    for (const m of [
      'activeOffsetX',
      'failOffsetY',
      'enabled',
      'maxDuration',
      'maxDistance',
      'hitSlop',
      'onBegin',
      'onStart',
      'onUpdate',
      'onFinalize',
      'onEnd',
    ]) {
      chain[m] = (arg: unknown) => {
        handlers[m] = arg;
        return chain;
      };
    }
    return chain;
  };
  return {
    Gesture: { Pan: makeChain, Tap: makeChain },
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
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: (v: unknown) => ReactLib.useRef({ value: v }).current,
    withDelay: (_delay: number, next: unknown) => next,
    withTiming: (v: unknown, _cfg?: unknown, cb?: (finished: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return v;
    },
    withSpring: (v: unknown) => v,
  };
});

let mockWorkspaceThemeIsDark = false;
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return {
      colors: mockWorkspaceThemeIsDark ? appColors.darkColors : appColors.lightColors,
      isDark: mockWorkspaceThemeIsDark,
    };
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
    hasLoaded: true,
    loading: false,
    refreshing: false,
    authExpired: false,
    forbiddenError: null,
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

describe('WorkspaceBody + 真实 CobrowserWebViewPage：5 标签无静默淘汰、纯聊天焦点恢复、隐藏禁重载与安全销毁', () => {
  const fakeSheetTopY = { value: 420 } as unknown as SharedValue<number>;
  const FOUR_RAW_TABS = [
    { id: 't1', url: 'https://1.example.com/start', title: 'Tab 1' },
    { id: 't2', url: 'https://2.example.com/start', title: 'Tab 2' },
    { id: 't3', url: 'https://3.example.com/start', title: 'Tab 3' },
    { id: 't4', url: 'https://4.example.com/start', title: 'Tab 4' },
  ];
  const FIVE_RAW_TABS = [
    ...FOUR_RAW_TABS,
    { id: 't5', url: 'https://5.example.com/start', title: 'Tab 5' },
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

    expect(mockSimWebViews.map((w) => w.testID)).toEqual(['cobrowser-webview-shared:t1']);
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t2']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t3']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t4']).toBeUndefined();

    const t1Record = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    // 底部临时地址栏默认常驻预挂但收起禁触摸（pointerEvents='none'），点击小胶囊原地平滑展开后再编辑跳转
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(onSelectTab).not.toHaveBeenCalled();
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

    // 1 → 4
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t4').props.onPress();
    });
    expect(onSelectTab).not.toHaveBeenCalled();
    expect(mockSimWebViews.filter((w) => w.mounted).map((w) => w.testID)).toEqual([
      'cobrowser-webview-shared:t1',
      'cobrowser-webview-shared:t4',
    ]);
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t2']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t3']).toBeUndefined();

    // 4 → 1
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
    });
    expect(onSelectTab).not.toHaveBeenCalled();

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

    await act(async () => {
      tree.unmount();
    });
    expect(t1Record.stopLoading).toHaveBeenCalled();
  });

  test('第 5 个标签绝不静默销毁 t1 草稿；iOS memoryWarning 仅提示且须确认弹窗才释放，Android 不依赖 JS memoryWarning', async () => {
    const origOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    let memoryWarningCb: (() => void) | null = null;
    const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(
      ((eventType: string, cb: () => void) => {
        if (eventType === 'memoryWarning') memoryWarningCb = cb;
        return { remove: jest.fn() };
      }) as unknown as typeof AppState.addEventListener,
    );
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

    try {
      mockUseCobrowserTabs.mockReturnValue(
        makeHookState(FIVE_RAW_TABS, { remoteSelectedKey: 'shared:t1' }),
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

      const t1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
      t1.formDraft = 'critical-draft-on-tab-1';

      // 依次点开 t2, t3, t4, t5：全部 5 个网页保持存活，绝不静默销毁 t1！
      for (const id of ['t2', 't3', 't4', 't5']) {
        await act(async () => {
          findPressable(tree, `collab-tab-dot-cobrowser:shared:${id}`).props.onPress();
        });
      }
      expect(mockSimWebViews.filter((w) => w.mounted)).toHaveLength(5);
      expect(t1.mounted).toBe(true);
      expect(t1.formDraft).toBe('critical-draft-on-tab-1');
      expect(t1.stopLoading).not.toHaveBeenCalled();

      // 触发系统 memoryWarning：仍不静默销毁，只给明确提示
      expect(memoryWarningCb).not.toBeNull();
      await act(async () => {
        memoryWarningCb!();
      });
      expect(mockSimWebViews.filter((w) => w.mounted)).toHaveLength(5);
      expect(collectAllText(tree)).toContain('系统内存紧张');

      // 用户点击 t5 页面上的「释放后台页」→ 先弹窗说明会丢未提交表单与本地历史
      const t5Page = tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t5' });
      const releaseBannerBtn = t5Page.findAll(
        (n) =>
          n.props?.testID === 'cobrowser-banner-action-btn' &&
          typeof n.props?.onPress === 'function',
      )[0];
      await act(async () => {
        releaseBannerBtn.props.onPress();
      });
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(mockSimWebViews.filter((w) => w.mounted)).toHaveLength(5);

      // 若在弹窗打开期间切到其他标签（t4），重放 t5 旧弹窗的「确认释放」必须被拒绝（不误杀 t5 或其他页）
      const staleConfirmFromT5 = (
        alertSpy.mock.calls[0][2] as Array<{ text: string; onPress?: () => void }>
      ).find((b) => b.text === '确认释放')!.onPress!;
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t4').props.onPress();
      });
      await act(async () => {
        staleConfirmFromT5();
      });
      expect(mockSimWebViews.filter((w) => w.mounted)).toHaveLength(5);

      // 切回 t5 重新点击「释放后台页」并确认 → 正常释放 t1..t4，保留当前 t5
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t5').props.onPress();
      });
      const freshT5Page = tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t5' });
      const freshReleaseBtn = freshT5Page.findAll(
        (n) =>
          n.props?.testID === 'cobrowser-banner-action-btn' &&
          typeof n.props?.onPress === 'function',
      )[0];
      await act(async () => {
        freshReleaseBtn.props.onPress();
      });
      expect(alertSpy).toHaveBeenCalledTimes(2);
      const buttons = alertSpy.mock.calls[1][2] as Array<{ text: string; onPress?: () => void }>;
      const confirmBtn = buttons.find((b) => b.text === '确认释放');
      await act(async () => {
        confirmBtn?.onPress?.();
      });
      expect(mockSimWebViews.filter((w) => w.mounted).map((w) => w.testID)).toEqual([
        'cobrowser-webview-shared:t5',
      ]);
      expect(t1.mounted).toBe(false);
      expect(t1.stopLoading).toHaveBeenCalled();

      await act(async () => {
        tree.unmount();
      });

      // Android 平台差异：RN Android 不向 JS 派发 AppState 'memoryWarning'，验证 Android 不会误注册它
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      appStateSpy.mockClear();
      let androidTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        androidTree = TestRenderer.create(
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
      const registeredMemoryOnAndroid = appStateSpy.mock.calls.some(
        (c) => c[0] === 'memoryWarning',
      );
      expect(registeredMemoryOnAndroid).toBe(false);
      await act(async () => {
        androidTree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOS, configurable: true });
      appStateSpy.mockRestore();
      alertSpy.mockRestore();
    }
  });

  test('纯聊天第 5 标签收起再经浏览器入口打开精确回到第 5 标签，且隐藏期间远端 canonical_url 变更不自动重载', async () => {
    const onRetainedChange = jest.fn();
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FIVE_RAW_TABS, { remoteSelectedKey: 'shared:t1' }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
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

    // 点到第 5 标签 t5（跳过 t2/t3/t4，绝不预加载它们）
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t5').props.onPress();
    });
    const t5 = mockSimWebViewsByTestId['cobrowser-webview-shared:t5'][0];
    t5.formDraft = 'tab5-user-draft';
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t5' }).length).toBeGreaterThan(0);

    // 模拟纯聊天收起工作区：localCobrowserOpen=false → layout 归零 EMPTY_COLLAB_LAYOUT，workspaceVisible=false
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={EMPTY_COLLAB_LAYOUT}
          conversationId="conv-99"
          workspaceVisible={false}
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
    expect(t5.mounted).toBe(true);
    expect(t5.injectJavaScript).toHaveBeenCalledWith(
      expect.stringContaining("querySelectorAll('video,audio')"),
    );

    // 隐藏期间远端把 t5 的 canonical_url 改到了新地址，且隐藏 t5 收到 onOpenWindow 与后台 t1 收到 onRenderProcessGone：
    // 三者均绝不可在后台触发加载或重建 WebView！
    const t1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    const totalInstancesBeforeHiddenEvents = mockSimWebViews.length;
    await act(async () => {
      (t5.latestProps.onOpenWindow as (e: { nativeEvent: { targetUrl: string } }) => void)({
        nativeEvent: { targetUrl: 'https://popup.example.com/hidden-tab5' },
      });
      (
        t1.latestProps.onRenderProcessGone as (e: { nativeEvent: { didCrash: boolean } }) => void
      )({ nativeEvent: { didCrash: true } });
    });
    expect(t5.currentUri).toBe('https://5.example.com/start');
    expect(mockSimWebViews).toHaveLength(totalInstancesBeforeHiddenEvents);
    expect(t1.mounted).toBe(false);

    const updatedFiveTabs = FIVE_RAW_TABS.map((t) =>
      t.id === 't5' ? { ...t, url: 'https://5.example.com/remote-changed-while-hidden' } : t,
    );
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(updatedFiveTabs, { remoteSelectedKey: 'shared:t1' }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={EMPTY_COLLAB_LAYOUT}
          conversationId="conv-99"
          workspaceVisible={false}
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
    expect(t5.currentUri).toBe('https://5.example.com/start');
    expect(t5.history).toEqual(['https://5.example.com/start']);
    expect(mockSimWebViews).toHaveLength(totalInstancesBeforeHiddenEvents);

    // 从纯聊天 ⋯ → 浏览器标签 重新打开：
    // 1) 焦点必须精确回到第 5 标签 t5（绝不回错到第 1 标签 t1！）
    // 2) t5 仍保留原页与草稿，且先显示后台拦截的新窗口提示，关闭或点击才执行；不自动重载
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-99"
          workspaceVisible
          focusModeRequest={{ mode: 'cobrowser', nonce: 2 }}
          onCobrowserRetainedChange={onRetainedChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={fakeSheetTopY}
          sheetTopYMax={600}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t5' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'collab-tab-pill-cobrowser:shared:t1' })).toHaveLength(0);
    expect(t5.mounted).toBe(true);
    expect(t5.formDraft).toBe('tab5-user-draft');
    expect(t5.currentUri).toBe('https://5.example.com/start');
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t2']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t3']).toBeUndefined();
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t4']).toBeUndefined();

    // 切回 t1 查看：t1 保留崩溃退出事实（未后台重建），展示准确崩溃提示
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
    });
    expect(mockSimWebViews).toHaveLength(totalInstancesBeforeHiddenEvents);
    expect(collectAllText(tree)).toContain('网页渲染进程异常崩溃');

    // 切回 t5，先关闭后台新窗口提示后点击「同步查看」同步远端新地址
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t5').props.onPress();
    });
    const t5Page = tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t5' });
    const closeBannerBtn = t5Page.findAll(
      (n) => n.props?.accessibilityLabel === '关闭提示' && typeof n.props?.onPress === 'function',
    )[0];
    await act(async () => {
      closeBannerBtn.props.onPress();
    });
    const syncBtn = t5Page.findAll(
      (n) =>
        n.props?.testID === 'cobrowser-banner-action-btn' &&
        typeof n.props?.onPress === 'function',
    )[0];
    await act(async () => {
      syncBtn.props.onPress();
    });
    expect(t5.currentUri).toBe('https://5.example.com/remote-changed-while-hidden');

    await act(async () => {
      tree.unmount();
    });
  });

  test('权限撤销（403）、会话切换与账号切换即便在收起态也立即销毁全部 WebView', async () => {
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
    const t1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];

    // 权限撤销（收起态）→ 立即销毁
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], { forbiddenError: 'Forbidden 403' }),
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

    // 恢复 t1，验证会话切换立即销毁
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, { conversationId: 'conv-99', remoteSelectedKey: 'shared:t1' }),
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
    const t1Conv99 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][1];
    expect(t1Conv99.mounted).toBe(true);

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], { conversationId: 'conv-100', loading: true, hasLoaded: false }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-100"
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
    expect(t1Conv99.mounted).toBe(false);
    expect(t1Conv99.stopLoading).toHaveBeenCalled();

    // 恢复后验证账号切换立即销毁
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, {
        accountKey: 'u1|https://flops.test',
        conversationId: 'conv-100',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-100"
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
    const t1Acc1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][2];
    expect(t1Acc1.mounted).toBe(true);

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState([], {
        accountKey: 'u2|https://flops.test',
        conversationId: 'conv-100',
        loading: true,
        hasLoaded: false,
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-100"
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
    expect(t1Acc1.mounted).toBe(false);
    expect(t1Acc1.stopLoading).toHaveBeenCalled();
    expect(onRetainedChange).toHaveBeenLastCalledWith(false);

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

  test('每标签独立顶部延展色与同源底部定位：切换标签/文档/收起/会话清零，且向下拖 sheet 网址栏与底部胶囊零分离', async () => {
    const extractToken = (wv: { injectJavaScript: jest.Mock }): string => {
      const calls = wv.injectJavaScript.mock.calls;
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const m = /var NEXT_TOKEN = '([^']+)';/.exec(String(calls[i][0] || ''));
        if (m) return m[1];
      }
      throw new Error('Probe token not injected');
    };
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };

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
    const onCobrowserChromeChange = jest.fn();
    const liveSheetY = { value: 480 } as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          workspaceVisible
          onCobrowserChromeChange={onCobrowserChromeChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={liveSheetY}
          sheetTopYMax={700}
        />,
      );
    });

    // t1 加载完成并上报浅色（绑定真实注入 token）
    const t1Wv = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    await act(async () => {
      (t1Wv.latestProps.onLoadEnd as (e?: { nativeEvent?: { url?: string } }) => void)({
        nativeEvent: { url: 'https://1.example.com/start' },
      });
    });
    const t1Token = extractToken(t1Wv);
    await act(async () => {
      (t1Wv.latestProps.onMessage as (e: { nativeEvent: { data: string; url: string } }) => void)({
        nativeEvent: {
          data: JSON.stringify({
            type: 'flops_cobrowser_theme',
            token: t1Token,
            isTopFrame: true,
            frameOrigin: 'https://1.example.com',
            framePath: '/start',
            metaColor: '#fef3c7',
            headerColor: '',
            bodyColor: '#ffffff',
            htmlColor: '',
            colorScheme: 'light',
          }),
          url: 'https://1.example.com/start',
        },
      });
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ hex: '#fef3c7', statusBarStyle: 'dark' }),
    );

    // 唤出底部三浮岛工具栏，验证：
    // 1) 原地接管：展开三浮岛时底部 TabIndicator 同步隐藏让位（pointerEvents='none', opacity=0），不双层叠罗汉；
    // 2) 真实组件绘制层级：cobrowser-bottom-toolbar 是 WorkspaceBody 最顶层兄弟节点（zIndex 6），
    //    严格在 bottomFade（zIndex 4）与 TabIndicator（zIndex 5）之后/之上渲染，绝不被渐变色遮挡！
    // 3) 同源定位：向下拖 sheet (480 -> 660) 底沿恒贴抽屉上沿上方 8pt 零分离！
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    const checkRenderOrderAndSyncedGap = (expectedSheetY: number) => {
      const dockNode = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
      const dockStyle = flattenStyle(dockNode.props.style);
      const fadeNode = tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0];
      const fadeStyle = flattenStyle(fadeNode.props.style);
      const indicatorNode = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
      const indicatorStyle = flattenStyle(indicatorNode.props.style);

      // 层级证明：bottomFade(4) < TabIndicator(5) < cobrowser-bottom-toolbar(6)
      expect(Number(fadeStyle.zIndex)).toBe(4);
      expect(Number(indicatorStyle.zIndex)).toBe(5);
      expect(Number(dockStyle.zIndex)).toBe(6);
      // 原地接管证明：展开态下 TabIndicator 立即禁触摸并同步隐藏（内层 revealAnimStyle 随共享 toolbarProgressSV 置 opacity:0）
      expect(indicatorNode.props.pointerEvents).toBe('none');
      expect(indicatorNode.props.accessibilityElementsHidden).toBe(true);

      // 真实兄弟顺序证明：cobrowser-bottom-toolbar 不再陷在 pager 内，而是与 bottomFade / TabIndicator 同级且排在最后
      const jsonStr = JSON.stringify(tree.toJSON());
      const fadePos = jsonStr.indexOf('collab-workspace-bottom-fade');
      const indicatorPos = jsonStr.indexOf('collab-tab-indicator');
      const dockPos = jsonStr.indexOf('cobrowser-bottom-toolbar');
      expect(fadePos).toBeGreaterThan(-1);
      expect(indicatorPos).toBeGreaterThan(fadePos);
      expect(dockPos).toBeGreaterThan(indicatorPos);

      // 同源几何证明：单层原地接管，barBottomY === expectedSheetY - 8
      const barTopY = (dockStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      const barBottomY = barTopY + 44;
      expect(expectedSheetY - barBottomY).toBe(8);
    };
    checkRenderOrderAndSyncedGap(480);

    liveSheetY.value = 660;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          workspaceVisible
          onCobrowserChromeChange={onCobrowserChromeChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={liveSheetY}
          sheetTopYMax={700}
        />,
      );
    });
    // sheetY=660 -> anchorBottomY = 660 - 8 = 652，即使静态 viewportBottomInset 仍为 310 也紧贴不分离
    checkRenderOrderAndSyncedGap(660);

    // 点开地址栏编辑态：底部 TabIndicator 临时让位（pointerEvents='none' + opacity=0）
    const kbDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());
    const onRequestEditingSpace = jest.fn();
    try {
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      const indicatorEditing = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
      expect(indicatorEditing.props.pointerEvents).toBe('none');
      expect(flattenStyle(indicatorEditing.props.style).opacity).toBe(0);

      // 输入草稿后，视口被键盘/sheet 极度压缩至 sheetY=128（topInset=84）：
      // 1) 自动退出编辑、收键盘、触发一次幂等降 sheet 恢复空间、保留草稿并立刻恢复底部点点；
      // 2) 实测 WorkspaceBody 树绘制层级：TabIndicator(zIndex=5, stripTop=82..126) 覆盖顶部 84..128，
      //    因此绝不在此时渲染被覆盖不可命中的 cobrowser-notice-banner 伪装可点！
      act(() => {
        tree.root
          .findByProps({ testID: 'cobrowser-address-input' })
          .props.onChangeText('https://1.example.com/my-draft');
      });
      liveSheetY.value = 128;
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-99"
            workspaceVisible
            onCobrowserChromeChange={onCobrowserChromeChange}
            onRequestCobrowserEditingSpace={onRequestEditingSpace}
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      expect(kbDismissSpy).toHaveBeenCalled();
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(1);
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);
      const indicatorAfterCramp = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
      expect(indicatorAfterCramp.props.pointerEvents).toBe('box-none');
      expect(flattenStyle(indicatorAfterCramp.props.style).opacity).not.toBe(0);

      // 空间恢复到无遮挡区（sheetY=200，topInset=84）：校验真实 WorkspaceBody 树绘制与命中几何零重叠！
      liveSheetY.value = 200;
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-99"
            workspaceVisible
            onCobrowserChromeChange={onCobrowserChromeChange}
            onRequestCobrowserEditingSpace={onRequestEditingSpace}
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
      const bannerNodes = tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' });
      expect(bannerNodes.length).toBeGreaterThan(0);

      // 真实组件树坐标证明：
      // - cobrowser-notice-banner 位于 [topInset=84, 84+44=128]
      // - collab-tab-indicator (zIndex=5, pointerEvents='auto' 全宽触摸条) 位于 [translateY=154, 198]
      // - collab-workspace-bottom-fade (zIndex=4, pointerEvents='none') 实色段始于 200-38=162
      // 两者完全无交集（128 <= 154 且 128 <= 162），「继续编辑」真实可见且可命中点击！
      const indicatorRecovered = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
      const indicatorStyle = flattenStyle(indicatorRecovered.props.style);
      const tabStripTopY =
        (indicatorStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      const bottomFadeNode = tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0];
      const bottomFadeStyle = flattenStyle(bottomFadeNode.props.style);
      const bottomFadeTopY =
        (bottomFadeStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      expect(bottomFadeNode.props.pointerEvents).toBe('none');
      expect(tabStripTopY).toBe(154);
      expect(bottomFadeTopY).toBe(200 - 96);
      expect(84 + 44).toBeLessThanOrEqual(tabStripTopY);
      expect(84 + 44).toBeLessThanOrEqual(200 - 38);

      // 同一次降 sheet 过渡在途中（sheetY=200 尚未落到 700）：点击「继续编辑」恢复草稿且绝不重复调用 snap！
      await act(async () => {
        findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://1.example.com/my-draft',
      );
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(1);

      // 过渡落位到 peek (700) 后保护解除；后续再拖回 480 并重新打开地址栏可再次正常降 sheet
      liveSheetY.value = 700;
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-99"
            workspaceVisible
            onCobrowserChromeChange={onCobrowserChromeChange}
            onRequestCobrowserEditingSpace={onRequestEditingSpace}
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      // 取消编辑回到三浮岛浏览态，点击右侧向下箭头立即收起三浮岛并恢复底部小点+小胶囊
      await act(async () => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
      });
      const indicatorRestored = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
      expect(indicatorRestored.props.pointerEvents).toBe('box-none');

      liveSheetY.value = 480;
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-99"
            workspaceVisible
            onCobrowserChromeChange={onCobrowserChromeChange}
            onRequestCobrowserEditingSpace={onRequestEditingSpace}
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      // 重新展开三浮岛后进入编辑态，验证降 sheet 保护已解除
      await act(async () => {
        findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(2);
      await act(async () => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
    } finally {
      kbDismissSpy.mockRestore();
    }

    // 切到 t2 并上报暗色（浅色 App 下不相容）-> 立即回退 null
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
    });
    const t2Wv = mockSimWebViewsByTestId['cobrowser-webview-shared:t2'][0];
    await act(async () => {
      (t2Wv.latestProps.onLoadEnd as (e?: { nativeEvent?: { url?: string } }) => void)({
        nativeEvent: { url: 'https://2.example.com/start' },
      });
    });
    const t2Token = extractToken(t2Wv);
    await act(async () => {
      (t2Wv.latestProps.onMessage as (e: { nativeEvent: { data: string; url: string } }) => void)({
        nativeEvent: {
          data: JSON.stringify({
            type: 'flops_cobrowser_theme',
            token: t2Token,
            isTopFrame: true,
            frameOrigin: 'https://2.example.com',
            framePath: '/start',
            metaColor: '#0d1117',
            headerColor: '',
            bodyColor: '#0d1117',
            htmlColor: '',
            colorScheme: 'dark',
          }),
          url: 'https://2.example.com/start',
        },
      });
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(null);

    // 切回 t1 -> 立即恢复 t1 独立的浅色主题
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ hex: '#fef3c7', statusBarStyle: 'dark' }),
    );

    // 切到文档页 -> 立即清零顶部网页色
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cowriter:doc-1').props.onPress();
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(null);

    // 切回 t1 再收起工作区 -> 立即清零
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ hex: '#fef3c7' }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-99"
          workspaceVisible={false}
          onCobrowserChromeChange={onCobrowserChromeChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={liveSheetY}
          sheetTopYMax={700}
        />,
      );
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(null);

    // 切回可见后切换会话 -> 立即清零旧会话顶部网页色（即使 hook 尚未返回新会话列表也同步清零）
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, { conversationId: 'conv-100', remoteSelectedKey: 'shared:t1' }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-100"
          workspaceVisible
          onCobrowserChromeChange={onCobrowserChromeChange}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={310}
          sheetTopY={liveSheetY}
          sheetTopYMax={700}
        />,
      );
    });
    expect(onCobrowserChromeChange).toHaveBeenLastCalledWith(null);

    await act(async () => {
      tree.unmount();
    });
  });

  test('托管地址栏同 React 批次输入+回车/无事件/虚拟前往按钮/中文输入法组合态与 URL 校验优先级', async () => {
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
    const liveSheetY = { value: 520 } as SharedValue<number>;
    const kbDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-99"
            workspaceVisible
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });

      const openHostedEditor = async () => {
        await act(async () => {
          findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
        });
        await act(async () => {
          findPressable(tree, 'cobrowser-address-bar').props.onPress();
        });
      };

      const latestT1Uri = () =>
        (mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0].latestProps.source as {
          uri: string;
        }).uri;

      expect(latestT1Uri()).toBe('https://1.example.com/start');

      // 1) 同 React 批次探针 A：onChangeText 与原生 onSubmitEditing(nativeEvent.text) 紧邻触发（中间无 re-render），
      //    必须提交最新网址，绝不可提交旧 addressDraft 闭包（https://1.example.com/start）
      await openHostedEditor();
      const inputA = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      expect(inputA.props.value).toBe('https://1.example.com/start');
      await act(async () => {
        inputA.props.onChangeText('https://1.example.com/same-batch-native');
        inputA.props.onSubmitEditing({
          nativeEvent: { text: 'https://1.example.com/same-batch-native' },
        });
      });
      expect(latestT1Uri()).toBe('https://1.example.com/same-batch-native');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 2) 同 React 批次探针 B：onChangeText + 无 nativeEvent.text 的 onSubmitEditing() -> 命中同步 addressDraftRef
      await openHostedEditor();
      const inputB = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        inputB.props.onChangeText('https://1.example.com/same-batch-no-event');
        inputB.props.onSubmitEditing();
      });
      expect(latestT1Uri()).toBe('https://1.example.com/same-batch-no-event');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 3) 同 React 批次探针 C：onChangeText + 虚拟「前往」按钮 onPress（无提交事件文本）-> 命中同步 addressDraftRef
      await openHostedEditor();
      const inputC = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      const goBtnC = findPressable(tree, 'cobrowser-address-go-btn');
      await act(async () => {
        inputC.props.onChangeText('https://1.example.com/same-batch-go-btn');
        goBtnC.props.onPress();
      });
      expect(latestT1Uri()).toBe('https://1.example.com/same-batch-go-btn');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 4) 中文输入法组合态直接回车上屏：onChangeText 尚停留在带空格拼音中间态，
      //    原生 onSubmitEditing.nativeEvent.text 携带最终上屏汉字 -> 原生事件文本优先于旧 ref 并正确编码加载
      await openHostedEditor();
      const inputIme = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        inputIme.props.onChangeText('https://1.example.com/ce shi');
        inputIme.props.onSubmitEditing({
          nativeEvent: { text: 'https://1.example.com/测试' },
        });
      });
      expect(latestT1Uri()).toBe('https://1.example.com/%E6%B5%8B%E8%AF%95');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 5) 同批次清空为 ""（nativeEvent.text === ''）不得错误回退加载旧地址；同批次输入危险协议同样被拦截
      await openHostedEditor();
      const inputEmpty = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        inputEmpty.props.onChangeText('');
        inputEmpty.props.onSubmitEditing({ nativeEvent: { text: '' } });
      });
      expect(latestT1Uri()).toBe('https://1.example.com/%E6%B5%8B%E8%AF%95');
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-error' }).length).toBeGreaterThan(
        0,
      );
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-input' }).length).toBeGreaterThan(
        0,
      );

      const inputDanger = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        // eslint-disable-next-line no-script-url
        inputDanger.props.onChangeText('javascript:alert(1)');
        inputDanger.props.onSubmitEditing({
          // eslint-disable-next-line no-script-url
          nativeEvent: { text: 'javascript:alert(1)' },
        });
      });
      expect(latestT1Uri()).toBe('https://1.example.com/%E6%B5%8B%E8%AF%95');
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-error' }).length).toBeGreaterThan(
        0,
      );

      // 修正为合法地址后同批次提交恢复成功
      const inputRecovered = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        inputRecovered.props.onChangeText('example.org/after-error');
        inputRecovered.props.onSubmitEditing({
          nativeEvent: { text: 'example.org/after-error' },
        });
      });
      expect(latestT1Uri()).toBe('https://example.org/after-error');

      await act(async () => {
        tree.unmount();
      });
    } finally {
      kbDismissSpy.mockRestore();
    }
  });

  test('托管地址栏中途取消、重开代次隔离、切账号/会话与撤权恢复：异步旧输入/提交绝不污染新会话', async () => {
    const tabAccountA = [{ id: 't1', title: 'A 账号页', url: 'https://a.example.com/start' }];
    const tabAccountB = [{ id: 't1', title: 'B 账号页', url: 'https://b.example.com/home' }];
    const tabAccountBRestored = [
      { id: 't1', title: 'B 账号恢复页', url: 'https://b.example.com/restored' },
    ];

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(tabAccountA, {
        accountKey: 'acctA|https://flops.test',
        conversationId: 'conv-A',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const liveSheetY = { value: 520 } as SharedValue<number>;
    const kbDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-A"
            workspaceVisible
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });

      const latestT1Uri = () =>
        (mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][
          mockSimWebViewsByTestId['cobrowser-webview-shared:t1'].length - 1
        ].latestProps.source as { uri: string }).uri;

      // 1) 打开编辑会话 #1，输入草稿并保留全部回调引用
      await act(async () => {
        findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      const input1 = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      const goBtn1 = findPressable(tree, 'cobrowser-address-go-btn');
      const cancelBtn1 = findPressable(tree, 'cobrowser-address-cancel-btn');
      const staleOnChange1 = input1.props.onChangeText as (v: string) => void;
      const staleOnSubmit1 = input1.props.onSubmitEditing as (e?: {
        nativeEvent?: { text?: string };
      }) => void;
      const staleGoPress1 = goBtn1.props.onPress as () => void;
      const staleCancelPress1 = cancelBtn1.props.onPress as () => void;

      // 同批次：先输入草稿 -> 点取消 -> 同批次紧跟迟到的 onChangeText / onSubmitEditing / 前往按钮
      await act(async () => {
        staleOnChange1('https://a.example.com/cancelled-draft');
        staleCancelPress1();
        staleOnChange1('https://a.example.com/after-cancel-race');
        staleOnSubmit1({ nativeEvent: { text: 'https://a.example.com/after-cancel-race' } });
        staleGoPress1();
      });
      expect(latestT1Uri()).toBe('https://a.example.com/start');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 2) 重新打开编辑会话 #2：草稿必须已清空复位为当前网址，且会话 #1 的异步旧回调绝不能覆盖/取消/提交会话 #2
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      const input2 = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      expect(input2.props.value).toBe('https://a.example.com/start');

      await act(async () => {
        staleOnChange1('https://a.example.com/stale-epoch1');
        staleOnSubmit1({ nativeEvent: { text: 'https://a.example.com/stale-epoch1' } });
        staleGoPress1();
        staleCancelPress1();
      });
      expect(latestT1Uri()).toBe('https://a.example.com/start');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://a.example.com/start',
      );

      // 保留 A 账号编辑会话 #2 的全部回调引用后，切换至 B 账号 + 新会话（相同 tabKey = shared:t1）
      const acctAOnChange = input2.props.onChangeText as (v: string) => void;
      const acctAOnSubmit = input2.props.onSubmitEditing as (e?: {
        nativeEvent?: { text?: string };
      }) => void;
      const acctAGoPress = findPressable(tree, 'cobrowser-address-go-btn').props
        .onPress as () => void;
      const acctACancelPress = findPressable(tree, 'cobrowser-address-cancel-btn').props
        .onPress as () => void;

      await act(async () => {
        acctAOnChange('https://a.example.com/secret-draft');
      });

      mockUseCobrowserTabs.mockReturnValue(
        makeHookState(tabAccountB, {
          accountKey: 'acctB|https://flops.test',
          conversationId: 'conv-B',
          remoteSelectedKey: 'shared:t1',
        }),
      );
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-B"
            workspaceVisible
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      expect(latestT1Uri()).toBe('https://b.example.com/home');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);

      // 在 B 账号打开托管地址栏编辑后，重放 A 账号保留的异步旧输入/提交/取消回调 -> 绝不污染 B 账号
      await act(async () => {
        findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://b.example.com/home',
      );

      await act(async () => {
        acctAOnChange('https://evil-from-a.example.com');
        acctAOnSubmit({ nativeEvent: { text: 'https://evil-from-a.example.com' } });
        acctAGoPress();
        acctACancelPress();
      });
      expect(latestT1Uri()).toBe('https://b.example.com/home');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://b.example.com/home',
      );

      // 3) 授权撤销后恢复：保留撤权前 B 账号编辑回调，撤权（无实例/不可加载）再恢复为新 revision，旧回调依然被拒绝
      const preRevokeInput = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      const preRevokeOnSubmit = preRevokeInput.props.onSubmitEditing as (e?: {
        nativeEvent?: { text?: string };
      }) => void;
      const preRevokeGoPress = findPressable(tree, 'cobrowser-address-go-btn').props
        .onPress as () => void;

      const revokedMerged = mergeCobrowserTabs({
        conversationId: 'conv-B',
        devices: CATALOG,
        sharedTabs: [
          {
            shared_tab_id: 't1',
            conversation_id: 'conv-B',
            canonical_url: 'flops://newtab',
            title: 'B 账号页（不可加载内部页）',
            instances: [],
          },
        ],
        legacyWindows: [],
      });
      const revokedTabByKey: Record<string, CobrowserTabItem> = {};
      for (const t of revokedMerged.tabs) revokedTabByKey[t.key] = t;
      mockUseCobrowserTabs.mockReturnValue(
        makeHookState([], {
          accountKey: 'acctB|https://flops.test',
          conversationId: 'conv-B',
          tabs: revokedMerged.tabs,
          tabKeys: revokedMerged.tabs.map((t) => t.key),
          tabByKey: revokedTabByKey,
          remoteSelectedKey: 'shared:t1',
        }),
      );
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-B"
            workspaceVisible
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-input' })).toHaveLength(0);

      // 恢复授权（新 URL / revision）
      mockUseCobrowserTabs.mockReturnValue(
        makeHookState(tabAccountBRestored, {
          accountKey: 'acctB|https://flops.test',
          conversationId: 'conv-B',
          remoteSelectedKey: 'shared:t1',
        }),
      );
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-B"
            workspaceVisible
            topInset={84}
            bottomInset={96}
            viewportBottomInset={310}
            sheetTopY={liveSheetY}
            sheetTopYMax={700}
          />,
        );
      });
      expect(latestT1Uri()).toBe('https://b.example.com/restored');

      // 在恢复后的新编辑会话中重放撤权前回调 -> 必须拒绝；新编辑会话自身同批次提交正常生效
      await act(async () => {
        findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      await act(async () => {
        preRevokeOnSubmit({ nativeEvent: { text: 'https://b.example.com/pre-revoke-stale' } });
        preRevokeGoPress();
      });
      expect(latestT1Uri()).toBe('https://b.example.com/restored');

      const freshInputB = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      await act(async () => {
        freshInputB.props.onChangeText('https://b.example.com/final-ok');
        freshInputB.props.onSubmitEditing({
          nativeEvent: { text: 'https://b.example.com/final-ok' },
        });
      });
      expect(latestT1Uri()).toBe('https://b.example.com/final-ok');

      await act(async () => {
        tree.unmount();
      });
    } finally {
      kbDismissSpy.mockRestore();
    }
  });

  test('真实 WorkspaceBody：加载态与底部渐变统一底色、网页向下延伸进渐变且随 sheet 档位同步更新底部滚动余量', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const extractToken = (wv: { injectJavaScript: jest.Mock }): string => {
      const calls = wv.injectJavaScript.mock.calls;
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const m = /var NEXT_TOKEN = '([^']+)';/.exec(String(calls[i][0] || ''));
        if (m) return m[1];
      }
      throw new Error('Probe token not injected');
    };

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, {
        conversationId: 'conv-fade-ext',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const liveSheetY = { value: 660 } as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-fade-ext"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });

    // 1) 加载中：外层 paddingBottom=0，webViewport 实时底沿止于当前抽屉上沿（sheetTopY=660 -> height=660-84=576，
    //    不再整屏延伸至抽屉背后，也不在渐变上方 72pt 截断）；webStage 与 drawerBackground(#ededef) 统一；
    //    iOS contentInset.bottom = 96 保证常规文档页尾完整滚出底部渐变与走马灯上方
    const pageNode = tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' });
    const stageNode = tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' });
    const viewportNode = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
    const t1Wv = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    expect(flattenStyle(pageNode.props.style).paddingBottom).toBe(0);
    expect(flattenStyle(pageNode.props.style).backgroundColor).toBe('#ededef');
    expect(flattenStyle(stageNode.props.style).backgroundColor).toBe('#ededef');
    expect(viewportNode.props.pointerEvents).toBe('auto');
    expect(flattenStyle(viewportNode.props.style)).toMatchObject({
      position: 'absolute',
      top: 0,
      height: 576,
      opacity: 1,
    });
    expect(flattenStyle(t1Wv.latestProps.style).backgroundColor).toBe('transparent');
    expect(t1Wv.latestProps.contentInset).toEqual({ top: 0, left: 0, bottom: 96, right: 0 });

    // bottomFade 恒为 pointerEvents='none' 且位于 zIndex 4（网页之上、TabIndicator zIndex 5 与地址栏 zIndex 6 之下）
    const fadeNode = tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0];
    expect(fadeNode.props.pointerEvents).toBe('none');
    expect(Number(flattenStyle(fadeNode.props.style).zIndex)).toBe(4);

    // 2) 网页加载完毕并上报真实背景 #f8fafc：webStage 切换 #f8fafc，视口底沿恒对齐抽屉上沿 660（不靠 DOM 启发式跳变）
    await act(async () => {
      (t1Wv.latestProps.onLoadEnd as (e?: { nativeEvent?: { url?: string } }) => void)({
        nativeEvent: { url: 'https://1.example.com/start' },
      });
    });
    const t1Token = extractToken(t1Wv);
    await act(async () => {
      (t1Wv.latestProps.onMessage as (e: { nativeEvent: { data: string; url: string } }) => void)({
        nativeEvent: {
          data: JSON.stringify({
            type: 'flops_cobrowser_theme',
            token: t1Token,
            isTopFrame: true,
            frameOrigin: 'https://1.example.com',
            framePath: '/start',
            metaColor: '#fef3c7',
            headerColor: '#fef3c7',
            bottomColor: '#f8fafc',
            bodyColor: '#f8fafc',
            htmlColor: 'rgba(0, 0, 0, 0)',
            bodyTextColor: '#111827',
            colorScheme: 'light',
          }),
          url: 'https://1.example.com/start',
        },
      });
    });
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style)
        .backgroundColor,
    ).toBe('#f8fafc');
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style),
    ).toMatchObject({ height: 576, opacity: 1 });

    // 3) 连续拖动 sheet（660 -> 560 -> 450 -> 422）期间 WebView 实时跟随抽屉上沿（stageTopY + height === effectiveSheetY），
    //    contentInset.bottom 在正常高度下恒为 96（拖拽期零多余重渲染）
    for (const dragSheetY of [560, 450, 422]) {
      liveSheetY.value = dragSheetY;
      await act(async () => {
        tree.update(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-fade-ext"
            workspaceVisible
            topInset={84}
            bottomInset={192}
            viewportBottomInset={dragSheetY === 422 ? 430 : 192}
            sheetTopY={liveSheetY}
            sheetTopYMax={660}
          />,
        );
      });
      const vpDrag = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
      expect(flattenStyle(vpDrag.props.style)).toMatchObject({
        height: dragSheetY - 84,
        opacity: 1,
      });
      expect(vpDrag.props.pointerEvents).toBe('auto');
      expect(t1Wv.latestProps.contentInset).toEqual({ top: 0, left: 0, bottom: 96, right: 0 });
    }

    // 4) 极窄空间（sheetTopY=104 -> rawHeight=20 < 24）：诚实收起至 height=0、opacity=0、pointerEvents='none'，
    //    不虚构最小高度也不卸载 WebView，恢复后立即回到实时抽屉高度
    liveSheetY.value = 104;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-fade-ext"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={748}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });
    const vpCramped = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
    expect(flattenStyle(vpCramped.props.style)).toMatchObject({ height: 0, opacity: 0 });
    expect(vpCramped.props.pointerEvents).toBe('none');
    expect(t1Wv.latestProps.contentInset).toEqual({ top: 0, left: 0, bottom: 0, right: 0 });
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);

    // 5) 恢复 peek 档：视口与 contentInset 立即恢复至 576 / 96；任何网页消息均不会反复改动宿主视口高度
    liveSheetY.value = 660;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-fade-ext"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style),
    ).toMatchObject({ height: 576, opacity: 1 });
    expect(t1Wv.latestProps.contentInset).toEqual({ top: 0, left: 0, bottom: 96, right: 0 });

    // 6) 展开底部地址栏（zIndex 6，位于 bottomFade zIndex 4 与 TabIndicator zIndex 5 之上）
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    const dockNode = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
    const dockStyle = flattenStyle(dockNode.props.style);
    expect(Number(dockStyle.zIndex)).toBe(6);

    // 保持同一个 WebView 实例，无重建
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);

    await act(async () => {
      tree.unmount();
    });
  });

  test('网址信息面板临时浮层语义：展开锁网页防误触+遮罩分层，窄空间自动让位解锁，点外部/收起即恢复原网页现场', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, {
        conversationId: 'conv-info-overlay',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 2,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const liveSheetY = { value: 660 } as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-info-overlay"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });

    // 1) 唤出底部地址栏并展开网址信息面板（临时浮层）
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('auto');

    await act(async () => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });

    // 真实图层顺序与 zIndex：bottomFade(4) < TabIndicator(5) < infoBackdrop(6) < infoPanelSlot(6) < bottomToolbar(6)
    const jsonStr = JSON.stringify(tree.toJSON());
    const fadePos = jsonStr.indexOf('collab-workspace-bottom-fade');
    const indicatorPos = jsonStr.indexOf('collab-tab-indicator');
    const backdropPos = jsonStr.indexOf('cobrowser-info-backdrop');
    const panelPos = jsonStr.indexOf('cobrowser-info-panel-slot');
    const toolbarPos = jsonStr.indexOf('cobrowser-bottom-toolbar');
    expect(fadePos).toBeGreaterThan(-1);
    expect(indicatorPos).toBeGreaterThan(fadePos);
    expect(backdropPos).toBeGreaterThan(indicatorPos);
    expect(panelPos).toBeGreaterThan(backdropPos);
    expect(toolbarPos).toBeGreaterThan(panelPos);

    // 遮罩精确覆于 [topInset=84, barTopY=608] 网页区（单层原地接管：660 - 8 - 44 = 608），不压顶栏/底栏/sheet；同时底层 webViewport 锁死 pointerEvents='none'
    const backdropNode = tree.root.findAllByProps({ testID: 'cobrowser-info-backdrop' })[0];
    const backdropStyle = flattenStyle(backdropNode.props.style);
    const panelSlotNode = tree.root.findAllByProps({ testID: 'cobrowser-info-panel-slot' })[0];
    expect(Number(backdropStyle.zIndex)).toBe(6);
    expect((backdropStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY).toBe(84);
    expect(backdropStyle.height).toBe(608 - 84);
    expect(backdropNode.props.pointerEvents).toBe('auto');
    expect(panelSlotNode.props.pointerEvents).toBe('box-none');
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('none');
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);

    // 2) 窄空间（liveSheetY=188 -> anchorBottomY=180, boxHeight=90, rawInfoSpace=40 < 72）：菜单浮层自动折叠让位，遮罩停用且网页交互自动解锁不锁死
    liveSheetY.value = 188;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-info-overlay"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-info-backdrop' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-info-panel-slot' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('auto');

    // 3) 恢复充裕空间后点击遮罩空白区：收起浮层、移除遮罩并立即恢复网页操作，同一 WebView 现场完整保留
    liveSheetY.value = 660;
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-info-overlay"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('none');
    const capturedBackdropPress = findPressable(tree, 'cobrowser-info-backdrop-btn').props
      .onPress as () => void;
    await act(async () => {
      capturedBackdropPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-info-backdrop' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-info-panel-slot' })).toHaveLength(0);
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('auto');
    expect(mockSimWebViewsByTestId['cobrowser-webview-shared:t1']).toHaveLength(1);

    // 4) 再次展开后点击面板内「收起」按钮同样 cleanly 关闭并恢复网页交互
    await act(async () => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('none');
    await act(async () => {
      findPressable(tree, 'cobrowser-info-close-btn').props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-info-backdrop' })).toHaveLength(0);
    expect(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.pointerEvents,
    ).toBe('auto');

    await act(async () => {
      tree.unmount();
    });
  });

  test('CoBrowser 底部柔和半透明渐变与紧凑胶囊触摸簇：两侧空白直透底层网页贴底控件，切回文档模式恢复既有样式', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };

    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS, {
        conversationId: 'conv-compact-touch',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 3,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const liveSheetY = { value: 660 } as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-compact-touch"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });

    // 1) CoBrowser 模式下：bottomFade 使用轻度半透明羽化渐变（末档 0.5 alpha，不再铺 96%–100% 实色白墙）
    const fadeNode = tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0];
    const gradNode = fadeNode.findAll((n) => Array.isArray(n.props?.colors) && Array.isArray(n.props?.locations))[0];
    expect(gradNode.props.colors).toEqual([
      'rgba(237,237,239,0)',
      'rgba(237,237,239,0.06)',
      'rgba(237,237,239,0.24)',
      'rgba(237,237,239,0.5)',
    ]);
    expect(gradNode.props.locations).toEqual([0, 0.42, 0.78, 1]);

    // 2) TabIndicator 外层保持 box-none 且无全宽 auto ScrollView 阻挡两侧；仅居中紧凑簇接收触摸与横滑
    const indicatorWrap = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
    expect(indicatorWrap.props.pointerEvents).toBe('box-none');
    expect(flattenStyle(indicatorWrap.props.style)).toMatchObject({
      alignItems: 'center',
      justifyContent: 'center',
    });
    const cluster = tree.root.findAllByProps({ testID: 'collab-tab-indicator-cluster' })[0];
    expect(cluster.props.pointerEvents).toBe('auto');
    expect(flattenStyle(cluster.props.style).alignSelf).toBe('center');
    // 静态数量（<= 8）下不铺全宽 ScrollView 截胡两侧空白触摸
    expect(indicatorWrap.findAllByType(ScrollView)).toHaveLength(0);

    // 3) 底部网页视口仍完整对齐抽屉上沿（660 - 84 = 576），绝不裁在胶囊上沿
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style),
    ).toMatchObject({ height: 576, opacity: 1 });

    // 4) 点击点点切到文档页（cowriter）：立刻恢复既有实色收尾渐变与全宽 TabIndicator 条
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cowriter:doc-1').props.onPress();
    });
    const docFadeNode = tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0];
    const docGradNode = docFadeNode.findAll(
      (n) => Array.isArray(n.props?.colors) && Array.isArray(n.props?.locations),
    )[0];
    expect(docGradNode.props.colors).toEqual([
      'rgba(237,237,239,0)',
      'rgba(237,237,239,0.5)',
      'rgba(237,237,239,0.96)',
      '#ededef',
    ]);
    expect(tree.root.findAllByProps({ testID: 'collab-tab-indicator-cluster' })).toHaveLength(0);
    const docIndicatorWrap = tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0];
    expect(docIndicatorWrap.findAllByType(ScrollView).length).toBeGreaterThan(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('WorkspaceBody 托管三浮岛全流程：点击小胶囊原地展开隐藏点点、双箭头/进度透传、网页交互/向下箭头收起恢复点点、零视口扰动与切标签/切文档隔离', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(FOUR_RAW_TABS.slice(0, 2), {
        conversationId: 'conv-3island',
        remoteSelectedKey: 'shared:t1',
      }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
        cowriter: { doc_ids: ['doc-1'], active_doc_id: 'doc-1' },
      },
    })!;
    const liveSheetY = { value: 660 } as SharedValue<number>;
    let tree!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-3island"
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
        />,
      );
    });

    // 初始态：显示小点 + 小胶囊，底部三浮岛预挂但收起禁触摸，视口高度 = 660 - 84 = 576
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('box-none');
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style),
    ).toMatchObject({ height: 576, opacity: 1 });

    // 1) 点击当前网站小胶囊：原地展开三浮岛、隐藏小点+小胶囊，且 WebView 视口高度零变化
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props
        .accessibilityElementsHidden,
    ).toBe(true);
    expect(
      flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style),
    ).toMatchObject({ height: 576, opacity: 1 });

    // 2) 托管模式下 navExpanded 与 loading progress 完整透传给 WorkspaceBody 顶层 CobrowserBottomDock
    const wv1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    act(() => {
      (wv1.latestProps.onNavigationStateChange as (s: Record<string, unknown>) => void)?.({
        url: 'https://1.example.com/a',
        canGoBack: true,
        canGoForward: true,
        loading: true,
      });
      (wv1.latestProps.onLoadProgress as (e: unknown) => void)?.({
        nativeEvent: { progress: 0.6 },
      });
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-expand-btn' }).length).toBeGreaterThan(0);
    await act(async () => {
      findPressable(tree, 'cobrowser-nav-expand-btn').props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-capsule' }).length).toBeGreaterThan(0);

    // 3) 模拟内部滚动网页（如 Flops Web）触摸交互：捕获返回 false 不抢网页触摸，并平滑收起三浮岛（预挂禁触摸）恢复小点+小胶囊
    let captureRet: unknown;
    await act(async () => {
      captureRet = tree.root
        .findByProps({ testID: 'cobrowser-web-viewport-shared:t1' })
        .props.onStartShouldSetResponderCapture();
    });
    expect(captureRet).toBe(false);
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('box-none');

    // 4) 再次展开后点击右侧向下箭头：立即平滑收起并恢复小点+小胶囊
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('box-none');

    // 5) 切到第二个浏览器标签 t2，再切到 cowriter 文档页：切出浏览器模式彻底卸载 Dock，不影响既有非浏览器模式
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t2').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cowriter:doc-1').props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('box-none');

    await act(async () => {
      tree.unmount();
    });
  });

  test('WorkspaceBody 多标签 + 抽屉停稳控制器联调：拖拽期间胶囊/渐变实时跟随、多 WebView 0 次重排，落位后精确 1 次同步；取消与中断不应用过期位置', async () => {
    jest.useFakeTimers();
    try {
      const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
        if (!styleProp) return {};
        if (Array.isArray(styleProp)) {
          return Object.assign({}, ...styleProp.map(flattenStyle));
        }
        return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
      };

      mockUseCobrowserTabs.mockReturnValue(
        makeHookState(FOUR_RAW_TABS.slice(0, 3), {
          conversationId: 'conv-multi-settle',
          remoteSelectedKey: 'shared:t1',
        }),
      );
      const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
        seq: 1,
        layout: {
          active_mode: 'cobrowser',
          cobrowser: { open: true },
        },
      })!;

      const liveSheetY = { value: 444 } as SharedValue<number>;
      let settledY: number | undefined = 444;
      const ctrl = createCobrowserSheetSettleController({
        onCommit: (next) => {
          settledY = next;
        },
        readLiveVisualTopY: () => liveSheetY.value,
      });
      ctrl.syncInitialOrLayout(444, { force: true });

      const renderWs = (convId = 'conv-multi-settle') => (
        <WorkspaceBody
          layout={layout}
          conversationId={convId}
          workspaceVisible
          topInset={84}
          bottomInset={192}
          viewportBottomInset={430}
          sheetTopY={liveSheetY}
          sheetTopYMax={660}
          settledSheetTopY={settledY}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderWs());
      });

      // 先依次访问 t2、t3 再回到 t1，使 3 个标签均作为驻留 WebView 存活在工作区中
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t3').props.onPress();
      });
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t1').props.onPress();
      });

      const tabIds = ['shared:t1', 'shared:t2', 'shared:t3'];
      const heightHistory: Record<string, number[]> = {
        'shared:t1': [],
        'shared:t2': [],
        'shared:t3': [],
      };
      const recordHeights = () => {
        for (const id of tabIds) {
          const h = Number(
            flattenStyle(tree.root.findByProps({ testID: `cobrowser-web-viewport-${id}` }).props.style)
              .height,
          );
          const arr = heightHistory[id];
          if (arr.length === 0 || arr[arr.length - 1] !== h) {
            arr.push(h);
          }
        }
      };
      const readFadeTopY = () => {
        const st = flattenStyle(
          tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0].props.style,
        );
        return (st.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      };
      const readIndicatorTopY = () => {
        const st = flattenStyle(
          tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.style,
        );
        return (st.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      };

      // 初始停在 mid(444)：3 个标签高度均为 444 - 84 = 360
      recordHeights();
      expect(heightHistory).toEqual({
        'shared:t1': [360],
        'shared:t2': [360],
        'shared:t3': [360],
      });

      // 1) 拖拽抽屉 mid(444) → peek(660) 含多帧拖拽与弹簧吸附：
      //    - 底部渐变与走马灯胶囊逐帧实时移动；
      //    - 3 个 WebView 视口高度全程保持 360（0 次重排）；
      ctrl.onDragStart();
      for (const y of [490, 540, 600, 640]) {
        liveSheetY.value = y;
        await act(async () => {
          tree.update(renderWs());
        });
        expect(readFadeTopY()).toBe(y - 96);
        expect(readIndicatorTopY()).toBe(y - 46);
        recordHeights();
      }
      ctrl.onAnimateStart(1, 0);
      ctrl.onDragEnd(640);
      for (const y of [652, 658]) {
        liveSheetY.value = y;
        await act(async () => {
          tree.update(renderWs());
        });
        expect(readFadeTopY()).toBe(y - 96);
        recordHeights();
      }
      expect(heightHistory).toEqual({
        'shared:t1': [360],
        'shared:t2': [360],
        'shared:t3': [360],
      });

      // 抽屉在 peek(660) 停稳触发 onChange：3 个标签统一精确同步 1 次至 576
      liveSheetY.value = 660;
      ctrl.onChangeSettled(0, 660);
      await act(async () => {
        tree.update(renderWs());
      });
      recordHeights();
      expect(heightHistory).toEqual({
        'shared:t1': [360, 576],
        'shared:t2': [360, 576],
        'shared:t3': [360, 576],
      });

      // 2) 拖拽取消回弹回 peek(660)：回弹与停稳后 3 个标签均为 0 次额外重排
      ctrl.onDragStart();
      for (const y of [580, 520]) {
        liveSheetY.value = y;
        await act(async () => {
          tree.update(renderWs());
        });
        recordHeights();
      }
      ctrl.onDragEnd(520);
      for (const y of [590, 660]) {
        jest.advanceTimersByTime(40);
        liveSheetY.value = y;
        ctrl.onLivePositionSample(y);
        await act(async () => {
          tree.update(renderWs());
        });
        recordHeights();
      }
      jest.advanceTimersByTime(COBROWSER_SHEET_REST_CONFIRM_MS + 10);
      await act(async () => {
        tree.update(renderWs());
      });
      recordHeights();
      expect(heightHistory).toEqual({
        'shared:t1': [360, 576],
        'shared:t2': [360, 576],
        'shared:t3': [360, 576],
      });

      // 3) 连续拖拽打断吸附（peek 朝 mid 释放 → 半途抓起拉到 max=220 停稳）：跳过中间态，仅 1 次同步至 136
      ctrl.onDragStart();
      liveSheetY.value = 560;
      ctrl.onAnimateStart(0, 1);
      ctrl.onDragEnd(560);
      await act(async () => {
        tree.update(renderWs());
      });
      recordHeights();

      ctrl.onDragStart();
      ctrl.onChangeSettled(1, 444); // 过期回调被拒绝
      liveSheetY.value = 260;
      ctrl.onAnimateStart(0, 2);
      ctrl.onDragEnd(260);
      await act(async () => {
        tree.update(renderWs());
      });
      recordHeights();
      expect(heightHistory['shared:t1']).toEqual([360, 576]);

      liveSheetY.value = 220;
      ctrl.onChangeSettled(2, 220);
      await act(async () => {
        tree.update(renderWs());
      });
      recordHeights();
      expect(heightHistory).toEqual({
        'shared:t1': [360, 576, 136],
        'shared:t2': [360, 576, 136],
        'shared:t3': [360, 576, 136],
      });

      // 4) 停稳后立即切换到 t2：t2 已处于最终精确高度 136，0 次额外重排
      await act(async () => {
        findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
      });
      recordHeights();
      expect(heightHistory['shared:t2']).toEqual([360, 576, 136]);

      // 5) 卸载清理：在途未完成拖拽的定时器全部作废
      ctrl.onDragStart();
      liveSheetY.value = 500;
      ctrl.onDragEnd(500);
      ctrl.dispose();
      await act(async () => {
        tree.unmount();
      });
      jest.advanceTimersByTime(2000);
      expect(settledY).toBe(220);
    } finally {
      jest.useRealTimers();
    }
  });

  test('WorkspaceBody 联调回归：内网提示条拖拽期冻结 + Gorhom finalize 取消停在 530 仅 1 次提交且后续旧档同步不跳回 644', async () => {
    jest.useFakeTimers();
    try {
      const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
        if (!styleProp) return {};
        if (Array.isArray(styleProp)) {
          return Object.assign({}, ...styleProp.map(flattenStyle));
        }
        return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
      };

      const lanRawTab = {
        id: 'lan1',
        url: 'http://192.168.1.50:3000/dashboard',
        title: 'LAN Dashboard',
      };
      mockUseCobrowserTabs.mockReturnValue(
        makeHookState([lanRawTab], {
          conversationId: 'conv-lan-finalize',
          remoteSelectedKey: 'shared:lan1',
        }),
      );
      const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
        seq: 1,
        layout: {
          active_mode: 'cobrowser',
          cobrowser: { open: true },
        },
      })!;

      const liveSheetY = { value: 644 } as SharedValue<number>;
      let settledY: number | undefined = 644;
      const commitLog: Array<number | undefined> = [];
      const ctrl = createCobrowserSheetSettleController({
        onCommit: (next) => {
          settledY = next;
          commitLog.push(next);
        },
        readLiveVisualTopY: () => liveSheetY.value,
      });
      ctrl.syncInitialOrLayout(644, { force: true });
      commitLog.length = 0;

      const renderWs = () => (
        <WorkspaceBody
          layout={layout}
          conversationId="conv-lan-finalize"
          workspaceVisible
          topInset={84}
          bottomInset={230}
          viewportBottomInset={230}
          sheetTopY={liveSheetY}
          sheetTopYMax={644}
          settledSheetTopY={settledY}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderWs());
      });

      const readHeight = () =>
        Number(
          flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:lan1' }).props.style)
            .height,
        );
      const hasBanner = () => tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length > 0;
      const readFadeTopY = () => {
        const st = flattenStyle(
          tree.root.findAllByProps({ testID: 'collab-workspace-bottom-fade' })[0].props.style,
        );
        return (st.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      };

      // 初始停稳 644：内网提示条显示，高度 = 644 - (84 + 44) = 516
      expect(hasBanner()).toBe(true);
      expect(readHeight()).toBe(516);

      // 1) 拖拽 644 -> 128（越过提示条遮挡线）-> 530 后被 Gorhom finalize 取消：
      //    拖拽中底部渐变实时跟手，但提示条绝不中途卸载、视口高度全程 516（0 次重排）
      ctrl.onDragStart();
      for (const y of [400, 128, 320, 530]) {
        liveSheetY.value = y;
        await act(async () => {
          tree.update(renderWs());
        });
        expect(readFadeTopY()).toBe(y - 96);
        expect(hasBanner()).toBe(true);
        expect(readHeight()).toBe(516);
      }

      // finalize 取消，抽屉实际停在 530
      ctrl.onDragEnd(530);
      jest.advanceTimersByTime(COBROWSER_SHEET_REST_CONFIRM_MS + 10);
      await act(async () => {
        tree.update(renderWs());
      });
      expect(commitLog).toEqual([530]);
      expect(hasBanner()).toBe(true);
      expect(readHeight()).toBe(530 - 128); // 402

      // 2) 后续非强制布局同步传入旧档位 644：绝不跳回 644，提交总数仍严格为 1 次！
      ctrl.syncInitialOrLayout(644, { force: false });
      await act(async () => {
        tree.update(renderWs());
      });
      expect(commitLog).toEqual([530]);
      expect(readHeight()).toBe(402);

      ctrl.dispose();
      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('WorkspaceBody 真实渲染链（iOS 26+）：点击网站气泡展开三浮岛具备无 mask 的 BouncyGlassCard + 可见衬底、图标与地址，且不改网页视口高度', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const origOs = Platform.OS;
    const origVer = Platform.Version;
    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      Object.defineProperty(Platform, 'Version', { value: '26.1', configurable: true });

      mockUseCobrowserTabs.mockReturnValue(
        makeHookState(FOUR_RAW_TABS.slice(0, 2), {
          conversationId: 'conv-ios26-chain',
          remoteSelectedKey: 'shared:t1',
        }),
      );
      const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
        seq: 1,
        layout: {
          active_mode: 'cobrowser',
          cobrowser: { open: true },
        },
      })!;
      const liveSheetY = { value: 660 } as SharedValue<number>;

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceBody
            layout={layout}
            conversationId="conv-ios26-chain"
            workspaceVisible
            topInset={84}
            bottomInset={192}
            viewportBottomInset={192}
            sheetTopY={liveSheetY}
            sheetTopYMax={660}
            settledSheetTopY={660}
          />,
        );
      });

      const heightBefore = Number(
        flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style)
          .height,
      );
      expect(heightBefore).toBe(576);

      // 0) 底部网站标签胶囊在 iOS 26+ 使用 BouncyGlassCard interactive（无 mask、无不透明背景）
      const tabPillHosts = tree.root.findAll(
        (n) =>
          n.props?.testID === 'collab-tab-pill-cobrowser:shared:t1' &&
          n.props?.cornerRadius !== undefined &&
          n.props?.interactive === true,
      );
      expect(tabPillHosts.length).toBeGreaterThan(0);
      expect(tabPillHosts[0].props.cornerRadius).toBe(14);
      const tabPillHostStyle = flattenStyle(tabPillHosts[0].props.style);
      expect(tabPillHostStyle.backgroundColor).toBeUndefined();
      expect(tabPillHostStyle.overflow).toBeUndefined();

      // 点击网站标签气泡展开三浮岛工具栏
      await act(async () => {
        findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
      });

      // 1) 工具栏处于 WorkspaceBody 最顶层（zIndex 6, opacity 1, translateY 608），TabIndicator 隐藏让位
      const dockWrap = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
      const dockWrapStyle = flattenStyle(dockWrap.props.style);
      expect(Number(dockWrapStyle.zIndex)).toBe(6);
      expect(dockWrapStyle.opacity).toBe(1);
      expect((dockWrapStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY).toBe(608);

      const dockCard = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar-card' });
      expect(flattenStyle(dockCard.props.style).opacity).toBe(1);

      // 2) 左右单圆钮复用 AnimatedCircleButton（原生 BouncyButtonNative + SF Symbol，剥离 backgroundColor/border），
      //    中间地址胶囊复用 CrossPlatformGlassCapsule（无 mask 的 BouncyGlassCard interactive=true + 图标/域名地址）
      const leftBtnNative = tree.root.findAll(
        (n) => n.props?.testID === 'cobrowser-back-btn' && n.props?.sfSymbolName === 'chevron.backward',
      );
      expect(leftBtnNative.length).toBeGreaterThan(0);
      const rightBtnNative = tree.root.findAll(
        (n) => n.props?.testID === 'cobrowser-collapse-btn' && n.props?.sfSymbolName === 'chevron.down',
      );
      expect(rightBtnNative.length).toBeGreaterThan(0);

      const centerHosts = tree.root.findAll(
        (n) =>
          n.props?.testID === 'cobrowser-center-island' &&
          n.props?.style !== undefined &&
          n.props?.cornerRadius !== undefined &&
          n.props?.interactive === true,
      );
      expect(centerHosts.length).toBeGreaterThan(0);
      const centerHost = centerHosts[0];
      const centerHostStyle = flattenStyle(centerHost.props.style);
      expect(centerHost.props.cornerRadius).toBe(22);
      expect(Number(centerHostStyle.height)).toBe(44);
      expect(centerHostStyle.overflow).toBeUndefined();
      expect(centerHostStyle.borderRadius).toBeUndefined();
      expect(Number(centerHostStyle.shadowOpacity)).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-bar' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-collapse-btn' }).length).toBeGreaterThan(0);
      expect(collectAllText(tree)).toContain('1.example.com');

      // 3) 展开工具栏绝不改变网页视口高度，且触摸网页仍不抢触摸并收起回标签气泡
      const heightAfter = Number(
        flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style)
          .height,
      );
      expect(heightAfter).toBe(576);

      let captureRet: unknown;
      await act(async () => {
        captureRet = tree.root
          .findByProps({ testID: 'cobrowser-web-viewport-shared:t1' })
          .props.onStartShouldSetResponderCapture();
      });
      expect(captureRet).toBe(false);
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');
      expect(
        tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
      ).toBe('box-none');

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      Object.defineProperty(Platform, 'Version', { value: origVer, configurable: true });
    }
  });

  test('CoBrowser 抽屉上沿左右圆角外侧 bottomFadeOverhang 与 bottomFade 末档色精确衔接（亮/暗主题 + 多抽屉高度），非浏览器模式与 pending 保持实色回归', async () => {
    const appColors = require('../src/theme/appColors');
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const linearGradientModule = require('react-native-linear-gradient');
    const LinearGradientComp = linearGradientModule.default || linearGradientModule;

    try {
      for (const isDark of [false, true]) {
        mockWorkspaceThemeIsDark = isDark;
        const themeColors = isDark ? appColors.darkColors : appColors.lightColors;
        const expectedCobrowserFade = appColors.cobrowserWorkspaceFadeGradient(themeColors);
        const expectedStandardFade = appColors.collabWorkspaceFadeGradient(themeColors);

        // 1) CoBrowser 模式下遍历 peek / mid / max 三个抽屉高度：
        //    bottomFadeOverhang 背景色必须精确等于 cobrowserFadeColors 末档（0.50 alpha），绝不能回退为 100% 实色 drawerBackground，
        //    且与 bottomFade 共享同一 translateY（= sheetTopY - 96）与 zIndex: 4，top 精确等于 96（从 sheet 顶沿向下衔接圆角外侧）。
        const cobrowserLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
          seq: 1,
          layout: {
            active_mode: 'cobrowser',
            cobrowser: { open: true },
          },
        })!;

        for (const sheetY of [660, 480, 300]) {
          mockUseCobrowserTabs.mockReturnValue(
            makeHookState(FOUR_RAW_TABS.slice(0, 1), {
              conversationId: 'conv-corner-seam',
              remoteSelectedKey: 'shared:t1',
            }),
          );

          const sheetTopY = { value: sheetY } as SharedValue<number>;
          let tree!: TestRenderer.ReactTestRenderer;
          await act(async () => {
            tree = TestRenderer.create(
              <WorkspaceBody
                conversationId="conv-corner-seam"
                layout={cobrowserLayout}
                workspaceVisible
                onSelectTab={jest.fn()}
                topInset={84}
                bottomInset={192}
                viewportBottomInset={192}
                sheetTopY={sheetTopY}
                sheetTopYMax={660}
                settledSheetTopY={sheetY}
              />,
            );
          });

          const fadeNode = tree.root.findByProps({ testID: 'collab-workspace-bottom-fade' });
          const overhangNode = tree.root.findByProps({
            testID: 'collab-workspace-bottom-fade-overhang',
          });
          const gradNode = fadeNode.findByType(LinearGradientComp);
          expect(gradNode.props.colors).toEqual(expectedCobrowserFade);

          const fadeStyle = flattenStyle(fadeNode.props.style);
          const overhangStyle = flattenStyle(overhangNode.props.style);
          expect(overhangNode.props.pointerEvents).toBe('none');
          expect(overhangStyle.zIndex).toBe(4);
          expect(overhangStyle.top).toBe(fadeStyle.height);
          expect(overhangStyle.transform).toEqual(fadeStyle.transform);
          expect((overhangStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY).toBe(
            sheetY - 96,
          );
          // 关键断言：末档衔接无 0.50→1.00 亮度断层
          expect(overhangStyle.backgroundColor).toBe(
            expectedCobrowserFade[expectedCobrowserFade.length - 1],
          );
          expect(overhangStyle.backgroundColor).not.toBe(themeColors.drawerBackground);

          await act(async () => {
            tree.unmount();
          });
        }

        // 2) 非 CoBrowser 模式（cowriter）与 pending 态仍保持 100% 实色 drawerBackground 堵头，防止文档/流程图正文穿透圆角缺口
        const cowriterLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
          seq: 2,
          layout: {
            active_mode: 'cowriter',
            cowriter: { open: true, tabs: ['doc-1'], active_tab: 'doc-1' },
          },
        })!;
        let cowriterTree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          cowriterTree = TestRenderer.create(
            <WorkspaceBody
              conversationId="conv-corner-cowriter"
              layout={cowriterLayout}
              workspaceVisible
              onSelectTab={jest.fn()}
              topInset={84}
              bottomInset={192}
              viewportBottomInset={192}
              sheetTopY={{ value: 600 } as SharedValue<number>}
              sheetTopYMax={660}
            />,
          );
        });
        const cowriterFade = cowriterTree.root.findByProps({
          testID: 'collab-workspace-bottom-fade',
        });
        const cowriterOverhang = cowriterTree.root.findByProps({
          testID: 'collab-workspace-bottom-fade-overhang',
        });
        expect(cowriterFade.findByType(LinearGradientComp).props.colors).toEqual(
          expectedStandardFade,
        );
        expect(flattenStyle(cowriterOverhang.props.style).backgroundColor).toBe(
          themeColors.drawerBackground,
        );
        await act(async () => {
          cowriterTree.unmount();
        });

        let pendingTree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          pendingTree = TestRenderer.create(
            <WorkspaceBody
              conversationId="conv-corner-pending"
              layout={cobrowserLayout}
              pending
              workspaceVisible
              onSelectTab={jest.fn()}
              topInset={84}
              bottomInset={192}
              viewportBottomInset={192}
              sheetTopY={{ value: 600 } as SharedValue<number>}
              sheetTopYMax={660}
            />,
          );
        });
        const pendingOverhang = pendingTree.root.findByProps({
          testID: 'collab-workspace-bottom-fade-overhang',
        });
        expect(flattenStyle(pendingOverhang.props.style).backgroundColor).toBe(
          themeColors.drawerBackground,
        );
        await act(async () => {
          pendingTree.unmount();
        });
      }
    } finally {
      mockWorkspaceThemeIsDark = false;
    }
  });

  test('同实例重渲染 hooks 顺序严格恒定：pending true↔false、空/有 tab、浏览器工具栏展开/编辑/收起、授权撤销恢复与切会话均不报 Rendered more hooks', async () => {
    const liveSheetY = { value: 660 } as SharedValue<number>;
    const cobrowserLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: {
        active_mode: 'cobrowser',
        cowriter: { open: true, doc_ids: ['doc-hooks'] },
        cobrowser: { open: true },
      },
    })!;
    const tabsConv1 = [
      { id: 't1', url: 'https://1.example.com/start', title: 'Site 1' },
      { id: 't2', url: 'https://2.example.com/start', title: 'Site 2' },
    ];
    const tabsConv2 = [{ id: 't1', url: 'https://3.example.com/start', title: 'Site 3' }];
    const emptyHookState = (convId: string) =>
      makeHookState([], { conversationId: convId, remoteSelectedKey: null });
    const revokedHookState = (convId: string) => {
      const revoked = mergeCobrowserTabs({
        conversationId: convId,
        devices: CATALOG,
        sharedTabs: [
          {
            shared_tab_id: 't1',
            conversation_id: convId,
            canonical_url: 'flops://newtab',
            title: 'Non-loadable Tab',
            instances: [],
          },
        ],
        legacyWindows: [],
      });
      const tabByKey: Record<string, CobrowserTabItem> = {};
      for (const t of revoked.tabs) tabByKey[t.key] = t;
      return makeHookState([], {
        conversationId: convId,
        tabs: revoked.tabs,
        tabKeys: revoked.tabs.map((t) => t.key),
        tabByKey,
        remoteSelectedKey: 'shared:t1',
      });
    };

    const renderInstance = (opts: {
      convId: string;
      layout: typeof EMPTY_COLLAB_LAYOUT;
      pending: boolean;
      workspaceVisible: boolean;
    }) => (
      <WorkspaceBody
        conversationId={opts.convId}
        layout={opts.layout}
        pending={opts.pending}
        workspaceVisible={opts.workspaceVisible}
        onSelectTab={jest.fn()}
        topInset={84}
        bottomInset={192}
        viewportBottomInset={192}
        sheetTopY={liveSheetY}
        sheetTopYMax={660}
        settledSheetTopY={660}
      />
    );

    // 1) 首帧以 pending=true + EMPTY_COLLAB_LAYOUT 挂载（复现真机乐观展开首帧）
    mockUseCobrowserTabs.mockReturnValue(emptyHookState('conv-hooks-1'));
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: EMPTY_COLLAB_LAYOUT,
          pending: true,
          workspaceVisible: true,
        }),
      );
    });
    expect(tree.root.findAllByProps({ testID: 'collab-tab-indicator' })).toHaveLength(0);

    // 2) 同实例 pending: true -> false（空 tab 状态）—— 此前此处触发 Rendered more hooks 崩溃
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: EMPTY_COLLAB_LAYOUT,
          pending: false,
          workspaceVisible: true,
        }),
      );
    });

    // 3) 同实例切为有 CoBrowser 标签，展开底部三浮岛 -> 进入地址编辑 -> 取消编辑 -> 收起三浮岛
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(tabsConv1, { conversationId: 'conv-hooks-1', remoteSelectedKey: 'shared:t1' }),
    );
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: cobrowserLayout,
          pending: false,
          workspaceVisible: true,
        }),
      );
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');

    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');

    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(true);

    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');

    // 4) 同实例收起/重开工作区、切到非浏览器文档页再切回、授权撤销再恢复
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: cobrowserLayout,
          pending: false,
          workspaceVisible: false,
        }),
      );
    });
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: cobrowserLayout,
          pending: false,
          workspaceVisible: true,
        }),
      );
    });

    mockUseCobrowserTabs.mockReturnValue(revokedHookState('conv-hooks-1'));
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-1',
          layout: cobrowserLayout,
          pending: false,
          workspaceVisible: true,
        }),
      );
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

    // 5) 同实例切会话经历 pending: false -> true -> false 并恢复有授权标签
    mockUseCobrowserTabs.mockReturnValue(emptyHookState('conv-hooks-2'));
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-2',
          layout: EMPTY_COLLAB_LAYOUT,
          pending: true,
          workspaceVisible: true,
        }),
      );
    });
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(tabsConv2, { conversationId: 'conv-hooks-2', remoteSelectedKey: 'shared:t1' }),
    );
    await act(async () => {
      tree.update(
        renderInstance({
          convId: 'conv-hooks-2',
          layout: cobrowserLayout,
          pending: false,
          workspaceVisible: true,
        }),
      );
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' }).length).toBeGreaterThan(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('超过 8 个标签（横滚指示器）：ScrollView 滚动偏移实时同步至小胶囊展开起点偏置 collapsedPillOffsetXSV', async () => {
    const manyTabs = Array.from({ length: 10 }, (_, idx) => ({
      id: `t${idx + 1}`,
      url: `https://site${idx + 1}.example.com/page`,
      title: `Site ${idx + 1}`,
    }));
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(manyTabs, { conversationId: 'conv-10tabs', remoteSelectedKey: 'shared:t9' }),
    );
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: {
        active_mode: 'cobrowser',
        cobrowser: { open: true },
      },
    })!;
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={layout}
          conversationId="conv-10tabs"
          topInset={84}
          bottomInset={180}
          viewportBottomInset={220}
          sheetTopY={{ value: 460 } as never}
          sheetTopYMax={660}
          settledSheetTopY={460}
        />,
      );
    });

    // 10 个标签（> MAX_STATIC_TABS=8）启用横向 ScrollView 指示器
    const scrollCluster = tree.root.find(
      (n) =>
        n.props?.testID === 'collab-tab-indicator-cluster' &&
        typeof n.props?.onScroll === 'function',
    );
    const rowWithLayout = tree.root.find(
      (n) =>
        n.props?.testID === 'collab-tab-indicator-scroll-row' &&
        typeof n.props?.onLayout === 'function',
    );
    // 找到直接包裹活跃胶囊且挂载 handleActivePillLayout 的 Reanimated.View
    const activePill = tree.root.findByProps({ testID: 'collab-tab-pill-cobrowser:shared:t9' });
    let pillLayoutHost = activePill.parent;
    while (pillLayoutHost && typeof pillLayoutHost.props?.onLayout !== 'function') {
      pillLayoutHost = pillLayoutHost.parent;
    }
    expect(pillLayoutHost).toBeTruthy();

    // 触发 ScrollView 视口宽（393）、内部行起点（rowX=12）、第 9 个胶囊布局（x=340, width=140）与横滚偏移（scrollX=127）
    await act(async () => {
      scrollCluster.props.onLayout({ nativeEvent: { layout: { width: 393, height: 40 } } });
      rowWithLayout.props.onLayout({ nativeEvent: { layout: { x: 12, y: 0, width: 520, height: 28 } } });
      pillLayoutHost!.props.onLayout({ nativeEvent: { layout: { x: 340, y: 0, width: 140, height: 28 } } });
      scrollCluster.props.onScroll({ nativeEvent: { contentOffset: { x: 127, y: 0 } } });
    });

    // 验证 CobrowserBottomDock 收到的共享 collapsedPillOffsetXSV 与 collapsedPillWidthSV 精确匹配：
    // pillViewportCenter = 12 + 340 + 70 - 127 = 295, viewportCenter = 196.5 => +98.5pt
    const dockNode = tree.root.findByType(CobrowserBottomDock);
    expect(dockNode.props.collapsedPillWidthSV.value).toBe(140);
    expect(dockNode.props.collapsedPillOffsetXSV.value).toBeCloseTo(98.5, 5);

    // 继续横滚到 scrollX=220，偏置实时更新为 295 - 93 - 196.5 = +5.5pt
    await act(async () => {
      scrollCluster.props.onScroll({ nativeEvent: { contentOffset: { x: 220, y: 0 } } });
    });
    expect(dockNode.props.collapsedPillOffsetXSV.value).toBeCloseTo(5.5, 5);

    await act(async () => {
      tree.unmount();
    });
  });

  test('切标签复用 CobrowserBottomDock 零冷重建、onLoadProgress 走 SharedValue 零重渲风暴且后台页隔离辅助功能/触摸', async () => {
    const rawTabs = [
      { id: 't1', url: 'https://remy.example.com/scene', title: 'Scene 1' },
      { id: 't2', url: 'https://apple.example.com/home', title: 'Site 2' },
      { id: 't3', url: 'https://docs.example.com/guide', title: 'Docs 3' },
    ];
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(rawTabs, { conversationId: 'conv-perf', remoteSelectedKey: 'shared:t1' }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);
    const liveSheetY = { value: 640 } as unknown as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-perf"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={220}
          sheetTopY={liveSheetY}
          sheetTopYMax={640}
          settledSheetTopY={640}
        />,
      );
    });

    const dockBefore = tree.root.findByType(CobrowserBottomDock);
    const initialProgressSV = dockBefore.props.progressSV;
    expect(initialProgressSV).toBeTruthy();

    // 连续触发 25 次 onLoadProgress：只更新 UI 线程 SharedValue，绝不触发 CobrowserBottomDock 重渲或重置
    const wv1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    await act(async () => {
      for (let step = 1; step <= 25; step += 1) {
        (wv1.latestProps.onLoadProgress as (e: unknown) => void)?.({
          nativeEvent: { progress: step / 25 },
        });
      }
    });
    expect(initialProgressSV.value).toBeCloseTo(1, 5);

    // 切换 t1 -> t2：t1 页容器立刻对辅助功能与触摸隐身，t2 接管活跃态，且 CobrowserBottomDock 保持同一实例挂载
    await act(async () => {
      findPressable(tree, 'collab-tab-dot-cobrowser:shared:t2').props.onPress();
    });
    const dockAfterT2 = tree.root.findByType(CobrowserBottomDock);
    expect(dockAfterT2.props.currentUrl).toContain('apple.example.com');
    const vp1 = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
    const vp2 = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t2' });
    expect(vp1.props.pointerEvents).toBe('none');
    expect(vp2.props.pointerEvents).toBe('auto');

    // 检查外层翻页轨道中非活跃页均设 accessibilityElementsHidden=true、pointerEvents='none'
    const findPageHost = (testID: string) => {
      let cur = tree.root.findByProps({ testID }).parent;
      while (cur && typeof cur.props?.accessibilityElementsHidden !== 'boolean') {
        cur = cur.parent;
      }
      return cur!;
    };
    const page1 = findPageHost('cobrowser-webview-page-shared:t1');
    const page2 = findPageHost('cobrowser-webview-page-shared:t2');
    expect(page1.props.accessibilityElementsHidden).toBe(true);
    expect(page1.props.pointerEvents).toBe('none');
    expect(page2.props.accessibilityElementsHidden).toBe(false);
    expect(page2.props.pointerEvents).toBe('auto');

    await act(async () => {
      tree.unmount();
    });
  });

  test('CobrowserBottomDock 待机态彻底 pointerEvents=none/禁用无障碍/零反点层且切主后零旧回调泄露、恢复正常交互', async () => {
    const liveSheetY = { value: 640 } as unknown as SharedValue<number>;
    const hostHeightSV = { value: 852 } as unknown as SharedValue<number>;
    const barHeightSV = { value: 44 } as unknown as SharedValue<number>;
    const infoOpenSV = { value: false } as unknown as SharedValue<boolean>;
    const addressEditingSV = { value: false } as unknown as SharedValue<boolean>;
    const toolbarProgressSV = { value: 1 } as unknown as SharedValue<number>;
    const progressSV = { value: 0 } as unknown as SharedValue<number>;
    const collapsedPillWidthSV = { value: 112 } as unknown as SharedValue<number>;
    const collapsedPillOffsetXSV = { value: 0 } as unknown as SharedValue<number>;
    const editProgressSV = { value: 0 } as unknown as SharedValue<number>;
    const editTransitionControlRef = { current: null };
    const addressInputRef = { current: null };

    const makeHandlers = (ownerIdentity: string) => ({
      current: {
        ownerIdentity,
        authEpoch: 1,
        processExitEpoch: 0,
        editSessionEpoch: 0,
        onToolbarCardLayout: jest.fn(),
        onAddressDraftChange: jest.fn(),
        onClearAddressDraft: jest.fn(),
        onSubmitAddress: jest.fn(),
        onCancelAddressEditor: jest.fn(),
        onOpenAddressEditor: jest.fn(),
        onExpandNavArrows: jest.fn(),
        onGoBack: jest.fn(),
        onGoForward: jest.fn(),
        onCollapseToolbar: jest.fn(),
        onReexpandToolbar: jest.fn(),
        isToolbarOpen: jest.fn(() => false),
        onResetToCanonical: jest.fn(),
        onReload: jest.fn(),
        onReloadOrStop: jest.fn(),
        onToggleInfo: jest.fn(),
        onCloseInfo: jest.fn(),
        onRefreshTabs: jest.fn(),
        onReleaseBackgroundTabs: jest.fn(),
        onToolbarInteract: jest.fn(),
      } satisfies CobrowserBottomDockHandlers,
    });

    const t1Handlers = makeHandlers('u1::conv-sb::t1');
    const standbyHandlers = makeHandlers('');
    standbyHandlers.current.authEpoch = -1;
    standbyHandlers.current.processExitEpoch = -1;
    standbyHandlers.current.editSessionEpoch = -1;
    const t2Handlers = makeHandlers('u1::conv-sb::t2');
    const t3Handlers = makeHandlers('u1::conv-sb::t3');

    const baseProps: CobrowserBottomDockProps = {
      ownerIdentity: 'u1::conv-sb::t1',
      authEpoch: 1,
      processExitEpoch: 0,
      editSessionEpoch: 0,
      activeSheetTopY: liveSheetY,
      hasSheetTopY: true,
      sheetTopYMax: 640,
      hostHeight: 852,
      bottomSafeInset: 34,
      followKeyboardWhenEditing: false,
      topInset: 84,
      viewportBottomInset: 220,
      hostHeightSV,
      barHeightSV,
      infoOpenSV,
      addressEditingSV,
      toolbarOpen: true,
      toolbarProgressSV,
      collapsedPillWidthSV,
      collapsedPillOffsetXSV,
      collapsedPillLabel: 'Tab 1',
      editProgressSV,
      editTransitionControlRef,
      infoOpen: false,
      addressEditing: false,
      addressEditClosing: false,
      navExpanded: false,
      addressDraft: '',
      addressError: null,
      addressInputRef,
      canGoBack: true,
      canGoForward: false,
      loading: false,
      progressSV,
      refreshing: false,
      showResetOrigin: false,
      allDevicesOffline: false,
      backgroundRetainedCount: 1,
      hasReleaseHandler: true,
      currentUrlDisplay: 'tab1.example.com',
      compactUrl: 'tab1.example.com',
      canonicalLoadUrl: 'https://tab1.example.com/a',
      currentUrl: 'https://tab1.example.com/a',
      deviceLine: 'MacBook Pro',
      isRemoteLan: false,
      isCleartextHttp: false,
      hasQueryOrFragment: false,
      standby: false,
      handlersRef: t1Handlers,
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<CobrowserBottomDock {...baseProps} />);
    });

    // 1) t1 展开态切入待机态（模拟切标签交接 1 帧，即使 toolbarProgressSV 仍非 0 且 infoOpen=true）：
    //    绝不能触发 collapseReexpandCatchOverlay，外层与内层必须彻底 pointerEvents='none' + 无障碍隐藏
    await act(async () => {
      tree.update(
        <CobrowserBottomDock
          {...baseProps}
          standby
          ownerIdentity=""
          authEpoch={-1}
          processExitEpoch={-1}
          editSessionEpoch={-1}
          toolbarOpen={false}
          infoOpen
          handlersRef={standbyHandlers}
        />,
      );
    });
    const dockOuterStandby = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' });
    const dockInnerStandby = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar-card' });
    expect(dockOuterStandby.props.pointerEvents).toBe('none');
    expect(dockOuterStandby.props.accessibilityElementsHidden).toBe(true);
    expect(dockOuterStandby.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(dockInnerStandby.props.pointerEvents).toBe('none');
    expect(
      tree.root.findAll((n) => n.props?.testID === 'cobrowser-collapse-reexpand-catch'),
    ).toHaveLength(0);
    expect(tree.root.findAll((n) => n.props?.testID === 'cobrowser-info-panel')).toHaveLength(0);
    expect(t1Handlers.current.onReexpandToolbar).not.toHaveBeenCalled();
    expect(t1Handlers.current.onCollapseToolbar).not.toHaveBeenCalled();

    // 2) 待机态交接给 t2 收起态：仍无反点层，且收起态本身继续对辅助功能隐藏
    toolbarProgressSV.value = 0;
    await act(async () => {
      tree.update(
        <CobrowserBottomDock
          {...baseProps}
          standby={false}
          ownerIdentity="u1::conv-sb::t2"
          currentUrlDisplay="tab2.example.com"
          compactUrl="tab2.example.com"
          currentUrl="https://tab2.example.com/b"
          toolbarOpen={false}
          infoOpen={false}
          handlersRef={t2Handlers}
        />,
      );
    });
    const dockOuterT2 = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' });
    expect(dockOuterT2.props.pointerEvents).toBe('none');
    expect(dockOuterT2.props.accessibilityElementsHidden).toBe(true);
    expect(
      tree.root.findAll((n) => n.props?.testID === 'cobrowser-collapse-reexpand-catch'),
    ).toHaveLength(0);

    // 3) 展开 t2 工具栏后，无障碍与交互恢复正常，点击收起按钮只触发 t2 回调，绝不误触 t1
    toolbarProgressSV.value = 1;
    await act(async () => {
      tree.update(
        <CobrowserBottomDock
          {...baseProps}
          standby={false}
          ownerIdentity="u1::conv-sb::t2"
          currentUrlDisplay="tab2.example.com"
          compactUrl="tab2.example.com"
          currentUrl="https://tab2.example.com/b"
          toolbarOpen
          handlersRef={t2Handlers}
        />,
      );
    });
    const dockOuterT2Expanded = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' });
    expect(dockOuterT2Expanded.props.accessibilityElementsHidden).toBe(false);
    expect(dockOuterT2Expanded.props.importantForAccessibility).toBe('auto');
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    expect(t2Handlers.current.onCollapseToolbar).toHaveBeenCalledTimes(1);
    expect(t1Handlers.current.onCollapseToolbar).not.toHaveBeenCalled();

    // 4) 同标签 t2 收起动画中途（collapseCatchActive=true）直接切主到 t3（不经 standby）：
    //    透明反点层必须在同一渲染帧立即卸载，不得挡住 t3 网页触摸
    toolbarProgressSV.value = 0.55;
    await act(async () => {
      tree.update(
        <CobrowserBottomDock
          {...baseProps}
          standby={false}
          ownerIdentity="u1::conv-sb::t2"
          currentUrlDisplay="tab2.example.com"
          compactUrl="tab2.example.com"
          currentUrl="https://tab2.example.com/b"
          toolbarOpen={false}
          handlersRef={t2Handlers}
        />,
      );
    });
    expect(
      tree.root.findAll((n) => n.props?.testID === 'cobrowser-collapse-reexpand-catch').length,
    ).toBeGreaterThan(0);

    await act(async () => {
      tree.update(
        <CobrowserBottomDock
          {...baseProps}
          standby={false}
          ownerIdentity="u1::conv-sb::t3"
          currentUrlDisplay="tab3.example.com"
          compactUrl="tab3.example.com"
          currentUrl="https://tab3.example.com/c"
          toolbarOpen={false}
          handlersRef={t3Handlers}
        />,
      );
    });
    expect(
      tree.root.findAll((n) => n.props?.testID === 'cobrowser-collapse-reexpand-catch'),
    ).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('WorkspaceBody 工具栏展开态切标签后：零透明反点层阻挡、共享展开进度归零、新页网页可触控且再点胶囊正确展开新标签地址', async () => {
    const rawTabs = [
      { id: 't1', url: 'https://remy.example.com/scene', title: 'Scene 1' },
      { id: 't2', url: 'https://apple.example.com/home', title: 'Site 2' },
    ];
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(rawTabs, {
        conversationId: 'conv-handoff',
        remoteSelectedKey: 'shared:t1',
        remoteSelectedRevision: 1,
      }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);
    const liveSheetY = { value: 640 } as unknown as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-handoff"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={220}
          sheetTopY={liveSheetY}
          sheetTopYMax={640}
          settledSheetTopY={640}
        />,
      );
    });

    // 1) 点击 t1 小胶囊展开工具栏
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    const dockExpanded = tree.root.findByType(CobrowserBottomDock);
    expect(dockExpanded.props.toolbarOpen).toBe(true);
    expect(dockExpanded.props.currentUrl).toContain('remy.example.com');

    // 2) 工具栏仍展开时，模拟远端 SSE 选中切换到 t2
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(rawTabs, {
        conversationId: 'conv-handoff',
        remoteSelectedKey: 'shared:t2',
        remoteSelectedRevision: 2,
      }),
    );
    await act(async () => {
      tree.update(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-handoff"
          workspaceVisible
          topInset={84}
          bottomInset={96}
          viewportBottomInset={220}
          sheetTopY={liveSheetY}
          sheetTopYMax={640}
          settledSheetTopY={640}
        />,
      );
    });

    // 断言：透明反点层绝未挂载，Dock 外层 pointerEvents='none'，共享进度归零，t2 网页视口可直接响应点击
    expect(
      tree.root.findAll((n) => n.props?.testID === 'cobrowser-collapse-reexpand-catch'),
    ).toHaveLength(0);
    const dockAfterSwitch = tree.root.findByType(CobrowserBottomDock);
    expect(dockAfterSwitch.props.toolbarOpen).toBe(false);
    expect(dockAfterSwitch.props.currentUrl).toContain('apple.example.com');
    expect(dockAfterSwitch.props.toolbarProgressSV.value).toBe(0);
    const dockOuterAfterSwitch = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' });
    expect(dockOuterAfterSwitch.props.pointerEvents).toBe('none');
    const vp2 = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t2' });
    expect(vp2.props.pointerEvents).toBe('auto');

    // 3) 再次点击 t2 小胶囊，正常展开 t2 工具栏并显示 t2 地址
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t2').props.onPress();
    });
    const dockT2Expanded = tree.root.findByType(CobrowserBottomDock);
    expect(dockT2Expanded.props.toolbarOpen).toBe(true);
    expect(dockT2Expanded.props.currentUrl).toContain('apple.example.com');

    await act(async () => {
      tree.unmount();
    });
  });

  test('地址编辑退出逃生口：伴随「已拦截跳转」提示时点右侧大×（含后台 epoch 漂移）或点网页/空白舞台均可可靠退出且不误触网页，提示×仍可独立关闭', async () => {
    const rawTabs = [
      { id: 't1', url: 'https://www.remy3d.cn/model/demo', title: 'demoData' },
    ];
    mockUseCobrowserTabs.mockReturnValue(
      makeHookState(rawTabs, {
        conversationId: 'conv-edit-escape',
        remoteSelectedKey: 'shared:t1',
        remoteSelectedRevision: 1,
      }),
    );
    const localLayout = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);
    const liveSheetY = { value: 420 } as unknown as SharedValue<number>;
    const onInputFocusChange = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          layout={localLayout}
          conversationId="conv-edit-escape"
          workspaceVisible
          followKeyboardWhenEditing
          hostHeight={852}
          bottomSafeInset={34}
          topInset={84}
          bottomInset={96}
          viewportBottomInset={220}
          sheetTopY={liveSheetY}
          sheetTopYMax={640}
          settledSheetTopY={420}
          onCobrowserInputFocusChange={onInputFocusChange}
        />,
      );
    });

    // 1) 触发非 HTTP 跳转拦截提示条（「已拦截跳转」）
    const wv1 = mockSimWebViewsByTestId['cobrowser-webview-shared:t1'][0];
    await act(async () => {
      const allowed = (
        wv1.latestProps.onShouldStartLoadWithRequest as (req: {
          url: string;
          isTopFrame?: boolean;
        }) => boolean
      )?.({ url: 'remy://open/demo', isTopFrame: true });
      expect(allowed).toBe(false);
    });
    expect(tree.root.findByProps({ testID: 'cobrowser-notice-banner' })).toBeTruthy();

    // 2) 展开工具栏并点击地址栏进入编辑态
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(tree.root.findByType(CobrowserBottomDock).props.addressEditing).toBe(true);

    // 3) 模拟编辑期间后台标签元数据刷新导致 authEpoch 漂移：右侧大 × 仍必须可靠退出编辑，绝不被 authEpoch 吞掉
    const dockDuringEdit = tree.root.findByType(CobrowserBottomDock);
    dockDuringEdit.props.handlersRef.current.authEpoch += 99;
    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
    });
    expect(tree.root.findByType(CobrowserBottomDock).props.addressEditing).toBe(false);

    // 4) 再次进入地址编辑态，点击网页本体或下方空白舞台（webStage）立即退出并消费该次触摸（return true，防误触网页链接）
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(tree.root.findByType(CobrowserBottomDock).props.addressEditing).toBe(true);
    const webStage = tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' });
    let captured = false;
    await act(async () => {
      captured = webStage.props.onStartShouldSetResponderCapture();
    });
    expect(captured).toBe(true);
    expect(tree.root.findByType(CobrowserBottomDock).props.addressEditing).toBe(false);

    // 5) 非编辑态点击 webStage 恒返回 false，零干扰正常网页交互；顶部「已拦截跳转」提示仍可正常点击关闭
    expect(webStage.props.onStartShouldSetResponderCapture()).toBe(false);
    const bannerCloseBtn = tree.root.find(
      (n) => n.props?.accessibilityLabel === '关闭提示' && typeof n.props?.onPress === 'function',
    );
    await act(async () => {
      bannerCloseBtn.props.onPress();
    });
    expect(tree.root.findAll((n) => n.props?.testID === 'cobrowser-notice-banner')).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });
});
