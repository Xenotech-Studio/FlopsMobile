import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { rawMessagesToLocal } from '../src/utils/chatLocalMessages';
import type { ConversationMessage } from '../src/api';
import { ToolCardFrame } from '../src/screens/chat-cards/ToolCardFrame';
import { AskUserQuestionCard } from '../src/screens/chat-cards/AskUserQuestionCard';

jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
const raw: ConversationMessage[] = [{
  role: 'assistant', content: '',
  tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'exec_command', arguments: '{}' } }],
}];
test('历史重建恢复安全确认，清除 pending 后不再显示确认', () => {
  const pending = { review_id: 'review-1', tool_call_id: 'tool-1', conversation_id: 'child',
    review: { reason: '确认操作' }, command: 'command', cwd: '/tmp' };
  for (let i = 0; i < 2; i++) {
    const message = rawMessagesToLocal(raw, pending)[0];
    expect(message.role === 'assistant' && message.blocks?.[0]).toMatchObject({
      ...pending, status: 'awaiting_confirmation',
    });
  }
  const message = rawMessagesToLocal(raw, null)[0];
  expect(message.role === 'assistant' && message.blocks?.[0]).toMatchObject({ status: 'completed' });
});
test('安全投影不会套用到其他工具', () => {
  const message = rawMessagesToLocal(raw, { review_id: 'r', tool_call_id: 'other' })[0];
  expect(message.role === 'assistant' && message.blocks?.[0]).toMatchObject({ status: 'completed' });
});
test.each(['awaiting_confirmation', 'awaiting_authorization'])('折叠卡 %s 仍显示决策内容', (status) => {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<ToolCardFrame cardKey="card" viewMode="collapsed" styles={{}}
      status={status} collapsedName="tool" getToolStatusLabel={(s) => s} setToolCardMode={jest.fn()}>
      <Text>确认按钮</Text>
    </ToolCardFrame>);
  });
  expect(JSON.stringify(tree.toJSON())).toContain('确认按钮');
  act(() => tree.unmount());
});
test('带答案的 ask 重挂后仍已回应，兼容无 answered 状态的历史结果', () => {
  const onSubmit = jest.fn();
  const block = { type: 'tool' as const, status: 'completed',
    arguments: JSON.stringify({ questions: [{ question: '选择', options: ['A', 'B'] }] }),
    result: { answers: [{ answer: 'A' }] } };
  for (let i = 0; i < 2; i++) {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<AskUserQuestionCard block={block} cardKey="ask" styles={{}}
        placeholderColor="#888" onSubmit={onSubmit} />);
    });
    expect(JSON.stringify(tree.toJSON())).toContain('已回应');
    expect(tree.root.findAllByType(TouchableOpacity).every((button) => button.props.disabled)).toBe(true);
    act(() => tree.unmount());
  }
  expect(onSubmit).not.toHaveBeenCalled();
});
