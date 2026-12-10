import '../test-support/flopsRefsTestSetup';
import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Linking, StyleSheet, Text } from 'react-native';
import wire from '../test-support/flops-refs-wire.json';
import { base64ToBytes, decryptMessageLocal } from '../src/lib/srp';
import { rawMessagesToLocal, type ChatMessage } from '../src/utils/chatLocalMessages';
import { withoutPersistedInjections, upsertInjection } from '../src/utils/injectionIdentity';
import type { ConversationMessage } from '../src/api';
import { flopsRefsUnavailable, flopsRefsForView, requireReadableFlopsRefs, requireReadableQueueMessage } from '../src/chat/flopsRefsState';
import { hydrateUserMessageToSlateDocument, serializeSlateDocumentToUserMessage } from '../src/chat/flopsRefs';
import { UserMessageContent } from '../src/chat/UserMessageContent';
import { UserMessageImages } from '../src/chat/UserMessageImages';

jest.mock('../src/context/ThemeContext', () => ({ useAppTheme: () => ({ colors: {}, isDark: false }) }));
jest.mock('../src/flowdoc-native-input/FlowDocBlocks', () => ({ FlowDocAttachment: 'FlowDocAttachment' }));
const mockOpenImageViewer = jest.fn();
jest.mock('../src/components/imageViewer', () => ({ useImageViewer: () => ({ open: mockOpenImageViewer }) }));
const key = base64ToBytes(wire.key_base64);
type UserMessage = Extract<ChatMessage, { role: 'user' }>;
let tree: Renderer.ReactTestRenderer;
afterEach(() => act(() => tree?.unmount()));

function renderMessage(message: UserMessage) {
  act(() => {
    tree = Renderer.create(<UserMessageContent content={message.content}
      flopsRefs={message.flops_refs} refsUnavailable={flopsRefsUnavailable(message)} selectable />);
  });
  return tree;
}

test.each(['legacy', 'encrypted'])('%s format reconstructs the same history pill and edit snapshot', format => {
  const raw = format === 'legacy' ? wire.plain : decryptMessageLocal(wire.stored, key);
  const [local] = rawMessagesToLocal([raw as ConversationMessage]) as UserMessage[];
  renderMessage(local);
  expect(tree.root.findAllByType(Text).filter(n => n.props.children === '@标题[1]')).toHaveLength(1);
  expect(() => requireReadableFlopsRefs(local)).not.toThrow();
  const refs = local.flops_refs!;
  const doc = hydrateUserMessageToSlateDocument(local.content, refs);
  const serialized = serializeSlateDocumentToUserMessage(doc, new Map(refs.map(r => [r.key, r])));
  expect(serialized.content).toBe(wire.plain.content);
  expect(serialized.flops_refs).toEqual(wire.plain.metadata.flops_refs);
  expect(serializeSlateDocumentToUserMessage([{ type: 'paragraph', children: [{ text: 'cleared' }] }], new Map()).flops_refs).toEqual([]);
});

test.each([null, new Uint8Array(32).fill(1)])('unreadable refs survive local conversion and block copy/edit/send', badKey => {
  const failed = decryptMessageLocal(wire.stored, badKey);
  failed.content = '正文仍可读';
  const [local] = rawMessagesToLocal([failed as ConversationMessage]) as UserMessage[];
  expect(local.flops_refs_ciphertext).toBe(wire.stored.metadata.flops_refs_ciphertext);
  expect(local.flops_refs_decryption_error).toBe(badKey ? 'decrypt_failed' : 'missing_key');
  expect(local).not.toHaveProperty('flops_refs');
  renderMessage(local);
  expect(tree.root.findByProps({ accessibilityRole: 'alert' }).props.children).toMatch('引用尚未解锁或解密失败');
  expect(JSON.stringify(tree.toJSON())).toContain('正文仍可读');
  expect(JSON.stringify(tree.toJSON())).not.toContain(wire.stored.metadata.flops_refs_ciphertext);
  expect(tree.root.findAllByType(Text).some(n => n.props.selectable === true)).toBe(false);
  expect(() => requireReadableFlopsRefs(local)).toThrow();
  expect(() => requireReadableQueueMessage(failed)).toThrow();
});

test('ciphertext present with stale plaintext never renders a false pill, even without an error flag', () => {
  const fields = flopsRefsForView({ ...wire.stored.metadata, flops_refs: wire.plain.metadata.flops_refs });
  expect(fields).not.toHaveProperty('flops_refs');
  expect(fields.flops_refs_decryption_error).toBe('missing_key');
  renderMessage({ role: 'user', content: wire.plain.content, ...fields });
  expect(tree.root.findByProps({ accessibilityRole: 'alert' })).toBeTruthy();
  expect(tree.root.findAllByType(Text).filter(n => n.props.children === '@标题[1]')).toHaveLength(0);
});

test('injection history also retains refs and unreadable ciphertext state', () => {
  for (const keyOrNull of [key, null]) {
    const injection = { ...decryptMessageLocal(wire.stored, keyOrNull), role: 'user', arrival: 'injection' };
    const [assistant] = rawMessagesToLocal([{ role: 'assistant', content: 'running' }, injection as ConversationMessage]);
    expect(assistant.role).toBe('assistant');
    if (assistant.role !== 'assistant') throw new Error('expected assistant');
    const block = assistant.blocks!.find(b => b.type === 'user_injection')!;
    expect(flopsRefsUnavailable(block)).toBe(keyOrNull === null);
    if (block.type === 'user_injection') {
      if (keyOrNull) expect(block.flops_refs).toEqual(wire.plain.metadata.flops_refs);
      else expect(block.flops_refs_ciphertext).toBe(wire.stored.metadata.flops_refs_ciphertext);
    }
  }
});

test('queue operations also reject unreadable body when refs alone are readable', () => {
  expect(() => requireReadableQueueMessage({ content_ciphertext: 'locked', metadata: wire.plain.metadata })).toThrow('待发消息');
  expect(() => requireReadableQueueMessage({ content: '[encrypted content — decrypt failed]' })).toThrow('待发消息');
});


test('ref-only steering renders a link and reconciles a pre-output history bubble by identity', () => {
  const url = 'https://example.test/browser';
  const metadata = {
    flops_refs: [{
      key: 'browser', kind: 'browser_tab_full', title: 'Browser', mention_text: '@Browser',
      source: { url },
    }],
  };
  const raw = { role: 'user' as const, arrival: 'injection', content: '', _msg_id: 'web-ref', metadata };
  const [saved] = rawMessagesToLocal([raw]) as UserMessage[];
  const [live] = upsertInjection([], raw);
  expect(withoutPersistedInjections([live], [saved])).toEqual([]);
  renderMessage(saved);
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  try {
    const link = tree.root.findAllByType(Text).find(node => node.props.accessibilityRole === 'link');
    expect(link?.props.children).toBe('@Browser');
    act(() => link?.props.onPress());
    expect(open).toHaveBeenCalledWith(url);
  } finally {
    open.mockRestore();
  }
});


test('compact thumbnails use half of the available image clearance and open the full gallery', () => {
  const images = ['first', 'second'].map(key => ({
    key, url: `https://example.test/${key}.png`, filename: `${key}.png`, mimeType: 'image/png',
  }));
  act(() => {
    tree = Renderer.create(<UserMessageImages images={images} compactRowHeight={34} />);
  });
  const card = tree.root.findAll(node => node.props.accessibilityLabel === '查看 2 张图片' && typeof node.props.onPress === 'function')[0];
  expect(StyleSheet.flatten(card.props.style)).toMatchObject({ width: 29, height: 29 });
  expect(card.props.accessibilityLabel).toBe('查看 2 张图片');
  act(() => card.props.onPress());
  expect(mockOpenImageViewer).toHaveBeenCalledWith({ images, index: 0 });
});
