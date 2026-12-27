jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({
    isDark: false,
    colors: {
      surface: '#fff',
      surfaceMuted: '#f3f3f5',
      borderMuted: '#e2e2e6',
      borderD4: '#d4d4d8',
      textHeader: '#111',
      textPrimary: '#111',
      textSecondary: '#444',
      textMuted: '#666',
    },
  }),
}));

const mockSession = {
  user_id: 'u_mob_vis',
  server_base_url: 'https://flops.example.test/',
  access_token: 'tok_vis',
};

jest.mock('../src/context/SessionContext', () => ({
  useSession: () => ({ session: mockSession }),
}));

jest.mock('../src/context/ConversationContext', () => ({
  useConversations: () => [
    { id: 'conv_cur_1', title: '当前对话', locked_reason: null },
    { id: 'conv_b_secret', title: '加密项目规划', locked_reason: null },
    { id: 'conv_c_plain', title: '产品周会', locked_reason: null },
  ],
  usePinnedConversations: () => ({ allPinnedConversations: [] }),
}));

const mockList = jest.fn();
const mockRevoke = jest.fn();
const mockGrant = jest.fn();

jest.mock('../src/api', () => ({
  listConversationDraftVisibility: (...args: unknown[]) => mockList(...args),
  revokeConversationDraftVisibility: (...args: unknown[]) => mockRevoke(...args),
  grantConversationDraftVisibility: (...args: unknown[]) => mockGrant(...args),
}));

import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { ConversationDraftVisibilityModal } from '../src/components/ConversationDraftVisibilityModal';

function collectText(tree: Renderer.ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join('') : String(n.props.children ?? '')))
    .join('\n');
}

describe('ConversationDraftVisibilityModal real interaction flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('loads grants, hides raw IDs, revokes independently on tap, and allows re-adding', async () => {
    let serverGrants = [
      {
        conversation_id: 'conv_b_secret',
        title: null,
        encrypted: true,
        source: 'explicit',
      },
    ];
    mockList.mockImplementation(async () => [...serverGrants]);
    mockRevoke.mockImplementation(async (_s, _cid, tid) => {
      serverGrants = serverGrants.filter((g) => g.conversation_id !== tid);
      return { ok: true, revoked: true, conversation_access_retained: true };
    });
    mockGrant.mockImplementation(async (_s, _cid, tid) => {
      serverGrants.push({
        conversation_id: String(tid),
        title: null,
        encrypted: false,
        source: 'explicit',
      });
    });

    let tree!: Renderer.ReactTestRenderer;
    await act(async () => {
      tree = Renderer.create(
        <ConversationDraftVisibilityModal
          visible
          conversationId="conv_cur_1"
          onClose={jest.fn()}
        />,
      );
    });

    expect(mockList).toHaveBeenCalledWith(mockSession, 'conv_cur_1');
    const initialText = collectText(tree);
    expect(initialText).toContain('加密项目规划');
    expect(initialText).not.toContain('conv_b_secret');
    expect(initialText).toContain('移除不会撤销对话内容访问授权');

    // Tap 「移除」 on 加密项目规划
    const revokeBtn = tree.root.findAllByType(TouchableOpacity).find(
      (b) => b.props.accessibilityLabel === '移除 加密项目规划 的草稿区可见授权',
    );
    expect(revokeBtn).toBeDefined();
    await act(async () => {
      await revokeBtn!.props.onPress();
    });

    expect(mockRevoke).toHaveBeenCalledWith(mockSession, 'conv_cur_1', 'conv_b_secret');
    const afterRevokeText = collectText(tree);
    expect(afterRevokeText).toContain('无（仅显示本对话自有草稿区）');

    // Expand 「添加其他对话草稿区可见性」 and add 「产品周会」
    const toggleAddBtn = tree.root.findAllByType(TouchableOpacity).find((b) =>
      b.findAllByType(Text).some((t) => String(t.props.children).includes('添加其他对话草稿区可见性')),
    );
    expect(toggleAddBtn).toBeDefined();
    await act(async () => {
      toggleAddBtn!.props.onPress();
    });

    const addBtn = tree.root.findAllByType(TouchableOpacity).find(
      (b) => b.props.accessibilityLabel === '添加 产品周会 的草稿区可见授权',
    );
    expect(addBtn).toBeDefined();
    await act(async () => {
      await addBtn!.props.onPress();
    });

    expect(mockGrant).toHaveBeenCalledWith(mockSession, 'conv_cur_1', 'conv_c_plain');
    const afterAddText = collectText(tree);
    expect(afterAddText).toContain('产品周会');
    expect(afterAddText).not.toContain('conv_c_plain');
  });
});
