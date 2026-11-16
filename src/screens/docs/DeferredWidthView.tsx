import Reanimated from 'react-native-reanimated';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { type LayoutChangeEvent, type StyleProp, type ViewStyle, StyleSheet, View } from 'react-native';

/** Scale frozen layout into its live viewport, compensating for RN's center origin.
 * Translation precedes scale so the compensation itself is not scaled.
 */
export function deferredWidthTransform(contentWidth: number | undefined, viewportWidth: number | undefined, anchor: 'left' | 'right' = 'left'): ViewStyle | undefined {
  if (contentWidth === undefined || viewportWidth === undefined ||
      !Number.isFinite(contentWidth) || !Number.isFinite(viewportWidth) ||
      contentWidth <= 0 || viewportWidth <= 0 || contentWidth === viewportWidth) return undefined;
  return { transform: [
    { translateX: (viewportWidth - contentWidth) / 2 * (anchor === 'left' ? 1 : -1) },
    { scaleX: viewportWidth / contentWidth },
  ] };
}

/** Only defer widths that reflow reading content. Wider layouts stretch natively,
 * avoiding an onLayout → setState → native layout round-trip every frame.
 * Entering the narrow range pins the reading limit until 120ms of quiet,
 * with the viewport clipping content during the resize.
 */
export function DeferredWidthView({ children, deferBelowWidth = 0, controlledWidth, viewportWidth, anchor = 'left', contentStyle, onContentLayout, testID }: {
  children: React.ReactNode;
  deferBelowWidth?: number;
  /** Gesture-owned width: bypass quiet-time commits while preserving children. */
  controlledWidth?: number;
  /** Optional live viewport: scale controlled layout without reflowing children. */
  viewportWidth?: number;
  anchor?: 'left' | 'right';
  /** Optional UI-owned width/transform; does not replace the content instance. */
  contentStyle?: StyleProp<ViewStyle>;
  onContentLayout?: (event: LayoutChangeEvent) => void;
  testID?: string;
}) {
  const [width, setWidth] = useState<number>();
  const renderedWidth = useRef<number | undefined>(undefined);
  const committedWidth = useRef<number | undefined>(undefined);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (pending.current !== null) clearTimeout(pending.current);
  }, []);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    if (controlledWidth !== undefined) return;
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
  }, [deferBelowWidth, controlledWidth]);

  const contentWidth = controlledWidth ?? width;
  return (
    <View style={[styles.viewport, deferBelowWidth === 0 && controlledWidth === undefined && styles.unclipped]} onLayout={onLayout} pointerEvents="box-none">
      <Reanimated.View testID={testID} onLayout={onContentLayout} pointerEvents="box-none" style={[
        styles.content,
        contentWidth === undefined && styles.stretched,
        contentWidth === undefined && deferBelowWidth === 0 && styles.fullWidth,
        // Keep the first native layout below the threshold from reflowing the
        // body before onLayout can switch to the deferred, numeric width.
        contentWidth === undefined ? { minWidth: deferBelowWidth } : { width: contentWidth },
        anchor === 'right' && contentWidth !== undefined && styles.anchoredRight,
        deferredWidthTransform(controlledWidth, viewportWidth, anchor),
        contentStyle,
      ]}>
        {children}
      </Reanimated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1, overflow: 'hidden' },
  unclipped: { overflow: 'visible' },
  content: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  stretched: { left: 0, right: 0 },
  fullWidth: { width: '100%' },
  // Explicitly clear the left constraint after a full-width/portrait layout.
  anchoredRight: { left: 'auto', right: 0 },
});
