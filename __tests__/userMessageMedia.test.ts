import {
  extractUserMessageImages,
  reconstructUserParts,
} from '../src/chat/userMessageMedia';
import { buildOutboundChatMessage } from '../src/chat/composerAttachments';
import { rawMessagesToLocal } from '../src/utils/chatLocalMessages';
import type { ConversationMessage } from '../src/api';

const image = (url: string) => ({ type: 'image_url', image_url: { url } });
const twin = (url: string, filename = 'image', mime_type = 'image/png') => ({
  type: 'flops_attachment',
  url,
  filename,
  mime_type,
});

test('strings and metadata-only attachments do not invent image parts', () => {
  expect(
    extractUserMessageImages('hello', { flops_attachments: [twin('a.png')] }),
  ).toEqual([]);
  expect(extractUserMessageImages([twin('a.png')])).toEqual([]);
  expect(extractUserMessageImages(null)).toEqual([]);
});

test('trimmed URL deduplication keeps first occurrence, order and original part keys', () => {
  expect(
    extractUserMessageImages([
      null,
      image(' a.png '),
      { type: 'image_url', image_url: 'b.png' },
      image('a.png'),
      image(''),
      { type: 'image_url', image_url: { url: 5 } },
      twin('a.png', 'first.png'),
      twin(' a.png ', 'second.png'),
    ]),
  ).toEqual([
    { url: 'a.png', key: 'i-1', filename: 'first.png', mimeType: 'image/png' },
    { url: 'b.png', key: 'i-2', filename: 'b.png', mimeType: '' },
  ]);
});

test('historical metadata restores twins once; any existing attachment suppresses reconstruction', () => {
  const metadata = { flops_attachments: [twin('a.png', 'saved.png')] };
  expect(extractUserMessageImages([image('a.png')], metadata)[0].filename).toBe(
    'saved.png',
  );
  const parts = [image('a.png'), twin('b.pdf', 'b.pdf')];
  expect(reconstructUserParts(parts, metadata)).toBe(parts);
  expect(extractUserMessageImages(parts, metadata)[0].filename).toBe('a.png');
});

test.each([
  ['https://x/a%20b.png?token=1#hash', 'image', 'a b.png'],
  ['https://x/a.jpg', 'custom.webp', 'custom.webp'],
  ['https://x/no-extension', 'label', 'label'],
  ['https://x/%ZZ', '', 'image'],
])('filename fallback for %s matches Desktop', (url, filename, expected) => {
  expect(
    extractUserMessageImages([image(url), twin(url, filename)])[0].filename,
  ).toBe(expected);
});

test('optimistic outbound and persisted parts yield identical images and preserve history text/files', () => {
  const attachments = [
    twin('a.png', 'shot.png'),
    twin('b.pdf', 'notes.pdf', 'application/pdf'),
  ];
  const outbound = buildOutboundChatMessage('look', attachments);
  const persisted = Array.isArray(outbound)
    ? outbound.filter(p => p.type !== 'flops_attachment')
    : outbound;
  // API currently declares string content, but server multimodal records contain arrays at runtime.
  const history = rawMessagesToLocal([
    {
      role: 'user',
      content: persisted,
      metadata: { flops_attachments: attachments },
    } as unknown as ConversationMessage,
  ]);
  expect(history[0]).toMatchObject({
    role: 'user',
    content: 'look',
    images: extractUserMessageImages(outbound),
  });
  expect(history[0].role === 'user' && history[0].attachments).toHaveLength(2);
  const local = rawMessagesToLocal([
    { role: 'user', content: outbound } as unknown as ConversationMessage,
  ]);
  expect(local[0]).toMatchObject({
    content: 'look',
    images: extractUserMessageImages(outbound),
  });
  expect(local[0].role === 'user' && local[0].attachments).toHaveLength(2);
});
