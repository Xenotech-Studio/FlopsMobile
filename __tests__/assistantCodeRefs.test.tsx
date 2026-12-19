import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  classifyCodeRefReadError,
  classifyLocalFileKind,
  clipDisplayCodeLine,
  decodeXmlAttrValue,
  formatCodeRefReadErrorMessage,
  isLikelyBinaryContent,
  isValidDeviceId,
  isValidLocalAbsPath,
  MAX_DISPLAY_LINE_CHARS,
  MAX_VIEWER_LINES,
  parseFlopsRefAttributes,
  parseRefMarkerBody,
  parseStrictLineNumber,
  stripLocalReadNavTail,
  tokenizeCodeLine,
  validateLocalFileLinesRef,
} from '../src/chat/assistantCodeRefs';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { LocalCodeRefViewerProvider, type CodeRefReadFileFn } from '../src/components/codeRef';
import { UserMessageContent } from '../src/chat/UserMessageContent';
import { CocoderApiError, readCocoderFile, type Session } from '../src/api';
import { clearHttpDebugLog, getHttpDebugLogLines } from '../src/utils/httpDebugLog';
import { darkColors, lightColors } from '../src/theme/appColors';

let mockThemeState = { isDark: false, colors: lightColors };

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
}));
jest.mock('react-native-argon2', () => jest.fn());
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => mockThemeState,
}));
jest.mock('../src/components/imageViewer', () => ({
  useImageViewer: () => ({ open: jest.fn(), openActions: jest.fn() }),
  filenameFromUrl: () => 'image.png',
  isSaveableUrl: () => true,
}));
jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  FlowDocAttachment: 'FlowDocAttachment',
}));
jest.mock('../src/components/UsageDetailModal', () => ({
  UsageDetailModal: () => null,
}));
jest.mock('@react-native-clipboard/clipboard', () => ({
  setString: jest.fn(),
}));
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');

let tree: Renderer.ReactTestRenderer | undefined;

const render = (node: React.ReactElement) => {
  act(() => {
    tree = Renderer.create(node);
  });
  return tree!;
};

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const findHostByTestId = (root: Renderer.ReactTestInstance, testID: string) =>
  root.findAll((n) => typeof n.type === 'string' && n.props?.testID === testID);

const flattenText = (node: Renderer.ReactTestInstance): string => {
  const parts: string[] = [];
  const walk = (el: Renderer.ReactTestInstance | string) => {
    if (typeof el === 'string') {
      parts.push(el);
      return;
    }
    for (const child of el.children) {
      walk(child as Renderer.ReactTestInstance | string);
    }
  };
  walk(node);
  return parts.join('');
};

const makeReadResult = (overrides: Record<string, unknown> = {}) => ({
  ok: true as const,
  content: 'line1\nline2\n',
  truncated: false,
  totalBytes: 12,
  totalLines: 20,
  startLine: 1,
  returnedLines: 2,
  ...overrides,
});

beforeEach(() => {
  mockThemeState = { isDark: false, colors: lightColors };
  (Clipboard.setString as jest.Mock).mockClear();
  clearHttpDebugLog();
});

afterEach(() => {
  if (tree) {
    act(() => tree!.unmount());
    tree = undefined;
  }
});

describe('assistantCodeRefs parser, Markdown-It plugin & validation', () => {
  test('parses screenshot payload verbatim without bolding __init__ or leaking raw XML', () => {
    const screenshotMsg =
      '当前实现不会把打散后的时间裁剪到序列范围内。代码见 ' +
      '<flops_ref kind="local_file_lines" title="__init__.py:197-203" ' +
      'path="/cloud/cloud-ssd1/.hololab/node/installed_packs/k4d/ftgspp-init@0.2.23/content/ftgspp/init/__init__.py" ' +
      'line_start="197" line_end="203" device_id="dev_f9b5840f0be74642adb9f2fdca4aeebc" display="inline" />。' +
      '\n\n对应初始化代码见 ' +
      '<flops_ref kind="local_file_lines" title="__init__.py:205-213" ' +
      'path="/cloud/cloud-ssd1/.hololab/node/installed_packs/k4d/ftgspp-init@0.2.23/content/ftgspp/init/__init__.py" ' +
      'line_start="205" line_end="213" device_id="dev_f9b5840f0be74642adb9f2fdca4aeebc" display="inline" />。';

    const readFile = jest.fn().mockResolvedValue(makeReadResult());

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={screenshotMsg} />
      </LocalCodeRefViewerProvider>,
    );

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(2);
    expect(flattenText(pills[0])).toContain('__init__.py:197-203');
    expect(flattenText(pills[1])).toContain('__init__.py:205-213');
    expect(pills[0].props.accessibilityRole).toBe('button');
    expect(pills[0].props.accessibilityLabel).toContain('__init__.py:197-203');

    const fullRendered = flattenText(tree!.root);
    expect(fullRendered).not.toContain('<flops_ref');
    expect(fullRendered).not.toContain('local_file_lines');
    expect(fullRendered).toContain('代码见');
    expect(fullRendered).toContain('。');
  });

  test('validates device_id, path, and line numbers strictly', () => {
    expect(isValidDeviceId('dev_f9b5840f0be74642adb9f2fdca4aeebc')).toBe(true);
    expect(isValidDeviceId('dev_shared@shared:owner_9')).toBe(true);
    expect(isValidDeviceId('')).toBe(false);
    expect(isValidDeviceId('dev with space')).toBe(false);
    expect(isValidDeviceId('dev/bad')).toBe(false);
    expect(isValidDeviceId('http://dev')).toBe(false);
    expect(isValidDeviceId('dev\n1')).toBe(false);

    expect(isValidLocalAbsPath('/cloud/a/__init__.py')).toBe(true);
    expect(isValidLocalAbsPath('/Users/dev/dir (1)/a & b.ts')).toBe(true);
    expect(isValidLocalAbsPath('C:\\repo\\src\\app.ts')).toBe(true);
    expect(isValidLocalAbsPath('\\\\server\\share\\file.py')).toBe(true);
    expect(isValidLocalAbsPath('relative/path.py')).toBe(false);
    expect(isValidLocalAbsPath('/repo/../etc/passwd')).toBe(false);
    expect(isValidLocalAbsPath('file:///etc/passwd')).toBe(false);
    expect(isValidLocalAbsPath('https://example.com/a.py')).toBe(false);
    expect(isValidLocalAbsPath('/')).toBe(false);
    expect(isValidLocalAbsPath('C:\\')).toBe(false);
    expect(isValidLocalAbsPath('/a/\0b.py')).toBe(false);

    expect(parseStrictLineNumber('1')).toBe(1);
    expect(parseStrictLineNumber('197')).toBe(197);
    expect(parseStrictLineNumber('0')).toBeNull();
    expect(parseStrictLineNumber('-5')).toBeNull();
    expect(parseStrictLineNumber('12abc')).toBeNull();
    expect(parseStrictLineNumber('1.5')).toBeNull();

    expect(
      validateLocalFileLinesRef({
        kind: 'local_file_lines',
        deviceId: 'dev_1',
        path: '/a/b.py',
        lineStart: '20',
        lineEnd: '10',
      }),
    ).toBeNull();

    expect(
      validateLocalFileLinesRef({
        kind: 'local_file_lines',
        deviceId: 'dev_1',
        path: '/a/b.py',
        lineStart: '42',
      }),
    ).toMatchObject({
      lineStart: 42,
      lineEnd: 42,
      display: 'inline',
      excerpt: null,
    });
  });

  test('decodes XML entities once and preserves parentheses and shared device ids', () => {
    expect(decodeXmlAttrValue('&amp;quot; &quot;hi&quot; &lt;a&gt;')).toBe('&quot; "hi" <a>');
    expect(parseFlopsRefAttributes('kind="local_file_lines" title="a &quot;b&quot;" begin')).toEqual({
      kind: 'local_file_lines',
      title: 'a "b"',
    });

    const msg =
      '见 <flops_ref kind="local_file_lines" title="foo(1).py:10-12" ' +
      'path="/Users/dev/dir (1)/foo(1).py" line_start="10" line_end="12" device_id="dev_shared@shared:owner_9" display="inline"/>。';

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn().mockResolvedValue(makeReadResult())}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('foo(1).py:10-12');
    expect(pills[0].props.accessibilityLabel).toContain('/Users/dev/dir (1)/foo(1).py:10-12');
  });

  test('handles card mode (with blank lines & mid-paragraph), empty card degradation, and legacy paired begin tags', () => {
    const msg = [
      '多行空行卡片：',
      '<flops_ref kind="local_file_lines" title="train.py:10-13" path="/repo/train.py" line_start="10" line_end="13" device_id="dev_1" display="card">def train():\n    x = 1\n\n    return 42</flops_ref>',
      '句中卡片前文 <flops_ref kind="local_file_lines" title="mid.py:1-2" path="/repo/mid.py" line_start="1" line_end="2" device_id="dev_1" display="card">a = 1\nb = 2</flops_ref> 句中卡片后文',
      '空卡片降级：<flops_ref kind="local_file_lines" title="empty.py:1-2" path="/repo/empty.py" line_start="1" line_end="2" device_id="dev_1" display="card"></flops_ref>',
      '<flops_ref kind="local_file_lines" title="legacy.py:5-8" path="/repo/legacy.py" line_start="5" line_end="8" device_id="dev_1" begin>OLD SNAPSHOT LINE 1\n\nOLD SNAPSHOT LINE 3</flops_ref>',
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(2);
    expect(flattenText(cards[0])).toContain('train.py:10-13');
    expect(flattenText(cards[0])).toContain('return 42');
    expect(flattenText(cards[1])).toContain('mid.py:1-2');

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(2);
    expect(flattenText(pills[0])).toContain('empty.py:1-2');
    expect(flattenText(pills[1])).toContain('legacy.py:5-8');

    const fullText = flattenText(tree!.root);
    expect(fullText).toContain('句中卡片前文');
    expect(fullText).toContain('句中卡片后文');
    expect(fullText).not.toContain('OLD SNAPSHOT');
  });

  test('follows Markdown-It syntax for nested list ~~~ fences, unclosed blockquote fences, and CRLF boundaries', () => {
    const literalTag =
      '<flops_ref kind="local_file_lines" title="lit.py:1-2" path="/repo/lit.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const literalCard =
      '<flops_ref kind="local_file_lines" title="litc.py:1-2" path="/repo/litc.py" line_start="1" line_end="2" device_id="dev_1" display="card">x = 1</flops_ref>';
    const literalMarker = '[[ref:/repo/litm.py:1-2:dev_1]]';

    // 1. 嵌套列表 ~~~ 围栏 + 后续引用不丢
    const nestedListMd = [
      '- 外层项',
      '  - 嵌套项',
      '    ~~~xml',
      `    ${literalTag}`,
      `    ${literalCard}`,
      `    ${literalMarker}`,
      '    ~~~',
      '',
      '嵌套列表后引用：<flops_ref kind="local_file_lines" title="after_list.py:3-4" path="/repo/after_list.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>',
    ].join('\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={nestedListMd} />
      </LocalCodeRefViewerProvider>,
    );
    let pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('after_list.py:3-4');
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain(literalTag);

    // 2. blockquote 内未显式闭合的 fence：离开 blockquote 自动闭合，后续引用绝不丢失
    const bqUnclosedFenceMd = [
      '> ```xml',
      `> ${literalTag}`,
      '',
      '引用块外真实引用：<flops_ref kind="local_file_lines" title="after_bq.py:5-6" path="/repo/after_bq.py" line_start="5" line_end="6" device_id="dev_1" display="inline"/>',
    ].join('\n');

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={bqUnclosedFenceMd} />
        </LocalCodeRefViewerProvider>,
      );
    });
    pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('after_bq.py:5-6');
    expect(flattenText(tree!.root)).toContain(literalTag);

    // 3. CRLF 边界：围栏闭合、缩进代码块、行内代码、后续真实引用与卡片
    const crlfMd =
      '```xml\r\n' +
      `${literalTag}\r\n` +
      '```\r\n\r\n' +
      `    ${literalTag}\r\n\r\n` +
      `行内代码：\`${literalTag}\` 与 \`\`${literalMarker}\`\`\r\n\r\n` +
      'CRLF后行内：<flops_ref kind="local_file_lines" title="after_crlf.py:7-8" path="/repo/after_crlf.py" line_start="7" line_end="8" device_id="dev_1" display="inline"/>\r\n\r\n' +
      '<flops_ref kind="local_file_lines" title="crlf_card.py:9-10" path="/repo/crlf_card.py" line_start="9" line_end="10" device_id="dev_1" display="card">line9\r\nline10</flops_ref>';

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={crlfMd} />
        </LocalCodeRefViewerProvider>,
      );
    });
    pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('after_crlf.py:7-8');
    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    expect(flattenText(cards[0])).toContain('crlf_card.py:9-10');
    expect(flattenText(tree!.root)).toContain(literalTag);
  });

  test('unclosed tags never swallow subsequent normal prose or valid cards; streaming tails degrade safely', () => {
    // 1. 未闭合 card 不吞后续普通正文，也不吞后续合法 card
    const unclosedThenValidCard = [
      '前文 <flops_ref kind="local_file_lines" title="broken.py:1-2" path="/repo/broken.py" line_start="1" line_end="2" device_id="dev_1" display="card">残缺未闭合片段',
      '中间普通正文必须完整保留',
      '<flops_ref kind="local_file_lines" title="good.py:10-12" path="/repo/good.py" line_start="10" line_end="12" device_id="dev_1" display="card">def ok():\n    return True</flops_ref>',
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={unclosedThenValidCard} />
      </LocalCodeRefViewerProvider>,
    );

    const incompletePills = findHostByTestId(tree!.root, 'code-ref-pill-degraded-incomplete_tag');
    expect(incompletePills).toHaveLength(1);
    expect(incompletePills[0].props.onPress).toBeUndefined();
    expect(incompletePills[0].props.accessibilityState).toEqual({ disabled: true });
    expect(flattenText(tree!.root)).toContain('中间普通正文必须完整保留');
    const validCards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(validCards).toHaveLength(1);
    expect(flattenText(validCards[0])).toContain('good.py:10-12');
    expect(flattenText(validCards[0])).toContain('return True');

    // 2. 流式半截 <flops_ref... 尾片安全降级为不可点占位，闭合后无缝恢复可点 pill
    const streamXmlChunk1 =
      '代码见 <flops_ref kind="local_file_lines" title="__init__.py:197-203" path="/cloud/__init__';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamXmlChunk1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    const tailDegraded = findHostByTestId(tree!.root, 'code-ref-pill-degraded-incomplete_tag');
    expect(tailDegraded).toHaveLength(1);
    expect(flattenText(tailDegraded[0])).toContain('__init__.py:197-203（引用未完成）');
    expect(flattenText(tree!.root)).not.toContain('<flops_ref');

    // 3. 流式半截 [[ref:... 尾片安全降级，闭合后（严格服务端 start-end 格式）变为可点 pill
    const streamMarkerChunk1 = '参考 [[ref:/repo/util.ts:5-';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamMarkerChunk1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill-degraded-incomplete_tag')).toHaveLength(1);

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text="参考 [[ref:/repo/util.ts:5-5:dev_1]]" />
        </LocalCodeRefViewerProvider>,
      );
    });
    const closedPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(closedPills).toHaveLength(1);
    expect(flattenText(closedPills[0])).toContain('util.ts:5');
  });

  test('bare [[ref:...]] marker syntax strictly aligns with server _parse_ref_marker_body', () => {
    expect(parseRefMarkerBody('/repo/app.py:42-42:dev_1')).toMatchObject({
      path: '/repo/app.py',
      lineStart: 42,
      lineEnd: 42,
      deviceId: 'dev_1',
    });
    expect(parseRefMarkerBody('C:\\repo\\app.ts:10-20:dev_win:card')).toMatchObject({
      path: 'C:\\repo\\app.ts',
      lineStart: 10,
      lineEnd: 20,
      deviceId: 'dev_win',
      display: 'inline',
    });
    expect(parseRefMarkerBody('/repo/app.py:10 - 20:dev_1:INLINE')).toMatchObject({
      lineStart: 10,
      lineEnd: 20,
      deviceId: 'dev_1',
    });

    // 与服务端一致：无 -end 单数字、倒序区间、相对路径、未知 mode、含冒号设备均拒绝（原样保留）
    expect(parseRefMarkerBody('/repo/app.py:42:dev_1')).toBeNull();
    expect(parseRefMarkerBody('/repo/app.py:20-10:dev_1')).toBeNull();
    expect(parseRefMarkerBody('relative/app.py:1-2:dev_1')).toBeNull();
    expect(parseRefMarkerBody('/repo/app.py:1-2:dev_1:popup')).toBeNull();
    expect(parseRefMarkerBody('/repo/app.py:1-2:dev_shared@shared:owner_9')).toBeNull();

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text="非法单行 [[ref:/repo/app.py:42:dev_1]] 与合法 [[ref:/repo/app.py:42-42:dev_1]]" />
      </LocalCodeRefViewerProvider>,
    );
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('app.py:42');
    expect(flattenText(tree!.root)).toContain('[[ref:/repo/app.py:42:dev_1]]');
  });

  test('safely degrades unknown ref kinds and invalid local_file_lines without allowing click', () => {
    const readFile = jest.fn();
    const msg = [
      '未知类型：<flops_ref kind="git_commit" title="abc1234" sha="abc1234"/>',
      '相对路径：<flops_ref kind="local_file_lines" title="bad.py:1-2" path="src/bad.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '越级路径：<flops_ref kind="local_file_lines" title="esc.py:1-2" path="/repo/../etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '非法行号：<flops_ref kind="local_file_lines" title="line.py:9-2" path="/repo/line.py" line_start="9" line_end="2" device_id="dev_1" display="inline"/>',
      '缺少设备：<flops_ref kind="local_file_lines" title="nodev.py:1-2" path="/repo/nodev.py" line_start="1" line_end="2" display="card">secret</flops_ref>',
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);

    const unknownPills = findHostByTestId(tree!.root, 'code-ref-pill-degraded-unknown_kind');
    expect(unknownPills).toHaveLength(1);
    expect(flattenText(unknownPills[0])).toContain('abc1234（暂不支持）');
    expect(unknownPills[0].props.onPress).toBeUndefined();
    expect(unknownPills[0].props.accessibilityState).toEqual({ disabled: true });

    const invalidPills = findHostByTestId(tree!.root, 'code-ref-pill-degraded-invalid_ref');
    expect(invalidPills).toHaveLength(4);
    for (const pill of invalidPills) {
      expect(pill.props.onPress).toBeUndefined();
      expect(pill.props.accessibilityRole).toBe('text');
      expect(pill.props.accessibilityState).toEqual({ disabled: true });
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  test('card-only message still renders copy toolbar and copies raw source', () => {
    const raw =
      '<flops_ref kind="local_file_lines" title="solo.py:1-2" path="/repo/solo.py" line_start="1" line_end="2" device_id="dev_1" display="card">print(1)\nprint(2)</flops_ref>';

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={raw} showCopyButton />
      </LocalCodeRefViewerProvider>,
    );

    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(1);
    const copyBtn = tree!.root.findByProps({ accessibilityLabel: '复制' });
    act(() => copyBtn.props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith(raw);
  });
});

describe('LocalCodeRefViewer session isolation, real binary/large-file limits & error handling', () => {
  const sessionA: Session = {
    user_id: 'alice',
    access_token: 'tok-alice',
    server_base_url: 'https://api.example.test',
  };
  const sessionB: Session = {
    user_id: 'bob',
    access_token: 'tok-bob',
    server_base_url: 'https://api.example.test',
  };

  test('logout and account switch immediately abort in-flight request, clear visible code, and discard stale old-account responses', async () => {
    let resolveAlice!: (value: any) => void;
    let capturedSignal: AbortSignal | undefined;
    const readFile = jest.fn<ReturnType<CodeRefReadFileFn>, Parameters<CodeRefReadFileFn>>(({ signal }) => {
      capturedSignal = signal;
      return new Promise((resolve) => {
        resolveAlice = resolve;
      });
    });
    const listDevices = jest.fn(async () => []);

    const msg =
      '<flops_ref kind="local_file_lines" title="secret.py:1-2" path="/repo/secret.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    // 1. Alice 发起读取，切到登出（null）→ 立即 abort 且清除查看器，延迟响应不得回写
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(1);
    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={null} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={msg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);

    resolveAlice(makeReadResult({ content: 'ALICE_SECRET_CODE = 123\n' }));
    await flushMicrotasks();
    expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);
    expect(flattenText(tree!.root)).not.toContain('ALICE_SECRET_CODE');

    // 2. Alice 已加载出代码 → 切账号到 Bob → 已显示代码立刻清空，旧请求也不能污染 Bob
    const fastRead = jest.fn().mockResolvedValue(makeReadResult({ content: 'ALICE_LOADED_SECRET = 999\n' }));
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={fastRead} listDevices={listDevices}>
          <MarkdownContent text={msg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(flattenText(tree!.root)).toContain('ALICE_LOADED_SECRET');

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionB} readFile={fastRead} listDevices={listDevices}>
          <MarkdownContent text={msg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);
    expect(flattenText(tree!.root)).not.toContain('ALICE_LOADED_SECRET');
  });

  test('rejects media/binary extensions before network and catches real extensionless binary safe_read_text output', async () => {
    expect(classifyLocalFileKind('/repo/pic.png')).toBe('image');
    expect(classifyLocalFileKind('/repo/doc.pdf')).toBe('pdf');
    expect(classifyLocalFileKind('/repo/clip.mp4')).toBe('video');
    expect(classifyLocalFileKind('/repo/weights.pt')).toBe('binary');
    expect(classifyLocalFileKind('/repo/.env')).toBe('text');
    expect(classifyLocalFileKind('/repo/icon.svg')).toBe('text');

    expect(isLikelyBinaryContent('\x7fELF\x02\x01\x01\x00\x00\x00')).toBe(true);
    expect(isLikelyBinaryContent('const SEP = "\x00";\nexport const ok = true;\n')).toBe(false);

    // 1. 已知二进制/图片扩展名在发起网络前即诚实报错（0 次 readFile 调用）
    const readFile = jest.fn();
    const listDevices = jest.fn(async () => []);
    const imgRefMsg =
      '<flops_ref kind="local_file_lines" title="pic.png:1-1" path="/repo/pic.png" line_start="1" line_end="1" device_id="dev_1" display="inline"/>';
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={imgRefMsg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).not.toHaveBeenCalled();
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }))).toContain('媒体或二进制格式');

    // 2. 无扩展名二进制文件（真实执行端 for_agent_vision=False 走 safe_read_text 返回 ok:true + ELF/控制字符）
    const readElf = jest.fn().mockResolvedValue(
      makeReadResult({
        content: '\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x01\x02\x03\x04',
        totalLines: 5,
        totalBytes: 81920,
      }),
    );
    const binRefMsg =
      '<flops_ref kind="local_file_lines" title="mybin:1-2" path="/usr/local/bin/mybin" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readElf} listDevices={listDevices}>
          <MarkdownContent text={binRefMsg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(readElf).toHaveBeenCalledTimes(1);
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }))).toContain('媒体或二进制格式');
    expect(findHostByTestId(tree!.root, 'code-ref-loaded')).toHaveLength(0);
  });

  test('honestly reports error when large file max_bytes truncation makes target line unreachable or partially cut off', async () => {
    // 1. 2.5MB 大文件第 40000 行超出执行端 200KB 头部窗口：returned_lines=0, truncated=true → 诚实报错
    const readUnreachable = jest.fn().mockResolvedValue(
      makeReadResult({
        content: '',
        truncated: true,
        totalBytes: 2_621_440,
        totalLines: 50_000,
        startLine: 39_985,
        returnedLines: 0,
      }),
    );
    const unreachableCard =
      '<flops_ref kind="local_file_lines" title="huge.log:40000-40005" path="/var/log/huge.log" line_start="40000" line_end="40005" device_id="dev_1" display="card">cached_line_40000</flops_ref>';

    const listDevices = jest.fn(async () => []);
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readUnreachable} listDevices={listDevices}>
        <MarkdownContent text={unreachableCard} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => tree!.root.findByProps({ testID: 'code-clip-card' }).props.onPress());
    await flushMicrotasks();

    const alert = tree!.root.findByProps({ testID: 'code-ref-error' });
    expect(alert.props.accessibilityRole).toBe('alert');
    expect(flattenText(alert)).toContain('超出远端单次读取字节上限');
    expect(flattenText(alert)).toContain('2.5 MB');
    expect(findHostByTestId(tree!.root, 'code-ref-loaded')).toHaveLength(0);
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-cached-snapshot' }))).toContain('历史快照，非设备实时内容');

    // 2. lineStart 可达但 lineEnd 被 200KB 窗口截断 → 展示已读部分并给出明确告警，隐藏向下展开
    const partialLines = Array.from({ length: 21 }, (_, i) => `row_${2980 + i}`).join('\n');
    const readPartial = jest.fn().mockResolvedValue(
      makeReadResult({
        content: partialLines,
        truncated: true,
        totalBytes: 350_000,
        totalLines: 8000,
        startLine: 2980,
        returnedLines: 21,
      }),
    );
    const partialMsg =
      '<flops_ref kind="local_file_lines" title="mid_huge.py:2995-3010" path="/repo/mid_huge.py" line_start="2995" line_end="3010" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readPartial} listDevices={listDevices}>
          <MarkdownContent text={partialMsg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    const warn = tree!.root.findByProps({ testID: 'code-ref-warning' });
    expect(flattenText(warn)).toContain('3001-3010');
    expect(flattenText(warn)).toContain('超出远端读取字节上限');
    expect(findHostByTestId(tree!.root, 'code-ref-expand-after')).toHaveLength(0);
  });

  test('caps extremely long lines and huge line ranges without freezing UI', async () => {
    const hugeLine = 'const x = "' + 'a'.repeat(4000) + '";';
    expect(tokenizeCodeLine(hugeLine, 'js')).toEqual([{ kind: 'plain', text: hugeLine }]);
    expect(clipDisplayCodeLine(hugeLine, MAX_DISPLAY_LINE_CHARS)).toMatchObject({
      clipped: true,
      originalLength: hugeLine.length,
    });

    const lines = [hugeLine, ...Array.from({ length: 250 }, (_, i) => `line_${i + 2}`)];
    const readHuge = jest.fn().mockResolvedValue(
      makeReadResult({
        content: lines.join('\n'),
        truncated: false,
        totalBytes: 15000,
        totalLines: 5000,
        startLine: 1,
        returnedLines: lines.length,
      }),
    );
    const hugeRangeMsg =
      '<flops_ref kind="local_file_lines" title="bundle.js:1-5000" path="/repo/bundle.js" line_start="1" line_end="5000" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readHuge} listDevices={jest.fn(async () => [])}>
        <MarkdownContent text={hugeRangeMsg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    expect(readHuge).toHaveBeenCalledWith(expect.objectContaining({ offset: 1, limit: MAX_VIEWER_LINES }));
    const warn = tree!.root.findByProps({ testID: 'code-ref-warning' });
    expect(flattenText(warn)).toContain(`最多展示 ${MAX_VIEWER_LINES} 行`);
    expect(flattenText(warn)).toContain(`按 ${MAX_DISPLAY_LINE_CHARS} 字符截断显示`);
    expect(flattenText(tree!.root)).toContain(`本行共 ${hugeLine.length} 字符，已截断显示`);
  });

  test('tapping inline pill loads context lines, strips nav tail, highlights target range, and supports copy', async () => {
    const readFile = jest.fn().mockResolvedValue(
      makeReadResult({
        content: 'a = 1\nb = 2\nc = 3\nd = 4\ne = 5\n\n[本次到第 5 行；全文共 5 行]',
        totalLines: 5,
        startLine: 1,
        returnedLines: 5,
      }),
    );
    const listDevices = jest.fn().mockResolvedValue([
      { deviceId: 'dev_1', deviceName: 'GPU-Node-01', online: true },
    ]);

    const msg =
      '<flops_ref kind="local_file_lines" title="small.py:2-3" path="/repo/small.py" line_start="2" line_end="3" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    expect(flattenText(tree!.root.findByProps({ testID: 'local-code-ref-viewer' }))).toContain('GPU-Node-01 (dev_1)');
    expect(flattenText(tree!.root)).not.toContain('[本次到第');
    expect(tree!.root.findByProps({ testID: 'code-ref-line-1' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-2' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-3' })).toBeTruthy();

    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-path' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith('/repo/small.py:2-3');

    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith('b = 2\nc = 3');

    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    expect(findHostByTestId(tree!.root, 'local-code-ref-viewer')).toHaveLength(0);
  });

  test.each([
    ['device offline', new CocoderApiError('Executor dev_off is offline', { status: 400 }), '目标设备离线或不可用'],
    ['permission denied', new CocoderApiError('Permission denied', { status: 403 }), '无权访问该设备或文件路径'],
    ['outside workspace', new CocoderApiError('Path is outside workspace root', { status: 200 }), '无权访问该设备或文件路径'],
    ['file not found', new CocoderApiError('File does not exist', { status: 404 }), '目标文件不存在'],
  ])('never pretends success on %s error and offers retry', async (_label, err, expectedMsg) => {
    const readFile = jest.fn().mockRejectedValue(err);
    const msg =
      '<flops_ref kind="local_file_lines" title="secret.py:1-5" path="/repo/secret.py" line_start="1" line_end="5" device_id="dev_off" display="inline"/>';

    const listDevices = jest.fn(async () => []);
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    const alert = tree!.root.findByProps({ testID: 'code-ref-error' });
    expect(alert.props.accessibilityRole).toBe('alert');
    expect(flattenText(alert)).toContain(expectedMsg);
    expect(findHostByTestId(tree!.root, 'code-ref-loaded')).toHaveLength(0);

    act(() => tree!.root.findByProps({ testID: 'code-ref-retry' }).props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  test('renders cleanly in both light and dark themes and supports UserMessageContent local_file_lines', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'const x = 1;\n' }));
    const msg =
      '行内 <flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    const listDevices = jest.fn(async () => []);
    mockThemeState = { isDark: false, colors: lightColors };
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const lightPillStyle = StyleSheet.flatten(findHostByTestId(tree!.root, 'code-ref-pill')[0].props.style);
    act(() => tree!.unmount());

    mockThemeState = { isDark: true, colors: darkColors };
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const darkPillStyle = StyleSheet.flatten(findHostByTestId(tree!.root, 'code-ref-pill')[0].props.style);
    expect(darkPillStyle.backgroundColor).not.toBe(lightPillStyle.backgroundColor);

    act(() => tree!.unmount());
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readFile} listDevices={listDevices}>
        <UserMessageContent
          content="看看 @app.ts:1-2"
          flopsRefs={[
            {
              key: 'local_file_lines:dev_1:/repo/app.ts:1-2',
              kind: 'local_file_lines',
              title: 'app.ts:1-2',
              mention_text: '@app.ts:1-2',
              source: { device_id: 'dev_1', path: '/repo/app.ts', line_start: 1, line_end: 2 },
            },
          ]}
        />
      </LocalCodeRefViewerProvider>,
    );
    const pill = tree!.root.findAllByType(Text).find((n) => n.props.children === '@app.ts:1-2');
    expect(pill?.props.accessibilityRole).toBe('button');
    act(() => pill!.props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev_1', path: '/repo/app.ts' }));
  });
});

describe('readCocoderFile API privacy (omitRequestBody + omitResponseBody) & error helpers', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('posts to /api/cocoder/read_file and never leaks code body or sensitive path to debug logs', async () => {
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-secret-123',
      server_base_url: 'https://api.example.test',
    };
    const sensitivePath = '/Users/private/secret_project/vault_keys.py';
    const sensitiveCode = 'SUPER_SECRET_API_VALUE = "do-not-log-this"';

    const makeJsonRes = (status: number, body: Record<string, unknown>) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      clone: () => ({ text: async () => JSON.stringify(body) }),
      json: async () => body,
    });

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        makeJsonRes(200, {
          ok: true,
          content: sensitiveCode,
          truncated: false,
          total_bytes: sensitiveCode.length,
          total_lines: 50,
          start_line: 10,
          returned_lines: 1,
        }),
      );
      global.fetch = mockFetch as unknown as typeof fetch;

      const res = await readCocoderFile(session, {
        deviceId: 'dev_1',
        path: sensitivePath,
        offset: 10,
        limit: 20,
      });

      expect(res).toEqual({
        ok: true,
        content: sensitiveCode,
        truncated: false,
        totalBytes: sensitiveCode.length,
        totalLines: 50,
        startLine: 10,
        returnedLines: 1,
        kind: undefined,
      });

      // 断言：调试日志缓存与 console 输出均不得泄露代码内容、敏感路径或 token
      const inAppDump = getHttpDebugLogLines().join('\n');
      const consoleDump = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
      ].join('\n');

      for (const dump of [inAppDump, consoleDump]) {
        expect(dump).toContain('[不打印请求体]');
        expect(dump).toContain('[不打印正文]');
        expect(dump).not.toContain(sensitiveCode);
        expect(dump).not.toContain(sensitivePath);
        expect(dump).not.toContain('tok-secret-123');
      }

      mockFetch.mockResolvedValueOnce(makeJsonRes(400, { detail: 'Executor dev_1 is offline' }));
      await expect(
        readCocoderFile(session, { deviceId: 'dev_1', path: sensitivePath }),
      ).rejects.toThrow('Executor dev_1 is offline');

      mockFetch.mockResolvedValueOnce(makeJsonRes(200, { ok: false, error: 'Permission denied' }));
      await expect(
        readCocoderFile(session, { deviceId: 'dev_1', path: sensitivePath }),
      ).rejects.toThrow('Permission denied');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('utility helpers strip nav tail and classify errors accurately', () => {
    expect(stripLocalReadNavTail('a\nb\n\n[本次到第 2 行，共 10 行]')).toBe('a\nb');
    expect(classifyCodeRefReadError(new CocoderApiError('Executor x is offline', { status: 400 }))).toBe(
      'executor-offline',
    );
    expect(classifyCodeRefReadError(new CocoderApiError('Forbidden', { status: 403 }))).toBe('not-accessible');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'executor-offline')).toContain('foo.py');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'file-too-large-unreachable')).toContain('超出远端单次读取字节上限');
  });
});
