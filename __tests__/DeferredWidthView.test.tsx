import React from 'react';
import { View, StyleSheet } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { DeferredWidthView } from '../src/screens/docs/DeferredWidthView';

test('keeps the mounted body stable across both sides of the reading limit and settles exact width', () => {
  jest.useFakeTimers();
  let root!: renderer.ReactTestRenderer;
  let mounts = 0;
  function Body() {
    React.useEffect(() => { mounts++; }, []);
    return <View testID="body" />;
  }
  act(() => { root = renderer.create(<DeferredWidthView><Body /></DeferredWidthView>); });
  const resize = (width: number) => act(() => {
    root.root.findAllByType(View)[0].props.onLayout({ nativeEvent: { layout: { width } } });
  });
  const width = () => StyleSheet.flatten(root.root.findAllByType(View)[1].props.style).width;
  resize(820);
  expect(width()).toBe(820);
  for (const next of [760, 719, 620, 500, 650, 730, 810, 613.5]) {
    resize(next);
    act(() => { jest.advanceTimersByTime(16); });
    expect(width()).toBe(820);
  }
  act(() => { jest.advanceTimersByTime(120); });
  expect(width()).toBe(613.5);
  expect(mounts).toBe(1);
  // A system resize has no pan end callback: it must still settle.
  resize(1000);
  act(() => { jest.advanceTimersByTime(120); });
  expect(width()).toBe(1000);
  resize(900);
  act(() => { root.unmount(); });
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});
