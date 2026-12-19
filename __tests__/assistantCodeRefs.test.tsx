import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  classifyCodeRefReadError,
  classifyLocalFileKind,
  clipDisplayCodeLine,
  decodeXmlAttrValue,
  decodeXmlAttrValueStrict,
  formatCodeRefReadErrorMessage,
  isLikelyBinaryContent,
  isValidDeviceId,
  isValidLocalAbsPath,
  MAX_DISPLAY_LINE_CHARS,
  MAX_VIEWER_LINES,
  parseFlopsRefAttributes,
  parseLocalReadResult,
  parseRefMarkerBody,
  parseStrictLineNumber,
  stripLocalReadNavTail,
  tokenizeCodeLine,
  validateLocalFileLinesRef,
} from '../src/chat/assistantCodeRefs';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { stableMarkdownTree } from '../src/components/stableMarkdownTree';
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
  content: 'line1\nline2',
  truncated: false,
  totalBytes: 11,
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

  test('strictly rejects duplicate attributes, conflicting device attrs, invalid display values, and malformed/bare XML entities', () => {
    // 1. 严格 XML 实体校验：合法 5 种实体通过，裸 `&` 或残缺/未知实体一律拒绝
    expect(decodeXmlAttrValueStrict('a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;')).toBe(
      'a & b < c > d "e" \'f\'',
    );
    expect(decodeXmlAttrValueStrict('a & b')).toBeNull();
    expect(decodeXmlAttrValueStrict('/repo/a&amp/b.py')).toBeNull();
    expect(decodeXmlAttrValueStrict('/repo/a&lt/b.py')).toBeNull();
    expect(decodeXmlAttrValueStrict('/repo/a&foo;/b.py')).toBeNull();

    // 2. 属性名必须唯一，且禁止 device_id/executor_id 并存、重复 begin、非法 display
    expect(
      parseFlopsRefAttributes(
        ' kind="local_file_lines" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="2" device_id="dev_1"',
      ),
    ).toBeNull();
    expect(
      parseFlopsRefAttributes(
        ' kind="local_file_lines" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" executor_id="dev_2"',
      ),
    ).toBeNull();
    expect(
      parseFlopsRefAttributes(
        ' kind="local_file_lines" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" begin begin',
      ),
    ).toBeNull();
    expect(
      parseFlopsRefAttributes(
        ' kind="local_file_lines" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" display="modal"',
      ),
    ).toBeNull();
    expect(
      parseFlopsRefAttributes(
        ' kind="local_file_lines" path="/repo/a&amp/b.py" line_start="1" line_end="2" device_id="dev_1" display="inline"',
      ),
    ).toBeNull();

    // 3. 在实际 MarkdownContent 中渲染：重复 path 与残缺实体绝不可点击，且逐字符原文保真
    const malformedTags = [
      '重名：<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '残缺实体：<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a&amp/b.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '裸and：<flops_ref kind="local_file_lines" title="a&b.py:1-2" path="/repo/a&b.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '冲突设备：<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" executor_id="dev_2" display="inline"/>',
    ];
    const readFile = jest.fn();
    for (const sample of malformedTags) {
      render(
        <LocalCodeRefViewerProvider readFile={readFile}>
          <MarkdownContent text={sample} />
        </LocalCodeRefViewerProvider>,
      );
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  test('renders unambiguous clean display="card" (single-line, multi-line, cross-paragraph blank lines, mid-paragraph, JS backticks), empty card, and legacy paired begin tags', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'def train():\n    x = 1' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    const msg = [
      '跨段空行卡片：',
      '<flops_ref kind="local_file_lines" title="train.py:10-13" path="/repo/train.py" line_start="10" line_end="13" device_id="dev_1" display="card">def train():\n    x = 1\n\nreturn 42</flops_ref>',
      '句中卡片前文 <flops_ref kind="local_file_lines" title="mid.ts:1-2" path="/repo/mid.ts" line_start="1" line_end="2" device_id="dev_1" display="card">const s = `hi ${x}`;\n    return s;</flops_ref> 句中卡片后文',
      '空卡片降级：<flops_ref kind="local_file_lines" title="empty.py:1-2" path="/repo/empty.py" line_start="1" line_end="2" device_id="dev_1" display="card"></flops_ref>',
      '<flops_ref kind="local_file_lines" title="legacy.py:5-8" path="/repo/legacy.py" line_start="5" line_end="8" device_id="dev_1" begin>OLD SNAPSHOT LINE 1\n\nOLD SNAPSHOT LINE 3</flops_ref>',
      '含图片不串位：![图](https://example.test/a.png) <flops_ref kind="local_file_lines" title="after_img.py:1-2" path="/repo/after_img.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(2);
    expect(flattenText(cards[0])).toContain('train.py:10-13');
    expect(flattenText(cards[0])).toContain('def train():');
    expect(flattenText(cards[0])).toContain('return 42');
    expect(flattenText(cards[1])).toContain('mid.ts:1-2');
    expect(flattenText(cards[1])).toContain('const s = `hi ${x}`;');

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(3);
    expect(flattenText(pills[0])).toContain('empty.py:1-2');
    expect(flattenText(pills[1])).toContain('legacy.py:5-8');
    expect(flattenText(pills[2])).toContain('after_img.py:1-2');

    const fullText = flattenText(tree!.root);
    expect(fullText).toContain('句中卡片前文');
    expect(fullText).toContain('句中卡片后文');
    expect(fullText).not.toContain('OLD SNAPSHOT');

    // 点击干净卡片应调用真实 readFile 打开目标文件
    act(() => tree!.root.findAllByProps({ testID: 'code-clip-card' })[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev_1', path: '/repo/train.py' }));
  });

  test('follows native Markdown-It syntax for nested list ~~~ / ``` fences, blockquote fences, 4-space indented code, escapes, and CRLF boundaries', () => {
    const literalTag =
      '<flops_ref kind="local_file_lines" title="lit.py:1-2" path="/repo/lit.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const literalCard =
      '<flops_ref kind="local_file_lines" title="litc.py:1-2" path="/repo/litc.py" line_start="1" line_end="2" device_id="dev_1" display="card">x = 1</flops_ref>';
    const literalMarker = '[[ref:/repo/litm.py:1-2:dev_1]]';

    // 1. 嵌套列表 ~~~ 与 ``` 围栏 + 后续合法自闭合引用不丢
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

    // 3. CRLF 边界 + 4 空格缩进代码块 + 行内反引号 + 反斜杠转义 `\<flops_ref` + 干净 CRLF card
    const crlfMd =
      '```xml\r\n' +
      `${literalTag}\r\n` +
      '```\r\n\r\n' +
      `    ${literalTag}\r\n\r\n` +
      `行内代码：\`${literalTag}\` 与 \`\`${literalMarker}\`\` 与转义 \\${literalTag}\r\n\r\n` +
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
    const crlfCards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(crlfCards).toHaveLength(1);
    expect(flattenText(crlfCards[0])).toContain('crlf_card.py:9-10');
    expect(flattenText(tree!.root)).toContain(literalTag);
  });

  test('whole-message suppression protects cross-paragraph/oversized/streaming unclosed paired cards from false inner clicks, and streaming completion upgrades cleanly', () => {
    const innerSelfClosing =
      '<flops_ref kind="local_file_lines" title="inner.py:1-2" path="/repo/inner.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const afterPill =
      '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';

    // 1. 流式未闭合成对 card（跨段且含内层自闭合字面）：整段进入未闭合抑制态，绝不把 inner.py 误渲染为可点 pill，保留跨段空行与原文
    const streamingUnclosedCrossPara = [
      '前文 <flops_ref kind="local_file_lines" title="outer.tsx:1-5" path="/repo/outer.tsx" line_start="1" line_end="5" device_id="dev_1" display="card">const a = "__init__ &amp; 1";',
      `const literal = '${innerSelfClosing}';`,
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={streamingUnclosedCrossPara} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    const renderedStream = flattenText(tree!.root);
    expect(renderedStream).toContain('const a = "__init__ &amp; 1";');
    expect(renderedStream).toContain(innerSelfClosing);

    // 2. 跨段成对 card 闭合但摘录含内层自闭合字面 → 整个 [open..close] 跨段抑制（0 误点 inner.py、保留 2 段落），但闭标签之后的 after.py 正常可点！
    const closedCrossParaAmbiguous = `${streamingUnclosedCrossPara}</flops_ref>\n\n闭标签后 ${afterPill}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={closedCrossParaAmbiguous} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsAfterClosed = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterClosed).toHaveLength(1);
    expect(flattenText(pillsAfterClosed[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(innerSelfClosing);

    // 3. 超限（>16 行）成对 card 摘录内含自闭合字面 → 超限退化保留原文且禁止摘录内 inner.py 误点，闭标签后 after.py 正常可点！
    const twentyLinesWithInner = [
      ...Array.from({ length: 10 }, (_, i) => `row_${i}`),
      `const inner = '${innerSelfClosing}';`,
      ...Array.from({ length: 10 }, (_, i) => `row_${i + 11}`),
    ].join('\n');
    const oversizedWithInner =
      `<flops_ref kind="local_file_lines" title="big.tsx:1-21" path="/repo/big.tsx" line_start="1" line_end="21" device_id="dev_1" display="card">${twentyLinesWithInner}</flops_ref>\n\n超限后 ${afterPill}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={oversizedWithInner} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsAfterOversized = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterOversized).toHaveLength(1);
    expect(flattenText(pillsAfterOversized[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain('row_0');
    expect(flattenText(tree!.root)).toContain('row_20');
    expect(flattenText(tree!.root)).toContain(innerSelfClosing);

    // 4. 流式干净 card 补全：未闭合期间逐字符原文保真，收到 `</flops_ref>` 后无缝渲染为可点 CodeClipCard
    const streamCardPart1 =
      '<flops_ref kind="local_file_lines" title="live.py:1-2" path="/repo/live.py" line_start="1" line_end="2" device_id="dev_1" display="card">def __init__():\n    return 1';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamCardPart1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(streamCardPart1);

    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={`${streamCardPart1}</flops_ref>`} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const liveCards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(liveCards).toHaveLength(1);
    expect(flattenText(liveCards[0])).toContain('live.py:1-2');
    expect(flattenText(liveCards[0])).toContain('def __init__():');

    // 5. 流式半截 <flops_ref... 尾片（含 __init__ 与 &amp;）与 [[ref:... 尾片逐字符保真，闭合后无缝恢复可点 pill
    const streamXmlChunk1 =
      '代码见 <flops_ref kind="local_file_lines" title="__init__.py &amp; 197-203" path="/cloud/__init__';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamXmlChunk1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(streamXmlChunk1);

    const streamXmlClosed =
      '代码见 <flops_ref kind="local_file_lines" title="__init__.py:197-203" path="/cloud/__init__.py" line_start="197" line_end="203" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamXmlClosed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(1);
    expect(flattenText(findHostByTestId(tree!.root, 'code-ref-pill')[0])).toContain('__init__.py:197-203');

    const streamMarkerChunk1 = '参考 [[ref:/repo/__init__.py &amp; util.ts:5-';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={streamMarkerChunk1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(streamMarkerChunk1);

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

  test('unclosed/malformed <flops_ref prefixes conservatively shield subsequent potential nested refs while preserving 100% raw text and keeping preceding/standalone refs clickable', () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult());
    const listDevices = jest.fn(async () => []);
    const validPill =
      '<flops_ref kind="local_file_lines" title="ok.py:1-2" path="/repo/ok.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    // Case 1: 同行未闭合引号前缀 + 中间普通正文 + 潜在嵌套 <flops_ref .../> + 尾文：
    // 未确定结束前保守屏蔽后续潜在嵌套目标（0 误点），且全文逐字符保真不吞正文
    const sameLineWithProse =
      `前文 <flops_ref kind="local_file_lines" path="/a/b.py 中间正文必须保留 ${validPill} 尾文`;

    render(
      <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={sameLineWithProse} />
      </LocalCodeRefViewerProvider>,
    );

    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(sameLineWithProse);

    // Case 2: 同行未闭合引号紧贴潜在嵌套 <flops_ref .../>：同样保守屏蔽且原文逐字符保真
    const adjacentTags =
      '前缀<flops_ref kind="local_file_lines" path="/a/b.py' +
      '<flops_ref kind="local_file_lines" title="next.py:3-4" path="/repo/next.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={adjacentTags} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(adjacentTags);

    // Case 3: 同行未闭合引号 + 含引号正文 + 潜在嵌套 [[ref:...]]：保守屏蔽且保留全部原文
    const withQuotedProseAndMarker =
      '前 <flops_ref kind="local_file_lines" title="unclosed 说着"你好" [[ref:/repo/ok.py:5-6:dev_1]] 尾';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={withQuotedProseAndMarker} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(withQuotedProseAndMarker);

    // Case 4: 位于疑似未闭合前缀之前的常规自闭合引用仍正常可点，未闭合尾片保真不丢字
    const validBeforeBrokenTail = `先看 ${validPill} 再看 <flops_ref kind="local_file_lines" path="/a/b.py 未闭合尾文`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={validBeforeBrokenTail} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const pills4 = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills4).toHaveLength(1);
    expect(flattenText(pills4[0])).toContain('ok.py:1-2');
    expect(flattenText(tree!.root)).toContain('<flops_ref kind="local_file_lines" path="/a/b.py 未闭合尾文');
    expect(readFile).not.toHaveBeenCalled();
  });

  test('malformed/unclosed <flops_ref and [[ref: tags preserve 100% original text without partial swallowing, and streaming completes cleanly', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult());
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    // 1. 无引号非法属性带闭合 `>`：整段原样展示，绝不吞删 `keep this text` 或 `after`
    const unquotedAttrWithGt = '<flops_ref title=unfinished keep this text > after';
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={unquotedAttrWithGt} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(unquotedAttrWithGt);

    // 2. 未闭合 `[[ref:` 后跟普通文字：整段原样展示，绝不吞删 `keep this text`
    const unclosedMarkerWithProse = '[[ref:/repo/test:1- keep this text';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={unclosedMarkerWithProse} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(unclosedMarkerWithProse);

    // 3. 行尾残缺带引号属性 & 含下划线正文：整段原样保留，不吞字也不被 `_` 误触发斜体
    const unfinishedEol = 'intro <flops_ref title="unfinished keep_this_text';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={unfinishedEol} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(unfinishedEol);

    // 4. 裸 `<flops_ref keep this text`：整段原样保留
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text="intro <flops_ref keep this text" />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(flattenText(tree!.root)).toBe('intro <flops_ref keep this text');

    // 5. 流式逐步补全：未完成期间零丢字，闭合后无缝恢复为完整可点击 pill
    const streamChunk1 =
      'intro <flops_ref kind="local_file_lines" title="unfinished keep this text';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={streamChunk1} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(flattenText(tree!.root)).toContain('keep this text');
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);

    const streamDone =
      'intro <flops_ref kind="local_file_lines" title="unfinished keep this text" path="/repo/My App/main.py" line_start="1" line_end="5" device_id="dev_1" display="inline"/> 后续正文';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={streamDone} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('main.py:1-5');
    expect(flattenText(tree!.root)).toContain('intro');
    expect(flattenText(tree!.root)).toContain('后续正文');

    act(() => pills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/My App/main.py' }),
    );
  });

  test('never builds wrong click targets for escaped close tags, list fences, indented code, unknown/invalid paired bodies, or malformed __init__ &amp; attributes', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'const ok = 1;\nconst two = 2;' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    const cleanInline =
      '<flops_ref kind="local_file_lines" title="ok.py:5-6" path="/repo/ok.py" line_start="5" line_end="6" device_id="dev_mac" display="inline"/>';

    // 1. 反斜杠转义闭标签 `\</flops_ref>`：绝不误生成外层可点卡片，整段保守进入未闭合抑制态且保留原文
    const escapedClose =
      '前文 <flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_mac" display="card">broken \\</flops_ref> 后文';
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={escapedClose} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(escapedClose);

    // 2. 列表嵌套围栏（`- ```xml`）与 4 空格缩进代码块里的 `</flops_ref>`：绝不误借用生成外层卡片，围栏/缩进块保持原生，
    //    按方案 A 取舍未闭合外层之后同消息后续 pill 一并保守退化为纯文本（零错误点击目标）
    const listFenceBorrowed = [
      '<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_mac" display="card">未闭合外层',
      '',
      '- 列表项',
      '  ```xml',
      '  </flops_ref>',
      '  ```',
      '',
      `列表后正文 ${cleanInline}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={listFenceBorrowed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain('列表项');
    expect(flattenText(tree!.root)).toContain('</flops_ref>');
    expect(flattenText(tree!.root)).toContain('列表后正文');

    const indentedCodeBorrowed = [
      '<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_mac" display="card">未闭合外层',
      '',
      '    </flops_ref>',
      '',
      `缩进代码后正文 ${cleanInline}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={indentedCodeBorrowed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain('</flops_ref>');
    expect(flattenText(tree!.root)).toContain('缩进代码后正文');

    // 3. 残缺属性含 `__init__` 与 `&amp;`：逐字符保真，不被 Markdown emphasis/entity 再解析
    const rawAttrWithUnderscoreAndEntity = 'intro <flops_ref title="__init__.py &amp; unfinished';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={rawAttrWithUnderscoreAndEntity} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(rawAttrWithUnderscoreAndEntity);

    // 4. 未知 kind 成对标签与无效 local_file_lines 成对标签：绝不吞 body，逐字符完整保真
    const unknownPaired =
      '<flops_ref kind="git_commit" title="abc1234" sha="abc1234">IMPORTANT_COMMIT_BODY __init__ &amp; details</flops_ref>';
    const invalidPaired =
      '<flops_ref kind="local_file_lines" title="bad.py:1-2" path="src/bad.py" line_start="1" line_end="2" device_id="dev_mac" display="card">IMPORTANT_INVALID_BODY __init__ &amp; x</flops_ref>';
    for (const sample of [unknownPaired, invalidPaired]) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }

    // 5. 合法 card 摘录含字面开标签 / 自闭合 `<flops_ref .../>` / 17 枚服务端转义配对标签：
    //    全量安全退化为逐字符原文，零错误点击目标（绝不把内层自闭合字面误点成 inner.py pill）
    const cardWithLiteralOpen =
      '<flops_ref kind="local_file_lines" title="parser.ts:10-12" path="/repo/parser.ts" line_start="10" line_end="12" device_id="dev_mac" display="card">const openLiteral = \'<flops_ref kind="local_file_lines" title="inner.py:1-2" path="/repo/inner.py" line_start="1" line_end="2" device_id="dev_1" display="card">\';\nreturn openLiteral;</flops_ref>';
    const cardWithSelfClosing =
      '<flops_ref kind="local_file_lines" title="sampleRefCode.tsx:1-2" path="/repo/sampleRefCode.tsx" line_start="1" line_end="2" device_id="dev_mac" display="card">const inlineTag =\n  \'<flops_ref kind="local_file_lines" title="inner.py:1-2" path="/repo/inner.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>\';</flops_ref>';
    const seventeenEscaped = Array.from(
      { length: 17 },
      (_, i) =>
        `<flops_ref kind="local_file_lines" title="t${i}.py:1-1" path="/repo/t${i}.py" line_start="1" line_end="1" device_id="dev_1" display="card">v${i}<\u200b/flops_ref>`,
    ).join(' ');
    const cardWith17Escaped =
      `<flops_ref kind="local_file_lines" title="many17.ts:1-1" path="/repo/many17.ts" line_start="1" line_end="1" device_id="dev_mac" display="card">${seventeenEscaped}</flops_ref>`;

    for (const sample of [cardWithLiteralOpen, cardWithSelfClosing, cardWith17Escaped]) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }

    // 6. 行内反引号 `` `</flops_ref>` `` 不被外层未闭合标签借用，整段原文保留
    const inlineBacktickClose =
      '前文 <flops_ref kind="local_file_lines" title="wrong_outer.py:1-2" path="/repo/wrong_outer.py" line_start="1" line_end="2" device_id="dev_mac" display="card">说明写法是 `</flops_ref>` 后续正文';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={inlineBacktickClose} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(inlineBacktickClose);
    expect(readFile).not.toHaveBeenCalled();
  });

  test('preserves valid server-serialized tags whose path or title contains literal [[ref:, while keeping same-line broken-quote protection', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'def main():\n    pass' }));
    const listDevices = jest.fn(async () => []);

    // 真实服务端 backend/agent/conversation_system/message_normalize.py::_flops_ref_assistant_attrs 输出样本
    const serverInlineWithMarker =
      '<flops_ref kind="local_file_lines" title="[[ref:demo]]/app.py:1-2" path="/repo/[[ref:demo]]/app.py" line_start="1" line_end="2" device_id="dev_mac" display="inline"/>';
    const serverCardWithMarker =
      '<flops_ref kind="local_file_lines" title="[[ref:bad]]/view.tsx:10-12" path="/repo/[[ref:bad]]/view.tsx" line_start="10" line_end="12" device_id="dev_mac" display="card">const x = 1;</flops_ref>';

    render(
      <LocalCodeRefViewerProvider sessionOverride={{ user_id: 'u1', access_token: 't1', server_base_url: 'https://api.example.test' }} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={`见 ${serverInlineWithMarker} 说明\n\n${serverCardWithMarker}`} />
      </LocalCodeRefViewerProvider>,
    );

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('app.py:1-2');
    // 干净服务端序列化 card（path/title 含字面 [[ref:）完整渲染可点击 CodeClipCard
    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    expect(flattenText(cards[0])).toContain('view.tsx:10-12');

    // 点击含字面 [[ref: 路径的合法 pill：真实传入完整路径
    act(() => pills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'dev_mac', path: '/repo/[[ref:demo]]/app.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());

    // 同一行坏开标签前缀后紧跟潜在嵌套引用：保守屏蔽且全文原样保留不丢字
    const mixedLine = `前文 <flops_ref kind="local_file_lines" path="/broken/a.py 正文保留 ${serverInlineWithMarker} 尾文`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={mixedLine} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(mixedLine);

    // 流式尾片：含 [[ref: 属性且未闭合时保留完整原文不丢字
    const streamingWithClosedMarkerAttr =
      '流式 <flops_ref kind="local_file_lines" title="[[ref:demo]]/app.py:1-2" path="/repo/[[ref:demo]]/app.py" line_st';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={streamingWithClosedMarkerAttr} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(streamingWithClosedMarkerAttr);

    // 已闭合含 [[ref: 的 title 后跟未闭合 path + 正文 + 潜在嵌套 [[ref:...]]：保守屏蔽且不丢正文
    const closedMarkerThenBrokenQuote =
      '前 <flops_ref kind="local_file_lines" title="[[ref:demo]]/a.py:1-2" path="/broken/a.py 正常文字 [[ref:/repo/ok.py:5-6:dev_1]] 尾';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={closedMarkerThenBrokenQuote} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(closedMarkerThenBrokenQuote);
  });

  test('never loses inner-click protection on >8192-char server-serialized opening tags (e.g. 1876-char escaped path -> 9407 chars) or multiline outer attributes in real Provider', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'const ok = 1;\n' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    const innerLiteral =
      '<flops_ref kind="local_file_lines" title="inner.py:1-2" path="/repo/inner.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const afterStandalone =
      '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';

    // 1. 复现真实服务端 `_flops_ref_attr_escape` 序列化：1876 字符路径含引号/转义后开标签总长 ~9407 (>8192)
    const rawLongPath = '/repo/' + '"&'.repeat(935); // 6 + 1870 = 1876 chars
    expect(rawLongPath.length).toBe(1876);
    const escapeAttr = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const escapedPath = escapeAttr(rawLongPath);
    const oversizedOpenTag = `<flops_ref kind="local_file_lines" title="long.py:1-2" path="${escapedPath}" line_start="1" line_end="2" device_id="dev_1" display="card">`;
    expect(oversizedOpenTag.length).toBeGreaterThan(8192);

    // 1a. 真实服务端 9407 字符（>8192）合法属性已闭合卡片内含字面自闭合：
    //     外层本身超限降级原文且彻底屏蔽内层自闭合（0 card、0 inner pill），外层闭合后独立 after.py 恢复可点并触发真实 Provider
    const oversizedClosed = `${oversizedOpenTag}const s = '${innerLiteral}';</flops_ref>\n\n独立后文 ${afterStandalone}`;
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={oversizedClosed} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsAfterOversizedClosed = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterOversizedClosed).toHaveLength(1);
    expect(flattenText(pillsAfterOversizedClosed[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(oversizedOpenTag);
    expect(flattenText(tree!.root)).toContain(innerLiteral);
    expect(readFile).not.toHaveBeenCalled();

    act(() => pillsAfterOversizedClosed[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 1a-2. 超长但存在重复 path 的不可信外层：仍保守压制至文末（0 pill、0 读取）
    const oversizedDupPathClosed = `<flops_ref kind="local_file_lines" title="long.py:1-2" path="${escapedPath}" path="/etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="card">${innerLiteral}</flops_ref>\n\n${afterStandalone}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={oversizedDupPathClosed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(oversizedDupPathClosed);
    expect(readFile).not.toHaveBeenCalled();

    // 1b. 超长未闭合外层（流式截断）内含字面自闭合：全量屏蔽至文末（0 pill、0 读取、原文不丢）
    const oversizedUnclosed = `${oversizedOpenTag}const s = '${innerLiteral}';`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={oversizedUnclosed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(oversizedUnclosed);
    expect(readFile).not.toHaveBeenCalled();

    // 1c. 超长自闭合 `<flops_ref .../>`（已可靠证明结束于 `/>`）：本身不可点且原文保真，后续独立常规自闭合仍可点击触发 Provider
    const oversizedSelfClosing = `<flops_ref kind="local_file_lines" title="long.py:1-2" path="${escapedPath}" line_start="1" line_end="2" device_id="dev_1" display="inline"/> 后续 ${afterStandalone}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={oversizedSelfClosing} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const pillsAfterOversizedSelf = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterOversizedSelf).toHaveLength(1);
    expect(flattenText(pillsAfterOversizedSelf[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(escapedPath);
    act(() => pillsAfterOversizedSelf[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 2. 外层成对开标签属性换行（同段 `>`、跨空行、未闭合）：不可信外层全部保守压制至文末，Provider 零误读，原文完整保留
    const multilineClosed = [
      '<flops_ref kind="local_file_lines"',
      '  title="outer.py:1-2"',
      '  path="/repo/outer.py"',
      '  line_start="1" line_end="2" device_id="dev_1" display="card">',
      `const s = '${innerLiteral}';`,
      '</flops_ref>',
      '',
      `换行后独立 ${afterStandalone}`,
    ].join('\n');
    const multilineBlankClosed =
      `<flops_ref kind="local_file_lines"\n\n  path="/repo/outer.py" display="card">\n${innerLiteral}\n</flops_ref>`;
    const multilineUnclosed =
      `<flops_ref kind="local_file_lines"\n  path="/repo/outer.py" display="card">\n${innerLiteral}`;
    for (const sample of [multilineClosed, multilineBlankClosed, multilineUnclosed]) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  test('tracks nesting depth and conservatively shields untrusted outers so inner </flops_ref> never leaks subsequent literal refs', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'const safe = true;\n' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    const leakedLiteral =
      '<flops_ref kind="local_file_lines" title="leaked.py:1-2" path="/repo/leaked.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const afterIndependent =
      '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';

    // 1. 复现序列 1a：外层成对内嵌套内层成对，内层 </flops_ref> 之后紧跟外层残余摘录中的字面自闭合，最后才是外层 </flops_ref>
    const nestedBalanced = [
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
      'outer_line_1',
      '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card">nested_body</flops_ref>',
      `const leaked = '${leakedLiteral}';`,
      '</flops_ref>',
      '',
      `外层闭合后独立 ${afterIndependent}`,
    ].join('\n');

    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={nestedBalanced} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsBalanced = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsBalanced).toHaveLength(1);
    expect(flattenText(pillsBalanced[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(leakedLiteral);
    expect(readFile).not.toHaveBeenCalled();

    // 点击外层闭合后的独立 pill：真实 Provider 只读 after.py，绝不读 leaked.py
    act(() => pillsBalanced[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 2. 复现序列 1b：嵌套畸形内层开标签（<flops_ref bad>...</flops_ref>）或流式尚未收到外层 </flops_ref> → 深度未归 0，保守屏蔽至文末
    const nestedMalformedInnerClosed = [
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
      '<flops_ref path="/bad" path="/dup">inner</flops_ref>',
      `leaked: ${leakedLiteral}`,
      '</flops_ref>',
      '',
      `独立 ${afterIndependent}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={nestedMalformedInnerClosed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsAfterNestedBadInner = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterNestedBadInner).toHaveLength(1);
    expect(flattenText(pillsAfterNestedBadInner[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(leakedLiteral);

    // 流式尚未到达外层 </flops_ref>：深度仍为 1，整段抑制至文末
    const nestedStreamingUnclosed = [
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
      '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card">nested_body</flops_ref>',
      `const leaked = '${leakedLiteral}';`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={nestedStreamingUnclosed} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(nestedStreamingUnclosed);

    // 3. 复现序列 1c：不可信外层（重复 path）内嵌内层闭标签或字面 </flops_ref> + leakedLiteral + 外层 </flops_ref> → 保守屏蔽至文末
    const untrustedOuterWithNestedClose = [
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="10" device_id="dev_1" display="card">',
      'const end = "</flops_ref>";',
      `const leaked = '${leakedLiteral}';`,
      '</flops_ref>',
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={untrustedOuterWithNestedClose} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(untrustedOuterWithNestedClose);
    // 4. 协议固有歧义（字节同构样本）：
    //    真实服务端卡片内含字面开标签 + 零宽转义闭标签 `<\u200b/flops_ref>` 再加外层 `</flops_ref>`，
    //    与「未闭合外层 + 内层含 `<\u200b/flops_ref></flops_ref>` 闭合 + 摘录字面」字节级完全同构；
    //    不再靠 `<\u200b/flops_ref>` 或 `done`/历史终态猜测外层结束：一律保守压制至文末（0 card、0 误点、原文完整保留）。
    //    而摘录仅含独立 `<\u200b/flops_ref>`（无嵌套 `<flops_ref` 开标签）的干净卡片仍正常渲染可点 CodeClipCard。
    const serverEscapedCardBody = Array.from(
      { length: 3 },
      (_, i) =>
        `<flops_ref kind="local_file_lines" title="t${i}.py:1-1" path="/repo/t${i}.py" line_start="1" line_end="1" device_id="dev_1" display="card">v${i}<\u200b/flops_ref>`,
    ).join('\n');
    const serverEscapedCardByteAmbiguous = [
      `<flops_ref kind="local_file_lines" title="doc.ts:1-5" path="/repo/doc.ts" line_start="1" line_end="5" device_id="dev_1" display="card">${serverEscapedCardBody}</flops_ref>`,
      '',
      `卡片闭合后独立 ${afterIndependent}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={serverEscapedCardByteAmbiguous} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(serverEscapedCardByteAmbiguous);
    expect(readFile).not.toHaveBeenCalled();

    // 4a. 干净卡片仅含独立 `<\u200b/flops_ref>`（无嵌套开标签，无歧义）：正常渲染可点 CodeClipCard 且后续独立 pill 可点
    const cleanCardWithStandaloneEscapedClose = [
      '<flops_ref kind="local_file_lines" title="parser.ts:1-2" path="/repo/parser.ts" line_start="1" line_end="2" device_id="dev_1" display="card">const closeTag = "<\u200b/flops_ref>";</flops_ref>',
      '',
      `后续独立 ${afterIndependent}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={cleanCardWithStandaloneEscapedClose} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const cleanCardsEsc = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cleanCardsEsc).toHaveLength(1);
    expect(flattenText(cleanCardsEsc[0])).toContain('parser.ts:1-2');
    const pillsAfterCleanEsc = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterCleanEsc).toHaveLength(1);
    expect(flattenText(pillsAfterCleanEsc[0])).toContain('after.py:9-10');
    act(() => pillsAfterCleanEsc[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/after.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 4b. 流式态：仅到达 `<\u200b/flops_ref>` 尚未到达真正外层 `</flops_ref>`，以及单层仅含 `<\u200b/flops_ref>` → 绝不误闭合外层，0 card / 0 pill / 0 读取
    const streamingEscapedUnclosed = `<flops_ref kind="local_file_lines" title="doc.ts:1-5" path="/repo/doc.ts" line_start="1" line_end="5" device_id="dev_1" display="card">${serverEscapedCardBody}\n${leakedLiteral}`;
    const singleLayerEscapedCloseOnly = `<flops_ref kind="local_file_lines" title="doc.ts:1-5" path="/repo/doc.ts" line_start="1" line_end="5" device_id="dev_1" display="card">only escaped <\u200b/flops_ref>\n${leakedLiteral}`;
    for (const sample of [streamingEscapedUnclosed, singleLayerEscapedCloseOnly]) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }

    // 4c. 对抗场景：嵌套内层同时带 `<\u200b/flops_ref>` 与未转义内层 `</flops_ref>` + leakedLiteral + 外层 `</flops_ref>` → 优先匹配外层真正闭标签，leakedLiteral 仍 0 误点
    const adversarialEscapedPlusRealNestedClose = [
      '<flops_ref kind="local_file_lines" title="outer.py:1-10" path="/repo/outer.py" line_start="1" line_end="10" device_id="dev_1" display="card">',
      '<flops_ref kind="local_file_lines" title="nested.py:1-2" path="/repo/nested.py" line_start="1" line_end="2" device_id="dev_1" display="card"><\u200b/flops_ref></flops_ref>',
      `leaked: ${leakedLiteral}`,
      '</flops_ref>',
      '',
      `外层闭合后独立 ${afterIndependent}`,
    ].join('\n');
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={adversarialEscapedPlusRealNestedClose} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    const pillsAfterAdvEscaped = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pillsAfterAdvEscaped).toHaveLength(1);
    expect(flattenText(pillsAfterAdvEscaped[0])).toContain('after.py:9-10');
    expect(flattenText(tree!.root)).toContain(leakedLiteral);

    // 4d. 协议固有歧义权衡：卡片摘录仅含裸字面开标签（无配对 `<\u200b/flops_ref>`）与「未闭合外层 + 内层已闭合卡片」字节级同构，保守压制至文末
    const bareLiteralOpenCardThenAfter = `<flops_ref kind="local_file_lines" title="parser.ts:1-2" path="/repo/parser.ts" line_start="1" line_end="2" device_id="dev_1" display="card">const open = '<flops_ref kind="local_file_lines" title="x.py:1-1" path="/repo/x.py" line_start="1" line_end="1" device_id="dev_1" display="card">';</flops_ref>\n\n${afterIndependent}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={bareLiteralOpenCardThenAfter} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(bareLiteralOpenCardThenAfter);
    expect(readFile).not.toHaveBeenCalled();
  });

  test('never treats /> inside unclosed quotes as self-closing, while allowing proven quote-closed multiline /> to preserve subsequent independent refs', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'const ok = 1;\n' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    const validAfter =
      '<flops_ref kind="local_file_lines" title="ok.py:5-6" path="/repo/ok.py" line_start="5" line_end="6" device_id="dev_1" display="inline"/>';
    const innerDanger =
      '<flops_ref kind="local_file_lines" title="danger.py:1-2" path="/repo/danger.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    // 1. 复现序列 2a：跨行属性但同段已有明确 `/>` → 自身降级不可点原文，后续独立 pill 正常可点并触发 Provider
    const multilineSelfClose = [
      '<flops_ref kind="local_file_lines"',
      '  title="multi.py:1-2"',
      '  path="/repo/multi.py"',
      '  line_start="1"',
      '  line_end="2"',
      '  device_id="dev_1"',
      '  display="inline"/>',
      '',
      `后续独立引用 ${validAfter}`,
      '',
      '```xml',
      innerDanger,
      '```',
    ].join('\n');

    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={multilineSelfClose} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    let pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('ok.py:5-6');
    expect(flattenText(tree!.root)).toContain('path="/repo/multi.py"');
    expect(flattenText(tree!.root)).toContain(innerDanger);

    act(() => pills[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/ok.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    readFile.mockClear();

    // 2. 原则：未闭合引号内部永远不以 `/>` 作自闭合边界（含复现原样本 `XML example /> followed by code` 与残缺引号 `/>`），
    //    全部保守降级为原文并压制后续潜在嵌套目标，Provider 零误读
    const unclosedQuoteWithSlashGtCases = [
      `<flops_ref kind="local_file_lines" title="XML example /> followed by code\n${innerDanger}`,
      `<flops_ref kind="local_file_lines" title="XML example /> followed by code ${innerDanger}`,
      `前文 <flops_ref kind="local_file_lines" title="unclosed path="/repo/a.py" display="inline"/> 后续 ${validAfter}`,
      `前文<flops_ref kind="local_file_lines" title="unclosed display="inline"/>${validAfter}`,
      `<flops_ref kind="local_file_lines" title="unclosed/>\n${validAfter}`,
    ];
    for (const sample of unclosedQuoteWithSlashGtCases) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }

    // 3. 流式演进：残缺跨行自闭合在 `/>` 尚未到达前保守屏蔽后续，收到 `/>` 后立即恢复后续独立 pill
    const streamingMultilineBeforeClose =
      `<flops_ref kind="local_file_lines"\n  path="/repo/multi.py"\n  display="inline"\n${validAfter}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={streamingMultilineBeforeClose} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(streamingMultilineBeforeClose);

    // 4. 对抗反例与不可靠边界：引号内 `/>` 后另有 `>`（成对标签）、引号内 `/>` 紧贴字符（`a/>b`）、空行打断的跨段 `/>` 或引号内换行
    //    → 均不可靠证明自闭合边界，保守降级原文且 0 误点
    const unprovenOrAdversarialCases = [
      `<flops_ref kind="local_file_lines" title="a/>b display="card">${innerDanger}</flops_ref>`,
      `<flops_ref kind="local_file_lines" title="foo/> bar display="card">${innerDanger}</flops_ref>`,
      `<flops_ref kind="local_file_lines" title="a/>b ${innerDanger}`,
      `<flops_ref kind="local_file_lines"\n\n  display="inline"/>\n${innerDanger}`,
      `<flops_ref kind="local_file_lines" title="unclosed\n  line2" display="inline"/>\n${innerDanger}`,
    ];
    for (const sample of unprovenOrAdversarialCases) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  test('suppresses inner clicks inside malformed+escaped literals and invalid/duplicate-path paired outer scopes', () => {
    const readFile = jest.fn();
    const listDevices = jest.fn(async () => []);
    const innerSelf =
      '<flops_ref kind="local_file_lines" title="inner.py:1-2" path="/repo/inner.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const afterValid =
      '<flops_ref kind="local_file_lines" title="after.py:9-10" path="/repo/after.py" line_start="9" line_end="10" device_id="dev_1" display="inline"/>';

    // 1. 残缺属性 + 反斜杠转义字面（\<flops_ref 与 \[[ref:）：绝不剥离转义反斜杠导致内层字面变可点
    const malformedEscapedCases = [
      `前文 <flops_ref title="unclosed \\${innerSelf}`,
      '前文 <flops_ref title="unclosed \\[[ref:/repo/inner.py:1-2:dev_1]]',
      `<flops_ref kind="local_file_lines" title="unclosed display="card">\n${innerSelf}\n</flops_ref>`,
      `<flops_ref title="broken\\"> ${innerSelf}`,
    ];
    for (const sample of malformedEscapedCases) {
      render(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={sample} />
        </LocalCodeRefViewerProvider>,
      );
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    }

    // 2. 外层重复 path 成对（同段闭合 / 未闭合 / 跨段闭合）与非法实体/display="inline" 成对：
    //    整个外层可能作用域内绝不放出内层自闭合点击，且逐字符原文保真（含空行与行尾空格）
    const dupPathSamePara =
      `<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="card">const x = '${innerSelf}';</flops_ref>`;
    const dupPathUnclosed =
      `<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="card">body\n\n${innerSelf}`;
    const badEntityPaired =
      `<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a&amp/b.py" line_start="1" line_end="2" device_id="dev_1" display="card">${innerSelf}</flops_ref>`;
    const inlineDisplayPaired =
      `<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" display="inline">${innerSelf}</flops_ref>`;

    for (const sample of [dupPathSamePara, dupPathUnclosed, badEntityPaired, inlineDisplayPaired]) {
      act(() => {
        tree!.update(
          <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
            <MarkdownContent text={sample} />
          </LocalCodeRefViewerProvider>,
        );
      });
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(sample);
    }

    // 3. 跨段重复 path 不可信外层：安全优先保守压制至文末，空行/行尾空格完整保真且零错误点击
    const dupPathCrossParaThenValid =
      `<flops_ref kind="local_file_lines" title="a.py:1-4" path="/repo/a.py" path="/etc/passwd" line_start="1" line_end="4" device_id="dev_1" display="card">line1   \n\n\n${innerSelf}  </flops_ref>\n\n后文 ${afterValid}`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={dupPathCrossParaThenValid} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(dupPathCrossParaThenValid);
    expect(readFile).not.toHaveBeenCalled();
  });

  test('never matches </flops_ref> inside Markdown link/image destinations, titles, labels, alt text, or reference definitions', () => {
    const readFile = jest.fn();
    const listDevices = jest.fn(async () => []);
    const outerOpen =
      '<flops_ref kind="local_file_lines" title="outer.py:1-2" path="/repo/outer.py" line_start="1" line_end="2" device_id="dev_mac" display="card">';

    const linkImageAdversarialCases = [
      `${outerOpen}未闭合外层\n\n[文字](</flops_ref>)`,
      `${outerOpen}未闭合外层\n\n![文字](</flops_ref>)`,
      `${outerOpen}未闭合外层 [文字](</flops_ref>) 尾文`,
      `${outerOpen}未闭合外层 ![文字](</flops_ref>) 尾文`,
      `${outerOpen}未闭合外层\n\n[文字](https://example.test "</flops_ref>")`,
      `${outerOpen}未闭合外层\n\n[</flops_ref>](https://example.test)`,
      `${outerOpen}未闭合外层\n\n![</flops_ref>](https://example.test/a.png)`,
      `${outerOpen}未闭合外层\n\n[ref]: </flops_ref>\n\n[ref]`,
      `${outerOpen}未闭合外层\n\n<flops_ref title="broken [文字](</flops_ref>)`,
    ];

    for (const sample of linkImageAdversarialCases) {
      render(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={sample} />
        </LocalCodeRefViewerProvider>,
      );
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    }

    // 正向：合法卡片摘录中含 [文字](</flops_ref>) 且随后有真实闭标签 → 精确匹配真实闭标签，不丢 MUST_KEEP_AFTER_LINK
    const closedAfterLink = `${outerOpen}line1\n\n[文字](</flops_ref>) MUST_KEEP_AFTER_LINK </flops_ref>`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={closedAfterLink} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    const cardText = flattenText(cards[0]);
    expect(cardText).toContain('[文字](</flops_ref>)');
    expect(cardText).toContain('MUST_KEEP_AFTER_LINK');
    expect(readFile).not.toHaveBeenCalled();
  });

  test('uses exact single-pass AST offsets without second-searching state.src (keeps MUST_KEEP_SOURCE after backtick close and preserves degraded blank lines/trailing spaces)', () => {
    const readFile = jest.fn();
    const listDevices = jest.fn(async () => []);
    const outerOpen =
      '<flops_ref kind="local_file_lines" title="doc.md:1-3" path="/repo/doc.md" line_start="1" line_end="3" device_id="dev_mac" display="card">';

    // 1. 跨段合法卡片：第二段含反引号 `</flops_ref>` + MUST_KEEP_SOURCE + 真实 </flops_ref>
    const crossParaBacktickClose = `${outerOpen}line1\n\n\`</flops_ref>\` MUST_KEEP_SOURCE </flops_ref>`;
    render(
      <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={crossParaBacktickClose} />
      </LocalCodeRefViewerProvider>,
    );
    let cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    expect(flattenText(cards[0])).toContain('`</flops_ref>` MUST_KEEP_SOURCE');

    // 2. 同段合法卡片：反引号 `</flops_ref>` + 转义 \</flops_ref> + 链接 [文字](</flops_ref>) + MUST_KEEP_ALL + 真实 </flops_ref>
    const sameParaMixedCloses = `${outerOpen}\`</flops_ref>\` \\</flops_ref> [文字](</flops_ref>) MUST_KEEP_ALL </flops_ref>`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={sameParaMixedCloses} />
        </LocalCodeRefViewerProvider>,
      );
    });
    cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    expect(flattenText(cards[0])).toContain('MUST_KEEP_ALL');
    expect(flattenText(cards[0])).toContain('`</flops_ref>`');

    // 3. 降级跨段空行与行尾空格逐字符保真（闭合未知 kind 与流式未闭合）
    const degradedClosedBlankSpaces =
      '前文 <flops_ref kind="git_commit" title="abc">line1   \n\n\nline4  </flops_ref> 后文';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={degradedClosedBlankSpaces} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(degradedClosedBlankSpaces);

    const degradedUnclosedBlankSpaces =
      `${outerOpen}line1   \n\n\nline4  \n\nline6`;
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={degradedUnclosedBlankSpaces} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    expect(flattenText(tree!.root)).toBe(degradedUnclosedBlankSpaces);
  });

  test('covers real server-serialized Python indented cards and documents honest degradation on CommonMark blank-line + 4-space code_block ambiguity', async () => {
    const readFile = jest.fn().mockResolvedValue(makeReadResult({ content: 'def train(model, data):\n    return 0\n' }));
    const listDevices = jest.fn(async () => []);
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-1',
      server_base_url: 'https://api.example.test',
    };

    // 以下 3 条样本均由真实 RuntimeService.read_workspace_text + 服务端 _expand_ref_markers_in_assistant 序列化生成
    const pySingleDefCard =
      '<flops_ref kind="local_file_lines" title="trainer.py:1-5" path="/repo/trainer.py" line_start="1" line_end="5" device_id="dev_mac" display="card">def train(model, data):\n    loss = compute_loss(model, data)\n    if loss > 0:\n        step(loss)\n    return loss</flops_ref>';
    const pyTwoDefsCard =
      '<flops_ref kind="local_file_lines" title="trainer.py:1-9" path="/repo/trainer.py" line_start="1" line_end="9" device_id="dev_mac" display="card">def train(model, data):\n    loss = compute_loss(model, data)\n    if loss > 0:\n        step(loss)\n    return loss\n\ndef evaluate(model, data):\n    # run eval\n    return model(data)</flops_ref>';
    const pyBlankLineThen4SpaceClose =
      '<flops_ref kind="local_file_lines" title="blank_inside.py:1-4" path="/repo/blank_inside.py" line_start="1" line_end="4" device_id="dev_mac" display="card">def train(model, data):\n    loss = compute_loss(model, data)\n\n    return loss</flops_ref>';

    // 1. 常见 Python 单函数（4/8 空格缩进）与跨空行多函数（含缩进 # 注释）→ 完整渲染可点击 CodeClipCard 并保留缩进
    render(
      <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={`${pySingleDefCard}\n\n${pyTwoDefsCard}\n\n- 列表内卡片 ${pySingleDefCard}`} />
      </LocalCodeRefViewerProvider>,
    );
    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(3);
    expect(flattenText(cards[0])).toContain('    loss = compute_loss(model, data)');
    expect(flattenText(cards[0])).toContain('        step(loss)');
    expect(flattenText(cards[1])).toContain('def evaluate(model, data):');
    expect(flattenText(cards[1])).toContain('    # run eval');

    act(() => tree!.root.findAllByProps({ testID: 'code-clip-card' })[0].props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'dev_mac', path: '/repo/trainer.py' }),
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());

    // 2. 协议固有歧义边界：空行后紧跟 4 空格缩进行结尾（`    return loss</flops_ref>`）在 CommonMark AST 中与
    //    「未闭合外层 + 4 空格缩进代码块里的 `</flops_ref>`」结构完全同构；在不改服务端协议且不引入脆弱启发式前提下，
    //    保守退化（0 card、0 误点、保留源码与原生缩进代码块上下文），后续同消息 pill 亦进入未闭合抑制态
    const trailingPill =
      '<flops_ref kind="local_file_lines" title="after.py:1-2" path="/repo/after.py" line_start="1" line_end="2" device_id="dev_mac" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={session} readFile={readFile} listDevices={listDevices}>
          <MarkdownContent text={`${pyBlankLineThen4SpaceClose}\n\n${trailingPill}`} />
        </LocalCodeRefViewerProvider>,
      );
    });
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
    const degradedPyText = flattenText(tree!.root);
    expect(degradedPyText).toContain('def train(model, data):');
    expect(degradedPyText).toContain('    loss = compute_loss(model, data)');
    expect(degradedPyText).toContain('return loss</flops_ref>');
  });

  test('same-paragraph adversarial unclosed paired tags + single closing tag scales linearly (500/1000/2000) without breaking normal refs or fences', () => {
    const measureMs = (doc: string): number => {
      const start = performance.now();
      stableMarkdownTree(doc);
      return performance.now() - start;
    };

    const buildAdversarialPairedParagraph = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `<flops_ref kind="local_file_lines" title="adv${i}.py:${i + 1}-${i + 2}" path="/repo/adv${i}.py" line_start="${i + 1}" line_end="${i + 2}" device_id="dev_1" display="card">`,
      ).join(' ') + 'final_excerpt</flops_ref>';

    const buildAdversarialOpenMarkerParagraph = (n: number) =>
      Array.from({ length: n }, (_, i) => `[[ref:/repo/m${i}.py:1-2:dev_1`).join(' ');

    // 预热 JIT
    stableMarkdownTree(buildAdversarialPairedParagraph(50));
    stableMarkdownTree(buildAdversarialOpenMarkerParagraph(50));

    // 验证 500 / 1000 / 2000 对抗规模为线性 O(N) 且耗时有界
    const tAdv500 = measureMs(buildAdversarialPairedParagraph(500));
    const tAdv1000 = measureMs(buildAdversarialPairedParagraph(1000));
    const tAdv2000 = measureMs(buildAdversarialPairedParagraph(2000));

    expect(tAdv2000).toBeLessThan(1500);
    expect(tAdv2000 / Math.max(tAdv500, 1)).toBeLessThan(9);
    expect(tAdv1000).toBeGreaterThanOrEqual(0);

    const tMk500 = measureMs(buildAdversarialOpenMarkerParagraph(500));
    const tMk2000 = measureMs(buildAdversarialOpenMarkerParagraph(2000));
    expect(tMk2000).toBeLessThan(1500);
    expect(tMk2000 / Math.max(tMk500, 1)).toBeLessThan(9);

    // 回归：对抗后正常引用、流式围栏与未闭合尾片仍精确处理且不丢字
    const regMd = [
      '```ts',
      '<flops_ref kind="local_file_lines" title="lit.py:1-1" path="/repo/lit.py" line_start="1" line_end="1" device_id="dev_1" display="inline"/>',
      '```',
      '',
      '正常行内 <flops_ref kind="local_file_lines" title="ok.py:1-2" path="/repo/ok.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/> 与 <flops_ref kind="local_file_lines" title="stream.py:3-4" path="/repo/stream',
    ].join('\n');
    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={regMd} />
      </LocalCodeRefViewerProvider>,
    );
    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(1);
    expect(flattenText(tree!.root)).toContain('lit.py:1-1');
    expect(flattenText(tree!.root)).toContain('/repo/stream');
  });

  test('bounded linear block scanning scales linearly across 500/1000/2000 line-start refs and cards', () => {
    const measureMs = (doc: string): number => {
      const start = performance.now();
      stableMarkdownTree(doc);
      return performance.now() - start;
    };

    // 预热 JIT
    stableMarkdownTree(
      Array.from(
        { length: 50 },
        (_, i) =>
          `<flops_ref kind="local_file_lines" title="w${i}.py:1-2" path="/repo/w${i}.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>`,
      ).join('\n'),
    );

    const buildInlineDoc = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `<flops_ref kind="local_file_lines" title="f${i}.py:${i + 1}-${i + 2}" path="/repo/f${i}.py" line_start="${i + 1}" line_end="${i + 2}" device_id="dev_1" display="inline"/>`,
      ).join('\n');

    const buildCardDoc = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `<flops_ref kind="local_file_lines" title="c${i}.py:${i + 1}-${i + 2}" path="/repo/c${i}.py" line_start="${i + 1}" line_end="${i + 2}" device_id="dev_1" display="card">x = ${i}\ny = ${i + 1}</flops_ref>`,
      ).join('\n\n');

    const tInline500 = measureMs(buildInlineDoc(500));
    const tInline1000 = measureMs(buildInlineDoc(1000));
    const tInline2000 = measureMs(buildInlineDoc(2000));

    const tCard500 = measureMs(buildCardDoc(500));
    const tCard1000 = measureMs(buildCardDoc(1000));
    const tCard2000 = measureMs(buildCardDoc(2000));

    // O(N) 线性增长：2000 相对 500 理论约 4x，远低于 O(N^2) 的 16x，且总耗时有界不卡顿
    expect(tInline2000).toBeLessThan(1500);
    expect(tCard2000).toBeLessThan(1500);
    expect(tInline2000 / Math.max(tInline500, 1)).toBeLessThan(9);
    expect(tCard2000 / Math.max(tCard500, 1)).toBeLessThan(9);
    expect(tInline1000).toBeGreaterThanOrEqual(0);
    expect(tCard1000).toBeGreaterThanOrEqual(0);
  });

  test('same-paragraph many valid paired cards rebuild scales linearly across 500/1000/2000/4000 without prefix rescanning', () => {
    const measureMs = (doc: string): number => {
      const start = performance.now();
      stableMarkdownTree(doc);
      return performance.now() - start;
    };

    const buildSameParaCards = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `前${i} <flops_ref kind="local_file_lines" title="p${i}.py:${i + 1}-${i + 2}" path="/repo/p${i}.py" line_start="${i + 1}" line_end="${i + 2}" device_id="dev_1" display="card">x = ${i}</flops_ref>`,
      ).join(' ');

    // 预热 JIT
    stableMarkdownTree(buildSameParaCards(50));

    const t500 = measureMs(buildSameParaCards(500));
    const t1000 = measureMs(buildSameParaCards(1000));
    const t2000 = measureMs(buildSameParaCards(2000));
    const t4000 = measureMs(buildSameParaCards(4000));

    // O(N) 线性增长：4000 相对 500 理论约 8x，远低于 O(N^2) 的 64x，且总耗时有界
    expect(t4000).toBeLessThan(2000);
    expect(t4000 / Math.max(t500, 1)).toBeLessThan(18);
    expect(t1000).toBeGreaterThanOrEqual(0);
    expect(t2000).toBeGreaterThanOrEqual(0);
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

  test('preserves unknown ref kinds and invalid local_file_lines verbatim without allowing click or swallowing body', () => {
    const readFile = jest.fn();
    const lines = [
      '未知类型：<flops_ref kind="git_commit" title="__init__ &amp; abc1234" sha="abc1234"/>',
      '相对路径：<flops_ref kind="local_file_lines" title="bad.py:1-2" path="src/bad.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '越级路径：<flops_ref kind="local_file_lines" title="esc.py:1-2" path="/repo/../etc/passwd" line_start="1" line_end="2" device_id="dev_1" display="inline"/>',
      '非法行号：<flops_ref kind="local_file_lines" title="line.py:9-2" path="/repo/line.py" line_start="9" line_end="2" device_id="dev_1" display="inline"/>',
      '缺少设备：<flops_ref kind="local_file_lines" title="nodev.py:1-2" path="/repo/nodev.py" line_start="1" line_end="2" display="card">secret_body</flops_ref>',
    ];

    for (const line of lines) {
      render(
        <LocalCodeRefViewerProvider readFile={readFile}>
          <MarkdownContent text={line} />
        </LocalCodeRefViewerProvider>,
      );
      expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(0);
      expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);
      expect(flattenText(tree!.root)).toBe(line);
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  test('ref-only message still renders copy toolbar and copies raw source verbatim', () => {
    const raw =
      '<flops_ref kind="local_file_lines" title="solo.py:1-2" path="/repo/solo.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={raw} showCopyButton />
      </LocalCodeRefViewerProvider>,
    );

    expect(findHostByTestId(tree!.root, 'code-ref-pill')).toHaveLength(1);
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
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }))).toContain('按文件扩展名判定为媒体或二进制格式');

    // 2. 无扩展名二进制文件（由真实 RuntimeService.read_workspace_text + safe_read_text(..., errors="ignore") 生成的样本）
    const readElf = jest.fn().mockResolvedValue(
      makeReadResult({
        content: '\x7fELF\x02\x01\x01\x00\x00\x01\x02\x03\x04\x05\x06\x07\x08\t\n\n\n\n\x0e\x0f',
        totalLines: 29,
        totalBytes: 1032,
        startLine: 1,
        returnedLines: 10,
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
    const elfErr = flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }));
    expect(elfErr).toContain('检测到二进制特征');
    expect(elfErr).toContain('无扩展名二进制无法保证完全识别');
    expect(findHostByTestId(tree!.root, 'code-ref-loaded')).toHaveLength(0);

    // 3. 无扩展名 PNG（真实 safe_read_text errors="ignore" 丢掉 0x89 并 splitlines 后以 "PNG\n\x1a\n" 开头）
    expect(isLikelyBinaryContent('PNG\n\x1a\n\x00\x00\x00\nIHDR\x00\x00\x00\x10')).toBe(true);
  });

  test('preserves real executor single blank lines and trailing blank lines via returned_lines, and flags truncated last half-line honestly', async () => {
    // 直接使用真实 RuntimeService.read_workspace_text 产出的响应样本
    expect(
      parseLocalReadResult(
        { content: '', truncated: false, startLine: 1, returnedLines: 1, totalLines: 1 },
        1,
        50,
      ),
    ).toMatchObject({ lines: [''], metadataTrusted: true, hitByteCutBoundary: false, truncatedBoundaryLineNo: null });

    expect(
      parseLocalReadResult(
        {
          content: '\n\n[本次到第 2 行；全文共 3 行，用 offset=3 继续读。]',
          truncated: false,
          startLine: 2,
          returnedLines: 1,
          totalLines: 3,
        },
        2,
        1,
      ),
    ).toMatchObject({ lines: [''], metadataTrusted: true, hasNavTail: true, hitByteCutBoundary: false });

    expect(
      parseLocalReadResult(
        { content: 'a\n', truncated: false, startLine: 1, returnedLines: 2, totalLines: 2 },
        1,
        50,
      ),
    ).toMatchObject({ lines: ['a', ''], metadataTrusted: true, hitByteCutBoundary: false });

    expect(
      parseLocalReadResult(
        {
          content: 'a\n\n\n[本次到第 2 行；全文共 3 行，用 offset=3 继续读。]',
          truncated: false,
          startLine: 1,
          returnedLines: 2,
          totalLines: 3,
        },
        1,
        2,
      ),
    ).toMatchObject({ lines: ['a', ''], metadataTrusted: true, hasNavTail: true, hitByteCutBoundary: false });

    const listDevices = jest.fn(async () => []);

    // 1. 查看器渲染真实单空行（content="" + returned_lines=1）：不得误报空文件错误
    const readSingleBlank = jest.fn().mockResolvedValue(
      makeReadResult({
        content: '',
        truncated: false,
        totalLines: 1,
        totalBytes: 1,
        startLine: 1,
        returnedLines: 1,
      }),
    );
    const blankMsg =
      '<flops_ref kind="local_file_lines" title="only_blank.py:1-1" path="/repo/only_blank.py" line_start="1" line_end="1" device_id="dev_1" display="inline"/>';
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readSingleBlank} listDevices={listDevices}>
        <MarkdownContent text={blankMsg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(findHostByTestId(tree!.root, 'code-ref-error')).toHaveLength(0);
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-1' })).toBeTruthy();

    // 2. 查看器渲染真实末尾空行（content="a\n" + returned_lines=2）：两行均完整保留
    const readTrailingBlank = jest.fn().mockResolvedValue(
      makeReadResult({
        content: 'a\n',
        truncated: false,
        totalLines: 2,
        totalBytes: 3,
        startLine: 1,
        returnedLines: 2,
      }),
    );
    const trailingBlankMsg =
      '<flops_ref kind="local_file_lines" title="blanks_eof.py:1-2" path="/repo/blanks_eof.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readTrailingBlank} listDevices={listDevices}>
          <MarkdownContent text={trailingBlankMsg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-1' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-2' })).toBeTruthy();

    // 3. 真实 250KB 大文件：viewer 请求 offset=1985, limit=42，头部仅装到第 2001 行（returned_lines=17 < 42, 无 nav tail）→ 第 2001 行诚实标截断半行
    const head17Lines = [
      ...Array.from({ length: 16 }, () => 'X'.repeat(99)),
      'X'.repeat(50),
    ].join('\n');
    const readHalfLine = jest.fn().mockResolvedValue(
      makeReadResult({
        content: head17Lines,
        truncated: true,
        totalLines: 2502,
        totalBytes: 250050,
        startLine: 1985,
        returnedLines: 17,
      }),
    );
    const halfLineMsg =
      '<flops_ref kind="local_file_lines" title="big.log:2000-2001" path="/var/log/big.log" line_start="2000" line_end="2001" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readHalfLine} listDevices={listDevices}>
          <MarkdownContent text={halfLineMsg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    const warn = tree!.root.findByProps({ testID: 'code-ref-warning' });
    expect(warn.props.accessibilityRole).toBe('alert');
    expect(flattenText(warn)).toContain('第 2001 行位于字节截断边界');
    expect(flattenText(warn)).toContain('可能仅为截断半行');
    expect(tree!.root.findByProps({ testID: 'code-ref-line-truncated-2001' })).toBeTruthy();
    expect(findHostByTestId(tree!.root, 'code-ref-expand-after')).toHaveLength(0);

    // 4. 同一 250KB 文件但目标在头部窗口内且读满请求 limit=43（offset=1980..2022）带真实 nav tail → 目标行完整，允许向下展开
    const head43Lines = Array.from({ length: 43 }, () => 'X'.repeat(99)).join('\n');
    const readSafeInHead = jest.fn().mockResolvedValue(
      makeReadResult({
        content: `${head43Lines}\n\n[本次到第 2022 行；全文共 2502 行，用 offset=2023 继续读。]`,
        truncated: true,
        totalLines: 2502,
        totalBytes: 250050,
        startLine: 1980,
        returnedLines: 43,
      }),
    );
    const safeHeadMsg =
      '<flops_ref kind="local_file_lines" title="big.log:1995-1997" path="/var/log/big.log" line_start="1995" line_end="1997" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readSafeInHead} listDevices={listDevices}>
          <MarkdownContent text={safeHeadMsg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(findHostByTestId(tree!.root, 'code-ref-warning')).toHaveLength(0);
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-1997' })).toBeTruthy();
    expect(findHostByTestId(tree!.root, 'code-ref-expand-after')).toHaveLength(1);
  });

  test('distinguishes real RuntimeService nav tail from file content starting with "[本次到第 " and refuses forged returned_lines=1 under limit=28', async () => {
    // 以下样本全部来自真实 FlopsDesktop RuntimeService.read_workspace_text 输出
    // Case A: 正文第 3 行以 "[本次到第 " 开头，无真实尾注（offset=1, limit=50, returned_lines=3, total_lines=3）
    const caseA = parseLocalReadResult(
      {
        content: '第一行正文\n\n[本次到第 10 行] 这是文件正文',
        truncated: false,
        startLine: 1,
        returnedLines: 3,
        totalLines: 3,
      },
      1,
      50,
    );
    expect(caseA).toMatchObject({
      metadataTrusted: true,
      hasNavTail: false,
      lines: ['第一行正文', '', '[本次到第 10 行] 这是文件正文'],
      hitByteCutBoundary: false,
    });

    // Case A2: 正文第 3 行字面完全同执行端尾注，但 returned_lines=3 -> 行数不变量（3 !== 3+2）判定为正文而非尾注
    const caseA2 = parseLocalReadResult(
      {
        content: '第一行正文\n\n[本次到第 3 行；全文共 3 行，用 offset=4 继续读。]',
        truncated: false,
        startLine: 1,
        returnedLines: 3,
        totalLines: 3,
      },
      1,
      50,
    );
    expect(caseA2).toMatchObject({
      metadataTrusted: true,
      hasNavTail: false,
      lines: ['第一行正文', '', '[本次到第 3 行；全文共 3 行，用 offset=4 继续读。]'],
      hitByteCutBoundary: false,
    });

    // Case A3 (第五轮核心回归): 请求 offset=1 limit=28，响应 3 行且第 3 行为伪尾注，但伪造 returned_lines=1（碰巧 3===1+2）→
    // 因 returned_lines(1) !== requestedLimit(28) 不可证明是执行端尾注，保守保留全部 3 行正文！
    const forgedPayload = '第一行正文\n\n[本次到第 1 行；全文共 3 行，用 offset=2 继续读。]';
    const caseForged = parseLocalReadResult(
      {
        content: forgedPayload,
        truncated: false,
        startLine: 1,
        returnedLines: 1,
        totalLines: 3,
      },
      1,
      28,
    );
    expect(caseForged).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['第一行正文', '', '[本次到第 1 行；全文共 3 行，用 offset=2 继续读。]'],
    });

    // Case A4: 未提供 requestedLimit 时，保守不剥离任何疑似尾注
    const caseNoLimit = parseLocalReadResult(
      {
        content:
          '第一行正文\n\n[本次到第 10 行] 这是文件正文\n\n[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]',
        truncated: false,
        startLine: 1,
        returnedLines: 3,
        totalLines: 4,
      },
      1,
    );
    expect(caseNoLimit).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: [
        '第一行正文',
        '',
        '[本次到第 10 行] 这是文件正文',
        '',
        '[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]',
      ],
    });

    // Case B: 请求 offset=1 limit=3 读满 3 行（<4），带真实执行端尾注 -> 7 重不变量全部满足，仅剥离真实尾注，保留第 3 行正文
    const caseB = parseLocalReadResult(
      {
        content:
          '第一行正文\n\n[本次到第 10 行] 这是文件正文\n\n[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]',
        truncated: false,
        startLine: 1,
        returnedLines: 3,
        totalLines: 4,
      },
      1,
      3,
    );
    expect(caseB).toMatchObject({
      metadataTrusted: true,
      hasNavTail: true,
      lines: ['第一行正文', '', '[本次到第 10 行] 这是文件正文'],
      hitByteCutBoundary: false,
    });

    // Case B3: 正文第 3 行字面完全同执行端尾注 + 请求 limit=3 带真实执行端尾注 -> 仅剥离真实尾注，正文行原样保留
    const caseB3 = parseLocalReadResult(
      {
        content:
          '第一行正文\n\n[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]\n\n[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]',
        truncated: false,
        startLine: 1,
        returnedLines: 3,
        totalLines: 4,
      },
      1,
      3,
    );
    expect(caseB3).toMatchObject({
      metadataTrusted: true,
      hasNavTail: true,
      lines: ['第一行正文', '', '[本次到第 3 行；全文共 4 行，用 offset=4 继续读。]'],
      hitByteCutBoundary: false,
    });

    // Case C: 200KB 字节截断半行恰好位于空行之后且以 "[本次到第 " 开头 -> 不得误删，且诚实标示字节截断边界！
    const caseC = parseLocalReadResult(
      {
        content: `${'y'.repeat(179)}\n\n[本次到第 1002 `,
        truncated: true,
        startLine: 1000,
        returnedLines: 3,
        totalLines: 1003,
      },
      1000,
      50,
    );
    expect(caseC).toMatchObject({
      metadataTrusted: true,
      hasNavTail: false,
      lines: ['y'.repeat(179), '', '[本次到第 1002 '],
      hitByteCutBoundary: true,
      truncatedBoundaryLineNo: 1002,
    });

    // 在实际 LocalCodeRefViewer 中验证：Case A 正文保留、Case A3 伪造 returned_lines=1 不误删且可完整复制、Case C 半行告警
    const listDevices = jest.fn(async () => []);
    const readCaseA = jest.fn().mockResolvedValue(
      makeReadResult({
        content: '第一行正文\n\n[本次到第 10 行] 这是文件正文',
        truncated: false,
        totalLines: 3,
        totalBytes: 58,
        startLine: 1,
        returnedLines: 3,
      }),
    );
    const msgA =
      '<flops_ref kind="local_file_lines" title="doc.txt:3-3" path="/repo/doc.txt" line_start="3" line_end="3" device_id="dev_1" display="inline"/>';
    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readCaseA} listDevices={listDevices}>
        <MarkdownContent text={msgA} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    const line3 = tree!.root.findByProps({ testID: 'code-ref-line-highlighted-3' });
    expect(flattenText(line3)).toContain('[本次到第 10 行] 这是文件正文');

    // Case A3 in LocalCodeRefViewer: viewer 请求 offset=1, limit=28，响应伪造 returned_lines=1 + 3 行含伪尾注
    const readForged = jest.fn().mockResolvedValue(
      makeReadResult({
        content: forgedPayload,
        truncated: false,
        totalLines: 3,
        totalBytes: forgedPayload.length,
        startLine: 1,
        returnedLines: 1,
      }),
    );
    const msgForged =
      '<flops_ref kind="local_file_lines" title="forged.txt:2-3" path="/repo/forged.txt" line_start="2" line_end="3" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readForged} listDevices={listDevices}>
          <MarkdownContent text={msgForged} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    expect(readForged).toHaveBeenCalledWith(expect.objectContaining({ offset: 1, limit: 28 }));
    expect(flattenText(tree!.root)).toContain('[本次到第 1 行；全文共 3 行，用 offset=2 继续读。]');
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-warning' }))).toContain('元信息缺失或与正文矛盾');
    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith(forgedPayload);

    // Case C in LocalCodeRefViewer: viewer 请求 offset=987, limit=41，头部截断于第 1002 半行
    const cLines = [
      ...Array.from({ length: 14 }, (_, i) => `pad_${987 + i}`),
      '',
      '[本次到第 1002 ',
    ].join('\n');
    const readCaseC = jest.fn().mockResolvedValue(
      makeReadResult({
        content: cLines,
        truncated: true,
        totalLines: 1003,
        totalBytes: 200106,
        startLine: 987,
        returnedLines: 16,
      }),
    );
    const msgC =
      '<flops_ref kind="local_file_lines" title="big.txt:1002-1002" path="/repo/big.txt" line_start="1002" line_end="1002" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readCaseC} listDevices={listDevices}>
          <MarkdownContent text={msgC} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();
    const line1002 = tree!.root.findByProps({ testID: 'code-ref-line-truncated-1002' });
    expect(flattenText(line1002)).toContain('[本次到第 1002 ');
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-warning' }))).toContain('第 1002 行位于字节截断边界');
  });

  test('preserves raw content and blank lines without stripping suspected nav tail when returned_lines metadata is missing, negative, zero-with-content, or contradictory', async () => {
    // 1. 真实执行端基线：空文件 / 单空行 / 末尾空行 / 真实尾注均应 metadataTrusted=true
    expect(
      parseLocalReadResult({ content: '', truncated: false, startLine: 1, returnedLines: 0, totalLines: 0 }, 1),
    ).toMatchObject({ metadataTrusted: true, boundaryUnknown: false, lines: [], hasNavTail: false });
    expect(
      parseLocalReadResult({ content: '', truncated: false, startLine: 1, returnedLines: 1, totalLines: 1 }, 1),
    ).toMatchObject({ metadataTrusted: true, boundaryUnknown: false, lines: [''], hasNavTail: false });
    expect(
      parseLocalReadResult({ content: 'a\n', truncated: false, startLine: 1, returnedLines: 2, totalLines: 2 }, 1),
    ).toMatchObject({ metadataTrusted: true, boundaryUnknown: false, lines: ['a', ''], hasNavTail: false });

    const navLookalike = 'first\n\n[本次到第 2 行；全文共 10 行，用 offset=3 继续读。]';

    // 2. returned_lines 缺失：不移除疑似尾注、不丢末尾空行、标识 metadataTrusted=false & boundaryUnknown=true
    expect(
      parseLocalReadResult({ content: `${navLookalike}\n`, truncated: false, returnedLines: null }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['first', '', '[本次到第 2 行；全文共 10 行，用 offset=3 继续读。]', ''],
    });
    expect(
      parseLocalReadResult({ content: 'a\n', truncated: false, returnedLines: undefined }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['a', ''],
    });

    // 3. returned_lines 为负数：保留全部正文与空行
    expect(
      parseLocalReadResult({ content: 'x\n\ny\n', truncated: false, startLine: 1, returnedLines: -3, totalLines: 3 }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['x', '', 'y', ''],
    });

    // 4. returned_lines === 0 但正文非空：绝不删正文
    expect(
      parseLocalReadResult({ content: 'keep_me\n', truncated: false, startLine: 1, returnedLines: 0, totalLines: 0 }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['keep_me', ''],
    });

    // 5. returned_lines 与正文行数矛盾（多报/少报/startLine损坏/totalLines损坏）：不剥离疑似尾注，保留原始正文
    expect(
      parseLocalReadResult({ content: navLookalike, truncated: false, startLine: 1, returnedLines: 99, totalLines: 100 }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['first', '', '[本次到第 2 行；全文共 10 行，用 offset=3 继续读。]'],
    });
    expect(
      parseLocalReadResult({ content: 'a\nb\nc', truncated: true, startLine: 1, returnedLines: 1, totalLines: 1 }, 1),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      hitByteCutBoundary: false,
      lines: ['a', 'b', 'c'],
    });

    // 6. 在 LocalCodeRefViewer 中验证：元信息缺失/矛盾/0而内容非空时均可见、标告警、且完整可复制
    const listDevices = jest.fn(async () => []);
    const rawMissingMeta = `${navLookalike}\n`;
    const readMissingMeta = jest.fn().mockResolvedValue(
      makeReadResult({
        content: rawMissingMeta,
        truncated: false,
        startLine: 1,
        returnedLines: null,
        totalLines: null,
      }),
    );
    const msg =
      '<flops_ref kind="local_file_lines" title="meta.txt:1-2" path="/repo/meta.txt" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readMissingMeta} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    expect(findHostByTestId(tree!.root, 'code-ref-error')).toHaveLength(0);
    const warn1 = tree!.root.findByProps({ testID: 'code-ref-warning' });
    expect(warn1.props.accessibilityRole).toBe('alert');
    expect(flattenText(warn1)).toContain('元信息缺失或与正文矛盾');
    expect(flattenText(warn1)).toContain('行号与截断边界未知');
    expect(flattenText(tree!.root)).toContain('[本次到第 2 行；全文共 10 行，用 offset=3 继续读。]');
    expect(tree!.root.findByProps({ testID: 'code-ref-line-4' })).toBeTruthy();

    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith(rawMissingMeta);

    // returned_lines=0 + totalLines=0 但 content 非空 + truncated=true：不报错不丢内容，可完整复制且隐藏向下展开
    const readZeroWithBody = jest.fn().mockResolvedValue(
      makeReadResult({
        content: 'MUST_REMAIN_VISIBLE\n',
        truncated: true,
        startLine: 1,
        returnedLines: 0,
        totalLines: 0,
      }),
    );
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider sessionOverride={sessionA} readFile={readZeroWithBody} listDevices={listDevices}>
          <MarkdownContent text={msg} />
        </LocalCodeRefViewerProvider>,
      );
    });
    act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
    await flushMicrotasks();

    expect(findHostByTestId(tree!.root, 'code-ref-error')).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain('MUST_REMAIN_VISIBLE');
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-warning' }))).toContain('行号与截断边界未知');
    expect(findHostByTestId(tree!.root, 'code-ref-expand-after')).toHaveLength(0);
    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith('MUST_REMAIN_VISIBLE\n');
  });

  test('missing, invalid, or contradictory start_line (including via real readCocoderFile API) never backfills offset to strip suspected nav tail', async () => {
    const twentyEightBody = Array.from({ length: 28 }, (_, i) => `row_${i + 1}`).join('\n');
    const twentyEightWithTail = `${twentyEightBody}\n\n[本次到第 28 行；全文共 40 行，用 offset=29 继续读。]`;

    // 1. start_line 缺失（null/undefined）即使 returned_lines===limit 且行数===limit+2，也绝不用 offset 补值来剥离尾注
    expect(
      parseLocalReadResult(
        { content: twentyEightWithTail, truncated: false, startLine: null, returnedLines: 28, totalLines: 40 },
        1,
        28,
      ),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: [...Array.from({ length: 28 }, (_, i) => `row_${i + 1}`), '', '[本次到第 28 行；全文共 40 行，用 offset=29 继续读。]'],
    });
    expect(
      parseLocalReadResult(
        { content: 'a\n', truncated: false, startLine: undefined, returnedLines: 2, totalLines: 2 },
        1,
        28,
      ),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
      lines: ['a', ''],
    });

    // 2. start_line 无效（0 / 负数 / 浮点 / 与请求 offset 矛盾）→ 全部保守保留原文与空行，标注边界未知
    for (const badStart of [0, -1, 1.5, Number.NaN, 5]) {
      expect(
        parseLocalReadResult(
          { content: `${twentyEightWithTail}`, truncated: false, startLine: badStart, returnedLines: 28, totalLines: 40 },
          1,
          28,
        ),
      ).toMatchObject({
        metadataTrusted: false,
        boundaryUnknown: true,
        hasNavTail: false,
      });
    }

    // 3. total_lines 缺失/无效 → 同样不剥离、标注边界未知
    expect(
      parseLocalReadResult(
        { content: twentyEightWithTail, truncated: false, startLine: 1, returnedLines: 28, totalLines: null },
        1,
        28,
      ),
    ).toMatchObject({
      metadataTrusted: false,
      boundaryUnknown: true,
      hasNavTail: false,
    });

    // 4. 经真实 Mobile API `readCocoderFile` 端到端验证：服务端缺 `start_line` 或返回非法类型 `start_line: "1"` / `start_line: 0` 时，
    //    `readCocoderFile` 拒绝伪造数值并透出 `startLine: null`，查看器绝不误剥疑似尾注且完整可见可复制
    const originalFetch = global.fetch;
    const listDevices = jest.fn(async () => []);
    const makeJsonRes = (body: Record<string, unknown>) => ({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      clone: () => ({ text: async () => JSON.stringify(body) }),
      json: async () => body,
    });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // Case 4a: API 响应省略 start_line
      global.fetch = jest.fn().mockResolvedValueOnce(
        makeJsonRes({
          ok: true,
          content: twentyEightWithTail,
          truncated: false,
          total_bytes: twentyEightWithTail.length,
          total_lines: 40,
          returned_lines: 28,
        }),
      ) as unknown as typeof fetch;

      const apiResMissing = await readCocoderFile(sessionA, {
        deviceId: 'dev_1',
        path: '/repo/no_start.py',
        offset: 1,
        limit: 28,
      });
      expect(apiResMissing.startLine).toBeNull();

      // Case 4b: API 响应返回非法类型 start_line="1"、小数 returned_lines=28.5、负数 total_lines=-1
      global.fetch = jest.fn().mockResolvedValueOnce(
        makeJsonRes({
          ok: true,
          content: twentyEightWithTail,
          truncated: false,
          total_bytes: -5,
          total_lines: -1,
          start_line: '1',
          returned_lines: 28.5,
        }),
      ) as unknown as typeof fetch;

      const apiResInvalid = await readCocoderFile(sessionA, {
        deviceId: 'dev_1',
        path: '/repo/bad_types.py',
        offset: 1,
        limit: 28,
      });
      expect(apiResInvalid.startLine).toBeNull();
      expect(apiResInvalid.returnedLines).toBeNull();
      expect(apiResInvalid.totalLines).toBeNull();
      expect(apiResInvalid.totalBytes).toBeNull();

      // Case 4c: 经真实 readCocoderFile 驱动 LocalCodeRefViewer（省略 start_line）→ 不剥离疑似尾注，告警边界未知，完整可复制
      global.fetch = jest.fn().mockResolvedValueOnce(
        makeJsonRes({
          ok: true,
          content: twentyEightWithTail,
          truncated: false,
          total_bytes: twentyEightWithTail.length,
          total_lines: 40,
          returned_lines: 28,
        }),
      ) as unknown as typeof fetch;

      const msg =
        '<flops_ref kind="local_file_lines" title="no_start.py:2-3" path="/repo/no_start.py" line_start="2" line_end="3" device_id="dev_1" display="inline"/>';
      render(
        <LocalCodeRefViewerProvider
          sessionOverride={sessionA}
          readFile={(p) => readCocoderFile(sessionA, p)}
          listDevices={listDevices}
        >
          <MarkdownContent text={msg} />
        </LocalCodeRefViewerProvider>,
      );
      act(() => findHostByTestId(tree!.root, 'code-ref-pill')[0].props.onPress());
      await flushMicrotasks();

      expect(findHostByTestId(tree!.root, 'code-ref-error')).toHaveLength(0);
      expect(flattenText(tree!.root)).toContain('[本次到第 28 行；全文共 40 行，用 offset=29 继续读。]');
      expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-warning' }))).toContain('行号与截断边界未知');
      act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
      expect(Clipboard.setString).toHaveBeenCalledWith(twentyEightWithTail);
    } finally {
      global.fetch = originalFetch;
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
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
    expect(flattenText(warn)).toContain('字节截断边界');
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

  test('tapping inline pill loads context lines, strips proven real nav tail (matching requested limit=28), highlights target range, and supports copy', async () => {
    const twentyEightLines = [
      'a = 1',
      'b = 2',
      'c = 3',
      ...Array.from({ length: 25 }, (_, i) => `line_${i + 4} = ${i + 4}`),
    ];
    const readFile = jest.fn().mockResolvedValue(
      makeReadResult({
        content: `${twentyEightLines.join('\n')}\n\n[本次到第 28 行；全文共 40 行，用 offset=29 继续读。]`,
        totalLines: 40,
        startLine: 1,
        returnedLines: 28,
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

  test('utility helpers strip only exact nav tail format and classify errors accurately', () => {
    expect(stripLocalReadNavTail('a\nb\n\n[本次到第 2 行；全文共 10 行，用 offset=3 继续读。]')).toBe('a\nb');
    expect(stripLocalReadNavTail('a\n\n[本次到第 10 行] 这是文件正文')).toBe('a\n\n[本次到第 10 行] 这是文件正文');
    expect(classifyCodeRefReadError(new CocoderApiError('Executor x is offline', { status: 400 }))).toBe(
      'executor-offline',
    );
    expect(classifyCodeRefReadError(new CocoderApiError('Forbidden', { status: 403 }))).toBe('not-accessible');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'executor-offline')).toContain('foo.py');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'file-too-large-unreachable')).toContain('超出远端单次读取字节上限');
  });
});
