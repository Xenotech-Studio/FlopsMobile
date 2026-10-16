/** Typed bindings, not a second layout implementation. Native text metrics remain native. */
import type { TaskItem } from '../taskApi';
const core = require('../flowtask-core/graph/edgeStateUtils.js') as {
  CHORE_REGION_PAD: number;
  estimateFlowNodeBodyHeight(task: TaskItem): number;
  computeChoreRegionGeometry(task: TaskItem, position: {x: number; y: number}, tasks: Map<string, TaskItem>): {left: number; top: number; width: number; height: number};
};
export const {CHORE_REGION_PAD, estimateFlowNodeBodyHeight, computeChoreRegionGeometry} = core;
