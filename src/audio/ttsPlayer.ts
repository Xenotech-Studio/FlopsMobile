/**
 * TTS 语音播放 —— app 级单例（不绑定任何页面/组件生命周期）。
 *
 * 真身是原生 FlopsAudio（AVQueuePlayer，进程级）；本模块是它的 JS 单例包装：
 *  - 维护一份可订阅的播放快照 { key, state, index, count, position, duration }
 *  - 转发原生事件 onAudioState / onAudioProgress 给订阅者
 *  - 提供 useTtsPlayback() 供 UI 判定"当前在播的是不是这条消息"并渲染播放/暂停按钮
 *
 * iOS + Android。原生模块缺失（未 rebuild 的旧包）时全部 no-op、状态恒为 idle。
 *
 * 与 ios/FlopsMobile/FlopsAudioModule.swift、android .../FlopsAudioModule.kt（ExoPlayer）对齐。
 */

import { useSyncExternalStore } from 'react';
import { AppState, NativeModules, NativeEventEmitter, Platform } from 'react-native';
import ReactNativeBlobUtil from 'react-native-blob-util';
import { getCachedKConv, aesGcmDecrypt, base64ToBytes, bytesToBase64 } from '../lib/srp';
import type { Session, TtsAlignmentManifest, TtsAudioMeta } from '../api';
import { ensureTtsMixingModeApplied } from './ttsMixingMode';
import { getBroadcastMode } from './ttsRealtime';

export type AudioPlaybackState =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

type FlopsAudioNative = {
  loadAndPlay(
    segments: string[],
    meta: { key: string; title?: string; subtitle?: string },
  ): Promise<null>;
  play(): Promise<null>;
  pause(): Promise<null>;
  stop(): Promise<null>;
  playIndex(index: number): Promise<null>;
  getState(): Promise<{ state: string; key: string; index: number; count: number }>;
};

export type PlaybackMeta = {
  /** 一条消息的稳定标识（ChatScreen 的 stableKey）；用于 UI 判定当前在播的是哪条 */
  key: string;
  title?: string;
  subtitle?: string;
  /** 会话 id：当某段是 .mp3.enc 密文时用于取 K_conv 解密（非加密对话可省）。 */
  convId?: string;
};

export type PlaybackSnapshot = {
  key: string;
  state: AudioPlaybackState;
  index: number;
  count: number;
  position: number;
  duration: number;
};

const isSupportedPlatform = Platform.OS === 'ios' || Platform.OS === 'android';
const Native: FlopsAudioNative | undefined = isSupportedPlatform
  ? (NativeModules as any).FlopsAudio
  : undefined;
const emitter = Native ? new NativeEventEmitter(Native as any) : null;

export function isTtsPlaybackSupported(): boolean {
  return !!Native;
}

const IDLE: PlaybackSnapshot = {
  key: '',
  state: 'idle',
  index: 0,
  count: 0,
  position: 0,
  duration: 0,
};

let snapshot: PlaybackSnapshot = IDLE;
const listeners = new Set<() => void>();

function setSnapshot(next: PlaybackSnapshot) {
  snapshot = next;
  listeners.forEach((l) => l());
}

function normState(s: string): AudioPlaybackState {
  switch (s) {
    case 'loading':
    case 'playing':
    case 'paused':
    case 'ended':
    case 'error':
      return s;
    default:
      return 'idle';
  }
}

if (emitter) {
  emitter.addListener('onAudioState', (e: { state: string; key: string; index: number; count: number }) => {
    const state = normState(e.state);
    // ended/idle/error 归零进度，避免残留上一段
    const resetProgress = state === 'ended' || state === 'idle' || state === 'error';
    setSnapshot({
      key: e.key ?? '',
      state,
      index: e.index ?? 0,
      count: e.count ?? 0,
      position: resetProgress ? 0 : snapshot.position,
      duration: resetProgress ? 0 : snapshot.duration,
    });
    // 自然播完：回收本条消息解密出的临时明文 mp3（原生已不再读取）。
    if (state === 'ended' && liveTempFiles.length) {
      const t = liveTempFiles;
      liveTempFiles = [];
      void deleteFiles(t);
    }
  });
  emitter.addListener(
    'onAudioProgress',
    (e: { key: string; index: number; position: number; duration: number }) => {
      // 仅当仍是同一条消息时更新进度
      if (e.key !== snapshot.key) return;
      setSnapshot({
        ...snapshot,
        index: e.index ?? snapshot.index,
        position: e.position ?? 0,
        duration: e.duration ?? 0,
      });
    },
  );
}

// MARK: - segment 解析（唯一 code path：加密/非加密都走这里）

/** 简单稳定哈希，给临时文件命名。 */
function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** 后端加密音频落库为 .mp3.enc（明文为 .mp3）；按 URL 后缀判定单段是否密文，而非整条消息一刀切。 */
function isCiphertextUrl(url: string): boolean {
  return /\.enc(\?|#|$)/i.test(url);
}

/** 本次已加载消息写下的临时明文 mp3（切走 / stop 时回收，避免明文长期留盘）。 */
let liveTempFiles: string[] = [];
let playbackRequest = 0;

const alignmentByKey = new Map<string, TtsAlignmentManifest>();
const alignmentByUrl = new Map<string, TtsAlignmentManifest>();

let staleCleanupDone = false;

/** 冷启动清扫异常闪退残留的本地解密临时 mp3，防止加密对话明文音频留盘。 */
export async function cleanupStaleTempAudioFiles(): Promise<void> {
  if (staleCleanupDone) return;
  staleCleanupDone = true;
  try {
    const fs = ReactNativeBlobUtil?.fs;
    if (!fs || typeof fs.ls !== 'function') return;
    const cacheDir = fs.dirs.CacheDir;
    const files = await fs.ls(cacheDir);
    for (const name of files) {
      if (name.startsWith('flops-tts-') && name.endsWith('.mp3')) {
        try {
          await fs.unlink(`${cacheDir}/${name}`);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

async function loadMobileAlignment(
  key: string,
  audio: TtsAudioMeta | undefined,
  convId: string | undefined,
): Promise<TtsAlignmentManifest | null> {
  const url = typeof audio?.alignment_url === 'string' ? audio.alignment_url.trim() : '';
  if (!url) return null;
  const cached = alignmentByUrl.get(url);
  if (cached) {
    alignmentByKey.set(key, cached);
    return cached;
  }
  try {
    const res = await ReactNativeBlobUtil.fetch('GET', url);
    const b64 = res.base64();
    res.flush?.();
    let bytes = base64ToBytes(b64);
    const encrypted = Boolean(audio?.encrypted) || isCiphertextUrl(url);
    if (encrypted) {
      const kConv = convId ? getCachedKConv(convId) : null;
      if (!kConv) return null;
      bytes = aesGcmDecrypt(bytes, kConv);
    }
    const text = new TextDecoder().decode(bytes);
    const manifest = JSON.parse(text) as TtsAlignmentManifest;
    if (!manifest || !Array.isArray(manifest.units)) return null;
    alignmentByUrl.set(url, manifest);
    alignmentByKey.set(key, manifest);
    return manifest;
  } catch {
    return null;
  }
}

/** 查当前播放进度对应的原文段落序号（无对齐映射的旧缓存恒返回 null，不编造）。 */
export function resolveActiveTtsParaIdx(
  snap: PlaybackSnapshot,
  key: string,
  blockIdx: number,
): number | null {
  if (snap.key !== key || (snap.state !== 'playing' && snap.state !== 'paused')) return null;
  const manifest = alignmentByKey.get(key);
  if (!manifest || !Array.isArray(manifest.units) || manifest.units.length === 0) return null;
  const tMs = Math.max(0, Math.round((snap.position || 0) * 1000));
  const seg = snap.index || 0;
  let lastMatch: number | null = null;
  for (const u of manifest.units) {
    if (u.seg !== seg) continue;
    if (tMs >= u.start_ms && tMs <= u.end_ms) {
      return u.block_idx === blockIdx ? u.para_idx : null;
    }
    if (tMs > u.end_ms && tMs - u.end_ms <= 220 && u.block_idx === blockIdx) {
      lastMatch = u.para_idx;
    }
  }
  return lastMatch;
}

function canPlay(): boolean {
  return getBroadcastMode() || AppState.currentState !== 'background';
}

async function deleteFiles(paths: string[]): Promise<void> {
  for (const p of paths) {
    try { await ReactNativeBlobUtil.fs.unlink(p); } catch { /* 已不在则忽略 */ }
  }
}

/**
 * 把一条消息的 segments 解析成可直接交给原生播放器的 URL 列表 —— 唯一的处理路径：
 *  - 明文 mp3（.mp3）：原样返回 https URL，原生直接 GET（后台流式、不落盘）。
 *  - 密文（.mp3.enc）：内存下载密文 → getCachedKConv 取 K_conv → srp.aesGcmDecrypt（原生
 *    FlopsCrypto，forge 兜底，layout nonce||ct||tag 与后端 _encrypt_blob 一致）→ 写临时明文
 *    mp3 → 返回 file://。与 Web/Desktop MessageAudioButton 同语义。
 * 逐段判定，故"首段密文、后续明文"这类混合也能正确处理。返回同时给出本次写下的临时文件，供回收。
 */
async function resolveSegments(
  segments: string[],
  convId: string | undefined,
  tempFiles: string[],
  request: number,
): Promise<string[]> {
  const needsKey = segments.some(isCiphertextUrl);
  const kConv = needsKey ? (convId ? getCachedKConv(convId) : null) : null;
  if (needsKey && !kConv) throw new Error('no_kconv'); // 加密对话未解锁 / 密钥未缓存
  const cacheDir = ReactNativeBlobUtil.fs.dirs.CacheDir;
  const urls: string[] = [];
  for (const url of segments) {
    if (request !== playbackRequest || !canPlay()) break;
    if (!isCiphertextUrl(url)) {
      urls.push(url); // 明文：直接播
      continue;
    }
    const path = `${cacheDir}/flops-tts-${request}-${shortHash(url)}.mp3`;
    const res = await ReactNativeBlobUtil.fetch('GET', url); // 内存下载密文
    const encB64 = res.base64();
    res.flush?.();
    if (request !== playbackRequest || !canPlay()) break;
    tempFiles.push(path);
    const mp3Bytes = aesGcmDecrypt(base64ToBytes(encB64), kConv as Uint8Array); // Uint8Array 明文 mp3
    await ReactNativeBlobUtil.fs.writeFile(path, bytesToBase64(mp3Bytes), 'base64');
    urls.push(`file://${path}`);
  }
  return urls;
}

// MARK: - 命令（对外 API）

/** 从头播放一条消息的 segments。加密/非加密共用同一路径（resolveSegments 按段判定）。 */
export async function playSegments(segments: string[], meta: PlaybackMeta): Promise<void> {
  if (!Native || !segments?.length || !canPlay()) return;
  const request = ++playbackRequest;
  // 播放前把当前混音方式（duck/mix）兜底重发原生，确保回放走的是用户选择的 category 选项。
  ensureTtsMixingModeApplied();
  // 乐观置 loading，避免点击到首个原生事件之间按钮无反馈（加密段下载解密期间也是 loading）
  setSnapshot({ ...IDLE, key: meta.key, state: 'loading' });
  const newTemp: string[] = [];
  try {
    const urls = await resolveSegments(segments, meta.convId, newTemp, request);
    // 停止、退后台或新播放请求都会作废尚未提交给原生的音频。
    if (request !== playbackRequest || !canPlay()) {
      await deleteFiles(newTemp);
      return;
    }
    // 在提交原生命令前转交临时文件的所有权，stopPlayback 才能等原生停完再删除。
    const previousFiles = liveTempFiles;
    liveTempFiles = newTemp;
    try {
      await Native.loadAndPlay(urls, {
        key: meta.key,
        title: meta.title,
        subtitle: meta.subtitle,
      });
    } catch (error) {
      if (liveTempFiles === newTemp) liveTempFiles = previousFiles;
      else await deleteFiles(previousFiles);
      throw error;
    }
    await deleteFiles(previousFiles);
  } catch {
    await deleteFiles(newTemp); // 失败：回收本次半成品，不留明文
    if (request === playbackRequest && canPlay()) setSnapshot({ ...IDLE, key: meta.key, state: 'error' });
  }
}

export async function pausePlayback(): Promise<void> {
  if (!Native) return;
  try { await Native.pause(); } catch { /* noop */ }
}

export async function resumePlayback(): Promise<void> {
  if (!Native) return;
  if (!canPlay()) return;
  try { await Native.play(); } catch { /* noop */ }
}

export async function stopPlayback(): Promise<void> {
  if (!Native) return;
  playbackRequest += 1;
  const toDelete = liveTempFiles;
  liveTempFiles = [];
  setSnapshot(IDLE);
  try { await Native.stop(); } catch { /* noop */ }
  // 原生停止后回收已经交给播放器的临时文件。
  await deleteFiles(toDelete);
}

/**
 * 播放/暂停切换（面向"点某条消息的播放按钮"）：
 *  - 若正在播这条 → 暂停
 *  - 若这条已暂停 → 继续
 *  - 否则（在播别的 / 空闲）→ 从头播这条
 */
export async function togglePlayback(
  segments: string[],
  meta: PlaybackMeta,
  audio?: TtsAudioMeta,
): Promise<void> {
  if (!Native) return;
  const isThis = snapshot.key === meta.key;
  if (isThis && snapshot.state === 'playing') {
    return pausePlayback();
  }
  if (isThis && snapshot.state === 'paused') {
    return resumePlayback();
  }
  if (audio?.alignment_url) {
    void loadMobileAlignment(meta.key, audio, meta.convId);
  }
  return playSegments(segments, meta);
}

/**
 * 历史 AI 回复常驻播放入口：
 * - 有缓存 segments → 直接播 / 暂停 / 继续，并按需拉取对齐映射；
 * - 无缓存 → 走 /api/tts/messages/synthesize 按需合成并回调 onAudioCached 复用。
 */
export async function synthesizeAndTogglePlayback(params: {
  session: Session | null;
  convId: string;
  msgId?: string;
  runId?: string;
  existingAudio?: TtsAudioMeta;
  meta: PlaybackMeta;
  onAudioCached?: (audio: TtsAudioMeta) => void;
}): Promise<void> {
  if (!Native) return;
  const { session, convId, msgId, runId, existingAudio, meta, onAudioCached } = params;
  const existingSegs = existingAudio?.segments;
  if (Array.isArray(existingSegs) && existingSegs.length > 0) {
    return togglePlayback(existingSegs, meta, existingAudio);
  }
  if (!session || !convId || (!msgId && !runId)) return;
  if (snapshot.key === meta.key && snapshot.state === 'loading') {
    return stopPlayback();
  }
  const request = ++playbackRequest;
  setSnapshot({ ...IDLE, key: meta.key, state: 'loading' });
  try {
    void cleanupStaleTempAudioFiles();
    const { synthesizeMessageAudioApi } = require('../api') as typeof import('../api');
    const res = await synthesizeMessageAudioApi(session, { conversationId: convId, msgId, runId });
    if (request !== playbackRequest || !canPlay()) return;
    const audio = res?.audio;
    const segs = audio?.segments;
    if (!audio || !Array.isArray(segs) || segs.length === 0) {
      setSnapshot({ ...IDLE, key: meta.key, state: 'error' });
      return;
    }
    if (res.alignment && audio.alignment_url) {
      alignmentByUrl.set(audio.alignment_url, res.alignment);
      alignmentByKey.set(meta.key, res.alignment);
    } else if (res.alignment_ciphertext_b64 && audio.alignment_url) {
      const kConv = getCachedKConv(convId);
      if (kConv) {
        try {
          const dec = aesGcmDecrypt(base64ToBytes(res.alignment_ciphertext_b64), kConv);
          const parsed = JSON.parse(new TextDecoder().decode(dec)) as TtsAlignmentManifest;
          if (parsed && Array.isArray(parsed.units)) {
            alignmentByUrl.set(audio.alignment_url, parsed);
            alignmentByKey.set(meta.key, parsed);
          }
        } catch {
          /* ignore */
        }
      }
    }
    onAudioCached?.(audio);
    await playSegments(segs, meta);
  } catch {
    if (request === playbackRequest && canPlay()) {
      setSnapshot({ ...IDLE, key: meta.key, state: 'error' });
    }
  }
}

// MARK: - React 订阅

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): PlaybackSnapshot {
  return snapshot;
}

/** 订阅全局播放快照（会随原生事件刷新）。 */
export function useTtsPlayback(): PlaybackSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 便捷：某条消息（key）是否正处于"播放中"。 */
export function isMessagePlaying(snap: PlaybackSnapshot, key: string): boolean {
  return snap.key === key && snap.state === 'playing';
}

/** 便捷：某条消息（key）是否是当前活跃条目（播放中或暂停中）。 */
export function isMessageActive(snap: PlaybackSnapshot, key: string): boolean {
  return snap.key === key && (snap.state === 'playing' || snap.state === 'paused' || snap.state === 'loading');
}
