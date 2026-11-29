const test = require('node:test');
const assert = require('node:assert/strict');
const { validateData, sanitizeOrphanReferences } = require('../server/api/api.cjs');

test('API rejects invalid timetable references before persistence', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1, fixedSlotId: 'missing-slot' }],
  };
  assert.match(validateData(data), /不存在的固定时间/);
});

test('API accepts week parity plans and rejects unknown week types', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1, weeks: 'odd' }],
  };
  assert.equal(validateData(data), null);
  data.coursePlans[0].weeks = 'weekly';
  assert.match(validateData(data), /周次无效/);
});

test('API validates the semester date range', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1 }],
  };
  assert.equal(validateData(data), null);
  data.semester = { startDate: '2026-09-01', endDate: '2027-01-18' };
  assert.equal(validateData(data), null);
  data.semester.startDate = '2026-9-1';
  assert.match(validateData(data), /学期日期格式/);
  data.semester = { startDate: '2026-02-30', endDate: '2026-03-01' };
  assert.match(validateData(data), /学期日期格式/);
  data.semester = { startDate: '2026-09-10', endDate: '2026-09-01' };
  assert.match(validateData(data), /不能晚于/);
});

test('API validates slot kinds and start times', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [{ id: 'slot-1', day: 1, period: 1, kind: 'morning', start: '07:40', duration: 20 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1, kind: 'morning' }],
  };
  assert.equal(validateData(data), null);
  data.timeSlots[0].kind = 'dawn';
  assert.match(validateData(data), /时段类型无效/);
  data.timeSlots[0].kind = 'morning';
  data.timeSlots[0].start = '7点40';
  assert.match(validateData(data), /开始时间无效/);
  data.timeSlots[0].start = '07:40';
  data.coursePlans[0].kind = 'weekly';
  assert.match(validateData(data), /时段类型无效/);
});

test('API validates elective groups', () => {
  const data = {
    classes: [{ id: 'c1' }, { id: 'c2' }], teachers: [{ id: 't1' }, { id: 't2' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1 }],
    electiveGroups: [{
      id: 'g1', name: '分层', subjectId: 's1', weeklyPeriods: 2, classIds: ['c1', 'c2'],
      blocks: [{ id: 'b1', teacherId: 't1' }, { id: 'b2', teacherId: 't2' }],
    }],
  };
  assert.equal(validateData(data), null);
  data.electiveGroups[0].blocks[1].teacherId = 'missing-teacher';
  assert.match(validateData(data), /并行班引用了不存在的教师/);
  data.electiveGroups[0].blocks[1].teacherId = 't2';
  data.electiveGroups[0].classIds = [];
  assert.match(validateData(data), /至少需要一个班级/);
});

test('API validates date adjustments before persistence', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1 }],
    candidate: { entries: [{ id: 'e1', classId: 'c1', teacherId: 't1', roomId: 'r1', slotId: 'slot-1' }] },
    adjustments: [{
      id: 'a1', date: '2026-10-19', type: 'substitute', slotId: 'slot-1', classId: 'c1',
      originalEntryId: 'e1', substituteTeacherId: 'missing-teacher', createdAt: '2026-10-18T00:00:00.000Z', status: 'active',
    }],
  };
  const substituteMessage = validateData(data);
  assert.match(substituteMessage, /代课教师.*不存在/);
  assert.doesNotMatch(substituteMessage, /missing-teacher/);
  data.adjustments[0].substituteTeacherId = 't1';
  data.adjustments[0].date = '2026/10/19';
  assert.match(validateData(data), /日期无效/);
  data.adjustments[0].date = '2026-10-19';
  data.adjustments[0].type = 'move';
  data.adjustments[0].targetSlotId = 'missing-slot';
  assert.match(validateData(data), /调课目标.*无效/);
});

test('API accepts a cross-date swap adjustment and validates its target', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [
      { id: 'slot-1', day: 1, period: 1 },
      { id: 'slot-2', day: 2, period: 1 },
    ],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 2 }],
    candidate: { entries: [
      { id: 'e1', classId: 'c1', teacherId: 't1', roomId: 'r1', slotId: 'slot-1' },
      { id: 'e2', classId: 'c1', teacherId: 't1', roomId: 'r1', slotId: 'slot-2' },
    ] },
    adjustments: [{
      id: 'a1', date: '2026-10-19', type: 'swap', slotId: 'slot-1', classId: 'c1',
      originalEntryId: 'e1', targetDate: '2026-10-20', targetSlotId: 'slot-2', targetEntryId: 'e2',
      createdAt: '2026-10-18T00:00:00.000Z', status: 'active',
    }],
  };
  assert.equal(validateData(data), null);
  data.adjustments[0].targetDate = '2026/10/20';
  assert.match(validateData(data), /对调目标日期无效/);
  data.adjustments[0].targetDate = '2026-10-20';
  data.adjustments[0].targetEntryId = 'missing-entry';
  assert.match(validateData(data), /对调课程不存在/);
  data.adjustments[0].targetEntryId = 'e1';
  assert.match(validateData(data), /对调课程与目标时间不一致/);
});

test('API rejects a teacher assigned outside their bound classes', () => {
  const data = {
    classes: [{ id: 'c1', name: '一班' }, { id: 'c2', name: '二班' }],
    teachers: [{ id: 't1', name: '王老师', classes: '一班' }],
    subjects: [{ id: 's1', name: '数学' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1 }],
  };
  assert.equal(validateData(data), null);
  data.coursePlans[0].classId = 'c2';
  const message = validateData(data);
  assert.match(message, /不负责班级/);
  assert.match(message, /王老师/);
  assert.match(message, /二班/);
  assert.doesNotMatch(message, /teacher-|plan-/);
  data.coursePlans[0].classId = 'c1';
  data.teachers[0].classes = '三班';
  assert.match(validateData(data), /负责班级.*不存在/);
});

test('API enforces the homeroom teacher class lesson and subject exemption', () => {
  const data = {
    classes: [{ id: 'c1', name: '一班', homeroomTeacherId: 't1' }],
    teachers: [
      { id: 't1', name: '王老师', classes: '一班', subject: '数学' },
      { id: 't2', name: '李老师' },
    ],
    subjects: [{ id: 's1', name: '数学' }, { id: 's2', name: '英语' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't2', subjectId: 's1', weeklyPeriods: 1 }],
  };
  assert.match(validateData(data), /必须在本班/);
  data.coursePlans[0].subjectId = 's2';
  assert.equal(validateData(data), null);
  data.coursePlans[0].teacherId = 't1';
  assert.equal(validateData(data), null);
});

test('API allows a teaching plan without a fixed teacher', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: '', subjectId: 's1', weeklyPeriods: 1 }],
    candidate: { entries: [{ id: 'e1', classId: 'c1', teacherId: '', roomId: 'r1', slotId: 'slot-1' }] },
  };
  assert.equal(validateData(data), null);
});

test('API accepts study/aftercare kinds and validates soft constraints', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [{ id: 'slot-1', day: 1, period: 1, kind: 'aftercare' }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: '', subjectId: 's1', weeklyPeriods: 1, kind: 'aftercare' }],
    softConstraints: [{ kind: 'CLASS_GAPS', weight: 3 }],
  };
  assert.equal(validateData(data), null);
  data.coursePlans[0].kind = 'study';
  assert.equal(validateData(data), null);
  data.coursePlans[0].kind = 'afterschool';
  assert.match(validateData(data), /时段类型无效/);
  data.coursePlans[0].kind = 'regular';
  data.softConstraints = [{ kind: 'CLASS_GAPS', weight: -1 }];
  assert.match(validateData(data), /权重必须在 0–5/);
  data.softConstraints = [{ kind: 'NOPE', weight: 1 }];
  assert.match(validateData(data), /软约束类型无效/);
  data.softConstraints = [{ kind: 'CLASS_GAPS', weight: 1 }, { kind: 'CLASS_GAPS', weight: 2 }];
  assert.match(validateData(data), /软约束类型重复/);
});

test('orphan cleanup drops deleted class names from teacher bindings', () => {
  const data = {
    classes: [{ id: 'c1', name: '一班' }],
    teachers: [{ id: 't1', name: '王老师', classes: '一班、二班' }],
    subjects: [], rooms: [], timeSlots: [], coursePlans: [],
  };
  sanitizeOrphanReferences(data);
  assert.equal(data.teachers[0].classes, '一班');
});

test('orphaned adjustment and lesson-log references are pruned before save', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [],
    adjustments: [
      { id: 'a1', classId: 'c1', slotId: 'missing', status: 'active' },
      { id: 'a2', classId: 'c1', slotId: 'slot-1', status: 'active' },
    ],
    lessonLogs: [{ id: 'l1', classId: 'c1', slotId: 'missing', teacherId: 't1', originalTeacherId: 't1', subjectId: 's1' }],
  };
  sanitizeOrphanReferences(data);
  assert.deepEqual(data.adjustments.map((item) => item.id), ['a2']);
  assert.equal(data.lessonLogs.length, 0);
});

test('API validates per-occurrence fixed slots, consecutive runs and pair groups', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }], subjects: [{ id: 's1' }],
    rooms: [{ id: 'r1', capacity: 30 }],
    timeSlots: [
      { id: 'slot-1', day: 1, period: 1 },
      { id: 'slot-2', day: 1, period: 2 },
    ],
    coursePlans: [{
      id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 2,
      fixedSlotIds: ['slot-1'], consecutive: 2,
    }],
  };
  assert.equal(validateData(data), null);
  data.coursePlans[0].fixedSlotIds = ['missing'];
  assert.match(validateData(data), /不存在的固定时间/);
  data.coursePlans[0].fixedSlotIds = ['slot-1', 'slot-1'];
  assert.match(validateData(data), /固定时间重复/);
  data.coursePlans[0].fixedSlotIds = ['slot-1', 'slot-2'];
  data.coursePlans[0].weeklyPeriods = 1;
  assert.match(validateData(data), /超过周课时/);
  data.coursePlans[0].weeklyPeriods = 2;
  data.coursePlans[0].fixedSlotIds = [];
  data.coursePlans[0].consecutive = 9;
  assert.match(validateData(data), /连堂节数/);
  data.coursePlans[0].consecutive = 2;
  data.coursePlans.push({
    id: 'p2', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1, weeks: 'odd', pairId: 'g1',
  });
  data.coursePlans.push({
    id: 'p3', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1, weeks: 'odd', pairId: 'g1',
  });
  assert.match(validateData(data), /周次重叠/);
});

test('API accepts subject time preferences and the new soft objective', () => {
  const data = {
    classes: [{ id: 'c1' }], teachers: [{ id: 't1' }],
    subjects: [{ id: 's1', name: '数学', preference: 'morning' }],
    rooms: [{ id: 'r1', capacity: 30 }], timeSlots: [{ id: 'slot-1', day: 1, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 1 }],
    softConstraints: [{ kind: 'SUBJECT_TIME_PREFERENCE', weight: 2 }],
  };
  assert.equal(validateData(data), null);
  data.subjects[0].preference = 'evening';
  assert.match(validateData(data), /时段偏好无效/);
});

test('已撤销的调代课记录不再参与课表引用校验', () => {
  // 撤销 = 不再作用于课表。它的原条目在候选课表被清空后就不存在了，
  // 若继续校验会让工作区永远保存失败（真实现场就是「数据改成 v5 后保存失败」）。
  const data = {
    classes: [{ id: 'c1', name: '一班' }], teachers: [{ id: 't1', name: '王老师' }],
    subjects: [{ id: 's1', name: '数学' }],
    rooms: [{ id: 'r1', name: '教室', capacity: 30 }],
    timeSlots: [{ id: 'slot-1', day: 1, period: 1 }, { id: 'slot-2', day: 2, period: 1 }],
    coursePlans: [{ id: 'p1', classId: 'c1', teacherId: 't1', subjectId: 's1', weeklyPeriods: 2 }],
    candidate: { entries: [] },
    adjustments: [{
      id: 'a1', date: '2026-10-19', type: 'swap', slotId: 'slot-1', classId: 'c1',
      originalEntryId: 'gone-1', targetDate: '2026-10-20', targetSlotId: 'slot-2', targetEntryId: 'gone-2',
      createdAt: '2026-10-18T00:00:00.000Z', status: 'revoked',
    }],
  };
  assert.equal(validateData(data), null, '撤销的记录不该阻止保存');
  // 同一份记录改成 active 就必须重新被拦住。
  data.adjustments[0].status = 'active';
  assert.match(validateData(data), /对调课程不存在/);
  // 状态本身仍然要校验。
  data.adjustments[0].status = 'unknown';
  assert.match(validateData(data), /状态无效/);
});

test('删除被走班组引用的班级/教师后，sanitize 会修掉引用而不是让保存永远失败', () => {
  const { validateData, sanitizeOrphanReferences } = require('../server/api/api.cjs');
  const base = () => ({
    school: { id: 's', name: 'x' },
    classes: [{ id: 'c1', name: '一班', size: 40 }, { id: 'c2', name: '二班', size: 40 }],
    teachers: [{ id: 't1', name: '王老师' }, { id: 't2', name: '李老师' }],
    subjects: [{ id: 's1', name: '班会' }, { id: 's2', name: '地理选' }],
    rooms: [{ id: 'r1', name: '教室', capacity: 45, type: '普通教室' }],
    timeSlots: [{ id: 'sl1', day: 4, period: 7, label: '周四 第7节' }],
    coursePlans: [],
    electiveGroups: [{
      id: 'g1', name: '班会', subjectId: 's1', weeklyPeriods: 1,
      classIds: ['c1', 'c2'], fixedSlotIds: ['sl1'],
      blocks: [{ id: 'b1', name: '班会', teacherId: 't1' }],
    }],
    unavailableSlots: [],
    candidate: { entries: [] },
    published: { entries: [] },
  });

  // 删掉一个参与班级：组内班级收缩，其余保留。
  const removeClass = base();
  removeClass.classes = removeClass.classes.filter((k) => k.id !== 'c2');
  assert.match(validateData(removeClass), /不存在的班级/);
  const fixedClass = sanitizeOrphanReferences(removeClass);
  assert.equal(validateData(fixedClass), null);
  assert.deepEqual(fixedClass.electiveGroups[0].classIds, ['c1']);

  // 删掉并行班教师：这组已经没人教了，整组删除。
  const removeTeacher = base();
  removeTeacher.teachers = removeTeacher.teachers.filter((t) => t.id !== 't1');
  assert.match(validateData(removeTeacher), /不存在的教师/);
  const fixedTeacher = sanitizeOrphanReferences(removeTeacher);
  assert.equal(validateData(fixedTeacher), null);
  assert.equal(fixedTeacher.electiveGroups.length, 0);

  // 删掉固定时段：只丢那一条固定，组本身保留。
  const removeSlot = base();
  removeSlot.timeSlots = [{ id: 'sl2', day: 1, period: 1, label: '周一 第1节' }];
  assert.match(validateData(removeSlot), /不存在的固定时间/);
  const fixedSlot = sanitizeOrphanReferences(removeSlot);
  assert.equal(validateData(fixedSlot), null);
  assert.deepEqual(fixedSlot.electiveGroups[0].fixedSlotIds, []);

  // 并行班学科被删：退回组学科，而不是让整组报错。
  const removeBlockSubject = base();
  removeBlockSubject.electiveGroups[0].blocks = [{ id: 'b1', name: '地理', teacherId: 't1', subjectId: 's2' }];
  removeBlockSubject.subjects = [{ id: 's1', name: '班会' }];
  assert.match(validateData(removeBlockSubject), /不存在的学科/);
  const fixedBlock = sanitizeOrphanReferences(removeBlockSubject);
  assert.equal(validateData(fixedBlock), null);
  assert.equal(fixedBlock.electiveGroups[0].blocks[0].subjectId, undefined);

  // 干净数据不被改动。
  const clean = base();
  const untouched = sanitizeOrphanReferences(clean);
  assert.deepEqual(untouched.electiveGroups, base().electiveGroups);
});
