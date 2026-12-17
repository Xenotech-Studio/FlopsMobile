import React from 'react';
import { AppState, View } from 'react-native';
import renderer, { act } from 'react-test-renderer';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLocal = require('react');
  const { Text } = require('react-native');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLocal.createElement(Text, { testID: `ionicon-${String(props.name || '')}`, ...props });
  };
});

jest.mock('react-native-linear-gradient', () => {
  const ReactLocal = require('react');
  const { View } = require('react-native');
  return function MockLinearGradient(props: Record<string, unknown>) {
    return ReactLocal.createElement(View, props);
  };
});

jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeChain = () => {
    const chain: Record<string, any> = new Proxy({}, {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        return () => chain;
      },
    });
    return chain;
  };
  return {
    Gesture: {
      Pan: makeChain,
      LongPress: makeChain,
      Tap: makeChain,
      Simultaneous: (...g: unknown[]) => g[0],
      Race: (...g: unknown[]) => g[0],
      Exclusive: (...g: unknown[]) => g[0],
    },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});

jest.mock('react-native-reanimated', () => {
  const { View, Text, ScrollView } = require('react-native');
  return {
    __esModule: true,
    default: { View, Text, ScrollView, createAnimatedComponent: (C: unknown) => C },
    Easing: { linear: jest.fn(), out: jest.fn((x: unknown) => x), cubic: jest.fn() },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (v: number) => v,
    runOnJS: (fn: unknown) => fn,
    cancelAnimation: jest.fn(),
    useSharedValue: (init: unknown) => ({ value: init }),
    useAnimatedStyle: () => ({}),
    useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
    useReducedMotion: () => false,
    withRepeat: (v: unknown) => v,
    withTiming: (v: unknown) => v,
    withSpring: (v: unknown) => v,
  };
});

const mockListConversations = jest.fn();
const mockRunInboxStream = jest.fn();
const mockGetConversationArchives = jest.fn();
const mockReadPins = jest.fn();

jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 40,
  listConversations: (...args: unknown[]) => mockListConversations(...args),
  fetchConversationsByIds: jest.fn().mockResolvedValue([]),
  runInboxStream: (...args: unknown[]) => mockRunInboxStream(...args),
  conversationPins: (...args: unknown[]) => mockReadPins(...args),
  getConversation: jest.fn(),
  setConversationUnread: jest.fn(),
  deleteConversation: jest.fn(),
  updateConversationTitle: jest.fn(),
  updateConversationMeta: jest.fn(),
  mintChildKConvDirect: jest.fn(),
  autoMintPreMintChildren: jest.fn().mockResolvedValue(0),
}));

jest.mock('../src/hooks/useConversationArchives', () => ({
  useConversationArchives: jest.fn(() => ({
    archivedIds: new Set<string>(),
    archiveSupported: true,
    refreshArchives: jest.fn().mockResolvedValue(undefined),
    receiveArchiveEvent: jest.fn(),
    setArchived: jest.fn(),
    pendingIds: new Set<string>(),
  })),
}));

jest.mock('../src/hooks/useConversationSearchIndex', () => ({
  useConversationSearchIndex: jest.fn(() => ({
    rows: [],
    progress: null,
    dirty: false,
    error: null,
    ensureFresh: jest.fn(),
    markDirty: jest.fn(),
  })),
}));

jest.mock('../src/context/SessionContext', () => ({
  useSession: jest.fn(),
}));

jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({
    projects: [],
    isLoadingProjects: false,
    projectsEverLoaded: true,
    projectsError: null,
    loadProjects: jest.fn().mockResolvedValue(undefined),
  }),
}));

jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'UTC' }),
}));

jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: jest.fn(() => ({
    isDark: false,
    colors: {
      textPrimary: '#111111',
      textSecondary: '#333333',
      textMuted: '#666666',
      placeholder: '#999999',
      surface: '#ffffff',
      surfaceMuted: '#f0f0f0',
      background: '#ffffff',
      border: '#e5e5e5',
      conversationListSeparator: '#e5e5e5',
      chatScreenBackground: '#ffffff',
      danger: '#dc2626',
    },
  })),
}));

jest.mock('../src/utils/conversationSnapshot', () => ({
  buildSnapshot: jest.fn(),
  readSnapshotSync: jest.fn(() => null),
  ensureSnapshot: jest.fn().mockResolvedValue(null),
  schedulePersistSnapshot: jest.fn(),
  clearSnapshot: jest.fn(),
  isSnapshotStale: jest.fn(() => false),
}));

jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: jest.fn().mockResolvedValue('inst-1'),
}));

jest.mock('../src/utils/userTime', () => ({
  civilDateParts: () => ({ year: 2026, month: 12, day: 16 }),
  formatUserInstant: () => '12/16 08:00',
  userInstantParts: () => ({ year: 2026, month: 12, day: 16, hour: 8, minute: 0 }),
  formatUserDateTime: () => '12/16 08:00',
  parseUserInstant: () => new Date('2026-12-16T08:00:00Z'),
  userInstantEpoch: () => Date.parse('2026-12-16T08:00:00Z'),
}));

import { useSession } from '../src/context/SessionContext';
import { useAppTheme } from '../src/context/ThemeContext';
import {
  ConversationProvider,
  useAwaitingUserConvMap,
  useConversationActions,
  useSetActiveConversation,
} from '../src/context/ConversationContext';
import { InboxAwaitingUserIcon, InboxRunSpinner } from '../src/components/InboxListIndicators';
import { ConversationRow } from '../src/components/ConversationRow';
import { SwipeableConversationRow, useConversationSwipeController } from '../src/components/SwipeableConversationRow';
import { DrawerTargetStageView } from '../src/screens/shell/DrawerTargetStageView';
import { PinnedConversationsSection, usePinnedConversationsController } from '../src/components/PinnedConversationsSection';
import { useConversationListMenu } from '../src/hooks/useConversationListMenu';

describe('Mobile awaiting_user status indicator & ConversationContext SSE', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (AppState as { currentState: string }).currentState = 'active';
    (useAppTheme as jest.Mock).mockReturnValue({
      isDark: false,
      colors: {
        textPrimary: '#111111',
        textSecondary: '#333333',
        textMuted: '#666666',
        placeholder: '#999999',
        surface: '#ffffff',
        surfaceMuted: '#f0f0f0',
        background: '#ffffff',
        border: '#e5e5e5',
        conversationListSeparator: '#e5e5e5',
        chatScreenBackground: '#ffffff',
        danger: '#dc2626',
      },
    });
    mockListConversations.mockResolvedValue({
      conversations: [
        { id: 'c1', title: 'Conv 1', chat_v2_awaiting_user: true, chat_v2_unread: true },
        { id: 'c2', title: 'Conv 2', chat_v2_awaiting_user: false },
      ],
      hasMore: false,
    });
    mockGetConversationArchives.mockResolvedValue({
      supported: true,
      ids: [],
      seq: 0,
      epoch: 'e1',
    });
    mockReadPins.mockResolvedValue({ conversation_ids: [], collapsed_ids: [], seq: 0, initialized: true });
  });

  it('InboxAwaitingUserIcon renders dark-gray icon on white circular backing in light mode and preserves white transparent style in dark mode', () => {
    (useAppTheme as jest.Mock).mockReturnValue({ isDark: false, colors: {} });
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<InboxAwaitingUserIcon />);
    });
    const wrapLight = tree.root.findByProps({ testID: 'inbox-awaiting-user-icon' });
    const flatLight = Object.assign({}, ...(Array.isArray(wrapLight.props.style) ? wrapLight.props.style : [wrapLight.props.style]));
    expect(flatLight.backgroundColor).toBe('#ffffff');
    expect(flatLight.borderColor).toBe('#e5e7eb');
    const iconLight = tree.root.findByProps({ testID: 'ionicon-chatbubble-ellipses-outline' });
    expect(iconLight.props.color).toBe('#404040');
    expect(iconLight.props.size).toBe(13);
    expect(tree.root.findAllByProps({ testID: 'ionicon-help-circle-outline' }).length).toBe(0);

    (useAppTheme as jest.Mock).mockReturnValue({ isDark: true, colors: {} });
    act(() => {
      tree.update(<InboxAwaitingUserIcon />);
    });
    const wrapDark = tree.root.findByProps({ testID: 'inbox-awaiting-user-icon' });
    const flatDark = Object.assign({}, ...(Array.isArray(wrapDark.props.style) ? wrapDark.props.style : [wrapDark.props.style]));
    expect(flatDark.backgroundColor).toBe('transparent');
    expect(flatDark.borderColor).toBeUndefined();
    const iconDark = tree.root.findByProps({ testID: 'ionicon-chatbubble-ellipses-outline' });
    expect(iconDark.props.color).toBe('#ffffff');
    expect(iconDark.props.size).toBe(15);
  });

  it('ConversationRow and SwipeableConversationRow reflect light/dark theme colors on InboxAwaitingUserIcon', () => {
    const assertThemePalette = (root: renderer.ReactTestInstance, expectedBg: string, expectedColor: string) => {
      const wraps = root.findAllByProps({ testID: 'inbox-awaiting-user-icon' });
      expect(wraps.length).toBeGreaterThanOrEqual(1);
      for (const w of wraps) {
        const flat = Object.assign({}, ...(Array.isArray(w.props.style) ? w.props.style : [w.props.style]));
        expect(flat.backgroundColor).toBe(expectedBg);
      }
      const icons = root.findAllByProps({ testID: 'ionicon-chatbubble-ellipses-outline' });
      expect(icons.length).toBeGreaterThanOrEqual(1);
      for (const ic of icons) {
        expect(ic.props.color).toBe(expectedColor);
      }
    };

    (useAppTheme as jest.Mock).mockReturnValue({
      isDark: false,
      colors: {
        textPrimary: '#111827',
        textMuted: '#6b7280',
        placeholder: '#9ca3af',
        surface: '#ffffff',
        surfaceMuted: '#f3f4f6',
        background: '#ffffff',
        border: '#e5e7eb',
        conversationListSeparator: '#f3f3f3',
        chatScreenBackground: '#f9fafb',
        danger: '#dc2626',
      },
    });
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SwipeableConversationRow
          rowId="c_theme_1"
          title="Light Theme Waiting Conv"
          awaitingUser
          actions={[]}
          onPress={() => {}}
        />,
      );
    });
    assertThemePalette(tree.root, '#ffffff', '#404040');

    (useAppTheme as jest.Mock).mockReturnValue({
      isDark: true,
      colors: {
        textPrimary: '#f3f4f6',
        textMuted: '#9ca3af',
        placeholder: '#6b7280',
        surface: '#1c1c1e',
        surfaceMuted: '#2c2c2e',
        background: '#000000',
        border: '#2c2c2e',
        conversationListSeparator: '#1c1c1e',
        chatScreenBackground: '#000000',
        danger: '#ef4444',
      },
    });
    act(() => {
      tree.update(
        <SwipeableConversationRow
          rowId="c_theme_1"
          title="Dark Theme Waiting Conv"
          awaitingUser
          actions={[]}
          onPress={() => {}}
        />,
      );
    });
    assertThemePalette(tree.root, 'transparent', '#ffffff');
    act(() => tree.unmount());
  });

  it('ConversationRow prioritizes awaitingUser over running, bgRunning, and unread', () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <ConversationRow
          title="Waiting Conv"
          awaitingUser
          running
          bgRunning
          unread
          onPress={() => {}}
        />,
      );
    });
    expect(tree.root.findAllByType(InboxAwaitingUserIcon).length).toBe(1);
    expect(tree.root.findAllByProps({ accessibilityLabel: '生成中' }).length).toBe(0);
    expect(tree.root.findAllByProps({ accessibilityLabel: '新回复' }).length).toBe(0);
  });

  it('SwipeableConversationRow prioritizes awaitingUser over running/bgRunning/unread and falls back when cleared', () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SwipeableConversationRow
          rowId="c_swipe_1"
          title="Swipe Waiting Conv"
          awaitingUser
          running
          bgRunning
          unread
          actions={[]}
          onPress={() => {}}
        />,
      );
    });
    expect(tree.root.findAllByType(InboxAwaitingUserIcon).length).toBeGreaterThanOrEqual(1);
    expect(tree.root.findAllByType(InboxRunSpinner).length).toBe(0);
    expect(tree.root.findAllByProps({ accessibilityLabel: '新回复' }).length).toBe(0);

    // Clear awaitingUser -> falls back to running spinner
    act(() => {
      tree.update(
        <SwipeableConversationRow
          rowId="c_swipe_1"
          title="Swipe Waiting Conv"
          awaitingUser={false}
          running
          bgRunning
          unread
          actions={[]}
          onPress={() => {}}
        />,
      );
    });
    expect(tree.root.findAllByType(InboxAwaitingUserIcon).length).toBe(0);
    expect(tree.root.findAllByType(InboxRunSpinner).length).toBeGreaterThanOrEqual(1);
  });

  it('DrawerTargetStageView, useConversationListMenu, and PinnedConversationsSection propagate and render awaitingUser priority', async () => {
    const stableSession = {
      user_id: 'u_stage',
      access_token: 'tok',
      server_base_url: 'https://example.test',
    };
    (useSession as jest.Mock).mockReturnValue({ session: stableSession });
    mockListConversations.mockResolvedValue({
      conversations: [
        {
          id: 'c_wait_pin',
          title: 'Pinned Waiting Conv',
          updated_at: '2026-12-16T08:00:00Z',
          chat_v2_awaiting_user: true,
          chat_v2_running: true,
          chat_v2_unread: true,
        },
        {
          id: 'c_run_only',
          title: 'Running Conv',
          updated_at: '2026-12-16T07:00:00Z',
          chat_v2_awaiting_user: false,
          chat_v2_running: true,
        },
      ],
      hasMore: false,
    });
    mockReadPins.mockResolvedValue({
      conversation_ids: ['c_wait_pin'],
      collapsed_ids: [],
      seq: 1,
      initialized: true,
    });
    mockRunInboxStream.mockImplementation(
      (_sess: unknown, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    );

    let capturedPinnedItems: Array<ReturnType<ReturnType<typeof useConversationListMenu>['buildMenuItemData']>> = [];

    function StageAndPinnedProbe() {
      const pinnedCtrl = usePinnedConversationsController({
        sessionKey: 'u_stage',
        onReorder: () => {},
      });
      const swipeController = useConversationSwipeController();
      const menu = useConversationListMenu({
        onOpenConversation: () => {},
        formatTimeLabel: () => '08:00',
        swipeController,
      });
      capturedPinnedItems = menu.pinnedConversations.map((c) => menu.buildMenuItemData(c, 'pinned'));
      return (
        <>
          <View testID="stage-wrap">
            <DrawerTargetStageView target={{ kind: 'allConversations' }} />
          </View>
          <View testID="pinned-wrap">
            <PinnedConversationsSection
              items={capturedPinnedItems}
              controller={pinnedCtrl}
            />
          </View>
        </>
      );
    }

    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <ConversationProvider>
          <StageAndPinnedProbe />
        </ConversationProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // useConversationListMenu propagates awaitingUser into pinnedItems
    expect(capturedPinnedItems.length).toBe(1);
    expect(capturedPinnedItems[0].id).toBe('c_wait_pin');
    expect(capturedPinnedItems[0].awaitingUser).toBe(true);

    // Both DrawerTargetStageView and PinnedConversationsSection render InboxAwaitingUserIcon
    const stageRoot = tree.root.findByProps({ testID: 'stage-wrap' });
    expect(stageRoot.findAllByType(InboxAwaitingUserIcon).length).toBe(1);
    expect(stageRoot.findAllByType(InboxRunSpinner).length).toBe(1);

    const pinnedRoot = tree.root.findByProps({ testID: 'pinned-wrap' });
    expect(pinnedRoot.findAllByType(InboxAwaitingUserIcon).length).toBeGreaterThanOrEqual(1);
    expect(pinnedRoot.findAllByType(InboxRunSpinner).length).toBe(0);

    act(() => {
      tree.unmount();
    });
  });

  it('ConversationContext handles incomplete null snapshot, legacy snapshot, live SSE, open-does-not-clear, delete, account switch (u1->u2), and logout', async () => {
    const sessionU1 = {
      user_id: 'u1',
      access_token: 'tok1',
      server_base_url: 'https://example.test',
    };
    const sessionU2 = {
      user_id: 'u2',
      access_token: 'tok2',
      server_base_url: 'https://example.test',
    };
    let currentSession: typeof sessionU1 | null = sessionU1;
    (useSession as jest.Mock).mockImplementation(() => ({ session: currentSession }));

    let emitEvent: ((ev: Record<string, unknown>) => void) | null = null;
    mockRunInboxStream.mockImplementation(
      (_sess: unknown, signal: AbortSignal, onEvent: (ev: Record<string, unknown>) => void) => {
        emitEvent = onEvent;
        return new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    );

    let latestAwaiting: Record<string, boolean> = {};
    let setActive!: (id: string | null) => void;
    let removeConv!: (id: string) => void;

    function Probe() {
      latestAwaiting = useAwaitingUserConvMap();
      setActive = useSetActiveConversation();
      removeConv = useConversationActions().removeConversationOptimistic;
      return null;
    }

    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 列表初始加载合并 chat_v2_awaiting_user
    expect(latestAwaiting).toEqual({ c1: true });
    expect(emitEvent).toBeTruthy();

    // 打开会话不清除 awaiting_user
    act(() => {
      setActive('c1');
    });
    expect(latestAwaiting).toEqual({ c1: true });

    // P1-2: 不完整 inbox_snapshot（awaiting_user: null）绝不误清既有等待态
    act(() => {
      emitEvent!({ type: 'inbox_snapshot', running: null, awaiting_user: null, unread: {} });
    });
    expect(latestAwaiting).toEqual({ c1: true });

    // 兼容旧服务端：inbox_snapshot 缺 awaiting_user 字段也不误清
    act(() => {
      emitEvent!({ type: 'inbox_snapshot', running: { c2: true }, unread: {} });
    });
    expect(latestAwaiting).toEqual({ c1: true });

    // 完整 inbox_snapshot 替换
    act(() => {
      emitEvent!({ type: 'inbox_snapshot', awaiting_user: { c2: true } });
    });
    expect(latestAwaiting).toEqual({ c2: true });

    // 实时 conversation_awaiting_user 增/删
    act(() => {
      emitEvent!({ type: 'conversation_awaiting_user', conversation_id: 'c3', awaiting: true });
    });
    expect(latestAwaiting).toEqual({ c2: true, c3: true });

    act(() => {
      emitEvent!({ type: 'conversation_awaiting_user', conversation_id: 'c2', awaiting: false, reason: 'resolved' });
    });
    expect(latestAwaiting).toEqual({ c3: true });

    // 乐观删除清理 awaiting
    act(() => {
      removeConv('c3');
    });
    expect(latestAwaiting).toEqual({});

    // 直接切换账号（u1 -> u2，无登出间隔）：u1 的等待态必须立刻清零，绝不串到 u2
    act(() => {
      emitEvent!({ type: 'conversation_awaiting_user', conversation_id: 'c_u1_only', awaiting: true });
    });
    expect(latestAwaiting).toEqual({ c_u1_only: true });

    mockListConversations.mockResolvedValueOnce({
      conversations: [{ id: 'c_u2_only', title: 'U2 Conv', chat_v2_awaiting_user: true }],
      hasMore: false,
    });
    currentSession = sessionU2;
    await act(async () => {
      tree.update(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestAwaiting).toEqual({ c_u2_only: true });
    expect(latestAwaiting.c_u1_only).toBeUndefined();

    // 登出清空
    currentSession = null;
    await act(async () => {
      tree.update(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
      await Promise.resolve();
    });
    expect(latestAwaiting).toEqual({});
    act(() => {
      tree.unmount();
    });
  });
});
