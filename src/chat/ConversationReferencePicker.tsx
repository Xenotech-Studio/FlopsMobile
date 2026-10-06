import React, { useEffect, useRef, useState } from 'react';
import { Modal, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { canReferenceEncryptedConversation, listConversations, loadConversationForReference, type Conversation, type ConversationListItem, type Session } from '../api';
import { useAppTheme } from '../context/ThemeContext';
import type { FlopsRef } from './flopsRefs';
import { buildConversationRef, conversationRefCandidates, ENCRYPTED_REF_GUIDANCE, type RefAnchor } from './conversationReferences';

export function ConversationReferencePicker({ visible, session, currentId, createEncrypted, onClose, onPick, existingRefs, onDismiss }: {
  visible: boolean; session: Session | null; currentId: string; createEncrypted: boolean;
  onClose: () => void; onPick: (ref: FlopsRef) => void; existingRefs: () => Map<string, FlopsRef>; onDismiss?: () => void;
}) {
  const { colors } = useAppTheme();
  const [items, setItems] = useState<ConversationListItem[]>([]);
  const [target, setTarget] = useState<Conversation | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    const version = ++generation.current;
    if (!visible || !session) return;
    setTarget(null); setError(''); setQuery(''); setBusy(true);
    listConversations(session).then(result => { if (version === generation.current) setItems(result.conversations); })
      .catch(e => { if (version === generation.current) setError(e.message); })
      .finally(() => { if (version === generation.current) setBusy(false); });
    return () => { generation.current += 1; };
  }, [visible, session, currentId]);
  const load = async (id: string) => {
    if (!session) return;
    const version = generation.current;
    setBusy(true); setError('');
    try {
      const conv = await loadConversationForReference(session, id);
      const currentEncrypted = currentId ? await canReferenceEncryptedConversation(session, currentId) : createEncrypted;
      if (conv.encrypted && !currentEncrypted) throw new Error(ENCRYPTED_REF_GUIDANCE);
      if (conv.locked_reason) throw new Error('对话已锁定，请解锁后再引用');
      if (version === generation.current) setTarget(conv);
    } catch (e) { if (version === generation.current) setError((e as Error).message); }
    finally { if (version === generation.current) setBusy(false); }
  };
  const close = () => { onClose(); if (Platform.OS === 'android') setTimeout(() => onDismiss?.(), 200); };
  const pick = (anchor: RefAnchor | null) => {
    if (!target) return;
    try { onPick(buildConversationRef(target, anchor, existingRefs())); close(); }
    catch (e) { setError((e as Error).message); }
  };
  const textStyle = { color: colors.textPrimary, padding: 12 };
  return <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={close} onDismiss={onDismiss}>
    <View style={[styles.container, { backgroundColor: colors.surface }]}>
      <TouchableOpacity onPress={close} accessibilityRole="button"><Text style={textStyle}>关闭</Text></TouchableOpacity>
      <Text style={[textStyle, styles.heading]}>引用对话或消息</Text>
      <Text style={textStyle}>引用内容随原对话更新，仅授予读取权限。</Text>
      {!!error && <Text accessibilityRole="alert" style={textStyle}>{error}</Text>}
      {busy ? <Text style={textStyle}>加载中…</Text> : target ? <>
        <TouchableOpacity onPress={() => setTarget(null)}><Text style={textStyle}>← 返回对话列表</Text></TouchableOpacity>
        <Text style={textStyle}>{target.title || '对话'}</Text>
        <TouchableOpacity onPress={() => pick(null)}><Text style={textStyle}>🗨 引用整个对话</Text></TouchableOpacity>
        <ScrollView>{conversationRefCandidates(target).map(anchor => <TouchableOpacity key={anchor.msg_id || anchor.run_id} onPress={() => pick(anchor)}>
          <Text style={textStyle} numberOfLines={2}>💬 {anchor.label} · {anchor.preview || '点击引用'}</Text>
        </TouchableOpacity>)}</ScrollView>
        <Text style={textStyle}>仅可引用已完成的工作；部分旧工作暂不支持引用。</Text>
      </> : <>
        <TextInput accessibilityLabel="搜索对话" placeholder="搜索对话" placeholderTextColor={colors.textSecondary} style={textStyle} value={query} onChangeText={setQuery} />
        <ScrollView>{items.filter(item => String(item.title || '').toLowerCase().includes(query.toLowerCase())).map(item =>
          <TouchableOpacity key={item.id} onPress={() => load(item.id)}><Text style={textStyle}>🗨 {item.title || '未命名对话'}</Text></TouchableOpacity>)}</ScrollView>
      </>}
    </View>
  </Modal>;
}

const styles = StyleSheet.create({ container: { flex: 1, padding: 16 }, heading: { fontSize: 20, fontWeight: '600' } });
