import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text, TextInput, TouchableOpacity } from 'react-native';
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

test('单题单选 ask 自定义输入支持明确按钮与键盘提交，兼容预设项单击直提', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const block = {
    type: 'tool' as const,
    status: 'awaiting_user',
    arguments: JSON.stringify({
      questions: [{ header: '图标测试', question: '能看到气泡图标吗？', options: ['看到了', '没看到'] }],
    }),
  };

  // 1) Inline button disabled when empty/whitespace, submits trimmed text when filled
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={block} cardKey="ask-single" styles={{}} placeholderColor="#888" onSubmit={onSubmit} />,
    );
  });
  let submitBtn = tree.root.findByProps({ testID: 'auq-other-submit' });
  let input = tree.root.findByType(TextInput);
  expect(submitBtn.props.disabled).toBe(true);
  expect(input.props.returnKeyType).toBe('send');

  act(() => {
    input.props.onChangeText('   ');
  });
  submitBtn = tree.root.findByProps({ testID: 'auq-other-submit' });
  expect(submitBtn.props.disabled).toBe(true);
  act(() => {
    input.props.onSubmitEditing();
  });
  expect(onSubmit).not.toHaveBeenCalled();

  act(() => {
    input.props.onChangeText('  浅色是黑底白图  ');
  });
  submitBtn = tree.root.findByProps({ testID: 'auq-other-submit' });
  expect(submitBtn.props.disabled).toBe(false);
  await act(async () => {
    submitBtn.props.onPress();
  });
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit).toHaveBeenCalledWith([
    { header: '图标测试', question: '能看到气泡图标吗？', answer: '浅色是黑底白图' },
  ]);
  expect(JSON.stringify(tree.toJSON())).toContain('已回应');
  act(() => tree.unmount());

  // 2) Keyboard onSubmitEditing submits custom text
  onSubmit.mockClear();
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={block} cardKey="ask-enter" styles={{}} placeholderColor="#888" onSubmit={onSubmit} />,
    );
  });
  input = tree.root.findByType(TextInput);
  act(() => {
    input.props.onChangeText('键盘发送');
  });
  input = tree.root.findByType(TextInput);
  await act(async () => {
    input.props.onSubmitEditing();
  });
  expect(onSubmit).toHaveBeenCalledWith([
    { header: '图标测试', question: '能看到气泡图标吗？', answer: '键盘发送' },
  ]);
  act(() => tree.unmount());

  // 3) Tapping preset option still immediately submits only that option even after drafting custom text
  onSubmit.mockClear();
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={block} cardKey="ask-opt" styles={{}} placeholderColor="#888" onSubmit={onSubmit} />,
    );
  });
  input = tree.root.findByType(TextInput);
  act(() => {
    input.props.onChangeText('草稿');
  });
  const optionBtns = tree.root.findAllByType(TouchableOpacity).filter((b) => b.props.testID !== 'auq-other-submit');
  await act(async () => {
    optionBtns[0].props.onPress();
  });
  expect(onSubmit).toHaveBeenCalledWith([
    { header: '图标测试', question: '能看到气泡图标吗？', answer: '看到了' },
  ]);
  act(() => tree.unmount());
});

test('多题与多选 ask 自定义输入支持回车推进/提交且不渲染重复内联按钮', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const block = {
    type: 'tool' as const,
    status: 'awaiting_user',
    arguments: JSON.stringify({
      questions: [
        { header: 'Q1', question: '第一题', options: ['甲', '乙'] },
        { header: 'Q2', question: '第二题', multiSelect: true, options: ['丙', '丁'] },
      ],
    }),
  };
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={block} cardKey="ask-mq" styles={{}} placeholderColor="#888" onSubmit={onSubmit} />,
    );
  });
  expect(tree.root.findAllByProps({ testID: 'auq-other-submit' }).length).toBe(0);

  let input = tree.root.findByType(TextInput);
  expect(input.props.returnKeyType).toBe('next');
  act(() => {
    input.props.onChangeText('自定义一');
  });
  input = tree.root.findByType(TextInput);
  act(() => {
    input.props.onSubmitEditing();
  });
  // Advanced to Q2
  expect(JSON.stringify(tree.toJSON())).toContain('第二题');
  expect(onSubmit).not.toHaveBeenCalled();

  // On Q2 (multi-select): pick option 丙 + custom text -> returnKeyType becomes 'send' -> submit
  const q2PropBtn = tree.root
    .findAllByType(TouchableOpacity)
    .find((b) => b.findAllByType(Text).some((t) => t.props.children === '丙'))!;
  act(() => {
    q2PropBtn.props.onPress();
  });
  input = tree.root.findByType(TextInput);
  act(() => {
    input.props.onChangeText('补充二');
  });
  input = tree.root.findByType(TextInput);
  expect(input.props.returnKeyType).toBe('send');
  await act(async () => {
    input.props.onSubmitEditing();
  });
  expect(onSubmit).toHaveBeenCalledWith([
    { header: 'Q1', question: '第一题', answer: '自定义一' },
    { header: 'Q2', question: '第二题', answer: '丙、补充二' },
  ]);
  act(() => tree.unmount());
});
