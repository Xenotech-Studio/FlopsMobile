import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  PanResponder,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useSession } from '../context/SessionContext';
import { getLayoutPreferences, setLayoutPreferences } from '../api';
import { IOSStyleSwitch } from '../components/IOSStyleSwitch';
import {
  hydrateLocalTtsPrefs,
  setTtsDeviceEnabled,
  useBroadcastMode,
  useTtsDeviceEnabled,
} from '../audio/ttsRealtime';
import {
  TTS_MIXING_MODE_PREF_KEY,
  DEFAULT_TTS_MIXING_MODE,
  normalizeTtsMixingMode,
  applyTtsMixingMode,
  type TtsMixingMode,
} from '../audio/ttsMixingMode';
import {
  TTS_SPEAKER_PREF_KEY,
  TTS_SPEECH_RATE_PREF_KEY,
  TTS_SPEECH_RATE_MIN,
  TTS_SPEECH_RATE_MAX,
  DEFAULT_TTS_SPEAKER,
  FALLBACK_TTS_VOICES,
  TTS_PREVIEW_KEY_PREFIX,
  buildTtsPreviewUrl,
  fetchTtsVoicesState,
  normalizeTtsVoicesState,
  ttsPreviewKeyFor,
  type TtsVoicesState,
} from '../audio/ttsVoice';
import {
  isTtsPlaybackSupported,
  playSegments,
  stopPlayback,
  useTtsPlayback,
} from '../audio/ttsPlayer';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';

const EDGE_WIDTH = 24;
const SWIPE_THRESHOLD = 60;

const MIXING_OPTIONS: ReadonlyArray<readonly [TtsMixingMode, string, string]> = [
  ['duck', '降低音量', '朗读时压低其它 App 的声音（如音乐、播客），读完自动恢复。最常用。'],
  ['mix', '直接混音', '与其它 App 的声音直接叠加，不改动它们的音量。'],
];

function createTtsSettingsStyles(c: AppColors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: c.backgroundSecondary },
    rightEdgeGesture: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      width: EDGE_WIDTH,
      zIndex: 10,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-start',
      paddingHorizontal: 8,
      paddingBottom: 10,
      borderBottomWidth: c.headerBarBottomBorderWidth,
      borderBottomColor: c.headerBarBottomBorderColor,
      backgroundColor: c.headerBarBackground,
    },
    headerTitle: { fontSize: 20, fontWeight: '700', color: c.textHeader, marginLeft: 2 },
    backBtn: { padding: 8, width: 44 },
    scroll: { flex: 1 },
    scrollContent: { padding: 16, paddingBottom: 32 },
    card: {
      backgroundColor: c.surface,
      borderRadius: 12,
      padding: 16,
      marginBottom: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderMuted,
    },
    sectionTitle: { fontSize: 13, fontWeight: '600', color: c.textMuted, marginBottom: 8 },
    cardTitle: { fontSize: 16, fontWeight: '700', color: c.textHeader, marginBottom: 8 },
    cardDesc: { fontSize: 14, color: c.textMuted, lineHeight: 20, marginBottom: 12 },
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    switchLabel: { flex: 1, fontSize: 15, fontWeight: '600', color: c.textPrimary },
    broadcastHint: {
      marginTop: 10,
      fontSize: 13,
      color: c.primary,
      lineHeight: 18,
    },
    radioGroup: { gap: 14 },
    radioRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    radioOuter: {
      width: 20,
      height: 20,
      borderRadius: 10,
      borderWidth: 2,
      borderColor: c.borderD4,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
    },
    radioOuterOn: { borderColor: c.primary },
    radioInner: { width: 10, height: 10, borderRadius: 5, backgroundColor: c.primary },
    radioTextWrap: { flex: 1 },
    radioLabel: { fontSize: 15, color: c.textPrimary },
    radioSub: { fontSize: 13, color: c.textMuted, lineHeight: 18, marginTop: 3 },
    speechRateControl: { marginBottom: 16 },
    rateSave: { alignSelf: 'flex-start' },
    speechRateHitArea: { height: 44, justifyContent: 'center', paddingHorizontal: 8 },
    speechRateTrack: { height: 4, borderRadius: 2, backgroundColor: c.borderD4 },
    speechRateThumb: {
      position: 'absolute', top: -6, marginLeft: -8, width: 16, height: 16,
      borderRadius: 8, backgroundColor: c.primary,
    },
    voiceOptionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    voiceSelectArea: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 4,
    },
    previewBtn: {
      paddingHorizontal: 12,
      minHeight: 44,
      paddingVertical: 6,
      justifyContent: 'center',
      borderRadius: 8,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderD4,
      backgroundColor: c.backgroundSecondary,
      minWidth: 64,
      alignItems: 'center',
    },
    previewBtnActive: {
      borderColor: c.primary,
    },
    previewBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: c.textPrimary,
    },
    previewBtnTextActive: {
      color: c.primary,
    },
  });
}

export function TtsSettingsScreen() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createTtsSettingsStyles(colors), [colors]);
  const { session } = useSession();
  const { width: screenWidth } = useWindowDimensions();
  const gestureStartX = React.useRef(0);

  const [mixingMode, setMixingMode] = useState<TtsMixingMode>(DEFAULT_TTS_MIXING_MODE);
  const deviceTtsEnabled = useTtsDeviceEnabled();
  const broadcastMode = useBroadcastMode();

  useEffect(() => {
    void hydrateLocalTtsPrefs();
  }, []);

  const loadPrefs = useCallback(async () => {
    if (!session) return;
    try {
      const prefs = await getLayoutPreferences(session);
      setMixingMode(normalizeTtsMixingMode(prefs[TTS_MIXING_MODE_PREF_KEY]));
    } catch {
      /* 保持默认 */
    }
  }, [session]);

  useEffect(() => {
    loadPrefs();
  }, [loadPrefs]);

  const persistMixingMode = async (next: TtsMixingMode) => {
    setMixingMode(next);
    applyTtsMixingMode(next); // 立即下发原生生效
    if (!session) return;
    try {
      await setLayoutPreferences(session, { [TTS_MIXING_MODE_PREF_KEY]: next });
    } catch {
      /* 写回失败：本地已生效，下次拉取以服务端为准 */
    }
  };

  const [voiceState, setVoiceState] = useState<TtsVoicesState>(() =>
    normalizeTtsVoicesState({
      default_speaker: DEFAULT_TTS_SPEAKER,
      selected_speaker: '',
      voices: FALLBACK_TTS_VOICES,
    }),
  );
  const [draftRate, setDraftRate] = useState<number | null>(null);
  const [savingRate, setSavingRate] = useState(false);
  const [rateStatus, setRateStatus] = useState('');
  const speechRate = draftRate ?? voiceState.speechRate;
  const rateTrackWidth = React.useRef(0);
  const rateTrackLeft = React.useRef(0);
  const updateRateFromPosition = (x: number) => {
    const width = rateTrackWidth.current - 16;
    if (width <= 0) return;
    const progress = Math.max(0, Math.min(1, (x - 8) / width));
    setDraftRate(Math.round(TTS_SPEECH_RATE_MIN + progress * (TTS_SPEECH_RATE_MAX - TTS_SPEECH_RATE_MIN)));
    setRateStatus('');
  };
  const [voiceSaveError, setVoiceSaveError] = useState('');
  const [voicePreviewError, setVoicePreviewError] = useState('');
  const playbackSnap = useTtsPlayback();
  const playbackKeyRef = React.useRef('');
  playbackKeyRef.current = playbackSnap.key;

  useEffect(() => {
    if (
      playbackSnap.key.startsWith(TTS_PREVIEW_KEY_PREFIX) &&
      playbackSnap.state === 'error'
    ) {
      setVoicePreviewError('试听失败，请检查网络连接或服务端语音配置后重试');
    }
  }, [playbackSnap.key, playbackSnap.state]);

  useEffect(() => {
    return () => {
      if (playbackKeyRef.current.startsWith(TTS_PREVIEW_KEY_PREFIX)) {
        void stopPlayback();
      }
    };
  }, []);

  const isVoicePreviewActive = (speakerId: string) => {
    const key = ttsPreviewKeyFor(speakerId);
    return (playbackSnap.key === key || playbackSnap.key.startsWith(`${key}:`)) &&
      (playbackSnap.state === 'loading' || playbackSnap.state === 'playing');
  };

  const toggleVoicePreview = async (speakerId: string, voiceName: string) => {
    if (!session) return;
    setVoicePreviewError('');
    const previewKey = ttsPreviewKeyFor(speakerId, speechRate);
    if (isVoicePreviewActive(speakerId)) {
      await stopPlayback();
      return;
    }
    if (!isTtsPlaybackSupported()) {
      setVoicePreviewError('当前客户端暂不支持试听播放');
      return;
    }
    try {
      const previewUrl = buildTtsPreviewUrl(session, speakerId, Date.now(), speechRate);
      // 直接流式试听对应音色，绝不修改账号偏好
      await playSegments([previewUrl], {
        key: previewKey,
        title: voiceName,
        subtitle: '朗读音色试听',
      });
    } catch (err) {
      setVoicePreviewError(
        err instanceof Error && err.message ? err.message : '试听启动失败，请重试',
      );
    }
  };

  useEffect(() => {
    setDraftRate(null);
    setRateStatus('');
    if (!session) return;
    let cancelled = false;
    (async () => {
      try {
        const nextVoices = await fetchTtsVoicesState(session);
        if (!cancelled) setVoiceState(nextVoices);
      } catch {
        /* 保持默认目录 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session]);

  const persistSpeechRate = async () => {
    if (!session || savingRate || speechRate == null) return;
    setSavingRate(true);
    setRateStatus('');
    try {
      await setLayoutPreferences(session, { [TTS_SPEECH_RATE_PREF_KEY]: speechRate });
      setVoiceState(previous => ({ ...previous, speechRate }));
      setDraftRate(null);
      setRateStatus('语速已保存，下轮朗读生效');
    } catch {
      setRateStatus('语速保存失败，请检查网络后重试');
    } finally {
      setSavingRate(false);
    }
  };

  const persistSpeaker = async (nextSpeaker: string) => {
    const previous = voiceState;
    setVoiceSaveError('');
    setVoiceState({
      ...previous,
      selectedSpeaker: nextSpeaker,
      effectiveSpeaker: nextSpeaker || previous.defaultSpeaker,
    });
    if (!session) return;
    try {
      await setLayoutPreferences(session, { [TTS_SPEAKER_PREF_KEY]: nextSpeaker });
    } catch {
      setVoiceState(current => ({
        ...current,
        selectedSpeaker: previous.selectedSpeaker,
        effectiveSpeaker: previous.effectiveSpeaker,
      }));
      setVoiceSaveError('音色保存失败，请检查网络后重试');
    }
  };

  const rightEdgeClose = React.useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 10,
      onPanResponderGrant: (evt) => {
        gestureStartX.current = evt.nativeEvent.pageX;
      },
      onPanResponderRelease: (_, gestureState) => {
        if (
          gestureState.dx < -SWIPE_THRESHOLD &&
          gestureStartX.current >= screenWidth - EDGE_WIDTH - 20
        ) {
          navigation.goBack();
        }
      },
    })
  ).current;

  if (!session) return null;

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <View
        style={[styles.rightEdgeGesture, { right: 0 }]}
        {...rightEdgeClose.panHandlers}
        pointerEvents="box-only"
      />
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity
          style={styles.backBtn}
          onPress={() => navigation.goBack()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        >
          <Ionicons name="chevron-back" size={26} color={colors.textSecondary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>语音合成</Text>
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>本机朗读</Text>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>本机语音朗读</Text>
          <Text style={styles.cardDesc}>
            仅在本机当前对话自动朗读新回复。退到后台会停止，回前台不补播。全局播报模式可在后台继续朗读。
          </Text>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>本机启用自动朗读</Text>
            <IOSStyleSwitch value={deviceTtsEnabled} onValueChange={setTtsDeviceEnabled} />
          </View>
          {broadcastMode ? (
            <Text style={styles.broadcastHint}>
              当前本机正处于播报模式（全局监听所有对话），可在屏幕底部横条退出。
            </Text>
          ) : null}
        </View>

        <Text accessibilityRole="header" style={styles.sectionTitle}>账号同步</Text>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>混音方式</Text>
          <Text style={styles.cardDesc}>
            朗读时如何与其它正在播放的 App 声音共存。与 Web / Desktop 共用服务端偏好。
          </Text>
          <View style={styles.radioGroup}>
            {MIXING_OPTIONS.map(([val, label, sub]) => (
              <TouchableOpacity
                key={val}
                style={styles.radioRow}
                onPress={() => persistMixingMode(val)}
                activeOpacity={0.7}
              >
                <View style={[styles.radioOuter, mixingMode === val && styles.radioOuterOn]}>
                  {mixingMode === val ? <View style={styles.radioInner} /> : null}
                </View>
                <View style={styles.radioTextWrap}>
                  <Text style={styles.radioLabel}>{label}</Text>
                  <Text style={styles.radioSub}>{sub}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>朗读音色</Text>
          <Text style={styles.cardDesc}>
            音色和已保存的语速随账号跨端同步，下轮朗读生效。试听使用滑条当前值，保存前只用于试听。
            {voiceState.configured === false
              ? ' 当前服务端尚未配置语音合成凭据，配置后将自动生效。'
              : ''}
          </Text>
          {speechRate != null && (
            <View style={styles.speechRateControl}>
              <Text style={styles.radioLabel}>朗读语速 {speechRate}</Text>
              <View
                style={styles.speechRateHitArea}
                accessible
                accessibilityLabel="朗读语速"
                accessibilityRole="adjustable"
                accessibilityState={{ disabled: savingRate }}
                accessibilityValue={{ min: TTS_SPEECH_RATE_MIN, max: TTS_SPEECH_RATE_MAX, now: speechRate }}
                accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
                onAccessibilityAction={event => {
                  if (savingRate) return;
                  const change = event.nativeEvent.actionName === 'increment' ? 1 : -1;
                  setDraftRate(Math.max(TTS_SPEECH_RATE_MIN, Math.min(TTS_SPEECH_RATE_MAX, speechRate + change)));
                  setRateStatus('');
                }}
                onLayout={event => { rateTrackWidth.current = event.nativeEvent.layout.width; }}
                onStartShouldSetResponder={() => !savingRate}
                onResponderGrant={event => {
                  const { pageX, locationX } = event.nativeEvent;
                  rateTrackLeft.current = pageX - locationX;
                  updateRateFromPosition(locationX);
                }}
                onResponderMove={event => updateRateFromPosition(event.nativeEvent.pageX - rateTrackLeft.current)}
                onResponderTerminationRequest={() => true}>
                <View pointerEvents="none" style={styles.speechRateTrack}>
                  <View style={[styles.speechRateThumb, { left: `${(speechRate - TTS_SPEECH_RATE_MIN) * 100 / (TTS_SPEECH_RATE_MAX - TTS_SPEECH_RATE_MIN)}%` }]} />
                </View>
              </View>
              <TouchableOpacity
                accessibilityRole="button"
                disabled={savingRate || !session || speechRate === voiceState.speechRate}
                onPress={persistSpeechRate}
                style={[styles.previewBtn, styles.rateSave, (savingRate || speechRate === voiceState.speechRate) && { opacity: 0.5 }]}>
                <Text style={styles.previewBtnText}>保存语速</Text>
              </TouchableOpacity>
            </View>
          )}
          {rateStatus ? <Text accessibilityLiveRegion="polite" style={styles.cardDesc}>{rateStatus}</Text> : null}
          {voiceSaveError ? (
            <Text style={[styles.cardDesc, { color: colors.danger }]}>{voiceSaveError}</Text>
          ) : null}
          {voicePreviewError ? (
            <Text style={[styles.cardDesc, { color: colors.danger }]}>{voicePreviewError}</Text>
          ) : null}
          <View style={styles.radioGroup}>
            {voiceState.voices.map((voice) => {
              const selected = voiceState.effectiveSpeaker === voice.id;
              const isPreviewActive = isVoicePreviewActive(voice.id);
              const isPreviewLoading = isPreviewActive && playbackSnap.state === 'loading';
              return (
                <View key={voice.id} style={styles.voiceOptionRow}>
                  <TouchableOpacity
                    style={styles.voiceSelectArea}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => persistSpeaker(voice.id)}
                    activeOpacity={0.7}
                  >
                    <View style={[styles.radioOuter, selected && styles.radioOuterOn]}>
                      {selected ? <View style={styles.radioInner} /> : null}
                    </View>
                    <View style={styles.radioTextWrap}>
                      <Text style={styles.radioLabel}>{voice.name}</Text>
                    </View>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.previewBtn, isPreviewActive && styles.previewBtnActive]}
                    accessibilityRole="button"
                    accessibilityLabel={`${isPreviewActive ? '停止试听' : '试听'} ${voice.name}`}
                    onPress={() => toggleVoicePreview(voice.id, voice.name)}
                    disabled={voiceState.configured === false}
                    activeOpacity={0.7}
                  >
                    <Text
                      style={[
                        styles.previewBtnText,
                        isPreviewActive && styles.previewBtnTextActive,
                      ]}
                    >
                      {isPreviewLoading ? '加载中…' : isPreviewActive ? '停止' : '试听'}
                    </Text>
                  </TouchableOpacity>
                </View>
              );
            })}
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
