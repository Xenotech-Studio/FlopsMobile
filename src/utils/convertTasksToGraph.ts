/** Native shape adapter only: positions, regions and visibility come from pinned flowtask-core. */
import type { TaskItem } from '../taskApi';
export interface FlowGraphNode {
  id: string;
  position: { x: number; y: number };
  parents: string[];
  children: string[];
  activePrimaryParentId: string | null;
  task: TaskItem;
  /** chore 区筛选隐藏（与 Web Flow node.hidden 一致） */
  hidden?: boolean;
}

export interface FlowGraphEdge {
  id: string;
  source: string;
  target: string;
}


const graph = require('../flowtask-core/graph/taskUtils.jsx') as {
  convertTasksToGraph(tasks: TaskItem[]): {nodes: (Omit<FlowGraphNode, 'task'> & {data: TaskItem})[]; edges: FlowGraphEdge[]};
};
const visibility = require('../flowtask-core/graph/descendants.js') as {
  getDescendantIds(nodes: Pick<FlowGraphNode, 'id' | 'children'>[], rootId: string): Set<string>;
  getCollapsedNodeIds(tasks: TaskItem[], nodes: FlowGraphNode[]): Set<string>;
};
const edge = require('../flowtask-core/graph/edgeStateUtils.js') as {
  minStr(list: string[]): string | null;
  edgeStateIsRemote(raw: unknown): boolean;
  edgeStateIsChore(raw: unknown): boolean;
};
export const minStr = edge.minStr;
export const getDescendantIds = visibility.getDescendantIds;
export const hiddenNodeIdsForCollapsedMilestones = visibility.getCollapsedNodeIds;
export function convertTasksToGraph(tasks: TaskItem[]): {nodes: FlowGraphNode[]; edges: FlowGraphEdge[]} {
  const result = graph.convertTasksToGraph(tasks);
  return {...result, nodes: result.nodes.map(({data, ...node}) => ({...node, task: data}))};
}
export function isEdgeRemote(parentTask: TaskItem | undefined, childId: string): boolean {
  return edge.edgeStateIsRemote(parentTask?.childrenEdgeState?.[childId]);
}
export function isEdgeChore(parentTask: TaskItem | undefined, childId: string): boolean {
  return edge.edgeStateIsChore(parentTask?.childrenEdgeState?.[childId]);
}
