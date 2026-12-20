/**
 * 后台任务 inbox 投影与面板辅助（对齐 FlopsWeb/FlopsDesktop backgroundTasks.js + inboxBackgroundTasks.js）。
 *
 * 唯一数据源：服务端 inbox SSE（`inbox_snapshot` / `cloud_background` / `task_status`）与执行端
 * `/api/local_executor/{device_id}/bg_tasks` 接口；不臆造字段、不另造状态语义。
 */

export const CLOUD_KIND = 'flops_conversation';
export const EXECUTOR_KIND = 'executor_task';
export const INBOX_FALLBACK_KIND = 'inbox_fallback';

const CLOUD_REVISION_KEY = Symbol.for('flops.background.cloudRevision');

export type BackgroundTaskMeta = {
  kind?: string;
  description?: string;
  deviceId?: string;
  status?: string;
  startedAt?: string;
  waiting_key_count?: number;
  agent_type?: string;
  title?: string;
  [key: string]: unknown;
};

export type BackgroundTaskMap = Record<string, Record<string, BackgroundTaskMeta>> & {
  [CLOUD_REVISION_KEY]?: string;
};

export type ExecutorBgTaskRecord = {
  task_id?: string;
  logical_task_id?: string;
  execution_task_id?: string;
  conversation_id?: string;
  description?: string;
  command?: string;
  cwd?: string;
  status?: string;
  exit_code?: number | null;
  runtime_seconds?: number;
  started_at?: string;
  started_at_ts?: number;
  ended_at?: string;
  log_path?: string;
  log_size_bytes?: number;
  log_tail?: string;
  kind?: string;
  agent_type?: string;
  subagent_kind?: string;
  session_id?: string;
  [key: string]: unknown;
};

export type ExecutorDeviceBgTasksResponse = {
  ok?: boolean;
  device_id?: string;
  device_name?: string;
  online?: boolean;
  last_heartbeat_at?: string | null;
  fetched_at?: string;
  tasks?: ExecutorBgTaskRecord[];
  count?: number;
  error?: string;
};

export type ExecutorBgTaskDetailResponse = {
  ok?: boolean;
  device_id?: string;
  device_name?: string;
  online?: boolean;
  fetched_at?: string;
  log_tail_supported?: boolean;
  task?: ExecutorBgTaskRecord | null;
  error?: string;
};

export type ExecutorTaskEntry = {
  kind?: typeof EXECUTOR_KIND;
  deviceId: string;
  deviceName: string;
  task: ExecutorBgTaskRecord;
};

export type CloudTaskPresentation = {
  label: string;
  detail: string;
};

export type CloudTaskEntry = {
  kind: typeof CLOUD_KIND;
  deviceId: string;
  deviceName: string;
  groupName: string;
  task: BackgroundTaskMeta & { task_id: string; started_at?: string };
  cloudStatus: CloudTaskPresentation;
};

export type UnmatchedInboxTaskEntry = {
  kind: typeof INBOX_FALLBACK_KIND;
  deviceId: string;
  deviceName: string;
  fallbackState: 'external_wait' | 'offline' | 'error' | 'syncing' | 'pending_sync';
  statusLabel: string;
  tagLabel: string;
  task: BackgroundTaskMeta & {
    task_id: string;
    description: string;
    started_at: string;
    status: string;
    conversation_id: string;
  };
};

export type DeviceTasksState = {
  data?: ExecutorDeviceBgTasksResponse | null;
  error?: string | null;
  loading?: boolean;
};

function isPlainMap(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function withCloudRevision(state: BackgroundTaskMap, revision: string): BackgroundTaskMap {
  const next: BackgroundTaskMap = { ...state };
  Object.defineProperty(next, CLOUD_REVISION_KEY, {
    value: revision,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return next;
}

function getCloudRevision(state: BackgroundTaskMap | undefined): string {
  return String(state?.[CLOUD_REVISION_KEY] ?? '');
}

function extractByKind(
  state: BackgroundTaskMap | undefined,
  predicate: (meta: BackgroundTaskMeta | undefined) => boolean,
): Record<string, Record<string, BackgroundTaskMeta>> {
  const out: Record<string, Record<string, BackgroundTaskMeta>> = {};
  for (const [cid, tasks] of Object.entries(state ?? {})) {
    if (!isPlainMap(tasks)) continue;
    const filtered: Record<string, BackgroundTaskMeta> = {};
    for (const [tid, meta] of Object.entries(tasks)) {
      if (predicate(meta as BackgroundTaskMeta | undefined)) {
        filtered[tid] = meta as BackgroundTaskMeta;
      }
    }
    if (Object.keys(filtered).length > 0) out[cid] = filtered;
  }
  return out;
}

function normalizeExecutorSnapshot(
  rawTasks: unknown,
  previous: BackgroundTaskMap | undefined,
): Record<string, Record<string, BackgroundTaskMeta>> {
  if (!isPlainMap(rawTasks)) return {};
  const out: Record<string, Record<string, BackgroundTaskMeta>> = {};
  for (const [rawCid, rawIds] of Object.entries(rawTasks)) {
    if (!Array.isArray(rawIds)) continue;
    const cid = String(rawCid).trim();
    if (!cid) continue;
    const prevBucket = previous?.[cid];
    const bucket: Record<string, BackgroundTaskMeta> = {};
    for (const rawTid of rawIds) {
      const tid = String(rawTid ?? '').trim();
      if (!tid) continue;
      const existing = prevBucket?.[tid];
      bucket[tid] =
        existing && existing.kind !== CLOUD_KIND
          ? { ...existing, kind: EXECUTOR_KIND }
          : { kind: EXECUTOR_KIND };
    }
    if (Object.keys(bucket).length > 0) out[cid] = bucket;
  }
  return out;
}

function normalizeCloudSnapshot(rawCloud: unknown): Record<string, Record<string, BackgroundTaskMeta>> {
  if (!isPlainMap(rawCloud)) return {};
  const out: Record<string, Record<string, BackgroundTaskMeta>> = {};
  for (const [rawCid, rawBucket] of Object.entries(rawCloud)) {
    if (!isPlainMap(rawBucket)) continue;
    const cid = String(rawCid).trim();
    if (!cid) continue;
    const bucket: Record<string, BackgroundTaskMeta> = {};
    for (const [rawTid, rawMeta] of Object.entries(rawBucket)) {
      const tid = String(rawTid).trim();
      if (!tid || !isPlainMap(rawMeta)) continue;
      bucket[tid] = { ...(rawMeta as BackgroundTaskMeta), kind: String(rawMeta.kind || CLOUD_KIND) };
    }
    if (Object.keys(bucket).length > 0) out[cid] = bucket;
  }
  return out;
}

function mergeTaskBuckets(
  executorMap: Record<string, Record<string, BackgroundTaskMeta>>,
  cloudMap: Record<string, Record<string, BackgroundTaskMeta>>,
): BackgroundTaskMap {
  const next: BackgroundTaskMap = {};
  for (const [cid, tasks] of Object.entries(executorMap)) {
    if (Object.keys(tasks).length > 0) next[cid] = { ...tasks };
  }
  for (const [cid, tasks] of Object.entries(cloudMap)) {
    if (Object.keys(tasks).length > 0) next[cid] = { ...(next[cid] ?? {}), ...tasks };
  }
  return next;
}

/**
 * 将 inbox SSE 帧（`inbox_snapshot` / `cloud_background` / `task_status`）归约到会话级后台任务表。
 * - `inbox_snapshot.tasks` 为 `null`（明确不可用）时保留既有执行端任务，缺省（undefined）或对象时整表替换；
 * - `inbox_snapshot.cloud_tasks` 为 `null` 时保留既有云端任务，对象时整表替换；
 * - `cloud_background` 按 `cloud_revision` 单调递增应用，忽略过期乱序帧；
 * - `task_status` 按 `(conversation_id, task_id)` 精确增删，保留 `description` / `device_id` / `startedAt`。
 */
export function reduceInboxBackgroundTasks(
  previous: BackgroundTaskMap = {},
  event: Record<string, unknown> | null | undefined,
): BackgroundTaskMap {
  if (!event || typeof event !== 'object') return previous;
  const type = String(event.type ?? '');
  const prevRevision = getCloudRevision(previous);

  if (type === 'inbox_snapshot') {
    const incoming = String(event.cloud_revision ?? '');
    const executorMap =
      event.tasks === null
        ? extractByKind(previous, (m) => m?.kind !== CLOUD_KIND)
        : normalizeExecutorSnapshot(event.tasks, previous);
    const cloudMap =
      event.cloud_tasks === null
        ? extractByKind(previous, (m) => m?.kind === CLOUD_KIND)
        : normalizeCloudSnapshot(event.cloud_tasks);
    const nextRevision = event.cloud_tasks === null ? incoming || prevRevision : incoming;
    return withCloudRevision(mergeTaskBuckets(executorMap, cloudMap), nextRevision);
  }

  if (type === 'cloud_background') {
    const incoming = String(event.cloud_revision ?? '');
    if (incoming < prevRevision) return previous;
    if (!isPlainMap(event.cloud_tasks)) {
      return incoming > prevRevision ? withCloudRevision(previous, incoming) : previous;
    }
    const executorMap = extractByKind(previous, (m) => m?.kind !== CLOUD_KIND);
    const cloudMap = normalizeCloudSnapshot(event.cloud_tasks);
    return withCloudRevision(mergeTaskBuckets(executorMap, cloudMap), incoming);
  }

  if (type === 'task_status' && event.conversation_id != null) {
    const cid = String(event.conversation_id).trim();
    const taskId = String(event.task_id ?? '').trim();
    const status = String(event.status ?? '').toLowerCase();
    if (!cid || !taskId) return previous;

    const next: BackgroundTaskMap = { ...previous };
    const cur = { ...(previous[cid] ?? {}) };
    if (status === 'running') {
      const existing = cur[taskId];
      const serverStartedAt =
        typeof event.started_at === 'string' && event.started_at.trim()
          ? event.started_at.trim()
          : typeof event.startedAt === 'string' && event.startedAt.trim()
            ? event.startedAt.trim()
            : '';
      cur[taskId] = {
        ...existing,
        kind: EXECUTOR_KIND,
        description:
          typeof event.description === 'string' && event.description.trim()
            ? event.description.trim()
            : existing?.description ?? '',
        deviceId:
          typeof event.device_id === 'string' && event.device_id.trim()
            ? event.device_id.trim()
            : existing?.deviceId ?? '',
        status: 'running',
        ...(serverStartedAt
          ? { startedAt: serverStartedAt }
          : existing?.startedAt
            ? { startedAt: existing.startedAt }
            : {}),
      };
    } else {
      delete cur[taskId];
    }
    if (Object.keys(cur).length > 0) next[cid] = cur;
    else delete next[cid];
    return withCloudRevision(next, prevRevision);
  }

  return previous;
}

/** 顶栏角标数字格式化：与未读角标同口径，>99 封顶 99+。 */
export function formatBackgroundTaskBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  return count > 99 ? '99+' : String(Math.floor(count));
}

export function cloudTaskPresentation(task: BackgroundTaskMeta | null | undefined): CloudTaskPresentation {
  const count = Number(task?.waiting_key_count) || 0;
  const action = '请在客户端解锁目标对话及其绑定的 Agent，再打开目标对话重试；无密钥权限时请先申请授权。';
  const labels: Record<string, string> = {
    waiting_key: '等待解锁',
    running: '正在执行',
    queued: '排队等待执行',
  };
  const statusKey = String(task?.status ?? '');
  return {
    label: labels[statusKey] || '等待完成通知',
    detail:
      statusKey === 'waiting_key' || count > 0
        ? `${count > 0 ? `${count} 条输入等待解锁，尚未执行。` : '输入等待解锁，尚未执行。'}${action}`
        : '',
  };
}

export function cloudTaskEntries(
  tasks: Record<string, BackgroundTaskMeta> | null | undefined,
): CloudTaskEntry[] {
  return Object.entries(tasks ?? {})
    .filter(([, task]) => task?.kind === CLOUD_KIND)
    .map(([id, task]) => ({
      kind: CLOUD_KIND,
      deviceId: CLOUD_KIND,
      deviceName: '其他 Flops 对话',
      groupName: '其他 Flops 对话',
      task: { ...task, task_id: id, started_at: task.startedAt },
      cloudStatus: cloudTaskPresentation(task),
    }));
}

export function unmatchedInboxTaskEntries(
  runningTasks: Record<string, BackgroundTaskMeta> | null | undefined,
  executorEntries: ExecutorTaskEntry[] = [],
  opts: {
    convId?: string;
    onlineIds?: string[];
    onlineDevices?: Array<{ device_id?: string; device_name?: string; online?: boolean }>;
    stateByDev?: Record<string, DeviceTasksState>;
    viewLoading?: boolean;
  } = {},
): UnmatchedInboxTaskEntry[] {
  if (!runningTasks || typeof runningTasks !== 'object') return [];
  const {
    convId = '',
    onlineIds = [],
    onlineDevices = [],
    stateByDev = {},
    viewLoading = false,
  } = opts;
  const matchedIds = new Set<string>();
  for (const entry of executorEntries) {
    const t = entry?.task;
    if (!t || typeof t !== 'object') continue;
    if (convId && String(t.conversation_id ?? '') !== convId) continue;
    for (const candidate of [t.task_id, t.logical_task_id, t.execution_task_id]) {
      const s = String(candidate ?? '').trim();
      if (s) matchedIds.add(s);
    }
  }
  const onlineSet = new Set(onlineIds);
  const devicesById = new Map<string, { device_id?: string; device_name?: string; online?: boolean }>();
  for (const d of onlineDevices) {
    const id = String(d?.device_id ?? '').trim();
    if (id) devicesById.set(id, d);
  }
  const out: UnmatchedInboxTaskEntry[] = [];
  for (const [rawId, meta] of Object.entries(runningTasks)) {
    if (!meta || meta.kind === CLOUD_KIND) continue;
    const id = String(rawId || '').trim();
    if (!id || matchedIds.has(id)) continue;
    const devId = String(meta.deviceId || '').trim();
    const isExternalWait = id.startsWith('xw_');
    const devState = devId ? stateByDev[devId] : null;
    const devInfo = devId ? devicesById.get(devId) : null;
    const deviceName = String(devState?.data?.device_name || devInfo?.device_name || devId || '').trim();
    let fallbackState: UnmatchedInboxTaskEntry['fallbackState'] = 'pending_sync';
    let statusLabel = '运行中';
    let tagLabel = '待同步';
    let desc = String(meta.description || '').trim();
    if (isExternalWait) {
      fallbackState = 'external_wait';
      statusLabel = '等待中';
      tagLabel = '网站等待';
      if (!desc) desc = '外部网站等待';
    } else if (devId && (devState?.data?.online === false || (devicesById.size > 0 && !onlineSet.has(devId)))) {
      fallbackState = 'offline';
      statusLabel = '执行端离线';
      tagLabel = '';
      if (!desc) desc = '本对话后台任务';
    } else if (devId && (devState?.error || devState?.data?.ok === false)) {
      fallbackState = 'error';
      statusLabel = '读取失败';
      tagLabel = '';
      if (!desc) desc = '本对话后台任务';
    } else if (viewLoading) {
      fallbackState = 'syncing';
      statusLabel = '同步中';
      tagLabel = '';
      if (!desc) desc = '本对话后台任务';
    } else if (!desc) {
      desc = '本对话后台任务';
    }
    out.push({
      kind: INBOX_FALLBACK_KIND,
      deviceId: devId || 'inbox',
      deviceName,
      fallbackState,
      statusLabel,
      tagLabel,
      task: {
        ...meta,
        task_id: id,
        description: desc,
        started_at: meta.startedAt || '',
        status: 'running',
        conversation_id: convId,
      },
    });
  }
  return out;
}

export type ReconciledBackgroundTaskItem =
  | (ExecutorTaskEntry & { inboxTaskId: string })
  | (CloudTaskEntry & { inboxTaskId: string })
  | (UnmatchedInboxTaskEntry & { inboxTaskId: string });

/**
 * 以权威 inbox 运行集（`runningTasks`，与顶栏角标同源）为唯一条目集合，对账执行端实时快照：
 * - 条目总数恒等于 `Object.keys(runningTasks).length`（与角标严格一致，不平白增加额外项）；
 * - 命中健康执行端任务时升级为可点进详情的 ExecutorTaskEntry；
 * - 设备列表或对应执行端读取失败时明确标为 error（读取失败/状态未知），绝不把旧列表说成当前状态；
 * - 服务端未提供 started_at 时保持空字符串，绝不捏造客户端收到时间。
 */
export function reconcileConversationBackgroundTasks(
  runningTasks: Record<string, BackgroundTaskMeta> | null | undefined,
  executorEntries: ExecutorTaskEntry[] = [],
  opts: {
    convId?: string;
    onlineIds?: string[];
    onlineDevices?: Array<{ device_id?: string; device_name?: string; online?: boolean }>;
    stateByDev?: Record<string, DeviceTasksState>;
    viewLoading?: boolean;
    devicesError?: string | null;
  } = {},
): ReconciledBackgroundTaskItem[] {
  if (!runningTasks || typeof runningTasks !== 'object') return [];
  const {
    convId = '',
    onlineIds = [],
    onlineDevices = [],
    stateByDev = {},
    viewLoading = false,
    devicesError = null,
  } = opts;

  const onlineSet = new Set(onlineIds);
  const devicesById = new Map<string, { device_id?: string; device_name?: string; online?: boolean }>();
  for (const d of onlineDevices) {
    const id = String(d?.device_id ?? '').trim();
    if (id) devicesById.set(id, d);
  }

  const anyDeviceFailed =
    Boolean(devicesError) ||
    Object.values(stateByDev).some((s) => Boolean(s?.error || s?.data?.ok === false));

  const healthyExecutorEntries = executorEntries.filter((entry) => {
    const t = entry?.task;
    if (!t || typeof t !== 'object') return false;
    if (convId && String(t.conversation_id ?? '') !== convId) return false;
    const devState = stateByDev[entry.deviceId];
    if (devState?.error || devState?.data?.ok === false) return false;
    return true;
  });

  const findMatchingExecutorEntry = (
    inboxId: string,
    preferredDeviceId: string,
  ): ExecutorTaskEntry | null => {
    let fallbackMatch: ExecutorTaskEntry | null = null;
    for (const entry of healthyExecutorEntries) {
      const t = entry.task;
      const matchesId =
        String(t.task_id ?? '').trim() === inboxId ||
        String(t.logical_task_id ?? '').trim() === inboxId ||
        String(t.execution_task_id ?? '').trim() === inboxId;
      if (!matchesId) continue;
      if (!preferredDeviceId || entry.deviceId === preferredDeviceId) return entry;
      if (!fallbackMatch) fallbackMatch = entry;
    }
    return fallbackMatch;
  };

  const out: ReconciledBackgroundTaskItem[] = [];
  for (const [rawId, meta] of Object.entries(runningTasks)) {
    const id = String(rawId || '').trim();
    if (!id || !meta) continue;

    if (meta.kind === CLOUD_KIND) {
      out.push({
        inboxTaskId: id,
        kind: CLOUD_KIND,
        deviceId: CLOUD_KIND,
        deviceName: '其他 Flops 对话',
        groupName: '其他 Flops 对话',
        task: { ...meta, task_id: id, ...(meta.startedAt ? { started_at: meta.startedAt } : {}) },
        cloudStatus: cloudTaskPresentation(meta),
      });
      continue;
    }

    const devId = String(meta.deviceId || '').trim();
    const matched = findMatchingExecutorEntry(id, devId);
    if (matched) {
      out.push({
        ...matched,
        inboxTaskId: id,
      });
      continue;
    }

    const isExternalWait = id.startsWith('xw_');
    const devState = devId ? stateByDev[devId] : null;
    const devInfo = devId ? devicesById.get(devId) : null;
    const deviceName = String(devState?.data?.device_name || devInfo?.device_name || devId || '').trim();

    let fallbackState: UnmatchedInboxTaskEntry['fallbackState'] = 'pending_sync';
    let statusLabel = '状态未知';
    let tagLabel = '待同步';
    let desc = String(meta.description || '').trim();

    if (isExternalWait) {
      fallbackState = 'external_wait';
      statusLabel = '等待中';
      tagLabel = '网站等待';
      if (!desc) desc = '外部网站等待';
    } else if (
      devicesError ||
      (devId && (devState?.error || devState?.data?.ok === false)) ||
      (!devId && anyDeviceFailed)
    ) {
      fallbackState = 'error';
      statusLabel = '读取失败';
      tagLabel = '状态未知';
      if (!desc) desc = '本对话后台任务';
    } else if (
      devId &&
      (devState?.data?.online === false || (devicesById.size > 0 && !onlineSet.has(devId)))
    ) {
      fallbackState = 'offline';
      statusLabel = '执行端离线';
      tagLabel = '';
      if (!desc) desc = '本对话后台任务';
    } else if (viewLoading) {
      fallbackState = 'syncing';
      statusLabel = '同步中';
      tagLabel = '';
      if (!desc) desc = '本对话后台任务';
    } else if (!desc) {
      desc = '本对话后台任务';
    }

    out.push({
      inboxTaskId: id,
      kind: INBOX_FALLBACK_KIND,
      deviceId: devId || 'inbox',
      deviceName,
      fallbackState,
      statusLabel,
      tagLabel,
      task: {
        ...meta,
        task_id: id,
        description: desc,
        started_at: meta.startedAt || '',
        status: fallbackState === 'error' ? 'unknown' : 'running',
        conversation_id: convId,
      },
    });
  }
  return out;
}

export function computeTaskRuntimeSeconds(task: ExecutorBgTaskRecord | null | undefined): number {
  const rt = Number(task?.runtime_seconds);
  if (Number.isFinite(rt) && rt > 0) return rt;
  const started = Number(task?.started_at_ts);
  if (Number.isFinite(started) && started > 0) {
    return Math.max(0, Date.now() / 1000 - started);
  }
  return NaN;
}

export function formatTaskRuntime(seconds: number): string {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return '';
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${h}h${m}m`;
}
