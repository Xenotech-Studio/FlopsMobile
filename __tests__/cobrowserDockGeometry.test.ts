import {
  COBROWSER_DOCK_DEFAULT_BAR_HEIGHT,
  COBROWSER_DOCK_INFO_GAP,
  COBROWSER_DOCK_INFO_MAX_HEIGHT,
  COBROWSER_DOCK_INFO_MIN_HEIGHT,
  COBROWSER_DOCK_PILL_GAP,
  COBROWSER_DOCK_TOP_MARGIN,
  COBROWSER_TAB_PILL_HEIGHT,
  computeCobrowserDockLayout,
  computeTabIndicatorLayout,
} from '../src/utils/cobrowserDockGeometry';

describe('cobrowserDockGeometry (同源 Reanimated 定位与顶栏/胶囊约束)', () => {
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

      // 浮层安全盒顶沿恒低于顶栏，底沿精确贴住 pillTopY - 8
      expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
      expect(dock.anchorBottomY).toBe(ind.pillTopY - COBROWSER_DOCK_PILL_GAP);
      expect(dock.ceilingY + dock.boxHeight).toBe(dock.anchorBottomY);
      expect(ind.pillTopY - dock.anchorBottomY).toBe(COBROWSER_DOCK_PILL_GAP);
      expect(dock.opacity).toBe(1);
      expect(dock.cramped).toBe(false);
    }
  });

  test('高档位展开信息面板：严格不侵入顶部栏，信息面板自动按剩余空间限高并保持可滚动', () => {
    // sheetY = 290 -> pillTopY = 252 -> anchorBottomY = 244 -> ceilingY = 102 -> boxHeight = 142
    // 可分给信息面板高度 = 142 - 44 - 6 = 92（>= 56 且 < 220）
    const dock = computeCobrowserDockLayout({
      sheetTopY: 290,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.ceilingY).toBe(102);
    expect(dock.ceilingY).toBeGreaterThan(topInset);
    expect(dock.anchorBottomY).toBe(244);
    expect(dock.boxHeight).toBe(142);
    expect(dock.infoVisible).toBe(true);
    expect(dock.infoMaxHeight).toBe(92);
    // 信息面板 + 间距 + 地址栏 === boxHeight，绝对不越过 ceilingY
    expect(dock.infoMaxHeight + COBROWSER_DOCK_INFO_GAP + 44).toBeLessThanOrEqual(dock.boxHeight);
  });

  test('地址输入报错导致 barHeight 增高时：信息面板同步让位，底沿仍紧贴胶囊且不侵入顶栏', () => {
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
      addressEditing: true,
    });
    expect(dockNormal.infoMaxHeight - dockWithError.infoMaxHeight).toBe(24);
    expect(dockWithError.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
    expect(dockWithError.anchorBottomY).toBe(dockNormal.anchorBottomY);
  });

  test('高档位 + 软键盘压缩视口：信息面板低于最小可读高度时自动折叠避让，优先保住网址栏', () => {
    // sheetY = 210 -> pillTopY = 172 -> anchorBottomY = 164 -> boxHeight = 62
    // rawInfoSpace = 62 - 44 - 6 = 12 < 56 -> 信息面板折叠为 0，地址栏仍完整可见（62 >= 44）
    const dock = computeCobrowserDockLayout({
      sheetTopY: 210,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.boxHeight).toBe(62);
    expect(dock.infoVisible).toBe(false);
    expect(dock.infoMaxHeight).toBe(0);
    expect(dock.cramped).toBe(false);
    expect(dock.opacity).toBe(1);
    expect(dock.ceilingY).toBeGreaterThan(topInset);
  });

  test('极端压缩（sheet 顶到顶栏附近）：浮层归零淡出，绝不侵入顶栏或压盖胶囊', () => {
    const ind = computeTabIndicatorLayout(120, sheetTopYMax, topInset);
    expect(ind.pillTopY).toBe(topInset);
    expect(ind.pillBottomY).toBe(topInset + COBROWSER_TAB_PILL_HEIGHT);

    const dock = computeCobrowserDockLayout({
      sheetTopY: 120,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: true,
      addressEditing: false,
    });
    expect(dock.ceilingY).toBe(topInset + COBROWSER_DOCK_TOP_MARGIN);
    expect(dock.boxHeight).toBe(0);
    expect(dock.infoVisible).toBe(false);
    expect(dock.opacity).toBe(0);
    expect(dock.cramped).toBe(true);
  });

  test('编辑中在狭窄空间（32..44pt）保持清晰可见且仍严守顶栏下边界', () => {
    // sheetY = 186 -> pillTopY = 148 -> anchorBottomY = 140 -> boxHeight = 38 (32 <= 38 < 44)
    const dockEditing = computeCobrowserDockLayout({
      sheetTopY: 186,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: true,
    });
    expect(dockEditing.boxHeight).toBe(38);
    expect(dockEditing.ceilingY).toBe(102);
    expect(dockEditing.opacity).toBe(1);

    const dockIdle = computeCobrowserDockLayout({
      sheetTopY: 186,
      sheetTopYMax,
      topInset,
      hasSheetTopY: true,
      barHeight: 44,
      infoOpen: false,
      addressEditing: false,
    });
    expect(dockIdle.opacity).toBeLessThan(1);
    expect(dockIdle.opacity).toBeGreaterThan(0);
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
