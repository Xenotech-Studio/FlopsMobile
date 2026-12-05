import {
  DEFAULT_TTS_SPEAKER,
  TTS_SPEAKER_PREF_KEY,
  fetchTtsVoicesState,
  normalizeSelectedSpeaker,
  normalizeTtsVoicesState,
} from '../src/audio/ttsVoice';

describe('ttsVoice', () => {
  it('normalizes voice payload and rejects unknown speakers', () => {
    const state = normalizeTtsVoicesState({
      configured: false,
      default_speaker: DEFAULT_TTS_SPEAKER,
      selected_speaker: 'zh_male_wennuanahu_moon_bigtts',
      voices: [
        { id: DEFAULT_TTS_SPEAKER, name: '弯弯小何', gender: 'female', is_default: true },
        { id: 'zh_male_wennuanahu_moon_bigtts', name: '温暖阿虎', gender: 'male' },
      ],
    });
    expect(state.configured).toBe(false);
    expect(state.selectedSpeaker).toBe('zh_male_wennuanahu_moon_bigtts');
    expect(state.effectiveSpeaker).toBe('zh_male_wennuanahu_moon_bigtts');
    expect(normalizeSelectedSpeaker('bogus_voice', state.voices)).toBe('');
    expect(normalizeSelectedSpeaker('default', state.voices)).toBe('');
  });

  it('fetches /api/tts/voices with bearer token and falls back cleanly on 404', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const okFetch = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization });
      return {
        ok: true,
        json: async () => ({
          configured: true,
          default_speaker: DEFAULT_TTS_SPEAKER,
          selected_speaker: 'zh_female_cancan_mars_bigtts',
          voices: [
            { id: DEFAULT_TTS_SPEAKER, name: '弯弯小何', gender: 'female' },
            { id: 'zh_female_cancan_mars_bigtts', name: '灿灿', gender: 'female' },
          ],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const loaded = await fetchTtsVoicesState(
      { server_base_url: 'https://flops.example.com/', access_token: 'mob-tok' },
      undefined,
      okFetch,
    );
    expect(calls).toEqual([
      { url: 'https://flops.example.com/api/tts/voices', auth: 'Bearer mob-tok' },
    ]);
    expect(loaded.effectiveSpeaker).toBe('zh_female_cancan_mars_bigtts');

    const failFetch = (async () => ({ ok: false, status: 404 }) as unknown as Response) as unknown as typeof fetch;
    const fallback = await fetchTtsVoicesState(
      { server_base_url: 'https://flops.example.com/', access_token: 'mob-tok' },
      { [TTS_SPEAKER_PREF_KEY]: 'zh_male_yangguangqingnian_moon_bigtts' },
      failFetch,
    );
    expect(fallback.selectedSpeaker).toBe('zh_male_yangguangqingnian_moon_bigtts');
    expect(fallback.effectiveSpeaker).toBe('zh_male_yangguangqingnian_moon_bigtts');

    const emptyPref = normalizeTtsVoicesState({
      configured: true,
      default_speaker: 'zh_female_vv_uranus_bigtts',
      selected_speaker: null,
      voices: [
        { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0', gender: 'female', is_default: true },
        { id: 'zh_male_m191_uranus_bigtts', name: '云舟 2.0', gender: 'male' },
      ],
    });
    expect(emptyPref.selectedSpeaker).toBe('');
    expect(emptyPref.effectiveSpeaker).toBe('zh_female_vv_uranus_bigtts');
  });

  it('Mobile TtsSettingsScreen lists default voice as an ordinary option without server-default label', () => {
    const fs = require('fs');
    const path = require('path');
    const screenSrc = fs.readFileSync(
      path.join(__dirname, '../src/screens/TtsSettingsScreen.tsx'),
      'utf8',
    );
    expect(screenSrc).toContain('voiceState.effectiveSpeaker === voice.id');
    expect(screenSrc).not.toMatch(/跟随服务端默认|服务端默认/);
  });
});
