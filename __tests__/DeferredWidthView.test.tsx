jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  useSharedValue: (initial: unknown) => require('react').useRef({ value: initial }).current,
  runOnUI: (fn: unknown) => fn,
  runOnJS: (fn: unknown) => fn,
}));
import React from 'react';
import { View, StyleSheet } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { DeferredWidthView } from '../src/screens/docs/DeferredWidthView';
import { READING_MAX_WIDTH } from '../src/hooks/useResponsive';

let root: renderer.ReactTestRenderer;
let mounts: number;
let commits: jest.Mock;
const resize = (width: number) => act(() => {
  root.root.findAllByType(View)[0].props.onLayout({ nativeEvent: { layout: { width } } });
});
const width = () => StyleSheet.flatten(root.root.findAllByType(View)[1].props.style).width;
const advance = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  mounts = 0;
  commits = jest.fn();
  function Body() {
    React.useEffect(() => { mounts++; }, []);
    return <View testID="body" />;
  }
  act(() => {
    root = renderer.create(
      <React.Profiler id="viewport" onRender={commits}>
        <DeferredWidthView deferBelowWidth={READING_MAX_WIDTH}><Body /></DeferredWidthView>
      </React.Profiler>,
    );
  });
});
afterEach(() => {
  act(() => { root.unmount(); });
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

test('wide widths stretch natively without React commits or timers', () => {
  const count = commits.mock.calls.length;
  for (const next of [820, 760, READING_MAX_WIDTH, 810, 1000]) {
    resize(next);
    expect(width()).toBeUndefined();
    expect(StyleSheet.flatten(root.root.findAllByType(View)[1].props.style)).toMatchObject({
      right: 0,
      minWidth: READING_MAX_WIDTH,
    });
    expect(jest.getTimerCount()).toBe(0);
    expect(commits).toHaveBeenCalledTimes(count);
  }
});

test('initial narrow width is immediate, subsequent narrow widths settle after 120ms of quiet', () => {
  resize(650);
  for (const next of [620, 500, 610, 613.5]) {
    resize(next);
    advance(16);
    expect(width()).toBe(650);
    expect(jest.getTimerCount()).toBe(1);
  }
  advance(103);
  expect(width()).toBe(650);
  advance(1);
  expect(width()).toBe(613.5);
  expect(mounts).toBe(1);
});

test('entering narrow range pins the reading limit then settles the latest exact width', () => {
  resize(READING_MAX_WIDTH);
  resize(719);
  expect(width()).toBe(READING_MAX_WIDTH);
  const pinnedCommits = commits.mock.calls.length;
  for (const next of [680, 500, 613.5]) {
    resize(next);
    advance(16);
    expect(width()).toBe(READING_MAX_WIDTH);
  }
  expect(commits).toHaveBeenCalledTimes(pinnedCommits);
  advance(120);
  expect(width()).toBe(613.5);
  expect(mounts).toBe(1);
});

test('returning wide cancels pending narrow settlement, including repeated crossings', () => {
  resize(620);
  for (const next of [READING_MAX_WIDTH, 810, 760]) {
    resize(500);
    expect(jest.getTimerCount()).toBe(1);
    resize(next);
    expect(width()).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    advance(120);
    expect(width()).toBeUndefined();
  }
  expect(mounts).toBe(1);
});

test('repeated committed widths do not render and returning to committed width cancels settlement', () => {
  for (const next of [820, 620]) {
    resize(next);
    advance(120);
    const count = commits.mock.calls.length;
    resize(next);
    resize(next);
    expect(commits).toHaveBeenCalledTimes(count);
    expect(jest.getTimerCount()).toBe(0);
  }
  resize(500);
  resize(620);
  expect(jest.getTimerCount()).toBe(0);
  advance(120);
  expect(width()).toBe(620);
});

test('ignores nonpositive layouts and clears pending work on unmount', () => {
  resize(0);
  expect(width()).toBeUndefined();
  resize(620);
  resize(-1);
  expect(width()).toBe(620);
  resize(500);
  expect(jest.getTimerCount()).toBe(1);
  // afterEach unmounts with this settlement still pending.
});

test('gesture-controlled widths ignore viewport changes and preserve the content instance across commit and rotation', () => {
  let bodyMounts = 0;
  function Body() {
    React.useEffect(() => { bodyMounts++; }, []);
    return <View />;
  }
  const render = (controlledWidth?: number) => (
    <DeferredWidthView controlledWidth={controlledWidth} anchor="right"><Body /></DeferredWidthView>
  );
  act(() => root.update(render(484)));
  for (const next of [500, 550, 604]) {
    resize(next);
    advance(1000);
    expect(width()).toBe(484);
  }
  act(() => root.update(render(604)));
  expect(width()).toBe(604);
  act(() => root.update(render()));
  resize(834);
  expect(width()).toBe('100%');
  expect(bodyMounts).toBe(1);
});

test.each(['left', 'right'] as const)('controlled %s content scales into its viewport without remounting or changing layout width', anchor => {
  let bodyMounts = 0;
  function Body() {
    React.useEffect(() => { bodyMounts++; }, []);
    return <View />;
  }
  const render = (content: number | undefined, viewport?: number) => (
    <DeferredWidthView controlledWidth={content} viewportWidth={viewport} anchor={anchor}><Body /></DeferredWidthView>
  );
  for (const live of [320, 484, 664, 890, 330]) {
    act(() => root.update(render(484, live)));
    resize(live);
    advance(1000);
    const style = StyleSheet.flatten(root.root.findAllByType(View)[1].props.style);
    expect(style.width).toBe(484);
    const [translation, scale] = style.transform ?? [{ translateX: 0 }, { scaleX: 1 }];
    // Verify the actual edge geometry for center-origin scaling, both anchors.
    const baseX = anchor === 'left' ? 0 : live - 484;
    const left = baseX + 484 / 2 + translation.translateX - 484 * scale.scaleX / 2;
    expect(left).toBeCloseTo(0);
    expect(left + 484 * scale.scaleX).toBeCloseTo(live);
    expect(jest.getTimerCount()).toBe(0);
  }
  act(() => root.update(render(330, 330)));
  expect(width()).toBe(330);
  expect(StyleSheet.flatten(root.root.findAllByType(View)[1].props.style).transform).toBeUndefined();
  act(() => root.update(render(undefined)));
  expect(StyleSheet.flatten(root.root.findAllByType(View)[1].props.style).transform).toBeUndefined();
  act(() => root.update(render(424, 484)));
  const returnedStyle = StyleSheet.flatten(root.root.findAllByType(View)[1].props.style);
  expect(returnedStyle.width).toBe(424);
  // A numeric right-anchored width must clear portrait's left: 0 constraint.
  expect(returnedStyle.left).toBe(anchor === 'right' ? 'auto' : 0);
  expect(bodyMounts).toBe(1);
});
