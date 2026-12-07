import { buildOutboundChatMessage } from '../src/chat/composerAttachments';
import { isPlyAttachment } from '../src/flowdoc-native-input/plyAttachment';

it('preserves PLY as a file even when the picker labels it as an image', () => {
  const url = 'https://files.example/model';
  const ply = { url, filename: ' Model.Ply ', mime_type: 'image/png' };
  expect(isPlyAttachment(ply.filename)).toBe(true);
  expect(isPlyAttachment('Model.ply.png')).toBe(false);
  expect(buildOutboundChatMessage('Model', [ply])).toEqual([
    {type: 'text', text: 'Model'},
    {
      type: 'flops_attachment',
      url,
      filename: ply.filename,
      mime_type: ply.mime_type,
      presentation: 'url_only',
    },
  ]);
  expect(buildOutboundChatMessage('Picture', [{...ply, filename: 'picture.png'}])).toContainEqual({
    type: 'image_url',
    image_url: {url},
  });
});
