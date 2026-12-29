const probe=(id,title,file,from,to,reason,upstream)=>({
  id,title,file:'src/dsh/'+file+'.mjs',from,to,reason,upstream,test:'test/evo-H.test.mjs',match:'^'+id+' ',
});
export default [
  probe('H57','宿主在原始消息后追加运行快照时误丢请求','context/hooks',
    'const explicit=human?.id && human===lastRequest(decision.messages,true)',
    'const explicit=human?.id && human===decision.messages.at(-1)','missed snapshot comparison','src/modules/repo-watch/checker.mjs'),
  probe('H56','执行回执目录与工作区不一致仍获承认','context/hooks','cwd!=null && (typeof cwd','false && (typeof cwd',
    'wrong directory promoted','src/modules/quota-guard/live-verification-guard.mjs'),
  probe('H53','参考仓库比较遗漏排除条件','context/references','!matches(path,exclude) && ','',
    'wrong matched files','src/modules/repo-watch/checker.mjs'),
  probe('H54','技能体检遗漏失效链接','context/advice','if (broken) issues.push','if (false) issues.push',
    'lost missing local link','src/core/skill-static-audit.mjs'),
  probe('H55','缓存命中变化方向颠倒','usage/aggregator','rate-previous','previous-rate',
    'wrong hit rate delta','src/core/cache-monitor.mjs'),
  probe('H51','目录过滤漏过同名目录','usage/aggregator','!q.directoryId || directory.id === q.directoryId','true',
    'wrong scope total','src/ui/insights-overview.ts'),
  probe('H52','按会话计数的热图误用 Token','usage/aggregator','4 * day.sessionCount / maxSessions','4 * day.totalTokens / maxTokens',
    'wrong daily count level','src/ui/insights-overview.ts'),
  probe('P09','插件探针误接受宿主专属的更新命令','rpc/probe-rpc',"method === 'probe.ping'","method === 'probe.ping' || method === 'probe.update'",
    'accepted host-only operation','CHANGELOG.md'),
];
