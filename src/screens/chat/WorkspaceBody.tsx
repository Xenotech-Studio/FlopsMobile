/**
 * WorkspaceBody —— 协同工作模式下的**页面主体**（工作区）。
 *
 * 协同模式的形态是「工作区占页面主体 + 聊天消息区落进底部 sheet」，所以这里画的是
 * agent 正在操作的那个东西本身，不是聊天。四个 mode 铺成**一条走马灯**：
 *  - cowriter：每篇打开着的 FlowDoc 一页，走 DocBodyView 只读渲染；
 *  - coplanner：每个打开着的 FlowTask 项目一页（复用项目页的 TaskFlowChartView 画流程图，
 *    只读；进场自动缩到全图并居中，可双指缩放、任意方向拖）；
 *  - cocoder：一页占位（服务端 layout 只给 active_mode，没有对象数据）；
 *  - cobrowser：对话中每个已授权的真实 CoBrowser 标签页各自作为底部走马灯中的一个独立点点，
 *    上区直接内置 WebView 本地加载网页；无标签/加载/授权校验失败时保留 1 个状态槽，不制造假标签。
 *
 * 贴在 sheet 顶沿的胶囊指示器 = 当前页展开成「图标 + 名字」，其余收成小圆点（可点直达）。
 *
 * 【翻页手势】翻页轨道是**自绘**的（不是 PagerView，理由见下面 trackX 那段），所以两条路
 * 跑的是同一份 worklet、手感一模一样：
 *  - 拖底部那条指示器 —— **所有页都生效**，内容 1:1 跟着手指平移，松手吸附最近页；
 *  - 整幅横滑 —— 除 coplanner / cobrowser 外都生效。流程图画布与网页内横滚/手势跟整幅横滑
 *    抢同一方向，所以这两类页面只留底部指示器那条路。
 *
 * 边界：**只读**（不编辑文档内容），但切换是**双向**的：
 *  - 服务端换焦点（agent 又改了另一篇 / 桌面端切了 mode）→ 本地跟随 (activeMode, activeId)
 *    二元组跳过去（useFollowedSelection）；
 *  - 用户横滑 / 拖指示器 / 点圆点 → 先本地切显示，再经 onSelectTab 回写服务端（ChatScreen
 *    发的 POST /cowriter_layout），于是桌面端下次加载会话时停在同一处、手机端重开也驻留。
 * 早期版本刻意"纯本地不回写"，怕抢桌面端焦点；后来明确了：**用户主动划**就是明确的切换
 * 意图，该回写；要避免的只是"被动跟随也回写"那种回弹。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import LinearGradient from 'react-native-linear-gradient';
import { getFlowDocItemName, getFlowDocTree, type FlowDocTreeItem } from '../../api';
import { fetchTasks, type TaskItem } from '../../taskApi';
import { useSession } from '../../context/SessionContext';
import { useTask } from '../../context/TaskContext';
import { useAppTheme } from '../../context/ThemeContext';
import {
  cobrowserWorkspaceFadeGradient,
  collabWorkspaceFadeGradient,
  type AppColors,
} from '../../theme/appColors';
import { shadowCircleButtonThemed, shadowToggleThumb } from '../../theme/shadows';
import { isIosLiquidGlassRuntime } from '../../components/AnimatedCircleButton';
import { CrossPlatformGlassCapsule } from '../../components/BouncyGlassCard';
import { docsTreeStore } from '../docs/docsTreeStore';
import { DocBodyView } from '../docs/DocBodyView';
import { TaskFlowChartView } from '../../components/TaskFlowChartView';
import { useCobrowserTabs } from '../../hooks/useCobrowserTabs';
import { canLoadCobrowserTabInWebView } from '../../utils/cobrowserTabs';
import type { CobrowserTopChromeTheme } from '../../utils/cobrowserPageTheme';
import {
  createEmptyCobrowserWebViewPool,
  reconcileCobrowserWebViewPool,
  releaseBackgroundCobrowserWebViews,
  type CobrowserWebViewPoolState,
} from '../../utils/cobrowserWebViewPool';
import {
  COBROWSER_INDICATOR_RESERVE,
  COBROWSER_INDICATOR_SHEET_GAP,
  COBROWSER_INDICATOR_STRIP_HEIGHT,
  COBROWSER_TAB_PILL_HEIGHT,
  COBROWSER_WORKSPACE_FADE_HEIGHT,
  computeCobrowserTabIndicatorTransition,
  computeCobrowserTabPillOffsetX,
  computeTabIndicatorLayout,
} from '../../utils/cobrowserDockGeometry';
import {
  COBROWSER_TOOLBAR_SPRING,
  CobrowserBottomDock,
  CobrowserStatusPage,
  CobrowserWebViewPage,
  type CobrowserBottomDockHandlers,
  type CobrowserBottomDockProps,
} from './CobrowserWebViewPage';
import {
  activeCollabTabKey,
  collabTabKey,
  collabTabs,
  type CollabLayoutState,
  type CollabTabRef,
  type MobileCollabMode,
} from '../../utils/collabLayout';

export type WorkspaceBodyProps = {
  layout: CollabLayoutState;
  /** 当前对话 ID（供 CoBrowser 只读拉取该对话的真实共享标签）。 */
  conversationId?: string | null;
  /** 纯本地切焦请求（如从聊天页 ⋯ 菜单直接打开「浏览器标签」）：不触发 onSelectTab，不写服务端。 */
  focusModeRequest?: { mode: MobileCollabMode; nonce: number } | null;
  /** 横屏分栏沿用 DocBodyView 的文档页宽度策略；上下布局保留聊天列限宽。 */
  useDocumentPageWidth?: boolean;
  /**
   * 协同数据还没到，但布局已经按本地记录乐观展开了 —— 先摆 loading，别用走马灯里那两个
   * 常驻占位 tab（cocoder / cobrowser）冒充内容：它们恒存在，不摆 loading 的话用户看到的
   * 是"两个空模式"，比转圈更像出错。
   */
  pending?: boolean;
  /**
   * 工作区当前是否对用户可见（默认 true）。
   * 当用户在同会话内临时收起/关闭分屏工作区（ChatScreen `collabActive=false`）时可置为 false，
   * 以有界保留已打开的 CoBrowser WebView 现场，同时卸载非浏览器页、停用返回键拦截且绝不预加载未选网页。
   */
  workspaceVisible?: boolean;
  /** 通知外层当前是否存在需要保活的已挂载 CoBrowser WebView（供同会话收起再重开保留现场）。 */
  onCobrowserRetainedChange?: (hasRetained: boolean) => void;
  /** 通知外层当前活跃浏览器标签的相容顶栏配色（仅当与当前 App 深浅主题相容且可读时非空）。 */
  onCobrowserChromeChange?: (chrome: CobrowserTopChromeTheme | null) => void;
  /** 浏览器地址栏进入编辑且未启用隐藏聊天区模式时，请求外层复用既有 sheet 机制回落至 peek 腾出真实编辑空间。 */
  onRequestCobrowserEditingSpace?: () => void;
  /** 通知外层当前活跃 CoBrowser 标签的输入焦点状态（地址栏编辑 / 网页内可编辑输入 / 键盘收起挂起态 / 跨域 iframe），用于横竖屏统一隐藏下方或右侧聊天区。 */
  onCobrowserInputFocusChange?: (state: {
    addressEditing: boolean;
    webInputFocused: boolean;
    webInputKeyboardDismissed: boolean;
    crossOriginIframe: boolean;
  }) => void;
  /** 聊天 composer 当前是否持有真实原生焦点（用于防止软键盘因 composer 弹起时误触网页重激活）。 */
  composerFocused?: boolean;
  /** 实时键盘高度（负数 offset 语义，来自 ChatScreen 的 useReanimatedKeyboardAnimation），供编辑态地址栏紧贴键盘顶沿。 */
  kbAnimHeight?: SharedValue<number>;
  /** 工作区宿主容器高度（pt，供编辑态地址栏按键盘顶沿定位）。 */
  hostHeight?: number;
  /** 底部安全区高度（pt，键盘收起时保留与 TodayScreen 搜索框一致的底部净空）。 */
  bottomSafeInset?: number;
  /** 地址栏编辑态是否直接跟随键盘顶沿。 */
  followKeyboardWhenEditing?: boolean;
  /** 聊天区当前是否因浏览器输入态而隐藏（为 true 时同步隐藏底部渐变、堵头与走马灯胶囊，避免悬空残留）。 */
  cobrowserChatHidden?: boolean;
  /** 聊天区隐藏连续进度（0..1，含地址栏编辑与网页输入平滑淡隐），用于底部渐变遮罩同步淡出避免首帧硬切闪烁。 */
  cobrowserChatHiddenSV?: SharedValue<number>;
  /** 与 ChatScreen 共享的地址栏编辑键盘同步进度（0..1），用于抽屉/渐变/地址栏三端同帧联动。 */
  cobrowserEditProgressSV?: SharedValue<number>;
  /**
   * 工作区里任何一次触摸开始时调一下（调用方用来收键盘）。
   *
   * 实现挂在根 View 的 **onStartShouldSetResponderCapture** 上：它在捕获阶段被逐层问到，
   * 我们只是搭个便车看一眼、**恒返回 false**（不认领 responder），所以事件继续往下走 ——
   * 指示器的点按与横拖、文档里的可点元素、画布的拖拽缩放全都照常拿到这次触摸。
   * 不用 onTouchStartCapture 是因为 RN 的 ViewProps 类型里压根没有它（消息区那处同样写法
   * 至今在 tsc 基线里挂着一条 TS2769），而这个钩子是有类型的、语义也更准。
   */
  onUserTouch?: () => void;
  /**
   * 用户**主动**切走马灯（拖指示器翻页 / 点圆点）时回调，带上目标 tab。
   * 只在用户操作时发；服务端推来的跟随（activeKey 变化经 useFollowedSelection 落到本地）
   * **不发** —— 否则会把桌面端的切换原样回弹给服务端，变成一次无意义的写、还平白 +1 seq。
   */
  onSelectTab?: (tab: CollabTabRef) => void;
  /** 实际显示页的标题，包含服务端跟随与异步名称解析。 */
  onTitleChange?: (title: string) => void;
  /** 顶部 header 高度：内容从它下方开始（header 是绝对定位浮层）。 */
  topInset: number;
  /**
   * 底部被 sheet + composer 盖住的高度，取 **sheet 最低档**：滚动类页面（文档 / 项目大纲）
   * 垫这么多，最后一段才滚得出来 —— 它们本来就该能继续滚到 sheet 底下去。
   */
  bottomInset: number;
  /**
   * sheet **当前档**实际占掉的高度。居中类页面（占位页）得按它算可视区：垫最低档的话，
   * sheet 一展开内容就被留在原地，跟走马灯叠在一起、半截压进 sheet（真机实测的翻车点）。
   */
  viewportBottomInset: number;
  /**
   * 聊天 sheet 顶沿此刻的 y（gorhom animatedPosition，抛出时已含 topInset，与本层同坐标系）。
   * 指示器就浮在它上方一点 —— sheet 拖到哪档 tabs 跟到哪，逐帧走 UI 线程。
   */
  sheetTopY: SharedValue<number>;
  /** sheet 最低档时顶沿的 y：指示器不跟着哨兵值（首帧 / 入场动画）飘到屏幕外。 */
  sheetTopYMax: number;
  /**
   * 抽屉停稳后的视觉顶沿 y（仅供 CoBrowser WebView 视口高度与原生 obscuredContentInsets 使用）：
   * 拖拽与吸附弹簧期间冻结，落位停稳后一次同步；底部渐变、走马灯胶囊与三浮岛工具栏仍由实时 `sheetTopY` 逐帧驱动。
   */
  settledSheetTopY?: number;
};

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

/** 走马灯里的 mode 视觉身份：胶囊图标 + 没有名字时的兜底标签。 */
/**
 * 【协同工作区里文档的排版：向聊天正文对齐】
 *
 * 文档原生排版是照 web editorChrome.css 抄的（正文 16 / 行高 1.6 = 26），而聊天里 assistant
 * 正文走 MarkdownContent，是 **14 / 20**。并排放在同一屏时文档明显更大更松 —— 行高差
 * （26 vs 20，+30%）比字号差（+14%）更抢眼。
 *
 * 三个值都只在**这个调用点**生效：全屏读文档（DocPreviewScreen）不传，保持 16/1.6/满宽。
 *  - 14   ：对齐 MarkdownContent.body.fontSize；六级标题按 14/16 等比缩（32→28、24→21…），
 *           层级比例自动保持，不用逐级决定
 *  - 1.45 ：14 × 1.45 ≈ 20，与 MarkdownContent.body.lineHeight 完全一致
 *  - 380  ：仅上下布局对齐聊天消息列的 maxWidth。横屏分栏沿用文档页自身的宽度规则。不限宽的话同样
 *           字号下文档一行字数明显更多，"排版不一致"有一半来自行宽而不是字号
 *
 * 没有跟着缩的：块间距 / 缩进步长 / 代码块 padding 这些固定 px，以及**表格**（它内部另有
 * 一个绝对 14 的基准，列宽是按那个字号定的绝对像素，一起缩会让文字与列宽脱节）。
 */
const DOC_BASE_FONT_SIZE = 14;
const DOC_BODY_LH_RATIO = 1.45;
const DOC_MAX_CONTENT_WIDTH = 380;

const NOOP_FN = () => {};
const STANDBY_DOCK_HANDLERS_REF: React.MutableRefObject<CobrowserBottomDockHandlers> = {
  current: {
    ownerIdentity: '',
    authEpoch: -1,
    processExitEpoch: -1,
    editSessionEpoch: -1,
    onToolbarCardLayout: NOOP_FN,
    onAddressDraftChange: NOOP_FN,
    onClearAddressDraft: NOOP_FN,
    onSubmitAddress: NOOP_FN,
    onCancelAddressEditor: NOOP_FN,
    onOpenAddressEditor: NOOP_FN,
    onExpandNavArrows: NOOP_FN,
    onGoBack: NOOP_FN,
    onGoForward: NOOP_FN,
    onCollapseToolbar: NOOP_FN,
    onReexpandToolbar: NOOP_FN,
    isToolbarOpen: () => false,
    onResetToCanonical: NOOP_FN,
    onReload: NOOP_FN,
    onReloadOrStop: NOOP_FN,
    onToggleInfo: NOOP_FN,
    onCloseInfo: NOOP_FN,
    onRefreshTabs: NOOP_FN,
    onReleaseBackgroundTabs: NOOP_FN,
    onToolbarInteract: NOOP_FN,
  },
};

const MODE_ICON: Record<MobileCollabMode, IoniconName> = {
  cowriter: 'document-text-outline',
  coplanner: 'git-branch-outline',
  cocoder: 'terminal-outline',
  cobrowser: 'globe-outline',
};
const MODE_LABEL: Record<MobileCollabMode, string> = {
  cowriter: '文档',
  coplanner: '项目',
  cocoder: '代码',
  cobrowser: '浏览器',
};

export function WorkspaceBody({
  layout,
  conversationId,
  focusModeRequest,
  useDocumentPageWidth = false,
  pending,
  workspaceVisible = true,
  onCobrowserRetainedChange,
  onCobrowserChromeChange,
  onRequestCobrowserEditingSpace,
  onCobrowserInputFocusChange,
  composerFocused = false,
  kbAnimHeight,
  hostHeight,
  bottomSafeInset,
  followKeyboardWhenEditing = false,
  cobrowserChatHidden = false,
  cobrowserChatHiddenSV,
  cobrowserEditProgressSV,
  onUserTouch,
  onSelectTab,
  onTitleChange,
  topInset,
  bottomInset,
  viewportBottomInset,
  sheetTopY,
  sheetTopYMax,
  settledSheetTopY,
}: WorkspaceBodyProps) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const fadeColors = useMemo(() => collabWorkspaceFadeGradient(colors), [colors]);
  const cobrowserFadeColors = useMemo(() => cobrowserWorkspaceFadeGradient(colors), [colors]);
  const { session } = useSession();
  const { projects } = useTask();

  const cobrowser = useCobrowserTabs({
    conversationId: conversationId ?? null,
    enabled: !pending,
  });
  const { refresh: refreshCobrowser } = cobrowser;

  const titleOwnerKey = `${cobrowser.accountKey}::${cobrowser.conversationId}`;
  const titleOwnerKeyRef = useRef(titleOwnerKey);
  titleOwnerKeyRef.current = titleOwnerKey;
  const workspaceVisibleRef = useRef(workspaceVisible);
  workspaceVisibleRef.current = workspaceVisible;
  const pendingRef = useRef(Boolean(pending));
  pendingRef.current = Boolean(pending);
  const handleCobrowserRefresh = useCallback(() => {
    if (
      titleOwnerKey !== titleOwnerKeyRef.current ||
      !workspaceVisibleRef.current ||
      pendingRef.current
    ) {
      return;
    }
    refreshCobrowser();
  }, [refreshCobrowser, titleOwnerKey]);
  const [liveBrowserTitleState, setLiveBrowserTitleState] = useState<{
    ownerKey: string;
    titles: Record<string, string>;
  }>({ ownerKey: titleOwnerKey, titles: {} });
  const liveBrowserTitles = useMemo(
    () => (liveBrowserTitleState.ownerKey === titleOwnerKey ? liveBrowserTitleState.titles : {}),
    [liveBrowserTitleState, titleOwnerKey],
  );
  const handleLiveBrowserTitleChange = useCallback(
    (tabKey: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      setLiveBrowserTitleState((prev) => {
        const base = prev.ownerKey === titleOwnerKey ? prev.titles : {};
        if (base[tabKey] === clean && prev.ownerKey === titleOwnerKey) return prev;
        return { ownerKey: titleOwnerKey, titles: { ...base, [tabKey]: clean } };
      });
    },
    [titleOwnerKey],
  );

  /** 每标签独立的相容顶栏配色（按 titleOwnerKey 隔离，避免跨账号/跨会话串色）。 */
  const [browserChromeState, setBrowserChromeState] = useState<{
    ownerKey: string;
    themes: Record<string, CobrowserTopChromeTheme | null>;
  }>({ ownerKey: titleOwnerKey, themes: {} });
  const browserThemes = useMemo(
    () => (browserChromeState.ownerKey === titleOwnerKey ? browserChromeState.themes : {}),
    [browserChromeState, titleOwnerKey],
  );
  const handleCobrowserTopChromeChange = useCallback(
    (tabKey: string, theme: CobrowserTopChromeTheme | null) => {
      setBrowserChromeState((prev) => {
        const base = prev.ownerKey === titleOwnerKey ? prev.themes : {};
        const cur = base[tabKey] ?? null;
        if (
          prev.ownerKey === titleOwnerKey &&
          cur?.hex === theme?.hex &&
          cur?.statusBarStyle === theme?.statusBarStyle &&
          cur?.foregroundColor === theme?.foregroundColor &&
          cur?.source === theme?.source
        ) {
          return prev;
        }
        return { ownerKey: titleOwnerKey, themes: { ...base, [tabKey]: theme } };
      });
    },
    [titleOwnerKey],
  );

  /** 再次点击底部当前网站胶囊时唤出/收起该标签页的底部临时地址栏。 */
  const [toolbarToggleState, setToolbarToggleState] = useState<{
    ownerKey: string;
    tabId: string;
    nonce: number;
  }>({ ownerKey: titleOwnerKey, tabId: '', nonce: 0 });
  /** 活跃浏览器标签处于地址编辑态时临时让位底部标签行，释放真实可用空间防止窄视口/键盘遮挡地址栏。 */
  const [cobrowserAddressEditingState, setCobrowserAddressEditingState] = useState<{
    ownerKey: string;
    tabId: string | null;
  }>({ ownerKey: titleOwnerKey, tabId: null });
  const handleCobrowserAddressEditingChange = useCallback(
    (tabKey: string, editing: boolean) => {
      setCobrowserAddressEditingState((prev) => {
        const curTabId = prev.ownerKey === titleOwnerKey ? prev.tabId : null;
        const nextTabId = editing ? tabKey : curTabId === tabKey ? null : curTabId;
        if (prev.ownerKey === titleOwnerKey && prev.tabId === nextTabId) return prev;
        return { ownerKey: titleOwnerKey, tabId: nextTabId };
      });
    },
    [titleOwnerKey],
  );
  /** 活跃浏览器标签网页内可编辑控件（input/textarea/contenteditable/同源 iframe）与跨域 iframe 焦点状态（按 titleOwnerKey 隔离）。 */
  const [cobrowserWebInputState, setCobrowserWebInputState] = useState<{
    ownerKey: string;
    tabId: string | null;
    focused: boolean;
    crossOriginIframe: boolean;
    keyboardDismissed: boolean;
  }>({
    ownerKey: titleOwnerKey,
    tabId: null,
    focused: false,
    crossOriginIframe: false,
    keyboardDismissed: false,
  });
  const handleCobrowserWebInputFocusChange = useCallback(
    (
      tabKey: string,
      next: { focused: boolean; crossOriginIframe: boolean; keyboardDismissed: boolean },
    ) => {
      setCobrowserWebInputState((prev) => {
        const sameOwner = prev.ownerKey === titleOwnerKey;
        const isActive = next.focused || next.crossOriginIframe;
        const nextDismissed = next.focused ? Boolean(next.keyboardDismissed) : false;
        if (isActive) {
          if (
            sameOwner &&
            prev.tabId === tabKey &&
            prev.focused === next.focused &&
            prev.crossOriginIframe === next.crossOriginIframe &&
            prev.keyboardDismissed === nextDismissed
          ) {
            return prev;
          }
          return {
            ownerKey: titleOwnerKey,
            tabId: tabKey,
            focused: next.focused,
            crossOriginIframe: next.crossOriginIframe,
            keyboardDismissed: nextDismissed,
          };
        }
        if (sameOwner && prev.tabId === tabKey) {
          if (!prev.focused && !prev.crossOriginIframe && prev.tabId === null) return prev;
          return {
            ownerKey: titleOwnerKey,
            tabId: null,
            focused: false,
            crossOriginIframe: false,
            keyboardDismissed: false,
          };
        }
        return prev;
      });
    },
    [titleOwnerKey],
  );
  /** 托管渲染当前聚焦浏览器标签的底部临时地址栏与信息面板（位于 bottomFade zIndex:4 与 TabIndicator zIndex:5 之上）。 */
  const [cobrowserDockSlot, setCobrowserDockSlot] = useState<{
    ownerKey: string;
    tabKey: string;
    props: CobrowserBottomDockProps;
  } | null>(null);
  /** 与 CobrowserBottomDock 共享的 UI 线程小胶囊↔三浮岛展开进度（0=小胶囊，1=三浮岛）与目标值（消除点击首帧与 React effect 双启弹簧造成的起始停顿）。 */
  const cobrowserToolbarProgressSV = useSharedValue(0);
  const cobrowserToolbarTargetSV = useSharedValue(0);
  /** 当前活跃 CoBrowser 小胶囊真实测量的宽与相对屏中水平偏置（pt），用于中心玻璃胶囊首帧像素级对齐与连续形变。 */
  const cobrowserPillWidthSV = useSharedValue(0);
  const cobrowserPillOffsetXSV = useSharedValue(0);
  const cobrowserDockSlotRef = useRef(cobrowserDockSlot);
  cobrowserDockSlotRef.current = cobrowserDockSlot;
  const handleCobrowserBottomDockPropsChange = useCallback(
    (tabKey: string, nextProps: CobrowserBottomDockProps | null) => {
      setCobrowserDockSlot((prev) => {
        if (!nextProps) {
          if (prev && prev.ownerKey === titleOwnerKey && prev.tabKey === tabKey) {
            return null;
          }
          return prev;
        }
        if (prev && prev.ownerKey === titleOwnerKey && prev.tabKey === tabKey) {
          const a = prev.props;
          const b = nextProps;
          if (
            a.ownerIdentity === b.ownerIdentity &&
            a.authEpoch === b.authEpoch &&
            a.processExitEpoch === b.processExitEpoch &&
            a.editSessionEpoch === b.editSessionEpoch &&
            a.hasSheetTopY === b.hasSheetTopY &&
            a.sheetTopYMax === b.sheetTopYMax &&
            a.kbAnimHeight === b.kbAnimHeight &&
            a.hostHeight === b.hostHeight &&
            a.bottomSafeInset === b.bottomSafeInset &&
            a.followKeyboardWhenEditing === b.followKeyboardWhenEditing &&
            a.topInset === b.topInset &&
            a.viewportBottomInset === b.viewportBottomInset &&
            a.toolbarOpen === b.toolbarOpen &&
            a.toolbarProgressSV === b.toolbarProgressSV &&
            a.collapsedPillLabel === b.collapsedPillLabel &&
            a.editProgressSV === b.editProgressSV &&
            a.infoOpen === b.infoOpen &&
            a.addressEditing === b.addressEditing &&
            a.addressEditClosing === b.addressEditClosing &&
            a.navExpanded === b.navExpanded &&
            a.addressDraft === b.addressDraft &&
            a.addressError === b.addressError &&
            a.canGoBack === b.canGoBack &&
            a.canGoForward === b.canGoForward &&
            a.loading === b.loading &&
            a.progressSV === b.progressSV &&
            a.refreshing === b.refreshing &&
            a.showResetOrigin === b.showResetOrigin &&
            a.allDevicesOffline === b.allDevicesOffline &&
            a.backgroundRetainedCount === b.backgroundRetainedCount &&
            a.hasReleaseHandler === b.hasReleaseHandler &&
            a.currentUrlDisplay === b.currentUrlDisplay &&
            a.compactUrl === b.compactUrl &&
            a.canonicalLoadUrl === b.canonicalLoadUrl &&
            a.currentUrl === b.currentUrl &&
            a.deviceLine === b.deviceLine &&
            a.isRemoteLan === b.isRemoteLan &&
            a.isCleartextHttp === b.isCleartextHttp &&
            a.hasQueryOrFragment === b.hasQueryOrFragment &&
            a.handlersRef === b.handlersRef
          ) {
            return prev;
          }
        }
        return { ownerKey: titleOwnerKey, tabKey, props: nextProps };
      });
    },
    [titleOwnerKey],
  );
  const handlePressActiveTab = useCallback(
    (tab: CollabTabRef) => {
      if (tab.mode !== 'cobrowser' || !tab.id) return;
      if (titleOwnerKey !== titleOwnerKeyRef.current || !workspaceVisibleRef.current) return;
      const curSlot = cobrowserDockSlotRef.current;
      if (
        curSlot &&
        curSlot.ownerKey === titleOwnerKey &&
        curSlot.tabKey === tab.id &&
        !curSlot.props.toolbarOpen
      ) {
        // 首帧直接从 UI 线程启动展开弹簧（零 React 多跳延迟，不先 cancelAnimation 以保留快速反点时的连贯动量）；
        // 若窄屏被拒开，CobrowserWebViewPage effect 会立刻同步回弹。
        cobrowserToolbarTargetSV.value = 1;
        cobrowserToolbarProgressSV.value = withSpring(1, COBROWSER_TOOLBAR_SPRING);
      }
      setToolbarToggleState((prev) => ({
        ownerKey: titleOwnerKey,
        tabId: tab.id,
        nonce: prev.ownerKey === titleOwnerKey ? prev.nonce + 1 : 1,
      }));
    },
    [titleOwnerKey, cobrowserToolbarProgressSV, cobrowserToolbarTargetSV],
  );

  const tabs = useMemo(
    () => collabTabs(layout, cobrowser.tabKeys),
    [layout, cobrowser.tabKeys],
  );
  const tabKeys = useMemo(() => tabs.map((t) => t.key), [tabs]);
  /** tabs 的 ref 镜像：setSelectedKey 要按 key 反查 tab，但不该把 tabs 列进它的依赖 ——
   *  布局每变一次就重建回调，PagerView / 指示器跟着白重渲染一轮。 */
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  /**
   * 每会话记忆用户最近一次主动选中的 CoBrowser 标签 ID（按 titleOwnerKey 隔离）：
   * 收起工作区（含纯聊天 localCobrowserOpen 关→开）再重开时，直接同步落回用户上次查看的标签，
   * 绝不因 layout 重置而跳回第 1 个标签或顺手预加载无关页。
   */
  const [localCobrowserSelection, setLocalCobrowserSelection] = useState<{
    ownerKey: string;
    tabId: string | null;
  }>({ ownerKey: titleOwnerKey, tabId: null });
  const prevRemoteSelectedRef = useRef<{ ownerKey: string; key: string | null }>({
    ownerKey: titleOwnerKey,
    key: cobrowser.remoteSelectedKey,
  });
  if (prevRemoteSelectedRef.current.ownerKey !== titleOwnerKey) {
    prevRemoteSelectedRef.current = { ownerKey: titleOwnerKey, key: cobrowser.remoteSelectedKey };
  } else if (prevRemoteSelectedRef.current.key !== cobrowser.remoteSelectedKey) {
    const prevKey = prevRemoteSelectedRef.current.key;
    prevRemoteSelectedRef.current = { ownerKey: titleOwnerKey, key: cobrowser.remoteSelectedKey };
    /* 仅当工作区可见且远端从已知标签主动推进到新标签时跟随远端；收起态绝不覆盖用户本机记忆。 */
    if (
      workspaceVisible &&
      prevKey !== null &&
      cobrowser.remoteSelectedKey &&
      localCobrowserSelection.ownerKey === titleOwnerKey &&
      localCobrowserSelection.tabId !== null
    ) {
      setLocalCobrowserSelection({ ownerKey: titleOwnerKey, tabId: null });
    }
  }
  const rememberedCobrowserTabId =
    localCobrowserSelection.ownerKey === titleOwnerKey &&
    localCobrowserSelection.tabId &&
    cobrowser.tabKeys.includes(localCobrowserSelection.tabId)
      ? localCobrowserSelection.tabId
      : null;
  /** CoBrowser 槽位当前最合适的落地页（同会话优先用户本机记忆，其次远端激活标签，其次首个真实标签，空则回落状态槽）。 */
  const preferredCobrowserTabId =
    rememberedCobrowserTabId ??
    (cobrowser.remoteSelectedKey && cobrowser.tabKeys.includes(cobrowser.remoteSelectedKey)
      ? cobrowser.remoteSelectedKey
      : cobrowser.tabKeys[0] ?? null);
  const preferredCobrowserKey = preferredCobrowserTabId
    ? collabTabKey('cobrowser', preferredCobrowserTabId)
    : collabTabKey('cobrowser', '');
  /** 服务端此刻的焦点（mode + id 二元组压成的 key；cobrowser 优先保留同会话本机选择）。 */
  const activeKey = useMemo(
    () =>
      activeCollabTabKey(layout, {
        tabIds: cobrowser.tabKeys,
        remoteActiveTabId: preferredCobrowserTabId,
      }),
    [layout, cobrowser.tabKeys, preferredCobrowserTabId],
  );
  const [followedSelectedKey, setSelectedKeyRaw] = useFollowedSelection(
    activeKey,
    tabKeys,
    preferredCobrowserKey,
  );
  let selectedKey = followedSelectedKey;
  const lastFocusNonceRef = useRef(0);
  if (
    focusModeRequest &&
    focusModeRequest.nonce > 0 &&
    focusModeRequest.nonce !== lastFocusNonceRef.current
  ) {
    lastFocusNonceRef.current = focusModeRequest.nonce;
    const nextFocusKey =
      focusModeRequest.mode === 'cobrowser'
        ? tabs.some((t) => t.key === preferredCobrowserKey)
          ? preferredCobrowserKey
          : tabs.find((t) => t.mode === 'cobrowser')?.key ?? null
        : collabTabKey(focusModeRequest.mode, '');
    if (nextFocusKey && tabs.some((t) => t.key === nextFocusKey)) {
      if (followedSelectedKey !== nextFocusKey) {
        setSelectedKeyRaw(nextFocusKey);
      }
      selectedKey = nextFocusKey;
    }
  }
  /** 用户主动切：先本地切显示（跟手、不等网络），再把意图回写给服务端（cobrowser 纯本地不回写并记住本机选择）。 */
  const setSelectedKey = useCallback(
    (key: string) => {
      setSelectedKeyRaw(key);
      const tab = tabsRef.current.find((t) => t.key === key);
      if (tab?.mode === 'cobrowser') {
        if (tab.id) {
          setLocalCobrowserSelection({ ownerKey: titleOwnerKey, tabId: tab.id });
        }
        return;
      }
      if (tab) onSelectTab?.(tab);
    },
    [setSelectedKeyRaw, onSelectTab, titleOwnerKey],
  );
  const selectedIndex = Math.max(
    0,
    tabs.findIndex((t) => t.key === selectedKey),
  );
  const selectedTab = tabs[selectedIndex];

  /* ── CoBrowser WebView 懒挂载 + 非静默驻留池（不预加载未选标签；绝不静默淘汰用户输入；切账号/失权同步销毁）── */
  const loadableCobrowserTabIds = useMemo(
    () => cobrowser.tabs.filter(canLoadCobrowserTabInWebView).map((t) => t.key),
    [cobrowser.tabs],
  );
  const activeCobrowserTabId =
    !pending && selectedTab?.mode === 'cobrowser' && selectedTab.id ? selectedTab.id : null;
  const [webViewPool, setWebViewPool] = useState<CobrowserWebViewPoolState>(() =>
    reconcileCobrowserWebViewPool(createEmptyCobrowserWebViewPool(titleOwnerKey), {
      ownerKey: titleOwnerKey,
      loadableTabIds: loadableCobrowserTabIds,
      activeTabId: activeCobrowserTabId,
      workspaceVisible: workspaceVisible && !pending,
    }),
  );
  const effectiveWebViewPool = reconcileCobrowserWebViewPool(webViewPool, {
    ownerKey: titleOwnerKey,
    loadableTabIds: loadableCobrowserTabIds,
    activeTabId: activeCobrowserTabId,
    workspaceVisible: workspaceVisible && !pending,
  });
  if (effectiveWebViewPool !== webViewPool) {
    setWebViewPool(effectiveWebViewPool);
  }
  const mountedCobrowserWebViewSet = useMemo(
    () => new Set(effectiveWebViewPool.mruTabIds),
    [effectiveWebViewPool.mruTabIds],
  );
  const retainedCobrowserWebViewCount = effectiveWebViewPool.mruTabIds.length;
  const hasRetainedCobrowserWebViews = retainedCobrowserWebViewCount > 0;

  // 系统内存压力警告：
  //  - iOS（RCTAppState.mm）会通过 AppState 'memoryWarning' 向 JS 派发内存警告；
  //  - Android React Native 原生不向 JS 派发 'memoryWarning'（由 onTrimMemory 在原生层处理），
  //    因此 Android 依赖软阈值提示（>6 页）、信息面板手动释放（含二次确认）及 onRenderProcessGone 退出恢复。
  // 两端均绝不静默销毁用户网页现场。
  const [memoryWarningState, setMemoryWarningState] = useState<{
    ownerKey: string;
    active: boolean;
  }>({ ownerKey: titleOwnerKey, active: false });
  const memoryWarningActive =
    memoryWarningState.ownerKey === titleOwnerKey &&
    memoryWarningState.active &&
    retainedCobrowserWebViewCount > 1;
  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const sub = AppState.addEventListener('memoryWarning', () => {
      setMemoryWarningState({ ownerKey: titleOwnerKey, active: true });
    });
    return () => {
      sub?.remove?.();
    };
  }, [titleOwnerKey]);
  const activeCobrowserTabIdRef = useRef(activeCobrowserTabId);
  activeCobrowserTabIdRef.current = activeCobrowserTabId;
  const handleDismissMemoryWarning = useCallback(() => {
    if (titleOwnerKey !== titleOwnerKeyRef.current || !workspaceVisibleRef.current) return;
    setMemoryWarningState({ ownerKey: titleOwnerKey, active: false });
  }, [titleOwnerKey]);
  const handleReleaseBackgroundCobrowserWebViews = useCallback(() => {
    if (
      titleOwnerKey !== titleOwnerKeyRef.current ||
      !workspaceVisibleRef.current ||
      activeCobrowserTabId !== activeCobrowserTabIdRef.current
    ) {
      return;
    }
    setWebViewPool((prev) =>
      prev.ownerKey === titleOwnerKey
        ? releaseBackgroundCobrowserWebViews(prev, activeCobrowserTabId)
        : prev,
    );
    setMemoryWarningState({ ownerKey: titleOwnerKey, active: false });
  }, [activeCobrowserTabId, titleOwnerKey]);
  useEffect(() => {
    onCobrowserRetainedChange?.(hasRetainedCobrowserWebViews);
  }, [hasRetainedCobrowserWebViews, onCobrowserRetainedChange]);
  useEffect(
    () => () => {
      onCobrowserRetainedChange?.(false);
    },
    [onCobrowserRetainedChange],
  );
  /* ── 文档名解析：胶囊标签与正文大标题共用一份 ──
     树缓存（DocsScreen 加载后写进去的进程级单例）优先；缺项拉一次全树；仍拿不到的
     （内嵌 subdoc 等不在侧栏树上的项）逐个问服务端要名字。 */
  const docIds = useMemo(() => layout.cowriter?.docIds ?? [], [layout.cowriter]);
  /** 文档树缓存命中计数：拉到新树后 +1，逼下面的 useMemo 重新解析 item。 */
  const [treeVersion, setTreeVersion] = useState(0);
  /** 「树里找不到」时只拉一次全树，避免解析不到的 id 反复打网络。 */
  const treeFetchedRef = useRef(false);
  const [names, setNames] = useState<Record<string, string>>({});
  /** 已问过服务端名字的 id：拿不到名字的项不该每次重渲染都再问一遍。 */
  const nameAskedRef = useRef<Set<string>>(new Set());
  /* 组件还挂着吗。**不能**用「每次 effect 重跑就 cancel」那套：下面取名字的 effect 依赖
     names，每回一个名字就重跑一次，共享的 cancelled 标记会把同批其它 id 还在飞的请求
     一起判死；它们又已被 nameAskedRef 记为问过，于是永远补不上名字。 */
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
    },
    [],
  );

  const docItems = useMemo(() => {
    const map: Record<string, FlowDocTreeItem | null> = {};
    for (const id of docIds) map[id] = docsTreeStore.get(id);
    return map;
    /* treeVersion 是缓存失效信号：docsTreeStore 是模块级单例，不把它列进依赖，
       拉到新树后这里永远还读着「查不到」的旧结果。 */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docIds, treeVersion]);

  /* 树缓存可能还是空的（从聊天页直接进协同模式，没去过文档页）：缺项就拉一次全树补上
     （一次网络，之后所有 tab 都命中）。 */
  useEffect(() => {
    if (!session || treeFetchedRef.current) return;
    if (docIds.length === 0 || docIds.every((id) => docItems[id])) return;
    treeFetchedRef.current = true;
    getFlowDocTree(session)
      .then((tree) => {
        docsTreeStore.set(tree);
        if (aliveRef.current) setTreeVersion((v) => v + 1);
      })
      .catch(() => {
        /* 拉不到树不致命：下面按 document 类型 + 单项名字兜底渲染 */
      });
  }, [session, docIds, docItems]);

  useEffect(() => {
    if (!session) return;
    for (const id of docIds) {
      if (names[id] !== undefined) continue;
      const cached = docsTreeStore.get(id)?.name?.trim();
      if (cached) {
        setNames((prev) => (prev[id] === cached ? prev : { ...prev, [id]: cached }));
        continue;
      }
      if (nameAskedRef.current.has(id)) continue;
      nameAskedRef.current.add(id);
      getFlowDocItemName(session, id)
        .then((name) => {
          if (!aliveRef.current || !name) return;
          setNames((prev) => (prev[id] === name ? prev : { ...prev, [id]: name }));
        })
        .catch(() => {});
    }
  }, [session, docIds, names, treeVersion]);

  /** 项目名走 TaskContext 现成的列表，不用另外拉。 */
  const projectNameOf = useCallback(
    (id: string) => projects.find((p) => p.id === id)?.name?.trim() || '未命名项目',
    [projects],
  );
  const labelOf = useCallback(
    (tab: CollabTabRef) => {
      if (tab.mode === 'cowriter') {
        return names[tab.id] || docItems[tab.id]?.name?.trim() || MODE_LABEL.cowriter;
      }
      if (tab.mode === 'coplanner') return projectNameOf(tab.id);
      if (tab.mode === 'cobrowser') {
        if (tab.id) {
          return liveBrowserTitles[tab.id] || cobrowser.tabByKey[tab.id]?.title || MODE_LABEL.cobrowser;
        }
        return MODE_LABEL.cobrowser;
      }
      return MODE_LABEL[tab.mode];
    },
    [names, docItems, projectNameOf, liveBrowserTitles, cobrowser.tabByKey],
  );

  const displayedTitle =
    workspaceVisible && !pending && tabs[selectedIndex] ? labelOf(tabs[selectedIndex]) : '';
  useEffect(() => {
    if (!workspaceVisible) return;
    onTitleChange?.(displayedTitle);
  }, [workspaceVisible, displayedTitle, onTitleChange]);

  const activeCobrowserChrome =
    workspaceVisible &&
    !pending &&
    cobrowser.conversationId === (conversationId ?? '') &&
    selectedTab?.mode === 'cobrowser' &&
    selectedTab.id
      ? browserThemes[selectedTab.id] ?? null
      : null;
  useEffect(() => {
    onCobrowserChromeChange?.(activeCobrowserChrome);
  }, [activeCobrowserChrome, onCobrowserChromeChange]);
  useEffect(
    () => () => {
      onCobrowserChromeChange?.(null);
    },
    [onCobrowserChromeChange],
  );

  /* ─────────────────────────── 自绘翻页轨道 ─────────────────────────── */
  /**
   * 【为什么不用 PagerView 了】要的是「拖底部指示器时，上面的内容 1:1 跟着平移」。
   *
   * react-native-pager-view@8.0.2 的命令式接口只有 setPage / setPageWithoutAnimation /
   * setScrollEnabled（PagerView.d.ts 的全部内容），**没有逐帧设置滚动偏移的口子**，也不把
   * 内部滚动位置交给外部手势驱动。所以手势挂在哪儿都一样，最多做到"过了阈值翻一页"的离散
   * 翻页 —— 就是上一版的样子，而那正是用户说"不是我要的"。
   *
   * 于是自绘：一条 flexDirection:'row' 的轨道，每页宽 = 视口宽，整条靠一个 shared value
   * （trackX）平移。代价是翻页器该有的东西（吸附、阻尼、快甩）得自己写；换来的是**位移完全
   * 由我们说了算** —— 指示器拖拽和整幅横滑跑同一份 worklet，手感因此天然一模一样。
   */
  const win = useWindowDimensions();
  const [hostW, setHostW] = useState(0);
  /** 一页多宽：以量到的为准，量到之前用窗口宽兜底（工作区是全出血的，两者一致）。 */
  const pageWidth = hostW > 1 ? hostW : win.width;
  const onHostLayout = useCallback((e: LayoutChangeEvent) => {
    setHostW(e.nativeEvent.layout.width);
  }, []);
  /**
   * 轨道此刻的 translateX（px，≤ 0）——**显示位置的唯一真相，全程只在 UI 线程写**。
   * Reanimated 4 里 JS 侧写 shared value 是异步排队、读是同步插队（见 TaskFlowChartView 的
   * applyViewportOnUI），逐帧跟手的量一旦沾上 JS 线程的读-改-写就必然抖 —— 所以手势回调
   * 全是 worklet，JS 只在松手那一下经 runOnJS 收一次结果。
   */
  const trackX = useSharedValue(-selectedIndex * pageWidth);
  /** 手势起点的 trackX（worklet 内部用）。 */
  const dragStartX = useSharedValue(0);
  /* worklet 读不到 React 值，几个几何量各留一份镜像。 */
  const pageWidthSV = useSharedValue(pageWidth);
  const pageCountSV = useSharedValue(tabs.length);
  const selectedIndexSV = useSharedValue(selectedIndex);
  /** selectedIndex 的 ref 镜像：commitPage 要判「这次拖拽到底翻没翻动」。 */
  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  /** 轨道已经停在哪一页 —— 手势自己会把轨道弹到位，别让下面那条 effect 再弹一次。 */
  const settledIndexRef = useRef(selectedIndex);
  /** tab 集合指纹：增删文档会让索引整体错位，此时要重新摆位而不是播一段翻页动画。 */
  const tabsSig = tabKeys.join('|');
  const lastSigRef = useRef(tabsSig);
  const lastWidthRef = useRef(pageWidth);
  useEffect(() => {
    pageWidthSV.value = pageWidth;
    pageCountSV.value = tabs.length;
    selectedIndexSV.value = selectedIndex;
    const sigChanged = lastSigRef.current !== tabsSig;
    const widthChanged = lastWidthRef.current !== pageWidth;
    lastSigRef.current = tabsSig;
    lastWidthRef.current = pageWidth;
    if (!sigChanged && !widthChanged && settledIndexRef.current === selectedIndex) return;
    settledIndexRef.current = selectedIndex;
    const to = -selectedIndex * pageWidth;
    /* 集合变了 / 转屏是「重新摆位」，直接落位，别播一段无中生有的滑动。 */
    trackX.value = sigChanged || widthChanged ? to : withSpring(to, TRACK_SPRING);
  }, [
    selectedIndex,
    tabsSig,
    pageWidth,
    tabs.length,
    trackX,
    pageWidthSV,
    pageCountSV,
    selectedIndexSV,
  ]);
  /** 松手落定：记下来 + 回写服务端。整段拖拽只走一次。 */
  const commitPage = useCallback(
    (index: number) => {
      settledIndexRef.current = index;
      /* 停在原地就别回写：没翻动的拖拽不该 +1 seq、更不该让桌面端跟着动一下。 */
      if (index === selectedIndexRef.current) return;
      const key = tabsRef.current[index]?.key;
      if (key) setSelectedKey(key);
    },
    [setSelectedKey],
  );
  /**
   * 走马灯拖拽手势。**指示器和整幅内容各挂一份**（同一个 Gesture 实例不能挂两处），逻辑
   * 完全共用 —— 用户要的就是"滑底部目录跟滑上面内容手感一模一样"。
   *
   * 每个回调都显式标 'worklet'：Reanimated 的 babel 插件按语法形状认手势回调，链一拆就静默
   * 失去 workletization（本仓踩过，真机报 "None of the callbacks are worklets"）。这里的回调
   * 只碰 shared value，本来就该留在 UI 线程 —— 逐帧跟手的东西不能过 JS。
   */
  const buildCarouselPan = useCallback(
    () =>
      Gesture.Pan()
        /* 横向占优才激活、明显纵向的直接判失败：纵向留给文档滚动 / 画布拖拽。 */
        .activeOffsetX([-8, 8])
        .failOffsetY([-14, 14])
        .onStart(() => {
          'worklet';
          dragStartX.value = trackX.value;
        })
        .onUpdate((e) => {
          'worklet';
          const w = pageWidthSV.value > 0 ? pageWidthSV.value : 1;
          const min = -Math.max(0, pageCountSV.value - 1) * w;
          let x = dragStartX.value + e.translationX;
          /* 两端阻尼：越界仍跟手，但只跟三成，松手弹回 —— 系统翻页器的手感。 */
          if (x > 0) x *= TRACK_OVERDRAG;
          else if (x < min) x = min + (x - min) * TRACK_OVERDRAG;
          trackX.value = x;
        })
        .onEnd((e) => {
          'worklet';
          const w = pageWidthSV.value > 0 ? pageWidthSV.value : 1;
          const maxIndex = Math.max(0, pageCountSV.value - 1);
          const from = Math.round(-dragStartX.value / w);
          /* 吸附最近页。 */
          let target = Math.round(-trackX.value / w);
          /* 快甩：朝甩的方向至少进一页 —— 位移没够的轻弹也该翻得过去。用 max/min 而不是
             直接 from±1：已经拖过好几页时别把它拽回来。 */
          if (e.velocityX <= -TRACK_FLING_V) target = Math.max(target, from + 1);
          else if (e.velocityX >= TRACK_FLING_V) target = Math.min(target, from - 1);
          target = Math.min(maxIndex, Math.max(0, target));
          trackX.value = withSpring(-target * w, TRACK_SPRING);
          runOnJS(commitPage)(target);
        }),
    [commitPage, trackX, dragStartX, pageWidthSV, pageCountSV],
  );
  /**
   * 【coplanner / cobrowser 页把整幅横滑让给内容】—— 只关**整幅**那一份，不影响底部指示器。
   *
   * 流程图画布与网页内横向滚动/手势会与整幅横滑抢同一方向；底部指示器独立悬浮在 sheet 顶沿，
   * 不与画布或网页重叠，所有页（含每个独立的浏览器标签页）都可以拖指示器或点圆点切换。
   */
  const currentMode = tabs[selectedIndex]?.mode;
  const isCobrowserMode = currentMode === 'cobrowser';
  const carouselSwipeOnPager = currentMode !== 'coplanner' && currentMode !== 'cobrowser';
  const indicatorPan = useMemo(() => buildCarouselPan(), [buildCarouselPan]);
  const contentPan = useMemo(
    () => buildCarouselPan().enabled(carouselSwipeOnPager),
    [buildCarouselPan, carouselSwipeOnPager],
  );
  const trackStyle = useAnimatedStyle(() => ({ transform: [{ translateX: trackX.value }] }));
  /**
   * 指示器在拖拽中的视觉反馈：整行圆点/胶囊跟着内容同向平移一小段（阻尼到 14pt 封顶）。
   * 不做"胶囊精确滑向下一个圆点"—— 胶囊宽度随文档名变、圆点间距也不固定，精确映射得先量
   * 每一项的位置，收益不值那份复杂度。同向微移已经足够让人感到"它被拖着"。
   */
  const indicatorDragStyle = useAnimatedStyle(() => {
    const w = pageWidthSV.value > 0 ? pageWidthSV.value : 1;
    const frac = (trackX.value + selectedIndexSV.value * w) / w;
    return { transform: [{ translateX: Math.min(1, Math.max(-1, frac)) * INDICATOR_DRAG_SHIFT }] };
  });

  /* 指示器不再占正文顶部那一条（它浮到 sheet 上沿去了），正文直接从 header 下沿开始。 */
  const contentTopInset = topInset;
  const useLiquidGlass = isIosLiquidGlassRuntime();
  /** 指示器位移：贴在 sheet 顶沿上方 INDICATOR_SHEET_GAP 处，两端钳住 ——
   *  下不跟着「位置还没报上来」的哨兵飘出屏幕；上不钻进 header。
   *  顶到 header 还放不下（最高档 + 键盘把 sheet 顶过头）就顺势让开：
   *  CoBrowser iOS 26+ Liquid Glass 下严禁对玻璃祖先置 opacity < 1（否则重现后丢失材质），改以离屏位移收隐。 */
  const indicatorAnimStyle = useAnimatedStyle(() => {
    const ind = computeTabIndicatorLayout(sheetTopY.value, sheetTopYMax, topInset);
    if (useLiquidGlass && isCobrowserMode) {
      return {
        opacity: 1,
        transform: [{ translateY: ind.opacity <= 0.01 ? -10000 : ind.stripTop }],
      };
    }
    return {
      opacity: ind.opacity,
      transform: [{ translateY: ind.stripTop }],
    };
  }, [useLiquidGlass, isCobrowserMode, sheetTopYMax, topInset]);
  /** 底部渐变遮罩：下沿**正好停在** sheet 顶沿（不能越过，见 WORKSPACE_FADE_HEIGHT 的注释），
   *  同一个位置信号驱动，任何档位都对得上。不做钳制 —— 它只是一层洗白，跟着 sheet 滑出画面
   *  （或滑到 header 后面）都无所谓。 */
  const fadeAnimStyle = useAnimatedStyle(() => {
    const sheetY = Math.min(sheetTopY.value, sheetTopYMax);
    const fadeOpacity =
      isCobrowserMode && cobrowserChatHiddenSV
        ? Math.max(0, Math.min(1, 1 - cobrowserChatHiddenSV.value))
        : 1;
    return {
      opacity: fadeOpacity,
      transform: [{ translateY: sheetY - WORKSPACE_FADE_HEIGHT }],
    };
  }, [sheetTopYMax, isCobrowserMode, cobrowserChatHiddenSV]);

  /** 捕获阶段搭便车：看一眼有触摸开始（调用方拿去收键盘），**恒返回 false 不认领 responder**，
   *  事件照常往下传给真正的目标。 */
  const handleUserTouch = useCallback(() => {
    onUserTouch?.();
    return false;
  }, [onUserTouch]);

  const isCobrowserAddressEditing =
    workspaceVisible &&
    !pending &&
    cobrowserAddressEditingState.ownerKey === titleOwnerKey &&
    Boolean(selectedTab?.mode === 'cobrowser' && selectedTab.id) &&
    cobrowserAddressEditingState.tabId === selectedTab?.id;
  const isCobrowserWebInputFocused =
    workspaceVisible &&
    !pending &&
    cobrowserWebInputState.ownerKey === titleOwnerKey &&
    Boolean(selectedTab?.mode === 'cobrowser' && selectedTab.id) &&
    cobrowserWebInputState.tabId === selectedTab?.id &&
    cobrowserWebInputState.focused;
  const isCobrowserWebInputKeyboardDismissed =
    isCobrowserWebInputFocused && cobrowserWebInputState.keyboardDismissed;
  const isCobrowserCrossOriginIframeFocused =
    workspaceVisible &&
    !pending &&
    cobrowserWebInputState.ownerKey === titleOwnerKey &&
    Boolean(selectedTab?.mode === 'cobrowser' && selectedTab.id) &&
    cobrowserWebInputState.tabId === selectedTab?.id &&
    cobrowserWebInputState.crossOriginIframe;

  useEffect(() => {
    onCobrowserInputFocusChange?.({
      addressEditing: isCobrowserAddressEditing,
      webInputFocused: isCobrowserWebInputFocused,
      webInputKeyboardDismissed: isCobrowserWebInputKeyboardDismissed,
      crossOriginIframe: isCobrowserCrossOriginIframeFocused,
    });
  }, [
    onCobrowserInputFocusChange,
    isCobrowserAddressEditing,
    isCobrowserWebInputFocused,
    isCobrowserWebInputKeyboardDismissed,
    isCobrowserCrossOriginIframeFocused,
  ]);
  useEffect(
    () => () => {
      onCobrowserInputFocusChange?.({
        addressEditing: false,
        webInputFocused: false,
        webInputKeyboardDismissed: false,
        crossOriginIframe: false,
      });
    },
    [onCobrowserInputFocusChange],
  );

  const selectedCobrowserItem =
    selectedTab?.mode === 'cobrowser' && selectedTab.id ? cobrowser.tabByKey[selectedTab.id] : undefined;
  const isSelectedCobrowserLoadable = Boolean(
    selectedCobrowserItem && canLoadCobrowserTabInWebView(selectedCobrowserItem),
  );
  const activeCobrowserDockSlot =
    workspaceVisible &&
    !pending &&
    cobrowser.conversationId === (conversationId ?? '') &&
    selectedTab?.mode === 'cobrowser' &&
    selectedTab.id &&
    cobrowserDockSlot &&
    cobrowserDockSlot.ownerKey === titleOwnerKey &&
    cobrowserDockSlot.tabKey === selectedTab.id
      ? cobrowserDockSlot
      : null;
  // 同账号同会话内从一个可加载浏览器标签切到另一个可加载标签时，在目标页 useLayoutEffect
  // 提交新 Dock props 前的 1 帧内保持原生 Liquid Glass 宿主处于彻底非交互待机态：
  //  - 传 standby=true、空 ownerIdentity 与惰性空回调 ref（绝不保留旧标签 handlers）；
  //  - CobrowserBottomDock 内部强制 pointerEvents='none'、无障碍隐藏、禁用 collapseReexpandCatchable，
  //    避免透明反点层挡住新网页触摸或触发旧标签动作，同时不冷销毁原生玻璃视图。
  const standbyCobrowserDockProps = useMemo<CobrowserBottomDockProps | null>(() => {
    if (
      activeCobrowserDockSlot ||
      !workspaceVisible ||
      pending ||
      cobrowser.conversationId !== (conversationId ?? '') ||
      !isSelectedCobrowserLoadable ||
      !cobrowserDockSlot ||
      cobrowserDockSlot.ownerKey !== titleOwnerKey
    ) {
      return null;
    }
    return {
      ...cobrowserDockSlot.props,
      standby: true,
      ownerIdentity: '',
      authEpoch: -1,
      processExitEpoch: -1,
      editSessionEpoch: -1,
      toolbarOpen: false,
      infoOpen: false,
      addressEditing: false,
      addressEditClosing: false,
      navExpanded: false,
      handlersRef: STANDBY_DOCK_HANDLERS_REF,
    };
  }, [
    activeCobrowserDockSlot,
    workspaceVisible,
    pending,
    cobrowser.conversationId,
    conversationId,
    isSelectedCobrowserLoadable,
    cobrowserDockSlot,
    titleOwnerKey,
  ]);
  const renderedCobrowserDockProps = activeCobrowserDockSlot?.props ?? standbyCobrowserDockProps;
  const isCobrowserToolbarOpen = Boolean(activeCobrowserDockSlot?.props.toolbarOpen);
  const isTabIndicatorHardHidden = isCobrowserAddressEditing || cobrowserChatHidden;
  // 切换标签页（含工具栏展开态或收起中途切到新标签）时立即同步复位共享展开进度，
  // 防止旧标签 toolbarProgressSV > 0 带入新标签误触发收起反点承接层或挡住新标签小胶囊。
  const prevToolbarOwnerTabRef = useRef<string | null>(activeCobrowserTabId);
  useLayoutEffect(() => {
    if (prevToolbarOwnerTabRef.current !== activeCobrowserTabId) {
      prevToolbarOwnerTabRef.current = activeCobrowserTabId;
      cancelAnimation(cobrowserToolbarProgressSV);
      cobrowserToolbarTargetSV.value = 0;
      cobrowserToolbarProgressSV.value = 0;
    }
  }, [activeCobrowserTabId, cobrowserToolbarProgressSV, cobrowserToolbarTargetSV]);
  useEffect(() => {
    if (!renderedCobrowserDockProps) {
      cancelAnimation(cobrowserToolbarProgressSV);
      cobrowserToolbarTargetSV.value = 0;
      cobrowserToolbarProgressSV.value = 0;
    }
  }, [renderedCobrowserDockProps, cobrowserToolbarProgressSV, cobrowserToolbarTargetSV]);

  /* 数据没到就只画 loading + 那条底部渐变：走马灯、指示器一概不挂 —— 挂了就得先按
     EMPTY_COLLAB_LAYOUT 铺出两个占位 tab，等数据到了再整个换掉，闪一次。 */
  if (pending) {
    return (
      <View style={styles.body} onStartShouldSetResponderCapture={handleUserTouch}>
        <View
          style={[
            styles.pendingWrap,
            { paddingTop: contentTopInset, paddingBottom: viewportBottomInset },
          ]}
          pointerEvents="none"
        >
          <ActivityIndicator size="small" color={colors.textSecondary} />
        </View>
        <Reanimated.View
          style={[styles.bottomFadeOverhang, fadeAnimStyle]}
          pointerEvents="none"
          testID="collab-workspace-bottom-fade-overhang"
        />
        <Reanimated.View
        style={[styles.bottomFade, fadeAnimStyle]}
        pointerEvents="none"
        testID="collab-workspace-bottom-fade"
      >
          <LinearGradient
            colors={fadeColors}
            locations={FADE_LOCATIONS}
            style={StyleSheet.absoluteFill}
            start={{ x: 0.5, y: 0 }}
            end={{ x: 0.5, y: 1 }}
          />
        </Reanimated.View>
      </View>
    );
  }

  return (
    <View style={styles.body} onStartShouldSetResponderCapture={handleUserTouch}>
      <GestureDetector gesture={contentPan}>
        <View style={styles.pager} onLayout={onHostLayout}>
          <Reanimated.View
            style={[styles.track, { width: pageWidth * Math.max(1, tabs.length) }, trackStyle]}
          >
            {tabs.map((tab, i) => {
              /* 挂载策略：
                 - cobrowser（可加载网页）：严格按「首次选中才挂载 + 有界 LRU（最多 4 页）」驻留，
                   绝不预加载未选标签，切页（如 1→4→1）及同会话收起再重开保留真实 WebView 现场，
                   失权/切会话/切账号同步销毁；
                 - cobrowser（不可加载提示卡 / 空状态槽）：纯静态视图，仅可见且当前聚焦时渲染；
                 - cocoder 占位页：纯静态；
                 - cowriter / coplanner：维持既有 ±1 窗口挂载，工作区隐藏时卸载省内存。 */
              const isPlaceholder = tab.mode === 'cocoder';
              const cobrowserItem = tab.mode === 'cobrowser' && tab.id ? cobrowser.tabByKey[tab.id] : undefined;
              const isLoadableBrowserTab = Boolean(
                cobrowserItem && canLoadCobrowserTabInWebView(cobrowserItem),
              );
              const mounted =
                tab.mode === 'cobrowser'
                  ? isLoadableBrowserTab
                    ? mountedCobrowserWebViewSet.has(tab.id)
                    : workspaceVisible && i === selectedIndex
                  : workspaceVisible && (isPlaceholder || Math.abs(i - selectedIndex) <= 1);
              const isPageFocused = workspaceVisible && i === selectedIndex;
              return (
                <View
                  key={tab.key}
                  style={[styles.page, { width: pageWidth }]}
                  collapsable={false}
                  pointerEvents={isPageFocused ? 'auto' : 'none'}
                  accessibilityElementsHidden={!isPageFocused}
                  importantForAccessibility={isPageFocused ? 'auto' : 'no-hide-descendants'}
                >
                  {!mounted ? null : isPlaceholder ? (
                    <PlaceholderPage
                      icon={MODE_ICON[tab.mode]}
                      title={MODE_LABEL[tab.mode]}
                      hint="手机端暂不支持，请在桌面端查看"
                      topInset={contentTopInset}
                      /* 居中在「header 下沿 ↔ 走马灯上沿」之间：当前档高 + 让开整条指示器。 */
                      bottomInset={viewportBottomInset + INDICATOR_RESERVE}
                      styles={styles}
                      colors={colors}
                    />
                  ) : tab.mode === 'cobrowser' ? (
                    cobrowserItem ? (
                      <CobrowserWebViewPage
                        tab={cobrowserItem}
                        accountKey={cobrowser.accountKey}
                        conversationId={cobrowser.conversationId}
                        isFocused={workspaceVisible && i === selectedIndex}
                        workspaceVisible={workspaceVisible}
                        retainedWebViewCount={retainedCobrowserWebViewCount}
                        memoryWarningActive={memoryWarningActive}
                        onReleaseBackgroundTabs={handleReleaseBackgroundCobrowserWebViews}
                        onDismissMemoryWarning={handleDismissMemoryWarning}
                        deviceSummary={cobrowser.deviceSummary}
                        refreshError={cobrowser.error}
                        refreshing={cobrowser.refreshing}
                        onRefreshTabs={handleCobrowserRefresh}
                        onLiveTitleChange={handleLiveBrowserTitleChange}
                        onTopChromeThemeChange={handleCobrowserTopChromeChange}
                        onAddressEditingChange={handleCobrowserAddressEditingChange}
                        onWebInputFocusChange={handleCobrowserWebInputFocusChange}
                        composerFocused={composerFocused}
                        onRequestEditingSpace={onRequestCobrowserEditingSpace}
                        kbAnimHeight={kbAnimHeight}
                        hostHeight={hostHeight}
                        bottomSafeInset={bottomSafeInset}
                        followKeyboardWhenEditing={followKeyboardWhenEditing}
                        renderDockInHost
                        onBottomDockPropsChange={handleCobrowserBottomDockPropsChange}
                        toolbarToggleNonce={
                          toolbarToggleState.ownerKey === titleOwnerKey &&
                          toolbarToggleState.tabId === tab.id
                            ? toolbarToggleState.nonce
                            : 0
                        }
                        toolbarProgressSV={cobrowserToolbarProgressSV}
                        toolbarTargetSV={cobrowserToolbarTargetSV}
                        collapsedPillWidthSV={cobrowserPillWidthSV}
                        collapsedPillOffsetXSV={cobrowserPillOffsetXSV}
                        collapsedPillLabel={labelOf(tab)}
                        editProgressSV={cobrowserEditProgressSV}
                        sheetTopY={sheetTopY}
                        sheetTopYMax={sheetTopYMax}
                        settledSheetTopY={settledSheetTopY}
                        topInset={contentTopInset}
                        viewportBottomInset={viewportBottomInset + INDICATOR_RESERVE}
                        sheetBottomInset={viewportBottomInset}
                      />
                    ) : (
                      <CobrowserStatusPage
                        accountKey={cobrowser.accountKey}
                        hasSession={cobrowser.hasSession}
                        conversationId={cobrowser.conversationId}
                        workspaceVisible={workspaceVisible}
                        isFocused={workspaceVisible && i === selectedIndex}
                        hasLoaded={cobrowser.hasLoaded}
                        loading={cobrowser.loading}
                        refreshing={cobrowser.refreshing}
                        authExpired={cobrowser.authExpired}
                        forbiddenError={cobrowser.forbiddenError}
                        error={cobrowser.error}
                        deviceSummary={cobrowser.deviceSummary}
                        onRefresh={handleCobrowserRefresh}
                        topInset={contentTopInset}
                        viewportBottomInset={viewportBottomInset + INDICATOR_RESERVE}
                      />
                    )
                  ) : tab.mode === 'cowriter' ? (
                    <DocBodyView
                      docId={tab.id}
                      /* 树里查不到就按 document 渲染：cowriter 的 doc_ids 绝大多数就是富文本文档，
                         真是别的类型（paper/flowbase）DocBodyView 自己会给出「暂不支持」占位。 */
                      docType={docItems[tab.id]?.type || 'document'}
                      title={labelOf(tab)}
                      meta={docItems[tab.id]?.meta}
                      contentTopInset={contentTopInset}
                      contentBottomInset={bottomInset}
                      /* 居中类内容（flowbase 的空/加载态、手机版小应用引导卡）按**当前档**算
                         可视区，跟占位页 / 流程图同一个值；滚动类正文仍吃上面那份最低档。 */
                      contentViewportBottomInset={viewportBottomInset + INDICATOR_RESERVE}
                      /* 排版向聊天正文对齐，见 DOC_* 常量。 */
                      baseFontSize={DOC_BASE_FONT_SIZE}
                      bodyLineHeightRatio={DOC_BODY_LH_RATIO}
                      maxContentWidth={useDocumentPageWidth ? undefined : DOC_MAX_CONTENT_WIDTH}
                    />
                  ) : (
                    <CoplannerPage
                      projectId={tab.id}
                      topInset={contentTopInset}
                      /**
                       * 流程图是**居中类**页面（自己缩到全图 + 居中），不是滚动类 —— 所以跟占位页
                       * 取同一个 inset：**当前档高** + 让开整条指示器。
                       *
                       * 之前沿用了旧任务大纲那份 `bottomInset`（= sheet **最低档**）。滚动类页面
                       * 垫最低档是对的（内容本来就该能继续滚到 sheet 底下去），但居中类页面垫它，
                       * 算出来的"可视区"会把 sheet 盖住的那块也算进去 —— 图于是居中到 sheet 后面。
                       * sheet 停在高档位时上方只剩一条，看起来就是「什么都没加载出来」。
                       * WorkspaceBodyProps 里 viewportBottomInset 的注释早写过这个坑，占位页
                       * 当初就是这么翻的车，我换流程图时漏了这条。
                       */
                      bottomInset={viewportBottomInset + INDICATOR_RESERVE}
                      styles={styles}
                      colors={colors}
                    />
                  )}
                </View>
              );
            })}
          </Reanimated.View>
        </View>
      </GestureDetector>
      {/* 圆角缺口的堵头：接在渐变带下沿之后、探到 sheet 背后（见 WORKSPACE_FADE_OVERHANG）。
          与 bottomFade 末档颜色保持完全一致（CoBrowser 网页模式下为 cobrowserFadeColors 末档 0.50 alpha，
          直接叠在 webStage 动态 pageCanvasBg 之上，消除抽屉上沿左右圆角外侧的 0.50→1.00 亮度断层；
          文档/流程图模式仍取 fadeColors 末档 100% 实色 c.drawerBackground，防止正文穿透圆角缺口）。 */}
      {(() => {
        const activeFadeColors = isCobrowserMode ? cobrowserFadeColors : fadeColors;
        const bottomFadeOverhangBg = activeFadeColors[activeFadeColors.length - 1];
        const hideBottomFade = isCobrowserMode && cobrowserChatHidden && !cobrowserChatHiddenSV;
        return (
          <>
            <Reanimated.View
              style={[
                styles.bottomFadeOverhang,
                { backgroundColor: bottomFadeOverhangBg },
                fadeAnimStyle,
                hideBottomFade && styles.tabStripHidden,
              ]}
              pointerEvents="none"
              testID="collab-workspace-bottom-fade-overhang"
            />
            {/* 工作区底部的渐变遮罩：在正文之上、走马灯之下（zIndex 4 vs 5）。
                CoBrowser 网页模式下改用轻度半透明羽化渐变（最高 0.50 alpha），避免实色墙洗白网站贴底输入栏/固定底栏，
                同时保持网页本体连续延伸至抽屉上沿；文档/流程图模式保持原有实色收尾不变。 */}
            <Reanimated.View
              style={[
                styles.bottomFade,
                fadeAnimStyle,
                hideBottomFade && styles.tabStripHidden,
              ]}
              pointerEvents="none"
              testID="collab-workspace-bottom-fade"
            >
              <LinearGradient
                colors={activeFadeColors}
                locations={isCobrowserMode ? COBROWSER_FADE_LOCATIONS : FADE_LOCATIONS}
                style={StyleSheet.absoluteFill}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
              />
            </Reanimated.View>
          </>
        );
      })()}
      <TabIndicator
        tabs={tabs}
        selectedKey={selectedKey}
        labelOf={labelOf}
        onSelect={setSelectedKey}
        onPressActiveTab={handlePressActiveTab}
        compactTouchTarget={isCobrowserMode}
        hidden={isTabIndicatorHardHidden}
        toolbarOpen={isCobrowserToolbarOpen}
        toolbarProgressSV={cobrowserToolbarProgressSV}
        pillWidthSV={cobrowserPillWidthSV}
        pillOffsetXSV={cobrowserPillOffsetXSV}
        pan={indicatorPan}
        dragStyle={indicatorDragStyle}
        animStyle={indicatorAnimStyle}
        styles={styles}
        colors={colors}
      />
      {/* Safari 风格三浮岛浏览器工具栏与菜单/信息浮层：原地接管底部小点+小胶囊位置，
          作为 WorkspaceBody 最顶层兄弟节点（zIndex 6）渲染在 bottomFade（zIndex 4）与 TabIndicator（zIndex 5）之上，
          绝不被渐变色遮挡，同时绝不改变 WebView 视口高度与原生留白。
          key 绑定到账号+会话（titleOwnerKey）而非单个 tabId：切账号/会话彻底重建保隔离，
          同会话切标签页复用已预热的原生 Liquid Glass 宿主避免重复冷挂/回收竞态。 */}
      {renderedCobrowserDockProps ? (
        <CobrowserBottomDock
          key={titleOwnerKey}
          {...renderedCobrowserDockProps}
        />
      ) : null}
    </View>
  );
}

type Styles = ReturnType<typeof createStyles>;

/**
 * 本地选中项：默认跟着服务端焦点（activeKey）走，用户手动切过之后仍以「服务端换了焦点」为准
 * （activeKey 一变就重新跟随）——agent 刚改的那篇理应顶到眼前。选中项被关掉（不在序列里了）
 * 时同样落回 activeKey。
 * 渲染期同步纠正（React 官方「props 变了调整 state」模式），不用 effect：
 * 免得先用旧选中渲染一帧、再跳到新的。
 */
function useFollowedSelection(
  activeKey: string,
  keys: string[],
  preferredCobrowserKey?: string,
): [string, (key: string) => void] {
  const [local, setLocal] = useState(activeKey);
  const lastActiveRef = useRef(activeKey);
  if (lastActiveRef.current !== activeKey) {
    lastActiveRef.current = activeKey;
    if (local !== activeKey) setLocal(activeKey);
  }
  if (keys.includes(local)) {
    return [local, setLocal];
  }
  if (
    local.startsWith('cobrowser:') &&
    preferredCobrowserKey &&
    keys.includes(preferredCobrowserKey)
  ) {
    if (local !== preferredCobrowserKey) setLocal(preferredCobrowserKey);
    return [preferredCobrowserKey, setLocal];
  }
  return [activeKey, setLocal];
}

/* ───────────────────── 指示器：当前页胶囊 + 其余小圆点 ───────────────────── */

/** 超过这么多项，圆点条就可能顶到边：改成可横滚（同文档 tab 条的老做法）。 */
const MAX_STATIC_TABS = 8;

function TabIndicator({
  tabs,
  selectedKey,
  labelOf,
  onSelect,
  onPressActiveTab,
  compactTouchTarget = false,
  hidden = false,
  toolbarOpen = false,
  toolbarProgressSV,
  pillWidthSV,
  pillOffsetXSV,
  pan,
  dragStyle,
  animStyle,
  styles,
  colors,
}: {
  tabs: CollabTabRef[];
  selectedKey: string;
  labelOf: (tab: CollabTabRef) => string;
  onSelect: (key: string) => void;
  onPressActiveTab?: (tab: CollabTabRef) => void;
  /** CoBrowser 网页模式下收紧触摸热区至居中胶囊+圆点簇本身，释放左右两侧空白区域直透底层 WebView 贴底控件。 */
  compactTouchTarget?: boolean;
  hidden?: boolean;
  toolbarOpen?: boolean;
  toolbarProgressSV?: SharedValue<number>;
  pillWidthSV?: SharedValue<number>;
  pillOffsetXSV?: SharedValue<number>;
  pan: ReturnType<typeof Gesture.Pan>;
  dragStyle: ReturnType<typeof useAnimatedStyle>;
  animStyle: ReturnType<typeof useAnimatedStyle>;
  styles: Styles;
  colors: AppColors;
}) {
  /**
   * 项多到要横滚时**不挂翻页手势**：那时横滑的语义是"滚动圆点条去够远处的项"，跟翻页抢
   * 同一个方向，只能二选一。而项一多，点圆点直达本就比划过去快（点一下 vs 划过 9 页）。
   * 常态（四个模式 + 几篇文档）都挂着。
   */
  const scrollable = tabs.length > MAX_STATIC_TABS;
  const useLiquidGlass = isIosLiquidGlassRuntime();
  const fallbackToolbarProgressSV = useSharedValue(toolbarOpen ? 1 : 0);
  const activeToolbarProgressSV = toolbarProgressSV ?? fallbackToolbarProgressSV;
  const interactive = !hidden && !toolbarOpen;
  const clusterWidthRef = useRef(0);
  const scrollViewportWidthRef = useRef(0);
  const scrollRowXRef = useRef(0);
  const scrollOffsetXRef = useRef(0);
  const activePillLayoutRef = useRef<{ x: number; width: number } | null>(null);
  const syncPillGeometry = useCallback(() => {
    const pillRect = activePillLayoutRef.current;
    if (!pillRect || pillRect.width <= 0) return;
    if (pillWidthSV) {
      pillWidthSV.value = pillRect.width;
    }
    if (pillOffsetXSV) {
      pillOffsetXSV.value = computeCobrowserTabPillOffsetX({
        scrollable,
        pillX: pillRect.x,
        pillWidth: pillRect.width,
        viewportWidth: scrollable ? scrollViewportWidthRef.current : clusterWidthRef.current,
        rowX: scrollable ? scrollRowXRef.current : 0,
        scrollOffsetX: scrollable ? scrollOffsetXRef.current : 0,
      });
    }
  }, [pillWidthSV, pillOffsetXSV, scrollable]);
  useEffect(() => {
    if (!scrollable) {
      scrollOffsetXRef.current = 0;
      scrollRowXRef.current = 0;
    }
    syncPillGeometry();
  }, [scrollable, selectedKey, syncPillGeometry]);
  const handleClusterLayout = useCallback(
    (e: { nativeEvent: { layout: { width: number } } }) => {
      clusterWidthRef.current = e.nativeEvent.layout.width;
      syncPillGeometry();
    },
    [syncPillGeometry],
  );
  const handleScrollViewportLayout = useCallback(
    (e: { nativeEvent: { layout: { width: number } } }) => {
      scrollViewportWidthRef.current = e.nativeEvent.layout.width;
      syncPillGeometry();
    },
    [syncPillGeometry],
  );
  const handleScrollRowLayout = useCallback(
    (e: { nativeEvent: { layout: { x: number } } }) => {
      scrollRowXRef.current = e.nativeEvent.layout.x;
      syncPillGeometry();
    },
    [syncPillGeometry],
  );
  const handleScrollOffsetChange = useCallback(
    (e: { nativeEvent: { contentOffset: { x: number } } }) => {
      const nextX = e?.nativeEvent?.contentOffset?.x;
      if (typeof nextX === 'number' && Number.isFinite(nextX)) {
        scrollOffsetXRef.current = nextX;
        syncPillGeometry();
      }
    },
    [syncPillGeometry],
  );
  const handleActivePillLayout = useCallback(
    (e: { nativeEvent: { layout: { x: number; width: number } } }) => {
      activePillLayoutRef.current = {
        x: e.nativeEvent.layout.x,
        width: e.nativeEvent.layout.width,
      };
      syncPillGeometry();
    },
    [syncPillGeometry],
  );
  const [pillMorphReadyKey, setPillMorphReadyKey] = useState<string>(selectedKey);
  useEffect(() => {
    if (pillMorphReadyKey === selectedKey) return;
    // 切换标签页首帧先以原始 scale:1/opacity:1 提交新挂载的 CrossPlatformGlassCapsule，
    // 等一帧 rAF 确保 UI 线程已消费 cobrowserToolbarProgressSV=0 复位后再挂载 activePillAnimStyle，
    // 避免展开态切标签时 iOS 26 Liquid Glass 继承旧 tab 的 scale:0.001 导致玻璃材质丢失。
    const rafId = requestAnimationFrame(() => {
      setPillMorphReadyKey(selectedKey);
    });
    return () => cancelAnimationFrame(rafId);
  }, [pillMorphReadyKey, selectedKey]);
  const attachPillMorphStyle = !useLiquidGlass || pillMorphReadyKey === selectedKey;
  /** 活跃 CoBrowser 小胶囊自身交接：p >= 0.015 首帧像素级无感让位给同位置同尺寸的中心玻璃胶囊。
   *  iOS 26+ Liquid Glass 下严禁对玻璃祖先置 opacity: 0，隐藏统一走非奇异 scale: 0.001。 */
  const activePillAnimStyle = useAnimatedStyle(() => {
    if (hidden) {
      return useLiquidGlass
        ? {
            opacity: 1,
            transform: [{ translateY: -10000 }, { scale: 1 }],
          }
        : {
            opacity: 0,
            transform: [{ scale: 0.001 }],
          };
    }
    const t = computeCobrowserTabIndicatorTransition(activeToolbarProgressSV.value, useLiquidGlass);
    return {
      opacity: t.opacity,
      transform: [{ translateY: t.translateY }, { scale: t.scale }],
    };
  }, [useLiquidGlass, hidden]);
  /** 非活跃小圆点（普通 View，非玻璃）：展开前段 0→0.24 柔和淡出微缩，不再 1 帧硬消失。 */
  const dotFadeAnimStyle = useAnimatedStyle(() => {
    if (hidden) {
      return {
        opacity: 0,
        transform: [{ scale: 0.65 }],
      };
    }
    const t = computeCobrowserTabIndicatorTransition(activeToolbarProgressSV.value, useLiquidGlass);
    return {
      opacity: t.dotOpacity,
      transform: [{ scale: t.dotScale }],
    };
  }, [useLiquidGlass, hidden]);
  const tabItems = tabs.map((tab) =>
    tab.key === selectedKey ? (
      tab.mode === 'cobrowser' && tab.id ? (
        <Reanimated.View
          key={`pill:${tab.key}`}
          style={attachPillMorphStyle ? activePillAnimStyle : undefined}
          onLayout={handleActivePillLayout}
        >
          <CrossPlatformGlassCapsule
            glassStyle={styles.pillGlass}
            fallbackStyle={styles.pill}
            cornerRadius={PILL_HEIGHT / 2}
            interactive
            pressScale={1.12}
            fallbackTouchMode="pressable"
            onPress={() => onPressActiveTab?.(tab)}
            hitSlop={HIT_SLOP}
            accessible
            accessibilityRole="button"
            accessibilityLabel={labelOf(tab)}
            accessibilityHint="点击展开底部浏览器工具栏"
            testID={`collab-tab-pill-${tab.key}`}
          >
            <Ionicons name={MODE_ICON[tab.mode]} size={14} color={colors.textPrimary} />
            <Text numberOfLines={1} style={styles.pillText}>
              {labelOf(tab)}
            </Text>
          </CrossPlatformGlassCapsule>
        </Reanimated.View>
      ) : (
        <View key={tab.key} style={styles.pill} testID={`collab-tab-pill-${tab.key}`}>
          <Ionicons name={MODE_ICON[tab.mode]} size={14} color={colors.textPrimary} />
          <Text numberOfLines={1} style={styles.pillText}>
            {labelOf(tab)}
          </Text>
        </View>
      )
    ) : (
      <Reanimated.View key={`dot:${tab.key}`} style={compactTouchTarget ? dotFadeAnimStyle : undefined}>
        <TouchableOpacity
          onPress={() => onSelect(tab.key)}
          activeOpacity={0.6}
          hitSlop={HIT_SLOP}
          style={styles.dotHit}
          testID={`collab-tab-dot-${tab.key}`}
        >
          <View style={[styles.dot, compactTouchTarget && styles.dotCompact]} />
        </TouchableOpacity>
      </Reanimated.View>
    ),
  );

  // CoBrowser 网页模式：外层全宽容器保持 box-none，仅居中胶囊+圆点簇接收点击与横滑翻页，
  // 两侧空白完全穿透至底层 WebView，令网站贴底输入框/左右按钮直接可点。
  if (compactTouchTarget) {
    return (
      <Reanimated.View
        style={[
          styles.tabStripWrap,
          styles.tabStripWrapCompact,
          animStyle,
          !useLiquidGlass && hidden && styles.tabStripHidden,
        ]}
        pointerEvents={interactive ? 'box-none' : 'none'}
        accessibilityElementsHidden={!interactive}
        importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'}
        testID="collab-tab-indicator"
      >
        {scrollable ? (
          <ScrollView
            horizontal
            scrollEnabled={interactive}
            pointerEvents={interactive ? 'auto' : 'none'}
            showsHorizontalScrollIndicator={false}
            onLayout={handleScrollViewportLayout}
            onScroll={handleScrollOffsetChange}
            onScrollEndDrag={handleScrollOffsetChange}
            onMomentumScrollEnd={handleScrollOffsetChange}
            scrollEventThrottle={16}
            style={styles.tabStripCompactScroll}
            contentContainerStyle={styles.tabStripCompactScrollContent}
            testID="collab-tab-indicator-cluster"
          >
            <Reanimated.View
              style={[styles.tabStripRow, dragStyle]}
              onLayout={handleScrollRowLayout}
              testID="collab-tab-indicator-scroll-row"
            >
              {tabItems}
            </Reanimated.View>
          </ScrollView>
        ) : (
          <GestureDetector gesture={pan}>
            <Reanimated.View
              style={[styles.tabStripRow, styles.tabStripCompactCluster, dragStyle]}
              onLayout={handleClusterLayout}
              pointerEvents={interactive ? 'auto' : 'none'}
              testID="collab-tab-indicator-cluster"
            >
              {tabItems}
            </Reanimated.View>
          </GestureDetector>
        )}
      </Reanimated.View>
    );
  }

  const body = (
    /* 外层只负责跟着 sheet 平移（transform 走 UI 线程，比逐帧改 top 省一次布局），
       触摸交给里面那条同尺寸的 strip；地址编辑聚焦态下临时隐藏并关闭触摸，避免窄视口遮挡输入框。 */
    <Reanimated.View
      style={[styles.tabStripWrap, animStyle, hidden && styles.tabStripHidden]}
      pointerEvents={hidden ? 'none' : 'box-none'}
      testID="collab-tab-indicator"
    >
      <ScrollView
        horizontal
        scrollEnabled={scrollable && !hidden}
        /* 整条带子收触摸：它**就是**走马灯的拖拽条，胶囊两侧的空白也得能划。它只有 44pt
           高、又浮在 sheet 顶沿上方，挡掉的那一条画布可以接受。 */
        pointerEvents={hidden ? 'none' : 'auto'}
        showsHorizontalScrollIndicator={false}
        style={styles.tabStrip}
        contentContainerStyle={styles.tabStripContent}
      >
        {/* 拖拽中整行跟着内容同向微移（见 indicatorDragStyle）。 */}
        <Reanimated.View style={[styles.tabStripRow, dragStyle]}>{tabItems}</Reanimated.View>
      </ScrollView>
    </Reanimated.View>
  );
  if (scrollable) return body;
  return <GestureDetector gesture={pan}>{body}</GestureDetector>;
}

/* ──────────────────────── CoPlanner：任务树只读大纲 ──────────────────────── */

function CoplannerPage({
  projectId,
  topInset,
  bottomInset,
  styles,
  colors,
}: {
  projectId: string;
  topInset: number;
  bottomInset: number;
  styles: Styles;
  colors: AppColors;
}) {
  const { getAuth } = useTask();
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 请求代数：快速切项目时，旧请求晚到不许盖掉新项目的结果。 */
  const loadGenRef = useRef(0);
  const load = useCallback(async () => {
    const auth = getAuth();
    if (!projectId) return;
    const gen = ++loadGenRef.current;
    setLoading(true);
    setError(null);
    try {
      /* onlyMine:false：任务树要连别人的节点一起拿，否则父子链断开、缩进全乱（同 ProjectScreen）。 */
      const list = await fetchTasks(auth, { projectId, onlyMine: false });
      if (gen !== loadGenRef.current) return;
      setTasks(list.filter((t) => t.project_id === projectId));
    } catch (e) {
      if (gen !== loadGenRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === loadGenRef.current) setLoading(false);
    }
  }, [getAuth, projectId]);

  useEffect(() => {
    setTasks([]);
    void load();
  }, [load]);

  /* 加载 / 出错 / 空项目这三种态自己画（TaskFlowChartView 只管有任务时的图）。 */
  if (loading && tasks.length === 0) {
    return (
      <View style={[styles.coplannerCenter, { paddingTop: topInset, paddingBottom: bottomInset }]}>
        <ActivityIndicator color={colors.textMuted} />
      </View>
    );
  }
  if (error) {
    return (
      <View style={[styles.coplannerCenter, { paddingTop: topInset, paddingBottom: bottomInset }]}>
        <TouchableOpacity onPress={() => void load()} activeOpacity={0.7}>
          <Text style={styles.errorText}>{error}（点这里重试）</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (tasks.length === 0) {
    return (
      <View style={[styles.coplannerCenter, { paddingTop: topInset, paddingBottom: bottomInset }]}>
        <Text style={styles.emptyHint}>这个项目还没有任务</Text>
      </View>
    );
  }
  /**
   * 流程图直接复用项目页那套 TaskFlowChartView —— 它的入参就是 `tasks: TaskItem[]`，
   * 跟这里已经在拉的数据完全同形，不需要中间层。
   *
   * 画布的拖拽是 full-range 的（不把横向让给翻页器）：停在这一页时翻页器的横滑是关着的
   * （carouselSwipeOnPager），翻页只在底部指示器上，主画面这幅没有竞争者。
   * bottomInset：底下压着聊天 sheet，减掉之后"缩到全图并居中"才居中在真正看得见的那块里。
   * key={projectId}：换项目时整块重建，别让上一张图的缩放/平移残留过来。
   */
  return (
    <TaskFlowChartView
      key={projectId}
      tasks={tasks}
      topInset={topInset}
      bottomInset={bottomInset}
      /* 按项目缓存视口：切回来停在上次离开的缩放/平移上。
         **key 带 `ws:` 前缀**跟项目页分开 —— 两个界面可能同时挂着同一个项目的图，
         而可视区尺寸差很多（这里是被 header/sheet 夹出来的一条带，项目页是整屏）。
         共用一个 key 会互相覆盖，恢复出来的视口是给另一块画布算的。 */
      viewportCacheKey={`ws:${projectId}`}
      /* 底色跟工作区同层（collabWorkspaceLayer 也是 drawerBackground），
         否则流程图会是一块突兀的白板压在暗一档的工作区上。 */
      backgroundColor={colors.drawerBackground}
    />
  );
}

/* ───────────────────────────── 共用 ───────────────────────────── */

/** 内容显示暂不支持的 mode（cocoder / cobrowser）那一页。 */
function PlaceholderPage({
  icon,
  title,
  hint,
  topInset,
  bottomInset,
  styles,
  colors,
}: {
  icon: IoniconName;
  title: string;
  hint: string;
  topInset: number;
  bottomInset: number;
  styles: Styles;
  colors: AppColors;
}) {
  return (
    <View style={[styles.centered, { paddingTop: topInset, paddingBottom: bottomInset }]}>
      <Ionicons name={icon} size={44} color={colors.placeholder} style={styles.emptyIcon} />
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyHint}>{hint}</Text>
    </View>
  );
}

const PILL_HEIGHT = COBROWSER_TAB_PILL_HEIGHT;
/** strip 比胶囊高一圈：阴影要有地方落 —— ScrollView 会把超出自己边界的那部分裁掉。 */
const INDICATOR_STRIP_HEIGHT = COBROWSER_INDICATOR_STRIP_HEIGHT;
/** 胶囊底沿与 sheet 顶沿之间留的空。 */
const INDICATOR_SHEET_GAP = COBROWSER_INDICATOR_SHEET_GAP;
/** 整条走马灯从 sheet 顶沿往上占掉的高度：居中类内容要让开这一段。 */
const INDICATOR_RESERVE = COBROWSER_INDICATOR_RESERVE;
/** 越过两端还能拖多少：只跟三成，松手弹回。 */
const TRACK_OVERDRAG = 0.3;
/** 超过这个横向速度（pt/s）算「甩」：位移没够也朝那个方向进一页。 */
const TRACK_FLING_V = 450;
/** 吸附用的弹簧。偏硬、不回弹 —— 翻页要利落，不要晃两下。 */
const TRACK_SPRING = { damping: 22, stiffness: 220, mass: 0.7, overshootClamping: true } as const;
/** 拖拽中指示器行跟着内容同向平移的最大量。 */
const INDICATOR_DRAG_SHIFT = 14;
/**
 * 底部渐变遮罩：从 sheet 顶沿往上这么高，**下沿到 sheet 顶沿为止，一 pt 都不许往下探**。
 *
 * 血的教训（真机截图逐像素量出来的）：早先给它多铺了 8pt「兜亚像素缝」，结果那 8pt 实色
 * 正好糊在 sheet 顶上 —— 量出来 sheet body 顶沿在 435.3pt（按把手指示条倒推），可白面
 * 直到 443.3pt 才开始，中间 **正好 8.0pt** 是纯工作区底色、连 sheet 自己的投影都没有，
 * 说明这条带子是压在 sheet **之上**画的。表现就是圆角弧往上拐到一半被一条横线切掉。
 * 工作区层里任何不透明的东西都不准越过 sheet 顶沿。
 */
const WORKSPACE_FADE_HEIGHT = COBROWSER_WORKSPACE_FADE_HEIGHT;
/**
 * 渐变带下沿再往 sheet 背后探这么多，**专门堵 sheet 顶沿两侧的圆角缺口**。
 *
 * 起因：流程图画布改成铺满整个工作区后，内容会一直画到 sheet 顶沿之下。sheet 的面是
 * 圆角矩形，左右上角那两片"缺口"里没有面 —— 于是画布上的文字直接从缺口透出来
 * （真机截图右下角那处）。中间被走马灯/渐变盖住的部分没事，坏的就是这两小片。
 *
 * 32 是 sheet 的圆角半径（collabSheetBackground borderTopLeftRadius），取 40 留点余量。
 *
 * 【为什么这次可以越过 sheet 顶沿，而上面那条注释说"一 pt 都不许"】那条教训成立于
 * collabWorkspaceLayer **还没有** zIndex:-1 的年代 —— 当时这层不透明的东西会画到 sheet
 * 之上，把圆角弧和投影一起切掉。zIndex:-1 之后本层被显式压到最底，越过去的部分**在 sheet
 * 背后**：sheet 有面的地方它被完全遮住（连投影都不受影响），只有缺口处露出来 ——
 * 那正是我们要它露的地方。
 * 溶解时它跟着工作区内容一起淡出（同在 collabWorkspaceInner 里），不会在 sheet 化掉之后
 * 留一条横带。
 */
const WORKSPACE_FADE_OVERHANG = 40;
/** 胶囊上沿在渐变带里的位置。**到这儿必须已经洗成实色** —— 第一版这里才 0.5 alpha，
 *  正文就从胶囊背后透出来跟标签糊成一团。 */
const FADE_SOLID_AT = (WORKSPACE_FADE_HEIGHT - INDICATOR_SHEET_GAP - PILL_HEIGHT) / WORKSPACE_FADE_HEIGHT;
/** 四档位置：0 全透明 → 中途 → 胶囊上沿处实色 → 带底（= sheet 顶沿）实色。 */
const FADE_LOCATIONS = [0, FADE_SOLID_AT * 0.55, FADE_SOLID_AT, 1];
/** CoBrowser 网页模式轻度渐进羽化节点：保留底部控件清晰可见，仅在最底 20pt 柔和过渡至抽屉上沿。 */
const COBROWSER_FADE_LOCATIONS = [0, 0.42, 0.78, 1];
const HIT_SLOP = { top: 8, bottom: 10, left: 6, right: 6 };

function createStyles(c: AppColors) {
  return StyleSheet.create({
    body: { flex: 1 },
    /** 翻页轨道的窗口：**必须裁剪**，否则左右邻页会画到工作区外面去。 */
    pager: { flex: 1, overflow: 'hidden' },
    /** 轨道本体：一行横排，总宽 = 页宽 × 页数（宽度按 pageWidth 现算，走内联样式）。 */
    track: { flexDirection: 'row', height: '100%' },
    /** 单页：宽度按 pageWidth 现算，这里只固定高度 —— 给 flex:1 会让几页去平分轨道宽。 */
    page: { height: '100%' },
    /** 「乐观展开但数据没到」那一屏：转圈居中在 header 下沿与 sheet 上沿之间，
     *  padding 跟占位页取同一套 inset，数据到了换成走马灯时视觉重心不跳。 */
    pendingWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    /** 底部渐变遮罩：同样贴原点 + translateY 跟随 sheet；在正文之上、指示器之下。 */
    bottomFade: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: WORKSPACE_FADE_HEIGHT,
      zIndex: 4,
    },
    /** 圆角缺口的堵头：跟渐变带同一个 transform，接在它下沿之后（top = 带高），
     *  所以恰好从 sheet 顶沿开始往下铺。默认实色为工作区底色，渲染时按当前模式对齐 bottomFade 末档色。 */
    bottomFadeOverhang: {
      position: 'absolute',
      top: WORKSPACE_FADE_HEIGHT,
      left: 0,
      right: 0,
      height: WORKSPACE_FADE_OVERHANG,
      backgroundColor: c.drawerBackground,
      zIndex: 4,
    },
    /** 走马灯指示器的定位壳：贴在页面坐标原点，靠 translateY 跟着 sheet 顶沿走。 */
    tabStripWrap: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      height: INDICATOR_STRIP_HEIGHT,
      zIndex: 5,
    },
    tabStripWrapCompact: {
      alignItems: 'center',
      justifyContent: 'center',
    },
    tabStripHidden: {
      opacity: 0,
    },
    /** 浮在正文之上，不占正文的位（正文只给 header 让位）。 */
    tabStrip: { flex: 1 },
    tabStripContent: {
      flexGrow: 1,
      paddingHorizontal: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** CoBrowser 紧凑触摸簇：仅包裹居中胶囊与圆点本身，两侧留白直透底层网页。 */
    tabStripCompactCluster: {
      alignSelf: 'center',
      paddingHorizontal: 8,
      paddingVertical: 6,
    },
    tabStripCompactScroll: {
      flexGrow: 0,
      maxWidth: '100%',
    },
    tabStripCompactScrollContent: {
      paddingHorizontal: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    /** 胶囊 + 圆点那一行。单独一层是为了让它整体跟着拖拽微移（indicatorDragStyle）；
     *  横排与间距原本在 contentContainerStyle 上，一并挪过来。 */
    tabStripRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    /** 当前页：展开成带图标的名字胶囊（Android / iOS<26 视觉等效样式，对齐顶栏胶囊与搜索框阴影层次）。 */
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: PILL_HEIGHT,
      paddingHorizontal: 12,
      borderRadius: PILL_HEIGHT / 2,
      maxWidth: 180,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      ...shadowCircleButtonThemed(c),
    },
    /** iOS 26+ CoBrowser 网站胶囊：BouncyGlassCard 宿主布局（无背景色/圆角/overflow，原生 Liquid Glass 负责材质与交互放大）。 */
    pillGlass: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: PILL_HEIGHT,
      paddingHorizontal: 12,
      maxWidth: 180,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.1,
      shadowRadius: 8,
    },
    pillText: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: c.textPrimary },
    /** 其余页：收成小圆点，点一下直达（触区放到胶囊同高，免得难点）。 */
    dotHit: { height: PILL_HEIGHT, justifyContent: 'center', paddingHorizontal: 3 },
    /** 小圆点同样浮在正文上：给一层 thumb 级的小阴影，压在文字行上也分得清。 */
    dot: {
      width: 7,
      height: 7,
      borderRadius: 4,
      backgroundColor: c.placeholder,
      ...shadowToggleThumb,
    },
    /** CoBrowser 轻羽化渐变下给未选小圆点加 1px 浅边环，避免落入深色/高饱和网页背景时辨识度下降。 */
    dotCompact: {
      width: 9,
      height: 9,
      borderRadius: 4.5,
      borderWidth: 1,
      borderColor: c.surface,
    },
    errorText: { fontSize: 13, color: c.placeholder, marginVertical: 12 },
    /** coplanner 的 loading / 出错 / 空项目三态：居中在 header 与 sheet 之间那块。 */
    coplannerCenter: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
    },
    centered: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32 },
    emptyIcon: { marginBottom: 12, opacity: 0.5 },
    emptyTitle: { fontSize: 15, fontWeight: '600', color: c.textMuted, marginBottom: 6 },
    emptyHint: { fontSize: 13, color: c.placeholder },
  });
}
