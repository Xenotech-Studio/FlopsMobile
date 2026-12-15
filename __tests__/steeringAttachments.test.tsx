import React from 'react';
import { ActivityIndicator, Image, Text } from 'react-native';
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
jest.mock('react-native-vector-icons/Ionicons', () => {
  const ReactLib = require('react');
  return function MockIonicons(props: Record<string, unknown>) {
    return ReactLib.createElement('MockIonicons', props);
  };
});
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

test('recall action renders as an icon button immediately left of the attachment square with full accessibility', () => {
  const onRecall = jest.fn();
  const block = injectionBlock({
    content: [{ type: 'text', text: '中途补充说明' }, { type: 'image_url', image_url: { url: imageUrl } }],
  });
  let view!: Renderer.ReactTestRenderer;
  act(() => {
    view = Renderer.create(<UserInjectionInline {...block} onRecall={onRecall} />);
  });

  const buttons = view.root.findAll(
    node => node.props.accessibilityRole === 'button' && typeof node.props.onPress === 'function',
  );
  // Deduplicate Pressable wrapper + inner component if both carry props, preserving tree order
  const uniqueButtons = buttons.filter((btn, idx) => !buttons.slice(0, idx).some(prev => prev.findAll(n => n === btn).length > 0));
  expect(uniqueButtons).toHaveLength(2);
  const [recallBtn, attachBtn] = uniqueButtons;
  expect(recallBtn.props.accessibilityRole).toBe('button');
  expect(recallBtn.props.accessibilityLabel).toBe('收回待发');
  expect(recallBtn.props.accessibilityHint).toBe('若助手尚未消化，移回待发队列');
  expect(recallBtn.props.accessibilityState).toEqual({ disabled: false, busy: false });
  expect(attachBtn.props.accessibilityLabel).toBe('查看 1 个附件');

  // Icon button: renders undo icon and no text label inside the recall button
  expect(recallBtn.findAllByType(Text)).toHaveLength(0);
  const icons = recallBtn.findAll(node => (node.type as unknown) === 'MockIonicons');
  expect(icons).toHaveLength(1);
  expect(icons[0].props.name).toBe('arrow-undo-outline');

  act(() => recallBtn.props.onPress());
  expect(onRecall).toHaveBeenCalledTimes(1);
  act(() => view.unmount());
});

test('recall icon button preserves busy spinner and disabled states', () => {
  const onRecall = jest.fn();
  const block = injectionBlock({ content: '正在收回测试' });
  let view!: Renderer.ReactTestRenderer;
  act(() => {
    view = Renderer.create(<UserInjectionInline {...block} onRecall={onRecall} recalling />);
  });

  const findRecallBtn = () =>
    view.root.findAll(
      node => node.props.accessibilityRole === 'button' && typeof node.props.onPress === 'function',
    )[0];

  const recallBtn = findRecallBtn();
  expect(recallBtn.props.disabled).toBe(true);
  expect(recallBtn.props.accessibilityLabel).toBe('正在收回待发');
  expect(recallBtn.props.accessibilityState).toEqual({ disabled: true, busy: true });
  expect(recallBtn.findAllByType(ActivityIndicator)).toHaveLength(1);
  expect(recallBtn.findAllByType(Text)).toHaveLength(0);

  act(() => {
    view.update(<UserInjectionInline {...block} onRecall={onRecall} recalling={false} recallDisabled />);
  });
  const disabledBtn = findRecallBtn();
  expect(disabledBtn.props.disabled).toBe(true);
  expect(disabledBtn.props.accessibilityLabel).toBe('收回待发');
  expect(disabledBtn.props.accessibilityState).toEqual({ disabled: true, busy: false });
  expect(disabledBtn.findAllByType(ActivityIndicator)).toHaveLength(0);
  expect(disabledBtn.findAll(node => (node.type as unknown) === 'MockIonicons')[0].props.name).toBe('arrow-undo-outline');
  act(() => view.unmount());
});
