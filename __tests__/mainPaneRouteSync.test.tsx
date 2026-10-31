import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { MainPaneProvider, useMainPaneBind, type MainPaneNavRef } from '../src/screens/shell/MainPaneContext';
jest.mock('@react-navigation/native', () => ({ CommonActions: {}, useFocusEffect: jest.fn() }));
let bind: ReturnType<typeof useMainPaneBind>;
function Probe() { bind = useMainPaneBind(); return null; }
test('reports nested pushes, back and docs preview without treating preview as Chat', () => {
  const report = jest.fn();
  const onNavigation = jest.fn();
  let state = { index: 0, routes: [{ name: 'Today', params: {} }] };
  let listener = () => {};
  const unsubscribe = jest.fn();
  const nav: MainPaneNavRef = {
    getState: () => state,
    addListener: (_event, fn) => { listener = fn; return unsubscribe; },
    dispatch: jest.fn(), navigate: jest.fn(), setOptions: jest.fn(),
  };
  let renderer: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <MainPaneProvider onNavigation={onNavigation} onActiveChange={report} globalSidebarOpen globalSidebarAnimWidth={{ value: 300 } as any} globalSidebarWidth={300} settleGlobalSidebarOpen={jest.fn()}>
        <Probe />
      </MainPaneProvider>,
    );
  });
  act(() => bind(nav));
  expect(report).toHaveBeenLastCalledWith({ kind: 'today' });
  state = { index: 1, routes: [{ name: 'Today', params: {} }, { name: 'Chat', params: { conversationId: 'a' } }] };
  act(() => listener()); expect(report).toHaveBeenLastCalledWith({ kind: 'chat', conversationId: 'a' });
  state = { index: 0, routes: [{ name: 'Today', params: {} }] };
  act(() => listener()); expect(report).toHaveBeenLastCalledWith({ kind: 'today' });
  state = { index: 0, routes: [{ name: 'DocPreview', params: { id: 'doc' } }] };
  act(() => listener()); expect(report).toHaveBeenLastCalledWith({ kind: 'docs' });
  state = { index: 0, routes: [{ name: 'TaskDetail', params: {} }] };
  act(() => listener()); expect(onNavigation).toHaveBeenCalledTimes(4);
  act(() => renderer.unmount()); expect(unsubscribe).toHaveBeenCalledTimes(1);
});
