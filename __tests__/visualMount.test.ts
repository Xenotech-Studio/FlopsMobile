/**
 * visual WebView 的懒挂判定。
 *
 * 要钉住的是两件会直接伤到用户的事：
 *   · 并发上限必须按**真实 visual 个数**封顶，不是按顶层 index 个数——一个 quote 里塞 10 张图
 *     只占 1 个 index，按 index 封顶等于没封，几十个 WKWebView 进程就这么来的。
 *   · 视口外必须判成不挂（出视口即卸载），否则 FlatList 的 windowSize=9 会让约 9 个视口高度
 *     的图全部挂着。
 */
import {
  VISUAL_MAX_MOUNTED,
  computeVisualMountSet,
  countVisualsDeep,
} from '../src/flowdoc-native-input/visualMount';

const visual = (code = '<svg viewBox="0 0 2 1"/>') => ({
  type: 'visual' as const,
  mode: 'svg',
  code,
  children: [{ text: '' as const }],
});
const para = (text = 'x') => ({ type: 'paragraph' as const, children: [{ text }] });

/** 造一篇文档：传 'v' 出图块，'p' 出段落 */
const doc = (shape: string) =>
  shape.split('').map((c) => (c === 'v' ? visual() : para())) as never;

describe('countVisualsDeep', () => {
  it('顶层、嵌套、表格单元格里的都数到', () => {
    expect(countVisualsDeep(visual())).toBe(1);
    expect(countVisualsDeep(para())).toBe(0);
    expect(countVisualsDeep({ type: 'quote', children: [para(), visual(), visual()] })).toBe(2);
    expect(
      countVisualsDeep({
        type: 'table',
        children: [{ type: 'tableRow', children: [{ type: 'tableCell', children: [visual()] }] }],
      }),
    ).toBe(1);
  });

  it('非对象 / 空输入不炸', () => {
    expect(countVisualsDeep(null)).toBe(0);
    expect(countVisualsDeep(undefined)).toBe(0);
    expect(countVisualsDeep('visual')).toBe(0);
  });
});

describe('computeVisualMountSet', () => {
  it('还没收到 viewability 回调时，挂文档顺序最前的 N 个（打开文档不先闪占位）', () => {
    const d = doc('vvvvvvvvvv'); // 10 张
    const set = computeVisualMountSet(d, null);
    expect(set.size).toBe(VISUAL_MAX_MOUNTED);
    expect([...set].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('只挂可视区 ±margin 内的，视口外的判成不挂', () => {
    const d = doc('vvvvvvvvvv');
    const set = computeVisualMountSet(d, { first: 4, last: 5 }, { max: 10, margin: 1 });
    expect([...set].sort((a, b) => a - b)).toEqual([3, 4, 5, 6]);
    expect(set.has(0)).toBe(false);
    expect(set.has(9)).toBe(false);
  });

  it('超出上限时优先保住离视口中心近的', () => {
    const d = doc('vvvvvvvvvvv');
    const set = computeVisualMountSet(d, { first: 4, last: 6 }, { max: 2, margin: 2 });
    expect(set.size).toBe(2);
    // 中心是 5，最近的两个是 5 和 4（距离相同取小 index）
    expect(set.has(5)).toBe(true);
    expect(set.has(4)).toBe(true);
  });

  it('上限按真实 visual 个数算 —— 一个 index 里 10 张图不会偷偷放行', () => {
    const fat = { type: 'quote', children: Array.from({ length: 10 }, () => visual()) };
    const d = [fat, visual(), visual()] as never;
    const set = computeVisualMountSet(d, { first: 0, last: 2 }, { max: 6, margin: 0 });
    // 那个 quote 一块就要 10 个名额 > 6，整块跳过；剩下两张单图放行
    expect(set.has(0)).toBe(false);
    expect([...set].sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('没有 visual 的文档返回空集（不白跑、不白挂）', () => {
    expect(computeVisualMountSet(doc('ppppp'), { first: 0, last: 4 }).size).toBe(0);
  });

  it('段落夹着图时，只把图所在的 index 放进集合', () => {
    const d = doc('pvppvp');
    const set = computeVisualMountSet(d, { first: 0, last: 5 }, { max: 6, margin: 0 });
    expect([...set].sort((a, b) => a - b)).toEqual([1, 4]);
  });

  it('空文档 / 坏输入 / max<=0 都安全返回空集', () => {
    expect(computeVisualMountSet([], null).size).toBe(0);
    expect(computeVisualMountSet(null, null).size).toBe(0);
    expect(computeVisualMountSet(undefined, null).size).toBe(0);
    expect(computeVisualMountSet(doc('vvv'), null, { max: 0 }).size).toBe(0);
  });

  it('默认上限是个小常数（防止哪天被改大而没人注意）', () => {
    expect(VISUAL_MAX_MOUNTED).toBeLessThanOrEqual(8);
    expect(VISUAL_MAX_MOUNTED).toBeGreaterThan(0);
  });
});
