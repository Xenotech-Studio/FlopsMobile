import {
  COBROWSER_BANNER_CLEARANCE_HEIGHT,
  COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
  COBROWSER_DOCK_INFO_GAP,
  COBROWSER_DOCK_INFO_MAX_HEIGHT,
  COBROWSER_DOCK_INFO_MIN_HEIGHT,
  COBROWSER_DOCK_SHEET_EDIT_GAP,
  COBROWSER_DOCK_TOP_MARGIN,
  COBROWSER_OBSCURED_PILL_INSET,
  COBROWSER_SHEET_SNAP_IN_FLIGHT_TIMEOUT_MS,
  COBROWSER_TAB_PILL_HEIGHT,
  COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT,
  COBROWSER_WORKSPACE_FADE_HEIGHT,
  computeCobrowserBannerVisibility,
  computeCobrowserDockLayout,
  computeCobrowserObscuredBottomInset,
  computeCobrowserWebViewScrollBottomInset,
  computeCobrowserWebViewViewportLayout,
  computeTabIndicatorLayout,
  createSheetSnapInFlightGuard,
  resolveCobrowserNavControlMode,
} from '../src/utils/cobrowserDockGeometry';

describe('cobrowserDockGeometry (同源 Reanimated 定位、原地展开三浮岛、防半截裁切与四态导航)', () => {
  const topInset = 96;
  const sheetTopYMax = 720;

  test('从 mid 向下拖到 peek：三浮岛原地接管底部小点+小胶囊位置，底沿紧贴抽屉上沿上方 8pt 零分离', () => {
    for (const sheetY of [480, 540, 600, 660, 720, 780]) {
      const ind = computeTabIndicatorLayout(sheetY, sheetTopYMax, topInset);
      const dock = computeCobrowserDockLayout({
        sheetTopY: sheetY,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
        infoOpen: false,
        addressEditing: false,
      });

      expect(dock.visible).toBe(true);
      expect(dock.usesSheetSafeAnchor).toBe(true);
      expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
      expect(dock.anchorBottomY).toBe(ind.effectiveSheetY - COBROWSER_DOCK_SHEET_EDIT_GAP);
      expect(dock.barTopY).toBe(dock.anchorBottomY - COBROWSER_DOCK_DEFAULT_BAR_HEIGHT);
      expect(dock.ceilingY + dock.boxHeight).toBe(dock.anchorBottomY);
      expect(ind.effectiveSheetY - dock.anchorBottomY).toBe(COBROWSER_DOCK_SHEET_EDIT_GAP);
      expect(dock.opacity).toBe(1);
      expect(dock.cramped).toBe(false);
    }
  });

  test('全区间扫描（sheetY=80..780，含报错增高与编辑态）：绝不出现半截裁切（0 < boxHeight < barHeight）或顶栏侵入', () => {
    for (const barHeight of [44, 68]) {
      for (const addressEditing of [false, true]) {
        for (const infoOpen of [false, true]) {
          for (let sheetY = 80; sheetY <= 780; sheetY += 2) {
            const dock = computeCobrowserDockLayout({
              sheetTopY: sheetY,
              sheetTopYMax,
              topInset,
              hasSheetTopY: true,
              barHeight,
              infoOpen,
              addressEditing,
            });
            // 1) 永不侵入顶栏
            expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
            expect(dock.ceilingY).toBeGreaterThan(topInset);
            // 2) 严禁半截裁切：要么完整容纳 barHeight，要么整体隐藏归零
            if (dock.visible) {
              expect(dock.boxHeight).toBeGreaterThanOrEqual(barHeight);
              expect(dock.opacity).toBe(1);
              expect(dock.ceilingY + dock.boxHeight).toBeLessThanOrEqual(dock.anchorBottomY);
            } else {
              expect(dock.boxHeight).toBe(0);
              expect(dock.opacity).toBe(0);
              expect(dock.infoVisible).toBe(false);
              expect(dock.infoMaxHeight).toBe(0);
            }
            // 3) 信息面板可见时也必须完整落入安全盒且不挤压地址栏
            if (dock.infoVisible) {
              expect(dock.infoMaxHeight).toBeGreaterThanOrEqual(COBROWSER_DOCK_INFO_MIN_HEIGHT);
              expect(dock.infoMaxHeight + COBROWSER_DOCK_INFO_GAP + barHeight).toBeLessThanOrEqual(
                dock.boxHeight,
              );
            }
          }
        }
      }
    }
  });

  test('高档位展开菜单浮层：严格不侵入顶部栏，浮层自动按剩余空间限高并保持可滚动', () => {
    const dock = computeCobrowserDockLayout({
      sheetTopY: 290,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    // sheetY=290 -> anchorBottomY = 290 - 8 = 282, ceilingY = 102 -> boxHeight = 180
    // 剩余菜单槽高度 = 180 - 44 - 6 = 130pt
    expect(dock.visible).toBe(true);
    expect(dock.ceilingY).toBe(102);
    expect(dock.anchorBottomY).toBe(282);
    expect(dock.barTopY).toBe(238);
    expect(dock.boxHeight).toBe(180);
    expect(dock.infoVisible).toBe(true);
    expect(dock.infoMaxHeight).toBe(130);
    expect(dock.infoSlotHeight).toBe(130);
    expect(dock.infoMaxHeight + COBROWSER_DOCK_INFO_GAP + 44).toBeLessThanOrEqual(dock.boxHeight);
  });

  test('地址输入报错导致 barHeight 增高时：信息面板同步让位，底沿仍紧贴锚点且不侵入顶栏', () => {
    const dockNormal = computeCobrowserDockLayout({
      sheetTopY: 290,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    const dockWithError = computeCobrowserDockLayout({
      sheetTopY: 290,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 68,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dockNormal.infoMaxHeight - dockWithError.infoMaxHeight).toBe(24);
    expect(dockWithError.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
    expect(dockWithError.anchorBottomY).toBe(dockNormal.anchorBottomY);
  });

  test('高档位 + 软键盘压缩视口（sheetY=200）：菜单浮层空间不足时自动折叠避让，三浮岛完整无裁切', () => {
    // sheetY=200 -> anchorBottomY=192 -> boxHeight=90 -> 剩余 90-44-6 = 40 < 72 -> 菜单自动收起避让
    const dock = computeCobrowserDockLayout({
      sheetTopY: 200,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.visible).toBe(true);
    expect(dock.boxHeight).toBe(90);
    expect(dock.barTopY).toBe(148);
    expect(dock.infoVisible).toBe(false);
    expect(dock.infoMaxHeight).toBe(0);
    expect(dock.opacity).toBe(1);
  });

  test('窄视口/键盘压缩（sheetY=186）：单层原地展开模式下浏览态与编辑态均可在 76pt 安全盒内完整呈现，不侵入顶栏', () => {
    // 原地替换底部胶囊，不再双层叠罗汉：anchorBottomY = 186 - 8 = 178 -> 真实空间 178 - 102 = 76pt >= 44pt
    for (const addressEditing of [false, true]) {
      const dock = computeCobrowserDockLayout({
        sheetTopY: 186,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: 44,
        infoOpen: false,
        addressEditing,
      });
      expect(dock.visible).toBe(true);
      expect(dock.usesSheetSafeAnchor).toBe(true);
      expect(dock.anchorBottomY).toBe(186 - COBROWSER_DOCK_SHEET_EDIT_GAP);
      expect(dock.boxHeight).toBe(76);
      expect(dock.barTopY).toBe(134);
      expect(dock.opacity).toBe(1);
      expect(dock.ceilingY).toBe(102);
      expect(dock.cramped).toBe(false);
    }
  });

  test('超窄极端压缩（sheetY=140，连 sheet 顶沿到顶栏都不足 44pt）：绝不虚构空间、绝不半截裁切，浏览与编辑态均诚实整体隐藏', () => {
    // 140 - 8 - 102 = 30pt < 44pt
    for (const addressEditing of [false, true]) {
      const dock = computeCobrowserDockLayout({
        sheetTopY: 140,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        barHeight: 44,
        infoOpen: true,
        addressEditing,
      });
      expect(dock.visible).toBe(false);
      expect(dock.boxHeight).toBe(0);
      expect(dock.opacity).toBe(0);
      expect(dock.cramped).toBe(true);
      expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
    }

    const ind = computeTabIndicatorLayout(120, sheetTopYMax, topInset);
    expect(ind.pillTopY).toBe(topInset);
    expect(ind.pillBottomY).toBe(topInset + COBROWSER_TAB_PILL_HEIGHT);
  });

  test('空间充裕时信息面板上限封顶 220pt 且高于最小阈值', () => {
    const dock = computeCobrowserDockLayout({
      sheetTopY: 720,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.infoMaxHeight).toBe(COBROWSER_DOCK_INFO_MAX_HEIGHT);
    expect(dock.infoMaxHeight).toBeGreaterThan(COBROWSER_DOCK_INFO_MIN_HEIGHT);
  });

  test('顶部提示条无遮挡几何判定：被底部全宽标签触摸条或实色渐变覆盖时返回 unoccluded=false，安全空出后返回 true', () => {
    // 极窄 sheetY=140, topInset=96 -> bannerBottomY=140 > tabStripTopY=94 -> 被覆盖，绝不伪装可点
    const occluded = computeCobrowserBannerVisibility({
      sheetTopY: 140,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
    });
    expect(occluded.unoccluded).toBe(false);
    expect(occluded.bannerBottomY).toBe(topInset + COBROWSER_BANNER_CLEARANCE_HEIGHT);
    expect(occluded.tabStripTopY).toBe(94);

    // 精确临界点 sheetY = 96 + 46 + 44 = 186 -> bannerBottomY=140 === tabStripTopY=140 <= fadeSolidTopY=148
    const exactFit = computeCobrowserBannerVisibility({
      sheetTopY: 186,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
    });
    expect(exactFit.unoccluded).toBe(true);
    expect(exactFit.bannerBottomY).toBeLessThanOrEqual(exactFit.tabStripTopY);
    expect(exactFit.bannerBottomY).toBeLessThanOrEqual(exactFit.fadeSolidTopY);

    // 两行换行 banner (实测高度 60pt)：186 时仍会撞上 tabStripTopY(140) 判为遮挡，直到 202 才无遮挡
    expect(
      computeCobrowserBannerVisibility({
        sheetTopY: 186,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        bannerHeight: 60,
      }).unoccluded,
    ).toBe(false);
    expect(
      computeCobrowserBannerVisibility({
        sheetTopY: 202,
        sheetTopYMax,
        topInset,
        hasSheetTopY: true,
        bannerHeight: 60,
      }).unoccluded,
    ).toBe(true);
  });

  test('createSheetSnapInFlightGuard：同一过渡中连续点击幂等去重，完成/中断/超时后均可恢复', () => {
    jest.useFakeTimers();
    try {
      const guard = createSheetSnapInFlightGuard();
      const snap = jest.fn();

      // 连续点击 3 次仅执行 1 次
      expect(guard.tryStart(snap)).toBe(true);
      expect(guard.isInFlight()).toBe(true);
      expect(guard.tryStart(snap)).toBe(false);
      expect(guard.tryStart(snap)).toBe(false);
      expect(snap).toHaveBeenCalledTimes(1);

      // 过渡完成或被中断 settle() 后立刻恢复
      guard.settle();
      expect(guard.isInFlight()).toBe(false);
      expect(guard.tryStart(snap)).toBe(true);
      expect(snap).toHaveBeenCalledTimes(2);

      // 若原生未回调 onChange，兜底超时后自动恢复不锁死
      jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_IN_FLIGHT_TIMEOUT_MS + 10);
      expect(guard.isInFlight()).toBe(false);
      expect(guard.tryStart(snap)).toBe(true);
      expect(snap).toHaveBeenCalledTimes(3);

      guard.settle();
    } finally {
      jest.useRealTimers();
    }
  });

  test('computeCobrowserWebViewScrollBottomInset：统一预留 96pt 底部渐变余量，极窄平滑缩减，隐藏态归零', () => {
    expect(computeCobrowserWebViewScrollBottomInset(598)).toBe(COBROWSER_WORKSPACE_FADE_HEIGHT);
    expect(computeCobrowserWebViewScrollBottomInset(360)).toBe(COBROWSER_WORKSPACE_FADE_HEIGHT);
    expect(computeCobrowserWebViewScrollBottomInset(120)).toBe(COBROWSER_WORKSPACE_FADE_HEIGHT);
    expect(computeCobrowserWebViewScrollBottomInset(60)).toBe(
      60 - COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT,
    );
    expect(computeCobrowserWebViewScrollBottomInset(20)).toBe(0);
    expect(computeCobrowserWebViewScrollBottomInset(Number.NaN)).toBe(
      COBROWSER_WORKSPACE_FADE_HEIGHT,
    );
  });

  test('computeCobrowserWebViewViewportLayout：所有网页视口底沿统一实时对齐当前抽屉上沿，无页面类型猜测，极窄安全隐藏不虚构高度', () => {
    const peek = computeCobrowserWebViewViewportLayout({
      sheetTopY: 682,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 84,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 192,
    });
    expect(peek).toMatchObject({
      stageTopY: 84,
      effectiveSheetY: 682,
      viewportBottomY: 682,
      viewportHeight: 598,
      usesLiveHeight: true,
      visible: true,
      scrollBottomInset: 96,
    });

    const mid = computeCobrowserWebViewViewportLayout({
      sheetTopY: 444,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 84,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 430,
    });
    expect(mid).toMatchObject({
      effectiveSheetY: 444,
      viewportBottomY: 444,
      viewportHeight: 360,
      visible: true,
      scrollBottomInset: 96,
    });

    const withBanner = computeCobrowserWebViewViewportLayout({
      sheetTopY: 682,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 84,
      bannerVisible: true,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 192,
    });
    expect(withBanner.stageTopY).toBe(128);
    expect(withBanner.viewportHeight).toBe(554);
    expect(withBanner.viewportBottomY).toBe(682);

    // 极窄空间（rawHeight < 24）：整体隐藏且 height=0、scrollBottomInset=0，绝不虚构最小高度
    const ultraNarrow = computeCobrowserWebViewViewportLayout({
      sheetTopY: 104,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 84,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 770,
    });
    expect(ultraNarrow).toMatchObject({
      viewportHeight: 0,
      visible: false,
      scrollBottomInset: 0,
    });

    // 无 sheetTopY 独立渲染兜底（onLayout 前后）
    const standaloneBeforeLayout = computeCobrowserWebViewViewportLayout({
      sheetTopY: 0,
      sheetTopYMax: 0,
      hasSheetTopY: false,
      topInset: 84,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 0,
      fallbackSheetBottomInset: 192,
    });
    expect(standaloneBeforeLayout).toMatchObject({
      usesLiveHeight: false,
      fallbackBottomMargin: 192,
      visible: true,
      scrollBottomInset: 96,
    });

    const standaloneAfterLayout = computeCobrowserWebViewViewportLayout({
      sheetTopY: 0,
      sheetTopYMax: 0,
      hasSheetTopY: false,
      topInset: 84,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 192,
    });
    expect(standaloneAfterLayout).toMatchObject({
      usesLiveHeight: true,
      effectiveSheetY: 682,
      viewportBottomY: 682,
      viewportHeight: 598,
      visible: true,
      obscuredBottomInset: 0,
      scrollBottomInset: 96,
    });
  });

  test('computeCobrowserObscuredBottomInset 与 iOS 26+ 对偶视口布局：obscuredBottomInset === scrollBottomInset，兼顾非文档滚动页零多余滚动与文档页尾避让', () => {
    expect(computeCobrowserObscuredBottomInset(518, false)).toBe(0);
    expect(computeCobrowserObscuredBottomInset(518, true)).toBe(COBROWSER_OBSCURED_PILL_INSET);
    expect(computeCobrowserObscuredBottomInset(280, true)).toBe(COBROWSER_OBSCURED_PILL_INSET);
    expect(computeCobrowserObscuredBottomInset(60, true)).toBe(
      60 - COBROWSER_WEBVIEW_HIDE_BELOW_HEIGHT,
    );
    expect(computeCobrowserObscuredBottomInset(20, true)).toBe(0);
    expect(computeCobrowserObscuredBottomInset(Number.NaN, true)).toBe(
      COBROWSER_OBSCURED_PILL_INSET,
    );

    // 正常 peek / mid：WebView 整框仍延至抽屉上沿，同时 obscured === scrollBottomInset === 48
    const ios26Peek = computeCobrowserWebViewViewportLayout({
      sheetTopY: 644,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 112,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 230,
      usesNativeObscuredInsets: true,
    });
    expect(ios26Peek).toMatchObject({
      viewportBottomY: 644,
      viewportHeight: 532,
      visible: true,
      obscuredBottomInset: COBROWSER_OBSCURED_PILL_INSET,
      scrollBottomInset: COBROWSER_OBSCURED_PILL_INSET,
    });

    // 窄视口（60pt）：两者同步平滑缩至 36pt，仍严格满足 (H - O) + O === H（非文档滚动页零多余滚动）
    const ios26Narrow = computeCobrowserWebViewViewportLayout({
      sheetTopY: 172,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 112,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 702,
      usesNativeObscuredInsets: true,
    });
    expect(ios26Narrow).toMatchObject({
      viewportHeight: 60,
      visible: true,
      obscuredBottomInset: 36,
      scrollBottomInset: 36,
    });

    // 极窄隐藏态（< 24pt）：两者均归零
    const ios26Hidden = computeCobrowserWebViewViewportLayout({
      sheetTopY: 130,
      sheetTopYMax: 682,
      hasSheetTopY: true,
      topInset: 112,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 874,
      fallbackSheetBottomInset: 744,
      usesNativeObscuredInsets: true,
    });
    expect(ios26Hidden).toMatchObject({
      viewportHeight: 0,
      visible: false,
      obscuredBottomInset: 0,
      scrollBottomInset: 0,
    });

    // 独立兜底（未测量 hostHeight）：同样保持 48 / 48 对偶
    const ios26Standalone = computeCobrowserWebViewViewportLayout({
      sheetTopY: 0,
      sheetTopYMax: 0,
      hasSheetTopY: false,
      topInset: 112,
      bannerVisible: false,
      bannerHeight: 44,
      hostHeight: 0,
      fallbackSheetBottomInset: 230,
      usesNativeObscuredInsets: true,
    });
    expect(ios26Standalone).toMatchObject({
      usesLiveHeight: false,
      obscuredBottomInset: COBROWSER_OBSCURED_PILL_INSET,
      scrollBottomInset: COBROWSER_OBSCURED_PILL_INSET,
    });
  });

  test('resolveCobrowserNavControlMode：四态历史导航严格符合规则（无历史禁用/仅后退直达/仅前进直达/双历史先展胶囊再导航）', () => {
    // 1) 空历史：禁用态（即使 navExpanded 误传 true 也保持禁用）
    expect(resolveCobrowserNavControlMode(false, false, false)).toBe('disabled');
    expect(resolveCobrowserNavControlMode(false, false, true)).toBe('disabled');

    // 2) 仅后退无前进：直接触发后退，绝不展开空双箭头胶囊
    expect(resolveCobrowserNavControlMode(true, false, false)).toBe('direct_back');
    expect(resolveCobrowserNavControlMode(true, false, true)).toBe('direct_back');

    // 3) 仅前进无后退：直接显示并触发前进，让用户不迷路
    expect(resolveCobrowserNavControlMode(false, true, false)).toBe('direct_forward');
    expect(resolveCobrowserNavControlMode(false, true, true)).toBe('direct_forward');

    // 4) 同时具备后退与前进：首次点击先展开双箭头胶囊，再按具体箭头实际导航
    expect(resolveCobrowserNavControlMode(true, true, false)).toBe('expand_trigger');
    expect(resolveCobrowserNavControlMode(true, true, true)).toBe('dual_arrows');
  });
});
