import React from 'react';
import { Alert, AppState, BackHandler, Platform, View } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import {
  applyInboxUnreadToMobileState,
  clearManualUnreadHold,
  reconcileMobileHoldWithSnapshot,
  setManualUnreadHold,
} from '../src/utils/manualUnreadHold';
import {
  NormalConversationMenuRow,
  PinnedConversationMenuHost,
  PinnedConversationsSection,
  usePinnedConversationsController,
  type PinnedConversationItemData,
  type PinnedConversationsController,
} from '../src/components/PinnedConversationsSection';
import {
  ConversationSwipeProvider,
  useConversationSwipeController,
} from '../src/components/SwipeableConversationRow';
import { ThemeProvider } from '../src/context/ThemeContext';
import {
  ConversationProvider,
  useConversationActions,
  useManualUnreadHold,
  useSetActiveConversation,
  useUnreadConvMap,
} from '../src/context/ConversationContext';
import { useConversationListMenu } from '../src/hooks/useConversationListMenu';
import { buildNormalSwipeActions } from '../src/components/conversationMenuHelpers';

const mockGetConversation = jest.fn<Promise<any>, any[]>(async () => ({ id: 'c1', messages: [] }));
const mockSetConversationUnread = jest.fn<Promise<any>, any[]>(async (_s: any, id: string, unread: boolean) => ({
  ok: true,
  conversation_id: id,
  unread,
}));
const mockListConversations = jest.fn<Promise<any>, any[]>(async () => ({ conversations: [] as any[], hasMore: false }));
let activeInboxEmit: ((msg: Record<string, unknown>) => void) | null = null;
const mockRunInboxStream = jest.fn(
  (
    _session: any,
    signal: AbortSignal,
    onEvent: (msg: Record<string, unknown>) => void,
    _onActivity?: () => void,
  ) =>
    new Promise<void>((resolve) => {
      activeInboxEmit = onEvent;
      signal.addEventListener(
        'abort',
        () => {
          if (activeInboxEmit === onEvent) activeInboxEmit = null;
          resolve();
        },
        { once: true },
      );
    }),
);

const mockSession = {
  user_id: 'u-manual-unread',
  server_base_url: 'https://x/',
  access_token: 'tok',
};
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));
jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));
jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({
    projects: [],
    isLoadingProjects: false,
    projectsEverLoaded: true,
    projectsError: null,
    loadProjects: jest.fn(async () => {}),
  }),
}));
jest.mock('../src/utils/clientInstanceId', () => ({
  getOrCreateClientInstanceId: async () => 'manual-unread-test-instance',
}));
jest.mock('../src/api', () => ({
  CONV_LIST_PAGE_SIZE: 20,
  fetchConversationIndex: async () => [],
  fetchConversationsByIds: async () => [],
  listConversations: (...args: any[]) => (mockListConversations as any)(...args),
  getConversation: (...args: any[]) => (mockGetConversation as any)(...args),
  setConversationUnread: (...args: any[]) => (mockSetConversationUnread as any)(...args),
  deleteConversation: async () => {},
  updateConversationTitle: async () => {},
  updateConversationMeta: async () => {},
  runInboxStream: (...args: any[]) => (mockRunInboxStream as any)(...args),
  conversationPins: {
    fetch: async () => ({
      conversation_ids: [],
      collapsed_ids: [],
      seq: 0,
      initialized: true,
    }),
    mutate: async () => ({
      conversation_ids: [],
      collapsed_ids: [],
      seq: 1,
      initialized: true,
    }),
  },
  fetchConversationArchives: async () => ({
    conversation_ids: [],
    seq: 0,
    initialized: true,
  }),
  mutateConversationArchives: async () => ({
    conversation_ids: [],
    seq: 1,
    initialized: true,
  }),
  getConversationRef: async () => ({}),
}));

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-linear-gradient', () => 'LinearGradient');
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('../src/components/InboxListIndicators', () => ({
  InboxRunSpinner: 'InboxRunSpinner',
  InboxBgTaskIcon: 'InboxBgTaskIcon',
  InboxUnreadCheck: 'InboxUnreadCheck',
}));
jest.mock('../src/components/BouncyGlassCard', () => {
  const ReactLocal = require('react');
  const { View: RNView } = require('react-native');
  return {
    BouncyGlassCard: ({ children, style, ...rest }: any) =>
      ReactLocal.createElement(RNView, { style, ...rest }, children),
    AnimatedBouncyGlassCard: RNView,
  };
});
jest.mock('react-native-gesture-handler', () => {
  const ReactLib = require('react');
  const makeHandler = () => {
    const chain: Record<string, any> = {};
    for (const m of [
      'enabled',
      'activeOffsetX',
      'failOffsetY',
      'activateAfterLongPress',
      'minDistance',
      'maxDistance',
      'onBegin',
      'onStart',
      'onUpdate',
      'onEnd',
      'onFinalize',
    ]) {
      chain[m] = () => chain;
    }
    return chain;
  };
  return {
    Gesture: {
      Pan: makeHandler,
      Tap: makeHandler,
      Race: (..._items: any[]) => makeHandler(),
    },
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLib.createElement(ReactLib.Fragment, null, children),
  };
});
jest.mock('react-native-reanimated', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  return {
    __esModule: true,
    default: { View: RnView },
    Easing: {
      out: (fn: (t: number) => number) => fn,
      quad: (t: number) => t * t,
      cubic: (t: number) => t * t * t,
    },
    Extrapolation: { CLAMP: 'clamp' },
    cancelAnimation: jest.fn(),
    interpolate: (v: number) => v,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (v: unknown) => {
      const ref = ReactLib.useRef(null);
      if (ref.current === null) ref.current = { value: v };
      return ref.current;
    },
    withSpring: (v: unknown, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      cb?.(true);
      return v;
    },
    withTiming: (v: unknown, _cfg?: unknown, cb?: (finished?: boolean) => void) => {
      cb?.(true);
      return v;
    },
  };
});

describe('Mobile manual unread hold & concurrency rules', () => {
  test('cross-device manual unread keeps unread on active conversation and sets hold', () => {
    const res = applyInboxUnreadToMobileState({
      unreadMap: {},
      holdMap: {},
      conversationId: 'c1',
      unread: true,
      reason: 'manual',
      activeConversationId: 'c1',
    });
    expect(res.unreadMap).toEqual({ c1: true });
    expect(res.holdMap).toEqual({ c1: true });
  });

  test('non-manual run completion still suppresses unread on active conversation unless held', () => {
    const normal = applyInboxUnreadToMobileState({
      unreadMap: {},
      holdMap: {},
      conversationId: 'c1',
      unread: true,
      activeConversationId: 'c1',
    });
    expect(normal.unreadMap).toEqual({});
    expect(normal.holdMap).toEqual({});

    const whileHeld = applyInboxUnreadToMobileState({
      unreadMap: { c1: true },
      holdMap: { c1: true },
      conversationId: 'c1',
      unread: true,
      activeConversationId: 'c1',
    });
    expect(whileHeld.unreadMap).toEqual({ c1: true });
    expect(whileHeld.holdMap).toEqual({ c1: true });
  });

  test('unread=false and inbox_snapshot clear hold cleanly', () => {
    const hold = setManualUnreadHold({}, 'c1');
    const cleared = applyInboxUnreadToMobileState({
      unreadMap: { c1: true },
      holdMap: hold,
      conversationId: 'c1',
      unread: false,
      activeConversationId: 'c1',
    });
    expect(cleared.unreadMap).toEqual({});
    expect(cleared.holdMap).toEqual({});

    expect(reconcileMobileHoldWithSnapshot(hold, { c1: true })).toEqual({ c1: true });
    expect(reconcileMobileHoldWithSnapshot(hold, {})).toEqual({});
    expect(clearManualUnreadHold(hold, 'c1')).toEqual({});
  });
});

describe('Mobile long-press conversation menu exposes 标为未读', () => {
  const origOS = Platform.OS;
  const origVer = Platform.Version;

  afterEach(() => {
    (Platform as any).OS = origOS;
    (Platform as any).Version = origVer;
    jest.restoreAllMocks();
  });

  function renderLongPressRow(onMarkUnread?: () => void) {
    jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() } as any);
    jest.spyOn(View.prototype as any, 'measureInWindow').mockImplementation(function (
      this: any,
      ...args: unknown[]
    ) {
      const cb = args[0] as (x: number, y: number, w: number, h: number) => void;
      const tid = this?.props?.testID;
      if (typeof tid === 'string' && tid.includes('row-')) {
        cb(0, 220, 390, 62);
      } else {
        cb(0, 0, 390, 844);
      }
    });

    const item: PinnedConversationItemData = {
      id: 'n1',
      title: '测试对话',
      timeLabel: '刚刚',
      source: 'normal',
      pinState: 'unpinned',
      onPress: jest.fn(),
      onPin: jest.fn(),
      onUnpin: jest.fn(),
      onRename: jest.fn(),
      onMarkUnread,
      onCopyRef: jest.fn(),
      onShowInfo: jest.fn(),
      onRequestDelete: jest.fn(),
      actions: buildNormalSwipeActions({
        unread: false,
        onToggleUnread: () => onMarkUnread?.(),
        onArchiveUnavailable: jest.fn(),
      }),
    };

    let ctrl!: PinnedConversationsController;
    function Harness() {
      const swipe = useConversationSwipeController();
      ctrl = usePinnedConversationsController({
        sessionKey: 'u-manual-unread',
        onReorder: jest.fn(),
        swipeController: swipe,
      });
      return (
        <ThemeProvider>
          <ConversationSwipeProvider controller={swipe}>
            <PinnedConversationsSection items={[]} controller={ctrl} swipeController={swipe} />
            <NormalConversationMenuRow
              rowId="conv:n1"
              testID="conv-row-n1"
              item={item}
              controller={ctrl}
              swipeController={swipe}
            />
            <PinnedConversationMenuHost controller={ctrl} />
          </ConversationSwipeProvider>
        </ThemeProvider>
      );
    }

    return { Harness };
  }

  test('renders 标为未读 when onMarkUnread is provided and invokes it on press', async () => {
    const onMarkUnread = jest.fn();
    const { Harness } = renderLongPressRow(onMarkUnread);
    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    const rowPressable = tree.root.find(
      (n) => typeof n.props.onLongPress === 'function' && Array.isArray(n.props.accessibilityActions),
    );
    await act(async () => {
      rowPressable.props.onLongPress();
    });

    const markUnreadBtn = tree.root.findByProps({ testID: 'pin-menu-action-mark-unread' });
    expect(markUnreadBtn).toBeTruthy();
    await act(async () => {
      markUnreadBtn.props.onPress();
    });
    expect(onMarkUnread).toHaveBeenCalledTimes(1);

    await act(async () => {
      tree.unmount();
    });
  });

  test('hides 标为未读 when onMarkUnread is absent (already unread or running)', async () => {
    const { Harness } = renderLongPressRow(undefined);
    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(<Harness />);
    });

    const rowPressable = tree.root.find(
      (n) => typeof n.props.onLongPress === 'function' && Array.isArray(n.props.accessibilityActions),
    );
    await act(async () => {
      rowPressable.props.onLongPress();
    });

    const matches = tree.root.findAllByProps({ testID: 'pin-menu-action-mark-unread' });
    expect(matches).toHaveLength(0);

    await act(async () => {
      tree.unmount();
    });
  });
});

describe('ConversationProvider manual unread integration', () => {
  beforeEach(() => {
    (AppState as any).currentState = 'active';
    mockGetConversation.mockReset();
    mockGetConversation.mockImplementation(async () => ({ id: 'c1', messages: [] }));
    mockSetConversationUnread.mockReset();
    mockSetConversationUnread.mockImplementation(async (_s: any, id: string, unread: boolean) => ({
      ok: true,
      conversation_id: id,
      unread,
    }));
    mockListConversations.mockReset();
    mockListConversations.mockImplementation(async () => ({ conversations: [], hasMore: false }));
    mockRunInboxStream.mockClear();
    activeInboxEmit = null;
  });

  test('markConversationUnread on active conversation keeps unread, skips blur clear, and releases hold', async () => {
    let actions!: ReturnType<typeof useConversationActions>;
    let unreadMap!: ReturnType<typeof useUnreadConvMap>;
    let hold!: ReturnType<typeof useManualUnreadHold>;
    let setActive!: ReturnType<typeof useSetActiveConversation>;

    function Probe() {
      actions = useConversationActions();
      unreadMap = useUnreadConvMap();
      hold = useManualUnreadHold();
      setActive = useSetActiveConversation();
      return null;
    }

    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
    });

    await act(async () => {
      setActive('c1');
    });

    await act(async () => {
      await actions.markConversationUnread('c1');
    });

    expect(mockSetConversationUnread).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'u-manual-unread' }),
      'c1',
      true,
    );
    expect(unreadMap.c1).toBe(true);
    expect(hold.isManualUnreadHeld('c1')).toBe(true);
    expect(mockGetConversation).not.toHaveBeenCalled();

    // Blur consumes the hold and skips getConversation; subsequent blur after re-enter runs normally
    await act(async () => {
      hold.clearConversationOnBlur('c1');
    });
    expect(hold.isManualUnreadHeld('c1')).toBe(false);
    expect(mockGetConversation).not.toHaveBeenCalled();

    await act(async () => {
      tree.unmount();
    });
  });

  test('SSE reconnect inbox_snapshot preserves cross-device manual_unread on active conv but clears auto unread', async () => {
    let unreadMap!: ReturnType<typeof useUnreadConvMap>;
    let hold!: ReturnType<typeof useManualUnreadHold>;
    let setActive!: ReturnType<typeof useSetActiveConversation>;

    function Probe() {
      unreadMap = useUnreadConvMap();
      hold = useManualUnreadHold();
      setActive = useSetActiveConversation();
      return null;
    }

    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
    });

    await act(async () => {
      setActive('c1');
    });

    expect(activeInboxEmit).toBeTruthy();

    // Reconnect snapshot with manual_unread: c1 must stay unread and become held
    await act(async () => {
      activeInboxEmit?.({
        type: 'inbox_snapshot',
        running: {},
        unread: { c1: true, c2: true },
        manual_unread: { c1: true },
        tasks: {},
      });
    });
    expect(unreadMap.c1).toBe(true);
    expect(unreadMap.c2).toBe(true);
    expect(hold.isManualUnreadHeld('c1')).toBe(true);

    // Reconnect snapshot with auto unread only (not manual) on active c1 -> active guard clears c1
    await act(async () => {
      hold.consumeManualUnreadHold('c1');
      activeInboxEmit?.({
        type: 'inbox_snapshot',
        running: {},
        unread: { c1: true, c2: true },
        manual_unread: {},
        tasks: {},
      });
    });
    expect(unreadMap.c1).toBeUndefined();
    expect(unreadMap.c2).toBe(true);
    expect(hold.isManualUnreadHeld('c1')).toBe(false);

    await act(async () => {
      tree.unmount();
    });
  });

  test('foreground listConversations catchup with chat_v2_unread_manual protects active conversation', async () => {
    let actions!: ReturnType<typeof useConversationActions>;
    let unreadMap!: ReturnType<typeof useUnreadConvMap>;
    let hold!: ReturnType<typeof useManualUnreadHold>;
    let setActive!: ReturnType<typeof useSetActiveConversation>;

    mockListConversations.mockResolvedValue({
      conversations: [
        {
          id: 'c1',
          title: 'Active Manual',
          updated_at: '2026-12-07T00:00:00Z',
          chat_v2_unread: true,
          chat_v2_unread_manual: true,
        },
      ],
      hasMore: false,
    });

    function Probe() {
      actions = useConversationActions();
      unreadMap = useUnreadConvMap();
      hold = useManualUnreadHold();
      setActive = useSetActiveConversation();
      return null;
    }

    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
    });

    await act(async () => {
      setActive('c1');
    });
    await act(async () => {
      await actions.refreshConversations();
    });

    expect(unreadMap.c1).toBe(true);
    expect(hold.isManualUnreadHeld('c1')).toBe(true);

    await act(async () => {
      tree.unmount();
    });
  });

  test('blur clear vs immediate markConversationUnread race aborts blur GET and sequences POST after it', async () => {
    let actions!: ReturnType<typeof useConversationActions>;
    let unreadMap!: ReturnType<typeof useUnreadConvMap>;
    let hold!: ReturnType<typeof useManualUnreadHold>;

    const order: string[] = [];
    let blurSignal: AbortSignal | undefined;
    let resolveBlur!: () => void;

    mockGetConversation.mockImplementation((_s: any, _id: string, _lim?: number, _mr?: boolean, sig?: AbortSignal) => {
      blurSignal = sig;
      order.push('blur_start');
      return new Promise((resolve) => {
        resolveBlur = () => {
          order.push('blur_settled');
          resolve({ id: 'c1', messages: [] });
        };
      });
    });

    mockSetConversationUnread.mockImplementation(async (_s: any, id: string, unread: boolean) => {
      order.push('manual_unread_post');
      return { ok: true, conversation_id: id, unread };
    });

    function Probe() {
      actions = useConversationActions();
      unreadMap = useUnreadConvMap();
      hold = useManualUnreadHold();
      return null;
    }

    let tree!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = ReactTestRenderer.create(
        <ConversationProvider>
          <Probe />
        </ConversationProvider>,
      );
    });

    // User leaves ChatScreen -> blur GET starts in-flight
    await act(async () => {
      hold.clearConversationOnBlur('c1');
    });
    expect(order).toEqual(['blur_start']);
    expect(blurSignal?.aborted).toBe(false);

    // User immediately long-presses c1 in list and taps 标为未读
    let markPromise!: Promise<void>;
    await act(async () => {
      markPromise = actions.markConversationUnread('c1');
    });

    // Blur AbortController must be aborted immediately, and POST must wait for blur to settle
    expect(blurSignal?.aborted).toBe(true);
    expect(order).toEqual(['blur_start']);

    await act(async () => {
      resolveBlur();
      await markPromise;
    });

    expect(order).toEqual(['blur_start', 'blur_settled', 'manual_unread_post']);
    expect(unreadMap.c1).toBe(true);

    await act(async () => {
      tree.unmount();
    });
  });

  test.each(['pinned', 'normal'] as const)(
    '%s swipe updates immediately, rolls back failures, and follows inbox updates',
    async (source) => {
      let menu!: ReturnType<typeof useConversationListMenu>;
      let unreadMap!: ReturnType<typeof useUnreadConvMap>;

      function Host() {
        const swipe = useConversationSwipeController();
        return (
          <ConversationSwipeProvider controller={swipe}>
            <Probe swipe={swipe} />
          </ConversationSwipeProvider>
        );
      }

      function Probe({ swipe }: { swipe: ReturnType<typeof useConversationSwipeController> }) {
        unreadMap = useUnreadConvMap();
        menu = useConversationListMenu({
          swipeController: swipe,
          onOpenConversation: jest.fn(),
          formatTimeLabel: () => '刚刚',
        });
        return null;
      }

      let tree!: ReactTestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = ReactTestRenderer.create(
          <ConversationProvider>
            <Host />
          </ConversationProvider>,
        );
      });

      const convReadIdle = { id: 'c_menu_1', title: 'Idle Conv', updated_at: '2026-12-07T00:00:00Z' };
      const convRunning = { id: 'c_menu_run', title: 'Running Conv', updated_at: '2026-12-07T00:00:00Z' };

      // Emit running state for c_menu_run
      await act(async () => {
        activeInboxEmit?.({ type: 'conversation_run', conversation_id: 'c_menu_run', running: true });
      });

      const current = () => menu.buildMenuItemData(convReadIdle, source);
      const readItem = current();
      const runningItem = menu.buildMenuItemData(convRunning, source);
      expect(readItem.onMarkUnread).toEqual(expect.any(Function));
      expect(runningItem.onMarkUnread).toBeUndefined();
      expect(runningItem.actions[0].label).toBe('标为未读');
      expect(readItem.actions.map((action) => action.label)).toEqual([
        '标为未读',
        source === 'pinned' ? '折叠' : '归档',
      ]);

      await act(async () => readItem.actions[0].onPress());
      expect(mockSetConversationUnread).toHaveBeenLastCalledWith(
        expect.objectContaining({ user_id: 'u-manual-unread' }), convReadIdle.id, true,
      );
      expect(unreadMap[convReadIdle.id]).toBe(true);
      expect(current().onMarkUnread).toBeUndefined();
      expect(current().actions[0].label).toBe('标为已读');

      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      let rejectMarkRead!: (error: Error) => void;
      mockSetConversationUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectMarkRead = reject;
      }));
      await act(async () => current().actions[0].onPress());
      expect(mockSetConversationUnread).toHaveBeenLastCalledWith(
        expect.objectContaining({ user_id: 'u-manual-unread' }), convReadIdle.id, false,
      );
      expect(unreadMap[convReadIdle.id]).toBeUndefined();
      expect(current().actions[0].label).toBe('标为未读');
      await act(async () => rejectMarkRead(new Error('连接失败')));
      expect(alert).toHaveBeenCalledWith('标为已读失败', '连接失败');
      expect(unreadMap[convReadIdle.id]).toBe(true);

      await act(async () => current().actions[0].onPress());
      expect(unreadMap[convReadIdle.id]).toBeUndefined();
      mockSetConversationUnread.mockRejectedValueOnce(new Error('连接失败'));
      await act(async () => current().actions[0].onPress());
      expect(alert).toHaveBeenCalledWith('标为未读失败', '连接失败');
      expect(unreadMap[convReadIdle.id]).toBeUndefined();
      alert.mockRestore();

      await act(async () => {
        activeInboxEmit?.({
          type: 'conversation_unread', conversation_id: convReadIdle.id, unread: true, reason: 'manual',
        });
      });
      expect(current().actions[0].label).toBe('标为已读');
      await act(async () => {
        activeInboxEmit?.({
          type: 'conversation_unread', conversation_id: convReadIdle.id, unread: false, reason: 'manual',
        });
      });
      expect(current().actions[0].label).toBe('标为未读');

      await act(async () => {
        tree.unmount();
      });
    },
  );
});
