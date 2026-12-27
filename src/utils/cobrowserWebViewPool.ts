/**
 * CoBrowser 应用内 WebView 的懒挂载与有界 LRU 驻留策略（纯函数，无 RN 依赖，可直接单测）。
 *
 * 设计原则（对齐仓内 `src/flowdoc-native-input/visualMount.ts` 的有界 WebView 资源管理先例）：
 *  1. **绝不预加载未选中标签**：仅当 `workspaceVisible === true` 且用户（或远端聚焦）实际选中了
 *     某个已授权可加载的 CoBrowser 标签页时，才将该标签加入挂载池；未点开的标签绝不提前挂载
 *     `<WebView>`，避免向用户未访问的第三方站点发起隐私/网络请求。
 *  2. **有界 LRU 保留真实 WebView 现场**：每个 WKWebView / Android WebView 都占用独立渲染进程与内存，
 *     同时驻留上限固定为 `COBROWSER_MAX_MOUNTED_WEBVIEWS`（4）。在上限内切换标签（如 4 个标签
 *     1→4→1、切去文档再切回、或同会话内收起再重开工作区），已访问标签的真实 `<WebView>` 实例保持挂载，
 *     完整保留本地地址、原生前进/后退历史、滚动位置与未提交表单输入（绝不用单纯 URL 缓存冒充）。
 *  3. **诚实的内存权衡**：若单会话中用户陆续点开超过 4 个不同可加载标签，LRU 会回收最久未访问的
 *     后台标签 WebView；再次点回被回收的标签时，会按当前已验证的 `canonical_url` 重新挂载，不伪造
 *     历史栈或表单内容。
 *  4. **安全即时销毁**：`ownerKey`（账号/登录态/会话）变化时同步清空整个池；任何标签失权、
 *     变为无实例不可验证或被关闭时（不在 `loadableTabIds` 中）立即移出池并卸载对应 WebView，
 *     即便工作区当前处于收起隐藏态也同样立即销毁。
 */

/** 同会话内同时驻留的活跃 CoBrowser WebView 上限。 */
export const COBROWSER_MAX_MOUNTED_WEBVIEWS = 4;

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
    maxMounted?: number;
  },
): CobrowserWebViewPoolState {
  const maxMounted = Math.max(1, params.maxMounted ?? COBROWSER_MAX_MOUNTED_WEBVIEWS);
  const validSet = new Set(params.loadableTabIds);

  // 账号/会话切换或空 owner：立即清空旧池
  const baseList =
    prev.ownerKey === params.ownerKey
      ? prev.mruTabIds.filter((id) => validSet.has(id))
      : [];

  let nextList = baseList;
  const active = params.activeTabId ? params.activeTabId.trim() : '';

  if (params.workspaceVisible && active && validSet.has(active)) {
    nextList = [active, ...baseList.filter((id) => id !== active)].slice(0, maxMounted);
  } else if (nextList.length > maxMounted) {
    nextList = nextList.slice(0, maxMounted);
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
