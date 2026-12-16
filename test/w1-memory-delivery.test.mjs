/**
 * W1-S1 天工 DSH 记忆注入与情境提醒对齐上游 v0.27–v0.28 专项单测
 * 覆盖：
 * 1. injection.mjs：外源【外部只读】与同名作用域标签【项目私有】/【全局】、首轮 taskText + pathGlobs 排序、
 *    单会话 KV Cache 硬冻结、冷索引约定查找边界提示（COLD_INDEX_LOOKUP_NOTICE）正反例。
 * 2. reminders.mjs：按内容版本去重（修订后重提 + Set/Map 兼容）、同轮 memory_get 全文已读抑重与跨轮/截断不抑重、
 *    只读提问过滤写入类路径提醒 + 同轮执行写工具后恢复提醒 + agent/pre-step 兜底记录用户输入。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MEMORY_PROMPT_SECTION_NAME, REMINDER_MESSAGE_SOURCE_KIND } from '../src/dsh/shared/constants.mjs';
import { openTiangongStore } from '../src/dsh/config/store.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import {
  COLD_INDEX_LOOKUP_NOTICE,
  buildSessionMemoryIndexText,
  installMemoryPromptSection,
} from '../src/dsh/memory/injection.mjs';
import {
  evaluateErrorCategoryTrigger,
  evaluateKeywordTriggers,
  evaluatePathTriggers,
  installMemoryReminders,
  isEntryAlreadyReminded,
  isReminderFullTextSeenInTurn,
  memoryRevisionToken,
} from '../src/dsh/memory/reminders.mjs';
import { renderReminderBlock } from '../src/upstream/memory-delivery-format.mjs';
import { clearProjectDirCache, sanitizeProjectDirName } from '../src/upstream/tiangong-home.mjs';
import { workspaceHash } from '../src/upstream/workspace-key.mjs';

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    clearProjectDirCache();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}

function writeLegacyMarkdown(dir, fileName, { id, title, memoryType = 'lesson', scope = 'global', body, howToApply = '' }) {
  mkdirSync(dir, { recursive: true });
  const lines = [
    '---',
    ...(id ? [`id: ${id}`] : []),
    `name: ${JSON.stringify(title)}`,
    `type: ${memoryType}`,
    `scope: ${scope}`,
    'created: 2026-12-01',
    'updated: 2026-12-02',
    'source: tiangong',
    '---',
    '',
    body,
    ...(howToApply ? ['', `**适用条件：**${howToApply}`] : []),
    '',
  ];
  const target = join(dir, fileName);
  writeFileSync(target, lines.join('\n'), 'utf8');
  return target;
}

function snapshotTree(rootDir) {
  const out = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (entry.isDirectory()) {
        out.push({ path: full, kind: 'dir' });
        walk(full);
      } else if (entry.isFile()) {
        out.push({
          path: full,
          kind: 'file',
          size: st.size,
          mtimeMs: st.mtimeMs,
          content: readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(rootDir);
  return out;
}

function createMockHostRuntime({ workspaceRoot = '' } = {}) {
  const sections = new Map();
  const listeners = new Map();

  const ctx = {
    workingDirectory: {
      get: () => workspaceRoot,
    },
    systemPrompt: {
      section(spec) {
        sections.set(spec.name, spec);
        return () => {
          if (sections.get(spec.name) === spec) {
            sections.delete(spec.name);
          }
        };
      },
      remove(name) {
        sections.delete(name);
      },
    },
    on(eventName, listener) {
      const list = listeners.get(eventName) ?? [];
      list.push(listener);
      listeners.set(eventName, list);
      return () => {
        const cur = listeners.get(eventName) ?? [];
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
        if (cur.length === 0) listeners.delete(eventName);
      };
    },
    off(eventName, listener) {
      const cur = listeners.get(eventName) ?? [];
      const idx = cur.indexOf(listener);
      if (idx >= 0) cur.splice(idx, 1);
      if (cur.length === 0) listeners.delete(eventName);
    },
    async emitHook(eventName, ...args) {
      const list = [...(listeners.get(eventName) ?? [])];
      if (eventName === 'session/event') {
        for (const fn of list) {
          await fn(...args);
        }
        return undefined;
      }
      if (eventName === 'tools/post-execute') {
        const [exec, result, finalNext] = args;
        let idx = 0;
        const dispatch = async () => {
          if (idx < list.length) {
            const fn = list[idx++];
            return fn(exec, result, dispatch);
          }
          return typeof finalNext === 'function' ? finalNext() : result;
        };
        return dispatch();
      }
      if (eventName === 'agent/pre-step') {
        const [payload, finalNext] = args;
        let idx = 0;
        const dispatch = async () => {
          if (idx < list.length) {
            const fn = list[idx++];
            return fn(payload, dispatch);
          }
          return typeof finalNext === 'function' ? finalNext() : undefined;
        };
        return dispatch();
      }
      throw new Error(`Unsupported mock event: ${eventName}`);
    },
  };

  return { ctx, sections, listeners };
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('W1-S1 Injection Alignment (src/dsh/memory/injection.mjs)', () => {
  it('renders external read-only badge and disambiguates duplicate titles with project_private/global scope labels', async () => {
    await withTempDir('tiangong-w1-inj-labels-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      const legacyHome = join(dir, 'legacy-tiangong');
      mkdirSync(wsRoot, { recursive: true });

      const wsHash = workspaceHash(wsRoot, { collapseWorktree: true, requireExists: true });
      const legacyProjDir = join(
        legacyHome,
        'memory',
        'projects',
        `${sanitizeProjectDirName('workspace')}-${wsHash.slice(0, 8)}`,
      );
      writeLegacyMarkdown(join(legacyHome, 'memory', 'global'), '1-ext-global.md', {
        id: 1,
        title: '外源全局规范',
        body: '只读外源全局条目正文。',
      });
      writeLegacyMarkdown(legacyProjDir, '2-ext-proj.md', {
        id: 2,
        title: '同名校验规则',
        scope: 'project',
        body: '只读外源项目条目正文。',
      });
      writeFileSync(join(legacyProjDir, 'workspace.json'), JSON.stringify({ workspaceHash: wsHash }), 'utf8');
      const legacySnapshot = snapshotTree(legacyHome);

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      await store.updateSettings({
        memory: { mountLegacyTiangong: true, legacyTiangongPath: legacyHome },
      });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '同名校验规则',
        body: '原生项目私有规则正文。',
      });
      await service.save({
        scope: 'global',
        memoryType: 'lesson',
        title: '同名校验规则',
        body: '原生全局规则正文。',
      });
      await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '唯一标题规则',
        body: '仅出现一次时不追加作用域后缀。',
      });

      const indexText = buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot });
      assert.ok(indexText.includes('外源全局规范【外部只读】'));
      assert.ok(indexText.includes('同名校验规则【外部只读】'));
      assert.ok(indexText.includes('同名校验规则【项目私有】'));
      assert.ok(indexText.includes('同名校验规则【全局】'));
      assert.ok(indexText.includes('唯一标题规则 — '));
      assert.equal(indexText.includes('唯一标题规则【项目私有】'), false);
      assert.deepEqual(snapshotTree(legacyHome), legacySnapshot);

      await store.close();
    });
  });

  it('ranks first-turn index by taskText + pathGlobs while strictly freezing per-session KV Cache across turns', async () => {
    await withTempDir('tiangong-w1-inj-rank-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '路径命中路由规范',
        body: '编辑 router 目录时注意向后兼容。',
        triggers: { paths: ['src/dsh/router/**'] },
      });
      await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '账单结算校验规则',
        body: '核对 billing-token-calc 精度。',
        triggers: { keywords: ['billing-token-calc'] },
      });
      await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '通用基础排错经验',
        body: '基础通用内容，最后写入因此默认 id/更新时间更高。',
      });

      // 无 taskText 时按静态优先级（最新 updatedMs / 更大 id 在前）
      const staticText = buildSessionMemoryIndexText({ store, dshHome, workspaceRoot: wsRoot, taskText: '' });
      assert.ok(staticText.indexOf('通用基础排错经验') < staticText.indexOf('路径命中路由规范'));

      // 含编辑意图与匹配路径时，pathGlobs 命中 (+8) 提升到最前
      const pathRanked = buildSessionMemoryIndexText({
        store,
        dshHome,
        workspaceRoot: wsRoot,
        taskText: '请修改 src/dsh/router/handler.mjs 里的分发逻辑',
      });
      assert.ok(pathRanked.indexOf('路径命中路由规范') < pathRanked.indexOf('通用基础排错经验'));

      // 反假阳性：只读提问提及路径但非编辑任务时，不触发路径加权反超
      const readOnlyMention = buildSessionMemoryIndexText({
        store,
        dshHome,
        workspaceRoot: wsRoot,
        taskText: '只读解释 src/dsh/router/handler.mjs 不要修改代码',
      });
      assert.ok(readOnlyMention.indexOf('通用基础排错经验') < readOnlyMention.indexOf('路径命中路由规范'));

      // 关键词相关性排序提升
      const kwRanked = buildSessionMemoryIndexText({
        store,
        dshHome,
        workspaceRoot: wsRoot,
        taskText: '排查 billing-token-calc 汇总异常',
      });
      assert.ok(kwRanked.indexOf('账单结算校验规则') < kwRanked.indexOf('通用基础排错经验'));

      // installMemoryPromptSection：从 sessionInputTracker / context 提取首轮 taskText 并严格冻结 KV Cache
      const { ctx, sections } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const tracker = createSessionInputTracker(ctx);
      const handle = installMemoryPromptSection(ctx, {
        store,
        dshHome,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });
      const section = sections.get(MEMORY_PROMPT_SECTION_NAME);
      assert.ok(section);

      const s1 = { id: 'kv-rank-s1' };
      await ctx.emitHook('session/event', s1, {
        type: 'user/message',
        data: { content: '修改 src/dsh/router/index.mjs 路由注册', turn: 1 },
      });

      const s1First = section.text({ session: s1 });
      assert.ok(s1First.indexOf('路径命中路由规范') < s1First.indexOf('通用基础排错经验'));

      // 中途新增置顶记忆 + 第二轮换用完全不同的 taskText：同会话必须返回绝对一致的冻结字符串
      await service.save({
        scope: 'project',
        memoryType: 'feedback',
        title: '会话中途新增置顶规则',
        body: '不应破坏 S1 KV Cache。',
        pinned: true,
      });
      await ctx.emitHook('session/event', s1, {
        type: 'user/message',
        data: { content: '排查 billing-token-calc 异常', turn: 2 },
      });

      const s1SecondByObj = section.text({
        session: s1,
        taskText: '排查 billing-token-calc 异常',
        lastUserInput: '排查 billing-token-calc 异常',
      });
      const s1SecondById = section.text({
        sessionId: 'kv-rank-s1',
        taskText: '完全不同的后续问题',
      });
      assert.equal(s1SecondByObj, s1First);
      assert.equal(s1SecondById, s1First);

      // context.taskText 优先级高于 lastUserInput 与 tracker
      const s2 = { id: 'kv-rank-s2' };
      await ctx.emitHook('session/event', s2, {
        type: 'user/message',
        data: { content: '无关输入', turn: 1 },
      });
      const s2First = section.text({
        session: s2,
        taskText: '排查 billing-token-calc 异常',
        lastUserInput: '修改 src/dsh/router/index.mjs',
      });
      assert.ok(s2First.includes('会话中途新增置顶规则'));
      assert.ok(s2First.indexOf('账单结算校验规则') < s2First.indexOf('路径命中路由规范'));

      handle.dispose();
      tracker.dispose();
      await store.close();
    });
  });

  it('emits COLD_INDEX_LOOKUP_NOTICE only for cold workspace with project-convention intent and respects freeze + disabled guards', async () => {
    await withTempDir('tiangong-w1-cold-notice-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      assert.equal(
        COLD_INDEX_LOOKUP_NOTICE,
        '【天工·约定查找】本次没有可展示的项目索引。只核对本项目说明和项目范围的 memory_search；查不到就按用户给出的缺省要求回应，未指定则说明缺口。不要猜测、枚举短词、翻查历史、插件源码或底层库。',
      );

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      // 正例：无可用记忆 + 非空工作区 + 请求按本项目约定执行
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: wsRoot,
          taskText: '请按本项目约定实现接口',
        }),
        COLD_INDEX_LOOKUP_NOTICE,
      );

      // 反例 1：无约定查找意图
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: wsRoot,
          taskText: '帮我写一个二分查找函数',
        }),
        '',
      );

      // 反例 2：约定措辞位于引用行或代码块中（escape-hatch 剥离后不触发）
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: wsRoot,
          taskText: '解释这段文档：\n> 按本项目约定执行\n```md\n遵循当前项目的习惯\n```',
        }),
        '',
      );

      // 反例 3：无工作区
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: '',
          taskText: '按本项目约定实现',
        }),
        '',
      );

      // 正例：所有记忆均已禁用（activeEntries.length === 0）仍命中冷索引边界提示
      const saved = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '将被禁用的记忆',
        body: 'disabled body',
      });
      await service.setDisabled({ key: saved.item.key, disabled: true });
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: wsRoot,
          taskText: '沿用这个仓库现有的惯例输出',
        }),
        COLD_INDEX_LOOKUP_NOTICE,
      );

      // 反例 4：关闭 injectIndex / enabled 时返回 ''
      await store.updateSettings({ memory: { injectIndex: false } });
      assert.equal(
        buildSessionMemoryIndexText({
          store,
          dshHome,
          workspaceRoot: wsRoot,
          taskText: '按本项目约定执行',
        }),
        '',
      );
      await store.updateSettings({ memory: { enabled: true, injectIndex: true } });

      // 验证冷索引提示在 installMemoryPromptSection 中同样单会话冻结
      const { ctx, sections } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const tracker = createSessionInputTracker(ctx);
      const handle = installMemoryPromptSection(ctx, {
        store,
        dshHome,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });
      const section = sections.get(MEMORY_PROMPT_SECTION_NAME);

      const sCold = { id: 'cold-freeze-1' };
      const firstCold = section.text({ session: sCold, lastUserInput: '按本项目约定处理' });
      assert.equal(firstCold, COLD_INDEX_LOOKUP_NOTICE);

      // 启用记忆后再访问同会话：仍返回冻结的 COLD_INDEX_LOOKUP_NOTICE
      await service.setDisabled({ key: saved.item.key, disabled: false });
      assert.equal(section.text({ sessionId: 'cold-freeze-1', taskText: '普通问题' }), COLD_INDEX_LOOKUP_NOTICE);

      // 新会话有活跃记忆后不再返回冷索引提示，改回正常索引
      const sWarm = { id: 'warm-1' };
      const warmText = section.text({ session: sWarm, lastUserInput: '按本项目约定处理' });
      assert.notEqual(warmText, COLD_INDEX_LOOKUP_NOTICE);
      assert.ok(warmText.includes('将被禁用的记忆'));

      handle.dispose();
      tracker.dispose();
      await store.close();
    });
  });
});

describe('W1-S1 Contextual Reminders Alignment (src/dsh/memory/reminders.mjs)', () => {
  it('deduplicates by memory revision token (Set/Map compatible) and re-reminds after mid-session memory_update', async () => {
    await withTempDir('tiangong-w1-rem-rev-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      // 纯函数版本指纹与 Set/Map 兼容性校验
      assert.equal(memoryRevisionToken(null), 'static');
      assert.equal(memoryRevisionToken({ key: 'project:a.md' }), 'static');
      assert.equal(memoryRevisionToken({ key: 'project:a.md', updatedMs: 1000, contentHash: 'h1' }), '1000:h1');

      const staticEntry = {
        key: 'project:static.md',
        title: 'Static',
        body: 'Body',
        triggers: { keywords: ['kw-static'], paths: ['src/**'], errorCategories: ['module_not_found'] },
      };
      const legacySet = new Set(['project:static.md']);
      assert.equal(isEntryAlreadyReminded(staticEntry, legacySet), true);

      const revSame = { ...staticEntry, key: 'project:rev.md', updatedMs: 1000, contentHash: 'h1' };
      const revChanged = { ...staticEntry, key: 'project:rev.md', updatedMs: 2000, contentHash: 'h2' };
      const versionMap = new Map([
        ['project:static.md', memoryRevisionToken(staticEntry)],
        ['project:rev.md', memoryRevisionToken(revSame)],
      ]);
      assert.equal(isEntryAlreadyReminded(staticEntry, versionMap), true);
      assert.equal(isEntryAlreadyReminded(revSame, versionMap), true);
      assert.equal(isEntryAlreadyReminded(revChanged, versionMap), false);

      assert.equal(
        evaluateKeywordTriggers([revSame, revChanged], { text: 'kw-static', remindedVersions: versionMap }).length,
        1,
      );
      assert.equal(
        evaluatePathTriggers([revSame, revChanged], {
          arguments: { path: 'src/a.mjs' },
          workspaceRoot: wsRoot,
          remindedVersions: versionMap,
        }).length,
        1,
      );
      assert.equal(
        evaluateErrorCategoryTrigger([revSame, revChanged], {
          result: { isError: true, text: 'Error: Cannot find module ./x.mjs' },
          remindedVersions: versionMap,
        }).length,
        1,
      );

      // 端到端 Hook 验证：同版本不重提，memory_update 后允许重新提醒
      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      const saved = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '可修订路径与关键词记忆',
        body: '第一版内容 v1',
        triggers: {
          paths: ['src/core/**'],
          keywords: ['rev-kw'],
        },
      });

      const { ctx } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const disposeReminders = installMemoryReminders(ctx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
      });

      const sess = { id: 'rev-sess-1' };
      const post1 = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/core/app.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post1.additionalContexts.length, 1);
      assert.ok(post1.additionalContexts[0].content[0].text.includes('第一版内容 v1'));

      // 未修订时同会话再次命中路径与关键词均被版本去重拦截
      const post1Dup = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/core/app.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post1Dup.additionalContexts, undefined);

      const pre1Dup = await ctx.emitHook(
        'agent/pre-step',
        { session: sess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: '检查 rev-kw 逻辑' }],
        }),
      );
      assert.equal(pre1Dup.messages.length, 1);

      // 会话途中 memory_update 修订正文 -> 内容哈希/时间变化 -> 允许再次提醒！
      await service.update({
        key: saved.item.key,
        body: '第二版内容 v2：新增边界要求',
      });

      const post2Updated = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/core/app.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post2Updated.additionalContexts.length, 1);
      assert.ok(post2Updated.additionalContexts[0].content[0].text.includes('第二版内容 v2：新增边界要求'));

      // 新版本再次触发后，同版本再度去重
      const post2Again = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/core/app.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post2Again.additionalContexts, undefined);

      // 再次修订后，agent/pre-step 关键词提醒也应再次放行
      await service.update({
        key: saved.item.key,
        body: '第三版内容 v3：关键词重提验证',
      });
      const pre2Updated = await ctx.emitHook(
        'agent/pre-step',
        { session: sess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: '再次检查 rev-kw 逻辑' }],
        }),
      );
      assert.equal(pre2Updated.messages.length, 2);
      assert.ok(pre2Updated.messages[1].content[0].text.includes('第三版内容 v3：关键词重提验证'));

      // 仅修订 triggers（meta 变更、.md contentHash 与 updatedMs 不变）也必须生成新版本指纹并允许重提
      const beforeTrigItem = (await service.get({ key: saved.item.key })).item;
      await service.recordHits([saved.item.key], { workspaceRoot: wsRoot });
      const afterHitItem = (await service.get({ key: saved.item.key })).item;
      assert.equal(memoryRevisionToken(afterHitItem), memoryRevisionToken(beforeTrigItem));

      const trigUpdated = await service.update({
        key: saved.item.key,
        triggers: {
          paths: ['src/core/**', 'src/new/**'],
          keywords: ['rev-kw-new'],
        },
      });
      assert.equal(trigUpdated.item.contentHash, beforeTrigItem.contentHash);
      assert.equal(trigUpdated.item.updatedMs, beforeTrigItem.updatedMs);
      assert.notEqual(memoryRevisionToken(trigUpdated.item), memoryRevisionToken(beforeTrigItem));

      const post3NewTrigger = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/new/a.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post3NewTrigger.additionalContexts.length, 1);
      assert.ok(post3NewTrigger.additionalContexts[0].content[0].text.includes('第三版内容 v3：关键词重提验证'));

      const post3NewTriggerAgain = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/new/a.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(post3NewTriggerAgain.additionalContexts, undefined);

      disposeReminders();
      await store.close();
    });
  });

  it('suppresses non-blocking reminders in the same turn when memory_get already returned full text, but does not suppress when truncated or across turns', async () => {
    await withTempDir('tiangong-w1-memget-seen-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const sampleEntry = {
        id: 1,
        key: 'project:1-seen.md',
        scope: 'project',
        source: 'project',
        memoryType: 'lesson',
        title: '已读抑重记忆',
        body: '完整规范正文第一行\n完整规范正文第二行',
        why: '因为未遵守会导致失败',
        howToApply: '修改配置时适用',
      };
      const fullBlock = renderReminderBlock(
        { ...sampleEntry, scope: 'project_private' },
        { body: sampleEntry.body, why: sampleEntry.why, howToApply: sampleEntry.howToApply },
        { trigger: { kind: 'path', value: 'src/cfg.json' } },
      );

      // 纯函数正例：reminder 文本格式 与 tools.mjs formatFullMemoryBlock 格式均应命中
      assert.equal(
        isReminderFullTextSeenInTurn(
          ['完整规范正文第一行\n完整规范正文第二行\n为什么：因为未遵守会导致失败\n适用条件：修改配置时适用'],
          sampleEntry,
          fullBlock,
        ),
        true,
      );
      assert.equal(
        isReminderFullTextSeenInTurn(
          [
            '#1 [lesson] 已读抑重记忆 (project/project, key=project:1-seen.md)\nSummary: 摘要\nBody:\n完整规范正文第一行\n完整规范正文第二行\nWhy: 因为未遵守会导致失败\nHow to apply: 修改配置时适用',
          ],
          sampleEntry,
          fullBlock,
        ),
        true,
      );

      // 纯函数反例：截断省略号 … / [truncated] / 仅片段 / 截断 reminder block
      assert.equal(
        isReminderFullTextSeenInTurn(['完整规范正文第一行\n完整规范正文第二行…'], sampleEntry, fullBlock),
        false,
      );
      assert.equal(
        isReminderFullTextSeenInTurn(
          ['#1 [lesson] 已读抑重记忆 (project/project, key=project:1-seen.md)\nBody:\n完整规范正文第一行\n完整规范正文第二行\nWhy: 因为未遵守会导致失败\nHow to apply: 修改配置时适用 [truncated]'],
          sampleEntry,
          fullBlock,
        ),
        false,
      );
      assert.equal(
        isReminderFullTextSeenInTurn(
          ['#1 [lesson] 已读抑重记忆 (project/project, key=project:1-seen.md)\nBody:\n完整规范正文第一行\n完整规范正文第二行'],
          sampleEntry,
          fullBlock,
        ),
        false,
      );
      const longBody = '长正文内容'.repeat(300);
      const clippedBlock = renderReminderBlock(
        { ...sampleEntry, body: longBody, scope: 'project_private' },
        { body: longBody },
      );
      assert.ok(clippedBlock.includes('…'));
      assert.equal(isReminderFullTextSeenInTurn([clippedBlock], { ...sampleEntry, body: longBody }, clippedBlock), false);

      // 纯函数反例：不同 id/key 同正文条目的不抑重 + 明文行内子串不抑重
      assert.equal(
        isReminderFullTextSeenInTurn(
          [
            '#1 [lesson] 已读抑重记忆 (project/project, key=project:1-seen.md)\nBody:\n完整规范正文第一行\n完整规范正文第二行\nWhy: 因为未遵守会导致失败\nHow to apply: 修改配置时适用',
          ],
          { ...sampleEntry, id: 2, key: 'global:2-seen.md' },
          fullBlock.replace('#1 ', '#2 '),
        ),
        false,
      );
      const sampleDetail = '完整规范正文第一行\n完整规范正文第二行\n为什么：因为未遵守会导致失败\n适用条件：修改配置时适用';
      assert.equal(
        isReminderFullTextSeenInTurn([`不要${sampleDetail}`], sampleEntry, fullBlock),
        false,
      );
      assert.equal(
        isReminderFullTextSeenInTurn([`${sampleDetail}额外后缀`], sampleEntry, fullBlock),
        false,
      );

      // 端到端 Hook 验证
      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      const mem1 = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '同轮已读抑重条目',
        body: '严格校验字段名称和扩展名。',
        why: '防止运行时静默失效。',
        howToApply: '操作 config 目录时',
        triggers: { paths: ['config/**'], keywords: ['cfg-seen'] },
      });
      const mem2 = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '截断不抑重条目',
        body: '此条将模拟截断输出后仍触发提醒。',
        triggers: { paths: ['scripts/**'] },
      });
      const mem3 = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '跨轮重置恢复条目',
        body: '第一轮读过但第二轮未读时必须再次允许提醒。',
        triggers: { paths: ['docs/**'] },
      });
      const memSharedBody = await service.save({
        scope: 'global',
        memoryType: 'lesson',
        title: '同正文不同身份条目',
        body: '严格校验字段名称和扩展名。',
        triggers: { paths: ['shared-prefix/**'] },
      });

      const { ctx } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const tracker = createSessionInputTracker(ctx);
      const disposeReminders = installMemoryReminders(ctx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });

      const sess = { id: 'seen-sess-1' };
      await ctx.emitHook('session/event', sess, { type: 'turn/start', data: { turn: 1 } });
      await ctx.emitHook('session/event', sess, { type: 'user/message', data: { content: '检查 cfg-seen 与脚本', turn: 1 } });

      // 1) 同轮调用带前缀的 memory_get 成功取回 mem1 与 mem3 完整详情
      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'mcp__tiangong__memory_get', arguments: { ids: [mem1.item.id, mem3.item.id] } },
        { found: true, items: [mem1.item, mem3.item] },
        async () => ({}),
      );

      // 同轮截断返回 mem2（result.truncated: true + 文本带 …）不应抑重
      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'tiangong:memory_get', arguments: { id: mem2.item.id } },
        { isError: false, truncated: true, text: '#2 [lesson] 截断不抑重条目\nBody:\n此条将模拟截断…' },
        async () => ({}),
      );

      // 同轮路径命中 mem1 -> 已被本轮 memory_get 读过完整正文 -> 跳过提醒！
      const suppressedPath = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'config/app.json') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(suppressedPath.additionalContexts, undefined);

      // 同轮关键词命中 mem1 -> 同样被本轮已读抑重跳过！
      const suppressedPre = await ctx.emitHook(
        'agent/pre-step',
        { session: sess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ source: { kind: 'user' }, content: '检查 cfg-seen 与脚本' }],
        }),
      );
      assert.equal(suppressedPre.messages.length, 1);

      // 同轮路径命中 mem2（此前 memory_get 被截断）-> 不抑重，正常提醒！
      const notSuppressedTrunc = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'scripts/check.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(notSuppressedTrunc.additionalContexts.length, 1);
      assert.ok(notSuppressedTrunc.additionalContexts[0].content[0].text.includes('截断不抑重条目'));

      // 同轮触发与 mem1 共享正文的另一条不同 id/key 记忆 memSharedBody -> 绝不误抑重！
      const notSuppressedOtherId = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'shared-prefix/mod.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(notSuppressedOtherId.additionalContexts.length, 1);
      assert.ok(notSuppressedOtherId.additionalContexts[0].content[0].text.includes('同正文不同身份条目'));
      assert.equal(memSharedBody.item.key !== mem1.item.key, true);

      // 2) 进入 Turn 2（通过 turn/start）-> readBodiesByTurn 自动重置 -> mem3 在 Turn 2 必须正常提醒！
      await ctx.emitHook('session/event', sess, { type: 'turn/start', data: { turn: 2 } });
      await ctx.emitHook('session/event', sess, { type: 'user/message', data: { content: '再看 docs 目录', turn: 2 } });

      const crossTurnDocs = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'docs/README.md') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(crossTurnDocs.additionalContexts.length, 1);
      assert.ok(crossTurnDocs.additionalContexts[0].content[0].text.includes('跨轮重置恢复条目'));

      // 3) 无 session/event 场景：通过 agent/pre-step 新用户消息自动切换轮次并重置 readBodiesByTurn
      const sessNoEvent = { id: 'seen-sess-no-event' };
      await ctx.emitHook(
        'agent/pre-step',
        { session: sessNoEvent, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ id: 'u1', source: { kind: 'user' }, content: '第一轮查配置' }],
        }),
      );
      await ctx.emitHook(
        'tools/post-execute',
        { session: sessNoEvent, name: 'memory_get', arguments: { id: mem1.item.id } },
        {
          isError: false,
          content: [
            {
              type: 'text',
              text: `#${mem1.item.id} [lesson] 同轮已读抑重条目 (project/project, key=${mem1.item.key})\nBody:\n严格校验字段名称和扩展名。\nWhy: 防止运行时静默失效。\nHow to apply: 操作 config 目录时`,
            },
          ],
        },
        async () => ({}),
      );
      const sameTurnBlocked = await ctx.emitHook(
        'tools/post-execute',
        { session: sessNoEvent, name: 'read_file', arguments: { filePath: join(wsRoot, 'config/app.json') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(sameTurnBlocked.additionalContexts, undefined);

      // 发送第二条新用户消息（无 session/event），readBodiesByTurn 必须重置并放行 mem1
      await ctx.emitHook(
        'agent/pre-step',
        { session: sessNoEvent, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [
            { id: 'u1', source: { kind: 'user' }, content: '第一轮查配置' },
            { id: 'u2', source: { kind: 'user' }, content: '第二轮再查配置' },
          ],
        }),
      );
      const nextTurnAllowed = await ctx.emitHook(
        'tools/post-execute',
        { session: sessNoEvent, name: 'read_file', arguments: { filePath: join(wsRoot, 'config/app.json') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(nextTurnAllowed.additionalContexts.length, 1);
      assert.ok(nextTurnAllowed.additionalContexts[0].content[0].text.includes('同轮已读抑重条目'));

      await flushMicrotasks(20);
      assert.equal((await service.get({ key: mem1.item.key })).item.hitCount, 1);

      disposeReminders();
      tracker.dispose();
      await store.close();
    });
  });

  it('filters write-only path reminders during read-only question prompts and restores them once a write tool executes in the turn', async () => {
    await withTempDir('tiangong-w1-readonly-path-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      const memWriteOnly = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '仅写入重构路径守则',
        body: '修改或重构 src/dsh/host 时必须同步更新清理函数。',
        howToApply: '在编辑、修改或重构该目录代码时遵循',
        triggers: { paths: ['src/dsh/host/**'] },
      });
      const memReadAndWrite = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '阅读与修改兼顾路径守则',
        body: '阅读和修改 src/dsh/host 时均需注意生命周期。',
        howToApply: '阅读或修改该目录文件时核对',
        triggers: { paths: ['src/dsh/host/**'] },
      });
      const memReadInspect = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '只读排查路径守则',
        body: '排查时注意检查 dispose 句柄。',
        howToApply: '检查、查看代码导出结构时适用',
        triggers: { paths: ['src/dsh/host/**'] },
      });

      const activeEntries = await service.listActiveForDelivery({ workspaceRoot: wsRoot });

      // 纯函数 evaluatePathTriggers 校验
      const readOnlyHits = evaluatePathTriggers(activeEntries, {
        arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') },
        workspaceRoot: wsRoot,
        latestUserInput: '为什么 src/dsh/host/index.mjs 需要 ctx.effect？',
        hasWriteToolInTurn: false,
      }).map((m) => m.entry.key);
      assert.equal(readOnlyHits.includes(memWriteOnly.item.key), false);
      assert.equal(readOnlyHits.includes(memReadAndWrite.item.key), true);
      assert.equal(readOnlyHits.includes(memReadInspect.item.key), true);

      // 若同轮已执行写工具，全部路径记忆恢复保留
      const afterWriteHits = evaluatePathTriggers(activeEntries, {
        arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') },
        workspaceRoot: wsRoot,
        latestUserInput: '为什么 src/dsh/host/index.mjs 需要 ctx.effect？',
        hasWriteToolInTurn: true,
      }).map((m) => m.entry.key);
      assert.equal(afterWriteHits.includes(memWriteOnly.item.key), true);

      // 非只读编辑请求不过滤
      const writePromptHits = evaluatePathTriggers(activeEntries, {
        arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') },
        workspaceRoot: wsRoot,
        latestUserInput: '帮我重构 src/dsh/host/index.mjs 的挂载逻辑',
        hasWriteToolInTurn: false,
      }).map((m) => m.entry.key);
      assert.equal(writePromptHits.includes(memWriteOnly.item.key), true);

      // 端到端集成（无 session/event，依赖 agent/pre-step 自动兜底同步 sessionInputTracker）
      const { ctx, listeners } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const tracker = createSessionInputTracker(ctx);
      const disposeReminders = installMemoryReminders(ctx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });

      const sess = { id: 'readonly-flow-1' };
      await ctx.emitHook(
        'agent/pre-step',
        { session: sess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [{ id: 'q1', source: { kind: 'user' }, content: '解释一下 src/dsh/host/index.mjs 怎么清理资源？' }],
        }),
      );
      assert.equal(
        tracker.getLatestUserInput({ session: sess }),
        '解释一下 src/dsh/host/index.mjs 怎么清理资源？',
      );

      // 只读工具 read_file：仅触发阅读/检查类记忆，不触发仅写入类记忆
      const readRes = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') } },
        { isError: false, text: 'file content' },
        async () => ({}),
      );
      assert.equal(readRes.additionalContexts.length, 1);
      const readText = readRes.additionalContexts[0].content[0].text;
      assert.equal(readText.includes('仅写入重构路径守则'), false);
      assert.ok(readText.includes('阅读与修改兼顾路径守则'));
      assert.ok(readText.includes('只读排查路径守则'));
      assert.equal(tracker.hasWriteToolInTurn({ session: sess }), false);

      // 同轮执行写工具 edit_file：记录 write tool 并立即恢复仅写入类路径记忆提醒
      const editRes = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'edit_file', arguments: { filePath: join(wsRoot, 'src/dsh/host/index.mjs') } },
        { isError: false, text: 'edited' },
        async () => ({}),
      );
      assert.equal(tracker.hasWriteToolInTurn({ session: sess }), true);
      assert.equal(editRes.additionalContexts.length, 1);
      assert.equal(editRes.additionalContexts[0].source.kind, REMINDER_MESSAGE_SOURCE_KIND);
      assert.ok(editRes.additionalContexts[0].content[0].text.includes('仅写入重构路径守则'));

      // 下一轮新只读提问（无 session/event）：hasWriteToolInTurn 随新 user 消息自动重置为 false
      await ctx.emitHook(
        'agent/pre-step',
        { session: sess, messages: [] },
        async () => ({
          kind: 'continue',
          messages: [
            { id: 'q1', source: { kind: 'user' }, content: '解释一下 src/dsh/host/index.mjs 怎么清理资源？' },
            { id: 'q2', source: { kind: 'user' }, content: '为什么这里需要 async dispose？' },
          ],
        }),
      );
      assert.equal(tracker.hasWriteToolInTurn({ session: sess }), false);

      // 校验 dispose() 完全注销监听
      disposeReminders();
      tracker.dispose();
      assert.equal(listeners.size, 0);
      await store.close();
    });
  });

  it('does not suppress after memory_get error or same-turn revision, handles all read/write howToApply verbs, and leaves zero residue on dispose()', async () => {
    await withTempDir('tiangong-w1-edge-', async (dir) => {
      const dshHome = join(dir, 'dsh-home');
      const wsRoot = join(dir, 'workspace');
      mkdirSync(wsRoot, { recursive: true });

      const store = await openTiangongStore(null, { fallbackFilePath: join(dshHome, 'tiangong', 'store.json') });
      const service = createMemoryService({ store, dshHome, defaultWorkspaceRoot: wsRoot });

      const memRev = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '同轮修订重提测试',
        body: '旧版正文 v1',
        triggers: { paths: ['src/edge/**'] },
      });
      const memUpdateVerb = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '更新改造类路径提醒',
        body: '编写或更新时注意规范。',
        howToApply: '更新或编写 src/edge 模块时',
        triggers: { paths: ['src/edge/**'] },
      });
      const memAnalyzeVerb = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: '分析查看类路径提醒',
        body: '分析或查看时注意指标。',
        howToApply: '分析、查看或只读核对时',
        triggers: { paths: ['src/edge/**'] },
      });

      const active = await service.listActiveForDelivery({ workspaceRoot: wsRoot });
      const filteredKeys = evaluatePathTriggers(active, {
        arguments: { filePath: join(wsRoot, 'src/edge/mod.mjs') },
        workspaceRoot: wsRoot,
        latestUserInput: '请帮我看下 src/edge/mod.mjs 是做什么的？',
        hasWriteToolInTurn: false,
      }).map((m) => m.entry.key);
      assert.equal(filteredKeys.includes(memUpdateVerb.item.key), false);
      assert.equal(filteredKeys.includes(memAnalyzeVerb.item.key), true);

      const politeQuestionKeys = evaluatePathTriggers(active, {
        arguments: { filePath: join(wsRoot, 'src/edge/mod.mjs') },
        workspaceRoot: wsRoot,
        latestUserInput: '请问 src/edge/mod.mjs 为什么这样写？',
        hasWriteToolInTurn: false,
      }).map((m) => m.entry.key);
      assert.equal(politeQuestionKeys.includes(memUpdateVerb.item.key), false);
      assert.equal(politeQuestionKeys.includes(memAnalyzeVerb.item.key), true);

      const { ctx, sections, listeners } = createMockHostRuntime({ workspaceRoot: wsRoot });
      const tracker = createSessionInputTracker(ctx);
      const promptHandle = installMemoryPromptSection(ctx, {
        store,
        dshHome,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });
      const disposeReminders = installMemoryReminders(ctx, {
        store,
        memoryService: service,
        defaultWorkspaceRoot: wsRoot,
        sessionInputTracker: tracker,
      });

      const sess = { id: 'edge-sess-1' };
      const frozen = sections.get(MEMORY_PROMPT_SECTION_NAME).text({ session: sess, taskText: '分析 src/edge/mod.mjs' });
      assert.ok(frozen.includes('同轮修订重提测试'));
      assert.equal(promptHandle.getFrozenIndexForSession(sess), frozen);

      // 1) memory_get 返回 isError: true 时绝不记录已读抑重
      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'memory_get', arguments: { id: memAnalyzeVerb.item.id } },
        { isError: true, text: memAnalyzeVerb.item.body },
        async () => ({}),
      );
      const afterErrGet = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/edge/mod.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(afterErrGet.additionalContexts.length, 1);
      assert.ok(afterErrGet.additionalContexts[0].content[0].text.includes('分析查看类路径提醒'));

      // 2) 同轮先 memory_get 旧版正文，再 memory_update 修订为新版正文 -> 新版正文不能被旧版已读误抑重
      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'memory_get', arguments: { id: memRev.item.id } },
        { found: true, items: [memRev.item] },
        async () => ({}),
      );
      await service.update({
        key: memRev.item.key,
        body: '新版正文 v2（修订后）',
      });
      const afterSameTurnUpdate = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/edge/mod.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(afterSameTurnUpdate.additionalContexts.length, 1);
      assert.ok(afterSameTurnUpdate.additionalContexts[0].content[0].text.includes('新版正文 v2（修订后）'));

      // 3) memory_get 返回 ok: false 或 item 级截断（body 含 …）时绝不抑重
      const memOkFalse = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: 'okFalse不抑重条目',
        body: '返回 ok:false 时不得抑重。',
        triggers: { paths: ['src/okfalse/**'] },
      });
      const memItemTrunc = await service.save({
        scope: 'project',
        memoryType: 'lesson',
        title: 'item级截断不抑重条目',
        body: '完整内容在 item 截断时不抑重。',
        triggers: { paths: ['src/itemtrunc/**'] },
      });
      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'memory_get', arguments: { id: memOkFalse.item.id } },
        { ok: false, items: [memOkFalse.item] },
        async () => ({}),
      );
      const afterOkFalse = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/okfalse/a.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(afterOkFalse.additionalContexts.length, 1);
      assert.ok(afterOkFalse.additionalContexts[0].content[0].text.includes('okFalse不抑重条目'));

      await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'memory_get', arguments: { id: memItemTrunc.item.id } },
        { found: true, items: [{ ...memItemTrunc.item, body: '截断…' }] },
        async () => ({}),
      );
      const afterItemTrunc = await ctx.emitHook(
        'tools/post-execute',
        { session: sess, name: 'read_file', arguments: { filePath: join(wsRoot, 'src/itemtrunc/a.mjs') } },
        { isError: false, text: 'ok' },
        async () => ({}),
      );
      assert.equal(afterItemTrunc.additionalContexts.length, 1);
      assert.ok(afterItemTrunc.additionalContexts[0].content[0].text.includes('item级截断不抑重条目'));

      // 卸载清理验证
      disposeReminders();
      promptHandle.dispose();
      tracker.dispose();
      assert.equal(sections.size, 0);
      assert.equal(listeners.size, 0);
      assert.equal(promptHandle.getFrozenIndexForSession(sess), undefined);
      await store.close();
    });
  });
});
