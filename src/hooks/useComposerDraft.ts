import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { ComposerDraftSession } from '../utils/composerDraft';

/** Keep persistence independent of composer rendering, dictation and attachment state. */
export function useComposerDraft(key: string | null, apply: (text: string) => void, accountScope = '') {
  const current = useRef<ComposerDraftSession | null>(null);
  const previous = useRef<{ key: string | null; scope: string } | null>(null);
  const latestText = useRef('');
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useLayoutEffect(() => {
    // Assigning a newly created conversation ID must retain typing during first send.
    const carry = previous.current?.key === null && key &&
      previous.current.scope === accountScope ? latestText.current : '';
    previous.current = { key, scope: accountScope };
    if (!carry) {
      latestText.current = '';
      applyRef.current('');
    }
    if (!key) return;
    const draft = new ComposerDraftSession(key);
    current.current = draft;
    if (carry) draft.change(carry);
    else draft.restore(text => {
      latestText.current = text;
      applyRef.current(text);
    });
    return () => {
      draft.close();
      current.current = null;
    };
  }, [key, accountScope]);
  const flush = useCallback(() => { current.current?.flush(); }, []);
  useFocusEffect(useCallback(() => flush, [flush]));
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') flush();
    });
    return () => sub.remove();
  }, [flush]);
  return useCallback((text: string, explicitClear = false) => {
    latestText.current = text;
    current.current?.change(text, explicitClear);
  }, []);
}
