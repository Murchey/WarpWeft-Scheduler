const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { openDatabase } = require('./database.cjs');
const { openProjectStore, ProjectError } = require('./projects.cjs');
const { encodeSnapshot, decodeSnapshot, isZipBuffer } = require('./projectSnapshot.cjs');
const { SessionStore, UserStore, publicUser } = require('./auth.cjs');
const { AuditLog } = require('./audit.cjs');
const SCHEMA = require('../../data-schema.json');
const PKG = require('../../package.json');
const {
  loadConfig,
  normalizeIp,
  isLoopbackIp,
  forwardedClientIp,
  ipAllowed,
  normalizeConfig,
  saveConfig,
} = require('./server-config.cjs');

const MAX_BODY = 5 * 1024 * 1024;
const MAX_JOBS = 100;
const SLOT_KIND_VALUES = ['morning', 'regular', 'study', 'aftercare', 'evening', 'makeup'];
const SOFT_RULE_KINDS = ['SUBJECT_DISTRIBUTION', 'TEACHER_CONTINUOUS', 'TEACHER_GAPS', 'TEACHER_WORKLOAD_BALANCE', 'CLASS_GAPS', 'SUBJECT_TIME_PREFERENCE'];
const MAX_LOGS = 500;
/** 只读监控接口：不登记到「已连接电脑」配额（见 createServer 内的 touchClient 调用）。 */
const NO_ADMISSION_PATHS = new Set(['/api/health', '/api/server/stats', '/api/server/overview', '/api/server/logs']);
const CLIENT_TTL_MS = 90_000;
const CLIENT_PRUNE_MS = 30_000;
const MAX_LONG_JOBS = 20;
const LONG_JOB_MIN_SECONDS = 60;
const LONG_JOB_MAX_SECONDS = 6 * 60 * 60;
const LONG_JOB_MAX_STAGNATION = 60 * 60;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Client-Id, Authorization');
  res.setHeader('Cache-Control', 'no-store');
}

function send(res, status, payload) {
  if (res.writableEnded) return;
  cors(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function fail(res, status, error, code, extra = {}) {
  send(res, status, { error, code, ...extra });
}

/** 返回二进制下载（工程包 .zip）。中文文件名按 RFC 5987 编码，另给 ASCII 兜底。 */
function sendBinary(res, buffer, filename, contentType = 'application/zip') {
  if (res.writableEnded) return;
  cors(res);
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '') || 'workspace.zip';
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename),
  );
  res.setHeader('Content-Length', String(buffer.length));
  res.end(buffer);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const error = new Error('请求体过大');
        error.statusCode = 413;
        error.code = 'PAYLOAD_TOO_LARGE';
        reject(error);
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/** 二进制请求体（导入 .zip 工程包）。文本接口仍用 readBody，避免破坏 UTF-8 拼接。 */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const error = new Error('请求体过大');
        error.statusCode = 413;
        error.code = 'PAYLOAD_TOO_LARGE';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Drop date-level records whose referenced resource was removed. This keeps
 * deleting a time slot / class / teacher / room from turning every later save
 * into a hard validation error about a stale adjustment.
 */
function sanitizeOrphanReferences(data) {
  if (!data || typeof data !== 'object') return data;
  const classIds = new Set(Array.isArray(data.classes) ? data.classes.map((item) => item.id) : []);
  const teacherIds = new Set(Array.isArray(data.teachers) ? data.teachers.map((item) => item.id) : []);
  const subjectIds = new Set(Array.isArray(data.subjects) ? data.subjects.map((item) => item.id) : []);
  const roomIds = new Set(Array.isArray(data.rooms) ? data.rooms.map((item) => item.id) : []);
  const slotIds = new Set(Array.isArray(data.timeSlots) ? data.timeSlots.map((item) => item.id) : []);
  if (Array.isArray(data.adjustments)) {
    data.adjustments = data.adjustments.filter((item) =>
      item &&
      classIds.has(item.classId) &&
      slotIds.has(item.slotId) &&
      (!item.targetSlotId || slotIds.has(item.targetSlotId)) &&
      (!item.substituteTeacherId || teacherIds.has(item.substituteTeacherId)) &&
      (!item.roomId || roomIds.has(item.roomId)),
    );
  }
  if (Array.isArray(data.lessonLogs)) {
    data.lessonLogs = data.lessonLogs.filter((item) =>
      item &&
      classIds.has(item.classId) &&
      slotIds.has(item.slotId) &&
      teacherIds.has(item.teacherId) &&
      teacherIds.has(item.originalTeacherId) &&
      subjectIds.has(item.subjectId),
    );
  }
  if (Array.isArray(data.unavailableSlots)) {
    data.unavailableSlots = data.unavailableSlots.filter((item) =>
      item && teacherIds.has(item.teacherId) && slotIds.has(item.slotId),
    );
  }
  if (Array.isArray(data.classes)) {
    data.classes = data.classes.map((klass) =>
      klass && klass.homeroomTeacherId && !teacherIds.has(klass.homeroomTeacherId)
        ? { ...klass, homeroomTeacherId: undefined }
        : klass,
    );
  }
  // 走班组（班会/合班/拆班）引用的班级/教师/学科/固定时段被删掉后，
  // 同样会让之后每次保存都报「引用了不存在的 X」。按引用修掉，而不是整组丢弃：
  // 抽掉的班级会变成单班课，抽掉的并行班会留下没人教的空组，因此整组删除更安全。
  if (Array.isArray(data.electiveGroups)) {
    data.electiveGroups = data.electiveGroups
      .map((group) => {
        if (!group || typeof group !== 'object') return null;
        const memberClassIds = (Array.isArray(group.classIds) ? group.classIds : []).filter((id) => classIds.has(id));
        const blocks = (Array.isArray(group.blocks) ? group.blocks : [])
          .filter((block) => block && teacherIds.has(block.teacherId))
          .map((block) => {
            if (!block.subjectId || subjectIds.has(block.subjectId)) return block;
            const { subjectId: _dropped, ...rest } = block;
            return rest;
          });
        const fixedSlotIds = (Array.isArray(group.fixedSlotIds) ? group.fixedSlotIds : []).filter((id) => slotIds.has(id));
        const subjectOk = subjectIds.has(group.subjectId);
        // 学科没了、班级没了、或者并行班没了，这个组已无法表达，整组删除。
        if (!subjectOk || memberClassIds.length === 0 || blocks.length === 0) return null;
        return {
          ...group,
          classIds: memberClassIds,
          blocks,
          ...(Array.isArray(group.fixedSlotIds) ? { fixedSlotIds } : {}),
        };
      })
      .filter(Boolean);
  }
  if (Array.isArray(data.teachers)) {
    const classNames = new Set(
      (Array.isArray(data.classes) ? data.classes : []).map((item) => String(item.name ?? '').trim().toLowerCase()),
    );
    data.teachers = data.teachers.map((teacher) => {
      if (!teacher || teacher.classes === undefined || teacher.classes === null) return teacher;
      const names = Array.isArray(teacher.classes)
        ? teacher.classes.map((item) => String(item).trim()).filter(Boolean)
        : String(teacher.classes).split(/[,，;；、]+/).map((item) => item.trim()).filter(Boolean);
      const remaining = names.filter((name) => classNames.has(name.toLowerCase()));
      if (remaining.length === names.length) return teacher;
      return { ...teacher, classes: remaining.join('、') || undefined };
    });
  }
  return data;
}
function validateData(data) {
  if (!data || typeof data !== 'object') return '数据格式无效';
  for (const key of ['classes', 'teachers', 'subjects', 'rooms', 'timeSlots', 'coursePlans']) {
    if (!Array.isArray(data[key])) return key + ' 必须是数组';
  }
  if (data.semester !== undefined && data.semester !== null) {
    const semester = data.semester;
    const parse = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
      const date = new Date(value + 'T00:00:00Z');
      if (!Number.isFinite(date.getTime())) return null;
      return date.toISOString().slice(0, 10) === value ? date : null;
    };
    const start = parse(semester.startDate);
    const end = parse(semester.endDate);
    if (!start || !end) return '学期日期格式必须是 YYYY-MM-DD（且为有效日期）';
    if (start.getTime() > end.getTime()) return '学期开始日期不能晚于结束日期';
    if (end.getTime() - start.getTime() > 2 * 366 * 86400000) return '学期跨度不能超过 2 年';
  }
  const unique = (items, label) => {
    const seen = new Set();
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || !item.id.trim()) return label + '存在空 ID';
      if (seen.has(item.id)) return label + '存在重复记录：' + String(item.name || item.label || item.id);
      seen.add(item.id);
    }
    return null;
  };
  for (const [items, label] of [
    [data.classes, '班级'],
    [data.teachers, '教师'],
    [data.subjects, '学科'],
    [data.rooms, '教室'],
    [data.timeSlots, '时间段'],
    [data.coursePlans, '教学计划'],
  ]) {
    const error = unique(items, label);
    if (error) return error;
  }
  const classIds = new Set(data.classes.map((item) => item.id));
  const classNameById = new Map(data.classes.map((item) => [item.id, item.name]));
  const classByName = new Map(data.classes.map((item) => [String(item.name).trim().toLowerCase(), item.id]));
  const teacherIds = new Set(data.teachers.map((item) => item.id));
  const teacherById = new Map(data.teachers.map((item) => [item.id, item]));
  const subjectIds = new Set(data.subjects.map((item) => item.id));
  const subjectNameById = new Map(data.subjects.map((item) => [item.id, String(item.name ?? '').trim()]));
  const roomIds = new Set(data.rooms.map((item) => item.id));
  const roomById = new Map(data.rooms.map((item) => [item.id, item]));
  const slotIds = new Set(data.timeSlots.map((item) => item.id));
  const slotById = new Map(data.timeSlots.map((item) => [item.id, item]));
  const planById = new Map(data.coursePlans.map((item) => [item.id, item]));
  const classLabel = (id) => String(classNameById.get(id) ?? '未知班级');
  const teacherLabel = (id) => String(teacherById.get(id)?.name ?? '未知教师');
  const subjectLabel = (id) => String(subjectNameById.get(id) ?? '未知学科');
  const roomLabel = (id) => String(roomById.get(id)?.name ?? '未知教室');
  const slotLabel = (id) => {
    const slot = slotById.get(id);
    if (!slot) return '未知时间';
    return String(slot.label || ('周' + slot.day + ' 第' + slot.period + '节'));
  };
  const planLabel = (plan) => '班级「' + classLabel(plan.classId) + '」的「' + subjectLabel(plan.subjectId) + '」计划';
  const adjustmentLabel = (item) => classLabel(item.classId) + ' ' + slotLabel(item.slotId);
  const logLabel = (item) => [classLabel(item.classId), subjectLabel(item.subjectId), item.date].filter(Boolean).join(' ');
  const groupLabel = (group) => String(group.name || '未命名走班组');
  const classNamesOf = (teacher) => {
    if (Array.isArray(teacher.classes)) return teacher.classes.map((item) => String(item).trim()).filter(Boolean);
    return String(teacher.classes ?? '')
      .split(/[,，;；、]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  };
  // 班主任的本班是隐含绑定：负责班级留空=不限，班主任自己的班永远算负责。
  // 少了这一条，导入/编辑里设定班主任后，该教师其他班的课会被误判为"不负责"。
  const homeroomClassNamesOf = (teacherId) => data.classes
    .filter((klass) => klass.homeroomTeacherId === teacherId)
    .map((klass) => String(klass.name).trim());
  /** 显式负责班级 ∪ 班主任本班；返回空数组表示"不限"。 */
  const boundClassNamesOf = (teacher) => {
    const explicit = classNamesOf(teacher);
    if (explicit.length === 0) return [];
    return [...explicit, ...homeroomClassNamesOf(teacher.id)];
  };
  for (const teacher of data.teachers) {
    for (const name of classNamesOf(teacher)) {
      if (!classByName.has(name.toLowerCase())) return '教师「' + teacher.name + '」的负责班级「' + name + '」不存在；请先新增该班，或修改教师负责班级。';
    }
  }
  for (const room of data.rooms) {
    if (!(Number(room.capacity) > 0)) return '教室「' + room.name + '」的容量必须大于 0';
  }
  for (const subject of data.subjects) {
    if (subject.preference !== undefined && subject.preference !== null && subject.preference !== ''
      && subject.preference !== 'morning' && subject.preference !== 'afternoon') {
      return '学科「' + String(subject.name ?? subject.id) + '」的时段偏好无效（只能是 上午/下午/不限）。';
    }
  }
  for (const slot of data.timeSlots) {
    if (!(Number(slot.day) > 0) || !(Number(slot.period) > 0)) return '时间段「' + (slot.label || slot.id) + '」的星期和节次必须大于 0';
    if (slot.kind !== undefined && slot.kind !== null && !SLOT_KIND_VALUES.includes(slot.kind)) {
      return '时间段「' + (slot.label || slot.id) + '」的时段类型无效（只能是 早读/常规/自习/课后服务/晚自习/补课）';
    }
    if (slot.start !== undefined && slot.start !== null && slot.start !== '' && !/^\d{1,2}:\d{2}$/.test(String(slot.start))) {
      return '时间段「' + (slot.label || slot.id) + '」的开始时间无效（应为 HH:MM）';
    }
    if (slot.duration !== undefined && slot.duration !== null && !(Number(slot.duration) >= 0)) {
      return '时间段「' + (slot.label || slot.id) + '」的时长必须是非负数';
    }
  }
  for (const plan of data.coursePlans) {
    if (!classIds.has(plan.classId)) return '教学计划「' + planLabel(plan) + '」引用了不存在的班级；请重新选择班级。';
    if (plan.teacherId && !teacherIds.has(plan.teacherId)) return '教学计划「' + planLabel(plan) + '」引用了不存在的教师；请重新选择教师。';
    const teacher = plan.teacherId ? teacherById.get(plan.teacherId) : undefined;
    if (teacher) {
      const names = boundClassNamesOf(teacher).map((item) => item.toLowerCase());
      if (names.length && !names.includes(String(classNameById.get(plan.classId) ?? '').trim().toLowerCase())) {
        return '教师「' + teacher.name + '」不负责班级「' + classLabel(plan.classId) + '」（教学计划：' + subjectLabel(plan.subjectId) + '）；请到「教师 → 负责班级」勾选该班，或为这条计划换一位教师。';
      }
    }
    if (!subjectIds.has(plan.subjectId)) return '教学计划「' + planLabel(plan) + '」引用了不存在的学科；请重新选择学科。';
    if (plan.fixedSlotId && !slotIds.has(plan.fixedSlotId)) return '教学计划「' + planLabel(plan) + '」引用了不存在的固定时间「' + slotLabel(plan.fixedSlotId) + '」。';
    if (plan.fixedSlotIds !== undefined) {
      if (!Array.isArray(plan.fixedSlotIds)) return '教学计划「' + planLabel(plan) + '」的固定时间必须是数组。';
      const seenFixed = new Set();
      for (const slotId of plan.fixedSlotIds) {
        if (!slotIds.has(slotId)) return '教学计划「' + planLabel(plan) + '」引用了不存在的固定时间「' + slotLabel(slotId) + '」。';
        if (seenFixed.has(slotId)) return '教学计划「' + planLabel(plan) + '」的固定时间重复：' + slotLabel(slotId) + '。';
        seenFixed.add(slotId);
      }
      if (plan.fixedSlotIds.length > Number(plan.weeklyPeriods)) {
        return '教学计划「' + planLabel(plan) + '」的固定时间有 ' + plan.fixedSlotIds.length + ' 节，超过周课时 ' + plan.weeklyPeriods + ' 节。';
      }
    }
    if (plan.consecutive !== undefined && plan.consecutive !== null && plan.consecutive !== '') {
      const consecutive = Number(plan.consecutive);
      if (!Number.isInteger(consecutive) || consecutive < 0 || consecutive > 4) {
        return '教学计划「' + planLabel(plan) + '」的连堂节数必须是 0–4 的整数。';
      }
    }
    if (plan.pairId !== undefined && plan.pairId !== null && typeof plan.pairId !== 'string') {
      return '教学计划「' + planLabel(plan) + '」的配对组必须是文本。';
    }
    if (plan.weeks !== undefined && plan.weeks !== null && !['all', 'odd', 'even'].includes(plan.weeks)) {
      return '教学计划「' + planLabel(plan) + '」的周次无效（只能是 每周/单周/双周）。';
    }
    if (plan.kind !== undefined && plan.kind !== null && !SLOT_KIND_VALUES.includes(plan.kind)) {
      return '教学计划「' + planLabel(plan) + '」的时段类型无效（只能是 早读/常规/自习/课后服务/晚自习/补课）。';
    }
    if (!(Number(plan.weeklyPeriods) > 0)) return '教学计划「' + planLabel(plan) + '」的周课时必须大于 0。';
  }
  const pairGroups = new Map();
  for (const plan of data.coursePlans) {
    if (!plan.pairId) continue;
    const list = pairGroups.get(plan.pairId) || [];
    list.push(plan);
    pairGroups.set(plan.pairId, list);
  }
  for (const [pairId, group] of pairGroups) {
    for (const plan of group) {
      const overlap = group.some((other) => other.id !== plan.id
        && other.classId === plan.classId
        && (other.weeks ?? 'all') === (plan.weeks ?? 'all'));
      if (overlap) return '配对组「' + pairId + '」在班级「' + classLabel(plan.classId) + '」的周次重叠，无法共用同一时段。';
    }
    const fixedKey = (plan) => (Array.isArray(plan.fixedSlotIds) ? plan.fixedSlotIds : (plan.fixedSlotId ? [plan.fixedSlotId] : [])).join('|');
    if (new Set(group.map(fixedKey)).size > 1) return '配对组「' + pairId + '」的固定时间必须完全一致。';
  }
  if (data.softConstraints !== undefined) {
    if (!Array.isArray(data.softConstraints)) return '软约束必须是数组。';
    const seenSoftKinds = new Set();
    for (const item of data.softConstraints) {
      if (!item || typeof item !== 'object') return '软约束条目格式无效。';
      if (!SOFT_RULE_KINDS.includes(item.kind)) {
        return '软约束类型无效：「' + String(item.kind ?? '') + '」；只能是 学科分散/教师连续/教师空档/教师工作量均衡/班级空档/学科时段偏好。';
      }
      if (seenSoftKinds.has(item.kind)) return '软约束类型重复：' + item.kind + '；每种软约束只能配置一次。';
      seenSoftKinds.add(item.kind);
      if (typeof item.weight !== 'number' || !Number.isFinite(item.weight) || item.weight < 0 || item.weight > 5) {
        return '软约束「' + item.kind + '」的权重必须在 0–5 之间。';
      }
    }
  }
  const homeroomByTeacher = new Map();
  const subjectNameLowerById = new Map(data.subjects.map((item) => [item.id, String(item.name ?? '').trim().toLowerCase()]));
  const subjectNamesOfTeacher = (teacher) => [teacher.subject, teacher.subject2]
    .filter(Boolean)
    .flatMap((value) => String(value).split(/[、,，;；/]+/))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  for (const klass of data.classes) {
    if (!klass.homeroomTeacherId) continue;
    const teacher = teacherById.get(klass.homeroomTeacherId);
    if (!teacher) return '班级「' + klass.name + '」的班主任不存在；请重新选择班主任。';
    const assigned = homeroomByTeacher.get(teacher.id) || [];
    assigned.push(klass.name);
    homeroomByTeacher.set(teacher.id, assigned);
    const bound = boundClassNamesOf(teacher).map((item) => item.toLowerCase());
    if (bound.length && !bound.includes(String(klass.name).trim().toLowerCase())) {
      return '班主任「' + teacher.name + '」不负责班级「' + klass.name + '」；请到「教师 → 负责班级」勾选该班，或更换班主任。';
    }
    const classPlans = data.coursePlans.filter((plan) => plan.classId === klass.id);
    const teacherSubjects = subjectNamesOfTeacher(teacher);
    const qualified = teacherSubjects.length === 0
      ? classPlans
      : classPlans.filter((plan) => teacherSubjects.includes(subjectNameLowerById.get(plan.subjectId) || ''));
    const hasLesson = classPlans.some((plan) => plan.teacherId === teacher.id);
    const canAssignBlank = classPlans.some((plan) =>
      !plan.teacherId &&
      (teacherSubjects.length === 0 || teacherSubjects.includes(subjectNameLowerById.get(plan.subjectId) || '')),
    );
    if (qualified.length > 0 && !hasLesson && !canAssignBlank) {
      return '班主任「' + teacher.name + '」必须在本班「' + klass.name + '」承担至少一节自己可教的课。';
    }
  }
  for (const [teacherId, classNames] of homeroomByTeacher) {
    if (classNames.length > 1) return '教师「' + teacherLabel(teacherId) + '」同时担任多个班的班主任：' + classNames.join('、') + '；一个教师只能带一个班。';
  }
  for (const item of data.unavailableSlots || []) {
    if (!teacherIds.has(item.teacherId)) return '教师不可用时间引用了不存在的教师「' + teacherLabel(item.teacherId) + '」';
    if (!slotIds.has(item.slotId)) return '教师不可用时间引用了不存在的时间段「' + slotLabel(item.slotId) + '」';
  }
  for (const collection of [data.candidate, data.published]) {
    if (!collection || !Array.isArray(collection.entries)) continue;
    for (const entry of collection.entries) {
      if (!classIds.has(entry.classId) || (entry.teacherId && !teacherIds.has(entry.teacherId)) || !roomIds.has(entry.roomId) || !slotIds.has(entry.slotId)) {
        const missing = [];
        if (!classIds.has(entry.classId)) missing.push('班级「' + classLabel(entry.classId) + '」');
        if (entry.teacherId && !teacherIds.has(entry.teacherId)) missing.push('教师「' + teacherLabel(entry.teacherId) + '」');
        if (!roomIds.has(entry.roomId)) missing.push('教室「' + roomLabel(entry.roomId) + '」');
        if (!slotIds.has(entry.slotId)) missing.push('时间「' + slotLabel(entry.slotId) + '」');
        return '课表条目引用了不存在的资源：' + missing.join('、');
      }
    }
  }
  if (data.adjustments !== undefined) {
    if (!Array.isArray(data.adjustments)) return 'adjustments 必须是数组';
    const teacherIdsForAdjustment = teacherIds;
    const entryByIdForAdjustment = new Map([
      ...((Array.isArray(data.candidate?.entries) ? data.candidate.entries : [])),
      ...((Array.isArray(data.published?.entries) ? data.published.entries : [])),
    ].map((entry) => [entry.id, entry]));
    for (const item of data.adjustments) {
      if (!item || typeof item.id !== 'string' || !item.id.trim()) return '调代课记录缺少 ID';
      const adjustment = adjustmentLabel(item);
      if (!['move', 'swap', 'substitute', 'cancel'].includes(item.type)) return '调代课记录「' + adjustment + '」的类型无效';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.date || ''))) return '调代课记录「' + adjustment + '」的日期无效';
      if (item.status !== 'active' && item.status !== 'revoked') return '调代课记录「' + adjustment + '」的状态无效';
      // 已撤销的记录只是审计留痕，不再作用于课表。它引用的旧条目在候选课表
      // 被清空（改基础资料后必然发生）之后就不存在了，若继续校验会让工作区
      // 永远保存失败——「撤销」必须等于「不再挡路」。
      if (item.status === 'revoked') continue;
      if (!slotIds.has(item.slotId)) return '调代课记录「' + adjustment + '」引用了不存在的时间段';
      if (!classIds.has(item.classId)) return '调代课记录「' + adjustment + '」引用了不存在的班级';
      if (item.type === 'move' && !slotIds.has(item.targetSlotId || '')) return '调代课记录「' + adjustment + '」的调课目标时间无效';
      if (item.type === 'swap') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.targetDate || ''))) return '调代课记录「' + adjustment + '」的对调目标日期无效';
        if (!slotIds.has(item.targetSlotId || '')) return '调代课记录「' + adjustment + '」的对调目标时间无效';
        const targetEntry = entryByIdForAdjustment.get(item.targetEntryId || '');
        if (!targetEntry) return '调代课记录「' + adjustment + '」的对调课程不存在';
        if (targetEntry.classId !== item.classId || targetEntry.slotId !== item.targetSlotId) {
          return '调代课记录「' + adjustment + '」的对调课程与目标时间不一致';
        }
      }
      if (item.type === 'substitute' && !teacherIdsForAdjustment.has(item.substituteTeacherId || '')) return '调代课记录「' + adjustment + '」的代课教师「' + teacherLabel(item.substituteTeacherId) + '」不存在';
      if (item.roomId && !roomIds.has(item.roomId)) return '调代课记录「' + adjustment + '」引用了不存在的教室';
    }
  }
  if (data.lessonLogs !== undefined) {
    if (!Array.isArray(data.lessonLogs)) return 'lessonLogs 必须是数组';
    const logIds = new Set();
    for (const item of data.lessonLogs) {
      if (!item || typeof item.id !== 'string' || !item.id.trim()) return '上课记录缺少 ID';
      const log = item.note || logLabel(item);
      if (logIds.has(item.id)) return '上课记录「' + log + '」重复';
      logIds.add(item.id);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.date || ''))) return '上课记录「' + log + '」的日期无效';
      if (!['normal', 'substituted', 'moved', 'cancelled'].includes(item.status)) return '上课记录「' + log + '」的状态无效';
      if (!classIds.has(item.classId)) return '上课记录「' + log + '」引用了不存在的班级';
      if (!teacherIds.has(item.teacherId)) return '上课记录「' + log + '」引用了不存在的教师「' + teacherLabel(item.teacherId) + '」';
      if (!slotIds.has(item.slotId)) return '上课记录「' + log + '」引用了不存在的时间段「' + slotLabel(item.slotId) + '」';
      if (!subjectIds.has(item.subjectId)) return '上课记录「' + log + '」引用了不存在的学科「' + subjectLabel(item.subjectId) + '」';
    }
  }
  if (data.electiveGroups !== undefined) {
    if (!Array.isArray(data.electiveGroups)) return 'electiveGroups 必须是数组';
    const groupIds = new Set();
    for (const group of data.electiveGroups) {
      if (!group || typeof group.id !== 'string' || !group.id.trim()) return '走班组缺少 ID';
      if (groupIds.has(group.id)) return '走班组「' + groupLabel(group) + '」重复';
      groupIds.add(group.id);
      if (!subjectIds.has(group.subjectId)) return '走班组「' + groupLabel(group) + '」引用了不存在的学科「' + subjectLabel(group.subjectId) + '」';
      if (!(Number(group.weeklyPeriods) > 0)) return '走班组「' + groupLabel(group) + '」的周课时必须大于 0';
      if (!Array.isArray(group.classIds) || group.classIds.length === 0) return '走班组「' + groupLabel(group) + '」至少需要一个班级';
      for (const classId of group.classIds) {
        if (!classIds.has(classId)) return '走班组「' + groupLabel(group) + '」引用了不存在的班级「' + classLabel(classId) + '」';
      }
      if (!Array.isArray(group.blocks) || group.blocks.length === 0) return '走班组「' + groupLabel(group) + '」至少需要一个并行班';
      const blockIds = new Set();
      for (const block of group.blocks) {
        if (!block || typeof block.id !== 'string' || !block.id.trim()) return '走班组「' + groupLabel(group) + '」的并行班缺少标识';
        if (blockIds.has(block.id)) return '走班组「' + groupLabel(group) + '」的并行班重复';
        blockIds.add(block.id);
        if (!teacherIds.has(block.teacherId)) return '走班组「' + groupLabel(group) + '」的并行班引用了不存在的教师「' + teacherLabel(block.teacherId) + '」';
        if (block.subjectId !== undefined && block.subjectId !== null && String(block.subjectId) !== ''
          && !subjectIds.has(block.subjectId)) {
          return '走班组「' + groupLabel(group) + '」的并行班引用了不存在的学科「' + subjectLabel(block.subjectId) + '」';
        }
      }
      if (group.fixedSlotIds !== undefined && !Array.isArray(group.fixedSlotIds)) {
        return '走班组「' + groupLabel(group) + '」的固定时间必须是数组';
      }
      if (Array.isArray(group.fixedSlotIds)) {
        const seenGroupFixed = new Set();
        for (const slotId of group.fixedSlotIds) {
          if (!slotIds.has(slotId)) return '走班组「' + groupLabel(group) + '」引用了不存在的固定时间「' + slotLabel(slotId) + '」';
          if (seenGroupFixed.has(slotId)) return '走班组「' + groupLabel(group) + '」的固定时间重复：' + slotLabel(slotId);
          seenGroupFixed.add(slotId);
        }
        if (seenGroupFixed.size > Number(group.weeklyPeriods)) {
          return '走班组「' + groupLabel(group) + '」的固定时间有 ' + seenGroupFixed.size + ' 节，超过每周节数 ' + group.weeklyPeriods + ' 节';
        }
      }
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** Streaming keeps the event loop free while several LAN clients load assets. */
function sendFile(req, res, file, immutable = false) {
  const stat = fs.statSync(file);
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', stat.size);
  res.setHeader(
    'Cache-Control',
    immutable ? 'public, max-age=31536000, immutable' : 'no-store',
  );
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file);
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

function solverFailure(explanation, status = 'FAILED', code = null) {
  return {
    protocolVersion: '1.0',
    status,
    entries: [],
    hardConstraintViolations: [explanation],
    softScore: 0,
    scoreBreakdown: {},
    unsatisfiedRules: [],
    explanation,
    elapsedMs: 0,
    hasFeasibleSolution: false,
    ...(code ? { code } : {}),
  };
}

function resolveJavaCommand() {
  const home = process.env.JAVA_HOME;
  if (home) {
    const candidate = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'java';
}

function detectJava(command) {
  try {
    const result = spawnSync(command, ['-version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const output = ((result.stderr || '') + (result.stdout || '')).trim();
    const match = output.match(/version "([^"]+)"/);
    const major = match ? Number(String(match[1]).split('.')[0]) : 0;
    return {
      available: result.status === 0 && major >= 21,
      version: match ? match[1] : null,
      command,
      output: output.split(/\r?\n/).slice(0, 2).join(' | '),
    };
  } catch (error) {
    return { available: false, version: null, command, output: error.message };
  }
}

function readCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, at: Date.now() };
}

function lanAddresses() {
  const result = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) result.push({ name, address: info.address });
    }
  }
  return result;
}

function requestError(message, statusCode, code, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function startApi({
  rootDir,
  dataDir = path.join(rootDir, 'data'),
  port = 4317,
  host,
  packaged = false,
  /** 是否对外提供桌面 UI（Electron 渲染层）。Linux 服务端传 false：只做监控与 API。 */
  serverUi = true,
  solverCommand,
  solverArgs,
  solverJar,
  configFile = null,
  clientTtlMs = CLIENT_TTL_MS,
  timeoutSecondsOverride = null,
  trustProxy = true,
  authEnabled = false,
  authSessionTtlMs,
}) {
  const store = openDatabase(rootDir, dataDir);
  const authStore = authEnabled ? new UserStore(path.join(dataDir, 'users.json')) : null;
  const auditLog = new AuditLog(path.join(dataDir, 'audit.log'));
  const audit = authEnabled
    ? (actor, action, target, detail, ip) =>
        auditLog.append({ actor: actor || 'unknown', action, target, detail, ip })
    : () => {};
  const authSessions = authEnabled ? new SessionStore({ ttlMs: authSessionTtlMs }) : null;
  const loginFailures = new Map();
  const resolvedConfigFile = configFile || path.join(dataDir, 'server-config.json');
  const loaded = loadConfig(resolvedConfigFile);
  let config = loaded.config;
  let effective = loaded.effective;
  let bindHost = host || (config.bindAddress === 'lan' ? '0.0.0.0' : '127.0.0.1');

  const javaCommand = solverCommand || resolveJavaCommand();
  const jarPath =
    solverJar ||
    (packaged
      ? path.join(process.resourcesPath, 'solver', 'warpweft-solver.jar')
      : path.join(rootDir, 'resources', 'solver', 'warpweft-solver.jar'));
  const javaArgs = solverArgs || ['-Xms64m', '-Xmx512m', '-jar', jarPath];
  const javaInfo = solverCommand && solverArgs ? { available: true, version: 'custom', command: javaCommand, output: 'custom solver' } : detectJava(javaCommand);

  const jobs = [];
  const logs = [];
  const queue = [];
  const active = new Map();
  const clients = new Map();
  let jobSequence = 0;
  let logSequence = 0;
  let lastCpu = readCpuTimes();
  let cpuUsage = 0;
  const startupWarnings = loaded.warnings.slice();

  function log(level, message, jobId = null) {
    const item = {
      seq: ++logSequence,
      at: new Date().toISOString(),
      level,
      message,
      jobId,
    };
    logs.push(item);
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
    return item;
  }

  // 多工程存储：与单库 store 共用同一 dataDir，切换工程即把快照写进 warpweft.json
  const projects = openProjectStore({
    dataDir,
    store,
    sanitize: sanitizeOrphanReferences,
    validate: validateData,
    log,
  });

  function projectFailure(res, error) {
    if (error instanceof ProjectError) {
      return fail(res, error.status, error.message, error.code, error.activeId === undefined ? {} : { activeId: error.activeId });
    }
    log('error', '工程操作失败：' + (error && error.message));
    return fail(res, 500, (error && error.message) || '工程操作失败', 'PROJECT_OPERATION_FAILED');
  }

  async function readJsonBody(req, res) {
    try {
      return JSON.parse(await readBody(req));
    } catch (error) {
      if (error.code === 'PAYLOAD_TOO_LARGE') {
        fail(res, 413, '请求体超过 5 MB', 'PAYLOAD_TOO_LARGE');
        return undefined;
      }
      fail(res, 400, '请求不是有效 JSON', 'INVALID_BODY');
      return undefined;
    }
  }

  function jobSummary(job) {
    return {
      id: job.id,
      clientId: job.clientId || null,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      elapsedMs: job.elapsedMs || 0,
      queuePosition: job.queuePosition || 0,
      lessons: job.lessons,
      classes: job.classes,
      plans: job.plans,
      entries: job.entries || 0,
      resultStatus: job.resultStatus || null,
      error: job.error || null,
    };
  }

  function clientSummary(client) {
    const running = Array.from(active.values()).filter((entry) => entry.job.clientId === client.id).length;
    const queued = queue.filter((item) => item.job.clientId === client.id).length;
    return {
      id: client.id,
      idShort: client.id.length > 12 ? client.id.slice(0, 8) : client.id,
      ip: client.ip,
      anonymous: !!client.anonymous,
      firstSeen: client.firstSeen,
      lastSeen: client.lastSeen,
      requests: client.requests,
      running,
      queued,
    };
  }

  function pruneClients() {
    const now = Date.now();
    for (const [id, client] of clients) {
      const busy =
        Array.from(active.values()).some((entry) => entry.job.clientId === id) ||
        queue.some((item) => item.job.clientId === id);
      if (busy) continue;
      if (now - client.lastSeen > clientTtlMs) clients.delete(id);
    }
  }

  const pruneTimer = setInterval(pruneClients, CLIENT_PRUNE_MS);
  if (typeof pruneTimer.unref === 'function') pruneTimer.unref();

  function clientIdentity(req) {
    const raw = String(req.headers['x-client-id'] || '').trim();
    const remote = normalizeIp(req.socket.remoteAddress || '');
    const ip = trustProxy ? forwardedClientIp(req.headers, remote) : remote;
    if (/^[A-Za-z0-9_.:-]{3,64}$/.test(raw)) return { id: raw, ip, anonymous: false };
    return { id: 'ip:' + (ip || 'unknown'), ip, anonymous: true };
  }

  function bearerToken(req) {
    const raw = String(req.headers.authorization || '');
    const match = raw.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
  }

  function authenticateRequest(req) {
    if (!authEnabled || !authStore || !authSessions) return null;
    const token = bearerToken(req);
    if (!token) return null;
    const session = authSessions.get(token);
    if (!session) return null;
    const user = authStore.findById(session.userId);
    if (!user || user.disabled) {
      authSessions.destroy(token);
      return null;
    }
    return { token, user, expiresAt: session.expiresAt };
  }

  function loginKey(ip, username) {
    return String(ip || '') + '|' + String(username || '').trim().toLowerCase();
  }

  function loginAllowed(key) {
    const entry = loginFailures.get(key);
    if (!entry) return true;
    if (Date.now() - entry.firstAt > 5 * 60 * 1000) {
      loginFailures.delete(key);
      return true;
    }
    return entry.count < 5;
  }

  function recordLoginFailure(key) {
    const current = loginFailures.get(key);
    if (!current || Date.now() - current.firstAt > 5 * 60 * 1000) {
      loginFailures.set(key, { count: 1, firstAt: Date.now() });
    } else {
      current.count += 1;
    }
  }

  function userApiFailure(res, error) {
    return fail(res, error.statusCode || 400, error.message, error.code || 'INVALID_USER');
  }

  function touchClient(req, res, enforce = true) {
    // Idle sessions age out on their own timer, but a new connection should be
    // able to take a slot that has already expired.
    pruneClients();
    const identity = clientIdentity(req);
    if (!ipAllowed(identity.ip, config.allowedCidrs)) {
      fail(res, 403, '来源地址不在允许的网段内', 'IP_NOT_ALLOWED', { ip: identity.ip });
      return null;
    }
    const now = Date.now();
    let client = clients.get(identity.id);
    if (!client) {
      if (enforce && clients.size >= config.maxClients) {
        fail(res, 429, '已连接的电脑数量达到上限（' + config.maxClients + '）', 'CLIENT_LIMIT', {
          maxClients: config.maxClients,
          retryAfterSeconds: 30,
          clients: clients.size,
        });
        return null;
      }
      if (!enforce) {
        // Health checks stay cheap and must not consume a slot.
        return { id: identity.id, ip: identity.ip, anonymous: identity.anonymous, firstSeen: now, lastSeen: now, requests: 0 };
      }
      client = {
        id: identity.id,
        ip: identity.ip,
        anonymous: identity.anonymous,
        firstSeen: now,
        lastSeen: now,
        requests: 0,
      };
      clients.set(identity.id, client);
      log('info', '客户端已连接：' + identity.id + '（' + identity.ip + '）');
    }
    client.lastSeen = now;
    client.requests += 1;
    client.ip = identity.ip;
    return client;
  }

  function queueCounts() {
    return {
      queued: queue.length,
      running: active.size,
      capacity: config.queueCapacity,
      concurrency: effective.maxConcurrentJobs,
      completed: jobs.filter((job) => job.status === 'completed').length,
      failed: jobs.filter((job) => job.status === 'failed' || job.status === 'timeout').length,
      cancelled: jobs.filter((job) => job.status === 'cancelled').length,
    };
  }

  function updateQueuePositions() {
    queue.forEach((item, index) => {
      item.job.queuePosition = index + 1;
    });
  }

  function clientLoad(id) {
    const running = Array.from(active.values()).filter((entry) => entry.job.clientId === id).length;
    const queued = queue.filter((item) => item.job.clientId === id).length;
    return { running, queued };
  }

  function runSolver(input, job) {
    let child = null;
    const promise = new Promise((resolve, reject) => {
      if (!javaInfo.available) {
        reject(requestError('Java 21 不可用：' + (javaInfo.output || javaInfo.command), 503, 'SOLVER_UNAVAILABLE'));
        return;
      }
      if (!fs.existsSync(jarPath)) {
        reject(requestError('Java 求解器未构建：请先运行 npm run build:solver', 503, 'SOLVER_UNAVAILABLE'));
        return;
      }
      child = spawn(javaCommand, javaArgs, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const limitSeconds = Number(input.timeLimitSeconds) || 30;
      const timeoutSeconds = timeoutSecondsOverride ?? Math.min(config.jobTimeoutSeconds, Math.max(15, limitSeconds + 15));
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(Object.assign(requestError('Java 求解超时', 504, 'TIMEOUT'), { status: 'TIMEOUT' }));
      }, timeoutSeconds * 1000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        const text = String(chunk).trim();
        if (text) log('debug', text.startsWith('[java]') ? text : '[java] ' + text, job.id);
      });
      child.stdin.on('error', () => {});
      child.on('error', (error) => {
        finish(requestError('无法启动 Java 求解器：' + error.message, 500, 'SOLVER_FAILED'));
      });
      child.on('close', (code) => {
        if (settled) return;
        if (job.cancelRequested) {
          finish(requestError('任务已取消', 409, 'JOB_CANCELLED', { status: 'CANCELLED' }));
          return;
        }
        if (code !== 0) {
          finish(requestError((stderr || '').trim() || 'Java 求解器退出码 ' + code, 500, 'SOLVER_FAILED'));
          return;
        }
        try {
          finish(null, JSON.parse(stdout.trim()));
        } catch {
          finish(requestError((stderr || '').trim() || 'Java 求解器返回了非 JSON 内容', 500, 'SOLVER_FAILED'));
        }
      });
      child.stdin.end(JSON.stringify(input));
    });
    return { promise, child: () => child };
  }

  function pump() {
    // A long solve owns one concurrency slot: with maxConcurrentJobs=1 short
    // solves queue behind it instead of starting a second JVM on the same box.
    const capacity = Math.max(0, effective.maxConcurrentJobs - (longJobRunning ? 1 : 0));
    while (active.size < capacity && queue.length > 0) {
      const item = queue.shift();
      const job = item.job;
      job.status = 'running';
      job.startedAt = new Date().toISOString();
      job.queuePosition = 0;
      updateQueuePositions();
      log('info', '开始求解：' + job.lessons + ' 课时 / ' + job.plans + ' 条计划', job.id);
      const { promise, child } = runSolver(item.input, job);
      active.set(job.id, { job, child, startedAt: Date.now() });
      promise
        .then((result) => {
          if (job.status === 'cancelled') return;
          job.status = result.hasFeasibleSolution ? 'completed' : 'failed';
          job.finishedAt = new Date().toISOString();
          job.elapsedMs = new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime();
          job.resultStatus = result.status || null;
          job.entries = Array.isArray(result.entries) ? result.entries.length : 0;
          job.error = result.hasFeasibleSolution ? null : (result.explanation || '未找到可行课表');
          log(result.hasFeasibleSolution ? 'info' : 'warn', '求解结束：' + result.status + '，' + job.entries + ' 条课表', job.id);
          job.resolve(result);
        })
        .catch((error) => {
          if (job.status !== 'cancelled') {
            job.status = error.code === 'JOB_CANCELLED' ? 'cancelled' : error.status === 'TIMEOUT' || error.code === 'TIMEOUT' ? 'timeout' : 'failed';
            job.finishedAt = new Date().toISOString();
            job.elapsedMs = new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime();
            job.error = error.message;
            log(error.code === 'JOB_CANCELLED' ? 'warn' : 'error', '求解失败：' + error.message, job.id);
          }
          job.reject(error);
        })
        .finally(() => {
          active.delete(job.id);
          job.resolve = null;
          job.reject = null;
          pump();
        });
    }
  }

  function enqueueSolve(rawInput, client) {
    // Clients must not be able to point the solver at a server-side path: only
    // the long-job runner owns checkpoint files.
    const input = { ...rawInput, checkpointFile: undefined, stagnationSeconds: 0 };
    return new Promise((resolve, reject) => {
      const load = client ? clientLoad(client.id) : { running: 0, queued: 0 };
      const allowance = config.perClientActive + config.perClientQueued;
      if (client && load.running + load.queued >= allowance) {
        reject(
          requestError(
            '当前电脑在跑/排队的任务已达上限（' + allowance + '）',
            429,
            'CLIENT_QUEUE_FULL',
            { running: load.running, queued: load.queued, allowance },
          ),
        );
        return;
      }
      if (queue.length >= config.queueCapacity) {
        reject(
          requestError('服务端队列已满（' + config.queueCapacity + '）', 503, 'QUEUE_FULL', {
            retryAfterSeconds: 15,
            capacity: config.queueCapacity,
          }),
        );
        return;
      }
      const job = {
        id: 'job-' + Date.now().toString(36) + '-' + (++jobSequence),
        clientId: client ? client.id : null,
        status: 'queued',
        createdAt: new Date().toISOString(),
        queuePosition: queue.length + 1,
        lessons: (input.coursePlans || []).reduce((sum, plan) => sum + (Number(plan.weeklyPeriods) || 0), 0),
        classes: (input.classes || []).length,
        plans: (input.coursePlans || []).length,
        resolve,
        reject,
      };
      jobs.push(job);
      if (jobs.length > MAX_JOBS) jobs.splice(0, jobs.length - MAX_JOBS);
      queue.push({ job, input, clientId: job.clientId });
      log('info', '任务已进入队列：队列位置 ' + job.queuePosition, job.id);
      pump();
    });
  }

  function cancelJob(id) {
    const running = active.get(id);
    if (running) {
      running.job.cancelRequested = true;
      running.job.status = 'cancelled';
      running.job.finishedAt = new Date().toISOString();
      running.job.error = '已取消';
      try {
        running.child()?.kill();
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          running.child()?.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000).unref();
      log('warn', '任务已取消（运行中）', id);
      return true;
    }
    const index = queue.findIndex((item) => item.job.id === id);
    if (index === -1) return false;
    const [item] = queue.splice(index, 1);
    updateQueuePositions();
    item.job.status = 'cancelled';
    item.job.finishedAt = new Date().toISOString();
    item.job.error = '已取消';
    log('warn', '任务已取消（排队中）', id);
    item.job.reject(requestError('任务已取消', 409, 'JOB_CANCELLED'));
    return true;
  }

  // ---------------------------------------------------------------------------
  // Long-running solve jobs
  //
  // A short solve answers one HTTP request. A long solve (up to six hours) is a
  // first-class task: its input, best checkpoint and status live in
  // data/solve-jobs/, so the page can be closed, the server restarted, and the
  // task resumed with the last best timetable as its starting point.
  // ---------------------------------------------------------------------------
  const longJobsDir = path.join(dataDir, 'solve-jobs');
  fs.mkdirSync(longJobsDir, { recursive: true });
  const longJobs = new Map();
  const longJobsByUuid = new Map();
  const TASK_UUID_PATTERN = /^[A-Za-z0-9_.:-]{8,64}$/;
  const longChildren = new Map();
  const longSaveTimes = new Map();
  let longJobRunning = null;
  let longSequence = 0;
  let shuttingDown = false;

  function longJobFile(id) {
    return path.join(longJobsDir, id + '.json');
  }

  function loadLongJobs() {
    let files = [];
    try {
      files = fs.readdirSync(longJobsDir).filter((file) => file.endsWith('.json') && !file.endsWith('.best.json'));
    } catch {
      return;
    }
    for (const file of files) {
      try {
        const job = JSON.parse(fs.readFileSync(path.join(longJobsDir, file), 'utf8'));
        if (!job || typeof job.id !== 'string') continue;
        if (job.status === 'running' || job.status === 'queued') {
          job.status = 'interrupted';
          job.error = '服务重启导致任务中断，可继续';
        }
        longJobs.set(job.id, job);
        if (job.taskUuid) longJobsByUuid.set(job.taskUuid, job);
      } catch {
        // A corrupt checkpoint must not stop the server from starting.
      }
    }
    if (longJobs.size > MAX_LONG_JOBS) {
      const sorted = Array.from(longJobs.values()).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      for (const job of sorted.slice(0, longJobs.size - MAX_LONG_JOBS)) {
        longJobs.delete(job.id);
        if (job.taskUuid) longJobsByUuid.delete(job.taskUuid);
        try {
          fs.rmSync(longJobFile(job.id), { force: true });
          if (job.bestFile) fs.rmSync(job.bestFile, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  function saveLongJob(job, throttleMs = 0) {
    job.updatedAt = new Date().toISOString();
    const now = Date.now();
    const last = longSaveTimes.get(job.id) || 0;
    if (throttleMs > 0 && now - last < throttleMs) return;
    longSaveTimes.set(job.id, now);
    const file = longJobFile(job.id);
    const tmp = file + '.tmp';
    const meta = {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      elapsedMs: job.elapsedMs || 0,
      timeLimitSeconds: job.timeLimitSeconds,
      stagnationSeconds: job.stagnationSeconds,
      lessons: job.lessons,
      classes: job.classes,
      plans: job.plans,
      rounds: job.rounds || 0,
      error: job.error || null,
      clientId: job.clientId || null,
      createdBy: job.createdBy || null,
      taskUuid: job.taskUuid || null,
      snapshotId: job.snapshotId || null,
      bestFile: job.bestFile,
      input: job.input,
      progress: job.progress || null,
      hasFeasibleSolution: job.hasFeasibleSolution || false,
      entryCount: job.entryCount || 0,
    };
    try {
      fs.writeFileSync(tmp, JSON.stringify(meta), 'utf8');
      fs.renameSync(tmp, file);
    } catch (error) {
      log('error', '保存长时任务失败：' + error.message, job.id);
    }
  }

  function readLongBest(job) {
    if (!job.bestFile) return null;
    try {
      const stat = fs.statSync(job.bestFile);
      if (job.bestMtime === stat.mtimeMs && job.best) return job.best;
      const best = JSON.parse(fs.readFileSync(job.bestFile, 'utf8'));
      job.bestMtime = stat.mtimeMs;
      job.best = best;
      return best;
    } catch {
      return job.best || null;
    }
  }

  function longJobSummary(job) {
    const best = readLongBest(job);
    const total = best && typeof best.total === 'number' ? best.total : job.total || job.lessons || 0;
    const placed = best && typeof best.placed === 'number' ? best.placed : (job.progress && job.progress.placed) || 0;
    return {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt || job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      elapsedMs: job.elapsedMs || (best && best.elapsedMs) || 0,
      timeLimitSeconds: job.timeLimitSeconds,
      stagnationSeconds: job.stagnationSeconds || 0,
      lessons: job.lessons,
      total,
      placed,
      unplaced: Math.max(0, total - placed),
      score: best && typeof best.score === 'number' ? best.score : null,
      rounds: job.rounds || 0,
      error: job.error || null,
      clientId: job.clientId || null,
      createdBy: job.createdBy || null,
      taskUuid: job.taskUuid || null,
      snapshotId: job.snapshotId || null,
      inputFile: longJobFile(job.id),
      bestFile: job.bestFile || path.join(longJobsDir, job.id + '.best.json'),
      hasFeasibleSolution: !!job.hasFeasibleSolution,
      canResume: ['paused', 'interrupted', 'failed', 'cancelled', 'completed'].includes(job.status) && !longJobRunning,
    };
  }

  function canAccessLongJob(job, client) {
    if (!job || !client) return false;
    if (job.clientId) return job.clientId === client.id;
    // Jobs created before client ownership was recorded are local-admin only.
    return isLoopbackIp(client.ip);
  }

  function longJobDetail(job) {
    const best = readLongBest(job);
    return {
      ...longJobSummary(job),
      bestEntries: best && Array.isArray(best.entries) ? best.entries : [],
      bestUpdatedAt: best ? best.updatedAt || null : null,
      inputSummary: {
        timeSlots: (job.input.timeSlots || []).length,
        classes: (job.input.classes || []).length,
        teachers: (job.input.teachers || []).length,
        rooms: (job.input.rooms || []).length,
        plans: (job.input.coursePlans || []).length,
        locked: (job.input.lockedEntries || []).length,
      },
    };
  }

  function runLongJob(job) {
    if (longJobRunning) {
      throw requestError('已有长时任务在运行，请先暂停或取消', 409, 'LONG_JOB_BUSY', { running: longJobRunning });
    }
    const best = readLongBest(job);
    const previous = best && Array.isArray(best.entries) ? best.entries : [];
    const locks = job.input.lockedEntries || [];
    const lockedIds = new Set(locks.map((entry) => entry.id));
    const input = {
      ...job.input,
      timeLimitSeconds: job.timeLimitSeconds,
      stagnationSeconds: job.stagnationSeconds,
      checkpointFile: job.bestFile,
    };
    if (previous.length > 0) {
      // Resume by seeding: everything already placed stays as a starting point
      // (repair may still move it), while user-locked lessons stay locked.
      input.seedEntries = previous.filter((entry) => !entry.locked && !lockedIds.has(entry.id));
      input.lockedEntries = [...locks, ...previous.filter((entry) => entry.locked && !lockedIds.has(entry.id))];
    }
    job.status = 'running';
    job.startedAt = job.startedAt || new Date().toISOString();
    job.finishedAt = null;
    job.error = null;
    job.pauseRequested = false;
    job.cancelRequested = false;
    job.rounds = (job.rounds || 0) + 1;
    job.progress = job.progress || null;
    saveLongJob(job);
    longJobRunning = job.id;
    log('info', '长时任务开始：' + job.lessons + ' 课时，时限 ' + job.timeLimitSeconds + ' 秒，第 ' + job.rounds + ' 轮', job.id);

    if (!javaInfo.available) {
      job.status = 'failed';
      job.error = 'Java 21 不可用：' + (javaInfo.output || javaInfo.command);
      job.finishedAt = new Date().toISOString();
      longJobRunning = null;
      saveLongJob(job);
      return;
    }
    if (!fs.existsSync(jarPath)) {
      job.status = 'failed';
      job.error = 'Java 求解器未构建：请先运行 npm run build:solver';
      job.finishedAt = new Date().toISOString();
      longJobRunning = null;
      saveLongJob(job);
      return;
    }
    const child = spawn(javaCommand, javaArgs, { windowsHide: true });
    longChildren.set(job.id, child);
    const startedAt = Date.now();
    let stdout = '';
    let stderrTail = '';
    let stderrBuffer = '';
    let settled = false;

    const progressTimer = setInterval(() => {
      const checkpoint = readLongBest(job);
      if (checkpoint) {
        job.progress = {
          placed: checkpoint.placed,
          total: checkpoint.total,
          unplaced: checkpoint.unplaced,
          score: checkpoint.score,
          elapsedMs: checkpoint.elapsedMs,
          at: new Date().toISOString(),
        };
        job.elapsedMs = checkpoint.elapsedMs || Date.now() - startedAt;
        saveLongJob(job, 3000);
      }
    }, 1000);
    if (typeof progressTimer.unref === 'function') progressTimer.unref();

    const guard = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, (job.timeLimitSeconds + 300) * 1000);
    if (typeof guard.unref === 'function') guard.unref();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearInterval(progressTimer);
      clearTimeout(guard);
      longChildren.delete(job.id);
      longJobRunning = null;
      const checkpoint = readLongBest(job);
      if (checkpoint) {
        job.progress = {
          placed: checkpoint.placed,
          total: checkpoint.total,
          unplaced: checkpoint.unplaced,
          score: checkpoint.score,
          elapsedMs: checkpoint.elapsedMs,
          at: new Date().toISOString(),
        };
        job.elapsedMs = checkpoint.elapsedMs || job.elapsedMs;
        job.entryCount = Array.isArray(checkpoint.entries) ? checkpoint.entries.length : 0;
      }
      job.finishedAt = new Date().toISOString();
      saveLongJob(job);
      pump();
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderrTail = (stderrTail + text).slice(-4000);
      stderrBuffer += text;
      let index = stderrBuffer.indexOf('\n');
      while (index >= 0) {
        const line = stderrBuffer.slice(0, index).trim();
        stderrBuffer = stderrBuffer.slice(index + 1);
        if (line) {
          if (line.startsWith('[progress] ')) {
            try {
              const progress = JSON.parse(line.slice('[progress] '.length));
              job.progress = { ...progress, at: new Date().toISOString() };
              job.elapsedMs = progress.elapsedMs || job.elapsedMs;
              saveLongJob(job, 3000);
            } catch {
              log('debug', '无法解析进度行：' + line, job.id);
            }
          } else {
            log('debug', line.startsWith('[java]') ? line : '[java] ' + line, job.id);
          }
        }
        index = stderrBuffer.indexOf('\n');
      }
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      job.status = 'failed';
      job.error = '无法启动 Java 求解器：' + error.message;
      finish();
      log('error', job.error, job.id);
    });
    child.on('close', (code) => {
      if (job.cancelRequested) {
        job.status = 'cancelled';
        job.error = '已取消';
      } else if (shuttingDown) {
        job.status = 'interrupted';
        job.error = '服务停止导致任务中断，可继续';
      } else if (job.pauseRequested) {
        job.status = 'paused';
        job.error = '已暂停';
      } else if (code === 0) {
        try {
          const output = JSON.parse(stdout.trim());
          job.hasFeasibleSolution = !!output.hasFeasibleSolution;
          job.entryCount = Array.isArray(output.entries) ? output.entries.length : 0;
          job.status = output.hasFeasibleSolution ? 'completed' : 'failed';
          job.error = output.hasFeasibleSolution ? null : output.explanation || '未找到可行课表';
          job.elapsedMs = output.elapsedMs || job.elapsedMs;
        } catch {
          job.status = 'failed';
          job.error = (stderrTail.trim() || 'Java 求解器返回了非 JSON 内容').slice(0, 500);
        }
      } else {
        job.status = 'failed';
        job.error = (stderrTail.trim() || 'Java 求解器退出码 ' + code).slice(0, 500);
      }
      finish();
      const summary = longJobSummary(job);
      log(job.status === 'completed' ? 'info' : 'warn', '长时任务结束：' + job.status + '，' + summary.placed + '/' + summary.total + ' 课时', job.id);
    });
    child.stdin.end(JSON.stringify(input));
  }

  function createLongJob(input, client, taskMeta = {}) {
    const taskUuid = typeof taskMeta.taskUuid === 'string' ? taskMeta.taskUuid.trim() : '';
    const snapshotId = typeof taskMeta.snapshotId === 'string' ? taskMeta.snapshotId.trim() : '';
    const createdBy = typeof taskMeta.createdBy === 'string' ? taskMeta.createdBy.trim() : '';
    if (taskUuid) {
      if (!TASK_UUID_PATTERN.test(taskUuid)) {
        throw requestError('任务 UUID 格式无效（8-64 位字母、数字或 _.:-）', 400, 'INVALID_TASK_UUID');
      }
      const existing = longJobsByUuid.get(taskUuid);
      if (existing) {
        if (!canAccessLongJob(existing, client)) {
          throw requestError('该任务属于其他客户端，当前客户端无权复用', 403, 'TASK_FORBIDDEN');
        }
        if ((existing.snapshotId || '') !== snapshotId) {
          throw requestError('任务 UUID 已被另一份数据快照使用，请生成新的任务 UUID', 409, 'TASK_UUID_CONFLICT');
        }
        return { job: existing, reused: true };
      }
    }
    const seconds = Math.round(Number(input.timeLimitSeconds));
    const timeLimitSeconds = Number.isFinite(seconds) && seconds > 0
      ? Math.min(LONG_JOB_MAX_SECONDS, Math.max(LONG_JOB_MIN_SECONDS, seconds))
      : 3600;
    const stagnation = Math.round(Number(input.stagnationSeconds));
    const stagnationSeconds = Number.isFinite(stagnation) && stagnation >= 0
      ? Math.min(LONG_JOB_MAX_STAGNATION, stagnation)
      : 600;
    const jobsInFlight = Array.from(longJobs.values()).filter((job) => job.status === 'running' || job.status === 'queued');
    if (jobsInFlight.length > 0) {
      throw requestError('已有长时任务在运行（' + jobsInFlight[0].id + '），请先暂停或取消', 409, 'LONG_JOB_BUSY', {
        running: jobsInFlight[0].id,
      });
    }
    longSequence += 1;
    const id = 'long-' + Date.now().toString(36) + '-' + longSequence;
    const job = {
      id,
      clientId: client ? client.id : null,
      createdBy: createdBy || null,
      taskUuid: taskUuid || null,
      snapshotId: snapshotId || null,
      status: 'queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      timeLimitSeconds,
      stagnationSeconds,
      lessons: (input.coursePlans || []).reduce((sum, plan) => sum + (Number(plan.weeklyPeriods) || 0), 0),
      classes: (input.classes || []).length,
      plans: (input.coursePlans || []).length,
      total: (input.coursePlans || []).reduce((sum, plan) => sum + (Number(plan.weeklyPeriods) || 0), 0),
      bestFile: path.join(longJobsDir, id + '.best.json'),
      input,
    };
    longJobs.set(id, job);
    if (taskUuid) longJobsByUuid.set(taskUuid, job);
    if (longJobs.size > MAX_LONG_JOBS) {
      const sorted = Array.from(longJobs.values()).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const stale = sorted.find((item) => item.status !== 'running' && item.status !== 'queued');
      if (stale) {
        longJobs.delete(stale.id);
        if (stale.taskUuid) longJobsByUuid.delete(stale.taskUuid);
        try {
          fs.rmSync(longJobFile(stale.id), { force: true });
          if (stale.bestFile) fs.rmSync(stale.bestFile, { force: true });
        } catch {
          // ignore
        }
      }
    }
    runLongJob(job);
    return { job, reused: false };
  }

  function pauseLongJob(id) {
    const job = longJobs.get(id);
    if (!job) throw requestError('长时任务不存在', 404, 'LONG_JOB_NOT_FOUND');
    if (job.status !== 'running') throw requestError('任务当前不在运行（' + job.status + '）', 409, 'LONG_JOB_NOT_RUNNING');
    job.pauseRequested = true;
    job.status = 'paused';
    job.error = '已暂停';
    job.finishedAt = new Date().toISOString();
    const child = longChildren.get(id);
    if (child) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    saveLongJob(job);
    log('warn', '长时任务已暂停', id);
    return job;
  }

  function resumeLongJob(id) {
    const job = longJobs.get(id);
    if (!job) throw requestError('长时任务不存在', 404, 'LONG_JOB_NOT_FOUND');
    if (job.status === 'running') throw requestError('任务已在运行', 409, 'LONG_JOB_RUNNING');
    runLongJob(job);
    return job;
  }


  function deleteLongJob(id) {
    const job = longJobs.get(id);
    if (!job) throw requestError('长时任务不存在', 404, 'LONG_JOB_NOT_FOUND');
    if (!['completed', 'cancelled', 'failed', 'interrupted', 'paused'].includes(job.status)) {
      throw requestError('运行中或排队中的任务不能删除；请先取消任务', 409, 'LONG_JOB_NOT_COMPLETED');
    }
    longJobs.delete(id);
    if (job.taskUuid) longJobsByUuid.delete(job.taskUuid);
    try {
      fs.rmSync(longJobFile(id), { force: true });
      fs.rmSync(job.bestFile || path.join(longJobsDir, id + '.best.json'), { force: true });
    } catch {
      // ignore cleanup failures; the job is already removed from the index
    }
    log('info', '长时任务已删除', id);
    return job;
  }
  function cancelLongJob(id) {
    const job = longJobs.get(id);
    if (!job) throw requestError('长时任务不存在', 404, 'LONG_JOB_NOT_FOUND');
    if (job.status === 'running') {
      job.cancelRequested = true;
      job.status = 'cancelled';
      job.error = '已取消';
      job.finishedAt = new Date().toISOString();
      const child = longChildren.get(id);
      if (child) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      saveLongJob(job);
      log('warn', '长时任务已取消', id);
      return job;
    }
    job.status = 'cancelled';
    job.error = '已取消';
    job.finishedAt = new Date().toISOString();
    saveLongJob(job);
    return job;
  }

  loadLongJobs();

  function serverStats() {
    const now = readCpuTimes();
    const totalDelta = now.total - lastCpu.total;
    const idleDelta = now.idle - lastCpu.idle;
    if (totalDelta > 0) cpuUsage = Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));
    lastCpu = now;
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const mem = process.memoryUsage();
    return {
      at: new Date().toISOString(),
      host: bindHost,
      port,
      addresses: lanAddresses(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      osUptimeSeconds: Math.round(os.uptime()),
      cpu: {
        model: os.cpus()[0]?.model || 'unknown',
        cores: os.cpus().length,
        usage: cpuUsage,
        load: os.loadavg().map((value) => Math.round(value * 100) / 100),
      },
      memory: {
        total: totalMem,
        free: freeMem,
        used: totalMem - freeMem,
        usage: totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0,
        process: mem.rss,
      },
      java: javaInfo,
      solver: {
        engine: 'java',
        jar: jarPath,
        ready: javaInfo.available && fs.existsSync(jarPath),
      },
      queue: {
        ...queueCounts(),
        activeJob: active.size > 0 ? Array.from(active.keys())[0] : null,
        activeJobs: Array.from(active.keys()),
      },
      clients: {
        active: clients.size,
        max: config.maxClients,
      },
      limits: {
        maxClients: config.maxClients,
        maxConcurrentJobs: config.maxConcurrentJobs,
        queueCapacity: config.queueCapacity,
        perClientActive: config.perClientActive,
        perClientQueued: config.perClientQueued,
        jobTimeoutSeconds: config.jobTimeoutSeconds,
      },
      effective,
      totalJobs: jobs.length,
      config,
      warnings: startupWarnings,
    };
  }

  /**
   * 非管理员视图：保留负载、队列与任务，去掉内网拓扑。
   * 教师需要的是「服务器忙不忙、我的排课跑到哪了」，不是内网 IP 与安装路径。
   */
  function redactStatsForNonAdmin(stats) {
    return {
      ...stats,
      host: '·',
      port: 0,
      addresses: [],
      pid: 0,
      cpu: { ...stats.cpu, model: '·' },
      java: { available: stats.java.available, version: stats.java.version, command: '·', output: '' },
      solver: { engine: stats.solver.engine, jar: '·', ready: stats.solver.ready },
      config: { ...stats.config, allowedCidrs: [] },
    };
  }

  /**
   * 非管理员看到的日志做服务端脱敏。
   * 前端 maskText 只是兜底；真正的出口在服务端，否则 curl 一下就能拿到原文。
   */
  function redactLogMessage(message) {
    return String(message ?? '')
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '***.***.***.***')
      .replace(/https?:\/\/[^\s，,。]+/g, '<url>')
      .replace(/\/(?:var|opt|home|etc|root|usr)\/[^\s，,。]*/g, '<path>')
      .replace(/[A-Za-z]:\\[^\s，,。]*/g, '<path>');
  }

  /** 非管理员看不到其他电脑的 IP 与 clinetId。 */
  function redactClientForNonAdmin(client) {
    return {
      id: client.idShort ? client.idShort : String(client.id || '').slice(0, 8),
      idShort: client.idShort || String(client.id || '').slice(0, 8),
      ip: '·',
      anonymous: client.anonymous,
      firstSeen: client.firstSeen,
      lastSeen: client.lastSeen,
      requests: client.requests,
      running: client.running,
      queued: client.queued,
    };
  }

  function applyConfig(patch, req, res) {
    const normalized = normalizeConfig(patch, config);
    const previousBind = config.bindAddress;
    config = normalized.config;
    effective = normalized.effective;
    saveConfig(resolvedConfigFile, config);
    const requiresRestart = false;
    let rebind = false;
    if (config.bindAddress !== previousBind) {
      const nextHost = config.bindAddress === 'lan' ? '0.0.0.0' : '127.0.0.1';
      if (nextHost !== bindHost) {
        rebind = true;
        bindHost = nextHost;
      }
    }
    const connectionBudget = Math.max(32, config.maxClients * 16);
    if (server.maxConnections !== connectionBudget) {
      server.maxConnections = connectionBudget;
    }
    const payload = {
      config,
      effective,
      requiresRestart,
      warnings: normalized.warnings,
      clients: { active: clients.size, max: config.maxClients },
      bind: { mode: config.bindAddress, host: bindHost, port },
    };
    if (!rebind) return payload;
    return { ...payload, rebinding: true };
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      cors(res);
      res.statusCode = 204;
      res.end();
      return;
    }
    try {
      const url = new URL(req.url, 'http://' + (bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost) + ':' + port);
      // Static assets are served without admission control: a browser loading
      // the page would otherwise burn one "computer" slot per connection.
      const isApi = url.pathname.startsWith('/api/');
      // 只读监控接口不占「已连接电脑」名额：官网「运行状态」面面板会持续轮询
      // /api/server/overview，若按实名登记，几个浏览器标签页就能把教务电脑挤下线。
      // 这些只读接口不含写操作，且各自有独立的鉴权与角色校验。
      const admitFree = NO_ADMISSION_PATHS.has(url.pathname);
      const client = isApi ? touchClient(req, res, !admitFree) : null;
      if (isApi && !client) return;

      if (req.method === 'GET' && url.pathname === '/api/health') {
        return send(res, 200, {
          ok: true,
          dataSource: 'local-json',
          solver: 'java',
          appVersion: PKG.version || '0.0.0',
          schemaVersion: Number(SCHEMA.version) || 1,
          solverProtocol: SCHEMA.solverProtocol || '1.0',
          capabilities: Array.isArray(SCHEMA.features) ? SCHEMA.features : [],
          auth: authEnabled
            ? { required: true, userManagement: true, needsSetup: authStore.needsSetup(), mode: 'linux' }
            : { required: false, userManagement: false, needsSetup: false, mode: 'desktop' },
          java: javaInfo,
          queue: queueCounts(),
          server: { host: bindHost, port, config },
          clients: { active: clients.size, max: config.maxClients },
          effective,
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        if (!authEnabled || !authStore || !authSessions) {
          return fail(res, 404, '当前服务未启用登录', 'AUTH_DISABLED');
        }
        if (authStore.needsSetup()) {
          return fail(res, 503, '尚未创建管理员，请先在服务器上运行 sudo warpweft user add admin --admin', 'AUTH_NOT_INITIALIZED');
        }
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return fail(res, 400, '请求不是有效 JSON', 'INVALID_BODY');
        }
        const username = String(body?.username ?? '').trim();
        const password = String(body?.password ?? '');
        const key = loginKey(client && client.ip, username);
        if (!loginAllowed(key)) {
          log('warn', '登录尝试过多：' + (client && client.ip), null);
          audit(username || 'unknown', 'login_rate_limited', username || null, 'ip=' + ((client && client.ip) || ''), client && client.ip);
          return fail(res, 429, '登录尝试过多，请 5 分钟后再试', 'AUTH_RATE_LIMITED');
        }
        if (!username || !password) {
          recordLoginFailure(key);
          return fail(res, 401, '用户名或密码错误', 'AUTH_FAILED');
        }
        const user = authStore.verify(username, password);
        if (!user) {
          recordLoginFailure(key);
          log('warn', '登录失败：' + username + '（' + (client && client.ip) + '）');
          audit(username, 'login_failed', username, 'ip=' + ((client && client.ip) || ''), client && client.ip);
          return fail(res, 401, '用户名或密码错误', 'AUTH_FAILED');
        }
        loginFailures.delete(key);
        const session = authSessions.create(user.id);
        log('info', '用户登录：' + user.username + '（' + (client && client.ip) + '）');
        audit(user.username, 'login', user.username, 'ip=' + ((client && client.ip) || ''), client && client.ip);
        return send(res, 200, { ...session, user: publicUser(user) });
      }

      const authSession = authenticateRequest(req);
      if (authEnabled && isApi && !authSession) {
        return fail(res, 401, '请先登录服务端', 'AUTH_REQUIRED');
      }

      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        if (!authEnabled || !authSession) return fail(res, 404, '当前服务未启用登录', 'AUTH_DISABLED');
        return send(res, 200, { user: publicUser(authSession.user), expiresAt: new Date(authSession.expiresAt).toISOString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        if (!authEnabled || !authSession) return fail(res, 404, '当前服务未启用登录', 'AUTH_DISABLED');
        authSessions.destroy(authSession.token);
        log('info', '用户退出：' + authSession.user.username);
        audit(authSession.user.username, 'logout', authSession.user.username, '', client && client.ip);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PUT' && url.pathname === '/api/auth/password') {
        if (!authEnabled || !authSession) return fail(res, 404, '当前服务未启用登录', 'AUTH_DISABLED');
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return fail(res, 400, '请求不是有效 JSON', 'INVALID_BODY');
        }
        if (!authStore.verify(authSession.user.username, String(body?.currentPassword ?? ''))) {
          return fail(res, 401, '当前密码不正确', 'AUTH_FAILED');
        }
        try {
          authStore.update(authSession.user.id, { password: body?.newPassword });
          authSessions.destroyUser(authSession.user.id, authSession.token);
          audit(authSession.user.username, 'password_change', authSession.user.username, 'self', client && client.ip);
        } catch (error) {
          return userApiFailure(res, error);
        }
        return send(res, 200, { ok: true });
      }

      const userRoute = url.pathname.match(/^\/api\/users\/([^/]+)$/);
      if (authEnabled && (url.pathname === '/api/users' || userRoute)) {
        if (!authSession || authSession.user.role !== 'admin') {
          return fail(res, 403, '只有管理员可以管理用户', 'FORBIDDEN');
        }
        try {
          if (req.method === 'GET' && url.pathname === '/api/users') {
            return send(res, 200, { users: authStore.list() });
          }
          if (req.method === 'POST' && url.pathname === '/api/users') {
            const body = JSON.parse(await readBody(req));
            if (body?.role !== undefined && body.role !== 'admin' && body.role !== 'user') {
              return fail(res, 400, '角色只能是 admin 或 user', 'INVALID_ROLE');
            }
            const user = authStore.create({
              username: body?.username,
              password: body?.password,
              displayName: body?.displayName,
              role: body?.role,
            });
            log('info', '管理员创建用户：' + user.username);
            audit(authSession.user.username, 'user_create', user.username, 'role=' + user.role, client && client.ip);
            return send(res, 201, { user });
          }
          if (userRoute && req.method === 'PUT') {
            const body = JSON.parse(await readBody(req));
            if (body?.role !== undefined && body.role !== 'admin' && body.role !== 'user') {
              return fail(res, 400, '角色只能是 admin 或 user', 'INVALID_ROLE');
            }
            if (body?.disabled !== undefined && typeof body.disabled !== 'boolean') {
              return fail(res, 400, 'disabled 必须是布尔值', 'INVALID_USER');
            }
            const user = authStore.update(decodeURIComponent(userRoute[1]), {
              displayName: body?.displayName,
              role: body?.role,
              disabled: body?.disabled,
              password: body?.password,
            });
            if (body?.password !== undefined || body?.disabled === true) {
              authSessions.destroyUser(user.id, user.id === authSession.user.id ? authSession.token : '');
            }
            log('info', '管理员更新用户：' + user.username);
            audit(
              authSession.user.username,
              body?.password ? 'password_reset' : 'user_update',
              user.username,
              [body?.role ? 'role=' + body.role : '', body?.disabled !== undefined ? 'disabled=' + Boolean(body.disabled) : ''].filter(Boolean).join(' '),
              client && client.ip,
            );
            return send(res, 200, { user });
          }
          if (userRoute && req.method === 'DELETE') {
            const user = authStore.remove(decodeURIComponent(userRoute[1]));
            authSessions.destroyUser(user.id);
            log('info', '管理员删除用户：' + user.username);
            audit(authSession.user.username, 'user_delete', user.username, '', client && client.ip);
            return send(res, 200, { deleted: true, user });
          }
        } catch (error) {
          return userApiFailure(res, error);
        }
      }

      // 监控只读接口对所有已登录账号开放：管理员与普通用户都能看到负载与任务，
      // 但非管理员拿到的是脱敏视图（无客户端 IP、无监听地址、无求解器绝对路径）。
      // 写操作仍限管理员：改限额、断开客户端、取消他人任务。
      const isNonAdmin = Boolean(authEnabled && isApi && authSession && authSession.user.role !== 'admin');
      if (isNonAdmin && (
        (req.method === 'PUT' && url.pathname === '/api/server/config') ||
        (req.method === 'DELETE' && /^\/api\/server\/clients\/[^/]+$/.test(url.pathname))
      )) {
        return fail(res, 403, '只有管理员可以修改服务端配置或断开客户端', 'FORBIDDEN');
      }

      if (req.method === 'GET' && url.pathname === '/api/server/stats') {
        const stats = serverStats();
        return send(res, 200, isNonAdmin ? redactStatsForNonAdmin(stats) : stats);
      }
      if (req.method === 'GET' && url.pathname === '/api/server/overview') {
        const since = Number(url.searchParams.get('sinceLog') || url.searchParams.get('since') || 0);
        const items = logs.filter((item) => item.seq > since);
        const stats = serverStats();
        const clientList = Array.from(clients.values()).map(clientSummary);
        return send(res, 200, {
          stats: isNonAdmin ? redactStatsForNonAdmin(stats) : stats,
          jobs: jobs.slice().reverse().map(jobSummary),
          logs: {
            items: isNonAdmin ? items.map((item) => ({ ...item, message: redactLogMessage(item.message) })) : items,
            lastSeq: logSequence,
          },
          config: isNonAdmin ? { ...config, allowedCidrs: [] } : config,
          effective,
          clients: isNonAdmin ? clientList.map(redactClientForNonAdmin) : clientList,
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/server/jobs') {
        return send(res, 200, { jobs: jobs.slice().reverse().map(jobSummary) });
      }
      if (req.method === 'GET' && url.pathname === '/api/server/logs') {
        const since = Number(url.searchParams.get('since') || 0);
        const items = logs.filter((item) => item.seq > since);
        return send(res, 200, {
          logs: isNonAdmin ? items.map((item) => ({ ...item, message: redactLogMessage(item.message) })) : items,
          lastSeq: logSequence,
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/server/clients') {
        const list = Array.from(clients.values()).map(clientSummary);
        return send(res, 200, {
          clients: isNonAdmin ? list.map(redactClientForNonAdmin) : list,
          max: config.maxClients,
        });
      }
      if (req.method === 'PUT' && url.pathname === '/api/server/config') {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return fail(res, 400, '请求不是有效 JSON', 'INVALID_CONFIG');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return fail(res, 400, '配置必须是对象', 'INVALID_CONFIG');
        }
        const result = applyConfig(body, req, res);
        log('info', '服务端限额已更新：电脑 ' + config.maxClients + ' · 并发 ' + effective.maxConcurrentJobs + ' · 队列 ' + config.queueCapacity);
        send(res, 200, result);
        if (result.rebinding) {
          setImmediate(() => {
            // Re-bind in place: queue, jobs and logs stay in memory.
            server.close(() => {
              server.listen(port, bindHost, () => {
                log('info', '监听地址已切换：http://' + bindHost + ':' + port);
              });
            });
            if (typeof server.closeAllConnections === 'function') {
              setTimeout(() => server.closeAllConnections(), 100).unref();
            }
          });
        }
        return;
      }
      const clientRoute = url.pathname.match(/^\/api\/server\/clients\/([^/]+)$/);
      if (req.method === 'DELETE' && clientRoute) {
        const id = decodeURIComponent(clientRoute[1]);
        const load = clientLoad(id);
        if (load.running > 0 || load.queued > 0) {
          return fail(res, 409, '该电脑还有在跑或排队的任务，先取消任务再断开', 'CLIENT_BUSY');
        }
        const removed = clients.delete(id);
        return send(res, 200, { ok: removed, clients: Array.from(clients.values()).map(clientSummary) });
      }
      const cancelRoute = url.pathname.match(/^\/api\/server\/jobs\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelRoute) {
        const id = decodeURIComponent(cancelRoute[1]);
        const ok = cancelJob(id);
        if (!ok) return fail(res, 404, '任务不存在或已结束', 'JOB_NOT_FOUND');
        return send(res, 200, { ok: true, status: 'cancelled' });
      }
      // ── 多工程（工程文件）──────────────────────────────────────
      // 与 Linux/Win 共用同一实现；startApi 的调用方无需任何改动。
      if (url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/')) {
        const actor = (authSession && authSession.user && authSession.user.username) || 'local';
        const ip = (client && client.ip) || '';
        const clientId = (client && client.id) || null;

        if (req.method === 'GET' && url.pathname === '/api/projects') {
          return send(res, 200, projects.list());
        }
        if (req.method === 'GET' && url.pathname === '/api/projects/active') {
          return send(res, 200, projects.active());
        }
        // 导入只接受工程包（.zip）。旧的 .workspace.json 导入已随未发版前的
        // 单文件格式一并移除，避免维护两套解析路径。
        if (req.method === 'POST' && url.pathname === '/api/projects/import') {
          let buffer;
          try {
            buffer = await readRawBody(req);
          } catch (error) {
            if (error.code === 'PAYLOAD_TOO_LARGE') return fail(res, 413, '工程包超过 5 MB', 'PAYLOAD_TOO_LARGE');
            return fail(res, 400, '读取工程包失败：' + error.message, 'INVALID_BODY');
          }
          if (!isZipBuffer(buffer)) {
            return fail(res, 400, '请选择 .zip 工程包（旧版 .workspace.json 已不再支持）', 'WORKSPACE_ARCHIVE_INVALID');
          }
          let doc;
          try {
            doc = decodeSnapshot(buffer);
          } catch (error) {
            return fail(res, 400, error.message, 'WORKSPACE_ARCHIVE_INVALID');
          }
          try {
            const result = await projects.importWorkspace({ doc, name: doc.name, clientId });
            audit(actor, 'project_import', result.project.id, 'src=zip:' + doc.name, ip);
            log('info', '导入工程包：' + result.project.name);
            return send(res, 201, result);
          } catch (error) {
            return projectFailure(res, error);
          }
        }
        if (req.method === 'POST' && url.pathname === '/api/projects') {
          const body = await readJsonBody(req, res);
          if (body === undefined) return;
          try {
            const data = body.data === undefined ? store.read() : body.data;
            const result = await projects.create({
              name: body.name,
              data,
              clientId,
              activate: body.open !== false,
            });
            audit(actor, 'project_create', result.project.id, 'name=' + result.project.name, ip);
            log('info', '新建工程：' + result.project.name);
            return send(res, 201, result);
          } catch (error) {
            return projectFailure(res, error);
          }
        }

        const openRoute = url.pathname.match(/^\/api\/projects\/([^/]+)\/open$/);
        if (req.method === 'POST' && openRoute) {
          const body = await readJsonBody(req, res);
          if (body === undefined) return;
          const id = decodeURIComponent(openRoute[1]);
          try {
            const result = await projects.open(id, {
              expectedActiveId: body.expectedActiveId,
              saveCurrent: body.saveCurrent !== false,
              force: body.force === true,
              clientId,
            });
            audit(actor, 'project_open', id, 'to=' + result.project.name, ip);
            log('info', '切换工程：' + result.project.name);
            return send(res, 200, result);
          } catch (error) {
            return projectFailure(res, error);
          }
        }

        const itemRoute = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
        if (itemRoute) {
          const id = decodeURIComponent(itemRoute[1]);
          if (req.method === 'GET') {
            try {
              return send(res, 200, projects.read(id));
            } catch (error) {
              return projectFailure(res, error);
            }
          }
          if (req.method === 'PUT') {
            const body = await readJsonBody(req, res);
            if (body === undefined) return;
            try {
              const data = body.data === undefined ? store.read() : body.data;
              const result = await projects.save(id, { data, name: body.name, clientId });
              audit(actor, 'project_save', id, 'bytes=' + result.project.bytes, ip);
              return send(res, 200, result);
            } catch (error) {
              return projectFailure(res, error);
            }
          }
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req, res);
            if (body === undefined) return;
            try {
              const result = await projects.rename(id, body.name);
              return send(res, 200, result);
            } catch (error) {
              return projectFailure(res, error);
            }
          }
          if (req.method === 'DELETE') {
            try {
              const result = await projects.remove(id);
              audit(actor, 'project_delete', id, '', ip);
              log('info', '删除工程：' + id);
              return send(res, 200, result);
            } catch (error) {
              return projectFailure(res, error);
            }
          }
        }
        if (req.method !== 'OPTIONS') return fail(res, 404, '工程接口不存在', 'PROJECT_ROUTE_NOT_FOUND');
      }

      // ── 导出当前工作区为工程包 ─────────────────────────────────
      // 与服务端工程库同格式（分片 ZIP），可在另一台机器用「导入」还原。
      if (req.method === 'GET' && url.pathname === '/api/workspace/export') {
        const requested = String(url.searchParams.get('name') || '').trim();
        const current = store.read();
        const rawName = requested || (current.school && current.school.name) || '工程';
        const safeName = rawName.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-').slice(0, 80) || '工程';
        try {
          const { buffer } = encodeSnapshot(current, { name: rawName });
          audit((authSession && authSession.user && authSession.user.username) || 'local', 'workspace_export', safeName, 'bytes=' + buffer.length, (client && client.ip) || '');
          return sendBinary(res, buffer, safeName + '.zip');
        } catch (error) {
          return fail(res, 500, '打包工作区失败：' + error.message, 'WORKSPACE_EXPORT_FAILED');
        }
      }
      // ── 解包工程包（数据导入页「加载工作区」用）────────────────
      // 只解包不落盘：前端拿到 data 后自行决定载入当前工作区。
      if (req.method === 'POST' && url.pathname === '/api/workspace/unpack') {
        let buffer;
        try {
          buffer = await readRawBody(req);
        } catch (error) {
          if (error.code === 'PAYLOAD_TOO_LARGE') return fail(res, 413, '工程包超过 5 MB', 'PAYLOAD_TOO_LARGE');
          return fail(res, 400, '读取工程包失败：' + error.message, 'INVALID_BODY');
        }
        if (!isZipBuffer(buffer)) return fail(res, 400, '这不是有效的工程包（缺少 ZIP 头）', 'WORKSPACE_ARCHIVE_INVALID');
        try {
          return send(res, 200, decodeSnapshot(buffer));
        } catch (error) {
          return fail(res, 400, error.message, 'WORKSPACE_ARCHIVE_INVALID');
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/data') {
        return send(res, 200, store.read());
      }
      if (req.method === 'PUT' && url.pathname === '/api/data') {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, { error: '请求不是有效 JSON', code: 'INVALID_BODY' });
        }
        sanitizeOrphanReferences(body);
        body.dataSchemaVersion = Number(SCHEMA.version) || 1;
        if (body.roomMode !== undefined && !['simplified', 'full'].includes(body.roomMode)) {
          return send(res, 400, { error: 'roomMode 只能是 simplified 或 full', code: 'INVALID_DATA' });
        }
        const error = validateData(body);
        if (error) return send(res, 400, { error, code: 'INVALID_DATA' });
        return send(res, 200, store.write(body));
      }
      if (req.method === 'POST' && url.pathname === '/api/solve') {
        let input;
        try {
          input = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, solverFailure('请求不是有效 JSON', 'FAILED', 'INVALID_BODY'));
        }
        try {
          const output = await enqueueSolve(input, client);
          return send(res, 200, output);
        } catch (error) {
          const extra = error.code === 'QUEUE_FULL' || error.code === 'CLIENT_QUEUE_FULL'
            ? { retryAfterSeconds: error.retryAfterSeconds || 15 }
            : {};
          if (!res.writableEnded) {
            res.setHeader('Retry-After', String(extra.retryAfterSeconds || 15));
          }
          return send(res, error.statusCode || 500, solverFailure(error.message, error.status || 'FAILED', error.code));
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/solve/long') {
        let input;
        try {
          input = JSON.parse(await readBody(req));
        } catch {
          return fail(res, 400, '请求不是有效 JSON', 'INVALID_BODY');
        }
        if (!input || !Array.isArray(input.coursePlans) || !Array.isArray(input.timeSlots)) {
          return fail(res, 400, '缺少 timeSlots / coursePlans', 'INVALID_DATA');
        }
        try {
          const { taskUuid, snapshotId, ...solverInput } = input;
          const created = createLongJob(solverInput, client, {
            taskUuid,
            snapshotId,
            createdBy: authSession ? authSession.user.username : null,
          });
          if (!created.reused) {
            audit(
              (authSession && authSession.user.username) || 'desktop',
              'job_create',
              created.job.id,
              'lessons=' + created.job.lessons + ' limit=' + created.job.timeLimitSeconds + 's',
              client && client.ip,
            );
          }
          return send(res, created.reused ? 200 : 202, {
            job: longJobSummary(created.job),
            reused: created.reused,
          });
        } catch (error) {
          return fail(res, error.statusCode || 500, error.message, error.code || 'LONG_JOB_FAILED');
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/solve/jobs') {
        const visible = Array.from(longJobs.values()).filter((job) => canAccessLongJob(job, client));
        const jobs = visible
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map(longJobSummary);
        const running = visible.some((job) => job.id === longJobRunning) ? longJobRunning : null;
        return send(res, 200, { jobs, running });
      }
      const longJobByUuid = url.pathname.match(/^\/api\/solve\/jobs\/by-uuid\/([^/]+)$/);
      if (req.method === 'GET' && longJobByUuid) {
        const taskUuid = decodeURIComponent(longJobByUuid[1]);
        const job = longJobsByUuid.get(taskUuid);
        if (!job) return fail(res, 404, '任务不存在或已被清理', 'LONG_JOB_NOT_FOUND');
        if (!canAccessLongJob(job, client)) {
          return fail(res, 403, '该任务属于其他客户端，当前客户端无权读取', 'TASK_FORBIDDEN');
        }
        return send(res, 200, longJobDetail(job));
      }
      const longJobRoute = url.pathname.match(/^\/api\/solve\/jobs\/([^/]+)$/);
      if (req.method === 'GET' && longJobRoute) {
        const job = longJobs.get(decodeURIComponent(longJobRoute[1]));
        if (!job) return fail(res, 404, '长时任务不存在', 'LONG_JOB_NOT_FOUND');
        if (!canAccessLongJob(job, client)) {
          return fail(res, 403, '该任务属于其他客户端，当前客户端无权读取', 'TASK_FORBIDDEN');
        }
        return send(res, 200, longJobDetail(job));
      }
      if (req.method === 'DELETE' && longJobRoute) {
        const current = longJobs.get(decodeURIComponent(longJobRoute[1]));
        if (!current) return fail(res, 404, '长时任务不存在', 'LONG_JOB_NOT_FOUND');
        if (!canAccessLongJob(current, client)) {
          return fail(res, 403, '该任务属于其他客户端，当前客户端无权删除', 'TASK_FORBIDDEN');
        }
        try {
          const job = deleteLongJob(current.id);
          audit(
            (authSession && authSession.user.username) || 'desktop',
            'job_delete',
            job.id,
            'status=' + job.status,
            client && client.ip,
          );
          return send(res, 200, { deleted: true, id: job.id });
        } catch (error) {
          return fail(res, error.statusCode || 500, error.message, error.code || 'LONG_JOB_DELETE_FAILED');
        }
      }
      const longJobAction = url.pathname.match(/^\/api\/solve\/jobs\/([^/]+)\/(pause|resume|cancel)$/);
      if (req.method === 'POST' && longJobAction) {
        const id = decodeURIComponent(longJobAction[1]);
        const action = longJobAction[2];
        const current = longJobs.get(id);
        if (!current) return fail(res, 404, '长时任务不存在', 'LONG_JOB_NOT_FOUND');
        if (!canAccessLongJob(current, client)) {
          return fail(res, 403, '该任务属于其他客户端，当前客户端无权操作', 'TASK_FORBIDDEN');
        }
        try {
          const job = action === 'pause' ? pauseLongJob(id) : action === 'resume' ? resumeLongJob(id) : cancelLongJob(id);
          audit(
            (authSession && authSession.user.username) || 'desktop',
            'job_' + action,
            job.id,
            'status=' + job.status,
            client && client.ip,
          );
          return send(res, 200, { job: longJobSummary(job) });
        } catch (error) {
          return fail(res, error.statusCode || 500, error.message, error.code || 'LONG_JOB_FAILED');
        }
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        if (url.pathname.startsWith('/api/')) {
          return fail(res, 404, 'Not found', 'NOT_FOUND');
        }
        const distDir = path.resolve(rootDir, 'dist');
        const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
        // Linux 服务端不提供桌面 UI（排课界面只在 Electron 里跑）。
        // 显式拒绝根路径与应用 bundle，避免「把 Electron 界面搬到浏览器」的形态复活。
        if (!serverUi && (relative === 'index.html' || relative === '' || relative.startsWith('assets/'))) {
          // 直连 4317 时给运维一个有用去处，而不是干巴巴的 404。
          if (relative === '' || relative === 'index.html') {
            res.statusCode = 302;
            res.setHeader('Location', '/site/');
            res.end();
            return;
          }
          return fail(res, 404, 'Not found', 'NOT_FOUND');
        }
        let target = path.resolve(distDir, relative);
        if (!target.startsWith(distDir + path.sep) && target !== path.resolve(distDir, 'index.html')) {
          return fail(res, 403, 'Forbidden', 'FORBIDDEN');
        }
        // 目录形态（/site/）没有 index 兜底，显式补一次，避免直连时 404。
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          const dirIndex = path.join(target, 'index.html');
          if (fs.existsSync(dirIndex)) target = dirIndex;
        }
        // 未知路径不回落到 index.html，否则任意 URL 都会拿到排课界面。
        if (!serverUi && !fs.existsSync(target)) {
          return fail(res, 404, 'Not found', 'NOT_FOUND');
        }
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          target = path.resolve(distDir, 'index.html');
        }
        if (!fs.existsSync(target)) return fail(res, 404, 'Not found', 'NOT_FOUND');
        const immutable = target.startsWith(path.join(distDir, 'assets') + path.sep);
        return sendFile(req, res, target, immutable);
      }
      fail(res, 404, 'Not found', 'NOT_FOUND');
    } catch (error) {
      const status = error && error.statusCode ? error.statusCode : 500;
      const code = error && error.code ? error.code : 'SERVER_ERROR';
      send(res, status, { error: error instanceof Error ? error.message : '服务异常', code });
    }
  });
  server.on('error', (error) => log('error', 'API 服务异常：' + error.message));
  server.on('close', () => {
    // A long solve can outlive the listening socket. Kill it so the process
    // (and a test run) can exit; the next start marks the job "interrupted".
    shuttingDown = true;
    for (const [id, child] of longChildren) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      longChildren.delete(id);
    }
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 0;
  server.maxConnections = Math.max(32, config.maxClients * 16);
  server.applyConfig = (patch) => applyConfig(patch);
  server.listen(port, bindHost, () => {
    // port 0 asks the OS for a free port; keep the resolved value for re-binds.
    port = server.address().port;
    log('info', '服务启动：http://' + bindHost + ':' + port);
    log('info', 'Java 求解器：' + (javaInfo.available ? 'Java ' + (javaInfo.version || 'unknown') : '不可用'));
    log('info', '求解线路：' + jarPath + (fs.existsSync(jarPath) ? '（已就绪）' : '（未构建）'));
    log(
      'info',
      '限额：电脑 ' + config.maxClients + ' · 并发 ' + effective.maxConcurrentJobs + ' · 队列 ' + config.queueCapacity + ' · 超时 ' + config.jobTimeoutSeconds + 's',
    );
    for (const warning of startupWarnings) log('warn', warning);
  });
  return server;
}

module.exports = { startApi, validateData, sanitizeOrphanReferences };











