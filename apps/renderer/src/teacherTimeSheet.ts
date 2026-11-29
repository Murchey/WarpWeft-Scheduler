// 教师时间表的解析与导出统一放在 packages/import-export，渲染层与模板/测试共用同一份实现。
export {
  parseDay,
  parseDayList,
  parsePeriodList,
  parseTeacherTimeRow,
  formatPeriodList,
  formatDayList,
  teacherTimeRowsOf,
} from '../../../packages/import-export/src';
export type { TeacherTimeEntry } from '../../../packages/import-export/src';
