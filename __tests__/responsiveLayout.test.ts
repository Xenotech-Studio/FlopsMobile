import { getResponsiveLayout } from '../src/hooks/useResponsive';

test.each([
  [390, 844, false, false],
  [932, 430, false, false],
  [744, 1133, false, true],
  [834, 1194, false, true],
  [1024, 1366, false, true],
  [1133, 744, true, true],
  [1024, 768, true, true],
  [1366, 1024, true, true],
  [507, 1024, false, false],
  [999, 744, false, true],
  [1000, 744, true, true],
  [1000, 1000, false, true],
])('%d × %d: fixed sidebar %s, wide content %s', (width, height, fixed, wide) => {
  const layout = getResponsiveLayout(width as number, height as number);
  expect(layout.sidebarShell).toBe(fixed);
  expect(layout.expanded).toBe(wide);
});
