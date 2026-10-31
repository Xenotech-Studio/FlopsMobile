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

  for (const [width, height] of [[390, 844], [1032, 1376], [1376, 1032], [699, 1032], [700, 1032], [844, 390]]) {
    size = { ...size, width, height };
    const expanded = getResponsiveLayout(width, height).expanded;
    const overlay = styles.bottomOverlayInner;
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
