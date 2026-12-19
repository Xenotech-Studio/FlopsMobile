/**
 * 真实 streamChatV2Loop SSE 分片 + React 状态机 + MarkdownContent + LocalCodeRefViewerProvider 集成回归：
 *  1. 复现阻断场景：流进行中收到歧义前缀（外层未闭合 + 内层零宽闭标签 `<\u200b/flops_ref>` + 内层未转义 `</flops_ref>` + 摘录内字面自闭合），
 *     逐帧断言绝不短暂暴露错误点击、Provider 零误读，断线重连（subscribe_only + replay_from）期间保持安全屏蔽，
 *     直至收到真实 `done: true` 或历史权威回读 `getConversation` 后才解锁独立合法 pill 与常规卡片；
 *  2. 正常无歧义自闭合流式引用（前置/独立 `<flops_ref ... display="inline"/>` 与 `[[ref:...]]`）在流进行中保持即时可点；
 *  3. 流中断/手动停止且未权威落库时（`incompleteStream: true`）绝不靠超时解锁，维持保守不可点击直至历史权威回读替换；
 *  4. 流结束后仍本质不可区分的输入（未闭合外层+内层已闭合）保持保守降级；
 *  5. 流式期间及定稿后切换账号/登出立即中止在途读取、清空查看器、丢弃过期响应。
 */
import '../test-support/flopsRefsTestSetup';
import React from 'react';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import ReactTestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import {
  getConversation,
  streamChatV2Loop,
  type CocoderReadFileResult,
  type Session,
} from '../src/api';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { MarkdownContent } from '../src/components/MarkdownContent';
import {
  LocalCodeRefViewerProvider,
  type CodeRefReadFileFn,
} from '../src/components/codeRef/LocalCodeRefViewer';

jest.mock('@react-native-clipboard/clipboard', () => ({
  setString: jest.fn(),
}));

jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  const { Text } = require('react-native');
  return (props: { name: string }) => ReactLib.createElement(Text, null, props.name);
});

jest.mock('../src/context/ThemeContext', () => {
  const { lightColors } = require('../src/theme/appColors');
  return {
    useAppTheme: () => ({
      mode: 'light',
      isDark: false,
      colors: lightColors,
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

describe('Real streamChatV2Loop + React state + Provider frame-by-frame code-ref safety', () => {
  const beforePill =
    '<flops_ref kind="local_file_lines" title="before.py:1-2" path="/repo/before.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
  const leakedLiteral =
    '<flops_ref kind="local_file_lines" title="leaked.py:1-2" path="/repo/leaked.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
  const afterPill =
    '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';
  const cleanCard =
    '<flops_ref kind="local_file_lines" title="final.py:1-2" path="/repo/final.py" line_start="1" line_end="2" device_id="dev_1" display="card">def done():\n    return 42</flops_ref>';

  test('never exposes leaked inner literal during ambiguous streaming frames or disconnect/reconnect, keeps unambiguous streaming pill clickable, and unlocks final pills/cards only after real done', async () => {
    installHttpFetchMock();

    const frame1 = `先看 ${beforePill}\n\n`;
    const frame2 =
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">\n';
    const frame3 =
      '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card"><\u200b/flops_ref></flops_ref>\n';
    const frame4 = `const leaked = '${leakedLiteral}';\n`;
    const frame5 = `</flops_ref>\n\n最终独立 ${afterPill}\n\n${cleanCard}`;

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
            // 首次流：发送前 4 帧（含歧义内层 `<\u200b/flops_ref></flops_ref>` + leakedLiteral），随后模拟网络断开触发重连
            res.write(`data: ${JSON.stringify({ type: 'chat_v2_run', run_id: 'run-amb-1', _replay_from: 1 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame1, _replay_from: 2 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame2, _replay_from: 3 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame3, _replay_from: 4 })}\n\n`);
            res.write(`data: ${JSON.stringify({ content: frame4, _replay_from: 5 })}\n\n`);
            res.end(); // 流断开，无 done: true，触发 streamChatV2Loop subscribe_only 重连
          } else {
            // 重连流（subscribe_only + replay_from: 5）：补发外层真正 `</flops_ref>`、最终独立 pill、常规卡片，并以 done: true 真正结束
            res.write(`data: ${JSON.stringify({ content: frame5, _replay_from: 6 })}\n\n`);
            res.write(`data: ${JSON.stringify({ done: true, _replay_from: 7 })}\n\n`);
            res.end();
          }
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const session: Session = {
      user_id: 'alice',
      access_token: 'tok-alice',
      server_base_url: base,
    };

    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(
      async ({ path }) => makeReadResult({ content: `loaded:${path}\n` }),
    );
    const listDevices = jest.fn(async () => []);

    try {
      let acc = '';
      let isStreaming = true;
      let frameCount = 0;

      const renderCurrent = () =>
        render(
          <LocalCodeRefViewerProvider
            sessionOverride={session}
            readFile={readFile}
            listDevices={listDevices}
          >
            <MarkdownContent text={acc} isStreaming={isStreaming} />
          </LocalCodeRefViewerProvider>,
        );

      await streamChatV2Loop(
        session,
        'conv-amb-1',
        { tag: 'resume', run_id: 'run-amb-1' },
        (event) => {
          if ('content' in event && typeof event.content === 'string') {
            acc += event.content;
            frameCount += 1;
            renderCurrent();

            // 逐帧不变量：流进行中的每一帧，前置无歧义自闭合 before.py 始终可点，但 leaked.py 与 after.py 绝不暴露可点 pill，常规 card 亦等待流结束
            const pills = findHostByTestId(tree!.root, 'code-ref-pill');
            const labels = pills.map((p) => flattenText(p));
            expect(labels).toEqual([expect.stringContaining('before.py:1-2')]);
            expect(labels.some((l) => l.includes('leaked.py'))).toBe(false);
            expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
            expect(readFile).not.toHaveBeenCalled();

            if (frameCount === 4) {
              // 关键阻断帧（frame4）：内层 `<\u200b/flops_ref></flops_ref>` 后已出现 leakedLiteral，但原文保真且零误点
              expect(flattenText(tree!.root)).toContain(leakedLiteral);
            }
          }
          if ('done' in event && event.done === true) {
            isStreaming = false;
            renderCurrent();
          }
        },
      );

      // 确认真实走过断线重连（subscribe_only + replay_from）并收到 done: true
      expect(chatV2Calls).toBe(2);
      expect(serverBodies[1]).toMatchObject({ subscribe_only: true, replay_from: 5 });
      expect(isStreaming).toBe(false);

      // 流真正结束后：leaked.py 仍被外层严格匹配压制（0 误点），before.py 与 after.py 均可点，final.py 常规卡片正常渲染
      const finalPills = findHostByTestId(tree!.root, 'code-ref-pill');
      expect(finalPills).toHaveLength(2);
      expect(flattenText(finalPills[0])).toContain('before.py:1-2');
      expect(flattenText(finalPills[1])).toContain('after.py:9-10');
      expect(finalPills.some((p) => flattenText(p).includes('leaked.py'))).toBe(false);

      const finalCards = findHostByTestId(tree!.root, 'code-clip-card');
      expect(finalCards).toHaveLength(1);
      expect(flattenText(finalCards[0])).toContain('final.py:1-2');
      expect(flattenText(finalCards[0])).toContain('def done():');

      // 点击最终独立 pill：真实 Provider 仅读取 after.py
      act(() => finalPills[1].props.onPress());
      await flushMicrotasks();
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(readFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  test('aborted/disconnected stream without done stays conservatively locked until authoritative getConversation history replaces it, and account switch aborts in-flight read', async () => {
    installHttpFetchMock();

    const partialAmbiguous = [
      `前置 ${beforePill}`,
      '',
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
      '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card"><\u200b/flops_ref></flops_ref>',
      `leaked: ${leakedLiteral}`,
    ].join('\n');

    const authoritativeFinal = `${partialAmbiguous}\n</flops_ref>\n\n历史定稿 ${afterPill}`;

    const server = createServer((req, res) => {
      if (req.url?.endsWith('/chat_v2')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ content: partialAmbiguous, _replay_from: 1 })}\n\n`);
        // 故意不发 done 也不立即关闭，等待客户端 abort（模拟手动停止/流中断）
        req.on('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (req.url?.includes('/api/conversations/conv-abort-1')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'conv-abort-1',
            messages: [
              { role: 'user', _msg_id: 'u1', content: 'check' },
              { role: 'assistant', _msg_id: 'a1', content: authoritativeFinal },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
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
    const listDevices = jest.fn(async () => []);

    try {
      const ac = new AbortController();
      let acc = '';
      let streamDone = false;

      await streamChatV2Loop(
        sessionA,
        'conv-abort-1',
        { tag: 'resume', run_id: 'run-abort-1' },
        (event) => {
          if ('content' in event && typeof event.content === 'string') {
            acc += event.content;
            // 收到歧义前缀后立刻 abort（模拟用户手动停止/流中断，无 done: true）
            ac.abort();
          }
          if ('done' in event && event.done === true) {
            streamDone = true;
          }
        },
        ac.signal,
      );

      expect(streamDone).toBe(false);

      // 1. 流中断后落到本地消息（incompleteStream: !streamDone === true）→ 不靠超时解锁，leaked.py 仍绝对不可点
      render(
        <LocalCodeRefViewerProvider
          sessionOverride={sessionA}
          readFile={readFile}
          listDevices={listDevices}
        >
          <MarkdownContent text={acc} isStreaming={!streamDone} />
        </LocalCodeRefViewerProvider>,
      );
      let pills = findHostByTestId(tree!.root, 'code-ref-pill');
      expect(pills).toHaveLength(1);
      expect(flattenText(pills[0])).toContain('before.py:1-2');
      expect(flattenText(tree!.root)).toContain(leakedLiteral);

      // 2. 流式/中断态点击前置合法 before.py，随即切账号到 Bob → 立刻 abort 且清空查看器，过期响应不得写给 Bob
      act(() => pills[0].props.onPress());
      expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(1);
      expect(aliceSignal?.aborted).toBe(false);

      render(
        <LocalCodeRefViewerProvider
          sessionOverride={sessionB}
          readFile={readFile}
          listDevices={listDevices}
        >
          <MarkdownContent text={acc} isStreaming={!streamDone} />
        </LocalCodeRefViewerProvider>,
      );
      expect(aliceSignal?.aborted).toBe(true);
      expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);
      resolveAliceRead(makeReadResult({ content: 'ALICE_SECRET_LINE\n' }));
      await flushMicrotasks();
      expect(flattenText(tree!.root)).not.toContain('ALICE_SECRET_LINE');

      // 3. 历史权威回读（真实 getConversation）返回已定稿消息（isStreaming=false）→ leaked.py 仍被压制，after.py 恢复可点
      const { conversation } = await getConversation(sessionB, 'conv-abort-1', 40, false);
      const historyAssistantText = String(conversation.messages?.[1]?.content || '');
      render(
        <LocalCodeRefViewerProvider
          sessionOverride={sessionB}
          readFile={readFile}
          listDevices={listDevices}
        >
          <MarkdownContent text={historyAssistantText} isStreaming={false} />
        </LocalCodeRefViewerProvider>,
      );
      pills = findHostByTestId(tree!.root, 'code-ref-pill');
      expect(pills).toHaveLength(2);
      expect(flattenText(pills[0])).toContain('before.py:1-2');
      expect(flattenText(pills[1])).toContain('after.py:9-10');
      expect(pills.some((p) => flattenText(p).includes('leaked.py'))).toBe(false);

      act(() => pills[1].props.onPress());
      await flushMicrotasks();
      expect(readFile).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
      );
      act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());

      // 4. 流结束后仍本质不可区分（未闭合外层 + 仅内层未转义闭标签）→ 保守降级为原文，0 误点
      const postStreamStillAmbiguous = [
        '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
        '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card">inner</flops_ref>',
        `leaked: ${leakedLiteral}`,
      ].join('\n');
      render(
        <LocalCodeRefViewerProvider
          sessionOverride={sessionB}
          readFile={readFile}
          listDevices={listDevices}
        >
          <MarkdownContent text={postStreamStillAmbiguous} isStreaming={false} />
        </LocalCodeRefViewerProvider>,
      );
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(postStreamStillAmbiguous);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
