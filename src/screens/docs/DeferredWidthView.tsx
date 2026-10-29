import React, { useCallback, useEffect, useRef, useState } from 'react';
import { type LayoutChangeEvent, StyleSheet, View } from 'react-native';

/** Keep the native text/list viewport stable while its surrounding pane resizes.
 * Trailing settlement also covers spring animations, cancelled pans and system
 * resize without coupling to (or changing) any gesture recognizer. A pause of
 * 120ms commits the exact latest width; there is no rounding or scaled text.
 */
export function DeferredWidthView({ children }: { children: React.ReactNode }) {
  const [width, setWidth] = useState<number>();
  const initialized = useRef(false);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (pending.current !== null) clearTimeout(pending.current);
  }, []);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
    if (next <= 0) return;
    if (!initialized.current) {
      initialized.current = true;
      setWidth(next);
      return;
    }
    pending.current = setTimeout(() => {
      pending.current = null;
      setWidth(next);
    }, 120);
  }, []);

  return (
    <View style={styles.viewport} onLayout={onLayout}>
      <View style={[styles.content, width === undefined ? styles.initial : { width }]}>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1, overflow: 'hidden' },
  content: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  initial: { right: 0 },
});
