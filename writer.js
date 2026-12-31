'use strict';
/* FORGE Boot write engine.
 *
 * This is the only code path that can write to a disk, and it is
 * fail-closed at every step. A write happens only when ALL of these
 * hold, re-verified immediately before dd starts:
 *   1. The user typed the exact confirmation phrase for this device.
 *   2. The plan is unexpired and warnings were acknowledged.
 *   3. The app is not running as root; pkexec and dd exist.
 *   4. A fresh device listing shows the same disk (path, model, serial,
 *      size, transport, removable flag) and it is still eligible:
 *      whole disk, allowed path, not the system/root disk, no system
 *      mounts, not read-only, removable (or explicit override), and
 *      large enough for the image.
 *   5. The image file is unchanged (size, mtime, inode) and its
 *      re-computed SHA-256 matches the plan.
 * Mounted partitions are unmounted first; any failure aborts before
 * dd. After dd, the written bytes are read back and hash-verified;
 * a mismatch is reported as failure, never as success.
 *
 * All system interaction is injected (deps) so tests run against fake
 * device listings and a temporary file target — never a real disk.
 * No shell is used anywhere: every command is spawned with an
 * argument array. */
const crypto = require('crypto');
const core = require('./core');
const { watchChildExit, killChildTree } = require('./back-law');

class WriteRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.isRefusal = true;
  }
}

function runChild(deps, cmd, args, { onStderr, onStdout, token, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = deps.spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        // dd progress parsing expects the C locale summary format.
        env: { ...process.env, LC_ALL: 'C' },
      });
    } catch (e) { return reject(e); }
    if (token) token.child = child;
    let stderr = '';
    let settled = false;
    let timer = null;
    let cancelWatch = () => {};
    const finish = (err, value) => {
      if (settled) return; settled = true;
      if (timer) clearTimeout(timer);
      cancelWatch();
      if (token && token.child === child) token.child = null;
      if (err) reject(err); else resolve(value);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killChildTree(child, 'SIGKILL');
        finish(null, { code: -1, stderr, timeout: true });
      }, timeoutMs);
    }
    // 'close' waits for every inherited pipe; a grandchild holding
    // stdout/stderr open would hang this wrapper after the child died.
    cancelWatch = watchChildExit(child,
      code => finish(null, { code, stderr }));
    if (child.stdout) child.stdout.on('data', d => { if (onStdout) onStdout(d); });
    if (child.stderr) child.stderr.on('data', d => {
      const s = d.toString('utf8');
      if (stderr.length < 200000) stderr += s.slice(0, 200000 - stderr.length);
      if (onStderr) onStderr(s);
    });
    child.on('error', e => finish(e));
    child.on('close', code => finish(null, { code: code == null ? -1 : code, stderr }));
  });
}

/* Privileged phases run dd as root through pkexec. A normal user
   cannot signal a root process (kill returns EPERM), so once the
   privileged write or read-back has started it CANNOT be stopped
   from this app: cancel is refused honestly instead of claiming a
   partial/cancelled device while dd keeps writing to completion.
   The job stays tracked, read-back still runs, and exit is blocked
   until it finishes (see main.js/back-law.js). */
const PRIVILEGED_PHASES = new Set(['writing', 'verifying']);
function isPrivilegedToken(token) {
  return !!(token && (token.privileged ||
    PRIVILEGED_PHASES.has(token.phase)));
}
function requestCancel(token, killFn = killChildTree) {
  if (!token) return { ok: true, wasRunning: false, cancellable: true };
  if (isPrivilegedToken(token)) {
    return {
      ok: false, wasRunning: true, cancellable: false,
      state: 'privileged-running', phase: token.phase || 'writing',
      message: 'The privileged write cannot be stopped from FORGE Boot: ' +
        'dd is running as administrator and a normal user cannot signal it. ' +
        'It will run to completion and read-back verification will still run. ' +
        'Do not unplug the device.',
    };
  }
  token.cancelled = true;
  if (token.child) killFn(token.child, 'SIGTERM');
  return { ok: true, wasRunning: true, cancellable: true,
    state: 'cancelling' };
}

function createWriter(deps) {
  const now = deps.now || (() => Date.now());

  async function executePlan(plan, { typed, ackWarnings, onProgress, token } = {}) {
    const progress = (phase, extra = {}) => {
      if (token) token.phase = phase;
      if (onProgress) onProgress({ phase, ...extra });
    };
    const startedAt = now();
    /* --- Guards that must pass before anything is spawned. --- */
    if (!plan || !plan.device || !plan.image)
      throw new WriteRefusal('plan-invalid', 'The write plan is invalid. Create a new plan.');
    if (typed !== core.confirmationPhrase(plan.device.path))
      throw new WriteRefusal('confirm-mismatch',
        `Type exactly "${core.confirmationPhrase(plan.device.path)}" to confirm.`);
    if (now() > plan.expiresAt)
      throw new WriteRefusal('plan-expired',
        'This write plan has expired. Review a fresh plan before writing.');
    if (plan.warnings && plan.warnings.length && ackWarnings !== true)
      throw new WriteRefusal('warnings-unacknowledged',
        'Acknowledge the plan warnings before writing.');
    if (plan.image.checksumStatus === 'mismatch')
      throw new WriteRefusal('checksum-mismatch',
        'The image SHA-256 does not match its checksum file. Writing is blocked.');
    if (!core.SHA256_RE.test(String(plan.image.sha256 || '')))
      throw new WriteRefusal('image-unhashed',
        'The image has not been hashed. Create a new plan.');
    if (deps.euid === 0)
      throw new WriteRefusal('running-as-root',
        'FORGE Boot refuses to write while running as root. Start it as your normal user; pkexec will ask for the administrator password.');
    if (!deps.pkexecPath || !deps.ddPath)
      throw new WriteRefusal('tools-missing',
        'pkexec or dd was not found, so writing is unavailable on this system.');

    /* --- Re-verify the device against a fresh listing. This runs
       before hashing AND again after hashing, immediately before the
       write: hashing a large image takes minutes, during which the
       USB stick at this path could be swapped for another disk, a
       partition could be mounted, or the plan could expire. --- */
    const planWarningCodes = new Set(
      (plan.warnings || []).map(w => w && w.code).filter(Boolean));
    const verifyDevice = async () => {
      const listing = await deps.listDevices();
      if (!listing || !Array.isArray(listing.devices))
        throw new WriteRefusal('listing-failed',
          'Devices could not be re-listed, so writing is blocked.');
      const device = listing.devices.find(d => d.path === plan.device.path);
      if (!device)
        throw new WriteRefusal('device-missing',
          `${plan.device.path} is no longer present. Nothing was written.`);
      if (core.deviceFingerprint(device) !== plan.deviceFingerprint)
        throw new WriteRefusal('device-changed',
          `${plan.device.path} changed since the plan was made (different disk, size, or serial). Review a fresh plan. Nothing was written.`);
      const eligibility = core.evaluateEligibility({
        image: plan.image, device, devices: listing.devices,
        rootPath: listing.rootPath, rootKnown: listing.rootKnown,
        allowNonRemovable: plan.allowNonRemovable === true,
      });
      if (!eligibility.eligible)
        throw new WriteRefusal(eligibility.refusals[0].code,
          eligibility.refusals.map(r => r.message).join(' ') + ' Nothing was written.');
      const newWarnings = eligibility.warnings
        .filter(w => !planWarningCodes.has(w.code));
      if (newWarnings.length)
        throw new WriteRefusal('warnings-changed',
          'New warnings appeared since the plan was made: ' +
          newWarnings.map(w => w.message).join(' ') +
          ' Review a fresh plan. Nothing was written.');
      return { listing, device };
    };
    const checkExpiry = () => {
      if (now() > plan.expiresAt)
        throw new WriteRefusal('plan-expired',
          'This write plan has expired. Review a fresh plan before writing. Nothing was written.');
    };

    progress('reverify-device');
    await verifyDevice();

    /* --- Re-verify the image file and its hash. --- */
    progress('reverify-image');
    const st = await deps.statImage(plan.image.path);
    if (!st || st.sizeBytes !== plan.image.sizeBytes ||
        st.mtimeMs !== plan.image.mtimeMs || st.ino !== plan.image.ino)
      throw new WriteRefusal('image-changed',
        'The image file changed since the plan was made. Review a fresh plan. Nothing was written.');
    const sha256 = await deps.hashImage(plan.image.path, {
      token,
      onProgress: p => progress('hashing-image', p),
    });
    if (token && token.cancelled)
      throw new WriteRefusal('cancelled', 'Cancelled before writing. Nothing was written.');
    if (sha256 !== plan.image.sha256)
      throw new WriteRefusal('image-hash-changed',
        'The image contents changed since the plan was made. Review a fresh plan. Nothing was written.');
    checkExpiry();

    /* --- Final device verification, after the long hash. --- */
    progress('reverify-device');
    let { listing, device } = await verifyDevice();

    /* --- Unmount mounted partitions on the target. --- */
    const mounted = core.descendantsOf(listing.devices, device.path)
      .filter(d => d.mountpoints.length > 0);
    if (device.mountpoints.length > 0) mounted.unshift(device);
    // Deepest mount first, so nested mounts never block their parent.
    mounted.sort((a, b) =>
      Math.max(...b.mountpoints.map(m => m.length)) -
      Math.max(...a.mountpoints.map(m => m.length)));
    if (mounted.length) {
      if (!deps.udisksctlPath)
        throw new WriteRefusal('cannot-unmount',
          'Partitions on the target are mounted and udisksctl is unavailable. Unmount them manually, then create a new plan. Nothing was written.');
      for (const part of mounted) {
        progress('unmounting', { devicePath: part.path });
        const r = await runChild(deps, deps.udisksctlPath,
          ['unmount', '-b', part.path], { token, timeoutMs: 60000 });
        if (token && token.cancelled)
          throw new WriteRefusal('cancelled', 'Cancelled before writing. Nothing was written.');
        if (r.code !== 0)
          throw new WriteRefusal('unmount-failed',
            `Could not unmount ${part.path}. Close files open from this device and try again. Nothing was written.`);
      }
      /* The disk must still be the same disk after unmounting, and no
         mount may remain (a second/bind mount surviving a reported
         unmount must never be written under). */
      ({ listing, device } = await verifyDevice());
      const remaining = [device,
        ...core.descendantsOf(listing.devices, device.path)]
        .filter(d => d.mountpoints.length > 0);
      if (remaining.length)
        throw new WriteRefusal('still-mounted',
          `${remaining[0].path} is still mounted (${remaining[0].mountpoints.join(', ')}). Unmount it manually, then create a new plan. Nothing was written.`);
    }
    checkExpiry();
    /* Mark privileged BEFORE the final cancel check, with no await in
       between: a cancel either lands before this point (cancelled is
       set and the check below aborts before dd) or after it
       (requestCancel refuses, dd runs to completion). No window in
       which cancel is accepted but dd still starts. */
    if (token) { token.phase = 'writing'; token.privileged = true; }
    if (token && token.cancelled) {
      token.privileged = false;
      throw new WriteRefusal('cancelled', 'Cancelled before writing. Nothing was written.');
    }
    let readbackSha256 = '';
    try {
    /* --- Write with dd via pkexec (argument array, no shell). --- */
    progress('writing', { bytes: 0, totalBytes: plan.image.sizeBytes });
    let stderrTail = '';
    const writeResult = await runChild(deps, deps.pkexecPath, [
      deps.ddPath,
      `if=${plan.image.path}`,
      `of=${device.path}`,
      'bs=4M',
      'conv=fsync',
      'status=progress',
    ], {
      token,
      onStderr: s => {
        stderrTail = (stderrTail + s).slice(-4096);
        const p = core.parseDdProgress(stderrTail);
        if (p) progress('writing', {
          bytes: Math.min(p.bytes, plan.image.sizeBytes),
          totalBytes: plan.image.sizeBytes, rate: p.rate,
        });
      },
    });
    /* requestCancel refuses during the privileged phase, so a set
       cancelled flag here can only be a pre-write race or a forced
       external stop. If dd still exited 0 the image is complete:
       never claim a partial image; continue to read-back. */
    if (token && token.cancelled && writeResult.code !== 0)
      throw new WriteRefusal('cancelled-during-write',
        'Writing was stopped before completion. The target device now holds a partial image and is not bootable; write again to fix it.');
    if (writeResult.code !== 0) {
      const hint = writeResult.code === 126 || writeResult.code === 127
        ? 'The administrator prompt was dismissed or authentication failed.'
        : (writeResult.stderr || '').trim().split('\n').pop() || '';
      throw new WriteRefusal('dd-failed',
        `Writing failed (exit ${writeResult.code}). ${hint} The target may hold a partial image.`);
    }
    progress('written', { bytes: plan.image.sizeBytes, totalBytes: plan.image.sizeBytes });

    /* --- Read back and verify the exact bytes. --- */
    progress('verifying', { bytes: 0, totalBytes: plan.image.sizeBytes });
    const blockSize = 4 * 1024 * 1024;
    const count = Math.ceil(plan.image.sizeBytes / blockSize);
    const hash = crypto.createHash('sha256');
    let readBytes = 0;
    const verifyResult = await runChild(deps, deps.pkexecPath, [
      deps.ddPath,
      `if=${device.path}`,
      'bs=4M',
      `count=${count}`,
      'status=none',
    ], {
      token,
      onStdout: chunk => {
        if (readBytes >= plan.image.sizeBytes) return;
        const take = Math.min(chunk.length, plan.image.sizeBytes - readBytes);
        hash.update(chunk.subarray(0, take));
        readBytes += take;
        progress('verifying', { bytes: readBytes, totalBytes: plan.image.sizeBytes });
      },
    });
    if (token && token.cancelled &&
        (verifyResult.code !== 0 || readBytes !== plan.image.sizeBytes))
      throw new WriteRefusal('cancelled-during-verify',
        'Read-back verification was stopped before completion. The image was written but not verified.');
    if (verifyResult.code !== 0 || readBytes !== plan.image.sizeBytes)
      throw new WriteRefusal('verify-incomplete',
        'The image was written, but read-back verification could not complete. Treat the device as unverified.');
    readbackSha256 = hash.digest('hex');
    if (readbackSha256 !== plan.image.sha256)
      throw new WriteRefusal('verify-mismatch',
        'Read-back verification FAILED: the bytes on the device do not match the image. Do not boot from it; write again or replace the device.');

    progress('done', { bytes: plan.image.sizeBytes, totalBytes: plan.image.sizeBytes });
    } finally {
      if (token) token.privileged = false;
    }
    return {
      ok: true,
      verified: true,
      imageName: plan.image.name,
      imageSizeBytes: plan.image.sizeBytes,
      imageSha256: plan.image.sha256,
      readbackSha256,
      checksumStatus: plan.image.checksumStatus,
      devicePath: device.path,
      deviceModel: device.model,
      deviceSerial: device.serial,
      deviceSizeBytes: device.sizeBytes,
      startedAt,
      finishedAt: now(),
      durationMs: now() - startedAt,
    };
  }

  return { executePlan };
}

module.exports = { createWriter, WriteRefusal, runChild, requestCancel,
  isPrivilegedToken, PRIVILEGED_PHASES };
