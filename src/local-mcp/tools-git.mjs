import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { BridgeError, ERROR_CODES } from '../common/types.mjs';
import { resolveSessionContext, wrapToolError, wrapToolResult } from './tool-helpers.mjs';

function runGit(cwd, args, timeout = 15_000) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function registerGitTools(mcpServer, { registry, permissions }) {
  mcpServer.registerTool(
    'git_read',
    {
      title: '只读 Git 查询',
      description: '安全执行只读 Git 操作（status / diff / log / branch / show / blame），使用参数数组避免命令注入。',
      inputSchema: {
        op: z.enum(['status', 'diff', 'log', 'branch', 'show', 'blame']),
        target: z.string().optional().describe('可选文件、提交或分支参数'),
        limit: z.number().int().min(1).max(50).optional().describe('log 条数上限，默认 15'),
        staged: z.boolean().optional().describe('diff 时是否查看暂存区'),
        project: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ op, target, limit = 15, staged = false, project, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(null, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: `git_read:${op}`,
          category: 'read',
          targets: target ? [target] : ['.'],
          summary: `Git 只读查询: ${op}`,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        let args = [];
        switch (op) {
          case 'status':
            args = ['status', '--short', '--branch'];
            break;
          case 'diff':
            args = ['diff', ...(staged ? ['--staged'] : []), ...(target ? ['--', target] : [])];
            break;
          case 'log':
            args = ['log', `-n`, String(limit), '--oneline', '--decorate'];
            break;
          case 'branch':
            args = ['branch', '-vv'];
            break;
          case 'show':
            if (!target) throw new BridgeError(ERROR_CODES.INVALID_PATH, 'git show 需要提供 target');
            args = ['show', '--stat', target];
            break;
          case 'blame':
            if (!target) throw new BridgeError(ERROR_CODES.INVALID_PATH, 'git blame 需要提供 target');
            args = ['blame', '-L', '1,120', '--', target];
            break;
        }
        const output = runGit(proj.path, args);
        const truncated = output.length > 32_000;
        return wrapToolResult(
          {
            ok: true,
            project: proj.id,
            op,
            output: truncated ? `${output.slice(0, 32_000)}\n... [truncated]` : output,
            truncated,
          },
          { permissions, sessionId },
        );
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'git_write',
    {
      title: '受控 Git 写操作',
      description: '执行 Git 写操作（add / commit / checkout / stash / reset / push）。push 独立受高危策略 git_push 管控。',
      inputSchema: {
        op: z.enum(['add', 'commit', 'checkout', 'stash', 'reset', 'push']),
        args: z.array(z.string()).optional().describe('附加安全参数'),
        message: z.string().optional().describe('commit 提交说明'),
        project: z.string().optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ op, args = [], message, project, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(null, project || null, sessionProjectId);
        const category = op === 'push' ? 'git_push' : 'git_write';
        const gitArgs = op === 'commit'
          ? ['commit', '-m', message || 'chore: update via gemini bridge', ...args]
          : [op, ...args];

        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: `git_write:${op}`,
          category,
          targets: [proj.id],
          summary: `git ${gitArgs.join(' ')}`,
          command: `git ${gitArgs.join(' ')}`,
          cwd: proj.path,
          bypassApprovalId: approval_id || null,
          execute: async () => {
            const output = runGit(proj.path, gitArgs, 30_000);
            return { ok: true, project: proj.id, op, output: output.slice(0, 16_000) };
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
