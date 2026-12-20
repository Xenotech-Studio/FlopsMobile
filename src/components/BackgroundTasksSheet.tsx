/**
 * 对话页后台任务面板（Mobile BottomSheetModal，对齐 Web/Desktop BackgroundTasksPill + ExecutorTaskDetailModal 语义）。
 *
 * 复用真实数据源：
 *  - inbox SSE 归约的本对话 runningTasks（执行端任务 + 云端跨对话任务 + 外部等待/离线兜底）
 *  - GET /api/local_executor/devices
 *  - GET /api/local_executor/{device_id}/bg_tasks?running_only=true
 *  - GET /api/local_executor/{device_id}/bg_tasks/{task_id}?tail_bytes=16384
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  BottomSheetBackdrop,
  BottomSheetModal,
  BottomSheetScrollView,
} from '@gorhom/bottom-sheet';
import type { BottomSheetBackdropProps } from '@gorhom/bottom-sheet';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {
  getLocalExecutorBgTaskDetail,
  getLocalExecutorBgTasks,
  getLocalExecutorDevices,
  type Session,
} from '../api';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowCardThemed, shadowSheet } from '../theme/shadows';
import { TASK_FONT_SIZE_BODY, TASK_FONT_SIZE_SMALL } from '../theme/typography';
import {
  CLOUD_KIND,
  INBOX_FALLBACK_KIND,
  cloudTaskEntries,
  computeTaskRuntimeSeconds,
  formatTaskRuntime,
  unmatchedInboxTaskEntries,
  type BackgroundTaskMeta,
  type CloudTaskEntry,
  type DeviceTasksState,
  type ExecutorBgTaskDetailResponse,
  type ExecutorBgTaskRecord,
  type ExecutorDeviceBgTasksResponse,
  type ExecutorTaskEntry,
  type UnmatchedInboxTaskEntry,
} from '../utils/backgroundTasks';

const LIST_POLL_MS = 10_000;
const DETAIL_POLL_MS = 3_000;
const EMPTY_DEVICE_IDS: string[] = [];

type SheetListItem = ExecutorTaskEntry | CloudTaskEntry | UnmatchedInboxTaskEntry;

type OnlineDeviceInfo = {
  device_id?: string;
  device_name?: string;
  online?: boolean;
};

type Props = {
  visible: boolean;
  onClose: () => void;
  session: Session | null;
  conversationId: string;
  runningTasks: Record<string, BackgroundTaskMeta>;
  mentionedDeviceIds?: string[];
};

function formatTailPreview(logTail: string | null | undefined): string {
  if (!logTail) return '';
  const trimmed = logTail.replace(/\s+$/, '');
  if (!trimmed) return '';
  const lines = trimmed.split('\n');
  if (lines.length <= 24) return trimmed;
  return ['…', ...lines.slice(-24)].join('\n');
}

function statusMeta(
  task: ExecutorBgTaskRecord | null | undefined,
  colors: AppColors,
  isDark: boolean,
): { label: string; color: string; icon: string } {
  const s = String(task?.status ?? '').toLowerCase();
  if (s === 'running') {
    return { label: '运行中', color: isDark ? '#93c5fd' : '#2563eb', icon: 'time-outline' };
  }
  if (s === 'exited') {
    const code = Number(task?.exit_code);
    if (Number.isFinite(code) && code !== 0) {
      return { label: `退出 ${code}`, color: colors.danger, icon: 'alert-circle-outline' };
    }
    return { label: '已完成', color: colors.success, icon: 'checkmark-circle-outline' };
  }
  if (s === 'killed') {
    return { label: '已终止', color: colors.danger, icon: 'alert-circle-outline' };
  }
  return { label: s || '运行中', color: colors.textSecondary, icon: 'time-outline' };
}

export function BackgroundTasksSheet({
  visible,
  onClose,
  session,
  conversationId,
  runningTasks,
  mentionedDeviceIds = EMPTY_DEVICE_IDS,
}: Props) {
  const { colors, isDark } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const modalRef = useRef<BottomSheetModal>(null);
  const aliveRef = useRef(true);
  const listTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [onlineDevices, setOnlineDevices] = useState<OnlineDeviceInfo[]>([]);
  const [stateByDev, setStateByDev] = useState<Record<string, DeviceTasksState>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTask, setSelectedTask] = useState<ExecutorTaskEntry | null>(null);
  const [detailData, setDetailData] = useState<ExecutorBgTaskDetailResponse | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const convId = String(conversationId || '').trim();
  const runningTaskCount = Object.keys(runningTasks || {}).length;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (listTimerRef.current) clearTimeout(listTimerRef.current);
      if (detailTimerRef.current) clearTimeout(detailTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (visible) {
      modalRef.current?.present();
    } else {
      modalRef.current?.dismiss();
      setSelectedTask(null);
      setDetailData(null);
      setDetailError(null);
      if (listTimerRef.current) {
        clearTimeout(listTimerRef.current);
        listTimerRef.current = null;
      }
      if (detailTimerRef.current) {
        clearTimeout(detailTimerRef.current);
        detailTimerRef.current = null;
      }
    }
  }, [visible]);

  // 切换对话时清空旧任务详情，避免跨会话串台
  useEffect(() => {
    setSelectedTask(null);
    setDetailData(null);
    setDetailError(null);
  }, [convId]);

  const hintDeviceIdsKey = useMemo(() => {
    const set = new Set<string>();
    for (const id of mentionedDeviceIds) {
      const s = String(id || '').trim();
      if (s) set.add(s);
    }
    for (const meta of Object.values(runningTasks || {})) {
      if (meta?.kind === CLOUD_KIND) continue;
      const s = String(meta?.deviceId || '').trim();
      if (s) set.add(s);
    }
    return [...set].sort().join('\0');
  }, [mentionedDeviceIds, runningTasks]);

  const hintDeviceIds = useMemo(
    () => (hintDeviceIdsKey ? hintDeviceIdsKey.split('\0') : EMPTY_DEVICE_IDS),
    [hintDeviceIdsKey],
  );

  const fetchListOnce = useCallback(async () => {
    if (!session || !visible) return;
    setRefreshing(true);
    try {
      let devices: OnlineDeviceInfo[] = [];
      try {
        const res = await getLocalExecutorDevices(session);
        if (Array.isArray(res?.devices)) {
          devices = res.devices.map((d) => ({
            device_id: typeof d?.device_id === 'string' ? d.device_id : '',
            device_name: typeof d?.device_name === 'string' ? d.device_name : '',
            online: Boolean(d?.online),
          }));
        }
      } catch {
        // 设备列表失败时仍尝试已关联设备与 inbox 兜底展示
      }
      if (!aliveRef.current) return;
      if (devices.length > 0) setOnlineDevices(devices);

      const onlineDeviceIds = devices
        .filter((d) => d.online && d.device_id)
        .map((d) => String(d.device_id));
      const targetIds = [...new Set([...hintDeviceIds, ...onlineDeviceIds])];
      if (targetIds.length === 0) return;

      setStateByDev((prev) => {
        const next = { ...prev };
        for (const id of targetIds) {
          next[id] = { ...next[id], loading: true };
        }
        return next;
      });

      await Promise.all(
        targetIds.map(async (did) => {
          try {
            const payload = (await getLocalExecutorBgTasks(session, did, {
              runningOnly: true,
            })) as ExecutorDeviceBgTasksResponse;
            if (!aliveRef.current) return;
            setStateByDev((prev) => ({
              ...prev,
              [did]: { data: payload, error: null, loading: false },
            }));
          } catch (err) {
            if (!aliveRef.current) return;
            const message = err instanceof Error ? err.message : String(err);
            setStateByDev((prev) => ({
              ...prev,
              [did]: { data: prev[did]?.data ?? null, error: message, loading: false },
            }));
          }
        }),
      );
    } finally {
      if (aliveRef.current) setRefreshing(false);
    }
  }, [session, visible, hintDeviceIds]);

  const runningIdsSignature = useMemo(
    () => Object.keys(runningTasks || {}).sort().join(','),
    [runningTasks],
  );

  useEffect(() => {
    if (!visible || !session || selectedTask) return;
    let cancelled = false;
    void fetchListOnce();
    const schedule = () => {
      listTimerRef.current = setTimeout(() => {
        if (cancelled || !aliveRef.current) return;
        void fetchListOnce().finally(() => {
          if (!cancelled && aliveRef.current) schedule();
        });
      }, LIST_POLL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      if (listTimerRef.current) {
        clearTimeout(listTimerRef.current);
        listTimerRef.current = null;
      }
    };
  }, [visible, session, selectedTask, runningIdsSignature, fetchListOnce]);

  const fetchDetailOnce = useCallback(async () => {
    if (!session || !selectedTask?.deviceId || !selectedTask.task?.task_id) return;
    setDetailLoading(true);
    try {
      const json = (await getLocalExecutorBgTaskDetail(
        session,
        selectedTask.deviceId,
        String(selectedTask.task.task_id),
        { tailBytes: 16384 },
      )) as ExecutorBgTaskDetailResponse;
      if (!aliveRef.current) return;
      if (json && json.task) {
        setDetailData(json);
        setDetailError(null);
      } else {
        if (json) setDetailData(json);
        setDetailError(String(json?.error || '任务信息暂不可用'));
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setDetailError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setDetailLoading(false);
    }
  }, [session, selectedTask]);

  useEffect(() => {
    if (!visible || !selectedTask || !session) return;
    setDetailData(null);
    setDetailError(null);
    void fetchDetailOnce();
    return () => {
      if (detailTimerRef.current) {
        clearTimeout(detailTimerRef.current);
        detailTimerRef.current = null;
      }
    };
  }, [visible, selectedTask, session, fetchDetailOnce]);

  useEffect(() => {
    if (!visible || !selectedTask || !session) return;
    const fetchedStatus = String(detailData?.task?.status || '').toLowerCase();
    if (detailData && fetchedStatus && fetchedStatus !== 'running') return;
    detailTimerRef.current = setTimeout(() => {
      void fetchDetailOnce();
    }, DETAIL_POLL_MS);
    return () => {
      if (detailTimerRef.current) {
        clearTimeout(detailTimerRef.current);
        detailTimerRef.current = null;
      }
    };
  }, [visible, selectedTask, session, detailData, fetchDetailOnce]);

  const onlineIds = useMemo(
    () =>
      onlineDevices
        .filter((d) => d.online && d.device_id)
        .map((d) => String(d.device_id)),
    [onlineDevices],
  );

  const displayedDeviceIds = useMemo(
    () => [...new Set([...hintDeviceIds, ...onlineIds])],
    [hintDeviceIds, onlineIds],
  );

  const executorEntries = useMemo<ExecutorTaskEntry[]>(() => {
    const out: ExecutorTaskEntry[] = [];
    for (const did of displayedDeviceIds) {
      const d = stateByDev[did]?.data;
      const arr = Array.isArray(d?.tasks) ? d.tasks : [];
      for (const task of arr) {
        if (convId && String(task?.conversation_id || '') !== convId) continue;
        out.push({
          deviceId: did,
          deviceName: String(d?.device_name || did),
          task,
        });
      }
    }
    return out;
  }, [displayedDeviceIds, stateByDev, convId]);

  const cloudEntries = useMemo(() => cloudTaskEntries(runningTasks), [runningTasks]);
  const viewLoading =
    refreshing ||
    displayedDeviceIds.some((did) => Boolean(stateByDev[did]?.loading) && !stateByDev[did]?.data);

  const unmatchedEntries = useMemo(
    () =>
      unmatchedInboxTaskEntries(runningTasks, executorEntries, {
        convId,
        onlineIds,
        onlineDevices,
        stateByDev,
        viewLoading,
      }),
    [runningTasks, executorEntries, convId, onlineIds, onlineDevices, stateByDev, viewLoading],
  );

  const items = useMemo<SheetListItem[]>(
    () => [...executorEntries, ...cloudEntries, ...unmatchedEntries],
    [executorEntries, cloudEntries, unmatchedEntries],
  );

  const handleSheetChanges = useCallback(
    (index: number) => {
      if (index === -1) onClose();
    },
    [onClose],
  );

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        opacity={colors.bottomSheetBackdropOpacity}
        pressBehavior="close"
        appearsOnIndex={0}
        disappearsOnIndex={-1}
      />
    ),
    [colors.bottomSheetBackdropOpacity],
  );

  const detailTask = detailData?.task || selectedTask?.task || null;
  const detailStatus = detailTask ? statusMeta(detailTask, colors, isDark) : null;
  const detailRuntime = detailTask ? formatTaskRuntime(computeTaskRuntimeSeconds(detailTask)) : '';
  const detailLogPreview = formatTailPreview(detailTask?.log_tail);
  const detailLogSupported = detailData ? detailData.log_tail_supported !== false : true;
  const headerTitle = selectedTask
    ? String(detailTask?.description || detailTask?.command || '任务详情').trim() || '任务详情'
    : runningTaskCount > 0
      ? `后台任务 (${runningTaskCount})`
      : '后台任务';

  return (
    <BottomSheetModal
      ref={modalRef}
      snapPoints={['55%', '88%']}
      index={0}
      onChange={handleSheetChanges}
      onDismiss={onClose}
      enablePanDownToClose
      enableDynamicSizing={false}
      backdropComponent={renderBackdrop}
      backgroundStyle={[styles.sheetBg, styles.sheetShadow]}
      handleIndicatorStyle={styles.handle}
    >
      <View testID="background-tasks-sheet" style={styles.container}>
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {selectedTask ? (
              <TouchableOpacity
                testID="background-tasks-back-button"
                accessibilityRole="button"
                accessibilityLabel="返回后台任务列表"
                onPress={() => setSelectedTask(null)}
                style={styles.headerIconBtn}
                activeOpacity={0.7}
                hitSlop={8}
              >
                <Ionicons name="chevron-back" size={20} color={colors.textPrimary} />
              </TouchableOpacity>
            ) : null}
            <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">
              {headerTitle}
            </Text>
          </View>
          <View style={styles.headerActions}>
            <TouchableOpacity
              testID="background-tasks-refresh-button"
              accessibilityRole="button"
              accessibilityLabel={selectedTask ? '刷新任务详情' : '刷新后台任务'}
              onPress={() => {
                if (selectedTask) void fetchDetailOnce();
                else void fetchListOnce();
              }}
              style={styles.headerIconBtn}
              activeOpacity={0.7}
              hitSlop={8}
            >
              {refreshing || detailLoading ? (
                <ActivityIndicator size="small" color={colors.textSecondary} />
              ) : (
                <Ionicons name="refresh-outline" size={19} color={colors.textSecondary} />
              )}
            </TouchableOpacity>
            <TouchableOpacity
              testID="background-tasks-close-button"
              accessibilityRole="button"
              accessibilityLabel="关闭后台任务面板"
              onPress={onClose}
              style={styles.doneBtnWrap}
              activeOpacity={0.7}
            >
              <Text style={styles.doneBtn}>{Platform.OS === 'android' ? '关闭' : '完成'}</Text>
            </TouchableOpacity>
          </View>
        </View>

        <BottomSheetScrollView contentContainerStyle={styles.scrollContent}>
          {selectedTask && detailTask ? (
            <View testID="background-task-detail-view" style={styles.detailWrap}>
              <View style={styles.card}>
                <View style={styles.detailMetaRow}>
                  <Text style={styles.metaLabel}>状态</Text>
                  <View style={styles.statusRow}>
                    <Ionicons
                      name={detailStatus?.icon || 'time-outline'}
                      size={14}
                      color={detailStatus?.color || colors.textSecondary}
                    />
                    <Text style={[styles.statusText, { color: detailStatus?.color || colors.textSecondary }]}>
                      {detailStatus?.label || '运行中'}
                    </Text>
                  </View>
                </View>
                {(detailData?.device_name || selectedTask.deviceName) ? (
                  <View style={[styles.detailMetaRow, styles.rowBorder]}>
                    <Text style={styles.metaLabel}>执行端</Text>
                    <Text style={styles.metaValue} numberOfLines={1}>
                      {detailData?.device_name || selectedTask.deviceName}
                    </Text>
                  </View>
                ) : null}
                {detailRuntime ? (
                  <View style={[styles.detailMetaRow, styles.rowBorder]}>
                    <Text style={styles.metaLabel}>已运行</Text>
                    <Text style={styles.metaValue}>{detailRuntime}</Text>
                  </View>
                ) : null}
                {detailTask.task_id ? (
                  <View style={[styles.detailMetaRow, styles.rowBorder]}>
                    <Text style={styles.metaLabel}>任务 ID</Text>
                    <Text style={[styles.metaValue, styles.monoText]} numberOfLines={1}>
                      {String(detailTask.execution_task_id || detailTask.task_id)}
                    </Text>
                  </View>
                ) : null}
                {detailTask.cwd ? (
                  <View style={[styles.detailMetaRow, styles.rowBorder]}>
                    <Text style={styles.metaLabel}>目录</Text>
                    <Text style={[styles.metaValue, styles.monoText]} numberOfLines={2}>
                      {String(detailTask.cwd)}
                    </Text>
                  </View>
                ) : null}
              </View>

              {detailTask.command ? (
                <View style={styles.section}>
                  <Text style={styles.sectionHeader}>命令</Text>
                  <View style={styles.codeCard}>
                    <Text style={styles.codeText} selectable>
                      {String(detailTask.command)}
                    </Text>
                  </View>
                </View>
              ) : null}

              {detailError ? (
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>{detailError}</Text>
                </View>
              ) : null}

              <View style={styles.section}>
                <Text style={styles.sectionHeader}>最近输出</Text>
                <View style={styles.codeCard}>
                  {!detailLogSupported ? (
                    <Text style={styles.emptySubText}>当前执行端版本暂不支持实时日志尾部查看</Text>
                  ) : detailLogPreview ? (
                    <Text style={styles.codeText} selectable>
                      {detailLogPreview}
                    </Text>
                  ) : detailLoading ? (
                    <Text style={styles.emptySubText}>正在读取最近输出…</Text>
                  ) : (
                    <Text style={styles.emptySubText}>暂无日志输出</Text>
                  )}
                </View>
              </View>
            </View>
          ) : items.length === 0 ? (
            <View testID="background-tasks-empty" style={styles.emptyWrap}>
              <Ionicons name="checkmark-circle-outline" size={28} color={colors.textMuted} />
              <Text style={styles.emptyTitle}>当前对话暂无运行中的后台任务</Text>
              <Text style={styles.emptySubText}>任务完成后会自动通知并在此消失</Text>
            </View>
          ) : (
            <View style={styles.card}>
              {items.map((item, idx) => {
                const isCloud = item.kind === CLOUD_KIND;
                const isFallback = item.kind === INBOX_FALLBACK_KIND;
                const nonInteractive = isCloud || isFallback;
                const t = item.task as ExecutorBgTaskRecord & BackgroundTaskMeta;
                const desc =
                  String(t?.description || t?.title || t?.command || '').trim() || '本对话后台任务';
                const shortId = String(t?.execution_task_id || t?.task_id || '').slice(0, 8);
                const rt = !nonInteractive ? formatTaskRuntime(computeTaskRuntimeSeconds(t)) : '';
                const st = isCloud
                  ? {
                      label: (item as CloudTaskEntry).cloudStatus.label,
                      color: isDark ? '#93c5fd' : '#2563eb',
                      icon: 'cloud-outline',
                    }
                  : isFallback
                    ? {
                        label: (item as UnmatchedInboxTaskEntry).statusLabel,
                        color:
                          (item as UnmatchedInboxTaskEntry).fallbackState === 'offline' ||
                          (item as UnmatchedInboxTaskEntry).fallbackState === 'error'
                            ? colors.danger
                            : isDark
                              ? '#93c5fd'
                              : '#2563eb',
                        icon:
                          (item as UnmatchedInboxTaskEntry).fallbackState === 'offline' ||
                          (item as UnmatchedInboxTaskEntry).fallbackState === 'error'
                            ? 'alert-circle-outline'
                            : 'time-outline',
                      }
                    : statusMeta(t, colors, isDark);

                const rowContent = (
                  <View style={[styles.taskRow, idx > 0 && styles.rowBorder]}>
                    <View style={styles.taskRowMain}>
                      <Text style={styles.taskDesc} numberOfLines={2}>
                        {desc}
                      </Text>
                      <View style={styles.taskMetaLine}>
                        <View style={styles.statusRow}>
                          <Ionicons name={st.icon} size={13} color={st.color} />
                          <Text style={[styles.statusText, { color: st.color }]}>{st.label}</Text>
                        </View>
                        {isCloud ? (
                          <Text style={styles.metaChip}>{(item as CloudTaskEntry).groupName}</Text>
                        ) : null}
                        {isFallback && (item as UnmatchedInboxTaskEntry).tagLabel ? (
                          <Text style={styles.metaChip}>{(item as UnmatchedInboxTaskEntry).tagLabel}</Text>
                        ) : null}
                        {!isCloud && item.deviceName ? (
                          <Text style={styles.metaChip} numberOfLines={1}>
                            {item.deviceName}
                          </Text>
                        ) : null}
                        {rt ? <Text style={styles.metaChip}>已跑 {rt}</Text> : null}
                        {!nonInteractive && shortId ? (
                          <Text style={[styles.metaChip, styles.monoText]}>{shortId}</Text>
                        ) : null}
                      </View>
                      {isCloud && (item as CloudTaskEntry).cloudStatus.detail ? (
                        <Text style={styles.cloudDetail}>
                          {(item as CloudTaskEntry).cloudStatus.detail}
                        </Text>
                      ) : null}
                    </View>
                    {!nonInteractive ? (
                      <Ionicons name="chevron-forward" size={16} color={colors.textMuted} />
                    ) : null}
                  </View>
                );

                const rowKey = `${item.deviceId}:${String(t?.task_id || idx)}`;
                if (nonInteractive) {
                  return (
                    <View key={rowKey} testID={`background-task-row-${String(t?.task_id || idx)}`}>
                      {rowContent}
                    </View>
                  );
                }
                return (
                  <TouchableOpacity
                    key={rowKey}
                    testID={`background-task-row-${String(t?.task_id || idx)}`}
                    accessibilityRole="button"
                    accessibilityLabel={`查看后台任务：${desc}`}
                    accessibilityHint="点按查看任务详情与最近输出"
                    activeOpacity={0.65}
                    onPress={() => setSelectedTask(item as ExecutorTaskEntry)}
                  >
                    {rowContent}
                  </TouchableOpacity>
                );
              })}
            </View>
          )}
        </BottomSheetScrollView>
      </View>
    </BottomSheetModal>
  );
}

function createStyles(c: AppColors, isDark: boolean) {
  return StyleSheet.create({
    container: { flex: 1 },
    sheetBg: {
      backgroundColor: c.backgroundSecondary,
      borderTopLeftRadius: 32,
      borderTopRightRadius: 32,
    },
    sheetShadow: { ...shadowSheet },
    handle: { backgroundColor: c.borderD5, width: 36 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 10,
      gap: 8,
    },
    headerLeft: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
    },
    headerIconBtn: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surfaceMuted,
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: TASK_FONT_SIZE_BODY,
      fontWeight: '600',
      color: c.textPrimary,
    },
    doneBtnWrap: {
      paddingVertical: 8,
      paddingHorizontal: 16,
      backgroundColor: c.surfaceMuted,
      borderRadius: 22,
    },
    doneBtn: { fontSize: 15, fontWeight: '600', color: c.textPrimary },
    scrollContent: {
      paddingHorizontal: 16,
      paddingTop: 6,
      paddingBottom: 48,
      backgroundColor: c.backgroundSecondary,
    },
    card: {
      backgroundColor: c.surface,
      borderRadius: 24,
      overflow: 'hidden',
      ...shadowCardThemed(c),
    },
    rowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    taskRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: 14,
      paddingHorizontal: 16,
      gap: 10,
    },
    taskRowMain: { flex: 1, minWidth: 0, gap: 6 },
    taskDesc: {
      fontSize: 15,
      fontWeight: '500',
      color: c.textPrimary,
      lineHeight: 20,
    },
    taskMetaLine: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    statusText: {
      fontSize: 12,
      fontWeight: '600',
    },
    metaChip: {
      fontSize: 12,
      color: c.textSecondary,
      maxWidth: 160,
    },
    cloudDetail: {
      fontSize: 12,
      color: c.textMuted,
      lineHeight: 17,
    },
    emptyWrap: {
      paddingVertical: 44,
      paddingHorizontal: 20,
      alignItems: 'center',
      gap: 8,
    },
    emptyTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: c.textPrimary,
      textAlign: 'center',
    },
    emptySubText: {
      fontSize: TASK_FONT_SIZE_SMALL,
      color: c.textMuted,
      textAlign: 'center',
    },
    detailWrap: { gap: 14 },
    detailMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 12,
      paddingHorizontal: 16,
      gap: 12,
    },
    metaLabel: { fontSize: 13, color: c.textSecondary, flexShrink: 0 },
    metaValue: { fontSize: 13, color: c.textPrimary, flex: 1, textAlign: 'right' },
    section: { gap: 8 },
    sectionHeader: {
      fontSize: TASK_FONT_SIZE_SMALL,
      color: c.textMuted,
      paddingHorizontal: 4,
    },
    codeCard: {
      backgroundColor: isDark ? c.surfaceMuted : c.surface,
      borderRadius: 16,
      padding: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    codeText: {
      fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
      fontSize: 12,
      lineHeight: 18,
      color: c.textPrimary,
    },
    monoText: {
      fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    errorBox: {
      backgroundColor: c.errorBg,
      borderRadius: 12,
      padding: 12,
    },
    errorText: {
      fontSize: 13,
      color: c.danger,
    },
  });
}
