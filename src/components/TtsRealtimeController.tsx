/**
 * app 级实时 TTS 控制器（不渲染 UI）。
 *
 * 挂在 SessionProvider 内、与 PushTokenLifecycle 同级 —— 只要登录态在就常驻，
 * 不随 ChatScreen 生死。职责：
 *  - session 变化时恢复本机朗读开关与服务端混音方式（登出 → 断流）
 *  - App 回到前台时触发重连恢复（解决离线超过原生重连次数上限后无法自动恢复的问题）
 */
import { useEffect } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useSession } from '../context/SessionContext';
import { refreshRealtimeFromPrefs, reconnectRealtimeIfNeeded } from '../audio/ttsRealtime';

export function TtsRealtimeController(): null {
  const { session } = useSession();
  useEffect(() => {
    void refreshRealtimeFromPrefs(session);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') {
        reconnectRealtimeIfNeeded();
      }
    });
    return () => sub.remove();
  }, [session]);

  return null;
}
