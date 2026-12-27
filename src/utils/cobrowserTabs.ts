/**
 * CoBrowser 真实标签与授权设备状态归一化（默认关闭 / fail-closed 策略）。
 *
 * 严格约束：
 *  - 绝不为显示制造假标签：只承接服务端真实存在的标签记录；
 *  - 设备授权默认拒绝（fail-closed）：
 *      1) 设备目录未成功验证（请求失败或未就绪）时，不展示、不开放任何标签；
 *      2) 共享执行端（`shared === true` 或组合 ID `<did>@shared:<owner>`）严禁视为已授权浏览器设备；
 *      3) 标签引用的设备不在已授权自有浏览器设备目录中（缺失、已被撤销共享、无浏览器能力）时，默认过滤隐藏；
 *  - 按 `conversationId` 强隔离，防止跨对话串标签；
 *  - v1 `GET /api/cobrowser/windows` 服务端存在旧默认页迁移与 TTL 续期副作用，因此不与 v2 并发调用，
 *    仅在 v2 404（旧服务端）或 v2 空且存在仅支持 v1 的已授权旧桌面端时才顺序回退；
 *  - 选中态遵循「本地只读查看 + 被动跟随远端 `shared_selection`（带 revision 防乱序）」，永不回写服务端。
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
  isAuthorizedBrowser: boolean;
};

export type CobrowserDeviceCatalog = {
  byId: Record<string, CobrowserDeviceInfo>;
  sharedDeviceIds: Set<string>;
  authorizedBrowserDevices: CobrowserDeviceInfo[];
  onlineBrowserDevices: CobrowserDeviceInfo[];
  offlineBrowserDevices: CobrowserDeviceInfo[];
  /** 是否存在仅具备 v1 浏览器能力（无 shared_tabs.v2）的已授权自有桌面设备。 */
  hasLegacyOnlyBrowserDevice: boolean;
};

export type CobrowserTabDeviceBadge = {
  deviceId: string;
  deviceName: string;
  online: boolean;
  known: boolean;
};

export type CobrowserTabItem = {
  /** React key 与本地选中标识（`shared:<id>` 或 `legacy:<id>`）。 */
  key: string;
  source: 'shared_v2' | 'legacy_v1';
  id: string;
  title: string;
  rawUrl: string;
  urlInfo: CobrowserUrlClassification;
  devices: CobrowserTabDeviceBadge[];
  hasOnlineDevice: boolean;
  updatedAt: number;
};

export type MergeCobrowserTabsResult = {
  tabs: CobrowserTabItem[];
  /** 因设备未授权（共享设备 / 设备不在自有目录 / 授权已撤销 / 无浏览器能力）被过滤隐藏的真实标签数。 */
  filteredUnauthorizedCount: number;
  /** 设备目录未验证时强制 fail-closed 拦截。 */
  blockedUnverified: boolean;
};

export type CobrowserDeviceSummaryKind =
  | 'unverified'
  | 'online'
  | 'all_offline'
  | 'no_browser_device';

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

/** 对齐服务端 executor_sharing.is_shared_id：`&lt;did&gt;@shared:&lt;owner&gt;` 一律识别为共享执行端。 */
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
  const authorizedBrowserDevices: CobrowserDeviceInfo[] = [];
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
    const isAuthorizedBrowser = !shared && hasBrowserCapability;
    const deviceName =
      str(raw.device_name) || str(raw.hostname) || str(raw.name) || deviceId;

    const info: CobrowserDeviceInfo = {
      deviceId,
      deviceName,
      online,
      shared,
      hasBrowserCapability,
      hasSharedTabsV2Capability,
      isAuthorizedBrowser,
    };
    byId[deviceId] = info;
    if (isAuthorizedBrowser) {
      authorizedBrowserDevices.push(info);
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
    authorizedBrowserDevices,
    onlineBrowserDevices,
    offlineBrowserDevices,
    hasLegacyOnlyBrowserDevice,
  };
}

export function summarizeCobrowserDevices(
  catalog: CobrowserDeviceCatalog | null,
  devicesVerified: boolean,
): CobrowserDeviceSummary {
  if (!devicesVerified || !catalog) {
    return { kind: 'unverified', label: '设备授权暂不可验证', onlineCount: 0, offlineCount: 0 };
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
        : '关联桌面设备均离线';
    return { kind: 'all_offline', label, onlineCount: 0, offlineCount };
  }
  return {
    kind: 'no_browser_device',
    label: '暂无可用桌面浏览器',
    onlineCount: 0,
    offlineCount: 0,
  };
}

/**
 * 判定是否需要顺序回退到 v1 `GET /api/cobrowser/windows`。
 *
 * 服务端 `list_conversation_windows` 会对旧默认页做 Redis 迁移、续 TTL 并清理悬挂索引，
 * 因此**严禁与 v2 并发调用**；仅在设备目录已成功验证且存在已授权浏览器设备的前提下，
 * 满足以下任一条件才顺序回退：
 *  1. v2 `GET /api/cobrowser/shared_tabs` 返回 404（旧版服务端无 v2 路由）；
 *  2. v2 返回 200 但为空，且账号下存在仅具备 v1 浏览器能力（无 `shared_tabs.v2`）的已授权设备。
 */
export function shouldFallbackToLegacyCobrowserWindows(params: {
  devicesVerified: boolean;
  devices: CobrowserDeviceCatalog | null;
  sharedRouteNotFound: boolean;
  sharedOk: boolean;
  sharedRawCount: number;
}): boolean {
  if (!params.devicesVerified || !params.devices) return false;
  if (params.devices.authorizedBrowserDevices.length === 0) return false;
  if (params.sharedRouteNotFound) return true;
  if (params.sharedOk && params.sharedRawCount === 0 && params.devices.hasLegacyOnlyBrowserDevice) {
    return true;
  }
  return false;
}

function isAuthorizedDeviceId(
  deviceId: string,
  catalog: CobrowserDeviceCatalog,
): CobrowserDeviceInfo | null {
  if (!deviceId || isSharedDeviceId(deviceId) || catalog.sharedDeviceIds.has(deviceId)) {
    return null;
  }
  const info = catalog.byId[deviceId];
  if (!info || !info.isAuthorizedBrowser) return null;
  return info;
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
  devices: CobrowserDeviceCatalog | null;
  devicesVerified: boolean;
}): MergeCobrowserTabsResult {
  const cid = str(params.conversationId);
  if (!cid) {
    return { tabs: [], filteredUnauthorizedCount: 0, blockedUnverified: false };
  }
  // Fail-closed：设备目录未成功验证时，绝不展示或开放任何标签
  if (!params.devicesVerified || !params.devices) {
    return { tabs: [], filteredUnauthorizedCount: 0, blockedUnverified: true };
  }

  const catalog = params.devices;
  const out: CobrowserTabItem[] = [];
  const seenKeys = new Set<string>();
  let filteredUnauthorizedCount = 0;

  for (const raw of Array.isArray(params.sharedTabs) ? params.sharedTabs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const tabId = str(raw.shared_tab_id);
    const tabCid = str(raw.conversation_id);
    if (!tabId || (tabCid && tabCid !== cid)) continue;
    const key = `shared:${tabId}`;
    if (seenKeys.has(key)) continue;

    const rawUrl = str(raw.canonical_url);
    const urlInfo = classifyCobrowserUrl(rawUrl);

    const rawInstances = Array.isArray(raw.instances)
      ? (raw.instances as RawCobrowserSharedInstance[])
      : [];
    const authorizedBadges: CobrowserTabDeviceBadge[] = [];
    const seenDevIds = new Set<string>();
    let fallbackInstanceTitle = '';

    for (const inst of rawInstances) {
      if (!inst || typeof inst !== 'object') continue;
      const did = str(inst.device_id);
      const authDev = isAuthorizedDeviceId(did, catalog);
      if (!authDev) continue;
      if (!seenDevIds.has(did)) {
        seenDevIds.add(did);
        authorizedBadges.push({
          deviceId: authDev.deviceId,
          deviceName: authDev.deviceName,
          online: authDev.online,
          known: true,
        });
      }
      if (!fallbackInstanceTitle) {
        const t = str(inst.last_known_title);
        if (t) fallbackInstanceTitle = t;
      }
    }

    // 除桌面端通用默认页（flops://newtab，设计上无设备实例且不可打开）外，
    // 任何缺少已授权自有浏览器设备实例的标签一律 fail-closed 隐藏。
    const isNeutralNewtab =
      urlInfo.kind === 'internal' &&
      urlInfo.isNewtab &&
      rawInstances.length === 0 &&
      catalog.authorizedBrowserDevices.length > 0;

    if (authorizedBadges.length === 0 && !isNeutralNewtab) {
      filteredUnauthorizedCount += 1;
      continue;
    }

    const title = readableTitleFor(str(raw.title) || fallbackInstanceTitle, urlInfo);
    const hasOnlineDevice = authorizedBadges.some((b) => b.online);

    seenKeys.add(key);
    out.push({
      key,
      source: 'shared_v2',
      id: tabId,
      title,
      rawUrl,
      urlInfo,
      devices: authorizedBadges,
      hasOnlineDevice,
      updatedAt: num(raw.updated_at) || num(raw.created_at),
    });
  }

  for (const raw of Array.isArray(params.legacyWindows) ? params.legacyWindows : []) {
    if (!raw || typeof raw !== 'object') continue;
    const wid = str(raw.window_id);
    if (!wid) continue;
    const ownerCid = str(raw.owner_conversation_id);
    const sharedWith = Array.isArray(raw.shared_with) ? raw.shared_with.map(str) : [];
    if (ownerCid !== cid && !sharedWith.includes(cid)) continue;

    const key = `legacy:${wid}`;
    if (seenKeys.has(key)) continue;

    // 防止带 @shared: 命名空间前缀的 v1 窗口记录绕过
    if (wid.includes(SHARED_DEVICE_ID_MARK)) {
      filteredUnauthorizedCount += 1;
      continue;
    }

    const eid = str(raw.executor_id);
    const rawUrl = raw.special === 'newtab' ? 'flops://newtab' : str(raw.url);
    const urlInfo = classifyCobrowserUrl(rawUrl);

    const isNeutralNewtab =
      (raw.special === 'newtab' || (urlInfo.kind === 'internal' && urlInfo.isNewtab)) &&
      !eid &&
      catalog.authorizedBrowserDevices.length > 0;

    const authDev = isAuthorizedDeviceId(eid, catalog);
    if (!authDev && !isNeutralNewtab) {
      filteredUnauthorizedCount += 1;
      continue;
    }

    const badges: CobrowserTabDeviceBadge[] = authDev
      ? [
          {
            deviceId: authDev.deviceId,
            deviceName: authDev.deviceName,
            online: authDev.online,
            known: true,
          },
        ]
      : [];
    const title = readableTitleFor(str(raw.title), urlInfo);
    const hasOnlineDevice = badges.some((b) => b.online);

    seenKeys.add(key);
    out.push({
      key,
      source: 'legacy_v1',
      id: wid,
      title,
      rawUrl,
      urlInfo,
      devices: badges,
      hasOnlineDevice,
      updatedAt: num(raw.updated_at) || num(raw.created_at),
    });
  }

  return {
    tabs: out,
    filteredUnauthorizedCount,
    blockedUnverified: false,
  };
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
