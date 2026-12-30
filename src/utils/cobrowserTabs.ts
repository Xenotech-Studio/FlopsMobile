/**
 * CoBrowser 共享标签与设备元数据归一化。
 *
 * 产品与安全边界：
 *  1. 浏览器标签是系统按「当前登录账号 + 会话（conversation_id）」记录的共享对象；
 *     来源设备（`instances[].device_id` / `executor_id`）及设备是否在线、是否为共享设备、
 *     是否仍在线声明 `executor.browser*` 能力，均仅作为展示用元数据，绝不用于隐藏或禁止
 *     手机在本地独立 WebView 中打开该会话的网页标签（来源设备缺失或桌面退出时同样可直接打开）。
 *  2. 严格保留账号/会话隔离与 URL 安全校验：
 *     - 严格校验 `conversation_id` 归属，绝不跨会话混入；
 *     - 严格通过 `classifyCobrowserUrl` 拦截危险协议（`javascript:`/`file:`/`data:`/`blob:`）、
 *       桌面内部页（`flops://newtab`）、远端回环（`localhost`/`127.0.0.1`）与内嵌凭据 URL；
 *     - 每个网页都在手机本机独立 WebView 会话中加载，不共享桌面 Cookie，不依赖桌面进程或远端流。
 */
import { classifyCobrowserUrl, type CobrowserUrlClassification } from './cobrowserUrl';

const SHARED_DEVICE_ID_MARK = '@shared:';

export type RawCobrowserSharedInstance = {
  instance_id?: unknown;
  device_id?: unknown;
  state?: unknown;
  last_known_url?: unknown;
  last_known_title?: unknown;
  last_seen_at?: unknown;
};

export type RawCobrowserSharedTab = {
  shared_tab_id?: unknown;
  conversation_id?: unknown;
  canonical_url?: unknown;
  canonical_revision?: unknown;
  title?: unknown;
  generation?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  instances?: unknown;
};

export type RawCobrowserSharedSelection = {
  shared_tab_id?: unknown;
  revision?: unknown;
};

export type RawCobrowserLegacyWindow = {
  window_id?: unknown;
  executor_id?: unknown;
  owner_conversation_id?: unknown;
  shared_with?: unknown;
  url?: unknown;
  title?: unknown;
  passive?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  sort_key?: unknown;
  special?: unknown;
};

export type CobrowserDeviceInfo = {
  deviceId: string;
  deviceName: string;
  online: boolean;
  shared: boolean;
  hasBrowserCapability: boolean;
  hasSharedTabsV2Capability: boolean;
};

export type CobrowserDeviceCatalog = {
  byId: Record<string, CobrowserDeviceInfo>;
  sharedDeviceIds: Set<string>;
  browserDevices: CobrowserDeviceInfo[];
  onlineBrowserDevices: CobrowserDeviceInfo[];
  offlineBrowserDevices: CobrowserDeviceInfo[];
  /** 是否存在仅具备 v1 浏览器能力（无 shared_tabs.v2）的桌面设备，用于空 v2 时的按需回退。 */
  hasLegacyOnlyBrowserDevice: boolean;
};

export type CobrowserTabDeviceBadge = {
  deviceId: string;
  deviceName: string;
  online: boolean;
  known: boolean;
  shared?: boolean;
};

export type CobrowserTabProvenance = 'shared_tab' | 'neutral_newtab';

export type CobrowserTabItem = {
  /** React key 与本地选中标识（`shared:<id>` 或 `legacy:<id>`）。 */
  key: string;
  source: 'shared_v2' | 'legacy_v1';
  id: string;
  title: string;
  rawUrl: string;
  urlInfo: CobrowserUrlClassification;
  provenance: CobrowserTabProvenance;
  /** 服务端 v2 canonical_revision（v1 为 0），用于精确比对点击时的标签版本。 */
  canonicalRevision: number;
  /** 服务端 v2 generation（v1 为 0），用于防止旧代次回调复用。 */
  generation: number;
  devices: CobrowserTabDeviceBadge[];
  hasOnlineDevice: boolean;
  updatedAt: number;
};

export type MergeCobrowserTabsResult = {
  tabs: CobrowserTabItem[];
};

export type CobrowserDeviceSummaryKind = 'online' | 'all_offline' | 'no_browser_device';

export type CobrowserDeviceSummary = {
  kind: CobrowserDeviceSummaryKind;
  label: string;
  onlineCount: number;
  offlineCount: number;
};

export type CobrowserSelectionState = {
  selectedKey: string | null;
  remoteSelectedKey: string | null;
  remoteRevision: number;
  userPinnedKey: string | null;
};

export const EMPTY_COBROWSER_SELECTION: CobrowserSelectionState = {
  selectedKey: null,
  remoteSelectedKey: null,
  remoteRevision: 0,
  userPinnedKey: null,
};

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 识别 `<did>@shared:<owner>` 共享执行端 ID（仅作设备元数据标识，不用于隐藏或拦截标签）。 */
export function isSharedDeviceId(value: unknown): boolean {
  const s = str(value);
  const idx = s.indexOf(SHARED_DEVICE_ID_MARK);
  if (idx <= 0) return false;
  const did = s.slice(0, idx);
  const owner = s.slice(idx + SHARED_DEVICE_ID_MARK.length);
  return did.length > 0 && owner.length > 0;
}

function hasCapability(rawCaps: unknown, target: string): boolean {
  if (!Array.isArray(rawCaps)) return false;
  for (const c of rawCaps) {
    if (str(c) === target) return true;
  }
  return false;
}

export function normalizeCobrowserDevices(
  rawDevices: Array<Record<string, unknown>> | null | undefined,
): CobrowserDeviceCatalog {
  const byId: Record<string, CobrowserDeviceInfo> = {};
  const sharedDeviceIds = new Set<string>();
  const browserDevices: CobrowserDeviceInfo[] = [];
  const onlineBrowserDevices: CobrowserDeviceInfo[] = [];
  const offlineBrowserDevices: CobrowserDeviceInfo[] = [];
  let hasLegacyOnlyBrowserDevice = false;

  for (const raw of Array.isArray(rawDevices) ? rawDevices : []) {
    if (!raw || typeof raw !== 'object') continue;
    const deviceId = str(raw.device_id);
    if (!deviceId) continue;
    const shared = Boolean(raw.shared) || isSharedDeviceId(deviceId);
    if (shared) sharedDeviceIds.add(deviceId);
    const online = Boolean(raw.online);
    const hasSharedTabsV2Capability = hasCapability(
      raw.capabilities,
      'executor.browser.shared_tabs.v2',
    );
    const hasBrowserCapability =
      hasSharedTabsV2Capability || hasCapability(raw.capabilities, 'executor.browser');
    const deviceName =
      str(raw.device_name) || str(raw.hostname) || str(raw.name) || deviceId;

    const info: CobrowserDeviceInfo = {
      deviceId,
      deviceName,
      online,
      shared,
      hasBrowserCapability,
      hasSharedTabsV2Capability,
    };
    byId[deviceId] = info;
    if (hasBrowserCapability) {
      browserDevices.push(info);
      if (online) onlineBrowserDevices.push(info);
      else offlineBrowserDevices.push(info);
      if (!hasSharedTabsV2Capability) {
        hasLegacyOnlyBrowserDevice = true;
      }
    }
  }

  return {
    byId,
    sharedDeviceIds,
    browserDevices,
    onlineBrowserDevices,
    offlineBrowserDevices,
    hasLegacyOnlyBrowserDevice,
  };
}

export function summarizeCobrowserDevices(
  catalog: CobrowserDeviceCatalog | null,
): CobrowserDeviceSummary {
  if (!catalog) {
    return { kind: 'no_browser_device', label: '手机本机独立浏览', onlineCount: 0, offlineCount: 0 };
  }
  const onlineCount = catalog.onlineBrowserDevices.length;
  const offlineCount = catalog.offlineBrowserDevices.length;
  if (onlineCount > 0) {
    const label =
      onlineCount === 1
        ? `${catalog.onlineBrowserDevices[0].deviceName} 在线`
        : `${onlineCount} 台桌面浏览器在线`;
    return { kind: 'online', label, onlineCount, offlineCount };
  }
  if (offlineCount > 0) {
    const label =
      offlineCount === 1
        ? `${catalog.offlineBrowserDevices[0].deviceName} 离线`
        : '关联桌面设备当前离线';
    return { kind: 'all_offline', label, onlineCount: 0, offlineCount };
  }
  const allDevices = Object.values(catalog.byId);
  if (allDevices.length > 0 && allDevices.every((d) => !d.online)) {
    const label =
      allDevices.length === 1 ? `${allDevices[0].deviceName} 离线` : '关联桌面设备当前离线';
    return { kind: 'all_offline', label, onlineCount: 0, offlineCount: allDevices.length };
  }
  return {
    kind: 'no_browser_device',
    label: '手机本机独立浏览',
    onlineCount: 0,
    offlineCount: 0,
  };
}

/**
 * 判定是否需要顺序回退到 v1 `GET /api/cobrowser/windows`：
 * - v2 路由 404 时始终回退（不依赖设备目录在线或浏览器能力声明）；
 * - v2 成功但为空且设备目录表明存在仅 v1 桌面端时按需回退。
 */
export function shouldFallbackToLegacyCobrowserWindows(params: {
  devices?: CobrowserDeviceCatalog | null;
  sharedRouteNotFound: boolean;
  sharedOk: boolean;
  sharedRawCount: number;
}): boolean {
  if (params.sharedRouteNotFound) return true;
  if (
    params.sharedOk &&
    params.sharedRawCount === 0 &&
    Boolean(params.devices?.hasLegacyOnlyBrowserDevice)
  ) {
    return true;
  }
  return false;
}

function buildDeviceBadge(
  deviceId: string,
  catalog: CobrowserDeviceCatalog | null | undefined,
): CobrowserTabDeviceBadge {
  const info = catalog?.byId[deviceId];
  if (info) {
    return {
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      online: info.online,
      known: true,
      shared: info.shared,
    };
  }
  return {
    deviceId,
    deviceName: deviceId,
    online: false,
    known: false,
    shared: isSharedDeviceId(deviceId),
  };
}

function readableTitleFor(rawTitle: string, urlInfo: CobrowserUrlClassification): string {
  if (urlInfo.kind === 'internal') {
    return urlInfo.isNewtab ? '新标签页（桌面端）' : '桌面端内部页';
  }
  if (rawTitle) return rawTitle;
  if (urlInfo.host) return urlInfo.host;
  if (urlInfo.kind === 'empty') return '未命名标签页';
  return '未命名网页';
}

export function mergeCobrowserTabs(params: {
  conversationId: string;
  sharedTabs: RawCobrowserSharedTab[] | null | undefined;
  legacyWindows: RawCobrowserLegacyWindow[] | null | undefined;
  devices?: CobrowserDeviceCatalog | null;
}): MergeCobrowserTabsResult {
  const cid = str(params.conversationId);
  if (!cid) {
    return { tabs: [] };
  }

  const catalog = params.devices ?? null;
  const out: CobrowserTabItem[] = [];
  const seenKeys = new Set<string>();

  for (const raw of Array.isArray(params.sharedTabs) ? params.sharedTabs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const tabId = str(raw.shared_tab_id);
    const tabCid = str(raw.conversation_id);
    // 严格会话隔离：绝不混入其他 conversation_id 的标签
    if (!tabId || (tabCid && tabCid !== cid)) continue;
    const key = `shared:${tabId}`;
    if (seenKeys.has(key)) continue;

    const rawUrl = str(raw.canonical_url);
    const urlInfo = classifyCobrowserUrl(rawUrl);
    const canonicalRevision = Math.max(0, Math.floor(num(raw.canonical_revision)));
    const generation = Math.max(0, Math.floor(num(raw.generation)));

    const rawInstances = Array.isArray(raw.instances)
      ? (raw.instances as RawCobrowserSharedInstance[])
      : [];
    const deviceBadges: CobrowserTabDeviceBadge[] = [];
    const seenDevIds = new Set<string>();
    let fallbackInstanceTitle = '';

    for (const inst of rawInstances) {
      if (!inst || typeof inst !== 'object') continue;
      const did = str(inst.device_id);
      if (did && !seenDevIds.has(did)) {
        seenDevIds.add(did);
        deviceBadges.push(buildDeviceBadge(did, catalog));
      }
      if (!fallbackInstanceTitle) {
        const t = str(inst.last_known_title);
        if (t) fallbackInstanceTitle = t;
      }
    }

    const isNeutralNewtab = urlInfo.kind === 'internal' && urlInfo.isNewtab;
    const title = readableTitleFor(str(raw.title) || fallbackInstanceTitle, urlInfo);
    seenKeys.add(key);
    out.push({
      key,
      source: 'shared_v2',
      id: tabId,
      title,
      rawUrl,
      urlInfo,
      provenance: isNeutralNewtab ? 'neutral_newtab' : 'shared_tab',
      canonicalRevision,
      generation,
      devices: deviceBadges,
      hasOnlineDevice: deviceBadges.some((b) => b.online),
      updatedAt: num(raw.updated_at) || num(raw.created_at),
    });
  }

  for (const raw of Array.isArray(params.legacyWindows) ? params.legacyWindows : []) {
    if (!raw || typeof raw !== 'object') continue;
    const wid = str(raw.window_id);
    if (!wid) continue;
    const ownerCid = str(raw.owner_conversation_id);
    const sharedWith = Array.isArray(raw.shared_with) ? raw.shared_with.map(str) : [];
    // 严格会话隔离
    if (ownerCid !== cid && !sharedWith.includes(cid)) continue;

    const key = `legacy:${wid}`;
    if (seenKeys.has(key)) continue;

    const eid = str(raw.executor_id);
    const rawUrl = raw.special === 'newtab' ? 'flops://newtab' : str(raw.url);
    const urlInfo = classifyCobrowserUrl(rawUrl);
    const isNeutralNewtab =
      raw.special === 'newtab' || (urlInfo.kind === 'internal' && urlInfo.isNewtab);
    const devices = eid ? [buildDeviceBadge(eid, catalog)] : [];

    seenKeys.add(key);
    out.push({
      key,
      source: 'legacy_v1',
      id: wid,
      title: readableTitleFor(str(raw.title), urlInfo),
      rawUrl,
      urlInfo,
      provenance: isNeutralNewtab ? 'neutral_newtab' : 'shared_tab',
      canonicalRevision: 0,
      generation: 0,
      devices,
      hasOnlineDevice: devices.some((b) => b.online),
      updatedAt: num(raw.updated_at) || num(raw.created_at),
    });
  }

  return { tabs: out };
}

/**
 * 设备目录到达或刷新后，仅同步更新已有缓存标签的设备名称与在线状态元数据，
 * 绝不因设备离线、退出、缺失、共享或无浏览器能力而隐藏或卸载已打开标签。
 */
export function enrichCobrowserTabsWithDevices(
  cachedTabs: CobrowserTabItem[],
  catalog: CobrowserDeviceCatalog | null,
): CobrowserTabItem[] {
  if (!catalog || cachedTabs.length === 0) return cachedTabs;
  return cachedTabs.map((tab) => {
    if (tab.devices.length === 0) return tab;
    const nextDevices = tab.devices.map((dev) => buildDeviceBadge(dev.deviceId, catalog));
    return {
      ...tab,
      devices: nextDevices,
      hasOnlineDevice: nextDevices.some((b) => b.online),
    };
  });
}

export function canLoadCobrowserTabInWebView(tab: CobrowserTabItem): boolean {
  return tab.provenance !== 'neutral_newtab' && tab.urlInfo.canLoadInWebView;
}

/**
 * 精确核验当前最新标签是否与某次操作捕获的快照完全一致（含完整 URL、query/fragment、
 * generation、canonicalRevision 与可加载状态），防止旧闭包跨版本/URL 变更误触。
 */
export function cobrowserTabMatchesActionSnapshot(
  latest: CobrowserTabItem,
  captured: CobrowserTabItem,
): boolean {
  return (
    latest.key === captured.key &&
    canLoadCobrowserTabInWebView(latest) &&
    canLoadCobrowserTabInWebView(captured) &&
    latest.provenance === captured.provenance &&
    latest.generation === captured.generation &&
    latest.canonicalRevision === captured.canonicalRevision &&
    latest.rawUrl === captured.rawUrl &&
    latest.urlInfo.loadUrl === captured.urlInfo.loadUrl &&
    latest.urlInfo.displayUrl === captured.urlInfo.displayUrl
  );
}

/** 生成可加载标签的指纹，用于检测 URL、代次或修订号变化。 */
export function authorizedCobrowserActionSignature(list: CobrowserTabItem[]): string {
  return list
    .filter((t) => canLoadCobrowserTabInWebView(t))
    .map(
      (t) =>
        `${t.key}|${t.generation}|${t.canonicalRevision}|${t.rawUrl}|${t.urlInfo.loadUrl ?? ''}`,
    )
    .join('\n');
}

/**
 * 合并最新标签列表与远端选中态（只读跟随，带 revision 单调守卫）。
 */
export function reconcileCobrowserSelection(
  prev: CobrowserSelectionState,
  tabs: CobrowserTabItem[],
  incomingRemote?: { sharedTabId: string; revision: number } | null,
): CobrowserSelectionState {
  const keys = new Set(tabs.map((t) => t.key));
  let remoteSelectedKey = prev.remoteSelectedKey;
  let remoteRevision = prev.remoteRevision;
  let userPinnedKey = prev.userPinnedKey && keys.has(prev.userPinnedKey) ? prev.userPinnedKey : null;
  let remoteAdvanced = false;

  if (incomingRemote) {
    const rev = Math.max(0, Math.floor(Number(incomingRemote.revision) || 0));
    const tabId = str(incomingRemote.sharedTabId);
    const nextRemoteKey = tabId ? `shared:${tabId}` : null;
    if (
      rev > prev.remoteRevision ||
      (rev === prev.remoteRevision && !prev.remoteSelectedKey && nextRemoteKey)
    ) {
      remoteRevision = rev;
      remoteSelectedKey = nextRemoteKey;
      remoteAdvanced = rev > prev.remoteRevision;
      if (remoteAdvanced) {
        userPinnedKey = null;
      }
    }
  }

  let selectedKey: string | null = null;
  if (remoteAdvanced && remoteSelectedKey && keys.has(remoteSelectedKey)) {
    selectedKey = remoteSelectedKey;
    userPinnedKey = null;
  } else if (userPinnedKey && keys.has(userPinnedKey)) {
    selectedKey = userPinnedKey;
  } else if (remoteSelectedKey && keys.has(remoteSelectedKey)) {
    selectedKey = remoteSelectedKey;
  } else if (prev.selectedKey && keys.has(prev.selectedKey)) {
    selectedKey = prev.selectedKey;
  } else if (tabs.length > 0) {
    selectedKey = tabs[0].key;
  }

  return {
    selectedKey,
    remoteSelectedKey,
    remoteRevision,
    userPinnedKey,
  };
}

/** 用户在手机端点击切换查看某个标签：纯本地切换，不回写服务端。 */
export function selectCobrowserTabLocally(
  prev: CobrowserSelectionState,
  tabs: CobrowserTabItem[],
  tabKey: string,
): CobrowserSelectionState {
  if (!tabs.some((t) => t.key === tabKey)) return prev;
  return {
    ...prev,
    selectedKey: tabKey,
    userPinnedKey: tabKey,
  };
}
