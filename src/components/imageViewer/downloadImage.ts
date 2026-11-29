import { Alert, Image, NativeModules, PermissionsAndroid, Platform, Share } from 'react-native';
import ReactNativeBlobUtil from 'react-native-blob-util';
import {
  detectShareImageFormat,
  imageShareFilename,
} from './imageShareFile';

let sequence = 0;
const SAVE_ERRORS = {
  source: '图片地址无效或不支持，无法下载。',
  storage: '无法创建或写入图片临时文件，请检查设备可用空间。',
  download: '图片下载失败，请检查网络后再试。',
  permission: '没有权限下载此图片，或图片链接已失效。',
  missing: '图片已不存在或链接已失效。',
  response: '图片服务器暂时无法提供文件，请稍后再试。',
  read: '无法读取已下载的图片文件，请重新保存。',
  format: '下载内容不是支持的图片格式，无法保存。',
  decode: '图片文件损坏或无法解码，无法保存。',
  share: '无法打开系统分享菜单或其他 App，请关闭其他弹窗后再试。',
  photoPermission: '未获准添加照片，请在系统设置中允许 Flops 添加照片后再试。',
  photoRestricted: '系统限制了添加照片，无法保存到相册。',
  photos: '无法写入系统相册，请检查设备可用空间后再试。',
  nativeUnavailable: '相册保存组件尚未安装，请重新编译并安装新版应用。',
} as const;

/** Both actions use the same validated, single-download pipeline. */
export function downloadImage(url: string, filename?: string, baseUrl?: string): Promise<void> {
  return processImage('open', url, filename, baseUrl);
}

export function saveImageToPhotos(url: string, filename?: string, baseUrl?: string): Promise<void> {
  return processImage('photos', url, filename, baseUrl);
}

async function processImage(action: 'open' | 'photos', url: string, filename?: string, baseUrl?: string): Promise<void> {
  const { fs } = ReactNativeBlobUtil;
  let directory: string | undefined;
  let stage: keyof typeof SAVE_ERRORS = 'source';
  let retainForExternalApp = false;
  try {
    const parsed = new URL(url, baseUrl);
    if (
      !['https:', 'http:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      throw new Error('invalid source');
    if (action === 'photos') {
      if (Platform.OS === 'ios') {
        stage = 'nativeUnavailable';
        if (!NativeModules.FlopsPhotoLibrary?.authorize || !NativeModules.FlopsPhotoLibrary?.save) throw new Error('module unavailable');
        stage = 'photoPermission';
        await NativeModules.FlopsPhotoLibrary.authorize();
      } else if (Platform.OS === 'android' && Number(Platform.Version) < 29) {
        stage = 'photoPermission';
        const permission = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
        if (permission !== PermissionsAndroid.RESULTS.GRANTED) throw new Error('permission denied');
      }
    }
    stage = 'storage';
    directory = `${fs.dirs.CacheDir}/image-share-${Date.now()}-${++sequence}`;
    await fs.mkdir(directory);
    const pending = `${directory}/download`;
    stage = 'download';
    const response = await ReactNativeBlobUtil.config({ path: pending }).fetch(
      'GET',
      parsed.toString(),
    );
    const status = response.info().status;
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      stage =
        status === 401 || status === 403
          ? 'permission'
          : status === 404
          ? 'missing'
          : 'response';
      throw new Error('download failed');
    }
    stage = 'read';
    // Read only the signature into JS, not the full image/base64 payload.
    const header = `${directory}/header`;
    await fs.slice(pending, header, 0, 16);
    const bytes: unknown = await fs.readFile(header, 'ascii');
    stage = 'format';
    const format = detectShareImageFormat(bytes);
    if (!format) throw new Error('unsupported image');
    const path = `${directory}/${imageShareFilename(url, filename, format)}`;
    stage = 'storage';
    await fs.mv(pending, path);
    const uri = `file://${path.split('/').map(encodeURIComponent).join('/')}`;
    // A header alone is insufficient: reject corrupt files before opening the system sheet.
    stage = 'decode';
    await new Promise<void>((resolve, reject) =>
      Image.getSize(
        uri,
        (width, height) => {
          if (width > 0 && height > 0) resolve();
          else reject(new Error('invalid image'));
        },
        reject,
      ),
    );
    const mimeType = format === 'jpg' ? 'image/jpeg' : `image/${format}`;
    if (action === 'photos') {
      stage = 'photos';
      if (Platform.OS === 'ios') {
        await NativeModules.FlopsPhotoLibrary.save(path);
      } else if (Platform.OS === 'android') {
        const saved = await ReactNativeBlobUtil.MediaCollection.copyToMediaStore(
          { name: path.split('/').pop()!, parentFolder: 'Flops', mimeType }, 'Image', path,
        );
        if (!saved) throw new Error('empty media result');
        if (Number(Platform.Version) < 29) {
          await fs.scanFile([{ path: decodeURIComponent(saved.replace(/^file:\/\//, '')), mime: mimeType }]);
        }
      } else { throw new Error('unsupported platform'); }
      Alert.alert('已保存到相册');
    } else {
      stage = 'share';
      if (Platform.OS === 'android') {
        await ReactNativeBlobUtil.android.actionViewIntent(path, mimeType, '在其他 App 中打开');
        // The Android intent resolves before the receiver reads. Keep this OS-purgeable cache,
        // not a public download or photo; iOS Share resolves on completion/dismissal instead.
        retainForExternalApp = true;
      } else {
        await Share.share({ url: uri });
      }
    }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'PHOTO_PERMISSION_DENIED') stage = 'photoPermission';
    if (code === 'PHOTO_PERMISSION_RESTRICTED') stage = 'photoRestricted';
    if (code === 'PHOTO_INVALID_FILE') stage = 'decode';
    // Only a fixed stage code and user-safe text escape this boundary, never native errors/URLs.
    Alert.alert('保存图片失败', SAVE_ERRORS[stage]);
    throw new Error(`Image save failed: ${stage}`);
  } finally {
    // Share resolves after completion/dismissal. No persistent download or automatic retry.
    if (directory && !retainForExternalApp) await fs.unlink(directory).catch(() => {});
  }
}
