import { collabColumnWidth } from '../src/hooks/useCollabColumns';

test('sidebar opening clamps both columns without discarding the preferred ratio', () => {
  expect(collabColumnWidth(1194, 0.7)).toBeCloseTo(835.8);
  expect(collabColumnWidth(894, 0.7)).toBe(574);
  expect(collabColumnWidth(700, 0.3)).toBe(320);
  expect(collabColumnWidth(1194, 0.7)).toBeCloseTo(835.8);
});

test('unmeasured and narrow transient panes never overflow', () => {
  expect(collabColumnWidth(0, 0.5)).toBe(0);
  expect(collabColumnWidth(500, 0.8)).toBe(250);
  expect(collabColumnWidth(800, -1)).toBe(320);
  expect(collabColumnWidth(800, 2)).toBe(480);
});
