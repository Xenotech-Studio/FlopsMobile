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
import { stripOuterBlankLines } from '../src/chat/assistantCodeRefs';
import {
  computeMessageBlocksCodeRefSuppression,
  stableMarkdownTree,
} from '../src/components/stableMarkdownTree';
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
                initialOpenFence={scope.initialOpenFenceByIndex[bi]}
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
  const defaultSession: Session = {
    server_base_url: 'http://127.0.0.1:8080',
    access_token: 'tok-default',
    user_id: 'alice',
  };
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

  test('ChatMessageArea: ~~~xml / ```xml / 长度闭合规则跨工具块传播（流式逐帧 + 历史回看 + 真实 Provider 零误点与闭合恢复）', async () => {
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async () => makeReadResult({ content: 'ok()\n' }),
    );
    const inFenceRef =
      '<flops_ref kind="local_file_lines" title="in_fence.py:1-2" path="/repo/in_fence.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const inFenceRef2 =
      '<flops_ref kind="local_file_lines" title="in_fence_2.py:3-4" path="/repo/in_fence_2.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>';

    // 1. 实测流式逐帧：前块开启 ~~~xml，工具块后下块先流出字面自闭合引用（未闭合），再流出 ~~~ 与独立正常引用
    const streamingFrames: StreamBlock[][] = [
      [
        { type: 'text', content: '示例：\n~~~xml\n<demo>' },
        sampleToolBlock,
        { type: 'text', content: `${inFenceRef}` },
      ],
      [
        { type: 'text', content: '示例：\n~~~xml\n<demo>' },
        sampleToolBlock,
        { type: 'text', content: `${inFenceRef}\n~~~` },
      ],
      [
        { type: 'text', content: '示例：\n~~~xml\n<demo>' },
        sampleToolBlock,
        { type: 'text', content: `${inFenceRef}\n~~~\n\n独立引用：${afterPill}` },
      ],
    ];

    // Frame 0 & Frame 1：围栏内字面引用 0 可点、代码字面可见、Provider 0 调用
    for (const blocks of streamingFrames.slice(0, 2)) {
      renderRealChatMessageArea({
        session: defaultSession,
        readFile,
        loading: true,
        currentAssistantBlocks: blocks,
      });
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toContain('in_fence.py');
    }
    expect(readFile).not.toHaveBeenCalled();

    // Frame 2：围栏闭合后，in_fence.py 仍作为代码字面 0 点击，after.py 恢复可点并触发真实 Provider 读取
    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: true,
      currentAssistantBlocks: streamingFrames[2],
    });
    const livePills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(livePills).toHaveLength(1);
    expect(flattenText(livePills[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain('in_fence.py');

    // 2. 历史/落库消息同样跨工具块传播 ~~~xml、~~~~ 闭合长度与 4 空格伪闭合保护 + 空文本块透传 + 跨消息隔离
    const historyMsgs: ChatMessage[] = [
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '四波浪围栏：\n~~~~xml\nline1' },
          sampleToolBlock,
          { type: 'text', content: '   ' }, // 空白块不重置未闭合围栏
          sampleToolBlock,
          { type: 'text', content: `${inFenceRef}\n~~~\n    ~~~~\n${inFenceRef2}` }, // 短 ~~~ 与 4 空格 ~~~~ 均不得闭合 ~~~~
          sampleToolBlock,
          { type: 'text', content: `~~~~~\n\n闭合后可点：${afterPill}` }, // 5 波浪 >= 4 合法闭合
        ],
      },
      {
        // 反引号围栏不可被 ~~~ 闭合，直到 ``` 才闭合
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '```xml\n<root>' },
          sampleToolBlock,
          { type: 'text', content: `~~~\n${inFenceRef}\n\`\`\`\n\n反引号闭合后：${beforePill}` },
        ],
      },
      {
        // 未闭合围栏留在消息 3 尾部，不得污染消息 4
        role: 'assistant',
        content: '',
        blocks: [{ type: 'text', content: '~~~xml\nstill open in msg 3' }],
      },
      {
        // 独立消息 4：不受消息 3 未闭合围栏污染
        role: 'assistant',
        content: `独立消息：${afterPill}`,
      },
      {
        // 空消息安全渲染，不崩溃
        role: 'assistant',
        content: '',
      },
    ];

    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages: historyMsgs,
    });

    const historyPills = findHostByTestId(tree!.root, 'code-ref-pill');
    // 仅有 3 处合法可点：msg0 闭合后的 after.py、msg1 闭合后的 before.py、msg3 隔离独立消息的 after.py
    expect(historyPills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
      expect.stringContaining('after.py:9-10'),
    ]);
    const fullText = flattenText(tree!.root);
    expect(fullText).toContain('in_fence.py');
    expect(fullText).toContain('in_fence_2.py');
    expect(fullText).toContain('（无内容）');
    expect(readFile).not.toHaveBeenCalled();

    // 真实点击 msg0 闭合后的 after.py -> 触发 Provider.readFile
    act(() => historyPills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
  });

  test('ChatMessageArea: 嵌套列表与 blockquote 围栏跨工具块传播、歧义续行保守不点击与闭合恢复', async () => {
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async () => makeReadResult({ content: 'ok()\n' }),
    );
    const inNested =
      '<flops_ref kind="local_file_lines" title="in_nested.py:1-2" path="/repo/in_nested.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const ambigRef =
      '<flops_ref kind="local_file_lines" title="ambig.py:1-2" path="/repo/ambig.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    const messages: ChatMessage[] = [
      // 1. 列表嵌套围栏跨工具块同缩进续行 + 闭合后恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '- 说明\n  ~~~xml\n  <a/>' },
          sampleToolBlock,
          { type: 'text', content: `  ${inNested}\n  ~~~\n\n列表闭合后：${afterPill}` },
        ],
      },
      // 2. 深层嵌套列表（4 空格缩进）跨工具块续行 + 闭合后恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '- a\n  - b\n    ~~~xml\n    <b/>' },
          sampleToolBlock,
          { type: 'text', content: `    ${inNested}\n    ~~~\n\n深层列表闭合后：${beforePill}` },
        ],
      },
      // 3. Blockquote 嵌套围栏跨工具块同引用前缀续行 + 闭合后恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> ```xml\n> <q/>' },
          sampleToolBlock,
          { type: 'text', content: `> ${inNested}\n> \`\`\`\n\n引用块闭合后：${afterPill}` },
        ],
      },
      // 4. Blockquote 嵌套围栏跨工具块后丢失 `>` 且无闭合围栏：无法可信判定，保守禁止点击且保留原文
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> ```xml\n> <q/>' },
          sampleToolBlock,
          { type: 'text', content: `歧义续行保留原文 ${ambigRef}` },
        ],
      },
      // 5. Blockquote 嵌套围栏跨工具块后摊平但显式闭合 ~~~：保护围栏内字面并在闭合后恢复独立引用
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> ~~~xml\n> <q/>' },
          sampleToolBlock,
          { type: 'text', content: `${inNested}\n~~~\n\n摊平显式闭合后：${beforePill}` },
        ],
      },
    ];

    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages,
    });

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
    ]);
    expect(pills.some((p) => flattenText(p).includes('in_nested'))).toBe(false);
    expect(pills.some((p) => flattenText(p).includes('ambig'))).toBe(false);
    const fullText = flattenText(tree!.root);
    expect(fullText).toContain('in_nested.py');
    expect(fullText).toContain('歧义续行保留原文');
    expect(fullText).toContain('ambig.py');

    act(() => pills[2].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
  });

  test('SubagentCard: 前置未闭合引用/未闭合围栏后 failed 的 result.error 预览必须继承抑制，且跨消息隔离', async () => {
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async () => makeReadResult({ content: 'ok()\n' }),
    );
    const errorRef =
      '<flops_ref kind="local_file_lines" title="err_leak.py:1-2" path="/repo/err_leak.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    // 场景 A：前置 agent_blocks 遗留未闭合配对引用 + failed result.error
    const failedAfterUnclosedRef = {
      type: 'tool',
      tool_name: 'subagent_start',
      status: 'completed',
      arguments: JSON.stringify({ agent_type: 'claude', prompt: 'diag' }),
      result: {
        success: false,
        error: `诊断失败：${errorRef}`,
        agent_blocks: [
          {
            type: 'text',
            content:
              '<flops_ref kind="local_file_lines" title="open.py:1-3" path="/repo/open.py" line_start="1" line_end="3" device_id="dev_1" display="card">\n未闭合摘录',
          },
          { type: 'tool', tool_name: 'Read', status: 'completed', arguments: '{}' },
        ],
      },
    };

    // 场景 B：前置 agent_blocks 遗留未闭合 ~~~xml 围栏 + failed result.error
    const failedAfterOpenFence = {
      type: 'tool',
      tool_name: 'subagent_start',
      status: 'completed',
      arguments: JSON.stringify({ agent_type: 'claude', prompt: 'diag fence' }),
      result: {
        success: false,
        error: `围栏后失败：${errorRef}`,
        agent_blocks: [
          { type: 'text', content: '~~~xml\n<partial>' },
          { type: 'tool', tool_name: 'Read', status: 'completed', arguments: '{}' },
        ],
      },
    };

    // 场景 C：无 agent_blocks、仅 replyText 遗留未闭合配对引用 + failed result.error
    const failedAfterReplyUnclosed = {
      type: 'tool',
      tool_name: 'subagent_start',
      status: 'completed',
      arguments: JSON.stringify({ agent_type: 'claude', prompt: 'diag stdout' }),
      result: {
        success: false,
        stdout:
          '<flops_ref kind="local_file_lines" title="open.py:1-3" path="/repo/open.py" line_start="1" line_end="3" device_id="dev_1" display="card">\n未闭合',
        error: `stdout 后失败：${errorRef}`,
      },
    };

    // 场景 D：独立另一条干净 SubagentCard（无前序未闭合作用域）正常可点，证明不同消息严格隔离
    const cleanSeparateCard = {
      type: 'tool',
      tool_name: 'subagent_start',
      status: 'completed',
      arguments: JSON.stringify({ agent_type: 'claude', prompt: 'clean' }),
      result: {
        success: true,
        agent_blocks: [
          { type: 'text', content: '~~~xml\n<ok/>\n~~~' },
          { type: 'tool', tool_name: 'Read', status: 'completed', arguments: '{}' },
          { type: 'text', content: `独立子任务完成：${afterPill}` },
        ],
      },
    };

    // 场景 E：SubagentCard 跨工具块未闭合 ~~~xml 围栏在 preview 与 full 态均阻止围栏内误点并闭合恢复
    const subagentFenceCrossTool = {
      type: 'tool',
      tool_name: 'subagent_start',
      status: 'completed',
      arguments: JSON.stringify({ agent_type: 'claude', prompt: 'fence cross tool' }),
      result: {
        success: true,
        agent_blocks: [
          { type: 'text', content: '~~~xml\n<demo>' },
          { type: 'tool', tool_name: 'Read', status: 'completed', arguments: '{}' },
          { type: 'text', content: `${leakedLiteral}\n~~~\n\n子任务闭合后：${beforePill}` },
        ],
      },
    };

    const baseSubagentProps = {
      agentLabel: 'Claude',
      iconColor: '#666',
      styles: chatStyles,
      colors: lightColors,
      getToolStatusLabel: (s: string) => s,
      renderToolCardSafetyActions: () => null,
      isSubmitting: false,
    };

    render(
      <LocalCodeRefViewerProvider
        sessionOverride={defaultSession}
        readFile={readFile}
        listDevices={async () => []}
      >
        <View>
          <SubagentCard
            {...baseSubagentProps}
            block={failedAfterUnclosedRef}
            cardKey="sub-fail-ref"
          />
          <SubagentCard
            {...baseSubagentProps}
            block={failedAfterOpenFence}
            cardKey="sub-fail-fence"
          />
          <SubagentCard
            {...baseSubagentProps}
            block={failedAfterReplyUnclosed}
            cardKey="sub-fail-reply"
          />
          <SubagentCard
            {...baseSubagentProps}
            block={cleanSeparateCard}
            cardKey="sub-clean-separate"
          />
          <SubagentCard
            {...baseSubagentProps}
            block={subagentFenceCrossTool}
            cardKey="sub-fence-cross"
          />
        </View>
      </LocalCodeRefViewerProvider>,
    );

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    // 场景 A/B/C 全部 0 误点；仅场景 D（after.py）与场景 E 闭合后（before.py）可点
    expect(pills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
    ]);
    expect(pills.some((p) => flattenText(p).includes('err_leak'))).toBe(false);
    expect(pills.some((p) => flattenText(p).includes('leaked'))).toBe(false);
    const fullText = flattenText(tree!.root);
    expect(fullText).toContain('诊断失败：');
    expect(fullText).toContain('围栏后失败：');
    expect(fullText).toContain('stdout 后失败：');
    expect(fullText).toContain('err_leak.py');
    expect(readFile).not.toHaveBeenCalled();

    // 真实点击场景 E 闭合后恢复的 before.py
    act(() => pills[1].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/before.py' }),
    );

    // 场景 F：running 态超过 RUNNING_STEP_WINDOW(20) 步时，第 0 步被折叠隐藏的未闭合 ~~~xml 围栏仍须传播到尾部可见步骤
    const manySteps = [
      { type: 'text', content: '~~~xml\n<early-step>' },
      ...Array.from({ length: 22 }, (_, idx) => ({
        type: 'tool',
        tool_name: 'Read',
        status: 'completed',
        arguments: JSON.stringify({ step: idx }),
      })),
      { type: 'text', content: `${leakedLiteral}\n~~~\n\n窗口尾步闭合后：${afterPill}` },
    ];
    render(
      <LocalCodeRefViewerProvider
        sessionOverride={defaultSession}
        readFile={readFile}
        listDevices={async () => []}
      >
        <SubagentCard
          {...baseSubagentProps}
          block={{
            type: 'tool',
            tool_name: 'subagent_start',
            status: 'running',
            arguments: JSON.stringify({ agent_type: 'claude', prompt: 'long run' }),
            result: { agent_blocks: manySteps },
          }}
          cardKey="sub-running-window-fence"
        />
      </LocalCodeRefViewerProvider>,
    );
    const windowPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(windowPills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
    ]);
    expect(flattenText(tree!.root)).toContain('leaked.py');

    // 场景 G：ChatMessageArea 的 trailingThinkingText 承接未闭合围栏态时保守禁止误点
    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: true,
      currentAssistantBlocks: [{ type: 'text', content: '~~~xml\n<open>' }],
      trailingThinkingText: `状态提示 ${leakedLiteral}`,
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain('状态提示');
  });

  test('SubagentConversationMessages: 跨工具块 ~~~xml 围栏传播与跨消息隔离', async () => {
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async () => makeReadResult({ content: 'ok()\n' }),
    );
    const messages = [
      {
        role: 'assistant',
        blocks: [
          { type: 'text', content: '~~~xml\n<part1>' },
          { type: 'tool', tool_name: 'Read', status: 'completed', arguments: '{}' },
          { type: 'text', content: `${leakedLiteral}\n~~~\n\n${afterPill}` },
        ],
      },
      {
        role: 'assistant',
        blocks: [{ type: 'text', content: '~~~xml\nopen tail in msg 1' }],
      },
      {
        role: 'assistant',
        blocks: [{ type: 'text', content: `隔离消息 2：${beforePill}` }],
      },
    ];

    render(
      <LocalCodeRefViewerProvider
        sessionOverride={defaultSession}
        readFile={readFile}
        listDevices={async () => []}
      >
        <SubagentConversationMessages
          messages={messages}
          styles={chatStyles}
          colors={lightColors}
          getToolStatusLabel={(s) => s}
        />
      </LocalCodeRefViewerProvider>,
    );

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
    ]);
    expect(flattenText(tree!.root)).toContain('leaked.py');
  });

  test('跨块围栏状态与单字符串 Markdown-It 解析结果一致，且 4 空格代码块与行内反引号不误判为未闭合围栏', () => {
    const refIn =
      '<flops_ref kind="local_file_lines" title="inside.py:1-2" path="/repo/inside.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const refOut =
      '<flops_ref kind="local_file_lines" title="outside.py:3-4" path="/repo/outside.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>';

    const extractRefTitles = (treeNode: unknown): string[] => {
      const titles: string[] = [];
      const walk = (n: unknown) => {
        if (!n) return;
        if (Array.isArray(n)) {
          n.forEach(walk);
          return;
        }
        if (typeof n === 'object') {
          const obj = n as {
            type?: string;
            sourceMeta?: { payload?: { ref?: { title?: string } } };
            children?: unknown[];
          };
          if (obj.type === 'flops_code_ref' && obj.sourceMeta?.payload?.ref?.title) {
            titles.push(obj.sourceMeta.payload.ref.title);
          }
          if (Array.isArray(obj.children)) obj.children.forEach(walk);
        }
      };
      walk(treeNode);
      return titles;
    };

    const pairs: Array<[string, string, string]> = [
      ['top ~~~', '~~~xml\ncode', `${refIn}\n~~~\n\n${refOut}`],
      ['top ```', '```xml\ncode', `${refIn}\n\`\`\`\n\n${refOut}`],
      ['top ~~~~ short+long', '~~~~xml\ncode', `~~~\n${refIn}\n~~~~~\n\n${refOut}`],
      ['list(2) nested', '- item\n  ~~~xml\n  code', `  ${refIn}\n  ~~~\n\n${refOut}`],
      ['list(4) nested', '- a\n  - b\n    ~~~xml\n    code', `    ${refIn}\n    ~~~\n\n${refOut}`],
      ['bq nested', '> ```xml\n> code', `> ${refIn}\n> \`\`\`\n\n${refOut}`],
      ['bq>list nested', '> - ~~~xml\n>   code', `>   ${refIn}\n>   ~~~\n\n${refOut}`],
      ['list>bq nested', '- > ~~~xml\n  > code', `  > ${refIn}\n  > ~~~\n\n${refOut}`],
      ['ordered list(6) nested', '1000. item\n      ~~~xml\n      code', `      ${refIn}\n      ~~~\n\n${refOut}`],
      ['bq+list tab > -\\t + > \\t', '> -\t~~~xml', `> \t${refIn}\n> \t~~~\n\n${refOut}`],
      ['bq+list tab > -\\t + > 2sp', '> -\t~~~xml', `>   ${refIn}\n>   ~~~\n\n${refOut}`],
      ['bq+list tab > -\\t + >\\t', '> -\t~~~xml', `>\t${refIn}\n>\t~~~\n\n${refOut}`],
      ['bq+list tab >\\t-\\t + >\\t\\t', '>\t-\t~~~xml', `>\t\t${refIn}\n>\t\t~~~\n\n${refOut}`],
      ['bq tab >\\t + >\\t', '>\t~~~xml', `>\t${refIn}\n>\t~~~\n\n${refOut}`],
      ['list tab -\\t + \\t', '-\t~~~xml', `\t${refIn}\n\t~~~\n\n${refOut}`],
      ['list tab -\\t + 4sp', '-\t~~~xml', `    ${refIn}\n    ~~~\n\n${refOut}`],
      ['ordered list tab 1.\\t + \\t', '1.\t~~~xml', `\t${refIn}\n\t~~~\n\n${refOut}`],
      ['indented list tab 2sp-\\t + \\t', '  -\t~~~xml', `\t${refIn}\n\t~~~\n\n${refOut}`],
      ['list>bq tab -\\t>\\t + \\t>\\t', '-\t>\t~~~xml', `\t>\t${refIn}\n\t>\t~~~\n\n${refOut}`],
      ['bq-no-sp+list tab >-\\t + >\\t 1sp', '>-\t~~~xml', `>\t ${refIn}\n>\t ~~~\n\n${refOut}`],
      ['2sp-bq+list tab   > -\\t +   > \\t', '  > -\t~~~xml', `  > \t${refIn}\n  > \t~~~\n\n${refOut}`],
      ['bq blank line + tab list cont', '> -\t~~~xml', `>\n> \t${refIn}\n> \t~~~\n\n${refOut}`],
      ['tab code_block \\t~~~xml not fence', '\t~~~xml\n\tcode', `${refOut}`],
      ['bq double-tab >\\t\\t~~~xml not fence', '>\t\t~~~xml\n>\t\tcode', `${refOut}`],
      ['4-space code_block not fence', '    ~~~xml\n    code', `${refOut}`],
      ['inline backtick ~~~ not fence', 'inline `~~~xml` text', `${refOut}`],
    ];

    for (const [label, block0, block2] of pairs) {
      const single = extractRefTitles(stableMarkdownTree(`${block0}\n\n${block2}`, false, false));
      // 注意：单字符串中 ~~~xml 后换行拼接 block2 保持同一围栏（仅对未闭合围栏用单 \n，非围栏用 \n\n）
      const scope = computeMessageBlocksCodeRefSuppression(
        [{ type: 'text', content: block0 }, sampleToolBlock, { type: 'text', content: block2 }],
        false,
      );
      const sep = scope.initialOpenFenceByIndex[2] ? '\n' : '\n\n';
      const singleJoined = extractRefTitles(
        stableMarkdownTree(`${block0}${sep}${block2}`, false, false),
      );
      const crossBlock = [
        ...extractRefTitles(
          stableMarkdownTree(block0, false, scope.suppressByIndex[0], scope.initialOpenFenceByIndex[0]),
        ),
        ...extractRefTitles(
          stableMarkdownTree(block2, false, scope.suppressByIndex[2], scope.initialOpenFenceByIndex[2]),
        ),
      ];
      expect({ label, crossBlock }).toEqual({ label, crossBlock: singleJoined });
      // 非围栏场景（4 空格 code_block 与行内反引号）不得产生未闭合围栏
      if (label.includes('not fence')) {
        expect(scope.initialOpenFenceByIndex[2]).toBeNull();
        expect(single).toEqual(['outside.py:3-4']);
      } else {
        expect(scope.initialOpenFenceByIndex[2]).not.toBeNull();
        expect(crossBlock).toEqual(['outside.py:3-4']);
      }
    }
  });

  test('跨块围栏作用域分析在 500/1000/2000/4000 块规模下保持线性性能（无二次退化）', () => {
    const measure = (count: number, adversarialUnclosed: boolean) => {
      const blocks: Array<{ type: string; content?: string }> = [];
      if (adversarialUnclosed) {
        blocks.push({ type: 'text', content: '~~~~xml\nopen' });
      }
      for (let i = 0; i < count; i += 1) {
        blocks.push({ type: 'tool' });
        if (adversarialUnclosed) {
          blocks.push({ type: 'text', content: `line ${i} ~~~ ${leakedLiteral}` });
        } else if (i % 10 === 0) {
          blocks.push({ type: 'text', content: '~~~xml\n<a/>' });
          blocks.push({ type: 'tool' });
          blocks.push({ type: 'text', content: `${leakedLiteral}\n~~~\n\n${afterPill}` });
        } else {
          blocks.push({ type: 'text', content: `普通回复块 ${i}` });
        }
      }
      const t0 = Date.now();
      const res = computeMessageBlocksCodeRefSuppression(blocks, false);
      const ms = Date.now() - t0;
      return { ms, res };
    };

    // 预热 JIT
    measure(50, false);
    measure(50, true);

    const sizes = [500, 1000, 2000, 4000];
    const normalTimes: number[] = [];
    const advTimes: number[] = [];
    for (const n of sizes) {
      const rNorm = measure(n, false);
      const rAdv = measure(n, true);
      normalTimes.push(rNorm.ms);
      advTimes.push(rAdv.ms);
      expect(rNorm.res.tailOpenFence).toBeNull();
      expect(rAdv.res.tailOpenFence).not.toBeNull();
    }
    // 4000 块对抗与混合场景均应在合理线性时间内完成（< 2500ms）
    expect(normalTimes[normalTimes.length - 1]).toBeLessThan(2500);
    expect(advTimes[advTimes.length - 1]).toBeLessThan(2500);
  });

  test('ChatMessageArea: `> -\\t~~~xml` 等 Tab 制表位列宽跨工具块续接（流式/历史/假闭合/歧义保守降级 + 真实 Provider）', async () => {
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async () => makeReadResult({ content: 'tab_ok()\n' }),
    );
    const tabLeak1 =
      '<flops_ref kind="local_file_lines" title="tab_leak_1.py:1-2" path="/repo/tab_leak_1.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const tabLeak2 =
      '<flops_ref kind="local_file_lines" title="tab_leak_2.py:3-4" path="/repo/tab_leak_2.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>';
    const tabAmbig =
      '<flops_ref kind="local_file_lines" title="tab_ambig.py:5-6" path="/repo/tab_ambig.py" line_start="5" line_end="6" device_id="dev_1" display="inline"/>';

    // 1. 精确复现 bb49386 实测流式逐帧：`> -\t~~~xml` + 工具块 + `> \t<flops_ref .../>`（未闭合 -> 闭合 -> 恢复独立引用）
    const liveTabFrames: StreamBlock[][] = [
      [
        { type: 'text', content: '> -\t~~~xml' },
        sampleToolBlock,
        { type: 'text', content: `> \t${tabLeak1}` },
      ],
      [
        { type: 'text', content: '> -\t~~~xml' },
        sampleToolBlock,
        { type: 'text', content: `> \t${tabLeak1}\n> \t~~~` },
      ],
      [
        { type: 'text', content: '> -\t~~~xml' },
        sampleToolBlock,
        { type: 'text', content: `> \t${tabLeak1}\n> \t~~~\n\nTab 围栏闭合后：${afterPill}` },
      ],
    ];

    for (const blocks of liveTabFrames.slice(0, 2)) {
      renderRealChatMessageArea({
        session: defaultSession,
        readFile,
        loading: true,
        currentAssistantBlocks: blocks,
      });
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toContain('tab_leak_1.py');
    }
    expect(readFile).not.toHaveBeenCalled();

    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: true,
      currentAssistantBlocks: liveTabFrames[2],
    });
    const livePills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(livePills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
    ]);
    expect(flattenText(tree!.root)).toContain('tab_leak_1.py');

    // 2. 历史消息覆盖 Tab 变体矩阵：长度闭合、4 列相对缩进伪闭合、深度嵌套、无法确认缩进保守不点击
    const historyTabMessages: ChatMessage[] = [
      // (a) 原复现样本：`> -\t~~~xml` -> tool -> `> \t<ref/>`（整块保持未闭合）
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> -\t~~~xml' },
          sampleToolBlock,
          { type: 'text', content: `> \t${tabLeak1}` },
        ],
      },
      // (b) 4 波浪 + 短 ~~~ + 4 空格相对缩进伪闭合 `> \t    ~~~~` 均不得闭合，直至合法 `> \t~~~~` 闭合恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> -\t~~~~xml' },
          sampleToolBlock,
          {
            type: 'text',
            content: `> \t${tabLeak1}\n> \t~~~\n> \t    ~~~~\n> \t${tabLeak2}\n> \t~~~~\n\n合法闭合恢复：${afterPill}`,
          },
        ],
      },
      // (c) `>\t-\t~~~xml`（blockquote 内 Tab 展开 2 列 + `-` + Tab -> blkIndent=6）跨工具 `>\t\t` 续接并闭合恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '>\t-\t~~~xml' },
          sampleToolBlock,
          { type: 'text', content: `>\t\t${tabLeak1}\n>\t\t~~~\n\n深 Tab 闭合恢复：${beforePill}` },
        ],
      },
      // (d) `-\t>\t~~~xml`（list 内嵌 blockquote Tab）跨工具 `\t>\t` 续接并闭合恢复
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '-\t>\t~~~xml' },
          sampleToolBlock,
          { type: 'text', content: `\t>\t${tabLeak1}\n\t>\t~~~\n\n列表内引用闭合：${afterPill}` },
        ],
      },
      // (e) `> -\t~~~xml` 后接 `  >\t`（2 空格 + `>` + Tab 仅剩 1 列被可选空格吃光，列宽不足 2）：无法可靠确认，保守 0 点击
      {
        role: 'assistant',
        content: '',
        blocks: [
          { type: 'text', content: '> -\t~~~xml' },
          sampleToolBlock,
          { type: 'text', content: `  >\t${tabAmbig}` },
        ],
      },
    ];

    renderRealChatMessageArea({
      session: defaultSession,
      readFile,
      loading: false,
      currentAssistantBlocks: [],
      messages: historyTabMessages,
    });

    const historyPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(historyPills.map((p) => flattenText(p))).toEqual([
      expect.stringContaining('after.py:9-10'),
      expect.stringContaining('before.py:1-2'),
      expect.stringContaining('after.py:9-10'),
    ]);
    const textAll = flattenText(tree!.root);
    expect(textAll).toContain('tab_leak_1.py');
    expect(textAll).toContain('tab_leak_2.py');
    expect(textAll).toContain('tab_ambig.py');
    expect(readFile).not.toHaveBeenCalled();

    // 真实点击闭合恢复后的合法引用 -> 触发 Provider.readFile
    act(() => historyPills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
  });

  test('stripOuterBlankLines: 8000/32000 内部换行严格 O(N) 性能且边界 100% 保真', () => {
    // 边界保真回归
    expect(stripOuterBlankLines('')).toBe('');
    expect(stripOuterBlankLines('  \t \r\n \n ')).toBe('');
    expect(stripOuterBlankLines('\n\n  hello  \n\n')).toBe('  hello  ');
    expect(stripOuterBlankLines('\r\n \t \r\n\t~~~xml\r\n\tcode\r\n   \r\n')).toBe(
      '\t~~~xml\r\n\tcode',
    );
    expect(stripOuterBlankLines('a\n\nb   ')).toBe('a\n\nb   ');
    expect(stripOuterBlankLines('a\r\n   \r')).toBe('a\r\n   \r');

    // 8000 与 32000 连续内部换行不得出现正则二次回溯（旧实现 8000 约 120ms，现应 < 20ms）
    const payload8k = `head${'\n'.repeat(8000)}tail`;
    const payload32k = `  \n\nhead${'\n'.repeat(32000)}tail  \n \t \n`;
    const t0 = Date.now();
    const out8k = stripOuterBlankLines(payload8k);
    const ms8k = Date.now() - t0;
    const t1 = Date.now();
    const out32k = stripOuterBlankLines(payload32k);
    const ms32k = Date.now() - t1;

    expect(out8k).toBe(payload8k);
    expect(out32k).toBe(`head${'\n'.repeat(32000)}tail  `);
    expect(ms8k).toBeLessThan(20);
    expect(ms32k).toBeLessThan(20);
  });
});
