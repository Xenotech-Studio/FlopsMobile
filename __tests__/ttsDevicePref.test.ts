const mockStorage = new Map<string, string>();

jest.mock('react-native', () => {
  const listeners = new Map<string, Array<(e: any) => void>>();
  const flopsAudio: any = {
    __listeners: listeners,
    startRealtime: jest.fn(() => Promise.resolve(null)),
    stopRealtime: jest.fn(() => Promise.resolve(null)),
    beginExternalRecording: jest.fn(() => Promise.resolve(null)),
    endExternalRecording: jest.fn(() => Promise.resolve(null)),
    setAudioMixingMode: jest.fn(),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  };
  return {
    Platform: { OS: 'ios' },
    NativeModules: {
      FlopsAudio: flopsAudio,
    },
    NativeEventEmitter: class {
      addListener(event: string, cb: (e: any) => void) {
        const list = listeners.get(event) || [];
        list.push(cb);
        listeners.set(event, list);
        return { remove: () => {} };
      }
    },
  };
});

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn((k: string) => Promise.resolve(mockStorage.has(k) ? mockStorage.get(k)! : null)),
    setItem: jest.fn((k: string, v: string) => {
      mockStorage.set(k, v);
      return Promise.resolve();
    }),
  },
}));

const mockGetLayoutPreferences = jest.fn();
const mockSetLayoutPreferences = jest.fn();
jest.mock('../src/api', () => ({
  getLayoutPreferences: (...args: any[]) => mockGetLayoutPreferences(...args),
  setLayoutPreferences: (...args: any[]) => mockSetLayoutPreferences(...args),
}));

jest.mock('../src/api/beacon', () => ({
  beaconPing: jest.fn(() => Promise.resolve()),
}));

jest.mock('../src/utils/clientInstanceId', () => ({
  getBeaconDeviceId: jest.fn(() => Promise.resolve('ios_test_device_1')),
}));

import { NativeModules } from 'react-native';
import {
  TTS_DEVICE_ENABLED_LOCAL_KEY,
  refreshRealtimeFromPrefs,
  setActiveConversation,
  setTtsDeviceEnabled,
  getTtsDeviceEnabled,
  reconnectRealtimeIfNeeded,
  acquireVoiceMicGuard,
  releaseVoiceMicGuard,
  __resetTtsRealtimeForTest,
} from '../src/audio/ttsRealtime';

const mockFlopsAudio: any = (NativeModules as any).FlopsAudio;

const SESSION: any = {
  server_base_url: 'https://flops.example.com',
  access_token: 'tok-123',
};

function emitRealtime(event: any) {
  for (const cb of mockFlopsAudio.__listeners.get('onRealtimeState') || []) {
    cb(event);
  }
}

describe('Mobile per-device TTS preference, offline reconnect, and mic conflict', () => {
  beforeEach(() => {
    mockStorage.clear();
    jest.clearAllMocks();
    mockFlopsAudio.beginExternalRecording = jest.fn(() => Promise.resolve(null));
    __resetTtsRealtimeForTest();
  });

  test('defaults to OFF and ignores legacy account layout-preferences.tts_autoplay=true while keeping mixing mode', async () => {
    mockGetLayoutPreferences.mockResolvedValue({
      tts_autoplay: true,
      tts_mixing_mode: 'mix',
    });

    setActiveConversation('conv-1', SESSION);
    await refreshRealtimeFromPrefs(SESSION);

    expect(getTtsDeviceEnabled()).toBe(false);
    expect(mockFlopsAudio.startRealtime).not.toHaveBeenCalled();
    expect(mockFlopsAudio.setAudioMixingMode).toHaveBeenCalledWith('mix');
  });

  test('enabling per-device TTS stores locally (never writes account layout-preferences) and includes device_id in WS URL', async () => {
    mockGetLayoutPreferences.mockResolvedValue({ tts_autoplay: false });
    await refreshRealtimeFromPrefs(SESSION);

    setActiveConversation('conv-1', SESSION);
    setTtsDeviceEnabled(true);

    expect(getTtsDeviceEnabled()).toBe(true);
    expect(mockStorage.get(TTS_DEVICE_ENABLED_LOCAL_KEY)).toBe('1');
    expect(mockSetLayoutPreferences).not.toHaveBeenCalled();
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledWith(
      expect.stringContaining('device_id=ios_test_device_1'),
      'single',
    );
  });

  test('recovers connection after native ws_reconnect_failed error when returning to foreground', async () => {
    mockStorage.set(TTS_DEVICE_ENABLED_LOCAL_KEY, '1');
    mockGetLayoutPreferences.mockRejectedValue(new Error('offline'));

    setActiveConversation('conv-1', SESSION);
    await refreshRealtimeFromPrefs(SESSION);
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);

    // Native exhausted its 5 retries while offline -> emits error -> clears connectedUrl.
    emitRealtime({ state: 'error', error: 'ws_reconnect_failed' });

    // Returning to foreground immediately retries connection.
    reconnectRealtimeIfNeeded();
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(2);
  });

  test('mic guard keeps WS connected when native beginExternalRecording exists, and suspends WS on un-rebuilt fallback', async () => {
    mockStorage.set(TTS_DEVICE_ENABLED_LOCAL_KEY, '1');
    mockGetLayoutPreferences.mockResolvedValue({});

    setActiveConversation('conv-1', SESSION);
    await refreshRealtimeFromPrefs(SESSION);
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);

    // With native beginExternalRecording: WS stays connected (other devices do not hijack election).
    acquireVoiceMicGuard('m1');
    expect(mockFlopsAudio.stopRealtime).not.toHaveBeenCalled();
    releaseVoiceMicGuard('m1');

    // Without native beginExternalRecording (old Android binary fallback): stops realtime WS during mic, restores after.
    delete mockFlopsAudio.beginExternalRecording;
    acquireVoiceMicGuard('m2');
    expect(mockFlopsAudio.stopRealtime).toHaveBeenCalledTimes(1);
    releaseVoiceMicGuard('m2');
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(2);
  });
});
