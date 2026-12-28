// 这些固定说明可以进入审计。不得把命令、回显或工具提供的错误文本当成说明。
export const failures = Object.freeze({
  execution: '工具未成功完成',
  interrupted: '执行被中断或超时',
  sandbox: '沙箱拒绝或执行器失败',
  foreground: '缺少完整的前台执行结果',
  output: '输出缺失、截断或超出上限',
  http: '入口返回 HTTP 错误',
  test: '输出包含失败、跳过或未执行的检查',
  summary: '缺少有效的浏览器测试通过摘要',
  replaced: '工具结果被拦截或替换',
  pending: '尚未取得本次验证的最终结果',
});

export function toolFailure(exec, result) {
  if (exec?.signal?.aborted) return failures.interrupted;
  if (result?.isError !== false) return failures.execution;
  for (const part of [result, result.value]) {
    if (!part || typeof part !== 'object') continue;
    if (part.aborted || part.cancelled || part.canceled || part.timedOut || part.stopped || part.signal != null) {
      return failures.interrupted;
    }
    if (part.sandbox?.denied || part.sandbox?.runnerFailed) return failures.sandbox;
    if (part.isError || part.error || part.failed || part.ok === false || part.success === false
      || part.kind === 'background' || (part.exitCode != null && part.exitCode !== 0)
      || (part.status != null && !/^(?:ok|success|succeeded|completed)$/i.test(part.status))) return failures.execution;
  }
  return '';
}
