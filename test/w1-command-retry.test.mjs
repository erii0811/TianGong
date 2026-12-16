/**
 * 天工 DSH W1-S2 非阻断命令纠偏（`src/dsh/guards/command-retry.mjs`）单测套件
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  REMINDER_MESSAGE_SOURCE_KIND,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import {
  buildCommandRetryNotice,
  detectCommandSyntaxAdvice,
  detectRepeatedCommandAdvice,
  installCommandRetryHints,
} from '../src/dsh/guards/command-retry.mjs';

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    bidiSk: ['sk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
  };
}

function createMockHookContext() {
  const listeners = new Map();
  return {
    listeners,
    on(eventName, handler) {
      if (!listeners.has(eventName)) listeners.set(eventName, []);
      const list = listeners.get(eventName);
      list.push(handler);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) listeners.delete(eventName);
      };
    },
    async emitHook(eventName, ...args) {
      const list = [...(listeners.get(eventName) || [])];
      if (eventName === 'session/event') {
        for (const fn of list) {
          await fn(...args);
        }
        return undefined;
      }
      const [payload, result, finalNext] = args;
      let idx = 0;
      const runChain = async () => {
        if (idx >= list.length) {
          return typeof finalNext === 'function' ? finalNext() : result;
        }
        const fn = list[idx];
        idx += 1;
        return fn(payload, result, runChain);
      };
      return runChain();
    },
  };
}

function createMockStore(initialOverrides = {}) {
  let settings = createDefaultSettings();
  if (initialOverrides.guards) {
    settings.guards = { ...settings.guards, ...initialOverrides.guards };
  }
  return {
    getSettings: () => settings,
    setCommandRetryEnabled(enabled) {
      settings = {
        ...settings,
        guards: { ...settings.guards, commandRetryEnabled: enabled },
      };
    },
  };
}

describe('detectCommandSyntaxAdvice (首错校准语法纠偏与反假阳性)', () => {
  it('命中所有已校准语法错且绑定对应解释器诊断', () => {
    const cases = [
      {
        name: 'git && :assign (PS7)',
        command: 'git status && $x = (git branch)',
        output: "ParserError: \nLine |\n   1 | git status && $x = (git branch)\n     | Unexpected token '=' in expression or statement.",
        expectedPattern: 'git && :assign',
        expectedText: /赋值/,
      },
      {
        name: 'git && :assign (PS5.1)',
        command: 'git fetch && $branch=git rev-parse HEAD',
        output: "At line:1 char:14\n+ git fetch && $branch=git rev-parse HEAD\n+ CategoryInfo : ParserError: (:) []\nUnexpected token '=' in expression or statement.",
        expectedPattern: 'git && :assign',
        expectedText: /赋值/,
      },
      {
        name: 'python :heredoc (PS7)',
        command: 'python - << EOF\nprint(2)\nEOF',
        output: 'ParserError: Missing file specification after redirection operator.',
        expectedPattern: 'python :heredoc',
        expectedText: /独立脚本/,
      },
      {
        name: 'python3 :heredoc (PS5.1 reserved)',
        command: 'python3 << EOF\nprint(2)\nEOF',
        output: "ParserError: The '<' operator is reserved for future use.",
        expectedPattern: 'python :heredoc',
        expectedText: /here-string|独立脚本/,
      },
      {
        name: 'rg :escaped_quote (regex parse error)',
        command: 'rg -n "x=\\"a\\"" lib',
        output: 'rg: regex parse error:\nerror: unclosed group',
        expectedPattern: 'rg :escaped_quote',
        expectedText: /单引号.*-f/,
      },
      {
        name: 'rg :escaped_quote (-e + ParserError)',
        command: 'rg -e "x=\\"a\\"" src',
        output: "ParserError: Missing type name after '['.",
        expectedPattern: 'rg :escaped_quote',
        expectedText: /搜索表达式/,
      },
      {
        name: 'node -e :escaped_quote (SyntaxError)',
        command: 'node -e "String(\\"x\\")"',
        output: '[eval]:1\nString(\\\nSyntaxError: Invalid or unexpected token',
        expectedPattern: 'node -e :escaped_quote',
        expectedText: /单引号/,
      },
      {
        name: 'node --eval :escaped_quote (ParserError)',
        command: 'node --eval "console.log(/x=\\"([^\\"]+)\\"/.source)"',
        output: "ParserError: \nLine |\n1 | Missing type name after '['.",
        expectedPattern: 'node -e :escaped_quote',
        expectedText: /反斜杠不能转义外层引号/,
      },
      {
        name: 'python -c :escaped_quote (File "<string>")',
        command: 'python -c "print(\\"a\\")"',
        output: 'File "<string>", line 1\n    print(\\\nSyntaxError: invalid syntax',
        expectedPattern: 'python -c :escaped_quote',
        expectedText: /单引号/,
      },
      {
        name: 'python3 -c :escaped_quote (File "<string>")',
        command: 'python3 -c "print(\\"a\\")"',
        output: 'File "<string>", line 1\nSyntaxError: invalid syntax',
        expectedPattern: 'python -c :escaped_quote',
        expectedText: /单引号/,
      },
      {
        name: 'pwsh -c :escaped_quote (ParserError)',
        command: 'pwsh -c "Write-Output \\"ok\\""',
        output: "ParserError: Unexpected token 'ok' in expression or statement.",
        expectedPattern: 'pwsh -command :escaped_quote',
        expectedText: /反斜杠不能转义外层引号/,
      },
      {
        name: 'pwsh -NoProfile -Command :escaped_quote (ParserError)',
        command: 'pwsh -NoProfile -Command "Write-Output \\"ok\\""',
        output: "ParserError: Unexpected token 'ok' in expression or statement.",
        expectedPattern: 'pwsh -command :escaped_quote',
        expectedText: /反斜杠不能转义外层引号/,
      },
      {
        name: 'node -e :unchecked_read (ENOENT)',
        command: 'node -e "const fs = require(\'fs\');\nconsole.log(fs.readFileSync(\'./missing/data.json\', \'utf8\'))"',
        output: "node:fs:581\n  return handleErrorFromBinding(ctx);\nError: ENOENT: no such file or directory, open './missing/data.json'",
        expectedPattern: 'node -e :unchecked_read',
        expectedText: /目标文件是否存在/,
      },
      {
        name: 'node --input-type=module -e :unchecked_read (ENOENT)',
        command: 'node --input-type=module -e "import { readFileSync } from \'node:fs\'; readFileSync(\'./missing.json\')"',
        output: "[eval1]:1\nError: ENOENT: no such file or directory, open './missing.json'",
        expectedPattern: 'node -e :unchecked_read',
        expectedText: /目标文件是否存在/,
      },
      {
        name: 'pnpm :chained_dir (ERR_PNPM_NO_PKG_MANIFEST)',
        command: 'pnpm --dir packages/a build && pnpm --dir packages/b build',
        output: 'ERR_PNPM_NO_PKG_MANIFEST  No package.json was found in packages/a',
        expectedPattern: 'pnpm :chained_dir',
        expectedText: /--dir.*退出码/,
      },
      {
        name: 'pnpm :chained_dir (PS5.1 && statement separator)',
        command: 'pnpm --dir packages/a build && pnpm --dir packages/b build',
        output: "At line:1 char:25\n+ CategoryInfo : ParserError: (:) []\nThe token '&&' is not a valid statement separator in this version.",
        expectedPattern: 'pnpm :chained_dir',
        expectedText: /--dir.*退出码/,
      },
      {
        name: 'node :variable_redirect (empty path)',
        command: 'node scripts/dump.mjs > "$outFile"',
        output: 'Empty path name is not legal.',
        expectedPattern: 'node :variable_redirect',
        expectedText: /输出路径/,
      },
    ];

    for (const tc of cases) {
      const hit = detectCommandSyntaxAdvice({ command: tc.command, output: tc.output });
      assert.ok(hit, `expected hit for ${tc.name}`);
      assert.equal(hit.kind, 'syntax');
      assert.equal(hit.pattern, tc.expectedPattern);
      assert.equal(hit.detail, tc.expectedPattern);
      assert.match(hit.advice, tc.expectedText);
    }
  });

  it('缺少解释器直接诊断、已改写正确命令或内嵌日志伪诊断时不误报', () => {
    const falsePositives = [
      ['node -e "String(\\"x\\")"', 'Error: test_failure'],
      ['node -e "String(\\"x\\")"', 'tests failed: example ParserError: invalid'],
      ['node -e "String(\\"x\\")"', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package "foo"'],
      ['node -e "String(\\"x\\")"', '[eval]:1\nError: ENOENT: no such file or directory'],
      ["node -e 'console.log(/x=\"([^\"]+)\"/.source)'", "ParserError: Missing type name after '['."],
      ['python - << EOF\nprint(2)\nEOF', 'Error: test_failure'],
      ['python -c "print(1 << 2)"', "ParserError: Missing file specification after redirection operator."],
      ['git status && $x = (git branch)', 'Error: network error'],
      ['git status; $x = (git branch)', "ParserError: Unexpected token '=' in expression or statement."],
      ['rg -n "normal_regex\\(" lib', 'rg: regex parse error:\nerror: unclosed group'],
      ['rg -n "x=\\"a\\"" lib', 'tests failed: rg: regex parse error:'],
      ['node -e "const fs = require(\'fs\'); if (fs.existsSync(\'a/b\')) fs.readFileSync(\'a/b\')"', 'Error: ENOENT: no such file or directory'],
      ['node -e "const fs = require(\'fs\'); fs.readFileSync(\'a/b\')"', 'TypeError: invalid encoding'],
      ['pnpm --dir packages/a test && pnpm --dir packages/b test', 'AssertionError: expected 1 to equal 2'],
      ['pnpm --dir packages/a build && pnpm --dir packages/b build', 'Error: build script failed with exit code 1'],
    ];

    for (const [command, output] of falsePositives) {
      assert.equal(
        detectCommandSyntaxAdvice({ command, output }),
        null,
        `expected null for ${command} :: ${output}`,
      );
    }
  });
});

describe('detectRepeatedCommandAdvice (重复失败诊断分类与测试/网络排除)', () => {
  it('准确识别 option / package / path 三类诊断并拒绝假阳性', () => {
    const opt = detectRepeatedCommandAdvice({
      command: 'node tool.mjs --output summary',
      output: "Error: Unknown option '--output'",
    });
    assert.deepEqual(opt?.detail, 'option');
    assert.match(opt.advice, /版本.*--help/);

    const pyOpt = detectRepeatedCommandAdvice({
      command: 'python script.py --bad-flag=1',
      output: 'script.py: error: unrecognized arguments: --bad-flag',
    });
    assert.equal(pyOpt?.detail, 'option');

    const pkg = detectRepeatedCommandAdvice({
      command: 'node scratch.mjs',
      output: "node:internal/modules/esm/resolve:265\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'demo' imported from file:///tmp/scratch.mjs",
    });
    assert.equal(pkg?.detail, 'package');
    assert.match(pkg.advice, /包解析/);

    const pathRel = detectRepeatedCommandAdvice({
      command: 'node scratch.mjs',
      output: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './demo.mjs'",
    });
    assert.equal(pathRel?.detail, 'path');
    assert.match(pathRel.advice, /目标文件是否存在/);

    const pathEnoent = detectRepeatedCommandAdvice({
      command: 'node scratch.mjs',
      output: "Error: ENOENT: no such file or directory, open 'missing.json'",
    });
    assert.equal(pathEnoent?.detail, 'path');

    const pathPs = detectRepeatedCommandAdvice({
      command: 'pwsh -Command Get-Content ./missing.txt',
      output: "Get-Content: Cannot find path 'C:\\missing.txt' because it does not exist.",
    });
    assert.equal(pathPs?.detail, 'path');

    const rejected = [
      ['node tool.mjs --pattern a', "Error: unknown --cli command 'scan'"],
      ['node tool.mjs --query a', "Error: Unknown option '--pattern'"],
      ['node tool.mjs --output summary', "Error: Unknown option '--out'"],
      ['node scratch.mjs', "Error: Cannot find module 'lodash'"],
      ['node --test suite.mjs', "Error: Cannot find module './demo.mjs'"],
      ['npm test', 'AssertionError: expected 0'],
      ['pytest -q', "Error: ENOENT: no such file or directory"],
      ['npx jest', 'Error: ENOENT: no such file or directory'],
      ['pnpm vitest run', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'"],
      ['curl https://example.invalid', 'ECONNRESET'],
      ['node fetch.mjs', 'Error: ETIMEDOUT'],
      ['node run.mjs', 'not ok 1 - failed\nError: ENOENT: no such file or directory'],
      ['node app.mjs', 'Error: ENOENT: no such file or directory\nnetwork error'],
    ];

    for (const [command, output] of rejected) {
      assert.equal(
        detectRepeatedCommandAdvice({ command, output }),
        null,
        `expected null for ${command} :: ${output}`,
      );
    }
  });
});

describe('installCommandRetryHints (DSH post-execute 生命周期、去重、脱敏与清理)', () => {
  it('严格非阻断：首错语法提醒不修改 result，保留已有 additionalContexts 且同类同会话去重', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore();
    const dispose = installCommandRetryHints(ctx, { store });

    const sess1 = { id: 'sess-syntax-1' };
    const sess2 = { id: 'sess-syntax-2' };

    const result1 = {
      isError: true,
      exitCode: 1,
      stderr: "ParserError: \nLine |\n1 | Missing type name after '['.",
    };
    const res1 = await ctx.emitHook(
      'tools/post-execute',
      {
        agent: { session: sess1 },
        toolName: 'run_command',
        arguments: { CommandLine: 'node -e "console.log(/x=\\"([^\\"]+)\\"/.source)"' },
      },
      result1,
      async () => ({ additionalContexts: ['existing-ctx'] }),
    );

    assert.equal(result1.additionalContexts, undefined);
    assert.equal(res1.additionalContexts.length, 2);
    assert.equal(res1.additionalContexts[0], 'existing-ctx');
    const notice = res1.additionalContexts[1];
    assert.equal(notice.role, 'user');
    assert.equal(notice.source.kind, REMINDER_MESSAGE_SOURCE_KIND);
    assert.equal(notice.source.form, 'notice');
    assert.equal(Object.isFrozen(notice), true);
    assert.equal(Object.isFrozen(notice.content), true);
    assert.equal(Object.isFrozen(notice.source), true);
    assert.match(notice.content[0].text, /^【天工命令纠偏】.*单引号/);

    // 同一会话换参数 (--eval) 同类 syntax:node -e :escaped_quote 不重复刷屏
    const resDup = await ctx.emitHook(
      'tools/post-execute',
      {
        agent: { session: sess1 },
        toolName: 'bash',
        arguments: JSON.stringify({ command: 'node --eval "String(\\"y\\")"' }),
      },
      { isError: true, exitCode: 1, text: '[eval]:1\nSyntaxError: Invalid or unexpected token' },
      async () => ({}),
    );
    assert.equal(resDup.additionalContexts, undefined);

    // 不同语法错误 (python :heredoc) 在同一会话仍可触发一次
    const resOtherSyntax = await ctx.emitHook(
      'tools/post-execute',
      {
        agent: { session: sess1 },
        toolName: 'powershell',
        arguments: { cmd: 'python - << EOF\nprint(1)\nEOF' },
      },
      { isError: true, exitCode: 1, text: 'ParserError: Missing file specification after redirection operator.' },
      async () => ({}),
    );
    assert.equal(resOtherSyntax.additionalContexts.length, 1);
    assert.match(resOtherSyntax.additionalContexts[0].content[0].text, /独立脚本/);

    // 新会话互相隔离
    const resSess2 = await ctx.emitHook(
      'tools/post-execute',
      {
        agent: { session: sess2 },
        toolName: 'run_command',
        arguments: { CommandLine: 'node -e "String(\\"z\\")"' },
      },
      { isError: true, exitCode: 1, text: '[eval]:1\nSyntaxError: Invalid or unexpected token' },
      async () => ({}),
    );
    assert.equal(resSess2.additionalContexts.length, 1);

    dispose();
  });

  it('重复失败（option / package / path）：首次不打扰、第 2 次触发、同类第 3 次去重不刷屏', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore();
    const tracker = createSessionInputTracker(ctx);
    const dispose = installCommandRetryHints(ctx, { store, sessionInputTracker: tracker });

    const sess = { id: 'sess-repeat-1' };
    await ctx.emitHook('session/event', sess, { type: 'turn/start', data: { turn: 1 } });

    const runCall = (toolName, args, result) => ctx.emitHook(
      'tools/post-execute',
      { agent: { session: sess }, toolName, arguments: args },
      result,
      async () => ({}),
    );

    // 1) option: 1st silent -> 2nd triggers -> 3rd deduplicated
    const optArgs = { CommandLine: 'node tool.mjs --output summary' };
    const optErr = { isError: true, exitCode: 1, stderr: "Error: Unknown option '--output'" };
    assert.equal((await runCall('run_command', optArgs, optErr)).additionalContexts, undefined);
    const opt2 = await runCall('run_command', optArgs, optErr);
    assert.equal(opt2.additionalContexts.length, 1);
    assert.match(opt2.additionalContexts[0].content[0].text, /连续两次同类诊断失败.*版本.*--help/);
    assert.equal((await runCall('run_command', { CommandLine: 'node tool.mjs --verbose' }, {
      isError: true,
      exitCode: 1,
      stderr: "Error: Unknown option '--verbose'",
    })).additionalContexts, undefined);

    // 2) package: 1st silent -> 2nd triggers -> 3rd deduplicated
    const pkgArgs = { command: 'node scratch.mjs' };
    const pkgErr = { isError: true, exitCode: 1, text: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'demo'" };
    assert.equal((await runCall('shell', pkgArgs, pkgErr)).additionalContexts, undefined);
    const pkg2 = await runCall('shell', pkgArgs, pkgErr);
    assert.equal(pkg2.additionalContexts.length, 1);
    assert.match(pkg2.additionalContexts[0].content[0].text, /包解析位置/);
    assert.equal((await runCall('shell', pkgArgs, pkgErr)).additionalContexts, undefined);

    // 3) path: 1st in turn 1, then success, then turn 2 with DIFFERENT command resets streak;
    // repeating in turn 2 triggers on 2nd occurrence in turn 2 and deduplicates on 3rd
    const pathErr1 = { isError: true, exitCode: 1, text: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './a.mjs'" };
    const pathErr2 = { isError: true, exitCode: 1, text: "Error: ENOENT: no such file or directory, open './b.json'" };
    assert.equal((await runCall('exec', { cmd: 'node a.mjs' }, pathErr1)).additionalContexts, undefined);
    // Successful command clears consecutive streak before turn change
    assert.equal((await runCall('exec', { cmd: 'node ok.mjs' }, { isError: false, exitCode: 0, text: 'ok' })).additionalContexts, undefined);
    await ctx.emitHook('session/event', sess, { type: 'turn/start', data: { turn: 2 } });

    assert.equal((await runCall('exec', { cmd: 'node b.mjs' }, pathErr2)).additionalContexts, undefined);
    const path2 = await runCall('exec', { cmd: 'node b.mjs' }, pathErr2);
    assert.equal(path2.additionalContexts.length, 1);
    assert.match(path2.additionalContexts[0].content[0].text, /目标文件是否存在/);
    assert.equal((await runCall('exec', { cmd: 'node b.mjs' }, pathErr2)).additionalContexts, undefined);

    // 4) 新会话中同命令跨轮连续失败（中间无成功命令）第 2 次仍触发
    const sessCross = { id: 'sess-repeat-cross-turn' };
    await ctx.emitHook('session/event', sessCross, { type: 'turn/start', data: { turn: 1 } });
    const cross1 = await ctx.emitHook(
      'tools/post-execute',
      { session: sessCross, toolName: 'bash', arguments: { command: 'node missing.mjs' } },
      pathErr1,
      async () => ({}),
    );
    assert.equal(cross1.additionalContexts, undefined);
    await ctx.emitHook('session/event', sessCross, { type: 'turn/start', data: { turn: 2 } });
    const cross2 = await ctx.emitHook(
      'tools/post-execute',
      { session: sessCross, toolName: 'bash', arguments: { command: 'node missing.mjs' } },
      pathErr1,
      async () => ({}),
    );
    assert.equal(cross2.additionalContexts.length, 1);

    // 5) 缺少 session/sessionId 时，exec.id 不会被误当作共享会话（每次失败不跨调用串线）
    const anon1 = await ctx.emitHook(
      'tools/post-execute',
      { id: 'call-1', toolName: 'bash', arguments: { command: 'node tool.mjs --output summary' } },
      optErr,
      async () => ({}),
    );
    const anon2 = await ctx.emitHook(
      'tools/post-execute',
      { id: 'call-1', toolName: 'bash', arguments: { command: 'node tool.mjs --output summary' } },
      optErr,
      async () => ({}),
    );
    assert.equal(anon1.additionalContexts, undefined);
    assert.equal(anon2.additionalContexts, undefined);

    dispose();
    tracker.dispose();
  });

  it('忽略非命令工具、成功退出（含 code 0）、取消/后台运行及常规测试网络失败', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore();
    const dispose = installCommandRetryHints(ctx, { store });
    const sess = { id: 'sess-ignore-1' };

    const ignoredCases = [
      // 非命令工具（即使含 arguments.command）
      [{ agent: { session: sess }, toolName: 'dev_server_configure', arguments: { command: 'node -e "String(\\"x\\")"' } },
        { isError: true, exitCode: 1, text: "ParserError: Missing type name after '['." }],
      [{ agent: { session: sess }, toolName: 'read_file', arguments: { path: 'a.mjs' } },
        { isError: true, exitCode: 1, text: "Error: ENOENT: no such file or directory" }],
      // 退出码 0 即使含报错关键字也不触发
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node -e "String(\\"x\\")"' } },
        { isError: false, exitCode: 0, text: "ParserError: Missing type name after '['." }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'rg ParserError src' } },
        { text: 'Command exited with code 0.\n\nCommand output:\nParserError: match' }],
      // 取消 / 后台 / pre-tool 拒绝
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node -e "String(\\"x\\")"' } },
        { isError: true, status: 'CANCELLED', text: "ParserError: Missing type name after '['." }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node -e "String(\\"x\\")"' } },
        { isError: false, text: 'Started background command\nParserError: x' }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node -e "String(\\"x\\")"' } },
        { isError: true, text: 'Tool call denied by pre-tool hook\nParserError: x' }],
      // 常规测试与网络失败（连跑两次也不触发）
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node --test test/a.test.mjs' } },
        { isError: true, exitCode: 1, text: "Error: Cannot find module './missing.mjs'" }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'node --test test/a.test.mjs' } },
        { isError: true, exitCode: 1, text: "Error: Cannot find module './missing.mjs'" }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'curl https://example.invalid' } },
        { isError: true, exitCode: 1, text: 'Error: ECONNRESET' }],
      [{ agent: { session: sess }, toolName: 'run_command', arguments: { CommandLine: 'curl https://example.invalid' } },
        { isError: true, exitCode: 1, text: 'Error: ECONNRESET' }],
    ];

    for (const [exec, result] of ignoredCases) {
      const out = await ctx.emitHook('tools/post-execute', exec, result, async () => ({}));
      assert.equal(out.additionalContexts, undefined);
    }

    dispose();
  });

  it('关闭 guards.commandRetryEnabled 后完全静默直通，重新开启后恢复', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore({ guards: { commandRetryEnabled: false } });
    const dispose = installCommandRetryHints(ctx, { store });
    const sess = { id: 'sess-toggle' };

    const exec = {
      agent: { session: sess },
      toolName: 'run_command',
      arguments: { CommandLine: 'node -e "String(\\"x\\")"' },
    };
    const errResult = { isError: true, exitCode: 1, text: '[eval]:1\nSyntaxError: Invalid or unexpected token' };

    const disabledOut = await ctx.emitHook('tools/post-execute', exec, errResult, async () => ({ marker: 1 }));
    assert.deepEqual(disabledOut, { marker: 1 });

    store.setCommandRetryEnabled(true);
    const enabledOut = await ctx.emitHook('tools/post-execute', exec, errResult, async () => ({ marker: 2 }));
    assert.equal(enabledOut.marker, 2);
    assert.equal(enabledOut.additionalContexts.length, 1);

    dispose();
  });

  it('凭据脱敏防回显、LRU 上限与 dispose() 幂等零残留清理', async () => {
    const creds = makeTestCredentials();
    const ctx = createMockHookContext();
    const store = createMockStore();
    const dispose = installCommandRetryHints(ctx, { store, maxEntries: 2 });

    assert.equal(ctx.listeners.get('tools/post-execute')?.length, 1);

    // 原始命令与输出均含疑似凭据（含 Bidi 混淆）：提醒文本与摘要绝不回显明文凭据
    const credCmd = `node -e "const k='${creds.sk}'; console.log(\\"${creds.ghp}\\")"`;
    const credOut = await ctx.emitHook(
      'tools/post-execute',
      { sessionId: 's-cred', toolName: 'terminal', arguments: { commandLine: credCmd } },
      { isError: true, exitCode: 1, text: `[eval]:1\nSyntaxError: Invalid or unexpected token (${creds.bidiSk})` },
      async () => ({}),
    );
    assert.equal(credOut.additionalContexts.length, 1);
    const serialized = JSON.stringify(credOut.additionalContexts[0]);
    assert.equal(serialized.includes(creds.sk), false);
    assert.equal(serialized.includes(creds.ghp), false);
    assert.equal(serialized.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);

    // buildCommandRetryNotice 直接传入含凭据文本时也强制脱敏（含 Bidi 粘连与 kind 回落脱敏）
    const directNotice = buildCommandRetryNotice({
      kind: 'syntax',
      detail: 'node -e :escaped_quote',
      advice: `Avoid secret ${creds.bidiSk} and ${creds.ghp}`,
    });
    assert.equal(directNotice.content[0].text.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(directNotice.source.summary.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.match(directNotice.content[0].text, /\[已脱敏:/);

    const stickyAdviceNotice = buildCommandRetryNotice({
      kind: 'syntax',
      detail: 'x',
      advice: `prefix\u202E${creds.sk} a\u202E${creds.ghp}`,
    });
    assert.equal(stickyAdviceNotice.content[0].text.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(stickyAdviceNotice.content[0].text.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(stickyAdviceNotice.source.summary.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(stickyAdviceNotice.source.summary.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.match(stickyAdviceNotice.content[0].text, /\[已脱敏:/);
    assert.match(stickyAdviceNotice.source.summary, /\[已脱敏:/);

    const stickyKindNotice = buildCommandRetryNotice({
      kind: `k\u202E${creds.sk}`,
      detail: '',
      advice: 'hint',
    });
    assert.equal(stickyKindNotice.content[0].text.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(stickyKindNotice.source.summary.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.match(stickyKindNotice.source.summary, /\[已脱敏:/);

    // LRU 容量上限验证：maxEntries = 2 时写入 s-a、s-b 会淘汰最早的 s-cred
    const syntaxExec = (sid) => ({
      sessionId: sid,
      toolName: 'run_command',
      arguments: { CommandLine: 'node -e "String(\\"x\\")"' },
    });
    const syntaxResult = { isError: true, exitCode: 1, text: '[eval]:1\nSyntaxError: Invalid or unexpected token' };
    await ctx.emitHook('tools/post-execute', syntaxExec('s-a'), syntaxResult, async () => ({}));
    await ctx.emitHook('tools/post-execute', syntaxExec('s-b'), syntaxResult, async () => ({}));
    const evictedOut = await ctx.emitHook('tools/post-execute', syntaxExec('s-cred'), syntaxResult, async () => ({}));
    assert.equal(evictedOut.additionalContexts.length, 1);

    // dispose() 幂等移除监听并清空内部状态
    dispose();
    dispose();
    assert.equal(ctx.listeners.size, 0);
    const afterDispose = await ctx.emitHook('tools/post-execute', syntaxExec('s-new'), syntaxResult, async () => ({}));
    assert.equal(afterDispose.additionalContexts, undefined);
  });
});
