import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createPermissionEngine,
  extractSafeCommandPrefix,
} from '../src/local-mcp/permission-engine.mjs';

test('permission-engine: compound command disables allow_similar prefix', () => {
  assert.equal(extractSafeCommandPrefix('npm test'), 'npm');
  assert.equal(extractSafeCommandPrefix('node -v'), 'node');
  assert.equal(extractSafeCommandPrefix('npm test && echo hi'), null);
  assert.equal(extractSafeCommandPrefix('ls | grep foo'), null);
  assert.equal(extractSafeCommandPrefix('echo hi > out.txt'), null);
  assert.equal(extractSafeCommandPrefix('echo $(whoami)'), null);
});

test('permission-engine: approvals, allow_similar, session modes, and steering notes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-perm-'));
  try {
    const engine = createPermissionEngine({ dataDir });
    const defaultPolicy = engine.getPolicyRecord('demo').policy;
    assert.equal(defaultPolicy.read, 'allow');
    assert.equal(defaultPolicy.write, 'allow');
    assert.equal(defaultPolicy.delete, 'allow');
    assert.equal(defaultPolicy.git_write, 'allow');
    assert.equal(defaultPolicy.git_push, 'ask');
    assert.equal(defaultPolicy.command, 'allow');

    // Explicitly switch command to ask to verify approval & allow_similar flow
    engine.savePolicy('demo', { command: 'ask' });
    const ticket = engine.issueSessionTicket({ projectId: 'demo', sessionPath: 'chat:1' });
    assert.match(ticket.sessionTicket, /^GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

    // Safe command gets allow_similar option
    const gate1 = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticket.sessionTicket,
      action: 'run_command',
      category: 'command',
      command: 'npm test',
      summary: 'Run tests',
    });
    assert.equal(gate1.pending, true);
    assert.equal(gate1.approval.allowOptions.some((o) => o.decision === 'allow_similar'), true);

    const decided = engine.decideApproval({ id: gate1.approval.id, decision: 'allow_similar' });
    assert.equal(decided.addedPrefix, 'npm');

    // Subsequent safe npm command is now allowed automatically
    const gate2 = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticket.sessionTicket,
      action: 'run_command',
      category: 'command',
      command: 'npm run lint',
      summary: 'Run lint',
    });
    assert.equal(gate2.allowed, true);

    // Compound command cannot use allow_similar
    const gate3 = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticket.sessionTicket,
      action: 'run_command',
      category: 'command',
      command: 'npm test && rm -rf foo',
      summary: 'Compound',
    });
    assert.equal(gate3.approval.allowOptions.some((o) => o.decision === 'allow_similar'), false);
    assert.throws(() => engine.decideApproval({ id: gate3.approval.id, decision: 'allow_similar' }), /禁止/);

    // Session read_only mode blocks mutating tools
    engine.setSessionMode(ticket.sessionTicket, 'read_only');
    const gate4 = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticket.sessionTicket,
      action: 'write_file',
      category: 'write',
      summary: 'write blocked',
    });
    assert.equal(gate4.denied, true);

    // Steering notes drain once
    engine.enqueueNote({ text: 'Focus on tests', mode: 'steer', sessionId: ticket.sessionTicket });
    assert.equal(engine.drainNotesForSession(ticket.sessionTicket).length, 1);
    assert.equal(engine.drainNotesForSession(ticket.sessionTicket).length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('permission-engine: concurrent write tracking escalates to ask and auto-cleans via execute callback', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-perm-cw-'));
  try {
    const engine = createPermissionEngine({ dataDir });
    const ticketA = engine.issueSessionTicket({ projectId: 'demo', sessionPath: 'chat:cw-a' });
    const ticketB = engine.issueSessionTicket({ projectId: 'demo', sessionPath: 'chat:cw-b' });

    const lease = engine.acquireWrite(ticketA.sessionTicket);
    assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 1);

    for (const category of ['write', 'delete', 'git_write']) {
      const gate = await engine.evaluateAndRequest({
        projectId: 'demo',
        sessionId: ticketA.sessionTicket,
        action: `action_${category}`,
        category,
        summary: `concurrent ${category}`,
      });
      assert.equal(gate.allowed, false);
      assert.equal(gate.pending, true);
      assert.equal(gate.concurrentWrite, true);
      assert.deepEqual(gate.approval.allowOptions, []);
    }

    // Read in same session and write in different session are unaffected
    const readGate = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticketA.sessionTicket,
      action: 'read_file',
      category: 'read',
    });
    assert.equal(readGate.allowed, true);

    const otherSessionWrite = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticketB.sessionTicket,
      action: 'write_file',
      category: 'write',
    });
    assert.equal(otherSessionWrite.allowed, true);

    lease.release();
    assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 0);

    // After release, write is allowed again
    const afterRelease = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticketA.sessionTicket,
      action: 'write_file',
      category: 'write',
    });
    assert.equal(afterRelease.allowed, true);

    // execute callback auto-acquires and releases even on error
    let observedConcurrent = null;
    const execRes = await engine.evaluateAndRequest({
      projectId: 'demo',
      sessionId: ticketA.sessionTicket,
      action: 'write_file',
      category: 'write',
      execute: async () => {
        assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 1);
        observedConcurrent = await engine.evaluateAndRequest({
          projectId: 'demo',
          sessionId: ticketA.sessionTicket,
          action: 'write_file',
          category: 'write',
        });
        return 'ok';
      },
    });
    assert.equal(execRes.allowed, true);
    assert.equal(execRes.result, 'ok');
    assert.equal(observedConcurrent.pending, true);
    assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 0);

    await assert.rejects(
      () => engine.evaluateAndRequest({
        projectId: 'demo',
        sessionId: ticketA.sessionTicket,
        action: 'write_file',
        category: 'write',
        execute: async () => {
          assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 1);
          throw new Error('boom');
        },
      }),
      /boom/,
    );
    assert.equal(engine.getActiveWriteCount(ticketA.sessionTicket), 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('permission-engine: sessionToolActivity caps at 100 most recent sessions', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-perm-cap-'));
  try {
    const engine = createPermissionEngine({ dataDir });
    for (let i = 1; i <= 125; i += 1) {
      const sid = `GB-S${String(i).padStart(3, '0')}`;
      engine.recordToolCall({ sessionId: sid, toolName: 'read_file' });
      if (i === 100) {
        // Touch GB-S001 so it becomes recently active and should survive eviction
        engine.recordToolCall({ sessionId: 'GB-S001', toolName: 'search_files' });
      }
    }
    const activity = engine.getToolActivity();
    const keys = Object.keys(activity.bySession);
    assert.equal(keys.length, 100);
    assert.ok(activity.bySession['GB-S001'], 'Recently refreshed session should be kept');
    assert.equal(activity.bySession['GB-S002'], undefined, 'Oldest session should be evicted');
    assert.ok(activity.bySession['GB-S125'], 'Newest session should be kept');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
