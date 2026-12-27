/**
 * CobrowserWebViewPage & CobrowserStatusPage 真实组件测试：
 *  - 已授权 http(s)/内网标签直接在上区挂载应用内 <WebView>，严守安全属性与零 Flops 授权头；
 *  - unverifiable_no_instance、localhost、内部页、含 userinfo、危险协议绝不挂载 <WebView>；
 *  - 页面内跳转（onShouldStartLoadWithRequest）与弹窗（onOpenWindow）按白名单放行/拦截；
 *  - 地址栏纯本地导航、输入校验与一键“原页”复位（不写回桌面/服务端）；
 *  - Android 物理返回键优先执行网页后退；iOS ATS 明文 HTTP 失败提供“改用 HTTPS 重试”；
 *  - 远端 canonical_url 更新时：未偏离则跟随，已本机跳转则给非侵入“同步查看”提示；
 *  - 账号切换强制通过 WebView key 重建并卸载清理 stopLoading；
 *  - CobrowserStatusPage 精确区分登录态、403、目录失败、无设备/离线/空态。
 */
import React from 'react';
import { Alert, AppState, BackHandler, Platform, Text, type AppStateStatus } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import {
  COBROWSER_TOOLBAR_AUTO_HIDE_MS,
  CobrowserStatusPage,
  CobrowserWebViewPage,
  type CobrowserStatusPageProps,
} from '../src/screens/chat/CobrowserWebViewPage';
import { COBROWSER_THEME_MESSAGE_TYPE } from '../src/utils/cobrowserPageTheme';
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

jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: {
      View: ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) =>
        ReactLib.createElement(View, { ...props, ref }),
      ),
    },
    useSharedValue: (v: unknown) => ({ value: v }),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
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
    devicesVerified: true,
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

    // 底部临时地址栏默认收起；再次点击当前网站标签（toolbarToggleNonce 递增）后展开信息面板
    expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);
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
    ['unverifiable_no_instance', 'https://docs.example.com/orphan', { instances: [] }],
    ['remote_loopback', 'http://localhost:3000/app', {}],
    ['internal', 'flops://newtab', {}],
    ['credentials_embedded', 'https://alice:secret@example.com/private', {}],
    ['dangerous', 'javascript:alert(1)', {}],
  ])('%s 标签绝不挂载 <WebView>，且诚实说明原因（无实例不误称未授权）', async (_label, url, extra) => {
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
    if (_label === 'unverifiable_no_instance') {
      expect(text).toContain('无法验证来源');
      expect(text).not.toContain('未授权');
    }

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
      const capturedResetOrigin = findPressable(tree, 'cobrowser-reset-origin-btn').props
        .onPress as () => void;
      const capturedReload = findPressable(tree, 'cobrowser-reload-btn').props
        .onPress as () => void;
      const capturedBack = findPressable(tree, 'cobrowser-back-btn').props.onPress as () => void;
      const capturedForward = findPressable(tree, 'cobrowser-forward-btn').props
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

      // 5) 权限撤销（unverifiable_no_instance）再恢复同 URL → 撤权前旧闭包永久失效，新按钮正常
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
      const tabRevoked = makeTab('https://u1.example.com/page?v=1#top', {
        instances: [],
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
      expect(tree.root.findAllByProps({ testID: 'cobrowser-webview-unverifiable' }).length).toBeGreaterThan(0);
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

  test('沉浸式底部临时地址栏：默认收起、点击唤出并定时自动收起，编辑/信息态暂停计时，失焦或再点立即收起', async () => {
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

      // 默认收起，不占顶部也不挡网页
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

      // 首次再次点击当前 tab（nonce 0 -> 1）唤出底部临时地址栏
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
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' }).length).toBeGreaterThan(0);

      // 无操作到达自动收起时长后自动隐藏
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_TOOLBAR_AUTO_HIDE_MS + 50);
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

      // 再次唤出并进入地址编辑态：长时间也不应自动收起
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
      act(() => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_TOOLBAR_AUTO_HIDE_MS * 3);
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' }).length).toBeGreaterThan(0);
      expect(tree.root.findAllByProps({ testID: 'cobrowser-address-input' }).length).toBeGreaterThan(0);

      // 取消编辑后恢复定时收起
      act(() => {
        findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      });
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_TOOLBAR_AUTO_HIDE_MS + 50);
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

      // 再次唤出并展开信息面板：同样暂停自动收起；再次点击当前 tab（nonce 3 -> 4）立即收起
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
      act(() => {
        findPressable(tree, 'cobrowser-info-btn').props.onPress();
      });
      await act(async () => {
        jest.advanceTimersByTime(COBROWSER_TOOLBAR_AUTO_HIDE_MS * 2);
      });
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' }).length).toBeGreaterThan(0);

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
      expect(tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })).toHaveLength(0);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('顶部背景色采样与 App 深浅相容门控：实时更新、忽略无关消息、切换深浅主题即刻重判、错误/崩溃回退 null', async () => {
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

    const emitWebMsg = async (data: unknown) => {
      const latest = mockWebViewPropsLog[mockWebViewPropsLog.length - 1];
      await act(async () => {
        (latest.onMessage as (e: { nativeEvent: { data: string; url: string } }) => void)({
          nativeEvent: {
            data: typeof data === 'string' ? data : JSON.stringify(data),
            url: 'https://docs.example.com/themed',
          },
        });
      });
    };

    // 1) App 浅色模式 + 浅色网页 -> 跟随网页浅色
    await emitWebMsg({
      type: COBROWSER_THEME_MESSAGE_TYPE,
      url: 'https://docs.example.com/themed',
      metaColor: '#fef3c7',
      bodyColor: '#ffffff',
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

    // 2) 网页发来无关 postMessage 不应清掉当前已采样颜色
    await emitWebMsg({ type: 'site_custom_event', payload: 'hello' });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith(
      'shared:t1',
      expect.objectContaining({ hex: '#fef3c7' }),
    );

    // 3) 网页动态切为深色 -> App 浅色模式下不跟随，回退 null
    await emitWebMsg({
      type: COBROWSER_THEME_MESSAGE_TYPE,
      url: 'https://docs.example.com/themed',
      metaColor: '#0d1117',
      bodyColor: '#0d1117',
    });
    expect(onTopChromeThemeChange).toHaveBeenLastCalledWith('shared:t1', null);

    // 4) App 切换为深色模式 -> 同一已采样深色表面立刻通过相容判定，无需重载网页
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

    // 5) 加载失败 -> 立即回退 null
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
    deviceVerifyError: null,
    error: null,
    deviceSummary: ONLINE_SUMMARY,
    excludedUnauthorizedCount: 0,
    unverifiableDeviceCount: 0,
    onRefresh: jest.fn(),
    topInset: 80,
    viewportBottomInset: 260,
  };

  test('精确区分登录失效、403、设备目录验证失败、无法验证来源与空态', async () => {
    const cases: Array<[string, Partial<CobrowserStatusPageProps>, string]> = [
      ['cobrowser-auth-state', { authExpired: true }, '需要重新登录'],
      ['cobrowser-forbidden-state', { forbiddenError: 'Forbidden 403' }, '无权访问'],
      ['cobrowser-device-verify-error', { deviceVerifyError: '目录超时' }, '暂时无法验证设备授权'],
      ['cobrowser-source-unverifiable', { unverifiableDeviceCount: 2 }, '无法核验来源'],
      ['cobrowser-unauthorized-filtered', { excludedUnauthorizedCount: 1 }, '已隐藏 1 个'],
      ['cobrowser-empty', {}, '暂无浏览器标签页'],
    ];

    for (const [testID, override, expectedText] of cases) {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<CobrowserStatusPage {...baseProps} {...override} />);
      });
      expect(tree.root.findAllByProps({ testID }).length).toBeGreaterThan(0);
      expect(collectAllText(tree)).toContain(expectedText);
      await act(async () => {
        tree.unmount();
      });
    }
  });
});
