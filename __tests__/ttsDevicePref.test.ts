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
    AppState: { currentState: 'active' },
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

import { AppState, NativeModules, type AppStateStatus } from 'react-native';
import {
  TTS_DEVICE_ENABLED_LOCAL_KEY,
  refreshRealtimeFromPrefs,
  setActiveConversation,
  setTtsDeviceEnabled,
  getTtsDeviceEnabled,
  reconnectRealtimeIfNeeded,
  updateRealtimeAppState,
  setBroadcastMode,
  getBroadcastMode,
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

function changeAppState(state: AppStateStatus) {
  AppState.currentState = state;
  updateRealtimeAppState(state);
}

describe('Mobile per-device TTS preference, offline reconnect, and mic conflict', () => {
  beforeEach(() => {
    AppState.currentState = 'active';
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

  test('background stops the ordinary socket and prevents retries, conversation changes and old events from reconnecting', async () => {
    mockStorage.set(TTS_DEVICE_ENABLED_LOCAL_KEY, '1');
    mockGetLayoutPreferences.mockResolvedValue({});
    setActiveConversation('conv-1', SESSION);
    await refreshRealtimeFromPrefs(SESSION);
    emitRealtime({ state: 'speaking', runId: 'old' });

    changeAppState('inactive');
    expect(mockFlopsAudio.stopRealtime).not.toHaveBeenCalled();
    changeAppState('background');
    expect(mockFlopsAudio.stopRealtime).toHaveBeenCalledTimes(1);

    emitRealtime({ state: 'speaking', runId: 'late' });
    emitRealtime({ state: 'error' });
    setActiveConversation('conv-2', SESSION);
    reconnectRealtimeIfNeeded();
    await refreshRealtimeFromPrefs(SESSION);
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);
    expect(getTtsDeviceEnabled()).toBe(true);

    changeAppState('inactive'); // iOS can deliver this on the way back to active.
    reconnectRealtimeIfNeeded();
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);
    changeAppState('active');
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(2);
    expect(mockFlopsAudio.startRealtime).toHaveBeenLastCalledWith(
      expect.stringContaining('conversation_id=conv-2'), 'single',
    );
  });

  test('global mode stays subscribed in background independently of the ordinary toggle', async () => {
    mockStorage.set('tts_broadcast_mode_local', '1');
    mockGetLayoutPreferences.mockResolvedValue({});
    await refreshRealtimeFromPrefs(SESSION);
    expect(getTtsDeviceEnabled()).toBe(false);
    expect(getBroadcastMode()).toBe(true);
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledWith(
      expect.stringContaining('/api/ws/audio/global?'), 'broadcast',
    );

    changeAppState('background');
    setActiveConversation('conv-2', SESSION);
    expect(mockFlopsAudio.stopRealtime).not.toHaveBeenCalled();
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);

    setTtsDeviceEnabled(true);
    setBroadcastMode(false);
    expect(mockFlopsAudio.stopRealtime).toHaveBeenCalledTimes(1);
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);
    changeAppState('active');
    expect(mockFlopsAudio.startRealtime).toHaveBeenLastCalledWith(
      expect.stringContaining('conversation_id=conv-2'), 'single',
    );
  });

  test('a rejected pre-background start cannot invalidate the new foreground subscription', async () => {
    let rejectOld!: (error: Error) => void;
    mockFlopsAudio.startRealtime.mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }));
    setActiveConversation('conv-1', SESSION);
    setTtsDeviceEnabled(true);
    changeAppState('background');
    changeAppState('active');

    rejectOld(new Error('background'));
    await Promise.resolve();
    reconnectRealtimeIfNeeded();
    expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(2);
  });

  test('ordinary reconnect opts in to fresh-only audio; global never requests it', async () => {
    mockGetLayoutPreferences.mockResolvedValue({});
    setActiveConversation('conv-1', SESSION);
    setTtsDeviceEnabled(true);
    expect(mockFlopsAudio.startRealtime).toHaveBeenLastCalledWith(
      expect.stringContaining('&client=mobile&fresh_only=1'), 'single',
    );
    changeAppState('background');
    changeAppState('active');
    expect(mockFlopsAudio.startRealtime).toHaveBeenLastCalledWith(
      expect.stringContaining('&client=mobile&fresh_only=1'), 'single',
    );
    setBroadcastMode(true);
    expect(mockFlopsAudio.startRealtime).toHaveBeenLastCalledWith(
      expect.not.stringContaining('fresh_only'), 'broadcast',
    );
  });

  test('an older server cannot cause an automatic retry loop for ordinary playback', () => {
    jest.useFakeTimers();
    try {
      setActiveConversation('conv-1', SESSION);
      setTtsDeviceEnabled(true);
      emitRealtime({ state: 'error', error: 'fresh_only_unsupported' });
      jest.advanceTimersByTime(30000);
      expect(mockFlopsAudio.startRealtime).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
