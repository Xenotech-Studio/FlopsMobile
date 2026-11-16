jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  useSharedValue: (initial: unknown) => require('react').useRef({ value: initial }).current,
  runOnUI: (fn: unknown) => fn,
  runOnJS: (fn: unknown) => fn,
}));
jest.mock('react-native-gesture-handler', () => ({ Gesture: { Pan: () => {
  const builder: any = { handlers: {} };
  builder.enabled = builder.minDistance = () => builder;
  builder.cancelsTouchesInView = (cancel: boolean) => {
    builder.cancelsNativeTouches = cancel;
    return builder;
  };
  for (const name of ['onBegin', 'onUpdate', 'onFinalize']) {
    builder[name] = (fn: unknown) => { builder.handlers[name] = fn; return builder; };
  }
  return builder;
} } }));
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AppState, type AppStateStatus } from 'react-native';
import { useCollabColumns } from '../src/hooks/useCollabColumns';
import { deferredWidthTransform } from '../src/screens/docs/DeferredWidthView';

let value: ReturnType<typeof useCollabColumns>;
let handlers: any;
let renders = 0;
let appStateChange: (state: AppStateStatus) => void;
let root: renderer.ReactTestRenderer;
function Probe({ enabled = true }: { enabled?: boolean }) {
  value = useCollabColumns(enabled);
  handlers = (value.gesture as any).handlers;
  renders++;
  return null;
}
const event = (name: string, dx = 0) => act(() => handlers[name]({ absoluteX: 726 + dx }, name !== 'onFinalize'));
const blurred = () => value.presentation.value.enabled && value.presentation.value.phase !== 'idle';
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
    appStateChange = listener;
    return { remove: jest.fn() };
  });
  act(() => { root = renderer.create(<Probe />); });
  act(() => value.setHostWidth(1210));
});
afterEach(() => {
  act(() => root.unmount());
  expect(jest.getTimerCount()).toBe(0);
  jest.restoreAllMocks();
  jest.useRealTimers();
});
test('long drag keeps both content widths fixed; release commits once before unblurring', () => {
  event('onBegin');
  for (const dx of [-20, -80, -120]) {
    event('onUpdate', dx);
    act(() => jest.advanceTimersByTime(1000));
    expect(value.presentation.value.live).toBeCloseTo(726 + dx);
    expect([value.presentation.value.left, value.presentation.value.right, blurred()]).toEqual([726, 484, true]);
  }
  event('onFinalize');
  expect([value.presentation.value.live, value.presentation.value.left, value.presentation.value.right, blurred()]).toEqual([606, 606, 604, true]);
  act(() => {
    value.onContentLayout('left', 606);
    value.onContentLayout('right', 604);
    value.onContentLayout('composer', 604);
    jest.advanceTimersByTime(79);
  });
  expect(blurred()).toBe(true);
  act(() => jest.advanceTimersByTime(1));
  expect(blurred()).toBe(false);
});
test('termination commits the visible boundary and missing layout cannot leave blur stuck', () => {
  event('onBegin'); event('onUpdate', -80); event('onFinalize');
  expect(value.presentation.value.left).toBe(646);
  act(() => jest.advanceTimersByTime(600));
  expect(blurred()).toBe(false);
});
test('a second drag invalidates the previous release callback', () => {
  event('onBegin'); event('onUpdate', -80); event('onFinalize');
  event('onBegin'); event('onUpdate', 40);
  act(() => jest.advanceTimersByTime(1000));
  expect([value.presentation.value.left, value.presentation.value.live, blurred()]).toEqual([646, 686, true]);
  event('onFinalize');
  expect(value.presentation.value.left).toBe(686);
});
test('host resize and rotation end a gesture and reject late move/release events', () => {
  event('onBegin'); event('onUpdate', -80);
  act(() => value.setHostWidth(910));
  event('onUpdate', -200); event('onFinalize');
  expect([value.presentation.value.live, blurred()]).toEqual([546, false]);
  event('onBegin');
  act(() => root.update(<Probe enabled={false} />));
  event('onUpdate', -80);
  expect(blurred()).toBe(false);
});

const presentation = () => [
  deferredWidthTransform(value.presentation.value.left, value.presentation.value.live),
  deferredWidthTransform(value.presentation.value.right, (value.presentation.value.host - value.presentation.value.live), 'right'),
];
test('both scaled presentations reset atomically with final layout, while release still holds blur', () => {
  event('onBegin'); event('onUpdate', -180);
  expect((value.presentation.value.host - value.presentation.value.live)).toBe(664);
  expect(presentation()).toEqual([
    { transform: [{ translateX: -90 }, { scaleX: 546 / 726 }] },
    { transform: [{ translateX: -90 }, { scaleX: 664 / 484 }] },
  ]);
  event('onFinalize');
  expect([value.presentation.value.left, value.presentation.value.right, blurred()]).toEqual([546, 664, true]);
  expect(presentation()).toEqual([undefined, undefined]);
  event('onBegin'); event('onUpdate', 90);
  expect(value.presentation.value.left).toBe(546);
  expect(value.presentation.value.right).toBe(664);
  event('onFinalize');
  expect([value.presentation.value.left, value.presentation.value.right, blurred()]).toEqual([636, 574, true]);
  expect(presentation()).toEqual([undefined, undefined]);
});
test('background, capacity change and disabled layout cannot retain a stale transform', () => {
  event('onBegin'); event('onUpdate', 100);
  act(() => appStateChange('background'));
  expect(presentation()).toEqual([undefined, undefined]);
  expect(blurred()).toBe(true);
  act(() => jest.advanceTimersByTime(600));
  expect(blurred()).toBe(false);
  event('onBegin'); event('onUpdate', -100);
  act(() => value.setHostWidth(910));
  expect(presentation()).toEqual([undefined, undefined]);
  event('onUpdate', 80); event('onFinalize');
  expect(presentation()).toEqual([undefined, undefined]);
  event('onBegin'); event('onUpdate', -40);
  act(() => root.update(<Probe enabled={false} />));
  expect(presentation()).toEqual([undefined, undefined]);
});

test('240 movement events update only UI presentation, not React or committed content layout', () => {
  const before = renders;
  event('onBegin');
  for (let i = 0; i < 240; i++) event('onUpdate', -i / 2);
  expect(renders).toBe(before);
  expect(value.presentation.value.left).toBe(726);
  expect(value.presentation.value.right).toBe(484);
  expect(value.presentation.value.live).toBe(606.5);
  event('onFinalize');
  expect(value.presentation.value.left).toBe(606.5);
  expect(value.presentation.value.right).toBe(603.5);
  expect(renders).toBe(before);
});

test('release includes the last window-coordinate sample; cancellation keeps the visible boundary', () => {
  event('onBegin'); event('onUpdate', -160);
  act(() => handlers.onFinalize({ absoluteX: 546 }, true));
  expect(value.presentation.value.left).toBe(546);
  event('onBegin'); event('onUpdate', 40);
  act(() => handlers.onFinalize({ absoluteX: 1100 }, false));
  expect(value.presentation.value.left).toBe(586);
});

test('pan preserves native handle touch-down/up feedback', () => {
  expect((value.gesture as any).cancelsNativeTouches).toBe(false);
});
