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
  classifyLocalFileKind,
  clipDisplayCodeLine,
  codeRefBasename,
  codeRefLanguageFromPath,
  formatByteSize,
  formatCodeRefLabel,
  formatCodeRefRange,
  formatCodeRefReadErrorMessage,
  isLikelyBinaryContent,
  MAX_DISPLAY_LINE_CHARS,
  MAX_VIEWER_LINES,
  MAX_VIEWER_TOTAL_CHARS,
  parseLocalReadResult,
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
const MAX_COPY_CHARS = 100_000;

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
      totalBytes: number | null;
      truncated: boolean;
      reachedHeadLimit: boolean;
      truncatedBoundaryLineNo: number | null;
      metadataTrusted: boolean;
      boundaryUnknown: boolean;
      warningMessage: string | null;
    }
  | {
      status: 'error';
      reason: CodeRefErrorReason;
      message: string;
    };

function buildSessionIdentity(session: Session | null): string {
  if (!session) return '';
  return `${session.user_id}\0${session.server_base_url}\0${session.access_token}`;
}

function computeInitialWindow(ref: LocalFileLinesRef): { offset: number; limit: number } {
  const targetSpan = ref.lineEnd - ref.lineStart + 1;
  if (targetSpan >= MAX_VIEWER_LINES) {
    // 超大引用区间：从目标起始行起展示最多 MAX_VIEWER_LINES 行，避免卡死移动端
    return { offset: ref.lineStart, limit: MAX_VIEWER_LINES };
  }
  const offset = Math.max(1, ref.lineStart - CONTEXT_BEFORE);
  const rawLimit = ref.lineEnd - offset + 1 + CONTEXT_AFTER;
  const limit = Math.min(MAX_VIEWER_LINES, Math.max(targetSpan, rawLimit));
  return { offset, limit };
}

/** 限制总渲染行数与总字符预算，防止超长单行/大响应冻结主线程。 */
function applyViewerRenderBudget(rawLines: string[]): {
  lines: string[];
  budgetClipped: boolean;
  hasClippedLine: boolean;
} {
  const out: string[] = [];
  let charBudget = 0;
  let budgetClipped = false;
  let hasClippedLine = false;
  const maxRows = Math.min(rawLines.length, MAX_VIEWER_LINES);
  if (rawLines.length > MAX_VIEWER_LINES) budgetClipped = true;

  for (let i = 0; i < maxRows; i += 1) {
    const line = rawLines[i];
    const effectiveLen = Math.min(line.length, MAX_DISPLAY_LINE_CHARS);
    if (line.length > MAX_DISPLAY_LINE_CHARS) hasClippedLine = true;
    if (out.length > 0 && charBudget + effectiveLen > MAX_VIEWER_TOTAL_CHARS) {
      budgetClipped = true;
      break;
    }
    out.push(line);
    charBudget += effectiveLen + 1;
  }

  return { lines: out, budgetClipped, hasClippedLine };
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
  const sessionIdentity = buildSessionIdentity(activeSession);

  const [activeRef, setActiveRef] = useState<LocalFileLinesRef | null>(null);
  const [loadState, setLoadState] = useState<LoadState>({ status: 'idle' });
  const [deviceInfo, setDeviceInfo] = useState<CodeRefDeviceInfo | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'path' | 'code' | null>(null);

  const reqNonceRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSessionIdentityRef = useRef(sessionIdentity);
  const prevSessionIdentityRef = useRef(sessionIdentity);
  activeSessionIdentityRef.current = sessionIdentity;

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

  const resetViewerState = useCallback(() => {
    cancelInFlight();
    setActiveRef(null);
    setLoadState({ status: 'idle' });
    setDeviceInfo(null);
    setCopiedTarget(null);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [cancelInFlight]);

  // 登出或切换账号/凭证时立即中止在途请求并清空已显示代码，防止旧账号数据泄漏到新账号或登出态。
  useEffect(() => {
    if (prevSessionIdentityRef.current !== sessionIdentity) {
      prevSessionIdentityRef.current = sessionIdentity;
      resetViewerState();
    }
  }, [resetViewerState, sessionIdentity]);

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
      const capturedSessionIdentity = activeSessionIdentityRef.current;

      // 读前按扩展名拦截明确媒体/二进制（与 Web cocoderFileKind.js 同口径，避免执行端无谓读取并按 UTF-8 乱码解码）
      const fileKind = classifyLocalFileKind(ref.path);
      if (fileKind !== 'text') {
        setLoadState({
          status: 'error',
          reason: 'unsupported-kind',
          message: formatCodeRefReadErrorMessage(ref.path, 'unsupported-kind'),
        });
        return;
      }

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

      const safeLimit = Math.max(1, Math.min(MAX_VIEWER_LINES, Math.floor(limit)));
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      abortRef.current = controller;
      setLoadState({ status: 'loading', windowStart: offset, limit: safeLimit });

      effectiveReadFile({
        deviceId: ref.deviceId,
        path: ref.path,
        offset,
        limit: safeLimit,
        signal: controller?.signal,
      })
        .then((res) => {
          if (
            reqNonceRef.current !== nonce ||
            activeSessionIdentityRef.current !== capturedSessionIdentity
          ) {
            return;
          }
          if (res.kind === 'image' || res.kind === 'binary') {
            setLoadState({
              status: 'error',
              reason: 'unsupported-kind',
              message: formatCodeRefReadErrorMessage(ref.path, 'unsupported-kind'),
            });
            return;
          }

          const parsed = parseLocalReadResult(res, offset, safeLimit);
          if (isLikelyBinaryContent(parsed.strippedContent)) {
            setLoadState({
              status: 'error',
              reason: 'unsupported-kind-heuristic',
              message: formatCodeRefReadErrorMessage(ref.path, 'unsupported-kind-heuristic'),
            });
            return;
          }

          const actualStart = parsed.actualStartLine;
          const rawLines = parsed.lines;
          const fileName = codeRefBasename(ref.path) || '该文件';

          // 1. 仅当元信息可信（或确实 0 行返回）时，才按 totalLines 判定目标行号越界；元信息矛盾但正文非空时优先保留可见可复制
          if (
            res.totalLines !== null &&
            (parsed.metadataTrusted || rawLines.length === 0) &&
            ref.lineStart > res.totalLines
          ) {
            setLoadState({
              status: 'error',
              reason: 'out-of-range',
              message: `无法定位「${fileName}」第 ${ref.lineStart} 行：超出文件总行数（共 ${res.totalLines} 行）`,
            });
            return;
          }

          const lastFetchedLine =
            rawLines.length > 0 ? actualStart + rawLines.length - 1 : actualStart - 1;

          // 2. 真实执行端 local_read_file 仅读取前 max_bytes（默认 200KB）：
          //    若大文件截断导致目标行根本不可达，必须诚实报错（元信息不可信但正文非空时不丢弃原始正文）
          if (
            res.truncated &&
            (rawLines.length === 0 || (parsed.metadataTrusted && lastFetchedLine < ref.lineStart))
          ) {
            const sizePart = formatByteSize(res.totalBytes);
            const totalPart = res.totalLines !== null ? `共 ${res.totalLines} 行` : '';
            const metaDesc = [sizePart, totalPart].filter(Boolean).join('，');
            setLoadState({
              status: 'error',
              reason: 'file-too-large-unreachable',
              message: metaDesc
                ? `无法定位「${fileName}」第 ${ref.lineStart} 行：文件过大（${metaDesc}），超出远端单次读取字节上限`
                : `无法定位「${fileName}」第 ${ref.lineStart} 行：文件过大，超出远端单次读取字节上限`,
            });
            return;
          }

          // 3. 非截断且真实返回 0 行（注意：单空行 content="" 但 returned_lines=1 会保留为 [""]，绝不误判为空文件）
          if (rawLines.length === 0) {
            setLoadState({
              status: 'error',
              reason: 'out-of-range',
              message: parsed.metadataTrusted
                ? `「${fileName}」目标行区间无返回行（文件为空或超出范围）`
                : `「${fileName}」返回内容为空，且远端行数元信息缺失或不可信，无法确认空行与边界`,
            });
            return;
          }

          const { lines, budgetClipped, hasClippedLine } = applyViewerRenderBudget(rawLines);
          const lastDisplayedLine = actualStart + lines.length - 1;
          const reachedHeadLimit = parsed.hitByteCutBoundary;
          const boundaryLineNo = parsed.truncatedBoundaryLineNo;

          const warnings: string[] = [];
          if (!parsed.metadataTrusted) {
            warnings.push(
              '远端返回的行数元信息缺失或与正文矛盾，已原样保留全部返回内容（未移除疑似尾注与空行），行号与截断边界未知',
            );
          } else if (
            boundaryLineNo !== null &&
            boundaryLineNo >= ref.lineStart &&
            boundaryLineNo <= ref.lineEnd
          ) {
            if (boundaryLineNo < ref.lineEnd) {
              warnings.push(
                `文件超出远端单次读取字节上限：第 ${boundaryLineNo} 行位于字节截断边界可能不完整，第 ${boundaryLineNo + 1}-${ref.lineEnd} 行无法读取`,
              );
            } else {
              warnings.push(
                `文件超出远端单次读取字节上限：第 ${boundaryLineNo} 行位于字节截断边界，可能仅为截断半行（内容不完整）`,
              );
            }
          } else if (res.truncated && lastFetchedLine < ref.lineEnd) {
            warnings.push(
              `文件过大，第 ${lastFetchedLine + 1}-${ref.lineEnd} 行超出远端读取字节上限，仅展示已读到的部分`,
            );
          }
          if (ref.lineEnd - ref.lineStart + 1 > MAX_VIEWER_LINES || budgetClipped) {
            warnings.push(
              `为保证流畅，当前同屏最多展示 ${MAX_VIEWER_LINES} 行 / ${Math.round(MAX_VIEWER_TOTAL_CHARS / 1000)}K 字符（当前第 ${actualStart}-${lastDisplayedLine} 行）`,
            );
          }
          if (hasClippedLine) {
            warnings.push(`部分超长行已按 ${MAX_DISPLAY_LINE_CHARS} 字符截断显示`);
          }

          setLoadState({
            status: 'loaded',
            windowStart: actualStart,
            limit: safeLimit,
            lines,
            totalLines: parsed.metadataTrusted ? res.totalLines : null,
            totalBytes: res.totalBytes,
            truncated: res.truncated,
            reachedHeadLimit,
            truncatedBoundaryLineNo: boundaryLineNo,
            metadataTrusted: parsed.metadataTrusted,
            boundaryUnknown: parsed.boundaryUnknown,
            warningMessage: warnings.length > 0 ? warnings.join('；') : null,
          });
        })
        .catch((err: unknown) => {
          if (
            reqNonceRef.current !== nonce ||
            activeSessionIdentityRef.current !== capturedSessionIdentity
          ) {
            return;
          }
          if (
            err &&
            typeof err === 'object' &&
            'name' in err &&
            (err as { name?: unknown }).name === 'AbortError'
          ) {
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
    (deviceId: string, nonce: number, capturedSessionIdentity: string) => {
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
          if (
            reqNonceRef.current !== nonce ||
            activeSessionIdentityRef.current !== capturedSessionIdentity
          ) {
            return;
          }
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
      fetchDeviceMeta(validated.deviceId, reqNonceRef.current, activeSessionIdentityRef.current);
    },
    [fetchDeviceMeta, fetchWindow],
  );

  const closeCodeRef = useCallback(() => {
    resetViewerState();
  }, [resetViewerState]);

  const handleCopy = useCallback((kind: 'path' | 'code', text: string) => {
    if (!text) return;
    Clipboard.setString(text.length > MAX_COPY_CHARS ? text.slice(0, MAX_COPY_CHARS) : text);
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
          const nextLimit = Math.min(MAX_VIEWER_LINES, loadState.limit + added);
          fetchWindow(activeRef, nextStart, nextLimit);
        }}
        onExpandAfter={() => {
          if (!activeRef || loadState.status !== 'loaded') return;
          const nextLimit = Math.min(MAX_VIEWER_LINES, loadState.limit + EXPAND_STEP);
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
      if (!loadState.metadataTrusted) {
        return loadState.lines.join('\n');
      }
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

  const canExpandBefore =
    loadState.status === 'loaded' &&
    loadState.windowStart > 1 &&
    loadState.limit < MAX_VIEWER_LINES;
  const canExpandAfter =
    loadState.status === 'loaded' &&
    !loadState.reachedHeadLimit &&
    !(loadState.boundaryUnknown && loadState.truncated) &&
    loadState.limit < MAX_VIEWER_LINES &&
    (loadState.totalLines !== null
      ? loadState.windowStart + loadState.lines.length - 1 < loadState.totalLines
      : loadState.lines.length >= loadState.limit);

  const snapshotLines =
    refData.excerpt && refData.excerpt.length > 0
      ? refData.excerpt
          .replace(/\r\n/g, '\n')
          .replace(/\n$/, '')
          .split('\n')
          .slice(0, MAX_VIEWER_LINES)
      : null;

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={onClose}
    >
      <View style={styles.root} testID="local-code-ref-viewer">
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
              {loadState.reason !== 'unsupported-kind' &&
              loadState.reason !== 'unsupported-kind-heuristic' ? (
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
              ) : null}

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
              {loadState.warningMessage ? (
                <View
                  style={styles.noticeBanner}
                  accessibilityRole="alert"
                  testID="code-ref-warning"
                >
                  <Ionicons name="information-circle-outline" size={16} color={colors.textSecondary} />
                  <Text style={styles.noticeText}>{loadState.warningMessage}</Text>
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
                  truncatedBoundaryLineNo={loadState.truncatedBoundaryLineNo}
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

              {loadState.truncated && !loadState.warningMessage ? (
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
  truncatedBoundaryLineNo,
  ext,
  tokenColors,
  styles,
}: {
  lines: string[];
  startLine: number;
  highlightStart: number;
  highlightEnd: number;
  truncatedBoundaryLineNo?: number | null;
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
          const isTruncatedBoundary = truncatedBoundaryLineNo === lineNo;
          const clipped = clipDisplayCodeLine(line, MAX_DISPLAY_LINE_CHARS);
          const tokens = tokenizeCodeLine(clipped.text, ext);
          return (
            <View
              key={lineNo}
              style={[
                styles.codeRow,
                isTarget && styles.codeRowHighlighted,
                isTruncatedBoundary && styles.codeRowTruncatedBoundary,
              ]}
              testID={
                isTruncatedBoundary
                  ? `code-ref-line-truncated-${lineNo}`
                  : isTarget
                    ? `code-ref-line-highlighted-${lineNo}`
                    : `code-ref-line-${lineNo}`
              }
            >
              <Text
                style={[
                  styles.gutterText,
                  { width: gutterWidth },
                  isTarget && styles.gutterTextHighlighted,
                ]}
              >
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
                {clipped.clipped ? (
                  <Text style={styles.clippedSuffix}>
                    {` …（本行共 ${clipped.originalLength} 字符，已截断显示）`}
                  </Text>
                ) : null}
                {isTruncatedBoundary ? (
                  <Text style={styles.truncatedBoundarySuffix}>
                    {' （处于远端字节截断边界，本行可能不完整）'}
                  </Text>
                ) : null}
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
    codeRowTruncatedBoundary: {
      borderLeftColor: c.danger,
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
    clippedSuffix: {
      color: c.textMuted,
      fontStyle: 'italic',
    },
    truncatedBoundarySuffix: {
      color: c.danger,
      fontStyle: 'italic',
    },
  });
}
