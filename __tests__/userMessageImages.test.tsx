import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Image, Text } from 'react-native';
import { UserMessageImages } from '../src/chat/UserMessageImages';
import { UserMessageContent } from '../src/chat/UserMessageContent';

const mockOpen = jest.fn();
jest.mock('../src/components/imageViewer', () => ({
  useImageViewer: () => ({ open: mockOpen }),
}));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({ colors: { textMuted: '#888' }, isDark: false }),
}));
jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  FlowDocAttachment: 'FlowDocAttachment',
}));

const images = ['one.png', 'two.png'].map((url, i) => ({
  url,
  key: `i-${i}`,
  filename: url,
  mimeType: 'image/png',
}));
let tree: Renderer.ReactTestRenderer;
afterEach(() => {
  act(() => tree?.unmount());
  jest.clearAllMocks();
});

test('opens the existing viewer at the selected image with the whole message gallery', () => {
  act(() => {
    tree = Renderer.create(<UserMessageImages images={images} />);
  });
  act(() =>
    tree.root
      .findAll(
        node =>
          node.props.accessibilityLabel === '查看图片 two.png' &&
          typeof node.props.onPress === 'function',
      )[0]
      .props.onPress(),
  );
  expect(mockOpen).toHaveBeenCalledWith({ images, index: 1 });
});

test('load failure keeps a visible card and preview action; changed URL resets failure', () => {
  act(() => {
    tree = Renderer.create(<UserMessageImages images={images} />);
  });
  act(() => tree.root.findAllByType(Image)[0].props.onError());
  expect(tree.root.findByType(Text).props.children).toBe('图片加载失败');
  act(() =>
    tree.root
      .findAll(
        node =>
          node.props.accessibilityLabel === '查看图片 one.png' &&
          typeof node.props.onPress === 'function',
      )[0]
      .props.onPress(),
  );
  expect(mockOpen).toHaveBeenCalledWith({ images, index: 0 });
  act(() =>
    tree.update(
      <UserMessageImages images={[{ ...images[0], url: 'replacement.png' }]} />,
    ),
  );
  expect(tree.root.findAllByType(Text)).toHaveLength(0);
  expect(tree.root.findByType(Image).props.source.uri).toBe('replacement.png');
});

test('no images leaves no image wrapper', () => {
  act(() => {
    tree = Renderer.create(<UserMessageImages />);
  });
  expect(tree.toJSON()).toBeNull();
});

test('image attachment twins disappear from the bubble, while ordinary file links remain', () => {
  act(() => {
    tree = Renderer.create(
      <UserMessageContent
        content="look"
        images={images}
        attachments={[
          { url: ' one.png ', filename: 'one.png' },
          { url: 'notes.pdf', filename: 'notes.pdf' },
        ]}
      />,
    );
  });
  const links = tree.root.findAll(
    node => node.type === ('FlowDocAttachment' as unknown),
  );
  expect(links).toHaveLength(1);
  expect(links[0].props.url).toBe('notes.pdf');
});
