/**
 * 真实全链路组件交互回归（不以 mock 的独立 MarkdownContent 冒充整链）：
 *  - 真实 `ChatMessageArea`（多块含工具块 + 跨块引用作用域传播 + trailingThinkingText + 真实 `streamChatV2Loop` 断线重连/done/历史回读）
 *  - 真实 `SubagentCard`（running / completed 终态、preview 预览态 / full 展开态、`RUNNING_STEP_WINDOW` 折叠隐藏前置块跨工具传播）
 *  - 真实 `SubagentConversationMessages`（Flops 子会话多消息、消息内跨工具保守传播、消息间独立不串污）
 *  - 真实 `handleStop` / `send_queue_trigger` 快照语义（`incompleteStream: true` + 多块 `computeMessageBlocksCodeRefSuppression`）
 *  - 真实 `LocalCodeRefViewerProvider` 交互点击校验、权限/登出/账号切换即时中止与清空
 */
import '../test-support/flopsRefsTestSetup';
import React from 'react';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { Text, View } from 'react-native';
import ReactTestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import {
  getConversation,
  streamChatV2Loop,
  type CocoderReadFileResult,
  type Session,
} from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { createBottomPinState } from '../src/utils/chatBottomPin';
import type { ChatMessage, StreamBlock } from '../src/utils/chatLocalMessages';
import { lightColors } from '../src/theme/appColors';
import { createChatStyles } from '../src/screens/chat/ChatScreen.styles';
import { ChatMessageArea } from '../src/screens/chat/ChatMessageArea';
import { SubagentCard } from '../src/screens/chat-cards/SubagentCard';
import { SubagentConversationMessages } from '../src/components/SubagentConversationMessages';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { computeMessageBlocksCodeRefSuppression } from '../src/components/stableMarkdownTree';
import {
  LocalCodeRefViewerProvider,
  type CodeRefReadFileFn,
} from '../src/components/codeRef/LocalCodeRefViewer';

jest.mock('@react-native-clipboard/clipboard', () => ({
  setString: jest.fn(),
}));

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  const { Text: RnText } = require('react-native');
  return (props: { name: string }) => ReactLib.createElement(RnText, null, props.name);
});

jest.mock('react-native-linear-gradient', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  return (props: Record<string, unknown>) => ReactLib.createElement(RnView, props);
});

jest.mock('react-native-svg', () => {
  const ReactLib = require('react');
  const { View: RnView } = require('react-native');
  const Stub = (props: Record<string, unknown>) => ReactLib.createElement(RnView, props);
  return { __esModule: true, default: Stub, Svg: Stub, Path: Stub };
});

jest.mock('../src/context/ThemeContext', () => {
  const { lightColors: lc } = require('../src/theme/appColors');
  return {
    useAppTheme: () => ({
      mode: 'light',
      isDark: false,
      colors: lc,
    }),
  };
});

jest.mock('../src/components/UsageDetailModal', () => ({
  UsageDetailModal: () => null,
}));

jest.mock('../src/components/AssistantMarkdownImage', () => ({
  AssistantMarkdownImage: () => null,
}));

jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  FlowDocAttachment: () => null,
}));

jest.mock('../src/context/FlowDocItemMetaContext', () => ({
  FlowDocItemMetaProvider: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('../src/components/ContextCompressDividerRow', () => ({
  ContextCompressDividerRow: () => null,
}));

jest.mock('../src/screens/chat/HistoryLoadingOverlay', () => ({
  HistoryLoadingOverlay: () => null,
}));

jest.mock('../src/screens/chat/TaskEventCardView', () => ({
  TaskEventCardView: () => null,
  UserInjectionInline: () => null,
}));

jest.mock('../src/screens/chat/ThinkingBlockView', () => ({
  ThinkingBlockView: () => null,
}));

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

function flattenText(node: ReactTestInstance | string | number | null | undefined): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return node.children.map((c) => flattenText(c as ReactTestInstance | string)).join('');
}

function findHostByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((node) => typeof node.type === 'string' && node.props?.testID === testID);
}

function makeReadResult(overrides: Partial<CocoderReadFileResult> = {}): CocoderReadFileResult {
  const content = overrides.content ?? 'const ok = 1;\n';
  const lines = content.split('\n');
  return {
    ok: true,
    content,
    truncated: false,
    totalLines: lines.length,
    totalBytes: content.length,
    startLine: 1,
    returnedLines: lines.length,
    ...overrides,
  };
}

function installHttpFetchMock(): void {
  (fetchWithDebugLog as jest.Mock).mockImplementation((url: string, init?: RequestInit) =>
    new Promise((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const outgoing = httpRequest(
        url,
        {
          method: init?.method || 'GET',
          headers: init?.headers as Record<string, string>,
        },
        (incoming) => {
          const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
          resolve({
            ok: (incoming.statusCode ?? 0) >= 200 && (incoming.statusCode ?? 0) < 300,
            status: incoming.statusCode ?? 0,
            body,
            json: async () => {
              const reader = body.getReader();
              const parts: Uint8Array[] = [];
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                parts.push(value);
              }
              return JSON.parse(Buffer.concat(parts).toString('utf8'));
            },
          });
        },
      );
      const onAbort = () => {
        outgoing.destroy();
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      outgoing.on('error', reject);
      outgoing.end(init?.body as string | undefined);
    }),
  );
}

const chatStyles = createChatStyles(lightColors);

/** 镜像 ChatScreen.tsx 的历史/快照多块渲染逻辑（使用真实 computeMessageBlocksCodeRefSuppression + 真实 MarkdownContent） */
function renderCommittedAssistantMessages(messages: ChatMessage[]) {
  return messages.map((msg, idx) => {
    if (msg.role !== 'assistant') return null;
    const msgIsIncomplete = Boolean(msg.incompleteStream);
    if (msg.blocks && msg.blocks.length > 0) {
      const scope = computeMessageBlocksCodeRefSuppression(msg.blocks, msgIsIncomplete);
      return (
        <View key={`msg-${idx}`}>
          {msg.blocks.map((blk, bi) =>
            blk.type === 'text' ? (
              <MarkdownContent
                key={`b-${bi}`}
                text={blk.content}
                isStreaming={msgIsIncomplete}
                suppressCodeRefs={scope.suppressByIndex[bi]}
              />
            ) : (
              <View key={`tool-${bi}`} testID={`committed-tool-${bi}`}>
                <Text>{blk.type}</Text>
              </View>
            ),
          )}
        </View>
      );
    }
    return (
      <MarkdownContent
        key={`msg-${idx}`}
        text={msg.content}
        isStreaming={msgIsIncomplete}
      />
    );
  });
}

let tree: ReactTestRenderer.ReactTestRenderer | null = null;
const render = (el: React.ReactElement) => {
  act(() => {
    if (tree) {
      tree.update(el);
    } else {
      tree = ReactTestRenderer.create(el);
    }
  });
  return tree!;
};

afterEach(() => {
  if (tree) {
    act(() => tree!.unmount());
    tree = null;
  }
  jest.clearAllMocks();
});

describe('Full-chain ChatMessageArea, SubagentCard, SubagentConversationMessages, and real streamChatV2Loop code-ref safety', () => {
  const beforePill =
    '<flops_ref kind="local_file_lines" title="before.py:1-2" path="/repo/before.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
  const leakedLiteral =
    '<flops_ref kind="local_file_lines" title="leaked.py:1-2" path="/repo/leaked.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
  const leakedTailLiteral =
    '<flops_ref kind="local_file_lines" title="leaked_tail.py:1-2" path="/repo/leaked_tail.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
  const afterPill =
    '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';
  const cleanCard =
    '<flops_ref kind="local_file_lines" title="final.py:1-2" path="/repo/final.py" line_start="1" line_end="2" device_id="dev_1" display="card">def done():\n    return 42</flops_ref>';

  const ambiguousEscapedPrefix = [
    '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
    '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card"><\u200b/flops_ref></flops_ref>',
  ].join('\n');

  const sampleToolBlock: Extract<StreamBlock, { type: 'tool' }> = {
    type: 'tool',
    tool_call_id: 'tc-1',
    tool_name: 'local_read_file',
    status: 'completed',
    arguments: '{"path":"/repo/x.py"}',
  };

  function renderRealChatMessageArea(opts: {
    session: Session;
    readFile: CodeRefReadFileFn;
    loading: boolean;
    bgPauseRecovering?: boolean;
    currentAssistantBlocks: StreamBlock[];
    streamingText?: string;
    trailingThinkingText?: string | null;
    messages?: ChatMessage[];
  }) {
    const msgs = opts.messages ?? [];
    return render(
      <LocalCodeRefViewerProvider
        sessionOverride={opts.session}
        readFile={opts.readFile}
        listDevices={async () => []}
      >
        <ChatMessageArea
          session={opts.session}
          conversationId="conv-1"
          messages={msgs}
          serverRawMessages={[]}
          currentAssistantBlocks={opts.currentAssistantBlocks}
          streamingText={opts.streamingText ?? ''}
          trailingThinkingText={opts.trailingThinkingText ?? null}
          liveInjections={[]}
          conversationAttachmentsMap={null}
          contextCompressPlacement={null}
          contextCompressAnchorRef={{ current: null }}
          bottomPin={createBottomPinState()}
          showEmpty={false}
          loading={opts.loading}
          bgPauseRecovering={Boolean(opts.bgPauseRecovering)}
          conversationHistoryLoading={false}
          reloadPending={false}
          loadingOlder={false}
          hasOlder={false}
          composerAgentLabel="Flops"
          streamStatusBracketLabel="生成中"
          streamBubblePlaceholderText=""
          renderedMessages={renderCommittedAssistantMessages(msgs)}
          renderToolBlock={(blk, key) => (
            <View key={key} testID={`live-tool-${key}`}>
              <Text>{blk.tool_name}</Text>
            </View>
          )}
          onRegenerate={jest.fn()}
          onReachTop={jest.fn()}
          onDismissComposer={jest.fn()}
          styles={chatStyles}
          colors={lightColors}
          headerHeight={44}
          scrollBottomPadding={20}
          wideChat={false}
          historyOverlayBottomOverflow={0}
        />
      </LocalCodeRefViewerProvider>,
    );
  }

  test('real ChatMessageArea propagates unresolved/ambiguous code-ref scope across tool blocks (live, handleStop, send_queue_trigger, and done/history), while keeping clean multi-block refs clickable', async () => {
    const session: Session = {
      user_id: 'alice',
      access_token: 'tok-alice',
      server_base_url: 'https://api.example.test',
    };
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async ({ path }) => makeReadResult({ content: `ok:${path}\n` }),
    );

    // 1. 实时流式 ChatMessageArea：前置文本块未闭合/歧义 → 工具块 → 后置文本块含字面自闭合 + trailingThinkingText
    renderRealChatMessageArea({
      session,
      readFile,
      loading: true,
      currentAssistantBlocks: [
        { type: 'text', content: `前置 ${beforePill}\n\n${ambiguousEscapedPrefix}` },
        sampleToolBlock,
        { type: 'text', content: `工具后文本 ${leakedLiteral}` },
      ],
      trailingThinkingText: `尾思考 ${leakedTailLiteral}`,
    });

    let pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('before.py:1-2');
    expect(pills.some((p) => flattenText(p).includes('leaked'))).toBe(false);
    expect(flattenText(tree!.root)).toContain(leakedLiteral);
    expect(flattenText(tree!.root)).toContain(leakedTailLiteral);
    expect(readFile).not.toHaveBeenCalled();

    // 2. handleStop / send_queue_trigger 快照（incompleteStream: true，流结束后落入 messages）：
    //    跨工具块后置文本仍禁止点击，不因 loading=false 解锁
    const stoppedOrQueuedSnapshot: ChatMessage = {
      role: 'assistant',
      content: `前置 ${beforePill}\n\n${ambiguousEscapedPrefix}\n\n工具后文本 ${leakedLiteral}`,
      blocks: [
        { type: 'text', content: `前置 ${beforePill}\n\n${ambiguousEscapedPrefix}` },
        sampleToolBlock,
        { type: 'text', content: `工具后文本 ${leakedLiteral}` },
        { type: 'text', content: '[用户手动打断回复]' },
      ],
      incompleteStream: true,
    };
    renderRealChatMessageArea({
      session,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages: [stoppedOrQueuedSnapshot],
    });
    pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('before.py:1-2');
    expect(pills.some((p) => flattenText(p).includes('leaked.py'))).toBe(false);

    // 3. 即使已到历史权威态（incompleteStream=false），对不可证明的字节同构歧义（<\u200b/flops_ref></flops_ref>）仍跨工具块禁止点击
    const persistedStillAmbiguous: ChatMessage = {
      role: 'assistant',
      content: '',
      blocks: [
        { type: 'text', content: `前置 ${beforePill}\n\n${ambiguousEscapedPrefix}` },
        sampleToolBlock,
        { type: 'text', content: `工具后文本 ${leakedLiteral}` },
      ],
    };
    renderRealChatMessageArea({
      session,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages: [persistedStillAmbiguous],
    });
    pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('before.py:1-2');
    expect(pills.some((p) => flattenText(p).includes('leaked.py'))).toBe(false);
    expect(readFile).not.toHaveBeenCalled();

    // 4. 真实无歧义闭合多块消息（块 0 含干净卡片与代码围栏假开标签 → 工具块 → 块 2 含合法 pill）：历史态全部正常可用
    const cleanMultiBlockHistory: ChatMessage = {
      role: 'assistant',
      content: '',
      blocks: [
        {
          type: 'text',
          content: `${cleanCard}\n\n\`\`\`xml\n<flops_ref kind="local_file_lines" title="in_fence.py:1-1" path="/repo/in_fence.py" line_start="1" line_end="1" device_id="dev_1" display="card">\n\`\`\``,
        },
        sampleToolBlock,
        { type: 'text', content: `工具后合法 ${afterPill}` },
      ],
    };
    renderRealChatMessageArea({
      session,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages: [cleanMultiBlockHistory],
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(1);
    pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('after.py:9-10');
    act(() => pills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
  });

  test('real SubagentCard (running/completed, preview/full, >20 collapsed steps) and real SubagentConversationMessages propagate cross-tool code-ref suppression', async () => {
    const session: Session = {
      user_id: 'alice',
      access_token: 'tok-alice',
      server_base_url: 'https://api.example.test',
    };
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async ({ path }) => makeReadResult({ content: `sub:${path}\n` }),
    );

    // 1. SubagentCard completed 终态（默认 preview 视图 + 展开 full 视图）：块 0 含歧义未闭合 → 工具块 → 块 2 含 leaked.py
    const ambiguousCompletedSubagentBlock: Extract<StreamBlock, { type: 'tool' }> = {
      type: 'tool',
      tool_name: 'subagent_run',
      status: 'completed',
      arguments: JSON.stringify({ prompt: 'inspect code', agent_type: 'flops' }),
      result: {
        success: true,
        agent_blocks: [
          { type: 'text', content: ambiguousEscapedPrefix },
          { type: 'tool', tool_name: 'local_read_file', status: 'completed', arguments: '{}' },
          { type: 'text', content: `子agent终态后块 ${leakedLiteral}` },
        ],
      },
    };

    // 1a. 默认 preview 态（只渲染最后一个 text 块作为 previewText）：仍须继承块 0 的未闭合抑制，0 误点
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={async () => []}>
        <SubagentCard
          key="sub-1"
          block={ambiguousCompletedSubagentBlock}
          cardKey="sub-1"
          agentLabel="Flops"
          styles={chatStyles}
          colors={lightColors}
          iconColor={lightColors.textSecondary}
          getToolStatusLabel={(s) => s}
          renderToolCardSafetyActions={() => null}
          isSubmitting={false}
        />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain(leakedLiteral);

    // 1b. 展开 full 态（defaultExpanded）：块 2 同样被跨工具块压制，0 误点
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={async () => []}>
        <SubagentCard
          key="sub-2"
          block={ambiguousCompletedSubagentBlock}
          cardKey="sub-2"
          agentLabel="Flops"
          styles={chatStyles}
          colors={lightColors}
          iconColor={lightColors.textSecondary}
          getToolStatusLabel={(s) => s}
          renderToolCardSafetyActions={() => null}
          isSubmitting={false}
          defaultExpanded
        />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain(leakedLiteral);

    // 2. SubagentCard running 态超过 20 步折叠（块 0 被 RUNNING_STEP_WINDOW 隐藏，但未闭合作用域仍须传播到尾部可见块 22）
    const manyStepsBlocks = [
      { type: 'text', content: '<flops_ref kind="local_file_lines" title="o.py:1-2" path="/repo/o.py" line_start="1" line_end="2" device_id="dev_1" display="card">hidden_open' },
      ...Array.from({ length: 21 }, (_, idx) => ({
        type: 'tool',
        tool_name: `step_${idx}`,
        status: 'completed',
        arguments: '{}',
      })),
      { type: 'text', content: `尾部可见块 ${leakedLiteral}` },
    ];
    const runningManyStepsBlock: Extract<StreamBlock, { type: 'tool' }> = {
      type: 'tool',
      tool_name: 'subagent_run',
      status: 'running',
      arguments: JSON.stringify({ prompt: 'long run', agent_type: 'flops' }),
      result: { agent_blocks: manyStepsBlocks },
    };
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={async () => []}>
        <SubagentCard
          key="sub-3"
          block={runningManyStepsBlock}
          cardKey="sub-3"
          agentLabel="Flops"
          styles={chatStyles}
          colors={lightColors}
          iconColor={lightColors.textSecondary}
          getToolStatusLabel={(s) => s}
          renderToolCardSafetyActions={() => null}
          isSubmitting={false}
        />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain(leakedLiteral);
    expect(readFile).not.toHaveBeenCalled();

    // 3. SubagentCard completed 干净无歧义多块：块 0 干净卡片 → 工具块 → 块 2 合法 pill，点击正常触发 Provider
    const cleanCompletedSubagentBlock: Extract<StreamBlock, { type: 'tool' }> = {
      type: 'tool',
      tool_name: 'subagent_run',
      status: 'completed',
      arguments: JSON.stringify({ prompt: 'clean', agent_type: 'flops' }),
      result: {
        success: true,
        agent_blocks: [
          { type: 'text', content: cleanCard },
          { type: 'tool', tool_name: 'local_read_file', status: 'completed', arguments: '{}' },
          { type: 'text', content: `完成引用 ${afterPill}` },
        ],
      },
    };
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={async () => []}>
        <SubagentCard
          key="sub-4"
          block={cleanCompletedSubagentBlock}
          cardKey="sub-4"
          agentLabel="Flops"
          styles={chatStyles}
          colors={lightColors}
          iconColor={lightColors.textSecondary}
          getToolStatusLabel={(s) => s}
          renderToolCardSafetyActions={() => null}
          isSubmitting={false}
          defaultExpanded
        />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(1);
    const subPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(subPills).toHaveLength(1);
    expect(flattenText(subPills[0])).toContain('after.py:9-10');
    act(() => subPills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 4. 真实 Flops 子会话视图 SubagentConversationMessages：
    //    消息 0 内跨工具块传播未闭合抑制（leaked.py 0 误点）；独立消息 1 不被上一条消息串污，卡片与 pill 均正常可点
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={async () => []}>
        <SubagentConversationMessages
          messages={[
            {
              role: 'assistant',
              blocks: [
                { type: 'text', content: ambiguousEscapedPrefix },
                { type: 'tool', tool_name: 'local_read_file', status: 'completed', arguments: '{}' },
                { type: 'text', content: `同消息工具后 ${leakedLiteral}` },
              ],
            },
            {
              role: 'assistant',
              blocks: [
                { type: 'text', content: cleanCard },
                { type: 'tool', tool_name: 'local_read_file', status: 'completed', arguments: '{}' },
                { type: 'text', content: `下一条消息 ${afterPill}` },
              ],
            },
          ]}
          styles={chatStyles}
          colors={lightColors}
          getToolStatusLabel={(s) => s}
        />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(1);
    const convPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(convPills).toHaveLength(1);
    expect(flattenText(convPills[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(leakedLiteral);
    act(() => convPills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
  });

  test('real streamChatV2Loop reconnect + done + authoritative getConversation + account switch keeps leaked literals non-clickable on every frame and unlocks only provably closed refs', async () => {
    installHttpFetchMock();

    const frame1 = `先看 ${beforePill}\n\n`;
    const frame2 = `${ambiguousEscapedPrefix}\nconst leaked = '${leakedLiteral}';\n`;
    const frame3 = `</flops_ref>\n\n最终独立 ${afterPill}\n\n${cleanCard}`;

    let chatV2Calls = 0;
    const serverBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url?.endsWith('/chat_v2')) {
          chatV2Calls += 1;
          try {
            serverBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            serverBodies.push({});
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          if (chatV2Calls === 1) {
            res.write(`data: ${JSON.stringify({ type: 'chat_v2_run', run_id: 'run-full-1', _replay_from: 1 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame1, _replay_from: 2 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame2, _replay_from: 3 })}\n\n`);
            res.end(); // 断线，触发 subscribe_only 重连
          } else {
            res.write(`data: ${JSON.stringify({ content: frame3, _replay_from: 4 })}\n\n`);
            res.write(`data: ${JSON.stringify({ done: true, _replay_from: 5 })}\n\n`);
            res.end();
          }
          return;
        }
        if (req.url?.includes('/api/conversations/conv-full-1')) {
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'conv-full-1',
              messages: [
                { role: 'user', _msg_id: 'u1', content: 'hi' },
                { role: 'assistant', _msg_id: 'a1', content: `${frame1}${frame2}${frame3}` },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const sessionA: Session = { user_id: 'alice', access_token: 'tok-a', server_base_url: base };
    const sessionB: Session = { user_id: 'bob', access_token: 'tok-b', server_base_url: base };

    let resolveAliceRead!: (v: CocoderReadFileResult) => void;
    let aliceSignal: AbortSignal | undefined;
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      ({ path, signal }) => {
        if (path === '/repo/before.py') {
          aliceSignal = signal;
          return new Promise<CocoderReadFileResult>((resolve) => {
            resolveAliceRead = resolve;
          });
        }
        return Promise.resolve(makeReadResult({ content: `ok:${path}\n` }));
      },
    );

    try {
      let acc = '';
      let loading = true;
      let frameIdx = 0;

      await streamChatV2Loop(
        sessionA,
        'conv-full-1',
        { tag: 'resume', run_id: 'run-full-1' },
        (event) => {
          if ('content' in event && typeof event.content === 'string') {
            acc += event.content;
            frameIdx += 1;
            const liveBlocks: StreamBlock[] =
              frameIdx === 1
                ? [{ type: 'text', content: acc }]
                : [
                    { type: 'text', content: acc },
                    sampleToolBlock,
                    { type: 'text', content: `工具后尾块 ${leakedTailLiteral}` },
                  ];
            renderRealChatMessageArea({
              session: sessionA,
              readFile,
              loading,
              currentAssistantBlocks: liveBlocks,
            });
            // 逐帧断言：流进行中 before.py 保持可点，frame2/frame3 出现歧义/成对标签后 leaked.py 与跨工具 leaked_tail.py 零误点
            const livePills = findHostByTestId(tree!.root, 'code-ref-pill');
            expect(livePills.map((p) => flattenText(p))).toEqual([
              expect.stringContaining('before.py:1-2'),
            ]);
            expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
          }
          if ('done' in event && event.done === true) {
            loading = false;
          }
        },
      );

      expect(chatV2Calls).toBe(2);
      expect(serverBodies[1]).toMatchObject({ subscribe_only: true, replay_from: 3 });
      expect(loading).toBe(false);

      // 历史权威回读渲染进真实 ChatMessageArea：外层真正闭合后 after.py 与 final.py 卡片可用，leaked.py 仍 0 误点
      const { conversation } = await getConversation(sessionA, 'conv-full-1', 40, false);
      const historyMsg: ChatMessage = {
        role: 'assistant',
        content: String(conversation.messages?.[1]?.content || ''),
      };
      renderRealChatMessageArea({
        session: sessionA,
        readFile,
        loading: false,
        currentAssistantBlocks: [],
        messages: [historyMsg],
      });

      const finalPills = findHostByTestId(tree!.root, 'code-ref-pill');
      expect(finalPills).toHaveLength(2);
      expect(flattenText(finalPills[0])).toContain('before.py:1-2');
      expect(flattenText(finalPills[1])).toContain('after.py:9-10');
      expect(finalPills.some((p) => flattenText(p).includes('leaked'))).toBe(false);
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(1);

      // 点击 before.py 启动读取后切换账号 alice -> bob：立即 abort、清空查看器、过期响应不得回写
      act(() => finalPills[0].props.onPress());
      expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(1);
      expect(aliceSignal?.aborted).toBe(false);

      renderRealChatMessageArea({
        session: sessionB,
        readFile,
        loading: false,
        currentAssistantBlocks: [],
        messages: [historyMsg],
      });
      expect(aliceSignal?.aborted).toBe(true);
      expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);
      resolveAliceRead(makeReadResult({ content: 'ALICE_PRIVATE_SECRET\n' }));
      await flushMicrotasks();
      expect(flattenText(tree!.root)).not.toContain('ALICE_PRIVATE_SECRET');

      // Bob 点击最终独立 after.py 正常读取
      const bobPills = findHostByTestId(tree!.root, 'code-ref-pill');
      act(() => bobPills[1].props.onPress());
      await flushMicrotasks();
      expect(readFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
