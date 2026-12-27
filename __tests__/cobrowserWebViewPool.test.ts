/**
 * CoBrowser WebView 懒挂载 + 有界 LRU 驻留池单测：
 *  - 未选中的标签绝不提前入池（不预加载第三方网页）；
 *  - 4 个标签 1→4→1 保留 t1 与 t4，t2/t3 始终不挂载；
 *  - 超过 COBROWSER_MAX_MOUNTED_WEBVIEWS（4）时 LRU 淘汰最久未访问标签，防止无界增长；
 *  - 工作区收起（workspaceVisible=false）时保留既有合法池、不预加载新标签；
 *  - 账号/会话切换或权限撤销（loadableTabIds 清空/缩减）即便在收起态也立即销毁对应 WebView。
 */
import {
  COBROWSER_MAX_MOUNTED_WEBVIEWS,
  createEmptyCobrowserWebViewPool,
  reconcileCobrowserWebViewPool,
} from '../src/utils/cobrowserWebViewPool';

describe('cobrowserWebViewPool: 懒挂载、有界 LRU 与安全销毁', () => {
  const OWNER_A = 'u1|https://flops.test::conv-1';
  const OWNER_B = 'u2|https://flops.test::conv-1';
  const OWNER_C = 'u1|https://flops.test::conv-2';
  const FOUR_TABS = ['shared:t1', 'shared:t2', 'shared:t3', 'shared:t4'];

  test('绝不预加载未选标签；1→4→1 保留 t1/t4 真实挂载且 t2/t3 始终未挂载', () => {
    const empty = createEmptyCobrowserWebViewPool(OWNER_A);

    // 停在文档页（activeTabId=null）时，即使对话有 4 个浏览器标签也 0 挂载
    const onDoc = reconcileCobrowserWebViewPool(empty, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: null,
      workspaceVisible: true,
    });
    expect(onDoc.mruTabIds).toEqual([]);

    // 首次选中 t1：只挂 t1，绝不预加载 t2/t3/t4
    const onT1 = reconcileCobrowserWebViewPool(onDoc, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });
    expect(onT1.mruTabIds).toEqual(['shared:t1']);

    // 切到 t4：t1 留在池中，t4 新入池，t2/t3 仍不挂载
    const onT4 = reconcileCobrowserWebViewPool(onT1, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: 'shared:t4',
      workspaceVisible: true,
    });
    expect(onT4.mruTabIds).toEqual(['shared:t4', 'shared:t1']);

    // 切回 t1：t1 升至 MRU 首位，t4 仍保留
    const backToT1 = reconcileCobrowserWebViewPool(onT4, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });
    expect(backToT1.mruTabIds).toEqual(['shared:t1', 'shared:t4']);
  });

  test('超过上限（4）按 LRU 淘汰最久未访问页签，避免无界 WebView 内存膨胀', () => {
    expect(COBROWSER_MAX_MOUNTED_WEBVIEWS).toBe(4);
    const fiveTabs = ['shared:t1', 'shared:t2', 'shared:t3', 'shared:t4', 'shared:t5'];
    let pool = createEmptyCobrowserWebViewPool(OWNER_A);
    for (const id of ['shared:t1', 'shared:t2', 'shared:t3', 'shared:t4']) {
      pool = reconcileCobrowserWebViewPool(pool, {
        ownerKey: OWNER_A,
        loadableTabIds: fiveTabs,
        activeTabId: id,
        workspaceVisible: true,
      });
    }
    expect(pool.mruTabIds).toEqual(['shared:t4', 'shared:t3', 'shared:t2', 'shared:t1']);

    // 点开第 5 个标签 t5 → 最久未用的 t1 被 LRU 淘汰，总数封顶 4
    const withT5 = reconcileCobrowserWebViewPool(pool, {
      ownerKey: OWNER_A,
      loadableTabIds: fiveTabs,
      activeTabId: 'shared:t5',
      workspaceVisible: true,
    });
    expect(withT5.mruTabIds).toEqual(['shared:t5', 'shared:t4', 'shared:t3', 'shared:t2']);
    expect(withT5.mruTabIds).toHaveLength(4);
  });

  test('工作区收起时保留既有合法池且不预加载新标签；账号切换/会话切换/失权立即清空', () => {
    let pool = createEmptyCobrowserWebViewPool(OWNER_A);
    pool = reconcileCobrowserWebViewPool(pool, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });

    // 同会话收起工作区：即使 activeTabId 指着 t2 也不预加载 t2，同时保留 t1
    const hidden = reconcileCobrowserWebViewPool(pool, {
      ownerKey: OWNER_A,
      loadableTabIds: FOUR_TABS,
      activeTabId: 'shared:t2',
      workspaceVisible: false,
    });
    expect(hidden.mruTabIds).toEqual(['shared:t1']);

    // 收起态下权限撤销（loadableTabIds 清空）→ 立即销毁
    const revokedWhileHidden = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_A,
      loadableTabIds: [],
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(revokedWhileHidden.mruTabIds).toEqual([]);

    // 账号切换 → 立即销毁
    const switchedAccount = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_B,
      loadableTabIds: FOUR_TABS,
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(switchedAccount.mruTabIds).toEqual([]);

    // 会话切换 → 立即销毁
    const switchedConv = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_C,
      loadableTabIds: FOUR_TABS,
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(switchedConv.mruTabIds).toEqual([]);
  });
});
