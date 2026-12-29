/**
 * 使用真实 `react-native-webview` JS 包装层（WebViewShared / WebView.ios / WebView.android）的导航拦截实证测试：
 *
 * 仅 mock 原生边界（RNCWebViewNativeComponent / NativeRNCWebViewModule），不替换 react-native-webview JS 逻辑：
 *  1. 复现旧缺陷对照：验证库层 `originWhitelist=['https://*','http://*']` 时，mailto: 会被库先拦截并触发
 *     `Linking.openURL`，应用层 `onShouldStartLoadWithRequest` 根本收不到回调；
 *  2. 实证修复后（`CobrowserWebViewPage` 传入 `originWhitelist={['*']}`）：
 *     - 在真实 `WebView.ios.js` 与真实 `WebView.android.js` 包装下，对 `mailto:`、`tel:`、`sms:`、
 *       `flops://`、`intent://`、`weixin://`、`javascript:`、`data:`、`file://`、`http://localhost:3000/`、
 *       `https://user:pass@example.com/` 等非白名单/危险导航，
 *       `Linking.canOpenURL` 与 `Linking.openURL` **均绝不被调用**，
 *       且 `NativeRNCWebViewModule.shouldStartLoadWithLockIdentifier` 明确收到 `(false, lockIdentifier)`；
 *     - 对合法 `https://` 主框架导航与 iOS 非弹窗 `about:blank` 子框架，`shouldStartLoadWithLockIdentifier`
 *       明确收到 `(true, lockIdentifier)`；
 *     - 对 `onOpenWindow` 弹窗：`mailto:` / `javascript:` 被拦截且零外跳，合法 `https://` 在当前 WebView 页内加载。
 */
const mockShouldStartLoadWithLockIdentifier = jest.fn();
const mockLoadUrl = jest.fn();
const mockNativeWebViewPropsLog: Array<Record<string, unknown>> = [];

jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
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
      chain[m] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: { Pan: makeChain, Tap: makeChain },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});

jest.mock('react-native-webview', () => {
  const RealIOSWebView = require('react-native-webview/lib/WebView.ios').default;
  return {
    __esModule: true,
    default: RealIOSWebView,
    WebView: RealIOSWebView,
  };
});

jest.mock('react-native-webview/lib/NativeRNCWebViewModule', () => ({
  __esModule: true,
  default: {
    shouldStartLoadWithLockIdentifier: (...args: unknown[]) =>
      mockShouldStartLoadWithLockIdentifier(...args),
    isFileUploadSupported: jest.fn().mockResolvedValue(true),
  },
}));

jest.mock('react-native-webview/lib/RNCWebViewNativeComponent', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MockNative = ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    mockNativeWebViewPropsLog.push(props);
    ReactLib.useImperativeHandle(ref, () => ({ nativeTag: 1 }));
    return ReactLib.createElement(View, { testID: props.testID || 'rnc-native-webview' });
  });
  return {
    __esModule: true,
    default: MockNative,
    Commands: {
      goBack: jest.fn(),
      goForward: jest.fn(),
      reload: jest.fn(),
      stopLoading: jest.fn(),
      postMessage: jest.fn(),
      injectJavaScript: jest.fn(),
      requestFocus: jest.fn(),
      clearCache: jest.fn(),
      clearFormData: jest.fn(),
      clearHistory: jest.fn(),
      loadUrl: (...args: unknown[]) => mockLoadUrl(...args),
    },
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
    return { colors: appColors.lightColors, isDark: false };
  },
}));

import React from 'react';
import { Linking } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { createOnShouldStartLoadWithRequest } from 'react-native-webview/lib/WebViewShared';
import {
  COBROWSER_WEBVIEW_ORIGIN_WHITELIST,
  CobrowserWebViewPage,
} from '../src/screens/chat/CobrowserWebViewPage';
import { mergeCobrowserTabs, normalizeCobrowserDevices } from '../src/utils/cobrowserTabs';

const OWNED_CATALOG = normalizeCobrowserDevices([
  {
    device_id: 'dev-mac',
    device_name: 'MacBook Pro',
    online: true,
    shared: false,
    capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
  },
]);

const ONLINE_SUMMARY = {
  kind: 'online' as const,
  label: 'MacBook Pro 在线',
  onlineCount: 1,
  offlineCount: 0,
};

function makeTab(url: string) {
  return mergeCobrowserTabs({
    conversationId: 'conv-1',
    devices: OWNED_CATALOG,
    devicesVerified: true,
    sharedTabs: [
      {
        shared_tab_id: 't1',
        conversation_id: 'conv-1',
        canonical_url: url,
        title: 'RealLib Test',
        instances: [{ device_id: 'dev-mac' }],
      },
    ],
    legacyWindows: [],
  }).tabs[0];
}

describe('真实 react-native-webview JS 包装层：彻底阻断非 http(s) Linking.openURL 外跳', () => {
  let canOpenSpy: jest.SpyInstance;
  let openUrlSpy: jest.SpyInstance;

  beforeEach(() => {
    mockShouldStartLoadWithLockIdentifier.mockReset();
    mockLoadUrl.mockReset();
    mockNativeWebViewPropsLog.length = 0;
    canOpenSpy = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  });

  afterEach(() => {
    canOpenSpy.mockRestore();
    openUrlSpy.mockRestore();
  });

  test('对照验证：库层 originWhitelist 仅含 http(s) 时 mailto 会被库先 Linking.openURL 外跳且绕过应用回调', async () => {
    const loadRequest = jest.fn();
    const appCallback = jest.fn(() => false);
    const oldHandler = createOnShouldStartLoadWithRequest(
      loadRequest,
      ['https://*', 'http://*'],
      appCallback,
    );

    oldHandler({
      nativeEvent: {
        url: 'mailto:user@example.com',
        lockIdentifier: 11,
        isTopFrame: true,
        navigationType: 'click',
        loading: false,
        title: '',
        canGoBack: false,
        canGoForward: false,
      },
    } as Parameters<typeof oldHandler>[0]);
    await Promise.resolve();
    await Promise.resolve();

    expect(appCallback).not.toHaveBeenCalled();
    expect(canOpenSpy).toHaveBeenCalledWith('mailto:user@example.com');
    expect(openUrlSpy).toHaveBeenCalledWith('mailto:user@example.com');
    expect(loadRequest).toHaveBeenCalledWith(false, 'mailto:user@example.com', 11);
  });

  test('真实 WebView.ios.js + CobrowserWebViewPage：非 http(s) 与危险导航全部由应用回调拦截，零 Linking 外跳', async () => {
    expect(COBROWSER_WEBVIEW_ORIGIN_WHITELIST).toEqual(['*']);
    const tab = makeTab('https://docs.example.com/start');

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

    expect(mockNativeWebViewPropsLog.length).toBeGreaterThan(0);
    const nativeProps = mockNativeWebViewPropsLog[mockNativeWebViewPropsLog.length - 1];
    expect(nativeProps.dataDetectorTypes).toEqual(['none']);
    expect(nativeProps.mediaPlaybackRequiresUserAction).toBe(true);

    const nativeShouldStart = nativeProps.onShouldStartLoadWithRequest as (event: {
      nativeEvent: { url: string; isTopFrame?: boolean; lockIdentifier: number };
    }) => void;

    const blockedUrls = [
      'mailto:user@example.com',
      'tel:10086',
      'sms:+8613800138000',
      'flops://passwords?q=bank',
      'intent://scan/#Intent;scheme=zxing;end',
      'weixin://dl/scan',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'http://localhost:3000/secret',
      'http://127.0.0.1:8080/admin',
      'https://alice:secret@example.com/private',
      'about:blank',
    ];

    let lockId = 100;
    for (const url of blockedUrls) {
      lockId += 1;
      await act(async () => {
        nativeShouldStart({
          nativeEvent: { url, isTopFrame: true, lockIdentifier: lockId },
        });
        await Promise.resolve();
      });
      expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenLastCalledWith(false, lockId);
    }

    // 核心断言：全过程绝不触发任何 Linking.canOpenURL / Linking.openURL 系统外跳
    expect(canOpenSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();

    // 合法 https 主框架导航 & 非弹窗子框架 about:blank 正常放行
    await act(async () => {
      nativeShouldStart({
        nativeEvent: {
          url: 'https://docs.example.com/page-2',
          isTopFrame: true,
          lockIdentifier: 201,
        },
      });
      nativeShouldStart({
        nativeEvent: {
          url: 'about:blank',
          isTopFrame: false,
          lockIdentifier: 202,
        },
      });
      await Promise.resolve();
    });
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(true, 201);
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(true, 202);
    expect(openUrlSpy).not.toHaveBeenCalled();

    // 真实 onOpenWindow：危险弹窗拦截零外跳，合法 https 弹窗页内加载
    const nativeOpenWindow = nativeProps.onOpenWindow as (e: {
      nativeEvent: { targetUrl: string };
    }) => void;
    await act(async () => {
      nativeOpenWindow({ nativeEvent: { targetUrl: 'mailto:popup@example.com' } });
      await Promise.resolve();
    });
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(mockNativeWebViewPropsLog[mockNativeWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://docs.example.com/start',
    });

    await act(async () => {
      nativeOpenWindow({ nativeEvent: { targetUrl: 'https://popup.example.com/login' } });
      await Promise.resolve();
    });
    expect(mockNativeWebViewPropsLog[mockNativeWebViewPropsLog.length - 1].source).toEqual({
      uri: 'https://popup.example.com/login',
    });

    await act(async () => {
      tree.unmount();
    });
  });

  test('真实 WebView.android.js 两条事件路径（sync lock 与 fallback event-and-load）：均不触发 Linking 外跳，并对缺 isTopFrame 按最严格主框架拦截', async () => {
    const AndroidWebView = require('react-native-webview/lib/WebView.android').default;
    const { decideWebViewNavigation } = require('../src/utils/cobrowserUrl');
    const onShouldStart = jest.fn((req: { url: string; isTopFrame?: boolean }) => {
      return decideWebViewNavigation(req.url, {
        isTopFrame: req.isTopFrame !== false,
        isPopup: false,
      }).allow;
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <AndroidWebView
          source={{ uri: 'https://docs.example.com/start' }}
          originWhitelist={COBROWSER_WEBVIEW_ORIGIN_WHITELIST}
          onShouldStartLoadWithRequest={onShouldStart}
        />,
      );
    });

    const nativeProps = mockNativeWebViewPropsLog[mockNativeWebViewPropsLog.length - 1];
    expect(nativeProps.messagingModuleName).toMatch(/^WebViewMessageHandler\d+$/);
    const androidShouldStart = nativeProps.onShouldStartLoadWithRequest as (event: {
      nativeEvent: { url: string; lockIdentifier?: number };
    }) => void;

    // 1) Android 同步锁路径（带 lockIdentifier，且缺 isTopFrame）
    await act(async () => {
      androidShouldStart({ nativeEvent: { url: 'mailto:android@example.com', lockIdentifier: 301 } });
      androidShouldStart({ nativeEvent: { url: 'intent://app/#Intent;end', lockIdentifier: 302 } });
      androidShouldStart({ nativeEvent: { url: 'about:blank', lockIdentifier: 303 } });
      androidShouldStart({ nativeEvent: { url: 'https://docs.example.com/next', lockIdentifier: 304 } });
      await Promise.resolve();
    });

    expect(canOpenSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(false, 301);
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(false, 302);
    // Android 缺 isTopFrame 时保守按主框架处理，不放行 about:blank
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(false, 303);
    expect(mockShouldStartLoadWithLockIdentifier).toHaveBeenCalledWith(true, 304);

    // 2) Android 调试/无 Catalyst 兜底路径（无 lockIdentifier，走 Commands.loadUrl）
    await act(async () => {
      androidShouldStart({ nativeEvent: { url: 'tel:10086' } });
      androidShouldStart({ nativeEvent: { url: 'https://docs.example.com/fallback-ok' } });
      await Promise.resolve();
    });
    expect(canOpenSpy).not.toHaveBeenCalled();
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(mockLoadUrl).toHaveBeenCalledTimes(1);
    expect(mockLoadUrl).toHaveBeenCalledWith(expect.anything(), 'https://docs.example.com/fallback-ok');

    await act(async () => {
      tree.unmount();
    });
  });
});
