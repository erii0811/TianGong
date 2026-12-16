/**
 * 天工 DSH P4 工作区开发服务器只读自动探测模块
 * - 纯只读探测（零写盘、零锁文件、不触碰用户或项目配置目录）
 * - 自动识别 package.json（dev/start/serve/preview + pnpm/yarn/bun/npm + Vite/Next/Astro/Nuxt/Node 端口提示）
 *   以及 Python 项目（manage.py / pyproject.toml）
 * - 所有候选均经过凭据过滤与文本脱敏，绝不覆写用户已有配置
 */

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readFileSyncWithRetry } from '../../upstream/atomic-fs.mjs';
import { BIDI_CONTROL_RE } from '../../upstream/privacy-redact.mjs';
import { decodeUtf8Text } from '../../upstream/text-file-encoding.mjs';
import { unsafeMemoryPath } from '../../upstream/tiangong-home.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
} from '../../upstream/workspace-key.mjs';
import {
  findCredentialsWithBidiCuts,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import { isValidPort } from './ports.mjs';

const MAX_PROBE_FILE_BYTES = 256 * 1024;
const TARGET_NODE_SCRIPTS = Object.freeze(['dev', 'start', 'serve', 'preview']);

function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 回退标准 realpathSync
    }
  }
  return realpathSync(targetPath);
}

function isRealPathInside(rootReal, targetReal, { allowEqual = false } = {}) {
  const normRoot = process.platform === 'win32' ? resolve(rootReal).toLowerCase() : resolve(rootReal);
  const normTarget = process.platform === 'win32' ? resolve(targetReal).toLowerCase() : resolve(targetReal);
  const rel = relative(normRoot, normTarget);
  if (!rel) return allowEqual;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasBidiChars(value) {
  if (typeof value !== 'string') return false;
  BIDI_CONTROL_RE.lastIndex = 0;
  const hit = BIDI_CONTROL_RE.test(value);
  BIDI_CONTROL_RE.lastIndex = 0;
  return hit;
}

function isSafeWorkspaceFile(rootAbs, realRoot, relName) {
  const fullPath = join(rootAbs, relName);
  let st;
  try {
    st = lstatSync(fullPath, { throwIfNoEntry: false });
  } catch {
    return '';
  }
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) return '';
  if (st.size > MAX_PROBE_FILE_BYTES) return '';
  try {
    const realFile = safeRealpath(fullPath);
    if (!isRealPathInside(realRoot, realFile, { allowEqual: false })) return '';
  } catch {
    return '';
  }
  return fullPath;
}

function readSafeUtf8File(rootAbs, realRoot, relName) {
  const fullPath = isSafeWorkspaceFile(rootAbs, realRoot, relName);
  if (!fullPath) return null;
  let buf;
  try {
    buf = readFileSyncWithRetry(fullPath, { encoding: null, maxRetries: 1 });
  } catch {
    return null;
  }
  if (!buf) return null;
  return decodeUtf8Text(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
}

function detectNodePackageManager(rootAbs, realRoot, pkg) {
  const pmField = typeof pkg?.packageManager === 'string' ? pkg.packageManager.trim().toLowerCase() : '';
  if (pmField.startsWith('pnpm@') || pmField === 'pnpm') return 'pnpm';
  if (pmField.startsWith('yarn@') || pmField === 'yarn') return 'yarn';
  if (pmField.startsWith('bun@') || pmField === 'bun') return 'bun';
  if (pmField.startsWith('npm@') || pmField === 'npm') return 'npm';

  if (isSafeWorkspaceFile(rootAbs, realRoot, 'pnpm-lock.yaml')) return 'pnpm';
  if (isSafeWorkspaceFile(rootAbs, realRoot, 'yarn.lock')) return 'yarn';
  if (isSafeWorkspaceFile(rootAbs, realRoot, 'bun.lockb') || isSafeWorkspaceFile(rootAbs, realRoot, 'bun.lock')) {
    return 'bun';
  }
  return 'npm';
}

function extractExplicitPort(scriptBody) {
  const patterns = [
    /(?:^|\s)(?:--port|-p)(?:\s*=|\s+)(\d{1,5})(?=$|\s)/,
    /(?:^|\s)PORT\s*=\s*(\d{1,5})(?=$|\s)/,
    /(?:^|\s)--server\.port(?:\s*=|\s+)(\d{1,5})(?=$|\s)/,
  ];
  for (const re of patterns) {
    const m = re.exec(scriptBody);
    if (m && m[1]) {
      const portNum = Number(m[1]);
      if (isValidPort(portNum)) return portNum;
    }
  }
  return null;
}

function inferNodeScriptHint(scriptName, scriptBody) {
  const explicitPort = extractExplicitPort(scriptBody);
  const lower = scriptBody.toLowerCase();

  if (/\bvite\b/.test(lower) || /\bsvelte-kit\b/.test(lower)) {
    const defaultPort = (scriptName === 'preview' || /\bvite\s+preview\b/.test(lower)) ? 4173 : 5173;
    return { framework: 'vite', port: explicitPort ?? defaultPort };
  }
  if (/\bnext\b/.test(lower)) {
    return { framework: 'next', port: explicitPort ?? 3000 };
  }
  if (/\bastro\b/.test(lower)) {
    return { framework: 'astro', port: explicitPort ?? 4321 };
  }
  if (/\b(?:nuxt|nuxi)\b/.test(lower)) {
    return { framework: 'nuxt', port: explicitPort ?? 3000 };
  }
  if (/\breact-scripts\b/.test(lower)) {
    return { framework: 'react-scripts', port: explicitPort ?? 3000 };
  }
  if (/\bwebpack(?:-dev-server)?\b/.test(lower)) {
    return { framework: 'webpack', port: explicitPort ?? 8080 };
  }
  if (/\b(?:node|nodemon|tsx|ts-node)\b/.test(lower)) {
    return { framework: 'node', port: explicitPort ?? null };
  }
  return { framework: 'node', port: explicitPort ?? null };
}

function candidateHasCredential(candidate) {
  const checks = [
    candidate.id,
    candidate.name,
    candidate.command,
    ...(Array.isArray(candidate.args) ? candidate.args : []),
    Array.isArray(candidate.args) ? candidate.args.join(' ') : '',
  ];
  return checks.some((text) => typeof text === 'string' && text && findCredentialsWithBidiCuts(text).length > 0);
}

function sanitizeDisplayName(rawName, fallback) {
  if (typeof rawName !== 'string' || !rawName.trim()) return fallback;
  if (findCredentialsWithBidiCuts(rawName).length > 0) return fallback;
  const cleaned = redactTextForOutput(stripControlAndBidi(rawName).replace(/\s+/g, ' ').trim());
  return cleaned || fallback;
}

function detectNodeCandidates(rootAbs, realRoot) {
  const rawJson = readSafeUtf8File(rootAbs, realRoot, 'package.json');
  if (!rawJson) return [];

  let pkg;
  try {
    pkg = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return [];

  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return [];

  const pm = detectNodePackageManager(rootAbs, realRoot, pkg);
  const pkgTitle = sanitizeDisplayName(pkg.name, '');
  const candidates = [];

  for (const scriptName of TARGET_NODE_SCRIPTS) {
    const rawScript = scripts[scriptName];
    if (typeof rawScript !== 'string' || !rawScript.trim()) continue;
    const hint = inferNodeScriptHint(scriptName, rawScript);
    const labelBase = pkgTitle ? `${pkgTitle} (${scriptName})` : `${pm} ${scriptName}`;
    const candidate = {
      id: scriptName,
      name: labelBase,
      command: pm,
      args: ['run', scriptName],
      cwd: '.',
      port: hint.port,
      readyUrl: null,
      envKeys: [],
      dependsOn: [],
      source: 'detected',
      readOnlySource: false,
      framework: hint.framework,
      detectedFrom: 'package.json',
    };
    if (!candidateHasCredential(candidate)) {
      candidates.push(candidate);
    }
  }

  return candidates;
}

function detectPythonCandidates(rootAbs, realRoot, existingIds) {
  const candidates = [];
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

  if (isSafeWorkspaceFile(rootAbs, realRoot, 'manage.py')) {
    const id = existingIds.has('django') ? 'python-django' : 'django';
    const candidate = {
      id,
      name: 'Django (manage.py runserver)',
      command: pythonCmd,
      args: ['manage.py', 'runserver', '127.0.0.1:8000'],
      cwd: '.',
      port: 8000,
      readyUrl: null,
      envKeys: [],
      dependsOn: [],
      source: 'detected',
      readOnlySource: false,
      framework: 'django',
      detectedFrom: 'manage.py',
    };
    if (!candidateHasCredential(candidate)) {
      candidates.push(candidate);
      existingIds.add(id);
    }
  }

  const pyprojectText = readSafeUtf8File(rootAbs, realRoot, 'pyproject.toml');
  if (pyprojectText) {
    const lower = pyprojectText.toLowerCase();
    if (/\b(?:uvicorn|fastapi)\b/.test(lower)) {
      const id = existingIds.has('uvicorn') ? 'python-uvicorn' : 'uvicorn';
      candidates.push({
        id,
        name: 'FastAPI / Uvicorn',
        command: pythonCmd,
        args: ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000'],
        cwd: '.',
        port: 8000,
        readyUrl: null,
        envKeys: [],
        dependsOn: [],
        source: 'detected',
        readOnlySource: false,
        framework: 'fastapi',
        detectedFrom: 'pyproject.toml',
      });
      existingIds.add(id);
    } else if (/\bflask\b/.test(lower)) {
      const id = existingIds.has('flask') ? 'python-flask' : 'flask';
      candidates.push({
        id,
        name: 'Flask Dev Server',
        command: pythonCmd,
        args: ['-m', 'flask', 'run', '--host', '127.0.0.1', '--port', '5000'],
        cwd: '.',
        port: 5000,
        readyUrl: null,
        envKeys: [],
        dependsOn: [],
        source: 'detected',
        readOnlySource: false,
        framework: 'flask',
        detectedFrom: 'pyproject.toml',
      });
      existingIds.add(id);
    } else if (/\bstreamlit\b/.test(lower)) {
      const id = existingIds.has('streamlit') ? 'python-streamlit' : 'streamlit';
      candidates.push({
        id,
        name: 'Streamlit App',
        command: pythonCmd,
        args: ['-m', 'streamlit', 'run', 'app.py', '--server.port', '8501'],
        cwd: '.',
        port: 8501,
        readyUrl: null,
        envKeys: [],
        dependsOn: [],
        source: 'detected',
        readOnlySource: false,
        framework: 'streamlit',
        detectedFrom: 'pyproject.toml',
      });
      existingIds.add(id);
    } else if (/\bdjango\b/.test(lower) && !existingIds.has('django') && !existingIds.has('python-django')) {
      const id = 'django';
      candidates.push({
        id,
        name: 'Django Dev Server',
        command: pythonCmd,
        args: ['manage.py', 'runserver', '127.0.0.1:8000'],
        cwd: '.',
        port: 8000,
        readyUrl: null,
        envKeys: [],
        dependsOn: [],
        source: 'detected',
        readOnlySource: false,
        framework: 'django',
        detectedFrom: 'pyproject.toml',
      });
      existingIds.add(id);
    }
  }

  return candidates.filter((cand) => !candidateHasCredential(cand));
}

/**
 * 纯只读探测工作区内可启动的开发服务器候选配置（零写盘，不覆写用户已有配置）。
 */
export function detectWorkspaceServers(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return [];
  }
  if (workspaceRoot.includes('\0') || hasBidiChars(workspaceRoot) || unsafeMemoryPath(workspaceRoot)) {
    return [];
  }

  let normalized;
  try {
    normalized = normalizeWorkspaceRoot(workspaceRoot.trim(), {
      collapseWorktree: false,
      requireExists: true,
    });
  } catch {
    return [];
  }

  const rootAbs = resolve(normalized);
  try {
    const st = statSync(rootAbs);
    if (!st.isDirectory()) return [];
  } catch {
    return [];
  }

  let realRoot = rootAbs;
  try {
    realRoot = realpathWithNearestAncestor(rootAbs);
  } catch {
    realRoot = rootAbs;
  }

  const nodeCandidates = detectNodeCandidates(rootAbs, realRoot);
  const usedIds = new Set(nodeCandidates.map((c) => c.id));
  const pythonCandidates = detectPythonCandidates(rootAbs, realRoot, usedIds);

  return [...nodeCandidates, ...pythonCandidates];
}
