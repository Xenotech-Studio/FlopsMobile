import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {
  getLocalExecutorDevices,
  readCocoderFile,
  type CocoderReadFileResult,
  type Session,
} from '../../api';
import { useOptionalSession } from '../../context/SessionContext';
import { useAppTheme } from '../../context/ThemeContext';
import type { AppColors } from '../../theme/appColors';
import {
  classifyCodeRefReadError,
  codeRefLanguageFromPath,
  formatCodeRefLabel,
  formatCodeRefRange,
  formatCodeRefReadErrorMessage,
  stripLocalReadNavTail,
  tokenizeCodeLine,
  validateLocalFileLinesRef,
  type CodeRefErrorReason,
  type HighlightTokenKind,
  type LocalFileLinesRef,
} from '../../chat/assistantCodeRefs';
import {
  getCodeTokenColors,
  LocalCodeRefViewerContext,
  type LocalCodeRefViewerContextValue,
} from './LocalCodeRefContext';

const MONO_FONT = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });
const CONTEXT_BEFORE = 15;
const CONTEXT_AFTER = 25;
const EXPAND_STEP = 40;
const MAX_FETCH_LIMIT = 400;

export type CodeRefDeviceInfo = {
  deviceId: string;
  deviceName?: string;
  online?: boolean;
};

export type CodeRefReadFileFn = (params: {
  deviceId: string;
  path: string;
  offset: number;
  limit: number;
  signal?: AbortSignal;
}) => Promise<CocoderReadFileResult>;

export type CodeRefListDevicesFn = () => Promise<CodeRefDeviceInfo[]>;

type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; windowStart: number; limit: number }
  | {
      status: 'loaded';
      windowStart: number;
      limit: number;
      lines: string[];
      totalLines: number | null;
      truncated: boolean;
      outOfRangeMessage: string | null;
    }
  | {
      status: 'error';
      reason: CodeRefErrorReason;
      message: string;
    };

function computeInitialWindow(ref: LocalFileLinesRef): { offset: number; limit: number } {
  const offset = Math.max(1, ref.lineStart - CONTEXT_BEFORE);
  const targetSpan = ref.lineEnd - ref.lineStart + 1;
  const rawLimit = ref.lineEnd - offset + 1 + CONTEXT_AFTER;
  const limit = Math.min(MAX_FETCH_LIMIT, Math.max(targetSpan, rawLimit));
  return { offset, limit };
}

export type LocalCodeRefViewerProviderProps = {
  children: React.ReactNode;
  /** 可选注入：供测试或隔离模拟器合成数据验证用，默认走真实 session + `/api/cocoder/read_file`。 */
  readFile?: CodeRefReadFileFn;
  /** 可选注入：设备名称/在线状态查询，默认走 `GET /api/local_executor/devices`。 */
  listDevices?: CodeRefListDevicesFn;
  /** 可选注入 session 覆盖（缺省从 SessionContext 读取）。 */
  sessionOverride?: Session | null;
};

export function LocalCodeRefViewerProvider({
  children,
  readFile,
  listDevices,
  sessionOverride,
}: LocalCodeRefViewerProviderProps) {
  const sessionCtx = useOptionalSession();
  const activeSession = sessionOverride !== undefined ? sessionOverride : (sessionCtx?.session ?? null);

  const [activeRef, setActiveRef] = useState<LocalFileLinesRef | null>(null);
  const [loadState, setLoadState] = useState<LoadState>({ status: 'idle' });
  const [deviceInfo, setDeviceInfo] = useState<CodeRefDeviceInfo | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'path' | 'code' | null>(null);

  const reqNonceRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelInFlight = useCallback(() => {
    reqNonceRef.current += 1;
    if (abortRef.current) {
      try {
        abortRef.current.abort();
      } catch {
        // ignore abort error
      }
      abortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelInFlight();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [cancelInFlight]);

  const fetchWindow = useCallback(
    (ref: LocalFileLinesRef, offset: number, limit: number) => {
      cancelInFlight();
      const nonce = reqNonceRef.current;

      const effectiveReadFile: CodeRefReadFileFn | null = readFile
        ? readFile
        : activeSession
          ? (p) => readCocoderFile(activeSession, p)
          : null;

      if (!effectiveReadFile) {
        setLoadState({
          status: 'error',
          reason: 'unauthenticated',
          message: formatCodeRefReadErrorMessage(ref.path, 'unauthenticated'),
        });
        return;
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abortRef.current = controller;
      setLoadState({ status: 'loading', windowStart: offset, limit });

      effectiveReadFile({
        deviceId: ref.deviceId,
        path: ref.path,
        offset,
        limit,
        signal: controller?.signal,
      })
        .then((res) => {
          if (reqNonceRef.current !== nonce) return;
          if (res.kind === 'image') {
            setLoadState({
              status: 'error',
              reason: 'unsupported-kind',
              message: formatCodeRefReadErrorMessage(ref.path, 'unsupported-kind'),
            });
            return;
          }
          const stripped = stripLocalReadNavTail(res.content);
          const normalized = stripped.replace(/\r\n/g, '\n').replace(/\n$/, '');
          const lines = normalized.length > 0 ? normalized.split('\n') : [];
          let outOfRangeMessage: string | null = null;
          if (res.totalLines !== null && ref.lineStart > res.totalLines) {
            outOfRangeMessage = `目标行号（第 ${ref.lineStart} 行）超出文件总行数（共 ${res.totalLines} 行）`;
          } else if (lines.length === 0) {
            outOfRangeMessage = '目标行区间暂无内容或文件为空';
          }
          setLoadState({
            status: 'loaded',
            windowStart: offset,
            limit,
            lines,
            totalLines: res.totalLines,
            truncated: res.truncated,
            outOfRangeMessage,
          });
        })
        .catch((err: unknown) => {
          if (reqNonceRef.current !== nonce) return;
          if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError') {
            return;
          }
          const reason = classifyCodeRefReadError(err);
          setLoadState({
            status: 'error',
            reason,
            message: formatCodeRefReadErrorMessage(ref.path, reason),
          });
        });
    },
    [activeSession, cancelInFlight, readFile],
  );

  const fetchDeviceMeta = useCallback(
    (deviceId: string, nonce: number) => {
      const loader: CodeRefListDevicesFn | null = listDevices
        ? listDevices
        : activeSession
          ? async () => {
              const res = await getLocalExecutorDevices(activeSession);
              const rows = Array.isArray(res?.devices) ? res.devices : [];
              return rows.map((d) => ({
                deviceId: String(d.device_id || ''),
                deviceName: typeof d.device_name === 'string' ? d.device_name : undefined,
                online: typeof d.online === 'boolean' ? d.online : undefined,
              }));
            }
          : null;
      if (!loader) return;
      loader()
        .then((devices) => {
          if (reqNonceRef.current !== nonce) return;
          const hit = devices.find((d) => d.deviceId === deviceId);
          if (hit) setDeviceInfo(hit);
        })
        .catch(() => {
          // 设备列表仅为辅助展示，失败不影响主流程
        });
    },
    [activeSession, listDevices],
  );

  const openCodeRef = useCallback(
    (rawRef: LocalFileLinesRef) => {
      const validated = validateLocalFileLinesRef(rawRef);
      if (!validated) return;
      setActiveRef(validated);
      setDeviceInfo({ deviceId: validated.deviceId });
      setCopiedTarget(null);
      const { offset, limit } = computeInitialWindow(validated);
      fetchWindow(validated, offset, limit);
      fetchDeviceMeta(validated.deviceId, reqNonceRef.current);
    },
    [fetchDeviceMeta, fetchWindow],
  );

  const closeCodeRef = useCallback(() => {
    cancelInFlight();
    setActiveRef(null);
    setLoadState({ status: 'idle' });
    setDeviceInfo(null);
    setCopiedTarget(null);
  }, [cancelInFlight]);

  const handleCopy = useCallback((kind: 'path' | 'code', text: string) => {
    if (!text) return;
    Clipboard.setString(text);
    setCopiedTarget(kind);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedTarget(null), 1500);
  }, []);

  const contextValue = useMemo<LocalCodeRefViewerContextValue>(
    () => ({ openCodeRef, closeCodeRef }),
    [openCodeRef, closeCodeRef],
  );

  return (
    <LocalCodeRefViewerContext.Provider value={contextValue}>
      {children}
      <LocalCodeRefViewerModal
        refData={activeRef}
        loadState={loadState}
        deviceInfo={deviceInfo}
        copiedTarget={copiedTarget}
        onClose={closeCodeRef}
        onRetry={() => {
          if (!activeRef) return;
          const { offset, limit } = computeInitialWindow(activeRef);
          fetchWindow(activeRef, offset, limit);
        }}
        onExpandBefore={() => {
          if (!activeRef || loadState.status !== 'loaded') return;
          const nextStart = Math.max(1, loadState.windowStart - EXPAND_STEP);
          const added = loadState.windowStart - nextStart;
          if (added <= 0) return;
          const nextLimit = Math.min(MAX_FETCH_LIMIT, loadState.limit + added);
          fetchWindow(activeRef, nextStart, nextLimit);
        }}
        onExpandAfter={() => {
          if (!activeRef || loadState.status !== 'loaded') return;
          const nextLimit = Math.min(MAX_FETCH_LIMIT, loadState.limit + EXPAND_STEP);
          if (nextLimit === loadState.limit) return;
          fetchWindow(activeRef, loadState.windowStart, nextLimit);
        }}
        onCopy={handleCopy}
      />
    </LocalCodeRefViewerContext.Provider>
  );
}

type ModalProps = {
  refData: LocalFileLinesRef | null;
  loadState: LoadState;
  deviceInfo: CodeRefDeviceInfo | null;
  copiedTarget: 'path' | 'code' | null;
  onClose: () => void;
  onRetry: () => void;
  onExpandBefore: () => void;
  onExpandAfter: () => void;
  onCopy: (kind: 'path' | 'code', text: string) => void;
};

function LocalCodeRefViewerModal({
  refData,
  loadState,
  deviceInfo,
  copiedTarget,
  onClose,
  onRetry,
  onExpandBefore,
  onExpandAfter,
  onCopy,
}: ModalProps) {
  const { isDark, colors } = useAppTheme();
  const styles = useMemo(() => createViewerStyles(isDark, colors), [isDark, colors]);
  const tokenColors = useMemo(() => getCodeTokenColors(isDark, colors), [isDark, colors]);

  if (!refData) return null;

  const label = formatCodeRefLabel(refData);
  const rangeText = formatCodeRefRange(refData.lineStart, refData.lineEnd);
  const { ext, lang } = codeRefLanguageFromPath(refData.path);
  const deviceLabel =
    deviceInfo?.deviceName && deviceInfo.deviceName.trim()
      ? `${deviceInfo.deviceName.trim()} (${refData.deviceId})`
      : refData.deviceId;

  const copyableCode = (() => {
    if (loadState.status === 'loaded' && loadState.lines.length > 0) {
      const selected: string[] = [];
      loadState.lines.forEach((line, idx) => {
        const lineNo = loadState.windowStart + idx;
        if (lineNo >= refData.lineStart && lineNo <= refData.lineEnd) {
          selected.push(line);
        }
      });
      return selected.length > 0 ? selected.join('\n') : loadState.lines.join('\n');
    }
    if (refData.excerpt) return refData.excerpt.replace(/\n$/, '');
    return '';
  })();

  const canExpandBefore = loadState.status === 'loaded' && loadState.windowStart > 1;
  const canExpandAfter =
    loadState.status === 'loaded' &&
    loadState.limit < MAX_FETCH_LIMIT &&
    (loadState.totalLines !== null
      ? loadState.windowStart + loadState.lines.length - 1 < loadState.totalLines
      : loadState.lines.length >= loadState.limit);

  const snapshotLines =
    refData.excerpt && refData.excerpt.length > 0
      ? refData.excerpt.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
      : null;

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={onClose}
    >
      <View style={styles.root} testID="local-code-ref-viewer">
        {/* 顶栏 */}
        <View style={styles.header}>
          <View style={styles.headerTitleWrap}>
            <Ionicons name="code-slash-outline" size={16} color={colors.textSecondary} />
            <Text style={styles.headerTitle} numberOfLines={1} ellipsizeMode="middle">
              {label}
            </Text>
            {lang ? (
              <View style={styles.langBadge}>
                <Text style={styles.langBadgeText}>{lang}</Text>
              </View>
            ) : null}
          </View>
          <TouchableOpacity
            onPress={onClose}
            style={styles.closeBtn}
            accessibilityRole="button"
            accessibilityLabel="关闭代码查看器"
            testID="code-ref-viewer-close"
          >
            <Text style={styles.closeBtnText}>关闭</Text>
          </TouchableOpacity>
        </View>

        {/* 元信息 + 快捷操作 */}
        <View style={styles.metaBar}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text style={styles.pathText} selectable>
              {`${refData.path}:${rangeText}`}
            </Text>
          </ScrollView>
          <View style={styles.metaSubRow}>
            <View style={styles.deviceRow}>
              <Ionicons name="desktop-outline" size={13} color={colors.textMuted} />
              <Text style={styles.deviceText} numberOfLines={1}>
                {deviceLabel}
              </Text>
              {deviceInfo?.online === false ? (
                <View style={styles.offlineTag}>
                  <Text style={styles.offlineTagText}>离线</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.actionsRow}>
              <TouchableOpacity
                style={styles.metaActionBtn}
                onPress={() => onCopy('path', `${refData.path}:${rangeText}`)}
                accessibilityRole="button"
                accessibilityLabel="复制文件路径与行号"
                testID="code-ref-copy-path"
              >
                <Ionicons
                  name={copiedTarget === 'path' ? 'checkmark' : 'copy-outline'}
                  size={13}
                  color={colors.textSecondary}
                />
                <Text style={styles.metaActionText}>
                  {copiedTarget === 'path' ? '已复制路径' : '复制路径'}
                </Text>
              </TouchableOpacity>
              {copyableCode ? (
                <TouchableOpacity
                  style={styles.metaActionBtn}
                  onPress={() => onCopy('code', copyableCode)}
                  accessibilityRole="button"
                  accessibilityLabel="复制引用代码"
                  testID="code-ref-copy-code"
                >
                  <Ionicons
                    name={copiedTarget === 'code' ? 'checkmark' : 'document-text-outline'}
                    size={13}
                    color={colors.textSecondary}
                  />
                  <Text style={styles.metaActionText}>
                    {copiedTarget === 'code' ? '已复制代码' : '复制代码'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        </View>

        {/* 正文区 */}
        <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.bodyContent}>
          {loadState.status === 'loading' ? (
            <View style={styles.centerBox} testID="code-ref-loading">
              <ActivityIndicator size="small" color={colors.textSecondary} />
              <Text style={styles.loadingText}>正在从目标设备读取文件…</Text>
            </View>
          ) : null}

          {loadState.status === 'error' ? (
            <View style={styles.errorWrap}>
              <View style={styles.errorBanner} accessibilityRole="alert" testID="code-ref-error">
                <Ionicons name="alert-circle-outline" size={18} color={colors.danger} />
                <Text style={styles.errorText}>{loadState.message}</Text>
              </View>
              <TouchableOpacity
                style={styles.retryBtn}
                onPress={onRetry}
                accessibilityRole="button"
                accessibilityLabel="重新读取远端文件"
                testID="code-ref-retry"
              >
                <Ionicons name="refresh" size={14} color={colors.textPrimary} />
                <Text style={styles.retryBtnText}>重试</Text>
              </TouchableOpacity>

              {/* 若 card 带有历史回读快照，明确标注为「历史快照（非实时）」，绝不伪装成实时读取成功 */}
              {snapshotLines ? (
                <View style={styles.snapshotSection} testID="code-ref-cached-snapshot">
                  <Text style={styles.snapshotBannerText}>
                    已缓存的引用片段（历史快照，非设备实时内容）
                  </Text>
                  <CodeLinesTable
                    lines={snapshotLines}
                    startLine={refData.lineStart}
                    highlightStart={refData.lineStart}
                    highlightEnd={refData.lineEnd}
                    ext={ext}
                    tokenColors={tokenColors}
                    styles={styles}
                  />
                </View>
              ) : null}
            </View>
          ) : null}

          {loadState.status === 'loaded' ? (
            <View style={styles.loadedWrap} testID="code-ref-loaded">
              {loadState.outOfRangeMessage ? (
                <View style={styles.noticeBanner} accessibilityRole="alert">
                  <Ionicons name="information-circle-outline" size={16} color={colors.textSecondary} />
                  <Text style={styles.noticeText}>{loadState.outOfRangeMessage}</Text>
                </View>
              ) : null}

              {canExpandBefore ? (
                <TouchableOpacity
                  style={styles.expandBtn}
                  onPress={onExpandBefore}
                  accessibilityRole="button"
                  accessibilityLabel="向上加载更多上下文"
                  testID="code-ref-expand-before"
                >
                  <Text style={styles.expandBtnText}>向上展开更多行</Text>
                </TouchableOpacity>
              ) : null}

              {loadState.lines.length > 0 ? (
                <CodeLinesTable
                  lines={loadState.lines}
                  startLine={loadState.windowStart}
                  highlightStart={refData.lineStart}
                  highlightEnd={refData.lineEnd}
                  ext={ext}
                  tokenColors={tokenColors}
                  styles={styles}
                />
              ) : null}

              {canExpandAfter ? (
                <TouchableOpacity
                  style={styles.expandBtn}
                  onPress={onExpandAfter}
                  accessibilityRole="button"
                  accessibilityLabel="向下加载更多上下文"
                  testID="code-ref-expand-after"
                >
                  <Text style={styles.expandBtnText}>向下展开更多行</Text>
                </TouchableOpacity>
              ) : null}

              {loadState.truncated ? (
                <Text style={styles.truncatedHint}>文件内容较大，当前仅展示引用行附近片段</Text>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

function CodeLinesTable({
  lines,
  startLine,
  highlightStart,
  highlightEnd,
  ext,
  tokenColors,
  styles,
}: {
  lines: string[];
  startLine: number;
  highlightStart: number;
  highlightEnd: number;
  ext: string;
  tokenColors: Record<HighlightTokenKind, string>;
  styles: ReturnType<typeof createViewerStyles>;
}) {
  const maxLineNo = startLine + lines.length - 1;
  const gutterWidth = Math.max(36, String(maxLineNo).length * 9 + 14);

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator style={styles.codeScroll}>
      <View style={styles.codeContainer}>
        {lines.map((line, idx) => {
          const lineNo = startLine + idx;
          const isTarget = lineNo >= highlightStart && lineNo <= highlightEnd;
          const tokens = tokenizeCodeLine(line, ext);
          return (
            <View
              key={lineNo}
              style={[styles.codeRow, isTarget && styles.codeRowHighlighted]}
              testID={isTarget ? `code-ref-line-highlighted-${lineNo}` : `code-ref-line-${lineNo}`}
            >
              <Text style={[styles.gutterText, { width: gutterWidth }, isTarget && styles.gutterTextHighlighted]}>
                {lineNo}
              </Text>
              <Text style={styles.codeText} selectable>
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
                {line.length === 0 ? ' ' : null}
              </Text>
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

function createViewerStyles(isDark: boolean, c: AppColors) {
  const highlightBg = isDark ? 'rgba(96, 165, 250, 0.16)' : 'rgba(37, 99, 235, 0.10)';
  const highlightBar = isDark ? '#60a5fa' : '#2563eb';
  const codeBg = isDark ? '#161618' : '#f8fafc';

  return StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: c.background,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingTop: Platform.OS === 'ios' ? 16 : 12,
      paddingBottom: 12,
      backgroundColor: c.headerBarBackground,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      gap: 12,
    },
    headerTitleWrap: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minWidth: 0,
    },
    headerTitle: {
      flexShrink: 1,
      fontFamily: MONO_FONT,
      fontSize: 14,
      fontWeight: '600',
      color: c.textPrimary,
    },
    langBadge: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: c.surfaceMuted,
    },
    langBadgeText: {
      fontFamily: MONO_FONT,
      fontSize: 11,
      color: c.textMuted,
    },
    closeBtn: {
      paddingHorizontal: 6,
      paddingVertical: 4,
    },
    closeBtnText: {
      fontSize: 15,
      fontWeight: '500',
      color: c.textPrimary,
    },
    metaBar: {
      paddingHorizontal: 16,
      paddingVertical: 10,
      backgroundColor: c.backgroundSecondary,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      gap: 8,
    },
    pathText: {
      fontFamily: MONO_FONT,
      fontSize: 12,
      color: c.textSecondary,
    },
    metaSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
    },
    deviceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      flexShrink: 1,
    },
    deviceText: {
      fontSize: 12,
      color: c.textMuted,
      flexShrink: 1,
    },
    offlineTag: {
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: c.roseBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.roseBorder,
    },
    offlineTagText: {
      fontSize: 10,
      fontWeight: '600',
      color: c.danger,
    },
    actionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    metaActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 6,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    metaActionText: {
      fontSize: 12,
      color: c.textSecondary,
      fontWeight: '500',
    },
    bodyScroll: {
      flex: 1,
    },
    bodyContent: {
      padding: 12,
      paddingBottom: 36,
    },
    centerBox: {
      paddingVertical: 48,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 10,
    },
    loadingText: {
      fontSize: 13,
      color: c.textMuted,
    },
    errorWrap: {
      gap: 12,
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
      padding: 12,
      borderRadius: 10,
      backgroundColor: c.roseBg,
      borderWidth: 1,
      borderColor: c.roseBorder,
    },
    errorText: {
      flex: 1,
      fontSize: 13,
      lineHeight: 19,
      color: c.dangerTextDark,
    },
    retryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 8,
      backgroundColor: c.surfaceMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    retryBtnText: {
      fontSize: 13,
      fontWeight: '500',
      color: c.textPrimary,
    },
    snapshotSection: {
      marginTop: 8,
      gap: 8,
    },
    snapshotBannerText: {
      fontSize: 12,
      color: c.textMuted,
      fontWeight: '500',
    },
    loadedWrap: {
      gap: 10,
    },
    noticeBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      padding: 10,
      borderRadius: 8,
      backgroundColor: c.surfaceMuted,
    },
    noticeText: {
      flex: 1,
      fontSize: 12,
      color: c.textSecondary,
    },
    expandBtn: {
      alignSelf: 'center',
      paddingHorizontal: 14,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: c.surfaceMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    expandBtnText: {
      fontSize: 12,
      color: c.textSecondary,
      fontWeight: '500',
    },
    truncatedHint: {
      textAlign: 'center',
      fontSize: 12,
      color: c.textMuted,
      marginTop: 4,
    },
    codeScroll: {
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: codeBg,
    },
    codeContainer: {
      minWidth: '100%',
      paddingVertical: 8,
    },
    codeRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingRight: 14,
      borderLeftWidth: 3,
      borderLeftColor: 'transparent',
    },
    codeRowHighlighted: {
      backgroundColor: highlightBg,
      borderLeftColor: highlightBar,
    },
    gutterText: {
      fontFamily: MONO_FONT,
      fontSize: 12,
      lineHeight: 20,
      textAlign: 'right',
      paddingRight: 10,
      color: c.textMuted,
      opacity: 0.72,
    },
    gutterTextHighlighted: {
      color: highlightBar,
      fontWeight: '700',
      opacity: 1,
    },
    codeText: {
      fontFamily: MONO_FONT,
      fontSize: 12,
      lineHeight: 20,
      color: c.textBody,
    },
    tokCom: {
      fontStyle: 'italic',
    },
    tokKw: {
      fontWeight: '600',
    },
  });
}
