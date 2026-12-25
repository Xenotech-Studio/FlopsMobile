import fs from 'node:fs';
import path from 'node:path';
import { createChatStyles } from '../src/screens/chat/ChatScreen.styles';
import { lightColors } from '../src/theme/appColors';
import { COMPOSER_PILL_SIZE } from '../src/theme/layout';

describe('BouncyGlassCard Fabric child mounting & composer button layering', () => {
  test('BouncyGlassCardComponentView mounts children into effectView.contentView at Fabric index', () => {
    const mmPath = path.resolve(__dirname, '../ios/BouncyGlassCard/BouncyGlassCardComponentView.mm');
    const source = fs.readFileSync(mmPath, 'utf8');
    const match = source.match(
      /-\s*\(void\)mountChildComponentView:[\s\S]*?-\s*\(void\)unmountChildComponentView:/,
    );
    expect(match).not.toBeNull();
    const mountImpl = match![0];

    expect(mountImpl).toContain('[_effectView.contentView insertSubview:childComponentView atIndex:');
    expect(mountImpl).not.toContain('[_effectView.contentView addSubview:childComponentView]');
  });

  test('composer action buttons stay above full-card adapter and fit inside pill bounds without overlapping', () => {
    const styles = createChatStyles(lightColors);
    const plus = styles.composerPlusBtnAbsolute;
    const mic = styles.composerMicBtnAbsolute;
    const send = styles.composerSendBtnAbsolute;

    // Adapter fills the card at default zIndex (0); all action buttons must sit above it.
    expect(Number(plus.zIndex ?? 0)).toBeGreaterThan(0);
    expect(Number(mic.zIndex ?? 0)).toBeGreaterThan(0);
    expect(Number(send.zIndex ?? 0)).toBeGreaterThan(0);

    // Every button's vertical span must stay inside the single-line pill height (clipped by contentView).
    for (const btn of [plus, mic, send]) {
      const bottom = Number(btn.bottom ?? 0);
      const height = Number(btn.height ?? 0);
      expect(bottom).toBeGreaterThanOrEqual(0);
      expect(bottom + height).toBeLessThanOrEqual(COMPOSER_PILL_SIZE);
    }

    // Mic must sit strictly to the left of Send (no horizontal overlap between right-side buttons).
    const sendRight = Number(send.right ?? 0);
    const sendWidth = Number(send.width ?? 0);
    const micRight = Number(mic.right ?? 0);
    expect(micRight).toBeGreaterThanOrEqual(sendRight + sendWidth);
  });
});
