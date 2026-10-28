import {convertTasksToGraph, hiddenNodeIdsForCollapsedMilestones, isEdgeRemote} from '../src/utils/convertTasksToGraph';
import {computeChoreRegionGeometry} from '../src/utils/choreFlowLayout';
import type {TaskItem} from '../src/taskApi';
const shared = require('../src/flowtask-core/graph/taskUtils.jsx');
const edges = require('../src/flowtask-core/graph/edgeStateUtils.js');
const task = (id: string, extra = {}): TaskItem => ({id, type:'task', title:id, project_id:'fixture', description:'', done:false, ismine:true, createddatetime:'2026-01-01', lastediteddatetime:'2026-01-01', childrenId:[], relPos:{x:0,y:0}, ...extra});
const fixtures = [
  [task('p',{childrenId:['c']}),task('c',{relPos:{x:30,y:120}})],
  [task('p',{type:'milestone',collapsible:true,collapsed:true,childrenId:['c']}),task('c')],
  [task('p',{type:'chore_area',childrenId:['c'],childrenEdgeState:{c:{type:'chore',order:0,offset:{x:75,y:108}}}}),task('c',{childrenId:['d']}),task('d',{relPos:{x:80,y:170}})],
  [task('p',{type:'periodic_group',periodicZone:{recentLimit:2},childrenId:['old','new','middle'],childrenEdgeState:Object.fromEntries(['old','new','middle'].map(id=>[id,{type:'chore',order:0,offset:{x:75,y:108}}]))}), ...['2026-09-22','2026-10-20','2026-10-13'].map((date,i)=>task(['old','new','middle'][i],{periodicSpawn:{occurrenceDate:date},createddatetime:`2026-10-${20-i}T00:00:00Z`}))],
  [task('one'),task('two'),task('three')],
];
test.each(fixtures.map((tasks,i)=>[i,tasks] as const))('shared projection fixture %s is identical and read-only',(_,tasks)=>{
  const before=JSON.stringify(tasks), native=convertTasksToGraph(tasks), core=shared.convertTasksToGraph(tasks);
  expect(native.nodes.map(({task:data,...n})=>({...n,data}))).toEqual(core.nodes);
  expect(native.edges).toEqual(core.edges);
  expect(JSON.stringify(tasks)).toBe(before);
});
test('periodic occurrence order / recentLimit and subtree geometry share the exact implementation',()=>{
  const tasks=fixtures[3], graph=convertTasksToGraph(tasks), byId=new Map(tasks.map(t=>[t.id,t]));
  const ordered=edges.getPeriodicDisplayOrderedItems(tasks[0],byId);
  expect(ordered.orderedVisible.map((i:any)=>i.childId)).toEqual(['new','middle']);
  expect(ordered.hiddenIds).toContain('old');
  expect(graph.nodes.find(n=>n.id==='old')?.hidden).toBe(true);
  expect(computeChoreRegionGeometry).toBe(edges.computeChoreRegionGeometry);
});
test('collapsed regions and object remote edges follow core policy',()=>{
 const tasks=[task('p',{type:'chore_area',collapsible:true,collapsed:true,childrenId:['c']}),task('c')];
 expect([...hiddenNodeIdsForCollapsedMilestones(tasks,convertTasksToGraph(tasks).nodes)]).toEqual(['c']);
 expect(isEdgeRemote(task('p',{childrenEdgeState:{c:{type:'remote'}}}),'c')).toBe(true);
});
