/**
 * §13.8 离线校准，提案、导入和运行索引都无权提供或修改通过依据。
 * 只随代码携带匿名计数。规则语义变化必须升版本并按原窗重跑 replay-command-guard。
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GUARD_RULE_VERSION, normalizeGuardPatterns } from './command-guard.mjs';

// 每行是 [本次命中位集，同会话此前命中位集，次数，风险次数]。位次按 patterns 升序。
// 逐笔先取模式并集再计数，避免同一命令算多遍；子集首拦可能前移或后移，不能照搬全集误拦率。
// 仅非零退出且回执明确指向 PowerShell 或正则解析错误时扣除风险。
// 历史 inline_script_syntax 可能只是文件不存在，按不确定处理，成功及未知也一律计风险。
const FROZEN = {
  version: 1,
  total: 6009,
  patterns: [
    'git && :assign', 'node -e :escaped_quote', 'node -e :unchecked_read',
    'node :variable_redirect', 'pnpm :chained_dir', 'pwsh -command :escaped_quote',
    'python -c :escaped_quote', 'python :heredoc', 'rg :escaped_quote'
  ],
  groups: [
    [1, 0, 1, 0],
    [2, 0, 48, 23], [2, 2, 34, 32], [2, 4, 5, 2], [2, 6, 13, 8], [2, 256, 1, 1],
    [4, 0, 11, 11], [4, 2, 7, 7], [4, 4, 21, 21], [4, 6, 25, 25],
    [8, 0, 1, 1], [8, 264, 2, 2],
    [16, 0, 1, 1],
    [32, 0, 2, 1], [32, 32, 1, 1],
    [64, 0, 21, 18], [64, 64, 26, 20], [64, 256, 5, 3], [64, 320, 2, 2],
    [128, 0, 1, 0],
    [256, 0, 7, 3], [256, 6, 1, 0], [256, 8, 1, 0], [256, 256, 1, 1]
  ]
};

/** 只供离线重放核对，不能写回，也不返回内部记录的引用。 */
export function verifyGuardReplay(summary) {
  return FROZEN.version === GUARD_RULE_VERSION && isDeepStrictEqual(summary, FROZEN);
}

export function calibratedGuardPatterns() {
  return FROZEN.version === GUARD_RULE_VERSION ? [...FROZEN.patterns] : [];
}

export function guardCalibration(patterns) {
  const normalized = normalizeGuardPatterns(patterns);
  const { version, total, groups } = FROZEN;
  if (!normalized || version !== GUARD_RULE_VERSION) return null;
  let mask = 0;
  for (const pattern of normalized) {
    const index = FROZEN.patterns.indexOf(pattern);
    if (index < 0) return null;
    mask |= 1 << index;
  }
  let evidence = 0;
  let warnRisk = 0;
  let denyRisk = 0;
  for (const [hit, prior, count, risk] of groups) {
    if (!(hit & mask)) continue;
    evidence |= hit;
    if (!(prior & mask)) warnRisk += risk;
    denyRisk += risk;
  }
  if (!mask || (evidence & mask) !== mask) return null;
  const digest = createHash('sha256').update(JSON.stringify([version, normalized])).digest('hex');
  return { version, digest, total, warnRisk, denyRisk, warn: warnRisk * 100 <= total, deny: denyRisk === 0 };
}

export function guardModeAllowed(patterns, mode) {
  return (mode === 'warn' || mode === 'deny') && guardCalibration(patterns)?.[mode] === true;
}
