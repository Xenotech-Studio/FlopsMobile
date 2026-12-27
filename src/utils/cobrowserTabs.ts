/**
 * CoBrowser 真实标签与授权设备状态归一化（纯只读逻辑）。
 *
 * 严格约束：
 *  - 绝不为显示制造假标签：只承接服务端真实存在的 `shared_tabs`（v2）与 `windows`（v1）；
 *  - 严格隔离共享执行端（`shared === true`）：服务端 `_shared_browser_refusal` 明确禁止访问
 *    别人共享给我的执行端浏览器，因此共享设备不计入已授权浏览器设备，只挂在共享设备上的标签也会过滤；
 *  - 按 `conversationId` 强隔离，防止跨对话串标签；
 *  - 选中态遵循「本地只读查看 + 被动跟随远端 `shared_selection`（带 revision 防乱序）」，
 *    永不向服务端回写选中态，也不改动远端当前标签或 Agent 状态。
 */
import { classifyCobrowserUrl, type CobrowserUrlClassification } from './cobrowserUrl';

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
  isAuthorizedBrowser: boolean;
};

export type CobrowserDeviceCatalog = {
  byId: Record<string, CobrowserDeviceInfo>;
  sharedDeviceIds: Set<string>;
  authorizedBrowserDevices: CobrowserDeviceInfo[];
  onlineBrowserDevices: CobrowserDeviceInfo[];
  offlineBrowserDevices: CobrowserDeviceInfo[];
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

export type CobrowserDeviceSummaryKind =
  | 'unknown'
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

function hasBrowserCap(rawCaps: unknown): boolean {
  if (!Array.isArray(rawCaps)) return false;
  for (const c of rawCaps) {
    const s = str(c);
    if (s === 'executor.browser' || s === 'executor.browser.shared_tabs.v2') return true;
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

  for (const raw of Array.isArray(rawDevices) ? rawDevices : []) {
    if (!raw || typeof raw !== 'object') continue;
    const deviceId = str(raw.device_id);
    if (!deviceId) continue;
    const shared = Boolean(raw.shared);
    if (shared) sharedDeviceIds.add(deviceId);
    const online = Boolean(raw.online);
    const hasBrowserCapability = hasBrowserCap(raw.capabilities);
    const isAuthorizedBrowser = !shared && hasBrowserCapability;
    const deviceName =
      str(raw.device_name) || str(raw.hostname) || str(raw.name) || deviceId;

    const info: CobrowserDeviceInfo = {
      deviceId,
      deviceName,
      online,
      shared,
      hasBrowserCapability,
      isAuthorizedBrowser,
    };
    byId[deviceId] = info;
    if (isAuthorizedBrowser) {
      authorizedBrowserDevices.push(info);
      if (online) onlineBrowserDevices.push(info);
      else offlineBrowserDevices.push(info);
    }
  }

  return {
    byId,
    sharedDeviceIds,
    authorizedBrowserDevices,
    onlineBrowserDevices,
    offlineBrowserDevices,
  };
}

export function summarizeCobrowserDevices(
  catalog: CobrowserDeviceCatalog | null,
  devicesKnown: boolean,
): CobrowserDeviceSummary {
  if (!devicesKnown || !catalog) {
    return { kind: 'unknown', label: '设备状态未知', onlineCount: 0, offlineCount: 0 };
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

function deviceBadgeFor(
  deviceId: string,
  catalog: CobrowserDeviceCatalog | null,
): CobrowserTabDeviceBadge {
  const known = catalog?.byId[deviceId];
  if (known) {
    return {
      deviceId,
      deviceName: known.deviceName,
      online: known.online,
      known: true,
    };
  }
  return {
    deviceId,
    deviceName: deviceId.length > 18 ? `${deviceId.slice(0, 16)}…` : deviceId,
    online: false,
    known: false,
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
  devices: CobrowserDeviceCatalog | null;
}): CobrowserTabItem[] {
  const cid = str(params.conversationId);
  if (!cid) return [];
  const devices = params.devices;
  const sharedDeviceIds = devices?.sharedDeviceIds ?? new Set<string>();
  const out: CobrowserTabItem[] = [];
  const seenKeys = new Set<string>();

  for (const raw of Array.isArray(params.sharedTabs) ? params.sharedTabs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const tabId = str(raw.shared_tab_id);
    const tabCid = str(raw.conversation_id);
    if (!tabId || (tabCid && tabCid !== cid)) continue;
    const key = `shared:${tabId}`;
    if (seenKeys.has(key)) continue;

    const rawInstances = Array.isArray(raw.instances)
      ? (raw.instances as RawCobrowserSharedInstance[])
      : [];
    const authorizedDeviceIds: string[] = [];
    let sawSharedOnlyInstance = false;
    let fallbackInstanceTitle = '';
    for (const inst of rawInstances) {
      if (!inst || typeof inst !== 'object') continue;
      const did = str(inst.device_id);
      if (!did) continue;
      if (sharedDeviceIds.has(did)) {
        sawSharedOnlyInstance = true;
        continue;
      }
      if (!authorizedDeviceIds.includes(did)) {
        authorizedDeviceIds.push(did);
      }
      if (!fallbackInstanceTitle) {
        const t = str(inst.last_known_title);
        if (t) fallbackInstanceTitle = t;
      }
    }

    // 仅存在于共享执行端（未授权浏览）上的标签严禁暴露
    if (sawSharedOnlyInstance && authorizedDeviceIds.length === 0) {
      continue;
    }

    const rawUrl = str(raw.canonical_url);
    const urlInfo = classifyCobrowserUrl(rawUrl);
    const title = readableTitleFor(str(raw.title) || fallbackInstanceTitle, urlInfo);
    const badges = authorizedDeviceIds.map((did) => deviceBadgeFor(did, devices));
    const hasOnlineDevice = badges.some((b) => b.online);

    seenKeys.add(key);
    out.push({
      key,
      source: 'shared_v2',
      id: tabId,
      title,
      rawUrl,
      urlInfo,
      devices: badges,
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

    const eid = str(raw.executor_id);
    if (eid && sharedDeviceIds.has(eid)) continue;

    const key = `legacy:${wid}`;
    if (seenKeys.has(key)) continue;

    const rawUrl = raw.special === 'newtab' ? 'flops://newtab' : str(raw.url);
    const urlInfo = classifyCobrowserUrl(rawUrl);
    const title = readableTitleFor(str(raw.title), urlInfo);
    const badges = eid ? [deviceBadgeFor(eid, devices)] : [];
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

  return out;
}

/**
 * 合并最新标签列表与远端选中态（只读跟随，带 revision 单调守卫）。
 *
 * 规则：
 *  1. 若收到 revision < 当前 remoteRevision 的旧选中帧，直接忽略远端选中变更（防乱序覆盖）；
 *  2. 若远端选中态的 revision 严格前进，且目标标签在列表中，则本地跟随切过去并清掉旧的本地钉住；
 *  3. 否则尽量保留用户本地选中的标签（若它仍在列表中）；
 *  4. 若当前选中标签已不在列表（被桌面端关掉），依次回落到远端选中项 → 首项 → null。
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
    if (rev > prev.remoteRevision || (rev === prev.remoteRevision && !prev.remoteSelectedKey && nextRemoteKey)) {
      remoteRevision = rev;
      remoteSelectedKey = nextRemoteKey;
      remoteAdvanced = rev > prev.remoteRevision;
      if (remoteAdvanced) {
        // 远端选中态已前进：即使新标签尚未拉回，也先解除旧本地钉住，等刷新带回新标签后立即跟上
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
