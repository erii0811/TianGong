import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';

const moduleDir = dirname(fileURLToPath(import.meta.url));
export const officialRoot = basename(moduleDir) === 'lib'
  ? join(moduleDir,'..','src','dsh','skills','official') : join(moduleDir,'official');
const provider = 'tiangong-official';

// Only audited, text-only assets. Neither project settings nor skill frontmatter can grant permissions.
export const officialCatalog = Object.freeze([Object.freeze({
  id: 'test-craft', name: 'tg-test-craft', setting: 'testCraft', version: '1.1.0',
  origin: 'erii0811/TianGong@dsh', license: 'GPL-3.0-only',
  description: '为具体变更设计分层测试、反例和失败判据。只给建议，不执行测试。',
  sha256: '5b017aaedb1832a6901df8747e3dd14298de6f13fd2fa9b647540aaceb44a69f',
  maxBytes: 4096, tools: Object.freeze([]), risk: 'guidance',
}),Object.freeze({
  id:'kb-init', name:'tg-kb-init', setting:'kbInit', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'为当前项目建立知识地图，按需定位文档、项目记忆、源码调用和测试。',
  sha256:'211e2e3689d3e3c3a7f66028adc8e3d1e82da7c0d35f211dc7a658e37de6e7c0',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'kb-sync', name:'tg-kb-sync', setting:'kbSync', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'增量刷新当前项目的私有知识地图，检查分支、移动和未提交变化。',
  sha256:'d5bc91855d7d545c49aa6b0c9d1e52181430694c2631cd114f59f55b40a2948d',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'kb-audit', name:'tg-kb-audit', setting:'kbAudit', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'联合检查项目文档、记忆和技能，定位失效引用、重复项、冲突和待复核变化。',
  sha256:'80bd847adec4d129e12e8e94cefedf05d6cdc671af109633356a94d44460bb48',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'evolve', name:'tg-evolve', setting:'evolve', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'核对本项目的经验提炼、复发、待批纠正与空闲复审，说明证据缺口。',
  sha256:'2cbfcd16c9c9bf002418ec6c2aead56bd27b7ab642017928e8a595c5d56d33a0',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'skill-craft', name:'tg-skill-craft', setting:'skillCraft', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'检查重复工程流程的独立证据、留出回放、项目试用与失败回退。',
  sha256:'8897992b4abc95dc683ef618abe5f3d2dbbaa34ca986f4b82bfe28ac4f7d5602',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'repo-watch', name:'tg-repo-watch', setting:'repoWatch', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'查阅当前项目获准的仓库比较记录，区分离线结果、公开比较和不完整覆盖。',
  sha256:'2f66b98daac3237d578b5dc6e8864aa55b2cbd8c8045e84cdf95eee004b8a689',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'review', name:'tg-review', setting:'review', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'根据当前暂存差异安排独立盲审和增量复核，核对审查证据。',
  sha256:'306aa5d2511e827c7d6cfd762fc25de870956887b27993e31ba2dd33b80d955a',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'ui-craft', name:'tg-ui-craft', setting:'uiCraft', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'设计并核对真实界面、键盘操作、可访问性和窄屏验证。',
  sha256:'924f667522171bfa1c71392dd7dfac84beb07be2cbda79bdc5e4171da7b31a0a',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'pause', name:'tg-pause', setting:'pause', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'检查主会话、在途写入、独占资源与预算，引导用户安全暂停工程。',
  sha256:'d0cda3042e3be3d4402214011de7f3a58fc22e12011093511bf652cebec3bdfd',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'resume', name:'tg-resume', setting:'resume', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'核对原负责人、代次、断点漂移和后台作业，引导用户恢复工程。',
  sha256:'b25c84d5ae8612c8ef1bc1a32a05798cfcd7e21588d8dde85dcd6634664ecc69',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
}),Object.freeze({
  id:'handoff', name:'tg-handoff', setting:'handoff', version:'1.0.0',
  origin:'erii0811/TianGong@dsh', license:'GPL-3.0-only',
  description:'检查接力条件，核对新负责人接管、旧负责人失效与未决操作。',
  sha256:'afe97407ac49a472959f30830eece458714e314dbd36c81a9e367e5d5c02d2a6',
  maxBytes:4096, tools:Object.freeze([]), risk:'guidance',
})]);

function summary(item) {
  return { name:item.name, description:item.description, source:'tiangong-dsh', provider,
    invocation:{userInvocable:true,modelInvocable:true} };
}

// Bounded synchronous read, no file handles across awaits. Input paths come from the catalog only.
export function readOfficial(item, base = officialRoot) {
  if (!officialCatalog.includes(item) || item.tools.length || item.risk !== 'guidance') return;
  const dir = join(base,item.id), path = join(dir,'SKILL.md');
  const regularDir = p => lstatSync(p).isDirectory() && realpathSync.native(p) === p;
  if (!regularDir(base) || !regularDir(dir)) return;
  const before = lstatSync(path);
  if (!before.isFile() || before.size > item.maxBytes || realpathSync.native(path) !== path) return;
  const fd = openSync(path,'r');
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.dev !== before.dev || file.ino !== before.ino || file.size !== before.size) return;
    const bytes = Buffer.alloc(file.size);
    if (readSync(fd,bytes,0,bytes.length,0) !== bytes.length ||
      createHash('sha256').update(bytes).digest('hex') !== item.sha256) return;
    const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    const prefix = '---\nname: '+item.name+'\ndescription: '+item.description+'\n---\n';
    if (!text.startsWith(prefix) || stripControlAndBidi(text) !== text || findCredentialsWithBidiCuts(text).length ||
      redactSensitiveText(text) !== text) return;
    return text.slice(prefix.length).trim() || undefined;
  } finally { closeSync(fd); }
}

export function installOfficialSkills(ctx, store) {
  const skills = ctx.get?.('skills') ?? ctx.skills;
  if (typeof skills?.registerProvider !== 'function') return () => {};
  let disposed = false, control, revision = 0, previous;
  const available = (item, options) => !disposed && !control.signal.aborted && !options?.signal?.aborted &&
    options?.host === undefined && typeof options?.cwd === 'string' && isAbsolute(options.cwd) &&
    !/^[\\/]{2}|\0/.test(options.cwd) &&
    store.getSettingsSnapshot().officialSkills?.[item.setting] === true;
  const unregister = skills.registerProvider(lifecycle => {
    control = lifecycle;
    return {
      name:provider,
      async list(options) {
        try {
          await store.ready();
          previous = store.getSettingsSnapshot().officialSkills;
          return officialCatalog.filter(item=>available(item,options)).map(item=>({
            ...summary(item), rank:600, locator:{item,revision},
          }));
        } catch { return { candidates:[], complete:false }; }
      },
      async get(candidate,options) {
        try {
          const item = candidate?.locator?.item;
          if (!officialCatalog.includes(item) || candidate.provider !== provider || candidate.name !== item.name ||
            candidate.locator.revision !== revision || !available(item,options)) return;
          const content = readOfficial(item);
          if (!content || !available(item,options)) return;
          const { origin, version, sha256, license, tools, risk } = item;
          return { ...summary(item), content, metadata:{origin,version,sha256,license,tools,risk} };
        } catch { return undefined; }
      },
    };
  });
  let unsubscribe;
  try {
    unsubscribe = store.onSettingsChange(settings => {
      if (disposed || control.signal.aborted) return;
      if (officialCatalog.some(item=>previous?.[item.setting] !== settings.officialSkills?.[item.setting])) {
        previous = settings.officialSkills;
        revision++;
        control.invalidate();
      }
    });
  } catch (error) { unregister(); throw error; }
  return () => {
    if (disposed) return;
    disposed = true;
    try { unsubscribe(); } finally { unregister(); }
  };
}
