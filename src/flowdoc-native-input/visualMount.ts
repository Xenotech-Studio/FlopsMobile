/**
 * visual WebView 的懒挂判定（纯函数，无 RN 依赖 → 可直接进单测）。
 *
 * ## 为什么必须懒挂
 * 文档正文是虚拟化的，但 FlatList 的 `windowSize={9}` 意思是**挂载约 9 个视口高度**的内容，
 * 不是"只挂屏幕上这一屏"。图密集的文档里，光靠 FlatList 就可能同时挂十几个 WebView，
 * 而每个 WKWebView 在 iOS 上都是独立的 WebContent 进程。仓里对同类问题已有先例：
 * screens/chat/WorkspaceBody.tsx 的分页只挂「当前页 ± 1」，注释写明「一次最多三个
 * DocBodyView（WebView / 富文本重物）」。
 *
 * 所以在 FlatList 的窗口之内再收一层：只挂**真正进了视口（±MARGIN 个顶层块）**的，
 * 且总数封顶 MAX_MOUNTED。出窗口即卸载，进程随之回收。
 *
 * ## 阈值依据
 * - MAX_MOUNTED = 6：手机竖屏一屏最多同时看到 2–3 张满宽示意图，±1 个顶层块的预挂余量
 *   再给一倍头寸 → 6 够用且有余。它比 WorkspaceBody 的 3 宽松，因为这里每个 WebView
 *   是「零 JS、零网络、静态 SVG」，远轻于那边的整篇文档 / splatv WebGL viewer。
 * - MOUNT_MARGIN = 1：顶层块是段落粒度（一个标题/一段话各算一个 index），±1 足够在
 *   图滑进屏幕前一拍挂上；放大只会白挂更多进程，换不来可感知的提前量。
 * 两个值都在这里集中定义，调优只改这里。
 */
import type { FlowDocBlock, FlowDocDocument } from './FlowDocBlocks';

/** 同时挂载的 visual WebView 上限（依据见模块注释） */
export const VISUAL_MAX_MOUNTED = 6;

/** 可视区向外扩展的顶层 block 数（依据见模块注释） */
export const VISUAL_MOUNT_MARGIN = 1;

/** FlatList 报上来的可视顶层 index 区间（闭区间） */
export type VisibleRange = { first: number; last: number };

/** 递归数一个顶层 block 里有多少个 visual（quote / textblock / 表格单元格里都可能嵌）。 */
export function countVisualsDeep(block: unknown): number {
  if (!block || typeof block !== 'object') return 0;
  const node = block as FlowDocBlock & { children?: unknown };
  let n = node.type === 'visual' ? 1 : 0;
  if (Array.isArray(node.children)) {
    for (const c of node.children) n += countVisualsDeep(c);
  }
  return n;
}

/**
 * 算出「哪些顶层 index 上的 visual 可以挂 WebView」。
 *
 * @param doc    当前文档（顶层 block 数组）
 * @param range  FlatList 的可视 index 区间；null = 还没收到首次 viewability 回调
 *
 * range 为 null 时（刚打开文档的第一帧）取**文档顺序最前的** MAX_MOUNTED 个 visual：
 * 此刻用户必然在文档顶部，最前面几张就是最可能在屏幕上的。等首个回调到了再收窄。
 * 这样打开文档不会先闪一片占位。
 *
 * 封顶是按**真实 visual 个数**算的，不是按 index 个数 —— 一个 quote 里塞 10 张图
 * 只占 1 个 index，按 index 封顶就等于没封。
 */
export function computeVisualMountSet(
  doc: FlowDocDocument | readonly unknown[] | null | undefined,
  range: VisibleRange | null,
  opts?: { max?: number; margin?: number },
): Set<number> {
  const max = opts?.max ?? VISUAL_MAX_MOUNTED;
  const margin = opts?.margin ?? VISUAL_MOUNT_MARGIN;
  const out = new Set<number>();
  if (!Array.isArray(doc) || doc.length === 0 || max <= 0) return out;

  // 顶层 index → 该 index 下的 visual 个数（只保留 >0 的）
  const counts: { index: number; n: number }[] = [];
  for (let i = 0; i < doc.length; i++) {
    const n = countVisualsDeep(doc[i]);
    if (n > 0) counts.push({ index: i, n });
  }
  if (counts.length === 0) return out;

  let candidates: { index: number; n: number }[];
  if (!range) {
    candidates = counts; // 文档顺序，下面按 budget 从前往后取
  } else {
    const lo = range.first - margin;
    const hi = range.last + margin;
    const center = (range.first + range.last) / 2;
    candidates = counts
      .filter((c) => c.index >= lo && c.index <= hi)
      // 离视口中心近的优先：budget 不够时先保住用户正在看的那几张
      .sort((a, b) => Math.abs(a.index - center) - Math.abs(b.index - center) || a.index - b.index);
  }

  let budget = max;
  for (const c of candidates) {
    if (c.n > budget) continue; // 放不下整块就跳过（块内多张图要么全挂要么全不挂）
    out.add(c.index);
    budget -= c.n;
    if (budget <= 0) break;
  }
  return out;
}
