/**
 * CoBrowser 网页内可编辑输入焦点探测与「隐藏聊天区」纯逻辑模块。
 *
 * 设计与安全边界：
 *  1. 严格区分真实输入控件与普通网页点击：
 *     - 仅 `<textarea>`、非只读/非禁用的文本键盘类 `<input>`（排除 button/submit/reset/checkbox/radio/file/image/hidden/range/color）
 *       以及 `contenteditable`（含 Shadow DOM 与同源 `<iframe>`）才触发 `focused: true`；
 *     - 普通 `<div>` / `<a>` / `<button>` / 复选框点击绝不误触发隐藏聊天区。
 *  2. 跨域 `<iframe>` 诚实限制：
 *     - 受浏览器同源策略（SOP）限制，注入脚本无法读取跨域 iframe 内部 DOM 或 `contentDocument.activeElement`；
 *     - 探测到 `document.activeElement` 为不可访问的跨域 `<iframe>` 时，仅上报 `focused: false, crossOriginIframe: true`（普通点击视频/地图不误隐藏）；
 *     - 宿主仅在「`crossOriginIframe === true` 且系统键盘确实弹出且聊天 composer 未聚焦」时才联动隐藏聊天区，键盘收起后立即恢复。
 *  3. 隐私与文档世代绑定：
 *     - 绝不读取或上报输入框内容、placeholder、name、id、query 或 hash；
 *     - 每条消息绑定宿主签发的 `probeToken` 与 `isTopFrame === true` + `http(s)` origin 校验，切页/切会话/切账号的旧消息一律丢弃。
 *  4. 焦点切换与中文 IME 防抖：
 *     - `focusout` / `window.blur` 使用 100ms 微防抖，表单内从输入框 A 切换到输入框 B 或 IME 组合态切换时不闪烁恢复；
 *     - `visibilitychange`（隐藏）与 `pagehide` 立即清零，防止后台残留隐藏态。
 */

export const COBROWSER_INPUT_FOCUS_TOKEN_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export const COBROWSER_INPUT_FOCUS_MESSAGE_TYPE = 'flops_cobrowser_input_focus';

/** `focusout` 切换相邻输入框（如账号→密码）与键盘切换的短防抖（ms）。 */
export const COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS = 100;

/** 键盘异常关闭（如 Android 返回键收键盘但 WebView DOM 未触发 blur）后的恢复宽限（ms），避开 IME/表情键盘切换瞬间。 */
export const COBROWSER_KEYBOARD_HIDE_RECOVERY_MS = 260;

export type CobrowserInputFocusMessage = {
  focused: boolean;
  crossOriginIframe: boolean;
};

export type CobrowserChatVisibilityInput = {
  collabActive: boolean;
  isCobrowserMode: boolean;
  addressEditing: boolean;
  webInputFocused: boolean;
  crossOriginIframeActive?: boolean;
  keyboardVisible?: boolean;
  composerFocused?: boolean;
};

/**
 * 统一裁决是否应隐藏聊天区（竖屏底部聊天抽屉 + composer，横屏右侧聊天栏 + 分隔线 + composer）。
 * 竖屏与横屏统一遵循同一规则，不排除横屏。
 */
export function resolveCobrowserShouldHideChat(input: CobrowserChatVisibilityInput): boolean {
  if (!input.collabActive || !input.isCobrowserMode) return false;
  if (input.addressEditing) return true;
  if (input.webInputFocused) return true;
  if (input.crossOriginIframeActive && input.keyboardVisible && !input.composerFocused) {
    return true;
  }
  return false;
}

/**
 * 严格校验并解析来自 WebView 的网页输入焦点消息。
 * 拒绝伪造类型、过期 token、非顶层 frame 或 origin 不匹配的旧文档消息。
 */
export function parseCobrowserInputFocusMessage(
  raw: unknown,
  opts: {
    expectedToken: string;
    expectedUrl?: string | null;
  },
): CobrowserInputFocusMessage | null {
  if (!opts.expectedToken || !COBROWSER_INPUT_FOCUS_TOKEN_RE.test(opts.expectedToken)) {
    return null;
  }
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    if (raw.length > 2048 || !raw.includes(COBROWSER_INPUT_FOCUS_MESSAGE_TYPE)) return null;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    parsed = raw as Record<string, unknown>;
  }
  if (!parsed) return null;
  if (parsed.type !== COBROWSER_INPUT_FOCUS_MESSAGE_TYPE) return null;
  if (parsed.isTopFrame !== true) return null;
  if (typeof parsed.token !== 'string' || parsed.token !== opts.expectedToken) return null;
  if (typeof parsed.focused !== 'boolean') return null;

  const frameOrigin = typeof parsed.frameOrigin === 'string' ? parsed.frameOrigin.trim() : '';
  if (!/^https?:\/\/[^/\s]+$/i.test(frameOrigin)) return null;

  if (opts.expectedUrl) {
    try {
      const expectedOrigin = new URL(opts.expectedUrl).origin.toLowerCase();
      if (expectedOrigin !== frameOrigin.toLowerCase()) return null;
    } catch {
      return null;
    }
  }

  return {
    focused: parsed.focused,
    crossOriginIframe: parsed.crossOriginIframe === true,
  };
}

/**
 * 生成只读网页输入焦点探测脚本，绑定到特定文档世代 `probeToken`：
 * - 覆盖 `<input>`（文本键盘类型）、`<textarea>`、`contenteditable`、开放 Shadow DOM 与同源 `<iframe>`；
 * - 遇到跨域 `<iframe>` 不抛错、不虚报 `focused: true`，如实上报 `crossOriginIframe: true`；
 * - 不修改网站 DOM，不劫持键盘或阻止默认事件，不读取任何用户输入值。
 */
export function buildCobrowserInputFocusProbeJs(probeToken: string): string {
  const safeToken = COBROWSER_INPUT_FOCUS_TOKEN_RE.test(probeToken) ? probeToken : 'invalid';
  return `(function(){
  try {
    if (window.top !== window.self) return;
    if (!window.ReactNativeWebView || typeof window.ReactNativeWebView.postMessage !== 'function') return;
    var NEXT_TOKEN = '${safeToken}';
    var PROBE_SYM = typeof Symbol === 'function' ? Symbol.for('flops.cobrowser.inputFocusProbe') : null;
    if (PROBE_SYM && document && document[PROBE_SYM] && typeof document[PROBE_SYM].updateToken === 'function') {
      document[PROBE_SYM].updateToken(NEXT_TOKEN);
      return;
    }
    var NON_TEXT_INPUT_TYPES = {
      button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1,
      file: 1, image: 1, hidden: 1, range: 1, color: 1
    };
    var activeToken = NEXT_TOKEN;
    var boundHref = String(window.location && window.location.href || '');
    var lastSentKey = '';
    var blurTimer = null;
    var attachedDocs = typeof WeakSet === 'function' ? new WeakSet() : null;

    function isEditableElement(el) {
      if (!el || el.nodeType !== 1) return false;
      var tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA') {
        return !el.disabled && !el.readOnly;
      }
      if (tag === 'INPUT') {
        if (el.disabled || el.readOnly) return false;
        var rawType = (el.getAttribute && el.getAttribute('type')) || el.type || 'text';
        var normType = String(rawType).trim().toLowerCase() || 'text';
        return !NON_TEXT_INPUT_TYPES[normType];
      }
      if (el.isContentEditable === true) return true;
      if (el.getAttribute) {
        var ce = el.getAttribute('contenteditable');
        if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
      }
      return false;
    }

    function attachSameOriginDoc(doc) {
      if (!doc || (attachedDocs && attachedDocs.has(doc))) return;
      try {
        if (attachedDocs) attachedDocs.add(doc);
        doc.addEventListener('focusin', onFocusIn, true);
        doc.addEventListener('focusout', onFocusOut, true);
      } catch (e) {}
    }

    function inspectFocusState() {
      var curDoc = document;
      var depth = 0;
      while (curDoc && depth < 8) {
        depth++;
        var active = curDoc.activeElement;
        while (active && active.shadowRoot && active.shadowRoot.activeElement && depth < 16) {
          depth++;
          active = active.shadowRoot.activeElement;
        }
        if (!active || active === curDoc.body || active === curDoc.documentElement) {
          return { focused: false, crossOriginIframe: false };
        }
        var tag = String(active.tagName || '').toUpperCase();
        if (tag === 'IFRAME') {
          try {
            var childDoc = active.contentDocument;
            if (!childDoc) {
              return { focused: false, crossOriginIframe: true };
            }
            attachSameOriginDoc(childDoc);
            curDoc = childDoc;
            continue;
          } catch (e) {
            return { focused: false, crossOriginIframe: true };
          }
        }
        return { focused: isEditableElement(active), crossOriginIframe: false };
      }
      return { focused: false, crossOriginIframe: false };
    }

    function postState(state, force) {
      try {
        if (window.top !== window.self) return;
        var currentHref = String(window.location && window.location.href || '');
        if (boundHref && currentHref && currentHref !== boundHref) return;
        var origin = String(window.location && window.location.origin || '');
        if (!/^https?:\\/\\//i.test(origin)) return;
        var key = activeToken + '|' + (state.focused ? '1' : '0') + '|' + (state.crossOriginIframe ? '1' : '0');
        if (!force && key === lastSentKey) return;
        lastSentKey = key;
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: '${COBROWSER_INPUT_FOCUS_MESSAGE_TYPE}',
          token: activeToken,
          isTopFrame: true,
          frameOrigin: origin,
          focused: !!state.focused,
          crossOriginIframe: !!state.crossOriginIframe
        }));
      } catch (e) {}
    }

    function onFocusIn() {
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      postState(inspectFocusState(), false);
    }

    function onFocusOut() {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(function() {
        blurTimer = null;
        postState(inspectFocusState(), false);
      }, ${COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS});
    }

    function onWindowBlur() {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(function() {
        blurTimer = null;
        var st = inspectFocusState();
        // 若焦点击入同源/跨域 iframe，window.blur 会触发，此时保留 inspectFocusState 真实结果；否则复位为 false
        if (st.crossOriginIframe || st.focused) {
          postState(st, false);
        } else {
          postState({ focused: false, crossOriginIframe: false }, false);
        }
      }, ${COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS});
    }

    function onHide() {
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      postState({ focused: false, crossOriginIframe: false }, false);
    }

    function updateToken(nextToken) {
      activeToken = nextToken;
      boundHref = String(window.location && window.location.href || '');
      lastSentKey = '';
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      postState(inspectFocusState(), true);
    }

    if (PROBE_SYM && document) {
      try { document[PROBE_SYM] = { updateToken: updateToken, inspect: inspectFocusState }; } catch (e) {}
    }

    attachSameOriginDoc(document);
    if (window.addEventListener) {
      window.addEventListener('blur', onWindowBlur, true);
      window.addEventListener('pagehide', onHide, true);
    }
    if (document.addEventListener) {
      document.addEventListener('visibilitychange', function() {
        if (document.hidden) onHide();
      }, true);
    }
    postState(inspectFocusState(), true);
  } catch (e) {}
})();true;`;
}
