import type {
  ClassRoom,
  CoursePlan,
  Room,
  ScheduleEntry,
  SchoolData,
  SolverOutput,
  Subject,
  Teacher,
} from './types';

export function findClass(data: SchoolData, id: string): ClassRoom | undefined {
  return data.classes.find((item) => item.id === id);
}
export function findTeacher(data: SchoolData, id: string): Teacher | undefined {
  return data.teachers.find((item) => item.id === id);
}
export function findRoom(data: SchoolData, id: string): Room | undefined {
  return data.rooms.find((item) => item.id === id);
}
export function findSubject(data: SchoolData, id: string): Subject | undefined {
  return data.subjects.find((item) => item.id === id);
}
export function planOf(data: SchoolData, entry: ScheduleEntry): CoursePlan | undefined {
  return data.coursePlans.find((item) => item.id === entry.coursePlanId);
}
export function planSubjectName(data: SchoolData, plan?: CoursePlan): string {
  if (!plan) return '未命名课程';
  return findSubject(data, plan.subjectId)?.name ?? '未命名课程';
}

/**
 * Subject actually taught by one schedule entry.
 *
 * A regular entry uses its plan's subject. An elective entry uses its parallel
 * block's subject when set (拆班: two groups may run different subjects), and
 * falls back to the group subject otherwise.
 */
export function entrySubjectId(data: SchoolData, entry: ScheduleEntry): string | undefined {
  if (!entry.groupId) return planOf(data, entry)?.subjectId;
  const group = (data.electiveGroups ?? []).find((item) => item.id === entry.groupId);
  if (!group) return undefined;
  const block = entry.blockId ? group.blocks.find((item) => item.id === entry.blockId) : undefined;
  return block?.subjectId || group.subjectId;
}

export function entrySubjectName(data: SchoolData, entry: ScheduleEntry): string {
  return findSubject(data, entrySubjectId(data, entry) ?? '')?.name ?? '未命名课程';
}

export function missingPlans(
  data: SchoolData,
  result: SolverOutput,
): { plan: CoursePlan; missing: number }[] {
  return data.coursePlans
    .map((plan) => ({
      plan,
      missing:
        Number(plan.weeklyPeriods || 0) -
        result.entries.filter((entry) => entry.coursePlanId === plan.id).length,
    }))
    .filter((item) => item.missing > 0);
}
