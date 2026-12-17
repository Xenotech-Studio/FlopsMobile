import '../test-support/flopsRefsTestSetup';
import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { rawMessagesToLocal, type ChatMessage } from '../src/utils/chatLocalMessages';
import type { ConversationMessage } from '../src/api';
import { UserMessageContent } from '../src/chat/UserMessageContent';
import { DIRECT_SUBAGENT_SOURCE } from '../src/chat/directSubagent';

jest.mock('../src/context/ThemeContext', () => ({ useAppTheme: () => ({ colors: {}, isDark: false }) }));
jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({ FlowDocAttachment: 'FlowDocAttachment' }));

type UserMessage = Extract<ChatMessage, { role: 'user' }>;
let tree: Renderer.ReactTestRenderer;
afterEach(() => act(() => tree?.unmount()));

function textOf(node: Renderer.ReactTestInstance): string {
  return node
    .findAllByType(Text)
    .map((t) => (typeof t.props.children === 'string' ? t.props.children : ''))
    .join('');
}

test('Mobile UserMessageContent renders sent direct-subagent message as ONE unified capsule (start, continue+bg, ordinary)', () => {
  // 1. User screenshot exact case: /codex @Steven的主MacBookPro @new:测试说你好 + 你好啊
  const [localNew] = rawMessagesToLocal([
    {
      role: 'user',
      content: '/codex @Steven的主MacBookPro @new:测试说你好\n你好啊',
      metadata: {
        direct_subagent_kind: DIRECT_SUBAGENT_SOURCE,
        direct_subagent: {
          version: 1,
          command: '/codex',
          agent_type: 'codex',
          device_id: 'dev_steven_mbp',
          device_name_snapshot: 'Steven的主MacBookPro',
          mode: 'start',
          title: '测试说你好',
          background: false,
          prompt: '你好啊',
        },
      },
    } as unknown as ConversationMessage,
  ]) as UserMessage[];

  act(() => {
    tree = Renderer.create(
      <UserMessageContent
        content={localNew.content}
        directSubagent={localNew.direct_subagent}
        selectable
      />,
    );
  });
  const findSentPills = (root: Renderer.ReactTestInstance) =>
    root.findAll((n) => String(n.type) === 'View' && n.props?.testID === 'direct-subagent-sent-pill');

  const pillsNew = findSentPills(tree.root);
  expect(pillsNew).toHaveLength(1);
  const pillTextNew = textOf(pillsNew[0]);
  expect(pillTextNew).toContain('/codex');
  expect(pillTextNew).toContain('@Steven的主MacBookPro');
  expect(pillTextNew).toContain('@new:测试说你好');
  expect(JSON.stringify(tree.toJSON())).toContain('你好啊');
  act(() => tree.unmount());

  // 2. Continue + --background stays inside the SAME single capsule
  act(() => {
    tree = Renderer.create(
      <UserMessageContent
        content="/agy --background @MacBook @排查回调\n继续修"
        directSubagent={{
          command: '/agy',
          agent_type: 'agy',
          device_id: 'dev_1',
          device_name_snapshot: 'MacBook',
          mode: 'continue',
          session_id: 'agy-1',
          session_title_snapshot: '排查回调',
          background: true,
          prompt: '继续修',
        }}
        selectable
      />,
    );
  });
  const pillsBg = findSentPills(tree.root);
  expect(pillsBg).toHaveLength(1);
  const pillTextBg = textOf(pillsBg[0]);
  expect(pillTextBg).toContain('/agy');
  expect(pillTextBg).toContain('@MacBook');
  expect(pillTextBg).toContain('@排查回调');
  expect(pillTextBg).toContain('--background');
  act(() => tree.unmount());

  // 3. Ordinary text with @alice does NOT render any direct-subagent pill
  act(() => {
    tree = Renderer.create(<UserMessageContent content="请 @alice 看看" selectable />);
  });
  expect(findSentPills(tree.root)).toHaveLength(0);
  expect(JSON.stringify(tree.toJSON())).toContain('请 @alice 看看');
});
