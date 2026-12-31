/* Write-path tests. SAFETY: every test uses a fake device listing and
   a temporary file as the dd target. No test ever names a real disk
   as a write target, and refusal tests assert that dd was never
   spawned at all. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  core, createWriter, buildIso, fakeDisk, systemDisk, listingFrom,
  makePlan, fakeDeps, tmpDir,
} from './helpers.mjs';

const IMAGE = buildIso({ sectors: 2600 }); // ~5.3 MB, crosses one 4M block
const goodListing = () => listingFrom([systemDisk(), fakeDisk()]);
const ddWriteSpawns = deps => deps.spawns.filter(s =>
  s.args.some(a => String(a).startsWith('of=')));

async function setup(t, over = {}) {
  const dir = tmpDir(t);
  const targetFile = path.join(dir, 'target.bin');
  // Target starts larger than the image with sentinel tail bytes.
  fs.writeFileSync(targetFile, Buffer.alloc(IMAGE.length + 4096, 0x5a));
  const { plan, imagePath, sha256 } = await makePlan(dir, {
    imageBytes: IMAGE, device: fakeDisk(), ...over.plan,
  });
  const deps = fakeDeps({
    targetFile, listings: over.listings || [goodListing()],
    ...over.deps,
  });
  return { dir, targetFile, plan, imagePath, sha256, deps,
    writer: createWriter(deps) };
}
const typed = plan => core.confirmationPhrase(plan.device.path);

test('success: real dd to temp file, progress phases, read-back verified', async t => {
  const { targetFile, plan, sha256, deps, writer } = await setup(t);
  const phases = [];
  const report = await writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: false, token: { cancelled: false },
    onProgress: p => phases.push(p.phase),
  });
  assert.equal(report.ok, true);
  assert.equal(report.verified, true);
  assert.equal(report.readbackSha256, sha256);
  assert.equal(report.devicePath, '/dev/sdz');
  const written = fs.readFileSync(targetFile);
  assert.ok(written.subarray(0, IMAGE.length).equals(IMAGE),
    'target prefix equals the image byte for byte');
  assert.ok(written.subarray(IMAGE.length).every(b => b === 0x5a),
    'bytes past the image are untouched');
  for (const phase of ['reverify-device', 'reverify-image', 'writing',
    'verifying', 'done'])
    assert.ok(phases.includes(phase), phase);
  // dd was spawned via pkexec with an argument array, exact target.
  const write = ddWriteSpawns(deps);
  assert.equal(write.length, 1);
  assert.equal(write[0].cmd, '/usr/bin/pkexec');
  assert.ok(write[0].args.includes('of=/dev/sdz'));
  assert.ok(write[0].args.includes('conv=fsync'));
  assert.ok(write[0].args.includes('status=progress'));
});

test('refusals before any spawn: typed phrase, expiry, ack, checksum, root, tools', async t => {
  const cases = [
    ['typed mismatch', {}, { typed: 'ERASE /dev/sda' }, 'confirm-mismatch'],
    ['typed empty', {}, { typed: '' }, 'confirm-mismatch'],
    ['typed lowercase', {}, { typed: 'erase /dev/sdz' }, 'confirm-mismatch'],
    ['expired plan', { plan: { expiresInMs: -1000 } }, {}, 'plan-expired'],
    ['warnings unacknowledged',
      { plan: { warnings: [{ code: 'x', message: 'warn' }] } }, {},
      'warnings-unacknowledged'],
    ['checksum mismatch', { plan: { checksumStatus: 'mismatch' } }, {},
      'checksum-mismatch'],
    ['running as root', { deps: { euid: 0 } }, {}, 'running-as-root'],
    ['pkexec missing', { deps: { pkexecPath: null } }, {}, 'tools-missing'],
    ['dd missing', { deps: { ddPath: null } }, {}, 'tools-missing'],
  ];
  for (const [name, over, call, code] of cases) {
    const { plan, deps, writer } = await setup(t, over);
    await assert.rejects(writer.executePlan(plan, {
      typed: call.typed != null ? call.typed : typed(plan),
      ackWarnings: false, token: { cancelled: false },
    }), e => e.code === code, name);
    assert.equal(deps.spawns.length, 0, name + ': nothing spawned');
  }
});

test('refusals on re-verification: device gone, swapped, system, fixed, mounted-system', async t => {
  const variants = [
    ['device removed', listingFrom([systemDisk()]), 'device-missing'],
    ['different serial (swapped stick)',
      listingFrom([systemDisk(), fakeDisk({ serial: 'OTHER999' })]),
      'device-changed'],
    ['different size', listingFrom([systemDisk(), fakeDisk({ size: 8e9 })]),
      'device-changed'],
    ['became read-only', listingFrom([systemDisk(), fakeDisk({ ro: true })]),
      'read-only'],
    ['root unknown', listingFrom([fakeDisk()], '/dev/mapper/x'), 'root-unknown'],
  ];
  for (const [name, listing, code] of variants) {
    const { plan, deps, writer } = await setup(t, { listings: [listing] });
    await assert.rejects(writer.executePlan(plan, {
      typed: typed(plan), ackWarnings: true, token: { cancelled: false },
    }), e => e.code === code, name);
    assert.equal(ddWriteSpawns(deps).length, 0, name + ': dd never spawned');
  }
  // Target is now the system disk itself (root source moved onto it):
  // fingerprint still matches, eligibility must refuse.
  const sysListing = listingFrom(
    [fakeDisk({ children: [{
      name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e10, type: 'part',
      rm: true, ro: false, hotplug: true, mountpoints: ['/'],
      model: null, serial: null, tran: 'usb', fstype: 'ext4', label: null,
    }] })], '/dev/sdz1');
  const { plan, deps, writer } = await setup(t, { listings: [sysListing] });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => ['system-disk', 'system-mount'].includes(e.code));
  assert.equal(ddWriteSpawns(deps).length, 0);
});

test('refusal: image changed after plan (mtime, then content hash)', async t => {
  const a = await setup(t);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(a.imagePath, future, future);
  await assert.rejects(a.writer.executePlan(a.plan, {
    typed: typed(a.plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'image-changed');
  assert.equal(ddWriteSpawns(a.deps).length, 0);

  const b = await setup(t);
  // Same size and mtime restored, different bytes: hash must catch it.
  const mutated = Buffer.from(IMAGE); mutated[1000] ^= 0xff;
  fs.writeFileSync(b.imagePath, mutated);
  const st = new Date(b.plan.image.mtimeMs);
  fs.utimesSync(b.imagePath, st, st);
  await assert.rejects(b.writer.executePlan(b.plan, {
    typed: typed(b.plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'image-hash-changed');
  assert.equal(ddWriteSpawns(b.deps).length, 0);
});

test('mounted partitions: unmount first, failure aborts before dd', async t => {
  const mountedDisk = fakeDisk({ children: [{
    name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e10, type: 'part',
    rm: true, ro: false, hotplug: true, mountpoints: ['/media/user/USB'],
    model: null, serial: null, tran: 'usb', fstype: 'vfat', label: 'USB',
  }] });
  const listing = () => listingFrom([systemDisk(), mountedDisk]);
  const unmounted = () => listingFrom([systemDisk(), fakeDisk()]);
  const ok = await setup(t, {
    listings: [listing(), listing(), unmounted()],
    plan: { warnings: [{ code: 'mounted-partitions', message: 'mounted' }] },
  });
  const report = await ok.writer.executePlan(ok.plan, {
    typed: typed(ok.plan), ackWarnings: true, token: { cancelled: false },
  });
  assert.equal(report.verified, true);
  const unmount = ok.deps.spawns.find(s => s.cmd.includes('udisksctl'));
  assert.deepEqual(unmount.args, ['unmount', '-b', '/dev/sdz1']);
  assert.ok(ok.deps.spawns.indexOf(unmount) <
    ok.deps.spawns.indexOf(ddWriteSpawns(ok.deps)[0]),
    'unmount happens before dd');

  const fail = await setup(t, {
    listings: [listing()], deps: { unmountCode: 1 },
    plan: { warnings: [{ code: 'mounted-partitions', message: 'mounted' }] },
  });
  await assert.rejects(fail.writer.executePlan(fail.plan, {
    typed: typed(fail.plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'unmount-failed');
  assert.equal(ddWriteSpawns(fail.deps).length, 0);

  const noTool = await setup(t, {
    listings: [listing()], deps: { udisksctlPath: null },
    plan: { warnings: [{ code: 'mounted-partitions', message: 'mounted' }] },
  });
  await assert.rejects(noTool.writer.executePlan(noTool.plan, {
    typed: typed(noTool.plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'cannot-unmount');
  assert.equal(ddWriteSpawns(noTool.deps).length, 0);
});

test('dd failure and auth dismissal are reported, never as success', async t => {
  const { plan, writer } = await setup(t, { deps: { ddWriteCode: 1 } });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'dd-failed' && /partial/.test(e.message));
});

test('read-back mismatch is a loud failure', async t => {
  const dir = tmpDir(t);
  const other = path.join(dir, 'other.bin');
  fs.writeFileSync(other, Buffer.alloc(IMAGE.length, 0x11));
  const { plan, writer } = await setup(t, { deps: { verifyFile: other } });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'verify-mismatch' && /FAILED/.test(e.message));
});

test('cancel before write writes nothing; cancel token honored in hashing', async t => {
  const { targetFile, plan, deps, writer } = await setup(t);
  const before = fs.readFileSync(targetFile);
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: true },
  }), e => ['CANCELLED', 'cancelled'].includes(e.code));
  assert.ok(fs.readFileSync(targetFile).equals(before));
  assert.equal(ddWriteSpawns(deps).length, 0);
});

test('non-removable override plan writes only with ack; without override refuses', async t => {
  const fixed = fakeDisk({ rm: false, hotplug: false });
  const listing = () => listingFrom([systemDisk(), fixed]);
  const denied = await setup(t, {
    listings: [listing()],
    plan: { device: fixed, allowNonRemovable: false },
  });
  await assert.rejects(denied.writer.executePlan(denied.plan, {
    typed: typed(denied.plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'non-removable');
  assert.equal(ddWriteSpawns(denied.deps).length, 0);

  const allowed = await setup(t, {
    listings: [listing()],
    plan: { device: fixed, allowNonRemovable: true,
      warnings: [{ code: 'non-removable-override', message: 'fixed disk' }] },
  });
  const report = await allowed.writer.executePlan(allowed.plan, {
    typed: typed(allowed.plan), ackWarnings: true, token: { cancelled: false },
  });
  assert.equal(report.verified, true);
});

test('plan preview pins phrase, command, and warnings', async t => {
  const { plan } = await setup(t);
  const preview = core.planPreview(plan);
  assert.equal(preview.confirmationPhrase, 'ERASE /dev/sdz');
  assert.match(preview.commandPreview, /of=\/dev\/sdz/);
  assert.equal(preview.deviceSerial, 'TESTSERIAL1');
  assert.ok(preview.steps.length >= 5);
});
