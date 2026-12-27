/**
 * CoBrowser WebView 懒挂载 + 非静默驻留池单测：
 *  - 未选中的标签绝不提前入池（不预加载第三方网页）；
 *  - 打开第 5 个及更多标签绝不静默淘汰最旧网页，完整保留所有已访问标签现场；
 *  - 仅在用户显式触发 releaseBackgroundCobrowserWebViews 时释放其他后台页，保留当前页；
 *  - 工作区收起（workspaceVisible=false）时保留既有合法池、不预加载新标签；
 *  - 账号/会话切换或权限撤销（loadableTabIds 清空/缩减）即便在收起态也立即销毁对应 WebView。
 */
import {
  COBROWSER_MEMORY_ADVISORY_THRESHOLD,
  createEmptyCobrowserWebViewPool,
  reconcileCobrowserWebViewPool,
  releaseBackgroundCobrowserWebViews,
} from '../src/utils/cobrowserWebViewPool';

describe('cobrowserWebViewPool: 懒挂载、非静默保留、显式释放与安全销毁', () => {
  const OWNER_A = 'u1|https://flops.test::conv-1';
  const OWNER_B = 'u2|https://flops.test::conv-1';
  const OWNER_C = 'u1|https://flops.test::conv-2';
  const FIVE_TABS = ['shared:t1', 'shared:t2', 'shared:t3', 'shared:t4', 'shared:t5'];

  test('绝不预加载未选标签；1→5→1 保留 t1/t5 真实挂载且未选 t2/t3/t4 始终不挂载', () => {
    const empty = createEmptyCobrowserWebViewPool(OWNER_A);

    const onDoc = reconcileCobrowserWebViewPool(empty, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: null,
      workspaceVisible: true,
    });
    expect(onDoc.mruTabIds).toEqual([]);

    const onT1 = reconcileCobrowserWebViewPool(onDoc, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });
    expect(onT1.mruTabIds).toEqual(['shared:t1']);

    const onT5 = reconcileCobrowserWebViewPool(onT1, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: 'shared:t5',
      workspaceVisible: true,
    });
    expect(onT5.mruTabIds).toEqual(['shared:t5', 'shared:t1']);

    const backToT1 = reconcileCobrowserWebViewPool(onT5, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });
    expect(backToT1.mruTabIds).toEqual(['shared:t1', 'shared:t5']);
  });

  test('依次打开 5 个及以上标签绝不静默淘汰最旧网页，仅在用户显式释放时释放其他后台页', () => {
    expect(COBROWSER_MEMORY_ADVISORY_THRESHOLD).toBe(6);
    let pool = createEmptyCobrowserWebViewPool(OWNER_A);
    for (const id of FIVE_TABS) {
      pool = reconcileCobrowserWebViewPool(pool, {
        ownerKey: OWNER_A,
        loadableTabIds: FIVE_TABS,
        activeTabId: id,
        workspaceVisible: true,
      });
    }
    // 第 5 个标签绝不悄悄销毁 t1
    expect(pool.mruTabIds).toEqual(['shared:t5', 'shared:t4', 'shared:t3', 'shared:t2', 'shared:t1']);

    // 仅在用户显式确认释放后，才释放除当前查看页 t5 外的其他后台页
    const released = releaseBackgroundCobrowserWebViews(pool, 'shared:t5');
    expect(released.mruTabIds).toEqual(['shared:t5']);
  });

  test('工作区收起时保留既有合法池且不预加载新标签；账号切换/会话切换/失权立即清空', () => {
    let pool = createEmptyCobrowserWebViewPool(OWNER_A);
    pool = reconcileCobrowserWebViewPool(pool, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: 'shared:t1',
      workspaceVisible: true,
    });

    const hidden = reconcileCobrowserWebViewPool(pool, {
      ownerKey: OWNER_A,
      loadableTabIds: FIVE_TABS,
      activeTabId: 'shared:t2',
      workspaceVisible: false,
    });
    expect(hidden.mruTabIds).toEqual(['shared:t1']);

    const revokedWhileHidden = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_A,
      loadableTabIds: [],
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(revokedWhileHidden.mruTabIds).toEqual([]);

    const switchedAccount = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_B,
      loadableTabIds: FIVE_TABS,
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(switchedAccount.mruTabIds).toEqual([]);

    const switchedConv = reconcileCobrowserWebViewPool(hidden, {
      ownerKey: OWNER_C,
      loadableTabIds: FIVE_TABS,
      activeTabId: null,
      workspaceVisible: false,
    });
    expect(switchedConv.mruTabIds).toEqual([]);
  });
});
