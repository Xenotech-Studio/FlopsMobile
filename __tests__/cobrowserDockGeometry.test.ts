import {
  COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
  COBROWSER_DOCK_INFO_GAP,
  COBROWSER_DOCK_INFO_MAX_HEIGHT,
  COBROWSER_DOCK_INFO_MIN_HEIGHT,
  COBROWSER_DOCK_PILL_GAP,
  COBROWSER_DOCK_SHEET_EDIT_GAP,
  COBROWSER_DOCK_TOP_MARGIN,
  COBROWSER_TAB_PILL_HEIGHT,
  computeCobrowserDockLayout,
  computeTabIndicatorLayout,
} from '../src/utils/cobrowserDockGeometry';

describe('cobrowserDockGeometry (同源 Reanimated 定位、防半截裁切与顶栏/胶囊约束)', () => {
  const topInset = 96;
  const sheetTopYMax = 720;

  test('从 mid 向下拖到 peek：网址栏底沿与底部标签胶囊上沿全程零分离（恒差 8pt）', () => {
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
      expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
      expect(dock.anchorBottomY).toBe(ind.pillTopY - COBROWSER_DOCK_PILL_GAP);
      expect(dock.ceilingY + dock.boxHeight).toBe(dock.anchorBottomY);
      expect(ind.pillTopY - dock.anchorBottomY).toBe(COBROWSER_DOCK_PILL_GAP);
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

  test('高档位展开信息面板：严格不侵入顶部栏，信息面板自动按剩余空间限高并保持可滚动', () => {
    const dock = computeCobrowserDockLayout({
      sheetTopY: 290,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.visible).toBe(true);
    expect(dock.ceilingY).toBe(102);
    expect(dock.anchorBottomY).toBe(244);
    expect(dock.boxHeight).toBe(142);
    expect(dock.infoVisible).toBe(true);
    expect(dock.infoMaxHeight).toBe(92);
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

  test('高档位 + 软键盘压缩视口（sheetY=210）：信息面板折叠避让，地址栏完整无裁切', () => {
    const dock = computeCobrowserDockLayout({
      sheetTopY: 210,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.visible).toBe(true);
    expect(dock.boxHeight).toBe(62);
    expect(dock.infoVisible).toBe(false);
    expect(dock.infoMaxHeight).toBe(0);
    expect(dock.opacity).toBe(1);
  });

  test('窄视口/键盘压缩（sheetY=186）：浏览态防半截整体隐藏；编辑聚焦态让开底部胶囊并安全完整呈现，不侵入顶栏', () => {
    // sheetY=186 -> pillTopY=148 -> 胶囊上方仅 148-8-102 = 38pt (< 44pt)
    const dockBrowsing = computeCobrowserDockLayout({
      sheetTopY: 186,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: false,
    });
    expect(dockBrowsing.visible).toBe(false);
    expect(dockBrowsing.boxHeight).toBe(0);
    expect(dockBrowsing.opacity).toBe(0);
    expect(dockBrowsing.cramped).toBe(true);

    // 编辑聚焦态：底部标签行让位，anchorBottomY = 186 - 8 = 178 -> 真实空间 178 - 102 = 76pt >= 44pt
    const dockEditing = computeCobrowserDockLayout({
      sheetTopY: 186,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: true,
    });
    expect(dockEditing.visible).toBe(true);
    expect(dockEditing.usesSheetSafeAnchor).toBe(true);
    expect(dockEditing.anchorBottomY).toBe(186 - COBROWSER_DOCK_SHEET_EDIT_GAP);
    expect(dockEditing.boxHeight).toBe(76);
    expect(dockEditing.opacity).toBe(1);
    expect(dockEditing.ceilingY).toBe(102);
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
});
