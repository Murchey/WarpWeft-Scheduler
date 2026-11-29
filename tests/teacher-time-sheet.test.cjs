const test = require('node:test');
const assert = require('node:assert/strict');

async function load() {
  return import('../packages/import-export/src.ts');
}

test('星期可以一次写多个：周一、周三 与 周一;周三、1,3 等价', async () => {
  const { parseDayList } = await load();
  assert.deepEqual(parseDayList('周一、周三'), [1, 3]);
  assert.deepEqual(parseDayList('周一;周三'), [1, 3]);
  assert.deepEqual(parseDayList('1,3'), [1, 3]);
  assert.deepEqual(parseDayList('周一至周三'), [1, 2, 3]);
  assert.deepEqual(parseDayList('星期天'), [7]);
  assert.deepEqual(parseDayList('瞎写'), []);
});

test('节次支持区间，带空格也不会静默只取首末两节', async () => {
  const { parsePeriodList } = await load();
  assert.deepEqual(parsePeriodList('1-4'), [1, 2, 3, 4]);
  assert.deepEqual(parsePeriodList('1 - 4'), [1, 2, 3, 4]);
  assert.deepEqual(parsePeriodList('第1-4节'), [1, 2, 3, 4]);
  assert.deepEqual(parsePeriodList('1-2;5-6'), [1, 2, 5, 6]);
  assert.deepEqual(parsePeriodList('5;6;7;8'), [5, 6, 7, 8]);
  // 旧实现：'1 - 4' 被空格切分后只剩 1 和 4。
  assert.notDeepEqual(parsePeriodList('1 - 4'), [1, 4]);
});

test('一行多天 + 区间：周一、周三 | 5-8 生成 8 条不可用记录', async () => {
  const { parseTeacherTimeRow } = await load();
  const { entries, problems } = parseTeacherTimeRow('周一、周三', '5-8');
  assert.deepEqual(problems, []);
  assert.deepEqual(entries, [
    { day: 1, periods: [5, 6, 7, 8] },
    { day: 3, periods: [5, 6, 7, 8] },
  ]);
  const total = entries.reduce((sum, entry) => sum + entry.periods.length, 0);
  assert.equal(total, 8);
});

test('不同天不同节次：周一:1-2；周三:5-6', async () => {
  const { parseTeacherTimeRow } = await load();
  const { entries, problems } = parseTeacherTimeRow('周一:1-2；周三:5-6', '');
  assert.deepEqual(problems, []);
  assert.deepEqual(entries, [
    { day: 1, periods: [1, 2] },
    { day: 3, periods: [5, 6] },
  ]);
});

test('旧格式（单天 + 分号节次）行为完全不变', async () => {
  const { parseTeacherTimeRow } = await load();
  assert.deepEqual(parseTeacherTimeRow('周一', '1;2'), {
    entries: [{ day: 1, periods: [1, 2] }],
    problems: [],
  });
  assert.deepEqual(parseTeacherTimeRow('星期二', '1；2'), {
    entries: [{ day: 2, periods: [1, 2] }],
    problems: [],
  });
});

test('无法识别的星期或节次会被报出来，而不是静默丢弃', async () => {
  const { parseTeacherTimeRow } = await load();
  const bad = parseTeacherTimeRow('随便', '1;2');
  assert.equal(bad.entries.length, 0);
  assert.match(bad.problems.join('；'), /无法识别的星期/);

  const badPeriod = parseTeacherTimeRow('周一', '下午');
  assert.equal(badPeriod.entries.length, 0);
  assert.match(badPeriod.problems.join('；'), /无法识别的节次/);
});

test('模板导出把同一组节次的星期合并成一行', async () => {
  const { teacherTimeRowsOf, formatDayList, formatPeriodList } = await load();
  const slotById = new Map([
    ['m1', { id: 'm1', day: 1, period: 1 }],
    ['m2', { id: 'm2', day: 1, period: 2 }],
    ['w1', { id: 'w1', day: 3, period: 1 }],
    ['w2', { id: 'w2', day: 3, period: 2 }],
    ['f5', { id: 'f5', day: 5, period: 5 }],
  ]);
  const teacherById = new Map([['t1', { id: 't1', name: '王老师' }]]);
  const rows = teacherTimeRowsOf(
    [
      { teacherId: 't1', slotId: 'm1' },
      { teacherId: 't1', slotId: 'm2' },
      { teacherId: 't1', slotId: 'w1' },
      { teacherId: 't1', slotId: 'w2' },
      { teacherId: 't1', slotId: 'f5' },
    ],
    slotById,
    teacherById,
  );
  // 周一/周三节次相同 -> 一行；周五单独一行。
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { name: '王老师', days: [1, 3], periods: [1, 2] });
  assert.deepEqual(rows[1], { name: '王老师', days: [5], periods: [5] });
  assert.equal(formatDayList([1, 3]), '周一、周三');
  assert.equal(formatPeriodList([1, 2, 3, 4]), '1-4');
  assert.equal(formatPeriodList([1, 2, 5]), '1-2;5');
});
