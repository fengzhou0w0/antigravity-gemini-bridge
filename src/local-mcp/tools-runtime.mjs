import { z } from 'zod';
import { BridgeError, ERROR_CODES } from '../common/types.mjs';
import { discoverProjectTasks } from './workspace-registry.mjs';
import { resolveSessionContext, wrapToolError, wrapToolResult } from './tool-helpers.mjs';

export function registerRuntimeTools(mcpServer, { registry, permissions, commandRunner }) {
  mcpServer.registerTool(
    'run_command',
    {
      title: '受控运行本地命令',
      description: '在工作区目录执行命令（默认需审批；支持超时自动转后台并返回 job_id）。复合命令禁用「允许同类」。',
      inputSchema: {
        command: z.string().min(1).max(4000),
        project: z.string().optional(),
        timeout_ms: z.number().int().min(500).max(120_000).optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ command, project, timeout_ms = 30_000, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(null, project || null, sessionProjectId);
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: 'run_command',
          category: 'command',
          targets: [proj.path],
          summary: `执行命令: ${command.slice(0, 120)}`,
          command,
          cwd: proj.path,
          bypassApprovalId: approval_id || null,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const res = await commandRunner.startCommand({
          command,
          cwd: proj.path,
          timeoutMs: timeout_ms,
          approvalId: gate.approvalId || approval_id || null,
          projectId: proj.id,
          sessionId,
        });
        return wrapToolResult({ ok: true, project: proj.id, ...res }, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'command_status',
    {
      title: '查看命令作业状态与日志',
      description: '查询 run_command 或 run_task 后台作业的执行状态与最新输出尾部。',
      inputSchema: {
        job_id: z.string().min(1),
        tail_bytes: z.number().int().min(64).max(32_000).optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ job_id, tail_bytes = 8_000, session_id }) => {
      try {
        const { sessionId } = resolveSessionContext(permissions, session_id);
        return wrapToolResult(commandRunner.getCommandStatus(job_id, tail_bytes), { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'stop_command',
    {
      title: '终止运行中的命令',
      description: '立即终止指定 job_id 及其整棵子进程树。',
      inputSchema: {
        job_id: z.string().min(1),
        session_id: z.string().optional(),
      },
    },
    async ({ job_id, session_id }) => {
      try {
        const { sessionId } = resolveSessionContext(permissions, session_id);
        return wrapToolResult(commandRunner.stopCommand(job_id), { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'run_task',
    {
      title: '运行 package.json 预设任务',
      description: '运行项目 package.json scripts 中已声明的预设任务。',
      inputSchema: {
        task: z.string().min(1),
        project: z.string().optional(),
        timeout_ms: z.number().int().min(500).max(120_000).optional(),
        session_id: z.string().optional(),
        approval_id: z.string().optional(),
      },
    },
    async ({ task, project, timeout_ms = 60_000, session_id, approval_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        const proj = registry.resolveProjectForPath(null, project || null, sessionProjectId);
        const available = discoverProjectTasks(proj.path);
        if (!available.includes(task)) {
          throw new BridgeError(
            ERROR_CODES.INVALID_PATH,
            `未在 package.json scripts 中找到任务 "${task}"，可用任务: ${available.join(', ') || '(无)'}`,
          );
        }
        const cmd = `npm run ${task}`;
        const gate = await permissions.evaluateAndRequest({
          projectId: proj.id,
          sessionId,
          action: `run_task:${task}`,
          category: 'task',
          taskName: task,
          targets: [proj.path],
          summary: `运行任务 ${cmd}`,
          command: cmd,
          cwd: proj.path,
          bypassApprovalId: approval_id || null,
        });
        if (!gate.allowed) {
          return wrapToolResult({ ok: false, status: gate.pending ? 'pending' : 'denied', approval: gate.approval, reason: gate.reason });
        }

        const res = await commandRunner.startCommand({
          command: cmd,
          cwd: proj.path,
          timeoutMs: timeout_ms,
          approvalId: gate.approvalId || approval_id || null,
          projectId: proj.id,
          sessionId,
        });
        return wrapToolResult({ ok: true, project: proj.id, task, ...res }, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'approval_status',
    {
      title: '查询审批请求状态',
      description: '查询之前返回的 approval id 是否已批准、拒绝或过期。',
      inputSchema: {
        id: z.string().min(1),
        session_id: z.string().optional(),
      },
    },
    async ({ id, session_id }) => {
      try {
        const { sessionId } = resolveSessionContext(permissions, session_id);
        const apr = permissions.getApproval(id);
        if (!apr) {
          return wrapToolResult({ ok: false, error: `未找到审批请求: ${id}` }, { permissions, sessionId });
        }
        return wrapToolResult({ ok: true, approval: apr }, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'report_progress',
    {
      title: '上报结构化任务进度',
      description: '免审批只读工具：向 Antigravity 主代理实时推送当前阶段、步骤清单与进度摘要，并顺带拉取用户的中途插话/引导指令。',
      inputSchema: {
        summary: z.string().min(1).max(1000),
        stage: z.enum(['explore', 'plan', 'edit', 'verify', 'blocked']).optional(),
        step: z.string().optional(),
        plan: z.array(z.object({
          item: z.string(),
          status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
        })).optional(),
        need_attention: z.boolean().optional(),
        project: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async ({ summary, stage = 'explore', step = '', plan = [], need_attention = false, project, session_id }) => {
      try {
        const { sessionId, sessionProjectId } = resolveSessionContext(permissions, session_id);
        let projId = project || sessionProjectId || null;
        if (!projId) {
          try {
            projId = registry.resolveProjectForPath(null, null, null).id;
          } catch {
            projId = null;
          }
        }
        const entry = permissions.recordProgress({
          projectId: projId,
          sessionId,
          stage,
          step,
          summary,
          plan,
          needAttention: need_attention,
        });
        return wrapToolResult({ ok: true, progress: entry }, { permissions, sessionId });
      } catch (err) {
        return wrapToolError(err);
      }
    },
  );
}
