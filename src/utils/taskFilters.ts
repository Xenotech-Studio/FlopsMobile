/**
 * 与 FlowTaskIOS 一致的渐进式状态筛选
 */
import type { TaskItem } from '../taskApi';
import type { StatusLevel } from '../components/TaskFilterSheet';
import {
  civilDateForEarlyMorning,
  civilDayKey,
  DEFAULT_USER_TIME_ZONE,
} from './userTime';

export function filterTasksByStatusLevel(tasks: TaskItem[], level: StatusLevel): TaskItem[] {
  return tasks.filter((task) => {
    switch (level) {
      case 0:
        return !task.done && (task.priority === 'now' || !!task.doing);
      case 1:
        return !task.done;
      case 2:
        return !task.done || (task.done && (task.done_quality === 'reviewing' || !task.done_quality));
      case 3:
      default:
        return true;
    }
  });
}

export function filterTasksByShowOnlyMine(tasks: TaskItem[], showOnlyMine: boolean): TaskItem[] {
  if (!showOnlyMine) return tasks;
  return tasks.filter((t) => !!t.ismine);
}

/** 任务归属日期：完成时间 > 开始时间 > 结束时间，与 FlowTaskIOS getTaskBelongDate 一致 */
export function getTaskBelongDate(
  task: TaskItem,
  timeZone = DEFAULT_USER_TIME_ZONE,
): Date | null {
  if (task.done && task.completed_time) {
    const day = civilDateForEarlyMorning(task.completed_time, timeZone);
    if (day) return day;
  }
  if (task.startdatetime) {
    const day = civilDateForEarlyMorning(task.startdatetime, timeZone);
    if (day) return day;
  }
  if (task.enddatetime) {
    const day = civilDateForEarlyMorning(task.enddatetime, timeZone);
    if (day) return day;
  }
  return null;
}

/** 判断任务是否属于某一天（按归属日期，凌晨 4 点规则） */
export function isTaskBelongToDay(
  task: TaskItem,
  day: Date,
  timeZone = DEFAULT_USER_TIME_ZONE,
): boolean {
  const belong = getTaskBelongDate(task, timeZone);
  return Boolean(belong && civilDayKey(belong) === civilDayKey(day));
}
