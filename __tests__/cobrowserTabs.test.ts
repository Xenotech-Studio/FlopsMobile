/**
 * CoBrowser 共享标签归一化、来源设备元数据标注、缓存元数据刷新、
 * v1 回退条件、会话/URL 安全边界与多端选中态并发守卫测试。
 */
import {
  EMPTY_COBROWSER_SELECTION,
  authorizedCobrowserActionSignature,
  canLoadCobrowserTabInWebView,
  cobrowserTabMatchesActionSnapshot,
  enrichCobrowserTabsWithDevices,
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

  test('规范化设备列表作为来源元数据（含在线/离线/共享/旧版 v1 设备，不阻断标签打开）', () => {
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
    expect(catalog.browserDevices.map((d) => d.deviceId)).toEqual([
      'dev-mac',
      'dev-win-legacy',
      'mac-other@shared:owner_u2',
    ]);
    expect(catalog.hasLegacyOnlyBrowserDevice).toBe(true);
    expect(summarizeCobrowserDevices(catalog)).toEqual({
      kind: 'online',
      label: '2 台桌面浏览器在线',
      onlineCount: 2,
      offlineCount: 1,
    });
  });

  test('设备目录缺失或为空时仅返回手机本机独立浏览，不产生阻塞态', () => {
    expect(summarizeCobrowserDevices(null)).toEqual({
      kind: 'no_browser_device',
      label: '手机本机独立浏览',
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

  test('现代服务端 v2 正常返回且无旧版执行端时不调用 v1', () => {
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: v2OnlyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: v2OnlyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: null,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 0,
      }),
    ).toBe(false);
  });

  test('v2 404（即便无设备目录）或 v2 空且存在旧版 v1 设备时允许顺序回退 v1', () => {
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: null,
        sharedRouteNotFound: true,
        sharedOk: false,
        sharedRawCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: v2OnlyCatalog,
        sharedRouteNotFound: true,
        sharedOk: false,
        sharedRawCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldFallbackToLegacyCobrowserWindows({
        devices: legacyCatalog,
        sharedRouteNotFound: false,
        sharedOk: true,
        sharedRawCount: 0,
      }),
    ).toBe(true);
  });
});

describe('mergeCobrowserTabs: 标签为共享对象，不因设备离线/共享/无浏览器能力/缺失来源而隐藏，但严守会话与 URL 隔离', () => {
  const catalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
    {
      device_id: 'dev-offline-exited',
      device_name: 'Exited Mac',
      online: false,
      shared: false,
      capabilities: [],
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

  test('设备目录不可用（devices=null）时依然正常展示并允许加载本会话合法标签', () => {
    const res = mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: null,
      sharedTabs: [
        {
          shared_tab_id: 'stab-1',
          conversation_id: 'conv-1',
          canonical_url: 'https://example.com',
          title: 'Example',
          instances: [{ device_id: 'dev-mac' }],
        },
        {
          shared_tab_id: 'stab-no-inst',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/guide',
          title: 'Guide',
          instances: [],
        },
      ],
      legacyWindows: [],
    });
    expect(res.tabs.map((t) => t.key)).toEqual(['shared:stab-1', 'shared:stab-no-inst']);
    expect(res.tabs.every((t) => canLoadCobrowserTabInWebView(t))).toBe(true);
    expect(res.tabs[0].devices[0]).toMatchObject({
      deviceId: 'dev-mac',
      known: false,
      online: false,
    });
    expect(res.tabs[1].devices).toEqual([]);
  });

  test('离线/已退出、共享设备、无浏览器能力设备、缺失来源、目录外设备均直接可见可打开；跨会话与危险 URL 仍严格拦截', () => {
    const res = mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: catalog,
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
          // 桌面端退出后离线且 capabilities=[]：必须仍可直接打开
          shared_tab_id: 'stab-exited-desktop',
          conversation_id: 'conv-1',
          canonical_url: 'https://apple.com/iphone',
          title: 'Apple',
          instances: [{ device_id: 'dev-offline-exited' }],
        },
        {
          // 无来源设备实例（instances=[]）：仍可直接打开
          shared_tab_id: 'stab-no-instance',
          conversation_id: 'conv-1',
          canonical_url: 'https://docs.example.com/canonical-only',
          title: 'Canonical Without Instance',
          instances: [],
        },
        {
          // 来源设备不在设备目录中：仍可直接打开
          shared_tab_id: 'stab-absent-dev',
          conversation_id: 'conv-1',
          canonical_url: 'https://absent.example.com',
          title: 'Absent Device Tab',
          instances: [{ device_id: 'dev-not-in-catalog' }],
        },
        {
          // 共享设备：仍可直接打开并标记 shared 元数据
          shared_tab_id: 'stab-shared',
          conversation_id: 'conv-1',
          canonical_url: 'https://shared.example.com',
          title: 'Shared Tab',
          instances: [{ device_id: 'other@shared:u9' }],
        },
        {
          // 无浏览器能力设备：仍可直接打开
          shared_tab_id: 'stab-headless',
          conversation_id: 'conv-1',
          canonical_url: 'https://headless.example.com',
          title: 'Headless Tab',
          instances: [{ device_id: 'dev-headless' }],
        },
        {
          // 跨会话标签：必须严格剔除，绝不泄露给 conv-1
          shared_tab_id: 'stab-other-conv',
          conversation_id: 'conv-other',
          canonical_url: 'https://secret.example.com',
          title: 'Other Conversation',
          instances: [{ device_id: 'dev-mac' }],
        },
        {
          // 桌面通用默认页 flops://newtab：保留展示但不可在 WebView 加载
          shared_tab_id: 'stab-newtab',
          conversation_id: 'conv-1',
          canonical_url: 'flops://newtab',
          title: '',
          instances: [],
        },
        {
          // 危险 URL 与远程回环地址：保留安全拦截，绝不可在 WebView 加载
          shared_tab_id: 'stab-js',
          conversation_id: 'conv-1',
          canonical_url: 'javascript:alert(1)',
          title: 'XSS',
          instances: [{ device_id: 'dev-mac' }],
        },
        {
          shared_tab_id: 'stab-localhost',
          conversation_id: 'conv-1',
          canonical_url: 'http://127.0.0.1:8080/admin',
          title: 'Local Admin',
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
        {
          window_id: 'dev-mac:win-other-conv',
          executor_id: 'dev-mac',
          owner_conversation_id: 'conv-other',
          url: 'https://legacy-other-conv.example.com',
        },
      ],
    });

    expect(res.tabs.map((t) => [t.key, t.provenance, canLoadCobrowserTabInWebView(t)])).toEqual([
      ['shared:stab-ok', 'shared_tab', true],
      ['shared:stab-exited-desktop', 'shared_tab', true],
      ['shared:stab-no-instance', 'shared_tab', true],
      ['shared:stab-absent-dev', 'shared_tab', true],
      ['shared:stab-shared', 'shared_tab', true],
      ['shared:stab-headless', 'shared_tab', true],
      ['shared:stab-newtab', 'neutral_newtab', false],
      ['shared:stab-js', 'shared_tab', false],
      ['shared:stab-localhost', 'shared_tab', false],
      ['legacy:dev-mac:win-1', 'shared_tab', true],
      ['legacy:mac-2@shared:owner_u2:win-2', 'shared_tab', true],
      ['legacy:dev-missing:win-3', 'shared_tab', true],
    ]);

    const sharedTab = res.tabs.find((t) => t.key === 'shared:stab-shared')!;
    expect(sharedTab.devices[0].shared).toBe(true);
    expect(sharedTab.urlInfo.loadUrl).toBe('https://shared.example.com/');

    const exitedTab = res.tabs.find((t) => t.key === 'shared:stab-exited-desktop')!;
    expect(exitedTab.devices[0]).toMatchObject({
      deviceId: 'dev-offline-exited',
      deviceName: 'Exited Mac',
      online: false,
      known: true,
    });
    expect(exitedTab.hasOnlineDevice).toBe(false);
  });
});

describe('enrichCobrowserTabsWithDevices: 目录变更仅刷新设备元数据，绝不隐藏已有标签', () => {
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

  test('目录移除原设备时保留标签并标记为未记录/离线', () => {
    const emptyCatalog = normalizeCobrowserDevices([]);
    const enriched = enrichCobrowserTabsWithDevices(cached, emptyCatalog);
    expect(enriched).toHaveLength(1);
    expect(canLoadCobrowserTabInWebView(enriched[0])).toBe(true);
    expect(enriched[0].hasOnlineDevice).toBe(false);
    expect(enriched[0].devices[0]).toMatchObject({
      deviceId: 'dev-mac',
      online: false,
      known: false,
    });
  });

  test('原设备变为无浏览器能力或共享设备时保留标签并同步更新元数据', () => {
    const downgraded = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: false,
        shared: true,
        capabilities: ['executor.shell'],
      },
    ]);
    const enriched = enrichCobrowserTabsWithDevices(cached, downgraded);
    expect(enriched).toHaveLength(1);
    expect(canLoadCobrowserTabInWebView(enriched[0])).toBe(true);
    expect(enriched[0].hasOnlineDevice).toBe(false);
    expect(enriched[0].devices[0]).toMatchObject({
      deviceId: 'dev-mac',
      online: false,
      known: true,
      shared: true,
    });
  });

  test('原设备仅离线时保留缓存并同步刷新离线状态', () => {
    const offlineCatalog = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: false,
        shared: false,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      },
    ]);
    const enriched = enrichCobrowserTabsWithDevices(cached, offlineCatalog);
    expect(enriched).toHaveLength(1);
    expect(enriched[0].hasOnlineDevice).toBe(false);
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

  test('精确比较完整 URL、query、fragment、canonicalRevision、generation 与可加载性（无来源实例仍可加载）', () => {
    const base = buildTab();
    expect(cobrowserTabMatchesActionSnapshot(buildTab(), base)).toBe(true);
    expect(cobrowserTabMatchesActionSnapshot(buildTab({ instances: [] }), base)).toBe(true);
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
    expect(
      cobrowserTabMatchesActionSnapshot(buildTab({ canonical_url: 'flops://newtab' }), base),
    ).toBe(false);
    expect(
      cobrowserTabMatchesActionSnapshot(buildTab({ canonical_url: 'javascript:alert(1)' }), base),
    ).toBe(false);

    expect(authorizedCobrowserActionSignature([base])).not.toBe(
      authorizedCobrowserActionSignature([
        buildTab({ canonical_url: 'https://app.example.com/doc?v=2#top' }),
      ]),
    );
    expect(authorizedCobrowserActionSignature([buildTab({ instances: [] })])).not.toBe('');
    expect(authorizedCobrowserActionSignature([buildTab({ canonical_url: 'flops://newtab' })])).toBe(
      '',
    );
  });
});
