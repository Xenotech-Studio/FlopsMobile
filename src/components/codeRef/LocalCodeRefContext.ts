import { createContext, useContext } from 'react';
import type { AppColors } from '../../theme/appColors';
import type { HighlightTokenKind, LocalFileLinesRef } from '../../chat/assistantCodeRefs';

export type LocalCodeRefViewerContextValue = {
  openCodeRef: (ref: LocalFileLinesRef) => void;
  closeCodeRef: () => void;
};

export const LocalCodeRefViewerContext = createContext<LocalCodeRefViewerContextValue | null>(null);

export function useLocalCodeRefViewer(): LocalCodeRefViewerContextValue | null {
  return useContext(LocalCodeRefViewerContext);
}

export function getCodeTokenColors(
  isDark: boolean,
  colors: AppColors,
): Record<HighlightTokenKind, string> {
  if (isDark) {
    return {
      plain: colors.textBody,
      com: '#9ca3af',
      str: '#34d399',
      num: '#fbbf24',
      kw: '#c084fc',
    };
  }
  return {
    plain: colors.textBody,
    com: '#6b7280',
    str: '#047857',
    num: '#b45309',
    kw: '#7c3aed',
  };
}
