/**
 * 测试命令的分类只影响挖掘，保留送达与修复配对使用的精确指纹。
 * 输入是完整脱敏后的命令与输出。按命令位置判断，避免把 grep/echo 参数当成测试。
 */
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:go|py|dart|rb)|(?:^|\/)test_[^/]+\.py|tests?\.(?:cs|java|kt|php)|\.tests?\.ps1)$/i;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py|go|cs|java|kt|php|rb|dart|ps1)$/i;
const FAIL_LINE = /^(?:test at\s|fail(?:ed)?\s|not ok\s|✖\s|×\s|location:\s|error\s+collecting\s)/i;

function fileOf(value, explicit = false, selected = []) {
  if (!value || value.length > 1024) return '';
  let path = value.replace(/\\/g, '/').replace(/^['"(]+|['"),;]+$/g, '')
    .replace(/::.*$/, '').replace(/:\d+(?::\d+)?$/, '')
    .replace(/^file:\/\//i, '').replace(/^\.\//, '');
  if (path.startsWith('-') || /[*?<>|]/.test(path) || !SCRIPT_FILE.test(path)) return '';
  const dir = /(?:^|\/)(?:__tests__|tests?|spec)\//i.exec(path);
  if (!dir && !explicit && !TEST_FILE.test(path)) return '';
  if (dir && /^(?:\/|[a-z]:\/)/i.test(path)) {
    // 失败行给绝对路径、命令给唯一相对路径时，保留测试目录之前的子包路径。
    if (selected.length === 1 && path.endsWith('/' + selected[0])) return selected[0];
    path = path.slice(dir.index + 1);
  }
  return path.slice(0, 320);
}

function runnerFiles(words, depth, category) {
  let at = 0;
  while (/^[a-z_]\w*=/i.test(words[at] || '')) at++;
  const exe = () => (words[at++] || '').split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|bat|cmd|ps1)$/, '');
  let tool = exe();
  if (!depth && /^(?:cmd|powershell|pwsh|bash|sh)$/.test(tool)) {
    const n = words.findIndex((w) => /^(?:\/c|-c|-command|-lc)$/i.test(w));
    return n < 0 ? null : testRunnerFiles(words.slice(n + 1).join(' '), 1, category);
  }
  if (tool === 'uv' && words[at] === 'run') { at++; tool = exe(); }
  if (tool === 'npx' || tool === 'bunx') tool = exe();
  const packageManager = /^(?:npm|pnpm|yarn|bun)$/.test(tool);
  if (packageManager) {
    while (/^(?:--prefix|--cwd|-C|--filter|-w|--workspace)$/.test(words[at])) at += 2;
    if (/^(?:run|exec|run-script)$/.test(words[at])) at++;
    tool = exe();
  }
  const args = words.slice(at);
  const first = args[0] || '';
  const nodeTest = tool === 'node' && args.includes('--test');
  const match = (packageManager && /^test(?::[\w-]+)?$/.test(tool)) ||
    /^(?:jest|vitest|mocha|ava|pytest|py\.test|phpunit|ctest|rspec)$/.test(tool) ||
    (nodeTest && !args.some((a) => /^(?:-e|--eval|-p|--print)$/.test(a))) ||
    (/^(?:py|python[0-9.]*)$/.test(tool) && /^-m\s+(?:pytest|unittest)\b/.test(args.slice(0, 2).join(' '))) ||
    (/^(?:playwright|dotnet|go|cargo|deno|flutter|dart|mvnw?|gradle|gradlew)$/.test(tool) && args.includes('test')) ||
    (tool === 'node' && TEST_FILE.test(first));
  return match ? args.map((w) => fileOf(w, nodeTest)).filter(Boolean) : null;
}

function testRunnerFiles(command, depth, category) {
  const words = [];
  for (const [word] of command.matchAll(/"[^"]*"|'[^']*'|[^\s;&|"'<>]+|[;&|\n]/g)) {
    if (/^[;&|\n]$/.test(word)) {
      if (!words.length) continue;
      const files = runnerFiles(words, depth, category);
      if (files) return files;
      if (category === 'pwsh_parser_error') return null;
      if (category === 'build_error' && words.some(w => /^(?:build|compile|tsc|msbuild)(?:\.cmd|\.exe)?$/i.test(w))) return null;
      words.length = 0;
    } else words.push(word.replace(/^['"]|['"]$/g, ''));
  }
  return runnerFiles(words, depth, category);
}

/** null 表示非测试命令；空串表示确实是测试，但无法唯一确定文件。 */
export function failedTestFile(command, output, category = '') {
  const files = testRunnerFiles(String(command || ''), 0, category);
  if (!files && category !== 'test_failure') return null;
  const selected = [...new Set(files)];
  let fromBody = '';
  for (const raw of String(output || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(?:✔|✓|pass\b|ok\s+\d+\b)/i.test(line)) continue;
    const failure = FAIL_LINE.test(line);
    for (const word of line.split(/\s+/)) {
      const path = fileOf(word, failure, selected);
      if (!path) continue;
      if (failure) return path;
      fromBody ||= path;
    }
  }
  return selected.length === 1 ? selected[0] : fromBody;
}
