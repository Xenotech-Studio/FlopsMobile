/**
 * DrawerTargetStageView —— compact 抽屉点击切页瞬间的轻量真实首帧层。
 *
 * 目的：解决「点击抽屉项时触感立即可发、但重页面同步冷挂载（Today/AllConversations/Project/Chat）
 * 会阻塞 UI 线程 160–250ms 导致抽屉卡顿或丢掉前半段关闭帧」的物理冲突。
 *
 * 原则：
 *  - 零白屏遮罩、零假数据：标题、时间、置顶/全部/项目对话列表、用户名欢迎语全部直接读取已在内存的真实 Context。
 *  - 按目标类型拆分最小订阅子组件，仅用纯 View / Text / Ionicons（不含 FlatList / SwipeableRow /
 *    GestureDetector / MenuView / Modal），挂载开销极低，使抽屉关闭 spring 与触感同拍即刻启动并满帧滑行。
 *  - pointerEvents="none"：绝不拦截任何点击或滑动；当抽屉滑过闭合阈值后，完整交互页面挂载接管并卸载本层。
 */
import React, { useMemo } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import type { ConversationListItem } from '../../api';
import type { DrawerActive } from '../../navigation/types';
import { useAppTheme } from '../../context/ThemeContext';
import { useSession } from '../../context/SessionContext';
import { useTask } from '../../context/TaskContext';
import { useTimeZone } from '../../context/TimeZoneContext';
import {
  useAwaitingUserConvMap,
  useBgTaskRunningConvMap,
  useConversationArchiveState,
  useConversations,
  usePinnedConversations,
  useProjectConversations,
  useRunningConvMap,
  useUnreadConvMap,
} from '../../context/ConversationContext';
import type { AppColors } from '../../theme/appColors';
import {
  COMPOSER_CARD_RADIUS,
  COMPOSER_PILL_SIZE,
  HEADER_CIRCLE_BTN_SIZE,
  bottomInsetTotal,
} from '../../theme/layout';
import { LIST_ROW_TITLE_SIZE, TASK_FONT_SIZE_TITLE } from '../../theme/typography';
import { getBottomInsetSync, getScreenCornerRadiusSync, isSquareScreen } from '../../utils/screenInfo';
import { civilDateParts, formatUserInstant, userInstantParts } from '../../utils/userTime';
import { InboxAwaitingUserIcon, InboxBgTaskIcon, InboxRunSpinner, InboxUnreadCheck } from '../../components/InboxListIndicators';

const MAX_STAGE_ROWS = 9;
const MAX_TODAY_PIN_ROWS = 6;

function formatTodayDate(dayToken: Date, timeZone: string): string {
  const day = civilDateParts(dayToken);
  const now = userInstantParts(new Date(), timeZone);
  if (!day || !now) return '';
  return `${day.month}月${day.day}日 ${String(now.hour).padStart(2, '0')}:${String(now.minute).padStart(2, '0')}`;
}

function formatConvTime(isoString: string | undefined, timeZone: string): string | null {
  if (!isoString) return null;
  return (
    formatUserInstant(isoString, timeZone, {
      year: '2-digit',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }) || isoString
  );
}

function StageCircleIcon({
  icon,
  size = 22,
  colors,
}: {
  icon: string;
  size?: number;
  colors: AppColors;
}) {
  return (
    <View
      style={[
        staticStyles.circleBtn,
        {
          backgroundColor: colors.surface,
          borderColor: colors.borderMuted,
        },
      ]}
    >
      <Ionicons name={icon as never} size={size} color={colors.textPrimary} />
    </View>
  );
}

function StageConversationRows({
  rows,
  timeZone,
  colors,
}: {
  rows: ConversationListItem[];
  timeZone: string;
  colors: AppColors;
}) {
  const unreadMap = useUnreadConvMap();
  const runningMap = useRunningConvMap();
  const bgRunningMap = useBgTaskRunningConvMap();
  const awaitingUserMap = useAwaitingUserConvMap();
  return (
    <>
      {rows.map((item) => {
        const title = (item.title && item.title.trim()) || '新对话';
        const timeLabel = formatConvTime(item.updated_at, timeZone);
        const awaitingUser = Boolean(awaitingUserMap[item.id]);
        const running = Boolean(runningMap[item.id]);
        const bgRunning = Boolean(bgRunningMap[item.id]);
        const unread = Boolean(unreadMap[item.id]);
        return (
          <View
            key={item.id}
            style={[
              staticStyles.convRow,
              { borderBottomColor: colors.conversationListSeparator },
            ]}
          >
            <View style={staticStyles.convMain}>
              <View style={staticStyles.convTitleRow}>
                <Text
                  style={[staticStyles.convTitle, { color: colors.textPrimary }]}
                  numberOfLines={1}
                >
                  {title}
                </Text>
                {awaitingUser ? (
                  <InboxAwaitingUserIcon />
                ) : running ? (
                  <InboxRunSpinner />
                ) : bgRunning ? (
                  <InboxBgTaskIcon />
                ) : unread ? (
                  <InboxUnreadCheck />
                ) : null}
              </View>
              {timeLabel ? (
                <Text
                  style={[staticStyles.convMeta, { color: colors.placeholder }]}
                  numberOfLines={1}
                >
                  {timeLabel}
                </Text>
              ) : null}
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
          </View>
        );
      })}
    </>
  );
}

type StageLayoutProps = {
  colors: AppColors;
  isDark: boolean;
  topInset: number;
  headerHeight: number;
  bottomInset: number;
  bottomBarOffset: number;
  squareScreen: boolean;
};

function TodayStage({
  colors,
  isDark,
  topInset,
  headerHeight,
  bottomInset,
  bottomBarOffset,
  squareScreen,
}: StageLayoutProps) {
  const { todayDate } = useTask();
  const { timeZone } = useTimeZone();
  const { pinnedConversations } = usePinnedConversations();
  const { archivedIds } = useConversationArchiveState();
  const rows = useMemo(
    () => pinnedConversations.filter((c) => !archivedIds.has(c.id)).slice(0, MAX_TODAY_PIN_ROWS),
    [pinnedConversations, archivedIds]
  );
  const title = useMemo(() => formatTodayDate(todayDate, timeZone), [todayDate, timeZone]);
  const pillBg = isDark ? 'rgba(34,34,38,0.94)' : 'rgba(255,255,255,0.96)';
  const pillActiveBg = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)';

  return (
    <>
      <View style={[staticStyles.topBar, { paddingTop: topInset + 8 }]}>
        <StageCircleIcon icon="menu-outline" size={24} colors={colors} />
        <View style={staticStyles.topBarCenter}>
          <Text style={[staticStyles.headerTitle, { color: colors.textHeader }]} numberOfLines={1}>
            {title}
          </Text>
        </View>
        <StageCircleIcon icon="ellipsis-horizontal" size={20} colors={colors} />
      </View>

      <View style={[staticStyles.body, { paddingTop: headerHeight + 8 }]}>
        <View style={staticStyles.sectionRow}>
          <Text style={[staticStyles.sectionTitle, { color: colors.textSecondary }]}>
            Pin 的对话
          </Text>
          <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
        </View>
        <StageConversationRows rows={rows} timeZone={timeZone} colors={colors} />
      </View>

      <View
        style={[
          staticStyles.bottomBarRow,
          { bottom: bottomInset + bottomBarOffset, paddingHorizontal: squareScreen ? 16 : 22 },
        ]}
      >
        <View
          style={[
            staticStyles.tabPill,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <View style={[staticStyles.tabItem, { backgroundColor: pillActiveBg }]}>
            <Ionicons name="chatbubbles-outline" size={18} color={colors.textPrimary} />
            <Text style={[staticStyles.tabText, { color: colors.textPrimary }]}>对话</Text>
          </View>
          <View style={staticStyles.tabItem}>
            <Ionicons name="list-outline" size={18} color={colors.textSecondary} />
            <Text style={[staticStyles.tabText, { color: colors.textSecondary }]}>任务</Text>
          </View>
          <View style={staticStyles.tabItem}>
            <Ionicons name="search-outline" size={18} color={colors.textSecondary} />
            <Text style={[staticStyles.tabText, { color: colors.textSecondary }]}>搜索</Text>
          </View>
        </View>
        <View
          style={[
            staticStyles.fabCircle,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <Ionicons name="add" size={24} color={colors.textPrimary} />
        </View>
      </View>
    </>
  );
}

function AllConversationsStage({
  colors,
  isDark,
  topInset,
  headerHeight,
  bottomInset,
  bottomBarOffset,
  squareScreen,
}: StageLayoutProps) {
  const { timeZone } = useTimeZone();
  const allConvs = useConversations();
  const { archivedIds } = useConversationArchiveState();
  const rows = useMemo(
    () => allConvs.filter((c) => !archivedIds.has(c.id)).slice(0, MAX_STAGE_ROWS),
    [allConvs, archivedIds]
  );
  const pillBg = isDark ? 'rgba(34,34,38,0.94)' : 'rgba(255,255,255,0.96)';

  return (
    <>
      <View style={[staticStyles.topBar, { paddingTop: topInset + 8 }]}>
        <StageCircleIcon icon="menu-outline" size={24} colors={colors} />
        <View style={staticStyles.topBarCenter}>
          <Text style={[staticStyles.headerTitle, { color: colors.textHeader }]} numberOfLines={1}>
            全部会话
          </Text>
        </View>
        <View style={staticStyles.headerActionSpacer}>
          <Ionicons name="filter-outline" size={20} color={colors.textSecondary} />
        </View>
      </View>

      <View style={[staticStyles.body, { paddingTop: headerHeight + 8 }]}>
        <StageConversationRows rows={rows} timeZone={timeZone} colors={colors} />
      </View>

      <View
        style={[
          staticStyles.bottomInputWrap,
          { bottom: bottomInset + bottomBarOffset, paddingHorizontal: squareScreen ? 16 : 26 },
        ]}
      >
        <View
          style={[
            staticStyles.searchPill,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <Ionicons name="search" size={18} color={colors.textMuted} />
          <Text style={[staticStyles.inputHint, { color: colors.placeholder }]}>搜索对话</Text>
        </View>
      </View>
    </>
  );
}

function ProjectStage({
  projectId,
  projectName,
  colors,
  isDark,
  topInset,
  headerHeight,
  bottomInset,
  bottomBarOffset,
  squareScreen,
}: StageLayoutProps & { projectId: string; projectName?: string }) {
  const { projects } = useTask();
  const { timeZone } = useTimeZone();
  const projectConvs = useProjectConversations(projectId);
  const { archivedIds } = useConversationArchiveState();
  const rows = useMemo(
    () => projectConvs.filter((c) => !archivedIds.has(c.id)).slice(0, MAX_STAGE_ROWS),
    [projectConvs, archivedIds]
  );
  const title = useMemo(() => {
    if (projectName) return projectName;
    return projects.find((p) => p.id === projectId)?.name || projectId;
  }, [projectId, projectName, projects]);
  const pillBg = isDark ? 'rgba(34,34,38,0.94)' : 'rgba(255,255,255,0.96)';
  const pillActiveBg = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)';

  return (
    <>
      <View style={[staticStyles.topBar, { paddingTop: topInset + 8 }]}>
        <StageCircleIcon icon="menu-outline" size={24} colors={colors} />
        <View style={staticStyles.topBarCenter}>
          <Text style={[staticStyles.headerTitle, { color: colors.textHeader }]} numberOfLines={1}>
            {title}
          </Text>
        </View>
        <StageCircleIcon icon="add" size={24} colors={colors} />
      </View>

      <View style={[staticStyles.body, { paddingTop: headerHeight + 8 }]}>
        <StageConversationRows rows={rows} timeZone={timeZone} colors={colors} />
      </View>

      <View
        style={[
          staticStyles.bottomBarRow,
          { bottom: bottomInset + bottomBarOffset, paddingHorizontal: squareScreen ? 16 : 22 },
        ]}
      >
        <View
          style={[
            staticStyles.tabPill,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <View style={[staticStyles.tabItem, { backgroundColor: pillActiveBg }]}>
            <Ionicons name="chatbubbles-outline" size={18} color={colors.textPrimary} />
            <Text style={[staticStyles.tabText, { color: colors.textPrimary }]}>Chats</Text>
          </View>
          <View style={staticStyles.tabItem}>
            <Ionicons name="list-outline" size={18} color={colors.textSecondary} />
            <Text style={[staticStyles.tabText, { color: colors.textSecondary }]}>Tasks</Text>
          </View>
          <View style={staticStyles.tabItem}>
            <Ionicons name="calendar-outline" size={18} color={colors.textSecondary} />
            <Text style={[staticStyles.tabText, { color: colors.textSecondary }]}>Calendar</Text>
          </View>
          <View style={staticStyles.tabItem}>
            <Ionicons name="git-network-outline" size={18} color={colors.textSecondary} />
            <Text style={[staticStyles.tabText, { color: colors.textSecondary }]}>Flow</Text>
          </View>
        </View>
        <View
          style={[
            staticStyles.fabCircle,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <Ionicons name="add" size={24} color={colors.textPrimary} />
        </View>
      </View>
    </>
  );
}

function ChatStage({
  conversationId,
  conversationTitle,
  colors,
  isDark,
  topInset,
  headerHeight,
  bottomInset,
  bottomBarOffset,
}: StageLayoutProps & { conversationId?: string; conversationTitle?: string }) {
  const { session } = useSession();
  const title = conversationId ? conversationTitle || '新对话' : 'Flops';
  const pillBg = isDark ? 'rgba(34,34,38,0.94)' : 'rgba(255,255,255,0.96)';

  return (
    <>
      <View style={[staticStyles.topBar, { paddingTop: topInset + 8 }]}>
        <StageCircleIcon icon="menu-outline" size={24} colors={colors} />
        <View style={[staticStyles.topBarCenter, staticStyles.chatTitleAlign]}>
          <Text style={[staticStyles.headerTitle, { color: colors.textHeader }]} numberOfLines={1}>
            {title}
          </Text>
        </View>
        <StageCircleIcon icon="ellipsis-horizontal" size={20} colors={colors} />
      </View>

      <View style={[staticStyles.body, { paddingTop: headerHeight + 8 }]}>
        {!conversationId ? (
          <View style={staticStyles.chatWelcome}>
            <Text style={[staticStyles.welcomeTitle, { color: colors.textHeader }]}>
              Hi, {session?.user_id ?? ''}
            </Text>
            <Text style={[staticStyles.welcomeSubtitle, { color: colors.textMuted }]}>
              输入第一句话开始对话。
            </Text>
          </View>
        ) : null}
      </View>

      <View
        style={[
          staticStyles.bottomInputWrap,
          { bottom: bottomInset + bottomBarOffset + 12, paddingHorizontal: 16 },
        ]}
      >
        <View
          style={[
            staticStyles.composerPill,
            { backgroundColor: pillBg, borderColor: colors.borderMuted },
          ]}
        >
          <Ionicons name="add" size={22} color={colors.textSecondary} />
          <Text style={[staticStyles.inputHint, { color: colors.placeholder, flex: 1 }]}>
            输入你的第一句话...
          </Text>
          <Ionicons name="mic-outline" size={20} color={colors.textMuted} />
          <View style={[staticStyles.sendBtn, { backgroundColor: colors.textMuted }]}>
            <Ionicons name="arrow-up" size={18} color="#fff" />
          </View>
        </View>
      </View>
    </>
  );
}

function SimpleHeaderStage({
  title,
  colors,
  topInset,
}: {
  title: string;
  colors: AppColors;
  topInset: number;
}) {
  return (
    <View style={[staticStyles.topBar, { paddingTop: topInset + 8 }]}>
      <StageCircleIcon icon="menu-outline" size={24} colors={colors} />
      <View style={staticStyles.topBarCenter}>
        <Text style={[staticStyles.headerTitle, { color: colors.textHeader }]} numberOfLines={1}>
          {title}
        </Text>
      </View>
      <View style={staticStyles.headerActionSpacer} />
    </View>
  );
}

export const DrawerTargetStageView = React.memo(function DrawerTargetStageView({
  target,
}: {
  target: DrawerActive;
}) {
  const { colors, isDark } = useAppTheme();
  const insets = useSafeAreaInsets();
  const bottomInset = useMemo(() => {
    const sync = getBottomInsetSync();
    return Math.max(sync ?? 0, insets.bottom);
  }, [insets.bottom]);
  const headerHeight = insets.top + 8 + 12 + HEADER_CIRCLE_BTN_SIZE;
  const squareScreen = isSquareScreen(insets.top, getScreenCornerRadiusSync());
  const bottomBarOffset = Math.max(bottomInsetTotal(bottomInset) - bottomInset + 2, 16);
  const bgColor = target.kind === 'miniApps' ? colors.backgroundSecondary : colors.chatScreenBackground;

  const layoutProps: StageLayoutProps = {
    colors,
    isDark,
    topInset: insets.top,
    headerHeight,
    bottomInset,
    bottomBarOffset,
    squareScreen,
  };

  return (
    <View
      testID={`drawer-stage-${target.kind}`}
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFillObject,
        staticStyles.root,
        { backgroundColor: bgColor, paddingBottom: bottomInset },
      ]}
    >
      {target.kind === 'today' ? (
        <TodayStage {...layoutProps} />
      ) : target.kind === 'allConversations' ? (
        <AllConversationsStage {...layoutProps} />
      ) : target.kind === 'project' ? (
        <ProjectStage
          {...layoutProps}
          projectId={target.projectId}
          projectName={target.projectName}
        />
      ) : target.kind === 'chat' ? (
        <ChatStage
          {...layoutProps}
          conversationId={target.conversationId}
          conversationTitle={target.conversationTitle}
        />
      ) : target.kind === 'docs' ? (
        <SimpleHeaderStage title="文档" colors={colors} topInset={insets.top} />
      ) : (
        <SimpleHeaderStage title="小应用" colors={colors} topInset={insets.top} />
      )}
    </View>
  );
});

const staticStyles = StyleSheet.create({
  root: {
    zIndex: 20,
    overflow: 'hidden',
  },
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
  topBarCenter: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  chatTitleAlign: {
    alignItems: 'flex-start',
    paddingLeft: 12,
  },
  headerTitle: {
    fontSize: TASK_FONT_SIZE_TITLE,
    fontWeight: '700',
  },
  circleBtn: {
    width: HEADER_CIRCLE_BTN_SIZE,
    height: HEADER_CIRCLE_BTN_SIZE,
    borderRadius: HEADER_CIRCLE_BTN_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerActionSpacer: {
    width: HEADER_CIRCLE_BTN_SIZE,
    height: HEADER_CIRCLE_BTN_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
  },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginVertical: 8,
    paddingHorizontal: 18,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  convRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  convMain: {
    flex: 1,
    minWidth: 0,
  },
  convTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  convTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: LIST_ROW_TITLE_SIZE,
    fontWeight: '400',
  },
  convMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  chatWelcome: {
    paddingVertical: 40,
    paddingHorizontal: 28,
  },
  welcomeTitle: {
    fontSize: 22,
    fontWeight: '700',
    marginBottom: 8,
  },
  welcomeSubtitle: {
    fontSize: 15,
  },
  bottomBarRow: {
    position: 'absolute',
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  tabPill: {
    flex: 1,
    height: 54,
    borderRadius: 27,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  tabItem: {
    flex: 1,
    height: '100%',
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  tabText: {
    fontSize: 10,
    fontWeight: '500',
  },
  fabCircle: {
    width: 54,
    height: 54,
    borderRadius: 27,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomInputWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
  },
  searchPill: {
    height: COMPOSER_PILL_SIZE,
    borderRadius: COMPOSER_CARD_RADIUS,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  composerPill: {
    height: Math.max(COMPOSER_PILL_SIZE, 50),
    borderRadius: COMPOSER_CARD_RADIUS,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 14,
    paddingRight: 8,
  },
  inputHint: {
    fontSize: 15,
  },
  sendBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: Platform.OS === 'ios' ? 0.65 : 0.75,
  },
});
