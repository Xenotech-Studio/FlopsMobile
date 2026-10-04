/**
 * 全屏看图的**统一入口**。挂一次（App.tsx），任何地方 `useImageViewer().open(...)` 就能开。
 *
 * 为什么做成 Provider 而不是各处自己摆一个 Modal：图片出现在对话正文、文档 image 块、附件卡片…
 * 每处各写一个 Modal 就会出现 N 套手势、N 套"保存"逻辑。入口收成一个，手势与操作面板只有一份。
 *
 * 与既有 AttachmentPreviewModal（flowdoc-native-input/FlowDocBlocks.tsx）的分工：
 * 那个弹窗要处理 image/video/pdf/splatv 四种附件并带左右切换，是**多类型附件**预览；
 * 本 Provider 只管**纯图片**。两者共用 ZoomableImage 与 ImageActionSheet，所以"缩放手势"
 * 和"长按保存"只有一份实现；没有把它整体合并，是因为那边还绑着转屏、视频播放器、PDF 翻页，
 * 合并的收益不抵回归风险（评估记录在这里，别重复纠结）。
 *
 * 保存：复用 attachmentDownload.downloadAttachment —— iOS 走系统分享菜单（里面就有「存储图像」，
 * 由系统自己向相册写入，**不需要相册写权限、不需要新原生模块**），Android 走 DownloadManager
 * 存进「下载」目录并 scanFile 注册到媒体库。因此本功能是纯 JS 改动，不必重新打包安装。
 */
import React from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Orientation from 'react-native-orientation-locker';
import { useSession } from '../../context/SessionContext';
import { downloadAttachment } from '../../flowdoc-native-input/attachmentDownload';
import { ImageActionSheet, type ImageAction } from './ImageActionSheet';
import { ZoomableImage } from './ZoomableImage';
import { filenameFromUrl, isSaveableUrl } from './zoomMath';

export type ViewerImage = { url: string; filename?: string };

export type OpenImageViewerOptions = {
  images: ViewerImage[];
  /** 初始定位，默认 0 */
  index?: number;
};

type ImageViewerApi = {
  /** 开全屏查看 */
  open: (opts: OpenImageViewerOptions) => void;
  /**
   * 只弹长按操作面板（不进全屏）。
   *
   * 面板由 Provider 在**应用层**渲染，而不是各调用点自己摆一个 —— 正文内嵌图尤其关键：
   * markdown 的图片可能落在 `<Text>` 子树里，在那儿挂 Modal 在 Android 上会出事。
   * 顺带也让"保存图片"的构造只有一处。
   */
  openActions: (image: ViewerImage) => void;
};

const ImageViewerContext = React.createContext<ImageViewerApi | null>(null);

/** 拿到全屏看图入口。没挂 Provider 时返回一个 no-op，调用方不必判空（也不会崩）。 */
export function useImageViewer(): ImageViewerApi {
  const ctx = React.useContext(ImageViewerContext);
  return ctx ?? NOOP_API;
}
const NOOP_API: ImageViewerApi = { open: () => {}, openActions: () => {} };

/** 「保存图片」动作。非 http(s)（data:/file: 等）不给保存项 —— 下载器只认 http(s)。 */
export function buildImageSaveActions(
  image: ViewerImage | null,
  baseUrl?: string,
): ImageAction[] {
  const url = (image?.url ?? '').trim();
  if (!url || !isSaveableUrl(url)) return [];
  const name = (image?.filename ?? '').trim() || filenameFromUrl(url);
  return [
    {
      label: '保存图片',
      onPress: () => {
        void downloadAttachment(url, name, baseUrl).catch(() => {});
      },
    },
  ];
}

export function ImageViewerProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<{ images: ViewerImage[]; index: number } | null>(null);
  /** 正文长按（不进全屏）时的操作面板目标 */
  const [actionTarget, setActionTarget] = React.useState<ViewerImage | null>(null);
  const { session } = useSession();

  const open = React.useCallback((opts: OpenImageViewerOptions) => {
    const images = (opts.images ?? []).filter((i) => !!(i?.url ?? '').trim());
    if (images.length === 0) return;
    const index = Math.min(Math.max(opts.index ?? 0, 0), images.length - 1);
    setState({ images, index });
  }, []);

  const openActions = React.useCallback((image: ViewerImage) => {
    if (!(image?.url ?? '').trim()) return;
    setActionTarget(image);
  }, []);

  const api = React.useMemo<ImageViewerApi>(() => ({ open, openActions }), [open, openActions]);
  const close = React.useCallback(() => setState(null), []);

  const inlineActions = React.useMemo(
    () => buildImageSaveActions(actionTarget, session?.server_base_url),
    [actionTarget, session?.server_base_url],
  );

  return (
    <ImageViewerContext.Provider value={api}>
      {children}
      {/* 正文长按的操作面板：挂在应用层，与调用点的视图树无关（见 openActions 注释） */}
      <ImageActionSheet
        visible={actionTarget != null && inlineActions.length > 0}
        actions={inlineActions}
        onClose={() => setActionTarget(null)}
      />
      {state ? (
        <Modal
          visible
          animationType="fade"
          presentationStyle="fullScreen"
          supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}
          onRequestClose={close}
          statusBarTranslucent
        >
          {/* 内层 SafeAreaProvider：让安全区随 Modal 自身旋转重新测量（同 AttachmentPreviewModal
              的理由——不放它，横屏时仍会沿用竖屏 inset） */}
          <SafeAreaProvider>
            <ViewerBody images={state.images} initialIndex={state.index} onClose={close} />
          </SafeAreaProvider>
        </Modal>
      ) : null}
    </ImageViewerContext.Provider>
  );
}

function ViewerBody({
  images,
  initialIndex,
  onClose,
}: {
  images: ViewerImage[];
  initialIndex: number;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { session } = useSession();
  const [index, setIndex] = React.useState(initialIndex);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  /** 下滑跟手渐隐；同时也让顶栏淡出，避免"图走了栏还在"的割裂 */
  const backdrop = useSharedValue(1);

  /* 看图期间允许转屏：iPhone 平时锁竖屏，弹窗存活时解锁、关闭复锁。
     iPad（本就全向）/ Android（系统未锁）不动。与 AttachmentPreviewModal 同一套。 */
  React.useEffect(() => {
    if (Platform.OS !== 'ios' || Platform.isPad) return;
    Orientation.unlockAllOrientations();
    return () => {
      Orientation.lockToPortrait();
    };
  }, []);

  const current = images[index];
  const url = (current?.url ?? '').trim();
  const name = (current?.filename ?? '').trim() || filenameFromUrl(url);
  const canSave = isSaveableUrl(url);

  const onDismissProgress = React.useCallback(
    (v: number) => {
      backdrop.value = v;
    },
    [backdrop],
  );
  // 换图时把渐隐复位（上一张拖到半透明后翻页，不复位会一直灰着）
  React.useEffect(() => {
    backdrop.value = 1;
  }, [index, backdrop]);

  const handleSave = React.useCallback(() => {
    if (!canSave) return;
    void downloadAttachment(url, name, session?.server_base_url).catch(() => {});
  }, [canSave, url, name, session?.server_base_url]);

  const actions = React.useMemo<ImageAction[]>(
    () => buildImageSaveActions(current ?? null, session?.server_base_url),
    [current, session?.server_base_url],
  );

  const backdropStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));
  const chromeStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));

  return (
    <View style={styles.root}>
      <Animated.View style={[styles.blackout, backdropStyle]} />

      <ZoomableImage
        key={url}
        uri={url}
        onRequestClose={onClose}
        onLongPress={actions.length > 0 ? () => setSheetOpen(true) : undefined}
        onDismissProgress={onDismissProgress}
        style={styles.image}
      />

      {/* 顶栏：关闭 + 计数 + 保存。放在图之上，跟着渐隐一起淡出。 */}
      <Animated.View
        style={[styles.topBar, { paddingTop: Math.max(insets.top, 8) }, chromeStyle]}
        pointerEvents="box-none"
      >
        <Pressable style={styles.iconBtn} onPress={onClose} accessibilityLabel="关闭">
          <Ionicons name="close" size={22} color="#fff" />
        </Pressable>
        {images.length > 1 ? (
          <Text style={styles.counter}>{`${index + 1} / ${images.length}`}</Text>
        ) : (
          <View style={styles.counterSpacer} />
        )}
        {canSave ? (
          <Pressable style={styles.iconBtn} onPress={handleSave} accessibilityLabel="保存图片">
            <Ionicons name="download-outline" size={20} color="#fff" />
          </Pressable>
        ) : (
          <View style={styles.iconBtn} />
        )}
      </Animated.View>

      {/* 多图左右翻：用按钮而不是横向滑动——横滑会和"放大后拖动"抢手势，
          在只有一两张图的常见场景里得不偿失。 */}
      {images.length > 1 ? (
        <Animated.View style={chromeStyle} pointerEvents="box-none">
          {index > 0 ? (
            <Pressable
              style={[styles.navBtn, { left: Math.max(insets.left, 8) }]}
              onPress={() => setIndex((i) => Math.max(0, i - 1))}
              accessibilityLabel="上一张"
            >
              <Ionicons name="chevron-back" size={22} color="#fff" />
            </Pressable>
          ) : null}
          {index < images.length - 1 ? (
            <Pressable
              style={[styles.navBtn, { right: Math.max(insets.right, 8) }]}
              onPress={() => setIndex((i) => Math.min(images.length - 1, i + 1))}
              accessibilityLabel="下一张"
            >
              <Ionicons name="chevron-forward" size={22} color="#fff" />
            </Pressable>
          ) : null}
        </Animated.View>
      ) : null}

      <ImageActionSheet
        visible={sheetOpen}
        actions={actions}
        onClose={() => setSheetOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  blackout: { ...StyleSheet.absoluteFillObject, backgroundColor: '#000' },
  image: { ...StyleSheet.absoluteFillObject },
  topBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingBottom: 8,
    gap: 8,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  counter: { flex: 1, textAlign: 'center', color: 'rgba(255,255,255,0.75)', fontSize: 12 },
  counterSpacer: { flex: 1 },
  navBtn: {
    position: 'absolute',
    top: '50%',
    marginTop: -22,
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
});

export default ImageViewerProvider;
