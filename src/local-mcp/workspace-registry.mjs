import fs from 'node:fs';
import path from 'node:path';
import {
  isDriveRoot,
  isProtectedPath,
  isSameOrSubPath,
  normalizePath,
} from '../common/paths.mjs';
import { readJsonSafe, writeJsonAtomic } from '../common/store.mjs';
import { BridgeError, ERROR_CODES, MAX_PROJECTS } from '../common/types.mjs';

function slugifyProjectId(raw) {
  const base = path.basename(raw || 'project')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'project';
}

export function discoverProjectTasks(projectPath) {
  const pkgPath = path.join(projectPath, 'package.json');
  const pkg = readJsonSafe(pkgPath, null);
  if (pkg && pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
    return Object.keys(pkg.scripts).filter((k) => typeof k === 'string' && k.trim());
  }
  return [];
}

export function createWorkspaceRegistry({ dataDir, extraProtectedDirs = [] }) {
  const filePath = path.join(dataDir, 'workspaces.json');

  function loadState() {
    const raw = readJsonSafe(filePath, null);
    if (raw && typeof raw === 'object' && Array.isArray(raw.projects)) {
      return {
        allowDriveRoots: Boolean(raw.allowDriveRoots),
        defaultProjectId: typeof raw.defaultProjectId === 'string' ? raw.defaultProjectId : null,
        projects: raw.projects.filter((p) => p && typeof p.id === 'string' && typeof p.path === 'string'),
      };
    }
    return {
      allowDriveRoots: false,
      defaultProjectId: null,
      projects: [],
    };
  }

  function saveState(state) {
    writeJsonAtomic(filePath, state);
    return state;
  }

  function getProtectedList() {
    return [dataDir, ...extraProtectedDirs];
  }

  function listProjects() {
    const state = loadState();
    return {
      allowDriveRoots: state.allowDriveRoots,
      defaultProjectId: state.defaultProjectId,
      projects: state.projects.map((p) => ({
        ...p,
        exists: fs.existsSync(p.path),
        isDefault: p.id === state.defaultProjectId,
        driveRootDisabled: !state.allowDriveRoots && isDriveRoot(p.path),
        tasks: fs.existsSync(p.path) ? discoverProjectTasks(p.path) : (p.tasks || []),
      })),
    };
  }

  function setAllowDriveRoots(allowed) {
    const state = loadState();
    state.allowDriveRoots = Boolean(allowed);
    saveState(state);
    return { allowDriveRoots: state.allowDriveRoots };
  }

  function addProject({ path: rawPath, name, makeDefault = false }) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, '请提供有效的项目目录路径');
    }
    if (!path.isAbsolute(rawPath.trim())) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, '项目目录必须是绝对路径');
    }
    const resolved = normalizePath(path.resolve(rawPath.trim()));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `项目目录不存在或不是文件夹: ${resolved}`);
    }
    let realDir = resolved;
    try {
      realDir = normalizePath(fs.realpathSync(resolved));
    } catch {
      // keep resolved
    }

    const state = loadState();
    if (isDriveRoot(realDir) && !state.allowDriveRoots) {
      throw new BridgeError(
        ERROR_CODES.DRIVE_ROOT_DISABLED,
        '默认禁止登记磁盘根目录，请先在设置中启用「整盘访问」',
      );
    }
    if (isProtectedPath(realDir, getProtectedList())) {
      throw new BridgeError(
        ERROR_CODES.INVALID_PATH,
        `拒绝登记受保护的系统或 Bridge 自身目录: ${realDir}`,
      );
    }

    const existing = state.projects.find((p) => isSameOrSubPath(p.path, realDir) && isSameOrSubPath(realDir, p.path));
    if (existing) {
      if (makeDefault) {
        state.defaultProjectId = existing.id;
        saveState(state);
      }
      return {
        ...existing,
        isDefault: existing.id === state.defaultProjectId,
        tasks: discoverProjectTasks(existing.path),
      };
    }

    if (state.projects.length >= MAX_PROJECTS) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `已达到最大工作区数量上限 (${MAX_PROJECTS})`);
    }

    let id = name ? slugifyProjectId(name) : slugifyProjectId(realDir);
    let suffix = 2;
    while (state.projects.some((p) => p.id === id)) {
      id = `${slugifyProjectId(name || realDir)}-${suffix++}`;
    }

    const entry = {
      id,
      path: realDir,
      tasks: discoverProjectTasks(realDir),
      addedAt: new Date().toISOString(),
    };
    state.projects.push(entry);
    if (!state.defaultProjectId || makeDefault) {
      state.defaultProjectId = entry.id;
    }
    saveState(state);
    return {
      ...entry,
      isDefault: entry.id === state.defaultProjectId,
    };
  }

  function removeProject(projectId) {
    const state = loadState();
    const idx = state.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `未找到工作区: ${projectId}`);
    }
    const [removed] = state.projects.splice(idx, 1);
    if (state.defaultProjectId === removed.id) {
      state.defaultProjectId = state.projects[0]?.id || null;
    }
    saveState(state);
    return {
      removedId: removed.id,
      defaultProjectId: state.defaultProjectId,
      projectsCount: state.projects.length,
    };
  }

  function setDefaultProject(projectId) {
    const state = loadState();
    const found = state.projects.find((p) => p.id === projectId);
    if (!found) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, `未找到工作区: ${projectId}`);
    }
    state.defaultProjectId = found.id;
    saveState(state);
    return {
      ...found,
      isDefault: true,
    };
  }

  function getProject(projectId) {
    const state = loadState();
    return state.projects.find((p) => p.id === projectId) || null;
  }

  function resolveProjectForPath(targetPath = null, explicitProjectId = null, sessionProjectId = null) {
    const state = loadState();
    if (state.projects.length === 0) {
      throw new BridgeError(
        ERROR_CODES.OUTSIDE_WORKSPACE,
        '尚未登记任何本地工作区，请先通过控制面板或 bridge_manage_workspaces 添加项目目录',
      );
    }

    if (explicitProjectId) {
      const explicit = state.projects.find((p) => p.id === explicitProjectId);
      if (!explicit) {
        throw new BridgeError(ERROR_CODES.INVALID_PATH, `未知工作区 ID: ${explicitProjectId}`);
      }
      if (!state.allowDriveRoots && isDriveRoot(explicit.path)) {
        throw new BridgeError(ERROR_CODES.DRIVE_ROOT_DISABLED, '整盘访问已禁用，无法访问磁盘根目录工作区');
      }
      return explicit;
    }

    if (typeof targetPath === 'string' && targetPath.trim() && path.isAbsolute(targetPath.trim())) {
      const absTarget = normalizePath(path.resolve(targetPath.trim()));
      const matching = state.projects
        .filter((p) => isSameOrSubPath(absTarget, p.path))
        .sort((a, b) => b.path.length - a.path.length);
      if (matching.length > 0) {
        const best = matching[0];
        if (!state.allowDriveRoots && isDriveRoot(best.path)) {
          throw new BridgeError(ERROR_CODES.DRIVE_ROOT_DISABLED, '整盘访问已禁用');
        }
        return best;
      }
      throw new BridgeError(
        ERROR_CODES.OUTSIDE_WORKSPACE,
        `目标绝对路径不在任何已登记工作区内: ${targetPath}`,
      );
    }

    const preferredId = sessionProjectId || state.defaultProjectId;
    const preferred = state.projects.find((p) => p.id === preferredId) || state.projects[0];
    if (!state.allowDriveRoots && isDriveRoot(preferred.path)) {
      throw new BridgeError(ERROR_CODES.DRIVE_ROOT_DISABLED, '默认工作区为磁盘根目录，当前已禁用整盘访问');
    }
    return preferred;
  }

  function isNestedChildPath(parentProject, candidateAbsPath) {
    const state = loadState();
    const normParent = normalizePath(parentProject.path);
    return state.projects.some((other) => {
      if (other.id === parentProject.id) return false;
      const normOther = normalizePath(other.path);
      if (normOther.length <= normParent.length) return false;
      return isSameOrSubPath(normOther, normParent) && isSameOrSubPath(candidateAbsPath, normOther);
    });
  }

  function isRootOfAnyProject(absPath) {
    const state = loadState();
    return state.projects.some((p) => isSameOrSubPath(p.path, absPath));
  }

  return {
    listProjects,
    setAllowDriveRoots,
    addProject,
    removeProject,
    setDefaultProject,
    getProject,
    resolveProjectForPath,
    isNestedChildPath,
    isRootOfAnyProject,
    getProtectedList,
  };
}
