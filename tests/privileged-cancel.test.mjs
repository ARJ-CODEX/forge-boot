/* Regression: privileged (root dd via pkexec) cancel/exit honesty and
   chrome-sandbox setuid preservation. SAFETY: fake listings, temp
   files, stubbed EPERM-kill children only — never a real device. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import {
  core, buildIso, fakeDisk, systemDisk, listingFrom,
  makePlan, fakeDeps, tmpDir, root,
} from './helpers.mjs';
const require = createRequire(import.meta.url);
const { createWriter, requestCancel, isPrivilegedToken } =
  require('../writer.js');
const { installBackLaw, killChildTree } = require('../back-law.js');

const IMAGE = buildIso({ sectors: 2600 });

test('requestCancel refuses during privileged phase, never kills, never claims cancelled', () => {
  for (const phase of ['writing', 'verifying']) {
    let kills = 0;
    const token = {
      cancelled: false, phase, privileged: true,
      child: { pid: undefined, kill() {
        const e = new Error('kill EPERM'); e.code = 'EPERM'; throw e;
      } },
    };
    const r = requestCancel(token, () => { kills++; return false; });
    assert.equal(r.ok, false, phase);
    assert.equal(r.cancellable, false, phase);
    assert.equal(r.state, 'privileged-running', phase);
    assert.match(r.message, /cannot be stopped/);
    assert.match(r.message, /read-back verification will still run/);
    assert.equal(token.cancelled, false, 'no cancelled claim: ' + phase);
    assert.equal(kills, 0, 'no futile EPERM kill attempted: ' + phase);
    assert.equal(isPrivilegedToken(token), true);
  }
  // The raw kill helper indeed swallows EPERM (root child) — which is
  // exactly why cancel must be refused instead of reported as done.
  assert.equal(killChildTree({ pid: undefined, kill() {
    const e = new Error('kill EPERM'); e.code = 'EPERM'; throw e;
  } }, 'SIGTERM'), false);
});

test('requestCancel before the write still cancels and kills the child', () => {
  let kills = 0;
  const token = { cancelled: false, phase: 'hashing-image',
    child: { pid: undefined, kill: () => true } };
  const r = requestCancel(token, () => { kills++; return true; });
  assert.equal(r.ok, true);
  assert.equal(r.cancellable, true);
  assert.equal(token.cancelled, true);
  assert.equal(kills, 1);
});

test('cancel attempted during write+verify: refused, write completes, read-back still verified', async t => {
  const dir = tmpDir(t);
  const targetFile = path.join(dir, 'target.bin');
  fs.writeFileSync(targetFile, Buffer.alloc(IMAGE.length + 4096, 0x5a));
  const { plan, sha256 } = await makePlan(dir,
    { imageBytes: IMAGE, device: fakeDisk() });
  const deps = fakeDeps({ targetFile,
    listings: [listingFrom([systemDisk(), fakeDisk()])] });
  const writer = createWriter(deps);
  const token = { cancelled: false, child: null };
  const attempts = [];
  const report = await writer.executePlan(plan, {
    typed: core.confirmationPhrase(plan.device.path),
    ackWarnings: false, token,
    onProgress: p => {
      if (p.phase === 'writing' || p.phase === 'verifying')
        attempts.push([p.phase, requestCancel(token)]);
    },
  });
  assert.ok(attempts.length >= 2, 'cancel attempted in both phases');
  for (const [phase, r] of attempts) {
    assert.equal(r.cancellable, false, phase);
    assert.equal(r.state, 'privileged-running', phase);
  }
  assert.equal(token.cancelled, false, 'never claimed cancelled/partial');
  assert.equal(report.ok, true);
  assert.equal(report.verified, true, 'read-back ran after refused cancel');
  assert.equal(report.readbackSha256, sha256);
  assert.equal(token.privileged, false, 'privileged flag cleared at end');
  assert.ok(fs.readFileSync(targetFile).subarray(0, IMAGE.length)
    .equals(IMAGE));
});

test('cancel before writing still aborts with nothing written', async t => {
  const dir = tmpDir(t);
  const targetFile = path.join(dir, 'target.bin');
  const sentinel = Buffer.alloc(IMAGE.length + 4096, 0x5a);
  fs.writeFileSync(targetFile, sentinel);
  const { plan } = await makePlan(dir,
    { imageBytes: IMAGE, device: fakeDisk() });
  const deps = fakeDeps({ targetFile,
    listings: [listingFrom([systemDisk(), fakeDisk()])] });
  const writer = createWriter(deps);
  const token = { cancelled: false, child: null };
  await assert.rejects(writer.executePlan(plan, {
    typed: core.confirmationPhrase(plan.device.path),
    ackWarnings: false, token,
    onProgress: p => {
      if (p.phase === 'hashing-image') requestCancel(token);
    },
  }), e => ['CANCELLED', 'cancelled'].includes(e.code));
  assert.ok(fs.readFileSync(targetFile).equals(sentinel),
    'target untouched');
  assert.equal(deps.spawns.filter(s =>
    s.args.some(a => String(a).startsWith('of='))).length, 0,
    'dd write never spawned');
});

test('exit blocked (Stay only) while privileged; allowed after', async () => {
  let blocked = 'Privileged write running; cannot exit.';
  let cleanups = 0;
  const dialogs = [];
  const app = new EventEmitter();
  const backLaw = installBackLaw({
    app, appName: 'FORGE Boot',
    dialog: { showMessageBox: async (win, opts) => {
      dialogs.push(opts); return { response: 1 }; // user picks Exit if offered
    } },
    ipcMain: { handle() {} },
    getRunning: () => true,
    getExitBlock: () => blocked,
    cleanup: async () => { cleanups++; },
  });
  const win = new EventEmitter();
  let closed = false;
  win.isDestroyed = () => false;
  win.close = () => { closed = true; };
  backLaw.guard(win);

  // before-quit is prevented while blocked.
  let prevented = false;
  app.emit('before-quit', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(cleanups, 0);

  // Window close offers Stay only and does not close or clean up,
  // even though the dialog stub answers index 1.
  let preventedClose = false;
  win.emit('close', { preventDefault: () => { preventedClose = true; } });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(preventedClose, true);
  assert.deepEqual(dialogs.at(-1).buttons, ['Stay']);
  assert.match(dialogs.at(-1).detail, /Privileged write/);
  assert.equal(closed, false);
  assert.equal(cleanups, 0);

  // Once the privileged phase ends, normal Stay/Exit works again.
  blocked = '';
  win.emit('close', { preventDefault() {} });
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(dialogs.at(-1).buttons, ['Stay', 'Exit']);
  assert.equal(cleanups, 1);
  assert.equal(closed, true);
});

test('afterPack preserves chrome-sandbox setuid 4755, normalizes the rest', async t => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'chrome-sandbox'), 'x');
  fs.writeFileSync(path.join(dir, 'app.bin'), 'x');
  fs.writeFileSync(path.join(dir, 'sub', 'data.txt'), 'x');
  fs.chmodSync(dir, 0o2770);
  fs.chmodSync(path.join(dir, 'sub'), 0o770);
  fs.chmodSync(path.join(dir, 'chrome-sandbox'), 0o4755);
  fs.chmodSync(path.join(dir, 'app.bin'), 0o770);
  fs.chmodSync(path.join(dir, 'sub', 'data.txt'), 0o660);
  const afterPack = require('../scripts/after-pack.js').default;
  await afterPack({ appOutDir: dir });
  const mode = p => fs.statSync(p).mode & 0o7777;
  assert.equal(mode(path.join(dir, 'chrome-sandbox')), 0o4755,
    'setuid bit preserved');
  assert.equal(mode(dir), 0o755);
  assert.equal(mode(path.join(dir, 'sub')), 0o755);
  assert.equal(mode(path.join(dir, 'app.bin')), 0o755);
  assert.equal(mode(path.join(dir, 'sub', 'data.txt')), 0o644);
});

test('guide/main claims match the non-cancellable privileged reality', () => {
  const guide = fs.readFileSync(path.join(root, 'GUIDE.md'), 'utf8');
  const guideJs = fs.readFileSync(path.join(root, 'guide.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  for (const text of [guide, guideJs]) {
    assert.doesNotMatch(text, /write can be cancelled/);
    assert.match(text, /cannot be stopped from FORGE Boot/);
    assert.match(text, /Exit is not offered at all/);
    assert.match(text, /will not exit and leave it orphaned/);
  }
  assert.match(main, /requestCancel\(activeJob\.token\)/);
  assert.match(main, /getExitBlock/);
  assert.match(main, /waiting for it ' \+\s*\n?\s*'to finish before exiting/);
  assert.doesNotMatch(main, /a running dd is killed/);
});
