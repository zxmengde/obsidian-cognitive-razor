import { err, ok } from "../types/result";
import type { Result } from "../types/result";
import type { TaskRecord, TaskState } from "../types/task";

/**
 * Pure state transitions shared by every queue execution path.
 *
 * Runtime concerns such as persistence, logging, execution tokens and aborts
 * stay in TaskQueue. This module only decides whether a task transition is
 * valid and returns the next task record without mutating its input.
 */
export type QueueTaskAction = {
  type: "start";
  at: number;
};

export interface QueueTaskTransition {
  previousState: TaskState;
  task: TaskRecord;
}

export function reduceQueueTask(task: TaskRecord, action: QueueTaskAction): Result<QueueTaskTransition> {
  if (!Number.isFinite(action.at)) return err("E101_INVALID_INPUT", "任务状态时间必须是有限数字");
  if (action.type !== "start") return err("E101_INVALID_INPUT", "未知的队列状态转换");
  if (task.state !== "pending") return err("E310_INVALID_STATE", "只有待处理任务可以启动");

  return ok({
    previousState: task.state,
    task: {
      ...task,
      state: "running",
      startedAt: action.at,
      finishedAt: undefined,
      updatedAt: action.at,
    } as TaskRecord,
  });
}

/**
 * 已完成或已取消的记录只用于显示，不会再执行或重试。笔记正文、对话和模型输出
 * 已经写入笔记或检查点，这里只留下显示和定位要用的字段，避免整段历史常驻内存。
 */
export function toHistoryRecord(task: TaskRecord): TaskRecord {
  const { result: _result, ...record } = task;
  switch (record.stageId) {
    case "verify":
      return { ...record, payload: { ...record.payload, currentContent: "", conversation: undefined } };
    case "cards":
      return { ...record, payload: { ...record.payload, body: "" } };
    case "merge": {
      const { canonical, redundant, linkRepairPlan } = record.payload;
      return {
        ...record,
        payload: {
          ...record.payload,
          canonical: { ...canonical, content: "" },
          redundant: { ...redundant, content: "" },
          linkRepairPlan: { ...linkRepairPlan, entries: [] },
        },
      };
    }
    default:
      return { ...record, payload: { concept: record.payload.concept } } as TaskRecord;
  }
}

/** Stable business identity. A task ID is only a scheduling attempt ID. */
export function queueTaskIdentity(task: Pick<TaskRecord, "workflowId" | "stageId">): string | undefined {
  if (!task.workflowId || !task.stageId) return undefined;
  return `${task.workflowId}\u0000${task.stageId}`;
}

/** 调度、显示和重试插队使用同一排序规则，防止三个入口的先后顺序分叉。 */
export function compareQueueOrder(
  left: Pick<TaskRecord, "queueOrder" | "createdAt">,
  right: Pick<TaskRecord, "queueOrder" | "createdAt">,
): number {
  return (left.queueOrder ?? 0) - (right.queueOrder ?? 0) || left.createdAt - right.createdAt;
}
