import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { TouchableOpacity } from 'react-native';
import { TaskEventCardView } from '../src/screens/chat/TaskEventCardView';
import {
  buildDirectSessionOptions,
  parseEncryptedSubagentDoneContent,
} from '../src/chat/directSubagent';

jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));
jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  AttachmentIcon: () => null,
  AttachmentPreviewModal: () => null,
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({
    colors: {
      onUserBubble: '#fff',
      textBody: '#111',
      textMuted: '#666',
      danger: '#d00',
      success: '#0a0',
      userBubble: '#111',
      surface: '#fff',
      surfaceMuted: '#f5f5f5',
      borderMuted: '#ddd',
    },
  }),
}));
jest.mock('../src/context/TimeZoneContext', () => ({
  useTimeZone: () => ({ timeZone: 'UTC' }),
}));

function renderAndOpen(props: React.ComponentProps<typeof TaskEventCardView>): string {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<TaskEventCardView {...props} />);
  });
  const buttons = tree.root.findAllByType(TouchableOpacity);
  expect(buttons.length).toBeGreaterThan(0);
  act(() => {
    buttons[0].props.onPress();
  });
  const rendered = JSON.stringify(tree.toJSON());
  act(() => {
    tree.unmount();
  });
  return rendered;
}

test('Mobile TaskEventCardView renders decrypted conclusion & title for encrypted_content_only subagent_done', () => {
  const decryptedContent = [
    '【子 agent 完成 · Antigravity CLI】',
    '- 标题: Mobile 加密完成标题',
    '- session_id: sess-mob-enc-1  (agent_type=agy)',
    '',
    '【它的结论（最终答复）】',
    'MOBILE_ENCRYPTED_CONCLUSION_VISIBLE_123',
    '',
    '要看完整过程/结果：subagent_get_session(agent_type="agy", session_id="sess-mob-enc-1")；要它继续做：subagent_continue(agent_type="agy", session_id=…, prompt=…)。',
  ].join('\n');

  const out = renderAndOpen({
    variant: 'trigger',
    conversationLocked: false,
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'agy',
      session_id: 'sess-mob-enc-1',
      task_id: 'task-mob-enc-1',
      status: 'done',
      agent_ok: true,
      exit_code: 0,
      encrypted_content_only: true,
    },
    content: decryptedContent,
  });

  expect(out).toContain('Antigravity CLI');
  expect(out).toContain('Mobile 加密完成标题');
  expect(out).toContain('MOBILE_ENCRYPTED_CONCLUSION_VISIBLE_123');
});

test('Mobile TaskEventCardView renders decrypted error for failed encrypted_content_only subagent_done', () => {
  const decryptedFail = [
    '【子 agent 完成 · Cursor】',
    '- session_id: sess-mob-fail-2  (agent_type=cursor)',
    '- 状态: failed (exit_code=1)',
    '【原始终止错误】',
    '{"code":"cli_crash","message":"MOBILE_SECRET_FAIL_ERROR_456"}',
    '',
    '要看完整过程/结果：subagent_get_session(agent_type="cursor", session_id="sess-mob-fail-2")；要它继续做：subagent_continue(agent_type="cursor", session_id=…, prompt=…)。',
  ].join('\n');

  const out = renderAndOpen({
    variant: 'trigger',
    conversationLocked: false,
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'cursor',
      session_id: 'sess-mob-fail-2',
      task_id: 'task-mob-fail-2',
      status: 'failed',
      agent_ok: false,
      exit_code: 1,
      encrypted_content_only: true,
    },
    content: decryptedFail,
  });

  expect(out).toContain('MOBILE_SECRET_FAIL_ERROR_456');
});

test('Mobile TaskEventCardView shows unlock notice when locked and keeps legacy plaintext cards intact', () => {
  const lockedOut = renderAndOpen({
    variant: 'trigger',
    conversationLocked: true,
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'codex',
      session_id: 'sess-mob-locked',
      status: 'done',
      agent_ok: true,
      encrypted_content_only: true,
    },
    content: '',
  });
  expect(lockedOut).toContain('解锁后可查看加密完成内容');

  const plainOut = renderAndOpen({
    variant: 'trigger',
    conversationLocked: false,
    taskEvent: {
      kind: 'subagent_done',
      subagent_kind: 'codex',
      session_id: 'sess-mob-plain',
      status: 'done',
      agent_ok: true,
      title: 'Mobile Plain Title',
      summary: 'MOBILE_PLAIN_SUMMARY_789',
    },
    content: 'raw fallback',
  });
  expect(plainOut).toContain('Mobile Plain Title');
  expect(plainOut).toContain('MOBILE_PLAIN_SUMMARY_789');

  const parsedLocked = parseEncryptedSubagentDoneContent('[加密消息]');
  expect(parsedLocked.lockedNotice).toContain('解锁');

  // Verify cwd_unknown session option is explicitly non-selectable
  const opts = buildDirectSessionOptions({
    default_cwd: '/ws',
    sessions: [
      { session_id: 'ext-unknown-1', cwd: '', cwd_unknown: true, title: null, prompt_preview: '' },
    ],
  });
  const extOpt = opts.find((o) => o.session_id === 'ext-unknown-1');
  expect(extOpt?.cwd_unknown).toBe(true);
  expect(extOpt?.selectable).toBe(false);
});
