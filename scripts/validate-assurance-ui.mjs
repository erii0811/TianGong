// Test-only browser driver. Dependencies live outside the plugin, in an isolated lab.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function verifyAssuranceUI(url,lab,build) {
  assert.equal(url.hostname,'127.0.0.1');
  const require=createRequire(join(process.env.TG_UI_DEPS??join(lab,'browser'),'local.cjs'));
  const {chromium}=require('playwright-core');
  const browser=await chromium.launch({channel:'msedge',headless:true});
  const report={build,browser:browser.version(),errors:0,keyboard:[],screens:[]};
  try {
    const page=await browser.newPage({locale:'zh-CN',viewport:{width:1360,height:900},serviceWorkers:'block',reducedMotion:'reduce'});
    page.setDefaultTimeout(12000);
    page.on('pageerror',()=>report.errors++);
    page.on('console',m=>{if(m.type()==='error')report.errors++;});
    await page.route('**/*',r=>new URL(r.request().url()).origin===url.origin?r.continue():r.abort());
    await page.goto(url.href,{waitUntil:'domcontentloaded'});
    await page.addLocatorHandler(page.getByText('预览版说明',{exact:true}),()=>page.getByText('继续',{exact:true}).click());
    await page.addLocatorHandler(page.getByText('开始使用',{exact:true}),()=>page.keyboard.press('Escape'));
    await page.getByText(/天工|TianGong/i).first().click();
    const plugin=page.locator('.tg-dsh-pluginPage');
    await plugin.locator('.tg-dsh-usageMetaChip').first().waitFor();
    await page.addScriptTag({path:require.resolve('axe-core/axe.min.js')});
    const tab=id=>plugin.locator('#tg-dsh-tab-'+id);
    await tab('usage').focus();
    for(const [key,id] of [['ArrowRight','memory'],['End','guards'],['ArrowRight','usage'],
      ['ArrowLeft','guards'],['Home','usage']]) {
      await page.keyboard.press(key);
      const focused=await tab(id).evaluate(el=>el===document.activeElement && el.matches(':focus-visible') &&
        parseFloat(getComputedStyle(el).outlineWidth)>0);
      report.keyboard.push(focused && await tab(id).getAttribute('aria-selected')==='true');
    }
    for (const [width,id] of [[1360,'review'],[1360,'engineering'],[760,'review'],[760,'engineering'],[410,'review'],[410,'engineering']]) {
      await page.setViewportSize({width,height:900});
      await tab(id).click();
      const panel=plugin.locator('#tg-dsh-tabpanel-'+id);
      await panel.waitFor();
      await panel.locator('button:enabled').first().waitFor();
      await panel.getByText(id==='review'?'项目技能库':'展开验收',{exact:true}).first().waitFor();
      if (id==='engineering' && width===1360) await panel.getByRole('button',{name:'展开验收'}).click();
      if (id==='engineering' && process.argv.includes('--control-ui')) {
        const button=name=>panel.getByRole('button',{name,exact:true});
        await button('官方技能库').click();
        await button('停用 /tg-pause').waitFor();
        const entries=await panel.locator('article').filter({hasText:'SHA-256'}).count();
        assert.equal(entries,12);
        const result={width,entries};
        (report.management??=[]).push(result);
        if (width===1360) {
          for (const label of ['停用 /tg-pause','启用 /tg-pause']) {
            await button(label).focus();
            await page.keyboard.press('Enter');
            await button('确认 · '+label).click();
          }
          await button('停用 /tg-pause').waitFor();
          result.restored=true;
          await button('项目技能库').click();
          await panel.getByRole('heading',{name:'项目技能库',exact:true}).waitFor();
          await button('知识联合体检').click();
          await panel.getByText(/项目文档 .+ · 源码/).waitFor();
          result.audit=true;
          await button('展开协作').click();
          await panel.getByText(/负责人 .+ · 在途/).waitFor();
          result.control=true;
        }
      }
      await page.evaluate(()=>document.fonts.ready);
      const metrics=await plugin.evaluate(async el=>{
        const {violations,passes,incomplete}=await window.axe.run(el,{runOnly:{type:'tag',
          values:['wcag2a','wcag2aa','wcag21a','wcag21aa']},resultTypes:['violations','passes','incomplete']});
        const active=el.querySelector('.tg-dsh-tabs [aria-selected="true"]');
        const panel=el.querySelector('[role="tabpanel"]');
        // axe sometimes cannot reconstruct the background under the host overlay.
        // Supplement it with computed text against the actual ancestor fills for each tab.
        const canvas=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
        function rgba(css) {
          canvas.clearRect(0,0,1,1);
          canvas.fillStyle=css;
          canvas.fillRect(0,0,1,1);
          return Array.from(canvas.getImageData(0,0,1,1).data,b=>b/255);
        }
        const blend=(a,b)=>a.slice(0,3).map((v,i)=>v*a[3]+b[i]*(1-a[3]));
        const luminance=rgb=>rgb.reduce((n,c,i)=>n+[0.2126,0.7152,0.0722][i]*
          (c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4),0);
        const contrast=[...el.querySelectorAll('.tg-dsh-tabs [role="tab"]')].map(button=>{
          const layers=[];
          for(let n=button;n;n=n.parentElement) {
            const style=getComputedStyle(n);
            if (style.backgroundImage!=='none' || style.opacity!=='1') return 0;
            const fill=rgba(style.backgroundColor);
            layers.push(fill);
            if (fill[3]===1) break;
          }
          if (layers.at(-1)[3]!==1) return 0;
          const bg=layers.reduceRight((base,fill)=>blend(fill,base),[0,0,0]);
          const a=luminance(bg), b=luminance(blend(rgba(getComputedStyle(button).color),bg));
          return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
        });
        return {violations:violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length})),rules:passes.length,
          tabContrast:Math.floor(Math.min(...contrast)*100)/100,
          incomplete:incomplete.map(v=>v.id),overflow:Math.max(0,el.scrollWidth-el.clientWidth,panel.scrollWidth-panel.clientWidth),
          linked:active.getAttribute('aria-controls')===panel.id && panel.getAttribute('aria-labelledby')===active.id &&
            !!active.textContent.trim() && el.querySelectorAll('.tg-dsh-tabs [tabindex="0"]').length===1};
      });
      const box=await plugin.boundingBox();
      assert.ok(box && box.width>300 && box.height>300);
      const image=await page.screenshot({clip:box,path:join(lab,id+'-'+width+'.png'),maskColor:'gray',timeout:30000,
        animations:'disabled',caret:'initial',
        mask:[plugin.locator('.tg-dsh-workspacePicker select'),plugin.getByText(lab)]});
      report.screens.push({width,id,...metrics,sha256:sha(image)});
      if (width===410 && id==='engineering' && report.management) {
        await panel.getByRole('button',{name:'前往记忆审批',exact:true}).click();
        await plugin.locator('#tg-dsh-tabpanel-review').getByText('项目技能库',{exact:true}).first().waitFor();
        report.proposalLink=await tab('review').getAttribute('aria-selected')==='true';
        assert.ok(report.proposalLink);
      }
    }
    assert.ok(report.keyboard.every(Boolean) && !report.errors && report.screens.every(s=>
      s.rules>0 && !s.violations.length && s.linked && s.overflow<=1 && s.tabContrast>=4.5));
    report.passed=true;
  } catch (error) {
    report.error=error.name;
    throw error;
  } finally {
    await browser.close();
    writeFileSync(join(lab,'ui-results.json'),JSON.stringify(report,null,2),{flag:'wx'});
    console.log(JSON.stringify({ui:report}));
  }
}
