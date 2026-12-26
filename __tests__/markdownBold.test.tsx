import React from 'react';
import renderer from 'react-test-renderer';
import { Text } from 'react-native';
import { MarkdownContent } from '../src/components/MarkdownContent';
import { stableMarkdownTree } from '../src/components/stableMarkdownTree';
import {
  DEFAULT_BOLD_SENTINEL,
  normalizeMarkdownBold,
} from '../src/components/normalizeMarkdownBold';
import { ThemeProvider } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
}));

jest.mock('@react-native-clipboard/clipboard', () => ({
  setString: jest.fn(),
}));

jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');

jest.mock('../src/components/AssistantMarkdownImage', () => ({
  AssistantMarkdownImage: 'AssistantMarkdownImage',
}));

jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  FlowDocAttachment: 'FlowDocAttachment',
}));

jest.mock('../src/components/codeRef/CodeRefViews', () => ({
  CodeClipCard: 'CodeClipCard',
  CodeRefInlinePill: 'CodeRefInlinePill',
}));

jest.mock('../src/components/UsageDetailModal', () => ({
  UsageDetailModal: () => null,
}));

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  if (typeof style === 'object') return style as Record<string, unknown>;
  return {};
}

function collectText(node: renderer.ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map((c) => collectText(c as renderer.ReactTestInstance | string)).join('');
}

function renderMobileMarkdown(text: string, isStreaming = false) {
  let tree!: renderer.ReactTestRenderer;
  renderer.act(() => {
    tree = renderer.create(
      <ThemeProvider>
        <MarkdownContent text={text} isStreaming={isStreaming} />
      </ThemeProvider>,
    );
  });
  const textNodes = tree.root.findAllByType(Text);
  const fullText = collectText(tree.root);
  const isBoldTextNode = (n: renderer.ReactTestInstance) =>
    flattenStyle(n.props.style).fontWeight === '700';
  const hasBoldTextAncestor = (n: renderer.ReactTestInstance) => {
    let cur = n.parent;
    while (cur) {
      if (cur.type === Text && isBoldTextNode(cur)) return true;
      cur = cur.parent;
    }
    return false;
  };
  const strongTexts = textNodes
    .filter((n) => isBoldTextNode(n) && !hasBoldTextAncestor(n))
    .map((n) => collectText(n));
  renderer.act(() => {
    tree.unmount();
  });
  return { fullText, strongTexts };
}

function collectAstStrongTexts(nodes: unknown): string[] {
  const out: string[] = [];
  const walkText = (n: any): string => {
    if (!n) return '';
    if (typeof n.content === 'string' && n.content) return n.content;
    if (Array.isArray(n.children)) return n.children.map(walkText).join('');
    return '';
  };
  const visit = (n: any) => {
    if (!n) return;
    if (Array.isArray(n)) {
      n.forEach(visit);
      return;
    }
    if (n.type === 'strong') {
      out.push(walkText(n));
      return;
    }
    if (Array.isArray(n.children)) n.children.forEach(visit);
  };
  visit(nodes);
  return out;
}

describe('Mobile Markdown bold compatibility', () => {
  test('renders exact screenshot message bold properly without literal asterisks', () => {
    const screenshotText = [
      '**阅读器已经调整并在网站生效。 **现在右侧按「系统提示词」默认展开；技术信息收进按需查看的区域。',
      '这次界面修改已本地提交，**尚未推送**；之前同步到 main 的记录未变动。',
    ].join('\n\n');

    const { fullText, strongTexts } = renderMobileMarkdown(screenshotText);
    expect(strongTexts).toEqual(['阅读器已经调整并在网站生效。', '尚未推送']);
    expect(fullText).not.toContain('**');
    expect(fullText).not.toMatch(/[\uE000-\uF8FF]/);
  });

  test('renders no-space CJK/punctuation adjacent bold cleanly without leaking sentinel', () => {
    const cases: Array<[string, string[]]> = [
      ['**阅读器已经调整并在网站生效。**现在右侧按「系统提示词」', ['阅读器已经调整并在网站生效。']],
      ['这是**「重点」**内容', ['「重点」']],
      ['比如**（备注）**说明', ['（备注）']],
      ['**100%**完成', ['100%']],
      ['**C++**开发', ['C++']],
      ['**「一」**和**「二」**', ['「一」', '「二」']],
      ['** 开头空格**和**结尾空格 **', ['开头空格', '结尾空格']],
      ['**foo `bar`**现', ['foo bar']],
      ['***粗斜体。 ***后面', ['粗斜体。']],
      ['***粗斜体。***后面', ['粗斜体。']],
    ];

    for (const [src, expectedStrong] of cases) {
      const { fullText, strongTexts } = renderMobileMarkdown(src);
      expect(strongTexts).toEqual(expectedStrong);
      expect(fullText).not.toContain('**');
      expect(fullText).not.toMatch(/[\uE000-\uF8FF]/);
    }
  });

  test('preserves escapes, code blocks, inline code, math, literal operators, and multiline/streaming', () => {
    expect(renderMobileMarkdown('\\*\\*转义。 \\*\\*后面').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('`**代码。 **`外面').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('```md\n**围栏。 **不改\n```').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('2 ** 3 ** 4').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('** first\n** second').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('$x ** y ** z$').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('\\(x ** y ** z\\)').strongTexts).toEqual([]);
    expect(renderMobileMarkdown('- **列表项。 **后续').strongTexts).toEqual(['列表项。']);
    expect(renderMobileMarkdown('**跨行\n加粗。 **后续').strongTexts).toEqual(['跨行\n加粗。']);
    expect(renderMobileMarkdown('> **跨行\n> 引用加粗。 **后续').strongTexts).toEqual([
      '跨行\n引用加粗。',
    ]);
    expect(renderMobileMarkdown('**未闭合开头，后面有 **正常加粗** 结束').strongTexts).toEqual([
      '正常加粗',
    ]);

    // Streaming unclosed vs closed
    const streamFull = '**阅读器已经调整并在网站生效。 **现在还有 **尚未推送**';
    const unclosed = '**阅读器已经调整并在网站生效。 ';
    expect(renderMobileMarkdown(unclosed, true).strongTexts).toEqual([]);
    const halfClosed = '**阅读器已经调整并在网站生效。 **现在还有 **尚未推送';
    expect(renderMobileMarkdown(halfClosed, true).strongTexts).toEqual([
      '阅读器已经调整并在网站生效。',
    ]);
    expect(renderMobileMarkdown(streamFull, false).strongTexts).toEqual([
      '阅读器已经调整并在网站生效。',
      '尚未推送',
    ]);
  });

  test('avoids PUA collision and coexists with flops_ref & open fences', () => {
    const withPua = `图标 ${DEFAULT_BOLD_SENTINEL} **生效。**现在`;
    const norm = normalizeMarkdownBold(withPua);
    expect(norm.sentinel).not.toBeNull();
    expect(norm.sentinel).not.toBe(DEFAULT_BOLD_SENTINEL);
    const { fullText, strongTexts } = renderMobileMarkdown(withPua);
    expect(strongTexts).toEqual(['生效。']);
    expect(fullText).toContain(DEFAULT_BOLD_SENTINEL);
    expect(fullText).not.toContain(norm.sentinel!);

    const withRef =
      '**阅读器已经调整并在网站生效。 **请看 <flops_ref path="/abs/app.tsx" line_start="1" line_end="2" device_id="dev_1"/> 完';
    expect(collectAstStrongTexts(stableMarkdownTree(withRef, false))).toEqual([
      '阅读器已经调整并在网站生效。',
    ]);
  });
});
