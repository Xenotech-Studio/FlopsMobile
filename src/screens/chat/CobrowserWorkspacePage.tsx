/**
 * CobrowserWorkspacePage —— 对话分屏上区的 CoBrowser 浏览器页（现阶段仅支持本地系统浏览器打开）。
 *
 * 严格约束：
 *  - 默认拒绝（fail-closed）：必须先验证 `/api/local_executor/devices` 设备目录；
 *    目录失败、设备缺失、共享设备（shared=true / `@shared:`）或 401/403 一律清除旧数据并禁止展示/打开；
 *  - 优先只调用 v2 `GET /api/cobrowser/shared_tabs` + 设备目录，不与 v1 `GET /api/cobrowser/windows` 并发；
 *    仅在旧服务端（v2 404）或 v2 空且存在仅支持 v1 的已授权自有设备时，才顺序回退 v1；
 *    （注意：v2 读路径可能惰性清理悬挂索引、v1 读路径可能迁移旧默认页/续 TTL，并非绝对零服务端写副作用）
 *  - 账号 / 会话 / 请求切换同步失效：切换当帧即清空可见态并推进 epoch / openingSeq，阻止旧请求或旧 Linking 回调回写；
 *  - 完整展示未截断的 http(s) URL，明确说明在手机系统浏览器独立访问（非内嵌、不复用电脑 Cookie）、
 *    内网相对远端语义与 query/fragment 可能含参数令牌，绝不改动远端当前标签或 Agent 状态。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {
  CobrowserApiError,
  getCobrowserSharedTabs,
  getCobrowserWindows,
  getLocalExecutorDevices,
} from '../../api';
import { useConversationsStatus } from '../../context/ConversationContext';
import { useSession } from '../../context/SessionContext';
import { useAppTheme } from '../../context/ThemeContext';
import type { AppColors } from '../../theme/appColors';
import { shadowSoft } from '../../theme/shadows';
import {
  subscribeCobrowserSharedSelection,
  subscribeCobrowserSharedTabsChanged,
} from '../../utils/cobrowserBus';
import {
  EMPTY_COBROWSER_SELECTION,
  authorizedCobrowserActionSignature,
  canCopyCobrowserTabUrl,
  canOpenCobrowserTabLocally,
  cobrowserTabMatchesActionSnapshot,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
  refilterCachedCobrowserTabs,
  selectCobrowserTabLocally,
  shouldFallbackToLegacyCobrowserWindows,
  summarizeCobrowserDevices,
  type CobrowserDeviceCatalog,
  type CobrowserSelectionState,
  type CobrowserTabItem,
  type RawCobrowserLegacyWindow,
  type RawCobrowserSharedTab,
} from '../../utils/cobrowserTabs';
import { openCobrowserUrlLocally } from '../../utils/cobrowserUrl';

export type CobrowserWorkspacePageProps = {
  conversationId: string | null;
  /** 当前走马灯是否正停在浏览器这一页（控制前景静默刷新与首次拉取时机）。 */
  isFocused: boolean;
  /** 横屏宽栏分栏模式（ChatScreen `collabSideBySide`）。 */
  useDocumentPageWidth?: boolean;
  /** 顶部 header 高度。 */
  topInset: number;
  /** 滚动区底部安全留白（含 sheet 最低档 + 走马灯指示器）。 */
  bottomInset: number;
  /** 当前可见区底部占用高度（含 sheet 当前档 + 走马灯指示器）。 */
  viewportBottomInset: number;
};

function isAbortError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    ((err as { name?: unknown }).name === 'AbortError' ||
      String((err as { message?: unknown }).message || '').toLowerCase().includes('aborted'))
  );
}

function httpStatusOf(err: unknown): number {
  if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  return 0;
}

function isRouteNotFound(err: unknown): boolean {
  return (
    (err instanceof CobrowserApiError && err.code === 'route_not_found') ||
    httpStatusOf(err) === 404
  );
}

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

function tabIconName(tab: CobrowserTabItem): React.ComponentProps<typeof Ionicons>['name'] {
  if (tab.provenance === 'unverifiable_no_instance') {
    return 'help-circle-outline';
  }
  switch (tab.urlInfo.kind) {
    case 'public_https':
    case 'public_http':
      return 'globe-outline';
    case 'remote_lan':
      return 'wifi-outline';
    case 'remote_loopback':
      return 'laptop-outline';
    case 'internal':
      return tab.urlInfo.isNewtab ? 'browsers-outline' : 'construct-outline';
    case 'credentials_embedded':
      return 'key-outline';
    case 'dangerous':
      return 'shield-outline';
    default:
      return 'document-outline';
  }
}

function formatTabDeviceLine(tab: CobrowserTabItem): string {
  if (tab.provenance === 'unverifiable_no_instance') {
    return '来源设备：无活跃设备实例（无法核验来源）';
  }
  if (tab.urlInfo.kind === 'internal' && tab.urlInfo.isNewtab && tab.devices.length === 0) {
    return '桌面端通用默认页（未绑定特定电脑）';
  }
  if (tab.devices.length === 0) {
    return '未关联到已授权桌面设备';
  }
  if (tab.devices.length === 1) {
    const d = tab.devices[0];
    return `来源设备：${d.deviceName}（${d.online ? '在线' : '离线'}）`;
  }
  const onlineNames = tab.devices.filter((d) => d.online).map((d) => d.deviceName);
  if (onlineNames.length > 0) {
    return `来源设备：${onlineNames.join('、')} 在线（共 ${tab.devices.length} 台）`;
  }
  return `来源设备：${tab.devices.map((d) => d.deviceName).join('、')}（均离线）`;
}

export function CobrowserWorkspacePage({
  conversationId,
  isFocused,
  useDocumentPageWidth = false,
  topInset,
  bottomInset,
  viewportBottomInset,
}: CobrowserWorkspacePageProps) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { session } = useSession();
  const { streamConnected } = useConversationsStatus();

  const sessionKey = session
    ? `${session.user_id}|${session.server_base_url}|${session.access_token}`
    : '';
  const cid = (conversationId || '').trim();
  const ownerKey = `${sessionKey}::${cid}`;

  const [stateOwnerKey, setStateOwnerKey] = useState(ownerKey);
  const [tabs, setTabs] = useState<CobrowserTabItem[]>([]);
  const [selection, setSelection] = useState<CobrowserSelectionState>(EMPTY_COBROWSER_SELECTION);
  const [deviceCatalog, setDeviceCatalog] = useState<CobrowserDeviceCatalog | null>(null);
  const [devicesVerified, setDevicesVerified] = useState(false);
  const [excludedUnauthorizedCount, setExcludedUnauthorizedCount] = useState(0);
  const [unverifiableDeviceCount, setUnverifiableDeviceCount] = useState(0);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deviceVerifyError, setDeviceVerifyError] = useState<string | null>(null);
  const [forbiddenError, setForbiddenError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const lastOwnerKeyRef = useRef(ownerKey);
  const epochRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const openingSeqRef = useRef(0);
  /** 每次授权失效、缓存剔除、会话/账号切换或卸载时同步递增，阻断旧按钮闭包与晚到回调。 */
  const authEpochRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabsRef = useRef<CobrowserTabItem[]>([]);

  // 渲染期同步失效守卫：账号 / 会话切换当帧立即推进全部代次并清空 refs，
  // 阻止跨帧旧标签展示、旧按钮回调以及在途 Linking.openURL 回调写入新会话/新账号。
  if (lastOwnerKeyRef.current !== ownerKey) {
    lastOwnerKeyRef.current = ownerKey;
    epochRef.current += 1;
    fetchSeqRef.current += 1;
    openingSeqRef.current += 1;
    authEpochRef.current += 1;
    tabsRef.current = [];
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }

  const isStateCurrent = stateOwnerKey === ownerKey;
  const visibleTabs = useMemo(() => (isStateCurrent ? tabs : []), [isStateCurrent, tabs]);
  const visibleSelection = isStateCurrent ? selection : EMPTY_COBROWSER_SELECTION;
  const visibleDeviceCatalog = isStateCurrent ? deviceCatalog : null;
  const visibleDevicesVerified = isStateCurrent ? devicesVerified : false;
  const visibleExcludedUnauthorized = isStateCurrent ? excludedUnauthorizedCount : 0;
  const visibleUnverifiableDevices = isStateCurrent ? unverifiableDeviceCount : 0;
  const visibleHasLoaded = isStateCurrent ? hasLoaded : false;
  const visibleLoading = isStateCurrent ? loading : Boolean(session?.access_token && cid);
  const visibleRefreshing = isStateCurrent ? refreshing : false;
  const visibleError = isStateCurrent ? error : null;
  const visibleDeviceVerifyError = isStateCurrent ? deviceVerifyError : null;
  const visibleForbiddenError = isStateCurrent ? forbiddenError : null;
  const visibleAuthExpired = isStateCurrent ? authExpired : false;
  const visibleOpeningKey = isStateCurrent ? openingKey : null;
  const visibleOpenError = isStateCurrent ? openError : null;
  const visibleCopiedKey = isStateCurrent ? copiedKey : null;

  const renderAuthEpoch = authEpochRef.current;
  const hasLoadedRef = useRef(visibleHasLoaded);
  hasLoadedRef.current = visibleHasLoaded;
  const lastFetchedAtRef = useRef(0);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const prevFocusedRef = useRef(isFocused);
  const prevStreamConnectedRef = useRef(streamConnected);

  const cancelInflight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (sseRefreshTimerRef.current !== null) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const clearAuthorizedViewState = useCallback(() => {
    openingSeqRef.current += 1;
    authEpochRef.current += 1;
    tabsRef.current = [];
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
    setExcludedUnauthorizedCount(0);
    setUnverifiableDeviceCount(0);
    setOpeningKey(null);
    setOpenError(null);
    setCopiedKey(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      fetchSeqRef.current += 1;
      openingSeqRef.current += 1;
      authEpochRef.current += 1;
      tabsRef.current = [];
      cancelInflight();
    };
  }, [cancelInflight]);

  const loadSnapshot = useCallback(
    (opts?: { silent?: boolean }) => {
      const activeSession = sessionRef.current;
      const capturedOwnerKey = lastOwnerKeyRef.current;
      if (!activeSession || !activeSession.access_token || !cid) return;
      const capturedEpoch = epochRef.current;
      const seq = ++fetchSeqRef.current;
      const silent = Boolean(opts?.silent && hasLoadedRef.current);

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;

      let terminated = false;
      let devicesDone = false;
      let devicesCatalog: CobrowserDeviceCatalog | null = null;
      let sharedDone = false;
      let sharedOk = false;
      let sharedRouteNotFound = false;
      let sharedRawTabs: RawCobrowserSharedTab[] = [];
      let sharedSelection: { shared_tab_id: string; revision: number } | null = null;
      let sharedErr: unknown = null;
      let v1Started = false;

      const isStillCurrent = () =>
        !terminated &&
        mountedRef.current &&
        !controller.signal.aborted &&
        capturedOwnerKey === lastOwnerKeyRef.current &&
        capturedEpoch === epochRef.current &&
        seq === fetchSeqRef.current;

      const finishRoundFlags = () => {
        if (abortRef.current === controller) abortRef.current = null;
        setLoading(false);
        setRefreshing(false);
      };

      const terminateForUnauthorized = (err: unknown) => {
        if (!isStillCurrent()) return;
        terminated = true;
        clearAuthorizedViewState();
        setDeviceCatalog(null);
        setDevicesVerified(false);
        setAuthExpired(true);
        setForbiddenError(null);
        setDeviceVerifyError(null);
        setError(errorMessageOf(err, '登录状态已过期，请重新登录'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const terminateForForbidden = (err: unknown) => {
        if (!isStillCurrent()) return;
        terminated = true;
        clearAuthorizedViewState();
        setDeviceCatalog(null);
        setDevicesVerified(false);
        setAuthExpired(false);
        setDeviceVerifyError(null);
        setError(null);
        setForbiddenError(errorMessageOf(err, '当前账号无权查看该 CoBrowser 标签'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const terminateForDeviceVerifyFailure = (err: unknown) => {
        if (!isStillCurrent() || isAbortError(err)) return;
        terminated = true;
        clearAuthorizedViewState();
        setDeviceCatalog(null);
        setDevicesVerified(false);
        setAuthExpired(false);
        setForbiddenError(null);
        setError(null);
        setDeviceVerifyError(errorMessageOf(err, '暂时无法验证设备访问授权，请重试'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const applyFinalMerge = (
        legacyWindows: RawCobrowserLegacyWindow[],
        legacyOk: boolean,
        legacyErr: unknown,
      ) => {
        if (!isStillCurrent() || !devicesCatalog) return;
        if (!sharedOk && !legacyOk) {
          const primaryErr = sharedErr ?? legacyErr;
          if (isAbortError(primaryErr)) {
            finishRoundFlags();
            return;
          }
          const bothNotFound =
            sharedRouteNotFound &&
            (legacyErr
              ? isRouteNotFound(legacyErr)
              : devicesCatalog.authorizedBrowserDevices.length === 0);
          setAuthExpired(false);
          setForbiddenError(null);
          setError(
            bothNotFound
              ? '当前服务端版本暂不支持 CoBrowser 标签同步'
              : errorMessageOf(primaryErr, '获取 CoBrowser 标签失败'),
          );
          setHasLoaded(true);
          finishRoundFlags();
          return;
        }

        const merged = mergeCobrowserTabs({
          conversationId: cid,
          sharedTabs: sharedRawTabs,
          legacyWindows,
          devices: devicesCatalog,
          devicesVerified: true,
        });

        const prevActionSig = authorizedCobrowserActionSignature(tabsRef.current);
        const nextActionSig = authorizedCobrowserActionSignature(merged.tabs);
        const actionsChanged = prevActionSig !== nextActionSig || merged.tabs.length === 0;

        lastFetchedAtRef.current = Date.now();
        tabsRef.current = merged.tabs;
        setAuthExpired(false);
        setForbiddenError(null);
        setError(null);
        setExcludedUnauthorizedCount(merged.excludedUnauthorizedCount);
        setUnverifiableDeviceCount(merged.unverifiableDeviceCount);
        setTabs(merged.tabs);
        setSelection((prev) => reconcileCobrowserSelection(prev, merged.tabs, sharedSelection));
        if (actionsChanged) {
          openingSeqRef.current += 1;
          authEpochRef.current += 1;
          if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
          }
          setOpeningKey(null);
          setOpenError(null);
          setCopiedKey(null);
        }
        setHasLoaded(true);
        finishRoundFlags();
      };

      const maybeFinalizeIfBothReady = () => {
        if (!isStillCurrent() || !devicesDone || !sharedDone || !devicesCatalog) return;
        if (
          !v1Started &&
          shouldFallbackToLegacyCobrowserWindows({
            devicesVerified: true,
            devices: devicesCatalog,
            sharedRouteNotFound,
            sharedOk,
            sharedRawCount: sharedRawTabs.length,
          })
        ) {
          v1Started = true;
          getCobrowserWindows(activeSession, cid, { signal: controller.signal }).then(
            (winResp) => {
              if (!isStillCurrent()) return;
              applyFinalMerge(winResp.windows as RawCobrowserLegacyWindow[], true, null);
            },
            (e) => {
              if (!isStillCurrent() || isAbortError(e)) return;
              const status = httpStatusOf(e);
              if (status === 401) {
                terminateForUnauthorized(e);
                return;
              }
              if (status === 403) {
                terminateForForbidden(e);
                return;
              }
              applyFinalMerge([], false, e);
            },
          );
          return;
        }
        applyFinalMerge([], false, null);
      };

      setStateOwnerKey(capturedOwnerKey);
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
        setDeviceVerifyError(null);
        setForbiddenError(null);
      }

      // 并发发起设备目录与 v2 shared_tabs，但各自响应到达即刻独立处理（绝不等 Promise.allSettled 齐备）：
      //  - 任一方 401/403 或目录失败：立刻同步令旧缓存与旧回调失效，并 abort 另一在途请求；
      //  - 目录先成功返回：立刻按最新授权重过滤旧缓存，即使 v2 挂起永不返回也不保留失权标签。
      getLocalExecutorDevices(activeSession, { signal: controller.signal }).then(
        (res) => {
          if (!isStillCurrent()) return;
          const nextCatalog = normalizeCobrowserDevices(res?.devices);
          devicesDone = true;
          devicesCatalog = nextCatalog;
          setDeviceCatalog(nextCatalog);
          setDevicesVerified(true);
          setDeviceVerifyError(null);

          const currentCachedTabs = tabsRef.current;
          if (currentCachedTabs.length > 0) {
            const prevActionSig = authorizedCobrowserActionSignature(currentCachedTabs);
            const refiltered = refilterCachedCobrowserTabs(currentCachedTabs, nextCatalog);
            const nextActionSig = authorizedCobrowserActionSignature(refiltered.tabs);
            tabsRef.current = refiltered.tabs;
            setTabs(refiltered.tabs);
            setExcludedUnauthorizedCount(refiltered.excludedUnauthorizedCount);
            setUnverifiableDeviceCount(refiltered.unverifiableDeviceCount);
            setSelection((prev) => reconcileCobrowserSelection(prev, refiltered.tabs));
            if (
              prevActionSig !== nextActionSig ||
              refiltered.tabs.length !== currentCachedTabs.length ||
              refiltered.tabs.length === 0
            ) {
              openingSeqRef.current += 1;
              authEpochRef.current += 1;
              if (copyTimerRef.current !== null) {
                clearTimeout(copyTimerRef.current);
                copyTimerRef.current = null;
              }
              setOpeningKey(null);
              setOpenError(null);
              setCopiedKey(null);
            }
          }
          maybeFinalizeIfBothReady();
        },
        (err) => {
          if (!isStillCurrent() || isAbortError(err)) return;
          const status = httpStatusOf(err);
          if (status === 401) {
            terminateForUnauthorized(err);
            return;
          }
          if (status === 403) {
            terminateForForbidden(err);
            return;
          }
          terminateForDeviceVerifyFailure(err);
        },
      );

      getCobrowserSharedTabs(activeSession, cid, { signal: controller.signal }).then(
        (res) => {
          if (!isStillCurrent()) return;
          sharedDone = true;
          sharedOk = true;
          sharedRawTabs = res.shared_tabs as RawCobrowserSharedTab[];
          sharedSelection = res.shared_selection;
          maybeFinalizeIfBothReady();
        },
        (err) => {
          if (!isStillCurrent() || isAbortError(err)) return;
          const status = httpStatusOf(err);
          if (status === 401) {
            terminateForUnauthorized(err);
            return;
          }
          if (status === 403) {
            terminateForForbidden(err);
            return;
          }
          sharedDone = true;
          sharedOk = false;
          sharedRouteNotFound = isRouteNotFound(err);
          sharedErr = err;
          maybeFinalizeIfBothReady();
        },
      );
    },
    [cid, clearAuthorizedViewState],
  );

  const scheduleCoalescedRefresh = useCallback(() => {
    if (sseRefreshTimerRef.current !== null) return;
    sseRefreshTimerRef.current = setTimeout(() => {
      sseRefreshTimerRef.current = null;
      if (!mountedRef.current) return;
      loadSnapshot({ silent: true });
    }, 120);
  }, [loadSnapshot]);

  // 会话或登录态切换：清理残留定时器并触发新拉取
  useEffect(() => {
    lastFetchedAtRef.current = 0;
    cancelInflight();
    tabsRef.current = [];
    setStateOwnerKey(ownerKey);
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
    setDeviceCatalog(null);
    setDevicesVerified(false);
    setExcludedUnauthorizedCount(0);
    setUnverifiableDeviceCount(0);
    setHasLoaded(false);
    setLoading(false);
    setRefreshing(false);
    setError(null);
    setDeviceVerifyError(null);
    setForbiddenError(null);
    setAuthExpired(false);
    setOpeningKey(null);
    setOpenError(null);
    setCopiedKey(null);

    if (sessionRef.current?.access_token && cid) {
      loadSnapshot();
    }
  }, [ownerKey, cid, cancelInflight, loadSnapshot]);

  // 从邻页滑入浏览器页时静默对账一次
  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = isFocused;
    if (!wasFocused && isFocused && sessionRef.current?.access_token && cid) {
      if (!hasLoadedRef.current) {
        loadSnapshot();
      } else if (Date.now() - lastFetchedAtRef.current > 1500) {
        loadSnapshot({ silent: true });
      }
    }
  }, [isFocused, cid, loadSnapshot]);

  // 订阅 inbox SSE：实时感知桌面端 / Agent 变更
  useEffect(() => {
    if (!cid || !sessionKey) return;
    const unsubTabs = subscribeCobrowserSharedTabsChanged((changedCid) => {
      if (changedCid !== cid) return;
      scheduleCoalescedRefresh();
    });
    const unsubSel = subscribeCobrowserSharedSelection((ev) => {
      if (ev.conversationId !== cid) return;
      setSelection((prev) =>
        reconcileCobrowserSelection(prev, tabsRef.current, {
          sharedTabId: ev.sharedTabId,
          revision: ev.revision,
        }),
      );
      if (ev.sharedTabId && !tabsRef.current.some((t) => t.key === `shared:${ev.sharedTabId}`)) {
        scheduleCoalescedRefresh();
      }
    });
    return () => {
      unsubTabs();
      unsubSel();
    };
  }, [cid, sessionKey, scheduleCoalescedRefresh]);

  // inbox SSE 断线重连后对账刷新
  useEffect(() => {
    const prev = prevStreamConnectedRef.current;
    prevStreamConnectedRef.current = streamConnected;
    if (!prev && streamConnected && cid && sessionRef.current?.access_token && isFocusedRef.current) {
      loadSnapshot({ silent: true });
    }
  }, [streamConnected, cid, loadSnapshot]);

  // 从系统浏览器切回 App（后台 → 前台）时清理临时打开态并静默刷新
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active' || !mountedRef.current) return;
      setOpeningKey(null);
      if (cid && sessionRef.current?.access_token && isFocusedRef.current) {
        loadSnapshot({ silent: true });
      }
    });
    return () => sub.remove();
  }, [cid, loadSnapshot]);

  const selectedTab = useMemo(() => {
    if (visibleTabs.length === 0) return null;
    if (visibleSelection.selectedKey) {
      const hit = visibleTabs.find((t) => t.key === visibleSelection.selectedKey);
      if (hit) return hit;
    }
    return visibleTabs[0];
  }, [visibleTabs, visibleSelection.selectedKey]);

  const deviceSummary = useMemo(
    () => summarizeCobrowserDevices(visibleDeviceCatalog, visibleDevicesVerified),
    [visibleDeviceCatalog, visibleDevicesVerified],
  );

  const handleSelectTab = useCallback((tabKey: string) => {
    setOpenError(null);
    setSelection((prev) => selectCobrowserTabLocally(prev, tabsRef.current, tabKey));
  }, []);

  const handleOpenLocally = useCallback(
    async (tab: CobrowserTabItem, capturedAuthEpoch: number) => {
      const capturedOwnerKey = ownerKey;
      const capturedEpoch = epochRef.current;
      const latestMatch = tabsRef.current.find(
        (t) => cobrowserTabMatchesActionSnapshot(t, tab) && canOpenCobrowserTabLocally(t),
      );
      if (
        !latestMatch ||
        !canOpenCobrowserTabLocally(tab) ||
        !mountedRef.current ||
        capturedOwnerKey !== lastOwnerKeyRef.current ||
        capturedAuthEpoch !== authEpochRef.current
      ) {
        return;
      }
      const openSeq = ++openingSeqRef.current;
      setOpenError(null);
      setOpeningKey(latestMatch.key);
      try {
        const result = await openCobrowserUrlLocally(latestMatch.rawUrl);
        if (
          !mountedRef.current ||
          capturedOwnerKey !== lastOwnerKeyRef.current ||
          capturedEpoch !== epochRef.current ||
          capturedAuthEpoch !== authEpochRef.current ||
          openSeq !== openingSeqRef.current ||
          !tabsRef.current.some(
            (t) => cobrowserTabMatchesActionSnapshot(t, latestMatch) && canOpenCobrowserTabLocally(t),
          )
        ) {
          return;
        }
        if (!result.ok) {
          setOpenError(result.message);
        }
      } finally {
        if (
          mountedRef.current &&
          capturedOwnerKey === lastOwnerKeyRef.current &&
          capturedEpoch === epochRef.current &&
          capturedAuthEpoch === authEpochRef.current &&
          openSeq === openingSeqRef.current
        ) {
          setOpeningKey((cur) => (cur === latestMatch.key ? null : cur));
        }
      }
    },
    [ownerKey],
  );

  const handleCopyUrl = useCallback(
    (tab: CobrowserTabItem, capturedAuthEpoch: number) => {
      const latestMatch = tabsRef.current.find(
        (t) => cobrowserTabMatchesActionSnapshot(t, tab) && canCopyCobrowserTabUrl(t),
      );
      if (
        !latestMatch ||
        !canCopyCobrowserTabUrl(tab) ||
        !latestMatch.urlInfo.displayUrl ||
        !mountedRef.current ||
        ownerKey !== lastOwnerKeyRef.current ||
        capturedAuthEpoch !== authEpochRef.current
      ) {
        return;
      }
      const capturedOwnerKey = ownerKey;
      const capturedEpoch = epochRef.current;
      Clipboard.setString(latestMatch.urlInfo.openUrl || latestMatch.urlInfo.displayUrl);
      setCopiedKey(latestMatch.key);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (
          mountedRef.current &&
          capturedOwnerKey === lastOwnerKeyRef.current &&
          capturedEpoch === epochRef.current &&
          capturedAuthEpoch === authEpochRef.current
        ) {
          setCopiedKey(null);
        }
      }, 1500);
    },
    [ownerKey],
  );

  const centeredPadding = {
    paddingTop: topInset,
    paddingBottom: viewportBottomInset,
  };

  // 1. 未登录 / 401 登录过期
  if (!session || !session.access_token || visibleAuthExpired) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-auth-state">
        <Ionicons
          name="lock-closed-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>{visibleAuthExpired ? '登录状态已过期' : '当前未登录'}</Text>
        <Text style={styles.stateHint}>
          {visibleAuthExpired
            ? '请重新登录 Flops 账号后再同步当前对话的 CoBrowser 标签。'
            : '登录账号后，可在此查看当前对话已有的 CoBrowser 标签并用手机浏览器打开。'}
        </Text>
      </View>
    );
  }

  // 2. 新对话尚未创建 ID
  if (!cid) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-no-conversation">
        <Ionicons
          name="globe-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>还没有浏览器标签</Text>
        <Text style={styles.stateHint}>
          发送消息创建对话后，桌面端 CoBrowser 的真实标签会自动同步到这里。
        </Text>
      </View>
    );
  }

  // 3. 首次加载中
  if (visibleLoading && !visibleHasLoaded && visibleTabs.length === 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-loading">
        <ActivityIndicator size="small" color={colors.textSecondary} />
        <Text style={styles.loadingText}>正在验证设备授权并同步标签…</Text>
      </View>
    );
  }

  // 4. 403 无权访问（已清空全部旧标签，禁止打开/复制）
  if (visibleForbiddenError) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-forbidden-state">
        <Ionicons
          name="shield-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>无权访问 CoBrowser 标签</Text>
        <Text style={styles.stateHint}>{visibleForbiddenError}</Text>
        <TouchableOpacity
          testID="cobrowser-retry-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="重新验证访问权限"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 5. 设备目录请求失败：明确区分「暂时无法验证设备授权」与「无标签」
  if (visibleDeviceVerifyError) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-device-verify-error">
        <Ionicons
          name="shield-half-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>暂时无法验证设备授权</Text>
        <Text style={styles.stateHint}>
          设备目录获取失败（{visibleDeviceVerifyError}），为保障访问边界暂不展示或打开浏览器标签，请稍后重试。
        </Text>
        <TouchableOpacity
          testID="cobrowser-retry-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="重试验证设备授权"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 6. 关联设备不在当前设备目录中（含目录移除原设备 + 本轮标签接口 503）：保守停用，不臆测未授权或自有
  if (visibleTabs.length === 0 && visibleUnverifiableDevices > 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-source-unverifiable">
        <Ionicons
          name="help-circle-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>无法验证标签来源</Text>
        <Text style={styles.stateHint}>
          当前设备目录中未找到对应桌面设备（可能离线过期、设备移除或权限变更），已保守停用展示与打开（不直接判定为未授权）。
          {visibleError ? ` 最近一次同步失败：${visibleError}` : ''}
        </Text>
        <TouchableOpacity
          testID="cobrowser-retry-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="重试验证浏览器标签来源"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 7. 明确来自共享设备或无浏览器能力设备的未授权标签被隐藏
  if (visibleTabs.length === 0 && visibleExcludedUnauthorized > 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-unauthorized-filtered">
        <Ionicons
          name="shield-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>已隐藏未授权设备标签</Text>
        <Text style={styles.stateHint}>
          检测到 {visibleExcludedUnauthorized} 个来自共享执行端或无浏览器权限设备的标签，按安全策略已隐藏且不提供本地打开。
          {visibleError ? ` 最近一次同步失败：${visibleError}` : ''}
        </Text>
        <TouchableOpacity
          testID="cobrowser-refresh-empty-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="刷新浏览器标签"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>刷新</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 8. 首次拉取标签失败（无已展示标签、无被重过滤项）
  if (visibleError && visibleTabs.length === 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-error">
        <Ionicons
          name="cloud-offline-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>无法获取浏览器标签</Text>
        <Text style={styles.stateHint}>{visibleError}</Text>
        <TouchableOpacity
          testID="cobrowser-retry-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="重试获取浏览器标签"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>重试</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 8. 真正无标签（按设备状态诚实说明，绝不制造假标签）
  if (visibleTabs.length === 0) {
    const emptyTitle =
      deviceSummary.kind === 'no_browser_device'
        ? '暂无可用的桌面端 CoBrowser'
        : '当前对话还没有浏览器标签';
    const emptyHint =
      deviceSummary.kind === 'no_browser_device'
        ? '当前账号下没有已授权且支持 CoBrowser 的自有桌面设备（共享给你的设备不支持浏览器访问）。在自己的电脑上登录 FlopsDesktop 并打开网页后，标签会同步到这里。'
        : deviceSummary.kind === 'all_offline'
          ? `关联的桌面设备当前离线（${deviceSummary.label}）。电脑端上线并在本对话打开网页后，真实标签会同步到这里。`
          : '在电脑端 CoBrowser 中打开网页，或让 Agent 使用浏览器后，真实标签会同步到这里。手机端不会凭空创建标签。';

    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-empty">
        <Ionicons
          name="globe-outline"
          size={38}
          color={colors.placeholder}
          style={styles.stateIcon}
        />
        <Text style={styles.stateTitle}>{emptyTitle}</Text>
        <Text style={styles.stateHint}>{emptyHint}</Text>
        <TouchableOpacity
          testID="cobrowser-refresh-empty-btn"
          style={styles.retryBtn}
          onPress={() => {
            loadSnapshot();
          }}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="刷新浏览器标签"
        >
          <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          <Text style={styles.retryBtnText}>刷新</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 9. 正常内容态：完整展示未截断 URL + 本地打开入口 + 多标签本地切换列表
  const scrollBottomPadding = Math.max(bottomInset, viewportBottomInset) + 16;
  const activeTab = selectedTab!;
  const isRemoteSelected = activeTab.key === visibleSelection.remoteSelectedKey;
  const isOpening = visibleOpeningKey === activeTab.key;
  const isNoInstanceUnverifiable = activeTab.provenance === 'unverifiable_no_instance';
  const effectiveCanOpen = canOpenCobrowserTabLocally(activeTab);
  const effectiveCanCopy = canCopyCobrowserTabUrl(activeTab);
  const effectiveBadge = isNoInstanceUnverifiable ? '无法验证来源' : activeTab.urlInfo.badge;
  const effectiveExplanation = isNoInstanceUnverifiable
    ? '该共享标签当前没有设备实例（仅保留服务端 canonical 网址），协议未提供可核验的来源设备字段，已保守禁用本地打开（不代表判定为未授权）。如需使用，请先在自己的桌面端 FlopsDesktop 打开该标签后再刷新。'
    : activeTab.urlInfo.explanation;
  const tabOfflineNote =
    visibleDevicesVerified &&
    !isNoInstanceUnverifiable &&
    !activeTab.hasOnlineDevice &&
    activeTab.devices.length > 0
      ? activeTab.urlInfo.kind === 'remote_lan'
        ? '对应电脑当前离线，如该内网地址依赖该电脑上的服务，手机端可能暂时无法访问。'
        : effectiveCanOpen
          ? '对应电脑当前离线，但不影响手机系统浏览器独立访问公网网页。'
          : null
      : null;

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={[
        styles.scrollContent,
        { paddingTop: topInset + 8, paddingBottom: scrollBottomPadding },
      ]}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      testID="cobrowser-content-scroll"
    >
      <View
        style={[
          styles.column,
          useDocumentPageWidth ? styles.columnWide : styles.columnCompact,
        ]}
      >
        <View style={styles.topStatusRow}>
          <View style={styles.statusChip}>
            <View
              style={[
                styles.statusDot,
                deviceSummary.kind === 'online'
                  ? styles.statusDotOnline
                  : styles.statusDotOffline,
              ]}
            />
            <Text style={styles.statusChipText} numberOfLines={1}>
              {deviceSummary.label} · {visibleTabs.length} 个标签
            </Text>
          </View>
          <TouchableOpacity
            testID="cobrowser-refresh-btn"
            style={styles.refreshIconBtn}
            onPress={() => {
              loadSnapshot({ silent: true });
            }}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="刷新浏览器标签"
          >
            {visibleRefreshing ? (
              <ActivityIndicator size="small" color={colors.textSecondary} />
            ) : (
              <Ionicons name="refresh-outline" size={16} color={colors.textSecondary} />
            )}
          </TouchableOpacity>
        </View>

        {visibleError ? (
          <View style={styles.inlineWarnBar} testID="cobrowser-inline-refresh-error">
            <Text style={styles.inlineWarnText} numberOfLines={2}>
              同步失败：{visibleError}
            </Text>
            <TouchableOpacity
              onPress={() => {
                loadSnapshot({ silent: true });
              }}
              activeOpacity={0.7}
            >
              <Text style={styles.inlineWarnAction}>重试</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        <View style={styles.card} testID="cobrowser-selected-card">
          <View style={styles.cardHeader}>
            <View style={styles.cardTitleRow}>
              <Ionicons
                name={tabIconName(activeTab)}
                size={17}
                color={effectiveCanOpen ? colors.textPrimary : colors.textMuted}
                style={styles.cardLeadingIcon}
              />
              <Text style={styles.cardTitle} numberOfLines={2}>
                {activeTab.title}
              </Text>
            </View>
            <View style={styles.badgeRow}>
              {isRemoteSelected ? (
                <View style={styles.remoteBadge}>
                  <Text style={styles.remoteBadgeText}>电脑当前</Text>
                </View>
              ) : null}
              {effectiveBadge ? (
                <View
                  style={[
                    styles.urlBadge,
                    isNoInstanceUnverifiable
                      ? styles.urlBadgeWarn
                      : !effectiveCanOpen
                        ? styles.urlBadgeBlocked
                        : activeTab.urlInfo.kind === 'remote_lan'
                          ? styles.urlBadgeWarn
                          : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.urlBadgeText,
                      !isNoInstanceUnverifiable && !effectiveCanOpen
                        ? styles.urlBadgeTextBlocked
                        : null,
                    ]}
                  >
                    {effectiveBadge}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {/* 完整展示 URL，绝不擅自截断（让用户打开前看清完整链接含参数/片段） */}
          {activeTab.urlInfo.displayUrl ? (
            <View style={styles.urlBox}>
              <Text
                style={styles.urlText}
                selectable={effectiveCanCopy}
                testID="cobrowser-selected-url"
              >
                {activeTab.urlInfo.displayUrl}
              </Text>
            </View>
          ) : null}

          <Text style={styles.deviceMetaText} numberOfLines={1}>
            {formatTabDeviceLine(activeTab)}
          </Text>

          <View
            style={[
              styles.noticeBox,
              !isNoInstanceUnverifiable && !effectiveCanOpen ? styles.noticeBoxBlocked : null,
            ]}
            testID="cobrowser-url-notice"
          >
            <Ionicons
              name={
                isNoInstanceUnverifiable
                  ? 'help-circle-outline'
                  : !effectiveCanOpen
                    ? 'shield-outline'
                    : activeTab.urlInfo.kind === 'remote_lan'
                      ? 'warning-outline'
                      : 'information-circle-outline'
              }
              size={15}
              color={
                !isNoInstanceUnverifiable && !effectiveCanOpen
                  ? colors.dangerTextDark
                  : colors.textSecondary
              }
              style={styles.noticeIcon}
            />
            <View style={styles.noticeTextWrap}>
              <Text
                style={[
                  styles.noticeText,
                  !isNoInstanceUnverifiable && !effectiveCanOpen ? styles.noticeTextBlocked : null,
                ]}
              >
                {effectiveExplanation}
              </Text>
              {effectiveCanOpen && activeTab.urlInfo.hasQueryOrFragment ? (
                <Text style={styles.noticeSubText}>
                  完整链接含查询参数或片段（可能含站点临时令牌），打开即原样交给手机系统浏览器。
                </Text>
              ) : null}
              {tabOfflineNote ? (
                <Text style={styles.noticeSubText}>{tabOfflineNote}</Text>
              ) : null}
            </View>
          </View>

          {effectiveCanOpen || effectiveCanCopy ? (
            <View style={styles.actionsRow}>
              {effectiveCanOpen ? (
                <TouchableOpacity
                  testID="cobrowser-open-local-btn"
                  style={[styles.primaryBtn, isOpening && styles.primaryBtnDisabled]}
                  onPress={() => {
                    handleOpenLocally(activeTab, renderAuthEpoch);
                  }}
                  disabled={isOpening}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="在手机系统浏览器中打开"
                >
                  {isOpening ? (
                    <ActivityIndicator size="small" color={colors.onPrimary} />
                  ) : (
                    <Ionicons name="open-outline" size={16} color={colors.onPrimary} />
                  )}
                  <Text style={styles.primaryBtnText}>
                    {isOpening ? '正在打开…' : '在手机浏览器打开'}
                  </Text>
                </TouchableOpacity>
              ) : null}

              {effectiveCanCopy && activeTab.urlInfo.displayUrl ? (
                <TouchableOpacity
                  testID="cobrowser-copy-url-btn"
                  style={styles.secondaryBtn}
                  onPress={() => handleCopyUrl(activeTab, renderAuthEpoch)}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel="复制链接"
                >
                  <Ionicons
                    name={visibleCopiedKey === activeTab.key ? 'checkmark-outline' : 'copy-outline'}
                    size={15}
                    color={colors.textPrimary}
                  />
                  <Text style={styles.secondaryBtnText}>
                    {visibleCopiedKey === activeTab.key ? '已复制' : '复制链接'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {visibleOpenError ? (
            <View style={styles.openErrorBox} testID="cobrowser-open-error">
              <Ionicons name="alert-circle-outline" size={15} color={colors.danger} />
              <Text style={styles.openErrorText}>{visibleOpenError}</Text>
            </View>
          ) : null}
        </View>

        {visibleTabs.length > 1 ? (
          <View style={styles.tabListSection} testID="cobrowser-tab-list">
            <Text style={styles.sectionLabel}>
              本对话真实标签（{visibleTabs.length}）· 仅本地切换查看，不改动电脑端
            </Text>
            <View style={styles.tabListCard}>
              {visibleTabs.map((tab, idx) => {
                const selected = tab.key === activeTab.key;
                const remoteActive = tab.key === visibleSelection.remoteSelectedKey;
                const subText =
                  tab.provenance === 'unverifiable_no_instance'
                    ? '无法验证来源 · 已禁用打开'
                    : tab.urlInfo.host ||
                      tab.urlInfo.badge ||
                      tab.urlInfo.displayUrl ||
                      '无网址';
                return (
                  <TouchableOpacity
                    key={tab.key}
                    testID={`cobrowser-tab-row-${tab.id}`}
                    style={[
                      styles.tabRow,
                      idx > 0 && styles.tabRowBorder,
                      selected && styles.tabRowSelected,
                    ]}
                    onPress={() => handleSelectTab(tab.key)}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                  >
                    <Ionicons
                      name={tabIconName(tab)}
                      size={16}
                      color={selected ? colors.textPrimary : colors.textMuted}
                      style={styles.tabRowIcon}
                    />
                    <View style={styles.tabRowTextCol}>
                      <View style={styles.tabRowTitleLine}>
                        <Text
                          style={[styles.tabRowTitle, selected && styles.tabRowTitleSelected]}
                          numberOfLines={1}
                        >
                          {tab.title}
                        </Text>
                        {remoteActive ? (
                          <View style={styles.miniRemotePill}>
                            <Text style={styles.miniRemotePillText}>电脑当前</Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.tabRowSub} numberOfLines={1}>
                        {subText}
                        {tab.devices.length > 0 ? ` · ${tab.devices[0].deviceName}` : ''}
                      </Text>
                    </View>
                    {selected ? (
                      <Ionicons name="checkmark" size={16} color={colors.textPrimary} />
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

function createStyles(c: AppColors) {
  return StyleSheet.create({
    scroll: { flex: 1 },
    scrollContent: { flexGrow: 1 },
    column: { width: '100%', alignSelf: 'center', paddingHorizontal: 14, gap: 10 },
    columnCompact: { maxWidth: 420 },
    columnWide: { maxWidth: 560 },
    centered: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 28,
    },
    stateIcon: { marginBottom: 10, opacity: 0.65 },
    stateTitle: {
      fontSize: 15,
      fontWeight: '600',
      color: c.textPrimary,
      textAlign: 'center',
      marginBottom: 6,
    },
    stateHint: {
      fontSize: 13,
      lineHeight: 19,
      color: c.textMuted,
      textAlign: 'center',
      maxWidth: 320,
    },
    loadingText: {
      marginTop: 10,
      fontSize: 13,
      color: c.textMuted,
    },
    retryBtn: {
      marginTop: 14,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 18,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      ...shadowSoft,
    },
    retryBtnText: { fontSize: 13, fontWeight: '600', color: c.textPrimary },
    topStatusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      paddingHorizontal: 2,
    },
    statusChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexShrink: 1,
    },
    statusDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
    },
    statusDotOnline: { backgroundColor: c.success },
    statusDotOffline: { backgroundColor: c.placeholder },
    statusChipText: {
      fontSize: 12,
      fontWeight: '500',
      color: c.textMuted,
      flexShrink: 1,
    },
    refreshIconBtn: {
      width: 30,
      height: 30,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    inlineWarnBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 12,
      backgroundColor: c.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    inlineWarnText: { flex: 1, fontSize: 12, color: c.textMuted },
    inlineWarnAction: { fontSize: 12, fontWeight: '600', color: c.link },
    card: {
      backgroundColor: c.surface,
      borderRadius: 16,
      padding: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      gap: 10,
      ...shadowSoft,
    },
    cardHeader: { gap: 6 },
    cardTitleRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 7,
    },
    cardLeadingIcon: { marginTop: 2 },
    cardTitle: {
      flex: 1,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: c.textPrimary,
    },
    badgeRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    remoteBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 10,
      backgroundColor: c.surfaceMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    remoteBadgeText: {
      fontSize: 11,
      fontWeight: '600',
      color: c.textSecondary,
    },
    urlBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 10,
      backgroundColor: c.surfaceMuted,
    },
    urlBadgeWarn: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderD4,
    },
    urlBadgeBlocked: {
      backgroundColor: c.errorBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.roseBorder,
    },
    urlBadgeText: {
      fontSize: 11,
      fontWeight: '600',
      color: c.textSecondary,
    },
    urlBadgeTextBlocked: {
      color: c.dangerTextDark,
    },
    urlBox: {
      backgroundColor: c.surfaceMuted,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 7,
    },
    urlText: {
      fontSize: 12,
      lineHeight: 17,
      color: c.textSecondary,
    },
    deviceMetaText: {
      fontSize: 12,
      color: c.textMuted,
    },
    noticeBox: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 7,
      backgroundColor: c.surfaceMuted,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    noticeBoxBlocked: {
      backgroundColor: c.errorBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.roseBorder,
    },
    noticeIcon: { marginTop: 1 },
    noticeTextWrap: { flex: 1, gap: 4 },
    noticeText: {
      fontSize: 12,
      lineHeight: 17,
      color: c.textSecondary,
    },
    noticeTextBlocked: {
      color: c.dangerTextDark,
    },
    noticeSubText: {
      fontSize: 12,
      lineHeight: 17,
      color: c.textMuted,
    },
    actionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginTop: 2,
    },
    primaryBtn: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      backgroundColor: c.primary,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 12,
    },
    primaryBtnDisabled: { opacity: 0.7 },
    primaryBtnText: {
      fontSize: 14,
      fontWeight: '600',
      color: c.onPrimary,
    },
    secondaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      backgroundColor: c.surfaceMuted,
      borderRadius: 12,
      paddingVertical: 10,
      paddingHorizontal: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    secondaryBtnText: {
      fontSize: 13,
      fontWeight: '500',
      color: c.textPrimary,
    },
    openErrorBox: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 6,
      backgroundColor: c.errorBg,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.roseBorder,
    },
    openErrorText: {
      flex: 1,
      fontSize: 12,
      lineHeight: 17,
      color: c.dangerTextDark,
    },
    tabListSection: { gap: 6 },
    sectionLabel: {
      fontSize: 12,
      fontWeight: '500',
      color: c.textMuted,
      paddingHorizontal: 2,
    },
    tabListCard: {
      backgroundColor: c.surface,
      borderRadius: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      overflow: 'hidden',
      ...shadowSoft,
    },
    tabRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    tabRowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.borderSubtle,
    },
    tabRowSelected: {
      backgroundColor: c.surfaceMuted,
    },
    tabRowIcon: { flexShrink: 0 },
    tabRowTextCol: { flex: 1, gap: 2 },
    tabRowTitleLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    tabRowTitle: {
      flexShrink: 1,
      fontSize: 13,
      fontWeight: '500',
      color: c.textSecondary,
    },
    tabRowTitleSelected: {
      fontWeight: '600',
      color: c.textPrimary,
    },
    tabRowSub: {
      fontSize: 11,
      color: c.textMuted,
    },
    miniRemotePill: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 8,
      backgroundColor: c.toolBadgeBg,
    },
    miniRemotePillText: {
      fontSize: 10,
      fontWeight: '600',
      color: c.toolBadgeText,
    },
  });
}
