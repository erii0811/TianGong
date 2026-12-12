/**
 * 天工（TianGong）常驻规则接入的编码与换行回归测试
 * - UTF-8（含 BOM）、UTF-16 LE / BE（含 BOM 与无 BOM）、GBK 的规则文件接入再撤销后字节级还原；只追加或删除那一行的字节
 * - 没有结尾换行的文件接入时补的换行在撤销时一并去掉；无法识别的编码拒绝写入；规则文件是符号链接时写到链接指向的文件
 * - 全部为合成内容，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getResidentRuleStatus, requestResidentRuleChange } from '../src/core/resident-rule-link.mjs';
import { decodeTextFile, encodeText } from '../src/core/text-file-encoding.mjs';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const COLD = () => ({ cold: true, reason: '' });
const WARM = () => ({ cold: false, reason: 'running' });

function setupEnv() {
  const base = mkdtempSync(join(tmpdir(), 'tg-rule-enc-'));
  tempDirs.push(base);
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'antigravity');
  const configRoot = join(base, 'config');
  for (const d of [dataDir, appDataDir, configRoot]) mkdirSync(d, { recursive: true });
  return { base, opts: { dataDir, appDataDir }, rulesPath: join(configRoot, 'AGENTS.md') };
}

function utf16le(text, bom = true) {
  const body = Buffer.from(text, 'utf16le');
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function utf16be(text) {
  return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
}

const SAMPLES = [
  ['UTF-8 LF 有结尾换行', () => Buffer.from('# 我的规则\n\n- 全程中文\n', 'utf8')],
  ['UTF-8 CRLF 无结尾换行', () => Buffer.from('@[全局约定](./notes/x.md)\r\n\r\n# 我的规则\r\n\r\n- 全程中文', 'utf8')],
  ['UTF-8 带 BOM 无结尾换行', () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 规则\n- 中文', 'utf8')])],
  ['空文件', () => Buffer.alloc(0)],
  ['UTF-16 LE 带 BOM（PowerShell 5.1 Out-File 默认）', () => utf16le('# 我的规则\r\n- 全程中文\r\n')],
  ['UTF-16 LE 带 BOM 无结尾换行', () => utf16le('# 我的规则\r\n- 全程中文')],
  ['UTF-16 LE 无 BOM', () => utf16le('# rules\r\n- use Chinese\r\n', false)],
  ['UTF-16 BE 带 BOM', () => utf16be('# 我的规则\n- 全程中文\n')],
  ['GBK CRLF', () => Buffer.from('2320d6d0cec40d0a2d20c8ebb3ccd6d0cec40d0a', 'hex')],
  ['GBK 无结尾换行', () => Buffer.from('2320d6d0cec40d0a2d20c8ebb3ccd6d0cec4', 'hex')]
];

test('常驻规则接入按原编码只追加一行，撤销后字节级还原（UTF-8 含 BOM、UTF-16 LE / BE、GBK、无结尾换行、空文件）', () => {
  for (const [name, make] of SAMPLES) {
    const env = setupEnv();
    const original = make();
    writeFileSync(env.rulesPath, original);
    const decoded = decodeTextFile(original);
    assert.equal(decoded.ok, true, `${name} 应能识别编码`);

    const on = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(on.ok, true, `${name} 接入：${JSON.stringify(on.result)}`);
    const connected = readFileSync(env.rulesPath);
    assert.ok(connected.subarray(0, original.length).equals(original), `${name}：原有字节一个不改，只在末尾追加`);
    const after = decodeTextFile(connected);
    assert.equal(after.ok, true);
    assert.equal(after.encoding, decoded.encoding, `${name}：沿用原编码`);
    assert.match(after.text, /@\[天工常驻规则\]\(.+global\.md\)(\r?\n)$/, `${name}：引用行按原编码写入`);
    if (decoded.text.includes('\r\n')) assert.ok(after.text.endsWith('\r\n'), `${name}：沿用 CRLF`);
    assert.equal(getResidentRuleStatus(env.opts).connected, true, `${name}：识别为已接入`);

    const off = requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
    assert.equal(off.ok, true, `${name} 撤销：${JSON.stringify(off.result)}`);
    assert.ok(readFileSync(env.rulesPath).equals(original), `${name}：撤销后与原文件字节一致`);
  }
});

test('接入后用户又在后面写了内容：撤销只删引用行本身，补过的换行留着分隔前后内容', () => {
  const env = setupEnv();
  writeFileSync(env.rulesPath, Buffer.from('# 规则\n- 中文', 'utf8'));
  requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
  const withRef = readFileSync(env.rulesPath, 'utf8');
  writeFileSync(env.rulesPath, `${withRef}- 用户后加的一条\n`, 'utf8');
  requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
  assert.equal(readFileSync(env.rulesPath, 'utf8'), '# 规则\n- 中文\n- 用户后加的一条\n');
});

test('编码无法识别的规则文件拒绝写入（立即与排队两种方式都不改文件），面板状态标明不支持', () => {
  const env = setupEnv();
  // GB18030 四字节序列：GBK 编码表表示不了，按原编码追加会破坏文件
  const original = Buffer.concat([Buffer.from('# rules\n', 'utf8'), Buffer.from([0x81, 0x30, 0x81, 0x30, 0x0a])]);
  writeFileSync(env.rulesPath, original);
  const st = getResidentRuleStatus(env.opts);
  assert.equal(st.encodingSupported, false);
  assert.equal(st.rulesFileReadable, false);
  const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
  assert.equal(now.ok, false);
  assert.equal(now.result.code, 'RULES_ENCODING_UNSUPPORTED');
  const queued = requestResidentRuleChange('connect', { ...env.opts, cacheStateFn: WARM });
  assert.equal(queued.queued, false, '不排队');
  assert.equal(queued.result.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.equal(getResidentRuleStatus(env.opts).pending, null);
  assert.ok(readFileSync(env.rulesPath).equals(original), '文件保持原样');
  assert.equal(requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now', cacheStateFn: COLD }).result.code, 'RULES_ENCODING_UNSUPPORTED');
});

test('GBK 编码：天工常驻规则这一行按 GBK 写入，文件里不出现 UTF-8 字节', () => {
  const encoded = encodeText('@[天工常驻规则](~/.tiangong/rules/global.md)', 'gbk');
  assert.ok(encoded);
  assert.equal(encoded.includes(Buffer.from('天工', 'utf8')), false);
  assert.equal(new TextDecoder('gbk').decode(encoded), '@[天工常驻规则](~/.tiangong/rules/global.md)');
});

test('规则文件是符号链接时写到链接指向的文件，链接本身保留', (t) => {
  const env = setupEnv();
  const real = join(env.base, 'real-rules.md');
  writeFileSync(real, '# 规则\n', 'utf8');
  try {
    symlinkSync(real, env.rulesPath, 'file');
  } catch (err) {
    t.skip(`当前环境不能创建符号链接：${err.code}`);
    return;
  }
  const on = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
  assert.equal(on.ok, true);
  assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true, '链接没有被替换成普通文件');
  assert.match(readFileSync(real, 'utf8'), /@\[天工常驻规则\]/);
  requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
  assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true);
  assert.equal(readFileSync(real, 'utf8'), '# 规则\n');
});
