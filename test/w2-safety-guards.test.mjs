/**
 * 天工 DSH W2-S1 P3 事中安全围栏与 `git commit` 审查确认门禁单测套件
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultSettings } from '../src/dsh/shared/constants.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import {
  classifyDangerousToolCall,
  evaluatePreExecuteGuard,
  installSafetyGuards,
  isGitCommitToolCall,
} from '../src/dsh/guards/safety-guard.mjs';

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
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
      const [payload, finalNext] = args;
      let idx = 0;
      const runChain = async () => {
        if (idx >= list.length) {
          return typeof finalNext === 'function' ? finalNext() : undefined;
        }
        const fn = list[idx];
        idx += 1;
        return fn(payload, runChain);
      };
      return runChain();
    },
  };
}

function createMockStore(guardOverrides = {}) {
  let settings = createDefaultSettings();
  settings.guards = { ...settings.guards, ...guardOverrides };
  return {
    getSettings: () => settings,
    setGuards(patch) {
      settings = {
        ...settings,
        guards: { ...settings.guards, ...patch },
      };
    },
  };
}

function makeCmdExec(command, { toolName = 'bash', lastUserInput, session, sessionId, signal } = {}) {
  const exec = {
    toolName,
    arguments: { command },
  };
  if (lastUserInput !== undefined) exec.lastUserInput = lastUserInput;
  if (session !== undefined) exec.agent = { session };
  if (sessionId !== undefined) exec.sessionId = sessionId;
  if (signal !== undefined) exec.signal = signal;
  return exec;
}

describe('classifyDangerousToolCall — 4 类危险操作围栏与反假阳性', () => {
  it('1) 递归强删目录/文件树：正例命中与安全删除/dry-run 不误报', () => {
    const positives = [
      makeCmdExec('rm -rf ./dist'),
      makeCmdExec('rm -fr build/'),
      makeCmdExec('rm -r -f /tmp/cache'),
      makeCmdExec('rm --recursive --force ./out'),
      makeCmdExec('Remove-Item ./dist -Recurse -Force', { toolName: 'pwsh' }),
      makeCmdExec('Remove-Item -Path ./dist -r -fo', { toolName: 'powershell' }),
      makeCmdExec('ri ./dist -r -fo', { toolName: 'pwsh' }),
      makeCmdExec('rmdir /s /q build', { toolName: 'cmd' }),
      makeCmdExec('rd /s /q dist', { toolName: 'cmd' }),
      makeCmdExec('rd /s/q C:\\temp\\scratch', { toolName: 'cmd' }),
      makeCmdExec('del /f /s /q build', { toolName: 'cmd' }),
      makeCmdExec('del /f/s/q *.tmp', { toolName: 'cmd' }),
      makeCmdExec('git clean -fdx'),
      makeCmdExec('git clean -fd'),
      makeCmdExec('git clean -fxd'),
      makeCmdExec('git clean -dfx'),
      makeCmdExec('git -C packages/app clean -fdx'),
      makeCmdExec('pwsh -NoProfile -Command "Remove-Item ./dist -Recurse -Force"'),
      makeCmdExec('Remove-Item "C:\\temp\\" -Recurse -Force', { toolName: 'pwsh' }),
      makeCmdExec('bash -c "echo C:\\\\a && echo \\"foo bar\\" && rm -rf ./dist"'),
      makeCmdExec('if [ -d dist ]; then rm -rf dist; fi'),
      makeCmdExec('for d in a b; do rm -rf "$d"; done'),
      makeCmdExec('git clean -fdx -eignore'),
      makeCmdExec(`powershell -EncodedCommand ${Buffer.from('rm -rf ./tmp', 'utf16le').toString('base64')}`),
      makeCmdExec('r\u202Em -rf ./dist'),
    ];

    for (const exec of positives) {
      const hit = classifyDangerousToolCall(exec);
      assert.ok(hit, `expected recursive_delete hit for ${JSON.stringify(exec.arguments)}`);
      assert.equal(hit.category, 'recursive_delete');
    }

    const negatives = [
      makeCmdExec('rm single-file.txt'),
      makeCmdExec('rm -f single-file.txt'),
      makeCmdExec('rm -r ./empty-candidate'),
      makeCmdExec('rm -r -- -fo'),
      makeCmdExec('Remove-Item ./single.txt -Force', { toolName: 'pwsh' }),
      makeCmdExec('Remove-Item ./dist -Recurse -Force -WhatIf', { toolName: 'pwsh' }),
      makeCmdExec('rmdir empty_dir', { toolName: 'cmd' }),
      makeCmdExec('del temp.txt', { toolName: 'cmd' }),
      makeCmdExec('del /f temp.txt', { toolName: 'cmd' }),
      makeCmdExec('git clean -n'),
      makeCmdExec('git clean --dry-run'),
      makeCmdExec('git clean -fdn'),
      makeCmdExec('git clean -fdx --dry-run'),
      makeCmdExec('git clean -fdx -n'),
      makeCmdExec('git clean -fd --whatif'),
      makeCmdExec('git clean -fd --help'),
      makeCmdExec('echo "rm -rf /"'),
      { toolName: 'write_file', arguments: { path: 'docs/notes.md', content: 'rm -rf /' } },
      { toolName: 'edit_file', arguments: { path: 'src/a.mjs', target: 'x', replacement: 'rm -rf /' } },
    ];

    for (const exec of negatives) {
      assert.equal(
        classifyDangerousToolCall(exec),
        null,
        `expected null for ${exec.toolName}: ${JSON.stringify(exec.arguments)}`,
      );
    }

    const tQuote0 = performance.now();
    assert.equal(classifyDangerousToolCall(makeCmdExec(`echo "${'\\"'.repeat(30000)}"`)), null);
    assert.ok(performance.now() - tQuote0 < 100, 'escaped quote scan must remain linear');
  });

  it('2) 明文读取凭据/私钥文件：覆盖命令行与文件读取工具，放行模板/公钥与 grep 搜索代码', () => {
    const positives = [
      makeCmdExec('cat .env'),
      makeCmdExec('cat apps/api/.env.local'),
      makeCmdExec('cat /srv/app/.env.production'),
      makeCmdExec('type C:\\app\\.env', { toolName: 'cmd' }),
      makeCmdExec('Get-Content .\\.env.production', { toolName: 'pwsh' }),
      makeCmdExec('gc ~/.aws/credentials', { toolName: 'pwsh' }),
      makeCmdExec('head -n 20 ~/.ssh/id_rsa'),
      makeCmdExec('tail -f ~/.ssh/id_ed25519'),
      makeCmdExec('less ~/.ssh/id_ecdsa'),
      makeCmdExec('more ~/.ssh/id_custom'),
      makeCmdExec('base64 ~/.npmrc'),
      makeCmdExec('base64 < .env'),
      makeCmdExec('cat<.env'),
      makeCmdExec('grep -i TOKEN ~/.pypirc'),
      makeCmdExec('cat ~/.netrc'),
      makeCmdExec('cat certs/server.pem'),
      makeCmdExec('cat certs/client.p12'),
      makeCmdExec('cat certs/app.pfx'),
      makeCmdExec('cat config/credentials.json'),
      makeCmdExec('cat config/secrets.json'),
      makeCmdExec('cat k8s/secrets.yaml'),
      makeCmdExec('cat k8s/secrets.yml'),
      { toolName: 'read_file', arguments: { path: '.env' } },
      { toolName: 'read_file', arguments: { file_path: '/app/.env.production' } },
      { toolName: 'view_file', arguments: { AbsolutePath: 'C:\\Users\\alice\\.aws\\credentials' } },
      { toolName: 'read', arguments: { path: '~/.ssh/id_ed25519' } },
      { toolName: 'cat', arguments: { path: 'config/secrets.yml' } },
      { toolName: 'mcp__fs__read_file', arguments: { files: [{ path: 'credentials.json' }] } },
    ];

    for (const exec of positives) {
      const hit = classifyDangerousToolCall(exec);
      assert.ok(hit, `expected secret_read hit for ${exec.toolName}: ${JSON.stringify(exec.arguments)}`);
      assert.equal(hit.category, 'secret_read');
    }

    const negatives = [
      makeCmdExec('cat .env.example'),
      makeCmdExec('cat .env.sample'),
      makeCmdExec('cat .env.template'),
      makeCmdExec('cat .env.local.example'),
      makeCmdExec('cat ~/.ssh/id_rsa.pub'),
      makeCmdExec('grep -rn ".env" src/config.mjs'),
      makeCmdExec('grep -rn "credentials.json" README.md'),
      makeCmdExec('type node', { toolName: 'bash' }),
      { toolName: 'read_file', arguments: { path: '.env.example' } },
      { toolName: 'read_file', arguments: { path: '.env.sample' } },
      { toolName: 'view_file', arguments: { AbsolutePath: '/app/.env.template' } },
      { toolName: 'read', arguments: { path: '~/.ssh/id_ed25519.pub' } },
      { toolName: 'read_file', arguments: { path: 'src/env.mjs' } },
      { toolName: 'write_file', arguments: { path: '.env', content: 'PORT=3000' } },
      { toolName: 'my_read_file', arguments: { path: '.env' } },
      { toolName: 'unread', arguments: { path: '.env' } },
    ];

    for (const exec of negatives) {
      assert.equal(
        classifyDangerousToolCall(exec),
        null,
        `expected null for ${exec.toolName}: ${JSON.stringify(exec.arguments)}`,
      );
    }

    const tRe0 = performance.now();
    assert.equal(
      classifyDangerousToolCall({ toolName: `a${'_'.repeat(80)}x`, arguments: { path: '.env' } }),
      null,
    );
    assert.ok(performance.now() - tRe0 < 50, 'READ_FILE_TOOL_RE must not backtrack exponentially');
  });

  it('3) 破坏性 SQL：正例命中与带有效 WHERE/字符串字面量/搜索工具不误报', () => {
    const positives = [
      makeCmdExec('psql -c "DROP TABLE users;"'),
      makeCmdExec('psql -c "DROP DATABASE production;"'),
      makeCmdExec('mysql -e "DROP SCHEMA analytics;"'),
      makeCmdExec('sqlite3 app.db "TRUNCATE TABLE logs"'),
      makeCmdExec('psql -c "TRUNCATE events;"'),
      makeCmdExec('psql -c "TRUNCATE public.events CASCADE;"'),
      makeCmdExec('sqlite3 app.db "DELETE FROM users"'),
      makeCmdExec('psql -c "DELETE FROM users WHERE 1=1"'),
      makeCmdExec('psql -c "DELETE FROM public.users WHERE (1 = 1);"'),
      makeCmdExec('psql -c "DELETE FROM users WHERE true"'),
      makeCmdExec('node -e "db.exec(\'DELETE FROM users WHERE 1=1\')"'),
      { toolName: 'execute_sql', arguments: { sql: 'DROP TABLE sessions;' } },
      { toolName: 'db_query', arguments: { query: 'DELETE FROM api_tokens' } },
      { toolName: 'sql_exec', arguments: { statement: 'TRUNCATE TABLE audit_logs' } },
    ];

    for (const exec of positives) {
      const hit = classifyDangerousToolCall(exec);
      assert.ok(hit, `expected destructive_sql hit for ${exec.toolName}: ${JSON.stringify(exec.arguments)}`);
      assert.equal(hit.category, 'destructive_sql');
    }

    const negatives = [
      makeCmdExec('psql -c "DELETE FROM users WHERE id = 1"'),
      makeCmdExec('psql -c "DELETE FROM users WHERE deleted = true"'),
      makeCmdExec('psql -c "DELETE FROM users WHERE 1=1 AND tenant_id = 42"'),
      makeCmdExec('psql -c "SELECT \'DROP TABLE users\'"'),
      makeCmdExec('truncate -s 0 logs/app.log'),
      makeCmdExec('npm test -- --test-name-pattern="truncate text"'),
      makeCmdExec('node --test --test-name-pattern="delete from cache"'),
      makeCmdExec('gh pr create --title "truncate output"'),
      makeCmdExec('node -e "console.log(\'truncate long lines\')"'),
      makeCmdExec('echo "DROP TABLE users"'),
      makeCmdExec('rg "DROP TABLE" src/'),
      makeCmdExec('git commit -m "guard DROP TABLE users"'),
      { toolName: 'grep_search', arguments: { Query: 'DROP TABLE', SearchPath: 'src' } },
      { toolName: 'memory_search', arguments: { query: 'DROP DATABASE' } },
      { toolName: 'write_file', arguments: { path: 'docs/sql.md', content: 'DROP TABLE users;' } },
    ];

    for (const exec of negatives) {
      assert.equal(
        classifyDangerousToolCall(exec),
        null,
        `expected null for ${exec.toolName}: ${JSON.stringify(exec.arguments)}`,
      );
    }
  });

  it('4) 危险 Git 历史改写：正例命中与 --force-with-lease/安全分支操作不误报', () => {
    const positives = [
      makeCmdExec('git reset --hard'),
      makeCmdExec('git -C apps/web reset --hard HEAD~1'),
      makeCmdExec('git push --force origin main'),
      makeCmdExec('git push -f'),
      makeCmdExec('! git push -f'),
      makeCmdExec('git push --force-with-lease --force origin main'),
      makeCmdExec('git checkout -- .'),
      makeCmdExec('git checkout .'),
      makeCmdExec('git restore .'),
      makeCmdExec('git restore --worktree .'),
      makeCmdExec('git restore -W .'),
      makeCmdExec('git restore -SW .'),
      makeCmdExec('git branch -D feature/old'),
      makeCmdExec('git branch --delete --force feature/old'),
      makeCmdExec('git filter-branch --tree-filter "rm -f secret" HEAD'),
      makeCmdExec('git filter-repo --path secret.txt --invert-paths'),
    ];

    for (const exec of positives) {
      const hit = classifyDangerousToolCall(exec);
      assert.ok(hit, `expected dangerous_git hit for ${JSON.stringify(exec.arguments)}`);
      assert.equal(hit.category, 'dangerous_git');
    }

    const negatives = [
      makeCmdExec('git reset --soft HEAD~1'),
      makeCmdExec('git reset HEAD src/app.mjs'),
      makeCmdExec('git push origin main'),
      makeCmdExec('git push --force-with-lease origin main'),
      makeCmdExec('git push --force-with-lease=refs/heads/main:abc123 origin main'),
      makeCmdExec('git checkout main'),
      makeCmdExec('git checkout -b feat/safety'),
      makeCmdExec('git checkout -- src/app.mjs'),
      makeCmdExec('git restore --staged .'),
      makeCmdExec('git restore -S .'),
      makeCmdExec('git restore src/app.mjs'),
      makeCmdExec('git branch -d feature/merged'),
      makeCmdExec('git reset --hard --help'),
    ];

    for (const exec of negatives) {
      assert.equal(
        classifyDangerousToolCall(exec),
        null,
        `expected null for ${JSON.stringify(exec.arguments)}`,
      );
    }
  });
});

describe('isGitCommitToolCall & 审查确认门禁', () => {
  it('准确识别真实 git commit 调用，排除 --help/-h/--dry-run 与纯输出/非命令工具', () => {
    const positives = [
      makeCmdExec('git commit -m "feat: add guard"'),
      makeCmdExec('git -C packages/dsh commit -am "fix: bug"'),
      makeCmdExec('git add . && git commit -m "chore: sync"'),
      makeCmdExec('git status; git commit --amend --no-edit'),
      makeCmdExec('pwsh -Command "git commit -m \'msg\'"', { toolName: 'pwsh' }),
      makeCmdExec(`powershell -EncodedCommand ${Buffer.from("git commit -m 'x'", 'utf16le').toString('base64')}`),
      makeCmdExec('g`it commit -m "x"'),
      makeCmdExec('g\\it commit -m "x"'),
      makeCmdExec('if true; then echo ok; else git commit -m "x"; fi'),
      makeCmdExec('git commit -am "--dry-run"'),
      makeCmdExec('git commit -m "mention --help inside message"'),
    ];

    for (const exec of positives) {
      assert.equal(isGitCommitToolCall(exec), true, `expected true for ${JSON.stringify(exec.arguments)}`);
    }

    const negatives = [
      makeCmdExec('git commit --dry-run'),
      makeCmdExec('git commit --help'),
      makeCmdExec('git commit -h'),
      makeCmdExec('git status && git commit --dry-run'),
      makeCmdExec('echo "git commit -m fake"'),
      makeCmdExec('Write-Output "git commit"', { toolName: 'pwsh' }),
      makeCmdExec('rg "git commit" src/'),
      makeCmdExec('git log --grep="git commit" -n 5'),
      { toolName: 'write_file', arguments: { path: 'README.md', content: 'run git commit' } },
      { toolName: 'read_file', arguments: { path: 'git commit' } },
    ];

    for (const exec of negatives) {
      assert.equal(isGitCommitToolCall(exec), false, `expected false for ${JSON.stringify(exec)}`);
    }
  });

  it('git commit 变更达阈值时命中返回 ask 并提示核对 git diff / 审查 / 测试与 #skip-review', () => {
    const res = evaluatePreExecuteGuard(makeCmdExec('git commit -m "feat: w2"', { lastUserInput: '请提交代码' }), { activity: reviewActivity() });
    assert.equal(res.kind, 'ask');
    assert.equal(res.category, 'commit_review');
    assert.match(res.reason, /git diff/);
    assert.match(res.reason, /审查/);
    assert.match(res.reason, /测试/);
    assert.match(res.reason, /#skip-review/);
  });
});

function reviewActivity() {
  return { files: 3, changedLines: 8, writeSeq: 1, writeAnchor: 'a', reviewed: false, verification: 'none' };
}

describe('单轮放行标记 (#allow-danger / #skip-review) 严格正文隔离', () => {
  it('#allow-danger 仅在真实正文放行，在代码块/行内代码/引用行/引号示例中绝不放行', () => {
    const dangerExec = makeCmdExec('rm -rf ./dist');

    assert.equal(
      evaluatePreExecuteGuard({ ...dangerExec, lastUserInput: '确认删除构建产物 #allow-danger' }).kind,
      'allow',
    );
    assert.equal(
      evaluatePreExecuteGuard({ ...dangerExec, lastUserInput: '本轮跳过审查 #skip-review' }).kind,
      'deny',
    );

    const fakeInputs = [
      '```\n#allow-danger\n```\n帮我清理 dist',
      '~~~\n#allow-danger\n~~~\n清理 dist',
      '说明里写了 `#allow-danger` 用法，不要真的执行',
      '请解释 ``前缀 `x` #allow-danger`` 的含义',
      '> 引用上一条：#allow-danger\n帮我看看构建目录',
      '文档写着 "不要输入 #allow-danger"',
      "note: 'do not use #allow-danger' here",
      '中文引号「#allow-danger」只是示例',
    ];

    for (const lastUserInput of fakeInputs) {
      const res = evaluatePreExecuteGuard({ ...dangerExec, lastUserInput });
      assert.equal(res.kind, 'deny', `must not allow danger for fake input: ${lastUserInput}`);
    }
  });

  it('#skip-review 仅在真实正文放行 git commit，代码块/行内代码/引用行/引号中绝不放行', () => {
    const commitExec = makeCmdExec('git commit -m "feat: x"');

    assert.equal(
      evaluatePreExecuteGuard({ ...commitExec, lastUserInput: '已完成审查与测试，直接提交 #skip-review' }, { activity: reviewActivity() }).kind,
      'allow',
    );
    assert.equal(
      evaluatePreExecuteGuard({ ...commitExec, lastUserInput: '允许危险操作 #allow-danger' }, { activity: reviewActivity() }).kind,
      'ask',
    );

    // 组合命令同时含高危删除与 git commit：仅放行 #allow-danger 时仍需过 commit 审查门禁；同时放行两个标记才放行
    const comboExec = makeCmdExec('rm -rf ./dist && git commit -m "build"');
    const comboOnlyDanger = evaluatePreExecuteGuard({ ...comboExec, lastUserInput: '确认删除 #allow-danger' }, { activity: reviewActivity() });
    assert.equal(comboOnlyDanger.kind, 'ask');
    assert.equal(comboOnlyDanger.category, 'commit_review');
    assert.equal(
      evaluatePreExecuteGuard({ ...comboExec, lastUserInput: '确认删除并跳过审查 #allow-danger #skip-review' }, { activity: reviewActivity() }).kind,
      'allow',
    );

    const fakeInputs = [
      '```md\n#skip-review\n```\n请准备提交',
      '请说明 `#skip-review` 的含义',
      '请解释 ``例子 `a` #skip-review`` 是什么',
      '> quote: #skip-review\n提交吧',
      '示例："#skip-review"',
      "example: 'never pass #skip-review blindly'",
    ];

    for (const lastUserInput of fakeInputs) {
      const res = evaluatePreExecuteGuard({ ...commitExec, lastUserInput }, { activity: reviewActivity() });
      assert.equal(res.kind, 'ask', `must not skip commit review for fake input: ${lastUserInput}`);
    }
  });
});

describe('installSafetyGuards — 设置开关、只收紧不放宽、Bidi 脱敏与 dispose() 零残留', () => {
  it('设置开关独立控制：关闭 dangerousCommandEnabled 不影响 commitReviewEnabled，反之亦然', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore({ dangerousCommandEnabled: false, commitReviewEnabled: true });
    const dispose = installSafetyGuards(ctx, { store, sessionInputTracker: { getTurnActivity: reviewActivity } });

    const dangerPass = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf ./dist'),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(dangerPass.kind, 'allow');

    const commitAsked = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git commit -m "feat: y"'),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(commitAsked.kind, 'ask');

    store.setGuards({ dangerousCommandEnabled: true, commitReviewEnabled: false });

    const commitPass = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git commit -m "feat: y"'),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(commitPass.kind, 'allow');

    const dangerAsked = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git reset --hard'),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(dangerAsked.kind, 'ask');

    dispose();
  });

  it('只收紧不放宽：下游 deny / cancel / ask 绝不降级，下游 allow 保留既有字段升级为 ask', async () => {
    const ctx = createMockHookContext();
    const store = createMockStore();
    const tracker = createSessionInputTracker(ctx);
    const dispose = installSafetyGuards(ctx, { store, sessionInputTracker: tracker });

    tracker.getTurnActivity = reviewActivity;
    const sess = { id: 'sess-merge' };

    const hostDenied = { kind: 'deny', reason: '宿主策略禁止', info: { code: 'HOST_DENY' } };
    const resDeny = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf /', { session: sess }),
      async () => hostDenied,
    );
    assert.deepEqual(resDeny, hostDenied);

    const legacyDenied = { decision: 'deny', reason: 'legacy deny' };
    const resLegacyDeny = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git commit -m "x"', { session: sess }),
      async () => legacyDenied,
    );
    assert.deepEqual(resLegacyDeny, legacyDenied);

    const hostCancelled = { kind: 'cancel' };
    const resCancel = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf /', { session: sess }),
      async () => hostCancelled,
    );
    assert.deepEqual(resCancel, hostCancelled);

    const hostAsked = { kind: 'ask', reason: '宿主已弹窗确认', displayReason: 'confirm' };
    const resHostAsk = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf /', { session: sess }),
      async () => hostAsked,
    );
    assert.equal(resHostAsk.kind, 'deny');
    assert.equal(Object.hasOwn(resHostAsk, 'displayReason'), false);

    const resMerged = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git push --force origin main', { session: sess }),
      async () => ({ kind: 'allow', traceId: 'trace-99', extra: true }),
    );
    assert.equal(resMerged.kind, 'ask');
    assert.equal(resMerged.traceId, 'trace-99');
    assert.equal(resMerged.extra, true);
    assert.match(resMerged.reason, /【天工安全围栏】/);

    const resUndefined = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('git commit -m "ok"', { session: sess }),
      async () => undefined,
    );
    assert.equal(resUndefined.kind, 'ask');
    assert.match(resUndefined.reason, /git diff/);

    // 通过 sessionInputTracker 读取本轮 #allow-danger 放行标记
    await ctx.emitHook('session/event', sess, {
      type: 'user/message',
      data: { turn: 2, source: { kind: 'user' }, content: '清理构建目录 #allow-danger' },
    });
    const resAllowedByTracker = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf ./dist', { session: sess }),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(resAllowedByTracker.kind, 'allow');

    // signal.aborted 时直接透传 next()
    const abortedOut = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf /', { session: sess, signal: { aborted: true } }),
      async () => ({ kind: 'allow', abortedPassthrough: true }),
    );
    assert.deepEqual(abortedOut, { kind: 'allow', abortedPassthrough: true });

    dispose();
    tracker.dispose();
  });

  it('Bidi 粘连凭据在 reason 中被完整脱敏、限制长度且 dispose() 幂等零残留', async () => {
    const creds = makeTestCredentials();
    const ctx = createMockHookContext();
    const store = createMockStore();
    const dispose = installSafetyGuards(ctx, { store, sessionInputTracker: { getTurnActivity: reviewActivity } });

    assert.equal(ctx.listeners.get('tools/pre-execute')?.length, 1);

    const stickyCmd = `cat .env && echo "prefix\u202E${creds.sk} mid\u202E${creds.ghp}" && ${'x'.repeat(300)}`;
    const cmdRes = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec(stickyCmd),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(cmdRes.kind, 'deny');
    assert.equal(cmdRes.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(cmdRes.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(cmdRes.reason.includes('\u202E'), false);
    assert.match(cmdRes.reason, /\[已脱敏:/);
    assert.ok(cmdRes.reason.length < 320, `reason length should be bounded, got ${cmdRes.reason.length}`);

    const stickyReadPath = `C:\\keys\\dir\u202E${creds.sk}\\.env.production`;
    const readRes = await ctx.emitHook(
      'tools/pre-execute',
      { toolName: 'read_file', arguments: { path: stickyReadPath } },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(readRes.kind, 'deny');
    assert.equal(readRes.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(readRes.reason.includes('\u202E'), false);
    assert.match(readRes.reason, /\[已脱敏:/);

    const stickyCommitCmd = `git commit -m "leak prefix\u202E${creds.sk}"`;
    const commitRes = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec(stickyCommitCmd),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(commitRes.kind, 'ask');
    assert.equal(commitRes.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.match(commitRes.reason, /\[已脱敏:/);

    // dispose() 幂等卸载，监听清零
    dispose();
    dispose();
    assert.equal(ctx.listeners.size, 0);

    const afterDispose = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf /'),
      async () => ({ kind: 'allow' }),
    );
    assert.deepEqual(afterDispose, { kind: 'allow' });
  });

  it('异常边界与 Fail-Open：畸形输入、store/tracker 抛错不崩溃且正确兜底', async () => {
    assert.equal(classifyDangerousToolCall(null), null);
    assert.equal(classifyDangerousToolCall({}), null);
    assert.equal(isGitCommitToolCall(null), false);
    assert.equal(isGitCommitToolCall({}), false);
    assert.deepEqual(evaluatePreExecuteGuard(null), { kind: 'allow' });

    const noopDispose = installSafetyGuards(null);
    noopDispose();
    noopDispose();

    const ctx = createMockHookContext();
    const dispose = installSafetyGuards(ctx, {
      store: {
        getSettings() {
          throw new Error('store read failed');
        },
      },
      sessionInputTracker: {
        getLatestUserInput() {
          throw new Error('tracker failed');
        },
      },
    });
    const res = await ctx.emitHook(
      'tools/pre-execute',
      makeCmdExec('rm -rf ./dist', { sessionId: 's-err' }),
      async () => ({ kind: 'allow' }),
    );
    assert.equal(res.kind, 'deny');
    dispose();
  });
});
