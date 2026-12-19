import {
  MarkdownIt,
  parser,
  type ASTNode,
} from 'react-native-markdown-display';
import type React from 'react';
import { flopsCodeRefMarkdownPlugin } from '../chat/assistantCodeRefs';

const markdown = new MarkdownIt({ typographer: true });
markdown.use(flopsCodeRefMarkdownPlugin);

/** The library generates new keys for every parse, remounting images on every stream chunk.
 * Keep structural identity through appended text; image URL changes reset their own state. */
export function stableMarkdownTree(source: string): React.ReactNode {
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
    markdown,
  ) as React.ReactNode;
}
