import {
  DEFAULT_TTS_SPEAKER,
  TTS_SPEAKER_PREF_KEY,
  VOICE_A_SPEAKER_ID,
  VOICE_B_SPEAKER_ID,
  buildTtsPreviewUrl,
  fetchTtsVoicesState,
  normalizeSelectedSpeaker,
  normalizeTtsVoicesState,
  ttsPreviewKeyFor,
} from '../src/audio/ttsVoice';

describe('ttsVoice', () => {
  it('only exposes Voice A and Voice B and falls back empty or legacy speakers to Voice A', () => {
    expect(VOICE_A_SPEAKER_ID).toBe('zh_female_cancan_uranus_bigtts');
    expect(VOICE_B_SPEAKER_ID).toBe('zh_male_m191_uranus_bigtts');
    expect(DEFAULT_TTS_SPEAKER).toBe(VOICE_A_SPEAKER_ID);

    const state = normalizeTtsVoicesState({
      configured: true,
      default_speaker: VOICE_A_SPEAKER_ID,
      selected_speaker: VOICE_B_SPEAKER_ID,
      voices: [
        { id: VOICE_A_SPEAKER_ID, name: '音色 A', is_default: true },
        { id: VOICE_B_SPEAKER_ID, name: '音色 B', is_default: false },
        { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0' },
      ],
    });
    expect(state.configured).toBe(true);
    expect(state.selectedSpeaker).toBe(VOICE_B_SPEAKER_ID);
    expect(state.effectiveSpeaker).toBe(VOICE_B_SPEAKER_ID);
    expect(state.voices.map((v) => [v.id, v.name])).toEqual([
      [VOICE_A_SPEAKER_ID, '音色 A'],
      [VOICE_B_SPEAKER_ID, '音色 B'],
    ]);
    expect(normalizeSelectedSpeaker('bogus_voice')).toBe('');
    expect(normalizeSelectedSpeaker('default')).toBe('');
    expect(normalizeSelectedSpeaker('zh_female_vv_uranus_bigtts')).toBe('');
    expect(normalizeSelectedSpeaker('zh_female_wanwanxiaohe_moon_bigtts')).toBe('');
  });

  it('fetches /api/tts/voices with bearer token and falls back cleanly on 404 or legacy prefs', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    const okFetch = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization });
      return {
        ok: true,
        json: async () => ({
          configured: true,
          default_speaker: VOICE_A_SPEAKER_ID,
          selected_speaker: VOICE_B_SPEAKER_ID,
          voices: [
            { id: VOICE_A_SPEAKER_ID, name: '音色 A', is_default: true },
            { id: VOICE_B_SPEAKER_ID, name: '音色 B', is_default: false },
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
    expect(loaded.effectiveSpeaker).toBe(VOICE_B_SPEAKER_ID);

    const failFetch = (async () => ({ ok: false, status: 404 }) as unknown as Response) as unknown as typeof fetch;
    const fallbackB = await fetchTtsVoicesState(
      { server_base_url: 'https://flops.example.com/', access_token: 'mob-tok' },
      { [TTS_SPEAKER_PREF_KEY]: VOICE_B_SPEAKER_ID },
      failFetch,
    );
    expect(fallbackB.selectedSpeaker).toBe(VOICE_B_SPEAKER_ID);
    expect(fallbackB.effectiveSpeaker).toBe(VOICE_B_SPEAKER_ID);

    const fallbackLegacy = await fetchTtsVoicesState(
      { server_base_url: 'https://flops.example.com/', access_token: 'mob-tok' },
      { [TTS_SPEAKER_PREF_KEY]: 'zh_female_vv_uranus_bigtts' },
      failFetch,
    );
    expect(fallbackLegacy.selectedSpeaker).toBe('');
    expect(fallbackLegacy.effectiveSpeaker).toBe(VOICE_A_SPEAKER_ID);

    const emptyPref = normalizeTtsVoicesState({
      configured: true,
      default_speaker: 'zh_female_vv_uranus_bigtts',
      selected_speaker: null,
      voices: [{ id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0' }],
    });
    expect(emptyPref.defaultSpeaker).toBe(VOICE_A_SPEAKER_ID);
    expect(emptyPref.selectedSpeaker).toBe('');
    expect(emptyPref.effectiveSpeaker).toBe(VOICE_A_SPEAKER_ID);
  });

  it('Mobile TtsSettingsScreen renders Voice A and Voice B with direct streaming preview', () => {
    const fs = require('fs');
    const path = require('path');
    const screenSrc = fs.readFileSync(
      path.join(__dirname, '../src/screens/TtsSettingsScreen.tsx'),
      'utf8',
    );
    expect(screenSrc).toContain('voiceState.effectiveSpeaker === voice.id');
    expect(screenSrc).toContain('buildTtsPreviewUrl');
    expect(screenSrc).toContain('playSegments');
    expect(screenSrc).toContain('stopPlayback');
    expect(screenSrc).toContain('试听');
    expect(screenSrc).not.toMatch(/跟随服务端默认|服务端默认/);

    const url = buildTtsPreviewUrl(
      { server_base_url: 'https://flops.xenotech.studio/', access_token: 'mob-tok' },
      VOICE_B_SPEAKER_ID,
      12345,
    );
    expect(url).toBe(
      `https://flops.xenotech.studio/api/tts/preview.mp3?speaker=${VOICE_B_SPEAKER_ID}&access_token=mob-tok&_t=12345`,
    );
    expect(ttsPreviewKeyFor(VOICE_A_SPEAKER_ID)).toBe(`tts-voice-preview:${VOICE_A_SPEAKER_ID}`);
    expect(() =>
      buildTtsPreviewUrl(
        { server_base_url: 'https://flops.xenotech.studio/', access_token: 'mob-tok' },
        'zh_female_vv_uranus_bigtts',
      ),
    ).toThrow();
  });
});
