import type { GestureResponderEvent } from 'react-native';

// RN 的 Android/iOS BaseViewConfig 均注册了此捕获事件，但 ViewProps 未声明。
declare module 'react-native' {
  interface ViewProps {
    onTouchStartCapture?: (event: GestureResponderEvent) => void;
  }
}
