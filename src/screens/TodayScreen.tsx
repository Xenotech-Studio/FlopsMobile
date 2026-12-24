/**
 * TodayScreen —— 抽屉里「今天」条目对应的顶层页。
 *
 * 整体一个滚动容器，自上而下：
 *  1. 顶部 header：左 = 汉堡按钮（开抽屉）、中 = 今日日期/任务数、右 = 跨项目日历按钮
 *  2. 「今日 tasks」段头 + filter 按钮（右）+ 任务列表（拖拽排序，沿用 TasksHomeScreen 的状态/AsyncStorage key）
 *  3. 「对话」段头 + 历史对话列表（沿用 ConversationListScreen 的拉取、SSE running/unread 指示、长按删除）
 *  4. 底部 sticky 搜索框（本机标题和 ID 搜索）
 *
 * 注意：
 *  - 旧 TasksHomeScreen 内的「左缘右滑开 ProjectList」手势 + 「项目入口圆钮」**移除**，由抽屉接管。
 *  - 旧 TasksHomeScreen 内底部的 calendar/end-today/FAB 行 **移除**：日历搬到顶部、新建任务走抽屉底栏的 + 按钮。
 *    （结束今天按钮仍保留在 task 段尾作为一个 inline 按钮，避免破坏现有"今日结束"功能。）
 *  - DraggableFlatList 作为外层滚动容器；conv 段渲染在 ListFooterComponent 里。
 *  - 项目名仍然显示（沿用 showProjectName 偏好）。
 */
import { useConversationArchiveState, useSearchIndex } from '../context/ConversationContext';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  findNodeHandle,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { KeyboardAvoidingView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import DraggableFlatList from 'react-native-draggable-flatlist';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Animated, {
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useAnimatedScrollHandler,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  runOnUI,
  ReduceMotion,
  FadeIn,
  FadeOut,
} from 'react-native-reanimated';
import { useTask } from '../context/TaskContext';
import { PRESS_SPRING_CONFIG } from '../constants/animation';
import { useConversationSearch } from '../hooks/useConversationSearch';
import { useResponsive } from '../hooks/useResponsive';
import { useSearchKeyboardTransition } from '../hooks/useSearchKeyboardTransition';
import { useSession } from '../context/SessionContext';
import {
  createConversation,
  type ConversationListItem,
} from '../api';
import {
  useConversationActions,
  useConversationsStatus,
  useRowTapGuard,
} from '../context/ConversationContext';
import { useConversationListMenu } from '../hooks/useConversationListMenu';
import type { RootStackParamList } from '../navigation/types';
import type { TaskItem, Project } from '../taskApi';
import { TaskRow } from '../components/TaskRow';
import { TaskFilterSheet, type StatusLevel } from '../components/TaskFilterSheet';
import { ProjectSelectSheet } from '../components/ProjectSelectSheet';
import {
  CreateTaskRegionSheet,
  type CreateRegionChoice,
} from '../components/CreateTaskRegionSheet';
import {
  displayTitleForDumpParent,
  listUnorderedDumpParentsForProject,
} from '../utils/taskChoreRegion';
import { filterTasksByStatusLevel } from '../utils/taskFilters';
import {
  computeCenteredTitleBalancePadding,
  isInlineFilterOutOfView,
} from '../utils/inlineFilterVisibility';
import { BlurHeaderBackground, BlurFooterBackground } from '../components/BlurHeaderBackground';
import { PullToRefreshRing } from '../components/PullToRefreshRing';
import { ConversationDeleteModal } from '../components/ConversationDeleteModal';
import { ConversationRenameModal } from '../components/ConversationRenameModal';
import {
  ConversationSwipeProvider,
  useConversationSwipeController,
} from '../components/SwipeableConversationRow';
import {
  PIN_LIST_FILTER_LABELS,
  selectPinnedConversations,
} from '../components/conversationMenuHelpers';
import {
  NormalConversationMenuRow,
  PinnedConversationMenuHost,
  PinnedConversationsSection,
  usePinnedConversationsController,
  type PinnedConversationItemData,
} from '../components/PinnedConversationsSection';
import { HamburgerButton } from './shell/HamburgerButton';
import {
  AnimatedCircleButton,
  IS_IOS_LIQUID_GLASS,
  type AnimatedCircleButtonMenuAction,
} from '../components/AnimatedCircleButton';
import { MenuView } from '@react-native-menu/menu';
import { Fab } from '../components/Fab';
import { MenuDismissBackdrop, useNativeMenuBackdrop } from '../components/NativeMenuBackdrop';
import { ListEmptyState } from '../components/ListEmptyState';
import { ConversationListSkeleton, TaskListSkeleton } from '../components/Skeleton';
import { IOSStyleSwitch } from '../components/IOSStyleSwitch';
import { NativeTabBar } from '../components/NativeTabBar';
import { ProjectStyleTabButton } from '../components/ProjectStyleTabButton';
import { getProjectTabBarColors } from '../theme/projectTabBarColors';
import { setTtsDeviceEnabled, useTtsDeviceEnabled } from '../audio/ttsRealtime';
import { confirmEnableBroadcastMode } from '../audio/confirmEnableBroadcastMode';
import { AnimatedBouncyGlassCard, BouncyGlassCard } from '../components/BouncyGlassCard';
import {
  HEADER_CAPSULE_REVEAL_IN_MS,
  HEADER_CAPSULE_REVEAL_OUT_MS,
  computeCapsuleSlotOpacity,
  computeCapsuleSlotWidth,
  computeTwoStateCapsuleWidth,
} from '../utils/headerCapsuleReveal';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowCircleButtonThemed, shadowMenu, shadowSoft } from '../theme/shadows';
import {
  HEADER_CAPSULE_ICON_PRESS_OPACITY,
  HEADER_CIRCLE_BTN_SIZE,
  COMPOSER_PILL_SIZE,
  COMPOSER_CARD_RADIUS,
  LIST_PADDING_BOTTOM_WITH_FOOTER,
  bottomInsetTotal,
} from '../theme/layout';
import { isSquareScreen, getScreenCornerRadiusSync, getBottomInsetSync } from '../utils/screenInfo';
import {
  TASK_FONT_SIZE_SMALL,
  TASK_FONT_SIZE_TITLE,
  TASK_FONT_SIZE_BODY,
} from '../theme/typography';
import { useTimeZone } from '../context/TimeZoneContext';
import { civilDateParts, formatUserInstant, userInstantParts } from '../utils/userTime';

type Nav = NativeStackNavigationProp<RootStackParamList>;
const PULL_RING_THRESHOLD = 120;
const MIN_REFRESH_DURATION_MS = 1000;
const SEARCH_PROGRESS_REVEAL_MS = 180;
/** 今日页列表在 headerHeight 之下的默认顶部留白（任务/骨架/空态保持不变）。 */
const TODAY_LIST_TOP_GAP = 8;
/** 今日页「Pin 的对话」段头在 headerHeight 之下的收紧顶部留白：
 *  原总空隙（顶栏圆钮底 → 段头文字/筛选图标视觉顶）= 12(topBar paddingBottom) + 8(list) + 8(headerWrap) + 8(sectionRow marginTop) + 10(filterBtn padding) = 46pt；
 *  此处收紧为 12 + 6 + 0 + 0 + 10 = 28pt（约原空隙的 60%），不缩顶部安全区、不与顶栏渐变重叠。 */
const TODAY_PIN_HEADER_TOP_GAP = 6;
const HEADER_CAPSULE_FILTER_SLOT_WIDTH = HEADER_CIRCLE_BTN_SIZE + StyleSheet.hairlineWidth;
const HEADER_CAPSULE_WIDTH = HEADER_CIRCLE_BTN_SIZE * 2 + StyleSheet.hairlineWidth;
const TodayAnimatedGlassCard =
  AnimatedBouncyGlassCard ??
  (typeof Animated.createAnimatedComponent === 'function'
    ? Animated.createAnimatedComponent(BouncyGlassCard)
    : BouncyGlassCard);
const EMPTY_TASK_ROWS: TaskItem[] = [];
const EMPTY_CONVERSATION_ROWS: ConversationListItem[] = [];
const STATUS_KEY = 'statusLevel_todayTasks';
const SHOW_TIME_KEY = 'showTimeLabels_todayTasks';
const SHOW_PROJECT_KEY = 'showProjectName_todayTasks';

const TODAY_TABS = [
  { key: 'conversations', title: '对话', sfSymbol: 'bubble.left.and.bubble.right', icon: 'chatbubbles-outline' },
  { key: 'tasks', title: '任务', sfSymbol: 'list.bullet', icon: 'list' },
] as const;
type TodayTab = typeof TODAY_TABS[number]['key'];
const TODAY_BOTTOM_TABS = [
  ...TODAY_TABS,
  { key: 'search', title: '搜索', sfSymbol: 'magnifyingglass', icon: 'search-outline' },
] as const;
type TodayBottomTab = typeof TODAY_BOTTOM_TABS[number]['key'];
const CREATE_MENU_ACTIONS = [
  { id: 'newChat', title: '新建对话', icon: 'chatbubble-outline' },
  { id: 'newTask', title: '新建任务', icon: 'checkbox-outline' },
] as const;
const TAB_COLLAPSE_SPRING = { damping: 24, stiffness: 320, mass: 0.9 } as const;
const TAB_EXPAND_SPRING = { damping: 22, stiffness: 300, mass: 0.9 } as const;
const NATIVE_TABS_EXPANDED_MAX_WIDTH = 280;
const NATIVE_TABS_COLLAPSED_WIDTH = 128;
const FALLBACK_TABS_EXPANDED_MAX_WIDTH = 250;
const FALLBACK_TABS_PADDING_H = 4;
const FALLBACK_TAB_COLLAPSE_DURATION_MS = 220;
const ANDROID_TAB_SWITCH_DURATION_MS = 160;

function formatTodayDate(dayToken: Date, timeZone: string): string {
  const day = civilDateParts(dayToken);
  const now = userInstantParts(new Date(), timeZone);
  if (!day || !now) return '';
  return `${day.month}月${day.day}日 ${String(now.hour).padStart(2, '0')}:${String(now.minute).padStart(2, '0')}`;
}

function formatTime(isoString: string, timeZone: string): string {
  return formatUserInstant(isoString, timeZone, {
    year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }) || isoString;
}

/** 渲染条目类型：DraggableFlatList 主区只渲染 task；conv 在 footer 里. */
type ListRow = TaskItem;

export function TodayScreen() {
  const navigation = useNavigation<Nav>();
  const insets = useSafeAreaInsets();
  /* 底部 inset：safe-area-context 首帧上报 0（安卓 edge-to-edge 已知），会让底部避让"先贴底后上移"。
   * 安卓用 native 同步值兜首帧（render 时窗口已就绪，可靠）；keyed on insets.bottom 重读以跟随导航
   * 模式切换 / 转屏。iOS getBottomInsetSync 返回 null → 用 safe-area（配 initialWindowMetrics）。
   * 下面所有底部间距 / SafeAreaView 下 padding 都用它，而不是直接用 insets.bottom。 */
  const bottomInset = useMemo(() => {
    const sync = getBottomInsetSync();
    return Math.max(sync ?? 0, insets.bottom);
  }, [insets.bottom]);
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { session } = useSession();
  const { timeZone } = useTimeZone();
  const {
    todayDate,
    todayTasks,
    tasks,
    projects,
    isLoadingTasks,
    tasksEverLoaded,
    errorMessage,
    loadTasks,
    loadProjects,
    toggleTaskCompletion,
    shouldShowEndTodayButton,
    endToday,
    clearError,
    isAheadOfToday,
    cancelAheadOfToday,
  } = useTask();

  /* ---------- task 段：filter / 拖拽顺序 ---------- */
  const [todayTab, setTodayTab] = useState<TodayTab>('conversations');
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [createMenuCollapsed, setCreateMenuCollapsed] = useState(false);
  const ttsAutoplay = useTtsDeviceEnabled();
  const tabBarColors = useMemo(() => getProjectTabBarColors(isDark, colors), [isDark, colors]);
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      if (p.name) map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const [filterVisible, setFilterVisible] = useState(false);
  const [statusLevel, setStatusLevel] = useState<StatusLevel>(3);
  const [showTimeLabels, setShowTimeLabels] = useState(false);
  const [showProjectName, setShowProjectName] = useState(true);

  const allDoingTodayCount = useMemo(
    () => todayTasks.filter(task => task.doing === true && !task.done).length,
    [todayTasks]
  );

  const filteredTodayTasks = useMemo(
    () => filterTasksByStatusLevel(todayTasks, statusLevel).filter(task => task.doing === true && !task.done),
    [todayTasks, statusLevel]
  );

  const [localTaskOrder, setLocalTaskOrder] = useState<TaskItem[]>(filteredTodayTasks);
  useEffect(() => {
    setLocalTaskOrder(filteredTodayTasks);
  }, [filteredTodayTasks]);

  useEffect(() => {
    (async () => {
      try {
        const [s, t, p] = await Promise.all([
          AsyncStorage.getItem(STATUS_KEY),
          AsyncStorage.getItem(SHOW_TIME_KEY),
          AsyncStorage.getItem(SHOW_PROJECT_KEY),
        ]);
        if (s != null) {
          const v = parseInt(s, 10);
          if (v >= 0 && v <= 3) setStatusLevel(v as StatusLevel);
        }
        if (t != null) setShowTimeLabels(t === 'true');
        if (p != null) setShowProjectName(p === 'true');
      } catch {
        /* ignore */
      }
    })();
  }, []);
  useEffect(() => {
    AsyncStorage.setItem(STATUS_KEY, String(statusLevel));
  }, [statusLevel]);
  useEffect(() => {
    AsyncStorage.setItem(SHOW_TIME_KEY, String(showTimeLabels));
  }, [showTimeLabels]);
  useEffect(() => {
    AsyncStorage.setItem(SHOW_PROJECT_KEY, String(showProjectName));
  }, [showProjectName]);

  /* ---------- 对话段（数据源为全局 ConversationContext）---------- */
  const { archivedIds } = useConversationArchiveState();
  const searchAccount = session?.user_id;
  const [searchInput, setSearchInput] = useState({ account: searchAccount, text: '' });
  if (searchInput.account !== searchAccount) {
    setSearchInput({ account: searchAccount, text: '' });
  }
  const searchQuery = searchInput.account === searchAccount ? searchInput.text : '';
  const setSearchQuery = useCallback((text: string) => setSearchInput({ account: searchAccount, text }), [searchAccount]);
  const [searchPhase, setSearchPhase] = useState<'closed' | 'open' | 'closing'>('closed');
  const [searchReady, setSearchReady] = useState(false);
  const [searchPresentationReady, setSearchPresentationReady] = useState(false);
  const [nativeSearchSelected, setNativeSearchSelected] = useState(false);
  const searchActive = searchPhase !== 'closed';
  const searchClosing = searchPhase === 'closing';
  const searchActiveRef = useRef(false);
  const searchCommittedRef = useRef(false);
  const searchReadyRef = useRef(false);
  const cancelRequested = useRef(false);
  const searchInputRef = useRef<TextInput>(null);
  const searchInputTarget = useSharedValue(0);
  const openSearchFromNativeRef = useRef<() => void>(() => {});
  const commitSearchOpenRef = useRef<() => void>(() => {});
  const handleNativeAutoOpen = useCallback(() => {
    openSearchFromNativeRef.current();
  }, []);
  const handleSearchOpenStart = useCallback(() => {
    commitSearchOpenRef.current();
  }, []);
  const reduceMotion = useReducedMotion();
  const bottomSearchPress = useSharedValue(0);
  const bottomSearchLaunch = useSharedValue(0);
  const finishSearchOpen = useCallback(() => {
    bottomSearchPress.value = 0;
    if (!cancelRequested.current) {
      commitSearchOpenRef.current();
      searchReadyRef.current = true;
      setSearchReady(true);
    }
  }, [bottomSearchPress]);
  const finishSearchClose = useCallback(() => {
    searchActiveRef.current = false;
    searchCommittedRef.current = false;
    searchReadyRef.current = false;
    bottomSearchPress.value = 0;
    bottomSearchLaunch.value = 0;
    setNativeSearchSelected(false);
    setSearchQuery('');
    setSearchPhase('closed');
  }, [bottomSearchLaunch, bottomSearchPress, setSearchQuery]);
  const { progress: searchTransitionProgress, keyboardProgress, request: requestSearchTransition } =
    useSearchKeyboardTransition(finishSearchOpen, finishSearchClose, {
      inputTarget: searchInputTarget,
      onAutoOpen: handleNativeAutoOpen,
      onOpenStart: handleSearchOpenStart,
    });
  const bottomSearchPressStyle = useAnimatedStyle(() => ({
    opacity: bottomSearchPress.value,
    transform: [{ scale: reduceMotion ? 1 : 0.92 + 0.08 * bottomSearchPress.value }],
  }));
  const onBottomSearchPressIn = useCallback(() => {
    bottomSearchPress.value = reduceMotion ? 1 : withTiming(1, { duration: 60 });
  }, [bottomSearchPress, reduceMotion]);
  const onBottomSearchPressOut = useCallback(() => {
    bottomSearchPress.value = reduceMotion ? 0 : withTiming(0, { duration: 140 });
  }, [bottomSearchPress, reduceMotion]);
  const searchContentTransition = useAnimatedStyle(() => ({
    opacity: searchTransitionProgress.value,
  }));
  const businessContentTransition = useAnimatedStyle(() => ({
    opacity: 1 - searchTransitionProgress.value,
  }));
  const bottomTabsTransition = useAnimatedStyle(() => {
    const p = searchTransitionProgress.value;
    const launch = bottomSearchLaunch.value;
    const exitScale = interpolate(p, [0, 0.55], [1, 0], 'clamp');
    return {
      transform: [
        { translateY: Math.max(2.5 * launch, 8 * p) },
        { scale: exitScale * (1 - 0.08 * launch) },
      ],
    };
  });
  const showTaskPanel = todayTab === 'tasks';
  const showPinPanel = todayTab === 'conversations';
  const activeNativeTabItems = useMemo(
    () => TODAY_TABS.filter((item) => item.key === todayTab),
    [todayTab],
  );
  const tabCollapse = useSharedValue(0);
  const androidTabProgress = useSharedValue(0);
  const createMenuShow = useSharedValue(0);
  const headerMenuShow = useSharedValue(0);
  const setTabCollapsedAnimated = useCallback(
    (collapsed: boolean) => {
      cancelAnimation(tabCollapse);
      if (reduceMotion) {
        tabCollapse.value = collapsed ? 1 : 0;
      } else if (IS_IOS_LIQUID_GLASS) {
        tabCollapse.value = withSpring(
          collapsed ? 1 : 0,
          collapsed ? TAB_COLLAPSE_SPRING : TAB_EXPAND_SPRING,
        );
      } else {
        /* Android / 回退路径沿用旧版 HEAD (6627d78) searchCollapsed 的 220ms timing，
         * 避免长尾 spring 连续几十帧触发外层宽度重排。 */
        tabCollapse.value = withTiming(collapsed ? 1 : 0, {
          duration: FALLBACK_TAB_COLLAPSE_DURATION_MS,
        });
      }
    },
    [reduceMotion, tabCollapse],
  );
  const selectTodayTab = useCallback((tab: TodayTab) => {
    const targetProgress = tab === 'tasks' ? 1 : 0;
    cancelAnimation(androidTabProgress);
    androidTabProgress.value = reduceMotion
      ? targetProgress
      : withTiming(targetProgress, { duration: ANDROID_TAB_SWITCH_DURATION_MS });
    setTodayTab((prev) => (prev === tab ? prev : tab));
  }, [androidTabProgress, reduceMotion]);
  const { rows: searchIndexRows, ensureFresh, progress: indexProgress, dirty: indexDirty, error: searchIndexError } = useSearchIndex();
  const search = useConversationSearch(searchIndexRows, searchQuery, archivedIds, session);
  const searchIndexChecked = useRef(false);
  useEffect(() => {
    if (!searchActive || searchClosing) {
      searchIndexChecked.current = false;
      return;
    }
    // Cached search works immediately. Revalidate after the keyboard and pane settle.
    if (!searchReady) return;
    setSearchPresentationReady(true);
    if (indexProgress || (searchIndexChecked.current && (!indexDirty || searchIndexError))) return;
    searchIndexChecked.current = true;
    ensureFresh();
  }, [searchActive, searchClosing, searchReady, indexDirty, indexProgress, searchIndexError, ensureFresh]);
  const searchBusy = indexProgress !== null || search.pending;
  const [showIndexProgress, setShowIndexProgress] = useState(false);
  const indexSyncing = indexProgress !== null;
  useEffect(() => {
    if (!searchPresentationReady || !indexSyncing) {
      setShowIndexProgress(false);
      return;
    }
    // Treat preparing and updating as a single episode, so short refreshes stay quiet.
    const timer = setTimeout(() => setShowIndexProgress(true), SEARCH_PROGRESS_REVEAL_MS);
    return () => clearTimeout(timer);
  }, [searchPresentationReady, indexSyncing]);
  const swipeController = useConversationSwipeController();
  const draggableListRef = useRef<{ setNativeProps?: (props: { scrollEnabled: boolean }) => void } | null>(null);
  const androidPinScrollRef = useRef<ScrollView | null>(null);
  const handlePinDragActiveChange = useCallback((active: boolean) => {
    draggableListRef.current?.setNativeProps?.({ scrollEnabled: !active });
    androidPinScrollRef.current?.setNativeProps?.({ scrollEnabled: !active });
  }, []);
  const [showCollapsedPins, setShowCollapsedPins] = useState(false);
  const [pinFilterMenuOpen, setPinFilterMenuOpen] = useState(false);
  const { refreshConversations } = useConversationActions();
  const { pending: convPending, error: convError } = useConversationsStatus();

  /** 对话行点击：作为二级页 push 出来，返回箭头回到今日页（与抽屉 Recents 的「顶层切换」区分开）。
   *  抑制守卫由 ConversationRow 内部实时自守，这里不再重复判断。 */
  const onConvPress = useCallback(
    (conv: ConversationListItem) => {
      navigation.navigate('Chat', {
        conversationId: conv.id,
        conversationTitle: (conv.title && conv.title.trim()) || '新对话',
      });
    },
    [navigation],
  );
  const formatConvTimeLabel = useCallback(
    (updatedAt?: string) => (updatedAt ? formatTime(updatedAt, timeZone) : null),
    [timeZone],
  );
  const convMenu = useConversationListMenu({
    swipeController,
    onOpenConversation: onConvPress,
    formatTimeLabel: formatConvTimeLabel,
    extraConversations: search.searching ? search.visibleRows : undefined,
  });
  const {
    allPinnedConversations,
    pinIds,
    collapsedPinIds,
    reorderPinnedConversation,
    onMenuItemOpen,
    buildMenuItemData,
    resolveMenuItem,
    deleteConvTarget,
    closeDeleteConvModal,
    confirmDeleteConversation,
    renameTarget,
    renameSubmitting,
    renameError,
    closeRenameConvModal,
    confirmRenameConversation,
  } = convMenu;

  // 切号/登出或无任何 Pin 时恢复默认「正常显示」，不跨账号残留筛选态
  useEffect(() => {
    setShowCollapsedPins(false);
    setPinFilterMenuOpen(false);
  }, [session?.user_id]);
  useEffect(() => {
    if (pinIds.length === 0) {
      setShowCollapsedPins(false);
      setPinFilterMenuOpen(false);
    }
  }, [pinIds.length]);

  const visiblePinnedConversations = useMemo(
    () =>
      selectPinnedConversations(
        allPinnedConversations.filter(c => !archivedIds.has(c.id)),
        collapsedPinIds,
        showCollapsedPins ? 'include_collapsed' : 'normal',
      ),
    [allPinnedConversations, archivedIds, collapsedPinIds, showCollapsedPins],
  );
  const handleReorderPinnedConversation = useCallback(
    (id: string, toVisibleIndex: number) =>
      reorderPinnedConversation(id, toVisibleIndex, { includeCollapsed: showCollapsedPins }),
    [reorderPinnedConversation, showCollapsedPins],
  );

  // The avoider resizes the search area. Keep the retained business list outside
  // it so changing keyboard insets cannot relayout that list on every frame.
  const { height: kbAnimHeight } = useReanimatedKeyboardAnimation();
  const searchWrapExtraBottom = bottomInsetTotal(bottomInset) - bottomInset;
  const searchRestingGap = searchWrapExtraBottom + 2;
  const FADE_BOTTOM_BELOW_KAV = 38;
  const FADE_TOP_ABOVE_KAV = 68;
  const FADE_SOLID_HEIGHT = Math.max(bottomInset, 8);

  /* ---------- 刷新 ---------- */
  const [refreshing, setRefreshing] = useState(false);
  const refreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pullDistanceShared = useSharedValue(0);
  const refreshingShared = useSharedValue(false);

  useEffect(() => {
    refreshingShared.value = refreshing;
  }, [refreshing, refreshingShared]);

  useEffect(
    () => () => {
      if (refreshTimeoutRef.current) clearTimeout(refreshTimeoutRef.current);
    },
    []
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    if (Platform.OS === 'android') {
      Vibration.vibrate(15);
    } else {
      ReactNativeHapticFeedback.trigger('impactHeavy', { enableVibrateFallback: true });
    }
    clearError();
    const startedAt = Date.now();
    try {
      await Promise.all([loadTasks(true), loadProjects(true), refreshConversations({ reset: true })]);
    } finally {
      const elapsed = Date.now() - startedAt;
      const remain = MIN_REFRESH_DURATION_MS - elapsed;
      if (remain > 0) {
        refreshTimeoutRef.current = setTimeout(() => {
          refreshTimeoutRef.current = null;
          setRefreshing(false);
        }, remain);
      } else {
        setRefreshing(false);
      }
    }
  }, [clearError, loadTasks, loadProjects, refreshConversations]);

  /** session 切换 / 挂载首拉 */
  useEffect(() => {
    if (session) {
      loadTasks(true);
      loadProjects(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  const updatePullDistance = runOnUI((pull: number) => {
    'worklet';
    pullDistanceShared.value = pull;
  });

  /** DraggableFlatList 4.0.3 内部会覆盖传给 FlatList 的 onScroll，故 iOS 列表与 Android 任务列表
   *  均走真实支持的 onScrollOffsetChange(offset)；原生 ScrollView（Android Pin）保留 onScroll。 */
  const handleIosScrollOffsetChange = useCallback(
    (offset: number) => {
      const y = Number.isFinite(offset) ? offset : 0;
      iosScrollYRef.current = y;
      syncHeaderFilterVisibilityRef.current();
      if (Platform.OS !== 'ios') return;
      const pull = y <= 0 ? Math.min(-y, 120) : 0;
      updatePullDistance(pull);
    },
    [updatePullDistance],
  );

  const handleAndroidPinScroll = useCallback(
    (e: { nativeEvent: { contentOffset: { y: number } } }) => {
      androidPinScrollYRef.current = e.nativeEvent.contentOffset.y;
      syncHeaderFilterVisibilityRef.current();
    },
    [],
  );

  const handleAndroidTaskScrollOffsetChange = useCallback((offset: number) => {
    androidTaskScrollYRef.current = Number.isFinite(offset) ? offset : 0;
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const handleSearchScroll = useAnimatedScrollHandler(event => {
    pullDistanceShared.value = Math.max(0, Math.min(-event.contentOffset.y, 120));
  });

  /* 行点击守卫（全局 context，恒定引用）：菜单开合上报 + 实时抑制判定。
   *  为什么要它、为什么必须实时读 ref：iOS 原生 UIMenu 在 RN 视图树之外，dismiss 那一下 touch 会
   *  穿透回底层行；JS backdrop 拦不住原生 UIMenu，且 ref 变更不触发 re-render，UIMenu 开→关→穿透
   *  全程无渲染，render 时求值的 suppress 是滞后快照 → 高亮闪一下。ConversationRow 现在在 Pressable
   *  的 onPressIn / onPress 里**实时**调 isRowTapSuppressed() 自守，行点击的抑制不再走这里；
   *  这里只负责：菜单开合上报（setMenuOpen）+ 任务行（TaskRow 无自守）的导航抑制。 */
  const { setMenuOpen, isRowTapSuppressed } = useRowTapGuard();

  const pinController = usePinnedConversationsController({
    sessionKey: session?.user_id ?? null,
    onReorder: handleReorderPinnedConversation,
    onDragActiveChange: handlePinDragActiveChange,
    onMenuOpenChange: setMenuOpen,
    onMenuItemOpen,
    swipeController,
  });

  const nativeMenuBackdrop = useNativeMenuBackdrop({ onOpenChange: setMenuOpen });
  const {
    onNativeMenuOpen,
    onNativeMenuClose,
    consumeNativeMenuAction,
    onBackdropTouchEnd: onNativeMenuBackdropTouchEnd,
  } = nativeMenuBackdrop;

  const openNativeAnchoredMenu = useCallback(() => {
    swipeController.closeOpenRow();
    pinController.dismissMenu();
    onNativeMenuOpen();
  }, [onNativeMenuOpen, pinController, swipeController]);

  const openNativeCreateMenu = useCallback(() => {
    setTabCollapsedAnimated(true);
    setCreateMenuCollapsed(true);
    openNativeAnchoredMenu();
  }, [openNativeAnchoredMenu, setTabCollapsedAnimated]);

  const closeNativeCreateMenu = useCallback(() => {
    setTabCollapsedAnimated(false);
    setCreateMenuCollapsed(false);
    onNativeMenuClose();
  }, [onNativeMenuClose, setTabCollapsedAnimated]);

  const openHeaderPopover = useCallback(() => {
    /* 先在 UI 线程起动画，再同步 React state（同 ChatScreen Android ⋯ 菜单 / HEAD 6627d78），
     * 避免等待 TodayScreen 重渲染导致点击后滞后。 */
    cancelAnimation(headerMenuShow);
    headerMenuShow.value = reduceMotion ? 1 : withTiming(1, { duration: 80 });
    cancelAnimation(createMenuShow);
    createMenuShow.value = 0;
    setTabCollapsedAnimated(false);
    swipeController.closeOpenRow();
    pinController.dismissMenu();
    setCreateMenuOpen(false);
    setCreateMenuCollapsed(false);
    cancelAndCloseAndroidPinFilterMenuRef.current();
    setMenuOpen(true);
    setHeaderMenuOpen(true);
  }, [createMenuShow, headerMenuShow, pinController, reduceMotion, setMenuOpen, setTabCollapsedAnimated, swipeController]);

  const closeHeaderPopover = useCallback(() => {
    cancelAnimation(headerMenuShow);
    headerMenuShow.value = reduceMotion ? 0 : withTiming(0, { duration: 100 });
    setHeaderMenuOpen(false);
    setMenuOpen(false);
  }, [headerMenuShow, reduceMotion, setMenuOpen]);

  const openCreatePopover = useCallback(() => {
    /* UI 线程立即齐播：菜单原地展开 + 左侧 Tab 栏收成当前选中业务项小胶囊。 */
    cancelAnimation(createMenuShow);
    createMenuShow.value = reduceMotion ? 1 : withTiming(1, { duration: 80 });
    cancelAnimation(headerMenuShow);
    headerMenuShow.value = 0;
    setTabCollapsedAnimated(true);
    swipeController.closeOpenRow();
    pinController.dismissMenu();
    setHeaderMenuOpen(false);
    cancelAndCloseAndroidPinFilterMenuRef.current();
    setMenuOpen(true);
    setCreateMenuCollapsed(true);
    setCreateMenuOpen(true);
  }, [createMenuShow, headerMenuShow, pinController, reduceMotion, setMenuOpen, setTabCollapsedAnimated, swipeController]);

  const closeCreatePopover = useCallback(() => {
    cancelAnimation(createMenuShow);
    createMenuShow.value = reduceMotion ? 0 : withTiming(0, { duration: 100 });
    setTabCollapsedAnimated(false);
    setCreateMenuCollapsed(false);
    setCreateMenuOpen(false);
    setMenuOpen(false);
  }, [createMenuShow, reduceMotion, setMenuOpen, setTabCollapsedAnimated]);

  /* ---------- 跳转 ---------- */
  const onTaskPress = useCallback(
    (task: TaskItem) => {
      if (isRowTapSuppressed() || swipeController.isTapSuppressed() || pinController.isTapSuppressed()) return;
      navigation.navigate('TaskDetail', { taskId: task.id });
    },
    [navigation, isRowTapSuppressed, swipeController, pinController]
  );

  const onCalendarPress = useCallback(
    () => navigation.navigate('TasksCalendar'),
    [navigation]
  );

  /* ---------- 新建任务（沿用旧 TasksHomeScreen 流程） ---------- */
  const [showProjectSelect, setShowProjectSelect] = useState(false);
  const [showCreateRegionSheet, setShowCreateRegionSheet] = useState(false);
  const [pendingCreateProject, setPendingCreateProject] = useState<Project | null>(null);
  const [createRegionDumpOptions, setCreateRegionDumpOptions] = useState<
    { id: string; title: string }[]
  >([]);

  const onCreateTask = useCallback(() => {
    if (projects.length === 0) return;
    setShowProjectSelect(true);
  }, [projects.length]);

  /** 新对话：建一条空 conversation 然后进 Chat 页（不挂项目/folder） */
  const onCreateChat = useCallback(async () => {
    if (!session) return;
    try {
      // 新对话始终加密（与全局抽屉一致）。即时创建后按 id 进页，ChatScreen 的
      // getConversation 会用本机 K_user 从 k_conv_blob 派生并缓存 K_conv。
      const { id } = await createConversation(session, { encrypted: true });
      navigation.navigate('Chat', { conversationId: id, conversationTitle: '新对话' });
      refreshConversations();
    } catch (e) {
      Alert.alert('新建对话失败', e instanceof Error ? e.message : String(e));
    }
  }, [session, navigation, refreshConversations]);

  const headerMenuActions = useMemo<AnimatedCircleButtonMenuAction[]>(() => [
    { id: 'search', title: '搜索对话', image: 'magnifyingglass' },
    { id: 'tts', title: '本机朗读', image: 'speaker.wave.2', state: ttsAutoplay ? 'on' : 'off', sectionBreakBefore: true },
    { id: 'broadcast', title: '开启播报模式', image: 'dot.radiowaves.left.and.right' },
  ], [ttsAutoplay]);
  /** 胶囊态内 iOS 原生 MenuView 使用 displayInline 分组，与独立圆钮的 sectionBreakBefore 分隔线一致。 */
  const headerMenuViewActions = useMemo(
    () => [
      { id: 'search', title: '搜索对话', image: 'magnifyingglass' },
      {
        id: 'voice',
        title: '',
        displayInline: true,
        subactions: [
          {
            id: 'tts',
            title: '本机朗读',
            image: 'speaker.wave.2',
            state: (ttsAutoplay ? 'on' : 'off') as 'on' | 'off',
          },
          { id: 'broadcast', title: '开启播报模式', image: 'dot.radiowaves.left.and.right' },
        ],
      },
    ],
    [ttsAutoplay],
  );
  const onCreateMenuAction = (id: string) => {
    cancelAnimation(createMenuShow);
    createMenuShow.value = 0;
    setTabCollapsedAnimated(false);
    setCreateMenuCollapsed(false);
    setCreateMenuOpen(false);
    consumeNativeMenuAction();
    setMenuOpen(false);
    if (id === 'newChat') onCreateChat();
    else if (id === 'newTask') onCreateTask();
  };
  const commitSearchOpen = useCallback(() => {
    if (!searchActiveRef.current || cancelRequested.current || searchCommittedRef.current) return;
    searchCommittedRef.current = true;
    setSearchReady(false);
    setSearchPresentationReady(false);
    setSearchPhase('open');
  }, []);
  commitSearchOpenRef.current = commitSearchOpen;
  const openSearch = useCallback((options?: { focusInput?: boolean; deferPaneMount?: boolean }) => {
    setTabCollapsedAnimated(false);
    setCreateMenuCollapsed(false);
    createMenuShow.value = 0;
    setCreateMenuOpen(false);
    headerMenuShow.value = 0;
    setHeaderMenuOpen(false);
    const reopeningFromClosing = searchActiveRef.current && cancelRequested.current;
    if (!searchActiveRef.current || reopeningFromClosing) {
      cancelRequested.current = false;
      searchActiveRef.current = true;
      searchCommittedRef.current = false;
      searchReadyRef.current = false;
      if (reopeningFromClosing) setSearchQuery('');
      // Start bottom-bar departure on the UI thread immediately alongside
      // press feedback and native focus instead of waiting for React commit.
      cancelAnimation(bottomSearchLaunch);
      bottomSearchLaunch.value = reduceMotion ? 0 : withTiming(1, { duration: 110 });
      // Arm UI-thread transition and native focus BEFORE scheduling React's
      // commit so keyboard startup and search pane mount run in parallel.
      const canFocusNow = Boolean(options?.focusInput && !reopeningFromClosing);
      const deferMount = Boolean(options?.deferPaneMount && canFocusNow && !reduceMotion);
      requestSearchTransition(1, deferMount ? { notifyOnStart: true } : undefined);
      if (canFocusNow) {
        const input = searchInputRef.current;
        if (input && !input.isFocused()) input.focus();
      }
      if (!deferMount) {
        commitSearchOpen();
      }
    } else if (options?.focusInput && !searchClosing) {
      const input = searchInputRef.current;
      if (input && !input.isFocused()) input.focus();
    }
  }, [bottomSearchLaunch, commitSearchOpen, createMenuShow, headerMenuShow, reduceMotion, requestSearchTransition, searchClosing, setSearchQuery, setTabCollapsedAnimated]);
  openSearchFromNativeRef.current = openSearch;
  const onBottomSearchPress = useCallback(() => {
    if (searchActiveRef.current && !cancelRequested.current) return;
    // Keep the press highlight engaged as the bottom bar departs instead of
    // fading it out before the transition begins.
    cancelAnimation(bottomSearchPress);
    bottomSearchPress.value = 1;
    openSearch({ focusInput: true, deferPaneMount: true });
  }, [bottomSearchPress, openSearch]);
  const selectBottomTab = (tab: TodayBottomTab) => {
    if (searchActiveRef.current && !cancelRequested.current) return;
    if (tab === 'search') {
      // Fallback if UIKit selected the search slot via scrub-drag from another tab:
      // mirror that transient native selection so closing restores the original tab.
      if (IS_IOS_LIQUID_GLASS) setNativeSearchSelected(true);
      openSearch({ focusInput: true });
    } else {
      selectTodayTab(tab);
    }
  };
  const onHeaderMenuAction = (id: string) => {
    cancelAnimation(headerMenuShow);
    headerMenuShow.value = 0;
    setHeaderMenuOpen(false);
    consumeNativeMenuAction();
    setMenuOpen(false);
    switch (id) {
      case 'search':
        openSearch({ focusInput: true });
        break;
      case 'tts':
        setTtsDeviceEnabled(!ttsAutoplay);
        break;
      case 'broadcast':
        confirmEnableBroadcastMode();
        break;
    }
  };

  // Filters use the measured pane width in the iPad sidebar shell.
  const { width: windowWidth, sidebarShell } = useResponsive();
  /** 本屏容器实际宽度（onLayout 实测）。手机/iPhone = 全屏宽；iPad 侧栏模式下 TodayScreen 处在
   *  主区 pane 里 = 全屏宽−侧栏。底部搜索框宽度按它算（而非 windowWidth），否则在主区里会按全屏宽
   *  算、右侧戳出 pane。未量到时（首帧）回退 windowWidth。 */
  const [containerWidth, setContainerWidth] = useState(0);
  const layoutWidth = containerWidth > 0 ? containerWidth : windowWidth;
  const SEARCH_WRAP_PADDING_H = 26;
  /** 方角屏 resting padding：对齐顶部圆钮（topBar paddingHorizontal = 16），不再做全宽 12。 */
  const SEARCH_WRAP_PADDING_H_SQUARE = 16;
  const SEARCH_WRAP_PADDING_H_FOCUSED = 12;
  const squareScreen = isSquareScreen(insets.top, getScreenCornerRadiusSync());
  const searchRestingPaddingH = squareScreen
    ? SEARCH_WRAP_PADDING_H_SQUARE
    : SEARCH_WRAP_PADDING_H;
  // Match ProjectScreen's left edge and row baseline. The native tab bar
  // supplies its own visual inset, and this pane already applies bottomInset.
  const bottomTabsLeft = sidebarShell ? 8 : IS_IOS_LIQUID_GLASS ? 0 : 12;
  const bottomTabsOffset = Math.max(bottomInset, 12) + 4 - bottomInset;
  const availableBottomTabsWidth = Math.max(
    140,
    layoutWidth - bottomTabsLeft - searchRestingPaddingH - 60 - 12,
  );
  const expandedNativeTabsWidth = Math.min(NATIVE_TABS_EXPANDED_MAX_WIDTH, availableBottomTabsWidth);
  const expandedFallbackTabsWidth = Math.min(FALLBACK_TABS_EXPANDED_MAX_WIDTH, availableBottomTabsWidth);
  const fallbackSlotWidth = (expandedFallbackTabsWidth - FALLBACK_TABS_PADDING_H * 2) / TODAY_BOTTOM_TABS.length;
  const collapsedFallbackTabsWidth = fallbackSlotWidth + FALLBACK_TABS_PADDING_H * 2;
  const nativeTabsCollapseStyle = useAnimatedStyle(() => ({
    width: interpolate(
      tabCollapse.value,
      [0, 1],
      [expandedNativeTabsWidth, NATIVE_TABS_COLLAPSED_WIDTH],
      'clamp',
    ),
  }), [expandedNativeTabsWidth]);
  const fallbackTabsCollapseStyle = useAnimatedStyle(() => ({
    width: interpolate(
      tabCollapse.value,
      [0, 1],
      [expandedFallbackTabsWidth, collapsedFallbackTabsWidth],
      'clamp',
    ),
  }), [collapsedFallbackTabsWidth, expandedFallbackTabsWidth]);
  /* Android / 回退胶囊内层 100% GPU transform + opacity：三槽定宽不跑 flex 重排，
   * 选中浅灰胶囊随 androidTabProgress 横向滑行，开 + 菜单收拢时与当前选中业务项齐步归左居中。 */
  const fallbackActivePillStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX:
          androidTabProgress.value * fallbackSlotWidth * (1 - tabCollapse.value),
      },
    ],
  }), [fallbackSlotWidth]);
  const fallbackConvSlotStyle = useAnimatedStyle(() => {
    const active = androidTabProgress.value < 0.5;
    return {
      opacity: active ? 1 : interpolate(tabCollapse.value, [0, 0.45], [1, 0], 'clamp'),
    };
  });
  const fallbackTasksSlotStyle = useAnimatedStyle(() => {
    const active = androidTabProgress.value >= 0.5;
    return {
      opacity: active ? 1 : interpolate(tabCollapse.value, [0, 0.45], [1, 0], 'clamp'),
      transform: [
        { translateX: active ? -fallbackSlotWidth * tabCollapse.value : 0 },
      ],
    };
  }, [fallbackSlotWidth]);
  const fallbackSearchSlotStyle = useAnimatedStyle(() => ({
    opacity: interpolate(tabCollapse.value, [0, 0.45], [1, 0], 'clamp'),
  }));
  /* Android 业务面板（Pin 对话 / 任务）保活 GPU 切换，零卸载重挂与 display:none 布局抖动。 */
  const androidPinPaneStyle = useAnimatedStyle(() => ({
    opacity: 1 - androidTabProgress.value,
  }));
  const androidTaskPaneStyle = useAnimatedStyle(() => ({
    opacity: androidTabProgress.value,
  }));
  /* 恢复旧版 HEAD (6627d78)：+ 菜单从 FAB 原位向左上长出，同时 FAB 自身微缩淡出退场。 */
  const androidFabPlusAnimStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - createMenuShow.value * 0.2 }],
    opacity: 1 - createMenuShow.value,
  }));
  const androidHeaderMenuTriggerAnimStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - headerMenuShow.value * 0.2 }],
    opacity: 1 - headerMenuShow.value,
  }));
  const createMenuCardAnimStyle = useAnimatedStyle(() => ({
    opacity: createMenuShow.value,
    transform: [{ scale: 0.1 + createMenuShow.value * 0.9 }],
    transformOrigin: 'right bottom',
  }));
  const headerMenuCardAnimStyle = useAnimatedStyle(() => ({
    opacity: headerMenuShow.value,
    transform: [{ scale: 0.1 + headerMenuShow.value * 0.9 }],
    transformOrigin: 'right top',
  }));
  const onSelectConversationsTab = useCallback(() => {
    if (searchActiveRef.current && !cancelRequested.current) return;
    selectTodayTab('conversations');
  }, [selectTodayTab]);
  const onSelectTasksTab = useCallback(() => {
    if (searchActiveRef.current && !cancelRequested.current) return;
    selectTodayTab('tasks');
  }, [selectTodayTab]);
  const syncSearchInputTarget = useCallback(() => {
    const tag = searchInputRef.current ? findNodeHandle(searchInputRef.current) : null;
    searchInputTarget.value = typeof tag === 'number' ? tag : 0;
  }, [searchInputTarget]);
  useLayoutEffect(() => {
    syncSearchInputTarget();
  }, [syncSearchInputTarget]);
  useEffect(() => {
    if (!searchActive || searchClosing) return;
    const frame = requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (input && !input.isFocused()) input.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [searchActive, searchClosing]);
  const searchWrapStyle = useAnimatedStyle(() => {
    const keyboardHeight = -kbAnimHeight.value;
    const gap = interpolate(keyboardHeight, [0, 30], [searchRestingGap, 12], 'clamp');
    const transitionProgress = searchTransitionProgress.value;
    // Preserve the old bottom + padding gap using positional translation.
    // Vertical keyboard frames no longer change layout props on this control.
    return {
      paddingHorizontal: interpolate(
        keyboardProgress.value, [0, 1],
        [searchRestingPaddingH, SEARCH_WRAP_PADDING_H_FOCUSED], 'clamp',
      ),
      transform: [
        { translateY: searchRestingGap - gap + 8 * (1 - transitionProgress) },
        // Keep scale strictly non-zero (0.001) when hidden:
        // a singular 0x0 transform matrix prevents UIKit from starting the
        // keyboard on UITextField.focus() before transitionProgress advances,
        // while keeping UIGlassEffect mounted at opacity:1.
        { scale: interpolate(transitionProgress, [0.35, 1], [0.001, 1], 'clamp') },
      ],
    };
  });
  const onSearchFocus = useCallback(() => {
    openSearch();
  }, [openSearch]);
  const onSearchPress = useCallback(() => {
    if (!searchActiveRef.current || cancelRequested.current) {
      openSearch({ focusInput: true });
    } else if (!searchClosing) {
      const input = searchInputRef.current;
      if (input && !input.isFocused()) input.focus();
    }
  }, [openSearch, searchClosing]);
  /* Android 搜索框胶囊按下放大 —— RNGH 路径，跟 AnimatedCircleButton AndroidWorkletBouncy
   * 同款。worklet 在 UI 线程直接驱动 scale，不走 JS bridge / React render scheduling，
   * 快速 tap 时 spring 不会被立刻取消。胶囊宽 ~280pt，倍率 1.15 比圆钮 1.5 保守（再大
   * 会越过 row 把 FAB 挤掉）。iOS 走 BouncyGlassCard 系统 interactive，不在这里管。 */
  const searchBoxPressScale = useSharedValue(1);
  const searchBoxPressAnimStyle = useAnimatedStyle(() => ({
    transform: [{ scale: searchBoxPressScale.value }],
  }));
  /* 搜索框胶囊按下放大用 RN raw onTouchStart/End/Cancel 而不是 RNGH gesture：
   * Gesture.Manual + 不 activate 在 EditText activate 它自己的 native gesture 后会被
   * cancel → spring 提前 down，按住保持不住放大状态。
   * RN onTouch* 是 raw touch event，独立于 responder system 跟 native gesture
   * ownership，child EditText cursor placement / 选词 不被影响，外层 view 仍能 raw
   * 接到 touch event 驱动 spring。 */
  const onSearchBoxTouchStart = useCallback(() => {
    searchBoxPressScale.value = withSpring(1.1, PRESS_SPRING_CONFIG);
  }, [searchBoxPressScale]);
  const onSearchBoxTouchEnd = useCallback(() => {
    searchBoxPressScale.value = withSpring(1, { mass: 1, stiffness: 220, damping: 14 });
    /* imperative focus 是 safe no-op if already focused（native tap 已 focus）;
     * 点搜索 icon 区域不在 EditText 上、native 不 focus 时由这步兜底。 */
    onSearchPress();
  }, [searchBoxPressScale, onSearchPress]);
  const onSearchBoxTouchCancel = useCallback(() => {
    searchBoxPressScale.value = withSpring(1, { mass: 1, stiffness: 220, damping: 14 });
  }, [searchBoxPressScale]);
  const onCloseFabPress = useCallback(() => {
    if (cancelRequested.current) return;
    cancelRequested.current = true;
    searchReadyRef.current = false;
    cancelAnimation(bottomSearchPress);
    cancelAnimation(bottomSearchLaunch);
    bottomSearchPress.value = 0;
    bottomSearchLaunch.value = 0;
    setSearchPhase('closing');
    requestSearchTransition(-1);
    Keyboard.dismiss();
  }, [bottomSearchLaunch, bottomSearchPress, requestSearchTransition]);

  const onSelectProjectForCreate = useCallback(
    (project: Project) => {
      setShowProjectSelect(false);
      const dumpParents = listUnorderedDumpParentsForProject(tasks, project.id);
      if (dumpParents.length === 0) {
        navigation.navigate('TaskDetail', {
          projectId: project.id,
          projectName: project.name ?? project.id,
          createPlacement: 'unorganized',
        });
        return;
      }
      setPendingCreateProject(project);
      setCreateRegionDumpOptions(
        dumpParents.map((t) => ({ id: t.id, title: displayTitleForDumpParent(t) }))
      );
      setShowCreateRegionSheet(true);
    },
    [navigation, tasks]
  );

  const onCloseCreateRegionSheet = useCallback(() => {
    setShowCreateRegionSheet(false);
    setPendingCreateProject(null);
    setCreateRegionDumpOptions([]);
  }, []);

  const onSelectCreateRegion = useCallback(
    (choice: CreateRegionChoice) => {
      const project = pendingCreateProject;
      if (!project) {
        onCloseCreateRegionSheet();
        return;
      }
      onCloseCreateRegionSheet();
      if (choice.kind === 'unorganized') {
        navigation.navigate('TaskDetail', {
          projectId: project.id,
          projectName: project.name ?? project.id,
          createPlacement: 'unorganized',
        });
        return;
      }
      navigation.navigate('TaskDetail', {
        projectId: project.id,
        projectName: project.name ?? project.id,
        createPlacement: { kind: 'chore_area', parentTaskId: choice.parentTaskId },
      });
    },
    [navigation, pendingCreateProject, onCloseCreateRegionSheet]
  );

  /* ---------- 对话长按菜单与横滑（Pinned + 普通列表共用） ---------- */
  const pinnedItems = useMemo<PinnedConversationItemData[]>(
    () => visiblePinnedConversations.map((c) => buildMenuItemData(c, 'pinned')),
    [visiblePinnedConversations, buildMenuItemData],
  );
  const { dismissMenu: dismissPinMenu } = pinController;
  const pinFilterMountedRef = useRef(true);
  const pinFilterMenuReqGenRef = useRef(0);
  const pinFilterMenuSourceRef = useRef<'header' | 'inline' | null>(null);
  const pinFilterMenuOpenRef = useRef(pinFilterMenuOpen);
  pinFilterMenuOpenRef.current = pinFilterMenuOpen;
  const headerFilterVisibleSyncRef = useRef(false);
  const cancelAndCloseAndroidPinFilterMenuRef = useRef<(onlySource?: 'header' | 'inline') => void>(() => {});
  const pinFilterSessionKey = `${session?.user_id ?? ''}\0${session?.access_token ?? ''}`;
  const pinFilterContextRef = useRef({
    sessionKey: pinFilterSessionKey,
    todayTab,
    searchActive,
    showPinHeader: false,
    showTaskPanel,
    showCollapsedPins,
    showHeaderFilterButton: false,
    layoutWidth,
  });

  useEffect(() => {
    pinFilterMountedRef.current = true;
    return () => {
      pinFilterMountedRef.current = false;
      pinFilterMenuReqGenRef.current += 1;
      pinFilterMenuSourceRef.current = null;
    };
  }, []);

  /** Pin 列表筛选菜单：两项互斥（正常显示 / 包含折叠），与下方普通对话筛选同款交互与无障碍 */
  const pinFilterMenuActions = useMemo<ReadonlyArray<AnimatedCircleButtonMenuAction>>(
    () => [
      {
        id: 'normal',
        title: PIN_LIST_FILTER_LABELS.normal,
        image: 'pin',
        state: (showCollapsedPins ? 'off' : 'on') as 'on' | 'off',
      },
      {
        id: 'include_collapsed',
        title: PIN_LIST_FILTER_LABELS.include_collapsed,
        image: 'eye',
        state: (showCollapsedPins ? 'on' : 'off') as 'on' | 'off',
      },
    ],
    [showCollapsedPins],
  );
  const pinFilterMenuOpenSV = useSharedValue(0);
  const onPinFilterSelect = useCallback(
    (id: string) => {
      consumeNativeMenuAction();
      setMenuOpen(false);
      pinFilterMenuOpenSV.value = 0;
      setShowCollapsedPins(id === 'include_collapsed');
    },
    [consumeNativeMenuAction, pinFilterMenuOpenSV, setMenuOpen],
  );
  const onPinFilterMenuView = useCallback(
    (e: { nativeEvent: { event: string } }) => onPinFilterSelect(e.nativeEvent.event),
    [onPinFilterSelect],
  );
  const onPinFilterMenuOpen = useCallback(() => {
    swipeController.closeOpenRow();
    dismissPinMenu();
    if (Platform.OS === 'ios') {
      onNativeMenuOpen();
    } else {
      setMenuOpen(true);
    }
    pinFilterMenuOpenSV.value = withTiming(1, { duration: 150 });
  }, [dismissPinMenu, onNativeMenuOpen, pinFilterMenuOpenSV, setMenuOpen, swipeController]);
  const onPinFilterMenuClose = useCallback(() => {
    if (Platform.OS === 'ios') {
      onNativeMenuClose();
    } else {
      setMenuOpen(false);
    }
    pinFilterMenuOpenSV.value = withTiming(0, { duration: 150 });
  }, [onNativeMenuClose, pinFilterMenuOpenSV, setMenuOpen]);

  /**
   * 取消进行中的 Android Pin 筛选菜单异步测量（measureInWindow）并关闭已失效的菜单。
   * - 传 `onlySource`（如 `'header'`）时仅影响该来源，不误伤内联筛选按钮的正常菜单；
   * - 不传则全量取消并关闭（切 tab / 进入搜索 / 切账号 / Pin 头消失 / 卸载 / 点遮罩或返回键）。
   */
  const cancelAndCloseAndroidPinFilterMenu = useCallback(
    (onlySource?: 'header' | 'inline') => {
      if (onlySource && pinFilterMenuSourceRef.current !== onlySource) return;
      pinFilterMenuReqGenRef.current += 1;
      pinFilterMenuSourceRef.current = null;
      if (pinFilterMountedRef.current && pinFilterMenuOpenRef.current) {
        pinFilterMenuOpenRef.current = false;
        setPinFilterMenuOpen(false);
        onPinFilterMenuClose();
      }
    },
    [onPinFilterMenuClose],
  );
  cancelAndCloseAndroidPinFilterMenuRef.current = cancelAndCloseAndroidPinFilterMenu;

  useEffect(() => {
    swipeController.closeOpenRow();
    dismissPinMenu();
    cancelAndCloseAndroidPinFilterMenuRef.current();
  }, [
    todayTab,
    searchActive,
    searchQuery,
    showCollapsedPins,
    pinFilterSessionKey,
    refreshing,
    swipeController,
    dismissPinMenu,
  ]);

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android' || (!createMenuOpen && !headerMenuOpen && !pinFilterMenuOpen && !searchActive)) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (createMenuOpen) closeCreatePopover();
      else if (headerMenuOpen) closeHeaderPopover();
      else if (pinFilterMenuOpen) {
        cancelAndCloseAndroidPinFilterMenu();
      } else if (searchActive) {
        onCloseFabPress();
      }
      return true;
    });
    return () => subscription.remove();
  }, [
    createMenuOpen,
    headerMenuOpen,
    pinFilterMenuOpen,
    searchActive,
    closeCreatePopover,
    closeHeaderPopover,
    cancelAndCloseAndroidPinFilterMenu,
    onCloseFabPress,
  ]));
  const pinFilterIconAnimStyle = useAnimatedStyle(() => ({
    opacity: 1 - pinFilterMenuOpenSV.value,
  }));
  const pinFilterBtnRef = useRef<View>(null);
  const headerPinFilterBtnRef = useRef<View>(null);
  const [pinFilterMenuPos, setPinFilterMenuPos] = useState({ top: 0, right: 20 });
  const isAndroidPinFilterSourceValid = useCallback((source: 'header' | 'inline') => {
    if (!pinFilterMountedRef.current) return false;
    const ctx = pinFilterContextRef.current;
    if (ctx.searchActive || ctx.todayTab !== 'conversations' || ctx.showTaskPanel) return false;
    if (!ctx.showPinHeader || ctx.showCollapsedPins) return false;
    if (source === 'header') {
      if (!ctx.showHeaderFilterButton || !headerFilterVisibleSyncRef.current) return false;
    }
    return true;
  }, []);
  const openAndroidPinFilterMenuFrom = useCallback(
    (anchorRef: React.RefObject<View | null>, source: 'header' | 'inline') => {
      if (!isAndroidPinFilterSourceValid(source)) return;
      const reqGen = ++pinFilterMenuReqGenRef.current;
      const reqSessionKey = pinFilterContextRef.current.sessionKey;
      pinFilterMenuSourceRef.current = source;
      const show = () => {
        pinFilterMenuOpenRef.current = true;
        setPinFilterMenuOpen(true);
        onPinFilterMenuOpen();
      };
      const node = anchorRef.current;
      if (node?.measureInWindow) {
        node.measureInWindow((x, y, w, h) => {
          if (reqGen !== pinFilterMenuReqGenRef.current) return;
          if (!pinFilterMountedRef.current) return;
          if (pinFilterContextRef.current.sessionKey !== reqSessionKey) return;
          if (!isAndroidPinFilterSourceValid(source)) return;
          if (anchorRef.current !== node) return;
          const currentLayoutWidth = pinFilterContextRef.current.layoutWidth;
          setPinFilterMenuPos({ top: y + h + 6, right: Math.max(12, currentLayoutWidth - (x + w)) });
          show();
        });
      } else {
        show();
      }
    },
    [isAndroidPinFilterSourceValid, onPinFilterMenuOpen],
  );
  const openAndroidPinFilterMenu = useCallback(
    () => openAndroidPinFilterMenuFrom(pinFilterBtnRef, 'inline'),
    [openAndroidPinFilterMenuFrom],
  );
  const openAndroidHeaderPinFilterMenu = useCallback(
    () => openAndroidPinFilterMenuFrom(headerPinFilterBtnRef, 'header'),
    [openAndroidPinFilterMenuFrom],
  );

  const headerHeight = insets.top + 8 + 12 + HEADER_CIRCLE_BTN_SIZE;
  const [headerFilterVisible, setHeaderFilterVisible] = useState(false);
  const [measuredTitleWidth, setMeasuredTitleWidth] = useState(0);
  const topBarLayoutRef = useRef<{ height: number; insetsTop: number } | null>(null);
  const viewportHeightRef = useRef(0);
  const iosScrollYRef = useRef(0);
  const androidPinScrollYRef = useRef(0);
  const androidTaskScrollYRef = useRef(0);
  const pinHeaderRowLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const pinInlineFilterLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const taskSectionRowLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const taskSectionActionsLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const taskInlineFilterLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const syncHeaderFilterVisibilityRef = useRef<() => void>(() => {});
  const showSearchBar = searchActive;
  const searchBarInteractive = searchActive && !searchClosing;
  // Keep TextInput editable while closed so a tap on the bottom search button
  // can call input.focus() synchronously without waiting for a React commit +
  // rAF; hidden behind bottomTabsWrap at scale 0.001 and excluded from
  // accessibility until active.
  const searchEditable = !searchClosing;
  const showHeader = !searchActive;
  const listTopInset = showHeader ? headerHeight : insets.top;
  /** 内容区该画骨架：手上没任务，且首次加载还没跑完（含还没起步）。
   *  只看 isLoadingTasks 不行——它初始 false，要等本屏 effect 调 loadTasks 才变 true，
   *  中间那一帧会露出「今日无任务」空态。 */
  const taskLoading = filteredTodayTasks.length === 0 && (isLoadingTasks || !tasksEverLoaded);
  const showEndToday = shouldShowEndTodayButton();

  /** Pin 列表段头右侧筛选入口：默认「正常显示」走 filter 菜单键，选中「包含折叠」切为清除键一键复位 */
  const pinFilterControl = useMemo(
    () =>
      showCollapsedPins ? (
        <Animated.View key="pin-filter-clear" entering={FadeIn.duration(300)} exiting={FadeOut.duration(300)}>
          <TouchableOpacity
            testID="pin-filter-clear-button"
            accessibilityRole="button"
            accessibilityLabel="恢复 Pin 对话正常显示"
            accessibilityHint="当前包含折叠，点按恢复正常显示"
            onPress={() => {
              setShowCollapsedPins(false);
              pinFilterMenuOpenSV.value = 0;
            }}
            activeOpacity={0.7}
            hitSlop={8}
          >
            <View style={styles.filterBtn}>
              <Ionicons name="close-circle" size={20} color={colors.primary} />
            </View>
          </TouchableOpacity>
        </Animated.View>
      ) : (
        <Animated.View key="pin-filter-menu" entering={FadeIn.duration(300)}>
          <Animated.View style={pinFilterIconAnimStyle}>
            {Platform.OS === 'ios' ? (
              <MenuView
                testID="pin-filter-menu-button"
                title=""
                actions={pinFilterMenuActions as unknown as any[]}
                onPressAction={onPinFilterMenuView}
                onOpenMenu={onPinFilterMenuOpen}
                onCloseMenu={onPinFilterMenuClose}
                shouldOpenOnLongPress={false}
              >
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel="筛选 Pin 对话"
                  accessibilityHint="选择正常显示或包含折叠"
                  style={styles.filterBtn}
                >
                  <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
                </View>
              </MenuView>
            ) : (
              <TouchableOpacity
                testID="pin-filter-menu-button"
                accessibilityRole="button"
                accessibilityLabel="筛选 Pin 对话"
                accessibilityHint="选择正常显示或包含折叠"
                onPress={openAndroidPinFilterMenu}
                activeOpacity={0.7}
                hitSlop={8}
              >
                <View ref={pinFilterBtnRef} style={styles.filterBtn}>
                  <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
                </View>
              </TouchableOpacity>
            )}
          </Animated.View>
        </Animated.View>
      ),
    [
      colors.primary,
      colors.textSecondary,
      onPinFilterMenuClose,
      onPinFilterMenuOpen,
      onPinFilterMenuView,
      openAndroidPinFilterMenu,
      pinFilterIconAnimStyle,
      pinFilterMenuActions,
      pinFilterMenuOpenSV,
      showCollapsedPins,
      styles.filterBtn,
    ],
  );

  const showPinHeader = showPinPanel && pinIds.length > 0;
  const hasPins = pinIds.length > 0;
  const hasBusinessHeader = hasPins || showTaskPanel;
  const businessListPaddingTop = headerHeight + (showPinHeader ? TODAY_PIN_HEADER_TOP_GAP : TODAY_LIST_TOP_GAP);
  const androidPinPaddingTop = headerHeight + (hasPins ? TODAY_PIN_HEADER_TOP_GAP : TODAY_LIST_TOP_GAP);
  const androidTaskPaddingTop = headerHeight + TODAY_LIST_TOP_GAP;

  const syncHeaderFilterVisibility = useCallback(() => {
    const hasInlineFilter = !searchActive && (showTaskPanel || showPinHeader);
    const activeScrollY =
      Platform.OS === 'android'
        ? showTaskPanel
          ? androidTaskScrollYRef.current
          : androidPinScrollYRef.current
        : iosScrollYRef.current;
    const contentPaddingTop =
      Platform.OS === 'android'
        ? showTaskPanel
          ? androidTaskPaddingTop
          : androidPinPaddingTop
        : businessListPaddingTop;

    let filterRect: { top: number; height: number } | null = null;
    if (showTaskPanel) {
      const row = taskSectionRowLayoutRef.current;
      const actions = taskSectionActionsLayoutRef.current;
      const btn = taskInlineFilterLayoutRef.current;
      if (row && btn && btn.height > 0) {
        filterRect = {
          top: contentPaddingTop + row.y + (actions?.y ?? 0) + btn.y,
          height: btn.height,
        };
      } else if (row && row.height > 0) {
        filterRect = { top: contentPaddingTop + row.y, height: row.height };
      }
    } else if (showPinHeader) {
      const row = pinHeaderRowLayoutRef.current;
      const btn = pinInlineFilterLayoutRef.current;
      if (row && btn && btn.height > 0) {
        filterRect = {
          top: contentPaddingTop + row.y + btn.y,
          height: btn.height,
        };
      } else if (row && row.height > 0) {
        filterRect = { top: contentPaddingTop + row.y, height: row.height };
      }
    }

    const measuredTopBar = topBarLayoutRef.current;
    const visibleTopY =
      measuredTopBar && measuredTopBar.height > 0 && measuredTopBar.insetsTop === insets.top
        ? measuredTopBar.height
        : headerHeight;
    const visibleBottomY =
      viewportHeightRef.current > 0
        ? Math.max(visibleTopY + 1, viewportHeightRef.current - bottomInset)
        : undefined;
    const next = isInlineFilterOutOfView({
      hasInlineFilter,
      scrollY: activeScrollY,
      filterRect,
      visibleTopY,
      visibleBottomY,
    });
    headerFilterVisibleSyncRef.current = next;
    if (!next) {
      cancelAndCloseAndroidPinFilterMenuRef.current('header');
    }
    setHeaderFilterVisible((prev) => (prev === next ? prev : next));
  }, [
    androidPinPaddingTop,
    androidTaskPaddingTop,
    bottomInset,
    businessListPaddingTop,
    headerHeight,
    insets.top,
    searchActive,
    showPinHeader,
    showTaskPanel,
  ]);
  syncHeaderFilterVisibilityRef.current = syncHeaderFilterVisibility;

  useEffect(() => {
    if (!hasPins) {
      pinHeaderRowLayoutRef.current = null;
      pinInlineFilterLayoutRef.current = null;
    }
    syncHeaderFilterVisibility();
  }, [hasPins, syncHeaderFilterVisibility]);

  const handleTopBarLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0) {
        topBarLayoutRef.current = { height: h, insetsTop: insets.top };
        syncHeaderFilterVisibilityRef.current();
      }
    },
    [insets.top],
  );

  const handlePinHeaderLayout = useCallback((e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    pinHeaderRowLayoutRef.current = { y, height };
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const handlePinInlineFilterLayout = useCallback((e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    pinInlineFilterLayoutRef.current = { y, height };
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const handleTaskSectionRowLayout = useCallback((e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    taskSectionRowLayoutRef.current = { y, height };
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const handleTaskSectionActionsLayout = useCallback((e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    taskSectionActionsLayoutRef.current = { y, height };
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const handleTaskInlineFilterLayout = useCallback((e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    taskInlineFilterLayoutRef.current = { y, height };
    syncHeaderFilterVisibilityRef.current();
  }, []);

  const showHeaderFilterButton = !searchActive && headerFilterVisible && (showTaskPanel || showPinHeader);
  pinFilterContextRef.current = {
    sessionKey: pinFilterSessionKey,
    todayTab,
    searchActive,
    showPinHeader,
    showTaskPanel,
    showCollapsedPins,
    showHeaderFilterButton,
    layoutWidth,
  };
  useEffect(() => {
    if (!showPinHeader) {
      cancelAndCloseAndroidPinFilterMenuRef.current();
    } else if (!showHeaderFilterButton) {
      cancelAndCloseAndroidPinFilterMenuRef.current('header');
    }
  }, [showHeaderFilterButton, showPinHeader]);
  const currentFilterKind: 'task' | 'pinClear' | 'pinMenu' | null = showTaskPanel
    ? 'task'
    : showPinHeader
      ? showCollapsedPins
        ? 'pinClear'
        : 'pinMenu'
      : null;
  /** 顶栏筛选图标平滑显隐：复用与 ChatScreen 协同入口一致的胶囊宽度伸缩 + 图标淡入淡出过渡；关闭动画结束后才卸载。 */
  const [filterCapsuleMounted, setFilterCapsuleMounted] = useState(showHeaderFilterButton);
  const [lastFilterKind, setLastFilterKind] = useState<'task' | 'pinClear' | 'pinMenu' | null>(
    currentFilterKind,
  );
  const filterRevealProgress = useSharedValue(showHeaderFilterButton ? 1 : 0);
  const showHeaderFilterRef = useRef(showHeaderFilterButton);
  showHeaderFilterRef.current = showHeaderFilterButton;
  const prevShowHeaderFilterRef = useRef(showHeaderFilterButton);
  const filterAnimSeqRef = useRef(0);
  const finishFilterCapsuleDismiss = useCallback((seq: number) => {
    if (seq === filterAnimSeqRef.current && !showHeaderFilterRef.current) {
      setFilterCapsuleMounted(false);
    }
  }, []);
  useEffect(() => {
    if (showHeaderFilterButton && currentFilterKind) {
      setLastFilterKind(currentFilterKind);
    }
  }, [currentFilterKind, showHeaderFilterButton]);
  useEffect(() => {
    if (searchActive) {
      filterAnimSeqRef.current += 1;
      prevShowHeaderFilterRef.current = false;
      cancelAnimation(filterRevealProgress);
      filterRevealProgress.value = 0;
      setFilterCapsuleMounted(false);
      return;
    }
    if (prevShowHeaderFilterRef.current === showHeaderFilterButton) return;
    prevShowHeaderFilterRef.current = showHeaderFilterButton;
    filterAnimSeqRef.current += 1;
    const seq = filterAnimSeqRef.current;
    cancelAnimation(filterRevealProgress);
    if (showHeaderFilterButton) {
      setFilterCapsuleMounted(true);
      if (reduceMotion) {
        filterRevealProgress.value = 1;
      } else {
        filterRevealProgress.value = withTiming(1, {
          duration: HEADER_CAPSULE_REVEAL_IN_MS,
        });
      }
      return;
    }
    if (reduceMotion) {
      filterRevealProgress.value = 0;
      setFilterCapsuleMounted(false);
      return;
    }
    filterRevealProgress.value = withTiming(
      0,
      { duration: HEADER_CAPSULE_REVEAL_OUT_MS },
      (finished) => {
        'worklet';
        if (finished) runOnJS(finishFilterCapsuleDismiss)(seq);
      },
    );
  }, [filterRevealProgress, finishFilterCapsuleDismiss, reduceMotion, searchActive, showHeaderFilterButton]);

  const headerCapsuleMode = filterCapsuleMounted;
  const capsuleUsesSystemPress = IS_IOS_LIQUID_GLASS && headerCapsuleMode;
  const filterCapsuleGrowStyle = useAnimatedStyle(() => ({
    width: computeTwoStateCapsuleWidth(
      filterRevealProgress.value,
      HEADER_CIRCLE_BTN_SIZE,
      HEADER_CAPSULE_WIDTH,
    ),
  }));
  const filterSlotAnimStyle = useAnimatedStyle(() => ({
    width: computeCapsuleSlotWidth(filterRevealProgress.value, HEADER_CAPSULE_FILTER_SLOT_WIDTH),
    opacity: computeCapsuleSlotOpacity(filterRevealProgress.value),
  }));
  /** 胶囊内两个 iOS MenuView 各自独立的按下/展开反馈状态（互不干扰，关闭/选中/退胶囊即复位）。 */
  const [headerPinFilterMenuPressed, setHeaderPinFilterMenuPressed] = useState(false);
  const [headerCapsuleMenuPressed, setHeaderCapsuleMenuPressed] = useState(false);
  useEffect(() => {
    if (!showHeaderFilterButton) {
      setHeaderPinFilterMenuPressed(false);
    }
    if (!headerCapsuleMode) {
      setHeaderCapsuleMenuPressed(false);
    }
  }, [headerCapsuleMode, showHeaderFilterButton]);
  useEffect(() => {
    if (showTaskPanel || showCollapsedPins || !showPinHeader) {
      setHeaderPinFilterMenuPressed(false);
    }
  }, [showCollapsedPins, showPinHeader, showTaskPanel]);
  const onHeaderPinFilterMenuOpen = useCallback(() => {
    setHeaderPinFilterMenuPressed(true);
    onPinFilterMenuOpen();
  }, [onPinFilterMenuOpen]);
  const onHeaderPinFilterMenuClose = useCallback(() => {
    setHeaderPinFilterMenuPressed(false);
    onPinFilterMenuClose();
  }, [onPinFilterMenuClose]);
  const onHeaderPinFilterMenuAction = useCallback(
    (e: { nativeEvent: { event: string } }) => {
      setHeaderPinFilterMenuPressed(false);
      onPinFilterMenuView(e);
    },
    [onPinFilterMenuView],
  );
  const onHeaderCapsuleMenuOpen = useCallback(() => {
    setHeaderCapsuleMenuPressed(true);
    openNativeAnchoredMenu();
  }, [openNativeAnchoredMenu]);
  const onHeaderCapsuleMenuClose = useCallback(() => {
    setHeaderCapsuleMenuPressed(false);
    onNativeMenuClose();
  }, [onNativeMenuClose]);
  const taskFilterActive = statusLevel !== 3;
  const titleBalanceTargetPadding = useMemo(
    () =>
      computeCenteredTitleBalancePadding({
        hasExtraRightButton: true,
        containerWidth: layoutWidth,
        leftSlotWidth: HEADER_CIRCLE_BTN_SIZE,
        rightSlotWidthWithExtra: HEADER_CAPSULE_WIDTH,
        extraRightWidth: HEADER_CIRCLE_BTN_SIZE + StyleSheet.hairlineWidth,
        horizontalMargin: 16,
        baseCenterHorizontalPadding: 8,
        measuredTitleWidth,
      }),
    [layoutWidth, measuredTitleWidth],
  );
  /** 标题左侧视觉居中补偿与胶囊伸缩进度严格同步，过渡全程居中不跳动。 */
  const topBarCenterBalanceStyle = useAnimatedStyle(() => {
    const pad = interpolate(filterRevealProgress.value, [0, 1], [0, titleBalanceTargetPadding], 'clamp');
    return pad > 0 ? { paddingLeft: 8 + pad } : { paddingLeft: 8 };
  }, [titleBalanceTargetPadding]);

  /** 顶栏筛选图标按钮：始终作为右上角胶囊内的独立一格（无单独圆圈底色/阴影），复用原有筛选状态与弹层/菜单。 */
  const displayedFilterKind = showHeaderFilterButton ? currentFilterKind : lastFilterKind;
  const headerFilterControl = useMemo(() => {
    if (!filterCapsuleMounted || !displayedFilterKind) return null;
    if (displayedFilterKind === 'task') {
      const iconColor = taskFilterActive ? colors.primary : colors.textSecondary;
      if (capsuleUsesSystemPress) {
        return (
          <Pressable
            testID="today-header-filter-button"
            style={({ pressed }) => [
              styles.headerCapsuleSegment,
              pressed && styles.headerCapsuleIconPressed,
            ]}
            onPress={() => {
              if (showHeaderFilterRef.current) setFilterVisible(true);
            }}
            accessible
            accessibilityRole="button"
            accessibilityLabel="任务筛选"
            accessibilityHint="打开今日任务筛选面板"
          >
            <Ionicons name="filter-outline" size={20} color={iconColor} />
          </Pressable>
        );
      }
      return (
        <AnimatedCircleButton
          style={styles.headerCapsuleSegment}
          onPress={() => {
            if (showHeaderFilterRef.current) setFilterVisible(true);
          }}
          iosForceWorklet
          pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
        >
          <View
            testID="today-header-filter-button"
            style={styles.headerCapsuleSegment}
            accessible
            accessibilityRole="button"
            accessibilityLabel="任务筛选"
            accessibilityHint="打开今日任务筛选面板"
          >
            <Ionicons name="filter-outline" size={20} color={iconColor} />
          </View>
        </AnimatedCircleButton>
      );
    }
    if (displayedFilterKind === 'pinClear') {
      const clearCollapsed = () => {
        if (!showHeaderFilterRef.current) return;
        setShowCollapsedPins(false);
        pinFilterMenuOpenSV.value = 0;
      };
      if (capsuleUsesSystemPress) {
        return (
          <Pressable
            testID="today-header-filter-clear-button"
            style={({ pressed }) => [
              styles.headerCapsuleSegment,
              pressed && styles.headerCapsuleIconPressed,
            ]}
            onPress={clearCollapsed}
            accessible
            accessibilityRole="button"
            accessibilityLabel="恢复 Pin 对话正常显示"
            accessibilityHint="当前包含折叠，点按恢复正常显示"
          >
            <Ionicons name="close-circle" size={22} color={colors.primary} />
          </Pressable>
        );
      }
      return (
        <AnimatedCircleButton
          style={styles.headerCapsuleSegment}
          onPress={clearCollapsed}
          iosForceWorklet
          pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
        >
          <View
            testID="today-header-filter-clear-button"
            style={styles.headerCapsuleSegment}
            accessible
            accessibilityRole="button"
            accessibilityLabel="恢复 Pin 对话正常显示"
            accessibilityHint="当前包含折叠，点按恢复正常显示"
          >
            <Ionicons name="close-circle" size={22} color={colors.primary} />
          </View>
        </AnimatedCircleButton>
      );
    }
    if (Platform.OS === 'ios') {
      /* iOS（含 iOS 26 玻璃胶囊与 iOS<26 自绘胶囊）：均使用原生 MenuView 锚定在该格上，
       * 避免在 BouncyGlassCard 内套一层 BouncyButtonNative 画出多余玻璃圆圈。 */
      return (
        <MenuView
          testID="today-header-filter-button"
          title=""
          actions={pinFilterMenuActions as unknown as any[]}
          onPressAction={onHeaderPinFilterMenuAction}
          onOpenMenu={onHeaderPinFilterMenuOpen}
          onCloseMenu={onHeaderPinFilterMenuClose}
          shouldOpenOnLongPress={false}
        >
          <View
            testID="today-header-filter-icon"
            style={[
              styles.headerCapsuleSegment,
              headerPinFilterMenuPressed && styles.headerCapsuleIconPressed,
            ]}
            accessible
            accessibilityRole="button"
            accessibilityLabel="筛选 Pin 对话"
            accessibilityHint="选择正常显示或包含折叠"
          >
            <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
          </View>
        </MenuView>
      );
    }
    return (
      <View ref={headerPinFilterBtnRef} collapsable={false} style={styles.headerCapsuleSegment}>
        <AnimatedCircleButton
          style={styles.headerCapsuleSegment}
          onPress={() => {
            if (showHeaderFilterRef.current) openAndroidHeaderPinFilterMenu();
          }}
          pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
        >
          <View
            testID="today-header-filter-button"
            style={styles.headerCapsuleSegment}
            accessible
            accessibilityRole="button"
            accessibilityLabel="筛选 Pin 对话"
            accessibilityHint="选择正常显示或包含折叠"
          >
            <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
          </View>
        </AnimatedCircleButton>
      </View>
    );
  }, [
    capsuleUsesSystemPress,
    colors.primary,
    colors.textSecondary,
    displayedFilterKind,
    filterCapsuleMounted,
    headerPinFilterMenuPressed,
    onHeaderPinFilterMenuAction,
    onHeaderPinFilterMenuClose,
    onHeaderPinFilterMenuOpen,
    openAndroidHeaderPinFilterMenu,
    pinFilterMenuActions,
    pinFilterMenuOpenSV,
    styles.headerCapsuleIconPressed,
    styles.headerCapsuleSegment,
    taskFilterActive,
  ]);
  const pinSectionHeaderStyle = useMemo(
    () => [styles.sectionRow, styles.pinSectionRow],
    [styles.pinSectionRow, styles.sectionRow],
  );

  const taskSectionHeader = (
    <View style={styles.taskHeaderWrap}>
      {isAheadOfToday ? (
        <TouchableOpacity accessibilityRole="button" style={styles.panelLink} onPress={cancelAheadOfToday}>
          <Text style={styles.aheadHint}>预览明日 · 点取消</Text>
        </TouchableOpacity>
      ) : null}
      <View style={styles.sectionRow} onLayout={handleTaskSectionRowLayout} testID="today-task-section-row">
        <Text style={styles.sectionTitle}>进行中 · {filteredTodayTasks.length} 个任务</Text>
        <View style={styles.taskSectionActions} onLayout={handleTaskSectionActionsLayout} testID="today-task-section-actions">
          <TouchableOpacity accessibilityRole="button" accessibilityLabel="任务日历" onPress={onCalendarPress} style={styles.filterBtn}>
            <Ionicons name="calendar-outline" size={20} color={colors.textSecondary} />
          </TouchableOpacity>
          <TouchableOpacity
            testID="today-inline-task-filter-button"
            onLayout={handleTaskInlineFilterLayout}
            accessibilityRole="button"
            accessibilityLabel="任务筛选"
            onPress={() => setFilterVisible(true)}
            style={styles.filterBtn}
          >
            <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
          </TouchableOpacity>
        </View>
      </View>
      {errorMessage && filteredTodayTasks.length > 0 ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText}>{errorMessage}</Text>
        </View>
      ) : null}
    </View>
  );

  /** iOS 列表头（保持既有单列表结构不变）；Android 使用下方双保活面板，避免切 Tab 拆建任务行与 Pin 行。 */
  const ListHeader = hasBusinessHeader ? (
    <View style={showPinHeader ? styles.pinHeaderWrap : styles.taskHeaderWrap}>
      {hasPins ? (
        <View
          style={showPinHeader ? undefined : styles.hiddenKeepAlive}
          pointerEvents={showPinHeader ? 'auto' : 'none'}
          accessibilityElementsHidden={!showPinHeader}
          importantForAccessibility={showPinHeader ? 'auto' : 'no-hide-descendants'}
        >
          <PinnedConversationsSection
            items={pinnedItems}
            controller={pinController}
            swipeController={swipeController}
            headerStyle={pinSectionHeaderStyle}
            titleStyle={styles.sectionTitle}
            headerRight={pinFilterControl}
            onHeaderLayout={handlePinHeaderLayout}
            onHeaderRightLayout={handlePinInlineFilterLayout}
            showWhenEmpty
            emptyHint={null}
          />
        </View>
      ) : null}
      {showTaskPanel ? (
        <>
          {isAheadOfToday ? (
            <TouchableOpacity accessibilityRole="button" style={styles.panelLink} onPress={cancelAheadOfToday}>
              <Text style={styles.aheadHint}>预览明日 · 点取消</Text>
            </TouchableOpacity>
          ) : null}
          <View style={styles.sectionRow} onLayout={handleTaskSectionRowLayout} testID="today-task-section-row">
            <Text style={styles.sectionTitle}>进行中 · {filteredTodayTasks.length} 个任务</Text>
            <View style={styles.taskSectionActions} onLayout={handleTaskSectionActionsLayout} testID="today-task-section-actions">
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="任务日历" onPress={onCalendarPress} style={styles.filterBtn}>
                <Ionicons name="calendar-outline" size={20} color={colors.textSecondary} />
              </TouchableOpacity>
              <TouchableOpacity
                testID="today-inline-task-filter-button"
                onLayout={handleTaskInlineFilterLayout}
                accessibilityRole="button"
                accessibilityLabel="任务筛选"
                onPress={() => setFilterVisible(true)}
                style={styles.filterBtn}
              >
                <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
              </TouchableOpacity>
            </View>
          </View>
          {errorMessage && filteredTodayTasks.length > 0 ? (
            <View style={styles.errorBar}>
              <Text style={styles.errorText}>{errorMessage}</Text>
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  ) : null;

  const isPinLoadingRaw = pinIds.length === 0 && convPending && !convError;
  const isTaskLoadingRaw = localTaskOrder.length === 0 && taskLoading && !errorMessage;
  const isPinCenteredEmpty = pinnedItems.length === 0 && !isPinLoadingRaw;
  const isTaskCenteredEmpty = localTaskOrder.length === 0 && !isTaskLoadingRaw;
  const isPinLoading = showPinPanel && isPinLoadingRaw;
  const isTaskLoadingState = showTaskPanel && isTaskLoadingRaw;
  const isPinEmpty = showPinPanel && pinnedItems.length === 0;
  const isTaskEmpty = showTaskPanel && localTaskOrder.length === 0;
  const isBusinessEmpty = isPinEmpty || isTaskEmpty;
  const isBusinessCenteredEmpty = isBusinessEmpty && !isPinLoading && !isTaskLoadingState;

  const pinEmptyComponent = (() => {
    if (pinnedItems.length > 0) return null;
    if (pinIds.length === 0) {
      if (convPending && !convError) {
        return (
          <ConversationListSkeleton
            testID="today-pin-loading-state"
            count={5}
          />
        );
      }
      if (convError) {
        return (
          <ListEmptyState
            testID="today-pin-error-state"
            tone="error"
            title="置顶对话加载失败"
            description={convError}
            action={{
              label: '重试',
              testID: 'today-pin-retry-button',
              onPress: () => void refreshConversations({ reset: true }),
            }}
          />
        );
      }
      return (
        <ListEmptyState
          testID="today-pin-empty-state"
          icon="pin-outline"
          title="暂无置顶对话"
          description="长按任意对话可置顶到这里，方便随时继续"
        />
      );
    }
    if (collapsedPinIds.length > 0 && !showCollapsedPins) {
      return (
        <ListEmptyState
          testID="today-pin-collapsed-empty-state"
          titleTestID="pinned-empty-hint"
          icon="eye-off-outline"
          title={`已折叠 ${collapsedPinIds.length} 个 Pin 对话`}
          description="可展开查看，或点击右上角筛选切换"
          action={{
            label: '显示已折叠的对话',
            testID: 'today-pin-show-collapsed-button',
            onPress: () => {
              setShowCollapsedPins(true);
              pinFilterMenuOpenSV.value = 0;
            },
          }}
        />
      );
    }
    return (
      <ListEmptyState
        testID="today-pin-unavailable-state"
        icon="pin-outline"
        title="暂无可显示的置顶对话"
        description="已置顶的对话可能已归档或暂不可用"
      />
    );
  })();

  const taskEmptyComponent = (() => {
    if (localTaskOrder.length > 0) return null;
    if (taskLoading && !errorMessage) {
      return (
        <TaskListSkeleton
          testID="today-task-loading-state"
          count={4}
        />
      );
    }
    if (errorMessage) {
      return (
        <ListEmptyState
          testID="today-task-error-state"
          tone="error"
          title="任务加载失败"
          description={errorMessage}
          action={{
            label: '重试',
            testID: 'today-task-retry-button',
            onPress: () => {
              clearError();
              void loadTasks(true);
            },
          }}
        />
      );
    }
    if (allDoingTodayCount > 0) {
      return (
        <ListEmptyState
          testID="today-task-filter-empty-state"
          icon="funnel-outline"
          title="当前筛选条件下无进行中任务"
          description="调整状态筛选后可查看全部进行中任务"
          action={{
            label: '重置筛选',
            testID: 'today-task-reset-filter-button',
            onPress: () => setStatusLevel(3),
          }}
        />
      );
    }
    return (
      <ListEmptyState
        testID="today-task-empty-state"
        icon="checkmark-done-outline"
        title="暂无进行中的任务"
        description={
          isAheadOfToday
            ? '明日暂无标记为进行中的任务'
            : '标记为进行中的今日任务会显示在这里'
        }
        action={
          isAheadOfToday
            ? {
                label: '返回今日',
                testID: 'today-task-return-today-button',
                onPress: cancelAheadOfToday,
              }
            : null
        }
      />
    );
  })();

  const businessEmptyComponent = showPinPanel
    ? pinEmptyComponent
    : showTaskPanel
      ? taskEmptyComponent
      : null;

  const searchRows = search.searching ? search.visibleRows : EMPTY_CONVERSATION_ROWS;

  const renderSearchItem = useCallback(
    ({ item }: { item: ConversationListItem }) => (
      <NormalConversationMenuRow
        rowId={`search:${item.id}`}
        testID={`search-conv-row-${item.id}`}
        item={buildMenuItemData(item, 'normal')}
        controller={pinController}
        swipeController={swipeController}
      />
    ),
    [buildMenuItemData, pinController, swipeController],
  );

  /* ---------- 渲染 ---------- */
  if (!session) {
    return (
      <View style={styles.centered}>
        <Text style={styles.placeholderText}>请先登录</Text>
      </View>
    );
  }

  const searchStatus = searchIndexError
    ? '索引更新失败，结果可能不完整。'
    : search.incomplete ? '部分对话标题无法解密，结果可能不完整。' : null;
  const renderSearchProgress = (label: string, done: number, total: number) => (
    <View
      style={styles.searchProgress}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, now: done, max: total, text: `${done} / ${total} 条` }}
    >
      <Text style={styles.searchProgressLabel}>{label} · {done} / {total} 条</Text>
      <View style={styles.searchProgressTrack}>
        <View style={[styles.searchProgressFill, { width: `${100 * done / total}%` }]} />
      </View>
    </View>
  );

  const renderSearchHeaderRow = () => (
    <View style={styles.sectionRow}>
      <Text
        style={[styles.sectionTitle, styles.searchTitle]}
        numberOfLines={1}
        accessibilityRole="header"
        accessibilityLabel="搜索对话"
      >搜索对话</Text>
      {search.rows.length > 0 ? (
        <Text style={styles.searchStatus} accessibilityLiveRegion="polite">{search.rows.length} 个结果</Text>
      ) : null}
    </View>
  );

  const renderSearchEmpty = () => {
    if (!searchPresentationReady) return null;
    if (searchBusy) return searchProgress;
    if (searchIndexError) {
      return (
        <ListEmptyState
          testID="today-search-error-state"
          fill={false}
          compact
          tone="error"
          title="搜索索引更新失败"
          description="无法完成全部对话检索，请稍后重试"
          action={
            !indexProgress
              ? {
                  label: '重试',
                  testID: 'today-search-retry-button',
                  onPress: () => void ensureFresh(),
                }
              : null
          }
        />
      );
    }
    if (!search.searching) {
      return (
        <ListEmptyState
          testID="today-search-standby-state"
          fill={false}
          compact
          icon="search-outline"
          title="输入关键词搜索对话"
        />
      );
    }
    if (search.incomplete) {
      return (
        <ListEmptyState
          testID="today-search-incomplete-empty-state"
          fill={false}
          compact
          icon="search-outline"
          title="当前可解密对话中无匹配结果"
          description="部分对话标题尚未解密，可尝试更换关键词"
          action={{
            label: '清空搜索',
            testID: 'today-search-clear-button',
            onPress: () => setSearchQuery(''),
          }}
        />
      );
    }
    return (
      <ListEmptyState
        testID="today-search-no-results-state"
        fill={false}
        compact
        icon="search-outline"
        title="没有匹配的对话"
        description="试试更换关键词或检查拼写"
        action={{
          label: '清空搜索',
          testID: 'today-search-clear-button',
          onPress: () => setSearchQuery(''),
        }}
      />
    );
  };

  const indexStatus = !showIndexProgress ? null : indexProgress?.phase === 'preparing' ? (
    <View style={styles.searchProgress} accessible accessibilityRole="progressbar" accessibilityLabel="正在准备搜索索引">
      <ActivityIndicator size="small" color={colors.primary} />
      <Text style={styles.searchProgressLabel}>正在准备搜索索引…</Text>
    </View>
  ) : indexProgress?.phase === 'updating'
    ? renderSearchProgress('正在更新搜索索引', indexProgress.done, indexProgress.total) : null;
  const scanStatus = search.progress
    ? renderSearchProgress('正在扫描本机', search.progress.checked, search.progress.total) : null;
  const searchProgress = indexStatus || scanStatus ? (
    <View style={styles.searchProgressGroup}>
      {indexStatus}
      {scanStatus}
    </View>
  ) : null;

  const showSearchHeader = searchRows.length > 0 ||
    (searchPresentationReady && (search.searching || searchBusy || Boolean(searchIndexError)));
  const searchHeader = showSearchHeader ? (
    <View style={styles.footerWrap}>
      {renderSearchHeaderRow()}
      {searchRows.length > 0 ? searchProgress : null}
      {searchRows.length > 0 && searchStatus ? (
        <View style={styles.errorBar}>
          <Text style={styles.errorText} accessibilityLiveRegion="polite">{searchStatus}</Text>
          {searchIndexError && !indexProgress ? (
            <TouchableOpacity accessibilityRole="button" onPress={() => void ensureFresh()}>
              <Text style={styles.errorText}>重试</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}
    </View>
  ) : null;

  const searchFooter = searchRows.length > 0 ? (
    <>
      {search.searching && search.hasMore ? (
        <TouchableOpacity style={styles.convLoading} accessibilityRole="button" onPress={search.loadMore}>
          <Text style={styles.searchStatus}>显示更多结果</Text>
        </TouchableOpacity>
      ) : null}
      <View style={styles.conversationFooterSpace} />
    </>
  ) : null;

  const handleTaskDragBegin = useCallback(() => {
    swipeController.closeOpenRow();
    pinController.dismissMenu();
  }, [pinController, swipeController]);

  const handleTaskDragEnd = useCallback(({ data }: { data: ListRow[] }) => {
    setLocalTaskOrder(data);
  }, []);

  const handleListTouchStart = useCallback(
    (e: Parameters<typeof swipeController.handleOutsideTouchStart>[0]) => {
      Keyboard.dismiss();
      swipeController.handleOutsideTouchStart(e);
    },
    [swipeController],
  );

  const handleListScrollBeginDrag = useCallback(() => {
    swipeController.closeOpenRow();
    pinController.dismissMenu();
  }, [pinController, swipeController]);

  const renderTaskItem = useCallback(
    ({ item, drag }: { item: ListRow; drag: () => void }) => (
      <TaskRow
        task={item}
        showProjectName={showProjectName}
        showTimeLabel={showTimeLabels}
        projectName={item.project_id ? projectNameById.get(item.project_id) : undefined}
        onPressTask={onTaskPress}
        onToggleTaskCompletion={toggleTaskCompletion}
        drag={drag}
      />
    ),
    [onTaskPress, projectNameById, showProjectName, showTimeLabels, toggleTaskCompletion],
  );

  /* SafeAreaView edges 去掉 'bottom'：改用手动 paddingBottom = bottomInset（native 同步、首帧即正确），
   * 避免 SafeAreaView 吃 safe-area 首帧 0 的 insets 导致"先贴底后上移"闪。bottomInset 在 iOS 仍跟随
   * insets.bottom（键盘弹起时归 0、padding 自动消失，行为不变）。 */
  return (
    <ConversationSwipeProvider controller={swipeController}>
    <SafeAreaView
      style={[styles.container, { paddingBottom: bottomInset }]}
      edges={[]}
      onTouchStart={swipeController.handleOutsideTouchStart}
      /* iPad 侧栏模式下筛选菜单按主区 pane 宽定位。 */
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        const h = e.nativeEvent.layout.height;
        if (w > 0 && w !== containerWidth) setContainerWidth(w);
        if (h > 0 && h !== viewportHeightRef.current) {
          viewportHeightRef.current = h;
          syncHeaderFilterVisibilityRef.current();
        }
      }}
    >
    <View style={styles.kavInner} pointerEvents="box-none">
      {/* 顶部 header（绝对定位，blur 背景） */}
      <Animated.View
        testID="today-top-bar"
        onLayout={handleTopBarLayout}
        style={[styles.topBar, { paddingTop: insets.top + 8 }, businessContentTransition]}
        pointerEvents={showHeader ? 'box-none' : 'none'}
        accessibilityElementsHidden={!showHeader}
        importantForAccessibility={showHeader ? 'auto' : 'no-hide-descendants'}
      >
        <BlurHeaderBackground
          style={StyleSheet.absoluteFill}
          topSolidHeight={insets.top + 8}
          gradientBaseHex={colors.chatScreenBackground}
        />
        <HamburgerButton />
        <Animated.View
          testID="today-top-bar-center"
          style={[styles.topBarCenter, topBarCenterBalanceStyle]}
          pointerEvents="box-none"
        >
          <Text
            testID="today-top-bar-title"
            style={styles.todayTitle}
            numberOfLines={1}
            ellipsizeMode="tail"
            onLayout={(e) => {
              const w = Math.ceil(e.nativeEvent.layout.width);
              if (!showHeaderFilterButton && w > 0 && w !== measuredTitleWidth) {
                setMeasuredTitleWidth(w);
              }
            }}
          >
            {formatTodayDate(todayDate, timeZone)}
          </Text>
        </Animated.View>
        <View style={styles.topBarRightSlot} testID="today-header-right-actions">
          {!headerCapsuleMode ? (
            IS_IOS_LIQUID_GLASS ? (
              <AnimatedCircleButton
                style={styles.headerCircleBtn}
                menuActions={headerMenuActions}
                onMenuAction={onHeaderMenuAction}
                onMenuWillShow={openNativeAnchoredMenu}
                onMenuDidDismiss={onNativeMenuClose}
                iosSfSymbol={{ name: 'ellipsis', size: 16, color: colors.textSecondary }}
              >
                <View accessible accessibilityRole="button" accessibilityLabel="今日菜单">
                  <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
                </View>
              </AnimatedCircleButton>
            ) : Platform.OS === 'ios' ? (
              <MenuView
                actions={headerMenuActions}
                onPressAction={event => onHeaderMenuAction(event.nativeEvent.event)}
                onOpenMenu={openNativeAnchoredMenu}
                onCloseMenu={onNativeMenuClose}
              >
                <View style={styles.headerCircleBtn} accessible accessibilityRole="button" accessibilityLabel="今日菜单">
                  <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
                </View>
              </MenuView>
            ) : (
              <Animated.View style={androidHeaderMenuTriggerAnimStyle}>
                <AnimatedCircleButton style={styles.headerCircleBtn} onPress={openHeaderPopover}>
                  <View accessible accessibilityRole="button" accessibilityLabel="今日菜单">
                    <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
                  </View>
                </AnimatedCircleButton>
              </Animated.View>
            )
          ) : (() => {
            const capsuleMenuTrigger = Platform.OS === 'ios' ? (
              <MenuView
                testID="today-header-menu-button"
                title=""
                actions={headerMenuViewActions as unknown as any[]}
                onPressAction={event => {
                  setHeaderCapsuleMenuPressed(false);
                  onHeaderMenuAction(event.nativeEvent.event);
                }}
                onOpenMenu={onHeaderCapsuleMenuOpen}
                onCloseMenu={onHeaderCapsuleMenuClose}
                shouldOpenOnLongPress={false}
              >
                <View
                  testID="today-header-menu-icon"
                  style={[
                    styles.headerCapsuleSegment,
                    headerCapsuleMenuPressed && styles.headerCapsuleIconPressed,
                  ]}
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel="今日菜单"
                >
                  <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
                </View>
              </MenuView>
            ) : (
              <Animated.View style={androidHeaderMenuTriggerAnimStyle}>
                <AnimatedCircleButton
                  style={styles.headerCapsuleSegment}
                  onPress={openHeaderPopover}
                  pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
                >
                  <View
                    testID="today-header-menu-button"
                    style={styles.headerCapsuleSegment}
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel="今日菜单"
                  >
                    <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
                  </View>
                </AnimatedCircleButton>
              </Animated.View>
            );
            const capsuleChildren = (
              <>
                <Animated.View
                  testID="today-header-filter-slot"
                  style={[styles.headerCapsuleAnimatedSlot, filterSlotAnimStyle]}
                  pointerEvents={showHeaderFilterButton ? 'auto' : 'none'}
                  accessibilityElementsHidden={!showHeaderFilterButton}
                  importantForAccessibility={showHeaderFilterButton ? 'auto' : 'no-hide-descendants'}
                >
                  {headerFilterControl}
                  <View style={styles.headerCapsuleDivider} />
                </Animated.View>
                {capsuleMenuTrigger}
              </>
            );
            return IS_IOS_LIQUID_GLASS ? (
              <TodayAnimatedGlassCard
                testID="today-header-capsule"
                style={[styles.headerGlassCapsule, filterCapsuleGrowStyle]}
                cornerRadius={HEADER_CIRCLE_BTN_SIZE / 2}
                interactive
              >
                {capsuleChildren}
              </TodayAnimatedGlassCard>
            ) : (
              <Animated.View
                testID="today-header-capsule"
                style={[styles.headerCapsule, filterCapsuleGrowStyle]}
              >
                {capsuleChildren}
              </Animated.View>
            );
          })()}
        </View>
      </Animated.View>

      {/* Keep the business list and its scroll state underneath the search surface. */}
      <Animated.View
        style={[styles.kavInner, businessContentTransition]}
        pointerEvents={searchActive ? 'none' : 'auto'}
        accessibilityElementsHidden={searchActive}
        importantForAccessibility={searchActive ? 'no-hide-descendants' : 'auto'}
      >
        {Platform.OS === 'android' ? (
          /* Android 双业务面板常驻保活 + UI 线程 GPU opacity 切换：切「对话 ↔ 任务」
           * 不再卸载/冷挂载 15+ TaskRow 或反复 display:none 重排 Pin 列表，彻底消除切 Tab 动画卡顿。 */
          <View style={styles.kavInner}>
            <Animated.View
              testID="today-android-pins-pane"
              style={[
                StyleSheet.absoluteFill,
                { zIndex: showPinPanel ? 1 : 0 },
                androidPinPaneStyle,
              ]}
              pointerEvents={showPinPanel ? 'auto' : 'none'}
              accessibilityElementsHidden={!showPinPanel}
              importantForAccessibility={showPinPanel ? 'auto' : 'no-hide-descendants'}
            >
              <ScrollView
                ref={androidPinScrollRef}
                testID="today-android-pins-scroll"
                style={styles.kavInner}
                showsVerticalScrollIndicator={false}
                keyboardDismissMode="on-drag"
                onTouchStart={handleListTouchStart}
                onScrollBeginDrag={handleListScrollBeginDrag}
                onScroll={handleAndroidPinScroll}
                scrollEventThrottle={16}
                refreshControl={
                  <RefreshControl
                    refreshing={refreshing}
                    onRefresh={onRefresh}
                    colors={[colors.primary]}
                    tintColor={colors.primary}
                    progressViewOffset={headerHeight}
                  />
                }
                contentContainerStyle={[
                  styles.listContent,
                  isPinCenteredEmpty && styles.emptyListContent,
                  { paddingTop: headerHeight + (hasPins ? TODAY_PIN_HEADER_TOP_GAP : TODAY_LIST_TOP_GAP) },
                ]}
              >
                {hasPins ? (
                  <View style={styles.pinHeaderWrap}>
                    <PinnedConversationsSection
                      items={pinnedItems}
                      controller={pinController}
                      swipeController={swipeController}
                      headerStyle={pinSectionHeaderStyle}
                      titleStyle={styles.sectionTitle}
                      headerRight={pinFilterControl}
                      onHeaderLayout={handlePinHeaderLayout}
                      onHeaderRightLayout={handlePinInlineFilterLayout}
                      showWhenEmpty
                      emptyHint={null}
                    />
                  </View>
                ) : null}
                {pinEmptyComponent}
              </ScrollView>
            </Animated.View>
            <Animated.View
              testID="today-android-tasks-pane"
              style={[
                StyleSheet.absoluteFill,
                { zIndex: showTaskPanel ? 1 : 0 },
                androidTaskPaneStyle,
              ]}
              pointerEvents={showTaskPanel ? 'auto' : 'none'}
              accessibilityElementsHidden={!showTaskPanel}
              importantForAccessibility={showTaskPanel ? 'auto' : 'no-hide-descendants'}
            >
              <DraggableFlatList<ListRow>
                ref={draggableListRef as never}
                containerStyle={{ flex: 1 }}
                data={localTaskOrder}
                keyExtractor={(item) => item.id}
                onDragBegin={handleTaskDragBegin}
                onDragEnd={handleTaskDragEnd}
                onTouchStart={handleListTouchStart}
                onScrollBeginDrag={handleListScrollBeginDrag}
                onScrollOffsetChange={handleAndroidTaskScrollOffsetChange}
                keyboardDismissMode="on-drag"
                ListHeaderComponent={taskSectionHeader}
                ListFooterComponent={showEndToday ? (
                  <View style={styles.taskActionRow}>
                    <AnimatedCircleButton iosForceWorklet style={styles.endTodayBtn} onPress={endToday}>
                      <Text style={styles.endTodayText}>结束今天</Text>
                    </AnimatedCircleButton>
                  </View>
                ) : null}
                ListEmptyComponent={taskEmptyComponent}
                renderItem={renderTaskItem}
                showsVerticalScrollIndicator={false}
                refreshControl={
                  <RefreshControl
                    refreshing={refreshing}
                    onRefresh={onRefresh}
                    colors={[colors.primary]}
                    tintColor={colors.primary}
                    progressViewOffset={headerHeight}
                  />
                }
                contentContainerStyle={[
                  styles.listContent,
                  isTaskCenteredEmpty && styles.emptyListContent,
                  { paddingTop: headerHeight + TODAY_LIST_TOP_GAP },
                ]}
              />
            </Animated.View>
          </View>
        ) : (
          <DraggableFlatList<ListRow>
            ref={draggableListRef as never}
            containerStyle={{ flex: 1 }}
            data={showTaskPanel ? localTaskOrder : EMPTY_TASK_ROWS}
            keyExtractor={(item) => item.id}
            onDragBegin={handleTaskDragBegin}
            onDragEnd={handleTaskDragEnd}
            /* 任何 list 区域的 touchStart 都让输入框失焦并收起展开的对话左滑项 —— tap 跟滚动都从 touchStart 起步,
             * 覆盖两种交互。keyboardDismissMode 是 RN 内置的滚动 dismiss 双保险（特别是 iOS
             * 上的 interactive dismiss）。 */
            onTouchStart={handleListTouchStart}
            onScrollBeginDrag={handleListScrollBeginDrag}
            keyboardDismissMode="on-drag"
            ListHeaderComponent={ListHeader}
            ListFooterComponent={showTaskPanel && showEndToday ? (
              <View style={styles.taskActionRow}>
                <AnimatedCircleButton iosForceWorklet style={styles.endTodayBtn} onPress={endToday}>
                  <Text style={styles.endTodayText}>结束今天</Text>
                </AnimatedCircleButton>
              </View>
            ) : null}
            ListEmptyComponent={businessEmptyComponent}
            renderItem={renderTaskItem}
            onScrollOffsetChange={handleIosScrollOffsetChange}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                colors={[colors.primary]}
                tintColor={colors.primary}
                progressViewOffset={undefined}
              />
            }
            contentContainerStyle={[
              styles.listContent,
              isBusinessCenteredEmpty && styles.emptyListContent,
              { paddingTop: businessListPaddingTop },
            ]}
          />
        )}
      </Animated.View>

      <KeyboardAvoidingView
        style={StyleSheet.absoluteFill}
        pointerEvents="box-none"
        behavior="padding"
        keyboardVerticalOffset={0}
      >
      <View style={styles.kavInner} pointerEvents="box-none">
      {searchActive ? (
        <Animated.View
          collapsable={false}
          style={[styles.searchContentPane, searchContentTransition]}
          pointerEvents={searchReady && !searchClosing ? 'auto' : 'none'}
          accessibilityElementsHidden={!searchReady || searchClosing}
          importantForAccessibility={searchReady && !searchClosing ? 'auto' : 'no-hide-descendants'}
        >
          <Animated.FlatList<ConversationListItem>
            data={searchRows}
            keyExtractor={item => item.id}
            renderItem={renderSearchItem}
            initialNumToRender={6}
            maxToRenderPerBatch={6}
            windowSize={5}
            ListHeaderComponent={searchHeader}
            ListFooterComponent={searchFooter}
            ListEmptyComponent={
              <View style={styles.searchEmptyContent}>
                {renderSearchEmpty()}
              </View>
            }
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            onScrollBeginDrag={() => {
              swipeController.closeOpenRow();
              pinController.dismissMenu();
            }}
            onScroll={Platform.OS === 'ios' ? handleSearchScroll : undefined}
            scrollEventThrottle={16}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                colors={[colors.primary]}
                tintColor={colors.primary}
                progressViewOffset={Platform.OS === 'android' ? insets.top : undefined}
              />
            }
            contentContainerStyle={[
              styles.listContent,
              searchRows.length === 0 && {
                flexGrow: 1,
                // KeyboardAvoidingView removes the keyboard area. Reserve the floating
                // search field and its larger resting gap for the no-IME case.
                paddingBottom: COMPOSER_PILL_SIZE + Math.max(12, searchRestingGap) + 12,
              },
              { paddingTop: insets.top + 8 },
            ]}
          />
        </Animated.View>
      ) : null}

      {Platform.OS === 'ios' ? (
        <View
          style={[styles.refreshIndicatorFixed, { top: listTopInset }]}
          pointerEvents="none"
        >
          <PullToRefreshRing
            pullDistance={pullDistanceShared}
            refreshing={refreshingShared}
            threshold={PULL_RING_THRESHOLD}
            refreshingState={refreshing}
            color={colors.primary}
          />
        </View>
      ) : null}

      {/* 底栏背后的渐变 fade，跟顶部 BlurHeaderBackground 镜像：底端是 safe-area solid
          挡块，往上是 0.05→0.98 alpha 渐变，让滚动列表滚到搜索框下方时被柔化遮挡而不是
          硬切。独立 overlay（不放进 searchWrap）以便 fade 高度可以盖过 searchRow，扩展
          到 searchWrap 上方而不挤掉 searchRow 自身的位置。
          套一层 wrapper 持有 bottom+height —— 直接把 bottom/height 透传给 BlurFooterBackground
          会跟它内部的 absoluteFill (含 top:0) 冲突，Yoga 让 top 赢导致 overlay 被吸到屏顶。 */}
      <Animated.View
        style={[
          styles.bottomFade,
          /* height = FADE_TOP_ABOVE_KAV + FADE_BOTTOM_BELOW_KAV，跟 kbBottomFadeStyle 配对：
           * - bottom = -FADE_BOTTOM_BELOW_KAV → wrapper 底端在 kavInner 下方 N pt
           * - 总高 = wrapper 顶端到底端的距离 = FADE_TOP_ABOVE_KAV - (-FADE_BOTTOM_BELOW_KAV)
           *   = FADE_TOP_ABOVE_KAV + FADE_BOTTOM_BELOW_KAV
           * 所以调 FADE_TOP_ABOVE_KAV 只影响 fade 顶端位置；调 FADE_BOTTOM_BELOW_KAV 只影响底端。 */
          { height: FADE_TOP_ABOVE_KAV + FADE_BOTTOM_BELOW_KAV, bottom: -FADE_BOTTOM_BELOW_KAV },
        ]}
        pointerEvents="none"
      >
        <BlurFooterBackground
          bottomSolidHeight={FADE_SOLID_HEIGHT}
          gradientBaseHex={colors.chatScreenBackground}
        />
      </Animated.View>

      <Animated.View
        pointerEvents={searchBarInteractive ? 'auto' : 'box-none'}
        accessibilityElementsHidden={!searchBarInteractive}
        importantForAccessibility={searchBarInteractive ? 'auto' : 'no-hide-descendants'}
        style={[
          styles.searchWrap,
          { bottom: searchRestingGap },
          searchWrapStyle,
        ]}
      >
        <View style={styles.searchRow}>
          <View style={styles.searchInputAnim}>
            {IS_IOS_LIQUID_GLASS ? (
              <BouncyGlassCard
                style={[styles.searchInputBoxGlass, styles.searchInputBoxFill]}
                cornerRadius={COMPOSER_CARD_RADIUS}
                interactive
                /* 整个胶囊点哪都进输入态 —— TextInput 物理区域比胶囊小（左边 icon 占
                   一部分），点 icon 区或左边空白本来 TextInput 抓不到 focus。BouncyGlassCard
                   自己的 UITapGestureRecognizer 已经 cancelsTouchesInView=NO，touch 仍可正常
                   传给 TextInput；onPress 也让胶囊的空白区域可以聚焦。 */
                onPress={onSearchPress}
              >
                <Ionicons name="search" size={18} color={colors.textMuted} />
                <View style={styles.searchInputTextWrap} pointerEvents={searchEditable ? 'auto' : 'none'}>
                  <TextInput
                    ref={searchInputRef}
                    style={styles.searchInput}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    editable={searchEditable}
                    accessible={showSearchBar}
                    accessibilityLabel="搜索对话"
                    onLayout={syncSearchInputTarget}
                    onFocus={onSearchFocus}
                    onSubmitEditing={Keyboard.dismiss}
                    placeholder="搜索对话"
                    placeholderTextColor={colors.placeholder}
                    returnKeyType="search"
                  />
                </View>
              </BouncyGlassCard>
            ) : (
              /* Android 路径胶囊按下放大：用 RN raw onTouch* 而非 RNGH（gesture 在
               * EditText activate native gesture 后会被 cancel → spring 提前 down，
               * 按住无法保持放大）。raw onTouch* 独立于 responder system / gesture
               * ownership，child EditText cursor placement / 选词不受影响。 */
              <Animated.View
                /* collapsable={false}：保证 host view 不被 Yoga fold 进 parent,
                 * raw onTouch* event 才能稳定 dispatch 到这一层。 */
                collapsable={false}
                style={[styles.searchInputBox, styles.searchInputBoxFill, searchBoxPressAnimStyle]}
                onTouchStart={onSearchBoxTouchStart}
                onTouchEnd={onSearchBoxTouchEnd}
                onTouchCancel={onSearchBoxTouchCancel}
              >
                <Ionicons name="search" size={18} color={colors.textMuted} />
                <View style={styles.searchInputTextWrap} pointerEvents={searchEditable ? 'auto' : 'none'}>
                  <TextInput
                    ref={searchInputRef}
                    style={styles.searchInput}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    editable={searchEditable}
                    accessible={showSearchBar}
                    accessibilityLabel="搜索对话"
                    onLayout={syncSearchInputTarget}
                    onFocus={onSearchFocus}
                    onSubmitEditing={Keyboard.dismiss}
                    placeholder="搜索对话"
                    placeholderTextColor={colors.placeholder}
                    returnKeyType="search"
                  />
                </View>
              </Animated.View>
            )}
          </View>
          <Fab key="cancel-search" ionicon="close" sfSymbol="xmark" onPress={onCloseFabPress} />
        </View>
      </Animated.View>
      <Animated.View
        pointerEvents={searchActive && !searchClosing ? 'none' : 'auto'}
        accessibilityElementsHidden={searchActive && !searchClosing}
        importantForAccessibility={searchActive && !searchClosing ? 'no-hide-descendants' : 'auto'}
        style={[
          styles.bottomTabsWrap,
          { bottom: bottomTabsOffset, paddingLeft: bottomTabsLeft, paddingRight: searchRestingPaddingH },
          bottomTabsTransition,
        ]}
      >
          <View style={styles.bottomTabsRow}>
            {IS_IOS_LIQUID_GLASS ? (
              /* Intercept taps on the trailing "搜索" slot before UITabBar receives
               * touchesBegan so UIKit never slides the selection pill to "搜索".
               * Keep NativeTabBar.selectedKey on the active business tab unless
               * UIKit itself selected "搜索" via a scrub-drag from another tab. */
              <Animated.View
                testID="today-native-tabs-wrap"
                style={[styles.nativeTabsWrap, nativeTabsCollapseStyle]}
                hitSlop={{ bottom: 12 }}
              >
                <NativeTabBar<TodayBottomTab>
                  style={styles.nativeTabs}
                  selectedTintColor={tabBarColors.nativeSelectedTint}
                  items={createMenuCollapsed ? activeNativeTabItems : TODAY_BOTTOM_TABS}
                  selectedKey={nativeSearchSelected ? 'search' : todayTab}
                  onChange={selectBottomTab}
                  iconSize={14}
                  titleSize={9}
                />
                <Pressable
                  style={styles.nativeSearchSlot}
                  pointerEvents={createMenuCollapsed ? 'none' : 'auto'}
                  accessibilityRole="button"
                  accessibilityLabel="搜索对话"
                  accessibilityHint="打开对话搜索"
                  onPressIn={onBottomSearchPressIn}
                  onPressOut={onBottomSearchPressOut}
                  onPress={onBottomSearchPress}
                >
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      styles.nativeSearchPressPill,
                      { backgroundColor: isDark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.08)' },
                      bottomSearchPressStyle,
                    ]}
                  />
                </Pressable>
              </Animated.View>
            ) : (
              <Animated.View
                testID="today-fallback-tabs"
                style={[styles.bottomTabs, fallbackTabsCollapseStyle]}
              >
                <Animated.View
                  testID="today-fallback-active-pill"
                  pointerEvents="none"
                  style={[
                    styles.bottomTabActivePill,
                    {
                      width: fallbackSlotWidth,
                      backgroundColor: tabBarColors.fallbackActiveBg,
                    },
                    fallbackActivePillStyle,
                  ]}
                />
                {TODAY_BOTTOM_TABS.map(({ key, title, icon }) => {
                  const isActiveBusinessTab = todayTab === key;
                  const onTabPress =
                    key === 'search'
                      ? onBottomSearchPress
                      : key === 'conversations'
                        ? onSelectConversationsTab
                        : onSelectTasksTab;
                  const slotAnimStyle =
                    key === 'conversations'
                      ? fallbackConvSlotStyle
                      : key === 'tasks'
                        ? fallbackTasksSlotStyle
                        : fallbackSearchSlotStyle;
                  return (
                    <Animated.View
                      key={key}
                      testID={`today-tab-slot-${key}`}
                      pointerEvents={createMenuCollapsed && !isActiveBusinessTab ? 'none' : 'auto'}
                      style={[
                        styles.bottomTabSlot,
                        { width: fallbackSlotWidth },
                        slotAnimStyle,
                      ]}
                    >
                      <ProjectStyleTabButton
                        label={title}
                        icon={icon}
                        active={isActiveBusinessTab}
                        hideActiveBg={key !== 'search'}
                        disabled={createMenuCollapsed && !isActiveBusinessTab}
                        accessibilityRole={key === 'search' ? 'button' : 'tab'}
                        holdPressHighlight={key === 'search' && searchActive && !searchClosing}
                        onPress={onTabPress}
                        activeBg={tabBarColors.fallbackActiveBg}
                        activeFg={tabBarColors.fallbackActiveFg}
                        inactiveFg={tabBarColors.fallbackInactiveFg}
                      />
                    </Animated.View>
                  );
                })}
              </Animated.View>
            )}
            {IS_IOS_LIQUID_GLASS ? (
              <Fab
                ionicon="add"
                sfSymbol="plus"
                size={60}
                style={{ transform: [{ translateY: 8 }] }}
                menuActions={CREATE_MENU_ACTIONS}
                onMenuAction={onCreateMenuAction}
                onMenuWillShow={openNativeCreateMenu}
                onMenuDidDismiss={closeNativeCreateMenu}
              />
            ) : (
              <Animated.View
                testID="today-android-fab-wrap"
                pointerEvents={createMenuOpen ? 'none' : 'auto'}
                style={androidFabPlusAnimStyle}
              >
                <Fab
                  ionicon="add"
                  sfSymbol="plus"
                  size={60}
                  onPress={openCreatePopover}
                />
              </Animated.View>
            )}
          </View>
        </Animated.View>
      </View>
    </KeyboardAvoidingView>
    </View>

      {/* 统一长按预览 + 菜单浮层（Pinned 与普通列表共用；同 GestureHandlerRootView，支持菜单后抓卡拖拽不断触） */}
      <PinnedConversationMenuHost controller={pinController} resolveMenuItem={resolveMenuItem} />

      {/* 重命名对话 */}
      <ConversationRenameModal
        visible={renameTarget != null}
        initialTitle={renameTarget?.title}
        submitting={renameSubmitting}
        errorMessage={renameError}
        onCancel={closeRenameConvModal}
        onConfirm={confirmRenameConversation}
      />

      {/* 删除对话确认 */}
      <ConversationDeleteModal
        visible={deleteConvTarget != null}
        conversationTitle={deleteConvTarget?.title}
        onCancel={closeDeleteConvModal}
        onConfirm={confirmDeleteConversation}
      />

      {/* 新建任务的两个 sheet（沿用 TasksHomeScreen） */}
      <ProjectSelectSheet
        visible={showProjectSelect}
        onClose={() => setShowProjectSelect(false)}
        projects={projects}
        onSelectProject={onSelectProjectForCreate}
      />
      <CreateTaskRegionSheet
        visible={showCreateRegionSheet}
        projectLabel={pendingCreateProject?.name ?? pendingCreateProject?.id ?? ''}
        dumpParents={createRegionDumpOptions}
        onClose={onCloseCreateRegionSheet}
        onSelect={onSelectCreateRegion}
      />
      <TaskFilterSheet
        visible={filterVisible}
        onClose={() => setFilterVisible(false)}
        showOnlyMine={false}
        onShowOnlyMineChange={() => {}}
        statusLevel={statusLevel}
        onStatusLevelChange={setStatusLevel}
        showTimeLabels={showTimeLabels}
        onShowTimeLabelsChange={setShowTimeLabels}
        showProjectName={showProjectName}
        onShowProjectNameChange={setShowProjectName}
        showOnlyMineToggle={false}
        isAheadOfToday={isAheadOfToday}
        onCancelAheadOfToday={cancelAheadOfToday}
      />

      {/* iOS 原生 UIMenu 打开期间的全屏防穿透层：覆盖顶部 header / 列表 / 底部 Tab 与 FAB，
          只消费 outside tap 让原生菜单收起，避免同时触发下层按钮、切 Tab 或打开对话。 */}
      <MenuDismissBackdrop
        testID="today-native-menu-backdrop"
        mode="native-menu"
        visible={nativeMenuBackdrop.backdropActive}
        onTouchEnd={onNativeMenuBackdropTouchEnd}
      />

      {/* Android Pin 筛选 popover（iOS 走原生 UIMenu 不进这里） */}
      {!IS_IOS_LIQUID_GLASS && Platform.OS !== 'ios' && pinFilterMenuOpen ? (
        <>
          <MenuDismissBackdrop
            testID="pin-filter-menu-backdrop"
            mode="popover"
            visible
            accessibilityLabel="关闭筛选菜单"
            onDismiss={() => {
              cancelAndCloseAndroidPinFilterMenu();
            }}
          />
          <View
            testID="pin-filter-menu-popover"
            accessibilityRole="menu"
            style={[
              styles.filterMenuCard,
              {
                top: pinFilterMenuPos.top,
                right: pinFilterMenuPos.right,
              },
            ]}
          >
            <TouchableOpacity
              testID="pin-filter-option-normal"
              accessibilityRole="menuitem"
              accessibilityLabel={PIN_LIST_FILTER_LABELS.normal}
              accessibilityState={{ selected: !showCollapsedPins }}
              style={styles.fabMenuItem}
              activeOpacity={0.6}
              onPress={() => {
                cancelAndCloseAndroidPinFilterMenu();
                setShowCollapsedPins(false);
              }}
            >
              <Ionicons name="pin-outline" size={20} color={colors.textPrimary} />
              <Text style={styles.fabMenuItemText}>{PIN_LIST_FILTER_LABELS.normal}</Text>
              {!showCollapsedPins ? (
                <Ionicons
                  name="checkmark"
                  size={16}
                  color={colors.primary}
                  style={{ marginLeft: 'auto' }}
                />
              ) : null}
            </TouchableOpacity>
            <View style={styles.fabMenuDivider} />
            <TouchableOpacity
              testID="pin-filter-option-include-collapsed"
              accessibilityRole="menuitem"
              accessibilityLabel={PIN_LIST_FILTER_LABELS.include_collapsed}
              accessibilityState={{ selected: showCollapsedPins }}
              style={styles.fabMenuItem}
              activeOpacity={0.6}
              onPress={() => {
                cancelAndCloseAndroidPinFilterMenu();
                setShowCollapsedPins(true);
              }}
            >
              <Ionicons name="eye-outline" size={20} color={colors.textPrimary} />
              <Text style={styles.fabMenuItemText}>{PIN_LIST_FILTER_LABELS.include_collapsed}</Text>
              {showCollapsedPins ? (
                <Ionicons
                  name="checkmark"
                  size={16}
                  color={colors.primary}
                  style={{ marginLeft: 'auto' }}
                />
              ) : null}
            </TouchableOpacity>
          </View>
        </>
      ) : null}

      {!IS_IOS_LIQUID_GLASS ? (
        <>
          <MenuDismissBackdrop
            testID="create-menu-backdrop"
            mode="popover"
            alwaysMounted
            visible={createMenuOpen}
            onDismiss={closeCreatePopover}
            accessibilityLabel="关闭创建菜单"
          />
          <Animated.View
            testID="create-menu-card"
            pointerEvents={createMenuOpen ? 'auto' : 'none'}
            accessibilityElementsHidden={!createMenuOpen}
            importantForAccessibility={createMenuOpen ? 'auto' : 'no-hide-descendants'}
            style={[
              styles.filterMenuCard,
              styles.createMenuCard,
              /* 恢复旧版 HEAD (6627d78) 定位：覆盖右下 FAB 原位并沿右下角向左上长出
               * （FAB 底沿距屏底 = Math.max(bottomInset, 12) + 4，右沿 = searchRestingPaddingH）。 */
              { bottom: Math.max(bottomInset, 12) + 4, right: searchRestingPaddingH },
              createMenuCardAnimStyle,
            ]}
          >
            {CREATE_MENU_ACTIONS.map((action, index) => (
              <React.Fragment key={action.id}>
                {index > 0 ? <View style={styles.fabMenuDivider} /> : null}
                <TouchableOpacity
                  accessibilityRole="button"
                  activeOpacity={0.6}
                  style={styles.fabMenuItem}
                  onPress={() => onCreateMenuAction(action.id)}
                >
                  <Ionicons name={action.icon} size={20} color={colors.textPrimary} />
                  <Text style={styles.fabMenuItemText}>{action.title}</Text>
                </TouchableOpacity>
              </React.Fragment>
            ))}
          </Animated.View>
        </>
      ) : null}
      {Platform.OS !== 'ios' ? (
        <>
          <MenuDismissBackdrop
            testID="header-menu-backdrop"
            mode="popover"
            alwaysMounted
            visible={headerMenuOpen}
            onDismiss={closeHeaderPopover}
            accessibilityLabel="关闭今日菜单"
          />
          <Animated.View
            testID="header-menu-card"
            pointerEvents={headerMenuOpen ? 'auto' : 'none'}
            accessibilityElementsHidden={!headerMenuOpen}
            importantForAccessibility={headerMenuOpen ? 'auto' : 'no-hide-descendants'}
            style={[
              styles.filterMenuCard,
              styles.headerMenuCard,
              { top: insets.top + 8 + 4 },
              styles.headerMenuPosition,
              headerMenuCardAnimStyle,
            ]}
          >
            {headerMenuActions.map(action => (
              <React.Fragment key={action.id}>
                {action.sectionBreakBefore ? <View style={styles.fabMenuDivider} /> : null}
                {action.id === 'tts' ? (
                  <View style={styles.fabMenuItem}>
                    <Ionicons name="volume-high-outline" size={20} color={colors.textPrimary} />
                    <Text style={[styles.fabMenuItemText, styles.menuLabel]}>{action.title}</Text>
                    <IOSStyleSwitch value={ttsAutoplay} onValueChange={setTtsDeviceEnabled} />
                  </View>
                ) : (
                  <TouchableOpacity
                    style={styles.fabMenuItem}
                    accessibilityRole={action.state ? 'radio' : 'button'}
                    accessibilityState={action.state ? { checked: action.state === 'on' } : undefined}
                    onPress={() => onHeaderMenuAction(action.id)}
                  >
                    {action.id === 'broadcast' ? <Ionicons name="radio-outline" size={20} color={colors.textPrimary} /> : null}
                    <Text style={[styles.fabMenuItemText, styles.menuLabel]}>{action.title}</Text>
                    {action.state === 'on' ? <Ionicons name="checkmark" size={18} color={colors.primary} /> : null}
                  </TouchableOpacity>
                )}
              </React.Fragment>
            ))}
          </Animated.View>
        </>
      ) : null}
    </SafeAreaView>
    </ConversationSwipeProvider>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: c.chatScreenBackground },
    /* KAV 内层 flex:1 wrapper —— iOS 让 KAV padding 缩小它、absolute children 跟着原生上浮，
     * Android 让 adjustResize 缩小整个 wrapper 同理。layout-aware 元素都放进去。 */
    kavInner: { flex: 1 },
    centered: { flex: 1, justifyContent: 'center', alignItems: 'center' },
    placeholderText: { fontSize: 16, color: c.textMuted },
    topBar: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      zIndex: 10,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingBottom: 12,
    },
    todayTitle: { fontSize: TASK_FONT_SIZE_TITLE, fontWeight: '700', color: c.textHeader },
    topBarCenter: { alignItems: 'center', flex: 1, minWidth: 0, paddingHorizontal: 8 },
    topBarRightSlot: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
    },
    /** 右上角双格胶囊（筛选 + ⋯，与 ChatScreen headerCapsule 视觉一致）。 */
    headerCapsule: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      height: HEADER_CIRCLE_BTN_SIZE,
      width: HEADER_CAPSULE_WIDTH,
      borderRadius: HEADER_CIRCLE_BTN_SIZE / 2,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      overflow: 'hidden',
      ...shadowCircleButtonThemed(c),
    },
    /** iOS 26 玻璃胶囊（本体 BouncyGlassCard，圆角走 cornerRadius prop）。 */
    headerGlassCapsule: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      height: HEADER_CIRCLE_BTN_SIZE,
      width: HEADER_CAPSULE_WIDTH,
    },
    headerCapsuleSegment: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    /** 筛选入口与分割线共同收纳在平滑伸缩槽位内（与 ChatScreen headerCapsuleAnimatedSlot 同构）。 */
    headerCapsuleAnimatedSlot: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      overflow: 'hidden',
      height: HEADER_CIRCLE_BTN_SIZE,
      flexShrink: 0,
    },
    headerCapsuleIconPressed: {
      opacity: HEADER_CAPSULE_ICON_PRESS_OPACITY,
    },
    headerCapsuleDivider: {
      width: StyleSheet.hairlineWidth,
      height: 18,
      backgroundColor: c.border,
    },
    taskSectionActions: { flexDirection: 'row', alignItems: 'center' },
    panelLink: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center' },
    menuLabel: { flexGrow: 1 },
    headerMenuPosition: { right: 16 },
    headerMenuCard: { borderRadius: 22, paddingHorizontal: 14 },
    createMenuCard: { minWidth: 240, borderRadius: 26, paddingHorizontal: 18 },
    bottomTabsWrap: { position: 'absolute', left: 0, right: 0, paddingTop: 10 },
    bottomTabsRow: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', height: 60, gap: 12 },
    nativeTabsWrap: { height: 52 },
    nativeTabs: { flex: 1 },
    /* Covers the trailing "搜索" slot inside iOS 26 floating UITabBar (measured on
     * 280pt pill: items span x=25..255 with midpoint between 任务 and 搜索 at ~177pt,
     * button height extends ~6pt below the 52pt container). */
    nativeSearchSlot: { position: 'absolute', top: 0, bottom: -12, right: 0, width: '36.8%' },
    nativeSearchPressPill: { position: 'absolute', top: 4, left: 0, right: 24, height: 54, borderRadius: 27 },
    bottomTabs: {
      height: 60,
      flexShrink: 0,
      paddingHorizontal: FALLBACK_TABS_PADDING_H,
      flexDirection: 'row',
      alignItems: 'center',
      borderRadius: 999,
      overflow: 'hidden',
      backgroundColor: c.surface,
      ...shadowCircleButtonThemed(c),
    },
    bottomTabActivePill: {
      position: 'absolute',
      left: FALLBACK_TABS_PADDING_H,
      top: 4,
      bottom: 4,
      borderRadius: 999,
    },
    bottomTabSlot: {
      height: '100%',
      flexShrink: 0,
      overflow: 'hidden',
    },
    hiddenKeepAlive: {
      display: 'none',
    },
    aheadHint: { fontSize: 12, color: c.primary, marginTop: 2 },
    headerCircleBtn: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      borderRadius: HEADER_CIRCLE_BTN_SIZE / 2,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: c.surface,
      ...shadowCircleButtonThemed(c),
    },
    smallCircleBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      justifyContent: 'center',
      alignItems: 'center',
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.borderMuted,
    },
    taskHeaderWrap: { paddingTop: 8, paddingBottom: 4 },
    pinHeaderWrap: { paddingTop: 0, paddingBottom: 4 },
    sectionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginVertical: 8,
      paddingHorizontal: 18,
    },
    pinSectionRow: { marginTop: 0 },
    sectionTitle: { fontSize: 14, fontWeight: '600', color: c.textSecondary },
    searchTitle: { flex: 1, minWidth: 0, marginRight: 8 },
    searchStatus: { fontSize: 13, color: c.textSecondary },
    searchEmptyContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: 12 },
    searchProgressGroup: { width: '100%', maxWidth: 320, alignSelf: 'center', paddingHorizontal: 24, paddingVertical: 8, gap: 12 },
    searchProgress: { gap: 8, alignItems: 'center' },
    searchProgressLabel: { fontSize: 13, color: c.textSecondary, textAlign: 'center' },
    searchProgressTrack: { alignSelf: 'stretch', height: 3, borderRadius: 2, backgroundColor: c.borderMuted, overflow: 'hidden' },
    searchProgressFill: { height: '100%', backgroundColor: c.primary },
    /* 筛选按钮命中区：正常 padding 把 20px 图标撑到 ≈40x40，父节点自然尺寸不裁剪，命中区真实生效 */
    filterBtn: { padding: 10 },
    errorBar: { backgroundColor: c.errorBg, padding: 12, borderRadius: 8, marginBottom: 8, marginHorizontal: 18 },
    errorText: { fontSize: 14, color: c.danger, textAlign: 'center' },
    taskEmpty: { paddingVertical: 32, alignItems: 'center' },
    taskEmptyText: {
      marginTop: 8,
      fontSize: TASK_FONT_SIZE_SMALL,
      color: c.placeholder,
    },
    /** 列表不做页面级横向 padding（=0）：每类内容各自 padding 16，任务行全宽顶到两端
     *  （按下高亮也整条铺满），圆环靠卡片自身默认内边距(16)落在 x=16，跟段标题/对话行同一线。 */
    searchContentPane: StyleSheet.absoluteFillObject,
    conversationFooterSpace: { height: 80 },
    listContent: { paddingHorizontal: 0, paddingBottom: LIST_PADDING_BOTTOM_WITH_FOOTER },
    emptyListContent: { flexGrow: 1 },
    footerWrap: { paddingTop: 12 },
    taskActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-start',
      marginBottom: 12,
      paddingHorizontal: 18,
    },
    endTodayBtn: {
      height: HEADER_CIRCLE_BTN_SIZE,
      paddingHorizontal: 20,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surface,
      borderRadius: HEADER_CIRCLE_BTN_SIZE / 2,
      borderWidth: 1,
      borderColor: c.androidCircleFabHairline,
      ...Platform.select({ ios: { ...shadowSoft } }),
    },
    endTodayText: { fontSize: 16, fontWeight: '500', color: c.textPrimary },
    convLoading: { paddingVertical: 24, alignItems: 'center' },
    convEmpty: {
      paddingVertical: 24,
      alignItems: 'center',
    },
    convEmptyText: { marginTop: 8, fontSize: 13, color: c.placeholder },
    convRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 12,
      paddingHorizontal: 16,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.conversationListSeparator,
    },
    convRowMain: { flex: 1, minWidth: 0 },
    convRowTitle: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    /* 字号/字重跟上方任务标题一致（TASK_FONT_SIZE_BODY=17 / 400） */
    convRowText: { flex: 1, minWidth: 0, fontSize: TASK_FONT_SIZE_BODY, color: c.textPrimary, fontWeight: '400' },
    /* 灰色跟任务副标题同一个灰（c.placeholder），而非更深的 textMuted */
    convRowMeta: { fontSize: 12, color: c.placeholder, marginTop: 2 },
    refreshIndicatorFixed: {
      position: 'absolute',
      left: 0,
      right: 0,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 12,
      zIndex: 9,
    },
    /* 底栏 fade 覆盖层（BlurFooterBackground）。绝对定位贴底；高度在 callsite 按 safe-area
       动态算。zIndex 隐式 = DOM 顺序，所以挂在 DraggableFlatList 之后、searchWrap 之前，让
       它正好挡在滚动列表上面、漂浮控件下面。 */
    bottomFade: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
    },
    /* sticky 底栏：上方 pill 行 + 下方搜索框 */
    searchWrap: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      /* paddingHorizontal: 22 跟列表 listContent 同款，搜索框左缘 / FAB 右缘对齐下方任务
         /对话列表的左右沿一根垂直线。之前试过 28（DCR 同心几何对齐）、36（更紧），最终
         视觉上跟列表内容对齐才统一。 */
      paddingHorizontal: 26,
      paddingTop: 10,
      flexDirection: 'column',
      gap: 10,
      /* 没 backgroundColor —— 让搜索 / FAB 漂浮在下方滚动内容之上（跟 ProjectScreen 底栏
         同款）。content 那侧 paddingBottom 已经给了 LIST_PADDING_BOTTOM_WITH_FOOTER 留位，
         不会永久挡住最后几条。 */
    },
    /* 搜索胶囊占满关闭按钮左侧的空间。 */
    searchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    searchInputAnim: { flex: 1, height: COMPOSER_PILL_SIZE, justifyContent: 'center' },
    searchInputBoxFill: { width: '100%' },
    searchInputTextWrap: { flex: 1, marginLeft: 8 },
    /* pillBtn / pillBtnText 还在被"任务段"的新建任务按钮（inline 在 sectionRow 里）用着，
       底部 sticky 的"新对话 pill"已经换成 Fab——所以 pillBtn 的 callsite 只剩一处。 */
    pillBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 24,
      backgroundColor: c.primary,
      ...shadowMenu,
    },
    pillBtnText: { fontSize: 15, fontWeight: '600', color: c.onPrimary },
    searchInputBox: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: 17,
      paddingRight: 14,
      height: COMPOSER_PILL_SIZE,
      borderRadius: COMPOSER_CARD_RADIUS,
      backgroundColor: c.surface,
      ...shadowMenu,
    },
    /* iOS 26 glass 路径下的 search 卡片样式：保留 row + padding，不要 bg/shadow
       —— 玻璃材质 + system 折光由 BouncyGlassCard 内部 UIVisualEffectView 提供。
       height: 52 跟 FAB 等高（cornerRadius: 26 在 BouncyGlassCard prop 上传）。
       paddingLeft / gap 处理同 searchInputBox（详见上面注释）。 */
    searchInputBoxGlass: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: 17,
      paddingRight: 14,
      height: COMPOSER_PILL_SIZE,
    },
    searchInput: {
      flex: 1,
      fontSize: 15,
      color: c.textPrimary,
      padding: 0,
      /* TextInput frame 是按 ascender / descender 度量的，父级 alignItems:'center' 居中
       * 的是 frame，不是文字 cap-height 视觉中心 —— 看起来都偏下，两端都拉一下。
       * Android EditText 偏移更明显，外加 includeFontPadding + textAlignVertical
       * 关掉系统级字体度量 padding。 */
      marginTop: Platform.OS === 'android' ? -3 : -1,
      ...(Platform.OS === 'android' && {
        includeFontPadding: false,
        textAlignVertical: 'center' as const,
      }),
    },
    fabMenuItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 14,
    },
    fabMenuDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: c.conversationListSeparator,
      marginHorizontal: 8,
    },
    /* 透明全屏 tap-catcher：只吞 outside tap 关菜单，不变暗。Android 靠 elevation 9000
     *  （< 菜单卡 9999）压在底层内容之上、菜单之下，确保触摸落到 backdrop 而非底层行。 */
    menuBackdrop: { backgroundColor: 'rgba(0,0,0,0.001)', zIndex: 9000, elevation: 9000 },
    filterMenuCard: {
      position: 'absolute',
      minWidth: 180,
      backgroundColor: c.surface,
      borderRadius: 14,
      overflow: 'hidden',
      paddingVertical: 6,
      zIndex: 9999,
      elevation: 9999,
      ...shadowMenu,
    },
    fabMenuItemText: { fontSize: 15, color: c.textPrimary },
    /* 删除 modal */
    deleteOverlay: { flex: 1, backgroundColor: c.modalBackdrop },
    deleteCenter: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 },
    deleteCard: {
      backgroundColor: c.surface,
      borderRadius: 16,
      padding: 20,
      width: '100%',
      maxWidth: 340,
      borderWidth: 1,
      borderColor: c.borderMuted,
      ...shadowMenu,
    },
    deleteTitle: { fontSize: 18, fontWeight: '700', color: c.textHeader, marginBottom: 8 },
    deleteBody: { fontSize: 15, color: c.textSecondary, lineHeight: 22, marginBottom: 20 },
    deleteActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
    deleteBtn: { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 10 },
    deleteBtnCancel: { backgroundColor: c.surfaceMuted },
    deleteBtnDanger: { backgroundColor: c.roseBg },
    deleteBtnCancelText: { fontSize: 16, color: c.textPrimary },
    deleteBtnDangerText: { fontSize: 16, fontWeight: '600', color: c.danger },
  });
}
