import { Dimensions } from 'react-native';
import { createChatStyles } from '../src/screens/chat/ChatScreen.styles';
import { lightColors } from '../src/theme/appColors';
import { getResponsiveLayout, READING_MAX_WIDTH } from '../src/hooks/useResponsive';

afterEach(() => jest.restoreAllMocks());

test('a memoized chat stylesheet follows window rotation and compact Split View', () => {
  let size = { width: 390, height: 844, scale: 3, fontScale: 1 };
  jest.spyOn(Dimensions, 'get').mockImplementation(() => size);
  const styles = createChatStyles(lightColors);
  const compact = styles.bottomOverlayInner;
  const cards = ['composerCardShort', 'composerCardTall', 'composerCardShortGlass',
    'composerCardTallGlass', 'composerCardShortModern', 'composerCardTallModern'] as const;

  for (const [width, height] of [[390, 844], [744, 1133], [1032, 1376], [1376, 1032], [699, 1032], [700, 1032], [844, 390]]) {
    size = { ...size, width, height };
    const expanded = getResponsiveLayout(width, height).expanded;
    const overlay = styles.bottomOverlayInner;
    expect(styles.bottomOverlay.left).toBe(expanded ? 16 : 0);
    expect(styles.bottomOverlayHotZone.left).toBe(expanded ? -16 : 0);
    expect(styles.bottomOverlayInner).toBe(overlay);
    if (expanded) {
      expect(overlay).toMatchObject({ width: '100%', maxWidth: READING_MAX_WIDTH + 28, alignSelf: 'center' });
      expect(overlay.left).toBeUndefined();
      expect(overlay.right).toBeUndefined();
    } else {
      expect(overlay).toBe(compact);
      expect(overlay).toMatchObject({ left: 0, right: 0 });
      expect(overlay.maxWidth).toBeUndefined();
    }
    for (const card of cards) {
      expect(styles[card].marginHorizontal).toBe(expanded ? styles.scrollContent.paddingHorizontal : 16);
    }
  }
});

// Include both sidebar states: the cap must follow the containing pane, not the window.
test.each([[1032, 1376, 1032, 748], [1376, 1032, 1076, 748],
  [744, 1133, 744, 712], [744, 1133, 742, 710], [1000, 800, 700, 668], [1000, 800, 1000, 748],
  [400, 868, 400, 400]])('composer cap for window %i×%i and pane %i is %i',
  (width, height, paneWidth, expected) => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
    const styles = createChatStyles(lightColors);
    const expanded = getResponsiveLayout(width, height).expanded;
    const margin = expanded ? styles.topBar.paddingHorizontal : 0;
    expect(margin).toBe(expanded ? 16 : 0);
    expect(styles.bottomOverlay).toMatchObject({ left: margin, right: margin });
    expect(styles.bottomOverlayHotZone).toMatchObject({ left: margin ? -margin : 0, right: margin ? -margin : 0 });
    const actualWidth = Math.min(paneWidth - 2 * margin, styles.bottomOverlayInner.maxWidth ?? Infinity);
    expect(actualWidth).toBe(expected);
    expect(actualWidth - 2 * Number(styles.composerCardShort.marginHorizontal)).toBe(expected - (expanded ? 10 : 32));
  });
