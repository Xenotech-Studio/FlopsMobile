/**
 * CoBrowser 真实标签归一化、来源核验分类（已授权 / 无实例无法验证 / 缺设备无法验证 / 明确未授权）、
 * 缓存重过滤（目录更新先于 503 提前返回）、v1 回退条件与多端选中态并发守卫测试。
 */
import {
  EMPTY_COBROWSER_SELECTION,
  authorizedCobrowserActionSignature,
  canCopyCobrowserTabUrl,
  canOpenCobrowserTabLocally,
  cobrowserTabMatchesActionSnapshot,
  isSharedDeviceId,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
  refilterCachedCobrowserTabs,
  selectCobrowserTabLocally,
  shouldFallbackToLegacyCobrowserWindows,
  summarizeCobrowserDevices,
} from '../src/utils/cobrowserTabs';

describe('isSharedDeviceId & normalizeCobrowserDevices', () => {
  test('精确识别服务端 executor_sharing.compose_shared_id 格式 <did>@shared:<owner>', () => {
    expect(isSharedDeviceId('mac-1@shared:owner_u1')).toBe(true);
    expect(isSharedDeviceId('dev-mac')).toBe(false);
    expect(isSharedDeviceId('@shared:owner')).toBe(false);
    expect(isSharedDeviceId('mac@shared:')).toBe(false);
  });

  test('即使原始设备缺少 shared:true，组合 @shared: ID 仍按共享设备拒绝浏览器授权', () => {
    const catalog = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: true,
        shared: false,
        capabilities: ['executor.shell', 'executor.browser', 'executor.browser.shared_tabs.v2'],
      },
      {
        device_id: 'dev-win-legacy',
        device_name: 'Old PC',
        online: false,
        shared: false,
        capabilities: ['executor.browser'],
      },
      {
        device_id: 'dev-node',
        device_name: 'Linux Worker',
        online: true,
        shared: false,
        capabilities: ['executor.shell'],
      },
      {
        device_id: 'mac-other@shared:owner_u2',
        device_name: 'Teammate Mac',
        online: true,
        shared: false,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      },
    ]);

    expect(catalog.sharedDeviceIds.has('mac-other@shared:owner_u2')).toBe(true);
    expect(catalog.authorizedBrowserDevices.map((d) => d.deviceId)).toEqual([
      'dev-mac',
      'dev-win-legacy',
    ]);
    expect(catalog.hasLegacyOnlyBrowserDevice).toBe(true);
    expect(summarizeCobrowserDevices(catalog, true)).toEqual({
      kind: 'online',
      label: 'MacBook Pro 在线',
      onlineCount: 1,
      offlineCount: 1,
    });
  });

  test('设备目录未验证时返回 unverified，绝不伪装成无标签或离线', () => {
    expect(summarizeCobrowserDevices(null, false)).toEqual({
      kind: 'unverified',
      label: '设备授权暂不可验证',
      onlineCount: 0,
      offlineCount: 0,
    });
  });
});

describe('shouldFallbackToLegacyCobrowserWindows', () => {
  const v2OnlyCatalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
  ]);
  const legacyCatalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-old',
      online: true,
      shared: false,
      capabilities: ['executor.browser'],
    },
  ]);
  const noBrowserCatalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-shared@shared:u2',
      online: true,
      shared: true,
      capabilities: ['executor.browser'],
    },
  ]);

  test('现代服务端 v2 正常返回且无旧版执行端时不调用 v1；设备未验证/无浏览器设备绝不回退 v1', () => {
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: true,
        devices: v2OnlyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: true,
        devices: v2OnlyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: false,
        devices: null,
        sharedRouteNotFound: true,
        sharedOk: false,
        sharedRawCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: true,
        devices: noBrowserCatalog,
        sharedRouteNotFound: true,
        sharedOk: false,
        sharedRawCount: 0,
      }),
    ).toBe(false);
  });

  test('仅在 v2 404 或 v2 空且存在旧版 v1 自有桌面端时允许顺序回退 v1', () => {
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: true,
        devices: v2OnlyCatalog,
        sharedRouteNotFound: true,
        sharedOk: false,
        sharedRawCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devicesVerified: true,
        devices: legacyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 0,
      }),
    ).toBe(true);
  });
});

describe('mergeCobrowserTabs: 来源核验区分与无实例 canonical 保守禁用', () => {
  const catalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
    {
      device_id: 'dev-headless',
      device_name: 'Worker',
      online: true,
      shared: false,
      capabilities: ['executor.shell'],
    },
    {
      device_id: 'mac-2@shared:owner_u2',
      device_name: 'Borrowed Mac',
      online: true,
      shared: true,
      capabilities: ['executor.browser'],
    },
  ]);

  test('设备目录未验证时默认拒绝（fail-closed）', () => {
    const res = mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: null,
      devicesVerified: false,
      sharedTabs: [
        {
          shared_tab_id: 'stab-1',
          conversation_id: 'conv-1',
          canonical_url: 'https://example.com',
          title: 'Example',
          instances: [{ device_id: 'dev-mac' }],
        },
      ],
      legacyWindows: [],
    });
    expect(res.blockedUnverified).toBe(true);
    expect(res.tabs).toEqual([]);
  });

  test('精确区分：已授权设备、无实例 canonical（无法验证来源/保守禁用）、缺设备（无法验证）、明确未授权（共享/无浏览器能力）', () => {
    const res = mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: catalog,
      devicesVerified: true,
      sharedTabs: [
        {
          shared_tab_id: 'stab-ok',
          conversation_id: 'conv-1',
          canonical_url: 'https://github.com/flow/flops',
          title: 'Flops Repo',
          instances: [
            { device_id: 'dev-mac', instance_id: 'i1', state: 'live' },
            { device_id: 'mac-2@shared:owner_u2', instance_id: 'i2', state: 'live' },
          ],
        },
        {
          // 服务端允许关闭最后实例后保留 canonical_url 且 instances=[]
          // 不可误判为未授权，也不可无条件放开打开/复制 → 标为 unverifiable_no_instance 保守禁用
          shared_tab_id: 'stab-no-instance',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/canonical-only',
          title: 'Canonical Without Instance',
          instances: [],
        },
        {
          // 设备不在当前目录中 → unverifiableDeviceCount（不臆测已撤权或自有）
          shared_tab_id: 'stab-absent-dev',
          conversation_id: 'conv-1',
          canonical_url: 'https://absent.example.com',
          title: 'Absent Device Tab',
          instances: [{ device_id: 'dev-not-in-catalog' }],
        },
        {
          // 明确共享设备 → excludedUnauthorizedCount
          shared_tab_id: 'stab-shared',
          conversation_id: 'conv-1',
          canonical_url: 'https://shared.example.com',
          title: 'Shared Tab',
          instances: [{ device_id: 'other@shared:u9' }],
        },
        {
          // 目录中明确无浏览器能力设备 → excludedUnauthorizedCount
          shared_tab_id: 'stab-headless',
          conversation_id: 'conv-1',
          canonical_url: 'https://headless.example.com',
          title: 'Headless Tab',
          instances: [{ device_id: 'dev-headless' }],
        },
        {
          // 桌面通用默认页 flops://newtab
          shared_tab_id: 'stab-newtab',
          conversation_id: 'conv-1',
          canonical_url: 'flops://newtab',
          title: '',
          instances: [],
        },
      ],
      legacyWindows: [
        {
          window_id: 'dev-mac:win-1',
          executor_id: 'dev-mac',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy-ok.example.com',
          title: 'Legacy OK',
        },
        {
          window_id: 'mac-2@shared:owner_u2:win-2',
          executor_id: 'mac-2@shared:owner_u2',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy-shared.example.com',
        },
        {
          window_id: 'dev-missing:win-3',
          executor_id: 'dev-missing',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy-missing.example.com',
        },
      ],
    });

    expect(res.tabs.map((t) => [t.key, t.provenance])).toEqual([
      ['shared:stab-ok', 'authorized_device'],
      ['shared:stab-no-instance', 'unverifiable_no_instance'],
      ['shared:stab-newtab', 'neutral_newtab'],
      ['legacy:dev-mac:win-1', 'authorized_device'],
    ]);

    // 只有 authorized_device 才允许打开与复制；unverifiable_no_instance 保守禁用
    expect(canOpenCobrowserTabLocally(res.tabs[0])).toBe(true);
    expect(canCopyCobrowserTabUrl(res.tabs[0])).toBe(true);
    expect(canOpenCobrowserTabLocally(res.tabs[1])).toBe(false);
    expect(canCopyCobrowserTabUrl(res.tabs[1])).toBe(false);
    expect(canOpenCobrowserTabLocally(res.tabs[2])).toBe(false);
    expect(canCopyCobrowserTabUrl(res.tabs[2])).toBe(false);

    // 明确未授权（stab-shared + stab-headless + legacy-shared = 3）与设备缺席无法验证（stab-absent-dev + legacy-missing = 2）严格分开
    expect(res.excludedUnauthorizedCount).toBe(3);
    expect(res.unverifiableDeviceCount).toBe(2);
  });
});

describe('refilterCachedCobrowserTabs: 目录更新后同步重过滤旧缓存', () => {
  const initialCatalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
  ]);

  const cached = mergeCobrowserTabs({
    conversationId: 'conv-1',
    devices: initialCatalog,
    devicesVerified: true,
    sharedTabs: [
      {
        shared_tab_id: 't1',
        conversation_id: 'conv-1',
        canonical_url: 'https://a.example.com',
        title: 'A',
        instances: [{ device_id: 'dev-mac' }],
      },
    ],
    legacyWindows: [],
  }).tabs;

  test('目录移除原设备时立即剔除旧缓存并记入 unverifiableDeviceCount', () => {
    const emptyCatalog = normalizeCobrowserDevices([]);
    const res = refilterCachedCobrowserTabs(cached, emptyCatalog);
    expect(res.tabs).toEqual([]);
    expect(res.unverifiableDeviceCount).toBe(1);
    expect(res.excludedUnauthorizedCount).toBe(0);
  });

  test('原设备变为无浏览器能力或共享设备时立即剔除旧缓存并记入 excludedUnauthorizedCount', () => {
    const downgraded = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: true,
        shared: false,
        capabilities: ['executor.shell'],
      },
    ]);
    const res = refilterCachedCobrowserTabs(cached, downgraded);
    expect(res.tabs).toEqual([]);
    expect(res.excludedUnauthorizedCount).toBe(1);
    expect(res.unverifiableDeviceCount).toBe(0);
  });

  test('原设备仍在已授权目录中仅离线时保留缓存并同步刷新离线状态', () => {
    const offlineCatalog = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: false,
        shared: false,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      },
    ]);
    const res = refilterCachedCobrowserTabs(cached, offlineCatalog);
    expect(res.tabs).toHaveLength(1);
    expect(res.tabs[0].hasOnlineDevice).toBe(false);
  });
});

describe('reconcileCobrowserSelection & selectCobrowserTabLocally', () => {
  const catalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
  ]);
  const tabs = mergeCobrowserTabs({
    conversationId: 'conv-1',
    devices: catalog,
    devicesVerified: true,
    sharedTabs: [
      {
        shared_tab_id: 't1',
        conversation_id: 'conv-1',
        canonical_url: 'https://a.example.com',
        title: 'A',
        instances: [{ device_id: 'dev-mac' }],
      },
      {
        shared_tab_id: 't2',
        conversation_id: 'conv-1',
        canonical_url: 'https://b.example.com',
        title: 'B',
        instances: [{ device_id: 'dev-mac' }],
      },
    ],
    legacyWindows: [],
  }).tabs;

  test('跟随远端 revision 前进，丢弃乱序旧 revision，支持本地钉住与 SSE 早到收敛', () => {
    const onlyT1 = tabs.slice(0, 1);
    const s1 = reconcileCobrowserSelection(EMPTY_COBROWSER_SELECTION, onlyT1, {
      sharedTabId: 't1',
      revision: 1,
    });
    expect(s1.selectedKey).toBe('shared:t1');

    const s2 = reconcileCobrowserSelection(s1, onlyT1, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s2.selectedKey).toBe('shared:t1');
    expect(s2.remoteRevision).toBe(2);

    const s3 = reconcileCobrowserSelection(s2, tabs, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s3.selectedKey).toBe('shared:t2');

    const pinned = selectCobrowserTabLocally(s3, tabs, 'shared:t1');
    expect(pinned.selectedKey).toBe('shared:t1');
    expect(pinned.remoteSelectedKey).toBe('shared:t2');

    const stale = reconcileCobrowserSelection(pinned, tabs, {
      sharedTabId: 't2',
      revision: 1,
    });
    expect(stale.selectedKey).toBe('shared:t1');
    expect(stale.remoteRevision).toBe(2);
  });
});

describe('cobrowserTabMatchesActionSnapshot & authorizedCobrowserActionSignature', () => {
  const catalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
  ]);

  const buildTab = (over: Record<string, unknown> = {}) =>
    mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: catalog,
      devicesVerified: true,
      sharedTabs: [
        {
          shared_tab_id: 't1',
          conversation_id: 'conv-1',
          canonical_url: 'https://app.example.com/doc?v=1#top',
          canonical_revision: 1,
          generation: 1,
          title: 'Doc',
          instances: [{ device_id: 'dev-mac' }],
          ...over,
        },
      ],
      legacyWindows: [],
    }).tabs[0];

  test('精确比较完整 URL、query、fragment、canonicalRevision、generation 与 provenance', () => {
    const base = buildTab();
    expect(cobrowserTabMatchesActionSnapshot(buildTab(), base)).toBe(true);
    expect(
      cobrowserTabMatchesActionSnapshot(
        buildTab({ canonical_url: 'https://app.example.com/doc?v=2#top' }),
        base,
      ),
    ).toBe(false);
    expect(
      cobrowserTabMatchesActionSnapshot(
        buildTab({ canonical_url: 'https://app.example.com/doc?v=1#bottom' }),
        base,
      ),
    ).toBe(false);
    expect(
      cobrowserTabMatchesActionSnapshot(buildTab({ canonical_revision: 2 }), base),
    ).toBe(false);
    expect(cobrowserTabMatchesActionSnapshot(buildTab({ generation: 2 }), base)).toBe(false);
    expect(cobrowserTabMatchesActionSnapshot(buildTab({ instances: [] }), base)).toBe(false);

    expect(authorizedCobrowserActionSignature([base])).not.toBe(
      authorizedCobrowserActionSignature([buildTab({ canonical_url: 'https://app.example.com/doc?v=2#top' })]),
    );
    expect(authorizedCobrowserActionSignature([buildTab({ instances: [] })])).toBe('');
  });
});
