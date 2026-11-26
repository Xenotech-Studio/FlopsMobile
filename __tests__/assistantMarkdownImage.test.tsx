import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Image, StyleSheet, Text } from 'react-native';
import {
  AssistantMarkdownImage,
  resolveMarkdownImageUri,
} from '../src/components/AssistantMarkdownImage';
import { MarkdownContent } from '../src/components/MarkdownContent';

jest.mock('../src/components/imageViewer', () => ({
  useImageViewer: () => ({ open: jest.fn(), openActions: jest.fn() }),
  filenameFromUrl: () => 'image.png',
  isSaveableUrl: () => true,
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({ colors: { surfaceMuted: '#eee', textMuted: '#777' } }),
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

let tree: Renderer.ReactTestRenderer;
const url = 'https://example.com/tool-snapshot.png';
const render = (node: React.ReactElement) =>
  act(() => {
    tree = Renderer.create(node);
  });
const frame = () =>
  tree.root.findAll(
    n => n.props.delayLongPress === 380 && Array.isArray(n.props.style),
  )[0];
const style = () => StyleSheet.flatten(frame().props.style);
const load = (width = 1080, height = 1920) =>
  act(() =>
    tree.root
      .findByType(Image)
      .props.onLoad({ nativeEvent: { source: { width, height } } }),
  );
afterEach(() => act(() => tree?.unmount()));

test('slow load reserves height and width before dimensions; success uses original portrait ratio on phone and iPad', () => {
  render(<AssistantMarkdownImage source={url} />);
  expect(style()).toMatchObject({ width: '100%', height: 220 });
  expect(tree.root.findByType(Text).props.children).toBe('图片加载中');
  load();
  expect(style().height).toBeUndefined();
  expect(style().aspectRatio).toBe(1080 / 1920);
  for (const width of [350, 760])
    expect(width / style().aspectRatio).toBeCloseTo((width * 1920) / 1080);
  expect(tree.root.findAllByType(Text)).toHaveLength(0);
});

test('failure/permission denial stays visible and never restarts on same-source rerenders', () => {
  render(<AssistantMarkdownImage source={url} />);
  act(() =>
    tree.root
      .findByType(Image)
      .props.onError({ nativeEvent: { error: '403 sensitive-url' } }),
  );
  act(() => tree.update(<AssistantMarkdownImage source={url} alt="updated" />));
  expect(style().height).toBe(220);
  expect(tree.root.findByType(Text).props.children).toBe(
    '图片加载失败或无权访问',
  );
  expect(JSON.stringify(tree.toJSON())).not.toContain('sensitive-url');
  act(() => tree.update(<AssistantMarkdownImage source={url + '?new'} />));
  expect(tree.root.findByType(Text).props.children).toBe('图片加载中');
});

test.each([
  '/Users/private/image.png',
  'file:///private/image.png',
  'resource://image/123',
  'javascript:alert(1)',
  'https://user:password@example.com/a',
  'https://',
  'https://example.com\\@evil.test/a',
])('unsupported source keeps a placeholder without a request: %s', source => {
  expect(resolveMarkdownImageUri(source)).toBeNull();
  render(<AssistantMarkdownImage source={source} />);
  expect(tree.root.findAllByType(Image)).toHaveLength(0);
  expect(style().height).toBe(220);
  expect(tree.root.findByType(Text).props.children).toBe(
    '图片引用暂不支持在此设备打开',
  );
});

test('ordinary remote images and raster data snapshots are accepted without URL rewriting', () => {
  for (const source of [
    url,
    'http://example.com/image.png',
    'data:image/png;base64,aGVsbG8=',
  ])
    expect(resolveMarkdownImageUri(source)).toBe(source);
});

test('real snapshot message shape passes Markdown parser; streaming append preserves loaded image instance and ratio', () => {
  // Observed original shape: local_read_file result.kind=image, result.url reused verbatim in Markdown.
  const toolResult = { kind: 'image', url, width: 1080, height: 1920 };
  const text = `### 1. 图\n\n![图](${toolResult.url})`;
  render(<MarkdownContent text={text} showCopyButton={false} />);
  const first = tree.root.findByType(Image);
  load();
  act(() =>
    tree.update(
      <MarkdownContent text={text + '\n\n流式追加'} showCopyButton={false} />,
    ),
  );
  expect(tree.root.findByType(Image)).toBe(first);
  expect(style().aspectRatio).toBe(1080 / 1920);
  act(() =>
    tree.update(
      <MarkdownContent
        text={text + `\n\n### 2. 图\n\n![图](${url}?2)`}
        showCopyButton={false}
      />,
    ),
  );
  expect(tree.root.findAllByType(Image)).toHaveLength(2);
  expect(tree.root.findAllByType(Image)[0]).toBe(first);
});

test('history remount reserves height and malformed size cannot collapse it', () => {
  render(<MarkdownContent text={`![图](${url})`} showCopyButton={false} />);
  load(0, 0);
  expect(style().height).toBe(220);
  act(() => tree.unmount());
  render(<MarkdownContent text={`![图](${url})`} showCopyButton={false} />);
  expect(style().height).toBe(220);
});

test('unsupported Markdown references keep visible blocks without inventing HTTPS URLs', () => {
  render(
    <MarkdownContent
      text={
        '![local](/Users/private/image.png)\n\n![resource](resource://image/1)'
      }
      showCopyButton={false}
    />,
  );
  expect(tree.root.findAllByType(Image)).toHaveLength(0);
  expect(
    tree.root
      .findAllByType(Text)
      .filter(n => n.props.children === '图片引用暂不支持在此设备打开'),
  ).toHaveLength(2);
});

test('streaming append preserves a failed image instead of pretending to load again', () => {
  const text = `![图](${url})`;
  render(<MarkdownContent text={text} showCopyButton={false} />);
  act(() => tree.root.findByType(Image).props.onError());
  act(() =>
    tree.update(
      <MarkdownContent text={text + '\n\n追加正文'} showCopyButton={false} />,
    ),
  );
  expect(
    tree.root
      .findAllByType(Text)
      .filter(n => n.props.children === '图片加载失败或无权访问'),
  ).toHaveLength(1);
});
