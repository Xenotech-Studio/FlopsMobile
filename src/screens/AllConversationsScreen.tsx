/**
 * AllConversationsScreen —— 全局抽屉「OTHERS → 全部会话」对应的独立页面。
 *
 * 完整承载原今日页内嵌的「全部对话」列表能力，并复用现有全局数据与交互组件：
 *  - 全局 ConversationContext（useConversations / 分页 / 未读 / 归档 / 下拉刷新）
 *  - 顶部栏：左 HamburgerButton、中「全部会话」、右筛选菜单（全部对话 / 仅未读 / 已归档的对话）及未读清除键
 *  - 列表项：NormalConversationMenuRow（加密标题、未读/运行指示、左滑、长按预览菜单、置顶/重命名/归档/删除）
 *  - 底部搜索栏：复用 useSearchIndex + useConversationSearch（全量索引含加密标题搜索、进度/错误/无结果/加载更多）
 *  - 适配深浅主题、iOS Liquid Glass / iOS<26 / Android 及 iPad sidebarShell。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  Keyboard,
  Platform,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Animated, {
  FadeIn,
  FadeOut,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { MenuView } from '@react-native-menu/menu';
import { MenuDismissBackdrop, useNativeMenuBackdrop } from '../components/NativeMenuBackdrop';
import type { ConversationListItem } from '../api';
import { useSession } from '../context/SessionContext';
import { useAppTheme } from '../context/ThemeContext';
import { useTimeZone } from '../context/TimeZoneContext';
import {
  useConversationActions,
  useConversationArchiveState,
  useConversationPaging,
  useConversations,
  useConversationsStatus,
  useRowTapGuard,
  useSearchIndex,
  useUnreadConvMap,
} from '../context/ConversationContext';
import { useConversationListMenu } from '../hooks/useConversationListMenu';
import { useConversationSearch } from '../hooks/useConversationSearch';
import { useResponsive } from '../hooks/useResponsive';
import type { RootStackParamList } from '../navigation/types';
import { BlurFooterBackground, BlurHeaderBackground } from '../components/BlurHeaderBackground';
import { PullToRefreshRing } from '../components/PullToRefreshRing';
import { ArchivedConversationsModal } from '../components/ArchivedConversationsModal';
import { ConversationDeleteModal } from '../components/ConversationDeleteModal';
import { ConversationRenameModal } from '../components/ConversationRenameModal';
import {
  ConversationSwipeProvider,
  useConversationSwipeController,
} from '../components/SwipeableConversationRow';
import {
  NormalConversationMenuRow,
  PinnedConversationMenuHost,
  usePinnedConversationsController,
} from '../components/PinnedConversationsSection';
import { ConversationListSkeleton } from '../components/Skeleton';
import { HamburgerButton } from './shell/HamburgerButton';
import {
  IS_IOS_LIQUID_GLASS,
  type AnimatedCircleButtonMenuAction,
} from '../components/AnimatedCircleButton';
import { BouncyGlassCard } from '../components/BouncyGlassCard';
import { Fab } from '../components/Fab';
import { ListEmptyState } from '../components/ListEmptyState';
import type { AppColors } from '../theme/appColors';
import { shadowMenu } from '../theme/shadows';
import {
  bottomInsetTotal,
  COMPOSER_CARD_RADIUS,
  COMPOSER_PILL_SIZE,
  HEADER_CIRCLE_BTN_SIZE,
  LIST_PADDING_BOTTOM_WITH_FOOTER,
} from '../theme/layout';
import { getBottomInsetSync, getScreenCornerRadiusSync, isSquareScreen } from '../utils/screenInfo';
import { TASK_FONT_SIZE_TITLE } from '../theme/typography';
import { formatUserInstant } from '../utils/userTime';

type Nav = NativeStackNavigationProp<RootStackParamList>;

const CONV_PAGE_SIZE = 10;
const PULL_RING_THRESHOLD = 120;
const MIN_REFRESH_DURATION_MS = 1000;
const FADE_BOTTOM_BELOW_KAV = 38;
const FADE_TOP_ABOVE_KAV = 68;
const SEARCH_WRAP_PADDING_H = 26;
const SEARCH_WRAP_PADDING_H_SQUARE = 16;

function formatTime(isoString: string, timeZone: string): string {
  return formatUserInstant(isoString, timeZone, {
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }) || isoString;
}

export function AllConversationsScreen() {
  const navigation = useNavigation<Nav>();
  const insets = useSafeAreaInsets();
  const bottomInset = useMemo(() => {
    const sync = getBottomInsetSync();
    return Math.max(sync ?? 0, insets.bottom);
  }, [insets.bottom]);
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { session } = useSession();
  const { timeZone } = useTimeZone();
  const { width: windowWidth } = useResponsive();
  const [containerWidth, setContainerWidth] = useState(0);
  const layoutWidth = containerWidth > 0 ? containerWidth : windowWidth;

  const convList = useConversations();
  const { archivedIds, archiveSupported } = useConversationArchiveState();
  const chatV2UnreadByConv = useUnreadConvMap();
  const { pending: convPending, error: convError } = useConversationsStatus();
  const { hasMore: serverHasMoreConvs, loadMore: loadMoreConvsFromServer } = useConversationPaging();
  const { refreshConversations } = useConversationActions();
  const { setMenuOpen } = useRowTapGuard();

  const [archiveOpen, setArchiveOpen] = useState(false);
  const [showUnreadOnly, setShowUnreadOnly] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [convVisibleCount, setConvVisibleCount] = useState(CONV_PAGE_SIZE);
  const [hasEverPagedMore, setHasEverPagedMore] = useState(false);

  const searchAccount = session?.user_id;
  const [searchInput, setSearchInput] = useState({ account: searchAccount, text: '' });
  if (searchInput.account !== searchAccount) {
    setSearchInput({ account: searchAccount, text: '' });
  }
  const searchQuery = searchInput.account === searchAccount ? searchInput.text : '';
  const setSearchQuery = useCallback(
    (text: string) => setSearchInput({ account: searchAccount, text }),
    [searchAccount],
  );
  const searchInputRef = useRef<TextInput>(null);

  useEffect(() => {
    setArchiveOpen(false);
    setShowUnreadOnly(false);
    setFilterMenuOpen(false);
    setConvVisibleCount(CONV_PAGE_SIZE);
    setHasEverPagedMore(false);
  }, [session?.user_id]);

  const {
    rows: searchIndexRows,
    ensureFresh,
    progress: indexProgress,
    dirty: indexDirty,
    error: searchIndexError,
  } = useSearchIndex();
  const search = useConversationSearch(searchIndexRows, searchQuery, archivedIds, session);
  const searchIndexChecked = useRef(false);
  useEffect(() => {
    if (!search.searching) {
      searchIndexChecked.current = false;
      return;
    }
    if (indexProgress || (searchIndexChecked.current && (!indexDirty || searchIndexError))) return;
    searchIndexChecked.current = true;
    ensureFresh();
  }, [search.searching, indexDirty, indexProgress, searchIndexError, ensureFresh]);

  const swipeController = useConversationSwipeController();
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

  const pinController = usePinnedConversationsController({
    sessionKey: session?.user_id ?? null,
    onReorder: (id, toIndex) => reorderPinnedConversation(id, toIndex),
    onMenuOpenChange: setMenuOpen,
    onMenuItemOpen,
    swipeController,
  });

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
    [],
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    if (Platform.OS === 'android') {
      Vibration.vibrate(15);
    } else {
      ReactNativeHapticFeedback.trigger('impactHeavy', { enableVibrateFallback: true });
    }
    const startedAt = Date.now();
    try {
      setConvVisibleCount(CONV_PAGE_SIZE);
      setHasEverPagedMore(false);
      await refreshConversations({ reset: true });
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
  }, [refreshConversations]);

  const updatePullDistance = runOnUI((pull: number) => {
    'worklet';
    pullDistanceShared.value = pull;
  });

  const handleScroll = useCallback(
    (e: { nativeEvent: { contentOffset: { y: number } } }) => {
      if (Platform.OS !== 'ios') return;
      const y = e.nativeEvent.contentOffset.y;
      const pull = y <= 0 ? Math.min(-y, PULL_RING_THRESHOLD) : 0;
      updatePullDistance(pull);
    },
    [updatePullDistance],
  );

  const { dismissMenu } = pinController;
  useEffect(() => {
    swipeController.closeOpenRow();
    dismissMenu();
  }, [searchQuery, showUnreadOnly, refreshing, swipeController, dismissMenu]);

  const convFilterMenuActions = useMemo<ReadonlyArray<AnimatedCircleButtonMenuAction>>(
    () => [
      { id: 'all', title: '全部对话', image: 'tray.full', state: (showUnreadOnly ? 'off' : 'on') as 'on' | 'off' },
      { id: 'unread', title: '仅未读', image: 'circle.badge.fill', state: (showUnreadOnly ? 'on' : 'off') as 'on' | 'off' },
      ...(archiveSupported ? [{ id: 'archived', title: '已归档的对话', image: 'archivebox' }] : []),
    ],
    [archiveSupported, showUnreadOnly],
  );
  const nativeMenuBackdrop = useNativeMenuBackdrop({ onOpenChange: setMenuOpen });
  const {
    onNativeMenuOpen,
    onNativeMenuClose,
    consumeNativeMenuAction,
    onBackdropTouchEnd: onNativeMenuBackdropTouchEnd,
  } = nativeMenuBackdrop;

  const onConvFilterSelect = useCallback((id: string) => {
    consumeNativeMenuAction();
    setMenuOpen(false);
    if (id === 'archived') setArchiveOpen(true);
    else setShowUnreadOnly(id === 'unread');
  }, [consumeNativeMenuAction, setMenuOpen]);
  const onConvFilterMenuView = useCallback(
    (e: { nativeEvent: { event: string } }) => onConvFilterSelect(e.nativeEvent.event),
    [onConvFilterSelect],
  );

  const filterMenuOpenSV = useSharedValue(0);
  const onFilterMenuOpen = useCallback(() => {
    swipeController.closeOpenRow();
    dismissMenu();
    if (Platform.OS === 'ios') {
      onNativeMenuOpen();
    } else {
      setMenuOpen(true);
    }
    filterMenuOpenSV.value = withTiming(1, { duration: 150 });
  }, [dismissMenu, filterMenuOpenSV, onNativeMenuOpen, setMenuOpen, swipeController]);
  const onFilterMenuClose = useCallback(() => {
    if (Platform.OS === 'ios') {
      onNativeMenuClose();
    } else {
      setMenuOpen(false);
    }
    filterMenuOpenSV.value = withTiming(0, { duration: 150 });
  }, [filterMenuOpenSV, onNativeMenuClose, setMenuOpen]);
  const filterIconAnimStyle = useAnimatedStyle(() => ({
    opacity: 1 - filterMenuOpenSV.value,
  }));

  const filterBtnRef = useRef<View>(null);
  const [filterMenuPos, setFilterMenuPos] = useState({ top: 0, right: 20 });
  const openAndroidFilterMenu = useCallback(() => {
    const show = () => {
      setFilterMenuOpen(true);
      onFilterMenuOpen();
    };
    const node = filterBtnRef.current;
    if (node?.measureInWindow) {
      node.measureInWindow((x, y, w, h) => {
        setFilterMenuPos({ top: y + h + 6, right: Math.max(12, layoutWidth - (x + w)) });
        show();
      });
    } else {
      show();
    }
  }, [onFilterMenuOpen, layoutWidth]);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    Keyboard.dismiss();
  }, [setSearchQuery]);

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android' || (!filterMenuOpen && !searchQuery)) return;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        if (filterMenuOpen) {
          setFilterMenuOpen(false);
          onFilterMenuClose();
          return true;
        }
        if (searchQuery) {
          clearSearch();
          return true;
        }
        return false;
      });
      return () => subscription.remove();
    }, [clearSearch, filterMenuOpen, onFilterMenuClose, searchQuery]),
  );

  const filteredConvList = useMemo(
    () => (showUnreadOnly ? convList.filter((c) => chatV2UnreadByConv[c.id]) : convList),
    [showUnreadOnly, convList, chatV2UnreadByConv],
  );
  const historyRows = useMemo(
    () => filteredConvList.slice(0, convVisibleCount),
    [filteredConvList, convVisibleCount],
  );
  const visibleRows = search.searching ? search.visibleRows : historyRows;
  const historyHasMore = !search.searching && (convVisibleCount < filteredConvList.length || serverHasMoreConvs);

  const loadMoreConvs = useCallback(() => {
    if (search.searching) return;
    setHasEverPagedMore(true);
    setConvVisibleCount((value) => (value < filteredConvList.length ? value + CONV_PAGE_SIZE : value));
    if (filteredConvList.length - convVisibleCount <= CONV_PAGE_SIZE) {
      loadMoreConvsFromServer();
    }
  }, [convVisibleCount, filteredConvList.length, loadMoreConvsFromServer, search.searching]);

  const renderItem = useCallback(
    ({ item }: { item: ConversationListItem }) => (
      <NormalConversationMenuRow
        rowId={`all-conv:${item.id}`}
        testID={`all-conv-row-${item.id}`}
        item={buildMenuItemData(item, 'normal')}
        controller={pinController}
        swipeController={swipeController}
      />
    ),
    [buildMenuItemData, pinController, swipeController],
  );

  if (!session) {
    return (
      <View style={styles.centered}>
        <Text style={styles.placeholderText}>请先登录</Text>
      </View>
    );
  }

  const headerHeight = insets.top + 8 + 12 + HEADER_CIRCLE_BTN_SIZE;
  const searchWrapExtraBottom = bottomInsetTotal(bottomInset) - bottomInset;
  const searchRestingGap = searchWrapExtraBottom + 2;
  const fadeSolidHeight = Math.max(bottomInset, 8);
  const squareScreen = isSquareScreen(insets.top, getScreenCornerRadiusSync());
  const searchPaddingH = squareScreen ? SEARCH_WRAP_PADDING_H_SQUARE : SEARCH_WRAP_PADDING_H;

  const searchBusy = indexProgress !== null || search.pending;
  const searchStatus = searchIndexError
    ? '索引更新失败，结果可能不完整。'
    : search.incomplete
      ? '部分对话标题无法解密，结果可能不完整。'
      : null;

  const renderSearchProgress = (label: string, done: number, total: number) => (
    <View
      style={styles.searchProgress}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, now: done, max: total, text: `${done} / ${total} 条` }}
    >
      <Text style={styles.searchStatus}>{label} · {done} / {total} 条</Text>
      <View style={styles.searchProgressTrack}>
        <View style={[styles.searchProgressFill, { width: `${(100 * done) / total}%` }]} />
      </View>
    </View>
  );

  const showSearchInlineErrorBar = Boolean(
    searchStatus && (visibleRows.length > 0 || (!searchIndexError && search.incomplete)),
  );

  const listHeader = search.searching ? (
    <View style={styles.headerBlock}>
      <View style={styles.sectionRow}>
        <Text
          style={[styles.sectionTitle, styles.searchTitle]}
          numberOfLines={1}
          accessibilityRole="header"
          accessibilityLabel="搜索对话"
        >
          搜索对话
        </Text>
        {!search.pending && (search.rows.length > 0 || (!searchBusy && !searchStatus)) ? (
          <Text style={styles.searchStatus} accessibilityLiveRegion="polite">
            {search.rows.length} 个结果
          </Text>
        ) : null}
      </View>
      {indexProgress?.phase === 'preparing' ? (
        <View
          style={styles.searchProgress}
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel="正在准备搜索索引"
        >
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={styles.searchStatus}>正在准备搜索索引…</Text>
        </View>
      ) : null}
      {indexProgress?.phase === 'updating'
        ? renderSearchProgress('正在更新搜索索引', indexProgress.done, indexProgress.total)
        : null}
      {search.progress
        ? renderSearchProgress('正在扫描本机', search.progress.checked, search.progress.total)
        : null}
      {showSearchInlineErrorBar ? (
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
  ) : convError && convList.length > 0 ? (
    <View style={styles.headerBlock}>
      <View style={styles.errorBar}>
        <Text style={styles.errorText} accessibilityLiveRegion="polite">{convError}</Text>
      </View>
    </View>
  ) : null;

  const listFooter = visibleRows.length > 0 ? (
    <>
      {search.searching && search.hasMore ? (
        <TouchableOpacity style={styles.convLoading} accessibilityRole="button" onPress={search.loadMore}>
          <Text style={styles.searchStatus}>显示更多结果</Text>
        </TouchableOpacity>
      ) : null}
      {!search.searching && historyHasMore ? (
        <View style={styles.convLoading}>
          <ActivityIndicator size="small" color={colors.primary} />
        </View>
      ) : null}
      <View style={styles.conversationFooterSpace} />
    </>
  ) : null;

  const listEmpty = (() => {
    if (search.searching) {
      if (searchBusy) return null;
      if (searchIndexError) {
        return (
          <ListEmptyState
            testID="all-conv-search-error-state"
            compact
            tone="error"
            title="搜索索引更新失败"
            description="无法完成全部对话检索，请稍后重试"
            action={
              !indexProgress
                ? {
                    label: '重试',
                    testID: 'all-conv-search-retry-button',
                    onPress: () => void ensureFresh(),
                  }
                : null
            }
          />
        );
      }
      if (search.incomplete) {
        return (
          <ListEmptyState
            testID="all-conv-search-incomplete-empty-state"
            compact
            icon="search-outline"
            title="当前可解密对话中无匹配结果"
            description="部分对话标题尚未解密，可尝试更换关键词"
            action={{
              label: '清空搜索',
              testID: 'all-conv-search-clear-button',
              onPress: clearSearch,
            }}
          />
        );
      }
      return (
        <ListEmptyState
          testID="all-conv-search-empty-state"
          compact
          icon="search-outline"
          title="没有匹配的对话"
          description="试试更换关键词或检查拼写"
          action={{
            label: '清空搜索',
            testID: 'all-conv-search-clear-button',
            onPress: clearSearch,
          }}
        />
      );
    }
    if (convPending && convList.length === 0 && !convError) {
      return <ConversationListSkeleton testID="all-conv-loading-state" count={CONV_PAGE_SIZE} />;
    }
    if (convError && convList.length === 0) {
      return (
        <ListEmptyState
          testID="all-conv-error-state"
          tone="error"
          title="对话加载失败"
          description={convError}
          action={{
            label: '重试',
            testID: 'all-conv-retry-button',
            onPress: () => void onRefresh(),
          }}
        />
      );
    }
    if (showUnreadOnly) {
      return (
        <ListEmptyState
          testID="all-conv-unread-empty-state"
          icon="mail-open-outline"
          title="暂无未读对话"
          description="已加载的对话均已阅读"
          action={{
            label: '查看全部对话',
            testID: 'all-conv-show-all-button',
            onPress: () => {
              setShowUnreadOnly(false);
              filterMenuOpenSV.value = 0;
            },
          }}
        />
      );
    }
    if (historyHasMore) {
      return (
        <ListEmptyState
          testID="all-conv-load-more-empty-state"
          icon="chatbubbles-outline"
          title="当前页暂无可显示对话"
          description="可继续加载更早的对话记录"
          action={{
            label: '加载更多对话',
            testID: 'all-conv-load-more-button',
            onPress: loadMoreConvs,
          }}
        />
      );
    }
    return (
      <ListEmptyState
        testID="all-conv-empty-state"
        icon="chatbubbles-outline"
        title="暂无历史对话"
        description="开始新的对话后会显示在这里"
      />
    );
  })();

  const headerRightControl = search.searching ? (
    <View style={styles.headerRightSpacer} />
  ) : showUnreadOnly ? (
    <Animated.View key="all-conv-filter-clear" entering={FadeIn.duration(300)} exiting={FadeOut.duration(300)}>
      <TouchableOpacity
        testID="all-conv-filter-clear-button"
        accessibilityRole="button"
        accessibilityLabel="清除未读筛选"
        onPress={() => {
          setShowUnreadOnly(false);
          filterMenuOpenSV.value = 0;
        }}
        activeOpacity={0.7}
        hitSlop={8}
      >
        <View style={styles.headerActionBtn}>
          <Ionicons name="close-circle" size={22} color={colors.primary} />
        </View>
      </TouchableOpacity>
    </Animated.View>
  ) : (
    <Animated.View key="all-conv-filter-menu" entering={FadeIn.duration(300)}>
      <Animated.View style={filterIconAnimStyle}>
        {Platform.OS === 'ios' ? (
          <MenuView
            testID="all-conv-filter-menu-button"
            title=""
            actions={convFilterMenuActions as unknown as any[]}
            onPressAction={onConvFilterMenuView}
            onOpenMenu={onFilterMenuOpen}
            onCloseMenu={onFilterMenuClose}
            shouldOpenOnLongPress={false}
          >
            <View
              accessible
              accessibilityRole="button"
              accessibilityLabel="筛选对话"
              style={styles.headerActionBtn}
            >
              <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
            </View>
          </MenuView>
        ) : (
          <TouchableOpacity
            testID="all-conv-filter-menu-button"
            accessibilityRole="button"
            accessibilityLabel="筛选对话"
            onPress={openAndroidFilterMenu}
            activeOpacity={0.7}
            hitSlop={8}
          >
            <View ref={filterBtnRef} style={styles.headerActionBtn}>
              <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
            </View>
          </TouchableOpacity>
        )}
      </Animated.View>
    </Animated.View>
  );

  const searchInputContent = (
    <>
      <Ionicons name="search" size={18} color={colors.textMuted} />
      <TextInput
        ref={searchInputRef}
        style={styles.searchInput}
        value={searchQuery}
        onChangeText={setSearchQuery}
        accessibilityLabel="搜索对话"
        onSubmitEditing={Keyboard.dismiss}
        placeholder="搜索对话"
        placeholderTextColor={colors.placeholder}
        returnKeyType="search"
      />
    </>
  );

  return (
    <ConversationSwipeProvider controller={swipeController}>
      <SafeAreaView
        style={[styles.container, { paddingBottom: bottomInset }]}
        edges={[]}
        onTouchStart={swipeController.handleOutsideTouchStart}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 0 && w !== containerWidth) setContainerWidth(w);
        }}
      >
        <View style={styles.kavInner} pointerEvents="box-none">
          <View style={[styles.topBar, { paddingTop: insets.top + 8 }]} pointerEvents="box-none">
            <BlurHeaderBackground
              style={StyleSheet.absoluteFill}
              topSolidHeight={insets.top + 8}
              gradientBaseHex={colors.chatScreenBackground}
            />
            <HamburgerButton />
            <View style={styles.topBarCenter} pointerEvents="box-none">
              <Text style={styles.headerTitle} numberOfLines={1} accessibilityRole="header">
                全部会话
              </Text>
            </View>
            {headerRightControl}
          </View>

          <KeyboardAvoidingView
            style={StyleSheet.absoluteFill}
            pointerEvents="box-none"
            behavior="padding"
            keyboardVerticalOffset={0}
          >
            <View style={styles.kavInner} pointerEvents="box-none">
              <FlatList<ConversationListItem>
                data={visibleRows}
                keyExtractor={(item) => item.id}
                renderItem={renderItem}
                initialNumToRender={10}
                maxToRenderPerBatch={10}
                windowSize={7}
                ListHeaderComponent={listHeader}
                ListFooterComponent={listFooter}
                ListEmptyComponent={listEmpty}
                onEndReached={search.searching ? undefined : loadMoreConvs}
                onEndReachedThreshold={0.5}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                onTouchStart={(e) => {
                  Keyboard.dismiss();
                  swipeController.handleOutsideTouchStart(e);
                }}
                onScrollBeginDrag={() => {
                  swipeController.closeOpenRow();
                  pinController.dismissMenu();
                }}
                onScroll={Platform.OS === 'ios' ? handleScroll : undefined}
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={hasEverPagedMore}
                refreshControl={
                  <RefreshControl
                    refreshing={refreshing}
                    onRefresh={onRefresh}
                    colors={[colors.primary]}
                    tintColor={colors.primary}
                    progressViewOffset={Platform.OS === 'android' ? headerHeight : undefined}
                  />
                }
                contentContainerStyle={[
                  styles.listContent,
                  visibleRows.length === 0 &&
                    !(convPending && convList.length === 0 && !search.searching && !convError) &&
                    styles.emptyListContent,
                  { paddingTop: headerHeight + 8 },
                ]}
              />

              {Platform.OS === 'ios' ? (
                <View style={[styles.refreshIndicatorFixed, { top: headerHeight }]} pointerEvents="none">
                  <PullToRefreshRing
                    pullDistance={pullDistanceShared}
                    refreshing={refreshingShared}
                    threshold={PULL_RING_THRESHOLD}
                    refreshingState={refreshing}
                    color={colors.primary}
                  />
                </View>
              ) : null}

              <View
                style={[
                  styles.bottomFade,
                  { height: FADE_TOP_ABOVE_KAV + FADE_BOTTOM_BELOW_KAV, bottom: -FADE_BOTTOM_BELOW_KAV },
                ]}
                pointerEvents="none"
              >
                <BlurFooterBackground
                  bottomSolidHeight={fadeSolidHeight}
                  gradientBaseHex={colors.chatScreenBackground}
                />
              </View>

              <View
                style={[
                  styles.searchWrap,
                  { bottom: searchRestingGap, paddingHorizontal: searchPaddingH },
                ]}
              >
                <View style={styles.searchRow}>
                  <View style={styles.searchInputAnim}>
                    {IS_IOS_LIQUID_GLASS ? (
                      <BouncyGlassCard
                        style={[styles.searchInputBoxGlass, styles.searchInputBoxFill]}
                        cornerRadius={COMPOSER_CARD_RADIUS}
                        interactive
                        onPress={() => searchInputRef.current?.focus()}
                      >
                        {searchInputContent}
                      </BouncyGlassCard>
                    ) : (
                      <View style={[styles.searchInputBox, styles.searchInputBoxFill]}>
                        {searchInputContent}
                      </View>
                    )}
                  </View>
                  {searchQuery ? (
                    <Fab
                      key="clear-all-conv-search"
                      ionicon="close"
                      sfSymbol="xmark"
                      onPress={clearSearch}
                    />
                  ) : null}
                </View>
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>

        <PinnedConversationMenuHost controller={pinController} resolveMenuItem={resolveMenuItem} />

        {archiveOpen && archiveSupported ? (
          <ArchivedConversationsModal
            onClose={() => setArchiveOpen(false)}
            onOpen={(row) => {
              setArchiveOpen(false);
              onConvPress(row);
            }}
          />
        ) : null}
        <ConversationRenameModal
          visible={renameTarget != null}
          initialTitle={renameTarget?.title}
          submitting={renameSubmitting}
          errorMessage={renameError}
          onCancel={closeRenameConvModal}
          onConfirm={confirmRenameConversation}
        />
        <ConversationDeleteModal
          visible={deleteConvTarget != null}
          conversationTitle={deleteConvTarget?.title}
          onCancel={closeDeleteConvModal}
          onConfirm={confirmDeleteConversation}
        />

        <MenuDismissBackdrop
          testID="all-conv-native-menu-backdrop"
          mode="native-menu"
          visible={nativeMenuBackdrop.backdropActive}
          onTouchEnd={onNativeMenuBackdropTouchEnd}
        />

        {!IS_IOS_LIQUID_GLASS && Platform.OS !== 'ios' && filterMenuOpen ? (
          <>
            <MenuDismissBackdrop
              testID="all-conv-filter-menu-backdrop"
              mode="popover"
              visible
              accessibilityLabel="关闭筛选菜单"
              onDismiss={() => {
                setFilterMenuOpen(false);
                onFilterMenuClose();
              }}
            />
            <View
              testID="all-conv-filter-menu-popover"
              accessibilityRole="menu"
              style={[
                styles.filterMenuCard,
                { top: filterMenuPos.top, right: filterMenuPos.right },
              ]}
            >
              <TouchableOpacity
                style={styles.fabMenuItem}
                activeOpacity={0.6}
                onPress={() => {
                  setFilterMenuOpen(false);
                  onFilterMenuClose();
                  setShowUnreadOnly(false);
                }}
              >
                <Ionicons name="chatbubbles-outline" size={20} color={colors.textPrimary} />
                <Text style={styles.fabMenuItemText}>全部对话</Text>
                {!showUnreadOnly ? (
                  <Ionicons name="checkmark" size={16} color={colors.primary} style={{ marginLeft: 'auto' }} />
                ) : null}
              </TouchableOpacity>
              <View style={styles.fabMenuDivider} />
              <TouchableOpacity
                style={styles.fabMenuItem}
                activeOpacity={0.6}
                onPress={() => {
                  setFilterMenuOpen(false);
                  onFilterMenuClose();
                  setShowUnreadOnly(true);
                }}
              >
                <Ionicons name="mail-unread-outline" size={20} color={colors.textPrimary} />
                <Text style={styles.fabMenuItemText}>仅未读</Text>
                {showUnreadOnly ? (
                  <Ionicons name="checkmark" size={16} color={colors.primary} style={{ marginLeft: 'auto' }} />
                ) : null}
              </TouchableOpacity>
              {archiveSupported ? (
                <>
                  <View style={styles.fabMenuDivider} />
                  <TouchableOpacity
                    style={styles.fabMenuItem}
                    activeOpacity={0.6}
                    onPress={() => {
                      setFilterMenuOpen(false);
                      onFilterMenuClose();
                      setArchiveOpen(true);
                    }}
                  >
                    <Ionicons name="archive-outline" size={20} color={colors.textPrimary} />
                    <Text style={styles.fabMenuItemText}>已归档的对话</Text>
                  </TouchableOpacity>
                </>
              ) : null}
            </View>
          </>
        ) : null}
      </SafeAreaView>
    </ConversationSwipeProvider>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: c.chatScreenBackground },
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
    topBarCenter: { alignItems: 'center', flex: 1 },
    headerTitle: { fontSize: TASK_FONT_SIZE_TITLE, fontWeight: '700', color: c.textHeader },
    headerActionBtn: {
      width: HEADER_CIRCLE_BTN_SIZE,
      height: HEADER_CIRCLE_BTN_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerRightSpacer: { width: HEADER_CIRCLE_BTN_SIZE, height: HEADER_CIRCLE_BTN_SIZE },
    headerBlock: { paddingTop: 4 },
    sectionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginVertical: 8,
      paddingHorizontal: 18,
    },
    sectionTitle: { fontSize: 14, fontWeight: '600', color: c.textSecondary },
    searchTitle: { flex: 1, minWidth: 0, marginRight: 8 },
    searchStatus: { fontSize: 13, color: c.textSecondary },
    searchProgress: { marginHorizontal: 18, marginBottom: 8, gap: 4, alignItems: 'flex-start' },
    searchProgressTrack: {
      alignSelf: 'stretch',
      height: 3,
      borderRadius: 2,
      backgroundColor: c.borderMuted,
      overflow: 'hidden',
    },
    searchProgressFill: { height: '100%', backgroundColor: c.primary },
    errorBar: { backgroundColor: c.errorBg, padding: 12, borderRadius: 8, marginBottom: 8, marginHorizontal: 18 },
    errorText: { fontSize: 14, color: c.danger, textAlign: 'center' },
    listContent: { paddingHorizontal: 0, paddingBottom: LIST_PADDING_BOTTOM_WITH_FOOTER },
    emptyListContent: { flexGrow: 1 },
    convLoading: { paddingVertical: 24, alignItems: 'center' },
    convEmpty: { paddingVertical: 32, alignItems: 'center' },
    convEmptyText: { marginTop: 8, fontSize: 13, color: c.placeholder },
    conversationFooterSpace: { height: 80 },
    refreshIndicatorFixed: {
      position: 'absolute',
      left: 0,
      right: 0,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 12,
      zIndex: 9,
    },
    bottomFade: { position: 'absolute', left: 0, right: 0, bottom: 0 },
    searchWrap: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingTop: 10,
    },
    searchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    searchInputAnim: { flex: 1, height: COMPOSER_PILL_SIZE, justifyContent: 'center' },
    searchInputBoxFill: { width: '100%' },
    searchInputBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingLeft: 17,
      paddingRight: 14,
      height: COMPOSER_PILL_SIZE,
      borderRadius: COMPOSER_CARD_RADIUS,
      backgroundColor: c.surface,
      ...shadowMenu,
    },
    searchInputBoxGlass: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingLeft: 17,
      paddingRight: 14,
      height: COMPOSER_PILL_SIZE,
    },
    searchInput: {
      flex: 1,
      fontSize: 15,
      color: c.textPrimary,
      padding: 0,
      marginTop: Platform.OS === 'android' ? -3 : -1,
      ...(Platform.OS === 'android' && {
        includeFontPadding: false,
        textAlignVertical: 'center' as const,
      }),
    },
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
    fabMenuItemText: { fontSize: 15, color: c.textPrimary },
  });
}
