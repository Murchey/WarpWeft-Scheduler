# 用户反馈 6 项：落地记录（2026-11-29）

> 方案见 `docs/feature-requests-2026-11-29.md`。本文只记录**已经进代码并验证过**的部分。

## 状态

| 项 | 状态 | 关键改动 |
|---|---|---|
| 1 班主任导致「不负责 XX 班」 | ✅ | 班主任本班改为隐含绑定，四处校验同口径 |
| 2 班会课指定节次 | ✅ | 走班组新增 `fixedSlotIds`（契约 / Java / 界面 / 导入） |
| 2C 课时算术提示 | ✅ | 提示改成「课时 + 走班 > 时间格，超出 N 节」 |
| 3 教师禁排一周多天 | ✅ | 一行多天 / 节次区间 / 不同天不同节次 + 周网格 |
| 4 拆班两位老师不同学科 | ✅ | 并行班新增 `subjectId`，统计与导出按并行班学科计数 |
| 5 待排区 | ✅ | 课表下方待排区，可点选/拖动放回，也可把已排课程退回 |
| 6 联动教师课表 | ✅ | 选中课程时右侧显示该教师整周课表，可互相点选 |
| 7 导入透明 | ✅ | 走班组表、未识别列提示、schema v5 |

## 1 班主任隐含绑定

**问题**：导入把班主任回写到「负责班级」，而该列语义是「留空 = 不限」。
回写后变成「只限本班」，该教师所有跨班课被判为「不负责班级」。
实测用户那份 xlsx 会误报 **55 条计划 / 30 位教师**。

**改法**：负责班级 = 显式列表 ∪ 本人担任班主任的班；列表为空仍是「不限」。五处同口径：

- `apps/renderer/src/teacherAssignment.ts` `classIdsForTeacher`
- `packages/validation/src.ts` `validateInput`
- `server/api/api.cjs` `validateData`（`boundClassNamesOf`）
- `services/solver-java/.../SolverProtocol.java`
- `apps/renderer/src/main.tsx` `preflight`

界面在「负责班级」列与选择框里标注「班主任：某班」，让隐含绑定可见。

**验证**（`validateData` A/B）：

```
负责班级留空（不限） + 排 2 班            => null
负责班级=3 班 + 排 2 班                    => 教师「王某金」不负责班级「高一（2）班」
负责班级=3 班 + 排本班（班主任隐含）        => null
```

## 2 走班组固定时段

`ElectiveGroup.fixedSlotIds`，第 i 次课固定在 `fixedSlotIds[i]`。

- Java：`ElectiveGroup` 加字段，`placeElectiveGroup(state, data, group, lesson, random)`
  在有固定时段时只尝试该时段，并且**先 `reserveGroupFixed` 占位**再排常规课，
  否则「周四第7节」会被普通课抢走。
- 界面：走班组卡片新增「固定时间」按钮，复用 `FixedSlotsDialog`，上限 = 每周节数；
  缩短周节数时自动截断固定列表，避免留下非法数据。
- 导入：`走班组` 表第 5 列「固定时间」。
- 校验：API 报「固定时间不存在 / 重复 / 超过每周节数」；Java 协议同样拦。

## 2C 课时算术

`electiveSlack` 增加 `load` / `slotCount` / `overflow`，并新增 `overfull` 桶。
提示分两支：

- `slack === 0`：课时正好占满全部时间格 → 提示「占满全部时间格」并给三种解法；
- `load + need > slotCount`：→「排 13 节 + 走班 3 格 > 15 格，超出 2 节」。

## 3 教师时间

新增解析器（`packages/import-export`，渲染层经 `teacherTimeSheet.ts` 复用）：

| 写法 | 结果 |
|---|---|
| `周一` + `1;2` | 原格式，不变 |
| `周一、周三` + `1-4` | 两个星期 × 4 节 = 8 条 |
| `1 - 4`（带空格） | 仍然解析成 1–4（旧实现静默只禁首末两节） |
| `周一:1-2；周三:5-6` | 不同天不同节次 |

无法识别的片段会**报错**而不是静默丢弃。模板导出把同节次的星期合并成一行：
用户那份数据 265 行 → 约 120 行。

界面：每位教师一张周网格，点选/拖动刷选，行首列首切换整天整节。

## 4 拆班不同学科

`ElectiveBlock.subjectId`（缺省沿用组学科）。求解器写入 Entry 时用
`block.resolvedSubjectId(group.subjectId)`，输出条目也带上 `subjectId`。

下游统一走 `entrySubjectId()` / `entrySubjectName()`（`selectors.ts`）：
课表卡片、导出、统计（`SubjectRow.elective` + 导出列「走班课时」）。

## 5 待排区

课表下方固定一条待排区，列出当前班级/教师未排课时：

- 点一条 → 课表里可放的空格显示虚线高亮 → 点空格放回；
- 直接拖进课表（`application/x-warpweft-plan`）；
- 选中已排课程 → 「把选中课程退回待排区」。

判定复用 `checkPlacePlan`（固定时间 / 配对 / 时段类型 / 教师不可用 / 班级教师冲突），
教室由 `roomForPlacement` 自动挑（优先「班级名+教室」，再按类型容量）。

## 6 联动教师课表

选中任意课程 → 右侧面板显示该教师整周课表，点右栏任一格会选中对应课程、
左侧同步高亮。「联动教师课表」开关可关闭；窄屏（<1180px）自动改为上下堆叠；
打印与沉浸模式下隐藏。

## 7 导入透明

- 模板新增「走班组」表（简化模式也导出），一行写完班会/合班/拆班，
  支持固定时间与并行班各自学科。
- 表头为空但有内容的列不再静默丢弃：导入预览列出列名与前几行内容，
  并提示改写成「固定时间」「走班组固定时间」或「排课规则」。
- 模板导出改为带当前工作区数据（导出即现状）。
- `data-schema.json` → v5，声明 `electiveFixedSlots` / `electiveBlockSubjects` /
  `teacherAvailabilityMultiDay`，旧服务端会被 min-schema 检查拦住而不是默默排错。

## 用户那份真实数据的实测

`docs/test-data/warpweft-data-2026-11-28.xlsx`：

| 项 | 结果 |
|---|---|
| 班级 / 教师 / 教学计划 | 42 / 182 / 547 |
| 教师时间 | 265 行，全部解析成功，共 789 个禁排格（旧实现同口径 806，差异来自重复格去重） |
| 未识别列 | 「学科」C 列、「教学计划」K 列，现在会在预览里提示 |
| 导入后 `validateData` | `null`（通过） |

唯一仍需用户补的数据：教学计划里 14 行引用「朱某康」，但教师表 182 人里没有这个人
（教师时间表也引用了他 5 行）。修好第 1 条后这不再是「不负责班级」，而是
「引用了不存在的教师」，需要用户补上该教师。

## Linux / 网页版同步

本批改动都在桌面与 Linux 共用的代码里（`server/api`、`packages/*`、Java jar、`data-schema.json`），
所以 Linux 端不需要另写一套实现，但**打包产物必须重出**：

| 产物 | 结果 |
|---|---|
| `dist/linux/warpweft-linux-server-0.1.1.tar.gz` | 已重出；包内 schema v5，capabilities 含三个新特性 |
| `dist/linux/warpweft-linux-webapp-0.1.1.tar.gz` | 已重出；bundle 内含「待排区 / 联动教师课表 / 周网格 / 走班组 / 超出」文案 |

验证方式（解包实跑，不是看日志）：

- `/api/health` → `schemaVersion: 5`，新 capabilities 全为 true
- `/site/` → 200（官网随包）
- `PUT /api/data` 写一份带 `fixedSlotIds` 与并行班 `subjectId` 的 `electiveGroups` → 200，回读字段完整

顺带修掉一个只在 Linux/服务端侧才会暴露的问题：**走班组引用的班级/教师/学科/时段被删除后，
服务端的 `sanitizeOrphanReferences` 没有处理走班组**，导致之后每次保存都报
「走班组引用了不存在的 X」。现在按引用修：能修的（班级列表、固定时段、并行班学科）修掉，
整组已无法表达的（学科没了 / 没有班级 / 没有并行班）才删除；UI 删除引用资源时也会先拦住并提示。

## 修复：未指定教师被误判为硬冲突（2026-12-02）

现象：导入真实数据后自动排课，课表检测报 **45 项硬冲突**，全部是
`课表条目引用了不存在的资源：缺少：教师；… 教师「未知教师」`，涉及「自习」等未指定教师的课。

原因链条：

1. 教学计划允许教师留空（模板「教师（选填）」），求解器却要求每条计划都有教师，
   于是客户端给每份空教师计划生成合成 id `__unassigned__:<planId>`；
2. 求解结果回到界面时清成 `teacherId: ''`（44 节自习课）；
3. `packages/inspection` 的引用校验写成 `if (!teachers.has(entry.teacherId))`，
   **空字符串被当成"引用了不存在的教师"**；这些条目随即被剔除，
   连带触发一条聚合的「还有 44 课时未排」→ 44 + 1 = 45 项硬冲突；
4. 检测不通过 → 保存正式版被门禁拦死。

修复：

- `packages/inspection/src.ts`：空教师视为「未指定教师」而不是缺失引用；
  教师冲突分组、教师不可用、教师类规则（每日上限 / 连续上限 / 半天无课）
  全部跳过未指定教师的课——它们不属于任何一位教师。
- `apps/renderer/src/unassignedTeacher.ts`（新）：把合成 id 的生成/还原/读盘归一
  收进一个模块；**读回旧工作区时自动清掉残留的合成 id**，用户不必重排也能恢复。
- `applyLongResult`：长时任务结果先还原合成教师再校验，否则这些课时会被整批丢弃，
  长任务永远显示「未排满」。
- `packages/statistics/src.ts`：未指定教师的计划聚成「未指定教师」一行，不再显示空名字。

验证（真实数据 + 真实求解器）：

```
导入 42 班 / 183 教师 / 547 计划 / 1667 课时
求解 COMPLETED，1667/1667，未排 0
检测：硬冲突 0，未排 0，「可以保存为正式版」
```

用户已有的候选课表（44 条空教师条目）**无需重新排课**，重新打开即通过检测。

## 测试

`node --test tests/*.test.cjs` → **362 条通过**（原 344 条）。

新增/更新：

- `tests/java-electives.test.cjs`：固定时段落在指定格、预留不被常规课抢占、
  两个并行班不同学科、固定时段不存在被拒。
- `tests/elective-slack.test.cjs`：`overfull` 桶与「超出 N 节」文案。
- `tests/teacher-time-sheet.test.cjs`（新）：多天、区间、带空格、不同天不同节次、旧格式回归、模板合并。
- `tests/dnd.test.cjs`：`checkPlacePlan` 六种拒绝原因、`roomForPlacement` 选教室。
- `tests/import-export.test.cjs`：未识别列、走班组表导出与回读。
