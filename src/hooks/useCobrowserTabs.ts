/**
 * useCobrowserTabs —— 会话级真实 CoBrowser 共享标签同步 hook。
 *
 * 供 `WorkspaceBody` 在工作区挂载时统一拉取并维持当前对话的真实 CoBrowser 共享标签列表，
 * 让**每一个真实浏览器标签页**都能作为底部走马灯点点里的独立页面（与文档/项目标签同构）。
 *
 * 完整保留账号/会话权限隔离，并移除设备在线/共享/额外浏览器授权过滤：
 *  1. 标签以当前登录账号的 `/api/cobrowser/shared_tabs`（v2，404 或空+仅v1桌面时顺序回退 v1 `/api/cobrowser/windows`）为真源：
 *     - 标签接口返回 401/403 → 立即清空可见标签（卸载所有 WebView）并中止在途请求；
 *     - `/api/local_executor/devices` 仅作为可选元数据补充（设备名称与在线态）；其离线、空列表、
 *       缺失来源设备、共享设备或 5xx/网络失败绝不隐藏、阻塞或卸载当前会话的共享标签（仅 401 登录失效时清态）；
 *  2. 同步 `ownerKey = ${sessionKey}::${cid}` 失效守卫：注销、账号切换（含 A→B→A）或会话切换当帧即清空可见标签，零跨账号/跨对话残留；
 *  3. 实时 SSE（`cobrowser_shared_tabs_changed` / `cobrowser_shared_selection` 带 revision 守卫）+ 断线重连 + AppState 回前台对账；
 *  4. 纯只读同步：绝不向服务端创建/删除/导航/选择远端标签，绝不干扰桌面端或 Agent。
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
  enrichCobrowserTabsWithDevices,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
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

function errorDetailLowerOf(err: unknown): string {
  if (err && typeof err === 'object' && typeof (err as { detail?: unknown }).detail === 'string') {
    return (err as { detail: string }).detail.trim().toLowerCase();
  }
  return '';
}

/**
 * 对齐服务端 `backend/subsystems/auth_system/current_user.py`:
 *  - 缺/畸形 Authorization 头返回 401；
 *  - access_token 失效/被撤销返回 403 且 detail="Invalid access token"。
 */
function isInvalidAccessTokenError(err: unknown): boolean {
  const status = httpStatusOf(err);
  if (status === 401) return true;
  if (status === 403 && errorDetailLowerOf(err) === 'invalid access token') return true;
  return false;
}

function isConversationNotFoundError(err: unknown): boolean {
  if (err instanceof CobrowserApiError && err.code === 'conversation_not_found') return true;
  return httpStatusOf(err) === 404 && errorDetailLowerOf(err) === 'conversation not found';
}

function isRouteNotFound(err: unknown): boolean {
  if (isConversationNotFoundError(err)) return false;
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
  hasLoaded: boolean;
  loading: boolean;
  refreshing: boolean;
  authExpired: boolean;
  forbiddenError: string | null;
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
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const deviceCatalogRef = useRef<CobrowserDeviceCatalog | null>(null);
  const prevStreamConnectedRef = useRef(streamConnected);

  // 渲染期同步失效守卫：注销 / 账号切换（含 A→B→A）/ 会话切换 / enabled 变化当帧立即推进代次并中止在途请求，
  // 彻底阻止旧会话或旧账号回调发起请求或回写状态。
  if (lastOwnerKeyRef.current !== ownerKey || lastEnabledRef.current !== enabled) {
    lastOwnerKeyRef.current = ownerKey;
    lastEnabledRef.current = enabled;
    epochRef.current += 1;
    fetchSeqRef.current += 1;
    tabsRef.current = [];
    deviceCatalogRef.current = null;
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
  const visibleHasLoaded = isStateCurrent ? hasLoaded : false;
  const visibleLoading = isStateCurrent
    ? loading
    : Boolean(enabled && session?.access_token && cid);
  const visibleRefreshing = isStateCurrent ? refreshing : false;
  const visibleError = isStateCurrent ? error : null;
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

  const clearTabs = useCallback(() => {
    tabsRef.current = [];
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      fetchSeqRef.current += 1;
      tabsRef.current = [];
      deviceCatalogRef.current = null;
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
      let devicesCatalog: CobrowserDeviceCatalog | null = deviceCatalogRef.current;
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
        clearTabs();
        deviceCatalogRef.current = null;
        setDeviceCatalog(null);
        setAuthExpired(true);
        setForbiddenError(null);
        setError(errorMessageOf(err, '登录状态已过期，请重新登录'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const terminateForForbidden = (err: unknown) => {
        if (!isStillCurrent()) return;
        terminated = true;
        clearTabs();
        setAuthExpired(false);
        setError(null);
        setForbiddenError(errorMessageOf(err, '当前账号无权查看该 CoBrowser 标签'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const terminateForConversationNotFound = (err: unknown) => {
        if (!isStillCurrent()) return;
        terminated = true;
        clearTabs();
        setAuthExpired(false);
        setForbiddenError(null);
        setError(errorMessageOf(err, '当前对话不存在或已被删除'));
        setHasLoaded(true);
        finishRoundFlags();
        controller.abort();
      };

      const applyTabsResult = (
        legacyWindows: RawCobrowserLegacyWindow[],
        legacyOk: boolean,
        legacyErr: unknown,
      ) => {
        if (!isStillCurrent()) return;
        if (!sharedOk && !legacyOk) {
          const primaryErr = sharedErr ?? legacyErr;
          if (isAbortError(primaryErr)) {
            finishRoundFlags();
            return;
          }
          const bothNotFound =
            sharedRouteNotFound && (legacyErr ? isRouteNotFound(legacyErr) : false);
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
        });

        tabsRef.current = merged.tabs;
        setAuthExpired(false);
        setForbiddenError(null);
        setError(null);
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

      const runLegacyWindowsFallback = () => {
        if (!isStillCurrent() || v1Started) return;
        v1Started = true;
        getCobrowserWindows(activeSession, cid, { signal: controller.signal }).then(
          (winResp) => {
            if (!isStillCurrent()) return;
            applyTabsResult(winResp.windows as RawCobrowserLegacyWindow[], true, null);
          },
          (e) => {
            if (!isStillCurrent() || isAbortError(e)) return;
            if (isInvalidAccessTokenError(e)) {
              terminateForUnauthorized(e);
              return;
            }
            if (httpStatusOf(e) === 403) {
              terminateForForbidden(e);
              return;
            }
            if (isConversationNotFoundError(e)) {
              terminateForConversationNotFound(e);
              return;
            }
            applyTabsResult([], false, e);
          },
        );
      };

      setStateOwnerKey(capturedOwnerKey);
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
        setForbiddenError(null);
      }

      // 1) 主链路：直接拉取当前账号+会话的共享标签，绝不等待或受限于设备目录接口
      getCobrowserSharedTabs(activeSession, cid, { signal: controller.signal }).then(
        (res) => {
          if (!isStillCurrent()) return;
          sharedDone = true;
          sharedOk = true;
          sharedRawTabs = res.shared_tabs as RawCobrowserSharedTab[];
          sharedSelection = res.shared_selection;
          if (
            shouldFallbackToLegacyCobrowserWindows({
              devices: devicesCatalog,
              sharedRouteNotFound: false,
              sharedOk: true,
              sharedRawCount: sharedRawTabs.length,
            })
          ) {
            runLegacyWindowsFallback();
            return;
          }
          applyTabsResult([], false, null);
        },
        (err) => {
          if (!isStillCurrent() || isAbortError(err)) return;
          if (isInvalidAccessTokenError(err)) {
            terminateForUnauthorized(err);
            return;
          }
          if (httpStatusOf(err) === 403) {
            terminateForForbidden(err);
            return;
          }
          if (isConversationNotFoundError(err)) {
            terminateForConversationNotFound(err);
            return;
          }
          sharedDone = true;
          sharedOk = false;
          sharedRouteNotFound = isRouteNotFound(err);
          sharedErr = err;
          if (
            shouldFallbackToLegacyCobrowserWindows({
              devices: devicesCatalog,
              sharedRouteNotFound,
              sharedOk: false,
              sharedRawCount: 0,
            })
          ) {
            runLegacyWindowsFallback();
            return;
          }
          applyTabsResult([], false, null);
        },
      );

      // 2) 可选元数据链路：拉取设备目录仅用于补充展示设备名/在线态（以及空 v2 时识别仅 v1 桌面端）；
      //    除 401 登录过期外，设备目录失败、离线、缺失或共享状态绝不阻塞、隐藏或卸载标签。
      getLocalExecutorDevices(activeSession, { signal: controller.signal }).then(
        (res) => {
          if (!isStillCurrent()) return;
          const nextCatalog = normalizeCobrowserDevices(res?.devices);
          devicesCatalog = nextCatalog;
          deviceCatalogRef.current = nextCatalog;
          setDeviceCatalog(nextCatalog);

          const currentCachedTabs = tabsRef.current;
          if (currentCachedTabs.length > 0) {
            const enriched = enrichCobrowserTabsWithDevices(currentCachedTabs, nextCatalog);
            tabsRef.current = enriched;
            setTabs(enriched);
          } else if (
            sharedDone &&
            sharedOk &&
            sharedRawTabs.length === 0 &&
            !v1Started &&
            shouldFallbackToLegacyCobrowserWindows({
              devices: nextCatalog,
              sharedRouteNotFound: false,
              sharedOk: true,
              sharedRawCount: 0,
            })
          ) {
            runLegacyWindowsFallback();
          }
        },
        (err) => {
          if (!isStillCurrent() || isAbortError(err)) return;
          if (isInvalidAccessTokenError(err)) {
            terminateForUnauthorized(err);
          }
          // 设备目录非 token 失效类 403/5xx/断网不影响手机本地打开当前会话已有共享标签
        },
      );
    },
    [ownerKey, cid, stableSession, enabled, renderEpoch, clearTabs],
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
    deviceCatalogRef.current = null;
    setStateOwnerKey(ownerKey);
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
    setDeviceCatalog(null);
    setHasLoaded(false);
    setLoading(false);
    setRefreshing(false);
    setError(null);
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

  // App 回前台时静默刷新标签与设备元数据（绑定当次 ownerKey + renderEpoch，绝不跨账号/会话触发）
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
    () => summarizeCobrowserDevices(visibleDeviceCatalog),
    [visibleDeviceCatalog],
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
    hasLoaded: visibleHasLoaded,
    loading: visibleLoading,
    refreshing: visibleRefreshing,
    authExpired: visibleAuthExpired,
    forbiddenError: visibleForbiddenError,
    error: visibleError,
    refresh: loadSnapshot,
  };
}
