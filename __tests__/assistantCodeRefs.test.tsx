import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  classifyCodeRefReadError,
  decodeXmlAttrValue,
  formatCodeRefLabel,
  formatCodeRefReadErrorMessage,
  isValidDeviceId,
  isValidLocalAbsPath,
  parseAssistantMarkdownRefs,
  parseFlopsRefAttributes,
  parseInlineCodeRefHref,
  parseRefMarkerBody,
  parseStrictLineNumber,
  stripLocalReadNavTail,
  validateLocalFileLinesRef,
} from '../src/chat/assistantCodeRefs';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { LocalCodeRefViewerProvider } from '../src/components/codeRef';
import { UserMessageContent } from '../src/chat/UserMessageContent';
import { CocoderApiError, readCocoderFile, type Session } from '../src/api';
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

beforeEach(() => {
  mockThemeState = { isDark: false, colors: lightColors };
  (Clipboard.setString as jest.Mock).mockClear();
});

afterEach(() => {
  if (tree) {
    act(() => tree!.unmount());
    tree = undefined;
  }
});

describe('assistantCodeRefs parser & validation', () => {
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

    const readFile = jest.fn().mockResolvedValue({
      ok: true,
      content: 'def init():\n    pass\n',
      truncated: false,
      totalBytes: 22,
      totalLines: 220,
    });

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

  test('decodes XML entities once and preserves parentheses in paths', () => {
    expect(decodeXmlAttrValue('&amp;quot; &quot;hi&quot; &lt;a&gt;')).toBe('&quot; "hi" <a>');
    expect(parseFlopsRefAttributes('kind="local_file_lines" title="a &quot;b&quot;" begin')).toEqual({
      kind: 'local_file_lines',
      title: 'a "b"',
    });

    const msg =
      '见 <flops_ref kind="local_file_lines" title="foo(1).py:10-12" ' +
      'path="/Users/dev/dir (1)/foo(1).py" line_start="10" line_end="12" device_id="dev_shared@shared:owner_9" display="inline"/>。';

    const readFile = jest.fn().mockResolvedValue({
      ok: true,
      content: 'x = 1',
      truncated: false,
      totalBytes: 5,
      totalLines: 20,
    });
    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(1);
    expect(flattenText(pills[0])).toContain('foo(1).py:10-12');
    expect(formatCodeRefLabel(parseInlineCodeRefHref(
      parseAssistantMarkdownRefs(msg)[0].type === 'md'
        ? (parseAssistantMarkdownRefs(msg)[0] as { type: 'md'; text: string }).text.match(/\((#flopsref:[^)]+)\)/)![1]
        : '',
    )!.status === 'valid'
      ? (parseInlineCodeRefHref(
          (parseAssistantMarkdownRefs(msg)[0] as { type: 'md'; text: string }).text.match(/\((#flopsref:[^)]+)\)/)![1],
        ) as { status: 'valid'; ref: any }).ref
      : { path: '', lineStart: 1, lineEnd: 1, title: '' })).toBe('foo(1).py:10-12');
  });

  test('handles card mode, empty card degradation, and legacy paired begin tags', () => {
    const msg = [
      '卡片示例：',
      '<flops_ref kind="local_file_lines" title="train.py:10-12" path="/repo/train.py" line_start="10" line_end="12" device_id="dev_1" display="card">def train():\n    return 42</flops_ref>',
      '空卡片降级：<flops_ref kind="local_file_lines" title="empty.py:1-2" path="/repo/empty.py" line_start="1" line_end="2" device_id="dev_1" display="card"></flops_ref>',
      '历史成对块：<flops_ref kind="local_file_lines" title="legacy.py:5-6" path="/repo/legacy.py" line_start="5" line_end="6" device_id="dev_1" begin>OLD SNAPSHOT DO NOT RENDER</flops_ref>',
    ].join('\n\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    const cards = findHostByTestId(tree!.root, 'code-clip-card');
    expect(cards).toHaveLength(1);
    expect(flattenText(cards[0])).toContain('train.py:10-12');
    expect(flattenText(cards[0])).toContain('py');
    expect(flattenText(cards[0])).toContain('def train():');
    expect(flattenText(cards[0])).toContain('10');
    expect(flattenText(cards[0])).toContain('11');

    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(2);
    expect(flattenText(pills[0])).toContain('empty.py:1-2');
    expect(flattenText(pills[1])).toContain('legacy.py:5-6');
    expect(flattenText(tree!.root)).not.toContain('OLD SNAPSHOT DO NOT RENDER');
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

  test('never mis-parses literals inside fenced, tilde, nested, blockquote, indented, or inline code', () => {
    const literalTag =
      '<flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';
    const literalCard =
      '<flops_ref kind="local_file_lines" title="b.py:1-2" path="/repo/b.py" line_start="1" line_end="2" device_id="dev_1" display="card">x = 1</flops_ref>';
    const literalMarker = '[[ref:/repo/c.py:1-2:dev_1]]';

    const md = [
      '```xml',
      literalTag,
      literalCard,
      literalMarker,
      '```',
      '',
      '~~~markdown',
      literalTag,
      '~~~',
      '',
      '````markdown',
      '```xml',
      literalTag,
      '```',
      '````',
      '',
      '> ```xml',
      `> ${literalTag}`,
      '> ```',
      '',
      `    ${literalTag}`,
      '',
      `行内代码：\`${literalTag}\` 和 \`\`${literalMarker}\`\``,
      '',
      `- 列表中的真实引用：${literalTag}`,
      `> 引用块中的真实引用：${literalMarker}`,
    ].join('\n');

    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={md} />
      </LocalCodeRefViewerProvider>,
    );

    // 只有最后两行（列表和引用块里的非代码正文）应被解析为 2 个 pill；所有代码块与行内代码 0 误解析
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(2);
    expect(flattenText(pills[0])).toContain('a.py:1-2');
    expect(flattenText(pills[1])).toContain('c.py:1-2');
    expect(findHostByTestId(tree!.root, 'code-clip-card')).toHaveLength(0);

    const fullText = flattenText(tree!.root);
    expect(fullText).toContain(literalTag);
    expect(fullText).toContain(literalCard);
    expect(fullText).toContain(literalMarker);
  });

  test('supports streaming [[ref:...]] markers, incremental chunks, and incomplete tags safely', () => {
    expect(parseRefMarkerBody('/repo/app.py:42:dev_1')).toMatchObject({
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
    expect(parseRefMarkerBody('relative/app.py:1-2:dev_1')).toBeNull();
    expect(parseRefMarkerBody('/repo/app.py:20-10:dev_1')).toBeNull();

    // 1. 流式半截标签不崩且不出假 pill
    const chunk1 = '查看代码 <flops_ref kind="local_file_lines" title="app.py:10-12" path="/repo/app';
    render(
      <LocalCodeRefViewerProvider readFile={jest.fn()}>
        <MarkdownContent text={chunk1} />
      </LocalCodeRefViewerProvider>,
    );
    expect(tree!.root.findAllByProps({ testID: 'code-ref-pill' })).toHaveLength(0);
    expect(flattenText(tree!.root)).toContain('查看代码');

    // 2. 标签闭合后无缝变为可点 pill
    const chunk2 =
      '查看代码 <flops_ref kind="local_file_lines" title="app.py:10-12" path="/repo/app.py" line_start="10" line_end="12" device_id="dev_1" display="inline" /> 以及 [[ref:/repo/util.ts:5:dev_1]]';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={chunk2} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const pills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(pills).toHaveLength(2);
    expect(flattenText(pills[0])).toContain('app.py:10-12');
    expect(flattenText(pills[1])).toContain('util.ts:5');

    // 3. 损坏的未闭合前缀不吞掉后续合法标签
    const brokenThenValid =
      '坏标签 <flops_ref broken path="/x" 和正常 <flops_ref kind="local_file_lines" path="/repo/ok.py" line_start="3" line_end="4" device_id="dev_1" display="inline"/>';
    act(() => {
      tree!.update(
        <LocalCodeRefViewerProvider readFile={jest.fn()}>
          <MarkdownContent text={brokenThenValid} />
        </LocalCodeRefViewerProvider>,
      );
    });
    const okPills = findHostByTestId(tree!.root, 'code-ref-pill');
    expect(okPills).toHaveLength(1);
    expect(flattenText(okPills[0])).toContain('ok.py:3-4');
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

describe('LocalCodeRefViewer interactive viewing & safe degradation', () => {
  test('tapping inline pill loads context lines, strips nav tail, highlights target range, and supports copy & expand', async () => {
    const readFile = jest.fn().mockImplementation(async ({ offset, limit }) => {
      const lines = Array.from({ length: Math.min(limit, 10) }, (_, i) => `line_${offset + i} = ${offset + i}`);
      return {
        ok: true,
        content: `${lines.join('\n')}\n\n[本次到第 ${offset + lines.length - 1} 行，共 500 行]`,
        truncated: false,
        totalBytes: 4096,
        totalLines: 500,
      };
    });
    const listDevices = jest.fn().mockResolvedValue([
      { deviceId: 'dev_f9b5', deviceName: 'GPU-Node-01', online: true },
    ]);

    const msg =
      '代码见 <flops_ref kind="local_file_lines" title="__init__.py:197-199" path="/cloud/__init__.py" line_start="197" line_end="199" device_id="dev_f9b5" display="inline" />。';

    render(
      <LocalCodeRefViewerProvider readFile={readFile} listDevices={listDevices}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    const pill = tree!.root.findByProps({ testID: 'code-ref-pill' });
    act(() => pill.props.onPress());
    await flushMicrotasks();

    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'dev_f9b5',
        path: '/cloud/__init__.py',
        offset: 182,
      }),
    );

    const viewer = tree!.root.findByProps({ testID: 'local-code-ref-viewer' });
    expect(flattenText(viewer)).toContain('__init__.py:197-199');
    expect(flattenText(viewer)).toContain('GPU-Node-01 (dev_f9b5)');
    expect(flattenText(viewer)).not.toContain('[本次到第');

    // 复制路径
    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-path' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith('/cloud/__init__.py:197-199');

    // 关闭查看器
    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    expect(tree!.root.findAllByProps({ testID: 'local-code-ref-viewer' })).toHaveLength(0);
  });

  test('highlights target lines accurately when target range is within fetched lines', async () => {
    const readFile = jest.fn().mockResolvedValue({
      ok: true,
      content: 'a = 1\nb = 2\nc = 3\nd = 4\ne = 5\n',
      truncated: false,
      totalBytes: 30,
      totalLines: 5,
    });

    const msg =
      '<flops_ref kind="local_file_lines" title="small.py:2-3" path="/repo/small.py" line_start="2" line_end="3" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => tree!.root.findByProps({ testID: 'code-ref-pill' }).props.onPress());
    await flushMicrotasks();

    expect(tree!.root.findByProps({ testID: 'code-ref-line-1' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-2' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-highlighted-3' })).toBeTruthy();
    expect(tree!.root.findByProps({ testID: 'code-ref-line-4' })).toBeTruthy();

    act(() => tree!.root.findByProps({ testID: 'code-ref-copy-code' }).props.onPress());
    expect(Clipboard.setString).toHaveBeenCalledWith('b = 2\nc = 3');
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

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => tree!.root.findByProps({ testID: 'code-ref-pill' }).props.onPress());
    await flushMicrotasks();

    const alert = tree!.root.findByProps({ testID: 'code-ref-error' });
    expect(alert.props.accessibilityRole).toBe('alert');
    expect(flattenText(alert)).toContain(expectedMsg);
    expect(tree!.root.findAllByProps({ testID: 'code-ref-loaded' })).toHaveLength(0);
    expect(tree!.root.findAllByProps({ testID: 'code-ref-cached-snapshot' })).toHaveLength(0);

    // 点重试会重新请求
    act(() => tree!.root.findByProps({ testID: 'code-ref-retry' }).props.onPress());
    await flushMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  test('card ref on offline device still surfaces offline alert and marks excerpt as non-live historical snapshot', async () => {
    const readFile = jest
      .fn()
      .mockRejectedValue(new CocoderApiError('Executor dev_off is offline', { status: 400 }));
    const msg =
      '<flops_ref kind="local_file_lines" title="snap.py:10-11" path="/repo/snap.py" line_start="10" line_end="11" device_id="dev_off" display="card">x = 10\ny = 11</flops_ref>';

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => tree!.root.findByProps({ testID: 'code-clip-card' }).props.onPress());
    await flushMicrotasks();

    const alert = tree!.root.findByProps({ testID: 'code-ref-error' });
    expect(flattenText(alert)).toContain('目标设备离线或不可用');

    const snapshot = tree!.root.findByProps({ testID: 'code-ref-cached-snapshot' });
    expect(flattenText(snapshot)).toContain('历史快照，非设备实时内容');
    expect(flattenText(snapshot)).toContain('x = 10');
  });

  test('rejects image/binary result and unauthenticated state honestly', async () => {
    const readImage = jest.fn().mockResolvedValue({
      ok: true,
      kind: 'image',
      content: '',
      truncated: false,
      totalBytes: 100,
      totalLines: null,
    });
    const msg =
      '<flops_ref kind="local_file_lines" title="pic.png:1-1" path="/repo/pic.png" line_start="1" line_end="1" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider readFile={readImage}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-pill' }).props.onPress());
    await flushMicrotasks();
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }))).toContain('不是可按代码行查看的文本文件');

    act(() => tree!.unmount());
    render(
      <LocalCodeRefViewerProvider sessionOverride={null}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    act(() => tree!.root.findByProps({ testID: 'code-ref-pill' }).props.onPress());
    await flushMicrotasks();
    expect(flattenText(tree!.root.findByProps({ testID: 'code-ref-error' }))).toContain('当前未登录');
  });

  test('ignores stale async responses after closing viewer', async () => {
    let resolveSlow!: (value: any) => void;
    const readFile = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );

    const msg =
      '<flops_ref kind="local_file_lines" title="slow.py:1-2" path="/repo/slow.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>';

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );

    act(() => tree!.root.findByProps({ testID: 'code-ref-pill' }).props.onPress());
    expect(tree!.root.findByProps({ testID: 'code-ref-loading' })).toBeTruthy();

    act(() => tree!.root.findByProps({ testID: 'code-ref-viewer-close' }).props.onPress());
    resolveSlow({ ok: true, content: 'stale', truncated: false, totalBytes: 5, totalLines: 1 });
    await flushMicrotasks();

    expect(tree!.root.findAllByProps({ testID: 'local-code-ref-viewer' })).toHaveLength(0);
  });

  test('renders cleanly in both light and dark themes with distinct theme styles', async () => {
    const readFile = jest.fn().mockResolvedValue({
      ok: true,
      content: '# comment\ndef run():\n    return 1\n',
      truncated: false,
      totalBytes: 32,
      totalLines: 3,
    });
    const msg =
      '行内 <flops_ref kind="local_file_lines" title="a.py:1-2" path="/repo/a.py" line_start="1" line_end="2" device_id="dev_1" display="inline"/>\n\n' +
      '<flops_ref kind="local_file_lines" title="b.py:1-2" path="/repo/b.py" line_start="1" line_end="2" device_id="dev_1" display="card"># comment\ndef run():\n    return 1</flops_ref>';

    mockThemeState = { isDark: false, colors: lightColors };
    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const lightPillStyle = StyleSheet.flatten(tree!.root.findByProps({ testID: 'code-ref-pill' }).props.style);
    act(() => tree!.unmount());

    mockThemeState = { isDark: true, colors: darkColors };
    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
        <MarkdownContent text={msg} />
      </LocalCodeRefViewerProvider>,
    );
    const darkPillStyle = StyleSheet.flatten(tree!.root.findByProps({ testID: 'code-ref-pill' }).props.style);
    expect(darkPillStyle.backgroundColor).not.toBe(lightPillStyle.backgroundColor);
    expect(darkPillStyle.color).toBe(darkColors.textBody);
    expect(lightPillStyle.color).toBe(lightColors.textBody);

    act(() => tree!.root.findByProps({ testID: 'code-clip-card' }).props.onPress());
    await flushMicrotasks();
    const viewerRoot = StyleSheet.flatten(tree!.root.findByProps({ testID: 'local-code-ref-viewer' }).props.style);
    expect(viewerRoot.backgroundColor).toBe(darkColors.background);
  });

  test('UserMessageContent local_file_lines pill opens viewer when provider is mounted', async () => {
    const readFile = jest.fn().mockResolvedValue({
      ok: true,
      content: 'const x = 1;',
      truncated: false,
      totalBytes: 12,
      totalLines: 1,
    });

    render(
      <LocalCodeRefViewerProvider readFile={readFile}>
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
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'dev_1', path: '/repo/app.ts', offset: 1 }),
    );
  });
});

describe('readCocoderFile API & error classification helpers', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('posts to existing /api/cocoder/read_file and handles success, ok:false, and HTTP 400/403', async () => {
    const session: Session = {
      user_id: 'u1',
      access_token: 'tok-secret-123',
      server_base_url: 'https://api.example.test',
    };

    const makeJsonRes = (status: number, body: Record<string, unknown>) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      clone: () => ({ text: async () => JSON.stringify(body) }),
      json: async () => body,
    });

    const mockFetch = jest
      .fn()
      .mockResolvedValueOnce(
        makeJsonRes(200, { ok: true, content: 'line1\nline2', truncated: false, total_bytes: 11, total_lines: 50 }),
      );
    global.fetch = mockFetch as unknown as typeof fetch;

    const res = await readCocoderFile(session, {
      deviceId: 'dev_1',
      path: '/repo/a.py',
      offset: 10,
      limit: 20,
    });
    expect(res).toEqual({
      ok: true,
      content: 'line1\nline2',
      truncated: false,
      totalBytes: 11,
      totalLines: 50,
      kind: undefined,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.example.test/api/cocoder/read_file',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer tok-secret-123' }),
        body: JSON.stringify({ device_id: 'dev_1', path: '/repo/a.py', offset: 10, limit: 20 }),
      }),
    );

    mockFetch.mockResolvedValueOnce(makeJsonRes(400, { detail: 'Executor dev_1 is offline' }));
    await expect(
      readCocoderFile(session, { deviceId: 'dev_1', path: '/repo/a.py' }),
    ).rejects.toThrow('Executor dev_1 is offline');

    mockFetch.mockResolvedValueOnce(makeJsonRes(200, { ok: false, error: 'Permission denied' }));
    await expect(
      readCocoderFile(session, { deviceId: 'dev_1', path: '/repo/a.py' }),
    ).rejects.toThrow('Permission denied');
  });

  test('utility helpers strip nav tail and classify errors accurately', () => {
    expect(stripLocalReadNavTail('a\nb\n\n[本次到第 2 行，共 10 行]')).toBe('a\nb');
    expect(classifyCodeRefReadError(new CocoderApiError('Executor x is offline', { status: 400 }))).toBe(
      'executor-offline',
    );
    expect(classifyCodeRefReadError(new CocoderApiError('Forbidden', { status: 403 }))).toBe('not-accessible');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'executor-offline')).toContain('foo.py');
    expect(formatCodeRefReadErrorMessage('/a/b/foo.py', 'not-accessible')).not.toContain('tok-secret');
  });
});
