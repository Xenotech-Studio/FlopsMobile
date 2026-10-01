/**
 * FlowDoc visual（示意图）块在移动端只读链路里的解码契约。
 *
 * 回归点：visual 此前不在 convertWebNode 的类型白名单里，会落到"未知节点"兜底被**整块丢掉**
 * （void 块的 children 只有 [{text:''}]，递归下去什么都不剩），文档里那张图在手机上直接消失。
 *
 * 另一条必须钉住的线：解码**不能**把 node.code 搬进移动端块。文档是外部数据，
 * 里面的 SVG/HTML 源码在这条链路上不具备沙箱、也不该被执行；渲染层只认 PNG 镜像。
 */
/* jest 的 react-native preset 会把 lib0 解析到它的 react-native 构建，那份要 require
   `isomorphic-webcrypto`（RN 运行时的 polyfill，仓里没装、app 跑的也不是这条分支）。
   测试里只需要 Yjs 能生成随机 clientID，拿 Node 自带的 webcrypto 顶上即可——
   虚拟模块，不进依赖、不改 jest 全局配置。 */
jest.mock(
  'isomorphic-webcrypto/src/react-native',
  () => {
    const { webcrypto } = require('crypto');
    return {
      ensureSecure: () => {},
      subtle: webcrypto.subtle,
      getRandomValues: (arr: Uint8Array) => webcrypto.getRandomValues(arr),
    };
  },
  { virtual: true },
);

import * as Y from 'yjs';
import { slateNodesToInsertDelta } from '@slate-yjs/core';
import { decodeFlowDocSnapshotToDocument } from '../src/flowdoc-native-input/yjsToDocument';
import { documentToMarkdown } from '../src/flowdoc-native-input/markdown';

/** 按 FlowDoc 的 web schema 造快照：共享根就是 ydoc.get('content', Y.XmlText)。 */
function snapshotOf(nodes: unknown[]): Uint8Array {
  const yDoc = new Y.Doc();
  const xmlText = yDoc.get('content', Y.XmlText as never) as Y.XmlText;
  xmlText.applyDelta(slateNodesToInsertDelta(nodes as never), {
    sanitize: false,
  } as never);
  return Y.encodeStateAsUpdate(yDoc);
}

const para = (text: string) => ({
  type: 'textblock',
  children: [{ type: 'paragraph', children: [{ text }] }],
});

const SVG = '<svg viewBox="0 0 680 400"><rect width="10" height="10"/></svg>';
const PNG = 'https://example.test/visuals/c9d0e1f2.png';

const fullVisual = {
  type: 'visual',
  mode: 'svg',
  code: SVG,
  png: PNG,
  rev: 'c9d0e1f2',
  visualId: 'vis_9f2a4c1e8b7d4f36',
  width: 680,
  title: '架构示意',
  caption: '图 1：数据流',
  children: [{ text: '' }],
};

type AnyBlock = Record<string, unknown>;

function decode(nodes: unknown[]): AnyBlock[] {
  return decodeFlowDocSnapshotToDocument(snapshotOf(nodes)) as unknown as AnyBlock[];
}

describe('visual 块解码', () => {
  it('不再被整块丢掉，且保住 png/title/caption/width', () => {
    const blocks = decode([para('前'), fullVisual, para('后')]);

    const visual = blocks.find((b) => b.type === 'visual');
    expect(visual).toBeDefined();
    expect(visual).toMatchObject({
      type: 'visual',
      png: PNG,
      title: '架构示意',
      caption: '图 1：数据流',
      width: 680,
      hasCode: true,
    });
    // 位置不能错位：前后段落仍在它两侧
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'visual', 'paragraph']);
  });

  it('不把文档里携带的源码搬进渲染层（只认 PNG）', () => {
    const visual = decode([fullVisual]).find((b) => b.type === 'visual')!;
    expect(visual.code).toBeUndefined();
    expect(visual.mode).toBeUndefined();
    // 整块序列化后也不该出现源码
    expect(JSON.stringify(visual)).not.toContain('<svg');
  });

  it('简写引用（有源码无 PNG / 有 PNG 无源码）各自可区分', () => {
    const noPng = decode([{ ...fullVisual, png: '' }]).find((b) => b.type === 'visual')!;
    expect(noPng.png).toBeUndefined();
    expect(noPng.hasCode).toBe(true);

    const noCode = decode([{ ...fullVisual, code: '' }]).find((b) => b.type === 'visual')!;
    expect(noCode.png).toBe(PNG);
    expect(noCode.hasCode).toBe(false);
  });

  it('容器（quote）里的 visual 也能出来', () => {
    const blocks = decode([{ type: 'quote', children: [para('引'), fullVisual] }]);
    const quote = blocks.find((b) => b.type === 'quote');
    expect(quote).toBeDefined();
    const nested = (quote!.children as AnyBlock[]).filter((c) => c.type === 'visual');
    expect(nested).toHaveLength(1);
    expect(nested[0].png).toBe(PNG);
  });

  it('只有一张示意图的文档不算空文档（块能被数出来）', () => {
    expect(decode([fullVisual]).map((b) => b.type)).toEqual(['visual']);
  });
});

describe('visual → markdown（只喂剪贴板）', () => {
  it('退化成指向 PNG 的图片，而不是丢掉或吐半截围栏', () => {
    const md = documentToMarkdown(decode([fullVisual]) as never);
    expect(md).toContain(`![架构示意](${PNG})`);
    // 不能吐 canonical 围栏：移动端没有 code，半截围栏粘回文档会变成带 rev 却无源码的坏块
    expect(md).not.toContain('flowdoc-visual');
    expect(md).not.toContain('<svg');
  });

  it('缺 PNG 时不产出空图片语法', () => {
    const md = documentToMarkdown(decode([{ ...fullVisual, png: '' }]) as never);
    expect(md).not.toContain('![');
  });
});
