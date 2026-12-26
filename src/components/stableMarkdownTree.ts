import {
  MarkdownIt,
  parser,
  type ASTNode,
} from 'react-native-markdown-display';
import type React from 'react';
import {
  flopsCodeRefMarkdownPlugin,
  prepareSourceWithOpenFence,
  type OpenFenceState,
} from '../chat/assistantCodeRefs';
import {
  flopsBoldSentinelPlugin,
  normalizeMarkdownBold,
} from './normalizeMarkdownBold';

export type { OpenFenceState } from '../chat/assistantCodeRefs';

const markdownFinal = new MarkdownIt({ typographer: true });
markdownFinal.use(flopsCodeRefMarkdownPlugin, { streaming: false, suppressAll: false });
markdownFinal.use(flopsBoldSentinelPlugin);

const markdownStreaming = new MarkdownIt({ typographer: true });
markdownStreaming.use(flopsCodeRefMarkdownPlugin, { streaming: true, suppressAll: false });
markdownStreaming.use(flopsBoldSentinelPlugin);

const markdownSuppressed = new MarkdownIt({ typographer: true });
markdownSuppressed.use(flopsCodeRefMarkdownPlugin, { streaming: false, suppressAll: true });
markdownSuppressed.use(flopsBoldSentinelPlugin);

export type BlockCodeRefAnalysis = {
  hasUnresolvedScope: boolean;
  trailingOpenFence: OpenFenceState | null;
  suppressedByAmbiguousFence: boolean;
};

/**
 * 复用同一个 Markdown-It + `flopsCodeRefMarkdownPlugin` AST 解析器，在给定前置未闭合围栏态
 * `initialOpenFence` 下，判定当前文本块结束时是否遗留未解决的成对 `<flops_ref ...>` 作用域或未闭合围栏。
 */
export function analyzeBlockCodeRefState(
  source: string,
  isStreaming = false,
  initialOpenFence: OpenFenceState | null = null,
): BlockCodeRefAnalysis {
  const prepared = prepareSourceWithOpenFence(source, initialOpenFence);
  if (!prepared.parseSource) {
    return {
      hasUnresolvedScope: false,
      trailingOpenFence: prepared.carryOriginalFenceIfEmptyOrAmbiguous
        ? (initialOpenFence ?? null)
        : null,
      suppressedByAmbiguousFence: false,
    };
  }
  const env: Record<string, unknown> = prepared.syntheticFence
    ? { __flopsRefSyntheticFence: prepared.syntheticFence }
    : {};
  (isStreaming ? markdownStreaming : markdownFinal).parse(prepared.parseSource, env);
  const parsedTrailingFence =
    (env.__flopsRefTrailingOpenFence as OpenFenceState | null | undefined) ?? null;
  const syntheticFenceRejected = Boolean(env.__flopsRefSyntheticFenceRejected);
  const trailingOpenFence =
    prepared.carryOriginalFenceIfEmptyOrAmbiguous || syntheticFenceRejected
      ? (parsedTrailingFence ?? initialOpenFence ?? null)
      : parsedTrailingFence;

  return {
    hasUnresolvedScope: Boolean(env.__flopsRefHasUnresolvedScope),
    trailingOpenFence,
    suppressedByAmbiguousFence: prepared.forceSuppress || syntheticFenceRejected,
  };
}

/**
 * 复用同一个 Markdown-It + `flopsCodeRefMarkdownPlugin` AST 解析器，判定单个文本块结束时是否仍遗留
 * 未闭合/不可信/歧义的成对 `<flops_ref ...>` 作用域（代码块围栏与反引号内字面不会误触发）。
 */
export function hasUnresolvedPairedCodeRefScope(
  source: string,
  isStreaming = false,
  initialOpenFence: OpenFenceState | null = null,
): boolean {
  const s = String(source ?? '');
  if (!initialOpenFence && (!s.trim() || !s.includes('<flops_ref'))) return false;
  return analyzeBlockCodeRefState(s, isStreaming, initialOpenFence).hasUnresolvedScope;
}

export type OrderedMessageBlockLike = {
  type?: string;
  content?: unknown;
};

export type MessageBlocksCodeRefScope = {
  suppressByIndex: boolean[];
  initialOpenFenceByIndex: Array<OpenFenceState | null>;
  tailUnresolved: boolean;
  tailOpenFence: OpenFenceState | null;
};

/**
 * 以整条消息的有序块列表为作用域，跨工具块/思考块保守传播：
 * 1. 未闭合/歧义成对 `<flops_ref ...>` 作用域（`suppressByIndex[i]` + `tailUnresolved`）；
 * 2. 未闭合 Markdown 代码围栏态（反引号/波浪线、嵌套列表/blockquote、闭合长度，`initialOpenFenceByIndex[i]` + `tailOpenFence`）。
 * 空文本块与工具/思考/事件块透传前序作用域且不重置围栏；不同消息彼此隔离。
 */
export function computeMessageBlocksCodeRefSuppression(
  blocks: ReadonlyArray<OrderedMessageBlockLike | null | undefined>,
  isStreaming = false,
): MessageBlocksCodeRefScope {
  const suppressByIndex = new Array<boolean>(blocks.length).fill(false);
  const initialOpenFenceByIndex = new Array<OpenFenceState | null>(blocks.length).fill(null);
  let carryUnresolved = false;
  let carryOpenFence: OpenFenceState | null = null;

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (!blk || (blk.type !== 'text' && blk.type !== undefined)) continue;
    const text = typeof blk.content === 'string' ? blk.content : '';

    if (carryUnresolved) {
      suppressByIndex[i] = true;
      if (carryOpenFence) {
        initialOpenFenceByIndex[i] = carryOpenFence;
        if (text.trim()) {
          const analysis = analyzeBlockCodeRefState(text, isStreaming, carryOpenFence);
          carryOpenFence = analysis.trailingOpenFence;
        }
      }
      continue;
    }

    if (carryOpenFence) {
      initialOpenFenceByIndex[i] = carryOpenFence;
      if (!text.trim()) {
        continue;
      }
      const analysis = analyzeBlockCodeRefState(text, isStreaming, carryOpenFence);
      if (analysis.suppressedByAmbiguousFence) {
        suppressByIndex[i] = true;
      }
      if (analysis.hasUnresolvedScope) {
        carryUnresolved = true;
      }
      carryOpenFence = analysis.trailingOpenFence;
      continue;
    }

    if (
      !text ||
      (!text.includes('<flops_ref') && !text.includes('```') && !text.includes('~~~'))
    ) {
      continue;
    }

    const analysis = analyzeBlockCodeRefState(text, isStreaming, null);
    if (analysis.hasUnresolvedScope) {
      carryUnresolved = true;
    }
    carryOpenFence = analysis.trailingOpenFence;
  }

  return {
    suppressByIndex,
    initialOpenFenceByIndex,
    tailUnresolved: carryUnresolved,
    tailOpenFence: carryOpenFence,
  };
}

/** The library generates new keys for every parse, remounting images on every stream chunk.
 * Keep structural identity through appended text; image URL changes reset their own state. */
export function stableMarkdownTree(
  source: string,
  isStreaming = false,
  suppressCodeRefs = false,
  initialOpenFence: OpenFenceState | null = null,
): React.ReactNode {
  const prepared = prepareSourceWithOpenFence(source, initialOpenFence);
  const boldNormalized = normalizeMarkdownBold(prepared.parseSource);
  const effectiveSuppress = suppressCodeRefs || prepared.forceSuppress;
  const md = effectiveSuppress
    ? markdownSuppressed
    : isStreaming
      ? markdownStreaming
      : markdownFinal;
  const needCustomEnv = Boolean(prepared.syntheticFence || boldNormalized.sentinel);
  const mdForParser = needCustomEnv
    ? {
        parse: (src: string, env?: Record<string, unknown>) =>
          md.parse(src, {
            ...(env ?? {}),
            ...(prepared.syntheticFence ? { __flopsRefSyntheticFence: prepared.syntheticFence } : {}),
            ...(boldNormalized.sentinel ? { __flopsBoldSentinel: boldNormalized.sentinel } : {}),
          }),
      }
    : md;
  return parser(
    boldNormalized.text,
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
    mdForParser as never,
  ) as React.ReactNode;
}
