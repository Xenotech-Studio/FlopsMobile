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
