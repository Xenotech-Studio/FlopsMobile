/**
 * CoBrowser 网页内可编辑输入焦点探测与「隐藏聊天区」统一状态机模块。
 *
 * 设计与安全边界：
 *  1. 严格区分真实输入控件与普通网页点击：
 *     - 仅 `<textarea>`、非只读/非禁用的文本键盘类 `<input>`（排除 button/submit/reset/checkbox/radio/file/image/hidden/range/color）
 *       以及 `contenteditable`（含开放 Shadow DOM 与同源 `<iframe>`）才触发 `focused: true`；
 *     - 普通 `<div>` / `<a>` / `<button>` / 复选框点击绝不误触发隐藏聊天区。
 *  2. 统一 DOM 焦点 + 系统键盘 + 聊天 composer 焦点模型（解决「键盘关闭后 DOM 仍 focus，再点同一输入框不发 focus 事件」的真实缺口）：
 *     - 宿主分别保留真实 DOM 焦点（`domEditableFocused`）与「软键盘已关闭挂起态」（`keyboardDismissedWhileWebFocused`），
 *       系统键盘收起时绝不粗暴抹掉 `domEditableFocused`；
 *     - 软键盘关闭（越过 260ms 输入法切换宽限）时，进入挂起态并恢复聊天区；
 *     - 用户再次点击同一个仍持有焦点的输入框时，即便浏览器不触发新的 `focus`/`focusin` 事件，
 *       既可通过系统键盘重新弹起信号（`keyboardVisible && !composerFocused`），也可通过探针在已聚焦可编辑元素上的
 *       被动重触信号（`reengage: true`）立即解除挂起态并重新隐藏聊天区；
 *     - 若用户此时改为点击聊天 composer，`composerFocused === true`（来自 FlowDocSlateAdapter 原生 onFocus/onBlur）
 *       优先保护聊天区可见，绝不误隐藏。
 *  3. 跨域 `<iframe>` 诚实限制：
 *     - 受浏览器同源策略（SOP）限制，注入脚本无法读取跨域 iframe 内部 DOM 或 `contentDocument.activeElement`；
 *     - 探测到 `document.activeElement` 为不可访问的跨域 `<iframe>` 时，仅上报 `focused: false, crossOriginIframe: true`（普通点击视频/地图不误隐藏）；
 *     - 宿主仅在「`crossOriginIframe === true` 且系统键盘确实弹出且聊天 composer 未聚焦」时才联动隐藏聊天区，键盘收起后立即恢复，
 *       再次点击该跨域 iframe 输入框令键盘重开时仍可再次隐藏。
 *  4. 隐私与文档世代绑定：
 *     - 绝不读取或上报输入框内容、placeholder、name、id、query 或 hash；
 *     - 每条消息绑定宿主签发的 `probeToken` 与 `isTopFrame === true` + `http(s)` origin 校验，切页/切会话/切账号的旧消息一律丢弃。
 *  5. 焦点切换与中文 IME 防抖：
 *     - `focusout` / `window.blur` 使用 100ms 微防抖，表单内从输入框 A 切换到输入框 B 或 IME 组合态切换时不闪烁恢复；
 *     - `visibilitychange`（隐藏）与 `pagehide` 立即清零，防止后台残留隐藏态。
 */

export const COBROWSER_INPUT_FOCUS_TOKEN_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export const COBROWSER_INPUT_FOCUS_MESSAGE_TYPE = 'flops_cobrowser_input_focus';

/** `focusout` 切换相邻输入框（如账号→密码）与键盘切换的短防抖（ms）。 */
export const COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS = 100;

/** 键盘异常关闭（如 Android 返回键或系统「收起键盘」按钮）后的恢复宽限（ms），避开中英文/表情键盘切换瞬间。 */
export const COBROWSER_KEYBOARD_HIDE_RECOVERY_MS = 260;

export type CobrowserInputFocusMessage = {
  focused: boolean;
  crossOriginIframe: boolean;
  /** 用户再次点按已持有 DOM 焦点的可编辑元素（浏览器不会重复派发 focusin）时触发的轻量重激活信号。 */
  reengage: boolean;
  /** 无用户手势的程序化自动聚焦（如登录页 autofocus / setTimeout(el.focus)）：iOS WKWebView 不会弹键盘，宿主不得凭空隐藏聊天区。 */
  programmatic?: boolean;
};

export type CobrowserChatVisibilityInput = {
  collabActive: boolean;
  isCobrowserMode: boolean;
  addressEditing: boolean;
  /** 网页内是否存在真实可编辑 DOM 焦点（键盘收起但 DOM 未失焦时仍保持 true）。 */
  webInputFocused: boolean;
  /** 软键盘在网页聚焦态下已明确收起（超过切换宽限）：为 true 时临时恢复聊天区，待键盘重开或 DOM 重触再恢复隐藏。 */
  webInputKeyboardDismissed?: boolean;
  crossOriginIframeActive?: boolean;
  keyboardVisible?: boolean;
  /** 聊天 composer 当前是否持有真实原生焦点（来自 FlowDocSlateAdapter onFocus/onBlur）。 */
  composerFocused?: boolean;
};

/**
 * 统一裁决是否应隐藏聊天区（竖屏底部聊天抽屉 + composer，横屏右侧聊天栏 + 分隔线 + composer）。
 * - 竖屏与横屏统一遵循同一规则，不排除横屏；
 * - 聊天 composer 真实聚焦时始终优先保持聊天区可见，防止用户向隐藏的输入框打字；
 * - 网页 DOM 仍聚焦但软键盘已被用户收起时临时恢复聊天区，待键盘重开或重新点击同一输入框时自动再隐藏。
 */
export function resolveCobrowserShouldHideChat(input: CobrowserChatVisibilityInput): boolean {
  if (!input.collabActive || !input.isCobrowserMode) return false;
  if (input.composerFocused) return false;
  if (input.addressEditing) return true;
  if (input.webInputFocused) {
    if (input.webInputKeyboardDismissed && !input.keyboardVisible) {
      return false;
    }
    return true;
  }
  if (input.crossOriginIframeActive && input.keyboardVisible) {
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

  const result: CobrowserInputFocusMessage = {
    focused: parsed.focused,
    crossOriginIframe: parsed.crossOriginIframe === true,
    reengage: parsed.reengage === true,
  };
  if (parsed.programmatic === true) {
    result.programmatic = true;
  }
  return result;
}

/**
 * 生成只读网页输入焦点探测脚本，绑定到特定文档世代 `probeToken`：
 * - 覆盖 `<input>`（文本键盘类型）、`<textarea>`、`contenteditable`、开放 Shadow DOM 与同源 `<iframe>`；
 * - 额外监听已聚焦可编辑元素上的被动 `pointerdown`/`touchstart`/`click`，当键盘收起但 DOM 未 blur、
 *   用户再次点击同一输入框（浏览器不再派发 `focusin`）时，上报轻量 `reengage: true` 信号；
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
    var boundOrigin = String(window.location && window.location.origin || '');
    var lastSentKey = '';
    var lastFocusedEl = null;
    var lastReengageAt = 0;
    var lastUserGestureAt = 0;
    var blurTimer = null;
    var attachedDocs = typeof WeakSet === 'function' ? new WeakSet() : null;
    var attachedIframes = typeof WeakSet === 'function' ? new WeakSet() : null;
    var observedRoots = typeof WeakSet === 'function' ? new WeakSet() : null;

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

    function isNodeInside(target, container) {
      if (!target || !container) return false;
      if (target === container) return true;
      if (typeof container.contains === 'function') {
        try {
          if (container.contains(target)) return true;
        } catch (e) {}
      }
      var cur = target;
      var steps = 0;
      while (cur && steps < 24) {
        steps++;
        if (cur === container) return true;
        cur = cur.parentNode || (cur.host ? cur.host : null);
      }
      return false;
    }

    function markUserGesture() {
      lastUserGestureAt = Date.now();
    }

    function isProgrammaticFocus(fromPassiveScan) {
      if (Date.now() - lastUserGestureAt < 1200) return false;
      if (fromPassiveScan) return true;
      // 在真实移动端触摸浏览器（iOS WKWebView / Android WebView）中，任何由用户点击或按键触发的聚焦
      // 必先经过 touchstart/pointerdown/mousedown/keydown；无用户手势的脚本 el.focus()/autofocus
      // 在 iOS WKWebView 下不会弹软件键盘，标记 programmatic=true 避免凭空隐藏底部聊天区与标签胶囊。
      try {
        var isTouchEnv =
          'ontouchstart' in window ||
          (typeof navigator !== 'undefined' && Number(navigator.maxTouchPoints) > 0);
        if (isTouchEnv) return true;
        if (typeof navigator !== 'undefined' && navigator.userActivation) {
          return !navigator.userActivation.isActive;
        }
      } catch (e) {}
      return false;
    }

    function attachSameOriginDoc(doc) {
      if (!doc || (attachedDocs && attachedDocs.has(doc))) return;
      try {
        if (attachedDocs) attachedDocs.add(doc);
        doc.addEventListener('focusin', onFocusIn, true);
        doc.addEventListener('focusout', onFocusOut, true);
        doc.addEventListener('pointerdown', onActiveTap, { capture: true, passive: true });
        doc.addEventListener('touchstart', onActiveTap, { capture: true, passive: true });
        doc.addEventListener('mousedown', markUserGesture, { capture: true, passive: true });
        doc.addEventListener('keydown', markUserGesture, { capture: true, passive: true });
        doc.addEventListener('click', onActiveTap, { capture: true, passive: true });
      } catch (e) {
        try {
          doc.addEventListener('focusin', onFocusIn, true);
          doc.addEventListener('focusout', onFocusOut, true);
          doc.addEventListener('click', onActiveTap, true);
        } catch (e2) {}
      }
      scanAndAttachIframes(doc, 0);
      observeDocForIframes(doc);
    }

    function attachIframeNode(iframe, depth) {
      if (!iframe || depth > 4) return false;
      var newlyAttached = false;
      try {
        if (!attachedIframes || !attachedIframes.has(iframe)) {
          newlyAttached = true;
          if (attachedIframes) attachedIframes.add(iframe);
          if (typeof iframe.addEventListener === 'function') {
            iframe.addEventListener('load', function() {
              try {
                var loadedDoc = iframe.contentDocument;
                if (loadedDoc) {
                  attachSameOriginDoc(loadedDoc);
                  postState(inspectFocusState(), false, false, true);
                }
              } catch (e) {}
            }, true);
          }
        }
        var childDoc = iframe.contentDocument;
        if (childDoc) {
          attachSameOriginDoc(childDoc);
          if (newlyAttached && document.activeElement === iframe) {
            var cur = inspectFocusState();
            if (cur.focused || cur.crossOriginIframe) {
              postState(cur, false, false, true);
            }
          }
        }
      } catch (e) {}
      return newlyAttached;
    }

    function scanAndAttachIframes(doc, depth) {
      if (!doc || depth > 4 || typeof doc.querySelectorAll !== 'function') return;
      try {
        var frames = doc.querySelectorAll('iframe');
        if (!frames || !frames.length) return;
        for (var i = 0; i < frames.length; i++) {
          attachIframeNode(frames[i], depth + 1);
        }
      } catch (e) {}
    }

    function observeDocForIframes(doc) {
      if (!doc || typeof MutationObserver !== 'function') return;
      var root = doc.documentElement || doc.body;
      if (!root || (observedRoots && observedRoots.has(root))) return;
      try {
        if (observedRoots) observedRoots.add(root);
        // 使用浏览器原生 O(1) 实时 HTMLCollection 跟踪文档内 iframe 列表：
        // - 无 iframe 的动态 SPA 变更仅做一次 liveFrames.length === 0 整数判断（零子树 querySelectorAll 遍历）；
        // - 动态插入包装容器 <div><iframe></div> 时零延迟即时绑定，确保 <250ms 首焦不漏检。
        var liveFrames =
          typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('iframe') : null;
        var iframeScanTimer = null;
        var scheduleIframeScan = function() {
          if (iframeScanTimer) return;
          iframeScanTimer = setTimeout(function() {
            iframeScanTimer = null;
            scanAndAttachIframes(doc, 0);
          }, 50);
        };
        var mo = new MutationObserver(function(mutations) {
          if (liveFrames) {
            var count = liveFrames.length;
            if (count === 0) return;
            if (count <= 12) {
              for (var k = 0; k < count; k++) {
                var frame = liveFrames[k];
                if (!attachedIframes || !attachedIframes.has(frame)) {
                  attachIframeNode(frame, 1);
                }
              }
              return;
            }
            scheduleIframeScan();
            return;
          }
          var needsSubtreeScan = false;
          for (var i = 0; i < mutations.length; i++) {
            var added = mutations[i] && mutations[i].addedNodes;
            if (!added || !added.length) continue;
            for (var j = 0; j < added.length; j++) {
              var node = added[j];
              if (!node || node.nodeType !== 1) continue;
              if (String(node.tagName || '').toUpperCase() === 'IFRAME') {
                attachIframeNode(node, 1);
              } else if (!needsSubtreeScan && node.firstElementChild) {
                needsSubtreeScan = true;
              }
            }
          }
          if (needsSubtreeScan) {
            scheduleIframeScan();
          }
        });
        mo.observe(root, { childList: true, subtree: true });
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
          return { focused: false, crossOriginIframe: false, activeEl: null };
        }
        var tag = String(active.tagName || '').toUpperCase();
        if (tag === 'IFRAME') {
          try {
            var childDoc = active.contentDocument;
            if (!childDoc) {
              return { focused: false, crossOriginIframe: true, activeEl: active };
            }
            attachSameOriginDoc(childDoc);
            curDoc = childDoc;
            continue;
          } catch (e) {
            return { focused: false, crossOriginIframe: true, activeEl: active };
          }
        }
        var editable = isEditableElement(active);
        return { focused: editable, crossOriginIframe: false, activeEl: editable ? active : null };
      }
      return { focused: false, crossOriginIframe: false, activeEl: null };
    }

    function postState(state, force, reengage, fromPassiveScan) {
      try {
        if (window.top !== window.self) return;
        var origin = String(window.location && window.location.origin || '');
        if (!/^https?:\\/\\//i.test(origin)) return;
        if (boundOrigin && origin !== boundOrigin) return;
        var isReengage = !!reengage && !!state.focused;
        var isProgrammatic = !!state.focused && !isReengage && isProgrammaticFocus(!!fromPassiveScan);
        var nextEl = state.focused ? (state.activeEl || null) : null;
        var changedEl = !!(state.focused && nextEl && nextEl !== lastFocusedEl);
        var key = activeToken + '|' + (state.focused ? '1' : '0') + '|' + (state.crossOriginIframe ? '1' : '0') + '|' + (isProgrammatic ? '1' : '0');
        if (!force && !isReengage && !changedEl && key === lastSentKey) return;
        lastSentKey = key;
        lastFocusedEl = nextEl;
        var msg = {
          type: '${COBROWSER_INPUT_FOCUS_MESSAGE_TYPE}',
          token: activeToken,
          isTopFrame: true,
          frameOrigin: origin,
          focused: !!state.focused,
          crossOriginIframe: !!state.crossOriginIframe,
          reengage: isReengage
        };
        if (isProgrammatic) msg.programmatic = true;
        window.ReactNativeWebView.postMessage(JSON.stringify(msg));
      } catch (e) {}
    }

    function onFocusIn() {
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      var st = inspectFocusState();
      if (st.focused && !isProgrammaticFocus(false)) lastReengageAt = Date.now();
      postState(st, false, false, false);
    }

    function onActiveTap(ev) {
      try {
        lastUserGestureAt = Date.now();
        var st = inspectFocusState();
        if (!st.focused || !st.activeEl) return;
        var matched = false;
        var path = ev && typeof ev.composedPath === 'function' ? ev.composedPath() : null;
        if (path && path.length > 0) {
          for (var pi = 0; pi < path.length; pi++) {
            if (isNodeInside(path[pi], st.activeEl)) { matched = true; break; }
          }
        } else {
          var target = ev && ev.target ? ev.target : null;
          matched = !target || isNodeInside(target, st.activeEl);
        }
        if (!matched) return;
        var now = Date.now();
        if (now - lastReengageAt < 120) return;
        lastReengageAt = now;
        if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
        postState(st, true, true, false);
      } catch (e) {}
    }

    function onFocusOut() {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(function() {
        blurTimer = null;
        postState(inspectFocusState(), false, false);
      }, ${COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS});
    }

    function onWindowBlur() {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(function() {
        blurTimer = null;
        var st = inspectFocusState();
        if (st.crossOriginIframe || st.focused) {
          postState(st, false, false);
        } else {
          postState({ focused: false, crossOriginIframe: false }, false, false);
        }
      }, ${COBROWSER_WEB_INPUT_BLUR_DEBOUNCE_MS});
    }

    function onHide() {
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      postState({ focused: false, crossOriginIframe: false }, false, false);
    }

    function updateToken(nextToken) {
      activeToken = nextToken;
      boundOrigin = String(window.location && window.location.origin || '');
      lastSentKey = '';
      lastFocusedEl = null;
      lastReengageAt = 0;
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
      scanAndAttachIframes(document, 0);
      postState(inspectFocusState(), true, false, true);
    }

    function recheck(expectedToken) {
      if (expectedToken && expectedToken !== activeToken) return;
      scanAndAttachIframes(document, 0);
      var st = inspectFocusState();
      if (st.focused || st.crossOriginIframe) {
        // recheck 仅在系统键盘已经弹出时由宿主主动发起，不应再按无手势自动聚焦挂起
        lastUserGestureAt = Date.now();
        postState(st, true, false, false);
      }
    }

    if (PROBE_SYM && document) {
      try { document[PROBE_SYM] = { updateToken: updateToken, inspect: inspectFocusState, recheck: recheck }; } catch (e) {}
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
    postState(inspectFocusState(), true, false, true);
  } catch (e) {}
})();true;`;
}

/**
 * 在系统键盘弹出而宿主尚未收到网页焦点消息（例如跨域 iframe / 动态加载同源认证 iframe）时，
 * 通知已绑定的文档焦点探针立即重检 `document.activeElement` 并上报真实焦点/跨域 iframe 状态。
 */
export function buildCobrowserInputFocusRecheckJs(probeToken: string): string {
  const safeToken = COBROWSER_INPUT_FOCUS_TOKEN_RE.test(probeToken) ? probeToken : 'invalid';
  return `(function(){
  try {
    if (window.top !== window.self) return;
    var PROBE_SYM = typeof Symbol === 'function' ? Symbol.for('flops.cobrowser.inputFocusProbe') : null;
    if (PROBE_SYM && document && document[PROBE_SYM] && typeof document[PROBE_SYM].recheck === 'function') {
      document[PROBE_SYM].recheck('${safeToken}');
    }
  } catch (e) {}
})();true;`;
}
