/**
 * Mobile 端朗读音色目录与账号级偏好（layout-preferences.tts_speaker）工具。
 *
 * 全端仅开放两个固定音色选项：
 * - 音色 A：`zh_female_cancan_uranus_bigtts`（知性灿灿 2.0，默认回退）
 * - 音色 B：`zh_male_m191_uranus_bigtts`（云舟 2.0）
 *
 * 空偏好与任意历史/未知音色一律确定回退至音色 A，保证界面展示与实际合成一致。
 */
import type { Session } from '../api';

export const TTS_SPEECH_RATE_PREF_KEY = 'tts_speech_rate';
export const TTS_SPEECH_RATE_MIN = -50;
export const TTS_SPEECH_RATE_MAX = 100;

export function normalizeTtsSpeechRate(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= TTS_SPEECH_RATE_MIN && value <= TTS_SPEECH_RATE_MAX ? value : null;
}

export const TTS_SPEAKER_PREF_KEY = 'tts_speaker';
export const VOICE_A_SPEAKER_ID = 'zh_female_cancan_uranus_bigtts';
export const VOICE_B_SPEAKER_ID = 'zh_male_m191_uranus_bigtts';
export const DEFAULT_TTS_SPEAKER = VOICE_A_SPEAKER_ID;
export const TTS_PREVIEW_KEY_PREFIX = 'tts-voice-preview:';

export function ttsPreviewKeyFor(speakerId: string, speechRate: number | null = null): string {
  return `${TTS_PREVIEW_KEY_PREFIX}${speakerId}${speechRate == null ? '' : `:${speechRate}`}`;
}

export function buildTtsPreviewUrl(
  session: Pick<Session, 'server_base_url' | 'access_token'>,
  speakerId: string,
  cacheBust: number = Date.now(),
  speechRate: number | null = null,
): string {
  const validSpeaker = normalizeSelectedSpeaker(speakerId);
  if (!validSpeaker) {
    throw new Error('仅支持试听音色 A 或音色 B');
  }
  const base = String(session.server_base_url || '').trim().replace(/\/+$/, '');
  const token = String(session.access_token || '').trim();
  if (!base || !token) {
    throw new Error('未登录或缺少服务地址');
  }
  return (
    `${base}/api/tts/preview.mp3` +
    `?speaker=${encodeURIComponent(validSpeaker)}` +
    `&access_token=${encodeURIComponent(token)}` +
    `&_t=${encodeURIComponent(String(cacheBust))}` +
    (speechRate == null ? '' : `&speech_rate=${encodeURIComponent(String(speechRate))}`)
  );
}

export type TtsVoiceOption = {
  id: string;
  name: string;
  gender: 'female' | 'male' | 'other';
  language: string;
  style: string;
  description: string;
  isDefault: boolean;
};

export type TtsVoicesState = {
  configured: boolean | null;
  resourceId: string;
  defaultSpeaker: string;
  selectedSpeaker: string;
  effectiveSpeaker: string;
  speechRate: number | null;
  voices: TtsVoiceOption[];
};

export const FALLBACK_TTS_VOICES: ReadonlyArray<TtsVoiceOption> = [
  {
    id: VOICE_A_SPEAKER_ID,
    name: '音色 A',
    gender: 'female',
    language: 'zh/en',
    style: '',
    description: '',
    isDefault: true,
  },
  {
    id: VOICE_B_SPEAKER_ID,
    name: '音色 B',
    gender: 'male',
    language: 'zh/en',
    style: '',
    description: '',
    isDefault: false,
  },
];

const VALID_SPEAKER_IDS = new Set<string>([VOICE_A_SPEAKER_ID, VOICE_B_SPEAKER_ID]);

export function normalizeVoiceList(rawVoices: unknown): TtsVoiceOption[] {
  const byId = new Map<string, Record<string, unknown>>();
  if (Array.isArray(rawVoices)) {
    for (const item of rawVoices) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = String(rec.id || '').trim();
      if (VALID_SPEAKER_IDS.has(id) && !byId.has(id)) {
        byId.set(id, rec);
      }
    }
  }
  return FALLBACK_TTS_VOICES.map((canonical) => {
    const serverItem = byId.get(canonical.id);
    const serverName =
      serverItem && typeof serverItem.name === 'string' && serverItem.name.trim()
        ? serverItem.name.trim()
        : canonical.name;
    return {
      ...canonical,
      name: serverName,
      isDefault: canonical.id === DEFAULT_TTS_SPEAKER,
    };
  });
}

export function normalizeSelectedSpeaker(raw: unknown): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate || candidate.toLowerCase() === 'default') return '';
  return VALID_SPEAKER_IDS.has(candidate) ? candidate : '';
}

export function normalizeTtsVoicesState(payload: unknown): TtsVoicesState {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const voices = normalizeVoiceList(data.voices);
  const defaultSpeaker = DEFAULT_TTS_SPEAKER;
  const selectedSpeaker = normalizeSelectedSpeaker(data.selected_speaker);
  return {
    configured: typeof data.configured === 'boolean' ? data.configured : null,
    resourceId: String(data.resource_id || 'seed-tts-2.0'),
    defaultSpeaker,
    selectedSpeaker,
    effectiveSpeaker: selectedSpeaker || defaultSpeaker,
    speechRate: normalizeTtsSpeechRate(data.effective_speech_rate),
    voices,
  };
}

export async function fetchTtsVoicesState(
  session: Pick<Session, 'server_base_url' | 'access_token'>,
  fallbackPrefs?: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<TtsVoicesState> {
  const base = String(session.server_base_url || '').trim().replace(/\/+$/, '');
  const token = String(session.access_token || '').trim();
  if (base && token) {
    try {
      const res = await fetchImpl(`${base}/api/tts/voices`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });
      if (res.ok) {
        const payload = await res.json();
        return normalizeTtsVoicesState(payload);
      }
    } catch {
      /* 回退到 layout-preferences + 固定 A/B 目录 */
    }
  }

  let selectedFromPrefs: unknown = fallbackPrefs?.[TTS_SPEAKER_PREF_KEY];
  if (selectedFromPrefs === undefined && base && token) {
    try {
      const prefRes = await fetchImpl(`${base}/api/user/layout-preferences`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });
      if (prefRes.ok) {
        const prefs = (await prefRes.json()) as Record<string, unknown>;
        selectedFromPrefs = prefs?.[TTS_SPEAKER_PREF_KEY];
      }
    } catch {
      /* 保持默认音色 A */
    }
  }

  return normalizeTtsVoicesState({
    default_speaker: DEFAULT_TTS_SPEAKER,
    selected_speaker: selectedFromPrefs,
    voices: FALLBACK_TTS_VOICES,
  });
}
