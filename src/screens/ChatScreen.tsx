import { useComposerDraft } from '../hooks/useComposerDraft';
import {
  composerDraftKey,
  draftFromEditorState,
  draftToSlateDocument,
  EMPTY_COMPOSER_DRAFT,
} from '../utils/composerDraft';
import {
  cancelAllDraftUploadsForKey,
  cancelDraftAttachmentUpload,
  cleanupStagedAttachmentFile,
  pendingFromDraftAttachment,
  rebindTransientDraftUploads,
  reconcileRestoredAttachments,
  startDraftAttachmentUpload,
  subscribeDraftUploadUpdates,
} from '../chat/draftAttachments';
import {
  PendingImageMarkupModal,
  type AnnotatedImageConfirmResult,
  type PendingImageMarkupTarget,
} from '../components/imageViewer/PendingImageMarkupModal';
import { ConversationDraftVisibilityModal } from '../components/ConversationDraftVisibilityModal';
import {
  applyAnnotatedAttachmentReplacement,
  resolvePendingImagePreviewUri,
} from '../components/imageViewer/imageMarkupMath';
import { injectionAttachments, injectionBlocks, reconcileInjections, upsertInjection} from '../utils/injectionIdentity';
import {
  DEFAULT_MID_GEN_SEND_MODE,
  normalizeMidGenerationSendMode,
  resolveMobileMidGenerationAction,
  type MidGenerationSendMode,
} from '../utils/midGenerationSendMode';
import {createRegenerateSnapshot, confirmedRegenerate, resolveRegenerateAnchor, findRegenerateTarget, MISSING_REGENERATE_ANCHOR, type RegenerateAnchor, type RegenerateSnapshot} from '../utils/regenerateRequest';
import {newInputId, retainInput, listInputs, discardInput, cancellationOutcome, type InputRecord} from '../utils/inputOutbox';
import {startInputPresentation, projectInputs} from '../utils/inputPresentation';
import {
  createThinkingHeartbeatController,
  type ThinkingHeartbeatEventPayload,
} from '../utils/thinkingHeartbeatState';
import { resolveConversationRef } from '../api';
import { ConversationReferencesContext } from '../chat/ConversationReferences';
import { ConversationReferencePicker } from '../chat/ConversationReferencePicker';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  Pressable,
  StyleSheet,
  ScrollView,
  Image,
  Platform,
  Modal,
  PanResponder,
  ActivityIndicator,
  Animated,
  AppState,
  Alert,
  ActionSheetIOS,
  Keyboard,
  TextInput,
  Dimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { AudioManager } from 'react-native-audio-api';
import BottomSheet, {
  useGestureEventsHandlersDefault,
  type GestureEventsHandlersHookType,
} from '@gorhom/bottom-sheet';
import {
  KeyboardAvoidingView,
  useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller';
import LinearGradient from 'react-native-linear-gradient';
import Reanimated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  interpolateColor,
  runOnJS,
  useAnimatedReaction,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRoute, useNavigation, useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { convProfileLog } from '../debug/conversationLoadProfile';
import { PRESS_SPRING_CONFIG } from '../constants/animation';
import { useSession } from '../context/SessionContext';
import { useConversationBackgroundTasks, useConversationsStatus, useManualUnreadHold, useSetActiveConversation, useSubscribeHistoryInvalidation, useUnreadConvMap } from '../context/ConversationContext';
import {
  useTtsPlayback,
  synthesizeAndTogglePlayback,
  resolveActiveTtsParaIdx,
  isTtsPlaybackSupported,
} from '../audio/ttsPlayer';
import {
  setActiveConversation as setRealtimeActiveConversation,
  clearActiveConversation as clearRealtimeActiveConversation,
  registerAudioSavedListener,
  setTtsDeviceEnabled,
  useTtsDeviceEnabled,
} from '../audio/ttsRealtime';
import { confirmEnableBroadcastMode } from '../audio/confirmEnableBroadcastMode';
import { bytesToBase64, getCachedKAgent, getCachedKConv } from '../lib/srp';
import type { RootStackParamList } from '../navigation/types';
import {
  createConversation,
  streamChatV2Loop,
  cancelConversation,
  NonLatestRegenerateConfirmError,
  enqueueSendQueue,
  getSendQueue,
  getLocalExecutorDevices,
  getLocalExecutorCodingSessions,
  type SendQueueItem,
  deleteSendQueueItem,
  injectSendQueueItem,
  uninjectSendQueueItem,
  submitSafetyDecision,
  submitConversationAccessDecision,
  submitConversationTitlesDecision,
  answerAskUserQuestion,
  getConversation,
  getConversationMeta,
  getMessagesBefore,
  CHAT_MESSAGES_INITIAL_LIMIT,
  getLayoutPreferences,
  setLayoutPreferences,
  getModelsConfig,
  selectModel,
  marketIdOf,
  getAgentIds,
  getAgentProfile,
  type ModelsConfigResponse,
  type ChatStreamEvent,
  type ChatStreamFrameMeta,
  type ChatV2StreamStart,
  type ConversationMessage,
  type Conversation,
  type ConversationAttachment,
  postCowriterLayout,
  type UsageStats,
  type UsageRun,
  type AgentProfile,
  type ContextSummary,
  type MessageWindow,
} from '../api';
import {
  rawMessagesToLocal,
  normalizeFlopsAttachments,
  type FlopsAttachment,
  rawMessagesToLocalWithUsageMap,
  resolveLocalAssistantIndexFromRawUsageIndex,
  type PendingSafetyReview,
  type StreamBlock,
  type ChatMessage,
  type ToolResult,
  type TaskEventPayload,
} from '../utils/chatLocalMessages';
import {
  formatUsageTiny,
  formatUsageHoverDetail,
  formatConversationUsageHeaderLine,
  getConversationContextCompressMessagePercent,
  getComposerContextRingPercent,
  formatContextComposerHoverDetail,
} from '../utils/formatUsage';
import { resolveContextCompressDividerPlacement } from '../utils/contextCompress';
import { normalizeUsageCurrencyMode, type UsageCurrencyMode } from '../constants/pricingDisplay';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Svg, { Path } from 'react-native-svg';
import Clipboard from '@react-native-clipboard/clipboard';
import { MenuView } from '@react-native-menu/menu';
import { MenuDismissBackdrop, useNativeMenuBackdrop } from '../components/NativeMenuBackdrop';
import { pick, types, errorCodes, isErrorWithCode } from '@react-native-documents/picker';
import {
  launchImageLibrary,
  launchCamera,
  type ImagePickerResponse,
} from 'react-native-image-picker';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { MarkdownContent } from '../components/MarkdownContent';
import { computeMessageBlocksCodeRefSuppression } from '../components/stableMarkdownTree';
import { BlurHeaderBackground } from '../components/BlurHeaderBackground';
import { SystemBars } from 'react-native-edge-to-edge';
import { createSheetSnapInFlightGuard } from '../utils/cobrowserDockGeometry';
import {
  computeExpectedSheetVisualTopY,
  createCobrowserSheetSettleController,
  type CobrowserSheetSettleController,
} from '../utils/cobrowserSheetSettle';
import type { CobrowserTopChromeTheme } from '../utils/cobrowserPageTheme';
import { resolveCobrowserShouldHideChat } from '../utils/cobrowserInputFocus';
import { AnimatedBouncyGlassCard } from '../components/BouncyGlassCard';
import {
  HEADER_CAPSULE_ICON_PRESS_OPACITY,
  HEADER_CIRCLE_BTN_SIZE,
  bottomInsetTotal,
} from '../theme/layout';
import { getBottomInsetSync } from '../utils/screenInfo';
import {
  chatInputOverlayGradient,
  collabSheetTopFadeStops,
  toolPreviewFadeGradient,
} from '../theme/appColors';
import { useAppTheme } from '../context/ThemeContext';
import { HamburgerButton } from './shell/HamburgerButton';
import { DividerHandle, dividerHandleStyles, DIVIDER_TOGGLE_W } from './shell/DividerHandle';
import { useReportSidebarHandleHidden } from './shell/DrawerContext';
import {
  AnimatedCircleButton,
  IS_IOS_LIQUID_GLASS,
  type AnimatedCircleButtonMenuAction,
} from '../components/AnimatedCircleButton';
import {
  createChatStyles,
  COMPOSER_CARD_RADIUS,
  COMPOSER_TEXT_INSET_SHORT,
  COMPOSER_TEXT_INSET_TALL,
} from './chat/ChatScreen.styles';
import { ChatMessageArea, type ChatMessageAreaHandle } from './chat/ChatMessageArea';
import { createBottomPinState } from '../utils/chatBottomPin';
import { WorkspaceBody } from './chat/WorkspaceBody';
import {
  applyCollabLayoutPayload,
  buildCollabSelectTabBody,
  collabLayoutActive,
  collabLayoutEqual,
  collabLayoutFromConversationMeta,
  EMPTY_COLLAB_LAYOUT,
  resolveEffectiveCollabLayout,
  type CollabLayoutState,
  type CollabTabRef,
} from '../utils/collabLayout';
import { subscribeCollabLayoutFrame } from '../utils/collabLayoutBus';
import {
  collabDetentPosition,
  collabSheetPrefsReady,
  ensureCollabSheetPrefs,
  flushCollabSheetPrefs,
  nearestCollabDetent,
  readCollabSheetPref,
  saveCollabSheetPref,
} from '../utils/collabSheetPrefs';
import { ThinkingBlockView } from './chat/ThinkingBlockView';
import { TaskEventCardView, UserInjectionInline } from './chat/TaskEventCardView';
import { ComposerContextRing } from './chat/ComposerContextRing';
import { isClosedThinkingBlock, isToolPackageNavBlock } from '../utils/chatStreamBlockKinds';
import { mergeToolResultChunk } from '../utils/toolResultPatch';
import { truncateMessagesAfterLastUser } from '../utils/chatMessageWindow';
import {
  clearResumeSnapshot,
  saveResumeSnapshot,
  takeResumeSnapshot,
} from '../utils/chatResumeCache';
import { usageRunEqual } from '../utils/usageRuns';
import { ansiToSegments } from '../utils/ansiToSegments';
import {
  parseFileToolArgs,
  parseReadPagesBlockArgs,
  isFetchUrlRenderedSummarize,
  readPagesResultEntryCount,
  readPagesFinishedCount,
  readPagesSuccessStats,
  readPagesReadingEntries,
  decodeUrlPctForDisplay,
  getReadPagesListSortBucket,
  tryParsePartialReadingStream,
  parseVisualWidget,
  formatWidgetEcho,
} from '../utils/toolCardParsers';
import { ReadPagesDetailSheet } from '../components/ReadPagesDetailSheet';
import { BackgroundTasksSheet } from '../components/BackgroundTasksSheet';
import {
  HEADER_CAPSULE_REVEAL_IN_MS,
  HEADER_CAPSULE_REVEAL_OUT_MS,
  computeCapsuleSlotOpacity,
  computeCapsuleSlotWidth,
  computeChatHeaderCapsuleWidth,
} from '../utils/headerCapsuleReveal';
import { ChatBackgroundTasksButton } from '../components/ChatBackgroundTasksButton';
import { ModelSelectSheet } from '../components/ModelSelectSheet';
import type { ModelSelectOption } from '../components/ModelSelectSheet';
import { BlurSelectSheet } from '../components/BlurSelectSheet';
import { IOSStyleSwitch } from '../components/IOSStyleSwitch';
import { resolveAgentDisplayLabel } from '../utils/agentDisplay';
import { VoiceDictationSession } from '../utils/voiceDictationMobile';
import { UsageDetailModal } from '../components/UsageDetailModal';
import { SubagentViewOverlay } from '../components/SubagentViewOverlay';
import { ContextCompressDividerRow } from '../components/ContextCompressDividerRow';
import { SearchEngineCard } from './chat-cards/SearchEngineCard';
import { FileWriteCard } from './chat-cards/FileWriteCard';
import { FileEditCard } from './chat-cards/FileEditCard';
import { ExecCommandCard } from './chat-cards/ExecCommandCard';
import { DefaultToolCard } from './chat-cards/DefaultToolCard';
import { SubagentCard } from './chat-cards/SubagentCard';
import { SubagentMetaCard } from './chat-cards/SubagentMetaCard';
import { AskUserQuestionCard } from './chat-cards/AskUserQuestionCard';
import { ReadPagesCard } from './chat-cards/ReadPagesCard';
import { VisualWidgetCard } from './chat-cards/VisualWidgetCard';
import {
  FlowDocSlateAdapter,
  slateDocumentToContent,
  type SlateDocument,
} from '../flowdoc-native-input';
import type { FlowDocInputHandle } from '../flowdoc-native-input';
import {
  hydrateUserMessageToSlateDocument,
  serializeSlateDocumentToUserMessage,
  buildFlowDocFullRef,
  type FlopsRef,
} from '../chat/flopsRefs';
import {
  applyToolPackageNavResultToOpened,
  formatAutoOpenPackagesHint,
  resolvePendingAutoOpenPackages,
} from '../chat/refAutoOpenPackages';
import {
  DIRECT_SUBAGENT_SOURCE,
  applyMobileDirectCancel,
  applyMobileDirectDeviceSelect,
  applyMobileDirectSessionSelect,
  beginMobileAutoResumeRecovery,
  buildDirectSessionOptions,
  buildDirectSubagentAutoResumeSubmission,
  buildDirectSubagentSubmission,
  detectDirectSubagentCommand,
  extractMobileAutoResumeRecoveryContext,
  extractPreviousTurnDirectSubagentTarget,
  filterAndSortDirectDevices,
  isDirectSubagentQueueItem,
  matchDirectSubagentCommands,
  openMobileDirectDevicePicker,
  parseDirectSubagentAutoResumeShortcut,
  shouldMobileRecoverDirectRejection,
  type DirectDeviceOption,
  type DirectSessionOption,
  type DirectSubagentCommandSpec,
} from '../chat/directSubagent';
import { UserMessageImages } from '../chat/UserMessageImages';
import { extractInjectionImages, extractUserMessageImages, filterInjectionImages, type UserMessageImage } from '../chat/userMessageMedia';
import { UserMessageContent } from '../chat/UserMessageContent';
import { flopsRefsForView, flopsRefsUnavailable, requireReadableFlopsRefs, requireReadableQueueMessage } from '../chat/flopsRefsState';
import { FlowDocPickerModal } from '../chat/FlowDocPickerModal';
import {
  buildOutboundChatMessage,
  readyAttachmentsToFlops,
  formatFileSize,
  fileTypeMeta,
  type PendingAttachment,
  isChatImageAttachment,
} from '../chat/composerAttachments';
import { FlowDocEditCard } from './chat-cards/FlowDocEditCard';
import { FlowDocPatchCard } from './chat-cards/FlowDocPatchCard';
import { FlowDocWriteCard } from './chat-cards/FlowDocWriteCard';
import { FlowDocReadCard } from './chat-cards/FlowDocReadCard';
import { FlowDocGetTreeCard } from './chat-cards/FlowDocGetTreeCard';
import { useResponsive } from '../hooks/useResponsive';
import { isPlyAttachment } from '../flowdoc-native-input/plyAttachment';
import ResizeBlurNative from '../flowdoc-native-input/spec/BouncyGlassCardNativeComponent';
import {COLLAB_RESIZE_BLUR_CONFIG} from './chat/collabResizeBlurConfig';
import { DeferredWidthView } from './docs/DeferredWidthView';
import { GestureDetector } from 'react-native-gesture-handler';
import { collabWorkspaceActive, useCollabColumns } from '../hooks/useCollabColumns';

const AnimatedResizeBlur = Reanimated.createAnimatedComponent(ResizeBlurNative);
const AnimatedKeyboardAvoidingView = Reanimated.createAnimatedComponent(KeyboardAvoidingView);

type ToolBlock = Extract<StreamBlock, { type: 'tool' }>;

function mergeToolBlockResultForSafetyEvent(
  prevResult: unknown,
  event: Extract<ChatStreamEvent, { type: 'safety_confirmation_required' }>,
): unknown {
  const dp = event.delete_pending;
  if (!dp || typeof dp !== 'object') return prevResult;
  const base =
    prevResult && typeof prevResult === 'object' && !Array.isArray(prevResult)
      ? { ...(prevResult as Record<string, unknown>) }
      : {};
  const out: Record<string, unknown> = {
    ...base,
    requires_double_check: true,
  };
  if (dp.delete_target != null) out.delete_target = dp.delete_target;
  if (dp.preflight_stats != null) out.preflight_stats = dp.preflight_stats;
  if (dp.description != null) out.description = dp.description;
  const cwd = String(event.cwd || '').trim();
  if (cwd) out.cwd = cwd;
  return out;
}

const STREAM_TIMEOUT_MS = 300000;

/** 忙态时允许排队的图卡回注条数软上限（与 Web WIDGET_ECHO_QUEUE_SOFT_MAX 一致），超出直接丢弃 */
const WIDGET_ECHO_QUEUE_SOFT_MAX = 3;

/** worklet 里要用的平台判断：hoist 成模块常量，避免在 worklet 闭包里捕获整个 Platform 对象。 */
const IS_ANDROID = Platform.OS === 'android';

/** 协同模式 sheet 的中/高两档（占 sheet 容器高度的比例）。
 *  聊天区高度就是当前档高（见 collabSheetSnapHeights / collabSheetChatHeight），
 *  所以档位必须是我们自己定的像素、两处同源；分家一次，视口就整体差一截。 */
const COLLAB_SHEET_MID_RATIO = 0.58;
const COLLAB_SHEET_MAX_RATIO = 0.92;
/** sheet 顶部把手那一条的高度。与 gorhom 默认握把等高（padding 10 + 指示条 4 + padding 10）。
 *
 *  它现在**只是把手的高度**，不再从聊天区高度里扣掉：滚动内容已经顶进把手区、从 sheet
 *  顶沿起画（见 collabSheetContent 的负 marginTop）。这个数改去当消息区的 headerHeight ——
 *  也就是滚动内容的顶部留白基数，于是「静止时最上面那条消息落在哪」跟改动前一模一样。 */
const COLLAB_SHEET_HANDLE_H = 24;
/**
 * 【顶部淡出带】随档位变的是**实色平台的长度**（不是带子总长）。
 *
 * 规律：**sheet 驻留得越高，纵向预算越足，就留越长的纯色给把手**。
 *  - peek 0 ：sheet 只剩贴着 composer 的一条，一共没几十 pt，不能拿来铺 chrome ——
 *    平台归零，从 sheet 顶沿就开始化开。
 *  - max 24：整个把手区都是纯色，握把稳稳坐在实色上；化开段接在把手下沿之后。
 *  - mid 10：中间。
 * 三档之间连续插值，靠 collabSheetPosition 全程跟手（见 collabFadeShiftStyle）。
 */
const COLLAB_FADE_PLATEAU_PEEK = 0;
/**
 * 12 → 8 / 24 → 16：整体压矮三分之一（等距关系保留：0 / 8 / 16）。
 *
 * **max 档没有代价**：16 > 握把下沿 14，握把仍整段坐在 alpha 1 的纯色上。
 * **mid 档是取舍**：平台 8 落在握把上沿之前，握把背后从 y10 的 0.96 一路到 y14 的 0.72 ——
 * 也就是握把下半段背后开始透出约三成内容。这是"平台再矮一点"要付的账，不是失误；
 * 觉得糊了就把 8 往回加（每 +2pt 大约把 y14 处抬回 0.08）。
 * peek 恒为 0 是设计：它就该从顶沿开始化。
 */
const COLLAB_FADE_PLATEAU_MID = 8;
const COLLAB_FADE_PLATEAU_MAX = 16;
/**
 * 化开段长度，三档恒定：平台结束之后总是用同样一段距离化到透明。
 * 于是各档的**总长** = 平台 + 这个数 = 30 / 38 / 46。
 *
 * 调参史：18 → 28（光换曲线不够，带子越短同样的感知跨度就要挤进越少的像素）→ 30
 * （γ 从 2 调软到 3 后中点斜率略陡，加这 2pt 把每 pt 的最大感知步长 ΔL* 抵回 5.8）。
 * 上限卡在可读区域：静止时首条消息在 y=44，最长的 max 档到那儿已经化净（alpha 0.00）；
 * 再加长就会开始压到首条消息，得连带把 paddingTop 一起推下去。
 */
const COLLAB_FADE_RAMP_H = 30;
/**
 * 带子的布局高度 = 最长那档（max：平台 24 + 化开 18）。矮档位不改高度也不缩放，
 * 而是**整条往上平移**，多出来的平台被 collabSheetContent 的 overflow:hidden 裁掉 ——
 * 露出多少平台，就等于平台有多长。
 *
 * 为什么不用 scaleY：等比缩放会把平台和化开段**一起**缩，可这一版要的是「平台变、
 * 化开段不变」，比例是变的，缩放表达不了。平移只动 transform、同样不进布局，
 * 而且整条是**一个**渐变，平台与化开段之间不存在两层拼接的接缝。
 */
const COLLAB_FADE_BAND_H = COLLAB_FADE_PLATEAU_MAX + COLLAB_FADE_RAMP_H;
/** 实色平台占整条带子的比例 —— 交给 collabSheetTopFadeStops 去铺停靠点。 */
const COLLAB_FADE_PLATEAU_FRACTION = COLLAB_FADE_PLATEAU_MAX / COLLAB_FADE_BAND_H;
/**
 * 输入区上方那条「点一下回到底部」热区**高出 composer 的可点带**的常态高度。
 *
 * 48 → 28（约六成）：48 是 gradientStripHeight，也就是渐变带的**视觉**高度，热区原来
 * 直接铺满整块（absoluteFill）。视觉高度不动，只把"能点"的范围收窄 —— 渐变带上半截
 * 本来就淡到看不出是可点区域，压掉之后误触明显少，滚动区还回给消息列表。
 */
const CHAT_HOT_ZONE_H = 28;
/** peek 档收到这么窄。10pt 已经小到基本不会误触，但仍够刻意点中，
 *  所以低档位是**压缩而不是隐藏**（隐藏会让"点渐变回底"在低档位突然失效）。 */
const CHAT_HOT_ZONE_MIN = 10;
/** 「sheet 位置还没报上来」的哨兵：任何真实屏高都够不着，钳制会把它按到最低档那一端。 */
const COLLAB_SHEET_POSITION_UNSET = 1e6;
/**
 * 过顶多少（**sheet 位移**）算「溶解完毕」。这不是一个阈值判定，而是**进度的分母**：
 * 过顶量 / 它 = 0→1 的溶解进度，拖到哪就化到哪，到 1 才真正切状态。
 * 过顶带阻尼（最高档 - sqrt(1+手指超出量)*2.5），20pt 位移 ≈ 手指再上滑 50pt。
 */
const COLLAB_SHEET_DISMISS_TRAVEL = 20;
/**
 * **松手那一刻**进度到这儿才算「要关」，不到就交回 gorhom 回弹。手指还在时无论化到多少
 * 都不切状态 —— 取消权全程在手里，往回拖就原样化回去。0.5 = 化过一半，判定跟眼睛看到的一致。
 */
const COLLAB_SHEET_DISMISS_COMMIT = 0.5;

/** 对话页右上角胶囊统一格宽（44×48 独立触摸热区，满足 44pt 最小点击区且无竖线）。
 *  - 最左格左补 4pt → 视觉中心落在距左端 24pt（半圆圆心）
 *  - 中间格无偏置 → 视觉中心落在 44 + 22 = 66pt
 *  - 最右格（⋯）右补 4pt → 视觉中心落在距右端 24pt（半圆圆心）
 *  由此：3 格(132pt) 中心为 24 / 66 / 108（时钟↔编辑器 = 42pt，编辑器↔⋯ = 42pt 严格等距）；
 *       2 格(88pt) 中心为 24 / 64（对称 40pt）；1 格折叠态(48pt) ⋯ 中心仍精确落在 24pt 圆心。 */
const HEADER_CAPSULE_SLOT_WIDTH = HEADER_CIRCLE_BTN_SIZE - 4;
const HEADER_CAPSULE_TWO_BTN_WIDTH = HEADER_CAPSULE_SLOT_WIDTH * 2;
const HEADER_CAPSULE_THREE_BTN_WIDTH = HEADER_CAPSULE_SLOT_WIDTH * 3;

/** 三档 [peek, mid, max] 里的下标。max 是溶解的起点档；mid 才是常态驻留档 ——
 *  mid = 0.58×容器 ≈ 半个屏幕（max = 0.92×容器 ≈ 屏幕的八成，那是「对话占大半屏」，
 *  只在拖到顶或重开的第一帧出现，不该停在那儿）。 */
const COLLAB_SHEET_MAX_INDEX = 2;
const COLLAB_SHEET_HALF_INDEX = 1;
/** 「从全屏收回 sheet」这段倒放的时长。跟 gorhom 自己从最高档收到 mid 的时间量级对齐，
 *  两条动画（sheet 位置 / progress 派生的那堆淡入）看起来才是同一件事。 */
const COLLAB_REOPEN_MS = 280;
/** 重开那一帧给 gorhom 的动画配置：duration 0 = 瞬时落位（animate() 见到 duration 就走
 *  timing）。模块级常量，别每次渲染新建对象。 */
const COLLAB_SHEET_INSTANT_ANIM = { duration: 0 };
/** 「收下来」那段用跟 progress 同时长的 timing，两条动画才是同一件事；默认弹簧太快，
 *  实测观感是「sheet 瞬间到位、根本没看见它动」。 */
const COLLAB_SHEET_REOPEN_ANIM = { duration: COLLAB_REOPEN_MS };


/** High-resolution time when available (e.g. Hermes), else `Date.now()`. Avoids bare `performance` (not in RN TS libs). */
function perfNowMs(): number {
  const w = globalThis as typeof globalThis & { performance?: { now?: () => number } };
  const n = w.performance?.now;
  return typeof n === 'function' ? n.call(w.performance) : Date.now();
}

function getToolPackageNavLabel(name: string, argsStr: string | undefined): string {
  let paths: string[] = [];
  try {
    const obj = typeof argsStr === 'string' ? JSON.parse(argsStr || '{}') : argsStr || {};
    paths = Array.isArray(obj.package_paths) ? obj.package_paths : [];
  } catch {
    // ignore
  }
  const list = paths.map((p) => (typeof p === 'string' ? p : String(p))).filter(Boolean);
  const isOpen = name === 'open_tool_packages';
  if (list.length === 0) return isOpen ? '工具包已激活' : '工具包已关闭';
  if (list.length === 1) return `${list[0]} 工具包已${isOpen ? '激活' : '关闭'}`;
  return `${list[0]} 等 ${list.length} 个工具包已${isOpen ? '激活' : '关闭'}`;
}

/** lucide Package icon path（与 FlopsWeb ToolPackageNav 用的同一组路径） */
function PackageIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" />
      <Path d="M12 22V12" />
      <Path d="m3.3 7 7.703 4.734a2 2 0 0 0 2 0L20.7 7" />
      <Path d="m7.5 4.27 9 5.15" />
    </Svg>
  );
}

/** 与 FlopsWeb ModelPicker 下拉价展示一致（开启「对话内用量」时显示） */
function modelDropdownPriceLine(
  modelPriceReference: Record<string, unknown>,
  modelId: string,
  show: boolean
): string | null {
  if (!show) return null;
  const priceRef = modelPriceReference[marketIdOf(modelId)];
  if (priceRef === undefined) return null;
  if (priceRef === 0) return '免费';
  if (typeof priceRef === 'object' && priceRef != null) {
    const o = priceRef as { input?: unknown; output?: unknown };
    if (typeof o.input === 'number' && typeof o.output === 'number') {
      return `入 $${o.input} · 出 $${o.output} /M`;
    }
  }
  return null;
}


type ChatRouteParams = RootStackParamList['Chat'];

/** Header 底部的 loading 条（与 Web flops-read-pages-card-header-loadbar 一致） */
function ReadPagesHeaderLoadBar({
  trackStyle,
  barStyle,
}: {
  trackStyle: StyleProp<ViewStyle>;
  barStyle: StyleProp<ViewStyle>;
}) {
  const translateX = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(translateX, { toValue: 1, duration: 1150, useNativeDriver: true }),
        Animated.timing(translateX, { toValue: 0, duration: 0, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [translateX]);
  const slide = translateX.interpolate({ inputRange: [0, 1], outputRange: [-60, 160] });
  return (
    <View style={trackStyle}>
      <Animated.View style={[barStyle, { transform: [{ translateX: slide }] }]} />
    </View>
  );
}

/** 从 DrawerShell 直接渲染时透传的覆盖参数：
 *  - inDrawer = 顶层页模式，header 左上角换汉堡（开抽屉），不挂左缘 PanResponder（避免与 DrawerShell 左缘手势冲突）。
 *  - conversationIdOverride / conversationTitleOverride 取代 route.params；route.params 在 stack-push 模式下仍是入口。
 */
export type ChatScreenProps = {
  inDrawer?: boolean;
  conversationIdOverride?: string;
  conversationTitleOverride?: string;
  /** true 时：新建对话走加密路径（POST /api/conversations 带 encrypted+k_conv_blob） */
  createEncrypted?: boolean;
  /** iPad 主区嵌套栈模式：用 conversationIdOverride（同 inDrawer），但 header 左上角按"能否返回"决定
   *  显示返回箭头还是汉堡——push 进来的对话显示返回箭头（pop 回今日/上一页），栈底则汉堡（开合侧栏）。 */
  mainPane?: boolean;
};

/* ── 与组件状态无关的纯函数：提到模块作用域，标识恒定 ──────────────────────────
 * 它们以前是 ChatScreen 组件体内的裸函数，每次 render 都是新标识，往下传给十几张
 * 工具卡时会打穿任何按引用做的 memo。提上来之后标识天然恒定，工具卡的比较器不必
 * 再为它们破例。行为逐字不变。 */
// 统一子 agent 卡：agent_type → 标签；复用同一张卡渲染 claude / cursor / codex / subagent_start / subagent_continue
function subagentAgentLabel(block: Extract<StreamBlock, { type: 'tool' }>): string {
  if (block.tool_name === 'local_claude_agent') return 'Claude Code';
  if (block.tool_name === 'local_cursor_agent') return 'Cursor';
  if (block.tool_name === 'local_codex_agent') return 'Codex CLI';
  if (block.tool_name === 'local_agy_agent') return 'Antigravity CLI';
  try {
    const obj = JSON.parse(block.arguments || '{}') as { agent_type?: string };
    const at = String(obj.agent_type || '').trim().toLowerCase();
    if (at === 'claude') return 'Claude Code';
    if (at === 'cursor') return 'Cursor';
    if (at === 'codex') return 'Codex CLI';
    if (at === 'agy') return 'Antigravity CLI';
  } catch {
    /* ignore */
  }
  return 'Subagent';
}

function getToolStatusLabel(status: string): string {
  return status === 'completed'
    ? '成功'
    : status === 'pending'
      ? '参数生成中'
      : status === 'waiting'
        ? '等待执行'
        : status === 'running'
          ? '执行中'
          : status;
}

function formatSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** 与 Web/Desktop 一致：读页/取回、文件卡片、exec、FlowDoc 写/编/树 默认半展开；doc_read、search_engine 等默认折叠 */
function getDefaultToolCardViewMode(toolName: string): 'collapsed' | 'preview' {
  if (
    toolName === 'fetch_url_rendered' ||
    toolName === 'fetch_url' ||
    // 旧名：历史消息沿用原默认展开度
    toolName === 'read_page_subagent' ||
    toolName === 'read_page_raw' ||
    toolName === 'local_write_file' ||
    toolName === 'local_edit_file' ||
    toolName === 'local_exec_command' ||
    toolName === 'local_delete' ||
    toolName === 'doc_get_tree' ||
    toolName === 'doc_edit_as_md' ||
    toolName === 'doc_patch_as_md' ||
    toolName === 'doc_write_as_md'
  )
    return 'preview';
  if (toolName === 'doc_read') return 'collapsed';
  /* search_engine 等与 Desktop getDefaultToolCardViewMode 一致，默认 collapsed */
  return 'collapsed';
}

export function ChatScreen({
  inDrawer = false,
  conversationIdOverride,
  conversationTitleOverride,
  createEncrypted = false,
  mainPane = false,
}: ChatScreenProps = {}) {
  const { session } = useSession();
  const ttsPlayback = useTtsPlayback();
  const insets = useSafeAreaInsets();
  /** 宽屏（iPad）下消息列限宽放大到桌面级（READING_MAX_WIDTH），而非手机的窄列（styles.scrollContent 写死 380）。 */
  const { expanded: wideDocs, isLandscape } = useResponsive();
  const wideChat = wideDocs;
  // Width alone cannot identify an iPad rotation. Keep the fixed collaboration
  // columns tied to both the wide-document capability and landscape geometry.
  const collabSideBySide = wideDocs && isLandscape;
  const route = useRoute();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList, 'Chat'>>();
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createChatStyles(colors), [colors]);
  /**
   * S9 加密子对话锁定态。K_conv 存在**父对话 meta 的加密字段**里（服务器也解不开），
   * getConversation 会自动去父对话捞一次 —— 捞到就没这个态。捞不到（父对话被删 /
   * 不在当前账号下）才置位，此时消息仍是密文哨兵，得跟用户说清楚原因而不是显示成空对话。
   */
  const [convLockedReason, setConvLockedReason] = useState<'need_parent' | null>(null);
  const headerHeight = insets.top + 8 + 12 + HEADER_CIRCLE_BTN_SIZE;
  // Landscape columns fill the safe viewport. The page header remains an
  // overlay at the overall top left, rather than reserving a row above both.
  const collabSheetTopInset = collabSideBySide ? insets.top : headerHeight;
  /* ── 协同模式 sheet 的几何输入（都要在下面算档位时用上，故提到这里）── */
  /** containerInner 实测高度（= BottomSheet 那个 hosting container 的父盒）。用实测而不是
   *  useWindowDimensions：sheet 档位和消息区可视高度补偿是同一组数做减法，差一点就露馅。 */
  const [collabHostHeight, setCollabHostHeight] = useState(0);
  /** sheet 当前停在第几档（onAnimate 给目标档、onChange 收尾确认）。 */
  const [collabSheetIndex, setCollabSheetIndex] = useState(1);
  /** 键盘是否弹起 + 弹起高度：协同模式下聊天区高度要按键盘上沿截断（见 collabSheetChatHeight）。 */
  /** 底部渐变条高度（叠在滚动内容上，透明→白） */
  const gradientStripHeight = 48;
  /** 输入行高度（输入框+发送+底部留白，模型/助手条绝对叠在留白内，不把整块顶上去） */
  const inputRowHeight = 92;
  /* 键盘避让（react-native-keyboard-controller frame-perfect 路径）。
   * KAV (lib 版): 跟 RN 原生 KAV 同 API，但走 native frame timing (iOS UIKeyboardLayoutGuide /
   * Android WindowInsetsCompat.Type.ime)。ScrollView (flex:1) 缩小、composer 抬升全程跟键盘
   * 逐帧 sync，不再走 React render cycle，无 RN 0.84 / 新架构那波时序卡顿。
   *
   * useReanimatedKeyboardAnimation: keyboard frame SharedValue（height **负数** offset 语义,
   * -300 = 键盘 300pt 高）。 */
  const { height: kbAnimHeight } = useReanimatedKeyboardAnimation();
  /* 键盘开/关不再走 React state：唯一的消费点（meta row 淡出 + pointerEvents）已改由 kbAnimHeight
   * SharedValue 在 UI 线程驱动（见 kbMetaRowStyle）。去掉 keyboardOpen state + Keyboard 监听后，
   * 键盘每次开合不再触发 composer 重渲染 —— 这正是「+」菜单弹出/关闭时 glass card 圆角闪烁的根因
   * （菜单弹出令键盘收起→setKeyboardOpen(false)、关闭令其弹回→(true)，两次重渲染各闪一帧方角）。 */
  /* 底部 inset：edge-to-edge 下 SafeAreaView 不再吃 bottom（否则导航栏后面糊一条纯白 padding 带、
   * 跟内容割裂）。改成把 inset 让给 bottomOverlay —— 渐变铺到屏幕物理底边、盖在透明导航栏后面，
   * 输入簇 (bottomOverlayInner) 整块抬 navInset 避开三键导航 / 屏底。bottomInsetTotal 按设备安全区
   * inset 自动给出总间距（含无真实安全区设备 —— 安卓无 bar、iOS home 键/方形屏 —— 的兜底下限+间距）。
   * 键盘弹起时 lib KAV 已按 ime 高度抬升、导航栏被键盘盖住，这时 navInset 归零避免叠加偏高。 */
  /* 底部 inset：safe-area-context 首帧上报 0（安卓 edge-to-edge 已知），会让 composer 先贴底再上移。
   * 安卓用 native 同步值兜首帧（render 时窗口已就绪，可靠）；keyed on insets.bottom 重读以跟随导航模式
   * 切换 / 转屏。iOS getBottomInsetSync 返回 null → 用 safe-area（配 initialWindowMetrics 已无首帧闪）。 */
  const bottomInset = useMemo(() => {
    const sync = getBottomInsetSync();
    return Math.max(sync ?? 0, insets.bottom);
  }, [insets.bottom]);
  /** 键盘收起时输入簇要抬起的底部间距（导航栏 / 安全区）。不再依赖 keyboardOpen state —— 改由下面
   *  navInsetAnimStyle 在 UI 线程随键盘高度插值，避免长对话页 React 重渲染慢导致"偏移非常延迟"。 */
  const restingNavInset = bottomInsetTotal(bottomInset);
  /** 底部整块高度：渐变 + 输入区 + 导航栏 inset（恒为 resting 值，不随键盘变 → 不触发重渲染） */
  const bottomOverlayHeight = gradientStripHeight + inputRowHeight + restingNavInset;
  /** 列表底部留白，让内容可滚入渐变下方 */
  const scrollBottomPadding = bottomOverlayHeight + 12;
  /* 协同模式 sheet 的三档高度。sheet 容器是整页高（bottom 贴屏底），composer 那一簇
   * 正好压在它最下面 bottomOverlayHeight 那段上，所以最矮一档 = composer 高度 + 一点 handle
   * 余量 —— 折叠后 sheet 只在 composer 上方露出一条把手，文档区几乎整屏可读。 */
  const collabSheetPeekHeight = bottomOverlayHeight + 56;
  /** sheet 容器高度 = containerInner 实测高 - topInset，与 gorhom 给
   *  hosting container 的 `top: topInset, bottom: 0` 是同一个盒子。还没量到时为 0，
   *  下面的档位有兜底、补偿也会归零，onLayout 一到就回到真实值。 */
  const collabSheetContainerHeight = Math.max(0, collabHostHeight - collabSheetTopInset);
  /** 三档的**像素**高度。刻意不用 '58%' 这种百分比字符串：下面的可视高度补偿要拿这几个数
   *  做减法，只有两边同源才不会差一截（百分比由 lib 按它自己量到的容器高解析，我们看不见）。 */
  const collabSheetSnapHeights = useMemo(() => {
    /* 逐档取 max 保证严格递增：容器还没量到（首帧 / 极窄屏）时三档会算成 0 而撞在一起，
       gorhom 对重复或非递增的 snapPoints 会直接告警。量到之后自然回到真实比例。 */
    const mid = Math.max(
      collabSheetPeekHeight + 1,
      Math.round(collabSheetContainerHeight * COLLAB_SHEET_MID_RATIO),
    );
    const max = Math.max(mid + 1, Math.round(collabSheetContainerHeight * COLLAB_SHEET_MAX_RATIO));
    return [collabSheetPeekHeight, mid, max];
  }, [collabSheetPeekHeight, collabSheetContainerHeight]);
  // Keep BottomSheet and its message list mounted across rotation. In landscape
  // all three indices occupy the full column; portrait detents remain untouched.
  const collabSheetSnapPoints = useMemo(() => collabSideBySide
    ? [Math.max(1, collabSheetContainerHeight - 2), Math.max(2, collabSheetContainerHeight - 1), Math.max(3, collabSheetContainerHeight)]
    : collabSheetSnapHeights, [collabSideBySide, collabSheetContainerHeight, collabSheetSnapHeights]);
  /** sheet 顶沿此刻的 y —— 走马灯指示器贴着它上方浮动（见 WorkspaceBody 的 sheetTopY）。
   *  gorhom 往外抛这个值时已经加过 topInset（lib 内 useAnimatedReaction: `内部位置 + topInset`），
   *  于是它与 collabWorkspaceLayer（containerInner 里的 absoluteFill）同一套坐标，可以直接用。
   *  起手给个远大于屏高的哨兵：lib 的 INITIAL_POSITION 就是 SCREEN_HEIGHT（sheet 从屏底升起），
   *  钳制会把指示器按在最低档上方，随 sheet 入场一起升上来，而不是先在 header 底下闪一帧。 */
  const collabSheetPosition = useSharedValue(COLLAB_SHEET_POSITION_UNSET);
  /** 最高档顶沿的 y —— 过顶量从这儿量起，重开时也靠它判断「sheet 是否已落到最高档」。
   *  几何还没量到时给 -1（相关判定恒不成立）。声明放这儿是因为上面那些 effect 的依赖数组
   *  在渲染期就要求值，声明晚了会踩 TDZ。 */
  const collabSheetHighestTopY =
    collabHostHeight > 0
      ? collabHostHeight - collabSheetSnapHeights[collabSheetSnapHeights.length - 1]
      : -1;
  /** 中间档顶沿的 y —— 顶部淡出带按「顶沿此刻在哪」在三档之间插值，需要中间这个锚点。
   *  同样在几何没量到时给 -1（与 collabSheetHighestTopY 同一个判据，一处判完即可）。 */
  const collabSheetMidTopY =
    collabHostHeight > 0 ? collabHostHeight - collabSheetSnapHeights[1] : -1;
  /* 【聊天区高度】直接给死像素高，不再靠「flex:1 撑满 + paddingBottom 补掉多余」那套。
   *
   * 起因：gorhom 恒按**最高档**给 sheet body 布局（BottomSheetContent 的高度 =
   * animatedSheetHeight = 容器高 - 最高档顶沿，与当前停在哪档无关），停在低档时整个 body
   * 连同里面的 ScrollView 一起被 translateY 推下去，垂到屏幕外那截照样是可滚动视口。
   * 前两版都想把这个差值补成 paddingBottom 压回去，实测都没生效 —— 补偿值本身算得没错
   * （见 collabSheetSnapHeights），问题出在它依赖「BottomSheetContent 的动画高度 → 我们
   * flex:1 的包装层 → ScrollView」这条高度传递链，链子上任一环没把高度定下来，flex:1 就
   * 退化成「按内容撑开」，ScrollView 视口直接变成内容高 —— 于是 offset 尽头 ≈ 0，
   * 「一打开就在底部、底下的内容却露不出来、稍微上滑就触顶拉更旧」三个现象同时成立。
   *
   * 所以这版不再参与那条链：包装层不用 flex，直接写死 height = 当前档高 - 把手高。
   * 父级怎么布局都不影响 ScrollView 拿到确定高度，视口恒等于 sheet 此刻真正露出来的那块。
   * 档高是我们自己定的像素（collabSheetSnapHeights），把手高用 handleStyle 钉死。 */
  const collabSheetVisibleHeight =
    collabSheetSnapHeights[collabSheetIndex] ?? collabSheetSnapHeights[collabSheetSnapHeights.length - 1];
  const collabSheetChatHeight = useMemo(() => {
    if (collabSheetContainerHeight <= 0) return 0;
    /* **不再按键盘截断**：键盘弹起时整个 sheet 会跟着 composer 上移同样的距离
       （见 collabSheetKbShift），底沿正好停在键盘上沿，整档高度原样可见 —— 高度不用动。
       旧写法是在补偿 gorhom `keyboardBehavior='interactive'` 那种「直接跳到最高档再减键盘高」
       的位移，那条行为已经关掉（改传 'extend'）。
       也不扣把手高：内容盒的上沿已经被负 marginTop 顶回 sheet 顶沿（见 collabSheetContent）。 */
    return Math.max(0, collabSheetVisibleHeight);
  }, [collabSheetContainerHeight, collabSheetVisibleHeight]);
  /* bottomOverlay 的 bottom 偏移：iOS 完全由 lib KAV 缩 scrollAndGradientWrap (flex:1) 自动上浮
   * (base=0)；Android lib KAV 同样接管几何，base=0 即可（之前 RN KAV 在 Android adjustResize
   * 下 absolute children 飘忽，那条手挂 h offset 是兜底）。lib 两端统一 native 接管。 */
  const kbBottomStyle = useAnimatedStyle(() => {
    return { bottom: 0 };
  });
  /* 输入簇 (bottomOverlayInner) 的 bottom 偏移：纯 UI 线程，随键盘高度从 restingNavInset → 0 插值。
   * 键盘抬升由 lib KAV 缩 scrollAndGradientWrap 出（已含键盘高度），这里再叠 max(0, restingNavInset
   * - kbHeight)：键盘没盖住导航栏区时补足 navInset，盖住后归 0，净位置 = max(键盘高, restingNavInset)。
   * 之前用 keyboardOpen state 驱动 navInset(48→0)，长对话页要等慢重渲染才偏移 → 明显延迟；改 worklet
   * 跟 kbAnimHeight 逐帧同步，与重渲染解耦。 */
  const navInsetAnimStyle = useAnimatedStyle(() => {
    const kbHeight = -kbAnimHeight.value; // 0=收起，正值=键盘高度
    return { bottom: Math.max(0, restingNavInset - kbHeight) };
  });
  /* Meta row 的淡出：opacity 跟键盘动画绑，键盘弹起 → 渐淡出消失。lib height 是负数，- 它转正。
     pointerEvents 也一并由 SharedValue 驱动（键盘弹起淡出时不接收 touch）：以前靠 keyboardOpen
     React state 控制，会在键盘每次开合触发整棵 composer 重渲染 —— 「+」菜单弹出使键盘收起、关闭又
     使其弹回，两次 setState 重渲染那一帧原生 glass card 会闪一下方角（圆角"消失→恢复"）。改成纯
     worklet 驱动、与重渲染解耦后，菜单开合不再触发 composer 重渲染，圆角不再闪。 */
  const kbMetaRowStyle = useAnimatedStyle(() => {
    const h = -kbAnimHeight.value;
    const ratio = Math.min(h / 50, 1);
    return {
      opacity: 1 - ratio,
      pointerEvents: h > 4 ? ('none' as const) : ('auto' as const),
    };
  });
  /** drawer / mainPane 模式下用 props 覆盖；stack-push 模式下读 route.params */
  const params: ChatRouteParams | undefined =
    inDrawer || mainPane
      ? {
          conversationId: conversationIdOverride,
          conversationTitle: conversationTitleOverride,
        }
      : ((route.params ?? undefined) as ChatRouteParams | undefined);
  const [conversationId, setConversationId] = useState(params?.conversationId ?? '');
  const [conversationTitle, setConversationTitle] = useState(params?.conversationTitle ?? '');
  const [workspaceTitle, setWorkspaceTitle] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  /** 档 B 对话访问 / 批量标题解密授权：授权按钮已内嵌进触发它的工具卡（handleAuthorizationDecision +
   *  DefaultToolCard 的 awaiting_authorization 分支）。live 走 stream 的 tool_authorization_required 标记
   *  工具 block；刷新/重启走 GET 投影（applyConversationUsageState 记下 pendingAuthProjection）→ 下面的
   *  effect 按 tool_call_id 幂等标记该 block。提交决策时清 pendingAuthProjection，避免又把 block 翻回待授权。 */
  const pendingSafetyProjectionRef = useRef<PendingSafetyReview | null>(null);
  const [submittingAuthorizationId, setSubmittingAuthorizationId] = useState('');
  const [pendingAuthProjection, setPendingAuthProjection] = useState<{
    tcid: string;
    authReq: NonNullable<ToolBlock['auth_request']>;
  } | null>(null);
  useEffect(() => {
    if (!pendingAuthProjection) return;
    const { tcid, authReq } = pendingAuthProjection;
    setMessages((prev) => {
      let changed = false;
      const next = prev.map((msg) => {
        const blocks = (msg as { blocks?: ToolBlock[] }).blocks;
        if (!Array.isArray(blocks)) return msg;
        const nb = blocks.map((b) => {
          if (b?.type === 'tool' && String(b.tool_call_id || '') === tcid && b.status !== 'awaiting_authorization') {
            changed = true;
            return { ...b, status: 'awaiting_authorization', auth_request: authReq, authorization_error: '' };
          }
          return b;
        });
        return changed ? { ...msg, blocks: nb } : msg;
      });
      return changed ? next : prev;
    });
  }, [pendingAuthProjection, messages]);
  const [serverRawMessages, setServerRawMessages] = useState<ConversationMessage[]>([]);
  /** 消息窗口元数据（尾窗拉取时由 getConversation/getMessagesBefore 返回）；null = 全量（无窗口）。
   *  contextCompress 坐标变换 / regenerate 全局序号 / 滚到顶加载更旧 都读它。 */
  const [messageWindowMeta, setMessageWindowMeta] = useState<MessageWindow | null>(null);
  /** 最新值镜像 ref：供 handleRegenerate 等 useCallback 读 userCountBefore，不必进依赖。 */
  const messageWindowMetaRef = useRef<MessageWindow | null>(null);
  messageWindowMetaRef.current = messageWindowMeta;
  /** serverRawMessages 镜像供 prepend 读最新值不进依赖。 */
  const serverRawMessagesRef = useRef<ConversationMessage[]>([]);
  const loadingOlderRef = useRef(false);
  /** 加载更旧时顶部转圈（state 驱动渲染；loadingOlderRef 用于防抖，不触发 re-render）。 */
  const [loadingOlder, setLoadingOlder] = useState(false);
  serverRawMessagesRef.current = serverRawMessages;
  /** 已完整 GET 加载过的会话 id：路由 effect 因别的依赖抖动 re-fire 时跳过重拉重解密（对齐 web）。 */
  const loadedConversationIdRef = useRef<string | null>(null);
  const [contextSummaries, setContextSummaries] = useState<ContextSummary[]>([]);
  const [activeContextSummaryId, setActiveContextSummaryId] = useState('');
  /** 后端按需返回的上下文 L1 投影；composer 旁环形进度条算"已用比例"用 */
  const [contextProjectionL1, setContextProjectionL1] = useState<Record<string, unknown> | null>(null);
  const [openedToolPackages, setOpenedToolPackages] = useState<string[]>([]);
  const [skillOverlayPackages, setSkillOverlayPackages] = useState<string[]>([]);
  const [usageStats, setUsageStats] = useState<UsageStats | null>(null);
  const [usageRuns, setUsageRuns] = useState<UsageRun[]>([]);
  /** 会话级附件（助手/任务产出文件）：assistant markdown 里指向这些 url 的链接段落会渲染成文件卡片。 */
  const [conversationAttachments, setConversationAttachments] = useState<ConversationAttachment[]>([]);
  const [showTokenUsageInChat, setShowTokenUsageInChat] = useState(true);
  const [midGenerationSendMode, setMidGenerationSendMode] = useState<MidGenerationSendMode>(
    DEFAULT_MID_GEN_SEND_MODE
  );
  /** 本机朗读开关（per-device AsyncStorage，不跨设备同步）：直接订阅 ttsRealtime 单一真相源。
   *  播报模式(tts_broadcast_mode_local) 同为本机级全局态、由 ttsRealtime + BroadcastModeOverlay 管。 */
  const ttsAutoplay = useTtsDeviceEnabled();
  const [usageCurrencyDisplay, setUsageCurrencyDisplay] = useState<UsageCurrencyMode>(() =>
    normalizeUsageCurrencyMode(undefined)
  );
  const [modelPriceReference, setModelPriceReference] = useState<Record<string, unknown>>({});
  const [selectedModelId, setSelectedModelId] = useState('');
  const [availableModels, setAvailableModels] = useState<Record<string, string>>({});
  const [modelConfigLabel, setModelConfigLabel] = useState('');
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [draftAgentId, setDraftAgentId] = useState<string | null>(null);
  const [draftAgentProfile, setDraftAgentProfile] = useState<{ display_name: string; call_name: string }>({
    display_name: '',
    call_name: '',
  });
  /** 各 agent_id 的 display_name（用于底部选择与标签，避免只显示裸 id） */
  const [agentDisplayNameById, setAgentDisplayNameById] = useState<Record<string, string>>({});
  /** 有消息后的会话绑定 agent（来自 GET conversation） */
  const [conversationMeta, setConversationMeta] = useState<{
    bound_agent_id?: string;
    agent_profile?: AgentProfile;
    /** 对话级所选模型（conv meta 的 model 字段）；effectiveSelectedModel 优先用它 */
    model?: string;
  } | null>(null);
  /** runV2WithHandlers 是 useCallback([session, ...])，里头读 conversationMeta 不稳；
   *  用 ref 把最新 meta 镜像出来给 streamChatV2Loop 的 agentEncryption 选项。 */
  const conversationMetaRef = useRef(conversationMeta);
  useEffect(() => {
    conversationMetaRef.current = conversationMeta;
  }, [conversationMeta]);
  /** Bottom sheet 用量详情：null = 关；对象里 body 必填，title / actionLabel / onAction 可选。
   *  从 stats icon 入口打开时只传 body；从环形进度条入口打开时传 title="上下文用量" +
   *  当存在压缩摘要时再带 actionLabel "跳转到压缩截断位置" + onAction = 滚动到那里。 */
  const [usageDetailModalState, setUsageDetailModalState] = useState<{
    title?: string;
    body: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  /** flops 子agent「查看对话」→ 打开子对话内容 Overlay（target = 子对话 id）。 */
  const [subagentViewVisible, setSubagentViewVisible] = useState(false);
  const [subagentViewTarget, setSubagentViewTarget] = useState('');
  const [subagentViewTitle, setSubagentViewTitle] = useState<string | undefined>(undefined);
  const [subagentViewAgentType, setSubagentViewAgentType] = useState<'flops' | 'claude' | 'cursor' | 'codex' | 'agy'>('flops');
  const [subagentViewDeviceId, setSubagentViewDeviceId] = useState('');
  const [subagentViewCwd, setSubagentViewCwd] = useState('');
  const openSubagentView = useCallback(
    (args: { sessionId: string; title?: string; agentType?: 'flops' | 'claude' | 'cursor' | 'codex' | 'agy'; deviceId?: string; cwd?: string }) => {
      const sid = String(args?.sessionId || '').trim();
      if (!sid) return;
      setSubagentViewTarget(sid);
      setSubagentViewTitle(args?.title);
      setSubagentViewAgentType(args?.agentType || 'flops');
      setSubagentViewDeviceId(String(args?.deviceId || ''));
      setSubagentViewCwd(String(args?.cwd || ''));
      setSubagentViewVisible(true);
    },
    []
  );
  /** flops 子对话「打开原对话」：导航到该对话（作为独立会话打开）。 */
  const openConversationById = useCallback(
    (cid: string) => {
      const id = String(cid || '').trim();
      if (!id) return;
      navigation.navigate('Chat', { conversationId: id });
    },
    [navigation]
  );
  /** 编辑用户消息后重新生成（与 Web/Desktop 一致） */
  const [userMessageEdit, setUserMessageEdit] = useState<{
    anchor: RegenerateAnchor | null;
    /** 用 SlateDocument 而不是 string，让 pill 编辑可行 */
    initialDoc: SlateDocument;
    /** 编辑过程中维护的 ref key → 完整记录映射；发送时按此重组 flops_refs */
    refDataByKey: Map<string, FlopsRef>;
  } | null>(null);
  /** 编辑 Modal 内 FlowDocSlateAdapter 的当前 SlateDocument，发送时序列化用 */
  const userMessageEditDocRef = useRef<SlateDocument | null>(null);
  /** 编辑 Modal 内 FlowDocSlateAdapter 的 imperative handle（focus / insertPill 等） */
  const userMessageEditAdapterRef = useRef<FlowDocInputHandle | null>(null);
  /** 主 composer：SlateDocument 状态 + flops_refs 表 */
  const [composerDoc, setComposerDoc] = useState<SlateDocument>([
    { type: 'paragraph', children: [{ text: '' }] },
  ]);
  const composerRefDataByKeyRef = useRef<Map<string, FlopsRef>>(new Map());
  const composerAdapterRef = useRef<FlowDocInputHandle | null>(null);
  /* 切页回来重对齐 native 用：在稳定的 useFocusEffect 回调里读最新 composerDoc，
     不把 composerDoc 进 effect deps（否则每次输入都触发 re-sync）。 */
  const composerDocRef = useRef<SlateDocument>(composerDoc);
  useEffect(() => {
    composerDocRef.current = composerDoc;
  }, [composerDoc]);
  /** 发送前纯只读预告：草稿里引用的结构化资源在发送后将自动激活哪些尚未打开的工具包。 */
  const pendingAutoOpenPackages = useMemo(() => {
    const { flops_refs } = serializeSlateDocumentToUserMessage(composerDoc, composerRefDataByKeyRef.current);
    return resolvePendingAutoOpenPackages(flops_refs, {
      openedPackages: openedToolPackages,
      overlayPackages: skillOverlayPackages,
    });
  }, [composerDoc, openedToolPackages, skillOverlayPackages]);
  const pendingAutoOpenHintText = useMemo(
    () => formatAutoOpenPackagesHint(pendingAutoOpenPackages),
    [pendingAutoOpenPackages],
  );

  /* 直调 Coding Agent (/codex /cc /cursor /agy)：统一 / 即时触发 + 上一轮同类自动续接 + 前台默认 / --background 后台 */
  const [directCmd, setDirectCmd] = useState<DirectSubagentCommandSpec | null>(null);
  const [directDev, setDirectDev] = useState<DirectDeviceOption | null>(null);
  const [directSess, setDirectSess] = useState<DirectSessionOption | null>(null);
  const [directNewTitle, setDirectNewTitle] = useState('');
  const [directBg, setDirectBg] = useState(false);
  const [directRecoveredPrompt, setDirectRecoveredPrompt] = useState('');
  const directRecoveredPromptRef = useRef('');
  const [directDevicePickerOpen, setDirectDevicePickerOpen] = useState(false);
  const [directDevices, setDirectDevices] = useState<Array<Record<string, unknown>>>([]);
  const [directDevicesLoading, setDirectDevicesLoading] = useState(false);
  const [directSessionsResp, setDirectSessionsResp] = useState<Record<string, unknown> | null>(null);
  const [directSessionsLoading, setDirectSessionsLoading] = useState(false);
  const [directError, setDirectError] = useState('');

  const composerPlainText = useMemo(
    () => serializeSlateDocumentToUserMessage(composerDoc, composerRefDataByKeyRef.current).content,
    [composerDoc],
  );
  const directSlashQuery = useMemo(() => {
    if (directCmd) return null;
    if (composerPlainText.includes('\n')) return null;
    const m = composerPlainText.match(/^\/([^\s]*)$/);
    return m ? m[1] : null;
  }, [directCmd, composerPlainText]);
  const directMatchedCmds = useMemo(
    () => (directSlashQuery !== null ? matchDirectSubagentCommands(directSlashQuery) : []),
    [directSlashQuery],
  );
  // Bare space or normal prompt text NEVER pops up the device list; only explicit `@`,
  // tapping `@选设备`, or auto-resume recovery opens the device list.
  const showDirectDevicePicker = Boolean(
    directCmd &&
      !directDev &&
      (directDevicePickerOpen || composerPlainText.replace(/^[ \t]+/, '').startsWith('@')),
  );
  const directRankedDevices = useMemo(
    () =>
      showDirectDevicePicker && directCmd
        ? filterAndSortDirectDevices(directDevices, directCmd.agent_type, composerPlainText)
        : [],
    [showDirectDevicePicker, directCmd, directDevices, composerPlainText],
  );
  const acceptedInputIdsRef = useRef<Set<string>>(new Set());
  const directSessionOptions = useMemo(
    () => (directCmd && directDev && !directSess ? buildDirectSessionOptions(directSessionsResp, composerPlainText) : []),
    [directCmd, directDev, directSess, directSessionsResp, composerPlainText],
  );

  const setComposerPlainTextOnly = useCallback((text: string) => {
    const str = typeof text === 'string' ? text : '';
    const nextDoc: SlateDocument = str.split('\n').map((line) => ({
      type: 'paragraph' as const,
      children: [{ text: line }],
    }));
    composerDocRef.current = nextDoc;
    setComposerDoc(nextDoc);
    if (!str) {
      composerAdapterRef.current?.clear();
    } else {
      composerAdapterRef.current?.setContent(slateDocumentToContent(nextDoc));
    }
  }, []);

  const clearComposerInputOnly = useCallback(() => {
    setComposerPlainTextOnly('');
  }, [setComposerPlainTextOnly]);

  const resetDirectSubagent = useCallback(() => {
    setDirectCmd(null);
    setDirectDev(null);
    setDirectSess(null);
    setDirectNewTitle('');
    setDirectBg(false);
    directRecoveredPromptRef.current = '';
    setDirectRecoveredPrompt('');
    setDirectDevicePickerOpen(false);
    setDirectSessionsResp(null);
    setDirectError('');
  }, []);

  const handleCancelDirectSubagent = useCallback(() => {
    const next = applyMobileDirectCancel({
      directCmd,
      directDev,
      directSess,
      directBg,
      recoveredPrompt: directRecoveredPromptRef.current,
      composerText: composerPlainText,
      directError,
    });
    directRecoveredPromptRef.current = '';
    setDirectRecoveredPrompt('');
    setDirectCmd(null);
    setDirectDev(null);
    setDirectSess(null);
    setDirectNewTitle('');
    setDirectBg(false);
    setDirectDevicePickerOpen(false);
    setDirectSessionsResp(null);
    setDirectError('');
    if (next.composerText !== composerPlainText) {
      setComposerPlainTextOnly(next.composerText);
    }
  }, [directCmd, directDev, directSess, directBg, composerPlainText, directError, setComposerPlainTextOnly]);

  const enterMobileAutoResumeRecovery = useCallback(
    (cmd: DirectSubagentCommandSpec, bg: boolean, rawPrompt: string, reason: string) => {
      const next = beginMobileAutoResumeRecovery({
        command: cmd,
        background: bg,
        rawPrompt,
        errorMessage: reason,
      });
      setDirectCmd(next.directCmd);
      setDirectDev(null);
      setDirectSess(null);
      setDirectNewTitle('');
      setDirectBg(next.directBg);
      directRecoveredPromptRef.current = next.recoveredPrompt;
      setDirectRecoveredPrompt(next.recoveredPrompt);
      setDirectDevicePickerOpen(true);
      setDirectError(next.directError);
      setComposerPlainTextOnly(next.composerText);
      if (session) {
        setDirectDevicesLoading(true);
        void getLocalExecutorDevices(session)
          .then((res) => setDirectDevices(Array.isArray(res?.devices) ? res.devices : []))
          .finally(() => setDirectDevicesLoading(false));
      }
    },
    [session, setComposerPlainTextOnly],
  );

  const handleOpenDirectDevicePicker = useCallback(() => {
    const next = openMobileDirectDevicePicker({
      directCmd,
      directDev,
      directSess,
      directBg,
      recoveredPrompt: directRecoveredPromptRef.current,
      composerText: composerPlainText,
      directError,
    });
    if (next.recoveredPrompt !== directRecoveredPromptRef.current) {
      directRecoveredPromptRef.current = next.recoveredPrompt;
      setDirectRecoveredPrompt(next.recoveredPrompt);
    }
    if (next.composerText !== composerPlainText) {
      setComposerPlainTextOnly(next.composerText);
    }
    setDirectError(next.directError);
    setDirectDevicePickerOpen(true);
    if (session && directDevices.length === 0 && !directDevicesLoading) {
      setDirectDevicesLoading(true);
      void getLocalExecutorDevices(session)
        .then((res) => setDirectDevices(Array.isArray(res?.devices) ? res.devices : []))
        .catch((e) => setDirectError(e instanceof Error ? e.message : '加载设备失败'))
        .finally(() => setDirectDevicesLoading(false));
    }
  }, [
    directCmd,
    directDev,
    directSess,
    directBg,
    composerPlainText,
    directError,
    session,
    directDevices.length,
    directDevicesLoading,
    setComposerPlainTextOnly,
  ]);

  const prepareMobileDirectSubagent = useCallback(
    async (rawCombined: string, hasAttachments: boolean) => {
      // Explicit builder target already selected (`command + device + session`) -> structured dispatch
      if (directCmd && (directDev || directSess)) {
        const effectiveDirectSess =
          directSess && directSess.isNew
            ? { ...directSess, title: directNewTitle }
            : directSess;
        return buildDirectSubagentSubmission({
          command: directCmd,
          device: directDev,
          session: effectiveDirectSess,
          rawPrompt: rawCombined,
          background: directBg,
          hasAttachments,
        });
      }
      // Either plain-text `/codex [--background] <prompt>` OR `directCmd` chip selected with normal prompt text
      let shortcut: { command: DirectSubagentCommandSpec; background: boolean; rawPrompt: string } | null = null;
      if (directCmd && !directDev && !directSess) {
        const trimmedStart = rawCombined.replace(/^[ \t]+/, '');
        if (!rawCombined.trim() || trimmedStart.startsWith('@')) {
          return buildDirectSubagentSubmission({
            command: directCmd,
            device: null,
            session: null,
            rawPrompt: rawCombined,
            background: directBg,
            hasAttachments,
          });
        }
        shortcut = { command: directCmd, background: directBg, rawPrompt: rawCombined };
      } else {
        shortcut = parseDirectSubagentAutoResumeShortcut(rawCombined);
      }
      if (!shortcut) {
        return buildDirectSubagentSubmission({
          command: null,
          device: null,
          session: null,
          rawPrompt: rawCombined,
          hasAttachments,
        });
      }
      if (hasAttachments) {
        return { ok: false as const, error: '直调 Coding Agent 暂不支持附带图片或文件附件，请移除附件后发送。' };
      }
      const prevTarget = extractPreviousTurnDirectSubagentTarget(
        messagesRef.current as unknown as Array<Record<string, unknown>>,
        shortcut.command.agent_type,
      );
      if (!prevTarget.ok) {
        enterMobileAutoResumeRecovery(shortcut.command, shortcut.background, shortcut.rawPrompt, prevTarget.reason);
        return { ok: false as const, error: prevTarget.reason };
      }
      let liveDevices: Array<Record<string, unknown>> | null = directDevices;
      if (session) {
        try {
          const res = await getLocalExecutorDevices(session);
          liveDevices = Array.isArray(res?.devices) ? res.devices : [];
          setDirectDevices(liveDevices);
        } catch {
          liveDevices = null;
        }
      }
      if (Array.isArray(liveDevices)) {
        const ranked = filterAndSortDirectDevices(liveDevices, shortcut.command.agent_type, '');
        const matchedDev = ranked.find((d) => d.device_id === prevTarget.device_id);
        if (!matchedDev || !matchedDev.selectable) {
          const reason = !matchedDev
            ? `无权访问上一轮设备（${prevTarget.device_name_snapshot || prevTarget.device_id}），请选择其他在线 @设备 与 @会话/@new。`
            : `上一轮设备 @${matchedDev.device_name} 当前不可用（${matchedDev.disabledReason || '离线'}），请选择其他在线 @设备 与 @会话/@new。`;
          enterMobileAutoResumeRecovery(shortcut.command, shortcut.background, shortcut.rawPrompt, reason);
          return { ok: false as const, error: reason };
        }
        return buildDirectSubagentAutoResumeSubmission({
          command: shortcut.command,
          deviceNameSnapshot: matchedDev.device_name,
          sessionTitleSnapshot: prevTarget.session_title_snapshot,
          sessionId: prevTarget.session_id,
          rawPrompt: shortcut.rawPrompt,
          background: shortcut.background,
          hasAttachments,
        });
      }
      return buildDirectSubagentAutoResumeSubmission({
        command: shortcut.command,
        deviceNameSnapshot: prevTarget.device_name_snapshot,
        sessionTitleSnapshot: prevTarget.session_title_snapshot,
        sessionId: prevTarget.session_id,
        rawPrompt: shortcut.rawPrompt,
        background: shortcut.background,
        hasAttachments,
      });
    },
    [directCmd, directDev, directSess, directNewTitle, directBg, directDevices, session, enterMobileAutoResumeRecovery],
  );

  const handleSelectDirectCmd = useCallback(
    (cmd: DirectSubagentCommandSpec) => {
      setDirectCmd(cmd);
      setDirectDev(null);
      setDirectSess(null);
      setDirectDevicePickerOpen(false);
      setDirectSessionsResp(null);
      setDirectError('');
      clearComposerInputOnly();
      if (session) {
        setDirectDevicesLoading(true);
        void getLocalExecutorDevices(session)
          .then((res) => setDirectDevices(Array.isArray(res?.devices) ? res.devices : []))
          .catch((e) => setDirectError(e instanceof Error ? e.message : '加载设备失败'))
          .finally(() => setDirectDevicesLoading(false));
      }
    },
    [session, clearComposerInputOnly],
  );

  const handleSelectDirectDev = useCallback(
    (dev: DirectDeviceOption) => {
      if (!dev.selectable) {
        setDirectError(`设备 ${dev.device_name} 不可用：${dev.disabledReason || '离线或未安装 CLI'}`);
        return;
      }
      const next = applyMobileDirectDeviceSelect(
        {
          directCmd,
          directDev,
          directSess,
          directBg,
          recoveredPrompt: directRecoveredPromptRef.current,
          composerText: composerPlainText,
          directError,
        },
        dev,
      );
      setDirectDev(next.directDev);
      setDirectSess(null);
      setDirectDevicePickerOpen(false);
      setDirectSessionsResp(null);
      setDirectError('');
      setComposerPlainTextOnly(next.composerText);
      if (session && directCmd) {
        setDirectSessionsLoading(true);
        void getLocalExecutorCodingSessions(session, dev.device_id, directCmd.agent_type, {
          conversationId: conversationIdRef.current || undefined,
          limit: 30,
        })
          .then((res) => setDirectSessionsResp(res))
          .catch((e) => {
            setDirectSessionsResp({
              default_cwd: dev.workspace_root,
              workspace_root: dev.workspace_root,
              sessions: [],
            });
            setDirectError(e instanceof Error ? e.message : '拉取会话列表失败（仍可选 @new）');
          })
          .finally(() => setDirectSessionsLoading(false));
      }
    },
    [session, directCmd, directDev, directSess, directBg, composerPlainText, directError, setComposerPlainTextOnly],
  );

  const handleSelectDirectSess = useCallback(
    (sess: DirectSessionOption) => {
      if (!sess.isNew && (sess.selectable === false || sess.cwd_unknown)) {
        setDirectError(
          sess.disabledReason ||
            '该外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，暂不支持直接续聊；请选择 @new 新建。',
        );
        return;
      }
      const next = applyMobileDirectSessionSelect(
        {
          directCmd,
          directDev,
          directSess,
          directBg,
          recoveredPrompt: directRecoveredPromptRef.current,
          composerText: composerPlainText,
          directError,
        },
        sess,
      );
      directRecoveredPromptRef.current = next.recoveredPrompt;
      setDirectRecoveredPrompt(next.recoveredPrompt);
      setDirectSess(next.directSess);
      if (!next.directSess?.isNew) setDirectNewTitle('');
      setDirectError('');
      setComposerPlainTextOnly(next.composerText);
    },
    [directCmd, directDev, directSess, directBg, composerPlainText, directError, setComposerPlainTextOnly],
  );
  /** 「发送文件」待发附件（上传中 / 就绪 / 失败）；发送时就绪项进 flops_attachment 数组消息。 */
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);
  /** 草稿恢复过程中若遇到损坏引用 / 损坏草稿 / 失效本地资源，给出可理解的提示（不静默丢弃或伪造可发）。 */
  const [draftRestoreWarning, setDraftRestoreWarning] = useState('');
  /** 附件图片缩略图降级状态：localFailed → 退回远端 url；remoteFailed → 显示破图图标提示。 */
  const [attachThumbFallback, setAttachThumbFallback] = useState<
    Record<string, { localFailed?: boolean; remoteFailed?: boolean }>
  >({});
  /** 待发送图片附件的全屏预览 / 红线标注弹窗目标（含归属草稿 key，防切会话串写）。 */
  const [pendingImageMarkupTarget, setPendingImageMarkupTarget] =
    useState<PendingImageMarkupTarget | null>(null);

  const composerDraftStorageKey = useMemo(
    () => composerDraftKey(session, conversationId),
    [session, conversationId],
  );
  const composerDraftKeyRef = useRef<string | null>(composerDraftStorageKey);
  composerDraftKeyRef.current = composerDraftStorageKey;
  useEffect(() => {
    setPendingImageMarkupTarget(null);
  }, [composerDraftStorageKey]);

  const [restoredComposerKey, setRestoredComposerKey] = useState<string | null>(null);
  const updateComposerDraft = useComposerDraft(
    composerDraftStorageKey,
    (restored, meta) => {
      if (meta.isReset) setRestoredComposerKey(null);
      const { doc, refDataByKey, content } = draftToSlateDocument(restored.draft);
      const nextAttachments = restored.draft.attachments.map(pendingFromDraftAttachment);
      composerDocRef.current = doc;
      composerRefDataByKeyRef.current = refDataByKey;
      pendingAttachmentsRef.current = nextAttachments;
      setComposerDoc(doc);
      setPendingAttachments(nextAttachments);
      setAttachThumbFallback({});
      setDraftRestoreWarning(meta.isReset ? '' : restored.warning || '');
      if (composerAccessRef.current.edit) composerAdapterRef.current?.setContent(content);
    },
    JSON.stringify([session?.server_base_url, session?.user_id]),
    async (draft, key) => {
      if (!draft.attachments.length) return { draft };
      const reconciled = await reconcileRestoredAttachments(key, draft.attachments);
      return {
        draft: { ...draft, attachments: reconciled.draftAttachments },
        ...(reconciled.warning ? { warning: reconciled.warning } : {}),
      };
    },
    newKey => {
      rebindTransientDraftUploads(newKey);
    },
    setRestoredComposerKey,
  );

  const commitPendingAttachments = useCallback(
    (
      updater: (prev: PendingAttachment[]) => PendingAttachment[],
      persist = true,
    ) => {
      const next = updater(pendingAttachmentsRef.current);
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
      if (persist) {
        updateComposerDraft(
          draftFromEditorState(
            composerDocRef.current,
            composerRefDataByKeyRef.current,
            next,
          ),
          { immediate: true },
        );
      }
    },
    [updateComposerDraft],
  );

  // 订阅当前对话草稿的附件上传进展（与 useComposerDraft 同在 useLayoutEffect，防切会话瞬间串写）。
  useLayoutEffect(() => {
    const subscribedKey = composerDraftStorageKey;
    return subscribeDraftUploadUpdates(subscribedKey, (attId, patch) => {
      if (composerDraftKeyRef.current !== subscribedKey) return false;
      if (!pendingAttachmentsRef.current.some(a => a.id === attId)) return false;
      commitPendingAttachments(prev =>
        prev.map(a => {
          if (a.id !== attId) return a;
          const next: PendingAttachment = { ...a };
          if ('status' in patch && patch.status !== undefined) next.status = patch.status;
          if ('url' in patch) next.url = patch.url;
          if ('uri' in patch) next.uri = patch.uri;
          if ('localRelPath' in patch) next.localRelPath = patch.localRelPath;
          if ('error' in patch) next.error = patch.error;
          if ('canRetry' in patch) next.canRetry = patch.canRetry;
          return next;
        }),
      );
      if ('uri' in patch) {
        setAttachThumbFallback(prev => {
          if (!prev[attId]) return prev;
          const copy = { ...prev };
          delete copy[attId];
          return copy;
        });
      }
      return true;
    });
  }, [composerDraftStorageKey, commitPendingAttachments]);

  // 欢迎页（未创建会话）不做跨重启草稿持久化：卸载时中止其临时在途上传并清理临时文件。
  useEffect(() => {
    return () => {
      if (!composerDraftKeyRef.current) {
        cancelAllDraftUploadsForKey(null);
      }
    };
  }, []);
  /* composer 是原生 FlowDocInputView（UITextView / EditText），不在 RN TextInputState 注册
   * 表里——Keyboard.dismiss() 找不到 first responder，且会另起一条 keyboard-will-hide 通知
   * 流跟 native blur 的键盘动画打架，所以这里只调 native blur。 */
  const [composerFocused, setComposerFocused] = useState(false);
  const handleComposerFocus = useCallback(() => {
    setComposerFocused(true);
  }, []);
  const handleComposerBlur = useCallback(() => {
    setComposerFocused(false);
  }, []);
  const dismissComposer = useCallback(() => {
    composerAdapterRef.current?.blur();
    setComposerFocused(false);
  }, []);
  /* Android composer 卡片按下放大 —— 跟 TodayScreen 搜索框胶囊同款 RNGH LongPress + worklet
   * spring scale。Tap 在 EditText 区域容易被 native gesture 抢 ownership 提前打断，所以
   * 用 LongPress；minDuration(0) 立即 active，maxDistance / shouldCancelWhenOutside
   * 放宽避免微移动触发 cancel。iOS 26 走 BouncyGlassCard 系统接管，不在这里管。 */
  const composerPressScale = useSharedValue(1);
  /** 「+」附件菜单开合：iOS 走 MenuView（打开时图标淡），Android 走自绘 popover。
   *  纯 SharedValue 驱动可见性 / 整卡淡出 / pointerEvents，不需要额外 boolean state。
   *  （声明提前到这里：下面 composerPressAnimStyle 的 worklet 要读它做整卡淡出。） */
  const composerAttachMenuShow = useSharedValue(0);
  /** backdrop pointerEvents 不走 Reanimated（Android 上 shared-value 驱动字符串
   *  prop 不可靠，会导致触摸穿透），改用 React state 直控。两平台共用：Android 是自绘
   *  popover 的关闭层；iOS 借同一层吞掉原生 UIMenu 收起时的穿透 touch——UIKit pull-down
   *  菜单对 platter 外的点按不拦 hit-test，outside tap 在触发 dismiss 的同时会照常命中
   *  底下的 app 视图（mic / 发送键被误触）。 */
  const [attachBackdropActive, setAttachBackdropActive] = useState(false);
  /** iOS：onCloseMenu 后 backdrop 延迟放开的 timer（防 UIKit 把穿透 touch 投递在
   *  onCloseMenu 之后；reopen 时要清掉，否则旧 timer 会把开着的菜单的 backdrop 关掉）。 */
  const attachBackdropOffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* Android 附件菜单打开时整张 composer 卡片淡出 + 微缩（对齐 iOS「菜单出现时 composer
   * 让位」观感），菜单卡片在 composer 原位左下对齐长出来 = 「composer 变菜单」。
   * 跟按下 spring scale 乘进同一个 transform：同一 view 不能拆两条 useAnimatedStyle
   * （style 数组合并时 transform 数组整体后者覆盖前者）。旧 iOS 15-25 也走这个 wrapper,
   * 但那边 UIMenu 是系统渲染，不做整卡淡出。 */
  const composerPressAnimStyle = useAnimatedStyle(() => ({
    transform: [
      {
        scale:
          composerPressScale.value * (IS_ANDROID ? 1 - composerAttachMenuShow.value * 0.04 : 1),
      },
    ],
    opacity: IS_ANDROID ? 1 - composerAttachMenuShow.value : 1,
  }));
  /* composer 卡片按下放大用 RN raw onTouch* 而不是 RNGH（跟 TodayScreen 搜索框同样
   * 理由：Gesture.Manual 不 activate 在 EditText activate native gesture 后会被
   * cancel → spring 提前 down，按住保持不住放大）。raw onTouch* 独立于 responder
   * system / native gesture ownership，FlowDocInputView 内部 cursor placement /
   * 双击选词 / set selection 不被影响。
   * 这里只做 scale 动画，不 focus：raw onTouchEnd 对卡片子树内**任何** touch 都触发,
   * 包括 + / mic / 发送键——在这里 focus 会让点 + 弹键盘。输入框本体撑满整张 card
   * （composerAdapterFill），用户 tap 到它时 native EditText / UITextView 自己会
   * focus + 弹 IME，不需要 JS 补 focus。 */
  /** Android + 按钮按下期间压掉整卡放大的 guard（onPressIn/Out 开合，见下）。 */
  const composerAttachPressGuardRef = useRef(false);
  const onComposerTouchStart = useCallback(() => {
    /* Android + 按钮按下期间不做整卡放大（guard 由 + 的 onPressIn/Out 开合）：
     * 菜单定位靠 onPress 时 measureInWindow 卡片，而 Android 的 getLocationInWindow
     * 会把祖先 scale 矩阵算进坐标——按压 spring 到 ~1.06-1.1 时卡片左边线测偏左
     * 8-15dp，菜单跟静止卡片左下角对不齐。压掉放大也顺带消除「卡片先放大又立刻
     * 淡出让位」的动画打架。 */
    if (composerAttachPressGuardRef.current) return;
    composerPressScale.value = withSpring(1.01, PRESS_SPRING_CONFIG);
  }, [composerPressScale]);
  /** + 按钮 pressIn：挂 guard + 立刻 snap 按压 scale 回 1（raw onTouchStart 与 onPressIn
   *  同一 touch batch 内先后顺序无保证，两个方向都要拦：先 touchStart 后 pressIn → snap
   *  取消已启动的 spring；先 pressIn 后 touchStart → guard 拦住不启动）。pressIn 比
   *  onPress（measure 时机）早一整个 tap 时长，scale=1 有充足帧数落到 native 矩阵。 */
  const onComposerAttachPressIn = useCallback(() => {
    composerAttachPressGuardRef.current = true;
    composerPressScale.value = 1;
  }, [composerPressScale]);
  const onComposerAttachPressOut = useCallback(() => {
    composerAttachPressGuardRef.current = false;
  }, []);
  const onComposerTouchEnd = useCallback(() => {
    composerPressScale.value = withSpring(1, { mass: 1, stiffness: 220, damping: 14 });
  }, [composerPressScale]);
  const onComposerTouchCancel = useCallback(() => {
    composerPressScale.value = withSpring(1, { mass: 1, stiffness: 220, damping: 14 });
  }, [composerPressScale]);
  const [composerPickerOpen, setComposerPickerOpen] = useState(false);
  const [conversationRefPicker, setConversationRefPicker] = useState<'composer' | 'edit' | null>(null);
  /** Android popover 锚点：composer 卡片本体（菜单在卡片原位左下对齐长出，见
   *  openAndroidComposerAttachMenu）。composerAttachMenuShow 声明提前到 composerPressAnimStyle
   *  上方（worklet 依赖顺序）。 */
  const composerCardRef = useRef<View>(null);
  /** popover 落点：left（对齐卡片左边线）+ bottom（距屏底偏移，菜单底边贴卡片底边）。
   *  垂直用 bottom 而非 top —— composer 是被 lib KAV 的键盘 padding 托着的：菜单开着时键盘
   *  一收（BACK / blur），composer 会落回屏底 ~360dp，top 钉死在 measure 瞬间的高位就悬空
   *  「严重偏上」。bottom 基准配合 composerAttachCardAnimStyle 里的键盘跟随项（kbAnimHeight
   *  worklet 逐帧补偿 max(键盘高, restingNavInset) 相对 open 时刻的变化量），菜单跟 composer
   *  一起骑键盘升降，底边任何时刻都贴卡片底边。
   *  用 SharedValue 而非 state：open 时坐标跟 show 动画同批落到 UI 线程，没有
   *  setState → re-render 慢半拍导致的首帧跳位（旧实现动画卡顿的来源）。 */
  const composerAttachMenuLeft = useSharedValue(16);
  /** open 时刻的基准 bottom = winH − (卡片底 Y)，见 openAndroidComposerAttachMenu。 */
  const composerAttachMenuBottom = useSharedValue(0);
  /** open 时刻的键盘基准 max(键盘高, restingNavInset)：worklet 里对着它算键盘位移增量。 */
  const composerAttachMenuKbBase = useSharedValue(0);
  /** bottom 上限（= 菜单顶不越过 insets.top+8），open 时按当时 menuH 算好快照。 */
  const composerAttachMenuBottomMax = useSharedValue(9999);
  /** popover 卡片实测高度（常驻 mount 后 onLayout 写入）：用于算 bottom 上限快照。 */
  const composerAttachMenuHeightRef = useRef(0);
  /** 编辑 Modal 内是否打开 picker（与主 composer 用同一个 modal 不同 ref 表） */
  const [editPickerOpen, setEditPickerOpen] = useState(false);
  useEffect(() => { setConversationRefPicker(null); }, [conversationId]);
  /** picker dismiss 之后是否要把 firstResponder 还给对应 adapter。
   *  在 onPickDoc 里置 true，在 onAfterDismiss 里读 + 触发 focus 后清回 false。 */
  const pendingComposerFocusRef = useRef(false);
  const pendingEditFocusRef = useRef(false);
  const [loading, setLoading] = useState(false);
  /** 仅从路由拉取对话历史（GET conversation）期间，与流式 loading 分离 */
  /** 初值 = 有 conversationId 时直接 true：避免页面切换那一帧 useEffect 还没跑、
   *  composer 短暂从渐变里"露脸"再被 loading overlay 盖上。
   *  无 conversationId（新对话）时不需要拉历史，初值 false。 */
  const [conversationHistoryLoading, setConversationHistoryLoading] = useState(
    () => !!params?.conversationId,
  );
  const routeConversationId = params?.conversationId;
  const [composerMetaAccess, setComposerMetaAccess] = useState<string | null>(null);
  const [composerHistoryAccess, setComposerHistoryAccess] = useState<string | null>(null);
  const composerRouteMatches = !routeConversationId || conversationId === routeConversationId;
  const composerCanEdit = Boolean(session && composerRouteMatches &&
    (!composerDraftStorageKey || restoredComposerKey === composerDraftStorageKey) &&
    (!routeConversationId || (composerDraftStorageKey &&
      (composerHistoryAccess === composerDraftStorageKey || composerMetaAccess === composerDraftStorageKey))));
  const composerCanAct = composerCanEdit && !conversationHistoryLoading &&
    (!routeConversationId || composerHistoryAccess === composerDraftStorageKey);
  const composerAccessRef = useRef({ edit: false, act: false });
  composerAccessRef.current = { edit: composerCanEdit, act: composerCanAct };
  useLayoutEffect(() => {
    composerAccessRef.current = { edit: composerCanEdit, act: composerCanAct };
    return () => { composerAccessRef.current = { edit: false, act: false }; };
  }, [composerCanEdit, composerCanAct]);
  useEffect(() => {
    if (!composerCanEdit) {
      setComposerFocused(false);
    }
  }, [composerCanEdit, conversationId]);
  /** 正在执行 resumeV2Stream（含 AppState 恢复），用于空占位文案显示 Resuming... */
  const [v2ResumeUiActive, setV2ResumeUiActive] = useState(false);
  /** bgPauseRecoveringRef 的渲染镜像：为 true 时不显示「Flops未回复任何内容」，
   *  否则回前台 resync/resume 落地前会闪一下这条误报。 */
  const [bgPauseRecovering, setBgPauseRecovering] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamStatus, setStreamStatus] = useState('');
  const [trailingThinkingText, setTrailingThinkingText] = useState<string | null>(null);
  /** P2 待发队列（agent 在跑时用户发的消息排这里，服务端存、多端可见）+ 立刻穿插乐观钉 */
  const [sendQueue, setSendQueue] = useState<Array<SendQueueItem & { text: string; pending?: boolean }>>(
    [],
  );
  const [directInputs, setDirectInputs] = useState<InputRecord[]>([]);
  const [queueNotice, setQueueNotice] = useState('');
  const {visibleMessages,visibleQueue,retryInputs} = useMemo(() => {
  const knownInputIds = new Set(messages.map(m => m.client_msg_id).filter(Boolean));
  const remoteDirect: InputRecord[] = sendQueue.filter(i => i.direct_input || i.metadata?.supersede_suspension).map(i => ({
    id:i.id,conversationId:conversationId || '',message:i.content as InputRecord['message'],
    flops_refs:(i.metadata?.flops_refs || []) as unknown[],direct_input:true,createdAt:Number(i.createdAt || 0),
    historyLength:typeof i.historyLength === 'number' ? i.historyLength : undefined,local_pending:Boolean(i.local_pending),
  }));
  const displayedInputs = new Map([...remoteDirect,...directInputs.filter(i => i.conversationId === (conversationId || ''))].map(i => [i.id,i]));
  const visibleMessages = projectInputs(messages,[...displayedInputs.values()],conversationId || '');
  const visibleQueue = sendQueue.filter(i => !i.direct_input && !i.metadata?.supersede_suspension && !knownInputIds.has(i.id));
  const retryInputs = [...displayedInputs.values()].filter(i => i.local_pending && !i.pending && !knownInputIds.has(i.id));
    return {visibleMessages,visibleQueue,retryInputs};
  },[messages,sendQueue,directInputs,conversationId]);
  useEffect(() => {
    const ids = new Set(messages.map(m => m.client_msg_id).filter(Boolean));
    if (ids.size) setDirectInputs(current => current.filter(i => !ids.has(i.id)));
  },[messages]);
  useEffect(() => {
    if (!session || conversationId) return;
    let alive = true;
    listInputs(session,'').then(items => {if (alive) setDirectInputs(items.map(i => ({...i,pending:false,local_pending:true})));})
      .catch(e => {if (alive) setError(e.message);});
    return () => {alive = false;};
  },[session,conversationId]);
  /** sendQueue 最新镜像：injectQueueItem 同步取被点项文本（不能靠 setSendQueue updater 副作用，那是异步的） */
  const sendQueueRef = useRef<typeof sendQueue>([]);
  sendQueueRef.current = sendQueue;
  const [liveInjections, setLiveInjections] = useState<Array<{ id: string; text: string; content?: unknown; pending?: boolean; consumed?: boolean; metadata?: SendQueueItem['metadata']; images?: UserMessageImage[]; attachments?: FlopsAttachment[] }>>([]);
  const liveInjectionsRef = useRef(liveInjections);
  liveInjectionsRef.current = liveInjections;
  const [recallingInjectionIds, setRecallingInjectionIds] = useState<Set<string>>(() => new Set());
  const recallingInjectionIdsRef = useRef<Set<string>>(new Set());
  const injectingIdsRef = useRef<Set<string>>(new Set());
  const loadingRef = useRef(false);
  loadingRef.current = loading;
  /** server SIGTERM 期间收到 v2_reload_pending：消息流末尾显示「服务器热更新中」banner，
   *  下一次 fetch 收到任意非 reload_pending 事件时清掉。 */
  const [reloadPending, setReloadPending] = useState(false);
  /** reloadPending 的同步镜像。onEvent 是流式帧的入口（subagent 跑起来时每秒几十上百帧），
   *  必须能在**不触发状态写入**的前提下判断 banner 当前是不是亮着：
   *  - 直接 `setReloadPending(false)` 即使值没变也会让 React 重新渲染本组件（bail out 不保证
   *    跳过自身渲染），一帧一次，ChatScreen 这么大的树扛不住，提交首尾相接就撞
   *    "Maximum update depth exceeded"；
   *  - 读 `reloadPending` 又不行：onEvent 挂在 runV2WithHandlers 的闭包里，那个 useCallback
   *    只依赖 [session, applyConversationUsageState]，整条流期间闭包不刷新，读到的是陈旧值。 */
  const reloadPendingRef = useRef(false);
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState<StreamBlock[]>([]);
  /** 渲染期镜像：resumeV2Stream 是 useCallback（依赖只有 session 那几个），闭包里读不到最新的
   *  currentAssistantBlocks，而它要靠「本地还有没有半截内容」决定能不能增量续流。 */
  const currentAssistantBlocksRef = useRef<StreamBlock[]>([]);
  currentAssistantBlocksRef.current = currentAssistantBlocks;
  /* 同款镜像：卸载的 cleanup 里要把这两个一起落进续流快照，而 cleanup 读不到最新 state。 */
  const streamingTextRef = useRef('');
  const streamStatusRef = useRef('');
  streamingTextRef.current = streamingText;
  streamStatusRef.current = streamStatus;
  const [error, setError] = useState('');
  const [submittingReviewId, setSubmittingReviewId] = useState('');
  /** 工具卡片展示状态：key -> 'collapsed' | 'preview' | 'full' */
  const [toolCardViewMode, setToolCardViewMode] = useState<Record<string, 'collapsed' | 'preview' | 'full'>>({});
  /** local_exec_command 执行中时每秒 +1，用于刷新耗时显示 */
  const [runningExecTick, setRunningExecTick] = useState(0);
  /** 概括读页（fetch_url_rendered summarize / 旧名 read_page_subagent）点击某条条目后打开的详情 Sheet（与 Task 页筛选同款 BottomSheetModal） */
  const [readPagesModalEntry, setReadPagesModalEntry] = useState<{
    cardKey: string;
    entryKey: string;
    entry: Record<string, unknown>;
  } | null>(null);
  /** 消息区（ScrollView + 全套钉底/贴底机制）的命令句柄，见 ChatMessageArea。 */
  const messageAreaRef = useRef<ChatMessageAreaHandle>(null);
  /** 消息区的钉底状态机（utils/chatBottomPin）。**刻意挂在这一层**：协同模式的布局分叉会把
   *  ChatMessageArea 换到 BottomSheet 下（跨父节点 = 整个实例重挂），状态若归它自己所有，
   *  路由 open 时武装的那个窗口会跟旧实例一起消失，新实例带着全量内容挂出来又不会再有
   *  内容变高事件，窗口就永远没人消费 → 列表停在最顶部。放这里能穿过重挂活下来。
   *  ChatScreen 本身按 conversationId 上 key，所以换会话时它自然是新的。 */
  const chatBottomPinRef = useRef(createBottomPinState());
  /** 摘要分界行原生节点，用于 measureLayout 相对 ScrollView 内容容器得到可 scrollTo 的偏移 */
  const contextCompressAnchorRef = useRef<View>(null);
  /** 流式文件卡片(半折叠)内部 ScrollView 引用，保持视图跟随最后几行 */
  const fileToolPreviewScrollRefs = useRef<Record<string, ScrollView | null>>({});
  /** key -> { startMs, completedSec }，用于 exec 卡片耗时与自动折叠 */
  const execCardTimeRef = useRef<Record<string, { startMs: number; completedSec?: number }>>({});
  const abortRef = useRef<AbortController | null>(null);
  const manualStopRef = useRef(false);
  /** 上一次流收到哪儿了：{这轮 run 的 id, 服务端口径的绝对游标}。
   *  切后台会 abort 流，streamChatV2Loop 的闭包（游标就在里面）随之消失；靠这个 ref 把位置
   *  留在组件上，回前台 resume 时接着往下收，而不是从 run 开头整轮重放。
   *  只在 runId 对得上时才用它，否则一律退回 0（新一轮 run 的游标空间与上一轮无关）。 */
  const resumeCursorRef = useRef<{ runId: string; cursor: number } | null>(null);
  const conversationIdRef = useRef(conversationId);
  const sessionRef = useRef(session);
  const pausedByBackgroundRef = useRef(false);
  /** 本实例是否还挂着。卸载后仍可能有在途的 promise 收尾（abort 是异步生效的），
   *  那些收尾不许再去动模块级的续流快照——否则会把「用户已经切回来、新实例正在用」的那份抹掉。 */
  const mountedRef = useRef(true);
  /**
   * 「这一轮是被切后台掐断的吗」——消费式判定（true 只返回一次）。
   *
   * 不能只在 catch 里判：abort **不一定抛异常**。consumeReader 的循环条件是
   * `while (alive() && !signal?.aborted)`，abort 若落在两次 read 之间（流式中处理帧的时候，
   * 也就是绝大多数时候），下一轮条件不成立就**正常返回**；streamChatV2Loop 那边同样有
   * `if (streamCompleted || signal?.aborted || !alive()) return;` 正常收尾。于是调用方的
   * try 顺利走完、catch 根本不执行，silentBackgroundAbort 一直是 false，finally 就把本地
   * 那半截流式内容清掉了 —— 回前台没有底可续，只能整轮重放。
   * 真机上「App Switcher（只 inactive、不 abort）好、真切后台（abort）坏」正是这个差别。
   */
  const consumeBackgroundAbortFlag = useCallback((): boolean => {
    if (!pausedByBackgroundRef.current) return false;
    pausedByBackgroundRef.current = false;
    return true;
  }, []);
  const hadBackgroundPauseRef = useRef(false);
  /** 本轮流是被「进后台」掐断的、还没定论（回前台后要么 resume 要么 resync）。
   *  ref 供 AppState 异步回调同步读，state 供渲染门控「未回复」提示。 */
  const bgPauseRecoveringRef = useRef(false);
  const streamInFlightRef = useRef(false);
  /** 供 Abort 后 catch 中读取本轮已流式片段（避免闭包陈旧） */
  const streamCaptureRef = useRef<{ text: string; blocks: StreamBlock[] }>({ text: '', blocks: [] });
  /** 路由进入会话时的 GET 请求代数，避免快速切换会话时旧响应误关 loading */
  const conversationRouteFetchGenRef = useRef(0);

  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);
  useEffect(() => {
    setUserMessageEdit(null);
  }, [conversationId]);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  /* ───────────── 协同工作模式（四模态走马灯）布局感知 ─────────────
   * 服务端把「这个会话此刻开着哪篇文档 / 哪个项目」存在会话 meta 的 cowriter_layout 桶里，
   * 两条到达路径：初始 GET 带整桶快照、run 内工具驱动经 SSE 下发单槽 delta（见 utils/collabLayout）。
   * 这里只做感知 + 归一化；要不要分叉成 sheet 布局由下面的 collabActive 决定。 */
  const [collabLayout, setCollabLayout] = useState<CollabLayoutState>(EMPTY_COLLAB_LAYOUT);
  /** 布局态镜像：seq 守卫要在 setState 之外先算完（updater 必须是纯函数），
   *  且流式期间每秒几十帧都要读最新值，进不了 onEvent 那个长寿闭包的依赖。 */
  const collabLayoutRef = useRef<CollabLayoutState>(EMPTY_COLLAB_LAYOUT);
  /**
   * 会话详情**到没到**（不管到了之后有没有协同内容）。
   *
   * 它跟 collabAvailable 是两件事：后者为 false 有两种含义 ——「还没加载」和「加载完了、
   * 这个会话没有协同内容」。乐观布局（按本地记录先摆成展开）必须能分辨这两者，否则要么
   * 永远不敢乐观、要么错了也不知道回退。 */
  const [collabLayoutHydrated, setCollabLayoutHydrated] = useState(false);
  /** SSE 布局帧 → 归一化 → 只有「可见形状真的变了」才写 state。
   *  seq 光往前走（同一篇文档被连改十次）不该把这棵 5000 行的聊天页推着重渲染。 */
  const applyCollabLayoutEvent = useCallback((payload: unknown) => {
    const prev = collabLayoutRef.current;
    const next = applyCollabLayoutPayload(prev, payload);
    if (!next) return;
    collabLayoutRef.current = next;
    if (!collabLayoutEqual(prev, next)) setCollabLayout(next);
  }, []);
  /** 会话 meta 里的整桶快照 → 布局态。会话没有该字段 = 非协同，归零。 */
  const hydrateCollabLayout = useCallback((conversation: Conversation) => {
    /* 放在 seq 守卫**之前**：守卫命中说明我们手上已经有更新的数据，那更是「到了」。
       这一位一旦立起来，collabAvailable=false 就从"还不知道"变成"确实没有"。 */
    setCollabLayoutHydrated(true);
    const seq = Math.floor(Number(conversation.cowriter_layout_seq)) || 0;
    const prev = collabLayoutRef.current;
    /* 同一会话内会反复 hydrate（history_revision、回前台 resync 都走同一个 funnel），
       快照可能比已应用的 SSE delta 旧：seq 落后就丢，别把 agent 刚打开的文档抹回去。 */
    if (seq < prev.seq) return;
    const next = collabLayoutFromConversationMeta(conversation.cowriter_layout, seq);
    collabLayoutRef.current = next;
    if (!collabLayoutEqual(prev, next)) setCollabLayout(next);
  }, []);
  /** 换会话 → 布局归零，等新会话自己 hydrate。 */
  /** 协同布局「溶解」进度 0→1（设计见下面 useAnimatedReaction 那段）。声明提到这儿是因为
   *  换会话的复位 effect 要把它列进依赖 —— 依赖数组在渲染期求值，声明晚了会踩 TDZ。
   *
   *  它不只驱动溶解动画，还驱动右上角胶囊的宽度（0 = 收成一格圆钮、1 = 两格露出协同入口），
   *  所以**初值必须跟首帧的布局一致**：
   *   - 本地记录说上次开着 → 0（首帧就是展开态，胶囊收成一格）；
   *   - 其余情况 → 1（收起态，胶囊张开两格、协同入口点得到）。
   *  留死 1 的话，乐观展开那条路首帧会「sheet 已经开着、胶囊却还是关闭态的两格」；
   *  留死 0 则反过来：有协同数据的会话一进去协同入口就被裁在胶囊外面、点都点不到。 */
  const collabDismissProgress = useSharedValue(
    readCollabSheetPref(conversationId)?.opened ? 0 : 1,
  );
  /** 松手已判定为「要关」：补完动画接管进度，逐帧那条 reaction 不再插手。 */
  const collabDismissCommitted = useSharedValue(false);
  // A rotation is geometry, not an over-drag. Ignore the old sheet position
  // until the next handle gesture, otherwise geometry animations briefly dissolve it.
  const collabAwaitingHandleGesture = useSharedValue(false);
  const collabLastDirection = useRef(collabSideBySide);

  /**
   * 「从关闭态点入口重开」的那一帧：sheet 要无动画地直接落在最高档（= 用户此刻看到的全屏），
   * 下一帧再把 index 改回 mid，靠那次 prop 变化收下来 —— 倒放。
   * 只在这条用户主动重开的路上为真；SSE 带来协同数据那种首次进入仍走 gorhom 默认的
   * 「从底部弹上来」，那是正常的 sheet 入场，不该被改。
   */
  const [collabReopenPhase, setCollabReopenPhase] = useState<'idle' | 'placing' | 'settling'>(
    'idle',
  );
  const reopenRafRef = useRef<number | null>(null);
  /**
   * placing → settling：sheet 已经无声落在最高档（= 用户此刻看到的全屏），现在同时开跑
   * 两条动画 —— sheet 收到半屏档、progress 退回 0（工作区淡入 / 底色插值 / 胶囊回缩）。
   *
   * **进度动画刻意压到这一刻才起跑**，不在点击那一下就开。点击到这里之间要挂 sheet、挂
   * 工作区、重挂消息区，这段 JS 开销可能上百毫秒；进度若早开，用户看到的就是「右上角
   * 渐变先播了一会儿，页面还是全屏、sheet 迟迟不动」—— 实测反馈的正是这个。压到同一帧
   * 起跑，两条时间线才是一件事。
   */
  useEffect(() => {
    if (collabReopenPhase !== 'placing') return;
    /**
     * **等 sheet 真的落到最高档再动，别猜帧数。**
     *
     * gorhom 的 handleSnapToIndex 开头就是 `if (!isLayoutReady) return;` —— 而且**不排队**。
     * 之前拍两帧就改 index，赶在容器量完之前的话那次「收下来」直接被丢掉；随后 mount 分支
     * 才补定位，而那时它算的已经是新 index（半屏）的位置 —— 于是 sheet 凭空出现在半屏，
     * 全程没有运动。实测反馈的「直接出现在上半屏、没有运动过程」就是这么来的。
     *
     * 这里改成盯 animatedPosition：它等于最高档顶沿，就说明 mount 定位已经跑完、layout
     * 一定就绪了。这时再开跑，两条动画（sheet 收下来 / progress 退回 0）才都跑得出来，
     * 而且起点在屏幕内，280ms 全程可见。
     */
    const maxTop = collabSheetHighestTopY;
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      setCollabReopenPhase('settling');
      collabDismissProgress.value = withTiming(0, { duration: COLLAB_REOPEN_MS }, () => {
        'worklet';
        /* **不判 finished**：动画被打断（重开途中用户就去拖 sheet）时若不交还这把闩，
           盯位置那条 reaction 永远不再接管，progress 就冻在半路 —— 而 sheet 的面/把手/
           顶部淡出带的透明度都是 1-progress，冻在 0.4 就是整个 sheet 壳半透明。
           交还是安全的：reaction 会按当前档位重算，任何驻留档算出来都是 0。 */
        collabDismissCommitted.value = false;
      });
    };
    const tick = () => {
      if (collabSideBySide || (maxTop > 0 && Math.abs(collabSheetPosition.value - maxTop) < 4)) {
        start();
        return;
      }
      reopenRafRef.current = requestAnimationFrame(tick);
    };
    reopenRafRef.current = requestAnimationFrame(tick);
    /* 兜底：真等不到（几何异常 / 位置一直对不上）也别卡在 placing —— 照常开跑，
       最差不过是退化成没有位移动画，不会卡死在全屏。 */
    const safety = setTimeout(start, 500);
    return () => {
      if (reopenRafRef.current != null) cancelAnimationFrame(reopenRafRef.current);
      clearTimeout(safety);
    };
  }, [
    collabReopenPhase,
    collabSideBySide,
    collabSheetHighestTopY,
    collabSheetPosition,
    collabDismissProgress,
    collabDismissCommitted,
  ]);
  /** settling 跑完就回 idle：动画配置交还默认弹簧，之后用户自己拖档位才是原来的手感。 */
  useEffect(() => {
    if (collabReopenPhase !== 'settling') return;
    const t = setTimeout(() => setCollabReopenPhase('idle'), COLLAB_REOPEN_MS + 60);
    return () => clearTimeout(t);
  }, [collabReopenPhase]);
  /**
   * 开/关协同布局：**先武装钉底窗口，再切状态**。
   *
   * 切状态会把消息区在 sheet 与平铺容器之间搬家 = 整个实例重挂，新 ScrollView 第一帧停在
   * offset 0（对话最顶上的远古历史），要等布局事件回来才被钉到底 —— 那一两帧就是「关掉时
   * 闪一下」。窗口归 ChatScreen 持有（chatBottomPinRef），能穿过重挂活下来，所以**在切之前**
   * 武装好，新实例首帧就知道自己还没落位、先不画（见 ChatMessageArea 的 pinSettling）。
   * 放进 effect 里补是来不及的：useEffect 排在提交之后，那时首帧多半已经画出去了。
   *
   * 【已知行为，接受的设计】开/关的落点**一律是底部**：用户正在翻历史时切换，会被带回最新
   * 消息，原来的阅读位置不保留。
   *
   * 试过「离底距离锚点」（切换前记 contentHeight - viewportHeight - scrollY，新实例照这个
   * 距离还原）——放弃了。换容器会引发一连串异步落位：armForOpen 的三连补滚（立即 / rAF /
   * 200ms）、新实例的 onLayout（sheet 进场是动画量，每帧都 fire）、onContentSizeChange、
   * Android 那两发延迟补滚。它们跨了两百多毫秒、彼此没有先后保证，只要有一发绕开锚点就会把
   * 位置拽回底部；而这期间内容高度本身还在变（图片/附件量高），锚点算出来的 y 又不稳。
   * 逐个堵（让每处落位都走锚点、锚点改带有效期而不是用一次即弃）之后仍会在真机上偶发跳到
   * 顶部或跳回底部，性价比不划算。
   *
   * 未来若要重做，方向不是「事后 scrollTo 补偿」，而是**别让容器换**：像普通聊天页 header
   * 那样，视口上探到把手底下、用 contentContainer 的 paddingTop/Bottom 把内容压回来，让内容
   * 真正延伸进把手区。视口尺寸不变、实例不重挂，滚动位置天然就守住了。
   */
  /** 落盘用的随手快照：setCollabDismissedSettled 必须保持 useCallback([])（worklet 闭包依赖它
   *  恒定），所以会话 id 与最后驻留档位只能走 ref 带进去。 */
  const [localCobrowserOpen, setLocalCobrowserOpen] = useState(false);
  const [collabFocusRequest, setCollabFocusRequest] = useState<{
    mode: 'cobrowser';
    nonce: number;
  } | null>(null);
  /** 同会话内收起工作区时保活已打开的 CoBrowser WebView（切会话/切账号/失权自动清零卸载）。 */
  const [cobrowserRetainedOwner, setCobrowserRetainedOwner] = useState<string | null>(null);
  /** 当前展示网页上报且通过「App 浅/深模式相容性 + 对比度门控」的顶部延展色（按账号+会话隔离）。 */
  const [cobrowserChromeState, setCobrowserChromeState] = useState<{
    ownerKey: string;
    chrome: CobrowserTopChromeTheme | null;
  }>({ ownerKey: '', chrome: null });
  const collabWorkspaceOwnerKey =
    session && conversationId
      ? `${session.user_id}|${session.server_base_url}|${session.access_token}::${conversationId}`
      : '';
  const hasRetainedCobrowserWebView =
    Boolean(collabWorkspaceOwnerKey) && cobrowserRetainedOwner === collabWorkspaceOwnerKey;
  const handleCobrowserRetainedChange = useCallback(
    (retained: boolean) => {
      setCobrowserRetainedOwner(retained && collabWorkspaceOwnerKey ? collabWorkspaceOwnerKey : null);
    },
    [collabWorkspaceOwnerKey],
  );
  const handleCobrowserChromeChange = useCallback(
    (chrome: CobrowserTopChromeTheme | null) => {
      setCobrowserChromeState((prev) => {
        const nextOwner = chrome && collabWorkspaceOwnerKey ? collabWorkspaceOwnerKey : '';
        const nextChrome = nextOwner ? chrome : null;
        if (
          prev.ownerKey === nextOwner &&
          prev.chrome?.hex === nextChrome?.hex &&
          prev.chrome?.foregroundColor === nextChrome?.foregroundColor &&
          prev.chrome?.statusBarStyle === nextChrome?.statusBarStyle &&
          prev.chrome?.source === nextChrome?.source
        ) {
          return prev;
        }
        return { ownerKey: nextOwner, chrome: nextChrome };
      });
    },
    [collabWorkspaceOwnerKey],
  );
  /** 浏览器地址栏编辑态 / 网页内可编辑输入焦点状态（按会话+账号 owner 隔离，横竖屏统一隐藏聊天区，不破坏原抽屉档位与聊天草稿）。 */
  const [cobrowserInputFocusState, setCobrowserInputFocusState] = useState<{
    ownerKey: string;
    addressEditing: boolean;
    webInputFocused: boolean;
    webInputKeyboardDismissed: boolean;
    crossOriginIframe: boolean;
  }>({
    ownerKey: '',
    addressEditing: false,
    webInputFocused: false,
    webInputKeyboardDismissed: false,
    crossOriginIframe: false,
  });
  const [cobrowserKeyboardVisible, setCobrowserKeyboardVisible] = useState(false);
  useEffect(() => {
    const onShow = () => setCobrowserKeyboardVisible(true);
    const onHide = () => setCobrowserKeyboardVisible(false);
    const subWillShow =
      Platform.OS === 'ios' ? Keyboard.addListener('keyboardWillShow', onShow) : null;
    const subDidShow = Keyboard.addListener('keyboardDidShow', onShow);
    const subDidHide = Keyboard.addListener('keyboardDidHide', onHide);
    return () => {
      subWillShow?.remove?.();
      subDidShow?.remove?.();
      subDidHide?.remove?.();
    };
  }, []);
  const handleCobrowserInputFocusChange = useCallback(
    (next: {
      addressEditing: boolean;
      webInputFocused: boolean;
      webInputKeyboardDismissed: boolean;
      crossOriginIframe: boolean;
    }) => {
      setCobrowserInputFocusState((prev) => {
        const nextOwner =
          (next.addressEditing || next.webInputFocused || next.crossOriginIframe) &&
          collabWorkspaceOwnerKey
            ? collabWorkspaceOwnerKey
            : '';
        const addr = nextOwner ? next.addressEditing : false;
        const web = nextOwner ? next.webInputFocused : false;
        const webDismissed = nextOwner && web ? next.webInputKeyboardDismissed : false;
        const xIframe = nextOwner ? next.crossOriginIframe : false;
        if (
          prev.ownerKey === nextOwner &&
          prev.addressEditing === addr &&
          prev.webInputFocused === web &&
          prev.webInputKeyboardDismissed === webDismissed &&
          prev.crossOriginIframe === xIframe
        ) {
          return prev;
        }
        return {
          ownerKey: nextOwner,
          addressEditing: addr,
          webInputFocused: web,
          webInputKeyboardDismissed: webDismissed,
          crossOriginIframe: xIframe,
        };
      });
    },
    [collabWorkspaceOwnerKey],
  );
  const serverCollabAvailableRef = useRef(false);
  const collabPrefRef = useRef({
    convId: conversationId,
    position: readCollabSheetPref(conversationId)?.position ?? 0,
  });
  collabPrefRef.current.convId = conversationId;
  const setCollabDismissedSettled = useCallback((next: boolean) => {
    messageAreaRef.current?.armForOpen();
    setCollabDismissed(next);
    if (next) {
      setLocalCobrowserOpen(false);
    }
    /* 仅在服务端存在协同布局（或明确收起）时落盘偏好：纯聊天临时点开本地浏览器分屏不应
       污染 collabSheetPrefs，避免下次重进纯聊天会话时误触乐观分屏展开。 */
    if (serverCollabAvailableRef.current || next) {
      saveCollabSheetPref(collabPrefRef.current.convId, {
        opened: !next,
        position: collabPrefRef.current.position,
      });
    }
  }, []);
  /**
   * 【走马灯切换回写服务端】用户主动横滑 / 点圆点 → 把新焦点写回 cowriter_layout。
   *
   * 两种写法（服务端端点的规则见 api.ts postCowriterLayout 的注释）：
   *  - **同 mode 内换焦点项**（换文档 / 换项目）：带**全量 id 列表** + active。只发 active
   *    的话服务端会把该桶整体覆盖成只剩这一项 —— 其余打开着的文档就被当成"用户关掉了"。
   *  - **跨 mode**（滑到别的模式）：`mode_only`，只改 active_mode、不动任何桶内容。
   *
   * 失败/被拒都**不回滚本地显示**：走马灯首先是个查看器，用户划到哪就该看到哪；回写是给
   * 桌面端和下次重开的额外好处，不该反过来把手里的页面抢走。而且服务端对空桶的 mode_only
   * 是刻意"静默不切"（不凭空造空桶），那不是错误，只是这次没同步过去。
   *
   * 拿响应回写本地布局是安全的、且不会跟走马灯打架：
   *  - 服务端接受了 → activeKey 变成用户刚选的那个 → useFollowedSelection 里
   *    `local !== activeKey` 不成立，不动；
   *  - 服务端没切（空桶被拒）→ activeKey **压根没变** → 那条纠正根本不触发，本地保持用户
   *    划到的页。两种情况都不会闪回。
   */
  const collabWriteGenRef = useRef(0);
  const handleCollabSelectTab = useCallback(
    (tab: CollabTabRef) => {
      const cid = conversationIdRef.current;
      if (!session || !cid) return;
      const layout = collabLayoutRef.current;
      const body = buildCollabSelectTabBody(layout, tab);
      if (!body) return;
      const gen = ++collabWriteGenRef.current;
      void postCowriterLayout(session, cid, body)
        .then((res) => {
          /* 连划几页时只认最后一次的响应：早发的请求可能后到，应用它会把布局倒回去。 */
          if (gen !== collabWriteGenRef.current) return;
          if (conversationIdRef.current !== cid) return;
          const next = collabLayoutFromConversationMeta(
            res.cowriter_layout,
            res.cowriter_layout_seq,
          );
          const prev = collabLayoutRef.current;
          /* seq 由服务端自增，比本地旧就丢 —— 与 SSE / hydrate 同一条守卫。 */
          if (next.seq < prev.seq) return;
          collabLayoutRef.current = next;
          if (!collabLayoutEqual(prev, next)) setCollabLayout(next);
        })
        .catch(() => {
          /* 网络失败：本地显示保持不动（见上面那段），下次 hydrate 自然对账。 */
        });
    },
    [session],
  );
  /**
   * 【跨端实时跟随】别的端改了协同布局（桌面端开关文档 / 另一台手机划走马灯），服务端经
   * inbox 通道广播整桶过来（server.py `_inbox_sse_notify_cowriter_layout`），
   * ConversationContext 收下后经 collabLayoutBus 转到这里。
   *
   * 复用 hydrate 那条归一化 + seq 守卫，不新造一套：整桶帧的形状与 GET 带回来的
   * cowriter_layout 完全一致，所以 collabLayoutFromConversationMeta 直接能吃。
   *
   * 自己触发的回声无害：POST 响应已经把同一份布局写进本地（seq 也已推进），这条回声要么被
   * `next.seq < prev.seq` 挡掉，要么 collabLayoutEqual 判等后不 setState。
   *
   * 与走马灯的关系：布局一变 → activeKey 变 → WorkspaceBody 的 useFollowedSelection 跟过去；
   * 那是**被动跟随，不回写**（onSelectTab 只在用户手动划时发），所以不会弹回给服务端成环。
   */
  useEffect(() => {
    return subscribeCollabLayoutFrame((frame) => {
      if (frame.conversationId !== conversationIdRef.current) return;
      /* layout 为 null = 那边把协同布局清空了（退回纯聊天）。**不能当成"这帧没内容"丢掉** ——
         丢了的话本端会一直挂着一个已经不存在的工作区。collabLayoutFromConversationMeta 对
         null 归一化出来正是 EMPTY_COLLAB_LAYOUT，如实应用即可。 */
      const next = collabLayoutFromConversationMeta(frame.layout, frame.seq);
      const prev = collabLayoutRef.current;
      if (next.seq < prev.seq) return;
      collabLayoutRef.current = next;
      if (!collabLayoutEqual(prev, next)) setCollabLayout(next);
      /* 帧到了就等于"这个会话的协同状态已知"，跟 hydrate 同权 —— 否则乐观展开那条链会一直
         停在"还没加载"，对账 effect 也就永远不会去纠正猜错的情况。 */
      setCollabLayoutHydrated(true);
    });
  }, []);
  /** 服务端数据侧是否有协同内容；以及叠加本地「浏览器标签分屏」入口后的有效布局。 */
  const serverCollabAvailable = useMemo(() => collabLayoutActive(collabLayout), [collabLayout]);
  serverCollabAvailableRef.current = serverCollabAvailable;
  const effectiveCollabLayout = useMemo(
    () => resolveEffectiveCollabLayout(collabLayout, localCobrowserOpen),
    [collabLayout, localCobrowserOpen],
  );
  const collabAvailable = serverCollabAvailable || localCobrowserOpen;
  /**
   * 协同抽屉此刻是不是收着 —— **纯本地视图状态**：不回写 /cowriter_layout、不动会话里的
   * 协同数据，桌面端毫无感知。收起时 header 上留一个入口，点一下展开。
   *
   * **默认全关**：有协同数据不等于自动展开，只让右上角胶囊张开提示"这里有东西"。于是 SSE
   * 首次把协同数据推进来时页面不会自己跳成分屏 —— 那个行为在桌面端一边编辑时会反复把手机
   * 这边的聊天挤走。**例外是本地记录说上次是展开的**，那就一进来直接展开到记下的那一档
   * （初值就从 prefs 同步读，见 utils/collabSheetPrefs）。
   */
  const [collabDismissed, setCollabDismissed] = useState(
    () => !readCollabSheetPref(conversationId)?.opened,
  );
  /**
   * 【乐观展开】本地记录说这个会话上次开着抽屉 —— 在协同数据到达之前就先按展开布局。
   *
   * 解决的是"回到对话要经历三段式"：加载中(全屏无入口) → 数据到了(有入口但还是全屏) →
   * 才出 sheet。根子在于"按记忆恢复"若挂在 collabAvailable 上，那是**异步**的；而 prefs
   * 是同步可读的内存镜像（模块 import 时就预热），conversationId 一定就能查。
   * 所以布局决策提前到 prefs：第一帧就是展开态，数据到了再校验。
   *
   * 数据到达后若发现这个会话其实已经没有协同内容了，由下面那条对账 effect 撤销。
   */
  const [collabOptimisticOpen, setCollabOptimisticOpen] = useState(
    () => !!readCollabSheetPref(conversationId)?.opened,
  );
  /**
   * 【按记忆恢复的那次挂载不要入场动画】sheet 直接出现在目标档，不从屏底升起。
   *
   * 理由：这不是"有新东西出现"，而是"你上次就把它开在这儿" —— 升起动画在这里是多余的
   * 一段等待。用户主动点入口开（openCollabWorkspace）那条路仍有动画，而且是特意设计的
   * "从全屏收下来"的倒放，两者不冲突（下面 animationConfigs 里 placing/settling 优先级更高）。
   *
   * 做法只能是 `animationConfigs={{duration:0}}`：**animateOnMount={false} 在 v5.2.8 是坏的**
   * —— isAnimatedOnMount 初值 `!animateOnMount || index === -1`，传 false 时它一上来就是 true，
   * 于是那条唯一会调 setToPosition 的分支被整个跳过，sheet 永远停在 INITIAL_POSITION（屏外）。
   * 而 mount 分支确实消费这个 prop：`animateToPosition(pos, MOUNT, undefined, animationConfigs)`，
   * 且 animateToPosition 内部 `configs || _providedAnimationConfigs` 会兜到 prop 上。
   *
   * **但这个 prop 是"所有动画的默认配置"，不是只在 mount 用**（就是上面那句 fallback）。
   * 一直传 duration:0 的话，之后用户拖拽松手的回弹 snap 也会变成瞬时 —— 所以它是 state，
   * 落位后立刻收回（见下面 onChange 与兜底 effect）。
   */
  const [collabSheetInstantMount, setCollabSheetInstantMount] = useState(
    () => !!readCollabSheetPref(conversationId)?.opened,
  );
  /** 展开时落在哪个高度（0..1 百分比，null = 用默认 mid）。存百分比而不是下标，见 collabSheetPrefs。 */
  const [collabOpenPosition, setCollabOpenPosition] = useState<number | null>(
    () => readCollabSheetPref(conversationId)?.position ?? null,
  );
  /**
   * 展开时 sheet 落在哪一档（gorhom 的 index prop）。由百分比 + 当前档位表**推导**出来，
   * 不是另一份 state —— 少一处要同步的东西。
   *
   * 首帧 collabHostHeight 还是 0、三档退化成 [peek, peek+1, peek+2]，但 collabDetentPosition
   * 是**归一化**的（除以 max-peek），所以百分比→下标的映射在退化档位表下依然正确，
   * 不必等量完布局。
   *
   * **不要拿它去跟用户拖拽同步**：它一变就是给 gorhom 下一次 snap 指令。用户自己拖出来的
   * 档位记在 collabSheetIndex 里，两者分工不同。
   */
  const collabOpenIndex = useMemo(
    () =>
      collabOpenPosition == null
        ? COLLAB_SHEET_HALF_INDEX
        : nearestCollabDetent(collabSheetSnapHeights, collabOpenPosition),
    [collabOpenPosition, collabSheetSnapHeights],
  );
  /**
   * 「按此刻所知，这个会话该不该有协同 UI」。数据说有 → 有；数据还没到但本地记录说上次开着
   * → 也按有算。header 胶囊与布局分叉都看它，两者因此在同一帧一起立起来，不会再出现
   * 「入口先冒出来、sheet 半秒后才跟上」。
   */
  const collabPresumedAvailable = collabAvailable || collabOptimisticOpen;
  /** 竖屏沿用手机端偏好；横屏只要有协同内容就恒定展开，且不改写该偏好。 */
  const collabActive = collabWorkspaceActive(
    collabPresumedAvailable,
    collabDismissed,
    collabSideBySide,
  );
  const { presentation: collabPresentation, gesture: collabColumnGesture,
    setHostWidth: setCollabHostWidth, onContentLayout: onCollabContentLayout,
  } = useCollabColumns(collabActive && collabSideBySide, Platform.OS === 'ios');
  const collabLeftShellStyle = useAnimatedStyle(() => ({
    width: collabPresentation.value.enabled ? collabPresentation.value.live : '100%',
  }));
  // The legacy gradient rasterizes on React layout. Starting at zero width
  // leaves its bitmap empty when subsequent widths arrive only on the UI thread.
  const collabLeftHeaderStyle = useAnimatedStyle(() => ({
    width: collabPresentation.value.enabled && collabPresentation.value.live > 0
      ? collabPresentation.value.live : '100%',
  }));
  const collabRightShellStyle = useAnimatedStyle(() => ({
    left: collabPresentation.value.enabled ? collabPresentation.value.live : 0,
  }));
  const collabComposerShellStyle = useAnimatedStyle(() => ({
    marginLeft: collabPresentation.value.enabled ? collabPresentation.value.live : 0,
  }));
  const collabTitleWidthStyle = useAnimatedStyle(() => collabPresentation.value.enabled
    ? { width: collabPresentation.value.live - HEADER_CIRCLE_BTN_SIZE - 16 } : { width: 'auto' });
  const collabHandlePositionStyle = useAnimatedStyle(() => ({
    left: collabPresentation.value.live - DIVIDER_TOGGLE_W / 2,
  }));
  const collabLeftContentStyle = useAnimatedStyle(() => {
    const s = collabPresentation.value;
    return { width: s.enabled ? s.left : '100%', transform: [
      { translateX: s.enabled ? (s.live - s.left) / 2 : 0 },
      { scaleX: s.enabled && s.left > 0 ? s.live / s.left : 1 },
    ] };
  });
  const collabRightContentStyle = useAnimatedStyle(() => {
    const s = collabPresentation.value;
    const live = s.host - s.live;
    return { width: s.enabled ? s.right : '100%', transform: [
      { translateX: s.enabled ? (s.right - live) / 2 : 0 },
      { scaleX: s.enabled && s.right > 0 ? live / s.right : 1 },
    ] };
  });
  const collabBlurProps = useAnimatedProps(() => ({
    blurVisible: collabPresentation.value.enabled && collabPresentation.value.defer &&
      collabPresentation.value.phase !== 'idle',
  }));
  useReportSidebarHandleHidden(
    mainPane && Platform.OS === 'ios' && Platform.isPad && collabActive && collabSideBySide,
  );
  useLayoutEffect(() => {
    const directionChanged = collabLastDirection.current !== collabSideBySide;
    collabLastDirection.current = collabSideBySide;
    if (directionChanged) {
      collabAwaitingHandleGesture.value = collabActive;
      collabDismissCommitted.value = false;
    }
    /* 横屏可能先于协同数据 hydrate：collabActive 之后才变 true，也要在上屏前清掉
       竖屏关闭态留下的溶解进度。转回竖屏则按未被横屏改写的偏好恢复。 */
    if (collabSideBySide && collabActive) {
      collabDismissProgress.value = 0;
    } else if (directionChanged && !collabSideBySide) {
      collabDismissProgress.value = collabDismissed ? 1 : 0;
    }
  }, [
    collabActive,
    collabDismissed,
    collabSideBySide,
    collabAwaitingHandleGesture,
    collabDismissCommitted,
    collabDismissProgress,
  ]);
  /** 乐观展开了、但协同数据还没到：工作区先摆一个 loading，别拿两个占位 tab 冒充内容。 */
  const collabWorkspacePending = collabActive && !collabAvailable;
  /** 挂载那一次：乐观展开时把档位 state 也对齐到目标档 —— 否则首帧聊天区仍按 mid 的高度算，
   *  而 sheet 已经瞬时落在 max，底下会露出一条没有内容的 sheet 面。用 layout effect 是为了
   *  赶在上屏之前改掉。onAnimate 随后也会报同一个值，重复设置是幂等的。 */
  const collabMountAlignedRef = useRef(false);
  useLayoutEffect(() => {
    if (collabMountAlignedRef.current) return;
    collabMountAlignedRef.current = true;
    if (collabOptimisticOpen) setCollabSheetIndex(collabOpenIndex);
  }, [collabOptimisticOpen, collabOpenIndex]);
  const prevCollabConvIdRef = useRef(conversationId);
  /**
   * 换会话：**用 useLayoutEffect**，在这一帧提交后、上屏前就把协同布局定死。
   * 用 useEffect 的话会先画出一帧旧布局（上一个会话展开着、新会话该收起，或反过来），
   * 正是用户看到的那种中间态。prefs 是同步读的，所以这里能一次性把结论算完。
   */
  useLayoutEffect(() => {
    const prev = prevCollabConvIdRef.current;
    prevCollabConvIdRef.current = conversationId;
    /* 「空 → 有 id」是本次发送刚把会话建出来，不是换会话：这一轮 run 里已经到达的布局帧要留着。 */
    if (prev === conversationId || !prev) return;
    /* 切走之前把上一个会话的偏好落定，别留在防抖窗口里被下一个会话的写覆盖掉。 */
    flushCollabSheetPrefs();
    collabLayoutRef.current = EMPTY_COLLAB_LAYOUT;
    setCollabLayout(EMPTY_COLLAB_LAYOUT);
    setCollabLayoutHydrated(false);
    setLocalCobrowserOpen(false);
    setCollabFocusRequest(null);
    setCobrowserRetainedOwner(null);
    setCobrowserChromeState({ ownerKey: '', chrome: null });
    /* 新会话的开合程度**当场**按它自己的本地记录定，不再等数据：
       没记录 / 记的是关着 → 全关（普通聊天页 + 入口胶囊）；记的是开着 → 展开到记下的那一档。 */
    const pref = readCollabSheetPref(conversationId);
    const open = !!pref?.opened;
    setCollabOptimisticOpen(open);
    setCollabSheetInstantMount(open);
    setCollabOpenPosition(pref?.position ?? null);
    setCollabDismissed(!open);
    collabPrefRef.current.position = pref?.position ?? 0;
    if (open) setCollabSheetIndex(nearestCollabDetent(collabSheetSnapHeights, pref!.position));
    /* 进度是溶解动画的量，同时驱动胶囊宽度：展开态 0（胶囊收成一格），收起态 1（张开两格）。 */
    collabDismissProgress.value = open ? 0 : 1;
    collabDismissCommitted.value = false;
  }, [conversationId, collabSheetSnapHeights, collabDismissProgress, collabDismissCommitted]);
  /* 组件卸载（退出对话）时把最后一次改动落盘。 */
  useEffect(() => () => flushCollabSheetPrefs(), []);
  /**
   * 「瞬时挂载」配置的兜底回收。正常由 onChange 收回（sheet 一落位就发），这里只防
   * onChange 因故没来 —— 万一收不回去，用户之后每一次拖拽松手都会变成没有回弹的瞬移，
   * 那是个不容易联想到源头的怪 bug，值得多这一道保险。
   */
  useEffect(() => {
    if (!collabSheetInstantMount) return;
    const t = setTimeout(() => setCollabSheetInstantMount(false), 400);
    return () => clearTimeout(t);
  }, [collabSheetInstantMount]);
  /**
   * prefs 预热没赶上首帧时的兜底（模块 import 就排队了，正常轮不到这条）。读到再补一次决策。
   */
  const collabPrefsAppliedRef = useRef(collabSheetPrefsReady());
  useEffect(() => {
    if (collabPrefsAppliedRef.current) return;
    let cancelled = false;
    void ensureCollabSheetPrefs().then(() => {
      if (cancelled || collabPrefsAppliedRef.current) return;
      collabPrefsAppliedRef.current = true;
      const pref = readCollabSheetPref(conversationId);
      if (!pref?.opened) return;
      setCollabOptimisticOpen(true);
      setCollabSheetInstantMount(true);
      setCollabOpenPosition(pref.position);
      collabPrefRef.current.position = pref.position;
      collabDismissProgress.value = 0;
      setCollabDismissedSettled(false);
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId, collabDismissProgress, setCollabDismissedSettled]);
  /**
   * 对账：数据到了，但这个会话**其实已经没有协同内容**（桌面端关完了 / 换了会话性质）。
   * 撤销乐观展开，并把本地记录改成收起 —— 否则每次进来都会先错误地展开一下。
   *
   * 直接切而不做收起动画：这是"我们猜错了"的纠正，越快越好；拖一段动画反而像是内容被抽走。
   */
  useEffect(() => {
    if (!collabLayoutHydrated || !collabOptimisticOpen || collabAvailable) return;
    setCollabOptimisticOpen(false);
    setCollabDismissed(true);
    setCollabOpenPosition(null);
    collabDismissProgress.value = 1;
    saveCollabSheetPref(conversationId, { opened: false, position: 0 });
  }, [
    collabLayoutHydrated,
    collabOptimisticOpen,
    collabAvailable,
    conversationId,
    collabDismissProgress,
  ]);
  /**
   * 【键盘弹起时 sheet 跟着 composer 上移同样的距离】
   *
   * 为什么不用 gorhom 自己那套：`keyboardBehavior='interactive'` 的实现是
   * `Math.max(0, highestDetentPosition - keyboardHeightInContainer)` —— 不管当前停在哪档，
   * 键盘一弹就**先跳到最高档**再减键盘高。停在 peek 时那是整屏的窜动，根本不是"跟着 composer
   * 平移"。而且它的键盘量来自自己的 keyboardWillShow + 用 easing/duration 重建的 timing，
   * 跟 composer 那侧 react-native-keyboard-controller 的逐帧 frame 不是同一个源 ——
   * 就算距离对了，曲线也对不齐，中途必然错位。
   *
   * 所以：**把键盘从 gorhom 手里拿走**（keyboardBehavior 改 'extend'：源码里 extend 只影响
   * BottomSheetContent 的高度计算，getEvaluatedPosition 里没有它的分支 = 位置不受键盘影响），
   * 位移改由这里统一驱动，跟 composer 共用同一个 kbAnimHeight。同源 = 逐帧同步。
   *
   * 钳制：最多上移到 sheet 顶沿贴住 header 下沿（= 容器顶，gorhom 那句 `Math.max(0, ...)`
   * 也是这个意思）。不钳的话最高档 + 全键盘会把把手推到屏幕外、拖都拖不着。
   * peek / mid 这些常用档位留白足够，实际就是完整跟随。
   */
  const effectiveComposerFocused = composerFocused || Boolean(userMessageEdit);
  const activeCobrowserInputFocus =
    collabActive && cobrowserInputFocusState.ownerKey === collabWorkspaceOwnerKey
      ? cobrowserInputFocusState
      : null;
  const isCobrowserAddressEditingNow = Boolean(activeCobrowserInputFocus?.addressEditing);
  const cobrowserChatHidden = resolveCobrowserShouldHideChat({
    collabActive,
    isCobrowserMode: true,
    addressEditing: isCobrowserAddressEditingNow,
    webInputFocused: Boolean(activeCobrowserInputFocus?.webInputFocused),
    webInputKeyboardDismissed: Boolean(activeCobrowserInputFocus?.webInputKeyboardDismissed),
    crossOriginIframeActive: Boolean(activeCobrowserInputFocus?.crossOriginIframe),
    keyboardVisible: cobrowserKeyboardVisible,
    // 地址栏编辑为主动进入的顶层焦点态：绝不被过期的 composerFocused / userMessageEdit 反压，
    // 防止聊天抽屉与 composer 视觉 opacity=0 却保持 pointerEvents='auto' 拦死地址栏右侧取消 × 按钮。
    composerFocused: isCobrowserAddressEditingNow ? false : effectiveComposerFocused,
  });
  /** 仅由网页内输入框 / 跨域 iframe 触发的隐藏态（走原有 180ms 平滑淡隐）；
   *  地址栏编辑态则由 `cobrowserEditProgressSV`（useSearchKeyboardTransition）逐帧绑定真实 OS 键盘进度，
   *  与编辑输入框胶囊和抽屉隐藏/恢复严格同帧，彻底消除固定 180ms 与键盘脱节的跳变。 */
  const cobrowserWebOnlyHidden = resolveCobrowserShouldHideChat({
    collabActive,
    isCobrowserMode: true,
    addressEditing: false,
    webInputFocused: Boolean(activeCobrowserInputFocus?.webInputFocused),
    webInputKeyboardDismissed: Boolean(activeCobrowserInputFocus?.webInputKeyboardDismissed),
    crossOriginIframeActive: Boolean(activeCobrowserInputFocus?.crossOriginIframe),
    keyboardVisible: cobrowserKeyboardVisible,
    composerFocused: effectiveComposerFocused,
  });
  const cobrowserWebHideSV = useSharedValue(cobrowserWebOnlyHidden ? 1 : 0);
  const cobrowserEditProgressSV = useSharedValue(0);
  useEffect(() => {
    cobrowserWebHideSV.value = withTiming(cobrowserWebOnlyHidden ? 1 : 0, { duration: 180 });
  }, [cobrowserWebOnlyHidden, cobrowserWebHideSV]);
  useEffect(() => {
    if (!collabActive) {
      cobrowserEditProgressSV.value = 0;
    }
  }, [collabActive, collabWorkspaceOwnerKey, cobrowserEditProgressSV]);
  const cobrowserChatHiddenSV = useDerivedValue(() => {
    if (!collabActive) return 0;
    const editHide =
      effectiveComposerFocused && !isCobrowserAddressEditingNow
        ? 0
        : cobrowserEditProgressSV.value;
    return Math.max(cobrowserWebHideSV.value, editHide);
  }, [collabActive, effectiveComposerFocused, isCobrowserAddressEditingNow]);
  const cobrowserChatHideStyle = useAnimatedStyle(() => ({
    opacity: 1 - cobrowserChatHiddenSV.value,
    transform: [{ translateY: collabSideBySide ? 0 : cobrowserChatHiddenSV.value * 36 }],
  }));
  const cobrowserSideBySideChromeHideStyle = useAnimatedStyle(() => ({
    opacity: 1 - cobrowserChatHiddenSV.value,
  }));

  const collabSheetKbShift = useDerivedValue(() => {
    if (collabSideBySide || cobrowserChatHidden || cobrowserChatHiddenSV.value > 0.01) return 0;
    const kb = Math.max(0, -kbAnimHeight.value); // kbAnimHeight 是负数偏移语义
    const room = Math.max(0, collabSheetPosition.value - headerHeight);
    return Math.min(kb, room);
  });
  /** sheet 平移后的**视觉**顶沿。走马灯指示器 / 工作区底部渐变跟的是看得见的那条边。
   *  档位判定（顶部淡出带、回底热区、过顶溶解）一律仍用未平移的 collabSheetPosition ——
   *  键盘只是把 sheet 整体挪了一下，它停在哪一档没变。
   *  浏览器输入态隐藏底部抽屉时，随 cobrowserChatHiddenSV 连续插值至键盘顶沿，消除 0.5 阶跃跳变。 */
  const collabSheetVisualTopY = useDerivedValue(() => {
    if (collabSideBySide) {
      return collabHostHeight + kbAnimHeight.value - bottomInset;
    }
    const baseY = collabSheetPosition.value - collabSheetKbShift.value;
    if (cobrowserChatHiddenSV.value > 0.001 && collabHostHeight > 0) {
      const kbTopY = Math.max(headerHeight, collabHostHeight + kbAnimHeight.value);
      return baseY + (kbTopY - baseY) * cobrowserChatHiddenSV.value;
    }
    return baseY;
  });
  /** sheet 整体跟随键盘的位移。挂在 BottomSheet 外面一层，gorhom 内部坐标系不受影响 ——
   *  拖拽用的是手势位移增量，常量父级 transform 不会让它算错。 */
  const collabSheetKbStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -collabSheetKbShift.value }],
  }));
  const collabColumnContentStyle = useAnimatedStyle(() => ({
    height: collabSideBySide
      ? Math.max(1, collabSheetContainerHeight + kbAnimHeight.value)
      : collabSheetChatHeight || undefined,
    marginTop: collabSideBySide ? 0 : -COLLAB_SHEET_HANDLE_H,
    borderTopLeftRadius: collabSideBySide ? 0 : 32,
    borderTopRightRadius: collabSideBySide ? 0 : 32,
  }));
  const cobrowserActiveForKeyboardLayout =
    effectiveCollabLayout.activeMode === 'cobrowser' ||
    cobrowserChatHidden ||
    (Boolean(collabWorkspaceOwnerKey) &&
      cobrowserChromeState.ownerKey === collabWorkspaceOwnerKey &&
      Boolean(cobrowserChromeState.chrome));
  const collabWorkspaceKeyboardStyle = useAnimatedStyle(() => ({
    bottom:
      collabSideBySide && !cobrowserActiveForKeyboardLayout
        ? Math.max(0, -kbAnimHeight.value)
        : 0,
  }), [collabSideBySide, cobrowserActiveForKeyboardLayout]);
  /** 协同模式下装聊天消息区的 sheet，留在这里供程序化展开 / 折叠。 */
  const collabSheetRef = useRef<BottomSheet>(null);
  /** 仅用于浏览器地址编辑降 sheet 的幂等在途保护：同一过渡中连续点击不重复 snap，落位/中断/切会话/卸载即恢复，不影响其他调用方。 */
  const cobrowserEditingSnapGuardRef = useRef(createSheetSnapInFlightGuard());
  /** 仅用于 CoBrowser WebView 视口的停稳位置状态机：拖拽与吸附弹簧期间冻结，落位停稳后一次同步，抽屉/渐变/胶囊继续逐帧实时动画。 */
  const collabSettledDetentIndexRef = useRef(collabOpenIndex);
  const collabSheetRestWatchingSV = useSharedValue(false);
  const collabSheetGeometryRef = useRef({
    collabSideBySide,
    collabHostHeight,
    headerHeight,
    bottomInset,
    collabSheetSnapHeights,
    collabReopenPhase,
  });
  collabSheetGeometryRef.current = {
    collabSideBySide,
    collabHostHeight,
    headerHeight,
    bottomInset,
    collabSheetSnapHeights,
    collabReopenPhase,
  };
  const [cobrowserSettledSheetTopY, setCobrowserSettledSheetTopY] = useState<number | undefined>(
    () =>
      collabActive
        ? computeExpectedSheetVisualTopY({
            collabSideBySide,
            collabHostHeight,
            headerHeight,
            bottomInset,
            snapHeights: collabSheetSnapHeights,
            detentIndex: collabSideBySide ? COLLAB_SHEET_MAX_INDEX : collabOpenIndex,
            kbAnimHeight: 0,
          })
        : undefined,
  );
  const cobrowserSheetSettleRef = useRef<CobrowserSheetSettleController | null>(null);
  if (!cobrowserSheetSettleRef.current) {
    cobrowserSheetSettleRef.current = createCobrowserSheetSettleController({
      onCommit: (nextTopY) => {
        // 若无 onChange 停稳（例如停死另一档位像素），且实时位置恰好落在某档位，同步修正档位索引，
        // 避免后续真正容器尺寸变更时仍沿用过期档位；若停在非档位（如 finalize 取消），绝不误改档位或跳回。
        const g = collabSheetGeometryRef.current;
        if (!g.collabSideBySide && g.collabHostHeight > 0 && g.collabSheetSnapHeights.length > 0) {
          const rawPos = collabSheetPosition.value;
          if (Number.isFinite(rawPos) && rawPos < COLLAB_SHEET_POSITION_UNSET / 2) {
            const matchedIdx = g.collabSheetSnapHeights.findIndex((h) => {
              const detentTopY = Math.max(g.headerHeight, g.collabHostHeight - h);
              return Math.abs(rawPos - detentTopY) <= 2;
            });
            if (matchedIdx >= 0) {
              collabSettledDetentIndexRef.current = matchedIdx;
            }
          }
        }
        setCobrowserSettledSheetTopY((prev) => (prev === nextTopY ? prev : nextTopY));
      },
      onRestWatchChange: (watching) => {
        collabSheetRestWatchingSV.value = watching;
      },
      readLiveVisualTopY: () => {
        const g = collabSheetGeometryRef.current;
        if (!g.collabSideBySide) {
          const rawPos = collabSheetPosition.value;
          if (Number.isFinite(rawPos) && rawPos < COLLAB_SHEET_POSITION_UNSET / 2) {
            const safeHeader = Number.isFinite(g.headerHeight) ? Math.max(0, g.headerHeight) : 0;
            return Math.max(safeHeader, rawPos);
          }
        }
        return computeExpectedSheetVisualTopY({
          collabSideBySide: g.collabSideBySide,
          collabHostHeight: g.collabHostHeight,
          headerHeight: g.headerHeight,
          bottomInset: g.bottomInset,
          snapHeights: g.collabSheetSnapHeights,
          detentIndex: collabSettledDetentIndexRef.current,
          kbAnimHeight: 0,
        });
      },
    });
  }
  useEffect(() => {
    return () => {
      cobrowserSheetSettleRef.current?.dispose();
    };
  }, []);
  const prevCollabSettleEnvRef = useRef({
    convId: conversationId,
    active: collabActive,
    sideBySide: collabSideBySide,
    hostH: collabHostHeight,
    headerH: headerHeight,
    bottomI: bottomInset,
  });
  useLayoutEffect(() => {
    const controller = cobrowserSheetSettleRef.current;
    if (!controller) return;
    const prev = prevCollabSettleEnvRef.current;
    const convChanged = prev.convId !== conversationId;
    const activeChanged = prev.active !== collabActive;
    const sideBySideChanged = prev.sideBySide !== collabSideBySide;
    const layoutChanged =
      sideBySideChanged ||
      prev.hostH !== collabHostHeight ||
      prev.headerH !== headerHeight ||
      prev.bottomI !== bottomInset;
    prevCollabSettleEnvRef.current = {
      convId: conversationId,
      active: collabActive,
      sideBySide: collabSideBySide,
      hostH: collabHostHeight,
      headerH: headerHeight,
      bottomI: bottomInset,
    };

    if (!collabActive) {
      collabSettledDetentIndexRef.current = collabOpenIndex;
      if (activeChanged || convChanged) {
        controller.onReset(undefined);
      }
      return;
    }

    if (convChanged || activeChanged) {
      collabSettledDetentIndexRef.current = collabSideBySide
        ? COLLAB_SHEET_MAX_INDEX
        : collabOpenIndex;
      const nextTopY = computeExpectedSheetVisualTopY({
        collabSideBySide,
        collabHostHeight,
        headerHeight,
        bottomInset,
        snapHeights: collabSheetSnapHeights,
        detentIndex: collabSettledDetentIndexRef.current,
        kbAnimHeight: 0,
      });
      controller.onReset(nextTopY);
      return;
    }

    if (sideBySideChanged) {
      collabSettledDetentIndexRef.current = collabSideBySide
        ? COLLAB_SHEET_MAX_INDEX
        : collabOpenIndex;
    }
    if (!layoutChanged && controller.getState().settledTopY !== undefined) {
      // 宿主尺寸/方向未变且已停稳时，严禁用旧档位索引反算并覆盖实际停稳位置（如 finalize 取消停在 530）
      return;
    }
    const nextTopY = computeExpectedSheetVisualTopY({
      collabSideBySide,
      collabHostHeight,
      headerHeight,
      bottomInset,
      snapHeights: collabSheetSnapHeights,
      detentIndex: collabSettledDetentIndexRef.current,
      kbAnimHeight: 0,
    });
    controller.syncInitialOrLayout(nextTopY, { force: layoutChanged });
  }, [
    conversationId,
    collabActive,
    collabSideBySide,
    collabHostHeight,
    headerHeight,
    bottomInset,
    collabSheetSnapHeights,
    collabOpenIndex,
  ]);

  const handleCobrowserSheetDragStart = useCallback(() => {
    cobrowserSheetSettleRef.current?.onDragStart();
  }, []);
  const handleCobrowserSheetDismissCommit = useCallback(() => {
    cobrowserSheetSettleRef.current?.onDragDismissCommit();
  }, []);
  const handleCobrowserSheetDragEnd = useCallback((releaseTopY: number) => {
    cobrowserSheetSettleRef.current?.onDragEnd(releaseTopY);
  }, []);
  const handleCobrowserSheetLiveSample = useCallback((liveTopY: number) => {
    cobrowserSheetSettleRef.current?.onLivePositionSample(liveTopY);
  }, []);
  // 仅在松手后无 onAnimate（回弹同档或停死某档像素）期间短暂观察未受键盘偏移的抽屉顶沿是否已静止，其余全程零 JS 桥接。
  // 注意：软键盘升降（地址栏编辑 / 网页输入框 / 聊天输入框）不改变 CoBrowser WebView 停稳视口高度，
  // 避免弹/收键盘引起网页 resize / 3D Canvas / Flex 居中重排闪烁。
  useAnimatedReaction(
    () => {
      if (!collabSheetRestWatchingSV.value) return -1;
      const rawPos = collabSheetPosition.value;
      if (!Number.isFinite(rawPos) || rawPos >= COLLAB_SHEET_POSITION_UNSET / 2) return -1;
      return Math.max(headerHeight, rawPos);
    },
    (y, prevY) => {
      if (collabSheetRestWatchingSV.value && y >= 0 && y !== prevY) {
        runOnJS(handleCobrowserSheetLiveSample)(y);
      }
    },
    [handleCobrowserSheetLiveSample, headerHeight],
  );

  useEffect(() => {
    const guard = cobrowserEditingSnapGuardRef.current;
    guard.settle();
    return () => {
      guard.settle();
    };
  }, [collabActive, collabSideBySide, conversationId]);
  /** 竖屏编辑浏览器网址时若底部聊天 sheet 处于中高档，复用既有 sheet 档位机制收至 peek 以腾出真实输入空间。 */
  const handleRequestCobrowserEditingSpace = useCallback(() => {
    if (!collabActive || collabSideBySide || collabSheetIndex <= 0) return;
    cobrowserEditingSnapGuardRef.current.tryStart(() => {
      collabSheetRef.current?.snapToIndex(0);
    });
  }, [collabActive, collabSideBySide, collabSheetIndex]);
  useEffect(() => {
    if (!collabActive || !collabAwaitingHandleGesture.value || collabHostHeight <= 0) return;
    // Gorhom normalizes detents on the UI thread. Its index effect can run
    // against the previous orientation's detents; reapply after layout commits.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        collabSheetRef.current?.snapToIndex(
          collabSideBySide ? COLLAB_SHEET_MAX_INDEX : collabOpenIndex,
          COLLAB_SHEET_INSTANT_ANIM,
        );
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [collabActive, collabSideBySide, collabHostHeight, collabOpenIndex, collabAwaitingHandleGesture]);
  /** sheet 停在最低档（peek）时顶沿的 y = 指示器能落到的最低处。首帧还没量到高度时退化成
   *  header 下沿，onLayout 一到就回到真实值。 */
  const collabSheetLowestTopY = Math.max(headerHeight, collabHostHeight - collabSheetPeekHeight);
  /**
   * 【协同布局的「溶解」进度】0 = 正常，1 = 已经化干净（此刻才真正切状态）。
   *
   * 关掉不是一次瞬切，而是一段**跟手的连续过渡**：从最高档继续往上拖，过顶量除以
   * COLLAB_SHEET_DISMISS_TRAVEL 就是进度 —— 拖到哪化到哪，往回拖就原样化回去。
   *
   * **手指按着的时候永远不切状态**（哪怕进度已经到 1）：切不切只在松手那一刻判一次，见下面
   * useCollabSheetGestureHandlers。所以取消权全程在用户手里 —— 化了一半后悔了，拖回去即可。
   * 松手不够 COMMIT 就交回 gorhom 那条回弹弹簧，进度跟着位置连续退回 0（不用我们再写一遍
   * 回弹动画）；够了就补完剩下那截再切 collabDismissed，接缝落在「已经化干净」那一帧上。
   *
   * 全程只有这一个量（collabDismissProgress，声明在上面换会话复位那段旁边）：sheet 的
   * 面/把手/顶部淡出带一起淡出，工作区内容淡出并微微后退，底色顺势插值成聊天页画布色 ——
   * 化完的那一帧就已经长得跟普通聊天页一样了。
   */
  /* gorhom 没有「拖拽结束」回调，档位类回调（onAnimate/onChange）又只报 snap 到哪一档、
     看不见过冲量；所以直接盯 animatedPosition，在 UI 线程上逐帧算进度。 */
  useAnimatedReaction(
    () => collabSheetPosition.value,
    (y) => {
      if (collabSideBySide || !collabActive || collabSheetHighestTopY < 0) return;
      if (collabAwaitingHandleGesture.value) return;
      /* 松手已判定关闭：进度交给补完动画，别再被位置带跑。 */
      if (collabDismissCommitted.value) return;
      /* 键盘弹起时 interactive 会把 sheet 抬到「最高档 - 键盘高」，那不是用户在拖。
         用键盘的动画量而不是 React 那份 state：后者在 Android 上落后一两帧，够误判一次。 */
      if (kbAnimHeight.value !== 0) {
        collabDismissProgress.value = 0;
        return;
      }
      const over = collabSheetHighestTopY - y;
      /* 只更新进度，**不切状态** —— 切与不切归松手那一刻判。 */
      collabDismissProgress.value = Math.min(1, Math.max(0, over / COLLAB_SHEET_DISMISS_TRAVEL));
    },
    [collabActive, collabSideBySide, collabSheetHighestTopY],
  );
  /**
   * sheet 手势：只截「松手」这一下，其余原样交回 gorhom 默认实现。
   *
   * 为什么走 gestureEventsHandlersHook 这个扩展点：v5.2.8 没有拖拽结束回调；onAnimate 又在
   * 「回弹到同一档」时直接 return（handleOnAnimate 里 `targetIndex === currentIndex` 就不发），
   * 而过顶松手恰好就是回到原档这一路 —— 拿不到信号。这个 hook 是官方导出的口子
   * （useGestureEventsHandlersDefault 也从包入口导出），provider 直接调用它取四个 handler。
   */
  const useCollabSheetGestureHandlers: GestureEventsHandlersHookType = () => {
    const defaults = useGestureEventsHandlersDefault();
    return useMemo(
      () => ({
        ...defaults,
        handleOnStart: (source, payload) => {
          'worklet';
          collabAwaitingHandleGesture.value = false;
          collabSheetRestWatchingSV.value = false;
          runOnJS(handleCobrowserSheetDragStart)();
          defaults.handleOnStart(source, payload);
        },
        handleOnEnd: (source, payload) => {
          'worklet';
          if (
            !collabDismissCommitted.value &&
            collabDismissProgress.value >= COLLAB_SHEET_DISMISS_COMMIT
          ) {
            collabDismissCommitted.value = true;
            collabSheetRestWatchingSV.value = false;
            runOnJS(handleCobrowserSheetDismissCommit)();
            /* 补完剩下那截再切状态。这里**不**交回默认处理 —— sheet 不必回弹，
               它下一刻就要卸载了，让它停在手指松开的位置上化完即可。 */
            collabDismissProgress.value = withTiming(1, { duration: 140 }, (finished) => {
              'worklet';
              if (finished) runOnJS(setCollabDismissedSettled)(true);
            });
            return;
          }
          /* 不够 COMMIT：交回默认 —— 它会把 sheet 弹回档位，进度随位置连续退回 0。 */
          defaults.handleOnEnd(source, payload);
          const endPos = collabSheetPosition.value;
          const releaseTopY =
            Number.isFinite(endPos) && endPos < COLLAB_SHEET_POSITION_UNSET / 2
              ? Math.max(headerHeight, endPos)
              : collabSheetVisualTopY.value;
          runOnJS(handleCobrowserSheetDragEnd)(releaseTopY);
        },
        handleOnFinalize: (source, payload) => {
          'worklet';
          defaults.handleOnFinalize(source, payload);
          const finPos = collabSheetPosition.value;
          const releaseTopY =
            Number.isFinite(finPos) && finPos < COLLAB_SHEET_POSITION_UNSET / 2
              ? Math.max(headerHeight, finPos)
              : collabSheetVisualTopY.value;
          runOnJS(handleCobrowserSheetDragEnd)(releaseTopY);
        },
      }),
      /* setCollabDismissedSettled 是 useCallback([])，恒定；linter 认不出 worklet 闭包里的
         引用，列进来反被判成多余依赖，故不列。 */
      [defaults],
    );
  };
  const activeCobrowserChrome =
    collabActive &&
    Boolean(collabWorkspaceOwnerKey) &&
    cobrowserChromeState.ownerKey === collabWorkspaceOwnerKey
      ? cobrowserChromeState.chrome
      : null;
  const workspaceHeaderBaseHex = activeCobrowserChrome?.hex ?? colors.drawerBackground;
  /** 工作区画布：底色从抽屉色（或当前相容网页顶色）插值到聊天页画布色，化完时已经是普通聊天页那块底。 */
  const collabWorkspaceCanvasStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(
      collabDismissProgress.value,
      [0, 1],
      [workspaceHeaderBaseHex, colors.chatScreenBackground],
    ),
  }));
  /** 顶栏底色的抽屉色那一层：跟工作区画布同一条曲线淡出，别在状态翻转时硬切。 */
  const collabHeaderBaseStyle = useAnimatedStyle(() => ({
    opacity: 1 - collabDismissProgress.value,
  }));
  /** 工作区内容：淡出 + 轻微后退，像是被让开而不是被抹掉。
   *  iOS 26+ Liquid Glass 下严禁对工作区玻璃祖先施加动画 opacity（实测 0→1 动画会永久关闭
   *  子树内全部 UIGlassEffect / UIButton.glass 材质），改由上方同色溶解幕布实现视觉完全等价的淡出。 */
  const collabWorkspaceContentStyle = useAnimatedStyle(() =>
    IS_IOS_LIQUID_GLASS
      ? {
          transform: [{ scale: 1 - collabDismissProgress.value * 0.02 }],
        }
      : {
          opacity: 1 - collabDismissProgress.value,
          transform: [{ scale: 1 - collabDismissProgress.value * 0.02 }],
        },
  );
  const collabWorkspaceDissolveCurtainStyle = useAnimatedStyle(() => ({
    opacity: collabDismissProgress.value,
  }));
  /** sheet 的「壳」（面 + 把手 + 顶部淡出带）一起淡出；**消息本身不淡** ——
   *  它要原地留到状态切换之后，这样交接时人眼盯着的那块内容是连续的。 */
  const collabSheetChromeStyle = useAnimatedStyle(() => ({
    opacity: 1 - collabDismissProgress.value,
  }));
  /**
   * 【顶部淡出带的实色平台按档位伸缩】驻留越靠上 → 平台越长 → 留给把手的纯色越多。
   *
   * 做法是**整条带子上下平移**：带子恒为「平台 24 + 化开 18」，往上平移 (24 - 平台长)，
   * 多出来的平台顶出 sheet 顶沿、被 collabSheetContent 的 overflow:hidden 裁掉。
   * 于是「露出多少平台」= 平台有多长，而化开段始终完整、长度不变。
   *  - max ：平移 0   → 平台 0..24、化开 24..42
   *  - mid ：平移 -14 → 平台 0..10、化开 10..28
   *  - peek：平移 -24 → 平台被裁光、化开 0..18（从顶沿就开始化）
   *
   * 驱动量就是 collabSheetPosition（UI 线程的顶沿 y），所以**拖拽全程跟手** —— 不是等档位
   * state 落定才跳一下。键盘把 sheet 顶上去、过顶溶解那 20pt（CLAMP 住）也都自然吃到同一
   * 条曲线，不用额外接线。
   *
   * 输入区间必须递增，而顶沿 y 越小 = sheet 越高，所以顺序是 max → mid → peek。
   *
   * 平移只动 transform、不进布局；而且整条自始至终是**一个**渐变，平台与化开段之间不存在
   * 拼接接缝（上一版拆成「实色块 + 渐变」两层，接缝与色调衔接正是实测被挑出来的问题）。
   */
  const collabFadeShiftStyle = useAnimatedStyle(() => {
    /* 几何还没量到 / 三档退化成不严格递增时，退回平台归零那端（chrome 最少，最不容易出错）。 */
    if (
      collabSheetHighestTopY < 0 ||
      collabSheetMidTopY <= collabSheetHighestTopY ||
      collabSheetLowestTopY <= collabSheetMidTopY
    ) {
      return { transform: [{ translateY: -COLLAB_FADE_PLATEAU_MAX }] };
    }
    const plateau = interpolate(
      collabSheetPosition.value,
      [collabSheetHighestTopY, collabSheetMidTopY, collabSheetLowestTopY],
      [COLLAB_FADE_PLATEAU_MAX, COLLAB_FADE_PLATEAU_MID, COLLAB_FADE_PLATEAU_PEEK],
      Extrapolation.CLAMP,
    );
    return { transform: [{ translateY: plateau - COLLAB_FADE_PLATEAU_MAX }] };
  });
  /** 淡出带的颜色与停靠点（同源生成，见 collabSheetTopFadeStops）。只随主题变，缓存一份。 */
  const collabFadeStops = useMemo(
    () => collabSheetTopFadeStops(colors, COLLAB_FADE_PLATEAU_FRACTION),
    [colors],
  );
  /**
   * 【回底热区随 sheet 档位压缩】热区总高 = 盖住 composer 的那一段（恒定）+ 高出 composer
   * 的可点带（随档位变）。变的只有后者：
   *  - 普通聊天页 / sheet 在最高档：CHAT_HOT_ZONE_H（常态）
   *  - sheet 越矮 → 越窄，peek 档收到 CHAT_HOT_ZONE_MIN
   *
   * 为什么要随档位变：热区是 composer 那层的浮层，**画在 sheet 之上**，高出 composer 的
   * 那一截正压在可视聊天区上。peek 档聊天区一共才 56pt，48pt 的热区几乎盖满 —— 手指落上去
   * 全被判成"点一下回底"，列表根本滚不动。压到 10pt 后既还回了滚动区，又仍留着一条能刻意
   * 点中的带子（所以是压缩不是隐藏：隐藏会让"点渐变回底"这个习惯在低档位突然失效，
   * 而且状态翻转时还得处理一次不连续）。
   *
   * 驱动量仍是 collabSheetPosition（UI 线程），拖拽全程跟手。协同模式关掉时没有 sheet，
   * 直接给常态值 —— 而那一刻 sheet 正停在最高档、插值出来也是常态值，两边接得上，
   * 溶解/重开翻状态时不会跳。
   */
  const chatBottomHotZoneStyle = useAnimatedStyle(() => {
    /* composer 本体那一段恒定盖住，随键盘变化的部分由 bottomOverlayInner 自己管。 */
    const composerBlock = inputRowHeight + restingNavInset;
    if (
      !collabActive ||
      collabSheetHighestTopY < 0 ||
      collabSheetLowestTopY <= collabSheetHighestTopY
    ) {
      return { height: CHAT_HOT_ZONE_H + composerBlock };
    }
    const strip = interpolate(
      collabSheetPosition.value,
      [collabSheetHighestTopY, collabSheetLowestTopY],
      [CHAT_HOT_ZONE_H, CHAT_HOT_ZONE_MIN],
      Extrapolation.CLAMP,
    );
    return { height: strip + composerBlock };
  });
  /** sheet 的面：把 gorhom 传进来的 backgroundStyle 原样接住，只额外挂上溶解透明度。 */
  const renderCollabSheetBackground = useCallback(
    ({ style }: { style?: StyleProp<ViewStyle> }) => (
      <Reanimated.View pointerEvents="none" style={[style, collabSheetChromeStyle]} />
    ),
    [collabSheetChromeStyle],
  );
  /** 把手：只自渲染握把本体。**这一层不能铺任何不透明的面** —— 两个理由，各翻过一次车：
   *  ① 方角的面会盖掉 sheet 圆角（6ab8591 实测已回退）；
   *  ② 滚动内容现在就从这层背后透上来，铺底色等于把「内容顶进把手区」整个抵消。
   *  外层容器高度仍是 collabSheetHandleBar 钉死的那份（gorhom 拿它当 handleHeight）。 */
  const renderCollabSheetHandle = useCallback(
    () => (
      <View style={styles.collabSheetHandleBar}>
        <Reanimated.View style={[styles.collabSheetHandle, collabSheetChromeStyle]} />
      </View>
    ),
    [styles, collabSheetChromeStyle],
  );
  const reduceMotion = useReducedMotion();
  const conversationBgTasks = useConversationBackgroundTasks(conversationId);
  const bgTaskCount = Object.keys(conversationBgTasks).length;
  const hasBgTasks = Boolean(conversationId && bgTaskCount > 0);
  const [bgTasksSheetVisible, setBgTasksSheetVisible] = useState(false);
  const [mentionedDeviceIds, setMentionedDeviceIds] = useState<string[]>([]);
  /** 后台任务入口平滑显隐：复用与协同入口一致的胶囊宽度 + 图标淡入/收起过渡；关闭动画结束后才卸载。 */
  const [bgTasksMounted, setBgTasksMounted] = useState(hasBgTasks);
  const [lastBgTaskCount, setLastBgTaskCount] = useState(bgTaskCount);
  const bgTasksRevealProgress = useSharedValue(hasBgTasks ? 1 : 0);
  const bgTasksActiveRef = useRef(hasBgTasks);
  bgTasksActiveRef.current = hasBgTasks;
  const prevBgTasksActiveRef = useRef(hasBgTasks);
  const prevBgTasksConvIdRef = useRef(conversationId);
  const bgTasksAnimSeqRef = useRef(0);
  const finishBgTasksDismiss = useCallback((seq: number) => {
    if (seq === bgTasksAnimSeqRef.current && !bgTasksActiveRef.current) {
      setBgTasksMounted(false);
    }
  }, []);
  useEffect(() => {
    if (bgTaskCount > 0) {
      setLastBgTaskCount(bgTaskCount);
    }
  }, [bgTaskCount]);
  useEffect(() => {
    const convChanged = prevBgTasksConvIdRef.current !== conversationId;
    prevBgTasksConvIdRef.current = conversationId;
    if (convChanged) {
      bgTasksAnimSeqRef.current += 1;
      prevBgTasksActiveRef.current = hasBgTasks;
      cancelAnimation(bgTasksRevealProgress);
      bgTasksRevealProgress.value = hasBgTasks ? 1 : 0;
      setBgTasksMounted(hasBgTasks);
      setLastBgTaskCount(bgTaskCount);
      return;
    }
    if (prevBgTasksActiveRef.current === hasBgTasks) return;
    prevBgTasksActiveRef.current = hasBgTasks;
    bgTasksAnimSeqRef.current += 1;
    const seq = bgTasksAnimSeqRef.current;
    cancelAnimation(bgTasksRevealProgress);
    if (hasBgTasks) {
      setBgTasksMounted(true);
      if (reduceMotion) {
        bgTasksRevealProgress.value = 1;
      } else {
        bgTasksRevealProgress.value = withTiming(1, {
          duration: HEADER_CAPSULE_REVEAL_IN_MS,
          easing: Easing.out(Easing.cubic),
        });
      }
      return;
    }
    if (reduceMotion) {
      bgTasksRevealProgress.value = 0;
      setBgTasksMounted(false);
      return;
    }
    bgTasksRevealProgress.value = withTiming(
      0,
      {
        duration: HEADER_CAPSULE_REVEAL_OUT_MS,
        easing: Easing.inOut(Easing.cubic),
      },
      (finished) => {
        'worklet';
        if (finished) runOnJS(finishBgTasksDismiss)(seq);
      },
    );
  }, [bgTaskCount, bgTasksRevealProgress, conversationId, finishBgTasksDismiss, hasBgTasks, reduceMotion]);
  useEffect(() => {
    setBgTasksSheetVisible(false);
    setMentionedDeviceIds([]);
  }, [conversationId]);
  /**
   * 右上角胶囊的形变**直接挂在溶解进度（collabDismissProgress）与后台任务显隐进度（bgTasksRevealProgress）上**（UI 线程）：
   * - 协同手势拖拽跟手变形，同时后台任务出现/归零也通过同一视觉语言平滑伸缩胶囊宽度与图标淡入淡出；
   * - 胶囊内所有按钮共用统一玻璃/圆角背景、彼此无竖线分界、均采用 44×48 触摸区且图标视觉中心严格等距：
   *   - 无后台任务 + 有协同：1 格(48, ⋯居中24) ↔ 2 格(88, 中心 24 / 64)
   *   - 有后台任务 + 无协同：1 格(48) ↔ 2 格(88, 中心 24 / 64)
   *   - 有后台任务 + 有协同：协同展开态(88, 中心 24 / 64) ↔ 协同收起态(132, 中心 24 / 66 / 108, 间距 42 / 42 等距)
   */
  const collabCapsuleGrowStyle = useAnimatedStyle(() => {
    const collabProgress = collabPresumedAvailable ? collabDismissProgress.value : 0;
    return {
      width: computeChatHeaderCapsuleWidth(
        bgTasksRevealProgress.value,
        collabProgress,
        HEADER_CIRCLE_BTN_SIZE,
        HEADER_CAPSULE_TWO_BTN_WIDTH,
        HEADER_CAPSULE_THREE_BTN_WIDTH,
      ),
    };
  }, [collabPresumedAvailable]);
  const bgTasksEntryStyle = useAnimatedStyle(() => ({
    width: computeCapsuleSlotWidth(bgTasksRevealProgress.value, HEADER_CAPSULE_SLOT_WIDTH),
    opacity: computeCapsuleSlotOpacity(bgTasksRevealProgress.value),
  }));
  const collabEntryStyle = useAnimatedStyle(() => ({
    width: interpolate(
      collabDismissProgress.value,
      [0, 1],
      [0, HEADER_CAPSULE_SLOT_WIDTH],
      Extrapolation.CLAMP,
    ),
    opacity: interpolate(collabDismissProgress.value, [0.35, 1], [0, 1], Extrapolation.CLAMP),
  }));
  /* 进/出协同模式时消息区换了容器 → React 必然重挂一次（跨父节点没法保留实例），
     滚动位置随之回到顶部。重新武装钉底窗口，让内容量完高度后自己贴回底部
     （armForOpen 是时间窗口式的，图片/附件慢慢量出高度也能跟上）。 */
  useEffect(() => {
    messageAreaRef.current?.armForOpen();
  }, [collabActive]);

  const appliedHistory = useRef<Pick<Conversation, 'id' | 'updated_at' | 'active_chat_v2_run_id'> | null>(null);
  const applyConversationUsageState = useCallback(
    (conversation: Conversation, messagesWindow?: MessageWindow | null) => {
    appliedHistory.current = {
      id: conversation.id,
      updated_at: conversation.updated_at,
      active_chat_v2_run_id: conversation.active_chat_v2_run_id,
    };
    const raw =
      conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
    setServerRawMessages(raw);
    /* 窗口元数据：所有"拉会话→应用到 state"的入口（路由打开 + 各 sync/resume）都经此函数，
     * 在这里统一 setMessageWindowMeta，避免 7 处各写一遍。传 undefined 时不动（少数不带窗口的调用）。 */
    if (messagesWindow !== undefined) {
      setMessageWindowMeta(messagesWindow);
    }
    const safety = (conversation as Conversation & { pending_safety_review?: PendingSafetyReview }).pending_safety_review;
    pendingSafetyProjectionRef.current = safety?.review_id && safety.tool_call_id
      ? { ...safety, conversation_id: safety.conversation_id || conversation.id }
      : null;
    setConvLockedReason(conversation.locked_reason === 'need_parent' ? 'need_parent' : null);
    /* 档 B 对话访问 / 批量标题解密授权（刷新/重启续恢复）：GET 附带 pending_conversation_access /
     * pending_titles_authorization（含 tool_call_id）→ 记下投影，由 effect 按 tool_call_id 把触发它的
     * list_conversations / request_conversation_access 工具 block 标成 awaiting_authorization（按钮内嵌进该卡）。 */
    const pca = (conversation as { pending_conversation_access?: Record<string, unknown> }).pending_conversation_access;
    const pta = (conversation as { pending_titles_authorization?: Record<string, unknown> }).pending_titles_authorization;
    const authP = pca && pca.request_id ? { kind: 'access' as const, p: pca } : pta && pta.request_id ? { kind: 'titles' as const, p: pta } : null;
    if (authP && authP.p.tool_call_id) {
      const p = authP.p;
      const tids = Array.isArray(p.target_ids) ? (p.target_ids as unknown[]).map(String) : [];
      setPendingAuthProjection({
        tcid: String(p.tool_call_id),
        authReq: {
          kind: authP.kind,
          // 重载后从 pending_conversation_access.action 还原 send/read 文案（决策路径不变）。
          action: ((p as { action?: string }).action === 'send' ? 'send' : 'read') as 'send' | 'read',
          request_id: String(p.request_id),
          requester_conversation_id: String(p.requester_conversation_id || conversation.id || ''),
          count: Number(p.count || tids.length),
          target_ids: tids,
          target_conversation_id: String(p.target_conversation_id || ''),
          reason: String(p.reason || ''),
        },
      });
    } else {
      setPendingAuthProjection(null);
    }
    /* 协同布局：所有「拉会话 → 应用到 state」的入口都经这里，hydrate 也就只挂这一处。 */
    hydrateCollabLayout(conversation);
    setUsageStats(conversation.usage_stats ?? null);
    setUsageRuns(Array.isArray(conversation.usage_runs) ? conversation.usage_runs : []);
    setConversationAttachments(
      Array.isArray(conversation.attachments) ? conversation.attachments : [],
    );
    const md = Array.isArray(conversation.mentioned_devices) ? conversation.mentioned_devices : [];
    setMentionedDeviceIds(
      md.map((d) => String(d?.device_id ?? '').trim()).filter(Boolean),
    );
    const sums = conversation.context_summaries;
    setContextSummaries(Array.isArray(sums) ? sums : []);
    const aid = conversation.active_context_summary_id;
    setActiveContextSummaryId(typeof aid === 'string' ? aid.trim() : '');
    const proj = conversation.context_projection_l1;
    setContextProjectionL1(proj && typeof proj === 'object' ? proj : null);
    setOpenedToolPackages(
      Array.isArray(conversation.opened_tool_packages) ? conversation.opened_tool_packages : [],
    );
    setSkillOverlayPackages(
      Array.isArray(conversation.skill_tool_package_overlay) ? conversation.skill_tool_package_overlay : [],
    );
    const nextMeta = {
      bound_agent_id: typeof conversation.bound_agent_id === 'string' ? conversation.bound_agent_id : undefined,
      agent_profile: conversation.agent_profile,
      model: typeof conversation.model === 'string' ? conversation.model : undefined,
    };
    /* 同步写 ref：路由打开/前台恢复时会在同 microtask 里紧接调 resumeV2Stream → runV2WithHandlers
       同步读 conversationMetaRef，靠 useEffect 镜像太晚——会漏掉 agentEncryption，导致加密 agent
       的 chat_v2 POST 缺 k_agent_wire，server 返 400。 */
    conversationMetaRef.current = nextMeta;
    setConversationMeta(nextMeta);
  }, [hydrateCollabLayout]);

  const rawToLocalAssistantIndex = useMemo(
    () => rawMessagesToLocalWithUsageMap(serverRawMessages).rawToLocalAssistantIndex,
    [serverRawMessages]
  );

  /** 会话附件 url→attachment Map（对齐 web conversationAttachmentsMap）：MarkdownContent 段级识别用。 */
  const conversationAttachmentsMap = useMemo(() => {
    if (!Array.isArray(conversationAttachments) || conversationAttachments.length === 0) return null;
    const m = new Map<string, ConversationAttachment>();
    for (const att of conversationAttachments) {
      const url = typeof att?.url === 'string' ? att.url.trim() : '';
      if (!url) continue;
      if (!m.has(url)) m.set(url, att);
      // markdown-it 会 percent-encode 链接 href；原始 url 常含中文/空格。同时存一份 decode 后的 key，
      // 与 MarkdownContent 侧比较时的 decode 兜底构成双向归一，保证两种形态都能命中。
      let decoded = url;
      try {
        decoded = decodeURIComponent(url);
      } catch {
        // 非法编码序列：退回原值，不额外存 key
      }
      if (decoded !== url && !m.has(decoded)) m.set(decoded, att);
    }
    return m.size > 0 ? m : null;
  }, [conversationAttachments]);

  const conversationForContextCompress = useMemo(
    () => ({
      messages: serverRawMessages,
      context_summaries: contextSummaries,
      active_context_summary_id: activeContextSummaryId,
    }),
    [serverRawMessages, contextSummaries, activeContextSummaryId]
  );

  const contextCompressMessagePercent = useMemo(
    () => getConversationContextCompressMessagePercent(conversationForContextCompress),
    [conversationForContextCompress]
  );

  const contextCompressPlacement = useMemo(
    () =>
      resolveContextCompressDividerPlacement({
        messageCount: messages.length,
        rawMessages: serverRawMessages,
        contextSummaries,
        activeContextSummaryId,
        // 尾窗模式：serverRawMessages 只是窗口，把 covers_exclusive_end 的全局坐标换算到窗口内
        rawViewOffset: messageWindowMeta?.viewStart ?? 0,
        rawTotal: messageWindowMeta?.total ?? serverRawMessages.length,
      }),
    [messages.length, serverRawMessages, contextSummaries, activeContextSummaryId, messageWindowMeta]
  );

  const contextCompressScrollToAnchorTitle = '滚动到「摘要」位置（列表中间）';

  const scrollToContextCompressAnchor = useCallback(() => {
    const divider = contextCompressAnchorRef.current;
    const area = messageAreaRef.current;
    // 去掉 chatContentWrap 后，measureLayout 的参照改用 ScrollView 内容容器节点（即 contentContainerStyle
    // 那个 View）。相对它的 top 已含 contentContainer 的 paddingTop，等于该分界在滚动内容里的偏移。
    const innerNode = area?.getInnerViewNode();
    if (!divider || !area || innerNode == null) return;
    const runMeasure = () => {
      divider.measureLayout(
        innerNode,
        (_left, top, _width, height) => {
          const dividerCenter = top + Math.max(0, height) / 2;
          let viewportH = area.getViewportHeight();
          if (!(viewportH > 0)) {
            viewportH = Dimensions.get('window').height * 0.45;
          }
          const scrollY = Math.max(0, dividerCenter - viewportH / 2);
          area.scrollToPosition(scrollY, true);
        },
        () => {
          /* measureLayout 失败时忽略 */
        }
      );
    };
    requestAnimationFrame(() => {
      requestAnimationFrame(runMeasure);
    });
  }, []);

  const usageByAssistantIdx = useMemo(() => {
    const m: Record<number, UsageStats> = {};
    for (const r of usageRuns) {
      const rawIdx = r.last_message_index;
      if (typeof rawIdx !== 'number' || rawIdx < 0 || !r.usage) continue;
      let localIdx = -1;
      if (rawToLocalAssistantIndex.size > 0) {
        localIdx = resolveLocalAssistantIndexFromRawUsageIndex(rawToLocalAssistantIndex, rawIdx);
      }
      if (localIdx < 0) localIdx = rawIdx;
      m[localIdx] = r.usage;
    }
    return m;
  }, [usageRuns, rawToLocalAssistantIndex]);

  const applyModelsConfig = useCallback((cfg: ModelsConfigResponse) => {
    const ref = cfg.model_price_reference;
    setModelPriceReference(ref && typeof ref === 'object' ? ref : {});
    setSelectedModelId(typeof cfg.selected_model === 'string' ? cfg.selected_model : '');
    const am = cfg.available_models;
    setAvailableModels(
      am && typeof am === 'object' && !Array.isArray(am) ? (am as Record<string, string>) : {}
    );
    const lab =
      typeof cfg.selected_model_label === 'string'
        ? cfg.selected_model_label
        : typeof cfg.selected_model === 'string'
          ? cfg.selected_model
          : '';
    setModelConfigLabel(lab);
  }, []);

  useEffect(() => {
    if (!session) return;
    getModelsConfig(session).then(applyModelsConfig).catch(() => {});
  }, [session, applyModelsConfig]);

  const modelOptions = useMemo(() => {
    const am = availableModels;
    const entries = Object.entries(am);
    if (entries.length > 0) {
      return entries
        .filter(([, v]) => typeof v === 'string' && v.trim())
        .map(([label, modelId]) => ({ label: label || modelId, value: modelId.trim() }))
        .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    }
    const sel = selectedModelId;
    if (typeof sel === 'string' && sel.trim()) {
      return [{ label: modelConfigLabel || sel.trim(), value: sel.trim() }];
    }
    return [];
  }, [availableModels, selectedModelId, modelConfigLabel]);

  /** 当前生效的模型（对话级）：开了对话用该对话的 model；草稿（无对话）用用户默认模型。
   *  对话的 model 已不在可切换列表（如供应商被移出 allowlist）时回退用户默认——与后端
   *  get_conversation_model / Web effectiveSelectedModel 一致。 */
  const effectiveSelectedModel = useMemo(() => {
    const userDefault = selectedModelId;
    if (!conversationId) return userDefault;
    const convModel = String(conversationMeta?.model || '').trim();
    if (convModel && modelOptions.some((o) => o.value === convModel)) return convModel;
    return userDefault;
  }, [conversationId, conversationMeta?.model, selectedModelId, modelOptions]);

  const composerModelTriggerLabel = useMemo(() => {
    const sel = effectiveSelectedModel;
    if (!sel) return '模型';
    const found = modelOptions.find((o) => o.value === sel);
    if (found) return found.label;
    return modelConfigLabel || sel;
  }, [effectiveSelectedModel, modelOptions, modelConfigLabel]);

  const handleSelectModel = useCallback(
    async (modelId: string) => {
      const model = String(modelId || '').trim();
      if (!session || !model) return;
      setModelPickerOpen(false);
      const cid = String(conversationId || '').trim();
      /* 开了对话：只改这个对话的模型（对话级覆盖，可中途切换），不动用户默认。
         必须带 conversation_id —— 服务端跑对话时优先读对话 meta 的 model，只写用户默认
         压不过对话级覆盖（对话一旦在任意端切过模型就被钉死 = "切了不生效"的根因）。 */
      if (cid) {
        const prevModel = String(conversationMeta?.model || '').trim();
        if (model === prevModel) return;
        const patchConvModel = (m: string) =>
          setConversationMeta((c) => ({ ...(c ?? {}), model: m }));
        patchConvModel(model);
        try {
          const data = await selectModel(session, model, cid);
          patchConvModel(
            typeof data.conversation_model === 'string' ? data.conversation_model : model
          );
          // 价格表等全局映射顺带刷新（若返回）；其余对话级状态不动
          if (data.model_price_reference && typeof data.model_price_reference === 'object') {
            setModelPriceReference(data.model_price_reference as Record<string, unknown>);
          }
        } catch (e) {
          patchConvModel(prevModel);
          const msg = e instanceof Error ? e.message : String(e);
          Alert.alert('切换模型失败', msg);
        }
        return;
      }
      // 草稿（无对话）：改用户级默认模型——它会成为新对话创建时的种子
      if (model === selectedModelId) return;
      const prevId = selectedModelId;
      const prevLabel = modelConfigLabel;
      const prevRef = modelPriceReference;
      const opt = modelOptions.find((o) => o.value === model);
      setSelectedModelId(model);
      setModelConfigLabel(opt?.label ?? prevLabel);
      try {
        const data = await selectModel(session, model);
        applyModelsConfig(data);
      } catch (e) {
        setSelectedModelId(prevId);
        setModelConfigLabel(prevLabel);
        setModelPriceReference(prevRef);
        const msg = e instanceof Error ? e.message : String(e);
        Alert.alert('切换模型失败', msg);
      }
    },
    [
      session,
      conversationId,
      conversationMeta?.model,
      selectedModelId,
      modelConfigLabel,
      modelPriceReference,
      modelOptions,
      applyModelsConfig,
    ]
  );

  const modelSheetOptions = useMemo(
    () =>
      modelOptions.map((o) => ({
        label: o.label,
        value: o.value,
        subtitle: modelDropdownPriceLine(
          modelPriceReference,
          o.value,
          showTokenUsageInChat
        ),
      })),
    [modelOptions, modelPriceReference, showTokenUsageInChat]
  );

  const reloadLayoutPrefs = useCallback(() => {
    if (!session) return;
    getLayoutPreferences(session)
      .then((prefs) => {
        if (typeof prefs.show_token_usage_in_chat === 'boolean') {
          setShowTokenUsageInChat(prefs.show_token_usage_in_chat);
        }
        if (prefs.usage_currency_display != null) {
          setUsageCurrencyDisplay(normalizeUsageCurrencyMode(prefs.usage_currency_display));
        }
        setMidGenerationSendMode(normalizeMidGenerationSendMode(prefs.mid_generation_send_mode));
      })
      .catch(() => {});
  }, [session]);

  useFocusEffect(
    useCallback(() => {
      reloadLayoutPrefs();
      if (session) {
        getModelsConfig(session).then(applyModelsConfig).catch(() => {});
      }
    }, [reloadLayoutPrefs, session, applyModelsConfig])
  );

  /* 报告"当前活跃对话"给 app 级实时 TTS 单例（它据此连 /api/ws/audio 朗读本对话）。
     获焦时报告；**失焦时清除 → 单对话流断连**：退回列表 / 切页 = 离开该对话，不该让 Mobile 的
     MOBILE_SINGLE(P2) 渠道滞留、把 Desktop/Web 一直压成"被手机播报"。播报模式(P1)全局、不受影响。 */
  useFocusEffect(
    useCallback(() => {
      setRealtimeActiveConversation(conversationId, session);
      return () => {
        clearRealtimeActiveConversation();
      };
    }, [conversationId, session])
  );

  // 实时朗读落库完成推送：即时给对应 run 的 assistant 消息注入 audio，免刷新点亮缓存状态。
  useEffect(() => {
    if (!conversationId) return undefined;
    return registerAudioSavedListener(({ conversationId: cid, runId, audio }) => {
      if (cid && cid !== conversationId) return;
      if (!runId || !audio || !Array.isArray((audio as { segments?: unknown[] }).segments)) return;
      setMessages((prev) =>
        prev.map((m) =>
          m && m.role === 'assistant' && String(m.run_id ?? '') === String(runId)
            ? { ...m, audio: audio as typeof m.audio }
            : m,
        ),
      );
    });
  }, [conversationId]);

  /* 向 ConversationContext 上报「当前正打开着的对话」→ 未读闪点守卫：正看着的对话完成时收到的
     unread=true 被就地吞掉，不再「蓝点亮一下又被 mark-read 灭掉」。失焦（返回列表/切页）清 null，
     该对话恢复正常未读语义。新对话首发拿到 id 后 conversationId 变化会重跑、补登记。 */
  const setActiveConversation = useSetActiveConversation();
  useFocusEffect(
    useCallback(() => {
      setActiveConversation(conversationId || null);
      return () => {
        setActiveConversation(null);
      };
    }, [conversationId, setActiveConversation])
  );

  /* 打开 / 离开对话都向服务端真正标记已读——清 chat_v2_unread，而非仅本地压蓝点。
     服务端无独立 mark-read 接口：GET /api/conversations/:id 默认 mark_read=true 即会 pop
     chat_v2_unread + 广播 unread=False（对齐 FlopsDesktop index.js 的「活动会话即已读」收口，
     它同样用一次轻量 getConversation(id,{messagesLimit:1}) 触发）。路由首开的 mark-read 已由
     上面的 getConversation 承担，这里只补它漏掉的两个入口：
     - 聚焦：仅当服务端确有未读时发一次轻量 GET。覆盖「已加载会话被重新聚焦」——路由 effect 因
       loadedConversationIdRef 命中而跳过重拉、不再自带 mark-read（如离开去别的对话、期间本会话被
       别端点亮未读，再切回来）。
     - 失焦（离开会话）：无条件补发一次。聚焦期间本端/别端跑完时服务端会重新点亮 chat_v2_unread，
       本地蓝点被「活动会话守卫」吞掉不闪，但服务端仍是 unread=true，下拉刷新 loadConvs 会回灌。
       离开时清一次收口，避免蓝点复活。
     用 ref 读 unreadMap 只为聚焦时的判空，不进依赖——否则聚焦期间未读态每变一次就会重跑、
     误触发失焦分支的 GET。GET 结果丢弃（messagesLimit=1，纯为服务端副作用，不动本页 state）。 */
  const unreadMap = useUnreadConvMap();
  const { isManualUnreadHeld, clearConversationOnBlur } = useManualUnreadHold();
  const unreadMapRef = useRef(unreadMap);
  unreadMapRef.current = unreadMap;
  /** 微信式左上角未读数：排除当前正打开的对话，统计其余仍未读的对话条数（>99 显 99+）。 */
  const otherUnreadCount = useMemo(() => {
    const curId = String(conversationId || '').trim();
    let n = 0;
    for (const id in unreadMap) {
      if (unreadMap[id] && id !== curId) n += 1;
    }
    return n;
  }, [unreadMap, conversationId]);
  useFocusEffect(
    useCallback(() => {
      const id = String(conversationId || '').trim();
      if (!id || !session) return;
      if (unreadMapRef.current[id] && !isManualUnreadHeld(id)) {
        void getConversation(session, id, 1).catch(() => {});
      }
      return () => {
        // 统一经 ConversationContext 派发失焦清未读：
        // 1) 打开期间若被手动标未读，消费 hold 并跳过本次清未读；
        // 2) 正常失焦请求受 AbortController + in-flight 追踪管理，若用户返回列表立刻长按「标为未读」，
        //    markConversationUnread 会先中止/等待它落定再发 POST /unread，避免失焦 GET 晚到覆盖手动未读。
        clearConversationOnBlur(id);
      };
    }, [conversationId, session, isManualUnreadHeld, clearConversationOnBlur])
  );

  /* 切页回来（如看完文档返回对话）重对齐 composer。
     以前这里 bump composerRemountKey 强制 keyed-remount——在原生 FlowDocInputView + Fabric
     view 回收下不可靠：空 composer remount 出来的 native view 可能是池子里复用的、刚才文档首块
     那张（textStorage 残留首行文本），而空 composer 的 initialContent="[]" 跟回收 view 的
     default prop 相等，updateProps 会跳过 setInitialContent，于是文档首行泄漏进输入框。
     改用 imperative setContent 把 native 重新对齐到 JS 真相（composerDoc）——同 view、可靠路径，
     跟发送后清空用的是同一套（见 sendMessage 注释）。空 doc → setContent('[]') → 清空。 */
  const composerResyncSkipFirstFocusRef = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (composerResyncSkipFirstFocusRef.current) {
        composerResyncSkipFirstFocusRef.current = false;
        return;
      }
      composerAdapterRef.current?.setContent(
        slateDocumentToContent(composerDocRef.current)
      );
    }, [])
  );

  /** 空会话（欢迎/草稿）：拉 agent 列表，与 FlopsWeb 首页草稿一致 */
  useEffect(() => {
    if (!session || messages.length > 0) return;
    let cancelled = false;
    getAgentIds(session)
      .then((ids) => {
        if (!cancelled) setAgentIds(ids);
      })
      .catch(() => {
        if (!cancelled) setAgentIds([]);
      });
    return () => {
      cancelled = true;
    };
  }, [session, messages.length]);

  const agentIdsProfileFetchKey = useMemo(
    () =>
      [...new Set(agentIds.map((x) => String(x || '').trim()).filter(Boolean))].sort().join('\0'),
    [agentIds]
  );

  /** 草稿会话：为可选 agent 列表拉 display_name */
  useEffect(() => {
    if (!session || !agentIdsProfileFetchKey) return;
    const ids = agentIdsProfileFetchKey.split('\0').filter(Boolean);
    let cancelled = false;
    void Promise.all(
      ids.map((id) =>
        getAgentProfile(session, id).then((p) => {
          const dn = (p.display_name || '').trim();
          return [id, dn] as const;
        })
      )
    ).then((entries) => {
      if (cancelled) return;
      setAgentDisplayNameById((prev) => {
        const next = { ...prev };
        for (const [id, dn] of entries) {
          if (dn) next[id] = dn;
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [session, agentIdsProfileFetchKey]);

  const boundAgentIdForLabel = String(conversationMeta?.bound_agent_id || '').trim();
  const boundMetaDisplayName = String(conversationMeta?.agent_profile?.display_name || '').trim();
  const boundCachedDisplayName = boundAgentIdForLabel
    ? (agentDisplayNameById[boundAgentIdForLabel] ?? '')
    : '';

  /** 有消息会话：meta 未带 display_name 时补拉 profile */
  useEffect(() => {
    if (!session || !boundAgentIdForLabel || boundMetaDisplayName || boundCachedDisplayName) return;
    let cancelled = false;
    getAgentProfile(session, boundAgentIdForLabel).then((p) => {
      if (cancelled) return;
      const dn = (p.display_name || '').trim();
      if (!dn) return;
      setAgentDisplayNameById((prev) => ({ ...prev, [boundAgentIdForLabel]: dn }));
    });
    return () => {
      cancelled = true;
    };
  }, [session, boundAgentIdForLabel, boundMetaDisplayName, boundCachedDisplayName]);

  /** 草稿页默认选中列表首项（GET agent-ids 顺序，用户可在设置中调整） */
  useEffect(() => {
    if (messages.length > 0) return;
    if (!agentIds.length) return;
    setDraftAgentId((prev) => (prev && agentIds.includes(prev) ? prev : agentIds[0]));
  }, [messages.length, agentIds]);

  /** 草稿选中 agent 的显示名（气泡与 composer 标签） */
  useEffect(() => {
    if (!session || messages.length > 0 || !draftAgentId) return;
    let cancelled = false;
    getAgentProfile(session, draftAgentId)
      .then((p) => {
        if (cancelled) return;
        const display_name = typeof p.display_name === 'string' ? p.display_name : '';
        const call_name = typeof p.call_name === 'string' ? p.call_name : '';
        setDraftAgentProfile({
          display_name,
          call_name,
        });
        const dn = display_name.trim();
        if (dn) {
          setAgentDisplayNameById((prev) =>
            prev[draftAgentId] === dn ? prev : { ...prev, [draftAgentId]: dn }
          );
        }
      })
      .catch(() => {
        if (!cancelled) setDraftAgentProfile({ display_name: '', call_name: '' });
      });
    return () => {
      cancelled = true;
    };
  }, [session, messages.length, draftAgentId]);

  const composerAgentLabel = useMemo(() => {
    const labelFor = (id: string | null | undefined) =>
      resolveAgentDisplayLabel(id, id ? agentDisplayNameById[id] : undefined);
    if (messages.length > 0) {
      const fromProf = (conversationMeta?.agent_profile?.display_name || '').trim();
      if (fromProf) return fromProf;
      const bound = String(conversationMeta?.bound_agent_id || '').trim();
      if (bound) return labelFor(bound);
      /** 已发首条但 GET conversation 尚未回填 bound 时，沿用草稿区选中 */
      const draftDn = (draftAgentProfile.display_name || '').trim();
      if (draftDn) return draftDn;
      return labelFor(draftAgentId);
    }
    const draftDn = (draftAgentProfile.display_name || '').trim();
    if (draftDn) return draftDn;
    return labelFor(draftAgentId);
  }, [
    messages.length,
    conversationMeta?.agent_profile?.display_name,
    conversationMeta?.bound_agent_id,
    draftAgentProfile.display_name,
    draftAgentId,
    agentDisplayNameById,
  ]);

  const agentSheetOptions = useMemo(
    () =>
      agentIds.map((id) => ({
        label: resolveAgentDisplayLabel(id, agentDisplayNameById[id]),
        value: id,
      })),
    [agentIds, agentDisplayNameById]
  );

  const agentComposerInteractive = messages.length === 0 && agentIds.length > 0;
  const showAgentComposerColumn = agentIds.length > 0 || messages.length > 0;

  const handleSelectAgent = useCallback((agentId: string) => {
    const id = String(agentId || '').trim();
    if (!id) return;
    setDraftAgentId(id);
    setAgentPickerOpen(false);
  }, []);

  /** 主 composer 状态：可发送 / 是否含 pill / 文本总长度 / CJK 字符数。
   *  发送靠键盘 Return，没有发送按钮；这些 flags 给布局切换用。 */
  /** 语音听写当前的 pending 灰字（只在原生层渲染，不进 composerDoc）。RN 侧留一份镜像，
   *  用于让 composer 布局实时感知 pending 的存在并切到展开模式（见 composerTall）。
   *  刻意不并进 composerStats.hasContent —— 那会误开 Send，而发送会先取消听写、丢掉 pending。 */
  const [dictationPendingText, setDictationPendingText] = useState('');
  /** commit 已发给 native、但 committed 内容还没随 onChange 回进 composerDoc 的窗口标记。
   *  Android 上 UIManager 命令→事件要跨帧：这窗口里若清 pending 镜像，composerTall 的两个
   *  支撑（pending 镜像 / doc 内容）会同时为空一两帧，布局闪回 short 再弹回 tall。
   *  镜像改由 handleComposerDocChange 在新 doc 到达的同一渲染批里清。 */
  const dictationCommitInFlightRef = useRef(false);

  const composerStats = useMemo(() => {
    let hasContent = false;
    let hasPill = false;
    let textLen = 0;
    let cjkCount = 0;
    for (const para of composerDoc) {
      for (const node of para.children) {
        const anyN = node as Record<string, unknown>;
        if (anyN.type === 'ref-pill') {
          hasPill = true;
          hasContent = true;
          continue;
        }
        if (typeof anyN.text === 'string') {
          const text = anyN.text;
          textLen += text.length;
          /* CJK：U+3400-9FFF（统一汉字 + 扩展 A）+ U+F900-FAFF（兼容汉字）覆盖
           * 常用中日韩文字。中文一字 ≈ 拉丁两字宽，单独计数用于切 tall 阈值。 */
          for (const ch of text) {
            const code = ch.codePointAt(0) ?? 0;
            if (
              (code >= 0x3400 && code <= 0x9fff) ||
              (code >= 0xf900 && code <= 0xfaff)
            ) {
              cjkCount++;
            }
          }
          if (text.trim().length > 0) hasContent = true;
        }
      }
    }
    return { hasContent, hasPill, textLen, cjkCount };
  }, [composerDoc]);

  /** 切两行布局：有 pill / 多段 / CJK 字符 > 15 / 总长 > 30。CJK 字符宽度 ≈ 拉丁两字,
   *  所以中文阈值收到 15、其它字符放到 30 让两种语境都自然换行。 */
  const composerTall =
    composerStats.hasPill ||
    composerDoc.length > 1 ||
    composerStats.cjkCount > 15 ||
    composerStats.textLen > 30 ||
    /* 语音听写有 pending 灰字时立即展开：让用户实时看到「文本在上、按钮一排在下」的编辑态。 */
    dictationPendingText.trim().length > 0;

  /** 是否有可发送内容：composerDoc 有内容，或语音听写 pending 有文字（pending 只在原生层，
   *  发送时由 handleSendMessage 打断听写并把它并进消息）。用于发送键的 enable / 停止态判定。 */
  /** 至少一个附件上传就绪 → 即便正文为空也可发送。 */
  const hasReadyAttachment = pendingAttachments.some((a) => a.status === 'ready' && a.url);
  const composerHasSendableContent =
    composerStats.hasContent || dictationPendingText.trim().length > 0 || hasReadyAttachment;

  const canSend = Boolean(
    composerCanAct && composerStats.hasContent && !loading
  );

  const runV2WithHandlers = useCallback(
    async (opts: {
      convId: string;
      start: ChatV2StreamStart;
      signal: AbortSignal;
      /** resume 续流的起始游标；省略 = 从这轮 run 开头全量回放 */
      initialReplayFrom?: number;
      /** 续流时把本地已有的半截 blocks 垫进来，后续增量在它之上追加。
       *  不垫的话第一帧 syncBlocks 就会用「只含增量」的数组覆盖掉本地已有内容，
       *  界面上表现为前半段凭空消失、只剩尾巴。 */
      seedBlocks?: StreamBlock[];
    }): Promise<{
      streamDone: boolean;
      finalText: string;
      localBlocks: StreamBlock[];
      lastConvId: string;
    }> => {
      if (!session) throw new Error('未登录');
      const streamTargetRef = { current: opts.convId };
      // 续流时以本地已有内容为底，增量在其上继续（见 seedBlocks 注释）
      const localBlocks: StreamBlock[] = opts.seedBlocks ? [...opts.seedBlocks] : [];
      let finalText = localBlocks
        .filter((b): b is { type: 'text'; content: string } => b.type === 'text')
        .map((b) => b.content)
        .join('');
      let streamDone = false;
      let stepStartBlocksIdx = localBlocks.length;
      streamCaptureRef.current = { text: finalText, blocks: [...localBlocks] };
      let streamClosed = false;
      const thinkingHeartbeat = createThinkingHeartbeatController({
        onChange: (text) => {
          if (!streamClosed) setTrailingThinkingText(text);
        },
      });
      thinkingHeartbeat.beginRun({ resume: opts.start.tag === 'resume' });

      /* ── 回放段批量应用 ──────────────────────────────────────────────────
       * 打开一个还在跑的对话时，服务端先补全部历史（回放段）再追实时。回放帧和实时帧
       * 以前走同一条路：每帧一次 syncBlocks → 两次 setState → 整棵 ChatScreen 重渲染，
       * 于是几百帧的回放变成肉眼可见的「重新打一遍字」。
       * 现在回放帧只改 localBlocks（内存），攒到交界处一次性 flush —— 已有进展瞬间出现，
       * 之后的实时帧恢复逐帧（流式的顺滑感来自那个逐帧）。
       * 判据是服务端契约给的 meta.replayed，不做任何内容比对。 */
      let currentFrameIsReplay = false; // 由 onEvent 每帧按 meta.replayed 置位
      let replayPending = false; // 有攒着没画的回放内容
      let replayPendingCount = 0;
      let replayQuietTimer: ReturnType<typeof setTimeout> | null = null;
      /** 回放期间攒够这么多帧就先画一次，免得超长回放（几千帧）期间界面长时间没反应 */
      const REPLAY_FLUSH_FRAMES = 60;
      /**
       * 「安静期」——距上一帧回放这么久还没有新帧，就把攒着的画出来。
       *
       * 必须是**防抖**（每来一帧重置）而不是从第一帧起算的固定窗口：回放帧是成串到达的，
       * 固定窗口会在串到一半时踩点触发，画出个位数帧的内容 —— 真机上就是「先冒一小段思考、
       * 卡一下、再瞬间全出来」。防抖则整串期间一次不画，串结束（或流真的停住）才画一次。
       *
       * 取 1000ms 而不是更短：SSE 是一块一块到的，蜂窝网下相邻网络分块之间隔上几百毫秒很正常，
       * 阈值短了会被这种正常间隙打中，表现为回放期间「小步更新好几次」再啪一下全出来。
       * 这个阀只为「流真的停住了」兜底，不需要灵敏；真·超长回放由下面的帧数上限管。
       */
      const REPLAY_QUIET_MS = 1000;

      /* ── 实时段合帧 ────────────────────────────────────────────────────────
       * 回放段（上面）攒的是「几百帧一次性出来」，实时段攒的是另一回事：**限制绘制频率**。
       * subagent 是唯一一个每 250ms 重发全量累积 agent_blocks 的工具，叠上 20ms 一批的文本流，
       * 实时帧能到每秒几十次；而每帧一次 paintBlocks = 一次整棵消息区重渲染（几十条历史消息
       * 连同全部工具卡一起 reconcile），于是 live 段直接卡死。
       * 这里把**绘制**合到 100ms 一次，**记账（captureBlocks）仍然逐帧** —— 见 captureBlocks 注释。
       * 首帧走 leading edge（空闲后第一帧立刻画），不给第一个 token 添延迟。 */
      const LIVE_PAINT_MS = 100;
      let livePaintTimer: ReturnType<typeof setTimeout> | null = null;
      let livePaintPending = false; // 冷却窗口内有攒着没画的实时内容

      /**
       * 每帧都要跑的记账：重算 finalText + 刷新中断/续流快照。
       *
       * **不能跟着绘制一起节流**：streamCaptureRef 是「点停止 / 切后台 / 卸载」时定格已有内容的
       * 唯一来源（见 handleStop、AppState handler、takeResumeSnapshot 的读取点），落后一个合帧
       * 窗口就会按「少一截」的版本落库；finalText 同理，它是本轮 run 的返回值。
       * 逐帧成本只有一次 filter/map/join + 一次数组浅拷贝，不碰 React。
       */
      const captureBlocks = () => {
        finalText = localBlocks
          .filter((b): b is { type: 'text'; content: string } => b.type === 'text')
          .map((b) => b.content)
          .join('');
        streamCaptureRef.current = { text: finalText, blocks: [...localBlocks] };
      };

      /** 真正推给 React 的那两个 setState（React 19 自动合批 → 一次重渲染）。 */
      const paintBlocks = () => {
        setCurrentAssistantBlocks([...localBlocks]);
        setStreamingText(finalText);
      };

      const clearLivePaintTimer = () => {
        if (livePaintTimer) {
          clearTimeout(livePaintTimer);
          livePaintTimer = null;
        }
      };

      /** 立刻画 + 重置合帧窗口。用于「不能等」的帧（见 syncBlocks(immediate) 的调用点）。 */
      const paintNow = () => {
        clearLivePaintTimer();
        livePaintPending = false;
        paintBlocks();
      };

      /** 把合帧窗口里攒着没画的内容补画出来（没攒东西 = 空操作）。出口兜底用。 */
      const flushLivePending = () => {
        clearLivePaintTimer();
        if (!livePaintPending) return;
        livePaintPending = false;
        paintBlocks();
      };

      /** 实时帧的绘制调度：冷却窗口内只记账，窗口到点再画。 */
      const scheduleLivePaint = () => {
        if (livePaintTimer) {
          livePaintPending = true;
          return;
        }
        // leading edge：空闲后的第一帧立刻出，随后进入 100ms 冷却
        livePaintPending = false;
        paintBlocks();
        const tick = () => {
          if (!livePaintPending) {
            livePaintTimer = null; // 窗口内没有新帧 → 回到空闲，下一帧又走 leading edge
            return;
          }
          livePaintPending = false;
          paintBlocks();
          livePaintTimer = setTimeout(tick, LIVE_PAINT_MS);
        };
        livePaintTimer = setTimeout(tick, LIVE_PAINT_MS);
      };

      const applyBlocksToState = () => {
        captureBlocks();
        paintNow();
      };

      const clearReplayQuietTimer = () => {
        if (replayQuietTimer) {
          clearTimeout(replayQuietTimer);
          replayQuietTimer = null;
        }
      };

      /** 把攒着的回放内容画出来（没攒东西就是空操作）。 */
      const flushReplayPending = () => {
        clearReplayQuietTimer();
        if (!replayPending) return;
        replayPending = false;
        replayPendingCount = 0;
        applyBlocksToState();
      };

      /**
       * 事件处理器统一调它。回放帧只记账不渲染；实时帧逐帧记账、绘制按 100ms 合帧。
       *
       * `immediate`：绕过合帧窗口立刻画。只给「等不了」的帧用 —— 判据是**这一帧改的不是内容
       * 而是结构或用户可操作性**（定格当前回合、弹安全确认、整轮结束）。纯内容增长一律走合帧。
       */
      const syncBlocks = (immediate = false) => {
        if (!currentFrameIsReplay) {
          // 实时帧：记账逐帧，绘制合帧（攒着的回放内容已在 localBlocks 里，这一次就一起出来了）
          clearReplayQuietTimer();
          replayPending = false;
          replayPendingCount = 0;
          captureBlocks();
          if (immediate) paintNow();
          else scheduleLivePaint();
          return;
        }
        replayPending = true;
        replayPendingCount += 1;
        if (replayPendingCount >= REPLAY_FLUSH_FRAMES) {
          flushReplayPending();
          return;
        }
        // 防抖：每来一帧就把「安静期」推后，整串回放期间一次都不画
        clearReplayQuietTimer();
        replayQuietTimer = setTimeout(flushReplayPending, REPLAY_QUIET_MS);
      };

      const findLastToolBlockByIndex = (index: number): number => {
        for (let i = localBlocks.length - 1; i >= 0; i--) {
          const b = localBlocks[i];
          if (b.type === 'tool' && b.index === index) return i;
        }
        return -1;
      };

      const appendThinkingChunk = (chunk: string) => {
        if (!chunk) return;
        const lastIdx = localBlocks.length - 1;
        const last = localBlocks[lastIdx];
        if (last && last.type === 'thinking' && !last.closed) {
          // 必须替换成新对象（而非原地 += content）：ThinkingBlockView 是 React.memo，
          // 同引用会被 shallow compare 跳过 → 只显示第一个 token。
          localBlocks[lastIdx] = { ...last, content: last.content + chunk };
        } else {
          localBlocks.push({
            type: 'thinking',
            content: chunk,
            closed: false,
            startedAt: Date.now(),
          });
        }
        syncBlocks();
      };

      const closeOpenThinking = () => {
        const lastIdx = localBlocks.length - 1;
        const last = localBlocks[lastIdx];
        if (last && last.type === 'thinking' && !last.closed) {
          localBlocks[lastIdx] = { ...last, closed: true };
          syncBlocks();
        }
      };

      let historyRequested = 0;
      let historyApplied = 0;
      const onEvent = (event: ChatStreamEvent, meta?: ChatStreamFrameMeta) => {
        if ((event as {type?:string}).type === 'input_accepted') {
          const receipt = (event as unknown as {receipt:{client_msg_id:string}}).receipt;
          if (receipt?.client_msg_id) acceptedInputIdsRef.current.add(receipt.client_msg_id);
          setDirectInputs(current => current.map(i => i.id === receipt.client_msg_id ? {...i,pending:false,local_pending:false} : i));
          return;
        }
        /* 本帧是不是回放段：syncBlocks 据此决定「攒着」还是「立刻画」。
           缺省当实时处理 —— 老行为，宁可多渲染也不会漏画。 */
        currentFrameIsReplay = meta?.replayed === true;
        thinkingHeartbeat.onEvent(event as unknown as ThinkingHeartbeatEventPayload, {
          replayed: currentFrameIsReplay,
        });
        /* 回放→实时的交界：在这里就把攒着的画出来，不能等某个实时帧恰好调 syncBlocks。
           像 usage / v2_run 这类帧不碰 blocks，若只在 syncBlocks 里 flush，回放内容会一直
           挂着不显示，直到下一个内容帧或流结束。 */
        if (!currentFrameIsReplay) flushReplayPending();
        /* Phase 4 reload-pending：必须在所有 early return（v2_run / 错误 / etc）之前处理。
           reload reconnect 后 buffer replay 第一条往往是 v2_run，会被下面 early return 吞掉，
           如果 setReloadPending(false) 放后面就永远清不掉 banner。 */
        if ('type' in event && event.type === 'v2_reload_pending') {
          reloadPendingRef.current = true;
          setReloadPending(true);
          return;
        }
        /* 只在 banner 真亮着时才写状态。这里每帧都跑，无条件 setState 会把整棵 ChatScreen
           推着一帧重渲染一次（见 reloadPendingRef 声明处）。判定读 ref 不读 state：闭包里的
           reloadPending 是陈旧的。 */
        if (reloadPendingRef.current) {
          reloadPendingRef.current = false;
          setReloadPending(false);
        }
        if ('type' in event && event.type === 'v2_run') return;
        if ('conversation_id' in event && event.conversation_id) {
          streamTargetRef.current = event.conversation_id;
          setConversationId(event.conversation_id);
          conversationIdRef.current = event.conversation_id;
        }
        const e = event as unknown as { type?: string; title?: string };
        if (e.type === 'conversation_title' && typeof e.title === 'string') {
          setConversationTitle(e.title);
        }
        if (e.type === 'usage') {
          const ev = event as { usage_stats?: UsageStats; usage_run?: UsageRun };
          if (ev.usage_stats) setUsageStats(ev.usage_stats);
          if (ev.usage_run) {
            const run = ev.usage_run;
            setUsageRuns((prev) => {
              const ix = prev.findIndex((x) => x.run_id === run.run_id);
              // 同一条 run 的 usage 会被反复推送；内容没变就返回 prev 让 React bail out，
              // 否则每个 usage 帧都新建数组 → 必然重渲染整棵 ChatScreen。
              if (ix >= 0 && usageRunEqual(prev[ix], run)) return prev;
              const ur = [...prev];
              if (ix >= 0) ur[ix] = run;
              else ur.push(run);
              return ur;
            });
          }
        }
        /* 协同布局帧（agent 刚读/写了文档或任务 → 服务端开对应工作区）。
           线上两种 mode 的 delta **都**是 type='cowriter_layout'，具体看 layout.layout_mode；
           coplanner_layout 一并认，是为防服务端哪天按 ProductEvent 的 kind 命名下发。 */
        if (e.type === 'cowriter_layout' || e.type === 'coplanner_layout') {
          applyCollabLayoutEvent(event);
        }
        if ('error' in event && event.error) throw new Error(String(event.error));
        if ('type' in event) {
          if (event.type === 'prefill_progress') return;
          if (event.type === 'llm_call_start') {
            if (!currentFrameIsReplay) setStreamStatus('thinking');
            return;
          }
          if (event.type === 'llm_call_end') {
            closeOpenThinking();
            return;
          }
          if (event.type === 'step_complete') {
            closeOpenThinking();
            stepStartBlocksIdx = localBlocks.length;
            if (!currentFrameIsReplay) setStreamStatus('thinking');
            return;
          }
          if (event.type === 'v2_step_rollback' || event.type === 'llm_retrying') {
            closeOpenThinking();
            if (stepStartBlocksIdx < localBlocks.length) {
              localBlocks.splice(stepStartBlocksIdx);
              syncBlocks();
            }
            if (!currentFrameIsReplay) setStreamStatus('thinking');
            return;
          }
          if (event.type === 'thinking') setStreamStatus('thinking');
          if (event.type === 'thinking_delta') {
            setStreamStatus('thinking');
            const ev = event as { content?: string };
            appendThinkingChunk(typeof ev.content === 'string' ? ev.content : '');
          }
          if (event.type === 'checking_tools') setStreamStatus('checking_tools');
          if (event.type === 'tool_call_start') {
            closeOpenThinking();
            const idx = event.index ?? 0;
            const name = String(event.name || '');
            const i = findLastToolBlockByIndex(idx);
            const existingCompleted = i >= 0 && localBlocks[i].type === 'tool' && localBlocks[i].status === 'completed';
            if (i >= 0 && !existingCompleted) {
              localBlocks[i] = {
                ...localBlocks[i],
                type: 'tool',
                index: idx,
                tool_name: name,
                status: 'pending',
                arguments: '',
                streaming_content: '',
              } as StreamBlock;
            } else {
              localBlocks.push({ type: 'tool', index: idx, tool_name: name, status: 'pending', arguments: '', streaming_content: '' });
            }
            syncBlocks();
          }
          if (event.type === 'tool_call_delta') {
            const idx = event.index ?? 0;
            const delta = event.arguments_delta ?? '';
            const i = findLastToolBlockByIndex(idx);
            if (i >= 0 && localBlocks[i].type === 'tool') {
              localBlocks[i] = { ...localBlocks[i], arguments: (localBlocks[i].arguments || '') + delta };
              syncBlocks();
            }
          }
          if (event.type === 'tool_call_ready') {
            const idx = event.index ?? 0;
            const name = String(event.name || '');
            const args = event.arguments ?? '{}';
            const i = findLastToolBlockByIndex(idx);
            // 同 index 的上一块已完成（跨 step 复用 0 基 index）→ 新建块而非覆盖；
            // 自动桥接的合成 tool_call 无前置 tool_call_start，仅发 ready，正需此分支（否则会盖掉上一步的卡）。
            const existingCompleted = i >= 0 && localBlocks[i].type === 'tool' && localBlocks[i].status === 'completed';
            if (i >= 0 && localBlocks[i].type === 'tool' && !existingCompleted) {
              localBlocks[i] = { ...localBlocks[i], tool_name: name, arguments: args, status: 'waiting' };
            } else {
              localBlocks.push({ type: 'tool', index: idx, tool_name: name, status: 'waiting', arguments: args, streaming_content: '' });
            }
            syncBlocks();
          }
          if (event.type === 'tool_call_executing') {
            const idx = event.index ?? 0;
            const i = findLastToolBlockByIndex(idx);
            if (i >= 0 && localBlocks[i].type === 'tool') {
              localBlocks[i] = { ...localBlocks[i], status: 'running' };
              setStreamStatus('tool_running');
              syncBlocks();
            }
          }
          if (event.type === 'tool_call_done') {
            const idx = event.index ?? 0;
            const i = findLastToolBlockByIndex(idx);
            if (i >= 0 && localBlocks[i].type === 'tool') {
              localBlocks[i] = { ...localBlocks[i], status: 'completed' };
              setStreamStatus('tool_result');
              syncBlocks();
            }
          }
          if (event.type === 'tool_start') {
            setStreamStatus('tool_running');
            const name = String(event.tool_name || 'unknown');
            const idx = (event as { index?: number }).index;
            if (typeof idx === 'number') {
              const i = findLastToolBlockByIndex(idx);
              const existingCompleted = i >= 0 && localBlocks[i].type === 'tool' && localBlocks[i].status === 'completed';
              if (i >= 0 && !existingCompleted && localBlocks[i].type === 'tool') {
                localBlocks[i] = { ...localBlocks[i], tool_name: name, arguments: event.arguments, status: 'running', streaming_content: '' };
              } else {
                localBlocks.push({ type: 'tool', index: idx, tool_name: name, status: 'running', arguments: event.arguments, streaming_content: '' });
              }
            } else {
              let updated = false;
              for (let i = 0; i < localBlocks.length; i++) {
                const b = localBlocks[i];
                if (b.type === 'tool' && b.tool_name === name && b.status !== 'completed') {
                  localBlocks[i] = { ...b, status: 'running', arguments: event.arguments, streaming_content: '' };
                  updated = true;
                  break;
                }
              }
              if (!updated) {
                localBlocks.push({ type: 'tool', tool_name: name, status: 'running', arguments: event.arguments, streaming_content: '' });
              }
            }
            syncBlocks();
          }
          if (event.type === 'tool_stream') {
            const name = String(event.tool_name || 'local_cursor_agent');
            const chunk = typeof (event as { chunk?: string }).chunk === 'string' ? (event as { chunk: string }).chunk : '';
            if (chunk) {
              for (let i = localBlocks.length - 1; i >= 0; i--) {
                const b = localBlocks[i];
                if (b.type === 'tool' && b.tool_name === name && b.status === 'running') {
                  const cur = b.streaming_content ?? '';
                  localBlocks[i] = { ...b, streaming_content: cur + chunk };
                  break;
                }
              }
              syncBlocks();
            }
          }
          if (event.type === 'tool_result_chunk') {
            const idx = event.index ?? 0;
            const i = findLastToolBlockByIndex(idx);
            if (i >= 0 && localBlocks[i].type === 'tool') {
              const result = mergeToolResultChunk(localBlocks[i].result, {
                patches: event.patches,
                stdout_append: event.stdout_append,
                set: event.set,
                readings_by_url: event.readings_by_url,
                pages_by_url: event.pages_by_url,
              });
              localBlocks[i] = { ...localBlocks[i], result };
              syncBlocks();
            }
          }
          if (event.type === 'tool_result') {
            setStreamStatus('tool_result');
            // 续起完成信号：apply_resume 注入挂起工具结果后发的 tool_result 带 resumed+tool_call_id。据此把
            // messages 里「那条挂起/提交中的工具卡」按 tool_call_id 精确置 completed（挂起工具卡在 messages 里、
            // 不在本 stream 的 localBlocks，故直接 setMessages），修「点允许后一直卡在提交中」。
            if (event.resumed && event.tool_call_id) {
              const tcid = String(event.tool_call_id);
              const isSuspended = (s: string) =>
                s === 'awaiting_authorization' || s === 'awaiting_confirmation' || s === 'confirming';
              const patchB = (b: ToolBlock): ToolBlock => {
                if (b?.type !== 'tool' || String(b.tool_call_id || '') !== tcid) return b;
                const isAskResumed = String(b.tool_name || '') === 'ask_user_question' && event.result !== undefined;
                if (isSuspended(b.status) || isAskResumed) {
                  return { ...b, status: 'completed', result: event.result as ToolBlock['result'], auth_request: undefined };
                }
                return b;
              };
              setCurrentAssistantBlocks((prev) => prev.map((b) => patchB(b as ToolBlock)));
              setMessages((prev) =>
                prev.map((msg) => {
                  const blocks = (msg as { blocks?: ToolBlock[] }).blocks;
                  if (!Array.isArray(blocks)) return msg;
                  return { ...msg, blocks: blocks.map(patchB) };
                }),
              );
            }
            const name = event.tool_name;
            if (name === 'open_tool_packages' || name === 'close_tool_packages') {
              setOpenedToolPackages((prev) =>
                applyToolPackageNavResultToOpened(prev, name, event.result),
              );
            }
            const idx = (event as { index?: number }).index;
            if (typeof idx === 'number') {
              const i = findLastToolBlockByIndex(idx);
              if (i >= 0 && localBlocks[i].type === 'tool') {
                localBlocks[i] = { ...localBlocks[i], status: 'completed', result: event.result };
              }
            } else {
              for (let i = localBlocks.length - 1; i >= 0; i--) {
                const b = localBlocks[i];
                if (b.type === 'tool' && b.tool_name === name) {
                  localBlocks[i] = { ...b, status: 'completed', result: event.result };
                  break;
                }
              }
            }
            syncBlocks();
          }
          if ((event as { type?: string }).type === 'user_injection') {
            // P2 用户「立刻穿插」流式推来 → 内联进当前工作块
            const ev = event as {content?: unknown; metadata?: Record<string, unknown>; _msg_id?: string; client_msg_id?: string};
            localBlocks.splice(0, localBlocks.length, ...upsertInjection(localBlocks, {...ev, ...flopsRefsForView(ev.metadata)}));
            syncBlocks();
            setLiveInjections((p) => reconcileInjections(p, [ev]));
          }
          if ((event as { type?: string }).type === 'task_event') {
            // 后台任务事件：trigger 作为独立 role='task_event' 气泡并去重，injection 内联进当前工作块
            const ev = event as { _msg_id?: string; content?: string; task_event?: TaskEventPayload; arrival?: string };
            if (ev.arrival === 'trigger' && ev.task_event) {
              const notifId = (ev.task_event as unknown as Record<string, unknown>)?.notification_id;
              const stableId =
                ev._msg_id ||
                (typeof notifId === 'string' && notifId ? `task-event-${notifId}` : undefined);
              const localCard: ChatMessage = {
                role: 'task_event',
                _msg_id: stableId,
                content: typeof ev.content === 'string' ? ev.content : '',
                task_event: ev.task_event,
                arrival: 'trigger',
              };
              setMessages((prev) => {
                const idx = stableId
                  ? prev.findIndex((m) => m.role === 'task_event' && m._msg_id === stableId)
                  : -1;
                if (idx >= 0) {
                  return prev.map((m, i) => (i === idx ? { ...m, ...localCard } : m));
                }
                return [...prev, localCard];
              });
            } else {
              localBlocks.push({
                type: 'task_event',
                task_event: ev.task_event ?? null,
                content: typeof ev.content === 'string' ? ev.content : '',
                arrival: 'injection',
              });
              syncBlocks();
            }
          }
          if ((event as { type?: string }).type === 'send_queue_trigger') {
            // P2：流式中途消费待发队首作为 trigger 用户回合 → 定格当前 assistant 回合 + 加 user 气泡
            //      + 重置流式累积块（done 再 reload 纠正）+ 移除已消费待发条
            const ev = event as { content?: unknown; metadata?: Record<string, unknown> };
            const assistantBlocks = [...localBlocks];
            const assistantText = finalText;
            if (assistantBlocks.length > 0 || assistantText.trim()) {
              setMessages((prev) => [
                ...prev,
                {
                  role: 'assistant',
                  content: assistantText.trim() || '(empty response)',
                  blocks: assistantBlocks.length ? assistantBlocks : undefined,
                  incompleteStream: true,
                },
              ]);
            }
            const delivered = rawMessagesToLocal([
              { role: 'user', content: ev.content, metadata: ev.metadata } as ConversationMessage,
            ]);
            setMessages(prev => {
              const id = ev.metadata?.client_msg_id;
              return id && prev.some(message => message.client_msg_id === id)
                ? prev
                : [...prev, ...delivered];
            });
            localBlocks.length = 0;
            stepStartBlocksIdx = 0;
            /* immediate：这一帧把当前回合定格成一条 assistant 消息 + 清空流式气泡。两件事必须
               同一次提交里生效，否则合帧窗口内会出现「消息里一份、气泡里还留着一份」的重影。 */
            syncBlocks(true);
            setSendQueue((q) => q.filter((it) => it.id !== ev.metadata?.client_msg_id));
          }
          if (event.type === 'history_revision') {
            const cid = String(event.conversation_id || streamTargetRef.current || '').trim();
            if (cid && cid === conversationIdRef.current && session) {
              const revision = ++historyRequested;
              const refresh = getConversation(session, cid, CHAT_MESSAGES_INITIAL_LIMIT, false, opts.signal)
                .then(({ conversation, messagesWindow }) => {
                  if (streamClosed || revision < historyApplied ||
                      conversationIdRef.current !== cid || opts.signal.aborted) return;
                  historyApplied = revision;
                  applyConversationUsageState(conversation, messagesWindow);
                  const raw = Array.isArray(conversation.messages) ? conversation.messages : [];
                  const runId = resumeCursorRef.current?.runId || conversation.active_chat_v2_run_id;
                  const local = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
                  if (messageAreaRef.current?.isAtBottom()) messageAreaRef.current.armOnce();
                  setMessages(runId ? truncateMessagesAfterLastUser(local, runId) : local);
                })
                .catch(() => {});
              if (event.before_output) return refresh;
            }
          }
          if (event.type === 'safety_confirmation_required') {
            setStreamStatus('awaiting_safety_confirmation');
            const name = event.tool_name;
            let updated = false;
            // 优先按 index 精准命中，避免并行多工具时落到错的卡上；老服务端不带 index 时回退按 tool_name 找
            let attachedIdx = -1;
            if (typeof event.index === 'number') {
              const ix = findLastToolBlockByIndex(event.index);
              if (ix >= 0) attachedIdx = ix;
            }
            if (attachedIdx < 0) {
              for (let i = localBlocks.length - 1; i >= 0; i--) {
                const b = localBlocks[i];
                if (b.type === 'tool' && b.tool_name === name) {
                  attachedIdx = i;
                  break;
                }
              }
            }
            if (attachedIdx >= 0) {
              const b = localBlocks[attachedIdx];
              if (b.type === 'tool') {
                const merged = mergeToolBlockResultForSafetyEvent(b.result, event);
                localBlocks[attachedIdx] = {
                  ...b,
                  status: 'awaiting_confirmation',
                  arguments: event.command ?? (event as { arguments?: string }).arguments,
                  review_id: event.review_id,
                  conversation_id: event.conversation_id || streamTargetRef.current,
                  review: event.review,
                  command: event.command,
                  cwd: event.cwd,
                  result: merged as ToolBlock['result'],
                };
                updated = true;
              }
            }
            if (!updated) {
              localBlocks.push({
                type: 'tool',
                tool_name: name,
                status: 'awaiting_confirmation',
                review_id: event.review_id,
                conversation_id: event.conversation_id || streamTargetRef.current,
                review: event.review,
                command: event.command,
                cwd: event.cwd,
              });
            }
            /* immediate：安全确认卡是要用户点的，整轮 run 就阻塞在这儿等，不进合帧队列排队。 */
            syncBlocks(true);
          }
          if (event.type === 'tool_authorization_required') {
            // 批量标题解密 / 档B对话访问授权：把授权请求挂到触发它的工具 block（list_conversations /
            // request_conversation_access），置 status=awaiting_authorization + auth_request，按钮内嵌进该卡。
            const authReq = {
              kind: (event.authorization_kind === 'access' ? 'access' : 'titles') as 'access' | 'titles',
              // send=写授权（subagent_continue 向无钥加密对话发消息）/ read=读授权：只切文案，决策仍走 access。
              action: (event.authorization_action === 'send' ? 'send' : 'read') as 'send' | 'read',
              request_id: String(event.request_id || ''),
              requester_conversation_id: String(event.requester_conversation_id || ''),
              count: Number(event.count || 0),
              target_ids: Array.isArray(event.target_ids) ? event.target_ids.map(String) : [],
              target_conversation_id: String(event.target_conversation_id || ''),
              reason: String(event.reason || ''),
            };
            if (authReq.request_id) {
              let attachedIdx = -1;
              if (typeof event.index === 'number') {
                const ix = findLastToolBlockByIndex(event.index);
                if (ix >= 0) attachedIdx = ix;
              }
              if (attachedIdx < 0) {
                for (let i = localBlocks.length - 1; i >= 0; i--) {
                  const b = localBlocks[i];
                  if (b.type === 'tool' && b.tool_name === event.tool_name) {
                    attachedIdx = i;
                    break;
                  }
                }
              }
              if (attachedIdx >= 0) {
                const b = localBlocks[attachedIdx];
                if (b.type === 'tool') {
                  localBlocks[attachedIdx] = { ...b, status: 'awaiting_authorization', auth_request: authReq, authorization_error: '' };
                  syncBlocks(true);
                }
              }
            }
          }
        }
        /* 兜底「OpenAI 风格无 type 字段的原始 chunk = 正文 text」路径；
           有 type 的事件（thinking_delta / tool_* / 等）已在上面的 if ('type' in event) 分支处理完，
           不能落到这里——否则 thinking_delta 会被当成正文，正文流被 closeOpenThinking 打散成
           每个 delta 一段的鬼畜版式（且 thinking 块立刻被关闭 → 短思考默认隐藏 → 看不见）。 */
        if (!('type' in event) && 'content' in event && typeof event.content === 'string' && event.content.length > 0) {
          setStreamStatus('streaming_text');
          closeOpenThinking();
          const last = localBlocks[localBlocks.length - 1];
          if (last && last.type === 'text') {
            last.content += event.content;
          } else {
            localBlocks.push({ type: 'text', content: event.content });
          }
          syncBlocks();
        }
        if ('done' in event && event.done === true) {
          streamDone = true;
          closeOpenThinking();
          /* 整轮结束：把合帧窗口里最后那点内容立刻落地。等 100ms 到点也能出来，但 done 之后
             紧跟着就是 setMessages 定格 + setLoading(false)，晚一拍会让气泡先短一截再补上。
             回放段的 done 不在这儿画 —— 那是「整轮都是回放」的情形，照旧由 finally 里的
             flushReplayPending 一次性出，免得把攒好的回放拆成两次绘制。 */
          if (!currentFrameIsReplay) paintNow();
        }
      };

      /** 与 FlopsWeb Chat.jsx 一致：用本轮固定的 convId 判断存活；勿与 streamTargetRef 比（首包前 ref 可能尚未随 setState 同步） */
      const streamSessionConvId = opts.convId;
      /** 加密 agent 时，把 bound_agent_id + k_agent_blob 喂给 streamChatV2Loop，
       *  让它自动派生 K_agent 并拼 k_agent_wire（server 强制 400 兜底）。 */
      const _meta = conversationMetaRef.current;
      const _aid = String(_meta?.bound_agent_id || _meta?.agent_profile?.agent_id || '').trim();
      const _agentEnc =
        _aid && _meta?.agent_profile?.encrypted
          ? {
              agentId: _aid,
              kAgentBlobB64: _meta.agent_profile.k_agent_blob ?? null,
            }
          : undefined;
      try {
        await streamChatV2Loop(session, streamTargetRef.current, opts.start, onEvent, opts.signal, {
          isAlive: () => conversationIdRef.current === streamSessionConvId && !opts.signal.aborted,
          agentEncryption: _agentEnc,
          initialReplayFrom: opts.initialReplayFrom,
          /* 记住「这轮 run 收到哪儿了」，供切后台 / 切页面再回来时续流。每帧都调，只写 ref
             不 setState。卸载时再由 cleanup 把它连同 blocks 一起落进模块级快照。 */
          onCursorAdvance: (runId, cursor) => {
            resumeCursorRef.current = { runId, cursor };
          },
        });
      } finally {
        streamClosed = true;
        thinkingHeartbeat.dispose();
        setTrailingThinkingText(null);
        /* 兜底 flush：整轮全是回放（run 已跑完、末尾直接 done）时永远等不到「实时帧」那个
           交界，攒着的内容就画不出来。done / cancelled / reader 结束 / abort / 抛错 —— 所有
           出口都会走到这里，统一补一次。没攒东西时是空操作。 */
        flushReplayPending();
        /* 实时段合帧窗口同理：abort / 抛错 / reader 断开都可能停在「攒了没画」的一刻，
           而且必须在这里把 timer 清掉 —— 否则组件已经走人了还留一发 setState 定时器。 */
        flushLivePending();
      }

      return { streamDone, finalText, localBlocks, lastConvId: streamTargetRef.current };
    },
    [session, applyConversationUsageState, applyCollabLayoutEvent]
  );

  // ---- P2 待发队列：agent 在跑时回车发消息 → 排队（不打断当前 run）/ 立刻穿插 ----
  const _extractQueueText = useCallback((content: unknown): string => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(
          (p): p is { type: string; text: string } =>
            !!p && typeof p === 'object' && (p as { type?: string }).type === 'text' &&
            typeof (p as { text?: unknown }).text === 'string',
        )
        .map((p) => p.text)
        .join('');
    }
    return '';
  }, []);
  const fetchSendQueue = useCallback(
    async (cid?: string) => {
      const id = String(cid || conversationIdRef.current || '').trim();
      if (!id || !session) return;
      try {
        const items = await getSendQueue(session, id);
        if (String(conversationIdRef.current || '').trim() !== id) return;
        const active = loadingRef.current;
        const remoteInjections = active
          ? items.filter((m) => m.arrival === 'injection' && !m.direct_input && !(m.metadata as { supersede_suspension?: boolean } | undefined)?.supersede_suspension)
          : [];
        const remoteQueued = active
          ? items.filter((m) => m.arrival !== 'injection' || m.direct_input || Boolean((m.metadata as { supersede_suspension?: boolean } | undefined)?.supersede_suspension))
          : items;
        setSendQueue(current => {
          const ids = new Set(items.map(i => i.id));
          return [...remoteQueued.map(m => ({...m,text:_extractQueueText(m.content)})),...current.filter(i => (i.pending || i.local_pending) && !ids.has(i.id))];
        });
        if (active) {
          setLiveInjections(current => {
            const incomingIds = new Set(remoteInjections.map(i => i.id));
            const preserved = current.filter(i => i.pending && !incomingIds.has(i.id));
            return [
              ...remoteInjections.map(m => ({
                id: m.id,
                text: _extractQueueText(m.content),
                content: m.content,
                metadata: m.metadata,
                images: extractInjectionImages(m.content, m.metadata),
                attachments: injectionAttachments(m),
                pending: false,
              })),
              ...preserved,
            ];
          });
        }
      } catch (e) {
        setQueueNotice(e instanceof Error ? e.message : String(e));
      }
    },
    [session, _extractQueueText],
  );

  /* ==================== 语音听写（实时 ASR → composer pending 灰字） ====================
     mic 按钮 tap-to-toggle：idle ↔ recording。点第二下立刻回 idle（mic 图标），不留中间态；
     session.stop() 只是发 finish 后在后台等服务端最终结果，onDone 到达时再把 pending commit
     成正式内容——这段"后台定稿"不再用一个可见状态表示，避免图标闪一下三个点。
     onResult 把累计文本整体写进 native pending（灰字，不进 composerDoc、不触发 onChangeContent）；
     onDone 把 pending commit 成正式内容；onError 也 commit 已识别部分（别让用户白说）+ 弹提示；
     cancel 丢弃 pending。发送 / 清空 composer 前若有进行中的听写先 cancel。 */
  type DictationState = 'idle' | 'recording';
  const [dictationState, setDictationState] = useState<DictationState>('idle');
  const dictationSessionRef = useRef<VoiceDictationSession | null>(null);
  const [dictationError, setDictationError] = useState('');
  const dictationErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 实时麦克风振幅（0~1 归一化 RMS）：onAmplitude 每 ~100ms 一拍，withTiming 插值后驱动 micPulseStyle。 */
  const micAmplitude = useSharedValue(0);
  /** 用户长按 mic 选中的麦克风源：'auto'（按连接情况自动）、'builtin'（iPhone 内置）、'headset'（耳机）。 */
  const preferredMicSource = useRef<'auto' | 'builtin' | 'headset'>('auto');
  const [currentMicSource, setCurrentMicSource] = useState<'auto' | 'builtin' | 'headset'>('auto');

  const flashDictationError = useCallback((message: string) => {
    setDictationError(message);
    if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    dictationErrorTimerRef.current = setTimeout(() => setDictationError(''), 4000);
  }, []);

  /** 打断进行中的听写：拆会话 + 丢弃 native pending 灰字 + 回 idle。返回被打断时的 pending 纯文本
   *  （取自 session.lastText，同步、无 React state 延迟），供发送路径把它并进消息 content。
   *  无会话时返回空串。幂等。 */
  const cancelActiveDictation = useCallback((): string => {
    const s = dictationSessionRef.current;
    const pending = s ? s.lastText : '';
    dictationSessionRef.current = null;
    if (s) s.cancel();
    composerAdapterRef.current?.cancelDictation();
    setDictationPendingText('');
    setDictationState('idle');
    return pending;
  }, []);

  /** commit native pending 灰字，RN 镜像的清空推迟到 committed 内容随 onChange 回进
   *  composerDoc 的那一渲染批（见 handleComposerDocChange）。立即清会闪帧：commit 是
   *  异步 native 命令，中间帧镜像和 doc 双双为空 → tall 闪回 short 再弹回。
   *  300ms 兜底防 native 不回 onChange（无 pending 灰字时 commitDictation 不 emit）。 */
  const commitDictationAndClearMirror = useCallback(() => {
    dictationCommitInFlightRef.current = true;
    composerAdapterRef.current?.commitDictation();
    setTimeout(() => {
      if (!dictationCommitInFlightRef.current) return;
      dictationCommitInFlightRef.current = false;
      setDictationPendingText('');
    }, 300);
  }, []);

  /** adapter onChange：native 内容为 truth 反向同步进 composerDoc。若有听写 commit 在途，
   *  同一渲染批里清 pending 镜像——doc 已含 committed 文本，composerTall 无缝接力不闪帧。 */
  const handleComposerDocChange = useCallback((doc: SlateDocument) => {
    if (!composerAccessRef.current.edit) return;
    const pillKeys = (d: SlateDocument) =>
      d.flatMap(p =>
        p.children
          .filter(n => (n as Record<string, unknown>).type === 'ref-pill')
          .map(n => String((n as Record<string, unknown>).refKey || '')),
      ).join('\0');
    const pillsChanged = pillKeys(doc) !== pillKeys(composerDocRef.current);
    composerDocRef.current = doc;
    setComposerDoc(doc);
    updateComposerDraft(
      draftFromEditorState(doc, composerRefDataByKeyRef.current, pendingAttachmentsRef.current),
      { immediate: pillsChanged },
    );
    if (dictationCommitInFlightRef.current) {
      dictationCommitInFlightRef.current = false;
      setDictationPendingText('');
    }
  }, [updateComposerDraft]);

  /** 长按 mic（仅 idle 时）：Bottom Sheet 弹出音频输入源选择器。
   *  无耳机时也弹（仅「手机/iPhone 麦克风」一项），确保长按始终有反馈。 */
  const [micSourceSheetOpen, setMicSourceSheetOpen] = useState(false);
  const [micSourceSheetOptions, setMicSourceSheetOptions] = useState<ModelSelectOption[]>([]);
  const micSourceOptions = useRef<ModelSelectOption[]>([
    {
      label: Platform.OS === 'ios' ? 'iPhone 麦克风' : '手机麦克风',
      value: 'builtin', subtitle: '', icon: 'phone-portrait-outline',
    },
    { label: '耳机麦克风', value: 'headset', subtitle: '', icon: 'headset-outline' },
  ]);
  const onMicLongPress = useCallback(() => {
    if (dictationState !== 'idle') return;
    const openSheet = () => {
      AudioManager.getDevicesInfo().then((info: any) => {
        // 每次按连接情况新建选项数组（不 mutate 模板）；文案只说麦克风输入，别让用户误以为在选输出
        const [builtin, headset] = micSourceOptions.current;
        let sheetOpts: ModelSelectOption[];
        // 开 sheet 前同步当前选中值：'auto' 的实际行为就是 builtin（A2DP 分离），✓ 落在内置麦上
        const pref = preferredMicSource.current;
        let cur: 'builtin' | 'headset' = pref === 'auto' ? 'builtin' : pref;
        if (Platform.OS === 'android') {
          // Android 端 getDevicesInfo 的 currentInputs/currentOutputs 恒为空数组，只能看
          // availableInputs；字段是 type（人话字符串），USB / LE Audio 耳机映射不全落在
          // "Other (n)"（22=USB_HEADSET、11=USB_DEVICE、26=BLE_HEADSET）
          const ins: any[] = info?.availableInputs || [];
          const bt = ins.find((d: any) => d.type === 'Bluetooth SCO' || d.type === 'Other (26)');
          const wired = ins.find((d: any) =>
            d.type === 'Wired Headset' || d.type === 'Other (22)' || d.type === 'Other (11)');
          if (bt) {
            sheetOpts = [
              { ...builtin, subtitle: '保持耳机播放的同时用手机麦克风讲话' },
              { ...headset, label: `${bt.name} 麦克风`, subtitle: '用耳机同时播放和讲话' },
            ];
          } else if (wired) {
            // 有线插上系统强制走耳机麦、钉不回内置麦（Oboe 跟随默认路由），降级只出单项
            sheetOpts = [{ ...headset, label: '有线耳机麦克风', subtitle: '已插入有线耳机，播放和讲话都走耳机' }];
            cur = 'headset';
          } else {
            sheetOpts = [{ ...builtin }];
            cur = 'builtin';
          }
        } else {
          const outs: any[] = info?.currentOutputs || [];
          const bt = outs.find((o: any) =>
            o.category === 'BluetoothA2DPOutput' || o.category === 'BluetoothA2DP' || o.category === 'BluetoothHFP');
          const wired = outs.find((o: any) =>
            o.category === 'Headphones' || o.category === 'Headset' || o.category === 'USBAudio');
          if (bt) {
            sheetOpts = [
              { ...builtin, subtitle: '保持耳机播放的同时用手机麦克风讲话' },
              { ...headset, label: `${bt.name} 麦克风`, subtitle: '用耳机同时播放和讲话' },
            ];
          } else if (wired) {
            sheetOpts = [
              { ...builtin, subtitle: '保持耳机播放的同时用手机麦克风讲话' },
              { ...headset, label: '有线耳机麦克风', subtitle: '用耳机同时播放和讲话' },
            ];
          } else {
            // 无耳机也弹：仅「iPhone 麦克风」单项，长按始终有反馈
            sheetOpts = [{ ...builtin }];
          }
        }
        setCurrentMicSource(cur);
        setMicSourceSheetOptions(sheetOpts);
        setMicSourceSheetOpen(true);
      }).catch(() => {});
    };
    if (!Keyboard.isVisible()) {
      openSheet();
      return;
    }
    // composer 是原生 FlowDocInputView，Keyboard.dismiss() 找不到 first responder（见
    // dismissComposer 注释），必须 native blur 收键盘；收起是硬件动画（~250ms），
    // 用 keyboardDidHide 精确等它结束再弹 sheet（600ms 兜底），否则 sheet 被键盘压住。
    let opened = false;
    const openOnce = () => {
      if (opened) return;
      opened = true;
      sub.remove();
      clearTimeout(fallback);
      openSheet();
    };
    const sub = Keyboard.addListener('keyboardDidHide', openOnce);
    const fallback = setTimeout(openOnce, 600);
    dismissComposer();
  }, [dictationState, dismissComposer]);
  const handleSelectMicSource = useCallback((value: string) => {
    preferredMicSource.current = value as 'builtin' | 'headset';
    setCurrentMicSource(value as 'builtin' | 'headset');
    // 不在这里关 sheet：BlurSelectSheet 选中后播 1s 动效反馈再自行调 onClose
  }, []);

  /** mic 点击：idle→开始录音；recording→立刻停（回 idle，后台等 onDone 定稿）。 */
  const onMicPress = useCallback(async () => {
    if (dictationState === 'recording') {
      // 立刻回 idle（mic 图标 / 停脉冲）；session 在后台发 finish 等最终结果，onDone 里 commit
      ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: true });
      dictationSessionRef.current?.stop();
      setDictationState('idle');
      return;
    }
    // 上一段还在后台定稿（ref 仍在）时忽略，避免两段会话重叠 commit 错内容
    if (!session || dictationSessionRef.current) return;
    ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: true });
    setDictationError('');
    const s = new VoiceDictationSession({
      serverBaseUrl: session.server_base_url,
      token: session.access_token,
      preferredMicSource: preferredMicSource.current ?? undefined,
      onAmplitude: (rms) => {
        // ~100ms 一拍的硬台阶 → 80ms 线性插值成平滑斜坡
        micAmplitude.value = withTiming(rms, { duration: 80, easing: Easing.linear });
      },
      onResult: (text) => {
        // ASR 每次回全量累计文本 → 整体替换 native pending 灰字（流式增删）
        composerAdapterRef.current?.setDictationPending(text);
        setDictationPendingText(text); // RN 镜像，驱动 composerTall 实时展开
      },
      onDone: (finalText) => {
        if (dictationSessionRef.current === s) dictationSessionRef.current = null;
        if (finalText) composerAdapterRef.current?.setDictationPending(finalText);
        commitDictationAndClearMirror();
        setDictationState('idle');
        composerAdapterRef.current?.focus();
      },
      onError: (message) => {
        if (dictationSessionRef.current === s) dictationSessionRef.current = null;
        commitDictationAndClearMirror(); // 已识别的部分照样落地
        setDictationState('idle');
        flashDictationError(message);
      },
      onNotice: flashDictationError, // 非致命（如耳机麦不可用回落内置麦）：只闪提示，录音继续
    });
    dictationSessionRef.current = s;
    setDictationState('recording'); // 乐观：权限被拒时 onError 会回 idle
    await s.start();
  }, [dictationState, session, flashDictationError, commitDictationAndClearMirror]);

  // 非录音态：振幅归零（缩回底圆）。录音态由 onAmplitude 回调实时驱动 micAmplitude。
  useEffect(() => {
    if (dictationState !== 'recording') {
      micAmplitude.value = withTiming(0, { duration: 150 });
    }
  }, [dictationState, micAmplitude]);

  /* 录音中的红色涟漪：图标后面的圆形背景随麦克风实时振幅往外扩散并淡出——说话响则放大、
     涟漪扩散，安静则缩回 1x 底圆。图标本身不变色，只有这个背景圆在动。 */
  const micPulseStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + micAmplitude.value * 0.4 }],
    opacity: 0.35 * (1 - micAmplitude.value * 0.5),
  }));

  // 切换对话 / 卸载时放弃进行中的听写，避免会话泄漏
  useEffect(() => {
    return () => {
      const s = dictationSessionRef.current;
      dictationSessionRef.current = null;
      if (s) s.cancel();
      if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    };
  }, [conversationId]);

  /* 卸载时把「这轮 run 收到哪儿了 + 已经收到了什么」落进模块级快照。
   * DrawerShell 只挂一个顶层页且用 key 强制 remount（产品定的「不保留状态」），所以切到今日页
   * 本组件整个消失，state/ref 全没；再点回来是全新挂载，没有半截内容就只能 replay_from:0
   * 整轮重放。存到组件外面，重新挂载时就能接着收。
   * 只在这一处写 blocks（一次性 O(n) 拷贝），流式热路径上只更新 resumeCursorRef 那个数字。 */
  useEffect(() => {
    return () => {
      mountedRef.current = false;
      const cur = resumeCursorRef.current;
      const blocks = currentAssistantBlocksRef.current;
      if (cur && conversationIdRef.current && blocks.length > 0) {
        saveResumeSnapshot({
          conversationId: conversationIdRef.current,
          runId: cur.runId,
          cursor: cur.cursor,
          blocks,
          text: streamingTextRef.current,
          status: streamStatusRef.current,
          savedAt: Date.now(),
        });
      }
      /* 存完必须把流掐掉。卸载时本来没有任何地方 abort——isAlive 读的 conversationIdRef 在
         闭包里活得好好的，于是这条流变成「孤儿」继续跑：它照样在收帧、照样会在 run 结束时
         走收尾同步，那里的 clearResumeSnapshot 就把刚存的快照抹了（也会跟用户回来后新起的
         那条流抢着改全局状态）。abort 只断本端订阅，服务端的 run 不受影响，跟切后台同理。 */
      if (abortRef.current && !manualStopRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, []);

  /** 入队当前 composer 内容（agent 跑时回车走这里）。乐观显示 + 失败回滚。
   *  opts.overrideText：程序化入队一条纯文本（show_visual 图卡忙态回注），不读/不清 composer、
   *  不动听写、不带引用。无该字段时行为不变。 */
  const queueSubmitPendingRef = useRef(false);
  const enqueueCurrentComposer = useCallback(async (opts?: {overrideText?:string; retry?:InputRecord; injectImmediately?:boolean}) => {
    if (!composerAccessRef.current.act) return;
    const id = String(conversationIdRef.current || '').trim();
    if (!id || !session || queueSubmitPendingRef.current) return;
    const retry = opts?.retry;
    const isOverride = Boolean(opts?.overrideText || retry);
    const injectImmediately = Boolean(opts?.injectImmediately && !isOverride);
    const unreadyQueueAtts = isOverride
      ? []
      : pendingAttachmentsRef.current.filter(a => a.status !== 'ready' || !a.url);
    if (unreadyQueueAtts.length > 0) {
      setError(
        unreadyQueueAtts.some(a => a.status === 'error')
          ? '有附件上传失败或已失效，请重试、重选或移除后再发送'
          : '附件尚未上传完成，请处理后再发送',
      );
      return;
    }
    const ser = isOverride ? {content:opts?.overrideText || '',flops_refs:[]}
      : serializeSlateDocumentToUserMessage(composerDocRef.current,composerRefDataByKeyRef.current);
    const ready = isOverride ? [] : readyAttachmentsToFlops(pendingAttachmentsRef.current);
    const rawCombined = ser.content + (isOverride ? '' : cancelActiveDictation());
    const text = rawCombined.trim();
    let directSubagentPayload: Record<string, unknown> | undefined =
      retry?.direct_subagent ||
      ((retry as unknown as { metadata?: { direct_subagent?: Record<string, unknown> } } | undefined)?.metadata?.direct_subagent);
    let outboundMsg: InputRecord['message'] = retry?.message || buildOutboundChatMessage(text, ready);
    if (!isOverride && (directCmd || detectDirectSubagentCommand(rawCombined))) {
      const built = await prepareMobileDirectSubagent(rawCombined, pendingAttachmentsRef.current.length > 0);
      if (!built.ok) {
        setDirectError(built.error);
        setError(built.error);
        return;
      }
      directSubagentPayload = built.direct_subagent as unknown as Record<string, unknown>;
      outboundMsg = built.displayMessage;
    }
    if (!retry && !text && !ser.flops_refs.length && !ready.length && !directSubagentPayload) return;
    const effectiveInjectImmediately = Boolean(injectImmediately && !directSubagentPayload);
    const record: InputRecord = retry || {
      id: newInputId(),
      conversationId: id,
      message: outboundMsg,
      flops_refs: ser.flops_refs,
      ...(directSubagentPayload ? { direct_subagent: directSubagentPayload } : {}),
      direct_input: false,
      createdAt: Date.now(),
    };
    const queuedText = _extractQueueText(record.message);
    const optimisticMeta = {
      flops_refs: record.flops_refs,
      ...(ready.length > 0 ? { flops_attachments: ready } : {}),
      ...(record.direct_subagent
        ? { direct_subagent: record.direct_subagent, direct_subagent_kind: DIRECT_SUBAGENT_SOURCE }
        : {}),
    };
    const optimisticImages = extractInjectionImages(record.message, optimisticMeta);
    const optimisticAttachments = injectionAttachments({ content: record.message, metadata: optimisticMeta });
    queueSubmitPendingRef.current = true;
    startInputPresentation(record,() => {
      if (!isOverride) {
        for (const att of pendingAttachmentsRef.current) {
          cancelDraftAttachmentUpload(composerDraftKeyRef.current, att.id, att.localRelPath);
        }
        pendingAttachmentsRef.current = [];
        setPendingAttachments([]);
        setDraftRestoreWarning('');
        setAttachThumbFallback({});
        const emptyDoc: SlateDocument = [{type:'paragraph',children:[{text:''}]}];
        composerDocRef.current = emptyDoc;
        composerRefDataByKeyRef.current = new Map();
        updateComposerDraft(EMPTY_COMPOSER_DRAFT, { explicitClear: true, immediate: true });
        setComposerDoc(emptyDoc);
        composerAdapterRef.current?.clear();
        if (directSubagentPayload) resetDirectSubagent();
      }
    }, item => {
      if (effectiveInjectImmediately) {
        setLiveInjections(current => [
          ...current.filter(i => i.id !== item.id),
          {
            id: item.id,
            text: queuedText,
            content: item.message,
            metadata: optimisticMeta,
            images: optimisticImages,
            attachments: optimisticAttachments,
            pending: true,
          },
        ]);
      } else {
        setSendQueue(current => [...current.filter(i => i.id !== item.id),{
          id:item.id,content:item.message,text:queuedText,metadata:optimisticMeta,pending:true,
        }]);
      }
    });
    const autoResumeRecoveryCtx = extractMobileAutoResumeRecoveryContext(record.direct_subagent);
    try {
      await retainInput(session,record);
      await enqueueSendQueue(session,id,record.message,record.flops_refs,record.id,record.direct_subagent);
      if (effectiveInjectImmediately) {
        const injRes = await injectSendQueueItem(session, id, record.id);
        if (injRes.ok) {
          setLiveInjections(current => current.map(i => i.id === record.id ? {...i, pending:false} : i));
        } else {
          setLiveInjections(current => current.filter(i => i.id !== record.id));
          await fetchSendQueue(id);
        }
      } else {
        setSendQueue(current => current.map(i => i.id === record.id ? {...i,pending:false,local_pending:false} : i));
      }
    } catch (e) {
      const errStatus = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : undefined;
      const errMsg = e instanceof Error ? e.message : String(e);
      if (
        autoResumeRecoveryCtx &&
        shouldMobileRecoverDirectRejection({
          recoveryContext: autoResumeRecoveryCtx,
          inputAccepted: false,
          isManualStop: false,
          isSilentBackgroundAbort: false,
          errorStatus: errStatus,
          errorName: (e as { name?: string })?.name,
        })
      ) {
        setLiveInjections(current => current.filter(i => i.id !== record.id));
        setSendQueue(current => current.filter(i => i.id !== record.id));
        void discardInput(session, record.id).catch(() => {});
        enterMobileAutoResumeRecovery(
          autoResumeRecoveryCtx.command,
          autoResumeRecoveryCtx.background,
          autoResumeRecoveryCtx.rawPrompt,
          errMsg,
        );
        setError(errMsg);
        return;
      }
      if (effectiveInjectImmediately) {
        setLiveInjections(current => current.filter(i => i.id !== record.id));
        setSendQueue(current => [
          ...current.filter(i => i.id !== record.id),
          { id: record.id, content: record.message, text: queuedText, metadata: optimisticMeta, pending: false, local_pending: true },
        ]);
      } else {
        setSendQueue(current => current.map(i => i.id === record.id ? {...i,pending:false,local_pending:true} : i));
      }
      setError(errMsg);
    } finally {queueSubmitPendingRef.current = false;}
  },[session,composerDoc,cancelActiveDictation,_extractQueueText,updateComposerDraft,fetchSendQueue,directCmd,directDev,directSess,resetDirectSubagent,enterMobileAutoResumeRecovery]);
  const deleteQueueItem = useCallback(async (itemId:string) => {
    const id = String(conversationIdRef.current || '').trim();
    if (!id || !session) return;
    if (sendQueueRef.current.find(i => i.id === itemId)?.pending) {
      setQueueNotice('正在接收这条消息，请等待回执后再取消'); return;
    }
    try {
      const outcome = cancellationOutcome(await deleteSendQueueItem(session,id,itemId),itemId);
      if (outcome.remove) setSendQueue(current => current.filter(i => i.id !== itemId));
      setQueueNotice(outcome.message);
    } catch (e) {setQueueNotice(e instanceof Error ? e.message : String(e));}
    finally {await fetchSendQueue(id);}
  },[session,fetchSendQueue]);
  /** 把某条待发改为「立刻穿插」：移出队列 → 注入当前活跃 run（乐观钉在流式末尾）。 */
  const injectQueueItem = useCallback(
    async (itemId: string) => {
      if (!composerAccessRef.current.act) return;
      const id = String(conversationIdRef.current || '').trim();
      if (!id || !session || !itemId || itemId.startsWith('tmp-')) return;
      if (injectingIdsRef.current.has(itemId)) return;
      injectingIdsRef.current.add(itemId);
      // 同步从 ref 取文本（不能靠 setSendQueue updater 副作用，那是异步的，乐观钉会拿不到文本）
      const found = sendQueueRef.current.find((it) => it.id === itemId);
      if (!found) {
        injectingIdsRef.current.delete(itemId);
        return;
      }
      try {
        requireReadableQueueMessage(found);
      } catch (e) {
        injectingIdsRef.current.delete(itemId);
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      const injText = found.text || '';
      const images = extractInjectionImages(found.content, found.metadata);
      const attachments = injectionAttachments(found);
      setSendQueue((q) => q.filter((it) => it.id !== itemId));
      if (injText || images.length || attachments.length || flopsRefsForView(found.metadata).flops_refs?.length) {
        setLiveInjections((p) => [
          ...p.filter((it) => it.id !== itemId),
          { id: itemId, text: injText, content: found.content, metadata: found.metadata, images, attachments, pending: true },
        ]);
      }
      try {
        const res = await injectSendQueueItem(session, id, itemId);
        if (!res.ok) {
          setLiveInjections((p) => p.filter((it) => it.id !== itemId));
          if (res.detail) setQueueNotice(res.detail);
          await fetchSendQueue(id);
          return;
        }
        setLiveInjections((p) => p.map((it) => (it.id === itemId ? { ...it, pending: false } : it)));
      } catch (e) {
        setLiveInjections((p) => p.filter((it) => it.id !== itemId));
        setQueueNotice(e instanceof Error ? e.message : String(e));
        await fetchSendQueue(id);
      } finally {
        injectingIdsRef.current.delete(itemId);
      }
    },
    [session, fetchSendQueue],
  );
  /** 「收回待发」：仅在服务端真实原子确认消息尚未被 agent 消化时才移回待发队列。 */
  const recallInjection = useCallback(
    async (itemId: string) => {
      if (!composerAccessRef.current.act) return;
      const id = String(conversationIdRef.current || '').trim();
      if (!id || !session || !itemId || itemId.startsWith('tmp-')) return;
      if (recallingInjectionIdsRef.current.has(itemId)) return;
      recallingInjectionIdsRef.current.add(itemId);
      setRecallingInjectionIds(new Set(recallingInjectionIdsRef.current));
      const found = liveInjectionsRef.current.find((it) => it.id === itemId);
      try {
        const res = await uninjectSendQueueItem(session, id, itemId);
        if (String(conversationIdRef.current || '').trim() !== id) return;
        if (res.ok && res.protocol === 2 && (res.recalled === true || res.already_pending === true)) {
          setLiveInjections((p) => p.filter((it) => it.id !== itemId));
          const serverItem = res.item;
          if (serverItem) {
            setSendQueue((q) => [
              ...q.filter((it) => it.id !== serverItem.id),
              { ...serverItem, arrival: 'trigger', text: _extractQueueText(serverItem.content) || found?.text || '' },
            ]);
          } else if (found) {
            setSendQueue((q) => [
              ...q.filter((it) => it.id !== itemId),
              { id: itemId, arrival: 'trigger', content: found.content ?? found.text, text: found.text, metadata: found.metadata },
            ]);
          }
          await fetchSendQueue(id);
          return;
        }
        if (res.status === 409) {
          const recState = String((res.receipt as { state?: string } | null)?.state || '');
          if (recState === 'delivered' || recState === 'completed' || res.reason === 'already_consumed') {
            setLiveInjections((p) => p.map((it) => (it.id === itemId ? { ...it, consumed: true } : it)));
          } else {
            setLiveInjections((p) => p.filter((it) => it.id !== itemId));
          }
          setQueueNotice(res.detail || '消息已被助手接收，无法收回待发');
          await fetchSendQueue(id);
          return;
        }
        setQueueNotice(res.detail || '收回待发失败，请刷新后重试');
        await fetchSendQueue(id);
      } catch (e) {
        if (String(conversationIdRef.current || '').trim() === id) {
          setQueueNotice(e instanceof Error ? e.message : '网络异常，收回待发未确认，请稍后重试');
          await fetchSendQueue(id);
        }
      } finally {
        recallingInjectionIdsRef.current.delete(itemId);
        setRecallingInjectionIds(new Set(recallingInjectionIdsRef.current));
      }
    },
    [session, _extractQueueText, fetchSendQueue],
  );

  /** opts.overrideText：程序化发一条纯文本消息（show_visual 图卡回注），不读/不清 composer、
   *  不动听写、不带附件与引用；其余（建会话 / runV2WithHandlers / 收尾同步）与普通发送同路。
   *  注意本函数也直接挂在发送键 onPress 上（届时首参是 GestureResponderEvent，无该字段）→ 行为不变。 */
  const handleSendMessage = useCallback(async (opts?: { overrideText?: string; retry?: InputRecord }) => {
    if (!composerAccessRef.current.act) return;
    const overrideText = typeof opts?.overrideText === 'string' ? opts.overrideText.trim() : '';
    const retry = opts?.retry;
    const isOverride = Boolean(overrideText || retry);
    /* 语音听写进行中按发送：pending 灰字只在原生层。先同步取 session.lastText 当"尾巴"，让它跟
       composerDoc 的内容一起决定能否发送 / 一起拼进消息。真正打断（cancel 会话 + 丢 native 灰字）
       放到确定要发送之后，避免 guard 未过就误杀听写。 */
    const dictationTail = isOverride ? '' : dictationSessionRef.current?.lastText ?? '';
    const hasDictationTail = dictationTail.trim().length > 0;
    // P2：agent 在跑时发送 → 按账号偏好走默认「立即穿插」或「加入待发队列」；enqueue 内部会自己打断听写并并入 tail
    if (
      !isOverride &&
      loading &&
      session &&
      (composerStats.hasContent || hasDictationTail || pendingAttachmentsRef.current.length > 0) &&
      conversationIdRef.current
    ) {
      void enqueueCurrentComposer({
        injectImmediately: resolveMobileMidGenerationAction(midGenerationSendMode) === 'interject',
      });
      return;
    }
    /* 「发送文件」就绪附件：即便正文为空也可发送（对齐 web —— 会自动补一句提示文案）。 */
    const unreadyAtts = isOverride
      ? []
      : pendingAttachmentsRef.current.filter(a => a.status !== 'ready' || !a.url);
    const readyAtts = isOverride ? [] : readyAttachmentsToFlops(pendingAttachmentsRef.current);
    if (
      !session ||
      loading ||
      conversationHistoryLoading
    )
      return;
    if (!isOverride && unreadyAtts.length > 0 && !composerStats.hasContent && !hasDictationTail && readyAtts.length === 0) {
      setError(
        unreadyAtts.some(a => a.status === 'error')
          ? '有附件上传失败或已失效，请重试、重选或移除后再发送'
          : '附件尚未上传完成，请处理后再发送',
      );
      return;
    }
    if (!isOverride && !composerStats.hasContent && !hasDictationTail && readyAtts.length === 0)
      return;
    /* 有未就绪/失败附件时拦截发送，保留草稿且不打断听写。 */
    if (!isOverride && unreadyAtts.length > 0) {
      setError(
        unreadyAtts.some(a => a.status === 'error')
          ? '有附件上传失败或已失效，请重试、重选或移除后再发送'
          : '附件尚未上传完成，请处理后再发送',
      );
      return;
    }
    /* 序列化 composerDoc → content（pill 还原为 mention_text）+ flops_refs（按 pill 出现顺序） */
    const { content: rawContent, flops_refs } = isOverride
      ? { content: retry ? _extractQueueText(retry.message) : overrideText, flops_refs: (retry?.flops_refs || []) as FlopsRef[] }
      : serializeSlateDocumentToUserMessage(composerDocRef.current, composerRefDataByKeyRef.current);
    /* 确定发送 → 立刻打断听写（cancel 会话 + 丢 native 灰字），pending 文字通过 dictationTail 并进 content。 */
    if (!isOverride) cancelActiveDictation();
    const rawCombined = rawContent + dictationTail;
    const nextMessage = rawCombined.trim();
    let directSubagentPayload: Record<string, unknown> | undefined =
      retry?.direct_subagent ||
      ((retry as unknown as { metadata?: { direct_subagent?: Record<string, unknown> } } | undefined)?.metadata?.direct_subagent);
    let outboundMessage: InputRecord['message'] = retry?.message || buildOutboundChatMessage(nextMessage, readyAtts);
    if (!isOverride && (directCmd || detectDirectSubagentCommand(rawCombined))) {
      const built = await prepareMobileDirectSubagent(rawCombined, pendingAttachmentsRef.current.length > 0);
      if (!built.ok) {
        setDirectError(built.error);
        setError(built.error);
        return;
      }
      directSubagentPayload = built.direct_subagent as unknown as Record<string, unknown>;
      outboundMessage = built.displayMessage;
    }
    if (!nextMessage && flops_refs.length === 0 && readyAtts.length === 0 && !directSubagentPayload) return;
    const record: InputRecord = retry || {
      id: newInputId(),
      conversationId: conversationId || '',
      message: outboundMessage,
      flops_refs,
      ...(directSubagentPayload ? { direct_subagent: directSubagentPayload } : {}),
      direct_input: true,
      createdAt: Date.now(),
      historyLength: messagesRef.current.length,
    };
    startInputPresentation(record,() => {
    if (!isOverride) {
      /* 附件已随本次发送带走 → 清空待发附件 chips 并清理临时文件。 */
      for (const att of pendingAttachmentsRef.current) {
        cancelDraftAttachmentUpload(composerDraftKeyRef.current, att.id, att.localRelPath);
      }
      pendingAttachmentsRef.current = [];
      setPendingAttachments([]);
      setDraftRestoreWarning('');
      setAttachThumbFallback({});
      /* 清空 composer：把 SlateDocument 重置为单段空 paragraph，refDataByKey 清空。 */
      const emptyDoc: SlateDocument = [{ type: 'paragraph', children: [{ text: '' }] }];
      composerDocRef.current = emptyDoc;
      composerRefDataByKeyRef.current = new Map();
      updateComposerDraft(EMPTY_COMPOSER_DRAFT, { explicitClear: true, immediate: true });
      setComposerDoc(emptyDoc);
      composerAdapterRef.current?.clear();
      if (directSubagentPayload) resetDirectSubagent();
    }
    },item => setDirectInputs(current => [...current.filter(i => i.id !== item.id),item]));
    setError('');
    setLoading(true);
    setStreamingText('');
    setCurrentAssistantBlocks([]);
    setStreamStatus('thinking');
    messageAreaRef.current?.armOnce();

    try {await retainInput(session,record);} catch (e) {
      setDirectInputs(current => current.map(i => i.id === record.id ? {...i,pending:false,local_pending:true} : i));
      setError(e instanceof Error ? e.message : String(e));setLoading(false);return;
    }
    let convId = retry?.conversationId || conversationId;
    if (!convId) {
      try {
        const bid = String(draftAgentId || '').trim();
        const opts: { bound_agent_id?: string; encrypted?: boolean } = {};
        if (bid) opts.bound_agent_id = bid;
        if (createEncrypted) opts.encrypted = true;
        const created = await createConversation(session, Object.keys(opts).length ? opts : undefined);
        convId = created.id;
        await retainInput(session,{...record,conversationId:created.id});
        setDirectInputs(current => current.map(i => i.id === record.id ? {...i,conversationId:created.id} : i));
        setConversationId(created.id);
        conversationIdRef.current = created.id;
        setConversationTitle(nextMessage.slice(0, 50) || '新对话');
        /* 同步灌 meta（含 bound agent 的 agent_profile）：草稿对话首条消息走惰性创建，
           随后立即 runV2WithHandlers 同步读 conversationMetaRef 拼 k_agent_wire。漏了它，
           加密 bound agent 的 chat_v2 缺 k_agent_wire，server 返 400。对齐 getConversation 写法。 */
        const nextMeta = {
          bound_agent_id: created.bound_agent_id,
          agent_profile: created.agent_profile,
          model: created.model,
        };
        conversationMetaRef.current = nextMeta;
        setConversationMeta(nextMeta);
      } catch (e) {
        setDirectInputs(current => current.map(i => i.id === record.id ? {...i,pending:false,local_pending:true} : i));
        setError(e instanceof Error ? e.message : '创建会话失败');
        setMessages((prev) => [...prev, { role: 'error', content: String(e) }]);
        setLoading(false);
        return;
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    manualStopRef.current = false;
    streamInFlightRef.current = true;

    const timeout = setTimeout(() => {
      controller.abort();
    }, STREAM_TIMEOUT_MS);

    let silentBackgroundAbort = false;
    let recoveredDirectRejection = false;
    const autoResumeRecoveryCtx = extractMobileAutoResumeRecoveryContext(record.direct_subagent);
    acceptedInputIdsRef.current.delete(record.id);

    try {
      const { streamDone, finalText, localBlocks, lastConvId } = await runV2WithHandlers({
        convId,
        start: {
          tag: 'new_message',
          client_msg_id: record.id,
          message: outboundMessage,
          flops_refs,
          ...(record.direct_subagent ? { direct_subagent: record.direct_subagent } : {}),
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      /* abort 常常不抛异常、直接正常返回（见 consumeBackgroundAbortFlag）。这里补判一次：
         被后台掐断就跟 catch 那条路一样收尾 —— 标记 silentBackgroundAbort 让 finally 保留
         本地半截内容（回前台好接着收），并跳过下面这发全量同步（马上进后台，白拉；
         回前台的 AppState 分支会统一 resync/resume）。 */
      if (consumeBackgroundAbortFlag()) {
        silentBackgroundAbort = true;
        return;
      }
      const syncId = lastConvId;
      try {
        if (session) {
          const { conversation, messagesWindow } = await getConversation(session, syncId, CHAT_MESSAGES_INITIAL_LIMIT);
          applyConversationUsageState(conversation, messagesWindow);
          const raw =
            conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
          let synced = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
          const stillRunning =
            typeof conversation?.active_chat_v2_run_id === 'string' &&
            conversation.active_chat_v2_run_id.trim();
          if (stillRunning) synced = truncateMessagesAfterLastUser(synced, stillRunning);
          // run 收尾：答案已经并进 messages，续流快照没用了（留着也会被 runId 不匹配挡下，这里主动清）
          if (!stillRunning && mountedRef.current) clearResumeSnapshot(syncId);
          if (streamDone || finalText.trim() || synced.length > 0) {
            messageAreaRef.current?.armOnce();
            setMessages(synced);
          }
          const t = conversation?.title?.trim();
          if (t) setConversationTitle(t);
        }
      } catch {
        if (streamDone || finalText.trim()) {
          messageAreaRef.current?.armOnce();
          setMessages((prev) => [
            ...prev,
            {
              role: 'assistant',
              content: finalText.trim() || '(empty response)',
              blocks: localBlocks.length ? localBlocks : undefined,
              incompleteStream: !streamDone,
            },
          ]);
        }
      }
    } catch (e) {
      clearTimeout(timeout);
      const errStatus = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : undefined;
      const inputAccepted = acceptedInputIdsRef.current.has(record.id);
      if (e && (e as { name?: string }).name === 'AbortError' && pausedByBackgroundRef.current) {
        setDirectInputs(current => current.map(i => i.id === record.id && i.pending ? {...i,pending:false,local_pending:true} : i));
        pausedByBackgroundRef.current = false;
        silentBackgroundAbort = true;
      } else if (e && (e as { name?: string }).name === 'AbortError' && manualStopRef.current) {
        setDirectInputs(current => current.map(i => i.id === record.id && i.pending ? {...i,pending:false,local_pending:true} : i));
        messageAreaRef.current?.armOnce();
        const stopNote = '[用户手动打断回复]';
        const cap = streamCaptureRef.current;
        const text = (cap.text || '').trim();
        const bl = cap.blocks || [];
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: text ? `${text}\n\n${stopNote}` : stopNote,
            blocks: bl.length ? [...bl, { type: 'text', content: stopNote }] : undefined,
            incompleteStream: true,
          },
        ]);
      } else if (
        autoResumeRecoveryCtx &&
        shouldMobileRecoverDirectRejection({
          recoveryContext: autoResumeRecoveryCtx,
          inputAccepted,
          isManualStop: manualStopRef.current,
          isSilentBackgroundAbort: silentBackgroundAbort,
          errorStatus: errStatus,
          errorName: (e as { name?: string })?.name,
        })
      ) {
        recoveredDirectRejection = true;
        const msg = e instanceof Error ? e.message : String(e);
        setDirectInputs(current => current.filter(i => i.id !== record.id));
        if (session) void discardInput(session, record.id).catch(() => {});
        enterMobileAutoResumeRecovery(
          autoResumeRecoveryCtx.command,
          autoResumeRecoveryCtx.background,
          autoResumeRecoveryCtx.rawPrompt,
          msg,
        );
        setError(msg);
      } else if (!silentBackgroundAbort) {
        setDirectInputs(current => current.map(i => i.id === record.id && i.pending ? {...i,pending:false,local_pending:true} : i));
        messageAreaRef.current?.armOnce();
        const msg =
          (e as { name?: string })?.name === 'AbortError'
            ? '已手动停止本轮执行。'
            : e instanceof Error
              ? e.message
              : String(e);
        setMessages((prev) => [...prev, { role: 'error', content: msg }]);
      }
    } finally {
      acceptedInputIdsRef.current.delete(record.id);
      if (!recoveredDirectRejection) {
        setDirectInputs(current => current.map(i => i.id === record.id && i.pending ? {...i,pending:false,local_pending:true} : i));
      }
      streamInFlightRef.current = false;
      abortRef.current = null;
      manualStopRef.current = false;
      setSubmittingReviewId('');
      setLoading(false);
      /* 被后台掐断时**保留**这半截流式内容：run 在服务端还跑着，回前台 resume 要拿它当底
         接着往下收（见 resumeV2Stream 的 canResumeIncrementally）。清掉的话本地没底了，
         只能退回从 run 开头整轮重放 —— 那正是「切回来稀里哗啦重放一遍」的由来。
         正常结束/报错仍旧清空：那时回复已落库进 messages，留着会显示两份。 */
      if (!silentBackgroundAbort) {
        setStreamingText('');
        setCurrentAssistantBlocks([]);
        // 状态文案也一起留着：恢复窗口里气泡还挂着，清空会让标题在「thinking」和空之间闪一下
        setStreamStatus('');
      }
    }
  }, [
    session,
    conversationId,
    composerDoc,
    updateComposerDraft,
    composerStats.hasContent,
    loading,
    conversationHistoryLoading,
    runV2WithHandlers,
    applyConversationUsageState,
    consumeBackgroundAbortFlag,
    draftAgentId,
    enqueueCurrentComposer,
    midGenerationSendMode,
    cancelActiveDictation,
    _extractQueueText,
    directCmd,
    directDev,
    directSess,
    resetDirectSubagent,
    enterMobileAutoResumeRecovery,
  ]);
  /** 发送键的 onPress 适配：吞掉 GestureResponderEvent，别让它落到 handleSendMessage 的 opts 上。 */
  const handleSendPress = useCallback(() => {
    void handleSendMessage();
  }, [handleSendMessage]);

  // 打开对话 / 流式起止时同步待发队列；流结束清掉乐观穿插钉
  useEffect(() => {
    if (conversationId) void fetchSendQueue(conversationId);
    else setSendQueue((prev) => (prev.length === 0 ? prev : []));
    // 空数组也是新引用：本来就空的时候直接返回 prev，让 React bail out 掉这次重渲染
    if (!loading) setLiveInjections((prev) => (prev.length === 0 ? prev : []));
  }, [conversationId, loading, fetchSendQueue]);
  // 持久化的穿插用户消息（user_injection block）到达 messages 后移除对应乐观钉，避免重复
  useEffect(() => {
    setLiveInjections((prev) => {
      if (prev.length === 0) return prev;
      return reconcileInjections(prev, injectionBlocks(messages));
    });
  }, [messages]);

  const handleStop = useCallback(async () => {
    setError('');
    manualStopRef.current = true;
    const snapshotBlocks = [...currentAssistantBlocks];
    const snapshotText = streamingText;
    if (snapshotBlocks.length > 0 || (snapshotText && snapshotText.trim())) {
      messageAreaRef.current?.armOnce();
      const stopNote = '[用户手动打断回复]';
      const text = (snapshotText || '').trim();
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: text ? `${text}\n\n${stopNote}` : stopNote,
          blocks: [...snapshotBlocks, { type: 'text', content: stopNote }],
          incompleteStream: true,
        },
      ]);
    }
    if (abortRef.current) abortRef.current.abort();
    if (session && conversationId) {
      try {
        await cancelConversation(session, conversationId);
      } catch {
        // ignore
      }
    }
    setLoading(false);
    setStreamStatus('');
    setStreamingText('');
    setTrailingThinkingText(null);
    setCurrentAssistantBlocks([]);
  }, [session, conversationId, currentAssistantBlocks, streamingText]);

  /** 用户气泡长按 → 弹出系统 ActionSheet（iOS 原生 / Android Alert 化）：复制 / 编辑并重新生成 */
  const presentUserMessageActions = useCallback(
    (message: ChatMessage, refs?: FlopsRef[]) => {
      const content = message.content;
      try {
        requireReadableFlopsRefs(message);
      } catch (e) {
        Alert.alert('引用不可用', e instanceof Error ? e.message : String(e));
        return;
      }
      const canEdit = !!conversationId && !conversationHistoryLoading;
      const onCopy = () => Clipboard.setString(content);
      const onEdit = () => {
        const refList = refs ?? [];
        const refMap = new Map<string, FlopsRef>();
        for (const r of refList) refMap.set(r.key, r);
        setUserMessageEdit({
          anchor: resolveRegenerateAnchor([message], 0),
          initialDoc: hydrateUserMessageToSlateDocument(content, refList),
          refDataByKey: refMap,
        });
        userMessageEditDocRef.current = null;
      };
      if (Platform.OS === 'ios') {
        const options = canEdit ? ['取消', '复制', '编辑消息'] : ['取消', '复制'];
        ActionSheetIOS.showActionSheetWithOptions(
          { options, cancelButtonIndex: 0 },
          (i) => {
            if (i === 1) onCopy();
            else if (i === 2 && canEdit) onEdit();
          }
        );
      } else {
        const buttons: { text: string; onPress?: () => void; style?: 'cancel' | 'default' }[] = [
          { text: '取消', style: 'cancel' },
          { text: '复制', onPress: onCopy },
        ];
        if (canEdit) buttons.push({ text: '编辑消息', onPress: onEdit });
        Alert.alert('消息操作', undefined, buttons);
      }
    },
    [conversationId, conversationHistoryLoading]
  );

  const handleRegenerate = useCallback(
    async (
      anchor: RegenerateAnchor | null,
      editedMessage?: string,
      editedFlopsRefs?: FlopsRef[],
      /** 用户已确认"非最新重生成会丢中间消息" → 带 confirm 重试（见 catch 里 409 处理） */
      confirmNonLatest?: boolean,
      savedRequest?: RegenerateSnapshot,
    ) => {
      if (!composerAccessRef.current.act || !session || !conversationId) return;
      if (savedRequest && savedRequest.convId !== conversationIdRef.current) {
        setError('确认请求属于原对话，请返回原对话后重试'); return;
      }
      if (!savedRequest && !anchor) { setError(MISSING_REGENERATE_ANCHOR); return; }
      const request = savedRequest || createRegenerateSnapshot(conversationId, anchor, editedMessage, editedFlopsRefs);
      if (editedMessage === undefined && loading) return;
      if (!savedRequest && request.start.regenerate_user_message_id) {
        try {
          requireReadableFlopsRefs(messagesRef.current.find(m => m._msg_id === request.start.regenerate_user_message_id));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e)); return;
        }
      }
      if (editedMessage !== undefined && loading) {
        await handleStop();
      }
      if (!savedRequest) setMessages((prev) => {
        const keepThroughIdx = findRegenerateTarget(prev, request);
        if (keepThroughIdx < 0) return [];
        const sliced = prev.slice(0, keepThroughIdx + 1);
        if (editedMessage === undefined) return sliced;
        return sliced.map((m, i) => {
          if (i !== keepThroughIdx || m.role !== 'user') return m;
          const next: typeof m = { ...m, content: editedMessage };
          if (editedFlopsRefs && editedFlopsRefs.length > 0) {
            next.flops_refs = editedFlopsRefs;
          }
          return next;
        });
      });
    setError('');
    setLoading(true);
    setStreamingText('');
    setCurrentAssistantBlocks([]);
    setStreamStatus('thinking');
    messageAreaRef.current?.armOnce();

    const controller = new AbortController();
    abortRef.current = controller;
    manualStopRef.current = false;
    streamInFlightRef.current = true;

    const timeout = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
    let silentBackgroundAbort = false;

    try {
      const regenStart = confirmNonLatest ? confirmedRegenerate(request).start : request.start;
      const { streamDone, finalText, localBlocks, lastConvId } = await runV2WithHandlers({
        convId: request.convId,
        start: regenStart,
        signal: controller.signal,
      });
      clearTimeout(timeout);
      /* abort 常常不抛异常、直接正常返回（见 consumeBackgroundAbortFlag）。这里补判一次：
         被后台掐断就跟 catch 那条路一样收尾 —— 标记 silentBackgroundAbort 让 finally 保留
         本地半截内容（回前台好接着收），并跳过下面这发全量同步（马上进后台，白拉；
         回前台的 AppState 分支会统一 resync/resume）。 */
      if (consumeBackgroundAbortFlag()) {
        silentBackgroundAbort = true;
        return;
      }
      const syncId = lastConvId;
      try {
        if (session) {
          const { conversation, messagesWindow } = await getConversation(session, syncId, CHAT_MESSAGES_INITIAL_LIMIT);
          applyConversationUsageState(conversation, messagesWindow);
          const raw =
            conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
          let synced = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
          const stillRunning =
            typeof conversation?.active_chat_v2_run_id === 'string' &&
            conversation.active_chat_v2_run_id.trim();
          if (stillRunning) synced = truncateMessagesAfterLastUser(synced, stillRunning);
          // run 收尾：答案已经并进 messages，续流快照没用了（留着也会被 runId 不匹配挡下，这里主动清）
          if (!stillRunning && mountedRef.current) clearResumeSnapshot(syncId);
          if (streamDone || finalText.trim() || synced.length > 0) {
            messageAreaRef.current?.armOnce();
            setMessages(synced);
          }
          const t = conversation?.title?.trim();
          if (t) setConversationTitle(t);
        }
      } catch {
        if (streamDone || finalText.trim()) {
          messageAreaRef.current?.armOnce();
          setMessages((prev) => [
            ...prev,
            {
              role: 'assistant',
              content: finalText.trim() || '(empty response)',
              blocks: localBlocks.length ? localBlocks : undefined,
              incompleteStream: !streamDone,
            },
          ]);
        }
      }
    } catch (e) {
      clearTimeout(timeout);
      if (e instanceof NonLatestRegenerateConfirmError) {
        /* 非最新重生成需确认：本地已乐观截断了消息——取消时从服务器拉回原状复原；
           确认则带 confirm 重试（会真正丢弃中间消息）。 */
        const d = e.detail;
        const drop = d.messages_to_drop ?? 0;
        const resync = () => {
          if (!session || !conversationId) return;
          getConversation(session, conversationId, CHAT_MESSAGES_INITIAL_LIMIT)
            .then(({ conversation, messagesWindow }) => {
              applyConversationUsageState(conversation, messagesWindow);
              const raw =
                conversation?.messages && Array.isArray(conversation.messages)
                  ? conversation.messages
                  : [];
              setMessages(rawMessagesToLocal(raw, pendingSafetyProjectionRef.current));
            })
            .catch(() => {});
        };
        Alert.alert(
          '重新生成会丢失消息',
          `继续会丢弃目标之后的 ${drop} 条消息（不可恢复）。确定继续吗？`,
          [
            { text: '取消', style: 'cancel', onPress: resync },
            {
              text: '继续',
              style: 'destructive',
              onPress: () => {
                void handleRegenerate(
                  anchor,
                  editedMessage,
                  editedFlopsRefs,
                  true,
                  request,
                );
              },
            },
          ],
        );
      } else if (e && (e as { name?: string }).name === 'AbortError' && pausedByBackgroundRef.current) {
        pausedByBackgroundRef.current = false;
        silentBackgroundAbort = true;
      } else if (e && (e as { name?: string }).name === 'AbortError' && manualStopRef.current) {
        messageAreaRef.current?.armOnce();
        const stopNote = '[用户手动打断回复]';
        const cap = streamCaptureRef.current;
        const text = (cap.text || '').trim();
        const bl = cap.blocks || [];
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: text ? `${text}\n\n${stopNote}` : stopNote,
            blocks: bl.length ? [...bl, { type: 'text', content: stopNote }] : undefined,
            incompleteStream: true,
          },
        ]);
      } else if (!silentBackgroundAbort) {
        messageAreaRef.current?.armOnce();
        const msg =
          (e as { name?: string })?.name === 'AbortError'
            ? '已手动停止本轮执行。'
            : e instanceof Error
              ? e.message
              : String(e);
        setMessages((prev) => [...prev, { role: 'error', content: msg }]);
      }
    } finally {
      streamInFlightRef.current = false;
      abortRef.current = null;
      manualStopRef.current = false;
      setSubmittingReviewId('');
      setLoading(false);
      /* 被后台掐断时**保留**这半截流式内容：run 在服务端还跑着，回前台 resume 要拿它当底
         接着往下收（见 resumeV2Stream 的 canResumeIncrementally）。清掉的话本地没底了，
         只能退回从 run 开头整轮重放 —— 那正是「切回来稀里哗啦重放一遍」的由来。
         正常结束/报错仍旧清空：那时回复已落库进 messages，留着会显示两份。 */
      if (!silentBackgroundAbort) {
        setStreamingText('');
        setCurrentAssistantBlocks([]);
        // 状态文案也一起留着：恢复窗口里气泡还挂着，清空会让标题在「thinking」和空之间闪一下
        setStreamStatus('');
      }
    }
  },
    [
      session,
      conversationId,
      loading,
      conversationHistoryLoading,
      runV2WithHandlers,
      applyConversationUsageState,
      consumeBackgroundAbortFlag,
      handleStop,
    ]
  );

  /** 对话头部 ⋯ 菜单各 item 的处理逻辑。
   *  iOS 走 MenuView（UIMenu 原生毛玻璃 + 系统动画）；Android 走自绘 Modal popover
   *  （Material PopupMenu 渲染 SF Symbol image 跟我们其它视觉对不齐，所以自己画）。 */
  const handleConvInfo = useCallback(() => {
    if (!conversationId) return;
    const meta = conversationMetaRef.current;
    const isEncrypted = Boolean(getCachedKConv(conversationId));
    const boundAgentId = String(meta?.bound_agent_id || meta?.agent_profile?.agent_id || '').trim();
    const lines: string[] = [];
    lines.push(`对话 ID：${conversationId}`);
    lines.push(`加密状态：${isEncrypted ? '端到端加密' : '明文'}`);
    if (boundAgentId) {
      const dn = (meta?.agent_profile?.display_name || '').trim();
      lines.push(`绑定 Agent：${dn ? `${dn}（${boundAgentId}）` : boundAgentId}`);
      if (meta?.agent_profile?.encrypted) lines.push('Agent 印象段：端到端加密');
    }
    Alert.alert('对话信息', lines.join('\n'));
  }, [conversationId]);

  const handleConvDiagCopy = useCallback(() => {
    if (!conversationId) return;
    const meta = conversationMetaRef.current;
    const boundAgentId = String(meta?.bound_agent_id || meta?.agent_profile?.agent_id || '').trim();
    const payload: Record<string, unknown> = {
      schema_version: 1,
      conv_id: conversationId,
      user_id: session?.user_id || null,
      bound_agent_id: boundAgentId || null,
      exported_at: new Date().toISOString(),
    };
    try {
      const kc = getCachedKConv(conversationId);
      if (kc) payload.k_conv_b64 = bytesToBase64(kc);
      if (boundAgentId) {
        const ka = getCachedKAgent(boundAgentId);
        if (ka) payload.k_agent_b64 = bytesToBase64(ka);
      }
    } catch {
      /* 缓存里没就不带 K_*，至少 conv_id / user_id 指针还能给开发者用 */
    }
    const jsonStr = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(jsonStr);
    const blob = 'flops-diag:v1:' + bytesToBase64(bytes);
    Clipboard.setString(blob);
    Alert.alert('诊断资料已复制', '请发给开发者（含本对话标识与本机持有的密钥；非加密对话不含密钥）');
  }, [conversationId, session]);

  /** iOS MenuView 的 actions（SF Symbol image），id → handler 分发 */
  /** 本机朗读开关：仅影响本机（per-device AsyncStorage 持久化 + 即时驱动 ttsRealtime），不写账号级偏好。 */
  const persistTtsAutoplay = useCallback((next: boolean) => {
    setTtsDeviceEnabled(next);
  }, []);
  /* ⋯ 菜单项。自动播报是带勾选（state on/off）的开关行；开启播报模式是纯选项行（点了弹确认 Alert）。
     语音相关两项放在一个 displayInline 子菜单里 —— iOS UIMenu 对 displayInline 子菜单会自动在跟兄弟项
     之间画分隔线（这就是原生分组语义，@react-native-menu/menu 的 MenuAction 也直接支持 displayInline+
     subactions）。顺序：对话信息 / 复制诊断资料在上，语音组在下，中间自动分隔。依赖 ttsAutoplay →
     切换后 UIMenu 重建、勾选态刷新。 */
  type ConvLeafAction = { id: string; title: string; image: string; state?: 'on' | 'off' };
  type ConvMenuEntry =
    | ConvLeafAction
    | { id: string; title: string; displayInline: true; subactions: ConvLeafAction[] };
  const [draftVisibilityModalOpen, setDraftVisibilityModalOpen] = useState(false);

  const openCollabWorkspaceRef = useRef<() => void>(() => {});
  const openLocalCobrowserWorkspace = useCallback(() => {
    if (!conversationIdRef.current) return;
    setLocalCobrowserOpen(true);
    setCollabFocusRequest((prev) => ({ mode: 'cobrowser', nonce: (prev?.nonce ?? 0) + 1 }));
    if (!collabSideBySide && (collabDismissed || !collabActive)) {
      openCollabWorkspaceRef.current();
    }
  }, [collabSideBySide, collabDismissed, collabActive]);
  const closeLocalCobrowserWorkspace = useCallback(() => {
    setLocalCobrowserOpen(false);
    if (!serverCollabAvailableRef.current) {
      collabDismissCommitted.value = false;
      collabDismissProgress.value = 1;
      setCollabDismissed(true);
    }
  }, [collabDismissCommitted, collabDismissProgress]);
  const showCloseLocalCobrowserInMenu =
    Boolean(conversationId) && localCobrowserOpen && !serverCollabAvailable && collabSideBySide;

  const convMenuActions = useMemo<ConvMenuEntry[]>(
    () => [
      { id: 'info', title: '对话信息', image: 'info.circle' },
      ...(conversationId
        ? [
            showCloseLocalCobrowserInMenu
              ? { id: 'cobrowser_close', title: '关闭浏览器分屏', image: 'xmark.circle' }
              : { id: 'cobrowser', title: '浏览器标签', image: 'globe' },
            { id: 'draft_visibility', title: '草稿区可见授权', image: 'folder' },
          ]
        : []),
      { id: 'diag', title: '复制诊断资料', image: 'doc.on.clipboard' },
      {
        id: 'voice',
        title: '',
        displayInline: true,
        subactions: [
          {
            id: 'tts',
            title: '本机朗读',
            image: 'speaker.wave.2',
            state: ttsAutoplay ? 'on' : 'off',
          },
          { id: 'broadcast', title: '开启播报模式', image: 'dot.radiowaves.left.and.right' },
        ],
      },
    ],
    [conversationId, showCloseLocalCobrowserInMenu, ttsAutoplay],
  );
  /* Liquid Glass（iOS26）走我们自绘的 UIMenu builder（BouncyButton），它吃扁平数组 + sectionBreakBefore
     标记来分区段。把上面的嵌套结构摊平：displayInline 组的首项打 sectionBreakBefore，native 会在此起新
     的 displayInline 区段，效果跟 MenuView 的原生分组一致。 */
  const glassMenuActions = useMemo<AnimatedCircleButtonMenuAction[]>(() => {
    const out: AnimatedCircleButtonMenuAction[] = [];
    for (const entry of convMenuActions) {
      if ('subactions' in entry) {
        entry.subactions.forEach((sub, i) => {
          out.push({ ...sub, ...(i === 0 ? { sectionBreakBefore: true } : null) });
        });
      } else {
        out.push(entry);
      }
    }
    return out;
  }, [convMenuActions]);
  const convNativeMenuBackdrop = useNativeMenuBackdrop();
  const {
    onNativeMenuOpen: onConvNativeMenuOpen,
    onNativeMenuClose: onConvNativeMenuClose,
    consumeNativeMenuAction: consumeConvNativeMenuAction,
    onBackdropTouchEnd: onConvNativeMenuBackdropTouchEnd,
  } = convNativeMenuBackdrop;

  /** 多按钮胶囊内 iOS MenuView ⋯ 按下/展开态：仅作用于 ⋯ 图标轻微变浅，不影响同胶囊其他按钮。 */
  const [convMenuCapsulePressed, setConvMenuCapsulePressed] = useState(false);
  const headerMultiButtonCapsuleRef = useRef(false);
  const onConvMenuAction = useCallback(
    (id: string) => {
      setConvMenuCapsulePressed(false);
      consumeConvNativeMenuAction();
      if (id === 'info') handleConvInfo();
      else if (id === 'cobrowser') openLocalCobrowserWorkspace();
      else if (id === 'cobrowser_close') closeLocalCobrowserWorkspace();
      else if (id === 'draft_visibility') setDraftVisibilityModalOpen(true);
      else if (id === 'tts') persistTtsAutoplay(!ttsAutoplay);
      else if (id === 'broadcast') confirmEnableBroadcastMode();
      else if (id === 'diag') handleConvDiagCopy();
    },
    [
      consumeConvNativeMenuAction,
      handleConvInfo,
      openLocalCobrowserWorkspace,
      closeLocalCobrowserWorkspace,
      handleConvDiagCopy,
      persistTtsAutoplay,
      ttsAutoplay,
    ],
  );
  const onConvMenuPressAction = useCallback(
    (e: { nativeEvent: { event: string } }) => {
      onConvMenuAction(e.nativeEvent.event);
    },
    [onConvMenuAction],
  );

  /** iOS MenuView 是 native UIButton.menu，press 事件抢不到，只能拿
   *  onOpenMenu / onCloseMenu 当 down/up 信号。spring 参数跟 AnimatedCircleButton
   *  对齐：按下放大到 1.12（紧、无 overshoot），关闭时回 1（一次 overshoot 再静下来）。 */
  const convMenuBtnScale = useRef(new Animated.Value(1)).current;
  const animateConvMenuPressDown = useCallback(() => {
    if (headerMultiButtonCapsuleRef.current) {
      setConvMenuCapsulePressed(true);
    }
    onConvNativeMenuOpen();
    try {
      ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: true });
    } catch {
      /* ignore */
    }
    Animated.spring(convMenuBtnScale, {
      toValue: 1.12,
      useNativeDriver: true,
      friction: 14,
      tension: 220,
    }).start();
  }, [convMenuBtnScale, onConvNativeMenuOpen]);
  const animateConvMenuPressUp = useCallback(() => {
    setConvMenuCapsulePressed(false);
    onConvNativeMenuClose();
    Animated.spring(convMenuBtnScale, {
      toValue: 1,
      useNativeDriver: true,
      friction: 5.5,
      tension: 200,
    }).start();
  }, [convMenuBtnScale, onConvNativeMenuClose]);

  /** Android ⋯ 菜单：常驻 mount + SharedValue 驱动 opacity/scale/pointerEvents，跟
   *  TodayScreen FAB 菜单同款实现，消除 conditional mount / Modal 启动延迟。 */
  const [convMenuOpen, setConvMenuOpen] = useState(false);
  const convMenuShow = useSharedValue(0);
  const convMenuCardAnimStyle = useAnimatedStyle(() => ({
    opacity: convMenuShow.value,
    transform: [{ scale: 0.1 + convMenuShow.value * 0.9 }],
    /* 菜单从右上角"长出来"——锚点 = ⋯ 圆按钮位置（右上） */
    transformOrigin: 'right top',
    pointerEvents: convMenuShow.value > 0.5 ? 'auto' : 'none',
  }));
  const convMenuBackdropAnimStyle = useAnimatedStyle(() => ({
    pointerEvents: convMenuShow.value > 0.5 ? 'auto' : 'none',
  }));
  /* ⋯ 圆按钮：菜单打开时缩小 + 淡出，视觉"被菜单吸收"。 */
  const convMenuTriggerAnimStyle = useAnimatedStyle(() => ({
    opacity: 1 - convMenuShow.value,
    transform: [{ scale: 1 - convMenuShow.value * 0.2 }],
  }));
  /** 关键时序：SharedValue 先设（UI 线程立即动画），setState 后设（主线程 re-render
   *  在后），open 80ms / close 100ms 用户感受瞬间。 */
  const openConvMenu = useCallback(() => {
    if (!conversationId) return;
    convMenuShow.value = withTiming(1, { duration: 80 });
    setConvMenuOpen(true);
  }, [conversationId, convMenuShow]);
  const closeConvMenu = useCallback(() => {
    convMenuShow.value = withTiming(0, { duration: 100 });
    setConvMenuOpen(false);
  }, [convMenuShow]);

  /* ---------- composer「+」附件菜单（引用 FlowDoc 文档 / 发送文件）---------- */
  /** iOS：菜单打开时把「+」图标淡到 0.4（让位给原生 UIMenu）。Android：整张 composer 卡片
   *  由 composerPressAnimStyle 淡出让位，「+」跟着卡片一起消失，不再单独动画（分支恒定
   *  不切换，返回 {} 安全）。 */
  const composerAttachIconAnimStyle = useAnimatedStyle(() =>
    IS_ANDROID ? {} : { opacity: 1 - composerAttachMenuShow.value * 0.6 },
  );
  /** Android popover 卡片：scale 0.1→1，transformOrigin 锚在 composer 卡片的左下角，菜单从
   *  composer 原位"长出来"（composer 同步整卡淡出让位）。left/bottom 从 SharedValue 读（见声明注释）。
   *  bottom 上叠键盘跟随项：composer 距屏底 = max(键盘高, restingNavInset) + 常量（meta row /
   *  margin），菜单开着时键盘收起/弹出，按同一增量平移即可始终贴住卡片底边（含 open 发生在键盘
   *  动画中途的竞态——基准与增量都是同一时刻快照，残差只有几帧）。 */
  const composerAttachCardAnimStyle = useAnimatedStyle(() => {
    const kbNow = Math.max(-kbAnimHeight.value, 0);
    const kbFollow = Math.max(kbNow, restingNavInset) - composerAttachMenuKbBase.value;
    return {
      opacity: composerAttachMenuShow.value,
      transform: [{ scale: 0.1 + composerAttachMenuShow.value * 0.9 }],
      transformOrigin: 'left bottom',
      left: composerAttachMenuLeft.value,
      bottom: Math.max(0, Math.min(
        composerAttachMenuBottom.value + kbFollow,
        composerAttachMenuBottomMax.value,
      ) - 45),
      pointerEvents: composerAttachMenuShow.value > 0.5 ? 'auto' : 'none',
    };
  });
  const composerAttachBackdropAnimStyle = useAnimatedStyle(() => ({
    opacity: composerAttachMenuShow.value,
  }));
  /* open 80ms / close 100ms：跟 ⋯ 菜单 / TodayScreen FAB 菜单同一节奏。 */
  const openComposerAttachMenu = useCallback(() => {
    if (attachBackdropOffTimerRef.current) {
      clearTimeout(attachBackdropOffTimerRef.current);
      attachBackdropOffTimerRef.current = null;
    }
    setAttachBackdropActive(true);
    composerAttachMenuShow.value = withTiming(1, { duration: 80 });
  }, [composerAttachMenuShow]);
  const closeComposerAttachMenu = useCallback(() => {
    if (IS_ANDROID) {
      setAttachBackdropActive(false);
    } else {
      /* iOS：UIMenu 收起的 outside tap 会穿透到 app 层，且可能晚于 onCloseMenu 抵达，
       * backdrop 多活一拍把它吞掉（250ms ≈ 菜单收起动画时长，用户无感）。 */
      attachBackdropOffTimerRef.current = setTimeout(() => {
        attachBackdropOffTimerRef.current = null;
        setAttachBackdropActive(false);
      }, 250);
    }
    composerAttachMenuShow.value = withTiming(0, { duration: 100 });
  }, [composerAttachMenuShow]);
  /** Android：按下时 measure composer 卡片屏幕坐标，菜单卡片跟 composer 左下角对齐（左边线
   *  贴卡片左边线、底边贴卡片底边），配合整卡淡出 = 「composer 变菜单」：
   *  bottom = winH − 卡片底 Y，同时快照当时的键盘基准 max(键盘高, restingNavInset) 与
   *  bottom 上限（菜单顶 ≤ insets.top+8，按当时 menuH 折算）；此后键盘任何升降由
   *  composerAttachCardAnimStyle 的跟随项逐帧补偿，菜单跟 composer 一起走。
   *  菜单高取常驻 onLayout 实测值（未测到时用 4 项估算兜底）。
   *  坐标直写 SharedValue，跟 show 动画同帧生效。
   *  精确性前提：measure 时卡片祖先矩阵必须是 identity——+ 的 onPressIn 已把按压放大
   *  guard 掉（见 onComposerAttachPressIn），否则测出的坐标带 scale 偏移。
   *  ⚠️ 不要改成「同批 measure 一个 overlay 参照相减」的差分方案：overlay 子树的
   *  measureInWindow 回读比视觉位置少 insets.top（Fabric + stack card 实测），跟 composer
   *  子树不同系，跨系相减会把菜单压低一个状态栏高；height 两系一致，origin 差异在
   *  bottom 锚定下天然抵消，winH 公式已 screencap 验证（见 memory chatscreen-overlay-positioning）。 */
  const openAndroidComposerAttachMenu = useCallback(() => {
    const node = composerCardRef.current;
    if (node?.measureInWindow) {
      node.measureInWindow((x, y, _w, h) => {
        const menuH = composerAttachMenuHeightRef.current || 200;
        const winH = Dimensions.get('window').height;
        composerAttachMenuLeft.value = Math.max(8, x);
        composerAttachMenuBottom.value = winH - (y + h);
        composerAttachMenuKbBase.value = Math.max(
          Math.max(-kbAnimHeight.value, 0),
          restingNavInset,
        );
        composerAttachMenuBottomMax.value = winH - (insets.top + 8) - menuH;
        openComposerAttachMenu();
      });
    } else {
      openComposerAttachMenu();
    }
  }, [
    composerAttachMenuLeft,
    composerAttachMenuBottom,
    composerAttachMenuKbBase,
    composerAttachMenuBottomMax,
    kbAnimHeight,
    restingNavInset,
    openComposerAttachMenu,
    insets.top,
  ]);

  /** iOS MenuView 的两项（SF Symbol image）：对齐 Desktop lucide 图标 —— FlowDoc 用 FileText
   *  (=doc.text)，发送文件用 Upload (=square.and.arrow.up 托盘+上箭头)。
   *  imageColor 必填：新架构下 @react-native-menu/menu 对未指定 imageColor 的 action 会默认传 0
   *  （= 透明色），而 native 端无条件 image.withTintColor(uiColor(imageColor), .alwaysOriginal) →
   *  SF Symbol 被染成全透明、完全看不见。显式给 textPrimary（随主题翻转）让图标以标签同色渲染。 */
  /* 「+」菜单向上弹（composer 在屏底 → UIMenu 在按钮上方展开）。iOS 对**向上展开**的 UIMenu 会把
     数组顺序上下翻转，让首项贴近按钮（落在最下）—— 所以数组顺序要跟期望视觉顺序**相反**：
       - 发送文件放数组首位 → 翻转后落在视觉**底部**
       - FlowDoc 裸项放数组末位 → 翻转后落在视觉**顶部**
     发送文件用 displayInline 分组，UIMenu 在它与 FlowDoc 之间自动画分隔线。
     （⋯ 菜单在顶栏、向下展开不翻转，所以那边是「裸项在前 / inline 组在后」；这里向上必须反过来。）
     leaf id 仍是 'flowdoc' / 'file'，onPressAction 分发不受影响。对齐 Desktop「文档 / 分隔线 / 发送文件」。 */
  const composerAttachMenuActions = useMemo(
    () => [
      /* 发送文件拆成三个子项，同放一个 displayInline 组（组内无分隔线，只跟 FlowDoc 之间有）。
         组内顺序同样受向上翻转影响：数组 [文件, 拍照, 相册] → 视觉自上而下 [相册, 拍照, 文件]。 */
      {
        id: 'file-group',
        title: '',
        displayInline: true,
        subactions: [
          { id: 'file-pick', title: '从文件选择', image: 'square.and.arrow.up', imageColor: colors.textPrimary },
          { id: 'camera', title: '拍照', image: 'camera', imageColor: colors.textPrimary },
          { id: 'photo-pick', title: '从相册选择', image: 'photo.on.rectangle', imageColor: colors.textPrimary },
        ],
      },
      { id: 'conversation', title: '引用对话或消息', image: 'bubble.left.and.bubble.right', imageColor: colors.textPrimary },
      { id: 'flowdoc', title: '引用 FlowDoc 文档', image: 'doc.text', imageColor: colors.textPrimary },
    ],
    [colors.textPrimary],
  );
  const removePendingAttachment = useCallback(
    (id: string) => {
      const target = pendingAttachmentsRef.current.find(a => a.id === id);
      cancelDraftAttachmentUpload(composerDraftKeyRef.current, id, target?.localRelPath);
      commitPendingAttachments(prev => prev.filter(a => a.id !== id));
      setPendingImageMarkupTarget(prev => (prev?.attachment.id === id ? null : prev));
      setAttachThumbFallback(prev => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    },
    [commitPendingAttachments],
  );
  const openPendingImageMarkup = useCallback(
    (attachment: PendingAttachment, initialMode: 'preview' | 'draw') => {
      setPendingImageMarkupTarget({
        attachment,
        draftKey: composerDraftKeyRef.current,
        initialMode,
      });
    },
    [],
  );
  /** 确认手绘红线标注：校验当前会话与附件仍有效后，原地替换、清旧 URL 并触发新图上传与草稿持久化。 */
  const handleConfirmAnnotatedAttachment = useCallback(
    (result: AnnotatedImageConfirmResult) => {
      const outcome = applyAnnotatedAttachmentReplacement({
        activeDraftKey: composerDraftKeyRef.current,
        targetDraftKey: result.draftKey,
        attachments: pendingAttachmentsRef.current,
        attachmentId: result.attachmentId,
        annotatedUri: result.localUri,
        annotatedLocalRelPath: result.localRelPath,
        annotatedSize: result.size,
        annotatedMime: result.mime,
      });
      if (!outcome.applied || !outcome.updatedItem) {
        cleanupStagedAttachmentFile(result.localRelPath).catch(() => undefined);
        return;
      }
      const oldRelPath =
        outcome.previousLocalRelPath && outcome.previousLocalRelPath !== result.localRelPath
          ? outcome.previousLocalRelPath
          : undefined;
      cancelDraftAttachmentUpload(result.draftKey, result.attachmentId, oldRelPath);
      if (!session) {
        const failedItem: PendingAttachment = {
          ...outcome.updatedItem,
          status: 'error',
          error: '登录状态已失效，请重新登录后重试',
          canRetry: true,
        };
        commitPendingAttachments(
          () => outcome.nextAttachments.map(a => (a.id === result.attachmentId ? failedItem : a)),
          true,
        );
        return;
      }
      commitPendingAttachments(() => outcome.nextAttachments, true);
      setAttachThumbFallback(prev => {
        if (!prev[result.attachmentId]) return prev;
        const copy = { ...prev };
        delete copy[result.attachmentId];
        return copy;
      });
      void startDraftAttachmentUpload({
        draftKey: result.draftKey,
        session,
        attachment: outcome.updatedItem,
      });
    },
    [session, commitPendingAttachments],
  );
  /** 单个文件/资源 → 入队 pendingAttachments 并通过模块级协调器上传到 /api/file_to_url。
   *  支持切会话/回退后在后台完成并安全回写原会话草稿；若指定 replaceId 则原地替换保序。 */
  const enqueueAttachmentUpload = useCallback(
    (
      file: { uri: string; name: string; mime: string; size?: number },
      replaceId?: string,
    ) => {
      const sess = session;
      if (!sess || !composerAccessRef.current.act) return;
      const draftKey = composerDraftKeyRef.current;
      const id = replaceId || `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const name = (file.name && file.name.trim()) || 'attachment';
      const mime = (file.mime && file.mime.trim()) || 'application/octet-stream';
      const size = typeof file.size === 'number' ? file.size : undefined;
      if (replaceId) {
        const old = pendingAttachmentsRef.current.find(a => a.id === replaceId);
        cancelDraftAttachmentUpload(draftKey, replaceId, old?.localRelPath);
      }
      const nextItem: PendingAttachment = {
        id,
        name,
        mime,
        size,
        uri: file.uri,
        status: 'uploading',
      };
      commitPendingAttachments(prev =>
        replaceId ? prev.map(a => (a.id === replaceId ? nextItem : a)) : [...prev, nextItem],
      );
      setAttachThumbFallback(prev => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      void startDraftAttachmentUpload({
        draftKey,
        session: sess,
        attachment: nextItem,
      });
    },
    [session, commitPendingAttachments],
  );
  /** 失败态且本地文件仍可用的附件：一键重试上传，保持原顺序。 */
  const retryPendingAttachment = useCallback(
    (id: string) => {
      const sess = session;
      if (!sess || !composerAccessRef.current.act) return;
      const target = pendingAttachmentsRef.current.find(a => a.id === id);
      if (!target || target.status !== 'error' || !target.canRetry) return;
      const draftKey = composerDraftKeyRef.current;
      commitPendingAttachments(prev =>
        prev.map(a => (a.id === id ? { ...a, status: 'uploading', error: undefined } : a)),
      );
      void startDraftAttachmentUpload({
        draftKey,
        session: sess,
        attachment: target,
      });
    },
    [session, commitPendingAttachments],
  );
  /** 失败态且本地文件已失效/损坏/过期的附件：按原类型重新选择并原地替换（保留原顺序）。 */
  const repickPendingAttachment = useCallback(
    async (target: PendingAttachment) => {
      if (!session) return;
      if (isChatImageAttachment(target.name, target.mime)) {
        try {
          const result = await launchImageLibrary({ mediaType: 'photo', selectionLimit: 1 });
          if (result?.didCancel) return;
          if (result?.errorCode) {
            setError(result.errorMessage || '相册出错');
            return;
          }
          const asset = (result?.assets || []).find(a => a?.uri);
          if (!asset?.uri) return;
          enqueueAttachmentUpload(
            {
              uri: asset.uri,
              name: asset.fileName || `image-${Date.now()}.jpg`,
              mime: asset.type || 'image/jpeg',
              size: asset.fileSize,
            },
            target.id,
          );
        } catch (err) {
          setError(err instanceof Error ? err.message : '打开相册失败');
        }
        return;
      }
      try {
        const picked = await pick({ type: [types.allFiles], allowMultiSelection: false });
        const f = (picked || []).find(x => x && x.uri);
        if (!f?.uri) return;
        enqueueAttachmentUpload(
          {
            uri: f.uri,
            name: (f.name && f.name.trim()) || 'attachment',
            mime: (f.type && f.type.trim()) || 'application/octet-stream',
            size: typeof f.size === 'number' ? f.size : undefined,
          },
          target.id,
        );
      } catch (err) {
        if (isErrorWithCode(err) && err.code === errorCodes.OPERATION_CANCELED) return;
        setError(err instanceof Error ? err.message : '选择文件失败');
      }
    },
    [session, enqueueAttachmentUpload],
  );
  /** react-native-image-picker 结果 → 逐个资源入队上传（相册 / 拍照共用）。 */
  const processImagePickerResult = useCallback(
    (result: ImagePickerResponse, failMsg: string) => {
      if (result?.didCancel) return;
      if (result?.errorCode) {
        setError(result.errorMessage || failMsg);
        return;
      }
      for (const asset of result?.assets || []) {
        if (!asset?.uri) continue;
        enqueueAttachmentUpload({
          uri: asset.uri,
          name: asset.fileName || `image-${Date.now()}.jpg`,
          mime: asset.type || 'image/jpeg',
          size: asset.fileSize,
        });
      }
    },
    [enqueueAttachmentUpload],
  );
  /** 从相册选择（可多选）→ 上传。 */
  const handlePhotoLibraryPick = useCallback(async () => {
    if (!session) return;
    try {
      const result = await launchImageLibrary({ mediaType: 'photo', selectionLimit: 0 });
      processImagePickerResult(result, '相册出错');
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开相册失败');
    }
  }, [session, processImagePickerResult]);
  /** 拍照（不存进系统相册）→ 上传。 */
  const handleCameraPick = useCallback(async () => {
    if (!session) return;
    try {
      const result = await launchCamera({ mediaType: 'photo', saveToPhotos: false, presentationStyle: 'fullScreen' });
      processImagePickerResult(result, '相机出错');
    } catch (err) {
      setError(err instanceof Error ? err.message : '打开相机失败');
    }
  }, [session, processImagePickerResult]);
  /** 从文件选择（系统文件选择器，可多选）→ 上传。 */
  const handleFilePick = useCallback(async () => {
    if (!session) return;
    let picked;
    try {
      picked = await pick({ type: [types.allFiles], allowMultiSelection: true });
    } catch (err) {
      if (isErrorWithCode(err) && err.code === errorCodes.OPERATION_CANCELED) return;
      setError(err instanceof Error ? err.message : '选择文件失败');
      return;
    }
    for (const f of (picked || []).filter((x) => x && x.uri)) {
      enqueueAttachmentUpload({
        uri: f.uri,
        name: (f.name && f.name.trim()) || 'attachment',
        mime: (f.type && f.type.trim()) || 'application/octet-stream',
        size: typeof f.size === 'number' ? f.size : undefined,
      });
    }
  }, [session, enqueueAttachmentUpload]);
  /** 菜单项分发（iOS MenuView / Android popover 共用）。 */
  const onComposerAttachAction = useCallback(
    (id: string) => {
      if (!composerAccessRef.current.act) return;
      if (id === 'conversation') setConversationRefPicker('composer');
      else if (id === 'flowdoc') setComposerPickerOpen(true);
      else if (id === 'photo-pick') void handlePhotoLibraryPick();
      else if (id === 'camera') void handleCameraPick();
      else if (id === 'file-pick') void handleFilePick();
    },
    [handlePhotoLibraryPick, handleCameraPick, handleFilePick],
  );
  const onComposerAttachMenuView = useCallback(
    (e: { nativeEvent: { event: string } }) => onComposerAttachAction(e.nativeEvent.event),
    [onComposerAttachAction],
  );

  const handleNewConversation = useCallback(async () => {
    if (loading) return;
    const bidForCreate = String(draftAgentId || '').trim();
    setError('');
    setConversationId('');
    conversationIdRef.current = '';
    setConversationTitle('');
    setMessages([]);
    setPendingAttachments([]);
    setServerRawMessages([]);
    setContextSummaries([]);
    setActiveContextSummaryId('');
    setOpenedToolPackages([]);
    setSkillOverlayPackages([]);
    setUsageStats(null);
    setUsageRuns([]);
    conversationMetaRef.current = null;
    setConversationMeta(null);
    try {
      if (session) {
        /* 新对话始终加密；并回填 meta（含 bound agent 的 agent_profile）让随后首条消息能拼
           k_agent_wire（加密 bound agent 缺它 → server 400）。对齐草稿惰性创建与 web。 */
        const created = await createConversation(session, {
          encrypted: true,
          ...(bidForCreate ? { bound_agent_id: bidForCreate } : {}),
        });
        setConversationId(created.id);
        conversationIdRef.current = created.id;
        setConversationTitle('新对话');
        const nextMeta = {
          bound_agent_id: created.bound_agent_id,
          agent_profile: created.agent_profile,
          model: created.model,
        };
        conversationMetaRef.current = nextMeta;
        setConversationMeta(nextMeta);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建会话失败');
    }
  }, [session, loading, draftAgentId]);

  /** 从服务端 active_chat_v2_run_id 恢复流（打开会话 / 回到前台） */
  const resumeV2Stream = useCallback(
    async (runId: string, cid: string) => {
      if (!session) return;
      if (streamInFlightRef.current) return;
      /* 能不能「接着收」而不是「整轮重放」：必须同时满足
         ①上次记的游标属于同一个 run（新一轮 run 的游标空间与上一轮无关）
         ②本地确实还留着这轮的半截内容（没有的话续流会只拿到后半段，前半段永远缺）
         任一不满足就退回老路：replay_from=0 + 清空本地，慢但一定正确。
         注意判定只看游标与本地有无内容，不做任何内容比对去重 —— 服务端回放段是合并段、
         实时段是原始事件，两者粒度不同，按内容对不上。 */
      const cursorRec = resumeCursorRef.current;
      const canResumeIncrementally =
        !!cursorRec &&
        cursorRec.runId === runId &&
        cursorRec.cursor > 0 &&
        currentAssistantBlocksRef.current.length > 0;
      streamInFlightRef.current = true;
      setV2ResumeUiActive(true);
      setError('');
      setLoading(true);
      if (!canResumeIncrementally) {
        // 全量回放：本地那份要清掉，否则回放内容会叠在旧内容后面变成两份
        setStreamingText('');
        setCurrentAssistantBlocks([]);
        resumeCursorRef.current = null;
      }
      setStreamStatus('thinking');
      messageAreaRef.current?.armOnce();
      const controller = new AbortController();
      abortRef.current = controller;
      manualStopRef.current = false;
      const timeout = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
      /** 这一轮是被切后台掐断的（catch 里置位，finally 据此决定要不要保留半截内容） */
      let silentBackgroundAbort = false;
      try {
        const { streamDone, finalText, localBlocks, lastConvId } = await runV2WithHandlers({
          convId: cid,
          start: { tag: 'resume', run_id: runId },
          signal: controller.signal,
          initialReplayFrom: canResumeIncrementally ? cursorRec!.cursor : 0,
          seedBlocks: canResumeIncrementally ? currentAssistantBlocksRef.current : undefined,
        });
        clearTimeout(timeout);
        // 同上：abort 可能不抛异常就正常返回，这里补判，保留半截 + 跳过白拉的全量同步
        if (consumeBackgroundAbortFlag()) {
          silentBackgroundAbort = true;
          return;
        }
        try {
          const { conversation, messagesWindow } = await getConversation(session, lastConvId, CHAT_MESSAGES_INITIAL_LIMIT);
          applyConversationUsageState(conversation, messagesWindow);
          const raw = conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
          let synced = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
          const stillRunning = typeof conversation?.active_chat_v2_run_id === 'string' && conversation.active_chat_v2_run_id.trim();
          if (stillRunning) {
            synced = truncateMessagesAfterLastUser(synced, stillRunning);
          }
          // run 收尾：答案已并进 messages，续流快照可以清了
          if (!stillRunning && mountedRef.current) clearResumeSnapshot(lastConvId);
          /* resume 跑完后的整表对账：本轮开头那次 armOnce 早被流式中的第一次内容变化消费掉了，
             这里补一次，否则「后台期间 run 继续跑、回前台后才跑完」的最后一批消息不贴底。
             同样只在贴着底时才跟。 */
          if (messageAreaRef.current?.isAtBottom()) messageAreaRef.current.armForOpen();
          setMessages(synced);
          const t = conversation?.title?.trim();
          if (t) setConversationTitle(t);
        } catch {
          if (streamDone || finalText.trim()) {
            messageAreaRef.current?.armOnce();
            setMessages((prev) => [
              ...prev,
              {
                role: 'assistant',
                content: finalText.trim() || '(empty response)',
                blocks: localBlocks.length ? localBlocks : undefined,
                incompleteStream: !streamDone,
              },
            ]);
          }
        }
      } catch (e) {
        clearTimeout(timeout);
        const isAbort = Boolean(e && (e as { name?: string }).name === 'AbortError');
        const bgAbort = isAbort && pausedByBackgroundRef.current;
        if (bgAbort) {
          pausedByBackgroundRef.current = false;
          silentBackgroundAbort = true;
        } else if (!(isAbort && manualStopRef.current)) {
          setError(e instanceof Error ? e.message : String(e));
        }
        /* 被后台掐断：马上就要进后台了，这一发全量拉取白费（且回来还要再拉一次）。
           统一交给回前台的 AppState 分支 resync/resume。 */
        if (bgAbort) return;
        try {
          const { conversation, messagesWindow } = await getConversation(session, cid, CHAT_MESSAGES_INITIAL_LIMIT);
          applyConversationUsageState(conversation, messagesWindow);
          const raw = conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
          let synced = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
          const stillRunning = typeof conversation?.active_chat_v2_run_id === 'string' && conversation.active_chat_v2_run_id.trim();
          if (stillRunning) {
            synced = truncateMessagesAfterLastUser(synced, stillRunning);
          }
          setMessages(synced);
        } catch {
          /* ignore */
        }
      } finally {
        streamInFlightRef.current = false;
        abortRef.current = null;
        manualStopRef.current = false;
        setSubmittingReviewId('');
        setV2ResumeUiActive(false);
        setLoading(false);
        // 同上：被后台掐断就留着这半截，回前台好接着往下收（见发送路径 finally 的说明）
        if (!silentBackgroundAbort) {
          setStreamingText('');
          setCurrentAssistantBlocks([]);
          setStreamStatus('');
        }
      }
    },
    [session, runV2WithHandlers, applyConversationUsageState, consumeBackgroundAbortFlag]
  );

  useEffect(() => {
    const endBgPauseRecovery = () => {
      bgPauseRecoveringRef.current = false;
      setBgPauseRecovering(false);
    };
    const sub = AppState.addEventListener('change', (next) => {
      /* 只认 'background'，不认 'inactive'。iOS 的 inactive 是瞬时态（底部上滑进 App Switcher
       * 预览、控制中心、通知横幅、来电、系统弹窗）—— app 仍在前台、网络照跑。以前把 inactive
       * 一并当后台，正常跑着的流会被 abort 掉：finally 里 loading=false，而消息尾巴此时是
       * user（回复还没落库/已被 truncate），底下那条「Flops未回复任何内容」就闪出来，
       * 直到回到 active 起 resume 才消失。对齐 BeaconReporter 对 inactive 的处理。 */
      if (next === 'background') {
        hadBackgroundPauseRef.current = true;
        if (abortRef.current && !manualStopRef.current) {
          pausedByBackgroundRef.current = true;
          abortRef.current.abort();
          // 流是我们自己掐断的：回前台 resync/resume 定论之前，不许把「尾巴是 user」判成没回复。
          bgPauseRecoveringRef.current = true;
          setBgPauseRecovering(true);
        }
      }
      if (next !== 'active') return;
      if (!hadBackgroundPauseRef.current) return;
      hadBackgroundPauseRef.current = false;
      const sess = sessionRef.current;
      const cid = conversationIdRef.current;
      if (!sess || !cid || streamInFlightRef.current) {
        endBgPauseRecovery();
        return;
      }
      // 先用轻量 meta 接口看有没有活动 run；绝大多数情况无 run，省掉一次全量拉取。
      getConversationMeta(sess, cid)
        .then(({ conversation: meta }) => {
          const rid = meta?.active_chat_v2_run_id;
          const s = typeof rid === 'string' ? rid.trim() : '';
          if (streamInFlightRef.current || conversationIdRef.current !== cid) return;
          if (!s) {
            /* 无活动 run。若这轮流是被后台掐断的，run 多半是在后台期间跑完的 —— 不能停在本地
             * 被截断的消息尾上（那会把「Flops未回复任何内容」永久钉在页面上），拉一次全量把
             * 服务端已落库的回复补回来。没掐断过就是纯粹的前后台切换，什么都不用做。 */
            if (!bgPauseRecoveringRef.current) return;
            return getConversation(sess, cid, CHAT_MESSAGES_INITIAL_LIMIT).then(
              ({ conversation, messagesWindow }) => {
                if (streamInFlightRef.current || conversationIdRef.current !== cid) return;
                applyConversationUsageState(conversation, messagesWindow);
                const raw =
                  conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
                /* 后台跑完的回复要补进来：走的时候在看最新就跟到底。用 armForOpen 而不是
                   armOnce —— 这批消息里的图片/附件同样是随后才量出高度的，需要窗口兜住。
                   用户切后台前手动上翻过的话 isAtBottom() 是 false，这里不动，不把人拽回去。 */
                if (messageAreaRef.current?.isAtBottom()) messageAreaRef.current.armForOpen();
                setMessages(rawMessagesToLocal(raw, pendingSafetyProjectionRef.current));
                /* run 已经跑完，这份回复此刻已在 messages 里了 —— 把切后台时保留下来的那半截
                   流式内容清掉，跟 setMessages 落在同一批里，不会闪出「气泡 + 正式消息」两份。
                   （保留是给「回来还要续流」用的，这条路不续流。） */
                setCurrentAssistantBlocks([]);
                setStreamingText('');
                setStreamStatus('');
                const t = conversation?.title?.trim();
                if (t) setConversationTitle(t);
              }
            );
          }
          // 确实有活动 run 才拉全量消息做 resume。
          return getConversation(sess, cid, CHAT_MESSAGES_INITIAL_LIMIT).then(
            ({ conversation, messagesWindow }) => {
              const rid2 = conversation?.active_chat_v2_run_id;
              const s2 = typeof rid2 === 'string' ? rid2.trim() : '';
              if (!s2) return;
              applyConversationUsageState(conversation, messagesWindow);
              const raw =
                conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
              /* 能增量续流时，别再整表刷一遍 messages：本地那半截回复还在 currentAssistantBlocks
                 里，而这份服务端快照会被 truncate 掉尾巴 —— 先塌一截、增量再涨回来，视觉上就是
                 「回来先跳一下再滚回底部」。判定与 resumeV2Stream 内部同源（同一个 run + 本地
                 还有内容），不满足才按老路整表替换。 */
              const rc = resumeCursorRef.current;
              const willResumeIncrementally =
                !!rc &&
                rc.runId === s2 &&
                rc.cursor > 0 &&
                currentAssistantBlocksRef.current.length > 0;
              if (!willResumeIncrementally) {
                // 走全量回放：内容会整段重来，按需贴底
                if (messageAreaRef.current?.isAtBottom()) messageAreaRef.current.armForOpen();
                setMessages(truncateMessagesAfterLastUser(rawMessagesToLocal(raw, pendingSafetyProjectionRef.current), s2));
              }
              /* 同步跑到第一个 await 前：setLoading(true) 会在这个 then 结束前落下，
                 下面 finally 解除门控时不会露出空窗。 */
              resumeV2Stream(s2, cid);
            }
          );
        })
        .catch(() => {
          /* ignore */
        })
        .finally(endBgPauseRecovery);
    });
    return () => sub.remove();
  }, [resumeV2Stream, applyConversationUsageState]);

  // local_exec_command / local_delete：运行中自动半展开(preview)、成功结束自动折叠；记录开始/结束时间供耗时显示
  useEffect(() => {
    const now = Date.now();
    const ref = execCardTimeRef.current;
    const keysToPreview: string[] = [];
    const keysToCollapse: string[] = [];

    const handleExecLikeBlock = (block: StreamBlock, key: string) => {
      if (block.type !== 'tool') return;
      const tb = block as ToolBlock;
      if (tb.tool_name !== 'local_exec_command' && tb.tool_name !== 'local_delete') return;
      const status = tb.status;
      const result = tb.result as ToolResult | undefined;
      const exitCode = result?.exit_code ?? undefined;
      const r = result as { ok?: boolean; success?: boolean } | undefined;

      if (status === 'running' || status === 'pending') {
        if (!ref[key]) ref[key] = { startMs: now };
        keysToPreview.push(key);
      } else if (status === 'completed') {
        if (ref[key] && ref[key].completedSec === undefined)
          ref[key] = { ...ref[key], completedSec: Math.floor((now - ref[key].startMs) / 1000) };
        const okCollapse =
          tb.tool_name === 'local_exec_command'
            ? exitCode === 0
            : Boolean(r?.ok === true || r?.success === true);
        if (okCollapse) keysToCollapse.push(key);
      }
    };

    messages.forEach((msg, idx) => {
      if (msg.role !== 'assistant') return;
      const blocks = msg.blocks;
      if (!blocks?.length) return;
      blocks.forEach((block, bi) => {
        handleExecLikeBlock(block, `msg-tool-${idx}-${bi}`);
      });
    });
    (currentAssistantBlocks || []).forEach((block, bi) => {
      handleExecLikeBlock(block, `stream-tool-${bi}`);
    });

    setToolCardViewMode((prev) => {
      let next: Record<string, 'collapsed' | 'preview' | 'full'> | null = null;
      const setMode = (k: string, mode: 'collapsed' | 'preview') => {
        const cur = prev[k];
        if (cur === mode) return;
        if (!next) next = { ...prev };
        next[k] = mode;
      };
      keysToPreview.forEach((k) => setMode(k, 'preview'));
      keysToCollapse.forEach((k) => setMode(k, 'collapsed'));
      return next ?? prev;
    });
  }, [messages, currentAssistantBlocks]);

  // 与 Web 保持一致：流式文件工具（write/edit）在半折叠时总是滚到末尾，展示最新几行
  useEffect(() => {
    (currentAssistantBlocks || []).forEach((block, bi) => {
      if (block.type !== 'tool') return;
      if (block.tool_name !== 'local_write_file' && block.tool_name !== 'local_edit_file') return;
      if (block.status !== 'pending' && block.status !== 'running') return;
      const key = `stream-tool-${bi}`;
      const mode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
      if (mode !== 'preview') return;
      fileToolPreviewScrollRefs.current[key]?.scrollToEnd({ animated: false });
    });
  }, [currentAssistantBlocks, toolCardViewMode]);

  // 有执行中的 exec 卡片时每秒刷新一次，用于显示“执行中（0:05）”
  const hasRunningExec = (() => {
    const check = (blocks: StreamBlock[] | undefined) =>
      (blocks || []).some(
        (b) =>
          b.type === 'tool' &&
          ((b as ToolBlock).tool_name === 'local_exec_command' || (b as ToolBlock).tool_name === 'local_delete') &&
          ((b as ToolBlock).status === 'running' || (b as ToolBlock).status === 'pending')
      );
    if (messages.some((m) => m.role === 'assistant' && check(m.blocks))) return true;
    return check(currentAssistantBlocks);
  })();
  useEffect(() => {
    if (!hasRunningExec) return;
    const id = setInterval(() => setRunningExecTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [hasRunningExec]);

  /* 滚到顶加载更旧（尾窗分页）：getMessagesBefore → prepend 到 serverRawMessages/messages → 更新窗口。
   * 全程读 ref 取最新值（防 stale），不进依赖。prepend 前记录内容高度+偏移，onContentSizeChange 里
   * 按高度增量把视口锚回原位（见那处）。loading（流式中）不分页，避免与 truncate/流式追加打架。 */
  const loadOlderMessages = useCallback(async () => {
    if (loadingOlderRef.current) return;
    const meta = messageWindowMetaRef.current;
    if (!meta || !meta.hasOlder) return;
    const cid = conversationIdRef.current;
    if (!session || !cid) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true); // 顶部转圈（绝对定位 overlay，不占内容高度→不影响锚定）
    try {
      const { messages: older, messagesWindow: newWindow } = await getMessagesBefore(
        session,
        cid,
        meta.viewStart
      );
      if (conversationIdRef.current !== cid) return;
      if (older.length === 0) {
        if (newWindow) setMessageWindowMeta(newWindow);
        return;
      }
      const combined = [...older, ...serverRawMessagesRef.current];
      /* prepend 后保持可见位置交给 ScrollView 的 maintainVisibleContentPosition（原生帧级维持），
       * 无需手动 scrollTo —— 顶部插入更早消息时，当前可见消息自动稳在原位。 */
      setServerRawMessages(combined);
      setMessages(rawMessagesToLocal(combined, pendingSafetyProjectionRef.current));
      setMessageWindowMeta(newWindow ?? meta);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn('[chat] load older failed:', (e as Error)?.message || e);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [session]);

  // 从历史对话列表进入时，根据路由参数加载对话
  useEffect(() => {
    const id = routeConversationId;
    const draftKey = session && id ? composerDraftKey(session, id) : null;
    if (!id || !session) {
      loadedConversationIdRef.current = null;
      setConversationHistoryLoading(false);
      return;
    }
    // 同一会话已加载过：effect 因别的依赖抖动 re-fire 时不重拉重解密、保留现有(可能已分页的)消息
    if (loadedConversationIdRef.current === id && composerHistoryAccess === draftKey) {
      setConversationHistoryLoading(false);
      return;
    }
    let cancelled = false;
    let failed = false;
    const controller = new AbortController();
    const gen = ++conversationRouteFetchGenRef.current;
    setComposerMetaAccess(null);
    setComposerHistoryAccess(null);
    setConversationHistoryLoading(true);
    if (conversationIdRef.current !== id) {
      conversationIdRef.current = id;
      setConversationId(id);
      setMessages([]);
    }
    void getConversationMeta(session, id, controller.signal, { resolveComposerKey: true })
      .then(({ conversation }) => {
        if (!cancelled && !failed && gen === conversationRouteFetchGenRef.current &&
            conversation.id === id && !conversation.locked_reason &&
            (!conversation.encrypted || getCachedKConv(id))) {
          setComposerMetaAccess(draftKey);
        }
      }).catch(() => {});
    getConversation(session, id, CHAT_MESSAGES_INITIAL_LIMIT)
      .then(({ conversation, messagesWindow }) => {
        if (cancelled || gen !== conversationRouteFetchGenRef.current) return;
        const tUi0 = perfNowMs();
        if (conversation?.id !== id) throw new Error('对话标识不匹配');
        if (!conversation.locked_reason && (!conversation.encrypted || getCachedKConv(id))) {
          setComposerHistoryAccess(draftKey);
        } else {
          failed = true;
          setComposerMetaAccess(null);
        }
        setConversationHistoryLoading(false);
        const raw = conversation?.messages && Array.isArray(conversation.messages) ? conversation.messages : [];
        /* 打开对话：不是滚一次就完事——图片/附件/流式气泡的高度都是随后才量出来的，
           所以武装一个窗口，这段时间内容每次变高都重新贴到底（用户一碰列表即作废）。 */
        messageAreaRef.current?.armForOpen();
        const rid = conversation?.active_chat_v2_run_id;
        const runId = typeof rid === 'string' ? rid.trim() : '';
        const tMap0 = perfNowMs();
        applyConversationUsageState(conversation, messagesWindow);
        let localMsgs = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
        if (runId) {
          localMsgs = truncateMessagesAfterLastUser(localMsgs, runId);
        }
        const tMap1 = perfNowMs();
        setMessages(localMsgs);
        setConversationId(id);
        conversationIdRef.current = id;
        loadedConversationIdRef.current = id; // 标记已完整加载，后续 dep 抖动跳过重拉
        setConversationTitle(conversation?.title?.trim() || '新对话');
        convProfileLog('ChatScreen.routeOpen.afterGet', {
          conversationId: id,
          rawMessageCount: raw.length,
          localMessageCount: localMsgs.length,
          hasActiveRun: Boolean(runId),
          rawToLocalMs: Math.round(tMap1 - tMap0),
          syncWorkBeforeSetStateMs: Math.round(tMap1 - tUi0),
        });
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const tPaint = perfNowMs();
            convProfileLog('ChatScreen.routeOpen.after2xRAF', {
              conversationId: id,
              msSinceUiStart: Math.round(tPaint - tUi0),
            });
          });
        });
        if (runId) {
          /* 上次卸载（比如切去今日页）时留下的续流快照：conversation + run 都对得上就把半截
             内容与游标恢复回来，resumeV2Stream 里的 canResumeIncrementally 随之成立，
             接着往下收而不是整轮重放。对不上 / 过期 / 没有 → 什么都不做，走原来的全量回放。 */
          const snap = takeResumeSnapshot(id, runId);
          if (snap) {
            setCurrentAssistantBlocks(snap.blocks);
            setStreamingText(snap.text);
            setStreamStatus(snap.status);
            currentAssistantBlocksRef.current = snap.blocks;
            resumeCursorRef.current = { runId, cursor: snap.cursor };
          }
          resumeV2Stream(runId, id);
        } else {
          setLoading(false);
        }
      })
      .catch((e) => {
        if (cancelled || gen !== conversationRouteFetchGenRef.current) return;
        setConversationHistoryLoading(false);
        failed = true;
        setComposerMetaAccess(null);
        setError(e instanceof Error ? e.message : '打开对话失败');
        setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [routeConversationId, session, resumeV2Stream, applyConversationUsageState]);

  const subscribeHistoryInvalidation = useSubscribeHistoryInvalidation();
  const isFocused = useIsFocused();
  const [historyRevision, setHistoryRevision] = useState(0);
  const appliedHistoryRevision = useRef(0);
  useFocusEffect(useCallback(() => {
    setHistoryRevision(revision => revision + 1);
    return subscribeHistoryInvalidation(id => {
      if (!id || id === conversationIdRef.current || id === params?.conversationId) {
        setHistoryRevision(revision => revision + 1);
      }
    });
  }, [params?.conversationId, subscribeHistoryInvalidation]));

  const { streamConnected: inboxConnected } = useConversationsStatus();
  const historyFetchInFlight = useRef(false);
  useEffect(() => {
    if (inboxConnected || !isFocused || !session || !conversationId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (AppState.currentState === 'active' && !streamInFlightRef.current && !historyFetchInFlight.current) {
        try {
          const { conversation: meta } = await getConversationMeta(session, conversationId, controller.signal);
          const previous = appliedHistory.current;
          if (!controller.signal.aborted && conversationIdRef.current === conversationId &&
              (meta.id !== previous?.id || meta.updated_at !== previous?.updated_at ||
                meta.active_chat_v2_run_id !== previous?.active_chat_v2_run_id ||
                (typeof meta.message_count === 'number' && meta.message_count !== messageWindowMetaRef.current?.total))) {
            setHistoryRevision(revision => revision + 1);
          }
        } catch {
          // Recover on the next check or when inbox reconnects.
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
    };
    timer = setTimeout(poll, 5000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [inboxConnected, isFocused, session, conversationId]);

  useEffect(() => {
    const cid = conversationId;
    if (!session || !cid || !isFocused || loading || conversationHistoryLoading || loadingOlder ||
        streamInFlightRef.current || AppState.currentState === 'background' ||
        appliedHistoryRevision.current === historyRevision) return;
    const controller = new AbortController();
    historyFetchInFlight.current = true;
    void getConversation(session, cid, CHAT_MESSAGES_INITIAL_LIMIT, false, controller.signal)
      .then(({ conversation, messagesWindow }) => {
        if (controller.signal.aborted || conversationIdRef.current !== cid || streamInFlightRef.current ||
            AppState.currentState === 'background') return;
        appliedHistoryRevision.current = historyRevision;
        const runId = conversation.active_chat_v2_run_id?.trim();
        const parked = runId && runId === conversation.pending_user_interaction?.run_id;
        const raw = Array.isArray(conversation.messages) ? conversation.messages : [];
        applyConversationUsageState(conversation, messagesWindow);
        if (messageAreaRef.current?.isAtBottom()) messageAreaRef.current.armForOpen();
        const local = rawMessagesToLocal(raw, pendingSafetyProjectionRef.current);
        setMessages(runId && !parked ? truncateMessagesAfterLastUser(local, runId) : local);
        if (conversation.title?.trim()) setConversationTitle(conversation.title.trim());
        if (runId && !parked) {
          void resumeV2Stream(runId, cid);
        } else {
          setCurrentAssistantBlocks([]);
          setStreamingText('');
          setStreamStatus('');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) historyFetchInFlight.current = false;
      });
    return () => {
      historyFetchInFlight.current = false;
      controller.abort();
    };
  }, [session, conversationId, isFocused, loading, conversationHistoryLoading, loadingOlder,
    historyRevision, applyConversationUsageState, resumeV2Stream]);

  /** 按 review_id 在 currentAssistantBlocks 与 messages 中同步打补丁，避免点完按钮要等命令跑完才有反馈 */
  const patchToolBlocksByReviewId = useCallback(
    (reviewId: string, patch: Partial<ToolBlock>) => {
      if (!reviewId) return;
      setCurrentAssistantBlocks((prev) =>
        prev.map((b) =>
          b?.type === 'tool' && (b as ToolBlock).review_id === reviewId ? { ...(b as ToolBlock), ...patch } : b,
        ),
      );
      setMessages((prev) =>
        prev.map((msg) => {
          if (msg.role !== 'assistant' || !Array.isArray(msg.blocks)) return msg;
          return {
            ...msg,
            blocks: msg.blocks.map((b) =>
              b?.type === 'tool' && (b as ToolBlock).review_id === reviewId
                ? { ...(b as ToolBlock), ...patch }
                : b,
            ),
          };
        }),
      );
    },
    []
  );

  /* 挂起决策（授权 / 安全确认 / 选择题）提交成功后：服务端会自主起一个**新的**续起 run（新 run_id），
     其流式续跑内容不会自动推到本端——原挂起 run 的流早在挂起时就以 suspended_awaiting_user 收束了。
     这里轮询对话 lite meta 直到新 active_chat_v2_run_id 出现，再 subscribe_only 接上它的流（replay+实时）。
     不做的话：服务端续起成功、内容已生成，但 Mobile 不实时展示，用户以为卡死、刷新才看到（本 bug）。
     对齐 Web/Desktop 的 pollResumeRunAfterDecision。25×600ms≈15s 超时兜底，切走对话/已在流即停。 */
  const pollResumeRunAfterDecision = useCallback(
    (cid: string) => {
      const id = String(cid || '').trim();
      if (!id || !session) return;
      let tries = 0;
      const timer = setInterval(async () => {
        tries += 1;
        if (
          id !== String(conversationIdRef.current || '').trim() ||
          streamInFlightRef.current ||
          tries >= 25
        ) {
          clearInterval(timer);
          return;
        }
        try {
          const { conversation } = await getConversationMeta(session, id);
          const rid =
            typeof conversation?.active_chat_v2_run_id === 'string'
              ? conversation.active_chat_v2_run_id.trim()
              : '';
          if (rid) {
            clearInterval(timer);
            void resumeV2Stream(rid, id); // subscribe_only + replay 接上续起 run
          }
        } catch {
          /* 网络抖动等：忽略，下次重试 */
        }
      }, 600);
    },
    [session, resumeV2Stream]
  );

  const handleSafetyDecision = useCallback(
    async (reviewId: string, decision: 'approve' | 'reject', cardConversationId?: string) => {
      const targetConversationId = cardConversationId || conversationId;
      if (!session || !targetConversationId) return;
      const optimisticStatus: ToolBlock['status'] =
        decision === 'approve' ? 'confirming' : 'rejected_by_user';
      setSubmittingReviewId(reviewId);
      patchToolBlocksByReviewId(reviewId, { status: optimisticStatus });
      try {
        await submitSafetyDecision(session, targetConversationId, reviewId, decision);
        if (pendingSafetyProjectionRef.current?.review_id === reviewId) pendingSafetyProjectionRef.current = null;
        if (decision === 'approve') setStreamStatus('tool_running');
        // 决策成功 → 服务端起新续起 run（approve/reject 都续跑，reject 也要把结果喂回 agent 收尾），
        // 主动轮询接上它的流（否则续跑内容不实时展示、用户以为卡死）。
        pollResumeRunAfterDecision(targetConversationId);
      } catch (e) {
        // 回滚乐观更新，让安全卡片再出现一次让用户重试
        patchToolBlocksByReviewId(reviewId, { status: 'awaiting_confirmation' });
        setError(e instanceof Error ? e.message : '提交确认失败');
      } finally {
        setSubmittingReviewId('');
      }
    },
    [session, conversationId, patchToolBlocksByReviewId, pollResumeRunAfterDecision]
  );

  const patchToolBlocksByAuthRequestId = useCallback(
    (requestId: string, patch: Partial<ToolBlock>) => {
      if (!requestId) return;
      setCurrentAssistantBlocks((prev) =>
        prev.map((b) =>
          b?.type === 'tool' && (b as ToolBlock).auth_request?.request_id === requestId ? { ...(b as ToolBlock), ...patch } : b,
        ),
      );
      setMessages((prev) =>
        prev.map((msg) => {
          if (msg.role !== 'assistant' || !Array.isArray(msg.blocks)) return msg;
          return {
            ...msg,
            blocks: msg.blocks.map((b) =>
              b?.type === 'tool' && (b as ToolBlock).auth_request?.request_id === requestId ? { ...(b as ToolBlock), ...patch } : b,
            ),
          };
        }),
      );
    },
    []
  );

  const handleAuthorizationDecision = useCallback(
    async (payload: NonNullable<ToolBlock['auth_request']> & { decision: 'approve' | 'reject' }) => {
      if (!session) return;
      const kind = payload?.kind === 'access' ? 'access' : 'titles';
      const requestId = String(payload?.request_id || '').trim();
      const decision = payload?.decision;
      const requester = String(payload?.requester_conversation_id || conversationId || '').trim();
      if (!requestId || (decision !== 'approve' && decision !== 'reject') || !requester) return;
      if (submittingAuthorizationId) return;
      // 清投影，避免 effect 又把 block 翻回 awaiting_authorization
      setPendingAuthProjection(null);
      setSubmittingAuthorizationId(requestId);
      // 乐观置态：与 ask/safety 一致，点击即把工具卡推进（confirming/rejected），右上角徽标随之
      // 切「提交中」覆盖「待授权」，而非二者并存。失败再回滚成 awaiting_authorization。
      const optimisticStatus = decision === 'approve' ? 'confirming' : 'rejected_by_user';
      patchToolBlocksByAuthRequestId(requestId, { status: optimisticStatus, authorization_error: '' });
      try {
        if (kind === 'access') {
          await submitConversationAccessDecision(session, {
            requestId,
            decision,
            requesterConversationId: requester,
            targetConversationId: String(payload?.target_conversation_id || ''),
          });
        } else {
          await submitConversationTitlesDecision(session, {
            requestId,
            decision,
            requesterConversationId: requester,
            targetIds: Array.isArray(payload?.target_ids) ? payload.target_ids : [],
          });
        }
        // 决策成功 → 服务端起新续起 run，主动轮询接上它的流（否则续跑内容不实时展示、用户以为卡死）。
        pollResumeRunAfterDecision(requester);
      } catch (e) {
        patchToolBlocksByAuthRequestId(requestId, {
          status: 'awaiting_authorization',
          authorization_error: e instanceof Error ? e.message : '提交授权失败',
        });
      } finally {
        setSubmittingAuthorizationId('');
      }
    },
    [session, conversationId, submittingAuthorizationId, patchToolBlocksByAuthRequestId, pollResumeRunAfterDecision]
  );


  /* ── 渲染链的叶子 helper ────────────────────────────────────────────────
     统一上移到卡片渲染器之前：下面每个渲染器都被包成 useCallback，这几个会出现在
     它们的依赖数组里，声明必须在前，否则依赖数组求值时踩 TDZ。 */
  const renderToolCardSafetyActions = useCallback((reviewId: string, isSubmitting: boolean, cardConversationId?: string) => {
    return (
      <View style={styles.safetyActions}>
        <TouchableOpacity
          style={styles.safetyBtn}
          onPress={() => handleSafetyDecision(reviewId, 'reject', cardConversationId)}
          disabled={isSubmitting}
        >
          <Text style={styles.safetyBtnText}>拒绝</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.safetyBtn, styles.safetyBtnPrimary]}
          onPress={() => handleSafetyDecision(reviewId, 'approve', cardConversationId)}
          disabled={isSubmitting}
        >
          <Text style={styles.safetyBtnPrimaryText}>{isSubmitting ? '提交中...' : '确认执行'}</Text>
        </TouchableOpacity>
      </View>
    );
  }, [handleSafetyDecision, styles.safetyActions, styles.safetyBtn, styles.safetyBtnPrimary, styles.safetyBtnPrimaryText, styles.safetyBtnText]);

  // 工具授权（批量标题解密 / 档B对话访问）：按钮内嵌进 list_conversations / request_conversation_access
  // 工具卡（DefaultToolCard 的 awaiting_authorization 分支），与安全确认按钮同款。
  const renderToolCardAuthorizationActions = useCallback(
    (authReq: NonNullable<ToolBlock['auth_request']>, isSubmitting: boolean, error?: string) => {
      const isAccess = authReq?.kind === 'access';
      // action=send（subagent_continue 向无钥加密对话发消息）走 access 同款加解密/决策路径，仅文案不同。
      const isSend = isAccess && (authReq as { action?: string })?.action === 'send';
      const intro = isSend
        ? '这个对话里的 agent 想向另一条加密对话发送一条消息。那条对话的密钥只有你手里有，服务端拿不到——你同意后客户端才会把它的密钥交出去（一次性），消息才会真正投递并唤醒那个对话。'
        : isAccess
          ? '这个对话里的 agent 想读取另一条加密对话的内容。那条对话的密钥只有你手里有，服务端解不开——你同意后客户端才会把它的密钥交出去（一次性）。'
          : `这个对话里的 agent 想列出你的对话来定位，其中有 ${authReq?.count || (authReq?.target_ids || []).length} 个是加密对话、标题服务端看不到。你同意后客户端才会用你的密钥把这些标题解出来交给它（只给标题、不含内容）。`;
      return (
        <View>
          <Text style={{ color: colors.textMuted, fontSize: 12, lineHeight: 18, marginBottom: 8 }}>{intro}</Text>
          {isAccess ? (
            <Text style={{ color: colors.textMuted, fontSize: 11, lineHeight: 16, marginBottom: 8 }}>
              {authReq?.reason && String(authReq.reason).trim() ? `理由：${String(authReq.reason).trim()}` : '（agent 没有说明理由）'}
              {authReq?.target_conversation_id ? `\n目标对话 id：${authReq.target_conversation_id}` : ''}
            </Text>
          ) : null}
          {error ? <Text style={{ color: '#ff8f8a', fontSize: 12, lineHeight: 17, marginBottom: 8 }}>{error}</Text> : null}
          <View style={styles.safetyActions}>
            <TouchableOpacity
              style={styles.safetyBtn}
              onPress={() => handleAuthorizationDecision({ ...authReq, decision: 'reject' })}
              disabled={isSubmitting}
            >
              <Text style={styles.safetyBtnText}>拒绝</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.safetyBtn, styles.safetyBtnPrimary]}
              onPress={() => handleAuthorizationDecision({ ...authReq, decision: 'approve' })}
              disabled={isSubmitting}
            >
              <Text style={styles.safetyBtnPrimaryText}>
                {isSubmitting ? '提交中...' : isSend ? '允许发送' : isAccess ? '允许本次读取' : '允许解密标题'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      );
    },
    [handleAuthorizationDecision, colors.textMuted, styles.safetyActions, styles.safetyBtn, styles.safetyBtnPrimary, styles.safetyBtnPrimaryText, styles.safetyBtnText],
  );

  const renderAnsiText = useCallback((text: string, maxLen: number) => {
    const raw = String(text ?? '');
    const sliced = raw.length > maxLen ? raw.slice(raw.length - maxLen) : raw;
    const segments = ansiToSegments(sliced);
    return (
      <Text selectable style={styles.toolCardCodeText}>
        {segments.map((seg, i) => (
          <Text key={i} style={seg.style}>
            {seg.text}
          </Text>
        ))}
      </Text>
    );
  }, [styles.toolCardCodeText]);

  /**
   * 与 Web `.tool-card-write-preview` / `.tool-card-diff` 一致：半折叠(preview)时 max-height 120px；
   * 流式(pending/running)时内部可滚动；非流式时底部渐变 + 「…」。
   */
  const wrapFileToolPreviewBody = useCallback((
    isFull: boolean,
    isStreaming: boolean,
    cardKey: string,
    children: React.ReactNode
  ): React.ReactNode => {
    if (isFull) {
      return <View style={styles.fileToolPreviewFullWrap}>{children}</View>;
    }
    if (isStreaming) {
      return (
        <ScrollView
          style={styles.fileToolPreviewScroll}
          contentContainerStyle={styles.fileToolPreviewScrollContent}
          nestedScrollEnabled
          showsVerticalScrollIndicator
          ref={(el) => {
            fileToolPreviewScrollRefs.current[cardKey] = el;
          }}
          onContentSizeChange={() => {
            fileToolPreviewScrollRefs.current[cardKey]?.scrollToEnd({ animated: false });
          }}
          onLayout={() => {
            fileToolPreviewScrollRefs.current[cardKey]?.scrollToEnd({ animated: false });
          }}
        >
          {children}
        </ScrollView>
      );
    }
    return (
      <View style={styles.fileToolPreviewClip}>
        {children}
        <LinearGradient
          colors={toolPreviewFadeGradient(isDark, colors)}
          style={styles.fileToolPreviewFade}
          pointerEvents="none"
        />
        <Text style={styles.fileToolPreviewEllipsis} pointerEvents="none">
          …
        </Text>
      </View>
    );
  }, [colors, isDark, styles.fileToolPreviewClip, styles.fileToolPreviewEllipsis, styles.fileToolPreviewFade, styles.fileToolPreviewFullWrap, styles.fileToolPreviewScroll, styles.fileToolPreviewScrollContent]);

  const renderSubagentBlock = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    return (
      <SubagentCard
        block={block as unknown as Record<string, unknown> as never}
        cardKey={key}
        agentLabel={subagentAgentLabel(block)}
        styles={styles as unknown as Record<string, any>}
        colors={colors as unknown as Record<string, any>}
        iconColor={colors.textSecondary}
        getToolStatusLabel={getToolStatusLabel}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
        renderToolCardAuthorizationActions={renderToolCardAuthorizationActions}
        authSubmitting={Boolean(submittingAuthorizationId && submittingAuthorizationId === block.auth_request?.request_id)}
        onOpenSubagentView={openSubagentView}
        onOpenConversation={openConversationById}
      />
    );
  }, [colors, renderToolCardSafetyActions, renderToolCardAuthorizationActions, submittingAuthorizationId, styles, submittingReviewId, getToolStatusLabel, openSubagentView]);

  const renderSubagentMetaBlock = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    return (
      <SubagentMetaCard
        block={block as unknown as Record<string, unknown> as never}
        cardKey={key}
        agentLabel={subagentAgentLabel(block)}
        styles={styles as unknown as Record<string, any>}
        renderToolCardAuthorizationActions={renderToolCardAuthorizationActions}
        authSubmitting={Boolean(submittingAuthorizationId && submittingAuthorizationId === block.auth_request?.request_id)}
      />
    );
  }, [styles, renderToolCardAuthorizationActions, submittingAuthorizationId]);

  /* show_visual 图卡回注：图内 sendPrompt(text) → 卡片 onEcho → 这里拼【图卡·title】溯源前缀，
     作为一条新的**用户消息**发出，agent 据前缀认出是自己画的哪张卡（与 Web/Desktop 同一契约）。
     忙态入待发队列、空闲直发，对齐 Web；软上限挡住"狂点把队列灌满"，回合结束（loading 落定）归零。 */
  const widgetEchoQueuedRef = useRef(0);
  useEffect(() => {
    if (!loading) widgetEchoQueuedRef.current = 0;
  }, [loading]);
  const handleWidgetEcho = useCallback(
    (title: string, text: string) => {
      if (!session) return;
      const outbound = formatWidgetEcho(title, text);
      if (loading && conversationIdRef.current) {
        if (widgetEchoQueuedRef.current >= WIDGET_ECHO_QUEUE_SOFT_MAX) return;
        widgetEchoQueuedRef.current += 1;
        void enqueueCurrentComposer({ overrideText: outbound });
        return;
      }
      void handleSendMessage({ overrideText: outbound });
    },
    [session, loading, enqueueCurrentComposer, handleSendMessage],
  );

  const renderVisualWidgetBlock = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const { error: widgetError, title, mode, code } = parseVisualWidget(block);
    return (
      <VisualWidgetCard
        key={key}
        code={code}
        mode={mode}
        title={title}
        isCompleted={block.status === 'completed'}
        error={widgetError}
        colors={colors}
        isDark={isDark}
        onEcho={(text) => handleWidgetEcho(title, text)}
      />
    );
  }, [colors, handleWidgetEcho, isDark]);

  // ask_user_question：用户点选 → POST /ask/answer 解阻塞正在等待的本轮 run（卡片自管 submitted 乐观态）
  const handleAskUserAnswer = useCallback(
    async (block: ToolBlock, answers: { header?: string; question?: string; answer: string }[]) => {
      if (!session || !conversationId) return;
      await answerAskUserQuestion(session, conversationId, answers);
      const patch = (b: StreamBlock): StreamBlock => {
        if (b.type !== 'tool' || (b !== block && (!block.tool_call_id || b.tool_call_id !== block.tool_call_id))) return b;
        const result = b.result && typeof b.result === 'object' ? b.result : {};
        return { ...b, status: 'completed', result: { ...result, status: 'answered', answers } };
      };
      setCurrentAssistantBlocks((prev) => prev.map(patch));
      setMessages((prev) => prev.map((msg) => msg.role === 'assistant'
        ? { ...msg, blocks: msg.blocks?.map(patch) } : msg));
      // 回答成功 → 服务端起新续起 run，主动轮询接上它的流（否则续跑内容不实时展示、用户以为卡死）。
      pollResumeRunAfterDecision(conversationId);
    },
    [session, conversationId, pollResumeRunAfterDecision]
  );

  const renderAskUserQuestionBlock = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    return (
      <AskUserQuestionCard
        block={block}
        cardKey={key}
        styles={styles as unknown as Record<string, object>}
        placeholderColor={colors.textMuted}
        onSubmit={(answers) => handleAskUserAnswer(block, answers)}
      />
    );
  }, [colors.textMuted, handleAskUserAnswer, styles]);

  const setToolCardMode = useCallback((cardKey: string, mode: 'collapsed' | 'preview' | 'full') => {
    setToolCardViewMode((prev) => ({ ...prev, [cardKey]: mode }));
  }, []);







  const renderReadPagesToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <ReadPagesCard
        block={block}
        cardKey={key}
        styles={styles as unknown as Record<string, object>}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        onOpenEntry={(entryKey, entry) => setReadPagesModalEntry({ cardKey: key, entryKey, entry })}
        getToolStatusLabel={getToolStatusLabel}
        viewMode={viewMode}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
        renderHeaderLoadBar={() => (
          <ReadPagesHeaderLoadBar
            trackStyle={styles.readPagesHeaderLoadBarTrack}
            barStyle={styles.readPagesHeaderLoadBarBar}
          />
        )}
      />
    );
  }, [renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode]);

  const renderFileWriteToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const fileArgs = parseFileToolArgs(block);
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FileWriteCard
        block={block}
        cardKey={key}
        fileArgs={fileArgs}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderFileEditToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const fileArgs = parseFileToolArgs(block);
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FileEditCard
        block={block}
        cardKey={key}
        fileArgs={fileArgs}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderExecCommandToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    /* 秒表的数据源是 execCardTimeRef（ref）+ Date.now()，两者都不是 state —— 真正把秒数推着走的
       是每秒自增的 runningExecTick。这里显式读一下，让它成为本 useCallback 的真实依赖，从而沿
       renderToolBlock → renderMessage → renderedMessages 一路把缓存按秒打穿。
       必须这么做而不是把 tick 手工塞进上层依赖数组：那样 eslint 会判定「多余依赖」，
       而且一旦哪天链路变了也没人能机检出来。
       跑动中的 exec 卡确实可能落在历史消息里（见 hasRunningExec 对 messages 的扫描）。 */
    void runningExecTick;
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    const timeInfo = execCardTimeRef.current[key];
    const isRunning = block.status === 'running' || block.status === 'pending';
    const elapsedSec = timeInfo && isRunning ? Math.floor((Date.now() - timeInfo.startMs) / 1000) : 0;
    const completedSec = timeInfo?.completedSec;
    return (
      <ExecCommandCard
        block={block}
        cardKey={key}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        renderAnsiText={renderAnsiText}
        formatSec={formatSec}
        elapsedSec={elapsedSec}
        completedSec={completedSec}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [renderAnsiText, renderToolCardSafetyActions, runningExecTick, setToolCardMode, styles, submittingReviewId, toolCardViewMode]);

  /** 与 FlopsDesktop SearchEngineCard.jsx 1:1（无「完全展开」行，默认折叠） */
  const renderSearchEngineToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <SearchEngineCard
        block={block}
        cardKey={key}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        onSafetyDecision={handleSafetyDecision}
        submittingReviewId={submittingReviewId}
      />
    );
  }, [handleSafetyDecision, setToolCardMode, styles, submittingReviewId, toolCardViewMode]);

  const renderFlowDocEditToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FlowDocEditCard
        block={block}
        cardKey={key}
        conversationId={conversationId || undefined}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [conversationId, renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderFlowDocPatchToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FlowDocPatchCard
        block={block}
        cardKey={key}
        conversationId={conversationId || undefined}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [conversationId, renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderFlowDocWriteToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FlowDocWriteCard
        block={block}
        cardKey={key}
        conversationId={conversationId || undefined}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [conversationId, renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderFlowDocReadToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FlowDocReadCard
        block={block}
        cardKey={key}
        conversationId={conversationId || undefined}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [conversationId, renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  const renderFlowDocGetTreeToolCard = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <FlowDocGetTreeCard
        block={block}
        cardKey={key}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        wrapFileToolPreviewBody={wrapFileToolPreviewBody}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
      />
    );
  }, [renderToolCardSafetyActions, setToolCardMode, styles, submittingReviewId, toolCardViewMode, wrapFileToolPreviewBody]);

  /** drawer 模式下不渲染返回，由 HamburgerButton 顶替；同时左缘 PanResponder 不挂，避免与 DrawerShell 左缘手势重叠。
   *  mainPane（iPad 主区嵌套栈）：能否返回看 nested navigation.canGoBack()，但左缘手势交给嵌套 stack 自带的
   *  swipe-back（gestureEnabled），不挂这里的手动 PanResponder（避免双份手势 / 与侧栏左缘冲突）。 */
  const canGoBack = (!inDrawer || mainPane) && navigation.canGoBack();
  /** 是否挂手动左缘 PanResponder：只有 iPhone 全屏 push 模式（非 inDrawer、非 mainPane）才需要。 */
  const useManualEdgeBack = canGoBack && !mainPane && !inDrawer;
  const leftEdgePan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 10,
      onPanResponderRelease: (_, gestureState) => {
        if (gestureState.dx > 60 && gestureState.moveX <= 40) {
          navigation.goBack();
        }
      },
    })
  ).current;

  const renderToolBlock = useCallback((block: Extract<StreamBlock, { type: 'tool' }>, key: string) => {
    if (
      block.tool_name === 'local_cursor_agent' ||
      block.tool_name === 'local_claude_agent' ||
      block.tool_name === 'local_codex_agent' ||
      block.tool_name === 'local_agy_agent' ||
      block.tool_name === 'subagent_start' ||
      block.tool_name === 'subagent_continue'
    ) {
      return renderSubagentBlock(block, key);
    }
    if (block.tool_name === 'subagent_find_sessions' || block.tool_name === 'subagent_get_session') {
      return renderSubagentMetaBlock(block, key);
    }
    if (block.tool_name === 'ask_user_question') {
      return renderAskUserQuestionBlock(block, key);
    }
    if (block.tool_name === 'show_visual') {
      return renderVisualWidgetBlock(block, key);
    }
    if (block.tool_name === 'open_tool_packages' || block.tool_name === 'close_tool_packages') {
      return (
        <View key={key} style={styles.toolPackageNavLine}>
          <PackageIcon size={13} color={colors.textMuted} />
          <Text style={styles.toolPackageNavLineText}>
            {getToolPackageNavLabel(block.tool_name, block.arguments)}
          </Text>
        </View>
      );
    }

    // fetch_url_rendered 只有 summarize 产出对得上 ReadPagesCard（readings）；原文形态没有对应富卡，
    // 与 read_page_raw 一样落 DefaultToolCard。旧名 read_page_subagent 恒走概括卡。
    if (
      block.tool_name === 'read_page_subagent' ||
      (block.tool_name === 'fetch_url_rendered' && isFetchUrlRenderedSummarize(block))
    ) {
      return renderReadPagesToolCard(block, key);
    }
    if (block.tool_name === 'local_write_file') {
      return renderFileWriteToolCard(block, key);
    }
    if (block.tool_name === 'local_edit_file') {
      return renderFileEditToolCard(block, key);
    }
    if (block.tool_name === 'local_exec_command') {
      return renderExecCommandToolCard(block, key);
    }
    if (block.tool_name === 'search_engine') {
      return renderSearchEngineToolCard(block, key);
    }
    if (block.tool_name === 'doc_edit_as_md') {
      return renderFlowDocEditToolCard(block, key);
    }
    if (block.tool_name === 'doc_patch_as_md') {
      return renderFlowDocPatchToolCard(block, key);
    }
    if (block.tool_name === 'doc_write_as_md') {
      return renderFlowDocWriteToolCard(block, key);
    }
    if (block.tool_name === 'doc_read') {
      return renderFlowDocReadToolCard(block, key);
    }
    if (block.tool_name === 'doc_get_tree') {
      return renderFlowDocGetTreeToolCard(block, key);
    }

    const viewMode = toolCardViewMode[key] ?? getDefaultToolCardViewMode(block.tool_name);
    return (
      <DefaultToolCard
        block={block}
        cardKey={key}
        viewMode={viewMode}
        styles={styles as unknown as Record<string, object>}
        getToolStatusLabel={getToolStatusLabel}
        setToolCardMode={setToolCardMode}
        renderToolCardSafetyActions={renderToolCardSafetyActions}
        isSubmitting={Boolean(submittingReviewId && submittingReviewId === block.review_id)}
        renderToolCardAuthorizationActions={renderToolCardAuthorizationActions}
        authSubmitting={Boolean(submittingAuthorizationId && submittingAuthorizationId === block.auth_request?.request_id)}
      />
    );
  }, [colors.textMuted, renderAskUserQuestionBlock, renderExecCommandToolCard, renderFileEditToolCard, renderFileWriteToolCard, renderFlowDocEditToolCard, renderFlowDocGetTreeToolCard, renderFlowDocPatchToolCard, renderFlowDocReadToolCard, renderFlowDocWriteToolCard, renderReadPagesToolCard, renderSearchEngineToolCard, renderSubagentBlock, renderSubagentMetaBlock, renderToolCardSafetyActions, renderToolCardAuthorizationActions, submittingAuthorizationId, renderVisualWidgetBlock, setToolCardMode, styles, submittingReviewId, toolCardViewMode]);

  const lastAssistantIdx = (() => {
    let last = -1;
    visibleMessages.forEach((m, i) => {
      if (m.role === 'assistant') last = i;
    });
    return last;
  })();

  const renderMessage = useCallback((msg: ChatMessage, idx: number) => {
    /* 稳定全局 key：viewStart + 该消息窗口内起始 raw 下标 = 不随 prepend/append 漂移的全局位置。
     * 让 maintainVisibleContentPosition 能跨「加载更旧」认出同一条视图、把它钉在原位。
     * （无 _key 的流式/乐观消息退回下标 key —— 它们在最底部，不参与顶部锚定。） */
    const stableKey = msg.client_msg_id ? `input-${msg.client_msg_id}` :
      msg._key != null
        ? `m${(messageWindowMeta?.viewStart ?? 0) + msg._key}`
        : `${msg.role}-${idx}`;
    const anchor = resolveRegenerateAnchor(visibleMessages, idx);
    const regenerate = () => handleRegenerate(anchor);
    if (msg.role === 'error') {
      return (
        <View key={stableKey} style={styles.errorWrap}>
          <Text style={styles.errorText}>{msg.content}</Text>
          <MarkdownContent text="" showRegenerateButton onRegenerate={regenerate}
            regenerateDisabled={!conversationId || loading || conversationHistoryLoading} />
        </View>
      );
    }
    if (msg.role === 'task_event') {
      // 触发：对话流里独立全宽灰条卡（穿插事件走 assistant blocks 内联，不带"重新处理"）
      return (
        <TaskEventCardView
          key={stableKey}
          taskEvent={msg.task_event}
          content={msg.content}
          conversationLocked={Boolean(convLockedReason)}
          variant="trigger"
          onOpenSubagentView={openSubagentView}
        onOpenConversation={openConversationById}
          onReprocess={
            regenerate
          }
          reprocessDisabled={!conversationId || loading || conversationHistoryLoading}
        />
      );
    }
    if (msg.role === 'user' && msg.arrival === 'injection') {
      const images = filterInjectionImages(msg.images);
      if (images.length > 0 || msg.attachments?.length) {
        return <UserInjectionInline key={stableKey} {...msg} content={msg.content || (images.length ? '图片消息' : '附件消息')} images={images} />;
      }
    }
    const isUser = msg.role === 'user';
    const isLastAssistant = !isUser && msg.role === 'assistant' && idx === lastAssistantIdx;
    let lastTextBlockIdx = -1;
    if (!isUser && msg.role === 'assistant' && msg.blocks?.length) {
      msg.blocks.forEach((b, i) => {
        if (b.type === 'text') lastTextBlockIdx = i;
      });
    }
    // 本条含"挂起等待用户"的工具卡（安全确认 / 工具授权 / ask 选择题）时，本轮尚未结束——
    // 与 Web/Desktop VirtualMessageList.msgHasAwaitingTool 一致，抑制回复结束操作栏（复制/重新生成）。
    const msgHasAwaitingTool =
      !isUser &&
      msg.role === 'assistant' &&
      Array.isArray(msg.blocks) &&
      msg.blocks.some(
        (b) =>
          b?.type === 'tool' &&
          (b?.status === 'awaiting_confirmation' ||
            b?.status === 'awaiting_authorization' ||
            // 点「允许/拒绝」后乐观置态（confirming=提交中 / rejected_by_user=已拒绝）：仍在
            // 「提交中→续跑完成」途中，本轮未结束，操作栏须继续隐藏，否则提交瞬间闪出操作行。
            b?.status === 'confirming' ||
            b?.status === 'rejected_by_user' ||
            String((b as ToolBlock)?.tool_name || '') === 'ask_user_question')
      );
    // TTS 语音播放：有缓存直接播，无缓存且回复可朗读时常驻按钮并按需合成复用。
    const msgAudio = msg.role === 'assistant' ? msg.audio : undefined;
    const msgIdStr = msg._msg_id;
    const msgRunIdStr = msg.role === 'assistant' ? msg.run_id : undefined;
    const audioSegments = msgAudio?.segments;
    const hasCachedAudio =
      isTtsPlaybackSupported() && Array.isArray(audioSegments) && audioSegments.length > 0;
    const hasSpeakableText =
      msg.role === 'assistant' &&
      !msgHasAwaitingTool &&
      !loading &&
      Boolean((msg.content || '').trim() || (Array.isArray(msg.blocks) && msg.blocks.some((b) => b.type === 'text' && (b.content || '').trim())));
    const canSynthesizeAudio = Boolean(
      isTtsPlaybackSupported() &&
        session &&
        conversationId &&
        hasSpeakableText &&
        (msgIdStr || msgRunIdStr),
    );
    const hasAudio = hasCachedAudio || canSynthesizeAudio;
    const audioIsThis = ttsPlayback.key === stableKey;
    const audioIsPlaying = audioIsThis && ttsPlayback.state === 'playing';
    const audioIsLoading = audioIsThis && ttsPlayback.state === 'loading';
    const onPlayAudio = () => {
      if (!hasAudio) return;
      void synthesizeAndTogglePlayback({
        session,
        convId: conversationId ?? '',
        msgId: msgIdStr,
        runId: msgRunIdStr,
        existingAudio: msgAudio,
        meta: {
          key: stableKey,
          title: (msg.content || '').trim().slice(0, 40) || 'Flops 语音',
          subtitle: composerAgentLabel,
          convId: conversationId ?? undefined,
        },
        onAudioCached: (newAudio) => {
          setMessages((prev) =>
            prev.map((m) =>
              m &&
              m.role === 'assistant' &&
              ((msgIdStr && m._msg_id === msgIdStr) || (msgRunIdStr && m.run_id === msgRunIdStr))
                ? { ...m, audio: newAudio as typeof m.audio }
                : m,
            ),
          );
        },
      });
    };
    const segmentUsage =
      showTokenUsageInChat && usageByAssistantIdx[idx]
        ? formatUsageTiny(usageByAssistantIdx[idx], { currencyMode: usageCurrencyDisplay })
        : undefined;
    const segmentDetail =
      showTokenUsageInChat && usageByAssistantIdx[idx]
        ? formatUsageHoverDetail(usageByAssistantIdx[idx], {
            currencyMode: usageCurrencyDisplay,
            modelPriceReference,
            selectedModelId: effectiveSelectedModel,
            scope: 'segment',
          })
        : undefined;

    const ccPl = contextCompressPlacement;
    const showCompressOnThisAssistant =
      showTokenUsageInChat &&
      Boolean(conversationId) &&
      contextCompressMessagePercent != null &&
      idx === lastAssistantIdx &&
      !loading &&
      !conversationHistoryLoading;
    const compressUsagePart = showCompressOnThisAssistant
      ? `${contextCompressMessagePercent}%已压缩`
      : '';
    const ccInside = ccPl?.kind === 'insideAssistantBlocks' && ccPl.assistantMessageIndex === idx;
    const assistantBlocks = msg.role === 'assistant' ? msg.blocks : undefined;
    const ccBlockInsert =
      ccInside && Array.isArray(assistantBlocks) && assistantBlocks.length > 0
        ? Math.min(ccPl.insertBeforeBlockIndex, assistantBlocks.length)
        : -1;

    const plyAttachmentUrls = new Set(msg.role === 'user' ? msg.attachments
      ?.filter((attachment) => isPlyAttachment(attachment.filename))
      .map((attachment) => attachment.url.trim()) : undefined);
    const messageImages = msg.role === 'user'
      ? msg.images?.filter((image) => !plyAttachmentUrls.has(image.url.trim()))
      : undefined;

    const bubble = (
      <View
        key={stableKey}
        style={[styles.bubbleWrap, isUser ? styles.userBubbleWrap : styles.assistantBubbleWrap]}
      >
        {msg.role === 'user' && <UserMessageImages images={messageImages} />}
        {!(msg.role === 'user' && !flopsRefsUnavailable(msg) && messageImages?.length && !msg.content.trim() &&
          !msg.attachments?.some((a) => !messageImages.some((image) => image.url === a.url.trim()))) && (
        <View style={[styles.bubble, isUser ? styles.userBubble : styles.assistantBubble]}>
          {!isUser && <Text style={styles.bubbleRole}>{composerAgentLabel}</Text>}
          {!isUser && msg.role === 'assistant' && assistantBlocks && assistantBlocks.length > 0 ? (() => {
            const msgIsIncomplete = Boolean(msg.incompleteStream);
            const msgRefScope = computeMessageBlocksCodeRefSuppression(assistantBlocks, msgIsIncomplete);
            return (
            <>
              {assistantBlocks.map((block, bi) => {
                const blocks = assistantBlocks;
                const prevBlock = blocks[bi - 1];
                const nextBlock = blocks[bi + 1];
                const compactAbove = prevBlock != null && isToolPackageNavBlock(prevBlock);
                const tightAfterThinking = prevBlock != null && isClosedThinkingBlock(prevBlock);
                if (block.type === 'thinking') {
                  return (
                    <ThinkingBlockView
                      block={block}
                      key={`msg-think-${idx}-${bi}`}
                      prevIsToolPackage={prevBlock != null && isToolPackageNavBlock(prevBlock)}
                      nextIsToolPackage={nextBlock != null && isToolPackageNavBlock(nextBlock)}
                    />
                  );
                }
                if (block.type === 'task_event') {
                  return (
                    <TaskEventCardView
                      key={`msg-taskevent-${idx}-${bi}`}
                      taskEvent={block.task_event}
                      content={block.content}
                      conversationLocked={Boolean(convLockedReason)}
                      variant="injection"
                      onOpenSubagentView={openSubagentView}
        onOpenConversation={openConversationById}
                    />
                  );
                }
                if (block.type === 'user_injection') {
                  return <UserInjectionInline key={`msg-userinj-${idx}-${bi}`} {...block} />;
                }
                return block.type === 'text' ? (
                  <React.Fragment key={bi}>
                    {ccInside && ccBlockInsert === bi && bi < blocks.length ? (
                      <ContextCompressDividerRow
                        activeSummary={ccPl.activeSummary}
                        rawMessages={serverRawMessages}
                        anchorRef={contextCompressAnchorRef}
                      />
                    ) : null}
                    <View
                      style={[
                        styles.assistantTextBlock,
                        compactAbove && styles.assistantTextBlockCompactAbove,
                        tightAfterThinking && styles.assistantTextBlockTightAfterThinking,
                      ]}
                    >
                      <MarkdownContent
                        text={block.content}
                        isStreaming={msgIsIncomplete}
                        suppressCodeRefs={msgRefScope.suppressByIndex[bi]}
                        initialOpenFence={msgRefScope.initialOpenFenceByIndex[bi]}
                        activeHighlightParaIdx={
                          audioIsThis
                            ? resolveActiveTtsParaIdx(
                                ttsPlayback,
                                stableKey,
                                msg.blocks!.slice(0, bi).filter((b) => b.type === 'text').length,
                              )
                            : null
                        }
                        // 回复结束操作栏（含右侧 token 用量）：挂起(awaiting/confirming 等 msgHasAwaitingTool)
                        // 或流式进行中(loading，含续起 run 流式恢复)都**整行隐藏**（左按钮 + 右 token 一起），
                        // 等流结束才显示——与 Desktop hideStreamToolbar 对齐。
                        showCopyButton={isLastAssistant && bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading}
                        showRegenerateButton={bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading}
                        showPlayButton={hasAudio && bi === lastTextBlockIdx}
                        isPlaying={audioIsPlaying}
                        isPlayLoading={audioIsLoading}
                        onPlay={hasAudio && bi === lastTextBlockIdx ? onPlayAudio : undefined}
                        onRegenerate={regenerate}
                        regenerateDisabled={!conversationId || loading || conversationHistoryLoading}
                        usageHint={bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading ? segmentUsage : undefined}
                        usageDetail={bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading ? segmentDetail : undefined}
                        compressHint={
                          bi === lastTextBlockIdx && showCompressOnThisAssistant && !msgHasAwaitingTool && !loading
                            ? compressUsagePart
                            : undefined
                        }
                        onCompressClick={
                          showCompressOnThisAssistant && bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading
                            ? scrollToContextCompressAnchor
                            : undefined
                        }
                        compressAriaLabel={
                          showCompressOnThisAssistant && bi === lastTextBlockIdx && !msgHasAwaitingTool && !loading
                            ? contextCompressScrollToAnchorTitle
                            : undefined
                        }
                      />
                    </View>
                  </React.Fragment>
                ) : (
                  <React.Fragment key={`msg-tool-${idx}-${bi}`}>
                    {ccInside && ccBlockInsert === bi ? (
                      <ContextCompressDividerRow
                        activeSummary={ccPl.activeSummary}
                        rawMessages={serverRawMessages}
                        anchorRef={contextCompressAnchorRef}
                      />
                    ) : null}
                    {renderToolBlock(block, `msg-tool-${idx}-${bi}`)}
                  </React.Fragment>
                );
              })}
              {ccInside &&
              Array.isArray(assistantBlocks) &&
              ccBlockInsert >= assistantBlocks.length ? (
                <ContextCompressDividerRow
                  activeSummary={ccPl.activeSummary}
                  rawMessages={serverRawMessages}
                  anchorRef={contextCompressAnchorRef}
                />
              ) : null}
              {/* 仅有工具块、无 assistant 文本时：与 Web ChatMessageList renderBlocks 一致（有重新生成和/或用量、压缩条）。
                  同上：挂起(msgHasAwaitingTool)或流式中(loading，含续起恢复)整行隐藏，等流结束才显示。 */}
              {lastTextBlockIdx < 0 &&
              msg.role === 'assistant' &&
              !msgHasAwaitingTool &&
              !loading ? (
                <View style={styles.assistantTextBlock}>
                  <MarkdownContent
                    text=""
                    showRegenerateButton
                    showPlayButton={hasAudio}
                    isPlaying={audioIsPlaying}
                    isPlayLoading={audioIsLoading}
                    onPlay={hasAudio ? onPlayAudio : undefined}
                    onRegenerate={
                      regenerate
                    }
                    regenerateDisabled={!conversationId || loading || conversationHistoryLoading}
                    usageHint={showTokenUsageInChat ? segmentUsage : undefined}
                    usageDetail={showTokenUsageInChat ? segmentDetail : undefined}
                    compressHint={showCompressOnThisAssistant ? compressUsagePart : undefined}
                    onCompressClick={
                      showCompressOnThisAssistant ? scrollToContextCompressAnchor : undefined
                    }
                    compressAriaLabel={
                      showCompressOnThisAssistant ? contextCompressScrollToAnchorTitle : undefined
                    }
                  />
                </View>
              ) : null}
            </>
            );
          })() : (
            isUser ? (
              <Pressable
                onLongPress={() =>
                  presentUserMessageActions(
                    msg,
                    msg.role === 'user' ? msg.flops_refs : undefined,
                  )
                }
                delayLongPress={320}
              >
                <UserMessageContent
                  images={msg.role === 'user' ? messageImages : undefined}
                  content={msg.content}
                  flopsRefs={msg.role === 'user' ? msg.flops_refs : undefined}
                  directSubagent={msg.role === 'user' ? msg.direct_subagent : undefined}
                  refsUnavailable={flopsRefsUnavailable(msg)}
                  attachments={msg.role === 'user' ? msg.attachments : undefined}
                  textStyle={styles.userText}
                />
              </Pressable>
            ) : (
              <>
                {ccInside && ccPl.insertBeforeBlockIndex <= 0 ? (
                  <ContextCompressDividerRow
                    activeSummary={ccPl.activeSummary}
                    rawMessages={serverRawMessages}
                    anchorRef={contextCompressAnchorRef}
                  />
                ) : null}
                <MarkdownContent
                  text={msg.content}
                  isStreaming={msg.role === 'assistant' && Boolean(msg.incompleteStream)}
                  activeHighlightParaIdx={
                    audioIsThis ? resolveActiveTtsParaIdx(ttsPlayback, stableKey, 0) : null
                  }
                  showCopyButton={isLastAssistant && !loading}
                  showRegenerateButton={!loading}
                  showPlayButton={hasAudio && !loading}
                  isPlaying={audioIsPlaying}
                  isPlayLoading={audioIsLoading}
                  onPlay={hasAudio && !loading ? onPlayAudio : undefined}
                  onRegenerate={regenerate}
                  regenerateDisabled={!conversationId || loading || conversationHistoryLoading}
                  usageHint={!loading ? segmentUsage : undefined}
                  usageDetail={!loading ? segmentDetail : undefined}
                  compressHint={showCompressOnThisAssistant && !loading ? compressUsagePart : undefined}
                  onCompressClick={showCompressOnThisAssistant && !loading ? scrollToContextCompressAnchor : undefined}
                  compressAriaLabel={
                    showCompressOnThisAssistant && !loading ? contextCompressScrollToAnchorTitle : undefined
                  }
                />
              </>
            )
          )}
        </View>
        )}
        {/* 用户气泡操作改为长按弹 ActionSheet（参见 presentUserMessageActions），不再常态显示按钮行 */}
      </View>
    );

    if (isUser) {
      return (
        <React.Fragment key={`frag-${stableKey}`}>
          {ccPl?.kind === 'beforeIndex' && ccPl.insertBeforeIndex === idx ? (
            <ContextCompressDividerRow
              activeSummary={ccPl.activeSummary}
              rawMessages={serverRawMessages}
              anchorRef={contextCompressAnchorRef}
            />
          ) : null}
          {bubble}
        </React.Fragment>
      );
    }

    return bubble;
  }, [composerAgentLabel, contextCompressMessagePercent, contextCompressPlacement, conversationHistoryLoading, conversationId, effectiveSelectedModel, handleRegenerate, lastAssistantIdx, loading, messageWindowMeta?.viewStart, modelPriceReference, visibleMessages, presentUserMessageActions, renderToolBlock, scrollToContextCompressAnchor, serverRawMessages, session, showTokenUsageInChat, styles.assistantBubble, styles.assistantBubbleWrap, styles.assistantTextBlock, styles.assistantTextBlockCompactAbove, styles.assistantTextBlockTightAfterThinking, styles.bubble, styles.bubbleRole, styles.bubbleWrap, styles.errorText, styles.errorWrap, styles.userBubble, styles.userBubbleWrap, styles.userText, ttsPlayback, usageByAssistantIdx, usageCurrencyDisplay]);

  /* ── 历史消息整棵子树按引用缓存 ────────────────────────────────────────────
   * live 段最贵的一笔开销：**messages 根本没变**，变的只有流式气泡，但每一帧都要把
   * 几十条历史消息重新 map 一遍 —— 每行的 formatUsageTiny / formatUsageHoverDetail、
   * 找 lastTextBlockIdx 的 blocks 扫描、以及整棵 host View 子树的 reconcile 全部重跑。
   *
   * 这里缓存的是**元素数组本身**：依赖没变时返回同一批 element 引用，React 认出引用相同
   * 会直接跳过整个子树 —— 比逐行 React.memo 更彻底（连 memo 比较器都不用跑），
   * 代价只是一个依赖数组。
   *
   * 依赖完整性由 eslint react-hooks/exhaustive-deps 机检：renderMessage 及它调用的
   * renderToolBlock → 各 render*Card 链全部包成了 useCallback，规则能一路追进去，
   * 所以这里只需要列 messages + renderMessage，深层依赖由链上每一环各自申报。
   * exec 卡的秒表是唯一一个 eslint 看不见的驱动源，已在 renderExecCommandToolCard 里
   * 用一次显式读取（void runningExecTick）把它接回依赖链，不在这儿手工补。 */
  const renderedMessages = useMemo(
    () => visibleMessages.map(renderMessage),
    [visibleMessages, renderMessage]
  );

  const showEmpty =
    visibleMessages.length === 0 && !loading && !conversationHistoryLoading;
  const streamEmptyPlaceholderResume =
    v2ResumeUiActive &&
    currentAssistantBlocks.length === 0 &&
    !(streamingText && streamingText.trim());
  // 续起 run 续接的是已存在的那条 assistant 气泡（挂起轮）→ 流式气泡不该再顶一条「Agent 名 (状态)」
  // 角色条（会重复/突兀）。与 Desktop VirtualMessageList.streamIsResumeContinuation 同款：
  // 正在 resume 且 messages 末条(跳过 tool / isMeta user)是 assistant 时隐藏该角色条。
  const streamIsResumeContinuation = (() => {
    if (!v2ResumeUiActive) return false;
    for (let j = visibleMessages.length - 1; j >= 0; j -= 1) {
      const r = String(visibleMessages[j]?.role || '');
      if (r === 'tool') continue;
      if (r === 'user' && (visibleMessages[j] as { isMeta?: boolean })?.isMeta) continue;
      return r === 'assistant';
    }
    return false;
  })();
  const streamStatusBracketLabel =
    trailingThinkingText
      ? 'thinking'
      : streamEmptyPlaceholderResume
        ? 'thinking' // 续起 run 占位与 Desktop 一致用 thinking，不显示 resuming
        : streamStatus === 'thinking'
          ? 'thinking'
          : streamStatus === 'checking_tools'
            ? 'checking tools'
            : streamStatus === 'tool_running' || streamStatus === 'tool_result'
              ? 'calling tools'
              : streamStatus === 'awaiting_safety_confirmation'
                ? 'awaiting confirmation'
                : 'talking';
  const streamStatusLabel =
    streamStatus === 'checking_tools'
      ? 'Checking tools...'
      : streamStatus === 'awaiting_safety_confirmation'
        ? '等待安全确认'
        : '';
  const streamBubblePlaceholderText = streamStatusLabel;

  /* 未登录早退。**位置很重要**：必须在本组件所有 Hook 之后 —— 原来它在消息预计算那个
     useMemo 上面，属于「条件调用 Hook」（eslint react-hooks/rules-of-hooks 一直在报），
     session 一旦从 null 变成非 null，Hook 数量就会对不上而崩。下面新增的 renderedMessages
     也是 useMemo，一并挪到早退之上。
     搬下来是安全的：从原位置到这里之间只有纯计算，没有副作用，且没有一处读 session
     （第一个用到的就是紧跟着的 <ChatMessageArea session={session}>）。 */
  if (!session) return null;

  /* 消息区元素只造一份，两种布局（平铺 / 落进 sheet）复用同一份 props。
   * **它在任何分支下都要挂着**：ChatScreen 里 20+ 处钉底/滚动命令全走 messageAreaRef 的可选链，
   * 某个分支不挂载的话钉底会静默失效（见 ChatMessageArea 头注）。所以下面两处是
   * 严格二选一，绝不会同时为空。 */
  const chatMessageArea = (
    <ChatMessageArea
      ref={messageAreaRef}
      session={session}
      conversationId={conversationId}
      messages={visibleMessages}
      serverRawMessages={serverRawMessages}
      currentAssistantBlocks={currentAssistantBlocks}
      streamingText={streamingText}
      trailingThinkingText={trailingThinkingText}
      liveInjections={liveInjections}
      onRecallInjection={recallInjection}
      recallingInjectionIds={recallingInjectionIds}
      composerCanAct={composerCanAct}
      conversationAttachmentsMap={conversationAttachmentsMap}
      contextCompressPlacement={contextCompressPlacement}
      contextCompressAnchorRef={contextCompressAnchorRef}
      bottomPin={chatBottomPinRef.current}
      showEmpty={showEmpty}
      loading={loading}
      bgPauseRecovering={bgPauseRecovering}
      conversationHistoryLoading={conversationHistoryLoading}
      reloadPending={reloadPending}
      loadingOlder={loadingOlder}
      hasOlder={Boolean(messageWindowMeta?.hasOlder)}
      composerAgentLabel={composerAgentLabel}
      streamStatusBracketLabel={streamStatusBracketLabel}
      streamBubblePlaceholderText={streamBubblePlaceholderText}
      streamIsResumeContinuation={streamIsResumeContinuation}
      renderedMessages={renderedMessages}
      conversationLocked={Boolean(convLockedReason)}
      renderToolBlock={renderToolBlock}
      onOpenSubagentView={openSubagentView}
        onOpenConversation={openConversationById}
      onRegenerate={handleRegenerate}
      onReachTop={() => void loadOlderMessages()}
      onDismissComposer={dismissComposer}
      styles={styles}
      colors={colors}
      /* 协同模式下消息区在 sheet 里，顶上没有 header 要让位 —— 但滚动内容现在是从 sheet
         顶沿起画的（负 marginTop 顶进了把手区），得自己空出把手那一条，否则静止时最上面
         那条消息会压在握把底下。给把手高 = 内容静止位置与改动前完全一致
         （原来是「内容盒从把手下沿开始 + paddingTop 20」，现在是「从顶沿开始 + 24 + 20」）。 */
      headerHeight={collabActive ? (collabSideBySide ? 0 : COLLAB_SHEET_HANDLE_H) : headerHeight}
      scrollBottomPadding={scrollBottomPadding}
      wideChat={wideChat}
      sideBySide={collabActive && collabSideBySide}
      historyOverlayBottomOverflow={insets.bottom + 32}
    />
  );

  /* ── 右上角操作簇 ──
   * 协同布局被关掉时，⋯ 左边多一个带角标的协同入口，两个选项合成**一颗胶囊**。
   *
   * 胶囊态**三端一律走自绘**（白底 + hairline + 投影），包括 iOS 26。原本想在 iOS 26 上用
   * 系统 Liquid Glass 材质做胶囊本体，试了三版都是「材质一片不画」：真机逐像素量，胶囊内
   * 与页面底色一模一样 (248,249,251)，而同屏返回钮（同样走 glassButtonConfiguration）是
   * (252,252,254) 亮得出来。手搭 UIVisualEffectView+UIGlassEffect 不画、复用 _glassButton
   * 当背景板也不画，配置链查下来没问题（applySfSymbolName 空名只清 image、不动 glass cfg），
   * 剩下的怀疑点只能上真机调试才能收敛。
   * 而目标本来就是 Android 那枚**白色实底**胶囊（量到胶囊内 (255,255,255)、页面 (247,247,247)）
   * —— 自绘这条路已经在跑、且用户认可，就不为了材质再耗。胶囊里的两格都用 iosForceWorklet
   * 走非玻璃路径，否则 iOS 26 会在白胶囊里再叠两颗玻璃药丸。 */
  /**
   * 右上角进入「胶囊形态」的条件是**只要这个会话有协同内容**，而不是「已经关掉了」。
   *
   * 为的是让胶囊在整条溶解里都活着、宽度跟着 collabDismissProgress 连续变形：
   *  - progress 0（协同开着）：胶囊收成一格 48 宽 —— 圆角 24 = 半径，画出来就是一颗圆钮，
   *    跟原来那颗 ⋯ 视觉等价；左边那格被 contentView 的圆角裁剪切掉、也点不到；
   *  - progress 1（关闭态）：长成两格 96.33，协同入口露出来。
   * 挂载条件若还挂在 collabDismissed 上，胶囊只会在状态翻转那一刻才挂出来，而那时
   * progress 已经是 1 —— 只能补一段定时动画，跟手是做不到的。
   */
  const headerCapsuleMode = collabPresumedAvailable || bgTasksMounted;
  /** 当前胶囊是否实际包含多个可见按钮（仅多按钮胶囊启用单图标按下轻微变浅；单圆钮与折叠态单 ⋯ 不变）。 */
  const headerMultiButtonCapsule = hasBgTasks || (collabPresumedAvailable && collabDismissed);
  headerMultiButtonCapsuleRef.current = headerMultiButtonCapsule;
  useEffect(() => {
    if (!headerMultiButtonCapsule || !conversationId) {
      setConvMenuCapsulePressed(false);
    }
  }, [headerMultiButtonCapsule, conversationId]);
  /** 玻璃胶囊那条路：按压反馈交给整颗胶囊（系统 interactive glass 带着 children 一起形变），
   *  各格因此**不再自己缩**。自绘胶囊没有这个整体动画，仍由各格自己做 bouncy。 */
  const capsuleUsesSystemPress = IS_IOS_LIQUID_GLASS && headerCapsuleMode;
  /** ⋯ 触发器在胶囊里是「一格」（透明、无底色），单独出现时才是圆钮。 */
  const convMenuTriggerStyle = headerCapsuleMode
    ? styles.headerCapsuleSegment
    : styles.circleBtn;
  /* 右上角 ⋯ 菜单 三条路：
   *  - iOS 26+ 且**不在胶囊里**：AnimatedCircleButton 透传 menuActions 给 BouncyButton，
   *    底下 UIButton 直接挂原生 UIMenu（glass material + 系统 scale + UIMenu 弹层 全套
   *    系统接管）。进了胶囊就得让位给 MenuView —— 玻璃材质那条路没法只要菜单不要材质。
   *  - iOS 15..25 / iOS 26 胶囊态：MenuView（同样是原生 UIMenu，只是没玻璃 material）。
   *  - Android：AnimatedCircleButton + 自绘 Modal popover。 */
  const convMenuTrigger = IS_IOS_LIQUID_GLASS && !headerCapsuleMode ? (
    <AnimatedCircleButton
      style={[convMenuTriggerStyle, !conversationId ? styles.circleBtnDisabled : null]}
      disabled={!conversationId}
      menuActions={glassMenuActions}
      iosSfSymbol={{ name: 'ellipsis', size: 16, color: colors.textSecondary }}
      onMenuAction={onConvMenuAction}
      onMenuWillShow={onConvNativeMenuOpen}
      onMenuDidDismiss={onConvNativeMenuClose}
    >
      <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
    </AnimatedCircleButton>
  ) : Platform.OS === 'ios' ? (
    <MenuView
      testID="chat-header-menu-button"
      title=""
      actions={convMenuActions}
      onPressAction={onConvMenuPressAction}
      onOpenMenu={animateConvMenuPressDown}
      onCloseMenu={animateConvMenuPressUp}
      shouldOpenOnLongPress={false}
    >
      <Animated.View
        testID="chat-header-menu-icon"
        style={[
          convMenuTriggerStyle,
          headerCapsuleMode ? styles.headerCapsuleSegmentEndPad : null,
          !conversationId && styles.circleBtnDisabled,
          /* 玻璃胶囊里不做单格缩放：按压反馈由整颗胶囊来（BouncyGlassCard interactive），
             两层叠一起会看到"胶囊缩一次、图标又自己缩一次"。 */
          capsuleUsesSystemPress ? null : { transform: [{ scale: convMenuBtnScale }] },
          headerMultiButtonCapsule && conversationId && convMenuCapsulePressed
            ? styles.headerCapsuleIconPressed
            : null,
        ]}
        pointerEvents={conversationId ? 'auto' : 'none'}
      >
        <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
      </Animated.View>
    </MenuView>
  ) : (
    <Reanimated.View style={convMenuTriggerAnimStyle}>
      <AnimatedCircleButton
        style={[convMenuTriggerStyle, !conversationId && styles.circleBtnDisabled]}
        onPress={openConvMenu}
        disabled={!conversationId}
        pressOpacity={headerMultiButtonCapsule ? HEADER_CAPSULE_ICON_PRESS_OPACITY : undefined}
      >
        {headerCapsuleMode ? (
          <View
            testID="chat-header-menu-icon"
            style={[styles.headerCapsuleSegment, styles.headerCapsuleSegmentEndPad]}
          >
            <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
          </View>
        ) : (
          <Ionicons name="ellipsis-horizontal" size={22} color={colors.textSecondary} />
        )}
      </AnimatedCircleButton>
    </Reanimated.View>
  );
  /** 点协同入口 → 原样开回协同布局。 */
  const openCollabWorkspace = () => {
    /**
     * 打开 = 关闭的倒放，所以**进度不能瞬间归零**，要让它从 1 连续退回 0：
     * 工作区淡入 + 底色插值回抽屉色、sheet 的面/把手/顶部淡出带淡入、胶囊缩回一格，
     * 全都是既有的 progress 派生量，倒着跑一遍就行。
     *
     * 期间把 committed 闩上：盯 sheet 位置那条 reaction 会按位置反算进度，sheet 一挂出来
     * 就在最高档、算出来是 0，会把这段动画瞬间抹平。动画跑完再交还给它（那时 sheet 停在
     * mid，位置反算同样是 0，接得上、不跳）。
     */
    collabDismissCommitted.value = true;
    /* 档位 state 先跟到最高档：sheet 这次是「从全屏收下来」，聊天区高度得按最高档起算，
       否则第一帧会用半屏档的高度。收下来后 onAnimate/onChange 会把它带回去。 */
    setCollabSheetIndex(COLLAB_SHEET_MAX_INDEX);
    /* 收下来的落点固定是 mid（position 置 null）：这条路是"从全屏倒放回抽屉"，落点若是
       记录里的最高档，placing 与 settling 同档、整段位移动画就没了。
       会话级记忆只管进对话时那一次恢复。 */
    setCollabOpenPosition(null);
    /* 这条路有自己的一套动画（placing → settling），别让"瞬时挂载"那档配置插进来。 */
    setCollabSheetInstantMount(false);
    /* placing：sheet 无动画直接出现在最高档（index=max + 入场动画 duration:0）。
       此刻视觉上跟用户看到的全屏几乎重合，所以「什么都还没发生」。
       两帧后转 settling，那时才同时开跑「sheet 收下来」和「progress 退回 0」。 */
    setCollabReopenPhase('placing');
    /* 走 settled 版：开回来同样是一次重挂，首帧也得先按住别画。 */
    setCollabDismissedSettled(false);
  };
  openCollabWorkspaceRef.current = openCollabWorkspace;
  /**
   * 协同入口那一格。两条路的按压反馈来源不同：
   *  - 玻璃胶囊（iOS 26）：整颗胶囊由系统 interactive glass 缩放，children 跟着一起形变，
   *    所以这里用**不带任何视觉反馈**的 Pressable，免得图标再自己缩一次；
   *  - 自绘胶囊（Android / iOS<26）：没有整体动画，仍用 AnimatedCircleButton 各格自己 bouncy。
   *    iosForceWorklet 是为了别在白胶囊里再叠一颗玻璃药丸。
   *
   * 【这里**刻意没有计数角标**】原来图标右上角挂过一颗 collabTabs().length 的数字角标，撤了：
   *  1. 形制就是通知计数的形制 —— 实心药丸 + 白字数字，且跟同一行左上角那颗**真的**未读数
   *     角标共用 headerUnreadBadgeText 和同一套底色 token，一眼分不出来。于是它继承了未读数
   *     的"待办、需要清零"暗示，而它表达的其实是"这个会话挂着一个协同工作区"这种状态。
   *  2. 更要命的是那个数**本身就是错的**：collabTabs 对 cocoder / cobrowser 是无条件
   *     `push(mode, '')` 各铺一个占位项，所以计数恒 ≥ 2，且把两个用户根本没打开过的模式算了
   *     进去 —— 显示"3"实际是"1 个文档 + 2 个占位"。只改样式不改语义，等于把一个误导性数字
   *     打扮得好看点，所以直接去掉。
   *  "有没有"这件事已经由胶囊自己表达了：collabLayoutActive 为真才会张成两格露出这个图标。
   *  将来若真要回填数量，诚实的口径是「文档数 + 项目数」（排除那两个占位），而且该放进工作区
   *  里的走马灯指示器 —— 东西在那儿，计数就该长在那儿。
   */
  const collabIsLeftmostInCapsule = !hasBgTasks;
  const collabEntryNode = collabPresumedAvailable ? (
    <Reanimated.View
      testID="chat-header-collab-slot"
      style={[styles.headerCapsuleAnimatedSlot, collabEntryStyle]}
      pointerEvents={collabDismissed ? 'auto' : 'none'}
      accessibilityElementsHidden={!collabDismissed}
      importantForAccessibility={collabDismissed ? 'auto' : 'no-hide-descendants'}
    >
      {capsuleUsesSystemPress ? (
        <Pressable
          testID="chat-header-collab-button"
          style={({ pressed }) => [
            styles.headerCapsuleSegment,
            collabIsLeftmostInCapsule && styles.headerCapsuleSegmentStartPad,
            pressed && styles.headerCapsuleIconPressed,
          ]}
          onPress={openCollabWorkspace}
          accessibilityRole="button"
          accessibilityLabel="打开协同工作区"
        >
          <Ionicons name="layers-outline" size={21} color={colors.textSecondary} />
        </Pressable>
      ) : (
        <AnimatedCircleButton
          style={styles.headerCapsuleSegment}
          onPress={openCollabWorkspace}
          iosForceWorklet
          pressOpacity={HEADER_CAPSULE_ICON_PRESS_OPACITY}
        >
          <View
            testID="chat-header-collab-button"
            style={[
              styles.headerCapsuleSegment,
              collabIsLeftmostInCapsule && styles.headerCapsuleSegmentStartPad,
            ]}
            accessible
            accessibilityRole="button"
            accessibilityLabel="打开协同工作区"
          >
            <Ionicons name="layers-outline" size={21} color={colors.textSecondary} />
          </View>
        </AnimatedCircleButton>
      )}
    </Reanimated.View>
  ) : null;
  const displayedBgTaskCount = hasBgTasks ? bgTaskCount : lastBgTaskCount;
  const bgTasksEntryNode = bgTasksMounted && displayedBgTaskCount > 0 ? (
    <Reanimated.View
      testID="chat-header-bg-tasks-slot"
      style={[styles.headerCapsuleAnimatedSlot, bgTasksEntryStyle]}
      pointerEvents={hasBgTasks ? 'auto' : 'none'}
      accessibilityElementsHidden={!hasBgTasks}
      importantForAccessibility={hasBgTasks ? 'auto' : 'no-hide-descendants'}
    >
      <ChatBackgroundTasksButton
        count={displayedBgTaskCount}
        onPress={() => {
          if (hasBgTasks) setBgTasksSheetVisible(true);
        }}
        variant="capsuleSegment"
        useSystemPress={capsuleUsesSystemPress}
      />
    </Reanimated.View>
  ) : null;
  /* 胶囊内所有按钮（左→右：后台任务 / 协同入口 / ⋯），统一无竖线分界。 */
  const headerCapsuleContent = (
    <>
      {bgTasksEntryNode}
      {collabEntryNode}
      {convMenuTrigger}
    </>
  );
  const headerActions = !headerCapsuleMode ? (
    convMenuTrigger
  ) : IS_IOS_LIQUID_GLASS ? (
    /* iOS 26：胶囊本体直接用 BouncyGlassCard —— 项目里**已经验证能画出玻璃**的那套
       （底部 composer 就是它）。它内部是 UIVisualEffectView + UIGlassEffect，形状走
       UIView.cornerConfiguration 而不是 layer mask（玻璃由系统 out-of-process 渲染，
       in-process 的 mask 裁不动它，见 BouncyGlassCardComponentView.applyCornerShape 的注释）
       —— 我先前自搭那几版栽的正是这一条。
       interactive=true：按下时整颗胶囊由系统缩放（children 在 effectView.contentView 里，
       会跟着一起形变），跟其它玻璃按钮一个体感。各格因此不再自己缩（见 collabEntryNode）。
       它自带的 tap recognizer 是 cancelsTouchesInView=NO + simultaneous，不挡各格的点击；
       卡片级 onGlassPress 我们不接，落在格子上的 tap 各格自己处理。 */
    <AnimatedBouncyGlassCard
      testID="chat-header-capsule"
      style={[styles.headerGlassCapsule, collabCapsuleGrowStyle]}
      cornerRadius={HEADER_CIRCLE_BTN_SIZE / 2}
      interactive
    >
      {headerCapsuleContent}
    </AnimatedBouncyGlassCard>
  ) : (
    /* 自绘胶囊（Android / iOS<26）同样跟着进度伸缩 —— 它是普通 View，包成 Reanimated.View
       就能接同一条 width 动画。收到一格宽（48）时圆角 24 正好画成一颗圆钮。 */
    <Reanimated.View
      testID="chat-header-capsule"
      style={[styles.headerCapsule, collabCapsuleGrowStyle]}
    >
      {headerCapsuleContent}
    </Reanimated.View>
  );

  return (
    <ConversationReferencesContext.Provider value={{ resolve: ref => session ? resolveConversationRef(session, conversationId || '', ref) : Promise.resolve({ success: false, status: 'credential_required' }), open: id => navigation.navigate('Chat', { conversationId: id }) }}>
    {/* edges 不含 'bottom'：bottom inset 交给 bottomOverlay 处理（见 navInset），
        避免 SafeAreaView 在透明导航栏后面糊一条白 padding 带。 */}
    <SafeAreaView style={styles.container} edges={[]}>
    <View
      style={styles.containerInner}
      /* 协同模式 sheet 的档位与消息区可视高度补偿都按这个盒子算（BottomSheet 的 hosting
         container 就绝对定位在它里面）。实测而不是拿窗口高度估，省得差那几像素。 */
      onLayout={(e) => {
        const h = Math.round(e.nativeEvent.layout.height);
        setCollabHostHeight((prev) => (prev === h ? prev : h));
        setCollabHostWidth(e.nativeEvent.layout.width);
      }}
    >
      {useManualEdgeBack ? (
        <View
          style={styles.leftEdgeGesture}
          {...leftEdgePan.panHandlers}
          pointerEvents="box-only"
        />
      ) : null}
      {activeCobrowserChrome && !collabSideBySide ? (
        <SystemBars style={{ statusBar: activeCobrowserChrome.statusBarStyle }} />
      ) : null}
      <View pointerEvents={collabActive && collabSideBySide ? 'box-none' : 'auto'} style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
        {/* 渐变基色必须跟顶栏**背后那块画布**同色，否则实色段与画布错开一档、渐变尾巴
            也会浮出一层灰。普通聊天页背后是消息区（chatScreenBackground）；协同模式下
            顶栏压的是工作区层，而它是 drawerBackground（见 collabWorkspaceLayer）。

            两种基色**叠着交叉淡化**，而不是按 collabActive 二选一：后者会在状态翻转那一
            瞬间把顶栏底色从抽屉色切成画布色 —— 溶解的其它部分（工作区淡出、底色插值、
            sheet 壳淡出、胶囊回缩）全是跟着 progress 连续走的，只有这里是硬切，实测就是
            「推到顶那一下顶部颜色瞬变」。下层恒为画布色（= 溶解终点），上层抽屉色按
            1-progress 淡出，于是顶栏底色跟工作区画布**同一条曲线**变过去。 */}
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Reanimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, collabRightShellStyle]}>
            <BlurHeaderBackground
              style={StyleSheet.absoluteFill}
              topSolidHeight={insets.top + 8}
              gradientBaseHex={colors.chatScreenBackground}
            />
          </Reanimated.View>
          {collabPresumedAvailable ? (
            // 分栏时仅工作区叠加抽屉底色；聊天侧保留完整的原有顶部渐变。
            <Reanimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, collabLeftHeaderStyle]}>
              <Reanimated.View
                style={[StyleSheet.absoluteFill, collabHeaderBaseStyle]}
                pointerEvents="none"
              >
                <BlurHeaderBackground
                  style={StyleSheet.absoluteFill}
                  topSolidHeight={insets.top + 8}
                  gradientBaseHex={workspaceHeaderBaseHex}
                />
              </Reanimated.View>
            </Reanimated.View>
          ) : null}
        </View>
        {/* inDrawer（compact 覆盖式抽屉顶层）= 永远汉堡；否则能返回就显返回箭头（mainPane pop 嵌套栈 /
         *  iPhone pop 根栈），不能返回（mainPane 栈底）兜底汉堡。 */}
        {/* 左上角按钮槽：返回箭头 / 汉堡 / 占位，其余对话有未读时右上角挂微信式红点数字 badge。 */}
        <View style={styles.headerLeftSlot}>
          {inDrawer || (mainPane && !canGoBack) ? (
            <HamburgerButton />
          ) : canGoBack ? (
            <AnimatedCircleButton
              style={styles.circleBtn}
              onPress={() => navigation.goBack()}
              iosSfSymbol={{ name: 'chevron.backward', size: 16, color: colors.textSecondary }}
            >
              <Ionicons name="chevron-back" size={24} color={colors.textSecondary} />
            </AnimatedCircleButton>
          ) : (
            <View style={styles.circleBtn} />
          )}
          {otherUnreadCount > 0 ? (
            <View style={styles.headerUnreadBadge} pointerEvents="none">
              <Text style={styles.headerUnreadBadgeText} numberOfLines={1}>
                {otherUnreadCount > 99 ? '99+' : otherUnreadCount}
              </Text>
            </View>
          ) : null}
        </View>
        <Reanimated.View pointerEvents="none" testID="chat-header-title" style={[styles.headerTitleWrap, collabActive && collabSideBySide && styles.collabHeaderTitle, collabTitleWidthStyle]}>
          <Text
            style={[
              styles.headerTitle,
              activeCobrowserChrome ? { color: activeCobrowserChrome.foregroundColor } : null,
            ]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {collabActive && collabSideBySide ? workspaceTitle : (conversationId ? (conversationTitle || '新对话') : 'Flops')}
          </Text>
        </Reanimated.View>
        {collabActive && collabSideBySide && !cobrowserChatHidden ? (
          <View style={[styles.headerTitleWrap, styles.collabChatTitle]} pointerEvents="none" testID="collab-chat-title">
            <Text style={styles.headerTitle} numberOfLines={1} ellipsizeMode="tail">
              {conversationId ? (conversationTitle || '新对话') : 'Flops'}
            </Text>
          </View>
        ) : null}
        <View style={styles.headerRightSlot} testID="chat-header-right-actions">
          {headerActions}
        </View>
      </View>

      {/* ── 协同工作模式：工作区主体（最底层，被 sheet 与 composer 盖住的部分靠 inset 让位）── */}
      {collabActive || hasRetainedCobrowserWebView ? (
        // Explicitly restore width on rotation: removing an animated view's
        // numeric width can leave the native workspace unbounded in portrait.
        <Reanimated.View
          testID="collab-workspace"
          pointerEvents={collabActive ? 'auto' : 'none'}
          accessibilityElementsHidden={!collabActive}
          importantForAccessibility={collabActive ? 'auto' : 'no-hide-descendants'}
          style={[
            styles.collabWorkspaceLayer,
            collabWorkspaceCanvasStyle,
            collabWorkspaceKeyboardStyle,
            collabLeftShellStyle,
            collabSideBySide ? styles.collabClip : styles.collabFullWidth,
            !collabActive && !IS_IOS_LIQUID_GLASS && styles.collabWorkspaceHidden,
          ]}
        >
          <DeferredWidthView controlledWidth={collabSideBySide ? 0 : undefined} contentStyle={collabLeftContentStyle}
            testID="collab-frozen-left" onContentLayout={e => onCollabContentLayout('left', e.nativeEvent.layout.width)}>
          <Reanimated.View style={[styles.collabWorkspaceInner, collabWorkspaceContentStyle]}>
            <WorkspaceBody
              layout={effectiveCollabLayout}
              conversationId={conversationId || null}
              focusModeRequest={collabFocusRequest}
              useDocumentPageWidth={collabSideBySide}
              workspaceVisible={collabActive}
              onCobrowserRetainedChange={handleCobrowserRetainedChange}
              onCobrowserChromeChange={handleCobrowserChromeChange}
              onRequestCobrowserEditingSpace={handleRequestCobrowserEditingSpace}
              onCobrowserInputFocusChange={handleCobrowserInputFocusChange}
              composerFocused={effectiveComposerFocused}
              kbAnimHeight={kbAnimHeight}
              hostHeight={collabHostHeight}
              bottomSafeInset={restingNavInset}
              followKeyboardWhenEditing
              cobrowserChatHidden={cobrowserChatHidden}
              cobrowserChatHiddenSV={cobrowserChatHiddenSV}
              cobrowserEditProgressSV={cobrowserEditProgressSV}
              onTitleChange={collabActive && collabSideBySide ? setWorkspaceTitle : undefined}
              /* 乐观展开、数据还没到：先转圈。见 collabWorkspacePending。 */
              pending={collabWorkspacePending}
              /**
               * 碰工作区也收键盘 —— 跟下半部分消息区同一个行为。实现细节见 WorkspaceBody
               * 的 onUserTouch：捕获阶段旁听、恒不认领 responder，所以走马灯 tab 的点击、
               * PagerView 的横滑、文档里的可点元素全都照常工作。
               *
               * 捕获只沿着「根 → 真正的触摸目标」这条链跑，所以只有**目标落在工作区子树里**
               * 的触摸才会触发；落在 sheet / composer 上的不在这棵子树下，压根不会 fire ——
               * 不必判坐标，也不会跟那两处的行为打架。
               * 不做「键盘弹起时才启用」的开关：dismissComposer 就是一句 native blur，
               * 没聚焦时是 no-op，加开关反而多一处状态要同步。
               */
              onUserTouch={dismissComposer}
              /* 用户主动切走马灯 → 回写服务端（见 handleCollabSelectTab）。 */
              onSelectTab={handleCollabSelectTab}
              topInset={headerHeight}
              bottomInset={collabSideBySide ? bottomInset : collabSheetPeekHeight}
              /* 当前档真正占掉的高度：居中类页面按它算可视区（sheet 一展开就得往上让） */
              viewportBottomInset={collabSideBySide ? bottomInset : collabSheetVisibleHeight}
              /* 走马灯指示器贴着 sheet 上沿走：sheet 拖到哪档，tabs 就跟到哪 */
              sheetTopY={collabSheetVisualTopY}
              sheetTopYMax={
                collabSideBySide || cobrowserChatHidden ? collabHostHeight : collabSheetLowestTopY
              }
              settledSheetTopY={cobrowserSettledSheetTopY}
            />
            {IS_IOS_LIQUID_GLASS ? (
              <Reanimated.View
                pointerEvents="none"
                style={[
                  StyleSheet.absoluteFill,
                  styles.collabWorkspaceDissolveCurtain,
                  { backgroundColor: colors.chatScreenBackground },
                  collabWorkspaceDissolveCurtainStyle,
                ]}
              />
            ) : null}
          </Reanimated.View>
          </DeferredWidthView>
        </Reanimated.View>
      ) : null}
      {/* ── 协同工作模式：聊天消息区落进 bottom sheet ──
       * 位置在 KeyboardAvoidingView **之前** = 画在 composer 之下：折叠 sheet 也能边看文档边输入。
       *
       * 键盘避让：sheet **仍然不能塞进 KAV**（塞进去会双重避让 —— KAV 先缩容器、sheet 再自己
       * 顶一次）。改成外面套一层只做位移的浮层，位移量与 composer 同源（kbAnimHeight），
       * 于是两者逐帧同步、距离相同；gorhom 那侧的键盘行为已关（keyboardBehavior='extend'）。
       * 浮层 box-none：它铺满整页，不能把触摸从底下的工作区抢走。 */}
      {collabActive ? (
        <Reanimated.View
          style={[
            StyleSheet.absoluteFill,
            collabSheetKbStyle,
            collabRightShellStyle,
            collabSideBySide && styles.collabClip,
            cobrowserChatHideStyle,
          ]}
          pointerEvents={cobrowserChatHidden ? 'none' : 'box-none'}
          accessibilityElementsHidden={cobrowserChatHidden}
          importantForAccessibility={cobrowserChatHidden ? 'no-hide-descendants' : 'auto'}
          testID="collab-chat-sheet-shell"
        >
        <DeferredWidthView controlledWidth={collabSideBySide ? 0 : undefined} contentStyle={collabRightContentStyle} anchor="right"
          testID="collab-frozen-right" onContentLayout={e => onCollabContentLayout('right', e.nativeEvent.layout.width)}>
        <BottomSheet
          ref={collabSheetRef}
          snapPoints={collabSheetSnapPoints}
          /* 常态是 collabOpenIndex（默认 mid；按本地记录恢复时是记下来的那档）。
             从关闭态重开时先给最高档、并把**入场动画时长设为 0**，于是 sheet
             无声地直接出现在用户此刻看到的「全屏」位置；两帧后转 settling，index 变回半屏档、
             动画配置换成跟 progress 同时长的 timing —— 那次 prop 变化就是「从全屏收下来」的
             动画本体，正好是关闭的倒放。
             **不能用 animateOnMount={false}**：v5.2.8 里 isAnimatedOnMount 初值是
             `!animateOnMount || index === -1`，传 false 时它一上来就是 true，于是那条唯一
             会调 setToPosition 的分支（`if (!isAnimatedOnMount.value)`）被整个跳过 ——
             sheet 永远停在 INITIAL_POSITION（屏幕底外），实测就是「sheet 根本不出现、
             走马灯被钳在 peek 顶沿」。改走 animationConfigs 是因为 animate() 只看 configs
             里有没有 duration 来决定走 timing 还是 spring，duration:0 即瞬时落位。 */
          index={collabSideBySide ? COLLAB_SHEET_MAX_INDEX : collabReopenPhase === 'placing' ? COLLAB_SHEET_MAX_INDEX : collabOpenIndex}
          /* placing：0ms 瞬时落位；settling：跟 progress 同时长的 timing，两条动画同步；
             instantMount：按记忆恢复的那次挂载，同样 0ms —— 直接出现在目标档，不从屏底升起。
             其余一律 undefined，交还 gorhom 默认弹簧 —— **这个 prop 是所有动画的默认配置**
             （animateToPosition 内 `configs || _providedAnimationConfigs`），赖着不还的话
             用户拖拽松手的回弹也会变瞬时。 */
          animationConfigs={
            collabSideBySide || collabReopenPhase === 'placing'
              ? COLLAB_SHEET_INSTANT_ANIM
              : collabReopenPhase === 'settling'
                ? COLLAB_SHEET_REOPEN_ANIM
                : collabSheetInstantMount
                  ? COLLAB_SHEET_INSTANT_ANIM
                  : undefined
          }
          /* 档位变化 → 聊天区高度要跟着变（见 collabSheetChatHeight）。
             onAnimate 给的是**目标**档，动画一开始就把 ScrollView 调到位（展开时新露出来的
             那块当场就有内容）；onChange 是收尾确认，兜住拖拽甩到别档的情况。 */
          onAnimate={(from, to) => {
            if (to !== 0) {
              cobrowserEditingSnapGuardRef.current.settle();
            }
            if (!collabSideBySide && !collabAwaitingHandleGesture.value && to >= 0) {
              setCollabSheetIndex(to);
              if (collabReopenPhase !== 'placing') {
                cobrowserSheetSettleRef.current?.onAnimateStart(from, to);
              }
            }
          }}
          onChange={(index) => {
            cobrowserEditingSnapGuardRef.current.settle();
            if (collabSideBySide || collabAwaitingHandleGesture.value || index < 0) return;
            setCollabSheetIndex(index);
            if (collabReopenPhase !== 'placing') {
              collabSettledDetentIndexRef.current = index;
              const exactSettledTopY = computeExpectedSheetVisualTopY({
                collabSideBySide,
                collabHostHeight,
                headerHeight,
                bottomInset,
                snapHeights: collabSheetSnapHeights,
                detentIndex: index,
                kbAnimHeight: 0,
              });
              cobrowserSheetSettleRef.current?.onChangeSettled(index, exactSettledTopY);
            }
            /* 落位了 → 交还默认弹簧。onChange 由 animateToPositionCompleted 触发，
               此刻那次 0ms 动画早已把 configs 取走用完，收回是安全的。 */
            setCollabSheetInstantMount(false);
            /* onChange = **驻留档位已经稳定**（拖拽甩动结束、动画收尾），这才是记账的时机；
               onAnimate 给的只是目标，拖到一半松手回弹也会触发，记下去会记成没停过的档。
               档位换算成百分比再存，理由见 collabSheetPrefs 文件头。 */
            const position = collabDetentPosition(collabSheetSnapHeights, index);
            collabPrefRef.current.position = position;
            if (serverCollabAvailableRef.current) {
              saveCollabSheetPref(collabPrefRef.current.convId, { opened: true, position });
            }
          }}
          /* 顶沿位置逐帧抛给工作区层（指示器跟着它走）。拖拽 / 键盘顶起都在 UI 线程更新，
             不经 React —— 所以 tabs 跟随是跟手的，不是等档位 state 落定才跳一下。 */
          animatedPosition={collabSheetPosition}
          /* 只为截住「松手」这一下（见 useCollabSheetGestureHandlers）；其余手势行为不变。 */
          gestureEventsHandlersHook={useCollabSheetGestureHandlers}
          /* 竖屏最高档止于 header 下沿；横屏从安全区顶部开始，顶栏只是浮层。 */
          topInset={collabSheetTopInset}
          /**
           * 【让滚动内容顶进把手区的那把钥匙】——这里要的**只是 overflow**。
           *
           * v5.2.8 里 BottomSheetContent 的裁剪写死成 `detached ? 'visible' : 'hidden'`，
           * hosting container 同理。默认那条 hidden 正是「把手高度内完全看不到内容」的根子：
           * body 是 column-reverse 的 flex 容器，BottomSheetContent 是排在把手**下面**的
           * 流内兄弟，负 marginTop 顶上去的那 24pt 会被它齐刷刷裁掉。
           *
           * detached 在这个版本里只额外做一件事：closedDetentPosition 从 containerHeight
           * 变成 containerHeight + bottomInset（useAnimatedDetents）。我们没传 bottomInset
           * （默认 0），这一项恒等；且 enablePanDownToClose={false}、永不去 index -1，
           * 关闭档位本来也用不上。除此之外全 lib 再无第二处读 detached —— 逐处 grep 确认过。
           * 所以这里没有「把 sheet 变成悬浮卡片」的副作用，只是把两层裁剪打开。
           *
           * 顺带一个观感变化：hosting container 不再在 header 下沿把 sheet 切齐，过顶溶解
           * 的那 20pt 里内容会探进顶栏毛玻璃后面。顶栏 zIndex:30 恒在其上，而这正是普通
           * 聊天页「内容从顶栏底下滚过去」的样子 —— 溶解的终点本来就是那个页面。
           */
          detached
          enableDynamicSizing={false}
          enablePanDownToClose={false}
          /* 消息区是自带滚动的普通 ScrollView（Phase 0 抽出来时原样保留），不是
             BottomSheetScrollView：关掉内容区拖拽手势，免得跟列表滚动抢 responder。
             sheet 靠顶部 handle 拖，或由 collabSheetRef 程序化展开/折叠。 */
          enableContentPanningGesture={false}
          /* **键盘不归 gorhom 管**：'extend' 在源码里只影响 BottomSheetContent 的高度计算
             （animatedContentHeightMax 减去键盘高），getEvaluatedPosition 里**没有它的位置
             分支** = sheet 的位置完全不受键盘影响。而我们的内容盒是显式高度、又在 detached
             下 overflow:visible，gorhom 那份内容高度根本没参与，所以 extend 在这里是纯粹的
             「什么都不做」—— 正是我们要的。
             位移改由 collabSheetKbShift 统一驱动，跟 composer 共用 kbAnimHeight，逐帧同步。
             blurBehavior 一并去掉：sheet 从没因为键盘离开过档位，没有什么可 restore 的。 */
          keyboardBehavior="extend"
          /* 面与把手都自渲染：溶解过渡要让这两样跟着进度淡出（见 collabSheetChromeStyle）。
             backgroundStyle 照旧传 —— gorhom 会把它拼进 style 交给下面这个组件，圆角 /
             hairline / 投影全都原样生效 —— 面仍是这一层在画，圆角与投影都没搬家。
             注意面画的圆角只管**面自己**：内容顶进把手区之后会盖到弧线上，那份裁剪归
             collabSheetContent 自己做（同半径 32，两层弧叠住才看不出接缝）。
             把手容器高度仍钉死在 collabSheetHandleBar 上，gorhom 拿它当 handleHeight。 */
          backgroundStyle={[styles.collabSheetBackground, collabSideBySide && styles.collabColumnBackground]}
          backgroundComponent={renderCollabSheetBackground}
          handleComponent={collabSideBySide ? null : renderCollabSheetHandle}
          enableHandlePanningGesture={!collabSideBySide}
        >
          {/* 用普通 View 而非 BottomSheetView：后者是给「内容自己量高」的动态尺寸场景用的
              （position:absolute + 无 bottom → 高度由内容决定），塞一个 flex:1 的 ScrollView
              进去会量成 0 高。这里也不用 flex:1 —— 高度按当前档位显式给死
              （见 collabSheetChatHeight），彻底不参与父级那条高度传递链。 */}
          <Reanimated.View
            testID="collab-chat-content"
            style={[
              styles.collabSheetContent,
              collabSheetChatHeight > 0
                ? { height: collabSheetChatHeight }
                : styles.collabSheetContentFill,
              collabColumnContentStyle,
            ]}
          >
            {chatMessageArea}
            {/* 顶部淡出带。内容盒顶上去之后 top:0 就是 **sheet 顶沿**（不再是把手下沿），
                所以这条带子现在整个盖住把手区：内容从 sheet 顶沿起画，靠它一路化开。
                pointerEvents=none，不吃滚动手势；握把是把手层画的、在它之上（body 里
                HandleContainer 排在 Content 之后 = 画在上面），所以握把不会被这层压住。
                它也是 sheet 的「壳」的一部分：溶解时要跟着面一起淡掉，否则 sheet 都化没了
                还剩一条 sheet 色的横带压在消息上。 */}
            <Reanimated.View
              style={[styles.collabSheetTopFade, collabSheetChromeStyle, collabFadeShiftStyle, collabSideBySide && styles.collabColumnHidden]}
              pointerEvents="none"
            >
              <LinearGradient
                colors={collabFadeStops.colors}
                /* 带子自身的形状恒定（平台 16 + 化开 30），随档位变的是它被往上平移多少、
                   于是露出多少平台。落到实际 y 上（y 从 sheet 顶沿量起，握把占 y=10..14）：
                     max ：实色 0..16（握把整段坐在纯色上）→ 0.56@y=24 → 化净 y=46
                     mid ：实色 0..8  → 握把处 0.96→0.72 → 0.09@y=24 → 化净 y=38
                     peek：无平台，从顶沿就开始化 → 握把处 0.41→0.17 → 化净 y=30
                   任何档位下 y=0 那一行都是 alpha 1，且曲线在两端导数为 0 —— 顶沿的
                   hairline 与圆角接缝始终干净（peek 无平台，但 y=2 处仍有 0.96），
                   平台接化开、化开接透明都没有折角。
                   静止时最上面那条消息在 y=44（把手 24 + paddingTop 20）：连最长的 max 档
                   到那儿都已化净，各档静止态都不会有消息压在遮盖里。
                   想改各档留多少纯色调三个 PLATEAU 常量；想改化开长度调 RAMP_H；
                   想改软硬调 appColors 里的 COLLAB_FADE_RAMP_GAMMA。 */
                locations={collabFadeStops.locations}
                style={StyleSheet.absoluteFill}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
                pointerEvents="none"
              />
            </Reanimated.View>
          </Reanimated.View>
        </BottomSheet>
        </DeferredWidthView>
        </Reanimated.View>
      ) : null}

      {collabActive && collabSideBySide ? (
        <>
          <Reanimated.View
            pointerEvents="none"
            style={[
              styles.collabColumnDivider,
              collabRightShellStyle,
              cobrowserSideBySideChromeHideStyle,
            ]}
          />
          <GestureDetector gesture={collabColumnGesture}>
          <Reanimated.View
            testID="collab-column-handle"
            accessibilityLabel="调整协同分栏宽度"
            // Let the native button receive presses; retain this wrapper's
            // existing hitSlop for drags starting beside the capsule.
            pointerEvents={cobrowserChatHidden ? 'none' : 'auto'}
            accessibilityElementsHidden={cobrowserChatHidden}
            importantForAccessibility={cobrowserChatHidden ? 'no-hide-descendants' : 'auto'}
            hitSlop={{ top: 28, bottom: 28, left: 28, right: 28 }}
            style={[
              dividerHandleStyles.dividerToggle,
              collabHandlePositionStyle,
              cobrowserSideBySideChromeHideStyle,
            ]}
          >
            <DividerHandle onPress={() => {}} iconColor={colors.textSecondary} />
          </Reanimated.View>
          </GestureDetector>
        </>
      ) : null}
      <AnimatedKeyboardAvoidingView
        style={[styles.keyboardView, collabComposerShellStyle, collabActive && collabSideBySide && styles.collabClip]}
        /* lib KAV 两端都用 'padding'：lib 内部用 WindowInsets.ime / UIKeyboardLayoutGuide 拿
         *  键盘 frame，paddingBottom 由 lib worklet 直接驱动。Android 不再走 adjustResize
         *  那条路（lib 不依赖它，传 undefined 会走 default no-op，content 完全不动），且
         *  edge-to-edge 模式下 adjustResize 行为已被 fitsSystemWindows=false 改变。 */
        behavior="padding"
        keyboardVerticalOffset={0}
        /* 协同模式：本层只有底部 composer 是实体，其余让位给 sheet（见下面 scrollAndGradientWrap）。
         * 浏览器输入态隐藏聊天区时整层置 none，绝不拦截下方网页或地址栏触摸。 */
        pointerEvents={cobrowserChatHidden ? 'none' : collabActive ? 'box-none' : 'auto'}
        accessibilityElementsHidden={cobrowserChatHidden}
        importantForAccessibility={cobrowserChatHidden ? 'no-hide-descendants' : 'auto'}
      >
        {error ? (
          <Text style={[styles.globalError, { marginTop: headerHeight + 8 }]}>{error}</Text>
        ) : null}
        {convLockedReason === 'need_parent' ? (
          <Text style={[styles.convLockedNotice, error ? null : { marginTop: headerHeight + 8 }]}>
            这是一个子 agent 的对话，它的密钥由发起它的那个对话保管（服务端也解不开）。
            现在取不到那个对话 —— 多半是它已被删除，或不在当前登录的账号下，所以内容无法解密。
          </Text>
        ) : null}

        {/* 协同模式下这层只剩 composer 有内容：其余区域一律让位，触摸落到底下的 sheet / 工作区。 */}
        <Reanimated.View
          testID="collab-frozen-composer"
          onLayout={e => onCollabContentLayout('composer', e.nativeEvent.layout.width)}
          style={[styles.scrollAndGradientWrap, collabActive && collabSideBySide && styles.collabContentRight, collabRightContentStyle]}
          pointerEvents={collabActive ? 'box-none' : 'auto'}
        >
          {collabActive ? null : chatMessageArea}
          {/* 底部整块贴屏底：渐变铺满整块并延伸到底，输入行叠在渐变底部，无单独白底；点渐变区（未点到输入/发送）可滚到底。
              用 Reanimated.View + kbBottomStyle 让 bottom 在键盘动画中逐帧跟随。 */}
          <Reanimated.View
            style={[
              styles.bottomOverlay,
              { height: bottomOverlayHeight },
              kbBottomStyle,
              cobrowserChatHideStyle,
            ]}
            pointerEvents={cobrowserChatHidden ? 'none' : 'auto'}
            testID="chat-composer-bottom-overlay"
          >
            <LinearGradient
              colors={chatInputOverlayGradient(colors)}
              locations={[0, 0.45, 0.7, 1]}
              style={StyleSheet.absoluteFill}
              start={{ x: 0.5, y: 0 }}
              end={{ x: 0.5, y: 1 }}
              pointerEvents="none"
            />
            {/* 「点一下回到底部」热区。**不再是 absoluteFill** —— 它高出 composer 的那一截
                （原来是整条 gradientStripHeight=48）会压在消息区上方，sheet 收到 peek 档时
                可视聊天区本来就没剩几十 pt，热区几乎把它盖满，列表就滚不动了。
                改成按档位压缩，见 chatBottomHotZoneStyle。渐变本身的视觉高度不动（仍是
                bottomOverlayHeight 那一整块），只收窄"能点"的范围。
                盖住 composer 的那一段照旧保留：composer 自己的控件在上层（bottomOverlayInner
                是 box-none），落到缝隙上的点击仍应该失焦 + 回底。 */}
            <Reanimated.View style={[styles.bottomOverlayHotZone, chatBottomHotZoneStyle]}>
              <Pressable
                style={StyleSheet.absoluteFill}
                onPress={() => {
                  /* 渐变带 = 非 composer 区域，点这里也应该失焦（语义上跟点消息区一致）。 */
                  dismissComposer();
                  messageAreaRef.current?.scrollToBottom(true);
                }}
                accessibilityRole="button"
                accessibilityLabel="滚动到对话底部"
              />
            </Reanimated.View>
            <Reanimated.View style={[styles.bottomOverlayInner, navInsetAnimStyle]} pointerEvents="box-none">
              {/* P2 待发队列：agent 在跑时回车发的消息排这里，逐条自动发；可对某条立刻穿插或删除 */}
              {queueNotice ? <Text accessibilityLiveRegion="polite" style={{color:colors.textMuted}}>{queueNotice}</Text> : null}
              {retryInputs.map(item => <TouchableOpacity key={item.id} disabled={loading}
                onPress={() => handleSendMessage({retry:item})}><Text style={{color:colors.accentPurple}}>发送未确认，重试</Text></TouchableOpacity>)}
              {visibleQueue.length > 0 ? (
                <View
                  style={{ marginHorizontal: 12, marginBottom: 8, gap: 6 }}
                  pointerEvents="box-none"
                >
                  {/* 待发队列：参考 web —— 虚线边框卡片 + 文字 + 「穿插」/「×」描边胶囊按钮 */}
                  {visibleQueue.map((it) => (
                    <View
                      key={it.id}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: colors.surface,
                        borderRadius: 14,
                        borderWidth: 1,
                        borderStyle: 'dashed',
                        borderColor: colors.borderMuted,
                        paddingVertical: 10,
                        paddingLeft: 14,
                        paddingRight: 8,
                        opacity: it.pending ? 0.6 : 1,
                      }}
                    >
                      <View style={{ flex: 1 }}>
                        <UserMessageContent
                          content={it.text || '（空）'}
                          images={extractUserMessageImages(it.content,it.metadata)}
                          attachments={normalizeFlopsAttachments(it.metadata?.flops_attachments || (Array.isArray(it.content) ? it.content.filter(p => p?.type === 'flops_attachment') : []))}
                          flopsRefs={flopsRefsForView(it.metadata).flops_refs}
                          directSubagent={(it.metadata?.direct_subagent as Record<string, unknown> | undefined) || undefined}
                          refsUnavailable={flopsRefsUnavailable(it.metadata)}
                          numberOfLines={2}
                          textStyle={{ fontSize: 14, lineHeight: 20, color: colors.textBody }}
                        />
                      </View>
                      {it.local_pending ? <TouchableOpacity onPress={() => enqueueCurrentComposer({retry:{
                        id:it.id,conversationId:conversationId || '',message:it.content as InputRecord['message'],
                        flops_refs:(it.metadata?.flops_refs || []) as unknown[],
                        ...(it.metadata?.direct_subagent ? { direct_subagent: it.metadata.direct_subagent as Record<string, unknown> } : {}),
                        direct_input:false,createdAt:Date.now(),
                      }})}><Text style={{color:colors.accentPurple}}>重试</Text></TouchableOpacity> : null}
                      {loading && !it.local_pending && !it.pending && !isDirectSubagentQueueItem(it) ? (
                        <TouchableOpacity
                          onPress={() => injectQueueItem(it.id)}
                          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                          accessibilityLabel="立刻穿插"
                          activeOpacity={0.7}
                          style={{
                            paddingVertical: 5,
                            paddingHorizontal: 12,
                            borderRadius: 9,
                            borderWidth: 1,
                            borderColor: colors.borderMuted,
                            backgroundColor: colors.surfaceMuted,
                          }}
                        >
                          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.accentPurple }}>
                            穿插
                          </Text>
                        </TouchableOpacity>
                      ) : null}
                      <TouchableOpacity
                        onPress={() => deleteQueueItem(it.id)}
                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                        accessibilityLabel="移除待发消息"
                        activeOpacity={0.7}
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 9,
                          borderWidth: 1,
                          borderColor: colors.borderMuted,
                          backgroundColor: colors.surfaceMuted,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Ionicons name="close" size={16} color={colors.textSecondary} />
                      </TouchableOpacity>
                    </View>
                  ))}
                </View>
              ) : null}
              {/* 输入区。short 模式：圆角胶囊一行，+ 内嵌左侧 + 输入填满；模型 / 助手 chips
                  走绝对定位的 meta row 贴在 composer 下面留白里。
                  tall 模式：圆角卡片两行，上面纯输入区，下面一行 [+ 按钮][model][agent]
                  全部 inline 在卡片底部 — 不再走绝对 meta row（避免位置错位）。
                  发送统一靠键盘 Return（FlowDocSlateAdapter.onSubmitOnEnter） — 没有发送按钮。
                  loading 时把 + 换成 ⏹ 停止键。 */}
              {/* 语音听写错误：贴在 composer 上方的临时气泡（4s 自动消失） */}
              {dictationError ? (
                <View style={styles.composerDictationError} pointerEvents="none">
                  <Text style={styles.composerDictationErrorText} numberOfLines={2}>
                    {dictationError}
                  </Text>
                </View>
              ) : null}
              {/* 直调 Coding Agent 选择条（/codex /cc /cursor /agy → @设备 → @会话/@new） */}
              {composerCanEdit && (directCmd || directMatchedCmds.length > 0 || directError) ? (
                <View style={{ marginBottom: 6, borderRadius: 12, borderWidth: 1, borderColor: colors.borderMuted, backgroundColor: colors.surface, padding: 8, gap: 6 }}>
                  {directCmd ? (
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.accentPurple }}>{directCmd.command}</Text>
                      {directDev ? (
                        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textBody }}>@{directDev.display_label}</Text>
                      ) : (
                        <TouchableOpacity onPress={handleOpenDirectDevicePicker}>
                          <Text style={{ fontSize: 12, color: colors.textSecondary }}>输入 @ 或点此选设备…</Text>
                        </TouchableOpacity>
                      )}
                      {directDev ? (
                        directSess ? (
                          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textBody }}>
                            {directSess.isNew
                              ? (directNewTitle.trim() ? `@new:${directNewTitle.trim()}` : '@new:预期标题')
                              : directSess.primaryLabel}
                          </Text>
                        ) : (
                          <Text style={{ fontSize: 12, color: colors.textSecondary }}>选 @会话/@new:标题…</Text>
                        )
                      ) : null}
                      <TouchableOpacity onPress={() => setDirectBg((b) => !b)} style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6, backgroundColor: directBg ? colors.accentPurple + '22' : colors.surfaceMuted }}>
                        <Text style={{ fontSize: 11, fontWeight: '600', color: directBg ? colors.accentPurple : colors.textSecondary }}>
                          {directBg ? '--background 后台' : '前台执行'}
                        </Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={handleCancelDirectSubagent} style={{ marginLeft: 'auto' }}>
                        <Text style={{ fontSize: 12, color: colors.textSecondary }}>取消</Text>
                      </TouchableOpacity>
                    </View>
                  ) : null}
                  {directCmd && directDev && directSess?.isNew ? (
                    <TextInput
                      value={directNewTitle}
                      onChangeText={(t) => {
                        setDirectNewTitle(t);
                        if (directError) setDirectError('');
                      }}
                      placeholder="@new:输入新建会话的预期标题（必填）"
                      placeholderTextColor={colors.textSecondary}
                      style={{
                        fontSize: 13,
                        color: colors.textBody,
                        borderWidth: 1,
                        borderColor: colors.borderMuted,
                        borderRadius: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        backgroundColor: colors.background,
                      }}
                      returnKeyType="done"
                    />
                  ) : null}
                  {directCmd && directRecoveredPrompt ? (
                    <Text style={{ fontSize: 11, color: colors.textSecondary }} numberOfLines={1}>
                      已保留正文（选完设备与会话自动恢复）：{directRecoveredPrompt}
                    </Text>
                  ) : null}
                  {!directCmd && directMatchedCmds.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      {directMatchedCmds.map((c) => (
                        <TouchableOpacity key={c.command} onPress={() => handleSelectDirectCmd(c)} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}>
                          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textBody }}>{c.command} · {c.label}</Text>
                          <Text style={{ fontSize: 11, color: colors.textSecondary }}>零主模型直调</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  ) : null}
                  {showDirectDevicePicker ? (
                    <View style={{ gap: 4 }}>
                      {directDevicesLoading ? <Text style={{ fontSize: 12, color: colors.textSecondary }}>加载设备中…</Text> : null}
                      {directRankedDevices.slice(0, 6).map((d) => (
                        <TouchableOpacity key={d.device_id} onPress={() => handleSelectDirectDev(d)} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, opacity: d.selectable ? 1 : 0.5 }}>
                          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textBody }}>@{d.display_label}{d.shared ? ' · 共享' : ''}</Text>
                          <Text style={{ fontSize: 11, color: colors.textSecondary }}>{d.selectable ? '在线' : d.disabledReason}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  ) : null}
                  {directCmd && directDev && !directSess ? (
                    <View style={{ gap: 4 }}>
                      {directSessionsLoading ? <Text style={{ fontSize: 12, color: colors.textSecondary }}>读取会话中…</Text> : null}
                      {directSessionOptions.slice(0, 6).map((s) => (
                        <TouchableOpacity
                          key={s.key}
                          onPress={() => handleSelectDirectSess(s)}
                          style={{ paddingVertical: 4, opacity: s.selectable === false ? 0.5 : 1 }}
                        >
                          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textBody }} numberOfLines={1}>
                            {s.primaryLabel}
                            {s.running ? ' · 运行中' : ''}
                            {s.cwd_unknown ? ' · 目录未知' : ''}
                          </Text>
                          {s.secondaryLabel ? <Text style={{ fontSize: 11, color: colors.textSecondary }} numberOfLines={1}>{s.secondaryLabel}</Text> : null}
                        </TouchableOpacity>
                      ))}
                    </View>
                  ) : null}
                  {directError ? <Text style={{ fontSize: 12, color: colors.danger }}>{directError}</Text> : null}
                </View>
              ) : null}
              {/* 发送前工具包自动激活预告（纯只读，未发送不改服务端状态） */}
              {composerCanEdit && pendingAutoOpenHintText ? (
                <View style={styles.composerAutoOpenHintBar} accessibilityRole="text">
                  <Ionicons name="construct-outline" size={14} color={colors.textSecondary} />
                  <Text style={styles.composerAutoOpenHintText} numberOfLines={2}>
                    {pendingAutoOpenHintText}
                  </Text>
                </View>
              ) : null}
              {/* 草稿恢复部分异常提示（损坏草稿/引用/失效附件，不伪造可发送状态） */}
              {composerCanEdit && draftRestoreWarning ? (
                <View style={styles.composerDraftWarningBar} accessibilityRole="alert">
                  <Ionicons name="alert-circle-outline" size={16} color={colors.danger} />
                  <Text style={styles.composerDraftWarningText} numberOfLines={2}>
                    {draftRestoreWarning}
                  </Text>
                  <TouchableOpacity
                    onPress={() => setDraftRestoreWarning('')}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityLabel="关闭草稿提示"
                  >
                    <Ionicons name="close" size={14} color={colors.textSecondary} />
                  </TouchableOpacity>
                </View>
              ) : null}
              {/* 「发送文件」待发附件 chips（对齐 Desktop）：圆角卡片 + 48 缩略图（图片直接预览 /
                  文件按类型彩色图标）+ 文件名 + 大小；上传中暗蒙层转圈、失败红蒙层 + 重试/重选；右上角 × 移除。 */}
              {composerCanEdit && pendingAttachments.length > 0 ? (
                <View style={styles.composerAttachRow}>
                  {pendingAttachments.map((a) => {
                    const fb = attachThumbFallback[a.id];
                    const isImgMime = isChatImageAttachment(a.name, a.mime);
                    const thumbUri = resolvePendingImagePreviewUri(a, fb);
                    const isImage = isImgMime && !!thumbUri;
                    const ft = fileTypeMeta(a.mime, a.name);
                    const sizeLabel = formatFileSize(a.size);
                    const cardBody = (
                      <>
                        <View
                          style={[
                            styles.composerAttachThumb,
                            !isImage ? { backgroundColor: ft.tint } : null,
                          ]}
                        >
                          {isImage ? (
                            <Image
                              source={{ uri: thumbUri }}
                              style={styles.composerAttachThumbImg}
                              onError={() => {
                                setAttachThumbFallback(prev => {
                                  const cur = prev[a.id] || {};
                                  if (thumbUri === a.uri && a.url && !cur.localFailed) {
                                    return { ...prev, [a.id]: { ...cur, localFailed: true } };
                                  }
                                  return { ...prev, [a.id]: { localFailed: true, remoteFailed: true } };
                                });
                              }}
                            />
                          ) : (
                            <Ionicons
                              name={(isImgMime ? 'image-outline' : ft.icon) as React.ComponentProps<typeof Ionicons>['name']}
                              size={22}
                              color={ft.color}
                            />
                          )}
                          {a.status === 'uploading' ? (
                            <View style={styles.composerAttachThumbOverlay}>
                              <ActivityIndicator size="small" color="#ffffff" />
                            </View>
                          ) : null}
                          {a.status === 'error' ? (
                            <View
                              style={[
                                styles.composerAttachThumbOverlay,
                                styles.composerAttachThumbOverlayErr,
                              ]}
                            >
                              <Ionicons name="alert-circle" size={20} color="#ffffff" />
                            </View>
                          ) : null}
                        </View>
                        <View style={styles.composerAttachMeta}>
                          <Text numberOfLines={1} style={styles.composerAttachName}>
                            {a.name}
                          </Text>
                          {a.status === 'error' ? (
                            <Text numberOfLines={1} style={styles.composerAttachErrText}>
                              {a.error || '上传失败'}
                            </Text>
                          ) : a.status === 'uploading' ? (
                            <Text numberOfLines={1} style={styles.composerAttachSize}>
                              上传中…
                            </Text>
                          ) : isImgMime && fb?.remoteFailed ? (
                            <Text numberOfLines={1} style={styles.composerAttachSize}>
                              预览加载失败
                            </Text>
                          ) : sizeLabel ? (
                            <Text numberOfLines={1} style={styles.composerAttachSize}>
                              {sizeLabel}
                            </Text>
                          ) : null}
                        </View>
                      </>
                    );
                    return (
                      <View
                        key={a.id}
                        style={[
                          styles.composerAttachChip,
                          a.status === 'error' ? styles.composerAttachChipError : null,
                        ]}
                      >
                        {isImage ? (
                          <Pressable
                            style={({ pressed }) => [
                              styles.composerAttachPreviewHit,
                              pressed ? styles.composerAttachPreviewHitPressed : null,
                            ]}
                            onPress={() => openPendingImageMarkup(a, 'preview')}
                            accessibilityRole="button"
                            accessibilityLabel={`预览图片 ${a.name}`}
                            testID={`pending-attach-preview-${a.id}`}
                          >
                            {cardBody}
                          </Pressable>
                        ) : (
                          <View style={styles.composerAttachPreviewHit}>{cardBody}</View>
                        )}
                        {a.status === 'error' ? (
                          <TouchableOpacity
                            onPress={() =>
                              a.canRetry
                                ? retryPendingAttachment(a.id)
                                : void repickPendingAttachment(a)
                            }
                            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                            accessibilityLabel={a.canRetry ? '重试上传附件' : '重新选择附件'}
                            activeOpacity={0.7}
                            style={styles.composerAttachActionBtn}
                          >
                            <Text style={styles.composerAttachActionText}>
                              {a.canRetry ? '重试' : '重选'}
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                        {isImage ? (
                          <TouchableOpacity
                            onPress={() => openPendingImageMarkup(a, 'draw')}
                            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                            accessibilityRole="button"
                            accessibilityLabel={`标注图片 ${a.name}`}
                            activeOpacity={0.7}
                            style={styles.composerAttachEditBtn}
                            testID={`pending-attach-pencil-${a.id}`}
                          >
                            <Ionicons name="pencil" size={13} color={colors.textSecondary} />
                          </TouchableOpacity>
                        ) : null}
                        <TouchableOpacity
                          onPress={() => removePendingAttachment(a.id)}
                          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          accessibilityLabel="移除附件"
                          activeOpacity={0.7}
                          style={styles.composerAttachRemove}
                        >
                          <Ionicons name="close" size={13} color={colors.textSecondary} />
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </View>
              ) : null}
              {(() => {
                /* iOS + Android 都有右下角发送/停止键（对齐桌面/web）→ 左侧 + 永远只做"引用文档"，
                   不再兼任停止（停止交给发送键的停止态）。 */
                const showSendBtn = Platform.OS === 'ios' || Platform.OS === 'android';
                /* 「+」是附件菜单触发器：点开 → 引用 FlowDoc 文档 / 发送文件（停止交给右下角发送键的停止态）。
                   iOS 走原生 MenuView（打开时图标淡）；Android 走自绘 popover。 */
                const plusDisabled = !composerCanAct;
                const plusIcon = (
                  <Reanimated.View style={composerAttachIconAnimStyle}>
                    <Ionicons name="add" size={22} color={colors.textSecondary} />
                  </Reanimated.View>
                );
                const renderPlusBtn = plusDisabled ? (
                  <View style={[styles.composerPlusBtnAbsolute, { opacity: 0.4 }]}>
                    <Ionicons name="add" size={22} color={colors.textSecondary} />
                  </View>
                ) : Platform.OS === 'ios' ? (
                  <MenuView
                    title=""
                    style={styles.composerPlusBtnAbsolute}
                    actions={composerAttachMenuActions as unknown as any[]}
                    onPressAction={onComposerAttachMenuView}
                    onOpenMenu={openComposerAttachMenu}
                    onCloseMenu={closeComposerAttachMenu}
                    shouldOpenOnLongPress={false}
                  >
                    <View style={styles.composerPlusBtnInner}>{plusIcon}</View>
                  </MenuView>
                ) : (
                  /* 不用 hitSlop：Android hitSlop 只扩 JS 命中区、native 分发不认，环带 touch 会
                     穿给底下的 EditText 弹键盘。touch 区直接做进 view 尺寸（TOUCH_SIZE，同心）。 */
                  <TouchableOpacity
                    style={styles.composerPlusBtnAbsolute}
                    onPressIn={onComposerAttachPressIn}
                    onPressOut={onComposerAttachPressOut}
                    onPress={openAndroidComposerAttachMenu}
                    accessibilityLabel="添加附件"
                    activeOpacity={0.7}
                  >
                    <View style={styles.composerPlusBtnInner}>{plusIcon}</View>
                  </TouchableOpacity>
                );
                /* 右下角发送键（仅 iOS，跟右侧半圆同心）：
                   - 运行中且内容为空 → 停止键（handleStop）
                   - 否则 → 发送键（handleSendMessage；idle=发送 / 运行中有内容=入待发队列）
                   - idle 且无内容 → 发送禁用（灰） */
                /* 语音听写 pending 也算"有内容"：录音中按发送要能点（会打断听写并把 pending 一起发），
                   所以停止态 / 禁用态都用 composerHasSendableContent 而非纯 composerStats.hasContent。 */
                const sendIsStop = loading && !composerHasSendableContent;
                const sendDisabled = !composerCanAct ||
                  (!sendIsStop && !composerHasSendableContent);
                const renderSendBtn = showSendBtn ? (
                  <TouchableOpacity
                    style={[
                      styles.composerSendBtnAbsolute,
                      /* 跟 web 一致：亮色=黑底白 icon，暗色反之（白底黑 icon）——用随主题翻转的
                         textPrimary(底)+surface(icon) 自动得到。禁用：灰底白 icon（surfaceMuted 太浅
                         显不出白 icon，用中性灰 placeholder 作底）。 */
                      {
                        backgroundColor: sendDisabled
                          ? '#a3a3a3' /* 中性灰（R=G=B），非 placeholder 的偏蓝冷灰 */
                          : colors.textPrimary,
                      },
                    ]}
                    /* handleSendPress 包一层：handleSendMessage 现在收可选 opts（图卡回注的
                       overrideText），直接挂 onPress 会把 GestureResponderEvent 当 opts 传进去。 */
                    onPress={sendIsStop ? handleStop : handleSendPress}
                    disabled={sendDisabled}
                    accessibilityLabel={sendIsStop ? '停止' : '发送'}
                    activeOpacity={0.7}
                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  >
                    <Ionicons
                      name={sendIsStop ? 'stop' : 'arrow-up'}
                      size={sendIsStop ? 15 : 20}
                      color={sendDisabled ? '#ffffff' : colors.surface}
                    />
                  </TouchableOpacity>
                ) : null;
                /* 麦克风键：card 的 absolute child，在发送键左边（其它平台贴右，镜像 +）。
                   tap-to-toggle 语音听写。录音中：图标（空心 mic-outline）变深红 colors.danger，
                   图标后面出现一个红色背景圆 + 往外扩散淡出的涟漪（对齐 Desktop .mic-recording-pulse）。 */
                const dictationActive = dictationState === 'recording';
                const renderMicBtn = (
                  <View style={styles.composerMicBtnAbsolute} pointerEvents="box-none">
                    <TouchableOpacity
                      style={styles.composerMicBtnInner}
                      onPress={onMicPress}
                      onLongPress={onMicLongPress}
                      disabled={!composerCanAct}
                      accessibilityLabel={dictationActive ? '结束语音输入' : '语音输入'}
                      activeOpacity={0.7}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                    >
                      {/* 先画背景圆 / 涟漪（绝对定位、在图标下面），最后画图标 → 图标永远在最上层 */}
                      {dictationActive ? (
                        <>
                          <View style={styles.composerMicActiveDisc} pointerEvents="none" />
                          <Reanimated.View
                            style={[styles.composerMicPulseRing, micPulseStyle]}
                            pointerEvents="none"
                          />
                        </>
                      ) : null}
                      <Ionicons
                        name="mic-outline"
                        size={20}
                        color={dictationActive ? colors.danger : colors.placeholder}
                      />
                    </TouchableOpacity>
                  </View>
                );
                const renderChips = session ? (
                  <>
                    <TouchableOpacity
                      style={styles.composerMetaChip}
                      onPress={() => setModelPickerOpen(true)}
                      activeOpacity={0.7}
                      accessibilityLabel="选择模型"
                      hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                    >
                      <Text
                        style={styles.composerModelTriggerText}
                        numberOfLines={1}
                        ellipsizeMode="tail"
                      >
                        {composerModelTriggerLabel}
                      </Text>
                      <Ionicons name="chevron-down" size={14} color={colors.placeholder} />
                    </TouchableOpacity>
                    {showAgentComposerColumn ? (
                      agentComposerInteractive ? (
                        <TouchableOpacity
                          style={styles.composerMetaChip}
                          onPress={() => setAgentPickerOpen(true)}
                          activeOpacity={0.7}
                          accessibilityLabel="选择助手"
                          hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                        >
                          <Text
                            style={styles.composerModelTriggerText}
                            numberOfLines={1}
                            ellipsizeMode="tail"
                          >
                            {composerAgentLabel}
                          </Text>
                          <Ionicons name="chevron-down" size={14} color={colors.placeholder} />
                        </TouchableOpacity>
                      ) : (
                        <View style={styles.composerMetaChipReadonly}>
                          <Text
                            style={styles.composerAgentReadonlyText}
                            numberOfLines={1}
                            ellipsizeMode="tail"
                          >
                            {composerAgentLabel}
                          </Text>
                        </View>
                      )
                    ) : null}
                  </>
                ) : null;
                /* 右下角不再是长串"共 N tok · ~¥X.XXX"，改成：环形上下文进度 + 统计图 icon；
                   icon 点击弹原来的本对话用量详情。跟 web 版 ComposerContextRing 对齐。 */
                const ringPct =
                  showTokenUsageInChat && conversationId && !conversationHistoryLoading
                    ? getComposerContextRingPercent({
                        messages: serverRawMessages,
                        context_summaries: contextSummaries,
                        active_context_summary_id: activeContextSummaryId,
                        context_projection_l1: contextProjectionL1,
                      })
                    : null;
                const showStatsIcon =
                  showTokenUsageInChat &&
                  usageStats &&
                  conversationId &&
                  !conversationHistoryLoading;
                const renderUsage =
                  ringPct != null || showStatsIcon ? (
                    <View style={styles.composerUsageInMetaRow}>
                      {ringPct != null ? (
                        <TouchableOpacity
                          activeOpacity={0.7}
                          accessibilityLabel="本对话上下文已用比例"
                          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                          onPress={() => {
                            const detail =
                              formatContextComposerHoverDetail({
                                messages: serverRawMessages,
                                context_summaries: contextSummaries,
                                active_context_summary_id: activeContextSummaryId,
                                context_projection_l1: contextProjectionL1,
                              }) || `约 ${Math.round(ringPct)}%`;
                            /* 有压缩摘要分界时才提供"跳转到压缩截断位置"按钮 */
                            const canJump = contextCompressMessagePercent != null;
                            setUsageDetailModalState({
                              title: '上下文用量',
                              body: detail,
                              ...(canJump
                                ? {
                                    actionLabel: contextCompressScrollToAnchorTitle,
                                    onAction: scrollToContextCompressAnchor,
                                  }
                                : {}),
                            });
                          }}
                        >
                          <ComposerContextRing percent={ringPct} size={12} />
                        </TouchableOpacity>
                      ) : null}
                      {showStatsIcon ? (
                        <TouchableOpacity
                          style={styles.composerUsageIconBtn}
                          activeOpacity={0.7}
                          accessibilityLabel="本对话用量与计费详情"
                          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                          onPress={() =>
                            setUsageDetailModalState({
                              title: '本对话用量详情',
                              body: formatUsageHoverDetail(usageStats, {
                                currencyMode: usageCurrencyDisplay,
                                modelPriceReference,
                                selectedModelId: effectiveSelectedModel,
                                scope: 'conversation',
                              }),
                            })
                          }
                        >
                          <Ionicons
                            name="stats-chart-outline"
                            size={12}
                            color={colors.placeholder}
                          />
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  ) : null;
                /* FlowDocSlateAdapter 跨 short ↔ tall 切换保持在同一个 JSX 位置：
                   [card > inputArea > inputWrapper > FlowDocSlateAdapter]，
                   两模式只改外层 style；+ 按钮抽成 card 的 absolute child，screen 位置不动；
                   model / agent chips 永远在 card 外的绝对 meta row。 */
                /* adapter 直接 mount 到 card 里，flex:1 alignSelf:stretch 让 native UITextView
                 *  / EditText frame 撑满整张 card；文字视觉留白用 textContainerInset 给（不再
                 *  靠外层 wrapper View 套 padding 把 textView 框小）。
                 *  好处：UITextView / EditText 自己的 tap recognizer 覆盖整片可点区域,
                 *  "卡片其它区域 = 输入框延伸"是原生 cursor placement 语义，不是 JS hack。
                 *  + 按钮还是 card 的 absolute child；native gesture delegate 会自动 filter
                 *  掉 UIControl 子树的 touch，不抢 + 按钮的 tap。 */
                const adapter = (
                  <FlowDocSlateAdapter
                    ref={composerAdapterRef}
                    key={composerCanEdit ? 'accessible' : 'locked'}
                    initialDocument={composerCanEdit ? composerDoc : draftToSlateDocument(EMPTY_COMPOSER_DRAFT).doc}
                    onChange={handleComposerDocChange}
                    onSubmitOnEnter={handleSendMessage}
                    onFocus={handleComposerFocus}
                    onBlur={handleComposerBlur}
                    placeholder={showEmpty ? '输入你的第一句话...' : '输入消息'}
                    placeholderColor={colors.placeholder}
                    textColor={colors.textPrimary}
                    pillBackgroundColor={colors.surfaceMuted}
                    pillTextColor={colors.textMuted}
                    fontSize={16}
                    /** 跟用户消息气泡 styles.userText 对齐：16 / 22 */
                    lineHeight={22}
                    pillMaxLabelTextWidth={100}
                    editable={composerCanEdit}
                    textContainerInset={
                      composerTall ? COMPOSER_TEXT_INSET_TALL : COMPOSER_TEXT_INSET_SHORT
                    }
                    style={styles.composerAdapterFill}
                  />
                );
                const innerCardContent = (
                  <>
                    {adapter}
                    {/* + 按钮：card 的 absolute child；跟左侧半圆同心 */}
                    {renderPlusBtn}
                    {/* 麦克风键：card 的 absolute child；在发送键左边 */}
                    {renderMicBtn}
                    {/* 发送/停止键（iOS）：card 的 absolute child；跟右侧半圆同心 */}
                    {renderSendBtn}
                  </>
                );
                return (
                  <>
                    {/* composer card 直接渲染——不能用 Reanimated.View wrapper，会干扰内部
                     * FlowDocSlateAdapter 的 autoHeight 测量（中文/换行时 card 不变高、文本叠层
                     * 渲染）。card 上移到键盘上方的过渡靠 kbBottomStyle 在 bottomOverlay 整体
                     * 下移 6pt 实现，card 的 marginBottom: 18 保持静态。 */}
                    {IS_IOS_LIQUID_GLASS ? (
                      /* iOS26 玻璃卡：interactive=false 关掉系统 contentView 单独放大
                       * （否则内容放大、卡片边缘不动，视觉割裂），改由 JS 统一驱动整卡
                       * scale——composerPressAnimStyle 通过 createAnimatedComponent 直接
                       * 打到原生卡片本体（不包 Reanimated.View，不干扰 autoHeight 测量）。 */
                      <AnimatedBouncyGlassCard
                        style={[
                          composerTall
                            ? styles.composerCardTallGlass
                            : styles.composerCardShortGlass,
                          composerPressAnimStyle,
                        ]}
                        cornerRadius={COMPOSER_CARD_RADIUS}
                        interactive={false}
                        onTouchStart={onComposerTouchStart}
                        onTouchEnd={onComposerTouchEnd}
                        onTouchCancel={onComposerTouchCancel}
                      >
                        {innerCardContent}
                      </AnimatedBouncyGlassCard>
                    ) : (
                      /* Reanimated.View 只做 transform wrapper（不持有 card 视觉 styles）,
                       * inner View 保留 card 身份（bg / radius / shadow / margins）。
                       * raw onTouch* 挂在 Reanimated.View 上：独立于 responder system 跟
                       * native gesture ownership，native FlowDocInputView cursor placement /
                       * 双击选词不被影响。 */
                      <Reanimated.View
                        collapsable={false}
                        style={composerPressAnimStyle}
                        pointerEvents="box-none"
                        onTouchStart={onComposerTouchStart}
                        onTouchEnd={onComposerTouchEnd}
                        onTouchCancel={onComposerTouchCancel}
                      >
                        {/* Android：现代兜底卡（半透明 + 细边框、无重阴影，圆角/布局对齐 iOS 玻璃版）。
                            旧 iOS 15-25：保持原款（inputBg 实底 + shadowMenu）。
                            ref 给 Android 附件菜单当锚点（measure 卡片框架，菜单左下对齐）。 */}
                        <View
                          ref={composerCardRef}
                          style={
                            Platform.OS === 'android'
                              ? composerTall
                                ? styles.composerCardTallModern
                                : styles.composerCardShortModern
                              : composerTall
                                ? styles.composerCardTall
                                : styles.composerCardShort
                          }
                          pointerEvents="box-none"
                        >
                          {innerCardContent}
                        </View>
                      </Reanimated.View>
                    )}
                    {/* 模型 / 助手 chips：永远在 card 外的绝对 meta row。键盘弹起时由 kbMetaRowStyle
                     * 平滑淡出（opacity 1→0）+ 关闭 pointerEvents（不可见时不接收 touch）——两者都在
                     * kbMetaRowStyle 里由 kbAnimHeight worklet 驱动，不再依赖 keyboardOpen React state
                     * （避免键盘/菜单开合触发 composer 重渲染 → glass 圆角闪烁）。always-render + 透明度
                     * 避免瞬间 unmount 抖动。 */}
                    {session ? (
                      <Reanimated.View style={[styles.composerMetaRowAbsolute, kbMetaRowStyle]}>
                        <View style={styles.composerMetaPills}>{renderChips}</View>
                        {renderUsage}
                      </Reanimated.View>
                    ) : null}
                  </>
                );
              })()}
            </Reanimated.View>
          </Reanimated.View>
        </Reanimated.View>
      </AnimatedKeyboardAvoidingView>
      {collabActive && collabSideBySide && Platform.OS === 'ios' ? (
        <View testID="collab-resize-blur" pointerEvents="none" accessible={false}
          style={[StyleSheet.absoluteFill, styles.collabResizeBlur]}>
          <AnimatedResizeBlur testID="collab-resize-blur-left" pointerEvents="none" accessible={false}
            {...COLLAB_RESIZE_BLUR_CONFIG}
            resizeBlur animatedProps={collabBlurProps} interactive={false}
            tintColorHex={colors.drawerBackground}
            style={[StyleSheet.absoluteFill, collabLeftShellStyle]} />
          <AnimatedResizeBlur testID="collab-resize-blur-right" pointerEvents="none" accessible={false}
            {...COLLAB_RESIZE_BLUR_CONFIG}
            resizeBlur animatedProps={collabBlurProps} interactive={false}
            tintColorHex={colors.chatScreenBackground}
            style={[StyleSheet.absoluteFill, collabRightShellStyle]} />
        </View>
      ) : null}
    </View>

    <ReadPagesDetailSheet
      visible={readPagesModalEntry != null}
      onClose={() => setReadPagesModalEntry(null)}
      title={
        readPagesModalEntry
          ? decodeUrlPctForDisplay(
              String(
                readPagesModalEntry.entry.title ||
                  readPagesModalEntry.entry.url ||
                  readPagesModalEntry.entryKey
              )
            )
          : ''
      }
      entry={readPagesModalEntry?.entry ?? null}
    />
    <BackgroundTasksSheet
      visible={bgTasksSheetVisible}
      onClose={() => setBgTasksSheetVisible(false)}
      session={session}
      conversationId={String(conversationId || '')}
      runningTasks={conversationBgTasks}
      mentionedDeviceIds={mentionedDeviceIds}
    />
    </SafeAreaView>

    <ModelSelectSheet
      visible={modelPickerOpen}
      onClose={() => setModelPickerOpen(false)}
      options={modelSheetOptions}
      onSelectModel={(id) => void handleSelectModel(id)}
    />
    <ModelSelectSheet
      visible={agentPickerOpen}
      onClose={() => setAgentPickerOpen(false)}
      options={agentSheetOptions}
      sheetTitle="选择助手"
      onSelectModel={(id) => void handleSelectAgent(id)}
    />
    <BlurSelectSheet
      visible={micSourceSheetOpen}
      onClose={() => setMicSourceSheetOpen(false)}
      options={micSourceSheetOptions}
      title="选择麦克风"
      selectedValue={currentMicSource}
      onSelect={handleSelectMicSource}
    />
    <UsageDetailModal
      visible={usageDetailModalState != null}
      onClose={() => setUsageDetailModalState(null)}
      title={usageDetailModalState?.title}
      body={usageDetailModalState?.body ?? ''}
      actionLabel={usageDetailModalState?.actionLabel}
      onAction={usageDetailModalState?.onAction}
    />
    <Modal
      visible={userMessageEdit != null}
      transparent
      animationType="fade"
      onRequestClose={() => setUserMessageEdit(null)}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: colors.modalBackdrop,
          justifyContent: 'center',
          padding: 20,
        }}
      >
        <View
          style={{
            width: '100%',
            maxWidth: 520,
            alignSelf: 'center',
            backgroundColor: colors.surface,
            borderRadius: 12,
            padding: 16,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.border,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
            <Text style={{ flex: 1, fontSize: 16, fontWeight: '600', color: colors.textPrimary }}>
              编辑消息
            </Text>
            <TouchableOpacity onPress={() => setConversationRefPicker('edit')} accessibilityLabel="引用对话或消息">
              <Ionicons name="chatbubbles-outline" size={22} color={colors.textPrimary} />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setEditPickerOpen(true)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityLabel="引用 FlowDoc 文档"
            >
              <Ionicons name="add-circle-outline" size={22} color={colors.textPrimary} />
            </TouchableOpacity>
          </View>
          <View
            style={{
              alignSelf: 'stretch',
              width: '100%',
              minHeight: 120,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.borderMuted,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
            }}
          >
            {userMessageEdit ? (
              <FlowDocSlateAdapter
                ref={userMessageEditAdapterRef}
                initialDocument={userMessageEdit.initialDoc}
                onChange={(doc) => {
                  userMessageEditDocRef.current = doc;
                }}
                textColor={colors.textBody}
                pillBackgroundColor={colors.surfaceMuted}
                pillTextColor={colors.textMuted}
                fontSize={16}
                lineHeight={22}
                pillMaxLabelTextWidth={100}
                editable
              />
            ) : null}
          </View>
          <View
            style={{
              flexDirection: 'row',
              justifyContent: 'flex-end',
              alignItems: 'center',
              marginTop: 12,
            }}
          >
            <TouchableOpacity onPress={() => setUserMessageEdit(null)} accessibilityRole="button">
              <Text style={{ color: colors.textMuted, fontSize: 16, paddingVertical: 8, paddingHorizontal: 4 }}>
                取消
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={{ marginLeft: 16 }}
              onPress={() => {
                const st = userMessageEdit;
                if (!st) return;
                const finalDoc = userMessageEditDocRef.current ?? st.initialDoc;
                const { content, flops_refs } = serializeSlateDocumentToUserMessage(
                  finalDoc,
                  st.refDataByKey,
                );
                const trimmed = content.trim();
                if (!trimmed && flops_refs.length === 0) return;
                const anchor = st.anchor;
                if (!anchor) { setError(MISSING_REGENERATE_ANCHOR); return; }
                setUserMessageEdit(null);
                userMessageEditDocRef.current = null;
                void handleRegenerate(anchor, trimmed, flops_refs);
              }}
              accessibilityRole="button"
            >
              <Text style={{ color: colors.primary, fontWeight: '600', fontSize: 16, paddingVertical: 8, paddingHorizontal: 4 }}>
                发送
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
      <ConversationReferencePicker visible={conversationRefPicker === 'edit'} session={session}
        currentId={conversationId || ''} createEncrypted={createEncrypted}
        existingRefs={() => userMessageEdit?.refDataByKey || new Map()}
        onClose={() => setConversationRefPicker(null)}
        onPick={ref => {
          setUserMessageEdit(prev => prev ? { ...prev, refDataByKey: new Map(prev.refDataByKey).set(ref.key, ref) } : prev);
          userMessageEditAdapterRef.current?.insertPill(ref.key, ref.mention_text || `@${ref.title}`,  ref.title || '', true);
          pendingEditFocusRef.current = true;
        }}
        onDismiss={() => { if (pendingEditFocusRef.current) { pendingEditFocusRef.current = false; userMessageEditAdapterRef.current?.focus(); } }} />
    </Modal>
    <ConversationReferencePicker visible={conversationRefPicker === 'composer'} session={session}
      currentId={conversationId || ''} createEncrypted={createEncrypted}
      existingRefs={() => composerRefDataByKeyRef.current}
      onClose={() => setConversationRefPicker(null)}
      onPick={ref => {
        composerRefDataByKeyRef.current.set(ref.key, ref);
        composerAdapterRef.current?.insertPill(ref.key, ref.mention_text || `@${ref.title}`, ref.title || '', !ref.content_md);
        pendingComposerFocusRef.current = true;
      }}
      onDismiss={() => { if (pendingComposerFocusRef.current) { pendingComposerFocusRef.current = false; composerAdapterRef.current?.focus(); } }} />
    <FlowDocPickerModal
      visible={composerPickerOpen}
      conversationId={conversationId || ''}
      onClose={() => setComposerPickerOpen(false)}
      onPickDoc={(docId, name, docType) => {
        const ref = buildFlowDocFullRef(docId, name, docType);
        composerRefDataByKeyRef.current.set(ref.key, ref);
        const mention = ref.mention_text || `@${ref.title || ''}`;
        composerAdapterRef.current?.insertPill(ref.key, mention, ref.title || '', !ref.content_md);
        /* 等模态彻底 dismiss 动画结束之后再 focus，否则 modal 还盖着 textView，
           focus 调用会被忽略 → 光标视觉上消失。native insertPill 已经把 selectedRange
           设到了 pill 之后那个位置，所以 focus() 即可，不需要 focusAtOffset。 */
        pendingComposerFocusRef.current = true;
      }}
      onAfterDismiss={() => {
        if (pendingComposerFocusRef.current) {
          pendingComposerFocusRef.current = false;
          composerAdapterRef.current?.focus();
        }
      }}
    />
    <FlowDocPickerModal
      visible={editPickerOpen}
      conversationId={conversationId || ''}
      onClose={() => setEditPickerOpen(false)}
      onPickDoc={(docId, name, docType) => {
        const ref = buildFlowDocFullRef(docId, name, docType);
        setUserMessageEdit((prev) => {
          if (!prev) return prev;
          const next = new Map(prev.refDataByKey);
          next.set(ref.key, ref);
          return { ...prev, refDataByKey: next };
        });
        const mention = ref.mention_text || `@${ref.title || ''}`;
        userMessageEditAdapterRef.current?.insertPill(ref.key, mention, ref.title || '', true);
        pendingEditFocusRef.current = true;
      }}
      onAfterDismiss={() => {
        if (pendingEditFocusRef.current) {
          pendingEditFocusRef.current = false;
          userMessageEditAdapterRef.current?.focus();
        }
      }}
    />
    {session && subagentViewTarget ? (
      <SubagentViewOverlay
        visible={subagentViewVisible}
        session={session}
        parentConversationId={String(conversationId || '')}
        targetSessionId={subagentViewTarget}
        title={subagentViewTitle}
        agentType={subagentViewAgentType}
        deviceId={subagentViewDeviceId}
        cwd={subagentViewCwd}
        onClose={() => setSubagentViewVisible(false)}
        onOpenConversation={openConversationById}
        cardStyles={styles as unknown as Record<string, any>}
        cardColors={colors as unknown as Record<string, any>}
        getToolStatusLabel={getToolStatusLabel}
      />
    ) : null}

    {/* composer「+」附件菜单的全屏透明 backdrop（两平台共用）：
     *  - Android：自绘 popover 的关闭层，点空白关菜单。
     *  - iOS：原生 UIMenu 收起时 outside tap 会穿透到 app 视图层（UIKit pull-down 菜单
     *    对 platter 外的点按不拦 hit-test），这层在菜单打开期间吞掉穿透 touch，防止
     *    mic / 发送键被误触。菜单 platter 在 UIKit 自己的容器层（更高），菜单项点击与
     *    dismiss 手势都不受这层影响（dismiss 由 window 级手势触发，与命中目标无关——
     *    修复前 mic 被误触时菜单照样关掉即为证）。iOS 不在 release 里 close：原生菜单
     *    自己关，onCloseMenu 会同步 JS 状态（含延迟放开 backdrop）。 */}
    <Reanimated.View
      style={[StyleSheet.absoluteFill, styles.convMenuBackdrop, composerAttachBackdropAnimStyle]}
      pointerEvents={attachBackdropActive ? 'auto' : 'none'}
    >
      {/* 可靠吞掉 outside tap：pointerEvents 走 React state 而非 Reanimated
       * （shared-value 驱动的 pointerEvents 在 Android 上不稳定，会穿透到底层按钮）。
       * 内层 View 用显式 responder + backgroundColor 确保触摸被捕获（完全透明的 View
       * 在 Android 上不接收 touches）。 */}
      <View
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.001)' }]}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onResponderRelease={IS_ANDROID ? closeComposerAttachMenu : undefined}
      />
    </Reanimated.View>
    {/* Android：composer「+」附件菜单 popover（iOS 走 MenuView native）。设计跟 ⋯ 菜单 /
     *  TodayScreen FAB 菜单同款：常驻 mount + SharedValue 驱动 opacity/scale/pointerEvents，
     *  卡片 transformOrigin: left bottom 在 composer 卡片原位左下对齐长出来，composer 整卡
     *  同步淡出微缩"变成菜单"（composerPressAnimStyle）。 */}
    {Platform.OS === 'android' ? (
      <>
        <Reanimated.View
          onLayout={(e) => {
            composerAttachMenuHeightRef.current = e.nativeEvent.layout.height;
          }}
          style={[styles.composerAttachMenuCard, composerAttachCardAnimStyle]}
        >
          <TouchableOpacity style={styles.convMenuItem} activeOpacity={0.6}
            onPress={() => { closeComposerAttachMenu(); onComposerAttachAction('conversation'); }}>
            <Ionicons name="chatbubbles-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>引用对话或消息</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeComposerAttachMenu();
              onComposerAttachAction('flowdoc');
            }}
          >
            <Ionicons name="document-text-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>引用 FlowDoc 文档</Text>
          </TouchableOpacity>
          <View style={styles.convMenuDivider} />
          {/* 发送文件三子项（组内无分隔线）。Android 自绘 popover 按渲染顺序自上而下，无 UIMenu 翻转。 */}
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeComposerAttachMenu();
              onComposerAttachAction('photo-pick');
            }}
          >
            <Ionicons name="images-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>从相册选择</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeComposerAttachMenu();
              onComposerAttachAction('camera');
            }}
          >
            <Ionicons name="camera-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>拍照</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeComposerAttachMenu();
              onComposerAttachAction('file-pick');
            }}
          >
            <Ionicons name="share-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>从文件选择</Text>
          </TouchableOpacity>
        </Reanimated.View>
      </>
    ) : null}

    {/* Android：⋯ 菜单。设计跟 TodayScreen FAB 菜单同款：
     *  - 不用 Modal（消除 native dialog 启动延迟）
     *  - 常驻 mount + SharedValue 驱动 opacity/scale/pointerEvents（不依赖 React re-render）
     *  - 菜单卡片 transformOrigin: right top，从 ⋯ 按钮位置"向左向下长出来"
     *  - backdrop 透明（不变暗），靠 shadowMenu 跟背景区分
     *  - ⋯ 按钮在菜单打开时缩小 + 淡出，视觉"被菜单吸收" */}
    <MenuDismissBackdrop
      testID="chat-conv-native-menu-backdrop"
      mode="native-menu"
      visible={convNativeMenuBackdrop.backdropActive}
      onTouchEnd={onConvNativeMenuBackdropTouchEnd}
    />

    {Platform.OS === 'android' ? (
      <>
        <Reanimated.View
          style={[StyleSheet.absoluteFill, styles.convMenuBackdrop, convMenuBackdropAnimStyle]}
          pointerEvents={convMenuOpen ? 'auto' : 'none'}
        >
          {/* 同上/同 TodayScreen：显式 responder + 非完全透明色吞掉 outside tap，防穿透误触底层按钮。 */}
          <View
            style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.001)' }]}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderTerminationRequest={() => false}
            onResponderRelease={closeConvMenu}
          />
        </Reanimated.View>
        <Reanimated.View
          style={[
            styles.convMenuCard,
            {
              /* 跟 ⋯ 圆按钮同位置 + 略向下错开（按钮 top=insets.top+8，菜单 +4 偏移）,
               * 菜单覆盖原按钮位置但向下露出一点点，配合 ⋯ 按钮淡出 + 菜单从右上长出来,
               * 视觉是"按钮变成菜单"。 */
              top: insets.top + 8 + 4,
              right: 16,
            },
            convMenuCardAnimStyle,
          ]}
        >
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeConvMenu();
              handleConvInfo();
            }}
          >
            <Ionicons name="information-circle-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>对话信息</Text>
          </TouchableOpacity>
          {conversationId ? (
            <>
              <View style={styles.convMenuDivider} />
              <TouchableOpacity
                style={styles.convMenuItem}
                activeOpacity={0.6}
                onPress={() => {
                  closeConvMenu();
                  if (showCloseLocalCobrowserInMenu) {
                    closeLocalCobrowserWorkspace();
                  } else {
                    openLocalCobrowserWorkspace();
                  }
                }}
              >
                <Ionicons
                  name={showCloseLocalCobrowserInMenu ? 'close-circle-outline' : 'globe-outline'}
                  size={20}
                  color={colors.textPrimary}
                />
                <Text style={styles.convMenuItemText}>
                  {showCloseLocalCobrowserInMenu ? '关闭浏览器分屏' : '浏览器标签'}
                </Text>
              </TouchableOpacity>
              <View style={styles.convMenuDivider} />
              <TouchableOpacity
                style={styles.convMenuItem}
                activeOpacity={0.6}
                onPress={() => {
                  closeConvMenu();
                  setDraftVisibilityModalOpen(true);
                }}
              >
                <Ionicons name="folder-outline" size={20} color={colors.textPrimary} />
                <Text style={styles.convMenuItemText}>草稿区可见授权</Text>
              </TouchableOpacity>
            </>
          ) : null}
          <View style={styles.convMenuDivider} />
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeConvMenu();
              handleConvDiagCopy();
            }}
          >
            <Ionicons name="copy-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>复制诊断资料</Text>
          </TouchableOpacity>
          <View style={styles.convMenuSectionDivider} />
          {/* 本机朗读：带 Switch 的行（不关菜单，方便看开关翻转 / 连续操作） */}
          <View style={styles.convMenuItem}>
            <Ionicons name="volume-high-outline" size={20} color={colors.textPrimary} />
            <Text style={[styles.convMenuItemText, styles.convMenuItemTextGrow]}>本机朗读</Text>
            <IOSStyleSwitch value={ttsAutoplay} onValueChange={persistTtsAutoplay} />
          </View>
          <View style={styles.convMenuDivider} />
          {/* 开启播报模式：纯选项行 → 弹确认 Alert */}
          <TouchableOpacity
            style={styles.convMenuItem}
            activeOpacity={0.6}
            onPress={() => {
              closeConvMenu();
              confirmEnableBroadcastMode();
            }}
          >
            <Ionicons name="radio-outline" size={20} color={colors.textPrimary} />
            <Text style={styles.convMenuItemText}>开启播报模式</Text>
          </TouchableOpacity>
        </Reanimated.View>
      </>
    ) : null}
    <ConversationDraftVisibilityModal
      visible={draftVisibilityModalOpen}
      conversationId={conversationId}
      onClose={() => setDraftVisibilityModalOpen(false)}
    />
    <PendingImageMarkupModal
      target={pendingImageMarkupTarget}
      onClose={() => setPendingImageMarkupTarget(null)}
      onConfirmAnnotated={handleConfirmAnnotatedAttachment}
    />
    </ConversationReferencesContext.Provider>
  );
}
