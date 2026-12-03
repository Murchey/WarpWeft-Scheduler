const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist', 'release', 'out', 'coverage']);

function findPs1(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      findPs1(path.join(dir, entry.name), found);
    } else if (entry.name.endsWith('.ps1')) {
      found.push(path.join(dir, entry.name));
    }
  }
  return found;
}

/**
 * 回归：Windows PowerShell 5.1 在没有 BOM 时按系统 ANSI 代码页读取脚本。
 * GitHub Actions 的英文 runner 是 cp1252，含中文的 .ps1 会被拆成乱码并整段语法错误
 * （现场：CI 在 build:solver 这一步报 "Unexpected token"，本机因系统代码页是 UTF-8 而不复现）。
 */
test('所有 PowerShell 脚本都以 UTF-8 BOM 开头', () => {
  const files = findPs1(root);
  assert.ok(files.length > 0, '没有找到任何 .ps1 脚本，测试本身可能失效');
  const missing = files
    .filter((file) => {
      const buf = fs.readFileSync(file);
      return !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf);
    })
    .map((file) => path.relative(root, file));
  assert.deepEqual(missing, [], '这些脚本缺少 UTF-8 BOM，Windows CI 会按 ANSI 读成乱码：' + missing.join(', '));
});

test('PowerShell 脚本能按 UTF-8 正确解码，没有替换字符', () => {
  const broken = findPs1(root).filter((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return text.includes('�');
  }).map((file) => path.relative(root, file));
  assert.deepEqual(broken, [], '这些脚本含无法解码的字节：' + broken.join(', '));
});
