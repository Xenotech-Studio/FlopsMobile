import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import {
  ComposerDraftSession,
  EMPTY_COMPOSER_DRAFT,
  isComposerDraftEmpty,
  type ComposerDraft,
  type ComposerDraftChangeOptions,
  type ComposerDraftReconciler,
  type RestoredComposerDraft,
} from '../utils/composerDraft';

export type ApplyComposerDraft = (
  restored: RestoredComposerDraft,
  meta: { isReset: boolean },
) => void;

/** Keep multimodal draft persistence (text, refs, attachments) synchronized across switches and restarts. */
export function useComposerDraft(
  key: string | null,
  apply: ApplyComposerDraft,
  accountScope = '',
  reconcile?: ComposerDraftReconciler,
  onCarry?: (newKey: string, carried: ComposerDraft) => void,
  onReady?: (key: string) => void,
) {
  const current = useRef<ComposerDraftSession | null>(null);
  const previous = useRef<{ key: string | null; scope: string } | null>(null);
  const latestDraft = useRef<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const onCarryRef = useRef(onCarry);
  onCarryRef.current = onCarry;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useLayoutEffect(() => {
    // Assigning a newly created conversation ID must retain typing/refs/attachments during first send.
    const carry =
      previous.current?.key === null &&
      key &&
      previous.current.scope === accountScope &&
      !isComposerDraftEmpty(latestDraft.current)
        ? latestDraft.current
        : null;
    previous.current = { key, scope: accountScope };
    if (!carry) {
      latestDraft.current = EMPTY_COMPOSER_DRAFT;
      applyRef.current({ draft: EMPTY_COMPOSER_DRAFT }, { isReset: true });
    }
    if (!key) return;
    const draft = new ComposerDraftSession(key);
    current.current = draft;
    if (carry) {
      onCarryRef.current?.(key, carry);
      draft.change(carry, { immediate: true });
      onReadyRef.current?.(key);
    } else {
      draft
        .restore(
          restored => {
            latestDraft.current = restored.draft;
            applyRef.current(restored, { isReset: false });
          },
          reconcileRef.current,
        )
        .finally(() => {
          if (current.current === draft) onReadyRef.current?.(key);
        });
    }
    return () => {
      draft.close();
      current.current = null;
    };
  }, [key, accountScope]);

  const flush = useCallback(() => {
    current.current?.flush().catch(() => undefined);
  }, []);

  useFocusEffect(useCallback(() => flush, [flush]));

  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') flush();
    });
    return () => sub.remove();
  }, [flush]);

  return useCallback((draft: ComposerDraft, opts?: ComposerDraftChangeOptions) => {
    latestDraft.current = draft;
    current.current?.change(draft, opts);
  }, []);
}
