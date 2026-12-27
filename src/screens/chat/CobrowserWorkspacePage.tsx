/**
 * CobrowserWorkspacePage —— 对话分屏上区的 CoBrowser 浏览器页（现阶段仅支持本地系统浏览器打开）。
 *
 * 设计边界：
 *  - 纯只读承接当前对话 / 已授权桌面设备的真实 CoBrowser 标签（v2 `shared_tabs` 优先，兼容 v1 `windows`）；
 *  - 绝不制造假标签、绝不修改远端当前标签或 Agent 状态、绝不传输凭据或复用电脑端 Cookie；
 *  - 绝不内嵌 WebView 假装同步电脑页，也绝不发起或展示远端流式传输；
 *  - 用户点击打开时，仅对经过严格 http(s) 安全校验的真实链接调用手机系统浏览器（Linking.openURL），
 *    并用人话说明本地独立登录态、内网/localhost 相对远端电脑的含义及禁用规则。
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
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
  selectCobrowserTabLocally,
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

function errorMessageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

function tabIconName(tab: CobrowserTabItem): React.ComponentProps<typeof Ionicons>['name'] {
  switch (tab.urlInfo.kind) {
    case 'public_https':
      return 'globe-outline';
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

function formatTabDeviceLine(tab: CobrowserTabItem, devicesKnown: boolean): string {
  if (tab.urlInfo.kind === 'internal' && tab.urlInfo.isNewtab && tab.devices.length === 0) {
    return '桌面端通用默认页（未绑定特定电脑）';
  }
  if (tab.devices.length === 0) {
    return devicesKnown ? '未关联到在线桌面设备' : '设备状态未知';
  }
  if (tab.devices.length === 1) {
    const d = tab.devices[0];
    if (!devicesKnown && !d.known) return `来源设备：${d.deviceName}（状态未知）`;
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

  const [tabs, setTabs] = useState<CobrowserTabItem[]>([]);
  const [selection, setSelection] = useState<CobrowserSelectionState>(EMPTY_COBROWSER_SELECTION);
  const [deviceCatalog, setDeviceCatalog] = useState<CobrowserDeviceCatalog | null>(null);
  const [devicesKnown, setDevicesKnown] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const epochRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const tabsRef = useRef<CobrowserTabItem[]>([]);
  tabsRef.current = tabs;
  const hasLoadedRef = useRef(false);
  hasLoadedRef.current = hasLoaded;
  const lastFetchedAtRef = useRef(0);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const prevFocusedRef = useRef(isFocused);
  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelInflight();
    };
  }, [cancelInflight]);

  const loadSnapshot = useCallback(
    async (opts?: { silent?: boolean }) => {
      const activeSession = sessionRef.current;
      if (!activeSession || !activeSession.access_token || !cid) return;
      const capturedEpoch = epochRef.current;
      const seq = ++fetchSeqRef.current;
      const silent = Boolean(opts?.silent && hasLoadedRef.current);

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;

      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const [sharedRes, windowsRes, devicesRes] = await Promise.allSettled([
          getCobrowserSharedTabs(activeSession, cid, { signal: controller.signal }),
          getCobrowserWindows(activeSession, cid, { signal: controller.signal }),
          getLocalExecutorDevices(activeSession, { signal: controller.signal }),
        ]);

        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          capturedEpoch !== epochRef.current ||
          seq !== fetchSeqRef.current
        ) {
          return;
        }

        // 登录过期（401）优先处理：清空旧态，绝不展示过期账号数据
        const unauthorizedErr = [sharedRes, windowsRes, devicesRes].find(
          (r): r is PromiseRejectedResult =>
            r.status === 'rejected' &&
            r.reason instanceof CobrowserApiError &&
            r.reason.code === 'unauthorized',
        );
        if (unauthorizedErr) {
          setAuthExpired(true);
          setTabs([]);
          setSelection(EMPTY_COBROWSER_SELECTION);
          setDeviceCatalog(null);
          setDevicesKnown(false);
          setError(unauthorizedErr.reason.message);
          setHasLoaded(true);
          return;
        }

        const sharedOk = sharedRes.status === 'fulfilled';
        const windowsOk = windowsRes.status === 'fulfilled';

        const forbiddenErr = [sharedRes, windowsRes].find(
          (r): r is PromiseRejectedResult =>
            r.status === 'rejected' &&
            r.reason instanceof CobrowserApiError &&
            r.reason.code === 'forbidden',
        );

        if (!sharedOk && !windowsOk) {
          const sharedErr = sharedRes.reason;
          const windowsErr = windowsRes.reason;
          if (isAbortError(sharedErr) && isAbortError(windowsErr)) return;
          const bothNotFound =
            sharedErr instanceof CobrowserApiError &&
            sharedErr.code === 'route_not_found' &&
            windowsErr instanceof CobrowserApiError &&
            windowsErr.code === 'route_not_found';
          setError(
            bothNotFound
              ? '当前服务端版本暂不支持 CoBrowser 标签同步'
              : errorMessageOf(sharedErr, errorMessageOf(windowsErr, '获取 CoBrowser 标签失败')),
          );
          setHasLoaded(true);
          return;
        }

        let nextCatalog: CobrowserDeviceCatalog | null = null;
        if (devicesRes.status === 'fulfilled') {
          nextCatalog = normalizeCobrowserDevices(devicesRes.value?.devices);
          setDeviceCatalog(nextCatalog);
          setDevicesKnown(true);
        } else {
          setDevicesKnown(false);
        }

        const sharedTabs = sharedOk
          ? (sharedRes.value.shared_tabs as RawCobrowserSharedTab[])
          : [];
        const legacyWindows = windowsOk
          ? (windowsRes.value.windows as RawCobrowserLegacyWindow[])
          : [];
        const merged = mergeCobrowserTabs({
          conversationId: cid,
          sharedTabs,
          legacyWindows,
          devices: nextCatalog,
        });

        if (forbiddenErr && merged.length === 0) {
          setAuthExpired(false);
          setTabs([]);
          setSelection(EMPTY_COBROWSER_SELECTION);
          setError(forbiddenErr.reason.message);
          setHasLoaded(true);
          return;
        }

        const incomingSel = sharedOk ? sharedRes.value.shared_selection : null;
        lastFetchedAtRef.current = Date.now();
        setAuthExpired(false);
        setError(null);
        setTabs(merged);
        setSelection((prev) => reconcileCobrowserSelection(prev, merged, incomingSel));
        setHasLoaded(true);
      } finally {
        if (
          mountedRef.current &&
          capturedEpoch === epochRef.current &&
          seq === fetchSeqRef.current
        ) {
          if (abortRef.current === controller) abortRef.current = null;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [cid],
  );

  const scheduleCoalescedRefresh = useCallback(() => {
    if (sseRefreshTimerRef.current !== null) return;
    sseRefreshTimerRef.current = setTimeout(() => {
      sseRefreshTimerRef.current = null;
      if (!mountedRef.current) return;
      void loadSnapshot({ silent: true });
    }, 120);
  }, [loadSnapshot]);

  // 会话或登录态切换：立即取消在途请求并彻底重置，防止跨对话/跨账号串数据
  useEffect(() => {
    epochRef.current += 1;
    fetchSeqRef.current += 1;
    lastFetchedAtRef.current = 0;
    cancelInflight();
    setTabs([]);
    setSelection(EMPTY_COBROWSER_SELECTION);
    setDeviceCatalog(null);
    setDevicesKnown(false);
    setHasLoaded(false);
    setLoading(false);
    setRefreshing(false);
    setError(null);
    setAuthExpired(false);
    setOpeningKey(null);
    setOpenError(null);
    setCopiedKey(null);

    if (sessionRef.current?.access_token && cid) {
      void loadSnapshot();
    }
  }, [cid, sessionKey, cancelInflight, loadSnapshot]);

  // 从邻页滑入浏览器页时静默对账一次（跳过刚完成首拉的同拍重复请求）
  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = isFocused;
    if (!wasFocused && isFocused && sessionRef.current?.access_token && cid) {
      if (!hasLoadedRef.current) {
        void loadSnapshot();
      } else if (Date.now() - lastFetchedAtRef.current > 1500) {
        void loadSnapshot({ silent: true });
      }
    }
  }, [isFocused, cid, loadSnapshot]);

  // 订阅 inbox SSE：实时感知桌面端 / Agent 增删改标签与选中态变更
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

  // inbox SSE 断线重连后做一次对账刷新
  useEffect(() => {
    const prev = prevStreamConnectedRef.current;
    prevStreamConnectedRef.current = streamConnected;
    if (!prev && streamConnected && cid && sessionRef.current?.access_token && isFocusedRef.current) {
      void loadSnapshot({ silent: true });
    }
  }, [streamConnected, cid, loadSnapshot]);

  // 从系统浏览器切回 App（后台 → 前台）时清理临时打开态并静默同步最新标签与设备态
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active' || !mountedRef.current) return;
      setOpeningKey(null);
      if (cid && sessionRef.current?.access_token && isFocusedRef.current) {
        void loadSnapshot({ silent: true });
      }
    });
    return () => sub.remove();
  }, [cid, loadSnapshot]);

  const selectedTab = useMemo(() => {
    if (tabs.length === 0) return null;
    if (selection.selectedKey) {
      const hit = tabs.find((t) => t.key === selection.selectedKey);
      if (hit) return hit;
    }
    return tabs[0];
  }, [tabs, selection.selectedKey]);

  const deviceSummary = useMemo(
    () => summarizeCobrowserDevices(deviceCatalog, devicesKnown),
    [deviceCatalog, devicesKnown],
  );

  const handleSelectTab = useCallback((tabKey: string) => {
    setOpenError(null);
    setSelection((prev) => selectCobrowserTabLocally(prev, tabsRef.current, tabKey));
  }, []);

  const handleOpenLocally = useCallback(async (tab: CobrowserTabItem) => {
    setOpenError(null);
    setOpeningKey(tab.key);
    try {
      const result = await openCobrowserUrlLocally(tab.rawUrl);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setOpenError(result.message);
      }
    } finally {
      if (mountedRef.current) {
        setOpeningKey((cur) => (cur === tab.key ? null : cur));
      }
    }
  }, []);

  const handleCopyUrl = useCallback((tab: CobrowserTabItem) => {
    if (!tab.urlInfo.canCopyUrl || !tab.urlInfo.displayUrl) return;
    Clipboard.setString(tab.urlInfo.displayUrl);
    setCopiedKey(tab.key);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopiedKey(null);
    }, 1500);
  }, []);

  const centeredPadding = {
    paddingTop: topInset,
    paddingBottom: viewportBottomInset,
  };

  // 1. 未登录 / 401 登录过期
  if (!session || !session.access_token || authExpired) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-auth-state">
        <Ionicons name="lock-closed-outline" size={38} color={colors.placeholder} style={styles.stateIcon} />
        <Text style={styles.stateTitle}>{authExpired ? '登录状态已过期' : '当前未登录'}</Text>
        <Text style={styles.stateHint}>
          {authExpired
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
        <Ionicons name="globe-outline" size={38} color={colors.placeholder} style={styles.stateIcon} />
        <Text style={styles.stateTitle}>还没有浏览器标签</Text>
        <Text style={styles.stateHint}>
          发送消息创建对话后，桌面端 CoBrowser 的真实标签会自动同步到这里。
        </Text>
      </View>
    );
  }

  // 3. 首次加载中
  if (loading && !hasLoaded && tabs.length === 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-loading">
        <ActivityIndicator size="small" color={colors.textSecondary} />
        <Text style={styles.loadingText}>正在同步 CoBrowser 标签…</Text>
      </View>
    );
  }

  // 4. 首次加载失败（无已缓存标签）
  if (error && tabs.length === 0) {
    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-error">
        <Ionicons name="cloud-offline-outline" size={38} color={colors.placeholder} style={styles.stateIcon} />
        <Text style={styles.stateTitle}>无法获取浏览器标签</Text>
        <Text style={styles.stateHint}>{error}</Text>
        <TouchableOpacity
          testID="cobrowser-retry-btn"
          style={styles.retryBtn}
          onPress={() => void loadSnapshot()}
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

  // 5. 空态（真实 0 个标签，按设备状态给出诚实说明，绝不制造假标签）
  if (tabs.length === 0) {
    const emptyTitle =
      deviceSummary.kind === 'no_browser_device'
        ? '暂无可用的桌面端 CoBrowser'
        : '当前对话还没有浏览器标签';
    const emptyHint =
      deviceSummary.kind === 'no_browser_device'
        ? '当前账号下没有已授权且支持 CoBrowser 的桌面设备（共享给你的设备不支持浏览器访问）。在自己的电脑上登录 FlopsDesktop 并打开网页后，标签会同步到这里。'
        : deviceSummary.kind === 'all_offline'
          ? `关联的桌面设备当前离线（${deviceSummary.label}）。电脑端上线并在本对话打开网页后，真实标签会同步到这里。`
          : '在电脑端 CoBrowser 中打开网页，或让 Agent 使用浏览器后，真实标签会同步到这里。手机端不会凭空创建标签。';

    return (
      <View style={[styles.centered, centeredPadding]} testID="cobrowser-empty">
        <Ionicons name="globe-outline" size={38} color={colors.placeholder} style={styles.stateIcon} />
        <Text style={styles.stateTitle}>{emptyTitle}</Text>
        <Text style={styles.stateHint}>{emptyHint}</Text>
        <TouchableOpacity
          testID="cobrowser-refresh-empty-btn"
          style={styles.retryBtn}
          onPress={() => void loadSnapshot()}
          disabled={loading || refreshing}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="刷新浏览器标签"
        >
          {loading || refreshing ? (
            <ActivityIndicator size="small" color={colors.textPrimary} />
          ) : (
            <Ionicons name="refresh-outline" size={15} color={colors.textPrimary} />
          )}
          <Text style={styles.retryBtnText}>刷新</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // 6. 正常内容态：展示当前选中标签详情 + 本地系统浏览器打开入口 + 多标签本地切换列表
  const scrollBottomPadding = Math.max(bottomInset, viewportBottomInset) + 16;
  const activeTab = selectedTab!;
  const isRemoteSelected = activeTab.key === selection.remoteSelectedKey;
  const isOpening = openingKey === activeTab.key;
  const tabOfflineNote =
    devicesKnown && !activeTab.hasOnlineDevice && activeTab.devices.length > 0
      ? activeTab.urlInfo.kind === 'remote_lan'
        ? '对应电脑当前离线，若该内网服务运行在该电脑上，手机可能暂时无法访问。'
        : activeTab.urlInfo.canOpenLocally
          ? '对应电脑当前离线，但公网网页仍可直接在手机系统浏览器中独立打开。'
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
        {/* 顶部状态行：设备在线态 + 标签数量 + 手动刷新 */}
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
              {deviceSummary.label} · {tabs.length} 个标签
            </Text>
          </View>
          <TouchableOpacity
            testID="cobrowser-refresh-btn"
            style={styles.refreshIconBtn}
            onPress={() => void loadSnapshot({ silent: true })}
            disabled={refreshing}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="刷新浏览器标签"
          >
            {refreshing ? (
              <ActivityIndicator size="small" color={colors.textSecondary} />
            ) : (
              <Ionicons name="refresh-outline" size={16} color={colors.textSecondary} />
            )}
          </TouchableOpacity>
        </View>

        {/* 后台刷新失败的温和提示（不覆盖当前可看的标签） */}
        {error ? (
          <View style={styles.inlineWarnBar} testID="cobrowser-inline-refresh-error">
            <Text style={styles.inlineWarnText} numberOfLines={2}>
              同步失败：{error}
            </Text>
            <TouchableOpacity onPress={() => void loadSnapshot({ silent: true })} activeOpacity={0.7}>
              <Text style={styles.inlineWarnAction}>重试</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {/* 当前查看的标签卡片 */}
        <View style={styles.card} testID="cobrowser-selected-card">
          <View style={styles.cardHeader}>
            <View style={styles.cardTitleRow}>
              <Ionicons
                name={tabIconName(activeTab)}
                size={17}
                color={
                  activeTab.urlInfo.canOpenLocally
                    ? colors.textPrimary
                    : colors.textMuted
                }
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
              {activeTab.urlInfo.badge ? (
                <View
                  style={[
                    styles.urlBadge,
                    !activeTab.urlInfo.canOpenLocally
                      ? styles.urlBadgeBlocked
                      : activeTab.urlInfo.kind === 'remote_lan'
                        ? styles.urlBadgeWarn
                        : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.urlBadgeText,
                      !activeTab.urlInfo.canOpenLocally
                        ? styles.urlBadgeTextBlocked
                        : null,
                    ]}
                  >
                    {activeTab.urlInfo.badge}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {activeTab.urlInfo.displayUrl ? (
            <View style={styles.urlBox}>
              <Text
                style={styles.urlText}
                numberOfLines={2}
                selectable={activeTab.urlInfo.canCopyUrl}
                testID="cobrowser-selected-url"
              >
                {activeTab.urlInfo.displayUrl}
              </Text>
            </View>
          ) : null}

          <Text style={styles.deviceMetaText} numberOfLines={1}>
            {formatTabDeviceLine(activeTab, devicesKnown)}
          </Text>

          {/* 明确的人话边界说明：绝不误导为内嵌 WebView 或同步桌面登录态 */}
          <View
            style={[
              styles.noticeBox,
              !activeTab.urlInfo.canOpenLocally ? styles.noticeBoxBlocked : null,
            ]}
            testID="cobrowser-url-notice"
          >
            <Ionicons
              name={
                !activeTab.urlInfo.canOpenLocally
                  ? 'shield-outline'
                  : activeTab.urlInfo.kind === 'remote_lan'
                    ? 'warning-outline'
                    : 'information-circle-outline'
              }
              size={15}
              color={
                !activeTab.urlInfo.canOpenLocally
                  ? colors.dangerTextDark
                  : colors.textSecondary
              }
              style={styles.noticeIcon}
            />
            <View style={styles.noticeTextWrap}>
              <Text
                style={[
                  styles.noticeText,
                  !activeTab.urlInfo.canOpenLocally ? styles.noticeTextBlocked : null,
                ]}
              >
                {activeTab.urlInfo.explanation}
              </Text>
              {tabOfflineNote ? (
                <Text style={styles.noticeSubText}>{tabOfflineNote}</Text>
              ) : null}
            </View>
          </View>

          {/* 操作行：仅真实可打开的 http(s) URL 提供系统浏览器打开 */}
          {activeTab.urlInfo.canOpenLocally || activeTab.urlInfo.canCopyUrl ? (
            <View style={styles.actionsRow}>
              {activeTab.urlInfo.canOpenLocally ? (
                <TouchableOpacity
                  testID="cobrowser-open-local-btn"
                  style={[styles.primaryBtn, isOpening && styles.primaryBtnDisabled]}
                  onPress={() => void handleOpenLocally(activeTab)}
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

              {activeTab.urlInfo.canCopyUrl && activeTab.urlInfo.displayUrl ? (
                <TouchableOpacity
                  testID="cobrowser-copy-url-btn"
                  style={styles.secondaryBtn}
                  onPress={() => handleCopyUrl(activeTab)}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel="复制链接"
                >
                  <Ionicons
                    name={copiedKey === activeTab.key ? 'checkmark-outline' : 'copy-outline'}
                    size={15}
                    color={colors.textPrimary}
                  />
                  <Text style={styles.secondaryBtnText}>
                    {copiedKey === activeTab.key ? '已复制' : '复制链接'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {openError ? (
            <View style={styles.openErrorBox} testID="cobrowser-open-error">
              <Ionicons name="alert-circle-outline" size={15} color={colors.danger} />
              <Text style={styles.openErrorText}>{openError}</Text>
            </View>
          ) : null}
        </View>

        {/* 多标签本地切换列表（点击仅切换手机端当前查看项，不修改远端或 Agent） */}
        {tabs.length > 1 ? (
          <View style={styles.tabListSection} testID="cobrowser-tab-list">
            <Text style={styles.sectionLabel}>
              本对话全部标签（{tabs.length}）· 仅本地切换查看，不改动电脑端
            </Text>
            <View style={styles.tabListCard}>
              {tabs.map((tab, idx) => {
                const selected = tab.key === activeTab.key;
                const remoteActive = tab.key === selection.remoteSelectedKey;
                const subText =
                  tab.urlInfo.host ||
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
