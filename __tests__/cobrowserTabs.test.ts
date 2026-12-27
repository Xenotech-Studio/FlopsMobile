/**
 * CoBrowser 真实标签归一化、设备授权 fail-closed 隔离、v1 回退条件与多端选中态并发守卫测试。
 */
import {
  EMPTY_COBROWSER_SELECTION,
  isSharedDeviceId,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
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
        // 即使 shared 缺失/误为 false，@shared: 格式也必须被拦截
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

describe('shouldFallbackToLegacyCobrowserWindows: 避免无必要触发 v1 服务端写副作用', () => {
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

  test('现代服务端 v2 正常返回（有标签或空）且无旧版执行端时，不调用 v1', () => {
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
  });

  test('设备目录未验证或无已授权浏览器设备时，绝不回退 v1', () => {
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

  test('仅在 v2 404（旧服务端）或 v2 空且存在旧版 v1 自有桌面端时允许顺序回退 v1', () => {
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

describe('mergeCobrowserTabs: fail-closed 设备授权与服务端真实契约', () => {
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

  test('设备目录失败/未验证时默认拒绝（fail-closed），绝不放行任何 v2/v1 标签', () => {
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
      legacyWindows: [
        {
          window_id: 'dev-mac:win-1',
          executor_id: 'dev-mac',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy.example.com',
        },
      ],
    });
    expect(res.blockedUnverified).toBe(true);
    expect(res.tabs).toEqual([]);
  });

  test('严格过滤共享设备(@shared:)、缺失/撤销设备、无浏览器能力设备与异对话标签', () => {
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
          // 缺失设备（已移除或撤销授权）→ 必须过滤
          shared_tab_id: 'stab-missing-dev',
          conversation_id: 'conv-1',
          canonical_url: 'https://revoked.example.com',
          title: 'Revoked Device Tab',
          instances: [{ device_id: 'dev-removed-999' }],
        },
        {
          // 仅挂共享格式设备 → 必须过滤
          shared_tab_id: 'stab-shared-format',
          conversation_id: 'conv-1',
          canonical_url: 'https://shared.example.com',
          title: 'Shared Format',
          instances: [{ device_id: 'other@shared:u9' }],
        },
        {
          // 非 newtab 且无任何设备实例 → fail-closed 过滤
          shared_tab_id: 'stab-no-instance',
          conversation_id: 'conv-1',
          canonical_url: 'https://orphan.example.com',
          title: 'Orphan Tab',
          instances: [],
        },
        {
          // 桌面通用默认页 flops://newtab（不可本地打开）在存在自有浏览器设备时允许展示为内部页
          shared_tab_id: 'stab-newtab',
          conversation_id: 'conv-1',
          canonical_url: 'flops://newtab',
          title: '',
          instances: [],
        },
        {
          // 异对话 → 忽略
          shared_tab_id: 'stab-other-conv',
          conversation_id: 'conv-2',
          canonical_url: 'https://other-conv.example.com',
          title: 'Other Conv',
          instances: [{ device_id: 'dev-mac' }],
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
          // v1 共享前缀 window_id → 必须过滤
          window_id: 'mac-2@shared:owner_u2:win-2',
          executor_id: 'mac-2@shared:owner_u2',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy-shared.example.com',
          title: 'Legacy Shared',
        },
        {
          // v1 缺失设备 → 必须过滤
          window_id: 'dev-gone:win-3',
          executor_id: 'dev-gone',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy-gone.example.com',
          title: 'Legacy Gone',
        },
      ],
    });

    expect(res.blockedUnverified).toBe(false);
    expect(res.tabs.map((t) => t.key)).toEqual([
      'shared:stab-ok',
      'shared:stab-newtab',
      'legacy:dev-mac:win-1',
    ]);
    expect(res.tabs[0].devices.map((d) => d.deviceId)).toEqual(['dev-mac']);
    expect(res.filteredUnauthorizedCount).toBe(5);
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

    // SSE revision=2 先于 tabs 刷新到达
    const s2 = reconcileCobrowserSelection(s1, onlyT1, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s2.selectedKey).toBe('shared:t1');
    expect(s2.remoteRevision).toBe(2);

    // 刷新拿回 [t1, t2] → 自动落到 t2
    const s3 = reconcileCobrowserSelection(s2, tabs, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s3.selectedKey).toBe('shared:t2');

    // 本地手动切到 t1，不改远端 revision
    const pinned = selectCobrowserTabLocally(s3, tabs, 'shared:t1');
    expect(pinned.selectedKey).toBe('shared:t1');
    expect(pinned.remoteSelectedKey).toBe('shared:t2');

    // 旧 revision=1 到达被丢弃
    const stale = reconcileCobrowserSelection(pinned, tabs, {
      sharedTabId: 't2',
      revision: 1,
    });
    expect(stale.selectedKey).toBe('shared:t1');
    expect(stale.remoteRevision).toBe(2);
  });
});
