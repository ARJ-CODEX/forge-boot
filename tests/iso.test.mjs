import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { iso, buildIso, tmpDir, writeGptHeader } from './helpers.mjs';

async function inspect(t, bytes, name = 'test.iso') {
  const dir = tmpDir(t);
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return iso.inspectImageFile(file);
}

test('ISO with El Torito BIOS+UEFI: bootable, labels, catalog entries', async t => {
  const info = await inspect(t, buildIso());
  assert.equal(info.format, 'ISO image');
  assert.equal(info.isIso, true);
  assert.equal(info.bootable, true);
  assert.equal(info.elTorito, true);
  assert.equal(info.volumeLabel, 'FORGE_TEST_J', 'Joliet label preferred');
  assert.equal(info.catalog.bootableEntries, 2);
  assert.deepEqual(info.catalog.entries.map(e => e.platform),
    ['x86 BIOS', 'UEFI']);
  assert.match(info.bootSummary, /ISO 9660/);
  assert.match(info.bootSummary, /El Torito/);
});

test('ISO without boot record: recognized but not bootable', async t => {
  const info = await inspect(t, buildIso({ bootable: false }));
  assert.equal(info.isIso, true);
  assert.equal(info.bootable, false);
  assert.equal(info.elTorito, false);
});

test('ISO with corrupt boot catalog checksum: verdict unknown, not trusted', async t => {
  const info = await inspect(t, buildIso({ corruptCatalog: true }));
  assert.equal(info.elTorito, true);
  assert.equal(info.catalog, null);
  assert.equal(info.bootable, null);
});

test('hybrid ISO (MBR + El Torito) and GPT disk image', async t => {
  const hybrid = await inspect(t, buildIso({ mbr: true }));
  assert.equal(hybrid.hybrid, true);
  assert.equal(hybrid.bootable, true);
  assert.equal(hybrid.mbr.hasBootablePartition, true);
  const gptImg = Buffer.alloc(1024 * 1024, 0);
  gptImg[510] = 0x55; gptImg[511] = 0xaa;
  gptImg[446 + 4] = 0xee;
  gptImg.writeUInt32LE(1, 446 + 8);
  gptImg.writeUInt32LE(2047, 446 + 12);
  writeGptHeader(gptImg, 512);
  const gpt = await inspect(t, gptImg, 'disk.img');
  assert.equal(gpt.format, 'Disk image');
  assert.equal(gpt.gpt, true);
  assert.equal(gpt.bootable, true);
  assert.equal(gpt.mbr.protective, true);
});

test('MBR-only bootable and non-bootable images', async t => {
  const mk = bootFlag => {
    const b = Buffer.alloc(2 * 1024 * 1024, 0);
    b[510] = 0x55; b[511] = 0xaa;
    b[446] = bootFlag; b[446 + 4] = 0x83;
    b.writeUInt32LE(2048, 446 + 8);
    b.writeUInt32LE(4096, 446 + 12);
    return b;
  };
  assert.equal((await inspect(t, mk(0x80), 'a.img')).bootable, true);
  assert.equal((await inspect(t, mk(0x00), 'b.img')).bootable, false);
});

test('unknown, empty, and truncated files never crash and never guess', async t => {
  const random = crypto.randomBytes(100_000);
  const info = await inspect(t, random, 'mystery.bin');
  assert.equal(info.bootable, null);
  assert.equal(info.format, 'Unknown format');
  const empty = await inspect(t, Buffer.alloc(0), 'empty.iso');
  assert.equal(empty.bootable, null);
  assert.equal(empty.sizeBytes, 0);
  const truncated = await inspect(t, buildIso().subarray(0, 17 * 2048));
  assert.equal(truncated.isIso, true);
  assert.equal(truncated.bootable, null,
    'descriptor sequence cut off before terminator: verdict unknown');
});

test('parsers are total under fuzz: random and mutated buffers', () => {
  let seed = 123456789;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 600; i++) {
    const len = Math.floor(rnd() * 5000);
    const buf = Buffer.alloc(len);
    for (let j = 0; j < len; j++) buf[j] = Math.floor(rnd() * 256);
    // Sometimes plant magic so deeper parser paths run.
    if (len > 600 && i % 3 === 0) {
      buf.write('CD001', 1, 'latin1'); buf[6] = 1; buf[0] = i % 4;
      buf[510] = 0x55; buf[511] = 0xaa;
      buf.write('EFI PART', 512, 'latin1');
    }
    assert.doesNotThrow(() => {
      iso.parseVolumeDescriptor(buf);
      iso.parseElToritoCatalog(buf);
      iso.parseMbr(buf);
      iso.parseGptHeader(buf);
      iso.summarizeInspection({ sizeBytes: len, descriptors: [],
        catalog: null, mbr: iso.parseMbr(buf), gpt: iso.parseGptHeader(buf) });
    });
  }
  // Mutations of a valid ISO: flip bytes, parsers must stay total.
  const valid = buildIso();
  for (let i = 0; i < 200; i++) {
    const buf = Buffer.from(valid);
    for (let j = 0; j < 40; j++)
      buf[Math.floor(rnd() * buf.length)] = Math.floor(rnd() * 256);
    assert.doesNotThrow(() => {
      const d = iso.parseVolumeDescriptor(buf.subarray(16 * 2048, 17 * 2048));
      if (d) assert.ok(typeof d.type === 'number');
      iso.parseElToritoCatalog(buf.subarray(20 * 2048, 21 * 2048));
    });
  }
});

test('hashFile: known SHA-256 vector, progress, cancellation', async t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'abc.bin');
  fs.writeFileSync(file, 'abc');
  let lastProgress = null;
  const hash = await iso.hashFile(file, { onProgress: p => { lastProgress = p; } });
  assert.equal(hash,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(lastProgress.bytes, 3);
  assert.equal(lastProgress.totalBytes, 3);
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, crypto.randomBytes(4 * 1024 * 1024));
  await assert.rejects(
    iso.hashFile(big, { token: { cancelled: true } }),
    e => e.code === 'CANCELLED');
  await assert.rejects(iso.hashFile(path.join(dir, 'missing.bin')));
});
