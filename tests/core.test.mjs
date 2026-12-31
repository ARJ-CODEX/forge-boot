import test from 'node:test';
import assert from 'node:assert/strict';
import { core, fakeDisk, systemDisk, listingFrom, lsblkJson } from './helpers.mjs';

const image = (over = {}) => ({
  sizeBytes: 2_000_000_000, checksumStatus: 'verified', bootable: true, ...over,
});
function eligibility(rawDevices, over = {}) {
  const listing = listingFrom(rawDevices);
  const device = listing.devices.find(d => d.path === (over.path || '/dev/sdz'));
  return core.evaluateEligibility({
    image: image(over.image), device, devices: listing.devices,
    rootPath: listing.rootPath, rootKnown: listing.rootKnown,
    allowNonRemovable: over.allowNonRemovable === true,
  });
}
const codes = r => r.refusals.map(x => x.code);
const warnCodes = r => r.warnings.map(x => x.code);

test('parseLsblk: tree flattened, null mountpoints dropped, fields cleaned', () => {
  const devices = core.parseLsblk(lsblkJson([systemDisk(), fakeDisk()]));
  assert.equal(devices.length, 4);
  const usb = devices.find(d => d.path === '/dev/sdz');
  assert.equal(usb.removable, true);
  assert.deepEqual(usb.mountpoints, []);
  assert.equal(usb.serial, 'TESTSERIAL1');
  const part = devices.find(d => d.path === '/dev/sda2');
  assert.equal(part.parentPath, '/dev/sda');
  assert.deepEqual(part.mountpoints, ['/']);
});

test('parseLsblk: malformed input and human sizes are rejected, never guessed', () => {
  assert.equal(core.parseLsblk('not json'), null);
  assert.equal(core.parseLsblk('{}'), null);
  assert.equal(core.parseLsblk(''), null);
  const human = core.parseLsblk(lsblkJson([fakeDisk({ size: '16G' })]));
  assert.equal(human.length, 0, 'string size row dropped');
  const dup = core.parseLsblk(lsblkJson([fakeDisk(), fakeDisk()]));
  assert.equal(dup.length, 1, 'duplicate paths deduplicated');
  const evil = core.parseLsblk(lsblkJson([fakeDisk({ path: '/etc/passwd' })]));
  assert.equal(evil.length, 0, 'non-/dev path dropped');
});

test('rootDiskPath: partition, btrfs subvolume, direct disk, unknown', () => {
  const listing = listingFrom([systemDisk(), fakeDisk()]);
  assert.equal(listing.rootPath, '/dev/sda');
  assert.equal(core.rootDiskPath(listing.devices, '/dev/sda2[/@]'), '/dev/sda');
  assert.equal(core.rootDiskPath(listing.devices, '/dev/sda'), '/dev/sda');
  assert.equal(core.rootDiskPath(listing.devices, '/dev/mapper/vg-root'), null);
  assert.equal(core.rootDiskPath(listing.devices, 'overlay'), null);
  assert.equal(core.rootDiskPath(listing.devices, ''), null);
});

test('eligibility: plain removable USB with verified bootable image passes clean', () => {
  const r = eligibility([systemDisk(), fakeDisk()]);
  assert.equal(r.eligible, true);
  assert.deepEqual(r.refusals, []);
  assert.deepEqual(r.warnings, []);
});

test('eligibility decision table: every hard refusal', () => {
  const cases = [
    ['system disk', [systemDisk(), fakeDisk()], { path: '/dev/sda' }, 'system-disk'],
    ['read-only', [systemDisk(), fakeDisk({ ro: true })], {}, 'read-only'],
    ['non-removable default', [systemDisk(), fakeDisk({ rm: false, hotplug: false })], {}, 'non-removable'],
    ['image too large', [systemDisk(), fakeDisk({ size: 1_000_000 })], {}, 'image-too-large'],
    ['checksum mismatch', [systemDisk(), fakeDisk()], { image: { checksumStatus: 'mismatch' } }, 'checksum-mismatch'],
    ['empty image', [systemDisk(), fakeDisk()], { image: { sizeBytes: 0 } }, 'image-invalid'],
    ['zero-size device', [systemDisk(), fakeDisk({ size: 0 })], {}, 'size-unknown'],
  ];
  for (const [name, devices, over, code] of cases) {
    const r = eligibility(devices, over);
    assert.equal(r.eligible, false, name);
    assert.ok(codes(r).includes(code), `${name}: expected ${code}, got ${codes(r)}`);
  }
});

test('eligibility: system mounts on children refuse even when not root disk', () => {
  for (const mount of ['/', '/boot', '/boot/efi', '/home', '[SWAP]', '/var']) {
    const disk = fakeDisk({ children: [{
      name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e9, type: 'part',
      rm: true, ro: false, hotplug: true, mountpoints: [mount],
      model: null, serial: null, tran: 'usb', fstype: 'ext4', label: null,
    }] });
    const r = eligibility([systemDisk(), disk]);
    assert.equal(r.eligible, false, mount);
    assert.ok(codes(r).includes('system-mount'), mount);
  }
});

test('eligibility: partition, loop, and mapper paths can never be targets', () => {
  const listing = listingFrom([systemDisk(), fakeDisk({
    children: [{
      name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e9, type: 'part',
      rm: true, ro: false, hotplug: true, mountpoints: [null],
      model: null, serial: null, tran: 'usb', fstype: null, label: null,
    }],
  })]);
  const part = listing.devices.find(d => d.path === '/dev/sdz1');
  const r = core.evaluateEligibility({
    image: image(), device: part, devices: listing.devices,
    rootPath: listing.rootPath, rootKnown: true,
  });
  assert.equal(r.eligible, false);
  assert.ok(codes(r).includes('not-disk'));
  assert.ok(codes(r).includes('path-not-allowed'));
  for (const bad of ['/dev/loop0', '/dev/ram0', '/dev/zram0', '/dev/dm-0',
    '/dev/md0', '/dev/sda1', '/dev/nvme0n1p1', '/dev/mmcblk0p1', '/dev/sda;rm']) {
    assert.equal(core.DISK_PATH_RE.test(bad), false, bad);
  }
  for (const good of ['/dev/sdb', '/dev/sdaa', '/dev/nvme0n1',
    '/dev/mmcblk0', '/dev/vdb', '/dev/xvdb']) {
    assert.equal(core.DISK_PATH_RE.test(good), true, good);
  }
});

test('eligibility: unknown root disables writing (fail-closed)', () => {
  const listing = listingFrom([fakeDisk()], '/dev/mapper/unknown');
  assert.equal(listing.rootKnown, false);
  const r = core.evaluateEligibility({
    image: image(), device: listing.devices[0], devices: listing.devices,
    rootPath: null, rootKnown: false,
  });
  assert.equal(r.eligible, false);
  assert.ok(codes(r).includes('root-unknown'));
});

test('eligibility: non-removable override warns; hotplug-only warns', () => {
  const fixed = eligibility(
    [systemDisk(), fakeDisk({ rm: false, hotplug: false })],
    { allowNonRemovable: true });
  assert.equal(fixed.eligible, true);
  assert.ok(warnCodes(fixed).includes('non-removable-override'));
  const hotplug = eligibility(
    [systemDisk(), fakeDisk({ rm: false, hotplug: true })]);
  assert.equal(hotplug.eligible, true);
  assert.ok(warnCodes(hotplug).includes('hotplug-only'));
});

test('eligibility: warnings for mounted, unverified, non-bootable, tiny', () => {
  const disk = fakeDisk({ children: [{
    name: 'sdz1', path: '/dev/sdz1', pkname: 'sdz', size: 1e9, type: 'part',
    rm: true, ro: false, hotplug: true, mountpoints: ['/media/user/USB'],
    model: null, serial: null, tran: 'usb', fstype: 'vfat', label: 'USB',
  }] });
  const r = eligibility([systemDisk(), disk], {
    image: { checksumStatus: 'unverified', bootable: false, sizeBytes: 500_000 },
  });
  assert.equal(r.eligible, true);
  for (const code of ['mounted-partitions', 'checksum-unverified',
    'not-bootable', 'tiny-image'])
    assert.ok(warnCodes(r).includes(code), code);
  const unknown = eligibility([systemDisk(), fakeDisk()],
    { image: { bootable: null } });
  assert.ok(warnCodes(unknown).includes('boot-unknown'));
});

test('eligibility: missing device refuses', () => {
  const r = core.evaluateEligibility({
    image: image(), device: null, devices: [], rootPath: '/dev/sda',
    rootKnown: true,
  });
  assert.equal(r.eligible, false);
  assert.ok(codes(r).includes('device-missing'));
});

test('checksum files: sha256sum, BSD, bare, comments, malformed lines', () => {
  const h = 'a'.repeat(64);
  const entries = core.parseChecksumFile([
    '# comment', `${h}  linux.iso`, `${'B'.repeat(64)} *other.img`,
    `SHA256 (bsd.iso) = ${'c'.repeat(64)}`, 'garbage line',
    `${'d'.repeat(63)}  short.iso`, '',
  ].join('\n'));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].name, 'linux.iso');
  assert.equal(entries[1].hash, 'b'.repeat(64));
  assert.equal(entries[2].name, 'bsd.iso');
  assert.deepEqual(core.parseChecksumFile(h), [{ hash: h, name: '' }]);
  assert.deepEqual(core.parseChecksumFile(''), []);
  assert.deepEqual(core.parseChecksumFile(null), []);
});

test('matchChecksum: exact basename, path entries, ambiguity refuses', () => {
  const h1 = 'a'.repeat(64), h2 = 'b'.repeat(64);
  assert.equal(core.matchChecksum(
    [{ hash: h1, name: 'x.iso' }, { hash: h2, name: 'y.iso' }], 'y.iso').hash, h2);
  assert.equal(core.matchChecksum(
    [{ hash: h1, name: 'isos/x.iso' }], 'x.iso').hash, h1);
  assert.equal(core.matchChecksum([{ hash: h1, name: '' }], 'x.iso').hash, h1);
  assert.equal(core.matchChecksum(
    [{ hash: h1, name: 'a.iso' }, { hash: h2, name: 'b.iso' }], 'c.iso'), null);
  assert.equal(core.matchChecksum(
    [{ hash: h1, name: 'x.iso' }, { hash: h2, name: 'x.iso' }], 'x.iso'), null,
    'conflicting duplicates are ambiguous');
  assert.equal(core.matchChecksum([], 'x.iso'), null);
});

test('parseDdProgress: real dd lines, last wins, garbage ignored', () => {
  const p = core.parseDdProgress(
    '1048576 bytes (1.0 MB, 1.0 MiB) copied, 0.01 s, 100 MB/s\r' +
    '4194304 bytes (4.2 MB, 4.0 MiB) copied, 0.04 s, 105 MB/s');
  assert.equal(p.bytes, 4194304);
  assert.equal(p.rate, '105 MB/s');
  assert.equal(core.parseDdProgress('no progress here'), null);
  assert.equal(core.parseDdProgress(''), null);
});

test('catalog sanitize: bounds, enums, dedupe, cap, import distrust', () => {
  const good = core.sanitizeCatalogEntry({
    id: 'abcd1234-ef', path: '/home/u/a.iso', name: 'a.iso', sizeBytes: 10,
    bootable: true, sha256: 'A'.repeat(64), checksumStatus: 'verified',
  });
  assert.equal(good.sha256, 'a'.repeat(64));
  const imported = core.sanitizeCatalogEntry({
    path: '/home/u/a.iso', bootable: true, sha256: 'a'.repeat(64),
    checksumStatus: 'verified',
  }, { imported: true });
  assert.equal(imported.bootable, null);
  assert.equal(imported.sha256, '');
  assert.equal(imported.checksumStatus, 'unverified');
  assert.equal(imported.needsReinspect, true);
  assert.equal(core.sanitizeCatalogEntry({ path: 'relative.iso' }), null);
  assert.equal(core.sanitizeCatalogEntry(null), null);
  assert.equal(core.sanitizeCatalogEntry([1, 2]), null);
  const many = Array.from({ length: 300 }, (_, i) =>
    ({ path: `/home/u/${i}.iso` }));
  many.push({ path: '/home/u/0.iso' });
  const capped = core.sanitizeCatalog(many);
  assert.equal(capped.length, core.CATALOG_CAP);
  assert.equal(new Set(capped.map(e => e.path)).size, capped.length);
  assert.deepEqual(core.sanitizeCatalog('nope'), []);
  const weird = core.sanitizeCatalogEntry({
    path: '/x.iso', checksumStatus: 'pwned', sha256: 'zz', bootable: 'yes',
    name: 'a\u0000b'.repeat(200),
  });
  assert.equal(weird.checksumStatus, 'unverified');
  assert.equal(weird.sha256, '');
  assert.equal(weird.bootable, null);
  assert.ok(weird.name.length <= 256);
});

test('catalog export/import round-trip is stable and distrusting', () => {
  const exported = { images: [{ path: '/home/u/a.iso', name: 'a.iso' },
    { path: '/home/u/b.img', name: 'b.img' }] };
  const once = core.sanitizeCatalog(exported.images, { imported: true });
  const twice = core.sanitizeCatalog(
    once.map(e => ({ path: e.path, name: e.name })), { imported: true });
  assert.deepEqual(
    twice.map(e => [e.path, e.name, e.needsReinspect]),
    once.map(e => [e.path, e.name, e.needsReinspect]));
});

test('fingerprint and phrase pin the exact disk', () => {
  const listing = listingFrom([fakeDisk()]);
  const d = listing.devices[0];
  const fp = core.deviceFingerprint(d);
  assert.ok(fp.includes('/dev/sdz') && fp.includes('TESTSERIAL1'));
  assert.notEqual(fp, core.deviceFingerprint({ ...d, serial: 'OTHER' }));
  assert.notEqual(fp, core.deviceFingerprint({ ...d, sizeBytes: 1 }));
  assert.equal(core.confirmationPhrase('/dev/sdz'), 'ERASE /dev/sdz');
});

test('formatBytes boundaries', () => {
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(512), '512 B');
  assert.equal(core.formatBytes(1024), '1.0 KB');
  assert.equal(core.formatBytes(16_000_000_000), '14.9 GB');
  assert.equal(core.formatBytes(-5), '0 B');
  assert.equal(core.formatBytes(NaN), '0 B');
});
