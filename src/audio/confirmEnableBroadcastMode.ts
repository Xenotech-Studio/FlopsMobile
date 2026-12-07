import { Alert } from 'react-native';
import { setBroadcastMode } from './ttsRealtime';

export function confirmEnableBroadcastMode() {
  Alert.alert(
    '开启播报模式',
    '像导航软件一样：开启后会监听你所有对话的语音，离开对话页、锁屏、切到其它 App 都持续朗读，并盖过桌面端/网页端的播报。\n\n屏幕会套上黑色边框 + 底部「语音播报中」横条，退出点那条横条上的按钮即可。',
    [
      { text: '取消', style: 'cancel' },
      {
        text: '开启',
        onPress: () => {
          setBroadcastMode(true);
        },
      },
    ],
  );
}
