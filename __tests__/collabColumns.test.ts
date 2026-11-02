import { collabColumnWidth, collabWorkspaceActive } from '../src/hooks/useCollabColumns';

test('three-to-two default gives the collaborative workspace the wider column', () => {
  expect(collabColumnWidth(1000, 3 / 5)).toBe(600);
});

test('landscape forces collaboration open without changing the portrait preference', () => {
  const dismissedPreference = true;
  expect(collabWorkspaceActive(true, dismissedPreference, false)).toBe(false);
  expect(collabWorkspaceActive(true, dismissedPreference, true)).toBe(true);
  expect(collabWorkspaceActive(true, dismissedPreference, false)).toBe(false);
});

test('landscape does not invent collaboration content', () => {
  expect(collabWorkspaceActive(false, true, true)).toBe(false);
});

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
