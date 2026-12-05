/**
 * Mobile 端火山引擎豆包朗读音色目录与账号级偏好（layout-preferences.tts_speaker）工具。
 *
 * 与 Web / Desktop 共用服务端 `GET /api/tts/voices` 与账号偏好键 `tts_speaker`；
 * 旧版服务端未提供 `/api/tts/voices` 时自动回退到内置豆包 1.0 官方目录与 `layout-preferences`。
 */
import type { Session } from '../api';

export const TTS_SPEAKER_PREF_KEY = 'tts_speaker';
export const DEFAULT_TTS_SPEAKER = 'zh_female_wanwanxiaohe_moon_bigtts';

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
  voices: TtsVoiceOption[];
};

export const FALLBACK_TTS_VOICES: ReadonlyArray<TtsVoiceOption> = [
  {
    id: 'zh_female_wanwanxiaohe_moon_bigtts',
    name: '弯弯小何',
    gender: 'female',
    language: 'zh',
    style: '台湾腔 · 温柔自然',
    description: '自然亲切，带轻微台湾腔',
    isDefault: true,
  },
  {
    id: 'zh_female_shuangkuaisisi_moon_bigtts',
    name: '爽快思思',
    gender: 'female',
    language: 'zh/en',
    style: '中英双语 · 爽朗自然',
    description: '明快干脆，适合日常问答与双语朗读',
    isDefault: false,
  },
  {
    id: 'zh_female_cancan_mars_bigtts',
    name: '灿灿',
    gender: 'female',
    language: 'zh/en',
    style: '中英双语 · 清晰通用',
    description: '清晰平稳，适合长文本与信息播报',
    isDefault: false,
  },
  {
    id: 'zh_female_tianmeixiaoyuan_moon_bigtts',
    name: '甜美小源',
    gender: 'female',
    language: 'zh',
    style: '清甜亲切',
    description: '语调柔和甜美，适合轻松对话',
    isDefault: false,
  },
  {
    id: 'zh_female_linjianvhai_moon_bigtts',
    name: '邻家女孩',
    gender: 'female',
    language: 'zh',
    style: '温和随和',
    description: '亲和自然，接近日常交谈语气',
    isDefault: false,
  },
  {
    id: 'zh_female_gaolengyujie_moon_bigtts',
    name: '高冷御姐',
    gender: 'female',
    language: 'zh',
    style: '沉稳干练',
    description: '声线克制清晰，偏成熟知性',
    isDefault: false,
  },
  {
    id: 'zh_female_qingxinnvsheng_mars_bigtts',
    name: '清新女声',
    gender: 'female',
    language: 'zh',
    style: '轻快清新',
    description: '干净轻盈，语速听感利落',
    isDefault: false,
  },
  {
    id: 'zh_male_wennuanahu_moon_bigtts',
    name: '温暖阿虎',
    gender: 'male',
    language: 'zh/en',
    style: '中英双语 · 温和沉稳',
    description: '厚实温和，适合长段讲解与陪伴朗读',
    isDefault: false,
  },
  {
    id: 'zh_male_yangguangqingnian_moon_bigtts',
    name: '阳光青年',
    gender: 'male',
    language: 'zh',
    style: '明亮自然',
    description: '年轻有朝气，吐字清晰',
    isDefault: false,
  },
  {
    id: 'zh_male_shaonianzixin_moon_bigtts',
    name: '少年梓辛',
    gender: 'male',
    language: 'zh',
    style: '清澈年轻',
    description: '轻快干净的少年声线',
    isDefault: false,
  },
  {
    id: 'zh_male_aojiaobazong_moon_bigtts',
    name: '傲娇霸总',
    gender: 'male',
    language: 'zh',
    style: '低沉磁性',
    description: '低沉果断，语气带角色辨识度',
    isDefault: false,
  },
  {
    id: 'zh_male_jingqiangkanye_moon_bigtts',
    name: '京腔侃爷',
    gender: 'male',
    language: 'zh',
    style: '北京腔 · 轻松健谈',
    description: '带京味儿口语感，闲聊更生动',
    isDefault: false,
  },
];

export function normalizeVoiceList(
  rawVoices: unknown,
  defaultSpeaker: string = DEFAULT_TTS_SPEAKER,
): TtsVoiceOption[] {
  const source = Array.isArray(rawVoices) && rawVoices.length > 0 ? rawVoices : FALLBACK_TTS_VOICES;
  const seen = new Set<string>();
  const out: TtsVoiceOption[] = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const gender = rec.gender === 'female' || rec.gender === 'male' ? rec.gender : 'other';
    out.push({
      id,
      name: String(rec.name || id),
      gender,
      language: String(rec.language || 'zh'),
      style: String(rec.style || ''),
      description: String(rec.description || ''),
      isDefault: Boolean(rec.is_default || rec.isDefault || id === defaultSpeaker),
    });
  }
  const cleanDefault = String(defaultSpeaker || '').trim();
  if (cleanDefault && !seen.has(cleanDefault)) {
    out.unshift({
      id: cleanDefault,
      name: cleanDefault,
      gender: 'other',
      language: 'zh',
      style: '',
      description: '',
      isDefault: true,
    });
  }
  return out;
}

export function normalizeSelectedSpeaker(
  raw: unknown,
  voices: ReadonlyArray<TtsVoiceOption>,
): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate || candidate.toLowerCase() === 'default') return '';
  const valid = new Set(voices.map((v) => v.id));
  return valid.has(candidate) ? candidate : '';
}

export function normalizeTtsVoicesState(payload: unknown): TtsVoicesState {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const defaultSpeaker =
    String(data.default_speaker || DEFAULT_TTS_SPEAKER).trim() || DEFAULT_TTS_SPEAKER;
  const voices = normalizeVoiceList(data.voices, defaultSpeaker);
  const selectedSpeaker = normalizeSelectedSpeaker(data.selected_speaker, voices);
  return {
    configured: typeof data.configured === 'boolean' ? data.configured : null,
    resourceId: String(data.resource_id || 'volc.service_type.10029'),
    defaultSpeaker,
    selectedSpeaker,
    effectiveSpeaker: selectedSpeaker || defaultSpeaker,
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
      /* 回退到 layout-preferences + 内置目录 */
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
      /* 保持默认 */
    }
  }

  return normalizeTtsVoicesState({
    default_speaker: DEFAULT_TTS_SPEAKER,
    selected_speaker: selectedFromPrefs,
    voices: FALLBACK_TTS_VOICES,
  });
}
