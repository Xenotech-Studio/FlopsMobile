/**
 * CoBrowser 真实标签归一化、设备授权隔离、多端选中态并发守卫测试。
 */
import {
  EMPTY_COBROWSER_SELECTION,
  mergeCobrowserTabs,
  normalizeCobrowserDevices,
  reconcileCobrowserSelection,
  selectCobrowserTabLocally,
  summarizeCobrowserDevices,
} from '../src/utils/cobrowserTabs';

describe('normalizeCobrowserDevices & summarizeCobrowserDevices', () => {
  test('严格区分自有浏览器设备、无浏览器能力设备与共享设备（shared=true 不可授权）', () => {
    const catalog = normalizeCobrowserDevices([
      {
        device_id: 'dev-mac',
        device_name: 'MacBook Pro',
        online: true,
        shared: false,
        capabilities: ['executor.shell', 'executor.browser', 'executor.browser.shared_tabs.v2'],
      },
      {
        device_id: 'dev-win',
        device_name: 'Studio PC',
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
        device_id: 'shared-owner:dev-other',
        device_name: 'Teammate Mac',
        online: true,
        shared: true,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      },
    ]);

    expect(catalog.sharedDeviceIds.has('shared-owner:dev-other')).toBe(true);
    expect(catalog.authorizedBrowserDevices.map((d) => d.deviceId)).toEqual(['dev-mac', 'dev-win']);
    expect(catalog.onlineBrowserDevices.map((d) => d.deviceId)).toEqual(['dev-mac']);
    expect(catalog.offlineBrowserDevices.map((d) => d.deviceId)).toEqual(['dev-win']);

    expect(summarizeCobrowserDevices(catalog, true)).toEqual({
      kind: 'online',
      label: 'MacBook Pro 在线',
      onlineCount: 1,
      offlineCount: 1,
    });
  });

  test('仅存在共享设备或无浏览器能力设备时明确报告 no_browser_device', () => {
    const catalog = normalizeCobrowserDevices([
      {
        device_id: 'shared:dev-1',
        device_name: 'Shared Mac',
        online: true,
        shared: true,
        capabilities: ['executor.browser'],
      },
      {
        device_id: 'dev-headless',
        device_name: 'Resource Node',
        online: true,
        shared: false,
        capabilities: ['executor.shell'],
      },
    ]);
    expect(summarizeCobrowserDevices(catalog, true).kind).toBe('no_browser_device');
  });

  test('设备请求失败时 devicesKnown=false 返回 unknown 而非误报离线', () => {
    expect(summarizeCobrowserDevices(null, false)).toEqual({
      kind: 'unknown',
      label: '设备状态未知',
      onlineCount: 0,
      offlineCount: 0,
    });
  });
});

describe('mergeCobrowserTabs: 真实标签承接、跨对话隔离与共享设备过滤', () => {
  const catalog = normalizeCobrowserDevices([
    {
      device_id: 'dev-mac',
      device_name: 'MacBook Pro',
      online: true,
      shared: false,
      capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
    },
    {
      device_id: 'dev-shared',
      device_name: 'Borrowed Mac',
      online: true,
      shared: true,
      capabilities: ['executor.browser'],
    },
  ]);

  test('空数据返回空数组，绝不捏造标签', () => {
    expect(
      mergeCobrowserTabs({
        conversationId: 'conv-1',
        sharedTabs: [],
        legacyWindows: [],
        devices: catalog,
      }),
    ).toEqual([]);
  });

  test('合并 v2 shared_tabs 与 v1 legacy windows，过滤异对话与仅挂共享设备的标签', () => {
    const tabs = mergeCobrowserTabs({
      conversationId: 'conv-1',
      devices: catalog,
      sharedTabs: [
        {
          shared_tab_id: 'stab-1',
          conversation_id: 'conv-1',
          canonical_url: 'https://github.com/flow/flops',
          title: 'Flops Repo',
          updated_at: 200,
          instances: [
            { device_id: 'dev-mac', instance_id: 'i1', state: 'live' },
            { device_id: 'dev-shared', instance_id: 'i2', state: 'live' },
          ],
        },
        {
          // 异对话串数据：必须过滤
          shared_tab_id: 'stab-other-conv',
          conversation_id: 'conv-2',
          canonical_url: 'https://secret.example.com',
          title: 'Other Conv',
          instances: [{ device_id: 'dev-mac' }],
        },
        {
          // 仅存在于共享设备上：必须过滤
          shared_tab_id: 'stab-shared-only',
          conversation_id: 'conv-1',
          canonical_url: 'https://shared-only.example.com',
          title: 'Shared Only',
          instances: [{ device_id: 'dev-shared' }],
        },
      ],
      legacyWindows: [
        {
          window_id: 'dev-mac:win-1',
          executor_id: 'dev-mac',
          owner_conversation_id: 'conv-1',
          url: 'https://legacy.example.com/doc',
          title: 'Legacy Doc',
          updated_at: 100,
        },
        {
          window_id: 'dev-shared:win-2',
          executor_id: 'dev-shared',
          owner_conversation_id: 'conv-1',
          url: 'https://forbidden.example.com',
          title: 'Forbidden',
        },
        {
          window_id: 'dev-mac:win-3',
          executor_id: 'dev-mac',
          owner_conversation_id: 'conv-other',
          shared_with: ['conv-1'],
          url: 'https://shared-with-conv.example.com',
          title: 'Shared With Conv',
        },
      ],
    });

    expect(tabs.map((t) => t.key)).toEqual([
      'shared:stab-1',
      'legacy:dev-mac:win-1',
      'legacy:dev-mac:win-3',
    ]);
    // stab-1 里共享设备实例被剥离，只保留已授权的 MacBook Pro
    expect(tabs[0].devices.map((d) => d.deviceId)).toEqual(['dev-mac']);
    expect(tabs[0].hasOnlineDevice).toBe(true);
  });
});

describe('reconcileCobrowserSelection & selectCobrowserTabLocally: 只读选中与防乱序', () => {
  const tabs = mergeCobrowserTabs({
    conversationId: 'conv-1',
    devices: null,
    sharedTabs: [
      { shared_tab_id: 't1', conversation_id: 'conv-1', canonical_url: 'https://a.example.com', title: 'A' },
      { shared_tab_id: 't2', conversation_id: 'conv-1', canonical_url: 'https://b.example.com', title: 'B' },
    ],
    legacyWindows: [],
  });

  test('跟随远端 revision 前进，丢弃乱序旧 revision', () => {
    const s1 = reconcileCobrowserSelection(EMPTY_COBROWSER_SELECTION, tabs, {
      sharedTabId: 't2',
      revision: 5,
    });
    expect(s1.selectedKey).toBe('shared:t2');
    expect(s1.remoteSelectedKey).toBe('shared:t2');
    expect(s1.remoteRevision).toBe(5);

    // 乱序旧帧（revision 3 < 5）不能把当前选中覆盖回 t1
    const s2 = reconcileCobrowserSelection(s1, tabs, {
      sharedTabId: 't1',
      revision: 3,
    });
    expect(s2.selectedKey).toBe('shared:t2');
    expect(s2.remoteRevision).toBe(5);
  });

  test('本地切换钉住查看项：同 revision 刷新不跳走；更高 revision 到达时被动跟随', () => {
    const s1 = reconcileCobrowserSelection(EMPTY_COBROWSER_SELECTION, tabs, {
      sharedTabId: 't2',
      revision: 5,
    });
    const pinned = selectCobrowserTabLocally(s1, tabs, 'shared:t1');
    expect(pinned.selectedKey).toBe('shared:t1');
    expect(pinned.userPinnedKey).toBe('shared:t1');
    // 远端选中标记仍保持 t2
    expect(pinned.remoteSelectedKey).toBe('shared:t2');

    // 同 revision 刷新保留本地钉住的 t1
    const refreshed = reconcileCobrowserSelection(pinned, tabs, {
      sharedTabId: 't2',
      revision: 5,
    });
    expect(refreshed.selectedKey).toBe('shared:t1');

    // 桌面端切换到 t2（revision 6 > 5）时跟随
    const followed = reconcileCobrowserSelection(refreshed, tabs, {
      sharedTabId: 't2',
      revision: 6,
    });
    expect(followed.selectedKey).toBe('shared:t2');
    expect(followed.userPinnedKey).toBeNull();
  });

  test('当前选中的标签被桌面端关闭后平滑回落到剩余标签或 null', () => {
    const s1 = reconcileCobrowserSelection(EMPTY_COBROWSER_SELECTION, tabs, {
      sharedTabId: 't2',
      revision: 5,
    });
    const onlyT1 = tabs.slice(0, 1);
    const afterClose = reconcileCobrowserSelection(s1, onlyT1, {
      sharedTabId: 't2',
      revision: 5,
    });
    expect(afterClose.selectedKey).toBe('shared:t1');

    const empty = reconcileCobrowserSelection(afterClose, [], {
      sharedTabId: '',
      revision: 6,
    });
    expect(empty.selectedKey).toBeNull();
  });

  test('SSE selection 早于 tabs 列表到达时，待 tabs 刷新补齐后自动落到远端新选中项', () => {
    const onlyT1 = tabs.slice(0, 1);
    const s1 = reconcileCobrowserSelection(EMPTY_COBROWSER_SELECTION, onlyT1, {
      sharedTabId: 't1',
      revision: 1,
    });
    expect(s1.selectedKey).toBe('shared:t1');

    // 先收到 revision=2 选中 t2，但本地列表里还没有 t2
    const s2 = reconcileCobrowserSelection(s1, onlyT1, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s2.selectedKey).toBe('shared:t1');
    expect(s2.remoteSelectedKey).toBe('shared:t2');
    expect(s2.remoteRevision).toBe(2);

    // 随后刷新拿回 [t1, t2] 与同 revision=2，应自动切到 t2
    const s3 = reconcileCobrowserSelection(s2, tabs, {
      sharedTabId: 't2',
      revision: 2,
    });
    expect(s3.selectedKey).toBe('shared:t2');
  });
});
