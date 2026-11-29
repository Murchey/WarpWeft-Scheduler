import type { SchoolData } from './types';

/**
 * 走班组（班会 / 合班 / 拆班）的时段余量检查。
 *
 * 为什么需要单独一条：走班组必须**先于**常规课占用整格（班会时全班让出，
 * 合班时多个班同时让出，拆班时一个班分两组同时占用）。因此一个班在该周的
 * 常规课时一旦等于时间格总数，它就没有任何空位可供走班组插入；求解器只能
 * 返回「未排满」，而用户看不出这是零余量造成的。
 *
 * 这里只做算术，不碰求解器：算清楚每个班在单/双周还剩几格、需要几格。
 */
export interface ElectiveSlackRow {
  classId: string;
  className: string;
  parity: '单周' | '双周';
  /** 该周常规课时总数。 */
  load: number;
  /** 时间格总数（该周可用）。 */
  slotCount: number;
  /** 该周剩余空格数（可能为负，表示常规课时已超排）。 */
  slack: number;
  /** 该周需要留给走班组的格数。 */
  need: number;
  /** 常规课时 + 走班组需求 − 时间格；> 0 表示这一周无论如何都排不下。 */
  overflow: number;
}

export interface ElectiveSlackReport {
  rows: ElectiveSlackRow[];
  /** slack === 0：没有任何空位，走班组必然排不进。 */
  blocked: ElectiveSlackRow[];
  /** 0 < slack < need：有空位但不够，可能排不满。 */
  tight: ElectiveSlackRow[];
  /** 常规课时 + 走班组需求 > 时间格：算术上就排不下。 */
  overfull: ElectiveSlackRow[];
}

function loadInWeek(plans: SchoolData['coursePlans'], parity: 'odd' | 'even'): number {
  return plans.reduce((sum, plan) => {
    const weeks = plan.weeks ?? 'all';
    if (weeks !== 'all' && weeks !== parity) return sum;
    return sum + Number(plan.weeklyPeriods || 0);
  }, 0);
}

export function electiveSlack(data: SchoolData): ElectiveSlackReport {
  const slotCount = data.timeSlots.length;
  const groups = data.electiveGroups ?? [];
  const rows: ElectiveSlackRow[] = [];
  if (groups.length === 0 || slotCount === 0) return { rows, blocked: [], tight: [], overfull: [] };

  for (const klass of data.classes) {
    const needed = groups
      .filter((group) => group.classIds.includes(klass.id))
      .reduce((sum, group) => sum + Number(group.weeklyPeriods || 0), 0);
    if (needed === 0) continue;
    const plans = data.coursePlans.filter((plan) => plan.classId === klass.id);
    for (const [parity, flag] of [['单周', 'odd'], ['双周', 'even']] as const) {
      const load = loadInWeek(plans, flag);
      // 走班组不占「教学计划课时」，但它确实要占一格：40 节课 + 1 节班会 = 41 > 40。
      // 用户以前只看到「没有空位」，看不出是"常规课时刚好把格子占满"。
      rows.push({
        classId: klass.id,
        className: klass.name,
        parity,
        load,
        slotCount,
        slack: slotCount - load,
        need: needed,
        overflow: load + needed - slotCount,
      });
    }
  }

  // slack === 0：一格不剩，走班组必然排不进。
  // overflow > 0 是更强的结论：常规课时 + 走班组已经超过时间格数，
  // 必须先减课时或加时间格，改走班组设置也没用。
  const blocked = rows.filter((row) => row.slack === 0);
  const tight = rows.filter((row) => row.slack > 0 && row.slack < row.need);
  const overfull = rows.filter((row) => row.overflow > 0);
  return { rows, blocked, tight, overfull };
}

/**
 * 把报告转成可以直接展示给用户的中文提示；无问题时返回空数组。
 *
 * 两种情况都要说清数字：
 * - slack === 0（课时正好占满）：没有空位，但余量本身够；
 * - slack > 0 但 load + need > slotCount：算术上就排不下，必须减课时或加格。
 */
export function electiveSlackMessages(data: SchoolData): string[] {
  const { overfull } = electiveSlack(data);
  if (overfull.length === 0) return [];
  const classesOf = (rows: ElectiveSlackRow[]) => Array.from(new Set(rows.map((row) => row.className)));
  const listOf = (names: string[]) =>
    names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 个班' : '');
  const zeroSlack = overfull.filter((row) => row.slack === 0);
  if (zeroSlack.length > 0) {
    return [
      listOf(classesOf(zeroSlack)) +
        ' 的单/双周课时已经占满全部时间格（' + zeroSlack[0].load + ' 节 / ' + zeroSlack[0].slotCount + ' 格），' +
        '没有空位排班会/合班/拆班这类走班组。' +
        '请减少这些班的教学计划课时、增加时间段，或给走班组设「固定时间」把它直接钉在某一格。',
    ];
  }
  const worst = overfull.slice().sort((a, b) => b.overflow - a.overflow)[0];
  return [
    listOf(classesOf(overfull)) +
      ' 的教学计划课时 + 走班组需求已经超过时间格：' +
      worst.className + ' ' + worst.parity + ' 排 ' + worst.load + ' 节 + 走班 ' + worst.need +
      ' 格 > ' + worst.slotCount + ' 格，超出 ' + worst.overflow + ' 节。' +
      '请先把这些班的课时减掉 ' + worst.overflow + ' 节，或增加时间格。',
  ];
}
