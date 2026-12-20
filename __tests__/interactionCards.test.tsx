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

test('回答后准确展示自定义答案（即时提交、刷新恢复、预设+自定义、不误命中子串、不编造历史缺失）', async () => {
  // 1) 即时提交自定义答案「谁」立即渲染 auq-other-answered
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const pendingBlock = {
    type: 'tool' as const,
    status: 'awaiting_user',
    arguments: JSON.stringify({
      questions: [{ header: '自定义测试', question: '你今天想喝什么?', options: ['咖啡', '茶'] }],
    }),
  };
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={pendingBlock} cardKey="ask-imm" styles={{}} placeholderColor="#888" onSubmit={onSubmit} />,
    );
  });
  const input = tree.root.findByType(TextInput);
  act(() => {
    input.props.onChangeText('谁');
  });
  const submitBtn = tree.root.findByProps({ testID: 'auq-other-submit' });
  await act(async () => {
    submitBtn.props.onPress();
  });
  const customRowImm = tree.root.findByProps({ testID: 'auq-other-answered' });
  expect(customRowImm.findAllByType(Text).map((t) => t.props.children).join('')).toContain('谁');
  expect(JSON.stringify(tree.toJSON())).toContain('已回应');
  act(() => tree.unmount());

  // 2) 刷新恢复：单选「奶茶」不误标「茶」，多选「咖啡、气泡水」同时展示预设勾选与自定义原文
  const hydratedSingle = {
    type: 'tool' as const,
    status: 'completed',
    arguments: JSON.stringify({
      questions: [{ header: '自定义测试', question: '你今天想喝什么?', options: ['咖啡', '茶'] }],
    }),
    result: { status: 'answered', answers: [{ header: '自定义测试', question: '你今天想喝什么?', answer: '奶茶' }] },
  };
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={hydratedSingle} cardKey="ask-sub" styles={{}} placeholderColor="#888" onSubmit={jest.fn()} />,
    );
  });
  // Only the custom row has checkmark ✓ (preset buttons do not)
  const checkmarks = tree.root.findAllByType(Text).filter((t) => t.props.children === '✓');
  expect(checkmarks.length).toBe(1);
  expect(
    tree.root
      .findByProps({ testID: 'auq-other-answered' })
      .findAllByType(Text)
      .map((t) => t.props.children)
      .join(''),
  ).toContain('奶茶');
  act(() => tree.unmount());

  const hydratedMulti = {
    type: 'tool' as const,
    status: 'completed',
    arguments: JSON.stringify({
      questions: [{ header: '偏好', question: '需要哪些?', multiSelect: true, options: ['咖啡', '茶'] }],
    }),
    result: { status: 'answered', answers: [{ header: '偏好', question: '需要哪些?', answer: '咖啡、气泡水' }] },
  };
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={hydratedMulti} cardKey="ask-mc" styles={{}} placeholderColor="#888" onSubmit={jest.fn()} />,
    );
  });
  expect(tree.root.findAllByType(Text).filter((t) => t.props.children === '✓').length).toBe(2);
  expect(
    tree.root
      .findByProps({ testID: 'auq-other-answered' })
      .findAllByType(Text)
      .map((t) => t.props.children)
      .join(''),
  ).toContain('气泡水');
  act(() => tree.unmount());

  // 3) 历史缺失 answers 时只显示已回应、不编造自定义答案
  const histMissing = {
    type: 'tool' as const,
    status: 'completed',
    arguments: JSON.stringify({
      questions: [{ header: '旧题', question: '旧提问', options: ['甲', '乙'] }],
    }),
    result: { status: 'answered' },
  };
  act(() => {
    tree = renderer.create(
      <AskUserQuestionCard block={histMissing} cardKey="ask-hist" styles={{}} placeholderColor="#888" onSubmit={jest.fn()} />,
    );
  });
  expect(JSON.stringify(tree.toJSON())).toContain('已回应');
  expect(tree.root.findAllByProps({ testID: 'auq-other-answered' }).length).toBe(0);
  expect(tree.root.findAllByType(TextInput).length).toBe(0);
  act(() => tree.unmount());

  // 4) 历史重建（含中间穿插 task_event）按 tool_call_id 精确挂回自定义答案
  const rawWithInterleaved: ConversationMessage[] = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call-ask-1',
          type: 'function',
          function: {
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: [{ header: '自定义测试', question: '你今天想喝什么?', options: ['咖啡', '茶'] }] }),
          },
        },
      ],
    },
    {
      role: 'user',
      content: '后台任务完成',
      isMeta: true,
      kind: 'task_event',
      arrival: 'injection',
      task_event: { kind: 'subagent_done', summary: 'done' },
    } as unknown as ConversationMessage,
    {
      role: 'tool',
      tool_call_id: 'call-ask-1',
      content: JSON.stringify({
        success: true,
        status: 'answered',
        answers: [{ header: '自定义测试', question: '你今天想喝什么?', answer: '谁' }],
      }),
    },
  ];
  const local = rawMessagesToLocal(rawWithInterleaved, null);
  const askBlock = local[0]?.role === 'assistant'
    ? local[0].blocks?.find((b) => b.type === 'tool' && b.tool_name === 'ask_user_question')
    : null;
  expect(askBlock && askBlock.type === 'tool' && askBlock.result).toMatchObject({
    status: 'answered',
    answers: [{ header: '自定义测试', question: '你今天想喝什么?', answer: '谁' }],
  });
});

test('ConversationMessage.tool_call_id matches out-of-order and nullable tool results accurately', () => {
  const rawMessages: ConversationMessage[] = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call-ask-a',
          type: 'function',
          function: {
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: [{ header: 'Q1', question: '选什么?', options: ['A', 'B'] }] }),
          },
        },
        {
          id: 'call-other-b',
          type: 'function',
          function: {
            name: 'other_tool',
            arguments: '{}',
          },
        },
      ],
    },
    // 顺序颠倒：先到 call-other-b，再到 call-ask-a
    {
      role: 'tool',
      tool_call_id: 'call-other-b',
      content: JSON.stringify({ ok: true, from: 'b' }),
    },
    {
      role: 'tool',
      tool_call_id: 'call-ask-a',
      content: JSON.stringify({
        success: true,
        status: 'answered',
        answers: [{ header: 'Q1', question: '选什么?', answer: '自定义答案A' }],
      }),
    },
    // 兼容历史/可空 tool_call_id: null，按位置兜底不报错
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call-null-c',
          type: 'function',
          function: { name: 'legacy_tool', arguments: '{}' },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: null,
      content: JSON.stringify({ ok: true, legacy: true }),
    },
  ];

  const local = rawMessagesToLocal(rawMessages, null);
  const blocks = local[0]?.role === 'assistant' ? (local[0].blocks || []) : [];
  const askBlock = blocks.find((b) => b.type === 'tool' && b.tool_call_id === 'call-ask-a');
  const otherBlock = blocks.find((b) => b.type === 'tool' && b.tool_call_id === 'call-other-b');
  const legacyBlock = blocks.find((b) => b.type === 'tool' && b.tool_call_id === 'call-null-c');

  expect(askBlock && askBlock.type === 'tool' && askBlock.result).toMatchObject({
    status: 'answered',
    answers: [{ header: 'Q1', question: '选什么?', answer: '自定义答案A' }],
  });
  expect(otherBlock && otherBlock.type === 'tool' && otherBlock.result).toEqual({ ok: true, from: 'b' });
  expect(legacyBlock && legacyBlock.type === 'tool' && legacyBlock.result).toEqual({ ok: true, legacy: true });
});
