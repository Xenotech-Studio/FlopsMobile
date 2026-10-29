import React, { useCallback, useEffect, useRef, useState } from 'react';
import { type LayoutChangeEvent, StyleSheet, View } from 'react-native';

/** Only defer widths that reflow reading content. Wider layouts update their
 * margins immediately. Entering the narrow range pins the reading limit until
 * 120ms of quiet, with the viewport clipping content during the resize.
 */
export function DeferredWidthView({ children, deferBelowWidth }: {
  children: React.ReactNode;
  deferBelowWidth: number;
}) {
  const [width, setWidth] = useState<number>();
  const committedWidth = useRef<number | undefined>(undefined);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (pending.current !== null) clearTimeout(pending.current);
  }, []);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
    if (next <= 0) return;
    const commit = (value: number) => {
      if (committedWidth.current === value) return;
      committedWidth.current = value;
      setWidth(value);
    };
    if (committedWidth.current === undefined || next >= deferBelowWidth) {
      commit(next);
      return;
    }
    // Remove the remaining wide-layout margins without reflowing the body.
    if (committedWidth.current > deferBelowWidth) commit(deferBelowWidth);
    if (committedWidth.current === next) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      commit(next);
    }, 120);
  }, [deferBelowWidth]);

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
