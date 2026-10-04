/**
 * 全屏看图：对外只暴露这一个入口。
 * 挂 ImageViewerProvider（App.tsx 一次），各处用 useImageViewer().open({images,index})。
 * ZoomableImage / ImageActionSheet 供既有 AttachmentPreviewModal 复用同一套手势与操作面板。
 */
export {
  ImageViewerProvider,
  useImageViewer,
  type OpenImageViewerOptions,
  type ViewerImage,
  type ViewerVisual,
} from './ImageViewerProvider';
export { useTapSuppressor } from './ImageViewerProvider';
export { ZoomableImage, type ZoomableImageProps } from './ZoomableImage';
export { ZoomableVisual, type ZoomableVisualProps } from './ZoomableVisual';
export { ImageActionSheet, type ImageAction } from './ImageActionSheet';
export { filenameFromUrl, isSaveableUrl } from './zoomMath';
