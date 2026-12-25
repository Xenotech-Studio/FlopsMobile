/**
 * 对话页后台任务面板（Mobile BottomSheetModal，对齐 Web/Desktop BackgroundTasksPill + ExecutorTaskDetailModal 语义）。
 *
 * 复用真实数据源：
 *  - inbox SSE 归约的本对话 runningTasks（权威条目集，与顶栏角标 1:1 一致）
 *  - GET /api/local_executor/devices
 *  - GET /api/local_executor/{device_id}/bg_tasks?running_only=true
 *  - GET /api/local_executor/{device_id}/bg_tasks/{task_id}?tail_bytes=16384
 *
 * 生命周期与竞态保障：
 *  - 列表与详情各自仅维护单一自调度轮询链（单定时器 + 单 AbortController + 单调代数）；
 *  - 手动刷新会中止在途请求并重建同一条轮询链（绝不让自动刷新停摆）；
 *  - 列表或详情连续失败（含连续 ok:false / 抛错）自动按指数退避继续重试，恢复后即刻回到常速轮询；
 *  - selectedTask 绑定所属 scopeKey（user_id + access_token + convId），切换账号/会话首帧即失效，
 *    绝不会用新 session 向旧选中任务发请求；关闭、退出、切会话/切号或卸载时立即 abort 并清全部定时器。
 */
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import {
  BottomSheetBackdrop,
  BottomSheetModal,
  BottomSheetScrollView,
} from '@gorhom/bottom-sheet';
import type { BottomSheetBackdropProps } from '@gorhom/bottom-sheet';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {
  BgTasksApiError,
  getLocalExecutorBgTaskDetail,
  getLocalExecutorBgTasks,
  getLocalExecutorDevices,
  type Session,
} from '../api';
import { useAppTheme } from '../context/ThemeContext';
import type { AppColors } from '../theme/appColors';
import { shadowSheet } from '../theme/shadows';
import { TASK_FONT_SIZE_BODY, TASK_FONT_SIZE_SMALL } from '../theme/typography';
import {
  CLOUD_KIND,
  INBOX_FALLBACK_KIND,
  computeTaskRuntimeSeconds,
  formatTaskRuntime,
  reconcileConversationBackgroundTasks,
  type BackgroundTaskMeta,
  type CloudTaskEntry,
  type DeviceTasksState,
  type ExecutorBgTaskDetailResponse,
  type ExecutorBgTaskRecord,
  type ExecutorDeviceBgTasksResponse,
  type ExecutorTaskEntry,
  type ReconciledBackgroundTaskItem,
  type UnmatchedInboxTaskEntry,
} from '../utils/backgroundTasks';

export const LIST_POLL_MS = 10_000;
export const LIST_POLL_MAX_BACKOFF_MS = 40_000;
export const DETAIL_POLL_MS = 3_000;
export const DETAIL_POLL_MAX_BACKOFF_MS = 24_000;
export const REQUEST_TIMEOUT_MS = 12_000;

class RequestTimeoutError extends Error {
  constructor(message = '请求超时') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * 为单次请求叠加有限超时与子级 AbortController，并与父级取消信号解耦：
 * - 父级 abort（关闭面板 / 退出 / 切会话 / 手动刷新）：立刻清超时定时器 + abort 子信号 + 抛 AbortError；
 * - 超时到期（哪怕底层 fetch 永久挂起且忽略 signal）：立刻 abort 子信号 + 抛 TimeoutError（按失败退避续轮询）。
 */
function runWithTimeout<T>(
  executor: (signal: AbortSignal) => Promise<T>,
  parentController: AbortController,
  timeoutMs: number,
): Promise<T> {
  const reqController = new AbortController();
  if (parentController.signal.aborted) {
    reqController.abort();
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let settled = false;

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      parentController.signal.removeEventListener('abort', onParentAbort);
    };

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      cb();
    };

    const onParentAbort = () => {
      reqController.abort();
      finish(() => {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      });
    };

    parentController.signal.addEventListener('abort', onParentAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      timedOut = true;
      reqController.abort();
      finish(() => reject(new RequestTimeoutError('请求超时')));
    }, timeoutMs);

    Promise.resolve()
      .then(() => executor(reqController.signal))
      .then(
        (value) => finish(() => resolve(value)),
        (err) => {
          finish(() => {
            if ((timedOut || reqController.signal.aborted) && !parentController.signal.aborted) {
              reject(new RequestTimeoutError('请求超时'));
            } else {
              reject(err);
            }
          });
        },
      );
  });
}

export function listBackoffDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return LIST_POLL_MS;
  return Math.min(
    LIST_POLL_MAX_BACKOFF_MS,
    LIST_POLL_MS * Math.pow(2, Math.min(consecutiveFailures, 2)),
  );
}

export function detailBackoffDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return DETAIL_POLL_MS;
  return Math.min(
    DETAIL_POLL_MAX_BACKOFF_MS,
    DETAIL_POLL_MS * Math.pow(2, Math.min(consecutiveFailures, 3)),
  );
}

const EMPTY_DEVICE_IDS: string[] = [];

type OnlineDeviceInfo = {
  device_id?: string;
  device_name?: string;
  online?: boolean;
};

type SelectedTaskRef = ExecutorTaskEntry & {
  inboxTaskId: string;
  scopeKey: string;
};

type Props = {
  visible: boolean;
  onClose: () => void;
  session: Session | null;
  conversationId: string;
  runningTasks: Record<string, BackgroundTaskMeta>;
  mentionedDeviceIds?: string[];
};

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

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
  if (s === 'unknown') {
    return { label: '状态未知', color: colors.danger, icon: 'alert-circle-outline' };
  }
  return { label: s || '状态未知', color: colors.textSecondary, icon: 'time-outline' };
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
  const safeInsets = useContext(SafeAreaInsetsContext);
  const bottomInset = Math.max(safeInsets?.bottom ?? 0, 12);
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);
  const modalRef = useRef<BottomSheetModal>(null);
  const aliveRef = useRef(true);
  const listTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listReqGenRef = useRef(0);
  const detailReqGenRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);

  const [onlineDevices, setOnlineDevices] = useState<OnlineDeviceInfo[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [stateByDev, setStateByDev] = useState<Record<string, DeviceTasksState>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [selectedTask, setSelectedTask] = useState<SelectedTaskRef | null>(null);
  const [detailData, setDetailData] = useState<ExecutorBgTaskDetailResponse | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const convId = String(conversationId || '').trim();
  const scopeKey = `${session?.user_id ?? ''}\0${session?.access_token ?? ''}\0${convId}`;
  const runningTaskCount = Object.keys(runningTasks || {}).length;

  /** 同步作用域门控：切账号/切会话的首帧立即让旧 selectedTask 失效，防止新 session 向旧任务发请求。 */
  const activeSelectedTask =
    selectedTask && selectedTask.scopeKey === scopeKey ? selectedTask : null;
  const activeSelectedTaskKey = activeSelectedTask
    ? `${activeSelectedTask.scopeKey}\0${activeSelectedTask.deviceId}\0${String(activeSelectedTask.task?.task_id ?? '')}`
    : '';
  const activeSelectedTaskRef = useRef<SelectedTaskRef | null>(activeSelectedTask);
  activeSelectedTaskRef.current = activeSelectedTask;

  const cancelListRequest = useCallback(() => {
    listReqGenRef.current += 1;
    if (listAbortRef.current) {
      listAbortRef.current.abort();
      listAbortRef.current = null;
    }
    if (listTimerRef.current) {
      clearTimeout(listTimerRef.current);
      listTimerRef.current = null;
    }
  }, []);

  const cancelDetailRequest = useCallback(() => {
    detailReqGenRef.current += 1;
    if (detailAbortRef.current) {
      detailAbortRef.current.abort();
      detailAbortRef.current = null;
    }
    if (detailTimerRef.current) {
      clearTimeout(detailTimerRef.current);
      detailTimerRef.current = null;
    }
  }, []);

  const resetAllSheetState = useCallback(() => {
    cancelListRequest();
    cancelDetailRequest();
    setOnlineDevices([]);
    setDevicesError(null);
    setStateByDev({});
    setRefreshing(false);
    setSelectedTask(null);
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(false);
  }, [cancelListRequest, cancelDetailRequest]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelListRequest();
      cancelDetailRequest();
    };
  }, [cancelListRequest, cancelDetailRequest]);

  useEffect(() => {
    if (visible) {
      modalRef.current?.present();
    } else {
      modalRef.current?.dismiss();
      resetAllSheetState();
    }
  }, [visible, resetAllSheetState]);

  useEffect(() => {
    resetAllSheetState();
  }, [scopeKey, resetAllSheetState]);

  /** 当前 inbox 运行中任务明确声明的执行端（必须核查；即便设备已离线/被撤销，也需如实报错或标离线）。 */
  const runningTaskDeviceIdsKey = useMemo(() => {
    const set = new Set<string>();
    for (const meta of Object.values(runningTasks || {})) {
      if (meta?.kind === CLOUD_KIND) continue;
      const s = String(meta?.deviceId || '').trim();
      if (s) set.add(s);
    }
    return [...set].sort().join('\0');
  }, [runningTasks]);

  const runningTaskDeviceIds = useMemo(
    () => (runningTaskDeviceIdsKey ? runningTaskDeviceIdsKey.split('\0') : EMPTY_DEVICE_IDS),
    [runningTaskDeviceIdsKey],
  );

  /** 会话历史 mentioned_devices（持久化字段，可能含已过期/删除/撤销共享的旧设备，仅在设备列表不可用时作兜底）。 */
  const historicalMentionedDeviceIdsKey = useMemo(() => {
    const set = new Set<string>();
    for (const id of mentionedDeviceIds) {
      const s = String(id || '').trim();
      if (s) set.add(s);
    }
    return [...set].sort().join('\0');
  }, [mentionedDeviceIds]);

  const historicalMentionedDeviceIds = useMemo(
    () => (historicalMentionedDeviceIdsKey ? historicalMentionedDeviceIdsKey.split('\0') : EMPTY_DEVICE_IDS),
    [historicalMentionedDeviceIdsKey],
  );

  /** 单一列表轮询链：同时用于自动轮询与手动刷新；每次启动先中止旧链，完成后按退避续订下一次。 */
  const startListPollingChain = useCallback(() => {
    if (!session || !visible || !convId) return;
    cancelListRequest();
    const gen = listReqGenRef.current;

    const runCycle = async (consecutiveFailures: number) => {
      const isChainStale = () => !aliveRef.current || gen !== listReqGenRef.current;
      if (isChainStale()) return;

      if (listTimerRef.current) {
        clearTimeout(listTimerRef.current);
        listTimerRef.current = null;
      }
      const controller = new AbortController();
      listAbortRef.current = controller;
      const isStale = () => isChainStale() || controller.signal.aborted;

      setRefreshing(true);
      let hadFailure = false;
      try {
        let devices: OnlineDeviceInfo[] = [];
        let devErr: string | null = null;
        let skipBgTaskPolling = false;
        try {
          const res = await runWithTimeout(
            (sig) => getLocalExecutorDevices(session, { signal: sig }),
            controller,
            REQUEST_TIMEOUT_MS,
          );
          if (isStale()) return;
          if (Array.isArray(res?.devices)) {
            devices = res.devices.map((d) => ({
              device_id: typeof d?.device_id === 'string' ? d.device_id : '',
              device_name: typeof d?.device_name === 'string' ? d.device_name : '',
              online: Boolean(d?.online),
            }));
          }
        } catch (err) {
          if (isStale() || isAbortError(err)) return;
          devErr = err instanceof Error ? err.message : String(err);
          skipBgTaskPolling =
            err instanceof RequestTimeoutError ||
            (err instanceof BgTasksApiError &&
              (err.code === 'unauthorized' || err.code === 'forbidden'));
          hadFailure = true;
        }

        if (isStale()) return;
        setOnlineDevices(devices);
        setDevicesError(devErr);
        if (skipBgTaskPolling) {
          setStateByDev({});
          return;
        }

        const onlineDeviceIds = devices
          .filter((d) => d.online && d.device_id)
          .map((d) => String(d.device_id));
        /**
         * 设备列表请求成功时，以 `/api/local_executor/devices` 返回的可访问在线设备 +
         * 本对话运行中任务明确指向的 `runningTaskDeviceIds` 作为轮询集合：
         * - 避免盲目轮询 `conversation.mentioned_devices` 中已过期/删除/撤销共享的历史设备导致 404 误报；
         * - 若运行中任务指向的设备确实被移除/无权限，仍会真实发起请求并如实提示错误（不隐瞒、不伪造运行中）。
         */
        const targetIds =
          devErr === null
            ? [...new Set([...onlineDeviceIds, ...runningTaskDeviceIds])]
            : [...new Set([...runningTaskDeviceIds, ...historicalMentionedDeviceIds])];
        if (targetIds.length === 0) {
          setStateByDev({});
          return;
        }

        setStateByDev((prev) => {
          const next: Record<string, DeviceTasksState> = {};
          for (const id of targetIds) {
            next[id] = { data: prev[id]?.data ?? null, error: null, loading: true };
          }
          return next;
        });

        await Promise.all(
          targetIds.map(async (did) => {
            try {
              const payload = (await runWithTimeout(
                (sig) => getLocalExecutorBgTasks(session, did, { runningOnly: true, signal: sig }),
                controller,
                REQUEST_TIMEOUT_MS,
              )) as ExecutorDeviceBgTasksResponse;
              if (isStale()) return;
              if (payload && payload.ok === false) {
                hadFailure = true;
                setStateByDev((prev) => ({
                  ...prev,
                  [did]: {
                    data: null,
                    error: String(payload.error || '读取执行端任务失败'),
                    loading: false,
                  },
                }));
                return;
              }
              setStateByDev((prev) => ({
                ...prev,
                [did]: { data: payload, error: null, loading: false },
              }));
            } catch (err) {
              if (isStale() || isAbortError(err)) return;
              hadFailure = true;
              const message = err instanceof Error ? err.message : String(err);
              setStateByDev((prev) => ({
                ...prev,
                [did]: { data: null, error: message, loading: false },
              }));
            }
          }),
        );
      } finally {
        if (listAbortRef.current === controller) listAbortRef.current = null;
        if (!isStale()) {
          setRefreshing(false);
          const nextFailures = hadFailure ? consecutiveFailures + 1 : 0;
          const delay = listBackoffDelayMs(nextFailures);
          if (listTimerRef.current) clearTimeout(listTimerRef.current);
          listTimerRef.current = setTimeout(() => {
            listTimerRef.current = null;
            if (!isChainStale()) void runCycle(nextFailures);
          }, delay);
        }
      }
    };

    void runCycle(0);
  }, [session, visible, convId, runningTaskDeviceIds, historicalMentionedDeviceIds, cancelListRequest]);

  const runningIdsSignature = useMemo(
    () => Object.keys(runningTasks || {}).sort().join(','),
    [runningTasks],
  );

  useEffect(() => {
    if (!visible || !session || !convId || activeSelectedTaskKey) {
      cancelListRequest();
      return;
    }
    if (runningTaskCount === 0) {
      cancelListRequest();
      setStateByDev({});
      setDevicesError(null);
      setRefreshing(false);
      return;
    }
    startListPollingChain();
    return () => {
      cancelListRequest();
    };
  }, [
    visible,
    session,
    convId,
    activeSelectedTaskKey,
    runningTaskCount,
    runningIdsSignature,
    startListPollingChain,
    cancelListRequest,
  ]);

  /** 单一详情轮询链：连续 ok:false / 网络错误自动按退避重试直至恢复或任务终态；手动刷新重建同链。 */
  const startDetailPollingChain = useCallback(
    (taskRef: SelectedTaskRef) => {
      if (!session || !visible || !convId || taskRef.scopeKey !== scopeKey) return;
      const taskId = String(taskRef.task?.task_id ?? '').trim();
      if (!taskRef.deviceId || !taskId) return;

      cancelDetailRequest();
      const gen = detailReqGenRef.current;

      const runCycle = async (consecutiveFailures: number) => {
        const isChainStale = () => !aliveRef.current || gen !== detailReqGenRef.current;
        if (isChainStale()) return;

        if (detailTimerRef.current) {
          clearTimeout(detailTimerRef.current);
          detailTimerRef.current = null;
        }
        const controller = new AbortController();
        detailAbortRef.current = controller;
        const isStale = () => isChainStale() || controller.signal.aborted;

        setDetailLoading(true);
        let shouldContinue = true;
        let nextFailures = 0;
        try {
          const json = (await runWithTimeout(
            (sig) =>
              getLocalExecutorBgTaskDetail(session, taskRef.deviceId, taskId, {
                tailBytes: 16384,
                signal: sig,
              }),
            controller,
            REQUEST_TIMEOUT_MS,
          )) as ExecutorBgTaskDetailResponse;
          if (isStale()) return;
          if (json && json.ok !== false && json.task) {
            setDetailData(json);
            setDetailError(null);
            const st = String(json.task.status || '').toLowerCase();
            if (st && st !== 'running') {
              shouldContinue = false;
            } else {
              nextFailures = 0;
              shouldContinue = true;
            }
          } else {
            setDetailData(null);
            setDetailError(String(json?.error || '任务信息暂不可用'));
            nextFailures = consecutiveFailures + 1;
            shouldContinue = true;
          }
        } catch (err) {
          if (isStale() || isAbortError(err)) return;
          setDetailData(null);
          setDetailError(err instanceof Error ? err.message : String(err));
          nextFailures = consecutiveFailures + 1;
          shouldContinue = true;
        } finally {
          if (detailAbortRef.current === controller) detailAbortRef.current = null;
          if (!isStale()) {
            setDetailLoading(false);
            if (shouldContinue) {
              const delay = detailBackoffDelayMs(nextFailures);
              if (detailTimerRef.current) clearTimeout(detailTimerRef.current);
              detailTimerRef.current = setTimeout(() => {
                detailTimerRef.current = null;
                if (!isChainStale()) void runCycle(nextFailures);
              }, delay);
            }
          }
        }
      };

      void runCycle(0);
    },
    [session, visible, convId, scopeKey, cancelDetailRequest],
  );

  useEffect(() => {
    cancelDetailRequest();
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(false);
    const taskRef = activeSelectedTaskRef.current;
    if (!visible || !session || !convId || !activeSelectedTaskKey || !taskRef) return;
    startDetailPollingChain(taskRef);
    return () => {
      cancelDetailRequest();
    };
  }, [
    visible,
    session,
    convId,
    activeSelectedTaskKey,
    startDetailPollingChain,
    cancelDetailRequest,
  ]);

  const onlineIds = useMemo(
    () =>
      onlineDevices
        .filter((d) => d.online && d.device_id)
        .map((d) => String(d.device_id)),
    [onlineDevices],
  );

  const displayedDeviceIds = useMemo(
    () =>
      devicesError
        ? [...new Set([...onlineIds, ...runningTaskDeviceIds, ...historicalMentionedDeviceIds])]
        : [...new Set([...onlineIds, ...runningTaskDeviceIds])],
    [devicesError, onlineIds, runningTaskDeviceIds, historicalMentionedDeviceIds],
  );

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of onlineDevices) {
      const id = String(d?.device_id || '').trim();
      const name = String(d?.device_name || '').trim();
      if (id && name) map.set(id, name);
    }
    return map;
  }, [onlineDevices]);

  const executorEntries = useMemo<ExecutorTaskEntry[]>(() => {
    const out: ExecutorTaskEntry[] = [];
    for (const did of displayedDeviceIds) {
      const st = stateByDev[did];
      if (!st || st.error || st.data?.ok === false) continue;
      const d = st.data;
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

  const viewLoading =
    refreshing ||
    displayedDeviceIds.some((did) => Boolean(stateByDev[did]?.loading) && !stateByDev[did]?.data);

  const items = useMemo<ReconciledBackgroundTaskItem[]>(
    () =>
      reconcileConversationBackgroundTasks(runningTasks, executorEntries, {
        convId,
        onlineIds,
        onlineDevices,
        stateByDev,
        viewLoading,
        devicesError,
      }),
    [runningTasks, executorEntries, convId, onlineIds, onlineDevices, stateByDev, viewLoading, devicesError],
  );

  const listErrorBanner = useMemo(() => {
    if (devicesError) return `读取执行端列表失败：${devicesError}（状态未知）`;
    const failed = displayedDeviceIds
      .map((did) => ({
        did,
        name: deviceNameById.get(did) || '',
        err: stateByDev[did]?.error || null,
      }))
      .filter((x): x is { did: string; name: string; err: string } => Boolean(x.err));
    if (failed.length > 0) {
      const summary = failed
        .map((f) => (f.name ? `${f.name}：${f.err}` : f.err))
        .join('；');
      const hasHealthyDevice = displayedDeviceIds.some(
        (did) => Boolean(stateByDev[did]?.data) && !stateByDev[did]?.error,
      );
      return hasHealthyDevice
        ? `部分执行端读取失败（${summary}）`
        : `执行端状态读取失败（${summary}）`;
    }
    return null;
  }, [devicesError, displayedDeviceIds, deviceNameById, stateByDev]);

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

  const detailTask = detailError
    ? activeSelectedTask?.task ?? null
    : detailData?.task || activeSelectedTask?.task || null;
  const detailStatus = detailError
    ? { label: '状态未知', color: colors.danger, icon: 'alert-circle-outline' }
    : detailTask
      ? statusMeta(detailTask, colors, isDark)
      : null;
  const detailRuntime =
    !detailError && detailTask ? formatTaskRuntime(computeTaskRuntimeSeconds(detailTask)) : '';
  const detailLogPreview = !detailError ? formatTailPreview(detailTask?.log_tail) : '';
  const detailLogSupported = detailData ? detailData.log_tail_supported !== false : true;
  const headerTitle = activeSelectedTask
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
            {activeSelectedTask ? (
              <TouchableOpacity
                testID="background-tasks-back-button"
                accessibilityRole="button"
                accessibilityLabel="返回后台任务列表"
                onPress={() => {
                  cancelDetailRequest();
                  setSelectedTask(null);
                }}
                style={styles.headerIconBtn}
                activeOpacity={0.6}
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
              accessibilityLabel={activeSelectedTask ? '刷新任务详情' : '刷新后台任务'}
              onPress={() => {
                if (activeSelectedTask) startDetailPollingChain(activeSelectedTask);
                else if (runningTaskCount > 0) startListPollingChain();
              }}
              style={styles.headerIconBtn}
              activeOpacity={0.6}
              hitSlop={8}
            >
              {refreshing || detailLoading ? (
                <ActivityIndicator size="small" color={colors.textMuted} />
              ) : (
                <Ionicons name="refresh-outline" size={18} color={colors.textMuted} />
              )}
            </TouchableOpacity>
            <TouchableOpacity
              testID="background-tasks-close-button"
              accessibilityRole="button"
              accessibilityLabel="关闭后台任务面板"
              onPress={onClose}
              style={styles.closeBtnWrap}
              activeOpacity={0.6}
              hitSlop={6}
            >
              <Text style={styles.closeBtnText}>{Platform.OS === 'android' ? '关闭' : '完成'}</Text>
            </TouchableOpacity>
          </View>
        </View>
        <View style={styles.headerBorder} />

        <BottomSheetScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: bottomInset + 20 },
          ]}
          showsVerticalScrollIndicator={false}
        >
          {activeSelectedTask && detailTask ? (
            <View testID="background-task-detail-view" style={styles.detailWrap}>
              {detailError ? (
                <View testID="background-task-detail-error" style={styles.noticeRow}>
                  <Ionicons
                    name="alert-circle-outline"
                    size={16}
                    color={colors.danger}
                    style={styles.noticeIcon}
                  />
                  <Text style={styles.noticeText}>读取失败：{detailError}</Text>
                  <TouchableOpacity
                    testID="background-task-detail-retry-button"
                    accessibilityRole="button"
                    accessibilityLabel="重试读取任务详情"
                    onPress={() => startDetailPollingChain(activeSelectedTask)}
                    style={styles.noticeRetryBtn}
                    activeOpacity={0.6}
                    hitSlop={8}
                  >
                    <Text style={styles.noticeRetryText}>重试</Text>
                  </TouchableOpacity>
                </View>
              ) : null}

              <View style={styles.detailMetaList}>
                <View style={styles.detailMetaRow}>
                  <Text style={styles.metaLabel}>状态</Text>
                  <View style={styles.statusRow}>
                    <View
                      style={[
                        styles.statusDot,
                        { backgroundColor: detailStatus?.color || colors.textMuted },
                      ]}
                    />
                    <Text
                      style={[
                        styles.statusText,
                        { color: detailStatus?.color || colors.textSecondary },
                      ]}
                    >
                      {detailStatus?.label || '状态未知'}
                    </Text>
                  </View>
                </View>
                {(detailData?.device_name || activeSelectedTask.deviceName) ? (
                  <View style={[styles.detailMetaRow, styles.rowBorder]}>
                    <Text style={styles.metaLabel}>执行端</Text>
                    <Text style={styles.metaValue} numberOfLines={1}>
                      {detailData?.device_name || activeSelectedTask.deviceName}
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
                  <View style={styles.codeBlock}>
                    <Text style={styles.codeText} selectable>
                      {String(detailTask.command)}
                    </Text>
                  </View>
                </View>
              ) : null}

              <View style={styles.section}>
                <Text style={styles.sectionHeader}>最近输出</Text>
                <View style={styles.codeBlock}>
                  {detailError ? (
                    <Text style={styles.codeEmptyText}>实时输出读取失败，请点击重试或刷新</Text>
                  ) : !detailLogSupported ? (
                    <Text style={styles.codeEmptyText}>当前执行端版本暂不支持实时日志尾部查看</Text>
                  ) : detailLogPreview ? (
                    <Text style={styles.codeText} selectable>
                      {detailLogPreview}
                    </Text>
                  ) : detailLoading ? (
                    <Text style={styles.codeEmptyText}>正在读取最近输出…</Text>
                  ) : (
                    <Text style={styles.codeEmptyText}>暂无日志输出</Text>
                  )}
                </View>
              </View>
            </View>
          ) : items.length === 0 ? (
            <View testID="background-tasks-empty" style={styles.emptyWrap}>
              <View style={styles.emptyIconCircle}>
                <Ionicons name="checkmark-outline" size={22} color={colors.textMuted} />
              </View>
              <Text style={styles.emptyTitle}>当前对话暂无运行中的后台任务</Text>
              <Text style={styles.emptySubText}>任务完成后会自动通知并在此消失</Text>
            </View>
          ) : (
            <View style={styles.listWrap}>
              {listErrorBanner ? (
                <View testID="background-tasks-error-banner" style={styles.noticeRow}>
                  <Ionicons
                    name="alert-circle-outline"
                    size={16}
                    color={colors.danger}
                    style={styles.noticeIcon}
                  />
                  <Text style={styles.noticeText}>{listErrorBanner}</Text>
                  <TouchableOpacity
                    testID="background-tasks-retry-button"
                    accessibilityRole="button"
                    accessibilityLabel="重试读取后台任务"
                    onPress={() => {
                      if (runningTaskCount > 0) startListPollingChain();
                    }}
                    style={styles.noticeRetryBtn}
                    activeOpacity={0.6}
                    hitSlop={8}
                  >
                    <Text style={styles.noticeRetryText}>重试</Text>
                  </TouchableOpacity>
                </View>
              ) : null}
              <View style={styles.listBody}>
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

                  const metaParts: Array<{ key: string; text: string; mono?: boolean }> = [];
                  if (isCloud && (item as CloudTaskEntry).groupName) {
                    metaParts.push({ key: 'group', text: (item as CloudTaskEntry).groupName });
                  }
                  if (isFallback && (item as UnmatchedInboxTaskEntry).tagLabel) {
                    metaParts.push({ key: 'tag', text: (item as UnmatchedInboxTaskEntry).tagLabel });
                  }
                  if (!isCloud && item.deviceName) {
                    metaParts.push({ key: 'dev', text: item.deviceName });
                  }
                  if (rt) {
                    metaParts.push({ key: 'rt', text: `已跑 ${rt}` });
                  }
                  if (!nonInteractive && shortId) {
                    metaParts.push({ key: 'id', text: shortId, mono: true });
                  }

                  const rowContent = (
                    <View>
                      {idx > 0 ? <View style={styles.listSeparator} /> : null}
                      <View style={styles.taskRow}>
                        <View style={styles.taskRowMain}>
                          <Text style={styles.taskDesc} numberOfLines={2}>
                            {desc}
                          </Text>
                          <View style={styles.taskMetaLine}>
                            <View style={styles.statusRow}>
                              <View style={[styles.statusDot, { backgroundColor: st.color }]} />
                              <Text style={[styles.statusText, { color: st.color }]}>{st.label}</Text>
                            </View>
                            {metaParts.map((part) => (
                              <React.Fragment key={part.key}>
                                <Text style={styles.metaSep}>·</Text>
                                <Text
                                  style={[styles.metaChip, part.mono && styles.monoText]}
                                  numberOfLines={1}
                                >
                                  {part.text}
                                </Text>
                              </React.Fragment>
                            ))}
                          </View>
                          {isCloud && (item as CloudTaskEntry).cloudStatus.detail ? (
                            <Text style={styles.cloudDetail}>
                              {(item as CloudTaskEntry).cloudStatus.detail}
                            </Text>
                          ) : null}
                        </View>
                        {!nonInteractive ? (
                          <Ionicons name="chevron-forward" size={16} color={colors.placeholder} />
                        ) : null}
                      </View>
                    </View>
                  );

                  const rowKey = `${item.deviceId}:${item.inboxTaskId}`;
                  if (nonInteractive) {
                    return (
                      <View key={rowKey} testID={`background-task-row-${item.inboxTaskId}`}>
                        {rowContent}
                      </View>
                    );
                  }
                  return (
                    <TouchableOpacity
                      key={rowKey}
                      testID={`background-task-row-${item.inboxTaskId}`}
                      accessibilityRole="button"
                      accessibilityLabel={`查看后台任务：${desc}`}
                      accessibilityHint="点按查看任务详情与最近输出"
                      activeOpacity={0.6}
                      onPress={() =>
                        setSelectedTask({
                          ...(item as ExecutorTaskEntry & { inboxTaskId: string }),
                          scopeKey,
                        })
                      }
                    >
                      {rowContent}
                    </TouchableOpacity>
                  );
                })}
              </View>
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
      backgroundColor: c.surface,
      borderTopLeftRadius: 32,
      borderTopRightRadius: 32,
    },
    sheetShadow: { ...shadowSheet },
    handle: { backgroundColor: c.borderD5, width: 36 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingTop: 6,
      paddingBottom: 12,
      gap: 8,
    },
    headerBorder: {
      height: c.headerBarBottomBorderWidth,
      backgroundColor: c.headerBarBottomBorderColor,
    },
    headerLeft: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    },
    headerIconBtn: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: {
      flex: 1,
      minWidth: 0,
      fontSize: TASK_FONT_SIZE_BODY,
      fontWeight: '600',
      color: c.textPrimary,
    },
    closeBtnWrap: {
      paddingVertical: 6,
      paddingHorizontal: 6,
    },
    closeBtnText: {
      fontSize: 15,
      fontWeight: '500',
      color: c.textSecondary,
    },
    scrollContent: {
      paddingTop: 6,
      backgroundColor: c.surface,
    },
    listWrap: {
      paddingTop: 2,
    },
    listBody: {
      backgroundColor: c.surface,
    },
    listSeparator: {
      marginLeft: 18,
      height: StyleSheet.hairlineWidth,
      backgroundColor: c.borderSubtle,
    },
    rowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.borderSubtle,
    },
    taskRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: 13,
      paddingHorizontal: 18,
      gap: 10,
    },
    taskRowMain: { flex: 1, minWidth: 0, gap: 5 },
    taskDesc: {
      fontSize: 15,
      fontWeight: '500',
      color: c.textPrimary,
      lineHeight: 21,
    },
    taskMetaLine: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
    },
    statusDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    statusText: {
      fontSize: 12,
      fontWeight: '500',
    },
    metaSep: {
      fontSize: 12,
      color: c.textDisabled,
    },
    metaChip: {
      fontSize: 12,
      color: c.textMuted,
      maxWidth: 160,
    },
    cloudDetail: {
      fontSize: 12,
      color: c.textMuted,
      lineHeight: 17,
    },
    emptyWrap: {
      paddingVertical: 48,
      paddingHorizontal: 24,
      alignItems: 'center',
      gap: 8,
    },
    emptyIconCircle: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: c.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 2,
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
    detailWrap: {
      paddingTop: 4,
      gap: 16,
    },
    detailMetaList: {
      paddingHorizontal: 18,
    },
    detailMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 11,
      gap: 12,
    },
    metaLabel: { fontSize: 13, color: c.textMuted, flexShrink: 0 },
    metaValue: { fontSize: 13, color: c.textPrimary, flex: 1, textAlign: 'right' },
    section: {
      paddingHorizontal: 18,
      gap: 8,
    },
    sectionHeader: {
      fontSize: 12,
      fontWeight: '500',
      color: c.textMuted,
    },
    codeBlock: {
      backgroundColor: isDark ? c.surfaceMuted : c.toolCardBg,
      borderRadius: 12,
      padding: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderSubtle,
    },
    codeText: {
      fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
      fontSize: 12,
      lineHeight: 18,
      color: c.textPrimary,
    },
    codeEmptyText: {
      fontSize: TASK_FONT_SIZE_SMALL,
      color: c.textMuted,
    },
    monoText: {
      fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    noticeRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      marginHorizontal: 16,
      marginTop: 10,
      marginBottom: 4,
      paddingVertical: 10,
      paddingHorizontal: 12,
      borderRadius: 12,
      backgroundColor: isDark ? 'rgba(248, 113, 113, 0.10)' : c.errorBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? 'rgba(248, 113, 113, 0.24)' : c.roseBorderStrong,
      gap: 8,
    },
    noticeIcon: {
      marginTop: 1,
      flexShrink: 0,
    },
    noticeText: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      lineHeight: 18,
      color: isDark ? c.dangerDark : c.dangerTextDark,
    },
    noticeRetryBtn: {
      paddingVertical: 1,
      paddingHorizontal: 4,
      flexShrink: 0,
    },
    noticeRetryText: {
      fontSize: 13,
      fontWeight: '600',
      color: c.danger,
    },
  });
}
