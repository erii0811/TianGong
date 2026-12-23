/** 远程宿主路径即使恰好存在于本机也不是本地授权。无法判定归属时停止本地文件操作。 */
export function remoteWorkspace(wd, entry) {
  if (!entry) return false;
  const session = entry.agent?.session ?? entry.session ?? entry;
  if (entry.host || session?.header?.host || session?.host) return true;
  try {
    return Boolean(session?.id && wd?.host?.(session));
  } catch {
    return true;
  }
}
