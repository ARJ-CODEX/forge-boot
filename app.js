'use strict';
const api = window.forgeBoot;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
const fmtDate = ms => {
  if (!ms) return 'never';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'unknown'
    : d.toLocaleDateString('en-GB',
      { year: 'numeric', month: 'short', day: 'numeric' });
};

const VIEWS = [
  ['create', 'Create', 'Write a bootable USB drive, safely'],
  ['images', 'Images', 'Multi-image catalog with inspection and checksums'],
  ['devices', 'Devices', 'Read-only disk and partition listing'],
  ['guide', 'Guide', 'How FORGE Boot works'],
  ['support', 'Support and Pro', 'Sponsor and Pro path'],
];
let current = 'create';
let historyStack = [];
let viewGen = 0;
let catalog = [];
let devices = [];
let capability = {};
let listingError = '';
let version = '';
let busy = false;
let busyLabel = '';
/* Create-flow selections survive navigation. */
const sel = { imageId: '', devicePath: '', allowNonRemovable: false };
let plan = null;          // plan preview from main, or null
let lastReport = null;
let imageSearch = '';
let imageSort = 'name';
const expandedImages = new Set();

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 4600);
}
function reportExitState() {
  api.reportExitState({ dirty: false, running: busy,
    detail: busy ? busyLabel : '' });
}
function setBusy(on, label = '') {
  busy = on; busyLabel = label; reportExitState();
}
/* Rerenders must not destroy keyboard focus: remember the focused
   control inside #content and restore it (with caret) afterwards. */
function captureFocus() {
  const el = document.activeElement;
  const content = $('#content');
  if (!el || !content || !content.contains(el)) return null;
  return {
    id: el.id || '',
    name: el.name || '',
    value: el.value != null ? String(el.value) : '',
    act: el.dataset ? el.dataset.act || '' : '',
    dataId: el.dataset ? el.dataset.id || '' : '',
    selectionStart: typeof el.selectionStart === 'number'
      ? el.selectionStart : null,
  };
}
function restoreFocus(saved) {
  if (!saved || document.activeElement !== document.body) return;
  let el = null;
  if (saved.id) el = document.getElementById(saved.id);
  if (!el && saved.name)
    el = document.querySelector(
      `input[name="${saved.name}"][value="${CSS.escape(saved.value)}"]`);
  if (!el && saved.act)
    el = document.querySelector(
      `[data-act="${saved.act}"][data-id="${CSS.escape(saved.dataId)}"]`);
  if (!el) return;
  el.focus();
  if (saved.selectionStart != null && el.setSelectionRange) {
    try { el.setSelectionRange(saved.selectionStart, saved.selectionStart); }
    catch { /* not a text control */ }
  }
}
function updateDrawerInert() {
  const drawer = $('#drawer');
  if (!drawer) return;
  const closedNarrow = window.innerWidth <= 900 &&
    !drawer.classList.contains('open');
  drawer.inert = closedNarrow;
  if (closedNarrow) drawer.setAttribute('aria-hidden', 'true');
  else drawer.removeAttribute('aria-hidden');
}
function loading(label) {
  $('#content').innerHTML =
    `<div class="loading"><div class="spinner"></div><span>${esc(label)}</span></div>`;
}
function confirmModal(title, bodyHtml, confirmLabel, danger) {
  const root = $('#modalRoot');
  if (root.firstChild) return Promise.resolve(false);
  return new Promise(resolve => {
    const previouslyFocused = document.activeElement;
    $('#app').inert = true;
    root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="actions"><button class="btn ghost" id="mCancel">Cancel</button>
      <button class="btn ${danger ? 'danger' : ''}" id="mOk">${esc(confirmLabel)}</button></div></div></div>`;
    let finished = false;
    const done = v => {
      if (finished) return;
      finished = true;
      root.innerHTML = '';
      $('#app').inert = false;
      document.removeEventListener('keydown', onKey);
      if (previouslyFocused && previouslyFocused.isConnected &&
          previouslyFocused.focus) previouslyFocused.focus();
      resolve(v);
    };
    const onKey = e => {
      if (e.key === 'Escape') done(false);
      if (e.key === 'Tab') {
        const btns = [$('#mCancel'), $('#mOk')];
        const idx = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(idx + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
      }
    };
    document.addEventListener('keydown', onKey);
    $('#mCancel').onclick = () => done(false);
    $('#mOk').onclick = () => done(true);
    root.querySelector('.modal-back').onclick = e => {
      if (e.target.classList.contains('modal-back')) done(false);
    };
    $('#mCancel').focus();
  });
}

function bootBadge(img) {
  if (img.needsReinspect) return '<span class="pill warn">Needs re-inspection</span>';
  if (img.bootable === true) return '<span class="pill ok">Bootable</span>';
  if (img.bootable === false) return '<span class="pill bad">No boot structure</span>';
  return '<span class="pill warn">Bootability unknown</span>';
}
function checksumBadge(img) {
  if (img.checksumStatus === 'verified')
    return '<span class="pill ok">Checksum verified</span>';
  if (img.checksumStatus === 'mismatch')
    return '<span class="pill bad">Checksum mismatch</span>';
  if (img.checksumStatus === 'no-entry')
    return '<span class="pill warn">No checksum entry</span>';
  return '<span class="pill dim">Checksum unverified</span>';
}
function capabilityNote() {
  const problems = [];
  if (!capability.lsblk) problems.push('lsblk is missing, so devices cannot be listed.');
  if (!capability.pkexec || !capability.dd)
    problems.push('pkexec or dd is missing, so writing is unavailable on this system.');
  if (capability.runningAsRoot)
    problems.push('FORGE Boot is running as root and refuses to write. Start it as your normal user.');
  if (capability.lsblk && !capability.rootKnown)
    problems.push('The system disk could not be identified, so writing is disabled (fail-closed). Device listing still works.');
  if (listingError) problems.push(listingError);
  if (!problems.length) return '';
  return `<div class="capability-note" role="alert"><strong>Writing state:</strong>
    ${problems.map(esc).join(' ')}</div>`;
}
function disks() { return devices.filter(d => d.type === 'disk'); }
function descendants(diskPath) {
  const out = []; const queue = [diskPath]; const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift();
    for (const d of devices)
      if (d.parentPath === cur && !seen.has(d.path)) {
        seen.add(d.path); out.push(d); queue.push(d.path);
      }
  }
  return out;
}
const SYSTEM_MOUNTS = ['/', '/boot', '/boot/efi', '/efi', '/usr', '/var',
  '/etc', '/home', '/root', '/opt', '/srv', '[SWAP]'];
function deviceBlockReason(d, image) {
  if (capability.rootPath && d.path === capability.rootPath)
    return 'System disk — can never be written';
  const mounts = [...d.mountpoints,
    ...descendants(d.path).flatMap(c => c.mountpoints)];
  if (mounts.some(m => SYSTEM_MOUNTS.includes(m)))
    return 'Has system mounts — can never be written';
  if (d.readOnly) return 'Read-only';
  if (!d.removable && !d.hotplug && !sel.allowNonRemovable)
    return 'Not removable (override is off)';
  if (image && image.sizeBytes > d.sizeBytes)
    return `Too small for the selected image (${fmtBytes(image.sizeBytes)})`;
  if (image && image.checksumStatus === 'mismatch')
    return 'Image checksum mismatch blocks writing';
  if (!capability.rootKnown) return 'System disk unknown — writing disabled';
  return '';
}

async function refreshDevices() {
  const r = await api.devices();
  devices = r.devices; capability = r.capability; listingError = r.listingError || '';
  if (sel.devicePath && !devices.some(d => d.path === sel.devicePath))
    sel.devicePath = '';
}
async function loadState() {
  const r = await api.state();
  catalog = r.catalog; devices = r.devices; capability = r.capability;
  listingError = r.listingError || ''; version = r.version || '';
  if (!sel.imageId && catalog.length) sel.imageId = catalog[0].id;
}

function buildNav() {
  $('#nav').innerHTML = VIEWS.map(([id, label]) =>
    `<button class="nav-item ${id === current ? 'active' : ''}" data-view="${id}"><span class="dot"></span>${esc(label)}</button>`).join('');
  document.querySelectorAll('.nav-item').forEach(b =>
    b.onclick = () => show(b.dataset.view));
}
function show(view, push = true) {
  if (push && view !== current) {
    historyStack.push(current);
    if (historyStack.length > 50) historyStack.shift();
  }
  current = view;
  viewGen++;
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#backBtn').hidden = historyStack.length === 0;
  buildNav();
  $('#drawer').classList.remove('open');
  $('#scrim').hidden = true;
  updateDrawerInert();
  ({ create: renderCreate, images: renderImages, devices: renderDevices,
     guide: renderGuide, support: renderSupport })[view]();
}

/* ---------------- Create ------------------------------------------- */
function renderCreate() {
  const savedFocus = captureFocus();
  const image = catalog.find(e => e.id === sel.imageId) || null;
  const imageOptions = catalog.map(e =>
    `<option value="${esc(e.id)}" ${e.id === sel.imageId ? 'selected' : ''}>${esc(e.name)} — ${esc(fmtBytes(e.sizeBytes))}</option>`).join('');
  const deviceHtml = disks().length ? disks().map(d => {
    const reason = deviceBlockReason(d, image);
    const mounts = [...d.mountpoints,
      ...descendants(d.path).flatMap(c => c.mountpoints)];
    const badges = [
      capability.rootPath === d.path ? '<span class="pill bad">System disk</span>' : '',
      d.removable ? '<span class="pill ok">Removable</span>'
        : d.hotplug ? '<span class="pill warn">Hotplug</span>'
        : '<span class="pill dim">Fixed</span>',
      d.readOnly ? '<span class="pill bad">Read-only</span>' : '',
      d.transport ? `<span class="pill dim">${esc(d.transport.toUpperCase())}</span>` : '',
      mounts.length ? `<span class="pill warn">Mounted: ${esc(mounts.join(', '))}</span>` : '',
    ].join('');
    return `<label class="device-option ${sel.devicePath === d.path ? 'selected' : ''} ${reason ? 'blocked' : ''}">
      <input type="radio" name="targetDevice" value="${esc(d.path)}"
        ${sel.devicePath === d.path ? 'checked' : ''} ${reason ? 'disabled' : ''}>
      <span class="device-main">
        <span class="device-title">${esc(d.path)} — ${esc(d.model || 'Unknown model')} — ${esc(fmtBytes(d.sizeBytes))}</span>
        <span class="device-sub">${d.serial ? 'Serial ' + esc(d.serial) + ' · ' : ''}${esc(descendants(d.path).length)} partition(s)${reason ? ' · ' + esc(reason) : ''}</span>
        <span class="badges">${badges}</span>
      </span></label>`;
  }).join('') : '<div class="empty">No disks found. Insert a USB drive and refresh.</div>';

  $('#content').innerHTML = `
    ${capabilityNote()}
    <div class="card step-card">
      <div class="step-head"><span class="step-num">1</span><h2>Choose an image</h2></div>
      ${catalog.length ? `
        <select id="imageSelect" class="image-select" aria-label="Boot image">${imageOptions}</select>
        ${image ? `<div class="detail-box">
          <strong>${esc(image.name)}</strong> · ${esc(fmtBytes(image.sizeBytes))} ·
          ${esc(image.format || 'Unknown format')}${image.volumeLabel ? ' · Volume “' + esc(image.volumeLabel) + '”' : ''}
          <div class="badges">${bootBadge(image)}${checksumBadge(image)}</div>
          <div class="sub">${esc(image.bootSummary || '')}</div>
          ${image.sha256 ? `<div class="mono">SHA-256 ${esc(image.sha256)}</div>` : ''}
        </div>` : ''}
      ` : '<p class="sub">Your catalog is empty. Add an ISO or IMG file to begin.</p>'}
      <div class="toolbar mt14">
        <button class="btn" id="addImagesBtn">Add image…</button>
        <button class="btn ghost" id="gotoImagesBtn">Manage catalog</button>
      </div>
    </div>
    <div class="card step-card">
      <div class="step-head"><span class="step-num">2</span><h2>Choose the target USB disk</h2></div>
      <p class="sub">Everything on the target will be replaced. The system disk and
        disks with system mounts can never be selected.</p>
      <div class="device-list" id="deviceList">${deviceHtml}</div>
      <label class="ack-row mt14">
        <input type="checkbox" id="allowFixed" ${sel.allowNonRemovable ? 'checked' : ''}>
        <span>Allow non-removable disks for this plan (advanced, dangerous).
          The system disk stays blocked either way.</span>
      </label>
      <div class="toolbar mt14">
        <button class="btn ghost" id="refreshDevicesBtn">Refresh devices</button>
      </div>
    </div>
    <div class="card step-card">
      <div class="step-head"><span class="step-num">3</span><h2>Review the write plan</h2></div>
      <div id="planArea">${plan ? planHtml() : `
        <p class="sub">A plan hashes the image, re-lists devices, and pins the exact
          image and disk. It expires after five minutes and writes nothing by itself.</p>
        <button class="btn" id="createPlanBtn" ${image && sel.devicePath && !busy ? '' : 'disabled'}>
          Create write plan</button>`}
      </div>
      <div id="writeArea">${!plan && lastReport ? reportHtml() : ''}</div>
    </div>`;

  const imageSelect = $('#imageSelect');
  if (imageSelect) imageSelect.onchange = () => {
    sel.imageId = imageSelect.value; plan = null; renderCreate();
  };
  $('#addImagesBtn').onclick = () => addImages();
  $('#gotoImagesBtn').onclick = () => show('images');
  document.querySelectorAll('input[name=targetDevice]').forEach(r =>
    r.onchange = () => { sel.devicePath = r.value; plan = null; renderCreate(); });
  $('#allowFixed').onchange = e => {
    sel.allowNonRemovable = e.target.checked; plan = null; renderCreate();
  };
  $('#refreshDevicesBtn').onclick = async () => {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    await refreshDevices(); plan = null; renderCreate();
    toast(listingError || 'Devices refreshed.');
  };
  const createBtn = $('#createPlanBtn');
  if (createBtn) createBtn.onclick = createPlan;
  wirePlan();
  wireReport();
  restoreFocus(savedFocus);
}
function reportHtml() {
  return `<div class="result-ok">
      <strong>Bootable USB written and verified.</strong>
      <div>${esc(lastReport.imageName)} (${esc(fmtBytes(lastReport.imageSizeBytes))})
        → ${esc(lastReport.devicePath)}${lastReport.deviceModel ? ' — ' + esc(lastReport.deviceModel) : ''}</div>
      <div class="mono">SHA-256 ${esc(lastReport.readbackSha256)}</div>
      <div class="toolbar mt14">
        <button class="btn ghost" id="exportReportBtn">Save write report…</button>
      </div></div>`;
}
function wireReport() {
  const b = $('#exportReportBtn');
  if (b) b.onclick = async () => {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    try { const x = await api.exportReport(); if (!x.cancelled) toast('Report saved.'); }
    catch (e) { toast(e.message); }
  };
}

function planHtml() {
  const p = plan;
  const warnings = p.warnings && p.warnings.length
    ? `<ul class="warn-list">${p.warnings.map(w => `<li>${esc(w.message)}</li>`).join('')}</ul>` : '';
  return `
    <div class="plan-grid">
      <div class="plan-cell"><small>Image</small><strong>${esc(p.imageName)}</strong>
        <div class="sub">${esc(fmtBytes(p.imageSizeBytes))} · ${esc(p.bootSummary || '')}</div>
        <div class="mono">SHA-256 ${esc(p.imageSha256)}</div></div>
      <div class="plan-cell"><small>Target disk (will be erased)</small>
        <strong>${esc(p.devicePath)} — ${esc(p.deviceModel || 'Unknown model')}</strong>
        <div class="sub">${esc(fmtBytes(p.deviceSizeBytes))}${p.deviceSerial ? ' · Serial ' + esc(p.deviceSerial) : ''}${p.deviceTransport ? ' · ' + esc(p.deviceTransport.toUpperCase()) : ''} · ${p.deviceRemovable ? 'Removable' : 'Not removable'}</div></div>
      <div class="plan-cell"><small>Checksum</small><strong>${esc(p.checksumStatus)}</strong>
        <div class="sub">Plan expires ${esc(new Date(p.expiresAt).toLocaleTimeString())}</div></div>
    </div>
    <p class="sub">Steps: ${p.steps.map(esc).join(' ')}</p>
    <p class="mono">${esc(p.commandPreview)}</p>
    ${warnings}
    <div class="confirm-row">
      <label for="typedConfirm">Type <strong class="mono">${esc(p.confirmationPhrase)}</strong> to confirm erasing ${esc(p.devicePath)}:</label>
      <input type="text" id="typedConfirm" autocomplete="off" spellcheck="false"
        placeholder="${esc(p.confirmationPhrase)}" aria-label="Typed confirmation">
      ${p.warnings && p.warnings.length ? `
      <label class="ack-row"><input type="checkbox" id="ackWarnings">
        <span>I understand the warnings above.</span></label>` : ''}
      <div class="toolbar">
        <button class="btn danger" id="writeBtn" disabled>Write to ${esc(p.devicePath)}</button>
        <button class="btn ghost" id="discardPlanBtn">Discard plan</button>
      </div>
    </div>`;
}
function wirePlan() {
  if (!plan) return;
  const typed = $('#typedConfirm');
  const ack = $('#ackWarnings');
  const writeBtn = $('#writeBtn');
  if (!typed || !writeBtn) return;
  const update = () => {
    writeBtn.disabled = busy || typed.value !== plan.confirmationPhrase ||
      (ack && !ack.checked);
  };
  typed.oninput = update;
  if (ack) ack.onchange = update;
  update();
  $('#discardPlanBtn').onclick = () => { plan = null; renderCreate(); };
  writeBtn.onclick = executePlan;
}
function progressHtml(label) {
  return `<div class="progress-wrap" role="status">
    <div class="progress-track"><i id="jobBar"></i></div>
    <div class="progress-label" id="jobLabel">${esc(label)}</div>
    <div class="toolbar mt14"><button class="btn ghost" id="cancelJobBtn">Cancel</button></div>
  </div>`;
}
function wireCancel() {
  const b = $('#cancelJobBtn');
  if (b) b.onclick = async () => {
    const r = await api.cancel().catch(() => null);
    if (r && r.cancellable === false) {
      toast(r.message || 'This step cannot be cancelled.');
      b.disabled = true;
      b.textContent = 'Cannot cancel during write';
    } else toast('Cancelling…');
  };
}
async function createPlan() {
  if (busy) return;
  lastReport = null;
  setBusy(true, 'Hashing the image and creating a write plan.');
  const area = $('#planArea');
  if (area) { area.innerHTML = progressHtml('Hashing image…'); wireCancel(); }
  try {
    const r = await api.createPlan(sel.imageId, sel.devicePath, sel.allowNonRemovable);
    plan = r.preview;
    catalog = r.catalog;
    toast('Write plan ready. Review it carefully.');
  } catch (e) {
    toast(e.message || 'Could not create the plan.');
    plan = null;
  } finally {
    setBusy(false);
    if (current === 'create') renderCreate();
  }
}
async function executePlan() {
  if (busy || !plan) return;
  const typed = $('#typedConfirm').value;
  const ack = $('#ackWarnings');
  setBusy(true, 'Writing the boot image to ' + plan.devicePath + '.');
  const area = $('#writeArea');
  if (area) { area.innerHTML = progressHtml('Re-verifying device and image…'); wireCancel(); }
  const writeBtn = $('#writeBtn');
  if (writeBtn) writeBtn.disabled = true;
  try {
    const r = await api.executePlan(plan.planId, typed, ack ? ack.checked : false);
    lastReport = r.report;
    plan = null;
    toast('Write complete and read-back verified.');
    if (current === 'create') renderCreate();
  } catch (e) {
    toast(e.message || 'Write failed.');
    plan = null;
    if (current === 'create') {
      renderCreate();
      const writeArea = $('#writeArea');
      if (writeArea) writeArea.innerHTML =
        `<ul class="refuse-list"><li>${esc(e.message || 'Write failed.')}</li></ul>
         <p class="sub">The plan was discarded. Refresh devices and create a fresh plan.</p>`;
    }
  } finally {
    setBusy(false);
  }
}

/* ---------------- Images ------------------------------------------- */
async function addImages() {
  if (busy) return;
  setBusy(true, 'Inspecting images.');
  try {
    const r = await api.addImages();
    catalog = r.catalog;
    if (!sel.imageId && catalog.length) sel.imageId = catalog[0].id;
    if (r.errors && r.errors.length) toast(r.errors.join(' '));
    else if (r.added) toast(r.added + ' image(s) added and inspected.');
    plan = null;
  } catch (e) { toast(e.message); }
  finally {
    setBusy(false);
    if (current === 'images') renderImages();
    if (current === 'create') renderCreate();
  }
}
function sortedCatalog() {
  let list = catalog.filter(e =>
    !imageSearch || (e.name + ' ' + e.volumeLabel + ' ' + e.format)
      .toLowerCase().includes(imageSearch.toLowerCase()));
  if (imageSort === 'size') list = [...list].sort((a, b) => b.sizeBytes - a.sizeBytes);
  else if (imageSort === 'added') list = [...list].sort((a, b) => b.addedAt - a.addedAt);
  else list = [...list].sort((a, b) => a.name.localeCompare(b.name));
  return list;
}
function renderImages() {
  const savedFocus = captureFocus();
  const list = sortedCatalog();
  $('#content').innerHTML = `
    <div class="toolbar">
      <button class="btn" id="addBtn">Add images…</button>
      <button class="btn ghost" id="importBtn">Import catalog…</button>
      <button class="btn ghost" id="exportBtn">Export catalog…</button>
      <span class="spacer"></span>
      <input type="search" id="imageSearch" placeholder="Search images"
        value="${esc(imageSearch)}" aria-label="Search images">
      <select id="imageSort" aria-label="Sort images">
        <option value="name" ${imageSort === 'name' ? 'selected' : ''}>Sort: name</option>
        <option value="size" ${imageSort === 'size' ? 'selected' : ''}>Sort: size</option>
        <option value="added" ${imageSort === 'added' ? 'selected' : ''}>Sort: recently added</option>
      </select>
    </div>
    <p class="sub">${catalog.length} image(s) in the catalog (maximum 200). Inspection reads
      the real ISO 9660 / El Torito / MBR / GPT structure; hashes are SHA-256.</p>
    <div id="imageJob"></div>
    ${list.length ? list.map(img => `
    <div class="image-row">
      <div class="image-main">
        <div class="device-title">${esc(img.name)}</div>
        <div class="device-sub">${esc(fmtBytes(img.sizeBytes))} · ${esc(img.format || 'Unknown format')}
          ${img.volumeLabel ? '· Volume “' + esc(img.volumeLabel) + '”' : ''}
          · Added ${esc(fmtDate(img.addedAt))} · Inspected ${esc(fmtDate(img.inspectedAt))}</div>
        <div class="badges">${bootBadge(img)}${checksumBadge(img)}</div>
        <div class="sub">${esc(img.bootSummary || '')}</div>
        ${img.sha256 ? `<div class="mono">SHA-256 ${esc(img.sha256)}</div>` : ''}
        ${expandedImages.has(img.id) ? `<div class="detail-box mono">${esc(img.path)}</div>` : ''}
      </div>
      <div class="image-actions">
        <button class="btn small" data-act="use" data-id="${esc(img.id)}">Use</button>
        <button class="btn ghost small" data-act="detail" data-id="${esc(img.id)}">${expandedImages.has(img.id) ? 'Hide path' : 'Path'}</button>
        <button class="btn ghost small" data-act="reinspect" data-id="${esc(img.id)}">Re-inspect</button>
        <button class="btn ghost small" data-act="hash" data-id="${esc(img.id)}">Hash</button>
        <button class="btn ghost small" data-act="verify" data-id="${esc(img.id)}">Verify checksum…</button>
        <button class="btn ghost small" data-act="remove" data-id="${esc(img.id)}">Remove</button>
      </div>
    </div>`).join('')
    : '<div class="empty">No images match. Add an ISO or IMG file to begin.</div>'}`;
  $('#addBtn').onclick = addImages;
  $('#importBtn').onclick = async () => {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    try {
      const r = await api.importCatalog();
      catalog = r.catalog;
      if (r.message) toast(r.message);
      renderImages();
    } catch (e) { toast(e.message); }
  };
  $('#exportBtn').onclick = async () => {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    try {
      const r = await api.exportCatalog();
      if (!r.cancelled) toast('Catalog exported.');
    } catch (e) { toast(e.message); }
  };
  const search = $('#imageSearch');
  search.oninput = () => {
    imageSearch = search.value;
    const pos = search.selectionStart;
    renderImages();
    const again = $('#imageSearch');
    again.focus(); again.setSelectionRange(pos, pos);
  };
  $('#imageSort').onchange = e => { imageSort = e.target.value; renderImages(); };
  document.querySelectorAll('[data-act]').forEach(b =>
    b.onclick = () => imageAction(b.dataset.act, b.dataset.id));
  restoreFocus(savedFocus);
}
async function imageAction(act, id) {
  const img = catalog.find(e => e.id === id);
  if (!img) return;
  if (act === 'use') { sel.imageId = id; plan = null; show('create'); return; }
  if (act === 'detail') {
    expandedImages.has(id) ? expandedImages.delete(id) : expandedImages.add(id);
    renderImages(); return;
  }
  if (act === 'remove') {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    const ok = await confirmModal('Remove from catalog?',
      `<p>Remove <strong>${esc(img.name)}</strong> from the catalog? The image file itself is not deleted.</p>`,
      'Remove', false);
    if (!ok) return;
    const r = await api.removeImage(id);
    catalog = r.catalog;
    if (sel.imageId === id) sel.imageId = catalog.length ? catalog[0].id : '';
    plan = null;
    renderImages();
    return;
  }
  if (busy) return;
  setBusy(true, 'Working on ' + img.name + '.');
  const jobArea = $('#imageJob');
  if (jobArea && act !== 'reinspect') {
    jobArea.innerHTML = progressHtml('Hashing ' + img.name + '…');
    wireCancel();
  }
  try {
    const fn = { reinspect: api.reinspect, hash: api.hashImage,
      verify: api.verifyChecksum }[act];
    const r = await fn(id);
    catalog = r.catalog;
    if (r.message) toast(r.message);
    else toast('Done: ' + img.name);
    plan = null;
  } catch (e) { toast(e.message); }
  finally {
    setBusy(false);
    if (current === 'images') renderImages();
  }
}

/* ---------------- Devices ------------------------------------------ */
function renderDevices() {
  const rows = devices.map(d => {
    const badges = [
      capability.rootPath === d.path ? '<span class="pill bad">System disk</span>' : '',
      d.type === 'disk' && d.removable ? '<span class="pill ok">Removable</span>' : '',
      d.type === 'disk' && !d.removable && d.hotplug ? '<span class="pill warn">Hotplug</span>' : '',
      d.readOnly ? '<span class="pill bad">Read-only</span>' : '',
    ].join(' ');
    return `<tr>
      <td><span class="mono">${esc(d.path)}</span><div class="sub">${esc(d.type)}</div></td>
      <td>${esc(d.model || '—')}${d.serial ? `<div class="sub">Serial ${esc(d.serial)}</div>` : ''}</td>
      <td>${esc(fmtBytes(d.sizeBytes))}</td>
      <td>${esc(d.transport ? d.transport.toUpperCase() : '—')}</td>
      <td>${esc(d.fstype || '—')}${d.label ? `<div class="sub">${esc(d.label)}</div>` : ''}</td>
      <td>${d.mountpoints.length ? esc(d.mountpoints.join(', ')) : '—'}</td>
      <td>${badges}</td>
    </tr>`;
  }).join('');
  $('#content').innerHTML = `
    ${capabilityNote()}
    <p class="sub">Read-only listing from lsblk. Viewing changes nothing.
      ${capability.rootPath ? 'System disk: <strong>' + esc(capability.rootPath) + '</strong> — never writable.' : ''}</p>
    <div class="toolbar"><button class="btn ghost" id="refreshBtn2">Refresh devices</button></div>
    ${devices.length ? `<div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Device</th><th>Model</th><th>Size</th><th>Transport</th>
      <th>Filesystem</th><th>Mount points</th><th>State</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>`
    : '<div class="empty">No devices listed.</div>'}`;
  $('#refreshBtn2').onclick = async () => {
    if (busy) { toast('Wait for the running job to finish first.'); return; }
    await refreshDevices(); renderDevices();
    toast(listingError || 'Devices refreshed.');
  };
}

/* ---------------- Guide / Support ---------------------------------- */
function renderGuide() {
  $('#content').innerHTML = `<div class="card guide">
    <p class="sub">FORGE Boot ${esc(version)} · Owner: A.R.J ·
      Official GitHub: https://github.com/ARJ-CODEX</p>
    ${window.FB_GUIDE.map(([h, p]) =>
      `<h3>${esc(h)}</h3><p>${esc(p)}</p>`).join('')}
  </div>`;
}
function renderSupport() {
  $('#content').innerHTML = `<div class="card guide">
    <h3>Free, complete, no locked features</h3>
    <p>FORGE Boot is free to use. Image inspection, checksum verification,
      the multi-image catalog, guarded writing, and read-back verification
      are all included. A Pro path is prepared in the architecture, but no
      Pro checkout or license activation is active in this release.</p>
    <h3>Support A.R.J</h3>
    <p>You can support development voluntarily through the coffee icon in
      the menu, which opens the official donate page:
      https://arj-donate.pages.dev. No feature is locked behind a donation.</p>
    <h3>Official links</h3>
    <p>GitHub: https://github.com/ARJ-CODEX · Apps: https://arj-apps.pages.dev</p>
  </div>`;
}

/* ---------------- Progress events ---------------------------------- */
const PHASE_LABELS = {
  'reverify-device': 'Re-verifying the target device…',
  'reverify-image': 'Re-verifying the image file…',
  'hashing-image': 'Re-hashing the image…',
  'unmounting': 'Unmounting target partitions…',
  'writing': 'Writing image…',
  'written': 'Write finished. Preparing read-back verification…',
  'verifying': 'Reading back and verifying SHA-256…',
  'done': 'Verified.',
};
api.onProgress(p => {
  const bar = $('#jobBar');
  const label = $('#jobLabel');
  if (!bar || !label) return;
  const total = p.totalBytes || 0;
  const pct = total > 0 ? Math.min(100, Math.round(100 * (p.bytes || 0) / total)) : 0;
  bar.style.width = pct + '%';
  const phase = p.kind === 'hash' ? 'Hashing image…'
    : PHASE_LABELS[p.phase] || 'Working…';
  label.textContent = total > 0
    ? `${phase} ${fmtBytes(p.bytes || 0)} of ${fmtBytes(total)} (${pct}%)${p.rate ? ' · ' + p.rate : ''}`
    : phase;
  // The privileged write/read-back runs as administrator and cannot
  // be stopped by a normal user: say so instead of offering Cancel.
  const cancelBtn = $('#cancelJobBtn');
  if (cancelBtn && (p.phase === 'writing' || p.phase === 'verifying')) {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cannot cancel during write';
  }
});

/* ---------------- Shell wiring ------------------------------------- */
$('#menuBtn').onclick = () => {
  const open = $('#drawer').classList.toggle('open');
  $('#scrim').hidden = !open;
  updateDrawerInert();
};
$('#scrim').onclick = () => {
  $('#drawer').classList.remove('open');
  $('#scrim').hidden = true;
  updateDrawerInert();
};
window.addEventListener('resize', updateDrawerInert);
$('#backBtn').onclick = () => {
  const prev = historyStack.pop();
  if (prev) show(prev, false);
};
$('#refreshBtn').onclick = async () => {
  if (busy) { toast('Wait for the running job to finish first.'); return; }
  await refreshDevices();
  plan = null;
  show(current, false);
  toast(listingError || 'Devices refreshed.');
};
const reduceMotion = $('#reduceMotion');
try {
  if (localStorage.getItem('fb-reduce-motion') === '1') {
    document.body.classList.add('reduced-motion');
    reduceMotion.checked = true;
  }
} catch { /* storage unavailable */ }
reduceMotion.onchange = () => {
  document.body.classList.toggle('reduced-motion', reduceMotion.checked);
  try {
    localStorage.setItem('fb-reduce-motion', reduceMotion.checked ? '1' : '0');
  } catch { /* storage unavailable */ }
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('#drawer').classList.contains('open') &&
      !$('#modalRoot').firstChild) {
    $('#drawer').classList.remove('open');
    $('#scrim').hidden = true;
    updateDrawerInert();
  }
});

updateDrawerInert();
loading('Listing devices…');
loadState()
  .then(() => show('create', false))
  .catch(e => {
    $('#content').innerHTML =
      `<div class="empty">Could not start: ${esc(e.message)}</div>`;
  });
