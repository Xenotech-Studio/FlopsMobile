import { buildOutboundChatMessage } from '../src/chat/composerAttachments';
import { FLOPS_PLY_VIEWER_URL, isPlyAttachment, plyViewerInjection } from '../src/flowdoc-native-input/plyAttachment';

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

it('passes signed PLY addresses to the Flops viewer only after navigating to its exact page', () => {
  const url = 'https://files.example/opaque?signature=synthetic';
  const postMessage = jest.fn();
  const inject = new Function('location', 'window', plyViewerInjection(url));
  inject(new URL('https://example.test/ply-preview.html'), {postMessage});
  expect(postMessage).not.toHaveBeenCalled();
  inject(new URL(FLOPS_PLY_VIEWER_URL), {postMessage});
  expect(postMessage).toHaveBeenCalledWith({type: 'flops-ply-model', url}, 'https://flops.xenotech.studio');
  expect(new URL(FLOPS_PLY_VIEWER_URL).search).toBe('');
});
