import { AppState, NativeModules } from 'react-native';
import ReactNativeBlobUtil from 'react-native-blob-util';
import { playSegments, resumePlayback, stopPlayback } from '../src/audio/ttsPlayer';
import { getBroadcastMode } from '../src/audio/ttsRealtime';

jest.mock('react-native', () => ({
  AppState: { currentState: 'active' },
  Platform: { OS: 'ios' },
  NativeModules: {
    FlopsAudio: { loadAndPlay: jest.fn(), stop: jest.fn(), play: jest.fn() },
  },
  NativeEventEmitter: class { addListener() {} },
}));
jest.mock('react-native-blob-util', () => ({
  fetch: jest.fn(),
  fs: { dirs: { CacheDir: '/cache' }, writeFile: jest.fn(), unlink: jest.fn() },
}));
jest.mock('../src/lib/srp', () => ({
  getCachedKConv: () => new Uint8Array(32),
  aesGcmDecrypt: jest.fn(),
  base64ToBytes: jest.fn(),
  bytesToBase64: () => 'mp3',
}));
jest.mock('../src/audio/ttsMixingMode', () => ({ ensureTtsMixingModeApplied: jest.fn() }));
jest.mock('../src/audio/ttsRealtime', () => ({ getBroadcastMode: jest.fn(() => false) }));

const audio = NativeModules.FlopsAudio;
const fetchAudio = jest.mocked(ReactNativeBlobUtil.fetch);
const writeFile = jest.mocked(ReactNativeBlobUtil.fs.writeFile);
const unlink = jest.mocked(ReactNativeBlobUtil.fs.unlink);
const broadcastMode = jest.mocked(getBroadcastMode);
const meta = { key: 'message-1', convId: 'conv-1' };
const response = { base64: () => 'encrypted' } as Awaited<ReturnType<typeof fetchAudio>>;

beforeEach(() => {
  AppState.currentState = 'active';
  broadcastMode.mockReturnValue(false);
  jest.clearAllMocks();
});

test('stop discards the entire native replay queue, and background calls do not load or resume it', async () => {
  const segments = ['https://example.com/first.mp3', 'https://example.com/second.mp3'];
  await playSegments(segments, meta);
  expect(audio.loadAndPlay).toHaveBeenCalledWith(segments, expect.objectContaining({ key: meta.key }));

  AppState.currentState = 'background';
  await stopPlayback();
  await playSegments(segments, meta);
  await resumePlayback();
  AppState.currentState = 'active';

  expect(audio.stop).toHaveBeenCalledTimes(1);
  expect(audio.loadAndPlay).toHaveBeenCalledTimes(1);
  expect(audio.play).not.toHaveBeenCalled();
});

test('a download that resolves after foregrounding never starts the canceled playback', async () => {
  let finish!: (value: typeof response) => void;
  fetchAudio.mockImplementationOnce(() => new Promise<typeof response>(resolve => {
    finish = resolve;
  }) as ReturnType<typeof fetchAudio>);
  const playback = playSegments(['https://example.com/first.mp3.enc'], meta);

  AppState.currentState = 'background';
  await stopPlayback();
  AppState.currentState = 'active';
  finish(response);
  await playback;

  expect(writeFile).not.toHaveBeenCalled();
  expect(audio.loadAndPlay).not.toHaveBeenCalled();
});

test('a late decrypted file is removed and never handed to the player', async () => {
  let finish!: () => void;
  fetchAudio.mockResolvedValueOnce(response);
  writeFile.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve();
  }));
  const playback = playSegments(['https://example.com/first.mp3.enc'], meta);
  await Promise.resolve();
  const [path] = writeFile.mock.calls[0];
  AppState.currentState = 'background';
  await stopPlayback();
  AppState.currentState = 'active';
  finish();
  await playback;

  expect(unlink).toHaveBeenCalledWith(path);
  expect(audio.loadAndPlay).not.toHaveBeenCalled();
});

test('retains the existing replay path in global mode', async () => {
  broadcastMode.mockReturnValue(true);
  AppState.currentState = 'background';
  await playSegments(['https://example.com/first.mp3'], meta);
  expect(audio.loadAndPlay).toHaveBeenCalledTimes(1);
});
