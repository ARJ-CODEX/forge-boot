/* Self bug-hunt regression tests: every test here reproduces a bug that
   was probe-verified by execution against the pre-fix code.
   SAFETY: writer tests use fake listings and temp files only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  core, iso, createWriter, buildIso, fakeDisk, systemDisk, listingFrom,
  lsblkJson, makePlan, fakeDeps, tmpDir, writeGptHeader, root,
} from './helpers.mjs';

const require = createRequire(import.meta.url);
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const IMAGE = buildIso({ sectors: 2600 });
const goodListing = () => listingFrom([systemDisk(), fakeDisk()]);
const ddWriteSpawns = deps => deps.spawns.filter(s =>
  s.args.some(a => String(a).startsWith('of=')));

async function setup(t, over = {}) {
  const dir = tmpDir(t);
  const targetFile = path.join(dir, 'target.bin');
  fs.writeFileSync(targetFile, Buffer.alloc(IMAGE.length + 4096, 0x5a));
  const { plan, imagePath, sha256 } = await makePlan(dir, {
    imageBytes: IMAGE, device: fakeDisk(), ...over.plan,
  });
  const deps = fakeDeps({
    targetFile, listings: over.listings || [goodListing()], ...over.deps,
  });
  return { dir, targetFile, plan, imagePath, sha256, deps,
    writer: createWriter(deps) };
}
const typed = plan => core.confirmationPhrase(plan.device.path);
const mountedChild = {
  name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e10, type: 'part',
  rm: true, ro: false, hotplug: true, mountpoints: ['/media/user/USB'],
  model: null, serial: null, tran: 'usb', fstype: 'vfat', label: 'USB',
};
const mountedListing = () =>
  listingFrom([systemDisk(), fakeDisk({ children: [mountedChild] })]);

test('system mount beyond the old 16-mount cap still refuses', () => {
  const mounts = Array.from({ length: 20 }, (_, i) => '/media/x' + i)
    .concat(['/']);
  const devices = core.parseLsblk(lsblkJson([systemDisk(),
    fakeDisk({ mountpoints: mounts })]));
  const usb = devices.find(d => d.path === '/dev/sdz');
  assert.ok(usb.mountpoints.includes('/'), 'system mount kept by cap');
  const r = core.evaluateEligibility({
    image: { sizeBytes: 2e6, checksumStatus: 'verified', bootable: true },
    device: usb, devices, rootPath: '/dev/sda', rootKnown: true,
  });
  assert.equal(r.eligible, false);
  assert.ok(r.refusals.some(x => x.code === 'system-mount'));
});

test('traversal pkname cannot break parent linkage or hide system mounts', () => {
  const devices = core.parseLsblk(lsblkJson([systemDisk(), fakeDisk({
    children: [{ ...mountedChild, pkname: '../../etc',
      mountpoints: ['/home'] }],
  })]));
  const part = devices.find(d => d.path === '/dev/sdz1');
  assert.equal(part.parentPath, '/dev/sdz');
  assert.equal(core.descendantsOf(devices, '/dev/sdz').length, 1);
  const r = core.evaluateEligibility({
    image: { sizeBytes: 2e6, checksumStatus: 'verified', bootable: true },
    device: devices.find(d => d.path === '/dev/sdz'), devices,
    rootPath: '/dev/sda', rootKnown: true,
  });
  assert.equal(r.eligible, false);
  assert.ok(r.refusals.some(x => x.code === 'system-mount'));
});

test('image stored on the target device is refused', () => {
  const listing = mountedListing();
  const r = core.evaluateEligibility({
    image: { sizeBytes: 2e6, checksumStatus: 'verified', bootable: true,
      path: '/media/user/USB/test.iso' },
    device: listing.devices.find(d => d.path === '/dev/sdz'),
    devices: listing.devices, rootPath: '/dev/sda', rootKnown: true,
  });
  assert.equal(r.eligible, false);
  assert.ok(r.refusals.some(x => x.code === 'image-on-target'));
  // A similarly-prefixed mount of another disk must not false-positive.
  const ok = core.evaluateEligibility({
    image: { sizeBytes: 2e6, checksumStatus: 'verified', bootable: true,
      path: '/media/user/USB2/test.iso' },
    device: listing.devices.find(d => d.path === '/dev/sdz'),
    devices: listing.devices, rootPath: '/dev/sda', rootKnown: true,
  });
  assert.ok(!ok.refusals.some(x => x.code === 'image-on-target'));
});

test('eligibility without a complete listing fails closed', () => {
  const listing = goodListing();
  const device = listing.devices.find(d => d.path === '/dev/sdz');
  for (const devices of [undefined, null, []]) {
    const r = core.evaluateEligibility({
      image: { sizeBytes: 2e6, checksumStatus: 'verified', bootable: true },
      device, devices, rootPath: '/dev/sda', rootKnown: true,
    });
    assert.equal(r.eligible, false);
    assert.ok(r.refusals.some(x => x.code === 'listing-incomplete'));
  }
});

test('cleanStr caps by UTF-8 bytes and never splits a surrogate pair', () => {
  const s = core.cleanStr('a'.repeat(255) + '\u{1F600}\u{1F600}', 256);
  assert.ok(!/[\ud800-\udbff]$/.test(s), 'no lone surrogate at end');
  const emoji = core.cleanStr('\u{1F600}'.repeat(200), 256);
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 256);
  assert.ok(!/[\ud800-\udbff]$/.test(emoji));
});

test('catalog sanitize clamps absurd timestamps, refuses control paths', () => {
  const e = core.sanitizeCatalogEntry({
    path: '/home/u/a.iso', addedAt: 9e15, inspectedAt: 9e15,
    mtimeMs: -5, ino: -3,
  });
  assert.ok(e.addedAt <= Date.now() + 86400000);
  assert.ok(!Number.isNaN(new Date(e.addedAt).getTime()));
  assert.equal(e.mtimeMs, 0);
  assert.equal(e.ino, 0);
  assert.equal(core.sanitizeCatalogEntry({ path: '/home/u/a\nb.iso' }), null);
  assert.equal(core.sanitizeCatalogEntry({ path: '/' }), null);
  assert.equal(core.sanitizeCatalogEntry(
    { path: '/' + 'x'.repeat(5000) + '.iso' }), null);
});

test('GPT magic alone is not trusted; CRC/MyLBA/geometry required', () => {
  const fake = Buffer.alloc(512);
  fake.write('EFI PART', 0, 'latin1');
  fake.writeUInt32LE(92, 12);
  fake.writeBigUInt64LE(999999n, 72);
  assert.equal(iso.parseGptHeader(fake), null);
  const real = Buffer.alloc(512);
  writeGptHeader(real, 0);
  assert.ok(iso.parseGptHeader(real));
  const corrupt = Buffer.from(real);
  corrupt[40] ^= 0xff; // break header CRC
  assert.equal(iso.parseGptHeader(corrupt), null);
});

test('out-of-file boot claims are never reported bootable', () => {
  const desc = [{ type: 1, volumeId: 'P', systemId: '',
    volumeSpaceSize: 40, logicalBlockSize: 2048 },
    { type: 0, isElTorito: true }, { type: 255 }];
  const catalog = { entries: [{ bootable: true, platform: 'UEFI',
    loadLba: 999999, sectorCount: 1 }], bootableEntries: 1 };
  assert.equal(iso.summarizeInspection({ sizeBytes: 40 * 2048,
    descriptors: desc, catalog, mbr: null, gpt: null }).bootable, null);
  const mbr = { partitions: [{ bootable: true, protective: false,
    startLba: 999999, sectors: 100 }],
    hasBootablePartition: true, protective: false };
  const mbrInfo = iso.summarizeInspection({ sizeBytes: 1048576,
    descriptors: [], catalog: null, mbr, gpt: null });
  assert.equal(mbrInfo.bootable, null);
  assert.equal(mbrInfo.mbr.hasBootablePartition, false);
  // Truncated ISO: volume claims far more than the file holds.
  const truncated = iso.summarizeInspection({ sizeBytes: 40 * 2048,
    descriptors: [{ type: 1, volumeId: 'P', systemId: '',
      volumeSpaceSize: 999999, logicalBlockSize: 2048 },
      { type: 0, isElTorito: true }, { type: 255 }],
    catalog: { entries: [{ bootable: true, platform: 'UEFI',
      loadLba: 25, sectorCount: 1 }], bootableEntries: 1 },
    mbr: null, gpt: null });
  assert.equal(truncated.bootable, null);
  assert.match(truncated.bootSummary, /truncated/);
});

test('non-Joliet supplementary descriptor label is not preferred', () => {
  const info = iso.summarizeInspection({ sizeBytes: 40 * 2048,
    descriptors: [{ type: 1, volumeId: 'PRIMARY', systemId: '',
      volumeSpaceSize: 40, logicalBlockSize: 2048 },
      { type: 2, joliet: false, jolietVolumeId: 'GARBAGE' },
      { type: 255 }],
    catalog: null, mbr: null, gpt: null });
  assert.equal(info.volumeLabel, 'PRIMARY');
  assert.equal(info.bootable, false, 'terminator seen, no boot record');
});

test('hashFile refuses a file changed during hashing', async t => {
  const dir = tmpDir(t);
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(32 * 1024 * 1024));
  const pending = iso.hashFile(big);
  setTimeout(() => fs.appendFileSync(big, 'x'), 5);
  await assert.rejects(pending, e => e.code === 'IMAGE_CHANGED');
  // Cancelled empty file is still a cancellation, not a hash.
  const empty = path.join(dir, 'empty.bin');
  fs.writeFileSync(empty, '');
  await assert.rejects(iso.hashFile(empty, { token: { cancelled: true } }),
    e => e.code === 'CANCELLED');
});

test('writer: device swapped during hashing is caught by final re-verify', async t => {
  const swapped = listingFrom([systemDisk(), fakeDisk({ serial: 'OTHER999' })]);
  const { plan, deps, writer } = await setup(t,
    { listings: [goodListing(), swapped] });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'device-changed');
  assert.equal(ddWriteSpawns(deps).length, 0, 'dd never spawned');
});

test('writer: still mounted after reported unmount refuses before dd', async t => {
  const { plan, deps, writer } = await setup(t, {
    listings: [mountedListing()],
    plan: { warnings: [{ code: 'mounted-partitions', message: 'mounted' }] },
  });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'still-mounted');
  assert.equal(ddWriteSpawns(deps).length, 0, 'dd never spawned');
});

test('writer: new warnings after the plan refuse until a fresh plan', async t => {
  const { plan, deps, writer } = await setup(t,
    { listings: [mountedListing(), goodListing()] });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: false, token: { cancelled: false },
  }), e => e.code === 'warnings-changed');
  assert.equal(deps.spawns.length, 0, 'nothing spawned');
});

test('writer: plan expiring during hashing refuses before dd', async t => {
  const { plan, deps } = await setup(t);
  let nowVal = Date.now();
  plan.expiresAt = nowVal + 1000;
  const writer = createWriter({
    ...deps,
    now: () => nowVal,
    hashImage: async (p, o) => { nowVal += 10000; return iso.hashFile(p, o); },
  });
  await assert.rejects(writer.executePlan(plan, {
    typed: typed(plan), ackWarnings: true, token: { cancelled: false },
  }), e => e.code === 'plan-expired');
  assert.equal(ddWriteSpawns(deps).length, 0, 'dd never spawned');
});

test('writer runChild settles when a grandchild holds the pipes', async () => {
  const { runChild } = require('../writer.js');
  const deps = { spawn: (c, a, o) => spawn(c, a, o) };
  const start = Date.now();
  const r = await runChild(deps, '/bin/sh',
    ['-c', 'sleep 5 & echo hi; exit 0'], {});
  assert.equal(r.code, 0);
  assert.ok(Date.now() - start < 3000,
    'settled on exit + grace, not on pipe close');
});

test('verified atomic write refuses symlink/hard-link, verifies by hash', t => {
  const dir = tmpDir(t);
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  const link = path.join(dir, 'out.json');
  fs.symlinkSync(victim, link);
  assert.equal(core.writeVerifiedFileAtomic(link, 'overwrite').ok, false);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  const hard = path.join(dir, 'hard.json');
  fs.linkSync(victim, hard);
  assert.equal(core.writeVerifiedFileAtomic(hard, 'overwrite').ok, false);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  const target = path.join(dir, 'report.json');
  fs.writeFileSync(target, 'old');
  const res = core.writeVerifiedFileAtomic(target, 'new content');
  assert.equal(res.ok, true);
  assert.equal(res.sha256,
    crypto.createHash('sha256').update('new content').digest('hex'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'new content');
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.tmp')), [],
    'no temp litter');
});

test('plan preview shows the exact quoted command', async t => {
  const { plan } = await setup(t);
  const preview = core.planPreview(plan);
  assert.match(preview.commandPreview, /'if=\/[^']*test\.iso'/);
  assert.match(preview.commandPreview, /'of=\/dev\/sdz'/);
});

test('afterPack normalizes install permissions 755/644/755', async t => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'app.bin'), 'x');
  fs.writeFileSync(path.join(dir, 'sub', 'data.txt'), 'x');
  fs.chmodSync(dir, 0o2770);
  fs.chmodSync(path.join(dir, 'sub'), 0o770);
  fs.chmodSync(path.join(dir, 'app.bin'), 0o770);
  fs.chmodSync(path.join(dir, 'sub', 'data.txt'), 0o660);
  const afterPack = require('../scripts/after-pack.js').default;
  await afterPack({ appOutDir: dir });
  const mode = p => fs.statSync(p).mode & 0o777;
  assert.equal(mode(dir), 0o755);
  assert.equal(mode(path.join(dir, 'sub')), 0o755);
  assert.equal(mode(path.join(dir, 'app.bin')), 0o755);
  assert.equal(mode(path.join(dir, 'sub', 'data.txt')), 0o644);
});

test('packaging wiring: afterPack, umask 022, lockfile, Electron 45, deps', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.build.afterPack, 'scripts/after-pack.js');
  assert.match(pkg.scripts['dist:linux'], /^umask 022 && electron-builder/);
  assert.equal(pkg.devDependencies.electron, '^45.8.2');
  for (const file of pkg.build.files) {
    assert.ok(!file.startsWith('../'), 'build file escapes package: ' + file);
    assert.ok(fs.existsSync(path.join(root, file)), 'exists: ' + file);
  }
  for (const needed of ['back-law.js', 'iso.js', 'writer.js', 'core.js'])
    assert.ok(pkg.build.files.includes(needed), needed + ' packaged');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].devDependencies.electron,
    pkg.devDependencies.electron);
  assert.ok(lock.packages['node_modules/electron'].version.startsWith('45.'));
  const ignore = read('.gitignore');
  for (const entry of ['node_modules/', 'dist/', '.env'])
    assert.ok(ignore.includes(entry), entry);
  assert.ok(!ignore.includes('package-lock'), 'lockfile must not be ignored');
  const depends = pkg.build.deb.depends.join(' ');
  assert.match(depends, /udisks2/, 'udisksctl provider packaged');
  assert.match(depends, /libasound2t64/, 't64 alternative present');
  assert.match(depends, /polkitd/, 'pkexec provider alternative present');
  assert.doesNotMatch(JSON.stringify(pkg), /ubuntu/i,
    'no distro name in package metadata/keywords');
});

test('main process: single instance, signals, permissions, guards', () => {
  const main = read('main.js');
  assert.match(main, /requestSingleInstanceLock/);
  assert.match(main, /'SIGTERM'/);
  assert.match(main, /'SIGINT'/);
  assert.match(read('back-law.js'), /before-quit/,
    'signal quit bypasses close guard (Chromium handles SIGTERM)');
  assert.match(main, /setPermissionRequestHandler/);
  assert.match(main, /will-attach-webview/);
  assert.match(main, /INDEX_URL/, 'exact sender URL check');
  assert.match(main, /writeVerifiedFileAtomic/, 'verified exports');
  assert.match(main, /assertNoJob/, 'busy guard on mutations');
  assert.match(main, /catalogLoadPromise/, 'catalog load race guard');
  assert.match(main, /pruneCorruptBackups/, 'corrupt backup pruning');
  assert.match(main, /readTextCapped/, 'capped checksum/catalog reads');
  assert.match(main, /setEntryHash/, 'hash change voids verification');
  assert.doesNotMatch(main, /fsp\.writeFile\(picked\.filePath/,
    'no direct export write-through');
});

test('renderer: modal/drawer inert, focus preservation, busy guards', () => {
  const app = read('app.js');
  assert.match(app, /\$\('#app'\)\.inert = true/, 'modal makes app inert');
  assert.match(app, /updateDrawerInert/, 'drawer inert management');
  assert.match(app, /captureFocus/, 'focus preservation on rerender');
  assert.match(app, /restoreFocus\(savedFocus\)/);
  assert.match(app, /Wait for the running job/, 'busy guards with feedback');
  assert.match(app, /listingError \|\| 'Devices refreshed\.'/,
    'refresh toast is honest about listing failure');
  assert.match(app, /reportHtml\(\)/, 'write report survives navigation');
});
