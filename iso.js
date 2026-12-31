'use strict';
/* FORGE Boot image inspection: ISO 9660 volume descriptors, El Torito
   boot catalog, MBR and GPT signatures. Read-only, bounded reads, and
   every parser is total: malformed input yields "not detected", never
   a crash and never a guessed verdict. */
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');

const SECTOR = 2048;

function ascii(buf, start, len) {
  if (!buf || start < 0 || start + len > buf.length) return '';
  return buf.toString('latin1', start, start + len)
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}
function isCd001(buf, off) {
  return buf && off + 7 <= buf.length &&
    buf.toString('latin1', off + 1, off + 6) === 'CD001' && buf[off + 6] === 1;
}

/* Parse one 2048-byte volume descriptor sector. Types: 0 boot record,
   1 primary, 2 supplementary (Joliet when escape sequences say so),
   255 terminator. */
function parseVolumeDescriptor(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < SECTOR || !isCd001(buf, 0))
    return null;
  const type = buf[0];
  const out = { type };
  if (type === 0) {
    out.bootSystemId = ascii(buf, 7, 32);
    out.bootId = ascii(buf, 39, 32);
    out.isElTorito = out.bootSystemId.startsWith('EL TORITO SPECIFICATION');
    out.bootCatalogLba = buf.readUInt32LE(71);
  } else if (type === 1 || type === 2) {
    out.systemId = ascii(buf, 8, 32);
    out.volumeId = ascii(buf, 40, 32);
    out.volumeSpaceSize = buf.readUInt32LE(80);
    out.logicalBlockSize = buf.readUInt16LE(128);
    if (type === 2) {
      const esc = buf.subarray(88, 91);
      out.joliet = esc[0] === 0x25 && esc[1] === 0x2f &&
        (esc[2] === 0x40 || esc[2] === 0x43 || esc[2] === 0x45);
      // Joliet volume id is UCS-2BE; decode when it looks like text.
      try {
        const raw = buf.subarray(40, 72);
        const swapped = Buffer.alloc(raw.length);
        for (let i = 0; i + 1 < raw.length; i += 2) {
          swapped[i] = raw[i + 1]; swapped[i + 1] = raw[i];
        }
        out.jolietVolumeId = swapped.toString('utf16le')
          .replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      } catch { out.jolietVolumeId = ''; }
    }
  }
  return out;
}

const PLATFORMS = { 0x00: 'x86 BIOS', 0x01: 'PowerPC', 0xef: 'UEFI' };
function parseBootEntry(buf, off, platformId) {
  if (off + 32 > buf.length) return null;
  const indicator = buf[off];
  if (indicator !== 0x88 && indicator !== 0x00) return null;
  return {
    bootable: indicator === 0x88,
    platform: PLATFORMS[platformId] || `platform 0x${platformId.toString(16)}`,
    mediaType: buf[off + 1] & 0x0f,
    loadSegment: buf.readUInt16LE(off + 2),
    systemType: buf[off + 4],
    sectorCount: buf.readUInt16LE(off + 6),
    loadLba: buf.readUInt32LE(off + 8),
  };
}
/* Parse an El Torito boot catalog (first sector is enough for the
   validation entry, initial entry, and section headers that follow).
   The validation entry checksum (16-bit words summing to zero) must
   hold, otherwise the catalog is not trusted. */
function parseElToritoCatalog(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  if (buf[0] !== 0x01) return null;               // validation entry
  if (buf[30] !== 0x55 || buf[31] !== 0xaa) return null;
  let sum = 0;
  for (let i = 0; i < 32; i += 2) sum = (sum + buf.readUInt16LE(i)) & 0xffff;
  if (sum !== 0) return null;
  const platformId = buf[1];
  const entries = [];
  const initial = parseBootEntry(buf, 32, platformId);
  if (initial) entries.push(initial);
  // Section headers (0x90 more follow / 0x91 final) each introduce
  // entries for another platform, e.g. a UEFI entry beside BIOS.
  let off = 64;
  let guard = 0;
  while (off + 32 <= buf.length && guard++ < 32) {
    const header = buf[off];
    if (header !== 0x90 && header !== 0x91) break;
    const sectionPlatform = buf[off + 1];
    const count = buf.readUInt16LE(off + 2);
    if (count > 64) break;
    off += 32;
    for (let i = 0; i < count && off + 32 <= buf.length; i++, off += 32) {
      const e = parseBootEntry(buf, off, sectionPlatform);
      if (e) entries.push(e);
    }
    if (header === 0x91) break;
  }
  return {
    platform: PLATFORMS[platformId] || `platform 0x${platformId.toString(16)}`,
    entries,
    bootableEntries: entries.filter(e => e.bootable).length,
  };
}

function parseMbr(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 512) return null;
  if (buf[510] !== 0x55 || buf[511] !== 0xaa) return null;
  const partitions = [];
  for (let i = 0; i < 4; i++) {
    const off = 446 + i * 16;
    const type = buf[off + 4];
    const sectors = buf.readUInt32LE(off + 12);
    if (type === 0 || sectors === 0) continue;
    partitions.push({
      index: i + 1,
      bootable: buf[off] === 0x80,
      type,
      protective: type === 0xee,
      startLba: buf.readUInt32LE(off + 8),
      sectors,
    });
  }
  return { signature: true, partitions,
    hasBootablePartition: partitions.some(p => p.bootable),
    protective: partitions.some(p => p.protective) };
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
/* A GPT header is trusted only with a valid header CRC32, MyLBA=1,
   and sane partition-entry geometry. Magic bytes alone prove nothing:
   any file can carry 'EFI PART' at offset 512. */
function parseGptHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 92) return null;
  if (buf.toString('latin1', 0, 8) !== 'EFI PART') return null;
  const headerSize = buf.readUInt32LE(12);
  if (headerSize < 92 || headerSize > 512 || headerSize > buf.length)
    return null;
  if (buf.readUInt32LE(8) === 0) return null; // revision
  if (buf.readBigUInt64LE(24) !== 1n) return null; // MyLBA
  const partitionEntryLba = buf.readBigUInt64LE(72);
  const numEntries = buf.readUInt32LE(80);
  const entrySize = buf.readUInt32LE(84);
  if (partitionEntryLba < 2n || partitionEntryLba > 0x100000000n) return null;
  if (numEntries < 1 || numEntries > 4096) return null;
  if (entrySize < 128 || entrySize > 4096 || entrySize % 8 !== 0) return null;
  const storedCrc = buf.readUInt32LE(16);
  const header = Buffer.from(buf.subarray(0, headerSize));
  header.writeUInt32LE(0, 16);
  if (crc32(header) !== storedCrc) return null;
  return { revision: buf.readUInt32LE(8), headerSize,
    partitionEntryLba: Number(partitionEntryLba), numEntries, entrySize };
}

/* Combine the pieces into an honest verdict. bootable is true only
   with positive evidence (El Torito bootable entry, bootable MBR
   partition, or GPT), false when the format is recognized but carries
   no boot structure, and null when nothing is recognized. */
function summarizeInspection({ sizeBytes, descriptors, catalog, mbr, gpt }) {
  const primary = descriptors.find(d => d.type === 1);
  const supplementary = descriptors.find(d => d.type === 2);
  const bootRecord = descriptors.find(d => d.type === 0 && d.isElTorito);
  const terminator = descriptors.some(d => d.type === 255);
  const isIso = !!primary;
  const parts = [];
  let bootable = null;
  if (isIso) parts.push('ISO 9660');
  if (supplementary && supplementary.joliet) parts.push('Joliet');
  // A primary descriptor claiming more volume than the file holds means
  // the image is truncated; a boot claim from it cannot be trusted.
  const truncatedIso = !!(primary && primary.volumeSpaceSize > 0 &&
    [512, 1024, 2048, 4096].includes(primary.logicalBlockSize) &&
    primary.volumeSpaceSize * primary.logicalBlockSize > sizeBytes);
  if (bootRecord && catalog) {
    const validBootable = catalog.entries.filter(e => e.bootable &&
      e.loadLba > 0 && e.loadLba * SECTOR < sizeBytes);
    const invalidBootable = catalog.entries.some(e => e.bootable &&
      !(e.loadLba > 0 && e.loadLba * SECTOR < sizeBytes));
    if (validBootable.length) {
      parts.push(`El Torito (${validBootable.map(e => e.platform).join(', ')})`);
      bootable = true;
    } else if (invalidBootable) {
      parts.push('El Torito (boot image outside the file)');
      bootable = null;
    } else {
      parts.push('El Torito (no bootable entry)');
      bootable = false;
    }
  } else if (bootRecord) {
    parts.push('El Torito boot record (catalog unreadable)');
    bootable = null;
  }
  if (gpt) { parts.push('GPT'); if (bootable == null) bootable = true; }
  const validPartitions = mbr ? mbr.partitions.filter(part =>
    sizeBytes > 0 && part.startLba * 512 < sizeBytes) : [];
  const hasValidBootable = validPartitions.some(part => part.bootable);
  if (mbr && mbr.partitions.length && !validPartitions.length) {
    parts.push('MBR (partitions outside the file)');
    if (bootable == null) bootable = null;
  } else if (mbr && validPartitions.length) {
    parts.push(mbr.protective && gpt ? 'protective MBR'
      : `MBR (${validPartitions.length} partition${validPartitions.length === 1 ? '' : 's'}` +
        `${hasValidBootable ? ', bootable' : ''})`);
    if (bootable == null)
      bootable = hasValidBootable || mbr.protective;
  } else if (mbr && !isIso && !gpt) {
    parts.push('MBR signature, no partitions');
    if (bootable == null) bootable = false;
  }
  if (truncatedIso) {
    parts.push('truncated ISO (volume larger than the file)');
    if (bootable === true) bootable = null;
  }
  if (isIso && bootable == null && !bootRecord)
    bootable = terminator ? false : null;
  const format = isIso ? 'ISO image'
    : gpt || mbr ? 'Disk image' : 'Unknown format';
  const volumeLabel = (supplementary && supplementary.joliet &&
      supplementary.jolietVolumeId) ||
    (primary && primary.volumeId) || '';
  return {
    sizeBytes,
    format,
    isIso,
    volumeLabel,
    systemId: primary ? primary.systemId : '',
    volumeSpaceSize: primary ? primary.volumeSpaceSize : 0,
    logicalBlockSize: primary ? primary.logicalBlockSize : 0,
    elTorito: !!bootRecord,
    catalog,
    mbr: mbr ? { partitions: validPartitions.length,
      hasBootablePartition: hasValidBootable,
      protective: mbr.protective } : null,
    gpt: !!gpt,
    hybrid: !!(isIso && (mbr || gpt)),
    bootable,
    bootSummary: parts.length ? parts.join(' · ') : 'No recognized boot structure',
  };
}

async function readRange(handle, start, length, fileSize) {
  if (start >= fileSize || length <= 0) return Buffer.alloc(0);
  const want = Math.min(length, fileSize - start);
  const buf = Buffer.alloc(want);
  let done = 0;
  while (done < want) {
    const { bytesRead } = await handle.read(buf, done, want - done, start + done);
    if (bytesRead <= 0) break;
    done += bytesRead;
  }
  return buf.subarray(0, done);
}

/* Inspect an image file with bounded reads only (descriptors, boot
   catalog, first two sectors) — never loads the image into memory. */
async function inspectImageFile(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error('Not a regular file.');
    const sizeBytes = st.size;
    const head = await readRange(handle, 0, 512, sizeBytes);
    const gptSector = await readRange(handle, 512, 512, sizeBytes);
    const descriptors = [];
    let catalog = null;
    for (let sector = 16; sector < 48; sector++) {
      const buf = await readRange(handle, sector * SECTOR, SECTOR, sizeBytes);
      if (buf.length < SECTOR) break;
      const d = parseVolumeDescriptor(buf);
      if (!d) break;
      descriptors.push(d);
      if (d.type === 255) break;
      if (d.type === 0 && d.isElTorito && Number.isFinite(d.bootCatalogLba) &&
          d.bootCatalogLba > 0 && d.bootCatalogLba < 0x40000000) {
        const catBuf = await readRange(
          handle, d.bootCatalogLba * SECTOR, SECTOR, sizeBytes);
        catalog = parseElToritoCatalog(catBuf);
      }
    }
    return summarizeInspection({
      sizeBytes, descriptors, catalog,
      mbr: parseMbr(head), gpt: parseGptHeader(gptSector),
    });
  } finally {
    await handle.close().catch(() => {});
  }
}

/* Streaming SHA-256 with progress and cooperative cancellation. */
function hashFile(filePath, { onProgress, token } = {}) {
  return new Promise((resolve, reject) => {
    let before = null, total = 0, done = 0;
    try {
      before = fs.statSync(filePath);
      total = before.size;
    } catch (e) { return reject(e); }
    if (token && token.cancelled) {
      const e = new Error('Cancelled.'); e.code = 'CANCELLED';
      return reject(e);
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    let settled = false;
    const finish = (err, value) => {
      if (settled) return; settled = true;
      if (err) reject(err); else resolve(value);
    };
    stream.on('data', chunk => {
      if (token && token.cancelled) {
        stream.destroy();
        const e = new Error('Cancelled.'); e.code = 'CANCELLED';
        return finish(e);
      }
      hash.update(chunk);
      done += chunk.length;
      if (onProgress) onProgress({ bytes: done, totalBytes: total });
    });
    stream.on('error', e => finish(e));
    stream.on('end', () => {
      if (token && token.cancelled) {
        const e = new Error('Cancelled.'); e.code = 'CANCELLED';
        return finish(e);
      }
      // A file changed mid-hash yields a hash of mixed bytes that
      // matches nothing on disk; refuse instead of reporting it.
      let after = null;
      try { after = fs.statSync(filePath); } catch { /* handled below */ }
      if (!after || done !== total || after.size !== before.size ||
          after.ino !== before.ino ||
          Math.trunc(after.mtimeMs) !== Math.trunc(before.mtimeMs)) {
        const e = new Error('The image file changed while it was being hashed.');
        e.code = 'IMAGE_CHANGED';
        return finish(e);
      }
      finish(null, hash.digest('hex'));
    });
  });
}

module.exports = {
  SECTOR, parseVolumeDescriptor, parseElToritoCatalog, parseMbr,
  parseGptHeader, summarizeInspection, inspectImageFile, hashFile, crc32,
};
