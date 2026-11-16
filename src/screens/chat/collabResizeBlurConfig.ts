// JS-only tuning: Fast Refresh updates both mounted resize overlays.
// UIKit blur is nonlinear; keep the progress small so message text stays readable.
export const COLLAB_RESIZE_BLUR_CONFIG = {
  resizeBlurOverlayOpacity: 0.4,
  resizeBlurIntensity: 0.3,
  resizeBlurRecoveryDurationMs: 180,
} as const;
