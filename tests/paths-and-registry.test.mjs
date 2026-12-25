import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildUnifiedDiff,
  isDriveRoot,
  resolveSafeWorkspacePath,
  sha256Text,
} from '../src/common/paths.mjs';
import { createWorkspaceRegistry } from '../src/local-mcp/workspace-registry.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('paths: rejects traversal, NUL byte, and protocol URLs', () => {
  const ws = makeTempDir('gb-ws-');
  try {
    assert.throws(() => resolveSafeWorkspacePath(ws, '../outside.txt'), /越界/);
    assert.throws(() => resolveSafeWorkspacePath(ws, 'a\0b.txt'), /空字节/);
    assert.throws(() => resolveSafeWorkspacePath(ws, 'file:///etc/passwd'), /协议/);
    const ok = resolveSafeWorkspacePath(ws, 'src/hello.js');
    assert.equal(ok.relPosix, 'src/hello.js');
    assert.equal(isDriveRoot(path.parse(ws).root), true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('paths: diff and sha256 helpers work cleanly', () => {
  const diff = buildUnifiedDiff('a.txt', 'one\ntwo\n', 'one\nTWO\nthree\n');
  assert.match(diff.diff, /-two/);
  assert.match(diff.diff, /\+TWO/);
  assert.equal(diff.addedLines, 2);
  assert.equal(diff.removedLines, 1);
  assert.equal(sha256Text('abc').length, 64);
});

test('workspace-registry: nested resolution and drive root guard', () => {
  const root = makeTempDir('gb-reg-');
  const dataDir = path.join(root, 'data');
  const parentDir = path.join(root, 'parent');
  const childDir = path.join(parentDir, 'child');
  fs.mkdirSync(childDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  try {
    const reg = createWorkspaceRegistry({ dataDir });
    assert.throws(() => reg.addProject({ path: path.parse(root).root }), /磁盘根目录/);
    const p1 = reg.addProject({ path: parentDir, name: 'parent' });
    const p2 = reg.addProject({ path: childDir, name: 'child' });
    assert.equal(p1.isDefault, true);
    assert.equal(reg.resolveProjectForPath(path.join(childDir, 'file.js')).id, p2.id);
    assert.equal(reg.isNestedChildPath(p1, path.join(childDir, 'file.js')), true);
    assert.equal(reg.removeProject(p1.id).defaultProjectId, p2.id);
    assert.equal(fs.existsSync(parentDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
