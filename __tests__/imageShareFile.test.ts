import { Alert, Image, NativeModules, PermissionsAndroid, Platform, Share } from 'react-native';
import Blob from 'react-native-blob-util';
import { downloadImage, saveImageToPhotos } from '../src/components/imageViewer/downloadImage';
import {
  detectShareImageFormat,
  imageShareFilename,
} from '../src/components/imageViewer/imageShareFile';
import { downloadAttachment } from '../src/flowdoc-native-input/attachmentDownload';

jest.mock('react-native-blob-util', () => ({
  config: jest.fn(),
  MediaCollection: { copyToMediaStore: jest.fn() },
  android: { actionViewIntent: jest.fn() },
  fs: {
    dirs: { CacheDir: '/cache', DocumentDir: '/documents' },
    mkdir: jest.fn(),
    slice: jest.fn(),
    readFile: jest.fn(),
    mv: jest.fn(),
    scanFile: jest.fn(),
    unlink: jest.fn(),
  },
}));
const png = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
const jpg = [255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1];
const signed = (bytes: readonly number[]) =>
  bytes.map(b => (b > 127 ? b - 256 : b));
const mockFetch = jest.fn();
beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
  NativeModules.FlopsPhotoLibrary = { authorize: jest.fn().mockResolvedValue(true), save: jest.fn().mockResolvedValue(true) };
  (Blob.MediaCollection.copyToMediaStore as jest.Mock).mockResolvedValue('content://image/1');
  (Blob.android.actionViewIntent as jest.Mock).mockResolvedValue(undefined);
  jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue(PermissionsAndroid.RESULTS.GRANTED);
  (Blob.config as jest.Mock).mockReturnValue({ fetch: mockFetch });
  mockFetch.mockResolvedValue({
    info: () => ({ status: 200, headers: { 'Content-Type': 'image/png' } }),
    path: () => '/documents/report.pdf',
  });
  for (const method of ['mkdir', 'slice', 'mv', 'unlink'] as const)
    (Blob.fs[method] as jest.Mock).mockResolvedValue(undefined);
  (Blob.fs.readFile as jest.Mock).mockResolvedValue(signed(png));
  jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
    success(1080, 1920);
  });
  jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction });
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

test.each([
  [
    'https://host/a.png?token=private',
    '以开盘价归一',
    'png',
    '以开盘价归一.png',
  ],
  ['https://host/a.jpg', 'photo.jpeg', 'jpg', 'photo.jpeg'],
  ['https://host/image?id=1', 'photo', 'png', 'photo.png'],
  ['https://host/image', 'photo.jpg', 'png', 'photo.png'],
  ['https://host/a%20b.png?x=1', undefined, 'png', 'a b.png'],
  [
    'https://host/a.png',
    '../secret/\u0000name.jpg',
    'png',
    '_secret__name.png',
  ],
  ['https://host/a.png', '...', 'png', 'image.png'],
] as const)(
  'safe format-preserving name: %s %s',
  (url, name, format, expected) => {
    expect(imageShareFilename(url, name, format)).toBe(expected);
  },
);

test.each([
  [png, 'png'],
  [jpg, 'jpg'],
  [signed(png), 'png'],
  [signed(jpg), 'jpg'],
  [[60, 104, 116, 109, 108], null],
] as const)('recognizes actual bytes', (bytes, expected) => {
  expect(detectShareImageFormat(bytes)).toBe(expected);
});

test.each([
  [png, 'png'],
  [jpg, 'jpg'],
  [signed(png), 'png'],
  [signed(jpg), 'jpg'],
] as const)(
  'image-only download validates and shares a correctly typed file URL',
  async (bytes, extension) => {
    (Blob.fs.readFile as jest.Mock).mockResolvedValue(bytes);
    await downloadImage(
      'https://host/no-extension?token=private',
      '以开盘价归一',
    );
    const uri = (Share.share as jest.Mock).mock.calls[0][0].url;
    expect(decodeURIComponent(uri)).toMatch(
      new RegExp('/以开盘价归一\\.' + extension + '$'),
    );
    expect(uri).not.toContain('token');
    expect(Image.getSize).toHaveBeenCalledWith(
      uri,
      expect.any(Function),
      expect.any(Function),
    );
    expect(Blob.fs.unlink).toHaveBeenCalledWith(
      expect.stringMatching(/^\/cache\/image-share-/),
    );
    expect(Alert.alert).not.toHaveBeenCalled();
  },
);

test.each(['403', 'html', 'corrupt', 'network'])(
  'failure %s never opens share and cleans temporary files',
  async failure => {
    if (failure === '403')
      mockFetch.mockResolvedValue({ info: () => ({ status: 403 }) });
    if (failure === 'html')
      (Blob.fs.readFile as jest.Mock).mockResolvedValue([
        60, 104, 116, 109, 108,
      ]);
    if (failure === 'corrupt')
      (Image.getSize as jest.Mock).mockImplementation((_uri, _ok, fail) =>
        fail(new Error('private URL')),
      );
    if (failure === 'network')
      mockFetch.mockRejectedValue(new Error('private URL'));
    await expect(downloadImage('https://host/a.png', '图')).rejects.toThrow(
      'Image save failed:',
    );
    expect(Share.share).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith(
      '保存图片失败',
      expect.not.stringContaining('private'),
    );
    expect(Blob.fs.unlink).toHaveBeenCalled();
  },
);

test('ordinary attachments keep the existing filename and share route', async () => {
  await downloadAttachment('https://host/report.pdf', 'report.pdf');
  expect(Blob.config).toHaveBeenCalledWith({ path: '/documents/report.pdf' });
  expect(Share.share).toHaveBeenCalledWith({
    url: 'file:///documents/report.pdf',
  });
  expect(Image.getSize).not.toHaveBeenCalled();
});

test.each([
  null,
  'iVBORw0KGgo=',
  new ArrayBuffer(16),
  [393, 80, 78, 71, 13, 10, 26, 10],
  [-375, 80, 78, 71, 13, 10, 26, 10],
  [137.5, 80, 78, 71, 13, 10, 26, 10],
  ['137', 80, 78, 71, 13, 10, 26, 10],
])('invalid binary representation is never coerced into PNG', value => {
  expect(detectShareImageFormat(value)).toBeNull();
});

test.each([
  ['permission', '没有权限下载此图片，或图片链接已失效。'],
  ['read', '无法读取已下载的图片文件，请重新保存。'],
  ['download', '图片下载失败，请检查网络后再试。'],
  ['format', '下载内容不是支持的图片格式，无法保存。'],
  ['decode', '图片文件损坏或无法解码，无法保存。'],
  ['share', '无法打开系统分享菜单或其他 App，请关闭其他弹窗后再试。'],
])('safe stage-specific message for %s', async (stage, message) => {
  const secret = new Error('https://private.example/image?credential=secret');
  if (stage === 'permission')
    mockFetch.mockResolvedValue({ info: () => ({ status: 401 }) });
  if (stage === 'download') mockFetch.mockRejectedValue(secret);
  if (stage === 'read')
    (Blob.fs.readFile as jest.Mock).mockRejectedValue(secret);
  if (stage === 'format')
    (Blob.fs.readFile as jest.Mock).mockResolvedValue([60, 104, 116, 109, 108]);
  if (stage === 'decode')
    (Image.getSize as jest.Mock).mockImplementation((_uri, _ok, fail) =>
      fail(secret),
    );
  if (stage === 'share') (Share.share as jest.Mock).mockRejectedValue(secret);
  await expect(downloadImage('https://host/a.png', '图')).rejects.toThrow(
    `Image save failed: ${stage}`,
  );
  expect(Alert.alert).toHaveBeenCalledWith('保存图片失败', message);
});

 test('save authorizes first, downloads once, writes Photos and never opens Share', async () => {
  await saveImageToPhotos('https://host/ipo-open.png?token=private', '以开盘价归一');
  expect(NativeModules.FlopsPhotoLibrary.authorize.mock.invocationCallOrder[0]).toBeLessThan(mockFetch.mock.invocationCallOrder[0]);
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(NativeModules.FlopsPhotoLibrary.save).toHaveBeenCalledWith(expect.stringMatching(/以开盘价归一\.png$/));
  expect(Share.share).not.toHaveBeenCalled();
  expect(Alert.alert).toHaveBeenCalledWith('已保存到相册');
 });
 test.each(['PHOTO_PERMISSION_DENIED', 'PHOTO_PERMISSION_RESTRICTED'])('permission %s prevents download and gives safe feedback', async code => {
  NativeModules.FlopsPhotoLibrary.authorize.mockRejectedValue({code});
  await expect(saveImageToPhotos('https://host/a.png')).rejects.toThrow('Image save failed: photo');
  expect(mockFetch).not.toHaveBeenCalled();
  expect(NativeModules.FlopsPhotoLibrary.save).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalledWith('已保存到相册');
 });
 test.each(['network', 'format', 'write'])('save failure %s never reports success', async stage => {
  if(stage === 'network') mockFetch.mockRejectedValue(new Error('secret'));
  if(stage === 'format') (Blob.fs.readFile as jest.Mock).mockResolvedValue([60,104,116,109,108]);
  if(stage === 'write') NativeModules.FlopsPhotoLibrary.save.mockRejectedValue({code:'PHOTO_WRITE_FAILED'});
  await expect(saveImageToPhotos('https://host/a.png')).rejects.toThrow();
  if(stage !== 'write') expect(NativeModules.FlopsPhotoLibrary.save).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalledWith('已保存到相册');
  expect(Share.share).not.toHaveBeenCalled();
 });
 test('Android modern MediaStore saves typed image without read permission or Share', async () => {
  Object.defineProperty(Platform, 'OS', {value:'android',configurable:true});
  Object.defineProperty(Platform, 'Version', {value:35,configurable:true});
  await saveImageToPhotos('https://host/image', '图');
  expect(Blob.MediaCollection.copyToMediaStore).toHaveBeenCalledWith({name:'图.png',parentFolder:'Flops',mimeType:'image/png'}, 'Image', expect.any(String));
  expect(PermissionsAndroid.request).not.toHaveBeenCalled();
  expect(Share.share).not.toHaveBeenCalled();
 });
 test('Android legacy denied write permission does not download or fake success', async () => {
  Object.defineProperty(Platform, 'OS', {value:'android',configurable:true});
  Object.defineProperty(Platform, 'Version', {value:28,configurable:true});
  (PermissionsAndroid.request as jest.Mock).mockResolvedValue('denied');
  await expect(saveImageToPhotos('https://host/a.png')).rejects.toThrow('photoPermission');
  expect(mockFetch).not.toHaveBeenCalled();
 });

test('Android legacy save scans the written file before reporting success', async () => {
  Object.defineProperty(Platform, 'OS', {value:'android',configurable:true});
  Object.defineProperty(Platform, 'Version', {value:28,configurable:true});
  (Blob.MediaCollection.copyToMediaStore as jest.Mock).mockResolvedValue('file:///storage/Pictures/Flops/image.png');
  (Blob.fs.scanFile as jest.Mock).mockResolvedValue(undefined);
  await saveImageToPhotos('https://host/a.png');
  expect(PermissionsAndroid.request).toHaveBeenCalledWith(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
  expect(Blob.fs.scanFile).toHaveBeenCalledWith([{path:'/storage/Pictures/Flops/image.png',mime:'image/png'}]);
  expect(Alert.alert).toHaveBeenCalledWith('已保存到相册');
});

test('Android external open uses the typed intent and keeps the file readable by its receiver', async () => {
  Object.defineProperty(Platform, 'OS', {value:'android',configurable:true});
  await downloadImage('https://host/a.png');
  expect(Blob.android.actionViewIntent).toHaveBeenCalledWith(expect.stringMatching(/a\.png$/), 'image/png', '在其他 App 中打开');
  expect(Blob.fs.unlink).not.toHaveBeenCalled();
  expect(Blob.MediaCollection.copyToMediaStore).not.toHaveBeenCalled();
});

test('missing native installation gives rebuild guidance without downloading', async () => {
  delete NativeModules.FlopsPhotoLibrary;
  await expect(saveImageToPhotos('https://host/a.png')).rejects.toThrow('nativeUnavailable');
  expect(mockFetch).not.toHaveBeenCalled();
  expect(Alert.alert).toHaveBeenCalledWith('保存图片失败', expect.stringContaining('重新编译'));
});
