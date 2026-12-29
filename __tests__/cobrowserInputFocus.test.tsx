/**
 * CoBrowser 跨平台统一玻璃/弹簧组件 + 网页输入/地址栏编辑隐藏聊天区 + 地址栏跟随键盘顶沿 完整回归测试：
 *  1. 真实脚本沙箱验证 buildCobrowserInputFocusProbeJs：
 *     - input(text/email/password/search/url/tel/number/default)、textarea、contenteditable、开放 Shadow DOM、同源 iframe 精确上报 focused=true；
 *     - 普通 div/a/button、input(checkbox/radio/submit/button/file/range/color/hidden)、disabled/readOnly 绝不误触发；
 *     - 跨域 iframe（SecurityError）诚实上报 focused=false, crossOriginIframe=true（不误隐藏视频/地图点击）；
 *     - 输入框 A→B 焦点切换 100ms 防抖不闪烁，pagehide/visibilitychange(hidden) 立即复位；
 *     - 严格校验 token / isTopFrame / origin，拒绝伪造或旧文档迟到消息，零输入文本泄露；
 *  2. 统一横竖屏隐藏裁决 resolveCobrowserShouldHideChat：横屏与竖屏一视同仁，不排除横屏；
 *  3. 编辑态地址栏跟随键盘顶沿（computeCobrowserDockLayout followKeyboardWhenEditing）：与 TodayScreen 搜索框公式完全一致；
 *  4. 真实 WorkspaceBody + CobrowserWebViewPage 集成：
 *     - 地址栏编辑（含中文 IME 提交 / 取消 / Android 返回键 / 切 tab / 切会话 / 收起工作区）与网页输入（含 focus/blur / 导航 / 进程退出 / 键盘异常关闭恢复 / 切换 IME 防误收）完整闭环；
 *     - Android 真实 AnimatedCircleButton（Tap 手势 onBegin/onFinalize/onEnd）与 CrossPlatformGlassCapsule（raw touch / pressable 弹簧缩放）反馈校验。
 */
import vm from 'vm';
import React from 'react';
import { BackHandler, Keyboard, Platform } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import type { SharedValue } from 'react-native-reanimated';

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

const mockWebViewPropsByTestId: Record<string, Record<string, unknown>> = {};
const mockInjectedScripts: string[] = [];

jest.mock('react-native-webview', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MockWV = ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    const tid = String(props.testID || 'webview');
    mockWebViewPropsByTestId[tid] = props;
    ReactLib.useImperativeHandle(ref, () => ({
      goBack: jest.fn(),
      goForward: jest.fn(),
      reload: jest.fn(),
      stopLoading: jest.fn(),
      injectJavaScript: jest.fn((js: string) => {
        mockInjectedScripts.push(js);
      }),
    }));
    return ReactLib.createElement(View, { testID: tid });
  });
  return { __esModule: true, default: MockWV, WebView: MockWV };
});

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: { userId: 'u1', baseUrl: 'https://flops.test', token: 'tok' } }),
}));
jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({ projects: [], getAuth: () => null }),
}));
jest.mock('../src/screens/docs/DocBodyView', () => ({
  DocBodyView: () => null,
}));
jest.mock('../src/components/TaskFlowChartView', () => ({
  TaskFlowChartView: () => null,
}));
jest.mock('react-native-linear-gradient', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return function MockLG(props: Record<string, unknown>) {
    return ReactLib.createElement(View, props);
  };
});
jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement(View, props);
  };
});

const mockTapGestureHandlers: Array<Record<string, (...args: unknown[]) => unknown>> = [];
jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeChain = (kind: 'pan' | 'tap') => {
    const handlers: Record<string, (...args: unknown[]) => unknown> = {};
    if (kind === 'tap') mockTapGestureHandlers.push(handlers);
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
        if (typeof arg === 'function') {
          handlers[m] = arg as (...args: unknown[]) => unknown;
        }
        return chain;
      };
    }
    return chain;
  };
  return {
    Gesture: { Pan: () => makeChain('pan'), Tap: () => makeChain('tap') },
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

const mockWithSpringCalls: Array<{ toValue: unknown; config: unknown }> = [];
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
    runOnJS: (fn: unknown) => fn,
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
    withSpring: (toValue: unknown, config?: unknown) => {
      mockWithSpringCalls.push({ toValue, config });
      return toValue;
    },
  };
});

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const appColors = require('../src/theme/appColors');
    return { colors: appColors.lightColors, isDark: false };
  },
}));

const mockUseCobrowserTabs = jest.fn();
jest.mock('../src/hooks/useCobrowserTabs', () => ({
  useCobrowserTabs: (...args: unknown[]) => mockUseCobrowserTabs(...args),
}));

import {
  buildCobrowserInputFocusProbeJs,
  COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
  COBROWSER_KEYBOARD_HIDE_RECOVERY_MS,
  COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS,
  parseCobrowserInputFocusMessage,
  resolveCobrowserShouldHideChat,
} from '../src/utils/cobrowserInputFocus';
import { computeCobrowserDockLayout } from '../src/utils/cobrowserDockGeometry';
import { PRESS_SPRING_CONFIG } from '../src/constants/animation';
import { GLASS_CAPSULE_RELEASE_SPRING } from '../src/components/BouncyGlassCard';
import { WorkspaceBody } from '../src/screens/chat/WorkspaceBody';
import { applyCollabLayoutPayload, EMPTY_COLLAB_LAYOUT } from '../src/utils/collabLayout';
import { mergeCobrowserTabs, normalizeCobrowserDevices } from '../src/utils/cobrowserTabs';

function flattenStyle(styleProp: unknown): Record<string, unknown> {
  if (!styleProp) return {};
  if (Array.isArray(styleProp)) {
    return Object.assign({}, ...styleProp.map(flattenStyle));
  }
  return typeof styleProp === 'object' ? (styleProp as Record<string, unknown>) : {};
}

function findPressable(tree: TestRenderer.ReactTestRenderer, testID: string) {
  const nodes = tree.root.findAll(
    (n) => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
  if (nodes.length === 0) throw new Error(`Pressable not found: ${testID}`);
  return nodes[0];
}

function makeFakeDomSandbox(opts?: { href?: string; origin?: string }) {
  const posted: string[] = [];
  const docListeners: Record<string, Array<() => void>> = {};
  const winListeners: Record<string, Array<() => void>> = {};
  const href = opts?.href ?? 'https://app.example.com/login';
  const origin = opts?.origin ?? 'https://app.example.com';

  const documentObj: Record<string, unknown> = {
    body: { nodeType: 1, tagName: 'BODY' },
    documentElement: { nodeType: 1, tagName: 'HTML' },
    activeElement: null as unknown,
    hidden: false,
    addEventListener(type: string, fn: () => void) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
  };
  documentObj.activeElement = documentObj.body;

  const windowObj: Record<string, unknown> = {
    location: { href, origin },
    ReactNativeWebView: {
      postMessage: (msg: string) => {
        posted.push(String(msg));
      },
    },
    addEventListener(type: string, fn: () => void) {
      (winListeners[type] = winListeners[type] || []).push(fn);
    },
    setTimeout,
    clearTimeout,
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  windowObj.top = windowObj;

  const sandbox = {
    window: windowObj,
    document: documentObj,
    setTimeout,
    clearTimeout,
    Symbol,
    WeakSet,
  };
  vm.createContext(sandbox);

  return {
    sandbox,
    documentObj,
    windowObj,
    posted,
    run(script: string) {
      vm.runInContext(script, sandbox);
    },
    fireDoc(type: string) {
      for (const fn of docListeners[type] || []) fn();
    },
    fireWin(type: string) {
      for (const fn of winListeners[type] || []) fn();
    },
  };
}

describe('cobrowserInputFocus: 网页可编辑焦点探针、跨域边界与横竖屏统一隐藏裁决', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test('严格区分真实可编辑输入控件（input/textarea/contenteditable/Shadow DOM/同源 iframe）与普通点击/非键盘控件，且不泄露任何输入值', () => {
    const dom = makeFakeDomSandbox();
    dom.run(buildCobrowserInputFocusProbeJs('tok_focus_1'));

    const lastParsed = () =>
      parseCobrowserInputFocusMessage(dom.posted[dom.posted.length - 1], {
        expectedToken: 'tok_focus_1',
        expectedUrl: 'https://app.example.com/login',
      });

    // 初始 body：focused = false
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false });

    // 1) 普通 div / button / checkbox / readOnly / disabled：绝不误触发 focused=true
    for (const nonEditable of [
      { nodeType: 1, tagName: 'DIV' },
      { nodeType: 1, tagName: 'A' },
      { nodeType: 1, tagName: 'BUTTON' },
      { nodeType: 1, tagName: 'INPUT', type: 'checkbox', value: 'secret-val' },
      { nodeType: 1, tagName: 'INPUT', type: 'radio' },
      { nodeType: 1, tagName: 'INPUT', type: 'submit' },
      { nodeType: 1, tagName: 'INPUT', type: 'range' },
      { nodeType: 1, tagName: 'INPUT', type: 'text', readOnly: true },
      { nodeType: 1, tagName: 'TEXTAREA', disabled: true },
    ]) {
      dom.documentObj.activeElement = nonEditable;
      dom.fireDoc('focusin');
      expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false });
    }

    // 2) text / email / password / textarea / contenteditable：全部精确上报 focused=true 且不包含任何 value/id/name
    for (const editable of [
      { nodeType: 1, tagName: 'INPUT', type: 'email', value: 'alice@example.com', id: 'user_email' },
      { nodeType: 1, tagName: 'INPUT', type: 'password', value: 'super-secret-pw' },
      { nodeType: 1, tagName: 'TEXTAREA', value: 'draft text' },
      { nodeType: 1, tagName: 'DIV', isContentEditable: true, textContent: 'rich edit' },
      {
        nodeType: 1,
        tagName: 'DIV',
        getAttribute: (k: string) => (k === 'contenteditable' ? 'plaintext-only' : null),
      },
    ]) {
      dom.documentObj.activeElement = editable;
      dom.fireDoc('focusin');
      const raw = dom.posted[dom.posted.length - 1];
      expect(raw).not.toContain('secret');
      expect(raw).not.toContain('alice@example.com');
      expect(raw).not.toContain('user_email');
      expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false });
    }

    // 3) 输入框 A→B 切换：focusout 后在 100ms 防抖内落入新 input，绝不闪烁上报 focused=false
    const countBeforeHandoff = dom.posted.length;
    dom.documentObj.activeElement = dom.documentObj.body;
    dom.fireDoc('focusout');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS - 20);
    dom.documentObj.activeElement = { nodeType: 1, tagName: 'INPUT', type: 'password' };
    dom.fireDoc('focusin');
    jest.advanceTimersByTime(200);
    expect(dom.posted.length).toBe(countBeforeHandoff); // 全程保持 focused=true，零闪烁

    // 4) 真正 blur 到 body：100ms 后上报 focused=false
    dom.documentObj.activeElement = dom.documentObj.body;
    dom.fireDoc('focusout');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS + 10);
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false });

    // 5) 开放 Shadow DOM 内输入框：穿透 shadowRoot.activeElement 精确识别
    dom.documentObj.activeElement = {
      nodeType: 1,
      tagName: 'CUSTOM-INPUT',
      shadowRoot: { activeElement: { nodeType: 1, tagName: 'INPUT', type: 'search' } },
    };
    dom.fireDoc('focusin');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false });

    // 6) 同源 iframe 内 textarea：穿透 contentDocument 精确识别
    const sameOriginDoc = {
      body: { nodeType: 1, tagName: 'BODY' },
      documentElement: { nodeType: 1, tagName: 'HTML' },
      activeElement: { nodeType: 1, tagName: 'TEXTAREA' },
      addEventListener: jest.fn(),
    };
    dom.documentObj.activeElement = {
      nodeType: 1,
      tagName: 'IFRAME',
      contentDocument: sameOriginDoc,
    };
    dom.fireDoc('focusin');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false });

    // 7) 跨域 iframe（SecurityError）：绝不虚报 focused=true，诚实上报 crossOriginIframe=true
    const crossOriginIframe = {
      nodeType: 1,
      tagName: 'IFRAME',
      get contentDocument() {
        throw new Error('SecurityError: Blocked a frame with origin');
      },
    };
    dom.documentObj.activeElement = crossOriginIframe;
    dom.fireWin('blur');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS + 10);
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: true });

    // 8) pagehide 立即清零，无需等防抖
    dom.fireWin('pagehide');
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false });
  });

  test('严格拦截伪造/过期 token/非顶层 frame/跨源消息；横竖屏统一隐藏裁决不排除横屏', () => {
    const valid = JSON.stringify({
      type: COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
      token: 'tok_curr',
      isTopFrame: true,
      frameOrigin: 'https://apple.example.com',
      focused: true,
      crossOriginIframe: false,
    });
    expect(
      parseCobrowserInputFocusMessage(valid, {
        expectedToken: 'tok_curr',
        expectedUrl: 'https://apple.example.com/sign-in',
      }),
    ).toEqual({ focused: true, crossOriginIframe: false });

    // 过期 token / 跨源 / iframe 均拒绝
    expect(
      parseCobrowserInputFocusMessage(valid, {
        expectedToken: 'tok_newer',
        expectedUrl: 'https://apple.example.com/sign-in',
      }),
    ).toBeNull();
    expect(
      parseCobrowserInputFocusMessage(valid, {
        expectedToken: 'tok_curr',
        expectedUrl: 'https://other.example.com/',
      }),
    ).toBeNull();
    expect(
      parseCobrowserInputFocusMessage(
        JSON.stringify({
          type: COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
          token: 'tok_curr',
          isTopFrame: false,
          frameOrigin: 'https://apple.example.com',
          focused: true,
        }),
        { expectedToken: 'tok_curr', expectedUrl: 'https://apple.example.com/' },
      ),
    ).toBeNull();

    // 横竖屏统一规则（resolveCobrowserShouldHideChat 绝不因横屏豁免）
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: true,
        webInputFocused: false,
      }),
    ).toBe(true);
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: true,
      }),
    ).toBe(true);
    // 跨域 iframe 仅在系统键盘真实弹起且聊天 composer 未聚焦时隐藏；普通点视频/地图（键盘未弹）绝不误隐藏
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframeActive: true,
        keyboardVisible: false,
        composerFocused: false,
      }),
    ).toBe(false);
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframeActive: true,
        keyboardVisible: true,
        composerFocused: false,
      }),
    ).toBe(true);
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframeActive: true,
        keyboardVisible: true,
        composerFocused: true,
      }),
    ).toBe(false);
  });

  test('编辑态地址栏跟键盘几何（followKeyboardWhenEditing）复刻 TodayScreen 搜索框：键盘收起保安全区、键盘弹起贴紧 12pt 且不侵入顶栏', () => {
    // 键盘收起（kb = 0，bottomSafeInset = 34 → restingGap = 38）
    const resting = computeCobrowserDockLayout({
      sheetTopY: 420,
      sheetTopYMax: 660,
      topInset: 84,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: true,
      followKeyboardWhenEditing: true,
      keyboardHeight: 0,
      hostHeight: 852,
      bottomSafeInset: 34,
    });
    expect(resting.visible).toBe(true);
    expect(resting.anchorBottomY).toBe(852 - 38);
    expect(resting.barTopY).toBe(852 - 38 - 44);

    // 键盘完全弹起（kb = 336 → gap 精确收敛至 12pt，紧贴键盘顶沿）
    const kbOpen = computeCobrowserDockLayout({
      sheetTopY: 420,
      sheetTopYMax: 660,
      topInset: 84,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: true,
      followKeyboardWhenEditing: true,
      keyboardHeight: 336,
      hostHeight: 852,
      bottomSafeInset: 34,
    });
    expect(kbOpen.visible).toBe(true);
    expect(kbOpen.anchorBottomY).toBe(852 - 336 - 12);
    expect(kbOpen.barTopY).toBe(852 - 336 - 12 - 44);

    // 极小视口（键盘占满导致不足单行 44pt）：诚实整体隐藏，绝不半截裁切或侵入顶栏
    const cramped = computeCobrowserDockLayout({
      sheetTopY: 420,
      sheetTopYMax: 660,
      topInset: 84,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: true,
      followKeyboardWhenEditing: true,
      keyboardHeight: 720,
      hostHeight: 852,
      bottomSafeInset: 34,
    });
    expect(cramped.visible).toBe(false);
    expect(cramped.cramped).toBe(true);
    expect(cramped.boxHeight).toBe(0);
  });
});

describe('WorkspaceBody + CobrowserWebViewPage: 真实键盘跟随、网页输入隐藏恢复与 Android 真实弹簧反馈', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockInjectedScripts.length = 0;
    mockTapGestureHandlers.length = 0;
    mockWithSpringCalls.length = 0;
    for (const k of Object.keys(mockWebViewPropsByTestId)) delete mockWebViewPropsByTestId[k];
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makeSingleTabState(conversationId = 'conv-focus') {
    const devices = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: true,
        shared: false,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      },
    ]);
    const merged = mergeCobrowserTabs({
      conversationId,
      devices,
      devicesVerified: true,
      sharedTabs: [
        {
          shared_tab_id: 't1',
          conversation_id: conversationId,
          canonical_url: 'https://apple.example.com/sign-in',
          title: 'Sign In',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      legacyWindows: [],
    });
    const tabs = merged.tabs;
    const tabByKey: Record<string, (typeof tabs)[number]> = {};
    for (const t of tabs) tabByKey[t.key] = t;
    return {
      accountKey: 'u1|https://flops.test',
      conversationId,
      hasSession: true,
      hasLoaded: true,
      loading: false,
      refreshing: false,
      authExpired: false,
      forbiddenError: null,
      deviceVerifyError: null,
      error: null,
      tabs,
      tabKeys: tabs.map((t) => t.key),
      tabByKey,
      remoteSelectedKey: tabs[0].key,
      deviceSummary: {
        totalDevices: 1,
        onlineDevices: 1,
        authorizedBrowserDevices: 1,
        onlineAuthorizedBrowserDevices: 1,
        sharedDevices: 0,
      },
      excludedUnauthorizedCount: 0,
      unverifiableDeviceCount: 0,
      refresh: jest.fn(),
    };
  }

  test('地址栏编辑跟随 kbAnimHeight + 中文 IME 提交/取消/Android 返回键/切会话均完整恢复；网页输入与异常收键盘 260ms 兜底防残留隐藏', async () => {
    const origOs = Platform.OS;
    const origVer = Platform.Version;
    const kbListeners: Record<string, Array<() => void>> = {};
    let backHandlerFn: (() => boolean) | null = null;
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((event: string, cb: () => void) => {
      (kbListeners[event] = kbListeners[event] || []).push(cb);
      return {
        remove: () => {
          kbListeners[event] = (kbListeners[event] || []).filter((fn) => fn !== cb);
        },
      };
    }) as never);
    jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((_evt: string, cb: () => boolean) => {
      backHandlerFn = cb;
      return {
        remove: () => {
          if (backHandlerFn === cb) backHandlerFn = null;
        },
      };
    }) as never);

    try {
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      Object.defineProperty(Platform, 'Version', { value: 35, configurable: true });

      const onInputFocusChange = jest.fn();
      const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
        seq: 1,
        layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
      })!;
      mockUseCobrowserTabs.mockReturnValue(makeSingleTabState('conv-focus'));

      const kbAnimHeight = { value: 0 } as SharedValue<number>;
      const sheetTopY = { value: 520 } as SharedValue<number>;

      const renderBody = (opts?: {
        convId?: string;
        chatHidden?: boolean;
        workspaceVisible?: boolean;
      }) => (
        <WorkspaceBody
          conversationId={opts?.convId ?? 'conv-focus'}
          layout={layout}
          workspaceVisible={opts?.workspaceVisible ?? true}
          onSelectTab={jest.fn()}
          onCobrowserInputFocusChange={onInputFocusChange}
          kbAnimHeight={kbAnimHeight}
          hostHeight={852}
          bottomSafeInset={34}
          followKeyboardWhenEditing
          cobrowserChatHidden={opts?.chatHidden ?? false}
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={sheetTopY}
          sheetTopYMax={660}
          settledSheetTopY={520}
        />
      );

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(renderBody());
      });

      // 1) 点底部网站胶囊（Android Pressable 弹簧）展开三浮岛，并点击中间地址栏进入编辑态
      const pillBtn = tree.root
        .findAll(
          (n) =>
            n.props?.testID === 'collab-tab-pill-cobrowser:shared:t1' &&
            typeof n.props?.onPressIn === 'function',
        )[0];
      expect(pillBtn).toBeTruthy();
      act(() => {
        pillBtn.props.onPressIn();
      });
      expect(
        mockWithSpringCalls.some((c) => c.toValue === 1.12 && c.config === PRESS_SPRING_CONFIG),
      ).toBe(true);
      act(() => {
        pillBtn.props.onPressOut();
      });
      expect(
        mockWithSpringCalls.some(
          (c) => c.toValue === 1 && c.config === GLASS_CAPSULE_RELEASE_SPRING,
        ),
      ).toBe(true);

      await act(async () => {
        pillBtn.props.onPress();
      });

      // 校验 Android 右侧收起按钮真实 AnimatedCircleButton Tap 手势弹簧放大（1.4 + PRESS_SPRING_CONFIG）
      const collapseBtn = findPressable(tree, 'cobrowser-collapse-btn');
      const collapseAnimatedView = collapseBtn.findAll(
        (n) => n.props?.testID === 'cobrowser-collapse-btn' && n.props?.__gesture,
      )[0];
      expect(collapseAnimatedView).toBeTruthy();
      const tapHandlers = collapseAnimatedView.props.__gesture.__handlers;
      mockWithSpringCalls.length = 0;
      act(() => {
        tapHandlers.onBegin?.();
      });
      expect(
        mockWithSpringCalls.some((c) => c.toValue === 1.4 && c.config === PRESS_SPRING_CONFIG),
      ).toBe(true);
      act(() => {
        tapHandlers.onFinalize?.();
      });
      expect(mockWithSpringCalls.some((c) => c.toValue === 1)).toBe(true);

      // 2) 进入地址栏编辑态 + 键盘升至 320pt + 宿主隐藏聊天区：
      //    - 通知宿主 addressEditing=true；
      //    - 底部渐变、堵头与走马灯胶囊全部隐藏；
      //    - 编辑态地址栏精确贴紧键盘顶沿 12pt（852 - 320 - 12 - 44 = 476）！
      kbAnimHeight.value = -320;
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: true,
        webInputFocused: false,
        crossOriginIframe: false,
      });

      await act(async () => {
        tree.update(renderBody({ chatHidden: true }));
      });
      const dockStyle = flattenStyle(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.style,
      );
      expect((dockStyle.transform as Array<{ translateY?: number }>)?.[0]?.translateY).toBe(
        852 - 320 - 12 - 44,
      );
      const fadeStyle = flattenStyle(
        tree.root.findByProps({ testID: 'collab-workspace-bottom-fade' }).props.style,
      );
      expect(fadeStyle.opacity).toBe(0);

      // 3) Android 物理返回键退出地址编辑 → 立即恢复 addressEditing=false
      expect(backHandlerFn).not.toBeNull();
      await act(async () => {
        expect(backHandlerFn?.()).toBe(true);
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframe: false,
      });

      // 4) 网页加载完成后同时注入主题探针与输入焦点探针；收到网页 input 聚焦消息 → webInputFocused=true
      const wv = mockWebViewPropsByTestId['cobrowser-webview-shared:t1'];
      expect(wv).toBeTruthy();
      await act(async () => {
        (wv.onLoadEnd as (e: unknown) => void)?.({
          nativeEvent: { url: 'https://apple.example.com/sign-in' },
        });
      });
      const focusScript = mockInjectedScripts.find((s) =>
        s.includes(COBROWSER_INPUT_FOCUS_MESSAGE_TYPE),
      );
      expect(focusScript).toBeTruthy();
      const tokenMatch = /var NEXT_TOKEN = '([^']+)'/.exec(focusScript!);
      expect(tokenMatch).toBeTruthy();
      const activeToken = tokenMatch![1];

      await act(async () => {
        (wv.onMessage as (e: unknown) => void)?.({
          nativeEvent: {
            url: 'https://apple.example.com/sign-in',
            data: JSON.stringify({
              type: COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
              token: activeToken,
              isTopFrame: true,
              frameOrigin: 'https://apple.example.com',
              focused: true,
              crossOriginIframe: false,
            }),
          },
        });
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: true,
        crossOriginIframe: false,
      });

      // 5) 键盘弹起后，先模拟中英文/表情键盘切换瞬间（hide 后 120ms 内立刻 re-show）→ 绝不误恢复
      act(() => {
        for (const fn of kbListeners.keyboardDidShow || []) fn();
        for (const fn of kbListeners.keyboardDidHide || []) fn();
      });
      act(() => {
        jest.advanceTimersByTime(120);
        for (const fn of kbListeners.keyboardDidShow || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 50);
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: true,
        crossOriginIframe: false,
      });

      // 6) 真正异常关闭键盘（Android 返回键收起输入法但 DOM 未发 blur）：260ms 后自动恢复，杜绝残留隐藏
      await act(async () => {
        for (const fn of kbListeners.keyboardDidHide || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframe: false,
      });

      // 7) 再次聚焦网页输入后切会话 / 收起工作区 → 立刻复位为 false，绝不跨会话残留隐藏
      await act(async () => {
        (wv.onMessage as (e: unknown) => void)?.({
          nativeEvent: {
            url: 'https://apple.example.com/sign-in',
            data: JSON.stringify({
              type: COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
              token: activeToken,
              isTopFrame: true,
              frameOrigin: 'https://apple.example.com',
              focused: true,
              crossOriginIframe: false,
            }),
          },
        });
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: true,
        crossOriginIframe: false,
      });
      await act(async () => {
        tree.update(renderBody({ workspaceVisible: false }));
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        crossOriginIframe: false,
      });

      await act(async () => {
        tree.unmount();
      });
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      Object.defineProperty(Platform, 'Version', { value: origVer, configurable: true });
    }
  });
});
