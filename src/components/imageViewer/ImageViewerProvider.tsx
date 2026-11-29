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
 * 保存到相册与打开其他 App 分开，复用下载与图片校验；普通附件保持独立下载器。
 */
import React from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  ToastAndroid,
  View,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Orientation from 'react-native-orientation-locker';
import { useAppTheme } from '../../context/ThemeContext';
import { useSession } from '../../context/SessionContext';
import { downloadImage, saveImageToPhotos } from './downloadImage';
import { ImageActionSheet, type ImageAction } from './ImageActionSheet';
import { ZoomableImage } from './ZoomableImage';
import { ZoomableVisual } from './ZoomableVisual';
import { PreviewEntrance } from './PreviewEntrance';
import { filenameFromUrl, isSaveableUrl } from './zoomMath';

export type ViewerImage = { url: string; filename?: string };

/** 示意图（visual）全屏预览的入参：带源码，全屏里仍是实时渲染（不走预渲染图）。 */
export type ViewerVisual = {
  code: string;
  /** 'svg' | 'html' */
  mode: string;
  title?: string;
  /** 若节点上恰好有 PNG 镜像，长按面板里多一个"保存图片"；大多数文档没有，详见 openVisual 注释 */
  png?: string;
};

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
  /**
   * 开示意图全屏预览（对话图卡 / 文档 visual 块共用）。
   *
   * 全屏里**继续实时渲染源码**（PNG 路线已被否掉），缩放靠 WebView 的页面缩放保证锐利，
   * 细节见 ZoomableVisual。长按面板默认只有「复制源码」——真正的"保存图片"需要把矢量
   * 栅格化成位图，而对话侧的 tool result 里没有任何图片 URL、文档节点上的 png 也大多不存在，
   * 要做就得引入原生截图模块（见本轮汇报）。传了 png 的话会额外出现「保存图片」。
   */
  openVisual: (visual: ViewerVisual) => void;
};

const ImageViewerContext = React.createContext<ImageViewerApi | null>(null);

/** 拿到全屏看图入口。没挂 Provider 时返回一个 no-op，调用方不必判空（也不会崩）。 */
export function useImageViewer(): ImageViewerApi {
  const ctx = React.useContext(ImageViewerContext);
  return ctx ?? NOOP_API;
}
const NOOP_API: ImageViewerApi = {
  open: () => {},
  openActions: () => {},
  openVisual: () => {},
};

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
      label: '保存到相册',
      icon: 'download-outline',
      onPress: () => {
        void saveImageToPhotos(url, name, baseUrl).catch(() => {});
      },
    },
    {
      label: '在其他 App 中打开',
      icon: 'share-outline',
      onPress: () => { void downloadImage(url, name, baseUrl).catch(() => {}); },
    },
  ];
}

/** 全屏预览的内容：位图 或 示意图。两者共用同一个 Modal 外壳、顶栏与操作面板。 */
type ViewerTarget =
  | { kind: 'image'; images: ViewerImage[]; index: number }
  | { kind: 'visual'; visual: ViewerVisual };

export function ImageViewerProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<ViewerTarget | null>(null);
  const { colors } = useAppTheme();
  /** 正文长按（不进全屏）时的操作面板目标 */
  const [actionTarget, setActionTarget] = React.useState<ViewerImage | null>(null);
  const { session } = useSession();

  const open = React.useCallback((opts: OpenImageViewerOptions) => {
    const images = (opts.images ?? []).filter((i) => !!(i?.url ?? '').trim());
    if (images.length === 0) return;
    const index = Math.min(Math.max(opts.index ?? 0, 0), images.length - 1);
    setState({ kind: 'image', images, index });
  }, []);

  const openActions = React.useCallback((image: ViewerImage) => {
    if (!(image?.url ?? '').trim()) return;
    setActionTarget(image);
  }, []);

  const openVisual = React.useCallback((visual: ViewerVisual) => {
    if (!(visual?.code ?? '').trim()) return;
    setState({ kind: 'visual', visual });
  }, []);

  const api = React.useMemo<ImageViewerApi>(
    () => ({ open, openActions, openVisual }),
    [open, openActions, openVisual],
  );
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
          animationType="none"
          presentationStyle="fullScreen"
          supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}
          onRequestClose={close}
          statusBarTranslucent
        >
          {/* 内层 SafeAreaProvider：让安全区随 Modal 自身旋转重新测量（同 AttachmentPreviewModal
              的理由——不放它，横屏时仍会沿用竖屏 inset） */}
          <SafeAreaProvider>
            <PreviewEntrance color={state.kind === 'image' ? '#000' : colors.surface}>
              {state.kind === 'image' ? (
                <ViewerBody images={state.images} initialIndex={state.index} onClose={close} />
              ) : (
                <VisualViewerBody visual={state.visual} onClose={close} />
              )}
            </PreviewEntrance>
          </SafeAreaProvider>
        </Modal>
      ) : null}
    </ImageViewerContext.Provider>
  );
}

/**
 * 「工具条按钮按下 → 抑制这次轻触关闭」的小状态。
 *
 * 顶栏关闭/更多、多图左右翻页都是浮在画面之上的 Pressable，与手势层是兄弟节点，
 * 本来触摸就该被它们吃掉；但那依赖两个平台的命中测试细节。让按钮在 onPressIn
 * （按下，必定早于单击手势的 onEnd）打一个时间戳，手势侧看到就跳过 —— 便宜且确定。
 */
export function useTapSuppressor(): {
  tapSuppressAt: SharedValue<number>;
  suppressTap: () => void;
} {
  const tapSuppressAt = useSharedValue(0);
  const suppressTap = React.useCallback(() => {
    tapSuppressAt.value = Date.now();
  }, [tapSuppressAt]);
  return { tapSuppressAt, suppressTap };
}

/** 全屏预览期间允许转屏：iPhone 平时锁竖屏，弹窗存活时解锁、关闭复锁。
 *  iPad（本就全向）/ Android（系统未锁）不动。与 AttachmentPreviewModal 同一套做法。 */
function useFullscreenOrientation(): void {
  React.useEffect(() => {
    if (Platform.OS !== 'ios' || Platform.isPad) return;
    Orientation.unlockAllOrientations();
    return () => {
      Orientation.lockToPortrait();
    };
  }, []);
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
  const { tapSuppressAt, suppressTap } = useTapSuppressor();

  useFullscreenOrientation();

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
    void saveImageToPhotos(url, name, session?.server_base_url).catch(() => {});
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
        tapSuppressAt={tapSuppressAt}
        style={styles.image}
      />

      {/* 顶栏：关闭 + 计数 + 保存。放在图之上，跟着渐隐一起淡出。 */}
      <Animated.View
        style={[styles.topBar, { paddingTop: Math.max(insets.top, 8) }, chromeStyle]}
        pointerEvents="box-none"
      >
        <Pressable
          style={styles.iconBtn}
          onPress={onClose}
          onPressIn={suppressTap}
          accessibilityLabel="关闭"
        >
          <Ionicons name="close" size={22} color="#fff" />
        </Pressable>
        {images.length > 1 ? (
          <Text style={styles.counter}>{`${index + 1} / ${images.length}`}</Text>
        ) : (
          <View style={styles.counterSpacer} />
        )}
        {canSave ? (
          <Pressable
            style={styles.iconBtn}
            onPress={handleSave}
            onPressIn={suppressTap}
            accessibilityLabel="保存到相册"
          >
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
              onPressIn={suppressTap}
              accessibilityLabel="上一张"
            >
              <Ionicons name="chevron-back" size={22} color="#fff" />
            </Pressable>
          ) : null}
          {index < images.length - 1 ? (
            <Pressable
              style={[styles.navBtn, { right: Math.max(insets.right, 8) }]}
              onPress={() => setIndex((i) => Math.min(images.length - 1, i + 1))}
              onPressIn={suppressTap}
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

/**
 * 示意图全屏预览。与位图那条共用：Modal 外壳、转屏处理、顶栏样式、ImageActionSheet。
 * 不共用的是内容组件 —— 缩放语义不同（矢量重绘 vs 位图采样），见 ZoomableVisual 顶部注释。
 */
function VisualViewerBody({
  visual,
  onClose,
}: {
  visual: ViewerVisual;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { session } = useSession();
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const backdrop = useSharedValue(1);
  const { tapSuppressAt, suppressTap } = useTapSuppressor();
  const { colors, isDark } = useAppTheme();
  useFullscreenOrientation();

  /* 悬浮控件原本是"白图标 + 半透明白底"，那是为黑底设计的；铺上亮色纸面后必须翻过来，
     否则白图标压在白底上直接看不见。 */
  const chromeBg = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.06)';

  const title = (visual.title ?? '').trim();

  const onDismissProgress = React.useCallback(
    (v: number) => {
      backdrop.value = v;
    },
    [backdrop],
  );

  /* 长按面板。「保存图片」只在节点真有 PNG 镜像时出现 —— 把矢量栅格化成位图需要原生截图
     模块，本轮没引入（代价与选项见汇报）。「复制源码」是零成本且真用得上的那个。 */
  const actions = React.useMemo<ImageAction[]>(() => {
    const out: ImageAction[] = [
      {
        label: '复制源码',
        onPress: () => {
          Clipboard.setString(visual.code ?? '');
          if (Platform.OS === 'android') ToastAndroid.show('已复制源码', ToastAndroid.SHORT);
        },
      },
    ];
    out.unshift(
      ...buildImageSaveActions(
        visual.png ? { url: visual.png, filename: title || undefined } : null,
        session?.server_base_url,
      ),
    );
    return out;
  }, [visual.code, visual.png, title, session?.server_base_url]);

  const backdropStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));
  const chromeStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));

  return (
    <View style={styles.root}>
      {/* 示意图预览铺的是**主题纸面色**而不是纯黑：示意图在正文里就贴在文档底色上
          （内嵌时外框透明、由文档供色），作者画它时也是按那个底色配的颜色。亮色主题下
          套一层黑底，等于把图搬到了另一种底色上看 —— 线条对比、留白观感都变了。
          位图预览仍保持黑底（照片的惯例，也便于聚焦），所以只改这一条链路。 */}
      <Animated.View
        style={[styles.blackout, { backgroundColor: colors.surface }, backdropStyle]}
      />

      <ZoomableVisual
        code={visual.code}
        mode={visual.mode}
        title={title}
        onRequestClose={onClose}
        onLongPress={() => setSheetOpen(true)}
        onDismissProgress={onDismissProgress}
        tapSuppressAt={tapSuppressAt}
        style={styles.image}
      />

      <Animated.View
        style={[styles.topBar, { paddingTop: Math.max(insets.top, 8) }, chromeStyle]}
        pointerEvents="box-none"
      >
        <Pressable
          style={[styles.iconBtn, { backgroundColor: chromeBg }]}
          onPress={onClose}
          onPressIn={suppressTap}
          accessibilityLabel="关闭"
        >
          <Ionicons name="close" size={22} color={colors.textPrimary} />
        </Pressable>
        <Text style={[styles.counter, { color: colors.textMuted }]} numberOfLines={1}>
          {title}
        </Text>
        <Pressable
          style={[styles.iconBtn, { backgroundColor: chromeBg }]}
          onPress={() => setSheetOpen(true)}
          onPressIn={suppressTap}
          accessibilityLabel="更多操作"
        >
          <Ionicons name="ellipsis-horizontal" size={20} color={colors.textPrimary} />
        </Pressable>
      </Animated.View>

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
