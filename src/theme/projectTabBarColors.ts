import type { AppColors } from './appColors';

export type ProjectTabBarColors = {
  /** iOS 26+ NativeTabBar (UITabBar Liquid Glass) 选中态 icon + 文字色 */
  nativeSelectedTint: string;
  /** Android / iOS<26 自绘 TabBtn 选中胶囊底色 */
  fallbackActiveBg: string;
  /** Android / iOS<26 自绘 TabBtn 选中态 icon + 文字色 */
  fallbackActiveFg: string;
  /** Android / iOS<26 自绘 TabBtn 未选中态 icon + 文字色 */
  fallbackInactiveFg: string;
};

/**
 * 项目页 / 今日页底部切换栏配色（按 App 解析后的 isDark，而非仅系统主题）。
 * - 亮色：Android / iOS<26 回退选中胶囊对齐 iOS 原生玻璃选中态的浅灰底（#ebebee）+ 深炭色前景（#3a3a3c），
 *   替代原先的深黑胶囊底，保持高对比度（> 9:1）。
 * - 暗色：回退选中胶囊取柔和深灰提亮底（#323236）+ 亮白前景（colors.textHeader），高对比清晰可见。
 */
export function getProjectTabBarColors(isDark: boolean, colors: AppColors): ProjectTabBarColors {
  return {
    nativeSelectedTint: isDark ? colors.textHeader : '#3a3a3c',
    fallbackActiveBg: isDark ? '#323236' : '#ebebee',
    fallbackActiveFg: isDark ? colors.textHeader : '#3a3a3c',
    fallbackInactiveFg: colors.textMuted,
  };
}
