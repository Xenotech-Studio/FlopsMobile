/**
 * 协同工作模式布局归一：分桶快照 / 单槽 delta 两种到达形态 + seq 守卫。
 * 这层错了的后果是「agent 开了文档但手机端不分叉」或「旧帧把新布局抹回去」，
 * 都是看不出报错、只能靠肉眼发现的那类 bug，值得钉住。
 */
import {
  EMPTY_COLLAB_LAYOUT,
  activeCollabTabKey,
  applyCollabLayoutPayload,
  buildCollabSelectTabBody,
  collabLayoutActive,
  collabLayoutEqual,
  collabLayoutFromConversationMeta,
  collabTabs,
  resolveEffectiveCollabLayout,
  type CollabLayoutState,
} from '../src/utils/collabLayout';

const bucket = (over: Record<string, unknown> = {}) => ({
  active_mode: 'cowriter',
  cowriter: { doc_ids: ['d1', 'd2'], active_doc_id: 'd2' },
  ...over,
});

test('分桶快照：active_mode + 桶内容 → cowriter', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 3, layout: bucket() });
  expect(s).not.toBeNull();
  expect(s!.activeMode).toBe('cowriter');
  expect(s!.cowriter).toEqual({ docIds: ['d1', 'd2'], activeDocId: 'd2' });
  expect(s!.seq).toBe(3);
  expect(collabLayoutActive(s!)).toBe(true);
  expect(activeCollabTabKey(s!)).toBe('cowriter:d2');
});

test('分桶快照：active 不在列表里 → 退回首个', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket({ cowriter: { doc_ids: ['a', 'b'], active_doc_id: 'zzz' } }),
  });
  expect(s!.cowriter?.activeDocId).toBe('a');
});

test('分桶快照：active_mode 命中但该桶是空的 → 落到有内容的另一个桶', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: {
      active_mode: 'cowriter',
      cowriter: { doc_ids: [] },
      coplanner: { project_ids: ['p1'], active_project_id: 'p1' },
    },
  });
  expect(s!.activeMode).toBe('coplanner');
  expect(activeCollabTabKey(s!)).toBe('coplanner:p1');
});

test('分桶快照：全空 → default（不分叉）', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: { active_mode: 'default' },
  });
  expect(s!.activeMode).toBe('default');
  expect(collabLayoutActive(s!)).toBe(false);
});

test('单槽 delta：只动自己那个 mode，别的桶原样留着', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: {
      active_mode: 'coplanner',
      coplanner: { project_ids: ['p1'], active_project_id: 'p1' },
    },
  })!;
  const next = applyCollabLayoutPayload(base, {
    seq: 2,
    layout: { layout_mode: 'cowriter', doc_ids: ['d9'], active_doc_id: 'd9' },
  })!;
  expect(next.activeMode).toBe('cowriter');
  expect(next.cowriter?.docIds).toEqual(['d9']);
  // coplanner 桶不该被这帧碰到
  expect(next.coplanner?.projectIds).toEqual(['p1']);
});

test('单槽 delta 清空：关掉最后一篇文档 → 让位给还开着的 coplanner', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: {
      active_mode: 'cowriter',
      cowriter: { doc_ids: ['d1'], active_doc_id: 'd1' },
      coplanner: { project_ids: ['p1'], active_project_id: 'p1' },
    },
  })!;
  const next = applyCollabLayoutPayload(base, {
    seq: 2,
    layout: { layout_mode: 'cowriter', doc_ids: [] },
  })!;
  expect(next.cowriter).toBeNull();
  expect(next.activeMode).toBe('coplanner');
});

test('seq 守卫：旧帧 / 同 seq 帧一律丢弃', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 5, layout: bucket() })!;
  expect(
    applyCollabLayoutPayload(base, {
      seq: 4,
      layout: { layout_mode: 'cowriter', doc_ids: ['old'], active_doc_id: 'old' },
    }),
  ).toBeNull();
  expect(applyCollabLayoutPayload(base, { seq: 5, layout: bucket() })).toBeNull();
});

test('hydrate 不看 seq：换回旧会话时整桶快照仍然权威', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 99, layout: bucket() })!;
  const s = applyCollabLayoutPayload(
    base,
    { seq: 2, layout: bucket({ cowriter: { doc_ids: ['x'], active_doc_id: 'x' } }) },
    { hydrate: true },
  );
  expect(s!.cowriter?.docIds).toEqual(['x']);
  expect(s!.seq).toBe(2);
});

test('未知 layout_mode：整帧丢弃，不动本地布局', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 1, layout: bucket() })!;
  expect(
    applyCollabLayoutPayload(base, { seq: 2, layout: { layout_mode: 'copainter' } }),
  ).toBeNull();
});

test('内容暂不支持的 mode：仍留在协同布局里，走马灯停到它那页占位', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 1, layout: bucket() })!;
  const next = applyCollabLayoutPayload(base, {
    seq: 2,
    layout: { layout_mode: 'cocoder' },
  })!;
  expect(next.activeMode).toBe('cocoder');
  // 闸门放宽后不再退回普通聊天页：滑一下还能滑回刚才那两篇文档
  expect(collabLayoutActive(next)).toBe(true);
  expect(activeCollabTabKey(next)).toBe('cocoder:');
  // 桶还留着：桌面端切回 cowriter 时不用重新拉
  expect(next.cowriter?.docIds).toEqual(['d1', 'd2']);
});

test('闸门：桶全空但 active_mode 命中协同 mode → 照样分叉（只有占位页）', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: { active_mode: 'cobrowser' },
  })!;
  expect(collabLayoutActive(s)).toBe(true);
  expect(activeCollabTabKey(s)).toBe('cobrowser:');
  expect(collabTabs(s).map((t) => t.key)).toEqual(['cocoder:', 'cobrowser:']);
});

test('走马灯序列：两桶铺开 + cocoder/cobrowser 各一项占位，顺序固定', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket({ coplanner: { project_ids: ['p1', 'p2'], active_project_id: 'p2' } }),
  })!;
  /* 顺序 = MOBILE_COLLAB_MODES：**coplanner 最左**（项目是总纲，其余是它下面的材料）。 */
  expect(collabTabs(s)).toEqual([
    { mode: 'coplanner', id: 'p1', key: 'coplanner:p1' },
    { mode: 'coplanner', id: 'p2', key: 'coplanner:p2' },
    { mode: 'cowriter', id: 'd1', key: 'cowriter:d1' },
    { mode: 'cowriter', id: 'd2', key: 'cowriter:d2' },
    { mode: 'cocoder', id: '', key: 'cocoder:' },
    { mode: 'cobrowser', id: '', key: 'cobrowser:' },
  ]);
});

test('跟随目标是 (mode, id) 二元组：同 mode 内换焦点文档也要跳', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 1, layout: bucket() })!;
  expect(activeCollabTabKey(base)).toBe('cowriter:d2');
  const next = applyCollabLayoutPayload(base, {
    seq: 2,
    layout: { layout_mode: 'cowriter', doc_ids: ['d1', 'd2'], active_doc_id: 'd1' },
  })!;
  expect(activeCollabTabKey(next)).toBe('cowriter:d1');
});

test('桶清空：该 mode 的 tab 全消失，焦点落到仍存在的项', () => {
  const base = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket({ coplanner: { project_ids: ['p1'], active_project_id: 'p1' } }),
  })!;
  const next = applyCollabLayoutPayload(base, {
    seq: 2,
    layout: { layout_mode: 'cowriter', doc_ids: [] },
  })!;
  expect(collabTabs(next).map((t) => t.key)).toEqual(['coplanner:p1', 'cocoder:', 'cobrowser:']);
  expect(activeCollabTabKey(next)).toBe('coplanner:p1');
});

test('会话 meta 没有布局字段 → 归零（换到普通会话不该留着上一个的文档）', () => {
  expect(collabLayoutFromConversationMeta(undefined, undefined)).toEqual(EMPTY_COLLAB_LAYOUT);
  expect(collabLayoutFromConversationMeta(null, 7)).toEqual(EMPTY_COLLAB_LAYOUT);
});

test('doc_ids 归一：trim / 去空 / 去重保序', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket({ cowriter: { doc_ids: [' a ', '', 'b', 'a'], active_doc_id: ' b ' } }),
  })!;
  expect(s.cowriter?.docIds).toEqual(['a', 'b']);
  expect(s.cowriter?.activeDocId).toBe('b');
});

test('形状相等判定：seq 前进但可见内容没变 → 不该触发重渲染', () => {
  const a = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 1, layout: bucket() })!;
  const b = applyCollabLayoutPayload(a, { seq: 2, layout: bucket() })!;
  expect(collabLayoutEqual(a, b)).toBe(true);
  const c = applyCollabLayoutPayload(b, {
    seq: 3,
    layout: bucket({ cowriter: { doc_ids: ['d1', 'd2'], active_doc_id: 'd1' } }),
  })!;
  expect(collabLayoutEqual(b, c)).toBe(false);
});

test('坏载荷不炸也不改状态', () => {
  const base: CollabLayoutState = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket(),
  })!;
  expect(applyCollabLayoutPayload(base, null)).toBeNull();
  expect(applyCollabLayoutPayload(base, { seq: 2 })).toBeNull();
  expect(applyCollabLayoutPayload(base, { seq: 'x', layout: bucket() })).toBeNull();
  expect(applyCollabLayoutPayload(base, { seq: 2, layout: 'nope' })).toBeNull();
});

test('cobrowser 桶快照解析：非 active_mode 也能保留 cobrowser 已开状态', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 4,
    layout: {
      active_mode: 'cowriter',
      cowriter: { doc_ids: ['d1'], active_doc_id: 'd1' },
      cobrowser: { open: true },
    },
  })!;
  expect(s.activeMode).toBe('cowriter');
  expect(s.cobrowser).toEqual({ open: true });
  expect(collabLayoutActive(s)).toBe(true);

  // 关闭 cowriter 后，active 回落到仍开着的 cobrowser（对齐服务端 _remaining）
  const afterCloseDoc = applyCollabLayoutPayload(s, {
    seq: 5,
    layout: { layout_mode: 'cowriter', doc_ids: [] },
  })!;
  expect(afterCloseDoc.cowriter).toBeNull();
  expect(afterCloseDoc.cobrowser).toEqual({ open: true });
  expect(afterCloseDoc.activeMode).toBe('cobrowser');
  expect(activeCollabTabKey(afterCloseDoc)).toBe('cobrowser:');
  expect(collabLayoutActive(afterCloseDoc)).toBe(true);
});

test('cobrowser 桶：active_mode=default 但 cobrowser={open:true} 仍激活分屏并落焦浏览器', () => {
  const s = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: { active_mode: 'default', cobrowser: { open: true } },
  })!;
  expect(s.cobrowser).toEqual({ open: true });
  expect(s.activeMode).toBe('cobrowser');
  expect(collabLayoutActive(s)).toBe(true);
  expect(activeCollabTabKey(s)).toBe('cobrowser:');
});

test('cobrowser 桶关闭：单槽 open:false 或快照不含 cobrowser 时归零且 collabLayoutEqual 能感知变化', () => {
  const opened = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: { active_mode: 'cobrowser', cobrowser: { open: true } },
  })!;
  const closedByDelta = applyCollabLayoutPayload(opened, {
    seq: 2,
    layout: { layout_mode: 'cobrowser', open: false },
  })!;
  expect(closedByDelta.cobrowser).toBeNull();
  expect(closedByDelta.activeMode).toBe('default');
  expect(collabLayoutActive(closedByDelta)).toBe(false);
  expect(collabLayoutEqual(opened, closedByDelta)).toBe(false);

  const closedBySnapshot = collabLayoutFromConversationMeta({ active_mode: 'default' }, 3);
  expect(closedBySnapshot.cobrowser).toBeNull();
  expect(collabLayoutActive(closedBySnapshot)).toBe(false);
});

test('buildCollabSelectTabBody：切到 cobrowser 绝不向服务端回写 mode_only，避免反向改动桌面端', () => {
  const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 1,
    layout: bucket({ coplanner: { project_ids: ['p1'], active_project_id: 'p1' } }),
  })!;
  expect(buildCollabSelectTabBody(layout, { mode: 'cobrowser', id: '', key: 'cobrowser:' })).toBeNull();
  expect(buildCollabSelectTabBody(layout, { mode: 'cowriter', id: 'd1', key: 'cowriter:d1' })).toEqual({
    layout_mode: 'cowriter',
    doc_ids: ['d1', 'd2'],
    active_doc_id: 'd1',
  });
  expect(buildCollabSelectTabBody(layout, { mode: 'coplanner', id: 'p1', key: 'coplanner:p1' })).toEqual({
    layout_mode: 'coplanner',
    project_ids: ['p1'],
    active_project_id: 'p1',
  });
  expect(buildCollabSelectTabBody(layout, { mode: 'cocoder', id: '', key: 'cocoder:' })).toEqual({
    layout_mode: 'cocoder',
    mode_only: true,
  });
});

test('resolveEffectiveCollabLayout：纯聊天无协同布局时通过本地开关可达浏览器，且不改写已有编辑器布局', () => {
  // 默认关闭时纯聊天保持非协同态
  expect(resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, false)).toBe(EMPTY_COLLAB_LAYOUT);
  expect(collabLayoutActive(resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, false))).toBe(false);

  // 纯聊天主动打开本地浏览器入口：仅构造本地有效视图态，不改动原始对象
  const pureChatOpen = resolveEffectiveCollabLayout(EMPTY_COLLAB_LAYOUT, true);
  expect(pureChatOpen.activeMode).toBe('cobrowser');
  expect(pureChatOpen.cobrowser).toEqual({ open: true });
  expect(collabLayoutActive(pureChatOpen)).toBe(true);
  expect(activeCollabTabKey(pureChatOpen)).toBe('cobrowser:');
  expect(EMPTY_COLLAB_LAYOUT.activeMode).toBe('default');

  // 已有 cowriter 文档布局时保持原对象不动，不破坏编辑器状态
  const docLayout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, { seq: 1, layout: bucket() })!;
  expect(resolveEffectiveCollabLayout(docLayout, true)).toBe(docLayout);
});

test('多标签 CoBrowser 展开为底部走马灯独立点点，且 activeCollabTabKey 跟随远端激活标签', () => {
  const layout = applyCollabLayoutPayload(EMPTY_COLLAB_LAYOUT, {
    seq: 2,
    layout: {
      active_mode: 'cobrowser',
      cowriter: { doc_ids: ['d1'], active_doc_id: 'd1' },
      cobrowser: { open: true },
    },
  })!;

  // 存在 2 个真实 CoBrowser 标签页时，每个标签各自占走马灯独立一项
  expect(collabTabs(layout, ['shared:t1', 'shared:t2', 'shared:t1'])).toEqual([
    { mode: 'cowriter', id: 'd1', key: 'cowriter:d1' },
    { mode: 'cocoder', id: '', key: 'cocoder:' },
    { mode: 'cobrowser', id: 'shared:t1', key: 'cobrowser:shared:t1' },
    { mode: 'cobrowser', id: 'shared:t2', key: 'cobrowser:shared:t2' },
  ]);

  expect(
    activeCollabTabKey(layout, {
      tabIds: ['shared:t1', 'shared:t2'],
      remoteActiveTabId: 'shared:t2',
    }),
  ).toBe('cobrowser:shared:t2');

  // 远端选中项不在列表中时回落到首个真实浏览器标签
  expect(
    activeCollabTabKey(layout, {
      tabIds: ['shared:t1', 'shared:t2'],
      remoteActiveTabId: 'shared:missing',
    }),
  ).toBe('cobrowser:shared:t1');

  // 无真实标签时保留 1 个状态槽，不制造假标签
  expect(collabTabs(layout, [])).toEqual([
    { mode: 'cowriter', id: 'd1', key: 'cowriter:d1' },
    { mode: 'cocoder', id: '', key: 'cocoder:' },
    { mode: 'cobrowser', id: '', key: 'cobrowser:' },
  ]);
  expect(activeCollabTabKey(layout, { tabIds: [] })).toBe('cobrowser:');

  // 切换独立浏览器标签绝不写回服务端
  expect(
    buildCollabSelectTabBody(layout, {
      mode: 'cobrowser',
      id: 'shared:t2',
      key: 'cobrowser:shared:t2',
    }),
  ).toBeNull();
});
