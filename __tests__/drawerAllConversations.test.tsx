import React from 'react';
import { FlatList, Text, TextInput, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { DrawerContent } from '../src/screens/shell/DrawerContent';
import { AllConversationsScreen } from '../src/screens/AllConversationsScreen';
import { DrawerProvider, type DrawerHandle } from '../src/screens/shell/DrawerContext';
import type { DrawerActive } from '../src/navigation/types';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
  useFocusEffect: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 44, bottom: 34 }),
}));
jest.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: (props: Record<string, unknown>) =>
    require('react').createElement(require('react-native').View, props),
}));
jest.mock('react-native-gesture-handler', () => {
  const makeChain = () => {
    const chain: any = new Proxy(
      {},
      {
        get: () => () => chain,
      },
    );
    return chain;
  };
  return {
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    Gesture: {
      Pan: makeChain,
      Manual: makeChain,
    },
  };
});
jest.mock('react-native-reanimated', () => {
  const animation = { duration: () => animation, reduceMotion: () => animation };
  return {
    __esModule: true,
    default: { View: require('react-native').View, FlatList: require('react-native').FlatList },
    FadeIn: animation,
    FadeOut: animation,
    cancelAnimation: jest.fn(),
    useReducedMotion: () => false,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: unknown) => fn,
  };
});
jest.mock('react-native-haptic-feedback', () => ({ trigger: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('@react-native-menu/menu', () => ({ MenuView: require('react-native').View }));

let mockIsDark = false;
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => {
    const { lightColors, darkColors } = require('../src/theme/appColors');
    return { colors: mockIsDark ? darkColors : lightColors, isDark: mockIsDark };
  },
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'Asia/Shanghai' }),
}));

let mockSession: { user_id: string; server_base_url: string; access_token: string } = {
  user_id: 'user-a',
  server_base_url: 'https://example.test/',
  access_token: 'tok-a',
};
jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession, serverBaseUrl: mockSession.server_base_url }),
}));

jest.mock('../src/api', () => ({
  getCurrentUserInfo: jest.fn(() => Promise.resolve(null)),
}));
jest.mock('../src/context/TaskContext', () => ({
  useTask: () => ({
    projects: [{ id: 'p1', name: '项目A' }],
    loadProjects: jest.fn(() => Promise.resolve()),
  }),
}));

const mockConversations = [
  { id: 'c1', title: '加密标题·架构复盘', updated_at: '2026-12-06T12:00:00Z' },
  { id: 'c2', title: '日常规划', updated_at: '2026-12-06T11:00:00Z' },
];
const mockUnreadMap: Record<string, boolean> = { c1: true };
const mockEnsureFresh = jest.fn();
const mockRefreshConversations = jest.fn(() => Promise.resolve());
const mockLoadMoreConvs = jest.fn();

jest.mock('../src/context/ConversationContext', () => {
  const archivedIds = new Set<string>();
  return {
    useConversations: () => mockConversations,
    useSearchIndex: () => ({
      rows: mockConversations,
      ensureFresh: mockEnsureFresh,
      progress: null,
      dirty: false,
      error: null,
    }),
    useConversationArchiveState: () => ({ archivedIds, archiveSupported: true }),
    useConversationPaging: () => ({ hasMore: false, loadMore: mockLoadMoreConvs }),
    useUnreadConvMap: () => mockUnreadMap,
    useConversationsStatus: () => ({ pending: false }),
    useConversationActions: () => ({ refreshConversations: mockRefreshConversations }),
    useRowTapGuard: () => ({ setMenuOpen: jest.fn() }),
  };
});

const mockOnOpenConversation = jest.fn();
jest.mock('../src/hooks/useConversationListMenu', () => ({
  useConversationListMenu: (opts: { onOpenConversation: (c: any) => void }) => {
    mockOnOpenConversation.mockImplementation(opts.onOpenConversation);
    return {
      reorderPinnedConversation: jest.fn(),
      onMenuItemOpen: jest.fn(),
      buildMenuItemData: (c: any) => ({ id: c.id, title: c.title, raw: c }),
      resolveMenuItem: jest.fn(),
      deleteConvTarget: null,
      closeDeleteConvModal: jest.fn(),
      confirmDeleteConversation: jest.fn(),
      renameTarget: null,
      renameSubmitting: false,
      renameError: null,
      closeRenameConvModal: jest.fn(),
      confirmRenameConversation: jest.fn(),
    };
  },
}));
jest.mock('../src/components/SwipeableConversationRow', () => {
  const controller = { closeOpenRow: jest.fn(), handleOutsideTouchStart: jest.fn() };
  return {
    ConversationSwipeProvider: ({ children }: { children: React.ReactNode }) => children,
    useConversationSwipeController: () => controller,
  };
});
jest.mock('../src/components/PinnedConversationsSection', () => {
  const ReactLib = require('react');
  const { TouchableOpacity: TO, Text: RNText } = require('react-native');
  const controller = { dismissMenu: jest.fn() };
  return {
    PinnedConversationMenuHost: () => null,
    NormalConversationMenuRow: ({ item, testID }: { item: { id: string; title: string; raw: any }; testID?: string }) =>
      ReactLib.createElement(
        TO,
        { testID, onPress: () => mockOnOpenConversation(item.raw) },
        ReactLib.createElement(RNText, null, item.title),
      ),
    usePinnedConversationsController: () => controller,
  };
});
jest.mock('../src/components/ArchivedConversationsModal', () => {
  const ReactLib = require('react');
  const { TouchableOpacity: TO, Text: RNText } = require('react-native');
  return {
    ArchivedConversationsModal: ({ onOpen, onClose }: { onOpen: (row: any) => void; onClose: () => void }) =>
      ReactLib.createElement(
        require('react-native').View,
        { testID: 'archived-modal' },
        ReactLib.createElement(
          TO,
          { testID: 'archived-row', onPress: () => onOpen({ id: 'arch-1', title: '已归档会话' }) },
          ReactLib.createElement(RNText, null, '已归档会话'),
        ),
        ReactLib.createElement(TO, { testID: 'archived-close', onPress: onClose }),
      ),
  };
});
jest.mock('../src/components/ConversationDeleteModal', () => ({ ConversationDeleteModal: () => null }));
jest.mock('../src/components/ConversationRenameModal', () => ({ ConversationRenameModal: () => null }));
jest.mock('../src/components/BlurHeaderBackground', () => ({
  BlurHeaderBackground: () => null,
  BlurFooterBackground: () => null,
}));
jest.mock('../src/components/PullToRefreshRing', () => ({ PullToRefreshRing: () => null }));
jest.mock('../src/components/Skeleton', () => ({
  ConversationListSkeleton: () => null,
  DrawerProjectsSkeleton: () => null,
}));
jest.mock('../src/components/BouncyGlassCard', () => ({ BouncyGlassCard: require('react-native').View }));
jest.mock('../src/components/AnimatedCircleButton', () => ({ IS_IOS_LIQUID_GLASS: true }));
jest.mock('../src/components/Fab', () => ({
  Fab: (props: Record<string, unknown>) => require('react').createElement(require('react-native').TouchableOpacity, props),
}));
jest.mock('../src/screens/shell/HamburgerButton', () => ({
  HamburgerButton: () => require('react').createElement(require('react-native').View, { testID: 'hamburger-btn' }),
}));

beforeEach(() => {
  mockIsDark = false;
  mockNavigate.mockClear();
  mockEnsureFresh.mockClear();
  mockSession = { user_id: 'user-a', server_base_url: 'https://example.test/', access_token: 'tok-a' };
});

test('DrawerContent replaces Recents list with OTHERS section and single 全部会话 entry', async () => {
  const setActive = jest.fn();
  const makeDrawer = (active: DrawerActive): DrawerHandle => ({
    open: jest.fn(),
    close: jest.fn(),
    toggle: jest.fn(),
    active,
    setActive,
    presentProfileSheet: jest.fn(),
  });

  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(
      <DrawerProvider value={makeDrawer({ kind: 'today' })}>
        <DrawerContent />
      </DrawerProvider>,
    );
  });

  const allTexts = tree.root.findAllByType(Text).map((n) => String(n.props.children));
  expect(allTexts).toContain('OTHERS');
  expect(allTexts).toContain('全部会话');
  expect(allTexts).not.toContain('Recents');
  expect(allTexts).not.toContain('RECENT');
  // Individual recent conversations are NOT rendered as drawer entries.
  expect(allTexts).not.toContain('加密标题·架构复盘');
  expect(allTexts).not.toContain('日常规划');

  const entry = tree.root
    .findAll((node) => node.props.accessibilityRole === 'button' && typeof node.props.onPress === 'function')
    .find((node) => node.props.accessibilityLabel === '全部会话');
  expect(entry).toBeDefined();
  expect(entry!.props.accessibilityRole).toBe('button');
  expect(entry!.props.accessibilityState).toEqual({ selected: false });
  act(() => entry!.props.onPress());
  expect(setActive).toHaveBeenCalledWith({ kind: 'allConversations' });

  act(() => tree.unmount());
});

test.each([false, true])('AllConversationsScreen supports full list, unread filter, archive modal, search, navigation, and account reset (isDark=%s)', async (dark) => {
  mockIsDark = dark;
  let tree!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<AllConversationsScreen />);
  });

  const flatList = () => tree.root.findByType(FlatList);
  const input = () => tree.root.findByType(TextInput);
  const allTexts = () => tree.root.findAllByType(Text).map((n) => {
    const c = n.props.children;
    return Array.isArray(c) ? c.join('') : String(c ?? '');
  });

  // Initial full list with header, hamburger, and encrypted title row.
  expect(allTexts()).toContain('全部会话');
  expect(tree.root.findByProps({ testID: 'hamburger-btn' })).toBeDefined();
  expect(flatList().props.data).toHaveLength(2);
  expect(allTexts()).toContain('加密标题·架构复盘');

  // Clicking a conversation pushes Chat so back returns naturally to AllConversationsScreen.
  const rowC1 = tree.root.findAllByType(TouchableOpacity).find((n) => n.props.testID === 'all-conv-row-c1');
  expect(rowC1).toBeDefined();
  act(() => rowC1!.props.onPress());
  expect(mockNavigate).toHaveBeenCalledWith('Chat', {
    conversationId: 'c1',
    conversationTitle: '加密标题·架构复盘',
  });

  // Unread filter narrows list to unread conversations and swaps to clear button.
  const filterMenu = tree.root.findByProps({ testID: 'all-conv-filter-menu-button' });
  act(() => filterMenu.props.onPressAction({ nativeEvent: { event: 'unread' } }));
  expect(flatList().props.data).toHaveLength(1);
  expect(flatList().props.data[0].id).toBe('c1');

  // Clear unread filter restores full list.
  act(() => tree.root.findByProps({ testID: 'all-conv-filter-clear-button' }).props.onPress());
  expect(flatList().props.data).toHaveLength(2);

  // Archive menu item opens ArchivedConversationsModal and opening an archived row navigates to Chat.
  const filterMenu2 = tree.root.findByProps({ testID: 'all-conv-filter-menu-button' });
  act(() => filterMenu2.props.onPressAction({ nativeEvent: { event: 'archived' } }));
  expect(tree.root.findByProps({ testID: 'archived-modal' })).toBeDefined();
  act(() => tree.root.findByProps({ testID: 'archived-row' }).props.onPress());
  expect(mockNavigate).toHaveBeenCalledWith('Chat', {
    conversationId: 'arch-1',
    conversationTitle: '已归档会话',
  });
  expect(tree.root.findAllByProps({ testID: 'archived-modal' })).toHaveLength(0);

  // Search filters indexed conversations (including encrypted titles), hides filter menu, and shows count.
  act(() => input().props.onChangeText('架构'));
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(flatList().props.data).toHaveLength(1);
  expect(allTexts()).toContain('搜索对话');
  expect(allTexts()).toContain('1 个结果');
  expect(tree.root.findAllByProps({ testID: 'all-conv-filter-menu-button' })).toHaveLength(0);

  // No-match search shows empty state.
  act(() => input().props.onChangeText('无匹配关键词'));
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(flatList().props.data).toHaveLength(0);
  expect(allTexts()).toContain('没有匹配的对话');

  // Account switch clears search query cleanly.
  mockSession = { user_id: 'user-b', server_base_url: 'https://example.test/', access_token: 'tok-b' };
  await act(async () => {
    tree.update(<AllConversationsScreen />);
  });
  expect(input().props.value).toBe('');
  expect(flatList().props.data).toHaveLength(2);

  act(() => tree.unmount());
});
