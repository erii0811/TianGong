/**
 * 天工（TianGong）「天工演进」专用工作区（方案 §7.5 的 W1 部分）
 * - 首次提炼前用 Language Server 本地接口 LanguageServerService/CreateProject 创建 AG 项目「天工演进」，工作区目录指向天工目录；
 *   项目编号由天工生成并先写入 config.json（evolve.projectId），创建前用 ReadProjects 按编号查重，已存在就复用
 * - ReadProjects 读失败不等于不存在：HTTP 失败、返回 200 但 failedIds / errorMessages 带该编号或有部分失败时都不创建、本次不拉起
 * - config.json 读不出（损坏）或编号格式不对时按读取失败处理：本次不拉起、不生成新编号、不新建项目，提示手工处理
 * - 提炼协议写在 <天工目录>/.agents/rules/tiangong-evolve.md（该项目的工作区规则，只对项目内会话常驻），启动提示只保留本轮参数
 * - 采集器按项目编号排除提炼会话（readEvolveProjectId）
 * - 天工从不删除该项目：DeleteProject 会连带删除项目下全部会话，只在用户明确操作时由用户自己删除
 * - 零第三方依赖、全链路 Fail-Open：任何失败返回结构化结果，由调用方决定是否回退
 */

import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import {
  EVOLVE_PROJECT_NAME,
  EVOLVE_RULES_FILENAME,
  EVOLVE_RUNS_DIRNAME
} from './evolution-contract.mjs';
import {
  assertManagedFile,
  ensureTiangongHome,
  readTiangongConfig,
  resolveTiangongHomeForData,
  updateTiangongConfig,
  unsafeMemoryPath
} from './tiangong-home.mjs';

const RULES_HEADER = '# 天工演进工作区规则（由天工生成，修改会在下次提炼前被覆盖）';
const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';
const DEFAULT_LS_TIMEOUT_MS = 8000;

function homeOf({ dataDir, tiangongHome } = {}) {
  return tiangongHome ? resolve(tiangongHome) : resolveTiangongHomeForData(dataDir);
}

const EVOLVE_PROJECT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * 读取 config.json 记录的「天工演进」项目编号：
 * - { ok: true, projectId }：projectId 为空串表示还没创建过
 * - { ok: false, code, message }：config.json 读不出（CONFIG_UNREADABLE），或记着编号但格式不对（EVOLVE_PROJECT_ID_INVALID）。
 *   这时编号「读不到」而不是「没有」：调用方不得生成新编号、不得新建项目，也不得据此判定会话不属于「天工演进」
 */
export function readEvolveProjectId(opts = {}) {
  let read;
  try {
    read = readTiangongConfig(homeOf(opts));
  } catch (err) {
    return { ok: false, projectId: '', code: 'CONFIG_UNREADABLE', message: `读取天工配置文件失败：${String(err?.message || err)}`, backupPath: '' };
  }
  if (!read.ok) return { ok: false, projectId: '', code: read.code, message: read.message, backupPath: read.backupPath || '' };
  const raw = read.config?.evolve?.projectId;
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return { ok: true, projectId: '' };
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!EVOLVE_PROJECT_ID_RE.test(id)) {
    return {
      ok: false,
      projectId: '',
      code: 'EVOLVE_PROJECT_ID_INVALID',
      message: `天工配置文件 config.json 里的「天工演进」项目编号 evolve.projectId 格式不对（应为 8–64 位字母、数字、连字符或下划线），天工不会改写它：${read.path}`
    };
  }
  return { ok: true, projectId: id };
}

/**
 * 天工目录下的工作区规则文件与本轮证据根目录
 */
export function getEvolveRulesPath(opts = {}) {
  return join(homeOf(opts), '.agents', 'rules', EVOLVE_RULES_FILENAME);
}

export function getEvolveRunsRoot(opts = {}) {
  return join(homeOf(opts), EVOLVE_RUNS_DIRNAME);
}

/**
 * 本机绝对路径转 AG 项目配置里的 folderUri（与 AG 自己写出的格式一致：盘符小写、冒号编码为 %3A）
 */
export function toAgFolderUri(absPath) {
  // 先识别输入路径的语法，避免宿主的当前目录或盘符污染另一平台的绝对路径。
  const value = String(absPath || '');
  let norm;
  if (/^[A-Za-z]:[\\/]/.test(value)) norm = win32.resolve(value).replace(/\\/g, '/');
  else if (value.startsWith('/') && !value.startsWith('//')) norm = posix.resolve(value);
  else norm = resolve(value).replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\/?(.*)$/.exec(norm);
  if (drive) {
    const rest = drive[2] ? drive[2].split('/').map((seg) => encodeURIComponent(seg)).join('/') : '';
    return `file:///${drive[1].toLowerCase()}%3A/${rest}`;
  }
  return `file://${norm.split('/').map((seg) => encodeURIComponent(seg)).join('/')}`;
}

/**
 * 调用本机 Language Server（LanguageServerService/<method>，JSON + Connect 协议，凭据只取调用方传入的值）
 */
export async function callLanguageServer(origin, csrfToken, method, body, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_LS_TIMEOUT_MS
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  try {
    const res = await fetchImpl(`${origin}${LS_SERVICE_PREFIX}/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrfToken
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    return { ok: Boolean(res.ok), status: Number(res.status || 0), json, text: json ? '' : redactCredentialText(String(text || '')).slice(0, 300) };
  } catch (err) {
    return { ok: false, status: 0, json: null, text: err?.name === 'AbortError' ? 'timeout' : redactCredentialText(String(err?.message || 'fetch_error')).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 「天工演进」工作区规则正文（提炼协议；启动提示只保留本轮参数）
 */
export function buildEvolveRulesText({ skillPath = '' } = {}) {
  if (unsafeMemoryPath(skillPath)) return '';
  const skill = String(skillPath || '').replace(/\\/g, '/');
  return [
    RULES_HEADER,
    '',
    '本工作区只用于天工的语义提炼与记忆复审会话。',
    '',
    '## 提炼协议',
    '',
    `- 完整流程按 /evolve 协议执行${skill ? `：${skill}（首步 read_file；经接口创建的会话不会自动展开斜杠技能）` : ''}。`,
    '- 本轮证据已由天工预先导出到启动提示给出的「本轮目录」：scan.json 是主题聚类、已覆盖清单与 review.command，evidence.json 是各主题的取证明细。第 1 步与子代理取证都改为读取这两个文件，不要再运行 scan / evidence 命令，也不要读取其他工作区的会话日志或源码。',
    '- 按主题分组派 1 至 3 个只读子代理并行核实（TypeName 为 research、Model 为 flash），子代理只读取本轮目录里的文件、只返回 JSON 文本、不写任何文件。',
    '- 每个主题都要给出处置结论：采纳为提案、并入其他提案，或剔除并写明理由；所有达标主题全部提炼，不设条数上限，也不硬凑。',
    '- 剔除一次性网络抖动、环境故障、开发迭代中的正常测试失败与低置信猜测；与已覆盖清单重复的主题不再提炼。',
    '- 汇总的提案以 UTF-8 无 BOM 写入本轮目录下的 proposals.json，再执行启动提示里的导入命令；最后原样执行 scan.json 里的 review.command。',
    '- 严禁修改任何源码、规则、技能或仓库文件；只通过导入命令写入天工收件箱。',
    '- 完成后列出新增提案的标题与类型，并附主题处置统计（采纳、并入、剔除的数量），无需等待人工确认。',
    ''
  ].join('\n');
}

/**
 * 写入（或刷新）「天工演进」工作区规则文件：内容不变时不写盘，避免无谓的规则变更
 */
export function writeEvolveRules({ dataDir, tiangongHome, skillPath = '' } = {}) {
  try {
    const filePath = getEvolveRulesPath({ dataDir, tiangongHome });
    const text = buildEvolveRulesText({ skillPath });
    if (!text || unsafeMemoryPath(filePath)) return { ok: false, path: '', changed: false, error: '提炼路径含疑似凭据' };
    const home = homeOf({ dataDir, tiangongHome });
    const lock = filePath + '.lock';
    // 建锁也会创建父目录。进入锁、读取和改名前都须确认没有改成链接。
    assertManagedFile(home, filePath);
    assertManagedFile(home, lock);
    return withFileLockSync(lock, () => {
      const read = () => {
        assertManagedFile(home, filePath);
        const st = lstatSync(filePath, { throwIfNoEntry: false });
        if (!st) return null;
        if (st.size > 1024 * 1024) throw new Error('规则文件过大');
        const buf = readFileSyncWithRetry(filePath, { encoding: null });
        if (buf?.length !== st.size) throw new Error('规则文件读取不完整');
        return buf;
      };
      const original = read();
      if (original) {
        const current = new TextDecoder('utf-8', { fatal: true }).decode(original);
        if (current === text) return { ok: true, path: filePath, changed: false };
        if (current.split(/\r?\n/, 1)[0] !== RULES_HEADER) {
          return { ok: false, path: '', changed: false, error: '同名规则文件不由天工管理，已保留原件' };
        }
      }
      atomicWriteFileSync(filePath, text, { beforeReplace() {
        const latest = read();
        if (original ? !latest?.equals(original) : latest) throw new Error('规则文件发生变化');
      } });
      return { ok: true, path: filePath, changed: true };
    });
  } catch {
    return { ok: false, path: '', changed: false, error: '无法安全读写提炼规则，请检查目录链接、文件编码和并发修改' };
  }
}

function buildProjectBody(id, home) {
  return {
    project: {
      id,
      name: EVOLVE_PROJECT_NAME,
      projectResources: { resources: [{ folderUri: toAgFolderUri(home) }] },
      permissionGrants: { v2Migrated: true },
      settings: {},
      isWorkspaceOnly: false
    }
  };
}

/**
 * 解读 ReadProjects 的结果（响应定义见 W0：projects、notFoundIds、failedIds、errorMessages）：
 * - found：projects 里有该编号，且没有同号读取失败
 * - missing：HTTP 成功、JSON 能解析、没有任何部分失败字段，且该编号不在 projects 里（notFoundIds 含它或干脆没提）
 * - failed：HTTP 失败、响应不是 JSON 对象、failedIds 含该编号或 errorMessages 带该编号的错误、projects 不是数组；
 *   以及 failedIds / errorMessages 非空而又没有说明该编号的情况（部分失败时分不清是不是这个编号读失败）。读失败不等于不存在
 * 返回 { state, reason }
 */
export function interpretReadProjects(res, id) {
  if (!res?.ok) return { state: 'failed', reason: res?.status ? `HTTP ${res.status}` : String(res?.text || '请求失败') };
  const json = res.json;
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { state: 'failed', reason: '响应不是 JSON 对象' };
  if (json.projects !== undefined && !Array.isArray(json.projects)) return { state: 'failed', reason: 'projects 字段格式不对' };
  const projects = Array.isArray(json.projects) ? json.projects : [];
  const failedIds = json.failedIds === undefined ? [] : json.failedIds;
  if (!Array.isArray(failedIds) || failedIds.some((x) => typeof x !== 'string' || !x.trim())) {
    return { state: 'failed', reason: 'failedIds 字段格式不对' };
  }
  const errorMessages = readProjectsErrorMessages(json.errorMessages);
  if (!errorMessages || errorMessages.some((e) => typeof e.key !== 'string' || !e.key.trim())) {
    return { state: 'failed', reason: 'errorMessages 字段格式不对' };
  }
  const ownError = errorMessages.find((e) => e.key === id);
  if (failedIds.includes(id) || ownError) {
    const detail = ownError?.value ? `：${redactCredentialText(String(ownError.value)).slice(0, 120)}` : '';
    return { state: 'failed', reason: `ReadProjects 对该编号读取失败${detail}` };
  }
  // 同一编号的失败优先于命中。其他编号的部分失败不妨碍复用已读到的项目。
  if (projects.some((p) => String(p?.id || '') === id)) return { state: 'found', reason: '' };
  if (failedIds.length > 0 || errorMessages.length > 0) return { state: 'failed', reason: 'ReadProjects 返回部分失败，无法确认该编号是否存在' };
  return { state: 'missing', reason: '' };
}

/**
 * errorMessages 是 protobuf map：JSON 里通常是对象（键为编号），也兼容 [{ key, value }] 数组形态
 */
function readProjectsErrorMessages(raw) {
  if (Array.isArray(raw)) {
    return raw.map((e) => ({ key: e?.key, value: e?.value }));
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([key, value]) => ({ key: String(key), value }));
  }
  return raw === undefined ? [] : null;
}

let ensuringProject = null;

/**
 * 确保「天工演进」项目存在：按 config.json 的编号 ReadProjects 查重，存在就复用；不存在就用该编号 CreateProject；
 * 没有编号时先生成并写入 config.json 再创建（重试时沿用同一编号，避免重复创建）。同一进程内并发调用合并为一次。
 * config.json 读不出或编号格式不对时不生成新编号、不新建项目，返回错误由调用方提示手工处理
 * 返回 { ok, projectId, created, reused, code?, message? }
 */
export function ensureEvolveProject(opts = {}) {
  if (ensuringProject) return ensuringProject;
  ensuringProject = ensureEvolveProjectOnce(opts).finally(() => {
    ensuringProject = null;
  });
  return ensuringProject;
}

async function ensureEvolveProjectOnce({
  dataDir,
  tiangongHome,
  origin,
  csrfToken,
  fetchImpl = globalThis.fetch,
  skillPath = '',
  now = Date.now()
} = {}) {
  const home = homeOf({ dataDir, tiangongHome });
  if ([home, skillPath].some(unsafeMemoryPath)) return { ok: false, projectId: '', code: 'SECRET_DETECTED', message: '提炼路径含疑似凭据' };
  const ensured = ensureTiangongHome(home, { now });
  if (!ensured.ok) return { ok: false, projectId: '', code: 'HOME_UNAVAILABLE', message: ensured.error || '天工目录不可用' };
  // 编号读不到（配置损坏）时按读取失败处理：先于一切写入与请求返回，不生成新编号、不建第二个「天工演进」项目
  const idState = readEvolveProjectId({ tiangongHome: home });
  if (!idState.ok) {
    return { ok: false, projectId: '', code: idState.code, message: `${idState.message}；本次不拉起提炼会话，修正 config.json 后再试` };
  }
  const rules = writeEvolveRules({ tiangongHome: home, skillPath });
  if (!rules.ok) return { ok: false, projectId: '', code: 'RULES_WRITE_FAILED', message: rules.error || '写入工作区规则失败' };
  if (!origin || !csrfToken || typeof fetchImpl !== 'function') {
    return { ok: false, projectId: '', code: 'LS_UNAVAILABLE', message: '缺少本机 Language Server 地址或凭据' };
  }

  let projectId = idState.projectId;
  if (projectId) {
    const read = await callLanguageServer(origin, csrfToken, 'ReadProjects', { ids: [projectId] }, { fetchImpl });
    const verdict = interpretReadProjects(read, projectId);
    // 读失败（含 200 但 failedIds / errorMessages 带该编号或部分失败）不等于不存在：不盲目创建，本次不拉起
    if (verdict.state === 'failed') {
      return { ok: false, projectId, code: 'READ_PROJECTS_FAILED', message: `ReadProjects 失败（${verdict.reason}）` };
    }
    if (verdict.state === 'found') return { ok: true, projectId, created: false, reused: true };
  } else {
    // 先写编号再建项目；写入在配置锁内复核：别的进程刚写下的编号直接沿用，读不出或写不进时不建项目
    let chosen = randomUUID();
    let conflict = null;
    const written = updateTiangongConfig((current) => {
      const existing = current?.evolve?.projectId;
      if (typeof existing === 'string' && EVOLVE_PROJECT_ID_RE.test(existing.trim())) {
        chosen = existing.trim();
        return null;
      }
      if (existing !== undefined && existing !== null && !(typeof existing === 'string' && !existing.trim())) {
        conflict = { code: 'EVOLVE_PROJECT_ID_INVALID', message: '天工配置文件 config.json 里的「天工演进」项目编号 evolve.projectId 格式不对，天工不会改写它' };
        return null;
      }
      return { evolve: { projectId: chosen, projectName: EVOLVE_PROJECT_NAME, createdAt: Math.trunc(Number(now) || Date.now()) } };
    }, home);
    if (!written.ok) {
      return { ok: false, projectId: '', code: written.code, message: `${written.message}；本次不拉起提炼会话，修正 config.json 后再试` };
    }
    if (conflict) return { ok: false, projectId: '', code: conflict.code, message: `${conflict.message}；本次不拉起提炼会话，修正 config.json 后再试` };
    projectId = chosen;
  }

  const created = await callLanguageServer(origin, csrfToken, 'CreateProject', buildProjectBody(projectId, home), { fetchImpl });
  if (!created.ok) {
    return { ok: false, projectId, code: 'CREATE_PROJECT_FAILED', message: `CreateProject 失败（${created.status ? `HTTP ${created.status}` : created.text}）` };
  }
  // 复核：建完再读一次。明确查不到（CreateProject 返回成功却没有建出来）时不拉起，避免提炼会话落在项目之外；
  // 复核本身读失败（含部分失败）时分不清，按已创建继续、只标记未复核
  const verify = await callLanguageServer(origin, csrfToken, 'ReadProjects', { ids: [projectId] }, { fetchImpl });
  const verdict = interpretReadProjects(verify, projectId);
  if (verdict.state === 'missing') {
    return { ok: false, projectId, code: 'CREATE_PROJECT_UNVERIFIED', message: 'CreateProject 返回成功，但随后 ReadProjects 查不到该项目' };
  }
  return { ok: true, projectId, created: true, reused: false, verified: verdict.state === 'found' };
}

/**
 * 「天工演进」提炼会话的启动提示：只保留本轮参数（协议在工作区规则里）
 */
export function buildEvolveRoundPrompt({
  workspaceRoot,
  runDir,
  cliPath,
  dataDir = '',
  sinceDays = 7,
  rulesPath = ''
} = {}) {
  if ([workspaceRoot, runDir, cliPath, dataDir, rulesPath].some(unsafeMemoryPath)) return '';
  const ws = String(workspaceRoot || '').replace(/\\/g, '/');
  const run = String(runDir || '').replace(/\\/g, '/');
  const cli = String(cliPath || '').replace(/\\/g, '/');
  const dataArg = dataDir ? ` --data-dir "${String(dataDir).replace(/\\/g, '/')}"` : '';
  const lines = [
    '执行一轮天工语义提炼（/evolve），协议见本工作区规则 tiangong-evolve.md。',
    '',
    '【本轮参数】',
    `- 目标工作区：${ws}`,
    `- 时间窗口：近 ${Math.max(1, Math.trunc(Number(sinceDays) || 7))} 天`,
    `- 本轮目录：${run}（scan.json、evidence.json；提案写入 proposals.json）`,
    `- 导入命令：node "${cli}" import-proposals --workspace "${ws}" --file "${run}/proposals.json"${dataArg} --json`,
    '- 审阅标记：原样执行 scan.json 里 review.command 的完整命令'
  ];
  if (rulesPath) lines.push(`- 若看不到工作区规则，先 read_file：${String(rulesPath).replace(/\\/g, '/')}`);
  return lines.join('\n');
}
