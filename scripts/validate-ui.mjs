// 可选浏览器验收。依赖仅安装到隔离实验目录，无需添加插件依赖。
import { join } from 'node:path';
import { createRequire } from 'node:module';

export async function verifyUI(url, lab, profile, restored = false, dispatchTask = '') {
  const { chromium } = createRequire(join(lab, 'browser', 'test.cjs'))('playwright-core');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(8000);
    let linkedReview = false;
    let indexHit = false;
    const tabs = new Set();
    const errors = [];
    page.on('pageerror', e => errors.push(e.name));
    page.on('console', msg => { if (msg.type() === 'error') errors.push('console'); });
    const origin = new URL(url).origin;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const plugin = page.getByText(/天工|TianGong/i).first();
    try {
      await page.addLocatorHandler(page.getByText('预览版说明', { exact: true }), async () => {
        await page.getByText('继续', { exact: true }).click();
      });
      await page.addLocatorHandler(page.getByText('开始使用', { exact: true }), () => page.keyboard.press('Escape'));
      await plugin.click();
      await page.locator('.tg-dsh-pluginPage').waitFor();
      await page.locator('.tg-dsh-usageMetaChip').first().waitFor();
      if (dispatchTask) {
        await page.locator('#tg-dsh-tab-engineering').click();
        const pane = page.locator('.tg-dsh-coop');
        await pane.getByRole('button', {name:'展开协作中心'}).click();
        await pane.getByText(new RegExp('^' + dispatchTask + ' ·')).waitFor();
        await pane.getByRole('button', {name:'派发',exact:true}).click();
        await pane.getByText(/tg-test\/offline/).filter({visible:true}).first().waitFor();
        await pane.screenshot({path:join(lab, profile+'-confirm.png')});
        await pane.getByRole('button', {name:'确认 · 派发',exact:true}).click();
        await pane.getByText(/已提交「派发」/).waitFor();
        await pane.getByRole('button', {name:'暂停',exact:true}).waitFor();
        await pane.screenshot({path:join(lab,profile+'-active.png')});
        return true;
      }
      tabs.add('usage');
      if (process.argv.includes('--resolve-gaps')) {
        const tab = page.locator('.tg-dsh-usageTab');
        await tab.getByRole('button',{name:'会话数',exact:true}).click();
        await tab.getByLabel('近 90 天每日活跃会话热力图',{exact:true}).waitFor();
        await tab.locator('.tg-dsh-heatCell[data-level="4"]').first().click();
        await tab.locator('.tg-dsh-heatmapSelected').waitFor();
        await tab.locator('.tg-dsh-directoryFilter').selectOption('unassigned');
        await page.locator('.tg-dsh-usageTab[data-directory="unassigned"]').waitFor();
        await tab.locator('.tg-dsh-heatCell[data-level="4"]').first().click();
        await tab.locator('.tg-dsh-heatmapSelected').filter({hasText:'输入缓存命中'}).waitFor();
        await tab.locator('.tg-dsh-heatmapCard').screenshot({path:join(lab,profile+'-session-count.png')});
        await tab.locator('.tg-dsh-directoryFilter').selectOption('');
        await page.locator('.tg-dsh-usageTab[data-directory="all"]').waitFor();
        await tab.getByRole('button',{name:'Token',exact:true}).click();
        await tab.getByLabel('近 90 天每日 Token 消耗热力图',{exact:true}).waitFor();
        console.log(JSON.stringify({directorySwitch:true,metricSwitch:true}));
      }
      await page.locator('#tg-dsh-tab-memory').click({ trial: true });
      await page.screenshot({ path: join(lab, profile + '-usage.png') });
      await page.getByText('记忆管理', { exact: true }).first().click();
      await page.getByText(/新增记忆|新建记忆/).first().waitFor();
      tabs.add('memory');
      if (/^tgstage[4567]/.test(profile)) {
        const show = async (id, label) => {
          await page.locator('#tg-dsh-tab-' + id).click();
          const panel = page.locator('#tg-dsh-tabpanel-' + id);
          await panel.getByText(label, { exact: true }).first().waitFor();
          tabs.add(id);
          return panel;
        };
        if (process.argv.includes('--skill-ui')) {
          const panel=await show('review','项目技能库');
          const button=name=>panel.getByRole('button',{name,exact:true}).first();
          await button('项目技能库').click();
          await panel.getByText('项目自动试用',{exact:true}).waitFor();
          const row=panel.locator('article').filter({hasText:'check-node-file'}).first();
          await row.getByText('试用成功 1 次 · 失败 0 次',{exact:true}).waitFor();
          await row.locator('summary').filter({hasText:'导出技能 JSON'}).click();
          const item=JSON.parse(await row.getByLabel('导出技能 JSON').inputValue());
          if (item.name!=='check-node-file' || item.tools.length) throw Error('unexpected-export');
          if (!restored) {
            if (!process.argv.includes('--skill-trials') || profile!=='tgstage4') throw Error('fixture-only');
            const mounted=(await row.getByText(/技能生效的主会话 [0-9a-f]+/).textContent()).split(' ').at(-1);
            const select=panel.locator('label').filter({hasText:'技能生效的主会话'}).locator('select');
            const labels=await select.locator('option').allTextContents();
            console.log(JSON.stringify({sessionSelector:{count:labels.length,matched:labels.includes(mounted)}}));
            await select.selectOption({label:mounted});
            const action='晋升到本机全局技能库';
            await button(action).click();
            await button('确认 · '+action).waitFor();
            await row.screenshot({path:join(lab,'skill-confirm.png')});
            await button('确认 · '+action).click();
            await panel.locator('summary').filter({hasText:'本机已批准共享'}).click();
            await button('撤销共享').click();
            await button('确认 · 撤销共享').click();
            await panel.locator('summary').filter({hasText:'本机已批准共享'}).waitFor({state:'detached'});
          }
          if (errors.length) throw Error('skill-ui-errors');
          console.log(JSON.stringify({trialUI:{restored,exported:true,errors:errors.length}}));
          return false;
        }
        if (process.argv.includes('--maintenance-ui')) {
          const panel = await show('review','空闲记忆维护');
          const button = name=>panel.getByRole('button',{name,exact:true}).first();
          const card=panel.locator('section.tg-dsh-card').filter({hasText:'空闲记忆维护'});
          const snap = async label=>card.screenshot({path:join(lab,profile+'-maintenance-'+label+'.png')});
          if (!restored) {
            await panel.locator('summary').filter({hasText:'查看和撤销调整'}).click();
            await panel.getByText('内容重复',{exact:true}).first().waitFor();
            await button('关闭维护').click();
            await button('确认 · 关闭维护').waitFor();
            await snap('confirm');
            await button('确认 · 关闭维护').click();
            await button('开启维护').waitFor();
            await button('撤销调整').click();
            await button('确认 · 撤销调整').waitFor();
            await snap('undo');
            await button('确认 · 撤销调整').click();
            await panel.locator('summary').filter({hasText:'查看和撤销调整'}).waitFor({state:'detached'});
          }
          await button('开启维护').waitFor();
          await snap(restored?'restart':'restored');
          console.log(JSON.stringify({maintenanceUI:true,restored,errors:errors.length}));
          return false;
        }
        if (process.argv.includes('--board-ui')) {
          const panel = await show('engineering','任务看板');
          const check = panel.getByRole('checkbox',{name:'隔离回归项',exact:true});
          if (!restored) {
            await panel.getByRole('button',{name:'新建看板',exact:true}).click();
            await panel.getByLabel(/看板原文/).fill('- [ ] 隔离回归项');
            const save = panel.getByRole('button',{name:'保存看板',exact:true});
            await save.click();
            await check.check();
            await save.click();
            await save.waitFor({state:'hidden'});
          }
          await check.waitFor();
          if (!(await check.isChecked())) throw Error('勾选未保存');
          await panel.getByRole('button',{name:/展开.*(取证|验收)/}).click();
          if (restored) await panel.getByText('本地测试已验收', { exact: true }).first().waitFor();
          if (errors.length) throw Error('宿主页面异常');
          await page.screenshot({path:join(lab,profile+'-board.png')});
          console.log(JSON.stringify({boardUI:true,restored,errors:errors.length}));
          return false;
        }
        await page.locator('#tg-dsh-tab-search').click();
        const search = page.getByPlaceholder('输入关键词检索历史会话内容…');
        await search.fill('tgbenchsample');
        await search.press('Enter');
        await page.locator('.tg-dsh-searchList article').first().waitFor();
        tabs.add('search');
        indexHit = true;
        await page.screenshot({ path: join(lab, profile + '-search.png') });
        await show('devServers', '新增服务');
        await page.screenshot({ path: join(lab, profile + '-dev.png') });
        const log = await show('guards', '近期决策');
        await log.getByRole('button', { name: '静默一小时' }).click();
        await log.getByRole('button', { name: '恢复提醒' }).waitFor();
        await page.screenshot({ path: join(lab, profile + '-guards.png') });
        await log.getByRole('button', { name: '恢复提醒' }).click();
        await log.getByRole('button', { name: '静默一小时' }).waitFor();
        const review = await show('review', '提炼经验');
        await review.getByText('提炼经验').click();
        const sample = '界面验收 ' + Date.now();
        await review.getByLabel('标题', { exact: true }).fill(sample);
        await review.getByLabel('建议正文').fill('人工检查工程入口');
        await page.screenshot({ path: join(lab, profile + '-review.png') });
        await review.getByText('送审', { exact: true }).click();
        const proposal = review.locator('article').filter({ hasText: sample });
        for (const action of ['采纳', '撤销']) {
          await proposal.getByRole('button', { name: action, exact: true }).click();
          await proposal.getByRole('button', { name: '确认 · ' + action, exact: true }).click();
          await proposal.getByText('已' + action, { exact: true }).waitFor();
        }
        const engineering = await show('engineering', '任务看板');
        if (process.argv.includes('--evolution')) {
          const hints = engineering.locator('.tg-dsh-projectHints');
          await engineering.getByText('检查任务恢复').first().waitFor();
          for (const label of ['docs/DESIGN.md','npm run smoke:live']) {
            await hints.getByText(label).waitFor();
          }
          for (const colorScheme of ['light','dark']) {
            await page.emulateMedia({colorScheme});
            await hints.screenshot({path:join(lab,profile+'-project-'+colorScheme+'.png')});
          }
          await page.emulateMedia({colorScheme:'light'});
        }
        await engineering.getByRole('button',{name:/展开.*(取证|验收)/}).click();
        if (restored) await engineering.getByText('本地测试已验收', { exact: true }).first().waitFor();
        if (await engineering.getByText('本地测试已验收', { exact: true }).count()) {
          await page.screenshot({ path: join(lab, profile + '-evidence.png') });
          await engineering.getByText('提炼经验', { exact: true }).first().click();
          await engineering.getByLabel('建议正文').fill('确认回执绑定对应的文件版本。');
          const title = '工程经验 ' + Date.now();
          await engineering.getByLabel('标题', { exact: true }).fill(title);
          await engineering.getByText('送审', { exact: true }).click();
          await engineering.getByLabel('建议正文').waitFor({ state: 'hidden' });
          const again = await show('review', '提炼经验');
          const linked = again.locator('article').filter({ hasText: title });
          await linked.getByText(/git-[a-f0-9]+ · [a-f0-9-]+/).waitFor();
          await page.screenshot({ path: join(lab, profile + '-linked.png') });
          for (const name of ['驳回', '确认 · 驳回']) await linked.getByRole('button', { name, exact: true }).click();
          await linked.getByText('已驳回', { exact: true }).waitFor();
          linkedReview = true;
          await show('engineering', '任务看板');
        }
        if (/^tgstage[67]$/.test(profile)) {
          const pane = engineering.locator('.tg-dsh-coop');
          const resources = engineering.locator('.tg-dsh-resources');
          const click = (root, name) => root.getByRole('button', {name, exact:true}).click();
          await click(resources,'采样宿主');
          await resources.getByText('宿主驻留内存',{exact:true}).waitFor();
          if (restored) {
            await click(resources,'分析本地引用');
            await resources.getByText('fixture.test.mjs → fixture.js',{exact:true}).waitFor();
            await resources.screenshot({path:join(lab,profile+'-resources.png')});
          }
          await click(resources,'收起');
          await click(pane,'展开协作中心');
          if (restored) {
            const pick = pane.getByLabel('协作模式',{exact:true});
            await pick.selectOption('orchestrate');
            await click(pane,'保存检查点');
            await click(pane,'确认 · 保存检查点');
            await pane.getByText(/已提交「保存检查点」/).waitFor();
            await click(pane,'收起协作中心');
            await click(pane,'展开协作中心');
            await pane.getByText('智能编排',{exact:true}).filter({visible:true}).first().waitFor();
            if (await pick.inputValue() !== 'orchestrate') throw Error('检查点未恢复');
            await pane.screenshot({path:join(lab,profile+'-coop.png')});
            await page.setViewportSize({width:840,height:810});
            await pane.screenshot({path:join(lab,profile+'-narrow.png')});
            await page.setViewportSize({width:1360,height:900});
          }
          await click(pane,'收起协作中心');
          console.log(JSON.stringify({ resourceUI:true, checkpointUI:restored }));
        }
        await engineering.getByRole('button',{name:/新建看板|编辑 Markdown/}).click();
        await engineering.getByLabel(/看板原文/).fill('- [ ] preview');
        await page.screenshot({ path: join(lab, profile + '-engineering.png') });
        await engineering.getByText('取消', { exact: true }).click();
      }
    } finally {
      if (errors.length) throw Error('宿主页面异常 ' + errors.join(', '));
      await page.screenshot({ timeout: 20000, path: join(lab, profile + '-panel.png') });
      console.log(JSON.stringify(dispatchTask ? { dispatchUI:{task:dispatchTask,errors} }
        : { browser: { errors, tabs: tabs.size, indexHit } }));
    }
    return linkedReview;
  } finally {
    await browser.close();
  }
}
