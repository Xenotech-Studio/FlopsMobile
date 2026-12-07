import { darkColors, lightColors } from '../src/theme/appColors';
import { getProjectTabBarColors } from '../src/theme/projectTabBarColors';

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Invalid hex: ${hex}`);
  const channels = [m[1], m[2], m[3]].map((part) => {
    const s = parseInt(part, 16) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

test('light mode uses iOS-aligned soft light-gray fallback active pill with crisp dark foreground', () => {
  const light = getProjectTabBarColors(false, lightColors);
  expect(light.nativeSelectedTint).toBe('#3a3a3c');
  expect(light.fallbackActiveBg).toBe('#ebebee');
  expect(light.fallbackActiveFg).toBe('#3a3a3c');
  expect(light.fallbackInactiveFg).toBe(lightColors.textMuted);
  // Light-gray pill must be bright (clearly lighter than old #3a3a3c black/charcoal) and WCAG AAA readable
  expect(relativeLuminance(light.fallbackActiveBg)).toBeGreaterThan(0.8);
  expect(contrastRatio(light.fallbackActiveFg, light.fallbackActiveBg)).toBeGreaterThan(9);
});

test('dark mode selected tint has high contrast on dark glass pill and soft dark-gray fallback capsule', () => {
  const dark = getProjectTabBarColors(true, darkColors);
  expect(dark.nativeSelectedTint).not.toBe('#3a3a3c');
  expect(dark.nativeSelectedTint).toBe(darkColors.textHeader);
  expect(dark.fallbackActiveBg).toBe('#323236');
  expect(dark.fallbackActiveFg).toBe(darkColors.textHeader);

  // Dark glass selection pill is around #1a1a1d - #2c2c2e; selected tint must have strong WCAG AA+ contrast
  expect(contrastRatio(dark.nativeSelectedTint, '#222226')).toBeGreaterThan(12);
  expect(contrastRatio(dark.fallbackActiveFg, dark.fallbackActiveBg)).toBeGreaterThan(11);
});

test('light vs dark selected tint adapts purely from resolved app isDark (handles app != system theme)', () => {
  const light = getProjectTabBarColors(false, lightColors);
  const dark = getProjectTabBarColors(true, darkColors);
  expect(light.nativeSelectedTint).not.toBe(dark.nativeSelectedTint);
});
