/**
 * CoBrowser 应用内 WebView 的懒挂载与非静默驻留池（纯函数，无 RN 依赖，可直接单测）。
 *
 * 设计原则与诚实权衡：
 *  1. **绝不预加载未选中标签**：仅当 `workspaceVisible === true` 且用户（或远端聚焦）实际选中某
 *     已授权可加载的 CoBrowser 标签页时，才将该标签加入挂载池；未点开的标签绝不挂载 `<WebView>`，
 *     避免向用户未访问的第三方站点发起隐私/网络请求。
 *  2. **绝不武断静默淘汰用户输入**：不再设定固定的 4 标签 LRU 静默销毁上限，避免用户点开第 5 个
 *     标签时悄悄清空第 1 个标签未提交的表单、滚动位置或本地浏览历史。用户已打开的现役网页实例均保留
 *     真实 `<WebView>` 挂载。
 *  3. **可解释的内存压力控制（用户显式决定）**：当同时驻留页数超过软提示阈值
 *     `COBROWSER_MEMORY_ADVISORY_THRESHOLD`（6）或收到系统 `AppState` `'memoryWarning'` 内存警告时，
 *     仅通过明确提示条提供「释放其他后台页」手动操作（调用 `releaseBackgroundCobrowserWebViews`），
 *     由用户知情确认是否释放后台页，绝不私自静默销毁。
 *  4. **安全即时销毁（不可让步）**：账号切换 / 登出 / 会话切换（`ownerKey` 变化）或权限撤销 /
 *     设备移除 / 标签变为无实例不可验证（移出 `loadableTabIds`）时，即便工作区处于收起隐藏态也立即
 *     清空或移出池并卸载对应 WebView。
 */

/** 触发温和内存占用提示的驻留网页数软阈值（仅提示与提供手动释放，绝不静默淘汰）。 */
export const COBROWSER_MEMORY_ADVISORY_THRESHOLD = 6;

export type CobrowserWebViewPoolState = {
  ownerKey: string;
  /** 按最近访问排序（索引 0 为最近使用）的已挂载 CoBrowser tab key（如 `shared:t1`）。 */
  mruTabIds: string[];
};

export function createEmptyCobrowserWebViewPool(ownerKey: string): CobrowserWebViewPoolState {
  return { ownerKey, mruTabIds: [] };
}

export function reconcileCobrowserWebViewPool(
  prev: CobrowserWebViewPoolState,
  params: {
    ownerKey: string;
    /** 当前已通过授权校验且允许在 WebView 中加载的 tab key 列表。 */
    loadableTabIds: readonly string[];
    /** 当前选中的 CoBrowser tab key（若停在文档/项目/代码或空状态槽则为 null）。 */
    activeTabId: string | null;
    /** 工作区当前是否可见（收起态为 false：保留既有合法池、不预加载新页，但照常执行失权/切会话清理）。 */
    workspaceVisible: boolean;
  },
): CobrowserWebViewPoolState {
  const validSet = new Set(params.loadableTabIds);

  // 账号 / 会话切换：立即清空旧池，防止跨账号/跨会话残留
  const baseList =
    prev.ownerKey === params.ownerKey
      ? prev.mruTabIds.filter((id) => validSet.has(id))
      : [];

  let nextList = baseList;
  const active = params.activeTabId ? params.activeTabId.trim() : '';

  if (params.workspaceVisible && active && validSet.has(active)) {
    nextList = [active, ...baseList.filter((id) => id !== active)];
  }

  if (
    prev.ownerKey === params.ownerKey &&
    prev.mruTabIds.length === nextList.length &&
    prev.mruTabIds.every((id, idx) => id === nextList[idx])
  ) {
    return prev;
  }

  return {
    ownerKey: params.ownerKey,
    mruTabIds: nextList,
  };
}

/**
 * 用户显式点击「释放其他后台页」时，仅保留当前查看页（`keepTabId`），释放其余后台 WebView。
 * 绝不由系统静默调用，确保不会在用户不知情的情况下丢失后台页表单与浏览历史。
 */
export function releaseBackgroundCobrowserWebViews(
  prev: CobrowserWebViewPoolState,
  keepTabId: string | null,
): CobrowserWebViewPoolState {
  const keep = keepTabId ? keepTabId.trim() : '';
  const nextList = keep && prev.mruTabIds.includes(keep) ? [keep] : [];
  if (
    prev.mruTabIds.length === nextList.length &&
    prev.mruTabIds.every((id, idx) => id === nextList[idx])
  ) {
    return prev;
  }
  return {
    ownerKey: prev.ownerKey,
    mruTabIds: nextList,
  };
}
