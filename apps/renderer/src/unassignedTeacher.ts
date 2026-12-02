import type { CoursePlan, SchoolData, SolverOutput } from './types';

/**
 * 未指定教师的教学计划在求解时的占位 id。
 *
 * 原因：求解器要求每条计划都有教师；而产品允许"教师（选填）"留空。
 * 每份计划用一个独立的合成教师，既满足协议，又不会让两节自习互相判"教师冲突"。
 * 求解结果回到界面/存储时**必须**还原成空字符串，否则检测会把它们当成
 * "引用了不存在的教师"（真实事故：一次导入 44 节自习课 → 45 项硬冲突，无法发布）。
 */
export const UNASSIGNED_TEACHER_PREFIX = '__unassigned__:';

export function solverTeacherId(plan: CoursePlan): string {
  return plan.teacherId?.trim() ? plan.teacherId : UNASSIGNED_TEACHER_PREFIX + plan.id;
}

/** 是否为本系统为"未指定教师"生成的合成 id。 */
export function isUnassignedTeacherId(value: string | undefined | null): boolean {
  return Boolean(value && value.startsWith(UNASSIGNED_TEACHER_PREFIX));
}

export function restoreUnassignedTeachers(output: SolverOutput): SolverOutput {
  return {
    ...output,
    entries: output.entries.map((entry) =>
      isUnassignedTeacherId(entry.teacherId) ? { ...entry, teacherId: '' } : entry,
    ),
  };
}

/**
 * 旧版本保存过的候选/正式课表里可能残留合成教师 id。
 * 读回工作区时先还原，避免这些课时在重新排课之前一直被检测判成硬冲突。
 */
export function normalizeStoredEntries(output: SolverOutput | null | undefined): SolverOutput | null | undefined {
  if (!output) return output;
  const needsRestore = output.entries.some((entry) => isUnassignedTeacherId(entry.teacherId));
  return needsRestore ? restoreUnassignedTeachers(output) : output;
}

/** 工作区级还原：只动 candidate / published，其余字段原样返回。 */
export function normalizeStoredData(data: SchoolData): SchoolData {
  const candidate = normalizeStoredEntries(data.candidate);
  const published = normalizeStoredEntries(data.published);
  if (candidate === data.candidate && published === data.published) return data;
  return { ...data, candidate, published };
}
