import type { CoursePlan, ScheduleEntry, SchoolData, TimeSlot } from './types';
import { slotKindAcceptsPlan } from '../../../packages/inspection/src.ts';
import { fixedSlotIdsOf } from '../../../packages/contracts/src.ts';

export interface DropDecision {
  ok: boolean;
  reason: string;
}

export interface DropContext {
  data: SchoolData;
  entries: ScheduleEntry[];
  view: 'class' | 'teacher' | 'room';
  overlay?: boolean;
}

const weekMask = (value?: string): number => (value === 'odd' ? 1 : value === 'even' ? 2 : 3);
const weeksOverlap = (a?: string, b?: string): boolean => (weekMask(a) & weekMask(b)) !== 0;

function planFor(data: SchoolData, entry: ScheduleEntry) {
  return data.coursePlans.find((plan) => plan.id === entry.coursePlanId);
}

function groupFor(data: SchoolData, entry: ScheduleEntry) {
  return entry.groupId ? (data.electiveGroups ?? []).find((group) => group.id === entry.groupId) : undefined;
}

function weeksOf(data: SchoolData, entry: ScheduleEntry): string {
  return planFor(data, entry)?.weeks ?? entry.weeks ?? 'all';
}

function teacherUnavailable(data: SchoolData, teacherId: string, slotId: string): boolean {
  return (data.unavailableSlots ?? []).some((item) => item.teacherId === teacherId && item.slotId === slotId);
}

function occupiesClass(data: SchoolData, entry: ScheduleEntry, classId: string): boolean {
  if (entry.classId === classId) return true;
  if (!entry.groupId) return false;
  return Boolean(groupFor(data, entry)?.classIds.includes(classId));
}

function slotKindOf(slot: TimeSlot): string {
  return slot.kind ?? 'regular';
}

function clashesAt(ctx: DropContext, entry: ScheduleEntry, slot: TimeSlot, ignoreIds: Set<string>) {
  return ctx.entries.find(
    (other) =>
      !ignoreIds.has(other.id) &&
      other.slotId === slot.id &&
      weeksOverlap(weeksOf(ctx.data, other), weeksOf(ctx.data, entry)) &&
      (occupiesClass(ctx.data, other, entry.classId) ||
        other.teacherId === entry.teacherId ||
        other.roomId === entry.roomId),
  );
}

/** Can `entry` be dropped into the empty `slot`? */
export function checkMove(entry: ScheduleEntry, slot: TimeSlot, ctx: DropContext): DropDecision {
  if (ctx.overlay) return { ok: false, reason: '日期调整视图为只读' };
  if (ctx.view !== 'class') return { ok: false, reason: '只在班级视图移动' };
  if (entry.groupId) return { ok: false, reason: '走班课程由走班组统一安排' };
  if (entry.locked) return { ok: false, reason: '课程已锁定，先解锁再移动' };
  const plan = planFor(ctx.data, entry);
  const fixedSlots = fixedSlotIdsOf(plan ?? {});
  if (fixedSlots.length > 0) {
    const placed = ctx.entries.filter((other) => other.coursePlanId === entry.coursePlanId).length;
    // The lesson is pinned when it sits in a fixed slot, or when the plan has
    // no surplus lessons beyond its fixed ones (all of its entries are pinned).
    const pinned = fixedSlots.includes(entry.slotId) || placed <= fixedSlots.length;
    if (pinned) {
      return fixedSlots.includes(entry.slotId) && entry.slotId === slot.id
        ? { ok: true, reason: '固定时间原位置' }
        : { ok: false, reason: '这一节固定在其它时间' };
    }
    // A free lesson of a partially fixed plan may move, but not into one of
    // the slots reserved for that plan's fixed occurrences.
    if (fixedSlots.includes(slot.id)) {
      return { ok: false, reason: '该时段被同一门课的固定节次占用' };
    }
  }
  if (plan?.pairId) return { ok: false, reason: '配对课程由单双周同格约束控制' };
  if (!slotKindAcceptsPlan(slotKindOf(slot), plan?.kind)) {
    return { ok: false, reason: '时段类型与课程不匹配' };
  }
  if (teacherUnavailable(ctx.data, entry.teacherId, slot.id)) {
    return { ok: false, reason: '教师在此时段不可用' };
  }
  const clash = clashesAt(ctx, entry, slot, new Set([entry.id]));
  if (!clash) return { ok: true, reason: '' };
  if (occupiesClass(ctx.data, clash, entry.classId)) return { ok: false, reason: '班级在此时段已有课' };
  if (clash.teacherId === entry.teacherId) return { ok: false, reason: '教师在此时段已有课' };
  return { ok: false, reason: '教室在此时段已被占用' };
}

/**
 * 选一间能放下这条计划的教室：类型匹配、容量够、该时段没有被占用。
 * 简化模式下优先「<班级名>教室」这间固定教室，和求解结果的房间口径一致。
 */
export function roomForPlacement(
  data: SchoolData,
  entry: { classId: string; teacherId: string; roomType?: string },
  slotId: string,
  entries: ScheduleEntry[],
): string | undefined {
  const klass = data.classes.find((item) => item.id === entry.classId);
  const size = Number(klass?.size ?? 0);
  const busy = new Set(entries.filter((item) => item.slotId === slotId).map((item) => item.roomId));
  const candidates = data.rooms.filter(
    (room) =>
      (!entry.roomType || room.type === entry.roomType)
      && Number(room.capacity ?? 0) >= size
      && !busy.has(room.id),
  );
  if (candidates.length === 0) return undefined;
  const home = klass ? candidates.find((room) => room.name.replace(/\s+/g, '') === (klass.name + '教室').replace(/\s+/g, '')) : undefined;
  return (home ?? candidates[0]).id;
}

/**
 * 待排区放回课表：能不能把这条计划排进这个空时段？
 *
 * 与 checkMove 同一套口径（固定时间、配对、时段类型、教师不可用、班级/教师/教室冲突），
 * 区别只是入口是一条「还没有位置的计划」，所以固定时间与配对在这里仍然生效。
 */
export function checkPlacePlan(
  plan: CoursePlan,
  slot: TimeSlot,
  ctx: DropContext,
): DropDecision {
  if (ctx.overlay) return { ok: false, reason: '日期调整视图为只读' };
  if (ctx.view !== 'class') return { ok: false, reason: '只在班级视图待排区放回' };
  const fixedSlots = fixedSlotIdsOf(plan);
  if (fixedSlots.length > 0 && !fixedSlots.includes(slot.id)) {
    return { ok: false, reason: '这条计划固定在 ' + fixedSlots.length + ' 个指定时段' };
  }
  if (plan.pairId) return { ok: false, reason: '配对课程由单双周同格约束控制' };
  if (!slotKindAcceptsPlan(slot.kind ?? 'regular', plan.kind)) {
    return { ok: false, reason: '时段类型与课程不匹配' };
  }
  if (teacherUnavailable(ctx.data, plan.teacherId, slot.id)) {
    return { ok: false, reason: '教师在此时段不可用' };
  }
  const planWeeks = plan.weeks ?? 'all';
  const clash = ctx.entries.find(
    (other) =>
      other.slotId === slot.id
      && weeksOverlap(weeksOf(ctx.data, other), planWeeks)
      && (occupiesClass(ctx.data, other, plan.classId)
        || (plan.teacherId !== '' && other.teacherId === plan.teacherId)),
  );
  if (clash) {
    if (occupiesClass(ctx.data, clash, plan.classId)) return { ok: false, reason: '班级在此时段已有课' };
    return { ok: false, reason: '教师在此时段已有课' };
  }
  return { ok: true, reason: '' };
}

/** Can two lessons in the same class swap their slots? */
export function checkSwap(a: ScheduleEntry, b: ScheduleEntry, ctx: DropContext): DropDecision {
  if (ctx.overlay) return { ok: false, reason: '日期调整视图为只读' };
  if (ctx.view !== 'class') return { ok: false, reason: '只在班级视图交换' };
  if (a.id === b.id) return { ok: false, reason: '同一节课' };
  if (a.groupId || b.groupId) return { ok: false, reason: '走班课程不能单独交换' };
  if (a.locked || b.locked) return { ok: false, reason: '锁定课程不能交换' };
  if (a.classId !== b.classId) return { ok: false, reason: '不同班级的课程不能交换' };
  if (a.coursePlanId === b.coursePlanId) return { ok: false, reason: '同一门课无需交换' };
  const planA = planFor(ctx.data, a);
  const planB = planFor(ctx.data, b);
  const fixedA = fixedSlotIdsOf(planA ?? {});
  const fixedB = fixedSlotIdsOf(planB ?? {});
  const placedA = ctx.entries.filter((entry) => entry.coursePlanId === a.coursePlanId).length;
  const placedB = ctx.entries.filter((entry) => entry.coursePlanId === b.coursePlanId).length;
  const pinnedA = fixedA.includes(a.slotId) || (fixedA.length > 0 && placedA <= fixedA.length);
  const pinnedB = fixedB.includes(b.slotId) || (fixedB.length > 0 && placedB <= fixedB.length);
  if (pinnedA || pinnedB) return { ok: false, reason: '固定时间课程不能交换' };
  if (planA?.pairId || planB?.pairId) return { ok: false, reason: '配对课程不能单独交换' };
  const slotA = ctx.data.timeSlots.find((slot) => slot.id === a.slotId);
  const slotB = ctx.data.timeSlots.find((slot) => slot.id === b.slotId);
  if (!slotA || !slotB) return { ok: false, reason: '时间格不存在' };
  const reduced: DropContext = {
    ...ctx,
    entries: ctx.entries.filter((entry) => entry.id !== a.id && entry.id !== b.id),
    overlay: false,
  };
  const forward = checkMove(a, slotB, reduced);
  if (!forward.ok) return { ok: false, reason: '原课程无法进入目标时段：' + forward.reason };
  const backward = checkMove(b, slotA, reduced);
  if (!backward.ok) return { ok: false, reason: '目标课程无法进入原时段：' + backward.reason };
  return { ok: true, reason: '' };
}
