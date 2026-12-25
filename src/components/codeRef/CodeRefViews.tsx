import React, { useMemo } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useAppTheme } from '../../context/ThemeContext';
import type { AppColors } from '../../theme/appColors';
import {
  clipDisplayCodeLine,
  codeRefLanguageFromPath,
  formatCodeRefLabel,
  formatCodeRefRange,
  MAX_CARD_LINE_CHARS,
  MAX_CARD_LINES,
  tokenizeCodeLine,
  type InlineCodeRefPayload,
  type LocalFileLinesRef,
} from '../../chat/assistantCodeRefs';
import { getCodeTokenColors, useLocalCodeRefViewer } from './LocalCodeRefContext';

const MONO_FONT = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

/**
 * 行内代码引用 Pill（沿用 Web/Desktop CodeRefPill.jsx 单色中性灰语义）：
 *  - 渲染为嵌套 `<Text>`，自然跟随中英文正文与标点混排、不拆断段落。
 *  - 合法 `local_file_lines` 且挂载 ViewerProvider 时可点打开代码查看器。
 *  - 未知 kind 或非法引用安全降级为不可点灰标，绝不假装成功。
 */
export function CodeRefInlinePill({ payload }: { payload: InlineCodeRefPayload }) {
  const { isDark, colors } = useAppTheme();
  const viewer = useLocalCodeRefViewer();
  const styles = useMemo(() => createPillStyles(isDark, colors), [isDark, colors]);

  if (payload.status === 'degraded') {
    return (
      <Text
        style={styles.degradedPill}
        accessibilityRole="text"
        accessibilityLabel={payload.label}
        accessibilityState={{ disabled: true }}
        testID={`code-ref-pill-degraded-${payload.reason}`}
      >
        {`\u00A0${payload.label}\u00A0`}
      </Text>
    );
  }

  const { ref } = payload;
  const label = formatCodeRefLabel(ref);
  const fullTarget = `${ref.path}:${formatCodeRefRange(ref.lineStart, ref.lineEnd)}`;
  const canOpen = Boolean(viewer && typeof viewer.openCodeRef === 'function');

  return (
    <Text
      style={[styles.inlinePill, !canOpen && styles.inlinePillPassive]}
      onPress={canOpen ? () => viewer!.openCodeRef(ref) : undefined}
      accessibilityRole={canOpen ? 'button' : 'text'}
      accessibilityLabel={`打开代码 ${fullTarget}`}
      accessibilityHint={canOpen ? '点击查看目标设备代码行' : undefined}
      accessibilityState={canOpen ? undefined : { disabled: true }}
      testID="code-ref-pill"
    >
      {`\u00A0</>\u00A0${label}\u00A0`}
    </Text>
  );
}

/**
 * 块级代码片段卡片（对齐 Web/Desktop CodeClipCard.jsx）：
 *  - 头部显示 `</>` 图标 + `文件名:行号` + 语言徽标 + 可点击箭头
 *  - 正文为带行号栏的轻量高亮等宽代码块，支持横向滚动
 *  - 整卡可点打开完整代码查看器（查看上下文 / 设备状态 / 复制）
 */
export function CodeClipCard({ refData }: { refData: LocalFileLinesRef }) {
  const { isDark, colors } = useAppTheme();
  const viewer = useLocalCodeRefViewer();
  const styles = useMemo(() => createCardStyles(isDark, colors), [isDark, colors]);
  const tokenColors = useMemo(() => getCodeTokenColors(isDark, colors), [isDark, colors]);

  const label = formatCodeRefLabel(refData);
  const fullTarget = `${refData.path}:${formatCodeRefRange(refData.lineStart, refData.lineEnd)}`;
  const { ext, lang } = codeRefLanguageFromPath(refData.path);
  const body = String(refData.excerpt ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '');
  const allLines = body.split('\n');
  const linesTruncatedCount = Math.max(0, allLines.length - MAX_CARD_LINES);
  const lines = linesTruncatedCount > 0 ? allLines.slice(0, MAX_CARD_LINES) : allLines;
  const startNo = Number.isFinite(refData.lineStart) ? refData.lineStart : 1;
  const maxLineNo = startNo + lines.length - 1;
  const gutterWidth = Math.max(30, String(maxLineNo).length * 8 + 12);
  const canOpen = Boolean(viewer && typeof viewer.openCodeRef === 'function');

  return (
    <Pressable
      onPress={canOpen ? () => viewer!.openCodeRef(refData) : undefined}
      disabled={!canOpen}
      style={({ pressed }) => [styles.card, pressed && canOpen && styles.cardPressed]}
      accessibilityRole={canOpen ? 'button' : 'text'}
      accessibilityLabel={`打开代码 ${fullTarget}`}
      accessibilityHint={canOpen ? '点击查看完整代码与设备信息' : undefined}
      accessibilityState={canOpen ? undefined : { disabled: true }}
      testID="code-clip-card"
    >
      <View style={styles.header}>
        <Ionicons name="code-slash-outline" size={13} color={colors.textMuted} />
        <Text style={styles.headerLabel} numberOfLines={1} ellipsizeMode="middle">
          {label}
        </Text>
        <View style={styles.headerRight}>
          {lang ? (
            <View style={styles.langBadge}>
              <Text style={styles.langBadgeText}>{lang}</Text>
            </View>
          ) : null}
          {canOpen ? (
            <Ionicons name="chevron-forward" size={14} color={colors.textMuted} />
          ) : null}
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.bodyScroll}
        contentContainerStyle={styles.bodyContent}
      >
        <View>
          {lines.map((line, idx) => {
            const lineNo = startNo + idx;
            const clipped = clipDisplayCodeLine(line, MAX_CARD_LINE_CHARS);
            const tokens = tokenizeCodeLine(clipped.text, ext);
            return (
              <View key={lineNo} style={styles.codeRow}>
                <Text style={[styles.gutterText, { width: gutterWidth }]} accessible={false}>
                  {lineNo}
                </Text>
                <Text style={styles.codeText}>
                  {tokens.map((tok, ti) => (
                    <Text
                      key={ti}
                      style={[
                        { color: tokenColors[tok.kind] },
                        tok.kind === 'com' && styles.tokCom,
                        tok.kind === 'kw' && styles.tokKw,
                      ]}
                    >
                      {tok.text}
                    </Text>
                  ))}
                  {clipped.clipped ? (
                    <Text style={styles.clippedSuffix}>
                      {` …（本行共 ${clipped.originalLength} 字符，已截断）`}
                    </Text>
                  ) : null}
                  {line.length === 0 ? ' ' : null}
                </Text>
              </View>
            );
          })}
          {linesTruncatedCount > 0 ? (
            <Text style={styles.cardMoreHint}>
              {`… 另有 ${linesTruncatedCount} 行未展开，点击查看`}
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </Pressable>
  );
}

function createPillStyles(isDark: boolean, c: AppColors) {
  return StyleSheet.create({
    inlinePill: {
      fontFamily: MONO_FONT,
      fontSize: 12.5,
      color: c.textBody,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(17, 24, 39, 0.08)',
    },
    inlinePillPassive: {
      opacity: 0.78,
    },
    degradedPill: {
      fontFamily: MONO_FONT,
      fontSize: 12,
      color: c.textMuted,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(17, 24, 39, 0.04)',
    },
  });
}

function createCardStyles(isDark: boolean, c: AppColors) {
  const cardBg = isDark ? '#1c1c1f' : '#f7f8fa';
  const headerBg = isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(17, 24, 39, 0.04)';
  const cardBorder = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(17, 24, 39, 0.12)';
  const divider = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(17, 24, 39, 0.08)';

  return StyleSheet.create({
    card: {
      width: '100%',
      marginVertical: 6,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: cardBorder,
      backgroundColor: cardBg,
      overflow: 'hidden',
    },
    cardPressed: {
      opacity: 0.86,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 7,
      backgroundColor: headerBg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: divider,
    },
    headerLabel: {
      flex: 1,
      fontFamily: MONO_FONT,
      fontSize: 12,
      fontWeight: '500',
      color: c.textBody,
    },
    headerRight: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    langBadge: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(17, 24, 39, 0.08)',
    },
    langBadgeText: {
      fontFamily: MONO_FONT,
      fontSize: 10.5,
      color: c.textMuted,
    },
    bodyScroll: {
      maxHeight: 260,
    },
    bodyContent: {
      paddingVertical: 8,
      paddingRight: 12,
    },
    codeRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
    },
    gutterText: {
      fontFamily: MONO_FONT,
      fontSize: 11.5,
      lineHeight: 18,
      textAlign: 'right',
      paddingRight: 8,
      borderRightWidth: StyleSheet.hairlineWidth,
      borderRightColor: divider,
      marginRight: 10,
      color: c.textMuted,
      opacity: 0.65,
    },
    codeText: {
      fontFamily: MONO_FONT,
      fontSize: 11.5,
      lineHeight: 18,
      color: c.textBody,
    },
    tokCom: {
      fontStyle: 'italic',
    },
    tokKw: {
      fontWeight: '600',
    },
    clippedSuffix: {
      color: c.textMuted,
      fontStyle: 'italic',
    },
    cardMoreHint: {
      paddingLeft: 10,
      paddingTop: 4,
      fontSize: 11,
      color: c.textMuted,
    },
  });
}
