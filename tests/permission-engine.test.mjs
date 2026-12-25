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
