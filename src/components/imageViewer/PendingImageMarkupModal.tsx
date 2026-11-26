/**
 * 待发送图片附件的全屏预览 + 手指触屏红线标注弹窗。
 *
 * 交互链路：
 *  1. 点待发图片小卡片 → 进全屏预览模式（复用 ZoomableImage 缩放/拖动/下滑关闭），顶栏提供清晰铅笔入口；
 *  2. 点卡片上或预览顶栏的铅笔图标 → 进红线自由绘制模式（支持单指涂抹画红线圈重点、撤销、清除）；
 *  3. 点取消 → 直接丢弃未保存笔画，原图与草稿/上传状态零改动；
 *  4. 点确认 → 离屏 Canvas 合成带红线的新图片并落盘到应用沙盒新文件（绝不覆盖用户原图），
 *     回调宿主原地替换该附件、清旧 URL 并重新上传。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import {
  SafeAreaProvider,
  initialWindowMetrics,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import WebView, { type WebViewMessageEvent } from 'react-native-webview';
import ReactNativeBlobUtil from 'react-native-blob-util';
import Ionicons from 'react-native-vector-icons/Ionicons';
import Orientation from 'react-native-orientation-locker';
import type { PendingAttachment } from '../../chat/composerAttachments';
import {
  stageAnnotatedAttachmentBase64,
  verifyLocalAttachmentFile,
} from '../../chat/draftAttachments';
import { useAppTheme } from '../../context/ThemeContext';
import { useSession } from '../../context/SessionContext';
import { ZoomableImage } from './ZoomableImage';
import { useTapSuppressor } from './ImageViewerProvider';
import {
  MARKUP_MAX_EXPORT_EDGE,
  MARKUP_RED_COLOR,
  MARKUP_STROKE_WIDTH_RATIO,
  buildMarkupCompositorHtml,
  buildSmoothSvgPath,
  computeContainRect,
  computeStrokeWidthPx,
  resolvePendingImagePreviewUri,
  screenPointToImageNorm,
  type MarkupPoint,
  type MarkupStroke,
} from './imageMarkupMath';

export type PendingImageMarkupTarget = {
  attachment: PendingAttachment;
  draftKey: string | null;
  initialMode: 'preview' | 'draw';
};

export type AnnotatedImageConfirmResult = {
  draftKey: string | null;
  attachmentId: string;
  localRelPath: string;
  localUri: string;
  size: number;
  mime: string;
};

type Props = {
  target: PendingImageMarkupTarget | null;
  onClose: () => void;
  onConfirmAnnotated: (result: AnnotatedImageConfirmResult) => void;
};

const COMPOSITOR_HTML = buildMarkupCompositorHtml();
const BAKE_TIMEOUT_MS = 20_000;

function stripFileScheme(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  const raw = uri.slice('file://'.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function readImageAsDataUrl(
  uri: string,
  mime: string,
  accessToken?: string,
): Promise<string> {
  if (uri.startsWith('data:image/')) return uri;
  const cleanMime = mime && mime.startsWith('image/') ? mime : 'image/jpeg';
  if (uri.startsWith('http://') || uri.startsWith('https://')) {
    const headers: Record<string, string> = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await ReactNativeBlobUtil.fetch('GET', uri, headers);
    const status = res.info()?.status ?? 0;
    if (status < 200 || status >= 300) {
      throw new Error(`读取图片失败 (${status})`);
    }
    const b64 = res.base64();
    if (!b64) throw new Error('图片内容为空');
    return `data:${cleanMime};base64,${b64}`;
  }
  const path = uri.startsWith('file://') ? stripFileScheme(uri) : uri;
  const b64 = await ReactNativeBlobUtil.fs.readFile(path, 'base64');
  if (!b64) throw new Error('本地图片内容为空');
  return `data:${cleanMime};base64,${b64}`;
}

export function PendingImageMarkupModal({ target, onClose, onConfirmAnnotated }: Props) {
  if (!target) return null;
  return (
    <Modal
      visible
      animationType="fade"
      presentationStyle="fullScreen"
      supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <GestureHandlerRootView style={styles.modalRoot}>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          <PendingImageMarkupBody
            key={`${target.attachment.id}-${target.initialMode}`}
            target={target}
            onClose={onClose}
            onConfirmAnnotated={onConfirmAnnotated}
          />
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

type PendingBakeJob = {
  jobId: string;
  payloadJson: string;
  resolve: (res: { base64: string; width: number; height: number; mime: string }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function PendingImageMarkupBody({
  target,
  onClose,
  onConfirmAnnotated,
}: {
  target: PendingImageMarkupTarget;
  onClose: () => void;
  onConfirmAnnotated: (result: AnnotatedImageConfirmResult) => void;
}) {
  const { attachment, draftKey, initialMode } = target;
  const insets = useSafeAreaInsets();
  const { isDark } = useAppTheme();
  const { session } = useSession();

  const [mode, setMode] = useState<'preview' | 'draw'>(initialMode);
  const [resolvedUri, setResolvedUri] = useState<string>(
    () => resolvePendingImagePreviewUri(attachment) || attachment.uri || attachment.url || '',
  );
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [strokes, setStrokes] = useState<MarkupStroke[]>([]);
  const [saving, setSaving] = useState(false);

  const backdrop = useSharedValue(1);
  const { tapSuppressAt, suppressTap } = useTapSuppressor();

  const webViewRef = useRef<WebView | null>(null);
  const webViewReadyRef = useRef(false);
  const activeJobRef = useRef<PendingBakeJob | null>(null);
  const activeStrokeIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (activeJobRef.current) {
        clearTimeout(activeJobRef.current.timer);
        activeJobRef.current.reject(new Error('标注已取消'));
        activeJobRef.current = null;
      }
    };
  }, []);

  // 全屏预览/标注期间允许横竖屏切换，退出时恢复 iPhone 竖屏锁（与 ImageViewerProvider 一致）
  useEffect(() => {
    if (Platform.OS !== 'ios' || Platform.isPad) return;
    Orientation.unlockAllOrientations();
    return () => {
      Orientation.lockToPortrait();
    };
  }, []);

  // 校验本地源是否有效；已上传且本地暂存副本被清理时无缝回退到远端 URL
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const verified = await verifyLocalAttachmentFile(attachment.localRelPath, attachment.uri);
      if (cancelled) return;
      if (verified?.uri) {
        setResolvedUri(verified.uri);
      } else if (attachment.url) {
        setResolvedUri(attachment.url);
      } else if (attachment.uri) {
        setResolvedUri(attachment.uri);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachment.localRelPath, attachment.uri, attachment.url]);

  // 读取自然宽高用于精确 contain 坐标映射
  useEffect(() => {
    if (!resolvedUri) return;
    let cancelled = false;
    Image.getSize(
      resolvedUri,
      (w, h) => {
        if (!cancelled && w > 0 && h > 0) {
          setNaturalSize({ width: w, height: h });
        }
      },
      () => {
        /* onLoad 兜底 */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [resolvedUri]);

  const containRect = useMemo(
    () => computeContainRect(viewport.width, viewport.height, naturalSize.width, naturalSize.height),
    [viewport.width, viewport.height, naturalSize.width, naturalSize.height],
  );
  const containRectRef = useRef(containRect);
  containRectRef.current = containRect;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const handleStageLayout = useCallback((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setViewport((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    }
  }, []);

  const beginStrokeAt = useCallback((x: number, y: number) => {
    if (saving) return;
    const rect = containRectRef.current;
    const vp = viewportRef.current;
    const pt = screenPointToImageNorm(x, y, rect, {
      viewportW: vp.width,
      viewportH: vp.height,
      clampToImage: false,
      edgeTolerancePx: 18,
    });
    if (!pt) {
      activeStrokeIdRef.current = null;
      return;
    }
    const id = `stroke-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeStrokeIdRef.current = id;
    setStrokes((prev) => [
      ...prev,
      {
        id,
        color: MARKUP_RED_COLOR,
        widthRatio: MARKUP_STROKE_WIDTH_RATIO,
        points: [pt],
      },
    ]);
  }, [saving]);

  const extendStrokeAt = useCallback((x: number, y: number) => {
    const id = activeStrokeIdRef.current;
    if (!id || saving) return;
    const rect = containRectRef.current;
    const vp = viewportRef.current;
    const pt = screenPointToImageNorm(x, y, rect, {
      viewportW: vp.width,
      viewportH: vp.height,
      clampToImage: true,
    });
    if (!pt) return;
    setStrokes((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      if (last.id !== id) return prev;
      const prevPt = last.points[last.points.length - 1];
      // 过滤亚像素抖动点，保持路径轻量顺滑
      if (prevPt) {
        const dx = (pt.x - prevPt.x) * rect.width;
        const dy = (pt.y - prevPt.y) * rect.height;
        if (dx * dx + dy * dy < 3) return prev;
      }
      const nextLast: MarkupStroke = { ...last, points: [...last.points, pt] };
      return [...prev.slice(0, -1), nextLast];
    });
  }, [saving]);

  const endStroke = useCallback(() => {
    activeStrokeIdRef.current = null;
  }, []);

  const drawGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(mode === 'draw' && !saving)
        .minDistance(0)
        .maxPointers(1)
        .onBegin((e) => {
          'worklet';
          runOnJS(beginStrokeAt)(e.x, e.y);
        })
        .onUpdate((e) => {
          'worklet';
          runOnJS(extendStrokeAt)(e.x, e.y);
        })
        .onFinalize(() => {
          'worklet';
          runOnJS(endStroke)();
        }),
    [mode, saving, beginStrokeAt, extendStrokeAt, endStroke],
  );

  const handleUndo = useCallback(() => {
    if (saving) return;
    setStrokes((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, [saving]);

  const handleClear = useCallback(() => {
    if (saving) return;
    setStrokes([]);
  }, [saving]);

  const handleCancelDraw = useCallback(() => {
    if (saving) return;
    setStrokes([]);
    onClose();
  }, [saving, onClose]);

  const runBakeInWebView = useCallback((payload: object) => {
    return new Promise<{ base64: string; width: number; height: number; mime: string }>(
      (resolve, reject) => {
        if (activeJobRef.current) {
          clearTimeout(activeJobRef.current.timer);
          activeJobRef.current.reject(new Error('已有合成任务在进行'));
        }
        const jobId = `bake-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const payloadJson = JSON.stringify({ ...payload, jobId });
        const timer = setTimeout(() => {
          if (activeJobRef.current?.jobId === jobId) {
            activeJobRef.current = null;
            reject(new Error('图片合成超时，请重试'));
          }
        }, BAKE_TIMEOUT_MS);
        const job: PendingBakeJob = { jobId, payloadJson, resolve, reject, timer };
        activeJobRef.current = job;
        if (webViewReadyRef.current && webViewRef.current) {
          webViewRef.current.injectJavaScript(
            `window.__bakeMarkup(${JSON.stringify(payloadJson)}); true;`,
          );
        }
      },
    );
  }, []);

  const flushPendingBakeJob = useCallback(() => {
    webViewReadyRef.current = true;
    const pending = activeJobRef.current;
    if (pending && webViewRef.current) {
      webViewRef.current.injectJavaScript(
        `window.__bakeMarkup(${JSON.stringify(pending.payloadJson)}); true;`,
      );
    }
  }, []);

  const handleWebViewMessage = useCallback((event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data || '{}') as {
        type?: string;
        jobId?: string;
        ok?: boolean;
        base64?: string;
        width?: number;
        height?: number;
        mime?: string;
        error?: string;
      };
      if (msg.type === 'ready') {
        flushPendingBakeJob();
        return;
      }
      if (msg.type === 'result') {
        const job = activeJobRef.current;
        if (!job) return;
        if (msg.jobId && msg.jobId !== job.jobId) return;
        clearTimeout(job.timer);
        activeJobRef.current = null;
        if (msg.ok && msg.base64) {
          job.resolve({
            base64: msg.base64,
            width: msg.width ?? 0,
            height: msg.height ?? 0,
            mime: msg.mime || 'image/jpeg',
          });
        } else {
          job.reject(new Error(msg.error || '合成标注图片失败'));
        }
      }
    } catch {
      /* ignore malformed message */
    }
  }, [flushPendingBakeJob]);

  const handleConfirm = useCallback(async () => {
    if (saving || strokes.length === 0 || !resolvedUri) return;
    setSaving(true);
    try {
      const dataUrl = await readImageAsDataUrl(
        resolvedUri,
        attachment.mime,
        session?.access_token,
      );
      if (!mountedRef.current) return;
      const outputMime = attachment.mime === 'image/png' ? 'image/png' : 'image/jpeg';
      const baked = await runBakeInWebView({
        dataUrl,
        strokes: strokes.map((s) => ({
          color: s.color,
          widthRatio: s.widthRatio,
          points: s.points,
        })),
        outputMime,
        maxEdge: MARKUP_MAX_EXPORT_EDGE,
      });
      if (!mountedRef.current) return;
      const staged = await stageAnnotatedAttachmentBase64(
        draftKey,
        attachment.id,
        baked.base64,
        baked.mime,
      );
      if (!mountedRef.current) return;
      if (!staged) {
        throw new Error('保存标注图片到本地失败');
      }
      onConfirmAnnotated({
        draftKey,
        attachmentId: attachment.id,
        localRelPath: staged.localRelPath,
        localUri: staged.localUri,
        size: staged.size,
        mime: staged.mime,
      });
      onClose();
    } catch (e) {
      if (!mountedRef.current) return;
      const msg = e instanceof Error && e.message ? e.message : '保存标注失败，请重试';
      Alert.alert('标注保存失败', msg);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [
    saving,
    strokes,
    resolvedUri,
    attachment.mime,
    attachment.id,
    session?.access_token,
    runBakeInWebView,
    draftKey,
    onConfirmAnnotated,
    onClose,
  ]);

  const onDismissProgress = useCallback(
    (v: number) => {
      backdrop.value = v;
    },
    [backdrop],
  );
  const backdropStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));
  const chromeStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));

  const statusText =
    attachment.status === 'uploading'
      ? '上传中…'
      : attachment.status === 'error'
        ? attachment.error || '上传失败'
        : null;

  // 亮暗两套悬浮工具条配色：相片底固定深黑以聚焦画面，控件条随 App 主题保持克制黑白灰
  const toolbarBg = isDark ? 'rgba(34,34,38,0.92)' : 'rgba(24,24,27,0.84)';
  const toolbarBorder = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.18)';
  const confirmBg = strokes.length > 0 ? '#f4f4f5' : 'rgba(255,255,255,0.22)';
  const confirmFg = strokes.length > 0 ? '#111827' : 'rgba(255,255,255,0.52)';

  const svgStrokeWidth = useMemo(
    () =>
      computeStrokeWidthPx(
        containRect.width,
        containRect.height,
        MARKUP_STROKE_WIDTH_RATIO,
        2.5,
        8,
      ),
    [containRect.width, containRect.height],
  );

  return (
    <View style={styles.root}>
      <Animated.View style={[styles.blackout, mode === 'preview' ? backdropStyle : null]} />

      {mode === 'preview' ? (
        <>
          <ZoomableImage
            key={resolvedUri}
            uri={resolvedUri}
            onRequestClose={onClose}
            onDismissProgress={onDismissProgress}
            tapSuppressAt={tapSuppressAt}
            style={styles.stage}
          />

          <Animated.View
            style={[styles.topBar, { paddingTop: Math.max(insets.top + 8, 16) }, chromeStyle]}
            pointerEvents="box-none"
          >
            <Pressable
              style={[styles.circleBtn, { backgroundColor: toolbarBg, borderColor: toolbarBorder }]}
              onPress={onClose}
              onPressIn={suppressTap}
              accessibilityRole="button"
              accessibilityLabel="关闭预览"
              testID="pending-image-preview-close"
            >
              <Ionicons name="close" size={22} color="#ffffff" />
            </Pressable>

            <View style={styles.titleWrap} pointerEvents="none">
              <Text style={styles.fileTitle} numberOfLines={1}>
                {attachment.name || '图片预览'}
              </Text>
              {statusText ? (
                <Text
                  style={[
                    styles.statusSub,
                    attachment.status === 'error' ? styles.statusSubErr : null,
                  ]}
                  numberOfLines={1}
                >
                  {statusText}
                </Text>
              ) : null}
            </View>

            <Pressable
              style={[styles.pencilPillBtn, { backgroundColor: toolbarBg, borderColor: toolbarBorder }]}
              onPress={() => {
                backdrop.value = 1;
                setMode('draw');
              }}
              onPressIn={suppressTap}
              accessibilityRole="button"
              accessibilityLabel="标注图片"
              testID="pending-image-preview-pencil"
            >
              <Ionicons name="pencil" size={16} color="#ffffff" />
              <Text style={styles.pencilPillText}>标注</Text>
            </Pressable>
          </Animated.View>
        </>
      ) : (
        <>
          {/* 离屏 Canvas 合成宿主（仅 draw 模式挂载，零网络权限） */}
          <View style={styles.hiddenWebViewWrap} pointerEvents="none">
            <WebView
              ref={webViewRef}
              originWhitelist={['*']}
              source={{ html: COMPOSITOR_HTML }}
              onLoadEnd={flushPendingBakeJob}
              onMessage={handleWebViewMessage}
              javaScriptEnabled
              scrollEnabled={false}
            />
          </View>

          {/* 顶部栏：取消 / 标题 / 确认 */}
          <View
            style={[
              styles.drawTopBar,
              { paddingTop: Math.max(insets.top + 8, 16) },
            ]}
          >
            <Pressable
              style={[styles.textPillBtn, { backgroundColor: toolbarBg, borderColor: toolbarBorder }]}
              onPress={handleCancelDraw}
              disabled={saving}
              accessibilityRole="button"
              accessibilityLabel="取消标注"
              testID="image-markup-cancel"
            >
              <Text style={styles.cancelText}>取消</Text>
            </Pressable>

            <View style={styles.titleWrap} pointerEvents="none">
              <Text style={styles.fileTitle} numberOfLines={1}>
                {strokes.length > 0 ? `已标注 ${strokes.length} 笔` : '手绘红线标注'}
              </Text>
            </View>

            <Pressable
              style={[styles.confirmPillBtn, { backgroundColor: confirmBg }]}
              onPress={() => void handleConfirm()}
              disabled={saving || strokes.length === 0}
              accessibilityRole="button"
              accessibilityLabel="确认标注"
              testID="image-markup-confirm"
            >
              {saving ? (
                <ActivityIndicator size="small" color="#111827" />
              ) : (
                <Text style={[styles.confirmText, { color: confirmFg }]}>完成</Text>
              )}
            </Pressable>
          </View>

          {/* 中间画布：严格按 containRect 映射手指坐标与红线 SVG */}
          <GestureDetector gesture={drawGesture}>
            <View
              style={styles.drawStage}
              onLayout={handleStageLayout}
              testID="image-markup-canvas"
            >
              {resolvedUri ? (
                <Image
                  source={{ uri: resolvedUri }}
                  resizeMode="contain"
                  style={styles.drawImage}
                  onLoad={(e) => {
                    const src = e.nativeEvent?.source;
                    if (src && src.width > 0 && src.height > 0) {
                      setNaturalSize((prev) =>
                        prev.width === src.width && prev.height === src.height
                          ? prev
                          : { width: src.width, height: src.height },
                      );
                    }
                  }}
                />
              ) : null}

              {containRect.width > 0 && containRect.height > 0 ? (
                <Svg
                  pointerEvents="none"
                  width={containRect.width}
                  height={containRect.height}
                  style={{
                    position: 'absolute',
                    left: containRect.x,
                    top: containRect.y,
                  }}
                >
                  {strokes.map((stroke) => {
                    const d = buildSmoothSvgPath(stroke.points, containRect);
                    if (!d) return null;
                    return (
                      <Path
                        key={stroke.id}
                        d={d}
                        stroke={stroke.color}
                        strokeWidth={svgStrokeWidth}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        fill="none"
                      />
                    );
                  })}
                </Svg>
              ) : null}
            </View>
          </GestureDetector>

          {/* 底部精简工具栏：仅红线笔态 + 撤销 + 清除，不扩展无关功能 */}
          <View
            style={[
              styles.drawBottomBar,
              { paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View
              style={[
                styles.drawToolCapsule,
                { backgroundColor: toolbarBg, borderColor: toolbarBorder },
              ]}
            >
              <View style={styles.redPenBadge}>
                <View style={styles.redPenDot} />
                <Text style={styles.redPenText}>红线</Text>
              </View>
              <View style={styles.toolDivider} />
              <Pressable
                style={[styles.toolBtn, strokes.length === 0 && styles.toolBtnDisabled]}
                onPress={handleUndo}
                disabled={saving || strokes.length === 0}
                accessibilityRole="button"
                accessibilityLabel="撤销上一笔"
                testID="image-markup-undo"
              >
                <Ionicons name="arrow-undo-outline" size={18} color="#ffffff" />
                <Text style={styles.toolBtnText}>撤销</Text>
              </Pressable>
              <Pressable
                style={[styles.toolBtn, strokes.length === 0 && styles.toolBtnDisabled]}
                onPress={handleClear}
                disabled={saving || strokes.length === 0}
                accessibilityRole="button"
                accessibilityLabel="清除全部红线"
                testID="image-markup-clear"
              >
                <Ionicons name="trash-outline" size={18} color="#ffffff" />
                <Text style={styles.toolBtnText}>清除</Text>
              </Pressable>
            </View>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  modalRoot: { flex: 1 },
  root: { flex: 1, backgroundColor: '#000' },
  blackout: { ...StyleSheet.absoluteFillObject, backgroundColor: '#000' },
  stage: { ...StyleSheet.absoluteFillObject },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingBottom: 10,
    gap: 10,
  },
  drawTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingBottom: 10,
    gap: 10,
    zIndex: 10,
  },
  circleBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pencilPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 36,
    paddingHorizontal: 13,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pencilPillText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
  textPillBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: {
    color: '#f4f4f5',
    fontSize: 14,
    fontWeight: '500',
  },
  confirmPillBtn: {
    height: 36,
    minWidth: 64,
    paddingHorizontal: 16,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmText: {
    fontSize: 14,
    fontWeight: '600',
  },
  titleWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileTitle: {
    color: 'rgba(255,255,255,0.9)',
    fontSize: 14,
    fontWeight: '500',
  },
  statusSub: {
    color: 'rgba(255,255,255,0.65)',
    fontSize: 11,
    marginTop: 1,
  },
  statusSubErr: {
    color: '#fca5a5',
  },
  drawStage: {
    flex: 1,
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center',
  },
  drawImage: {
    width: '100%',
    height: '100%',
  },
  drawBottomBar: {
    alignItems: 'center',
    paddingTop: 10,
    paddingHorizontal: 16,
  },
  drawToolCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  redPenBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(239,68,68,0.18)',
  },
  redPenDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: MARKUP_RED_COLOR,
  },
  redPenText: {
    color: '#fecaca',
    fontSize: 12,
    fontWeight: '600',
  },
  toolDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
    backgroundColor: 'rgba(255,255,255,0.2)',
  },
  toolBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  toolBtnDisabled: {
    opacity: 0.35,
  },
  toolBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '500',
  },
  hiddenWebViewWrap: {
    position: 'absolute',
    width: 1,
    height: 1,
    opacity: 0,
    overflow: 'hidden',
  },
});
