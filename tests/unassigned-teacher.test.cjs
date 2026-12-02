const test = require('node:test');
const assert = require('node:assert/strict');

async function load() {
  return import('../apps/renderer/src/unassignedTeacher.ts');
}

function output(entries) {
  return {
    protocolVersion: '1.0',
    status: 'COMPLETED',
    entries,
    hardConstraintViolations: [],
    softScore: 0,
    scoreBreakdown: {},
    unsatisfiedRules: [],
    explanation: '',
    elapsedMs: 1,
    hasFeasibleSolution: true,
  };
}

test('未指定教师的计划用独立的合成教师 id', async () => {
  const { solverTeacherId, UNASSIGNED_TEACHER_PREFIX } = await load();
  assert.equal(solverTeacherId({ id: 'p1', teacherId: 't1' }), 't1');
  assert.equal(solverTeacherId({ id: 'p1', teacherId: '' }), UNASSIGNED_TEACHER_PREFIX + 'p1');
  assert.equal(solverTeacherId({ id: 'p1', teacherId: '   ' }), UNASSIGNED_TEACHER_PREFIX + 'p1');
  // 两份空教师计划必须得到不同 id，否则求解器会把它们当成同一位老师。
  assert.notEqual(
    solverTeacherId({ id: 'p1', teacherId: '' }),
    solverTeacherId({ id: 'p2', teacherId: '' }),
  );
});

test('求解结果回填时清空合成教师，真实教师不动', async () => {
  const { restoreUnassignedTeachers, UNASSIGNED_TEACHER_PREFIX } = await load();
  const restored = restoreUnassignedTeachers(output([
    { id: 'e1', teacherId: UNASSIGNED_TEACHER_PREFIX + 'p1' },
    { id: 'e2', teacherId: 't1' },
  ]));
  assert.equal(restored.entries[0].teacherId, '');
  assert.equal(restored.entries[1].teacherId, 't1');
});

test('读回旧数据时清掉残留的合成教师 id', async () => {
  const { normalizeStoredData, UNASSIGNED_TEACHER_PREFIX } = await load();
  const raw = {
    school: { id: 's', name: 'x' },
    classes: [], teachers: [], subjects: [], rooms: [], timeSlots: [], coursePlans: [],
    candidate: output([{ id: 'e1', classId: 'c1', teacherId: UNASSIGNED_TEACHER_PREFIX + 'p1' }]),
    published: null,
  };
  const normalized = normalizeStoredData(raw);
  assert.equal(normalized.candidate.entries[0].teacherId, '');
  // 没有残留时原对象直接返回，避免每次加载都重建大对象。
  const clean = { ...raw, candidate: output([{ id: 'e1', teacherId: 't1' }]) };
  assert.equal(normalizeStoredData(clean), clean);
});
