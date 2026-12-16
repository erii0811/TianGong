/**
 * 天工 DSH（@erii0811/tiangong-dsh）上游白名单同步与校验脚本
 * - GPL-3.0-only：所有上游白名单模块原样存放在 src/upstream/，不修改内容
 * - 默认模式：从指定 git ref（默认 upstream/main）按白名单拉取 14 个文件并刷新 docs/REUSE.md
 * - --check 模式：校验 src/upstream/ 下 14 个文件是否存在、与 docs/REUSE.md 记录的 SHA-256 一致且无越界相对导入
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const UPSTREAM_DIR = join(REPO_ROOT, 'src', 'upstream');
const REUSE_DOC = join(REPO_ROOT, 'docs', 'REUSE.md');

export const UPSTREAM_WHITELIST = Object.freeze([
  { name: 'atomic-fs.mjs', reason: '原子写盘（atomicWriteFileSync）与跨进程文件锁（withFileLockSync）' },
  { name: 'checked-json.mjs', reason: '重复键检测与严格 JSON 解析（tiangong-home 传递依赖）' },
  { name: 'error-fingerprint.mjs', reason: '报错归一化、噪声剥离与错误信号识别（M1 报错类触发提醒）' },
  { name: 'evolution-contract.mjs', reason: '记忆类型、送达优先级常量与配额契约（memory-delivery-format 传递依赖）' },
  { name: 'managed-temp.mjs', reason: '受管临时文件与目录所有权校验辅助（atomic-fs v0.28.0 传递依赖）' },
  { name: 'memory-delivery-format.mjs', reason: '首轮记忆索引优先级排序、任务相关度加权、token 估算、截断与脱敏格式化' },
  { name: 'memory-file-guard.mjs', reason: '人工编辑记忆文件安全守卫与脱敏备份辅助' },
  { name: 'memory-files.mjs', reason: 'Markdown YAML Frontmatter 编解码、内容哈希与 MEMORY.md 索引维护' },
  { name: 'path-glob.mjs', reason: '零依赖路径 glob 匹配引擎（M1 路径类触发提醒）' },
  { name: 'privacy-redact.mjs', reason: '凭据识别（findCredentials）与多级脱敏（redactCredentials*）' },
  { name: 'repo-memory-key.mjs', reason: '仓库级记忆键辅助函数' },
  { name: 'text-file-encoding.mjs', reason: '严格 UTF-8 / BOM 解码与异常编码检测（memory-file-guard 传递依赖）' },
  { name: 'tiangong-home.mjs', reason: '~/.tiangong 只读路径解析与受管路径安全判定（M1 只读挂载外部源）' },
  { name: 'workspace-key.mjs', reason: '工作区路径归一化、Windows 盘符大小写还原与 Git worktree 主仓折叠' },
]);

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function checkLocalImports(name, text) {
  const allowed = new Set(UPSTREAM_WHITELIST.map((item) => item.name));
  const problems = [];
  for (const match of text.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec.startsWith('node:')) continue;
    if (!spec.startsWith('./') || spec.includes('..') || !allowed.has(spec.slice(2))) {
      problems.push(`${name} contains disallowed import: ${spec}`);
    }
  }
  return problems;
}

function parseReuseHashes(markdown) {
  const map = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`src\/upstream\/([^`]+)`\s*\|\s*`src\/core\/[^`]+`\s*\|\s*`([0-9a-f]{64})`\s*\|/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

function renderReuseDoc(commitSha, refName, rows) {
  const lines = [
    '# 上游白名单复用登记表（`src/upstream/`）',
    '',
    '- 上游仓库：<https://github.com/jlxzl/TianGong>',
    `- 上游基准 Ref：\`${refName}\``,
    `- 上游基准 Commit：\`${commitSha}\``,
    '- 许可证：`GPL-3.0-only`（完整继承上游版权与许可声明，随包分发源码）',
    '- 维护纪律：`src/upstream/` 内文件**严禁手工修改**；行为适配一律写在 `src/dsh/`。升级上游时运行 `npm run sync:upstream`，校验完整性运行 `npm run verify:upstream`。',
    '',
    '| 本地路径 | 上游路径 | SHA-256 | 体积 | 复用原因 |',
    '|---|---|---|---|---|',
  ];
  for (const r of rows) {
    lines.push(`| \`src/upstream/${r.name}\` | \`src/core/${r.name}\` | \`${r.sha256}\` | ${Math.round(r.bytes / 1024)} KB | ${r.reason} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function runCheck() {
  if (!existsSync(REUSE_DOC)) {
    throw new Error(`Missing ${REUSE_DOC}`);
  }
  const recorded = parseReuseHashes(readFileSync(REUSE_DOC, 'utf8'));
  const allowed = new Set(UPSTREAM_WHITELIST.map((item) => item.name));
  const errors = [];
  if (existsSync(UPSTREAM_DIR)) {
    for (const entry of readdirSync(UPSTREAM_DIR)) {
      if (!allowed.has(entry)) {
        errors.push(`Unexpected non-whitelisted file in src/upstream/: ${entry}`);
      }
    }
  }
  for (const item of UPSTREAM_WHITELIST) {
    const filePath = join(UPSTREAM_DIR, item.name);
    if (!existsSync(filePath)) {
      errors.push(`Missing upstream file: src/upstream/${item.name}`);
      continue;
    }
    const buf = readFileSync(filePath);
    const actual = sha256Of(buf);
    const expected = recorded.get(item.name);
    if (!expected) {
      errors.push(`Missing SHA-256 entry in docs/REUSE.md for ${item.name}`);
    } else if (actual !== expected) {
      errors.push(`SHA-256 mismatch for src/upstream/${item.name}: expected ${expected}, got ${actual}`);
    }
    errors.push(...checkLocalImports(item.name, buf.toString('utf8')));
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`[verify:upstream] ${e}`);
    process.exit(1);
  }
  console.log(`[verify:upstream] OK: ${UPSTREAM_WHITELIST.length} verbatim upstream files verified.`);
}

function runSync(refName) {
  const commitSha = execFileSync('git', ['rev-parse', refName], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  mkdirSync(UPSTREAM_DIR, { recursive: true });
  const rows = [];
  for (const item of UPSTREAM_WHITELIST) {
    const buf = execFileSync('git', ['show', `${commitSha}:src/core/${item.name}`], { cwd: REPO_ROOT });
    const problems = checkLocalImports(item.name, buf.toString('utf8'));
    if (problems.length > 0) {
      throw new Error(`Upstream closure drift detected:\n${problems.join('\n')}`);
    }
    writeFileSync(join(UPSTREAM_DIR, item.name), buf);
    rows.push({
      name: item.name,
      bytes: buf.length,
      sha256: sha256Of(buf),
      reason: item.reason,
    });
  }
  writeFileSync(REUSE_DOC, renderReuseDoc(commitSha, refName, rows), 'utf8');
  console.log(`[sync:upstream] Synced ${rows.length} files from ${refName} (${commitSha.slice(0, 12)}) and updated docs/REUSE.md.`);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  if (args.includes('--check')) {
    runCheck();
  } else {
    const refIdx = args.indexOf('--ref');
    const refName = refIdx >= 0 && args[refIdx + 1] ? args[refIdx + 1] : 'upstream/main';
    runSync(refName);
  }
}
