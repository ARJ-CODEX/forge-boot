'use strict';
/* FORGE Boot main process. Sandboxed renderer, narrow validated IPC,
   no shell anywhere: every external tool is spawned with an argument
   array. The renderer can never name a device to write to directly —
   it can only ask for a plan (image id + device path from the latest
   listing) and then execute that stored plan with the typed phrase.
   All write guards live in writer.js and are re-checked there. */
const { app, BrowserWindow, ipcMain, shell, dialog, session } = require('electron');
const { installBackLaw, killChildrenAndWait, waitUntil, killChildTree,
  watchChildExit } = require('./back-law');
const { pathToFileURL } = require('url');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('./core');
const iso = require('./iso');
const { createWriter, requestCancel, isPrivilegedToken } = require('./writer');

const children = new Set();
const plans = new Map();
let win = null;
let catalog = [];
let catalogLoaded = false;
let lastListing = { devices: [], rootPath: null, rootKnown: false, at: 0 };
let lastReport = null;
let activeJob = null; // {kind, token}
let writeChain = Promise.resolve();
let catalogLoadPromise = null;
let catalogDiskState = 'unknown';
let catalogQuarantineFailed = false;
let listingGen = 0;
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

function findTool(candidates) {
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* next */ }
  }
  return null;
}
const TOOLS = {
  lsblk: findTool(['/usr/bin/lsblk', '/bin/lsblk']),
  findmnt: findTool(['/usr/bin/findmnt', '/bin/findmnt']),
  pkexec: findTool(['/usr/bin/pkexec', '/bin/pkexec']),
  dd: findTool(['/usr/bin/dd', '/bin/dd']),
  udisksctl: findTool(['/usr/bin/udisksctl', '/bin/udisksctl']),
};
const EUID = typeof process.geteuid === 'function' ? process.geteuid() : -1;

function run(cmd, args, timeoutMs = 20000) {
  return new Promise(resolve => {
    let out = '', err = '', done = false, child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, env: { ...process.env, LC_ALL: 'C' } });
    } catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    children.add(child);
    const timer = setTimeout(() => { killChildTree(child, 'SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => {
      if (out.length > 8_000_000) { killChildTree(child, 'SIGKILL'); return; }
      out += d.toString('utf8');
    });
    child.stderr.on('data', d => {
      if (err.length < 200_000)
        err += d.toString('utf8').slice(0, 200_000 - err.length);
    });
    let cancelWatch = () => {};
    const finish = code => {
      if (done) return; done = true;
      clearTimeout(timer); cancelWatch(); children.delete(child);
      resolve({ code: code == null ? -1 : code, out, err });
    };
    // A grandchild holding the pipes must not hang the listing.
    cancelWatch = watchChildExit(child, finish);
    child.on('error', e => { err = String(e); finish(-1); });
    child.on('close', finish);
  });
}

/* Read-only device listing: lsblk JSON plus the root filesystem source.
   If either fails, rootKnown stays false and writing is refused. */
async function listDevices() {
  const gen = ++listingGen;
  const publish = listing => {
    if (gen === listingGen) lastListing = listing;
    return listing;
  };
  if (!TOOLS.lsblk)
    return publish({ devices: [], rootPath: null, rootKnown: false,
      at: Date.now(), error: 'lsblk was not found on this system.' });
  const r = await run(TOOLS.lsblk, ['-J', '-b', '-o',
    'NAME,PATH,PKNAME,SIZE,TYPE,RM,RO,HOTPLUG,MOUNTPOINTS,MODEL,SERIAL,TRAN,FSTYPE,LABEL']);
  const devices = r.code === 0 ? core.parseLsblk(r.out) : null;
  if (!devices)
    return publish({ devices: [], rootPath: null, rootKnown: false,
      at: Date.now(), error: 'Device listing failed.' });
  let rootPath = null;
  if (TOOLS.findmnt) {
    const fm = await run(TOOLS.findmnt, ['-no', 'SOURCE', '/']);
    if (fm.code === 0) {
      let source = fm.out.trim().split('\n')[0];
      // Resolve /dev/root and by-uuid/by-label symlinks to the real
      // partition so the root disk can be proven, not guessed.
      const base = source.replace(/\[.*\]$/, '');
      if (base.startsWith('/dev/')) {
        try { source = await fsp.realpath(base); } catch { /* keep raw */ }
      }
      rootPath = core.rootDiskPath(devices, source);
    }
  }
  if (!rootPath) {
    // Fallback proof: a disk carrying the '/' mount is the root disk.
    const withRoot = devices.filter(d => d.type === 'disk' &&
      core.allMountpoints(devices, d).includes('/'));
    if (withRoot.length === 1) rootPath = withRoot[0].path;
  }
  return publish({ devices, rootPath, rootKnown: !!rootPath, at: Date.now() });
}

function writeCapability() {
  return {
    pkexec: !!TOOLS.pkexec,
    dd: !!TOOLS.dd,
    udisksctl: !!TOOLS.udisksctl,
    lsblk: !!TOOLS.lsblk,
    runningAsRoot: EUID === 0,
    rootKnown: lastListing.rootKnown,
    rootPath: lastListing.rootPath,
  };
}

function sendProgress(payload) {
  if (win && !win.isDestroyed()) win.webContents.send('fb:progress', payload);
}

/* ---------------- Catalog persistence (atomic, quarantined) -------- */
function catalogPath() { return path.join(app.getPath('userData'), 'catalog.json'); }
async function catalogStateOnDisk() {
  try {
    const st = await fsp.stat(catalogPath());
    return `${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch { return 'missing'; }
}
async function pruneCorruptBackups() {
  // Keep only the three newest quarantined catalogs; corrupt-state
  // backups must not accumulate forever.
  try {
    const dir = path.dirname(catalogPath());
    const names = (await fsp.readdir(dir))
      .filter(n => n.startsWith('catalog.json.corrupt-'));
    const withTime = [];
    for (const n of names) {
      const st = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (st) withTime.push({ n, mtimeMs: st.mtimeMs });
    }
    withTime.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of withTime.slice(3))
      await fsp.unlink(path.join(dir, old.n)).catch(() => {});
  } catch { /* pruning is best-effort */ }
}
function loadCatalog() {
  if (catalogLoaded) return Promise.resolve(catalog);
  if (!catalogLoadPromise) {
    catalogLoadPromise = (async () => {
      let raw = null;
      try {
        const st = await fsp.stat(catalogPath());
        if (st.size > 4 * 1024 * 1024) throw new Error('catalog too large');
        raw = await fsp.readFile(catalogPath(), 'utf8');
      } catch (e) {
        if (e && e.message === 'catalog too large') raw = '';
        /* otherwise first run: no catalog yet */
      }
      if (raw == null) {
        catalog = [];
        catalogDiskState = 'missing';
      } else {
        try {
          const data = JSON.parse(raw);
          if (!data || !Array.isArray(data.images)) throw new Error('bad shape');
          catalog = core.sanitizeCatalog(data.images);
          const seenIds = new Set();
          for (const e of catalog) {
            if (!e.id || seenIds.has(e.id)) e.id = crypto.randomUUID();
            seenIds.add(e.id);
          }
          catalogDiskState = await catalogStateOnDisk();
        } catch {
          const quarantine = catalogPath() + '.corrupt-' + Date.now() + '-' +
            crypto.randomBytes(4).toString('hex');
          try {
            await fsp.rename(catalogPath(), quarantine);
            catalogDiskState = 'missing';
          } catch {
            // Never overwrite a corrupt catalog we could not preserve.
            catalogQuarantineFailed = true;
            catalogDiskState = await catalogStateOnDisk();
          }
          catalog = [];
          await pruneCorruptBackups();
        }
      }
      catalogLoaded = true;
      return catalog;
    })();
  }
  return catalogLoadPromise;
}
function saveCatalog() {
  const images = catalog.map(({ _detail, ...rest }) => rest);
  const snapshot = JSON.stringify({ version: 1, images }, null, 2);
  const task = writeChain.catch(() => {}).then(async () => {
    if (catalogQuarantineFailed)
      throw new Error('The previous catalog file is corrupt and could not be preserved, so saving is blocked. Move it aside manually and restart.');
    const file = catalogPath();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    // Refuse to silently overwrite a catalog changed outside the app.
    const current = await catalogStateOnDisk();
    if (catalogDiskState !== 'unknown' && current !== catalogDiskState)
      throw new Error('The catalog file changed outside FORGE Boot, so it was not overwritten. Restart the app to reload it.');
    const res = core.writeVerifiedFileAtomic(file, snapshot);
    if (!res.ok) throw new Error('Could not save the catalog: ' + res.error);
    catalogDiskState = await catalogStateOnDisk();
  });
  writeChain = task;
  return task;
}
async function readTextCapped(filePath, capBytes, label) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > capBytes)
      throw new Error(label + ' is missing or larger than ' +
        Math.round(capBytes / 1024) + ' KB.');
    const chunks = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(Math.min(65536, capBytes + 1 - total));
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > capBytes)
        throw new Error(label + ' is larger than the allowed size.');
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}
function setEntryHash(entry, sha256) {
  // A hash that changed since publisher verification voids the verdict.
  if (entry.sha256 && entry.sha256 !== sha256 &&
      entry.checksumStatus === 'verified')
    entry.checksumStatus = 'unverified';
  entry.sha256 = sha256;
}
function assertNoJob() {
  if (activeJob)
    throw new Error('Another job is already running. Wait for it or cancel it.');
}

async function inspectEntry(entry) {
  const real = await fsp.realpath(entry.path);
  const st = await fsp.stat(real);
  if (!st.isFile()) throw new Error('Not a regular file: ' + entry.name);
  const info = await iso.inspectImageFile(real);
  const changed = st.size !== entry.sizeBytes || Math.trunc(st.mtimeMs) !== entry.mtimeMs;
  entry.path = real;
  entry.name = path.basename(real);
  entry.sizeBytes = st.size;
  entry.mtimeMs = Math.trunc(st.mtimeMs);
  entry.ino = st.ino;
  entry.format = info.format;
  entry.volumeLabel = info.volumeLabel;
  entry.bootable = info.bootable;
  entry.bootSummary = info.bootSummary;
  entry.inspectedAt = Date.now();
  entry.needsReinspect = false;
  if (changed) { entry.sha256 = ''; entry.checksumStatus = 'unverified'; }
  entry._detail = info;
  return entry;
}
function publicEntry(e) {
  const { _detail, ...rest } = e;
  return { ...rest, detail: _detail || null };
}

let exiting = false;
function beginJob(kind) {
  if (exiting)
    throw new Error('FORGE Boot is closing. No new job can start.');
  if (activeJob)
    throw new Error('Another job is already running. Wait for it or cancel it.');
  activeJob = { kind, token: { cancelled: false, child: null } };
  return activeJob;
}
function endJob(job) { if (activeJob === job) activeJob = null; }

const writer = createWriter({
  spawn: (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    children.add(child);
    child.on('close', () => children.delete(child));
    child.on('error', () => children.delete(child));
    return child;
  },
  listDevices,
  statImage: async p => {
    const st = await fsp.stat(p).catch(() => null);
    if (!st || !st.isFile()) return null;
    return { sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), ino: st.ino };
  },
  hashImage: (p, opts) => iso.hashFile(p, opts),
  pkexecPath: TOOLS.pkexec,
  ddPath: TOOLS.dd,
  udisksctlPath: TOOLS.udisksctl,
  euid: EUID,
});

/* ---------------- IPC ---------------------------------------------- */
function guard(event) {
  if (!win || event.sender !== win.webContents)
    throw new Error('Untrusted sender.');
  const url = event.senderFrame && event.senderFrame.url;
  if (url !== INDEX_URL && !(url || '').startsWith(INDEX_URL + '#'))
    throw new Error('Untrusted sender.');
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, payload) => {
    guard(event);
    return fn(payload || {});
  });
}
const cleanId = v => (/^[0-9a-f-]{8,64}$/i.test(String(v || '')) ? String(v) : '');

handle('fb:state', async () => {
  await loadCatalog();
  const listing = await listDevices();
  return {
    catalog: catalog.map(publicEntry),
    devices: listing.devices,
    capability: writeCapability(),
    listingError: listing.error || '',
    version: app.getVersion(),
  };
});
handle('fb:devices', async () => {
  const listing = await listDevices();
  return { devices: listing.devices, capability: writeCapability(),
    listingError: listing.error || '' };
});
handle('fb:add-images', async () => {
  await loadCatalog();
  assertNoJob();
  const job = beginJob('inspect');
  try {
    const picked = await dialog.showOpenDialog(win, {
      title: 'Add boot images',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Boot images', extensions: ['iso', 'img', 'bin', 'raw', 'dmg'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths.length)
      return { catalog: catalog.map(publicEntry), added: 0 };
    let added = 0;
    const errors = [];
    if (picked.filePaths.length > 50)
      errors.push((picked.filePaths.length - 50) +
        ' file(s) were not added: at most 50 images per selection.');
    for (const p of picked.filePaths.slice(0, 50)) {
      try {
        const real = await fsp.realpath(p);
        let entry = catalog.find(e => e.path === real);
        if (!entry) {
          if (catalog.length >= core.CATALOG_CAP)
            throw new Error('Catalog is full (200 images).');
          entry = core.sanitizeCatalogEntry({ id: crypto.randomUUID(), path: real });
          entry.addedAt = Date.now();
          // Inspect before adding: a failed inspection must not leave a
          // broken entry in the catalog.
          await inspectEntry(entry);
          catalog.push(entry);
          added++;
        } else {
          await inspectEntry(entry);
        }
      } catch (e) { errors.push(path.basename(p) + ': ' + e.message); }
    }
    await saveCatalog();
    return { catalog: catalog.map(publicEntry), added, errors };
  } finally { endJob(job); }
});
handle('fb:remove-image', async ({ id }) => {
  assertNoJob();
  await loadCatalog();
  const before = catalog.length;
  catalog = catalog.filter(e => e.id !== cleanId(id));
  if (catalog.length !== before) await saveCatalog();
  return { catalog: catalog.map(publicEntry) };
});
handle('fb:reinspect', async ({ id }) => {
  await loadCatalog();
  const entry = catalog.find(e => e.id === cleanId(id));
  if (!entry) throw new Error('Image not found in the catalog.');
  const job = beginJob('inspect');
  try {
    await inspectEntry(entry);
    await saveCatalog();
    return { catalog: catalog.map(publicEntry) };
  } finally { endJob(job); }
});
handle('fb:hash-image', async ({ id }) => {
  await loadCatalog();
  const entry = catalog.find(e => e.id === cleanId(id));
  if (!entry) throw new Error('Image not found in the catalog.');
  const job = beginJob('hash');
  try {
    await inspectEntry(entry);
    await saveCatalog();
    setEntryHash(entry, await iso.hashFile(entry.path, {
      token: job.token,
      onProgress: p => sendProgress({ kind: 'hash', id: entry.id, ...p }),
    }));
    await saveCatalog();
    return { catalog: catalog.map(publicEntry) };
  } finally { endJob(job); }
});
handle('fb:verify-checksum', async ({ id }) => {
  await loadCatalog();
  assertNoJob();
  const entry = catalog.find(e => e.id === cleanId(id));
  if (!entry) throw new Error('Image not found in the catalog.');
  const job = beginJob('hash');
  try {
    const picked = await dialog.showOpenDialog(win, {
      title: 'Choose the publisher checksum file',
      properties: ['openFile'],
      filters: [
        { name: 'Checksum files', extensions: ['sha256', 'sha256sum', 'txt', 'sum'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths.length)
      return { catalog: catalog.map(publicEntry), cancelled: true };
    const text = await readTextCapped(
      picked.filePaths[0], 1024 * 1024, 'Checksum file');
    const entries = core.parseChecksumFile(text);
    const match = core.matchChecksum(entries, entry.name);
    if (!match) {
      entry.checksumStatus = 'no-entry';
      await saveCatalog();
      return { catalog: catalog.map(publicEntry),
        message: 'No matching entry for ' + entry.name + ' in that checksum file.' };
    }
    await inspectEntry(entry);
    await saveCatalog();
    setEntryHash(entry, await iso.hashFile(entry.path, {
      token: job.token,
      onProgress: p => sendProgress({ kind: 'hash', id: entry.id, ...p }),
    }));
    entry.checksumStatus = entry.sha256 === match.hash ? 'verified' : 'mismatch';
    await saveCatalog();
    return { catalog: catalog.map(publicEntry),
      message: entry.checksumStatus === 'verified'
        ? 'Checksum verified: the image matches the publisher hash.'
        : 'Checksum MISMATCH: this image does not match the publisher hash. Writing is blocked.' };
  } finally { endJob(job); }
});
handle('fb:export-catalog', async () => {
  assertNoJob();
  await loadCatalog();
  const picked = await dialog.showSaveDialog(win, {
    title: 'Export image catalog',
    defaultPath: 'forge-boot-catalog.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (picked.canceled || !picked.filePath) return { cancelled: true };
  const data = JSON.stringify({ app: 'FORGE Boot', version: 1,
    exportedAt: new Date().toISOString(),
    images: catalog.map(e => ({ path: e.path, name: e.name })) }, null, 2);
  const res = core.writeVerifiedFileAtomic(picked.filePath, data);
  if (!res.ok) throw new Error('Export failed: ' + res.error);
  return { ok: true };
});
handle('fb:import-catalog', async () => {
  assertNoJob();
  await loadCatalog();
  const picked = await dialog.showOpenDialog(win, {
    title: 'Import image catalog',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (picked.canceled || !picked.filePaths.length)
    return { catalog: catalog.map(publicEntry), cancelled: true };
  let data;
  try {
    data = JSON.parse(await readTextCapped(
      picked.filePaths[0], 2 * 1024 * 1024, 'Catalog file'));
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error('That file is not valid JSON.');
    throw e;
  }
  const incoming = core.sanitizeCatalog(
    Array.isArray(data) ? data : data && data.images, { imported: true });
  let added = 0;
  for (const e of incoming) {
    if (catalog.some(c => c.path === e.path)) continue;
    if (catalog.length >= core.CATALOG_CAP) break;
    e.id = crypto.randomUUID();
    e.addedAt = Date.now();
    catalog.push(e);
    added++;
  }
  await saveCatalog();
  const skipped = incoming.length - added;
  return { catalog: catalog.map(publicEntry), added,
    message: added + ' image(s) imported' +
      (skipped > 0 ? ', ' + skipped + ' skipped (already in the catalog or catalog full)' : '') +
      '. Each must be re-inspected before use.' };
});

/* Plan creation hashes the image (so the plan pins its exact bytes)
   and re-lists devices (so the plan pins the exact disk). */
handle('fb:create-plan', async ({ imageId, devicePath, allowNonRemovable }) => {
  assertNoJob();
  await loadCatalog();
  const entry = catalog.find(e => e.id === cleanId(imageId));
  if (!entry) throw new Error('Choose an image from the catalog first.');
  if (entry.needsReinspect)
    throw new Error('Re-inspect this image before creating a write plan.');
  const job = beginJob('plan');
  try {
    await inspectEntry(entry);
    await saveCatalog();
    setEntryHash(entry, await iso.hashFile(entry.path, {
      token: job.token,
      onProgress: p => sendProgress({ kind: 'hash', id: entry.id, ...p }),
    }));
    await saveCatalog();
    const listing = await listDevices();
    const device = listing.devices.find(d => d.path === String(devicePath || ''));
    const image = {
      id: entry.id, name: entry.name, path: entry.path,
      sizeBytes: entry.sizeBytes, mtimeMs: entry.mtimeMs, ino: entry.ino,
      sha256: entry.sha256, checksumStatus: entry.checksumStatus,
      bootable: entry.bootable, bootSummary: entry.bootSummary,
    };
    const eligibility = core.evaluateEligibility({
      image, device, devices: listing.devices,
      rootPath: listing.rootPath, rootKnown: listing.rootKnown,
      allowNonRemovable: allowNonRemovable === true,
    });
    if (!eligibility.eligible)
      throw new Error(eligibility.refusals.map(r => r.message).join(' '));
    const plan = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000,
      image,
      device: { ...device },
      deviceFingerprint: core.deviceFingerprint(device),
      allowNonRemovable: allowNonRemovable === true,
      warnings: eligibility.warnings,
    };
    plans.clear();
    plans.set(plan.id, plan);
    return { preview: core.planPreview(plan), catalog: catalog.map(publicEntry) };
  } finally { endJob(job); }
});
handle('fb:execute-plan', async ({ planId, typed, ackWarnings }) => {
  assertNoJob();
  const plan = plans.get(cleanId(planId));
  if (!plan) throw new Error('No such write plan. Create a fresh plan.');
  // One execution attempt per plan: success or failure, the plan is
  // consumed so a stale plan can never be replayed.
  plans.delete(plan.id);
  const job = beginJob('write');
  try {
    const report = await writer.executePlan(plan, {
      typed: String(typed || ''),
      ackWarnings: ackWarnings === true,
      token: job.token,
      onProgress: p => sendProgress({ kind: 'write', ...p }),
    });
    lastReport = report;
    return { report };
  } finally { endJob(job); }
});
handle('fb:cancel', async () => {
  if (!activeJob) return { ok: true, wasRunning: false, cancellable: true };
  /* During the privileged (root dd) phase cancel is refused: a
     normal user cannot signal root dd, so claiming "cancelled"
     would be false while it writes to completion. The job stays
     tracked and read-back still runs. */
  const r = requestCancel(activeJob.token);
  return { ...r, kind: activeJob.kind };
});
handle('fb:export-report', async () => {
  assertNoJob();
  if (!lastReport) throw new Error('No write report yet.');
  const picked = await dialog.showSaveDialog(win, {
    title: 'Save write report',
    defaultPath: 'forge-boot-write-report.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (picked.canceled || !picked.filePath) return { cancelled: true };
  const res = core.writeVerifiedFileAtomic(picked.filePath,
    JSON.stringify({ app: 'FORGE Boot', ...lastReport }, null, 2));
  if (!res.ok) throw new Error('Saving the report failed: ' + res.error);
  return { ok: true };
});

/* ---------------- Window ------------------------------------------- */
const privilegedActive = () =>
  !!(activeJob && isPrivilegedToken(activeJob.token));
async function cleanupChildren() {
  exiting = true;
  if (privilegedActive()) {
    /* Never orphan root dd: do not cancel/kill (EPERM anyway) and
       wait, unbounded, for the write + read-back to finish and the
       job to end. Exit stays blocked in the UI meanwhile. */
    await waitUntil(() => !activeJob, Number.MAX_SAFE_INTEGER, 250);
  } else if (activeJob) {
    requestCancel(activeJob.token);
    await waitUntil(() => !activeJob, 10000);
  }
  await killChildrenAndWait(children);
}
const backLaw = installBackLaw({
  app, dialog, ipcMain, appName: 'FORGE Boot', senderGuard: guard,
  runningDetail: 'A hash or inspection is running. Exiting stops it; nothing has been written to a device yet.',
  getRunning: () => !!activeJob,
  getExitBlock: () => privilegedActive()
    ? 'A privileged USB write/read-back is running as administrator. ' +
      'FORGE Boot cannot stop it (a normal user cannot signal a root ' +
      'process) and must not exit and leave it orphaned. Stay until it ' +
      'finishes; read-back verification will still run. Do not unplug ' +
      'the device.'
    : '',
  cleanup: cleanupChildren,
});

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 860, minHeight: 580,
    backgroundColor: '#0a0a0c', title: 'FORGE Boot',
    icon: path.join(__dirname, 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://github.com/ARJ-CODEX', 'https://github.com/ARJ-CODEX/', 'https://arj-apps.pages.dev', 'https://arj-apps.pages.dev/', 'https://arj-donate.pages.dev', 'https://arj-donate.pages.dev/'].includes(url))
      shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-attach-webview', e => e.preventDefault());
  backLaw.guard(win);
  win.loadFile(path.join(__dirname, 'index.html'));
  if (process.argv.includes('--smoke'))
    runSmoke().catch(e => {
      console.error('SMOKE-FAIL ' + e.message);
      app.exit(1);
    });
}

/* Practical launch smoke: real Electron, real lsblk listing (read-only),
   every view rendered, overflow and scroll checks at several sizes.
   It never creates a plan or writes anything. */
async function runSmoke() {
  await new Promise(r => win.webContents.once('did-finish-load', r));
  const js = code => win.webContents.executeJavaScript(code);
  const waitFor = async (expr, timeout = 30000) => {
    const start = Date.now();
    for (;;) {
      if (await js(expr)) return;
      if (Date.now() - start > timeout) throw new Error('timeout: ' + expr);
      await new Promise(r => setTimeout(r, 200));
    }
  };
  await waitFor(`document.querySelectorAll('.nav-item').length >= 5`);
  await waitFor(`!!document.querySelector('#content .card')`);
  const checks = [];
  const check = (name, ok) => {
    checks.push([name, !!ok]);
    if (!ok) throw new Error('smoke check failed: ' + name);
  };
  check('arj links present',
    await js(`document.querySelectorAll('.arj-links a').length === 3`));
  check('copy present',
    await js(`document.querySelector('.arj-copy').textContent === '© A.R.J'`));
  for (const [w, h] of [[1180, 820], [900, 650], [860, 580]]) {
    win.setSize(w, h);
    await new Promise(r => setTimeout(r, 350));
    for (const view of ['create', 'images', 'devices', 'guide', 'support']) {
      await js(`document.querySelector('[data-view="${view}"]').click()`);
      await new Promise(r => setTimeout(r, 250));
      const overflow = await js(`(() => {
        const bad = [];
        document.querySelectorAll('#content *, header *, #drawer *').forEach(el => {
          // The closed overlay drawer sits off-canvas by design.
          const drawer = document.querySelector('#drawer');
          if (drawer.contains(el) && !drawer.classList.contains('open') &&
              innerWidth <= 900) return;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && (r.right > innerWidth + 1 || r.left < -1))
            bad.push(el.tagName + '.' + el.className);
        });
        return bad.slice(0, 5);
      })()`);
      check(`no horizontal overflow ${view} ${w}x${h}: ${overflow}`, overflow.length === 0);
      const scrollable = await js(`(() => {
        const c = document.querySelector('#content');
        return c.scrollHeight >= c.clientHeight &&
          getComputedStyle(c).overflowY === 'auto';
      })()`);
      check(`content scrolls ${view} ${w}x${h}`, scrollable);
    }
  }
  // Open overlay drawer at narrow width must fit and scroll.
  win.setSize(860, 580);
  await new Promise(r => setTimeout(r, 300));
  await js(`document.querySelector('#menuBtn').click()`);
  await new Promise(r => setTimeout(r, 450));
  check('open drawer fits narrow window',
    await js(`(() => { const d = document.querySelector('#drawer');
      const r = d.getBoundingClientRect();
      return r.left >= -1 && r.right <= innerWidth + 1 &&
        getComputedStyle(d).overflowY === 'auto'; })()`));
  check('arj links visible in open drawer',
    await js(`document.querySelector('.arj-links').getBoundingClientRect().width > 0`));
  await js(`document.querySelector('#scrim').click()`);
  win.setSize(1180, 820);
  await new Promise(r => setTimeout(r, 300));
  await js(`document.querySelector('[data-view="devices"]').click()`);
  await new Promise(r => setTimeout(r, 600));
  check('devices listed read-only',
    await js(`document.querySelector('#content').textContent.includes('/dev/')`));
  await js(`document.querySelector('[data-view="create"]').click()`);
  await new Promise(r => setTimeout(r, 400));
  check('write button absent before plan',
    await js(`!document.querySelector('#writeBtn')`));
  // Closed narrow drawer is inert (not keyboard-reachable off-canvas).
  win.setSize(860, 580);
  await new Promise(r => setTimeout(r, 300));
  check('closed drawer inert at narrow width',
    await js(`document.querySelector('#drawer').inert === true`));
  win.setSize(1180, 820);
  await new Promise(r => setTimeout(r, 300));
  check('drawer not inert at desktop width',
    await js(`document.querySelector('#drawer').inert === false`));
  // Progress bar width via CSSOM must actually render under the CSP.
  check('progress bar CSSOM width renders',
    await js(`(() => {
      const track = document.createElement('div');
      track.className = 'progress-track';
      const bar = document.createElement('i');
      track.appendChild(bar);
      document.querySelector('#content').appendChild(track);
      bar.style.width = '42%';
      const ok = bar.getBoundingClientRect().width > 10;
      track.remove();
      return ok;
    })()`));
  const shot = process.env.FORGE_BOOT_SMOKE_SHOT;
  if (shot) {
    const image = await win.webContents.capturePage();
    await fsp.writeFile(shot, image.toPNG());
  }
  console.log('SMOKE-OK ' + checks.length + ' checks');
  app.exit(0);
}

/* One instance only: two instances would race the catalog file and
   could each hold a write plan for the same disk. */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    // The renderer needs no device/notification permissions at all.
    session.defaultSession.setPermissionRequestHandler(
      (_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  /* SIGTERM/SIGINT: stop helper children and exit, never hang on the
     close guard. Exception: a privileged root dd cannot be signalled
     by a normal user, so the app does NOT exit(0) and orphan it; it
     waits for the write + read-back to finish, then exits. (SIGKILL
     remains the user's force-stop, outside the app's control.) */
  let signalHandling = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (signalHandling) return;
      signalHandling = true;
      if (privilegedActive()) {
        process.stderr.write('FORGE Boot: ' + signal + ' received during ' +
          'a privileged write that cannot be stopped; waiting for it ' +
          'to finish before exiting.\n');
        backLaw.confirmExit();
        cleanupChildren().finally(() => app.exit(0));
        return;
      }
      process.stderr.write('FORGE Boot: ' + signal + ' received, exiting.\n');
      backLaw.confirmExit();
      Promise.race([
        cleanupChildren(),
        new Promise(r => setTimeout(r, 8000)),
      ]).finally(() => app.exit(0));
    });
  }
}
