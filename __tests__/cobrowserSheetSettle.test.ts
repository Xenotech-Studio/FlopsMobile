import {
  COBROWSER_SHEET_REST_CONFIRM_MS,
  COBROWSER_SHEET_SNAP_FALLBACK_MS,
  computeExpectedSheetVisualTopY,
  createCobrowserSheetSettleController,
} from '../src/utils/cobrowserSheetSettle';

describe('cobrowserSheetSettle: 抽屉停稳视口同步状态机', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('computeExpectedSheetVisualTopY：竖屏三档、键盘钳制顶栏与横屏分栏精确对齐', () => {
    const snapHeights = [210, 440, 740];
    // 竖屏无键盘：peek(664), mid(434), max(134)
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: false,
        collabHostHeight: 874,
        headerHeight: 96,
        bottomInset: 34,
        snapHeights,
        detentIndex: 0,
        kbAnimHeight: 0,
      }),
    ).toBe(664);
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: false,
        collabHostHeight: 874,
        headerHeight: 96,
        bottomInset: 34,
        snapHeights,
        detentIndex: 1,
        kbAnimHeight: 0,
      }),
    ).toBe(434);

    // 竖屏 + 键盘 300pt：peek 下移 300pt -> 364；max 134 上移钳制在 headerHeight=96
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: false,
        collabHostHeight: 874,
        headerHeight: 96,
        bottomInset: 34,
        snapHeights,
        detentIndex: 0,
        kbAnimHeight: -300,
      }),
    ).toBe(364);
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: false,
        collabHostHeight: 874,
        headerHeight: 96,
        bottomInset: 34,
        snapHeights,
        detentIndex: 2,
        kbAnimHeight: -300,
      }),
    ).toBe(96);

    // 横屏分栏：使用 collabHostHeight + kbAnimHeight - bottomInset
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: true,
        collabHostHeight: 760,
        headerHeight: 96,
        bottomInset: 20,
        snapHeights,
        detentIndex: 2,
        kbAnimHeight: -240,
      }),
    ).toBe(500);

    // 尚未测量容器高度时返回 undefined
    expect(
      computeExpectedSheetVisualTopY({
        collabSideBySide: false,
        collabHostHeight: 0,
        headerHeight: 96,
        bottomInset: 34,
        snapHeights,
        detentIndex: 1,
        kbAnimHeight: 0,
      }),
    ).toBeUndefined();
  });

  test('常规拖拽换档（mid → peek）：拖拽与弹簧吸附全程 0 次提交，onChange 落位停稳后精确提交 1 次', () => {
    let liveY = 444;
    const commits: Array<number | undefined> = [];
    const restWatchChanges: boolean[] = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      onRestWatchChange: (w) => restWatchChanges.push(w),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(444, { force: true });
    expect(commits).toEqual([444]);
    commits.length = 0;

    // 1) 手指按下并连续拖拽多帧
    ctrl.onDragStart();
    for (const y of [470, 510, 560, 610, 650]) {
      liveY = y;
      ctrl.onLivePositionSample(y);
    }
    expect(commits).toEqual([]);

    // 2) 松手，gorhom 触发 onAnimate(1 -> 0) 并播放弹簧吸附动画
    ctrl.onAnimateStart(1, 0);
    ctrl.onDragEnd(650);
    for (const y of [662, 672, 679, 681.5]) {
      liveY = y;
      ctrl.onLivePositionSample(y);
    }
    jest.advanceTimersByTime(300);
    expect(commits).toEqual([]);

    // 3) 弹簧完成触发 onChange(0)：一次性提交最终精确位置
    liveY = 682;
    ctrl.onChangeSettled(0, 682);
    expect(commits).toEqual([682]);
    expect(ctrl.getState()).toMatchObject({ phase: 'idle', settledTopY: 682 });
    expect(restWatchChanges).toEqual([]);

    ctrl.dispose();
  });

  test('取消拖拽回弹回原档（无 onAnimate / 无 onChange）：回弹过程与停稳后均为 0 次调整', () => {
    let liveY = 444;
    const commits: Array<number | undefined> = [];
    const restWatchChanges: boolean[] = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      onRestWatchChange: (w) => restWatchChanges.push(w),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(444, { force: true });
    commits.length = 0;

    ctrl.onDragStart();
    liveY = 390;
    ctrl.onDragEnd(390);
    expect(restWatchChanges).toEqual([true]);

    // 回弹回 444 期间每 40ms 移动一次：计时器持续延后，绝不中途提交 415/435
    for (const y of [415, 435, 444]) {
      jest.advanceTimersByTime(40);
      liveY = y;
      ctrl.onLivePositionSample(y);
      expect(commits).toEqual([]);
    }

    // 停稳 140ms 后确认静止：目标 444 === 原值 444 -> 0 次提交！
    jest.advanceTimersByTime(COBROWSER_SHEET_REST_CONFIRM_MS + 10);
    expect(commits).toEqual([]);
    expect(restWatchChanges).toEqual([true, false]);
    expect(ctrl.getState()).toMatchObject({ phase: 'idle', settledTopY: 444 });

    ctrl.dispose();
  });

  test('拖拽停死在另一档位精确像素（gorhom 跳过 animateToPosition）：静止确认后提交 1 次到准确位置', () => {
    let liveY = 444;
    const commits: Array<number | undefined> = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(444, { force: true });
    commits.length = 0;

    ctrl.onDragStart();
    liveY = 682;
    ctrl.onDragEnd(682);
    expect(commits).toEqual([]);

    jest.advanceTimersByTime(COBROWSER_SHEET_REST_CONFIRM_MS + 10);
    expect(commits).toEqual([682]);
    expect(ctrl.getState()).toMatchObject({ phase: 'idle', settledTopY: 682 });

    ctrl.dispose();
  });

  test('连续拖拽 / 吸附中途打断（peek → 朝 mid 松手 → 半途抓起拖到 max）：不应用中间位置，最终仅 1 次提交', () => {
    let liveY = 682;
    const commits: Array<number | undefined> = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(682, { force: true });
    commits.length = 0;

    // 第一次拖拽释放朝 mid 吸附
    ctrl.onDragStart();
    liveY = 580;
    ctrl.onAnimateStart(0, 1);
    ctrl.onDragEnd(580);
    jest.advanceTimersByTime(100);
    expect(commits).toEqual([]);

    // 吸附尚未落定，用户中途再次抓起把手！
    liveY = 520;
    ctrl.onDragStart();
    // 即使上一次动画有晚到 onChange，也必须被 dragging 态拒绝
    ctrl.onChangeSettled(1, 444);
    expect(commits).toEqual([]);

    // 拖至 max 并松手落位
    liveY = 180;
    ctrl.onAnimateStart(0, 2);
    ctrl.onDragEnd(180);
    jest.advanceTimersByTime(250);
    expect(commits).toEqual([]);

    liveY = 140;
    ctrl.onChangeSettled(2, 140);
    expect(commits).toEqual([140]);
    expect(ctrl.getState().settledTopY).toBe(140);

    // 推进很久也不再有过期兜底定时器触发
    jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_FALLBACK_MS * 2);
    expect(commits).toEqual([140]);

    ctrl.dispose();
  });

  test('程序化档位变化与软键盘并发动画：两者重叠时合并为终态 1 次提交（双向完成顺序均成立）', () => {
    // 顺序 A：程序化 snap 先结束，键盘动画后结束
    {
      let liveY = 444;
      const commits: Array<number | undefined> = [];
      const ctrl = createCobrowserSheetSettleController({
        onCommit: (v) => commits.push(v),
        readLiveVisualTopY: () => liveY,
      });
      ctrl.syncInitialOrLayout(444, { force: true });
      commits.length = 0;

      ctrl.onAnimateStart(1, 0);
      ctrl.onKeyboardMotion(true);
      liveY = 500;
      ctrl.onChangeSettled(0, 500);
      expect(commits).toEqual([]); // 键盘仍在动画中，继续冻结

      liveY = 382;
      ctrl.onKeyboardMotion(false, 382);
      expect(commits).toEqual([382]); // 合并为终态 1 次提交
      ctrl.dispose();
    }

    // 顺序 B：键盘动画先结束，程序化 snap 后结束
    {
      let liveY = 444;
      const commits: Array<number | undefined> = [];
      const ctrl = createCobrowserSheetSettleController({
        onCommit: (v) => commits.push(v),
        readLiveVisualTopY: () => liveY,
      });
      ctrl.syncInitialOrLayout(444, { force: true });
      commits.length = 0;

      ctrl.onAnimateStart(1, 0);
      ctrl.onKeyboardMotion(true);
      liveY = 410;
      ctrl.onKeyboardMotion(false, 410);
      expect(commits).toEqual([]); // sheet 仍在吸附中，继续冻结

      liveY = 382;
      ctrl.onChangeSettled(0, 382);
      expect(commits).toEqual([382]); // 合并为终态 1 次提交
      ctrl.dispose();
    }
  });

  test('横竖屏旋转（force）、过顶关闭溶解、切会话重置与卸载：过期回调与定时器绝不污染', () => {
    let liveY = 444;
    const commits: Array<number | undefined> = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(444, { force: true });
    commits.length = 0;

    // 拖拽途中发生横竖屏旋转：force=true 立即切换至新方向几何并作废旧拖拽
    ctrl.onDragStart();
    liveY = 740;
    ctrl.syncInitialOrLayout(740, { force: true });
    expect(commits).toEqual([740]);
    expect(ctrl.getState().phase).toBe('idle');

    // 过顶溶解关闭协同：期间与晚到 onAnimate/onChange 均 0 次提交
    commits.length = 0;
    ctrl.onDragStart();
    ctrl.onDragDismissCommit();
    ctrl.onAnimateStart(2, 1);
    ctrl.onChangeSettled(1, 444);
    jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_FALLBACK_MS * 2);
    expect(commits).toEqual([]);

    // 切换会话 onReset：立刻清除在途状态并重置到新会话停稳位置
    ctrl.onReset(520);
    expect(commits).toEqual([520]);

    // 在途定时器遇到 unmount dispose：彻底作废不触发提交
    commits.length = 0;
    ctrl.onDragStart();
    liveY = 660;
    ctrl.onDragEnd(660);
    ctrl.dispose();
    jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_FALLBACK_MS * 2);
    ctrl.onChangeSettled(0, 660);
    ctrl.onKeyboardMotion(false, 300);
    expect(commits).toEqual([]);
  });

  test('onChange 异常丢失时的安全兜底：900ms 后以最新实时位置收口 1 次，且不干扰正常新拖拽', () => {
    let liveY = 444;
    const commits: Array<number | undefined> = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(444, { force: true });
    commits.length = 0;

    ctrl.onAnimateStart(1, 0);
    liveY = 682;
    jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_FALLBACK_MS - 10);
    expect(commits).toEqual([]);

    jest.advanceTimersByTime(20);
    expect(commits).toEqual([682]);
    expect(ctrl.getState().phase).toBe('idle');

    ctrl.dispose();
  });

  test('Gorhom finalize 取消手势不回档（644 → 停在 530）：仅 1 次提交 530，后续非强制旧档同步绝不跳回 644，键盘仍基于实际 530 保持一致', () => {
    let liveY = 644;
    const commits: Array<number | undefined> = [];
    const ctrl = createCobrowserSheetSettleController({
      onCommit: (v) => commits.push(v),
      readLiveVisualTopY: () => liveY,
    });

    ctrl.syncInitialOrLayout(644, { force: true });
    expect(commits).toEqual([644]);
    commits.length = 0;

    // 1) 从 644 拖至 530 后手势被系统取消（仅触发 handleOnFinalize -> onDragEnd(530)，无 onAnimate/onChange）
    ctrl.onDragStart();
    liveY = 530;
    ctrl.onDragEnd(530);
    expect(commits).toEqual([]);

    // 静止 140ms 确认停稳在 530：精确 1 次提交 530
    jest.advanceTimersByTime(COBROWSER_SHEET_REST_CONFIRM_MS + 10);
    expect(commits).toEqual([530]);
    expect(ctrl.getState()).toMatchObject({ phase: 'idle', settledTopY: 530 });

    // 2) 后续非强制布局同步（例如 collabOpenIndex / 渲染 effect 传入旧档位 644）：绝不覆盖实际停稳位置 530！
    ctrl.syncInitialOrLayout(644, { force: false });
    ctrl.syncInitialOrLayout(644);
    expect(commits).toEqual([530]);
    expect(ctrl.getState().settledTopY).toBe(530);

    // 3) 停在 530 期间键盘弹出（-200 -> 330）与收起（0 -> 530）：始终基于实际位置 530 同步，绝不跳回 644
    ctrl.onKeyboardMotion(true);
    liveY = 330;
    ctrl.onKeyboardMotion(false, 330);
    expect(commits).toEqual([530, 330]);

    ctrl.onKeyboardMotion(true);
    liveY = 530;
    ctrl.onKeyboardMotion(false, 530);
    expect(commits).toEqual([530, 330, 530]);

    // 4) 若在 finalize 后的 140ms 确认窗内用户再次抓起拖拽到 444：530 绝不被提前提交，最终仅提交 444 一次
    commits.length = 0;
    ctrl.onDragStart();
    liveY = 490;
    ctrl.onDragEnd(490);
    jest.advanceTimersByTime(60);
    expect(commits).toEqual([]);

    ctrl.onDragStart();
    liveY = 444;
    ctrl.onAnimateStart(0, 1);
    ctrl.onDragEnd(444);
    ctrl.onChangeSettled(1, 444);
    jest.advanceTimersByTime(COBROWSER_SHEET_SNAP_FALLBACK_MS * 2);
    expect(commits).toEqual([444]);

    ctrl.dispose();
  });
});
