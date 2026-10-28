import React from 'react';
import { act, create } from 'react-test-renderer';
import { Appearance } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ThemeProvider, useAppTheme } from '../src/context/ThemeContext';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
let mockScheme = 'light';
const mockListeners = new Set();
jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => mockScheme,
  Appearance: {
    setColorScheme: jest.fn(scheme => { mockScheme = scheme; }),
    addChangeListener: jest.fn(listener => {
      mockListeners.add(listener);
      return { remove: () => mockListeners.delete(listener) };
    }),
  },
}));

let theme, tree;
function Capture() {
  theme = useAppTheme();
  return null;
}
async function mount() {
  await act(async () => {
    tree = create(<ThemeProvider><Capture /></ThemeProvider>);
  });
}
beforeEach(() => {
  jest.clearAllMocks();
  mockScheme = 'light';
  AsyncStorage.getItem.mockResolvedValue(null);
});
afterEach(async () => {
  if (tree) { await act(async () => tree.unmount()); }
});

test('restores a saved dark theme over a light system on startup', async () => {
  AsyncStorage.getItem.mockResolvedValue('dark');
  await mount();
  expect(Appearance.setColorScheme).toHaveBeenCalledWith('dark');
  expect(theme.isDark).toBe(true);
});

test('persists explicit themes and applies the native override', async () => {
  await mount();
  for (const preference of ['dark', 'light']) {
    await act(async () => { await theme.setPreference(preference); });
    expect(AsyncStorage.setItem).toHaveBeenLastCalledWith('@FlopsMobile/themePreference', preference);
    expect(Appearance.setColorScheme).toHaveBeenLastCalledWith(preference);
    expect(theme.isDark).toBe(preference === 'dark');
  }
});

test('clearing an override keeps dark when native traits stay dark and emit no event', async () => {
  mockScheme = 'dark';
  await mount();
  await act(async () => { await theme.setPreference('dark'); });
  await act(async () => { await theme.setPreference('system'); });
  expect(Appearance.setColorScheme).toHaveBeenLastCalledWith('unspecified');
  expect(theme.preference).toBe('system');
  expect(theme.isDark).toBe(true);
  await act(async () => {
    mockScheme = 'light';
    mockListeners.forEach(listener => listener({ colorScheme: 'light' }));
  });
  expect(theme.isDark).toBe(false);
});

test('restoring system preference preserves dark until a concrete native update', async () => {
  mockScheme = 'dark';
  AsyncStorage.getItem.mockResolvedValue('system');
  await mount();
  expect(Appearance.setColorScheme).toHaveBeenCalledWith('unspecified');
  expect(theme.isDark).toBe(true);
});
