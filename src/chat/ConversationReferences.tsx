import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Text, type TextStyle } from 'react-native';
import type { FlopsRef } from './flopsRefs';
import { conversationRefStatus } from './conversationReferences';

export const ConversationReferencesContext = createContext<{
  resolve: (ref: FlopsRef) => Promise<{ success: boolean; status?: string; error?: string }>; open: (id: string) => void;
} | null>(null);

export function ConversationReferencePill({ refData, style }: { refData: FlopsRef; style: TextStyle }) {
  const context = useContext(ConversationReferencesContext);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const open = async () => {
    if (!context || busy) return;
    setBusy(true);
    try {
      const result = await context.resolve(refData);
      if (!alive.current) return;
      if (result.success) { setStatus(''); context.open(String(refData.source?.conversation_id || '')); }
      else setStatus(conversationRefStatus(result));
    } catch (e) { if (alive.current) setStatus((e as Error).message); }
    finally { if (alive.current) setBusy(false); }
  };
  return <Text style={style} accessibilityRole="button" onPress={open}>
    {refData.kind === 'conversation_full' ? '🗨 ' : '💬 '}{refData.mention_text}{busy ? ' · 检查中…' : status ? ` · ${status}` : ' · 查看'}
  </Text>;
}

