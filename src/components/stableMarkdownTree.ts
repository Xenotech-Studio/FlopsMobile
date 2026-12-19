import {
  MarkdownIt,
  parser,
  type ASTNode,
} from 'react-native-markdown-display';
import type React from 'react';
import { flopsCodeRefMarkdownPlugin } from '../chat/assistantCodeRefs';

const markdownFinal = new MarkdownIt({ typographer: true });
markdownFinal.use(flopsCodeRefMarkdownPlugin, { streaming: false, suppressAll: false });

const markdownStreaming = new MarkdownIt({ typographer: true });
markdownStreaming.use(flopsCodeRefMarkdownPlugin, { streaming: true, suppressAll: false });

const markdownSuppressed = new MarkdownIt({ typographer: true });
markdownSuppressed.use(flopsCodeRefMarkdownPlugin, { streaming: false, suppressAll: true });

/**
 * 复用同一个 Markdown-It + `flopsCodeRefMarkdownPlugin` AST 解析器，判定单个文本块结束时是否仍遗留
 * 未闭合/不可信/歧义的成对 `<flops_ref ...>` 作用域（代码块围栏与反引号内字面不会误触发）。
 */
export function hasUnresolvedPairedCodeRefScope(source: string, isStreaming = false): boolean {
  const s = String(source ?? '').trim();
  if (!s || !s.includes('<flops_ref')) return false;
  const env: Record<string, unknown> = {};
  (isStreaming ? markdownStreaming : markdownFinal).parse(s, env);
  return Boolean(env.__flopsRefHasUnresolvedScope);
}

export type OrderedMessageBlockLike = {
  type?: string;
  content?: unknown;
};

/**
 * 以整条消息的有序块列表为作用域，跨工具块/思考块保守传播未闭合/歧义引用状态：
 * 返回与 `blocks` 等长的布尔数组 `suppress[i]`，当任一前置文本块 `j < i` 遗留未解决的成对引用作用域时，
 * 后续所有文本块 `i` 均标记为 `true`（禁止点击、保留原文），直至整条消息结束。
 * 同时返回 `tailUnresolved` 供追加的尾部文本（如 `trailingThinkingText` 或 `SubagentCard` 预览文本）复用。
 */
export function computeMessageBlocksCodeRefSuppression(
  blocks: ReadonlyArray<OrderedMessageBlockLike | null | undefined>,
  isStreaming = false,
): { suppressByIndex: boolean[]; tailUnresolved: boolean } {
  const suppressByIndex = new Array<boolean>(blocks.length).fill(false);
  let carryUnresolved = false;

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (!blk || (blk.type !== 'text' && blk.type !== undefined)) continue;
    if (carryUnresolved) {
      suppressByIndex[i] = true;
      continue;
    }
    const text = typeof blk.content === 'string' ? blk.content : '';
    if (text && hasUnresolvedPairedCodeRefScope(text, isStreaming)) {
      carryUnresolved = true;
    }
  }

  return { suppressByIndex, tailUnresolved: carryUnresolved };
}

/** The library generates new keys for every parse, remounting images on every stream chunk.
 * Keep structural identity through appended text; image URL changes reset their own state. */
export function stableMarkdownTree(
  source: string,
  isStreaming = false,
  suppressCodeRefs = false,
): React.ReactNode {
  const md = suppressCodeRefs
    ? markdownSuppressed
    : isStreaming
      ? markdownStreaming
      : markdownFinal;
  return parser(
    source,
    ((nodes: ASTNode[]) => {
      const visit = (items: ASTNode[], parent: string) =>
        items.forEach((node, index) => {
          node.key = `${parent}/${index}:${node.type}`;
          visit(node.children || [], node.key);
        });
      visit(nodes, 'md');
      return nodes;
      // Library supports AST children at runtime but its declarations only describe text.
    }) as never,
    md,
  ) as React.ReactNode;
}
