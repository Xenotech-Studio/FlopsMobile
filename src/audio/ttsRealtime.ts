/**
 * 实时流式 TTS —— app 级单例控制器（不绑定任何页面生命周期）。
 *
 * WS 与 PCM 播放全在原生 FlopsAudio（见 ios/FlopsMobile/FlopsAudioModule.swift /
 * android/.../FlopsAudioModule.kt）；本模块负责：
 *  - 持有本机独立开关 { deviceEnabled, broadcastMode } + { convId, session, deviceId }，
 *    reconcile 出「该连谁 / 该不该连」
 *  - 两个朗读开关均为 per-device 本地存储（AsyncStorage），不再读写账号级 layout-preferences.tts_autoplay
 *  - 把拼好鉴权与 device_id 的 wsUrl 交给原生 startRealtime / stopRealtime
 *  - 原生重连耗尽（error/closed）后清掉 connectedUrl 并自动/回前台恢复重连
 *  - 真实麦克风互斥闸门：开麦时立即停播并阻止期间朗读（原生支持 beginExternalRecording 时不断连，
 *    保持选声稳定；未重建旧原生包则退回暂断实时流并在关麦后恢复）
 */

import { useSyncExternalStore } from 'react';
import { AppState, NativeModules, NativeEventEmitter, Platform, type AppStateStatus } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Session } from '../api';
import { getLayoutPreferences } from '../api';
import { beaconPing } from '../api/beacon';
import { getBeaconDeviceId } from '../utils/clientInstanceId';
import { refreshTtsMixingModeFromPrefs } from './ttsMixingMode';

type FlopsAudioRealtimeNative = {
  /** mode: 'broadcast'（全局端点，连上发 register）| 'single'（per-conv 端点，纯下行）。 */
  startRealtime(wsUrl: string, mode: 'broadcast' | 'single'): Promise<null>;
  stopRealtime(): Promise<null>;
  setBroadcastPlaybackEnabled?(enabled: boolean): void;
  beginExternalRecording?(): Promise<unknown>;
  endExternalRecording?(): Promise<unknown>;
  /**
   * iOS 专属：播报模式的灵动岛 / 锁屏 Live Activity 开 / 关（fire-and-forget，无返回）。
   * Android 原生模块与未 rebuild 的旧 iOS 包都没有这两个方法 → 用可选链 + Platform 守卫，缺失即 no-op。
   */
  startLiveActivity?(): void;
  endLiveActivity?(): void;
  /**
   * iOS 专属：更新播报 Live Activity 的会话统计（正在进行 activeCount / 已完成待处理 pendingCount）。
   */
  updateLiveActivityStats?(activeCount: number, pendingCount: number): void;
};

// iOS / Android 均有原生 FlopsAudio；缺失（未 rebuild 的旧包）时为 undefined → 全链路 no-op。
const Native: FlopsAudioRealtimeNative | undefined = (NativeModules as any).FlopsAudio;
const emitter = Native ? new NativeEventEmitter(Native as any) : null;

export function isTtsRealtimeSupported(): boolean {
  return !!Native;
}

/** 历史账号级偏好键名常量（仅保留导出兼容；升级后本端不再读写该账号键）。 */
export const TTS_AUTOPLAY_PREF_KEY = 'tts_autoplay';

/** 本机独立朗读开关（per-device AsyncStorage，默认关；不读取/写入账号级 layout-preferences.tts_autoplay）。 */
export const TTS_DEVICE_ENABLED_LOCAL_KEY = 'tts_device_enabled_local';

/**
 * 播报模式开关（Mobile 专属）——存本机 AsyncStorage，per-device：同账号的 dev / release build 各自独立，
 * 不再走账号级 layout-preferences（否则两个 build 会互相翻对方的开关）。presence 里的 broadcast_mode 只是运行时镜像。
 */
const TTS_BROADCAST_MODE_LOCAL_KEY = 'tts_broadcast_mode_local';

const JS_RETRY_DELAY_MS = 5000;

// MARK: - 可订阅状态

export type RealtimeState = 'idle' | 'connecting' | 'ready' | 'speaking' | 'ended' | 'closed' | 'error';

export type RealtimeSnapshot = {
  /** WS 已连上（ready 之后为 true；断开/错误为 false）。 */
  connected: boolean;
  /** 正在朗读某个 run。 */
  speaking: boolean;
  runId: string;
  /** 正在朗读的对话（播报模式下可能是任意对话）。 */
  conversationId: string;
  state: RealtimeState;
};

const IDLE: RealtimeSnapshot = {
  connected: false, speaking: false, runId: '', conversationId: '', state: 'idle',
};
let snapshot: RealtimeSnapshot = IDLE;
const listeners = new Set<() => void>();

function setSnapshot(next: RealtimeSnapshot) {
  snapshot = next;
  listeners.forEach((l) => l());
}

// MARK: - 核心状态 + reconcile

let enabled = false;          // 本机朗读开关（per-device 本地存储，默认关）
let broadcastMode = false;    // 播报模式（全局播报，per-device 本地存储，默认关）
let localHydrated = false;    // 本机 AsyncStorage 是否已读入（避免重复异步覆写用户刚切换的值）
let convId = '';              // 最近打开的对话（单对话模式用）
let session: Session | null = null;
let cachedDeviceId = '';
/** 当前原生已连的 wsUrl（避免重复 startRealtime）。 */
let connectedUrl = '';
let backgrounded = AppState.currentState === 'background';
let connectionRequest = 0;
let broadcastPreferenceRevision = 0;
/** 原生重连耗尽后的 JS 侧保底重试定时器（解决离线超过 ~18s 后永不重连的问题）。 */
let jsRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** 本机真实麦克风占用集合（引用计数）。 */
const micHolders = new Set<string>();

function clearJsRetryTimer(): void {
  if (jsRetryTimer) {
    clearTimeout(jsRetryTimer);
    jsRetryTimer = null;
  }
}

function hasNativeExternalRecording(): boolean {
  return typeof Native?.beginExternalRecording === 'function';
}

function shouldSuspendWsForMic(): boolean {
  return micHolders.size > 0 && !hasNativeExternalRecording();
}

function scheduleJsRetry(): void {
  if (jsRetryTimer) return;
  if (!session || (!broadcastMode && !(convId && enabled))) return;
  if (shouldSuspendWsForMic() || (backgrounded && !broadcastMode)) return;
  jsRetryTimer = setTimeout(() => {
    jsRetryTimer = null;
    reconcile();
  }, JS_RETRY_DELAY_MS);
}

const audioSavedListeners = new Set<
  (e: { conversationId: string; runId: string; audio: Record<string, unknown> }) => void
>();

/** 订阅原生 onAudioSaved 事件（实时朗读音频落库后即时更新本地消息音频，免刷新）。 */
export function registerAudioSavedListener(
  cb: (e: { conversationId: string; runId: string; audio: Record<string, unknown> }) => void,
): () => void {
  audioSavedListeners.add(cb);
  return () => {
    audioSavedListeners.delete(cb);
  };
}

if (emitter) {
  emitter.addListener(
    'onAudioSaved',
    (e: { conversationId?: string; runId?: string; audio?: Record<string, unknown> }) => {
      if (!e || !e.runId || !e.audio) return;
      const payload = {
        conversationId: String(e.conversationId || ''),
        runId: String(e.runId || ''),
        audio: e.audio,
      };
      audioSavedListeners.forEach((cb) => {
        try {
          cb(payload);
        } catch {
          /* ignore */
        }
      });
    },
  );
  emitter.addListener(
    'onRealtimeState',
    (e: { state: RealtimeState; runId?: string; conversationId?: string; error?: string }) => {
      if (backgrounded && !broadcastMode) return;
      const state = e.state;
      if (state === 'ready' || state === 'speaking') {
        clearJsRetryTimer();
      } else if (state === 'error' || state === 'closed') {
        // 原生已断开或放弃重连：清掉 connectedUrl，让回前台 / JS 定时重连可重新拉起。
        connectedUrl = '';
        if (state === 'error' && e.error !== 'fresh_only_unsupported') {
          scheduleJsRetry();
        }
      }
      setSnapshot({
        connected: state === 'ready' || state === 'speaking' || state === 'ended',
        speaking: state === 'speaking' && micHolders.size === 0,
        runId: e.runId ?? snapshot.runId,
        conversationId: e.conversationId ?? snapshot.conversationId,
        state,
      });
    },
  );
}

// MARK: - 本机朗读开关可订阅（供 ChatScreen / TtsSettingsScreen 共用同一真相源）

const enabledListeners = new Set<() => void>();

function notifyEnabled(): void {
  enabledListeners.forEach((l) => l());
}

function assignEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  notifyEnabled();
}

// MARK: - 播报模式可订阅（供全局沉浸式 UI 用）

const broadcastListeners = new Set<() => void>();

function notifyBroadcast(): void {
  broadcastListeners.forEach((l) => l());
}

/** 更新 broadcastMode 并（值变时）通知订阅者。所有改动都走这里，保持 React 侧同步。 */
function assignBroadcastMode(next: boolean): void {
  if (broadcastMode === next) return;
  broadcastMode = next;
  if (!next) lastBroadcastStats = null; // 关播报：清会话统计去重缓存，下次开重新推
  Native?.setBroadcastPlaybackEnabled?.(next);
  notifyBroadcast();
  syncBroadcastLiveActivity(next);
}

function syncBroadcastLiveActivity(next: boolean): void {
  if (Platform.OS !== 'ios' || !Native) return;
  try {
    if (next) Native.startLiveActivity?.();
    else Native.endLiveActivity?.();
  } catch {
    /* 原生缺方法 / 抛错都不致命 */
  }
}

let lastBroadcastStats: { active: number; pending: number } | null = null;

export function reportBroadcastStats(activeCount: number, pendingCount: number): void {
  if (Platform.OS !== 'ios' || !Native || !broadcastMode) return;
  const active = Math.max(0, Math.trunc(activeCount) || 0);
  const pending = Math.max(0, Math.trunc(pendingCount) || 0);
  if (lastBroadcastStats && lastBroadcastStats.active === active && lastBroadcastStats.pending === pending) {
    return;
  }
  lastBroadcastStats = { active, pending };
  try {
    Native.updateLiveActivityStats?.(active, pending);
  } catch {
    /* 缺方法 / 抛错不致命 */
  }
}

/** 本机朗读开关持久化（per-device）：写 AsyncStorage，失败不致命（内存态仍生效）。 */
async function persistDeviceEnabledLocal(next: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(TTS_DEVICE_ENABLED_LOCAL_KEY, next ? '1' : '0');
  } catch {
    /* 持久化失败：内存态已生效，下次冷启动回退默认关 */
  }
}

/** 从本机读回本机朗读开关（per-device）；缺省 / 读失败都当关。 */
async function loadDeviceEnabledLocal(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(TTS_DEVICE_ENABLED_LOCAL_KEY)) === '1';
  } catch {
    return false;
  }
}

/** 播报开关的本机持久化（per-device）：写 AsyncStorage，失败不致命（内存态仍生效）。 */
async function persistBroadcastModeLocal(mode: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(TTS_BROADCAST_MODE_LOCAL_KEY, mode ? '1' : '0');
  } catch {
    /* 持久化失败：内存态已生效，下次冷启动回退默认关 */
  }
}

/** 从本机读回播报开关（per-device）；缺省 / 读失败都当关。 */
async function loadBroadcastModeLocal(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(TTS_BROADCAST_MODE_LOCAL_KEY)) === '1';
  } catch {
    return false;
  }
}

function wsBase(serverBaseUrl: string): string {
  return (serverBaseUrl || '').replace(/\/+$/, '').replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
}

/** 全局播报端点（query 携带 device_id，无需改原生 register 协议）。 */
function buildGlobalWsUrl(serverBaseUrl: string, token: string, deviceId: string): string {
  const devPart = deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : '';
  return `${wsBase(serverBaseUrl)}/api/ws/audio/global?access_token=${encodeURIComponent(token)}${devPart}`;
}

/** 单对话端点，带 client=mobile（P2）与 device_id。 */
function buildSingleWsUrl(
  serverBaseUrl: string,
  token: string,
  conversationId: string,
  deviceId: string,
): string {
  const devPart = deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : '';
  return (
    `${wsBase(serverBaseUrl)}/api/ws/audio` +
    `?conversation_id=${encodeURIComponent(conversationId)}` +
    `&access_token=${encodeURIComponent(token)}` +
    `&client=mobile&fresh_only=1${devPart}`
  );
}

/**
 * 决策连哪条 WS：
 *  - 若处于旧原生包开麦兜底态 → 暂断实时流，关麦后恢复
 *  - broadcastMode → 全局端点（P1，收全部对话，per-device 独立开关）
 *  - !broadcast && conv && deviceEnabled → 单对话端点（P2，只该对话）
 *  - 否则 → 不连（不进入服务端选声）
 * 任一时刻最多一条 WS；目标变了断旧连新，同目标幂等。
 */
function reconcile(): void {
  if (!Native) return;
  let target: { url: string; mode: 'broadcast' | 'single' } | null = null;
  if (session && !shouldSuspendWsForMic()) {
    if (broadcastMode) {
      target = {
        url: buildGlobalWsUrl(session.server_base_url, session.access_token, cachedDeviceId),
        mode: 'broadcast',
      };
    } else if (!backgrounded && AppState.currentState !== 'background' && convId && enabled) {
      target = {
        url: buildSingleWsUrl(session.server_base_url, session.access_token, convId, cachedDeviceId),
        mode: 'single',
      };
    }
  }
  if (!target) {
    clearJsRetryTimer();
    if (connectedUrl) {
      connectedUrl = '';
      connectionRequest += 1;
      void Native.stopRealtime().catch(() => {});
    }
    return;
  }
  if (target.url === connectedUrl) return; // 已连同一目标
  clearJsRetryTimer();
  connectedUrl = target.url;
  const request = ++connectionRequest;
  void Native.startRealtime(target.url, target.mode).catch(() => {
    if (request === connectionRequest) connectedUrl = '';
  });
}

// MARK: - 真实麦克风互斥闸门（供 voiceDictationMobile 调用）

export function isVoiceMicActive(): boolean {
  return micHolders.size > 0;
}

/**
 * 真实麦克风开启时登记占用：
 * - 若原生已支持 beginExternalRecording（新 iOS / 新 Android）：由原生停播并丢弃开麦期间全部帧，
 *   不断开音频 WS（避免同桌面的其他设备抢声），这里同步把 JS speaking 快照回落为 false。
 * - 若未重建旧原生包缺 beginExternalRecording：立即 stopRealtime() 防止朗读音串入麦克风。
 */
export function acquireVoiceMicGuard(holderId: string): void {
  const key = String(holderId || 'default');
  const wasActive = micHolders.size > 0;
  micHolders.add(key);
  if (wasActive) return;
  if (snapshot.speaking) {
    setSnapshot({ ...snapshot, speaking: false, state: snapshot.connected ? 'ended' : snapshot.state });
  }
  if (shouldSuspendWsForMic()) {
    reconcile();
  }
}

/** 真实麦克风关闭/拆除时释放占用。仅在旧原生包兜底路径下重连 WS；绝不补播开麦期间旧朗读。 */
export function releaseVoiceMicGuard(holderId: string): void {
  const key = String(holderId || 'default');
  if (!micHolders.delete(key)) return;
  if (micHolders.size === 0 && !hasNativeExternalRecording()) {
    reconcile();
  }
}

// MARK: - 对外 API（供开关 / ChatScreen / TtsSettingsScreen / TtsRealtimeController 调用）

/** 本机朗读开关变化（per-device 本地持久化，离线可用，不写账号级 layout-preferences）。 */
export function setTtsDeviceEnabled(next: boolean): void {
  localHydrated = true;
  if (enabled === next) {
    void persistDeviceEnabledLocal(next);
    return;
  }
  assignEnabled(next);
  reconcile();
  void persistDeviceEnabledLocal(next);
}

/** 对话内朗读开关变化（兼容旧调用名，内部统一走 per-device setTtsDeviceEnabled）。 */
export function setRealtimeEnabled(next: boolean): void {
  setTtsDeviceEnabled(next);
}

/** 当前本机朗读开关值。 */
export function getTtsDeviceEnabled(): boolean {
  return enabled;
}

/** 播报模式开关变化。开了即全局监听，独立于本机对话内朗读开关；开关本身 per-device 存本机。 */
export function setBroadcastMode(next: boolean): void {
  if (broadcastMode === next) return;
  broadcastPreferenceRevision += 1;
  assignBroadcastMode(next);
  reconcile();
  void persistBroadcastModeLocal(next); // per-device 本地持久化（dev / release 各自独立）
  void reportBroadcastMode(next); // 顺带把开关状态写进设备级 presence，别等下一拍心跳
}

/** 当前播报开关（供 BeaconReporter 心跳把 broadcast_mode 带进 presence）。 */
export function getBroadcastMode(): boolean {
  return broadcastMode;
}

async function reportBroadcastMode(mode: boolean): Promise<void> {
  const sess = session;
  if (!sess) return;
  try {
    const deviceId = cachedDeviceId || (await getBeaconDeviceId());
    cachedDeviceId = deviceId;
    await beaconPing(sess.server_base_url, sess.access_token, {
      device_id: deviceId,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      state: 'foreground', // 切开关必发生在前台
      broadcast_mode: mode,
    });
  } catch {
    /* 顺带更新，失败不致命 */
  }
}

/** ChatScreen 获焦时报告当前活跃对话（单对话模式据此连本对话流）。 */
export function setActiveConversation(nextConvId: string, sess: Session | null): void {
  const changed = nextConvId !== convId || sess !== session;
  convId = nextConvId || '';
  session = sess;
  if (changed) reconcile();
}

/** ChatScreen 失焦时清除活跃对话 → 单对话流断连，避免 MOBILE_SINGLE(P2) 滞留压制 Desktop/Web。 */
export function clearActiveConversation(): void {
  if (!convId) return;
  convId = '';
  reconcile();
}

/** 仅从本机 AsyncStorage 恢复本机开关（供离线进入设置页或冷启动使用）。 */
export async function hydrateLocalTtsPrefs(): Promise<void> {
  if (!localHydrated) {
    const savedEnabled = await loadDeviceEnabledLocal();
    if (!localHydrated) {
      localHydrated = true;
      assignEnabled(savedEnabled);
    }
  }
  if (!cachedDeviceId) {
    try {
      cachedDeviceId = await getBeaconDeviceId();
    } catch {
      /* 失败则不带 device_id */
    }
  }
}

/**
 * app 启动 / session 就绪时恢复本机朗读开关与服务端混音方式：
 *  - 本机朗读（deviceEnabled）→ 本机 AsyncStorage（per-device，默认关，不读/写账号 tts_autoplay）
 *  - 播报模式（broadcastMode）→ 本机 AsyncStorage（per-device，默认关）
 *  - 混音方式（tts_mixing_mode）→ 服务端 layout-preferences（原行为不变）
 * 登出(null)即断流并复位运行时播报态（本机持久化开关保留，重登时读回）。
 */
export async function refreshRealtimeFromPrefs(sess: Session | null): Promise<void> {
  session = sess;
  clearJsRetryTimer();
  if (!sess) {
    assignBroadcastMode(false);
    reconcile();
    return;
  }
  const revision = broadcastPreferenceRevision;
  await hydrateLocalTtsPrefs();
  const savedBroadcastMode = await loadBroadcastModeLocal();
  if (session !== sess) return;
  if (revision === broadcastPreferenceRevision) assignBroadcastMode(savedBroadcastMode);
  // 即使离线或拉取 layout-preferences 失败，也要立即按本机开关 reconcile 连接。
  reconcile();
  try {
    const prefs = await getLayoutPreferences(sess);
    // 仅同步混音方式（duck/mix）；刻意不读取 prefs.tts_autoplay，避免把旧账号开关误当本机开关。
    void refreshTtsMixingModeFromPrefs(sess, prefs);
  } catch {
    /* 离线 / 拉取失败：本机朗读开关不受影响 */
  }
}

/** iOS 的 inactive 是过渡态，锁屏/退后台以 background 为准。 */
export function updateRealtimeAppState(state: AppStateStatus | null): void {
  if (state === 'background') {
    backgrounded = true;
    if (!broadcastMode) {
      reconcile();
      setSnapshot(IDLE);
    }
  } else if (state === 'active') {
    backgrounded = false;
    reconnectRealtimeIfNeeded();
  }
}

/** App 回到前台 / 网络恢复时触发：若需要连接且当前未连则立即重建 WS。 */
export function reconnectRealtimeIfNeeded(): void {
  clearJsRetryTimer();
  reconcile();
}

// MARK: - React 订阅

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
function getSnapshot(): RealtimeSnapshot {
  return snapshot;
}

/** 订阅实时朗读状态（如显示"正在朗读"指示）。 */
export function useTtsRealtime(): RealtimeSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function subscribeEnabled(cb: () => void): () => void {
  enabledListeners.add(cb);
  return () => enabledListeners.delete(cb);
}
function getEnabledSnapshot(): boolean {
  return enabled;
}

/** 订阅本机朗读开关（ChatScreen 与 TtsSettingsScreen 共用同一真相源）。 */
export function useTtsDeviceEnabled(): boolean {
  return useSyncExternalStore(subscribeEnabled, getEnabledSnapshot, getEnabledSnapshot);
}

function subscribeBroadcast(cb: () => void): () => void {
  broadcastListeners.add(cb);
  return () => broadcastListeners.delete(cb);
}
function getBroadcastSnapshot(): boolean {
  return broadcastMode;
}

/** 订阅播报模式开/关（供全局沉浸式 overlay 判定是否显示）。 */
export function useBroadcastMode(): boolean {
  return useSyncExternalStore(subscribeBroadcast, getBroadcastSnapshot, getBroadcastSnapshot);
}

/** 关闭播报模式。供全局 overlay 的退出按钮或设置页调用。 */
export function disableBroadcastMode(): void {
  setBroadcastMode(false);
}

/** 仅单测用：重置模块内存态。 */
export function __resetTtsRealtimeForTest(): void {
  clearJsRetryTimer();
  enabled = false;
  broadcastMode = false;
  localHydrated = false;
  convId = '';
  session = null;
  cachedDeviceId = '';
  connectedUrl = '';
  backgrounded = false;
  connectionRequest += 1;
  micHolders.clear();
  snapshot = IDLE;
}
