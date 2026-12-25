import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { resolveSafeWorkspacePath, sha256Text, toPosixRel } from '../common/paths.mjs';
import {
  BINARY_EXTENSIONS,
  BridgeError,
  ERROR_CODES,
  MAX_BATCH_READ_BYTES,
  MAX_READ_BYTES,
  MAX_SEARCH_FILE_BYTES,
  SKIP_DIRS,
} from '../common/types.mjs';
import { resolveSessionContext, wrapToolError, wrapToolResult } from './tool-helpers.mjs';

function isBinaryExt(filePath) {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function registerFileTools(mcpServer, { registry, permissions }) {
  mcpServer.registerTool(
    'file_access_scope',
    {
      title: '确认本地工作区与访问范围',
      description: '获取当前会话生效的工作区目录、已登记项目列表、预设任务以及权限策略摘要。首次访问或切换项目时优先调用。',
      inputSchema: {
        project: z.string().optional().describe('可选项目 ID'),
        session_id: z.string().optional().describe('可选会话凭证 GB-XXXX-XXXX-XXXX'),
      },
    },
    async ({ project, session_id }) => {
      try {
        const { sessionId, sessionProjectId, session } = resolveSessionContext(permissions, session_id);
        const list = registry.listProjects();
        let activeProject = null;
        try {
          activeProject = registry.resolveProjectForPath(null, project || null, sessionProjectId);
        } catch {
          activeProject = null;
        }
        const policy = activeProject ? permissions.getPolicyRecord(activeProject.id) : null;
        return wrapToolResult(
          {
            ok: true,
            active_project: activeProject,
            session_mode: session?.mode || 'inherit',
            allow_drive_roots: list.allowDriveRoots,
            registered_projects: list.projects,
            policy: policy ? { revision: policy.revision, ...policy.policy } : null,
          },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'list_directory',
    {
      title: '列出目录内容',
      description: '列出工作区内指定目录的文件与子目录，自动跳过 node_modules/.git/未授权嵌套子项目。',
      inputSchema: {
        path: z.string().optional().describe('相对或绝对目录路径，默认为工作区根目录'),
        project: z.string().optional(),
        max_depth: z.number().int().min(1).max(4).optional().describe('遍历深度，默认 1'),
        session_id: z.string().optional(),
      },
    },
    async ({ path: targetDir = '.', project, max_depth = 1, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(targetDir, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'list_directory',
          category: 'read',
          targets: [targetDir],
          summary: `列出目录 ${targetDir}`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const safe = resolveSafeWorkspacePath(proj.path, targetDir, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isDirectory()) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `目录不存在: ${targetDir}`);
        }

        const entries = [];
        function walk(currentDir, depth) {
          if (entries.length >= 400) return;
          const items = fs.readdirSync(currentDir, { withFileTypes: true });
          items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
          for (const item of items) {
            if (entries.length >= 400) break;
            if (item.isDirectory() && SKIP_DIRS.has(item.name)) continue;
            const abs = path.join(currentDir, item.name);
            if (registry.isNestedChildPath(proj, abs)) continue;
            const rel = toPosixRel(proj.path, abs);
            if (item.isDirectory()) {
              entries.push({ path: rel, type: 'dir' });
              if (depth < max_depth) walk(abs, depth + 1);
            } else {
              let size = 0;
              try { size = fs.statSync(abs).size; } catch { /* ignore */ }
              entries.push({ path: rel, type: 'file', size });
            }
          }
        }
        walk(safe.absPath, 1);
        return wrapToolResult(
          { ok: true, project: proj.id, directory: safe.relPosix, count: entries.length, entries },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'search_files',
    {
      title: '搜索文件名或代码关键词',
      description: '在工作区内按文件名或文本内容关键词快速搜索，返回匹配的文件路径与行号摘要。',
      inputSchema: {
        query: z.string().min(1).max(512).describe('搜索关键词'),
        mode: z.enum(['content', 'filename', 'both']).optional().describe('搜索模式，默认 both'),
        project: z.string().optional(),
        subpath: z.string().optional().describe('限定搜索子目录'),
        max_results: z.number().int().min(1).max(100).optional().describe('最多返回匹配数，默认 40'),
        session_id: z.string().optional(),
      },
    },
    async ({ query, mode = 'both', project, subpath = '.', max_results = 40, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(subpath, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'search_files',
          category: 'read',
          targets: [subpath],
          summary: `搜索 "${query}"`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const safe = resolveSafeWorkspacePath(proj.path, subpath, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        const needle = query.toLowerCase();
        const matches = [];

        function walk(dir) {
          if (matches.length >= max_results) return;
          let items = [];
          try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const item of items) {
            if (matches.length >= max_results) break;
            if (item.isDirectory() && SKIP_DIRS.has(item.name)) continue;
            const abs = path.join(dir, item.name);
            if (registry.isNestedChildPath(proj, abs)) continue;
            const rel = toPosixRel(proj.path, abs);
            if (item.isDirectory()) {
              walk(abs);
              continue;
            }
            if ((mode === 'filename' || mode === 'both') && rel.toLowerCase().includes(needle)) {
              matches.push({ path: rel, match_type: 'filename' });
              if (matches.length >= max_results) break;
            }
            if (mode === 'filename' || isBinaryExt(abs)) continue;
            let st;
            try { st = fs.statSync(abs); } catch { continue; }
            if (st.size > MAX_SEARCH_FILE_BYTES) continue;
            let text;
            try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
            if (text.includes('\0')) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(needle)) {
                matches.push({
                  path: rel,
                  match_type: 'content',
                  line: i + 1,
                  preview: lines[i].trim().slice(0, 220),
                });
                if (matches.length >= max_results) break;
              }
            }
          }
        }
        walk(safe.absPath);
        return wrapToolResult(
          { ok: true, project: proj.id, query, count: matches.length, matches },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'read_file',
    {
      title: '读取单个文本文件',
      description: '读取工作区内的文本文件内容并返回 sha256（用于后续 apply_patch 乐观锁校验）。',
      inputSchema: {
        path: z.string().min(1),
        project: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ path: filePath, project, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePath, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'read_file',
          category: 'read',
          targets: [filePath],
          summary: `读取文件 ${filePath}`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const safe = resolveSafeWorkspacePath(proj.path, filePath, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `文件不存在: ${filePath}`);
        }
        if (isBinaryExt(safe.absPath)) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `不支持以文本方式读取二进制文件: ${safe.relPosix}`);
        }
        const st = fs.statSync(safe.absPath);
        if (st.size > MAX_READ_BYTES) {
          throw new BridgeError(
            ERROR_CODES.INVALID_PATH,
            `文件过大 (${st.size} bytes > ${MAX_READ_BYTES} bytes)，请改用 read_lines 分段读取`,
          );
        }
        const content = fs.readFileSync(safe.absPath, 'utf8');
        const sha256 = sha256Text(content);
        const lineCount = content === '' ? 0 : content.split(/\r?\n/).length;
        return wrapToolResult(
          { ok: true, project: proj.id, path: safe.relPosix, sha256, bytes: st.size, line_count: lineCount, content },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'read_lines',
    {
      title: '按行号范围读取文件',
      description: '读取大文件的指定行范围（1-indexed，含首尾），返回带行号文本与文件完整 sha256。',
      inputSchema: {
        path: z.string().min(1),
        start_line: z.number().int().min(1).optional().describe('起始行号，默认 1'),
        end_line: z.number().int().min(1).optional().describe('结束行号，默认 start_line + 199'),
        project: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ path: filePath, start_line = 1, end_line, project, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePath, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'read_lines',
          category: 'read',
          targets: [filePath],
          summary: `读取 ${filePath} 第 ${start_line}-${end_line || start_line + 199} 行`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const safe = resolveSafeWorkspacePath(proj.path, filePath, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `文件不存在: ${filePath}`);
        }
        if (isBinaryExt(safe.absPath)) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `不支持读取二进制文件: ${safe.relPosix}`);
        }
        const raw = fs.readFileSync(safe.absPath, 'utf8');
        const sha256 = sha256Text(raw);
        const lines = raw.split(/\r?\n/);
        const s = Math.min(start_line, Math.max(1, lines.length));
        const e = Math.min(end_line || s + 199, lines.length);
        const slice = lines.slice(s - 1, e).map((line, i) => `${s + i}: ${line}`).join('\n');
        return wrapToolResult(
          {
            ok: true,
            project: proj.id,
            path: safe.relPosix,
            sha256,
            total_lines: lines.length,
            start_line: s,
            end_line: e,
            content: slice,
          },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'read_project_files',
    {
      title: '批量读取多个文件',
      description: '一次请求读取多个项目文件（总字节上限 512KB），返回各文件内容与 sha256。',
      inputSchema: {
        paths: z.array(z.string().min(1)).min(1).max(20),
        project: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ paths: filePaths, project, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePaths[0], project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'read_project_files',
          category: 'read',
          targets: filePaths,
          summary: `批量读取 ${filePaths.length} 个文件`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        let totalBytes = 0;
        const files = [];
        for (const p of filePaths) {
          try {
            const safe = resolveSafeWorkspacePath(proj.path, p, {
              extraProtectedDirs: registry.getProtectedList(),
            });
            if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
              files.push({ path: p, ok: false, error: '文件不存在' });
              continue;
            }
            if (isBinaryExt(safe.absPath)) {
              files.push({ path: safe.relPosix, ok: false, error: '跳过二进制文件' });
              continue;
            }
            const st = fs.statSync(safe.absPath);
            if (totalBytes + st.size > MAX_BATCH_READ_BYTES) {
              files.push({ path: safe.relPosix, ok: false, error: '超出批量读取 512KB 上限' });
              break;
            }
            const content = fs.readFileSync(safe.absPath, 'utf8');
            totalBytes += st.size;
            files.push({ path: safe.relPosix, ok: true, sha256: sha256Text(content), bytes: st.size, content });
          } catch (innerErr) {
            files.push({ path: p, ok: false, error: innerErr.message });
          }
        }
        return wrapToolResult(
          { ok: true, project: proj.id, total_bytes: totalBytes, files },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );
}
