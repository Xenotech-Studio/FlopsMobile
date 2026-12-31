/**
 * CobrowserWebViewPage & CobrowserStatusPage 真实组件测试：
 *  - 已授权 http(s)/内网标签直接在上区挂载应用内 <WebView>，严守安全属性与零 Flops 授权头；
 *  - localhost、内部页、含 userinfo、危险协议绝不挂载 <WebView>；
 *  - 桌面端退出/离线、共享设备、无浏览器能力或无来源实例标签直接挂载 <WebView> 并在手机本机独立打开；
 *  - 页面内跳转（onShouldStartLoadWithRequest）与弹窗（onOpenWindow）按白名单放行/拦截；
 *  - 地址栏纯本地导航、输入校验与一键“原页”复位（不写回桌面/服务端）；
 *  - Android 物理返回键优先执行网页后退；iOS ATS 明文 HTTP 失败提供“改用 HTTPS 重试”；
 *  - 远端 canonical_url 更新时：未偏离则跟随，已本机跳转则给非侵入“同步查看”提示；
 *  - 账号切换强制通过 WebView key 重建并卸载清理 stopLoading；
 *  - CobrowserStatusPage 精确区分登录态、403、目录失败、无设备/离线/空态。
 */
import React from 'react';
import {
  AccessibilityInfo,
  Alert,
  AppState,
  BackHandler,
  Keyboard,
  NativeModules,
  Platform,
  Text,
  type AppStateStatus,
} from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  CobrowserStatusPage,
  CobrowserWebViewPage,
  resolveCobrowserAddressSubmitInput,
  type CobrowserStatusPageProps,
} from '../src/screens/chat/CobrowserWebViewPage';
import { COBROWSER_THEME_MESSAGE_TYPE } from '../src/utils/cobrowserPageTheme';
import { COBROWSER_NATIVE_INSET_TIMEOUT_MS } from '../src/utils/cobrowserNativeInset';
import { mergeCobrowserTabs, normalizeCobrowserDevices } from '../src/utils/cobrowserTabs';

const mockWebViewPropsLog: Array<Record<string, unknown>> = [];
const mockWebViewInstances: Array<{
  goBack: jest.Mock;
  goForward: jest.Mock;
  reload: jest.Mock;
  stopLoading: jest.Mock;
  injectJavaScript: jest.Mock;
}> = [];

let mockAppIsDark = false;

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
    GestureDetector: ({
      gesture,
      children,
    }: {
      gesture?: unknown;
      children: React.ReactNode;
    }) =>
      ReactLib.createElement(
        ReactLib.Fragment,
        null,
        ReactLib.isValidElement(children)
          ? ReactLib.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
              __gesture: gesture,
            })
          : children,
      ),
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
    default: {
      View: ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) =>
        ReactLib.createElement(View, { ...props, ref }),
      ),
      createAnimatedComponent: (Comp: unknown) => Comp,
    },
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
    useSharedValue: (v: unknown) => ReactLib.useRef({ value: v }).current,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    withDelay: (_delay: number, next: unknown) => next,
    withTiming: (v: unknown, _cfg?: unknown, cb?: (finished: boolean) => void) => {
      if (typeof cb === 'function') cb(true);
      return v;
    },
    withSpring: (v: unknown) => v,
  };
});

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('Ionicons', props);
  };
});

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return {
      colors: mockAppIsDark ? appColors.darkColors : appColors.lightColors,
      isDark: mockAppIsDark,
    };
  },
}));

jest.mock('react-native-webview', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MockWebView = ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    mockWebViewPropsLog.push(props);
    const methodsRef = ReactLib.useRef(null as null | {
      goBack: jest.Mock;
      goForward: jest.Mock;
      reload: jest.Mock;
      stopLoading: jest.Mock;
      injectJavaScript: jest.Mock;
    });
    if (!methodsRef.current) {
      methodsRef.current = {
        goBack: jest.fn(),
        goForward: jest.fn(),
        reload: jest.fn(),
        stopLoading: jest.fn(),
        injectJavaScript: jest.fn(),
      };
      mockWebViewInstances.push(methodsRef.current);
    }
    ReactLib.useImperativeHandle(ref, () => methodsRef.current);
    return ReactLib.createElement(View, { testID: props.testID || 'mock-webview' });
  });
  return { WebView: MockWebView };
});

const OWNED_CATALOG = normalizeCobrowserDevices([
  {
    device_id: 'dev-mac',
    device_name: 'MacBook Pro',
    online: true,
    shared: false,
    capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
  },
]);

function makeTab(url: string, extra: Record<string, unknown> = {}) {
  return mergeCobrowserTabs({
    conversationId: 'conv-1',
    devices: OWNED_CATALOG,
    sharedTabs: [
      {
        shared_tab_id: 't1',
        conversation_id: 'conv-1',
        canonical_url: url,
        title: 'Test Page',
        instances: [{ device_id: 'dev-mac' }],
        ...extra,
      },
    ],
    legacyWindows: [],
  }).tabs[0];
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

const ONLINE_SUMMARY = {
  kind: 'online' as const,
  label: 'MacBook Pro 在线',
  onlineCount: 1,
  offlineCount: 0,
};

describe('CobrowserWebViewPage: 安全隔离、导航/弹窗拦截与地址栏', () => {
  beforeEach(() => {
    mockAppIsDark = false;
    mockWebViewPropsLog.length = 0;
    mockWebViewInstances.length = 0;
  });

  test('已授权公网 HTTPS 标签直接挂载 WebView，严守 Cookie/文件隔离且零 Flops 授权头', async () => {
    const tab = makeTab('https://docs.example.com/guide?ref=1#intro');
    const onLiveTitleChange = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onLiveTitleChange={onLiveTitleChange}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    expect(mockWebViewPropsLog.length).toBeGreaterThan(0);
    const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
    expect(wvProps.source).toEqual({ uri: 'https://docs.example.com/guide?ref=1#intro' });
    // 绝不附带任何 Authorization / Cookie 头
    expect((wvProps.source as Record<string, unknown>).headers).toBeUndefined();
    expect(wvProps.sharedCookiesEnabled).toBe(false);
    expect(wvProps.allowFileAccess).toBe(false);
    expect(wvProps.allowFileAccessFromFileURLs).toBe(false);
    expect(wvProps.allowUniversalAccessFromFileURLs).toBe(false);
    expect(wvProps.geolocationEnabled).toBe(false);
    expect(wvProps.originWhitelist).toEqual(['*']);
    expect(wvProps.mediaPlaybackRequiresUserAction).toBe(true);
    expect(wvProps.dataDetectorTypes).toBe('none');

    // 导航回调实时回传网页标题
    act(() => {
      (wvProps.onNavigationStateChange as (s: Record<string, unknown>) => void)({
        url: 'https://docs.example.com/guide?ref=1#intro',
        title: 'Flops Guide',
        canGoBack: true,
        canGoForward: false,
        loading: false,
      });
    });
    expect(onLiveTitleChange).toHaveBeenCalledWith('shared:t1', 'Flops Guide');

    // 底部临时地址栏默认常驻预挂但收起禁触摸；再次点击当前网站标签（toolbarToggleNonce 递增）后展开并交互
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onLiveTitleChange={onLiveTitleChange}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    act(() => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });
    const text = collectAllText(tree);
    expect(text).toContain('https://docs.example.com/guide?ref=1#intro');
    expect(text).toContain('独立登录态与 Cookie');
    expect(text).toContain('不附带 Flops 授权');

    // 卸载时调用 stopLoading 释放资源
    const instance = mockWebViewInstances[0];
    await act(async () => {
      tree.unmount();
    });
    expect(instance.stopLoading).toHaveBeenCalled();
  });

  test.each([
    ['remote_loopback', 'http://localhost:3000/app', {}],
    ['internal', 'flops://newtab', {}],
    ['credentials_embedded', 'https://alice:secret@example.com/private', {}],
    ['dangerous', 'javascript:alert(1)', {}],
  ])('%s 标签绝不挂载 <WebView>，且诚实说明原因（不泄露敏感凭据）', async (_label, url, extra) => {
    const tab = makeTab(url, extra);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    expect(mockWebViewPropsLog).toHaveLength(0);
    const text = collectAllText(tree);
    expect(text).not.toContain('secret');

    await act(async () => {
      tree.unmount();
    });
  });

  test.each([
    ['missing_source', 'https://docs.example.com/orphan', { instances: [] }],
    ['shared_device', 'https://docs.example.com/shared', { instances: [{ device_id: 'mac-2@shared:u2' }] }],
    ['absent_device', 'https://docs.example.com/exited', { instances: [{ device_id: 'dev-exited-mac' }] }],
  ])('%s 标签直接挂载本地 <WebView> 独立打开，不因缺少在线来源设备而禁用', async (_label, url, extra) => {
    const tab = makeTab(url, extra);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={{
            kind: 'no_browser_device',
            label: '桌面端未在线',
            onlineCount: 0,
            offlineCount: 0,
          }}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    expect(mockWebViewPropsLog.length).toBeGreaterThan(0);
    const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
    expect(wvProps.source).toEqual({ uri: url });
    expect(wvProps.sharedCookiesEnabled).toBe(false);

    await act(async () => {
      tree.unmount();
    });
  });

  test('onShouldStartLoadWithRequest 与 onOpenWindow 严格拦截危险/内部/localhost/userinfo 并放行安全弹窗页内打开', async () => {
    const tab = makeTab('https://docs.example.com/home');
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    const latestWv = () => mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
    const shouldStart = latestWv().onShouldStartLoadWithRequest as (r: {
      url: string;
      isTopFrame?: boolean;
    }) => boolean;

    expect(shouldStart({ url: 'https://example.org/next', isTopFrame: true })).toBe(true);
    expect(shouldStart({ url: 'about:blank', isTopFrame: false })).toBe(true);
    let r1 = true;
    let r2 = true;
    let r3 = true;
    act(() => {
      r1 = shouldStart({ url: 'flops://deep-link', isTopFrame: true });
      r2 = shouldStart({ url: 'javascript:alert(1)', isTopFrame: true });
      r3 = shouldStart({ url: 'http://127.0.0.1:8080/admin', isTopFrame: true });
    });
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(r3).toBe(false);

    // 拦截危险弹窗，保持当前网址不变
    act(() => {
      (latestWv().onOpenWindow as (e: { nativeEvent: { targetUrl: string } }) => void)({
        nativeEvent: { targetUrl: 'tel:10086' },
      });
    });
    expect(latestWv().source).toEqual({ uri: 'https://docs.example.com/home' });
    expect(collectAllText(tree)).toContain('已拦截弹窗地址');

    // 安全 https 弹窗在当前 WebView 内本地打开
    act(() => {
      (latestWv().onOpenWindow as (e: { nativeEvent: { targetUrl: string } }) => void)({
        nativeEvent: { targetUrl: 'https://popup.example.com/auth' },
      });
    });
    expect(latestWv().source).toEqual({ uri: 'https://popup.example.com/auth' });

    await act(async () => {
      tree.unmount();
    });
  });

  test('地址栏本地导航校验危险地址，合法跳转后支持一键“原页”复位，远端跳转时弹窗不粗暴打断', async () => {
    const tab1 = makeTab('https://docs.example.com/origin');
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab1}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    // 先唤出默认收起的底部临时地址栏，再打开地址栏并尝试输入 localhost → 拒绝加载并报错
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab1}
          accountKey="u1|https://flops.test"
          isFocused
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    act(() => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    const input = tree.root.findByProps({ testID: 'cobrowser-address-input' });
    act(() => {
      input.props.onChangeText('http://localhost:3000');
    });
    act(() => {
      findPressable(tree, 'cobrowser-address-go-btn').props.onPress();
    });
    expect(collectAllText(tree)).toContain('远端电脑');
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/origin',
    });

    // 输入合法无协议域名 → 自动补 https:// 并在本机跳转
    act(() => {
      tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.onChangeText('news.ycombinator.com');
    });
    act(() => {
      findPressable(tree, 'cobrowser-address-go-btn').props.onPress();
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://news.ycombinator.com/',
    });

    // 远端桌面端把该标签跳到了新地址 → 弹出非侵入“同步查看”提示，不强行打断本机页面
    const tab2 = makeTab('https://docs.example.com/remote-updated');
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab2}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://news.ycombinator.com/',
    });
    expect(collectAllText(tree)).toContain('桌面端已将此标签跳转到新地址');

    // 点击“同步查看”切换到远端新地址
    act(() => {
      findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/remote-updated',
    });

    await act(async () => {
      tree.unmount();
    });
  });

  test('Android 物理返回键在可后退时拦截并调用 WebView.goBack()，不可后退时放行', async () => {
    const origOS = Platform.OS;
    let backListener: (() => boolean) | null = null;
    const addSpy = jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_ev, cb) => {
      backListener = cb as () => boolean;
      return { remove: jest.fn() };
    });
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

    try {
      const tab = makeTab('https://docs.example.com/a');
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            isFocused
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      expect(backListener).not.toBeNull();
      expect(backListener!()).toBe(false);

      const latestWv = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      act(() => {
        (latestWv.onNavigationStateChange as (s: Record<string, unknown>) => void)({
          url: 'https://docs.example.com/b',
          title: 'B',
          canGoBack: true,
          canGoForward: false,
          loading: false,
        });
      });

      expect(backListener!()).toBe(true);
      expect(mockWebViewInstances[0].goBack).toHaveBeenCalledTimes(1);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      addSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: origOS, configurable: true });
    }
  });

  test('iOS ATS 拦截明文公网 HTTP 时展示诚实提示并支持一键“改用 HTTPS 重试”', async () => {
    const origOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });

    try {
      const tab = makeTab('http://legacy-site.example.com/page');
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            isFocused
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      const latestWv = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      act(() => {
        (latestWv.onError as (e: { nativeEvent: Record<string, unknown> }) => void)({
          nativeEvent: {
            code: -1022,
            description: 'The resource could not be loaded because the App Transport Security policy requires the use of a secure connection.',
            url: 'http://legacy-site.example.com/page',
          },
        });
      });

      expect(collectAllText(tree)).toContain('ATS');
      act(() => {
        findPressable(tree, 'cobrowser-https-upgrade-btn').props.onPress();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://legacy-site.example.com/page',
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOS, configurable: true });
    }
  });

  test('公网明文 HTTP 网页直接以 http:// 加载不自动改写为 HTTPS，展示可关闭的非阻断明文风险提示', async () => {
    const tab = makeTab('http://legacy-only.example.com/report?v=1');
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          isFocused
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    const latestWv = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
    expect(latestWv.source).toEqual({ uri: 'http://legacy-only.example.com/report?v=1' });

    const banner = tree.root.findByProps({ testID: 'cobrowser-notice-banner' });
    const bannerText = banner
      .findAllByType(Text)
      .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
      .join(' ');
    expect(bannerText).toContain('明文 HTTP');
    expect(bannerText).toContain('窃听或篡改');

    const closeBtn = banner.findByProps({ accessibilityLabel: '关闭提示' });
    act(() => {
      closeBtn.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('隐藏态（workspaceVisible=false）收到远端 canonical_url 变更绝不自动重载，尽力暂停顶层音视频；恢复后展示明确同步按钮', async () => {
    const tab1 = makeTab('https://docs.example.com/v1');
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab1}
          accountKey="u1|https://flops.test"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/v1',
    });

    // 收起工作区：尽力暂停顶层 HTML5 音视频
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab1}
          accountKey="u1|https://flops.test"
          isFocused={false}
          workspaceVisible={false}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewInstances[0].injectJavaScript).toHaveBeenCalledWith(
      expect.stringContaining("querySelectorAll('video,audio')"),
    );

    // 隐藏期间远端 canonical_url 变化：绝不自动触发 WebView 导航重载
    const tab2 = makeTab('https://docs.example.com/v2-remote');
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab2}
          accountKey="u1|https://flops.test"
          isFocused={false}
          workspaceVisible={false}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/v1',
    });

    // 恢复可见：仍保留原页，且展示明确「同步查看」提示；用户点击后才加载新地址
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab2}
          accountKey="u1|https://flops.test"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/v1',
    });
    expect(collectAllText(tree)).toContain('桌面端已将此标签跳转到新地址');

    act(() => {
      findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/v2-remote',
    });

    await act(async () => {
      tree.unmount();
    });
  });

  test('系统内存警告与显式释放后台页：必须弹窗说明会丢未保存内容并经用户确认，取消则不释放', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onRelease = jest.fn();
    try {
      const tab = makeTab('https://docs.example.com/a');
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            isFocused
            workspaceVisible
            retainedWebViewCount={5}
            memoryWarningActive
            onReleaseBackgroundTabs={onRelease}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      expect(collectAllText(tree)).toContain('系统内存紧张');
      expect(onRelease).not.toHaveBeenCalled();

      act(() => {
        findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
      });
      // 点击按钮先弹确认框并明确说明未提交表单与本地历史会丢失，不直接销毁
      expect(onRelease).not.toHaveBeenCalled();
      expect(alertSpy).toHaveBeenCalledTimes(1);
      const [title, message, buttons] = alertSpy.mock.calls[0];
      expect(title).toContain('释放');
      expect(message).toContain('未提交的表单');
      expect(message).toContain('本地浏览历史');

      // 模拟点击「取消」：不释放
      const cancelBtn = (buttons as Array<{ text: string; onPress?: () => void }>).find(
        (b) => b.text === '取消',
      );
      cancelBtn?.onPress?.();
      expect(onRelease).not.toHaveBeenCalled();

      // 模拟点击「确认释放」：才触发释放
      const confirmBtn = (buttons as Array<{ text: string; onPress?: () => void }>).find(
        (b) => b.text === '确认释放',
      );
      act(() => {
        confirmBtn?.onPress?.();
      });
      expect(onRelease).toHaveBeenCalledTimes(1);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      alertSpy.mockRestore();
    }
  });

  test('隐藏态/非当前页/App退后台时 onOpenWindow 绝不更改 source 触发后台加载；恢复后由用户决定打开，且跨账号/会话过期回调被拒绝', async () => {
    let appStateChangeCb: ((next: AppStateStatus) => void) | null = null;
    const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(
      ((eventType: string, cb: (next: AppStateStatus) => void) => {
        if (eventType === 'change') appStateChangeCb = cb;
        return { remove: jest.fn() };
      }) as unknown as typeof AppState.addEventListener,
    );

    try {
      const tab = makeTab('https://docs.example.com/draft');
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      const capturedOldOnOpenWindow = mockWebViewPropsLog[mockWebViewPropsLog.length - 1]
        .onOpenWindow as (e: { nativeEvent: { targetUrl: string } }) => void;

      // 场景 1：App 退后台 → 尽力暂停顶层媒体，且此时 onOpenWindow 绝不修改 source 触发后台加载
      expect(appStateChangeCb).not.toBeNull();
      await act(async () => {
        appStateChangeCb!('background');
      });
      expect(mockWebViewInstances[0].injectJavaScript).toHaveBeenCalledWith(
        expect.stringContaining("querySelectorAll('video,audio')"),
      );

      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onOpenWindow as (e: {
            nativeEvent: { targetUrl: string };
          }) => void
        )({ nativeEvent: { targetUrl: 'https://popup.example.com/bg-attempt' } });
      });
      // source 仍留在原草稿页，绝未触发后台加载
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://docs.example.com/draft',
      });

      // App 回到前台：仍保留原草稿页，并展示明确提示；点击「打开」才导航
      await act(async () => {
        appStateChangeCb!('active');
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://docs.example.com/draft',
      });
      expect(collectAllText(tree)).toContain('后台期间网页请求打开新窗口');

      act(() => {
        findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://popup.example.com/bg-attempt',
      });

      // 场景 2：切换到新账号 u2 后，旧实例捕获的 onOpenWindow 延迟回调必须被身份校验拒绝
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u2|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://docs.example.com/draft',
      });

      await act(async () => {
        capturedOldOnOpenWindow({
          nativeEvent: { targetUrl: 'https://evil-stale-popup.example.com/' },
        });
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://docs.example.com/draft',
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      appStateSpy.mockRestore();
    }
  });

  test('隐藏态 onRenderProcessGone（didCrash=true）与 iOS onContentProcessDidTerminate 绝不后台静默重建；显示时准确提示并仅由用户主动恢复', async () => {
    const tab = makeTab('https://docs.example.com/work');
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewInstances).toHaveLength(1);

    // 切到隐藏态，触发 Android 崩溃退出（didCrash=true）
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused={false}
          workspaceVisible={false}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    const onRenderGone = mockWebViewPropsLog[mockWebViewPropsLog.length - 1]
      .onRenderProcessGone as (e: { nativeEvent: { didCrash: boolean } }) => void;
    const renderCountBefore = mockWebViewInstances.length;
    await act(async () => {
      onRenderGone({ nativeEvent: { didCrash: true } });
    });
    // 绝不新建/重载 WebView 实例
    expect(mockWebViewInstances).toHaveLength(renderCountBefore);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-shared:t1' })).toHaveLength(0);

    // 恢复可见：展示准确的「异常崩溃」提示（绝不误称一定是内存回收），仍未自动重载
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(mockWebViewInstances).toHaveLength(renderCountBefore);
    const crashText = collectAllText(tree);
    expect(crashText).toContain('网页渲染进程异常崩溃');
    expect(crashText).not.toContain('系统因内存回收重启');

    // 用户显式点击「重新加载页面」后才重建新 WebView 实例
    await act(async () => {
      findPressable(tree, 'cobrowser-process-recover-btn').props.onPress();
    });
    expect(mockWebViewInstances).toHaveLength(renderCountBefore + 1);

    // 再测 iOS onContentProcessDidTerminate（不区分崩溃/系统回收）：不后台自动重建，文案准确说明两种可能
    const onTerminate = mockWebViewPropsLog[mockWebViewPropsLog.length - 1]
      .onContentProcessDidTerminate as () => void;
    await act(async () => {
      onTerminate();
    });
    expect(mockWebViewInstances).toHaveLength(renderCountBefore + 1);
    const iosTermText = collectAllText(tree);
    expect(iosTermText).toContain('网页渲染进程已退出');
    expect(iosTermText).toContain('可能是页面崩溃或系统资源回收');

    await act(async () => {
      tree.unmount();
    });
  });

  test('全面审计旧按钮闭包重放：App后台/切页/收起/进程退出/跨账号会话/撤权恢复/URL变化后均拒绝旧闭包，新前台按钮正常工作', async () => {
    let appStateChangeCb: ((next: AppStateStatus) => void) | null = null;
    const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(
      ((eventType: string, cb: (next: AppStateStatus) => void) => {
        if (eventType === 'change') appStateChangeCb = cb;
        return { remove: jest.fn() };
      }) as unknown as typeof AppState.addEventListener,
    );
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const onRelease = jest.fn();

    try {
      const tabV1 = makeTab('https://u1.example.com/page?v=1#top', {
        canonical_revision: 1,
        generation: 1,
      });
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            retainedWebViewCount={3}
            memoryWarningActive
            onReleaseBackgroundTabs={onRelease}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      // 唤出底部临时地址栏，本地跳到另一个页并开启 canGoBack/canGoForward，使「原页」「后退」「前进」「刷新」全部就绪
      let toggleNonce = 1;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={toggleNonce}
            retainedWebViewCount={3}
            memoryWarningActive
            onReleaseBackgroundTabs={onRelease}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      act(() => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      act(() => {
        tree.root
          .findByProps({ testID: 'cobrowser-address-input' })
          .props.onChangeText('https://local.example.com/draft');
      });
      const capturedSubmitAddress = findPressable(tree, 'cobrowser-address-go-btn').props
        .onPress as () => void;
      act(() => {
        capturedSubmitAddress();
      });
      act(() => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onNavigationStateChange as (
            s: Record<string, unknown>,
          ) => void
        )({
          url: 'https://local.example.com/draft',
          title: 'Local Draft',
          canGoBack: true,
          canGoForward: true,
          loading: false,
        });
      });

      // 提交网址后临时地址栏自动让位收起；再次唤出捕获旧按钮闭包（释放确认弹窗、原页、刷新、后退、前进）
      toggleNonce += 1;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={toggleNonce}
            retainedWebViewCount={3}
            memoryWarningActive
            onReleaseBackgroundTabs={onRelease}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      // 先展开左侧双箭头胶囊并捕获后退/前进/刷新闭包，再打开菜单捕获「回到电脑端原页」闭包
      act(() => {
        findPressable(tree, 'cobrowser-nav-expand-btn').props.onPress();
      });
      const capturedReload = findPressable(tree, 'cobrowser-reload-btn').props
        .onPress as () => void;
      const capturedBack = findPressable(tree, 'cobrowser-back-btn').props.onPress as () => void;
      const capturedForward = findPressable(tree, 'cobrowser-forward-btn').props
        .onPress as () => void;
      act(() => {
        findPressable(tree, 'cobrowser-info-btn').props.onPress();
      });
      const capturedResetOrigin = findPressable(tree, 'cobrowser-reset-origin-btn').props
        .onPress as () => void;
      act(() => {
        findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
      });
      expect(alertSpy).toHaveBeenCalledTimes(1);
      const capturedAlertConfirm = (
        alertSpy.mock.calls[0][2] as Array<{ text: string; onPress?: () => void }>
      ).find((b) => b.text === '确认释放')!.onPress!;

      const wv0 = mockWebViewInstances[0];
      const count0 = mockWebViewInstances.length;

      // 1) App 退后台：所有旧按钮闭包与已打开 Alert 的确认回调必须全部拒绝
      await act(async () => {
        appStateChangeCb!('background');
      });
      await act(async () => {
        capturedResetOrigin();
        capturedReload();
        capturedBack();
        capturedForward();
        capturedSubmitAddress();
        capturedAlertConfirm();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://local.example.com/draft',
      });
      expect(wv0.reload).not.toHaveBeenCalled();
      expect(wv0.goBack).not.toHaveBeenCalled();
      expect(wv0.goForward).not.toHaveBeenCalled();
      expect(onRelease).not.toHaveBeenCalled();
      expect(mockWebViewInstances).toHaveLength(count0);

      // 回到前台后测试 2) 切到非当前页（isFocused=false）与 3) 收起工作区（workspaceVisible=false）
      await act(async () => {
        appStateChangeCb!('active');
      });
      for (const hiddenProps of [
        { isFocused: false, workspaceVisible: true },
        { isFocused: true, workspaceVisible: false },
      ]) {
        await act(async () => {
          tree.update(
            <CobrowserWebViewPage
              tab={tabV1}
              accountKey="u1|https://flops.test"
              conversationId="conv-1"
              {...hiddenProps}
              retainedWebViewCount={3}
              memoryWarningActive
              onReleaseBackgroundTabs={onRelease}
              deviceSummary={ONLINE_SUMMARY}
              onRefreshTabs={jest.fn()}
              topInset={80}
              viewportBottomInset={260}
            />,
          );
        });
        await act(async () => {
          capturedResetOrigin();
          capturedReload();
          capturedBack();
          capturedForward();
          capturedAlertConfirm();
        });
        expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
          uri: 'https://local.example.com/draft',
        });
        expect(wv0.reload).not.toHaveBeenCalled();
        expect(wv0.goBack).not.toHaveBeenCalled();
        expect(wv0.goForward).not.toHaveBeenCalled();
        expect(onRelease).not.toHaveBeenCalled();
      }

      // 恢复前台，测试 4) 进程退出后重放退出前捕获的旧「原页」「刷新」闭包绝不可重建 WebView；
      // 而退出后新渲染的前台「回到原页」按钮可正常恢复！
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            retainedWebViewCount={3}
            memoryWarningActive
            onReleaseBackgroundTabs={onRelease}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onRenderProcessGone as (e: {
            nativeEvent: { didCrash: boolean };
          }) => void
        )({ nativeEvent: { didCrash: true } });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-process-terminated' }).length).toBeGreaterThan(0);

      // 重放退出前捕获的旧闭包：必须拒绝，绝不重建 WebView
      await act(async () => {
        capturedResetOrigin();
        capturedReload();
        capturedBack();
        capturedForward();
      });
      expect(mockWebViewInstances).toHaveLength(count0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-process-terminated' }).length).toBeGreaterThan(0);

      // 点击退出后新渲染的前台「回到原页」按钮（合法主动恢复）→ 成功恢复并重建 WebView
      const freshRecoverOrigin = findPressable(tree, 'cobrowser-process-origin-btn').props
        .onPress as () => void;
      await act(async () => {
        freshRecoverOrigin();
      });
      expect(mockWebViewInstances).toHaveLength(count0 + 1);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://u1.example.com/page?v=1#top',
      });

      // 5) 不可加载态切换（如退回 flops://newtab）再恢复同 URL → 切换前旧闭包永久失效，新按钮正常
      toggleNonce += 1;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={toggleNonce}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      const preRevokeReload = findPressable(tree, 'cobrowser-reload-btn').props
        .onPress as () => void;
      const tabRevoked = makeTab('flops://newtab', {
        canonical_revision: 1,
        generation: 1,
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabRevoked}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-blocked-internal' }).length).toBeGreaterThan(0);
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      const latestWvAfterRecover = mockWebViewInstances[mockWebViewInstances.length - 1];
      // 刚恢复授权进入加载态时，旧闭包既不能 stopLoading 也不能 reload
      await act(async () => {
        preRevokeReload();
      });
      expect(latestWvAfterRecover.stopLoading).not.toHaveBeenCalled();
      expect(latestWvAfterRecover.reload).not.toHaveBeenCalled();

      // 模拟恢复后的页面加载完成（loading=false），再次重放撤权前旧闭包仍被拒绝，新按钮正常触发 reload
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as () => void)();
      });
      await act(async () => {
        preRevokeReload();
      });
      expect(latestWvAfterRecover.reload).not.toHaveBeenCalled();

      toggleNonce += 1;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={toggleNonce}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-reload-btn').props.onPress();
      });
      expect(latestWvAfterRecover.reload).toHaveBeenCalledTimes(1);

      // 6) URL query 变更（?v=1 → ?v=2）：旧「原页」闭包拒绝（既不跳旧 URL 也不暗中跳新 URL），新「同步查看」正常
      act(() => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      act(() => {
        tree.root
          .findByProps({ testID: 'cobrowser-address-input' })
          .props.onChangeText('https://local.example.com/other');
      });
      act(() => {
        findPressable(tree, 'cobrowser-address-go-btn').props.onPress();
      });
      toggleNonce += 1;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV1}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={toggleNonce}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      act(() => {
        findPressable(tree, 'cobrowser-info-btn').props.onPress();
      });
      const resetOriginV1 = findPressable(tree, 'cobrowser-reset-origin-btn').props
        .onPress as () => void;

      const tabV2 = makeTab('https://u1.example.com/page?v=2#top', {
        canonical_revision: 2,
        generation: 1,
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabV2}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        resetOriginV1();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://local.example.com/other',
      });
      // 新按钮正常同步到 ?v=2
      await act(async () => {
        findPressable(tree, 'cobrowser-banner-action-btn').props.onPress();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://u1.example.com/page?v=2#top',
      });

      // 7) 跨账号/跨会话复用同一组件实例：旧账号 u1 的 resetOriginV1 绝不可让 u2 加载 u1 URL！
      const tabU2 = makeTab('https://u2.example.com/clean', {
        canonical_revision: 1,
        generation: 1,
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabU2}
            accountKey="u2|https://flops.test"
            conversationId="conv-2"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://u2.example.com/clean',
      });
      await act(async () => {
        capturedResetOrigin();
        resetOriginV1();
        capturedSubmitAddress();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
        uri: 'https://u2.example.com/clean',
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      appStateSpy.mockRestore();
      alertSpy.mockRestore();
    }
  });

  test('沉浸式底部三浮岛工具栏：默认收起、点击唤出且取消定时自动收起，右侧向下箭头与网页交互（点击/滚动，不抢触摸）触发收起，编辑/菜单态不误收起', async () => {
    jest.useFakeTimers();
    try {
      const tab = makeTab('https://docs.example.com/immersive');
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={0}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });

      // 1) 默认收起（预挂但 pointerEvents='none'，不占顶部也不挡网页）
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');

      // 2) 点击当前网站小胶囊（nonce 0 -> 1）唤出底部三浮岛工具栏；长时间无操作（30s）绝不定时自动收起
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');
      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');

      // 3) 点击右侧向下箭头（cobrowser-collapse-btn）立即收起（预挂禁触摸以播平滑收起弹簧）
      act(() => {
        findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');

      // 4) 再次唤出后在网页区域触摸（含普通网页与内部容器滚动场景）：捕获回调恒返回 false（绝不抢夺网页触摸），且立即收起工具栏
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={2}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');
      const webViewport = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
      let captureReturned: unknown;
      act(() => {
        captureReturned = webViewport.props.onStartShouldSetResponderCapture();
      });
      expect(captureReturned).toBe(false);
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');

      // 5) 再次唤出后根文档滚动：小于 8pt 微抖动不误收起，>= 8pt 位移触发收起
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={3}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      const latestWvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      act(() => {
        (latestWvProps.onScroll as (e: unknown) => void)({ nativeEvent: { contentOffset: { y: 100 } } });
        (latestWvProps.onScroll as (e: unknown) => void)({ nativeEvent: { contentOffset: { y: 105 } } });
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');
      act(() => {
        (latestWvProps.onScroll as (e: unknown) => void)({ nativeEvent: { contentOffset: { y: 112 } } });
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');

      // 6) 再次唤出并进入地址编辑态：网页触摸/滚动与长时间停留均不得误收起；点右侧 × 回到三浮岛浏览态
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={4}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      act(() => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      act(() => {
        jest.advanceTimersByTime(15_000);
        expect(
          tree.root
            .findByProps({ testID: 'cobrowser-web-viewport-shared:t1' })
            .props.onStartShouldSetResponderCapture(),
        ).toBe(false);
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onScroll as (e: unknown) => void)({
          nativeEvent: { contentOffset: { y: 200 } },
        });
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(true);

      // 取消编辑回到三浮岛浏览态（不直接消失），随后可正常展开菜单
      act(() => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');

      // 7) 展开浏览器菜单浮层：期间网页触摸/滚动同样不得误收起；点击右侧向下箭头立即全部收起
      act(() => {
        findPressable(tree, 'cobrowser-info-btn').props.onPress();
      });
      act(() => {
        tree.root
          .findByProps({ testID: 'cobrowser-web-viewport-shared:t1' })
          .props.onStartShouldSetResponderCapture();
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onScroll as (e: unknown) => void)({
          nativeEvent: { contentOffset: { y: 300 } },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-info-panel' }).length).toBeGreaterThan(0);
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('box-none');

      act(() => {
        findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
      });
      expect(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
      ).toBe('none');

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('顶部背景色采样与文档世代/frame 绑定：A→B 迟到消息、同 URL 重载、SPA 切换、iframe/伪造消息与切账号隔离', async () => {
    const extractLatestProbeToken = (instIdx = mockWebViewInstances.length - 1): string => {
      const calls = mockWebViewInstances[instIdx].injectJavaScript.mock.calls;
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const js = String(calls[i][0] || '');
        const m = /var NEXT_TOKEN = '([^']+)';/.exec(js);
        if (m) return m[1];
      }
      throw new Error('Probe token not injected');
    };

    const tab = makeTab('https://docs.example.com/themed');
    const onTopChromeThemeChange = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onTopChromeThemeChange={onTopChromeThemeChange}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });

    const emitWebMsg = async (data: unknown, nativeUrl = 'https://docs.example.com/themed') => {
      const latest = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      await act(async () => {
        (latest.onMessage as (e: { nativeEvent: { data: string; url: string } }) => void)({
          nativeEvent: {
            data: typeof data === 'string' ? data : JSON.stringify(data),
            url: nativeUrl,
          },
        });
      });
    };

    // 0) 仅主帧注入标志生效；页面未完成加载（navigationPending）前，任何消息均被拒绝
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].injectedJavaScriptForMainFrameOnly).toBe(true);
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].injectedJavaScript).toBeUndefined();

    // 1) 文档 A 加载完成 -> 注入世代 token A -> 浅色网页被采纳
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
          nativeEvent?: { url?: string };
        }) => void
      )({ nativeEvent: { url: 'https://docs.example.com/themed' } });
    });
    const tokenA = extractLatestProbeToken();
    const capturedOnMessageDocA = mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onMessage as (
      e: { nativeEvent: { data: string; url: string } },
    ) => void;

    await emitWebMsg({
      type: COBROWSER_THEME_MESSAGE_TYPE,
      token: tokenA,
      isTopFrame: true,
      frameOrigin: 'https://docs.example.com',
      framePath: '/themed',
      metaColor: '#fef3c7',
      headerColor: '',
      bodyColor: '#ffffff',
      htmlColor: '',
      colorScheme: 'light',
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({
        hex: '#fef3c7',
        isLight: true,
        statusBarStyle: 'dark',
        source: 'theme-color',
      }),
    );

    // 2) 无关 postMessage / 网页伪造无 token / 非顶层 iframe / 跨源与同源 iframe 均被拒绝且不污染当前主题
    await emitWebMsg({ type: 'site_custom_event', payload: 'hello' });
    await emitWebMsg({
      type: COBROWSER_THEME_MESSAGE_TYPE,
      token: 'forged_unknown_token',
      isTopFrame: true,
      frameOrigin: 'https://docs.example.com',
      framePath: '/themed',
      metaColor: '#eff6ff',
      headerColor: '',
      bodyColor: '#ffffff',
      htmlColor: '',
      colorScheme: 'light',
    });
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenA,
        isTopFrame: false,
        frameOrigin: 'https://docs.example.com',
        framePath: '/themed',
        metaColor: '#eff6ff',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://docs.example.com/themed',
    );
    // 跨源 iframe（nativeEvent.url 跨源）
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenA,
        isTopFrame: true,
        frameOrigin: 'https://docs.example.com',
        framePath: '/themed',
        metaColor: '#eff6ff',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://ads.evil.example/widget',
    );
    // 同源 iframe（iOS nativeEvent.url 落在不同路径 /ad-iframe.html）
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenA,
        isTopFrame: true,
        frameOrigin: 'https://docs.example.com',
        framePath: '/themed',
        metaColor: '#eff6ff',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://docs.example.com/ad-iframe.html',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#fef3c7' }),
    );

    // 3) 同一 WebView 内 A -> B 导航：onLoadStart(B) 立刻清空旧色；A 的迟到消息在加载中与 B 加载完成后均无法覆盖 B
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e: {
          nativeEvent: { url: string };
        }) => void
      )({ nativeEvent: { url: 'https://other.example.org/page-b' } });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // B 加载中，A 迟到消息抵达 -> 拒绝
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenA,
        isTopFrame: true,
        frameOrigin: 'https://docs.example.com',
        framePath: '/themed',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://docs.example.com/themed',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // B 加载完成，注入 tokenB，上报 #eff6ff（模拟 Android bare origin nativeEvent.url）
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
          nativeEvent?: { url?: string };
        }) => void
      )({ nativeEvent: { url: 'https://other.example.org/page-b' } });
    });
    const tokenB = extractLatestProbeToken();
    expect(tokenB).not.toBe(tokenA);
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenB,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#eff6ff',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#eff6ff' }),
    );

    // B 已完成后 A 的迟到消息（即使伪装 nativeUrl）仍因 tokenA !== tokenB 被拒绝，绝不覆盖 B
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenA,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org/page-b',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#eff6ff' }),
    );

    // 4) 同 URL 重载：立即清零旧色并推进世代；重载前旧 tokenB 无法再写入，新 tokenB2 正常生效
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e: {
          nativeEvent: { url: string };
        }) => void
      )({ nativeEvent: { url: 'https://other.example.org/page-b' } });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
          nativeEvent?: { url?: string };
        }) => void
      )({ nativeEvent: { url: 'https://other.example.org/page-b' } });
    });
    const tokenB2 = extractLatestProbeToken();
    expect(tokenB2).not.toBe(tokenB);

    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenB,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org/page-b',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenB2,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#f8fafc',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org/page-b',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#f8fafc' }),
    );

    // 5) 同 pathname 仅变 query（?mode=a -> ?mode=b）与仅变 hash（#s1 -> #s2）的 SPA 路由切换：
    //    5a) iOS 风格（onNavigationStateChange loading=false）：同 pathname 仅变 query 必须推进代次并废弃旧 tokenB2，
    //        且桥接消息与注入脚本中绝不出现 query/hash；
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onNavigationStateChange as (
          s: Record<string, unknown>,
        ) => void
      )({
        url: 'https://other.example.org/page-b?mode=light_secret',
        title: 'Query Light',
        canGoBack: true,
        canGoForward: false,
        loading: false,
      });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);
    const tokenQueryA = extractLatestProbeToken();
    expect(tokenQueryA).not.toBe(tokenB2);
    // 注入脚本绝不含 query/hash
    const lastInjectedJs = String(
      mockWebViewInstances[mockWebViewInstances.length - 1].injectJavaScript.mock.calls.slice(-1)[0][0],
    );
    expect(lastInjectedJs).not.toContain('light_secret');

    // 旧 tokenB2（相同 pathname /page-b，旧 query）无法覆盖新 query 路由
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenB2,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org/page-b?mode=light_secret',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // 新 tokenQueryA 正向采样生效
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenQueryA,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org/page-b?mode=light_secret',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#fef3c7' }),
    );

    // 5b) Android 风格（doUpdateVisitedHistory -> onLoadStart loading=false，永不触发 onLoadEnd）：
    //     同 pathname 仅变 query (?mode=light_secret -> ?mode=dark_secret#h2) 推进代次、废弃 tokenQueryA，
    //     且不会卡死 navigationPending，新 tokenAndroidSpa 正向采样立刻生效！
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e: {
          nativeEvent: { url: string; loading?: boolean };
        }) => void
      )({ nativeEvent: { url: 'https://other.example.org/page-b?mode=dark_secret#h2', loading: false } });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);
    const tokenAndroidSpa = extractLatestProbeToken();
    expect(tokenAndroidSpa).not.toBe(tokenQueryA);

    // 旧 tokenQueryA 迟到消息被拒（相同 origin+pathname！）
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenQueryA,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#fef3c7',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // 新 tokenAndroidSpa 正向采样（模拟 Android bare origin，无 onLoadEnd）正常更新
    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenAndroidSpa,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/page-b',
        metaColor: '#eff6ff',
        headerColor: '',
        bodyColor: '#ffffff',
        htmlColor: '',
        colorScheme: 'light',
      },
      'https://other.example.org',
    );
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#eff6ff' }),
    );

    // 5c) SPA pathname 切换（不触发 onLoadStart/onLoadEnd）：onNavigationStateChange 同步签发 tokenSpa 并重注探针，
    //    兼容 iOS frameInfo.request.URL 仍停留首载路径 /page-b，同时拒绝旧 tokenAndroidSpa 与同源 iframe
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onNavigationStateChange as (
          s: Record<string, unknown>,
        ) => void
      )({
        url: 'https://other.example.org/spa-dark',
        title: 'SPA Dark',
        canGoBack: true,
        canGoForward: false,
        loading: false,
      });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);
    const tokenSpa = extractLatestProbeToken();
    expect(tokenSpa).not.toBe(tokenAndroidSpa);

    await emitWebMsg(
      {
        type: COBROWSER_THEME_MESSAGE_TYPE,
        token: tokenSpa,
        isTopFrame: true,
        frameOrigin: 'https://other.example.org',
        framePath: '/spa-dark',
        metaColor: '#0d1117',
        headerColor: '',
        bodyColor: '#0d1117',
        htmlColor: '',
        colorScheme: 'dark',
      },
      'https://other.example.org/page-b',
    );
    // 浅色 App 下暗色网页回退 null
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // App 切为深色模式 -> 同一已采样 SPA 深色表面无需重载即刻通过相容门控
    mockAppIsDark = true;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onTopChromeThemeChange={onTopChromeThemeChange}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({
        hex: '#0d1117',
        isLight: false,
        statusBarStyle: 'light',
      }),
    );

    // 6) 切换账号 -> 立即清空旧色，旧账号捕获的 onMessage 回调绝不能覆盖新账号
    mockAppIsDark = false;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u2|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onTopChromeThemeChange={onTopChromeThemeChange}
          topInset={80}
          viewportBottomInset={260}
        />,
      );
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);
    await act(async () => {
      capturedOnMessageDocA({
        nativeEvent: {
          data: JSON.stringify({
            type: COBROWSER_THEME_MESSAGE_TYPE,
            token: tokenA,
            isTopFrame: true,
            frameOrigin: 'https://docs.example.com',
            framePath: '/themed',
            metaColor: '#fef3c7',
            headerColor: '',
            bodyColor: '#ffffff',
            htmlColor: '',
            colorScheme: 'light',
          }),
          url: 'https://docs.example.com/themed',
        },
      });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // 7) 加载失败 -> 立即回退 null
    await act(async () => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onError as (e: {
          nativeEvent: { description: string; code: number; url: string };
        }) => void
      )({
        nativeEvent: { description: 'net::ERR_TIMED_OUT', code: -7, url: 'https://docs.example.com/themed' },
      });
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    await act(async () => {
      tree.unmount();
    });
  });

  test('底部临时地址栏与 sheetTopY 同源定位：向下拖动零分离、高档/键盘动态压缩信息面板不侵入顶栏、防触摸穿透', async () => {
    const tab = makeTab('https://docs.example.com/layout');
    const liveSheetTopY = { value: 500 };

    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={0}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });

    // 唤出底部临时地址栏并展开信息面板
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    act(() => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });

    const readDockGeometry = () => {
      const dockNode = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
      const dockStyle = flattenStyle(dockNode.props.style);
      const barTopY = (dockStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0;
      const infoSlotNodes = tree.root.findAllByProps({ testID: 'cobrowser-info-panel-slot' });
      const infoSlotNode = infoSlotNodes[0];
      const infoSlotStyle = infoSlotNode ? flattenStyle(infoSlotNode.props.style) : {};
      const infoShellNodes = tree.root.findAllByProps({ testID: 'cobrowser-info-panel-shell' });
      const infoShellNode = infoShellNodes[0];
      const infoStyle = infoShellNode ? flattenStyle(infoShellNode.props.style) : {};
      const cardNode = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar-card' })[0];
      return {
        dockNode,
        infoSlotNode,
        infoShellNode,
        cardNode,
        barTopY,
        anchorBottomY: barTopY + 44,
        opacity: Number(dockStyle.opacity ?? 1),
        infoSlotTopY:
          (infoSlotStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? 0,
        infoSlotHeight: Number(infoSlotStyle.height ?? 0),
        infoSlotOpacity: Number(infoSlotStyle.opacity ?? 0),
        infoMaxHeight: Number(infoStyle.maxHeight ?? 0),
      };
    };

    // 1) 触摸防穿透校验：三浮岛外壳与行容器 box-none（浮岛间隙不吞网页触摸），各浮岛与内部控件截留触摸；
    //    信息面板外槽 box-none、卡片壳 auto 且截留 responder
    const midGeo = readDockGeometry();
    expect(midGeo.dockNode.props.pointerEvents).toBe('box-none');
    expect(midGeo.cardNode.props.pointerEvents).toBe('box-none');
    expect(midGeo.infoSlotNode.props.pointerEvents).toBe('box-none');
    expect(midGeo.infoShellNode.props.pointerEvents).toBe('auto');
    expect(midGeo.infoShellNode.props.onStartShouldSetResponder()).toBe(true);
    // 单层原地接管：sheetY=500 -> anchorBottomY = 500 - 8 = 492, barTopY = 448
    expect(midGeo.barTopY).toBe(448);
    expect(midGeo.anchorBottomY).toBe(492);

    // 2) 向下拖动 sheet 至 peek (720)，即使静态 viewportBottomInset 仍为 310，底沿也同步下移到 712，零分离！
    liveSheetTopY.value = 720;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    const peekGeo = readDockGeometry();
    expect(peekGeo.barTopY).toBe(668);
    expect(peekGeo.anchorBottomY).toBe(712);
    expect(peekGeo.infoMaxHeight).toBe(220);

    // 3) 向上拖至高档位 (sheetY=290)：安全盒严守顶栏下方 (>=102)，信息面板动态缩高至 130pt 可滚动，不侵入顶栏
    liveSheetTopY.value = 290;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    const highGeo = readDockGeometry();
    expect(highGeo.infoSlotTopY).toBe(102);
    expect(highGeo.barTopY).toBe(238);
    expect(highGeo.anchorBottomY).toBe(282);
    expect(highGeo.infoMaxHeight).toBe(130);
    expect(highGeo.infoSlotOpacity).toBe(1);

    // 4) 软键盘压缩视口 (sheetY=200)：信息面板自动折叠避让 (maxHeight=0, opacity=0)，三浮岛仍完整可见
    liveSheetTopY.value = 200;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    const kbGeo = readDockGeometry();
    expect(kbGeo.barTopY).toBe(148);
    expect(kbGeo.anchorBottomY).toBe(192);
    expect(kbGeo.infoMaxHeight).toBe(0);
    expect(kbGeo.infoSlotOpacity).toBe(0);
    expect(kbGeo.opacity).toBe(1);

    // 5) 窄视口 (sheetY=186，单层原地模式可用空间 178 - 102 = 76pt >= 44pt)：
    //    浏览态与编辑态均可完整无裁切显示且不侵入顶栏；拖入超窄 (sheetY=140) 时浏览态自动收起避免吞掉底部小胶囊
    const onAddressEditingChange = jest.fn();
    liveSheetTopY.value = 186;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onAddressEditingChange={onAddressEditingChange}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    const narrowBrowseDock = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
    const narrowBrowseStyle = flattenStyle(narrowBrowseDock.props.style);
    expect(narrowBrowseDock.props.pointerEvents).toBe('box-none');
    expect((narrowBrowseStyle.transform as Array<{ translateY?: number }>)[0].translateY).toBe(134);
    expect(narrowBrowseStyle.opacity).toBe(1);

    // 模拟在可用空间点开地址栏进入编辑聚焦态，再被键盘压到 sheetY=186 -> 完整呈现不裁半截不侵入顶栏
    liveSheetTopY.value = 480;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onAddressEditingChange={onAddressEditingChange}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    act(() => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(onAddressEditingChange).toHaveBeenLastCalledWith('shared:t1', true);

    liveSheetTopY.value = 186;
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-1"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          onAddressEditingChange={onAddressEditingChange}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={720}
          topInset={96}
          viewportBottomInset={310}
        />,
      );
    });
    const narrowEditDock = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
    const narrowEditStyle = flattenStyle(narrowEditDock.props.style);
    expect(narrowEditDock.props.pointerEvents).toBe('box-none');
    expect((narrowEditStyle.transform as Array<{ translateY?: number }>)[0].translateY).toBe(134);
    expect(narrowEditStyle.opacity).toBe(1);

    // 6) 超窄极端压缩 (sheetY=140，连 sheet 顶沿到顶栏都仅 30pt < 44pt)：
    //    绝不保留隐藏的假编辑态锁死取消入口与底部点点！而是明确退出编辑、收键盘、保留草稿并恢复底部点点，且空间恢复后不自动震荡重开！
    const kbDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(jest.fn());
    const onRequestEditingSpace = jest.fn();
    try {
      // 用户先在可见编辑态输入草稿
      act(() => {
        tree.root
          .findByProps({ testID: 'cobrowser-address-input' })
          .props.onChangeText('https://draft.example.com/unsaved-path');
      });

      // 视口压缩至 sheetY=140 -> 立刻安全退出编辑、收键盘、触发降 sheet 恢复空间、恢复底部点点、保留草稿；
      // 且此时顶部被底部标签条与渐变覆盖，绝不渲染被遮挡的「继续编辑」提示条伪装可点！
      liveSheetTopY.value = 140;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onAddressEditingChange={onAddressEditingChange}
            onRequestEditingSpace={onRequestEditingSpace}
            sheetTopY={liveSheetTopY as never}
            sheetTopYMax={720}
            topInset={96}
            viewportBottomInset={310}
          />,
        );
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
      expect(onAddressEditingChange).toHaveBeenLastCalledWith('shared:t1', false);
      expect(kbDismissSpy).toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalled();
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(1);
      // 极窄遮挡期不渲染假可点的 banner
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);

      // 空间恢复到无遮挡区（sheetY=200，tabStripTopY=154 >= bannerBottomY=140）：
      // 1) 绝不自动重开编辑（杜绝循环震荡）；
      // 2) 此时顶部提示条才在真实无遮挡安全区出现；
      // 3) 若仍在同一次降 sheet 过渡中（尚未到达 sheetTopYMax），连续点击不重复触发 onRequestEditingSpace！
      liveSheetTopY.value = 200;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onAddressEditingChange={onAddressEditingChange}
            onRequestEditingSpace={onRequestEditingSpace}
            sheetTopY={liveSheetTopY as never}
            sheetTopYMax={720}
            topInset={96}
            viewportBottomInset={310}
          />,
        );
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length).toBeGreaterThan(0);
      expect(collectAllText(tree)).toContain('保留输入草稿');

      const capturedReopenFromBanner = findPressable(tree, 'cobrowser-banner-action-btn').props
        .onPress as () => void;
      // 过渡未完成时点击「继续编辑」进入编辑，不会重复触发 snap（仍为 1 次）
      await act(async () => {
        capturedReopenFromBanner();
      });
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(1);
      const restoredInput = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      expect(restoredInput.props.value).toBe('https://draft.example.com/unsaved-path');
      expect(onAddressEditingChange).toHaveBeenLastCalledWith('shared:t1', true);

      // 过渡到达 peek (sheetY=720) 后在途保护自动解除；后续 sheet 再次抬升到 480 并重新点编辑时可正常再次降 sheet
      liveSheetTopY.value = 720;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onAddressEditingChange={onAddressEditingChange}
            onRequestEditingSpace={onRequestEditingSpace}
            sheetTopY={liveSheetTopY as never}
            sheetTopYMax={720}
            topInset={96}
            viewportBottomInset={310}
          />,
        );
      });
      act(() => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
      liveSheetTopY.value = 480;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-1"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onAddressEditingChange={onAddressEditingChange}
            onRequestEditingSpace={onRequestEditingSpace}
            sheetTopY={liveSheetTopY as never}
            sheetTopYMax={720}
            topInset={96}
            viewportBottomInset={310}
          />,
        );
      });
      act(() => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(onRequestEditingSpace).toHaveBeenCalledTimes(2);

      // 切换会话后旧草稿必须清零且旧「继续编辑」闭包拒绝执行，避免跨会话串草稿
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-2"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onAddressEditingChange={onAddressEditingChange}
            onRequestEditingSpace={onRequestEditingSpace}
            sheetTopY={liveSheetTopY as never}
            sheetTopYMax={720}
            topInset={96}
            viewportBottomInset={310}
          />,
        );
      });
      expect(onAddressEditingChange).toHaveBeenLastCalledWith('shared:t1', false);
      await act(async () => {
        capturedReopenFromBanner();
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.accessible).toBe(false);
    } finally {
      kbDismissSpy.mockRestore();
      announceSpy.mockRestore();
    }

    await act(async () => {
      tree.unmount();
    });
  });

  test('resolveCobrowserAddressSubmitInput 明确优先级且同组件复用跨账号切换时异步旧编辑回调被彻底阻断', async () => {
    // 明确优先级：nativeEvent.text（含空串与 IME 上屏文本） > 同步 liveDraft ref
    expect(resolveCobrowserAddressSubmitInput('https://ime.example.com/测试', 'https://old')).toBe(
      'https://ime.example.com/测试',
    );
    expect(resolveCobrowserAddressSubmitInput('', 'https://old')).toBe('');
    expect(resolveCobrowserAddressSubmitInput(undefined, 'https://sync-ref.example.com')).toBe(
      'https://sync-ref.example.com',
    );
    expect(resolveCobrowserAddressSubmitInput(null, 'https://sync-ref.example.com')).toBe(
      'https://sync-ref.example.com',
    );

    const kbDismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());
    const tabA = makeTab('https://acct-a.example.com/start');
    const tabB = makeTab('https://acct-b.example.com/home');
    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tabA}
            accountKey="acctA|https://flops.test"
            conversationId="conv-A"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            toolbarToggleNonce={0}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabA}
            accountKey="acctA|https://flops.test"
            conversationId="conv-A"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            toolbarToggleNonce={1}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        tree.root.findByProps({ testID: 'cobrowser-address-bar' }).props.onPress();
      });
      const inputA = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      const staleOnChangeA = inputA.props.onChangeText as (v: string) => void;
      const staleOnSubmitA = inputA.props.onSubmitEditing as (e?: {
        nativeEvent?: { text?: string };
      }) => void;
      await act(async () => {
        staleOnChangeA('https://acct-a.example.com/draft');
      });

      // 同组件实例原地切换为 acctB + conv-B（相同 tabKey）
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabB}
            accountKey="acctB|https://flops.test"
            conversationId="conv-B"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            toolbarToggleNonce={0}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tabB}
            accountKey="acctB|https://flops.test"
            conversationId="conv-B"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            toolbarToggleNonce={1}
            topInset={80}
            viewportBottomInset={260}
          />,
        );
      });
      await act(async () => {
        tree.root.findByProps({ testID: 'cobrowser-address-bar' }).props.onPress();
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://acct-b.example.com/home',
      );

      // 重放切换前保留的旧回调 -> 绝不污染 acctB
      await act(async () => {
        staleOnChangeA('https://acct-a.example.com/leaked');
        staleOnSubmitA({ nativeEvent: { text: 'https://acct-a.example.com/leaked' } });
      });
      expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe(
        'https://acct-b.example.com/home',
      );
      expect(
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source as { uri: string }).uri,
      ).toBe('https://acct-b.example.com/home');

      await act(async () => {
        tree.unmount();
      });
    } finally {
      kbDismissSpy.mockRestore();
    }
  });

  test('加载阶段与上下背景一致、跨页不闪旧站色、网页与同色底端延伸进渐变区且兼容深浅主题与 iOS/Android', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const extractLatestProbeToken = (): string => {
      const inst = mockWebViewInstances[mockWebViewInstances.length - 1];
      for (let i = inst.injectJavaScript.mock.calls.length - 1; i >= 0; i -= 1) {
        const m = /var NEXT_TOKEN = '([^']+)';/.exec(
          String(inst.injectJavaScript.mock.calls[i][0] || ''),
        );
        if (m) return m[1];
      }
      throw new Error('Probe token not found');
    };

    const origOs = Platform.OS;
    const tab = makeTab('https://site-a.example.com/article');
    const onTopChromeThemeChange = jest.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      mockAppIsDark = false;

      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-visual"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onTopChromeThemeChange={onTopChromeThemeChange}
            topInset={96}
            viewportBottomInset={240}
            sheetBottomInset={192}
          />,
        );
      });

      // 1) 加载阶段（浅色模式）：container、webStage 与顶/底 drawerBackground(#ededef) 完全统一；
      //    无 sheetTopY 独立兜底时 webViewport 止于抽屉上沿（marginBottom=192，不整屏延伸到抽屉背后）；
      //    WebView 透明避免 iOS 白底割裂；iOS 原生 contentInset.bottom = 96 供常规文档页尾滚出底部渐变上方
      const pageStyleLoading = flattenStyle(
        tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' }).props.style,
      );
      const stageStyleLoading = flattenStyle(
        tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
      );
      const viewportStyleLoading = flattenStyle(
        tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
      );
      const wvPropsLoading = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      expect(pageStyleLoading.backgroundColor).toBe('#ededef');
      expect(pageStyleLoading.paddingBottom).toBe(0);
      expect(stageStyleLoading.backgroundColor).toBe('#ededef');
      expect(viewportStyleLoading.flex).toBe(1);
      expect(viewportStyleLoading.marginBottom).toBe(192);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-web-tail-extension-shared:t1' })).toHaveLength(0);
      expect(flattenStyle(wvPropsLoading.style).backgroundColor).toBe('transparent');
      expect(flattenStyle(wvPropsLoading.containerStyle).backgroundColor).toBe('transparent');
      expect(wvPropsLoading.automaticallyAdjustContentInsets).toBe(false);
      expect(wvPropsLoading.contentInsetAdjustmentBehavior).toBe('never');
      expect(wvPropsLoading.contentInset).toEqual({ top: 0, left: 0, bottom: 96, right: 0 });
      expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

      // 2) 加载完毕采样到「彩色顶栏 #fef3c7 + 白色正文 #ffffff」：
      //    顶栏遵循相容规则延伸 #fef3c7；网页舞台（含页尾 contentInset 延伸段）采用真实正文底色 #ffffff
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://site-a.example.com/article' } });
      });
      const tokenA = extractLatestProbeToken();
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onMessage as (e: {
            nativeEvent: { data: string; url: string };
          }) => void
        )({
          nativeEvent: {
            data: JSON.stringify({
              type: COBROWSER_THEME_MESSAGE_TYPE,
              token: tokenA,
              isTopFrame: true,
              frameOrigin: 'https://site-a.example.com',
              framePath: '/article',
              metaColor: '#fef3c7',
              headerColor: '#fef3c7',
              bottomColor: '#ffffff',
              bodyColor: '#ffffff',
              htmlColor: 'rgba(0, 0, 0, 0)',
              bodyTextColor: 'rgb(17, 24, 39)',
              colorScheme: 'light',
            }),
            url: 'https://site-a.example.com/article',
          },
        });
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#fef3c7');
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#ffffff');
      expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
        'shared:t1',
        expect.objectContaining({ hex: '#fef3c7' }),
      );

      // 3) 跨页导航 A -> B 开始：顶部与网页舞台立刻回落 drawerBackground(#ededef)，绝不闪旧站 #fef3c7 / #ffffff
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://site-b.example.com/dark' } });
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#ededef');
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#ededef');
      expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

      // 4) 浅色 App 下加载深色网页 (#0d1117)：顶栏严守浅色规则保持 #ededef，网页本体与尾端延伸段尊重真实网页色 #0d1117
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://site-b.example.com/dark' } });
      });
      const tokenB = extractLatestProbeToken();
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onMessage as (e: {
            nativeEvent: { data: string; url: string };
          }) => void
        )({
          nativeEvent: {
            data: JSON.stringify({
              type: COBROWSER_THEME_MESSAGE_TYPE,
              token: tokenB,
              isTopFrame: true,
              frameOrigin: 'https://site-b.example.com',
              framePath: '/dark',
              metaColor: '#0d1117',
              headerColor: '#0d1117',
              bottomColor: '#0d1117',
              bodyColor: '#0d1117',
              htmlColor: '#0d1117',
              bodyTextColor: '#f3f4f6',
              colorScheme: 'dark',
            }),
            url: 'https://site-b.example.com/dark',
          },
        });
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#ededef');
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#0d1117');
      expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

      // 5) 切换深色 App 模式 + sheet 档位升至 mid (sheetBottomInset=430)：
      //    暗色网页与深色 App 相容，顶栏与舞台均同步为 #0d1117；独立视口底沿跟随收至 430，iOS 常规页尾余量保持 96
      mockAppIsDark = true;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-visual"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            onTopChromeThemeChange={onTopChromeThemeChange}
            topInset={96}
            viewportBottomInset={478}
            sheetBottomInset={430}
          />,
        );
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-webview-page-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#0d1117');
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#0d1117');
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
        ).marginBottom,
      ).toBe(430);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      // 6) 深色 App 加载未设背景的全透明默认黑字网页 -> webStage 安全回退 #ffffff 防止黑底黑字不可读
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://bare.example.com/' } });
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#070708');
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://bare.example.com/' } });
      });
      const tokenBare = extractLatestProbeToken();
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onMessage as (e: {
            nativeEvent: { data: string; url: string };
          }) => void
        )({
          nativeEvent: {
            data: JSON.stringify({
              type: COBROWSER_THEME_MESSAGE_TYPE,
              token: tokenBare,
              isTopFrame: true,
              frameOrigin: 'https://bare.example.com',
              framePath: '/',
              metaColor: '',
              headerColor: 'rgba(0, 0, 0, 0)',
              bottomColor: 'rgba(0, 0, 0, 0)',
              bodyColor: 'rgba(0, 0, 0, 0)',
              htmlColor: 'rgba(0, 0, 0, 0)',
              bodyTextColor: 'rgb(0, 0, 0)',
              colorScheme: 'light',
            }),
            url: 'https://bare.example.com/',
          },
        });
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-stage-shared:t1' }).props.style,
        ).backgroundColor,
      ).toBe('#ffffff');

      // 7) Android 端：同样将视口底沿止于抽屉上沿（marginBottom=192，无 DOM 页面类型猜测），
      //    不传 iOS contentInset，并在 onLoadEnd 注入 96px 透明尾块；档位切到 mid(430) 时视口底沿同步收至 430
      await act(async () => {
        tree.unmount();
      });
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      mockAppIsDark = false;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-android"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={96}
            viewportBottomInset={240}
            sheetBottomInset={192}
          />,
        );
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toBeUndefined();
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
        ),
      ).toMatchObject({ flex: 1, marginBottom: 192 });

      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://site-a.example.com/article' } });
      });
      const androidWvInst = mockWebViewInstances[mockWebViewInstances.length - 1];
      expect(
        androidWvInst.injectJavaScript.mock.calls.some((c) =>
          String(c[0]).includes('height:96px'),
        ),
      ).toBe(true);

      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-android"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={96}
            viewportBottomInset={478}
            sheetBottomInset={430}
          />,
        );
      });
      expect(
        flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
        ).marginBottom,
      ).toBe(430);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      mockAppIsDark = false;
    }
  });

  test('iOS 26+ 原生 obscuredContentInsets 安全机制：不透明唯一 nativeID、确认前保守保持 96pt、确认后切 48pt、失败回退 96pt，切账号/失权/重挂载/卸载均取消旧请求并丢弃迟到回执', async () => {
    const flattenStyle = (style: unknown): Record<string, unknown> => {
      if (!style) return {};
      if (Array.isArray(style)) {
        return style.reduce<Record<string, unknown>>(
          (acc, item) => ({ ...acc, ...flattenStyle(item) }),
          {},
        );
      }
      return typeof style === 'object' ? (style as Record<string, unknown>) : {};
    };
    type Receipt = { applied: boolean; appliedBottom: number; reason: string; requestToken?: string };
    const createDeferred = () => {
      let resolve!: (v: Receipt) => void;
      const promise = new Promise<Receipt>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const origOs = Platform.OS;
    const origModule = NativeModules.FlopsWebViewInsetModule;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const pendingCalls: Array<{
      nativeId: string;
      bottom: number;
      token: string;
      deferred: ReturnType<typeof createDeferred>;
    }> = [];
    const setObscuredBottomInset = jest.fn((nativeId: string, bottom: number, token: string) => {
      const deferred = createDeferred();
      pendingCalls.push({ nativeId, bottom, token, deferred });
      return deferred.promise;
    });
    const cancelObscuredBottomInset = jest.fn();

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: true,
        setObscuredBottomInset,
        cancelObscuredBottomInset,
      };
      const tab = makeTab('https://secret-host.example.com/private?token=abc');
      const sheetTopY = { value: 644 } as any;
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="secret-user-1|https://flops.test"
            conversationId="conv-secret-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });

      const vpNode = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
      const instNode = tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' });
      const firstNativeId = String(instNode.props.nativeID || '');
      expect(vpNode.props.collapsable).toBe(false);
      expect(instNode.props.collapsable).toBe(false);
      expect(flattenStyle(vpNode.props.style)).toMatchObject({ height: 532, opacity: 1 });
      // 1) 不透明唯一 ID，绝不泄露账号/会话/URL/tabKey
      expect(firstNativeId).toMatch(/^cbwv_\d+_[a-z0-9]+$/);
      expect(firstNativeId).not.toContain('secret-user');
      expect(firstNativeId).not.toContain('conv-secret');
      expect(firstNativeId).not.toContain('shared:t1');
      expect(firstNativeId).not.toContain('secret-host');

      // 2) 原生回执未到达前：必须保守保持 contentInset.bottom=96（绝不提前切 48pt）
      expect(pendingCalls).toHaveLength(1);
      expect(pendingCalls[0].nativeId).toBe(firstNativeId);
      expect(pendingCalls[0].bottom).toBe(48);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      // 3) 首次查找失败（not_found）-> 明确保持 96pt 并输出非敏感诊断日志
      await act(async () => {
        pendingCalls[0].deferred.resolve({ applied: false, appliedBottom: 0, reason: 'not_found' });
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('reason=not_found'));
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('secret-user');
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('token=abc');

      // 4) onLoadEnd 时因尚未确认，自动重试并收到原生 applied=true 回执 -> 正式切换至 48pt 对偶策略
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://secret-host.example.com/private?token=abc' } });
      });
      expect(pendingCalls).toHaveLength(2);
      await act(async () => {
        pendingCalls[1].deferred.resolve({ applied: true, appliedBottom: 48, reason: 'ok' });
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 5) 跨账号/跨会话切换（同一 tab.key）：立即取消旧 nativeID、铸造全新 nativeID、先回退 96pt；
      //    即使旧实例迟到回执返回 applied=true，也绝不污染新实例
      cancelObscuredBottomInset.mockClear();
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="user-2|https://flops.test"
            conversationId="conv-2"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      const secondNativeId = String(
        tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' }).props.nativeID || '',
      );
      expect(secondNativeId).toMatch(/^cbwv_\d+_[a-z0-9]+$/);
      expect(secondNativeId).not.toBe(firstNativeId);
      expect(cancelObscuredBottomInset).toHaveBeenCalledWith(firstNativeId, '');
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });
      const secondCall = pendingCalls[pendingCalls.length - 1];
      expect(secondCall.nativeId).toBe(secondNativeId);

      // 确认新实例收到回执后才切换 48pt
      await act(async () => {
        secondCall.deferred.resolve({ applied: true, appliedBottom: 48, reason: 'ok' });
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 6) 极窄压缩（sheetTopY=128 -> rawHeight=16 < 24）：目标 inset 归 0，contentInset.bottom 同步归 0
      sheetTopY.value = 128;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="user-2|https://flops.test"
            conversationId="conv-2"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={746}
            sheetBottomInset={700}
          />,
        );
      });
      expect(pendingCalls[pendingCalls.length - 1].bottom).toBe(0);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 0,
        right: 0,
      });

      // 7) 不可加载（canLoad 变 false）与跨账号切换：立即取消当前 nativeID
      cancelObscuredBottomInset.mockClear();
      const revokedTab = {
        ...tab,
        provenance: 'neutral_newtab' as const,
        devices: [],
        hasOnlineDevice: false,
      };
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={revokedTab}
            accountKey="user-2|https://flops.test"
            conversationId="conv-2"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      expect(cancelObscuredBottomInset).toHaveBeenCalledWith(secondNativeId, '');

      // 即使先前挂起的 secondNativeId 请求在失权后迟到返回 applied=true，也不会触发崩溃或误写入
      await act(async () => {
        pendingCalls[pendingCalls.length - 1].deferred.resolve({
          applied: true,
          appliedBottom: 0,
          reason: 'ok',
        });
        await Promise.resolve();
      });

      await act(async () => {
        tree.unmount();
      });

      // 8) iOS 15–18 回退（isObscuredContentInsetsSupported=false）：不调用原生模块，保持 contentInset.bottom=96
      setObscuredBottomInset.mockClear();
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: false,
        setObscuredBottomInset,
        cancelObscuredBottomInset,
      };
      sheetTopY.value = 644;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-ios18"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      expect(setObscuredBottomInset).not.toHaveBeenCalled();
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      warnSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      NativeModules.FlopsWebViewInsetModule = origModule;
    }
  });

  test('iOS 26+ 防叠加回滚与每请求 token 竞态：已写入 48pt 后同实例更新失败须先清零确认再切回回退留白，清零失败时严禁叠加 96pt，旧超时绝不取消新请求', async () => {
    type Receipt = { applied: boolean; appliedBottom: number; reason: string; requestToken: string };
    const createDeferred = () => {
      let resolve!: (v: Receipt) => void;
      const promise = new Promise<Receipt>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const origOs = Platform.OS;
    const origModule = NativeModules.FlopsWebViewInsetModule;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: Array<{
      nativeId: string;
      bottom: number;
      token: string;
      deferred: ReturnType<typeof createDeferred>;
    }> = [];
    const setObscuredBottomInset = jest.fn((nativeId: string, bottom: number, token: string) => {
      const deferred = createDeferred();
      calls.push({ nativeId, bottom, token, deferred });
      return deferred.promise;
    });
    const cancelObscuredBottomInset = jest.fn();

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: true,
        setObscuredBottomInset,
        cancelObscuredBottomInset,
      };
      const tab = makeTab('https://docs.example.com/rollback');
      const sheetTopY = { value: 644 } as any;
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u-rb|https://flops.test"
            conversationId="conv-rb-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });

      const targetId = String(
        tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' }).props.nativeID || '',
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].bottom).toBe(48);

      // 1) 首次成功写入 48pt -> 切至 48pt 对偶策略
      await act(async () => {
        calls[0].deferred.resolve({
          applied: true,
          appliedBottom: 48,
          reason: 'ok',
          requestToken: calls[0].token,
        });
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 2) 同实例抽屉收窄（sheetTopY=172 -> viewportHeight=60 -> desired=36, fallback=36）
      //    发起更新至 36pt -> 模拟更新失败（error）
      sheetTopY.value = 172;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u-rb|https://flops.test"
            conversationId="conv-rb-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={748}
            sheetBottomInset={702}
          />,
        );
      });
      expect(calls).toHaveLength(2);
      expect(calls[1].bottom).toBe(36);
      expect(calls[1].token).not.toBe(calls[0].token);

      // 更新 36 失败 -> 自动发起对同一存活 targetId 的清零请求（bottom=0）
      await act(async () => {
        calls[1].deferred.resolve({
          applied: false,
          appliedBottom: 0,
          reason: 'error',
          requestToken: calls[1].token,
        });
        await Promise.resolve();
      });
      expect(calls).toHaveLength(3);
      expect(calls[2].nativeId).toBe(targetId);
      expect(calls[2].bottom).toBe(0);
      expect(calls[2].token).not.toBe(calls[1].token);

      // 3) 模拟清零本身也失败（not_found），随后抽屉拉回 peek（fallback=96）：
      //    因为未能确认清零，原生仍可能残留 48pt，contentInset 必须钳制在 48pt（绝不可跳回 96pt 叠加！）
      await act(async () => {
        calls[2].deferred.resolve({
          applied: false,
          appliedBottom: 0,
          reason: 'not_found',
          requestToken: calls[2].token,
        });
        await Promise.resolve();
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('clear unconfirmed'));

      sheetTopY.value = 644;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u-rb|https://flops.test"
            conversationId="conv-rb-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      // 在重新请求 48pt 尚未返回前，因为 nativeAppliedBottom 仍是 48（未清零），contentInset 保持 48 而非 96
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 4) 若此次 48pt 再次失败，自动触发清零 0；此次清零成功确认 appliedBottom=0 -> 安全切回 96pt！
      const retry48Call = calls[calls.length - 1];
      expect(retry48Call.bottom).toBe(48);
      await act(async () => {
        retry48Call.deferred.resolve({
          applied: false,
          appliedBottom: 0,
          reason: 'timeout',
          requestToken: retry48Call.token,
        });
        await Promise.resolve();
      });
      const clearOkCall = calls[calls.length - 1];
      expect(clearOkCall.nativeId).toBe(targetId);
      expect(clearOkCall.bottom).toBe(0);
      // 清零确认前仍保持 48pt 防叠加
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });
      // 清零确认后正式切回 96pt 回退策略
      await act(async () => {
        clearOkCall.deferred.resolve({
          applied: true,
          appliedBottom: 0,
          reason: 'ok',
          requestToken: clearOkCall.token,
        });
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      // 5) 卸载时按整实例取消并忽略后续迟到回执
      cancelObscuredBottomInset.mockClear();
      await act(async () => {
        tree.unmount();
      });
      expect(cancelObscuredBottomInset).toHaveBeenCalledWith(targetId, '');
    } finally {
      warnSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      NativeModules.FlopsWebViewInsetModule = origModule;
    }
  });

  test('真实组件复现：首次写入原生已实际写入 48pt 但回执永久挂起/超时 -> 立即按未知已写处理先清零确认，清零不确认严禁恢复 96pt 叠加，清零确认后才切回 96pt，且安全抵御晚到回执/新请求/会话变更竞态', async () => {
    jest.useFakeTimers();
    const origOs = Platform.OS;
    const origModule = NativeModules.FlopsWebViewInsetModule;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    // 模拟真实原生 WKWebView 状态（按 nativeId 隔离）：首次写入实际写入 48pt，但桥回执永久挂起
    const nativeWebViewObscured = new Map<string, number>();
    const cancelLog: Array<[string, string]> = [];
    let clearBehavior: 'hang' | 'succeed' = 'hang';
    const lateResolvers: Array<() => void> = [];

    const setObscuredBottomInset = jest.fn((nativeId: string, bottom: number, token: string) => {
      if (bottom > 0) {
        // 首次写入：原生确实写入了 48pt，但桥回执永久挂起（同时记录晚到回执触发器测试竞态）
        nativeWebViewObscured.set(nativeId, bottom);
        return new Promise((resolve) => {
          lateResolvers.push(() =>
            resolve({ applied: true, appliedBottom: bottom, reason: 'ok', requestToken: token }),
          );
        });
      }
      // 清零请求（bottom === 0）
      if (clearBehavior === 'hang') {
        // 模拟清零也挂起/无法确认（原生仍残留 48pt）
        return new Promise(() => {});
      }
      // 清零成功：原生真正归 0 并回传确认回执
      nativeWebViewObscured.set(nativeId, 0);
      return Promise.resolve({
        applied: true,
        appliedBottom: 0,
        reason: 'ok',
        requestToken: token,
      });
    });
    const cancelObscuredBottomInset = jest.fn((nativeId: string, token: string) => {
      cancelLog.push([nativeId, token]);
    });

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: true,
        setObscuredBottomInset,
        cancelObscuredBottomInset,
      };

      const tab = makeTab('https://docs.example.com/first-write-hang');
      const sheetTopY = { value: 644 } as any;
      let tree!: TestRenderer.ReactTestRenderer;

      // ── 分支 A：首次写入原生已写 48pt 但回执永久挂起 + 清零回执也永久挂起 -> 绝不叠加 96pt ──
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="acct-hang-1|https://flops.test"
            conversationId="conv-hang-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });

      const targetIdA = String(
        tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' }).props.nativeID || '',
      );
      // 原生已被真实写入 48pt，但桥 Promise 永久挂起
      expect(nativeWebViewObscured.get(targetIdA)).toBe(48);
      expect(setObscuredBottomInset).toHaveBeenCalledTimes(1);
      const firstToken = setObscuredBottomInset.mock.calls[0][2];

      // 推进至首次写入超时：应按精确 firstToken 取消、立即钳制 contentInset=48（防 48+96 叠加），并发起清零 0
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_NATIVE_INSET_TIMEOUT_MS + 20);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cancelLog).toContainEqual([targetIdA, firstToken]);
      expect(setObscuredBottomInset).toHaveBeenCalledTimes(2);
      expect(setObscuredBottomInset.mock.calls[1][0]).toBe(targetIdA);
      expect(setObscuredBottomInset.mock.calls[1][1]).toBe(0);
      const rollbackTokenA = setObscuredBottomInset.mock.calls[1][2];
      expect(rollbackTokenA).not.toBe(firstToken);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 推进至清零请求也超时（clear_unconfirmed）：原生仍为 48pt，JS 必须保守维持 48pt 绝不切回 96pt 叠加！
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_NATIVE_INSET_TIMEOUT_MS + 20);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cancelLog).toContainEqual([targetIdA, rollbackTokenA]);
      expect(nativeWebViewObscured.get(targetIdA)).toBe(48);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 晚到的首次回执现在才抵达 -> 必须被丢弃，不引起异常或误状态
      await act(async () => {
        lateResolvers.forEach((fn) => fn());
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // ── 分支 B：切换会话（同 tab.key）-> 整实例取消旧实例，新实例首次写入同样挂起，但清零成功确认 0 后才安全切回 96pt ──
      clearBehavior = 'succeed';
      cancelLog.length = 0;
      setObscuredBottomInset.mockClear();
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="acct-hang-1|https://flops.test"
            conversationId="conv-hang-2"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      const targetIdB = String(
        tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' }).props.nativeID || '',
      );
      expect(targetIdB).not.toBe(targetIdA);
      expect(cancelLog).toContainEqual([targetIdA, '']);
      expect(nativeWebViewObscured.get(targetIdB)).toBe(48);

      // 首次写入超时 -> 取消旧 token 并发起清零 -> 清零确认原生归 0 后安全恢复 contentInset=96（实际原生=0, JS=96，无叠加）
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_NATIVE_INSET_TIMEOUT_MS + 20);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(nativeWebViewObscured.get(targetIdB)).toBe(0);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
      warnSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      NativeModules.FlopsWebViewInsetModule = origModule;
    }
  });

  test('独立探针回归：首次写 48pt 回执挂起 -> 收窄再拉回抽屉触发 effect cleanup -> 后续同实例查找 not_found 仍保留未知写入并先清零，防 48+96 叠加且旧写入晚到不覆盖新清零', async () => {
    const origOs = Platform.OS;
    const origModule = NativeModules.FlopsWebViewInsetModule;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    let nativeObscuredBottom = 0;
    let mode: 'hang_first_48' | 'not_found' | 'clear_succeeds' = 'hang_first_48';
    let resolveLateFirst48: (() => void) | null = null;
    const callHistory: Array<{ nativeId: string; bottom: number; token: string }> = [];
    const cancelHistory: Array<{ nativeId: string; token: string }> = [];

    const setObscuredBottomInset = jest.fn((nativeId: string, bottom: number, token: string) => {
      callHistory.push({ nativeId, bottom, token });
      if (mode === 'hang_first_48' && bottom === 48) {
        // 原生确实写入了 48pt，但回执挂起
        nativeObscuredBottom = 48;
        mode = 'not_found';
        return new Promise((resolve) => {
          resolveLateFirst48 = () =>
            resolve({ applied: true, appliedBottom: 48, reason: 'ok', requestToken: token });
        });
      }
      if (mode === 'not_found') {
        return Promise.resolve({
          applied: false,
          appliedBottom: 0,
          reason: 'not_found',
          requestToken: token,
        });
      }
      if (bottom === 0) {
        nativeObscuredBottom = 0;
        return Promise.resolve({
          applied: true,
          appliedBottom: 0,
          reason: 'ok',
          requestToken: token,
        });
      }
      return Promise.resolve({
        applied: false,
        appliedBottom: 0,
        reason: 'not_found',
        requestToken: token,
      });
    });
    const cancelObscuredBottomInset = jest.fn((nativeId: string, token: string) => {
      cancelHistory.push({ nativeId, token });
    });

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: true,
        setObscuredBottomInset,
        cancelObscuredBottomInset,
      };

      const tab = makeTab('https://docs.example.com/effect-cleanup-probe');
      const sheetTopY = { value: 644 } as any;
      let tree!: TestRenderer.ReactTestRenderer;

      // 1) 首次挂载在 peek（desired=48）：原生写入 48pt，回执挂起
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="acct-probe|https://flops.test"
            conversationId="conv-probe-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
      });
      const targetId = String(
        tree.root.findByProps({ testID: 'cobrowser-web-instance-shared:t1' }).props.nativeID || '',
      );
      expect(nativeObscuredBottom).toBe(48);
      expect(callHistory).toHaveLength(1);
      const firstToken = callHistory[0].token;

      // 2) 收窄抽屉（sheetTopY=172 -> viewportHeight=60 -> desired=36）：
      //    触发 effect cleanup 中止挂起的 firstToken，但未知写入记录 48pt 必须持久化保留，
      //    后续 36pt 查找返回 not_found 后必须触发清零 0（即使清零也返回 not_found）
      sheetTopY.value = 172;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="acct-probe|https://flops.test"
            conversationId="conv-probe-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={748}
            sheetBottomInset={702}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cancelHistory).toContainEqual({ nativeId: targetId, token: firstToken });
      // 验证：36pt 返回 not_found 后确实发起了对同 targetId 的清零 0
      expect(callHistory.some((c) => c.nativeId === targetId && c.bottom === 0)).toBe(true);

      // 3) 拉回抽屉到 peek（sheetTopY=644, fallback=96），此时后续查找和清零仍返回 not_found：
      //    原生仍为 48pt，JS 绝不可恢复 96pt 叠加，必须保守保持 contentInset.bottom=48！
      const callsBeforePullBack = callHistory.length;
      sheetTopY.value = 644;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="acct-probe|https://flops.test"
            conversationId="conv-probe-1"
            isFocused
            workspaceVisible
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetTopY}
            sheetTopYMax={682}
            topInset={112}
            viewportBottomInset={276}
            sheetBottomInset={230}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      const pullBackCalls = callHistory.slice(callsBeforePullBack);
      expect(pullBackCalls.some((c) => c.bottom === 48)).toBe(true);
      expect(pullBackCalls.some((c) => c.bottom === 0)).toBe(true);
      expect(nativeObscuredBottom).toBe(48);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 48,
        right: 0,
      });

      // 4) 当后续再次触发同步（例如 onLoadEnd）且本次清零 0 真正成功确认：
      //    原生归 0 后 JS 才安全切回 96pt；随后旧的 firstToken(48) 晚到回执必须被拒绝，绝不覆盖新清零！
      mode = 'clear_succeeds';
      await act(async () => {
        (
          mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e?: {
            nativeEvent?: { url?: string };
          }) => void
        )({ nativeEvent: { url: 'https://docs.example.com/effect-cleanup-probe' } });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(nativeObscuredBottom).toBe(0);
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      // 旧 firstToken(48) 此时晚到 -> 严禁覆盖已确认的清零结果
      await act(async () => {
        resolveLateFirst48?.();
        await Promise.resolve();
      });
      expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual({
        top: 0,
        left: 0,
        bottom: 96,
        right: 0,
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      warnSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      NativeModules.FlopsWebViewInsetModule = origModule;
    }
  });

  test('Safari 风格左侧四态历史导航：空历史禁用、仅后退直达、仅前进直达、双历史首次点展开双箭头胶囊再点实际导航，以及加载进度条/停止/清空/进程退出收起/零视口扰动', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const tab = makeTab('https://docs.example.com/start');
    const liveSheetTopY = { value: 660 };
    const onRefreshTabs = jest.fn();
    const onRelease = jest.fn();
    let tree!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      tree = TestRenderer.create(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-nav"
          isFocused
          workspaceVisible
          toolbarToggleNonce={0}
          retainedWebViewCount={2}
          onReleaseBackgroundTabs={onRelease}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={onRefreshTabs}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={660}
          topInset={84}
          viewportBottomInset={192}
        />,
      );
    });

    const viewportBefore = flattenStyle(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
    );
    const contentInsetBefore = mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset;

    // 展开三浮岛工具栏
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-nav"
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          retainedWebViewCount={2}
          onReleaseBackgroundTabs={onRelease}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={onRefreshTabs}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={660}
          topInset={84}
          viewportBottomInset={192}
        />,
      );
    });

    // 展开三浮岛绝不改变 WebView 视口高度或已验收的底部留白！
    const viewportAfter = flattenStyle(
      tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style,
    );
    expect(viewportAfter.height).toBe(viewportBefore.height);
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].contentInset).toEqual(
      contentInsetBefore,
    );

    const wvInst = mockWebViewInstances[0];
    const emitNav = (patch: {
      url?: string;
      canGoBack?: boolean;
      canGoForward?: boolean;
      loading?: boolean;
    }) => {
      const latest = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      act(() => {
        (latest.onNavigationStateChange as (s: Record<string, unknown>) => void)({
          url: patch.url ?? 'https://docs.example.com/start',
          canGoBack: patch.canGoBack ?? false,
          canGoForward: patch.canGoForward ?? false,
          loading: patch.loading ?? false,
        });
      });
    };

    // 状态 A：空历史 (!back && !fwd) -> 左箭头仍可点击，空闲态点击执行 reload()，加载态点击执行 stopLoading()
    emitNav({ canGoBack: false, canGoForward: false, loading: false });
    const emptyHistoryBack = findPressable(tree, 'cobrowser-back-btn');
    expect(emptyHistoryBack.props.disabled).toBeFalsy();
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-expand-btn' })).toHaveLength(0);
    // 状态 A：空历史 (!back && !fwd) -> 左箭头仍可点击，无论是否正在加载均执行刷新（绝不切为 stopLoading），无障碍标签恒为「刷新网页」
    expect(emptyHistoryBack.props.accessibilityLabel).toBe('刷新网页');
    expect(tree.root.findAllByProps({ testID: 'cobrowser-forward-btn' })).toHaveLength(0);
    act(() => {
      emptyHistoryBack.props.onPress();
    });
    expect(wvInst.reload).toHaveBeenCalledTimes(1);
    expect(wvInst.goBack).not.toHaveBeenCalled();
    expect(wvInst.stopLoading).not.toHaveBeenCalled();
    // 刷新立即进入加载态并显示进度条，完成 onLoadStart -> onLoadProgress -> onLoadEnd 后加载态收敛
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
    act(() => {
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e: unknown) => void)({
        nativeEvent: { url: 'https://docs.example.com/start' },
      });
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadProgress as (e: unknown) => void)({
        nativeEvent: { progress: 0.7 },
      });
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
        nativeEvent: { url: 'https://docs.example.com/start' },
      });
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

    // 空历史加载中（loading=true）：点击左箭头仍必须执行 reload()（绝不复用 stopLoading），且无障碍标签仍为「刷新网页」
    emitNav({ canGoBack: false, canGoForward: false, loading: true });
    const loadingEmptyBack = findPressable(tree, 'cobrowser-back-btn');
    expect(loadingEmptyBack.props.accessibilityLabel).toBe('刷新网页');
    act(() => {
      loadingEmptyBack.props.onPress();
    });
    expect(wvInst.reload).toHaveBeenCalledTimes(2);
    expect(wvInst.stopLoading).not.toHaveBeenCalled();
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
    act(() => {
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadStart as (e: unknown) => void)({
        nativeEvent: { url: 'https://docs.example.com/start' },
      });
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
        nativeEvent: { url: 'https://docs.example.com/start' },
      });
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
    wvInst.reload.mockClear();
    wvInst.stopLoading.mockClear();
    emitNav({ canGoBack: false, canGoForward: false, loading: false });

    // 状态 B：仅后退无前进 (back && !fwd) -> 直接点后退立即执行 goBack()
    emitNav({ url: 'https://docs.example.com/p2', canGoBack: true, canGoForward: false });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-expand-btn' })).toHaveLength(0);
    act(() => {
      findPressable(tree, 'cobrowser-back-btn').props.onPress();
    });
    expect(wvInst.goBack).toHaveBeenCalledTimes(1);

    // 状态 C：仅前进无后退 (!back && fwd) -> 直接展示前进圆钮并立即执行 goForward()
    emitNav({ url: 'https://docs.example.com/start', canGoBack: false, canGoForward: true });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-back-btn' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-expand-btn' })).toHaveLength(0);
    act(() => {
      findPressable(tree, 'cobrowser-forward-btn').props.onPress();
    });
    expect(wvInst.goForward).toHaveBeenCalledTimes(1);

    // 状态 D：同时有后退与前进 (back && fwd) -> 首次点击展开双箭头胶囊，不触发导航，且单箭头右下角不再显示小点提示；第二次按具体箭头才导航
    emitNav({ url: 'https://docs.example.com/mid', canGoBack: true, canGoForward: true });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-expand-btn' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-capsule' })).toHaveLength(0);
    const leftIslandWrap = tree.root.find(
      (n) => typeof n.type === 'string' && n.props?.testID === 'cobrowser-left-island',
    );
    expect(leftIslandWrap.children).toHaveLength(1);

    act(() => {
      findPressable(tree, 'cobrowser-nav-expand-btn').props.onPress();
    });
    expect(wvInst.goBack).toHaveBeenCalledTimes(1);
    expect(wvInst.goForward).toHaveBeenCalledTimes(1);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-capsule' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-back-btn' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-forward-btn' }).length).toBeGreaterThan(0);

    act(() => {
      findPressable(tree, 'cobrowser-forward-btn').props.onPress();
    });
    expect(wvInst.goForward).toHaveBeenCalledTimes(2);
    act(() => {
      findPressable(tree, 'cobrowser-back-btn').props.onPress();
    });
    expect(wvInst.goBack).toHaveBeenCalledTimes(2);

    // 当 canGoForward 变为 false 时，双箭头胶囊自动合拢回单返回圆钮
    emitNav({ url: 'https://docs.example.com/end', canGoBack: true, canGoForward: false });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-capsule' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-back-btn' }).length).toBeGreaterThan(0);

    // 加载进度条内嵌在中间地址胶囊底边，加载态点击右侧按钮执行 stopLoading() 而非 reload()
    emitNav({ url: 'https://docs.example.com/end', canGoBack: true, canGoForward: false, loading: true });
    act(() => {
      (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadProgress as (e: unknown) => void)({
        nativeEvent: { progress: 0.45 },
      });
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
    act(() => {
      findPressable(tree, 'cobrowser-reload-btn').props.onPress();
    });
    expect(wvInst.stopLoading).toHaveBeenCalledTimes(1);
    expect(wvInst.reload).not.toHaveBeenCalled();

    // 菜单真实动作项验证（刷新/原页/同步桌面状态/释放其他后台页，无虚构能力）
    emitNav({ url: 'https://docs.example.com/end', canGoBack: true, canGoForward: false, loading: false });
    act(() => {
      findPressable(tree, 'cobrowser-info-btn').props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-menu-reload-btn' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-reset-origin-btn' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-info-sync-btn' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-release-bg-btn' }).length).toBeGreaterThan(0);
    act(() => {
      findPressable(tree, 'cobrowser-menu-reload-btn').props.onPress();
    });
    expect(wvInst.reload).toHaveBeenCalledTimes(1);

    // 地址编辑态：隐藏左右浮岛（pointerEvents='none'），清空按钮同步清草稿，IME onSubmitEditing 直接提交原生文本
    act(() => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-right-island' })[0].props.pointerEvents,
    ).toBe('none');
    expect(tree.root.findAllByProps({ testID: 'cobrowser-address-clear-btn' }).length).toBeGreaterThan(0);
    act(() => {
      findPressable(tree, 'cobrowser-address-clear-btn').props.onPress();
    });
    expect(tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.value).toBe('');
    act(() => {
      tree.root.findByProps({ testID: 'cobrowser-address-input' }).props.onSubmitEditing({
        nativeEvent: { text: 'https://ime.example.com/path' },
      });
    });
    expect(mockWebViewPropsLog[mockWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://ime.example.com/path',
    });

    // 渲染进程退出：立即收起工具栏且拒绝 toolbarToggleNonce 唤出
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-nav"
          isFocused
          workspaceVisible
          toolbarToggleNonce={2}
          retainedWebViewCount={2}
          onReleaseBackgroundTabs={onRelease}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={onRefreshTabs}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={660}
          topInset={84}
          viewportBottomInset={192}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' }).length).toBeGreaterThan(0);
    act(() => {
      (
        mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onContentProcessDidTerminate as () => void
      )();
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);
    await act(async () => {
      tree.update(
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-nav"
          isFocused
          workspaceVisible
          toolbarToggleNonce={3}
          retainedWebViewCount={2}
          onReleaseBackgroundTabs={onRelease}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={onRefreshTabs}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={660}
          topInset={84}
          viewportBottomInset={192}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('深浅色与 iOS 26+ Liquid Glass / iOS < 26 & Android 回退外观：绝不给 BouncyGlassCard 宿主挂 overflow/borderRadius 或 opacity:0，且深浅网页对比度均 >= 4.5:1', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const appColors = require('../src/theme/appColors');
    const tab = makeTab('https://theme.example.com/page');
    const origOs = Platform.OS;
    const origVer = Platform.Version;
    try {
      // 1) 暗黑模式 + Android 等效降级组件校验：
      //    - 单圆钮复用 AnimatedCircleButton（AndroidWorkletBouncy，c.surface + 圆角 22 + 真实 Tap 手势弹簧放大）
      //    - 中间地址胶囊复用 CrossPlatformGlassCapsule（c.surface + 圆角 22 + raw touch 弹簧放大）
      mockAppIsDark = true;
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      Object.defineProperty(Platform, 'Version', { value: 34, configurable: true });
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-theme"
            isFocused
            workspaceVisible
            toolbarToggleNonce={0}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={84}
            viewportBottomInset={192}
          />,
        );
      });
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-theme"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            topInset={84}
            viewportBottomInset={192}
          />,
        );
      });
      for (const btnTid of ['cobrowser-back-btn', 'cobrowser-collapse-btn']) {
        const nodes = tree.root.findAll(
          (n) => n.props?.testID === btnTid && n.props?.style !== undefined,
        );
        expect(nodes.length).toBeGreaterThan(0);
        const st = flattenStyle(nodes[nodes.length - 1].props.style);
        expect(st.backgroundColor).toBe(appColors.darkColors.surface);
        expect(st.borderRadius).toBe(22);
      }
      const centerNodes = tree.root.findAll(
        (n) => n.props?.testID === 'cobrowser-center-island' && n.props?.style !== undefined,
      );
      expect(centerNodes.length).toBeGreaterThan(0);
      const centerSt = flattenStyle(centerNodes[centerNodes.length - 1].props.style);
      expect(centerSt.backgroundColor).toBe(appColors.darkColors.surface);
      expect(centerSt.borderRadius).toBe(22);
      expect(typeof centerNodes[centerNodes.length - 1].props.onTouchStart).toBe('function');
      await act(async () => {
        tree.unmount();
      });

      // 2) iOS 26+ Liquid Glass（浅色 & 暗黑双主题）：
      //    - 单圆钮复用 AnimatedCircleButton（BouncyButtonNative + 原生 SF Symbol，自动剥离 backgroundColor/border/shadow，绝不嵌套双层玻璃）；
      //    - 组合胶囊复用 CrossPlatformGlassCapsule（BouncyGlassCard interactive=true + cornerRadius=22，无 overflow/borderRadius 裁剪、无遮挡玻璃的不透明内衬）；
      //    - 祖先 cobrowser-bottom-toolbar-card 保持 opacity=1（不触发 allowsGroupOpacity）。
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      Object.defineProperty(Platform, 'Version', { value: '26.1', configurable: true });
      for (const darkFlag of [false, true]) {
        mockAppIsDark = darkFlag;
        const themeColors = darkFlag ? appColors.darkColors : appColors.lightColors;
        await act(async () => {
          tree = TestRenderer.create(
            <CobrowserWebViewPage
              tab={tab}
              accountKey="u1|https://flops.test"
              conversationId="conv-theme-ios26"
              isFocused
              workspaceVisible
              toolbarToggleNonce={0}
              deviceSummary={ONLINE_SUMMARY}
              onRefreshTabs={jest.fn()}
              topInset={84}
              viewportBottomInset={192}
            />,
          );
        });
        await act(async () => {
          tree.update(
            <CobrowserWebViewPage
              tab={tab}
              accountKey="u1|https://flops.test"
              conversationId="conv-theme-ios26"
              isFocused
              workspaceVisible
              toolbarToggleNonce={1}
              deviceSummary={ONLINE_SUMMARY}
              onRefreshTabs={jest.fn()}
              topInset={84}
              viewportBottomInset={192}
            />,
          );
        });

        const dockCardStyle = flattenStyle(
          tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar-card' }).props.style,
        );
        expect(dockCardStyle.opacity).toBe(1);

        const verifyNativeGlassButton = (
          tid: string,
          expectedSfSymbol: string,
          expectedColor: string,
        ) => {
          const nativeBtns = tree.root.findAll(
            (n) => n.props?.testID === tid && n.props?.sfSymbolName !== undefined,
          );
          expect(nativeBtns.length).toBeGreaterThan(0);
          const nativeBtn = nativeBtns[0];
          expect(nativeBtn.props.sfSymbolName).toBe(expectedSfSymbol);
          expect(nativeBtn.props.sfSymbolPointSize).toBe(16);
          expect(nativeBtn.props.sfSymbolColorHex).toBe(expectedColor);
          const strippedStyle = flattenStyle(nativeBtn.props.style);
          expect(strippedStyle.width).toBe(44);
          expect(strippedStyle.height).toBe(44);
          expect(strippedStyle.backgroundColor).toBeUndefined();
          expect(strippedStyle.borderWidth).toBeUndefined();
          expect(strippedStyle.shadowOpacity).toBeUndefined();
        };

        const verifyGlassCapsule = (tid: string) => {
          const glassHosts = tree.root.findAll(
            (n) =>
              n.props?.testID === tid &&
              n.props?.style !== undefined &&
              n.props?.cornerRadius !== undefined &&
              n.props?.interactive !== undefined,
          );
          expect(glassHosts.length).toBeGreaterThan(0);
          const glassHost = glassHosts[0];
          expect(glassHost.props.cornerRadius).toBe(22);
          expect(glassHost.props.glassStyle).toBe('regular');
          expect(glassHost.props.interactive).toBe(true);
          const hostStyle = flattenStyle(glassHost.props.style);
          expect(Number(hostStyle.height)).toBe(44);
          expect(hostStyle.overflow).toBeUndefined();
          expect(hostStyle.borderRadius).toBeUndefined();
          expect(hostStyle.backgroundColor).toBeUndefined();
          expect(Number(hostStyle.shadowOpacity)).toBeGreaterThan(0);
          // 绝不再套遮挡原生 Liquid Glass 的不透明内衬，也绝不嵌套 BouncyButtonNative
          expect(tree.root.findAllByProps({ testID: `${tid}-scrim` })).toHaveLength(0);
          expect(
            glassHost.findAll((n) => typeof n.props?.sfSymbolName === 'string'),
          ).toHaveLength(0);
        };

        verifyNativeGlassButton('cobrowser-back-btn', 'chevron.backward', themeColors.textPrimary);
        verifyNativeGlassButton('cobrowser-collapse-btn', 'chevron.down', themeColors.textPrimary);
        verifyGlassCapsule('cobrowser-center-island');

        // 切入编辑态，校验编辑胶囊走 BouncyGlassCard interactive，取消圆钮走 AnimatedCircleButton xmark
        act(() => {
          findPressable(tree, 'cobrowser-address-bar').props.onPress();
        });
        verifyGlassCapsule('cobrowser-edit-island');
        verifyNativeGlassButton('cobrowser-address-cancel-btn', 'xmark', themeColors.textPrimary);

        await act(async () => {
          tree.unmount();
        });
      }
    } finally {
      mockAppIsDark = false;
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      Object.defineProperty(Platform, 'Version', { value: origVer, configurable: true });
    }
  });

  test('拖拽抽屉期间冻结 WebView 视口高度与原生 obscuredContentInsets，待停稳后一次同步；底部三浮岛与提示条避让继续逐帧实时动画', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const origOs = Platform.OS;
    const origModule = NativeModules.FlopsWebViewInsetModule;
    const nativeApplyCalls: Array<{ nativeId: string; bottom: number }> = [];
    const mockInsetModule = {
      isObscuredContentInsetsSupported: true,
      setObscuredBottomInset: jest.fn(
        (nativeId: string, bottom: number, requestToken: string) => {
          nativeApplyCalls.push({ nativeId, bottom });
          return Promise.resolve({
            applied: true,
            reason: 'ok',
            appliedBottom: bottom,
            requestToken,
          });
        },
      ),
      cancelObscuredBottomInset: jest.fn(),
    };

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      NativeModules.FlopsWebViewInsetModule = mockInsetModule;

      const tab = makeTab('https://docs.example.com/settled-drag');
      const liveSheetTopY = { value: 660 };
      let settledY = 660;
      const recordedHeights: number[] = [];

      const renderAt = (nonce = 1) => (
        <CobrowserWebViewPage
          tab={tab}
          accountKey="u1|https://flops.test"
          conversationId="conv-settled"
          isFocused
          workspaceVisible
          toolbarToggleNonce={nonce}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={liveSheetTopY as never}
          sheetTopYMax={660}
          settledSheetTopY={settledY}
          topInset={84}
          viewportBottomInset={192}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderAt(0));
      });
      await act(async () => {
        tree.update(renderAt(1));
      });

      const readViewportHeight = () =>
        Number(
          flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style)
            .height,
        );
      const readDockTranslateY = () => {
        const dockNodes = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' });
        if (!dockNodes.length) return null;
        const st = flattenStyle(dockNodes[0].props.style);
        return (st.transform as Array<{ translateY?: number }>)?.[0]?.translateY ?? null;
      };

      const initialHeight = readViewportHeight();
      expect(initialHeight).toBe(576); // 660 - 84
      expect(nativeApplyCalls).toHaveLength(1);
      expect(nativeApplyCalls[0].bottom).toBe(48);
      recordedHeights.push(initialHeight);

      // 1) 模拟拖拽抽屉从 peek(660) 一路拖经 mid(444) 到极窄(136) 再回到 460（期间 settledY 保持 660 冻结）：
      //    - WebView 高度恒为 576（0 次重排）；
      //    - 原生 obscuredContentInsets 0 次额外调用；
      //    - 底部三浮岛跟随实时 sheetTopY 逐帧平滑移动！
      const dragFrames = [610, 540, 444, 320, 220, 148];
      for (const y of dragFrames) {
        liveSheetTopY.value = y;
        await act(async () => {
          tree.update(renderAt(1));
        });
        const h = readViewportHeight();
        if (h !== recordedHeights[recordedHeights.length - 1]) {
          recordedHeights.push(h);
        }
        // 底部三浮岛在非极窄帧上实时跟随 liveSheetTopY（barTopY = y - 8 - 44）
        if (y >= 150) {
          expect(readDockTranslateY()).toBe(y - 8 - 44);
        }
      }
      expect(recordedHeights).toEqual([576]);
      expect(nativeApplyCalls).toHaveLength(1);

      // 2) 抽屉真正停稳到高档窄位 (settledY = 140 -> 高度 56pt -> obscuredInset 32pt)：
      //    仅在停稳这一刻一次性同步高度 (576 -> 56) 与原生 obscured inset (48 -> 32)！
      liveSheetTopY.value = 140;
      settledY = 140;
      await act(async () => {
        tree.update(renderAt(1));
      });
      const settledHeight = readViewportHeight();
      if (settledHeight !== recordedHeights[recordedHeights.length - 1]) {
        recordedHeights.push(settledHeight);
      }
      expect(recordedHeights).toEqual([576, 56]);
      expect(nativeApplyCalls).toHaveLength(2);
      expect(nativeApplyCalls[1].bottom).toBe(32);

      // 3) 模拟取消拖拽回弹回 140（liveSheetTopY 波动 140 -> 480 -> 140，settledY 不变）：0 次重排、0 次原生调用
      for (const y of [260, 480, 310, 140]) {
        liveSheetTopY.value = y;
        await act(async () => {
          tree.update(renderAt(1));
        });
        const h = readViewportHeight();
        if (h !== recordedHeights[recordedHeights.length - 1]) {
          recordedHeights.push(h);
        }
      }
      expect(recordedHeights).toEqual([576, 56]);
      expect(nativeApplyCalls).toHaveLength(2);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      NativeModules.FlopsWebViewInsetModule = origModule;
    }
  });

  test('内网提示条与网页舞台顶沿起点在拖拽期间冻结：拖越遮挡阈值绝不中途挂载/移除提示条，停稳后一次性同步且保留关闭提示功能', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };

    const lanTab = makeTab('http://192.168.1.50:3000/app');
    const liveSheetTopY = { value: 660 };
    let settledY = 660;

    const renderPage = () => (
      <CobrowserWebViewPage
        tab={lanTab}
        accountKey="u1|https://flops.test"
        conversationId="conv-lan-freeze"
        isFocused
        workspaceVisible
        deviceSummary={ONLINE_SUMMARY}
        onRefreshTabs={jest.fn()}
        sheetTopY={liveSheetTopY as never}
        sheetTopYMax={660}
        settledSheetTopY={settledY}
        topInset={84}
        viewportBottomInset={192}
      />
    );

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(renderPage());
    });

    const readViewportHeight = () =>
      Number(
        flattenStyle(tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' }).props.style)
          .height,
      );
    const hasBanner = () => tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length > 0;

    // 初始停稳在 660：内网提示条挂载，舞台起点 = 84 + 44 = 128，视口高度 = 660 - 128 = 532
    expect(hasBanner()).toBe(true);
    expect(readViewportHeight()).toBe(532);

    // 1) 拖拽抽屉反复越过提示条遮挡临界线（660 -> 300 -> 160 -> 128 -> 160 -> 300），settledY 保持 660 冻结：
    //    提示条挂载态与网页舞台高度全程纹丝不动（0 次中途移除/重挂、0 次视口重排）！
    for (const y of [450, 260, 160, 128, 150, 300]) {
      liveSheetTopY.value = y;
      await act(async () => {
        tree.update(renderPage());
      });
      expect(hasBanner()).toBe(true);
      expect(readViewportHeight()).toBe(532);
    }

    // 2) 抽屉停稳在极窄遮挡位（settledY = 128）：停稳时刻一次性移除提示条并同步高度至 128 - 84 = 44
    liveSheetTopY.value = 128;
    settledY = 128;
    await act(async () => {
      tree.update(renderPage());
    });
    expect(hasBanner()).toBe(false);
    expect(readViewportHeight()).toBe(44);

    // 3) 抽屉停稳回安全可见位（settledY = 220）：一次性恢复提示条并同步高度至 220 - 128 = 92
    liveSheetTopY.value = 220;
    settledY = 220;
    await act(async () => {
      tree.update(renderPage());
    });
    expect(hasBanner()).toBe(true);
    expect(readViewportHeight()).toBe(92);

    // 4) 既有手动关闭提示条功能不受影响：点击关闭按钮立即收起提示条并释放 44pt 空间至 220 - 84 = 136
    const closeBtn = tree.root.findByProps({ accessibilityLabel: '关闭提示' });
    await act(async () => {
      closeBtn.props.onPress();
    });
    expect(hasBanner()).toBe(false);
    expect(readViewportHeight()).toBe(136);

    await act(async () => {
      tree.unmount();
    });
  });
});

describe('CobrowserStatusPage: 各类状态槽位诚实展示', () => {
  const baseProps: CobrowserStatusPageProps = {
    hasSession: true,
    conversationId: 'conv-1',
    hasLoaded: true,
    loading: false,
    refreshing: false,
    authExpired: false,
    forbiddenError: null,
    error: null,
    deviceSummary: ONLINE_SUMMARY,
    onRefresh: jest.fn(),
    topInset: 80,
    viewportBottomInset: 260,
  };

  test('精确区分登录失效、403、网络错误、加载中与空态（不再展示设备授权隐藏拦截页）', async () => {
    const cases: Array<[string, Partial<CobrowserStatusPageProps>, string]> = [
      ['cobrowser-auth-state', { authExpired: true }, '需要重新登录'],
      ['cobrowser-forbidden-state', { forbiddenError: 'Forbidden 403' }, '无权访问'],
      ['cobrowser-error', { error: '网络超时' }, '获取浏览器标签失败'],
      ['cobrowser-loading', { loading: true, hasLoaded: false }, '正在同步浏览器标签'],
      ['cobrowser-empty', {}, '暂无浏览器标签页'],
    ];

    for (const [testID, override, expectedText] of cases) {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<CobrowserStatusPage {...baseProps} {...override} />);
      });
      expect(tree.root.findAllByProps({ testID }).length).toBeGreaterThan(0);
      const text = collectAllText(tree);
      expect(text).toContain(expectedText);
      expect(text).not.toContain('已授权的浏览器标签');
      await act(async () => {
        tree.unmount();
      });
    }
  });
});

describe('CobrowserBottomDock: 左右箭头视觉居中与触摸热区', () => {
  test('展开浏览器工具栏左右箭头（单左/单右/双向展开态/右侧向下/编辑取消）字形盒归一化、光学居中微调与完整触摸热区（亮暗主题 + iOS26/Android）', async () => {
    const flattenStyle = (styleProp: unknown): Record<string, unknown> => {
      if (!styleProp) return {};
      if (Array.isArray(styleProp)) {
        return Object.assign({}, ...styleProp.map(flattenStyle));
      }
      return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
    };
    const origOs = Platform.OS;
    const origVer = Platform.Version;

    const assertGlyphCentered = (
      tree: TestRenderer.ReactTestRenderer,
      btnTestId: string,
      expectedIconName: string,
      expectedSize: number,
      expectedTransform: Array<{ translateX?: number; translateY?: number }> | null,
      expectFullHit: 'circle' | 'dualHalf',
      expectedSfSymbol?: string,
    ) => {
      const btn = findPressable(tree, btnTestId);
      const rawStyle = btn.props.style;
      const btnStyle = flattenStyle(
        typeof rawStyle === 'function' ? rawStyle({ pressed: false }) : rawStyle,
      );
      if (expectFullHit === 'circle') {
        expect(btnStyle.width).toBe(44);
        expect(btnStyle.height).toBe(44);
        expect(btnStyle.borderRadius).toBe(22);
        if (Platform.OS === 'ios' && expectedSfSymbol) {
          const nativeBtns = btn.findAll((n) => n.props?.sfSymbolName === expectedSfSymbol);
          expect(nativeBtns.length).toBeGreaterThan(0);
          expect(nativeBtns[0].props.sfSymbolPointSize).toBe(16);
        }
      } else {
        expect(btnStyle.flex).toBe(1);
        expect(btnStyle.height).toBe('100%');
      }
      expect(btnStyle.alignItems).toBe('center');
      expect(btnStyle.justifyContent).toBe('center');
      // 光学微调仅作用在图标字形自身，绝不平移按钮触摸热区
      expect(btnStyle.transform).toBeUndefined();

      const icons = btn.findAll((n) => n.props?.name === expectedIconName && n.props?.size === expectedSize);
      expect(icons.length).toBeGreaterThan(0);
      const iconStyle = flattenStyle(icons[0].props.style);
      expect(iconStyle.width).toBe(expectedSize);
      expect(iconStyle.height).toBe(expectedSize);
      expect(iconStyle.lineHeight).toBe(expectedSize);
      expect(iconStyle.textAlign).toBe('center');
      expect(iconStyle.textAlignVertical).toBe('center');
      expect(iconStyle.includeFontPadding).toBe(false);
      if (expectedTransform) {
        expect(iconStyle.transform).toEqual(expectedTransform);
      } else {
        expect(iconStyle.transform).toBeUndefined();
      }
    };

    try {
      const envMatrix: Array<{ os: 'ios' | 'android'; version: string | number; isDark: boolean }> = [
        { os: 'ios', version: '26.2', isDark: false },
        { os: 'ios', version: '26.2', isDark: true },
        { os: 'android', version: 35, isDark: false },
        { os: 'android', version: 35, isDark: true },
      ];

      for (const env of envMatrix) {
        Object.defineProperty(Platform, 'OS', { value: env.os, configurable: true });
        Object.defineProperty(Platform, 'Version', { value: env.version, configurable: true });
        mockAppIsDark = env.isDark;

        const tab = makeTab('https://apple.example.com/sign-in');
        const renderDock = (nonce: number) => (
          <CobrowserWebViewPage
            tab={tab}
            accountKey="u1|https://flops.test"
            conversationId="conv-arrow-align"
            isFocused
            workspaceVisible
            toolbarToggleNonce={nonce}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={{ value: 660 } as never}
            sheetTopYMax={660}
            topInset={84}
            viewportBottomInset={260}
          />
        );
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(renderDock(0));
        });
        await act(async () => {
          tree.update(renderDock(1));
        });

        // 1) 空历史（禁用左箭头）+ 右侧向下箭头
        assertGlyphCentered(
          tree,
          'cobrowser-back-btn',
          'chevron-back',
          20,
          [{ translateX: -1 }],
          'circle',
          'chevron.backward',
        );
        assertGlyphCentered(
          tree,
          'cobrowser-collapse-btn',
          'chevron-down',
          20,
          [{ translateY: 1 }],
          'circle',
          'chevron.down',
        );

        // 2) 仅前进历史（direct_forward）
        act(() => {
          const latestNav = mockWebViewPropsLog[mockWebViewPropsLog.length - 1]
            .onNavigationStateChange as ((s: Record<string, unknown>) => void) | undefined;
          latestNav?.({
            url: 'https://apple.example.com/sign-in',
            canGoBack: false,
            canGoForward: true,
            loading: false,
          });
        });
        assertGlyphCentered(
          tree,
          'cobrowser-forward-btn',
          'chevron-forward',
          20,
          [{ translateX: 1 }],
          'circle',
          'chevron.forward',
        );

        // 3) 同时存在后退与前进历史：先显示单圆钮 expand_trigger，点击后展开双箭头 [ < | > ]
        act(() => {
          const latestNav = mockWebViewPropsLog[mockWebViewPropsLog.length - 1]
            .onNavigationStateChange as ((s: Record<string, unknown>) => void) | undefined;
          latestNav?.({
            url: 'https://apple.example.com/step2',
            canGoBack: true,
            canGoForward: true,
            loading: false,
          });
        });
        assertGlyphCentered(
          tree,
          'cobrowser-nav-expand-btn',
          'chevron-back',
          20,
          [{ translateX: -1 }],
          'circle',
          'chevron.backward',
        );

        act(() => {
          findPressable(tree, 'cobrowser-nav-expand-btn').props.onPress();
        });
        expect(tree.root.findAllByProps({ testID: 'cobrowser-nav-capsule' }).length).toBeGreaterThan(0);
        assertGlyphCentered(
          tree,
          'cobrowser-back-btn',
          'chevron-back',
          19,
          [{ translateX: -1 }],
          'dualHalf',
        );
        assertGlyphCentered(
          tree,
          'cobrowser-forward-btn',
          'chevron-forward',
          19,
          [{ translateX: 1 }],
          'dualHalf',
        );
        assertGlyphCentered(
          tree,
          'cobrowser-collapse-btn',
          'chevron-down',
          20,
          [{ translateY: 1 }],
          'circle',
          'chevron.down',
        );

        // 4) 编辑态取消按钮 × 同样具备完整 44×44 热区与归一化字形盒（对称字形无多余平移）
        act(() => {
          findPressable(tree, 'cobrowser-address-bar').props.onPress();
        });
        assertGlyphCentered(
          tree,
          'cobrowser-address-cancel-btn',
          'close',
          20,
          null,
          'circle',
          'xmark',
        );

        await act(async () => {
          tree.unmount();
        });
      }
    } finally {
      mockAppIsDark = false;
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      Object.defineProperty(Platform, 'Version', { value: origVer, configurable: true });
    }
  });

  test('iOS 26 Liquid Glass 防消失回归：浏览态与编辑态固定 zIndex 不反转、玻璃祖先恒 opacity=1、禁用左钮不降 host opacity', async () => {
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
      Object.defineProperty(Platform, 'Version', { value: '26.0', configurable: true });

      const tab = makeTab('https://idmsa.apple.com/IDMSWebAuth/signin');
      const sheetTopY = { value: 440 } as never;
      const renderGlassDock = (nonce: number) => (
        <CobrowserWebViewPage
          tab={tab}
          accountKey="acct-glass"
          conversationId="conv-glass"
          isFocused
          workspaceVisible
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={sheetTopY}
          sheetTopYMax={660}
          topInset={84}
          viewportBottomInset={220}
          hostHeight={852}
          followKeyboardWhenEditing
          toolbarToggleNonce={nonce}
        />
      );
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderGlassDock(0));
      });

      const readLayerZIndices = () => {
        const card = tree.root.find(
          (n) => typeof n.type === 'string' && n.props?.testID === 'cobrowser-bottom-toolbar-card',
        );
        const rows = (card.children as TestRenderer.ReactTestInstance[]).filter(
          (c) => typeof c === 'object' && c !== null,
        );
        return rows.map((r) => flattenStyle(r.props.style).zIndex);
      };

      // 1) 初始收起态：editOverlayRow(zIndex:1) 在前，islandsRow(zIndex:2) 在后
      expect(readLayerZIndices()).toEqual([1, 2]);
      const dockInitial = tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' });
      expect(flattenStyle(dockInitial.props.style).opacity).toBe(1);

      // 2) 展开三浮岛：zIndex 严禁反转，禁用返回圆钮宿主不得置 opacity: 0.4
      await act(async () => {
        tree.update(renderGlassDock(1));
      });
      expect(readLayerZIndices()).toEqual([1, 2]);
      const backBtn = findPressable(tree, 'cobrowser-back-btn');
      expect(flattenStyle(backBtn.props.style).opacity).toBeUndefined();

      // 3) 进入地址编辑态 -> 取消返回浏览态 -> 收起：全程固定 [1, 2]，绝不触发 Fabric 重排 remount
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(readLayerZIndices()).toEqual([1, 2]);
      expect(
        flattenStyle(tree.root.findByProps({ testID: 'cobrowser-bottom-toolbar' }).props.style)
          .opacity,
      ).toBe(1);

      await act(async () => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
      expect(readLayerZIndices()).toEqual([1, 2]);

      await act(async () => {
        findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
      });
      expect(readLayerZIndices()).toEqual([1, 2]);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      Object.defineProperty(Platform, 'Version', { value: origVer, configurable: true });
    }
  });

  test('展开↔收起中途反向交互：展开中途点收起立即反向，收起中途点击收缩胶囊立即重新展开且收起后绝不残留拦截层', async () => {
    const tab = makeTab('https://docs.example.com/reversal');
    const sheetTopY = { value: 460 } as never;
    const progressSV = { value: 0 };
    const targetSV = { value: 0 };
    const renderPage = (nonce: number) => (
      <CobrowserWebViewPage
        tab={tab}
        accountKey="acct-rev"
        conversationId="conv-rev"
        isFocused
        workspaceVisible
        deviceSummary={ONLINE_SUMMARY}
        onRefreshTabs={jest.fn()}
        sheetTopY={sheetTopY}
        sheetTopYMax={660}
        topInset={84}
        viewportBottomInset={200}
        hostHeight={852}
        toolbarToggleNonce={nonce}
        toolbarProgressSV={progressSV as never}
        toolbarTargetSV={targetSV as never}
      />
    );
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(renderPage(0));
    });
    expect(targetSV.value).toBe(0);

    // 1) 展开工具栏 -> 进度尚在中途（0.45）时点收起 -> targetSV 立刻切回 0，并挂载收起中途反点承接层
    await act(async () => {
      tree.update(renderPage(1));
    });
    expect(targetSV.value).toBe(1);
    progressSV.value = 0.45;
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    expect(targetSV.value).toBe(0);

    // 模拟收起弹簧仍在 0.45（尚未落回 <0.05）时触发 re-render，承接层处于 centerAddressRow 之后（顶层）且内部地址行禁用触摸防抢点
    progressSV.value = 0.45;
    await act(async () => {
      tree.update(renderPage(1));
    });
    const reexpandCatch = tree.root.findAllByProps({ testID: 'cobrowser-collapse-reexpand-catch' });
    expect(reexpandCatch.length).toBeGreaterThan(0);
    // 验证收起中途点击收缩胶囊立即反向重展开
    await act(async () => {
      reexpandCatch[0].props.onPress();
    });
    expect(targetSV.value).toBe(1);
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');

    // 2) 完全收起落位（progress=0）：承接层不存在，底部 dock 彻底回到 pointerEvents='none'
    await act(async () => {
      findPressable(tree, 'cobrowser-collapse-btn').props.onPress();
    });
    progressSV.value = 0;
    await act(async () => {
      tree.update(renderPage(1));
    });
    expect(tree.root.findAllByProps({ testID: 'cobrowser-collapse-reexpand-catch' })).toHaveLength(0);
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('none');

    await act(async () => {
      tree.unmount();
    });
  });

  test('权威原生零重建刷新桥：首次未提交、已提交未结束、加载失败后、普通空闲均零重建，且旧账号/旧实例回调与晚到失败回执严禁污染新会话', async () => {
    const origNativeMod = NativeModules.FlopsWebViewInsetModule;
    let deferredResolve: ((v: unknown) => void) | null = null;
    const nativeCancelReloadSpy = jest.fn();
    const nativeReloadSpy = jest.fn(
      (
        nativeId: string,
        expectedInitialUrl: string,
        _allowInitialGetReplay: boolean,
        requestToken: string,
      ) => {
        if (expectedInitialUrl.includes('deferred-stale')) {
          return new Promise((resolve) => {
            deferredResolve = resolve;
          });
        }
        return Promise.resolve({
          reloaded: true,
          method: 'wkwebview_load_request',
          reason: 'ok',
          requestToken,
        });
      },
    );
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: 2,
      reloadWebView: nativeReloadSpy,
      cancelReloadWebView: nativeCancelReloadSpy,
    };

    try {
      const slowTab = makeTab('https://slow.example.com/probe');
      const sheetY = { value: 480 } as never;
      const renderFor = (acct: string, conv: string, tabItem = slowTab) => (
        <CobrowserWebViewPage
          tab={tabItem}
          accountKey={acct}
          conversationId={conv}
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={sheetY}
          sheetTopYMax={660}
          topInset={96}
          viewportBottomInset={200}
        />
      );

      let preTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        preTree = TestRenderer.create(renderFor('u1|https://flops.test', 'conv-native-reload'));
      });
      const instNode = preTree.root.findByProps({
        testID: `cobrowser-web-instance-${slowTab.key}`,
      });
      const initialKey = instNode._fiber.key;
      const initialNativeId = instNode.props.nativeID;
      expect(typeof initialNativeId).toBe('string');
      const wvInst = mockWebViewInstances[mockWebViewInstances.length - 1];

      // 1) 首次未提交加载中（onLoadEnd 未到）：走原生 reloadWebView（allowInitialGetReplay=true），零重建，绝不调用 stopLoading
      expect(findPressable(preTree, 'cobrowser-back-btn').props.accessibilityLabel).toBe('刷新网页');
      await act(async () => {
        findPressable(preTree, 'cobrowser-back-btn').props.onPress();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(1);
      expect(nativeReloadSpy.mock.calls[0][0]).toBe(initialNativeId);
      expect(nativeReloadSpy.mock.calls[0][1]).toBe('https://slow.example.com/probe');
      expect(nativeReloadSpy.mock.calls[0][2]).toBe(true);
      expect(wvInst.stopLoading).not.toHaveBeenCalled();
      expect(wvInst.reload).not.toHaveBeenCalled();
      expect(
        preTree.root.findByProps({ testID: `cobrowser-web-instance-${slowTab.key}` })._fiber.key,
      ).toBe(initialKey);

      // 2) 文档已提交但子资源仍在加载中（onLoadEnd 仍未触发，loading=true）：同样走原生零重建刷新，绝不重建丢已显示页面状态
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadProgress as (e: unknown) => void)({
          nativeEvent: { progress: 0.65 },
        });
      });
      await act(async () => {
        findPressable(preTree, 'cobrowser-back-btn').props.onPress();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(2);
      expect(
        preTree.root.findByProps({ testID: `cobrowser-web-instance-${slowTab.key}` })._fiber.key,
      ).toBe(initialKey);

      // 3) 首次加载失败（onError + onLoadEnd）：点击空历史左箭头清除错误浮层并走原生原地 loadRequest 刷新，零重建
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onError as (e: unknown) => void)({
          nativeEvent: { code: -1005, description: 'network connection lost' },
        });
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://slow.example.com/probe' },
        });
      });
      expect(preTree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' }).length).toBeGreaterThan(0);
      await act(async () => {
        findPressable(preTree, 'cobrowser-back-btn').props.onPress();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(3);
      expect(preTree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' })).toHaveLength(0);
      expect(
        preTree.root.findByProps({ testID: `cobrowser-web-instance-${slowTab.key}` })._fiber.key,
      ).toBe(initialKey);

      // 4) 切账号/会话后：立刻取消旧实例排队刷新，保留的旧按钮闭包与晚到失败原生回执严禁触发新账号 WebView 的 reload()
      const deferredTab = makeTab('https://slow.example.com/deferred-stale');
      await act(async () => {
        preTree.update(renderFor('u1|https://flops.test', 'conv-old', deferredTab));
      });
      const oldTargetId = preTree.root.findByProps({
        testID: `cobrowser-web-instance-${deferredTab.key}`,
      }).props.nativeID;
      const staleBackOnPress = findPressable(preTree, 'cobrowser-back-btn').props.onPress;
      await act(async () => {
        staleBackOnPress();
      });
      expect(deferredResolve).not.toBeNull();

      // 切换到新账号 u2 -> 立即向原生取消旧实例所有排队中的刷新命令
      nativeCancelReloadSpy.mockClear();
      const newTab = makeTab('https://fresh.example.com/account-b');
      await act(async () => {
        preTree.update(renderFor('u2|https://flops.test', 'conv-new', newTab));
      });
      expect(nativeCancelReloadSpy).toHaveBeenCalledWith(oldTargetId, '');
      const newWvInst = mockWebViewInstances[mockWebViewInstances.length - 1];
      const callsBeforeStale = nativeReloadSpy.mock.calls.length;

      // 重放旧账号按钮闭包 -> 被 isUserActionCurrent 拒绝
      await act(async () => {
        staleBackOnPress();
      });
      expect(nativeReloadSpy.mock.calls.length).toBe(callsBeforeStale);

      // 旧账号在途原生刷新晚到返回 reloaded:false -> 被 owner/instance/epoch 守卫拦截，严禁回退调用新账号 webView.reload()
      await act(async () => {
        deferredResolve!({
          reloaded: false,
          method: 'none',
          reason: 'not_found',
          requestToken: 'stale',
        });
        await Promise.resolve();
      });
      expect(newWvInst.reload).not.toHaveBeenCalled();

      await act(async () => {
        preTree.unmount();
      });
    } finally {
      NativeModules.FlopsWebViewInsetModule = origNativeMod;
    }
  });

  test('单次操作至多一次派发（超时/丢回执/异常不重投）+ 未提交重定向/表单语义拒绝 + 原生桥缺失同步回退', async () => {
    const origNativeMod = NativeModules.FlopsWebViewInsetModule;
    const nativeCancelReloadSpy = jest.fn();
    let mode: 'hang' | 'reject' | 'unsafe' = 'hang';
    let lastToken = '';
    const nativeReloadSpy = jest.fn(
      (
        _nativeId: string,
        _expectedInitialUrl: string,
        _allowInitialGetReplay: boolean,
        requestToken: string,
      ) => {
        lastToken = requestToken;
        if (mode === 'hang') {
          // 模拟原生已执行但回执丢失/永久挂起
          return new Promise(() => {});
        }
        if (mode === 'reject') {
          return Promise.reject(new Error('bridge fault'));
        }
        return Promise.resolve({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken,
        });
      },
    );
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: 2,
      reloadWebView: nativeReloadSpy,
      cancelReloadWebView: nativeCancelReloadSpy,
    };

    jest.useFakeTimers();
    try {
      const tabItem = makeTab('https://redirect.example.com/start');
      const sheetY = { value: 480 } as never;
      const renderTree = (opts?: { workspaceVisible?: boolean }) => (
        <CobrowserWebViewPage
          tab={tabItem}
          accountKey="u1|https://flops.test"
          conversationId="conv-at-most-once"
          isFocused
          workspaceVisible={opts?.workspaceVisible ?? true}
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={sheetY}
          sheetTopYMax={660}
          topInset={96}
          viewportBottomInset={200}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderTree());
      });
      const targetId = tree.root.findByProps({
        testID: `cobrowser-web-instance-${tabItem.key}`,
      }).props.nativeID;
      const wvInst = mockWebViewInstances[mockWebViewInstances.length - 1];

      // 1) 原生回执挂起/超时：精确取消本次 token，绝不重投 webView.reload()（保证单次点击至多一次派发）
      mode = 'hang';
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(1600);
        await Promise.resolve();
      });
      expect(nativeCancelReloadSpy).toHaveBeenCalledWith(targetId, lastToken);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // 2) 原生调用抛错（结果未知）：同样精确取消并严禁二次重投 webView.reload()
      mode = 'reject';
      nativeCancelReloadSpy.mockClear();
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
        await Promise.resolve();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(2);
      expect(nativeCancelReloadSpy).toHaveBeenCalledWith(targetId, lastToken);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // 3) 未提交前发生 302 重定向并加载失败：allowInitialGetReplay 降为 false；原生返回 unsafe_request_semantics 时不重投、不吞掉错误页并展示明确提示
      mode = 'unsafe';
      await act(async () => {
        const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
        (wvProps.onShouldStartLoadWithRequest as (r: unknown) => boolean)({
          url: 'https://redirect.example.com/step2',
          isTopFrame: true,
          navigationType: 'other',
        });
        (wvProps.onError as (e: unknown) => void)({
          nativeEvent: {
            code: -1005,
            description: 'network lost after redirect',
            url: 'https://redirect.example.com/step2',
          },
        });
        (wvProps.onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://redirect.example.com/step2' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' }).length).toBeGreaterThan(0);

      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
        await Promise.resolve();
      });
      expect(nativeReloadSpy).toHaveBeenCalledTimes(3);
      // 明确向原生传递 allowInitialGetReplay=false
      expect(nativeReloadSpy.mock.calls[2][2]).toBe(false);
      // 绝不回退重投 webView.reload()，且保留错误页并给出明确不可安全刷新提示
      expect(wvInst.reload).not.toHaveBeenCalled();
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length).toBeGreaterThan(0);

      // 4) 表单提交（formsubmit）同样标记 allowInitialGetReplay=false
      const formTab = makeTab('https://form.example.com/checkout');
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={formTab}
            accountKey="u1|https://flops.test"
            conversationId="conv-form-guard"
            isFocused
            workspaceVisible
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetY}
            sheetTopYMax={660}
            topInset={96}
            viewportBottomInset={200}
          />,
        );
      });
      await act(async () => {
        const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
        (wvProps.onShouldStartLoadWithRequest as (r: unknown) => boolean)({
          url: 'https://form.example.com/checkout',
          isTopFrame: true,
          navigationType: 'formsubmit',
        });
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
        await Promise.resolve();
      });
      expect(nativeReloadSpy.mock.calls[nativeReloadSpy.mock.calls.length - 1][2]).toBe(false);

      // 5) 收起工作区（!isPageActive）立即按实例级空 token 取消排队原生刷新
      const formTargetId = tree.root.findByProps({
        testID: `cobrowser-web-instance-${formTab.key}`,
      }).props.nativeID;
      nativeCancelReloadSpy.mockClear();
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={formTab}
            accountKey="u1|https://flops.test"
            conversationId="conv-form-guard"
            isFocused
            workspaceVisible={false}
            toolbarToggleNonce={1}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetY}
            sheetTopYMax={660}
            topInset={96}
            viewportBottomInset={200}
          />,
        );
      });
      expect(nativeCancelReloadSpy).toHaveBeenCalledWith(formTargetId, '');

      // 6) 原生桥确定不可用（module_missing）时才同步回退调用 webView.reload() 恰好一次
      NativeModules.FlopsWebViewInsetModule = undefined;
      await act(async () => {
        tree.update(
          <CobrowserWebViewPage
            tab={formTab}
            accountKey="u1|https://flops.test"
            conversationId="conv-form-guard"
            isFocused
            workspaceVisible
            toolbarToggleNonce={2}
            deviceSummary={ONLINE_SUMMARY}
            onRefreshTabs={jest.fn()}
            sheetTopY={sheetY}
            sheetTopYMax={660}
            topInset={96}
            viewportBottomInset={200}
          />,
        );
      });
      const formWvInst = mockWebViewInstances[mockWebViewInstances.length - 1];
      formWvInst.reload.mockClear();
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      expect(formWvInst.reload).toHaveBeenCalledTimes(1);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
      NativeModules.FlopsWebViewInsetModule = origNativeMod;
    }
  });

  test('同 owner/实例旧刷新回执严格按 token 门控（延迟成功/取消→新请求、超时→新请求、onLoadEnd→延迟成功、切账号、卸载）+ 旧版 3 参原生桥安全降级', async () => {
    const origNativeMod = NativeModules.FlopsWebViewInsetModule;
    const cancelSpy = jest.fn();
    const pendingResolvers = new Map<string, (receipt: unknown) => void>();
    const tokenOrder: string[] = [];
    const reloadSpy = jest.fn(
      (
        _nativeId: string,
        _expectedInitialUrl: string,
        _allowInitialGetReplay: boolean,
        requestToken: string,
      ) => {
        tokenOrder.push(requestToken);
        return new Promise((resolve) => {
          pendingResolvers.set(requestToken, resolve);
        });
      },
    );
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: 2,
      reloadWebView: reloadSpy,
      cancelReloadWebView: cancelSpy,
    };

    jest.useFakeTimers();
    try {
      const tabItem = makeTab('https://token-gate.example.com/page');
      const sheetY = { value: 480 } as never;
      const renderFor = (acct: string, conv: string, item = tabItem) => (
        <CobrowserWebViewPage
          tab={item}
          accountKey={acct}
          conversationId={conv}
          isFocused
          workspaceVisible
          toolbarToggleNonce={1}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={sheetY}
          sheetTopYMax={660}
          topInset={96}
          viewportBottomInset={200}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderFor('u1|https://flops.test', 'conv-tok-gate'));
      });
      const targetId = tree.root.findByProps({
        testID: `cobrowser-web-instance-${tabItem.key}`,
      }).props.nativeID;
      const wvInst = mockWebViewInstances[mockWebViewInstances.length - 1];

      // 先让页面进入已加载空闲态（loading=false）
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://token-gate.example.com/page' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

      // 1) T1 发起后未回执即被 T2 替代：T2 确认加载中（loading=true）后，T1 延迟返回 cancelled 绝不可抹掉 T2 的 loading=true
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t1 = tokenOrder[0];
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t2 = tokenOrder[1];
      expect(cancelSpy).toHaveBeenCalledWith(targetId, t1);

      await act(async () => {
        pendingResolvers.get(t2)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t2,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);

      // T1 晚到 cancelled（或 unsafe_request_semantics）回执：因 token 已被 T2 替代，严禁把 loading 改回 false！
      await act(async () => {
        pendingResolvers.get(t1)!({
          reloaded: false,
          method: 'none',
          reason: 'cancelled',
          requestToken: t1,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // 2) T2 已通过 onLoadEnd 结束（loading=false），新发起 T3 后在 T3 回执到达前用户点击停止加载（或 onLoadEnd 先到达）：
      //    T3 延迟成功回执（reloaded:true）绝不可把 loading 写回 true！
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://token-gate.example.com/page' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t3 = tokenOrder[2];
      // 模拟原生先执行并完成加载（onLoadEnd 早于延迟回执到达）
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://token-gate.example.com/page' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      await act(async () => {
        pendingResolvers.get(t3)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t3,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // 3) T4 超时（1500ms）后用户再发起 T5（成功 loading=true）：T4 超时不重投，T4 晚到任何回执均不影响 T5
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t4 = tokenOrder[3];
      await act(async () => {
        jest.advanceTimersByTime(1600);
        await Promise.resolve();
      });
      expect(cancelSpy).toHaveBeenCalledWith(targetId, t4);
      expect(wvInst.reload).not.toHaveBeenCalled();

      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t5 = tokenOrder[4];
      await act(async () => {
        pendingResolvers.get(t5)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t5,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);

      // T4 底层原生 Promise 晚到（已被 Promise.race 淘汰且 token 已被 T5 替代）：绝不干扰 T5
      await act(async () => {
        pendingResolvers.get(t4)!({
          reloaded: false,
          method: 'none',
          reason: 'cancelled',
          requestToken: t4,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // 4) owner 切换与卸载期间在途回执：立即取消旧实例排队刷新，晚到回执零状态污染且零重投
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t6 = tokenOrder[5];
      cancelSpy.mockClear();
      const tabB = makeTab('https://token-gate.example.com/acct-b');
      await act(async () => {
        tree.update(renderFor('u2|https://flops.test', 'conv-tok-b', tabB));
      });
      expect(cancelSpy).toHaveBeenCalledWith(targetId, '');
      const wvInstB = mockWebViewInstances[mockWebViewInstances.length - 1];
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://token-gate.example.com/acct-b' },
        });
        pendingResolvers.get(t6)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t6,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      expect(wvInstB.reload).not.toHaveBeenCalled();

      // 卸载期间在途 T7：卸载触发取消且晚到回执静默忽略
      const targetIdB = tree.root.findByProps({
        testID: `cobrowser-web-instance-${tabB.key}`,
      }).props.nativeID;
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t7 = tokenOrder[6];
      cancelSpy.mockClear();
      await act(async () => {
        tree.unmount();
      });
      expect(cancelSpy).toHaveBeenCalledWith(targetIdB, '');
      await act(async () => {
        pendingResolvers.get(t7)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t7,
        });
        await Promise.resolve();
      });
      expect(wvInstB.reload).not.toHaveBeenCalled();

      // 5) 旧版 3 参 ee508c2 原生二进制（无 nativeReloadProtocolVersion=2 / 无 cancelReloadWebView）：
      //    严禁误调 4 参，安全同步降级 webView.reload() 恰好一次并弹出明确提示
      const legacy3ArgSpy = jest.fn();
      NativeModules.FlopsWebViewInsetModule = {
        isObscuredContentInsetsSupported: false,
        isNativeReloadSupported: true,
        reloadWebView: legacy3ArgSpy,
      };
      let legacyTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        legacyTree = TestRenderer.create(renderFor('u1|https://flops.test', 'conv-legacy-bin'));
      });
      const legacyWv = mockWebViewInstances[mockWebViewInstances.length - 1];
      legacyWv.reload.mockClear();
      await act(async () => {
        findPressable(legacyTree, 'cobrowser-back-btn').props.onPress();
      });
      expect(legacy3ArgSpy).not.toHaveBeenCalled();
      expect(legacyWv.reload).toHaveBeenCalledTimes(1);
      expect(
        legacyTree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length,
      ).toBeGreaterThan(0);

      await act(async () => {
        legacyTree.unmount();
      });
    } finally {
      jest.useRealTimers();
      NativeModules.FlopsWebViewInsetModule = origNativeMod;
    }
  });

  test('前一导航 onLoadEnd/onError 不吞掉当前 unsafe_request_semantics 拒绝提示，且不削弱旧回执/新导航/停止/撤权门控', async () => {
    const origNativeMod = NativeModules.FlopsWebViewInsetModule;
    const cancelSpy = jest.fn();
    const pendingResolvers = new Map<string, (receipt: unknown) => void>();
    const tokenOrder: string[] = [];
    const reloadSpy = jest.fn(
      (
        _nativeId: string,
        _expectedInitialUrl: string,
        _allowInitialGetReplay: boolean,
        requestToken: string,
      ) => {
        tokenOrder.push(requestToken);
        return new Promise((resolve) => {
          pendingResolvers.set(requestToken, resolve);
        });
      },
    );
    NativeModules.FlopsWebViewInsetModule = {
      isObscuredContentInsetsSupported: false,
      isNativeReloadSupported: true,
      nativeReloadProtocolVersion: 2,
      reloadWebView: reloadSpy,
      cancelReloadWebView: cancelSpy,
    };

    jest.useFakeTimers();
    try {
      const sheetY = { value: 480 } as never;
      const baseTab = makeTab('https://redir-race.example.com/start');
      const renderPage = (tabItem: CobrowserTabItem, toolbarToggleNonce = 0) => (
        <CobrowserWebViewPage
          tab={tabItem}
          accountKey="u1|https://flops.test"
          conversationId="conv-prior-nav-race"
          isFocused
          workspaceVisible
          toolbarToggleNonce={toolbarToggleNonce}
          deviceSummary={ONLINE_SUMMARY}
          onRefreshTabs={jest.fn()}
          sheetTopY={sheetY}
          sheetTopYMax={660}
          topInset={96}
          viewportBottomInset={200}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderPage(baseTab, 0));
      });
      // 模拟点击底部小胶囊展开工具栏（toolbarToggleNonce 0 -> 1）
      await act(async () => {
        tree.update(renderPage(baseTab, 1));
      });
      const targetId = tree.root.findByProps({
        testID: `cobrowser-web-instance-${baseTab.key}`,
      }).props.nativeID;
      const wvInst = mockWebViewInstances[mockWebViewInstances.length - 1];

      // ── 1) 旧导航（未提交 302 重定向）正在加载中：用户点击刷新（T1）后，前一导航恰好先触发 onLoadEnd 完成，
      //       随后 T1 返回 unsafe_request_semantics -> MUST 展示安全拒绝提示，loading 保持 false，绝不重复刷新！
      await act(async () => {
        const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
        (wvProps.onShouldStartLoadWithRequest as (r: unknown) => boolean)({
          url: 'https://redir-race.example.com/redirect-target',
          isTopFrame: true,
          navigationType: 'other',
        });
      });
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t1 = tokenOrder[0];
      expect(reloadSpy.mock.calls[0][2]).toBe(false);

      // 前一导航在 T1 等待原生回执期间抢先完成（onLoadEnd -> loading=false）
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://redir-race.example.com/redirect-target' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

      // T1 当前刷新返回 unsafe_request_semantics：绝不可因前一导航 onLoadEnd 被忽略，必须弹出拒绝提示！
      await act(async () => {
        pendingResolvers.get(t1)!({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken: t1,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // ── 2) 前一导航在 T2 等待回执期间触发 onError：T2 返回 unsafe_request_semantics 时保留错误页且仍弹出安全拒绝提示
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t2 = tokenOrder[1];
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onError as (e: unknown) => void)({
          nativeEvent: {
            code: -1005,
            description: 'connection reset',
            url: 'https://redir-race.example.com/redirect-target',
          },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' }).length).toBeGreaterThan(0);
      await act(async () => {
        pendingResolvers.get(t2)!({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken: t2,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-error-overlay' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      // ── 3) 同 owner 旧刷新回执（unsafe_request_semantics / cancelled）被新请求 T4 替代后晚到：
      //       绝不可覆盖 T4 的 loading=true，也绝不可把 T3 的旧拒绝提示显示到 T4 上！
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t3 = tokenOrder[2];
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t4 = tokenOrder[3];
      expect(cancelSpy).toHaveBeenCalledWith(targetId, t3);
      await act(async () => {
        pendingResolvers.get(t4)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t4,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);

      // 旧 T3 晚到 unsafe_request_semantics -> 被 token 门控直接丢弃
      await act(async () => {
        pendingResolvers.get(t3)!({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken: t3,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);

      // ── 4) 停止加载（Stop）后，延迟成功回执绝不可把 loading 重新改回 true
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t5 = tokenOrder[4];
      cancelSpy.mockClear();
      await act(async () => {
        findPressable(tree, 'cobrowser-reload-btn').props.onPress();
      });
      expect(cancelSpy).toHaveBeenCalledWith(targetId, '');
      expect(wvInst.stopLoading).toHaveBeenCalled();
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      await act(async () => {
        pendingResolvers.get(t5)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t5,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

      // ── 5) T6 发出后页内发生新导航（onLoadStart -> onLoadEnd），随后 T6 延迟成功回执到达 -> 不回弹 loading=true
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t6 = tokenOrder[5];
      await act(async () => {
        const wvProps = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
        (wvProps.onLoadStart as (e: unknown) => void)({
          nativeEvent: { url: 'https://redir-race.example.com/new-page', loading: true },
        });
        (wvProps.onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://redir-race.example.com/new-page' },
        });
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      await act(async () => {
        pendingResolvers.get(t6)!({
          reloaded: true,
          method: 'wkwebview_reload',
          reason: 'ok',
          requestToken: t6,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);

      // ── 6) 显式新导航（地址栏提交新 URL）立即取消旧刷新；旧 T7 晚到 unsafe_request_semantics 绝不污染新页提示
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t7 = tokenOrder[6];
      cancelSpy.mockClear();
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      await act(async () => {
        const input = tree.root.findByProps({ testID: 'cobrowser-address-input' });
        input.props.onSubmitEditing({ nativeEvent: { text: 'https://clean-next.example.com/home' } });
      });
      expect(cancelSpy).toHaveBeenCalledWith(targetId, '');
      await act(async () => {
        pendingResolvers.get(t7)!({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken: t7,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);

      // ── 7) 不可加载态切换后再恢复（provenance neutral_newtab -> shared_tab）：
      //       切换立即取消在途刷新并推进 authEpoch，恢复后旧 T8 晚到回执零状态污染且零重投
      await act(async () => {
        tree.update(renderPage(baseTab, 2));
      });
      const liveTargetBeforeRevoke = tree.root.findByProps({
        testID: `cobrowser-web-instance-${baseTab.key}`,
      }).props.nativeID;
      await act(async () => {
        findPressable(tree, 'cobrowser-back-btn').props.onPress();
      });
      const t8 = tokenOrder[7];
      cancelSpy.mockClear();
      const revokedTab: CobrowserTabItem = {
        ...baseTab,
        provenance: 'neutral_newtab',
      };
      await act(async () => {
        tree.update(renderPage(revokedTab, 2));
      });
      expect(cancelSpy).toHaveBeenCalledWith(liveTargetBeforeRevoke, '');
      // 恢复授权后切回空闲态
      await act(async () => {
        tree.update(renderPage(baseTab, 3));
      });
      await act(async () => {
        (mockWebViewPropsLog[mockWebViewPropsLog.length - 1].onLoadEnd as (e: unknown) => void)({
          nativeEvent: { url: 'https://redir-race.example.com/start' },
        });
        pendingResolvers.get(t8)!({
          reloaded: false,
          method: 'none',
          reason: 'unsafe_request_semantics',
          requestToken: t8,
        });
        await Promise.resolve();
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' })).toHaveLength(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-dock-progress' })).toHaveLength(0);
      expect(wvInst.reload).not.toHaveBeenCalled();

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
      NativeModules.FlopsWebViewInsetModule = origNativeMod;
    }
  });
});
