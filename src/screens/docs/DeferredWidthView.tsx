import React, { useCallback, useEffect, useRef, useState } from 'react';
import { type LayoutChangeEvent, StyleSheet, View } from 'react-native';

/** Only defer widths that reflow reading content. Wider layouts stretch natively,
 * avoiding an onLayout → setState → native layout round-trip every frame.
 * Entering the narrow range pins the reading limit until 120ms of quiet,
 * with the viewport clipping content during the resize.
 */
export function DeferredWidthView({ children, deferBelowWidth }: {
  children: React.ReactNode;
  deferBelowWidth: number;
}) {
  const [width, setWidth] = useState<number>();
  const renderedWidth = useRef<number | undefined>(undefined);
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
    const commit = (value: number, stretch = false) => {
      committedWidth.current = value;
      const rendered = stretch ? undefined : value;
      if (renderedWidth.current === rendered) return;
      renderedWidth.current = rendered;
      setWidth(rendered);
    };
    if (committedWidth.current === undefined || next >= deferBelowWidth) {
      commit(next, next >= deferBelowWidth);
      return;
    }
    // Remove the remaining wide-layout margins without reflowing the body.
    if (committedWidth.current >= deferBelowWidth) commit(deferBelowWidth);
    if (committedWidth.current === next) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      commit(next);
    }, 120);
  }, [deferBelowWidth]);

  return (
    <View style={styles.viewport} onLayout={onLayout}>
      <View style={[
        styles.content,
        width === undefined && styles.stretched,
        // Keep the first native layout below the threshold from reflowing the
        // body before onLayout can switch to the deferred, numeric width.
        width === undefined ? { minWidth: deferBelowWidth } : { width },
      ]}>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1, overflow: 'hidden' },
  content: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  stretched: { right: 0 },
});
