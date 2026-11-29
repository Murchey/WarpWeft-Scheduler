const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'apps', 'renderer', 'src');

function readSource(name) {
  return fs.readFileSync(path.join(srcDir, name), 'utf8');
}

/**
 * 界面文案回归：只锁住最容易回退的几条硬约定，
 * 不做全文措辞校验（那会变成一堆没人看的失败）。
 */
test('界面不再直接渲染求解器原始状态', () => {
  const offenders = [];
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.endsWith('.tsx') && !file.endsWith('.ts')) continue;
    const source = readSource(file);
    // 允许出现在逻辑判断里（includes/===），只禁止出现在 JSX 文本或模板字符串中输出。
    for (const match of source.matchAll(/\{\s*[a-zA-Z0-9_?.!]*result\.status\s*\}/g)) {
      offenders.push(file + ': ' + match[0]);
    }
  }
  assert.deepEqual(offenders, [], '这些位置直接把求解器状态渲染到界面，应改走 runResultText：' + offenders.join(' | '));
});

test('不再使用 window.confirm（原生确认框已被自绘对话框替代）', () => {
  const offenders = [];
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.endsWith('.tsx') && !file.endsWith('.ts')) continue;
    if (file === 'confirm.tsx') continue;
    const source = readSource(file);
    if (/window\.confirm\s*\(/.test(source)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], '这些文件仍在使用 window.confirm：' + offenders.join(', '));
});

test('导航文案不再出现「最终课表」', () => {
  const nav = fs.readFileSync(path.join(srcDir, 'i18n', 'domains', 'nav.ts'), 'utf8');
  assert.ok(nav.includes("'nav.final': '课表检测'"), '导航应显示「课表检测」');
  assert.ok(!nav.includes("'最终课表'"), '导航文案里不应再有「最终课表」');
});

test('术语表记录了禁止说法', () => {
  const glossary = fs.readFileSync(path.join(root, 'docs', 'ui-glossary.md'), 'utf8');
  assert.ok(glossary.includes('无解'), '术语表应说明「无解」是禁止措辞');
  assert.ok(glossary.includes('课表检测'), '术语表应说明页面命名为「课表检测」');
});

test('启动页必须有常驻的「新建工程」入口', () => {
  const launcher = readSource('ProjectLauncher.tsx');
  // 回归：新建入口曾只藏在底部「输入框 → 新建空白工程」，输入为空时按钮禁用，
  // 用户看不出这一页能新建工程。现在必须有独立的常驻区块与回调。
  assert.ok(launcher.includes('launcher-new'), '启动页缺少常驻的新建工程区块');
  assert.ok(launcher.includes('launcher.newProject'), '启动页缺少新建工程文案词条');
  assert.ok(/onNewProject/.test(launcher), '启动页缺少 onNewProject 回调');
});

test('启动页的新建入口不再依赖输入框是否有内容', () => {
  const launcher = readSource('ProjectLauncher.tsx');
  // 旧实现：<button disabled={props.busy || !draftName.trim()}>，空输入即禁用。
  assert.ok(!/disabled=\{[^}]*draftName/.test(launcher), '新建按钮不应再因输入框为空而禁用');
  const newSection = launcher.match(/launcher-new[\s\S]{0,400}/);
  assert.ok(newSection, '未找到新建工程区块');
  assert.match(newSection[0], /onClick=\{props\.onNewProject\}/, '新建工程按钮应直接调用 onNewProject');
});

test('新建工程走同一个命名对话框，不再另造一个弹窗', () => {
  const main = readSource('main.tsx');
  assert.ok(main.includes("mode: 'create'"), '命名对话框缺少 create 模式');
  assert.ok(main.includes('launcher.newProjectDialog.title'), '缺少新建工程的对话框标题词条');
  // 对话框标题/按钮必须随模式切换，否则从启动页新建时会显示"保存为工程"。
  assert.ok(main.includes("creatingProject ? 'launcher.newProjectDialog.title'"), '对话框标题没有按模式切换');
});
