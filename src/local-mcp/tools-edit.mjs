import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  buildUnifiedDiff,
  resolveSafeWorkspacePath,
  sha256Text,
} from '../common/paths.mjs';
import { atomicWriteFileSync, ensureDir } from '../common/store.mjs';
import { BridgeError, ERROR_CODES } from '../common/types.mjs';
import { resolveSessionContext, wrapToolError, wrapToolResult } from './tool-helpers.mjs';

function applyTextEdits(oldText, edits) {
  let next = oldText;
  for (const edit of edits) {
    if (!edit.old_text) {
      throw new BridgeError(ERROR_CODES.INVALID_PATH, 'old_text 不能为空');
    }
    const idx = next.indexOf(edit.old_text);
    if (idx === -1) {
      throw new BridgeError(
        ERROR_CODES.EXECUTION_FAILED,
        `未找到待替换文本片段: ${edit.old_text.slice(0, 80)}`,
      );
    }
    next = next.slice(0, idx) + edit.new_text + next.slice(idx + edit.old_text.length);
  }
  return next;
}

export function registerEditTools(mcpServer, { registry, permissions, dataDir, deleteSecret: sharedDeleteSecret }) {
  const trashDir = path.join(dataDir, 'trash');
  const deleteSecret = sharedDeleteSecret || crypto.randomBytes(24).toString('hex');

  function makeDeleteToken(projectId, relPosix, sha256) {
    return crypto
      .createHmac('sha256', deleteSecret)
      .update(`${projectId}:${relPosix}:${sha256}`)
      .digest('hex')
      .slice(0, 24);
  }

  mcpServer.registerTool(
    'apply_patch',
    {
      title: '乐观锁局部修改文件',
      description: '使用 expected_sha256 乐观锁校验对已有文件执行局部文本替换，自动生成统一 Diff 供审批预览。',
      inputSchema: {
        path: z.string().min(1),
        expected_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        edits: z.array(z.object({ old_text: z.string(), new_text: z.string() })).min(1),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ path: filePath, expected_sha256, edits, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePath, project || null, sessionProjectId);
        const safe = resolveSafeWorkspacePath(proj.path, filePath, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `文件不存在: ${filePath}`);
        }
        const oldText = fs.readFileSync(safe.absPath, 'utf8');
        const currentSha = sha256Text(oldText);
        if (currentSha !== expected_sha256) {
          throw new BridgeError(
            ERROR_CODES.EXECUTION_FAILED,
            `SHA-256 校验失败：文件已被外部修改（期望 ${expected_sha256.slice(0, 12)}，实际 ${currentSha.slice(0, 12)}）`,
          );
        }
        const nextText = applyTextEdits(oldText, edits);
        const diffInfo = buildUnifiedDiff(safe.relPosix, oldText, nextText);

        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'apply_patch',
          category: 'write',
          targets: [safe.relPosix],
          summary: `局部修改 ${safe.relPosix} (${diffInfo.summary})`,
          diff: diffInfo.diff,
          bypassApprovalId: approval_id || null,
          execute: async () => {
            atomicWriteFileSync(safe.absPath, nextText);
            return {
              ok: true,
              project: proj.id,
              path: safe.relPosix,
              new_sha256: sha256Text(nextText),
              diff_summary: diffInfo.summary,
            };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'patch_project_files',
    {
      title: '批量局部修改多个文件',
      description: '一次请求对多个文件执行带 SHA-256 乐观锁校验的局部修改，减少审批往返次数。',
      inputSchema: {
        patches: z.array(z.object({
          path: z.string().min(1),
          expected_sha256: z.string().regex(/^[0-9a-f]{64}$/),
          edits: z.array(z.object({ old_text: z.string(), new_text: z.string() })).min(1),
        })).min(1).max(20),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ patches, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(patches[0].path, project || null, sessionProjectId);
        const prepared = [];
        const diffs = [];

        for (const p of patches) {
          const safe = resolveSafeWorkspacePath(proj.path, p.path, {
            extraProtectedDirs: registry.getProtectedList(),
          });
          if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
            throw new BridgeError(ERROR_CODES.INVALID_PATH, `文件不存在: ${p.path}`);
          }
          const oldText = fs.readFileSync(safe.absPath, 'utf8');
          const curSha = sha256Text(oldText);
          if (curSha !== p.expected_sha256) {
            throw new BridgeError(ERROR_CODES.EXECUTION_FAILED, `SHA-256 不匹配: ${safe.relPosix}`);
          }
          const nextText = applyTextEdits(oldText, p.edits);
          const diffInfo = buildUnifiedDiff(safe.relPosix, oldText, nextText, 80);
          prepared.push({ safe, nextText, summary: diffInfo.summary });
          diffs.push(diffInfo.diff);
        }

        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'patch_project_files',
          category: 'write',
          targets: prepared.map((x) => x.safe.relPosix),
          summary: `批量局部修改 ${prepared.length} 个文件`,
          diff: diffs.join('\n\n'),
          bypassApprovalId: approval_id || null,
          execute: async () => {
            const results = [];
            for (const item of prepared) {
              atomicWriteFileSync(item.safe.absPath, item.nextText);
              results.push({
                path: item.safe.relPosix,
                new_sha256: sha256Text(item.nextText),
                diff_summary: item.summary,
              });
            }
            return { ok: true, project: proj.id, files: results };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'write_file',
    {
      title: '创建或整文件写入',
      description: '原子创建或覆盖写入工作区内的文本文件，并生成 Diff 预览供本机审批。',
      inputSchema: {
        path: z.string().min(1),
        content: z.string(),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ path: filePath, content, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePath, project || null, sessionProjectId);
        const safe = resolveSafeWorkspacePath(proj.path, filePath, {
          extraProtectedDirs: registry.getProtectedList(),
        });
        const oldText = fs.existsSync(safe.absPath) && fs.statSync(safe.absPath).isFile()
          ? fs.readFileSync(safe.absPath, 'utf8')
          : '';
        const diffInfo = buildUnifiedDiff(safe.relPosix, oldText, content);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'write_file',
          category: 'write',
          targets: [safe.relPosix],
          summary: `${oldText ? '覆盖' : '创建'} ${safe.relPosix} (${diffInfo.summary})`,
          diff: diffInfo.diff,
          bypassApprovalId: approval_id || null,
          execute: async () => {
            atomicWriteFileSync(safe.absPath, content);
            return { ok: true, project: proj.id, path: safe.relPosix, sha256: sha256Text(content), diff_summary: diffInfo.summary };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'write_project_files',
    {
      title: '批量创建或写入多个文件',
      description: '一次请求原子写入多个文本文件。',
      inputSchema: {
        files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(20),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ files, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(files[0].path, project || null, sessionProjectId);
        const prepared = [];
        const diffs = [];
        for (const f of files) {
          const safe = resolveSafeWorkspacePath(proj.path, f.path, {
            extraProtectedDirs: registry.getProtectedList(),
          });
          const oldText = fs.existsSync(safe.absPath) && fs.statSync(safe.absPath).isFile()
            ? fs.readFileSync(safe.absPath, 'utf8')
            : '';
          const diffInfo = buildUnifiedDiff(safe.relPosix, oldText, f.content, 60);
          prepared.push({ safe, content: f.content, summary: diffInfo.summary });
          diffs.push(diffInfo.diff);
        }

        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'write_project_files',
          category: 'write',
          targets: prepared.map((x) => x.safe.relPosix),
          summary: `批量写入 ${prepared.length} 个文件`,
          diff: diffs.join('\n\n'),
          bypassApprovalId: approval_id || null,
          execute: async () => {
            const results = [];
            for (const item of prepared) {
              atomicWriteFileSync(item.safe.absPath, item.content);
              results.push({ path: item.safe.relPosix, sha256: sha256Text(item.content), diff_summary: item.summary });
            }
            return { ok: true, project: proj.id, files: results };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'move_file',
    {
      title: '移动或重命名文件',
      description: '在工作区内安全移动或重命名文件/目录，禁止移动已登记工作区根目录。',
      inputSchema: {
        source: z.string().min(1),
        destination: z.string().min(1),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ source, destination, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(source, project || null, sessionProjectId);
        const src = resolveSafeWorkspacePath(proj.path, source, { extraProtectedDirs: registry.getProtectedList() });
        const dst = resolveSafeWorkspacePath(proj.path, destination, { extraProtectedDirs: registry.getProtectedList() });
        if (!fs.existsSync(src.absPath)) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `源路径不存在: ${source}`);
        }
        if (registry.isRootOfAnyProject(src.absPath)) {
          throw new BridgeError(ERROR_CODES.PERMISSION_DENIED, '禁止移动已登记的工作区根目录或其祖先');
        }
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'move_file',
          category: 'write',
          targets: [src.relPosix, dst.relPosix],
          summary: `移动 ${src.relPosix} -> ${dst.relPosix}`,
          bypassApprovalId: approval_id || null,
          execute: async () => {
            ensureDir(path.dirname(dst.absPath));
            fs.renameSync(src.absPath, dst.absPath);
            return { ok: true, project: proj.id, from: src.relPosix, to: dst.relPosix };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }
        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'delete_file',
    {
      title: '两段式安全删除至回收站',
      description: '先用 mode="preview" 获取 confirmation_token，再传 mode="trash" 与该令牌将文件安全移入 Bridge 回收站（绝不硬删除）。',
      inputSchema: {
        path: z.string().min(1),
        mode: z.enum(['preview', 'trash']).optional().describe('默认 preview'),
        confirmation_token: z.string().optional(),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ path: filePath, mode = 'preview', confirmation_token, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(filePath, project || null, sessionProjectId);
        const safe = resolveSafeWorkspacePath(proj.path, filePath, { extraProtectedDirs: registry.getProtectedList() });
        if (!fs.existsSync(safe.absPath) || !fs.statSync(safe.absPath).isFile()) {
          throw new BridgeError(ERROR_CODES.INVALID_PATH, `文件不存在或不是普通文件: ${filePath}`);
        }
        const raw = fs.readFileSync(safe.absPath, 'utf8');
        const sha = sha256Text(raw);
        const expectedToken = makeDeleteToken(proj.id, safe.relPosix, sha);

        if (mode === 'preview') {
          return wrapToolResult(
            {
              ok: true,
              mode: 'preview',
              project: proj.id,
              path: safe.relPosix,
              sha256: sha,
              bytes: fs.statSync(safe.absPath).size,
              confirmation_token: expectedToken,
              hint: '确认要删除后，请以 mode="trash" 并原样携带 confirmation_token 再次调用 delete_file。',
            },
            { permissions, sessionId },
          );
        }

        if (!confirmation_token || confirmation_token !== expectedToken) {
          throw new BridgeError(ERROR_CODES.PERMISSION_DENIED, 'confirmation_token 缺失或无效，请先调用 mode="preview"');
        }

        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'delete_file',
          category: 'delete',
          targets: [safe.relPosix],
          summary: `移入回收站: ${safe.relPosix}`,
          bypassApprovalId: approval_id || null,
          execute: async () => {
            ensureDir(trashDir);
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const trashName = `${stamp}-${crypto.randomBytes(3).toString('hex')}-${path.basename(safe.absPath)}`;
            const trashDest = path.join(trashDir, trashName);
            fs.renameSync(safe.absPath, trashDest);
            return { ok: true, mode: 'trash', project: proj.id, path: safe.relPosix, trashed_to: trashDest };
          },
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        return wrapToolResult(gate.result, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );
}
