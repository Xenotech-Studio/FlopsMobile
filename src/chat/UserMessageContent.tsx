/**
 * UserMessageContent
 *
 * 把用户气泡里的 content 按 metadata.flops_refs 渲染成「正文 + inline pill」，
 * 正文下方再把 metadata.flops_attachments 渲染成可点击的附件链（对齐 web 的附件展示）。
 * 实现用 React Native 的 inline Text 嵌套：纯文本走 <Text>{text}</Text>，pill 走
 * 带圆角背景色的 <Text style={pillStyle}>{label}</Text>。pill 自然跟随正文换行。
 *
 * 对齐 web src/flops-chat-ui/UserMessageContent.jsx 的子串匹配 + 视觉。
 */
import { ConversationReferencePill } from './ConversationReferences';
import { isConversationRef } from './conversationReferences';
import React, { useMemo } from 'react';
import { Linking, StyleSheet, Text, View, type TextStyle } from 'react-native';
import { splitContentByRefs, truncateMentionTitle, type FlopsRef } from './flopsRefs';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { FlowDocAttachment } from '../flowdoc-native-input/FlowDocBlocks';
import type { UserMessageImage } from './userMessageMedia';
import type { FlopsAttachment } from '../utils/chatLocalMessages';
import { FLOPS_REFS_UNAVAILABLE_TEXT } from './flopsRefsState';
import { formatDirectSubagentDisplay } from './directSubagent';
import { validateLocalFileLinesRef, type LocalFileLinesRef } from './assistantCodeRefs';
import { useLocalCodeRefViewer } from '../components/codeRef/LocalCodeRefContext';

function localCodeRefFromUserRef(ref: FlopsRef): LocalFileLinesRef | null {
  if (ref.kind !== 'local_file_lines') return null;
  const src = ref.source;
  if (!src) return null;
  return validateLocalFileLinesRef({
    kind: 'local_file_lines',
    deviceId: src.device_id ?? src.executor_id,
    path: src.path,
    lineStart: src.line_start ?? src.start_line,
    lineEnd: src.line_end ?? src.end_line,
    title: ref.title,
    display: 'inline',
    excerpt: typeof ref.content_md === 'string' && ref.content_md.length > 0 ? ref.content_md : null,
  });
}

function browserRefUrl(ref: FlopsRef): string | undefined {
  if (ref.kind !== 'url_full' && !ref.kind.startsWith('browser_tab_')) return;
  if (typeof ref.source?.url !== 'string') return;
  try {
    const url = new URL(ref.source.url);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    return;
  }
}

export type UserMessageContentProps = {
  content: string;
  images?: UserMessageImage[];
  flopsRefs?: FlopsRef[];
  directSubagent?: Record<string, unknown> | null;
  refsUnavailable?: boolean;
  numberOfLines?: number;
  selectable?: boolean;
  /** 用户消息附件（metadata.flops_attachments）；正文下方渲染成 inline 文件链，点击应用内预览 */
  attachments?: FlopsAttachment[];
  /** 气泡正文文本样式；pill 内的样式从这里继承字号 / 行高 */
  textStyle?: TextStyle | TextStyle[];
};

export function UserMessageContent({
  content,
  flopsRefs,
  directSubagent,
  refsUnavailable = false,
  numberOfLines,
  selectable = false,
  attachments: allAttachments,
  images,
  textStyle,
}: UserMessageContentProps) {
  const { colors } = useAppTheme();
  const codeRefViewer = useLocalCodeRefViewer();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const directDisplay = useMemo(
    () => (directSubagent ? formatDirectSubagentDisplay(directSubagent) : null),
    [directSubagent],
  );
  const segments = useMemo(
    () => splitContentByRefs(content ?? '', refsUnavailable ? [] : (flopsRefs ?? [])),
    [content, flopsRefs, refsUnavailable],
  );
  if (directDisplay) {
    const promptText = directDisplay.prompt !== null ? directDisplay.prompt : (content ?? '');
    const promptSegments = splitContentByRefs(promptText, refsUnavailable ? [] : (flopsRefs ?? []));
    const directAttachments = allAttachments?.filter((a) => !images?.some((image) => image.url === a.url.trim()));
    const hasDirectAttachments = Array.isArray(directAttachments) && directAttachments.length > 0;
    return (
      <View style={styles.directWrap}>
        <View style={styles.directHeader}>
          <View style={styles.directPill} testID="direct-subagent-sent-pill">
            <Text style={[textStyle, styles.directPillText]}>
              <Text style={styles.directPillCmd}>{directDisplay.command}</Text>
              {directDisplay.deviceLabel ? (
                <>
                  <Text style={styles.directPillSep}>{' · '}</Text>
                  <Text>{directDisplay.deviceLabel}</Text>
                </>
              ) : null}
              {directDisplay.sessionLabel ? (
                <>
                  <Text style={styles.directPillSep}>{' · '}</Text>
                  <Text style={styles.directPillSession}>{directDisplay.sessionLabel}</Text>
                </>
              ) : null}
              {directDisplay.background ? (
                <>
                  <Text style={styles.directPillSep}>{' · '}</Text>
                  <Text style={styles.directPillBg}>--background</Text>
                </>
              ) : null}
            </Text>
          </View>
        </View>
        {promptText !== '' ? (
          <Text style={textStyle} numberOfLines={numberOfLines} selectable={selectable && !refsUnavailable}>
            {promptSegments.map((seg, i) => {
              if (seg.kind === 'text') return <Text key={`dt-${i}`}>{seg.text}</Text>;
              if (isConversationRef(seg.ref)) return <ConversationReferencePill key={`dp-${i}-${seg.ref.key}`} refData={seg.ref} style={styles.pill} />;
              const label =
                (seg.ref.mention_text && seg.ref.mention_text.trim()) ||
                `@${truncateMentionTitle(seg.ref.title || '')}`;
              const url = browserRefUrl(seg.ref);
              const localCodeRef = codeRefViewer ? localCodeRefFromUserRef(seg.ref) : null;
              return (
                <Text key={`dp-${i}-${seg.ref.key}`} style={styles.pill}
                  accessibilityRole={url ? 'link' : localCodeRef ? 'button' : undefined}
                  onPress={
                    url
                      ? () => void Linking.openURL(url).catch(() => {})
                      : localCodeRef && codeRefViewer
                        ? () => codeRefViewer.openCodeRef(localCodeRef)
                        : undefined
                  }>
                  {label}
                </Text>
              );
            })}
          </Text>
        ) : null}
        {refsUnavailable ? <Text accessibilityRole="alert" style={textStyle}>{FLOPS_REFS_UNAVAILABLE_TEXT}</Text> : null}
        {hasDirectAttachments ? <View style={styles.attachments}>
          {directAttachments!.map((a, i) => (
            <FlowDocAttachment
              key={`datt-${i}-${a.url}`}
              url={a.url}
              filename={a.filename}
              mimeType={a.mime_type}
              size={a.size}
              display="inline"
            />
          ))}
        </View> : null}
      </View>
    );
  }

  const attachments = allAttachments?.filter((a) => !images?.some((image) => image.url === a.url.trim()));
  const hasText = segments.length > 0;
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

  const textNode = (
    <Text style={textStyle} numberOfLines={numberOfLines} selectable={selectable && !refsUnavailable}>
      {hasText
        ? segments.map((seg, i) => {
            if (seg.kind === 'text') {
              return <Text key={`t-${i}`}>{seg.text}</Text>;
            }
            if (isConversationRef(seg.ref)) return <ConversationReferencePill key={`p-${i}-${seg.ref.key}`} refData={seg.ref} style={styles.pill} />;
            const label =
              (seg.ref.mention_text && seg.ref.mention_text.trim()) ||
              `@${truncateMentionTitle(seg.ref.title || '')}`;
            const url = browserRefUrl(seg.ref);
            const localCodeRef = codeRefViewer ? localCodeRefFromUserRef(seg.ref) : null;
            return (
              <Text key={`p-${i}-${seg.ref.key}`} style={styles.pill}
                accessibilityRole={url ? 'link' : localCodeRef ? 'button' : undefined}
                onPress={
                  url
                    ? () => void Linking.openURL(url).catch(() => {})
                    : localCodeRef && codeRefViewer
                      ? () => codeRefViewer.openCodeRef(localCodeRef)
                      : undefined
                }>
                {label}
              </Text>
            );
          })
        : ' '}
    </Text>
  );

  // 无附件：保持原行为，直接返回 inline Text（不引入 View 包裹，避免改动既有布局）。
  if (!hasAttachments && !refsUnavailable) {
    return textNode;
  }

  return (
    <View>
      {/* 纯附件、无正文时不渲染占位空 Text，省一行空白 */}
      {hasText ? textNode : null}
      {refsUnavailable ? <Text accessibilityRole="alert" style={textStyle}>{FLOPS_REFS_UNAVAILABLE_TEXT}</Text> : null}
      {hasAttachments ? <View style={styles.attachments}>
        {attachments!.map((a, i) => (
          <FlowDocAttachment
            key={`att-${i}-${a.url}`}
            url={a.url}
            filename={a.filename}
            mimeType={a.mime_type}
            size={a.size}
            display="inline"
          />
        ))}
      </View> : null}
    </View>
  );
}

function createStyles(_c: AppColors) {
  return StyleSheet.create({
    /* 附件区：正文下方留一点间距，多个附件纵向堆叠（inline 链各占一行，跟 web 的附件链一致） */
    attachments: {
      marginTop: 6,
      gap: 4,
      alignItems: 'flex-start',
    },
    pill: {
      /* 用户气泡背景是 userBubble（深色），pill 用半透明白做 chip 既不抢戏也对比够用；
       *  字色继承父 Text（onUserBubble），不在这里重写。
       *  RN 行内 Text 不支持 borderRadius，这层 backgroundColor 在 iOS 上行内是矩形高亮；
       *  视觉上也算"pill-y"够用，跟 markdown code 行内态一致。 */
      backgroundColor: 'rgba(255,255,255,0.16)',
      /* 内边距用户感观上靠 fontVariant + 字号即可；不加 paddingHorizontal，避免 RN 行内 Text padding 被忽略导致 layout 错位 */
    },
    directWrap: {
      gap: 4,
    },
    directHeader: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
    },
    directPill: {
      backgroundColor: 'rgba(255,255,255,0.14)',
      borderColor: 'rgba(255,255,255,0.18)',
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 7,
      paddingHorizontal: 8,
      paddingVertical: 2,
      maxWidth: '100%',
      alignSelf: 'flex-start',
    },
    directPillText: {
      fontSize: 12,
      fontWeight: '500',
      lineHeight: 17,
    },
    directPillCmd: {
      fontWeight: '700',
    },
    directPillSep: {
      opacity: 0.45,
    },
    directPillSession: {
      opacity: 0.88,
    },
    directPillBg: {
      fontWeight: '600',
      color: '#fbbf24',
    },
  });
}
