/**
 * CoBrowser 真实标签与授权设备状态归一化（默认保守 / fail-closed 策略）。
 *
 * 严格遵循真实服务端契约（cobrowser_store.py + executor_sharing.py + server.py）：
 *  1. 明确区分三类来源状态，禁止靠设备缺席猜测「已撤权」或「自有」：
 *     - `authorized_device`：关联设备存在于当前 `/api/local_executor/devices` 目录中、
 *       `shared === false`、非 `@shared:` 组合 ID 且具备浏览器能力；允许按 URL 安全规则本地打开。
 *     - `unverifiable_no_instance`：v2 共享标签保留了 `canonical_url` 但 `instances` 为空
 *       （例如桌面端执行 `close_shared_instance` 关掉最后一个实例后）；服务端 `_shared_public`
 *       不返回来源设备权威字段，无法核验来源，保守禁用打开/复制，但**不误称未授权**。
 *     - `neutral_newtab`：无设备绑定的桌面默认新标签页 `flops://newtab`（不可打开）。
 *  2. 明确区分两类过滤计数：
 *     - `excludedUnauthorizedCount`：有明确证据证明未授权（`@shared:` 组合 ID、`shared === true`
 *       或目录中明确不具备 `executor.browser*` 能力），严格隐藏；
 *     - `unverifiableDeviceCount`：标签引用了某 `device_id`，但该设备不在当前设备目录中
 *       （可能是离线注册过期、设备移除或权限变更——不臆测原因），从可操作列表中剔除并保守停用。
 *  3. 提供 `refilterCachedCobrowserTabs`：每轮设备目录更新成功后，必须在任何标签接口错误（如 503）
 *     提前返回之前立即同步重过滤现有缓存，确保失权或设备移除后旧标签绝对不可点击/打开/复制。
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

export type CobrowserTabProvenance =
  | 'authorized_device'
  | 'neutral_newtab'
  | 'unverifiable_no_instance';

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
  /** 有明确证据表明未授权（共享设备 / 无浏览器能力）而被隐藏的标签数。 */
  excludedUnauthorizedCount: number;
  /** 关联设备不在当前设备目录中（无法核验归属或状态，不臆测撤权/自有）而被保守停用的标签数。 */
  unverifiableDeviceCount: number;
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

type DeviceCheckOutcome =
  | { status: 'authorized'; info: CobrowserDeviceInfo }
  | { status: 'explicitly_unauthorized' }
  | { status: 'absent_unverifiable' };

function inspectDeviceAuthorization(
  deviceId: string,
  catalog: CobrowserDeviceCatalog,
): DeviceCheckOutcome {
  if (!deviceId) return { status: 'absent_unverifiable' };
  if (isSharedDeviceId(deviceId) || catalog.sharedDeviceIds.has(deviceId)) {
    return { status: 'explicitly_unauthorized' };
  }
  const info = catalog.byId[deviceId];
  if (!info) return { status: 'absent_unverifiable' };
  if (!info.isAuthorizedBrowser) return { status: 'explicitly_unauthorized' };
  return { status: 'authorized', info };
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
    return {
      tabs: [],
      excludedUnauthorizedCount: 0,
      unverifiableDeviceCount: 0,
      blockedUnverified: false,
    };
  }
  if (!params.devicesVerified || !params.devices) {
    return {
      tabs: [],
      excludedUnauthorizedCount: 0,
      unverifiableDeviceCount: 0,
      blockedUnverified: true,
    };
  }

  const catalog = params.devices;
  const out: CobrowserTabItem[] = [];
  const seenKeys = new Set<string>();
  let excludedUnauthorizedCount = 0;
  let unverifiableDeviceCount = 0;

  for (const raw of Array.isArray(params.sharedTabs) ? params.sharedTabs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const tabId = str(raw.shared_tab_id);
    const tabCid = str(raw.conversation_id);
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
    const authorizedBadges: CobrowserTabDeviceBadge[] = [];
    const seenDevIds = new Set<string>();
    let fallbackInstanceTitle = '';
    let sawExplicitUnauthorized = false;
    let sawAbsentDevice = false;

    for (const inst of rawInstances) {
      if (!inst || typeof inst !== 'object') continue;
      const did = str(inst.device_id);
      const check = inspectDeviceAuthorization(did, catalog);
      if (check.status === 'authorized') {
        if (!seenDevIds.has(did)) {
          seenDevIds.add(did);
          authorizedBadges.push({
            deviceId: check.info.deviceId,
            deviceName: check.info.deviceName,
            online: check.info.online,
            known: true,
          });
        }
        if (!fallbackInstanceTitle) {
          const t = str(inst.last_known_title);
          if (t) fallbackInstanceTitle = t;
        }
      } else if (check.status === 'explicitly_unauthorized') {
        sawExplicitUnauthorized = true;
      } else {
        sawAbsentDevice = true;
      }
    }

    // 情况 A：至少存在一个已验证自有浏览器设备实例
    if (authorizedBadges.length > 0) {
      const title = readableTitleFor(str(raw.title) || fallbackInstanceTitle, urlInfo);
      seenKeys.add(key);
      out.push({
        key,
        source: 'shared_v2',
        id: tabId,
        title,
        rawUrl,
        urlInfo,
        provenance: 'authorized_device',
        canonicalRevision,
        generation,
        devices: authorizedBadges,
        hasOnlineDevice: authorizedBadges.some((b) => b.online),
        updatedAt: num(raw.updated_at) || num(raw.created_at),
      });
      continue;
    }

    // 情况 B：无设备实例（instances 为空）
    if (rawInstances.length === 0) {
      if (urlInfo.kind === 'internal' && urlInfo.isNewtab) {
        if (catalog.authorizedBrowserDevices.length > 0) {
          seenKeys.add(key);
          out.push({
            key,
            source: 'shared_v2',
            id: tabId,
            title: readableTitleFor(str(raw.title), urlInfo),
            rawUrl,
            urlInfo,
            provenance: 'neutral_newtab',
            canonicalRevision,
            generation,
            devices: [],
            hasOnlineDevice: false,
            updatedAt: num(raw.updated_at) || num(raw.created_at),
          });
        } else {
          unverifiableDeviceCount += 1;
        }
        continue;
      }
      // 服务端允许关闭最后一个设备实例后保留 canonical_url 且 instances=[]，
      // 但 _shared_public 无来源设备权威字段：保守展示为「无法验证来源」并禁用打开/复制，绝不误判未授权。
      seenKeys.add(key);
      out.push({
        key,
        source: 'shared_v2',
        id: tabId,
        title: readableTitleFor(str(raw.title), urlInfo),
        rawUrl,
        urlInfo,
        provenance: 'unverifiable_no_instance',
        canonicalRevision,
        generation,
        devices: [],
        hasOnlineDevice: false,
        updatedAt: num(raw.updated_at) || num(raw.created_at),
      });
      continue;
    }

    // 情况 C：有实例但全部未能通过已授权自有设备校验
    if (sawExplicitUnauthorized && !sawAbsentDevice) {
      excludedUnauthorizedCount += 1;
    } else {
      unverifiableDeviceCount += 1;
    }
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

    if (wid.includes(SHARED_DEVICE_ID_MARK)) {
      excludedUnauthorizedCount += 1;
      continue;
    }

    const eid = str(raw.executor_id);
    const rawUrl = raw.special === 'newtab' ? 'flops://newtab' : str(raw.url);
    const urlInfo = classifyCobrowserUrl(rawUrl);

    if ((raw.special === 'newtab' || (urlInfo.kind === 'internal' && urlInfo.isNewtab)) && !eid) {
      if (catalog.authorizedBrowserDevices.length > 0) {
        seenKeys.add(key);
        out.push({
          key,
          source: 'legacy_v1',
          id: wid,
          title: readableTitleFor(str(raw.title), urlInfo),
          rawUrl,
          urlInfo,
          provenance: 'neutral_newtab',
          canonicalRevision: 0,
          generation: 0,
          devices: [],
          hasOnlineDevice: false,
          updatedAt: num(raw.updated_at) || num(raw.created_at),
        });
      } else {
        unverifiableDeviceCount += 1;
      }
      continue;
    }

    const check = inspectDeviceAuthorization(eid, catalog);
    if (check.status === 'authorized') {
      seenKeys.add(key);
      out.push({
        key,
        source: 'legacy_v1',
        id: wid,
        title: readableTitleFor(str(raw.title), urlInfo),
        rawUrl,
        urlInfo,
        provenance: 'authorized_device',
        canonicalRevision: 0,
        generation: 0,
        devices: [
          {
            deviceId: check.info.deviceId,
            deviceName: check.info.deviceName,
            online: check.info.online,
            known: true,
          },
        ],
        hasOnlineDevice: check.info.online,
        updatedAt: num(raw.updated_at) || num(raw.created_at),
      });
    } else if (check.status === 'explicitly_unauthorized') {
      excludedUnauthorizedCount += 1;
    } else {
      unverifiableDeviceCount += 1;
    }
  }

  return {
    tabs: out,
    excludedUnauthorizedCount,
    unverifiableDeviceCount,
    blockedUnverified: false,
  };
}

/**
 * 设备目录更新成功后、任何标签接口失败（如 503）提前返回之前，
 * 立即用最新设备目录重过滤已缓存标签，确保被移除或失权设备的旧缓存绝不可继续打开/复制。
 */
export function refilterCachedCobrowserTabs(
  cachedTabs: CobrowserTabItem[],
  catalog: CobrowserDeviceCatalog,
): MergeCobrowserTabsResult {
  const out: CobrowserTabItem[] = [];
  let excludedUnauthorizedCount = 0;
  let unverifiableDeviceCount = 0;

  for (const tab of cachedTabs) {
    if (tab.provenance === 'unverifiable_no_instance') {
      out.push(tab);
      continue;
    }
    if (tab.provenance === 'neutral_newtab') {
      if (catalog.authorizedBrowserDevices.length > 0) {
        out.push(tab);
      } else {
        unverifiableDeviceCount += 1;
      }
      continue;
    }

    const stillAuthorized: CobrowserTabDeviceBadge[] = [];
    let sawExplicitUnauthorized = false;
    let sawAbsentDevice = false;

    for (const dev of tab.devices) {
      const check = inspectDeviceAuthorization(dev.deviceId, catalog);
      if (check.status === 'authorized') {
        stillAuthorized.push({
          deviceId: check.info.deviceId,
          deviceName: check.info.deviceName,
          online: check.info.online,
          known: true,
        });
      } else if (check.status === 'explicitly_unauthorized') {
        sawExplicitUnauthorized = true;
      } else {
        sawAbsentDevice = true;
      }
    }

    if (stillAuthorized.length > 0) {
      out.push({
        ...tab,
        devices: stillAuthorized,
        hasOnlineDevice: stillAuthorized.some((b) => b.online),
      });
    } else if (sawExplicitUnauthorized && !sawAbsentDevice) {
      excludedUnauthorizedCount += 1;
    } else {
      unverifiableDeviceCount += 1;
    }
  }

  return {
    tabs: out,
    excludedUnauthorizedCount,
    unverifiableDeviceCount,
    blockedUnverified: false,
  };
}

export function canOpenCobrowserTabLocally(tab: CobrowserTabItem): boolean {
  return tab.provenance === 'authorized_device' && tab.urlInfo.canOpenLocally;
}

export function canCopyCobrowserTabUrl(tab: CobrowserTabItem): boolean {
  return tab.provenance === 'authorized_device' && tab.urlInfo.canCopyUrl;
}

/**
 * 精确核验当前最新授权标签是否与旧按钮回调捕获的快照完全一致（含完整 URL、query/fragment、
 * generation、canonicalRevision 与 provenance）。任意差异一律拒绝旧回调，绝不打开旧 URL，
 * 也不悄悄改跳新 URL。
 */
export function cobrowserTabMatchesActionSnapshot(
  latest: CobrowserTabItem,
  captured: CobrowserTabItem,
): boolean {
  return (
    latest.key === captured.key &&
    latest.provenance === 'authorized_device' &&
    captured.provenance === 'authorized_device' &&
    latest.generation === captured.generation &&
    latest.canonicalRevision === captured.canonicalRevision &&
    latest.rawUrl === captured.rawUrl &&
    latest.urlInfo.openUrl === captured.urlInfo.openUrl &&
    latest.urlInfo.displayUrl === captured.urlInfo.displayUrl
  );
}

/** 生成已授权可操作标签的指纹，用于检测失权、降级无实例、重授权或 URL/版本变化。 */
export function authorizedCobrowserActionSignature(list: CobrowserTabItem[]): string {
  return list
    .filter((t) => t.provenance === 'authorized_device')
    .map(
      (t) =>
        `${t.key}|${t.generation}|${t.canonicalRevision}|${t.rawUrl}|${t.urlInfo.openUrl ?? ''}|${t.devices
          .map((d) => d.deviceId)
          .sort()
          .join(',')}`,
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
