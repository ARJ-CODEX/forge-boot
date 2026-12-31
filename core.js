'use strict';
/* FORGE Boot core logic: pure, dependency-free, unit-tested.
   Device classification and write eligibility live here so the decision
   table can be tested exhaustively without touching any real disk.
   Every refusal is fail-closed: unknown state means no write. */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SYSTEM_MOUNTS = new Set([
  '/', '/boot', '/boot/efi', '/efi', '/usr', '/var', '/etc', '/home',
  '/root', '/opt', '/srv', '[SWAP]',
]);
/* Whole-disk device paths only. Partitions (sda1, nvme0n1p1, mmcblk0p1),
   loop, ram, zram, device-mapper and md paths can never be targets. */
const DISK_PATH_RE = /^\/dev\/(?:sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CATALOG_CAP = 200;

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

const textEncoder = new TextEncoder();
function cleanStr(v, max = 200) {
  if (v == null) return '';
  // Cap by code points first (never split a surrogate pair), then by
  // UTF-8 bytes so a stored/displayed string can never exceed its byte
  // budget (paths, names) just because it is non-ASCII.
  let out = Array.from(
    String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
    .slice(0, max).join('');
  while (out && textEncoder.encode(out).length > max)
    out = Array.from(out).slice(0, -1).join('');
  return out;
}
function cleanMounts(v) {
  if (!Array.isArray(v)) return [];
  const mounts = [...new Set(v.filter(m => typeof m === 'string' && m.length > 0)
    .map(m => cleanStr(m, 512)).filter(Boolean))];
  // System mounts must never be dropped by the cap: a disk whose '/'
  // mount fell off the end of a long mount list would look writable.
  mounts.sort((a, b) =>
    (SYSTEM_MOUNTS.has(b) ? 1 : 0) - (SYSTEM_MOUNTS.has(a) ? 1 : 0));
  return mounts.slice(0, 64);
}

/* Parse `lsblk -J -b -o NAME,PATH,PKNAME,SIZE,TYPE,RM,RO,HOTPLUG,
   MOUNTPOINTS,MODEL,SERIAL,TRAN,FSTYPE,LABEL` output into a flat list.
   Malformed rows are dropped, never guessed. Sizes must be byte numbers
   (the -b flag); human strings are rejected so a missing -b can never
   silently turn "7.7G" into 7 bytes. */
function parseLsblk(jsonText) {
  let data;
  try { data = JSON.parse(String(jsonText || '')); } catch { return null; }
  if (!data || !Array.isArray(data.blockdevices)) return null;
  const out = [];
  const seen = new Set();
  const walk = (node, parentPath, depth) => {
    if (!node || typeof node !== 'object' || depth > 8 || out.length >= 2048) return;
    const path = cleanStr(node.path, 128);
    const name = cleanStr(node.name, 64);
    const size = typeof node.size === 'number' && Number.isFinite(node.size)
      ? Math.trunc(node.size) : null;
    if (path.startsWith('/dev/') && name && size != null && size >= 0 && !seen.has(path)) {
      seen.add(path);
      out.push({
        name,
        path,
        // pkname is a bare kernel name; anything with separators or
        // traversal would break parent linkage and hide a partition's
        // system mount from its disk, so fall back to the tree parent.
        parentPath: /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cleanStr(node.pkname, 64)) &&
            !cleanStr(node.pkname, 64).includes('..')
          ? '/dev/' + cleanStr(node.pkname, 64)
          : (typeof parentPath === 'string' && parentPath.startsWith('/dev/')
            ? parentPath : ''),
        sizeBytes: size,
        type: cleanStr(node.type, 32).toLowerCase(),
        removable: node.rm === true,
        readOnly: node.ro === true,
        hotplug: node.hotplug === true,
        mountpoints: cleanMounts(node.mountpoints),
        model: cleanStr(node.model, 128),
        serial: cleanStr(node.serial, 128),
        transport: cleanStr(node.tran, 32).toLowerCase(),
        fstype: cleanStr(node.fstype, 64),
        label: cleanStr(node.label, 128),
        depth,
      });
    }
    if (Array.isArray(node.children))
      for (const c of node.children)
        walk(c, path.startsWith('/dev/') ? path : parentPath, depth + 1);
  };
  for (const n of data.blockdevices) walk(n, '', 0);
  return out;
}

function childrenOf(devices, diskPath) {
  return devices.filter(d => d.parentPath === diskPath);
}
/* All descendants (partitions and anything nested below them). */
function descendantsOf(devices, diskPath) {
  const out = [];
  const queue = [diskPath];
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift();
    for (const d of devices) {
      if (d.parentPath === cur && !seen.has(d.path)) {
        seen.add(d.path); out.push(d); queue.push(d.path);
      }
    }
  }
  return out;
}
function allMountpoints(devices, disk) {
  const mounts = [...disk.mountpoints];
  for (const d of descendantsOf(devices, disk.path)) mounts.push(...d.mountpoints);
  return mounts;
}
function hasSystemMount(devices, disk) {
  return allMountpoints(devices, disk).some(m => SYSTEM_MOUNTS.has(m));
}
/* Given the source device of `/` (from findmnt) and the lsblk tree, find
   the whole disk that holds the root filesystem. Returns null when it
   cannot be proven — callers must then refuse every write. */
function rootDiskPath(devices, rootSource) {
  const src = cleanStr(rootSource, 256);
  if (!src.startsWith('/dev/')) return null;
  // findmnt may report /dev/sda2[/subvol] for btrfs subvolumes.
  const base = src.replace(/\[.*\]$/, '');
  let node = devices.find(d => d.path === base);
  if (!node) return null;
  const seen = new Set();
  while (node && node.type !== 'disk' && node.parentPath && !seen.has(node.path)) {
    seen.add(node.path);
    node = devices.find(d => d.path === node.parentPath);
  }
  return node && node.type === 'disk' ? node.path : null;
}

function deviceFingerprint(d) {
  return [d.path, d.serial || '', d.model || '', d.sizeBytes,
    d.transport || '', d.removable ? 'rm' : 'fixed'].join('|');
}
function confirmationPhrase(devicePath) {
  return 'ERASE ' + devicePath;
}

/* The write decision table. Returns { eligible, refusals[], warnings[] }
   where each entry is {code, message}. Any refusal blocks the write;
   warnings require explicit acknowledgement in the plan preview. */
function evaluateEligibility({ image, device, devices, rootPath, rootKnown,
  allowNonRemovable = false }) {
  const refusals = [];
  const warnings = [];
  const refuse = (code, message) => refusals.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });

  if (!image || !Number.isFinite(image.sizeBytes) || image.sizeBytes <= 0)
    refuse('image-invalid', 'The selected image is empty or unreadable.');
  if (image && image.checksumStatus === 'mismatch')
    refuse('checksum-mismatch',
      'The image SHA-256 does not match its checksum file. Writing is blocked.');
  if (!device) {
    refuse('device-missing', 'The target device is no longer present.');
    return { eligible: false, refusals, warnings };
  }
  if (!Array.isArray(devices) || !devices.some(d => d && d.path === device.path))
    refuse('listing-incomplete',
      'The device listing is incomplete, so system mounts cannot be ruled out.');
  if (device.type !== 'disk')
    refuse('not-disk', `${device.path} is a ${device.type || 'unknown'} device, not a whole disk.`);
  if (!DISK_PATH_RE.test(device.path))
    refuse('path-not-allowed', `${device.path} is not an allowed whole-disk path.`);
  if (device.readOnly)
    refuse('read-only', `${device.path} is read-only.`);
  if (!Number.isFinite(device.sizeBytes) || device.sizeBytes <= 0)
    refuse('size-unknown', `The size of ${device.path} could not be determined.`);
  if (!rootKnown || !rootPath)
    refuse('root-unknown',
      'The system disk could not be identified, so writing is disabled (fail-closed).');
  else if (device.path === rootPath)
    refuse('system-disk', `${device.path} holds the running system and can never be written.`);
  if (Array.isArray(devices) && hasSystemMount(devices, device))
    refuse('system-mount',
      `${device.path} has a system mount point (/, /boot, /home, swap, or similar).`);
  const removableish = device.removable || device.hotplug;
  if (!removableish && !allowNonRemovable)
    refuse('non-removable',
      `${device.path} is not removable. Enable the non-removable override only if you are certain.`);
  if (!removableish && allowNonRemovable)
    warn('non-removable-override',
      `${device.path} is NOT removable. The override is on: double-check this is really the intended disk.`);
  if (!device.removable && device.hotplug)
    warn('hotplug-only',
      `${device.path} reports hotplug but not removable (common for USB enclosures). Verify the model and serial.`);
  if (image && device.sizeBytes > 0 && image.sizeBytes > device.sizeBytes)
    refuse('image-too-large',
      `The image (${formatBytes(image.sizeBytes)}) is larger than ${device.path} (${formatBytes(device.sizeBytes)}).`);
  if (image && typeof image.path === 'string' && image.path) {
    // The image must not live on the target itself: unmounting would
    // make it vanish (or worse, dd would erase its own source).
    const mounts = Array.isArray(devices)
      ? allMountpoints(devices, device) : device.mountpoints || [];
    const onTarget = image.path === device.path || mounts.filter(m => m !== '/').some(m => {
      const base = m.length > 1 ? m.replace(/\/+$/, '') : m;
      return base && (image.path === base ||
        image.path.startsWith(base === '/' ? '/' : base + '/'));
    });
    if (onTarget)
      refuse('image-on-target',
        'The selected image is stored on the target device. Copy it elsewhere first.');
  }
  if (Array.isArray(devices)) {
    const mounted = descendantsOf(devices, device.path)
      .filter(d => d.mountpoints.length > 0);
    const ownMounted = device.mountpoints.length > 0;
    if (mounted.length || ownMounted)
      warn('mounted-partitions',
        'Mounted partitions on the target will be unmounted before writing. Close files open from this device first.');
  }
  if (image && image.bootable === false)
    warn('not-bootable',
      'No boot structure was detected in this image. It may not start a computer.');
  if (image && image.bootable == null)
    warn('boot-unknown',
      'Bootability of this image could not be determined.');
  if (image && image.checksumStatus !== 'verified' &&
      image.checksumStatus !== 'mismatch')
    warn('checksum-unverified',
      'This image has not been verified against a publisher checksum.');
  if (image && image.sizeBytes > 0 && image.sizeBytes < 1024 * 1024)
    warn('tiny-image', 'This image is smaller than 1 MB, which is unusual for a boot image.');
  return { eligible: refusals.length === 0, refusals, warnings };
}

/* Checksum files: sha256sum format ("<hash>  <name>", "<hash> *<name>"),
   BSD format ("SHA256 (<name>) = <hash>"), or a bare hash. Returns
   [{hash, name}] with lowercase hashes; malformed lines are skipped. */
function parseChecksumFile(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let m = line.match(/^SHA256\s*\((.+)\)\s*=\s*([0-9a-f]{64})$/i);
    if (m) { out.push({ hash: m[2].toLowerCase(), name: cleanStr(m[1], 512) }); continue; }
    m = line.match(/^([0-9a-f]{64})(?:\s+\*?(.+))?$/i);
    if (m) out.push({ hash: m[1].toLowerCase(), name: cleanStr(m[2] || '', 512) });
    if (out.length > 4096) break;
  }
  return out;
}
/* Pick the entry for an image file name. Exact basename match wins; a
   single unnamed entry applies; anything ambiguous returns null so the
   caller reports "no matching entry" instead of guessing. */
function matchChecksum(entries, fileName) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const base = cleanStr(String(fileName || '').split(/[\\/]/).pop(), 512);
  const named = entries.filter(e => e.name);
  const exact = named.filter(e =>
    e.name.split(/[\\/]/).pop() === base);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const hashes = new Set(exact.map(e => e.hash));
    return hashes.size === 1 ? exact[0] : null;
  }
  if (named.length === 0 && entries.length === 1) return entries[0];
  return null;
}

/* Parse one dd status=progress line:
   "123456789 bytes (123 MB, 118 MiB) copied, 1.23 s, 100 MB/s" */
function parseDdProgress(text) {
  let best = null;
  for (const line of String(text || '').split(/[\r\n]+/)) {
    const m = line.match(/(\d+)\s+bytes\b.*copied,\s*([\d.]+)\s*s,\s*([\d.]+\s*\S+\/s)/);
    if (m) best = { bytes: Number(m[1]), seconds: Number(m[2]), rate: m[3] };
  }
  return best;
}

/* Catalog entries are persisted and importable, so they are sanitized
   hard: bounded strings, known enums, no trusted verdicts (imported
   entries must be re-inspected before use). */
const CHECKSUM_STATUSES = new Set(['unverified', 'verified', 'mismatch', 'no-entry']);
function clampTimestamp(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.min(Math.max(Math.trunc(v), 0), Date.now() + 86400000);
}
function sanitizeCatalogEntry(raw, { imported = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // A path with control characters or beyond PATH_MAX bytes must be
  // refused, never silently rewritten into a different file's path.
  if (typeof raw.path !== 'string' ||
      /[\u0000-\u001f\u007f]/.test(raw.path) ||
      textEncoder.encode(raw.path).length > 4096) return null;
  const path = raw.path.trim();
  if (!path.startsWith('/') || path === '/') return null;
  const sizeBytes = Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0
    ? Math.min(Math.trunc(raw.sizeBytes), Number.MAX_SAFE_INTEGER) : 0;
  const entry = {
    id: /^[0-9a-f-]{8,64}$/i.test(String(raw.id || '')) ? String(raw.id) : '',
    path,
    name: cleanStr(raw.name, 256) || cleanStr(path.split('/').pop(), 256) || 'image',
    sizeBytes,
    mtimeMs: clampTimestamp(raw.mtimeMs),
    ino: Number.isFinite(raw.ino) && raw.ino >= 0 ? Math.trunc(raw.ino) : 0,
    format: cleanStr(raw.format, 64),
    volumeLabel: cleanStr(raw.volumeLabel, 128),
    bootable: typeof raw.bootable === 'boolean' ? raw.bootable : null,
    bootSummary: cleanStr(raw.bootSummary, 512),
    sha256: SHA256_RE.test(String(raw.sha256 || ''))
      ? String(raw.sha256).toLowerCase() : '',
    checksumStatus: CHECKSUM_STATUSES.has(raw.checksumStatus)
      ? raw.checksumStatus : 'unverified',
    addedAt: clampTimestamp(raw.addedAt),
    inspectedAt: clampTimestamp(raw.inspectedAt),
    needsReinspect: raw.needsReinspect === true,
  };
  if (imported) {
    // An imported file must never carry a trusted verdict or hash claim.
    entry.bootable = null;
    entry.bootSummary = '';
    entry.sha256 = '';
    entry.checksumStatus = 'unverified';
    entry.needsReinspect = true;
    entry.inspectedAt = 0;
  }
  return entry;
}
function sanitizeCatalog(raw, opts) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenPaths = new Set();
  for (const item of raw) {
    const e = sanitizeCatalogEntry(item, opts);
    if (!e || seenPaths.has(e.path)) continue;
    seenPaths.add(e.path);
    out.push(e);
    if (out.length >= CATALOG_CAP) break;
  }
  return out;
}

function planPreview(plan) {
  return {
    planId: plan.id,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    imageName: plan.image.name,
    imagePath: plan.image.path,
    imageSizeBytes: plan.image.sizeBytes,
    imageSha256: plan.image.sha256,
    checksumStatus: plan.image.checksumStatus,
    bootable: plan.image.bootable,
    bootSummary: plan.image.bootSummary,
    devicePath: plan.device.path,
    deviceModel: plan.device.model,
    deviceSerial: plan.device.serial,
    deviceSizeBytes: plan.device.sizeBytes,
    deviceTransport: plan.device.transport,
    deviceRemovable: plan.device.removable,
    allowNonRemovable: plan.allowNonRemovable === true,
    warnings: plan.warnings,
    confirmationPhrase: confirmationPhrase(plan.device.path),
    commandPreview: 'pkexec dd ' +
      [plan.image.path ? 'if=' + plan.image.path : 'if=<image>',
       'of=' + plan.device.path, 'bs=4M', 'conv=fsync', 'status=progress']
        .map(a => "'" + String(a).replace(/'/g, "'\\''") + "'").join(' '),
    steps: [
      'Re-list devices and re-verify the exact target disk (path, model, serial, size).',
      'Re-hash the image and confirm it is unchanged since this plan was made.',
      'Unmount mounted partitions on the target device.',
      'Write the image with dd (administrator prompt via pkexec).',
      'Read the written bytes back and verify their SHA-256 against the image.',
    ],
  };
}

/* Verified atomic file write for exports (catalog/report): refuses
   symlink and hard-link targets (a save dialog path must never write
   through to another file), writes a random O_EXCL temp file in the
   same directory, fsyncs, renames, then reads the result back and
   compares SHA-256 before claiming success. No temp litter. */
function writeVerifiedFileAtomic(targetPath, data) {
  const target = String(targetPath || '');
  if (!target) return { ok: false, error: 'No destination path.' };
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1)
      return { ok: false,
        error: 'Refusing to write through a link or non-regular file: ' + target };
  } catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, error: e.message };
  }
  const dir = path.dirname(path.resolve(target));
  let tmp = null;
  try {
    for (let attempt = 0; attempt < 8 && !tmp; attempt++) {
      const candidate = path.join(dir,
        '.forge-boot-' + crypto.randomBytes(8).toString('hex') + '.tmp');
      try {
        const fd = fs.openSync(candidate, 'wx', 0o600);
        try { fs.writeSync(fd, buf); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        tmp = candidate;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    if (!tmp) return { ok: false, error: 'Could not create a temporary file.' };
    fs.renameSync(tmp, target);
    tmp = null;
    try {
      const dfd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* directory fsync is best-effort */ }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const back = fs.readFileSync(target);
    const backSha = crypto.createHash('sha256').update(back).digest('hex');
    if (backSha !== sha256)
      return { ok: false, error: 'Read-back verification failed for ' + target };
    return { ok: true, sha256, bytes: buf.length };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

module.exports = {
  SYSTEM_MOUNTS, DISK_PATH_RE, SHA256_RE, CATALOG_CAP,
  formatBytes, cleanStr, parseLsblk, childrenOf, descendantsOf,
  allMountpoints, hasSystemMount, rootDiskPath, deviceFingerprint,
  confirmationPhrase, evaluateEligibility, parseChecksumFile,
  matchChecksum, parseDdProgress, sanitizeCatalogEntry, sanitizeCatalog,
  planPreview, writeVerifiedFileAtomic, clampTimestamp,
};
