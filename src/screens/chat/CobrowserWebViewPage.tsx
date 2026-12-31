/**
 * CobrowserWebViewPage & CobrowserStatusPage —— 对话分屏上区的 CoBrowser 应用内浏览器页。
 *
 * 产品与安全约束：
 *  1. 每个已授权的真实 CoBrowser 标签页对应一个独立 CobrowserWebViewPage（在 WorkspaceBody
 *     底部走马灯中各自占一个点点），直接在上区内置 WebView 加载网页，不跳系统 Safari/Chrome，
 *     也不保留多余列表壳；
 *  2. 严格本地隔离：WebView 仅加载 http(s) 网页，使用手机本地独立 Cookie / 登录态，
 *     `sharedCookiesEnabled={false}`、绝不附加 Flops Bearer token 或复用桌面端 Cookie；
 *  3. 严禁干扰远端：地址栏跳转、前进/后退、刷新、弹窗页内打开均纯留在手机本机，
 *     绝不写回桌面端或 Agent 的当前标签状态，也不凭空制造服务端共享标签；
 *  4. 安全白名单与真实库导航接管边界（实查 `react-native-webview@13.16.1` JS 与两端原生代码）：
 *     - **必须传 `originWhitelist={['*']}`**：实查 `WebViewShared.js` 的 `createOnShouldStartLoadWithRequest`，
 *       当 `originWhitelist` 仅含 `http(s)` 时，任何非 `http(s)` URL（如 `mailto:` / `tel:` / `flops://` /
 *       `intent://`）会先被库自身判为不匹配并直接调用 `Linking.canOpenURL` → `Linking.openURL` 外跳系统应用，
 *       应用层 `onShouldStartLoadWithRequest` 根本收不到回调！设为 `['*']` 后库跳过 `Linking` 外跳路径，
 *       将所有进入 `onShouldStartLoadWithRequest` 的导航统一交由本组件的 `decideWebViewNavigation` 严格拦截；
 *     - **真实原生局限（不夸大覆盖面）**：
 *       1) Android `RNCWebViewClient.shouldOverrideUrlLoading` 等待 JS 回调有 250ms 锁超时
 *          （`SHOULD_OVERRIDE_URL_LOADING_TIMEOUT = 250`），若 JS 线程阻塞超时原生会默认放行（fail-open），
 *          故本回调保持极轻 O(1) 同步判定并叠加 `allowFileAccess*={false}` 等原生 WebSettings 纵深防护；
 *       2) 两端 `onShouldStartLoadWithRequest` 仅覆盖导航请求（iOS `decidePolicyForNavigationAction`、
 *          Android `shouldOverrideUrlLoading`），不覆盖子资源加载（`<img>`/`<script>`/`fetch`/XHR），
 *          且 Android 不透传 `isForMainFrame`（本组件按最严格主框架规则兜底）。
 *     - 对 `internal`、`remote_loopback`、`credentials_embedded` 与
 *       `dangerous` 初始地址绝不挂载 `<WebView>`；来源设备离线/缺失/共享的合法 http(s) 共享标签
 *       直接在手机本地 WebView 独立加载。 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  findNodeHandle,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type AppStateStatus,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Reanimated, {
  cancelAnimation,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { WebView, type WebViewNavigation } from 'react-native-webview';
import {
  AnimatedCircleButton,
  isIosLiquidGlassRuntime,
} from '../../components/AnimatedCircleButton';
import { CrossPlatformGlassCapsule } from '../../components/BouncyGlassCard';
import { useAppTheme } from '../../context/ThemeContext';
import { useSearchKeyboardTransition } from '../../hooks/useSearchKeyboardTransition';
import type { AppColors } from '../../theme/appColors';
import { HEADER_CAPSULE_ICON_PRESS_OPACITY } from '../../theme/layout';
import { shadowCircleButtonThemed, shadowMenu, shadowSoft } from '../../theme/shadows';
import {
  buildCobrowserInputFocusProbeJs,
  buildCobrowserInputFocusRecheckJs,
  COBROWSER_KEYBOARD_HIDE_RECOVERY_MS,
  parseCobrowserInputFocusMessage,
} from '../../utils/cobrowserInputFocus';
import {
  canLoadCobrowserTabInWebView,
  cobrowserTabMatchesActionSnapshot,
  type CobrowserDeviceSummary,
  type CobrowserTabItem,
} from '../../utils/cobrowserTabs';
import { COBROWSER_MEMORY_ADVISORY_THRESHOLD } from '../../utils/cobrowserWebViewPool';
import {
  buildCobrowserAndroidBottomSpacerJs,
  buildCobrowserThemeProbeJs,
  doesThemeMessageMatchDocument,
  extractCobrowserPageCanvasSurface,
  extractCobrowserSampledSurface,
  extractHttpOriginAndPath,
  parseStrictCobrowserThemeMessage,
  resolveCobrowserPageCanvasBg,
  resolveCompatibleTopChromeTheme,
  type CobrowserDocumentThemeBinding,
  type CobrowserSampledPageCanvas,
  type CobrowserSampledSurface,
  type CobrowserTopChromeTheme,
} from '../../utils/cobrowserPageTheme';
import {
  COBROWSER_BANNER_CLEARANCE_HEIGHT,
  COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
  COBROWSER_DOCK_INFO_MAX_HEIGHT,
  COBROWSER_DOCK_SHEET_EDIT_GAP,
  COBROWSER_DOCK_TOP_MARGIN,
  COBROWSER_INDICATOR_RESERVE,
  COBROWSER_WORKSPACE_FADE_HEIGHT,
  computeCobrowserBannerVisibility,
  computeCobrowserDockLayout,
  computeCobrowserSideIslandStartOffsets,
  computeCobrowserToolbarMorphTransforms,
  computeCobrowserWebViewScrollBottomInset,
  computeCobrowserWebViewViewportLayout,
  createSheetSnapInFlightGuard,
  resolveCobrowserNavControlMode,
} from '../../utils/cobrowserDockGeometry';
import {
  classifyCobrowserUrl,
  decideWebViewNavigation,
  normalizeAddressBarInput,
  upgradeHttpToHttpsUrl,
} from '../../utils/cobrowserUrl';
import {
  applyCobrowserObscuredBottomInset,
  cancelCobrowserObscuredBottomInset,
  cancelCobrowserReloadNative,
  clearCobrowserObscuredBottomInset,
  cobrowserUrlsMatchIgnoringFragment,
  createOpaqueCobrowserNativeRequestToken,
  createOpaqueCobrowserNativeTargetId,
  getCobrowserNativeReloadCapability,
  isCobrowserObscuredInsetsSupported,
  isPlainGetWebViewSource,
  mayHaveDispatchedNativeReload,
  mayHaveMutatedNativeObscuredInset,
  reloadCobrowserWebViewNative,
  type CobrowserNativeInsetReason,
} from '../../utils/cobrowserNativeInset';

/** 三浮岛展开/收起与左侧单圆钮↔双箭头胶囊形变的自然临界阻尼弹簧（约 270–300ms，起动干脆、收尾顺滑、支持连点动量衔接）。 */
export const COBROWSER_TOOLBAR_SPRING = {
  damping: 26,
  stiffness: 280,
  mass: 0.9,
} as const;
/** 底部展开三浮岛的高度（pt）。 */
const COBROWSER_ISLAND_HEIGHT = 44;
/** 左侧双箭头胶囊展开宽度（pt）。 */
const COBROWSER_NAV_EXPANDED_WIDTH = 86;
/** 根文档滚动超过该位移（pt）即收起展开的底部工具栏。 */
const COBROWSER_WEB_SCROLL_COLLAPSE_THRESHOLD = 8;

/**
 * 交由 `react-native-webview` 的 `originWhitelist`：
 * 必须使用 `['*']`，防止库层 `WebViewShared.createOnShouldStartLoadWithRequest` 在应用回调之前
 * 对非 `http(s)` scheme（如 `mailto:`、`tel:`、`flops://`、`intent://`）调用 `Linking.openURL` 外跳系统应用；
 * 所有真实导航拦截由 `onShouldStartLoadWithRequest`（走 `decideWebViewNavigation` 严格 http(s) 白名单）执行。
 */
export const COBROWSER_WEBVIEW_ORIGIN_WHITELIST: string[] = ['*'];

/**
 * 失焦或收起工作区时尽力暂停顶层文档内的 HTML5 `<video>` / `<audio>` 播放。
 * 诚实边界：`react-native-webview@13.16.1` 在 iOS/Android 均未暴露保活状态下的原生媒体/脚本/网络冻结接口
 * （iOS 仅在 destroyWebView 卸载时调用 pauseAllMediaPlayback，Android onHostPause 为空实现），
 * 因此该脚本仅尽力暂停同源顶层媒体标签，不保证停止跨域 iframe 媒体、WebAudio、JS 计时器或后台网络请求。
 */
const BEST_EFFORT_PAUSE_TOP_MEDIA_JS =
  "(function(){try{document.querySelectorAll('video,audio').forEach(function(m){try{m.pause();}catch(e){}});}catch(e){}})();true;";

export type CobrowserWebViewPageProps = {
  tab: CobrowserTabItem;
  /** 账号隔离键（含 user_id / server_base_url），切换账号时重建 WebView 实例。 */
  accountKey: string;
  /** 当前对话 ID（与 accountKey、tab.key 共同构成严格实例身份，拦截跨会话延迟事件）。 */
  conversationId?: string;
  /** 当前走马灯是否正停在这一页且工作区可见（控制 Android 返回键、失焦媒体尽力暂停与远端跳页同步时机）。 */
  isFocused: boolean;
  /** 所属工作区当前是否对用户可见（收起态为 false：禁止因远端 canonical_url 变化在后台自动重载）。 */
  workspaceVisible?: boolean;
  /** 当前对话已驻留的活跃 WebView 总数（用于内存压力与多标签显式释放提示）。 */
  retainedWebViewCount?: number;
  /** 系统是否触发了 AppState memoryWarning 内存警告。 */
  memoryWarningActive?: boolean;
  /** 用户显式点击「释放其他后台页」的回调（绝不静默淘汰）。 */
  onReleaseBackgroundTabs?: () => void;
  /** 关闭本次内存警告提示条。 */
  onDismissMemoryWarning?: () => void;
  /** 当前账号下桌面设备状态摘要。 */
  deviceSummary: CobrowserDeviceSummary;
  /** 后台静默刷新失败时的非侵入提示。 */
  refreshError?: string | null;
  /** 是否正在后台刷新标签快照。 */
  refreshing?: boolean;
  /** 手动刷新标签列表与设备授权状态。 */
  onRefreshTabs: () => void;
  /** 网页实时标题回调（供底部走马灯胶囊显示当前网页标题）。 */
  onLiveTitleChange?: (tabKey: string, title: string) => void;
  /** 网页顶部背景色相容判定结果回调（供顶部安全区/顶栏渐变与状态栏适配）。 */
  onTopChromeThemeChange?: (tabKey: string, theme: CobrowserTopChromeTheme | null) => void;
  /** 通知外层当前标签是否正处于底部地址栏编辑聚焦态（编辑态下底部走马灯胶囊临时让位，隐藏聊天抽屉/composer 并令地址栏贴紧键盘顶部）。 */
  onAddressEditingChange?: (tabKey: string, editing: boolean) => void;
  /** 通知外层当前网页内可编辑输入控件是否获得焦点（含同源 iframe / Shadow DOM、跨域 iframe 及软键盘收起挂起态），用于隐藏下方/侧边聊天区。 */
  onWebInputFocusChange?: (
    tabKey: string,
    state: { focused: boolean; crossOriginIframe: boolean; keyboardDismissed: boolean },
  ) => void;
  /** 聊天 composer 当前是否持有真实原生焦点：为 true 时不把软键盘重开误判为网页输入重激活。 */
  composerFocused?: boolean;
  /** 进入地址编辑且未启用隐藏聊天区模式时，请求外层复用既有 sheet 机制回落至 peek 腾出真实编辑空间。 */
  onRequestEditingSpace?: () => void;
  /** 实时键盘高度（负数 offset 语义，来自 ChatScreen 的 useReanimatedKeyboardAnimation），用于编辑态地址栏跟键盘顶沿逐帧同步。 */
  kbAnimHeight?: SharedValue<number>;
  /** 宿主容器高度（pt，与 kbAnimHeight 配合计算编辑态地址栏跟随键盘顶沿的坐标）。 */
  hostHeight?: number;
  /** 底部安全区高度（pt，键盘未弹起时与 TodayScreen 搜索框一致保留底部净空）。 */
  bottomSafeInset?: number;
  /** 地址栏编辑态是否直接跟随键盘顶沿（为 true 时不再强制改变用户原本的聊天抽屉档位）。 */
  followKeyboardWhenEditing?: boolean;
  /** 由 WorkspaceBody 将底部临时地址栏与信息面板托管渲染到 bottomFade / TabIndicator 之上（zIndex 6），避免被底部渐变遮挡。 */
  renderDockInHost?: boolean;
  /** 向 WorkspaceBody 同步当前聚焦页的底部临时地址栏 props（收起/失焦/卸载时传 null）。 */
  onBottomDockPropsChange?: (tabKey: string, props: CobrowserBottomDockProps | null) => void;
  /** 再次点击底部当前网站胶囊时递增：用于唤出或收起底部临时地址栏（默认收起）。 */
  toolbarToggleNonce?: number;
  /** 与 TabIndicator 共享的 UI 线程展开/收起进度（0 = 小胶囊，1 = 三浮岛工具栏），消除双组件割裂与帧差。 */
  toolbarProgressSV?: SharedValue<number>;
  /** 与宿主共享的弹簧目标态（0 | 1），避免首帧起动与 effect 重复 cancelAnimation 造成 1-2 帧速度停顿。 */
  toolbarTargetSV?: SharedValue<number>;
  /** 宿主 TabIndicator 测得的当前小胶囊真实宽与相对屏中水平偏置（pt）。 */
  collapsedPillWidthSV?: SharedValue<number>;
  collapsedPillOffsetXSV?: SharedValue<number>;
  /** 宿主小胶囊展示的网页标题文本（用于单一中心胶囊内部丝滑交叉淡出）。 */
  collapsedPillLabel?: string;
  /** 与 ChatScreen 共享的 UI 线程地址编辑键盘同步进度（0 = 浏览态，1 = 键盘上方编辑态），使抽屉隐藏与输入框跟键盘同帧。 */
  editProgressSV?: SharedValue<number>;
  /** 聊天 sheet 视觉顶沿（含键盘位移），供底部临时地址栏 1:1 跟随走马灯并避让键盘。 */
  sheetTopY?: SharedValue<number>;
  /** sheet 最低档顶沿 y，防止首帧哨兵值把底栏推到屏外。 */
  sheetTopYMax?: number;
  /**
   * 聊天抽屉停稳后的视觉顶沿 y（仅驱动 WebView 视口高度与原生 obscuredContentInsets）：
   * 拖拽抽屉与吸附弹簧期间保持不变，待抽屉真正落到最终档位后再一次性同步至准确位置；
   * 底部工具栏、提示条避让等外层 UI 仍由实时 `sheetTopY` 逐帧驱动。
   */
  settledSheetTopY?: number;
  /** 顶部浮动 header 高度（保留左右按钮与标题，其正下方即网页本体）。 */
  topInset: number;
  /** 当前可见区底部占用高度（含 sheet 当前档 + 走马灯指示器，用于阻塞/报错居中及底栏兜底定位）。 */
  viewportBottomInset: number;
  /**
   * 底部聊天 sheet 当前档（或横屏底部安全区）占用的高度（不含走马灯高度）：
   * 有 `sheetTopY` 时网页视口直接跟随实时抽屉上沿（`effectiveSheetY`），此处仅作无 `sheetTopY` 独立渲染时的兜底。
   */
  sheetBottomInset?: number;
};

/**
 * 解析地址栏提交时的最终输入文本（明确优先级）：
 * 1. 若原生 `onSubmitEditing` 事件携带字符串 `nativeEvent.text`（包括空串 `""` 与中文输入法组合态直接回车上屏的最新原生文本），优先采用该原生文本；
 * 2. 若无原生事件文本（例如点击虚拟「前往」按钮或未带 `nativeEvent.text` 的提交回调），回退到由 `onChangeText` 同步写入的 `addressDraftRef.current`，避免同 React 批次旧 state 闭包提交旧网址。
 */
export function resolveCobrowserAddressSubmitInput(
  submittedText: unknown,
  liveDraft: string,
): string {
  return typeof submittedText === 'string' ? submittedText : liveDraft;
}

export type CobrowserBottomDockHandlers = {
  ownerIdentity: string;
  authEpoch: number;
  processExitEpoch: number;
  editSessionEpoch: number;
  onToolbarCardLayout: (e: { nativeEvent: { layout: { height: number } } }) => void;
  onAddressDraftChange: (next: string, expectedEditEpoch?: number) => void;
  onClearAddressDraft: (expectedEditEpoch?: number) => void;
  onSubmitAddress: (submittedText?: string, expectedEditEpoch?: number) => void;
  onCancelAddressEditor: (expectedEditEpoch?: number) => void;
  onOpenAddressEditor: () => void;
  onExpandNavArrows: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onCollapseToolbar: () => void;
  onReexpandToolbar: () => void;
  isToolbarOpen: () => boolean;
  onResetToCanonical: () => void;
  onReload: () => void;
  onReloadOrStop: () => void;
  onToggleInfo: () => void;
  onCloseInfo: () => void;
  onRefreshTabs: () => void;
  onReleaseBackgroundTabs: () => void;
  onToolbarInteract: () => void;
};

export type CobrowserEditTransitionControl = {
  request: (direction: 1 | -1) => void;
  reset: () => void;
};

export type CobrowserBottomDockProps = {
  ownerIdentity: string;
  authEpoch: number;
  processExitEpoch: number;
  editSessionEpoch: number;
  activeSheetTopY: SharedValue<number>;
  hasSheetTopY: boolean;
  sheetTopYMax: number;
  kbAnimHeight?: SharedValue<number>;
  hostHeight?: number;
  bottomSafeInset?: number;
  followKeyboardWhenEditing?: boolean;
  topInset: number;
  viewportBottomInset: number;
  hostHeightSV: SharedValue<number>;
  barHeightSV: SharedValue<number>;
  infoOpenSV: SharedValue<boolean>;
  addressEditingSV: SharedValue<boolean>;
  toolbarOpen: boolean;
  toolbarProgressSV: SharedValue<number>;
  collapsedPillWidthSV?: SharedValue<number>;
  collapsedPillOffsetXSV?: SharedValue<number>;
  collapsedPillLabel?: string;
  editProgressSV?: SharedValue<number>;
  editTransitionControlRef: React.MutableRefObject<CobrowserEditTransitionControl | null>;
  onEditTransitionOpened?: () => void;
  onEditTransitionClosed?: () => void;
  infoOpen: boolean;
  addressEditing: boolean;
  addressEditClosing: boolean;
  navExpanded: boolean;
  addressDraft: string;
  addressError: string | null;
  addressInputRef: React.MutableRefObject<TextInput | null>;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  progress?: number;
  progressSV?: SharedValue<number>;
  refreshing: boolean;
  showResetOrigin: boolean;
  allDevicesOffline: boolean;
  backgroundRetainedCount: number;
  hasReleaseHandler: boolean;
  currentUrlDisplay: string;
  compactUrl: string;
  canonicalLoadUrl: string | null;
  currentUrl: string;
  deviceLine: string;
  isRemoteLan: boolean;
  isCleartextHttp: boolean;
  hasQueryOrFragment: boolean;
  /** 同会话切标签 1 帧交接待机态：保留原生 Liquid Glass 宿主不销毁，但彻底禁用全部触摸/辅助功能/事件回调且不武装收起反点层。 */
  standby?: boolean;
  handlersRef: React.MutableRefObject<CobrowserBottomDockHandlers>;
};

/**
 * 底部 Safari 风格三浮岛浏览器工具栏与菜单/信息浮层（独立抽离以支持由 WorkspaceBody 提升至
 * bottomFade zIndex:4 与 TabIndicator zIndex:5 之上渲染，原地替代走马灯胶囊，不改变 WebView 视口与留白）。
 * - 统一复用项目已调教的跨平台共享控件：
 *   - 独立圆形按钮（左单箭头 / 右向下收起 / 编辑取消 ×）：`AnimatedCircleButton`（iOS 26 原生 `UIButton` Liquid Glass + SF Symbol 交互放大，Android / iOS<26 同源 `PRESS_SPRING_CONFIG` 弹簧缩放）；
 *   - 组合浮岛胶囊（双箭头 `[ < | > ]` / 中间地址胶囊 / 编辑输入胶囊）：`CrossPlatformGlassCapsule`（iOS 26 原生 `BouncyGlassCard interactive` 无遮挡内衬，Android / iOS<26 同源 raw touch 弹簧缩放，内部子钮用 `Pressable` 变浅避免嵌套重复玻璃）；
 * - 菜单/信息浮层严格限定在 `[topInset + 6, barTopY - 6]` 之间动态缩高滚动，不侵入顶栏。
 */
export function CobrowserBottomDock(props: CobrowserBottomDockProps) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const {
    activeSheetTopY,
    hasSheetTopY,
    sheetTopYMax,
    kbAnimHeight,
    hostHeight = 0,
    bottomSafeInset = 0,
    followKeyboardWhenEditing = false,
    topInset,
    viewportBottomInset,
    hostHeightSV,
    barHeightSV,
    infoOpenSV,
    addressEditingSV,
    toolbarOpen,
    toolbarProgressSV,
    collapsedPillWidthSV,
    collapsedPillOffsetXSV,
    collapsedPillLabel,
    editProgressSV: externalEditProgressSV,
    editTransitionControlRef,
    onEditTransitionOpened,
    onEditTransitionClosed,
    infoOpen,
    addressEditing,
    addressEditClosing,
    navExpanded,
  } = props;

  const fallbackKbHeightSV = useSharedValue(0);
  const activeKbHeightSV = kbAnimHeight ?? fallbackKbHeightSV;
  const useLiquidGlass = isIosLiquidGlassRuntime();
  const navMode = resolveCobrowserNavControlMode(props.canGoBack, props.canGoForward, navExpanded);
  const navWidthSV = useSharedValue(
    navMode === 'dual_arrows' ? COBROWSER_NAV_EXPANDED_WIDTH : COBROWSER_ISLAND_HEIGHT,
  );
  /** 中间地址胶囊满宽测量值（pt），用于 Safari 式中心胶囊连续宽高形变与内部定宽防截断闪烁。 */
  const centerSlotWidthSV = useSharedValue(0);
  const [centerSlotWidth, setCenterSlotWidth] = useState(0);
  const fallbackPillWidthSV = useSharedValue(0);
  const fallbackPillOffsetXSV = useSharedValue(0);
  const activePillWidthSV = collapsedPillWidthSV ?? fallbackPillWidthSV;
  const activePillOffsetXSV = collapsedPillOffsetXSV ?? fallbackPillOffsetXSV;
  const handleCenterSlotLayout = useCallback(
    (e: { nativeEvent: { layout: { width: number } } }) => {
      const nextW = e.nativeEvent.layout.width;
      if (nextW > 0 && Math.abs(centerSlotWidthSV.value - nextW) > 0.5) {
        centerSlotWidthSV.value = nextW;
        setCenterSlotWidth(nextW);
      }
    },
    [centerSlotWidthSV],
  );
  /** 进入地址编辑瞬间锁存的浏览态抽屉顶沿 y（pt）：防止宿主隐藏抽屉期间 collabSheetVisualTopY 漂移拉偏过渡起点。 */
  const editStartSheetTopYSV = useSharedValue(0);
  const prevOwnerIdentityRef = useRef(props.ownerIdentity);
  useEffect(() => {
    if (prevOwnerIdentityRef.current !== props.ownerIdentity) {
      prevOwnerIdentityRef.current = props.ownerIdentity;
      editStartSheetTopYSV.value = 0;
    }
  }, [props.ownerIdentity, editStartSheetTopYSV]);
  const addressInputTargetSV = useSharedValue(0);
  const syncAddressInputTarget = useCallback(() => {
    const tag = props.addressInputRef.current ? findNodeHandle(props.addressInputRef.current) : null;
    addressInputTargetSV.value = typeof tag === 'number' ? tag : 0;
  }, [props.addressInputRef, addressInputTargetSV]);
  useLayoutEffect(() => {
    syncAddressInputTarget();
  }, [syncAddressInputTarget]);

  const onEditOpenedRef = useRef(onEditTransitionOpened);
  onEditOpenedRef.current = onEditTransitionOpened;
  const onEditClosedRef = useRef(onEditTransitionClosed);
  onEditClosedRef.current = onEditTransitionClosed;
  const handleEditTransitionOpened = useCallback(() => {
    onEditOpenedRef.current?.();
  }, []);
  const handleEditTransitionClosed = useCallback(() => {
    editStartSheetTopYSV.value = 0;
    onEditClosedRef.current?.();
  }, [editStartSheetTopYSV]);

  const {
    progress: editProgressSV,
    openKeyboardHeight: editOpenKbHeightSV,
    request: requestEditTransitionRaw,
    reset: resetEditTransitionRaw,
  } = useSearchKeyboardTransition(handleEditTransitionOpened, handleEditTransitionClosed, {
    // 禁止静默 native auto-open：编辑态一律由 handleOpenAddressEditor 显式发起，
    // 避免中文输入法切换或 keyboardDidHide 兜底后 UI 线程 progress=1 却处于 React addressEditing=false 的假死态。
    externalProgress: externalEditProgressSV,
  });

  const sheetAnchorRef = useRef({ hasSheetTopY, activeSheetTopY, sheetTopYMax });
  sheetAnchorRef.current = { hasSheetTopY, activeSheetTopY, sheetTopYMax };

  const requestEditTransition = useCallback(
    (direction: 1 | -1) => {
      const anchor = sheetAnchorRef.current;
      if (direction === 1 && editStartSheetTopYSV.value <= 0 && anchor.hasSheetTopY) {
        editStartSheetTopYSV.value = Math.min(anchor.activeSheetTopY.value, anchor.sheetTopYMax);
      }
      requestEditTransitionRaw(direction);
    },
    [editStartSheetTopYSV, requestEditTransitionRaw],
  );
  const resetEditTransition = useCallback(() => {
    editStartSheetTopYSV.value = 0;
    resetEditTransitionRaw();
  }, [editStartSheetTopYSV, resetEditTransitionRaw]);
  const resetEditTransitionRef = useRef(resetEditTransition);
  resetEditTransitionRef.current = resetEditTransition;

  // 同步注册命令式控制句柄，保证点击地址栏 / 取消 / 返回键首帧（同步）触发 UI 线程过渡与原生 focus/blur；
  // 严禁在 sheetTopYMax / 回调引用变化时误调 resetEditTransition（否则进入编辑隐藏抽屉改变 sheetTopYMax 会立即杀掉刚启动的过渡！），
  // 仅在真正卸载时重置。
  editTransitionControlRef.current = {
    request: requestEditTransition,
    reset: resetEditTransition,
  };
  useEffect(() => {
    editTransitionControlRef.current = {
      request: requestEditTransition,
      reset: resetEditTransition,
    };
  }, [editTransitionControlRef, requestEditTransition, resetEditTransition]);
  useEffect(() => {
    return () => {
      resetEditTransitionRef.current();
      if (editTransitionControlRef.current?.reset === resetEditTransitionRef.current) {
        editTransitionControlRef.current = null;
      }
    };
  }, [editTransitionControlRef]);

  // 与 TodayScreen 搜索框（TodayScreen.tsx:1010-1017）同源的 rAF focus 兜底：
  // 首帧同步 focus() 已由 handleOpenAddressEditor 立即发出；若因布局/焦点竞态未命中，下一帧 rAF 自动补焦唤起软键盘。
  useEffect(() => {
    if (!addressEditing || addressEditClosing) return;
    const frame = requestAnimationFrame(() => {
      const live = props.addressInputRef.current;
      if (live && !live.isFocused?.()) {
        live.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [addressEditing, addressEditClosing, props.addressInputRef]);

  useEffect(() => {
    navWidthSV.value = withSpring(
      navMode === 'dual_arrows' ? COBROWSER_NAV_EXPANDED_WIDTH : COBROWSER_ISLAND_HEIGHT,
      COBROWSER_TOOLBAR_SPRING,
    );
  }, [navMode, navWidthSV]);

  const browseRowAnimStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      transform: [{ translateY: m.browseRowTranslateY }],
    };
  }, [useLiquidGlass]);

  const leftIslandMorphStyle = useAnimatedStyle(() => {
    const fullW = centerSlotWidthSV.value;
    const { leftStartOffset } = computeCobrowserSideIslandStartOffsets(
      fullW,
      activePillWidthSV.value,
      activePillOffsetXSV.value,
    );
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
      leftStartOffset,
    );
    return {
      width: navWidthSV.value,
      opacity: m.leftOpacity,
      transform: [
        { translateX: m.leftTranslateX },
        { translateY: m.leftTranslateY },
        { scale: m.leftScale },
      ],
    };
  }, [useLiquidGlass]);

  const centerIslandMorphStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    const p = Math.max(0, Math.min(1, toolbarProgressSV.value));
    const offsetX = activePillOffsetXSV.value * (1 - p);
    const fullW = centerSlotWidthSV.value;
    const measuredPillW = activePillWidthSV.value;
    let scaleX = m.centerScaleX;
    if (m.centerTranslateY === 0 && fullW > 0 && measuredPillW > 0 && m.centerScaleX > 0.01) {
      const startRatio = Math.max(0.56, Math.min(0.94, measuredPillW / fullW));
      const tuck =
        editProgressSV.value > 0 && editProgressSV.value < 0.22
          ? 1 - 0.04 * (editProgressSV.value / 0.22)
          : 1;
      scaleX = (startRatio + (1 - startRatio) * p) * tuck;
    }
    return {
      opacity: m.centerOpacity,
      transform: [
        { translateX: offsetX },
        { translateY: m.centerTranslateY },
        { scaleX },
        { scaleY: m.centerScaleY },
      ],
    };
  }, [useLiquidGlass]);

  const collapsedLabelFadeStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      opacity: m.collapsedLabelOpacity,
    };
  }, [useLiquidGlass]);

  const expandedAddressFadeStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      opacity: m.expandedAddressOpacity,
    };
  }, [useLiquidGlass]);

  const centerChromeFadeStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      opacity: m.centerChromeOpacity,
    };
  }, [useLiquidGlass]);

  const rightIslandMorphStyle = useAnimatedStyle(() => {
    const fullW = centerSlotWidthSV.value;
    const { rightStartOffset } = computeCobrowserSideIslandStartOffsets(
      fullW,
      activePillWidthSV.value,
      activePillOffsetXSV.value,
    );
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
      rightStartOffset,
    );
    return {
      opacity: m.rightOpacity,
      transform: [
        { translateX: m.rightTranslateX },
        { translateY: m.rightTranslateY },
        { scale: m.rightScale },
      ],
    };
  }, [useLiquidGlass]);

  const editInputMorphStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      opacity: m.editInputOpacity,
      transform: [
        { translateY: m.editInputTranslateY },
        { scaleX: m.editInputScaleX },
        { scaleY: m.editInputScaleY },
      ],
    };
  }, [useLiquidGlass]);

  const editCancelMorphStyle = useAnimatedStyle(() => {
    const m = computeCobrowserToolbarMorphTransforms(
      toolbarProgressSV.value,
      editProgressSV.value,
      useLiquidGlass,
    );
    return {
      opacity: m.editCancelOpacity,
      transform: [
        { translateX: m.editCancelTranslateX },
        { translateY: m.editCancelTranslateY },
        { scale: m.editCancelScale },
      ],
    };
  }, [useLiquidGlass]);

  const [dockVisibility, setDockVisibility] = useState<{ visible: boolean; infoVisible: boolean }>(
    () => {
      const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
      const fallbackBottom =
        effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
      const lockBrowseSheetY =
        followKeyboardWhenEditing &&
        editStartSheetTopYSV.value > 0 &&
        (addressEditingSV.value || editProgressSV.value > 0) &&
        editProgressSV.value < 0.999;
      const d = computeCobrowserDockLayout({
        sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
        sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
        topInset,
        hasSheetTopY,
        fallbackAnchorBottomY: fallbackBottom,
        barHeight: barHeightSV.value,
        infoOpen: infoOpenSV.value,
        addressEditing: addressEditingSV.value,
        editTransitionProgress: editProgressSV.value,
        openKeyboardHeight: editOpenKbHeightSV.value,
        followKeyboardWhenEditing,
        keyboardHeight: Math.max(0, -activeKbHeightSV.value),
        hostHeight: effectiveHostH,
        bottomSafeInset,
      });
      return { visible: d.visible, infoVisible: d.infoVisible };
    },
  );
  const dockVisible = dockVisibility.visible;
  const infoVisible = dockVisibility.infoVisible;

  const updateDockVisibility = useCallback((visible: boolean, nextInfoVisible: boolean) => {
    setDockVisibility((prev) =>
      prev.visible === visible && prev.infoVisible === nextInfoVisible
        ? prev
        : { visible, infoVisible: nextInfoVisible },
    );
  }, []);

  useAnimatedReaction(
    () => {
      const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
      const fallbackBottom =
        effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
      const lockBrowseSheetY =
        followKeyboardWhenEditing &&
        editStartSheetTopYSV.value > 0 &&
        (addressEditingSV.value || editProgressSV.value > 0) &&
        editProgressSV.value < 0.999;
      const d = computeCobrowserDockLayout({
        sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
        sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
        topInset,
        hasSheetTopY,
        fallbackAnchorBottomY: fallbackBottom,
        barHeight: barHeightSV.value,
        infoOpen: infoOpenSV.value,
        addressEditing: addressEditingSV.value,
        editTransitionProgress: editProgressSV.value,
        openKeyboardHeight: editOpenKbHeightSV.value,
        followKeyboardWhenEditing,
        keyboardHeight: Math.max(0, -activeKbHeightSV.value),
        hostHeight: effectiveHostH,
        bottomSafeInset,
      });
      return `${d.visible ? 1 : 0}:${d.infoVisible ? 1 : 0}`;
    },
    (nextSig, prevSig) => {
      if (nextSig !== prevSig) {
        const parts = nextSig.split(':');
        runOnJS(updateDockVisibility)(parts[0] === '1', parts[1] === '1');
      }
    },
    [
      hasSheetTopY,
      sheetTopYMax,
      topInset,
      viewportBottomInset,
      hostHeight,
      bottomSafeInset,
      followKeyboardWhenEditing,
      updateDockVisibility,
    ],
  );

  useEffect(() => {
    const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
    const fallbackBottom =
      effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
    const lockBrowseSheetY =
      followKeyboardWhenEditing &&
      editStartSheetTopYSV.value > 0 &&
      (addressEditing || editProgressSV.value > 0) &&
      editProgressSV.value < 0.999;
    const d = computeCobrowserDockLayout({
      sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
      sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
      topInset,
      hasSheetTopY,
      fallbackAnchorBottomY: fallbackBottom,
      barHeight: barHeightSV.value,
      infoOpen,
      addressEditing,
      editTransitionProgress: editProgressSV.value,
      openKeyboardHeight: editOpenKbHeightSV.value,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    updateDockVisibility(d.visible, d.infoVisible);
  }, [
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    hostHeight,
    bottomSafeInset,
    followKeyboardWhenEditing,
    activeKbHeightSV,
    hostHeightSV,
    barHeightSV,
    editStartSheetTopYSV,
    editProgressSV,
    editOpenKbHeightSV,
    infoOpen,
    addressEditing,
    updateDockVisibility,
  ]);

  const addressBarAnimStyle = useAnimatedStyle(() => {
    const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
    const fallbackBottom =
      effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
    const lockBrowseSheetY =
      followKeyboardWhenEditing &&
      editStartSheetTopYSV.value > 0 &&
      (addressEditing || editProgressSV.value > 0) &&
      editProgressSV.value < 0.999;
    const dock = computeCobrowserDockLayout({
      sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
      sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
      topInset,
      hasSheetTopY,
      fallbackAnchorBottomY: fallbackBottom,
      barHeight: barHeightSV.value,
      infoOpen: infoOpenSV.value,
      addressEditing: addressEditingSV.value,
      editTransitionProgress: editProgressSV.value,
      openKeyboardHeight: editOpenKbHeightSV.value,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    if (useLiquidGlass) {
      return {
        transform: [{ translateY: dock.visible ? dock.barTopY : -10000 }],
        opacity: 1,
      };
    }
    return {
      transform: [{ translateY: dock.barTopY }],
      opacity: dock.opacity,
    };
  }, [
    useLiquidGlass,
    hasSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    hostHeight,
    bottomSafeInset,
    followKeyboardWhenEditing,
  ]);

  const dockProgressStyle = useAnimatedStyle(() => {
    const p = props.progressSV ? props.progressSV.value : (props.progress ?? 0);
    return {
      width: `${Math.max(10, Math.round(p * 100))}%`,
    };
  }, [props.progressSV, props.progress]);

  const infoBackdropAnimStyle = useAnimatedStyle(() => {
    if (!infoOpenSV.value) {
      return {
        transform: [{ translateY: topInset }],
        height: 0,
        opacity: 0,
      };
    }
    const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
    const fallbackBottom =
      effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
    const lockBrowseSheetY =
      followKeyboardWhenEditing &&
      editStartSheetTopYSV.value > 0 &&
      (addressEditingSV.value || editProgressSV.value > 0) &&
      editProgressSV.value < 0.999;
    const dock = computeCobrowserDockLayout({
      sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
      sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
      topInset,
      hasSheetTopY,
      fallbackAnchorBottomY: fallbackBottom,
      barHeight: barHeightSV.value,
      infoOpen: true,
      addressEditing: addressEditingSV.value,
      editTransitionProgress: editProgressSV.value,
      openKeyboardHeight: editOpenKbHeightSV.value,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    return {
      transform: [{ translateY: topInset }],
      height: dock.infoVisible ? Math.max(0, dock.barTopY - topInset) : 0,
      opacity: dock.infoVisible ? 1 : 0,
    };
  }, [
    hasSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    hostHeight,
    bottomSafeInset,
    followKeyboardWhenEditing,
  ]);

  const infoSlotAnimStyle = useAnimatedStyle(() => {
    if (!infoOpenSV.value) {
      return {
        transform: [{ translateY: topInset }],
        height: 0,
        opacity: 0,
      };
    }
    const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
    const fallbackBottom =
      effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
    const lockBrowseSheetY =
      followKeyboardWhenEditing &&
      editStartSheetTopYSV.value > 0 &&
      (addressEditingSV.value || editProgressSV.value > 0) &&
      editProgressSV.value < 0.999;
    const dock = computeCobrowserDockLayout({
      sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
      sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
      topInset,
      hasSheetTopY,
      fallbackAnchorBottomY: fallbackBottom,
      barHeight: barHeightSV.value,
      infoOpen: true,
      addressEditing: addressEditingSV.value,
      editTransitionProgress: editProgressSV.value,
      openKeyboardHeight: editOpenKbHeightSV.value,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    return {
      transform: [{ translateY: dock.ceilingY }],
      height: dock.infoSlotHeight,
      opacity: dock.infoVisible ? 1 : 0,
    };
  }, [
    hasSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    hostHeight,
    bottomSafeInset,
    followKeyboardWhenEditing,
  ]);

  const infoCardAnimStyle = useAnimatedStyle(() => {
    if (!infoOpenSV.value) {
      return {
        maxHeight: 0,
      };
    }
    const effectiveHostH = hostHeight > 0 ? hostHeight : hostHeightSV.value;
    const fallbackBottom =
      effectiveHostH > 0 ? effectiveHostH - viewportBottomInset - 8 : topInset + 320;
    const lockBrowseSheetY =
      followKeyboardWhenEditing &&
      editStartSheetTopYSV.value > 0 &&
      (addressEditingSV.value || editProgressSV.value > 0) &&
      editProgressSV.value < 0.999;
    const dock = computeCobrowserDockLayout({
      sheetTopY: lockBrowseSheetY ? editStartSheetTopYSV.value : activeSheetTopY.value,
      sheetTopYMax: lockBrowseSheetY ? editStartSheetTopYSV.value : sheetTopYMax,
      topInset,
      hasSheetTopY,
      fallbackAnchorBottomY: fallbackBottom,
      barHeight: barHeightSV.value,
      infoOpen: true,
      addressEditing: addressEditingSV.value,
      editTransitionProgress: editProgressSV.value,
      openKeyboardHeight: editOpenKbHeightSV.value,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    return {
      maxHeight: dock.infoMaxHeight,
    };
  }, [
    hasSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    hostHeight,
    bottomSafeInset,
    followKeyboardWhenEditing,
  ]);

  const isStandby = props.standby === true;

  const isDockActionCurrent = () => {
    if (isStandby) return false;
    const h = props.handlersRef.current;
    return (
      h.ownerIdentity === props.ownerIdentity &&
      h.authEpoch === props.authEpoch &&
      h.processExitEpoch === props.processExitEpoch
    );
  };

  const isDockEditActionCurrent = () => {
    if (isStandby) return false;
    const h = props.handlersRef.current;
    return (
      h.ownerIdentity === props.ownerIdentity &&
      h.authEpoch === props.authEpoch &&
      h.processExitEpoch === props.processExitEpoch &&
      h.editSessionEpoch === props.editSessionEpoch
    );
  };

  const [collapseCatchActive, setCollapseCatchActive] = useState(false);
  const prevToolbarOpenForCatchRef = useRef(toolbarOpen);
  const prevCatchOwnerRef = useRef(props.ownerIdentity);
  const sameOwnerForCatch =
    !isStandby &&
    Boolean(props.ownerIdentity) &&
    prevCatchOwnerRef.current === props.ownerIdentity;
  const justStartedCollapse =
    sameOwnerForCatch &&
    prevToolbarOpenForCatchRef.current &&
    !toolbarOpen &&
    !addressEditing &&
    !addressEditClosing;
  prevToolbarOpenForCatchRef.current = isStandby ? false : toolbarOpen;
  prevCatchOwnerRef.current = isStandby ? '' : props.ownerIdentity;
  if (isStandby || !sameOwnerForCatch) {
    if (collapseCatchActive) {
      setCollapseCatchActive(false);
    }
  } else if (justStartedCollapse && !collapseCatchActive) {
    setCollapseCatchActive(true);
  }
  const updateCollapseCatchActive = useCallback((next: boolean) => {
    setCollapseCatchActive((prev) => (prev === next ? prev : next));
  }, []);
  // 严禁在 JS 渲染线程读取 toolbarProgressSV.value 判断收起是否结束（Reanimated 赋值 withSpring(0) 后
  // JS 侧立即返回目标值 0，唯有 UI 线程 worklet 读取到真实插值 0.95→0.05），必须由 UI 线程三态 reaction
  // （-1=非收起态，1=真实收起动画中途 >=0.05，0=已收起落位 <0.05）驱动承接层开关。
  useAnimatedReaction(
    () => {
      if (isStandby || toolbarOpen || addressEditing || addressEditClosing) return -1;
      return toolbarProgressSV.value >= 0.05 ? 1 : 0;
    },
    (state, prev) => {
      if (state !== prev) {
        runOnJS(updateCollapseCatchActive)(state === 1);
      }
    },
    [
      isStandby,
      toolbarOpen,
      addressEditing,
      addressEditClosing,
      toolbarProgressSV,
      updateCollapseCatchActive,
    ],
  );
  useEffect(() => {
    if (isStandby || toolbarOpen || addressEditing || addressEditClosing) {
      setCollapseCatchActive(false);
    }
  }, [isStandby, toolbarOpen, addressEditing, addressEditClosing, props.ownerIdentity]);

  const browseRowInteractive =
    !isStandby && dockVisible && toolbarOpen && !addressEditing && !addressEditClosing;
  const editRowInteractive = !isStandby && dockVisible && addressEditing && !addressEditClosing;
  const collapseReexpandCatchable =
    sameOwnerForCatch &&
    dockVisible &&
    (collapseCatchActive || justStartedCollapse) &&
    !toolbarOpen &&
    !addressEditing &&
    !addressEditClosing;

  return (
    <>
      {!isStandby && infoOpen && toolbarOpen ? (
        <>
          {/* 临时浮层遮罩（仅覆于 [topInset, barTopY] 网页区之上、信息卡片与底栏之下）：
              明确浮层边界，阻断误点被遮网页；点击卡片外区域直接收起浮层并立即恢复网页操作，不影响顶栏/底栏/标签与聊天区。 */}
          <Reanimated.View
            style={[styles.floatingInfoBackdrop, infoBackdropAnimStyle]}
            pointerEvents={infoVisible ? 'auto' : 'none'}
            testID="cobrowser-info-backdrop"
          >
            <TouchableOpacity
              style={styles.floatingInfoBackdropHit}
              activeOpacity={1}
              accessibilityRole="button"
              accessibilityLabel="收起网址信息面板"
              onPress={() => {
                if (isDockActionCurrent()) props.handlersRef.current.onCloseInfo();
              }}
              testID="cobrowser-info-backdrop-btn"
            />
          </Reanimated.View>
          <Reanimated.View
            style={[styles.floatingInfoSlot, infoSlotAnimStyle]}
            pointerEvents={infoVisible ? 'box-none' : 'none'}
            testID="cobrowser-info-panel-slot"
          >
          <Reanimated.View
            style={[styles.infoPanelCard, infoCardAnimStyle]}
            pointerEvents="auto"
            onStartShouldSetResponder={() => true}
            onResponderGrant={() => {
              if (isDockActionCurrent()) props.handlersRef.current.onToolbarInteract();
            }}
            testID="cobrowser-info-panel-shell"
          >
            <ScrollView
              style={styles.infoPanel}
              contentContainerStyle={styles.infoPanelContent}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              testID="cobrowser-info-panel"
            >
              {/* 常规浏览器操作区（仅提供真实可用能力，不造假能力） */}
              <View style={styles.menuActionsGroup}>
                <TouchableOpacity
                  style={styles.menuActionRow}
                  onPress={() => {
                    if (isDockActionCurrent()) {
                      props.handlersRef.current.onReloadOrStop();
                      props.handlersRef.current.onCloseInfo();
                    }
                  }}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={props.loading ? '停止加载' : '刷新网页'}
                  testID="cobrowser-menu-reload-btn"
                >
                  <Ionicons
                    name={props.loading ? 'close-circle-outline' : 'refresh-outline'}
                    size={16}
                    color={colors.textPrimary}
                  />
                  <Text style={styles.menuActionRowText}>
                    {props.loading ? '停止加载' : '刷新网页'}
                  </Text>
                </TouchableOpacity>
                {props.showResetOrigin ? (
                  <TouchableOpacity
                    style={styles.menuActionRow}
                    onPress={() => {
                      if (isDockActionCurrent()) props.handlersRef.current.onResetToCanonical();
                    }}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel="回到电脑端原页"
                    testID="cobrowser-reset-origin-btn"
                  >
                    <Ionicons name="return-up-back-outline" size={16} color={colors.textPrimary} />
                    <Text style={styles.menuActionRowText}>回到电脑端原页</Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  style={styles.menuActionRow}
                  onPress={() => {
                    if (isDockActionCurrent()) props.handlersRef.current.onRefreshTabs();
                  }}
                  disabled={props.refreshing}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel="同步桌面标签状态"
                  testID="cobrowser-info-sync-btn"
                >
                  <Ionicons name="sync-outline" size={16} color={colors.textPrimary} />
                  <Text style={styles.menuActionRowText}>
                    {props.refreshing ? '正在同步桌面标签…' : '同步桌面标签状态'}
                  </Text>
                </TouchableOpacity>
                {props.backgroundRetainedCount > 0 && props.hasReleaseHandler ? (
                  <TouchableOpacity
                    style={styles.menuActionRow}
                    onPress={() => {
                      if (isDockActionCurrent()) props.handlersRef.current.onReleaseBackgroundTabs();
                    }}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={`释放其他后台页（${props.backgroundRetainedCount}）`}
                    testID="cobrowser-release-bg-btn"
                  >
                    <Ionicons name="layers-outline" size={16} color={colors.textPrimary} />
                    <Text style={styles.menuActionRowText}>
                      释放其他后台页（{props.backgroundRetainedCount}）
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <View style={styles.menuDivider} />

              <Text style={styles.infoHeading}>当前访问地址（完整）</Text>
              <Text style={styles.infoUrl} selectable testID="cobrowser-info-full-url">
                {props.currentUrlDisplay}
              </Text>
              {props.canonicalLoadUrl && props.currentUrl !== props.canonicalLoadUrl ? (
                <>
                  <Text style={styles.infoHeading}>电脑端原标签地址</Text>
                  <Text style={styles.infoUrl} selectable>
                    {props.canonicalLoadUrl}
                  </Text>
                </>
              ) : null}
              <Text style={styles.infoMeta}>{props.deviceLine}</Text>
              {props.allDevicesOffline ? (
                <Text style={styles.infoMeta}>
                  桌面设备当前离线，但网页仍可在手机本地独立加载。
                </Text>
              ) : null}
              <Text style={styles.infoNotice}>
                页面在手机应用内本地加载，使用手机本地独立登录态与 Cookie，不共享电脑端登录态，不附带 Flops 授权；手机端地址栏跳转与浏览仅留在本地，不改动电脑端标签或 Agent 状态。
              </Text>
              <Text style={styles.infoNotice}>
                同会话切页或收起工作区时会保留已打开网页现场（并尽力暂停顶层 HTML5 音视频），但受原生 WebView 能力限制，后台页面的脚本、计时器、网络请求或跨域媒体未必完全停止。
              </Text>
              {props.hasQueryOrFragment ? (
                <Text style={styles.infoNotice}>
                  提示：当前网址包含参数或锚点（query/fragment），可能含有站点状态或临时凭证，请确认后再访问。
                </Text>
              ) : null}
              <View style={styles.infoActions}>
                <TouchableOpacity
                  style={styles.infoActionBtn}
                  onPress={() => {
                    if (isDockActionCurrent()) props.handlersRef.current.onCloseInfo();
                  }}
                  activeOpacity={0.7}
                  testID="cobrowser-info-close-btn"
                >
                  <Text style={styles.infoActionText}>收起菜单</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </Reanimated.View>
        </Reanimated.View>
        </>
      ) : null}

      <Reanimated.View
        style={[styles.floatingBottomDock, addressBarAnimStyle]}
        pointerEvents={
          !isStandby && (browseRowInteractive || editRowInteractive || collapseReexpandCatchable)
            ? 'box-none'
            : 'none'
        }
        accessibilityElementsHidden={isStandby || (!browseRowInteractive && !editRowInteractive)}
        importantForAccessibility={
          !isStandby && (browseRowInteractive || editRowInteractive)
            ? 'auto'
            : 'no-hide-descendants'
        }
        testID="cobrowser-bottom-toolbar"
      >
        <View
          style={styles.bottomDockContainer}
          onLayout={(e) => {
            if (!isStandby) props.handlersRef.current.onToolbarCardLayout(e);
          }}
          pointerEvents={isStandby ? 'none' : 'box-none'}
          testID="cobrowser-bottom-toolbar-card"
        >
          {/* 编辑态输入胶囊 + 取消圆钮（固定位于浏览态之下 zIndex:1，绝不在状态切换时反转 zIndex，
              彻底消除 Fabric 子视图重排触发 didMoveToWindow@scale=0.001 导致 Liquid Glass 材质丢失的竞态；
              浏览态开启时由上方 islandsRow zIndex:2 接管点击，编辑态开启时 islandsRow pointerEvents='none' 直透至此） */}
          <View
            style={[styles.editOverlayRow, styles.editRowLayer]}
            pointerEvents={editRowInteractive ? 'box-none' : 'none'}
            accessibilityElementsHidden={!editRowInteractive}
            importantForAccessibility={editRowInteractive ? 'auto' : 'no-hide-descendants'}
          >
            <Reanimated.View
              style={[styles.centerIslandFlexWrap, editInputMorphStyle]}
              pointerEvents={editRowInteractive ? 'auto' : 'none'}
            >
              <CrossPlatformGlassCapsule
                glassStyle={styles.editInputIslandGlass}
                fallbackStyle={[styles.islandSurfaceFallback, styles.editInputIsland]}
                cornerRadius={COBROWSER_ISLAND_HEIGHT / 2}
                interactive
                pressScale={1.03}
                onPress={() => {
                  if (editRowInteractive) props.addressInputRef.current?.focus();
                }}
                testID="cobrowser-edit-island"
              >
                <View
                  style={styles.addressEditRow}
                  onTouchStart={() => {
                    if (isDockActionCurrent()) props.handlersRef.current.onToolbarInteract();
                  }}
                >
                  <TextInput
                    ref={props.addressInputRef}
                    style={styles.addressInput}
                    value={props.addressDraft}
                    editable={!addressEditClosing}
                    accessible={editRowInteractive}
                    onLayout={syncAddressInputTarget}
                    onChangeText={(v) => {
                      if (isDockEditActionCurrent()) {
                        props.handlersRef.current.onAddressDraftChange(v, props.editSessionEpoch);
                      }
                    }}
                    onSubmitEditing={(e) => {
                      if (isDockEditActionCurrent()) {
                        const nativeText =
                          typeof e?.nativeEvent?.text === 'string' ? e.nativeEvent.text : undefined;
                        props.handlersRef.current.onSubmitAddress(
                          nativeText,
                          props.editSessionEpoch,
                        );
                      }
                    }}
                    placeholder="输入 http(s) 网址（仅本机访问）"
                    placeholderTextColor={colors.placeholder}
                    accessibilityLabel="网址输入框"
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    returnKeyType="go"
                    selectTextOnFocus
                    testID="cobrowser-address-input"
                  />
                  {editRowInteractive && props.addressDraft.length > 0 ? (
                    <Pressable
                      style={({ pressed }) => [
                        styles.clearDraftBtn,
                        pressed && styles.capsuleIconPressed,
                      ]}
                      onPress={() => {
                        if (isDockEditActionCurrent()) {
                          props.handlersRef.current.onClearAddressDraft(props.editSessionEpoch);
                        }
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="清空输入网址"
                      testID="cobrowser-address-clear-btn"
                    >
                      <Ionicons name="close-circle" size={17} color={colors.textMuted} />
                    </Pressable>
                  ) : null}
                  {editRowInteractive ? (
                    <Pressable
                      style={({ pressed }) => [
                        styles.addressSubmitBtn,
                        pressed && styles.capsuleIconPressed,
                      ]}
                      onPress={() => {
                        if (isDockEditActionCurrent()) {
                          props.handlersRef.current.onSubmitAddress(
                            undefined,
                            props.editSessionEpoch,
                          );
                        }
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="前往该网址"
                      testID="cobrowser-address-go-btn"
                    >
                      <Text style={styles.addressSubmitText}>前往</Text>
                    </Pressable>
                  ) : null}
                </View>
              </CrossPlatformGlassCapsule>
            </Reanimated.View>

            {/* 编辑态取消圆钮 ×：作为安全退出逃生口，仅校验非待机且同 ownerIdentity，绝不因 authEpoch/editSessionEpoch 后台同步漂移吞掉取消点击 */}
            <Reanimated.View
              style={[styles.circleIslandSlot, editCancelMorphStyle]}
              pointerEvents={editRowInteractive ? 'auto' : 'none'}
              testID="cobrowser-edit-cancel-island"
            >
              <AnimatedCircleButton
                style={styles.circleIsland}
                onPress={() => {
                  if (isStandby) return;
                  if (props.handlersRef.current.ownerIdentity === props.ownerIdentity) {
                    props.handlersRef.current.onCancelAddressEditor(props.editSessionEpoch);
                  }
                }}
                iosSfSymbol={{ name: 'xmark', size: 16, color: colors.textPrimary }}
                accessible={editRowInteractive}
                accessibilityRole="button"
                accessibilityLabel="取消编辑网址"
                testID="cobrowser-address-cancel-btn"
              >
                <Ionicons
                  name="close"
                  size={20}
                  color={colors.textPrimary}
                  style={styles.dockIconGlyph20}
                />
              </AnimatedCircleButton>
            </Reanimated.View>
          </View>

          {/* 浏览态三浮岛（常驻预挂、固定 zIndex:2 不随状态翻转，彻底避免 Fabric 重排导致玻璃材质闪烁/消失） */}
          <Reanimated.View
            style={[styles.islandsRow, browseRowAnimStyle, styles.browseRowLayer]}
            pointerEvents={
              browseRowInteractive || collapseReexpandCatchable ? 'box-none' : 'none'
            }
            accessibilityElementsHidden={!browseRowInteractive}
            importantForAccessibility={browseRowInteractive ? 'auto' : 'no-hide-descendants'}
          >
            {/* ── 左侧浮岛：单圆钮复用 AnimatedCircleButton（同顶栏左右圆钮），双箭头胶囊复用 CrossPlatformGlassCapsule（同顶栏多按钮胶囊，绝不嵌套双层玻璃） ── */}
            <Reanimated.View
              style={[styles.navIslandAnimWrap, styles.sideIslandLayer, leftIslandMorphStyle]}
              pointerEvents={browseRowInteractive ? 'auto' : 'none'}
              testID="cobrowser-nav-island"
            >
              {navMode === 'dual_arrows' ? (
                <CrossPlatformGlassCapsule
                  glassStyle={styles.navIslandGlass}
                  fallbackStyle={[styles.islandSurfaceFallback, styles.navIslandSurface]}
                  cornerRadius={COBROWSER_ISLAND_HEIGHT / 2}
                  interactive
                  pressScale={1.08}
                  testID="cobrowser-left-island"
                >
                  <View style={styles.navDualRow} testID="cobrowser-nav-capsule">
                    <Pressable
                      style={({ pressed }) => [
                        styles.navDualHalf,
                        !props.canGoBack && styles.iconBtnDisabled,
                        pressed && props.canGoBack && styles.capsuleIconPressed,
                      ]}
                      onPress={() => {
                        if (isDockActionCurrent()) props.handlersRef.current.onGoBack();
                      }}
                      disabled={!props.canGoBack}
                      accessibilityRole="button"
                      accessibilityLabel="后退"
                      testID="cobrowser-back-btn"
                    >
                      <Ionicons
                        name="chevron-back"
                        size={19}
                        color={props.canGoBack ? colors.textPrimary : colors.placeholder}
                        style={styles.dockChevronBack19}
                      />
                    </Pressable>
                    <View style={styles.navDualDivider} />
                    <Pressable
                      style={({ pressed }) => [
                        styles.navDualHalf,
                        !props.canGoForward && styles.iconBtnDisabled,
                        pressed && props.canGoForward && styles.capsuleIconPressed,
                      ]}
                      onPress={() => {
                        if (isDockActionCurrent()) props.handlersRef.current.onGoForward();
                      }}
                      disabled={!props.canGoForward}
                      accessibilityRole="button"
                      accessibilityLabel="前进"
                      testID="cobrowser-forward-btn"
                    >
                      <Ionicons
                        name="chevron-forward"
                        size={19}
                        color={props.canGoForward ? colors.textPrimary : colors.placeholder}
                        style={styles.dockChevronForward19}
                      />
                    </Pressable>
                  </View>
                </CrossPlatformGlassCapsule>
              ) : navMode === 'expand_trigger' ? (
                <View style={styles.circleIslandSlot} testID="cobrowser-left-island">
                  <AnimatedCircleButton
                    style={styles.circleIsland}
                    onPress={() => {
                      if (isDockActionCurrent()) props.handlersRef.current.onExpandNavArrows();
                    }}
                    iosSfSymbol={{
                      name: 'chevron.backward',
                      size: 16,
                      color: colors.textPrimary,
                    }}
                    accessible={browseRowInteractive}
                    accessibilityRole="button"
                    accessibilityLabel="展开后退与前进选项"
                    accessibilityHint="存在前进历史，点击展开后退与前进双箭头"
                    testID="cobrowser-nav-expand-btn"
                  >
                    <Ionicons
                      name="chevron-back"
                      size={20}
                      color={colors.textPrimary}
                      style={styles.dockChevronBack20}
                    />
                  </AnimatedCircleButton>
                </View>
              ) : navMode === 'direct_forward' ? (
                <View style={styles.circleIslandSlot} testID="cobrowser-left-island">
                  <AnimatedCircleButton
                    style={styles.circleIsland}
                    onPress={() => {
                      if (isDockActionCurrent()) props.handlersRef.current.onGoForward();
                    }}
                    iosSfSymbol={{
                      name: 'chevron.forward',
                      size: 16,
                      color: colors.textPrimary,
                    }}
                    accessible={browseRowInteractive}
                    accessibilityRole="button"
                    accessibilityLabel="前进"
                    testID="cobrowser-forward-btn"
                  >
                    <Ionicons
                      name="chevron-forward"
                      size={20}
                      color={colors.textPrimary}
                      style={styles.dockChevronForward20}
                    />
                  </AnimatedCircleButton>
                </View>
              ) : (
                <View style={styles.circleIslandSlot} testID="cobrowser-left-island">
                  <AnimatedCircleButton
                    style={styles.circleIsland}
                    onPress={() => {
                      if (!isDockActionCurrent()) return;
                      if (props.canGoBack) {
                        props.handlersRef.current.onGoBack();
                      } else {
                        props.handlersRef.current.onReload();
                      }
                    }}
                    iosSfSymbol={{
                      name: 'chevron.backward',
                      size: 16,
                      color: colors.textPrimary,
                    }}
                    accessible={browseRowInteractive}
                    accessibilityRole="button"
                    accessibilityLabel={props.canGoBack ? '后退' : '刷新网页'}
                    testID="cobrowser-back-btn"
                  >
                    <Ionicons
                      name="chevron-back"
                      size={20}
                      color={colors.textPrimary}
                      style={styles.dockChevronBack20}
                    />
                  </AnimatedCircleButton>
                </View>
              )}
            </Reanimated.View>

            {/* ── 中间浮岛：菜单 ≡ + 居中地址编辑区 + 刷新/停止（Safari 式居中真实宽度连续舒展，复用 AnimatedBouncyGlassCard） ── */}
            <Reanimated.View
              style={[
                styles.centerIslandFlexWrap,
                styles.centerIslandCentered,
                styles.centerIslandLayer,
                centerIslandMorphStyle,
              ]}
              onLayout={handleCenterSlotLayout}
              pointerEvents={
                browseRowInteractive || collapseReexpandCatchable ? 'box-none' : 'none'
              }
            >
              <CrossPlatformGlassCapsule
                glassStyle={styles.centerAddressIslandGlass}
                fallbackStyle={[styles.islandSurfaceFallback, styles.centerAddressIsland]}
                cornerRadius={COBROWSER_ISLAND_HEIGHT / 2}
                interactive
                pressScale={1.04}
                onPress={() => {
                  if (!isDockActionCurrent()) return;
                  if (!props.handlersRef.current.isToolbarOpen()) {
                    props.handlersRef.current.onReexpandToolbar();
                  }
                }}
                testID="cobrowser-center-island"
              >
                <View style={styles.centerAddressStage}>
                  {/* 折叠态标题交叉淡出层：展开首帧像素级承接 TabIndicator 小胶囊文字，平滑溶出 */}
                  {collapsedPillLabel ? (
                    <Reanimated.View
                      style={[styles.collapsedPillLabelOverlay, collapsedLabelFadeStyle]}
                      pointerEvents="none"
                    >
                      <Ionicons name="globe-outline" size={14} color={colors.textPrimary} />
                      <Text numberOfLines={1} style={styles.collapsedPillLabelText}>
                        {collapsedPillLabel}
                      </Text>
                    </Reanimated.View>
                  ) : null}

                  {/* 展开态地址栏定宽层：按满槽宽度固定居中排版，随外层胶囊平滑舒展自然显露，绝不逐帧重排截断跳字 */}
                  <View
                    style={[
                      styles.centerAddressRow,
                      centerSlotWidth > 0 ? { width: centerSlotWidth } : styles.centerAddressRowFull,
                    ]}
                    pointerEvents={browseRowInteractive ? 'auto' : 'none'}
                    onTouchStart={() => {
                      if (browseRowInteractive && isDockActionCurrent()) {
                        props.handlersRef.current.onToolbarInteract();
                      }
                    }}
                  >
                    <Reanimated.View style={centerChromeFadeStyle}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.centerSideBtn,
                          infoOpen && styles.iconBtnActive,
                          pressed && styles.capsuleIconPressed,
                        ]}
                        onPress={() => {
                          if (!isDockActionCurrent()) return;
                          if (!props.handlersRef.current.isToolbarOpen()) {
                            props.handlersRef.current.onReexpandToolbar();
                            return;
                          }
                          props.handlersRef.current.onToggleInfo();
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="浏览器菜单与网址信息"
                        testID="cobrowser-info-btn"
                      >
                        <Ionicons
                          name="menu-outline"
                          size={19}
                          color={infoOpen ? colors.textPrimary : colors.textSecondary}
                          style={styles.dockIconGlyph19}
                        />
                      </Pressable>
                    </Reanimated.View>

                    <Reanimated.View style={[styles.addressCenterFadeWrap, expandedAddressFadeStyle]}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.addressCenterHit,
                          pressed && styles.capsuleIconPressed,
                        ]}
                        onPress={() => {
                          if (!isDockActionCurrent()) return;
                          if (!props.handlersRef.current.isToolbarOpen()) {
                            props.handlersRef.current.onReexpandToolbar();
                            return;
                          }
                          props.handlersRef.current.onOpenAddressEditor();
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="编辑网址"
                        testID="cobrowser-address-bar"
                      >
                        <Ionicons
                          name={
                            props.isRemoteLan
                              ? 'wifi-outline'
                              : props.isCleartextHttp
                                ? 'warning-outline'
                                : 'lock-closed-outline'
                          }
                          size={12}
                          color={props.isCleartextHttp ? colors.textSecondary : colors.textMuted}
                        />
                        <Text style={styles.addressPillText} numberOfLines={1}>
                          {props.compactUrl}
                        </Text>
                      </Pressable>
                    </Reanimated.View>

                    <Reanimated.View style={centerChromeFadeStyle}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.centerSideBtn,
                          pressed && styles.capsuleIconPressed,
                        ]}
                        onPress={() => {
                          if (!isDockActionCurrent()) return;
                          if (!props.handlersRef.current.isToolbarOpen()) {
                            props.handlersRef.current.onReexpandToolbar();
                            return;
                          }
                          props.handlersRef.current.onReloadOrStop();
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={props.loading ? '停止加载' : '刷新网页'}
                        testID="cobrowser-reload-btn"
                      >
                        <Ionicons
                          name={props.loading ? 'close' : 'refresh'}
                          size={18}
                          color={colors.textPrimary}
                          style={styles.dockIconGlyph18}
                        />
                      </Pressable>
                    </Reanimated.View>

                    {props.loading ? (
                      <View
                        style={styles.dockProgressTrack}
                        pointerEvents="none"
                        testID="cobrowser-dock-progress"
                      >
                        <Reanimated.View style={[styles.dockProgressBar, dockProgressStyle]} />
                      </View>
                    ) : null}
                  </View>

                  {/* 收起动画中途反点承接层：必须置于 centerAddressRow 之后（最高兄弟层），确保点击收缩中的中心胶囊100%命中重展开而不被内部地址栏/按钮抢走 */}
                  {collapseReexpandCatchable ? (
                    <Pressable
                      style={styles.collapseReexpandCatchOverlay}
                      hitSlop={{ top: 8, bottom: 8, left: 10, right: 10 }}
                      onPress={() => {
                        if (isDockActionCurrent()) props.handlersRef.current.onReexpandToolbar();
                      }}
                      testID="cobrowser-collapse-reexpand-catch"
                    />
                  ) : null}
                </View>
              </CrossPlatformGlassCapsule>
            </Reanimated.View>

            {/* ── 右侧浮岛：向下箭头（复用 AnimatedCircleButton，与聊天页顶栏左右圆钮同一跨平台玻璃/弹簧组件） ── */}
            <Reanimated.View
              style={[styles.circleIslandSlot, styles.sideIslandLayer, rightIslandMorphStyle]}
              pointerEvents={browseRowInteractive ? 'auto' : 'none'}
              testID="cobrowser-right-island"
            >
              <AnimatedCircleButton
                style={styles.circleIsland}
                onPress={() => {
                  if (isDockActionCurrent()) props.handlersRef.current.onCollapseToolbar();
                }}
                iosSfSymbol={{ name: 'chevron.down', size: 16, color: colors.textPrimary }}
                accessible={browseRowInteractive}
                accessibilityRole="button"
                accessibilityLabel="收起浏览器工具栏"
                testID="cobrowser-collapse-btn"
              >
                <Ionicons
                  name="chevron-down"
                  size={20}
                  color={colors.textPrimary}
                  style={styles.dockChevronDown20}
                />
              </AnimatedCircleButton>
            </Reanimated.View>
          </Reanimated.View>

          {editRowInteractive && props.addressError ? (
            <View style={styles.addressErrorFloatingCard} pointerEvents="none">
              <Text style={styles.addressErrorText} testID="cobrowser-address-error">
                {props.addressError}
              </Text>
            </View>
          ) : null}
        </View>
      </Reanimated.View>
    </>
  );
}

export type CobrowserStatusPageProps = {
  accountKey?: string;
  hasSession: boolean;
  conversationId: string;
  workspaceVisible?: boolean;
  isFocused?: boolean;
  hasLoaded: boolean;
  loading: boolean;
  refreshing: boolean;
  authExpired: boolean;
  forbiddenError: string | null;
  error: string | null;
  deviceSummary: CobrowserDeviceSummary;
  onRefresh: () => void;
  topInset: number;
  viewportBottomInset: number;
};

type WebErrorState = {
  description: string;
  isAtsCleartext: boolean;
  httpsFallbackUrl: string | null;
};

type InlineNotice = {
  tone: 'info' | 'warn';
  text: string;
  actionLabel?: string;
  actionKind?: 'reopen_address_editor';
  onAction?: () => void;
};

type DeferredNavigationRequest = {
  url: string;
  ownerIdentity: string;
  instanceIdentity: string;
  kind: 'popup' | 'redirect';
};

type ProcessTerminatedState = {
  ownerIdentity: string;
  instanceIdentity: string;
  /** crash: Android didCrash=true；system_killed: Android didCrash=false；unknown: iOS 不区分崩溃或系统回收 */
  reason: 'crash' | 'system_killed' | 'unknown';
  lastUrl: string;
};

function nonLoadableIcon(tab: CobrowserTabItem): React.ComponentProps<typeof Ionicons>['name'] {
  switch (tab.urlInfo.kind) {
    case 'remote_loopback':
      return 'laptop-outline';
    case 'internal':
      return tab.urlInfo.isNewtab ? 'browsers-outline' : 'construct-outline';
    case 'credentials_embedded':
      return 'key-outline';
    case 'dangerous':
      return 'shield-outline';
    default:
      return 'globe-outline';
  }
}

function formatDeviceLine(tab: CobrowserTabItem): string {
  if (tab.urlInfo.kind === 'internal' && tab.urlInfo.isNewtab && tab.devices.length === 0) {
    return '桌面端通用默认页（未绑定特定电脑）';
  }
  if (tab.devices.length === 0) {
    return '来源设备：未记录或已退出（手机本机独立打开）';
  }
  if (tab.devices.length === 1) {
    const d = tab.devices[0];
    const statusText = d.known ? (d.online ? '在线' : '离线') : '未在线';
    return `来源设备：${d.deviceName}（${statusText}）`;
  }
  const onlineNames = tab.devices.filter((d) => d.online).map((d) => d.deviceName);
  if (onlineNames.length > 0) {
    return `来源设备：${onlineNames.join('、')} 在线（共 ${tab.devices.length} 台）`;
  }
  return `来源设备：${tab.devices.map((d) => d.deviceName).join('、')}（当前未在线）`;
}

function compactUrlLabel(rawUrl: string): string {
  const info = classifyCobrowserUrl(rawUrl);
  if (info.host) {
    try {
      const parsed = new URL(info.loadUrl || rawUrl);
      const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      return `${parsed.host}${path}`;
    } catch {
      return info.host;
    }
  }
  return info.displayUrl || rawUrl;
}

function isLikelyIosAtsError(code: unknown, description: string, isCleartextHttp: boolean): boolean {
  if (Platform.OS !== 'ios' || !isCleartextHttp) return false;
  if (code === -1022) return true;
  const lower = description.toLowerCase();
  return lower.includes('app transport security') || lower.includes('transport security');
}

function isAppStateForeground(state: AppStateStatus | null | undefined): boolean {
  return state !== 'background' && state !== 'inactive';
}

function CobrowserWebViewPageInner({
  tab,
  accountKey,
  conversationId = '',
  isFocused,
  workspaceVisible = true,
  retainedWebViewCount = 1,
  memoryWarningActive = false,
  onReleaseBackgroundTabs,
  onDismissMemoryWarning,
  deviceSummary,
  refreshError,
  refreshing = false,
  onRefreshTabs,
  onLiveTitleChange,
  onTopChromeThemeChange,
  onAddressEditingChange,
  onWebInputFocusChange,
  composerFocused = false,
  onRequestEditingSpace,
  kbAnimHeight,
  hostHeight: hostHeightProp = 0,
  bottomSafeInset = 0,
  followKeyboardWhenEditing = false,
  renderDockInHost = false,
  onBottomDockPropsChange,
  toolbarToggleNonce = 0,
  toolbarProgressSV: externalToolbarProgressSV,
  toolbarTargetSV: externalToolbarTargetSV,
  collapsedPillWidthSV,
  collapsedPillOffsetXSV,
  collapsedPillLabel,
  editProgressSV: externalEditProgressSV,
  sheetTopY,
  sheetTopYMax = 0,
  settledSheetTopY,
  topInset,
  viewportBottomInset,
  sheetBottomInset,
}: CobrowserWebViewPageProps) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);

  const [appState, setAppState] = useState<AppStateStatus>(AppState.currentState || 'active');
  const isAppActive = isAppStateForeground(appState);
  const isPageActive = workspaceVisible && isFocused && isAppActive;
  const canLoad = canLoadCobrowserTabInWebView(tab);
  const canonicalLoadUrl = canLoad ? tab.urlInfo.loadUrl : null;

  const ownerIdentity = `${accountKey}::${conversationId}::${tab.key}`;

  const webViewRef = useRef<WebView | null>(null);
  const lastWebViewInstanceRef = useRef<WebView | null>(null);
  const addressInputRef = useRef<TextInput | null>(null);
  /** 因极端空间压缩被迫收起编辑时保留的用户输入草稿（按 ownerIdentity + 原 URL 隔离，绝不跨账号/跨会话串味）。 */
  const preservedDraftRef = useRef<{
    ownerIdentity: string;
    baseUrl: string;
    draft: string;
  } | null>(null);
  const setWebViewRef = useCallback((node: WebView | null) => {
    if (node) {
      lastWebViewInstanceRef.current = node;
    }
    webViewRef.current = node;
  }, []);
  const lastCanonicalUrlRef = useRef<string | null>(canonicalLoadUrl);

  const [activeLoadUrl, setActiveLoadUrl] = useState<string | null>(canonicalLoadUrl);
  const [currentUrl, setCurrentUrl] = useState<string>(canonicalLoadUrl || tab.urlInfo.displayUrl);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(Boolean(canonicalLoadUrl));
  const progressSV = useSharedValue(0);
  const floatingProgressStyle = useAnimatedStyle(
    () => ({
      width: `${Math.max(8, Math.round(progressSV.value * 100))}%`,
    }),
    [progressSV],
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [webError, setWebError] = useState<WebErrorState | null>(null);
  const [userNavigatedLocally, setUserNavigatedLocally] = useState(false);
  const [pendingRemoteUrl, setPendingRemoteUrl] = useState<string | null>(null);
  const [pendingDeferredNav, setPendingDeferredNav] = useState<DeferredNavigationRequest | null>(
    null,
  );
  const [processTerminated, setProcessTerminated] = useState<ProcessTerminatedState | null>(null);

  // 底部展开三浮岛工具栏（默认收起，点击当前网站小胶囊原地展开；网页交互或点右侧向下箭头收起；无定时自动收起）
  const [toolbarOpen, setToolbarOpen] = useState(false);
  const [navExpanded, setNavExpanded] = useState(false);
  const [addressEditing, setAddressEditing] = useState(false);
  const [addressEditClosing, setAddressEditClosing] = useState(false);
  const [addressDraft, setAddressDraft] = useState('');
  const [addressError, setAddressError] = useState<string | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const toolbarOpenRef = useRef(toolbarOpen);
  toolbarOpenRef.current = toolbarOpen;
  const navExpandedRef = useRef(navExpanded);
  navExpandedRef.current = navExpanded;
  const localToolbarProgressSV = useSharedValue(0);
  const activeToolbarProgressSV = externalToolbarProgressSV ?? localToolbarProgressSV;
  const localToolbarTargetSV = useSharedValue(0);
  const activeToolbarTargetSV = externalToolbarTargetSV ?? localToolbarTargetSV;
  const editTransitionControlRef = useRef<CobrowserEditTransitionControl | null>(null);
  const handleEditTransitionClosed = useCallback(() => {
    if (!mountedRef.current) return;
    setAddressEditClosing(false);
    if (!addressEditingRef.current) {
      setAddressDraft('');
    }
  }, []);
  useEffect(() => {
    if (!addressEditClosing) return;
    // 兜底保护：若键盘退出动画被 IME/硬件键盘/切页中断未回调 onClosed，650ms 后强制复位，
    // 绝不允许 addressEditClosing 永久停在 true 导致整行底栏 pointerEvents='none' 锁死。
    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      editTransitionControlRef.current?.reset();
      setAddressEditClosing(false);
      if (!addressEditingRef.current) {
        setAddressDraft('');
      }
    }, 650);
    return () => clearTimeout(timer);
  }, [addressEditClosing]);
  const webScrollBaselineYRef = useRef<number | null>(null);
  const [ephemeralNotice, setEphemeralNotice] = useState<InlineNotice | null>(null);
  const [dismissedContextHint, setDismissedContextHint] = useState(false);
  const [dismissedAdvisoryCount, setDismissedAdvisoryCount] = useState(0);
  // 每标签独立的网页采样背景色（绑定到账号+会话+WebView实例+真实文档世代，避免 A→B 迟到消息、同 URL 重载旧消息、iframe 或切账号覆盖）
  const docEpochSeqRef = useRef(1);
  const createDocumentBinding = useCallback(
    (
      nextUrl: string,
      opts: { pending: boolean; preserveInitialPath?: boolean },
      prevBinding?: CobrowserDocumentThemeBinding | null,
    ): CobrowserDocumentThemeBinding => {
      docEpochSeqRef.current += 1;
      const epoch = docEpochSeqRef.current;
      const info = extractHttpOriginAndPath(nextUrl);
      const expectedOrigin = info?.origin ?? '';
      const expectedPath = info?.pathname ?? '';
      const expectedFullUrl = info?.normalizedFullUrl ?? '';
      const initialDocPath =
        opts.preserveInitialPath &&
        prevBinding &&
        prevBinding.expectedOrigin &&
        prevBinding.expectedOrigin === expectedOrigin
          ? prevBinding.initialDocPath
          : expectedPath;
      const rand = Math.random().toString(36).slice(2, 10);
      return {
        docEpoch: epoch,
        token: `d${epoch}_${rand}`,
        expectedOrigin,
        expectedPath,
        expectedFullUrl,
        initialDocPath,
        navigationPending: opts.pending,
      };
    },
    [],
  );
  const docThemeBindingRef = useRef<CobrowserDocumentThemeBinding>(
    (() => {
      const info = extractHttpOriginAndPath(canonicalLoadUrl || '');
      return {
        docEpoch: 1,
        token: `d1_${Math.random().toString(36).slice(2, 10)}`,
        expectedOrigin: info?.origin ?? '',
        expectedPath: info?.pathname ?? '',
        expectedFullUrl: info?.normalizedFullUrl ?? '',
        initialDocPath: info?.pathname ?? '',
        navigationPending: true,
      };
    })(),
  );
  const [sampledSurfaceState, setSampledSurfaceState] = useState<{
    ownerIdentity: string;
    instanceIdentity: string;
    docEpoch: number;
    surface: CobrowserSampledSurface | null;
    pageCanvas?: CobrowserSampledPageCanvas | null;
  }>({
    ownerIdentity,
    instanceIdentity: `${ownerIdentity}::0`,
    docEpoch: 1,
    surface: null,
    pageCanvas: null,
  });

  const hostHeightSV = useSharedValue(0);
  const barHeightSV = useSharedValue(COBROWSER_DOCK_DEFAULT_BAR_HEIGHT);
  const bannerHeightSV = useSharedValue(COBROWSER_BANNER_CLEARANCE_HEIGHT);
  const [bannerHeightMeasured, setBannerHeightMeasured] = useState(
    COBROWSER_BANNER_CLEARANCE_HEIGHT,
  );
  const bannerVisibleSV = useSharedValue(false);
  const toolbarOpenSV = useSharedValue(toolbarOpen);
  const infoOpenSV = useSharedValue(infoOpen);
  const addressEditingSV = useSharedValue(addressEditing);
  const isPageActiveSV = useSharedValue(isPageActive);
  const editingSpaceSnapInFlightSV = useSharedValue(false);
  toolbarOpenSV.value = toolbarOpen;
  infoOpenSV.value = infoOpen;
  addressEditingSV.value = addressEditing;
  isPageActiveSV.value = isPageActive;
  const fallbackSheetTopYSV = useSharedValue(0);
  const activeSheetTopY = sheetTopY ?? fallbackSheetTopYSV;
  const hasSheetTopY = Boolean(sheetTopY);
  const [bannerUnoccluded, setBannerUnoccluded] = useState<boolean>(
    () =>
      computeCobrowserBannerVisibility({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY,
        bannerHeight: COBROWSER_BANNER_CLEARANCE_HEIGHT,
      }).unoccluded,
  );
  const editingSpaceSnapGuardRef = useRef(createSheetSnapInFlightGuard());
  const lastSnapStartSheetYRef = useRef<number | null>(null);
  const crampedGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearCrampedGraceTimer = useCallback(() => {
    if (crampedGraceTimerRef.current !== null) {
      clearTimeout(crampedGraceTimerRef.current);
      crampedGraceTimerRef.current = null;
    }
  }, []);
  const handleSettleSnapGuard = useCallback(() => {
    lastSnapStartSheetYRef.current = null;
    editingSpaceSnapInFlightSV.value = false;
    editingSpaceSnapGuardRef.current.settle();
  }, [editingSpaceSnapInFlightSV]);
  const requestEditingSpaceSafely = useCallback(() => {
    if (!hasSheetTopY || typeof onRequestEditingSpace !== 'function') return false;
    if (activeSheetTopY.value >= sheetTopYMax - 12) {
      handleSettleSnapGuard();
      return false;
    }
    return editingSpaceSnapGuardRef.current.tryStart(() => {
      editingSpaceSnapInFlightSV.value = true;
      lastSnapStartSheetYRef.current = activeSheetTopY.value;
      onRequestEditingSpace();
    });
  }, [
    hasSheetTopY,
    onRequestEditingSpace,
    activeSheetTopY,
    sheetTopYMax,
    handleSettleSnapGuard,
    editingSpaceSnapInFlightSV,
  ]);
  const handleBannerLayout = useCallback(
    (e: { nativeEvent: { layout: { height: number } } }) => {
      const h = e.nativeEvent.layout.height;
      if (Number.isFinite(h) && h > 0) {
        bannerHeightSV.value = h;
        setBannerHeightMeasured((prev) => (Math.abs(prev - h) >= 0.5 ? h : prev));
      }
    },
    [bannerHeightSV],
  );
  const handleContainerLayout = useCallback(
    (e: { nativeEvent: { layout: { height: number } } }) => {
      const nextH = e.nativeEvent.layout.height;
      if (Number.isFinite(nextH) && nextH >= 0) {
        hostHeightSV.value = nextH;
      }
    },
    [hostHeightSV],
  );
  const handleToolbarCardLayout = useCallback(
    (e: { nativeEvent: { layout: { height: number } } }) => {
      const h = e.nativeEvent.layout.height;
      if (Number.isFinite(h) && h > 0) {
        barHeightSV.value = h;
      }
    },
    [barHeightSV],
  );

  const instanceIdentity = `${ownerIdentity}::${reloadNonce}`;
  const actionFingerprint = `${ownerIdentity}|${canLoad ? '1' : '0'}|${tab.provenance}|${tab.generation}|${tab.canonicalRevision}|${tab.rawUrl}|${tab.urlInfo.loadUrl ?? ''}`;

  const mountedRef = useRef(true);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const canGoBackRef = useRef(canGoBack);
  canGoBackRef.current = canGoBack;
  const canGoForwardRef = useRef(canGoForward);
  canGoForwardRef.current = canGoForward;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  // addressEditingRef / addressDraftRef 由全部写入口同步维护，禁止在 render 体无条件回写旧 state，
  // 从而保证同 React 批次内的 onChangeText -> onSubmitEditing / 取消 / 切换绝不读到过期值。
  const addressEditingRef = useRef(addressEditing);
  const addressDraftRef = useRef(addressDraft);
  const infoOpenRef = useRef(infoOpen);
  infoOpenRef.current = infoOpen;
  const workspaceVisibleRef = useRef(workspaceVisible);
  workspaceVisibleRef.current = workspaceVisible;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const canLoadRef = useRef(canLoad);
  canLoadRef.current = canLoad;
  const ownerIdentityRef = useRef(ownerIdentity);
  ownerIdentityRef.current = ownerIdentity;
  const instanceIdentityRef = useRef(instanceIdentity);
  instanceIdentityRef.current = instanceIdentity;
  const activeLoadUrlRef = useRef(activeLoadUrl);
  activeLoadUrlRef.current = activeLoadUrl;
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const webErrorRef = useRef(webError);
  webErrorRef.current = webError;
  const pendingDeferredNavRef = useRef(pendingDeferredNav);
  pendingDeferredNavRef.current = pendingDeferredNav;
  const processTerminatedRef = useRef(processTerminated);
  processTerminatedRef.current = processTerminated;
  const isPageActiveRef = useRef(isPageActive);
  isPageActiveRef.current = isPageActive;
  const prevPageActiveRef = useRef(isPageActive);
  const pausedMediaWhileInactiveRef = useRef(!isPageActive);

  // 地址编辑会话代次：每次进入/退出/取消/提交/切换账号或撤权时同步递增，
  // 彻底阻断中途取消后或跨编辑会话/跨账号的异步旧输入/提交事件污染当前会话。
  const editSessionEpochRef = useRef(0);
  // 授权/归属/URL代次：只要账号、会话、标签、可加载授权状态、provenance、generation、revision 或 URL 任一变化即同步递增，
  // 彻底阻断旧按钮闭包跨账号、跨会话、跨撤权恢复或跨 URL 变更重放。
  const lastActionFingerprintRef = useRef(actionFingerprint);
  const authEpochRef = useRef(0);
  if (lastActionFingerprintRef.current !== actionFingerprint) {
    lastActionFingerprintRef.current = actionFingerprint;
    authEpochRef.current += 1;
    if (!canLoad) {
      editSessionEpochRef.current += 1;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      preservedDraftRef.current = null;
    }
  }
  // 渲染进程退出/恢复代次：进程退出或恢复时同步递增，阻断退出前渲染的旧按钮闭包在崩溃后重建 WebView。
  const processExitEpochRef = useRef(0);
  // 响应再次点击底部当前网站胶囊的去重游标（放在 ownerIdentity 切换守卫之前，确保切账号/会话同步清零）
  const lastToolbarToggleNonceRef = useRef(toolbarToggleNonce);

  // 渲染期同步失效守卫：账号 / 会话 / 标签身份变化时立刻清除旧延迟弹窗与旧进程退出态
  const lastOwnerIdentityRef = useRef(ownerIdentity);
  if (lastOwnerIdentityRef.current !== ownerIdentity) {
    lastOwnerIdentityRef.current = ownerIdentity;
    lastCanonicalUrlRef.current = canonicalLoadUrl;
    lastToolbarToggleNonceRef.current = 0;
    processExitEpochRef.current += 1;
    editSessionEpochRef.current += 1;
    processTerminatedRef.current = null;
    pendingDeferredNavRef.current = null;
    webErrorRef.current = null;
    addressEditingRef.current = false;
    addressEditingSV.value = false;
    addressDraftRef.current = '';
    toolbarOpenRef.current = false;
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    setActiveLoadUrl(canonicalLoadUrl);
    setCurrentUrl(canonicalLoadUrl || tab.urlInfo.displayUrl);
    setCanGoBack(false);
    setCanGoForward(false);
    setLoading(Boolean(canonicalLoadUrl));
    setWebError(null);
    setUserNavigatedLocally(false);
    setPendingRemoteUrl(null);
    setPendingDeferredNav(null);
    setProcessTerminated(null);
    setEphemeralNotice(null);
    setToolbarOpen(false);
    setNavExpanded(false);
    setAddressEditing(false);
    setAddressDraft('');
    setAddressError(null);
    setInfoOpen(false);
    preservedDraftRef.current = null;
    lastSnapStartSheetYRef.current = null;
    editingSpaceSnapGuardRef.current.settle();
    addressInputRef.current?.blur();
    const nextBinding = createDocumentBinding(canonicalLoadUrl || '', { pending: true });
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
  }
  const renderAuthEpoch = authEpochRef.current;
  const renderProcessExitEpoch = processExitEpochRef.current;
  const renderEditSessionEpoch = editSessionEpochRef.current;

  // 响应点击底部当前网站胶囊：原地展开/收起三浮岛浏览器工具栏（仅前台活跃、可加载且渲染进程存活时生效）
  useEffect(() => {
    if (toolbarToggleNonce <= 0) {
      lastToolbarToggleNonceRef.current = 0;
      return;
    }
    if (toolbarToggleNonce === lastToolbarToggleNonceRef.current) return;
    lastToolbarToggleNonceRef.current = toolbarToggleNonce;
    if (!canLoadRef.current || !isPageActiveRef.current || processTerminatedRef.current !== null) {
      return;
    }
    if (toolbarOpenRef.current) {
      if (addressEditingRef.current) {
        editSessionEpochRef.current += 1;
        editTransitionControlRef.current?.request(-1);
        addressInputRef.current?.blur();
        Keyboard.dismiss();
        setAddressEditClosing(true);
      }
      toolbarOpenRef.current = false;
      toolbarOpenSV.value = false;
      navExpandedRef.current = false;
      webScrollBaselineYRef.current = null;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      setToolbarOpen(false);
      setNavExpanded(false);
      setAddressEditing(false);
      setAddressError(null);
      setInfoOpen(false);
      return;
    }
    if (hasSheetTopY) {
      const dockNow = computeCobrowserDockLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: barHeightSV.value,
        infoOpen: false,
        addressEditing: false,
      });
      if (!dockNow.visible) {
        // 极端压缩（连单行 44pt 工具栏都放不下）时保持小胶囊可见并即时回弹共享进度，绝不隐藏点点进入不可见空洞
        activeToolbarTargetSV.value = 0;
        activeToolbarProgressSV.value = withSpring(0, COBROWSER_TOOLBAR_SPRING);
        return;
      }
    }
    toolbarOpenRef.current = true;
    toolbarOpenSV.value = true;
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    setNavExpanded(false);
    setToolbarOpen(true);
  }, [
    toolbarToggleNonce,
    toolbarOpenSV,
    addressEditingSV,
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    barHeightSV,
    activeToolbarTargetSV,
    activeToolbarProgressSV,
  ]);

  // 驱动与 TabIndicator 共享的 UI 线程 toolbarProgressSV（0 ↔ 1 弹簧对称过渡；失焦/切会话/失权立即复位 0，绝不播放旧页动画；
  // 仅曾为当前活跃驱动页的失活过渡才复位共享 SV，避免后台驻留页无关重渲误杀前台活跃页的展开动画；
  // 若首帧点击回调已启动同一目标态弹簧则不重复 cancelAnimation，消除 1-2 帧速度归零停顿并保留快速反点动量）
  const wasToolbarDriverRef = useRef(isPageActive);
  useEffect(() => {
    const canDrive = isPageActive && canLoad && processTerminated === null;
    if (!canDrive) {
      if (wasToolbarDriverRef.current) {
        wasToolbarDriverRef.current = false;
        cancelAnimation(activeToolbarProgressSV);
        activeToolbarTargetSV.value = 0;
        activeToolbarProgressSV.value = 0;
      }
      return;
    }
    wasToolbarDriverRef.current = true;
    const target = toolbarOpen ? 1 : 0;
    if (activeToolbarTargetSV.value === target) {
      return;
    }
    activeToolbarTargetSV.value = target;
    activeToolbarProgressSV.value = withSpring(target, COBROWSER_TOOLBAR_SPRING);
  }, [
    isPageActive,
    canLoad,
    processTerminated,
    toolbarOpen,
    ownerIdentity,
    activeToolbarProgressSV,
    activeToolbarTargetSV,
  ]);

  // 失焦、收起工作区、权限撤销或 App 退后台时立即取消尚未执行的原生刷新排队命令，并收起底部工具栏与编辑/菜单/双箭头态
  useEffect(() => {
    if (!isPageActive || !canLoad || processTerminated !== null) {
      activeNativeReloadRef.current = null;
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
    }
    if (!isPageActive || !canLoad) {
      if (addressEditingRef.current || !canLoad) {
        editSessionEpochRef.current += 1;
      }
      if (addressEditingRef.current) {
        addressInputRef.current?.blur();
      }
      editTransitionControlRef.current?.reset();
      if (!canLoad) {
        preservedDraftRef.current = null;
      }
      handleSettleSnapGuard();
      toolbarOpenRef.current = false;
      toolbarOpenSV.value = false;
      navExpandedRef.current = false;
      webScrollBaselineYRef.current = null;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      setToolbarOpen(false);
      setNavExpanded(false);
      setAddressEditing(false);
      setAddressEditClosing(false);
      setAddressDraft('');
      setAddressError(null);
      setInfoOpen(false);
    }
  }, [
    isPageActive,
    canLoad,
    processTerminated,
    toolbarOpenSV,
    addressEditingSV,
    handleSettleSnapGuard,
  ]);

  // 前进历史消失或工具栏收起时自动合拢左侧双箭头胶囊
  useEffect(() => {
    if ((!canGoForward || !toolbarOpen) && navExpanded) {
      navExpandedRef.current = false;
      setNavExpanded(false);
    }
  }, [canGoForward, toolbarOpen, navExpanded]);

  useEffect(
    () => () => {
      clearCrampedGraceTimer();
      handleSettleSnapGuard();
    },
    [clearCrampedGraceTimer, handleSettleSnapGuard],
  );

  // 监测顶部提示条是否处于真实无遮挡、可命中点击的安全区（严格位于底部全宽标签触摸条与实色渐变之上）。
  // 当宿主提供停稳态 settledSheetTopY 时，提示条挂载与网页舞台顶沿起点在拖拽期间保持冻结，
  // 待抽屉停稳后随 settledViewportLayout 一次性同步，避免拖拽中途提示条挂载/移除推挤网页舞台重排。
  const hasSettledSheetTopY =
    typeof settledSheetTopY === 'number' && Number.isFinite(settledSheetTopY);
  useAnimatedReaction(
    () => {
      if (hasSettledSheetTopY || !isPageActiveSV.value) return true;
      return computeCobrowserBannerVisibility({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY,
        bannerHeight: bannerHeightSV.value,
      }).unoccluded;
    },
    (nextUnoccluded, prevUnoccluded) => {
      if (hasSettledSheetTopY || !isPageActiveSV.value) return;
      if (nextUnoccluded !== prevUnoccluded) {
        runOnJS(setBannerUnoccluded)(nextUnoccluded);
      }
    },
    [hasSettledSheetTopY, hasSheetTopY, sheetTopYMax, topInset],
  );

  useEffect(() => {
    if (hasSettledSheetTopY) return;
    const nextUnoccluded = computeCobrowserBannerVisibility({
      sheetTopY: activeSheetTopY.value,
      sheetTopYMax,
      topInset,
      hasSheetTopY,
      bannerHeight: bannerHeightSV.value,
    }).unoccluded;
    setBannerUnoccluded((prev) => (prev === nextUnoccluded ? prev : nextUnoccluded));
  }, [hasSettledSheetTopY, hasSheetTopY, activeSheetTopY, sheetTopYMax, topInset, bannerHeightSV]);

  // sheet 抵达最低档或被用户向上反向拖拽中断时，及时恢复幂等在途保护
  const handleInspectSnapProgress = useCallback(
    (sheetY: number) => {
      if (!editingSpaceSnapGuardRef.current.isInFlight()) return;
      const startY = lastSnapStartSheetYRef.current;
      const reachedPeek = sheetY >= sheetTopYMax - 12;
      const reversedUpward = startY !== null && sheetY < startY - 12;
      if (reachedPeek || reversedUpward) {
        handleSettleSnapGuard();
      }
    },
    [sheetTopYMax, handleSettleSnapGuard],
  );

  useAnimatedReaction(
    () => (hasSheetTopY && editingSpaceSnapInFlightSV.value ? activeSheetTopY.value : -1),
    (y, prevY) => {
      if (hasSheetTopY && editingSpaceSnapInFlightSV.value && y >= 0 && y !== prevY) {
        runOnJS(handleInspectSnapProgress)(y);
      }
    },
    [hasSheetTopY, handleInspectSnapProgress],
  );

  /**
   * 极窄空间安全退出编辑：当实时可用高度不足以完整呈现地址栏时，绝不把已聚焦输入框与取消按钮
   * 隐藏在 0 高度容器里锁死用户；而是保留草稿、释放输入焦点并收起键盘、尝试幂等降 sheet 恢复真实空间、
   * 立即退出编辑态恢复底部点点；提示条仅在真实无遮挡安全区出现，且绝不自动重开编辑，彻底杜绝循环震荡。
   */
  const handleForceExitEditingForCrampedSpace = useCallback(() => {
    clearCrampedGraceTimer();
    if (!mountedRef.current || !addressEditingRef.current) return;
    const liveBaseUrl = currentUrlRef.current || activeLoadUrlRef.current || '';
    const liveDraft = addressDraftRef.current;
    if (liveDraft && liveDraft !== liveBaseUrl) {
      preservedDraftRef.current = {
        ownerIdentity: ownerIdentityRef.current,
        baseUrl: liveBaseUrl,
        draft: liveDraft,
      };
    }
    editTransitionControlRef.current?.reset();
    addressInputRef.current?.blur();
    Keyboard.dismiss();
    requestEditingSpaceSafely();
    editSessionEpochRef.current += 1;
    toolbarOpenRef.current = false;
    toolbarOpenSV.value = false;
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    addressEditingRef.current = false;
    addressEditingSV.value = false;
    addressDraftRef.current = '';
    setToolbarOpen(false);
    setNavExpanded(false);
    setInfoOpen(false);
    setAddressEditing(false);
    setAddressEditClosing(false);
    setAddressDraft('');
    setAddressError(null);
    const noticeText = '当前可视空间不足，已收起网址编辑并保留输入草稿。';
    setEphemeralNotice({
      tone: 'info',
      text: noticeText,
      actionLabel: '继续编辑',
      actionKind: 'reopen_address_editor',
    });
    AccessibilityInfo.announceForAccessibility?.(noticeText);
  }, [clearCrampedGraceTimer, toolbarOpenSV, addressEditingSV, requestEditingSpaceSafely]);

  const handleCollapseToolbarForCrampedSpace = useCallback(() => {
    if (!mountedRef.current || !toolbarOpenRef.current || addressEditingRef.current) return;
    toolbarOpenRef.current = false;
    toolbarOpenSV.value = false;
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    setToolbarOpen(false);
    setNavExpanded(false);
    setInfoOpen(false);
  }, [toolbarOpenSV]);

  const fallbackKbHeightSV = useSharedValue(0);
  const activeKbHeightSV = kbAnimHeight ?? fallbackKbHeightSV;
  const composerFocusedRef = useRef(composerFocused);
  composerFocusedRef.current = composerFocused;
  /** 网页内可编辑控件（input/textarea/contenteditable/同源 iframe）与跨域 iframe 焦点状态（按 owner/instance 严格隔离）。
   *  `keyboardDismissed`: 软键盘收起但 DOM 仍持有焦点时置 true（临时恢复聊天区，绝不抹除 `focused`），
   *  待用户再次点击同一输入框（探针 `reengage` 或系统键盘重新弹起且 composer 未聚焦）时清回 false。 */
  const webInputFocusRef = useRef<{
    ownerIdentity: string;
    focused: boolean;
    crossOriginIframe: boolean;
    keyboardDismissed: boolean;
  }>({
    ownerIdentity,
    focused: false,
    crossOriginIframe: false,
    keyboardDismissed: false,
  });
  const [webInputFocusState, setWebInputFocusState] = useState<{
    ownerIdentity: string;
    focused: boolean;
    crossOriginIframe: boolean;
    keyboardDismissed: boolean;
  }>({ ownerIdentity, focused: false, crossOriginIframe: false, keyboardDismissed: false });
  const keyboardVisibleRef = useRef(false);
  const keyboardHideRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearKeyboardHideRecoveryTimer = useCallback(() => {
    if (keyboardHideRecoveryTimerRef.current !== null) {
      clearTimeout(keyboardHideRecoveryTimerRef.current);
      keyboardHideRecoveryTimerRef.current = null;
    }
  }, []);
  const updateWebInputFocusState = useCallback(
    (next: { focused: boolean; crossOriginIframe: boolean; keyboardDismissed?: boolean }) => {
      const normalized = {
        ownerIdentity: ownerIdentityRef.current,
        focused: next.focused,
        crossOriginIframe: next.crossOriginIframe,
        keyboardDismissed: next.focused ? Boolean(next.keyboardDismissed) : false,
      };
      const prev = webInputFocusRef.current;
      if (
        prev.ownerIdentity === normalized.ownerIdentity &&
        prev.focused === normalized.focused &&
        prev.crossOriginIframe === normalized.crossOriginIframe &&
        prev.keyboardDismissed === normalized.keyboardDismissed
      ) {
        return;
      }
      webInputFocusRef.current = normalized;
      if (!normalized.focused && !normalized.crossOriginIframe) {
        clearKeyboardHideRecoveryTimer();
      }
      setWebInputFocusState(normalized);
    },
    [clearKeyboardHideRecoveryTimer],
  );
  const resetWebInputFocus = useCallback(() => {
    updateWebInputFocusState({
      focused: false,
      crossOriginIframe: false,
      keyboardDismissed: false,
    });
  }, [updateWebInputFocusState]);

  const handleCrampedEditingTransition = useCallback(
    (cramped: boolean) => {
      if (!cramped) {
        clearCrampedGraceTimer();
        return;
      }
      if (!mountedRef.current || !addressEditingRef.current) return;
      // 若正在执行由点开编辑触发的降 sheet 过渡（sheet 尚在向 peek 下落），给 420ms 动画宽限期，
      // 防止键盘比 sheet 快一帧就误杀编辑态；宽限期满仍狭小或未在降 sheet 过渡中则立刻安全退出。
      const sheetDropInFlight =
        !followKeyboardWhenEditing &&
        editingSpaceSnapGuardRef.current.isInFlight() &&
        lastSnapStartSheetYRef.current !== null &&
        activeSheetTopY.value < sheetTopYMax - 12 &&
        sheetTopYMax - COBROWSER_DOCK_SHEET_EDIT_GAP - (topInset + COBROWSER_DOCK_TOP_MARGIN) >=
          Math.max(36, barHeightSV.value || COBROWSER_DOCK_DEFAULT_BAR_HEIGHT);
      if (sheetDropInFlight) {
        clearCrampedGraceTimer();
        crampedGraceTimerRef.current = setTimeout(() => {
          crampedGraceTimerRef.current = null;
          if (!mountedRef.current || !addressEditingRef.current) return;
          const effectiveHostH = hostHeightProp > 0 ? hostHeightProp : hostHeightSV.value;
          const recheck = computeCobrowserDockLayout({
            sheetTopY: activeSheetTopY.value,
            sheetTopYMax,
            topInset,
            hasSheetTopY: true,
            barHeight: barHeightSV.value,
            infoOpen: false,
            addressEditing: true,
            followKeyboardWhenEditing,
            keyboardHeight: Math.max(0, -activeKbHeightSV.value),
            hostHeight: effectiveHostH,
            bottomSafeInset,
          });
          if (!recheck.visible) {
            handleForceExitEditingForCrampedSpace();
          }
        }, 420);
        return;
      }
      handleForceExitEditingForCrampedSpace();
    },
    [
      clearCrampedGraceTimer,
      followKeyboardWhenEditing,
      activeSheetTopY,
      sheetTopYMax,
      topInset,
      barHeightSV,
      hostHeightProp,
      hostHeightSV,
      activeKbHeightSV,
      bottomSafeInset,
      handleForceExitEditingForCrampedSpace,
    ],
  );

  // UI 线程逐帧监听（sheet 拖动 / 软键盘压缩 / 报错增高）：只要编辑态下真实可用空间不足即安全退出
  useAnimatedReaction(
    () => {
      if (
        !isPageActiveSV.value ||
        !addressEditingSV.value ||
        (!hasSheetTopY && !followKeyboardWhenEditing)
      ) {
        return false;
      }
      const effectiveHostH = hostHeightProp > 0 ? hostHeightProp : hostHeightSV.value;
      const dock = computeCobrowserDockLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY,
        barHeight: barHeightSV.value,
        infoOpen: false,
        addressEditing: true,
        followKeyboardWhenEditing,
        keyboardHeight: Math.max(0, -activeKbHeightSV.value),
        hostHeight: effectiveHostH,
        bottomSafeInset,
      });
      return !dock.visible;
    },
    (crampedWhileEditing, prevCramped) => {
      if (crampedWhileEditing !== prevCramped) {
        runOnJS(handleCrampedEditingTransition)(crampedWhileEditing);
      }
    },
    [
      hasSheetTopY,
      sheetTopYMax,
      topInset,
      hostHeightProp,
      bottomSafeInset,
      followKeyboardWhenEditing,
      handleCrampedEditingTransition,
    ],
  );

  // React 布局/属性变化兜底（旋转、topInset/sheetTopYMax 变更或无动画跳变）
  useEffect(() => {
    if (!addressEditing || (!hasSheetTopY && !followKeyboardWhenEditing)) return;
    const effectiveHostH = hostHeightProp > 0 ? hostHeightProp : hostHeightSV.value;
    const dock = computeCobrowserDockLayout({
      sheetTopY: activeSheetTopY.value,
      sheetTopYMax,
      topInset,
      hasSheetTopY,
      barHeight: barHeightSV.value,
      infoOpen: false,
      addressEditing: true,
      followKeyboardWhenEditing,
      keyboardHeight: Math.max(0, -activeKbHeightSV.value),
      hostHeight: effectiveHostH,
      bottomSafeInset,
    });
    if (!dock.visible) {
      handleCrampedEditingTransition(true);
    } else {
      clearCrampedGraceTimer();
    }
  }, [
    addressEditing,
    addressError,
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    hostHeightProp,
    hostHeightSV,
    activeKbHeightSV,
    bottomSafeInset,
    followKeyboardWhenEditing,
    barHeightSV,
    handleCrampedEditingTransition,
    clearCrampedGraceTimer,
  ]);

  // UI 线程与布局变化兜底：浏览态展开三浮岛时若抽屉拖入极端狭窄区（< 44pt 空间），自动收起回底部小胶囊，绝不令工具栏与点点同时消失
  useAnimatedReaction(
    () => {
      if (!isPageActiveSV.value || !toolbarOpenSV.value || addressEditingSV.value || !hasSheetTopY) {
        return false;
      }
      const dock = computeCobrowserDockLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: barHeightSV.value,
        infoOpen: false,
        addressEditing: false,
      });
      return !dock.visible;
    },
    (crampedWhileBrowsing, prevCramped) => {
      if (crampedWhileBrowsing && !prevCramped) {
        runOnJS(handleCollapseToolbarForCrampedSpace)();
      }
    },
    [hasSheetTopY, sheetTopYMax, topInset, handleCollapseToolbarForCrampedSpace],
  );

  useEffect(() => {
    if (!toolbarOpen || addressEditing || !hasSheetTopY) return;
    const dock = computeCobrowserDockLayout({
      sheetTopY: activeSheetTopY.value,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: barHeightSV.value,
      infoOpen: false,
      addressEditing: false,
    });
    if (!dock.visible) {
      handleCollapseToolbarForCrampedSpace();
    }
  }, [
    toolbarOpen,
    addressEditing,
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    barHeightSV,
    handleCollapseToolbarForCrampedSpace,
  ]);

  // 无定时自动收起：工具栏由用户点击小胶囊展开，在网页交互（点击/滚动）或点击右侧向下箭头时收起。

  // 当前标签与 App 深浅主题相容的顶部配色（加载出错 / 进程退出 / 不可加载 / 旧文档世代时回退为 null）
  const isCurrentSampledDoc =
    sampledSurfaceState.ownerIdentity === ownerIdentity &&
    sampledSurfaceState.instanceIdentity === instanceIdentity &&
    sampledSurfaceState.docEpoch === docThemeBindingRef.current.docEpoch;
  const currentSampledSurface = isCurrentSampledDoc ? sampledSurfaceState.surface : null;
  const currentSampledPageCanvas = isCurrentSampledDoc
    ? sampledSurfaceState.pageCanvas ?? null
    : null;
  const compatibleTopChrome = useMemo<CobrowserTopChromeTheme | null>(() => {
    if (!canLoad || !activeLoadUrl || webError !== null || processTerminated !== null) {
      return null;
    }
    return resolveCompatibleTopChromeTheme(currentSampledSurface, {
      appIsDark: isDark,
      headerForegroundHex: colors.textPrimary,
    });
  }, [canLoad, activeLoadUrl, webError, processTerminated, currentSampledSurface, isDark, colors.textPrimary]);
  const pageCanvasBg = useMemo(
    () =>
      resolveCobrowserPageCanvasBg(currentSampledPageCanvas, {
        loading,
        drawerBackgroundHex: colors.drawerBackground,
        appIsDark: isDark,
        hasError: webError !== null || processTerminated !== null,
      }),
    [currentSampledPageCanvas, loading, colors.drawerBackground, isDark, webError, processTerminated],
  );
  // 统一视口模型（不按页面 DOM 启发式分类、不做域名特判）：
  //  - 所有网页的 WebView 视口底沿均实时对齐当前聊天抽屉上沿（effectiveSheetY），与底部渐变遮罩 / TabIndicator 同源驱动；
  //  - iOS 26+ 支持原生 `WKWebView.obscuredContentInsets.bottom = 48pt`：为每个 WebView 实例分配不透明唯一 `nativeID`
  //    （不含账号/会话/URL 等敏感值），必须等原生精确命中唯一附着 `WKWebView` 并回读验证 `applied === true` 后才切至
  //    对偶 48pt 留白策略；任何查找失败/歧义/超时/模块缺失/卸载/失权/跨账号切换均立即取消旧操作并保守回退至 96pt；
  //  - iOS 15–18 / Android 安全回退至 `scrollBottomInset = 96pt`（iOS 原生 contentInset / Android 幂等尾块）+ 底部柔渐变与紧凑胶囊；
  //  - 极端压缩（< 24pt）：整体隐藏但不卸载 WebView，保护用户表单草稿与浏览历史。
  const usesNativeObscuredInsets = isCobrowserObscuredInsetsSupported();
  const viewportTestId = `cobrowser-web-viewport-${tab.key}`;
  const nativeTargetStateRef = useRef<{ instanceIdentity: string; targetId: string }>({
    instanceIdentity,
    targetId: createOpaqueCobrowserNativeTargetId(),
  });
  const nativeInsetReqSeqRef = useRef(0);
  const activeNativeRequestRef = useRef<{
    targetId: string;
    token: string;
    requestedBottom: number;
  } | null>(null);
  const activeNativeReloadRef = useRef<{
    targetId: string;
    token: string;
    observedLoadStartAfterDispatch: boolean;
    observedLoadFinishAfterDispatch: boolean;
  } | null>(null);
  const nativeAppliedBottomRef = useRef<{ targetId: string; bottom: number }>({
    targetId: nativeTargetStateRef.current.targetId,
    bottom: 0,
  });
  if (nativeTargetStateRef.current.instanceIdentity !== instanceIdentity) {
    nativeInsetReqSeqRef.current += 1;
    // 实例切换/重建：整实例取消旧 targetId 上全部在途 inset 与 reload 请求，并铸造全新不透明 ID（初始已写值为 0）
    cancelCobrowserObscuredBottomInset(nativeTargetStateRef.current.targetId, '');
    cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
    activeNativeRequestRef.current = null;
    activeNativeReloadRef.current = null;
    const nextTargetId = createOpaqueCobrowserNativeTargetId();
    nativeTargetStateRef.current = {
      instanceIdentity,
      targetId: nextTargetId,
    };
    nativeAppliedBottomRef.current = { targetId: nextTargetId, bottom: 0 };
  }
  const nativeViewportTargetId = nativeTargetStateRef.current.targetId;
  const effectiveSheetBottomInset =
    sheetBottomInset ?? Math.max(0, viewportBottomInset - COBROWSER_INDICATOR_RESERVE);
  const backgroundRetainedCount = Math.max(0, retainedWebViewCount - 1);
  const currentUrlInfo = useMemo(
    () => classifyCobrowserUrl(currentUrl || activeLoadUrl || ''),
    [currentUrl, activeLoadUrl],
  );
  const activeDeferredNav =
    pendingDeferredNav &&
    pendingDeferredNav.ownerIdentity === ownerIdentity &&
    pendingDeferredNav.instanceIdentity === instanceIdentity
      ? pendingDeferredNav
      : null;
  const activeProcessTerminated =
    processTerminated && processTerminated.ownerIdentity === ownerIdentity
      ? processTerminated
      : null;
  const showMemoryWarningBanner = memoryWarningActive && backgroundRetainedCount > 0;
  const showCountAdvisoryBanner =
    !memoryWarningActive &&
    retainedWebViewCount > COBROWSER_MEMORY_ADVISORY_THRESHOLD &&
    backgroundRetainedCount > 0 &&
    dismissedAdvisoryCount < retainedWebViewCount;
  const hasActiveBanner = Boolean(
    showMemoryWarningBanner ||
      (activeDeferredNav && !activeProcessTerminated) ||
      pendingRemoteUrl ||
      ephemeralNotice ||
      refreshError ||
      showCountAdvisoryBanner ||
      (!dismissedContextHint &&
        (currentUrlInfo.kind === 'remote_lan' || currentUrlInfo.kind === 'public_http')),
  );
  // 停稳态视口布局：当宿主传入 settledSheetTopY 时，WebView 视口高度、可见性与原生 obscuredContentInsets
  // 完全以停稳态坐标为唯一真源（含停稳态 banner 遮挡判定），拖拽与吸附期间绝不因实时 sheetTopY 逐帧重排。
  const settledViewportLayout = useMemo(() => {
    if (!hasSettledSheetTopY) return null;
    const settledBannerUnoccluded = computeCobrowserBannerVisibility({
      sheetTopY: settledSheetTopY as number,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      bannerHeight: bannerHeightMeasured,
    }).unoccluded;
    const vp = computeCobrowserWebViewViewportLayout({
      sheetTopY: settledSheetTopY as number,
      sheetTopYMax,
      hasSheetTopY: true,
      topInset,
      bannerVisible: hasActiveBanner && settledBannerUnoccluded,
      bannerHeight: bannerHeightMeasured,
      hostHeight: 0,
      fallbackSheetBottomInset: 0,
      usesNativeObscuredInsets,
    });
    const fallbackScrollBottomInset = !vp.visible
      ? 0
      : computeCobrowserWebViewScrollBottomInset(vp.viewportHeight);
    return {
      ...vp,
      bannerUnoccluded: settledBannerUnoccluded,
      fallbackScrollBottomInset,
    };
  }, [
    hasSettledSheetTopY,
    settledSheetTopY,
    sheetTopYMax,
    topInset,
    hasActiveBanner,
    bannerHeightMeasured,
    usesNativeObscuredInsets,
  ]);
  const [infoOverlayActive, setInfoOverlayActive] = useState<boolean>(false);
  const [viewportMetrics, setViewportMetrics] = useState<{
    visible: boolean;
    fallbackScrollBottomInset: number;
    desiredObscuredBottomInset: number;
  }>(() => {
    const vp = computeCobrowserWebViewViewportLayout({
      sheetTopY: hasSettledSheetTopY ? (settledSheetTopY as number) : activeSheetTopY.value,
      sheetTopYMax,
      hasSheetTopY: hasSettledSheetTopY || hasSheetTopY,
      topInset,
      bannerVisible: false,
      bannerHeight: bannerHeightSV.value,
      hostHeight: hostHeightSV.value,
      fallbackSheetBottomInset: effectiveSheetBottomInset,
      usesNativeObscuredInsets,
    });
    const fallbackScrollBottomInset = !vp.visible
      ? 0
      : vp.usesLiveHeight
        ? computeCobrowserWebViewScrollBottomInset(vp.viewportHeight)
        : COBROWSER_WORKSPACE_FADE_HEIGHT;
    return {
      visible: vp.visible,
      fallbackScrollBottomInset,
      desiredObscuredBottomInset: vp.obscuredBottomInset,
    };
  });
  const [confirmedNativeInset, setConfirmedNativeInset] = useState<{
    ownerIdentity: string;
    instanceIdentity: string;
    targetId: string;
    confirmed: boolean;
    nativeAppliedBottom: number;
    lastReason: CobrowserNativeInsetReason;
  }>({
    ownerIdentity,
    instanceIdentity,
    targetId: nativeViewportTargetId,
    confirmed: false,
    nativeAppliedBottom: 0,
    lastReason: usesNativeObscuredInsets ? 'not_found' : 'unsupported',
  });
  const viewportInteractive = settledViewportLayout
    ? settledViewportLayout.visible
    : viewportMetrics.visible;
  const effectiveFallbackScrollBottomInset = settledViewportLayout
    ? settledViewportLayout.fallbackScrollBottomInset
    : viewportMetrics.fallbackScrollBottomInset;
  const desiredObscuredBottomInset = settledViewportLayout
    ? settledViewportLayout.obscuredBottomInset
    : viewportMetrics.desiredObscuredBottomInset;
  const desiredObscuredBottomInsetRef = useRef(desiredObscuredBottomInset);
  desiredObscuredBottomInsetRef.current = desiredObscuredBottomInset;
  const isSameInstanceNativeState =
    confirmedNativeInset.ownerIdentity === ownerIdentity &&
    confirmedNativeInset.instanceIdentity === instanceIdentity &&
    confirmedNativeInset.targetId === nativeViewportTargetId;
  const liveNativeAppliedBottom = isSameInstanceNativeState
    ? confirmedNativeInset.nativeAppliedBottom
    : 0;
  const isNativeObscuredConfirmed =
    usesNativeObscuredInsets &&
    canLoad &&
    Boolean(activeLoadUrl) &&
    processTerminated === null &&
    isSameInstanceNativeState &&
    confirmedNativeInset.confirmed &&
    Math.abs(confirmedNativeInset.nativeAppliedBottom - desiredObscuredBottomInset) <= 1;
  const isNativeObscuredConfirmedRef = useRef(isNativeObscuredConfirmed);
  isNativeObscuredConfirmedRef.current = isNativeObscuredConfirmed;
  // 反叠加留白策略：
  // 1) 视口隐藏态：0；
  // 2) 原生已回读确认当前目标值：使用对偶值（正常 48pt）；
  // 3) 原生已对该存活实例写入非零值但后续更新失败且未能确认清零（liveNativeAppliedBottom > 0）：
  //    严禁跳回 96pt 与残留原生 inset 叠加，上限钳制为 min(effectiveFallbackScrollBottomInset, liveNativeAppliedBottom)；
  // 4) 初始未写入或已收到显式清零至 0 的回执（liveNativeAppliedBottom === 0）：安全回退至 96pt。
  const scrollBottomInset = !viewportInteractive
    ? 0
    : isNativeObscuredConfirmed
      ? liveNativeAppliedBottom
      : liveNativeAppliedBottom > 0
        ? Math.min(effectiveFallbackScrollBottomInset, liveNativeAppliedBottom)
        : effectiveFallbackScrollBottomInset;
  const webViewContentInset = useMemo(
    () => ({ top: 0, left: 0, bottom: scrollBottomInset, right: 0 }),
    [scrollBottomInset],
  );

  const syncNativeObscuredInset = useCallback(
    (targetBottom: number): string | null => {
      if (
        !usesNativeObscuredInsets ||
        !mountedRef.current ||
        !canLoadRef.current ||
        !activeLoadUrlRef.current ||
        processTerminatedRef.current !== null
      ) {
        return null;
      }
      const capturedOwner = ownerIdentity;
      const capturedInstance = instanceIdentity;
      const capturedTargetId = nativeViewportTargetId;
      const capturedAuthEpoch = authEpochRef.current;
      const capturedProcessEpoch = processExitEpochRef.current;

      // 仅精确取消同一实例上先前未完成的请求 token（绝不按裸 nativeId 误杀其他操作）；
      // 若被中止的在途请求曾发出非零写入，则原生当前状态视为未知（可能已写），计入 suspected 下限防后续误切 96pt 叠加。
      if (
        activeNativeRequestRef.current &&
        activeNativeRequestRef.current.targetId === capturedTargetId
      ) {
        if (activeNativeRequestRef.current.requestedBottom > 0) {
          const curSuspected =
            nativeAppliedBottomRef.current.targetId === capturedTargetId
              ? nativeAppliedBottomRef.current.bottom
              : 0;
          nativeAppliedBottomRef.current = {
            targetId: capturedTargetId,
            bottom: Math.max(curSuspected, activeNativeRequestRef.current.requestedBottom),
          };
        }
        cancelCobrowserObscuredBottomInset(capturedTargetId, activeNativeRequestRef.current.token);
      }

      // 若该存活实例跨 effect 仍持有未知/疑似已写入值，先同步反映到防叠加下限，避免后续请求在途或 not_found 时误切 96pt
      const persistedSuspected =
        nativeAppliedBottomRef.current.targetId === capturedTargetId
          ? nativeAppliedBottomRef.current.bottom
          : 0;
      if (persistedSuspected > 0) {
        setConfirmedNativeInset((prev) =>
          prev.ownerIdentity === capturedOwner &&
          prev.instanceIdentity === capturedInstance &&
          prev.targetId === capturedTargetId &&
          prev.nativeAppliedBottom >= persistedSuspected
            ? prev
            : {
                ownerIdentity: capturedOwner,
                instanceIdentity: capturedInstance,
                targetId: capturedTargetId,
                confirmed: false,
                nativeAppliedBottom: persistedSuspected,
                lastReason: prev.lastReason,
              },
        );
      }

      const reqSeq = ++nativeInsetReqSeqRef.current;
      const reqToken = createOpaqueCobrowserNativeRequestToken();
      activeNativeRequestRef.current = {
        targetId: capturedTargetId,
        token: reqToken,
        requestedBottom: targetBottom,
      };

      const isStillCurrent = (expectedSeq: number) =>
        mountedRef.current &&
        canLoadRef.current &&
        Boolean(activeLoadUrlRef.current) &&
        processTerminatedRef.current === null &&
        expectedSeq === nativeInsetReqSeqRef.current &&
        capturedOwner === ownerIdentityRef.current &&
        capturedInstance === instanceIdentityRef.current &&
        capturedTargetId === nativeTargetStateRef.current.targetId &&
        capturedAuthEpoch === authEpochRef.current &&
        capturedProcessEpoch === processExitEpochRef.current;

      applyCobrowserObscuredBottomInset(capturedTargetId, targetBottom, {
        requestToken: reqToken,
      }).then((receipt) => {
        if (!isStillCurrent(reqSeq) || receipt.requestToken !== reqToken) return;
        if (activeNativeRequestRef.current?.token === reqToken) {
          activeNativeRequestRef.current = null;
        }
        if (receipt.applied) {
          nativeAppliedBottomRef.current = {
            targetId: capturedTargetId,
            bottom: receipt.appliedBottom,
          };
          setConfirmedNativeInset((prev) =>
            prev.confirmed &&
            prev.ownerIdentity === capturedOwner &&
            prev.instanceIdentity === capturedInstance &&
            prev.targetId === capturedTargetId &&
            prev.nativeAppliedBottom === receipt.appliedBottom &&
            prev.lastReason === 'ok'
              ? prev
              : {
                  ownerIdentity: capturedOwner,
                  instanceIdentity: capturedInstance,
                  targetId: capturedTargetId,
                  confirmed: true,
                  nativeAppliedBottom: receipt.appliedBottom,
                  lastReason: 'ok',
                },
          );
          return;
        }

        if (receipt.reason === 'cancelled') return;

        const prevSuspectedBottom =
          nativeAppliedBottomRef.current.targetId === capturedTargetId
            ? nativeAppliedBottomRef.current.bottom
            : 0;
        const uncertainWrite = targetBottom > 0 && mayHaveMutatedNativeObscuredInset(receipt.reason);
        const suspectedLiveBottom =
          receipt.reason === 'verify_mismatch' && receipt.appliedBottom > 0
            ? receipt.appliedBottom
            : uncertainWrite
              ? Math.max(prevSuspectedBottom, targetBottom)
              : prevSuspectedBottom;

        // 只要该存活实例已确认写入过非零 inset，或本次非零写入因超时/拒绝/回执异常进入“可能已写入”的未知态：
        // 1) 立即记录 suspectedLiveBottom 并在清零期间把 JS scrollBottomInset 钳制在 <= suspectedLiveBottom，
        //    绝不可在首次写入回执丢失/超时后误以为原生为 0 而恢复 96pt 造成叠加；
        // 2) 对同一精确存活实例发起独立 rollbackToken 的显式清零（0）并等待回读确认；
        // 3) 仅当清零明确返回 applied=true && appliedBottom=0 后才切回 96pt；若清零无法确认则保守维持钳制不叠加。
        if (suspectedLiveBottom > 0 && targetBottom > 0) {
          nativeAppliedBottomRef.current = {
            targetId: capturedTargetId,
            bottom: suspectedLiveBottom,
          };
          // 立刻同步进入保守不叠加状态（清零回执到达前绝不切回 96pt）
          setConfirmedNativeInset((prev) =>
            !prev.confirmed &&
            prev.ownerIdentity === capturedOwner &&
            prev.instanceIdentity === capturedInstance &&
            prev.targetId === capturedTargetId &&
            prev.nativeAppliedBottom === suspectedLiveBottom &&
            prev.lastReason === receipt.reason
              ? prev
              : {
                  ownerIdentity: capturedOwner,
                  instanceIdentity: capturedInstance,
                  targetId: capturedTargetId,
                  confirmed: false,
                  nativeAppliedBottom: suspectedLiveBottom,
                  lastReason: receipt.reason,
                },
          );
          const rollbackSeq = ++nativeInsetReqSeqRef.current;
          const rollbackToken = createOpaqueCobrowserNativeRequestToken();
          activeNativeRequestRef.current = {
            targetId: capturedTargetId,
            token: rollbackToken,
            requestedBottom: 0,
          };
          clearCobrowserObscuredBottomInset(capturedTargetId, {
            requestToken: rollbackToken,
          }).then((clearReceipt) => {
            if (!isStillCurrent(rollbackSeq) || clearReceipt.requestToken !== rollbackToken) return;
            if (activeNativeRequestRef.current?.token === rollbackToken) {
              activeNativeRequestRef.current = null;
            }
            if (clearReceipt.applied && clearReceipt.appliedBottom === 0) {
              nativeAppliedBottomRef.current = { targetId: capturedTargetId, bottom: 0 };
              if (__DEV__) {
                console.warn(
                  `[Cobrowser] native obscuredContentInsets cleared to 0 after failure (reason=${receipt.reason}); reverted to fallback inset`,
                );
              }
              setConfirmedNativeInset({
                ownerIdentity: capturedOwner,
                instanceIdentity: capturedInstance,
                targetId: capturedTargetId,
                confirmed: false,
                nativeAppliedBottom: 0,
                lastReason: 'cleared_fallback',
              });
              return;
            }
            nativeAppliedBottomRef.current = {
              targetId: capturedTargetId,
              bottom: suspectedLiveBottom,
            };
            if (__DEV__) {
              console.warn(
                `[Cobrowser] native obscuredContentInsets clear unconfirmed (trigger=${receipt.reason}, clearReason=${clearReceipt.reason}); capping fallback inset`,
              );
            }
            setConfirmedNativeInset({
              ownerIdentity: capturedOwner,
              instanceIdentity: capturedInstance,
              targetId: capturedTargetId,
              confirmed: false,
              nativeAppliedBottom: suspectedLiveBottom,
              lastReason: 'clear_unconfirmed',
            });
          });
          return;
        }

        if (suspectedLiveBottom > 0 && targetBottom === 0) {
          nativeAppliedBottomRef.current = {
            targetId: capturedTargetId,
            bottom: suspectedLiveBottom,
          };
          if (__DEV__) {
            console.warn(
              `[Cobrowser] native obscuredContentInsets clear-to-0 failed (reason=${receipt.reason}); capping fallback inset`,
            );
          }
          setConfirmedNativeInset({
            ownerIdentity: capturedOwner,
            instanceIdentity: capturedInstance,
            targetId: capturedTargetId,
            confirmed: false,
            nativeAppliedBottom: suspectedLiveBottom,
            lastReason: 'clear_unconfirmed',
          });
          return;
        }

        nativeAppliedBottomRef.current = { targetId: capturedTargetId, bottom: 0 };
        if (
          __DEV__ &&
          receipt.reason !== 'unsupported' &&
          receipt.reason !== 'module_missing'
        ) {
          console.warn(
            `[Cobrowser] native obscuredContentInsets fallback: reason=${receipt.reason}, requestedBottom=${targetBottom}`,
          );
        }
        setConfirmedNativeInset((prev) =>
          !prev.confirmed &&
          prev.ownerIdentity === capturedOwner &&
          prev.instanceIdentity === capturedInstance &&
          prev.targetId === capturedTargetId &&
          prev.nativeAppliedBottom === 0 &&
          prev.lastReason === receipt.reason
            ? prev
            : {
                ownerIdentity: capturedOwner,
                instanceIdentity: capturedInstance,
                targetId: capturedTargetId,
                confirmed: false,
                nativeAppliedBottom: 0,
                lastReason: receipt.reason,
              },
        );
      });

      return reqToken;
    },
    [usesNativeObscuredInsets, ownerIdentity, instanceIdentity, nativeViewportTargetId],
  );

  useEffect(() => {
    onTopChromeThemeChange?.(tab.key, compatibleTopChrome);
  }, [onTopChromeThemeChange, tab.key, compatibleTopChrome]);

  useEffect(
    () => () => {
      onTopChromeThemeChange?.(tab.key, null);
    },
    [onTopChromeThemeChange, tab.key],
  );

  const isEditingAddressActive = isPageActive && canLoad && toolbarOpen && addressEditing;
  useEffect(() => {
    onAddressEditingChange?.(tab.key, isEditingAddressActive);
  }, [onAddressEditingChange, tab.key, isEditingAddressActive]);

  useEffect(
    () => () => {
      onAddressEditingChange?.(tab.key, false);
    },
    [onAddressEditingChange, tab.key],
  );

  const effectiveWebInputFocus = useMemo(
    () =>
      isPageActive &&
      canLoad &&
      processTerminated === null &&
      webInputFocusState.ownerIdentity === ownerIdentity
        ? {
            focused: webInputFocusState.focused,
            crossOriginIframe: webInputFocusState.crossOriginIframe,
            keyboardDismissed: webInputFocusState.keyboardDismissed,
          }
        : { focused: false, crossOriginIframe: false, keyboardDismissed: false },
    [isPageActive, canLoad, processTerminated, ownerIdentity, webInputFocusState],
  );
  useEffect(() => {
    if (!isPageActive || !canLoad || processTerminated !== null) {
      resetWebInputFocus();
    }
  }, [isPageActive, canLoad, processTerminated, resetWebInputFocus]);
  useEffect(() => {
    resetWebInputFocus();
  }, [ownerIdentity, resetWebInputFocus]);

  // 用户改为聚焦聊天 composer 时，若网页 DOM 仍残余聚焦态则保持为 keyboardDismissed=true，
  // 避免 composer 随后失焦/收起键盘时意外重新隐藏聊天区。
  useEffect(() => {
    if (!composerFocused) return;
    if (webInputFocusRef.current.focused && !webInputFocusRef.current.keyboardDismissed) {
      updateWebInputFocusState({
        focused: true,
        crossOriginIframe: webInputFocusRef.current.crossOriginIframe,
        keyboardDismissed: true,
      });
    }
  }, [composerFocused, updateWebInputFocusState]);

  useEffect(() => {
    onWebInputFocusChange?.(tab.key, effectiveWebInputFocus);
  }, [onWebInputFocusChange, tab.key, effectiveWebInputFocus]);

  useEffect(
    () => () => {
      clearKeyboardHideRecoveryTimer();
      onWebInputFocusChange?.(tab.key, {
        focused: false,
        crossOriginIframe: false,
        keyboardDismissed: false,
      });
    },
    [clearKeyboardHideRecoveryTimer, onWebInputFocusChange, tab.key],
  );

  // 统一系统键盘与真实 DOM/地址栏焦点状态：
  // 1) 地址栏编辑期若软键盘关闭且越过 260ms 输入法切换宽限，即便 RN TextInput.isFocused() 仍为 true（Android/iOS 常见），
  //    也主动 blur 并退出地址编辑，立刻恢复聊天区（纯外接物理键盘未触发 keyboardDidHide 时不受影响）；
  // 2) 网页输入聚焦期若软键盘收起且越过 260ms 宽限，不抹除 `webInputFocusRef.focused`，仅切为 `keyboardDismissed: true` 恢复聊天区；
  //    当用户再次点按同一已聚焦输入框（系统键盘重开且 composer 未聚焦，或 DOM 被动重触 `reengage`）时立即清零 `keyboardDismissed` 重新隐藏聊天区；
  // 3) 260ms 内的 `keyboardDidHide` → `keyboardWillShow`/`keyboardDidShow`（中英文/表情键盘切换）会被 onShow 取消计时器，全程不闪烁。
  useEffect(() => {
    if (!isPageActive || !canLoad) {
      clearKeyboardHideRecoveryTimer();
      return;
    }
    const onShow = () => {
      keyboardVisibleRef.current = true;
      clearKeyboardHideRecoveryTimer();
      if (
        !composerFocusedRef.current &&
        !addressEditingRef.current &&
        webInputFocusRef.current.focused &&
        webInputFocusRef.current.keyboardDismissed
      ) {
        updateWebInputFocusState({
          focused: true,
          crossOriginIframe: webInputFocusRef.current.crossOriginIframe,
          keyboardDismissed: false,
        });
      } else if (
        !composerFocusedRef.current &&
        !addressEditingRef.current &&
        !webInputFocusRef.current.focused
      ) {
        const token = docThemeBindingRef.current?.token;
        if (token) {
          try {
            webViewRef.current?.injectJavaScript(buildCobrowserInputFocusRecheckJs(token));
          } catch {
            // ignore native race
          }
        }
      }
    };
    const onHide = () => {
      keyboardVisibleRef.current = false;
      const shouldSuspendWeb = webInputFocusRef.current.focused;
      const shouldExitAddr = addressEditingRef.current;
      if (!shouldSuspendWeb && !shouldExitAddr) return;
      clearKeyboardHideRecoveryTimer();
      keyboardHideRecoveryTimerRef.current = setTimeout(() => {
        keyboardHideRecoveryTimerRef.current = null;
        if (!mountedRef.current) return;
        if (webInputFocusRef.current.focused && !webInputFocusRef.current.keyboardDismissed) {
          updateWebInputFocusState({
            focused: true,
            crossOriginIframe: webInputFocusRef.current.crossOriginIframe,
            keyboardDismissed: true,
          });
        }
        if (addressEditingRef.current) {
          editTransitionControlRef.current?.request(-1);
          addressInputRef.current?.blur();
          Keyboard.dismiss();
          editSessionEpochRef.current += 1;
          addressEditingRef.current = false;
          addressEditingSV.value = false;
          addressDraftRef.current = '';
          setAddressEditClosing(true);
          setAddressEditing(false);
          setAddressError(null);
        }
      }, COBROWSER_KEYBOARD_HIDE_RECOVERY_MS);
    };
    const subWillShow =
      Platform.OS === 'ios' ? Keyboard.addListener('keyboardWillShow', onShow) : null;
    const subDidShow = Keyboard.addListener('keyboardDidShow', onShow);
    const subDidHide = Keyboard.addListener('keyboardDidHide', onHide);
    return () => {
      subWillShow?.remove?.();
      subDidShow?.remove?.();
      subDidHide?.remove?.();
      clearKeyboardHideRecoveryTimer();
    };
  }, [
    isPageActive,
    canLoad,
    clearKeyboardHideRecoveryTimer,
    updateWebInputFocusState,
    addressEditingSV,
  ]);

  const pauseTopFrameMediaBestEffort = useCallback(() => {
    if (!canLoadRef.current) return;
    try {
      webViewRef.current?.injectJavaScript(BEST_EFFORT_PAUSE_TOP_MEDIA_JS);
    } catch {
      // ignore native race
    }
  }, []);

  // 监听 App 前后台切换：退后台时同步更新实时活跃态并尽力暂停顶层 HTML5 音视频
  // （诚实边界：不能保证停止跨域 iframe 媒体、WebAudio、JS 脚本计时器或后台网络请求）
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      const wasActive = isPageActiveRef.current;
      const nowActive =
        workspaceVisibleRef.current && isFocusedRef.current && isAppStateForeground(nextState);
      isPageActiveRef.current = nowActive;
      if (wasActive && !nowActive) {
        activeNativeReloadRef.current = null;
        cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      }
      if (wasActive && !nowActive && !pausedMediaWhileInactiveRef.current) {
        pausedMediaWhileInactiveRef.current = true;
        pauseTopFrameMediaBestEffort();
      } else if (nowActive) {
        pausedMediaWhileInactiveRef.current = false;
      }
      setAppState(nextState);
    });
    return () => {
      sub?.remove?.();
    };
  }, [pauseTopFrameMediaBestEffort]);

  // 失焦或工作区收起时尽力暂停顶层 HTML5 音视频（与 App 退后台共享同一去重标记）
  useEffect(() => {
    const wasActive = prevPageActiveRef.current;
    prevPageActiveRef.current = isPageActive;
    if (wasActive && !isPageActive && canLoad && !pausedMediaWhileInactiveRef.current) {
      pausedMediaWhileInactiveRef.current = true;
      pauseTopFrameMediaBestEffort();
    } else if (isPageActive) {
      pausedMediaWhileInactiveRef.current = false;
    }
  }, [isPageActive, canLoad, pauseTopFrameMediaBestEffort]);

  // 远端 canonical_url 变化处理：
  //  1) 失效/降级为不可加载（canonicalLoadUrl=null）：无论可见与否均立即清空，严守 fail-closed；
  //  2) 隐藏/后台/非当前标签/App退后台（!isPageActive）：绝不在后台自动触发导航/网络重载，仅记为 pendingRemoteUrl，
  //     等用户回到该页或恢复可见后以明确的「同步查看」提示供用户决定；
  //  3) 前台活跃（isPageActive）：若进程已退出、用户已本机跳离或存在待确认远端更新，不自动重载，
  //     仅在用户正实时停在未偏离的存活原页时跟随更新。
  useEffect(() => {
    if (canonicalLoadUrl === lastCanonicalUrlRef.current) return;
    lastCanonicalUrlRef.current = canonicalLoadUrl;

    if (!canonicalLoadUrl) {
      const clearedBinding = createDocumentBinding('', { pending: true });
      docThemeBindingRef.current = clearedBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: clearedBinding.docEpoch,
        surface: null,
      });
      setActiveLoadUrl(null);
      setCurrentUrl(tab.urlInfo.displayUrl);
      setCanGoBack(false);
      setCanGoForward(false);
      setLoading(false);
      setWebError(null);
      setPendingRemoteUrl(null);
      setPendingDeferredNav(null);
      setProcessTerminated(null);
      setUserNavigatedLocally(false);
      return;
    }

    if (activeLoadUrl && (canonicalLoadUrl === activeLoadUrl || canonicalLoadUrl === currentUrl)) {
      setPendingRemoteUrl(null);
      return;
    }

    if (!isPageActiveRef.current || processTerminated !== null) {
      setPendingRemoteUrl(canonicalLoadUrl);
      return;
    }

    if (!activeLoadUrl || (!userNavigatedLocally && !pendingRemoteUrl)) {
      const nextBinding = createDocumentBinding(canonicalLoadUrl, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
      setActiveLoadUrl(canonicalLoadUrl);
      setCurrentUrl(canonicalLoadUrl);
      setLoading(true);
      setWebError(null);
      setPendingRemoteUrl(null);
      setDismissedContextHint(false);
    } else {
      setPendingRemoteUrl(canonicalLoadUrl);
    }
  }, [
    canonicalLoadUrl,
    tab.urlInfo.displayUrl,
    userNavigatedLocally,
    activeLoadUrl,
    currentUrl,
    pendingRemoteUrl,
    processTerminated,
    ownerIdentity,
    instanceIdentity,
    createDocumentBinding,
  ]);

  // 若隐藏期间从撤权/不可加载恢复为可加载（当时为避免后台加载未设置 activeLoadUrl），回到前台活跃后再启动加载
  useEffect(() => {
    if (!isPageActive || !canLoad || !canonicalLoadUrl || activeLoadUrl || processTerminated) {
      return;
    }
    const nextBinding = createDocumentBinding(canonicalLoadUrl, { pending: true });
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
    setActiveLoadUrl(canonicalLoadUrl);
    setCurrentUrl(canonicalLoadUrl);
    setLoading(true);
    setPendingRemoteUrl(null);
  }, [
    isPageActive,
    canLoad,
    canonicalLoadUrl,
    activeLoadUrl,
    processTerminated,
    ownerIdentity,
    instanceIdentity,
    createDocumentBinding,
  ]);

  // 卸载时主动停止 WebView 加载、取消任何在途原生 inset 查找并推进全部代次，阻断卸载后残留回调执行
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      authEpochRef.current += 1;
      processExitEpochRef.current += 1;
      editSessionEpochRef.current += 1;
      nativeInsetReqSeqRef.current += 1;
      activeNativeRequestRef.current = null;
      activeNativeReloadRef.current = null;
      cancelCobrowserObscuredBottomInset(nativeTargetStateRef.current.targetId, '');
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      addressEditingRef.current = false;
      addressDraftRef.current = '';
      preservedDraftRef.current = null;
      try {
        lastWebViewInstanceRef.current?.stopLoading();
      } catch {
        // ignore unmount race
      } finally {
        lastWebViewInstanceRef.current = null;
      }
    };
  }, []);

  // Android 物理返回键：聚焦且前后台均活跃、且进程未退出时优先关闭地址栏编辑或执行网页后退
  useEffect(() => {
    if (Platform.OS !== 'android' || !isPageActive || !canLoad) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        !isPageActiveRef.current ||
        processTerminatedRef.current !== null
      ) {
        return false;
      }
      if (addressEditingRef.current) {
        editSessionEpochRef.current += 1;
        preservedDraftRef.current = null;
        editTransitionControlRef.current?.request(-1);
        addressInputRef.current?.blur();
        Keyboard.dismiss();
        addressEditingRef.current = false;
        addressEditingSV.value = false;
        addressDraftRef.current = '';
        setAddressEditClosing(true);
        setAddressEditing(false);
        setAddressError(null);
        return true;
      }
      if (infoOpenRef.current) {
        setInfoOpen(false);
        return true;
      }
      if (canGoBackRef.current && webViewRef.current) {
        webViewRef.current.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [isPageActive, canLoad, addressEditingSV]);

  /**
   * 统一用户交互回调守卫：每次按钮/提交/确认触发时当刻核对
   * 存活态 + 授权 + 实时前台活跃 + 当前 owner/实例 + URL/版本精确快照 + 进程代次，
   * 彻底杜绝旧闭包在切页、收起、App退后台、进程退出、切账号/会话、撤权恢复或 URL 变化后暗中触发加载或恢复。
   */
  const isUserActionCurrent = useCallback(
    (opts?: { requireLiveProcess?: boolean; requireTerminatedProcess?: boolean }) => {
      if (!mountedRef.current) return false;
      if (!canLoadRef.current) return false;
      if (!isPageActiveRef.current) return false;
      if (ownerIdentity !== ownerIdentityRef.current) return false;
      if (instanceIdentity !== instanceIdentityRef.current) return false;
      if (renderAuthEpoch !== authEpochRef.current) return false;
      if (renderProcessExitEpoch !== processExitEpochRef.current) return false;
      if (!cobrowserTabMatchesActionSnapshot(tabRef.current, tab)) return false;
      if (opts?.requireLiveProcess && processTerminatedRef.current !== null) return false;
      if (opts?.requireTerminatedProcess && processTerminatedRef.current === null) return false;
      return true;
    },
    [ownerIdentity, instanceIdentity, renderAuthEpoch, renderProcessExitEpoch, tab],
  );

  // 严禁任何 Flops 授权头或桌面凭据进入 WebView 请求
  const webViewSource = useMemo(
    () => (activeLoadUrl ? { uri: activeLoadUrl } : undefined),
    [activeLoadUrl],
  );

  // 跟踪当前 WebView 实例在首次提交前的请求语义是否仍可证明与初始纯 GET `webViewSource` 完全等价：
  // 若检测到顶层表单提交（formsubmit/formresubmit）或重定向/目标 URL 偏离初始 `activeLoadUrl`，
  // 则原生在 `currentItem == nil` 时严禁构造 GET 重放（已提交文档仍由原生 `webView.reload()` 权威处理）。
  const provisionalReloadGuardRef = useRef<{
    instanceIdentity: string;
    initialUrl: string;
    unsafeReason: null | 'non_plain_get_source' | 'form_navigation' | 'redirect_or_target_changed';
  }>({
    instanceIdentity,
    initialUrl: activeLoadUrl ?? '',
    unsafeReason:
      activeLoadUrl && isPlainGetWebViewSource(webViewSource) ? null : 'non_plain_get_source',
  });
  if (
    provisionalReloadGuardRef.current.instanceIdentity !== instanceIdentity ||
    provisionalReloadGuardRef.current.initialUrl !== (activeLoadUrl ?? '')
  ) {
    provisionalReloadGuardRef.current = {
      instanceIdentity,
      initialUrl: activeLoadUrl ?? '',
      unsafeReason:
        activeLoadUrl && isPlainGetWebViewSource(webViewSource) ? null : 'non_plain_get_source',
    };
  }

  const handleCollapseToolbar = useCallback(() => {
    if (
      !mountedRef.current ||
      ownerIdentity !== ownerIdentityRef.current ||
      renderAuthEpoch !== authEpochRef.current
    ) {
      return;
    }
    if (!toolbarOpenRef.current && !addressEditingRef.current) {
      return;
    }
    if (addressEditingRef.current) {
      editSessionEpochRef.current += 1;
      editTransitionControlRef.current?.request(-1);
      addressInputRef.current?.blur();
      Keyboard.dismiss();
      setAddressEditClosing(true);
    }
    toolbarOpenRef.current = false;
    toolbarOpenSV.value = false;
    activeToolbarTargetSV.value = 0;
    activeToolbarProgressSV.value = withSpring(0, COBROWSER_TOOLBAR_SPRING);
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    addressEditingRef.current = false;
    addressEditingSV.value = false;
    addressDraftRef.current = '';
    setToolbarOpen(false);
    setNavExpanded(false);
    setAddressEditing(false);
    setAddressError(null);
    setInfoOpen(false);
  }, [
    ownerIdentity,
    renderAuthEpoch,
    toolbarOpenSV,
    addressEditingSV,
    activeToolbarProgressSV,
    activeToolbarTargetSV,
  ]);

  const handleReexpandToolbar = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    if (toolbarOpenRef.current || addressEditingRef.current) return;
    if (hasSheetTopY) {
      const dockNow = computeCobrowserDockLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: barHeightSV.value,
        infoOpen: false,
        addressEditing: false,
      });
      if (!dockNow.visible) {
        activeToolbarTargetSV.value = 0;
        activeToolbarProgressSV.value = withSpring(0, COBROWSER_TOOLBAR_SPRING);
        return;
      }
    }
    toolbarOpenRef.current = true;
    toolbarOpenSV.value = true;
    activeToolbarTargetSV.value = 1;
    activeToolbarProgressSV.value = withSpring(1, COBROWSER_TOOLBAR_SPRING);
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    setNavExpanded(false);
    setToolbarOpen(true);
  }, [
    isUserActionCurrent,
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    barHeightSV,
    toolbarOpenSV,
    activeToolbarTargetSV,
    activeToolbarProgressSV,
  ]);

  const handleExpandNavArrows = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    if (!canGoForwardRef.current) return;
    navExpandedRef.current = true;
    setNavExpanded(true);
    setInfoOpen(false);
  }, [isUserActionCurrent]);

  const handleGoBack = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    if (!canGoBackRef.current || !webViewRef.current) return;
    webViewRef.current.goBack();
  }, [isUserActionCurrent]);

  const handleGoForward = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    if (!canGoForwardRef.current || !webViewRef.current) return;
    webViewRef.current.goForward();
  }, [isUserActionCurrent]);

  // 网页区域触摸监听（捕获阶段搭便车）：恒返回 false 绝不抢夺网页触摸/点击/内部容器滚动；
  // 仅在展开态且未处于地址编辑/菜单打开时自动将底部三浮岛工具栏收起回「小点 + 小胶囊」。
  const handleWebViewportTouchCapture = useCallback(() => {
    if (
      mountedRef.current &&
      isPageActiveRef.current &&
      toolbarOpenRef.current &&
      !addressEditingRef.current &&
      !infoOpenRef.current
    ) {
      handleCollapseToolbar();
    }
    return false;
  }, [handleCollapseToolbar]);

  // 根文档滚动监听（兜底滚轮/惯性/无障碍滚动）：位移达阈值即收起展开工具栏，编辑态/菜单态绝不误收起。
  const handleWebViewScroll = useCallback(
    (e: { nativeEvent?: { contentOffset?: { y?: number } } }) => {
      if (
        !mountedRef.current ||
        !isPageActiveRef.current ||
        !toolbarOpenRef.current ||
        addressEditingRef.current ||
        infoOpenRef.current
      ) {
        return;
      }
      const y = e?.nativeEvent?.contentOffset?.y;
      if (typeof y !== 'number' || !Number.isFinite(y)) return;
      if (webScrollBaselineYRef.current === null) {
        webScrollBaselineYRef.current = y;
        return;
      }
      if (Math.abs(y - webScrollBaselineYRef.current) >= COBROWSER_WEB_SCROLL_COLLAPSE_THRESHOLD) {
        handleCollapseToolbar();
      }
    },
    [handleCollapseToolbar],
  );

  const handleOpenAddressEditor = useCallback(() => {
    if (!isUserActionCurrent()) return;
    const liveBaseUrl = currentUrlRef.current || activeLoadUrlRef.current || '';
    const canLowerSheet =
      !followKeyboardWhenEditing &&
      hasSheetTopY &&
      typeof onRequestEditingSpace === 'function' &&
      activeSheetTopY.value < sheetTopYMax - 12;
    if (canLowerSheet) {
      // 仅在未启用「隐藏聊天区 + 跟随键盘顶沿」模式时，才回落 sheet 至 peek 腾出编辑空间；
      // 启用跟键盘模式时由宿主隐藏聊天区并完整保留用户原有抽屉档位。
      requestEditingSpaceSafely();
    }
    if (hasSheetTopY || followKeyboardWhenEditing) {
      const effectiveHostH = hostHeightProp > 0 ? hostHeightProp : hostHeightSV.value;
      const dockNow = computeCobrowserDockLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        topInset,
        hasSheetTopY,
        barHeight: barHeightSV.value,
        infoOpen: false,
        addressEditing: true,
        followKeyboardWhenEditing,
        keyboardHeight: Math.max(0, -activeKbHeightSV.value),
        hostHeight: effectiveHostH,
        bottomSafeInset,
      });
      if (!dockNow.visible) {
        // 极窄空间下绝不进入不可见的假编辑态（防止锁死取消入口与底部点点）
        addressInputRef.current?.blur();
        Keyboard.dismiss();
        const safeBarH = Math.max(36, barHeightSV.value || COBROWSER_DOCK_DEFAULT_BAR_HEIGHT);
        const sheetPeekRoom =
          sheetTopYMax - COBROWSER_DOCK_SHEET_EDIT_GAP - (topInset + COBROWSER_DOCK_TOP_MARGIN);
        const noticeText =
          canLowerSheet && sheetPeekRoom >= safeBarH
            ? '正在下移底部聊天区腾出空间，请点击「继续编辑」输入网址。'
            : '当前可视空间不足，请先收起键盘或下移底部聊天区后再编辑网址。';
        setEphemeralNotice({
          tone: 'info',
          text: noticeText,
          actionLabel: '继续编辑',
          actionKind: 'reopen_address_editor',
        });
        AccessibilityInfo.announceForAccessibility?.(noticeText);
        return;
      }
    }
    const preserved = preservedDraftRef.current;
    const nextDraft =
      preserved && preserved.ownerIdentity === ownerIdentity && preserved.baseUrl === liveBaseUrl
        ? preserved.draft
        : liveBaseUrl;
    editSessionEpochRef.current += 1;
    addressDraftRef.current = nextDraft;
    setAddressDraft(nextDraft);
    setAddressError(null);
    setEphemeralNotice((prev) => (prev?.actionKind === 'reopen_address_editor' ? null : prev));
    setInfoOpen(false);
    navExpandedRef.current = false;
    setNavExpanded(false);
    setAddressEditClosing(false);
    if (webInputFocusRef.current.focused && !webInputFocusRef.current.keyboardDismissed) {
      updateWebInputFocusState({
        focused: true,
        crossOriginIframe: webInputFocusRef.current.crossOriginIframe,
        keyboardDismissed: true,
      });
    }
    addressEditingRef.current = true;
    addressEditingSV.value = true;
    setAddressEditing(true);
    toolbarOpenRef.current = true;
    toolbarOpenSV.value = true;
    setToolbarOpen(true);
    // 复刻 TodayScreen：先在 UI 线程武装键盘同步过渡并同步调原生 focus()，
    // 首帧即与系统键盘并行启动，彻底消除等 React 挂载 TextInput 的滞后与跳变。
    editTransitionControlRef.current?.request(1);
    addressInputRef.current?.focus();
  }, [
    isUserActionCurrent,
    followKeyboardWhenEditing,
    hasSheetTopY,
    onRequestEditingSpace,
    requestEditingSpaceSafely,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    barHeightSV,
    hostHeightProp,
    hostHeightSV,
    activeKbHeightSV,
    bottomSafeInset,
    ownerIdentity,
    updateWebInputFocusState,
    addressEditingSV,
    toolbarOpenSV,
  ]);

  const handleCancelAddressEditor = useCallback(
    (expectedEditEpoch?: number) => {
      if (!mountedRef.current || ownerIdentity !== ownerIdentityRef.current) {
        return;
      }
      if (expectedEditEpoch !== undefined && expectedEditEpoch !== editSessionEpochRef.current) {
        // 阻断旧编辑会话/跨账号保留下来的异步旧取消回调误关新编辑会话。
        return;
      }
      if (!addressEditingRef.current) {
        // 仅对未携带过期 epoch 的显式逃生退出生效：若 addressEditing 已清但键盘/closing 仍残留，幂等强制释放。
        if (expectedEditEpoch === undefined) {
          addressInputRef.current?.blur();
          Keyboard.dismiss();
          editTransitionControlRef.current?.request(-1);
          setAddressEditClosing(false);
        }
        return;
      }
      editSessionEpochRef.current += 1;
      preservedDraftRef.current = null;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      setAddressEditClosing(true);
      setAddressEditing(false);
      setAddressError(null);
      if (editTransitionControlRef.current) {
        editTransitionControlRef.current.request(-1);
      } else {
        setAddressEditClosing(false);
      }
      addressInputRef.current?.blur();
      Keyboard.dismiss();
    },
    [ownerIdentity, addressEditingSV],
  );

  // 编辑态点击网页本体或网页下方空白舞台（位于顶部提示条之下、地址栏之上）直接取消编辑并收键盘，
  // 且消费该次触摸避免误触底层网页链接/下载按钮；非编辑态恒返回 false 零干扰。
  const handleWebStageTouchCapture = useCallback(() => {
    if (mountedRef.current && isPageActiveRef.current && addressEditingRef.current) {
      handleCancelAddressEditor();
      return true;
    }
    return false;
  }, [handleCancelAddressEditor]);

  const handleClearAddressDraft = useCallback(
    (expectedEditEpoch?: number) => {
      if (!isUserActionCurrent()) return;
      if (!addressEditingRef.current) return;
      if (expectedEditEpoch !== undefined && expectedEditEpoch !== editSessionEpochRef.current) {
        return;
      }
      addressDraftRef.current = '';
      setAddressDraft('');
      setAddressError(null);
      addressInputRef.current?.focus();
    },
    [isUserActionCurrent],
  );

  const handleSubmitAddress = useCallback(
    (submittedText?: string, expectedEditEpoch?: number) => {
      if (!isUserActionCurrent()) return;
      if (!addressEditingRef.current) return;
      if (expectedEditEpoch !== undefined && expectedEditEpoch !== editSessionEpochRef.current) {
        return;
      }
      const rawInput = resolveCobrowserAddressSubmitInput(submittedText, addressDraftRef.current);
      const parsed = normalizeAddressBarInput(rawInput);
      if (!parsed.canLoadInWebView || !parsed.loadUrl) {
        if (addressDraftRef.current !== rawInput) {
          addressDraftRef.current = rawInput;
          setAddressDraft(rawInput);
        }
        setAddressError(parsed.explanation);
        return;
      }
      const nextUrl = parsed.loadUrl;
      activeNativeReloadRef.current = null;
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      const liveCanonical = tabRef.current.urlInfo.loadUrl;
      if (processTerminatedRef.current !== null) {
        processExitEpochRef.current += 1;
        processTerminatedRef.current = null;
      }
      editSessionEpochRef.current += 1;
      preservedDraftRef.current = null;
      editTransitionControlRef.current?.request(-1);
      addressInputRef.current?.blur();
      Keyboard.dismiss();
      pendingDeferredNavRef.current = null;
      webErrorRef.current = null;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      setAddressEditClosing(true);
      setAddressEditing(false);
      setAddressError(null);
      toolbarOpenRef.current = false;
      toolbarOpenSV.value = false;
      navExpandedRef.current = false;
      setToolbarOpen(false);
      setNavExpanded(false);
      setWebError(null);
      setEphemeralNotice(null);
      setPendingRemoteUrl(null);
      setPendingDeferredNav(null);
      setProcessTerminated(null);
      setUserNavigatedLocally(nextUrl !== liveCanonical);
      const nextBinding = createDocumentBinding(nextUrl, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
      if (nextUrl === activeLoadUrlRef.current) {
        setReloadNonce((n) => n + 1);
      } else {
        setActiveLoadUrl(nextUrl);
        setCurrentUrl(nextUrl);
      }
    },
    [
      isUserActionCurrent,
      ownerIdentity,
      instanceIdentity,
      createDocumentBinding,
      toolbarOpenSV,
      addressEditingSV,
    ],
  );

  const handleResetToCanonical = useCallback(() => {
    if (!isUserActionCurrent()) return;
    if (!canonicalLoadUrl || canonicalLoadUrl !== tabRef.current.urlInfo.loadUrl) return;
    activeNativeReloadRef.current = null;
    cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
    if (processTerminatedRef.current !== null) {
      processExitEpochRef.current += 1;
      processTerminatedRef.current = null;
    }
    if (addressEditingRef.current) {
      editSessionEpochRef.current += 1;
    }
    preservedDraftRef.current = null;
    pendingDeferredNavRef.current = null;
    webErrorRef.current = null;
    addressEditingRef.current = false;
    addressEditingSV.value = false;
    addressDraftRef.current = '';
    setAddressDraft('');
    setAddressEditing(false);
    setAddressError(null);
    toolbarOpenRef.current = false;
    navExpandedRef.current = false;
    setToolbarOpen(false);
    setNavExpanded(false);
    setInfoOpen(false);
    setWebError(null);
    setEphemeralNotice(null);
    setPendingRemoteUrl(null);
    setPendingDeferredNav(null);
    setProcessTerminated(null);
    setUserNavigatedLocally(false);
    const nextBinding = createDocumentBinding(canonicalLoadUrl, { pending: true });
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
    setCurrentUrl(canonicalLoadUrl);
    if (canonicalLoadUrl === activeLoadUrlRef.current) {
      setReloadNonce((n) => n + 1);
    } else {
      setActiveLoadUrl(canonicalLoadUrl);
    }
  }, [
    isUserActionCurrent,
    canonicalLoadUrl,
    ownerIdentity,
    instanceIdentity,
    createDocumentBinding,
    addressEditingSV,
  ]);

  const handleReload = useCallback(() => {
    if (!isUserActionCurrent()) return;
    const liveTerminated = processTerminatedRef.current;
    if (liveTerminated) {
      if (
        liveTerminated.ownerIdentity !== ownerIdentity ||
        liveTerminated.instanceIdentity !== instanceIdentity
      ) {
        return;
      }
      const target =
        classifyCobrowserUrl(liveTerminated.lastUrl).loadUrl || tabRef.current.urlInfo.loadUrl;
      if (!target) return;
      processExitEpochRef.current += 1;
      processTerminatedRef.current = null;
      pendingDeferredNavRef.current = null;
      webErrorRef.current = null;
      setProcessTerminated(null);
      setWebError(null);
      setPendingDeferredNav(null);
      setActiveLoadUrl(target);
      setCurrentUrl(target);
      const nextBinding = createDocumentBinding(target, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
      setReloadNonce((n) => n + 1);
      return;
    }
    const expectedInitialUrl =
      classifyCobrowserUrl(activeLoadUrlRef.current || canonicalLoadUrl || '').loadUrl || '';
    const liveTargetId = nativeTargetStateRef.current.targetId;
    const reloadCap = getCobrowserNativeReloadCapability();
    if (webViewRef.current && reloadCap === 'v2_ready' && liveTargetId) {
      // 单次操作严格至多一次派发（at-most-once）：
      //  - 仅在调用原生前确定模块缺失或协议不兼容时走下方同步降级，绝不调用不兼容签名；
      //  - 一旦进入原生异步刷新桥，绝不在 timeout/error/cancelled/unsafe_request_semantics 后二次补发 webView.reload()；
      //  - 所有回执分支首先以 activeNativeReloadRef 的精确 (targetId, token) 身份门控，过期/被替代/已清除的旧回执一律丢弃。
      const prevReload = activeNativeReloadRef.current;
      if (prevReload && prevReload.targetId === liveTargetId) {
        cancelCobrowserReloadNative(liveTargetId, prevReload.token);
      }
      const reqToken = createOpaqueCobrowserNativeRequestToken();
      activeNativeReloadRef.current = {
        targetId: liveTargetId,
        token: reqToken,
        observedLoadStartAfterDispatch: false,
        observedLoadFinishAfterDispatch: false,
      };

      const prevWebError = webErrorRef.current;
      const prevLoading = loadingRef.current;
      const capturedOwner = ownerIdentity;
      const capturedInstance = instanceIdentity;
      const capturedAuthEpoch = renderAuthEpoch;
      const capturedExitEpoch = renderProcessExitEpoch;
      const capturedTab = tab;

      const guard = provisionalReloadGuardRef.current;
      const allowInitialGetReplay = Boolean(
        expectedInitialUrl &&
          isPlainGetWebViewSource(webViewSource) &&
          guard.instanceIdentity === instanceIdentity &&
          guard.initialUrl === (activeLoadUrlRef.current || '') &&
          guard.unsafeReason === null,
      );

      // 推进文档世代阻断重载前旧探针定时器覆盖，同时保留 prevWebError 直到原生确认已派发（被拒时不错误吞掉错误页）
      setEphemeralNotice(null);
      const reloadBinding = createDocumentBinding(
        currentUrlRef.current || activeLoadUrlRef.current || canonicalLoadUrl || '',
        { pending: true },
      );
      docThemeBindingRef.current = reloadBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: reloadBinding.docEpoch,
        surface: null,
      });

      reloadCobrowserWebViewNative(liveTargetId, expectedInitialUrl, {
        allowInitialGetReplay,
        requestToken: reqToken,
      }).then((receipt) => {
        // 严格按 (targetId, requestToken) 门控所有回执分支：
        // 只要 token 已被新刷新替代、或已被 Stop/显式新导航/隐藏/撤权/切账号/卸载清除，立即静默丢弃，
        // 绝不允许旧成功回执写回 loading=true 或旧取消/拒绝回执抹掉新一轮状态。
        // 注意：普通 WebView onLoadStart/onLoadEnd/onError 不会清除当前 token（仅记录派发后观测标记），
        // 从而保证“前一导航恰好 onLoadEnd 完成 → 当前刷新返回 unsafe_request_semantics”仍能向用户呈现拒绝提示，
        // 同时也不会让延迟成功回执覆盖已完成的导航状态。
        const liveActive = activeNativeReloadRef.current;
        if (
          !liveActive ||
          liveActive.targetId !== liveTargetId ||
          liveActive.token !== reqToken ||
          receipt.requestToken !== reqToken
        ) {
          return;
        }
        activeNativeReloadRef.current = null;
        if (
          !mountedRef.current ||
          !canLoadRef.current ||
          !isPageActiveRef.current ||
          capturedOwner !== ownerIdentityRef.current ||
          capturedInstance !== instanceIdentityRef.current ||
          capturedAuthEpoch !== authEpochRef.current ||
          capturedExitEpoch !== processExitEpochRef.current ||
          processTerminatedRef.current !== null ||
          !cobrowserTabMatchesActionSnapshot(tabRef.current, capturedTab)
        ) {
          return;
        }
        const hasNewerNavEvent =
          liveActive.observedLoadStartAfterDispatch || liveActive.observedLoadFinishAfterDispatch;
        if (receipt.reloaded) {
          // 若派发后 WebView 已上报新的 onLoadStart / onLoadEnd / onError，以实时导航状态为准，
          // 绝不因延迟成功回执把已完成页面改回 loading=true 或将进度条倒退至 0.12。
          if (!hasNewerNavEvent) {
            webErrorRef.current = null;
            setWebError(null);
            setLoading(true);
            progressSV.value = 0.12;
          }
          return;
        }
        // timeout / error 属于“原生可能已执行或仍在排队”的未知结果：严禁重投 webView.reload()
        if (mayHaveDispatchedNativeReload(receipt.reason)) {
          return;
        }
        // 原生明确未派发（unsafe_request_semantics / reload_unavailable / not_found / not_visible / cancelled 等）：
        // 严禁二次派发或隐式伪造 GET。仅当派发后未发生新的导航起止事件时恢复先前错误页/加载态；
        // 无论前一导航是否恰好刚结束，均必须向用户呈现明确的语义拒绝提示。
        if (!hasNewerNavEvent) {
          if (prevWebError && !webErrorRef.current) {
            webErrorRef.current = prevWebError;
            setWebError(prevWebError);
          }
          if (!prevLoading) {
            setLoading(false);
          }
        }
        if (
          receipt.reason === 'unsafe_request_semantics' ||
          receipt.reason === 'reload_unavailable'
        ) {
          setEphemeralNotice({
            tone: 'warn',
            text: '当前页面尚未完成首次加载且存在跳转或非 GET/自定义请求语义，无法安全原位刷新。',
          });
        }
      });
      return;
    }

    // 原生刷新桥确定不可用或旧二进制协议不兼容（严禁尝试调用不兼容 3 参签名）时，派发前同步安全降级，保证单次点击至多一次派发
    webErrorRef.current = null;
    setWebError(null);
    setEphemeralNotice(
      reloadCap === 'legacy_incompatible'
        ? {
            tone: 'info',
            text: '当前客户端原生版本较旧，已安全降级为常规刷新（完整原生零重建刷新需重新编译安装客户端）。',
          }
        : null,
    );
    setLoading(true);
    progressSV.value = 0.12;
    const reloadBinding = createDocumentBinding(
      currentUrlRef.current || activeLoadUrlRef.current || canonicalLoadUrl || '',
      { pending: true },
    );
    docThemeBindingRef.current = reloadBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: reloadBinding.docEpoch,
      surface: null,
    });
    if (webViewRef.current) {
      webViewRef.current.reload();
    } else {
      setReloadNonce((n) => n + 1);
    }
  }, [
    isUserActionCurrent,
    ownerIdentity,
    instanceIdentity,
    renderAuthEpoch,
    renderProcessExitEpoch,
    tab,
    webViewSource,
    canonicalLoadUrl,
    createDocumentBinding,
    progressSV,
  ]);

  const handleReloadOrStop = useCallback(() => {
    if (!isUserActionCurrent()) return;
    if (!processTerminatedRef.current && loading) {
      activeNativeReloadRef.current = null;
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      webViewRef.current?.stopLoading();
      setLoading(false);
      return;
    }
    handleReload();
  }, [isUserActionCurrent, loading, handleReload]);

  const handleRecoverTerminatedProcess = useCallback(() => {
    if (!isUserActionCurrent({ requireTerminatedProcess: true })) return;
    const liveTerminated = processTerminatedRef.current;
    if (
      !liveTerminated ||
      !processTerminated ||
      liveTerminated.ownerIdentity !== ownerIdentity ||
      liveTerminated.instanceIdentity !== instanceIdentity ||
      liveTerminated.lastUrl !== processTerminated.lastUrl
    ) {
      return;
    }
    const safeTarget =
      classifyCobrowserUrl(liveTerminated.lastUrl).loadUrl || tabRef.current.urlInfo.loadUrl;
    if (!safeTarget) return;
    processExitEpochRef.current += 1;
    processTerminatedRef.current = null;
    pendingDeferredNavRef.current = null;
    webErrorRef.current = null;
    setProcessTerminated(null);
    setWebError(null);
    setPendingDeferredNav(null);
    setActiveLoadUrl(safeTarget);
    setCurrentUrl(safeTarget);
    const nextBinding = createDocumentBinding(safeTarget, { pending: true });
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
    setReloadNonce((n) => n + 1);
  }, [isUserActionCurrent, processTerminated, ownerIdentity, instanceIdentity, createDocumentBinding]);

  const handleApplyPendingDeferredNav = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    const livePending = pendingDeferredNavRef.current;
    if (
      !livePending ||
      !pendingDeferredNav ||
      livePending.ownerIdentity !== ownerIdentity ||
      livePending.instanceIdentity !== instanceIdentity ||
      livePending.url !== pendingDeferredNav.url ||
      livePending.kind !== pendingDeferredNav.kind
    ) {
      return;
    }
    const check = decideWebViewNavigation(livePending.url, {
      isTopFrame: true,
      isPopup: livePending.kind === 'popup',
    });
    pendingDeferredNavRef.current = null;
    setPendingDeferredNav(null);
    if (!check.allow || !check.normalizedUrl) return;
    activeNativeReloadRef.current = null;
    cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
    webErrorRef.current = null;
    setWebError(null);
    setUserNavigatedLocally(check.normalizedUrl !== tabRef.current.urlInfo.loadUrl);
    const nextBinding = createDocumentBinding(check.normalizedUrl, { pending: true });
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
    setActiveLoadUrl(check.normalizedUrl);
    setCurrentUrl(check.normalizedUrl);
  }, [isUserActionCurrent, pendingDeferredNav, ownerIdentity, instanceIdentity, createDocumentBinding]);

  const handleRetryAfterError = useCallback(() => {
    if (!isUserActionCurrent({ requireLiveProcess: true })) return;
    if (!webErrorRef.current) return;
    webErrorRef.current = null;
    setWebError(null);
    const nextBinding = createDocumentBinding(
      currentUrlRef.current || activeLoadUrlRef.current || canonicalLoadUrl || '',
      { pending: true },
    );
    docThemeBindingRef.current = nextBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: nextBinding.docEpoch,
      surface: null,
      pageCanvas: null,
    });
    setReloadNonce((n) => n + 1);
  }, [isUserActionCurrent, ownerIdentity, instanceIdentity, canonicalLoadUrl, createDocumentBinding]);

  const handleUpgradeToHttps = useCallback(
    (httpsUrl: string) => {
      if (!isUserActionCurrent({ requireLiveProcess: true })) return;
      if (!webErrorRef.current || webErrorRef.current.httpsFallbackUrl !== httpsUrl) return;
      const check = classifyCobrowserUrl(httpsUrl);
      if (!check.canLoadInWebView || !check.loadUrl) return;
      activeNativeReloadRef.current = null;
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      webErrorRef.current = null;
      pendingDeferredNavRef.current = null;
      setWebError(null);
      setPendingDeferredNav(null);
      setEphemeralNotice({
        tone: 'info',
        text: '已改用 HTTPS 在本机重新加载（不影响电脑端）。',
      });
      setUserNavigatedLocally(true);
      const nextBinding = createDocumentBinding(check.loadUrl, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
      setActiveLoadUrl(check.loadUrl);
      setCurrentUrl(check.loadUrl);
    },
    [isUserActionCurrent, ownerIdentity, instanceIdentity, createDocumentBinding],
  );

  const handleShouldStartLoadWithRequest = useCallback(
    (req: { url: string; isTopFrame?: boolean; navigationType?: string }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return false;
      }
      const isTopFrame = req.isTopFrame !== false;
      const decision = decideWebViewNavigation(req.url, {
        isTopFrame,
        isPopup: false,
      });
      if (!decision.allow) {
        if (isPageActiveRef.current) {
          setEphemeralNotice({
            tone: 'warn',
            text: `已拦截跳转：${decision.reason}`,
          });
        }
        return false;
      }
      // 收起/非当前标签/App退后台时，阻止后台脚本发起新的顶层跳转，改为返回后由用户决定
      if (
        !isPageActiveRef.current &&
        isTopFrame &&
        decision.normalizedUrl &&
        decision.normalizedUrl !== activeLoadUrlRef.current &&
        decision.normalizedUrl !== currentUrlRef.current
      ) {
        setPendingDeferredNav({
          url: decision.normalizedUrl,
          ownerIdentity,
          instanceIdentity,
          kind: 'redirect',
        });
        return false;
      }
      if (isTopFrame) {
        const navType = typeof req.navigationType === 'string' ? req.navigationType.toLowerCase() : '';
        if (navType === 'formsubmit' || navType === 'formresubmit') {
          provisionalReloadGuardRef.current.unsafeReason = 'form_navigation';
        } else if (
          decision.normalizedUrl &&
          provisionalReloadGuardRef.current.initialUrl &&
          !cobrowserUrlsMatchIgnoringFragment(
            decision.normalizedUrl,
            provisionalReloadGuardRef.current.initialUrl,
          )
        ) {
          provisionalReloadGuardRef.current.unsafeReason = 'redirect_or_target_changed';
        }
      }
      return true;
    },
    [ownerIdentity, instanceIdentity],
  );

  const handleOpenWindow = useCallback(
    (event: { nativeEvent?: { targetUrl?: string } }) => {
      // 校验当前账号/会话/标签实例身份与授权，拦截过期实例延迟事件
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const targetUrl = String(event?.nativeEvent?.targetUrl || '').trim();
      const decision = decideWebViewNavigation(targetUrl, {
        isTopFrame: true,
        isPopup: true,
      });
      if (!decision.allow || !decision.normalizedUrl) {
        if (isPageActiveRef.current) {
          setEphemeralNotice({
            tone: 'warn',
            text: `已拦截弹窗地址：${decision.allow ? '无法加载' : decision.reason}`,
          });
        }
        return;
      }
      // 收起、非当前标签或 App 退后台时绝不改动 source 触发后台加载，暂存待恢复后由用户显式打开
      if (!isPageActiveRef.current) {
        setPendingDeferredNav({
          url: decision.normalizedUrl,
          ownerIdentity,
          instanceIdentity,
          kind: 'popup',
        });
        return;
      }
      setWebError(null);
      setPendingDeferredNav(null);
      setUserNavigatedLocally(true);
      const nextBinding = createDocumentBinding(decision.normalizedUrl, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
      setActiveLoadUrl(decision.normalizedUrl);
      setCurrentUrl(decision.normalizedUrl);
      setEphemeralNotice({
        tone: 'info',
        text: '新窗口已在当前标签页内打开（仅留本机，不影响桌面端）。',
      });
    },
    [ownerIdentity, instanceIdentity, createDocumentBinding],
  );

  const handleNavigationStateChange = useCallback(
    (navState: WebViewNavigation) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      setCanGoBack(Boolean(navState.canGoBack));
      setCanGoForward(Boolean(navState.canGoForward));
      setLoading(Boolean(navState.loading));
      const nextUrl = typeof navState.url === 'string' ? navState.url.trim() : '';
      if (nextUrl) {
        if (
          provisionalReloadGuardRef.current.initialUrl &&
          !cobrowserUrlsMatchIgnoringFragment(nextUrl, provisionalReloadGuardRef.current.initialUrl)
        ) {
          provisionalReloadGuardRef.current.unsafeReason = 'redirect_or_target_changed';
        }
        setCurrentUrl(nextUrl);
        if (canonicalLoadUrl && nextUrl !== canonicalLoadUrl) {
          setUserNavigatedLocally(true);
        }
        const nextInfo = extractHttpOriginAndPath(nextUrl);
        if (nextInfo) {
          const cur = docThemeBindingRef.current;
          // 按本机完整 URL（含 query/hash，仅留内存不外传）判变，确保同 pathname 仅变 query/hash 的 SPA 路由也推进代次
          const fullUrlChanged = nextInfo.normalizedFullUrl !== cur.expectedFullUrl;
          if (cur.navigationPending) {
            // 正在加载中的重定向（如 302 跳转）：同步目标文档完整 URL，保持 pending 等 onLoadEnd 统一注入
            if (fullUrlChanged) {
              const redirected = createDocumentBinding(nextUrl, { pending: true });
              docThemeBindingRef.current = redirected;
              setSampledSurfaceState({
                ownerIdentity,
                instanceIdentity,
                docEpoch: redirected.docEpoch,
                surface: null,
              });
            }
          } else if (!navState.loading && fullUrlChanged) {
            // SPA 同文档路由切换（iOS/Android pushState / replaceState / popstate / hashchange，含仅变 query/hash）：
            // 同步推进路由采样代次 + 签发新 probe token + 立刻在主帧重采，阻断旧路由延迟消息覆盖并确保正向继续采样。
            const spaBinding = createDocumentBinding(
              nextUrl,
              { pending: false, preserveInitialPath: nextInfo.origin === cur.expectedOrigin },
              cur,
            );
            docThemeBindingRef.current = spaBinding;
            setSampledSurfaceState((prev) => ({
              ownerIdentity,
              instanceIdentity,
              docEpoch: spaBinding.docEpoch,
              surface: null,
              pageCanvas:
                prev.ownerIdentity === ownerIdentity &&
                prev.instanceIdentity === instanceIdentity &&
                nextInfo.origin === cur.expectedOrigin
                  ? prev.pageCanvas
                  : null,
            }));
            try {
              webViewRef.current?.injectJavaScript(buildCobrowserThemeProbeJs(spaBinding.token));
              webViewRef.current?.injectJavaScript(buildCobrowserInputFocusProbeJs(spaBinding.token));
            } catch {
              // ignore native race
            }
          }
        }
      }
      const nextTitle = typeof navState.title === 'string' ? navState.title.trim() : '';
      if (nextTitle && nextTitle !== nextUrl) {
        onLiveTitleChange?.(tab.key, nextTitle);
      }
    },
    [canonicalLoadUrl, onLiveTitleChange, tab.key, ownerIdentity, instanceIdentity, createDocumentBinding],
  );

  const handleLoadStart = useCallback(
    (e?: { nativeEvent?: { url?: string; loading?: boolean } }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const nextUrl =
        (typeof e?.nativeEvent?.url === 'string' ? e.nativeEvent.url.trim() : '') ||
        currentUrlRef.current ||
        activeLoadUrlRef.current ||
        '';
      if (
        typeof e?.nativeEvent?.url === 'string' &&
        e.nativeEvent.url.trim() &&
        provisionalReloadGuardRef.current.initialUrl &&
        !cobrowserUrlsMatchIgnoringFragment(
          e.nativeEvent.url.trim(),
          provisionalReloadGuardRef.current.initialUrl,
        )
      ) {
        provisionalReloadGuardRef.current.unsafeReason = 'redirect_or_target_changed';
      }
      resetWebInputFocus();
      const nextInfo = extractHttpOriginAndPath(nextUrl);
      const cur = docThemeBindingRef.current;

      // Android 特有差异（实查 RNCWebViewClient.doUpdateVisitedHistory）：
      // SPA pushState/replaceState/hashchange 会触发 TopLoadingStartEvent 且 loading=false（progress 仍为 100），
      // 且后续不会触发 onPageFinished/onLoadEnd。此处识别该同文档路由切换并立即签发新代次 + 注入探针，
      // 既让旧路由 token 立即失效，又防止 navigationPending 卡死导致正向采样中断。
      const isAndroidSameDocSpaRoute =
        e?.nativeEvent?.loading === false &&
        !cur.navigationPending &&
        nextInfo !== null &&
        nextInfo.origin === cur.expectedOrigin &&
        nextInfo.normalizedFullUrl !== cur.expectedFullUrl;

      if (isAndroidSameDocSpaRoute) {
        setCurrentUrl(nextUrl);
        if (canonicalLoadUrl && nextUrl !== canonicalLoadUrl) {
          setUserNavigatedLocally(true);
        }
        const spaBinding = createDocumentBinding(
          nextUrl,
          { pending: false, preserveInitialPath: true },
          cur,
        );
        docThemeBindingRef.current = spaBinding;
        setSampledSurfaceState((prev) => ({
          ownerIdentity,
          instanceIdentity,
          docEpoch: spaBinding.docEpoch,
          surface: null,
          pageCanvas:
            prev.ownerIdentity === ownerIdentity && prev.instanceIdentity === instanceIdentity
              ? prev.pageCanvas
              : null,
        }));
        try {
          webViewRef.current?.injectJavaScript(buildCobrowserThemeProbeJs(spaBinding.token));
          webViewRef.current?.injectJavaScript(buildCobrowserInputFocusProbeJs(spaBinding.token));
        } catch {
          // ignore native race
        }
        return;
      }

      if (activeNativeReloadRef.current) {
        activeNativeReloadRef.current.observedLoadStartAfterDispatch = true;
      }
      webErrorRef.current = null;
      setLoading(true);
      progressSV.value = 0.12;
      setWebError(null);
      if (usesNativeObscuredInsets && !isNativeObscuredConfirmedRef.current) {
        syncNativeObscuredInset(desiredObscuredBottomInsetRef.current);
      }
      // 每次真实顶层导航开始（含 A→B 与同 URL 重载）立即推进文档世代并清零旧色，阻断旧文档迟到消息覆盖
      const nextBinding = createDocumentBinding(nextUrl, { pending: true });
      docThemeBindingRef.current = nextBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: nextBinding.docEpoch,
        surface: null,
      });
    },
    [
      ownerIdentity,
      instanceIdentity,
      canonicalLoadUrl,
      createDocumentBinding,
      usesNativeObscuredInsets,
      syncNativeObscuredInset,
      resetWebInputFocus,
      progressSV,
    ],
  );

  const handleLoadProgress = useCallback(
    (e: { nativeEvent: { progress: number } }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const p = Number(e?.nativeEvent?.progress ?? 0);
      progressSV.value = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0;
    },
    [ownerIdentity, instanceIdentity, progressSV],
  );

  const handleLoadEnd = useCallback(
    (e?: { nativeEvent?: { url?: string } }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      if (activeNativeReloadRef.current) {
        activeNativeReloadRef.current.observedLoadFinishAfterDispatch = true;
      }
      setLoading(false);
      progressSV.value = 1;
      // 文档加载完毕：按本机完整 URL（含 query/hash）核对最终落地地址（覆盖 302 重定向与 iOS HistoryShim SPA 路由），
      // 关闭 pending 并在主帧注入绑定本世代 token 的只读探针
      const loadedUrl =
        (typeof e?.nativeEvent?.url === 'string' ? e.nativeEvent.url.trim() : '') ||
        currentUrlRef.current ||
        activeLoadUrlRef.current ||
        '';
      const loadedInfo = extractHttpOriginAndPath(loadedUrl);
      let activeBinding = docThemeBindingRef.current;
      if (loadedInfo && loadedInfo.normalizedFullUrl !== activeBinding.expectedFullUrl) {
        const isSameOriginSpa =
          !activeBinding.navigationPending && loadedInfo.origin === activeBinding.expectedOrigin;
        activeBinding = createDocumentBinding(
          loadedUrl,
          { pending: false, preserveInitialPath: isSameOriginSpa },
          activeBinding,
        );
        docThemeBindingRef.current = activeBinding;
        setSampledSurfaceState((prev) => ({
          ownerIdentity,
          instanceIdentity,
          docEpoch: activeBinding.docEpoch,
          surface: null,
          pageCanvas:
            isSameOriginSpa &&
            prev.ownerIdentity === ownerIdentity &&
            prev.instanceIdentity === instanceIdentity
              ? prev.pageCanvas
              : null,
        }));
      } else {
        activeBinding = { ...activeBinding, navigationPending: false };
        docThemeBindingRef.current = activeBinding;
      }
      if (usesNativeObscuredInsets && !isNativeObscuredConfirmedRef.current) {
        syncNativeObscuredInset(desiredObscuredBottomInsetRef.current);
      }
      try {
        webViewRef.current?.injectJavaScript(buildCobrowserThemeProbeJs(activeBinding.token));
        webViewRef.current?.injectJavaScript(buildCobrowserInputFocusProbeJs(activeBinding.token));
        if (Platform.OS === 'android') {
          webViewRef.current?.injectJavaScript(
            buildCobrowserAndroidBottomSpacerJs(scrollBottomInset),
          );
        }
      } catch {
        // ignore native race
      }
    },
    [
      ownerIdentity,
      instanceIdentity,
      createDocumentBinding,
      scrollBottomInset,
      usesNativeObscuredInsets,
      syncNativeObscuredInset,
      progressSV,
    ],
  );

  // iOS 26+ 原生 WKWebView.obscuredContentInsets 同步（每请求独立 token；失权/崩溃/切换/卸载时立即取消在途请求）
  useEffect(() => {
    if (!usesNativeObscuredInsets || !canLoad || !activeLoadUrl || processTerminated !== null) {
      nativeInsetReqSeqRef.current += 1;
      activeNativeRequestRef.current = null;
      cancelCobrowserObscuredBottomInset(nativeViewportTargetId, '');
      nativeAppliedBottomRef.current = { targetId: nativeViewportTargetId, bottom: 0 };
      setConfirmedNativeInset((prev) =>
        !prev.confirmed &&
        prev.ownerIdentity === ownerIdentity &&
        prev.instanceIdentity === instanceIdentity &&
        prev.targetId === nativeViewportTargetId &&
        prev.nativeAppliedBottom === 0
          ? prev
          : {
              ownerIdentity,
              instanceIdentity,
              targetId: nativeViewportTargetId,
              confirmed: false,
              nativeAppliedBottom: 0,
              lastReason: usesNativeObscuredInsets ? 'cancelled' : 'unsupported',
            },
      );
      return;
    }
    const effectToken = syncNativeObscuredInset(desiredObscuredBottomInset);
    return () => {
      nativeInsetReqSeqRef.current += 1;
      if (effectToken) {
        cancelCobrowserObscuredBottomInset(nativeViewportTargetId, effectToken);
      }
      const active = activeNativeRequestRef.current;
      if (active && active.targetId === nativeViewportTargetId) {
        // 跨 effect 变动中止的在途非零写入，其原生状态视为未知（可能已写）：
        // 保留到同一原生实例整个生命周期，绝不在 effect cleanup 中丢失，只有清零确认或确定实例销毁才复位。
        if (active.requestedBottom > 0) {
          const curSuspected =
            nativeAppliedBottomRef.current.targetId === nativeViewportTargetId
              ? nativeAppliedBottomRef.current.bottom
              : 0;
          nativeAppliedBottomRef.current = {
            targetId: nativeViewportTargetId,
            bottom: Math.max(curSuspected, active.requestedBottom),
          };
        }
        if (active.token !== effectToken) {
          cancelCobrowserObscuredBottomInset(nativeViewportTargetId, active.token);
        }
        activeNativeRequestRef.current = null;
      }
    };
  }, [
    usesNativeObscuredInsets,
    canLoad,
    activeLoadUrl,
    processTerminated,
    ownerIdentity,
    instanceIdentity,
    nativeViewportTargetId,
    desiredObscuredBottomInset,
    syncNativeObscuredInset,
  ]);

  // Android 端 sheet 档位变更时同步更新透明尾块高度（尽力保证常规网页尾端可滚出渐变与 sheet 上方）
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    if (!canLoad || !activeLoadUrl || loading || processTerminated !== null) return;
    try {
      webViewRef.current?.injectJavaScript(buildCobrowserAndroidBottomSpacerJs(scrollBottomInset));
    } catch {
      // ignore native race
    }
  }, [canLoad, activeLoadUrl, loading, processTerminated, scrollBottomInset]);

  const handleWebMessage = useCallback(
    (e: { nativeEvent?: { data?: string; url?: string } }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        webErrorRef.current !== null ||
        processTerminatedRef.current !== null ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      // 0) 网页可编辑控件焦点消息（与当前文档世代 token + 主帧 origin 强绑定，零输入内容上报）
      const binding = docThemeBindingRef.current;
      const focusMsg = parseCobrowserInputFocusMessage(e?.nativeEvent?.data, {
        expectedToken: binding.token,
        expectedUrl: currentUrlRef.current || activeLoadUrlRef.current,
      });
      if (focusMsg) {
        const nativeUrlInfo = extractHttpOriginAndPath(e?.nativeEvent?.url);
        if (
          !nativeUrlInfo ||
          !binding.expectedOrigin ||
          nativeUrlInfo.origin === binding.expectedOrigin
        ) {
          const isProgrammaticWithoutKeyboard =
            focusMsg.focused &&
            !focusMsg.reengage &&
            focusMsg.programmatic === true &&
            !keyboardVisibleRef.current;
          updateWebInputFocusState({
            focused: focusMsg.focused,
            crossOriginIframe: focusMsg.crossOriginIframe,
            keyboardDismissed: isProgrammaticWithoutKeyboard,
          });
        }
        return;
      }
      // 1) 严格内容校验（仅纯 UI 配色数据，不作为安全边界；无关消息/非法结构直接忽略，不污染现有状态）
      const validated = parseStrictCobrowserThemeMessage(e?.nativeEvent?.data);
      if (!validated) return;
      // 2) 严格核对当前文档世代 token、主帧标志与原生 frame URL/origin（拦截 A→B 迟到消息、同 URL 重载前旧消息、iframe 与切账号消息）
      if (!doesThemeMessageMatchDocument(validated, binding, e?.nativeEvent?.url)) {
        return;
      }
      const surface = extractCobrowserSampledSurface(validated);
      const pageCanvas = extractCobrowserPageCanvasSurface(validated, {
        fallbackBaseHex: colors.drawerBackground,
      });
      setSampledSurfaceState((prev) => {
        if (
          prev.ownerIdentity === ownerIdentity &&
          prev.instanceIdentity === instanceIdentity &&
          prev.docEpoch === binding.docEpoch &&
          prev.surface?.hex === surface?.hex &&
          prev.surface?.source === surface?.source &&
          prev.pageCanvas?.hex === pageCanvas?.hex &&
          prev.pageCanvas?.isTransparent === pageCanvas?.isTransparent &&
          prev.pageCanvas?.hasDarkBodyText === pageCanvas?.hasDarkBodyText
        ) {
          return prev;
        }
        return {
          ownerIdentity,
          instanceIdentity,
          docEpoch: binding.docEpoch,
          surface,
          pageCanvas,
        };
      });
    },
    [
      ownerIdentity,
      instanceIdentity,
      colors.drawerBackground,
      updateWebInputFocusState,
    ],
  );

  const handleWebError = useCallback(
    (e: { nativeEvent?: { description?: string; code?: number; url?: string } }) => {
      if (
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const desc = String(e?.nativeEvent?.description || '网页加载失败').trim();
      const code = e?.nativeEvent?.code;
      const rawFailedUrl = typeof e?.nativeEvent?.url === 'string' ? e.nativeEvent.url.trim() : '';
      if (
        rawFailedUrl &&
        provisionalReloadGuardRef.current.initialUrl &&
        !cobrowserUrlsMatchIgnoringFragment(
          rawFailedUrl,
          provisionalReloadGuardRef.current.initialUrl,
        )
      ) {
        provisionalReloadGuardRef.current.unsafeReason = 'redirect_or_target_changed';
      }
      const failedUrl = String(rawFailedUrl || activeLoadUrlRef.current || '').trim();
      const failedInfo = classifyCobrowserUrl(failedUrl);
      const isAts = isLikelyIosAtsError(code, desc, failedInfo.isCleartextHttp);
      const clearedBinding = createDocumentBinding('', { pending: true });
      docThemeBindingRef.current = clearedBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: clearedBinding.docEpoch,
        surface: null,
      });
      if (activeNativeReloadRef.current) {
        activeNativeReloadRef.current.observedLoadFinishAfterDispatch = true;
      }
      const nextWebError: WebErrorState = {
        description: isAts
          ? 'iOS 系统网络安全策略（ATS）已阻止加载此公网明文 HTTP 网页。'
          : failedInfo.kind === 'remote_lan'
            ? `无法访问该内网/局域网地址（${desc}）。该地址相对远端电脑所在网络，请确认手机当前网络是否可达。`
            : desc,
        isAtsCleartext: isAts,
        httpsFallbackUrl: isAts ? upgradeHttpToHttpsUrl(failedUrl) : null,
      };
      webErrorRef.current = nextWebError;
      setLoading(false);
      setWebError(nextWebError);
    },
    [ownerIdentity, instanceIdentity, createDocumentBinding],
  );

  const handleHttpError = useCallback(
    (e: { nativeEvent?: { statusCode?: number } }) => {
      if (
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const statusCode = e?.nativeEvent?.statusCode;
      if (statusCode && statusCode >= 400) {
        setEphemeralNotice({
          tone: 'warn',
          text: `页面返回 HTTP ${statusCode}（使用手机本地独立会话，如需登录请直接在页面内登录）。`,
        });
      }
    },
    [ownerIdentity, instanceIdentity],
  );

  // iOS WKWebView 进程终止（iOS 不区分崩溃与系统回收）：同步推进进程代次阻断退出前旧闭包，绝不在后台静默重建/重载
  const handleContentProcessDidTerminate = useCallback(() => {
    if (
      !mountedRef.current ||
      !canLoadRef.current ||
      instanceIdentity !== instanceIdentityRef.current ||
      ownerIdentity !== ownerIdentityRef.current
    ) {
      return;
    }
    const nextTerminated: ProcessTerminatedState = {
      ownerIdentity,
      instanceIdentity,
      reason: 'unknown',
      lastUrl: currentUrlRef.current || activeLoadUrlRef.current || '',
    };
    processExitEpochRef.current += 1;
    processTerminatedRef.current = nextTerminated;
    activeNativeReloadRef.current = null;
    cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
    pendingDeferredNavRef.current = null;
    webErrorRef.current = null;
    resetWebInputFocus();
    toolbarOpenRef.current = false;
    navExpandedRef.current = false;
    webScrollBaselineYRef.current = null;
    addressEditingRef.current = false;
    addressEditingSV.value = false;
    addressDraftRef.current = '';
    const clearedBinding = createDocumentBinding('', { pending: true });
    docThemeBindingRef.current = clearedBinding;
    setSampledSurfaceState({
      ownerIdentity,
      instanceIdentity,
      docEpoch: clearedBinding.docEpoch,
      surface: null,
    });
    setLoading(false);
    setWebError(null);
    setPendingDeferredNav(null);
    setToolbarOpen(false);
    setNavExpanded(false);
    setAddressEditing(false);
    setAddressDraft('');
    setAddressError(null);
    setInfoOpen(false);
    setProcessTerminated(nextTerminated);
  }, [ownerIdentity, instanceIdentity, createDocumentBinding, addressEditingSV, resetWebInputFocus]);

  // Android RenderProcessGone（区分 didCrash 崩溃与系统终止）：同步推进进程代次阻断退出前旧闭包，绝不在后台静默重建/重载
  const handleRenderProcessGone = useCallback(
    (e: { nativeEvent?: { didCrash?: boolean } }) => {
      if (
        !mountedRef.current ||
        !canLoadRef.current ||
        instanceIdentity !== instanceIdentityRef.current ||
        ownerIdentity !== ownerIdentityRef.current
      ) {
        return;
      }
      const didCrash = e?.nativeEvent?.didCrash === true;
      const nextTerminated: ProcessTerminatedState = {
        ownerIdentity,
        instanceIdentity,
        reason: didCrash ? 'crash' : 'system_killed',
        lastUrl: currentUrlRef.current || activeLoadUrlRef.current || '',
      };
      processExitEpochRef.current += 1;
      processTerminatedRef.current = nextTerminated;
      activeNativeReloadRef.current = null;
      cancelCobrowserReloadNative(nativeTargetStateRef.current.targetId, '');
      pendingDeferredNavRef.current = null;
      webErrorRef.current = null;
      resetWebInputFocus();
      toolbarOpenRef.current = false;
      navExpandedRef.current = false;
      webScrollBaselineYRef.current = null;
      addressEditingRef.current = false;
      addressEditingSV.value = false;
      addressDraftRef.current = '';
      const clearedBinding = createDocumentBinding('', { pending: true });
      docThemeBindingRef.current = clearedBinding;
      setSampledSurfaceState({
        ownerIdentity,
        instanceIdentity,
        docEpoch: clearedBinding.docEpoch,
        surface: null,
      });
      setLoading(false);
      setWebError(null);
      setPendingDeferredNav(null);
      setToolbarOpen(false);
      setNavExpanded(false);
      setAddressEditing(false);
      setAddressDraft('');
      setAddressError(null);
      setInfoOpen(false);
      setProcessTerminated(nextTerminated);
    },
    [ownerIdentity, instanceIdentity, createDocumentBinding, addressEditingSV, resetWebInputFocus],
  );

  const handleRefreshTabs = useCallback(() => {
    if (
      !mountedRef.current ||
      !isPageActiveRef.current ||
      ownerIdentity !== ownerIdentityRef.current ||
      instanceIdentity !== instanceIdentityRef.current ||
      renderAuthEpoch !== authEpochRef.current
    ) {
      return;
    }
    onRefreshTabs();
  }, [ownerIdentity, instanceIdentity, renderAuthEpoch, onRefreshTabs]);

  const handleRequestReleaseBackgroundTabs = useCallback(() => {
    if (!isUserActionCurrent()) return;
    if (!onReleaseBackgroundTabs || backgroundRetainedCount <= 0) return;
    Alert.alert(
      '释放其他后台网页？',
      `将释放其余 ${backgroundRetainedCount} 个后台驻留网页以降低内存占用。这些网页中未提交的表单内容、滚动位置和本地浏览历史将会丢失，下次切回时将按电脑端原网址重新加载；当前正在查看的网页不受影响。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确认释放',
          style: 'destructive',
          onPress: () => {
            if (!isUserActionCurrent()) return;
            onReleaseBackgroundTabs();
          },
        },
      ],
    );
  }, [isUserActionCurrent, onReleaseBackgroundTabs, backgroundRetainedCount]);

  const showResetOrigin =
    Boolean(canonicalLoadUrl) && (userNavigatedLocally || currentUrl !== canonicalLoadUrl);
  const allDevicesOffline = !tab.hasOnlineDevice && deviceSummary.kind === 'all_offline';
  const currentUrlDisplay = currentUrlInfo.displayUrl || currentUrl;
  const compactUrl = compactUrlLabel(currentUrl || activeLoadUrl || '');
  const deviceLine = formatDeviceLine(tab);
  const isRemoteLan = currentUrlInfo.kind === 'remote_lan';
  const isCleartextHttp = currentUrlInfo.isCleartextHttp;
  const hasQueryOrFragment = currentUrlInfo.hasQueryOrFragment;

  const handleAddressDraftChange = useCallback(
    (v: string, expectedEditEpoch?: number) => {
      if (!isUserActionCurrent()) return;
      if (!addressEditingRef.current) return;
      if (expectedEditEpoch !== undefined && expectedEditEpoch !== editSessionEpochRef.current) {
        return;
      }
      addressDraftRef.current = v;
      setAddressDraft(v);
      setAddressError((prev) => (prev ? null : prev));
    },
    [isUserActionCurrent],
  );
  const handleToggleInfo = useCallback(() => {
    if (!isUserActionCurrent()) return;
    navExpandedRef.current = false;
    setNavExpanded(false);
    setInfoOpen((v) => !v);
  }, [isUserActionCurrent]);
  const handleCloseInfo = useCallback(() => {
    if (
      !mountedRef.current ||
      ownerIdentity !== ownerIdentityRef.current ||
      renderAuthEpoch !== authEpochRef.current
    ) {
      return;
    }
    setInfoOpen(false);
  }, [ownerIdentity, renderAuthEpoch]);
  const handleToolbarInteract = useCallback(() => {
    if (navExpandedRef.current) {
      navExpandedRef.current = false;
      setNavExpanded(false);
    }
  }, []);

  const isToolbarOpenLive = useCallback(() => toolbarOpenRef.current, []);

  const dockHandlersRef = useRef<CobrowserBottomDockHandlers>({
    ownerIdentity,
    authEpoch: renderAuthEpoch,
    processExitEpoch: renderProcessExitEpoch,
    editSessionEpoch: renderEditSessionEpoch,
    onToolbarCardLayout: handleToolbarCardLayout,
    onAddressDraftChange: handleAddressDraftChange,
    onClearAddressDraft: handleClearAddressDraft,
    onSubmitAddress: handleSubmitAddress,
    onCancelAddressEditor: handleCancelAddressEditor,
    onOpenAddressEditor: handleOpenAddressEditor,
    onExpandNavArrows: handleExpandNavArrows,
    onGoBack: handleGoBack,
    onGoForward: handleGoForward,
    onCollapseToolbar: handleCollapseToolbar,
    onReexpandToolbar: handleReexpandToolbar,
    isToolbarOpen: isToolbarOpenLive,
    onResetToCanonical: handleResetToCanonical,
    onReload: handleReload,
    onReloadOrStop: handleReloadOrStop,
    onToggleInfo: handleToggleInfo,
    onCloseInfo: handleCloseInfo,
    onRefreshTabs: handleRefreshTabs,
    onReleaseBackgroundTabs: handleRequestReleaseBackgroundTabs,
    onToolbarInteract: handleToolbarInteract,
  });
  dockHandlersRef.current = {
    ownerIdentity,
    authEpoch: renderAuthEpoch,
    processExitEpoch: renderProcessExitEpoch,
    editSessionEpoch: renderEditSessionEpoch,
    onToolbarCardLayout: handleToolbarCardLayout,
    onAddressDraftChange: handleAddressDraftChange,
    onClearAddressDraft: handleClearAddressDraft,
    onSubmitAddress: handleSubmitAddress,
    onCancelAddressEditor: handleCancelAddressEditor,
    onOpenAddressEditor: handleOpenAddressEditor,
    onExpandNavArrows: handleExpandNavArrows,
    onGoBack: handleGoBack,
    onGoForward: handleGoForward,
    onCollapseToolbar: handleCollapseToolbar,
    onReexpandToolbar: handleReexpandToolbar,
    isToolbarOpen: isToolbarOpenLive,
    onResetToCanonical: handleResetToCanonical,
    onReload: handleReload,
    onReloadOrStop: handleReloadOrStop,
    onToggleInfo: handleToggleInfo,
    onCloseInfo: handleCloseInfo,
    onRefreshTabs: handleRefreshTabs,
    onReleaseBackgroundTabs: handleRequestReleaseBackgroundTabs,
    onToolbarInteract: handleToolbarInteract,
  };

  const bottomDockProps = useMemo<CobrowserBottomDockProps | null>(() => {
    // 只要当前是可加载的活跃网页标签即保持 Dock 预挂（!toolbarOpen 时通过 UI 线程形变收隐且 pointerEvents='none'），
    // 彻底消除点击小胶囊展开时冷挂载原生玻璃卡的卡顿、收起时 0ms 瞬灭以及地址编辑首帧等待 TextInput 挂载的延迟；
    // 切页、收起工作区、授权撤销或渲染进程退出时仍同步返回 null 彻底卸载，保证跨账号/会话零泄漏。
    if (
      !canLoad ||
      !activeLoadUrl ||
      !webViewSource ||
      !isPageActive ||
      processTerminated !== null
    ) {
      return null;
    }
    return {
      ownerIdentity,
      authEpoch: renderAuthEpoch,
      processExitEpoch: renderProcessExitEpoch,
      editSessionEpoch: renderEditSessionEpoch,
      activeSheetTopY,
      hasSheetTopY,
      sheetTopYMax,
      kbAnimHeight,
      hostHeight: hostHeightProp,
      bottomSafeInset,
      followKeyboardWhenEditing,
      topInset,
      viewportBottomInset,
      hostHeightSV,
      barHeightSV,
      infoOpenSV,
      addressEditingSV,
      toolbarOpen,
      toolbarProgressSV: activeToolbarProgressSV,
      collapsedPillWidthSV,
      collapsedPillOffsetXSV,
      collapsedPillLabel,
      editProgressSV: externalEditProgressSV,
      editTransitionControlRef,
      onEditTransitionClosed: handleEditTransitionClosed,
      infoOpen,
      addressEditing,
      addressEditClosing,
      navExpanded,
      addressDraft,
      addressError,
      addressInputRef,
      canGoBack,
      canGoForward,
      loading,
      progressSV,
      refreshing,
      showResetOrigin,
      allDevicesOffline,
      backgroundRetainedCount,
      hasReleaseHandler: Boolean(onReleaseBackgroundTabs),
      currentUrlDisplay,
      compactUrl,
      canonicalLoadUrl,
      currentUrl,
      deviceLine,
      isRemoteLan,
      isCleartextHttp,
      hasQueryOrFragment,
      handlersRef: dockHandlersRef,
    };
  }, [
    canLoad,
    activeLoadUrl,
    webViewSource,
    toolbarOpen,
    isPageActive,
    processTerminated,
    ownerIdentity,
    renderAuthEpoch,
    renderProcessExitEpoch,
    renderEditSessionEpoch,
    activeSheetTopY,
    hasSheetTopY,
    sheetTopYMax,
    kbAnimHeight,
    hostHeightProp,
    bottomSafeInset,
    followKeyboardWhenEditing,
    topInset,
    viewportBottomInset,
    hostHeightSV,
    barHeightSV,
    infoOpenSV,
    addressEditingSV,
    activeToolbarProgressSV,
    collapsedPillWidthSV,
    collapsedPillOffsetXSV,
    collapsedPillLabel,
    externalEditProgressSV,
    handleEditTransitionClosed,
    infoOpen,
    addressEditing,
    addressEditClosing,
    navExpanded,
    addressDraft,
    addressError,
    canGoBack,
    canGoForward,
    loading,
    progressSV,
    refreshing,
    showResetOrigin,
    allDevicesOffline,
    backgroundRetainedCount,
    onReleaseBackgroundTabs,
    currentUrlDisplay,
    compactUrl,
    canonicalLoadUrl,
    currentUrl,
    deviceLine,
    isRemoteLan,
    isCleartextHttp,
    hasQueryOrFragment,
  ]);

  useLayoutEffect(() => {
    if (!renderDockInHost) return;
    onBottomDockPropsChange?.(tab.key, bottomDockProps);
  }, [renderDockInHost, onBottomDockPropsChange, tab.key, bottomDockProps]);

  useLayoutEffect(
    () => () => {
      if (renderDockInHost) {
        onBottomDockPropsChange?.(tab.key, null);
      }
    },
    [renderDockInHost, onBottomDockPropsChange, tab.key],
  );

  // 上下文提示优先级：系统内存警告 > 后台拦截的新窗口/跳转请求 > 远端新地址 > 拦截/错误提示 > 后台刷新报错 > 多页驻留温和提示 > 内网/HTTP 提示
  const activeBanner: InlineNotice | null = showMemoryWarningBanner
    ? {
        tone: 'warn',
        text: `系统内存紧张，当前驻留 ${retainedWebViewCount} 个网页。手动释放其他 ${backgroundRetainedCount} 个后台页可降内存（会丢弃后台页未提交表单与本地历史）。`,
        actionLabel: onReleaseBackgroundTabs ? '释放后台页' : undefined,
        onAction: onReleaseBackgroundTabs ? handleRequestReleaseBackgroundTabs : undefined,
      }
    : activeDeferredNav && !activeProcessTerminated
      ? {
          tone: 'info',
          text:
            activeDeferredNav.kind === 'popup'
              ? '后台期间网页请求打开新窗口（为保护当前草稿未在后台自动加载）'
              : '后台期间网页请求跳转新地址（为保护当前草稿未在后台自动跳转）',
          actionLabel: '打开',
          onAction: handleApplyPendingDeferredNav,
        }
      : pendingRemoteUrl
        ? {
            tone: 'info',
            text: '桌面端已将此标签跳转到新地址',
            actionLabel: '同步查看',
            onAction: handleResetToCanonical,
          }
        : ephemeralNotice
          ? ephemeralNotice.actionKind === 'reopen_address_editor'
            ? {
                ...ephemeralNotice,
                onAction: handleOpenAddressEditor,
              }
            : ephemeralNotice
          : refreshError
            ? {
                tone: 'warn',
                text: `标签同步刷新失败：${refreshError}`,
                actionLabel: '重试',
                onAction: handleRefreshTabs,
              }
            : showCountAdvisoryBanner
              ? {
                  tone: 'info',
                  text: `当前对话已驻留 ${retainedWebViewCount} 个网页（均保留现场未自动回收）。可按需手动释放其他 ${backgroundRetainedCount} 个后台页。`,
                  actionLabel: onReleaseBackgroundTabs ? '释放后台页' : undefined,
                  onAction: onReleaseBackgroundTabs ? handleRequestReleaseBackgroundTabs : undefined,
                }
              : !dismissedContextHint && currentUrlInfo.kind === 'remote_lan'
                ? {
                    tone: 'info',
                    text: '内网地址（相对远端电脑网络），手机本地独立加载，不共享电脑 Cookie。',
                  }
                : !dismissedContextHint && currentUrlInfo.kind === 'public_http'
                  ? {
                      tone: 'warn',
                      text: '明文 HTTP 网页，传输内容可能被窃听或篡改，请避免输入敏感信息（本机独立会话加载）。',
                    }
                  : null;

  const effectiveBannerUnoccluded = settledViewportLayout
    ? settledViewportLayout.bannerUnoccluded
    : bannerUnoccluded;
  const bannerShown = Boolean(activeBanner && effectiveBannerUnoccluded);
  bannerVisibleSV.value = bannerShown;

  const updateViewportMetrics = useCallback(
    (visible: boolean, nextFallbackInset: number, nextDesiredObscured: number) => {
      setViewportMetrics((prev) =>
        prev.visible === visible &&
        prev.fallbackScrollBottomInset === nextFallbackInset &&
        prev.desiredObscuredBottomInset === nextDesiredObscured
          ? prev
          : {
              visible,
              fallbackScrollBottomInset: nextFallbackInset,
              desiredObscuredBottomInset: nextDesiredObscured,
            },
      );
    },
    [],
  );

  // UI 线程同步视口可见性、保守回退留白与 iOS 26+ 目标 obscuredBottomInset：
  // 若宿主提供了停稳态 settledSheetTopY，则直接由 settledViewportLayout 同步驱动，此处绝不订阅实时 sheetTopY。
  useAnimatedReaction(
    () => {
      if (hasSettledSheetTopY || !isPageActiveSV.value) return '';
      const vp = computeCobrowserWebViewViewportLayout({
        sheetTopY: activeSheetTopY.value,
        sheetTopYMax,
        hasSheetTopY,
        topInset,
        bannerVisible: bannerVisibleSV.value,
        bannerHeight: bannerHeightSV.value,
        hostHeight: hostHeightSV.value,
        fallbackSheetBottomInset: effectiveSheetBottomInset,
        usesNativeObscuredInsets,
      });
      const fallbackInset = !vp.visible
        ? 0
        : vp.usesLiveHeight
          ? computeCobrowserWebViewScrollBottomInset(vp.viewportHeight)
          : COBROWSER_WORKSPACE_FADE_HEIGHT;
      return `${vp.visible ? 1 : 0}:${fallbackInset}:${vp.obscuredBottomInset}`;
    },
    (nextSig, prevSig) => {
      if (hasSettledSheetTopY || !nextSig) return;
      if (nextSig !== prevSig) {
        const parts = nextSig.split(':');
        runOnJS(updateViewportMetrics)(
          parts[0] === '1',
          Number(parts[1]) || 0,
          Number(parts[2]) || 0,
        );
      }
    },
    [
      hasSettledSheetTopY,
      hasSheetTopY,
      sheetTopYMax,
      topInset,
      effectiveSheetBottomInset,
      usesNativeObscuredInsets,
      updateViewportMetrics,
    ],
  );

  useEffect(() => {
    if (hasSettledSheetTopY) return;
    const vp = computeCobrowserWebViewViewportLayout({
      sheetTopY: activeSheetTopY.value,
      sheetTopYMax,
      hasSheetTopY,
      topInset,
      bannerVisible: bannerShown,
      bannerHeight: bannerHeightSV.value,
      hostHeight: hostHeightSV.value,
      fallbackSheetBottomInset: effectiveSheetBottomInset,
      usesNativeObscuredInsets,
    });
    const fallbackInset = !vp.visible
      ? 0
      : vp.usesLiveHeight
        ? computeCobrowserWebViewScrollBottomInset(vp.viewportHeight)
        : COBROWSER_WORKSPACE_FADE_HEIGHT;
    updateViewportMetrics(vp.visible, fallbackInset, vp.obscuredBottomInset);
  }, [
    hasSettledSheetTopY,
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    bannerShown,
    bannerHeightSV,
    hostHeightSV,
    effectiveSheetBottomInset,
    usesNativeObscuredInsets,
    updateViewportMetrics,
  ]);

  const settledViewportHeight = settledViewportLayout?.viewportHeight;
  const settledViewportVisible = settledViewportLayout?.visible;
  const webViewportStaticStyle = useMemo(() => {
    if (settledViewportHeight === undefined || settledViewportVisible === undefined) return null;
    return {
      position: 'absolute' as const,
      top: 0,
      left: 0,
      right: 0,
      height: settledViewportHeight,
      opacity: settledViewportVisible ? 1 : 0,
    };
  }, [settledViewportHeight, settledViewportVisible]);

  const webViewportAnimStyle = useAnimatedStyle(() => {
    if (hasSettledSheetTopY) {
      return {};
    }
    const vp = computeCobrowserWebViewViewportLayout({
      sheetTopY: activeSheetTopY.value,
      sheetTopYMax,
      hasSheetTopY,
      topInset,
      bannerVisible: bannerVisibleSV.value,
      bannerHeight: bannerHeightSV.value,
      hostHeight: hostHeightSV.value,
      fallbackSheetBottomInset: effectiveSheetBottomInset,
      usesNativeObscuredInsets,
    });
    if (vp.usesLiveHeight) {
      return {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: vp.viewportHeight,
        opacity: vp.visible ? 1 : 0,
      };
    }
    return {
      flex: 1,
      marginBottom: vp.fallbackBottomMargin,
      opacity: 1,
    };
  }, [
    hasSettledSheetTopY,
    hasSheetTopY,
    sheetTopYMax,
    topInset,
    effectiveSheetBottomInset,
    usesNativeObscuredInsets,
  ]);

  // UI 线程同步网址信息临时浮层交互锁（展开且空间允许显示时锁底层网页防误触，窄空间自动让位解锁）
  useAnimatedReaction(
    () => {
      if (!isPageActiveSV.value || !toolbarOpenSV.value || !infoOpenSV.value) return false;
      const fallbackBottom =
        hostHeightSV.value > 0 ? hostHeightSV.value - viewportBottomInset - 8 : topInset + 320;
      return Boolean(
        computeCobrowserDockLayout({
          sheetTopY: activeSheetTopY.value,
          sheetTopYMax,
          topInset,
          hasSheetTopY,
          fallbackAnchorBottomY: fallbackBottom,
          barHeight: barHeightSV.value,
          infoOpen: true,
          addressEditing: addressEditingSV.value,
        }).infoVisible,
      );
    },
    (nextInfoOverlay, prevInfoOverlay) => {
      if (nextInfoOverlay !== prevInfoOverlay) {
        runOnJS(setInfoOverlayActive)(nextInfoOverlay);
      }
    },
    [hasSheetTopY, sheetTopYMax, topInset, viewportBottomInset],
  );

  useEffect(() => {
    const fallbackBottom =
      hostHeightSV.value > 0 ? hostHeightSV.value - viewportBottomInset - 8 : topInset + 320;
    const dockInfoVis = Boolean(
      toolbarOpen &&
        infoOpen &&
        computeCobrowserDockLayout({
          sheetTopY: activeSheetTopY.value,
          sheetTopYMax,
          topInset,
          hasSheetTopY,
          fallbackAnchorBottomY: fallbackBottom,
          barHeight: barHeightSV.value,
          infoOpen: true,
          addressEditing,
        }).infoVisible,
    );
    setInfoOverlayActive((prev) => (prev === dockInfoVis ? prev : dockInfoVis));
  }, [
    hasSheetTopY,
    activeSheetTopY,
    sheetTopYMax,
    topInset,
    viewportBottomInset,
    toolbarOpen,
    addressEditing,
    infoOpen,
    barHeightSV,
    hostHeightSV,
  ]);

  // ── 不可在应用内 WebView 加载的标签（严禁挂载 <WebView>） ──
  if (!canLoad || !activeLoadUrl || !webViewSource) {
    const badgeText = tab.urlInfo.badge;
    const explanationText = tab.urlInfo.explanation;

    return (
      <View
        style={[
          styles.blockedWrap,
          { paddingTop: topInset + 16, paddingBottom: viewportBottomInset + 16 },
        ]}
        testID={`cobrowser-webview-blocked-${tab.urlInfo.kind}`}
      >
        <View style={styles.blockedCard}>
          <Ionicons
            name={nonLoadableIcon(tab)}
            size={36}
            color={colors.textSecondary}
            style={styles.blockedIcon}
          />
          <Text style={styles.blockedTitle} numberOfLines={2}>
            {tab.title}
          </Text>
          {badgeText ? (
            <View style={styles.badgePill}>
              <Text style={styles.badgePillText}>{badgeText}</Text>
            </View>
          ) : null}
          {tab.urlInfo.displayUrl ? (
            <Text style={styles.blockedUrl} selectable testID="cobrowser-blocked-url">
              {tab.urlInfo.displayUrl}
            </Text>
          ) : null}
          <Text style={styles.blockedExplanation}>{explanationText}</Text>
          <Text style={styles.blockedMeta}>{formatDeviceLine(tab)}</Text>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={handleRefreshTabs}
            disabled={refreshing}
            activeOpacity={0.7}
            testID="cobrowser-blocked-refresh-btn"
          >
            {refreshing ? (
              <ActivityIndicator size="small" color={colors.textPrimary} />
            ) : (
              <Text style={styles.actionBtnText}>刷新状态</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const topSurfaceBg = compatibleTopChrome?.hex ?? colors.drawerBackground;

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: topSurfaceBg,
          paddingTop: topInset,
        },
      ]}
      onLayout={handleContainerLayout}
      testID={`cobrowser-webview-page-${tab.key}`}
    >
      {/* ── 悬浮 2px 加载进度条（不占顶部布局高度，紧贴顶栏下沿，纯 UI 线程驱动零 React 重渲） ── */}
      {loading ? (
        <View style={[styles.floatingProgressTrack, { top: topInset }]} pointerEvents="none">
          <Reanimated.View style={[styles.progressBar, floatingProgressStyle]} />
        </View>
      ) : null}

      {/* ── 非侵入上下文提示条（仅在顶部真实无遮挡安全区可见时渲染，绝不埋在底部标签条/实色渐变下伪装可点） ── */}
      {bannerShown && activeBanner ? (
        <View
          style={[
            styles.banner,
            activeBanner.tone === 'warn' ? styles.bannerWarn : styles.bannerInfo,
          ]}
          onLayout={handleBannerLayout}
          accessibilityLiveRegion="polite"
          testID="cobrowser-notice-banner"
        >
          <Text style={styles.bannerText} numberOfLines={2}>
            {activeBanner.text}
          </Text>
          <View style={styles.bannerRight}>
            {activeBanner.actionLabel && activeBanner.onAction ? (
              <TouchableOpacity
                onPress={activeBanner.onAction}
                activeOpacity={0.7}
                style={styles.bannerActionBtn}
                testID="cobrowser-banner-action-btn"
              >
                <Text style={styles.bannerActionText}>{activeBanner.actionLabel}</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              onPress={() => {
                if (showMemoryWarningBanner) onDismissMemoryWarning?.();
                else if (activeDeferredNav && !activeProcessTerminated) setPendingDeferredNav(null);
                else if (pendingRemoteUrl) setPendingRemoteUrl(null);
                else if (ephemeralNotice) setEphemeralNotice(null);
                else if (showCountAdvisoryBanner) setDismissedAdvisoryCount(retainedWebViewCount);
                else setDismissedContextHint(true);
              }}
              activeOpacity={0.7}
              style={styles.bannerCloseBtn}
              accessibilityLabel="关闭提示"
            >
              <Ionicons name="close" size={14} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* ── 主网页视口：直接承接在现有顶部按钮/标题栏正下方，并向下整体延伸进底部渐变遮罩 ── */}
      <View
        style={[styles.webStage, { backgroundColor: pageCanvasBg }]}
        onStartShouldSetResponderCapture={handleWebStageTouchCapture}
        testID={`cobrowser-web-stage-${tab.key}`}
      >
        {activeProcessTerminated ? (
          <View
            style={[styles.errorOverlay, { paddingBottom: viewportBottomInset }]}
            testID="cobrowser-process-terminated"
          >
            <Ionicons
              name="warning-outline"
              size={34}
              color={colors.textSecondary}
              style={styles.blockedIcon}
            />
            <Text style={styles.blockedTitle}>
              {activeProcessTerminated.reason === 'crash'
                ? '网页渲染进程异常崩溃'
                : activeProcessTerminated.reason === 'system_killed'
                  ? '网页渲染进程已被系统终止'
                  : '网页渲染进程已退出'}
            </Text>
            <Text style={styles.blockedExplanation}>
              {activeProcessTerminated.reason === 'crash'
                ? '该网页的渲染进程发生崩溃并已退出（未在后台自动重载）。未提交的表单内容可能已丢失，可点击下方按钮重新加载。'
                : activeProcessTerminated.reason === 'system_killed'
                  ? '该网页的渲染进程已被系统终止（可能因系统资源回收，未在后台自动重载）。未提交的表单内容可能已丢失，可点击下方按钮重新加载。'
                  : '该网页的渲染进程已退出（可能是页面崩溃或系统资源回收，未在后台自动重载）。未提交的表单内容可能已丢失，可点击下方按钮重新加载。'}
            </Text>
            {activeProcessTerminated.lastUrl ? (
              <Text style={styles.blockedUrl} selectable numberOfLines={3}>
                {classifyCobrowserUrl(activeProcessTerminated.lastUrl).displayUrl ||
                  activeProcessTerminated.lastUrl}
              </Text>
            ) : null}
            <View style={styles.errorActions}>
              <TouchableOpacity
                style={styles.actionBtnPrimary}
                onPress={handleRecoverTerminatedProcess}
                activeOpacity={0.75}
                testID="cobrowser-process-recover-btn"
              >
                <Text style={styles.actionBtnPrimaryText}>重新加载页面</Text>
              </TouchableOpacity>
              {canonicalLoadUrl && activeProcessTerminated.lastUrl !== canonicalLoadUrl ? (
                <TouchableOpacity
                  style={styles.actionBtn}
                  onPress={handleResetToCanonical}
                  activeOpacity={0.75}
                  testID="cobrowser-process-origin-btn"
                >
                  <Text style={styles.actionBtnText}>回到原页</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        ) : (
          <Reanimated.View
            style={[styles.webViewport, webViewportStaticStyle ?? webViewportAnimStyle]}
            collapsable={false}
            pointerEvents={isPageActive && viewportInteractive && !infoOverlayActive ? 'auto' : 'none'}
            onStartShouldSetResponderCapture={handleWebViewportTouchCapture}
            testID={viewportTestId}
          >
            <View
              key={instanceIdentity}
              nativeID={nativeViewportTargetId}
              collapsable={false}
              style={styles.webViewContainer}
              testID={`cobrowser-web-instance-${tab.key}`}
            >
              <WebView
                key={instanceIdentity}
                ref={setWebViewRef}
                source={webViewSource}
                containerStyle={styles.webViewContainer}
                style={styles.webView}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                contentInset={Platform.OS === 'ios' ? webViewContentInset : undefined}
                originWhitelist={COBROWSER_WEBVIEW_ORIGIN_WHITELIST}
                sharedCookiesEnabled={false}
                thirdPartyCookiesEnabled={true}
                allowFileAccess={false}
                allowFileAccessFromFileURLs={false}
                allowUniversalAccessFromFileURLs={false}
                geolocationEnabled={false}
                javaScriptEnabled={true}
                domStorageEnabled={true}
                setSupportMultipleWindows={true}
                allowsBackForwardNavigationGestures={Platform.OS === 'ios'}
                allowsInlineMediaPlayback={true}
                mediaPlaybackRequiresUserAction={true}
                dataDetectorTypes="none"
                injectedJavaScriptForMainFrameOnly={true}
                onMessage={handleWebMessage}
                onScroll={handleWebViewScroll}
                onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
                onOpenWindow={handleOpenWindow}
                onNavigationStateChange={handleNavigationStateChange}
                onLoadStart={handleLoadStart}
                onLoadProgress={handleLoadProgress}
                onLoadEnd={handleLoadEnd}
                onError={handleWebError}
                onHttpError={handleHttpError}
                onContentProcessDidTerminate={handleContentProcessDidTerminate}
                onRenderProcessGone={handleRenderProcessGone}
                testID={`cobrowser-webview-${tab.key}`}
              />
            </View>
          </Reanimated.View>
        )}

        {webError && !activeProcessTerminated ? (
          <View
            style={[styles.errorOverlay, { paddingBottom: viewportBottomInset }]}
            testID="cobrowser-webview-error-overlay"
          >
            <Ionicons
              name="cloud-offline-outline"
              size={34}
              color={colors.textSecondary}
              style={styles.blockedIcon}
            />
            <Text style={styles.blockedTitle}>页面未能加载</Text>
            <Text style={styles.blockedExplanation}>{webError.description}</Text>
            <View style={styles.errorActions}>
              {webError.httpsFallbackUrl ? (
                <TouchableOpacity
                  style={styles.actionBtnPrimary}
                  onPress={() => handleUpgradeToHttps(webError.httpsFallbackUrl!)}
                  activeOpacity={0.75}
                  testID="cobrowser-https-upgrade-btn"
                >
                  <Text style={styles.actionBtnPrimaryText}>改用 HTTPS 重试</Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                style={styles.actionBtn}
                onPress={handleRetryAfterError}
                activeOpacity={0.75}
                testID="cobrowser-webview-retry-btn"
              >
                <Text style={styles.actionBtnText}>重试</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}
      </View>

      {/* ── 独立使用 CobrowserWebViewPage 时内联渲染底栏；在 WorkspaceBody 中由宿主页提升至 zIndex:6（bottomFade 之上） ── */}
      {!renderDockInHost && bottomDockProps ? <CobrowserBottomDock {...bottomDockProps} /> : null}
    </View>
  );
}

function areCobrowserWebViewPagePropsEqual(
  prev: CobrowserWebViewPageProps,
  next: CobrowserWebViewPageProps,
): boolean {
  // 聚焦中的活跃页始终放行正常重渲（保证 SharedValue 驱动测试与即时 UI 更新语义不变）；
  // 仅对后台驻留的非聚焦标签页做浅比拦截，避免前台页工具栏/标题/主题变化连带重渲全部后台 WebView。
  if (prev.isFocused || next.isFocused) return false;
  return (
    prev.tab === next.tab &&
    prev.accountKey === next.accountKey &&
    prev.conversationId === next.conversationId &&
    prev.workspaceVisible === next.workspaceVisible &&
    prev.retainedWebViewCount === next.retainedWebViewCount &&
    prev.memoryWarningActive === next.memoryWarningActive &&
    prev.refreshError === next.refreshError &&
    prev.refreshing === next.refreshing &&
    prev.settledSheetTopY === next.settledSheetTopY &&
    prev.sheetTopYMax === next.sheetTopYMax &&
    prev.topInset === next.topInset &&
    prev.viewportBottomInset === next.viewportBottomInset &&
    prev.sheetBottomInset === next.sheetBottomInset &&
    prev.collapsedPillLabel === next.collapsedPillLabel &&
    prev.toolbarToggleNonce === next.toolbarToggleNonce &&
    prev.composerFocused === next.composerFocused &&
    prev.hostHeight === next.hostHeight &&
    prev.bottomSafeInset === next.bottomSafeInset &&
    prev.followKeyboardWhenEditing === next.followKeyboardWhenEditing
  );
}

export const CobrowserWebViewPage = React.memo(
  CobrowserWebViewPageInner,
  areCobrowserWebViewPagePropsEqual,
);

export function CobrowserStatusPage({
  accountKey = '',
  hasSession,
  conversationId,
  workspaceVisible = true,
  isFocused = true,
  hasLoaded,
  loading,
  refreshing,
  authExpired,
  forbiddenError,
  error,
  deviceSummary,
  onRefresh,
  topInset,
  viewportBottomInset,
}: CobrowserStatusPageProps) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);

  const [appState, setAppState] = useState<AppStateStatus>(AppState.currentState || 'active');
  const isStatusActive = workspaceVisible && isFocused && isAppStateForeground(appState);
  const statusOwner = `${accountKey}::${conversationId}`;
  const statusFingerprint = `${statusOwner}|${hasSession ? '1' : '0'}|${authExpired ? '1' : '0'}|${forbiddenError ?? ''}|${error ?? ''}`;

  const mountedRef = useRef(true);
  const workspaceVisibleRef = useRef(workspaceVisible);
  workspaceVisibleRef.current = workspaceVisible;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const isStatusActiveRef = useRef(isStatusActive);
  isStatusActiveRef.current = isStatusActive;
  const statusOwnerRef = useRef(statusOwner);
  statusOwnerRef.current = statusOwner;
  const lastStatusFingerprintRef = useRef(statusFingerprint);
  const statusEpochRef = useRef(0);
  if (lastStatusFingerprintRef.current !== statusFingerprint) {
    lastStatusFingerprintRef.current = statusFingerprint;
    statusEpochRef.current += 1;
  }
  const renderStatusEpoch = statusEpochRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      statusEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      isStatusActiveRef.current =
        workspaceVisibleRef.current && isFocusedRef.current && isAppStateForeground(nextState);
      setAppState(nextState);
    });
    return () => {
      sub?.remove?.();
    };
  }, []);

  const handleStatusRefresh = useCallback(() => {
    if (
      !mountedRef.current ||
      !isStatusActiveRef.current ||
      statusOwner !== statusOwnerRef.current ||
      renderStatusEpoch !== statusEpochRef.current
    ) {
      return;
    }
    onRefresh();
  }, [statusOwner, renderStatusEpoch, onRefresh]);

  const containerStyle = [
    styles.blockedWrap,
    { paddingTop: topInset + 16, paddingBottom: viewportBottomInset + 16 },
  ];

  if (!hasSession || authExpired) {
    return (
      <View style={containerStyle} testID="cobrowser-auth-state">
        <View style={styles.blockedCard}>
          <Ionicons name="lock-closed-outline" size={36} color={colors.textSecondary} style={styles.blockedIcon} />
          <Text style={styles.blockedTitle}>需要重新登录</Text>
          <Text style={styles.blockedExplanation}>
            {authExpired
              ? error || '登录状态已过期，请重新登录账号后再查看当前对话的浏览器标签页。'
              : '请先登录 Flops 账号，再查看当前对话关联的 CoBrowser 标签页。'}
          </Text>
        </View>
      </View>
    );
  }

  if (!conversationId) {
    return (
      <View style={containerStyle} testID="cobrowser-no-conversation">
        <View style={styles.blockedCard}>
          <Ionicons name="globe-outline" size={36} color={colors.placeholder} style={styles.blockedIcon} />
          <Text style={styles.blockedTitle}>暂无会话</Text>
          <Text style={styles.blockedExplanation}>
            发送消息创建对话后，这里会同步展示该对话关联的 CoBrowser 网页标签。
          </Text>
        </View>
      </View>
    );
  }

  if (loading && !hasLoaded) {
    return (
      <View style={containerStyle} testID="cobrowser-loading">
        <ActivityIndicator size="small" color={colors.textSecondary} />
        <Text style={styles.loadingText}>正在同步浏览器标签…</Text>
      </View>
    );
  }

  if (forbiddenError) {
    return (
      <View style={containerStyle} testID="cobrowser-forbidden-state">
        <View style={styles.blockedCard}>
          <Ionicons name="shield-outline" size={36} color={colors.textSecondary} style={styles.blockedIcon} />
          <Text style={styles.blockedTitle}>无权访问浏览器标签</Text>
          <Text style={styles.blockedExplanation}>{forbiddenError}</Text>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={handleStatusRefresh}
            disabled={refreshing}
            activeOpacity={0.7}
            testID="cobrowser-status-refresh-btn"
          >
            <Text style={styles.actionBtnText}>{refreshing ? '刷新中…' : '重新检查'}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  if (error) {
    return (
      <View style={containerStyle} testID="cobrowser-error">
        <View style={styles.blockedCard}>
          <Ionicons name="cloud-offline-outline" size={36} color={colors.textSecondary} style={styles.blockedIcon} />
          <Text style={styles.blockedTitle}>获取浏览器标签失败</Text>
          <Text style={styles.blockedExplanation}>{error}</Text>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={handleStatusRefresh}
            disabled={refreshing}
            activeOpacity={0.7}
            testID="cobrowser-status-refresh-btn"
          >
            <Text style={styles.actionBtnText}>{refreshing ? '重试中…' : '重试'}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const emptyHint =
    deviceSummary.kind === 'all_offline'
      ? '当前对话暂无共享浏览器标签页（桌面设备当前离线，已有共享标签均会直接在本机独立加载）。'
      : '当前对话还没有打开的 CoBrowser 标签页。在电脑端或由 Agent 打开网页后，每个标签页都会作为底部走马灯中的独立页签直接在本机加载。';

  return (
    <View style={containerStyle} testID="cobrowser-empty">
      <View style={styles.blockedCard}>
        <Ionicons name="globe-outline" size={38} color={colors.placeholder} style={styles.blockedIcon} />
        <Text style={styles.blockedTitle}>暂无浏览器标签页</Text>
        <Text style={styles.blockedExplanation}>{emptyHint}</Text>
        <TouchableOpacity
          style={styles.actionBtn}
          onPress={handleStatusRefresh}
          disabled={refreshing}
          activeOpacity={0.7}
          testID="cobrowser-status-refresh-btn"
        >
          <Text style={styles.actionBtnText}>{refreshing ? '刷新中…' : '刷新'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function createStyles(c: AppColors, isDark: boolean) {
  /** iOS 26+ BouncyGlassCard 宿主轻投影：仅布局与阴影，严禁写 overflow:'hidden' / borderRadius / backgroundColor（由原生 cornerConfiguration + UIGlassEffect 负责）。 */
  const glassHostShadow = {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: isDark ? 0.28 : 0.12,
    shadowRadius: 10,
  };
  return StyleSheet.create({
    container: {
      flex: 1,
      paddingBottom: 0,
      backgroundColor: c.drawerBackground,
    },
    floatingProgressTrack: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: 2,
      zIndex: 4,
      backgroundColor: 'transparent',
      overflow: 'hidden',
    },
    floatingBottomDock: {
      position: 'absolute',
      top: 0,
      left: 14,
      right: 14,
      zIndex: 6,
    },
    bottomDockContainer: {
      width: '100%',
      position: 'relative',
      opacity: 1,
    },
    islandsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      height: COBROWSER_ISLAND_HEIGHT,
    },
    editOverlayRow: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 0,
      height: COBROWSER_ISLAND_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    centerIslandFlexWrap: {
      flex: 1,
      height: COBROWSER_ISLAND_HEIGHT,
    },
    centerIslandCentered: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    centerIslandLayer: {
      zIndex: 2,
    },
    sideIslandLayer: {
      zIndex: 1,
    },
    editRowLayer: {
      zIndex: 1,
    },
    browseRowLayer: {
      zIndex: 2,
    },
    editIslandsWrap: {
      width: '100%',
      gap: 6,
    },
    islandSurfaceFallback: {
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      ...shadowMenu,
    },
    circleIslandSlot: {
      width: COBROWSER_ISLAND_HEIGHT,
      height: COBROWSER_ISLAND_HEIGHT,
      position: 'relative',
    },
    navIslandGlass: {
      flex: 1,
      width: '100%',
      height: COBROWSER_ISLAND_HEIGHT,
      ...glassHostShadow,
    },
    centerAddressIslandGlass: {
      width: '100%',
      height: COBROWSER_ISLAND_HEIGHT,
      ...glassHostShadow,
    },
    editInputIslandGlass: {
      flex: 1,
      height: COBROWSER_ISLAND_HEIGHT,
      ...glassHostShadow,
    },
    circleIsland: {
      width: COBROWSER_ISLAND_HEIGHT,
      height: COBROWSER_ISLAND_HEIGHT,
      borderRadius: COBROWSER_ISLAND_HEIGHT / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surface,
      ...shadowCircleButtonThemed(c),
    },
    capsuleIconPressed: {
      opacity: HEADER_CAPSULE_ICON_PRESS_OPACITY,
    },
    /** 底部工具栏图标字形盒归一化：锁定 lineHeight=width=height 并关闭 Android 额外字体内边距，避免 Ionicons 文本基线漂移。 */
    dockIconGlyph20: {
      width: 20,
      height: 20,
      lineHeight: 20,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
    },
    dockIconGlyph19: {
      width: 19,
      height: 19,
      lineHeight: 19,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
    },
    dockIconGlyph18: {
      width: 18,
      height: 18,
      lineHeight: 18,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
    },
    /** 方向型 chevron 视觉重心微调（与字形盒归一化合并为单对象 TextStyle，仅作用于字形本身，不改变 44×44 / 半胶囊触摸热区）：
     *  - chevron-back (<) 开口朝右、视觉重心偏右，左移 1pt 与圆心/左半圆对齐；
     *  - chevron-forward (>) 开口朝左、视觉重心偏左，右移 1pt 与圆心/右半圆对称对齐；
     *  - chevron-down (v) 开口朝上、视觉重心偏上约 1.4pt，下移 1pt 与圆心对齐。 */
    dockChevronBack20: {
      width: 20,
      height: 20,
      lineHeight: 20,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
      transform: [{ translateX: -1 }],
    },
    dockChevronForward20: {
      width: 20,
      height: 20,
      lineHeight: 20,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
      transform: [{ translateX: 1 }],
    },
    dockChevronDown20: {
      width: 20,
      height: 20,
      lineHeight: 20,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
      transform: [{ translateY: 1 }],
    },
    dockChevronBack19: {
      width: 19,
      height: 19,
      lineHeight: 19,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
      transform: [{ translateX: -1 }],
    },
    dockChevronForward19: {
      width: 19,
      height: 19,
      lineHeight: 19,
      textAlign: 'center',
      textAlignVertical: 'center',
      includeFontPadding: false,
      transform: [{ translateX: 1 }],
    },
    navIslandAnimWrap: {
      height: COBROWSER_ISLAND_HEIGHT,
    },
    navIslandSurface: {
      flex: 1,
      height: COBROWSER_ISLAND_HEIGHT,
      borderRadius: COBROWSER_ISLAND_HEIGHT / 2,
      overflow: 'hidden',
    },
    navDualRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
    },
    navDualHalf: {
      flex: 1,
      height: '100%',
      alignItems: 'center',
      justifyContent: 'center',
    },
    navDualDivider: {
      width: StyleSheet.hairlineWidth,
      height: 18,
      backgroundColor: c.border,
    },
    centerAddressIsland: {
      width: '100%',
      height: COBROWSER_ISLAND_HEIGHT,
      borderRadius: COBROWSER_ISLAND_HEIGHT / 2,
      overflow: 'hidden',
    },
    centerAddressStage: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      position: 'relative',
    },
    collapseReexpandCatchOverlay: {
      ...StyleSheet.absoluteFillObject,
      zIndex: 10,
    },
    collapsedPillLabelOverlay: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      maxWidth: 180,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: 12,
    },
    collapsedPillLabelText: {
      flexShrink: 1,
      fontSize: 13,
      fontWeight: '600',
      color: c.textPrimary,
    },
    centerAddressRow: {
      height: COBROWSER_ISLAND_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 6,
      gap: 2,
      position: 'relative',
    },
    centerAddressRowFull: {
      width: '100%',
    },
    addressCenterFadeWrap: {
      flex: 1,
      height: '100%',
    },
    centerSideBtn: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addressCenterHit: {
      flex: 1,
      height: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingHorizontal: 4,
    },
    dockProgressTrack: {
      position: 'absolute',
      left: 14,
      right: 14,
      bottom: 1,
      height: 2.5,
      borderRadius: 1.5,
      overflow: 'hidden',
      backgroundColor: 'transparent',
    },
    dockProgressBar: {
      height: '100%',
      borderRadius: 1.5,
      backgroundColor: isDark ? '#60A5FA' : '#2563EB',
    },
    editInputIsland: {
      flex: 1,
      height: COBROWSER_ISLAND_HEIGHT,
      borderRadius: COBROWSER_ISLAND_HEIGHT / 2,
      overflow: 'hidden',
    },
    clearDraftBtn: {
      width: 26,
      height: 26,
      borderRadius: 13,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addressErrorCard: {
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      paddingHorizontal: 10,
      paddingVertical: 5,
      ...shadowSoft,
    },
    addressErrorFloatingCard: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: COBROWSER_ISLAND_HEIGHT + 6,
      backgroundColor: c.surface,
      borderRadius: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      paddingHorizontal: 10,
      paddingVertical: 5,
      ...shadowSoft,
    },
    menuActionsGroup: {
      gap: 2,
    },
    menuActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 8,
      paddingHorizontal: 6,
      borderRadius: 10,
    },
    menuActionRowText: {
      fontSize: 13,
      fontWeight: '500',
      color: c.textPrimary,
    },
    menuDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: c.border,
      marginVertical: 4,
    },
    floatingInfoBackdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      zIndex: 6,
      backgroundColor: isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(15, 23, 42, 0.14)',
    },
    floatingInfoBackdropHit: {
      flex: 1,
    },
    floatingInfoSlot: {
      position: 'absolute',
      top: 0,
      left: 14,
      right: 14,
      zIndex: 6,
      justifyContent: 'flex-end',
      overflow: 'hidden',
    },
    infoPanelCard: {
      overflow: 'hidden',
      borderRadius: 18,
      maxHeight: COBROWSER_DOCK_INFO_MAX_HEIGHT,
    },
    addressEditRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 10,
      gap: 6,
    },
    iconBtn: {
      width: 30,
      height: 30,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconBtnDisabled: {
      opacity: 0.4,
    },
    iconBtnActive: {
      backgroundColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(15,23,42,0.06)',
    },
    addressPillText: {
      flexShrink: 1,
      fontSize: 13,
      fontWeight: '500',
      color: c.textPrimary,
    },
    addressInput: {
      flex: 1,
      height: 34,
      paddingHorizontal: 6,
      fontSize: 13,
      color: c.textPrimary,
      paddingVertical: 0,
    },
    addressSubmitBtn: {
      height: 28,
      paddingHorizontal: 10,
      borderRadius: 14,
      backgroundColor: c.drawerBackground,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addressSubmitText: {
      fontSize: 12,
      fontWeight: '600',
      color: c.textPrimary,
    },
    addressErrorText: {
      fontSize: 11,
      color: '#D9534F',
    },
    progressTrack: {
      height: 2,
      backgroundColor: 'transparent',
      overflow: 'hidden',
    },
    progressBar: {
      height: 2,
      backgroundColor: c.textPrimary,
      opacity: 0.65,
    },
    infoPanel: {
      flexShrink: 1,
      backgroundColor: c.surface,
      borderRadius: 16,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      ...shadowSoft,
    },
    infoPanelContent: {
      paddingHorizontal: 14,
      paddingVertical: 10,
      gap: 6,
    },
    infoHeading: {
      fontSize: 11,
      fontWeight: '600',
      color: c.textSecondary,
    },
    infoUrl: {
      fontSize: 12,
      color: c.textPrimary,
      lineHeight: 17,
    },
    infoMeta: {
      fontSize: 12,
      color: c.textSecondary,
      lineHeight: 17,
    },
    infoNotice: {
      fontSize: 12,
      color: c.textMuted,
      lineHeight: 17,
    },
    infoActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginTop: 4,
    },
    infoActionBtn: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: c.drawerBackground,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    infoActionText: {
      fontSize: 12,
      fontWeight: '500',
      color: c.textPrimary,
    },
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      gap: 8,
    },
    bannerInfo: {
      backgroundColor: c.surface,
    },
    bannerWarn: {
      backgroundColor: c.surface,
    },
    bannerText: {
      flex: 1,
      fontSize: 11,
      color: c.textSecondary,
      lineHeight: 15,
    },
    bannerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    bannerActionBtn: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 10,
      backgroundColor: c.drawerBackground,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    bannerActionText: {
      fontSize: 11,
      fontWeight: '600',
      color: c.textPrimary,
    },
    bannerCloseBtn: {
      padding: 2,
    },
    webStage: {
      flex: 1,
      position: 'relative',
      backgroundColor: c.drawerBackground,
    },
    webViewport: {
      backgroundColor: 'transparent',
      overflow: 'hidden',
    },
    webViewContainer: {
      flex: 1,
      backgroundColor: 'transparent',
    },
    webView: {
      flex: 1,
      backgroundColor: 'transparent',
    },
    errorOverlay: {
      ...StyleSheet.absoluteFillObject,
      backgroundColor: c.drawerBackground,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 28,
    },
    errorActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginTop: 14,
    },
    blockedWrap: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
      backgroundColor: c.drawerBackground,
    },
    blockedCard: {
      width: '100%',
      maxWidth: 380,
      alignItems: 'center',
      paddingHorizontal: 18,
      paddingVertical: 20,
      borderRadius: 16,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    blockedIcon: {
      marginBottom: 10,
      opacity: 0.75,
    },
    blockedTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: c.textPrimary,
      textAlign: 'center',
      marginBottom: 6,
    },
    badgePill: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 10,
      backgroundColor: c.drawerBackground,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      marginBottom: 8,
    },
    badgePillText: {
      fontSize: 11,
      fontWeight: '600',
      color: c.textSecondary,
    },
    blockedUrl: {
      fontSize: 12,
      color: c.textSecondary,
      textAlign: 'center',
      marginBottom: 8,
      lineHeight: 17,
    },
    blockedExplanation: {
      fontSize: 13,
      color: c.textMuted,
      textAlign: 'center',
      lineHeight: 19,
    },
    blockedMeta: {
      fontSize: 12,
      color: c.placeholder,
      textAlign: 'center',
      marginTop: 8,
    },
    loadingText: {
      fontSize: 13,
      color: c.textMuted,
      marginTop: 10,
    },
    actionBtn: {
      marginTop: 14,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: c.drawerBackground,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      minWidth: 88,
      alignItems: 'center',
    },
    actionBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: c.textPrimary,
    },
    actionBtnPrimary: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: c.textPrimary,
      minWidth: 110,
      alignItems: 'center',
    },
    actionBtnPrimaryText: {
      fontSize: 13,
      fontWeight: '600',
      color: c.surface,
    },
  });
}
