/**
 * FlowBase 顶部页签（表 / 仪表盘 / 小应用）的选中项**按 Base** 记忆。
 *
 * 为什么要存：FlowBase 在协同工作区里是走马灯的一页，翻走一页就被卸载（挂载窗口只有 ±1），
 * 纯内存 state 一离开就丢，回来永远落回第一张表。**按 baseId 分桶**，不同 Base 各记各的。
 *
 * 值 = `${kind}:${id}`，也就是 FlowBaseScreen 里的 entryKey —— 存**稳定身份**而不是页签下标：
 * 表/仪表盘/应用的混排顺序来自 base.config.entry_order，桌面端随时能改序、加删条目，下标存了
 * 就漂。身份存下来即使那条被删掉也只是读不中，activePage 本来就会兜底到第一项。
 *
 * 存储形态照抄 utils/flowViewportStore（它又照抄 utils/collabSheetPrefs）：单 key 装一张 map、
 * 模块 import 预热、渲染期同步读、防抖写盘。**纯本地视图状态**，不回写服务端 layout 偏好。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const STORE_KEY = '@FlopsMobile/flowBasePage.v1';

/** 最多记多少个 Base。超了按写入时间淘汰最旧的 —— 丢了最多是下次回去停在第一张表。 */
const MAX_ENTRIES = 120;

/** 落盘防抖：切页签就是一次点击，不密集，给一点窗口合并连点。 */
const PERSIST_DEBOUNCE_MS = 400;

export type FlowBasePagePref = {
  /** 选中页的 entryKey：`${kind}:${id}` */
  key: string;
  /** 写入时间，仅用于淘汰 */
  at: number;
};

type StoreFile = { v: 1; items: Record<string, FlowBasePagePref> };

let memo: StoreFile = { v: 1, items: {} };
let ready = false;

function parse(raw: string | null): StoreFile {
  if (!raw) return { v: 1, items: {} };
  try {
    const obj = JSON.parse(raw) as StoreFile;
    if (!obj || obj.v !== 1 || !obj.items || typeof obj.items !== 'object') {
      return { v: 1, items: {} };
    }
    const items: Record<string, FlowBasePagePref> = {};
    for (const [id, p] of Object.entries(obj.items)) {
      if (!p || typeof p !== 'object') continue;
      if (typeof p.key !== 'string' || !p.key) continue;
      items[id] = { key: p.key, at: typeof p.at === 'number' ? p.at : 0 };
    }
    return { v: 1, items };
  } catch {
    return { v: 1, items: {} };
  }
}

/** 预热：模块 import 时就发起，别挪进组件/effect（那就赶不上首次同步读了）。 */
const warmup: Promise<void> = (async () => {
  try {
    memo = parse(await AsyncStorage.getItem(STORE_KEY));
  } catch {
    memo = { v: 1, items: {} };
  }
  ready = true;
})();

/** 预热读完了没。没完时同步读一律返回 null，调用方应改走 ensureFlowBasePagePrefs()。 */
export function flowBasePagePrefsReady(): boolean {
  return ready;
}

/** 异步兜底：等预热读完（同步路径没赶上时用）。 */
export async function ensureFlowBasePagePrefs(): Promise<void> {
  try {
    await warmup;
  } catch {
    /* ignore */
  }
}

/** 同步读某个 Base 上次选中的页签 key；没有记录 / 还没预热完则 null。 */
export function readFlowBasePage(baseId: string): string | null {
  if (!ready || !baseId) return null;
  return memo.items[baseId]?.key ?? null;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function writeNow(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  AsyncStorage.setItem(STORE_KEY, JSON.stringify(memo)).catch(() => {});
}

/**
 * 记下某个 Base 的选中页签。**内存镜像立刻更新**（同一次会话里翻走再回来马上读得到），
 * 磁盘防抖写。只在**用户主动切页签**时调 —— 兜底落到第一项那种不写，否则会把"没记忆"
 * 固化成"记住了第一项"。
 */
export function saveFlowBasePage(baseId: string, key: string): void {
  if (!baseId || !key) return;
  memo.items[baseId] = { key, at: Date.now() };
  const ids = Object.keys(memo.items);
  if (ids.length > MAX_ENTRIES) {
    ids
      .sort((a, b) => (memo.items[a].at ?? 0) - (memo.items[b].at ?? 0))
      .slice(0, ids.length - MAX_ENTRIES)
      .forEach((id) => delete memo.items[id]);
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writeNow();
  }, PERSIST_DEBOUNCE_MS);
}

/** 立刻落盘（组件卸载 / 换 Base 时用，别把最后一次切换留在防抖窗口里丢掉）。 */
export function flushFlowBasePagePrefs(): void {
  if (!persistTimer) return;
  writeNow();
}
