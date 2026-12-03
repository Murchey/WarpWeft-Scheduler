const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const scriptPath = path.join(root, 'services', 'solver-java', process.platform === 'win32' ? 'build.ps1' : 'build.sh');

/**
 * Windows 下优先用 PowerShell 7（pwsh），没有时才退回 Windows PowerShell 5.1。
 *
 * 为什么：build.ps1 里有中文提示，而 PowerShell 5.1 在没有 BOM 时按系统 ANSI
 * 代码页读取脚本——GitHub Actions 的英文 runner 是 cp1252，中文会被拆成乱码，
 * 脚本直接语法错误（现场就是 CI 在 build:solver 这一步挂掉）。
 * 脚本本身已经补了 UTF-8 BOM，pwsh 默认也按 UTF-8 读，两重保险。
 */
function powershellCandidates() {
  const scriptArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
  return [
    ['pwsh', scriptArgs],
    ['powershell', ['-ExecutionPolicy', 'Bypass', '-File', scriptPath]],
  ];
}

function run(command, args) {
  return spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env });
}

let result;
if (process.platform === 'win32') {
  // ENOENT（没装 pwsh）才切换下一个；其他错误直接交给下面的统一处理
  for (const [command, args] of powershellCandidates()) {
    result = run(command, args);
    if (!result.error || result.error.code !== 'ENOENT') break;
  }
} else {
  result = run('bash', [scriptPath]);
}

if (result.error) {
  console.error('无法启动 Java Solver 构建：' + result.error.message);
  process.exit(1);
}
if (result.status !== 0) {
  console.error('Java Solver 构建失败，退出码 ' + (result.status ?? 'unknown'));
  process.exit(result.status || 1);
}
