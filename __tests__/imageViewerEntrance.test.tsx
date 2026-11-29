import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Modal } from 'react-native';
import { cancelAnimation, withTiming } from 'react-native-reanimated';
import { buildImageSaveActions, ImageViewerProvider, useImageViewer } from '../src/components/imageViewer/ImageViewerProvider';

jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('react-native-orientation-locker', () => ({ unlockAllOrientations: jest.fn(), lockToPortrait: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: require('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock('../src/context/ThemeContext', () => ({ useAppTheme: () => ({ colors: { surface: '#fff' }, isDark: false }) }));
jest.mock('../src/context/SessionContext', () => ({ useSession: () => ({ session: {} }) }));
jest.mock('../src/components/imageViewer/downloadImage', () => ({ downloadImage: jest.fn().mockResolvedValue(undefined), saveImageToPhotos: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/flowdoc-native-input/attachmentDownload', () => ({ downloadAttachment: jest.fn() }));
jest.mock('../src/components/imageViewer/ImageActionSheet', () => ({ ImageActionSheet: () => null }));
jest.mock('../src/components/imageViewer/ZoomableImage', () => ({ ZoomableImage: 'ZoomableImage' }));
jest.mock('../src/components/imageViewer/ZoomableVisual', () => ({ ZoomableVisual: 'ZoomableVisual' }));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  useSharedValue: (value: unknown) => require('react').useRef({ value }).current,
  useAnimatedStyle: (callback: () => unknown) => callback(),
  // 遮罩保持动画起始值：关闭不能等动画跑完。
  withTiming: jest.fn(() => 1),
  cancelAnimation: jest.fn(),
}));

let api: ReturnType<typeof useImageViewer>;
function CaptureApi() { api = useImageViewer(); return null; }
let tree: Renderer.ReactTestRenderer;
afterEach(() => {
  act(() => tree?.unmount());
  jest.clearAllMocks();
});

test.each(['image', 'visual'])('%s mounts immediately and can close while the entrance cover is still opaque', kind => {
  act(() => { tree = Renderer.create(<ImageViewerProvider><CaptureApi /></ImageViewerProvider>); });
  const open = () => {
    if (kind === 'image') api.open({ images: [{ url: 'test.png' }] });
    else api.openVisual({ code: '<svg/>', mode: 'svg' });
  };
  act(open);
  const modal = tree.root.findByType(Modal);
  expect(modal.props.animationType).toBe('none');
  expect(modal.props.presentationStyle).toBe('fullScreen');
  const cover = tree.root.findAllByProps({ testID: 'preview-entrance-cover' })[0];
  expect(cover.props.pointerEvents).toBe('none');
  expect(cover.props.style[2].opacity).toBe(1);
  expect(withTiming).toHaveBeenCalledWith(0, { duration: 180 });
  const content = tree.root.findByType((kind === 'image' ? 'ZoomableImage' : 'ZoomableVisual') as any);
  // 不触发 onShow、onLayout 或图片/WebView 的加载完成事件。
  act(() => content.props.onRequestClose());
  expect(tree.root.findAllByType(Modal)).toHaveLength(0);
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
  act(open);
  expect(tree.root.findAllByType(Modal)).toHaveLength(1);
  expect(withTiming).toHaveBeenCalledTimes(2);
});

 test('long press exposes separate Photos and external-app actions', () => {
  const actions = buildImageSaveActions({url:'https://host/a.png', filename:'图'});
  expect(actions.map(a => a.label)).toEqual(['保存到相册', '在其他 App 中打开']);
  const downloads = require('../src/components/imageViewer/downloadImage');
  actions[0].onPress();
  expect(downloads.saveImageToPhotos).toHaveBeenCalledTimes(1);
  expect(downloads.downloadImage).not.toHaveBeenCalled();
  actions[1].onPress();
  expect(downloads.downloadImage).toHaveBeenCalledTimes(1);
 });
