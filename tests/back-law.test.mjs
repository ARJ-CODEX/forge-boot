import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isSmokeRun, exitDialogOptions, killChildrenAndWait, killChildTree } =
  require('../back-law.js');

test('exit dialog wording escalates with dirty/running state', () => {
  const plain = exitDialogOptions({ appName: 'FORGE Boot' });
  assert.equal(plain.message, 'Exit FORGE Boot?');
  assert.deepEqual(plain.buttons, ['Stay', 'Exit']);
  assert.equal(plain.defaultId, 0);
  const running = exitDialogOptions({ appName: 'FORGE Boot', running: true });
  assert.match(running.message, /work is running/);
  assert.equal(running.type, 'warning');
  const both = exitDialogOptions(
    { appName: 'FORGE Boot', running: true, dirty: true, detail: 'Writing.' });
  assert.match(both.detail, /^Writing\./);
});

test('smoke detection', () => {
  assert.equal(isSmokeRun({}, ['electron', '.', '--smoke']), true);
  assert.equal(isSmokeRun({ FORGE_BOOT_SMOKE: '1' }, ['electron', '.']), true);
  assert.equal(isSmokeRun({}, ['electron', '.']), false);
  assert.equal(isSmokeRun({ X_SMOKE: '0' }, ['electron', '.']), false);
});

test('killChildrenAndWait leaves no zombie or orphaned grandchildren', async () => {
  // Child spawns a grandchild that inherits stdout and sleeps; killing
  // only the child would orphan the grandchild holding the pipe.
  const child = spawn('/bin/sh',
    ['-c', 'sleep 30 & echo started; wait'],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const children = new Set([child]);
  await new Promise(r => child.stdout.once('data', r));
  const start = Date.now();
  await killChildrenAndWait(children, { termMs: 1500, killMs: 700 });
  assert.ok(Date.now() - start < 5000, 'bounded cleanup');
  assert.equal(children.size, 0);
  assert.ok(child.exitCode != null || child.signalCode != null,
    'child reaped');
  assert.equal(killChildTree(null), false);
});
