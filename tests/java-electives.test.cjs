const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { solve } = require('./java-solver-helper.cjs');

const demo = JSON.parse(fs.readFileSync('database/seeds/demo.json', 'utf8'));

function baseData() {
  return {
    ...demo,
    classes: [
      ...demo.classes,
      { id: 'class-4', name: '八年级2班', size: 40 },
    ],
    teachers: [
      ...demo.teachers,
      { id: 'teacher-physics', name: '赵老师' },
      { id: 'teacher-history', name: '钱老师' },
      { id: 'teacher-geo', name: '孙老师' },
    ],
  };
}

function run(input, overrides = {}) {
  const payload = {
    ...input,
    protocolVersion: '1.0',
    dataSnapshotVersion: 'elective-test',
    hardConstraints: [],
    softConstraints: [],
    unavailableSlots: [],
    lockedEntries: [],
    rules: [],
    timeLimitSeconds: 10,
    stagnationSeconds: 2,
    randomSeed: 3,
    ...overrides,
  };
  const result = solve(payload);
  assert.equal(result.status, 0, result.stderr || 'Java solver process failed');
  return JSON.parse(result.stdout);
}

function group(id, classIds, teachers, weeklyPeriods = 2) {
  return {
    id,
    name: id,
    subjectId: 'subject-math',
    weeklyPeriods,
    classIds,
    blocks: teachers.map((teacherId, index) => ({
      id: id + '-block-' + index,
      name: '分层' + String.fromCharCode(65 + index),
      teacherId,
      roomType: '普通教室',
    })),
  };
}

function regularPlans() {
  return ['class-1', 'class-2', 'class-3', 'class-4'].map((classId, index) => ({
    id: 'plan-' + classId,
    classId,
    subjectId: 'subject-english',
    teacherId: 'teacher-english',
    weeklyPeriods: 1,
  }));
}

test('two elective groups with three parallel blocks are scheduled together', () => {
  const data = baseData();
  const groups = [
    group('g1', ['class-1', 'class-2'], ['teacher-math', 'teacher-chinese', 'teacher-english']),
    group('g2', ['class-3', 'class-4'], ['teacher-physics', 'teacher-history', 'teacher-geo']),
  ];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups });
  assert.equal(output.hasFeasibleSolution, true, output.explanation);
  const groupEntries = output.entries.filter((entry) => entry.groupId);
  assert.equal(groupEntries.length, 2 * 3 * 2);

  for (const id of ['g1', 'g2']) {
    const entries = groupEntries.filter((entry) => entry.groupId === id);
    const bySlot = new Map();
    for (const entry of entries) bySlot.set(entry.slotId, (bySlot.get(entry.slotId) ?? 0) + 1);
    assert.equal(bySlot.size, 2);
    for (const count of bySlot.values()) assert.equal(count, 3);
    for (const entry of entries) assert.ok(entry.blockId);
  }
});

test('member classes are released in the elective slot', () => {
  const data = baseData();
  const groups = [group('g1', ['class-1', 'class-2'], ['teacher-math', 'teacher-chinese', 'teacher-english'])];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups });
  assert.equal(output.hasFeasibleSolution, true, output.explanation);
  const electiveSlots = new Set(output.entries.filter((entry) => entry.groupId === 'g1').map((entry) => entry.slotId));
  const memberClasses = new Set(['class-1', 'class-2']);
  const violations = output.entries.filter(
    (entry) => !entry.groupId && memberClasses.has(entry.classId) && electiveSlots.has(entry.slotId),
  );
  assert.equal(violations.length, 0, 'member classes must not have regular lessons in elective slots');
});

test('a group with a duplicated block teacher cannot be fully scheduled', () => {
  const data = baseData();
  const groups = [group('g1', ['class-1', 'class-2'], ['teacher-math', 'teacher-math', 'teacher-chinese'])];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups }, { timeLimitSeconds: 4 });
  assert.equal(output.hasFeasibleSolution, false);
  const placed = output.entries.filter((entry) => entry.groupId === 'g1').length;
  assert.ok(placed < 2 * 3, 'cannot place both lessons with a duplicated teacher');
});

test('a group larger than the room count cannot be fully scheduled', () => {
  // Four parallel blocks, three rooms: the fourth block never finds a room.
  const data = baseData();
  const groups = [
    group('g1', ['class-1', 'class-2'], ['teacher-math', 'teacher-chinese', 'teacher-english', 'teacher-physics'], 1),
  ];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups }, { timeLimitSeconds: 4 });
  assert.equal(output.hasFeasibleSolution, false);
  assert.equal(output.entries.filter((entry) => entry.groupId === 'g1').length, 0);
});

test('a group lesson pinned to a slot lands exactly there', () => {
  const data = baseData();
  const pinnedSlot = 'thu-2';
  assert.ok(data.timeSlots.some((slot) => slot.id === pinnedSlot), 'demo 数据应包含周四第2节');
  const groups = [{
    ...group('g1', ['class-1', 'class-2'], ['teacher-math', 'teacher-chinese'], 1),
    fixedSlotIds: [pinnedSlot],
  }];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups });
  assert.equal(output.hasFeasibleSolution, true, output.explanation);
  const entries = output.entries.filter((entry) => entry.groupId === 'g1');
  assert.equal(entries.length, 2);
  assert.deepEqual(Array.from(new Set(entries.map((entry) => entry.slotId))), [pinnedSlot]);
});

test('pinned group slots are reserved so regular lessons cannot take them', () => {
  const data = baseData();
  const pinnedSlot = 'thu-2';
  // 给每班排满到只剩一格，只有固定的那一格能放下走班组。
  const plans = ['class-1', 'class-2'].flatMap((classId, index) => ({
    id: 'plan-' + classId,
    classId,
    subjectId: 'subject-english',
    teacherId: index === 0 ? 'teacher-english' : 'teacher-math',
    weeklyPeriods: 1,
  }));
  const groups = [{
    ...group('g1', ['class-1', 'class-2'], ['teacher-chinese', 'teacher-history'], 1),
    fixedSlotIds: [pinnedSlot],
  }];
  const output = run({ ...data, coursePlans: plans, electiveGroups: groups });
  const electiveSlots = new Set(output.entries.filter((entry) => entry.groupId === 'g1').map((entry) => entry.slotId));
  assert.deepEqual(Array.from(electiveSlots), [pinnedSlot]);
  const stolen = output.entries.filter((entry) => !entry.groupId && entry.slotId === pinnedSlot
    && ['class-1', 'class-2'].includes(entry.classId));
  assert.equal(stolen.length, 0, '固定给走班组的时段不能排常规课');
});

test('two parallel blocks may teach different subjects (拆班不同学科)', () => {
  const data = baseData();
  const groups = [{
    id: 'g1',
    name: '政治选/地理选',
    subjectId: 'subject-math',
    weeklyPeriods: 1,
    classIds: ['class-1'],
    blocks: [
      { id: 'g1-b1', name: '政治', teacherId: 'teacher-math', roomType: '普通教室', subjectId: 'subject-english' },
      { id: 'g1-b2', name: '地理', teacherId: 'teacher-chinese', roomType: '普通教室' },
    ],
  }];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups });
  assert.equal(output.hasFeasibleSolution, true, output.explanation);
  const entries = output.entries.filter((entry) => entry.groupId === 'g1');
  assert.equal(entries.length, 2);
  const byBlock = new Map(entries.map((entry) => [entry.blockId, entry]));
  // 显式学科按并行班写入输出；留空的沿用走班组学科。
  assert.equal(byBlock.get('g1-b1').subjectId, 'subject-english');
  assert.equal(byBlock.get('g1-b2').subjectId, 'subject-math');
  assert.equal(byBlock.get('g1-b1').slotId, byBlock.get('g1-b2').slotId);
});

test('a fixed group slot that does not exist is rejected', () => {
  const data = baseData();
  const groups = [{ ...group('g1', ['class-1'], ['teacher-math'], 1), fixedSlotIds: ['nope'] }];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups }, { timeLimitSeconds: 2 });
  assert.equal(output.hasFeasibleSolution, false);
  assert.ok(output.hardConstraintViolations.some((item) => item.includes('不存在的固定时间')));
});

test('invalid elective group input is rejected with a clear violation', () => {
  const data = baseData();
  const groups = [{ id: 'g1', subjectId: 'subject-math', weeklyPeriods: 1, classIds: ['missing-class'], blocks: [] }];
  const output = run({ ...data, coursePlans: regularPlans(), electiveGroups: groups }, { timeLimitSeconds: 2 });
  assert.equal(output.hasFeasibleSolution, false);
  assert.ok(output.hardConstraintViolations.some((item) => item.includes('走班组 g1')));
});
