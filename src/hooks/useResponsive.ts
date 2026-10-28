/** Window geometry controls presentation; content capacity is independent of the sidebar.
 * Split View / Slide Over use the same rules as a full-screen window.
 */
import { useWindowDimensions } from 'react-native';

/** Fixed sidebar needs at least 700pt of content beside its 300pt width. */
export const SIDEBAR_BREAKPOINT = 1000;
export const CONTENT_BREAKPOINT = 700;
/** Keep landscape phones on their existing overlay and compact reading layout. */
export const SIDEBAR_MIN_SHORT_SIDE = 500;
export const SIDEBAR_WIDTH = 300;
/** Reading measure; does not control drawer or master/detail presentation. */
export const READING_MAX_WIDTH = 720;
export type LayoutTier = 'compact' | 'sidebar';

export function getResponsiveLayout(width: number, height: number) {
  const isLandscape = width > height;
  const expanded = width >= CONTENT_BREAKPOINT && Math.min(width, height) >= SIDEBAR_MIN_SHORT_SIDE;
  // A 13-inch iPad is 1024pt wide in portrait: width alone cannot distinguish it
  // from a 1024pt landscape window. Use window aspect, never device orientation.
  const sidebarShell = expanded && width >= SIDEBAR_BREAKPOINT && isLandscape;
  return {
    width,
    height,
    isLandscape,
    sidebarShell,
    sidebarDefaultOpen: sidebarShell,
    tier: sidebarShell ? 'sidebar' as const : 'compact' as const,
    sidebarWidth: SIDEBAR_WIDTH,
    expanded,
  };
}
export type ResponsiveInfo = ReturnType<typeof getResponsiveLayout>;
export function useResponsive(): ResponsiveInfo {
  const { width, height } = useWindowDimensions();
  return getResponsiveLayout(width, height);
}
