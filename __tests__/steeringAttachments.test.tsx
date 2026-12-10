import React from 'react';
import { Image } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import { UserInjectionInline } from '../src/screens/chat/TaskEventCardView';
import { AttachmentIcon, AttachmentPreviewModal } from '../src/flowdoc-native-input/FlowDocBlocks';
import { injectionBlock } from '../src/utils/injectionIdentity';

jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({
  AttachmentIcon: () => null,
  AttachmentPreviewModal: () => null,
}));
jest.mock('../src/chat/UserMessageContent', () => ({ UserMessageContent: () => null }));
jest.mock('../src/context/ThemeContext', () => ({ useAppTheme: () => ({ colors: {} }) }));
jest.mock('@react-native-clipboard/clipboard', () => ({}));
jest.mock('react-native-vector-icons/Ionicons', () => () => null);
jest.mock('../src/context/TimeZoneContext', () => ({ useTimeZone: () => undefined }));
jest.mock("../src/utils/userTime", () => ({}));

const imageUrl = 'https://example.com/photo.png';
const pdf = { type: 'flops_attachment', url: 'https://example.com/report.pdf', filename: 'report.pdf' };
const csv = { type: 'flops_attachment', url: 'https://example.com/table.csv', filename: 'table.csv' };

test('mixed steering shows a right-hand image and opens every attachment once', () => {
  const block = injectionBlock({
    content: [{ type: 'image_url', image_url: { url: imageUrl } }, pdf],
    metadata: { flops_attachments: [{ url: imageUrl, filename: 'photo.png' }, csv] },
  });
  let view!: Renderer.ReactTestRenderer;
  act(() => { view = Renderer.create(<UserInjectionInline {...block} />); });
  const button = view.root.findAll(node => node.props.accessibilityLabel === '查看 3 个附件' && typeof node.props.onPress === 'function')[0];
  expect(view.root.findByType(Image).props.source.uri).toBe(imageUrl);
  expect(button).toBeDefined();
  act(() => button.props.onPress());
  expect(view.root.findByType(AttachmentPreviewModal).props.attachments.map((item: { url: string }) => item.url))
    .toEqual([imageUrl, pdf.url, csv.url]);
  act(() => view.unmount());
});

test('file-only steering uses the document icon and opens the existing preview', () => {
  let view!: Renderer.ReactTestRenderer;
  act(() => { view = Renderer.create(<UserInjectionInline {...injectionBlock({ content: [pdf] })} />); });
  const button = view.root.findAll(node => node.props.accessibilityLabel === '查看 1 个附件' && typeof node.props.onPress === 'function')[0];
  expect(view.root.findByType(AttachmentIcon).props.filename).toBe('report.pdf');
  expect(view.root.findAllByType(Image)).toHaveLength(0);
  expect(button).toBeDefined();
  act(() => button.props.onPress());
  expect(view.root.findByType(AttachmentPreviewModal).props.attachments[0].url).toBe(pdf.url);
  act(() => view.unmount());
});
