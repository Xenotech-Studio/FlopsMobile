import { useMemo, useRef, useState } from 'react';
import { PanResponder } from 'react-native';

/** Clamp against the content pane, not the window: sidebar toggles change capacity. */
export function collabColumnWidth(width: number, ratio: number): number {
  const minimum = Math.min(320, width / 2);
  return Math.max(minimum, Math.min(width - minimum, width * ratio));
}

export function collabWorkspaceActive(
  presumedAvailable: boolean,
  dismissedPreference: boolean,
  sideBySide: boolean,
): boolean {
  return presumedAvailable && (sideBySide || !dismissedPreference);
}

export function useCollabColumns() {
  const [hostWidth, setHostWidth] = useState(0);
  // The collaborative workspace is the primary pane, so it gets three fifths
  // on first layout. Dragging remains session-local, as before.
  const [ratio, setRatio] = useState(3 / 5);
  const width = collabColumnWidth(hostWidth, ratio);
  const currentWidth = useRef(width);
  currentWidth.current = width;
  const startWidth = useRef(0);
  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => { startWidth.current = currentWidth.current; },
    onPanResponderMove: (_, gesture) => {
      if (hostWidth <= 0) return;
      setRatio(collabColumnWidth(hostWidth, (startWidth.current + gesture.dx) / hostWidth) / hostWidth);
    },
  }), [hostWidth]);
  return { width, setHostWidth, panHandlers: pan.panHandlers };
}
