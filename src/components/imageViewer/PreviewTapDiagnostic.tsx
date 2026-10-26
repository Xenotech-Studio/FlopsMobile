import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

/** 临时诊断：记录手势回调收到按下的时刻，不把按住时长混进挂载耗时。 */
export function usePreviewTapDiagnostic() {
  const mountedAt = React.useRef(Date.now());
  const receivedAfterMs = React.useRef<number | null>(null);
  const [label, setLabel] = React.useState('V4 — 未收到');
  const begin = React.useCallback((receivedAt: number) => {
    receivedAfterMs.current = Math.max(0, receivedAt - mountedAt.current);
    setLabel(`V4 ${receivedAfterMs.current}ms 按下`);
  }, []);
  const finish = React.useCallback((accepted: boolean) => {
    const ms = receivedAfterMs.current;
    if (ms === null) return;
    setLabel(`V4 ${ms}ms ${accepted ? '接受' : '拒绝'}`);
  }, []);
  return { label, begin, finish };
}

export function PreviewTapDiagnostic({ label }: { label: string }) {
  return (
    <View style={styles.root} pointerEvents="none">
      <Text style={styles.text} numberOfLines={1}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute', top: 54, left: 8, right: 8,
    paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4,
    backgroundColor: 'rgba(255,0,0,0.78)',
  },
  text: { color: '#fff', fontSize: 11, fontWeight: '600' },
});
