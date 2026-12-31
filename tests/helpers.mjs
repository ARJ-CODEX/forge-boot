/* Shared fixtures. Everything here is synthetic: ISO images are built
   byte by byte in memory/temp files, device listings are fake JSON,
   and the fake pkexec maps the target device path onto a temporary
   file so the real dd binary runs without ever touching a real disk. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const core = require('../core.js');
export const iso = require('../iso.js');
export const { createWriter, WriteRefusal } = require('../writer.js');
export const root = path.join(import.meta.dirname, '..');

export function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-boot-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SECTOR = 2048;
function descriptor(type) {
  const b = Buffer.alloc(SECTOR);
  b[0] = type;
  b.write('CD001', 1, 'latin1');
  b[6] = 1;
  return b;
}
function bootCatalog({ uefi = true, corruptChecksum = false } = {}) {
  const b = Buffer.alloc(SECTOR);
  // Validation entry.
  b[0] = 0x01; b[1] = 0x00; // x86
  b.write('FORGE Boot test', 4, 'latin1');
  b[30] = 0x55; b[31] = 0xaa;
  let sum = 0;
  for (let i = 0; i < 32; i += 2) sum = (sum + b.readUInt16LE(i)) & 0xffff;
  b.writeUInt16LE((0x10000 - sum) & 0xffff, 28);
  if (corruptChecksum) b[28] ^= 0xff;
  // Initial/default entry: bootable, no emulation.
  b[32] = 0x88; b[33] = 0x00;
  b.writeUInt16LE(4, 32 + 6);
  b.writeUInt32LE(25, 32 + 8);
  if (uefi) {
    // Section header (final) for UEFI with one bootable entry.
    b[64] = 0x91; b[65] = 0xef;
    b.writeUInt16LE(1, 64 + 2);
    b[96] = 0x88; b[97] = 0x00;
    b.writeUInt16LE(1, 96 + 6);
    b.writeUInt32LE(26, 96 + 8);
  }
  return b;
}
/* Build a minimal but structurally real ISO image. */
export function buildIso({ bootable = true, uefi = true, joliet = true,
  volumeId = 'FORGE_TEST', corruptCatalog = false, mbr = false,
  gpt = false, sectors = 40 } = {}) {
  const img = Buffer.alloc(SECTOR * sectors, 0);
  if (mbr || gpt) {
    img[510] = 0x55; img[511] = 0xaa;
    const off = 446;
    img[off] = gpt ? 0x00 : 0x80;
    img[off + 4] = gpt ? 0xee : 0x83;
    img.writeUInt32LE(1, off + 8);
    img.writeUInt32LE(sectors * 4 - 1, off + 12);
  }
  if (gpt) writeGptHeader(img, 512);
  const pvd = descriptor(1);
  pvd.write('LINUX', 8, 'latin1');
  pvd.write(volumeId.padEnd(32), 40, 'latin1');
  pvd.writeUInt32LE(sectors, 80);
  pvd.writeUInt16LE(SECTOR, 128);
  pvd.copy(img, 16 * SECTOR);
  let next = 17;
  if (joliet) {
    const svd = descriptor(2);
    svd[88] = 0x25; svd[89] = 0x2f; svd[90] = 0x45;
    const label = Buffer.from(volumeId + '_J', 'utf16le');
    for (let i = 0; i + 1 < label.length; i += 2) {
      svd[40 + i] = label[i + 1]; svd[41 + i] = label[i];
    }
    svd.writeUInt32LE(sectors, 80);
    svd.writeUInt16LE(SECTOR, 128);
    svd.copy(img, next++ * SECTOR);
  }
  if (bootable) {
    const br = descriptor(0);
    br.write('EL TORITO SPECIFICATION'.padEnd(32), 7, 'latin1');
    br.writeUInt32LE(20, 71); // boot catalog at sector 20
    br.copy(img, next++ * SECTOR);
    bootCatalog({ uefi, corruptChecksum: corruptCatalog }).copy(img, 20 * SECTOR);
  }
  descriptor(255).copy(img, next * SECTOR);
  return img;
}

const CRC32_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf)
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
/* Write a structurally valid GPT header (MyLBA, entry geometry, CRC). */
export function writeGptHeader(img, offset = 512) {
  img.write('EFI PART', offset, 'latin1');
  img.writeUInt32LE(0x00010000, offset + 8);
  img.writeUInt32LE(92, offset + 12);
  img.writeBigUInt64LE(1n, offset + 24); // MyLBA
  img.writeBigUInt64LE(2n, offset + 72); // partition entry LBA
  img.writeUInt32LE(128, offset + 80); // number of entries
  img.writeUInt32LE(128, offset + 84); // entry size
  img.writeUInt32LE(0, offset + 16);
  img.writeUInt32LE(crc32(img.subarray(offset, offset + 92)), offset + 16);
}

export function lsblkJson(devices) {
  return JSON.stringify({ blockdevices: devices });
}
export function fakeDisk(over = {}) {
  return {
    name: 'sdz', path: '/dev/sdz', pkname: null, size: 16_000_000_000,
    type: 'disk', rm: true, ro: false, hotplug: true, mountpoints: [null],
    model: 'Test USB Stick', serial: 'TESTSERIAL1', tran: 'usb',
    fstype: null, label: null, children: [],
    ...over,
  };
}
export function systemDisk() {
  return fakeDisk({
    name: 'sda', path: '/dev/sda', rm: false, hotplug: false,
    model: 'System SSD', serial: 'SYS1', tran: 'sata',
    children: [{
      name: 'sda1', path: '/dev/sda1', pkname: 'sda', size: 500_000_000,
      type: 'part', rm: false, ro: false, hotplug: false,
      mountpoints: ['/boot/efi'], model: null, serial: null, tran: 'sata',
      fstype: 'vfat', label: 'EFI',
    }, {
      name: 'sda2', path: '/dev/sda2', pkname: 'sda', size: 15_000_000_000,
      type: 'part', rm: false, ro: false, hotplug: false,
      mountpoints: ['/'], model: null, serial: null, tran: 'sata',
      fstype: 'ext4', label: 'root',
    }],
  });
}
export function listingFrom(rawDevices, rootSource = '/dev/sda2') {
  const devices = core.parseLsblk(lsblkJson(rawDevices));
  const rootPath = core.rootDiskPath(devices, rootSource);
  return { devices, rootPath, rootKnown: !!rootPath };
}

/* A plan pinned to a real temp image file and a fake device. */
export async function makePlan(dir, { imageBytes, device, warnings = [],
  allowNonRemovable = false, checksumStatus = 'verified',
  expiresInMs = 5 * 60 * 1000 } = {}) {
  const imagePath = path.join(dir, 'test.iso');
  fs.writeFileSync(imagePath, imageBytes);
  const st = fs.statSync(imagePath);
  const sha256 = crypto.createHash('sha256').update(imageBytes).digest('hex');
  const parsed = core.parseLsblk(lsblkJson([device]))[0];
  return {
    plan: {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      expiresAt: Date.now() + expiresInMs,
      image: {
        id: 'img-1', name: 'test.iso', path: imagePath,
        sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), ino: st.ino,
        sha256, checksumStatus, bootable: true, bootSummary: 'test',
      },
      device: parsed,
      deviceFingerprint: core.deviceFingerprint(parsed),
      allowNonRemovable,
      warnings,
    },
    imagePath, sha256,
  };
}

/* Writer deps with a fake pkexec: dd runs for real, but of=/dev/sdz
   and if=/dev/sdz are mapped onto a temp file. Records every spawn. */
export function fakeDeps({ targetFile, listings, unmountCode = 0,
  ddWriteCode = null, verifyFile = null, euid = 1000,
  pkexecPath = '/usr/bin/pkexec', ddPath = '/usr/bin/dd',
  udisksctlPath = '/usr/bin/udisksctl' } = {}) {
  const spawns = [];
  let listingIndex = 0;
  const deps = {
    spawns,
    euid, pkexecPath, ddPath, udisksctlPath,
    listDevices: async () => {
      const l = listings[Math.min(listingIndex, listings.length - 1)];
      listingIndex++;
      return typeof l === 'function' ? l() : l;
    },
    statImage: async p => {
      const st = fs.statSync(p);
      return { sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), ino: st.ino };
    },
    hashImage: (p, opts) => iso.hashFile(p, opts),
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args: [...args] });
      if (cmd === udisksctlPath)
        return spawn(unmountCode === 0 ? '/bin/true' : '/bin/false', [], opts);
      // pkexec dd ... -> real dd with device path mapped to temp file.
      const ddArgs = args.slice(1).map(a => {
        if (a.startsWith('of=/dev/')) return 'of=' + targetFile;
        if (a.startsWith('if=/dev/'))
          return 'if=' + (verifyFile || targetFile);
        return a;
      });
      const isWrite = ddArgs.some(a => a.startsWith('of='));
      if (isWrite && ddWriteCode != null)
        return spawn(ddWriteCode === 0 ? '/bin/true' : '/bin/false', [], opts);
      return spawn('/usr/bin/dd', ddArgs, opts);
    },
  };
  return deps;
}
export const ddSpawns = deps =>
  deps.spawns.filter(s => s.args.some(a => String(a).includes('dd') || a.startsWith('of=')));
