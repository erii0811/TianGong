import { assertSafeMemoryPath } from '../memory/paths.mjs';
import { text, key, fileName, list, testCommand } from './evidence.mjs';
import { reject } from './ledger.mjs';

// 仅用来校验旧记录和服务端生成的证据范围。客户端不能提交任务结构。
export function validateScopes(root, payload) {
  const title = text(payload.title, 160);
  if (!Array.isArray(payload.tasks) || payload.tasks.length > 64) reject();
  let totalFiles = 0;
  const tasks = payload.tasks.map((item) => {
    const id = key(item?.id);
    const files = list(item.files, fileName);
    const resources = list(item.resources ?? [], value => {
      const name = text(value,96).toLowerCase();
      if (!/^[\w.-]+:[\w./-]+$/.test(name) || name.includes('..')) reject();
      return name;
    });
    const command = testCommand(text(item.command ?? 'npm test', 256));
    totalFiles += files.length;
    if (!files.length || !command || totalFiles > 128) reject();
    for (const path of files) assertSafeMemoryPath(root, path);
    return { id, title: text(item.title, 160), acceptance: text(item.acceptance, 512),
      dependsOn: list(item.dependsOn ?? [], key), command, files,
      ...(resources.length ? {resources}:{}), ...(item.liveRequired === true ? {liveRequired:true}:{}) };
  });
  const byId = new Map(tasks.map((item) => [item.id, item]));
  if (byId.size !== tasks.length) reject();
  const done = new Set();
  const stack = new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (stack.has(id) || !byId.has(id)) reject('invalid-dependency');
    stack.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    stack.delete(id);
    done.add(id);
  }
  for (const task of tasks) visit(task.id);
  return { title, tasks };
}
