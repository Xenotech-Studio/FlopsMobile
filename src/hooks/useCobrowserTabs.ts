/**
 * useCobrowserTabs —— 会话级真实 CoBrowser 标签同步与设备授权守卫 hook。
 *
 * 供 `WorkspaceBody` 在工作区挂载时统一拉取并维持当前对话的真实 CoBrowser 标签列表，
 * 让**每一个真实浏览器标签页**都能作为底部走马灯点点里的独立页面（与文档/项目标签同构）。
 *
 * 完整保留并强化全部安全与并发不变量：
 *  1. 独立单路响应即时处理（绝不等 Promise.allSettled 齐备）：
 *     - 设备目录先返 401/403/500 或网络失败 → 立即清空可见标签（卸载所有 WebView）并 abort 挂起的 v2；
 *     - 设备目录先成功但移除原设备或降级无浏览器能力 → 即使 v2 挂起永不返回，也立刻重过滤旧缓存并卸载失权 WebView；
 *     - v2/v1 先返 401/403 → 立即清空可见标签并 abort 挂起的目录请求；
 *  2. 顺序 v1 fallback：仅在设备目录验证通过、存在已授权自有浏览器设备，且 v2 404 或 v2 空 + 仅 v1 设备时顺序回退；
 *  3. 同步 `ownerKey = ${sessionKey}::${cid}` 失效守卫：账号或会话切换当帧即清空可见标签，零跨账号/跨对话残留；
 *  4. 实时 SSE（`cobrowser_shared_tabs_changed` / `cobrowser_shared_selection` 带 revision 守卫）+ 断线重连 + AppState 回前台对账；
 *  5. 纯只读同步：绝不向服务端创建/删除/导航/选择远端标签，绝不干扰桌面端或 Agent。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  CobrowserApiError,
  getCobrowserSharedTabs,
  getCobrowserWindows,
  getLocalExecutorDevices,
} from '../api';
import { useConversationsStatus } from '../context/ConversationContext';
import { useSession } from '../context/SessionContext';
import {
  subscribeCobrowserSharedSelection,
  subscribeCobrowserSharedTabsChanged,
} from '../utils/cobrowserBus';
import {
  EMPTY_COBROWSER_SELECTION,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
  refilterCachedCobrowserTabs,
  shouldFallbackToLegacyCobrowserWindows,
  summarizeCobrowserDevices,
  type CobrowserDeviceCatalog,
  type CobrowserDeviceSummary,
  type CobrowserSelectionState,
  type CobrowserTabItem,
  type RawCobrowserLegacyWindow,
  type RawCobrowserSharedTab,
} from '../utils/cobrowserTabs';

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

export type UseCobrowserTabsResult = {
  accountKey: string;
  hasSession: boolean;
  conversationId: string;
  tabs: CobrowserTabItem[];
  tabKeys: string[];
  tabByKey: Record<string, CobrowserTabItem>;
  remoteSelectedKey: string | null;
  deviceSummary: CobrowserDeviceSummary;
  devicesVerified: boolean;
  excludedUnauthorizedCount: number;
  unverifiableDeviceCount: number;
  hasLoaded: boolean;
  loading: boolean;
  refreshing: boolean;
  authExpired: boolean;
  forbiddenError: string | null;
  deviceVerifyError: string | null;
  error: string | null;
  refresh: (opts?: { silent?: boolean }) => void;
};

export function useCobrowserTabs(params: {
  conversationId: string | null | undefined;
  enabled: boolean;
}): UseCobrowserTabsResult {
  const { session } = useSession();
  const { streamConnected } = useConversationsStatus();

  const sessionKey = session
    ? `${session.user_id}|${session.server_base_url}|${session.access_token}`
    : '';
  // 仅当凭证三元组真正变化时才替换引用，避免外层 Context 浅拷贝对象触发无意义重置
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableSession = useMemo(() => session, [sessionKey]);
  const accountKey = stableSession?.user_id
    ? `${stableSession.user_id}|${stableSession.server_base_url}`
    : '';
  const cid = String(params.conversationId || '').trim();
  const enabled = params.enabled;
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

  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const currentCidRef = useRef(cid);
  currentCidRef.current = cid;
  const lastOwnerKeyRef = useRef(ownerKey);
  const lastEnabledRef = useRef(enabled);
  const epochRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabsRef = useRef<CobrowserTabItem[]>([]);
  const prevStreamConnectedRef = useRef(streamConnected);

  // 渲染期同步失效守卫：账号 / 会话 / enabled 任一变化当帧立即推进代次并中止在途请求，
  // 彻底阻止旧会话、旧账号（含 A→B→A 切回）或旧轮次回调发起请求或回写状态。
  if (lastOwnerKeyRef.current !== ownerKey || lastEnabledRef.current !== enabled) {
    lastOwnerKeyRef.current = ownerKey;
    lastEnabledRef.current = enabled;
    epochRef.current += 1;
    fetchSeqRef.current += 1;
    tabsRef.current = [];
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (sseRefreshTimerRef.current !== null) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
  }
  const renderEpoch = epochRef.current;

  const isStateCurrent = stateOwnerKey === ownerKey;
  const visibleTabs = useMemo(() => (isStateCurrent ? tabs : []), [isStateCurrent, tabs]);
  const visibleSelection = isStateCurrent ? selection : EMPTY_COBROWSER_SELECTION;
  const visibleDeviceCatalog = isStateCurrent ? deviceCatalog : null;
  const visibleDevicesVerified = isStateCurrent ? devicesVerified : false;
  const visibleExcludedUnauthorized = isStateCurrent ? excludedUnauthorizedCount : 0;
  const visibleUnverifiableDevices = isStateCurrent ? unverifiableDeviceCount : 0;
  const visibleHasLoaded = isStateCurrent ? hasLoaded : false;
  const visibleLoading = isStateCurrent
    ? loading
    : Boolean(enabled && session?.access_token && cid);
  const visibleRefreshing = isStateCurrent ? refreshing : false;
  const visibleError = isStateCurrent ? error : null;
  const visibleDeviceVerifyError = isStateCurrent ? deviceVerifyError : null;
  const visibleForbiddenError = isStateCurrent ? forbiddenError : null;
  const visibleAuthExpired = isStateCurrent ? authExpired : false;

  const hasLoadedRef = useRef(visibleHasLoaded);
  hasLoadedRef.current = visibleHasLoaded;

  const cancelInflight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (sseRefreshTimerRef.current !== null) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
  }, []);

  const clearAuthorizedTabs = useCallback(() => {
    tabsRef.current = [];
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
    setExcludedUnauthorizedCount(0);
    setUnverifiableDeviceCount(0);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      fetchSeqRef.current += 1;
      tabsRef.current = [];
      cancelInflight();
    };
  }, [cancelInflight]);

  const loadSnapshot = useCallback(
    (opts?: { silent?: boolean }) => {
      // 严守闭包自身绑定的 (ownerKey, cid, stableSession, renderEpoch)：
      // 发请求前核对实时身份、会话 ID 与世代；旧会话/旧账号（含 A→B→A）闭包直接拒绝，绝不发请求！
      if (
        !mountedRef.current ||
        !enabled ||
        !enabledRef.current ||
        !stableSession ||
        !stableSession.access_token ||
        !cid ||
        ownerKey !== lastOwnerKeyRef.current ||
        renderEpoch !== epochRef.current ||
        cid !== currentCidRef.current
      ) {
        return;
      }
      const activeSession = stableSession;
      const capturedOwnerKey = ownerKey;
      const capturedCid = cid;
      const capturedEpoch = renderEpoch;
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

      // 即使外部 fetch 忽略 AbortSignal，响应落地仍以 ownerKey + epoch + cid + seq 四重校验兜底拒绝
      const isStillCurrent = () =>
        !terminated &&
        mountedRef.current &&
        enabledRef.current &&
        !controller.signal.aborted &&
        capturedOwnerKey === lastOwnerKeyRef.current &&
        capturedEpoch === epochRef.current &&
        capturedCid === currentCidRef.current &&
        seq === fetchSeqRef.current;

      const finishRoundFlags = () => {
        if (abortRef.current === controller) abortRef.current = null;
        setLoading(false);
        setRefreshing(false);
      };

      const terminateForUnauthorized = (err: unknown) => {
        if (!isStillCurrent()) return;
        terminated = true;
        clearAuthorizedTabs();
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
        clearAuthorizedTabs();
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
        clearAuthorizedTabs();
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

        tabsRef.current = merged.tabs;
        setAuthExpired(false);
        setForbiddenError(null);
        setError(null);
        setExcludedUnauthorizedCount(merged.excludedUnauthorizedCount);
        setUnverifiableDeviceCount(merged.unverifiableDeviceCount);
        setTabs(merged.tabs);
        setSelection((prev) =>
          reconcileCobrowserSelection(
            prev,
            merged.tabs,
            sharedSelection
              ? {
                  sharedTabId: sharedSelection.shared_tab_id,
                  revision: sharedSelection.revision,
                }
              : null,
          ),
        );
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

      getLocalExecutorDevices(activeSession, { signal: controller.signal }).then(
        (res) => {
          if (!isStillCurrent()) return;
          const nextCatalog = normalizeCobrowserDevices(res?.devices);
          devicesDone = true;
          devicesCatalog = nextCatalog;
          setDeviceCatalog(nextCatalog);
          setDevicesVerified(true);
          setDeviceVerifyError(null);

          // 目录更新后立刻重过滤旧缓存，即便 v2 挂起永不返回也立即卸载失权/缺设备标签
          const currentCachedTabs = tabsRef.current;
          if (currentCachedTabs.length > 0) {
            const refiltered = refilterCachedCobrowserTabs(currentCachedTabs, nextCatalog);
            tabsRef.current = refiltered.tabs;
            setTabs(refiltered.tabs);
            setExcludedUnauthorizedCount(refiltered.excludedUnauthorizedCount);
            setUnverifiableDeviceCount(refiltered.unverifiableDeviceCount);
            setSelection((prev) => reconcileCobrowserSelection(prev, refiltered.tabs));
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
    [ownerKey, cid, stableSession, enabled, renderEpoch, clearAuthorizedTabs],
  );

  const scheduleCoalescedRefresh = useCallback(() => {
    if (
      !mountedRef.current ||
      !enabled ||
      !enabledRef.current ||
      ownerKey !== lastOwnerKeyRef.current ||
      renderEpoch !== epochRef.current ||
      cid !== currentCidRef.current
    ) {
      return;
    }
    if (sseRefreshTimerRef.current !== null) return;
    sseRefreshTimerRef.current = setTimeout(() => {
      sseRefreshTimerRef.current = null;
      if (
        !mountedRef.current ||
        !enabledRef.current ||
        ownerKey !== lastOwnerKeyRef.current ||
        renderEpoch !== epochRef.current ||
        cid !== currentCidRef.current
      ) {
        return;
      }
      loadSnapshot({ silent: true });
    }, 120);
  }, [ownerKey, cid, enabled, renderEpoch, loadSnapshot]);

  // 会话 / 账号 / enabled 变化时重置并按需首拉
  useEffect(() => {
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

    if (enabled && stableSession?.access_token && cid) {
      loadSnapshot();
    }
  }, [ownerKey, cid, enabled, stableSession, renderEpoch, cancelInflight, loadSnapshot]);

  // 订阅 inbox SSE：实时感知桌面端 / Agent 增删改标签与选中态推进（严格校验订阅世代与当前会话/账号）
  useEffect(() => {
    if (!enabled || !cid || !sessionKey) return;
    const isSubCurrent = () =>
      mountedRef.current &&
      enabledRef.current &&
      ownerKey === lastOwnerKeyRef.current &&
      renderEpoch === epochRef.current &&
      cid === currentCidRef.current;

    const unsubTabs = subscribeCobrowserSharedTabsChanged((changedCid) => {
      if (!isSubCurrent() || changedCid !== cid) return;
      scheduleCoalescedRefresh();
    });
    const unsubSel = subscribeCobrowserSharedSelection((ev) => {
      if (!isSubCurrent() || ev.conversationId !== cid) return;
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
  }, [enabled, cid, sessionKey, ownerKey, renderEpoch, scheduleCoalescedRefresh]);

  // inbox SSE 断线重连后对账刷新
  useEffect(() => {
    const prev = prevStreamConnectedRef.current;
    prevStreamConnectedRef.current = streamConnected;
    if (
      !prev &&
      streamConnected &&
      enabled &&
      cid &&
      stableSession?.access_token &&
      ownerKey === lastOwnerKeyRef.current &&
      renderEpoch === epochRef.current
    ) {
      loadSnapshot({ silent: true });
    }
  }, [streamConnected, enabled, cid, stableSession, ownerKey, renderEpoch, loadSnapshot]);

  // App 回前台时静默刷新标签与设备状态（绑定当次 ownerKey + renderEpoch，绝不跨账号/会话触发）
  useEffect(() => {
    if (!enabled || !cid || !stableSession?.access_token) return;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (
        nextState !== 'active' ||
        !mountedRef.current ||
        !enabledRef.current ||
        ownerKey !== lastOwnerKeyRef.current ||
        renderEpoch !== epochRef.current ||
        cid !== currentCidRef.current
      ) {
        return;
      }
      loadSnapshot({ silent: true });
    });
    return () => {
      sub?.remove?.();
    };
  }, [enabled, cid, stableSession, ownerKey, renderEpoch, loadSnapshot]);

  const tabKeys = useMemo(() => visibleTabs.map((t) => t.key), [visibleTabs]);
  const tabByKey = useMemo(() => {
    const map: Record<string, CobrowserTabItem> = {};
    for (const t of visibleTabs) map[t.key] = t;
    return map;
  }, [visibleTabs]);
  const deviceSummary = useMemo(
    () => summarizeCobrowserDevices(visibleDeviceCatalog, visibleDevicesVerified),
    [visibleDeviceCatalog, visibleDevicesVerified],
  );

  return {
    accountKey,
    hasSession: Boolean(session?.access_token),
    conversationId: cid,
    tabs: visibleTabs,
    tabKeys,
    tabByKey,
    remoteSelectedKey: visibleSelection.remoteSelectedKey,
    deviceSummary,
    devicesVerified: visibleDevicesVerified,
    excludedUnauthorizedCount: visibleExcludedUnauthorized,
    unverifiableDeviceCount: visibleUnverifiableDevices,
    hasLoaded: visibleHasLoaded,
    loading: visibleLoading,
    refreshing: visibleRefreshing,
    authExpired: visibleAuthExpired,
    forbiddenError: visibleForbiddenError,
    deviceVerifyError: visibleDeviceVerifyError,
    error: visibleError,
    refresh: loadSnapshot,
  };
}
