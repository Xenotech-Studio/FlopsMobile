import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { TtsSettingsScreen } from '../src/screens/TtsSettingsScreen';
import { fetchWithDebugLog } from '../src/utils/httpDebugLog';
import { playSegments, stopPlayback } from '../src/audio/ttsPlayer';
import { setTtsDeviceEnabled } from '../src/audio/ttsRealtime';
import { applyTtsMixingMode } from '../src/audio/ttsMixingMode';
import { ttsPreviewKeyFor, VOICE_A_SPEAKER_ID, VOICE_B_SPEAKER_ID } from '../src/audio/ttsVoice';

const mockSession = { server_base_url: 'https://example.test/', access_token: 'test-token' };
let mockWidth = 320;
let mockPlayback = { key: '', state: 'idle' };

jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({ default: () => ({ width: mockWidth }) }));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('@react-navigation/native', () => ({ useNavigation: () => ({ goBack: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0 }),
}));
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('../src/context/SessionContext', () => ({ useSession: () => ({ session: mockSession }) }));
jest.mock('../src/context/ThemeContext', () => ({
  useAppTheme: () => ({ colors: require('../src/theme/appColors').lightColors }),
}));
jest.mock('../src/lib/srp', () => ({}));
jest.mock('../src/lib/kUserStorage', () => ({}));
jest.mock('../src/debug/conversationLoadProfile', () => ({ convProfileLog: jest.fn() }));
jest.mock('../src/utils/httpDebugLog', () => ({ fetchWithDebugLog: jest.fn() }));
jest.mock('../src/components/IOSStyleSwitch', () => ({ IOSStyleSwitch: 'IOSStyleSwitch' }));
jest.mock('../src/audio/ttsRealtime', () => ({
  hydrateLocalTtsPrefs: jest.fn(),
  setTtsDeviceEnabled: jest.fn(),
  useTtsDeviceEnabled: () => false,
  useBroadcastMode: () => false,
}));
jest.mock('../src/audio/ttsMixingMode', () => ({
  ...jest.requireActual('../src/audio/ttsMixingMode'),
  applyTtsMixingMode: jest.fn(),
}));
jest.mock('../src/audio/ttsPlayer', () => ({
  isTtsPlaybackSupported: () => true,
  playSegments: jest.fn(),
  stopPlayback: jest.fn(),
  useTtsPlayback: () => mockPlayback,
}));

const request = jest.mocked(fetchWithDebugLog);
const url = 'https://example.test/api/user/layout-preferences';
let renderer: ReactTestRenderer.ReactTestRenderer;
const originalFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  mockPlayback = { key: '', state: 'idle' };
  request.mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      configured: true,
      selected_speaker: VOICE_A_SPEAKER_ID,
      effective_speech_rate: 0,
    }),
  }) as Response);
});

afterEach(async () => {
  await act(async () => { renderer?.unmount(); });
  global.fetch = originalFetch;
});

test.each([280, 320])('voice actions and slider stay separate at %d pt', async width => {
  mockWidth = width;
  await act(async () => { renderer = ReactTestRenderer.create(<TtsSettingsScreen />); });
  expect(global.fetch).toHaveBeenCalledWith('https://example.test/api/tts/voices', {
    method: 'GET',
    headers: { Authorization: 'Bearer test-token', Accept: 'application/json' },
  });
  const slider = () => renderer.root.findAllByType(View).find(node =>
    node.props.accessibilityRole === 'adjustable')!;
  const button = (label: string) => renderer.root.findAllByType(TouchableOpacity).find(node =>
    node.props.accessibilityLabel === label ||
    node.findAllByType(Text).some(text => text.props.children === label))!;
  const writes = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');

  expect(slider().props.accessibilityValue.now).toBe(0);
  expect(button('保存语速').props.disabled).toBe(true);
  expect(StyleSheet.flatten(slider().parent!.props.style).flexDirection ?? 'column').toBe('column');
  expect(StyleSheet.flatten(button('保存语速').props.style).minHeight).toBe(44);
  expect(StyleSheet.flatten(button('试听 音色 B').props.style).minHeight).toBe(44);

  // Screen padding + card padding are 32 pt per horizontal side.
  const trackWidth = width - 64;
  await act(async () => {
    slider().props.onLayout({ nativeEvent: { layout: { width: trackWidth } } });
    slider().props.onResponderGrant({ nativeEvent: { pageX: 40, locationX: 8 } });
  });
  expect(slider().props.accessibilityValue.now).toBe(-50);
  await act(async () => {
    slider().props.onResponderMove({ nativeEvent: { pageX: 32 + trackWidth - 8 } });
  });
  expect(slider().props.accessibilityValue.now).toBe(100);
  await act(async () => { await button('试听 音色 B').props.onPress(); });
  const [segments, metadata] = jest.mocked(playSegments).mock.calls[0];
  expect(segments[0]).toContain('/api/tts/preview.mp3?');
  expect(segments[0]).toContain(`speaker=${VOICE_B_SPEAKER_ID}`);
  expect(segments[0]).toContain('&speech_rate=100');
  expect(metadata.key).toBe(ttsPreviewKeyFor(VOICE_B_SPEAKER_ID, 100));
  expect(writes()).toEqual([]);

  mockPlayback = { key: metadata.key, state: 'playing' };
  await act(async () => {
    slider().props.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } });
  });
  expect(slider().props.accessibilityValue.now).toBe(99);
  await act(async () => { await button('停止试听 音色 B').props.onPress(); });
  expect(stopPlayback).toHaveBeenCalledTimes(1);
  expect(playSegments).toHaveBeenCalledTimes(1);

  await act(async () => { await button('保存语速').props.onPress(); });
  expect(button('保存语速').props.disabled).toBe(true);
  await act(async () => { await button('音色 B').props.onPress(); });
  await act(async () => { await button('直接混音').props.onPress(); });
  expect(applyTtsMixingMode).toHaveBeenCalledWith('mix');
  expect(writes().map(([target, init]) => [target, JSON.parse(String(init?.body))])).toEqual([
    [url, { tts_speech_rate: 99 }], [url, { tts_speaker: VOICE_B_SPEAKER_ID }],
    [url, { tts_mixing_mode: 'mix' }],
  ]);
  const localSwitch = renderer.root.findByType('IOSStyleSwitch' as unknown as typeof View);
  await act(async () => { localSwitch.props.onValueChange(true); });
  expect(setTtsDeviceEnabled).toHaveBeenCalledWith(true);
  expect(writes()).toHaveLength(3);
}, 30000);
