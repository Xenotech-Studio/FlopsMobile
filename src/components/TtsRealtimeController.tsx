/**
 * app 级实时 TTS 控制器（不渲染 UI）。
 *
 * 挂在 SessionProvider 内、与 PushTokenLifecycle 同级 —— 只要登录态在就常驻，
 * 不随 ChatScreen 生死。职责：
 *  - session 变化时恢复本机朗读开关与服务端混音方式（登出 → 断流）
 *  - 普通模式退后台断开实时流并停止回放，回前台恢复订阅
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useSession } from '../context/SessionContext';
import { getBroadcastMode, refreshRealtimeFromPrefs, updateRealtimeAppState } from '../audio/ttsRealtime';
import { stopPlayback } from '../audio/ttsPlayer';

export function TtsRealtimeController(): null {
  const { session } = useSession();
  useEffect(() => {
    void refreshRealtimeFromPrefs(session);
  }, [session]);

  useEffect(() => {
    const apply = (state: typeof AppState.currentState) => {
      updateRealtimeAppState(state);
      if (state === 'background' && !getBroadcastMode()) void stopPlayback();
    };
    const sub = AppState.addEventListener('change', apply);
    apply(AppState.currentState);
    return () => sub.remove();
  }, []);

  return null;
}
