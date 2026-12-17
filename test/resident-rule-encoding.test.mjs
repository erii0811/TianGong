/**
 * 天工（TianGong）常驻规则接入的编码与换行回归测试
 * - UTF-8（含 BOM）、UTF-16 LE / BE（含 BOM 与无 BOM）、GBK 的规则文件接入再撤销后字节级还原；只追加或删除那一行的字节
 * - 没有结尾换行的文件接入时补的换行在撤销时一并去掉；无法识别的编码拒绝写入；规则文件是符号链接时写到链接指向的文件
 * - W1R2-23：Shift-JIS 日文与分不清的短字节串不按 GBK 接入；无 BOM 的纯中文 UTF-16 按 UTF-16 接入；GBK 的表格与标点照常
 * - W1R2-12：悬空符号链接、链接链在最终目标处读写，链接本身保留；目标目录不在、成环、指向天工目录或网络路径时拒绝
 * - 全部为合成内容，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getResidentRuleStatus, getTiangongRulesPath, requestResidentRuleChange } from '../src/core/resident-rule-link.mjs';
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

function roundTripExact(name, original, encoding) {
  const env = setupEnv();
  writeFileSync(env.rulesPath, original);
  assert.equal(decodeTextFile(original).encoding, encoding, `${name} 识别为 ${encoding}`);
  const on = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
  assert.equal(on.ok, true, `${name} 接入：${JSON.stringify(on.result)}`);
  const connected = readFileSync(env.rulesPath);
  assert.ok(connected.subarray(0, original.length).equals(original), `${name}：原有字节一个不改`);
  const after = decodeTextFile(connected);
  assert.equal(after.encoding, encoding, `${name}：追加后仍是同一编码`);
  assert.match(after.text, /@\[天工常驻规则\]\(.+global\.md\)\r?\n$/, `${name}：引用行按原编码写入`);
  const off = requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
  assert.equal(off.ok, true, `${name} 撤销：${JSON.stringify(off.result)}`);
  assert.ok(readFileSync(env.rulesPath).equals(original), `${name}：撤销后字节级还原`);
  return connected;
}

test('W1R2-23 歧义编码不按 GBK 接入：Shift-JIS 日文拒绝写入；无 BOM 的纯中文 UTF-16 按 UTF-16 接入再撤销；太短分不清时拒绝；GBK 的表格、顿号与纯汉字照常', () => {
  // Shift-JIS：验收样本（ASCII 标题 + 全角日文）、不带 ASCII 的纯日文、带换行的日文规则——都能被 GBK 解码器原样编回，旧判定当成 GBK
  const sjisSamples = [
    ['Shift-JIS 全角日文', Buffer.concat([Buffer.from('# '), Buffer.from('93fa967b8cea82cc8365834c83588367', 'hex'), Buffer.from('\r\n')])],
    ['Shift-JIS 纯日文', Buffer.from('93fa967b8cea82cc8365834c8358836782c582b7', 'hex')],
    ['Shift-JIS 日文规则', Buffer.from('23208b4b91a50d0a2d20954b82b893fa967b8cea82c5939a82a682e90d0a', 'hex')]
  ];
  for (const [name, original] of sjisSamples) {
    const decoded = decodeTextFile(original);
    assert.equal(decoded.ok, false, `${name} 不认成任何一种编码`);
    assert.equal(decoded.reason, 'ambiguous_encoding', name);
    const env = setupEnv();
    writeFileSync(env.rulesPath, original);
    const st = getResidentRuleStatus(env.opts);
    assert.equal(st.encodingSupported, false, name);
    assert.match(st.rulesFileEncoding, /无法确定/, name);
    const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(now.ok, false, name);
    assert.equal(now.result.code, 'RULES_ENCODING_UNSUPPORTED', name);
    assert.match(now.result.message, /无法确定/);
    const queued = requestResidentRuleChange('connect', { ...env.opts, cacheStateFn: WARM });
    assert.equal(queued.queued, false, `${name} 不排队`);
    assert.equal(getResidentRuleStatus(env.opts).pending, null);
    assert.ok(readFileSync(env.rulesPath).equals(original), `${name}：文件保持原样`);
    assert.equal(existsSync(getTiangongRulesPath(env.opts)), false, `${name}：不建 global.md`);
  }

  // 无 BOM 的纯中文 UTF-16（没有零字节，零字节分布判断不出）：按 UTF-16 接入，追加 UTF-16 字节，撤销后字节级还原
  const cjk = '中文规则说明不要改写引号的写法以及一些其他的中文内容';
  const le = roundTripExact('UTF-16 LE 无 BOM 纯中文', Buffer.from(cjk, 'utf16le'), 'utf16le');
  assert.equal(le.length % 2, 0, '追加的是 UTF-16 字节，长度仍是偶数');
  roundTripExact('UTF-16 BE 无 BOM 纯中文', Buffer.from(cjk, 'utf16le').swap16(), 'utf16be');
  roundTripExact('UTF-16 LE 无 BOM 十二字', Buffer.from('全程中文回答不要改写引号', 'utf16le'), 'utf16le');

  // 太短：按 UTF-16 与按 GBK 都读得通，分不清，拒绝（旧判定当成 GBK 追加）
  for (const short of [Buffer.from('中文规则', 'utf16le'), Buffer.from('中文规则', 'utf16le').swap16()]) {
    const d = decodeTextFile(short);
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'ambiguous_encoding');
  }

  // GBK：制表符画的表格、只用了顿号的说明、不带 ASCII 的纯汉字，照常按 GBK 接入再撤销
  roundTripExact('GBK 制表符表格', Buffer.from('a9b0a9a4a9a4a9a4a9a4a9a4a9a4a9b40d0aa9a620b9e6d4f2b1ed20a9a60d0aa9b8a9a4a9a4a9a4a9a4a9a4a9a4a9bc0d0a', 'hex'), 'gbk');
  roundTripExact('GBK 顿号说明', Buffer.from('2320cbb5c3f70d0a2d2061a1a262a1a2630d0a', 'hex'), 'gbk');
  roundTripExact('GBK 纯汉字', Buffer.from('c8abb3ccd6d0cec4bbd8b4f0b2bbd2aab8c4d0b4d2fdbac5', 'hex'), 'gbk');
});

test('W1R2-12 规则文件是悬空符号链接：目标目录在时在链接目标处新建、链接保留，撤销也作用在目标上；目标目录不在、成环、指向天工目录或网络路径时拒绝且不替换链接', () => {
  // 1. 悬空链接，目标所在目录存在：在目标处新建，链接本身保留
  {
    const env = setupEnv();
    mkdirSync(join(env.base, 'dotfiles'));
    const target = join(env.base, 'dotfiles', 'AGENTS.md');
    symlinkSync(target, env.rulesPath, 'file');
    const linkBefore = readlinkSync(env.rulesPath);
    const on = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(on.ok, true, JSON.stringify(on.result));
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true, '链接没有被替换成普通文件');
    assert.equal(readlinkSync(env.rulesPath), linkBefore, '链接仍指向原目标');
    assert.ok(existsSync(target), '在链接目标处新建');
    assert.match(readFileSync(target, 'utf8'), /^@\[天工常驻规则\]\(.+global\.md\)\n$/);
    assert.equal(on.result.createdRulesFile, true);
    const st = getResidentRuleStatus(env.opts);
    assert.equal(st.connected, true);
    assert.equal(st.rulesFileLink.dangling, false, '目标已建好');
    assert.equal(st.linkBlocked, null);
    const off = requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
    assert.equal(off.ok, true);
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true, '撤销后链接仍在');
    assert.equal(readFileSync(target, 'utf8'), '', '撤销作用在链接目标上');
  }

  // 2. 链接链（链接 → 链接 → 不存在的文件）：状态标明是悬空链接、可在目标处新建；接入在最终目标处新建，两层链接都保留
  {
    const env = setupEnv();
    mkdirSync(join(env.base, 'r'));
    const final = join(env.base, 'r', 'final.md');
    const mid = join(env.base, 'r', 'mid.md');
    symlinkSync(final, mid, 'file');
    symlinkSync(mid, env.rulesPath, 'file');
    const st = getResidentRuleStatus(env.opts);
    assert.equal(st.rulesFileExists, false);
    assert.equal(st.rulesFileLink.dangling, true);
    assert.equal(st.linkBlocked, null);
    assert.equal(requestResidentRuleChange('connect', { ...env.opts, mode: 'now' }).ok, true);
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true);
    assert.equal(lstatSync(mid).isSymbolicLink(), true);
    assert.match(readFileSync(final, 'utf8'), /@\[天工常驻规则\]/);
  }

  // 3. 目标所在目录不存在：拒绝（立即与排队都不写），链接保留、目标与 global.md 都不建，面板给手工说明；撤销视为未接入
  {
    const env = setupEnv();
    const target = join(env.base, 'nowhere', 'AGENTS.md');
    symlinkSync(target, env.rulesPath, 'file');
    const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(now.ok, false);
    assert.equal(now.result.code, 'RULES_LINK_UNSUPPORTED');
    assert.equal(now.result.reason, 'dir_missing');
    assert.match(now.result.message, /手工/);
    const queued = requestResidentRuleChange('connect', { ...env.opts, cacheStateFn: WARM });
    assert.equal(queued.queued, false);
    assert.equal(queued.result.code, 'RULES_LINK_UNSUPPORTED');
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true, '链接没有被替换成普通文件');
    assert.equal(existsSync(target), false, '不替用户建目录和文件');
    assert.equal(existsSync(getTiangongRulesPath(env.opts)), false, '不建 global.md');
    const st = getResidentRuleStatus(env.opts);
    assert.equal(st.linkBlocked.reason, 'dir_missing');
    assert.match(st.linkBlocked.message, /目录不存在/);
    const off = requestResidentRuleChange('disconnect', { ...env.opts, mode: 'now' });
    assert.equal(off.ok, true);
    assert.equal(off.result.alreadyDisconnected, true);
  }

  // 4. 链接指向天工目录里的常驻规则（接入后会引用它自己）：拒绝
  {
    const env = setupEnv();
    const globalPath = getTiangongRulesPath(env.opts);
    mkdirSync(join(globalPath, '..'), { recursive: true });
    symlinkSync(globalPath, env.rulesPath, 'file');
    const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(now.ok, false);
    assert.equal(now.result.reason, 'inside_tiangong_home');
    assert.equal(existsSync(globalPath), false);
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true);
  }

  // 5. 链接成环：拒绝
  {
    const env = setupEnv();
    const other = join(env.base, 'loop.md');
    symlinkSync(other, env.rulesPath, 'file');
    symlinkSync(env.rulesPath, other, 'file');
    const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(now.ok, false);
    assert.equal(now.result.reason, 'loop');
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true);
  }

  // 6. 链接指向网络共享（Windows UNC）或设备路径：不跟随访问，直接拒绝
  {
    const env = setupEnv();
    const remote = process.platform === 'win32' ? '\\\\tg-no-such-host.invalid\\share\\AGENTS.md' : '/dev/tg-no-such-device/AGENTS.md';
    symlinkSync(remote, env.rulesPath, 'file');
    const t0 = Date.now();
    const now = requestResidentRuleChange('connect', { ...env.opts, mode: 'now' });
    assert.equal(now.ok, false);
    assert.equal(now.result.reason, 'out_of_range');
    assert.ok(Date.now() - t0 < 2000, '不访问网络路径');
    assert.equal(lstatSync(env.rulesPath).isSymbolicLink(), true);
  }
});
