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
 * 项目页底部 Chats / Tasks / Calendar / Flow 切换栏配色（按 App 解析后的 isDark，而非仅系统主题）。
 * - 亮色维持既有外观：nativeSelectedTint='#3a3a3c'、fallbackActiveFg=colors.onUserBubble。
 * - 暗色修正选中项前景与深色胶囊底的对比：改用高对比浅色（colors.textHeader），确保四项切换皆清晰可见。
 */
export function getProjectTabBarColors(isDark: boolean, colors: AppColors): ProjectTabBarColors {
  return {
    nativeSelectedTint: isDark ? colors.textHeader : '#3a3a3c',
    fallbackActiveBg: '#3a3a3c',
    fallbackActiveFg: isDark ? colors.textHeader : colors.onUserBubble,
    fallbackInactiveFg: colors.textMuted,
  };
}
