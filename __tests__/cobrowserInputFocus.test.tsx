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

const mockKeyboardHandlers: Array<Record<string, (ev: Record<string, number>) => void>> = [];
jest.mock('react-native-keyboard-controller', () => ({
  useKeyboardHandler: (handlers: Record<string, (ev: Record<string, number>) => void>) => {
    mockKeyboardHandlers.push(handlers);
  },
}));

const mockPendingAnimationTimers = new Set<ReturnType<typeof setTimeout>>();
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
    cancelAnimation: jest.fn(() => {
      for (const t of mockPendingAnimationTimers) clearTimeout(t);
      mockPendingAnimationTimers.clear();
    }),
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
    withDelay: (delay: number, next: unknown) => {
      if (next && typeof next === 'object' && typeof (next as { __run?: () => void }).__run === 'function') {
        const timer = setTimeout(() => {
          mockPendingAnimationTimers.delete(timer);
          (next as { __run: () => void }).__run();
        }, delay);
        mockPendingAnimationTimers.add(timer);
        return (next as { __toValue: unknown }).__toValue;
      }
      return next;
    },
    withTiming: (toValue: unknown, cfg?: { duration?: number }, cb?: (finished: boolean) => void) => {
      if (cfg && cfg.duration === 0 && typeof cb === 'function') {
        return { __toValue: toValue, __run: () => cb(true) };
      }
      if (typeof cb === 'function') cb(true);
      return toValue;
    },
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

const mockFlowDocNativeProps: Record<string, unknown> = {};
jest.mock('../src/flowdoc-native-input/spec/FlowDocInputViewNativeComponent', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MockNative = ReactLib.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    Object.assign(mockFlowDocNativeProps, props);
    return ReactLib.createElement(View, { testID: 'mock-flowdoc-native', ref });
  });
  return {
    __esModule: true,
    default: MockNative,
    Commands: {
      insertPill: jest.fn(),
      removePill: jest.fn(),
      setContent: jest.fn(),
      focus: jest.fn(),
      blur: jest.fn(),
      toggleMark: jest.fn(),
      setLink: jest.fn(),
      setSelection: jest.fn(),
      insertEquation: jest.fn(),
      updateEquation: jest.fn(),
    },
  };
});

import {
  buildCobrowserInputFocusProbeJs,
  buildCobrowserInputFocusRecheckJs,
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
import { FlowDocSlateAdapter } from '../src/flowdoc-native-input/FlowDocSlateAdapter';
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
  const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const href = opts?.href ?? 'https://app.example.com/login';
  const origin = opts?.origin ?? 'https://app.example.com';

  const documentObj: Record<string, unknown> = {
    body: { nodeType: 1, tagName: 'BODY' },
    documentElement: { nodeType: 1, tagName: 'HTML' },
    activeElement: null as unknown,
    hidden: false,
    addEventListener(type: string, fn: (ev?: unknown) => void) {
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
    addEventListener(type: string, fn: (ev?: unknown) => void) {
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
    Date,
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
    fireDoc(type: string, ev?: unknown) {
      for (const fn of docListeners[type] || []) fn(ev);
    },
    fireWin(type: string, ev?: unknown) {
      for (const fn of winListeners[type] || []) fn(ev);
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
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false, reengage: false });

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
      expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false, reengage: false });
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
      expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });
    }

    // 3) 输入框 A→B 切换：focusout 后在 100ms 防抖内落入新 input，绝不闪烁上报 focused=false，且新元素发出最新 focused=true
    const countBeforeHandoff = dom.posted.length;
    dom.documentObj.activeElement = dom.documentObj.body;
    dom.fireDoc('focusout');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS - 20);
    const inputB = { nodeType: 1, tagName: 'INPUT', type: 'password', value: 'top-secret-b' };
    dom.documentObj.activeElement = inputB;
    dom.fireDoc('focusin');
    jest.advanceTimersByTime(200);
    const handoffMsgs = dom.posted
      .slice(countBeforeHandoff)
      .map((raw) =>
        parseCobrowserInputFocusMessage(raw, {
          expectedToken: 'tok_focus_1',
          expectedUrl: 'https://app.example.com/login',
        }),
      );
    expect(handoffMsgs.every((m) => m?.focused === true)).toBe(true); // 全程无 focused=false 闪烁

    // 3b) 再次点按同一已聚焦输入框（浏览器不会再派发 focusin）：被动 pointerdown/click 上报 reengage=true 且零值泄露
    jest.advanceTimersByTime(200);
    const countBeforeReengage = dom.posted.length;
    dom.fireDoc('pointerdown', { target: inputB });
    expect(dom.posted.length).toBe(countBeforeReengage + 1);
    expect(dom.posted[dom.posted.length - 1]).not.toContain('top-secret-b');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: true });

    // 4) 真正 blur 到 body：100ms 后上报 focused=false
    dom.documentObj.activeElement = dom.documentObj.body;
    dom.fireDoc('focusout');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS + 10);
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false, reengage: false });

    // 5) 开放 Shadow DOM 内输入框：穿透 shadowRoot.activeElement 精确识别，且支持 composedPath 重触
    const shadowInnerInput = { nodeType: 1, tagName: 'INPUT', type: 'search', value: 'shadow-q' };
    const shadowHost = {
      nodeType: 1,
      tagName: 'CUSTOM-INPUT',
      shadowRoot: { activeElement: shadowInnerInput },
    };
    dom.documentObj.activeElement = shadowHost;
    dom.fireDoc('focusin');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });
    jest.advanceTimersByTime(200);
    dom.fireDoc('pointerdown', {
      target: shadowHost,
      composedPath: () => [shadowInnerInput, shadowHost, dom.documentObj.body],
    });
    expect(dom.posted[dom.posted.length - 1]).not.toContain('shadow-q');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: true });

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
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });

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
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: true, reengage: false });

    // 8) SPA 同源 URL 变化（如 history.replaceState 改 query/hash）绝不静默丢弃焦点上报；
    //    且键盘弹出触发 buildCobrowserInputFocusRecheckJs 时可立即识别动态同源/跨域 iframe 焦点
    (dom.windowObj.location as { href: string }).href = 'https://app.example.com/login?step=2#auth';
    dom.documentObj.activeElement = {
      nodeType: 1,
      tagName: 'IFRAME',
      contentDocument: sameOriginDoc,
    };
    const countBeforeRecheck = dom.posted.length;
    dom.run(buildCobrowserInputFocusRecheckJs('tok_focus_1'));
    expect(dom.posted.length).toBeGreaterThan(countBeforeRecheck);
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });

    // 8b) 登录页程序化 autofocus（无用户手势，navigator.userActivation.isActive === false）：
    //     必须标记 programmatic=true 避免 iOS WKWebView 无键盘时凭空藏掉底部聊天区与标签胶囊；
    //     一旦用户真实点击同一输入框（pointerdown -> reengage），立即清除 programmatic 正常隐藏聊天区！
    const autoDom = makeFakeDomSandbox();
    const autoInput = { nodeType: 1, tagName: 'INPUT', type: 'email', value: '' };
    autoDom.documentObj.activeElement = autoInput;
    (autoDom.windowObj as Record<string, unknown>).navigator = {
      userActivation: { isActive: false },
    };
    vm.runInNewContext(buildCobrowserInputFocusProbeJs('tok_auto_1'), {
      window: autoDom.windowObj,
      document: autoDom.documentObj,
      navigator: { userActivation: { isActive: false } },
      setTimeout,
      clearTimeout,
      Date,
      Symbol,
      WeakSet,
    });
    expect(
      parseCobrowserInputFocusMessage(autoDom.posted[autoDom.posted.length - 1], {
        expectedToken: 'tok_auto_1',
        expectedUrl: 'https://app.example.com/login',
      }),
    ).toEqual({
      focused: true,
      crossOriginIframe: false,
      reengage: false,
      programmatic: true,
    });
    autoDom.fireDoc('pointerdown', { target: autoInput });
    expect(
      parseCobrowserInputFocusMessage(autoDom.posted[autoDom.posted.length - 1], {
        expectedToken: 'tok_auto_1',
        expectedUrl: 'https://app.example.com/login',
      }),
    ).toEqual({
      focused: true,
      crossOriginIframe: false,
      reengage: true,
    });

    // 过期 token 的 recheck 不得触发上报
    const countBeforeStaleRecheck = dom.posted.length;
    dom.run(buildCobrowserInputFocusRecheckJs('tok_stale_999'));
    expect(dom.posted.length).toBe(countBeforeStaleRecheck);

    // 9) pagehide 立即清零，无需等防抖
    dom.fireWin('pagehide');
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false, reengage: false });
  });

  test('动态包装容器 <div><iframe> 零延迟首焦绑定 + 非 iframe SPA 高频 DOM 变更零 querySelectorAll + 键盘 recheck 兜底', () => {
    const dom = makeFakeDomSandbox();
    const liveIframes: Array<Record<string, unknown>> = [];
    const moCallbacks: Array<(mutations: unknown[]) => void> = [];
    const querySelectorAllSpy = jest.fn(() => liveIframes);

    dom.documentObj.getElementsByTagName = (tag: string) =>
      String(tag).toLowerCase() === 'iframe' ? liveIframes : [];
    dom.documentObj.querySelectorAll = querySelectorAllSpy;

    class MockMutationObserver {
      private cb: (mutations: unknown[]) => void;
      constructor(cb: (mutations: unknown[]) => void) {
        this.cb = cb;
        moCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
    (dom.sandbox as Record<string, unknown>).MutationObserver = MockMutationObserver;
    (dom.windowObj as Record<string, unknown>).MutationObserver = MockMutationObserver;

    dom.run(buildCobrowserInputFocusProbeJs('tok_dyn_iframe'));
    const initialQsaCalls = querySelectorAllSpy.mock.calls.length;
    expect(moCallbacks.length).toBeGreaterThanOrEqual(1);

    const lastParsed = () =>
      parseCobrowserInputFocusMessage(dom.posted[dom.posted.length - 1], {
        expectedToken: 'tok_dyn_iframe',
        expectedUrl: 'https://app.example.com/login',
      });

    // 1) 非 iframe SPA 高频 DOM 插入（20 次 <div><span>）：通过实时 HTMLCollection O(1) 返回，零额外 querySelectorAll
    for (let i = 0; i < 20; i += 1) {
      moCallbacks[0]([
        {
          addedNodes: [{ nodeType: 1, tagName: 'DIV', firstElementChild: { tagName: 'SPAN' } }],
        },
      ]);
    }
    expect(querySelectorAllSpy.mock.calls.length).toBe(initialQsaCalls);

    // 2) 动态插入包装容器 <div><iframe></div>：不推进任何定时器（0ms），立即绑定 iframe 文档监听并即时捕获首焦
    const childListeners: Record<string, Array<(ev?: unknown) => void>> = {};
    const childInput = { nodeType: 1, tagName: 'INPUT', type: 'text', value: 'secret-otp' };
    const childDoc: Record<string, unknown> = {
      body: { nodeType: 1, tagName: 'BODY' },
      documentElement: { nodeType: 1, tagName: 'HTML' },
      activeElement: childInput,
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        (childListeners[type] = childListeners[type] || []).push(fn);
      },
      getElementsByTagName: () => [],
      querySelectorAll: () => [],
    };
    const dynIframe = {
      nodeType: 1,
      tagName: 'IFRAME',
      contentDocument: childDoc,
      addEventListener: jest.fn(),
    };
    liveIframes.push(dynIframe);
    moCallbacks[0]([
      {
        addedNodes: [{ nodeType: 1, tagName: 'DIV', firstElementChild: dynIframe }],
      },
    ]);
    // 0ms 内用户立刻聚焦 iframe 内输入框（绝不依赖 250ms 延迟扫描）
    dom.documentObj.activeElement = dynIframe;
    for (const fn of childListeners.focusin || []) fn({ target: childInput });
    expect(dom.posted[dom.posted.length - 1]).not.toContain('secret-otp');
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });

    // 3) 若插入时同步已先聚焦（focusin 发生在 MutationObserver 微任务之前），MO 回调绑定时也能立即补报
    const childDoc2Input = { nodeType: 1, tagName: 'TEXTAREA', value: '' };
    const childDoc2: Record<string, unknown> = {
      body: { nodeType: 1, tagName: 'BODY' },
      documentElement: { nodeType: 1, tagName: 'HTML' },
      activeElement: childDoc2Input,
      addEventListener: jest.fn(),
      getElementsByTagName: () => [],
      querySelectorAll: () => [],
    };
    const dynIframe2 = {
      nodeType: 1,
      tagName: 'IFRAME',
      contentDocument: childDoc2,
      addEventListener: jest.fn(),
    };
    dom.documentObj.activeElement = dom.documentObj.body;
    dom.fireDoc('focusout');
    jest.advanceTimersByTime(COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS + 10);
    expect(lastParsed()).toEqual({ focused: false, crossOriginIframe: false, reengage: false });

    // 3) 若用户刚点击页面按钮（pointerdown）打开弹窗 iframe 并在 MutationObserver 微任务前已聚焦，
    //    MO 回调绑定时立即识别为真实用户首焦（非 programmatic）；若无用户手势则诚实标记 programmatic
    dom.fireDoc('pointerdown', { target: dom.documentObj.body });
    liveIframes.push(dynIframe2);
    dom.documentObj.activeElement = dynIframe2;
    moCallbacks[0]([
      {
        addedNodes: [{ nodeType: 1, tagName: 'DIV', firstElementChild: dynIframe2 }],
      },
    ]);
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });

    // 4) 键盘弹出触发 recheck 兜底仍稳定有效
    const postedBeforeRecheck = dom.posted.length;
    dom.run(buildCobrowserInputFocusRecheckJs('tok_dyn_iframe'));
    expect(dom.posted.length).toBeGreaterThan(postedBeforeRecheck);
    expect(lastParsed()).toEqual({ focused: true, crossOriginIframe: false, reengage: false });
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
    ).toEqual({ focused: true, crossOriginIframe: false, reengage: false });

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

    // 统一状态机：网页 DOM 仍聚焦但软键盘收起（webInputKeyboardDismissed=true）时恢复聊天区；
    // 软键盘再次弹起且 composer 未聚焦时立即再隐藏；若改为聚焦聊天 composer 则保持聊天区可见！
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: true,
        keyboardVisible: false,
        composerFocused: false,
      }),
    ).toBe(false);
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: true,
        keyboardVisible: true,
        composerFocused: false,
      }),
    ).toBe(true);
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: true,
        keyboardVisible: true,
        composerFocused: true,
      }),
    ).toBe(false);
    // 即使在 IME 切换瞬间（keyboardVisible 短暂 false 但 webInputKeyboardDismissed 仍 false），绝不闪烁恢复
    expect(
      resolveCobrowserShouldHideChat({
        collabActive: true,
        isCobrowserMode: true,
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: false,
        keyboardVisible: false,
        composerFocused: false,
      }),
    ).toBe(true);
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
      error: null,
      tabs,
      tabKeys: tabs.map((t) => t.key),
      tabByKey,
      remoteSelectedKey: tabs[0].key,
      deviceSummary: {
        kind: 'online' as const,
        label: 'MacBook Pro 在线',
        onlineCount: 1,
        offlineCount: 0,
      },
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
        composerFocused?: boolean;
      }) => (
        <WorkspaceBody
          conversationId={opts?.convId ?? 'conv-focus'}
          layout={layout}
          workspaceVisible={opts?.workspaceVisible ?? true}
          onSelectTab={jest.fn()}
          onCobrowserInputFocusChange={onInputFocusChange}
          composerFocused={opts?.composerFocused ?? false}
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
      //    - 键盘尚未移动时地址栏停在浏览态起点（520 - 8 - 44 = 468，绝不瞬移屏底）；
      //    - 键盘按真实 onStart/onMove/onEnd 升至 320pt 后精确贴紧键盘顶沿 12pt（852 - 320 - 12 - 44 = 476）！
      const kbHandler1 = mockKeyboardHandlers[mockKeyboardHandlers.length - 1];
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: true,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });

      // 首帧（键盘未动）不瞬移至屏底 770
      await act(async () => {
        tree.update(renderBody({ chatHidden: true }));
      });
      const dockStyleBeforeKb = flattenStyle(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.style,
      );
      expect((dockStyleBeforeKb.transform as Array<{ translateY?: number }>)?.[0]?.translateY).toBe(
        520 - 8 - 44,
      );

      // 真实键盘帧升至 320pt
      await act(async () => {
        kbHandler1?.onStart?.({ height: 320, progress: 1, duration: 250, target: 0 });
        kbAnimHeight.value = -320;
        kbHandler1?.onMove?.({ height: 320, progress: 1 });
        kbHandler1?.onEnd?.({ height: 320, progress: 1 });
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

      // 2b) 缺口 1 专项回归：地址编辑期软键盘关闭（keyboardDidHide）但 TextInput.isFocused() 仍为 true：
      //     - 120ms 内 IME/表情键盘切换（hide → show）不退出编辑、不闪烁；
      //     - 真正关闭软键盘（hide 后超过 260ms 无 show）时，即使 TextInput.isFocused() 仍返回 true，
      //       也必须主动 blur 并退出 addressEditing=false 恢复聊天区！
      const addrInputNode = tree.root.findByProps({ testID: 'cobrowser-address-input' });
      const addrInputInstance = addrInputNode.instance as {
        isFocused?: () => boolean;
        blur?: () => void;
      } | null;
      const blurSpy = jest.fn();
      if (addrInputInstance) {
        addrInputInstance.isFocused = () => true;
        addrInputInstance.blur = blurSpy;
      }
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
        addressEditing: true,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });
      expect(blurSpy).not.toHaveBeenCalled();

      await act(async () => {
        for (const fn of kbListeners.keyboardDidHide || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });
      if (addrInputInstance) {
        expect(blurSpy).toHaveBeenCalledTimes(1);
      }

      // 3) 再次进入地址编辑并用 Android 物理返回键退出 → 立即恢复 addressEditing=false
      await act(async () => {
        findPressable(tree, 'cobrowser-address-bar').props.onPress();
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: true,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });
      expect(backHandlerFn).not.toBeNull();
      await act(async () => {
        expect(backHandlerFn?.()).toBe(true);
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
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
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });

      // 5) 键盘弹起后，先模拟中英文/表情键盘切换瞬间（hide 后 120ms 内立刻 re-show）→ 绝不误恢复、不闪烁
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
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });

      // 6) 缺口 2 核心回归：软键盘收起但网页 DOM 仍保持焦点（无 blur / 无新 focusin）：
      //    a) 260ms 后不抹除 webInputFocused，而是切为 webInputKeyboardDismissed=true → 聊天区恢复可见；
      await act(async () => {
        for (const fn of kbListeners.keyboardDidHide || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
      });
      const suspendedState =
        onInputFocusChange.mock.calls[onInputFocusChange.mock.calls.length - 1][0];
      expect(suspendedState).toEqual({
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: true,
        crossOriginIframe: false,
      });
      expect(
        resolveCobrowserShouldHideChat({
          collabActive: true,
          isCobrowserMode: true,
          addressEditing: suspendedState.addressEditing,
          webInputFocused: suspendedState.webInputFocused,
          webInputKeyboardDismissed: suspendedState.webInputKeyboardDismissed,
          crossOriginIframeActive: suspendedState.crossOriginIframe,
          keyboardVisible: false,
          composerFocused: false,
        }),
      ).toBe(false);

      //    b) 用户再次点击同一个仍聚焦的输入框（零新 DOM focus 消息！）：系统键盘再次弹起 → 立即清零 keyboardDismissed 并重新隐藏聊天区！
      await act(async () => {
        for (const fn of kbListeners.keyboardDidShow || []) fn();
      });
      const reopenedState =
        onInputFocusChange.mock.calls[onInputFocusChange.mock.calls.length - 1][0];
      expect(reopenedState).toEqual({
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });
      expect(
        resolveCobrowserShouldHideChat({
          collabActive: true,
          isCobrowserMode: true,
          addressEditing: reopenedState.addressEditing,
          webInputFocused: reopenedState.webInputFocused,
          webInputKeyboardDismissed: reopenedState.webInputKeyboardDismissed,
          crossOriginIframeActive: reopenedState.crossOriginIframe,
          keyboardVisible: true,
          composerFocused: false,
        }),
      ).toBe(true);

      //    c) 再次收起键盘恢复聊天区后，改为点击聊天 composer（真实 composerFocused=true + keyboardDidShow）：
      //       绝不误重隐藏聊天区，且 composer 随后失焦收键盘时也不得反手隐藏聊天区！
      await act(async () => {
        for (const fn of kbListeners.keyboardDidHide || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
      });
      await act(async () => {
        tree.update(renderBody({ composerFocused: true }));
      });
      await act(async () => {
        for (const fn of kbListeners.keyboardDidShow || []) fn();
      });
      const whileComposerState =
        onInputFocusChange.mock.calls[onInputFocusChange.mock.calls.length - 1][0];
      expect(whileComposerState).toEqual({
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: true,
        crossOriginIframe: false,
      });
      expect(
        resolveCobrowserShouldHideChat({
          collabActive: true,
          isCobrowserMode: true,
          addressEditing: whileComposerState.addressEditing,
          webInputFocused: whileComposerState.webInputFocused,
          webInputKeyboardDismissed: whileComposerState.webInputKeyboardDismissed,
          crossOriginIframeActive: whileComposerState.crossOriginIframe,
          keyboardVisible: true,
          composerFocused: true,
        }),
      ).toBe(false);

      // composer 失焦并收起键盘：聊天区仍保持可见，不误隐藏
      await act(async () => {
        tree.update(renderBody({ composerFocused: false }));
        for (const fn of kbListeners.keyboardDidHide || []) fn();
        jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
      });
      expect(
        resolveCobrowserShouldHideChat({
          collabActive: true,
          isCobrowserMode: true,
          addressEditing: false,
          webInputFocused: true,
          webInputKeyboardDismissed: true,
          crossOriginIframeActive: false,
          keyboardVisible: false,
          composerFocused: false,
        }),
      ).toBe(false);

      //    d) 探针被动 tap 重触（reengage: true）也能在无新 focusin 时立刻解除挂起态并重新隐藏聊天区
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
              reengage: true,
            }),
          },
        });
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: true,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });

      // 7) 收起工作区 / 切会话 → 立刻全部复位为 false，绝不跨会话残留隐藏
      await act(async () => {
        tree.update(renderBody({ workspaceVisible: false }));
      });
      expect(onInputFocusChange).toHaveBeenLastCalledWith({
        addressEditing: false,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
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

  test('FlowDocSlateAdapter 真实透传原生 onFocusNative / onBlurNative 至 composerFocused，且 keyboardDidShow 早于 focusin / 切会话 / 切 tab 均隔离无残留', async () => {
    // 1) 验证 FlowDocSlateAdapter -> FlowDocInput -> FlowDocInputViewNativeComponent 完整透传真实焦点事件
    const onComposerFocus = jest.fn();
    const onComposerBlur = jest.fn();
    let adapterTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      adapterTree = TestRenderer.create(
        <FlowDocSlateAdapter
          initialDocument={[{ type: 'paragraph', children: [{ text: '' }] }]}
          onFocus={onComposerFocus}
          onBlur={onComposerBlur}
        />,
      );
    });
    expect(typeof mockFlowDocNativeProps.onFocusNative).toBe('function');
    expect(typeof mockFlowDocNativeProps.onBlurNative).toBe('function');
    act(() => {
      (mockFlowDocNativeProps.onFocusNative as () => void)();
    });
    expect(onComposerFocus).toHaveBeenCalledTimes(1);
    act(() => {
      (mockFlowDocNativeProps.onBlurNative as () => void)();
    });
    expect(onComposerBlur).toHaveBeenCalledTimes(1);
    await act(async () => {
      adapterTree.unmount();
    });

    // 2) 验证 keyboardDidShow 早于 focusin 到达时，后续 keyboardDidHide 仍能正常置 webInputKeyboardDismissed=true 恢复聊天区，
    //    以及切换会话（conv-a -> conv-b）立即清零旧会话焦点
    const kbListeners: Record<string, Array<() => void>> = {};
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((event: string, cb: () => void) => {
      (kbListeners[event] = kbListeners[event] || []).push(cb);
      return {
        remove: () => {
          kbListeners[event] = (kbListeners[event] || []).filter((fn) => fn !== cb);
        },
      };
    }) as never);

    const onInputFocusChange = jest.fn();
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
    })!;
    mockUseCobrowserTabs.mockImplementation((args: { conversationId: string | null }) =>
      makeSingleTabState(args.conversationId || 'conv-a'),
    );
    const kbAnimHeight = { value: 0 } as SharedValue<number>;
    const sheetTopY = { value: 520 } as SharedValue<number>;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceBody
          conversationId="conv-a"
          layout={layout}
          workspaceVisible
          onSelectTab={jest.fn()}
          onCobrowserInputFocusChange={onInputFocusChange}
          composerFocused={false}
          kbAnimHeight={kbAnimHeight}
          hostHeight={852}
          bottomSafeInset={34}
          followKeyboardWhenEditing
          cobrowserChatHidden={false}
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={sheetTopY}
          sheetTopYMax={660}
          settledSheetTopY={520}
        />,
      );
    });

    const wv = mockWebViewPropsByTestId['cobrowser-webview-shared:t1'];
    await act(async () => {
      (wv.onLoadEnd as (e: unknown) => void)?.({
        nativeEvent: { url: 'https://apple.example.com/sign-in' },
      });
    });
    const focusScript = mockInjectedScripts.find((s) =>
      s.includes(COBROWSER_INPUT_FOCUS_MESSAGE_TYPE),
    );
    const activeToken = /var NEXT_TOKEN = '([^']+)'/.exec(focusScript!)![1];

    // keyboardDidShow 先到，focusin 后到
    act(() => {
      for (const fn of kbListeners.keyboardDidShow || []) fn();
    });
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
      webInputKeyboardDismissed: false,
      crossOriginIframe: false,
    });

    // 随后 keyboardDidHide 越过 260ms：仍能正常进入 keyboardDismissed=true 恢复聊天区！
    await act(async () => {
      for (const fn of kbListeners.keyboardDidHide || []) fn();
      jest.advanceTimersByTime(COBROWSER_KEYBOARD_HIDE_RECOVERY_MS + 20);
    });
    expect(onInputFocusChange).toHaveBeenLastCalledWith({
      addressEditing: false,
      webInputFocused: true,
      webInputKeyboardDismissed: true,
      crossOriginIframe: false,
    });

    // 切到新会话 conv-b：旧焦点立即清零，不跨会话泄漏
    await act(async () => {
      tree.update(
        <WorkspaceBody
          conversationId="conv-b"
          layout={layout}
          workspaceVisible
          onSelectTab={jest.fn()}
          onCobrowserInputFocusChange={onInputFocusChange}
          composerFocused={false}
          kbAnimHeight={kbAnimHeight}
          hostHeight={852}
          bottomSafeInset={34}
          followKeyboardWhenEditing
          cobrowserChatHidden={false}
          topInset={84}
          bottomInset={192}
          viewportBottomInset={192}
          sheetTopY={sheetTopY}
          sheetTopYMax={660}
          settledSheetTopY={520}
        />,
      );
    });
    expect(onInputFocusChange).toHaveBeenLastCalledWith({
      addressEditing: false,
      webInputFocused: false,
      webInputKeyboardDismissed: false,
      crossOriginIframe: false,
    });

    await act(async () => {
      tree.unmount();
    });
  });

  test('小胶囊↔三浮岛零冷挂载 + 地址栏同步首帧 focus() 与真实键盘帧（onStart/onMove/onEnd）同源推进 editProgressSV 并在取消/切会话时平滑归零', async () => {
    mockKeyboardHandlers.length = 0;
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
    })!;
    mockUseCobrowserTabs.mockReturnValue(makeSingleTabState('conv-smooth'));

    const kbAnimHeight = { value: 0 } as SharedValue<number>;
    const sheetTopY = { value: 660 } as SharedValue<number>;
    const sharedEditProgressSV = { value: 0 } as SharedValue<number>;

    const renderWith = (convId = 'conv-smooth') => (
      <WorkspaceBody
        conversationId={convId}
        layout={layout}
        workspaceVisible
        onSelectTab={jest.fn()}
        cobrowserEditProgressSV={sharedEditProgressSV}
        kbAnimHeight={kbAnimHeight}
        hostHeight={852}
        bottomSafeInset={34}
        followKeyboardWhenEditing
        cobrowserChatHidden={false}
        topInset={84}
        bottomInset={192}
        viewportBottomInset={192}
        sheetTopY={sheetTopY}
        sheetTopYMax={660}
        settledSheetTopY={660}
      />
    );

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(renderWith());
    });

    // 1) 初始收起态：CobrowserBottomDock 已预挂但 pointerEvents='none'，输入法/TextInput 已预挂
    const initialDock = tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0];
    expect(initialDock.props.pointerEvents).toBe('none');
    const preMountedInput = tree.root.findByProps({ testID: 'cobrowser-address-input' });
    const focusSpy = jest.fn();
    const blurSpy = jest.fn();
    if (preMountedInput.instance) {
      (preMountedInput.instance as { focus?: () => void; blur?: () => void }).focus = focusSpy;
      (preMountedInput.instance as { focus?: () => void; blur?: () => void }).blur = blurSpy;
    }

    const getDockTranslateY = () => {
      const style = flattenStyle(
        tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.style,
      );
      return (style.transform as Array<{ translateY?: number }>)?.[0]?.translateY;
    };

    // 2) 点小胶囊展开三浮岛：同实例原地激活（零重建），pointerEvents 立即切为 'box-none'，浏览态 top === 608
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: 'cobrowser-bottom-toolbar' })[0].props.pointerEvents,
    ).toBe('box-none');
    expect(
      tree.root.findAllByProps({ testID: 'collab-tab-indicator' })[0].props.pointerEvents,
    ).toBe('none');
    expect(getDockTranslateY()).toBe(608);

    // 3) 点中间地址栏进入编辑（独立验收实测场景复现：sheetTopY=660，浏览态 top=608）：
    //    - 同步调用 preMountedInput.focus()（零等 React 挂载）；
    //    - 键盘尚未移动（kb=0, editProgress=0）时，真实 Dock translateY 必须保持在 608（绝不跳到 770！）；
    //    - 即使宿主此时将 sheetTopY 朝 852 漂移，进度 25%/50%/75%/100% 仍严格单调：608 -> 571 -> 534 -> 497 -> 460（绝不出现 712 回跳！）
    const latestKbHandler = mockKeyboardHandlers[mockKeyboardHandlers.length - 1];
    expect(latestKbHandler).toBeTruthy();

    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    if (preMountedInput.instance) {
      expect(focusSpy).toHaveBeenCalledTimes(1);
    }
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBe(0);
    expect(getDockTranslateY()).toBe(608);

    act(() => {
      latestKbHandler.onStart?.({ height: 336, progress: 1, duration: 250, target: 0 });
      sheetTopY.value = 720; // 模拟 ChatScreen 抽屉淡隐期 collabSheetVisualTopY 漂移
      kbAnimHeight.value = -84;
      latestKbHandler.onMove?.({ height: 84, progress: 0.25 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBeCloseTo(0.25, 2);
    expect(getDockTranslateY()).toBeCloseTo(571, 1);

    act(() => {
      sheetTopY.value = 768;
      kbAnimHeight.value = -168;
      latestKbHandler.onMove?.({ height: 168, progress: 0.5 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBeCloseTo(0.5, 2);
    expect(getDockTranslateY()).toBeCloseTo(534, 1);

    act(() => {
      kbAnimHeight.value = -252;
      latestKbHandler.onMove?.({ height: 252, progress: 0.75 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBeCloseTo(0.75, 2);
    expect(getDockTranslateY()).toBeCloseTo(497, 1);

    await act(async () => {
      kbAnimHeight.value = -336;
      latestKbHandler.onMove?.({ height: 336, progress: 1 });
      latestKbHandler.onEnd?.({ height: 336, progress: 1 });
    });
    expect(sharedEditProgressSV.value).toBe(1);

    // 校验编辑稳态地址栏精确贴紧真实 336pt 键盘上方 12pt（852 - 336 - 12 - 44 = 460）
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(460);

    // 4) 点 × 取消：键盘未动前保持 460 零回弹，随键盘反向帧 75%->50%->25%->0% 对称滑回 497->534->571->608！
    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
    });
    if (preMountedInput.instance) {
      expect(blurSpy).toHaveBeenCalledTimes(1);
    }
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(460);

    act(() => {
      latestKbHandler.onStart?.({ height: 0, progress: 0, duration: 250, target: 0 });
      kbAnimHeight.value = -252;
      latestKbHandler.onMove?.({ height: 252, progress: 0.75 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBeCloseTo(497, 1);

    act(() => {
      kbAnimHeight.value = -168;
      latestKbHandler.onMove?.({ height: 168, progress: 0.5 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBeCloseTo(0.5, 2);
    expect(getDockTranslateY()).toBeCloseTo(534, 1);

    act(() => {
      kbAnimHeight.value = -84;
      latestKbHandler.onMove?.({ height: 84, progress: 0.25 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBeCloseTo(571, 1);

    await act(async () => {
      sheetTopY.value = 660;
      kbAnimHeight.value = 0;
      latestKbHandler.onMove?.({ height: 0, progress: 0 });
      latestKbHandler.onEnd?.({ height: 0, progress: 0 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(sharedEditProgressSV.value).toBe(0);
    expect(getDockTranslateY()).toBe(608);

    // 4b) Mid 抽屉档位（sheetTopY=420 -> 浏览态 top=368）：点击编辑同样起点不跳（368），
    //     25%->391, 50%->414, 75%->437, 100%->460，取消对称回到 368！
    sheetTopY.value = 420;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(368);
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(368);

    act(() => {
      latestKbHandler.onStart?.({ height: 336, progress: 1, duration: 250, target: 0 });
      kbAnimHeight.value = -84;
      latestKbHandler.onMove?.({ height: 84, progress: 0.25 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBeCloseTo(391, 1);

    act(() => {
      kbAnimHeight.value = -168;
      latestKbHandler.onMove?.({ height: 168, progress: 0.5 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBeCloseTo(414, 1);

    await act(async () => {
      kbAnimHeight.value = -336;
      latestKbHandler.onMove?.({ height: 336, progress: 1 });
      latestKbHandler.onEnd?.({ height: 336, progress: 1 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(460);

    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
      latestKbHandler.onStart?.({ height: 0, progress: 0, duration: 250, target: 0 });
      kbAnimHeight.value = 0;
      latestKbHandler.onMove?.({ height: 0, progress: 0 });
      latestKbHandler.onEnd?.({ height: 0, progress: 0 });
    });
    await act(async () => {
      tree.update(renderWith());
    });
    expect(getDockTranslateY()).toBe(368);

    // 5) 再次中途展开后立刻切会话：旧动画立即 reset 为 0，绝不把旧会话进度带入新会话
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
      latestKbHandler.onStart?.({ height: 336, progress: 1, duration: 250, target: 0 });
      latestKbHandler.onMove?.({ height: 168, progress: 0.5 });
    });
    expect(sharedEditProgressSV.value).toBeGreaterThan(0);

    mockUseCobrowserTabs.mockReturnValue(makeSingleTabState('conv-smooth-2'));
    await act(async () => {
      tree.update(renderWith('conv-smooth-2'));
    });
    expect(sharedEditProgressSV.value).toBe(0);

    await act(async () => {
      tree.unmount();
    });
  });

  test('进入地址编辑触发宿主 sheetTopYMax 切换（collabSheetLowestTopY -> collabHostHeight）时绝不误调 resetEditTransition 杀掉键盘过渡', async () => {
    mockKeyboardHandlers.length = 0;
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
    })!;
    mockUseCobrowserTabs.mockReturnValue(makeSingleTabState('conv-sheetmax-flip'));
    const sheetTopY = { value: 442 } as SharedValue<number>;
    const kbAnimHeight = { value: 0 } as SharedValue<number>;
    const sharedEditProgressSV = { value: 0 } as SharedValue<number>;
    let hostChatHidden = false;

    const renderWith = () => (
      <WorkspaceBody
        layout={layout}
        conversationId="conv-sheetmax-flip"
        workspaceVisible
        onSelectTab={jest.fn()}
        topInset={130}
        bottomInset={220}
        viewportBottomInset={220}
        sheetTopY={sheetTopY}
        sheetTopYMax={hostChatHidden ? 874 : 682}
        settledSheetTopY={442}
        kbAnimHeight={kbAnimHeight}
        hostHeight={874}
        bottomSafeInset={34}
        followKeyboardWhenEditing
        cobrowserChatHidden={hostChatHidden}
        cobrowserEditProgressSV={sharedEditProgressSV}
        onCobrowserInputFocusChange={(st) => {
          hostChatHidden = st.addressEditing || st.webInputFocused;
        }}
      />
    );

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(renderWith());
    });

    // 1) 点击小胶囊展开三浮岛工具栏
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });

    // 2) 点击中间地址栏 -> addressEditing=true -> 宿主 cobrowserChatHidden=true -> sheetTopYMax 682 -> 874
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(hostChatHidden).toBe(true);
    await act(async () => {
      tree.update(renderWith());
    });

    // 3) 真实键盘事件帧到来：transition 不得已被 sheetTopYMax 变更所 reset，必须正常推进至 1.0！
    const latestKbHandler = mockKeyboardHandlers[mockKeyboardHandlers.length - 1];
    act(() => {
      latestKbHandler.onStart?.({ height: 280, progress: 1, duration: 250, target: 0 });
      kbAnimHeight.value = -140;
      latestKbHandler.onMove?.({ height: 140, progress: 0.5 });
    });
    expect(sharedEditProgressSV.value).toBeCloseTo(0.5, 2);

    await act(async () => {
      kbAnimHeight.value = -280;
      latestKbHandler.onMove?.({ height: 280, progress: 1 });
      latestKbHandler.onEnd?.({ height: 280, progress: 1 });
    });
    expect(sharedEditProgressSV.value).toBe(1);

    await act(async () => {
      tree.unmount();
    });
  });

  test('弹/收键盘（地址栏编辑 / 网页输入框 / 聊天输入）全程保持 WebView 视口高度、mount 实例与无关提示条不变，且底部渐变随 cobrowserChatHiddenSV 平滑淡隐', async () => {
    mockKeyboardHandlers.length = 0;
    const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
      seq: 1,
      layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
    })!;
    mockUseCobrowserTabs.mockReturnValue(makeSingleTabState('conv-kb-layout-stable'));
    const sheetTopY = { value: 442 } as SharedValue<number>;
    const kbAnimHeight = { value: 0 } as SharedValue<number>;
    const sharedEditProgressSV = { value: 0 } as SharedValue<number>;
    const chatHiddenSV = { value: 0 } as SharedValue<number>;
    let hostChatHidden = false;
    let hostComposerFocused = false;

    const renderWith = () => (
      <WorkspaceBody
        layout={layout}
        conversationId="conv-kb-layout-stable"
        workspaceVisible
        onSelectTab={jest.fn()}
        topInset={130}
        bottomInset={220}
        viewportBottomInset={220}
        sheetTopY={sheetTopY}
        sheetTopYMax={hostChatHidden ? 874 : 682}
        settledSheetTopY={442}
        kbAnimHeight={kbAnimHeight}
        hostHeight={874}
        bottomSafeInset={34}
        followKeyboardWhenEditing
        cobrowserChatHidden={hostChatHidden}
        cobrowserChatHiddenSV={chatHiddenSV}
        cobrowserEditProgressSV={sharedEditProgressSV}
        composerFocused={hostComposerFocused}
        onCobrowserInputFocusChange={(st) => {
          hostChatHidden = st.addressEditing || (st.webInputFocused && !st.webInputKeyboardDismissed);
        }}
      />
    );

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(renderWith());
    });

    const readViewportHeight = () => {
      const vp = tree.root.findByProps({ testID: 'cobrowser-web-viewport-shared:t1' });
      const st = flattenStyle(vp.props.style);
      return st.height;
    };
    const readFadeOpacity = () => {
      const fade = tree.root.findByProps({ testID: 'collab-workspace-bottom-fade' });
      return flattenStyle(fade.props.style).opacity;
    };
    const initialWebView = tree.root.findByProps({ testID: 'cobrowser-webview-shared:t1' });
    const initialInsetBottom = (
      mockWebViewPropsByTestId['cobrowser-webview-shared:t1']?.contentInset as
        | { bottom?: number }
        | undefined
    )?.bottom;

    expect(readViewportHeight()).toBe(312);
    expect(readFadeOpacity()).toBe(1);

    // 触发一条与地址栏无关的拦截提示条（例如 Remy 3D 的第三方 scheme 拦截提示），
    // 点击地址栏进入编辑时绝不能清掉该无关提示条导致网页顶部 y 跳变。
    const wvProps = mockWebViewPropsByTestId['cobrowser-webview-shared:t1'];
    const onShouldStart = wvProps.onShouldStartLoadWithRequest as (req: {
      url: string;
      isTopFrame?: boolean;
    }) => boolean;
    await act(async () => {
      onShouldStart({ url: 'weixin://dl/business/?t=1', isTopFrame: true });
    });
    const bannerNode = tree.root.findByProps({ testID: 'cobrowser-notice-banner' });
    await act(async () => {
      bannerNode.props.onLayout?.({ nativeEvent: { layout: { height: 42 } } });
    });
    expect(readViewportHeight()).toBe(270);

    // 1) 展开工具栏 -> 点击地址栏进入编辑 -> 键盘升起/收起全程视口高度锁定 270，无关提示条保留，渐变平滑淡隐
    await act(async () => {
      findPressable(tree, 'collab-tab-pill-cobrowser:shared:t1').props.onPress();
    });
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    expect(hostChatHidden).toBe(true);
    expect(tree.root.findAllByProps({ testID: 'cobrowser-notice-banner' }).length).toBeGreaterThan(
      0,
    );

    chatHiddenSV.value = 0.5;
    kbAnimHeight.value = -150;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(readViewportHeight()).toBe(270);
    expect(readFadeOpacity()).toBeCloseTo(0.5, 2);

    chatHiddenSV.value = 1;
    kbAnimHeight.value = -300;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(readViewportHeight()).toBe(270);
    expect(readFadeOpacity()).toBe(0);
    expect(tree.root.findByProps({ testID: 'cobrowser-webview-shared:t1' })).toBe(initialWebView);
    expect(
      (
        mockWebViewPropsByTestId['cobrowser-webview-shared:t1']?.contentInset as
          | { bottom?: number }
          | undefined
      )?.bottom,
    ).toBe(initialInsetBottom);

    // 取消地址栏编辑 -> 键盘收回 -> 视口保持 270，渐变恢复 1
    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
    });
    chatHiddenSV.value = 0;
    kbAnimHeight.value = 0;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(readViewportHeight()).toBe(270);
    expect(readFadeOpacity()).toBe(1);

    // 2) 聊天输入栏获焦弹键盘 -> 视口保持 270，绝不塌缩为 0
    hostComposerFocused = true;
    kbAnimHeight.value = -300;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(readViewportHeight()).toBe(270);
    expect(tree.root.findByProps({ testID: 'cobrowser-webview-shared:t1' })).toBe(initialWebView);

    hostComposerFocused = false;
    kbAnimHeight.value = 0;
    await act(async () => {
      tree.update(renderWith());
    });
    expect(readViewportHeight()).toBe(270);

    // 3) 网页输入框曾获焦并收起键盘（focused=true, keyboardDismissed=true）后，再点地址栏编辑并取消：
    //    地址栏触发的 keyboardWillShow/keyboardDidShow 绝不能误把 webInputKeyboardDismissed 清回 false，
    //    否则点 X 取消地址栏时聊天区会被陈旧 webInputFocused 锁死隐藏 260ms！
    let latestFocusReport: {
      addressEditing: boolean;
      webInputFocused: boolean;
      webInputKeyboardDismissed: boolean;
      crossOriginIframe: boolean;
    } | null = null;
    const renderWithReport = () => (
      <WorkspaceBody
        layout={layout}
        conversationId="conv-kb-layout-stable"
        workspaceVisible
        onSelectTab={jest.fn()}
        topInset={130}
        bottomInset={220}
        viewportBottomInset={220}
        sheetTopY={sheetTopY}
        sheetTopYMax={hostChatHidden ? 874 : 682}
        settledSheetTopY={442}
        kbAnimHeight={kbAnimHeight}
        hostHeight={874}
        bottomSafeInset={34}
        followKeyboardWhenEditing
        cobrowserChatHidden={hostChatHidden}
        cobrowserChatHiddenSV={chatHiddenSV}
        cobrowserEditProgressSV={sharedEditProgressSV}
        composerFocused={hostComposerFocused}
        onCobrowserInputFocusChange={(st) => {
          latestFocusReport = st;
          hostChatHidden = st.addressEditing || (st.webInputFocused && !st.webInputKeyboardDismissed);
        }}
      />
    );
    await act(async () => {
      tree.update(renderWithReport());
    });
    const kbListenersLocal: Record<string, Array<() => void>> = {};
    const addListenerSpy = jest
      .spyOn(Keyboard, 'addListener')
      .mockImplementation(((ev: string, cb: () => void) => {
        kbListenersLocal[ev] = kbListenersLocal[ev] || [];
        kbListenersLocal[ev].push(cb);
        return { remove: jest.fn() };
      }) as never);
    // 重新触发 onLoadEnd 注入探针并模拟网页 programmatic autofocus（focused=true, keyboardDismissed=true）
    await act(async () => {
      tree.update(renderWithReport());
      (
        mockWebViewPropsByTestId['cobrowser-webview-shared:t1']?.onLoadEnd as
          | ((e: unknown) => void)
          | undefined
      )?.({ nativeEvent: { url: 'https://apple.example.com/sign-in' } });
    });
    const focusScriptLocal = [...mockInjectedScripts]
      .reverse()
      .find((s) => s.includes(COBROWSER_INPUT_FOCUS_MESSAGE_TYPE));
    const activeTokenLocal = /var NEXT_TOKEN = '([^']+)'/.exec(focusScriptLocal || '')?.[1] || '';
    expect(activeTokenLocal).toBeTruthy();
    await act(async () => {
      (
        mockWebViewPropsByTestId['cobrowser-webview-shared:t1']?.onMessage as
          | ((e: unknown) => void)
          | undefined
      )?.({
        nativeEvent: {
          url: 'https://apple.example.com/sign-in',
          data: JSON.stringify({
            type: COBROWSER_INPUT_FOCUS_MESSAGE_TYPE,
            token: activeTokenLocal,
            isTopFrame: true,
            frameOrigin: 'https://apple.example.com',
            focused: true,
            crossOriginIframe: false,
            programmatic: true,
          }),
        },
      });
    });
    expect(latestFocusReport).toEqual({
      addressEditing: false,
      webInputFocused: true,
      webInputKeyboardDismissed: true,
      crossOriginIframe: false,
    });
    // 点击地址栏进入编辑并触发 keyboardWillShow/keyboardDidShow -> webInputKeyboardDismissed 必须保持 true
    await act(async () => {
      findPressable(tree, 'cobrowser-address-bar').props.onPress();
    });
    await act(async () => {
      for (const fn of kbListenersLocal.keyboardWillShow || []) fn();
      for (const fn of kbListenersLocal.keyboardDidShow || []) fn();
    });
    expect(latestFocusReport).toEqual({
      addressEditing: true,
      webInputFocused: true,
      webInputKeyboardDismissed: true,
      crossOriginIframe: false,
    });
    // 取消地址栏 -> 立刻退出隐藏态，绝不残留 webInputFocused 锁定隐藏
    await act(async () => {
      findPressable(tree, 'cobrowser-address-cancel-btn').props.onPress();
    });
    expect(latestFocusReport).toEqual({
      addressEditing: false,
      webInputFocused: true,
      webInputKeyboardDismissed: true,
      crossOriginIframe: false,
    });
    expect(hostChatHidden).toBe(false);
    addListenerSpy.mockRestore();

    await act(async () => {
      tree.unmount();
    });
  });
});
